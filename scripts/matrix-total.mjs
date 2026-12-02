#!/usr/bin/env node
/**
 * Totals the verification-matrix reports (test-results/matrix-<family>.json, written by the `matrix` and `matrix-worker`
 * vitest projects) against tests/verification_matrix.json and prints one line per family plus the grand total.
 *
 * Every case id of the matrix must appear in exactly one report of its own family and pass. Missing, duplicate, foreign or
 * failed cases are listed and make the exit code 1, so a partial or stale run can never read as "1000/1000".
 *   node scripts/matrix-total.mjs            # exit 1 unless every case passed
 *   node scripts/matrix-total.mjs --json     # machine-readable summary on stdout
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS = join(ROOT, 'test-results');
const asJson = process.argv.includes('--json');

const matrix = JSON.parse(readFileSync(join(ROOT, 'tests', 'verification_matrix.json'), 'utf8'));
/** @type {Map<string, string[]>} family -> case ids */
const expected = new Map();
for (const c of matrix.cases) {
  if (!expected.has(c.family)) expected.set(c.family, []);
  expected.get(c.family).push(c.id);
}

const files = existsSync(RESULTS) ? readdirSync(RESULTS).filter((f) => /^matrix-[a-z_]+\.json$/.test(f)).sort() : [];
/** @type {Map<string, { file: string, mtime: string, environment: string, rows: Array<{ id: string, pass: boolean }> }>} */
const reports = new Map();
for (const f of files) {
  const family = f.slice('matrix-'.length, -'.json'.length);
  let body;
  try { body = JSON.parse(readFileSync(join(RESULTS, f), 'utf8')); } catch { body = null; }
  const rows = Array.isArray(body?.cases) ? body.cases.filter((r) => r && typeof r.id === 'string').map((r) => ({ id: r.id, pass: r.pass === true })) : [];
  reports.set(family, { file: `test-results/${f}`, mtime: statSync(join(RESULTS, f)).mtime.toISOString(), environment: typeof body?.environment === 'string' ? body.environment : '', rows });
}

const families = [];
let total = 0;
let passed = 0;
const problems = [];
for (const [family, ids] of expected) {
  const rep = reports.get(family);
  const want = new Set(ids);
  const seen = new Map();
  for (const r of rep?.rows ?? []) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  const missing = ids.filter((id) => !seen.has(id));
  const duplicate = [...seen].filter(([, n]) => n > 1).map(([id]) => id);
  const foreign = [...seen.keys()].filter((id) => !want.has(id));
  const failed = (rep?.rows ?? []).filter((r) => want.has(r.id) && !r.pass).map((r) => r.id);
  const ok = ids.filter((id) => seen.get(id) === 1 && (rep?.rows ?? []).find((r) => r.id === id)?.pass === true).length;
  total += ids.length;
  passed += ok;
  families.push({ family, expected: ids.length, passed: ok, report: rep?.file ?? null, writtenAt: rep?.mtime ?? null, missing, failed, duplicate, foreign });
  if (!rep) problems.push(`${family}: no report (${ids.length} cases NOT_RUN)`);
  else {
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
  process.stdout.write(`${JSON.stringify({ total, passed, families: families.length, familiesReported: reported, complete, problems, perFamily: families }, null, 2)}\n`);
} else {
  const w = Math.max(...families.map((f) => f.family.length));
  for (const f of families) {
    const status = f.report === null ? 'NOT_RUN' : f.passed === f.expected ? 'PASS' : 'INCOMPLETE';
    process.stdout.write(`${f.family.padEnd(w)}  ${String(f.passed).padStart(4)}/${String(f.expected).padEnd(4)} ${status.padEnd(10)} ${f.report ?? '-'}${f.writtenAt ? ` (${f.writtenAt})` : ''}\n`);
  }
  for (const p of problems) process.stdout.write(`  ! ${p}\n`);
  process.stdout.write(`matrix: ${passed}/${total} cases passed (${reported}/${families.length} families reported)${complete ? '' : ' -- INCOMPLETE'}\n`);
}
process.exit(complete ? 0 : 1);
