/**
 * FIXTURE tests (synthetic world, fake fetch; no network): the worker's WebSocket price fusion only refreshes a pool that
 * evidence collection accepted for price evidence. An inactive pool reported for its reserve only must never receive a
 * price this way (evidence review, HIGH: an inactive pool can never support an ALLOW).
 */
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '@sentinel/contracts';
import { collectMandatoryEvidence } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { applyStreamObservation } from '../../apps/worker/src/engine';
import { baseWorld, fakeEnv, MINT, NOW_MS, POOL_A, POOL_B } from '../../packages/evidence/test/fixtures/world';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const INTENT = { chain: 'solana' as const, mint: MINT, side: 'ACQUIRE' as const, usdNotional: '250', policyId: 'demo-conservative-v1' as const };
const liquid = () => baseWorld({ pools: [{ address: POOL_A, base: MINT, quote: USDC, reserve: '500000' }, { address: POOL_B, base: MINT, quote: USDC, reserve: '200000' }] });
const OBS = { mint: MINT, price: '1.2345', pool: POOL_A, observedAtMs: NOW_MS - 2_000, receivedAtMs: NOW_MS, reserveUsd: null };

/** Marks every trade of the selected pool anomalous (CoinGecko's own flag), so REST collection rejects the price. */
function anomalousTrades(inner: FetchLike): FetchLike {
  return async (url, init) => {
    const r = await inner(url, init);
    if (!new URL(url).pathname.endsWith(`/pools/${POOL_A}/trades`)) return r;
    const j = (await r.json()) as { data: Array<{ attributes: Record<string, unknown> }> };
    for (const t of j.data) t.attributes.is_anomalous = true;
    return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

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

  // Release review CORRECTNESS-2: the stream may only REFRESH an OK REST price of the same pool, never stand in for one
  // that collection rejected. Each case below was REVIEW before the tick and turned into ALLOW after it.
  for (const variant of ['wrong_mint', '500'] as const) {
    it(`never replaces a REST primary price that collection marked ${variant === 'wrong_mint' ? 'INVALID (trades not of this mint)' : 'ERROR (HTTP 500)'}`, async () => {
      const f = fakeEnv(liquid(), [{ endpoint: `cg.trades.${POOL_A}`, variant, failures: 99 }]);
      const b = await collectMandatoryEvidence(f.deps(), MINT, DEMO_CONSERVATIVE_V1);
      const status = variant === 'wrong_mint' ? 'INVALID' : 'ERROR';
      expect(b.evidence.pricePrimary.status).toBe(status);
      expect(evaluatePolicy(INTENT, b.evidence, DEMO_CONSERVATIVE_V1, NOW_MS).decision).toBe('REVIEW');
      await applyStreamObservation(b, OBS, NOW_MS);
      expect(b.evidence.pricePrimary.status).toBe(status);
      const after = evaluatePolicy(INTENT, b.evidence, DEMO_CONSERVATIVE_V1, NOW_MS);
      expect(after.decision).toBe('REVIEW');
      expect(after.reasons.map((r) => r.code)).toContain(variant === 'wrong_mint' ? 'REQUIRED_EVIDENCE_INVALID' : 'REQUIRED_EVIDENCE_ERROR');
      expect(b.facts.some((x) => x.id === 'ev:market.price_stream')).toBe(true); // still recorded as an observation
    });
  }

  it('never replaces a REST primary price that is MISSING because every recent trade was flagged anomalous', async () => {
    const f = fakeEnv(liquid());
    const b = await collectMandatoryEvidence(f.deps({ fetch: anomalousTrades(f.fetch) }), MINT, DEMO_CONSERVATIVE_V1);
    expect(b.evidence.pricePrimary.status).toBe('MISSING');
    await applyStreamObservation(b, OBS, NOW_MS);
    expect(b.evidence.pricePrimary.status).toBe('MISSING');
    expect(evaluatePolicy(INTENT, b.evidence, DEMO_CONSERVATIVE_V1, NOW_MS).decision).toBe('REVIEW');
  });

  it('refreshes an OK REST price only with a strictly newer observation of the same pool', async () => {
    const f = fakeEnv(liquid());
    const b = await collectMandatoryEvidence(f.deps(), MINT, DEMO_CONSERVATIVE_V1);
    const rest = structuredClone(b.evidence.pricePrimary);
    expect(rest.status).toBe('OK');
    const restAt = Date.parse(rest.observedAt!);
    await applyStreamObservation(b, { ...OBS, pool: POOL_B, observedAtMs: restAt + 5_000 }, NOW_MS); // another pool
    await applyStreamObservation(b, { ...OBS, observedAtMs: restAt }, NOW_MS); // not newer
    expect(b.evidence.pricePrimary).toEqual(rest);
    await applyStreamObservation(b, { ...OBS, price: '1.3', observedAtMs: restAt + 1_000 }, NOW_MS);
    expect(b.evidence.pricePrimary).toMatchObject({ status: 'OK', value: { priceUsd: '1.3', pool: POOL_A } });
  });
});
