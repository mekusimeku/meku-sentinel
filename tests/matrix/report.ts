/**
 * Per-case verification-matrix report writer (test harness only; Node fs).
 * Writes test-results/matrix-<family>.json (gitignored) so results can be published with the exact commit.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reportRun } from './run-stamp';

export interface MatrixRow {
  id: string;
  expected: string;
  actual: string;
  pass: boolean;
  /** Optional deterministic detail (reason codes etc.). Never contains secrets or provider payloads. */
  detail?: Record<string, unknown>;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function reportPath(family: string): string {
  if (!/^[a-z_]{1,40}$/.test(family)) throw new RangeError('bad family name');
  return resolve(ROOT, 'test-results', `matrix-${family}.json`);
}

export function writeMatrixReport(family: string, rows: readonly MatrixRow[], meta: Record<string, unknown> = {}): string {
  const path = reportPath(family);
  mkdirSync(dirname(path), { recursive: true });
  const passed = rows.filter((r) => r.pass).length;
  const body = {
    family,
    environment: 'unit (pure policy kernel over synthetic fixtures; no network)',
    run: reportRun(),
    total: rows.length,
    passed,
    failed: rows.length - passed,
    ...meta,
    cases: [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
  return path;
}
