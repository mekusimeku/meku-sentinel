/**
 * FIXTURE tests (synthetic world, fake fetch/clock/budget; no network) pinning the independent evidence-review findings:
 *  - HIGH: pool selection by an inflatable reserve (counterpart eligibility, activity rule), explained through facts;
 *  - MEDIUM: sparse minute candles no longer leave the 5-minute return MISSING;
 *  - LOW: getTokenLargestAccounts decimals are cross-checked with the decoded mint;
 *  - LOW: an overall collection deadline bounds the worst case.
 * Decisions are taken through the REAL published policy (DEMO_CONSERVATIVE_V1), so the fixture pools pair the mint with
 * the real USDC mint (an eligible counterpart under that policy).
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedFact } from '@sentinel/contracts';
import { collectMandatoryEvidence, type EvidenceBundle } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { planPools } from '../src/pools';
import type { PoolCandidate } from '../src/types';
import { addr, baseWorld, fakeEnv, MINT, NOW_MS, POOL_A, POOL_B, POOL_C, type FixturePool, type World } from './fixtures/world';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const POLICY = DEMO_CONSERVATIVE_V1;
const FAKE_1 = addr(41);
const FAKE_2 = addr(42);
const NOW_S = NOW_MS / 1000;

function usdcWorld(pools: FixturePool[], over: Partial<World> = {}): World {
  return baseWorld({
    pools,
    prices: { [POOL_A]: '1.2345', [POOL_B]: '1.2346', [POOL_C]: '1.2347' },
    tradeAgeSec: { [POOL_A]: 20, [POOL_B]: 22, [POOL_C]: 24 },
    ...over,
  });
}

function decide(b: EvidenceBundle, nowMs: number) {
  return evaluatePolicy({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: POLICY.id }, b.evidence, POLICY, nowMs);
}

function fact(b: EvidenceBundle, id: string): NormalizedFact {
  const f = b.facts.find((x) => x.id === id);
  if (!f) throw new Error(`missing fact ${id}`);
  return f;
}

const ACTIVE = { buys: 12, sells: 9 };
const DEAD = { buys: 0, sells: 0 };

describe('baseline (fixture): eligible, active USDC pools', () => {
  it('two active USDC pools => every field OK and the published policy ALLOWs (so the negative tests below are meaningful)', async () => {
    const f = fakeEnv(usdcWorld([
      { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: ACTIVE },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: ACTIVE },
    ]));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.pool.value?.address).toBe(POOL_A);
    expect(b.evidence.priceSecondary.value?.pool).toBe(POOL_B);
    expect(decide(b, f.clock.now()).decision).toBe('ALLOW');
    expect(fact(b, 'ev:market.pools_excluded_counterpart').value).toEqual({ type: 'integer', value: 0 });
    expect(fact(b, 'ev:market.pools_excluded_inactive').value).toEqual({ type: 'integer', value: 0 });
    expect(b.evidence.pool.factIds).toEqual(expect.arrayContaining(['ev:market.pools_excluded_counterpart', 'ev:market.pools_excluded_inactive']));
  });
});

describe('HIGH: pool selection by an inflatable provider reserve (fixture)', () => {
  // The reviewer's live USDC sample: GRAM/USDC (intent mint on the QUOTE side, unlisted base counterpart) reported a
  // 9.96 B USD reserve with zero trades in the last hour; MONERO/USDC 8.08 B. A crafted long-tail token paired with fake
  // counterparts in two pools would pass both the reserve/exposure check and the two-pool price cross-check.
  const attack = (withRealPool: boolean): FixturePool[] => [
    { address: POOL_A, base: FAKE_1, quote: MINT, reserve: '9957381942.9412', name: 'GRAM-STYLE / FIX', h1: DEAD },
    { address: POOL_B, base: MINT, quote: FAKE_2, reserve: '8077225140.5157', name: 'FIX / MONERO-STYLE', h1: { buys: 3, sells: 3 } },
    ...(withRealPool ? [{ address: POOL_C, base: MINT, quote: USDC, reserve: '60000', name: 'FIX / USDC', h1: ACTIVE }] : []),
  ];

  it('huge-reserve pools against non-listed counterparts are excluded, recorded in the poolsExcluded fact and never fetched', async () => {
    const f = fakeEnv(usdcWorld(attack(true)));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.pool).toMatchObject({ status: 'OK', value: { address: POOL_C, counterpartMint: USDC, reserveUsd: '60000', candidates: 1 } });
    expect(b.pools.map((p) => p.address)).toEqual([POOL_C]);
    const ex = fact(b, 'ev:market.pools_excluded_counterpart');
    expect(ex).toMatchObject({ status: 'OK', value: { type: 'integer', value: 2 }, source: 'DERIVED' });
    expect(ex.limitations.join('\n')).toContain(`${POOL_A}: counterpart ${FAKE_1}, reported reserve 9957381942.9412 USD (excluded)`);
    expect(ex.limitations.join('\n')).toContain(`${POOL_B}: counterpart ${FAKE_2}`);
    expect(f.log.some((l) => l.endpoint.includes(POOL_A) || l.endpoint.includes(POOL_B))).toBe(false);
    // only one eligible pool remains: no cross-check, so the attack cannot reach ALLOW
    expect(b.evidence.priceSecondary.status).toBe('MISSING');
    const r = decide(b, f.clock.now());
    expect(r.decision).not.toBe('ALLOW');
    expect(r.reasons.map((x) => x.code)).toContain('PRICE_CROSS_CHECK_UNAVAILABLE');
  });

  it('with only fake-counterpart pools, the pool field is MISSING with an explanation and the decision is not ALLOW', async () => {
    const f = fakeEnv(usdcWorld(attack(false)));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.pool.status).toBe('MISSING');
    expect(b.evidence.pool.note).toContain('2 excluded for counterpart');
    expect(fact(b, 'ev:market.pools_excluded_counterpart').value).toEqual({ type: 'integer', value: 2 });
    expect(f.log.filter((l) => l.endpoint.startsWith('cg.')).map((l) => l.endpoint).sort()).toEqual(['cg.info', 'cg.token']);
    expect(decide(b, f.clock.now()).decision).not.toBe('ALLOW');
  });
});

describe('HIGH: activity requirement (fixture)', () => {
  it('a larger pool with zero buys and sells in the last hour is never primary or secondary while active pools exist', async () => {
    const f = fakeEnv(usdcWorld([
      { address: POOL_A, base: MINT, quote: USDC, reserve: '900000', h1: DEAD },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: ACTIVE },
      { address: POOL_C, base: USDC, quote: MINT, reserve: '100000', h1: { buys: 1, sells: 0 } },
    ]));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.pool.value).toMatchObject({ address: POOL_B, candidates: 2 });
    expect(b.evidence.pricePrimary.value?.pool).toBe(POOL_B);
    expect(b.evidence.priceSecondary.value?.pool).toBe(POOL_C);
    expect(b.evidence.return5m.value?.pool).toBe(POOL_B);
    expect(b.pools.map((p) => p.address)).toEqual([POOL_B, POOL_C]);
    const inactive = fact(b, 'ev:market.pools_excluded_inactive');
    expect(inactive).toMatchObject({ status: 'OK', source: 'DERIVED', value: { type: 'integer', value: 1 } });
    expect(inactive.limitations.join('\n')).toContain(`${POOL_A}: reported reserve 900000 USD, 0 buys and 0 sells in the last hour`);
    expect(fact(b, 'ev:market.pool_selected').limitations[0]).toContain('1 inactive in the last hour');
    expect(f.log.some((l) => l.endpoint.includes(POOL_A))).toBe(false);
    expect(decide(b, f.clock.now()).decision).toBe('ALLOW'); // ALLOW rests on the two active pools only
  });

  it('an inactive pool is not used as the cross-check either: one active pool => no secondary => not ALLOW', async () => {
    const f = fakeEnv(usdcWorld([
      { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: ACTIVE },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '400000', h1: DEAD },
    ]));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.pool.value?.address).toBe(POOL_A);
    expect(b.evidence.priceSecondary).toMatchObject({ status: 'MISSING', note: 'no second eligible pool for a cross-check' });
    expect(f.log.some((l) => l.endpoint.includes(POOL_B))).toBe(false);
    expect(decide(b, f.clock.now()).decision).not.toBe('ALLOW');
  });

  it('only inactive pools: the largest is reported for its reserve only; no price or candle is taken from it (never ALLOW)', async () => {
    const f = fakeEnv(usdcWorld([
      { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: DEAD },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '400000', h1: DEAD },
    ]));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.pool).toMatchObject({ status: 'OK', value: { address: POOL_A, reserveUsd: '500000', candidates: 0 } });
    expect(b.evidence.pool.note).toContain('no price is taken from it');
    for (const k of ['pricePrimary', 'priceSecondary', 'return5m'] as const) {
      expect(b.evidence[k], k).toMatchObject({ status: 'MISSING', value: null, note: expect.stringContaining('no buys and no sells in the last hour') });
    }
    expect(b.pools).toEqual([]);
    expect(fact(b, 'ev:market.pools_excluded_inactive').value).toEqual({ type: 'integer', value: 2 });
    expect(f.log.filter((l) => l.endpoint.startsWith('cg.trades') || l.endpoint.startsWith('cg.ohlcv'))).toEqual([]);
    const r = decide(b, f.clock.now());
    expect(r.decision).toBe('REVIEW');
    expect(r.reasons.map((x) => x.code)).toContain('REQUIRED_EVIDENCE_MISSING');
  });

  it('only inactive pools with a small reserve: the reported reserve still drives a BLOCK', async () => {
    const f = fakeEnv(usdcWorld([{ address: POOL_A, base: MINT, quote: USDC, reserve: '1000', h1: DEAD }]));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    const r = decide(b, f.clock.now());
    expect(r.decision).toBe('BLOCK');
    expect(r.reasons.map((x) => x.code)).toContain('RESERVE_BELOW_MINIMUM');
  });

  it('missing activity counters are not treated as inactivity (provider omission is not a zero)', async () => {
    const f = fakeEnv(usdcWorld([
      { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: { buys: null, sells: null } },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: { buys: 0, sells: null } },
    ]));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.pool.value?.address).toBe(POOL_A);
    expect(b.evidence.priceSecondary.value?.pool).toBe(POOL_B);
    expect(fact(b, 'ev:market.pools_excluded_inactive').value).toEqual({ type: 'integer', value: 0 });
  });

  it('exhaustive over activity patterns of three pools: ALLOW only ever rests on two active pools', async () => {
    let allows = 0;
    for (let mask = 0; mask < 8; mask++) {
      const h1 = (i: number) => ((mask >> i) & 1 ? ACTIVE : DEAD);
      const f = fakeEnv(usdcWorld([
        { address: POOL_A, base: MINT, quote: USDC, reserve: '900000', h1: h1(0) },
        { address: POOL_B, base: MINT, quote: USDC, reserve: '600000', h1: h1(1) },
        { address: POOL_C, base: MINT, quote: USDC, reserve: '300000', h1: h1(2) },
      ]));
      const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
      const active = new Set([POOL_A, POOL_B, POOL_C].filter((_, i) => (mask >> i) & 1));
      for (const l of f.log) if (l.endpoint.startsWith('cg.trades.') || l.endpoint.startsWith('cg.ohlcv.')) expect(active.has(l.endpoint.split('.').pop() as string), `mask ${mask}`).toBe(true);
      const r = decide(b, f.clock.now());
      if (r.decision === 'ALLOW') {
        allows++;
        expect(active.has(b.evidence.pricePrimary.value?.pool ?? '')).toBe(true);
        expect(active.has(b.evidence.priceSecondary.value?.pool ?? '')).toBe(true);
      }
      expect(r.decision === 'ALLOW', `mask ${mask}`).toBe(active.size >= 2);
    }
    expect(allows).toBe(4); // masks with >= 2 active pools: 3, 5, 6, 7
  });
});

describe('planPools (unit)', () => {
  const pc = (address: string, counterpartMint: string, reserveUsd: string, h1: { buys: number | null; sells: number | null } | null): PoolCandidate => ({
    address,
    orientation: 'BASE',
    counterpartMint,
    reserveUsd,
    dex: null,
    name: null,
    ...(h1 ? { activity: { buysM5: null, sellsM5: null, buysH1: h1.buys, sellsH1: h1.sells, volumeUsdM5: null, volumeUsdH1: null } } : {}),
  });

  it('a zero-reserve pool against an eligible counterpart is still reported when the only positive pool is excluded', () => {
    const plan = planPools({ pools: [pc(POOL_A, FAKE_1, '9000000', ACTIVE)], zeroReservePools: [pc(POOL_B, FAKE_2, '0', DEAD), pc(POOL_C, USDC, '0', DEAD)] }, [USDC]);
    expect(plan).toMatchObject({ mode: 'ZERO_RESERVE', selected: { address: POOL_C }, secondary: null, usable: [] });
    expect(plan.excludedCounterpart.map((p) => p.address)).toEqual([POOL_A]);
  });

  it('no list configured => any counterpart is eligible; no activity data => not inactive', () => {
    const plan = planPools({ pools: [pc(POOL_A, FAKE_1, '10', null), pc(POOL_B, FAKE_2, '5', null)], zeroReservePools: [] }, undefined);
    expect(plan).toMatchObject({ mode: 'ACTIVE', selected: { address: POOL_A }, secondary: { address: POOL_B }, pricesFromSelected: true });
  });

  it('nothing eligible => NONE', () => {
    expect(planPools({ pools: [], zeroReservePools: [] }, [USDC])).toMatchObject({ mode: 'NONE', selected: null, pricesFromSelected: false });
  });
});

describe('MEDIUM: sparse minute candles (fixture, end to end through the published policy)', () => {
  const pools: FixturePool[] = [
    { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: ACTIVE },
    { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: ACTIVE },
  ];

  it('a pump with trades only at t-12 min and t-0 is measured (carried forward to tNow-300) and the policy flags it', async () => {
    const f = fakeEnv(usdcWorld(pools, { candles: [[NOW_S - 60, '2.0'], [NOW_S - 60 - 720, '1.0']] }));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.return5m).toMatchObject({
      status: 'OK',
      value: { closeNow: '2', close5m: '1', tNow: new Date(NOW_MS - 60_000).toISOString(), t5m: new Date(NOW_MS - 360_000).toISOString(), pool: POOL_A },
    });
    expect(b.evidence.return5m.note).toContain('carried forward');
    const c5 = fact(b, 'ev:market.return_5m.close_5m');
    expect(c5.observedAt).toBe(new Date(NOW_MS - 780_000).toISOString()); // the candle's own time stays on the fact
    expect(c5.limitations.join(' ')).toContain('carried forward');
    const r = decide(b, f.clock.now());
    expect(r.reasons.map((x) => x.code)).toContain('RETURN_5M_ABOVE_MAXIMUM');
    expect(r.reasons.map((x) => x.code)).not.toContain('RETURN_5M_UNAVAILABLE');
    expect(r.decision).not.toBe('ALLOW');
  });

  it('a pump with trades at t-7 min and t-0 lies inside the published 180 s tolerance and keeps the candle time', async () => {
    const f = fakeEnv(usdcWorld(pools, { candles: [[NOW_S - 60, '2.0'], [NOW_S - 60 - 420, '1.0']] }));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.return5m).toMatchObject({ status: 'OK', value: { close5m: '1', t5m: new Date(NOW_MS - 480_000).toISOString() } });
    expect(b.evidence.return5m.note).toBeUndefined();
    expect(decide(b, f.clock.now()).reasons.map((x) => x.code)).toContain('RETURN_5M_ABOVE_MAXIMUM');
  });

  it('the same t-7 min pump under a 60 s tolerance (previously MISSING) is now carried forward and evaluated', async () => {
    const strict = { ...POLICY, return5mToleranceSec: 60 };
    const f = fakeEnv(usdcWorld(pools, { candles: [[NOW_S - 60, '2.0'], [NOW_S - 60 - 420, '1.0']] }));
    const b = await collectMandatoryEvidence(f.deps(), MINT, strict);
    expect(b.evidence.return5m).toMatchObject({ status: 'OK', value: { close5m: '1', t5m: new Date(NOW_MS - 360_000).toISOString() } });
    const r = evaluatePolicy({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: POLICY.id }, b.evidence, strict, f.clock.now());
    expect(r.reasons.map((x) => x.code)).toContain('RETURN_5M_ABOVE_MAXIMUM');
  });

  it('a calm sparse market yields an evaluated return (metric present, not RETURN_5M_UNAVAILABLE)', async () => {
    const f = fakeEnv(usdcWorld(pools, { candles: [[NOW_S - 60, '1.2345'], [NOW_S - 120, '1.2344'], [NOW_S - 1560, '1.2300'], [NOW_S - 1620, '1.2290']] }));
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(b.evidence.return5m).toMatchObject({ status: 'OK', value: { close5m: '1.23', t5m: new Date(NOW_MS - 360_000).toISOString() } });
    const r = decide(b, f.clock.now());
    expect(r.reasons.map((x) => x.code)).not.toContain('RETURN_5M_UNAVAILABLE');
    expect(r.metrics.find((m) => m.name === 'absReturn5m')?.status).toBe('OK');
    expect(r.decision).toBe('ALLOW');
  });
});

describe('LOW: getTokenLargestAccounts decimals vs the decoded mint (fixture)', () => {
  it('a decimals mismatch makes topAccounts INVALID with no value; the observed amounts stay in INVALID facts', async () => {
    const f = fakeEnv(baseWorld());
    const deps = f.deps({
      fetch: async (url, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as { method: string }) : null;
        const res = await f.fetch(url, init);
        if (body?.method !== 'getTokenLargestAccounts') return res;
        const j = (await res.json()) as { result: { value: Array<{ decimals: number }> } };
        for (const e of j.result.value) e.decimals = 9; // the decoded mint has 6 decimals
        return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const b = await collectMandatoryEvidence(deps, MINT, DEMO_CONSERVATIVE_V1);
    expect(b.evidence.mintAccount.value?.decimals).toBe(6);
    expect(b.evidence.topAccounts).toMatchObject({ status: 'INVALID', value: null, note: 'getTokenLargestAccounts decimals differ from the decoded mint account (identity mismatch)' });
    const top = b.facts.filter((x) => x.id === 'ev:chain.top_accounts' || x.id.startsWith('ev:chain.top_account.'));
    expect(top).toHaveLength(21);
    for (const t of top) expect(t.status).toBe('INVALID');
    expect(fact(b, 'ev:chain.top_account.01').value).toEqual({ type: 'u64', value: '20000000000' });
    expect(b.evidence.supplyCheck.status).toBe('OK');
  });

  it('matching decimals stay OK', async () => {
    const b = await collectMandatoryEvidence(fakeEnv(baseWorld()).deps(), MINT, DEMO_CONSERVATIVE_V1);
    expect(b.evidence.topAccounts.status).toBe('OK');
  });
});

describe('LOW: overall collection deadline (fixture)', () => {
  it('calls not started before the deadline become ERROR with a note; no budget, no record, no network', async () => {
    const f = fakeEnv(usdcWorld([
      { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: ACTIVE },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: ACTIVE },
    ]));
    const deps = f.deps({
      limits: { timeoutMs: 40, collectionBudgetMs: 10_000 },
      fetch: async (url, init) => {
        const res = await f.fetch(url, init);
        if (new URL(url).pathname.endsWith(`/tokens/${MINT}`)) f.clock.advance(9_900); // slow token lookup
        return res;
      },
    });
    const b = await collectMandatoryEvidence(deps, MINT, POLICY);
    expect(b.evidence.pool.status).toBe('OK');
    for (const k of ['pricePrimary', 'priceSecondary', 'return5m'] as const) {
      expect(b.evidence[k], k).toMatchObject({ status: 'ERROR', value: null, note: 'not started: evidence collection deadline reached' });
    }
    expect(b.evidence.holderConcentration?.status).toBe('ERROR');
    // RPC started at t0, concurrently with the token lookup, and finished
    expect(b.evidence.network.status).toBe('OK');
    expect(b.evidence.mintAccount.status).toBe('OK');
    expect(f.log.filter((l) => l.endpoint.startsWith('cg.')).map((l) => l.endpoint)).toEqual(['cg.token']);
    expect(b.calls).toHaveLength(f.log.length);
    expect(f.budget.reserves).toHaveLength(f.log.length);
    expect(decide(b, f.clock.now()).decision).not.toBe('ALLOW');
  });

  it('retries are not scheduled past the deadline (bounded worst case), and the field note says so', async () => {
    const f = fakeEnv(baseWorld(), [{ endpoint: 'cg.token', variant: '503', failures: 9 }]);
    const b = await collectMandatoryEvidence(f.deps({ limits: { timeoutMs: 40, collectionBudgetMs: 900 } }), MINT, POLICY);
    // attempt 1 at t0, backoff 250 ms (fake sleep), attempt 2 at t0+250; a 500 ms backoff would end past t0+900-250
    expect(f.log.filter((l) => l.endpoint === 'cg.token')).toHaveLength(2);
    expect(f.sleeps).toEqual([250]);
    expect(b.evidence.pool).toMatchObject({ status: 'ERROR', note: 'HTTP 503; no retry: evidence collection deadline' });
  });

  it('without a budget the behaviour is unchanged (3 attempts)', async () => {
    const f = fakeEnv(baseWorld(), [{ endpoint: 'cg.token', variant: '503', failures: 9 }]);
    const b = await collectMandatoryEvidence(f.deps(), MINT, POLICY);
    expect(f.log.filter((l) => l.endpoint === 'cg.token')).toHaveLength(3);
    expect(b.evidence.pool).toMatchObject({ status: 'ERROR', note: 'HTTP 503' });
  });
});

