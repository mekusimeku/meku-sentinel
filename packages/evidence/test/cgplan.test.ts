/**
 * FIXTURE tests (synthetic world, fake fetch/clock/budget; no network): CoinGecko plan support (2026-12-03).
 * A simulator in front of the fixture world answers like CoinGecko's documented authentication
 * (https://docs.coingecko.com/docs/errors-and-rate-limits): each root accepts only its own key header, a key of the other plan
 * type gets 401 with error 10011 (Demo key at pro-api) or 10010 (paid key at api), no key gets 10002. Error bodies are
 * synthetic, in the documented {"status":{"error_code":...,"error_message":...}} shape. Keys are placeholders ("not-real").
 */
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '@sentinel/contracts';
import { collectMandatoryEvidence, runOptionalTool, requestJson, type CgAuthFailure, type CgPlan, type EvidenceDeps } from '@sentinel/evidence';
import { TEST_POLICY } from './fixtures/policy';
import { baseWorld, fakeEnv, MINT, type FakeEnv } from './fixtures/world';
import { cgSim, CG_DEMO, CG_PRO, SIM_MESSAGE } from './fixtures/cg-auth';

const KEY = 'cg-test-key-not-real-0001';
const PRO = CG_PRO;
const DEMO = CG_DEMO;
const SECRET_MESSAGE = SIM_MESSAGE;

function deps(f: FakeEnv, fetch: FetchLike, coingecko: Partial<EvidenceDeps['coingecko']> = {}): EvidenceDeps {
  return f.deps({ fetch, coingecko: { baseUrl: `https://${PRO}/api/v3`, apiKey: KEY, ...coingecko } });
}

const cgCalls = (calls: Array<{ provider: string; route: string; httpStatus: number | null; outcome: string }>) => calls.filter((c) => c.provider === 'COINGECKO_REST');

describe('request shape per plan', () => {
  it('paid plan: every CoinGecko request goes to pro-api.coingecko.com with x-cg-pro-api-key only', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'pro');
    const b = await collectMandatoryEvidence(deps(f, sim.fetch, { plan: 'pro' }), MINT, TEST_POLICY);
    expect(b.evidence.pricePrimary.status).toBe('OK');
    expect(sim.seen.length).toBeGreaterThanOrEqual(4);
    for (const s of sim.seen) expect(s).toMatchObject({ host: PRO, headers: ['x-cg-pro-api-key'], status: 200 });
    for (const c of cgCalls(b.calls)) expect(c.route).toMatch(/^GET \/onchain\/networks\/solana\/\S+ \[pro-api\.coingecko\.com\]$/);
  });

  it('Demo plan: every CoinGecko request goes to api.coingecko.com with x-cg-demo-api-key only', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'demo');
    // a fixed Demo plan uses the Demo root even when the base URL names the paid root
    const b = await collectMandatoryEvidence(deps(f, sim.fetch, { plan: 'demo' }), MINT, TEST_POLICY);
    expect(b.evidence.pricePrimary.status).toBe('OK');
    expect(b.evidence.return5m.status).toBe('OK');
    for (const s of sim.seen) expect(s).toMatchObject({ host: DEMO, headers: ['x-cg-demo-api-key'], status: 200 });
    for (const c of cgCalls(b.calls)) expect(c.route).toMatch(/ \[api\.coingecko\.com\]$/);
    // optional tools use the same plan
    const t = await runOptionalTool(deps(f, sim.fetch, { plan: 'demo' }), b, 'ohlcv_context_1h', { pool: b.pools[0]!.address });
    expect(t.calls.every((c) => c.route.endsWith(`[${DEMO}]`) && c.outcome === 'OK')).toBe(true);
  });

  it('auto with the Demo root as base URL starts at the Demo root', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'demo');
    await collectMandatoryEvidence(deps(f, sim.fetch, { baseUrl: `https://${DEMO}/api/v3` }), MINT, TEST_POLICY);
    expect(sim.seen.every((s) => s.host === DEMO && s.status === 200)).toBe(true);
  });

  it('the key never appears in a URL, route, note or fact', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'demo');
    const urls: string[] = [];
    const b = await collectMandatoryEvidence(deps(f, async (u, i) => { urls.push(u); return sim.fetch(u, i); }), MINT, TEST_POLICY);
    expect(urls.some((u) => u.includes(KEY) || /x_cg_/i.test(u))).toBe(false);
    const out = JSON.stringify(b);
    expect(out).not.toContain(KEY);
    expect(out).not.toContain(SECRET_MESSAGE);
  });
});

