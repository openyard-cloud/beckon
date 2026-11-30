import { EventEmitter } from 'node:events';
import { openAsBlob, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { extname } from 'node:path';
import { chunkMarkdown, decodeEntities } from './text.mjs';

// beckon in Telegram. beckon itself was written for Slack, so this speaks the part of the Slack
// Web API beckon uses (post, update, delete, react, upload) and turns what Telegram sends into
// Slack-shaped events. The rest of beckon does not need to know which one a thread is in.
//
// How Telegram maps onto beckon's words:
//   channel   a chat: TG<id> for a private chat, TGN<id> for a group (its id is negative)
//   user      UTG<id>; this is also what goes into "users" in the config
//   ts        "<unix seconds>.<message id>", so any message gives back its own ts
//   thread    a task. Telegram has no threads, so a message belongs to a task when it replies to
//             one of the task's messages, or, in a private chat, when it comes within an hour of
//             the task's last message. /new starts a fresh task.

const API = 'https://api.telegram.org';
const PIECE = 3500; // source characters per message: the markup it becomes stays under Telegram's 4096
const MAX_HTML = 4000;
const MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_PHOTO = 10 * 1024 * 1024;

export const tgUser = (id) => `UTG${id}`;
export const tgChannel = (id) => (id < 0 ? `TGN${-id}` : `TG${id}`);

// The Telegram chat id behind a channel or user of ours, or null for one of Slack's.
export function chatIdOf(channel) {
  const m = /^U?TG(N?)(\d+)$/.exec(String(channel ?? ''));
  return m ? (m[1] ? -Number(m[2]) : Number(m[2])) : null;
}

export const isTelegram = (channel) => chatIdOf(channel) !== null;
export const tsOf = (m) => `${m.date}.${String(m.message_id).padStart(6, '0')}`;
export const idOfTs = (ts) => Number(String(ts).split('.')[1]);

export class TelegramError extends Error {
  constructor(method, description, code) {
    super(`Telegram ${method} failed: ${description}`);
    this.code = code;
  }
}

const EMOJI = {
  closed_lock_with_key: '🔐', white_check_mark: '✅', no_entry_sign: '🚫', mag: '🔍', key: '🔑', hourglass: '⌛',
  art: '🎨', warning: '⚠️', robot_face: '🤖', raised_hand: '✋', no_entry: '⛔', hourglass_flowing_sand: '⏳',
  hammer_and_wrench: '🛠', clipboard: '📋', alarm_clock: '⏰', wave: '👋', eyes: '👀', speech_balloon: '💬',
  inbox_tray: '📥', test_tube: '🧪',
};

// Telegram lets a bot react only with emoji from its own list.
const REACTIONS = { eyes: '👀', speech_balloon: '✍', inbox_tray: '👌', hourglass_flowing_sand: '🤔', white_check_mark: '👍' };

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
const escapeSlack = esc;
const emoji = (s) => s.replace(/:([a-z0-9_]+):/g, (all, name) => EMOJI[name] ?? all);

// Text with tags, back to plain text: for the rare message Telegram refuses to parse.
export function plainOf(html) {
  return decodeEntities(String(html).replace(/<\/?(?:b|i|s|u|a|code|pre|blockquote)(?:\s[^>]*)?>/g, '')).replace(/&quot;/g, '"');
}

// Pieces of finished HTML are set aside while the text around them is converted, then put back.
function keeper() {
  const kept = [];
  return {
    keep: (html) => `\u0000${kept.push(html) - 1}\u0000`,
    restore: (s) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[i]),
  };
}

