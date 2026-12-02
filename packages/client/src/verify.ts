/**
 * Independent SENTINEL receipt consumer: decides whether a machine may PROCEED with a hypothetical action.
 *
 * It refuses unless every check passes, collects every refusal code (stable order), and fails closed on any
 * network, parsing or timeout problem. It never caches keysets or statuses: each call fetches both fresh.
 *
 * TOCTOU LIMITATION: the receipt status can change (revoked, superseded, policy rotated) immediately after this
 * check returns. A positive result is only meaningful for a very short window: callers must act within
 * DEFAULT_MAX_ACTION_DELAY_MS of `checkedAt` (see `withinActionWindow`) and re-verify otherwise. Nothing here can
 * make a check-then-act sequence atomic; SENTINEL's short receipt TTLs bound the exposure, they do not remove it.
 */
import {
  HASH_RE,
  POLICY_ID,
  USD_NOTIONAL_RE,
  canonicalize,
  intentHash,
  isPlainObject,
  isSolanaAddress,
  normalizeIntent,
  parseDecimal,
  parseRfc3339,
  sha256Hex,
  toRfc3339,
  utf8,
  validateSignedReceiptShape,
  type Clock,
  type FetchLike,
  type NormalizedIntent,
  type ReceiptPayload,
} from '@sentinel/contracts';
import { fetchJsonNoStore } from './http';
import { canonicalB64u, parseLiveKeySet, parseStatus, type TrustedKey } from './parse';

export interface VerifierConfig {
  issuer: string;
  audience: string;
  keysetUrl: string;
  statusUrl: (receiptId: string) => string;
  fetch: FetchLike;
  clock: Clock;
  expectedPolicyHash: string | null;
  maxTtlSec: number;
}

export type RefusalCode =
  | 'SCHEMA'
  | 'ALG'
  | 'UNKNOWN_KID'
  | 'REVOKED_KEY'
  | 'BAD_SIGNATURE'
  | 'WRONG_ISSUER'
  | 'WRONG_AUDIENCE'
  | 'NOT_LIVE'
  | 'INTENT_MISMATCH'
  | 'POLICY_MISMATCH'
  | 'POLICY_NO_LONGER_CURRENT'
  | 'NOT_YET_VALID'
  | 'EXPIRED'
  | 'TTL_TOO_LONG'
  | 'STATUS_UNAVAILABLE'
  | 'STATUS_NOT_CURRENT'
  | 'REVISION_MISMATCH'
  | 'NOT_ALLOW'
  | 'KEYSET_UNAVAILABLE';

/** Canonical (stable) order in which refusals are reported. */
export const REFUSAL_CODES: readonly RefusalCode[] = [
  'SCHEMA',
  'ALG',
  'UNKNOWN_KID',
  'REVOKED_KEY',
  'BAD_SIGNATURE',
  'WRONG_ISSUER',
  'WRONG_AUDIENCE',
  'NOT_LIVE',
  'INTENT_MISMATCH',
  'POLICY_MISMATCH',
  'POLICY_NO_LONGER_CURRENT',
  'NOT_YET_VALID',
  'EXPIRED',
  'TTL_TOO_LONG',
  'STATUS_UNAVAILABLE',
  'STATUS_NOT_CURRENT',
  'REVISION_MISMATCH',
  'NOT_ALLOW',
  'KEYSET_UNAVAILABLE',
];

/** Codes that only the cryptographic/structural layer can produce (independent of the status endpoint). */
export const INTEGRITY_REFUSALS: readonly RefusalCode[] = ['SCHEMA', 'ALG', 'UNKNOWN_KID', 'REVOKED_KEY', 'BAD_SIGNATURE'];

export interface VerifyResult {
  proceed: boolean;
  refusals: RefusalCode[];
  checkedAt: string;
}

/** Local extension (not part of VerifierConfig, which is frozen): network timeout per request. */
export interface VerifyOptions {
  timeoutMs?: number;
}

