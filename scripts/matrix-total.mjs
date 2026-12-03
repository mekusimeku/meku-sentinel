#!/usr/bin/env node
/**
 * Totals the verification-matrix reports (test-results/matrix-<family>.json, written by the `matrix` and `matrix-worker`
 * vitest projects) against tests/verification_matrix.json and prints one line per family plus the grand total.
 *
 * Every case id of the matrix must appear in exactly one report of its own family and pass. Missing, duplicate, foreign or
 * failed cases are listed and make the exit code 1, so a partial or stale run can never read as "1000/1000".
 *
 * Run binding: every report carries the stamp of the vitest run that wrote it (`run`: run id, git HEAD, start time; written
 * by tests/matrix/global-setup.ts). All reports must carry the SAME run id (the most recently started run among them), and,
 * when git is available here, that run's HEAD must be the current HEAD (without git, the run must have started within the
 * last 24 h). A run started on a working tree with uncommitted changes (`dirty`: a modified or staged tracked file, or an
 * untracked file that .gitignore does not ignore, see tests/matrix/run-stamp.ts) did not test the commit named by its HEAD,
 * so its reports are STALE too unless `--allow-dirty` is given (for local iteration only; a release total never uses it). A report that fails this is STALE and none of its cases count, so reports from an earlier run, a partial
 * run, another commit or an uncommitted tree never total 1000/1000: re-run `pnpm test:matrix` (or `pnpm test:all`).
 *   node scripts/matrix-total.mjs                # exit 1 unless every case passed in one clean run at the current HEAD
 *   node scripts/matrix-total.mjs --allow-dirty  # also accept a run started with uncommitted changes or untracked, non-ignored files (local use only)
 *   node scripts/matrix-total.mjs --json         # machine-readable summary on stdout
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS = join(ROOT, 'test-results');
const asJson = process.argv.includes('--json');
const allowDirty = process.argv.includes('--allow-dirty');

const matrix = JSON.parse(readFileSync(join(ROOT, 'tests', 'verification_matrix.json'), 'utf8'));
/** @type {Map<string, string[]>} family -> case ids */
const expected = new Map();
for (const c of matrix.cases) {
  if (!expected.has(c.family)) expected.set(c.family, []);
  expected.get(c.family).push(c.id);
}

const files = existsSync(RESULTS) ? readdirSync(RESULTS).filter((f) => /^matrix-[a-z_]+\.json$/.test(f)).sort() : [];
/** @typedef {{ id: string, head: string | null, dirty: boolean | null, startedAt: string }} Run */
/** @type {Map<string, { file: string, mtime: string, environment: string, run: Run | null, rows: Array<{ id: string, pass: boolean }> }>} */
const reports = new Map();
/** @returns {Run | null} */
function runOf(v) {
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !/^[0-9a-f-]{36}$/.test(v.id) || typeof v.startedAt !== 'string') return null;
  return { id: v.id, head: typeof v.head === 'string' ? v.head : null, dirty: typeof v.dirty === 'boolean' ? v.dirty : null, startedAt: v.startedAt };
}
for (const f of files) {
  const family = f.slice('matrix-'.length, -'.json'.length);
  let body;
  try { body = JSON.parse(readFileSync(join(RESULTS, f), 'utf8')); } catch { body = null; }
  const rows = Array.isArray(body?.cases) ? body.cases.filter((r) => r && typeof r.id === 'string').map((r) => ({ id: r.id, pass: r.pass === true })) : [];
  reports.set(family, { file: `test-results/${f}`, mtime: statSync(join(RESULTS, f)).mtime.toISOString(), environment: typeof body?.environment === 'string' ? body.environment : '', run: runOf(body?.run), rows });
}

/** @returns {string | null} */
function currentHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim() || null;
  } catch {
    return null;
  }
}
const head = currentHead();
const FRESH_MS = 24 * 3600 * 1000;