// Slack's mrkdwn, as beckon writes it, to the HTML Telegram accepts. `names` gives a person's or
// a chat's name: { user(id), chat(id) }. A mention of someone who is not in Telegram is dropped.
export function mrkdwnToHtml(text, names = {}) {
  const { keep, restore } = keeper();
  let s = String(text ?? '');
  s = s.replace(/```([\s\S]*?)```/g, (_, code) => keep(`<pre>${esc(decodeEntities(code.replace(/^\n|\n$/g, '')))}</pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${esc(decodeEntities(code))}</code>`));
  s = s.replace(/<@([A-Z0-9]+)>(,? ?)/g, (_, id, sep) => {
    const chat = chatIdOf(id);
    return chat === null ? '' : keep(`<a href="tg://user?id=${chat}">${esc(names.user?.(chat) ?? 'you')}</a>`) + sep;
  });
  s = s.replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, name) => keep(esc(name ? `#${name}` : names.chat?.(chatIdOf(id)) ?? 'this chat')));
  s = s.replace(/<!(?:here|channel|everyone)>/g, '');
  s = s.replace(/<((?:https?|mailto|tg):[^|>\s]+)\|([^>]+)>/g, (_, url, label) => keep(`<a href="${escAttr(decodeEntities(url))}">${esc(decodeEntities(label))}</a>`));
  s = s.replace(/<((?:https?|mailto):[^>\s]+)>/g, (_, url) => keep(esc(decodeEntities(url))));
  s = emoji(esc(decodeEntities(s)));
  const lead = '(^|[\\s(>])';
  const tail = '(?=$|[\\s.,:;!?)<])';
  s = s.replace(new RegExp(`${lead}\\*([^*\\n]+)\\*${tail}`, 'gm'), '$1<b>$2</b>');
  s = s.replace(new RegExp(`${lead}_([^_\\n]+)_${tail}`, 'gm'), '$1<i>$2</i>');
  s = s.replace(new RegExp(`${lead}~([^~\\n]+)~${tail}`, 'gm'), '$1<s>$2</s>');
  return restore(s).trim();
}

// Markdown, as Claude writes its answers, to the HTML Telegram accepts. Telegram has no headings,
// lists or tables: headings become bold lines, bullets become dots, and a table stays as typed, in
// fixed-width text.
export function markdownToHtml(md) {
  const { keep, restore } = keeper();
  let s = String(md ?? '');
  s = s.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const body = esc(code.replace(/\n$/, ''));
    return keep(/^[\w+#-]+$/.test(lang.trim()) ? `<pre><code class="language-${lang.trim()}">${body}</code></pre>` : `<pre>${body}</pre>`);
  });
  s = s.replace(/(?:^\|.*\|[ \t]*(?:\n|$))+/gm, (table) => keep(`<pre>${esc(table.replace(/\n$/, ''))}</pre>`) + '\n');
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${esc(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\(((?:https?|mailto):[^)\s]+)\)/g, (_, label, url) => keep(`<a href="${escAttr(url)}">${esc(label)}</a>`));
  s = emoji(esc(s));
  s = s.replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, '<b>$1</b>');
  s = s.replace(/^([ \t]*)[*+-][ \t]+/gm, '$1• ');
  s = s.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '———');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/(^|[\s(>])__([^_\n]+)__(?=$|[\s.,:;!?)<])/gm, '$1<b>$2</b>');
  s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  s = s.replace(/(^|[\s(>])\*([^*\s][^*\n]*)\*(?=$|[\s.,:;!?)<])/gm, '$1<i>$2</i>');
  s = s.replace(/(^|[\s(>])_([^_\s][^_\n]*)_(?=$|[\s.,:;!?)<])/gm, '$1<i>$2</i>');
  s = s.replace(/(?:^&gt;[ \t]?.*(?:\n|$))+/gm, (quote) => `<blockquote>${quote.replace(/\n$/, '').replace(/^&gt;[ \t]?/gm, '')}</blockquote>\n`);
  return restore(s).trim();
}

const MARK = { complete: '✓', error: '✗', in_progress: '…' };

