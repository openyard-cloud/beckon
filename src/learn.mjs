// Learning from runs. A run that had to ask a person, was corrected, or found its way by trial and
// error is asked afterwards, in a fork of its own conversation, what the next run on the project
// should know. The answer goes into Claude Code's memory for the project (MEMORY.md and one file
// per note), which every later run of that project, in any worktree, starts with.
//
// Why after the run rather than during it: in the middle of a task the model rarely stops to write
// notes, and Claude Code's memory leaves out what can be found in the code again, such as how a
// failed command was fixed. A separate step that only looks back is what Agent Workflow Memory,
// ReasoningBank and ACE do, and it lets beckon decide which runs are worth it and what the step
// may touch: notes in the memory folder and nothing else.

import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const PERSON = (user) => Boolean(user) && !['schedule', 'watch', 'resume', 'zalo'].includes(String(user)) && !String(user).startsWith('agent:');

// What a run did, counted from its stream of events (see trackLearning).
export function newLearnStats() {
  return { tools: 0, errors: 0, recovered: 0, heard: 0, denied: 0, failing: new Set(), pending: new Map() };
}

// The tool calls of a run and how they came back. A call that failed and a later call of the same
// kind (same tool, same command) that worked is a fix found by trying: "recovered".
export function trackLearning(stats, e) {
  const content = Array.isArray(e?.message?.content) ? e.message.content : [];
  if (e?.type === 'assistant') {
    for (const c of content) {
      if (c.type !== 'tool_use' || !c.id) continue;
      stats.tools++;
      stats.pending.set(c.id, kindsOf(c.name, c.input));
    }
  } else if (e?.type === 'user') {
    for (const c of content) {
      if (c.type !== 'tool_result') continue;
      const kinds = stats.pending.get(c.tool_use_id) ?? [];
      stats.pending.delete(c.tool_use_id);
      if (c.is_error) {
        stats.errors++;
        for (const k of kinds) stats.failing.add(k);
      } else if (kinds.some((k) => stats.failing.has(k))) {
        for (const k of kinds) stats.failing.delete(k);
        stats.recovered++;
      }
    }
  }
}

