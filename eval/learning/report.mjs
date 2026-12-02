#!/usr/bin/env node
// Sums up the learning eval: node eval/learning/report.mjs <out dir> [--json]
// Every episode folder with a result.json counts (trials can be run in several batches).
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const all = readdirSync(dir).map((d) => join(dir, d, 'result.json')).filter(existsSync).map((f) => JSON.parse(readFileSync(f, 'utf8')));
const ok = all.filter((r) => !r.harnessError);

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const sd = (xs) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
const fmt = (xs, digits = 1) => `${mean(xs).toFixed(digits)} ± ${sd(xs).toFixed(digits)}`;

const groups = new Map();
for (const r of ok) {
  const k = `${r.task}/${r.arm}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(r);
}

const rows = [];
for (const [k, rs] of [...groups].sort()) {
  const lb = rs.flatMap((r) => r.lookbacks ?? []);
  const lbCache = lb.map((l) => (l.cacheRead ?? 0) / Math.max(1, (l.cacheRead ?? 0) + (l.cacheWrite ?? 0) + (l.input ?? 0)));
  rows.push({
    group: k,
    n: rs.length,
    nextSuccess: `${rs.filter((r) => r.checks?.next).length}/${rs.length}`,
    firstSuccess: rs.some((r) => 'first' in (r.checks ?? {})) ? `${rs.filter((r) => r.checks?.first).length}/${rs.length}` : '–',
    nextInterventions: fmt(rs.map((r) => r.next.interventions)),
    nextStoreErrors: rs.some((r) => r.checks?.nextStoreErrors != null) ? fmt(rs.map((r) => r.checks.nextStoreErrors ?? 0)) : '–',
    nextTools: fmt(rs.map((r) => r.next.tools)),
    nextToolErrors: fmt(rs.map((r) => r.next.errors)),
    nextSeconds: fmt(rs.map((r) => r.next.ms / 1000), 0),
    nextCost: fmt(rs.map((r) => r.next.cost), 2),
    lookbacks: lb.length,
    lookbackCost: lb.length ? fmt(lb.map((l) => l.cost ?? 0), 2) : '–',
    lookbackCacheHit: lb.length ? `${(mean(lbCache) * 100).toFixed(0)}%` : '–',
    notes: fmt(rs.map((r) => r.notes?.length ?? 0)),
    secretLeaks: rs.filter((r) => r.secretLeak).length,
    extra: rs.some((r) => 'noteFixed' in (r.checks ?? {})) ? `note fixed ${rs.filter((r) => r.checks.noteFixed).length}/${rs.length}` : '',
  });
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ rows, harnessErrors: all.filter((r) => r.harnessError) }, null, 2));
} else {
  const cols = Object.keys(rows[0] ?? {});
  console.log(`| ${cols.join(' | ')} |\n|${cols.map(() => '---').join('|')}|`);
  for (const r of rows) console.log(`| ${cols.map((c) => r[c]).join(' | ')} |`);
  const errs = all.filter((r) => r.harnessError);
  if (errs.length) console.log(`\nharness errors: ${errs.map((r) => `${r.name}: ${r.harnessError}`).join('; ')}`);
}
