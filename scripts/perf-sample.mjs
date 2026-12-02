#!/usr/bin/env node
/**
 * Hosted performance sample (ACCEPTANCE: "at minimum 10 live assessment attempts across 3 mints, report failures and p50/p95").
 * Sequential and spaced (default 20 s) so it never hammers live providers; uses one guest session. Writes a JSON report with
 * per-attempt wall time, decision, coverage, AI status and model-call timings. Prints no token.
 *
 * Usage: NODE_USE_ENV_PROXY=1 node scripts/perf-sample.mjs <origin> --mints <m1,m2,m3> [--attempts 10] [--gap-ms 20000] [--out file]
 */
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const origin = args[0];
const flag = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
if (!origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) {
  console.error('usage: perf-sample.mjs <https-origin> --mints a,b,c [--attempts 10] [--gap-ms 20000] [--out file]');
  process.exit(2);
}
const mints = String(flag('--mints', '')).split(',').filter((m) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m));
const attempts = Math.max(1, Math.min(30, Number(flag('--attempts', '10'))));
const gapMs = Math.max(5000, Number(flag('--gap-ms', '20000')));
const out = flag('--out', null);
if (mints.length === 0) {
  console.error('no valid mints');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (xs, p) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

const sess = await fetch(`${origin}/api/v1/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
if (sess.status !== 201) {
  console.error(`session creation failed: HTTP ${sess.status}`);
  process.exit(1);
}
const { sessionToken } = await sess.json();
const health = await (await fetch(`${origin}/api/v1/health`)).json();

const rows = [];
for (let i = 0; i < attempts; i++) {
  const mint = mints[i % mints.length];
  const body = { requestId: `perf_${Date.now()}_${i}`, chain: 'solana', mint, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' };
  const t0 = performance.now();
  const startedAt = new Date().toISOString();
  let row = { i, mint, startedAt };
  try {
    const r = await fetch(`${origin}/api/v1/assessments`, { method: 'POST', headers: { authorization: `Bearer ${sessionToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const ms = Math.round(performance.now() - t0);
    const j = await r.json().catch(() => null);
    const a = j?.assessment;
    row = {
      ...row,
      httpStatus: r.status,
      ms,
      decision: a?.decision ?? null,
      coverage: a?.coverage ?? null,
      reasons: a ? [...new Set(a.reasons.map((x) => x.code))] : null,
      ai: a ? { status: a.agent?.status, model: a.agent?.model, calls: (a.agent?.modelCalls ?? []).map((c) => ({ phase: c.phase, ok: c.ok, ms: c.ms, error: c.error })) } : null,
      error: a ? null : (j?.error?.code ?? 'NO_ASSESSMENT'),
    };
  } catch (e) {
    row = { ...row, httpStatus: null, ms: Math.round(performance.now() - t0), error: e instanceof Error ? e.name : 'ERROR' };
  }
  rows.push(row);
  console.error(`#${i} ${mint.slice(0, 6)}… ${row.httpStatus} ${row.ms} ms ${row.decision ?? row.error} ai=${row.ai?.status ?? '-'}`);
  if (i < attempts - 1) await sleep(gapMs);
}

const ok = rows.filter((r) => r.httpStatus === 201 || r.httpStatus === 200);
const times = ok.map((r) => r.ms);
const report = {
  tool: 'meku-sentinel perf-sample',
  origin,
  buildSha: health.buildSha,
  providers: health.providers,
  startedAt: rows[0]?.startedAt,
  finishedAt: new Date().toISOString(),
  attempts: rows.length,
  succeeded: ok.length,
  failed: rows.length - ok.length,
  mints,
  wallMs: { p50: pct(times, 50), p95: pct(times, 95), max: times.length ? Math.max(...times) : null, n: times.length },
  aiStatuses: Object.fromEntries([...new Set(ok.map((r) => r.ai?.status))].map((s) => [s, ok.filter((r) => r.ai?.status === s).length])),
  decisions: Object.fromEntries([...new Set(ok.map((r) => r.decision))].map((d) => [d, ok.filter((r) => r.decision === d).length])),
  rows,
  note: 'Hypothetical intents only. Sequential, spaced requests; one guest session; token not recorded.',
};
const json = `${JSON.stringify(report, null, 2)}\n`;
if (out) writeFileSync(out, json);
else process.stdout.write(json);
console.error(`p50 ${report.wallMs.p50} ms, p95 ${report.wallMs.p95} ms, ${report.succeeded}/${report.attempts} succeeded`);
