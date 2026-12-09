/**
 * Unit & adversarial tests for the modular Worker route `POST /api/v1/tx-assessments`
 * (`apps/worker/src/devnet-tx-route.ts`) paired with real WebCrypto Ed25519 signing
 * and independent `@sentinel/client` pre-sign verification (`verifyDevnetTxReceiptForAction`).
 */
import { describe, expect, it } from 'vitest';
import {
  ApiError,
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MAINNET_GENESIS_HASH,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  base58Decode,
  base58Encode,
  base64UrlDecode,
  computeDevnetCanonicalSplit,
  encodeBase64,
  sha256HexSync,
  type DevnetTxAssessmentDecision,
  type DevnetTxAssessmentRequest,
} from '@sentinel/contracts';
import {
  buildDevnetTxReceipt,
  generateSigningKey,
  publicKeyEntry,
  signDevnetTxReceipt,
  type DevnetTxAssessmentReceipt,
} from '@sentinel/receipts';
import { verifyDevnetTxReceiptForAction } from '@sentinel/client';
import { createDevnetTxRpcPoolState } from '@sentinel/evidence';
import {
  DEFAULT_DEVNET_TX_POLICY_REVISION,
  handleDevnetTxAssessmentRoute,
  parseDevnetStopEpochEnv,
  resolveDevnetRpcCandidateUrls,
  resolveDevnetTxPolicyRevision,
  type DevnetTxGuardState,
} from '../src/devnet-tx-route';
import type { Env } from '../src/env';

function makePubkey(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = ((seed * 43 + i * 17 + 13) & 0xff) || 1;
  return base58Encode(b);
}

const FEE_PAYER = makePubkey(21);
const HUMAN_WALLET = makePubkey(22);
const FEE_TREASURY = makePubkey(23);
const RECENT_BLOCKHASH = makePubkey(77);
const NOW_MS = Date.UTC(2026, 11, 8, 12, 0, 0);
const DAY = 86_400_000;
const utf8 = new TextEncoder();

function systemTransferData(lamports: bigint): Uint8Array {
  const buf = new Uint8Array(12);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, lamports, true);
  return buf;
}

function buildPayoutRequest(opts: {
  mode: 'STANDARD_95_5' | 'DESIGNATED_ZERO_FEE_PILOT';
  grossLamports?: bigint;
  pilotDesignationId?: string;
  stopEpoch?: number;
  expiresAtMs?: number;
  memo?: string;
}): { request: DevnetTxAssessmentRequest; messageBytes: Uint8Array } {
  const gross = opts.grossLamports ?? 1_000_000n;
  const split = computeDevnetCanonicalSplit({
    grossLamports: gross,
    feePolicyMode: opts.mode,
    ...(opts.mode === 'DESIGNATED_ZERO_FEE_PILOT'
      ? { pilotDesignationId: opts.pilotDesignationId ?? 'pilot-eternal-01' }
      : {}),
  });
  const memoText = opts.memo ?? 'meku:eternal:task-42';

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

  const bytes: number[] = [
    1, 0, 2,
    keys.length,
    ...keys.flatMap((k) => [...base58Decode(k)]),
    ...base58Decode(RECENT_BLOCKHASH),
    ixs.length,
  ];
  for (const ix of ixs) {
    bytes.push(ix.prog, ix.accts.length, ...ix.accts, ix.data.length, ...ix.data);
  }
  const messageBytes = Uint8Array.from(bytes);

  const request: DevnetTxAssessmentRequest = {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet',
    correlationId: 'corr-ws3a-001',
    taskId: 'task-ws3a-001',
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
    expiresAtMs: opts.expiresAtMs ?? NOW_MS + 120_000,
  };
  return { request, messageBytes };
}

