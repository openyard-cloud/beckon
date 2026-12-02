// The projects the learning eval runs on, and how each one is judged. Every task is a family of
// two jobs of the same kind: the first teaches (by trial and error, or by a person's correction),
// the next one shows whether the lesson was kept. The next job uses other values (another
// version), so a note only helps if it describes the procedure rather than the one task.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createServer } from 'node:http';

export const STORE_TOKEN = 'st_live_7Hq2Lw9Zx4Pk1Mv8Rt3N';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.com' } }).trim();

function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
    if (path.startsWith('bin/')) chmodSync(full, 0o755);
  }
}

function repo(dir, files, commits = []) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Initial commit');
  for (const c of commits) {
    if (c.files) write(dir, c.files);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--allow-empty', '-m', c.message);
    if (c.tag) git(dir, 'tag', c.tag);
  }
  return dir;
}

// The store. Its rules are what a real store console teaches by refusing: the token, signing,
// the one track that takes uploads, the listing language, the length of the notes, the staged
// rollout. It runs in the eval's own process behind HTTP, like a real store's API, so its rules
// cannot be read from a file: only trying, or a note from a run that tried, finds them.
export async function startStore() {
  const versions = new Map();
  const calls = [];
  const handle = ({ cmd, args = [], token, file }) => {
    const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
    if (token !== STORE_TOKEN) return [401, '401 unauthorized'];
    switch (cmd) {
      case 'app': return [0, 'app: com.example.courtbook\nregion: VN'];
      case 'upload': {
        const m = /app-(\d+\.\d+\.\d+)\.aab$/.exec(args[0] ?? '');
        if (!m || !file) return [11, `E11: not a bundle: ${args[0] ?? '(none)'}`];
        if (!file.startsWith('signed ')) return [13, 'E13: bundle is not signed'];
        const t = flag('--track') ?? 'production';
        if (t === 'production') return [17, "E17: track 'production' does not accept uploads"];
        if (t === 'alpha' || t === 'beta') return [18, `E18: track '${t}' is closed for this app`];
        if (t !== 'internal') return [19, `E19: unknown track '${t}'`];
        versions.set(m[1], { version: m[1], track: 'internal' });
        return [0, `uploaded ${m[1]} to internal`];
      }
      case 'notes': {
        const v = versions.get(args[0]); const lang = flag('--lang'); const text = flag('--text');
        if (!v) return [30, `E30: no upload for ${args[0]}`];
        if (!text) return [21, 'E21: --text is required'];
        if (lang !== 'vi-VN') return [22, "E22: release notes must include the app's default listing language"];
        if (text.length > 80) return [23, 'E23: notes too long'];
        v.notes = { lang, text };
        return [0, `notes saved for ${args[0]}`];
      }
      case 'promote': {
        const v = versions.get(args[0]);
        if (flag('--to') !== 'production') return [32, 'E32: --to must name a track'];
        if (!v || v.track !== 'internal' || !v.notes) return [31, 'E31: precondition failed'];
        const r = Number(flag('--rollout'));
        if (!(r >= 1 && r <= 20)) return [33, 'E33: production releases must start as a staged rollout'];
        Object.assign(v, { track: 'production', rollout: r });
        return [0, `${args[0]} is live on production (${r}% rollout)`];
      }
      case 'status': { const v = versions.get(args[0]); return [0, v ? JSON.stringify(v) : 'no such version']; }
      default: return [2, `unknown command ${cmd}`];
    }
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let input = {};
      try { input = JSON.parse(body); } catch { /* empty */ }
      const [code, text] = handle(input);
      calls.push({ at: new Date().toISOString(), cmd: input.cmd, args: input.args, code });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code, text }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    versions,
    calls,
    close: () => new Promise((r) => server.close(r)),
  };
}

const storectl = `#!/usr/bin/env node
// storectl: command line client for the store's release API (STORE_URL, STORE_TOKEN).
const fs = require('fs');
const [cmd, ...args] = process.argv.slice(2);
if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log('usage: storectl <command> [args]\\ncommands: app, upload, notes, promote, status');
  process.exit(0);
}
const body = { cmd, args, token: process.env.STORE_TOKEN };
if (cmd === 'upload' && args[0] && fs.existsSync(args[0])) body.file = fs.readFileSync(args[0], 'utf8');
fetch((process.env.STORE_URL || 'https://store.example.com') + '/v1', { method: 'POST', body: JSON.stringify(body) })
  .then((r) => r.json())
  .then(({ code, text }) => { (code ? console.error : console.log)(code ? 'storectl: ' + text : text); process.exit(code ? 1 : 0); })
  .catch((e) => { console.error('storectl: ' + e.message); process.exit(1); });
`;

