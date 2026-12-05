import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Beckon } from '../src/daemon.mjs';
import { validateConfig } from '../src/config.mjs';
import { StateStore } from '../src/state.mjs';
import { splitReply, plainText } from '../src/desk.mjs';
import { ZaloOA, signedByZalo, splitText, setKey, loadKeys } from '../src/zalo.mjs';
import { FakeSlack, FAKE_CLAUDE, tempDir, waitFor } from './helpers.mjs';

const SECRET = 'oa-secret-for-tests';
const sign = (body) => `mac=${createHash('sha256').update(`${JSON.parse(body).app_id}${body}${JSON.parse(body).timestamp}${SECRET}`).digest('hex')}`;
let n = 0;
const event = (extra) => {
  const body = JSON.stringify({ app_id: 'APP', timestamp: String(Date.now()), ...extra, message: { msg_id: `m${++n}`, ...(extra.message ?? {}) } });
  return { body, signature: sign(body) };
};
const fromCustomer = (text, user = 'Z1', extra = {}) => event({ event_name: 'user_send_text', sender: { id: user }, recipient: { id: 'OA' }, message: { text }, ...extra });

// A Zalo OA that records what beckon sends.
class FakeOA {
  constructor() {
    this.sent = [];
    this.keysMissing = [];
  }
  missing() { return this.keysMissing; }
  verify(body, signature) { return signedByZalo(body, signature, SECRET); }
  async person(id) { return { name: id === 'Z1' ? 'Lan Anh' : `Person ${id}`, avatar: null }; }
  async sendText(userId, text) {
    if (this.fail) throw new Error(this.fail);
    this.sent.push({ userId, text });
    return [{}];
  }
}

async function setup(zalo = {}) {
  const home = tempDir();
  const knowledge = tempDir();
  const { config, errors } = validateConfig({
    users: ['U1'],
    projects: { proj: { path: home, channels: ['#proj'] } },
    claudePath: FAKE_CLAUDE,
    secretRelay: { url: 'https://relay.example' },
    zalo: { channel: 'CDESK', project: 'proj', knowledge, business: 'PickCourt', ...zalo },
  });
  assert.deepEqual(errors, []);
  const slack = new FakeSlack();
  const state = new StateStore(join(home, 'state.json'));
  const logFile = join(home, 'claude.log');
  const oa = new FakeOA();
  const removed = [];
  const beckon = new Beckon({
    config,
    slack,
    state,
    worktreesDir: join(home, 'wt'),
    hookScript: '/nowhere',
    env: { ...process.env, FAKE_CLAUDE_LOG: logFile },
    ensureWorktree: async () => { throw new Error('a desk thread has no worktree'); },
    removeWorktree: async ({ dir }) => { removed.push(dir); return { removed: true }; },
    scanLeftovers: async () => ({ processes: [], containers: [], simulators: [], emulators: [] }),
    zaloOA: oa,
  });
  await beckon.start({ hook: null, background: false });
  const runs = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const idle = () => waitFor(() => beckon.running.size === 0 && !beckon.waiting.length && ![...beckon.pending.values()].some((l) => l.length));
  return { beckon, slack, state, oa, runs, idle, knowledge, removed, close: () => beckon.stopAll() };
}

const threadOf = (state, user = 'Z1') => state.threads[state.zalo.customers[user].key];

test('a customer message opens their thread, and the boxed-in agent answers them on Zalo', async () => {
  const { beckon, slack, state, oa, runs, idle, knowledge, close } = await setup();
  try {
    assert.equal(await beckon.desk.onWebhook(fromCustomer('Sân mở cửa mấy giờ?')), true);
    await idle();
    const top = slack.posts()[0];
    assert.equal(top.channel, 'CDESK');
    assert.match(top.text, /Zalo: \*Lan Anh\*/);
    const shown = slack.posts().find((p) => p.text === 'Sân mở cửa mấy giờ?');
    assert.equal(shown.thread_ts, top.ts ?? '1700000000.000001');
    assert.equal(shown.username, 'Lan Anh (Zalo)', 'the customer\'s words under their name');

    assert.equal(oa.sent.length, 1);
    assert.equal(oa.sent[0].userId, 'Z1');
    assert.match(oa.sent[0].text, /^echo: Lan Anh wrote on Zalo:\n\nSân mở cửa mấy giờ\?$/);
    assert.ok(slack.texts().some((x) => /^:outbox_tray: Sent on Zalo:/.test(x)), 'the thread shows what was sent');

    const [run] = runs();
    const arg = (name) => run.argv[run.argv.indexOf(name) + 1];
    assert.equal(run.cwd, realpathSync(knowledge), 'it runs in the knowledge folder');
    assert.equal(arg('--tools'), 'Read,Grep,Glob');
    assert.equal(arg('--permission-mode'), 'dontAsk');
    assert.ok(run.argv.includes('--strict-mcp-config') && run.argv.includes('--no-chrome'));
    assert.match(arg('--system-prompt'), /customer care assistant/);
    assert.ok(!run.argv.includes('--append-system-prompt'), 'not Claude Code\'s own prompt with beckon\'s on top');
    assert.ok(!arg('--settings')?.includes('hooks'), 'no hooks');
    assert.equal(threadOf(state).desk.userId, 'Z1');
  } finally {
    await close();
  }
});

