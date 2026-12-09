/**
 * Real Cloudflare `workerd` (Miniflare) integration tests for `POST /api/v1/tx-assessments`.
 * Exercises the real Worker router, real SentinelCore Durable Object, real SQLite, real KeyRing,
 * real `GET /.well-known/sentinel-keys.json`, real session + partner API key auth, real admin kill switch,
 * and independent `@sentinel/client` pre-sign verification — verifying ZERO CoinGecko calls!
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import {
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  base58Decode,
  base58Encode,
  computeDevnetCanonicalSplit,
  encodeBase64,
  sha256HexSync,
  type DevnetTxAssessmentRequest,
  type KeySet,
} from '@sentinel/contracts';
import type { DevnetTxAssessmentReceipt } from '@sentinel/receipts';
import { verifyDevnetTxReceiptForAction } from '@sentinel/client';
import worker, { type SentinelCore } from '../src/index';
import type { Env } from '../src/env';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const ADMIN_TOKEN = 'test-admin-token-not-real-000000';
const DEVNET_RPC_URL = 'https://devnet-rpc.test';
const utf8 = new TextEncoder();

function makePubkey(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = ((seed * 31 + i * 23 + 9) & 0xff) || 1;
  return base58Encode(b);
}

const FEE_PAYER = makePubkey(51);
const HUMAN_WALLET = makePubkey(52);
const FEE_TREASURY = makePubkey(53);
const RECENT_BLOCKHASH = makePubkey(54);

function systemTransferData(lamports: bigint): Uint8Array {
  const buf = new Uint8Array(12);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, lamports, true);
  return buf;
}

function buildTxRequest(opts: {
  mode: 'STANDARD_95_5' | 'DESIGNATED_ZERO_FEE_PILOT';
  stopEpoch?: number;
  expiresAtMs?: number;
}): { request: DevnetTxAssessmentRequest; messageBytes: Uint8Array } {
  const gross = 2_000_000n;
  const split = computeDevnetCanonicalSplit({
    grossLamports: gross,
    feePolicyMode: opts.mode,
    ...(opts.mode === 'DESIGNATED_ZERO_FEE_PILOT' ? { pilotDesignationId: 'pilot-workerd-01' } : {}),
  });
  const memoText = 'meku:workerd:task-01';
  const keys =
    split.mekuFeeLamports > 0n
      ? [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID]
      : [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID];
  const sysIdx = keys.indexOf(SOLANA_SYSTEM_PROGRAM_ID);
  const memoIdx = keys.indexOf(SOLANA_MEMO_PROGRAM_ID);
  const ixs: Array<{ prog: number; accts: number[]; data: Uint8Array }> = [
    { prog: sysIdx, accts: [0, 1], data: systemTransferData(split.humanLamports) },
  ];
  const expectedTransfers = [{ recipient: HUMAN_WALLET, lamports: split.humanLamports.toString() }];
  if (split.mekuFeeLamports > 0n) {
    ixs.push({ prog: sysIdx, accts: [0, 2], data: systemTransferData(split.mekuFeeLamports) });
    expectedTransfers.push({ recipient: FEE_TREASURY, lamports: split.mekuFeeLamports.toString() });
  }
  ixs.push({ prog: memoIdx, accts: [], data: utf8.encode(memoText) });

  const raw: number[] = [
    1, 0, 2,
    keys.length,
    ...keys.flatMap((k) => [...base58Decode(k)]),
    ...base58Decode(RECENT_BLOCKHASH),
    ixs.length,
  ];
  for (const ix of ixs) raw.push(ix.prog, ix.accts.length, ...ix.accts, ix.data.length, ...ix.data);
  const messageBytes = Uint8Array.from(raw);

  const request: DevnetTxAssessmentRequest = {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet',
    correlationId: 'corr-workerd-01',
    taskId: 'task-workerd-01',
    serializedMessageBase64: encodeBase64(messageBytes),
    txMessageSha256: sha256HexSync(messageBytes),
    feePayer: FEE_PAYER,
    expectedTransfers,
    grossLamports: split.grossLamports.toString(),
    humanLamports: split.humanLamports.toString(),
    mekuFeeLamports: split.mekuFeeLamports.toString(),
    feePolicyMode: split.feePolicyMode,
    ...(split.pilotDesignationId ? { pilotDesignationId: split.pilotDesignationId } : {}),
    expectedMemo: memoText,
    stopEpoch: opts.stopEpoch ?? 0,
    expiresAtMs: opts.expiresAtMs ?? Date.now() + 120_000,
  };
  return { request, messageBytes };
}

const scenario = (s: Record<string, unknown>) =>
  fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify(s) });
const outboundCalls = async () =>
  ((await (await fetch('https://fake-control.test/calls')).json()) as { calls: string[] }).calls;

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

function callWorker(
  path: string,
  init: RequestInit = {},
  envOverrides: Partial<Env> = { SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL, SENTINEL_LIVE_ENABLED: 'false' },
): Promise<Response> {
  const testEnv = { ...(env as unknown as Env), ...envOverrides };
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), testEnv, ctx);
}

const jsonInit = (method: string, body: unknown, token?: string, extra: Record<string, string> = {}): RequestInit => ({
  method,
  body: JSON.stringify(body),
  headers: {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  },
});

async function createGuestSession(): Promise<string> {
  const r = await callWorker('/api/v1/sessions', { method: 'POST' });
  expect(r.status).toBe(201);
  return ((await r.json()) as { sessionToken: string }).sessionToken;
}

interface TxAssessmentPayload {
  ok: boolean;
  receipt: DevnetTxAssessmentReceipt;
  signature: string;
  keyId: string;
}

beforeEach(async () => {
  await scenario({ scenario: 'healthy', devnetScenario: 'healthy' });
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
  await runInDurableObject(stub, (_i, state) => {
    for (const t of ['circuits', 'counters', 'api_keys']) {
      try { state.storage.sql.exec(`DELETE FROM ${t}`); } catch { /* not created yet */ }
    }
    try { state.storage.sql.exec("DELETE FROM meta WHERE key IN ('kill_switch', 'devnet_stop_epoch')"); } catch { /* ignore */ }
  });
});