export const CLOCK_SKEW_MS = 5_000;
/**
 * A status document older than this (by its own checkedAt) is treated as a stale cache hit => STATUS_UNAVAILABLE.
 * Symmetric with the future bound: a status can be at most CLOCK_SKEW_MS older than the moment the request began.
 */
export const STATUS_MAX_AGE_MS = CLOCK_SKEW_MS;
export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_ACTION_DELAY_MS = 2_000;
export const MAX_KEYSET_BYTES = 64 * 1024;
export const MAX_STATUS_BYTES = 8 * 1024;
/** Upper bound for a receipt's JSON form; a genuine receipt is well under 2 KiB. */
export const MAX_RECEIPT_JSON_CHARS = 8 * 1024;
/** Receipt ids that may be placed in a status URL. Anything else is refused without a request. */
export const SAFE_RECEIPT_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;

const ED25519 = { name: 'Ed25519' } as const;

function assertConfig(cfg: VerifierConfig, timeoutMs: number): void {
  if (!cfg || typeof cfg !== 'object') throw new TypeError('verifier config required');
  if (typeof cfg.issuer !== 'string' || !/^https:\/\/[^\s]+$/.test(cfg.issuer) || cfg.issuer.length > 256) throw new TypeError('cfg.issuer must be an https URI');
  if (typeof cfg.audience !== 'string' || cfg.audience.length < 1 || cfg.audience.length > 128) throw new TypeError('cfg.audience must be 1..128 chars');
  if (typeof cfg.keysetUrl !== 'string' || cfg.keysetUrl.length === 0) throw new TypeError('cfg.keysetUrl required');
  if (typeof cfg.statusUrl !== 'function' || typeof cfg.fetch !== 'function') throw new TypeError('cfg.statusUrl and cfg.fetch must be functions');
  if (!cfg.clock || typeof cfg.clock.now !== 'function') throw new TypeError('cfg.clock required');
  if (cfg.expectedPolicyHash !== null && (typeof cfg.expectedPolicyHash !== 'string' || !HASH_RE.test(cfg.expectedPolicyHash))) throw new TypeError('cfg.expectedPolicyHash must be null or 64 lowercase hex');
  if (!Number.isSafeInteger(cfg.maxTtlSec) || cfg.maxTtlSec < 1 || cfg.maxTtlSec > 86_400) throw new TypeError('cfg.maxTtlSec must be an integer in 1..86400');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new TypeError('timeoutMs must be an integer in 1..60000');
}

function readNow(clock: Clock): number {
  const t = clock.now();
  if (!Number.isFinite(t)) throw new TypeError('clock returned a non-finite time');
  return t;
}

/**
 * Plain-data snapshot of an untrusted receipt: every later check reads the same immutable values, so getters,
 * proxies or toJSON tricks cannot show one value to the signature check and another to the policy checks.
 * Cycles, BigInt, oversize input => null (refused as SCHEMA).
 */
