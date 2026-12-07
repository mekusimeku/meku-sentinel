/**
 * Bounded, allowlisted JSON-over-HTTPS helper shared by the CoinGecko and Solana RPC clients.
 *
 * Guarantees (per attempt, retries included):
 *  - budget.reserve() is called BEFORE every attempt; a denial stops the request (no network call);
 *  - only https URLs on allowlisted hosts; no credentials in URLs; redirects are never followed
 *    (`redirect: 'manual'` + any non-2xx is an error — Workers reject `redirect: 'error'`);
 *  - an AbortController timeout covers headers AND body; bodies are streamed with a hard byte cap;
 *  - a CoinGecko key header is bound to its host: x-cg-pro-api-key only to pro-api.coingecko.com, x-cg-demo-api-key only to
 *    api.coingecko.com, never both on one request, and CoinGecko's key query parameters are refused in any URL;
 *  - at most 2 retries (full-jitter backoff, Retry-After honoured up to 4 s, never retried when the
 *    server asks for longer); no retry on 4xx other than 408/429, nor on INVALID / TOO_LARGE;
 *  - optional overall deadline (injected clock): a request is not started once less than MIN_ATTEMPT_MS remain
 *    (outcome DEADLINE, no budget reservation, no network call), each attempt's timeout is clamped to the time left
 *    and no retry is scheduled past the deadline;
 *  - every attempt produces a ProviderCallRecord with a route TEMPLATE (never a URL, query or key)
 *    and every outcome is reported to the budget gate, except a 401/403 whose HTTP status and CoinGecko error code the
 *    caller declared as handled (`unreportedErrors`: a plan switch on 401, a plan-restricted endpoint), which spends its
 *    budget unit but neither opens a circuit nor changes provider health;
 *  - optionally (`readProviderErrorCode`), the numeric CoinGecko `status.error_code` of a 401/403 body is read (bounded,
 *    MAX_ERROR_BODY_BYTES); the provider's message text is never kept.
 */
import { toRfc3339, type BudgetGate, type BudgetPriority, type Clock, type FetchLike, type ProviderCallRecord } from '@sentinel/contracts';
import { parseJsonExact } from './json';

/** Paid plans (Basic, Analyst, Lite, Pro, ...): https://docs.coingecko.com/reference/authentication */
export const COINGECKO_PRO_HOST = 'pro-api.coingecko.com';
/** Free Demo plan: https://docs.coingecko.com/demo/reference/authentication */
export const COINGECKO_DEMO_HOST = 'api.coingecko.com';
/** Paid-plan key header; only ever sent to COINGECKO_PRO_HOST. */
export const CG_PRO_KEY_HEADER = 'x-cg-pro-api-key';
/** Demo-plan key header; only ever sent to COINGECKO_DEMO_HOST. */
export const CG_DEMO_KEY_HEADER = 'x-cg-demo-api-key';
/** The paid-plan header under its original name (kept for existing imports). */
export const CG_API_KEY_HEADER = CG_PRO_KEY_HEADER;
/** Each CoinGecko key header and the only host it may be sent to. */
export const CG_KEY_HEADER_HOSTS: Readonly<Record<string, string>> = { [CG_PRO_KEY_HEADER]: COINGECKO_PRO_HOST, [CG_DEMO_KEY_HEADER]: COINGECKO_DEMO_HOST };
/** CoinGecko also accepts the key as x_cg_pro_api_key / x_cg_demo_api_key query parameters; SENTINEL never does. */
const CG_KEY_QUERY_RE = /(?:^|[?&])x_cg_(?:pro|demo)_api_key=/i;
/** Byte cap of a 401/403 body read for its numeric CoinGecko error code (readProviderErrorCode). */
export const MAX_ERROR_BODY_BYTES = 4096;
export const DEFAULT_TIMEOUT_MS = 8000;
export const DEFAULT_CG_MAX_BODY_BYTES = 600 * 1024;
export const DEFAULT_RPC_MAX_BODY_BYTES = 256 * 1024;
export const MAX_RETRIES = 2;
export const RETRY_BASE_MS = 250;
export const RETRY_CAP_MS = 4000;
/** An attempt is not started (and no retry is scheduled) with less than this left before the collection deadline. */
export const MIN_ATTEMPT_MS = 250;

