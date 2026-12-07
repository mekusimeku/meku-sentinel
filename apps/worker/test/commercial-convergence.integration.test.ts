// Integration tests (commercial convergence): real Worker + SentinelCore Durable Object in local workerd (Miniflare).
// Covers:
//  - Repair 1: RPC health last_core_failure_at separation, migrated rows, coingeckoWs.idle
//  - Repair 2: GET /llms.txt, GET /.well-known/mcp.json, GET /.well-known/agent-card.json, GET /mcp 405 discovery pointers
//  - Repair 3: fail-closed SENTINEL_ADMIN_TOKEN (503 when unset, 401 when wrong), partner API keys (Bearer & X-Sentinel-API-Key,
//              scoping, revocation sweeping live+replay watches & ALLOW receipts), admin session revocation, and accessEndsAt="none".
// Providers are SYNTHETIC fakes (test/fake-providers.mjs). Secrets in this file are placeholders containing "not-real".
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runInDurableObject } from 'cloudflare:test';
import type { Assessment } from '@sentinel/contracts';
import worker from '../src/index';
import type { Env, Settings } from '../src/env';
import type { Db } from '../src/db';
import type { SqlBudget } from '../src/budget';
import type { EngineContext } from '../src/engine';
import type { Principal } from '../src/service';
import type { RpcResult, SentinelCore } from '../src/core';
import { sessionIdFor } from '../src/sessions';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const ADMIN_TOKEN = 'test-admin-token-not-real-000000';
const SELF = (exports as unknown as { default: Fetcher }).default;
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`${ORIGIN}${path}`, init);
const jsonInit = (method: string, body: unknown, token?: string, extra: Record<string, string> = {}): RequestInit => ({
  method,
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
});
const scenario = (s: Record<string, unknown>) => fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify(s) });
const live = () => env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
const replay = () => env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-replay-v1'));
const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...b: unknown[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...(b as SqlStorageValue[])).toArray() as T[]);

let seq = 0;
const intent = (o: Record<string, unknown> = {}) => ({
  chain: 'solana',
  mint: MINT,
  side: 'ACQUIRE',
  usdNotional: '250',
  policyId: 'demo-conservative-v1',
  requestId: `req_cc_${Date.now()}_${seq++}`,
  ...o,
});
const ip = () => `198.18.210.${1 + (seq++ % 240)}`;

