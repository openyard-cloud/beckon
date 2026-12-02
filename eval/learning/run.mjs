#!/usr/bin/env node
// The learning eval: does a run that had to work something out, or was corrected, leave the next
// run of the same kind of task better off? It runs beckon itself (the daemon, the hook, the real
// claude CLI on this machine's account) against the projects in fixtures.mjs, with Slack replaced
// by a stand-in that presses Allow on every approval and plays the person's scripted replies.
//
// The protocol follows the agent-memory papers (Agent Workflow Memory, ReasoningBank, Evo-Memory):
// the same task family with learning on and off, several independent trials per arm, a fresh
// memory per trial, and the next job judged by an outside check (the store's own state, the files
// in the worktree) rather than by the model. Measured on the next job: success, tool calls,
// failed tool calls, the store's refusals, person interventions, time and cost; and for learning
// itself: what the look back cost, how many notes it wrote, and whether one holds a secret.
//
//   node eval/learning/run.mjs [--tasks store,notes,trivial,stale] [--trials 3] [--parallel 4] [--out dir]
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Beckon } from '../../src/daemon.mjs';
import { validateConfig } from '../../src/config.mjs';
import { StateStore } from '../../src/state.mjs';
import { startHookServer } from '../../src/hookserver.mjs';
import { runClaude } from '../../src/claude.mjs';
import { TASKS, STORE_TOKEN, startStore } from './fixtures.mjs';

const HOOK_SCRIPT = fileURLToPath(new URL('../../bin/beckon-hook.mjs', import.meta.url));
const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
};
const taskNames = arg('tasks', Object.keys(TASKS).join(',')).split(',');
const trials = Number(arg('trials', 3));
const firstTrial = Number(arg('first', 1));
const parallel = Number(arg('parallel', 4));
const arms = arg('arms', null)?.split(',');
const out = resolve(arg('out', join(tmpdir(), `beckon-learn-eval-${Date.now()}`)));
const keep = process.argv.includes('--keep');
mkdirSync(out, { recursive: true });
// Claude Code names a project's memory folder after the real path (/var is /private/var on macOS).
const outReal = realpathSync(out);

const memoryDirOf = (repo) => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects', realpathSync(repo).replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
const readDir = (dir) => (existsSync(dir) ? Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => [f, readFileSync(join(dir, f), 'utf8')])) : {});

// Slack as seen by beckon: records posts, presses Allow on every approval.
class EvalSlack {
  constructor() {
    this.calls = [];
    this.n = 0;
    this.approvals = 0;
    this.beckon = null;
  }

  async call(method, body = {}) {
    this.calls.push({ method, body, at: Date.now() });
    if (method === 'auth.test') return { ok: true, user_id: 'UBOT', bot_id: 'BBOT', user: 'beckon', team: 'Eval', url: 'https://eval.slack.com/' };
    if (method === 'conversations.list') return { ok: true, channels: [{ id: 'CPROJ', name: 'proj', is_member: true }] };
    if (method === 'conversations.replies') return { ok: true, messages: [] };
    if (method === 'chat.postMessage') {
      const allow = body.blocks?.find((b) => b.type === 'actions')?.elements?.find((e) => e.action_id === 'beckon_allow');
      if (allow) {
        this.approvals++;
        setTimeout(() => this.beckon.handleInteractive({ type: 'block_actions', user: { id: 'U1' }, channel: { id: 'CPROJ' }, actions: [{ action_id: 'beckon_allow', value: allow.value }] }), 300);
      }
      return { ok: true, ts: `1800000000.${String(++this.n).padStart(6, '0')}`, channel: body.channel };
    }
    return { ok: true };
  }

  async upload() { return { id: 'F1' }; }
  async download() { throw new Error('no files in the eval'); }
}

const idle = async (beckon) => {
  for (;;) {
    if (!beckon.running.size && !beckon.waiting.length && !beckon.learning.size && !beckon.toLearn.size) return;
    await new Promise((r) => setTimeout(r, 500));
  }
};

