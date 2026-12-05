import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { Beckon } from '../src/daemon.mjs';
import { memoryDirs } from '../src/learn.mjs';
import { validateConfig } from '../src/config.mjs';
import { StateStore } from '../src/state.mjs';
import { startHookServer } from '../src/hookserver.mjs';
import { SecretBroker } from '../src/secrets.mjs';
import { PasskeyStore } from '../src/passkeys.mjs';
import { makeAuthenticator, registration, submission } from './phone.mjs';
import { fileURLToPath } from 'node:url';
import { FakeSlack, FAKE_CLAUDE, HOOK_SCRIPT, tempDir, waitFor } from './helpers.mjs';

async function setup({ config: extra = {}, env: extraEnv = {}, withFile = false, beckonOptions = {} } = {}) {
  const home = tempDir();
  const raw = {
    users: ['U1'],
    projects: {
      proj: { path: home, channels: ['#proj'], alwaysAsk: ['playwright test'] },
      other: { path: home, channels: [] },
    },
    defaultProject: 'proj',
    claudePath: FAKE_CLAUDE,
    approvalTimeoutMinutes: 1,
    ...extra,
  };
  const { config, errors } = validateConfig(raw);
  assert.deepEqual(errors, []);
  const configFile = withFile ? join(home, 'config.json') : null;
  if (configFile) writeFileSync(configFile, JSON.stringify(raw, null, 2));
  const slack = new FakeSlack();
  const state = new StateStore(join(home, 'state.json'));
  const logFile = join(home, 'claude.log');
  const beckon = new Beckon({
    config,
    slack,
    state,
    worktreesDir: join(home, 'wt'),
    hookScript: HOOK_SCRIPT,
    env: { ...process.env, FAKE_CLAUDE_LOG: logFile, ANTHROPIC_API_KEY: 'sk-should-be-removed', ...extraEnv },
    ensureWorktree: async ({ dir }) => {
      const created = !existsSync(dir);
      mkdirSync(dir, { recursive: true });
      return { created, ref: 'origin/main' };
    },
    removeWorktree: async () => ({ removed: true }),
    configFile,
    scanLeftovers: async () => ({ processes: [], containers: [], simulators: [], emulators: [] }),
    learnQuietMs: 50,
    ...beckonOptions,
  });
  const hook = await startHookServer((body) => beckon.onHook(body));
  await beckon.start({ hook, background: false });
  const claudeRuns = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const done = async () => {
    await waitFor(() => beckon.running.size === 0 && beckon.waiting.length === 0);
  };
  const close = async () => {
    await beckon.stopAll();
    await hook.close();
  };
  return { beckon, slack, state, claudeRuns, done, close, home, configFile };
}

let tsN = 0;
const msg = (extra) => ({ type: 'message', channel: 'CPROJ', channel_type: 'channel', user: 'U1', ts: `1800000000.${String(++tsN).padStart(6, '0')}`, ...extra });
const mention = (text, extra) => msg({ type: 'app_mention', text: `<@UBOT> ${text}`, ...extra });

function approvalId(slack, actionId = 'beckon_allow') {
  for (const p of slack.posts()) {
    const actions = p.blocks?.find((b) => b.type === 'actions');
    const btn = actions?.elements.find((e) => e.action_id === actionId);
    if (btn) return btn.value;
  }
  return null;
}

const click = (actionId, value, user = 'U1') => ({ type: 'block_actions', user: { id: user }, channel: { id: 'CPROJ' }, actions: [{ action_id: actionId, value }] });

test('a mention starts a thread, a reply resumes the same session', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup();
  const first = mention('hello there');
  await beckon.handleEvent(first);
  await done();
  assert.ok(slack.texts().includes('echo: hello there'));
  const thread = slack.posts().find((p) => p.text === 'Working…');
  assert.equal(thread.thread_ts, first.ts);

  const [run1] = claudeRuns();
  assert.ok(run1.argv.includes('--session-id'));
  assert.equal(run1.apiKey, null, 'ANTHROPIC_API_KEY must not reach claude');
  assert.ok(run1.cwd.includes(join('wt', 'proj')));
  const sid = run1.argv[run1.argv.indexOf('--session-id') + 1];

  await beckon.handleEvent(msg({ text: 'and again', thread_ts: first.ts }));
  await done();
  const run2 = claudeRuns()[1];
  assert.equal(run2.argv[run2.argv.indexOf('--resume') + 1], sid);
  assert.equal(run2.cwd, run1.cwd);
  assert.ok(slack.texts().includes('echo: and again'));

  const final = slack.posts().at(-1);
  assert.equal(final.blocks[0].type, 'plan');
  assert.match(final.blocks[0].title, /^Done in/);
  assert.equal(final.text, 'echo: and again', 'the notification shows the summary line');
  assert.ok(!final.blocks.some((b) => b.type === 'actions'), 'no Stop button once the run ends');
  assert.equal(slack.find('chat.delete').length, 2, 'each live progress message is replaced by the final one');
  await close();
});

test('images attached in Slack reach Claude as images: with words, alone, and from earlier in the thread', async () => {
  const { beckon, slack, done, close } = await setup();
  const file = (name) => ({ id: `F-${name}`, name, mimetype: 'image/png', size: 4, original_w: 400, original_h: 800, url_private_download: `https://files/${name}`, url_private: `https://files/${name}` });
  slack.files = { 'https://files/a.png': { type: 'image/png', bytes: Buffer.from('aaaa') }, 'https://files/b.png': { type: 'image/png', bytes: Buffer.from('bbbb') } };

  const first = mention('phần này hơi trống', { subtype: 'file_share', files: [file('a.png')] });
  await beckon.handleEvent(first);
  await done();
  assert.ok(slack.texts().includes('echo: [image image/png] phần này hơi trống'), slack.texts().join('\n'));

  // A reply with only a picture is still a message.
  await beckon.handleEvent(msg({ subtype: 'file_share', text: '', thread_ts: first.ts, files: [file('b.png')] }));
  await done();
  assert.ok(slack.texts().includes('echo: [image image/png] See the attached image.'));

  // Mentioned under someone's screenshot: the screenshot comes along, and is named in the thread lines.
  const root = msg({ text: 'trang hồ sơ', files: [file('a.png')] });
  slack.replies[root.ts] = [{ ts: root.ts, user: 'U2', text: 'trang hồ sơ', files: [file('a.png')] }];
  await beckon.handleEvent(mention('xem giúp', { thread_ts: root.ts }));
  await done();
  const last = slack.texts().find((t) => t?.includes('xem giúp'));
  assert.match(last, /^echo: \[image image\/png\] Earlier messages/);
  assert.match(last, /<@U2>: trang hồ sơ \[attached: a\.png\]/);
  await close();
});

test('an image beckon cannot download is named to Claude instead of dropped', async () => {
  const { beckon, slack, done, close } = await setup();
  await beckon.handleEvent(mention('xem ảnh', { files: [{ id: 'F9', name: 'x.png', mimetype: 'image/png', size: 4, original_w: 10, original_h: 10, url_private_download: 'https://files/x.png' }] }));
  await done();
  const reply = slack.texts().find((t) => t?.startsWith('echo:'));
  assert.match(reply, /^echo: xem ảnh\n\n\(x\.png is attached, but beckon cannot download files yet: its Slack app needs the files:read scope/);
  await close();
});

test('an approval button from a run that no longer exists says so instead of doing nothing', async () => {
  const { beckon, slack, close } = await setup();
  const stale = { ...click('beckon_allow', 'gone-approval-id'), message: { ts: '111.222' } };
  assert.equal(await beckon.handleInteractive(stale), false);
  const [update] = slack.find('chat.update', (b) => b.ts === '111.222');
  await close();
  assert.ok(update, 'the stale approval message is updated');
  assert.match(update.body.text, /already ended/);
  assert.deepEqual(update.body.blocks, [], 'its buttons are removed');
});

test('ignores bots and messages not meant for beckon', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup();
  await beckon.handleEvent(msg({ text: 'just chatting' }));
  await beckon.handleEvent(msg({ text: 'just chatting', user: 'U999' }));
  await beckon.handleEvent(mention('hi', { bot_id: 'B1', user: 'U1' }));
  await beckon.handleEvent(mention('hi', { subtype: 'message_changed' }));
  await done();
  assert.equal(claudeRuns().length, 0);
  assert.equal(slack.posts().length, 0, 'and it says nothing');
  await close();
});

test('anyone in a channel beckon is in can give it work, and the buttons stay with users', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup();
  await beckon.handleEvent(mention('RUN:npx vercel --prod', { user: 'U999' }));
  await waitFor(() => approvalId(slack));
  const ask = slack.posts().find((p) => p.text?.startsWith('Approval needed'));
  assert.match(ask.blocks[0].text.text, /<@U1> approval needed/, 'the approval goes to the people in users');

  await beckon.handleInteractive(click('beckon_allow', approvalId(slack), 'U999'));
  assert.equal(slack.find('chat.postEphemeral').length, 1);
  assert.equal(beckon.approvals.size, 1, 'the person who asked cannot approve their own task');

  await beckon.handleInteractive(click('beckon_allow', approvalId(slack)));
  await done();
  const [run] = claudeRuns();
  const prompt = run.argv[run.argv.indexOf('--append-system-prompt') + 1];
  assert.match(prompt, /from <@U999>/);
  assert.match(prompt, /<@U999> wrote in a channel beckon is in, and is not one of beckon's owners \(<@U1>\)/);
  assert.match(prompt, /Never show them a secret/);
  await close();
});

test('a task from someone in users carries no note about owners', async () => {
  const { beckon, claudeRuns, done, close } = await setup();
  await beckon.handleEvent(mention('hi'));
  await done();
  const [run] = claudeRuns();
  assert.doesNotMatch(run.argv[run.argv.indexOf('--append-system-prompt') + 1], /not one of beckon's owners/);
  await close();
});

test('artifacts: off unless the config turns them on; on, Claude gets its Artifact tool and is told when to use it', async () => {
  const off = await setup({ env: { CLAUDE_CODE_ARTIFACT: undefined } });
  await off.beckon.handleEvent(mention('hi'));
  await off.done();
  const [plain] = off.claudeRuns();
  assert.equal(plain.artifact, null, 'Claude Code\'s switch is left alone');
  assert.doesNotMatch(plain.argv[plain.argv.indexOf('--append-system-prompt') + 1], /Artifact tool/);
  await off.close();

  const on = await setup({ config: { artifacts: true }, env: { CLAUDE_CODE_ARTIFACT: undefined } });
  await on.beckon.handleEvent(mention('hi'));
  await on.done();
  const [run] = on.claudeRuns();
  assert.equal(run.artifact, '1');
  assert.match(run.argv[run.argv.indexOf('--append-system-prompt') + 1], /publish its HTML file with the Artifact tool and put the link in your final message/);
  await on.close();

  assert.deepEqual(validateConfig({ users: ['U1'], projects: { p: { path: '/tmp' } }, artifacts: 'yes' }).errors, ['artifacts: true or false']);
});

test('someone not in users cannot use a DM, and is told who can give work', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup();
  await beckon.handleEvent(msg({ channel: 'D999', channel_type: 'im', user: 'U999', text: 'fix the build' }));
  await done();
  assert.equal(claudeRuns().length, 0);
  const [refusal] = slack.posts();
  assert.equal(refusal.channel, 'D999');
  assert.match(refusal.text, /only <@U1> can give it in a DM\. Ask them to pass it on, or mention me in a channel I am in\./);
  await close();
});