// A Slack message (its text and blocks) as Telegram messages: pieces of HTML, each under the
// size limit, and the buttons that go under the last one.
export function renderMessage({ text, blocks, username }, names = {}, callbackData = (action, value) => `${action}|${value}`) {
  const pieces = [];
  let keyboard = null;
  for (const b of blocks ?? []) {
    if (b.type === 'plan') {
      const tasks = (b.tasks ?? []).slice(-12).map((t) => `${MARK[t.status] ?? '•'} ${mrkdwnToHtml(t.title, names)}`);
      pieces.push([`<b>${esc(b.title ?? '')}</b>`, ...tasks].join('\n'));
    } else if (b.type === 'section') {
      pieces.push(mrkdwnToHtml(b.text?.text, names));
    } else if (b.type === 'markdown') {
      for (const part of chunkMarkdown(b.text, PIECE)) pieces.push(markdownToHtml(part));
    } else if (b.type === 'context') {
      pieces.push((b.elements ?? []).map((e) => mrkdwnToHtml(e.text, names)).join(' '));
    } else if (b.type === 'actions') {
      const buttons = (b.elements ?? []).filter((e) => e.type === 'button').map((e) => {
        const label = e.text?.text ?? 'OK';
        if (e.url) return { text: label, url: e.url };
        const style = e.style === 'danger' ? 'danger' : e.style === 'primary' ? 'success' : undefined;
        return { text: label, callback_data: callbackData(e.action_id, e.value ?? ''), ...(style ? { style } : {}) };
      });
      keyboard = [];
      const perRow = buttons.length <= 3 ? 3 : 2;
      for (let i = 0; i < buttons.length; i += perRow) keyboard.push(buttons.slice(i, i + perRow));
    }
  }
  if (!pieces.some(Boolean)) pieces.splice(0, pieces.length, ...chunkMarkdown(String(text ?? ''), PIECE).map((part) => mrkdwnToHtml(part, names)));
  const filled = pieces.filter(Boolean);
  if (!filled.length) filled.push('…');
  if (username) filled[0] = `<b>${esc(username)}</b>\n${filled[0]}`;
  // Join neighbours while they fit in one message.
  const messages = [];
  for (const piece of filled) {
    const last = messages.at(-1);
    if (last !== undefined && last.length + piece.length + 2 <= MAX_HTML) messages[messages.length - 1] = `${last}\n\n${piece}`;
    else messages.push(piece.length > MAX_HTML ? `${piece.slice(0, MAX_HTML - 1)}…` : piece);
  }
  return { messages, keyboard };
}

function fileMethod(filename, size) {
  const ext = extname(filename).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext) && size <= MAX_PHOTO) return ['sendPhoto', 'photo'];
  if (['.mp4', '.mov', '.m4v'].includes(ext)) return ['sendVideo', 'video'];
  return ['sendDocument', 'document'];
}

export class TelegramChat extends EventEmitter {
  constructor(token, {
    fetchImpl = globalThis.fetch,
    log = () => {},
    stateFile = null,
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    continueMs = 60 * 60_000,
    editGapMs = 2500,
    answerMs = 1200,
    pollSeconds = 50,
  } = {}) {
    super();
    Object.assign(this, { token, fetch: fetchImpl, log, stateFile, now, sleep, continueMs, editGapMs, answerMs, pollSeconds });
    this.state = { offset: undefined, chats: {}, users: {} };
    if (stateFile) {
      try {
        this.state = { ...this.state, ...JSON.parse(readFileSync(stateFile, 'utf8')) };
      } catch {
        /* first run */
      }
    }
    this.bot = null;
    this.stopped = true;
    this.edits = new Map(); // "<chat>:<message>" -> { at, next, timer, busy }
    this.siblings = new Map(); // "<chat>:<first message>" -> the other messages of one long post
    this.callbacks = new Map(); // user -> the button press Telegram still waits on an answer for
    this.longData = new Map(); // short id -> a button's action and value too long for Telegram
    this.context = new Map(); // "<channel>:<thread ts>" -> what was said, for a thread beckon does not know
    this.fresh = new Set(); // chats whose next message starts a new task (/new)
    this.commands = new Set(); // "<chat>:<ts>" of commands like /status: their answers are not a task
    this.names = {
      user: (id) => this.state.users[id]?.name ?? null,
      chat: (id) => this.state.chats[id]?.title ?? null,
    };
  }

  // ---- Telegram's Bot API ----

