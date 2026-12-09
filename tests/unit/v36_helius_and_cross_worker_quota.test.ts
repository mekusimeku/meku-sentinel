/**
 * V36: Helius `?api-key=` dedicated-quota auth compatibility, primary `SOLANA_DEVNET_RPC_URL` precedence,
 * durable DO genesis cache cold-start elimination, and `x-sentinel-rpc-usage` cross-Worker quota telemetry.
 */
import { describe, expect, it } from 'vitest';
import { SOLANA_DEVNET_GENESIS_HASH, base64UrlDecode, type DevnetTxAssessmentDecision } from '@sentinel/contracts';
import { buildDevnetTxReceipt, generateSigningKey, signDevnetTxReceipt } from '@sentinel/receipts';
import { verifyDevnetTxReceiptForAction } from '@sentinel/client';
import {
  DEVNET_RPC_FAILURE_HEADER,
  DEVNET_RPC_USAGE_HEADER,
  handleDevnetTxAssessmentRoute,
  resolveDevnetRpcCandidateUrls,
} from '../../apps/worker/src/devnet-tx-route';
import { createDevnetTxRpcPoolState } from '@sentinel/evidence';
import type { Env } from '../../apps/worker/src/env';
import { NOW_MS, POLICY_REVISION, buildPayoutRequest, headerDump, type TxAssessmentApiResponse } from './fable_second_mind_support';

const HELIUS_KEY = 'helius-key-not-real-a1b2c3d4-e5f6-7890-abcd';