test('the same customer stays in one thread, and an event is taken once', async () => {
  const { beckon, slack, state, oa, idle, close } = await setup();
  try {
    const first = fromCustomer('chào shop');
    await Promise.all([beckon.desk.onWebhook(first), beckon.desk.onWebhook(fromCustomer('cho hỏi giá'))]);
    await beckon.desk.onWebhook(first);
    await idle();
    assert.equal(slack.posts().filter((p) => /Zalo: \*/.test(p.text)).length, 1, 'one thread');
    assert.equal(slack.posts().filter((p) => p.text === 'chào shop').length, 1, 'a message seen again is skipped');
    assert.ok(oa.sent.length >= 1);
    assert.equal(Object.keys(state.zalo.customers).length, 1);
  } finally {
    await close();
  }
});

test('lines for the team go to the team, not to the customer', async () => {
  const { beckon, slack, oa, idle, close } = await setup({ notify: ['U9'] });
  try {
    await beckon.desk.onWebhook(fromCustomer('tôi muốn hoàn tiền\nFOR THE TEAM: refund booking 123'));
    await idle();
    assert.equal(oa.sent.length, 1);
    assert.ok(!/FOR THE TEAM|refund booking/.test(oa.sent[0].text));
    assert.ok(slack.texts().some((x) => /:raising_hand: <@U9> refund booking 123/.test(x)));
  } finally {
    await close();
  }
});

test('the team guides the agent in the thread, sends as written, and pauses it', async () => {
  const { beckon, slack, state, oa, runs, idle, close } = await setup();
  try {
    await beckon.desk.onWebhook(fromCustomer('xin chào'));
    await idle();
    const t = threadOf(state);
    const said = (text) => beckon.handleEvent({ type: 'message', channel: t.channel, channel_type: 'channel', user: 'U1', ts: `1800000000.${String(++n).padStart(6, '0')}`, thread_ts: t.threadTs, text });

    await said('giá cuối tuần là 150k');
    await idle();
    assert.equal(oa.sent.length, 1, 'guidance is not sent to the customer');
    assert.match(runs().at(-1).argv.join(' '), /--resume/);

    await said('gửi: Dạ shop chào anh ạ');
    await waitFor(() => oa.sent.length === 2);
    assert.equal(oa.sent[1].text, 'Dạ shop chào anh ạ');
    assert.equal(runs().length, 2, 'sending as written starts no run');

    await said('dừng');
    await beckon.desk.onWebhook(fromCustomer('còn sân không?'));
    await idle();
    assert.equal(runs().length, 2, 'a paused customer gets no answer');
    assert.ok(slack.posts().some((p) => p.text === 'còn sân không?'), 'but their message shows');

    await said('tiếp');
    await beckon.desk.onWebhook(fromCustomer('alo'));
    await idle();
    assert.equal(runs().length, 3);
    assert.match(oa.sent.at(-1).text, /team wrote to the customer on Zalo:\n- Dạ shop chào anh ạ/, 'the agent learns what the team sent');
  } finally {
    await close();
  }
});

test('an answer from the OA\'s own chat keeps the agent quiet with that customer', async () => {
  const { beckon, slack, oa, runs, idle, close } = await setup({ quietMinutes: 60 });
  try {
    await beckon.desk.onWebhook(fromCustomer('hello'));
    await idle();
    await beckon.desk.onWebhook(event({ event_name: 'oa_send_text', sender: { id: 'OA', admin_id: 'A1' }, recipient: { id: 'Z1' }, message: { text: 'Em là Hoa, em hỗ trợ anh nhé' } }));
    await beckon.desk.onWebhook(event({ event_name: 'oa_send_text', sender: { id: 'OA' }, recipient: { id: 'Z1' }, message: { text: 'what beckon sent' } }));
    await beckon.desk.onWebhook(fromCustomer('ok em'));
    await idle();
    assert.equal(runs().length, 1);
    assert.ok(slack.texts().some((x) => /Answered in Zalo OA:\nEm là Hoa/.test(x)));
    assert.ok(!slack.texts().some((x) => /what beckon sent/.test(x)), 'beckon\'s own sends are not shown twice');
    assert.equal(oa.sent.length, 1);
  } finally {
    await close();
  }
});

test('events without Zalo\'s signature are dropped, and events wait while keys are missing', async () => {
  const { beckon, slack, oa, close } = await setup();
  try {
    const forged = fromCustomer('hi');
    assert.equal(await beckon.desk.onWebhook({ ...forged, signature: 'mac=00' }), true);
    assert.equal(slack.posts().length, 0);
    oa.keysMissing = ['oa-secret'];
    assert.equal(await beckon.desk.onWebhook(fromCustomer('hi')), false, 'kept at the relay for later');
  } finally {
    await close();
  }
});