  async api(method, params = {}, { attempt = 0, signal, form = null } = {}) {
    let res;
    try {
      res = await this.fetch(`${API}/bot${this.token}/${method}`, form
        ? { method: 'POST', body: form, signal }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal });
    } catch (e) {
      // Never pass on the cause: its text can hold the request's address, which holds the token.
      throw new TelegramError(method, e.name === 'AbortError' ? 'stopped' : 'no connection to Telegram');
    }
    const data = await res.json().catch(() => null);
    if (!data) throw new TelegramError(method, `http ${res.status}`, res.status);
    if (data.ok) return data.result;
    if (data.error_code === 429 && attempt < 5) {
      await this.sleep(Math.max(1, Number(data.parameters?.retry_after ?? 1)) * 1000);
      return this.api(method, params, { attempt: attempt + 1, signal, form });
    }
    throw new TelegramError(method, data.description ?? `error ${data.error_code}`, data.error_code);
  }

  async me() {
    this.bot ??= await this.api('getMe');
    return this.bot;
  }

  // ---- the part of Slack's Web API that beckon uses ----

  async call(method, body = {}) {
    switch (method) {
      case 'auth.test': {
        const me = await this.me();
        return { ok: true, user_id: tgUser(me.id), bot_id: `BTG${me.id}`, user: me.username ?? me.first_name, team: 'Telegram', url: null };
      }
      case 'chat.postMessage':
        return this.postMessage(body);
      case 'chat.update':
        return this.update(body);
      case 'chat.delete':
        return this.remove(body);
      case 'chat.postEphemeral':
        return this.ephemeral(body);
      case 'reactions.add':
        return this.react(body);
      case 'conversations.replies':
        return { ok: true, messages: this.context.get(`${body.channel}:${body.ts}`) ?? [] };
      case 'conversations.list':
        return { ok: true, channels: [] };
      case 'conversations.info': {
        const chat = this.state.chats[chatIdOf(body.channel)];
        return { ok: true, channel: { id: body.channel, name: chat?.title ?? 'Telegram chat', is_im: chat?.type === 'private' } };
      }
      case 'users.info': {
        const u = this.state.users[chatIdOf(body.user)];
        return { ok: true, user: { id: body.user, name: u?.username ?? u?.name ?? body.user, real_name: u?.name ?? null } };
      }
      default:
        throw new TelegramError(method, 'beckon does not do this in Telegram');
    }
  }

  callbackData(action, value) {
    const data = `${action}|${value}`;
    if (Buffer.byteLength(data) <= 64) return data;
    const id = `cb:${(this.longData.size + 1).toString(36)}:${this.now().toString(36)}`;
    this.longData.set(id, { action, value });
    return id;
  }

  render(body) {
    return renderMessage(body, this.names, (a, v) => this.callbackData(a, v));
  }

  async send(chat, html, { replyTo = null, keyboard = null } = {}) {
    const params = { chat_id: chat, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
    if (replyTo) params.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    if (keyboard) params.reply_markup = { inline_keyboard: keyboard };
    try {
      return await this.api('sendMessage', params);
    } catch (e) {
      if (e.code !== 400 || !/pars|tag|entit/i.test(e.message)) throw e;
      const { parse_mode: _, ...plain } = params;
      return this.api('sendMessage', { ...plain, text: plainOf(html) });
    }
  }

  async postMessage(body) {
    const chat = chatIdOf(body.channel);
    if (chat === null) throw new TelegramError('chat.postMessage', `${body.channel} is not a Telegram chat`);
    const { messages, keyboard } = this.render(body);
    const c = this.chat(chat);
    const root = body.thread_ts ?? null;
    // In a private chat the task at hand needs no quote above every answer; a second task does.
    const quote = root && (chat < 0 || c.current !== root) ? idOfTs(root) : null;
    const sent = [];
    for (const [i, html] of messages.entries()) {
      sent.push(await this.send(chat, html, { replyTo: quote, keyboard: i === messages.length - 1 ? keyboard : null }));
    }
    const ts = tsOf(sent[0]);
    if (sent.length > 1) this.siblings.set(`${chat}:${sent[0].message_id}`, sent.slice(1).map((m) => m.message_id));
    const thread = root ?? ts;
    this.noteThread(chat, thread, sent.map((m) => m.message_id));
    this.remember(body.channel, thread, { user: this.bot ? tgUser(this.bot.id) : 'bot', username: body.username ?? 'beckon', text: body.text ?? '', ts });
    return { ok: true, channel: body.channel, ts, message: { ts } };
  }

  // Telegram allows about one edit a second per chat, and beckon redraws a task's steps more
  // often: an edit that comes too soon waits, and only the newest one is sent.
  async update(body) {
    const chat = chatIdOf(body.channel);
    const id = idOfTs(body.ts);
    const { messages, keyboard } = this.render(body);
    const key = `${chat}:${id}`;
    const e = this.edits.get(key) ?? { at: 0, next: null, timer: null, busy: null };
    e.next = { chat, id, html: messages[0], keyboard };
    this.edits.set(key, e);
    if (!e.timer && !e.busy) e.timer = setTimeout(() => this.flushEdit(key), Math.max(0, e.at + this.editGapMs - this.now()));
    const c = this.chat(chat);
    const thread = c.msgs[id];
    if (thread && c.current === thread) c.at = this.now();
    return { ok: true, channel: body.channel, ts: body.ts };
  }

  flushEdit(key) {
    const e = this.edits.get(key);
    if (!e) return null;
    clearTimeout(e.timer);
    e.timer = null;
    const next = e.next;
    e.next = null;
    if (!next) {
      this.edits.delete(key);
      return null;
    }
    e.at = this.now();
    const params = { chat_id: next.chat, message_id: next.id, text: next.html, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: next.keyboard ?? [] } };
    e.busy = this.api('editMessageText', params)
      .catch((err) => {
        if (/not modified/i.test(err.message)) return null;
        if (err.code === 400 && /pars|tag|entit/i.test(err.message)) {
          const { parse_mode: _, ...plain } = params;
          return this.api('editMessageText', { ...plain, text: plainOf(next.html) });
        }
        throw err;
      })
      .catch((err) => this.log(`Telegram: could not update a message (${err.message})`))
      .then(() => {
        e.busy = null;
        if (e.next) e.timer = setTimeout(() => this.flushEdit(key), this.editGapMs);
        else this.edits.delete(key);
      });
    return e.busy;
  }

  // Sends every edit that is still waiting. Tests and shutdown use it.
  async idle() {
    for (let i = 0; i < 20 && this.edits.size; i++) {
      await Promise.all([...this.edits.keys()].map(async (key) => {
        const e = this.edits.get(key);
        if (e?.busy) await e.busy;
        else await this.flushEdit(key);
      }));
    }
  }

  async remove(body) {
    const chat = chatIdOf(body.channel);
    const id = idOfTs(body.ts);
    const key = `${chat}:${id}`;
    const e = this.edits.get(key);
    if (e) {
      clearTimeout(e.timer);
      e.next = null;
      if (e.busy) await e.busy;
      this.edits.delete(key);
    }
    const ids = [id, ...(this.siblings.get(key) ?? [])];
    this.siblings.delete(key);
    for (const message of ids) {
      await this.api('deleteMessage', { chat_id: chat, message_id: message }).catch((err) => {
        if (!/not found|can't be deleted/i.test(err.message)) throw err;
      });
    }
    return { ok: true, channel: body.channel, ts: body.ts };
  }

  // Slack shows such a line to one person only. Here it answers the button they just pressed,
  // as a pop-up; without a button press it is an ordinary message.
  async ephemeral(body) {
    const text = plainOf(mrkdwnToHtml(body.text, this.names));
    const pressed = this.callbacks.get(body.user);
    if (pressed) {
      clearTimeout(pressed.timer);
      this.callbacks.delete(body.user);
      await this.api('answerCallbackQuery', { callback_query_id: pressed.id, text: text.slice(0, 200), show_alert: true });
    } else {
      await this.send(chatIdOf(body.channel), esc(text));
    }
    return { ok: true };
  }

  async react(body) {
    const mark = REACTIONS[body.name];
    if (!mark) return { ok: true };
    await this.api('setMessageReaction', { chat_id: chatIdOf(body.channel), message_id: idOfTs(body.timestamp), reaction: [{ type: 'emoji', emoji: mark }] });
    return { ok: true };
  }

  async upload({ channel, threadTs, path, filename, title, comment }) {
    const chat = chatIdOf(channel);
    const blob = await openAsBlob(path);
    if (blob.size > MAX_UPLOAD) throw new TelegramError('file upload', 'a bot can send files up to 50 MB in Telegram');
    const [method, field] = fileMethod(filename, blob.size);
    const form = new FormData();
    form.set('chat_id', String(chat));
    form.set(field, blob, filename);
    const caption = [title && title !== filename ? title : null, comment].filter(Boolean).join('\n').slice(0, 1024);
    if (caption) form.set('caption', caption);
    if (threadTs) form.set('reply_parameters', JSON.stringify({ message_id: idOfTs(threadTs), allow_sending_without_reply: true }));
    const sent = await this.api(method, {}, { form });
    if (threadTs) this.noteThread(chat, threadTs, [sent.message_id]);
    return { id: String(sent.message_id) };
  }

  // ---- which task a message belongs to ----

  chat(id) {
    this.state.chats[id] ??= { current: null, at: 0, msgs: {} };
    this.state.chats[id].msgs ??= {};
    return this.state.chats[id];
  }

  noteThread(chat, thread, messageIds) {
    const c = this.chat(chat);
    for (const id of messageIds) c.msgs[id] = thread;
    const ids = Object.keys(c.msgs);
    if (ids.length > 600) for (const id of ids.map(Number).sort((a, b) => a - b).slice(0, ids.length - 500)) delete c.msgs[id];
    if (!this.commands.has(`${chat}:${thread}`)) {
      c.current = thread;
      c.at = this.now();
    }
    this.save();
  }

  // Forgets which task each chat is on, so the next message starts a new one.
  forgetTasks() {
    for (const c of Object.values(this.state.chats)) {
      c.current = null;
      c.at = 0;
      c.msgs = {};
    }
    this.save();
  }

  remember(channel, thread, message) {
    const key = `${channel}:${thread}`;
    const list = this.context.get(key) ?? [];
    list.push(message);
    this.context.delete(key);
    this.context.set(key, list.slice(-50));
    if (this.context.size > 200) this.context.delete(this.context.keys().next().value);
  }

  save() {
    if (!this.stateFile) return;
    try {
      writeFileSync(`${this.stateFile}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
      renameSync(`${this.stateFile}.tmp`, this.stateFile);
    } catch (e) {
      this.log(`Telegram: could not save ${this.stateFile} (${e.message})`);
    }
  }

  // ---- messages and button presses from Telegram ----

  async start() {
    await this.me();
    this.stopped = false;
    await this.api('setMyCommands', { commands: [
      { command: 'new', description: 'Start a new task' },
      { command: 'stop', description: 'Stop the task at hand' },
      { command: 'status', description: 'What is running and queued' },
      { command: 'help', description: 'What beckon can do' },
    ] }).catch((e) => this.log(`Telegram: could not set the command list (${e.message})`));
    this.polling = this.poll();
  }

  async poll() {
    let first = true;
    while (!this.stopped) {
      try {
        this.abort = new AbortController();
        const updates = await this.api('getUpdates', { offset: this.state.offset, timeout: this.pollSeconds, allowed_updates: ['message', 'callback_query'] }, { signal: this.abort.signal });
        if (first) {
          first = false;
          this.emit('ready');
        }
        for (const u of updates) {
          // Moved on before the update is handled: a crash then loses one message, where the
          // other order would run a task twice.
          this.state.offset = u.update_id + 1;
          this.save();
          try {
            if (u.message) this.onMessage(u.message);
            else if (u.callback_query) this.onCallback(u.callback_query);
          } catch (e) {
            this.log(`Telegram: could not read an update (${e.message})`);
          }
        }
      } catch (e) {
        if (this.stopped) break;
        this.log(e.code === 409
          ? 'Telegram: another program is reading this bot\'s messages (a second beckon?). Trying again.'
          : `Telegram connection error: ${e.message}`);
        await this.sleep(e.code === 409 ? 10_000 : 3000);
      }
    }
  }

  async stop() {
    this.stopped = true;
    this.abort?.abort();
    for (const pressed of this.callbacks.values()) clearTimeout(pressed.timer);
    this.callbacks.clear();
    await this.polling?.catch(() => {});
    await this.idle();
  }

  onMessage(m) {
    if (!m.from || m.from.is_bot || !m.chat) return;
    const chat = m.chat;
    const priv = chat.type === 'private';
    const c = this.chat(chat.id);
    c.title = priv ? [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') : chat.title ?? 'group';
    c.type = chat.type;
    this.state.users[m.from.id] = { name: [m.from.first_name, m.from.last_name].filter(Boolean).join(' ') || m.from.username || String(m.from.id), username: m.from.username ?? null };

    let text = String(m.text ?? m.caption ?? '');
    const file = m.document?.file_name ?? (m.photo ? 'a photo' : m.video ? 'a video' : m.voice ? 'a voice message' : null);
    if (!text && !file) return; // someone joined, a pinned message, and the like
    const channel = tgChannel(chat.id);
    const ts = tsOf(m);

    // "@yourbot", anywhere in the text, is a mention; in a group, so is a reply to the bot.
    const username = this.bot?.username;
    let mentioned = false;
    if (username) {
      const at = new RegExp(`@${username.replace(/[^\w]/g, '')}\\b`, 'ig');
      if (at.test(text)) {
        mentioned = true;
        text = text.replace(at, '').replace(/[ \t]{2,}/g, ' ').trim();
      }
    }
    if (m.reply_to_message?.from?.id === this.bot?.id) mentioned = true;

    // /new fix the form, /stop, /status, /link myapp: a command is the same words without the slash.
    let fresh = this.fresh.delete(chat.id);
    let command = null;
    const slash = /^\/([a-z_]+)\s*([\s\S]*)$/i.exec(text);
    if (slash) {
      command = slash[1].toLowerCase();
      const rest = slash[2].trim();
      if (!priv) mentioned = true;
      if (command === 'new') {
        if (!rest) {
          this.fresh.add(chat.id);
          this.send(chat.id, 'OK. Your next message starts a new task.').catch(() => {});
          return;
        }
        fresh = true;
        command = null;
        text = rest;
      } else if (command === 'start') {
        text = rest || 'help';
      } else {
        text = rest ? `${command} ${rest}` : command;
      }
    }
    if (!priv && !mentioned && !m.reply_to_message) return;
    if (file && !text) {
      this.send(chat.id, 'I cannot read files sent in Telegram yet. Tell me the task in words.', { replyTo: m.message_id }).catch(() => {});
      return;
    }
    if (file) text += `\n\n(${file} was attached, but beckon cannot read files sent in Telegram yet.)`;

    // The task this message belongs to.
    let thread = null;
    if (command === 'stop') {
      thread = c.current;
    } else if (command) {
      this.commands.add(`${chat.id}:${ts}`);
      if (this.commands.size > 200) this.commands.delete(this.commands.values().next().value);
    } else if (m.reply_to_message && !fresh) {
      const r = m.reply_to_message;
      thread = c.msgs[r.message_id] ?? tsOf(r);
      if (!c.msgs[r.message_id] && (r.text ?? r.caption)) {
        // A reply to something beckon never answered: what it says is the context of the request.
        this.remember(channel, thread, { user: r.from?.is_bot ? undefined : tgUser(r.from?.id), username: r.from?.first_name ?? 'someone', text: escapeSlack(r.text ?? r.caption), ts: thread });
      }
    } else if (priv && !fresh && c.current && this.now() - c.at < this.continueMs) {
      thread = c.current;
    }
    if (!command) {
      c.msgs[m.message_id] = thread ?? ts;
      c.current = thread ?? ts;
      c.at = this.now();
      this.remember(channel, thread ?? ts, { user: tgUser(m.from.id), text: escapeSlack(text), ts });
    }
    this.save();
    this.emit('event', {
      type: mentioned ? 'app_mention' : 'message',
      channel,
      channel_type: priv ? 'im' : 'group',
      user: tgUser(m.from.id),
      text: escapeSlack(text),
      ts,
      ...(thread && thread !== ts ? { thread_ts: thread } : {}),
    });
  }

  onCallback(q) {
    const user = tgUser(q.from.id);
    this.state.users[q.from.id] ??= { name: [q.from.first_name, q.from.last_name].filter(Boolean).join(' ') || String(q.from.id), username: q.from.username ?? null };
    const data = String(q.data ?? '');
    const long = this.longData.get(data);
    const cut = data.indexOf('|');
    if (!long && (data.startsWith('cb:') || cut < 0)) {
      this.api('answerCallbackQuery', { callback_query_id: q.id, text: 'This button no longer works. Ask again in a message.', show_alert: true }).catch(() => {});
      return;
    }
    const action = long ?? { action: data.slice(0, cut), value: data.slice(cut + 1) };
    // Telegram shows a spinner on the button until it is answered. beckon may answer with a
    // line of its own (see ephemeral); if it does not, an empty answer goes out.
    const timer = setTimeout(() => {
      this.callbacks.delete(user);
      this.api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    }, this.answerMs);
    timer.unref?.();
    const before = this.callbacks.get(user);
    if (before) clearTimeout(before.timer);
    this.callbacks.set(user, { id: q.id, timer });
    this.emit('interactive', {
      type: 'block_actions',
      user: { id: user },
      channel: q.message?.chat ? { id: tgChannel(q.message.chat.id) } : undefined,
      message: q.message?.date ? { ts: tsOf(q.message) } : undefined,
      actions: [{ action_id: action.action, value: action.value }],
    });
  }
}
