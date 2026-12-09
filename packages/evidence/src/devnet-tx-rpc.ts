/**
 * Additive pure Web-Standards Solana devnet JSON-RPC verifier & transaction simulator.
 *
 * Security invariants (fail-closed):
 *  - Rejects non-HTTPS RPC URLs (except explicit test-mode loopback http://127.0.0.1 / http://localhost).
 *  - Rejects known mainnet / testnet / CoinGecko / forbidden relay hostnames before any network I/O.
 *  - Calls ONLY `getGenesisHash` and `simulateTransaction` — NEVER `sendTransaction`, NEVER CoinGecko (`coinGeckoUsed: false`).
 *  - Requires `getGenesisHash` === SOLANA_DEVNET_GENESIS_HASH before invoking `simulateTransaction`.
 *  - Wraps the serialized message into an unsigned wire Transaction with zero-filled 64-byte signature slot(s) and
 *    simulates with `{ encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }`.
 *  - Enforces bounded timeouts (AbortController covering headers + body), `redirect: "manual"`, and streamed response byte caps.
 *  - Optional provider key (D-07 + Helius query-key compatibility): bound ONLY when the request URL is https and its host is
 *    exactly the host of the primary validated devnet RPC URL (never sent to secondary fallback hosts and never on redirects).
 *    The key is never placed in a result, a failure detail, a usage header, or a thrown error.
 *  - HTTP 429 with a short or absent `Retry-After` (unless daily quota is exhausted `x-ratelimit-remaining-day: 0`) is retried
 *    once with the byte-identical request inside the same deadline. Multi-provider `rpcUrls` fail over across independent
 *    Devnet providers on retryable upstream errors while failing closed on cluster mismatch or on-chain simulation errors.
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
export const DEVNET_RPC_DEFAULT_GENESIS_CACHE_TTL_MS = 3_600_000 as const;
const MAX_REQUIRED_SIGNATURES = 16;
const SIGNATURE_BYTE_LENGTH = 64;

/** Default request header that carries the optional provider key on header-authenticated providers. */
export const DEVNET_RPC_API_KEY_DEFAULT_HEADER = 'x-api-key' as const;
export const DEVNET_RPC_API_KEY_MIN_CHARS = 8 as const;
export const DEVNET_RPC_API_KEY_MAX_CHARS = 512 as const;
/** Extra attempts per JSON-RPC call after an HTTP 429 on a single provider (never after non-429 outcomes). */
export const DEVNET_RPC_MAX_RATE_LIMIT_RETRIES = 1 as const;
/** A `Retry-After` longer than this is not waited for on the same provider: the call fails or fails over at once. */
export const DEVNET_RPC_MAX_RETRY_AFTER_MS = 2_000 as const;
/** Wait before the retry when the 429 carries no `Retry-After` (unless 1-RPS Kong header asks for 1.15s). */
export const DEVNET_RPC_DEFAULT_RETRY_DELAY_MS = 400 as const;
const DEVNET_RPC_MIN_RETRY_DELAY_MS = 100;
const DEVNET_RPC_KONG_1RPS_RETRY_DELAY_MS = 1_150;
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
const USAGE_DIGIT_RE = /^\d{1,9}$/;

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
const HELIUS_HOST_RE = /(^|\.)(helius-rpc\.com|helius\.xyz)$/i;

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
  /** Whether the provider key was attached on the request. Says nothing about the key itself. */
  keyHeaderSent: boolean;
}

/**
 * Sanitized cross-Worker quota coordination telemetry for authenticated partner Workers (`x-sentinel-rpc-usage`).
 * Never contains paths, query strings, keys, or provider error text.
 */
export interface DevnetRpcUsageDetail {
  host: string;
  calls: number;
  genesisCached: boolean;
  remainingSec: string | null;
  remainingDay: string | null;
  cooledHosts: string[];
  keyUsed: boolean;
}

/**
 * A provider key bound to one exact https host. The key is held in a closure, so serialising or logging the binding
 * cannot reveal it. Supports header mode (`x-api-key` / custom header) and Helius query mode (`?api-key=`).
 */
export interface DevnetRpcKeyBinding {
  /** Exact lower-case `host[:port]` the key belongs to. */
  readonly host: string;
  readonly headerName: string;
  readonly authMode: 'header' | 'query';
  /** The key header for `requestUrl`: empty in query mode or unless `requestUrl` matches `https://${host}` without credentials. */
  headersFor(requestUrl: string): Record<string, string>;
  /** The effective fetch URL for `requestUrl`: attaches `?api-key=` only in query mode when `requestUrl` matches `https://${host}`. */
  urlFor(requestUrl: string): string;
  /** True when the provider key is attached (via header or query) to `requestUrl`. */
  keySentFor(requestUrl: string): boolean;
  /** Replaces every occurrence of the key in `text` (plain, JSON-escaped, percent, base64/base64url, and separator-interleaved). */
  redact(text: string): string;
}

