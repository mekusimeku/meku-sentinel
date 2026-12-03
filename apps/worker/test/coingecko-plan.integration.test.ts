// Integration tests (CoinGecko plan support, 2026-12-03): the real SentinelCore Durable Object in local workerd (Miniflare)
// against the SYNTHETIC fake providers (test/fake-providers.mjs), whose CoinGecko hosts answer like CoinGecko's documented
// authentication: a Demo key is refused at pro-api.coingecko.com with 401/10011, a paid key at api.coingecko.com with 401/10010,
// a missing or misplaced key header with 401/10002. Fresh Durable Object instances per test; the test key is a placeholder.
// Client addresses are from the benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { Assessment } from '@sentinel/contracts';
import type { RpcResult, SentinelCore } from '../src/core';
import { CoinGeckoPlan } from '../src/cgplan';
import type { Db } from '../src/db';
import type { Settings } from '../src/env';
import type { Principal } from '../src/service';

const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const PRO = 'pro-api.coingecko.com';
const DEMO = 'api.coingecko.com';
type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'assess' | 'health' | 'streamStatus' | 'demoMints'>;
interface Inst { db: Db; cfg: Settings; cgPlan: CoinGeckoPlan; providerGate(p: 'COINGECKO_WS'): string | null }
// The WebSocket's provider gate with the operator switch on (test bindings switch the stream off): null = the stream may run.
const wsGate = (stub: DurableObjectStub) => runInDurableObject(stub, (raw) => { const i = raw as unknown as Inst; i.cfg.wsEnabled = true; return i.providerGate('COINGECKO_WS'); });
interface RestHealth { state: string; plan: string | null; planSource: string | null; reason: string | null }
interface HealthBody { providers: { coingeckoRest: RestHealth; coingeckoWs: { state: string; reason: string | null } }; budget: { restMinuteCap: number; restDailyCap: number } }