test('a person from another workspace in a shared channel cannot give work', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup();
  beckon.teamId = 'T1';
  await beckon.handleEvent(mention('hi', { user: 'U999', user_team: 'T2', team: 'T1' }));
  await done();
  assert.equal(claudeRuns().length, 0);
  assert.match(slack.posts()[0].text, /only <@U1> can give it\. Ask them to pass it on\./);

  await beckon.handleEvent(mention('hi', { user: 'U998', team: 'T1' }));
  await done();
  assert.equal(claudeRuns().length, 1, 'a member of this workspace can');
  await close();
});

test('with openChannels off, only users give work; a stranger who mentions beckon is told so', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup({ config: { openChannels: false } });
  await beckon.handleEvent(mention('hi', { user: 'U999' }));
  await done();
  assert.equal(claudeRuns().length, 0);
  assert.equal(slack.posts().length, 1);
  assert.match(slack.posts()[0].text, /I cannot take work from you here: only <@U1> can give it\./);

  await beckon.handleEvent(mention('hi'));
  await done();
  assert.equal(claudeRuns().length, 1);
  await close();
});

test('only users change beckon\'s settings; a task that starts like a command still runs', async () => {
  const { beckon, slack, claudeRuns, done, close, configFile } = await setup({ withFile: true });
  const before = readFileSync(configFile, 'utf8');
  for (const text of ['link other', 'unlink', 'default other', 'add project x ~/x', 'remove project other', 'passkey']) {
    await beckon.handleEvent(mention(text, { user: 'U999' }));
  }
  await done();
  assert.equal(claudeRuns().length, 0);
  assert.equal(slack.texts().filter((t) => t === 'Only <@U1> can change beckon\'s settings.').length, 6);
  assert.equal(readFileSync(configFile, 'utf8'), before, 'the config file is untouched');

  await beckon.handleEvent(mention('projects', { user: 'U999' }));
  assert.ok(slack.texts().some((t) => t?.startsWith('*Projects*')), 'reading the project list is open');

  await beckon.handleEvent(mention('link the PR to the issue', { user: 'U999' }));
  await done();
  assert.equal(claudeRuns().length, 1);
  await close();
});

test('a mention by the bot ID, as Slack on a phone sometimes sends, counts as a mention', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup();
  await beckon.handleEvent(msg({ text: '<@BBOT> check the ads' }));
  await done();
  assert.equal(claudeRuns().length, 1);
  assert.ok(slack.texts().includes('echo: check the ads'), 'the mention is dropped from what Claude reads');
  await close();
});

test('the same message delivered as app_mention and message runs once', async () => {
  const { beckon, claudeRuns, done, close } = await setup();
  const m = mention('once');
  await beckon.handleEvent(m);
  await beckon.handleEvent({ ...m, type: 'message' });
  await done();
  assert.equal(claudeRuns().length, 1);
  await close();
});

test('a risky command waits for the button and runs after Allow', async () => {
  const { beckon, slack, done, close } = await setup();
  await beckon.handleEvent(mention('RUN:npx vercel --prod'));
  await waitFor(() => approvalId(slack));
  const ask = slack.posts().find((p) => p.text?.startsWith('Approval needed'));
  assert.match(ask.blocks[0].text.text, /<@U1> approval needed: deploy or change production/);
  assert.ok(!approvalId(slack, 'beckon_allow_all'), 'risky actions are approved one at a time');

  await beckon.handleInteractive(click('beckon_allow', approvalId(slack), 'U999'));
  assert.equal(slack.find('chat.postEphemeral').length, 1);
  assert.equal(beckon.approvals.size, 1, 'a stranger cannot approve');

  const askTs = slack.posts().indexOf(ask);
  await beckon.handleInteractive(click('beckon_allow', approvalId(slack)));
  await done();
  assert.ok(slack.texts().includes('ran npx vercel --prod'));
  assert.ok(slack.find('chat.delete').some((c) => c.body.ts === `1700000000.${String(askTs + 1).padStart(6, '0')}`), 'the approval question is removed once answered');
  const plan = slack.posts().at(-1).blocks[0];
  const step = plan.tasks.find((x) => x.title.startsWith('Approval: deploy'));
  assert.equal(step.status, 'complete');
  assert.match(step.output.elements[0].elements[0].text, /allowed in Slack/);
  await close();
});

test('a run that leaves its browser tabs open is sent back to close them', async () => {
  const { beckon, slack, done, close } = await setup();
  await beckon.handleEvent(mention('TABS'));
  await done();
  const reply = slack.texts().find((t) => t?.startsWith('reminded'));
  assert.match(reply, /^reminded 1: .*tabId 111/);

  await beckon.handleEvent(mention('TABS STUBBORN'));
  await done();
  assert.ok(slack.texts().some((t) => t?.startsWith('reminded 2:')), 'gives up after two reminders');

  await beckon.handleEvent(mention('hello'));
  await done();
  assert.ok(slack.texts().some((t) => t === 'echo: hello'), 'runs without tabs are not held up');
  await close();
});

test('Deny tells claude not to work around it', async () => {
  const { beckon, slack, done, close } = await setup();
  await beckon.handleEvent(mention('RUN:git push origin main'));
  await waitFor(() => approvalId(slack, 'beckon_deny'));
  await beckon.handleInteractive(click('beckon_deny', approvalId(slack, 'beckon_deny')));
  await done();
  const reply = slack.texts().find((t) => t?.startsWith('denied:'));
  assert.match(reply, /denied this in Slack\. Do not reach the same result another way/);
  await close();
});

test('project rules ask too; harmless commands run without asking', async () => {
  const { beckon, slack, done, close } = await setup();
  await beckon.handleEvent(mention('RUN:pnpm exec playwright test'));
  await waitFor(() => approvalId(slack));
  await beckon.handleInteractive(click('beckon_allow', approvalId(slack)));
  await done();

  const before = slack.posts().length;
  await beckon.handleEvent(mention('RUN:pnpm test'));
  await done();
  assert.ok(slack.texts().includes('ran pnpm test'));
  assert.ok(!slack.posts().slice(before).some((p) => p.text?.startsWith('Approval needed')));
  await close();
});

test('"Allow every ... in this thread" asks once for a kind of command, in that thread only', async () => {
  const { beckon, slack, done, close } = await setup();
  const asks = () => slack.posts().filter((p) => p.text?.startsWith('Approval needed'));
  const first = mention('RUN:pnpm exec playwright test tests/a.spec.ts');
  await beckon.handleEvent(first);
  await waitFor(() => approvalId(slack, 'beckon_allow_kind'));
  const offer = asks()[0].blocks[1].elements.find((e) => e.action_id === 'beckon_allow_kind');
  assert.equal(offer.text.text, 'Allow every "playwright test" in this thread');
  await beckon.handleInteractive(click('beckon_allow_kind', offer.value));
  await done();
  const key = Object.keys(beckon.state.threads)[0];
  assert.equal(beckon.state.threads[key].allowedKinds.length, 1);
  const step = slack.posts().at(-1).blocks[0].tasks.find((x) => x.title.startsWith('Approval:'));
  assert.match(step.output.elements[0].elements[0].text, /allowed in Slack, with every "playwright test" in this thread/);

  // The same kind again, with other arguments: it runs, and the card says why nobody was asked.
  await beckon.handleEvent(msg({ text: 'RUN:npx playwright test tests/b.spec.ts --headed', thread_ts: first.ts }));
  await done();
  assert.ok(slack.texts().includes('ran npx playwright test tests/b.spec.ts --headed'));
  assert.equal(asks().length, 1);
  const again = slack.posts().at(-1).blocks[0].tasks.find((x) => x.title.startsWith('Approval:'));
  assert.match(again.output.elements[0].elements[0].text, /allowed for this thread earlier/);

  // Another kind in the same thread still asks, also next to the allowed one.
  await beckon.handleEvent(msg({ text: 'RUN:npx playwright test && npx vercel --prod', thread_ts: first.ts }));
  await waitFor(() => asks().length === 2);
  assert.match(asks()[1].blocks[0].text.text, /deploy or change production/);
  const deny = (ask) => click('beckon_deny', ask.blocks[1].elements.find((e) => e.action_id === 'beckon_deny').value);
  await beckon.handleInteractive(deny(asks()[1]));
  await done();

  // Another thread starts from nothing.
  await beckon.handleEvent(mention('RUN:npx playwright test'));
  await waitFor(() => asks().length === 3);
  await beckon.handleInteractive(deny(asks()[2]));
  await done();
  await close();
});

test('a connector\'s own "are you sure?" is answered from Slack instead of holding the run', async () => {
  const { beckon, slack, done, close } = await setup();
  const asks = () => slack.posts().filter((p) => p.text?.startsWith('Approval needed'));
  const press = (action, ask) => click(action, ask.blocks[1].elements.find((e) => e.action_id === action).value);
  const step = (title) => slack.posts().at(-1).blocks[0].tasks.find((x) => x.title.startsWith(title)).output.elements[0].elements[0].text;

  // The person allows the call in Slack; the connector then asks to confirm that same call.
  await beckon.handleEvent(mention('CONFIRM'));
  await waitFor(() => asks().length === 1);
  assert.match(asks()[0].text, /a connector action that changes something/);
  await beckon.handleInteractive(press('beckon_allow', asks()[0]));
  await done();
  assert.equal(slack.posts().at(-1).text, 'confirm: accept (hook)');
  assert.equal(asks().length, 1, 'one question for one call');
  assert.match(step('Confirmation: claude.ai Supabase'), /confirmed, as allowed in Slack: This statement deletes rows/);

  // No Allow before it: the connector's question goes to Slack, and the answer back.
  await beckon.handleEvent(mention('CONFIRMONLY'));
  await waitFor(() => asks().length === 2);
  assert.match(asks()[1].text, /claude\.ai Supabase asks to confirm/);
  assert.match(asks()[1].blocks[0].text.text, /This statement deletes rows\. Run it\?/);
  await beckon.handleInteractive(press('beckon_deny', asks()[1]));
  await done();
  assert.equal(slack.posts().at(-1).text, 'confirm: decline (hook)');

  await beckon.handleEvent(mention('CONFIRMONLY'));
  await waitFor(() => asks().length === 3);
  await beckon.handleInteractive(press('beckon_allow', asks()[2]));
  await done();
  assert.equal(slack.posts().at(-1).text, 'confirm: accept (hook)');

  // A form to fill in: nobody here can, so it is declined at once and the card says so.
  await beckon.handleEvent(mention('CONFIRMFORM'));
  await done();
  assert.equal(slack.posts().at(-1).text, 'confirm: decline (hook)');
  assert.equal(asks().length, 3);
  assert.match(step('Confirmation:'), /asked for more than yes or no, so declined/);
  await close();
});