describe('the key header is bound to its host (requestJson guard)', () => {
  const env = (f: FakeEnv, fetch: FetchLike) => ({
    fetch, clock: f.clock, budget: f.budget, priority: 'interactive' as const, allowedHosts: new Set([PRO, DEMO, 'rpc.example.com']),
    timeoutMs: 100, maxRetries: 0, sleep: async () => undefined, random: () => 0.5,
  });
  const cases: Array<[string, string, Record<string, string>, string]> = [
    ['paid header to the Demo host', `https://${DEMO}/api/v3/ping`, { 'x-cg-pro-api-key': KEY }, 'API key header refused for this host'],
    ['Demo header to the paid host', `https://${PRO}/api/v3/ping`, { 'x-cg-demo-api-key': KEY }, 'API key header refused for this host'],
    ['Demo header to an RPC host', 'https://rpc.example.com/', { 'X-CG-Demo-API-Key': KEY }, 'API key header refused for this host'],
    ['both headers to the paid host', `https://${PRO}/api/v3/ping`, { 'x-cg-pro-api-key': KEY, 'x-cg-demo-api-key': KEY }, 'more than one API key header refused'],
    ['key in the Demo URL', `https://${DEMO}/api/v3/ping?x_cg_demo_api_key=${KEY}`, {}, 'API key in URL refused'],
    ['key in the paid URL', `https://${PRO}/api/v3/ping?a=1&X_CG_PRO_API_KEY=${KEY}`, {}, 'API key in URL refused'],
  ];
  for (const [name, url, headers, detail] of cases) {
    it(`refuses: ${name} (no budget, no network)`, async () => {
      const f = fakeEnv(baseWorld());
      let fetched = 0;
      const calls: never[] = [];
      const r = await requestJson(env(f, async () => { fetched++; return new Response('{}'); }), { provider: 'COINGECKO_REST', route: 'GET /ping', url, method: 'GET', headers, maxBodyBytes: 1000 }, calls);
      expect(r).toMatchObject({ ok: false, outcome: 'CONFIG', detail, attempts: 0 });
      expect(fetched).toBe(0);
      expect(f.budget.reserves).toHaveLength(0);
      expect(calls).toHaveLength(0);
    });
  }
  it('accepts each header on its own host', async () => {
    const f = fakeEnv(baseWorld());
    for (const [url, h] of [[`https://${PRO}/api/v3/ping`, 'x-cg-pro-api-key'], [`https://${DEMO}/api/v3/ping`, 'x-cg-demo-api-key']] as const) {
      const r = await requestJson(env(f, async () => new Response('{"ok":true}')), { provider: 'COINGECKO_REST', route: 'GET /ping', url, method: 'GET', headers: { [h]: KEY }, maxBodyBytes: 1000 }, []);
      expect(r.ok, url).toBe(true);
    }
  });
});

