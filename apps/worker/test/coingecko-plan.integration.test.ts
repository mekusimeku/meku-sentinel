// Integration tests (CoinGecko plan support, 2026-12-03): the real SentinelCore Durable Object in local workerd (Miniflare)
// against the SYNTHETIC fake providers (test/fake-providers.mjs), whose CoinGecko hosts answer like CoinGecko's documented
// authentication: a Demo key is refused at pro-api.coingecko.com with 401/10011, a paid key at api.coingecko.com with 401/10010,
// a missing or misplaced key header with 401/10002. Fresh Durable Object instances per test; the test key is a placeholder.
// Client addresses are from the benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { Assessment } from '@sentinel/contracts';
import type { RpcResult, SentinelCore } from '../src/core';
import type { SqlBudget } from '../src/budget';
import { CoinGeckoPlan } from '../src/cgplan';
import type { Db } from '../src/db';
import type { Settings } from '../src/env';
import type { Principal } from '../src/service';
import type { StreamDeps } from '../src/stream';
import { FakeSocket } from './matrix/support';

const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const PRO = 'pro-api.coingecko.com';
const DEMO = 'api.coingecko.com';
type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'assess' | 'health' | 'streamStatus' | 'demoMints' | 'startWatch'>;
interface StreamInternals { close(reason: string): void; deps: StreamDeps }
interface Inst { db: Db; cfg: Settings; cgPlan: CoinGeckoPlan; budget: SqlBudget; stream: StreamInternals | null; providerGate(p: 'COINGECKO_WS'): string | null; alarm(): Promise<void> }
const inst = (raw: unknown) => raw as Inst;
/** Records every stream.close() of the instance (the real close still runs). Same isolate: the array is the test's own. */
const spyStreamClose = (stub: DurableObjectStub, into: string[]) => runInDurableObject(stub, (raw) => {
  const st = inst(raw).stream!;
  const real = st.close.bind(st);
  st.close = (reason: string) => { into.push(reason); real(reason); };
});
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
    const closes: string[] = [];
    await spyStreamClose(stub, closes);
    const a = await assess(api, p);
    expect(closes).toEqual([]); // no detection, no close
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
    const closes: string[] = [];
    await spyStreamClose(stub, closes);
    const a1 = await assess(api, p);
    // the detection itself closes the stream at once (not only at the next scheduler pass)
    expect(closes).toEqual(['CoinGecko plan without WebSocket']);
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

describe('WebSocket under auto: waits until CoinGecko REST has accepted the key in this instance', () => {
  // The verifier's case: watches are active, the paid key is replaced by a Demo key (a paid key never stores a detection) and the
  // Durable Object restarts. Before any REST call the effective plan is 'pro' (default); the stream must not open with the Demo
  // key as x-cg-pro-api-key. The counter-case shows a paid key still gets its stream, right after the first REST recheck.
  for (const [keyPlan, ip] of [['demo', '198.18.140.7'], ['pro', '198.18.140.8']] as const) {
    it(`restart with a ${keyPlan === 'demo' ? 'Demo key replacing the paid key' : 'paid key'}: no connection before REST; then ${keyPlan === 'demo' ? 'never (PLAN_NOT_SUPPORTED)' : 'connects with the paid header'}`, async () => {
      const { stub, api } = fresh(`ws-wait-${keyPlan}`);
      const { p } = await principal(api, ip);
      await ok(api.startWatch('live', p, { intent: intent(), durationSec: 600 })); // paid key: OK at pro-api, nothing detected
      await scenario({ scenario: 'healthy', keyPlan });
      const connects: string[][] = [];
      await runInDurableObject(stub, (raw) => {
        const i = inst(raw);
        expect(i.db.getMeta('coingecko_plan_detected')).toBeNull();
        i.cfg.wsEnabled = true;
        // a restart: the new instance builds a new CoinGeckoPlan (SentinelCore.init()), so earlier REST successes do not count
        i.cgPlan = new CoinGeckoPlan(i.db, 'auto', () => Date.now());
        i.stream!.deps.connect = async (_url, headers) => { connects.push(Object.keys(headers).filter((k) => k.startsWith('x-cg-'))); return new FakeSocket() as unknown as WebSocket; };
        i.db.run("UPDATE watches SET next_check_at = ? WHERE lifecycle = 'ACTIVE'", Date.now() + 3_600_000);
      });
      // a scheduler pass with no recheck due: the key has not been accepted by REST in this instance, so no connection
      await runInDurableObject(stub, (raw) => inst(raw).alarm());
      expect(connects).toEqual([]);
      // a pass with a due recheck: REST first (the plan is detected or confirmed), then the stream
      await runInDurableObject(stub, (raw) => { inst(raw).db.run("UPDATE watches SET next_check_at = ? WHERE lifecycle = 'ACTIVE'", Date.now() - 1); return inst(raw).alarm(); });
      const o = await outbound();
      if (keyPlan === 'demo') {
        expect(connects).toEqual([]);
        expect(o.auth).toContain(`${PRO} pro`); // the one 10011 at pro-api, then the Demo root
        expect(o.auth).toContain(`${DEMO} demo`);
        const h = await health(api);
        expect(h.providers.coingeckoRest).toMatchObject({ plan: 'demo', planSource: 'detected' });
        expect(h.providers.coingeckoWs).toMatchObject({ state: 'DISABLED', reason: 'PLAN_NOT_SUPPORTED' });
      } else {
        expect(connects).toEqual([['x-cg-pro-api-key']]);
        expect(new Set(o.auth)).toEqual(new Set([`${PRO} pro`]));
      }
      await runInDurableObject(stub, (raw) => {
        inst(raw).db.run("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'");
        inst(raw).stream!.close('test end');
      });
    });
  }
});