function snapshot(x: unknown): unknown {
  if (x === null || typeof x !== 'object') return x;
  try {
    const s = JSON.stringify(x);
    if (typeof s !== 'string' || s.length > MAX_RECEIPT_JSON_CHARS) return null;
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
}

/** intentHash of the consumer's own expected intent, or null if that intent is not a valid normalized intent. */
async function expectedIntentHash(i: NormalizedIntent): Promise<string | null> {
  try {
    if (!isPlainObject(i)) return null;
    if (i.chain !== 'solana' || i.side !== 'ACQUIRE' || i.policyId !== POLICY_ID || !isSolanaAddress(i.mint)) return null;
    if (typeof i.usdNotional !== 'string' || !USD_NOTIONAL_RE.test(i.usdNotional) || !parseDecimal(i.usdNotional).isPositive()) return null;
    return await intentHash(normalizeIntent(i));
  } catch {
    return null;
  }
}

async function signatureValid(p: ReceiptPayload, signature: string, key: TrustedKey): Promise<boolean> {
  const sig = canonicalB64u(signature, 64);
  if (!sig) return false;
  try {
    const pub = await crypto.subtle.importKey('raw', key.x as Uint8Array<ArrayBuffer>, ED25519, false, ['verify']);
    return await crypto.subtle.verify(ED25519, pub, sig as Uint8Array<ArrayBuffer>, utf8(canonicalize(p)));
  } catch {
    return false;
  }
}

/**
 * Verify a receipt for a hypothetical action. `proceed` is true only when `refusals` is empty.
 * Throws TypeError only for programmer errors in `cfg`/`options`; every receipt or network problem is a refusal.
 */
export async function verifyForAction(untrustedReceipt: unknown, expectedIntent: NormalizedIntent, cfg: VerifierConfig, options: VerifyOptions = {}): Promise<VerifyResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  assertConfig(cfg, timeoutMs);
  const t0 = readNow(cfg.clock);
  const receipt = snapshot(untrustedReceipt);
  const refusals = new Set<RefusalCode>();

  const shape = validateSignedReceiptShape(receipt);
  if (!shape.ok) refusals.add('SCHEMA');
  // Offline field checks run on any object-shaped payload (guarded), so a malformed receipt still reports every reason.
  const raw = isPlainObject(receipt) && isPlainObject(receipt.payload) ? receipt.payload : null;
  const wantIntent = await expectedIntentHash(expectedIntent);

  let t1 = t0;
  if (shape.ok) {
    const p = shape.value.payload;
    const safeId = SAFE_RECEIPT_ID_RE.test(p.receiptId);
    let statusUrl: string | null = null;
    if (safeId) {
      try {
        const u = cfg.statusUrl(p.receiptId);
        statusUrl = typeof u === 'string' && u.length > 0 ? u : null;
      } catch {
        statusUrl = null;
      }
    }
    const [ks, st] = await Promise.all([
      fetchJsonNoStore(cfg.fetch, cfg.keysetUrl, timeoutMs, MAX_KEYSET_BYTES),
      statusUrl === null ? Promise.resolve(null) : fetchJsonNoStore(cfg.fetch, statusUrl, timeoutMs, MAX_STATUS_BYTES),
    ]);
    t1 = Math.max(t0, readNow(cfg.clock));
    const iat = parseRfc3339(p.issuedAt) as number;

    // Keyset + signature (alg already pinned by the shape check; the receipt can never choose a key URL).
    const keys = ks.ok ? parseLiveKeySet(ks.value, cfg.issuer) : null;
    if (keys === null) {
      refusals.add('KEYSET_UNAVAILABLE');
    } else {
      const key = keys.get(p.kid);
      if (!key) {
        refusals.add('UNKNOWN_KID');
      } else {
        const inWindow = (t: number) => t >= key.notBeforeMs && t < key.notAfterMs;
        // 'retiring' keys still verify during rotation overlap; 'revoked' and out-of-window keys never do.
        if (key.status === 'revoked' || !inWindow(t0) || !inWindow(t1) || !inWindow(iat)) refusals.add('REVOKED_KEY');
        if (!(await signatureValid(p, shape.value.signature, key))) refusals.add('BAD_SIGNATURE');
      }
    }

    // Fresh status (never cached). Any failure => STATUS_UNAVAILABLE.
    const status = st !== null && st.ok ? parseStatus(st.value) : null;
    const checkedAtMs = status ? (parseRfc3339(status.checkedAt) as number) : null;
    if (
      status === null ||
      checkedAtMs === null ||
      status.receiptId !== p.receiptId ||
      status.environment !== 'live' ||
      checkedAtMs < t0 - STATUS_MAX_AGE_MS ||
      checkedAtMs > t1 + CLOCK_SKEW_MS
    ) {
      refusals.add('STATUS_UNAVAILABLE');
    } else {
      // payloadHash (sent by every current SENTINEL issuer) binds the status to the exact signed payload, so a receipt
      // re-signed under a genuine receipt id (e.g. with a stolen key, for another intent) never matches it.
      const payloadBound = status.payloadHash === undefined || status.payloadHash === (await sha256Hex(canonicalize(p)));
      if (
        status.state !== 'CURRENT' ||
        status.decision !== p.decision ||
        parseRfc3339(status.issuedAt) !== iat ||
        parseRfc3339(status.expiresAt) !== parseRfc3339(p.expiresAt) ||
        !payloadBound
      ) refusals.add('STATUS_NOT_CURRENT');
      if (status.revision !== p.revision || status.currentRevision !== p.revision) refusals.add('REVISION_MISMATCH');
      if (status.policyHash !== p.policyHash) refusals.add('POLICY_MISMATCH');
      if (status.policyCurrent !== true) refusals.add('POLICY_NO_LONGER_CURRENT');
    }
  } else {
    t1 = Math.max(t0, readNow(cfg.clock));
  }

  if (raw !== null) {
    if (raw.alg !== 'Ed25519') refusals.add('ALG');
    if (raw.issuer !== cfg.issuer) refusals.add('WRONG_ISSUER');
    if (raw.audience !== cfg.audience) refusals.add('WRONG_AUDIENCE');
    if (raw.environment !== 'live' || typeof raw.kid !== 'string' || !raw.kid.startsWith('live-')) refusals.add('NOT_LIVE');
    if (wantIntent === null || raw.intentHash !== wantIntent) refusals.add('INTENT_MISMATCH');
    if (cfg.expectedPolicyHash !== null && raw.policyHash !== cfg.expectedPolicyHash) refusals.add('POLICY_MISMATCH');
    const iat = parseRfc3339(raw.issuedAt);
    const exp = parseRfc3339(raw.expiresAt);
    if (iat !== null && iat > t0 + CLOCK_SKEW_MS) refusals.add('NOT_YET_VALID');
    if (exp !== null && exp <= t1) refusals.add('EXPIRED');
    if (iat !== null && exp !== null) {
      if (exp <= iat) refusals.add('SCHEMA');
      else if (exp - iat > cfg.maxTtlSec * 1000) refusals.add('TTL_TOO_LONG');
    }
    if (raw.decision !== 'ALLOW') refusals.add('NOT_ALLOW');
  }

  const ordered = REFUSAL_CODES.filter((c) => refusals.has(c));
  return { proceed: ordered.length === 0, refusals: ordered, checkedAt: toRfc3339(t1) };
}

