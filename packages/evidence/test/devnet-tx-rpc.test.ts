/**
 * Unit & adversarial tests for pure Web-Standards Solana devnet JSON-RPC verifier & simulator.
 * Zero live network calls, zero CoinGecko calls (`coinGeckoUsed: false`), pure injected fetch mocks.
 */
import { describe, expect, it } from 'vitest';
import {
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MAINNET_GENESIS_HASH,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  base58Decode,
  base58Encode,
  decodeBase64Strict,
  encodeBase64,
} from '@sentinel/contracts';
import {
  createDevnetTxRpcPoolState,
  validateDevnetRpcUrl,
  verifyDevnetGenesisAndSimulateTx,
  wrapUnsignedSolanaTransaction,
} from '@sentinel/evidence';

function makePubkey(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = ((seed * 37 + i * 19 + 7) & 0xff) || 1;
  return base58Encode(b);
}

const FEE_PAYER = makePubkey(1);
const HUMAN_WALLET = makePubkey(2);
const FEE_TREASURY = makePubkey(3);
const OTHER_PAYER = makePubkey(4);
const RECENT_BLOCKHASH = makePubkey(88);
const utf8 = new TextEncoder();

function systemTransferData(lamports: bigint): Uint8Array {
  const buf = new Uint8Array(12);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 2, true);
  dv.setBigUint64(4, lamports, true);
  return buf;
}

function buildValidLegacyMessage(): Uint8Array {
  const keys = [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID];
  const ix1 = systemTransferData(950_000n);
  const ix2 = systemTransferData(50_000n);
  const memo = utf8.encode('meku:task-1:corr-1');
  const out: number[] = [
    1, 0, 2,
    keys.length,
    ...keys.flatMap((k) => [...base58Decode(k)]),
    ...base58Decode(RECENT_BLOCKHASH),
    3,
    3, 2, 0, 1, ix1.length, ...ix1,
    3, 2, 0, 2, ix2.length, ...ix2,
    4, 0, memo.length, ...memo,
  ];
  return Uint8Array.from(out);
}

function buildValidV0Message(): Uint8Array {
  const legacy = buildValidLegacyMessage();
  const v0 = new Uint8Array(1 + legacy.length + 1);
  v0[0] = 0x80; // version 0 prefix
  v0.set(legacy, 1);
  v0[v0.length - 1] = 0; // 0 address table lookups
  return v0;
}

