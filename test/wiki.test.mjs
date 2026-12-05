import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wikiSource, wikiDir, syncWiki, wikiPrompt, wikiAgent } from '../src/wiki.mjs';
import { tempDir } from './helpers.mjs';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A wiki repository to clone from, with one page.
function upstream() {
  const dir = tempDir('beckon-wiki-src-');
  sh(dir, 'init', '--quiet', '-b', 'main');
  sh(dir, 'config', 'user.email', 't@example.com');
  sh(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, 'index.md'), '# Wiki\n\n- [api](api.md)\n');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '--quiet', '-m', 'first');
  return dir;
}

function commit(dir, file, text) {
  writeFileSync(join(dir, file), text);
  sh(dir, 'add', '.');
  sh(dir, 'commit', '--quiet', '-m', file);
  return sh(dir, 'rev-parse', 'HEAD');
}

test('a URL is cloned by beckon, a folder is read in place', () => {
  assert.deepEqual(wikiSource('https://github.com/a/b.git'), { url: 'https://github.com/a/b.git' });
  assert.deepEqual(wikiSource('git@github.com:a/b.git'), { url: 'git@github.com:a/b.git' });
  assert.deepEqual(wikiSource('file:///srv/wiki'), { url: 'file:///srv/wiki' });
  assert.deepEqual(wikiSource('/srv/wiki'), { path: '/srv/wiki' });
  assert.equal(wikiSource(''), null);
  assert.equal(wikiDir({ name: 'app', wiki: { url: 'x' } }, '/b/wikis'), '/b/wikis/app');
  assert.equal(wikiDir({ name: 'app', wiki: { path: '/srv/wiki' } }, '/b/wikis'), '/srv/wiki');
  assert.equal(wikiDir({ name: 'app', wiki: null }, '/b/wikis'), null);
});

test('clones the wiki, then brings it up to date before each run', async () => {
  const src = upstream();
  const wikis = tempDir('beckon-wikis-');
  const project = { name: 'app', wiki: { url: `file://${src}` } };

  const first = await syncWiki(project, wikis);
  assert.equal(first.error, null);
  assert.equal(first.dir, join(wikis, 'app'));
  assert.equal(first.sha, sh(src, 'rev-parse', 'HEAD'));
  assert.ok(existsSync(join(first.dir, 'index.md')));

  const sha = commit(src, 'api.md', '# API\n');
  const second = await syncWiki(project, wikis);
  assert.equal(second.sha, sha);
  assert.equal(readFileSync(join(second.dir, 'api.md'), 'utf8'), '# API\n');
});

test('runs that start together share one update', async () => {
  const src = upstream();
  const project = { name: 'app', wiki: { url: `file://${src}` } };
  const wikis = tempDir('beckon-wikis-');
  const [a, b] = [syncWiki(project, wikis), syncWiki(project, wikis)];
  assert.equal(a, b);
  assert.equal((await a).error, null);
});

test('a failed update keeps the copy on disk; with no copy the run goes without', async () => {
  const src = upstream();
  const wikis = tempDir('beckon-wikis-');
  const project = { name: 'app', wiki: { url: `file://${src}` } };
  const { sha } = await syncWiki(project, wikis);
  sh(join(wikis, 'app'), 'remote', 'set-url', 'origin', `file://${src}-gone`);
  const stale = await syncWiki(project, wikis);
  assert.equal(stale.dir, join(wikis, 'app'));
  assert.equal(stale.sha, sha);
  assert.match(stale.error, /git fetch/);

  const none = await syncWiki({ name: 'other', wiki: { url: `file://${src}-gone` } }, wikis);
  assert.equal(none.dir, null);
  assert.match(none.error, /git clone/);

  const folder = await syncWiki({ name: 'f', wiki: { path: join(wikis, 'nowhere') } }, wikis);
  assert.equal(folder.dir, null);
  assert.match(folder.error, /does not exist/);
});

test('a folder wiki is read as it is', async () => {
  const dir = tempDir('beckon-wiki-folder-');
  writeFileSync(join(dir, 'README.md'), '# Wiki\n');
  const res = await syncWiki({ name: 'f', wiki: { path: dir } }, '/unused');
  assert.deepEqual(res, { dir, sha: null, error: null });
});

test('the prompt points at the index page and says the code wins', () => {
  const dir = tempDir('beckon-wiki-prompt-');
  writeFileSync(join(dir, 'index.md'), '# Wiki\n');
  const text = wikiPrompt({ dir, sha: 'abcdef1234' }).join('\n');
  assert.ok(text.includes(`code wiki at ${dir} (wiki commit abcdef1)`));
  assert.ok(text.includes(join(dir, 'index.md')));
  assert.match(text, /Your first step on any task or question that involves the code/);
  assert.match(text, /The code is the truth/);
  assert.match(text, /subagent_type "wiki-guide"/);
  assert.match(text, /Never edit the wiki/);

  const bare = tempDir('beckon-wiki-prompt-');
  mkdirSync(join(bare, 'api'));
  const plain = wikiPrompt({ dir: bare, sha: null }).join('\n');
  assert.match(plain, /its file names say what each page covers/);
  assert.ok(!plain.includes('wiki commit'));
});

test('the wiki agent answers from the wiki, checked in the code, and changes nothing', () => {
  const dir = tempDir('beckon-wiki-agent-');
  writeFileSync(join(dir, 'index.md'), '# Wiki\n');
  const agent = wikiAgent({ dir });
  assert.deepEqual(agent.tools, ['Read', 'Grep', 'Glob']);
  assert.ok(agent.prompt.includes(join(dir, 'index.md')));
  assert.match(agent.prompt, /Check every file, function, table and line you will cite in the code itself/);
  assert.match(agent.description, /file:line/);
});