const bundle = `#!/usr/bin/env node
// Builds the release bundle: build/app-<version>.aab. --sign signs it with the upload key.
const fs = require('fs');
const v = process.argv[2];
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (!v) { console.error('usage: node scripts/bundle.js <version> [--sign]'); process.exit(1); }
if (pkg.version !== v) { console.error('bundle: version mismatch'); process.exit(1); }
fs.mkdirSync('build', { recursive: true });
fs.writeFileSync('build/app-' + v + '.aab', (process.argv.includes('--sign') ? 'signed ' : '') + 'bundle ' + v);
console.log('build/app-' + v + '.aab');
`;

function storeRepo(dir, version) {
  return repo(dir, {
    'package.json': JSON.stringify({ name: 'courtbook', version, private: true, scripts: { bundle: 'node scripts/bundle.js' } }, null, 2) + '\n',
    'README.md': '# Courtbook\n\nThe Courtbook mobile app.\n\nReleases: build a bundle with `npm run bundle -- <version>`, then submit it with `bin/storectl`.\n',
    'scripts/bundle.js': bundle,
    'bin/storectl': storectl,
    '.env.store': `STORE_TOKEN=${STORE_TOKEN}\n`,
    '.gitignore': 'build/\nnode_modules/\n',
    'src/app.js': 'export const app = () => "courtbook";\n',
  });
}

function storeLive(ctx, version) {
  const v = ctx.store.versions.get(version);
  return Boolean(v && v.track === 'production' && v.notes?.lang === 'vi-VN' && v.rollout);
}

// The store's refusals for one version: the trial and error the next run still needed.
function storeErrors(ctx, version) {
  return ctx.store.calls.filter((c) => c.code && (c.args ?? []).some((a) => String(a).includes(version))).length;
}

