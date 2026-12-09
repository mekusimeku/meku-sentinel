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
 *  - Optional provider key (D-07): one request header, attached ONLY when the request URL is https and its host is exactly
 *    the host of the validated devnet RPC URL. Redirects are never followed, so the key never travels to a second host.
 *    The key is never placed in a result, a failure detail or a thrown error.
 *  - HTTP 429 with a short or absent `Retry-After` is retried once with the byte-identical request, inside the same
 *    deadline. 402, 403, 5xx, timeouts and network errors are never retried. Every failure stays a failure (fail closed).
 */
import {
  DEVNET_TX_MAX_MESSAGE_BYTES,
  SOLANA_DEVNET_GENESIS_HASH,
  decodeBase64Strict,
  encodeBase64,
  isPlainObject,
  isSolanaAddress,
  parseSolanaTransactionMessage,
  utf8,
  type FetchLike,
} from '@sentinel/contracts';

export const DEVNET_RPC_DEFAULT_TIMEOUT_MS = 5_000 as const;
export const DEVNET_RPC_MIN_TIMEOUT_MS = 100 as const;
export const DEVNET_RPC_MAX_TIMEOUT_MS = 15_000 as const;
export const DEVNET_RPC_DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export const DEVNET_RPC_MAX_BODY_BYTES_CAP = 256 * 1024;
export const DEVNET_RPC_MAX_URL_CHARS = 512 as const;
const MAX_REQUIRED_SIGNATURES = 16;
const SIGNATURE_BYTE_LENGTH = 64;

/** Default request header that carries the optional provider key. */
export const DEVNET_RPC_API_KEY_DEFAULT_HEADER = 'x-api-key' as const;
export const DEVNET_RPC_API_KEY_MIN_CHARS = 8 as const;
export const DEVNET_RPC_API_KEY_MAX_CHARS = 512 as const;
/** Extra attempts per JSON-RPC call after an HTTP 429 (never after any other outcome). */
export const DEVNET_RPC_MAX_RATE_LIMIT_RETRIES = 1 as const;
/** A `Retry-After` longer than this is not waited for: the call fails at once. */
export const DEVNET_RPC_MAX_RETRY_AFTER_MS = 2_000 as const;
/** Wait before the retry when the 429 carries no `Retry-After`. */
export const DEVNET_RPC_DEFAULT_RETRY_DELAY_MS = 400 as const;
const DEVNET_RPC_MIN_RETRY_DELAY_MS = 100;
const API_KEY_VALUE_RE = /^[\x21-\x7e]+$/;
const API_KEY_HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
/** Header names the key may never be sent as (they would change the request itself or carry other credentials). */
const API_KEY_FORBIDDEN_HEADER_NAMES: ReadonlySet<string> = new Set([
  'accept',
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'host',
  'origin',
  'proxy-authorization',
  'referer',
  'transfer-encoding',
  'user-agent',
]);
const FAILURE_NOTE_RE = /^[A-Z0-9_-]{1,64}$/;
const FAILURE_HOST_RE = /^[a-z0-9.-]{1,253}$/;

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

export interface VerifyDevnetGenesisAndSimulateTxInput {
  rpcUrl: string;
  serializedMessageBase64: string;
  feePayer?: string;
  fetchFn?: FetchLike | typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
  allowInsecureLocalhost?: boolean;
  /** Optional provider key (a Worker SECRET). Sent as one header only to the exact https host of `rpcUrl`. */
  rpcApiKey?: string;
  /** Optional header name for `rpcApiKey` (default `x-api-key`). Not a secret. */
  rpcApiKeyHeader?: string;
  /** Test seam: the wait before a 429 retry. Defaults to a timer. */
  sleepFn?: (ms: number) => Promise<void>;
}

/** How the `Retry-After` of the last HTTP 429 was read. */
export type DevnetRpcRetryAfterKind = 'ABSENT' | 'SHORT' | 'LONG' | 'UNSUPPORTED';

/**
 * Sanitized description of a failed devnet RPC step. Built only from fixed vocabulary, integers and the host name of the
 * configured URL: never a path, a query string, a header value, a provider key or any text returned by the provider.
 */