describe('Demo caps are enforced by the Durable Object budget, not only reported (round-3 review)', () => {
  it('after a detection in this instance the shared REST budget grants 30 a minute and 300 a day, as health reports', async () => {
    await scenario({ scenario: 'healthy', keyPlan: 'demo' });
    const { stub, api } = fresh('demo-caps-enforced');
    const { p } = await principal(api, '198.18.140.20');
    await assess(api, p);
    const h = await health(api);
    expect(h.providers.coingeckoRest).toMatchObject({ plan: 'demo', planSource: 'detected' });
    expect(h.budget).toMatchObject({ restMinuteCap: 30, restDailyCap: 300 });
    const r = await runInDurableObject(stub, async (raw) => {
      const i = inst(raw);
      const caps = { minute: i.budget.caps.restMinute, day: i.budget.caps.restDaily };
      const usedMinute = i.budget.usage().restMinuteUsed;
      let minuteGrants = 0;
      let first: string | null = null;
      for (let n = 0; n < 200; n++) {
        const g = await i.budget.reserve('COINGECKO_REST', 1, 'interactive');
        if (!g.ok) { first = g.reason; break; }
        minuteGrants++;
      }
      // the minute window is spent; open new minute windows (as time would) until the day's cap refuses
      let last: string | null = null;
      for (let n = 0; n < 2000; n++) {
        const g = await i.budget.reserve('COINGECKO_REST', 1, 'interactive');
        if (g.ok) continue;
        last = g.reason;
        if (g.reason !== 'MINUTE_CAP') break;
        i.db.run("DELETE FROM counters WHERE key = 'budget:cg_rest:minute'");
      }
      return { caps, usedMinute, minuteGrants, first, last, usedDay: i.budget.usage().restDailyUsed };
    });
    expect(r.caps).toEqual({ minute: 30, day: 300 });
    expect(r.usedMinute).toBeGreaterThan(0); // the assessment's own CoinGecko calls count too
    expect(r.usedMinute + r.minuteGrants).toBe(30);
    expect(r.first).toBe('MINUTE_CAP');
    expect(r.last).toBe('DAILY_CAP');
    expect(r.usedDay).toBe(300);
  });
});

describe('a key refusal reason clears after the next successful CoinGecko call (round-3 review)', () => {
  for (const kind of ['KEY_REJECTED', 'WRONG_KEY_TYPE'] as const) {
    it(`${kind}, then a good key and a closed circuit: reason null after one successful call`, async () => {
      const { stub, api } = fresh(`clear-${kind}`);
      const { p } = await principal(api, kind === 'KEY_REJECTED' ? '198.18.140.21' : '198.18.140.22');
      if (kind === 'KEY_REJECTED') await scenario({ scenario: 'cg401' });
      else {
        // COINGECKO_API_PLAN=pro with a Demo key (10011 at pro-api, no switch)
        await scenario({ scenario: 'healthy', keyPlan: 'demo' });
        await runInDurableObject(stub, (raw) => { const i = inst(raw); i.cfg.coingeckoPlan = 'pro'; i.cgPlan = new CoinGeckoPlan(i.db, 'pro', () => Date.now()); });
      }
      await assess(api, p);
      expect((await health(api)).providers.coingeckoRest).toMatchObject({ state: 'DOWN', reason: kind });
      // the circuit closed (10 minutes later) but no call yet: the refusal is still the latest word on the key
      await runInDurableObject(stub, (raw) => { inst(raw).db.run("UPDATE circuits SET open_until = 0 WHERE provider = 'COINGECKO_REST'"); });
      expect((await health(api)).providers.coingeckoRest.reason).toBe(kind);
      await scenario({ scenario: 'healthy' }); // a good paid key
      await new Promise((r) => setTimeout(r, 5)); // workerd's clock moves across I/O only: the success must be later than the refusal
      const a = await assess(api, p);
      expect(a.providerCalls.some((c) => c.provider === 'COINGECKO_REST' && c.outcome === 'OK')).toBe(true);
      expect((await health(api)).providers.coingeckoRest).toMatchObject({ state: 'OK', reason: null });
    });
  }
});