describe('auto plan detection', () => {
  it('Demo key under auto: one 401 (10011) at pro-api, one switch, the same request repeated once at the Demo root, then Demo only', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'demo');
    const detected: CgPlan[] = [];
    const refused: CgAuthFailure[] = [];
    const b = await collectMandatoryEvidence(deps(f, sim.fetch, { plan: 'auto', onPlanDetected: (p) => detected.push(p), onAuthFailure: (x) => refused.push(x) }), MINT, TEST_POLICY);
    expect(b.evidence.pool.status).toBe('OK');
    expect(b.evidence.pricePrimary.status).toBe('OK');
    expect(detected).toEqual(['demo']);
    expect(refused).toEqual([]);
    // exactly one request reached the paid root (the token lookup), and its repeat went to the Demo root
    expect(sim.seen.filter((s) => s.host === PRO)).toEqual([{ host: PRO, path: `/api/v3/onchain/networks/solana/tokens/${MINT}`, headers: ['x-cg-pro-api-key'], status: 401 }]);
    expect(sim.seen[1]).toMatchObject({ host: DEMO, path: `/api/v3/onchain/networks/solana/tokens/${MINT}`, headers: ['x-cg-demo-api-key'], status: 200 });
    expect(sim.seen.slice(1).every((s) => s.host === DEMO && s.status === 200)).toBe(true);
    // call records: the 401 and the repeat, each naming its host; every attempt reserved budget first
    const cg = cgCalls(b.calls);
    expect(cg[0]).toMatchObject({ route: `GET /onchain/networks/solana/tokens/{mint} [${PRO}]`, httpStatus: 401, outcome: 'HTTP_ERROR' });
    expect(cg[1]).toMatchObject({ route: `GET /onchain/networks/solana/tokens/{mint} [${DEMO}]`, httpStatus: 200, outcome: 'OK' });
    expect(f.budget.reserves.filter((r) => r.provider === 'COINGECKO_REST')).toHaveLength(sim.seen.length);
    // the plan-switch 401 is not reported to the budget gate (no auth circuit); everything else is
    expect(f.budget.reports.filter((r) => r.provider === 'COINGECKO_REST' && r.httpStatus === 401)).toEqual([]);
    expect(f.budget.reports.filter((r) => r.provider === 'COINGECKO_REST')).toHaveLength(cg.length - 1);
  });

  it('paid key under auto, starting at the Demo root (stored detection): 10010 switches back to pro-api, once', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'pro');
    const detected: CgPlan[] = [];
    const b = await collectMandatoryEvidence(deps(f, sim.fetch, { baseUrl: `https://${DEMO}/api/v3`, onPlanDetected: (p) => detected.push(p) }), MINT, TEST_POLICY);
    expect(b.evidence.pricePrimary.status).toBe('OK');
    expect(detected).toEqual(['pro']);
    expect(sim.seen.filter((s) => s.host === DEMO)).toEqual([{ host: DEMO, path: `/api/v3/onchain/networks/solana/tokens/${MINT}`, headers: ['x-cg-demo-api-key'], status: 401 }]);
    expect(sim.seen.slice(1).every((s) => s.host === PRO && s.headers.join() === 'x-cg-pro-api-key' && s.status === 200)).toBe(true);
    expect(f.budget.reports.some((r) => r.httpStatus === 401)).toBe(false);
  });

  it('at most one switch per request: contradictory codes end as WRONG_KEY_TYPE after exactly two attempts, no loop', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'demo', { demoAlsoRefuses: true });
    const detected: CgPlan[] = [];
    const refused: CgAuthFailure[] = [];
    const b = await collectMandatoryEvidence(deps(f, sim.fetch, { onPlanDetected: (p) => detected.push(p), onAuthFailure: (x) => refused.push(x) }), MINT, TEST_POLICY);
    const tokenTries = sim.seen.filter((s) => s.path === `/api/v3/onchain/networks/solana/tokens/${MINT}`);
    expect(tokenTries.map((s) => `${s.host} ${s.status}`)).toEqual([`${PRO} 401`, `${DEMO} 401`]);
    expect(detected[0]).toBe('demo');
    expect(refused[0]).toEqual({ reason: 'WRONG_KEY_TYPE', errorCode: 10010, plan: 'demo' });
    // every request (the token-independent info lookup included) made at most two attempts: one switch, never a loop
    const perPath = new Map<string, number>();
    for (const s of sim.seen) perPath.set(s.path, (perPath.get(s.path) ?? 0) + 1);
    for (const [path, n] of perPath) expect(n, path).toBeLessThanOrEqual(2);
    expect(detected.length).toBe(perPath.size);
    expect(b.evidence.pool.status).toBe('ERROR');
    expect(b.evidence.pool.note).toBe(`HTTP 401 (CoinGecko error 10010) from ${DEMO}: CoinGecko API key type does not match the plan in use (COINGECKO_API_PLAN)`);
    // the second refusal is a real auth failure: reported (it opens the auth circuit in the Worker)
    expect(f.budget.reports.filter((r) => r.httpStatus === 401)).toHaveLength(refused.length);
  });

  it('the repeat goes through the budget gate: a refused unit makes it BUDGET_DENIED, with no network call', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'demo');
    let cgUnits = 0; // the second CoinGecko unit (the repeat) is refused
    const budget = { ...f.budget, reserve: async (p: 'COINGECKO_REST' | 'SOLANA_RPC' | 'WORKERS_AI' | 'COINGECKO_WS', u: number, pr: 'interactive' | 'background') => (p === 'COINGECKO_REST' && ++cgUnits >= 2 ? { ok: false as const, reason: 'MINUTE_CAP' as const } : f.budget.reserve(p, u, pr)) };
    const b = await collectMandatoryEvidence({ ...deps(f, sim.fetch), budget }, MINT, TEST_POLICY);
    expect(sim.seen.map((s) => `${s.host} ${s.status}`)).toEqual([`${PRO} 401`]);
    const token = cgCalls(b.calls).filter((c) => c.route.startsWith('GET /onchain/networks/solana/tokens/{mint} '));
    expect(token.map((c) => `${c.route} ${c.outcome}`)).toEqual([`GET /onchain/networks/solana/tokens/{mint} [${PRO}] HTTP_ERROR`, `GET /onchain/networks/solana/tokens/{mint} [${DEMO}] BUDGET_DENIED`]);
    expect(b.evidence.pool.status).toBe('ERROR');
    expect(b.evidence.pool.note).toMatch(/^budget denied/);
  });
});

