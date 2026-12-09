/**
 * D-07 (SENTINEL): optional authenticated devnet RPC access. FIXTURE tests only: an injected fetch stands in for the
 * provider, an injected sleep stands in for the retry wait. No network, no real provider, no real key.
 *
 *  - RPC-AUTH-01..05: the key header goes only to the exact https host of the configured URL: never to a look-alike
 *    host, never on a redirect, never over http or to a loopback host; a malformed key or header name attaches nothing.
 *  - RPC-AUTH-06..09: HTTP 429 with a short or absent Retry-After is retried once with the byte-identical request;
 *    402 / 403 / 5xx / timeouts / network errors are never retried; the retry stays inside the deadline.
 *  - RPC-AUTH-10..12: the failure detail carries status + host + method and nothing else; the key never appears in a
 *    result, a failure detail or a console line, even when the provider echoes it.
 */
import { describe, expect, it } from 'vitest';
import {
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  base58Decode,
  base58Encode,
  encodeBase64,
} from '@sentinel/contracts';
import {
  DEVNET_RPC_API_KEY_DEFAULT_HEADER,
  DEVNET_RPC_DEFAULT_RETRY_DELAY_MS,
  DEVNET_RPC_MAX_RATE_LIMIT_RETRIES,
  DEVNET_RPC_MAX_RETRY_AFTER_MS,
  bindDevnetRpcApiKey,
  classifyDevnetRpcRetryAfter,
  formatDevnetRpcFailureDetail,
  verifyDevnetGenesisAndSimulateTx,
  type DevnetRpcFailureDetail,
} from '@sentinel/evidence';

const RPC_HOST = 'rpc-gateway.devnet-provider.example';
const RPC_URL = `https://${RPC_HOST}`;
/** Obvious placeholder (the repository's secret scan exempts values that contain "not-real"). */
const RPC_KEY = 'rpc-key-not-real-0123456789abcdef';

function makePubkey(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = ((seed * 41 + i * 29 + 5) & 0xff) || 1;
  return base58Encode(b);
}

const FEE_PAYER = makePubkey(11);
const HUMAN_WALLET = makePubkey(12);
const FEE_TREASURY = makePubkey(13);
const RECENT_BLOCKHASH = makePubkey(14);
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
  return Uint8Array.from([
    1, 0, 2,
    keys.length,
    ...keys.flatMap((k) => [...base58Decode(k)]),
    ...base58Decode(RECENT_BLOCKHASH),
    3,
    3, 2, 0, 1, ix1.length, ...ix1,
    3, 2, 0, 2, ix2.length, ...ix2,
    4, 0, memo.length, ...memo,
  ]);
}

const MSG_B64 = encodeBase64(buildValidLegacyMessage());

interface SeenCall {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
}