/**
 * TOCTOU guard: true only if the result allowed proceeding AND `nowMs` is within `maxDelayMs` after `checkedAt`
 * (and the clock has not gone backwards). Past the window the caller must re-verify.
 */
export function withinActionWindow(result: VerifyResult, nowMs: number, maxDelayMs: number = DEFAULT_MAX_ACTION_DELAY_MS): boolean {
  if (!result || result.proceed !== true || result.refusals.length !== 0) return false;
  const at = parseRfc3339(result.checkedAt);
  if (at === null || !Number.isFinite(nowMs) || !Number.isFinite(maxDelayMs) || maxDelayMs < 0) return false;
  return nowMs >= at && nowMs - at <= maxDelayMs;
}

export interface LiveEndpoints {
  issuer: string;
  keysetUrl: string;
  statusUrl: (receiptId: string) => string;
}

/**
 * Public live endpoints of a SENTINEL deployment: `/.well-known/sentinel-keys.json` and
 * `/api/v1/receipts/:id/status`. The origin must be https (plain http only for loopback, and only when asked).
 */
export function liveEndpoints(origin: string, opts: { allowInsecureLoopback?: boolean } = {}): LiveEndpoints {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new TypeError('origin must be an absolute URL');
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(opts.allowInsecureLoopback === true && u.protocol === 'http:' && loopback)) {
    throw new TypeError('origin must use https');
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    throw new TypeError('origin must be a bare origin (no credentials, path, query or fragment)');
  }
  const base = u.origin;
  return {
    issuer: base,
    keysetUrl: `${base}/.well-known/sentinel-keys.json`,
    statusUrl: (receiptId: string) => `${base}/api/v1/receipts/${encodeURIComponent(receiptId)}/status`,
  };
}