beforeEach(async () => {
  await scenario({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' });
  for (const stub of [live(), replay()]) {
    await runInDurableObject(stub, (_i, state) => {
      for (const t of ['circuits', 'counters', 'provider_health', 'api_keys']) {
        try { state.storage.sql.exec(`DELETE FROM ${t}`); } catch { /* table not created yet */ }
      }
      try { state.storage.sql.exec("DELETE FROM meta WHERE key = 'kill_switch'"); } catch { /* ignore */ }
    });
  }
});

afterEach(async () => {
  for (const stub of [live(), replay()]) {
    await runInDurableObject(stub, async (_i, state) => {
      try { state.storage.sql.exec("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'"); } catch { /* ignore */ }
      try { state.storage.sql.exec('DELETE FROM watch_owners'); } catch { /* ignore */ }
      await state.storage.deleteAlarm();
    });
  }
});

describe('Repair 1: RPC core health & WebSocket idle state (workerd)', () => {
  interface Inst { db: Db; cfg: Settings; budget: SqlBudget; health(e: 'live'): Promise<RpcResult<Record<string, unknown>>> }
  const fresh = (tag: string) => {
    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`cc-health-${tag}-${Date.now()}-${seq++}`));
    return { stub, api: stub as unknown as Pick<SentinelCore, 'health'> };
  };

  it('non-core heavy failure updates last_failure_at without sticking health in degraded; core failure degrades honestly', async () => {
    const { stub, api } = fresh('rpc');
    // Initialize DO via health()
    await api.health('live');
    await runInDurableObject(stub, (raw) => {
      const i = raw as unknown as Inst;
      i.budget.report('COINGECKO_REST', 'OK', 200);
      i.budget.report('SOLANA_RPC', 'OK', 200);
      // Heavy getTokenLargestAccounts timeout (circuit: false, health: false) + fallback 429/403
      i.budget.report('SOLANA_RPC', 'TIMEOUT', null, { circuit: false, health: false });
      i.budget.report('SOLANA_RPC', 'HTTP_ERROR', 429);
      i.budget.report('SOLANA_RPC', 'HTTP_ERROR', 403);
    });
    const okRes = await api.health('live');
    expect(okRes.ok).toBe(true);
    const hOk = okRes.ok ? (okRes.value as { status: string; providers: { solanaRpc: { state: string } } }) : null;
    expect(hOk?.providers.solanaRpc.state).toBe('OK');
    expect(hOk?.status).toBe('ok');

    // Genuine total RPC outage (explicit core health failure) degrades health honestly — even on same-ms tie!
    await runInDurableObject(stub, (raw) => {
      const i = raw as unknown as Inst;
      const t = i.db.first<{ last_core_success_at: number }>("SELECT last_core_success_at FROM provider_health WHERE provider = 'SOLANA_RPC'")!.last_core_success_at;
      // Same-ms tie (last_core_failure_at === last_core_success_at): failure must win (strict `>`)
      i.db.run("UPDATE provider_health SET last_core_failure_at = ? WHERE provider = 'SOLANA_RPC'", t);
    });
    const tieRes = await api.health('live');
    expect(tieRes.ok).toBe(true);
    const hTie = tieRes.ok ? (tieRes.value as { status: string; providers: { solanaRpc: { state: string } } }) : null;
    expect(hTie?.providers.solanaRpc.state).toBe('DEGRADED');
    expect(hTie?.status).toBe('degraded');

    // Concurrent non-core OK ({ health: false }) at a strictly newer timestamp MUST NOT clear core DEGRADED!
    await runInDurableObject(stub, (raw) => {
      const i = raw as unknown as Inst;
      i.db.run("UPDATE provider_health SET last_core_success_at = last_core_success_at - 2000, last_core_failure_at = last_core_failure_at - 1000 WHERE provider = 'SOLANA_RPC'");
      i.budget.report('SOLANA_RPC', 'OK', 200, { health: false });
    });
    const stillDeg = await api.health('live');
    expect(stillDeg.ok).toBe(true);
    const hStill = stillDeg.ok ? (stillDeg.value as { status: string; providers: { solanaRpc: { state: string } } }) : null;
    expect(hStill?.providers.solanaRpc.state).toBe('DEGRADED');
    expect(hStill?.status).toBe('degraded');

    // Genuine core OK at a strictly later timestamp recovers health to OK
    await runInDurableObject(stub, (raw) => {
      const i = raw as unknown as Inst;
      i.budget.report('SOLANA_RPC', 'OK', 200);
    });
    const recRes = await api.health('live');
    expect(recRes.ok).toBe(true);
    const hRec = recRes.ok ? (recRes.value as { status: string; providers: { solanaRpc: { state: string } } }) : null;
    expect(hRec?.providers.solanaRpc.state).toBe('OK');
    expect(hRec?.status).toBe('ok');
  });

  it('coingeckoWs reports idle: true when wsEnabled, DISCONNECTED, reason null, and watches.active === 0', async () => {
    const { stub, api } = fresh('ws-idle');
    await api.health('live');
    // Test bindings disable WS by default -> idle must be false while DISABLED
    const disabled = await api.health('live');
    expect(disabled.ok && (disabled.value.providers as { coingeckoWs: { state: string; idle: boolean } }).coingeckoWs).toMatchObject({ state: 'DISABLED', idle: false });
    // Enable WS with 0 active watches -> state remains DISCONNECTED, reason remains null, idle is true
    await runInDurableObject(stub, (raw) => { (raw as unknown as Inst).cfg.wsEnabled = true; });
    const idle = await api.health('live');
    expect(idle.ok && (idle.value.providers as { coingeckoWs: { state: string; reason: string | null; idle: boolean } }).coingeckoWs).toMatchObject({
      state: 'DISCONNECTED',
      reason: null,
      idle: true,
    });
  });

  it('SENTINEL_ACCESS_ENDS_AT="none" (accessEndsAtMs === null) emits accessEndsAt: null without PROVIDER_ACCESS_ENDED', async () => {
    const { stub, api } = fresh('no-cutoff');
    await api.health('live');
    await runInDurableObject(stub, (raw) => { (raw as unknown as Inst).cfg.accessEndsAtMs = null; });
    const h = await api.health('live');
    expect(h.ok).toBe(true);
    if (h.ok) {
      expect(h.value.accessEndsAt).toBeNull();
      expect((h.value.providers as { coingeckoRest: { reason: string | null } }).coingeckoRest.reason).toBeNull();
    }
  });
});

