import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, chmodSync, existsSync } from 'node:fs';

// A Zalo Official Account (OA), for customer care through beckon (see desk.mjs): its keys, the
// OA access token kept fresh, and the few Open API calls beckon makes. Docs:
// https://developers.zalo.me/docs/official-account
//
// The keys live in ~/.beckon/zalo.json (mode 600), set with `beckon zalo set <name>`, which reads
// the value on its input (so it can come from beckon-secret, never through Slack):
//   app-id, app-secret       the app on developers.zalo.me linked to the OA
//   oa-secret                the OA secret key of the app's webhook settings, which signs events
//   refresh-token            from API Explorer ("OA Access Token"); it lasts 3 months and every
//                            refresh replaces it, so beckon keeps the newest one here
// An access token lasts 25 hours; beckon refreshes it an hour before it runs out, or when Zalo
// says it is no longer valid.
//
// An OA that already gives its token to another program (Zalo lets an OA authorize only so many
// apps, and a refresh token works once, so two programs refreshing on their own break each other)
// can hand beckon the token instead: with token-url set, beckon asks that URL for the access token
// and holds no app secret or refresh token. It POSTs {"stale"?: <token Zalo just rejected>} with
// the header x-beckon-key: <token-key>, and takes back {"access_token", "expires_at"}.
//   token-url                where to ask for the token
//   token-key                the key that URL wants

export const ZALO_KEYS = {
  'app-id': 'appId',
  'app-secret': 'appSecret',
  'oa-secret': 'oaSecret',
  'refresh-token': 'refreshToken',
  'token-url': 'tokenUrl',
  'token-key': 'tokenKey',
};
// The keys each way of getting the token needs.
const OWN_TOKEN = ['app-id', 'app-secret', 'oa-secret', 'refresh-token'];
const TOKEN_FROM_URL = ['oa-secret', 'token-url', 'token-key'];
const needed = (keys) => (keys.tokenUrl ? TOKEN_FROM_URL : OWN_TOKEN);
const missingOf = (keys) => needed(keys).filter((k) => !keys[ZALO_KEYS[k]]);
const OAUTH = 'https://oauth.zaloapp.com/v4/oa/access_token';
const API = 'https://openapi.zalo.me';
const TOKEN_MARGIN_MS = 60 * 60_000;
// A token from token-url is asked for again this long before it runs out (the URL refreshes it).
const FROM_URL_MARGIN_MS = 2 * 60_000;
// Codes for a token that is no longer good: refresh, then try once more.
const TOKEN_ERRORS = new Set([-216, -220, -124]);
// A consultation message holds at most 2,000 characters.
export const TEXT_MAX = 2000;

export class ZaloError extends Error {
  constructor(code, message) {
    super(`Zalo ${code}: ${message}`);
    this.code = code;
  }
}

