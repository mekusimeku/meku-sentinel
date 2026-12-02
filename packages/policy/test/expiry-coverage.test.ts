/**
 * Receipt expiry (min over evidence deadlines), RECEIPT_WINDOW_CLOSED, coverage counts and determinism.
 * Environment: unit — real evaluatePolicy over SYNTHETIC evidence; no network.
 */
import { describe, expect, it } from 'vitest';
import type { PolicyEvidence } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, compareReasons, evaluatePolicy } from '@sentinel/policy';
import { buildIntent, buildValidEvidence } from '../../../tests/matrix/fixtures';
import { NOW, actionable, ago, has, iso, run } from './helpers';

describe('expiresAt = min(now + TTL, evidence deadlines) for ALLOW', () => {
  it('fresh evidence => now + receiptTtlSec', () => {
    const r = run();
    expect(r.decision).toBe('ALLOW');
    expect(r.expiresAt).toBe(iso(NOW + 30_000));
    expect(r.evaluatedAt).toBe(iso(NOW));
  });
  it('primary price deadline selected (observed 50 s ago => now + 10 s)', () => {
    const r = run({ mutate: (e) => void (e.pricePrimary.observedAt = ago(50)) });
    expect(r.expiresAt).toBe(iso(NOW + 10_000));
  });
  it('pool snapshot deadline selected (fetched 55 s ago => now + 5 s)', () => {
    const r = run({ mutate: (e) => void (e.pool.fetchedAt = ago(55)) });
    expect(r.expiresAt).toBe(iso(NOW + 5_000));
  });
  it('RPC deadline selected (top accounts fetched 87.5 s ago => now + 2.5 s)', () => {
    const r = run({ mutate: (e) => void (e.topAccounts.fetchedAt = iso(NOW - 87_500)) });
    expect(r.expiresAt).toBe(iso(NOW + 2_500));
  });
  it('the earliest of several deadlines wins', () => {
    const r = run({
      mutate: (e) => {
        e.pricePrimary.observedAt = ago(40); // +20 s
        e.pool.fetchedAt = ago(45); // +15 s
        e.network.fetchedAt = ago(80); // +10 s
        e.supplyCheck.fetchedAt = ago(84); // +6 s
      },
    });
    expect(r.expiresAt).toBe(iso(NOW + 6_000));
  });
  it('secondary price deadline is selected too (observed 45 s ago => now + 15 s)', () => {
    const r = run({ mutate: (e) => void (e.priceSecondary.observedAt = ago(45)) });
    expect(r.decision).toBe('ALLOW');
    expect(r.expiresAt).toBe(iso(NOW + 15_000));
  });
  it('a secondary price older than the maximum age => REVIEW PRICE_STALE on priceSecondary', () => {
    for (const s of [61, 64, 119]) {
      const r = run({ mutate: (e) => void (e.priceSecondary.observedAt = ago(s)) });
      expect(r.decision).toBe('REVIEW');
      expect(has(r, 'PRICE_STALE', 'priceSecondary')).toBe(true);
      expect(r.coverage.valid).toBe(6);
    }
  });
  it('a deadline exactly at now closes the window => REVIEW RECEIPT_WINDOW_CLOSED with TTL expiry', () => {
    const r = run({ mutate: (e) => void (e.network.fetchedAt = ago(90)) });
    expect(r.decision).toBe('REVIEW');
    expect(actionable(r)).toEqual(['RECEIPT_WINDOW_CLOSED']);
    expect(r.expiresAt).toBe(iso(NOW + 30_000));
  });
  it('non-ALLOW decisions expire at now + TTL regardless of evidence age', () => {
    const block = run({ notional: '20000', mutate: (e) => void (e.pricePrimary.observedAt = ago(59)) });
    expect(block.decision).toBe('BLOCK');
    expect(block.expiresAt).toBe(iso(NOW + 30_000));
    const review = run({ overrides: { priceDivergence: '0.2' }, mutate: (e) => void (e.pricePrimary.observedAt = ago(59)) });
    expect(review.decision).toBe('REVIEW');
    expect(review.expiresAt).toBe(iso(NOW + 30_000));
  });
  it('a custom TTL is honoured', () => {
    const r = run({ policy: { ...structuredClone(DEMO_CONSERVATIVE_V1), receiptTtlSec: 7 } });
    expect(r.expiresAt).toBe(iso(NOW + 7_000));
  });
});