// Run binding: the accepted run is the most recently started run among the reports. A report from any other run, an
// unstamped report, one written at another commit (or, without git, by a run older than 24 h) is STALE: none of its cases
// count as passed, so a stale report can never contribute to "1000/1000".
const stamped = [...reports.entries()].filter(([family, rep]) => expected.has(family) && rep.run !== null);
const run = stamped.length ? stamped.map(([, rep]) => rep.run).reduce((a, b) => (Date.parse(b.startedAt) > Date.parse(a.startedAt) ? b : a)) : null;
/** @returns {string | null} why this report cannot be totalled with the accepted run, or null */
function staleReason(rep) {
  if (!rep.run) return 'report carries no run stamp (written by an older harness or outside a stamped run)';
  if (run && rep.run.id !== run.id) return `report is from an earlier run (${rep.run.id}, started ${rep.run.startedAt}), not run ${run.id}`;
  if (head !== null && rep.run.head !== head) return `report was written at ${rep.run.head ?? 'an unknown commit'}, but HEAD is ${head}`;
  if (head === null && !(Date.now() - Date.parse(rep.run.startedAt) <= FRESH_MS)) return `no git here and the report's run started ${rep.run.startedAt} (older than 24 h)`;
  if (rep.run.dirty === true && !allowDirty) return `run ${rep.run.id} started with uncommitted changes or untracked, non-ignored files, so it did not test ${rep.run.head ?? 'a commit'}; commit and re-run, or pass --allow-dirty for a local total`;
  return null;
}

const families = [];
let total = 0;
let passed = 0;
const problems = [];
for (const [family, ids] of expected) {
  const rep = reports.get(family);
  const stale = rep ? staleReason(rep) : null;
  const want = new Set(ids);
  const seen = new Map();
  for (const r of rep?.rows ?? []) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  const missing = ids.filter((id) => !seen.has(id));
  const duplicate = [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  const foreign = [...seen.keys()].filter((id) => !want.has(id));
  const failed = (rep?.rows ?? []).filter((r) => want.has(r.id) && !r.pass).map((r) => r.id);
  const ok = stale ? 0 : ids.filter((id) => seen.get(id) === 1 && (rep?.rows ?? []).find((r) => r.id === id)?.pass === true).length;
  total += ids.length;
  passed += ok;
  families.push({ family, expected: ids.length, passed: ok, report: rep?.file ?? null, writtenAt: rep?.mtime ?? null, run: rep?.run?.id ?? null, stale, missing, failed, duplicate, foreign });
  if (!rep) problems.push(`${family}: no report (${ids.length} cases NOT_RUN)`);
  else {
    if (stale) problems.push(`${family}: STALE, ${stale}; re-run the matrix (pnpm test:matrix)`);
    if (missing.length) problems.push(`${family}: ${missing.length} case(s) missing from ${rep.file}: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', ...' : ''}`);
    if (failed.length) problems.push(`${family}: ${failed.length} case(s) FAILED: ${failed.slice(0, 10).join(', ')}${failed.length > 10 ? ', ...' : ''}`);
    if (duplicate.length) problems.push(`${family}: duplicate case ids: ${duplicate.slice(0, 10).join(', ')}`);
    if (foreign.length) problems.push(`${family}: ids that are not ${family} cases: ${foreign.slice(0, 10).join(', ')}`);
  }
}
for (const family of reports.keys()) if (!expected.has(family)) problems.push(`unexpected report test-results/matrix-${family}.json (no such family in the matrix)`);

const reported = families.filter((f) => f.report !== null).length;
const complete = passed === total && problems.length === 0;
if (asJson) {
  process.stdout.write(`${JSON.stringify({ total, passed, families: families.length, familiesReported: reported, complete, run, head, allowDirty, problems, perFamily: families }, null, 2)}\n`);
} else {
  const w = Math.max(...families.map((f) => f.family.length));
  for (const f of families) {
    const status = f.report === null ? 'NOT_RUN' : f.stale ? 'STALE' : f.passed === f.expected ? 'PASS' : 'INCOMPLETE';
    process.stdout.write(`${f.family.padEnd(w)}  ${String(f.passed).padStart(4)}/${String(f.expected).padEnd(4)} ${status.padEnd(10)} ${f.report ?? '-'}${f.writtenAt ? ` (${f.writtenAt})` : ''}\n`);
  }
  for (const p of problems) process.stdout.write(`  ! ${p}\n`);
  if (run) process.stdout.write(`run ${run.id} started ${run.startedAt} at ${run.head ?? 'unknown commit (no git)'}${run.dirty ? ` (working tree had uncommitted changes or untracked, non-ignored files${allowDirty ? '; accepted by --allow-dirty' : ''})` : ''}${head !== null && run.head !== head ? ` -- HEAD is now ${head}` : ''}\n`);
  process.stdout.write(`matrix: ${passed}/${total} cases passed (${reported}/${families.length} families reported)${complete ? '' : ' -- INCOMPLETE'}\n`);
}
process.exit(complete ? 0 : 1);
