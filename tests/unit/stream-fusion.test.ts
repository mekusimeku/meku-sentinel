/**
 * FIXTURE tests (synthetic world, fake fetch; no network): the worker's WebSocket price fusion only refreshes a pool that
 * evidence collection accepted for price evidence. An inactive pool reported for its reserve only must never receive a
 * price this way (evidence review, HIGH: an inactive pool can never support an ALLOW).
 */
import { describe, expect, it } from 'vitest';
import { collectMandatoryEvidence } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1 } from '@sentinel/policy';
import { applyStreamObservation } from '../../apps/worker/src/engine';
import { baseWorld, fakeEnv, MINT, NOW_MS, POOL_A, POOL_B } from '../../packages/evidence/test/fixtures/world';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

describe('applyStreamObservation (fixture)', () => {
  it('refreshes the primary price of an active selected pool', async () => {
    const f = fakeEnv(baseWorld({ pools: [{ address: POOL_A, base: MINT, quote: USDC, reserve: '500000' }, { address: POOL_B, base: MINT, quote: USDC, reserve: '200000' }] }));
    const b = await collectMandatoryEvidence(f.deps(), MINT, DEMO_CONSERVATIVE_V1);
    await applyStreamObservation(b, { mint: MINT, price: '1.5', pool: POOL_A, observedAtMs: NOW_MS - 1_000, receivedAtMs: NOW_MS, reserveUsd: null }, NOW_MS);
    expect(b.evidence.pricePrimary).toMatchObject({ status: 'OK', value: { priceUsd: '1.5', pool: POOL_A } });
  });

  it('never gives a price to an inactive pool that is reported for its reserve only', async () => {
    const f = fakeEnv(baseWorld({ pools: [{ address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: { buys: 0, sells: 0 } }] }));
    const b = await collectMandatoryEvidence(f.deps(), MINT, DEMO_CONSERVATIVE_V1);
    expect(b.evidence.pool.value?.address).toBe(POOL_A);
    await applyStreamObservation(b, { mint: MINT, price: '1.5', pool: POOL_A, observedAtMs: NOW_MS - 1_000, receivedAtMs: NOW_MS, reserveUsd: null }, NOW_MS);
    expect(b.evidence.pricePrimary).toMatchObject({ status: 'MISSING', value: null });
    expect(b.facts.some((x) => x.id === 'ev:market.price_stream')).toBe(true); // the observation is still recorded as a fact
  });
});