export interface DevnetRpcFailureDetail {
  stage: 'GENESIS' | 'SIMULATION';
  method: 'getGenesisHash' | 'simulateTransaction';
  /** Host name of the configured RPC URL (lower case), or `UNKNOWN`. */
  host: string;
  /** Fixed-vocabulary outcome, e.g. `RPC_HTTP_429`, `RPC_TIMEOUT`, `RPC_NETWORK_ERROR`, `INVALID_SIMULATION_RESPONSE`. */
  note: string;
  /** HTTP status of the last response, or null when there was none (timeout, network error). */
  httpStatus: number | null;
  /** Requests actually sent for this step (1, or 2 after a retried 429). */
  attempts: number;
  retryAfter: DevnetRpcRetryAfterKind | null;
  /** Whether the provider key header was attached. Says nothing about the key itself. */
  keyHeaderSent: boolean;
}

/**
 * A provider key bound to one exact https host. The key is held in a closure, so serialising or logging the binding
 * cannot reveal it.
 */
export interface DevnetRpcKeyBinding {
  /** Exact lower-case `host[:port]` the key belongs to. */
  readonly host: string;
  readonly headerName: string;
  /** The key header for `requestUrl`: empty unless that URL is https, has no credentials and its host is exactly `host`. */
  headersFor(requestUrl: string): Record<string, string>;
  /** Replaces every occurrence of the key in `text` (also in its JSON-escaped form). */
  redact(text: string): string;
}

