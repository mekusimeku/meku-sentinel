/**
 * LOCAL-ONLY probes (worker SENTINEL2) of the REAL Worker router (apps/worker/src/index.ts) in front of the REAL
 * SentinelCore class, under node with a stand-in for `cloudflare:workers` and node:sqlite (./harness/fake-do.mjs).
 * Tier LOCAL. NOT workerd: no RPC serialisation between Worker and Durable Object, no input/output gates.
 * globalThis.fetch is replaced by a scripted devnet provider for the whole file: no network is used.
 * Run from the repository root: node --experimental-transform-types --no-warnings \
 *        --import ./docs/second-mind-sentinel/local-probes/harness/register.mjs --test <this file>
 */
import { describe, expect, it } from 'vitest';
import { FakeDoStorage, ctxFor } from './harness/fake-do.mjs';
import { buildPayoutRequest, scriptedRpc, type RpcStep, type SeenRpcCall } from '../../../tests/unit/fable_second_mind_support.ts';
import { verifyDevnetTxReceiptForAction } from '@sentinel/client';

const ROOT = process.env.SENTINEL_ROOT || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const worker = (await import(`${ROOT}/apps/worker/src/index.ts`)).default;
const { SentinelCore } = await import(`${ROOT}/apps/worker/src/core.ts`);
const note = (o: unknown) => console.log(JSON.stringify(o));

const ORIGIN = 'https://meku-sentinel-devnet-staging.mekusi-team.workers.dev';
const RPC_HOST = 'rpc-gateway.devnet-provider.example';
const ADMIN = 'admin-token-not-real-000000000000';
const SYNC = ['sntsync', 'testSyncTokenNotReal00000000000000000000002'].join('_');
const RPC_KEY = 'rpc-key-not-real-00112233445566';
const SECRETS = [ADMIN, SYNC, RPC_KEY];

interface Rig { env: Record<string, unknown>; seen: SeenRpcCall[]; plan: Partial<Record<string, RpcStep[]>>; onRpc: ((method: string) => Promise<void>) | null; cores: Record<string, any> }
function rig(over: Record<string, unknown> = {}): Rig {
  const storages: Record<string, FakeDoStorage> = {};
  const r: Rig = { env: {}, seen: [], plan: {}, onRpc: null, cores: {} };
  r.env = {
    SENTINEL_PUBLIC_ORIGIN: ORIGIN, SENTINEL_AUDIENCE: 'sentinel-devnet-staging-v1', SENTINEL_LIVE_ENABLED: 'false', SENTINEL_ACCESS_ENDS_AT: 'none',
    COINGECKO_WS_ENABLED: 'false', SOLANA_DEVNET_RPC_URL: `https://${RPC_HOST}`, SENTINEL_DEVNET_TX_POLICY_REVISION: 'sentinel-devnet-tx-v1',
    SENTINEL_DEVNET_STOP_EPOCH: '1', SENTINEL_ADMIN_TOKEN: ADMIN, SENTINEL_DEVNET_STOP_SYNC_TOKEN: SYNC, SOLANA_DEVNET_RPC_API_KEY: RPC_KEY,
    ...over,
    SENTINEL_CORE: {
      idFromName: (n: string) => n,
      get: (id: string) => {
        if (!r.cores[id]) {
          storages[id] = new FakeDoStorage();
          r.cores[id] = new SentinelCore(ctxFor(storages[id]), r.env);
        }
        return r.cores[id];
      },
    },
  };
  const provider = scriptedRpc(r.seen, r.plan);
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    if (new URL(url).host !== RPC_HOST) throw new Error(`probe: unexpected outbound request to ${new URL(url).host}`);
    const method = JSON.parse(String(init?.body ?? '{}')).method;
    if (r.onRpc) await r.onRpc(method);
    return provider(input, init);
  }) as typeof fetch;
  return r;
}
const ctx = { waitUntil() {}, passThroughOnException() {} };
async function call(r: Rig, path: string, init: RequestInit & { ip?: string } = {}): Promise<{ status: number; text: string; json: any; headers: Headers }> {
  const headers = new Headers(init.headers);
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', init.ip ?? '203.0.113.50');
  const resp: Response = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), r.env, ctx);
  const text = await resp.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: resp.status, text, json, headers: resp.headers };
}
const post = (body: unknown, bearer?: string, extra: Record<string, string> = {}): RequestInit => ({
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...extra },
});
async function session(r: Rig, ip = '203.0.113.50'): Promise<string> {
  const s = await call(r, '/api/v1/sessions', { method: 'POST', ip });
  expect(s.status).toBe(201);
  return s.json.sessionToken;
}
async function apiKey(r: Rig): Promise<{ apiKey: string; keyId: string }> {
  const k = await call(r, '/api/v1/admin/keys', post({ label: 'probe-key', scope: 'assess', tier: 'partner' }, ADMIN));
  expect(k.status).toBe(201);
  return { apiKey: k.json.apiKey, keyId: k.json.key.keyId };
}
const fresh = (stopEpoch: number) => buildPayoutRequest({ stopEpoch, expiresAtMs: Date.now() + 120_000 });
const noSecrets = (res: { text: string; headers: Headers }) => {
  const dump: string[] = [res.text];
  res.headers.forEach((v, k) => dump.push(`${k}: ${v}`));
  for (const s of SECRETS) expect(dump.join('\n').includes(s)).toBe(false);
};