// Commands that only look around or set up the shell: their failures teach nothing. git is left
// out too: its commands fail and succeed for reasons of their own (a branch that exists, nothing
// to commit).
const PLUMBING = new Set(['cd', 'set', 'export', 'source', '.', 'echo', 'printf', 'true', 'false', 'sleep', 'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'find', 'sed', 'awk', 'wc', 'which', 'test', '[', 'pwd', 'git', 'for', 'do', 'done', 'if', 'then', 'fi']);
const RUNNERS = new Set(['node', 'python', 'python3', 'bash', 'sh', 'zsh', 'npx', 'bunx', 'env', 'sudo', 'time', 'exec', 'uv', 'poetry']);
const SCRIPT_RUNNERS = new Set(['npm', 'yarn', 'pnpm', 'bun', 'make', 'just']);
// Tests and checks go red, then green, as the code is fixed: that is the work, not a procedure.
const CHECKS = /^(?:test|tests|lint|typecheck|check|format|fmt|jest|vitest|mocha|pytest|tsc|eslint|prettier|ruff|mypy|rspec|phpunit|playwright)(?:\b|:)/;

// The kinds of command a tool call runs: for each command in a Bash line (a && b; c | d), the
// program and its first word that is not a flag (`fastlane ios`, `storectl upload`, and the
// script for `npm run build`), so a retry with other flags, variables or folder still counts as
// the same thing. A connector's tool is its own kind. File tools are not counted: an Edit that
// did not match or a Read of a missing file is routine.
function kindsOf(tool, input) {
  if (tool !== 'Bash') return String(tool).startsWith('mcp__') ? [String(tool)] : [];
  const kinds = [];
  for (const part of String(input?.command ?? '').split(/&&|\|\||;|\||\n/)) {
    let words = part.trim().replace(/^[({\s]+/, '').replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/, '').split(/\s+/).filter(Boolean);
    while (words.length && RUNNERS.has(words[0])) words = words.slice(1);
    const name = (words[0] ?? '').replace(/^.*\//, '');
    if (!name || PLUMBING.has(name) || name.startsWith('-') || CHECKS.test(name)) continue;
    const plain = words.slice(1).filter((w) => !w.startsWith('-') && !w.includes('/') && !w.includes('='));
    let sub = plain[0];
    if (SCRIPT_RUNNERS.has(name) && ['run', 'run-script'].includes(sub)) sub = plain[1];
    if (sub && CHECKS.test(sub)) continue;
    kinds.push(`${name}${sub ? ` ${sub}` : ''}`);
  }
  return kinds;
}

// Why this run is worth learning from, in words for the prompt; none means it is not. A run that
// went straight through teaches nothing its notes and the code do not already say, and most runs
// are like that, so most runs are not asked at all.
export function learnReasons(stats, { followUp = false, user = null, text = '' } = {}) {
  const why = [];
  if (followUp && PERSON(user) && !isAck(text)) why.push('a person replied in the thread before this turn (an answer to your question, a correction, or more work)');
  if (stats.heard) why.push(`a person wrote ${stats.heard === 1 ? 'a message' : `${stats.heard} messages`} while you were working`);
  if (stats.denied) why.push(`${stats.denied === 1 ? 'a step was' : `${stats.denied} steps were`} denied in Slack`);
  if (stats.recovered) why.push(`${stats.recovered === 1 ? 'a command' : `${stats.recovered} commands`} failed before a later try of the same kind worked`);
  else if (stats.errors >= 3) why.push(`${stats.errors} tool calls failed`);
  if (stats.tools >= 60) why.push(`the run took ${stats.tools} tool calls`);
  return why;
}

export const PERSON_USER = PERSON;

// A reply that only says go on or thanks, and nothing else: nothing in it to learn.
const ACK_WORD = "yes|yep|yeah|ok(?:ay)?|oke|sure|go(?: ahead| on)?|do it|sounds good|lgtm|great|thanks?|thank you|ty|cảm ơn|cám ơn|được|đc|ừ|vâng|làm đi|tiếp đi|tiếp tục";
const FILLER = "please|pls|nhé|nha|ạ|em|anh|then|now|đi|with (?:what|whatever) you (?:recommend|suggest|think)|as you (?:recommend|suggest)|👍|🙏";
const ACK = new RegExp(`^(?:(?:${ACK_WORD}|${FILLER})[\\s,.!]*)+$`, 'i');
export function isAck(text) {
  const t = String(text ?? '').replace(/<@[A-Z0-9]+>/g, '').trim();
  return !t || ACK.test(t);
}

// The message the forked conversation gets. Kept close to what the papers found works: look back
// once, default to changing nothing, at most two notes, small edits to the note that already
// covers the topic rather than a new one, steps that worked plus the traps, and never a secret.
export function learnPrompt(reasons, today) {
  return [
    'beckon: this run is over and your answer is already in the thread. Nobody reads what you write now. One job is left: make the next run on this project go straight to the result, by updating your memory (the memory folder your instructions describe) with what this conversation taught you.',
    '',
    `beckon asks because ${reasons.join('; ')}.`,
    '',
    'Look back over the whole conversation and pick at most two lessons that will hold next time and that a person, or trial and error, had to teach you here:',
    '- A procedure you had to work out: the steps that worked, in order, with the screens, settings and the check that shows each step worked; then the traps you hit and how to avoid them. For each command, copy the one that worked word for word from the conversation, every variable and flag included, and do not say which part made it work unless you saw that part work alone. Write it for the next run of the same kind of task, with this task\'s own values (version numbers, branch names, ticket ids) replaced by a description such as <version>.',
    '- An answer, choice or correction from a person that will apply again, or a fact about the project, its services or its people that is not in the repository.',
    '- A note from memory that was wrong or out of date in this run: fix it, or delete it and its line in MEMORY.md.',
    '',
    'Leave out: what only this one task needed; where a piece of work stands (what is done, merged, decided or still open, its progress pages and lists of open questions), since the thread, the plan and the pull requests keep that and it is out of date by the next run; what the repository, its CLAUDE.md or its git history already say; guesses you did not see work; anything about beckon itself; and any secret value (password, key, token, one-time code, private URL with a token in it): name where it lives instead (an environment variable, a keychain entry). beckon refuses a note that looks like it holds a secret.',
    '',
    'Only what you saw: write as a step or a rule only what you saw work in this conversation, or what a person said. When something failed and you never found why, write the command line exactly as it ran (with any loop, variable or quoting around it, since the attempt itself may have been wrong) and its error once, marked unresolved, and never a cause you guessed: a guess written as a fact sends every later run the wrong way, and so does "X does not work" when X was never tried plainly. If a note claims something this conversation showed to be wrong or only a guess, correct or remove that claim.',
    '',
    'Before writing, read MEMORY.md and every note on the same topic. When a note already covers it, change that note in place instead of adding one: replace the lines that are no longer true rather than adding "update" or "re-confirmed" paragraphs, so the note says what is true now, not its history. A note is short (under 30 lines) and leads with what to do. MEMORY.md is only the index and is cut off when it grows too long: one short line per note (under 150 characters), never details. Earlier look backs in this thread may already have saved what earlier turns taught: add only what changed since. Use the format your memory instructions describe; in the body, add when to use the note and the date you learned or last confirmed it (today is ' + today + '). Write in the language the existing notes use.',
    '',
    'Most runs teach nothing new. Then change nothing. Change no other file. There is no shell now: read with Read, Grep and Glob, and change notes with Edit and Write.',
    '',
    'Finish with exactly one line: "Noted: <what you added or changed, in a few words>" or "Nothing to note."',
  ].join('\n');
}

// Claude Code's folder of per-project data (~/.claude, or CLAUDE_CONFIG_DIR).
export function claudeHome(env = process.env) {
  return resolve(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
}

// The memory folders Claude Code may use for a project: <claude home>/projects/<path with every
// character that is not a letter or digit turned into "-">/memory, for the path as configured and
// as the system resolves it (/tmp is /private/tmp on macOS).
export function memoryDirs(projectPath, env = process.env) {
  const paths = [resolve(projectPath)];
  try { paths.push(realpathSync(projectPath)); } catch { /* not there */ }
  return [...new Set(paths)].map((p) => join(claudeHome(env), 'projects', p.replace(/[^a-zA-Z0-9]/g, '-'), 'memory'));
}

// A file inside one of the given memory folders.
export function inMemory(file, dirs) {
  if (typeof file !== 'string' || !file) return false;
  const full = resolve(file);
  return dirs.some((d) => full.startsWith(resolve(d) + sep));
}

// Text that looks like it holds a secret value, for the notes a run writes. Names of variables and
// keychain entries are fine; values are not.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/, // Stripe
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/, // Anthropic, OpenAI
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bAKIA[0-9A-Z]{16}\b/, // AWS
  /\bAIza[0-9A-Za-z_-]{35}\b/, // Google API
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /\bnpm_[A-Za-z0-9]{36}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}/, // GitLab
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/,
  /[a-z_]*secret[a-z_]*key["'`]?\s*[:=]\s*["'`]?[A-Za-z0-9/+]{16,}/i, // aws_secret_access_key = ...
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]{3,}@/i, // URL with a password
];

// A value after a name that says what it is: password: ..., STORE_TOKEN=..., "apiKey": "...".
// Not a name in its place (STRIPE_SECRET_KEY, $TOKEN, <from keychain>) or a word that points to
// where it lives.
const NAMED_VALUE = /(?:^|[^a-z])(?:password|passwd|secret|api[_-]?key|token|otp|passcode)["'`]?\s*[:=]\s*["'`]?([^\s"'`]{6,})/gi;
const POINTER = /^(?:[<${]|(?:keychain|env|environment|1password|vault|from|in|the|see|stored|set)\b)/i;

export function looksSecret(text) {
  const s = String(text ?? '');
  if (SECRET_PATTERNS.some((re) => re.test(s))) return true;
  for (const m of s.matchAll(NAMED_VALUE)) {
    if (!POINTER.test(m[1]) && !/^[A-Z][A-Z0-9_]{2,}$/.test(m[1])) return true;
  }
  return false;
}

// The text a Write or Edit puts into a file, to check for secrets.
export function writtenText(tool, input) {
  if (tool === 'Write') return String(input?.content ?? '');
  if (tool === 'Edit') return String(input?.new_string ?? '');
  if (tool === 'MultiEdit') return (input?.edits ?? []).map((e) => e?.new_string ?? '').join('\n');
  return '';
}

const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS']);
const WRITES = new Set(['Write', 'Edit', 'MultiEdit']);

// The only things the look-back may do: read what the run could read (the caller checks where),
// and write notes in this project's memory folder.
export function learnDecision(kind, tool, input, dirs) {
  if (kind === 'stop') return { decision: 'none' };
  if (kind !== 'pre' && kind !== 'permission') return { decision: 'deny', message: 'Only notes in memory can change now.' };
  if (READ_ONLY.has(tool)) return kind === 'permission' ? { decision: 'allow' } : { decision: 'none' };
  if (!WRITES.has(tool) || !inMemory(input?.file_path, dirs)) {
    return { decision: 'deny', message: 'The run is over: only notes in your memory folder can change now. Run nothing else and change no other file.' };
  }
  if (looksSecret(writtenText(tool, input))) {
    return { decision: 'deny', message: 'This note looks like it holds a secret value. Write where the secret lives (an environment variable or keychain entry name) instead of the value.' };
  }
  return { decision: 'allow' };
}

// The one line the look-back ends with: what it noted, or null.
export function learnedLine(text) {
  const line = String(text ?? '').trim().split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
  const m = line.match(/^\**Noted\**:\**\s*(.+)$/i);
  const noted = m ? m[1].replace(/\*+$/, '').trim() : null;
  return noted && !looksSecret(noted) ? noted.slice(0, 300) : null;
}