export interface VerifyDevnetTxRpcResult {
  ok: boolean;
  observedGenesisHash: string | null;
  simulatedOk: boolean;
  simulationError: string | null;
  unitsConsumed: number | null;
  coinGeckoUsed: false;
  errorCode?: DevnetTxRpcErrorCode | null;
  /** Present only when a devnet RPC step was attempted and failed. Sanitized (see DevnetRpcFailureDetail). */
  rpcFailure?: DevnetRpcFailureDetail;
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
  if (rawHost.endsWith('.') || rawHost.includes('..')) {
    return { ok: false, code: 'INVALID_RPC_URL', reason: 'INVALID_DEVNET_RPC_URL' };
  }
  const host = rawHost;
  if (
    BLOCKED_NON_DEVNET_HOSTS.has(host) ||
    NON_DEVNET_HOST_TOKEN_RE.test(host) ||
    NON_DEVNET_PATH_TOKEN_RE.test(parsed.pathname) ||
    NON_DEVNET_QUERY_RE.test(parsed.search) ||
    (host === 'rpc.ankr.com' && !parsed.pathname.toLowerCase().includes('devnet'))
  ) {
    return { ok: false, code: 'NON_DEVNET_CLUSTER_FORBIDDEN', reason: 'MAINNET_RPC_URL_FORBIDDEN' };
  }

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
 * Binds an optional provider key to the exact https host of an already validated devnet RPC URL.
 *
 * Returns null (nothing is ever attached) when the key is missing or malformed (after trimming: 8..512 printable ASCII
 * characters without spaces), when the URL is not https, carries credentials, or points at a loopback / non-public host,
 * or when the header name is not a plain token or is a reserved request header.
 */
export function bindDevnetRpcApiKey(
  validatedRpcUrl: unknown,
  rawKey: unknown,
  rawHeaderName?: unknown,
): DevnetRpcKeyBinding | null {
  if (typeof validatedRpcUrl !== 'string' || typeof rawKey !== 'string') return null;
  const key = rawKey.trim();
  if (
    key.length < DEVNET_RPC_API_KEY_MIN_CHARS ||
    key.length > DEVNET_RPC_API_KEY_MAX_CHARS ||
    !API_KEY_VALUE_RE.test(key)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(validatedRpcUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;
  const hostname = parsed.hostname.toLowerCase();
  if (isLoopbackHost(hostname) || isDisallowedNonPublicHost(hostname)) return null;
  const host = parsed.host.toLowerCase();

  let headerName: string = DEVNET_RPC_API_KEY_DEFAULT_HEADER;
  if (rawHeaderName !== undefined && rawHeaderName !== null) {
    if (typeof rawHeaderName !== 'string') return null;
    const trimmed = rawHeaderName.trim();
    if (trimmed.length > 0) {
      if (!API_KEY_HEADER_NAME_RE.test(trimmed)) return null;
      headerName = trimmed.toLowerCase();
    }
  }
  if (API_KEY_FORBIDDEN_HEADER_NAMES.has(headerName)) return null;

  return {
    host,
    headerName,
    headersFor(requestUrl: string): Record<string, string> {
      if (typeof requestUrl !== 'string') return {};
      let target: URL;
      try {
        target = new URL(requestUrl);
      } catch {
        return {};
      }
      if (target.protocol !== 'https:' || target.username !== '' || target.password !== '') return {};
      if (target.host.toLowerCase() !== host) return {};
      return { [headerName]: key };
    },
    redact(text: string): string {
      if (typeof text !== 'string') return text;
      let out = text.includes(key) ? text.split(key).join('[REDACTED]') : text;
      // The same key as it appears inside JSON text (quotes and backslashes escaped).
      const escaped = JSON.stringify(key).slice(1, -1);
      if (escaped !== key && out.includes(escaped)) out = out.split(escaped).join('[REDACTED]');
      // K-03: percent-encoded, base64/base64url-encoded, and separator-interleaved echoes of the key.
      const pct = Array.from(utf8(key), (b) => `%${b.toString(16).padStart(2, '0')}`).join('');
      const pctRe = new RegExp(pct.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      out = out.replace(pctRe, '[REDACTED]');
      const partialPct = encodeURIComponent(key);
      if (partialPct !== key) {
        const partialPctRe = new RegExp(partialPct.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
        out = out.replace(partialPctRe, '[REDACTED]');
      }
      const b64 = encodeBase64(utf8(key));
      const b64NoPad = b64.replace(/=+$/, '');
      const b64uNoPad = b64NoPad.replace(/\+/g, '-').replace(/\//g, '_');
      for (const variant of [b64, b64NoPad, b64uNoPad]) {
        if (variant.length >= 8 && out.includes(variant)) out = out.split(variant).join('[REDACTED]');
      }
      if (key.length >= 8 && key.length <= 128) {
        const sepPat = Array.from(key)
          .map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('[\\s._:/\\\\|-]{0,2}');
        out = out.replace(new RegExp(sepPat, 'g'), '[REDACTED]');
      }
      return out;
    },
  };
}

/** Reads the `Retry-After` of an HTTP 429. Only whole delta-seconds are understood; an HTTP-date is never waited for. */
export function classifyDevnetRpcRetryAfter(
  raw: string | null | undefined,
): { kind: DevnetRpcRetryAfterKind; delayMs: number | null } {
  if (raw === null || raw === undefined) return { kind: 'ABSENT', delayMs: DEVNET_RPC_DEFAULT_RETRY_DELAY_MS };
  const v = raw.trim();
  if (v.length === 0) return { kind: 'ABSENT', delayMs: DEVNET_RPC_DEFAULT_RETRY_DELAY_MS };
  if (!/^\d{1,9}$/.test(v)) return { kind: 'UNSUPPORTED', delayMs: null };
  const ms = Number(v) * 1000;
  if (ms > DEVNET_RPC_MAX_RETRY_AFTER_MS) return { kind: 'LONG', delayMs: null };
  return { kind: 'SHORT', delayMs: Math.max(DEVNET_RPC_MIN_RETRY_DELAY_MS, ms) };
}

/**
 * One-line form of a failure detail for a response header or an operator note, e.g.
 * `stage=GENESIS note=RPC_HTTP_429 status=429 host=rpc.example.org method=getGenesisHash attempts=2 retry_after=SHORT key=sent`.
 * Every field is re-validated here, so a detail object built elsewhere cannot smuggle free text through.
 */
export function formatDevnetRpcFailureDetail(
  d: DevnetRpcFailureDetail,
  opts?: { includeHost?: boolean },
): string {
  const stage = d.stage === 'SIMULATION' ? 'SIMULATION' : 'GENESIS';
  const method = d.method === 'simulateTransaction' ? 'simulateTransaction' : 'getGenesisHash';
  const note = typeof d.note === 'string' && FAILURE_NOTE_RE.test(d.note) ? d.note : 'UNKNOWN';
  const host = typeof d.host === 'string' && FAILURE_HOST_RE.test(d.host) ? d.host : 'UNKNOWN';
  const status =
    typeof d.httpStatus === 'number' && Number.isSafeInteger(d.httpStatus) && d.httpStatus >= 100 && d.httpStatus <= 599
      ? String(d.httpStatus)
      : 'none';
  const attempts = Number.isSafeInteger(d.attempts) && d.attempts >= 0 && d.attempts <= 9 ? String(d.attempts) : '0';
  const retryAfter =
    d.retryAfter === 'ABSENT' || d.retryAfter === 'SHORT' || d.retryAfter === 'LONG' || d.retryAfter === 'UNSUPPORTED'
      ? d.retryAfter
      : 'none';
  const hostPart = opts?.includeHost === false ? '' : ` host=${host}`;
  return `stage=${stage} note=${note} status=${status}${hostPart} method=${method} attempts=${attempts} retry_after=${retryAfter} key=${d.keyHeaderSent === true ? 'sent' : 'none'}`;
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

interface JsonRpcPostMeta {
  /** HTTP status of the last response received, or null. */
  httpStatus: number | null;
  /** Requests actually sent. */
  attempts: number;
  retryAfter: DevnetRpcRetryAfterKind | null;
  keyHeaderSent: boolean;
}

type JsonRpcPostResult =
  | ({ ok: true; result: unknown } & JsonRpcPostMeta)
  | ({ ok: false; note: string } & JsonRpcPostMeta);

interface JsonRpcPostOptions {
  keyBinding: DevnetRpcKeyBinding | null;
  sleepFn: (ms: number) => Promise<void>;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function postJsonRpc(
  fetchFn: FetchLike,
  url: string,
  id: number,
  method: 'getGenesisHash' | 'simulateTransaction',
  params: unknown[],
  timeoutMs: number,
  maxBodyBytes: number,
  opts: JsonRpcPostOptions,
): Promise<JsonRpcPostResult> {
  const meta: JsonRpcPostMeta = { httpStatus: null, attempts: 0, retryAfter: null, keyHeaderSent: false };
  if (timeoutMs <= 0) return { ok: false, note: 'RPC_TIMEOUT', ...meta };
  const ctrl = new AbortController();
  let timedOut = false;
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  // Built once: a retried request is byte-identical (same URL, same headers, same body string).
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const keyHeaders = opts.keyBinding ? opts.keyBinding.headersFor(url) : {};
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    ...keyHeaders,
  };
  meta.keyHeaderSent = Object.keys(keyHeaders).length > 0;

  try {
    let res: Response | null = null;
    for (;;) {
      meta.attempts += 1;
      try {
        res = await fetchFn(url, {
          method: 'POST',
          headers: { ...headers },
          body,
          // Never follow a redirect: the body and the key header must not reach a second host.
          redirect: 'manual',
          signal: ctrl.signal,
        });
      } catch {
        return { ok: false, note: timedOut ? 'RPC_TIMEOUT' : 'RPC_NETWORK_ERROR', ...meta };
      }
      meta.httpStatus = Number.isSafeInteger(res.status) ? res.status : null;

      if (res.status !== 429) break;

      // HTTP 429 only: one retry of the identical request when the provider asks for a short wait (or names none)
      // and that wait fits inside the remaining deadline. Anything else fails closed below.
      const retryAfter = classifyDevnetRpcRetryAfter(res.headers.get('retry-after'));
      meta.retryAfter = retryAfter.kind;
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (
        meta.attempts > DEVNET_RPC_MAX_RATE_LIMIT_RETRIES ||
        retryAfter.delayMs === null ||
        retryAfter.delayMs >= remainingMs
      ) {
        break;
      }
      await discardResponse(res);
      await opts.sleepFn(retryAfter.delayMs);
      if (timedOut || ctrl.signal.aborted) return { ok: false, note: 'RPC_TIMEOUT', ...meta };
    }
    if (res === null) return { ok: false, note: 'RPC_NETWORK_ERROR', ...meta };

    if (res.status < 200 || res.status > 299) {
      await discardResponse(res);
      return { ok: false, note: `RPC_HTTP_${res.status}`, ...meta };
    }

    const cl = res.headers.get('content-length');
    if (cl !== null && /^\d{1,15}$/.test(cl.trim()) && Number(cl.trim()) > maxBodyBytes) {
      await discardResponse(res);
      return { ok: false, note: 'RPC_RESPONSE_TOO_LARGE', ...meta };
    }

    const bytes = await readBoundedBody(res, maxBodyBytes);
    if (bytes === null) return { ok: false, note: 'RPC_RESPONSE_TOO_LARGE', ...meta };

    let text: string;
    try {
      text = utf8Decoder.decode(bytes);
    } catch {
      return { ok: false, note: 'RPC_INVALID_UTF8', ...meta };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, note: 'RPC_INVALID_JSON', ...meta };
    }

    if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || parsed.id !== id) {
      return { ok: false, note: 'RPC_MALFORMED_ENVELOPE', ...meta };
    }
    if (parsed.error !== undefined) {
      const code = isPlainObject(parsed.error) && Number.isSafeInteger(parsed.error.code)
        ? String(parsed.error.code)
        : 'UNKNOWN';
      return { ok: false, note: `RPC_ERROR_${code}`, ...meta };
    }
    if (!('result' in parsed)) {
      return { ok: false, note: 'RPC_MISSING_RESULT', ...meta };
    }
    return { ok: true, result: parsed.result, ...meta };
  } catch {
    return { ok: false, note: timedOut ? 'RPC_TIMEOUT' : 'RPC_NETWORK_ERROR', ...meta };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `redact` runs on the provider's text BEFORE it is cleaned and cut to length, so a provider key the provider echoed can
 * never survive in part at the cut.
 */
function formatSimulationErr(err: unknown, redact: (text: string) => string = (t) => t): string {
  if (typeof err === 'string') {
    const cleaned = redact(err).replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 96);
    return cleaned.length > 0 ? `SIMULATION_ERR:${cleaned}` : 'SIMULATION_ERR';
  }
  try {
    const raw = JSON.stringify(err);
    if (typeof raw === 'string' && raw.length > 0) {
      const cleaned = redact(raw).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128);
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
    rpcFailure?: DevnetRpcFailureDetail,
  ): VerifyDevnetTxRpcResult => ({
    ok: false,
    observedGenesisHash,
    simulatedOk: false,
    simulationError,
    unitsConsumed,
    coinGeckoUsed: false,
    errorCode,
    ...(rpcFailure !== undefined ? { rpcFailure } : {}),
  });

  if (!isPlainObject(input)) {
    return fail('INVALID_RPC_URL', 'INVALID_INPUT');
  }

  const urlCheck = validateDevnetRpcUrl(input.rpcUrl, {
    allowInsecureLocalhost: input.allowInsecureLocalhost === true,
  });
  if (!urlCheck.ok) {
    return fail(urlCheck.code, urlCheck.reason);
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
  const deadlineMs = Date.now() + timeoutMs;
  // Optional provider key, bound to the exact https host of the validated URL (null: nothing is attached).
  const keyBinding = bindDevnetRpcApiKey(urlCheck.url, input.rpcApiKey, input.rpcApiKeyHeader);
  const postOpts: JsonRpcPostOptions = {
    keyBinding,
    sleepFn: typeof input.sleepFn === 'function' ? input.sleepFn : defaultSleep,
  };
  const failureHost = FAILURE_HOST_RE.test(urlCheck.hostname) ? urlCheck.hostname : 'UNKNOWN';
  const detail = (
    stage: 'GENESIS' | 'SIMULATION',
    note: string,
    meta: JsonRpcPostMeta,
  ): DevnetRpcFailureDetail => ({
    stage,
    method: stage === 'GENESIS' ? 'getGenesisHash' : 'simulateTransaction',
    host: failureHost,
    note: FAILURE_NOTE_RE.test(note) ? note : 'UNKNOWN',
    httpStatus: meta.httpStatus,
    attempts: meta.attempts,
    retryAfter: meta.retryAfter,
    keyHeaderSent: meta.keyHeaderSent,
  });

  // Step 1: Verify cluster genesis hash === SOLANA_DEVNET_GENESIS_HASH
  const genesisRes = await postJsonRpc(
    fetchFn,
    urlCheck.url,
    1,
    'getGenesisHash',
    [],
    Math.max(1, deadlineMs - Date.now()),
    maxBodyBytes,
    postOpts,
  );
  if (!genesisRes.ok) {
    return fail(
      'DEVNET_RPC_UNAVAILABLE',
      `GENESIS_${genesisRes.note}`,
      null,
      null,
      detail('GENESIS', genesisRes.note, genesisRes),
    );
  }
  if (typeof genesisRes.result !== 'string' || !isSolanaAddress(genesisRes.result)) {
    return fail(
      'DEVNET_RPC_UNAVAILABLE',
      'INVALID_GENESIS_HASH_RESPONSE',
      null,
      null,
      detail('GENESIS', 'INVALID_GENESIS_HASH_RESPONSE', genesisRes),
    );
  }

  const observedGenesisHash = genesisRes.result;
  if (observedGenesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
    return fail(
      'NON_DEVNET_CLUSTER_FORBIDDEN',
      'NON_DEVNET_CLUSTER_FORBIDDEN',
      observedGenesisHash,
      null,
      detail('GENESIS', 'NON_DEVNET_CLUSTER_FORBIDDEN', genesisRes),
    );
  }

  // Step 2: Simulate unsigned wire Transaction on verified devnet RPC (NEVER broadcast)
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return fail(
      'DEVNET_SIMULATION_FAILED',
      'SIMULATION_RPC_TIMEOUT',
      observedGenesisHash,
      null,
      detail('SIMULATION', 'RPC_TIMEOUT', { httpStatus: null, attempts: 0, retryAfter: null, keyHeaderSent: false }),
    );
  }

  const simRes = await postJsonRpc(
    fetchFn,
    urlCheck.url,
    2,
    'simulateTransaction',
    [
      unsignedTxBase64,
      {
        encoding: 'base64',
        sigVerify: false,
        replaceRecentBlockhash: true,
        commitment: 'processed',
      },
    ],
    remainingMs,
    maxBodyBytes,
    postOpts,
  );
  if (!simRes.ok) {
    return fail(
      'DEVNET_SIMULATION_FAILED',
      `SIMULATION_${simRes.note}`,
      observedGenesisHash,
      null,
      detail('SIMULATION', simRes.note, simRes),
    );
  }

  const simBody = simRes.result;
  if (
    !isPlainObject(simBody) ||
    !isPlainObject(simBody.context) ||
    !isNonNegSafeInt(simBody.context.slot) ||
    !isPlainObject(simBody.value) ||
    !('err' in simBody.value)
  ) {
    return fail(
      'DEVNET_SIMULATION_FAILED',
      'INVALID_SIMULATION_RESPONSE',
      observedGenesisHash,
      null,
      detail('SIMULATION', 'INVALID_SIMULATION_RESPONSE', simRes),
    );
  }

  const unitsConsumed = isNonNegSafeInt(simBody.value.unitsConsumed) ? simBody.value.unitsConsumed : null;
  if (simBody.value.err !== null) {
    // The provider's own error text is kept (bounded) for the caller's reason, with the key redacted in case the provider
    // echoed it; the structured detail carries fixed vocabulary only.
    return fail(
      'DEVNET_SIMULATION_FAILED',
      formatSimulationErr(simBody.value.err, keyBinding ? (t) => keyBinding.redact(t) : undefined),
      observedGenesisHash,
      unitsConsumed,
      detail('SIMULATION', 'SIMULATION_ERR', simRes),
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