export type HttpProvider = 'COINGECKO_REST' | 'SOLANA_RPC';
export type CallOutcome = ProviderCallRecord['outcome'];
export type FailureOutcome = Exclude<CallOutcome, 'OK'>;

export interface HttpEnv {
  fetch: FetchLike;
  clock: Clock;
  budget: BudgetGate;
  priority: BudgetPriority;
  allowedHosts: ReadonlySet<string>;
  timeoutMs: number;
  maxRetries: number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  /** Absolute deadline (injected clock, ms) for the whole collection/tool run; null => none. */
  deadlineAtMs?: number | null;
}

export interface HttpRequest {
  provider: HttpProvider;
  route: string; // fixed template, e.g. 'GET /onchain/networks/solana/tokens/{mint}'
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  maxBodyBytes: number;
  /** When another endpoint can be tried (RPC failover), a 429 fails fast instead of being retried here. */
  noRetryOn429?: boolean;
  /**
   * A TIMEOUT is not retried (other retryable outcomes still are). For a method that is slow by nature, a retry only spends
   * the collection budget again and adds consecutive failures to the provider circuit (hosted, 2026-12-03).
   */
  noRetryOnTimeout?: boolean;
  /**
   * Failures of this request are reported to the budget with `circuit: false`: recorded in provider health but not counted toward
   * the shared provider circuit. For a method whose loss other evidence covers (hosted, 2026-12-03: three overlapping heavy-read
   * timeouts still opened the shared Solana RPC circuit, so every later assessment lost its network check).
   */
  circuitExempt?: boolean;
  /**
   * Failures of this request are reported to the budget with `health: false`: recorded in `last_failure_at` for raw observability
   * without bumping `last_core_failure_at` (so non-core heavy reads do not degrade `/api/v1/health`).
   */
  healthExempt?: boolean;
  /**
   * When true, an HTTP 403/429 refusal on this final core RPC attempt is reported with `health: true` so total RPC outages
   * bump `last_core_failure_at` in the single per-attempt budget.report() call (keeping 1:1 report-to-attempt parity).
   */
  coreHealthOnRefusal?: boolean;
  /** Per-attempt timeout for this request, capped by env.timeoutMs (e.g. shorter for RPC endpoints that have a fallback). */
  timeoutMs?: number;
  /** Keep exact source text of JSON numbers (JsonNumber) instead of doubles. */
  exactNumbers?: boolean;
  /** Read the numeric CoinGecko `status.error_code` of a 401/403 body (bounded; message text is never kept). */
  readProviderErrorCode?: boolean;
  /**
   * Attempts whose HTTP status and CoinGecko error code match an entry are not reported to the budget gate (no circuit, no
   * provider-health change; the unit reserved for the attempt stays spent): the caller handles them (plan switch on 401,
   * plan-restricted endpoint). Any other 401/403 is reported as usual. Requires readProviderErrorCode.
   */
  unreportedErrors?: ReadonlyArray<{ status: 401 | 403; code: number }>;
}

export interface HttpSuccess {
  ok: true;
  data: unknown;
  httpStatus: number;
  fetchedAtMs: number;
  attempts: number;
}
export interface HttpFailure {
  ok: false;
  /** DEADLINE: not started because the collection deadline had (nearly) passed; no attempt, no record. */
  outcome: FailureOutcome | 'CONFIG' | 'DEADLINE';
  httpStatus: number | null;
  detail: string; // server-generated, never provider text
  fetchedAtMs: number | null;
  attempts: number;
  /** A retryable failure that was not retried because the collection deadline would have passed. */
  deadlineStopped?: true;
  /** Numeric CoinGecko error code of a 401/403 body (readProviderErrorCode only). */
  providerErrorCode?: number;
}
export type HttpResult = HttpSuccess | HttpFailure;

export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const defaultRandom = (): number => Math.random();

export function clampRetries(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return MAX_RETRIES;
  return Math.max(0, Math.min(MAX_RETRIES, Math.floor(n)));
}