describe('Repair 2: public machine discovery endpoints & GET /mcp 405 pointers', () => {
  it('GET /llms.txt returns truthful non-financial discovery text with cache and security headers', async () => {
    const r = await call('/llms.txt');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    expect(r.headers.get('x-request-id')).toMatch(/^req_/);
    const body = await r.text();
    expect(body).toContain('MEKU SENTINEL');
    expect(body).toContain(`POST ${ORIGIN}/mcp`);
    expect(body).toContain(`GET ${ORIGIN}/api/v1/health`);
    expect(body).toContain('https://github.com/mekusimeku/meku-sentinel');
    expect(body).toContain('sentinel_assess');
    expect(body).toContain('sentinel_receipt_verify');
    expect(body).toContain('Not investment advice');
    expect(body).not.toContain('test-key-not-real');
    expect(body).not.toContain('test-admin-token');

    const head = await call('/llms.txt', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    const post = await call('/llms.txt', { method: 'POST' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
  });

  it('GET /.well-known/mcp.json advertises streamable-http POST /mcp, all 6 tools, and discovery links', async () => {
    const r = await call('/.well-known/mcp.json');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    const doc = (await r.json()) as {
      name: string;
      endpoint: string;
      transport: string;
      method: string;
      protocolVersions: string[];
      tools: Array<{ name: string }>;
      repository: string;
      discovery: Record<string, string>;
    };
    expect(doc.name).toBe('meku-sentinel');
    expect(doc.endpoint).toBe(`${ORIGIN}/mcp`);
    expect(doc.transport).toBe('streamable-http');
    expect(doc.method).toBe('POST');
    expect(doc.protocolVersions).toEqual(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
    expect(doc.tools.map((t) => t.name)).toEqual([
      'sentinel_assess',
      'sentinel_get_assessment',
      'sentinel_watch_start',
      'sentinel_watch_status',
      'sentinel_watch_stop',
      'sentinel_receipt_verify',
    ]);
    expect(doc.repository).toBe('https://github.com/mekusimeku/meku-sentinel');
    expect(doc.discovery.llmsTxt).toBe(`${ORIGIN}/llms.txt`);
    expect(doc.discovery.agentCard).toBe(`${ORIGIN}/.well-known/agent-card.json`);
  });

  it('GET /.well-known/agent-card.json advertises A2A metadata, skills, interfaces, and non-financial limitations', async () => {
    const r = await call('/.well-known/agent-card.json');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expect(r.headers.get('cache-control')).toBe('public, max-age=300');
    const card = (await r.json()) as {
      name: string;
      url: string;
      version: string;
      documentationUrl: string;
      repositoryUrl: string;
      skills: Array<{ id: string }>;
      interfaces: { rest: Record<string, string>; mcp: Record<string, unknown> };
      limitations: string[];
    };
    expect(card.name).toBe('MEKU SENTINEL');
    expect(card.url).toBe(ORIGIN);
    expect(card.version).toBe('abc1234');
    expect(card.documentationUrl).toBe(`${ORIGIN}/llms.txt`);
    expect(card.repositoryUrl).toBe('https://github.com/mekusimeku/meku-sentinel');
    expect(card.skills.map((s) => s.id)).toEqual(['solana-acquisition-firewall', 'autonomous-watch-revocation', 'receipt-verification']);
    expect(card.interfaces.mcp.endpoint).toBe(`${ORIGIN}/mcp`);
    expect(card.limitations.join(' ')).toContain('Not investment advice');
  });

  it('GET /mcp preserves HTTP 405 + Allow: POST while enriching JSON-RPC error data with discovery links', async () => {
    const r = await call('/mcp', { method: 'GET' });
    expect(r.status).toBe(405);
    expect(r.headers.get('allow')).toBe('POST');
    const body = (await r.json()) as { error: { code: number; data: { discovery: Record<string, string> } } };
    expect(body.error.code).toBe(-32600);
    expect(body.error.data.discovery).toMatchObject({
      mcp: '/.well-known/mcp.json',
      llmsTxt: '/llms.txt',
      agentCard: '/.well-known/agent-card.json',
      sessions: '/api/v1/sessions',
    });
  });
});

describe('Repair 3: fail-closed admin credential lifecycle & partner API keys (workerd)', () => {
  it('all 4 new admin endpoints fail closed with 503 when SENTINEL_ADMIN_TOKEN is unset (without touching SQLite)', async () => {
    const noAdminEnv = { ...(env as unknown as Env), SENTINEL_ADMIN_TOKEN: undefined };
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const reqs = [
      new Request(`${ORIGIN}/api/v1/admin/keys`, jsonInit('POST', { label: 'Blocked' }, ADMIN_TOKEN)),
      new Request(`${ORIGIN}/api/v1/admin/keys`, { method: 'GET', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
      new Request(`${ORIGIN}/api/v1/admin/keys/key_${'0'.repeat(40)}`, { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
      new Request(`${ORIGIN}/api/v1/admin/sessions/ses_${'0'.repeat(40)}/revoke`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }),
    ];
    for (const req of reqs) {
      const r = await worker.fetch(req, noAdminEnv, ctx);
      expect(r.status, `${req.method} ${new URL(req.url).pathname}`).toBe(503);
      const body = (await r.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('PROVIDER_UNAVAILABLE');
      expect(body.error.message).not.toContain('SENTINEL_ADMIN_TOKEN');
    }
    expect(await sql(live(), 'SELECT * FROM api_keys')).toEqual([]);
  });

  it('all 4 new admin endpoints reject missing, wrong, and guest-session tokens with 401', async () => {
    const sessRes = await call('/api/v1/sessions', { method: 'POST', headers: { 'cf-connecting-ip': ip() } });
    const guestToken = ((await sessRes.json()) as { sessionToken: string }).sessionToken;
    for (const badToken of [undefined, 'wrong-admin-token-not-real-000000', guestToken]) {
      const h: Record<string, string> = badToken ? { authorization: `Bearer ${badToken}` } : {};
      expect((await call('/api/v1/admin/keys', { method: 'GET', headers: h })).status).toBe(401);
      expect((await call('/api/v1/admin/keys', jsonInit('POST', { label: 'NoAuth' }, badToken))).status).toBe(401);
      expect((await call(`/api/v1/admin/keys/key_${'0'.repeat(40)}`, { method: 'DELETE', headers: h })).status).toBe(401);
      expect((await call(`/api/v1/admin/sessions/ses_${'0'.repeat(40)}/revoke`, { method: 'POST', headers: h })).status).toBe(401);
    }
    expect(await sql(live(), 'SELECT * FROM api_keys')).toEqual([]);
  });

  it('mints, lists, authenticates (Bearer + X-Sentinel-API-Key + MCP), enforces scope, and revokes partner API keys', async () => {
    // 1. Mint full-scope partner key
    const createRes = await call('/api/v1/admin/keys', jsonInit('POST', { label: 'Founding Partner Alpha', tier: 'founding', scope: 'full', assessmentsPerHour: 150, maxWatches: 3 }, ADMIN_TOKEN));
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('no-store');
    const created = (await createRes.json()) as { apiKey: string; key: { keyId: string; prefix: string; label: string; scope: string; tier: string; active: boolean } };
    expect(created.apiKey).toMatch(/^sntk_[A-Za-z0-9_-]{43}$/);
    expect(created.key).toMatchObject({ label: 'Founding Partner Alpha', scope: 'full', tier: 'founding', active: true });

    // Plaintext secret is NEVER stored in SQLite or returned by GET /api/v1/admin/keys
    const rows = await sql(live(), 'SELECT * FROM api_keys');
    expect(JSON.stringify(rows)).not.toContain(created.apiKey);
    const listRes = await call('/api/v1/admin/keys', { method: 'GET', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain(created.key.keyId);
    expect(listText).not.toContain(created.apiKey);

    // 2. Authenticate via Authorization: Bearer sntk_... on REST assessment + watch
    const assessBearer = await call('/api/v1/assessments', jsonInit('POST', intent(), created.apiKey));
    expect(assessBearer.status).toBe(201);
    const a1 = ((await assessBearer.json()) as { assessment: Assessment }).assessment;
    expect(a1.decision).toBe('ALLOW');

    const watchRes = await call('/api/v1/watches', jsonInit('POST', { intent: intent({ usdNotional: '240' }), durationSec: 120 }, created.apiKey));
    expect(watchRes.status).toBe(201);
    const w1 = (await watchRes.json()) as { watch: { watchId: string }; assessment: Assessment };

    // 3. Authenticate via X-Sentinel-API-Key header on REST + MCP tools/call
    const assessHeader = await call('/api/v1/assessments', {
      method: 'POST',
      body: JSON.stringify(intent({ usdNotional: '230' })),
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': created.apiKey },
    });
    expect(assessHeader.status).toBe(201);
    const mcpRes = await call('/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sentinel_get_assessment', arguments: { assessmentId: a1.assessmentId } } }),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'mcp-protocol-version': '2025-11-25', 'x-sentinel-api-key': created.apiKey },
    });
    expect(mcpRes.status).toBe(200);
    const mcpJson = (await mcpRes.json()) as { result?: { isError?: boolean; structuredContent?: { assessment?: { assessmentId: string } } } };
    expect(mcpJson.result?.isError).not.toBe(true);
    expect(mcpJson.result?.structuredContent?.assessment?.assessmentId).toBe(a1.assessmentId);

    // 4. Assess-only scope can assess but cannot start watches (403 FORBIDDEN)
    const assessOnly = (await (await call('/api/v1/admin/keys', jsonInit('POST', { label: 'Assess Only Key', scope: 'assess' }, ADMIN_TOKEN))).json()) as { apiKey: string; key: { keyId: string } };
    expect((await call('/api/v1/assessments', jsonInit('POST', intent(), assessOnly.apiKey))).status).toBe(201);
    const blockedWatch = await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 120 }, assessOnly.apiKey));
    expect(blockedWatch.status).toBe(403);

    // 5. Revoke partner key -> stops active watch, revokes ALLOW receipts, rejects further calls with 401
    const del1 = await call(`/api/v1/admin/keys/${created.key.keyId}`, { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(del1.status).toBe(200);
    const delBody = (await del1.json()) as { revoked: boolean; keyId: string; watchesStopped: number; receiptsRevoked: number };
    expect(delBody.revoked).toBe(true);
    expect(delBody.keyId).toBe(created.key.keyId);
    expect(delBody.watchesStopped).toBeGreaterThanOrEqual(1);
    expect(delBody.receiptsRevoked).toBeGreaterThanOrEqual(2);

    // Idempotent second DELETE
    const del2 = await call(`/api/v1/admin/keys/${created.key.keyId}`, { method: 'DELETE', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(del2.status).toBe(200);

    // Receipts owned by the revoked key are immediately REVOKED
    for (const rid of [a1.receipt.payload.receiptId, w1.assessment.receipt.payload.receiptId]) {
      const st = (await (await call(`/api/v1/receipts/${rid}/status`)).json()) as { state: string; revokedReason: string };
      expect(st).toMatchObject({ state: 'REVOKED', revokedReason: 'API_KEY_REVOKED' });
    }

    // Revoked key is immediately rejected on REST and MCP (both Bearer and X-Sentinel-API-Key)
    expect((await call('/api/v1/assessments', jsonInit('POST', intent(), created.apiKey))).status).toBe(401);
    expect((await call('/api/v1/assessments', { method: 'POST', body: JSON.stringify(intent()), headers: { 'content-type': 'application/json', 'x-sentinel-api-key': created.apiKey } })).status).toBe(401);
    expect(
      (
        await call('/mcp', {
          method: 'POST',
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sentinel_get_assessment', arguments: { assessmentId: a1.assessmentId } } }),
          headers: { 'content-type': 'application/json', accept: 'application/json', 'x-sentinel-api-key': created.apiKey },
        })
      ).status,
    ).toBe(401);
  });

  it('POST /api/v1/admin/sessions/:sessionId/revoke revokes guest session, sweeps live+replay watches and ALLOW receipts', async () => {
    const sessRes = await call('/api/v1/sessions', { method: 'POST', headers: { 'cf-connecting-ip': ip() } });
    expect(sessRes.status).toBe(201);
    const token = ((await sessRes.json()) as { sessionToken: string }).sessionToken;
    const sid = await sessionIdFor(token);

    const wLive = (await (await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 120 }, token))).json()) as { assessment: Assessment };
    const wReplay = (await (await call('/api/v1/replay/watches', jsonInit('POST', { scenario: 'baseline-pass' }, token))).json()) as { assessment: Assessment };
    expect(wLive.assessment.decision).toBe('ALLOW');
    expect(wReplay.assessment.decision).toBe('ALLOW');

    const rev = await call(`/api/v1/admin/sessions/${sid}/revoke`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(rev.status).toBe(200);
    const revBody = (await rev.json()) as { revoked: boolean; sessionId: string; watchesStopped: number; receiptsRevoked: number; replayWatchesStopped: number };
    expect(revBody).toMatchObject({ revoked: true, sessionId: sid });
    expect(revBody.watchesStopped).toBeGreaterThanOrEqual(1);
    expect(revBody.receiptsRevoked).toBeGreaterThanOrEqual(1);
    expect(revBody.replayWatchesStopped).toBeGreaterThanOrEqual(1);

    // Session token immediately rejected
    expect((await call('/api/v1/assessments', jsonInit('POST', intent(), token))).status).toBe(401);
    // Live & replay receipts are immediately REVOKED
    const stLive = (await (await call(`/api/v1/receipts/${wLive.assessment.receipt.payload.receiptId}/status`)).json()) as { state: string; revokedReason: string };
    expect(stLive).toMatchObject({ state: 'REVOKED', revokedReason: 'SESSION_REVOKED' });
    const stReplay = (await (await call(`/api/v1/replay/receipts/${wReplay.assessment.receipt.payload.receiptId}/status`)).json()) as { state: string; revokedReason: string };
    expect(stReplay).toMatchObject({ state: 'REVOKED', revokedReason: 'SESSION_REVOKED' });

    // Unknown session returns 404
    expect((await call(`/api/v1/admin/sessions/ses_${'f'.repeat(40)}/revoke`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).status).toBe(404);
  });

  it('MEDIUM-1: in-flight assess and startWatch fail with UNAUTHORIZED (401) and persist zero unrevoked CURRENT ALLOW receipts when revoked mid-flight', async () => {
    interface FlightInst {
      db: Db;
      engine(...a: unknown[]): EngineContext;
      assess(environment: 'live', p: Principal, input: unknown): Promise<RpcResult<{ status: 200 | 201; assessment: Assessment }>>;
      startWatch(environment: 'live', p: Principal, body: unknown): Promise<RpcResult<{ watch: { watchId: string }; assessment: Assessment }>>;
      adminRevokeApiKey(environment: 'live', keyId: string): Promise<RpcResult<unknown>>;
      adminRevokeSession(environment: 'live', sessionId: string): Promise<RpcResult<unknown>>;
      authenticate(environment: 'live', token: string | null): Promise<RpcResult<Principal | null>>;
    }
    const hookBeforeSign = async <T>(
      stub: DurableObjectStub,
      beforeSigning: (inst: FlightInst) => Promise<void> | void,
      run: (inst: FlightInst) => Promise<T>,
    ): Promise<T> =>
      runInDurableObject(stub, async (raw) => {
        const inst = raw as unknown as FlightInst;
        const original = inst.engine;
        let fired = false;
        inst.engine = (...a: unknown[]) => {
          const ctx = original.apply(inst, a);
          const keys = new Proxy(ctx.keys, {
            get(t, k) {
              if (k === 'signingKey') {
                return async (now: number) => {
                  if (!fired) {
                    fired = true;
                    await beforeSigning(inst);
                  }
                  return t.signingKey(now);
                };
              }
              const v = Reflect.get(t, k, t) as unknown;
              return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
            },
          });
          return { ...ctx, keys } as EngineContext;
        };
        try {
          const res = await run(inst);
          expect(fired).toBe(true);
          return res;
        } finally {
          inst.engine = original;
        }
      });

    // 1. Partner API key revoked while assess() is in flight -> UNAUTHORIZED + zero receipts persisted
    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`cc-toctou-${Date.now()}-${seq++}`));
    const api = stub as unknown as Pick<SentinelCore, 'adminCreateApiKey' | 'authenticate' | 'sessionCreate'>;
    const mk = await api.adminCreateApiKey('live', { label: 'InFlight Key' });
    expect(mk.ok).toBe(true);
    const key = mk.ok ? mk.value : null;
    const kpRes = await api.authenticate('live', key!.apiKey);
    expect(kpRes.ok && kpRes.value !== null).toBe(true);
    const kp = kpRes.ok ? kpRes.value! : null;

    const assessRes = await hookBeforeSign(
      stub,
      async (inst) => { await inst.adminRevokeApiKey('live', key!.key.keyId); },
      (inst) => inst.assess('live', kp!, intent()),
    );
    expect(assessRes.ok).toBe(false);
    if (!assessRes.ok) expect(assessRes.error.code).toBe('UNAUTHORIZED');
    expect(await sql(stub, "SELECT id FROM receipts WHERE decision = 'ALLOW' AND revoked_at IS NULL")).toEqual([]);

    // 2. Guest session revoked while startWatch() is in flight -> UNAUTHORIZED + watch STOPPED + zero receipts / zero ASSESSMENT_ISSUED
    const sr = await api.sessionCreate('live', ip());
    expect(sr.ok).toBe(true);
    const sessToken = sr.ok ? sr.value.sessionToken : '';
    const spRes = await api.authenticate('live', sessToken);
    const sp = spRes.ok ? spRes.value! : null;
    const sid = await sessionIdFor(sessToken);

    const watchRes = await hookBeforeSign(
      stub,
      async (inst) => { await inst.adminRevokeSession('live', sid); },
      (inst) => inst.startWatch('live', sp!, { intent: intent(), durationSec: 120 }),
    );
    expect(watchRes.ok).toBe(false);
    if (!watchRes.ok) expect(watchRes.error.code).toBe('UNAUTHORIZED');
    expect(await sql(stub, "SELECT id FROM receipts WHERE decision = 'ALLOW' AND revoked_at IS NULL")).toEqual([]);
    const watches = await sql<{ lifecycle: string }>(stub, 'SELECT lifecycle FROM watches WHERE principal = ?', sid);
    expect(watches).toHaveLength(1);
    expect(watches[0]!.lifecycle).toBe('STOPPED');
    const issuedEvents = await sql(stub, "SELECT type FROM events WHERE type = 'ASSESSMENT_ISSUED'");
    expect(issuedEvents).toEqual([]);

    // 3. Watch stopped mid-flight (principal NOT revoked) -> startWatch revokes the committed receipt so zero unrevoked ALLOW persists
    const sr2 = await api.sessionCreate('live', ip());
    const sp2 = (await api.authenticate('live', sr2.ok ? sr2.value.sessionToken : '')) as RpcResult<Principal | null>;
    const wStoppedRes = await hookBeforeSign(
      stub,
      (inst) => { inst.db.run("UPDATE watches SET lifecycle = 'STOPPED', stopped_at = ?, next_check_at = NULL WHERE principal = ?", Date.now(), sp2.ok ? sp2.value!.sessionId : ''); },
      (inst) => inst.startWatch('live', sp2.ok ? sp2.value! : kp!, { intent: intent(), durationSec: 120 }),
    );
    expect(wStoppedRes.ok).toBe(true);
    expect(await sql(stub, "SELECT id FROM receipts WHERE decision = 'ALLOW' AND revoked_at IS NULL")).toEqual([]);
    await runInDurableObject(stub, async (_i, state) => { await state.storage.deleteAlarm(); });
  });
});
