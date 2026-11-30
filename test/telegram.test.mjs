import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Beckon } from '../src/daemon.mjs';
import { validateConfig } from '../src/config.mjs';
import { StateStore } from '../src/state.mjs';
import { startHookServer } from '../src/hookserver.mjs';
import { ChatRouter } from '../src/chat.mjs';
import { slackFiles } from '../src/images.mjs';
import { TelegramChat, tgUser, tgChannel, chatIdOf, isTelegram, tsOf, idOfTs, mrkdwnToHtml, markdownToHtml, renderMessage, plainOf } from '../src/telegram.mjs';
import { FakeSlack, FAKE_CLAUDE, HOOK_SCRIPT, tempDir, waitFor } from './helpers.mjs';

const TOKEN = '123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

// Answers the Bot API the way Telegram does, and holds getUpdates open until an update comes.
class FakeTelegram {
  constructor() {
    this.calls = [];
    this.n = 100;
    this.clock = 1800000000;
    this.updates = [];
    this.updateId = 500;
    this.waiting = null;
    this.failures = [];
    this.fetch = this.fetch.bind(this);
  }

  failOnce(method, error) {
    this.failures.push({ method, error });
  }

  push(update) {
    this.updates.push({ update_id: ++this.updateId, ...update });
    this.waiting?.();
  }

  message(chat, from, text, extra = {}) {
    const m = { message_id: ++this.n, date: ++this.clock, chat, from, text, ...extra };
    this.push({ message: m });
    return m;
  }

  press(from, message, data) {
    this.push({ callback_query: { id: `cq${this.updateId}`, from, message, data } });
  }

  find(method, pred = () => true) {
    return this.calls.filter((c) => c.method === method && pred(c.params));
  }

  sent() {
    return this.find('sendMessage').map((c) => c.params);
  }

