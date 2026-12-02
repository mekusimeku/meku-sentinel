/**
 * Hardening from the independent policy review (reviewed SHA 8051832): every case below was a probe that
 * returned ALLOW (or overstated coverage) before the fix. Each must now be REVIEW, never ALLOW, never throw.
 * Environment: unit — real evaluatePolicy over SYNTHETIC evidence (tests/matrix/fixtures.ts); no network.
 */
import { describe, expect, it } from 'vitest';
import type { PolicyEvidence } from '@sentinel/contracts';
import { SYNTH } from '../../../tests/matrix/fixtures';
import { NOW, actionable, ago, has, iso, run } from './helpers';

const RPC_AND_POOL = ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool'] as const;
const PRICES = ['pricePrimary', 'priceSecondary'] as const;
const OTHER_POOL = 'So11111111111111111111111111111111111111112';

const drop = (e: PolicyEvidence, field: keyof PolicyEvidence, key: string): void => {
  delete (e[field] as unknown as Record<string, unknown>)[key];
};

describe('M1: fail-open timestamp guards are pinned (mutation survivors from the review)', () => {
  for (const f of RPC_AND_POOL) {
    it(`${f}: fetchedAt null or absent => REVIEW, REQUIRED_EVIDENCE_INVALID on ${f}`, () => {
      for (const mutate of [(e: PolicyEvidence) => void (e[f].fetchedAt = null), (e: PolicyEvidence) => drop(e, f, 'fetchedAt')]) {
        const r = run({ mutate });
        expect(r.decision).toBe('REVIEW');
        expect(has(r, 'REQUIRED_EVIDENCE_INVALID', f)).toBe(true);
        expect(r.coverage.valid).toBeLessThan(r.coverage.required);
      }
    });
  }
  for (const f of PRICES) {
    it(`${f}: observedAt null or absent => REVIEW, REQUIRED_EVIDENCE_INVALID on ${f}`, () => {
      for (const mutate of [(e: PolicyEvidence) => void (e[f].observedAt = null), (e: PolicyEvidence) => drop(e, f, 'observedAt')]) {
        const r = run({ mutate });
        expect(r.decision).toBe('REVIEW');
        expect(has(r, 'REQUIRED_EVIDENCE_INVALID', f)).toBe(true);
      }
    });
    it(`${f}: fetchedAt null => REVIEW (an observation must be bound to a response)`, () => {
      const r = run({ mutate: (e) => void (e[f].fetchedAt = null) });
      expect(r.decision).toBe('REVIEW');
      expect(has(r, 'REQUIRED_EVIDENCE_INVALID', f)).toBe(true);
    });
  }
});

describe('M2: the cross-check price has the same maximum age as the primary', () => {
  it('primary 59 s and secondary 119 s old => REVIEW PRICE_STALE (was ALLOW)', () => {
    const r = run({
      mutate: (e) => {
        e.pricePrimary.observedAt = ago(59);
        e.priceSecondary.observedAt = ago(119);
      },
    });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'PRICE_STALE', 'priceSecondary')).toBe(true);
  });
  it('secondary exactly at the maximum age is fresh; one millisecond more is stale', () => {
    expect(run({ mutate: (e) => void (e.priceSecondary.observedAt = ago(60)) }).decision).toBe('REVIEW'); // window closes at now
    expect(has(run({ mutate: (e) => void (e.priceSecondary.observedAt = ago(60)) }), 'RECEIPT_WINDOW_CLOSED')).toBe(true);
    const stale = run({ mutate: (e) => void (e.priceSecondary.observedAt = iso(NOW - 60_001)) });
    expect(has(stale, 'PRICE_STALE', 'priceSecondary')).toBe(true);
  });
});

