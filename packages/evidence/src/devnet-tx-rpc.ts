/**
 * Additive pure Web-Standards Solana devnet JSON-RPC verifier & transaction simulator.
 *
 * Security invariants (fail-closed):
 *  - Rejects non-HTTPS RPC URLs (except explicit test-mode loopback http://127.0.0.1 / http://localhost).
 *  - Rejects known mainnet / testnet / CoinGecko hostnames and mainnet/testnet URL path segments before any network I/O.
 *  - Calls ONLY `getGenesisHash` and `simulateTransaction` — NEVER `sendTransaction`, NEVER CoinGecko (`coinGeckoUsed: false`).
 *  - Requires `getGenesisHash` === SOLANA_DEVNET_GENESIS_HASH before invoking `simulateTransaction`.
 *  - Wraps the serialized message into an unsigned wire Transaction with zero-filled 64-byte signature slot(s) and
 *    simulates with `{ encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }`.
 *  - Enforces bounded timeouts (AbortController covering headers + body), `redirect: "manual"`, and streamed response byte caps.
 */
import {
  DEVNET_TX_MAX_MESSAGE_BYTES,
  SOLANA_DEVNET_GENESIS_HASH,
  decodeBase64Strict,
  encodeBase64,
  isPlainObject,
  isSolanaAddress,
  parseSolanaTransactionMessage,
  type FetchLike,
} from '@sentinel/contracts';

export const DEVNET_RPC_DEFAULT_TIMEOUT_MS = 8_000 as const;
export const DEVNET_RPC_MIN_TIMEOUT_MS = 100 as const;
export const DEVNET_RPC_MAX_TIMEOUT_MS = 15_000 as const;
export const DEVNET_RPC_DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export const DEVNET_RPC_MAX_BODY_BYTES_CAP = 256 * 1024;
export const DEVNET_RPC_MAX_URL_CHARS = 512 as const;
export const DEVNET_RPC_DEFAULT_GENESIS_CACHE_TTL_MS = 300_000 as const;
const MAX_REQUIRED_SIGNATURES = 16;
const SIGNATURE_BYTE_LENGTH = 64;

const BLOCKED_NON_DEVNET_HOSTS: ReadonlySet<string> = new Set([
  'api.mainnet-beta.solana.com',
  'api.testnet.solana.com',
  'mainnet.helius-rpc.com',
  'solana-mainnet.g.alchemy.com',
  'solana-mainnet.core.chainstack.com',
  'solana-mainnet.rpc.extrnode.com',
  'solana-rpc.publicnode.com',
  'solana.api.onfinality.io',
  'endpoints.omniatech.io',
  'pro-api.coingecko.com',
  'api.coingecko.com',
  'stream.coingecko.com',
]);

const FORBIDDEN_PROVIDER_HOST_RE = /(^|\.)(pokt\.network|grove\.city|pocket\.network)$/i;