  async fetch(url, options = {}) {
    const method = /\/bot[^/]+\/(\w+)$/.exec(url)[1];
    const form = typeof options.body !== 'string';
    const params = form ? Object.fromEntries([...options.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : { name: v.name, size: v.size }])) : JSON.parse(options.body);
    const reply = (result) => ({ status: 200, json: async () => ({ ok: true, result }) });
    const error = (code, description, parameters) => ({ status: code, json: async () => ({ ok: false, error_code: code, description, parameters }) });
    if (method === 'getUpdates') {
      for (;;) {
        const ready = this.updates.filter((u) => params.offset === undefined || u.update_id >= params.offset);
        if (ready.length) {
          this.calls.push({ method, params });
          return reply(ready);
        }
        await new Promise((resolve, reject) => {
          this.waiting = resolve;
          options.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      }
    }
    this.calls.push({ method, params });
    const at = this.failures.findIndex((f) => f.method === method);
    if (at >= 0) {
      const [{ error: e }] = this.failures.splice(at, 1);
      return error(e.code, e.description, e.parameters);
    }
    if (method === 'getMe') return reply({ id: 999, is_bot: true, first_name: 'beckon', username: 'acme_beckon_bot' });
    if (/^send/.test(method) || method === 'editMessageText') {
      return reply({ message_id: method === 'editMessageText' ? params.message_id : ++this.n, date: ++this.clock, chat: { id: Number(params.chat_id) }, text: params.text });
    }
    return reply(true);
  }
}

const ME = { id: 42, is_bot: false, first_name: 'Thi', last_name: 'Ho', username: 'thi' };
const OTHER = { id: 77, is_bot: false, first_name: 'Tung' };
const PRIVATE = { id: 42, type: 'private' };
const GROUP = { id: -100123, type: 'supergroup', title: 'Shop team' };

async function chat(options = {}) {
  const api = new FakeTelegram();
  const logs = [];
  let time = 1_000_000;
  const tg = new TelegramChat(TOKEN, { fetchImpl: api.fetch, log: (m) => logs.push(m), sleep: async () => {}, now: () => time, editGapMs: 0, answerMs: 30, ...options });
  const events = [];
  const presses = [];
  tg.on('event', (e) => events.push(e));
  tg.on('interactive', (p) => presses.push(p));
  await tg.start();
  return { api, tg, events, presses, logs, tick: (ms) => { time += ms; }, close: () => tg.stop() };
}

test('Telegram chats and people get IDs beckon can tell from Slack\'s', () => {
  assert.equal(tgUser(42), 'UTG42');
  assert.equal(tgChannel(42), 'TG42');
  assert.equal(tgChannel(-100123), 'TGN100123');
  assert.equal(chatIdOf('TG42'), 42);
  assert.equal(chatIdOf('TGN100123'), -100123);
  assert.equal(chatIdOf('UTG42'), 42);
  for (const slack of ['C0B1RFLTC20', 'D0CKR8T7GES', 'U0AN6F7M7NV', 'UTGX42', '#shop', null]) assert.equal(isTelegram(slack), false, String(slack));
  assert.match('UTG42', /^[UW][A-Z0-9]+$/, 'a Telegram person fits the config\'s "users"');
  const m = { message_id: 7, date: 1800000001 };
  assert.equal(tsOf(m), '1800000001.000007');
  assert.equal(idOfTs(tsOf(m)), 7);
  assert.equal(idOfTs('1800000001.1234567'), 1234567);
});

test('Slack mrkdwn becomes Telegram HTML', () => {
  const names = { user: (id) => (id === 42 ? 'Thi Ho' : null), chat: () => 'Shop team' };
  assert.equal(mrkdwnToHtml('*bold* and _soft_ and ~gone~', names), '<b>bold</b> and <i>soft</i> and <s>gone</s>');
  assert.equal(mrkdwnToHtml('run `a < b && c`', names), 'run <code>a &lt; b &amp;&amp; c</code>');
  assert.equal(mrkdwnToHtml('```\nif (a &lt; b) {}\n```', names), '<pre>if (a &lt; b) {}</pre>');
  assert.equal(mrkdwnToHtml('see <https://x.dev/a?b=1&amp;c=2|the page>', names), 'see <a href="https://x.dev/a?b=1&amp;c=2">the page</a>');
  assert.equal(mrkdwnToHtml(':raised_hand: <@UTG42> approval needed', names), '✋ <a href="tg://user?id=42">Thi Ho</a> approval needed');
  assert.equal(mrkdwnToHtml('only <@U0AN6F7M7NV>, <@UTG42> can', names), 'only <a href="tg://user?id=42">Thi Ho</a> can', 'a Slack person is not mentioned in Telegram');
  assert.equal(mrkdwnToHtml('1 &lt; 2 & a <b> tag', names), '1 &lt; 2 &amp; a &lt;b&gt; tag', 'stray angle brackets are escaped, not sent as tags');
  assert.equal(mrkdwnToHtml('*<@UTG42>* has been in one step', names), '<b><a href="tg://user?id=42">Thi Ho</a></b> has been in one step');
  assert.equal(mrkdwnToHtml('snake_case_name and 2*3*4', names), 'snake_case_name and 2*3*4');
});

test('Claude\'s markdown becomes Telegram HTML', () => {
  assert.equal(markdownToHtml('## Result\n\n**Fixed** the *form*.'), '<b>Result</b>\n\n<b>Fixed</b> the <i>form</i>.');
  assert.equal(markdownToHtml('- one\n- two\n  * inner'), '• one\n• two\n  • inner');
  assert.equal(markdownToHtml('See [PR #7](https://github.com/a/b/pull/7).'), 'See <a href="https://github.com/a/b/pull/7">PR #7</a>.');
  assert.equal(markdownToHtml('```js\nif (a < b) {}\n```'), '<pre><code class="language-js">if (a &lt; b) {}</code></pre>');
  assert.equal(markdownToHtml('use `<div>` & co'), 'use <code>&lt;div&gt;</code> &amp; co');
  assert.equal(markdownToHtml('| a | b |\n|---|---|\n| 1 | 2 |\n\nafter'), '<pre>| a | b |\n|---|---|\n| 1 | 2 |</pre>\n\nafter');
  assert.equal(markdownToHtml('> quoted\n> more\n\nplain'), '<blockquote>quoted\nmore</blockquote>\n\nplain');
  assert.equal(markdownToHtml('a_b_c and 2 * 3 * 4'), 'a_b_c and 2 * 3 * 4');
  assert.equal(plainOf('<b>Done</b> &lt;ok&gt; <a href="https://x.dev">x</a>'), 'Done <ok> x');
});

test('a message with blocks becomes text and buttons', () => {
  const body = {
    text: 'Approval needed: deploy',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: ':raised_hand: approval needed: *deploy*\n```vercel --prod```' } },
      { type: 'actions', elements: [
        { type: 'button', text: { type: 'plain_text', text: 'Allow' }, action_id: 'beckon_allow', value: 'id1', style: 'primary' },
        { type: 'button', text: { type: 'plain_text', text: 'Deny' }, action_id: 'beckon_deny', value: 'id1', style: 'danger' },
        { type: 'button', text: { type: 'plain_text', text: 'Enter securely' }, url: 'https://relay.example/x', action_id: 'beckon_secret_open' },
      ] },
    ],
  };
  const { messages, keyboard } = renderMessage(body);
  assert.deepEqual(messages, ['✋ approval needed: <b>deploy</b>\n<pre>vercel --prod</pre>']);
  assert.deepEqual(keyboard, [[
    { text: 'Allow', callback_data: 'beckon_allow|id1', style: 'success' },
    { text: 'Deny', callback_data: 'beckon_deny|id1', style: 'danger' },
    { text: 'Enter securely', url: 'https://relay.example/x' },
  ]]);

  const plan = renderMessage({ text: 'x', username: 'QA', blocks: [
    { type: 'plan', title: 'Working · 12s', tasks: [{ title: 'Run `npm test`', status: 'complete' }, { title: 'Edit a.ts', status: 'in_progress' }, { title: 'Push', status: 'error' }] },
    { type: 'markdown', text: 'All **good**.' },
  ] });
  assert.deepEqual(plan.messages, ['<b>QA</b>\n<b>Working · 12s</b>\n✓ Run <code>npm test</code>\n… Edit a.ts\n✗ Push\n\nAll <b>good</b>.']);
  assert.equal(plan.keyboard, null);

  const long = renderMessage({ text: 'x', blocks: [{ type: 'markdown', text: Array.from({ length: 200 }, (_, i) => `Paragraph ${i} ${'word '.repeat(12)}`).join('\n\n') }] });
  assert.ok(long.messages.length > 2, 'a long answer is cut into several messages');
  assert.ok(long.messages.every((m) => m.length <= 4000));
});

