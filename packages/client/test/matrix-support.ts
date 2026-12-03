/**
 * Shared support for the receipt/environment verification-matrix suites: loads cases from
 * tests/verification_matrix.json and writes per-case JSON reports under test-results/ (gitignored).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { reportRun } from '../../../tests/matrix/run-stamp';

export interface MatrixCase {
  id: string;
  family: string;
  seed: number;
  variant: string;
  parameters: { delayMs: number; attempts: number; revision: number };
  expectedInvariant: string;
}

const ROOT = new URL('../../../', import.meta.url);

export function loadFamily(family: string): MatrixCase[] {
  const m = JSON.parse(readFileSync(new URL('tests/verification_matrix.json', ROOT), 'utf8')) as { cases: MatrixCase[] };
  return m.cases.filter((c) => c.family === family);
}

export interface CaseReport {
  id: string;
  seed: number;
  variant: string;
  parameters: MatrixCase['parameters'];
  expectedInvariant: string;
  pass: boolean;
  [k: string]: unknown;
}

export function writeReport(family: string, environment: string, reports: CaseReport[], extra: Record<string, unknown> = {}): string {
  const dir = new URL('test-results/', ROOT);
  mkdirSync(dir, { recursive: true });
  const file = new URL(`matrix-${family}.json`, dir);
  const sorted = [...reports].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const body = {
    family,
    environment,
    generatedAt: new Date().toISOString(),
    node: process.version,
    run: reportRun(),
    total: sorted.length,
    passed: sorted.filter((r) => r.pass).length,
    failed: sorted.filter((r) => !r.pass).length,
    ...extra,
    cases: sorted,
  };
  writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
  return fileURLToPath(file);
}