test('a failed send says so in the thread, and the idle cleanup leaves the knowledge folder', async () => {
  const { beckon, slack, oa, idle, removed, state, close } = await setup();
  try {
    oa.fail = 'Zalo -230: User has not interacted with the OA in the past 7 days';
    await beckon.desk.onWebhook(fromCustomer('hi'));
    await idle();
    assert.ok(slack.texts().some((x) => /:warning: Could not send this on Zalo \(Zalo -230/.test(x)));
    threadOf(state).lastActive = 0;
    await beckon.gc();
    assert.deepEqual(removed, []);
  } finally {
    await close();
  }
});

test('replies for Zalo are plain text, split at Zalo\'s length', () => {
  assert.equal(plainText('## Giờ\n**6h-22h**, xem [lịch](https://x.vn/a)'), 'Giờ\n6h-22h, xem lịch: https://x.vn/a');
  assert.deepEqual(splitReply('Dạ có ạ.\nFOR THE TEAM: gọi lại\nsố 0901\n\nCảm ơn anh'), { customer: 'Dạ có ạ.\n\nCảm ơn anh', team: 'gọi lại\nsố 0901' });
  const parts = splitText(`${'a'.repeat(1500)}.\n${'b'.repeat(1500)}`);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => p.length <= 2000));
});

test('the OA token refreshes once, keeps the new refresh token, and retries a call it failed', async () => {
  const file = join(tempDir(), 'zalo.json');
  setKey(file, 'app-id', 'APP');
  setKey(file, 'app-secret', 'S');
  assert.deepEqual(setKey(file, 'refresh-token', 'R1'), ['oa-secret']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const calls = [];
  let tokens = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).startsWith('https://oauth.zaloapp.com')) {
      tokens++;
      return { status: 200, json: async () => ({ access_token: `A${tokens}`, refresh_token: `R${tokens + 1}`, expires_in: '90000' }) };
    }
    const stale = init.headers.access_token === 'A1';
    return { status: 200, json: async () => (stale ? { error: -216, message: 'Access token is invalid' } : { error: 0, data: { message_id: 'x' } }) };
  };
  const oa = new ZaloOA({ file, fetchImpl });
  await Promise.all([oa.token(), oa.token()]);
  assert.equal(tokens, 1, 'one refresh at a time');
  await oa.sendText('Z1', 'hi');
  assert.equal(tokens, 2, 'a token Zalo refused is refreshed and the call made again');
  assert.equal(loadKeys(file).refreshToken, 'R3');
  const refresh = calls.find((c) => c.url.startsWith('https://oauth'));
  assert.equal(refresh.init.headers.secret_key, 'S');
  assert.match(refresh.init.body, /grant_type=refresh_token/);
  const send = calls.at(-1);
  assert.equal(send.url, 'https://openapi.zalo.me/v3.0/oa/message/cs');
  assert.deepEqual(JSON.parse(send.init.body), { recipient: { user_id: 'Z1' }, message: { text: 'hi' } });
});

test('with token-url the OA token comes from that URL, and a refused one is reported as stale', async () => {
  const file = join(tempDir(), 'zalo.json');
  setKey(file, 'oa-secret', 'O');
  assert.deepEqual(setKey(file, 'token-url', 'https://example.test/token'), ['token-key']);
  assert.deepEqual(setKey(file, 'token-key', 'K'), []);
  assert.throws(() => setKey(file, 'token-url', 'http://plain.test'), /https/);
  const asked = [];
  let issued = 0;
  const fetchImpl = async (url, init) => {
    if (String(url) === 'https://example.test/token') {
      asked.push({ key: init.headers['x-beckon-key'], body: JSON.parse(init.body) });
      issued++;
      return { ok: true, status: 200, json: async () => ({ access_token: `T${issued}`, expires_at: new Date(Date.now() + 3600_000).toISOString() }) };
    }
    const stale = init.headers.access_token === 'T1';
    return { ok: true, status: 200, json: async () => (stale ? { error: -216, message: 'Access token is invalid' } : { error: 0, data: {} }) };
  };
  const oa = new ZaloOA({ file, fetchImpl });
  assert.equal(await oa.token(), 'T1');
  assert.equal(await oa.token(), 'T1', 'kept until it runs out');
  await oa.sendText('Z1', 'hi');
  assert.deepEqual(asked, [{ key: 'K', body: {} }, { key: 'K', body: { stale: 'T1' } }]);
  assert.equal(loadKeys(file).refreshToken, undefined, 'no refresh token is held');

  const refusing = new ZaloOA({ file, fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: 'unauthorized' }) }) });
  await assert.rejects(refusing.token(), /token-url: unauthorized/);
});
