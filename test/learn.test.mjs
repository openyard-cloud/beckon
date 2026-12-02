import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newLearnStats, trackLearning, learnReasons, learnDecision, learnedLine, looksSecret, inMemory, learnPrompt, memoryDirs, isAck } from '../src/learn.mjs';
import { claudeArgs } from '../src/claude.mjs';

const call = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const back = (id, isError = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: '' }] } });

test('a command that failed and then worked with other flags or variables counts as a fix found by trying', () => {
  const s = newLearnStats();
  for (const e of [
    call('1', 'Bash', { command: 'fastlane ios beta --verbose' }), back('1', true),
    call('2', 'Bash', { command: 'cd ios && FASTLANE_SKIP=1 /usr/local/bin/fastlane ios beta' }), back('2'),
    call('5', 'Bash', { command: 'npm run build' }), back('5'),
    call('3', 'Read', { file_path: 'a' }), back('3', true),
    call('4', 'Bash', { command: 'npm test' }), back('4', true),
  ]) trackLearning(s, e);
  assert.equal(s.tools, 5);
  assert.equal(s.errors, 3);
  assert.equal(s.recovered, 1, 'fastlane ios worked once run from the ios folder; npm test never did, and npm run build is another command');

  // Routine: an Edit that did not match, tests going from red to green, lint then build.
  const routine = newLearnStats();
  for (const e of [
    call('1', 'Edit', { file_path: 'a' }), back('1', true), call('2', 'Edit', { file_path: 'a' }), back('2'),
    call('3', 'Bash', { command: 'npm test' }), back('3', true), call('4', 'Bash', { command: 'npm test' }), back('4'),
    call('5', 'Bash', { command: 'npx vitest run src' }), back('5', true), call('6', 'Bash', { command: 'npx vitest run src' }), back('6'),
    call('7', 'Bash', { command: 'npm run lint' }), back('7', true), call('8', 'Bash', { command: 'npm run build' }), back('8'),
  ]) trackLearning(routine, e);
  assert.equal(routine.recovered, 0);
  const mcp = newLearnStats();
  for (const e of [call('1', 'mcp__asc__submit', {}), back('1', true), call('2', 'mcp__asc__submit', {}), back('2')]) trackLearning(mcp, e);
  assert.equal(mcp.recovered, 1, 'a connector call that failed, then worked');

  // What runs really look like: several commands on a line, the failing one in the middle.
  const r = newLearnStats();
  for (const e of [
    call('1', 'Bash', { command: 'git checkout -q -b release/2.3.0 && npm run -s bundle -- 2.3.0 && set -a && . ./.env.store && set +a && node bin/storectl upload build/app-2.3.0.aab --track production' }), back('1', true),
    call('2', 'Bash', { command: 'set -a; . ./.env.store; set +a; node bin/storectl upload build/app-2.3.0.aab --track internal && node bin/storectl notes 2.3.0 --lang vi-VN' }), back('2'),
  ]) trackLearning(r, e);
  assert.equal(r.recovered, 1);
  const g = newLearnStats();
  for (const e of [call('1', 'Bash', { command: 'ls missing; cat nope' }), back('1', true), call('2', 'Bash', { command: 'ls; cat README.md' }), back('2')]) trackLearning(g, e);
  assert.equal(g.recovered, 0, 'looking around is not a procedure');

  const t = newLearnStats();
  for (const e of [call('1', 'Bash', { command: 'fastlane ios beta' }), back('1', true), call('2', 'Bash', { command: 'FASTLANE_SKIP=1 fastlane ios beta --force' }), back('2')]) trackLearning(t, e);
  assert.equal(t.recovered, 1);
  assert.match(learnReasons(t).join(), /failed before a later try of the same kind worked/);
});

test('which runs are worth looking back at', () => {
  assert.deepEqual(learnReasons(newLearnStats()), [], 'a run that went straight through');
  assert.deepEqual(learnReasons({ ...newLearnStats(), errors: 2, tools: 30 }), [], 'two failures in a normal run are normal');
  assert.equal(learnReasons({ ...newLearnStats(), errors: 3 }).length, 1);
  assert.equal(learnReasons(newLearnStats(), { followUp: true, user: 'U1', text: 'the language is vi-VN' }).length, 1, 'a person replied: an answer or a correction');
  assert.equal(learnReasons(newLearnStats(), { followUp: true, user: 'U1', text: 'thanks!' }).length, 0, 'a thank-you teaches nothing');
  assert.equal(learnReasons(newLearnStats(), { followUp: true, user: 'schedule' }).length, 0);
  assert.equal(learnReasons(newLearnStats(), { followUp: true, user: 'agent:qa' }).length, 0, 'an agent hand-over is not a person');
  assert.equal(learnReasons({ ...newLearnStats(), heard: 1 }).length, 1);
  assert.equal(learnReasons({ ...newLearnStats(), denied: 1 }).length, 1);
  assert.equal(learnReasons({ ...newLearnStats(), tools: 60 }).length, 1);
});