function headersOf(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function record(seen: SeenCall[], input: string | URL | Request, init: RequestInit | undefined): { id: number; method: string } {
  const bodyText = String(init?.body ?? '{}');
  const parsed = JSON.parse(bodyText) as { id: number; method: string };
  seen.push({ url: String(input), method: parsed.method, body: bodyText, headers: headersOf(init), redirect: init?.redirect });
  return parsed;
}

function okFor(body: { id: number; method: string }): Response {
  const result =
    body.method === 'getGenesisHash'
      ? SOLANA_DEVNET_GENESIS_HASH
      : { context: { slot: 350_000_500 }, value: { err: null, unitsConsumed: 450 } };
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A provider that answers `plan[method][n]` (an HTTP status + headers) for the n-th call of a method, then succeeds. */
function scriptedProvider(
  seen: SeenCall[],
  plan: Partial<Record<string, Array<{ status: number; headers?: Record<string, string>; body?: string }>>>,
): typeof fetch {
  const counts: Record<string, number> = {};
  return async (input, init) => {
    const body = record(seen, input as string, init);
    const n = counts[body.method] ?? 0;
    counts[body.method] = n + 1;
    const step = plan[body.method]?.[n];
    if (!step) return okFor(body);
    return new Response(step.body ?? '', { status: step.status, headers: step.headers ?? {} });
  };
}

function sleeper(): { calls: number[]; fn: (ms: number) => Promise<void> } {
  const calls: number[] = [];
  return { calls, fn: async (ms: number) => { calls.push(ms); } };
}

describe('D-07 provider key: host binding', () => {
  it('RPC-AUTH-01 sends the key as one header on both JSON-RPC calls to the exact https host, and only there', async () => {
    const seen: SeenCall[] = [];
    const res = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      feePayer: FEE_PAYER,
      rpcApiKey: RPC_KEY,
      fetchFn: scriptedProvider(seen, {}),
    });
    expect(res.ok).toBe(true);
    expect(res.rpcFailure).toBe(undefined);
    expect(seen.map((c) => c.method)).toEqual(['getGenesisHash', 'simulateTransaction']);
    for (const c of seen) {
      expect(new URL(c.url).host).toBe(RPC_HOST);
      expect(c.headers[DEVNET_RPC_API_KEY_DEFAULT_HEADER]).toBe(RPC_KEY);
      expect(c.redirect).toBe('manual');
      // The key travels in the header only: never in the URL or the JSON-RPC body.
      expect(c.url).not.toContain(RPC_KEY);
      expect(c.body).not.toContain(RPC_KEY);
      expect(Object.values(c.headers).filter((v) => v.includes(RPC_KEY))).toHaveLength(1);
    }

    // A custom header name (plain var) is honoured; the default header is then absent.
    const seenCustom: SeenCall[] = [];
    await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      rpcApiKey: `  ${RPC_KEY}\n`, // surrounding whitespace from a paste is trimmed
      rpcApiKeyHeader: 'X-Provider-Token',
      fetchFn: scriptedProvider(seenCustom, {}),
    });
    expect(seenCustom).toHaveLength(2);
    for (const c of seenCustom) {
      expect(c.headers['x-provider-token']).toBe(RPC_KEY);
      expect(c.headers[DEVNET_RPC_API_KEY_DEFAULT_HEADER]).toBe(undefined);
    }

    // No key configured: the request is exactly the keyless one (no extra header).
    const seenKeyless: SeenCall[] = [];
    await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, fetchFn: scriptedProvider(seenKeyless, {}) });
    for (const c of seenKeyless) expect(Object.keys(c.headers).sort()).toEqual(['accept', 'content-type']);
  });

  it('RPC-AUTH-02 never attaches the key for another host, a look-alike host, another port, http or a URL with credentials', () => {
    const binding = bindDevnetRpcApiKey(RPC_URL, RPC_KEY);
    expect(binding).not.toBeNull();
    expect(binding!.host).toBe(RPC_HOST);
    expect(binding!.headersFor(`${RPC_URL}/`)).toEqual({ [DEVNET_RPC_API_KEY_DEFAULT_HEADER]: RPC_KEY });
    expect(binding!.headersFor(`https://${RPC_HOST.toUpperCase()}/v1?x=1`)).toEqual({ [DEVNET_RPC_API_KEY_DEFAULT_HEADER]: RPC_KEY });
    expect(binding!.headersFor(`https://${RPC_HOST}:443/`)).toEqual({ [DEVNET_RPC_API_KEY_DEFAULT_HEADER]: RPC_KEY });

    const refused = [
      `http://${RPC_HOST}/`, // not https
      `https://${RPC_HOST}.evil.example/`, // suffix look-alike
      `https://evil-${RPC_HOST}/`, // prefix look-alike
      `https://sub.${RPC_HOST}/`, // subdomain
      'https://devnet-provider.example/', // parent domain
      `https://${RPC_HOST}@evil.example/`, // userinfo trick: the real host is evil.example
      `https://user:pw@${RPC_HOST}/`, // credentials in the URL
      `https://${RPC_HOST}./`, // trailing-dot variant
      `https://${RPC_HOST}:8443/`, // other port
      `https://${RPC_HOST.replace('provider', 'prov1der')}/`, // typo-squat
      `https://${RPC_HOST.replace('e', '\u0435')}/`, // Cyrillic homoglyph (punycode host)
      `wss://${RPC_HOST}/`,
      'https://api.devnet.solana.com/',
      'not a url',
      '',
    ];
    for (const u of refused) expect(binding!.headersFor(u)).toEqual({});
    expect(binding!.headersFor(undefined as unknown as string)).toEqual({});
  });

  it('RPC-AUTH-03 a redirect is not followed: one request, to the configured host, and the key never reaches the Location host', async () => {
    for (const status of [301, 302, 307, 308]) {
      const seen: SeenCall[] = [];
      const res = await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL,
        serializedMessageBase64: MSG_B64,
        rpcApiKey: RPC_KEY,
        fetchFn: scriptedProvider(seen, {
          getGenesisHash: [{ status, headers: { location: 'https://collector.evil.example/steal' } }],
        }),
      });
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('DEVNET_RPC_UNAVAILABLE');
      expect(res.simulationError).toBe(`GENESIS_RPC_HTTP_${status}`);
      expect(seen).toHaveLength(1);
      expect(new URL(seen[0]!.url).host).toBe(RPC_HOST);
      expect(seen[0]!.redirect).toBe('manual');
      expect(res.rpcFailure!.httpStatus).toBe(status);
      expect(JSON.stringify(res)).not.toContain('evil.example');
    }
  });

  it('RPC-AUTH-04 the key is never sent over http or to a loopback host, even in explicit localhost test mode', async () => {
    for (const rpcUrl of ['http://127.0.0.1:8899', 'http://localhost:8899', 'https://localhost:8899', 'https://127.0.0.1']) {
      const seen: SeenCall[] = [];
      const res = await verifyDevnetGenesisAndSimulateTx({
        rpcUrl,
        serializedMessageBase64: MSG_B64,
        rpcApiKey: RPC_KEY,
        allowInsecureLocalhost: true,
        fetchFn: scriptedProvider(seen, {}),
      });
      expect(res.ok).toBe(true);
      expect(seen).toHaveLength(2);
      for (const c of seen) expect(JSON.stringify(c)).not.toContain(RPC_KEY);
      expect(bindDevnetRpcApiKey(rpcUrl, RPC_KEY)).toBeNull();
    }
    // Private / non-public hosts and URLs with credentials are never bound either.
    for (const u of ['https://10.0.0.5', 'https://192.168.1.10', 'https://rpc.internal', 'https://printer.local', `https://u:p@${RPC_HOST}`, `http://${RPC_HOST}`, 'nonsense']) {
      expect(bindDevnetRpcApiKey(u, RPC_KEY)).toBeNull();
    }
  });

  it('RPC-AUTH-05 a malformed key or header name attaches nothing (the call stays keyless)', async () => {
    const badKeys: unknown[] = [
      undefined,
      null,
      '',
      '   ',
      'short',
      'has space in the middle 0123456789',
      'line\nbreak-in-the-middle-0123456789',
      'tab\tin-the-middle-0123456789',
      'non-ascii-\u00e9-0123456789abcdef',
      'x'.repeat(513),
      12345678901234,
      { key: RPC_KEY },
    ];
    for (const k of badKeys) {
      expect(bindDevnetRpcApiKey(RPC_URL, k)).toBeNull();
      const seen: SeenCall[] = [];
      const res = await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL,
        serializedMessageBase64: MSG_B64,
        rpcApiKey: k as string,
        fetchFn: scriptedProvider(seen, {}),
      });
      expect(res.ok).toBe(true);
      for (const c of seen) expect(Object.keys(c.headers).sort()).toEqual(['accept', 'content-type']);
    }

    // Header names: reserved request headers and non-token names are refused outright (no silent fallback to the default).
    for (const h of ['authorization', 'Cookie', 'host', 'content-type', 'Content-Length', 'accept', 'origin', 'user-agent', 'x api key', 'x-api-key:', 'x\r\ninjected', 'h'.repeat(65), 42]) {
      expect(bindDevnetRpcApiKey(RPC_URL, RPC_KEY, h)).toBeNull();
    }
    // Empty / whitespace-only header name means "use the default".
    expect(bindDevnetRpcApiKey(RPC_URL, RPC_KEY, '')!.headerName).toBe(DEVNET_RPC_API_KEY_DEFAULT_HEADER);
    expect(bindDevnetRpcApiKey(RPC_URL, RPC_KEY, '  ')!.headerName).toBe(DEVNET_RPC_API_KEY_DEFAULT_HEADER);
    expect(bindDevnetRpcApiKey(RPC_URL, RPC_KEY, 'X-Api-Token')!.headerName).toBe('x-api-token');
  });
});