const NON_DEVNET_HOST_TOKEN_RE = /(^|[.-])(mainnet|mainnet-beta|testnet)([.-]|$)/i;
const NON_DEVNET_PATH_TOKEN_RE = /(^|\/)(mainnet|mainnet-beta|testnet)(\/|$)/i;
const NON_DEVNET_QUERY_RE = /(^|[?&])(cluster|network)=(mainnet|mainnet-beta|testnet)([&#]|$)/i;
const CONTROL_OR_SPACE_RE = /[\s\x00-\x1f\x7f]/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const NUMERIC_OR_HEX_HOST_RE = /^(?:\d+|0x[0-9a-f]+)$/i;

export type DevnetTxRpcErrorCode =
  | 'INVALID_RPC_URL'
  | 'NON_DEVNET_CLUSTER_FORBIDDEN'
  | 'MALFORMED_OR_UNSUPPORTED_TX_MESSAGE'
  | 'FEE_PAYER_MISMATCH'
  | 'DEVNET_RPC_UNAVAILABLE'
  | 'DEVNET_SIMULATION_FAILED';

export interface ValidateDevnetRpcUrlOptions {
  allowInsecureLocalhost?: boolean;
}

export type ValidateDevnetRpcUrlResult =
  | { ok: true; url: string; hostname: string }
  | { ok: false; code: 'INVALID_RPC_URL' | 'NON_DEVNET_CLUSTER_FORBIDDEN'; reason: string };

export interface DevnetTxRpcPoolState {
  verifiedGenesisUntil: Map<string, number>;
  cooldownUntil: Map<string, { untilMs: number; note: string }>;
  nextAllowedAtByUrl: Map<string, number>;
}

export function createDevnetTxRpcPoolState(): DevnetTxRpcPoolState {
  return {
    verifiedGenesisUntil: new Map(),
    cooldownUntil: new Map(),
    nextAllowedAtByUrl: new Map(),
  };
}

export interface VerifyDevnetGenesisAndSimulateTxInput {
  rpcUrl: string;
  rpcUrls?: readonly string[];
  serializedMessageBase64: string;
  feePayer?: string;
  fetchFn?: FetchLike | typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
  allowInsecureLocalhost?: boolean;
  rpcPoolState?: DevnetTxRpcPoolState;
  genesisCacheTtlMs?: number;
  nowMs?: number;
}

export interface VerifyDevnetTxRpcResult {
  ok: boolean;
  observedGenesisHash: string | null;
  simulatedOk: boolean;
  simulationError: string | null;
  unitsConsumed: number | null;
  coinGeckoUsed: false;
  errorCode?: DevnetTxRpcErrorCode | null;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

function isDisallowedNonPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    !h.includes('.')
  ) {
    return true;
  }
  if (h.startsWith('[') || h.includes(':')) {
    // Reject all raw IPv6 literals when not in explicit localhost test mode (defense against loopback/ULA/link-local SSRF).
    return true;
  }
  if (NUMERIC_OR_HEX_HOST_RE.test(h)) return true;
  const ipv4 = IPV4_RE.exec(h);
  if (ipv4) {
    const o = ipv4.slice(1).map(Number);
    if (o.some((x) => x > 255)) return true;
    const [a, b] = [o[0]!, o[1]!];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly validates a Solana devnet JSON-RPC URL fail-closed.
 * Never echoes query strings or credentials in failure reasons.
 */
export function validateDevnetRpcUrl(
  rpcUrl: unknown,
  opts: ValidateDevnetRpcUrlOptions = {},
): ValidateDevnetRpcUrlResult {
  if (typeof rpcUrl !== 'string' || rpcUrl.length === 0 || rpcUrl.length > DEVNET_RPC_MAX_URL_CHARS) {
    return { ok: false, code: 'INVALID_RPC_URL', reason: 'INVALID_DEVNET_RPC_URL' };
  }
  if (CONTROL_OR_SPACE_RE.test(rpcUrl)) {
    return { ok: false, code: 'INVALID_RPC_URL', reason: 'INVALID_DEVNET_RPC_URL' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    return { ok: false, code: 'INVALID_RPC_URL', reason: 'INVALID_DEVNET_RPC_URL' };
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return { ok: false, code: 'INVALID_RPC_URL', reason: 'INVALID_DEVNET_RPC_URL' };
  }

  const rawHost = parsed.hostname.toLowerCase();
  const strippedHost = rawHost.replace(/\.+$/, '');
  if (FORBIDDEN_PROVIDER_HOST_RE.test(strippedHost)) {
    return { ok: false, code: 'INVALID_RPC_URL', reason: 'FORBIDDEN_RPC_PROVIDER' };
  }
  if (
    BLOCKED_NON_DEVNET_HOSTS.has(strippedHost) ||
    NON_DEVNET_HOST_TOKEN_RE.test(strippedHost) ||
    NON_DEVNET_PATH_TOKEN_RE.test(parsed.pathname) ||
    NON_DEVNET_QUERY_RE.test(parsed.search) ||
    (strippedHost === 'rpc.ankr.com' && !parsed.pathname.toLowerCase().includes('devnet'))
  ) {
    return { ok: false, code: 'NON_DEVNET_CLUSTER_FORBIDDEN', reason: 'MAINNET_RPC_URL_FORBIDDEN' };
  }
  if (!strippedHost || rawHost.endsWith('.') || rawHost.startsWith('.') || rawHost.includes('..')) {
    return { ok: false, code: 'INVALID_RPC_URL', reason: 'INVALID_DEVNET_RPC_URL' };
  }
  const host = rawHost;

  const allowLocalhost = opts.allowInsecureLocalhost === true;
  if (parsed.protocol === 'https:') {
    if (!allowLocalhost) {
      if (isDisallowedNonPublicHost(host)) {
        return { ok: false, code: 'INVALID_RPC_URL', reason: 'PRIVATE_OR_LOCAL_RPC_HOST_FORBIDDEN' };
      }
      if (parsed.port !== '' && parsed.port !== '443') {
        return { ok: false, code: 'INVALID_RPC_URL', reason: 'NON_STANDARD_RPC_PORT_FORBIDDEN' };
      }
    } else if (!isLoopbackHost(host) && isDisallowedNonPublicHost(host)) {
      return { ok: false, code: 'INVALID_RPC_URL', reason: 'PRIVATE_OR_LOCAL_RPC_HOST_FORBIDDEN' };
    }
    return { ok: true, url: parsed.toString(), hostname: host };
  }

  if (parsed.protocol === 'http:' && allowLocalhost && isLoopbackHost(host)) {
    return { ok: true, url: parsed.toString(), hostname: host };
  }

  return { ok: false, code: 'INVALID_RPC_URL', reason: 'NON_HTTPS_RPC_URL_FORBIDDEN' };
}

/**
 * Wraps raw serialized Solana message bytes (Legacy or Versioned v0) into an unsigned wire-format
 * Transaction: `compact-u16(numRequiredSignatures)` + `numRequiredSignatures * 64` zero bytes + exact message bytes.
 */
export function wrapUnsignedSolanaTransaction(
  messageBytes: Uint8Array,
  numRequiredSignatures = 1,
): Uint8Array {
  if (!(messageBytes instanceof Uint8Array) || messageBytes.length === 0 || messageBytes.length > DEVNET_TX_MAX_MESSAGE_BYTES) {
    throw new RangeError(`messageBytes must be 1..${DEVNET_TX_MAX_MESSAGE_BYTES} bytes`);
  }
  if (!Number.isSafeInteger(numRequiredSignatures) || numRequiredSignatures < 1 || numRequiredSignatures > MAX_REQUIRED_SIGNATURES) {
    throw new RangeError(`numRequiredSignatures must be an integer in 1..${MAX_REQUIRED_SIGNATURES}`);
  }
  const sigBytesLen = numRequiredSignatures * SIGNATURE_BYTE_LENGTH;
  const out = new Uint8Array(1 + sigBytesLen + messageBytes.length);
  out[0] = numRequiredSignatures; // canonical 1-byte compact-u16 since 1..16 < 0x80
  // bytes [1 .. 1 + sigBytesLen) remain zero-filled signature placeholder slot(s)
  out.set(messageBytes, 1 + sigBytesLen);
  return out;
}

function clampTimeoutMs(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEVNET_RPC_DEFAULT_TIMEOUT_MS;
  return Math.max(DEVNET_RPC_MIN_TIMEOUT_MS, Math.min(DEVNET_RPC_MAX_TIMEOUT_MS, Math.floor(v)));
}

function clampMaxBodyBytes(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return DEVNET_RPC_DEFAULT_MAX_BODY_BYTES;
  return Math.max(1024, Math.min(DEVNET_RPC_MAX_BODY_BYTES_CAP, Math.floor(v)));
}

function isNonNegSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

async function discardResponse(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
}

async function readBoundedBody(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const body = res.body;
  if (!body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
    total += chunk.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      return null;
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

type JsonRpcPostResult =
  | {
      ok: true;
      result: unknown;
      remainingSec: string | null;
      remainingDay: string | null;
    }
  | {
      ok: false;
      note: string;
      httpStatus: number | null;
      rpcCode: number | null;
      retryAfterSec: number | null;
      remainingDay: string | null;
      remainingSec: string | null;
      retryable: boolean;
    };

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function parseRetryAfterSec(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 && n <= 3600 ? n : null;
}

function isRetryableRpcErrorCode(code: number | null): boolean {
  if (code === null) return false;
  // Rate-limit / method-restriction / overloaded JSON-RPC codes eligible for multi-provider failover
  return (
    code === -32029 ||
    code === -32011 ||
    code === -32012 ||
    code === -32005 ||
    code === -32429 ||
    code === -16401 ||
    code === -16402 ||
    code === 429
  );
}

async function postJsonRpc(
  fetchFn: FetchLike,
  url: string,
  id: number,
  method: 'getGenesisHash' | 'simulateTransaction',
  params: unknown[],
  timeoutMs: number,
  maxBodyBytes: number,
): Promise<JsonRpcPostResult> {
  const failPost = (
    note: string,
    opts: {
      httpStatus?: number | null;
      rpcCode?: number | null;
      retryAfterSec?: number | null;
      remainingDay?: string | null;
      remainingSec?: string | null;
      retryable?: boolean;
    } = {},
  ): JsonRpcPostResult => ({
    ok: false,
    note,
    httpStatus: opts.httpStatus ?? null,
    rpcCode: opts.rpcCode ?? null,
    retryAfterSec: opts.retryAfterSec ?? null,
    remainingDay: opts.remainingDay ?? null,
    remainingSec: opts.remainingSec ?? null,
    retryable: opts.retryable ?? false,
  });

  if (timeoutMs <= 0) return failPost('RPC_TIMEOUT', { retryable: true });
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  try {
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'manual',
        signal: ctrl.signal,
      });
    } catch {
      return failPost(timedOut ? 'RPC_TIMEOUT' : 'RPC_NETWORK_ERROR', { retryable: true });
    }

    const retryAfterSec = parseRetryAfterSec(res.headers.get('retry-after'));
    const remainingDay = res.headers.get('x-ratelimit-remaining-day')?.trim() ?? null;
    const remainingSec = res.headers.get('x-ratelimit-remaining-sec')?.trim() ?? null;

    if (res.status < 200 || res.status > 299) {
      await discardResponse(res);
      const isRedirect = res.status >= 300 && res.status < 400;
      const retryableHttp =
        !isRedirect && (res.status === 402 || res.status === 403 || res.status === 408 || res.status === 429 || res.status >= 500);
      return failPost(`RPC_HTTP_${res.status}`, {
        httpStatus: res.status,
        retryAfterSec,
        remainingDay,
        remainingSec,
        retryable: retryableHttp,
      });
    }

    const cl = res.headers.get('content-length');
    if (cl !== null && /^\d{1,15}$/.test(cl.trim()) && Number(cl.trim()) > maxBodyBytes) {
      await discardResponse(res);
      return failPost('RPC_RESPONSE_TOO_LARGE', { retryable: false });
    }

    const bytes = await readBoundedBody(res, maxBodyBytes);
    if (bytes === null) return failPost('RPC_RESPONSE_TOO_LARGE', { retryable: false });

    let text: string;
    try {
      text = utf8Decoder.decode(bytes);
    } catch {
      return failPost('RPC_INVALID_UTF8', { retryable: false });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return failPost('RPC_INVALID_JSON', { retryable: false });
    }

    if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || parsed.id !== id) {
      return failPost('RPC_MALFORMED_ENVELOPE', { retryable: false });
    }
    if (parsed.error !== undefined) {
      const numCode = isPlainObject(parsed.error) && Number.isSafeInteger(parsed.error.code)
        ? (parsed.error.code as number)
        : null;
      const code = numCode !== null ? String(numCode) : 'UNKNOWN';
      return failPost(`RPC_ERROR_${code}`, {
        rpcCode: numCode,
        retryAfterSec,
        remainingDay,
        retryable: isRetryableRpcErrorCode(numCode),
      });
    }
    if (!('result' in parsed)) {
      return failPost('RPC_MISSING_RESULT', { retryable: false });
    }
    return { ok: true, result: parsed.result, remainingSec, remainingDay };
  } catch {
    return failPost(timedOut ? 'RPC_TIMEOUT' : 'RPC_NETWORK_ERROR', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

function recordPoolCooldown(
  pool: DevnetTxRpcPoolState | undefined,
  url: string,
  failure: Extract<JsonRpcPostResult, { ok: false }>,
  nowMs: number,
): void {
  if (!pool) return;
  if (failure.remainingDay === '0' || failure.httpStatus === 402 || failure.httpStatus === 403) {
    pool.cooldownUntil.set(url, { untilMs: nowMs + 600_000, note: failure.note });
    return;
  }
  if (failure.httpStatus === 429 || failure.rpcCode === -32029 || failure.rpcCode === -32011) {
    const cooldownMs =
      failure.retryAfterSec !== null && failure.retryAfterSec >= 5
        ? Math.min(failure.retryAfterSec, 65) * 1_000
        : 15_000;
    pool.cooldownUntil.set(url, { untilMs: nowMs + cooldownMs, note: failure.note });
    return;
  }
  if (failure.retryable) {
    pool.cooldownUntil.set(url, { untilMs: nowMs + 12_000, note: failure.note });
  }
}

function orderPoolCandidates(
  urls: readonly string[],
  pool: DevnetTxRpcPoolState | undefined,
  nowMs: number,
): string[] {
  if (!pool || urls.length <= 1) return [...urls];
  const healthy: string[] = [];
  const cooled: string[] = [];
  for (const u of urls) {
    const entry = pool.cooldownUntil.get(u);
    if (entry && nowMs < entry.untilMs) {
      cooled.push(u);
    } else {
      if (entry) pool.cooldownUntil.delete(u);
      healthy.push(u);
    }
  }
  return [...healthy, ...cooled];
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatSimulationErr(err: unknown): string {
  if (typeof err === 'string') {
    const cleaned = err.replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 96);
    return cleaned.length > 0 ? `SIMULATION_ERR:${cleaned}` : 'SIMULATION_ERR';
  }
  try {
    const raw = JSON.stringify(err);
    if (typeof raw === 'string' && raw.length > 0) {
      const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128);
      return `SIMULATION_ERR:${cleaned}`;
    }
  } catch {
    /* ignore */
  }
  return 'SIMULATION_ERR';
}

/**
 * Verifies the configured Solana RPC endpoint's genesis hash equals Solana devnet
 * (`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`), wraps the unsigned message into a
 * wire Transaction with zero-filled signature slot(s), and executes `simulateTransaction`.
 *
 * Fail-closed: never signs, never broadcasts, never calls CoinGecko (`coinGeckoUsed: false`).
 */
export async function verifyDevnetGenesisAndSimulateTx(
  input: VerifyDevnetGenesisAndSimulateTxInput,
): Promise<VerifyDevnetTxRpcResult> {
  const fail = (
    errorCode: DevnetTxRpcErrorCode,
    simulationError: string,
    observedGenesisHash: string | null = null,
    unitsConsumed: number | null = null,
  ): VerifyDevnetTxRpcResult => ({
    ok: false,
    observedGenesisHash,
    simulatedOk: false,
    simulationError,
    unitsConsumed,
    coinGeckoUsed: false,
    errorCode,
  });

  if (!isPlainObject(input)) {
    return fail('INVALID_RPC_URL', 'INVALID_INPUT');
  }

  const allowInsecureLocalhost = input.allowInsecureLocalhost === true;
  const rawCandidateList =
    Array.isArray(input.rpcUrls) && input.rpcUrls.length > 0
      ? input.rpcUrls
      : [input.rpcUrl];

  const normalizedCandidates: string[] = [];
  const seenNormalized = new Set<string>();
  for (const rawCandidate of rawCandidateList) {
    const urlCheck = validateDevnetRpcUrl(rawCandidate, { allowInsecureLocalhost });
    if (!urlCheck.ok) {
      return fail(urlCheck.code, urlCheck.reason);
    }
    if (!seenNormalized.has(urlCheck.url)) {
      seenNormalized.add(urlCheck.url);
      normalizedCandidates.push(urlCheck.url);
    }
  }
  if (normalizedCandidates.length === 0) {
    return fail('INVALID_RPC_URL', 'INVALID_DEVNET_RPC_URL');
  }

  const msgBytes = decodeBase64Strict(input.serializedMessageBase64);
  if (msgBytes === null || msgBytes.length === 0 || msgBytes.length > DEVNET_TX_MAX_MESSAGE_BYTES) {
    return fail('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE', 'MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
  }

  const parsedMsg = parseSolanaTransactionMessage(msgBytes);
  if (!parsedMsg.ok) {
    return fail('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE', 'MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
  }

  if (input.feePayer !== undefined) {
    if (!isSolanaAddress(input.feePayer) || parsedMsg.value.feePayer !== input.feePayer) {
      return fail('FEE_PAYER_MISMATCH', 'FEE_PAYER_MISMATCH');
    }
  }

  let unsignedTxBase64: string;
  try {
    const wireTx = wrapUnsignedSolanaTransaction(msgBytes, parsedMsg.value.header.numRequiredSignatures);
    unsignedTxBase64 = encodeBase64(wireTx);
  } catch {
    return fail('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE', 'MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
  }

  const rawFetch = input.fetchFn ?? globalThis.fetch;
  if (typeof rawFetch !== 'function') {
    return fail('DEVNET_RPC_UNAVAILABLE', 'FETCH_UNAVAILABLE');
  }
  const fetchFn: FetchLike = (u, init) => (rawFetch as typeof fetch)(u, init);
  const timeoutMs = clampTimeoutMs(input.timeoutMs);
  const maxBodyBytes = clampMaxBodyBytes(input.maxBodyBytes);
  const pool = input.rpcPoolState;
  const genesisCacheTtlMs =
    typeof input.genesisCacheTtlMs === 'number' && Number.isFinite(input.genesisCacheTtlMs) && input.genesisCacheTtlMs > 0
      ? Math.min(Math.floor(input.genesisCacheTtlMs), DEVNET_RPC_DEFAULT_GENESIS_CACHE_TTL_MS)
      : 0;
  const startNowMs = typeof input.nowMs === 'number' && Number.isSafeInteger(input.nowMs) ? input.nowMs : Date.now();
  const orderedCandidates = orderPoolCandidates(normalizedCandidates, pool, startNowMs);
  const overallDeadlineMs = Date.now() + timeoutMs;

  let lastFailResult: VerifyDevnetTxRpcResult | null = null;

  for (let idx = 0; idx < orderedCandidates.length; idx++) {
    const targetUrl = orderedCandidates[idx]!;
    const hasMoreCandidates = idx < orderedCandidates.length - 1;
    const remBeforeGenesis = overallDeadlineMs - Date.now();
    if (remBeforeGenesis <= 0) {
      return lastFailResult ?? fail('DEVNET_SIMULATION_FAILED', 'SIMULATION_RPC_TIMEOUT');
    }
    // Cap per-provider attempt budget when multiple providers remain so a hung primary still leaves budget for fallback
    const perProviderCapMs = hasMoreCandidates ? Math.max(1_500, Math.floor(remBeforeGenesis * 0.65)) : remBeforeGenesis;
    const nowCheckMs = typeof input.nowMs === 'number' && Number.isSafeInteger(input.nowMs) ? input.nowMs : Date.now();
    const cachedUntil = pool && genesisCacheTtlMs > 0 ? pool.verifiedGenesisUntil.get(targetUrl) : undefined;
    const isGenesisCached = typeof cachedUntil === 'number' && nowCheckMs < cachedUntil;

    if (pool?.nextAllowedAtByUrl) {
      const nextAt = pool.nextAllowedAtByUrl.get(targetUrl);
      const wallNow = Date.now();
      if (typeof nextAt === 'number' && nextAt > wallNow && overallDeadlineMs - wallNow > 1_800) {
        await sleepMs(Math.min(nextAt - wallNow, 1_100));
      }
      pool.nextAllowedAtByUrl.delete(targetUrl);
    }

    const postWith1RpsPacing = async (
      reqId: number,
      method: 'getGenesisHash' | 'simulateTransaction',
      params: unknown[],
    ): Promise<JsonRpcPostResult> => {
      const callBudget = () => {
        const rem = overallDeadlineMs - Date.now();
        return hasMoreCandidates ? Math.max(1, Math.min(4_500, rem)) : Math.max(1, rem);
      };
      let res = await postJsonRpc(fetchFn, targetUrl, reqId, method, params, callBudget(), maxBodyBytes);
      for (let rpsRetry = 0; rpsRetry < 2; rpsRetry++) {
        if (
          !res.ok &&
          res.httpStatus === 429 &&
          res.remainingDay !== null &&
          res.remainingDay !== '0' &&
          res.remainingSec === '0' &&
          (res.retryAfterSec === null || res.retryAfterSec <= 2) &&
          overallDeadlineMs - Date.now() > 1_800
        ) {
          await sleepMs(1_150);
          res = await postJsonRpc(fetchFn, targetUrl, reqId, method, params, callBudget(), maxBodyBytes);
          continue;
        }
        break;
      }
      return res;
    };

    let observedGenesisHash: string = SOLANA_DEVNET_GENESIS_HASH;
    if (!isGenesisCached) {
      const genesisRes = await postWith1RpsPacing(1, 'getGenesisHash', []);
      if (!genesisRes.ok) {
        recordPoolCooldown(pool, targetUrl, genesisRes, nowCheckMs);
        lastFailResult = fail('DEVNET_RPC_UNAVAILABLE', `GENESIS_${genesisRes.note}`);
        if (genesisRes.retryable && hasMoreCandidates) {
          continue;
        }
        return lastFailResult;
      }
      if (typeof genesisRes.result !== 'string' || !isSolanaAddress(genesisRes.result)) {
        lastFailResult = fail('DEVNET_RPC_UNAVAILABLE', 'INVALID_GENESIS_HASH_RESPONSE');
        return lastFailResult;
      }
      observedGenesisHash = genesisRes.result;
      if (observedGenesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
        pool?.verifiedGenesisUntil.delete(targetUrl);
        return fail('NON_DEVNET_CLUSTER_FORBIDDEN', 'NON_DEVNET_CLUSTER_FORBIDDEN', observedGenesisHash);
      }
      if (pool && genesisCacheTtlMs > 0) {
        pool.verifiedGenesisUntil.set(targetUrl, nowCheckMs + genesisCacheTtlMs);
      }
      // If a 1-req/sec provider (e.g. OnFinality) reports 0 remaining in current second but still has daily quota,
      // pace 1.15s on cold start so simulateTransaction succeeds on the same provider.
      if (
        genesisRes.remainingSec === '0' &&
        genesisRes.remainingDay !== '0' &&
        overallDeadlineMs - Date.now() > 2_000
      ) {
        await sleepMs(1_150);
      }
    }

    const remainingMs = overallDeadlineMs - Date.now();
    if (remainingMs <= 0) {
      return lastFailResult ?? fail('DEVNET_SIMULATION_FAILED', 'SIMULATION_RPC_TIMEOUT', observedGenesisHash);
    }

    const simRes = await postWith1RpsPacing(2, 'simulateTransaction', [
      unsignedTxBase64,
      {
        encoding: 'base64',
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: 'processed',
      },
    ]);
    if (simRes.ok && simRes.remainingSec === '0' && simRes.remainingDay !== '0' && pool?.nextAllowedAtByUrl) {
      pool.nextAllowedAtByUrl.set(targetUrl, Date.now() + 1_150);
    }
    if (!simRes.ok) {
      recordPoolCooldown(pool, targetUrl, simRes, nowCheckMs);
      lastFailResult = fail(
        simRes.retryable ? 'DEVNET_RPC_UNAVAILABLE' : 'DEVNET_SIMULATION_FAILED',
        `SIMULATION_${simRes.note}`,
        observedGenesisHash,
      );
      if (simRes.retryable && hasMoreCandidates) {
        continue;
      }
      // Preserve single-URL errorCode backwards compatibility (`DEVNET_SIMULATION_FAILED` on single-provider simulation failure)
      return fail('DEVNET_SIMULATION_FAILED', `SIMULATION_${simRes.note}`, observedGenesisHash);
    }

    const simBody = simRes.result;
    if (
      !isPlainObject(simBody) ||
      !isPlainObject(simBody.context) ||
      !isNonNegSafeInt(simBody.context.slot) ||
      !isPlainObject(simBody.value) ||
      !('err' in simBody.value)
    ) {
      return fail('DEVNET_SIMULATION_FAILED', 'INVALID_SIMULATION_RESPONSE', observedGenesisHash);
    }

    const unitsConsumed = isNonNegSafeInt(simBody.value.unitsConsumed) ? simBody.value.unitsConsumed : null;
    if (simBody.value.err !== null) {
      return fail(
        'DEVNET_SIMULATION_FAILED',
        formatSimulationErr(simBody.value.err),
        observedGenesisHash,
        unitsConsumed,
      );
    }

    return {
      ok: true,
      observedGenesisHash,
      simulatedOk: true,
      simulationError: null,
      unitsConsumed,
      coinGeckoUsed: false,
      errorCode: null,
    };
  }

  return lastFailResult ?? fail('DEVNET_RPC_UNAVAILABLE', 'ALL_DEVNET_RPC_PROVIDERS_UNAVAILABLE');
}