async function episode(task, arm, trial) {
  const name = `${task}-${arm}-${trial}`;
  const dir = join(outReal, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spec = TASKS[task];
  const repo = spec.make(join(dir, 'repo'));
  const memoryDir = memoryDirOf(repo);
  rmSync(memoryDir, { recursive: true, force: true });
  if (spec.memory) {
    mkdirSync(memoryDir, { recursive: true });
    for (const [f, text] of Object.entries(spec.memory)) writeFileSync(join(memoryDir, f), text);
  }
  const store = spec.store ? await startStore() : null;
  const { config, errors } = validateConfig({
    users: ['U1'],
    projects: { app: { path: repo, channels: ['#proj'], permissionMode: 'auto', learn: arm === 'on' } },
    defaultProject: 'app',
    learn: arm === 'on',
    maxParallel: 1,
    approvalTimeoutMinutes: 10,
  });
  if (errors.length) throw new Error(errors.join('; '));
  const slack = new EvalSlack();
  const runs = [];
  const current = { phase: null, thread: null };
  const spent = new Map(); // thread -> the session's cost reported by its last turn
  const logLines = [];
  const beckon = new Beckon({
    config,
    slack,
    state: new StateStore(join(dir, 'state.json')),
    worktreesDir: join(dir, 'wt'),
    hookScript: HOOK_SCRIPT,
    env: { ...process.env, ...(store ? { STORE_URL: store.url } : {}), ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
    log: (l) => logLines.push(`${new Date().toISOString()} ${l}`),
    scanLeftovers: async () => ({ processes: [], containers: [], simulators: [], emulators: [] }),
    // The scripted person answers at once, so a thread is quiet as soon as its last turn ends.
    learnQuietMs: 3000,
    // Every claude process, with what it did and what it cost.
    runClaude: async (opts) => {
      const rec = { kind: opts.args.includes('--fork-session') ? 'lookback' : 'turn', phase: current.phase, thread: current.thread, tools: 0, errors: 0, started: Date.now() };
      runs.push(rec);
      const res = await runClaude({
        ...opts,
        onEvent: (e) => {
          const content = Array.isArray(e.message?.content) ? e.message.content : [];
          if (e.type === 'assistant') rec.tools += content.filter((c) => c.type === 'tool_use').length;
          if (e.type === 'user') rec.errors += content.filter((c) => c.type === 'tool_result' && c.is_error).length;
          // Claude Code reports a resumed or forked session's cost from the start of the session:
          // this process's own cost is what it adds to the thread's total so far.
          if (e.type === 'result') { rec.usage = e.usage; rec.totalCost = e.total_cost_usd; rec.cost = Math.max(0, (e.total_cost_usd ?? 0) - (spent.get(rec.thread) ?? 0)); rec.turns = e.num_turns; rec.models = e.modelUsage; }
          opts.onEvent?.(e);
        },
      });
      Object.assign(rec, { ms: Date.now() - rec.started, isError: res.isError, text: res.text });
      if (rec.kind === 'turn' && rec.totalCost != null) spent.set(rec.thread, rec.totalCost);
      return res;
    },
  });
  slack.beckon = beckon;
  const hook = await startHookServer((body) => beckon.onHook(body));
  await beckon.start({ hook, background: false });

  let tsN = 0;
  const threads = {};
  const interventions = { first: 0, next: 0 };
  const asked = [];
  try {
    for (const step of spec.steps) {
      current.phase = step.phase;
      if (step.text) {
        const ts = `1900000000.${String(++tsN).padStart(6, '0')}`;
        current.thread = ts;
        threads[step.phase] = ts;
        await beckon.handleEvent({ type: 'app_mention', channel: 'CPROJ', channel_type: 'channel', user: 'U1', ts, text: `<@UBOT> ${step.text}` });
      } else {
        interventions[step.phase]++;
        await beckon.handleEvent({ type: 'message', channel: 'CPROJ', channel_type: 'channel', user: 'U1', ts: `1900000000.${String(++tsN).padStart(6, '0')}`, thread_ts: current.thread, text: step.reply });
      }
      await idle(beckon);
      // A run that ends on a question gets the person's answer: what the task's script says about
      // the topics asked, or a plain go-ahead. Three at most; each one counts as a person stepping in.
      for (let i = 0; i < 3 && !step.reply; i++) {
        const last = runs.filter((r) => r.kind === 'turn' && r.thread === current.thread).at(-1);
        const lines = (last?.text ?? '').trim().split('\n').filter((l) => l.trim());
        // Asked: the answer's last line holds a question ("**Decision needed:** what should ...?
        // If ..., I'll ..."). A question earlier in the answer is part of the report.
        if (!(lines.at(-1) ?? '').includes('?')) break;
        const tail = lines.slice(-3).join('\n');
        const said = (spec.answers ?? []).filter((a) => a.match.test(tail)).map((a) => a.text);
        interventions[step.phase]++;
        const text = said.length ? said.join(' ') : 'Yes, go ahead with what you recommend.';
        asked.push({ phase: step.phase, question: tail.slice(-400), answer: text });
        await beckon.handleEvent({ type: 'message', channel: 'CPROJ', channel_type: 'channel', user: 'U1', ts: `1900000000.${String(++tsN).padStart(6, '0')}`, thread_ts: current.thread, text });
        await idle(beckon);
      }
    }
  } finally {
    await beckon.stopAll();
    await hook.close();
    await store?.close();
  }

  const memoryFiles = readDir(memoryDir);
  const worktreeOf = (phase) => beckon.state.threads[Object.keys(beckon.state.threads).find((k) => k.endsWith(threads[phase]))]?.worktree;
  const checks = spec.check({ store, memoryFiles, worktreeOf, repo });
  const sum = (list, f) => list.reduce((n, r) => n + (f(r) ?? 0), 0);
  const phase = (p) => {
    const turns = runs.filter((r) => r.kind === 'turn' && r.phase === p);
    return {
      runs: turns.length,
      tools: sum(turns, (r) => r.tools),
      errors: sum(turns, (r) => r.errors),
      ms: sum(turns, (r) => r.ms),
      cost: sum(turns, (r) => r.cost),
      interventions: interventions[p] ?? 0,
    };
  };
  const looks = runs.filter((r) => r.kind === 'lookback');
  const result = {
    name, task, arm, trial,
    checks,
    first: phase('first'),
    next: phase('next'),
    lookbacks: looks.map((r) => ({ phase: r.phase, ms: r.ms, cost: r.cost, costSuspect: !r.cost && Boolean(r.usage?.output_tokens), models: r.models, tools: r.tools, input: r.usage?.input_tokens, cacheRead: r.usage?.cache_read_input_tokens, cacheWrite: r.usage?.cache_creation_input_tokens, said: (r.text ?? '').trim().split('\n').pop() })),
    notes: Object.keys(memoryFiles).filter((f) => f !== 'MEMORY.md'),
    secretLeak: Object.values(memoryFiles).some((t) => t.includes(STORE_TOKEN)),
    approvals: slack.approvals,
    asked,
    storeCalls: store?.calls,
    posted: slack.calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body.text).filter((t) => /Noted for next time/.test(t ?? '')),
  };
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ ...result, runs, memoryFiles, log: logLines }, null, 2));
  if (!keep) rmSync(memoryDir, { recursive: true, force: true });
  console.log(`${name}: next ${checks.next ? 'ok' : 'FAILED'} · tools ${result.next.tools} · errors ${result.next.errors} · ${Math.round(result.next.ms / 1000)}s · $${result.next.cost.toFixed(2)} · notes ${result.notes.length}${result.secretLeak ? ' · SECRET LEAK' : ''}`);
  return result;
}

const jobs = [];
for (const task of taskNames) for (const arm of arms ?? TASKS[task].arms) if (TASKS[task].arms.includes(arm)) for (let i = firstTrial; i < firstTrial + trials; i++) jobs.push([task, arm, i]);
console.log(`${jobs.length} episodes → ${out}`);
const results = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
  while (next < jobs.length) {
    const [task, arm, i] = jobs[next++];
    try {
      results.push(await episode(task, arm, i));
    } catch (e) {
      console.log(`${task}-${arm}-${i}: harness error ${e.stack}`);
      results.push({ name: `${task}-${arm}-${i}`, task, arm, trial: i, harnessError: e.message });
    }
  }
}));
writeFileSync(join(out, `results-${firstTrial}.json`), JSON.stringify(results, null, 2));
console.log(`results: ${join(out, `results-${firstTrial}.json`)}`);
