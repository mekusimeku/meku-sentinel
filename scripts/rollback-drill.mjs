#!/usr/bin/env node
/**
 * Rollback drill in a safe environment (gate G37): local workerd through `wrangler dev --local`, never the hosted Worker.
 * Builds two commits from clean detached worktrees with scripts/build.mjs, then runs them in turn on ONE persisted Durable
 * Object state, the way a Cloudflare rollback swaps code over storage that stays in place:
 *   1. candidate (the release) creates state: a guest session, a live assessment with its signed receipt, a Challenge Lab
 *      watch with an ALLOW that an injected LOWER_RESERVE replaces with a BLOCK;
 *   2. ROLLBACK to the previous commit on that state: health reports the previous build, the stored signing key is still the
 *      one in the keyset (not regenerated), the session, the assessment, receipt statuses (same payloadHash) and the Lab watch
 *      still read, and a new assessment is signed with the same key;
 *   3. ROLL FORWARD to the candidate: the same checks, including the assessment made during the rollback.
 * Offline by construction: SENTINEL_LIVE_ENABLED=false (no provider calls; live assessments are REVIEW), no Workers AI binding.
 *
 *   node scripts/rollback-drill.mjs <previous-sha> [--candidate <sha>] [--port 8799] [--out <file>]
 * Writes docs/evidence/rollback-drill-<UTC>Z.json (no tokens; ids shortened). Exit 0 when every check passed.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
if (!args[0] || args[0].startsWith('--')) { process.stderr.write('usage: node scripts/rollback-drill.mjs <previous-sha> [--candidate <sha>] [--port 8799] [--out <file>]\n'); process.exit(2); }
const PREV = git('rev-parse', `${args[0]}^{commit}`);
const CAND = git('rev-parse', `${val('--candidate', 'HEAD')}^{commit}`);
const PORT = Number(val('--port', '8799'));
const ORIGIN = `http://127.0.0.1:${PORT}`;
const started = new Date();
const stamp = started.toISOString().replace(/[:]/g, '').slice(0, 15);
const work = mkdtempSync(join(tmpdir(), 'sentinel-rollback-'));
const STATE = join(work, 'state');
const checks = [];
const record = (id, expected, observed, pass) => {
  checks.push({ id, at: new Date().toISOString(), expected, observed, result: pass ? 'PASS' : 'FAIL' });
  process.stderr.write(`${pass ? 'PASS' : 'FAIL'} ${id}: ${JSON.stringify(observed)}\n`);
};
const short = (s) => (typeof s === 'string' && s.length > 14 ? `${s.slice(0, 10)}…` : s ?? null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildAt(sha) {
  const src = join(work, `src-${sha.slice(0, 7)}`);
  git('worktree', 'add', '--detach', src, sha);
  try {
    execFileSync('pnpm', ['install', '--offline', '--frozen-lockfile'], { cwd: src, stdio: 'ignore' });
    execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: src, stdio: 'ignore' });
    const m = JSON.parse(readFileSync(join(src, 'dist/deploy/manifest.json'), 'utf8'));
    if (m.gitSha !== sha || m.dirty !== false) throw new Error(`build of ${sha.slice(0, 7)} is not clean (${m.gitSha.slice(0, 7)}, dirty ${m.dirty})`);
    const run = join(work, `run-${sha.slice(0, 7)}`);
    mkdirSync(run, { recursive: true });
    copyFileSync(join(src, 'dist/worker.js'), join(run, 'worker.js'));
    const vars = Object.fromEntries(m.bindings.filter((b) => b.type === 'plain_text').map((b) => [b.name, b.text]));
    Object.assign(vars, { SENTINEL_LIVE_ENABLED: 'false', SENTINEL_PUBLIC_ORIGIN: ORIGIN });
    const cfg = {
      name: m.name, main: 'worker.js', no_bundle: true, find_additional_modules: false, compatibility_date: m.compatibility_date,
      durable_objects: { bindings: [{ name: 'SENTINEL_CORE', class_name: 'SentinelCore' }] },
      migrations: [{ tag: m.migrations.new_tag, new_sqlite_classes: m.migrations.new_sqlite_classes }],
      kv_namespaces: [{ binding: 'DEPLOY_STAGING', id: 'local-drill' }], vars,
    };
    writeFileSync(join(run, 'wrangler.jsonc'), JSON.stringify(cfg, null, 2));
    return { sha, run, bundleSha256: m.bundleSha256 };
  } finally {
    git('worktree', 'remove', '--force', src);
  }
}

async function start(b) {
  const child = spawn('npx', ['--no-install', 'wrangler', 'dev', '--config', join(b.run, 'wrangler.jsonc'), '--local', '--ip', '127.0.0.1', '--port', String(PORT), '--persist-to', STATE],
    { cwd: ROOT, detached: true, stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, NO_PROXY: '*', no_proxy: '*' } });
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    try { const r = await fetch(`${ORIGIN}/api/v1/health`); if (r.status === 200) { const h = await r.json(); if (h.buildSha === b.sha) return child; } } catch { /* not up yet */ }
  }
  stop(child);
  throw new Error(`${b.sha.slice(0, 7)} did not come up on ${ORIGIN}`);
}
function stop(child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } }
async function waitDown() { for (let i = 0; i < 30; i++) { try { await fetch(`${ORIGIN}/api/v1/health`); } catch { return; } await sleep(500); } }