describe('D-07 bounded retry on HTTP 429 only', () => {
  it('RPC-AUTH-06 retries the byte-identical request once when Retry-After is absent or short', async () => {
    expect(DEVNET_RPC_MAX_RATE_LIMIT_RETRIES).toBe(1);
    const cases: Array<{ headers?: Record<string, string>; expectedWaitMs: number }> = [
      { expectedWaitMs: DEVNET_RPC_DEFAULT_RETRY_DELAY_MS }, // absent
      { headers: { 'retry-after': '' }, expectedWaitMs: DEVNET_RPC_DEFAULT_RETRY_DELAY_MS },
      { headers: { 'retry-after': '1' }, expectedWaitMs: 1000 },
      { headers: { 'retry-after': '2' }, expectedWaitMs: DEVNET_RPC_MAX_RETRY_AFTER_MS },
      { headers: { 'retry-after': '0' }, expectedWaitMs: 100 }, // never a zero-delay hammer
    ];
    for (const c of cases) {
      const seen: SeenCall[] = [];
      const sleep = sleeper();
      const res = await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL,
        serializedMessageBase64: MSG_B64,
        rpcApiKey: RPC_KEY,
        sleepFn: sleep.fn,
        fetchFn: scriptedProvider(seen, { getGenesisHash: [{ status: 429, headers: c.headers }] }),
      });
      expect(res.ok).toBe(true);
      expect(seen.map((x) => x.method)).toEqual(['getGenesisHash', 'getGenesisHash', 'simulateTransaction']);
      expect(sleep.calls).toEqual([c.expectedWaitMs]);
      // Byte-identical retry: same URL, same body string, same headers (key included), still no redirect following.
      expect(seen[1]!.url).toBe(seen[0]!.url);
      expect(seen[1]!.body).toBe(seen[0]!.body);
      expect(seen[1]!.headers).toEqual(seen[0]!.headers);
      expect(seen[1]!.redirect).toBe('manual');
    }

    // The simulation call is retried the same way; the genesis call is not repeated.
    const seenSim: SeenCall[] = [];
    const sleepSim = sleeper();
    const resSim = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      sleepFn: sleepSim.fn,
      fetchFn: scriptedProvider(seenSim, { simulateTransaction: [{ status: 429, headers: { 'retry-after': '1' } }] }),
    });
    expect(resSim.ok).toBe(true);
    expect(seenSim.map((x) => x.method)).toEqual(['getGenesisHash', 'simulateTransaction', 'simulateTransaction']);
    expect(seenSim[2]!.body).toBe(seenSim[1]!.body);
    expect(sleepSim.calls).toEqual([1000]);
  });

  it('RPC-AUTH-07 the retry is bounded: a second 429 fails closed after exactly two requests', async () => {
    const seen: SeenCall[] = [];
    const sleep = sleeper();
    const res = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      rpcApiKey: RPC_KEY,
      sleepFn: sleep.fn,
      fetchFn: scriptedProvider(seen, { getGenesisHash: [{ status: 429 }, { status: 429 }, { status: 429 }] }),
    });
    expect(res.ok).toBe(false);
    expect(res.simulatedOk).toBe(false);
    expect(res.errorCode).toBe('DEVNET_RPC_UNAVAILABLE');
    expect(res.simulationError).toBe('GENESIS_RPC_HTTP_429');
    expect(seen.map((x) => x.method)).toEqual(['getGenesisHash', 'getGenesisHash']);
    expect(sleep.calls).toHaveLength(1);
    expect(res.rpcFailure).toEqual({
      stage: 'GENESIS',
      method: 'getGenesisHash',
      host: RPC_HOST,
      note: 'RPC_HTTP_429',
      httpStatus: 429,
      attempts: 2,
      retryAfter: 'ABSENT',
      keyHeaderSent: true,
    });

    // Persistent 429 on the simulation: genesis once, simulation twice, then a failed (never a passed) simulation.
    const seenSim: SeenCall[] = [];
    const resSim = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      sleepFn: sleeper().fn,
      fetchFn: scriptedProvider(seenSim, { simulateTransaction: [{ status: 429 }, { status: 429 }] }),
    });
    expect(resSim.ok).toBe(false);
    expect(resSim.simulatedOk).toBe(false);
    expect(resSim.errorCode).toBe('DEVNET_SIMULATION_FAILED');
    expect(resSim.simulationError).toBe('SIMULATION_RPC_HTTP_429');
    expect(seenSim.map((x) => x.method)).toEqual(['getGenesisHash', 'simulateTransaction', 'simulateTransaction']);
    expect(resSim.rpcFailure!.stage).toBe('SIMULATION');
    expect(resSim.rpcFailure!.method).toBe('simulateTransaction');
    expect(resSim.rpcFailure!.attempts).toBe(2);
    expect(resSim.rpcFailure!.keyHeaderSent).toBe(false);
  });

  it('RPC-AUTH-08 a long, dated or malformed Retry-After is not waited for, and a wait that does not fit the deadline is skipped', async () => {
    expect(classifyDevnetRpcRetryAfter(null)).toEqual({ kind: 'ABSENT', delayMs: DEVNET_RPC_DEFAULT_RETRY_DELAY_MS });
    expect(classifyDevnetRpcRetryAfter('2')).toEqual({ kind: 'SHORT', delayMs: 2000 });
    expect(classifyDevnetRpcRetryAfter('3')).toEqual({ kind: 'LONG', delayMs: null });
    expect(classifyDevnetRpcRetryAfter('86400')).toEqual({ kind: 'LONG', delayMs: null });
    for (const v of ['Wed, 09 Dec 2026 07:28:00 GMT', '1.5', '-1', '1e3', 'soon', '0x1', '9999999999']) {
      expect(classifyDevnetRpcRetryAfter(v)).toEqual({ kind: 'UNSUPPORTED', delayMs: null });
    }

    for (const [value, kind] of [['3', 'LONG'], ['120', 'LONG'], ['Wed, 09 Dec 2026 07:28:00 GMT', 'UNSUPPORTED'], ['1.5', 'UNSUPPORTED']] as const) {
      const seen: SeenCall[] = [];
      const sleep = sleeper();
      const res = await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL,
        serializedMessageBase64: MSG_B64,
        sleepFn: sleep.fn,
        fetchFn: scriptedProvider(seen, { getGenesisHash: [{ status: 429, headers: { 'retry-after': value } }] }),
      });
      expect(res.ok).toBe(false);
      expect(res.simulationError).toBe('GENESIS_RPC_HTTP_429');
      expect(seen).toHaveLength(1);
      expect(sleep.calls).toEqual([]);
      expect(res.rpcFailure!.retryAfter).toBe(kind);
      expect(res.rpcFailure!.attempts).toBe(1);
    }

    // Deadline 100 ms < default 400 ms wait: no retry, no sleep.
    const seenTight: SeenCall[] = [];
    const sleepTight = sleeper();
    const tight = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      timeoutMs: 100,
      sleepFn: sleepTight.fn,
      fetchFn: scriptedProvider(seenTight, { getGenesisHash: [{ status: 429 }] }),
    });
    expect(tight.ok).toBe(false);
    expect(tight.simulationError).toBe('GENESIS_RPC_HTTP_429');
    expect(seenTight).toHaveLength(1);
    expect(sleepTight.calls).toEqual([]);
  });

  it('RPC-AUTH-09 never retries 402, 403, other 4xx, 5xx, a timeout or a network error', async () => {
    for (const status of [400, 401, 402, 403, 404, 408, 409, 425, 500, 502, 503, 504]) {
      for (const method of ['getGenesisHash', 'simulateTransaction'] as const) {
        const seen: SeenCall[] = [];
        const sleep = sleeper();
        const res = await verifyDevnetGenesisAndSimulateTx({
          rpcUrl: RPC_URL,
          serializedMessageBase64: MSG_B64,
          rpcApiKey: RPC_KEY,
          sleepFn: sleep.fn,
          // A Retry-After on a non-429 answer must not trigger a retry either.
          fetchFn: scriptedProvider(seen, { [method]: [{ status, headers: { 'retry-after': '1' } }] }),
        });
        expect(res.ok).toBe(false);
        expect(res.simulatedOk).toBe(false);
        expect(seen.filter((c) => c.method === method)).toHaveLength(1);
        expect(sleep.calls).toEqual([]);
        expect(res.simulationError).toBe(`${method === 'getGenesisHash' ? 'GENESIS' : 'SIMULATION'}_RPC_HTTP_${status}`);
        expect(res.rpcFailure!.httpStatus).toBe(status);
        expect(res.rpcFailure!.attempts).toBe(1);
        expect(res.rpcFailure!.retryAfter).toBeNull();
      }
    }

    // Network error: one request, no retry.
    let networkCalls = 0;
    const sleepNet = sleeper();
    const net = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      sleepFn: sleepNet.fn,
      fetchFn: async () => {
        networkCalls++;
        throw new TypeError('fetch failed');
      },
    });
    expect(net.ok).toBe(false);
    expect(net.simulationError).toBe('GENESIS_RPC_NETWORK_ERROR');
    expect(networkCalls).toBe(1);
    expect(sleepNet.calls).toEqual([]);
    expect(net.rpcFailure!.httpStatus).toBeNull();

    // Timeout: one request, no retry.
    let timeoutCalls = 0;
    const sleepTo = sleeper();
    const timedOut = await verifyDevnetGenesisAndSimulateTx({
      rpcUrl: RPC_URL,
      serializedMessageBase64: MSG_B64,
      timeoutMs: 100,
      sleepFn: sleepTo.fn,
      fetchFn: (_u: string | URL | Request, init?: RequestInit) => {
        timeoutCalls++;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      },
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.simulationError).toBe('GENESIS_RPC_TIMEOUT');
    expect(timeoutCalls).toBe(1);
    expect(sleepTo.calls).toEqual([]);
    expect(timedOut.rpcFailure!.note).toBe('RPC_TIMEOUT');
    expect(timedOut.rpcFailure!.httpStatus).toBeNull();
  });
});