describe('coverage', () => {
  it('7/7 when every required field is valid', () => {
    expect(run().coverage).toEqual({ valid: 7, required: 7 });
  });
  it('excludes missing, invalid, stale, future-dated and wrong-network fields', () => {
    const r = run({
      mutate: (e) => {
        Object.assign(e.pool, { status: 'MISSING', value: null }); // missing
        e.supplyCheck.value!.supplyRaw = 'x'; // invalid
        e.pricePrimary.observedAt = ago(61); // stale
        e.topAccounts.fetchedAt = iso(NOW + 10_000); // future
        e.network.value = { genesisHash: 'non-mainnet-genesis', matchesMainnet: false }; // wrong network
      },
    });
    expect(r.coverage).toEqual({ valid: 2, required: 7 });
    expect(r.decision).toBe('REVIEW');
  });
  it('the non-required return5m never counts', () => {
    const r = run({ mutate: (e) => Object.assign(e.return5m, { status: 'ERROR', value: null }) });
    expect(r.coverage).toEqual({ valid: 7, required: 7 });
    expect(r.decision).toBe('ALLOW');
  });
  it('a verified NOT_FOUND mint is valid evidence (of absence)', () => {
    const r = run({ mutate: (e) => void (e.mintAccount.value = { ...e.mintAccount.value!, state: 'NOT_FOUND' }) });
    expect(r.decision).toBe('BLOCK');
    // The mint is verified (absent); supply and top accounts could not be cross-checked against a decoded mint.
    expect(r.coverage.valid).toBe(5);
  });
});

describe('determinism and purity', () => {
  it('same inputs => deep-equal outputs; inputs are not mutated', () => {
    const e = buildValidEvidence(NOW, { reserveUsd: '60000', priceStale: true, unknownExtension: true, priceDivergence: '0.3' });
    const frozen = structuredClone(e);
    const a = evaluatePolicy(buildIntent('400'), e, DEMO_CONSERVATIVE_V1, NOW);
    const b = evaluatePolicy(buildIntent('400'), e, DEMO_CONSERVATIVE_V1, NOW);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(e).toEqual(frozen);
  });

  it('evidence key order, fact-id duplicates and finding order do not change the result', () => {
    const e = buildValidEvidence(NOW, { priceDivergence: '0.06' });
    e.findings = [
      { code: 'CHALLENGE_DISCREPANCY', tool: 'b_tool', factIds: ['f2'], summary: '' },
      { code: 'CHALLENGE_DISCREPANCY', tool: 'a_tool', factIds: ['f1'], summary: '' },
    ];
    const reordered = Object.fromEntries(Object.entries(structuredClone(e)).reverse()) as unknown as PolicyEvidence;
    reordered.findings = [...e.findings].reverse();
    reordered.pool.factIds = ['fx-pool', 'fx-pool'];
    const a = evaluatePolicy(buildIntent('100'), e, DEMO_CONSERVATIVE_V1, NOW);
    const b = evaluatePolicy(buildIntent('100'), reordered, DEMO_CONSERVATIVE_V1, NOW);
    expect(b).toEqual(a);
  });

  it('works on deeply frozen inputs', () => {
    const deepFreeze = <T>(o: T): T => {
      if (o && typeof o === 'object') {
        for (const v of Object.values(o)) deepFreeze(v);
        Object.freeze(o);
      }
      return o;
    };
    const e = deepFreeze(buildValidEvidence(NOW, { unknownExtension: true }));
    expect(() => evaluatePolicy(deepFreeze(buildIntent('100')), e, DEMO_CONSERVATIVE_V1, NOW)).not.toThrow();
  });

  it('reasons are totally ordered by code index, then field (null first), then message', () => {
    const r = run({
      overrides: { priceStale: true },
      mutate: (e) => {
        Object.assign(e.pool, { status: 'ERROR', value: null });
        Object.assign(e.network, { status: 'MISSING', value: null });
        e.conditions = ['PROVIDER_DEGRADED'];
      },
    });
    const sorted = [...r.reasons].sort(compareReasons);
    expect(r.reasons).toEqual(sorted);
    expect(r.reasons.map((x) => `${x.code}:${x.field}`)).toEqual([
      'PROVIDER_DEGRADED:null',
      'NETWORK_UNVERIFIED:network',
      'REQUIRED_EVIDENCE_MISSING:network',
      'REQUIRED_EVIDENCE_ERROR:pool',
      'PRICE_STALE:pricePrimary',
      'SINGLE_PROVIDER_FAMILY:priceSecondary',
    ]);
  });

  it('nowMs must be a finite integer epoch (injected clock contract)', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(() => evaluatePolicy(buildIntent('100'), buildValidEvidence(NOW), DEMO_CONSERVATIVE_V1, bad)).toThrow(RangeError);
    }
  });

  it('metrics carry fact-id provenance', () => {
    const r = run();
    const byName = Object.fromEntries(r.metrics.map((m) => [m.name, m.inputs]));
    expect(byName.exposureRatio).toEqual(['fx-pool']);
    expect(byName.priceDivergence).toEqual(['fx-price-1', 'fx-price-2']);
    expect(byName.topAccountShare).toEqual(['fx-top', 'fx-mint']);
    expect(byName.rpcAgeSec).toEqual(['fx-network', 'fx-mint', 'fx-supply', 'fx-top']);
    expect(has(r, 'SINGLE_PROVIDER_FAMILY')).toBe(true);
  });
});