test('the look back may write only notes in this project\'s memory folder, without secrets', () => {
  const env = { CLAUDE_CONFIG_DIR: '/h/.claude' };
  const dirs = memoryDirs('/Users/me/app', env);
  const mem = '/h/.claude/projects/-Users-me-app/memory';
  assert.deepEqual(dirs, [mem]);
  assert.equal(learnDecision('pre', 'Write', { file_path: `${mem}/release.md`, content: 'Set FLAG=1 before the release.' }, dirs).decision, 'allow');
  assert.equal(learnDecision('pre', 'Edit', { file_path: `${mem}/MEMORY.md`, new_string: '- [Release](release.md)' }, dirs).decision, 'allow');
  assert.equal(learnDecision('permission', 'Write', { file_path: `${mem}/a.md`, content: 'x' }, dirs).decision, 'allow');
  assert.equal(learnDecision('pre', 'Read', { file_path: '/anywhere' }, dirs).decision, 'none', 'where it may read is the daemon\'s scope check');
  for (const [tool, input] of [
    ['Write', { file_path: '/h/.claude/settings.json', content: '{}' }],
    ['Write', { file_path: `${mem}/../../../settings.json`, content: '{}' }],
    ['Write', { file_path: '/h/.claude/projects/-Users-me-other/memory/a.md', content: 'x' }],
    ['Write', { file_path: '/h/.claude/projects/-Users-me-app/memory-old/a.md', content: 'x' }],
    ['Write', { file_path: '/Users/me/app/CLAUDE.md', content: 'x' }],
    ['Bash', { command: 'echo hi > /h/.claude/projects/x/memory/a.md' }],
    ['mcp__claude_ai_Slack__slack_send_message', {}],
    ['Agent', {}],
  ]) assert.equal(learnDecision('pre', tool, input, dirs).decision, 'deny', `${tool} ${JSON.stringify(input)}`);
  for (const kind of ['secret', 'attach', 'elicit']) assert.equal(learnDecision(kind, 'Bash', {}, dirs).decision, 'deny');
  assert.equal(learnDecision('permission', 'Bash', { command: 'ls' }, dirs).decision, 'deny');
  assert.equal(learnDecision('stop', null, {}, dirs).decision, 'none');
  const secret = learnDecision('pre', 'Write', { file_path: `${mem}/a.md`, content: 'API key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }, dirs);
  assert.equal(secret.decision, 'deny');
  assert.match(secret.message, /secret/);
  assert.ok(inMemory(`${mem}/sub/a.md`, dirs));
});

test('what looks like a secret value, and what is only the name of one', () => {
  for (const s of [
    'token: ghp_0123456789abcdefghijklmnopqrstuvwxyz',
    'export STRIPE_KEY=sk_live_0123456789abcdefABCDEF',
    'password = hunter2hunter2',
    'App-specific password: "abcd-efgh-ijkl-mnop"',
    'postgres://admin:s3cretpw@db.example.com/app',
    'xoxb-1234567890-abcdefghij',
    'AKIAABCDEFGHIJKLMNOP',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'STORE_TOKEN=st_live_7Hq2Lw9Zx4Pk1Mv8Rt3N bin/storectl upload',
    '"apiKey": "AbCdEf123456"',
    'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123"',
    'glpat-abcdefghijklmnopqrst',
  ]) assert.ok(looksSecret(s), s);
  for (const s of [
    'The App Store password is in the keychain entry "AC_PASSWORD"; fastlane reads $FASTLANE_PASSWORD.',
    'password: <from 1Password, item "Play Console">',
    'token: ${GITHUB_TOKEN}',
    'Run `gh secret set STRIPE_KEY` with beckon-secret; never paste the value.',
    'The API key lives in .env as RESEND_API_KEY.',
    'Ask the PO for the one-time code; it expires in 5 minutes.',
    'https://github.com/org/repo/pull/12',
    'export $(cat .env.store) first: storectl needs STORE_TOKEN from that file.',
    'Set max_tokens=4096 for long answers.',
    'secret: STRIPE_SECRET_KEY env var',
    'pass --token=STORE_TOKEN',
    'Token: keychain item beckon-store',
    'pwd: /Users/me/app',
  ]) assert.ok(!looksSecret(s), s);
});

test('the last line says what was noted', () => {
  assert.equal(learnedLine('Checked the notes.\nNoted: release steps for Play Console'), 'release steps for Play Console');
  assert.equal(learnedLine('**Noted:** the staging DB is the default'), 'the staging DB is the default');
  assert.equal(learnedLine('Nothing to note.'), null);
  assert.equal(learnedLine(''), null);
  assert.equal(learnedLine('Noted: x\nNothing to note.'), null, 'only the final line counts');
  assert.equal(learnedLine('Noted: the token is ghp_0123456789abcdefghijklmnopqrstuvwxyz'), null, 'never posts a secret');
});

test('the look back is a fork of the thread\'s conversation, kept nowhere', () => {
  const args = claudeArgs({ sessionId: 's1', resume: true, fork: true, appendPrompt: 'p' });
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 4), ['--resume', 's1', '--fork-session', '--no-session-persistence']);
  assert.ok(!claudeArgs({ sessionId: 's1', resume: false, fork: true }).includes('--fork-session'), 'nothing to fork on a first turn');
  const prompt = learnPrompt(['a person replied'], '2026-12-02');
  assert.match(prompt, /beckon asks because a person replied\./);
  assert.match(prompt, /2026-12-02/);
  assert.match(prompt, /at most two/);
});

test('a reply that only says go on or thanks', () => {
  for (const t of ['ok', 'Thanks!', 'Yes, go ahead with what you recommend.', 'ok em', 'cảm ơn nhé', '<@UBOT> làm đi', '']) assert.ok(isAck(t), t);
  for (const t of ['No, use the staging database', 'ok but name the file by date', 'Yes, the language is vi-VN', 'yes, use 10%', 'không phải vậy, viết bằng tiếng Việt', 'The listing\'s default language is vi-VN.']) assert.ok(!isAck(t), t);
});