test('a step that stays open far longer than a step takes is named in the thread, once', async () => {
  let clock = Date.now();
  const { beckon, slack, done, close } = await setup({ beckonOptions: { now: () => clock } });
  const notices = () => slack.posts().filter((p) => /has been in one step for/.test(p.text ?? ''));
  const key = () => Object.keys(beckon.state.threads).at(-1);

  await beckon.handleEvent(mention('STUCK'));
  await waitFor(() => beckon.running.get(key())?.steps?.has('k1'));
  // A member's step too, with what the member last said; the Agent call that holds a member
  // open is not a step of its own.
  const run = beckon.running.get(key());
  run.subs = new Map([['a1', { agent: { name: 'dev' }, text: 'Logout returned 401. I will remove that session row.' }]]);
  beckon.trackSteps(run, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a1', name: 'Agent', input: {} }] } });
  beckon.trackSteps(run, { type: 'assistant', parent_tool_use_id: 'a1', message: { content: [{ type: 'tool_use', id: 'm1', name: 'Bash', input: { command: 'sleep 999' } }] } });
  clock += 14 * 60_000;
  await beckon.checkSteps();
  assert.equal(notices().length, 0, 'not yet');
  clock += 2 * 60_000;
  await beckon.checkSteps();
  await beckon.checkSteps();
  assert.equal(notices().length, 2, 'said once for each step');
  assert.match(notices()[0].blocks[0].text.text, /<@U1> \*The run\* has been in one step for 16m 00s/);
  assert.match(notices()[0].blocks[0].text.text, /mcp__claude_ai_Supabase__execute_sql \{"query":"delete from sessions where id = 1"\}/);
  assert.match(notices()[1].blocks[0].text.text, /\*dev\* has been in one step for 16m 00s[\s\S]*```sleep 999```\nBefore it, dev said: _Logout returned 401\. I will remove that session row\._/);
  await done();
  assert.equal(slack.find('chat.update', (u) => /That step came back after 16m/.test(u.text)).length, 1, 'and taken back when the step ends');

  // Waiting for a button is not a stuck step, and the wait does not count afterwards.
  await beckon.handleEvent(mention('CONFIRM'));
  await waitFor(() => beckon.approvals.size === 1);
  clock += 40 * 60_000;
  await beckon.checkSteps();
  assert.equal(notices().length, 2);
  const ask =slack.posts().filter((p) => p.text?.startsWith('Approval needed')).at(-1);
  await beckon.handleInteractive(click('beckon_allow', ask.blocks[1].elements.find((e) => e.action_id === 'beckon_allow').value));
  await beckon.checkSteps();
  await done();
  assert.equal(notices().length, 2);

  // longStepMinutes: 0 turns it off.
  const off = await setup({ config: { longStepMinutes: 0 }, beckonOptions: { now: () => clock } });
  await off.beckon.handleEvent(mention('STUCK'));
  await waitFor(() => off.beckon.running.size === 1 && [...off.beckon.running.values()][0].steps?.has('k1'));
  clock += 60 * 60_000;
  await off.beckon.checkSteps();
  assert.equal(off.slack.posts().filter((p) => /has been in one step for/.test(p.text ?? '')).length, 0);
  await off.done();
  await off.close();
  await close();
});

test('looking into a folder outside the project waits for the button, once per folder and thread', async () => {
  const { beckon, slack, done, close, home } = await setup();
  const neighbour = tempDir('beckon-other-');
  const first = mention(`RUN:ls ${neighbour}/src`);
  await beckon.handleEvent(first);
  await waitFor(() => approvalId(slack));
  const ask = slack.posts().find((p) => p.text?.startsWith('Approval needed'));
  assert.match(ask.text, /reaches outside the proj project \(.*beckon-other-/);
  await beckon.handleInteractive(click('beckon_allow', approvalId(slack)));
  await done();
  assert.ok(slack.texts().includes(`ran ls ${neighbour}/src`));

  const asks = () => slack.posts().filter((p) => p.text?.startsWith('Approval needed')).length;
  const before = asks();
  await beckon.handleEvent(msg({ text: `RUN:cat ${neighbour}/README.md`, thread_ts: first.ts }));
  await done();
  await beckon.handleEvent(msg({ text: `RUN:ls ${home}/apps`, thread_ts: first.ts }));
  await done();
  assert.equal(asks(), before, 'an allowed folder and the project itself do not ask again');
  assert.ok(slack.texts().includes(`ran ls ${home}/apps`));
  await close();
});

test('"Allow everything in this thread" stops later permission prompts in that thread only', async () => {
  const { beckon, slack, done, close } = await setup();
  const first = mention('PERM:ls -la');
  await beckon.handleEvent(first);
  await waitFor(() => approvalId(slack, 'beckon_allow_all'));
  await beckon.handleInteractive(click('beckon_allow_all', approvalId(slack, 'beckon_allow_all')));
  await done();
  assert.ok(slack.texts().includes('ran ls -la'));

  const asksBefore = slack.posts().filter((p) => p.text?.startsWith('Approval needed')).length;
  await beckon.handleEvent(msg({ text: 'PERM:cat x', thread_ts: first.ts }));
  await done();
  assert.ok(slack.texts().includes('ran cat x'));
  assert.equal(slack.posts().filter((p) => p.text?.startsWith('Approval needed')).length, asksBefore);

  await beckon.handleEvent(msg({ text: 'RUN:npm publish', thread_ts: first.ts }));
  await waitFor(() => beckon.approvals.size === 1);
  await beckon.handleEvent(msg({ text: 'stop', thread_ts: first.ts }));
  await done();
  assert.ok(slack.texts().some((t) => t?.startsWith('denied:') && t.includes('stopped')) || slack.texts().some((t) => t?.startsWith('Stopped by')));
  await close();
});

test('stop ends a running turn', async () => {
  const { beckon, slack, done, close } = await setup();
  const m = mention('SLEEP');
  await beckon.handleEvent(m);
  await waitFor(() => slack.find('chat.update').length > 0 || beckon.running.size === 1);
  await new Promise((r) => setTimeout(r, 300));
  await beckon.handleEvent(msg({ text: 'stop', thread_ts: m.ts }));
  await done();
  assert.ok(slack.texts().some((t) => t?.startsWith('Stopped by <@U1>')));
  await close();
});

test('picks the project from a prefix, the DM default or the channel', async () => {
  const { beckon, slack, state, done, close } = await setup();
  await beckon.handleEvent(mention('other: do it'));
  await beckon.handleEvent(msg({ channel: 'D1', channel_type: 'im', text: 'from a DM' }));
  await beckon.handleEvent(mention('hi', { channel: 'CUNLINKED' }));
  await done();
  const projects = Object.values(state.threads).map((t) => `${t.channel}:${t.project}`).sort();
  assert.deepEqual(projects, ['CPROJ:other', 'D1:proj']);
  assert.ok(slack.texts().includes('echo: do it'));
  assert.ok(slack.posts().some((p) => p.channel === 'CUNLINKED' && /not linked to a project/.test(p.text)));
  await close();
});

test('a mention inside an existing discussion brings the discussion along', async () => {
  const { beckon, slack, done, close } = await setup();
  slack.replies['1799999999.000001'] = [
    { ts: '1799999999.000001', user: 'U2', text: 'login is broken on Safari' },
    { ts: '1799999999.000002', user: 'U3', text: 'only after the last deploy' },
  ];
  await beckon.handleEvent(mention('can you look?', { thread_ts: '1799999999.000001', ts: '1800000099.000001' }));
  await done();
  const reply = slack.texts().find((t) => t?.startsWith('echo:'));
  assert.match(reply, /<@U2>: login is broken on Safari\n<@U3>: only after the last deploy/);
  assert.match(reply, /can you look\?$/);
  await close();
});

test('schedules post a message and run once per matching minute', async () => {
  const { beckon, slack, done, close } = await setup({
    config: { schedules: [{ name: 'Morning report', cron: '0 8 * * *', timezone: 'Asia/Ho_Chi_Minh', project: 'proj', channel: '#proj', prompt: 'report please' }] },
  });
  const at = new Date('2026-11-23T01:00:10Z');
  await beckon.tick(at);
  await beckon.tick(new Date('2026-11-23T01:00:40Z'));
  await beckon.tick(new Date('2026-11-23T02:00:00Z'));
  await done();
  assert.equal(slack.posts().filter((p) => p.text === ':alarm_clock: Morning report').length, 1);
  assert.ok(slack.texts().includes('echo: report please'));
  await close();
});

test('a schedule can post to a member ID, which Slack turns into a DM', async () => {
  const { beckon, slack, state, done, close } = await setup({
    config: { schedules: [{ name: 'DM report', cron: '* * * * *', project: 'proj', channel: 'U1', prompt: 'dm report' }] },
  });
  const post = slack.call.bind(slack);
  slack.call = async (method, body) => {
    const res = await post(method, body);
    return method === 'chat.postMessage' && body.channel === 'U1' ? { ...res, channel: 'DU1' } : res;
  };
  await beckon.tick(new Date('2026-11-23T01:00:00Z'));
  await done();
  assert.equal(Object.values(state.threads)[0].channel, 'DU1');
  assert.ok(slack.texts().includes('echo: dm report'));
  await close();
});

test('runs at most maxParallel turns and queues the rest', async () => {
  const { beckon, slack, done, close } = await setup({ config: { maxParallel: 1 } });
  const a = mention('SLEEP');
  await beckon.handleEvent(a);
  await beckon.handleEvent(mention('second task'));
  assert.equal(beckon.waiting.length, 1);
  assert.ok(slack.find('reactions.add').some((c) => c.body.name === 'hourglass_flowing_sand'), 'a queued task gets an hourglass, not a message');
  await new Promise((r) => setTimeout(r, 300));
  await beckon.handleEvent(msg({ text: 'stop', thread_ts: a.ts }));
  await done();
  assert.ok(slack.texts().includes('echo: second task'));
  await close();
});

test('starts a fresh session when the old one cannot be found', async () => {
  const { beckon, slack, state, claudeRuns, done, close } = await setup({ env: { FAKE_CLAUDE_MISSING_SESSION: '1' } });
  const m = mention('first');
  await beckon.handleEvent(m);
  await done();
  const oldId = Object.values(state.threads)[0].sessionId;
  await beckon.handleEvent(msg({ text: 'second', thread_ts: m.ts }));
  await done();
  const runs = claudeRuns();
  assert.equal(runs.length, 3);
  assert.ok(runs[2].argv.includes('--session-id'));
  assert.notEqual(Object.values(state.threads)[0].sessionId, oldId);
  assert.ok(slack.texts().includes('echo: second'));
  await close();
});

test('a message during a run reaches that run instead of waiting for the next turn', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup();
  try {
    const m = mention('LIVE');
    await beckon.handleEvent(m);
    await waitFor(() => [...beckon.running.values()][0]?.send);
    const reply = msg({ text: 'wrap up now', thread_ts: m.ts });
    await beckon.handleEvent(reply);
    await done();
    assert.ok(slack.texts().some((t) => /^heard: New message from <@U1> .*\n\nwrap up now$/s.test(t ?? '')), slack.texts().join(' | '));
    assert.ok(slack.find('reactions.add').some((c) => c.body.timestamp === reply.ts && c.body.name === 'speech_balloon'));
    assert.equal(claudeRuns().length, 1, 'no second turn for the message');
  } finally {
    await close();
  }
});

test('an answer given while subagents still work is posted before the run ends', async () => {
  const { beckon, slack, done, close } = await setup();
  try {
    beckon.answerDelayMs = 50;
    const m = mention('BACKGROUND');
    await beckon.handleEvent(m);
    const run = await waitFor(() => [...beckon.running.values()][0]?.send && [...beckon.running.values()][0]);
    await new Promise((r) => setTimeout(r, 200));
    run.status = 'waiting'; // as while a secret or an Allow button is pending
    await beckon.handleEvent(msg({ text: 'how is it going?', thread_ts: m.ts }));
    await done();
    const texts = slack.texts();
    const answer = texts.findIndex((t) => /^later: New message from <@U1>/.test(t ?? ''));
    assert.ok(answer >= 0, texts.join(' | '));
    assert.ok(texts.indexOf('all done') > answer, 'the final reply comes after the answer');
  } finally {
    await close();
  }
});

test('a restart lets running work finish and turns new work away', async () => {
  const { beckon, slack, claudeRuns, close } = await setup();
  await beckon.handleEvent(mention('SLOW'));
  await waitFor(() => claudeRuns().length === 1);
  const run = await waitFor(() => [...beckon.running.values()][0]);
  const stopping = beckon.shutdownGracefully(10_000);
  assert.match(run.progress.title(Date.now(), 'working'), /beckon restarts after this run/);
  await beckon.handleEvent(mention('new work'));
  await stopping;
  assert.ok(slack.texts().includes('slow done'), 'the running task finished');
  assert.ok(slack.texts().includes('beckon is restarting. Send this again in a minute.'));
  assert.equal(claudeRuns().length, 1, 'no new work started');
  await close();
});

test('a restart stops work that outlasts the grace period', async () => {
  const { beckon, slack, close } = await setup();
  await beckon.handleEvent(mention('SLEEP'));
  await new Promise((r) => setTimeout(r, 300));
  await beckon.shutdownGracefully(300);
  assert.ok(slack.texts().some((t) => t?.startsWith('Stopped because beckon shut down')));
  await close();
});

test('status lists running work', async () => {
  const { beckon, slack, done, close } = await setup();
  const a = mention('SLEEP');
  await beckon.handleEvent(a);
  await beckon.handleEvent(mention('status'));
  const status = slack.texts().at(-1);
  assert.match(status, /\*\*proj\*\*: \[SLEEP\]\(https:\/\/test\.slack\.com\/archives\/CPROJ\/p/);
  await new Promise((r) => setTimeout(r, 300));
  await beckon.handleEvent(msg({ text: 'stop', thread_ts: a.ts }));
  await done();
  await close();
});

test('the summary line is the notification text and bold at the top of the answer', async () => {
  const { emphasizeSummary } = await import('../src/daemon.mjs');
  assert.equal(emphasizeSummary('Pushed the fix.\n\nDetails.'), '**Pushed the fix.**\n\nDetails.');
  assert.equal(emphasizeSummary('# Heading\ntext'), '# Heading\ntext');
  assert.equal(emphasizeSummary('- a list'), '- a list');
});

const lastText = (slack) => slack.posts().at(-1).blocks?.[0]?.text?.text ?? slack.posts().at(-1).text;

test('projects can be added, linked, defaulted and removed from Slack', async () => {
  const { beckon, slack, configFile, home, done, close } = await setup({ withFile: true });
  const repo = join(home, 'hush');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);

  await beckon.handleEvent(mention('add project hush /nope/missing'));
  assert.match(lastText(slack), /Not added: .*does not exist/);

  await beckon.handleEvent(mention(`add project Hush ${repo} <#CHUSH|hush-agent>`));
  assert.match(lastText(slack), /Added project \*Hush\*.*<#CHUSH>/);
  let saved = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.deepEqual(saved.projects.Hush, { path: repo, channels: ['CHUSH'] });
  assert.equal(beckon.channelProjects.get('CHUSH'), 'Hush', 'applied without a restart');

  await beckon.handleEvent(mention('add project hush ~/x'));
  assert.match(lastText(slack), /Not added: there is already a project called `Hush`/);

  await beckon.handleEvent(mention('hush: say hi', { channel: 'CPROJ' }));
  await done();
  assert.equal(Object.values(beckon.state.threads).at(-1).project, 'Hush', 'prefixes ignore case');

  await beckon.handleEvent(mention('link other', { channel: 'CHUSH' }));
  assert.match(lastText(slack), /<#CHUSH> now go to \*other\*/);
  saved = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.deepEqual(saved.projects.Hush.channels, []);
  assert.deepEqual(saved.projects.other.channels, ['CHUSH']);

  await beckon.handleEvent(mention('default hush'));
  assert.equal(JSON.parse(readFileSync(configFile, 'utf8')).defaultProject, 'Hush');

  await beckon.handleEvent(mention('projects'));
  assert.match(lastText(slack), /\*Hush\* \(default\)/);

  await beckon.handleEvent(mention('remove project hush'));
  assert.match(lastText(slack), /Removed project \*Hush\*.*no default project/);
  saved = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(saved.projects.Hush, undefined);
  assert.equal(saved.defaultProject, undefined);
  await close();
});

test('ordinary tasks that start like a command still go to Claude', async () => {
  const { beckon, slack, done, close } = await setup({ withFile: true });
  await beckon.handleEvent(mention('link the PR to the issue'));
  await beckon.handleEvent(mention('add a project page to the site'));
  await done();
  assert.ok(slack.texts().includes('echo: link the PR to the issue'));
  assert.ok(slack.texts().includes('echo: add a project page to the site'));
  await close();
});

test('an invalid edit is refused and the file is left alone', async () => {
  const { beckon, slack, configFile, close } = await setup({ withFile: true, config: { schedules: [{ name: 'daily', cron: '0 8 * * *', project: 'other', channel: 'CPROJ', prompt: 'x' }] } });
  const before = readFileSync(configFile, 'utf8');
  await beckon.handleEvent(mention('remove project other'));
  assert.match(lastText(slack), /used by the schedule "daily"/);
  assert.equal(readFileSync(configFile, 'utf8'), before);
  await close();
});

test('a reply in a thread whose project was removed says so', async () => {
  const { beckon, slack, done, close } = await setup({ withFile: true });
  const first = mention('other: hi');
  await beckon.handleEvent(first);
  await done();
  await beckon.handleEvent(mention('remove project other'));
  await beckon.handleEvent(msg({ text: 'and again', thread_ts: first.ts }));
  assert.match(lastText(slack), /no longer in beckon/);
  await close();
});

test('a secret goes from the phone into the field, and Claude only learns the outcome', async () => {
  const relay = { records: new Map(), handlers: {}, open(id, kind, meta) { this.records.set(id, meta); }, close() {} };
  const typed = [];
  const broker = new SecretBroker({
    relayUrl: 'https://relay.example.workers.dev',
    relay,
    passkeys: new PasskeyStore(join(tempDir(), 'passkeys.json')),
    readFocus: async () => ({ app: 'Google Chrome', bundleId: 'com.google.Chrome', role: 'AXTextField', subrole: 'AXSecureTextField', url: 'https://appleid.apple.com/' }),
    typeSecret: async ({ secret }) => { typed.push(Buffer.from(secret).toString()); },
  });
  const { beckon, slack, claudeRuns, done, close } = await setup({
    beckonOptions: { secrets: broker, secretScript: fileURLToPath(new URL('../bin/beckon-secret.mjs', import.meta.url)) },
  });

  // Without a passkey, Claude is told to stop and the thread says how to add one.
  await beckon.handleEvent(mention('SECRET'));
  await done();
  assert.match(slack.texts().find((t) => t?.startsWith('secret:')), /"status":"unavailable"/);
  assert.ok(slack.posts().some((p) => p.text === 'Passkey needed'));

  // `passkey` DMs an enrollment link; the phone registers.
  await beckon.handleEvent(msg({ channel: 'D1', channel_type: 'im', text: 'passkey' }));
  const enrollDm = slack.posts().find((p) => p.channel === 'U1' && p.text === 'Add a passkey for beckon');
  const enrollUrl = enrollDm.blocks[1].elements[0].url;
  const enrollId = new URL(enrollUrl).pathname.split('/')[2];
  const auth = makeAuthenticator();
  assert.equal((await relay.handlers.enrolled(enrollId, registration(auth, { challenge: relay.records.get(enrollId).challenge, origin: 'https://relay.example.workers.dev' }))).status, 'enrolled');

  await beckon.handleEvent(mention('SECRET again'));
  const dm = await waitFor(() => slack.posts().find((p) => p.channel === 'U1' && p.text?.startsWith('Enter Apple ID password')));
  const link = dm.blocks.find((b) => b.type === 'actions').elements.find((e) => e.action_id === 'beckon_secret_open').url;
  const notice = slack.posts().filter((p) => p.text?.startsWith('Secret needed')).at(-1);
  assert.ok(notice && !JSON.stringify(notice).includes(new URL(link).hash), 'the thread does not get the link');
  assert.match(claudeRuns().at(-1).argv[claudeRuns().at(-1).argv.indexOf('--append-system-prompt') + 1], /beckon-secret\.mjs/);

  const id = new URL(link).pathname.split('/')[2];
  const body = await submission({ url: link, meta: relay.records.get(id), secret: 's3cret', authenticator: auth });
  assert.equal((await relay.handlers.submit(id, body)).status, 'filled');
  await done();
  assert.deepEqual(typed, ['s3cret']);
  assert.match(slack.texts().filter((t) => t?.startsWith('secret:')).at(-1), /"status":"filled"/);
  assert.ok(!slack.calls.some((c) => JSON.stringify(c.body).includes('s3cret')), 'the value never reaches Slack');
  assert.ok(slack.find('chat.update').some((c) => /filled in/.test(JSON.stringify(c.body.blocks))));
  await close();
});

test('a value for a command reaches only that command, once, and Claude sees it masked', async () => {
  const relay = { records: new Map(), handlers: {}, open(id, kind, meta) { this.records.set(id, meta); }, close() {} };
  const logs = [];
  const broker = new SecretBroker({
    relayUrl: 'https://relay.example.workers.dev',
    relay,
    passkeys: new PasskeyStore(join(tempDir(), 'passkeys.json')),
    readFocus: async () => ({ error: 'no focus check for a command' }),
    typeSecret: async () => { throw new Error('nothing is typed for a command'); },
    log: (m) => logs.push(m),
  });
  const auth = makeAuthenticator();
  const enrollment = broker.createEnrollment('Thi (beckon)');
  await relay.handlers.enrolled(enrollment.id, registration(auth, { challenge: relay.records.get(enrollment.id).challenge, origin: 'https://relay.example.workers.dev' }));
  const { beckon, slack, done, close } = await setup({
    beckonOptions: { secrets: broker, secretScript: fileURLToPath(new URL('../bin/beckon-secret.mjs', import.meta.url)), log: (m) => logs.push(m) },
  });

  await beckon.handleEvent(mention('SECRETRUN'));
  const dm = await waitFor(() => slack.posts().find((p) => p.channel === 'U1' && p.text === 'Enter API key for beckon'));
  assert.match(JSON.stringify(dm.blocks), /as a temporary file/);
  assert.match(JSON.stringify(dm.blocks), /BECKON_SECRET_FILE/, 'the DM shows which command gets it');
  const link = dm.blocks.find((b) => b.type === 'actions').elements.find((e) => e.action_id === 'beckon_secret_open').url;
  const id = new URL(link).pathname.split('/')[2];
  const meta = relay.records.get(id);
  assert.equal(meta.run.via, 'file');

  const secret = '{"private_key":"sk-very-secret-9f8e7d"}';
  const body = await submission({ url: link, meta, secret, authenticator: auth });
  assert.equal((await relay.handlers.submit(id, body)).status, 'delivered');
  await done();
  const reply = slack.texts().filter((t) => t?.startsWith('secret:')).at(-1);
  const result = JSON.parse(reply.slice('secret: '.length));
  assert.equal(result.status, 'done');
  const [path, shown] = result.stdout.trim().split('\n');
  assert.equal(shown, '[secret]', 'Claude sees the output with the value masked');
  assert.ok(!existsSync(path), 'the temporary file is gone');
  assert.ok(!slack.calls.some((c) => JSON.stringify(c.body).includes('sk-very-secret')), 'the value never reaches Slack');
  assert.ok(!logs.join('\n').includes('sk-very-secret'), 'nor the log');
  assert.ok(slack.find('chat.update').some((c) => /handed to the command once/.test(JSON.stringify(c.body.blocks))));
  assert.equal((await relay.handlers.submit(id, body)).status, 'expired', 'the link works once');
  await close();
});

test('without secret handoff set up, Claude is told to ask for a manual sign-in', async () => {
  const { beckon, slack, done, close } = await setup();
  await beckon.handleEvent(mention('SECRET'));
  await done();
  assert.match(slack.texts().find((t) => t?.startsWith('secret:')), /"status":"unavailable"/);
  await close();
});

test('a watched channel investigates a matching bot alert in its thread, once per incident', async () => {
  const { beckon, slack, state, claudeRuns, done, close } = await setup({
    config: { watches: [{ name: 'alerts', channel: 'CALERT', project: 'proj', match: 'LỖI|:red_circle:', cooldownMinutes: 60 }] },
  });
  let now = Date.parse('2026-11-25T06:00:00Z');
  beckon.now = () => now;
  const alert = (text, extra) => ({ type: 'message', channel: 'CALERT', channel_type: 'channel', bot_id: 'BMON', username: 'Pickcourt Leads', ts: `1800000100.${String(++tsN).padStart(6, '0')}`, text, ...extra });

  // recoveries, other bots' chatter and our own posts start nothing
  await beckon.handleEvent(alert(':large_green_circle: Web pickcourt.com đã phục hồi'));
  await beckon.handleEvent(alert(':red_circle: LỖI', { bot_id: 'BBOT' }));
  assert.equal(Object.keys(state.threads).length, 0);

  const first = alert(':red_circle: Web <https://pickcourt.com|pickcourt.com> LỖI: 503 (bắt đầu thấy lúc 13:08)', { subtype: 'bot_message' });
  await beckon.handleEvent(first);
  await beckon.handleEvent(first); // Slack can deliver an event twice
  await done();
  const key = `CALERT:${first.ts}`;
  assert.equal(state.threads[key].project, 'proj');
  assert.ok(slack.find('reactions.add').some((c) => c.body.timestamp === first.ts && c.body.name === 'eyes'));
  const runs = claudeRuns();
  assert.equal(runs.length, 1);
  const echoed = slack.texts().find((t) => t?.startsWith('echo:'));
  assert.match(echoed, /Find out what went wrong/);
  assert.match(echoed, /<alert>\n:red_circle: Web pickcourt.com \(https:\/\/pickcourt.com\) LỖI: 503/);

  // the same outage flapping 40 minutes later links to the investigation
  now += 40 * 60_000;
  const again = alert(':red_circle: Web pickcourt.com LỖI: 503 (13:52)');
  await beckon.handleEvent(again);
  await done();
  assert.equal(claudeRuns().length, 1);
  assert.match(slack.posts().find((p) => p.thread_ts === again.ts).text, /Already looking into this alert in <https:\/\/test.slack.com\/archives\/CALERT\/p1800000100/);

  // quiet for longer than the cooldown: a new incident gets its own run
  now += 61 * 60_000;
  const later = alert(':red_circle: Web pickcourt.com LỖI: 500 (15:01)');
  await beckon.handleEvent(later);
  await done();
  assert.equal(claudeRuns().length, 2);
  assert.ok(state.threads[`CALERT:${later.ts}`]);

  // a reply in the alert thread from a listed member continues that session
  await beckon.handleEvent(msg({ channel: 'CALERT', thread_ts: first.ts, text: 'fix it' }));
  await done();
  assert.equal(claudeRuns().length, 3);
  await close();
});

test('a watch can be limited to some senders, and a mention in the channel is still a request', async () => {
  const { beckon, state, done, close } = await setup({
    config: { watches: [{ channel: 'CALERT', project: 'proj', match: 'error', from: ['Uptime Bot'] }] },
  });
  const ts = () => `1800000200.${String(++tsN).padStart(6, '0')}`;
  await beckon.handleEvent({ type: 'message', channel: 'CALERT', bot_id: 'BX', username: 'Someone else', text: 'error everywhere', ts: ts() });
  assert.equal(Object.keys(state.threads).length, 0);
  const hit = { type: 'message', channel: 'CALERT', bot_id: 'BUP', bot_profile: { name: 'Uptime Bot' }, text: '', attachments: [{ fallback: 'API error rate 12%' }], ts: ts() };
  await beckon.handleEvent(hit);
  assert.ok(state.threads[`CALERT:${hit.ts}`]);
  await beckon.handleEvent(msg({ channel: 'CALERT', type: 'app_mention', text: '<@UBOT> proj: why the error?' }));
  await done();
  assert.equal(Object.keys(state.threads).length, 2);
  await close();
});

test('a project agent takes tasks by name, by channel or by default, and a thread can be handed on', async () => {
  const { beckon, slack, state, claudeRuns, done, close } = await setup({
    config: {
      projects: {
        proj: {
          path: '/tmp',
          channels: ['#proj', 'CDESIGN'],
          agents: {
            dev: { agent: 'senior-dev', skills: '.claude/roles/dev', description: 'builds it' },
            qa: { skills: ['.claude/roles/qa', '/nowhere/skills'] },
            designer: { channels: ['CDESIGN'], model: 'opus' },
          },
          defaultAgent: 'dev',
        },
        other: { path: '/tmp', channels: [] },
      },
    },
  });
  // the worktrees exist only once a run starts; make the qa skills folder in them on creation
  const origEnsure = beckon.ensureWorktree;
  beckon.ensureWorktree = async (o) => {
    const r = await origEnsure(o);
    mkdirSync(join(o.dir, '.claude/roles/qa'), { recursive: true });
    return r;
  };
  const named = mention('QA: check the booking flow');
  await beckon.handleEvent(named);
  await done();
  let run = claudeRuns().at(-1);
  assert.equal(run.argv[run.argv.indexOf('--agent') + 1], 'qa');
  const dirs = run.argv.flatMap((a, i) => (a === '--plugin-dir' ? [run.argv[i + 1]] : []));
  assert.equal(dirs.length, 1, 'a skills folder that is not there is left out');
  assert.ok(dirs[0].endsWith(join('.claude', 'roles', 'qa')) && dirs[0].includes(join('wt', 'proj')));
  assert.ok(slack.texts().includes('echo: check the booking flow'), 'the name is not part of the task');
  assert.ok(slack.posts().some((p) => p.username === 'QA'), 'the agent posts under its own name');
  assert.ok(!slack.posts().some((p) => p.blocks?.some((b) => b.type === 'context' && /agent/.test(b.elements?.[0]?.text ?? ''))), 'no extra agent line once the name shows');
  const prompt = run.argv[run.argv.indexOf('--append-system-prompt') + 1];
  assert.match(prompt, /project's \*qa\* agent/);
  assert.match(prompt, /other agents work in the same Slack channel: @dev \(builds it\), @designer/);

  // a reply that names another agent hands the thread over, same session
  await beckon.handleEvent(msg({ text: 'dev: fix what QA found', thread_ts: named.ts }));
  await done();
  run = claudeRuns().at(-1);
  assert.equal(run.argv[run.argv.indexOf('--agent') + 1], 'senior-dev');
  assert.ok(run.argv.includes('--resume'));
  assert.equal(state.threads[`CPROJ:${named.ts}`].agent, 'dev');
  assert.ok(slack.texts().includes('echo: fix what QA found'));

  // no name: the project's default agent; in #design, the designer
  await beckon.handleEvent(mention('just do it'));
  await done();
  run = claudeRuns().at(-1);
  assert.equal(run.argv[run.argv.indexOf('--agent') + 1], 'senior-dev');
  await beckon.handleEvent(mention('make it pretty', { channel: 'CDESIGN' }));
  await done();
  run = claudeRuns().at(-1);
  assert.equal(run.argv[run.argv.indexOf('--agent') + 1], 'designer');
  assert.equal(run.argv[run.argv.indexOf('--model') + 1], 'opus');

  // a project without agents runs plain Claude Code
  await beckon.handleEvent(mention('other: hello'));
  await done();
  run = claudeRuns().at(-1);
  assert.ok(!run.argv.includes('--agent'));
  await close();
});

test('agents are tagged with @name, post under their own name, and hand a thread on at most maxHandoffs times in a row', async () => {
  const { beckon, slack, state, claudeRuns, done, close } = await setup({
    config: {
      projects: { proj: { path: '/tmp', channels: ['#proj'], agents: { dev: {}, qa: { icon: ':test_tube:' } } } },
      maxHandoffs: 3,
    },
  });
  try {
    // a plain message in the channel that tags an agent is a task; one that tags nobody is not
    await beckon.handleEvent(msg({ text: 'just chatting' }));
    const tagged = msg({ text: '@qa check the login page' });
    await beckon.handleEvent(tagged);
    await done();
    assert.equal(claudeRuns().length, 1);
    assert.equal(state.threads[`CPROJ:${tagged.ts}`].agent, 'qa');
    assert.ok(slack.texts().includes('echo: check the login page'));
    const answer = slack.posts().find((p) => p.text === 'echo: check the login page');
    assert.equal(answer.username, 'QA');
    assert.equal(answer.icon_emoji, ':test_tube:');

    // dev and qa tag each other: three hand-overs, then beckon stops and says so
    const ping = msg({ text: '@dev PINGPONG' });
    await beckon.handleEvent(ping);
    await waitFor(() => slack.posts().some((p) => /Not handing this to \*dev\*/.test(p.text)));
    await done();
    const agents = claudeRuns().slice(1).map((r) => r.argv[r.argv.indexOf('--agent') + 1]);
    assert.deepEqual(agents, ['dev', 'qa', 'dev', 'qa']);
    const t = state.threads[`CPROJ:${ping.ts}`];
    assert.equal(t.handoffs, 3);
    const handed = claudeRuns()[2];
    assert.match(handed.argv[handed.argv.indexOf('--append-system-prompt') + 1], /from the project's dev agent, which handed this thread to you/);
    assert.ok(slack.posts().some((p) => p.username === 'DEV' && p.text === 'done by dev'));

    // a person's reply starts the count again
    await beckon.handleEvent(msg({ text: 'thanks, carry on', thread_ts: ping.ts }));
    await done();
    assert.equal(t.handoffs, 0);
  } finally {
    await close();
  }
});

test('a lead agent plans, its team works through the tasks one after another, and the lead reports back', async () => {
  const { beckon, slack, state, claudeRuns, done, close } = await setup({
    config: {
      projects: { proj: { path: '/tmp', channels: ['#proj'], agents: { pm: {}, dev: {}, qa: {} }, defaultAgent: 'pm', lead: 'pm' } },
      maxHandoffs: 5,
    },
  });
  try {
    const ask = mention('TEAMPLAN ship the booking page');
    await beckon.handleEvent(ask);
    await waitFor(() => slack.posts().some((p) => /All done, checked/.test(p.text)));
    await done();
    const runs = claudeRuns();
    assert.deepEqual(runs.map((r) => r.argv[r.argv.indexOf('--agent') + 1]), ['pm', 'dev', 'qa', 'pm']);
    assert.ok(slack.texts().includes('echo: build it\nwith care'), 'a task keeps the lines under its tag');
    assert.ok(slack.texts().includes('echo: check it'));
    const devPrompt = runs[1].argv[runs[1].argv.indexOf('--append-system-prompt') + 1];
    assert.match(devPrompt, /team led by @pm, which gave you this task/);
    const leadPrompt = runs[0].argv[runs[0].argv.indexOf('--append-system-prompt') + 1];
    assert.match(leadPrompt, /You lead this project's team: dev \(subagent_type "dev"\), qa/);
    const report = slack.posts().find((p) => /All done, checked/.test(p.text));
    assert.match(report.text, /^<@U1> All done/, 'the report mentions the person who asked');
    const t = state.threads[`CPROJ:${ask.ts}`];
    assert.equal(t.handoffs, 3);
    assert.equal(t.leadRun, false);
    assert.deepEqual(t.queue, []);

    // a person's direct task to a member ends with that member: the lead does not take over
    const direct = mention('qa: look at the login page');
    await beckon.handleEvent(direct);
    await done();
    assert.equal(claudeRuns().length, 5);
    assert.equal(state.threads[`CPROJ:${direct.ts}`].agent, 'qa');
  } finally {
    await close();
  }
});

test('a lead\'s team stops after maxHandoffs agent turns without a person', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup({
    config: {
      projects: { proj: { path: '/tmp', channels: ['#proj'], agents: { pm: {}, dev: {}, qa: {} }, defaultAgent: 'pm', lead: 'pm' } },
      maxHandoffs: 2,
    },
  });
  try {
    await beckon.handleEvent(mention('TEAMPLAN ship it'));
    await waitFor(() => slack.posts().some((p) => /Stopped passing work on: 2 agent turns/.test(p.text)));
    await done();
    assert.deepEqual(claudeRuns().map((r) => r.argv[r.argv.indexOf('--agent') + 1]), ['pm', 'dev', 'qa']);
  } finally {
    await close();
  }
});

test('the lead runs its team as subagents: Slack shows only the lead, members are lines on its card and records for beckon desktop', async () => {
  const skills = { pm: tempDir(), dev: tempDir(), qa: tempDir() };
  const { beckon, slack, state, claudeRuns, done, close } = await setup({
    config: {
      projects: {
        proj: {
          path: '/tmp',
          channels: ['#proj'],
          agents: {
            pm: { skills: skills.pm },
            dev: { agent: 'senior-dev', skills: skills.dev },
            qa: { skills: [skills.qa, skills.pm] },
            designer: { description: 'UI review', prompt: 'You review screens against the design system.' },
          },
          defaultAgent: 'pm',
          lead: 'pm',
        },
      },
    },
  });
  try {
    await beckon.handleEvent(mention('SUBAGENTS ship the booking page'));
    await done();
    const key = Object.keys(state.threads)[0];
    await waitFor(() => (state.threads[key].team ?? []).filter((m) => m.status === 'done').length === 3, { timeout: 8000 });
    assert.equal(claudeRuns().length, 1, 'one session: the team ran inside it');
    const run = claudeRuns()[0];
    const prompt = run.argv[run.argv.indexOf('--append-system-prompt') + 1];
    assert.match(prompt, /dev \(subagent_type "senior-dev"\)/);
    assert.match(prompt, /Only your own messages reach Slack/);
    const dirs = run.argv.flatMap((a, i) => (a === '--plugin-dir' ? [run.argv[i + 1]] : []));
    assert.deepEqual(dirs, [skills.pm, skills.dev, skills.qa], 'the lead loads every member skill folder, once each');
    const defined = JSON.parse(run.argv[run.argv.indexOf('--agents') + 1]);
    assert.deepEqual(defined, { designer: { description: 'UI review', prompt: 'You review screens against the design system.' } }, 'an agent with a prompt is defined by beckon');

    // Slack: the lead's progress card and its report, nothing posted by or for members
    const messages = slack.posts().map((p) => p.text);
    assert.deepEqual(messages.filter((t) => !/^Working…$|Team done/.test(t)), [], 'only the progress card and the lead\'s report');
    assert.ok(!JSON.stringify(slack.posts().map((p) => p.blocks)).includes('3 of 3 pass\\nlogin ok'), 'no member report in full');
    const report = slack.posts().find((p) => /Team done/.test(p.text));
    assert.match(report.text, /^<@U1> Team done/, 'the lead\'s report mentions the person who asked');
    assert.equal(report.username, undefined, 'the lead posts as beckon itself');
    assert.match(JSON.stringify(report.blocks), /\*pm\* agent/, 'with its name above the answer');
    const card = JSON.stringify(report.blocks);
    assert.match(card, /dev: Build the page/, 'each member is a line on the card');
    assert.match(card, /Built the page in PR #7/, 'ticked off with its report\'s first line');

    // beckon desktop: one record per member task, with the whole report
    const team = state.threads[key].team;
    assert.deepEqual(team.map((m) => m.agent).sort(), ['designer', 'dev', 'qa']);
    const qa = team.find((m) => m.agent === 'qa');
    assert.match(qa.report, /Checked: 3 of 3 pass/);
    assert.ok(/login ok/.test(qa.report) && !/agentId|usage|hand-back/.test(qa.report), 'only the report, without the frame');
    assert.match(team.find((m) => m.agent === 'designer').report, /Design matches the system/, 'a background member\'s report from its agent-message');
    assert.ok(team.every((m) => m.startedAt && m.endedAt >= m.startedAt));
    assert.ok(!team.some((m) => /Look around/.test(m.task)), 'a subagent that is not a project agent has no record');
  } finally {
    await close();
  }
});

test('beckon-attach sends images, videos and PDFs to the thread and deletes them from a temp folder', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup({
    beckonOptions: { attachScript: fileURLToPath(new URL('../bin/beckon-attach.mjs', import.meta.url)) },
  });
  try {
    const dir = tempDir('beckon-attach-');
    const video = join(dir, 'checkout.mp4');
    writeFileSync(video, Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(64)]));
    await beckon.handleEvent(mention(`ATTACH:${video}`));
    await done();
    const [up] = slack.find('upload');
    assert.equal(up.body.channel, 'CPROJ');
    assert.ok(up.body.threadTs);
    assert.equal(up.body.filename, 'checkout.mp4');
    assert.equal(up.body.title, 'Test run');
    assert.match(slack.texts().find((t) => t?.startsWith('attach:')), /"status":"uploaded"/);
    assert.ok(!existsSync(video), 'the temp copy is deleted');
    assert.match(claudeRuns().at(-1).argv[claudeRuns().at(-1).argv.indexOf('--append-system-prompt') + 1], /beckon-attach\.mjs/);

    // A settings file renamed to .png is not an image.
    const fake = join(dir, 'env.png');
    writeFileSync(fake, 'SLACK_BOT_TOKEN=xoxb-not-a-picture\n');
    await beckon.handleEvent(mention(`ATTACH:${fake}`));
    await done();
    assert.match(slack.texts().filter((t) => t?.startsWith('attach:')).at(-1), /"status":"refused".*not an image/);
    assert.equal(slack.find('upload').length, 1);
    assert.ok(existsSync(fake));

    // Without the files:write scope, Claude is told why.
    slack.uploadError = 'missing_scope';
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n'), Buffer.alloc(32)]));
    await beckon.handleEvent(mention(`ATTACH:${shot}`));
    await done();
    assert.match(slack.texts().filter((t) => t?.startsWith('attach:')).at(-1), /"status":"failed".*files:write/);
    assert.ok(existsSync(shot), 'a file that did not go is kept');
  } finally {
    await close();
  }
});

test('a run is reminded to stop the servers, containers and simulators it started, and beckon stops processes it left', async () => {
  const empty = { processes: [], containers: [], simulators: [], emulators: [] };
  const claude = { pid: 100, ppid: 1, command: 'claude -p', ports: [] };
  const dev = { pid: 200, ppid: 1, command: 'node next dev -p 3000', ports: ['3000'] };
  const child = { pid: 201, ppid: 200, command: 'next-server', ports: [] };
  const machine = (extra = {}) => ({ ...empty, processes: [claude], ...extra });
  const withAll = machine({ processes: [claude, dev, child], containers: [{ id: 'abc123def4567890', label: 'pg (postgres:16)' }], simulators: [{ id: 'SIM-1', label: 'iPhone 16' }] });
  let states = [];
  const stopped = [];
  const { beckon, slack, done, close } = await setup({
    beckonOptions: {
      scanLeftovers: async () => (states.length > 1 ? states.shift() : states[0]),
      stopLeftovers: async (pids) => { stopped.push(...pids); },
    },
  });
  try {
    // Reminded once with what to stop; cleaned up; nothing for beckon to do.
    states = [machine(), withAll, machine()];
    await beckon.handleEvent(mention('LEFTOVERS'));
    await done();
    const first = slack.texts().find((t) => t?.startsWith('reminded'));
    assert.match(first, /^reminded 1: Before finishing, stop what this run started/);
    assert.match(first, /process 200 on port 3000: node next dev -p 3000 \(stop: kill 200\)/);
    assert.ok(!/process 201|process 100/.test(first), 'children and what ran before are not listed');
    assert.match(first, /docker stop abc123def456/);
    assert.match(first, /xcrun simctl shutdown SIM-1/);
    assert.deepEqual(stopped, []);

    // Kept after two reminders (the person asked): beckon leaves it and the card says so.
    states = [machine(), withAll];
    await beckon.handleEvent(mention('LEFTOVERS again'));
    await done();
    assert.match(slack.texts().filter((t) => t?.startsWith('reminded')).at(-1), /^reminded 2:/);
    assert.deepEqual(stopped, []);
    assert.match(JSON.stringify(slack.posts().at(-1).blocks), /Still running after this run: port 3000 \(node\), container pg \(postgres:16\), simulator iPhone 16/);

    // A process that shows up only after the last check is stopped by beckon, children too.
    states = [machine(), machine(), machine({ processes: [claude, dev, child] })];
    await beckon.handleEvent(mention('LEFTOVERS once more'));
    await done();
    assert.match(slack.texts().filter((t) => t?.startsWith('reminded')).at(-1), /^reminded 0:/);
    assert.deepEqual(stopped.sort(), [200, 201]);
    assert.match(JSON.stringify(slack.posts().at(-1).blocks), /Stopped what the run left running: port 3000 \(node\)/);
  } finally {
    await close();
  }
});

test('the connectors a run starts with are recorded: status, since when, and when they last worked', async () => {
  let clock = 1_000;
  const servers = [{ name: 'claude.ai Slack', status: 'connected', source: 'claudeai' }, { name: 'claude.ai Notion', status: 'needs-auth', source: 'claudeai' }];
  const { beckon, state, done, close } = await setup({ env: { FAKE_MCP_SERVERS: JSON.stringify(servers) }, beckonOptions: { now: () => clock } });
  try {
    await beckon.handleEvent(mention('hello'));
    await done();
    const first = state.connections;
    assert.equal(first.at, 1_000);
    assert.deepEqual(first.servers.find((x) => x.name === 'claude.ai Slack'), { name: 'claude.ai Slack', source: 'claudeai', status: 'connected', since: 1_000, lastOk: 1_000 });
    assert.equal(first.servers.find((x) => x.name === 'claude.ai Notion').lastOk, null, 'never connected');

    // Later the Slack sign-in runs out; a server still connecting keeps what was known.
    clock = 5_000;
    beckon.noteConnections('proj', [
      { name: 'claude.ai Slack', status: 'needs-auth', source: 'claudeai' },
      { name: 'claude.ai Notion', status: 'needs-auth', source: 'claudeai' },
      { name: 'peekaboo', status: 'pending', source: 'dynamic' },
    ]);
    clock = 9_000;
    beckon.noteConnections('proj', [{ name: 'claude.ai Slack', status: 'needs-auth' }, { name: 'peekaboo', status: 'connected', source: 'dynamic' }, { name: 'claude.ai Notion', status: 'pending' }]);
    const now = Object.fromEntries(state.connections.servers.map((x) => [x.name, x]));
    assert.deepEqual([now['claude.ai Slack'].status, now['claude.ai Slack'].since, now['claude.ai Slack'].lastOk], ['needs-auth', 5_000, 1_000]);
    assert.deepEqual([now['claude.ai Notion'].status, now['claude.ai Notion'].since], ['needs-auth', 1_000]);
    assert.deepEqual([now.peekaboo.status, now.peekaboo.lastOk], ['connected', 9_000]);
  } finally {
    await close();
  }
});

test('connectors are kept once for the account; a server only some projects add lists them', async () => {
  let clock = 1_000;
  const { beckon, state, close } = await setup({ beckonOptions: { now: () => clock } });
  try {
    beckon.noteConnections('proj', [{ name: 'claude.ai Slack', status: 'connected', source: 'claudeai' }, { name: 'peekaboo', status: 'connected', source: 'dynamic' }]);
    clock = 2_000;
    beckon.noteConnections('other', [{ name: 'claude.ai Slack', status: 'needs-auth', source: 'claudeai' }, { name: 'peekaboo', status: 'pending', source: 'dynamic' }]);
    const by = Object.fromEntries(state.connections.servers.map((x) => [x.name, x]));
    assert.deepEqual([by['claude.ai Slack'].status, by['claude.ai Slack'].since, by['claude.ai Slack'].lastOk, by['claude.ai Slack'].projects], ['needs-auth', 2_000, 1_000, undefined]);
    assert.deepEqual([by.peekaboo.status, by.peekaboo.projects], ['connected', ['other', 'proj']]);
  } finally {
    await close();
  }
});

test('the Claude account: who is signed in, the plan, and when the sign-in runs out', async () => {
  const { pickAccount, readAccount } = await import('../src/account.mjs');
  const status = { loggedIn: true, authMethod: 'claude.ai', email: 'a@b.co', orgId: 'x', orgName: 'Org', subscriptionType: 'team', loginExpiresAt: '2026-12-14T02:35:30.479Z', configDirectory: '/x' };
  assert.deepEqual(pickAccount(status), { loggedIn: true, authMethod: 'claude.ai', email: 'a@b.co', orgName: 'Org', plan: 'team', loginExpiresAt: Date.parse('2026-12-14T02:35:30.479Z') });
  const exec = (bin, args, opts, cb) => cb(null, JSON.stringify(status));
  assert.equal((await readAccount({ exec })).plan, 'team');
  await assert.rejects(readAccount({ exec: (b, a, o, cb) => cb(new Error('not found'), '') }));

  let clock = 5_000;
  const { beckon, state, close } = await setup({ beckonOptions: { now: () => clock, readAccount: async () => pickAccount(status) } });
  try {
    await beckon.checkAccount();
    assert.equal(state.account.email, 'a@b.co');
    assert.equal(state.account.at, 5_000);
  } finally {
    await close();
  }
});

test('a run that found its way by trial and error is asked afterwards what it learned, in a fork that may only write memory notes', async () => {
  const { beckon, slack, claudeRuns, done, close, home } = await setup({ env: { CLAUDE_CONFIG_DIR: join(tempDir(), 'claude') } });
  beckon.env.FAKE_MEMORY_DIR = memoryDirs(home, beckon.env).at(-1);
  beckon.env.FAKE_OUTSIDE_FILE = join(dirname(home), 'someone-elses-project', '.env');
  const first = mention('FLAKY release it');
  await beckon.handleEvent(first);
  await done();
  await waitFor(() => beckon.learning.size === 0 && claudeRuns().some((r) => r.lookBack));
  const runs = claudeRuns();
  const main = runs[0];
  const back = runs.find((r) => r.argv?.includes('--fork-session'));
  const sid = main.argv[main.argv.indexOf('--session-id') + 1];
  assert.equal(back.argv[back.argv.indexOf('--resume') + 1], sid, 'the look back reads the run\'s own conversation');
  assert.ok(back.argv.includes('--no-session-persistence'), 'and leaves no session behind');
  assert.equal(back.argv[back.argv.indexOf('--append-system-prompt') + 1], main.argv[main.argv.indexOf('--append-system-prompt') + 1], 'with the same system prompt, so the prompt cache holds');
  assert.match(main.argv[main.argv.indexOf('--append-system-prompt') + 1], /notes earlier runs on this project saved/);
  const log = runs.find((r) => r.lookBack);
  assert.match(log.thread, /#learn$/);
  assert.deepEqual(log.lookBack, ['Write:allow', 'Edit:deny', 'Write:deny', 'Bash:deny', 'Read:none', 'Write:deny', 'Read:deny'], 'a note in this project\'s memory; no secret, no other file, no command, no other project\'s memory, no reading next door');
  await waitFor(() => slack.posts().some((p) => /Noted for next time: release needs FLAG=1/.test(p.text)));
  assert.ok(slack.posts().at(-1).thread_ts === first.ts);
  await close();
});

test('a run that went straight through is not asked, a reply in the thread is, and learn: false turns it off', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup({ env: { FAKE_LEARN_NOTHING: '1' } });
  const first = mention('hello there');
  await beckon.handleEvent(first);
  await done();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(claudeRuns().filter((r) => r.argv?.includes('--fork-session')).length, 0, 'a plain run is not asked');
  await beckon.handleEvent(msg({ text: 'no, use the staging database', thread_ts: first.ts }));
  await done();
  await waitFor(() => beckon.learning.size === 0 && claudeRuns().some((r) => r.lookBack));
  assert.ok(!slack.posts().some((p) => /Noted for next time/.test(p.text ?? '')), 'nothing noted, nothing posted');
  await close();

  const off = await setup({ config: { learn: false } });
  const m = mention('FLAKY release it');
  await off.beckon.handleEvent(m);
  await off.done();
  await off.beckon.handleEvent(msg({ text: 'and again', thread_ts: m.ts }));
  await off.done();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(off.claudeRuns().filter((r) => r.argv?.includes('--fork-session')).length, 0);
  assert.doesNotMatch(off.claudeRuns()[0].argv.join(' '), /notes earlier runs on this project saved/);
  await off.close();
});

test('a thread of many short turns is looked back at once, after it goes quiet, for all their reasons; a restart does not wait for the quiet', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup({ beckonOptions: { learnQuietMs: 1500 } });
  const backs = () => claudeRuns().filter((r) => r.lookBack);
  const first = mention('FLAKY release it');
  await beckon.handleEvent(first);
  await done();
  await beckon.handleEvent(msg({ text: 'no, release to staging first', thread_ts: first.ts }));
  await done();
  await beckon.handleEvent(msg({ text: 'and use the beta track', thread_ts: first.ts }));
  await done();
  assert.equal(backs().length, 0, 'nothing while people keep talking');
  await waitFor(() => backs().length === 1 && beckon.learning.size === 0, { timeout: 8000 });
  assert.match(backs()[0].asks, /failed before a later try/);
  assert.match(backs()[0].asks, /a person replied/);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(slack.posts().filter((p) => /Noted for next time/.test(p.text ?? '')).length, 1, 'one note line in the thread');

  // A restart looks back at once at what still waited for the quiet.
  await beckon.handleEvent(msg({ text: 'next time ask before you release', thread_ts: first.ts }));
  await done();
  assert.equal(beckon.toLearn.size, 1);
  await beckon.shutdownGracefully(5000);
  assert.equal(backs().length, 2);
  assert.equal(beckon.toLearn.size, 0);
  await close();
});

test('a correction that lands while the last look back still works is looked at once it is done; stopping beckon ends look backs', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup({ env: { FAKE_LEARN_SLOW: '800' } });
  const first = mention('FLAKY release it');
  await beckon.handleEvent(first);
  await done();
  await waitFor(() => beckon.learning.size === 1);
  await beckon.handleEvent(msg({ text: 'no, release to staging first', thread_ts: first.ts }));
  await done();
  await waitFor(() => claudeRuns().filter((r) => r.lookBack).length === 2, { timeout: 8000 });
  await waitFor(() => beckon.learning.size === 0);
  const notes = slack.posts().filter((p) => /Noted for next time/.test(p.text ?? ''));
  assert.equal(notes.length, 2);
  assert.ok(notes.every((p) => p.thread_ts === first.ts));

  // A look back still going when beckon stops is stopped with it, and none starts after.
  await beckon.handleEvent(msg({ text: 'and use the beta track', thread_ts: first.ts }));
  await done();
  await waitFor(() => beckon.learning.size === 1);
  const before = claudeRuns().filter((r) => r.lookBack).length;
  await close();
  assert.equal(beckon.learning.size, 0);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(claudeRuns().filter((r) => r.lookBack).length, before, 'the stopped look back never got to write');
});

test('a run that hits the usage limit says so, and goes on in the same run once the limit resets', async () => {
  const { beckon, slack, claudeRuns, close } = await setup({ beckonOptions: { limitGraceMs: 50 } });
  const first = mention('LIMIT');
  await beckon.handleEvent(first);
  await waitFor(() => slack.texts().some((x) => /hit its 5-hour usage limit/.test(x)));
  assert.ok(beckon.limit, 'the limit holds');
  assert.ok(beckon.state.threads[Object.keys(beckon.state.threads)[0]].limited, 'the thread is marked, for a restart');
  await waitFor(() => slack.texts().some((x) => x.startsWith('resumed: The Claude usage limit that stopped this work has reset')), { timeout: 8000 });
  await waitFor(() => beckon.running.size === 0);
  assert.equal(claudeRuns().length, 1, 'the open run went on; no new one');
  assert.equal(beckon.limit, null);
  assert.ok(!Object.values(beckon.state.threads).some((t) => t.limited));
  assert.ok(!slack.texts().some((x) => /^You've hit your/.test(x)), 'the raw limit message is not posted');
  await close();
});

test('a run the usage limit ended gets a new turn after the reset, and new work waits for it', async () => {
  const { beckon, slack, claudeRuns, close } = await setup({ beckonOptions: { limitGraceMs: 50 } });
  await beckon.handleEvent(mention('LIMITEND'));
  await waitFor(() => beckon.limit && beckon.running.size === 0);
  assert.ok(slack.texts().some((x) => /^Paused by the Claude 5-hour usage limit\. This thread continues on its own at/.test(x)));
  await beckon.handleEvent(mention('hello while limited'));
  await waitFor(() => slack.texts().some((x) => /Waiting for the Claude 5-hour usage limit to reset/.test(x)));
  assert.equal(claudeRuns().length, 1, 'nothing starts while the limit holds');
  await waitFor(() => slack.texts().includes('echo: hello while limited') && slack.texts().some((x) => x.startsWith('echo: The Claude usage limit that stopped')), { timeout: 8000 });
  const runs = claudeRuns().filter((r) => r.argv);
  assert.equal(runs.length, 3);
  const sid = runs[0].argv[runs[0].argv.indexOf('--session-id') + 1];
  assert.ok(runs.some((r) => r.argv[r.argv.indexOf('--resume') + 1] === sid), 'the limited thread resumes its own conversation');
  await close();
});

test('a beckon that restarts during the limit continues the stopped thread after the reset', async () => {
  const { beckon, slack, state, claudeRuns, close } = await setup({ beckonOptions: { limitGraceMs: 50 } });
  await beckon.handleEvent(mention('LIMITEND'));
  await waitFor(() => beckon.limit && beckon.running.size === 0);
  await close();
  const again = new Beckon({ ...beckon, config: beckon.config, slack, state, limitGraceMs: 50 });
  await again.start({ hook: beckon.hook, background: false });
  assert.ok(again.limit, 'the limit is read back from the threads');
  await waitFor(() => slack.texts().some((x) => x.startsWith('echo: The Claude usage limit that stopped')), { timeout: 8000 });
  assert.equal(claudeRuns().filter((r) => r.argv).length, 2);
  await again.stopAll();
});

test('a member waiting on its own background work stays lit, and keeps its one line when it goes on', async () => {
  const { beckon, state, done, close } = await setup({
    config: { projects: { proj: { path: '/tmp', channels: ['#proj'], agents: { pm: {}, qa: {} }, defaultAgent: 'pm', lead: 'pm' } } },
  });
  try {
    await beckon.handleEvent(mention('WAITMEMBER run the suite'));
    const key = await waitFor(() => Object.keys(state.threads)[0]);
    await waitFor(() => /waiting for its own background work/.test(beckon.running.get(key)?.progress.byId.get('tu-w')?.output ?? ''));
    const waiting = state.threads[key].team;
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0].status, 'working', 'not ticked off while it waits');
    assert.equal(waiting[0].endedAt, null);
    await done();
    const team = state.threads[key].team;
    assert.equal(team.length, 1, 'going on after the wait is the same task, not a new line');
    assert.equal(team[0].status, 'done');
    assert.match(team[0].report, /Suite passes: 994 of 994/);
  } finally {
    await close();
  }
});

test('a project with a wiki: the run reads it without asking and is told to start there', async () => {
  const wiki = join(tempDir('beckon-wiki-'), 'app-wiki');
  mkdirSync(wiki);
  writeFileSync(join(wiki, 'index.md'), '# Wiki\n');
  const synced = [];
  const { beckon, claudeRuns, done, close } = await setup({
    config: { projects: { proj: { path: tempDir(), channels: ['#proj'], wiki } } },
    beckonOptions: { syncWiki: async (project, wikisDir) => { synced.push([project.name, wikisDir]); return { dir: wiki, sha: 'abcdef1234', error: null }; } },
  });
  await beckon.handleEvent(mention('how does signup work?'));
  await done();
  const [run] = claudeRuns();
  assert.equal(synced.length, 1);
  assert.equal(run.argv[run.argv.indexOf('--add-dir') + 1], wiki);
  const prompt = run.argv[run.argv.indexOf('--append-system-prompt') + 1];
  assert.ok(prompt.includes(`code wiki at ${wiki} (wiki commit abcdef1)`));
  assert.ok(prompt.includes(join(wiki, 'index.md')));
  assert.ok(prompt.includes('subagent_type "wiki-guide"'));
  const agents = JSON.parse(run.argv[run.argv.indexOf('--agents') + 1]);
  assert.deepEqual(agents['wiki-guide'].tools, ['Read', 'Grep', 'Glob']);
  assert.ok(agents['wiki-guide'].prompt.includes(wiki));
  const t = Object.values(beckon.state.threads)[0];
  const { allowed } = beckon.scopeOf(t, beckon.config.projects.proj);
  assert.ok(allowed.includes(wiki), 'reading the wiki does not ask for the Allow button');
  await close();
});

test('a wiki that could not be updated is said on the card, and the run still goes', async () => {
  const { beckon, slack, claudeRuns, done, close } = await setup({
    config: { projects: { proj: { path: tempDir(), channels: ['#proj'], wiki: 'git@github.com:you/app-wiki.git' } } },
    beckonOptions: { syncWiki: async () => ({ dir: null, sha: null, error: 'git clone: Repository not found.' }) },
  });
  await beckon.handleEvent(mention('hello'));
  await done();
  const [run] = claudeRuns();
  assert.ok(!run.argv.includes('--add-dir'));
  assert.ok(!run.argv[run.argv.indexOf('--append-system-prompt') + 1].includes('code wiki'));
  assert.ok(JSON.stringify(slack.posts()).includes('Wiki not available for this run: git clone: Repository not found.'));
  await close();
});

test('a project without a wiki runs as before', async () => {
  let called = false;
  const { beckon, claudeRuns, done, close } = await setup({ beckonOptions: { syncWiki: async () => { called = true; return { dir: null, sha: null, error: null }; } } });
  await beckon.handleEvent(mention('hello'));
  await done();
  assert.equal(called, false);
  assert.ok(!claudeRuns()[0].argv.includes('--add-dir'));
  assert.ok(!claudeRuns()[0].argv.includes('--agents'));
  await close();
});
