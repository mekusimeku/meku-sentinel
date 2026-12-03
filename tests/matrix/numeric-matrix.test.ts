/**
 * Verification matrix, family=numeric (50 cases): hostile numeric evidence must never ALLOW and never throw.
 * Environment: unit — the REAL evaluatePolicy over SYNTHETIC fixtures; no network.
 * Each case first proves its seed-derived baseline is ALLOW, then applies exactly one numeric fault, so the fault
 * (and nothing else) is what moves the decision away from ALLOW.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { PolicyResult } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { MATRIX_NOW_MS, applyNumericVariant, buildNumericBaseline, type MatrixNumericCase } from './fixtures';
import { writeMatrixReport, type MatrixRow } from './report';

const here = dirname(fileURLToPath(import.meta.url));
const matrix = JSON.parse(readFileSync(resolve(here, '..', 'verification_matrix.json'), 'utf8')) as { cases: Array<{ family: string }> };
const cases = matrix.cases.filter((c): c is MatrixNumericCase => c.family === 'numeric') as MatrixNumericCase[];
const rows: MatrixRow[] = [];

/** The reason each variant must surface (code + evidence field). */
const EXPECTED_REASON: Record<MatrixNumericCase['variant'], { code: string; field: string }> = {
  nan: { code: 'REQUIRED_EVIDENCE_INVALID', field: 'pool' },
  infinity: { code: 'REQUIRED_EVIDENCE_INVALID', field: 'pricePrimary' },
  negative: { code: 'REQUIRED_EVIDENCE_INVALID', field: 'pool' },
  overflow: { code: 'REQUIRED_EVIDENCE_INVALID', field: 'mintAccount' },
  fractional_raw_supply: { code: 'REQUIRED_EVIDENCE_INVALID', field: 'mintAccount' },
  zero_supply: { code: 'REQUIRED_EVIDENCE_INVALID', field: 'mintAccount' },
  ratio_over_one: { code: 'REQUIRED_EVIDENCE_INVALID', field: 'topAccounts' },
  future_timestamp: { code: 'TIMESTAMP_IN_FUTURE', field: 'pricePrimary' },
};

describe('verification matrix: family=numeric', () => {
  it('has exactly 50 numeric cases over the 8 known variants', () => {
    expect(cases).toHaveLength(50);
    for (const c of cases) expect(Object.keys(EXPECTED_REASON)).toContain(c.variant);
  });

  it.each(cases.map((c) => [`${c.id} ${c.variant}`, c] as const))('%s', (_name, c) => {
    const { intent, evidence } = buildNumericBaseline(c, MATRIX_NOW_MS);
    const baseline = evaluatePolicy(intent, evidence, DEMO_CONSERVATIVE_V1, MATRIX_NOW_MS);
    expect(baseline.decision).toBe('ALLOW');

    const field = applyNumericVariant(evidence, c, MATRIX_NOW_MS);
    const results: PolicyResult[] = [];
    let error: string | null = null;
    // parameters.attempts: re-evaluate that many times; every attempt must be identical (determinism).
    for (let i = 0; i < Math.max(1, c.parameters.attempts); i++) {
      try {
        results.push(evaluatePolicy(intent, evidence, DEMO_CONSERVATIVE_V1, MATRIX_NOW_MS));
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
    }
    const r = results[0];
    // The row records pass only after every assertion of the case ran (final review TESTS-4): a NOT_ALLOW verdict with the
    // wrong decision, reason or coverage is a failed row, so the matrix total can never count it.
    let allChecksPassed = false;
    try {
      expect(error).toBeNull();
      expect(r).toBeDefined();
      const result = r as PolicyResult;
      expect(result.decision).not.toBe('ALLOW');
      expect(result.decision).toBe('REVIEW'); // invalid evidence never fabricates a verified BLOCK either
      const want = EXPECTED_REASON[c.variant];
      expect(result.reasons.some((x) => x.code === want.code && x.field === want.field)).toBe(true);
      expect(result.coverage.valid).toBeLessThan(result.coverage.required);
      for (const again of results.slice(1)) expect(again).toEqual(result);
      allChecksPassed = true;
    } finally {
      rows.push({
        id: c.id,
        expected: 'NOT_ALLOW (reject or review invalid evidence)',
        actual: r?.decision ?? `THROW:${error}`,
        pass: allChecksPassed && error === null && r !== undefined && r.decision !== 'ALLOW',
        detail: { variant: c.variant, seed: c.seed, field, reasons: r?.reasons.map((x) => `${x.code}:${x.field ?? '-'}`) ?? [] },
      });
    }
  });

  afterAll(() => {
    writeMatrixReport('numeric', rows, { policy: `${DEMO_CONSERVATIVE_V1.id}@${DEMO_CONSERVATIVE_V1.version}`, nowMs: MATRIX_NOW_MS });
  });
});