function jsonResp(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('validateDevnetRpcUrl (fail-closed SSRF & mainnet isolation)', () => {
  it('accepts valid HTTPS devnet RPC endpoints', () => {
    expect(validateDevnetRpcUrl('https://api.devnet.solana.com')).toEqual({
      ok: true,
      url: 'https://api.devnet.solana.com/',
      hostname: 'api.devnet.solana.com',
    });
    expect(validateDevnetRpcUrl('https://devnet.helius-rpc.com/?api-key=devnet')).toEqual({
      ok: true,
      url: 'https://devnet.helius-rpc.com/?api-key=devnet',
      hostname: 'devnet.helius-rpc.com',
    });
  });

  it('rejects non-HTTPS URLs by default, including http://127.0.0.1 and http://localhost', () => {
    for (const url of [
      'http://api.devnet.solana.com',
      'http://127.0.0.1:8899',
      'http://localhost:8899',
      'ws://api.devnet.solana.com',
      'wss://api.devnet.solana.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ]) {
      const r = validateDevnetRpcUrl(url);
      expect(r.ok, url).toBe(false);
    }
  });

  it('permits http://127.0.0.1 and http://localhost ONLY when allowInsecureLocalhost is explicitly true', () => {
    expect(validateDevnetRpcUrl('http://127.0.0.1:8899', { allowInsecureLocalhost: true }).ok).toBe(true);
    expect(validateDevnetRpcUrl('http://localhost:8899', { allowInsecureLocalhost: true }).ok).toBe(true);
    // Non-loopback HTTP still rejected even in test mode
    expect(validateDevnetRpcUrl('http://api.devnet.solana.com', { allowInsecureLocalhost: true }).ok).toBe(false);
    expect(validateDevnetRpcUrl('http://169.254.169.254/latest/meta-data', { allowInsecureLocalhost: true }).ok).toBe(false);
  });

  it('rejects known mainnet, testnet, CoinGecko hosts and mainnet URL paths fail-closed', () => {
    for (const url of [
      'https://api.mainnet-beta.solana.com',
      'https://API.MAINNET-BETA.SOLANA.COM/',
      'https://api.mainnet-beta.solana.com.',
      'https://api.testnet.solana.com',
      'https://mainnet.helius-rpc.com',
      'https://solana-mainnet.g.alchemy.com/v2/demo',
      'https://solana-rpc.publicnode.com',
      'https://solana.api.onfinality.io/public',
      'https://endpoints.omniatech.io/v1/sol/mainnet/public',
      'https://rpc.ankr.com/solana',
      'https://custom-rpc.example.com/mainnet/v1',
      'https://custom-rpc.example.com/?cluster=mainnet-beta',
      'https://pro-api.coingecko.com/api/v3',
      'https://api.coingecko.com/api/v3',
    ]) {
      const r = validateDevnetRpcUrl(url);
      expect(r.ok, url).toBe(false);
      if (!r.ok && !url.endsWith('.')) {
        expect(r.code, url).toBe('NON_DEVNET_CLUSTER_FORBIDDEN');
      }
    }
  });

  it('rejects credentials in URL, fragments, non-standard HTTPS ports, private IPs and metadata IPs', () => {
    for (const url of [
      '',
      'not a url',
      'https://user:pass@api.devnet.solana.com',
      'https://api.devnet.solana.com/#frag',
      'https://api.devnet.solana.com:8443',
      'https://127.0.0.1',
      'https://169.254.169.254',
      'https://10.0.0.1',
      'https://192.168.1.1',
      'https://[::1]',
      'https://metadata.internal',
      'https://api.devnet.solana.com/path with space',
    ]) {
      expect(validateDevnetRpcUrl(url).ok, url).toBe(false);
    }
  });
});

describe('wrapUnsignedSolanaTransaction', () => {
  it('prepends 1-byte signature count (0x01) + 64 zero bytes + exact message bytes', () => {
    const msg = buildValidLegacyMessage();
    const wire = wrapUnsignedSolanaTransaction(msg, 1);
    expect(wire.length).toBe(1 + 64 + msg.length);
    expect(wire[0]).toBe(1);
    expect(wire.slice(1, 65).every((b) => b === 0)).toBe(true);
    expect(wire.slice(65)).toEqual(msg);
  });

  it('rejects empty/oversized message or invalid signature counts', () => {
    expect(() => wrapUnsignedSolanaTransaction(new Uint8Array(0), 1)).toThrow();
    expect(() => wrapUnsignedSolanaTransaction(new Uint8Array(1233), 1)).toThrow();
    expect(() => wrapUnsignedSolanaTransaction(buildValidLegacyMessage(), 0)).toThrow();
    expect(() => wrapUnsignedSolanaTransaction(buildValidLegacyMessage(), 17)).toThrow();
  });
});

describe('verifyDevnetGenesisAndSimulateTx', () => {
  it('verifies devnet genesis hash, wraps unsigned wire tx, simulates with exact options, and makes zero CoinGecko calls', async () => {
    const msg = buildValidLegacyMessage();
    const msgB64 = encodeBase64(msg);
    const seenCalls: Array<{ url: string; method: string; params: unknown[]; redirect?: RequestRedirect }> = [];

    const fetchFn: typeof fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: unknown[] };
      seenCalls.push({ url: String(input), method: body.method, params: body.params, redirect: init?.redirect });
      if (body.method === 'getGenesisHash') {
        return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_DEVNET_GENESIS_HASH });
      }
      if (body.method === 'simulateTransaction') {
        return jsonResp({
          jsonrpc: '2.0',
          id: body.id,
          result: { context: { slot: 350_000_123 }, value: { err: null, logs: ['Program 11111111111111111111111111111111 success'], unitsConsumed: 450 } },
        });
      }
      throw new Error(`unexpected RPC method: ${body.method}`);
    };

    const res = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: msgB64,
      feePayer: FEE_PAYER,
      fetchFn,
      timeoutMs: 3000,
    });

    expect(res).toEqual({
      ok: true,
      observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
      simulatedOk: true,
      simulationError: null,
      unitsConsumed: 450,
      coinGeckoUsed: false,
      errorCode: null,
    });

    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]!.method).toBe('getGenesisHash');
    expect(seenCalls[0]!.redirect).toBe('manual');
    expect(seenCalls[1]!.method).toBe('simulateTransaction');
    expect(seenCalls[1]!.redirect).toBe('manual');
    expect(seenCalls.some((c) => c.method.toLowerCase().includes('send'))).toBe(false);
    expect(seenCalls.some((c) => c.url.includes('coingecko'))).toBe(false);

    // Verify exact unsigned wire transaction format passed to simulateTransaction
    const simTxBase64 = seenCalls[1]!.params[0] as string;
    const simOpts = seenCalls[1]!.params[1] as Record<string, unknown>;
    expect(simOpts).toEqual({
      encoding: 'base64',
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: 'processed',
    });
    const decodedTx = decodeBase64Strict(simTxBase64);
    expect(decodedTx).not.toBeNull();
    expect(decodedTx![0]).toBe(1);
    expect(decodedTx!.slice(1, 65).every((b) => b === 0)).toBe(true);
    expect(decodedTx!.slice(65)).toEqual(msg);
  });

  it('supports Versioned v0 messages cleanly', async () => {
    const msg = buildValidV0Message();
    const fetchFn: typeof fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
      if (body.method === 'getGenesisHash') {
        return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_DEVNET_GENESIS_HASH });
      }
      return jsonResp({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 10 }, value: { err: null, unitsConsumed: 600 } } });
    };

    const res = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: encodeBase64(msg),
      feePayer: FEE_PAYER,
      fetchFn,
    });
    expect(res.ok).toBe(true);
    expect(res.unitsConsumed).toBe(600);
    expect(res.coinGeckoUsed).toBe(false);
  });

  it('fails closed with NON_DEVNET_CLUSTER_FORBIDDEN when RPC returns mainnet genesis hash and NEVER calls simulateTransaction', async () => {
    const methods: string[] = [];
    const fetchFn: typeof fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
      methods.push(body.method);
      return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_MAINNET_GENESIS_HASH });
    };

    const res = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: encodeBase64(buildValidLegacyMessage()),
      feePayer: FEE_PAYER,
      fetchFn,
    });

    expect(res.ok).toBe(false);
    expect(res.observedGenesisHash).toBe(SOLANA_MAINNET_GENESIS_HASH);
    expect(res.simulatedOk).toBe(false);
    expect(res.simulationError).toBe('NON_DEVNET_CLUSTER_FORBIDDEN');
    expect(res.errorCode).toBe('NON_DEVNET_CLUSTER_FORBIDDEN');
    expect(res.coinGeckoUsed).toBe(false);
    expect(methods).toEqual(['getGenesisHash']);
  });

  it('rejects mainnet RPC URL BEFORE making any network call', async () => {
    let called = 0;
    const fetchFn: typeof fetch = async () => {
      called++;
      throw new Error('should not be called');
    };

    const res = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.mainnet-beta.solana.com',
      serializedMessageBase64: encodeBase64(buildValidLegacyMessage()),
      feePayer: FEE_PAYER,
      fetchFn,
    });

    expect(called).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('NON_DEVNET_CLUSTER_FORBIDDEN');
    expect(res.coinGeckoUsed).toBe(false);
  });

  it('fails closed with DEVNET_SIMULATION_FAILED when simulateTransaction returns err != null', async () => {
    const fetchFn: typeof fetch = async (_u, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
      if (body.method === 'getGenesisHash') {
        return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_DEVNET_GENESIS_HASH });
      }
      return jsonResp({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          context: { slot: 350_000_200 },
          value: { err: { InstructionError: [0, { Custom: 1 }] }, unitsConsumed: 120 },
        },
      });
    };

    const res = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: encodeBase64(buildValidLegacyMessage()),
      feePayer: FEE_PAYER,
      fetchFn,
    });

    expect(res.ok).toBe(false);
    expect(res.observedGenesisHash).toBe(SOLANA_DEVNET_GENESIS_HASH);
    expect(res.simulatedOk).toBe(false);
    expect(res.errorCode).toBe('DEVNET_SIMULATION_FAILED');
    expect(res.simulationError).toContain('InstructionError');
    expect(res.unitsConsumed).toBe(120);
    expect(res.coinGeckoUsed).toBe(false);
  });

  it('rejects feePayer mismatch and malformed message bytes before network I/O', async () => {
    let called = 0;
    const fetchFn: typeof fetch = async () => {
      called++;
      throw new Error('should not be called');
    };

    const wrongPayer = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: encodeBase64(buildValidLegacyMessage()),
      feePayer: OTHER_PAYER,
      fetchFn,
    });
    expect(wrongPayer.ok).toBe(false);
    expect(wrongPayer.errorCode).toBe('FEE_PAYER_MISMATCH');

    const badMsg = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: encodeBase64(new Uint8Array([1, 2, 3])),
      feePayer: FEE_PAYER,
      fetchFn,
    });
    expect(badMsg.ok).toBe(false);
    expect(badMsg.errorCode).toBe('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
    expect(called).toBe(0);
  });

  it('rejects HTTP redirects, oversized RPC responses, malformed simulation envelopes, and timeouts fail-closed', async () => {
    const msgB64 = encodeBase64(buildValidLegacyMessage());

    // Redirect (302) rejected
    const redir = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: msgB64,
      fetchFn: async () => new Response(null, { status: 302, headers: { location: 'https://api.mainnet-beta.solana.com' } }),
    });
    expect(redir.ok).toBe(false);
    expect(redir.simulationError).toBe('GENESIS_RPC_HTTP_302');

    // Oversized body rejected
    const huge = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: msgB64,
      maxBodyBytes: 1024,
      fetchFn: async () => jsonResp({ jsonrpc: '2.0', id: 1, result: 'x'.repeat(2048) }),
    });
    expect(huge.ok).toBe(false);
    expect(huge.simulationError).toBe('GENESIS_RPC_RESPONSE_TOO_LARGE');

    // Missing `err` property in simulation value rejected fail-closed
    const missingErr = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: msgB64,
      fetchFn: async (_u: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        if (body.method === 'getGenesisHash') {
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_DEVNET_GENESIS_HASH });
        }
        return jsonResp({ jsonrpc: '2.0', id: body.id, result: { context: { slot: 1 }, value: {} } });
      },
    });
    expect(missingErr.ok).toBe(false);
    expect(missingErr.errorCode).toBe('DEVNET_SIMULATION_FAILED');

    // Timeout aborts cleanly
    const timedOut = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://api.devnet.solana.com',
      serializedMessageBase64: msgB64,
      timeoutMs: 100,
      fetchFn: (_u: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.simulationError).toBe('GENESIS_RPC_TIMEOUT');
  });

  it('rejects forbidden Pocket / POKT / Grove RPC hosts fail-closed before network I/O', () => {
    for (const url of [
      'https://solana-devnet.pokt.network',
      'https://solana-devnet.rpc.grove.city/v1/abc',
      'https://devnet.pocket.network',
    ]) {
      const r = validateDevnetRpcUrl(url);
      expect(r.ok, url).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe('INVALID_RPC_URL');
        expect(r.reason).toBe('FORBIDDEN_RPC_PROVIDER');
      }
    }
  });

  it('fails over across multi-provider rpcUrls on HTTP 429 / daily-limit / RPC -32029, caches verified Devnet genesis, and halts fail-closed on mainnet genesis or simulation err', async () => {
    const msgB64 = encodeBase64(buildValidLegacyMessage());
    const pool = createDevnetTxRpcPoolState();
    const calls: string[] = [];

    // 1. Primary (OnFinality) returns HTTP 429 with x-ratelimit-remaining-day: 0 -> immediate failover to Tatum + genesis cache
    const res1 = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://solana-devnet.api.onfinality.io/public',
      rpcUrls: [
        'https://solana-devnet.api.onfinality.io/public',
        'https://solana-devnet.gateway.tatum.io',
      ],
      serializedMessageBase64: msgB64,
      feePayer: FEE_PAYER,
      rpcPoolState: pool,
      genesisCacheTtlMs: 300_000,
      nowMs: 1_000_000,
      fetchFn: async (u: string | URL | Request, init?: RequestInit) => {
        const url = String(u);
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        calls.push(`${body.method}@${url}`);
        if (url.includes('onfinality.io')) {
          return jsonResp(
            { jsonrpc: '2.0', id: body.id, error: { code: -32029, message: 'Too Many Requests' } },
            429,
            { 'x-ratelimit-remaining-day': '0' },
          );
        }
        if (body.method === 'getGenesisHash') {
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_DEVNET_GENESIS_HASH });
        }
        return jsonResp({
          jsonrpc: '2.0',
          id: body.id,
          result: { context: { slot: 530_999_001 }, value: { err: null, unitsConsumed: 520 } },
        });
      },
    });
    expect(res1.ok).toBe(true);
    expect(res1.unitsConsumed).toBe(520);
    expect(calls).toEqual([
      'getGenesisHash@https://solana-devnet.api.onfinality.io/public',
      'getGenesisHash@https://solana-devnet.gateway.tatum.io/',
      'simulateTransaction@https://solana-devnet.gateway.tatum.io/',
    ]);

    // 2. Subsequent reauthorization call within 5 min skips cooled-down OnFinality AND skips cached getGenesisHash -> 1 single simulateTransaction call!
    calls.length = 0;
    const res2 = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://solana-devnet.api.onfinality.io/public',
      rpcUrls: [
        'https://solana-devnet.api.onfinality.io/public',
        'https://solana-devnet.gateway.tatum.io',
      ],
      serializedMessageBase64: msgB64,
      feePayer: FEE_PAYER,
      rpcPoolState: pool,
      genesisCacheTtlMs: 300_000,
      nowMs: 1_005_000,
      fetchFn: async (u: string | URL | Request, init?: RequestInit) => {
        const url = String(u);
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        calls.push(`${body.method}@${url}`);
        return jsonResp({
          jsonrpc: '2.0',
          id: body.id,
          result: { context: { slot: 530_999_010 }, value: { err: null, unitsConsumed: 610 } },
        });
      },
    });
    expect(res2.ok).toBe(true);
    expect(res2.unitsConsumed).toBe(610);
    expect(calls).toEqual(['simulateTransaction@https://solana-devnet.gateway.tatum.io/']);

    // 3. NEVER fails over past a provider that returns mainnet genesis hash
    const mainnetClusterCalls: string[] = [];
    const mainnetFail = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://solana-devnet.api.onfinality.io/public',
      rpcUrls: [
        'https://solana-devnet.api.onfinality.io/public',
        'https://solana-devnet.gateway.tatum.io',
      ],
      serializedMessageBase64: msgB64,
      feePayer: FEE_PAYER,
      fetchFn: async (u: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        mainnetClusterCalls.push(`${body.method}@${String(u)}`);
        return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_MAINNET_GENESIS_HASH });
      },
    });
    expect(mainnetFail.ok).toBe(false);
    expect(mainnetFail.errorCode).toBe('NON_DEVNET_CLUSTER_FORBIDDEN');
    expect(mainnetClusterCalls).toEqual(['getGenesisHash@https://solana-devnet.api.onfinality.io/public']);

    // 4. Trailing-dot mainnet and POKT/Grove classification precedence
    const trailingMainnet = validateDevnetRpcUrl('https://api.mainnet-beta.solana.com.');
    expect(trailingMainnet).toEqual({
      ok: false,
      code: 'NON_DEVNET_CLUSTER_FORBIDDEN',
      reason: 'MAINNET_RPC_URL_FORBIDDEN',
    });
    const trailingPokt = validateDevnetRpcUrl('https://solana-devnet.pokt.network.');
    expect(trailingPokt).toEqual({
      ok: false,
      code: 'INVALID_RPC_URL',
      reason: 'FORBIDDEN_RPC_PROVIDER',
    });

    // 5. Cross-isolate 1-RPS collision (429 with x-ratelimit-remaining-day > 0 and x-ratelimit-remaining-sec === 0) paces and succeeds on OnFinality with 0 Tatum calls
    const rpsPool = createDevnetTxRpcPoolState();
    let ofAttempts = 0;
    let tatumTouched = 0;
    const rpsRes = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: 'https://solana-devnet.api.onfinality.io/public',
      rpcUrls: [
        'https://solana-devnet.api.onfinality.io/public',
        'https://solana-devnet.gateway.tatum.io',
      ],
      serializedMessageBase64: msgB64,
      feePayer: FEE_PAYER,
      rpcPoolState: rpsPool,
      genesisCacheTtlMs: 300_000,
      fetchFn: async (u: string | URL | Request, init?: RequestInit) => {
        const url = String(u);
        if (url.includes('tatum.io')) {
          tatumTouched++;
          throw new Error('must not spill onto Tatum during 1-RPS pacing');
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        ofAttempts++;
        if (ofAttempts === 1) {
          return jsonResp(
            { jsonrpc: '2.0', id: body.id, error: { code: -32029, message: 'Too Many Requests' } },
            429,
            { 'x-ratelimit-remaining-day': '997', 'x-ratelimit-remaining-sec': '0' },
          );
        }
        if (body.method === 'getGenesisHash') {
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: SOLANA_DEVNET_GENESIS_HASH });
        }
        return jsonResp({
          jsonrpc: '2.0',
          id: body.id,
          result: { context: { slot: 531_010_000 }, value: { err: null, unitsConsumed: 480 } },
        });
      },
    });
    expect(rpsRes.ok).toBe(true);
    expect(tatumTouched).toBe(0);
    expect(ofAttempts).toBe(3);
  });
});
