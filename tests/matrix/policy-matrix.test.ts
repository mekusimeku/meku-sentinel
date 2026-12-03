/**
 * Verification matrix, family=policy (600 cases).
 * Environment: unit — the REAL evaluatePolicy over SYNTHETIC fixtures (tests/matrix/fixtures.ts); no network.
 * Each case asserts the matrix verdict, an independent reason-level oracle, and the decision invariants.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { REASON_CODES, parseDecimal, parseRfc3339, type PolicyResult, type ReasonCode } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { MATRIX_NOW_MS, buildPolicyCase, type MatrixPolicyCase } from './fixtures';
import { writeMatrixReport, type MatrixRow } from './report';

const here = dirname(fileURLToPath(import.meta.url));
const matrix = JSON.parse(readFileSync(resolve(here, '..', 'verification_matrix.json'), 'utf8')) as { cases: Array<{ family: string }> };
const cases = matrix.cases.filter((c): c is MatrixPolicyCase => c.family === 'policy') as MatrixPolicyCase[];
const rows: MatrixRow[] = [];

/** Independent oracle (exact rationals) for the reason codes each fixture dimension must produce. */
function oracleCodes(c: MatrixPolicyCase): { block: Set<ReasonCode>; review: Set<ReasonCode> } {
  const f = c.fixture;
  const p = DEMO_CONSERVATIVE_V1;
  const notional = parseDecimal(f.notionalUsd);
  const block = new Set<ReasonCode>();
  const review = new Set<ReasonCode>();
  if (notional.gt(parseDecimal(p.maxNotionalUsd))) block.add('NOTIONAL_ABOVE_CAP');
  if (f.reserveUsd === null) review.add('REQUIRED_EVIDENCE_MISSING');
  else {
    const reserve = parseDecimal(f.reserveUsd);
    if (reserve.lt(parseDecimal(p.minPoolReserveUsd))) block.add('RESERVE_BELOW_MINIMUM');
    else if (notional.div(reserve).gt(parseDecimal(p.maxExposureRatio))) block.add('EXPOSURE_ABOVE_MAXIMUM');
  }
  if (f.priceStale) review.add('PRICE_STALE');
  if (f.unknownExtension) review.add('UNKNOWN_EXTENSION');
  if (parseDecimal(f.priceDivergence).gt(parseDecimal(p.maxPriceDivergence))) review.add('PRICE_DIVERGENCE_ABOVE_MAXIMUM');
  return { block, review };
}

function assertInvariants(r: PolicyResult, nowMs: number): void {
  const blocks = r.reasons.filter((x) => x.severity === 'BLOCK');
  const reviews = r.reasons.filter((x) => x.severity === 'REVIEW');
  // Precedence: BLOCK > REVIEW > ALLOW, derived only from reasons.
  if (blocks.length > 0) expect(r.decision).toBe('BLOCK');
  else if (reviews.length > 0) expect(r.decision).toBe('REVIEW');
  else expect(r.decision).toBe('ALLOW');
  // ALLOW has no BLOCK/REVIEW reasons and a receipt window strictly in the future, never beyond TTL.
  const exp = parseRfc3339(r.expiresAt) as number;
  if (r.decision === 'ALLOW') {
    expect(exp).toBeGreaterThan(nowMs);
    expect(exp).toBeLessThanOrEqual(nowMs + DEMO_CONSERVATIVE_V1.receiptTtlSec * 1000);
    expect(r.coverage.valid).toBe(r.coverage.required);
  } else {
    expect(exp).toBe(nowMs + DEMO_CONSERVATIVE_V1.receiptTtlSec * 1000);
  }
  // Reasons sorted by REASON_CODES index, then field.
  for (let i = 1; i < r.reasons.length; i++) {
    const a = r.reasons[i - 1]!;
    const b = r.reasons[i]!;
    const ia = REASON_CODES.indexOf(a.code);
    const ib = REASON_CODES.indexOf(b.code);
    expect(ia <= ib).toBe(true);
    if (ia === ib && a.field !== null && b.field !== null) expect(a.field <= b.field).toBe(true);
  }
  expect(r.evaluatedAt).toBe(new Date(nowMs).toISOString());
  expect(r.metrics.map((m) => m.name)).toEqual(['exposureRatio', 'priceDivergence', 'absReturn5m', 'topAccountShare', 'priceAgeSec', 'marketSnapshotAgeSec', 'rpcAgeSec']);
}

describe('verification matrix: family=policy', () => {
  it('has exactly 600 policy cases with known verdicts', () => {
    expect(cases).toHaveLength(600);
    for (const c of cases) expect(['ALLOW', 'REVIEW', 'BLOCK']).toContain(c.expected);
  });

  it.each(cases.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const { intent, evidence } = buildPolicyCase(c, MATRIX_NOW_MS);
    const before = structuredClone(evidence);
    let r: PolicyResult | null = null;
    let error: string | null = null;
    try {
      r = evaluatePolicy(intent, evidence, DEMO_CONSERVATIVE_V1, MATRIX_NOW_MS);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const codes = r ? r.reasons.map((x) => x.code) : [];
    // The row records pass only after every assertion of the case ran (final review TESTS-4): a case whose reason oracle,
    // invariants or determinism check fails is a failed row, so the matrix total can never count it.
    let allChecksPassed = false;
    try {
      expect(error).toBeNull();
      const result = r as PolicyResult;
      expect(result.decision).toBe(c.expected);

      // Reason-level oracle: every fixture dimension produces its own reason, and nothing else blocks.
      const o = oracleCodes(c);
      const blockCodes = new Set(result.reasons.filter((x) => x.severity === 'BLOCK').map((x) => x.code));
      expect(blockCodes).toEqual(o.block);
      const reviewCodes = new Set(result.reasons.filter((x) => x.severity === 'REVIEW').map((x) => x.code));
      expect(reviewCodes).toEqual(o.review);
      if (o.review.has('REQUIRED_EVIDENCE_MISSING')) {
        expect(result.reasons.some((x) => x.code === 'REQUIRED_EVIDENCE_MISSING' && x.field === 'pool')).toBe(true);
      }

      assertInvariants(result, MATRIX_NOW_MS);
      // Purity and determinism: inputs untouched, and a second evaluation (also on a clone) is deep-equal.
      expect(evidence).toEqual(before);
      expect(evaluatePolicy(intent, evidence, DEMO_CONSERVATIVE_V1, MATRIX_NOW_MS)).toEqual(result);
      expect(evaluatePolicy(structuredClone(intent), structuredClone(evidence), DEMO_CONSERVATIVE_V1, MATRIX_NOW_MS)).toEqual(result);
      allChecksPassed = true;
    } finally {
      rows.push({ id: c.id, expected: c.expected, actual: r?.decision ?? `THROW:${error}`, pass: allChecksPassed && r?.decision === c.expected, detail: { seed: c.seed, reasons: codes } });
    }
  });

  afterAll(() => {
    writeMatrixReport('policy', rows, { policy: `${DEMO_CONSERVATIVE_V1.id}@${DEMO_CONSERVATIVE_V1.version}`, nowMs: MATRIX_NOW_MS });
  });
});