describe('only HTTP 401 switches plans (design: 401 with error 10011 / 10010)', () => {
  for (const [key, code, host, base] of [['demo', 10011, PRO, `https://${PRO}/api/v3`], ['pro', 10010, DEMO, `https://${DEMO}/api/v3`]] as const) {
    it(`a 403 carrying ${code} at ${host} under auto is a key refusal: no switch, no repeat, reported (auth circuit)`, async () => {
      const f = fakeEnv(baseWorld());
      const sim = cgSim(f, key, { wrongKeyStatus: 403 });
      const detected: CgPlan[] = [];
      const refused: CgAuthFailure[] = [];
      const b = await collectMandatoryEvidence(deps(f, sim.fetch, { baseUrl: base, onPlanDetected: (p) => detected.push(p), onAuthFailure: (x) => refused.push(x) }), MINT, TEST_POLICY);
      expect(detected).toEqual([]);
      expect(sim.seen.every((s) => s.host === host && s.status === 403)).toBe(true);
      expect(sim.seen.filter((s) => s.path.endsWith(`/tokens/${MINT}`))).toHaveLength(1);
      expect(refused[0]).toEqual({ reason: 'WRONG_KEY_TYPE', errorCode: code, plan: key === 'demo' ? 'pro' : 'demo' });
      expect(b.evidence.pool.note).toBe(`HTTP 403 (CoinGecko error ${code}) from ${host}: CoinGecko API key type does not match the plan in use (COINGECKO_API_PLAN)`);
      expect(b.evidence.pricePrimary.status).not.toBe('OK');
      // every 403 is reported to the budget gate (in the Worker: the 10-minute auth circuit), unlike the 401 plan switch
      const reported = f.budget.reports.filter((r) => r.provider === 'COINGECKO_REST' && r.httpStatus === 403).length;
      expect(reported).toBe(sim.seen.length);
      expect(reported).toBe(refused.length);
    });
  }
});

describe('a fixed plan never switches', () => {
  for (const [plan, key, code, host] of [['pro', 'demo', 10011, PRO], ['demo', 'pro', 10010, DEMO]] as const) {
    it(`COINGECKO_API_PLAN=${plan} with a ${key} key: WRONG_KEY_TYPE (error ${code}), one attempt, reported`, async () => {
      const f = fakeEnv(baseWorld());
      const sim = cgSim(f, key);
      const detected: CgPlan[] = [];
      const refused: CgAuthFailure[] = [];
      const b = await collectMandatoryEvidence(deps(f, sim.fetch, { plan, onPlanDetected: (p) => detected.push(p), onAuthFailure: (x) => refused.push(x) }), MINT, TEST_POLICY);
      expect(detected).toEqual([]);
      expect(sim.seen.every((s) => s.host === host)).toBe(true);
      expect(sim.seen.filter((s) => s.path.endsWith(`/tokens/${MINT}`))).toHaveLength(1);
      expect(refused[0]).toEqual({ reason: 'WRONG_KEY_TYPE', errorCode: code, plan });
      expect(b.evidence.pool.note).toBe(`HTTP 401 (CoinGecko error ${code}) from ${host}: CoinGecko API key type does not match the plan in use (COINGECKO_API_PLAN)`);
      expect(b.evidence.pricePrimary.status).not.toBe('OK');
      expect(f.budget.reports.filter((r) => r.provider === 'COINGECKO_REST' && r.httpStatus === 401).length).toBe(refused.length);
    });
  }
});