export interface ExtractedServerDevnetRpcUrl {
  cleanUrl: string;
  embeddedApiKey?: string;
  embeddedKeyHeaderSpec?: string;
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
  /** Optional pre-loaded durable DO genesis verification timestamps keyed by clean canonical URL. */
  durableGenesisUntilByUrl?: Readonly<Record<string, number>>;
  /** Optional callback invoked when a clean canonical URL newly passes `getGenesisHash === SOLANA_DEVNET_GENESIS_HASH`. */
  onGenesisVerified?: (cleanUrl: string, verifiedUntilMs: number) => void | Promise<void>;
  nowMs?: number;
  /** Optional provider key (a Worker SECRET). Bound strictly to the primary `rpcUrl` host ONLY (never sent to fallbacks). */
  rpcApiKey?: string;
  /** Optional header name for `rpcApiKey` (default `x-api-key`; auto `query:api-key` on `*.helius-rpc.com` when unset). */
  rpcApiKeyHeader?: string;
  /** When true, populates `rpcUsage` on the returned result for cross-Worker quota coordination (`x-sentinel-rpc-usage`). */
  includeRpcUsage?: boolean;
  /** Test seam: the wait before a 429 retry or 1-RPS pace. Defaults to a timer. */
  sleepFn?: (ms: number) => Promise<void>;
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
  /** Present whenever outbound RPC activity occurred or cached genesis was used. Sanitized cross-Worker quota telemetry. */
  rpcUsage?: DevnetRpcUsageDetail;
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
 * Extracts an embedded `?api-key=<SECRET>` or `?apikey=<SECRET>` from a server-configured Worker Secret URL
 * (such as `https://devnet.helius-rpc.com/?api-key=<UUID>`), returning the stripped keyless URL so the secret
 * never enters validated URL lists, cache maps, headers, or logs. Leaves non-matching URLs untouched for normal validation.
 */
export function extractServerDevnetRpcUrlSecret(rawUrl: string): ExtractedServerDevnetRpcUrl {
  const trimmed = rawUrl.trim();
  if (!trimmed.includes('?') || CONTROL_OR_SPACE_RE.test(trimmed) || trimmed.length > DEVNET_RPC_MAX_URL_CHARS) {
    return { cleanUrl: trimmed };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { cleanUrl: trimmed };
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return { cleanUrl: trimmed };
  }
  if (NON_DEVNET_QUERY_RE.test(parsed.search)) {
    return { cleanUrl: trimmed };
  }
  const params = [...parsed.searchParams.entries()];
  if (params.length !== 1) {
    return { cleanUrl: trimmed };
  }
  const [paramName, paramVal] = params[0]!;
  const lowerParam = paramName.toLowerCase();
  if (lowerParam !== 'api-key' && lowerParam !== 'apikey') {
    return { cleanUrl: trimmed };
  }
  if (
    paramVal.length < DEVNET_RPC_API_KEY_MIN_CHARS ||
    paramVal.length > DEVNET_RPC_API_KEY_MAX_CHARS ||
    !API_KEY_VALUE_RE.test(paramVal)
  ) {
    return { cleanUrl: trimmed };
  }
  parsed.search = '';
  return {
    cleanUrl: parsed.toString(),
    embeddedApiKey: paramVal,
    embeddedKeyHeaderSpec: `query:${lowerParam}`,
  };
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

function matchesPinnedHttpsHost(requestUrl: string, pinnedHost: string): URL | null {
  if (typeof requestUrl !== 'string') return null;
  let target: URL;
  try {
    target = new URL(requestUrl);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' || target.username !== '' || target.password !== '') return null;
  if (target.host.toLowerCase() !== pinnedHost) return null;
  return target;
}

function buildKeyRedactor(key: string): (text: string) => string {
  const escaped = JSON.stringify(key).slice(1, -1);
  const pct = Array.from(utf8(key), (b) => `%${b.toString(16).padStart(2, '0')}`).join('');
  const pctRe = new RegExp(pct.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const partialPct = encodeURIComponent(key);
  const partialPctRe =
    partialPct !== key ? new RegExp(partialPct.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null;
  const b64 = encodeBase64(utf8(key));
  const b64NoPad = b64.replace(/=+$/, '');
  const b64uNoPad = b64NoPad.replace(/\+/g, '-').replace(/\//g, '_');
  const sepRe =
    key.length >= 8 && key.length <= 128
      ? new RegExp(
          Array.from(key)
            .map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('[\\s._:/\\\\|-]{0,2}'),
          'g',
        )
      : null;

  return (text: string): string => {
    if (typeof text !== 'string') return text;
    let out = text.includes(key) ? text.split(key).join('[REDACTED]') : text;
    if (escaped !== key && out.includes(escaped)) out = out.split(escaped).join('[REDACTED]');
    out = out.replace(pctRe, '[REDACTED]');
    if (partialPctRe) out = out.replace(partialPctRe, '[REDACTED]');
    for (const variant of [b64, b64NoPad, b64uNoPad]) {
      if (variant.length >= 8 && out.includes(variant)) out = out.split(variant).join('[REDACTED]');
    }
    if (sepRe) out = out.replace(sepRe, '[REDACTED]');
    return out;
  };
}

/**
 * Binds an optional provider key to the exact https host of an already validated devnet RPC URL.
 *
 * Defaults to `x-api-key` header attachment, and automatically selects `?api-key=` query attachment on Helius hosts
 * (`*.helius-rpc.com` / `*.helius.xyz`) when `rawHeaderName` is unset or explicitly `'query:api-key'` / `'query:apikey'`.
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

  let authMode: 'header' | 'query' = 'header';
  let queryParamName = 'api-key';
  let headerName: string = DEVNET_RPC_API_KEY_DEFAULT_HEADER;

  if (rawHeaderName !== undefined && rawHeaderName !== null) {
    if (typeof rawHeaderName !== 'string') return null;
    const trimmed = rawHeaderName.trim();
    if (trimmed.length > 0) {
      const lower = trimmed.toLowerCase();
      if (lower === 'query:api-key' || lower === 'query:apikey') {
        authMode = 'query';
        queryParamName = lower.slice(6);
        headerName = lower;
      } else {
        if (!API_KEY_HEADER_NAME_RE.test(trimmed)) return null;
        headerName = lower;
      }
    } else if (HELIUS_HOST_RE.test(hostname)) {
      authMode = 'query';
      queryParamName = 'api-key';
    }
  } else if (HELIUS_HOST_RE.test(hostname)) {
    authMode = 'query';
    queryParamName = 'api-key';
  }

  if (authMode === 'header' && API_KEY_FORBIDDEN_HEADER_NAMES.has(headerName)) {
    return null;
  }

  const redact = buildKeyRedactor(key);

  return {
    host,
    headerName,
    authMode,
    headersFor(requestUrl: string): Record<string, string> {
      if (authMode !== 'header') return {};
      const target = matchesPinnedHttpsHost(requestUrl, host);
      if (!target) return {};
      return { [headerName]: key };
    },
    urlFor(requestUrl: string): string {
      if (authMode !== 'query') return requestUrl;
      const target = matchesPinnedHttpsHost(requestUrl, host);
      if (!target) return requestUrl;
      target.searchParams.set(queryParamName, key);
      return target.toString();
    },
    keySentFor(requestUrl: string): boolean {
      return matchesPinnedHttpsHost(requestUrl, host) !== null;
    },
    redact,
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
 * One-line form of a failure detail for a response header or an operator note.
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
 * Formats sanitized cross-Worker quota usage telemetry (`x-sentinel-rpc-usage`) for authenticated API-key callers.
 */
export function formatDevnetRpcUsageDetail(u: DevnetRpcUsageDetail): string {
  const host = typeof u.host === 'string' && FAILURE_HOST_RE.test(u.host) ? u.host : 'unknown';
  const calls = Number.isSafeInteger(u.calls) && u.calls >= 0 && u.calls <= 99 ? String(u.calls) : '0';
  const genesisCached = u.genesisCached ? '1' : '0';
  const remSec = typeof u.remainingSec === 'string' && USAGE_DIGIT_RE.test(u.remainingSec) ? u.remainingSec : 'na';
  const remDay = typeof u.remainingDay === 'string' && USAGE_DIGIT_RE.test(u.remainingDay) ? u.remainingDay : 'na';
  const cooled = Array.isArray(u.cooledHosts)
    ? u.cooledHosts
        .filter((h) => typeof h === 'string' && FAILURE_HOST_RE.test(h))
        .slice(0, 6)
        .join(',')
    : '';
  const cooledVal = cooled.length > 0 ? cooled : 'none';
  const keyVal = u.keyUsed ? '1' : '0';
  return `host=${host};calls=${calls};genesis_cached=${genesisCached};rem_sec=${remSec};rem_day=${remDay};cooled=${cooledVal};key=${keyVal}`;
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
  out[0] = numRequiredSignatures;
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
  httpStatus: number | null;
  attempts: number;
  retryAfter: DevnetRpcRetryAfterKind | null;
  keyHeaderSent: boolean;
  remainingSec: string | null;
  remainingDay: string | null;
  rpcCode: number | null;
  retryableAcrossProviders: boolean;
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

function isRetryableRpcErrorCode(code: number | null): boolean {
  if (code === null) return false;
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

async function postJsonRpcSingleAttempt(
  fetchFn: FetchLike,
  canonicalUrl: string,
  id: number,
  method: 'getGenesisHash' | 'simulateTransaction',
  params: unknown[],
  timeoutMs: number,
  maxBodyBytes: number,
  keyBinding: DevnetRpcKeyBinding | null,
): Promise<{
  ok: boolean;
  result?: unknown;
  note?: string;
  httpStatus: number | null;
  retryAfterHeader: string | null;
  remainingSec: string | null;
  remainingDay: string | null;
  rpcCode: number | null;
  keyHeaderSent: boolean;
  retryableAcrossProviders: boolean;
}> {
  const keyHeaders = keyBinding ? keyBinding.headersFor(canonicalUrl) : {};
  const effectiveUrl = keyBinding ? keyBinding.urlFor(canonicalUrl) : canonicalUrl;
  const keyHeaderSent = keyBinding ? keyBinding.keySentFor(canonicalUrl) : false;

  if (timeoutMs <= 0) {
    return {
      ok: false,
      note: 'RPC_TIMEOUT',
      httpStatus: null,
      retryAfterHeader: null,
      remainingSec: null,
      remainingDay: null,
      rpcCode: null,
      keyHeaderSent: false,
      retryableAcrossProviders: true,
    };
  }

  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);

  try {
    let res: Response;
    try {
      res = await fetchFn(effectiveUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...keyHeaders,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'manual',
        signal: ctrl.signal,
      });
    } catch {
      return {
        ok: false,
        note: timedOut ? 'RPC_TIMEOUT' : 'RPC_NETWORK_ERROR',
        httpStatus: null,
        retryAfterHeader: null,
        remainingSec: null,
        remainingDay: null,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders: true,
      };
    }

    const retryAfterHeader = res.headers.get('retry-after');
    const remainingDay = res.headers.get('x-ratelimit-remaining-day')?.trim() ?? null;
    const remainingSec = res.headers.get('x-ratelimit-remaining-sec')?.trim() ?? null;

    if (res.status < 200 || res.status > 299) {
      await discardResponse(res);
      const isRedirect = res.status >= 300 && res.status < 400;
      const retryableAcrossProviders =
        !isRedirect &&
        (res.status === 402 || res.status === 403 || res.status === 408 || res.status === 429 || res.status >= 500);
      return {
        ok: false,
        note: `RPC_HTTP_${res.status}`,
        httpStatus: res.status,
        retryAfterHeader,
        remainingSec,
        remainingDay,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders,
      };
    }

    const cl = res.headers.get('content-length');
    if (cl !== null && /^\d{1,15}$/.test(cl.trim()) && Number(cl.trim()) > maxBodyBytes) {
      await discardResponse(res);
      return {
        ok: false,
        note: 'RPC_RESPONSE_TOO_LARGE',
        httpStatus: res.status,
        retryAfterHeader: null,
        remainingSec,
        remainingDay,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders: false,
      };
    }

    const bytes = await readBoundedBody(res, maxBodyBytes);
    if (bytes === null) {
      return {
        ok: false,
        note: 'RPC_RESPONSE_TOO_LARGE',
        httpStatus: res.status,
        retryAfterHeader: null,
        remainingSec,
        remainingDay,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders: false,
      };
    }

    let text: string;
    try {
      text = utf8Decoder.decode(bytes);
    } catch {
      return {
        ok: false,
        note: 'RPC_INVALID_UTF8',
        httpStatus: res.status,
        retryAfterHeader: null,
        remainingSec,
        remainingDay,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders: false,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return {
        ok: false,
        note: 'RPC_INVALID_JSON',
        httpStatus: res.status,
        retryAfterHeader: null,
        remainingSec,
        remainingDay,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders: false,
      };
    }

    if (!isPlainObject(parsed) || parsed.jsonrpc !== '2.0' || parsed.id !== id) {
      return {
        ok: false,
        note: 'RPC_MALFORMED_ENVELOPE',
        httpStatus: res.status,
        retryAfterHeader: null,
        remainingSec,
        remainingDay,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders: false,
      };
    }

    if (parsed.error !== undefined) {
      const numCode =
        isPlainObject(parsed.error) && Number.isSafeInteger(parsed.error.code)
          ? (parsed.error.code as number)
          : null;
      const code = numCode !== null ? String(numCode) : 'UNKNOWN';
      return {
        ok: false,
        note: `RPC_ERROR_${code}`,
        httpStatus: res.status,
        retryAfterHeader,
        remainingSec,
        remainingDay,
        rpcCode: numCode,
        keyHeaderSent,
        retryableAcrossProviders: isRetryableRpcErrorCode(numCode),
      };
    }

    if (!('result' in parsed)) {
      return {
        ok: false,
        note: 'RPC_MISSING_RESULT',
        httpStatus: res.status,
        retryAfterHeader: null,
        remainingSec,
        remainingDay,
        rpcCode: null,
        keyHeaderSent,
        retryableAcrossProviders: false,
      };
    }

    return {
      ok: true,
      result: parsed.result,
      httpStatus: res.status,
      retryAfterHeader: null,
      remainingSec,
      remainingDay,
      rpcCode: null,
      keyHeaderSent,
      retryableAcrossProviders: false,
    };
  } catch {
    return {
      ok: false,
      note: timedOut ? 'RPC_TIMEOUT' : 'RPC_NETWORK_ERROR',
      httpStatus: null,
      retryAfterHeader: null,
      remainingSec: null,
      remainingDay: null,
      rpcCode: null,
      keyHeaderSent,
      retryableAcrossProviders: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function postJsonRpc(
  fetchFn: FetchLike,
  canonicalUrl: string,
  id: number,
  method: 'getGenesisHash' | 'simulateTransaction',
  params: unknown[],
  budgetMs: number,
  maxBodyBytes: number,
  opts: JsonRpcPostOptions,
): Promise<JsonRpcPostResult> {
  const stepDeadlineMs = Date.now() + budgetMs;
  let attempts = 0;
  let lastRetryAfter: DevnetRpcRetryAfterKind | null = null;

  for (;;) {
    const remainingBeforeAttempt = stepDeadlineMs - Date.now();
    if (remainingBeforeAttempt <= 0) {
      return {
        ok: false,
        note: 'RPC_TIMEOUT',
        httpStatus: null,
        attempts,
        retryAfter: lastRetryAfter,
        keyHeaderSent: attempts > 0 && opts.keyBinding ? opts.keyBinding.keySentFor(canonicalUrl) : false,
        remainingSec: null,
        remainingDay: null,
        rpcCode: null,
        retryableAcrossProviders: true,
      };
    }

    attempts += 1;
    const single = await postJsonRpcSingleAttempt(
      fetchFn,
      canonicalUrl,
      id,
      method,
      params,
      remainingBeforeAttempt,
      maxBodyBytes,
      opts.keyBinding,
    );

    if (single.ok) {
      return {
        ok: true,
        result: single.result,
        httpStatus: single.httpStatus,
        attempts,
        retryAfter: lastRetryAfter,
        keyHeaderSent: single.keyHeaderSent,
        remainingSec: single.remainingSec,
        remainingDay: single.remainingDay,
        rpcCode: null,
        retryableAcrossProviders: false,
      };
    }

    if (single.httpStatus === 429) {
      const classified = classifyDevnetRpcRetryAfter(single.retryAfterHeader);
      lastRetryAfter = classified.kind;
      // Skip same-host retry immediately when daily quota is exhausted (`x-ratelimit-remaining-day: 0`).
      const dailyExhausted = single.remainingDay === '0';
      const kong1RpsNeedMs =
        !dailyExhausted && classified.kind === 'ABSENT' && single.remainingSec === '0'
          ? DEVNET_RPC_KONG_1RPS_RETRY_DELAY_MS
          : classified.delayMs;
      if (
        !dailyExhausted &&
        attempts <= DEVNET_RPC_MAX_RATE_LIMIT_RETRIES &&
        kong1RpsNeedMs !== null &&
        stepDeadlineMs - Date.now() >= kong1RpsNeedMs + DEVNET_RPC_MIN_TIMEOUT_MS
      ) {
        await opts.sleepFn(kong1RpsNeedMs);
        continue;
      }
    }

    return {
      ok: false,
      note: single.note ?? 'RPC_NETWORK_ERROR',
      httpStatus: single.httpStatus,
      attempts,
      retryAfter: single.httpStatus === 429 ? lastRetryAfter : null,
      keyHeaderSent: single.keyHeaderSent,
      remainingSec: single.remainingSec,
      remainingDay: single.remainingDay,
      rpcCode: single.rpcCode,
      retryableAcrossProviders: single.retryableAcrossProviders,
    };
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
    const cooldownMs = failure.retryAfter === 'LONG' ? 45_000 : 15_000;
    pool.cooldownUntil.set(url, { untilMs: nowMs + cooldownMs, note: failure.note });
    return;
  }
  if (failure.retryableAcrossProviders) {
    pool.cooldownUntil.set(url, { untilMs: nowMs + 12_000, note: failure.note });
  }
}

function listCooledPoolHosts(pool: DevnetTxRpcPoolState | undefined, nowMs: number): string[] {
  if (!pool) return [];
  const hosts: string[] = [];
  for (const [u, entry] of pool.cooldownUntil.entries()) {
    if (nowMs < entry.untilMs) {
      try {
        const h = new URL(u).hostname.toLowerCase();
        if (FAILURE_HOST_RE.test(h) && !hosts.includes(h)) hosts.push(h);
      } catch {
        /* ignore */
      }
    }
  }
  return hosts;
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

function formatSimulationErr(err: unknown, redact?: (text: string) => string): string {
  const applyRedact = (s: string): string => (redact ? redact(s) : s);
  if (typeof err === 'string') {
    const scrubbed = applyRedact(err);
    const cleaned = scrubbed.replace(/[^A-Za-z0-9_.:/-]/g, '').slice(0, 96);
    return cleaned.length > 0 ? `SIMULATION_ERR:${cleaned}` : 'SIMULATION_ERR';
  }
  try {
    const raw = JSON.stringify(err);
    if (typeof raw === 'string' && raw.length > 0) {
      const scrubbed = applyRedact(raw);
      const cleaned = scrubbed.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128);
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
    rpcUsage?: DevnetRpcUsageDetail,
  ): VerifyDevnetTxRpcResult => ({
    ok: false,
    observedGenesisHash,
    simulatedOk: false,
    simulationError,
    unitsConsumed,
    coinGeckoUsed: false,
    errorCode,
    ...(rpcFailure !== undefined ? { rpcFailure } : {}),
    ...(input.includeRpcUsage === true && rpcUsage !== undefined ? { rpcUsage } : {}),
  });

  if (!isPlainObject(input)) {
    return fail('INVALID_RPC_URL', 'INVALID_INPUT');
  }

  const allowInsecureLocalhost = input.allowInsecureLocalhost === true;
  const rawPrimaryInput = typeof input.rpcUrl === 'string' ? extractServerDevnetRpcUrlSecret(input.rpcUrl) : null;
  const rawCandidateList =
    Array.isArray(input.rpcUrls) && input.rpcUrls.length > 0
      ? input.rpcUrls
      : [input.rpcUrl];

  const normalizedCandidates: Array<{ url: string; hostname: string }> = [];
  const seenNormalized = new Set<string>();
  let primaryExtractedKey: string | undefined;
  let primaryExtractedHeaderSpec: string | undefined;

  for (let i = 0; i < rawCandidateList.length; i++) {
    const rawCandidate = rawCandidateList[i];
    const extracted: ExtractedServerDevnetRpcUrl | null =
      typeof rawCandidate === 'string' ? extractServerDevnetRpcUrlSecret(rawCandidate) : null;
    const urlCheck = validateDevnetRpcUrl(extracted ? extracted.cleanUrl : rawCandidate, { allowInsecureLocalhost });
    if (!urlCheck.ok) {
      return fail(urlCheck.code, urlCheck.reason);
    }
    if (i === 0) {
      primaryExtractedKey = extracted?.embeddedApiKey ?? rawPrimaryInput?.embeddedApiKey;
      primaryExtractedHeaderSpec = extracted?.embeddedKeyHeaderSpec ?? rawPrimaryInput?.embeddedKeyHeaderSpec;
    }
    if (!seenNormalized.has(urlCheck.url)) {
      seenNormalized.add(urlCheck.url);
      normalizedCandidates.push({ url: urlCheck.url, hostname: urlCheck.hostname });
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
  const sleepFn = typeof input.sleepFn === 'function' ? input.sleepFn : defaultSleep;
  const startNowMs = typeof input.nowMs === 'number' && Number.isSafeInteger(input.nowMs) ? input.nowMs : Date.now();

  // Bind optional provider key STRICTLY to the primary configured URL host ONLY (never forwarded to fallback hosts).
  const primaryCandidate = normalizedCandidates[0]!;
  const effectiveKey =
    typeof input.rpcApiKey === 'string' && input.rpcApiKey.trim().length > 0
      ? input.rpcApiKey
      : primaryExtractedKey;
  const effectiveKeyHeader =
    typeof input.rpcApiKeyHeader === 'string' && input.rpcApiKeyHeader.trim().length > 0
      ? input.rpcApiKeyHeader
      : primaryExtractedHeaderSpec;
  const primaryKeyBinding = bindDevnetRpcApiKey(primaryCandidate.url, effectiveKey, effectiveKeyHeader);

  // Seed in-memory pool from durable DO genesis cache when provided.
  if (pool && genesisCacheTtlMs > 0 && input.durableGenesisUntilByUrl && isPlainObject(input.durableGenesisUntilByUrl)) {
    for (const c of normalizedCandidates) {
      const durableUntil = input.durableGenesisUntilByUrl[c.url];
      if (typeof durableUntil === 'number' && Number.isSafeInteger(durableUntil) && durableUntil > startNowMs) {
        const existing = pool.verifiedGenesisUntil.get(c.url) ?? 0;
        if (durableUntil > existing) {
          pool.verifiedGenesisUntil.set(c.url, durableUntil);
        }
      }
    }
  }

  const hostnameByUrl = new Map<string, string>(normalizedCandidates.map((c) => [c.url, c.hostname]));
  const orderedUrls = orderPoolCandidates(
    normalizedCandidates.map((c) => c.url),
    pool,
    startNowMs,
  );
  const overallDeadlineMs = Date.now() + timeoutMs;

  let lastFailResult: VerifyDevnetTxRpcResult | null = null;

  for (let idx = 0; idx < orderedUrls.length; idx++) {
    const targetUrl = orderedUrls[idx]!;
    const targetHostname = hostnameByUrl.get(targetUrl) ?? 'UNKNOWN';
    const failureHost = FAILURE_HOST_RE.test(targetHostname) ? targetHostname : 'UNKNOWN';
    const hasMoreCandidates = idx < orderedUrls.length - 1;
    const candidateKeyBinding =
      primaryKeyBinding && primaryKeyBinding.keySentFor(targetUrl) ? primaryKeyBinding : null;
    const postOpts: JsonRpcPostOptions = {
      keyBinding: candidateKeyBinding,
      sleepFn,
    };

    const detail = (
      stage: 'GENESIS' | 'SIMULATION',
      note: string,
      meta: Pick<JsonRpcPostMeta, 'httpStatus' | 'attempts' | 'retryAfter' | 'keyHeaderSent'>,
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

    const nowCheckMs = typeof input.nowMs === 'number' && Number.isSafeInteger(input.nowMs) ? input.nowMs : Date.now();
    const buildUsage = (
      callsOnTarget: number,
      isGenesisCached: boolean,
      remSec: string | null,
      remDay: string | null,
      keyUsed: boolean,
    ): DevnetRpcUsageDetail => ({
      host: failureHost,
      calls: callsOnTarget,
      genesisCached: isGenesisCached,
      remainingSec: remSec,
      remainingDay: remDay,
      cooledHosts: listCooledPoolHosts(pool, nowCheckMs),
      keyUsed,
    });

    const remBeforeGenesis = overallDeadlineMs - Date.now();
    if (remBeforeGenesis <= 0) {
      return (
        lastFailResult ??
        fail(
          'DEVNET_SIMULATION_FAILED',
          'SIMULATION_RPC_TIMEOUT',
          null,
          null,
          detail('SIMULATION', 'RPC_TIMEOUT', { httpStatus: null, attempts: 0, retryAfter: null, keyHeaderSent: false }),
          buildUsage(0, false, null, null, false),
        )
      );
    }

    const durableUntil =
      genesisCacheTtlMs > 0 && input.durableGenesisUntilByUrl ? input.durableGenesisUntilByUrl[targetUrl] : undefined;
    const cachedUntil = Math.max(
      pool && genesisCacheTtlMs > 0 ? (pool.verifiedGenesisUntil.get(targetUrl) ?? 0) : 0,
      typeof durableUntil === 'number' && Number.isSafeInteger(durableUntil) ? durableUntil : 0,
    );
    const isGenesisCached = genesisCacheTtlMs > 0 && nowCheckMs < cachedUntil;

    if (pool?.nextAllowedAtByUrl) {
      const nextAt = pool.nextAllowedAtByUrl.get(targetUrl);
      const wallNow = Date.now();
      if (typeof nextAt === 'number' && nextAt > wallNow && overallDeadlineMs - wallNow > 1_800) {
        await sleepFn(Math.min(nextAt - wallNow, 1_100));
      }
      pool.nextAllowedAtByUrl.delete(targetUrl);
    }

    const stepBudget = (): number => {
      const rem = overallDeadlineMs - Date.now();
      return hasMoreCandidates ? Math.max(1, Math.min(4_500, rem)) : Math.max(1, rem);
    };

    let callsOnTarget = 0;
    let observedGenesisHash: string = SOLANA_DEVNET_GENESIS_HASH;
    let lastRemSec: string | null = null;
    let lastRemDay: string | null = null;
    let anyKeySent = false;

    if (!isGenesisCached) {
      const genesisRes = await postJsonRpc(fetchFn, targetUrl, 1, 'getGenesisHash', [], stepBudget(), maxBodyBytes, postOpts);
      callsOnTarget += genesisRes.attempts;
      lastRemSec = genesisRes.remainingSec;
      lastRemDay = genesisRes.remainingDay;
      anyKeySent = anyKeySent || genesisRes.keyHeaderSent;

      if (!genesisRes.ok) {
        recordPoolCooldown(pool, targetUrl, genesisRes, nowCheckMs);
        lastFailResult = fail(
          'DEVNET_RPC_UNAVAILABLE',
          `GENESIS_${genesisRes.note}`,
          null,
          null,
          detail('GENESIS', genesisRes.note, genesisRes),
          buildUsage(callsOnTarget, false, lastRemSec, lastRemDay, anyKeySent),
        );
        if (genesisRes.retryableAcrossProviders && hasMoreCandidates) {
          continue;
        }
        return lastFailResult;
      }

      if (typeof genesisRes.result !== 'string' || !isSolanaAddress(genesisRes.result)) {
        return fail(
          'DEVNET_RPC_UNAVAILABLE',
          'INVALID_GENESIS_HASH_RESPONSE',
          null,
          null,
          detail('GENESIS', 'INVALID_GENESIS_HASH_RESPONSE', genesisRes),
          buildUsage(callsOnTarget, false, lastRemSec, lastRemDay, anyKeySent),
        );
      }

      observedGenesisHash = genesisRes.result;
      if (observedGenesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
        pool?.verifiedGenesisUntil.delete(targetUrl);
        return fail(
          'NON_DEVNET_CLUSTER_FORBIDDEN',
          'NON_DEVNET_CLUSTER_FORBIDDEN',
          observedGenesisHash,
          null,
          detail('GENESIS', 'NON_DEVNET_CLUSTER_FORBIDDEN', genesisRes),
          buildUsage(callsOnTarget, false, lastRemSec, lastRemDay, anyKeySent),
        );
      }

      if (genesisCacheTtlMs > 0) {
        const verifiedUntilMs = nowCheckMs + genesisCacheTtlMs;
        pool?.verifiedGenesisUntil.set(targetUrl, verifiedUntilMs);
        if (typeof input.onGenesisVerified === 'function') {
          try {
            await input.onGenesisVerified(targetUrl, verifiedUntilMs);
          } catch {
            /* best-effort durable cache persistence */
          }
        }
      }

      if (
        genesisRes.remainingSec === '0' &&
        genesisRes.remainingDay !== '0' &&
        overallDeadlineMs - Date.now() > 2_000
      ) {
        await sleepFn(DEVNET_RPC_KONG_1RPS_RETRY_DELAY_MS);
      }
    }

    const remainingMs = overallDeadlineMs - Date.now();
    if (remainingMs <= 0) {
      return (
        lastFailResult ??
        fail(
          'DEVNET_SIMULATION_FAILED',
          'SIMULATION_RPC_TIMEOUT',
          observedGenesisHash,
          null,
          detail('SIMULATION', 'RPC_TIMEOUT', { httpStatus: null, attempts: 0, retryAfter: null, keyHeaderSent: false }),
          buildUsage(callsOnTarget, isGenesisCached, lastRemSec, lastRemDay, anyKeySent),
        )
      );
    }

    const simRes = await postJsonRpc(
      fetchFn,
      targetUrl,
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
      stepBudget(),
      maxBodyBytes,
      postOpts,
    );
    callsOnTarget += simRes.attempts;
    lastRemSec = simRes.remainingSec;
    lastRemDay = simRes.remainingDay;
    anyKeySent = anyKeySent || simRes.keyHeaderSent;

    if (simRes.ok && simRes.remainingSec === '0' && simRes.remainingDay !== '0' && pool?.nextAllowedAtByUrl) {
      pool.nextAllowedAtByUrl.set(targetUrl, Date.now() + DEVNET_RPC_KONG_1RPS_RETRY_DELAY_MS);
    }

    if (!simRes.ok) {
      recordPoolCooldown(pool, targetUrl, simRes, nowCheckMs);
      const usageSnap = buildUsage(callsOnTarget, isGenesisCached, lastRemSec, lastRemDay, anyKeySent);
      const failDetail = detail('SIMULATION', simRes.note, simRes);
      lastFailResult = fail(
        simRes.retryableAcrossProviders ? 'DEVNET_RPC_UNAVAILABLE' : 'DEVNET_SIMULATION_FAILED',
        `SIMULATION_${simRes.note}`,
        observedGenesisHash,
        null,
        failDetail,
        usageSnap,
      );
      if (simRes.retryableAcrossProviders && hasMoreCandidates) {
        continue;
      }
      return fail(
        'DEVNET_SIMULATION_FAILED',
        `SIMULATION_${simRes.note}`,
        observedGenesisHash,
        null,
        failDetail,
        usageSnap,
      );
    }

    const simBody = simRes.result;
    const usageSnap = buildUsage(callsOnTarget, isGenesisCached, lastRemSec, lastRemDay, anyKeySent);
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
        usageSnap,
      );
    }

    const unitsConsumed = isNonNegSafeInt(simBody.value.unitsConsumed) ? simBody.value.unitsConsumed : null;
    if (simBody.value.err !== null) {
      return fail(
        'DEVNET_SIMULATION_FAILED',
        formatSimulationErr(simBody.value.err, candidateKeyBinding ? (t) => candidateKeyBinding.redact(t) : undefined),
        observedGenesisHash,
        unitsConsumed,
        detail('SIMULATION', 'SIMULATION_ERR', simRes),
        usageSnap,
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
      ...(input.includeRpcUsage === true ? { rpcUsage: usageSnap } : {}),
    };
  }

  return lastFailResult ?? fail('DEVNET_RPC_UNAVAILABLE', 'ALL_DEVNET_RPC_PROVIDERS_UNAVAILABLE');
}