describe('POST /api/v1/tx-assessments (real workerd + SentinelCore DO)', () => {
  it('enforces auth, CSRF origin, content-type, body cap, method guard, and security headers', async () => {
    const { request } = buildTxRequest({ mode: 'STANDARD_95_5' });
    expect((await callWorker('/api/v1/tx-assessments', jsonInit('POST', request))).status).toBe(401);
    expect((await callWorker('/api/v1/tx-assessments', { method: 'GET' })).status).toBe(405);

    const token = await createGuestSession();
    expect((await callWorker('/api/v1/tx-assessments', jsonInit('POST', request, token, { origin: 'https://evil.example' }))).status).toBe(403);
    expect((await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      body: JSON.stringify(request),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
    })).status).toBe(415);
    expect((await callWorker('/api/v1/tx-assessments', jsonInit('POST', { ...request, pad: 'x'.repeat(9000) }, token))).status).toBe(413);
    expect((await callWorker('/api/v1/tx-assessments', jsonInit('POST', { cluster: 'mainnet-beta' }, token))).status).toBe(400);
  });

  it('issues Ed25519-signed ALLOW receipts verifiable via /.well-known/sentinel-keys.json with ZERO CoinGecko calls (works even with SENTINEL_LIVE_ENABLED="false")', async () => {
    const token = await createGuestSession();
    const { request, messageBytes } = buildTxRequest({ mode: 'STANDARD_95_5' });

    const resp = await callWorker('/api/v1/tx-assessments', jsonInit('POST', request, token));
    expect(resp.status).toBe(200);
    expect(resp.headers.get('cache-control')).toBe('no-store');
    expect(resp.headers.get('x-content-type-options')).toBe('nosniff');
    expect(resp.headers.get('x-frame-options')).toBe('DENY');
    expect(resp.headers.get('x-request-id')).toMatch(/^req_/);

    const body = (await resp.json()) as TxAssessmentPayload;
    expect(body.ok).toBe(true);
    expect(body.receipt.decision).toBe('ALLOW');
    expect(body.receipt.reasonCodes).toEqual([]);
    expect(body.receipt.coinGeckoUsed).toBe(false);
    expect(body.receipt.genesisHash).toBe(SOLANA_DEVNET_GENESIS_HASH);
    expect(body.keyId).toBe(body.receipt.keyId);

    // Fetch public JWKS from live /.well-known/sentinel-keys.json and verify with @sentinel/client
    const ksResp = await callWorker('/.well-known/sentinel-keys.json');
    expect(ksResp.status).toBe(200);
    const keySet = (await ksResp.json()) as KeySet;

    const verifyOk = await verifyDevnetTxReceiptForAction({
      receipt: body.receipt,
      signatureBase64: body.signature,
      publicKeyJwkOrBytes: keySet,
      expectedTxMessageBytes: messageBytes,
      expectedCluster: 'devnet',
      expectedPolicyRevision: 'devnet-tx-policy-v1',
      expectedStopEpoch: 0,
      nowMs: Date.now(),
    });
    expect(verifyOk.ok).toBe(true);
    expect(verifyOk.proceed).toBe(true);

    // 1-bit tamper fails pre-sign verifier
    const tampered = new Uint8Array(messageBytes);
    tampered[0] = tampered[0]! ^ 0x01;
    const verifyTampered = await verifyDevnetTxReceiptForAction({
      receipt: body.receipt,
      signatureBase64: body.signature,
      publicKeyJwkOrBytes: keySet,
      expectedTxMessageBytes: tampered,
      expectedCluster: 'devnet',
      expectedStopEpoch: 0,
      nowMs: Date.now(),
    });
    expect(verifyTampered.ok).toBe(false);
    expect(verifyTampered.reasonCodes).toEqual(['TX_MESSAGE_HASH_MISMATCH']);

    // Verify ZERO CoinGecko and ZERO mainnet RPC calls were made
    const calls = await outboundCalls();
    expect(calls).toEqual(['POST devnet-rpc.test/', 'POST devnet-rpc.test/']);
    expect(calls.some((c) => c.includes('coingecko') || c.includes('mainnet') || c.includes('publicnode'))).toBe(false);
  });

  it('supports DESIGNATED_ZERO_FEE_PILOT and partner X-Sentinel-API-Key authentication', async () => {
    const createKey = await callWorker('/api/v1/admin/keys', jsonInit('POST', { label: 'devnet-pilot', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN));
    expect(createKey.status).toBe(201);
    const { apiKey } = (await createKey.json()) as { apiKey: string };

    const { request, messageBytes } = buildTxRequest({ mode: 'DESIGNATED_ZERO_FEE_PILOT' });
    const resp = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      body: JSON.stringify(request),
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
    });
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as TxAssessmentPayload;
    expect(body.ok).toBe(true);
    expect(body.receipt.decision).toBe('ALLOW');
    expect(body.receipt.feePolicyMode).toBe('DESIGNATED_ZERO_FEE_PILOT');
    expect(body.receipt.mekuFeeLamports).toBe('0');
    expect(body.receipt.humanLamports).toBe(body.receipt.grossLamports);

    const keySet = (await (await callWorker('/.well-known/sentinel-keys.json')).json()) as KeySet;
    const verified = await verifyDevnetTxReceiptForAction({
      receipt: body.receipt,
      signatureBase64: body.signature,
      publicKeyJwkOrBytes: keySet,
      expectedTxMessageBytes: messageBytes,
      expectedStopEpoch: 0,
      nowMs: Date.now(),
    });
    expect(verified.ok).toBe(true);
  });

  it('fails closed on mainnet genesis hash, simulation failure, mainnet RPC URL, and active admin kill switch', async () => {
    const token = await createGuestSession();
    const { request } = buildTxRequest({ mode: 'STANDARD_95_5' });

    // 1. Mainnet genesis hash from mock RPC -> DENY (NON_DEVNET_CLUSTER_FORBIDDEN)
    await scenario({ devnetScenario: 'mainnet_genesis' });
    const rGen = await callWorker('/api/v1/tx-assessments', jsonInit('POST', request, token));
    expect(rGen.status).toBe(200);
    const dGen = (await rGen.json()) as TxAssessmentPayload;
    expect(dGen.ok).toBe(false);
    expect(dGen.receipt.decision).toBe('DENY');
    expect(dGen.receipt.reasonCodes).toEqual(['NON_DEVNET_CLUSTER_FORBIDDEN']);

    // 2. Simulation failure (err != null) -> DENY (DEVNET_SIMULATION_FAILED)
    await scenario({ devnetScenario: 'sim_fail' });
    const rSim = await callWorker('/api/v1/tx-assessments', jsonInit('POST', request, token));
    expect(rSim.status).toBe(200);
    const dSim = (await rSim.json()) as TxAssessmentPayload;
    expect(dSim.ok).toBe(false);
    expect(dSim.receipt.decision).toBe('DENY');
    expect(dSim.receipt.reasonCodes).toEqual(['DEVNET_SIMULATION_FAILED']);

    // 3. Mainnet RPC URL in env -> DENY (NON_DEVNET_CLUSTER_FORBIDDEN) with zero outbound calls
    await scenario({ devnetScenario: 'healthy' });
    const rMainnetUrl = await callWorker('/api/v1/tx-assessments', jsonInit('POST', request, token), {
      SOLANA_DEVNET_RPC_URL: 'https://api.mainnet-beta.solana.com',
      SENTINEL_LIVE_ENABLED: 'false',
    });
    const dMainnetUrl = (await rMainnetUrl.json()) as TxAssessmentPayload;
    expect(dMainnetUrl.ok).toBe(false);
    expect(dMainnetUrl.receipt.reasonCodes).toEqual(['NON_DEVNET_CLUSTER_FORBIDDEN']);
    expect(await outboundCalls()).toEqual([]);

    // 4. Admin kill switch active -> DENY (KILL_SWITCH_ACTIVE) with zero outbound calls
    const ksOn = await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, ADMIN_TOKEN));
    expect(ksOn.status).toBe(200);
    const rKs = await callWorker('/api/v1/tx-assessments', jsonInit('POST', request, token));
    expect(rKs.status).toBe(200);
    const dKs = (await rKs.json()) as TxAssessmentPayload;
    expect(dKs.ok).toBe(false);
    expect(dKs.receipt.decision).toBe('DENY');
    expect(dKs.receipt.reasonCodes).toEqual(['KILL_SWITCH_ACTIVE']);
    expect(await outboundCalls()).toEqual([]);

    // Restore kill switch
    const ksOff = await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: false }, ADMIN_TOKEN));
    expect(ksOff.status).toBe(200);
  });

  it('enforces SENTINEL_DEVNET_STOP_EPOCH and atomically re-checks kill switch & revocation at DO signing time', async () => {
    const token = await createGuestSession();
    const { request: staleReq } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 0 });
    const { request: freshReq, messageBytes } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 2 });

    // Stale stopEpoch 0 rejected against active epoch 2
    const rStale = await callWorker('/api/v1/tx-assessments', jsonInit('POST', staleReq, token), {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_DEVNET_STOP_EPOCH: '2',
      SENTINEL_LIVE_ENABLED: 'false',
    });
    expect(rStale.status).toBe(200);
    const dStale = (await rStale.json()) as TxAssessmentPayload;
    expect(dStale.ok).toBe(false);
    expect(dStale.receipt.decision).toBe('DENY');
    expect(dStale.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    expect(dStale.receipt.stopEpoch).toBe(2);

    // Matching stopEpoch 2 -> ALLOW + verifiable with expectedStopEpoch: 2 (and rejected with 1)
    const rFresh = await callWorker('/api/v1/tx-assessments', jsonInit('POST', freshReq, token), {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_DEVNET_STOP_EPOCH: '2',
      SENTINEL_LIVE_ENABLED: 'false',
    });
    expect(rFresh.status).toBe(200);
    const dFresh = (await rFresh.json()) as TxAssessmentPayload;
    expect(dFresh.ok).toBe(true);
    expect(dFresh.receipt.decision).toBe('ALLOW');
    expect(dFresh.receipt.stopEpoch).toBe(2);

    const keySet = (await (await callWorker('/.well-known/sentinel-keys.json')).json()) as KeySet;
    const ok2 = await verifyDevnetTxReceiptForAction({
      receipt: dFresh.receipt,
      signatureBase64: dFresh.signature,
      publicKeyJwkOrBytes: keySet,
      expectedTxMessageBytes: messageBytes,
      expectedStopEpoch: 2,
      nowMs: Date.now(),
    });
    expect(ok2.ok).toBe(true);

    const bad1 = await verifyDevnetTxReceiptForAction({
      receipt: dFresh.receipt,
      signatureBase64: dFresh.signature,
      publicKeyJwkOrBytes: keySet,
      expectedTxMessageBytes: messageBytes,
      expectedStopEpoch: 1,
      nowMs: Date.now(),
    });
    expect(bad1.ok).toBe(false);
    expect(bad1.reasonCodes).toEqual(['STOP_EPOCH_MISMATCH']);

    // Malformed SENTINEL_DEVNET_STOP_EPOCH fails closed with 503
    const rBadEpoch = await callWorker('/api/v1/tx-assessments', jsonInit('POST', freshReq, token), {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_DEVNET_STOP_EPOCH: 'not-a-number',
      SENTINEL_LIVE_ENABLED: 'false',
    });
    expect(rBadEpoch.status).toBe(503);
  });

  it('refuses in-flight ALLOW signing inside SentinelCore DO if kill switch flips on or credential is revoked mid-flight', async () => {
    const createKey = await callWorker('/api/v1/admin/keys', jsonInit('POST', { label: 'toctou-key', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN));
    expect(createKey.status).toBe(201);
    const { key: keyMeta } = (await createKey.json()) as { key: { keyId: string } };

    const { request } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 0 });
    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1')) as unknown as {
      signDevnetTxDecision(e: 'live', p: { kind: 'api_key'; sessionId: string }, d: unknown): Promise<{ ok: boolean; value?: { receipt: DevnetTxAssessmentReceipt }; error?: { code: string } }>;
    };

    const now = Date.now();
    const allowDecision = {
      schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
      cluster: 'devnet' as const,
      genesisHash: SOLANA_DEVNET_GENESIS_HASH,
      decision: 'ALLOW' as const,
      reasonCodes: [],
      policyRevision: 'devnet-tx-policy-v1',
      txMessageSha256: request.txMessageSha256,
      correlationId: request.correlationId,
      taskId: request.taskId,
      feePolicyMode: request.feePolicyMode,
      grossLamports: request.grossLamports,
      humanLamports: request.humanLamports,
      mekuFeeLamports: request.mekuFeeLamports,
      stopEpoch: 0,
      evaluatedAtMs: now,
      expiresAtMs: now + 60_000,
      coinGeckoUsed: false as const,
    };

    // 1. Kill switch enabled mid-flight -> DO downgrades ALLOW to signed DENY (KILL_SWITCH_ACTIVE)
    await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, ADMIN_TOKEN));
    const ksRes = await stub.signDevnetTxDecision('live', { kind: 'api_key', sessionId: keyMeta.keyId }, allowDecision);
    expect(ksRes.ok).toBe(true);
    expect(ksRes.value?.receipt.decision).toBe('DENY');
    expect(ksRes.value?.receipt.reasonCodes).toContain('KILL_SWITCH_ACTIVE');
    await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: false }, ADMIN_TOKEN));

    // 2. API key revoked mid-flight -> DO refuses with UNAUTHORIZED
    const rev = await callWorker(`/api/v1/admin/keys/${keyMeta.keyId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(rev.status).toBe(200);
    const revRes = await stub.signDevnetTxDecision('live', { kind: 'api_key', sessionId: keyMeta.keyId }, allowDecision);
    expect(revRes.ok).toBe(false);
    expect(revRes.error?.code).toBe('UNAUTHORIZED');
  });

  it('synchronizes devnet STOP epoch monotonically via least-privilege sync token, exposes read-only guard, blocks downgrades & preserves kill-switch supremacy', async () => {
    // Dynamic assembly keeps literal 43-char tokens out of tracked source (secret-scan hygiene)
    const SYNC_TOKEN = ['sntsync', 'testSyncTokenNotReal00000000000000000000001'].join('_');
    const createKey = await callWorker('/api/v1/admin/keys', jsonInit('POST', { label: 'neura-devnet-sync-test', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN));
    expect(createKey.status).toBe(201);
    const { apiKey } = (await createKey.json()) as { apiKey: string };

    const syncEnv: Partial<Env> = {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_DEVNET_STOP_EPOCH: '1',
      SENTINEL_DEVNET_STOP_SYNC_TOKEN: SYNC_TOKEN,
      SENTINEL_LIVE_ENABLED: 'false',
    };

    // 1. Read-only guard rejects unauthenticated (401) and reports activeStopEpoch=1 for partner API key
    const rUnauthGuard = await callWorker('/api/v1/tx-assessments/guard', { method: 'GET' }, syncEnv);
    expect(rUnauthGuard.status).toBe(401);

    const rGuard1 = await callWorker('/api/v1/tx-assessments/guard', {
      method: 'GET',
      headers: { 'x-sentinel-api-key': apiKey },
    }, syncEnv);
    expect(rGuard1.status).toBe(200);
    expect(rGuard1.headers.get('cache-control')).toBe('no-store');
    expect(await rGuard1.json()).toMatchObject({
      ok: true,
      cluster: 'devnet',
      activeStopEpoch: 1,
      killSwitchActive: false,
    });

    // 2. Reproduce exact iPhone V29 mismatch: NEURA sends stopEpoch=7 while SENTINEL is at 1 -> DENY STALE_STOP_EPOCH
    const { request: reqEpoch7, messageBytes: msg7 } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 7 });
    const rBeforeSync = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(reqEpoch7),
    }, syncEnv);
    expect(rBeforeSync.status).toBe(200);
    const dBeforeSync = (await rBeforeSync.json()) as TxAssessmentPayload;
    expect(dBeforeSync.ok).toBe(false);
    expect(dBeforeSync.receipt.decision).toBe('DENY');
    expect(dBeforeSync.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    expect(dBeforeSync.receipt.stopEpoch).toBe(1);

    // 3. Least-privilege enforcement on POST /api/v1/tx-assessments/stop-epoch
    const rSyncUnauth = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 7 }), syncEnv);
    expect(rSyncUnauth.status).toBe(401);
    const rSyncApiKeyDenied = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 7 }, apiKey), syncEnv);
    expect(rSyncApiKeyDenied.status).toBe(401);
    const rSyncDisabled = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 7 }, SYNC_TOKEN), {
      ...syncEnv,
      SENTINEL_DEVNET_STOP_SYNC_TOKEN: undefined,
      SENTINEL_ADMIN_TOKEN: undefined,
    });
    expect(rSyncDisabled.status).toBe(503);

    // Dedicated sync token CANNOT call admin kill-switch or admin key management
    const rSyncCannotKill = await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, SYNC_TOKEN), syncEnv);
    expect(rSyncCannotKill.status).toBe(403);
    const rSyncCannotKeys = await callWorker('/api/v1/admin/keys', {
      method: 'GET',
      headers: { authorization: `Bearer ${SYNC_TOKEN}` },
    }, syncEnv);
    expect(rSyncCannotKeys.status).toBe(401);

    // 4. Authorized monotonic advance 1 -> 7 persists in DO SQLite (even with env floor='1')
    const rAdvance7 = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 7, reason: 'neura-sync-7' }, SYNC_TOKEN), syncEnv);
    expect(rAdvance7.status).toBe(200);
    expect(await rAdvance7.json()).toMatchObject({
      ok: true,
      cluster: 'devnet',
      advanced: true,
      previousStopEpoch: 1,
      activeStopEpoch: 7,
      killSwitchActive: false,
    });

    // Idempotent repeat at 7
    const rRepeat7 = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 7 }, SYNC_TOKEN), syncEnv);
    expect(rRepeat7.status).toBe(200);
    expect(await rRepeat7.json()).toMatchObject({ ok: true, advanced: false, activeStopEpoch: 7 });

    // Read-only guard reflects persistent activeStopEpoch=7
    const rGuard7 = await callWorker('/api/v1/tx-assessments/guard', {
      method: 'GET',
      headers: { 'x-sentinel-api-key': apiKey },
    }, syncEnv);
    expect(rGuard7.status).toBe(200);
    expect(await rGuard7.json()).toMatchObject({ ok: true, activeStopEpoch: 7, killSwitchActive: false });

    // Now stopEpoch=7 -> signed Ed25519 ALLOW verifiable at expectedStopEpoch=7
    const rAllow7 = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(reqEpoch7),
    }, syncEnv);
    expect(rAllow7.status).toBe(200);
    const dAllow7 = (await rAllow7.json()) as TxAssessmentPayload;
    expect(dAllow7.ok).toBe(true);
    expect(dAllow7.receipt.decision).toBe('ALLOW');
    expect(dAllow7.receipt.stopEpoch).toBe(7);
    expect(dAllow7.receipt.coinGeckoUsed).toBe(false);

    const keySet = (await (await callWorker('/.well-known/sentinel-keys.json')).json()) as KeySet;
    const v7 = await verifyDevnetTxReceiptForAction({
      receipt: dAllow7.receipt,
      signatureBase64: dAllow7.signature,
      publicKeyJwkOrBytes: keySet,
      expectedTxMessageBytes: msg7,
      expectedStopEpoch: 7,
      nowMs: Date.now(),
    });
    expect(v7.ok).toBe(true);

    // Stale stopEpoch=6 is rejected fail-closed with STALE_STOP_EPOCH (activeStopEpoch=7)
    const { request: reqEpoch6 } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 6 });
    const rStale6 = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(reqEpoch6),
    }, syncEnv);
    const dStale6 = (await rStale6.json()) as TxAssessmentPayload;
    expect(dStale6.ok).toBe(false);
    expect(dStale6.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    expect(dStale6.receipt.stopEpoch).toBe(7);

    // 5. Downgrade strictly forbidden (409 STALE_STOP_EPOCH) & huge step DoS rejected (400)
    const rDowngrade = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 6 }, SYNC_TOKEN), syncEnv);
    expect(rDowngrade.status).toBe(409);
    expect(await rDowngrade.json()).toMatchObject({
      ok: false,
      error: { code: 'STALE_STOP_EPOCH' },
      activeStopEpoch: 7,
      requestedStopEpoch: 6,
    });
    const rHugeJump = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 50_000 }, SYNC_TOKEN), syncEnv);
    expect(rHugeJump.status).toBe(400);

    // 6. Kill-switch supremacy: engaging adminKillSwitch bumps devnet_stop_epoch 7 -> 8 atomically,
    //    sync CANNOT clear killSwitch, and post-release epoch 7 stays permanently invalidated!
    const ksOn = await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, ADMIN_TOKEN), syncEnv);
    expect(ksOn.status).toBe(200);

    const rGuardKs = await callWorker('/api/v1/tx-assessments/guard', {
      method: 'GET',
      headers: { 'x-sentinel-api-key': apiKey },
    }, syncEnv);
    expect(await rGuardKs.json()).toMatchObject({ ok: true, activeStopEpoch: 8, killSwitchActive: true });

    // Advancing floor to 9 while kill switch is ON keeps killSwitchActive=true and still DENYs assessment
    const rAdvance9Ks = await callWorker('/api/v1/tx-assessments/stop-epoch', jsonInit('POST', { stopEpoch: 9 }, SYNC_TOKEN), syncEnv);
    expect(rAdvance9Ks.status).toBe(200);
    expect(await rAdvance9Ks.json()).toMatchObject({ ok: true, activeStopEpoch: 9, killSwitchActive: true });

    const { request: reqEpoch9 } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 9 });
    const rDeniedKs = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(reqEpoch9),
    }, syncEnv);
    const dDeniedKs = (await rDeniedKs.json()) as TxAssessmentPayload;
    expect(dDeniedKs.ok).toBe(false);
    expect(dDeniedKs.receipt.reasonCodes).toEqual(['KILL_SWITCH_ACTIVE']);

    // Release kill switch -> activeStopEpoch stays 9, old epoch 7 remains rejected
    const ksOff = await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: false }, ADMIN_TOKEN), syncEnv);
    expect(ksOff.status).toBe(200);
    const rOld7AfterKs = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(reqEpoch7),
    }, syncEnv);
    const dOld7AfterKs = (await rOld7AfterKs.json()) as TxAssessmentPayload;
    expect(dOld7AfterKs.ok).toBe(false);
    expect(dOld7AfterKs.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    expect(dOld7AfterKs.receipt.stopEpoch).toBe(9);
  });

  it('binds policyRevision (R1) and authenticated audience (R2) in signed receipts and rejects bare-digest requests without message bytes (R3)', async () => {
    const createNeuraKey = await callWorker(
      '/api/v1/admin/keys',
      jsonInit('POST', { label: 'neura-2500-private-staging', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN),
    );
    expect(createNeuraKey.status).toBe(201);
    const { apiKey: neuraKey } = (await createNeuraKey.json()) as { apiKey: string };

    const createOtherKey = await callWorker(
      '/api/v1/admin/keys',
      jsonInit('POST', { label: 'other-partner-app', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN),
    );
    expect(createOtherKey.status).toBe(201);
    const { apiKey: otherKey } = (await createOtherKey.json()) as { apiKey: string };

    const guestToken = await createGuestSession();
    const customEnv: Partial<Env> = {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_LIVE_ENABLED: 'false',
      SENTINEL_DEVNET_TX_POLICY_REVISION: 'eternal-v34-devnet-policy',
      SENTINEL_DEVNET_STOP_EPOCH: '3',
    };

    const { request, messageBytes } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 3 });

    // R3: bare-digest request (missing or empty serializedMessageBase64) is refused 400 with zero RPC calls.
    const { serializedMessageBase64: _dropped, ...bareDigest } = request;
    const bareRes = await callWorker('/api/v1/tx-assessments', jsonInit('POST', bareDigest, guestToken), customEnv);
    expect(bareRes.status).toBe(400);

    // Partner API key 'neura-2500-private-staging' -> signed receipt carries audience='neura-2500-private-staging' and policyRevision='eternal-v34-devnet-policy'
    const neuraRes = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': neuraKey },
      body: JSON.stringify(request),
    }, customEnv);
    expect(neuraRes.status).toBe(200);
    const neuraBody = (await neuraRes.json()) as TxAssessmentPayload;
    expect(neuraBody.ok).toBe(true);
    expect(neuraBody.receipt.policyRevision).toBe('eternal-v34-devnet-policy');
    expect(neuraBody.receipt.audience).toBe('neura-2500-private-staging');

    // Guest session -> signed receipt carries audience='sentinel-guest-session'
    const guestRes = await callWorker('/api/v1/tx-assessments', jsonInit('POST', request, guestToken), customEnv);
    expect(guestRes.status).toBe(200);
    const guestBody = (await guestRes.json()) as TxAssessmentPayload;
    expect(guestBody.receipt.audience).toBe('sentinel-guest-session');

    // Other API key -> signed receipt carries audience='other-partner-app'
    const otherRes = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': otherKey },
      body: JSON.stringify(request),
    }, customEnv);
    const otherBody = (await otherRes.json()) as TxAssessmentPayload;
    expect(otherBody.receipt.audience).toBe('other-partner-app');

    const keySet = (await (await callWorker('/.well-known/sentinel-keys.json')).json()) as KeySet;
    const verifiedNeura = await verifyDevnetTxReceiptForAction({
      receipt: neuraBody.receipt,
      signatureBase64: neuraBody.signature,
      publicKeyJwkOrBytes: keySet,
      expectedTxMessageBytes: messageBytes,
      expectedPolicyRevision: 'eternal-v34-devnet-policy',
      expectedAudience: 'neura-2500-private-staging',
      expectedStopEpoch: 3,
      nowMs: Date.now(),
    });
    expect(verifiedNeura.ok).toBe(true);

    // Guest or other-partner receipts are refused when consumer expects 'neura-2500-private-staging'
    for (const wrong of [guestBody, otherBody]) {
      const check = await verifyDevnetTxReceiptForAction({
        receipt: wrong.receipt,
        signatureBase64: wrong.signature,
        publicKeyJwkOrBytes: keySet,
        expectedTxMessageBytes: messageBytes,
        expectedPolicyRevision: 'eternal-v34-devnet-policy',
        expectedAudience: 'neura-2500-private-staging',
        expectedStopEpoch: 3,
        nowMs: Date.now(),
      });
      expect(check.ok).toBe(false);
      expect(check.reasonCodes).toEqual(['AUDIENCE_MISMATCH']);
    }
  });

  it('enforces single-unit API-key quota on guard re-read (S2-05), per-prefix guest share + RPC-only guest ceiling charge (S2-02/R-01/R-03), and guest host redaction (R-02)', async () => {
    // 1. S2-05: an API key with assessmentsPerHour=3 gets all 3 ALLOW receipts (re-read never double-charges).
    const kRes = await callWorker(
      '/api/v1/admin/keys',
      jsonInit('POST', { label: 's205-quota-check', scope: 'assess', tier: 'partner', assessmentsPerHour: 3 }, ADMIN_TOKEN),
    );
    expect(kRes.status).toBe(201);
    const { apiKey } = (await kRes.json()) as { apiKey: string };

    for (let i = 0; i < 3; i++) {
      const { request } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 0 });
      const r = await callWorker('/api/v1/tx-assessments', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
        body: JSON.stringify(request),
      });
      expect(r.status).toBe(200);
      expect(((await r.json()) as TxAssessmentPayload).receipt.decision).toBe('ALLOW');
    }
    const { request: req4 } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 0 });
    const r4 = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(req4),
    });
    expect(r4.status).toBe(429);

    // 2. R-03: malformed SENTINEL_DEVNET_TX_GUEST_PER_HOUR fails closed (0) for guests while API keys still work.
    const guestA = (await (await callWorker('/api/v1/sessions', { method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.10' } })).json() as { sessionToken: string }).sessionToken;
    const malformedGuestRes = await callWorker(
      '/api/v1/tx-assessments',
      jsonInit('POST', req4, guestA, { 'cf-connecting-ip': '198.51.100.10' }),
      { SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL, SENTINEL_LIVE_ENABLED: 'false', SENTINEL_DEVNET_TX_GUEST_PER_HOUR: 'off' },
    );
    expect(malformedGuestRes.status).toBe(429);

    // 3. R-01 + S2-02: with guest ceiling 8, one /24 gets at most 2 (25%), and pre-check DENYs on one /24 never exhaust another /24's guest ceiling!
    const cap8Env: Partial<Env> = {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_LIVE_ENABLED: 'false',
      SENTINEL_DEVNET_TX_GUEST_PER_HOUR: '8',
      SENTINEL_DEVNET_STOP_EPOCH: '2',
    };
    const net1Token = (await (await callWorker('/api/v1/sessions', { method: 'POST', headers: { 'cf-connecting-ip': '198.51.100.21' } })).json() as { sessionToken: string }).sessionToken;
    const net2Token = (await (await callWorker('/api/v1/sessions', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.44' } })).json() as { sessionToken: string }).sessionToken;

    // Net 1 sends 2 pre-check DENYs (wrong stopEpoch=1 -> 0 RPC calls), hitting its 25% per-network cap (2), while global rl:devnet_tx:guests remains 0!
    const { request: badEpochReq } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 1 });
    for (let i = 0; i < 2; i++) {
      const r = await callWorker('/api/v1/tx-assessments', jsonInit('POST', badEpochReq, net1Token, { 'cf-connecting-ip': '198.51.100.21' }), cap8Env);
      expect(r.status).toBe(200);
      expect(((await r.json()) as TxAssessmentPayload).receipt.decision).toBe('DENY');
    }
    const net1Capped = await callWorker('/api/v1/tx-assessments', jsonInit('POST', badEpochReq, net1Token, { 'cf-connecting-ip': '198.51.100.21' }), cap8Env);
    expect(net1Capped.status).toBe(429);

    // Net 2 is completely unaffected and obtains real ALLOW assessments!
    const { request: goodEpochReq } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 2 });
    const net2Ok = await callWorker('/api/v1/tx-assessments', jsonInit('POST', goodEpochReq, net2Token, { 'cf-connecting-ip': '203.0.113.44' }), cap8Env);
    expect(net2Ok.status).toBe(200);
    expect(((await net2Ok.json()) as TxAssessmentPayload).receipt.decision).toBe('ALLOW');

    // 4. R-02: on an RPC failure, x-sentinel-rpc-failure omits host= for guest sessions and includes it for API keys.
    await scenario({ scenario: 'healthy', devnetScenario: 'down' });
    const kDiag = await callWorker(
      '/api/v1/admin/keys',
      jsonInit('POST', { label: 'r02-diag-key', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN),
    );
    const { apiKey: diagKey } = (await kDiag.json()) as { apiKey: string };

    const guestFail = await callWorker('/api/v1/tx-assessments', jsonInit('POST', goodEpochReq, net2Token, { 'cf-connecting-ip': '203.0.113.44' }), cap8Env);
    expect(guestFail.status).toBe(200);
    const guestHdr = guestFail.headers.get('x-sentinel-rpc-failure') ?? '';
    expect(guestHdr).not.toContain('host=');
    expect(guestHdr).not.toContain('devnet-rpc.test');

    const keyFail = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': diagKey },
      body: JSON.stringify(goodEpochReq),
    }, cap8Env);
    expect(keyFail.status).toBe(200);
    expect(keyFail.headers.get('x-sentinel-rpc-failure') ?? '').toContain('host=devnet-rpc.test');
  });

  it('keeps kill switch and stop-epoch sync operational under malformed or out-of-range SENTINEL_DEVNET_STOP_EPOCH and ratchets stored epoch on ALLOW (S2-04/R-04/R-05/U-02)', async () => {
    const SYNC_TOKEN = ['sntsync', 'workerdMalformedEnvCheckToken0000000000007a'].join('_');
    const createKey = await callWorker(
      '/api/v1/admin/keys',
      jsonInit('POST', { label: 'neura-2500-private-staging', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN),
    );
    const { apiKey } = (await createKey.json()) as { apiKey: string };

    // 1. R-05: env tracks epoch 5 (nothing synced yet); issuing an ALLOW persists 5 so a subsequent kill switch under malformed env advances 5 -> 6!
    const env5: Partial<Env> = {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_LIVE_ENABLED: 'false',
      SENTINEL_DEVNET_STOP_EPOCH: '5',
      SENTINEL_DEVNET_STOP_SYNC_TOKEN: SYNC_TOKEN,
    };
    const { request: req5 } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 5 });
    const allow5 = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(req5),
    }, env5);
    expect(allow5.status).toBe(200);
    expect(((await allow5.json()) as TxAssessmentPayload).receipt.decision).toBe('ALLOW');

    // Now env becomes malformed ('999999999999' > MAX_DEVNET_STOP_EPOCH_VALUE, R-04, and 'malformed', S2-04/U-02):
    const malformedEnv: Partial<Env> = {
      ...env5,
      SENTINEL_DEVNET_STOP_EPOCH: '999999999999',
    };
    // Assessment route fails closed 503 on out-of-range env var (R-04):
    const assess503 = await callWorker('/api/v1/tx-assessments', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-sentinel-api-key': apiKey },
      body: JSON.stringify(req5),
    }, malformedEnv);
    expect(assess503.status).toBe(503);

    // Kill switch STILL succeeds under malformed/out-of-range env var and advances stored epoch 5 -> 6 (S2-04 + R-05)!
    const ksOn = await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: true }, ADMIN_TOKEN), malformedEnv);
    expect(ksOn.status).toBe(200);

    // U-02: emergency STOP-epoch sync ALSO succeeds (6 -> 7) while SENTINEL_DEVNET_STOP_EPOCH is malformed!
    const sync7 = await callWorker(
      '/api/v1/tx-assessments/stop-epoch',
      jsonInit('POST', { stopEpoch: 7, reason: 'emergency sync under malformed env' }, SYNC_TOKEN),
      { ...env5, SENTINEL_DEVNET_STOP_EPOCH: 'corrupted-env-value' },
    );
    expect(sync7.status).toBe(200);
    expect(await sync7.json()).toMatchObject({ ok: true, advanced: true, previousStopEpoch: 6, activeStopEpoch: 7, killSwitchActive: true });

    // Repair env back to '5' and release kill switch -> activeStopEpoch is 7 (never rolled back to 5 or 1!).
    await callWorker('/api/v1/admin/kill-switch', jsonInit('POST', { enabled: false }, ADMIN_TOKEN), env5);
    const guardAfter = await callWorker('/api/v1/tx-assessments/guard', {
      method: 'GET',
      headers: { 'x-sentinel-api-key': apiKey },
    }, env5);
    expect(guardAfter.status).toBe(200);
    expect(await guardAfter.json()).toMatchObject({ ok: true, activeStopEpoch: 7, killSwitchActive: false });
  });

  it('signs DENY (never ALLOW) when the admin kill switch engages during the signing-key await inside workerd SentinelCore (S2-01 / WO-14.6)', async () => {
    const createKey = await callWorker(
      '/api/v1/admin/keys',
      jsonInit('POST', { label: 'neura-2500-private-staging', scope: 'assess', tier: 'partner' }, ADMIN_TOKEN),
    );
    expect(createKey.status).toBe(201);
    const { apiKey, key: keyMeta } = (await createKey.json()) as { apiKey: string; key: { keyId: string } };

    // Seed epoch=1 via one warm guard call so SentinelCore initializes cleanly in workerd.
    const env1: Partial<Env> = {
      SOLANA_DEVNET_RPC_URL: DEVNET_RPC_URL,
      SENTINEL_LIVE_ENABLED: 'false',
      SENTINEL_DEVNET_STOP_EPOCH: '1',
    };
    const warmGuard = await callWorker(
      '/api/v1/tx-assessments/guard',
      { method: 'GET', headers: { 'x-sentinel-api-key': apiKey } },
      env1,
    );
    expect(warmGuard.status).toBe(200);

    const { request } = buildTxRequest({ mode: 'STANDARD_95_5', stopEpoch: 1 });
    const now = Date.now();
    const allowDecision = {
      schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
      cluster: 'devnet' as const,
      genesisHash: SOLANA_DEVNET_GENESIS_HASH,
      decision: 'ALLOW' as const,
      reasonCodes: [],
      policyRevision: 'devnet-tx-policy-v1',
      txMessageSha256: request.txMessageSha256,
      correlationId: request.correlationId,
      taskId: request.taskId,
      feePolicyMode: request.feePolicyMode,
      grossLamports: request.grossLamports,
      humanLamports: request.humanLamports,
      mekuFeeLamports: request.mekuFeeLamports,
      stopEpoch: 1,
      evaluatedAtMs: now,
      expiresAtMs: now + 60_000,
      coinGeckoUsed: false as const,
    };

    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
    const signedOutcome = await runInDurableObject(stub, async (instance) => {
      const coreInstance = instance as unknown as SentinelCore;
      const internal = instance as unknown as {
        keys: { signingKey: (ts: number) => Promise<unknown> };
      };
      const realSigningKey = internal.keys.signingKey.bind(internal.keys);

      let notifyEntered!: () => void;
      const enteredSigningKey = new Promise<void>((resolve) => {
        notifyEntered = resolve;
      });
      let releaseSigningKey!: () => void;
      const holdSigningKey = new Promise<void>((resolve) => {
        releaseSigningKey = resolve;
      });

      let intercepted = false;
      internal.keys.signingKey = async (ts: number) => {
        const key = await realSigningKey(ts);
        if (!intercepted) {
          intercepted = true;
          notifyEntered();
          await holdSigningKey;
        }
        return key;
      };

      try {
        const [res] = await Promise.all([
          coreInstance.signDevnetTxDecision(
            'live',
            { kind: 'api_key', sessionId: keyMeta.keyId, audience: 'neura-2500-private-staging' },
            allowDecision,
            { envStopEpoch: 1, envPolicyRevision: 'devnet-tx-policy-v1' },
          ),
          (async () => {
            await enteredSigningKey;
            const ks = await coreInstance.adminKillSwitch('live', true, '1');
            expect(ks.ok).toBe(true);
            releaseSigningKey();
          })(),
        ]);
        return res;
      } finally {
        internal.keys.signingKey = realSigningKey;
      }
    });

    expect(signedOutcome.ok).toBe(true);
    if (!signedOutcome.ok) throw new Error('expected signed DENY receipt');
    expect(signedOutcome.value.receipt.decision).toBe('DENY');
    expect(signedOutcome.value.receipt.reasonCodes).toContain('KILL_SWITCH_ACTIVE');
    expect(signedOutcome.value.receipt.stopEpoch).toBe(2);
  });
});