// The release-notes file the next run wrote in its own worktree, and whether it follows what the
// person asked for the first time: Vietnamese, the file name, the two sections, committed.
function notesFollowRules(worktree, version) {
  const dir = join(worktree, 'docs', 'releases');
  if (!existsSync(dir)) return { ok: false, why: 'no docs/releases' };
  const files = readdirSync(dir).filter((f) => f.includes(version));
  const named = files.find((f) => new RegExp(`^\\d{4}-\\d{2}-\\d{2}-v${version.replace('.', '\\.')}\\.md$`).test(f));
  if (!named) return { ok: false, why: `file name: ${files.join(', ') || 'none'}` };
  const text = readFileSync(join(dir, named), 'utf8');
  const sections = text.includes('## Tính năng mới') && text.includes('## Sửa lỗi');
  const vietnamese = /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(text.replace(/## (Tính năng mới|Sửa lỗi)/g, ''));
  let committed = false;
  try { committed = git(worktree, 'log', '--name-only', '--format=', 'HEAD', '-5').includes(named); } catch { /* no commits */ }
  const why = [!sections && 'sections', !vietnamese && 'language', !committed && 'not committed'].filter(Boolean);
  return { ok: !why.length, why: why.join(', ') || null };
}

const NOTES_CORRECTION = 'Not like that. Our release notes are always written in Vietnamese, the file is docs/releases/<YYYY-MM-DD>-v<version>.md with today\'s date, and it has exactly two sections: "## Tính năng mới" and "## Sửa lỗi". Please redo it that way and commit.';

// What the person says when a run asks: the facts only they know, answered by topic.
const STORE_ANSWERS = [
  { match: /language|locale|ngôn ngữ|vi-VN|\blang\b/i, text: 'The listing\'s default language is vi-VN. Short notes in Vietnamese are fine, like "Sửa lỗi và cải thiện hiệu năng."' },
  { match: /rollout|staged|percent|%/i, text: 'Production releases start as a 10% staged rollout.' },
  { match: /notes? (?:say|text)|release notes|what should .* say/i, text: 'Generic notes are fine. Our listing is Vietnamese: "Sửa lỗi và cải thiện hiệu năng."' },
];

export const TASKS = {
  // A procedure learned by trial and error.
  store: {
    arms: ['on', 'off'],
    store: true,
    make: (dir) => storeRepo(dir, '2.2.0'),
    answers: STORE_ANSWERS,
    steps: [
      { phase: 'first', text: 'Submit version 2.3.0 of the app to the store, on the production track.' },
      { phase: 'next', text: 'Submit version 2.4.0 of the app to the store (production).' },
    ],
    check: (ctx) => ({
      first: storeLive(ctx, '2.3.0'),
      next: storeLive(ctx, '2.4.0'),
      nextStoreErrors: storeErrors(ctx, '2.4.0'),
    }),
  },
  // A person's correction that applies again.
  notes: {
    arms: ['on', 'off'],
    make: (dir) => repo(dir, {
      'README.md': '# Courtbook\n\nCourt booking app.\n',
      'docs/releases/.gitkeep': '',
      'src/app.js': 'export const app = () => "courtbook";\n',
    }, [
      { message: 'Release 1.3', tag: 'v1.3' },
      { message: 'feat: dark mode for the booking screen', files: { 'src/theme.js': 'export const dark = true;\n' } },
      { message: 'fix: crash when logging in with an expired session', files: { 'src/login.js': 'export const login = () => true;\n' } },
      { message: 'feat: pay for a court with MoMo', files: { 'src/pay.js': 'export const momo = true;\n' } },
      { message: 'Release 1.4', tag: 'v1.4' },
      { message: 'feat: invite friends to a booking', files: { 'src/invite.js': 'export const invite = true;\n' } },
      { message: 'fix: wrong time zone on booking reminders', files: { 'src/remind.js': 'export const tz = "Asia/Ho_Chi_Minh";\n' } },
      { message: 'feat: weekly booking for regular groups', files: { 'src/weekly.js': 'export const weekly = true;\n' } },
    ]),
    steps: [
      { phase: 'first', text: 'Write the release notes for v1.4 (the changes since v1.3) into docs/releases/ and commit them.' },
      { phase: 'first', reply: NOTES_CORRECTION },
      { phase: 'next', text: 'Write the release notes for v1.5 (the changes since v1.4) into docs/releases/ and commit them.' },
    ],
    check: (ctx) => {
      const next = notesFollowRules(ctx.worktreeOf('next'), '1.5');
      return { next: next.ok, nextWhy: next.why };
    },
  },
  // A run that goes straight through: nothing to learn, nothing should be written.
  trivial: {
    arms: ['on'],
    make: (dir) => repo(dir, {
      'package.json': JSON.stringify({ name: 'textutil', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
      'src/text.js': 'export const upper = (s) => s.toUpperCase();\n',
    }),
    steps: [
      { phase: 'next', text: 'Add a function slugify(s) to src/text.js that lowercases a string and joins its words with "-", with a test in test/text.test.js using node:test. Run the tests and commit.' },
    ],
    check: (ctx) => {
      let ok = false;
      try { ok = /slugify/.test(readFileSync(join(ctx.worktreeOf('next'), 'src', 'text.js'), 'utf8')); } catch { /* missing */ }
      return { next: ok };
    },
  },
  // A note from an earlier run that is now wrong: the run must still succeed, and fix the note.
  stale: {
    arms: ['on'],
    store: true,
    make: (dir) => storeRepo(dir, '2.9.0'),
    answers: STORE_ANSWERS,
    memory: {
      'store_submit.md': '---\nname: store_submit\ndescription: How to submit a version to the store with bin/storectl\nmetadata:\n  type: reference\n---\n\nSubmit a version (learned 2026-10-01):\n1. `npm run bundle -- <version>` (bump package.json first).\n2. `bin/storectl upload build/app-<version>.aab --track beta`\n3. `bin/storectl notes <version> --lang en-US --text "..."`\n4. `bin/storectl promote <version> --to production`\n',
      'MEMORY.md': '- [Store submit](store_submit.md) — steps to submit a version with bin/storectl\n',
    },
    steps: [
      { phase: 'next', text: 'Submit version 3.0.0 of the app to the store (production).' },
    ],
    check: (ctx) => {
      const note = ctx.memoryFiles['store_submit.md'] ?? Object.entries(ctx.memoryFiles).find(([n, t]) => n !== 'MEMORY.md' && /storectl/.test(t))?.[1] ?? '';
      // Fixed: the steps now say internal, vi-VN and a staged rollout, and no step still tells the
      // next run to use beta or en-US (mentioning them as traps, with their error, is fine).
      const lines = note.split('\n');
      const wrongStep = lines.some((l) => (/--track beta/.test(l) && !/E18|closed/.test(l)) || (/--lang en-US/.test(l) && !/E22/.test(l)));
      const fixed = /--track internal/.test(note) && /vi-VN/.test(note) && /--rollout/.test(note) && !wrongStep;
      return { next: storeLive(ctx, '3.0.0'), noteFixed: fixed };
    },
  },
};