function mockDevnetRpcFetch(opts: {
  genesisHash?: string;
  simErr?: unknown;
  unitsConsumed?: number;
  calls?: string[];
} = {}): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
    opts.calls?.push(`${body.method}@${url}`);
    if (body.method === 'getGenesisHash') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: opts.genesisHash ?? SOLANA_DEVNET_GENESIS_HASH,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (body.method === 'simulateTransaction') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          context: { slot: 350_001_000 },
          value: { err: opts.simErr ?? null, unitsConsumed: opts.unitsConsumed ?? 450 },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected RPC method: ${body.method}`);
  };
}

interface TxAssessmentApiResponse {
  ok: boolean;
  receipt: DevnetTxAssessmentReceipt;
  signature: string;
  keyId: string;
}

describe('POST /api/v1/tx-assessments route handler (WS-3A)', () => {
  it('happy path (STANDARD_95_5 & DESIGNATED_ZERO_FEE_PILOT) -> signed Ed25519 ALLOW -> verifyDevnetTxReceiptForAction PASS with zero CoinGecko calls', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const pubJwk = publicKeyEntry(key, 'active', NOW_MS - DAY, NOW_MS + DAY);
    const pubBytes = base64UrlDecode(key.publicX);

    for (const mode of ['STANDARD_95_5', 'DESIGNATED_ZERO_FEE_PILOT'] as const) {
      const { request, messageBytes } = buildPayoutRequest({ mode });
      const rpcCalls: string[] = [];
      const env = {
        SOLANA_DEVNET_RPC_URL: 'https://api.devnet.solana.com',
        SOLANA_RPC_URL: 'https://api.mainnet-beta.solana.com',
        SENTINEL_LIVE_ENABLED: 'false',
      } as unknown as Env;

      const resp = await handleDevnetTxAssessmentRoute({
        env,
        body: request,
        getGuardState: async () => ({
          killSwitchActive: false,
          activeStopEpoch: 0,
          policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION,
        }),
        signDecision: async (d: DevnetTxAssessmentDecision) => {
          const rec = buildDevnetTxReceipt(d, { receiptId: `dtx_${mode.toLowerCase()}_01`, keyId: key.kid });
          return signDevnetTxReceipt(rec, key);
        },
        fetchFn: mockDevnetRpcFetch({ calls: rpcCalls }),
        nowMs: () => NOW_MS,
      });

      expect(resp.status).toBe(200);
      expect(resp.headers.get('cache-control')).toBe('no-store');
      const data = (await resp.json()) as TxAssessmentApiResponse;
      expect(data.ok).toBe(true);
      expect(data.keyId).toBe(key.kid);
      expect(data.receipt.decision).toBe('ALLOW');
      expect(data.receipt.reasonCodes).toEqual([]);
      expect(data.receipt.cluster).toBe('devnet');
      expect(data.receipt.genesisHash).toBe(SOLANA_DEVNET_GENESIS_HASH);
      expect(data.receipt.feePolicyMode).toBe(mode);
      expect(data.receipt.coinGeckoUsed).toBe(false);

      // Zero CoinGecko calls and zero mainnet RPC calls
      expect(rpcCalls).toEqual([
        'getGenesisHash@https://api.devnet.solana.com/',
        'simulateTransaction@https://api.devnet.solana.com/',
      ]);
      expect(rpcCalls.some((c) => c.includes('coingecko') || c.includes('mainnet'))).toBe(false);

      // Independent pre-sign verification PASS
      const verified = await verifyDevnetTxReceiptForAction({
        receipt: data.receipt,
        signatureBase64: data.signature,
        publicKeyJwkOrBytes: pubJwk,
        expectedTxMessageBytes: messageBytes,
        expectedCluster: 'devnet',
        expectedPolicyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION,
        expectedStopEpoch: 0,
        nowMs: NOW_MS + 1_000,
      });
      expect(verified.ok).toBe(true);
      expect(verified.proceed).toBe(true);
      expect(verified.reasonCodes).toEqual([]);

      // 1-bit tx tamper after receipt issued -> verifyDevnetTxReceiptForAction FAIL (TX_MESSAGE_HASH_MISMATCH)
      const tampered = new Uint8Array(messageBytes);
      tampered[40] = tampered[40]! ^ 0x01;
      const tamperedRes = await verifyDevnetTxReceiptForAction({
        receipt: data.receipt,
        signatureBase64: data.signature,
        publicKeyJwkOrBytes: pubBytes,
        expectedTxMessageBytes: tampered,
        expectedCluster: 'devnet',
        expectedStopEpoch: 0,
        nowMs: NOW_MS + 1_000,
      });
      expect(tamperedRes.ok).toBe(false);
      expect(tamperedRes.reasonCodes).toEqual(['TX_MESSAGE_HASH_MISMATCH']);
    }
  });

  it('denies fail-closed with NON_DEVNET_CLUSTER_FORBIDDEN when mock RPC returns mainnet genesis hash', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request, messageBytes } = buildPayoutRequest({ mode: 'STANDARD_95_5' });
    const rpcCalls: string[] = [];

    const resp = await handleDevnetTxAssessmentRoute({
      env: { SOLANA_DEVNET_RPC_URL: 'https://api.devnet.solana.com' } as unknown as Env,
      body: request,
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_mainnet_gen_01', keyId: key.kid }), key),
      fetchFn: mockDevnetRpcFetch({ genesisHash: SOLANA_MAINNET_GENESIS_HASH, calls: rpcCalls }),
      nowMs: () => NOW_MS,
    });

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as TxAssessmentApiResponse;
    expect(data.ok).toBe(false);
    expect(data.receipt.decision).toBe('DENY');
    expect(data.receipt.reasonCodes).toEqual(['NON_DEVNET_CLUSTER_FORBIDDEN']);
    expect(data.receipt.coinGeckoUsed).toBe(false);
    expect(rpcCalls).toEqual(['getGenesisHash@https://api.devnet.solana.com/']);

    // Client verifier refuses even a validly signed DENY receipt
    const check = await verifyDevnetTxReceiptForAction({
      receipt: data.receipt,
      signatureBase64: data.signature,
      publicKeyJwkOrBytes: base64UrlDecode(key.publicX),
      expectedTxMessageBytes: messageBytes,
      expectedStopEpoch: 0,
      nowMs: NOW_MS + 1_000,
    });
    expect(check.ok).toBe(false);
    expect(check.reasonCodes).toContain('NON_ALLOW_DECISION');
  });

  it('rejects mainnet RPC URL or missing SOLANA_DEVNET_RPC_URL fail-closed with ZERO outbound calls and NEVER falls back to SOLANA_RPC_URL', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request } = buildPayoutRequest({ mode: 'STANDARD_95_5' });
    let fetchCount = 0;
    const forbiddenFetch: typeof fetch = async () => {
      fetchCount++;
      throw new Error('must never fetch');
    };
    const guard = async (): Promise<DevnetTxGuardState> => ({
      killSwitchActive: false,
      activeStopEpoch: 0,
      policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION,
    });
    const sign = async (d: DevnetTxAssessmentDecision) =>
      signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_bad_rpc_01', keyId: key.kid }), key);

    // 1. Mainnet RPC URL configured in SOLANA_DEVNET_RPC_URL
    const rMainnet = await handleDevnetTxAssessmentRoute({
      env: { SOLANA_DEVNET_RPC_URL: 'https://api.mainnet-beta.solana.com' } as unknown as Env,
      body: request,
      getGuardState: guard,
      signDecision: sign,
      fetchFn: forbiddenFetch,
      nowMs: () => NOW_MS,
    });
    const dMainnet = (await rMainnet.json()) as TxAssessmentApiResponse;
    expect(dMainnet.ok).toBe(false);
    expect(dMainnet.receipt.decision).toBe('DENY');
    expect(dMainnet.receipt.reasonCodes).toEqual(['NON_DEVNET_CLUSTER_FORBIDDEN']);

    // 2. Missing SOLANA_DEVNET_RPC_URL even when mainnet SOLANA_RPC_URL IS set
    const rMissing = await handleDevnetTxAssessmentRoute({
      env: { SOLANA_RPC_URL: 'https://solana-rpc.publicnode.com' } as unknown as Env,
      body: request,
      getGuardState: guard,
      signDecision: sign,
      fetchFn: forbiddenFetch,
      nowMs: () => NOW_MS,
    });
    const dMissing = (await rMissing.json()) as TxAssessmentApiResponse;
    expect(dMissing.ok).toBe(false);
    expect(dMissing.receipt.decision).toBe('DENY');
    expect(dMissing.receipt.reasonCodes).toContain('NON_DEVNET_CLUSTER_FORBIDDEN');
    expect(fetchCount).toBe(0);
  });

  it('denies with DEVNET_SIMULATION_FAILED when simulateTransaction returns err != null', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request } = buildPayoutRequest({ mode: 'STANDARD_95_5' });

    const resp = await handleDevnetTxAssessmentRoute({
      env: { SOLANA_DEVNET_RPC_URL: 'https://api.devnet.solana.com' } as unknown as Env,
      body: request,
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_sim_fail_01', keyId: key.kid }), key),
      fetchFn: mockDevnetRpcFetch({ simErr: { InstructionError: [0, 'InsufficientFunds'] } }),
      nowMs: () => NOW_MS,
    });

    expect(resp.status).toBe(200);
    const data = (await resp.json()) as TxAssessmentApiResponse;
    expect(data.ok).toBe(false);
    expect(data.receipt.decision).toBe('DENY');
    expect(data.receipt.reasonCodes).toEqual(['DEVNET_SIMULATION_FAILED']);
    expect(data.receipt.coinGeckoUsed).toBe(false);
  });

  it('denies immediately with KILL_SWITCH_ACTIVE and ZERO outbound RPC calls when kill switch is active', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request } = buildPayoutRequest({ mode: 'STANDARD_95_5' });
    let fetchCount = 0;

    const resp = await handleDevnetTxAssessmentRoute({
      env: { SOLANA_DEVNET_RPC_URL: 'https://api.devnet.solana.com' } as unknown as Env,
      body: request,
      getGuardState: async () => ({ killSwitchActive: true, activeStopEpoch: 0, policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_ks_01', keyId: key.kid }), key),
      fetchFn: async () => {
        fetchCount++;
        throw new Error('must not call RPC while kill switch is active');
      },
      nowMs: () => NOW_MS,
    });

    expect(fetchCount).toBe(0);
    expect(resp.status).toBe(200);
    const data = (await resp.json()) as TxAssessmentApiResponse;
    expect(data.ok).toBe(false);
    expect(data.receipt.decision).toBe('DENY');
    expect(data.receipt.reasonCodes).toEqual(['KILL_SWITCH_ACTIVE']);
    expect(data.receipt.coinGeckoUsed).toBe(false);
  });

  it('denies with STALE_STOP_EPOCH without calling RPC when request stopEpoch mismatches activeStopEpoch', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request } = buildPayoutRequest({ mode: 'STANDARD_95_5', stopEpoch: 1 });
    let fetchCount = 0;

    const resp = await handleDevnetTxAssessmentRoute({
      env: { SOLANA_DEVNET_RPC_URL: 'https://api.devnet.solana.com' } as unknown as Env,
      body: request,
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 2, policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_stale_01', keyId: key.kid }), key),
      fetchFn: async () => {
        fetchCount++;
        throw new Error('must not call RPC on stale epoch');
      },
      nowMs: () => NOW_MS,
    });

    expect(fetchCount).toBe(0);
    const data = (await resp.json()) as TxAssessmentApiResponse;
    expect(data.ok).toBe(false);
    expect(data.receipt.decision).toBe('DENY');
    expect(data.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
  });

  it('rejects malformed requests with 400 ApiError and NEVER echoes raw hostile input', async () => {
    const hostilePayload = {
      cluster: 'mainnet-beta',
      '<script>alert(1)</script>': 'INJECT_ME_HOSTILE_TOKEN',
    };
    let caught: unknown = null;
    try {
      await handleDevnetTxAssessmentRoute({
        env: { SOLANA_DEVNET_RPC_URL: 'https://api.devnet.solana.com' } as unknown as Env,
        body: hostilePayload,
        getGuardState: async () => { throw new Error('should not reach guard'); },
        signDecision: async () => { throw new Error('should not reach sign'); },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiErr = caught as ApiError;
    expect(apiErr.code).toBe('INVALID_REQUEST');
    expect(apiErr.status).toBe(400);
    expect(apiErr.message).not.toContain('script');
    expect(apiErr.message).not.toContain('INJECT_ME_HOSTILE_TOKEN');
  });

  it('validates SENTINEL_DEVNET_STOP_EPOCH and SENTINEL_DEVNET_TX_POLICY_REVISION env helpers fail-closed', () => {
    expect(parseDevnetStopEpochEnv(undefined)).toBe(0);
    expect(parseDevnetStopEpochEnv('')).toBe(0);
    expect(parseDevnetStopEpochEnv('7')).toBe(7);
    expect(() => parseDevnetStopEpochEnv('-1')).toThrow(ApiError);
    expect(() => parseDevnetStopEpochEnv('abc')).toThrow(ApiError);

    expect(resolveDevnetTxPolicyRevision({})).toBe(DEFAULT_DEVNET_TX_POLICY_REVISION);
    expect(resolveDevnetTxPolicyRevision({ SENTINEL_DEVNET_TX_POLICY_REVISION: 'devnet-tx-policy-v2' })).toBe('devnet-tx-policy-v2');
    expect(resolveDevnetTxPolicyRevision({ SENTINEL_DEVNET_TX_POLICY_REVISION: 'bad revision with spaces!' })).toBe(DEFAULT_DEVNET_TX_POLICY_REVISION);
  });

  it('supports multi-provider SOLANA_DEVNET_RPC_URLS failover + genesis cache across assess & reauthorize while rejecting any mainnet fallback URL fail-closed', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request } = buildPayoutRequest({ mode: 'STANDARD_95_5' });
    const pool = createDevnetTxRpcPoolState();
    const calls: string[] = [];

    expect(
      resolveDevnetRpcCandidateUrls({
        SOLANA_DEVNET_RPC_URLS: 'https://solana-devnet.api.onfinality.io/public, https://solana-devnet.gateway.tatum.io',
        SOLANA_DEVNET_RPC_URL: 'https://solana-devnet.api.onfinality.io/public',
      }),
    ).toEqual([
      'https://solana-devnet.api.onfinality.io/public',
      'https://solana-devnet.gateway.tatum.io',
    ]);

    const env = {
      SOLANA_DEVNET_RPC_URL: 'https://solana-devnet.api.onfinality.io/public',
      SOLANA_DEVNET_RPC_URLS: 'https://solana-devnet.api.onfinality.io/public,https://solana-devnet.gateway.tatum.io',
    } as unknown as Env;

    const failOverFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
      calls.push(`${body.method}@${url}`);
      if (url.includes('onfinality.io')) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32029, message: 'rate limited' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'x-ratelimit-remaining-day': '0' },
        });
      }
      if (body.method === 'getGenesisHash') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: SOLANA_DEVNET_GENESIS_HASH }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { context: { slot: 531_000_000 }, value: { err: null, unitsConsumed: 500 } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    // Assessment #1 (Step 3): OnFinality 429 -> fails over to Tatum -> ALLOW
    const resp1 = await handleDevnetTxAssessmentRoute({
      env,
      body: request,
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_v35_01', keyId: key.kid }), key),
      fetchFn: failOverFetch,
      rpcPoolState: pool,
      nowMs: () => NOW_MS,
    });
    const d1 = (await resp1.json()) as TxAssessmentApiResponse;
    expect(d1.ok).toBe(true);
    expect(d1.receipt.decision).toBe('ALLOW');

    // Assessment #2 (Step 4b final-message reauth 3s later): skips cooled-down OnFinality AND skips cached getGenesisHash -> 1 single RPC call!
    calls.length = 0;
    const resp2 = await handleDevnetTxAssessmentRoute({
      env,
      body: request,
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_v35_02', keyId: key.kid }), key),
      fetchFn: failOverFetch,
      rpcPoolState: pool,
      nowMs: () => NOW_MS + 3_000,
    });
    const d2 = (await resp2.json()) as TxAssessmentApiResponse;
    expect(d2.ok).toBe(true);
    expect(calls).toEqual(['simulateTransaction@https://solana-devnet.gateway.tatum.io/']);

    // Misconfigured mainnet URL anywhere in SOLANA_DEVNET_RPC_URLS fails closed with ZERO network calls
    calls.length = 0;
    const badEnv = {
      SOLANA_DEVNET_RPC_URLS: 'https://solana-devnet.gateway.tatum.io,https://api.mainnet-beta.solana.com',
    } as unknown as Env;
    const respBad = await handleDevnetTxAssessmentRoute({
      env: badEnv,
      body: request,
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_v35_bad', keyId: key.kid }), key),
      fetchFn: failOverFetch,
      rpcPoolState: pool,
      nowMs: () => NOW_MS + 4_000,
    });
    const dBad = (await respBad.json()) as TxAssessmentApiResponse;
    expect(dBad.ok).toBe(false);
    expect(dBad.receipt.decision).toBe('DENY');
    expect(dBad.receipt.reasonCodes).toContain('NON_DEVNET_CLUSTER_FORBIDDEN');
    expect(calls).toEqual([]);
  });
});

/**
 * SENTINEL-3 (Operation Eternal — Second Mind). The guard state used to be read once, before the
 * devnet genesis + simulation RPC await, and reused for the decision that is signed afterwards.
 * These tests change the guard WHILE the simulation call is in flight.
 */
describe('SENTINEL-3: guard state is re-read immediately before the signed decision', () => {
  async function assessWithGuardChangeDuringSimulation(
    change: Partial<DevnetTxGuardState> | null,
    opts: { failSecondRead?: boolean } = {},
  ) {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request } = buildPayoutRequest({ mode: 'STANDARD_95_5' });
    const live: DevnetTxGuardState = {
      killSwitchActive: false,
      activeStopEpoch: 0,
      policyRevision: DEFAULT_DEVNET_TX_POLICY_REVISION,
    };
    const rpc = mockDevnetRpcFetch();
    const rpcMethods: string[] = [];
    let guardReads = 0;
    let signedDecisions = 0;
    const run = handleDevnetTxAssessmentRoute({
      env: { SOLANA_DEVNET_RPC_URL: 'https://api.devnet.solana.com' } as unknown as Env,
      body: request,
      getGuardState: async () => {
        guardReads++;
        if (opts.failSecondRead && guardReads >= 2) throw new Error('guard store unavailable');
        return { ...live };
      },
      signDecision: async (d) => {
        signedDecisions++;
        return signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_s3_01', keyId: key.kid }), key);
      },
      fetchFn: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const method = String((JSON.parse(String(init?.body)) as { method?: string }).method);
        rpcMethods.push(method);
        const res = await rpc(input, init);
        // The change lands after the simulation request left and before its result is used.
        if (method === 'simulateTransaction' && change) Object.assign(live, change);
        return res;
      }) as typeof fetch,
      nowMs: () => NOW_MS,
    });
    return { run, key, state: () => ({ guardReads, signedDecisions, rpcMethods }) };
  }

  it('kill switch activated during simulation -> signed DENY KILL_SWITCH_ACTIVE, never a stale ALLOW', async () => {
    const t = await assessWithGuardChangeDuringSimulation({ killSwitchActive: true });
    const data = (await (await t.run).json()) as TxAssessmentApiResponse;
    expect(t.state().rpcMethods).toContain('simulateTransaction');
    expect(data.receipt.decision).toBe('DENY');
    expect(data.ok).toBe(false);
    expect(data.receipt.reasonCodes).toContain('KILL_SWITCH_ACTIVE');
    expect(t.state().guardReads).toBe(2);
  });

  it('STOP epoch advanced during simulation -> signed DENY STALE_STOP_EPOCH carrying the live epoch', async () => {
    const t = await assessWithGuardChangeDuringSimulation({ activeStopEpoch: 1 });
    const data = (await (await t.run).json()) as TxAssessmentApiResponse;
    expect(data.receipt.decision).toBe('DENY');
    expect(data.receipt.reasonCodes).toContain('STALE_STOP_EPOCH');
    expect(data.receipt.stopEpoch).toBe(1);
  });

  it('unchanged guard -> ALLOW as before, guard read exactly twice (before and after the RPC await)', async () => {
    const t = await assessWithGuardChangeDuringSimulation(null);
    const data = (await (await t.run).json()) as TxAssessmentApiResponse;
    expect(data.receipt.decision).toBe('ALLOW');
    expect(data.ok).toBe(true);
    expect(t.state().guardReads).toBe(2);
    expect(t.state().signedDecisions).toBe(1);
  });

  it('guard store failing on the re-read -> no receipt is signed at all (fail closed)', async () => {
    const t = await assessWithGuardChangeDuringSimulation(null, { failSecondRead: true });
    let threw = false;
    try {
      await t.run;
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(t.state().signedDecisions).toBe(0);
  });
});
