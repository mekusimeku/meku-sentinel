/**
 * FIXTURE tests (synthetic world, fake fetch, fixed clock, in-memory SQLite; no network, no live provider): a receipt signed by
 * the worker engine expires when the evidence behind its decision does, not only after the fixed receipt TTL (CORRECTNESS-5,
 * release review TESTS-2). Every other engine fixture uses evidence young enough for the 30 s TTL to bind first.
 */
import { describe, expect, it } from 'vitest';
import { toRfc3339, type FetchLike } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1 } from '@sentinel/policy';
import { runAssessment } from '../../apps/worker/src/engine';
import { fakeEnv } from '../../packages/evidence/test/fixtures/world';
import { engineCtx, INTENT, NOW_MS, POOL_A, POOL_B, POOL_C, shared, usdcWorld } from './worker-harness';

const opts = (requestId: string) => ({ principal: 'p1', requestId, watchId: null, priority: 'background' as const, nextCheckAt: null });
const SEC = 1_000;
const TTL_MS = DEMO_CONSERVATIVE_V1.receiptTtlSec * SEC;
const life = (a: Awaited<ReturnType<typeof runAssessment>>) => Date.parse(a.receipt.payload.expiresAt) - Date.parse(a.receipt.payload.issuedAt);

/** Serves the fixture world, with the CoinGecko holder distribution reported as updated at `holdersUpdatedAtMs`. */
function withHolderTime(fetch: FetchLike, holdersUpdatedAtMs: number): FetchLike {
  return async (url, init) => {
    const r = await fetch(url, init);
    if (!/\/onchain\/networks\/solana\/tokens\/[^/]+\/info$/.test(new URL(url).pathname)) return r;
    const body = (await r.json()) as { data: { attributes: { holders: { last_updated: string } } } };
    body.data.attributes.holders.last_updated = toRfc3339(holdersUpdatedAtMs).replace(/\.\d+Z$/, 'Z');
    return new Response(JSON.stringify(body), { status: r.status, headers: r.headers });
  };
}

describe('receipt expiry through the worker engine is bounded by evidence age (release review TESTS-2)', () => {
  it('control: with 20-24 s old trades the 30 s receipt TTL binds', async () => {
    const f = fakeEnv(usdcWorld());
    const a = await runAssessment(engineCtx(shared(), f.fetch, f.budget), INTENT, opts('x0'));
    expect(a.decision).toBe('ALLOW');
    expect(life(a)).toBe(TTL_MS);
  });

  it('an ALLOW on 45-46 s old trade prices expires when the older price reaches its 60 s maximum age (14 s), not after 30 s', async () => {
    const f = fakeEnv(usdcWorld({ tradeAgeSec: { [POOL_A]: 45, [POOL_B]: 46, [POOL_C]: 47 } }));
    const a = await runAssessment(engineCtx(shared(), f.fetch, f.budget), INTENT, opts('x1'));
    expect(a.decision).toBe('ALLOW');
    expect(DEMO_CONSERVATIVE_V1.marketPriceMaxAgeSec).toBe(60);
    expect(a.receipt.payload.issuedAt).toBe(toRfc3339(NOW_MS));
    expect(a.receipt.payload.expiresAt).toBe(toRfc3339(NOW_MS - 46 * SEC + 60 * SEC));
    expect(life(a)).toBeLessThan(TTL_MS);
  });

  it('an ALLOW whose concentration rests on holder data about to reach its maximum age expires with it (10 s), not after 30 s', async () => {
    const maxAgeMs = (DEMO_CONSERVATIVE_V1.holderConcentrationMaxAgeSec ?? 86_400) * SEC;
    // chain top accounts unavailable, so the CoinGecko holder distribution stands in for them (calibration C2)
    const f = fakeEnv(usdcWorld(), [{ endpoint: 'rpc.getTokenLargestAccounts', variant: '403', failures: 99 }]);
    const a = await runAssessment(engineCtx(shared(), withHolderTime(f.fetch, NOW_MS - maxAgeMs + 10 * SEC), f.budget), INTENT, opts('x2'));
    expect(a.decision).toBe('ALLOW');
    expect(a.reasons.map((r) => r.code)).toContain('CONCENTRATION_FROM_HOLDERS');
    expect(a.receipt.payload.expiresAt).toBe(toRfc3339(NOW_MS + 10 * SEC));
    expect(life(a)).toBe(10 * SEC);
  });
});