export function loadKeys(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

export function saveKeys(file, keys) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Sets one key (a name of ZALO_KEYS) in the file. A new refresh token drops the old access token. */
export function setKey(file, name, value) {
  const field = ZALO_KEYS[name];
  if (!field) throw new Error(`unknown key "${name}": one of ${Object.keys(ZALO_KEYS).join(', ')}`);
  const v = String(value ?? '').trim();
  if (!v) throw new Error('the value is empty');
  if (field === 'tokenUrl' && !/^https:\/\/\S+$/.test(v)) throw new Error('token-url must be an https:// URL');
  const keys = loadKeys(file);
  keys[field] = v;
  if (['refreshToken', 'appId', 'appSecret', 'tokenUrl', 'tokenKey'].includes(field)) {
    delete keys.accessToken;
    delete keys.accessExpiresAt;
  }
  saveKeys(file, keys);
  return missingOf(keys);
}

/** Zalo's signature on a webhook event: X-ZEvent-Signature: mac=sha256(app_id + body + timestamp + OA secret). */
export function signedByZalo(body, header, oaSecret) {
  if (!oaSecret || !header) return false;
  let event;
  try {
    event = JSON.parse(body);
  } catch {
    return false;
  }
  const want = createHash('sha256').update(`${event.app_id ?? ''}${body}${event.timestamp ?? ''}${oaSecret}`).digest();
  const got = Buffer.from(String(header).replace(/^mac=/i, '').trim(), 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A long reply in pieces Zalo takes, cut at a paragraph, line or sentence where it can. */
export function splitText(text, max = TEXT_MAX) {
  const out = [];
  let rest = String(text).trim();
  while (rest.length > max) {
    const part = rest.slice(0, max);
    const cut = Math.max(part.lastIndexOf('\n\n'), part.lastIndexOf('\n'), part.lastIndexOf('. '));
    const at = cut > max / 2 ? cut + 1 : max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export class ZaloOA {
  constructor({ file, fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {} }) {
    Object.assign(this, { file, fetch: fetchImpl, now, log });
    this.refreshing = null;
    this.names = new Map();
  }

  get keys() {
    return loadKeys(this.file);
  }

  /** The keys still missing, by their `beckon zalo set` names. */
  missing() {
    return missingOf(this.keys);
  }

  /** The keys this way of getting the token needs (token-url or a refresh token of its own). */
  needed() {
    return needed(this.keys);
  }

  verify(body, signature) {
    return signedByZalo(body, signature, this.keys.oaSecret);
  }

  /** The access token; `stale` is one Zalo just rejected, so a new one is needed. */
  async token({ force = false, stale = null } = {}) {
    const keys = this.keys;
    if (keys.tokenUrl) {
      const held = this.fromUrl;
      if (!force && held && held.token !== stale && this.now() < held.expiresAt - FROM_URL_MARGIN_MS) return held.token;
      this.refreshing ??= this.fetchToken(keys, force ? stale ?? held?.token : null).finally(() => { this.refreshing = null; });
      return this.refreshing;
    }
    if (!force && keys.accessToken && this.now() < (keys.accessExpiresAt ?? 0) - TOKEN_MARGIN_MS) return keys.accessToken;
    // One refresh at a time: a refresh token works once, so two at once would lose the OA.
    this.refreshing ??= this.refresh().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  /** The token from token-url (kept in memory only: the URL is where it lives). */
  async fetchToken(keys, stale) {
    const res = await this.fetch(keys.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-beckon-key': keys.tokenKey },
      body: JSON.stringify(stale ? { stale } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new ZaloError(res.status, `could not get the OA token from token-url: ${data.detail ?? data.error ?? 'no token in the answer'}`);
    }
    const expiresAt = Date.parse(data.expires_at);
    this.fromUrl = { token: data.access_token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : this.now() + 60 * 60_000 };
    return data.access_token;
  }

  async refresh() {
    const keys = this.keys;
    if (!keys.appId || !keys.appSecret || !keys.refreshToken) throw new ZaloError('keys', `missing ${this.missing().join(', ')} (beckon zalo set <name>)`);
    const res = await this.fetch(OAUTH, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', secret_key: keys.appSecret },
      body: new URLSearchParams({ refresh_token: keys.refreshToken, app_id: keys.appId, grant_type: 'refresh_token' }).toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.access_token || !data.refresh_token) {
      throw new ZaloError(data.error ?? res.status, `could not refresh the OA token: ${data.error_description ?? data.error_name ?? data.message ?? 'no token in the answer'}. Get a new refresh token in API Explorer and run beckon zalo set refresh-token.`);
    }
    // Saved before anything else: the old refresh token no longer works.
    saveKeys(this.file, { ...this.keys, accessToken: data.access_token, refreshToken: data.refresh_token, accessExpiresAt: this.now() + Number(data.expires_in ?? 90_000) * 1000 });
    this.log('Refreshed the Zalo OA access token');
    return data.access_token;
  }

  async api(method, path, { query = null, body = null } = {}, retried = false) {
    const url = new URL(path, API);
    if (query) url.searchParams.set('data', JSON.stringify(query));
    const token = await this.token({ force: !!retried, stale: retried || null });
    const res = await this.fetch(url, {
      method,
      headers: { access_token: token, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({ error: res.status, message: 'not JSON' }));
    const code = Number(data.error ?? 0);
    if (code !== 0) {
      // Once more with a new token (`retried` carries the one Zalo rejected).
      if (TOKEN_ERRORS.has(code) && !retried) return this.api(method, path, { query, body }, token);
      throw new ZaloError(code, data.message ?? 'error');
    }
    return data.data ?? {};
  }

  /** A consultation message to a person who wrote to the OA (in pieces when it is long). */
  async sendText(userId, text) {
    const sent = [];
    for (const piece of splitText(text)) {
      sent.push(await this.api('POST', '/v3.0/oa/message/cs', { body: { recipient: { user_id: String(userId) }, message: { text: piece } } }));
    }
    return sent;
  }

  /** The person's Zalo name and avatar (kept for an hour). */
  async person(userId) {
    const known = this.names.get(userId);
    if (known && this.now() - known.at < 60 * 60_000) return known;
    try {
      const d = await this.api('GET', '/v3.0/oa/user/detail', { query: { user_id: String(userId) } });
      const p = { name: d.display_name || d.user_alias || null, avatar: d.avatars?.['240'] ?? d.avatar ?? null, at: this.now() };
      this.names.set(userId, p);
      return p;
    } catch (e) {
      this.log(`Could not read the Zalo profile of ${userId}: ${e.message}`);
      return { name: null, avatar: null, at: this.now() };
    }
  }
}
