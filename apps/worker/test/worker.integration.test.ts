// Integration tests: real Worker + SentinelCore Durable Object in local workerd (Miniflare). Providers are SYNTHETIC fakes
// (test/fake-providers.mjs) — these are NOT live results.
import { describe, expect, it, beforeEach } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { verifyForAction } from '@sentinel/client';
import { normalizeIntent, type Assessment, type KeySet } from '@sentinel/contracts';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const SELF = (exports as unknown as { default: Fetcher }).default;
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`${ORIGIN}${path}`, init);
const jsonInit = (method: string, body: unknown, token?: string, extra: Record<string, string> = {}): RequestInit => ({
  method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
});
const scenario = (s: Record<string, unknown>) => fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify(s) });
let n = 0;
const intent = (o: Record<string, unknown> = {}) => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_test_${Date.now()}_${n++}`, ...o });

async function session(): Promise<string> {
  const r = await call('/api/v1/sessions', { method: 'POST' });
  expect(r.status).toBe(201);
  return ((await r.json()) as { sessionToken: string }).sessionToken;
}

beforeEach(async () => {
  await scenario({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' });
  // Durable Object storage persists across tests in this file: reset circuit breakers, budget/rate windows and the kill switch
  // so one test's provider failures (e.g. a 401 opening the CoinGecko circuit for 10 min, as in production) cannot leak.
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
  await runInDurableObject(stub, (_i, state) => {
    for (const t of ['circuits', 'counters']) { try { state.storage.sql.exec(`DELETE FROM ${t}`); } catch { /* table not created yet */ } }
    try { state.storage.sql.exec("DELETE FROM meta WHERE key = 'kill_switch'"); } catch { /* not created yet */ }
  });
});

describe('health, headers, keys', () => {
  it('health reports build sha and policy without secrets', async () => {
    const r = await call('/api/v1/health');
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain('test-key-not-real');
    expect(text).not.toContain('test-admin-token');
    const h = JSON.parse(text);
    expect(h.buildSha).toBe('abc1234');
    expect(h.policy.id).toBe('demo-conservative-v1');
    expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(r.headers.get('x-request-id')).toMatch(/^req_/);
  });
  it('publishes only public keys; live and replay keys are distinct namespaces', async () => {
    const live = (await (await call('/.well-known/sentinel-keys.json')).json()) as KeySet;
    const replay = (await (await call('/replay/.well-known/sentinel-keys.json')).json()) as KeySet;
    expect(live.environment).toBe('live');
    expect(replay.environment).toBe('replay');
    expect(JSON.stringify(live)).not.toMatch(/"d"\s*:/);
    expect(live.keys[0]!.kid.startsWith('live-')).toBe(true);
    expect(replay.keys[0]!.kid.startsWith('replay-')).toBe(true);
    expect(replay.issuer).toBe(`${ORIGIN}/replay`);
  });
});

describe('REST contract', () => {
  it('requires auth, enforces content type, size, schema', async () => {
    expect((await call('/api/v1/assessments', jsonInit('POST', intent()))).status).toBe(401);
    const t = await session();
    expect((await call('/api/v1/assessments', { method: 'POST', body: '{}', headers: { authorization: `Bearer ${t}`, 'content-type': 'text/plain' } })).status).toBe(415);
    expect((await call('/api/v1/assessments', jsonInit('POST', { ...intent(), pad: 'x'.repeat(9000) }, t))).status).toBe(413);
    expect((await call('/api/v1/assessments', jsonInit('POST', { ...intent(), extra: true }, t))).status).toBe(400);
    expect((await call('/api/v1/assessments', jsonInit('POST', intent({ usdNotional: 'NaN' }), t))).status).toBe(400);
    const bad = await call('/api/v1/assessments', { method: 'POST', body: '{not json', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' } });
    expect(bad.status).toBe(400);
    const body = (await bad.json()) as { error: { code: string; requestId: string; retryable: boolean } };
    expect(body.error.code).toBe('INVALID_REQUEST');
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message', 'requestId', 'retryable']);
    expect((await call('/api/v1/assessments', jsonInit('POST', intent(), t, { origin: 'https://evil.example' }))).status).toBe(403);
    expect((await call('/api/v1/health', { method: 'DELETE' })).status).toBe(405);
    expect((await call('/api/v1/nope')).status).toBe(404);
  });

  it('assesses with synthetic providers, signs a receipt the independent client can verify, and is idempotent', async () => {
    const t = await session();
    const i = intent();
    const r = await call('/api/v1/assessments', jsonInit('POST', i, t));
    expect(r.status).toBe(201);
    const a = ((await r.json()) as { assessment: Assessment }).assessment;
    expect(['ALLOW', 'REVIEW', 'BLOCK']).toContain(a.decision);
    expect(a.receipt.payload.environment).toBe('live');
    expect(a.receipt.payload.decision).toBe(a.decision);
    expect(a.evidence.facts.length).toBeGreaterThan(5);
    expect(a.agent.status).not.toBe('OK'); // no AI binding locally => deterministic fallback, never claimed as AI
    expect(JSON.stringify(a)).not.toContain('test-key-not-real');
    // independent consumer, through the public endpoints only
    const fetchVia: typeof fetch = (u, init) => SELF.fetch(String(u), init);
    const v = await verifyForAction(a.receipt, normalizeIntent(i as never), {
      issuer: ORIGIN, audience: 'sentinel-consumer-v1', keysetUrl: `${ORIGIN}/.well-known/sentinel-keys.json`,
      statusUrl: (id) => `${ORIGIN}/api/v1/receipts/${id}/status`, fetch: fetchVia as never, clock: { now: () => Date.now() },
      expectedPolicyHash: a.policy.hash, maxTtlSec: 60,
    });
    if (a.decision === 'ALLOW') expect(v.proceed).toBe(true);
    else { expect(v.proceed).toBe(false); expect(v.refusals).toContain('NOT_ALLOW'); }
    // idempotency
    const again = await call('/api/v1/assessments', jsonInit('POST', i, t));
    expect(again.status).toBe(200);
    expect(again.headers.get('idempotent-replay')).toBe('true');
    expect(((await again.json()) as { assessment: Assessment }).assessment.assessmentId).toBe(a.assessmentId);
    const conflict = await call('/api/v1/assessments', jsonInit('POST', { ...i, usdNotional: '251' }, t));
    expect(conflict.status).toBe(409);
    // owner scoping
    const other = await session();
    expect((await call(`/api/v1/assessments/${a.assessmentId}`, { headers: { authorization: `Bearer ${other}` } })).status).toBe(404);
    expect((await call(`/api/v1/assessments/${a.assessmentId}`, { headers: { authorization: `Bearer ${t}` } })).status).toBe(200);
  });

  it('provider failure yields REVIEW (never ALLOW) and an honest provider call log', async () => {
    await scenario({ scenario: 'cg401' });
    const t = await session();
    const a = ((await (await call('/api/v1/assessments', jsonInit('POST', intent(), t))).json()) as { assessment: Assessment }).assessment;
    expect(a.decision).not.toBe('ALLOW');
    expect(a.providerCalls.some((c) => c.httpStatus === 401)).toBe(true);
  });

  it('a verified BLOCK holds (reserve below minimum)', async () => {
    await scenario({ scenario: 'healthy', reserve1: '40000', reserve2: '10000' });
    const t = await session();
    const a = ((await (await call('/api/v1/assessments', jsonInit('POST', intent(), t))).json()) as { assessment: Assessment }).assessment;
    expect(a.decision).toBe('BLOCK');
    expect(a.reasons.map((r) => r.code)).toContain('RESERVE_BELOW_MINIMUM');
  });
});

describe('watches, revocation, expiry', () => {
  it('starts a watch, rechecks on alarm with a higher revision, stop revokes and is idempotent', async () => {
    const t = await session();
    const r = await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 120 }, t));
    expect(r.status).toBe(201);
    const { watch, assessment } = (await r.json()) as { watch: { watchId: string; revision: number }; assessment: Assessment };
    expect(watch.revision).toBe(1);
    const id = env.SENTINEL_CORE.idFromName('sentinel-live-v1');
    const stub = env.SENTINEL_CORE.get(id);
    await runInDurableObject(stub, (_i, state) => { state.storage.sql.exec('UPDATE watches SET next_check_at = 0 WHERE id = ?', watch.watchId); });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const g = (await (await call(`/api/v1/watches/${watch.watchId}`, { headers: { authorization: `Bearer ${t}` } })).json()) as { watch: { revision: number; currentReceiptId: string }; events: Array<{ type: string; seq: number }> };
    expect(g.watch.revision).toBe(2);
    const seqs = g.events.map((e) => e.seq);
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);
    const first = (await (await call(`/api/v1/receipts/${assessment.receipt.payload.receiptId}/status`)).json()) as { state: string };
    expect(['SUPERSEDED', 'REVOKED']).toContain(first.state);
    // cross-owner cannot stop
    const other = await session();
    expect((await call(`/api/v1/watches/${watch.watchId}`, { method: 'DELETE', headers: { authorization: `Bearer ${other}` } })).status).toBe(404);
    const s1 = await call(`/api/v1/watches/${watch.watchId}`, { method: 'DELETE', headers: { authorization: `Bearer ${t}` } });
    const s2 = await call(`/api/v1/watches/${watch.watchId}`, { method: 'DELETE', headers: { authorization: `Bearer ${t}` } });
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    const st = (await (await call(`/api/v1/receipts/${g.watch.currentReceiptId}/status`)).json()) as { state: string; revokedReason: string };
    expect(st.state).toBe('REVOKED');
  });

  it('receipt expiry is logical (read time), no scheduler tick needed', async () => {
    const t = await session();
    const a = ((await (await call('/api/v1/assessments', jsonInit('POST', intent(), t))).json()) as { assessment: Assessment }).assessment;
    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
    await runInDurableObject(stub, (_i, state) => { state.storage.sql.exec('UPDATE receipts SET expires_at = ? WHERE id = ?', Date.now() - 1, a.receipt.payload.receiptId); });
    const s = (await (await call(`/api/v1/receipts/${a.receipt.payload.receiptId}/status`)).json()) as { state: string };
    expect(s.state).toBe('EXPIRED');
  });

  it('enforces watch quotas and duration bounds', async () => {
    const t = await session();
    expect((await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 3601 }, t))).status).toBe(400);
    expect((await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 120 }, t))).status).toBe(201);
    expect((await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 120 }, t))).status).toBe(201);
    expect((await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 120 }, t))).status).toBe(429);
  });
});

describe('replay / challenge lab isolation', () => {
  it('baseline passes, injected lower reserve revokes the favorable replay receipt, live verifier refuses replay receipts', async () => {
    const t = await session();
    const r = await call('/api/v1/replay/watches', jsonInit('POST', { scenario: 'baseline-pass' }, t));
    expect(r.status).toBe(201);
    const { watch, assessment } = (await r.json()) as { watch: { watchId: string }; assessment: Assessment };
    expect(assessment.environment).toBe('replay');
    expect(assessment.receipt.payload.issuer).toBe(`${ORIGIN}/replay`);
    expect(assessment.decision).toBe('ALLOW');
    const inj = await call(`/api/v1/replay/watches/${watch.watchId}/inject`, jsonInit('POST', { change: 'LOWER_RESERVE' }, t));
    expect(inj.status).toBe(200);
    const j = (await inj.json()) as { assessment: Assessment; previousReceiptStatus: { state: string } };
    expect(j.assessment.decision).toBe('BLOCK');
    expect(j.previousReceiptStatus.state).toBe('REVOKED');
    // live status endpoint does not know replay receipts
    expect((await call(`/api/v1/receipts/${assessment.receipt.payload.receiptId}/status`)).status).toBe(404);
    const fetchVia: typeof fetch = (u, init) => SELF.fetch(String(u), init);
    const v = await verifyForAction(assessment.receipt, assessment.intent, {
      issuer: ORIGIN, audience: 'sentinel-consumer-v1', keysetUrl: `${ORIGIN}/.well-known/sentinel-keys.json`,
      statusUrl: (id) => `${ORIGIN}/api/v1/receipts/${id}/status`, fetch: fetchVia as never, clock: { now: () => Date.now() }, expectedPolicyHash: null, maxTtlSec: 60,
    });
    expect(v.proceed).toBe(false);
    expect(v.refusals).toContain('NOT_LIVE');
  });
});

describe('admin kill switch', () => {
  it('requires the admin secret and forces REVIEW-only behavior', async () => {
    expect((await call('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, 'wrong-token-wrong-token-xx'))).status).toBe(403);
    const ok = await call('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, 'test-admin-token-not-real-000000'));
    expect(ok.status).toBe(200);
    const t = await session();
    expect((await call('/api/v1/assessments', jsonInit('POST', intent(), t))).status).toBe(503);
    expect((await call('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: false }, 'test-admin-token-not-real-000000'))).status).toBe(200);
  });

  // Release review CORRECTNESS-1 / CORRECTNESS-6: the sweep revokes every current live ALLOW, interactive ones included; a
  // watch that stays ACTIVE no longer reports the revoked receipt as its current decision.
  it('turning it on revokes every current ALLOW (interactive and watch) and the watch reports no current decision', async () => {
    const t = await session();
    const a = ((await (await call('/api/v1/assessments', jsonInit('POST', intent(), t))).json()) as { assessment: Assessment }).assessment;
    expect(a.decision).toBe('ALLOW');
    const w = (await (await call('/api/v1/watches', jsonInit('POST', { intent: intent({ usdNotional: '240' }), durationSec: 120 }, t))).json()) as { watch: { watchId: string }; assessment: Assessment };
    expect(w.assessment.decision).toBe('ALLOW');
    const before = (await (await call(`/api/v1/watches/${w.watch.watchId}`, { headers: { authorization: `Bearer ${t}` } })).json()) as { watch: Record<string, unknown>; currentReceipt: unknown };
    expect(before.watch).toMatchObject({ lifecycle: 'ACTIVE', currentDecision: 'ALLOW', currentReceiptState: 'CURRENT' });
    expect(before.currentReceipt).not.toBeNull();
    const ks = await call('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, 'test-admin-token-not-real-000000'));
    expect(ks.status).toBe(200);
    expect(((await ks.json()) as { live: { revoked: number } }).live.revoked).toBeGreaterThanOrEqual(2);
    for (const r of [a.receipt, w.assessment.receipt]) {
      const st = (await (await call(`/api/v1/receipts/${r.payload.receiptId}/status`)).json()) as { state: string; revokedReason: string };
      expect(st).toMatchObject({ state: 'REVOKED', revokedReason: 'KILL_SWITCH' });
    }
    const after = (await (await call(`/api/v1/watches/${w.watch.watchId}`, { headers: { authorization: `Bearer ${t}` } })).json()) as { watch: Record<string, unknown>; currentReceipt: unknown; events: Array<{ type: string; data: Record<string, unknown> }> };
    expect(after.watch).toMatchObject({ lifecycle: 'ACTIVE', currentDecision: null, currentReceiptState: 'REVOKED', currentReceiptId: w.assessment.receipt.payload.receiptId });
    expect(after.currentReceipt).toBeNull();
    expect(after.events.some((e) => e.type === 'RECEIPT_REVOKED' && e.data.reason === 'KILL_SWITCH')).toBe(true);
    expect((await call('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: false }, 'test-admin-token-not-real-000000'))).status).toBe(200);
    await call(`/api/v1/watches/${w.watch.watchId}`, { method: 'DELETE', headers: { authorization: `Bearer ${t}` } });
  });
});

describe('deploy staging relay (content-addressed, manifest-authorized)', () => {
  const hex = async (t: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  it('accepts only listed hashes whose body matches, with the stage token of the deploy', async () => {
    const kv = (env as unknown as { DEPLOY_STAGING: KVNamespace }).DEPLOY_STAGING;
    const body = 'export default {}; // chunk';
    const h = await hex(body);
    const token = 'stage-token-not-real-0123456789abcdef';
    const put = (hash: string, b: string, t: string | null = token) => call(`/__stage/${hash}`, { method: 'PUT', body: b, headers: { 'content-type': 'text/plain', ...(t ? { 'x-stage-token': t } : {}) } });
    // The record is written before the first PUT of this isolate (it caches the record, or its absence, for 30 s; expiry and the
    // cache are covered in tests/unit/staging-relay.test.ts).
    await kv.put('expected', JSON.stringify({ hashes: [h], until: Date.now() + 60_000, token }));
    expect((await put(h, body, null)).status).toBe(404); // no stage token
    expect((await put(h, body, 'stage-token-not-real-wrong-000000000000')).status).toBe(403); // another deploy's token
    expect((await put(h, `${body} tampered`)).status).toBe(400); // body does not hash to the path
    expect((await put('a'.repeat(64), 'x')).status).toBe(404); // not on the list
    expect((await put(h, body)).status).toBe(204);
    expect(await kv.get(`chunk-${h}`)).toBe(body);
    expect(typeof (await kv.getWithMetadata<{ at?: unknown }>(`chunk-${h}`)).metadata?.at).toBe('number'); // when it was written
    expect((await put(h, body)).status).toBe(204); // already stored: accepted, not written again
    const r = await put('b'.repeat(64), 'x', null);
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    expect((await call(`/__stage/${h}`, { method: 'GET' })).status).toBe(405);
  });
});

describe('MCP over the real service (workerd)', () => {
  const rpc = async (t: string, body: unknown) => {
    const r = await call('/mcp', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${t}`, 'mcp-protocol-version': '2025-11-25' } });
    return { status: r.status, json: (await r.json()) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text: string }> }; error?: unknown } };
  };
  it('initialize, tools/list and tools/call sentinel_assess + sentinel_receipt_verify against the real service', async () => {
    const t = await session();
    const init = await rpc(t, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    expect(init.status).toBe(200);
    const list = await rpc(t, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(JSON.stringify(list.json)).toContain('sentinel_assess');
    const i = intent();
    const a = await rpc(t, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sentinel_assess', arguments: { intent: i } } });
    expect(a.json.result?.isError, JSON.stringify(a.json).slice(0, 600)).not.toBe(true);
    const sc = a.json.result!.structuredContent as { assessment?: { receipt: unknown; intent: unknown; decision: string } };
    expect(['ALLOW', 'REVIEW', 'BLOCK']).toContain(sc.assessment!.decision);
    const v = await rpc(t, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sentinel_receipt_verify', arguments: { receipt: sc.assessment!.receipt, intent: i } } });
    expect(v.json.result?.isError, JSON.stringify(v.json).slice(0, 600)).not.toBe(true);
    const vr = v.json.result!.structuredContent as { proceed: boolean; refusals: string[] };
    if (sc.assessment!.decision === 'ALLOW') expect(vr.proceed).toBe(true);
    else expect(vr.refusals).toContain('NOT_ALLOW');
  });

  it('a real ALLOW receipt reaches PROCEED through /mcp, is owner-scoped, and is refused once watch_stop revokes it', async () => {
    // Real path: SentinelCore signs with its Ed25519 live key; the /mcp verifier is @sentinel/client verifyForAction reading the
    // published keyset and live receipt status in-process (apps/worker/src/index.ts). Providers are the synthetic healthy fakes.
    type R = { isError?: boolean; structuredContent: Record<string, any>; content: Array<{ text: string }> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const tool = async (token: string, name: string, args: unknown) => {
      const r = await rpc(token, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: args } });
      expect(r.status, JSON.stringify(r.json).slice(0, 600)).toBe(200);
      return r.json.result as unknown as R;
    };
    const t = await session();
    const i = intent();
    const { requestId: _r, ...expected } = i;
    const st = await tool(t, 'sentinel_watch_start', { intent: i, durationSec: 120 });
    expect(st.isError, JSON.stringify(st).slice(0, 600)).not.toBe(true);
    const receipt = st.structuredContent.assessment.receipt;
    const watchId: string = st.structuredContent.watch.watchId;
    expect(st.structuredContent.assessment.decision, JSON.stringify(st.structuredContent.assessment.reasons)).toBe('ALLOW');
    expect(receipt.payload.kid.startsWith('live-')).toBe(true);
    const ok = await tool(t, 'sentinel_receipt_verify', { receipt, intent: expected });
    expect(ok.structuredContent).toMatchObject({ proceed: true, refusals: [], receiptId: receipt.payload.receiptId, decision: 'ALLOW' });
    expect(ok.content[0]!.text).toMatch(/^Receipt verification: PROCEED/);
    expect(ok.content[0]!.text).toContain('Market data: CoinGecko onchain API; chain data: Solana mainnet RPC');
    // the signature check is real: one changed payload field breaks it
    const forged = await tool(t, 'sentinel_receipt_verify', { receipt: { ...receipt, payload: { ...receipt.payload, revision: receipt.payload.revision + 1 } }, intent: expected });
    expect(forged.structuredContent.proceed).toBe(false);
    expect(forged.structuredContent.refusals).toContain('BAD_SIGNATURE');
    const mismatch = await tool(t, 'sentinel_receipt_verify', { receipt, intent: { ...expected, usdNotional: '249' } });
    expect(mismatch.structuredContent.refusals).toContain('INTENT_MISMATCH');
    // real owner scoping through MCP
    const other = await session();
    for (const name of ['sentinel_watch_status', 'sentinel_watch_stop']) {
      const r = await tool(other, name, { watchId });
      expect(r.isError).toBe(true);
      expect(r.structuredContent.error.code).toBe('NOT_FOUND');
    }
    const ga = await tool(other, 'sentinel_get_assessment', { assessmentId: st.structuredContent.assessment.assessmentId });
    expect(ga.structuredContent.error.code).toBe('NOT_FOUND');
    // stop revokes; the real service keeps naming the receipt (REVOKED) on the stopped watch but reports no decision for it
    const stop = await tool(t, 'sentinel_watch_stop', { watchId });
    expect(stop.structuredContent.watch).toMatchObject({ lifecycle: 'STOPPED', currentDecision: null, currentReceiptState: 'REVOKED', currentReceiptId: receipt.payload.receiptId });
    expect(stop.content[0]!.text).not.toMatch(/Current decision/);
    expect(stop.content[0]!.text).toContain('is NOT current');
    const status = await tool(t, 'sentinel_watch_status', { watchId });
    expect(status.structuredContent.currentReceipt).toBeNull();
    expect(status.content[0]!.text).not.toMatch(/Current decision/);
    const after = await tool(t, 'sentinel_receipt_verify', { receipt, intent: expected });
    expect(after.structuredContent.proceed).toBe(false);
    expect(after.structuredContent.refusals).toContain('STATUS_NOT_CURRENT');
    expect(after.content[0]!.text).toMatch(/^Receipt verification: REFUSE/);
  });
});