async function http(method, path, { token, body } = {}) {
  const h = {};
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json };
}
const intent = () => ({ chain: 'solana', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_rb_${randomBytes(9).toString('base64url')}` });
const liveKids = async () => ((await http('GET', '/.well-known/sentinel-keys.json')).json?.keys ?? []).map((k) => `${k.kid}:${k.status}`);
const kidOf = (a) => a?.receipt?.payload?.kid ?? null;
const ridOf = (a) => a?.receipt?.payload?.receiptId ?? null;

const out = { tool: 'scripts/rollback-drill.mjs', environment: 'local workerd via wrangler dev --local (persisted Durable Object state); offline: SENTINEL_LIVE_ENABLED=false, no AI binding', previous: PREV, candidate: CAND, startedAt: started.toISOString(), checks };
let child = null;
try {
  const cand = buildAt(CAND);
  const prev = buildAt(PREV);
  out.bundles = { candidate: cand.bundleSha256, previous: prev.bundleSha256 };

  // 1. candidate creates state
  child = await start(cand);
  const s = (await http('POST', '/api/v1/sessions', { body: {} })).json;
  const token = s?.sessionToken;
  const a1 = await http('POST', '/api/v1/assessments', { token, body: intent() });
  const A1 = a1.json?.assessment;
  const st1 = await http('GET', `/api/v1/receipts/${ridOf(A1)}/status`);
  const lab = await http('POST', '/api/v1/replay/watches', { token, body: { scenario: 'baseline-pass' } });
  const W = lab.json?.watch;
  const R1 = lab.json?.assessment;
  const inj = await http('POST', `/api/v1/replay/watches/${W?.watchId}/inject`, { token, body: { change: 'LOWER_RESERVE' } });
  const kids1 = await liveKids();
  record('RB1.candidate-state', 'candidate: session, signed live assessment (REVIEW offline), Lab ALLOW then BLOCK after LOWER_RESERVE',
    { build: CAND.slice(0, 7), session: !!token, assessment: a1.status, decision: A1?.decision, kid: kidOf(A1), lab: R1?.decision, inject: inj.json?.assessment?.decision, payloadHash: short(st1.json?.payloadHash) },
    !!token && a1.status === 201 && !!kidOf(A1) && R1?.decision === 'ALLOW' && inj.json?.assessment?.decision === 'BLOCK' && /^[0-9a-f]{64}$/.test(st1.json?.payloadHash ?? ''));
  stop(child); child = null; await waitDown();

  const verify = async (phase, build, extra = []) => {
    const h = (await http('GET', '/api/v1/health')).json;
    const kids = await liveKids();
    const g1 = await http('GET', `/api/v1/assessments/${A1?.assessmentId}`, { token });
    const st = await http('GET', `/api/v1/receipts/${ridOf(A1)}/status`);
    const r1 = await http('GET', `/api/v1/replay/receipts/${ridOf(R1)}/status`);
    const gw = await http('GET', `/api/v1/replay/watches/${W?.watchId}`, { token });
    const a = await http('POST', '/api/v1/assessments', { token, body: intent() });
    const earlier = [];
    for (const e of extra) earlier.push((await http('GET', `/api/v1/assessments/${e.assessmentId}`, { token })).status);
    const sameKey = kids.includes(kids1.find((k) => k.startsWith(`${kidOf(A1)}:`)) ?? '#');
    record(`${phase}.health`, `health reports ${build.slice(0, 7)}`, { buildSha: h?.buildSha?.slice(0, 7), status: h?.status }, h?.buildSha === build);
    record(`${phase}.signing-key`, 'the stored live signing key survives (same kid, same status); no new key generated', { before: kids1, now: kids }, sameKey && kids.length === kids1.length);
    // A build from before the status-to-payload binding serves statuses without payloadHash (docs/RUNBOOK.md "Rollback"): that is
    // reported, not hidden; a payloadHash that is served must be the one the candidate stored.
    const served = typeof st.json?.payloadHash === 'string';
    record(`${phase}.reads`, 'session, assessment (same decision), receipt status (the same payloadHash wherever the build serves one) and the Lab watch still read',
      { assessment: g1.status, decision: g1.json?.assessment?.decision ?? g1.json?.decision, status: st.status, payloadHashServed: served, samePayloadHash: served ? st.json.payloadHash === st1.json?.payloadHash : null, labWatch: gw.status, labReceipt: r1.json?.state, earlierAssessments: earlier },
      g1.status === 200 && (g1.json?.assessment?.decision ?? g1.json?.decision) === A1?.decision && st.status === 200 && (!served || st.json.payloadHash === st1.json?.payloadHash) && gw.status === 200 && r1.status === 200 && r1.json?.state !== 'CURRENT' && earlier.every((x) => x === 200));
    record(`${phase}.new-work`, 'a new assessment is signed with the same key', { status: a.status, decision: a.json?.assessment?.decision, kid: kidOf(a.json?.assessment) }, a.status === 201 && kidOf(a.json?.assessment) === kidOf(A1));
    return a.json?.assessment;
  };

  // 2. rollback to the previous commit, same state
  child = await start(prev);
  const A2 = await verify('RB2.rollback', PREV);
  stop(child); child = null; await waitDown();

  // 3. roll forward to the candidate
  child = await start(cand);
  await verify('RB3.roll-forward', CAND, A2 ? [A2] : []);
} catch (e) {
  record('RB.ERROR', 'no exception', String(e?.stack ?? e).slice(0, 400), false);
} finally {
  if (child) stop(child);
  await waitDown();
  rmSync(work, { recursive: true, force: true });
  try { git('worktree', 'prune'); } catch { /* ignore */ }
}
out.finishedAt = new Date().toISOString();
out.passed = checks.filter((c) => c.result === 'PASS').length;
out.failed = checks.filter((c) => c.result === 'FAIL').length;
const file = val('--out', join(ROOT, 'docs', 'evidence', `rollback-drill-${stamp}Z.json`));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ file: file.replace(`${ROOT}/`, ''), previous: PREV.slice(0, 7), candidate: CAND.slice(0, 7), passed: out.passed, failed: out.failed })}\n`);
process.exit(out.failed === 0 ? 0 : 1);