/** Validates a URL against the allowlist. Returns a reason string when refused. */
export function checkUrl(url: string, allowedHosts: ReadonlySet<string>): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'malformed URL';
  }
  if (u.protocol !== 'https:') return 'non-https URL refused';
  if (u.username !== '' || u.password !== '') return 'credentials in URL refused';
  if (!allowedHosts.has(u.hostname.toLowerCase())) return 'host not allowlisted';
  if (u.port !== '' && u.port !== '443') return 'non-standard port refused';
  return null;
}

/** Parses Retry-After (delta seconds or HTTP-date) to milliseconds from now. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^\d{1,9}$/.test(v)) return Number(v) * 1000;
  if (v.length > 64) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, t - nowMs);
}

/** Full-jitter backoff; returns null when the server's Retry-After exceeds the cap (do not retry). */
export function backoffDelay(retryIndex: number, retryAfterMs: number | null, random: () => number): number | null {
  if (retryAfterMs !== null && retryAfterMs > RETRY_CAP_MS) return null;
  const ceiling = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** (retryIndex + 1));
  let r = random();
  if (!(r >= 0 && r < 1)) r = 0.5;
  const jitter = Math.floor(r * ceiling);
  return Math.min(RETRY_CAP_MS, Math.max(jitter, retryAfterMs ?? 0));
}

export function isRetryable(outcome: CallOutcome, httpStatus: number | null): boolean {
  if (outcome === 'TIMEOUT' || outcome === 'NETWORK_ERROR') return true;
  if (outcome !== 'HTTP_ERROR' || httpStatus === null) return false;
  return httpStatus === 408 || httpStatus === 429 || httpStatus === 500 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504;
}

interface AttemptResult {
  outcome: CallOutcome;
  httpStatus: number | null;
  retryAfterMs: number | null;
  data?: unknown;
  detail: string;
  errorCode?: number;
}

/**
 * The numeric `status.error_code` of a CoinGecko error body ({"status":{"error_code":10002,"error_message":"..."}}), or
 * undefined. Only the number is returned; the message text is never read into anything that is kept.
 */