test('posting: HTML without link previews, and the ts gives the message back', async () => {
  const { api, tg, close } = await chat();
  const first = await tg.call('chat.postMessage', { channel: 'TG42', text: '*hello* <@UTG42>' });
  const [sent] = api.sent();
  assert.equal(sent.chat_id, 42);
  assert.equal(sent.parse_mode, 'HTML');
  assert.deepEqual(sent.link_preview_options, { is_disabled: true });
  assert.equal(sent.text, '<b>hello</b> <a href="tg://user?id=42">you</a>');
  assert.equal(sent.reply_parameters, undefined);
  assert.match(first.ts, /^\d+\.\d{6}$/);

  // In a private chat the task at hand is not quoted; a second task is.
  await tg.call('chat.postMessage', { channel: 'TG42', thread_ts: first.ts, text: 'step' });
  assert.equal(api.sent()[1].reply_parameters, undefined);
  const second = await tg.call('chat.postMessage', { channel: 'TG42', text: 'another task' });
  await tg.call('chat.postMessage', { channel: 'TG42', thread_ts: first.ts, text: 'late answer to the first' });
  assert.deepEqual(api.sent()[3].reply_parameters, { message_id: idOfTs(first.ts), allow_sending_without_reply: true });
  assert.notEqual(second.ts, first.ts);

  // In a group every answer quotes the request.
  await tg.call('chat.postMessage', { channel: 'TGN100123', thread_ts: '1800000001.000050', text: 'on it' });
  assert.equal(api.sent()[4].chat_id, -100123);
  assert.equal(api.sent()[4].reply_parameters.message_id, 50);
  await close();
});