const scenario = (s: Record<string, unknown>) => fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify(s) });
const outbound = async () => (await (await fetch('https://fake-control.test/calls')).json()) as { calls: string[]; auth: string[] };
let seq = 0;
function fresh(tag: string): { stub: DurableObjectStub; api: Api } {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`cgplan-${tag}-${Date.now()}-${seq++}`));
  return { stub, api: stub as unknown as Api };
}
async function ok<T>(p: Promise<RpcResult<T>>): Promise<T> {
  const r = await p;
  if (!r.ok) throw new Error(`RPC failed: ${r.error.code} ${r.error.message}`);
  return r.value;
}
async function principal(api: Api, ip: string): Promise<{ p: Principal; limits: Record<string, number> }> {
  const s = await ok(api.sessionCreate('live', ip));
  const p = await ok(api.authenticate('live', s.sessionToken));
  if (!p) throw new Error('fresh session did not authenticate');
  return { p, limits: s.limits };
}
const intent = () => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_cgplan_${Date.now()}_${seq++}` });
const assess = async (api: Api, p: Principal) => (await ok(api.assess('live', p, intent()) as Promise<RpcResult<{ assessment: Assessment }>>)).assessment;
const health = async (api: Api) => (await ok(api.health('live'))) as unknown as HealthBody;
const cgHosts = (calls: string[]) => calls.map((c) => c.split(' ')[1]!.split('/')[0]!).filter((h) => h === PRO || h === DEMO);

beforeEach(async () => { await scenario({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' }); });
afterAll(async () => { await scenario({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' }); });

describe('CoinGecko plan in the Durable Object', () => {
  it('paid key, plan auto: pro-api with x-cg-pro-api-key only; health plan pro (default), reason null, configured caps', async () => {
    const { stub, api } = fresh('paid');
    const { p, limits } = await principal(api, '198.18.140.1');
    const a = await assess(api, p);
    expect(a.providerCalls.filter((c) => c.provider === 'COINGECKO_REST').every((c) => c.route.endsWith(`[${PRO}]`) && c.outcome === 'OK')).toBe(true);
    const o = await outbound();
    expect(new Set(cgHosts(o.calls))).toEqual(new Set([PRO]));
    expect(new Set(o.auth)).toEqual(new Set([`${PRO} pro`]));
    const h = await health(api);
    expect(h.providers.coingeckoRest).toMatchObject({ state: 'OK', plan: 'pro', planSource: 'default', reason: null });
    expect(h.budget).toMatchObject({ restMinuteCap: 60, restDailyCap: 5000 });
    expect(h.providers.coingeckoWs.reason).toBe('WS_DISABLED'); // test bindings switch the stream off; a paid plan is not the reason
    expect(limits.coingeckoDailyCallsPerClient).toBe(1000);
    expect(await wsGate(stub)).toBeNull(); // a paid plan may stream once the operator switch is on
    expect((await health(api)).providers.coingeckoWs.reason).toBeNull();
  });

  it('Demo key, plan auto: one 401 (10011) at pro-api, switch persisted, Demo root only after that; Demo caps and no WebSocket', async () => {
    await scenario({ scenario: 'healthy', keyPlan: 'demo' });
    const { stub, api } = fresh('demo');
    const { p } = await principal(api, '198.18.140.2');
    const a1 = await assess(api, p);
    const cg1 = a1.providerCalls.filter((c) => c.provider === 'COINGECKO_REST');
    expect(cg1[0]).toMatchObject({ route: `GET /onchain/networks/solana/tokens/{mint} [${PRO}]`, httpStatus: 401, outcome: 'HTTP_ERROR' });
    expect(cg1.slice(1).every((c) => c.route.endsWith(`[${DEMO}]`) && c.outcome === 'OK')).toBe(true);
    expect(a1.evidence.facts.filter((f) => f.source === 'CG_REST').every((f) => f.status === 'OK')).toBe(true);
    const o1 = await outbound();
    expect(cgHosts(o1.calls).filter((h) => h === PRO)).toHaveLength(1);
    // header bound to host: never the paid header to the Demo host or the other way round, never both, never in the URL
    expect(new Set(o1.auth)).toEqual(new Set([`${PRO} pro`, `${DEMO} demo`]));

    const h = await health(api);
    expect(h.providers.coingeckoRest).toMatchObject({ state: 'OK', plan: 'demo', planSource: 'detected', reason: null });
    expect(h.budget).toMatchObject({ restMinuteCap: 30, restDailyCap: 300 });
    expect(h.providers.coingeckoWs).toMatchObject({ state: 'DISABLED', reason: 'PLAN_NOT_SUPPORTED' });
    const s = await ok(api.streamStatus('live'));
    expect(s).toMatchObject({ state: 'DISABLED', reason: 'PLAN_NOT_SUPPORTED' });
    // even with the operator switch on, the Demo plan keeps the stream (and its message budget) closed
    expect(await wsGate(stub)).toBe('DISABLED');
    expect((await health(api)).providers.coingeckoWs).toMatchObject({ state: 'DISABLED', reason: 'PLAN_NOT_SUPPORTED' });

    // the next assessment (and the demo catalog) go straight to the Demo root: no 401 first
    await scenario({ scenario: 'healthy', keyPlan: 'demo' });
    const { limits } = await principal(api, '198.18.140.3');
    expect(limits.coingeckoDailyCallsPerClient).toBe(60); // 20 % of the clamped 300/day
    const a2 = await assess(api, p);
    expect(a2.providerCalls.some((c) => c.httpStatus === 401)).toBe(false);
    await ok(api.demoMints('live'));
    const o2 = await outbound();
    expect(new Set(cgHosts(o2.calls))).toEqual(new Set([DEMO]));
    expect(o2.calls.some((c) => c.endsWith('/onchain/networks/solana/trending_pools'))).toBe(true);
    expect(new Set(o2.auth)).toEqual(new Set([`${DEMO} demo`]));
  });

  it('COINGECKO_API_PLAN=pro with a Demo key: no switch; health reason WRONG_KEY_TYPE, plan pro from config, auth circuit open', async () => {
    await scenario({ scenario: 'healthy', keyPlan: 'demo' });
    const { stub, api } = fresh('forced');
    const { p } = await principal(api, '198.18.140.4');
    // as if COINGECKO_API_PLAN=pro: the same class SentinelCore.init() builds from the configured plan
    await runInDurableObject(stub, (raw) => { const i = raw as unknown as Inst; i.cfg.coingeckoPlan = 'pro'; i.cgPlan = new CoinGeckoPlan(i.db, 'pro', () => Date.now()); });
    const a = await assess(api, p);
    expect(a.decision).not.toBe('ALLOW');
    expect(new Set(cgHosts((await outbound()).calls))).toEqual(new Set([PRO]));
    const h = await health(api);
    expect(h.providers.coingeckoRest).toMatchObject({ state: 'DOWN', plan: 'pro', planSource: 'config', reason: 'WRONG_KEY_TYPE' });
  });

  it('a rejected key (10002): health reason KEY_REJECTED and the auth circuit; no plan switch', async () => {
    await scenario({ scenario: 'cg401' });
    const { api } = fresh('rejected');
    const { p } = await principal(api, '198.18.140.5');
    const a = await assess(api, p);
    expect(a.decision).not.toBe('ALLOW');
    expect(JSON.stringify(a.evidence.facts)).toContain(`HTTP 401 (CoinGecko error 10002) from ${PRO}: CoinGecko API key missing or rejected`);
    const h = await health(api);
    expect(h.providers.coingeckoRest).toMatchObject({ state: 'DOWN', plan: 'pro', planSource: 'default', reason: 'KEY_REJECTED' });
    expect(JSON.stringify(h)).not.toContain('synthetic');
  });

  it('no key: plan and planSource null, reason NO_API_KEY, nothing sent to CoinGecko', async () => {
    const { stub, api } = fresh('nokey');
    const { p } = await principal(api, '198.18.140.6');
    await runInDurableObject(stub, (raw) => { (raw as unknown as Inst).cfg.hasCoingeckoKey = false; });
    const a = await assess(api, p);
    expect(a.decision).not.toBe('ALLOW');
    expect(cgHosts((await outbound()).calls)).toEqual([]);
    const h = await health(api);
    expect(h.providers.coingeckoRest).toMatchObject({ state: 'DISABLED', plan: null, planSource: null, reason: 'NO_API_KEY' });
    expect(h.providers.coingeckoWs.reason).toBe('NO_API_KEY');
  });
});