describe('V36 Helius dedicated-quota auth, durable DO genesis cache & cross-Worker quota telemetry', () => {
  it('V36-S01 places SOLANA_DEVNET_RPC_URL ahead of SOLANA_DEVNET_RPC_URLS fallbacks and binds Helius ?api-key= ONLY to Helius (never leaking to OnFinality/Tatum on failover)', async () => {
    expect(
      resolveDevnetRpcCandidateUrls({
        SOLANA_DEVNET_RPC_URL: 'https://devnet.helius-rpc.com',
        SOLANA_DEVNET_RPC_URLS: 'https://solana-devnet.api.onfinality.io/public,https://solana-devnet.gateway.tatum.io',
      }),
    ).toEqual([
      'https://devnet.helius-rpc.com',
      'https://solana-devnet.api.onfinality.io/public',
      'https://solana-devnet.gateway.tatum.io',
    ]);

    expect(
      resolveDevnetRpcCandidateUrls({
        SOLANA_DEVNET_EXEC_RPC_URL: `https://devnet.helius-rpc.com/?api-key=${HELIUS_KEY}`,
        SOLANA_DEVNET_RPC_URL: 'https://solana-devnet.api.onfinality.io/public',
        SOLANA_DEVNET_RPC_URLS: 'https://solana-devnet.api.onfinality.io/public,https://solana-devnet.gateway.tatum.io',
      }),
    ).toEqual([
      `https://devnet.helius-rpc.com/?api-key=${HELIUS_KEY}`,
      'https://solana-devnet.api.onfinality.io/public',
      'https://solana-devnet.gateway.tatum.io',
    ]);

    const { key } = await generateSigningKey('live', NOW_MS);
    const { request, messageBytes } = buildPayoutRequest();
    const seenUrls: string[] = [];
    const seenHeaders: Array<Record<string, string>> = [];

    // Case A: Helius succeeds with automatic ?api-key= query binding
    const respOk = await handleDevnetTxAssessmentRoute({
      env: {
        SOLANA_DEVNET_RPC_URL: 'https://devnet.helius-rpc.com',
        SOLANA_DEVNET_RPC_URLS: 'https://solana-devnet.api.onfinality.io/public,https://solana-devnet.gateway.tatum.io',
        SOLANA_DEVNET_RPC_API_KEY: HELIUS_KEY,
        SENTINEL_DEVNET_GENESIS_CACHE_TTL_MS: '3600000',
      } as unknown as Env,
      body: request,
      callerKind: 'api_key',
      rpcPoolState: createDevnetTxRpcPoolState(),
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: POLICY_REVISION }),
      signDecision: async (d: DevnetTxAssessmentDecision) =>
        signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_v36_helius_ok', keyId: key.kid }), key),
      fetchFn: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const u = String(input);
        seenUrls.push(u);
        const h: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          h[k.toLowerCase()] = v;
        });
        seenHeaders.push(h);
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        const result =
          parsed.method === 'getGenesisHash'
            ? SOLANA_DEVNET_GENESIS_HASH
            : { context: { slot: 531_100_000 }, value: { err: null, unitsConsumed: 450 } };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      nowMs: () => NOW_MS,
    });

    const bodyText = await respOk.text();
    const dataOk = JSON.parse(bodyText) as TxAssessmentApiResponse;
    expect(dataOk.ok).toBe(true);
    expect(dataOk.receipt.decision).toBe('ALLOW');
    expect(seenUrls).toHaveLength(2);
    for (const u of seenUrls) {
      expect(u).toBe(`https://devnet.helius-rpc.com/?api-key=${HELIUS_KEY}`);
    }
    for (const h of seenHeaders) {
      expect(h['x-api-key']).toBeUndefined();
    }
    expect(bodyText).not.toContain(HELIUS_KEY);
    expect(headerDump(respOk)).not.toContain(HELIUS_KEY);
    const usageHdr = respOk.headers.get(DEVNET_RPC_USAGE_HEADER);
    expect(usageHdr).toContain('host=devnet.helius-rpc.com;calls=2;genesis_cached=0;');
    expect(usageHdr).toContain(';key=1');

    const verified = await verifyDevnetTxReceiptForAction({
      receipt: dataOk.receipt,
      signatureBase64: dataOk.signature,
      publicKeyJwkOrBytes: base64UrlDecode(key.publicX),
      expectedTxMessageBytes: messageBytes,
      expectedStopEpoch: 0,
      nowMs: NOW_MS + 1_000,
    });
    expect(verified.proceed).toBe(true);

    // Case B: Embedded secret SOLANA_DEVNET_RPC_URL="https://devnet.helius-rpc.com/?api-key=..." fails with 503 -> fails over to OnFinality WITHOUT leaking key!
    const failoverUrls: string[] = [];
    const failoverHeaders: Array<Record<string, string>> = [];
    const respFailover = await handleDevnetTxAssessmentRoute({
      env: {
        SOLANA_DEVNET_RPC_URL: `https://devnet.helius-rpc.com/?api-key=${HELIUS_KEY}`,
        SOLANA_DEVNET_RPC_URLS: 'https://solana-devnet.api.onfinality.io/public,https://solana-devnet.gateway.tatum.io',
      } as unknown as Env,
      body: request,
      callerKind: 'api_key',
      rpcPoolState: createDevnetTxRpcPoolState(),
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: POLICY_REVISION }),
      signDecision: async (d: DevnetTxAssessmentDecision) =>
        signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_v36_failover', keyId: key.kid }), key),
      fetchFn: async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const u = String(input);
        failoverUrls.push(u);
        const h: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          h[k.toLowerCase()] = v;
        });
        failoverHeaders.push(h);
        if (u.includes('helius-rpc.com')) {
          return new Response(`upstream unavailable for ${HELIUS_KEY}`, { status: 503 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        const result =
          parsed.method === 'getGenesisHash'
            ? SOLANA_DEVNET_GENESIS_HASH
            : { context: { slot: 531_100_050 }, value: { err: null, unitsConsumed: 460 } };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-ratelimit-remaining-day': '800', 'x-ratelimit-remaining-sec': '1' },
        });
      },
      nowMs: () => NOW_MS,
    });

    const failoverText = await respFailover.text();
    const failoverData = JSON.parse(failoverText) as TxAssessmentApiResponse;
    expect(failoverData.ok).toBe(true);
    expect(failoverUrls[0]).toBe(`https://devnet.helius-rpc.com/?api-key=${HELIUS_KEY}`);
    expect(failoverUrls[1]).toBe('https://solana-devnet.api.onfinality.io/public');
    expect(failoverUrls[2]).toBe('https://solana-devnet.api.onfinality.io/public');
    // Secondary fallback calls NEVER carry the Helius key in URL or headers!
    for (const i of [1, 2]) {
      expect(failoverUrls[i]).not.toContain(HELIUS_KEY);
      expect(JSON.stringify(failoverHeaders[i])).not.toContain(HELIUS_KEY);
    }
    expect(failoverText).not.toContain(HELIUS_KEY);
    expect(headerDump(respFailover)).not.toContain(HELIUS_KEY);
    const failoverUsage = respFailover.headers.get(DEVNET_RPC_USAGE_HEADER);
    expect(failoverUsage).toContain('host=solana-devnet.api.onfinality.io;calls=2;');
    expect(failoverUsage).toContain('cooled=devnet.helius-rpc.com');
    expect(failoverUsage).toContain(';key=0');
  });

  it('V36-S02 durable DO genesis cache eliminates cold-start getGenesisHash calls across isolate evictions and omits x-sentinel-rpc-usage for guest sessions', async () => {
    const { key } = await generateSigningKey('live', NOW_MS);
    const { request } = buildPayoutRequest();
    const durableMap: Record<string, number> = {};
    const methodsCold: string[] = [];

    // Isolate #1 (cold DO): verifies getGenesisHash + simulateTransaction, writes durableMap
    const r1 = await handleDevnetTxAssessmentRoute({
      env: {
        SOLANA_DEVNET_RPC_URL: 'https://solana-devnet.gateway.tatum.io',
        SENTINEL_DEVNET_GENESIS_CACHE_TTL_MS: '3600000',
      } as unknown as Env,
      body: request,
      callerKind: 'api_key',
      rpcPoolState: createDevnetTxRpcPoolState(),
      readDurableGenesisCache: async () => ({ ...durableMap }),
      writeDurableGenesisVerified: async (cleanUrl, untilMs) => {
        durableMap[cleanUrl] = untilMs;
      },
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_v36_cold1', keyId: key.kid }), key),
      fetchFn: async (_u: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        methodsCold.push(parsed.method);
        const result =
          parsed.method === 'getGenesisHash'
            ? SOLANA_DEVNET_GENESIS_HASH
            : { context: { slot: 531_100_100 }, value: { err: null, unitsConsumed: 450 } };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }), { status: 200 });
      },
      nowMs: () => NOW_MS,
    });
    expect(((await r1.json()) as TxAssessmentApiResponse).ok).toBe(true);
    expect(methodsCold).toEqual(['getGenesisHash', 'simulateTransaction']);
    expect(durableMap['https://solana-devnet.gateway.tatum.io/']).toBe(NOW_MS + 3_600_000);

    // Isolate #2 (brand-new in-memory pool after 10 min idle eviction, reading durableMap) + guest session callerKind:
    // 0 getGenesisHash calls (only 1 simulateTransaction call!) AND guest session receives NO x-sentinel-rpc-usage header!
    const methodsAfterEviction: string[] = [];
    const r2 = await handleDevnetTxAssessmentRoute({
      env: {
        SOLANA_DEVNET_RPC_URL: 'https://solana-devnet.gateway.tatum.io',
        SENTINEL_DEVNET_GENESIS_CACHE_TTL_MS: '3600000',
      } as unknown as Env,
      body: request,
      callerKind: 'session',
      rpcPoolState: createDevnetTxRpcPoolState(), // fresh isolate memory!
      readDurableGenesisCache: async () => ({ ...durableMap }),
      getGuardState: async () => ({ killSwitchActive: false, activeStopEpoch: 0, policyRevision: POLICY_REVISION }),
      signDecision: async (d) => signDevnetTxReceipt(buildDevnetTxReceipt(d, { receiptId: 'dtx_v36_cold2', keyId: key.kid }), key),
      fetchFn: async (_u: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        methodsAfterEviction.push(parsed.method);
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { context: { slot: 531_100_200 }, value: { err: null, unitsConsumed: 450 } },
          }),
          { status: 200 },
        );
      },
      nowMs: () => NOW_MS + 30_000,
    });
    expect(((await r2.json()) as TxAssessmentApiResponse).ok).toBe(true);
    expect(methodsAfterEviction).toEqual(['simulateTransaction']);
    expect(r2.headers.get(DEVNET_RPC_USAGE_HEADER)).toBeNull();
    expect(r2.headers.get(DEVNET_RPC_FAILURE_HEADER)).toBeNull();
  });
});