test('a long answer goes out as several messages and is deleted as one', async () => {
  const { api, tg, close } = await chat();
  const text = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} ${'word '.repeat(12)}`).join('\n\n');
  const posted = await tg.call('chat.postMessage', { channel: 'TG42', text: 'x', blocks: [{ type: 'markdown', text }, { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Stop' }, action_id: 'beckon_stop', value: 'k' }] }] });
  const sent = api.sent();
  assert.ok(sent.length > 2);
  assert.ok(sent.slice(0, -1).every((p) => !p.reply_markup), 'the buttons go under the last message only');
  assert.deepEqual(sent.at(-1).reply_markup, { inline_keyboard: [[{ text: 'Stop', callback_data: 'beckon_stop|k' }]] });
  await tg.call('chat.delete', { channel: 'TG42', ts: posted.ts });
  assert.equal(api.find('deleteMessage').length, sent.length);
  await close();
});

test('edits: only the newest waits its turn, an unchanged one is not an error, buttons are replaced', async () => {
  const { api, tg, logs, close } = await chat({ editGapMs: 60_000 });
  const posted = await tg.call('chat.postMessage', { channel: 'TG42', text: 'Working' });
  await tg.call('chat.update', { channel: 'TG42', ts: posted.ts, text: 'step 1' });
  await tg.idle();
  assert.equal(api.find('editMessageText').length, 1);
  await tg.call('chat.update', { channel: 'TG42', ts: posted.ts, text: 'step 2' });
  await tg.call('chat.update', { channel: 'TG42', ts: posted.ts, text: 'step 3' });
  assert.equal(api.find('editMessageText').length, 1, 'too soon after the last edit: these wait');
  api.failOnce('editMessageText', { code: 400, description: 'Bad Request: message is not modified' });
  await tg.idle();
  const edits = api.find('editMessageText');
  assert.equal(edits.length, 2, 'step 2 was never sent');
  assert.equal(edits[1].params.text, 'step 3');
  assert.equal(edits[1].params.message_id, idOfTs(posted.ts));
  assert.deepEqual(edits[1].params.reply_markup, { inline_keyboard: [] });
  assert.deepEqual(logs, []);

  // An edit that is still waiting when the message is deleted is dropped.
  await tg.call('chat.update', { channel: 'TG42', ts: posted.ts, text: 'step 4' });
  await tg.call('chat.delete', { channel: 'TG42', ts: posted.ts });
  await tg.idle();
  assert.equal(api.find('editMessageText').length, 2);
  assert.equal(api.find('deleteMessage').length, 1);
  await close();
});

test('text Telegram cannot parse is sent again as plain text; a rate limit is waited out', async () => {
  const { api, tg, close } = await chat();
  api.failOnce('sendMessage', { code: 400, description: 'Bad Request: can\'t parse entities: Unsupported start tag "x" at byte offset 3' });
  await tg.call('chat.postMessage', { channel: 'TG42', text: '*a* &lt;x&gt;' });
  const [bad, plain] = api.sent();
  assert.equal(bad.parse_mode, 'HTML');
  assert.equal(plain.parse_mode, undefined);
  assert.equal(plain.text, 'a <x>');

  api.failOnce('sendMessage', { code: 429, description: 'Too Many Requests: retry after 2', parameters: { retry_after: 2 } });
  const posted = await tg.call('chat.postMessage', { channel: 'TG42', text: 'again' });
  assert.ok(posted.ts);
  assert.equal(api.sent().length, 4);
  await close();
});

test('an error never carries the bot token', async () => {
  const tg = new TelegramChat(TOKEN, { fetchImpl: async (url) => { throw new Error(`connect ECONNREFUSED ${url}`); } });
  await assert.rejects(tg.call('auth.test'), (e) => !e.message.includes(TOKEN) && /no connection to Telegram/.test(e.message));
});

test('reactions use the emoji Telegram allows, and a notice answers the button that was pressed', async () => {
  const { api, tg, presses, close } = await chat();
  await tg.call('reactions.add', { channel: 'TG42', timestamp: '1800000001.000007', name: 'eyes' });
  assert.deepEqual(api.find('setMessageReaction')[0].params, { chat_id: 42, message_id: 7, reaction: [{ type: 'emoji', emoji: '👀' }] });
  await tg.call('reactions.add', { channel: 'TG42', timestamp: '1800000001.000007', name: 'unknown_one' });
  assert.equal(api.find('setMessageReaction').length, 1);

  api.press(OTHER, { message_id: 9, date: 1800000002, chat: GROUP }, 'beckon_allow|id1');
  await waitFor(() => presses.length === 1);
  assert.deepEqual(presses[0], { type: 'block_actions', user: { id: 'UTG77' }, channel: { id: 'TGN100123' }, message: { ts: '1800000002.000009' }, actions: [{ action_id: 'beckon_allow', value: 'id1' }] });
  await tg.call('chat.postEphemeral', { channel: 'TGN100123', user: 'UTG77', text: 'Only the people listed in beckon\'s config can do that.' });
  const [answer] = api.find('answerCallbackQuery');
  assert.equal(answer.params.show_alert, true);
  assert.equal(answer.params.text, 'Only the people listed in beckon\'s config can do that.');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(api.find('answerCallbackQuery').length, 1, 'the press is answered once');

  // A press beckon says nothing about still gets its answer, so the button stops spinning.
  api.press(ME, { message_id: 9, date: 1800000002, chat: GROUP }, 'beckon_deny|id1');
  await waitFor(() => api.find('answerCallbackQuery').length === 2);
  assert.equal(api.find('answerCallbackQuery')[1].params.text, undefined);

  // A button from before a restart, whose data beckon no longer has.
  api.press(ME, { message_id: 9, date: 1800000002, chat: GROUP }, 'cb:1:abc');
  await waitFor(() => api.find('answerCallbackQuery').length === 3);
  assert.equal(presses.length, 2);
  await close();
});

test('a button whose data is too long for Telegram still comes back whole', async () => {
  const { api, tg, presses, close } = await chat();
  const value = 'v'.repeat(80);
  await tg.call('chat.postMessage', { channel: 'TG42', text: 'x', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'x' } }, { type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Allow' }, action_id: 'beckon_allow', value }] }] });
  const data = api.sent()[0].reply_markup.inline_keyboard[0][0].callback_data;
  assert.ok(Buffer.byteLength(data) <= 64);
  api.press(ME, { message_id: 101, date: 1800000001, chat: PRIVATE }, data);
  await waitFor(() => presses.length === 1);
  assert.deepEqual(presses[0].actions, [{ action_id: 'beckon_allow', value }]);
  await close();
});

test('files go as a photo, a video or a document, with the title as caption', async () => {
  const { api, tg, close } = await chat();
  const dir = tempDir();
  const png = join(dir, 'shot.png');
  const pdf = join(dir, 'report.pdf');
  writeFileSync(png, 'png-bytes');
  writeFileSync(pdf, 'pdf-bytes');
  await tg.upload({ channel: 'TG42', threadTs: '1800000001.000007', path: png, filename: 'shot.png', title: 'Checkout on iPhone', comment: 'Pay works' });
  const [photo] = api.find('sendPhoto');
  assert.equal(photo.params.chat_id, '42');
  assert.equal(photo.params.caption, 'Checkout on iPhone\nPay works');
  assert.deepEqual(JSON.parse(photo.params.reply_parameters), { message_id: 7, allow_sending_without_reply: true });
  assert.equal(photo.params.photo.name, 'shot.png');
  await tg.upload({ channel: 'TG42', path: pdf, filename: 'report.pdf', title: 'report.pdf' });
  const [doc] = api.find('sendDocument');
  assert.equal(doc.params.document.name, 'report.pdf');
  assert.equal(doc.params.caption, undefined, 'a title that is only the file name adds nothing');
  await close();
});

test('a private chat: the first message starts a task, the next ones continue it for an hour', async () => {
  const { api, events, tick, close } = await chat();
  const first = api.message(PRIVATE, ME, 'fix the <form> & test it');
  await waitFor(() => events.length === 1);
  assert.deepEqual(events[0], { type: 'message', channel: 'TG42', channel_type: 'im', user: 'UTG42', text: 'fix the &lt;form&gt; &amp; test it', ts: tsOf(first) });

  tick(10 * 60_000);
  api.message(PRIVATE, ME, 'also the footer');
  await waitFor(() => events.length === 2);
  assert.equal(events[1].thread_ts, tsOf(first), 'ten minutes later: the same task');

  tick(61 * 60_000);
  const later = api.message(PRIVATE, ME, 'what is the build status?');
  await waitFor(() => events.length === 3);
  assert.equal(events[2].thread_ts, undefined, 'after an hour of silence: a new task');

  // A reply to a message of the first task goes back to it, whatever the time.
  api.message(PRIVATE, ME, 'one more thing here', { reply_to_message: first });
  await waitFor(() => events.length === 4);
  assert.equal(events[3].thread_ts, tsOf(first));
  assert.notEqual(tsOf(later), tsOf(first));
  await close();
});

test('/new starts a fresh task, with the task or before it', async () => {
  const { api, events, close } = await chat();
  api.message(PRIVATE, ME, 'task one');
  await waitFor(() => events.length === 1);
  api.message(PRIVATE, ME, '/new task two');
  await waitFor(() => events.length === 2);
  assert.equal(events[1].text, 'task two');
  assert.equal(events[1].thread_ts, undefined);

  api.message(PRIVATE, ME, '/new');
  await waitFor(() => api.sent().length === 1);
  assert.equal(api.sent()[0].text, 'OK. Your next message starts a new task.');
  assert.equal(events.length, 2);
  api.message(PRIVATE, ME, 'task three');
  await waitFor(() => events.length === 3);
  assert.equal(events[2].thread_ts, undefined);
  api.message(PRIVATE, ME, 'and more of three');
  await waitFor(() => events.length === 4);
  assert.equal(events[3].thread_ts, events[2].ts);
  await close();
});

test('commands: /status is not a task, /stop goes to the task at hand, /start is help', async () => {
  const { api, tg, events, close } = await chat();
  const task = api.message(PRIVATE, ME, 'long task');
  await waitFor(() => events.length === 1);
  const status = api.message(PRIVATE, ME, '/status');
  await waitFor(() => events.length === 2);
  assert.equal(events[1].text, 'status');
  assert.equal(events[1].thread_ts, undefined, 'a command stands on its own');
  // beckon answers the command in "its thread"; the chat stays on the task.
  await tg.call('chat.postMessage', { channel: 'TG42', thread_ts: tsOf(status), text: 'Nothing is running.' });
  api.message(PRIVATE, ME, 'carry on');
  await waitFor(() => events.length === 3);
  assert.equal(events[2].thread_ts, tsOf(task));

  api.message(PRIVATE, ME, '/stop');
  await waitFor(() => events.length === 4);
  assert.equal(events[3].text, 'stop');
  assert.equal(events[3].thread_ts, tsOf(task));

  api.message(PRIVATE, ME, '/start');
  await waitFor(() => events.length === 5);
  assert.equal(events[4].text, 'help');
  api.message(PRIVATE, ME, '/link myapp');
  await waitFor(() => events.length === 6);
  assert.equal(events[5].text, 'link myapp');
  await close();
});

test('a group: only a mention, a command or a reply reaches beckon', async () => {
  const { api, tg, events, close } = await chat();
  api.message(GROUP, OTHER, 'lunch?');
  const asked = api.message(GROUP, OTHER, '@acme_beckon_bot fix the signup form');
  await waitFor(() => events.length === 1);
  assert.deepEqual(events[0], { type: 'app_mention', channel: 'TGN100123', channel_type: 'group', user: 'UTG77', text: 'fix the signup form', ts: tsOf(asked) });

  // beckon answers; a reply to that answer continues the task without a mention.
  const answer = await tg.call('chat.postMessage', { channel: 'TGN100123', thread_ts: tsOf(asked), text: 'Which form?' });
  api.message(GROUP, OTHER, 'the one on /signup', { reply_to_message: { message_id: idOfTs(answer.ts), date: 1, chat: GROUP, from: { id: 999, is_bot: true } } });
  await waitFor(() => events.length === 2);
  assert.equal(events[1].thread_ts, tsOf(asked));
  assert.equal(events[1].type, 'app_mention', 'a reply to the bot counts as speaking to it');

  // A second mention without a reply is a new task, as in Slack.
  api.message(GROUP, ME, 'hey @Acme_Beckon_Bot what changed today?');
  await waitFor(() => events.length === 3);
  assert.equal(events[2].text, 'hey what changed today?');
  assert.equal(events[2].thread_ts, undefined);

  api.message(GROUP, ME, '/link@acme_beckon_bot shop');
  await waitFor(() => events.length === 4);
  assert.equal(events[3].text, 'link shop');
  assert.equal(events[3].type, 'app_mention');
  await close();
});

test('a mention in a reply to someone else\'s message brings that message as context', async () => {
  const { api, tg, events, close } = await chat();
  const report = { message_id: 60, date: 1800000050, chat: GROUP, from: OTHER, text: 'Login fails on Safari since <yesterday>' };
  api.message(GROUP, ME, '@acme_beckon_bot look into this', { reply_to_message: report });
  await waitFor(() => events.length === 1);
  assert.equal(events[0].thread_ts, tsOf(report));
  const context = await tg.call('conversations.replies', { channel: 'TGN100123', ts: tsOf(report) });
  assert.equal(context.messages[0].text, 'Login fails on Safari since &lt;yesterday&gt;');
  assert.equal(context.messages[0].user, 'UTG77');
  await close();
});

test('a file without words is turned down; with words the task goes on and says so', async () => {
  const { api, events, close } = await chat();
  api.message(PRIVATE, ME, undefined, { document: { file_name: 'orders.xlsx' } });
  await waitFor(() => api.sent().length === 1);
  assert.match(api.sent()[0].text, /cannot read files sent in Telegram yet/);
  assert.equal(events.length, 0);
  api.message(PRIVATE, ME, undefined, { caption: 'sum this up', photo: [{ file_id: 'p' }] });
  await waitFor(() => events.length === 1);
  assert.match(events[0].text, /^sum this up\n\n\(a photo was attached, but beckon cannot read files/);
  await close();
});

test('what was read is not read again after a restart', async () => {
  const dir = tempDir();
  const stateFile = join(dir, 'telegram.json');
  const first = await chat({ stateFile });
  const m = first.api.message(PRIVATE, ME, 'task one');
  await waitFor(() => first.events.length === 1);
  await first.close();
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(saved.offset, first.api.updateId + 1);
  assert.equal(saved.chats[42].current, tsOf(m));
  assert.equal(saved.users[42].name, 'Thi Ho');

  // The same Telegram, a new beckon: it asks from where it stopped and knows the task and the name.
  const tg = new TelegramChat(TOKEN, { fetchImpl: first.api.fetch, stateFile, sleep: async () => {}, now: () => 1_000_000 });
  const events = [];
  tg.on('event', (e) => events.push(e));
  await tg.start();
  first.api.message(PRIVATE, ME, 'and more');
  await waitFor(() => events.length === 1);
  assert.equal(events[0].thread_ts, tsOf(m));
  assert.equal(first.api.find('getUpdates').at(-1).params.offset, saved.offset);
  await tg.stop();
});

test('Slack and Telegram side by side: each call goes where its channel is', async () => {
  const slack = new FakeSlack();
  const { api, tg, close } = await chat();
  const router = new ChatRouter({ slack, telegram: tg });
  assert.equal((await router.call('auth.test')).user_id, 'UBOT', 'beckon is who Slack says it is');
  await router.call('chat.postMessage', { channel: 'CPROJ', text: '<@U1> <@UTG42> approval needed', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '<@U1>, <@UTG42> approval needed' } }] });
  await router.call('chat.postMessage', { channel: 'TG42', text: '<@U1> <@UTG42> approval needed' });
  await router.call('chat.postMessage', { channel: 'UTG42', text: 'a private link' });
  assert.equal(slack.posts().length, 1);
  assert.equal(slack.posts()[0].text, '<@U1> approval needed');
  assert.equal(slack.posts()[0].blocks[0].text.text, '<@U1>, approval needed');
  assert.deepEqual(api.sent().map((p) => [p.chat_id, p.text]), [[42, '<a href="tg://user?id=42">you</a> approval needed'], [42, 'a private link']]);
  await router.upload({ channel: 'CPROJ', path: '/x', filename: 'x.png' });
  assert.equal(slack.find('upload').length, 1);
  // Images people attach are downloaded from Slack through the router too.
  slack.files = { 'https://files/a.png': { type: 'image/png', bytes: Buffer.from('a') } };
  assert.equal((await router.download('https://files/a.png')).type, 'image/png');
  const { images } = await slackFiles(router, [{ name: 'a.png', mimetype: 'image/png', size: 1, original_w: 10, original_h: 10, url_private_download: 'https://files/a.png' }]);
  assert.equal(images.length, 1, 'the daemon sees a router that can download');

  const alone = new ChatRouter({ telegram: tg });
  assert.equal((await alone.call('auth.test')).user_id, 'UTG999');
  assert.deepEqual(await alone.call('conversations.list'), { ok: true, channels: [] });
  await assert.rejects(alone.call('chat.postMessage', { channel: 'CPROJ', text: 'x' }), /Slack is not set up/);
  assert.throws(() => new ChatRouter({}), /needs Slack or Telegram/);
  await close();
});

// ---- beckon itself, with Telegram as its only chat ----

async function beckonOnTelegram() {
  const home = tempDir();
  const { config, errors } = validateConfig({
    users: ['UTG42'],
    projects: { proj: { path: home, channels: [] } },
    defaultProject: 'proj',
    claudePath: FAKE_CLAUDE,
    approvalTimeoutMinutes: 1,
  });
  assert.deepEqual(errors, []);
  const t = await chat();
  const logFile = join(home, 'claude.log');
  const beckon = new Beckon({
    config,
    slack: new ChatRouter({ telegram: t.tg }),
    state: new StateStore(join(home, 'state.json')),
    worktreesDir: join(home, 'wt'),
    hookScript: HOOK_SCRIPT,
    env: { ...process.env, FAKE_CLAUDE_LOG: logFile },
    ensureWorktree: async ({ dir }) => {
      const created = !existsSync(dir);
      mkdirSync(dir, { recursive: true });
      return { created, ref: 'origin/main' };
    },
    removeWorktree: async () => ({ removed: true }),
    scanLeftovers: async () => ({ processes: [], containers: [], simulators: [], emulators: [] }),
  });
  const hook = await startHookServer((body) => beckon.onHook(body));
  await beckon.start({ hook, background: false });
  t.tg.on('event', (ev) => beckon.handleEvent(ev));
  t.tg.on('interactive', (p) => beckon.handleInteractive(p));
  const claudeRuns = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const done = () => waitFor(() => beckon.running.size === 0 && beckon.waiting.length === 0 && claudeRuns().length > 0);
  const close = async () => {
    await beckon.stopAll();
    await hook.close();
    await t.close();
  };
  return { ...t, beckon, claudeRuns, done, close };
}

test('beckon on Telegram: a message runs a task and the answer comes back to the chat', async () => {
  const { api, tg, claudeRuns, done, close } = await beckonOnTelegram();
  const asked = api.message(PRIVATE, ME, 'hi there');
  await done();
  await tg.idle();
  const [run] = claudeRuns();
  const prompt = run.argv[run.argv.indexOf('--append-system-prompt') + 1];
  assert.match(prompt, /this request came from Telegram, from <@UTG42>, and your final message is posted back to the Telegram chat/);
  assert.doesNotMatch(prompt, /Slack/);
  assert.ok(api.sent().some((p) => p.chat_id === 42 && /echo: hi there/.test(p.text)), 'the answer is in the chat');
  assert.deepEqual(api.find('setMessageReaction')[0].params.message_id, asked.message_id, 'the request got the eyes');
  assert.ok(api.sent().every((p) => p.parse_mode === 'HTML'));

  // The next message, sent right after, continues the same session.
  api.message(PRIVATE, ME, 'and again');
  await waitFor(() => claudeRuns().length === 2);
  await done();
  assert.ok(claudeRuns()[1].argv.includes('--resume'));
  await close();
});

test('beckon on Telegram: a risky command waits for the Allow button, and only an owner can press it', async () => {
  const { api, tg, beckon, done, close } = await beckonOnTelegram();
  api.message(PRIVATE, ME, 'RUN:npx vercel --prod');
  const ask = await waitFor(() => api.sent().find((p) => p.reply_markup?.inline_keyboard?.flat().some((b) => b.callback_data?.startsWith('beckon_allow|'))));
  assert.match(ask.text, /approval needed/);
  assert.match(ask.text, /<a href="tg:\/\/user\?id=42">Thi Ho<\/a>/, 'the owner is mentioned by name');
  const allow = ask.reply_markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith('beckon_allow|'));
  const message = { message_id: api.n, date: api.clock, chat: PRIVATE };

  api.press(OTHER, message, allow.callback_data);
  await waitFor(() => api.find('answerCallbackQuery').length === 1);
  assert.equal(api.find('answerCallbackQuery')[0].params.show_alert, true);
  assert.equal(beckon.approvals.size, 1, 'a stranger cannot approve');

  api.press(ME, message, allow.callback_data);
  await done();
  await tg.idle();
  assert.equal(beckon.approvals.size, 0);
  assert.ok(api.sent().some((p) => /ran npx vercel --prod/.test(p.text)), 'the command ran after Allow');
  await close();
});

test('beckon on Telegram: a stranger in a private chat is told who can give work', async () => {
  const { api, claudeRuns, close } = await beckonOnTelegram();
  api.message({ id: 77, type: 'private' }, OTHER, 'fix the build');
  const refusal = await waitFor(() => api.sent().find((p) => p.chat_id === 77));
  assert.match(refusal.text, /I cannot take work from you here: only <a href="tg:\/\/user\?id=42">/);
  assert.equal(claudeRuns().length, 0);
  await close();
});
