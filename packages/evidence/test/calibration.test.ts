// Fixture tests for lead-integration calibrations: pool counterpart eligibility (anti reserve-inflation) and
// CoinGecko holder distribution as the C2 concentration source. Synthetic world; no network.
import { describe, expect, it } from 'vitest';
import { collectMandatoryEvidence } from '@sentinel/evidence';
import { TEST_POLICY } from './fixtures/policy';
import { baseWorld, fakeEnv, MINT, OTHER_MINT, POOL_A, POOL_B, QUOTE } from './fixtures/world';

const inflatedWorld = () => baseWorld({
  pools: [
    { address: POOL_A, base: MINT, quote: OTHER_MINT, reserve: '9957381942.9412', name: 'FIX / OBSCURE', dex: 'fixture-dex' },
    { address: POOL_B, base: MINT, quote: QUOTE, reserve: '125000', name: 'FIX / QUOTE', dex: 'fixture-dex-2' },
  ],
});

describe('pool counterpart eligibility (fixture)', () => {
  it('excludes a huge-reserve pool paired with an unrecognized counterpart and selects the recognized one', async () => {
    const policy = { ...TEST_POLICY, eligibleCounterpartMints: [QUOTE] };
    const f = fakeEnv(inflatedWorld());
    const b = await collectMandatoryEvidence(f.deps(), MINT, policy);
    expect(b.evidence.pool.status).toBe('OK');
    expect(b.evidence.pool.value?.address).toBe(POOL_B);
    expect(b.evidence.pool.value?.counterpartMint).toBe(QUOTE);
    expect(b.pools.map((p) => p.address)).toEqual([POOL_B]);
    expect(b.evidence.priceSecondary.status).toBe('MISSING'); // only one eligible pool remains: no cross-check
    const excluded = b.facts.find((x) => x.id === 'ev:market.pools_excluded_counterpart');
    expect(excluded?.value).toEqual({ type: 'integer', value: 1 });
    expect(f.log.some((l) => l.endpoint.includes(POOL_A))).toBe(false); // never fetched trades for the excluded pool
  });

  it('with no recognized counterpart pool, the pool field is MISSING (no BLOCK/ALLOW basis)', async () => {
    const policy = { ...TEST_POLICY, eligibleCounterpartMints: ['So11111111111111111111111111111111111111112'] };
    const b = await collectMandatoryEvidence(fakeEnv(inflatedWorld()).deps(), MINT, policy);
    expect(b.evidence.pool.status).toBe('MISSING');
    expect(b.pools).toEqual([]);
  });

  it('without a configured list the previous behavior is unchanged (greatest reserve)', async () => {
    const b = await collectMandatoryEvidence(fakeEnv(inflatedWorld()).deps(), MINT, TEST_POLICY);
    expect(b.evidence.pool.value?.address).toBe(POOL_A);
  });
});

describe('CoinGecko holder distribution as concentration source C2 (fixture)', () => {
  it('top_10 + 11_20 summed exactly, provider timestamp kept as observedAt', async () => {
    const b = await collectMandatoryEvidence(fakeEnv(baseWorld()).deps(), MINT, TEST_POLICY);
    const h = b.evidence.holderConcentration!;
    expect(h.status).toBe('OK');
    expect(h.value).toMatchObject({ top20SharePct: '47.75', holdersCount: '4321', lastUpdated: '2026-12-02T11:58:00.000Z' });
    expect(h.observedAt).toBe('2026-12-02T11:58:00.000Z');
    expect(h.factIds).toEqual(['ev:market.holders_top20_pct']);
    const fact = b.facts.find((x) => x.id === 'ev:market.holders_top20_pct')!;
    expect(fact.limitations.join(' ')).toMatch(/beta/i);
  });

  it('info endpoint failure leaves holderConcentration non-OK and other fields unaffected', async () => {
    const f = fakeEnv(baseWorld(), [{ endpoint: 'cg.info', variant: '500', failures: 9 }]);
    const b = await collectMandatoryEvidence(f.deps(), MINT, TEST_POLICY);
    expect(b.evidence.holderConcentration!.status).not.toBe('OK');
    expect(b.evidence.holderConcentration!.value).toBeNull();
    expect(b.evidence.pool.status).toBe('OK');
    expect(b.evidence.pricePrimary.status).toBe('OK');
  });
});
