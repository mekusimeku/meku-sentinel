/**
 * LOCAL-ONLY probe (worker SENTINEL2), real router + real SentinelCore under the node stand-in (see route_probes.test.ts).
 * How many quota units does ONE admitted tx assessment consume, and how many assessments does one guest session get?
 */
import { describe, expect, it } from 'vitest';
import { FakeDoStorage, ctxFor } from './harness/fake-do.mjs';
import { buildPayoutRequest, scriptedRpc } from '../../../tests/unit/fable_second_mind_support.ts';
const ROOT = process.env.SENTINEL_ROOT || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const worker = (await import(`${ROOT}/apps/worker/src/index.ts`)).default;
const { SentinelCore } = await import(`${ROOT}/apps/worker/src/core.ts`);
const ORIGIN = 'https://meku-sentinel-devnet-staging.mekusi-team.workers.dev';
const RPC_HOST = 'rpc-gateway.devnet-provider.example';

describe('quota units per assessment', () => {
  it('QUOTA-PROBE-01 one guest session: admitted assessments and RPC calls before the hourly cap', async () => {
    const storages: Record<string, FakeDoStorage> = {};
    const cores: Record<string, any> = {};
    const seen: any[] = [];
    const env: Record<string, unknown> = {
      SENTINEL_PUBLIC_ORIGIN: ORIGIN, SENTINEL_LIVE_ENABLED: 'false', SENTINEL_ACCESS_ENDS_AT: 'none', COINGECKO_WS_ENABLED: 'false',
      SOLANA_DEVNET_RPC_URL: `https://${RPC_HOST}`, SENTINEL_DEVNET_STOP_EPOCH: '1',
    };
    env.SENTINEL_CORE = { idFromName: (n: string) => n, get: (id: string) => (cores[id] ??= new SentinelCore(ctxFor((storages[id] = new FakeDoStorage())), env)) };
    globalThis.fetch = scriptedRpc(seen) as typeof fetch;
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    const call = async (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set('cf-connecting-ip', '203.0.113.77');
      const resp: Response = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, ctx);
      return { status: resp.status, json: await resp.json().catch(() => null) };
    };
    const token = (await call('/api/v1/sessions', { method: 'POST' })).json.sessionToken;
    let allow = 0;
    let firstRefusal: any = null;
    let rpcAtRefusal = 0;
    for (let i = 0; i < 40 && !firstRefusal; i++) {
      const before = seen.length;
      const { request } = buildPayoutRequest({ stopEpoch: 1, expiresAtMs: Date.now() + 120_000 });
      const r = await call('/api/v1/tx-assessments', { method: 'POST', body: JSON.stringify(request), headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
      if (r.status === 200 && r.json.receipt.decision === 'ALLOW') allow++;
      else { firstRefusal = { status: r.status, code: r.json?.error?.code }; rpcAtRefusal = seen.length - before; }
    }
    console.log(JSON.stringify({ probe: 'QUOTA-PROBE-01', allowBeforeCap: allow, firstRefusal, rpcCallsSpentByTheRefusedRequest: rpcAtRefusal }));
    expect(allow).toBe(30);
    expect(firstRefusal).toEqual({ status: 429, code: 'QUOTA_EXCEEDED' });
    expect(rpcAtRefusal).toBe(0);
  });
});
