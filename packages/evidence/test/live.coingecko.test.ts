/**
 * LIVE test (opt-in: SENTINEL_LIVE_TESTS=1 AND a COINGECKO_API_KEY; skipped otherwise, so it is never counted as a unit
 * pass — there is deliberately no always-passing placeholder test in this file).
 * Runs the CoinGecko portion of mandatory collection against the real CoinGecko onchain REST API for
 * JUP and for one long-tail mint chosen at runtime from /onchain/networks/solana/new_pools, with the Solana RPC
 * deliberately pointed at an unreachable host (every RPC field must become ERROR, never OK).
 * A hard in-test budget caps CoinGecko calls. The API key comes only from COINGECKO_API_KEY and is never printed.
 * COINGECKO_API_PLAN (auto | pro | demo; default auto) is honoured exactly as in the Worker: a paid key uses
 * pro-api.coingecko.com, a Demo key api.coingecko.com; under auto the first call detects the key type (at most one extra call).
 * Writes a sanitized summary to test-results/live-coingecko.json (gitignored).
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { evidenceDigest, factDigest, isSolanaAddress, parseProviderDecimal, parseRfc3339, systemClock, type BudgetGate, type ProviderCallRecord } from '@sentinel/contracts';
import { CG_ENDPOINTS, cgRequest, cgSession, collectMandatoryEvidence, parseCgPlanSetting, runOptionalTool, type CgPlan, type EvidenceBundle, type EvidenceDeps } from '@sentinel/evidence';
import { TEST_POLICY } from './fixtures/policy';

const KEY = process.env.COINGECKO_API_KEY ?? '';
/** Both the explicit opt-in and a key are required; without them every test here is reported as skipped. */
const LIVE = process.env.SENTINEL_LIVE_TESTS === '1' && KEY.length > 0;
const PLAN = parseCgPlanSetting(process.env.COINGECKO_API_PLAN);
/** Effective plan, shared by every test in this file (detected once under auto, like the Worker's stored detection). */
let plan: CgPlan = PLAN === 'demo' ? 'demo' : 'pro';
const onPlanDetected = (p: CgPlan): void => { plan = p; };
const UNREACHABLE_RPC = 'https://rpc.unreachable.invalid/';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const MAJORS = new Set(['So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);
const MAX_CG_CALLS = 13; // 12 + at most one plan-detection call under auto

let cgCalls = 0;
const budget: BudgetGate = {
  async reserve(provider) {
    if (provider === 'COINGECKO_REST') {
      if (cgCalls >= MAX_CG_CALLS) return { ok: false, reason: 'DAILY_CAP' };
      cgCalls++;
    }
    return { ok: true };
  },
  report() {},
};

function deps(): EvidenceDeps {
  return {
    fetch: (u, i) => fetch(u, i),
    clock: systemClock,
    budget,
    priority: 'interactive',
    coingecko: { baseUrl: CG_ENDPOINTS[plan].root, apiKey: KEY, plan: PLAN, onPlanDetected },
    solana: { rpcUrl: UNREACHABLE_RPC },
    limits: { timeoutMs: 6000 },
  };
}

function ageSec(iso: string | null, now: number): number | null {
  const t = iso === null ? null : parseRfc3339(iso);
  return t === null ? null : Math.round((now - t) / 1000);
}

function summarize(b: EvidenceBundle, now: number) {
  const e = b.evidence;
  return {
    mint: b.mint,
    symbol: b.context.symbol,
    statuses: Object.fromEntries((['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool', 'pricePrimary', 'priceSecondary', 'return5m'] as const).map((k) => [k, e[k].status])),
    notes: Object.fromEntries((['network', 'pool', 'pricePrimary', 'priceSecondary', 'return5m'] as const).filter((k) => e[k].note).map((k) => [k, e[k].note])),
    selectedPool: e.pool.value ? { address: e.pool.value.address, orientation: e.pool.value.orientation, dex: e.pool.value.dex, reserveUsd: e.pool.value.reserveUsd, candidates: e.pool.value.candidates } : null,
    eligiblePools: b.pools.length,
    pricePrimary: e.pricePrimary.value ? { priceUsd: e.pricePrimary.value.priceUsd, observedAgeSec: ageSec(e.pricePrimary.observedAt, now) } : null,
    priceSecondary: e.priceSecondary.value ? { priceUsd: e.priceSecondary.value.priceUsd, pool: e.priceSecondary.value.pool, observedAgeSec: ageSec(e.priceSecondary.observedAt, now) } : null,
    return5m: e.return5m.value ? { closeNow: e.return5m.value.closeNow, close5m: e.return5m.value.close5m, tNowAgeSec: ageSec(e.return5m.value.tNow, now) } : null,
    calls: b.calls.map((c: ProviderCallRecord) => ({ provider: c.provider, route: c.route, outcome: c.outcome, httpStatus: c.httpStatus, ms: c.ms })),
    facts: b.facts.length,
  };
}

async function checkBundle(b: EvidenceBundle): Promise<void> {
  for (const k of ['network', 'mintAccount', 'supplyCheck', 'topAccounts'] as const) {
    expect(b.evidence[k].status, `${k} with unreachable RPC`).toBe('ERROR');
    expect(b.evidence[k].value).toBeNull();
  }
  for (const f of b.facts) {
    const { digest, ...rest } = f;
    expect(await factDigest(rest)).toBe(digest);
  }
  await expect(evidenceDigest(b.facts)).resolves.toMatch(/^[0-9a-f]{64}$/);
  const json = JSON.stringify(b);
  if (KEY.length >= 8) expect(json).not.toContain(KEY);
  expect(json).not.toMatch(/x-cg-(?:pro|demo)-api-key/);
  const tokenCall = b.calls.find((c) => c.route === `GET /onchain/networks/solana/tokens/{mint} [${CG_ENDPOINTS[plan].host}]`);
  expect(tokenCall?.outcome).toBe('OK');
}

describe.skipIf(!LIVE)('LIVE CoinGecko onchain evidence (opt-in)', () => {
  const out: Record<string, unknown> = { environment: `LIVE CoinGecko REST (COINGECKO_API_PLAN=${PLAN}); Solana RPC deliberately unreachable`, startedAt: new Date().toISOString() };

  it('JUP: market evidence from CoinGecko, RPC fields ERROR', { timeout: 90_000 }, async () => {
    const b = await collectMandatoryEvidence(deps(), JUP, TEST_POLICY);
    await checkBundle(b);
    expect(b.evidence.pool.status).toBe('OK');
    expect(isSolanaAddress(b.evidence.pool.value?.address)).toBe(true);
    expect(parseProviderDecimal(b.evidence.pool.value?.reserveUsd ?? '0').isPositive()).toBe(true);
    out.jup = summarize(b, Date.now());
    const info = await runOptionalTool(deps(), b, 'cg_token_info_crosscheck', {});
    out.jupInfoCrosscheck = { summary: info.summary, findings: info.findings.length, facts: info.facts.map((f) => ({ id: f.id, metric: f.metric, status: f.status, value: f.value })) };
    expect(info.summary.outcome).toBe('OK');
    expect(info.summary.mintAuthority).toBe('NOT_COMPARABLE'); // chain evidence unavailable => no comparison, no finding
    expect(info.findings).toEqual([]);
  });

  it('long-tail mint chosen at runtime from new_pools', { timeout: 90_000 }, async () => {
    // Same plan-aware request path as the Worker (root + key header of the plan in use, budget-gated, no redirects).
    const session = cgSession({ setting: PLAN, start: plan, apiKey: KEY, onPlanDetected });
    const env = { fetch: (u: string, i?: RequestInit) => fetch(u, i), clock: systemClock, budget, priority: 'interactive' as const, allowedHosts: new Set([CG_ENDPOINTS.pro.host, CG_ENDPOINTS.demo.host]), timeoutMs: 6000, maxRetries: 0, sleep: async () => undefined, random: () => 0.5 };
    const res = await cgRequest(env, session, { route: 'GET /onchain/networks/solana/new_pools', path: '/onchain/networks/solana/new_pools', maxBodyBytes: 600 * 1024 }, []);
    expect(res.ok, res.ok ? '' : `${res.host} ${res.httpStatus ?? res.outcome}`).toBe(true);
    if (!res.ok) return;
    const body = res.data as { data: Array<{ attributes: Record<string, unknown>; relationships: Record<string, { data: { id: string } }> }> };
    const rule = 'first new_pools entry (provider order, newest first) whose base token is not wSOL/USDC/USDT, reserve_in_usd >= 1000 and m5 buys+sells >= 1';
    let chosen: { mint: string; pool: string } | null = null;
    for (const p of body.data) {
      const base = String(p.relationships.base_token?.data.id ?? '').replace(/^solana_/, '');
      const reserve = typeof p.attributes.reserve_in_usd === 'string' ? parseProviderDecimal(p.attributes.reserve_in_usd) : null;
      const m5 = (p.attributes.transactions as { m5?: { buys?: number; sells?: number } } | undefined)?.m5;
      const tx = (m5?.buys ?? 0) + (m5?.sells ?? 0);
      if (!isSolanaAddress(base) || MAJORS.has(base) || reserve === null || reserve.lt(parseProviderDecimal('1000')) || tx < 1) continue;
      chosen = { mint: base, pool: String(p.attributes.address) };
      break;
    }
    expect(chosen, 'a long-tail candidate').not.toBeNull();
    if (!chosen) return;
    out.longTailSelection = { rule, mint: chosen.mint, newPool: chosen.pool };
    const b = await collectMandatoryEvidence(deps(), chosen.mint, TEST_POLICY);
    await checkBundle(b);
    out.longTail = summarize(b, Date.now());
  });

  it('writes the sanitized live summary', () => {
    out.coingeckoCallsUsed = cgCalls;
    out.coingeckoPlan = { setting: PLAN, effective: plan };
    out.finishedAt = new Date().toISOString();
    const dir = new URL('../../../test-results/', import.meta.url);
    mkdirSync(dir, { recursive: true });
    writeFileSync(new URL('live-coingecko.json', dir), `${JSON.stringify(out, null, 2)}\n`);
    console.log(JSON.stringify(out, null, 2));
    expect(cgCalls).toBeLessThanOrEqual(MAX_CG_CALLS);
  });
});