describe('other refusals', () => {
  it('10002 (missing / invalid key): KEY_REJECTED, reported, no switch, no retry', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'invalid');
    const detected: CgPlan[] = [];
    const refused: CgAuthFailure[] = [];
    const b = await collectMandatoryEvidence(deps(f, sim.fetch, { onPlanDetected: (p) => detected.push(p), onAuthFailure: (x) => refused.push(x) }), MINT, TEST_POLICY);
    expect(detected).toEqual([]);
    expect(sim.seen.filter((s) => s.path.endsWith(`/tokens/${MINT}`)).map((s) => s.host)).toEqual([PRO]);
    expect(refused[0]).toEqual({ reason: 'KEY_REJECTED', errorCode: 10002, plan: 'pro' });
    expect(b.evidence.pool.note).toBe(`HTTP 401 (CoinGecko error 10002) from ${PRO}: CoinGecko API key missing or rejected`);
    expect(f.budget.reports.filter((r) => r.httpStatus === 401).length).toBe(refused.length);
    expect(JSON.stringify(b)).not.toContain(SECRET_MESSAGE);
  });

  it('10005 (endpoint not on the plan): that call fails with a plan-restricted note; not reported (no circuit); the rest works', async () => {
    const f = fakeEnv(baseWorld());
    const sim = cgSim(f, 'demo', { restrictedPath: /\/info$/ });
    const refused: CgAuthFailure[] = [];
    const b = await collectMandatoryEvidence(deps(f, sim.fetch, { plan: 'demo', onAuthFailure: (x) => refused.push(x) }), MINT, TEST_POLICY);
    expect(b.evidence.pricePrimary.status).toBe('OK');
    const info = b.facts.find((x) => x.route === 'GET /onchain/networks/solana/tokens/{mint}/info');
    expect(info?.status).toBe('ERROR');
    expect(JSON.stringify(info?.limitations ?? [])).toContain(`HTTP 403 (CoinGecko error 10005) from ${DEMO}: endpoint not included in this CoinGecko API plan`);
    expect(refused).toEqual([]);
    expect(f.budget.reports.some((r) => r.httpStatus === 403)).toBe(false);
    expect(cgCalls(b.calls).find((c) => c.httpStatus === 403)?.route).toBe(`GET /onchain/networks/solana/tokens/{mint}/info [${DEMO}]`);
  });

  it('an error body is read only for its numeric code, bounded: an oversized or non-JSON body gives no code', async () => {
    // The first body is valid JSON with a switch code, padded past the 4 KiB cap: it must be ignored (no code, no switch).
    const padded = `{"status":{"error_code":10011,"error_message":"${'x'.repeat(5000)}"}}`;
    for (const body of [padded, 'x'.repeat(10_000), '<html>401</html>', '{"status":{"error_code":"10002x"}}', '{"status":{"error_code":-1}}']) {
      const f = fakeEnv(baseWorld());
      const fetch: FetchLike = async (url, init) => (new URL(url).hostname === PRO ? new Response(body, { status: 401 }) : f.fetch(url, init));
      const refused: CgAuthFailure[] = [];
      const b = await collectMandatoryEvidence(deps(f, fetch, { onAuthFailure: (x) => refused.push(x) }), MINT, TEST_POLICY);
      expect(b.evidence.pool.note, body.slice(0, 20)).toBe(`HTTP 401 from ${PRO}: CoinGecko API key missing or rejected`);
      expect(refused[0]).toEqual({ reason: 'KEY_REJECTED', errorCode: null, plan: 'pro' });
    }
  });
});