describe('L: evidence fields are bound to each other', () => {
  it('primary price from a pool other than the selected pool => REVIEW', () => {
    const r = run({ mutate: (e) => void (e.pricePrimary.value!.pool = OTHER_POOL) });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'pricePrimary')).toBe(true);
  });
  it('primary and secondary pools swapped (secondary is the selected pool) => REVIEW', () => {
    const r = run({
      mutate: (e) => {
        e.pricePrimary.value!.pool = SYNTH.poolB;
        e.priceSecondary.value!.pool = SYNTH.poolA;
      },
    });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'pricePrimary')).toBe(true);
  });
  it('secondary price from the selected pool (primary unusable) is still not a cross-check', () => {
    const r = run({
      mutate: (e) => {
        e.pricePrimary.status = 'ERROR';
        e.priceSecondary.value!.pool = SYNTH.poolA;
      },
    });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'priceSecondary')).toBe(true);
  });
  it('pool counterpart equal to the intent mint => REVIEW', () => {
    const r = run({ mutate: (e) => void (e.pool.value!.counterpartMint = SYNTH.mint) });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'pool')).toBe(true);
  });
  it('5-minute candles from an unrelated pool are not used (RETURN_5M_UNAVAILABLE, informational)', () => {
    const r = run({ mutate: (e) => void (e.return5m.value!.pool = OTHER_POOL) });
    expect(r.decision).toBe('ALLOW');
    expect(has(r, 'RETURN_5M_UNAVAILABLE', 'return5m')).toBe(true);
    expect(r.metrics.find((m) => m.name === 'absReturn5m')?.status).toBe('UNAVAILABLE');
  });
  it('an unrelated-pool 5-minute crash cannot be used either way (no BLOCK/REVIEW from foreign candles)', () => {
    const r = run({
      mutate: (e) => {
        e.return5m.value!.pool = OTHER_POOL;
        e.return5m.value!.closeNow = '1';
      },
    });
    expect(has(r, 'RETURN_5M_ABOVE_MAXIMUM')).toBe(false);
  });
  for (const f of [...RPC_AND_POOL, ...PRICES] as const) {
    it(`${f}: status OK with no fact ids => REVIEW (no provenance)`, () => {
      const r = run({ mutate: (e) => void (e[f].factIds = []) });
      expect(r.decision).toBe('REVIEW');
      expect(has(r, 'REQUIRED_EVIDENCE_INVALID', f)).toBe(true);
    });
  }
});

describe('L: impossible timestamp orderings', () => {
  it('a trade observed 59 minutes after the response was fetched => REVIEW', () => {
    const r = run({
      mutate: (e) => {
        e.pricePrimary.fetchedAt = ago(3600);
        e.pricePrimary.observedAt = ago(5);
      },
    });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'pricePrimary')).toBe(true);
  });
  it('observedAt up to the clock-skew allowance after fetchedAt is accepted; beyond it is not', () => {
    const ok = run({ mutate: (e) => void Object.assign(e.priceSecondary, { fetchedAt: ago(10), observedAt: ago(5) }) });
    expect(ok.decision).toBe('ALLOW');
    const bad = run({ mutate: (e) => void Object.assign(e.priceSecondary, { fetchedAt: iso(NOW - 10_001), observedAt: ago(5) }) });
    expect(bad.decision).toBe('REVIEW');
    expect(has(bad, 'REQUIRED_EVIDENCE_INVALID', 'priceSecondary')).toBe(true);
  });
});

describe('L: bounded result size', () => {
  it('50,000 findings => one capped list plus a single REQUIRED_EVIDENCE_INVALID on findings', () => {
    const findings = Array.from({ length: 50_000 }, (_, i) => ({ tool: 'probe', factIds: [`f${i}`], note: 'x' }));
    const r = run({ mutate: (e) => void (e.findings = findings as never) });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'findings')).toBe(true);
    expect(r.reasons.length).toBeLessThanOrEqual(80);
    expect(JSON.stringify(r).length).toBeLessThan(100_000);
  });
  it('more than 8 conditions => REQUIRED_EVIDENCE_INVALID on conditions', () => {
    const r = run({ mutate: (e) => void (e.conditions = new Array(9).fill('PROVIDER_DEGRADED')) });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'conditions')).toBe(true);
  });
  it('8 conditions are accepted without the overflow reason', () => {
    const r = run({ mutate: (e) => void (e.conditions = new Array(8).fill('PROVIDER_DEGRADED')) });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'conditions')).toBe(false);
  });
});

describe('L: coverage counts only cross-checked RPC evidence', () => {
  it('undecodable mint (decimals 300) + an impossible top-account amount => supply and top accounts not counted', () => {
    const r = run({
      mutate: (e) => {
        e.mintAccount.value!.decimals = 300;
        e.topAccounts.value!.rawAmounts = ['18446744073709551615'];
      },
    });
    expect(r.decision).toBe('REVIEW');
    expect(r.coverage).toEqual({ valid: 4, required: 7 });
    expect(actionable(r)).toContain('REQUIRED_EVIDENCE_INVALID');
  });
});