export function parseProviderErrorCode(bytes: Uint8Array | null): number | undefined {
  if (bytes === null || bytes.byteLength === 0) return undefined;
  let j: unknown;
  try {
    j = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  const st = typeof j === 'object' && j !== null && !Array.isArray(j) ? (j as Record<string, unknown>).status : undefined;
  const c = typeof st === 'object' && st !== null && !Array.isArray(st) ? (st as Record<string, unknown>).error_code : undefined;
  const n = typeof c === 'number' ? c : typeof c === 'string' && /^\d{1,7}$/.test(c) ? Number(c) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n < 10_000_000 ? n : undefined;
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
}

async function readBounded(res: Response, maxBytes: number): Promise<Uint8Array | null> {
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
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

async function attempt(env: HttpEnv, req: HttpRequest, timeoutMs: number): Promise<AttemptResult> {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    let res: Response;
    try {
      const init: RequestInit = { method: req.method, headers: req.headers, redirect: 'manual', signal: ctrl.signal };
      if (req.body !== undefined) init.body = req.body;
      res = await env.fetch(req.url, init);
    } catch {
      return { outcome: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR', httpStatus: null, retryAfterMs: null, detail: timedOut ? 'timeout' : 'network error' };
    }
    const status = res.status;
    if (status < 200 || status > 299) {
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), env.clock.now());
      if (req.readProviderErrorCode === true && (status === 401 || status === 403)) {
        let code: number | undefined;
        try {
          code = parseProviderErrorCode(await readBounded(res, MAX_ERROR_BODY_BYTES));
        } catch {
          code = undefined; // body broken or aborted: the status alone is reported
        }
        if (code === undefined) await discard(res);
        const out: AttemptResult = { outcome: 'HTTP_ERROR', httpStatus: status, retryAfterMs, detail: code === undefined ? `HTTP ${status}` : `HTTP ${status} (CoinGecko error ${code})` };
        if (code !== undefined) out.errorCode = code;
        return out;
      }
      await discard(res);
      return { outcome: 'HTTP_ERROR', httpStatus: status, retryAfterMs, detail: `HTTP ${status}` };
    }
    const cl = res.headers.get('content-length');
    if (cl !== null && /^\d{1,15}$/.test(cl.trim()) && Number(cl.trim()) > req.maxBodyBytes) {
      await discard(res);
      return { outcome: 'TOO_LARGE', httpStatus: status, retryAfterMs: null, detail: 'declared body exceeds cap' };
    }
    const bytes = await readBounded(res, req.maxBodyBytes);
    if (bytes === null) return { outcome: 'TOO_LARGE', httpStatus: status, retryAfterMs: null, detail: 'body exceeds cap' };
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      return { outcome: 'INVALID', httpStatus: status, retryAfterMs: null, detail: 'body is not valid UTF-8' };
    }
    let data: unknown;
    try {
      data = req.exactNumbers ? parseJsonExact(text) : JSON.parse(text);
    } catch {
      return { outcome: 'INVALID', httpStatus: status, retryAfterMs: null, detail: 'body is not valid JSON' };
    }
    return { outcome: 'OK', httpStatus: status, retryAfterMs: null, data, detail: 'ok' };
  } catch {
    // Body stream aborted (timeout) or broken mid-read.
    return { outcome: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR', httpStatus: null, retryAfterMs: null, detail: timedOut ? 'timeout' : 'network error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call-record outcome for a refused gate, naming the real cause (release review HOSTED-4): a provider that is switched off
 * or not configured (no key, live disabled, kill switch, access ended) is DISABLED, an open circuit is CIRCUIT_OPEN, and only
 * an exhausted cap (or an unavailable budget store) is BUDGET_DENIED. No network call is made in any case.
 */
export function gateDenial(reason: string): { outcome: Extract<FailureOutcome, 'DISABLED' | 'CIRCUIT_OPEN' | 'BUDGET_DENIED'>; detail: string } {
  if (reason === 'CIRCUIT_OPEN') return { outcome: 'CIRCUIT_OPEN', detail: 'not attempted: provider circuit open (CIRCUIT_OPEN)' };
  if (reason === 'DISABLED') return { outcome: 'DISABLED', detail: 'not attempted: provider disabled or not configured (DISABLED)' };
  if (reason === 'ACCESS_ENDED') return { outcome: 'DISABLED', detail: 'not attempted: provider access has ended (ACCESS_ENDED)' };
  return { outcome: 'BUDGET_DENIED', detail: `budget denied (${/^[A-Z_]{1,40}$/.test(reason) ? reason : 'UNKNOWN'})` };
}

async function safeReport(
  env: HttpEnv,
  provider: HttpProvider,
  outcome: CallOutcome,
  httpStatus: number | null,
  circuitExempt = false,
  healthExempt = false,
  coreHealthOnRefusal = false,
): Promise<void> {
  try {
    const forceHealth = coreHealthOnRefusal && outcome === 'HTTP_ERROR' && (httpStatus === 403 || httpStatus === 429);
    if (circuitExempt || healthExempt || forceHealth) {
      const opts: { circuit?: boolean; health?: boolean } = {};
      if (circuitExempt) opts.circuit = false;
      if (forceHealth) opts.health = true;
      else if (healthExempt) opts.health = false;
      await env.budget.report(provider, outcome, httpStatus, opts);
    } else {
      await env.budget.report(provider, outcome, httpStatus);
    }
  } catch {
    /* a failing budget store must never break evidence collection */
  }
}

/**
 * Performs the request with budget gating and bounded retries. Appends one ProviderCallRecord per attempt
 * (including budget denials) to `calls`. Never throws for provider/network failures.
 */
export async function requestJson(env: HttpEnv, req: HttpRequest, calls: ProviderCallRecord[]): Promise<HttpResult> {
  const refused = checkUrl(req.url, env.allowedHosts);
  if (refused !== null) return { ok: false, outcome: 'CONFIG', httpStatus: null, detail: refused, fetchedAtMs: null, attempts: 0 };
  const parsed = new URL(req.url);
  const host = parsed.hostname.toLowerCase();
  const keyHosts = Object.keys(req.headers).map((k) => CG_KEY_HEADER_HOSTS[k.toLowerCase()]).filter((h) => h !== undefined);
  if (keyHosts.length > 1) return { ok: false, outcome: 'CONFIG', httpStatus: null, detail: 'more than one API key header refused', fetchedAtMs: null, attempts: 0 };
  if (keyHosts.length === 1 && keyHosts[0] !== host) return { ok: false, outcome: 'CONFIG', httpStatus: null, detail: 'API key header refused for this host', fetchedAtMs: null, attempts: 0 };
  if (CG_KEY_QUERY_RE.test(parsed.search)) return { ok: false, outcome: 'CONFIG', httpStatus: null, detail: 'API key in URL refused', fetchedAtMs: null, attempts: 0 };
  const maxRetries = clampRetries(env.maxRetries);
  const deadline = typeof env.deadlineAtMs === 'number' && Number.isFinite(env.deadlineAtMs) ? env.deadlineAtMs : null;
  let attempts = 0;
  let lastFailure: HttpFailure | null = null;
  for (let i = 0; ; i++) {
    const remaining = deadline === null ? Infinity : deadline - env.clock.now();
    if (remaining < MIN_ATTEMPT_MS) {
      // Retries are not scheduled past the deadline (below); a clock that overshot a backoff sleep still ends here.
      if (lastFailure !== null) return { ...lastFailure, detail: `${lastFailure.detail}; no retry: evidence collection deadline`, deadlineStopped: true };
      return { ok: false, outcome: 'DEADLINE', httpStatus: null, detail: 'not started: evidence collection deadline reached', fetchedAtMs: null, attempts };
    }
    let gate: { ok: true } | { ok: false; reason: string };
    try {
      gate = await env.budget.reserve(req.provider, 1, env.priority);
    } catch {
      gate = { ok: false, reason: 'BUDGET_STORE_UNAVAILABLE' }; // fail closed, recorded as a budget denial
    }
    const startedAt = env.clock.now();
    if (!gate.ok) {
      const d = gateDenial(gate.reason);
      calls.push({ provider: req.provider, route: req.route, at: toRfc3339(startedAt), ms: 0, httpStatus: null, outcome: d.outcome });
      await safeReport(env, req.provider, d.outcome, null);
      return { ok: false, outcome: d.outcome, httpStatus: null, detail: d.detail, fetchedAtMs: null, attempts };
    }
    attempts++;
    const perAttempt = req.timeoutMs !== undefined && req.timeoutMs > 0 ? Math.min(env.timeoutMs, req.timeoutMs) : env.timeoutMs;
    const left = deadline === null ? perAttempt : deadline - env.clock.now(); // re-read: the budget gate may be slow
    const r = await attempt(env, req, Math.max(1, Math.min(perAttempt, left)));
    const endedAt = env.clock.now();
    calls.push({ provider: req.provider, route: req.route, at: toRfc3339(startedAt), ms: Math.max(0, endedAt - startedAt), httpStatus: r.httpStatus, outcome: r.outcome });
    const handled = r.errorCode !== undefined && req.unreportedErrors?.some((e) => e.status === r.httpStatus && e.code === r.errorCode) === true;
    if (!handled) {
      await safeReport(
        env,
        req.provider,
        r.outcome,
        r.httpStatus,
        req.circuitExempt === true && r.outcome !== 'OK',
        req.healthExempt === true && r.outcome !== 'OK',
        req.coreHealthOnRefusal === true && r.outcome !== 'OK',
      );
    }
    if (r.outcome === 'OK') return { ok: true, data: r.data, httpStatus: r.httpStatus ?? 200, fetchedAtMs: endedAt, attempts };
    const failure: HttpFailure = { ok: false, outcome: r.outcome as FailureOutcome, httpStatus: r.httpStatus, detail: r.detail, fetchedAtMs: endedAt, attempts };
    if (r.errorCode !== undefined) failure.providerErrorCode = r.errorCode;
    lastFailure = failure;
    if (i >= maxRetries || !isRetryable(r.outcome, r.httpStatus) || (req.noRetryOn429 === true && r.httpStatus === 429) || (req.noRetryOnTimeout === true && r.outcome === 'TIMEOUT')) return failure;
    const delay = backoffDelay(i, r.retryAfterMs, env.random);
    if (delay === null) return { ...failure, detail: `${r.detail}; Retry-After beyond ${RETRY_CAP_MS} ms` };
    if (deadline !== null && env.clock.now() + delay + MIN_ATTEMPT_MS > deadline) return { ...failure, detail: `${r.detail}; no retry: evidence collection deadline`, deadlineStopped: true };
    await env.sleep(delay);
  }
}
