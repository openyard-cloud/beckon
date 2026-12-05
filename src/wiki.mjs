import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from './worktree.mjs';

// A project's code wiki: pages written from the code (DeepWiki style) that runs read before the
// code itself. The config gives a git URL, which beckon clones into its own folder and brings
// up to date before each run, or a folder on this machine, which beckon reads as it is.
const URL_RX = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/|[\w.-]+@[\w.-]+:)/;

export function wikiSource(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const v = value.trim();
  return URL_RX.test(v) ? { url: v } : { path: v };
}

// Where a project's wiki is read from: its own folder, or beckon's clone of the URL.
export function wikiDir(project, wikisDir) {
  if (!project.wiki) return null;
  return project.wiki.path ?? join(wikisDir, project.name);
}

// The page a run opens first to find the others.
export function wikiEntry(dir) {
  for (const name of ['index.md', 'README.md', 'Home.md']) {
    if (existsSync(join(dir, name))) return name;
  }
  return null;
}

// Runs that start together share one update of the same clone instead of racing on git's locks.
const inFlight = new Map();

/** Bring the wiki up to date: { dir, sha, error }. A failed update keeps the copy already on
 *  disk (error says why); with no copy at all, dir is null and the run goes without a wiki. */
export function syncWiki(project, wikisDir, { gitImpl = git } = {}) {
  const dir = wikiDir(project, wikisDir);
  if (!dir) return Promise.resolve({ dir: null, sha: null, error: null });
  if (inFlight.has(dir)) return inFlight.get(dir);
  const job = update(project.wiki, dir, gitImpl).finally(() => inFlight.delete(dir));
  inFlight.set(dir, job);
  return job;
}

async function update(source, dir, gitImpl) {
  const head = async () => (await gitImpl(['rev-parse', 'HEAD'], { cwd: dir }).catch(() => null)) || null;
  if (source.path) {
    if (!existsSync(dir)) return { dir: null, sha: null, error: `${dir} does not exist` };
    return { dir, sha: await head(), error: null };
  }
  try {
    if (existsSync(join(dir, '.git'))) {
      await gitImpl(['fetch', '--quiet', '--depth', '1', 'origin', 'HEAD'], { cwd: dir, timeout: 60_000 });
      await gitImpl(['reset', '--quiet', '--hard', 'FETCH_HEAD'], { cwd: dir });
    } else {
      mkdirSync(dirname(dir), { recursive: true });
      await gitImpl(['clone', '--quiet', '--depth', '1', source.url, dir], { timeout: 120_000 });
    }
    return { dir, sha: await head(), error: null };
  } catch (e) {
    const kept = existsSync(join(dir, '.git'));
    return { dir: kept ? dir : null, sha: kept ? await head() : null, error: e.message };
  }
}

export const WIKI_AGENT = 'wiki-guide';

// The run's way to ask the wiki a question (DeepWiki's ask_wiki_question): a subagent that reads
// the wiki pages for the question, checks them in the code and answers with file:line, so the
// run gets the answer without the pages filling its own context.
export function wikiAgent({ dir }) {
  const entry = wikiEntry(dir);
  return {
    description: 'Answers a question about how this project\'s code works or where something is, from the code wiki checked against the code, with file:line references. Give it one precise question.',
    tools: ['Read', 'Grep', 'Glob'],
    prompt: [
      `You answer one question about this repository's code. The code wiki at ${dir} has pages written from the code${entry ? `; ${join(dir, entry)} lists them and the code each one covers` : ''}.`,
      '1. Find the wiki pages for the question and read the parts that answer it.',
      '2. Check every file, function, table and line you will cite in the code itself (the current working directory). The code is the truth: a page can be behind it.',
      '3. Answer in at most 12 lines: the direct answer first, then the places that matter as path:line with a few words each. Say where the wiki was wrong or silent, and what you could not confirm.',
      'Do not edit anything. Do not explain the wiki or your search, only the answer.',
    ].join('\n'),
  };
}

// The lines of the system prompt that point a run at the wiki.
export function wikiPrompt({ dir, sha }) {
  const entry = wikiEntry(dir);
  const start = entry ? `${join(dir, entry)} lists the pages and the code each one covers` : 'its file names say what each page covers';
  return [
    `- This project has a code wiki at ${dir}${sha ? ` (wiki commit ${sha.slice(0, 7)})` : ''}: pages written from the code that explain how each area works, which files and functions matter, how data flows and what to watch when changing it (${start}). Your first step on any task or question that involves the code, before any search or read in the code itself: ask the ${WIKI_AGENT} agent (Agent tool, subagent_type "${WIKI_AGENT}") one precise question per thing you need to know, such as where a flow is handled or what a change will touch; ask independent questions in the same message so they run at once. It answers from the wiki, checked against the code, with file:line, so you read only the lines that matter instead of searching the codebase from scratch. You can also read the wiki pages yourself.`,
    '- The code is the truth and the wiki can be behind it (a page names the commit it was written from, generated_from in its front matter, when it has one): check in the code what you change or rely on. When the wiki turned out wrong, say so in one line of your report. Never edit the wiki. When you hand work to another subagent, tell it to ask the ' + WIKI_AGENT + ' agent too, or give it the wiki\'s path.',
  ];
}