describe('WebSocket never uses a key that CoinGecko REST refused (round-3 review)', () => {
  const connectSpy = (stub: DurableObjectStub, connects: string[][], sockets: FakeSocket[]) => runInDurableObject(stub, (raw) => {
    const i = inst(raw);
    i.cfg.wsEnabled = true;
    i.stream!.deps.connect = async (_url, headers) => {
      connects.push(Object.keys(headers).filter((k) => k.startsWith('x-cg-')));
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as WebSocket;
    };
  });
  const stopAll = (stub: DurableObjectStub) => runInDurableObject(stub, (raw) => {
    inst(raw).db.run("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'");
    inst(raw).stream!.close('test end');
  });

  it('COINGECKO_API_PLAN=pro with a Demo key: REST WRONG_KEY_TYPE and no stream connection; a paid key then connects', async () => {
    await scenario({ scenario: 'healthy', keyPlan: 'demo' });
    const { stub, api } = fresh('ws-pinned-demo-key');
    const { p } = await principal(api, '198.18.140.23');
    await runInDurableObject(stub, (raw) => { const i = inst(raw); i.cfg.coingeckoPlan = 'pro'; i.cgPlan = new CoinGeckoPlan(i.db, 'pro', () => Date.now()); });
    const connects: string[][] = [];
    await connectSpy(stub, connects, []);
    await ok(api.startWatch('live', p, { intent: intent(), durationSec: 600 })); // its assessment: 401/10011 at pro-api
    await runInDurableObject(stub, (raw) => inst(raw).alarm());
    expect(connects).toEqual([]); // the Demo key is never sent to the stream as x-cg-pro-api-key
    const h = await health(api);
    expect(h.providers.coingeckoRest).toMatchObject({ state: 'DOWN', plan: 'pro', planSource: 'config', reason: 'WRONG_KEY_TYPE' });
    expect(h.providers.coingeckoWs).toMatchObject({ state: 'DISCONNECTED', reason: null });
    expect(new Set((await outbound()).auth)).toEqual(new Set([`${PRO} pro`]));

    // the operator installs a paid key; after the auth circuit, the next recheck succeeds and the stream opens with it
    await scenario({ scenario: 'healthy' });
    await new Promise((r) => setTimeout(r, 5));
    await runInDurableObject(stub, (raw) => {
      const i = inst(raw);
      i.db.run("UPDATE circuits SET open_until = 0 WHERE provider = 'COINGECKO_REST'");
      i.db.run("UPDATE watches SET next_check_at = ? WHERE lifecycle = 'ACTIVE'", Date.now() - 1);
      return i.alarm();
    });
    expect(connects).toEqual([['x-cg-pro-api-key']]);
    expect((await health(api)).providers.coingeckoRest).toMatchObject({ state: 'OK', reason: null });
    await stopAll(stub);
  });

  it('a paid key refused while the stream is open (10002): the socket closes at once and stays closed while refused', async () => {
    const { stub, api } = fresh('ws-refused-open');
    const { p } = await principal(api, '198.18.140.24');
    const connects: string[][] = [];
    const sockets: FakeSocket[] = [];
    await connectSpy(stub, connects, sockets);
    await ok(api.startWatch('live', p, { intent: intent(), durationSec: 600 })); // REST accepts the paid key
    await runInDurableObject(stub, (raw) => inst(raw).alarm());
    expect(connects).toEqual([['x-cg-pro-api-key']]);
    expect(sockets[0]!.closed).toBe(false);

    await scenario({ scenario: 'cg401' }); // e.g. the key was regenerated in the CoinGecko dashboard
    await new Promise((r) => setTimeout(r, 5));
    await assess(api, p); // the refusal itself closes the stream, before any scheduler pass
    expect(sockets[0]!.closed).toBe(true);
    const h = await health(api);
    expect(h.providers.coingeckoRest.reason).toBe('KEY_REJECTED');
    expect(h.providers.coingeckoWs).toMatchObject({ state: 'DISCONNECTED', reason: null });
    // later passes do not reopen it while the refusal is the latest word on the key
    await runInDurableObject(stub, (raw) => inst(raw).alarm());
    expect(connects).toHaveLength(1);
    expect((await health(api)).providers.coingeckoWs.state).toBe('DISCONNECTED');
    await stopAll(stub);
  });
});