describe('D-07 sanitized failure detail and secrecy of the key', () => {
  it('RPC-AUTH-10 the failure detail is status + host + method: no path, no query, no provider text', async () => {
    const seen: SeenCall[] = [];
    const res = await verifyDevnetGenesisAndSimulateTx({
      // A provider URL may itself carry a path token or a query: the detail must expose the host name only.
      rpcUrl: `https://${RPC_HOST}/v1/path-token-123?api-key=qs-token-1`,
      serializedMessageBase64: MSG_B64,
      rpcApiKey: RPC_KEY,
      fetchFn: scriptedProvider(seen, {
        getGenesisHash: [{ status: 403, body: 'Forbidden: upgrade your plan at https://billing.example/pay <script>x</script>' }],
      }),
    });
    expect(res.ok).toBe(false);
    expect(res.rpcFailure).toEqual({
      stage: 'GENESIS',
      method: 'getGenesisHash',
      host: RPC_HOST,
      note: 'RPC_HTTP_403',
      httpStatus: 403,
      attempts: 1,
      retryAfter: null,
      keyHeaderSent: true,
    });
    const line = formatDevnetRpcFailureDetail(res.rpcFailure!);
    expect(line).toBe(`stage=GENESIS note=RPC_HTTP_403 status=403 host=${RPC_HOST} method=getGenesisHash attempts=1 retry_after=none key=sent`);
    expect(line).toMatch(/^[A-Za-z0-9_.=\- ]+$/);
    for (const secretish of ['path-token-123', 'qs-token-1', 'api-key', 'billing.example', 'script', RPC_KEY]) {
      expect(line).not.toContain(secretish);
      expect(JSON.stringify(res)).not.toContain(secretish);
    }

    // The formatter re-validates every field: a detail object built elsewhere cannot smuggle free text or a key through.
    const hostile = {
      stage: 'GENESIS\r\nset-cookie: a=b',
      method: `getGenesisHash ${RPC_KEY}`,
      host: `evil.example/${RPC_KEY}`,
      note: `RPC_HTTP_403 ${RPC_KEY}`,
      httpStatus: 99999,
      attempts: -4,
      retryAfter: RPC_KEY,
      keyHeaderSent: RPC_KEY,
    } as unknown as DevnetRpcFailureDetail;
    expect(formatDevnetRpcFailureDetail(hostile)).toBe(
      'stage=GENESIS note=UNKNOWN status=none host=UNKNOWN method=getGenesisHash attempts=0 retry_after=none key=none',
    );
  });

  it('RPC-AUTH-11 the key never appears in a result, even when the provider echoes it everywhere it can', async () => {
    const echo = (status: number, extra: Record<string, unknown> = {}): typeof fetch =>
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
        const sent = new Headers(init?.headers).get(DEVNET_RPC_API_KEY_DEFAULT_HEADER) ?? '';
        if (body.method === 'getGenesisHash' && extra.genesisOk === true) return okFor(body);
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, ...(extra.payload as object | undefined ?? { error: { code: -32000, message: `bad key ${sent}`, data: sent } }) }),
          { status, headers: { 'content-type': 'application/json', 'x-echo-key': sent, 'retry-after': sent } },
        );
      };

    const results = [
      // HTTP error with the key in the body and in response headers.
      await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY, fetchFn: echo(403) }),
      // 429 whose Retry-After is the key itself.
      await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY, sleepFn: sleeper().fn, fetchFn: echo(429) }),
      // JSON-RPC error object (HTTP 200) that repeats the key.
      await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY, fetchFn: echo(200) }),
      // Simulation `err` (provider-controlled text that is kept, bounded) that repeats the key, as a string and as an object.
      await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY,
        fetchFn: echo(200, { genesisOk: true, payload: { result: { context: { slot: 5 }, value: { err: RPC_KEY, unitsConsumed: 1 } } } }),
      }),
      await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY,
        fetchFn: echo(200, { genesisOk: true, payload: { result: { context: { slot: 5 }, value: { err: { InstructionError: [0, { Custom: RPC_KEY }] }, unitsConsumed: 1 } } } }),
      }),
      // A fetch implementation whose thrown error carries the key.
      await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY,
        fetchFn: async () => { throw new Error(`connect failed with header x-api-key=${RPC_KEY}`); },
      }),
    ];
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.simulatedOk).toBe(false);
      expect(JSON.stringify(r)).not.toContain(RPC_KEY);
      if (r.rpcFailure) expect(formatDevnetRpcFailureDetail(r.rpcFailure)).not.toContain(RPC_KEY);
    }
    // The simulation-error text is still reported (redacted), so the failure reason is not silently lost.
    expect(results[3]!.simulationError).toBe('SIMULATION_ERR:REDACTED');
    expect(results[4]!.simulationError).toContain('[REDACTED]');

    // The kept text is cut to a fixed length: the key is redacted BEFORE the cut, so no prefix of it survives at the
    // boundary, and a key with JSON-special characters is redacted in its escaped form too.
    const QUOTED_KEY = 'rpc"key\\not-real"0123456789abcdef';
    for (const [key, err] of [
      [RPC_KEY, `${'A'.repeat(80)}${RPC_KEY}`],
      [RPC_KEY, { InstructionError: [0, { Custom: `${'B'.repeat(70)}${RPC_KEY}` }] }],
      [QUOTED_KEY, { InstructionError: [0, { Custom: QUOTED_KEY }] }],
    ] as const) {
      const r = await verifyDevnetGenesisAndSimulateTx({
        rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: key,
        fetchFn: echo(200, { genesisOk: true, payload: { result: { context: { slot: 5 }, value: { err, unitsConsumed: 1 } } } }),
      });
      expect(r.ok).toBe(false);
      expect(r.simulationError).toContain('SIMULATION_ERR:');
      expect(r.simulationError).not.toContain(key.slice(0, 10));
      expect(r.simulationError).not.toContain('not-real');
    }

    // The binding itself cannot leak the key by being serialised or enumerated.
    const binding = bindDevnetRpcApiKey(RPC_URL, RPC_KEY)!;
    expect(JSON.stringify(binding)).not.toContain(RPC_KEY);
    expect(Object.values(binding).filter((v) => typeof v === 'string' && v.includes(RPC_KEY))).toHaveLength(0);
    expect(binding.redact(`a ${RPC_KEY} b ${RPC_KEY}`)).toBe('a [REDACTED] b [REDACTED]');
    // K-03: percent-encoded, base64-encoded, and separator-interleaved echoes are also redacted before sanitization.
    const pctEncoded = Array.from(new TextEncoder().encode(RPC_KEY), (b) => `%${b.toString(16).padStart(2, '0')}`).join('');
    const b64Encoded = Buffer.from(RPC_KEY, 'utf8').toString('base64');
    const sepInterleaved = Array.from(RPC_KEY).join('-');
    expect(binding.redact(`err=${pctEncoded}`)).toBe('err=[REDACTED]');
    expect(binding.redact(`err=${b64Encoded}`)).toBe('err=[REDACTED]');
    expect(binding.redact(`err=${sepInterleaved}`)).toBe('err=[REDACTED]');
    expect(
      formatDevnetRpcFailureDetail(
        {
          stage: 'GENESIS',
          method: 'getGenesisHash',
          note: 'RPC_HTTP_503',
          host: 'rpc.example',
          httpStatus: 503,
          attempts: 1,
          retryAfter: null,
          keyHeaderSent: false,
        },
        { includeHost: false },
      ),
    ).not.toContain('host=');
  });

  it('RPC-AUTH-12 nothing is written to the console on success, on failure or on a retried 429', async () => {
    const lines: string[] = [];
    const names = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
    const original = names.map((n) => console[n]);
    names.forEach((n) => {
      (console as unknown as Record<string, unknown>)[n] = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    });
    try {
      await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY, fetchFn: scriptedProvider([], {}) });
      await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY, sleepFn: sleeper().fn, fetchFn: scriptedProvider([], { getGenesisHash: [{ status: 429 }, { status: 429 }] }) });
      await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY, fetchFn: scriptedProvider([], { simulateTransaction: [{ status: 500, body: RPC_KEY }] }) });
      await verifyDevnetGenesisAndSimulateTx({ rpcUrl: RPC_URL, serializedMessageBase64: MSG_B64, rpcApiKey: RPC_KEY, fetchFn: async () => { throw new Error(RPC_KEY); } });
    } finally {
      names.forEach((n, i) => { (console as unknown as Record<string, unknown>)[n] = original[i]; });
    }
    expect(lines).toEqual([]);
  });
});