describe('route-level boundary on the real router + real SentinelCore (LOCAL stand-in)', () => {
  it('ROUTE-PROBE-01 authentication and origin checks of tx-assessments, guard and stop-epoch', async () => {
    const r = rig();
    const { request } = fresh(1);
    // no credential / garbage credential
    for (const init of [post(request), post(request, 'garbage'), post(request, 'sntl_' + 'A'.repeat(43)), post(request, ADMIN), post(request, SYNC)]) {
      const res = await call(r, '/api/v1/tx-assessments', init);
      expect(res.status).toBe(401);
      expect(res.json.error.code).toBe('UNAUTHORIZED');
      noSecrets(res);
    }
    expect((await call(r, '/api/v1/tx-assessments/guard')).status).toBe(401);
    expect(r.seen).toHaveLength(0);

    const token = await session(r);
    // cross-site origin refused before anything else; own origin accepted
    const evil = await call(r, '/api/v1/tx-assessments', post(request, token, { origin: 'https://evil.example' }));
    expect(evil.status).toBe(403);
    expect(r.seen).toHaveLength(0);
    const evilSync = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2 }, SYNC, { origin: 'https://evil.example' }));
    expect(evilSync.status).toBe(403);
    const own = await call(r, '/api/v1/tx-assessments', post(request, token, { origin: ORIGIN }));
    expect(own.status).toBe(200);
    expect(own.json.receipt.decision).toBe('ALLOW');
    // wrong media type / method
    expect((await call(r, '/api/v1/tx-assessments', { method: 'POST', body: JSON.stringify(request), headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await call(r, '/api/v1/tx-assessments', { method: 'GET', headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
    expect((await call(r, '/api/v1/tx-assessments/stop-epoch', { method: 'GET', headers: { authorization: `Bearer ${SYNC}` } })).status).toBe(405);
    // guard: authenticated read, no quota, no RPC
    const before = r.seen.length;
    const guard = await call(r, '/api/v1/tx-assessments/guard', { headers: { authorization: `Bearer ${token}` } });
    expect(guard.status).toBe(200);
    expect([guard.json.killSwitchActive, guard.json.activeStopEpoch, guard.json.policyRevision]).toEqual([false, 1, 'sentinel-devnet-tx-v1']);
    expect(r.seen.length).toBe(before);
  });

  it('ROUTE-PROBE-02 STOP-epoch sync: least privilege', async () => {
    const r = rig();
    const token = await session(r);
    const key = await apiKey(r);
    // who may NOT call it
    for (const bearer of [undefined, token, key.apiKey, 'garbage', `${SYNC}x`, SYNC.slice(0, -1)]) {
      const res = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2 }, bearer));
      expect(res.status).toBe(401);
      noSecrets(res);
    }
    const viaHeader = await call(r, '/api/v1/tx-assessments/stop-epoch', { method: 'POST', body: JSON.stringify({ stopEpoch: 2 }), headers: { 'content-type': 'application/json', 'x-sentinel-api-key': key.apiKey } });
    expect(viaHeader.status).toBe(401);
    expect((await call(r, '/api/v1/tx-assessments/guard', { headers: { authorization: `Bearer ${token}` } })).json.activeStopEpoch).toBe(1);
    // who may: the sync token, and the admin token (operator fallback)
    const bySync = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2, reason: 'neura-sync' }, SYNC));
    expect([bySync.status, bySync.json.advanced, bySync.json.activeStopEpoch]).toEqual([200, true, 2]);
    const byAdmin = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 3 }, ADMIN));
    expect([byAdmin.status, byAdmin.json.activeStopEpoch]).toEqual([200, 3]);
    // downgrade -> 409, nothing moves
    const down = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2 }, SYNC));
    expect([down.status, down.json.error.code, down.json.activeStopEpoch]).toEqual([409, 'STALE_STOP_EPOCH', 3]);
    // the sync token is NOT an admin credential
    const ks = await call(r, '/api/v1/admin/kill-switch', post({ enabled: true }, SYNC));
    expect(ks.status).toBe(403);
    expect((await call(r, '/api/v1/admin/keys', post({ label: 'x', scope: 'assess', tier: 'partner' }, SYNC))).status).toBe(401);
    expect((await call(r, '/api/v1/admin/keys', { headers: { authorization: `Bearer ${SYNC}` } })).status).toBe(401);
    expect((await call(r, '/api/v1/tx-assessments/guard', { headers: { authorization: `Bearer ${token}` } })).json.killSwitchActive).toBe(false);
    // not configured at all -> 503 (disabled), never open
    const off = rig({ SENTINEL_ADMIN_TOKEN: undefined, SENTINEL_DEVNET_STOP_SYNC_TOKEN: undefined });
    for (const bearer of [undefined, SYNC, ADMIN]) expect((await call(off, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2 }, bearer))).status).toBe(503);
    // malformed secrets configured -> treated as not configured
    const malformed = rig({ SENTINEL_ADMIN_TOKEN: 'short', SENTINEL_DEVNET_STOP_SYNC_TOKEN: 'sntsync_short' });
    for (const bearer of ['short', 'sntsync_short']) expect((await call(malformed, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2 }, bearer))).status).toBe(503);
  });

  it('ROUTE-PROBE-03 error bodies: hostile input and secrets', async () => {
    const r = rig();
    const token = await session(r);
    const hostile = '<script>alert(1)</script>HOSTILE_TOKEN';
    // tx-assessments: generic message
    const a = await call(r, '/api/v1/tx-assessments', post({ cluster: 'mainnet-beta', [hostile]: hostile }, token));
    expect(a.status).toBe(400);
    expect(a.text.includes('HOSTILE_TOKEN')).toBe(false);
    expect(a.text.includes('script')).toBe(false);
    // not JSON at all
    const b = await call(r, '/api/v1/tx-assessments', post(`{"${hostile}`, token));
    expect(b.status).toBe(400);
    expect(b.text.includes('HOSTILE_TOKEN')).toBe(false);
    // stop-epoch: what comes back for an unknown field, a bad stopEpoch and a bad reason
    const c = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2, [hostile]: 1 }, SYNC));
    const d = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: hostile }, SYNC));
    const e = await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2, reason: `${hostile}\u0000` }, SYNC));
    note({ probe: 'ROUTE-PROBE-03', unknownFieldStatus: c.status, unknownFieldEchoesInput: c.text.includes('script'), badEpochEchoes: d.text.includes('script'), badReasonEchoes: e.text.includes('script'), contentType: c.headers.get('content-type'), nosniff: c.headers.get('x-content-type-options') });
    for (const res of [a, b, c, d, e]) {
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      noSecrets(res);
    }
    expect(d.text.includes('script')).toBe(false);
    expect(e.text.includes('script')).toBe(false);
    if (process.env.PROBE_EXPECT !== 'baseline') expect(c.text.includes('script')).toBe(false);
    // oversize body
    expect((await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 2, reason: 'x'.repeat(400) }, SYNC))).status).toBe(413);
    // admin route with a wrong token: no secret, no detail
    const f = await call(r, '/api/v1/admin/kill-switch', post({ enabled: true }, 'wrong-admin-token-not-real-000000'));
    expect(f.status).toBe(403);
    noSecrets(f);
  });

  it('ROUTE-PROBE-04 full flow with the provider key: ALLOW, kill switch, epoch move, and what the switch does not do', async () => {
    const r = rig();
    const key = await apiKey(r);
    const hdr = { 'x-sentinel-api-key': key.apiKey };
    const { request, messageBytes } = fresh(1);
    const res = await call(r, '/api/v1/tx-assessments', post(request, undefined, hdr));
    expect(res.status).toBe(200);
    expect(res.json.receipt.decision).toBe('ALLOW');
    noSecrets(res);
    // the provider key went to the provider host, as a header, on both calls
    expect(r.seen.map((c) => c.method)).toEqual(['getGenesisHash', 'simulateTransaction']);
    for (const c of r.seen) expect(c.headers['x-api-key']).toBe(RPC_KEY);
    const keyset = (await call(r, '/.well-known/sentinel-keys.json')).json;
    noSecrets({ text: JSON.stringify(keyset), headers: new Headers() });
    const verify = (expectedStopEpoch: number) => verifyDevnetTxReceiptForAction({ receipt: res.json.receipt, signatureBase64: res.json.signature, publicKeyJwkOrBytes: keyset, expectedTxMessageBytes: messageBytes, expectedStopEpoch, nowMs: Date.now() });
    expect((await verify(1)).proceed).toBe(true);

    // kill switch on: new assessments are DENY, with zero RPC calls
    const callsBefore = r.seen.length;
    expect((await call(r, '/api/v1/admin/kill-switch', post({ enabled: true }, ADMIN))).status).toBe(200);
    const denied = await call(r, '/api/v1/tx-assessments', post(fresh(1).request, undefined, hdr));
    expect(denied.json.receipt.decision).toBe('DENY');
    expect(denied.json.receipt.reasonCodes).toContain('KILL_SWITCH_ACTIVE');
    expect(r.seen.length).toBe(callsBefore);
    const guard = (await call(r, '/api/v1/tx-assessments/guard', { headers: hdr })).json;
    expect([guard.killSwitchActive, guard.activeStopEpoch]).toEqual([true, 2]);

    // HONEST SEMANTICS: the ALLOW signed before the switch is still a valid signature for a verifier that still expects
    // epoch 1. SENTINEL cannot recall it. A verifier that has learned the new epoch (2) refuses it.
    const stillValidForOldEpoch = (await verify(1)).proceed;
    const refusedForNewEpoch = (await verify(2)).reasonCodes;
    note({ probe: 'ROUTE-PROBE-04', allowSignedBeforeKillSwitch_verifiesWithOldEpoch: stillValidForOldEpoch, withNewEpoch: refusedForNewEpoch });
    expect(stillValidForOldEpoch).toBe(true);
    expect(refusedForNewEpoch).toEqual(['STOP_EPOCH_MISMATCH']);

    // switch off: the epoch stays moved; an old-epoch request is DENY, a new-epoch request is ALLOW again
    await call(r, '/api/v1/admin/kill-switch', post({ enabled: false }, ADMIN));
    const old = await call(r, '/api/v1/tx-assessments', post(fresh(1).request, undefined, hdr));
    expect(old.json.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    const again = await call(r, '/api/v1/tx-assessments', post(fresh(2).request, undefined, hdr));
    expect(again.json.receipt.decision).toBe('ALLOW');
    expect(again.json.receipt.stopEpoch).toBe(2);
  });

  it('ROUTE-PROBE-05 mid-flight: kill switch, epoch sync or key revocation landing during the RPC await never yields an ALLOW', async () => {
    for (const change of ['KILL_SWITCH', 'STOP_EPOCH', 'REVOKE_KEY'] as const) {
      const r = rig();
      const key = await apiKey(r);
      let fired = false;
      r.onRpc = async (method) => {
        if (method !== 'simulateTransaction' || fired) return;
        fired = true;
        const saved = r.onRpc;
        r.onRpc = null;
        if (change === 'KILL_SWITCH') expect((await call(r, '/api/v1/admin/kill-switch', post({ enabled: true }, ADMIN))).status).toBe(200);
        if (change === 'STOP_EPOCH') expect((await call(r, '/api/v1/tx-assessments/stop-epoch', post({ stopEpoch: 5 }, SYNC))).status).toBe(200);
        if (change === 'REVOKE_KEY') expect((await call(r, `/api/v1/admin/keys/${key.keyId}`, { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN}` } })).status).toBe(200);
        r.onRpc = saved;
      };
      const res = await call(r, '/api/v1/tx-assessments', post(fresh(1).request, undefined, { 'x-sentinel-api-key': key.apiKey }));
      note({ probe: 'ROUTE-PROBE-05', change, status: res.status, decision: res.json?.receipt?.decision, reasons: res.json?.receipt?.reasonCodes, error: res.json?.error?.code });
      expect(fired).toBe(true);
      if (change === 'REVOKE_KEY') {
        expect(res.status).toBe(401);
        expect(res.json.receipt).toBe(undefined);
      } else {
        expect(res.status).toBe(200);
        expect(res.json.ok).toBe(false);
        expect(res.json.receipt.decision).toBe('DENY');
        expect(res.json.receipt.reasonCodes).toContain(change === 'KILL_SWITCH' ? 'KILL_SWITCH_ACTIVE' : 'STALE_STOP_EPOCH');
      }
      noSecrets(res);
    }
  });

  it('ROUTE-PROBE-06 RPC failure with the provider key: signed DENY, diagnostic header, no secret anywhere', async () => {
    const r = rig();
    const key = await apiKey(r);
    r.plan.getGenesisHash = [{ status: 429 }, { status: 429, body: `quota for key ${RPC_KEY}` }];
    const res = await call(r, '/api/v1/tx-assessments', post(fresh(1).request, undefined, { 'x-sentinel-api-key': key.apiKey }));
    expect(res.status).toBe(200);
    expect(res.json.receipt.decision).toBe('DENY');
    expect(res.headers.get('x-sentinel-rpc-failure')).toBe(`stage=GENESIS note=RPC_HTTP_429 status=429 host=${RPC_HOST} method=getGenesisHash attempts=2 retry_after=ABSENT key=sent`);
    expect(r.seen).toHaveLength(2);
    noSecrets(res);
  });
});
