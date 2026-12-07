/**
 * Structural guards for every JSON document the UI renders or verifies. Server responses are
 * untrusted: shapes are checked against compact specs before use, and anything that fails is
 * reported as an invalid response instead of being partially rendered.
 *
 * Spec language: 's' bounded string, 'i' safe integer, 'n' finite number, 'b' boolean,
 * 't' RFC 3339 timestamp, 'h' 64-hex digest, 'id' opaque id, 'mint' Solana address,
 * 'o' plain object; a trailing '?' allows null/absent. String arrays are enums, objects are
 * nested specs, `list(spec)` is an array of spec, `exact(spec)` also rejects unknown keys,
 * functions are custom checks.
 */
import {
  WATCH_EVENT_TYPES, isPlainObject, isSolanaAddress, parseRfc3339,
  type Assessment, type KeySet, type PolicyConfig, type ReceiptStatus, type SignedReceipt, type WatchEvent, type WatchState,
} from '@sentinel/contracts';

export class GuardError extends Error {}
type Fn = (v: unknown, p: string) => unknown;
export type Spec = string | readonly string[] | Fn | { readonly [k: string]: Spec };

export const SAFE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
function fail(p: string): never {
  throw new GuardError(`invalid field ${p}`);
}
const re = (r: RegExp): Fn => (v, p) => (typeof v === 'string' && r.test(v)) || fail(p);

const PRIM: Record<string, (v: unknown) => boolean> = {
  s: (v) => typeof v === 'string' && v.length <= 4000,
  i: (v) => Number.isSafeInteger(v),
  n: (v) => typeof v === 'number' && Number.isFinite(v),
  b: (v) => typeof v === 'boolean',
  t: (v) => parseRfc3339(v) !== null,
  h: (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v),
  id: (v) => typeof v === 'string' && SAFE_ID_RE.test(v),
  mint: isSolanaAddress,
  o: isPlainObject,
};

export function check(v: unknown, s: Spec, p: string): void {
  if (typeof s === 'function') s(v, p);
  else if (typeof s === 'string') {
    const opt = s.endsWith('?');
    if (!(opt && v == null) && !PRIM[opt ? s.slice(0, -1) : s]!(v)) fail(p);
  } else if (Array.isArray(s)) {
    if (!s.includes(v as string)) fail(p);
  } else {
    if (!isPlainObject(v)) fail(p);
    for (const [k, sub] of Object.entries(s as Record<string, Spec>)) check((v as Record<string, unknown>)[k], sub, `${p}.${k}`);
  }
}

export const list = (s: Spec, max = 500): Fn => (v, p) => {
  if (!Array.isArray(v) || v.length > max) fail(p);
  v.forEach((x, i) => check(x, s, `${p}[${i}]`));
};
const exact = (s: Record<string, Spec>): Fn => (v, p) => {
  if (!isPlainObject(v) || Object.keys(v).sort().join() !== Object.keys(s).sort().join()) fail(p);
  check(v, s, p);
};
const read = <T>(v: unknown, s: Spec, p: string): T => (check(v, s, p), v as T);

const DEC = ['ALLOW', 'REVIEW', 'BLOCK'];
const ENV = ['live', 'replay'];
const STRS = list('s');
const primitives: Fn = (v, p) => {
  if (!isPlainObject(v) || Object.keys(v).length > 40) fail(p);
  for (const x of Object.values(v)) if (!(x === null || typeof x === 'boolean' || PRIM.n!(x) || PRIM.s!(x))) fail(p);
};

/** Receipt v1 shape (exact keys), checked independently of the server's own validator. */
export const RECEIPT = exact({
  payload: exact({
    version: (v, p) => v === 1 || fail(p), receiptId: re(/^[A-Za-z0-9_-]{16,128}$/), issuer: re(/^https:\/\/\S{1,248}$/), audience: re(/^.{1,128}$/),
    environment: ENV, intentHash: 'h', policyHash: 'h', evidenceDigest: 'h', revision: (v, p) => (Number.isSafeInteger(v) && (v as number) > 0) || fail(p),
    decision: DEC, issuedAt: 't', expiresAt: 't', kid: re(/^.{1,128}$/), alg: ['Ed25519'],
  }),
  signature: re(/^[A-Za-z0-9_-]{86}$/),
});

const DECSTR = /^-?[0-9]{1,200}(\.[0-9]{1,200})?$/;
const EXT = list({ type: 'i', name: 's', known: 'b', detail: primitives }, 64);
/** Per-type fact value check (discriminated on `type`); unknown types are malformed. */
const FACT_VALUE: Record<string, (v: unknown) => boolean> = {
  decimal: (v) => typeof v === 'string' && DECSTR.test(v),
  u64: (v) => typeof v === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(v),
  integer: PRIM.i!,
  address: (v) => v === null || isSolanaAddress(v),
  boolean: PRIM.b!,
  enum: (v) => typeof v === 'string' && v.length <= 400,
  timestamp: PRIM.t!,
  text: PRIM.s!,
  extensions: (v) => {
    try {
      return EXT(v, 'value'), true;
    } catch {
      return false;
    }
  },
};
export const factValueOk = (v: unknown): boolean => {
  if (!isPlainObject(v) || Object.keys(v).length !== 2 || typeof v.type !== 'string') return false;
  const ok = Object.prototype.hasOwnProperty.call(FACT_VALUE, v.type) ? FACT_VALUE[v.type] : undefined;
  return !!ok && 'value' in v && ok(v.value);
};

const FACT: Spec = {
  id: 's', source: ['CG_REST', 'CG_WS', 'SOLANA_RPC', 'DERIVED', 'REPLAY_FIXTURE'], route: 's', mint: 's', pool: 's?', metric: 's',
  // Shape only: a malformed value degrades its own row at render time (factValueOk), not the whole assessment.
  value: (v, p) => v === null || check(v, { type: 's' }, p), unit: 's?', fetchedAt: 't', observedAt: 't?', slot: 's?', provenanceUrl: 's?',
  status: ['OK', 'MISSING', 'STALE', 'INVALID', 'ERROR'], limitations: STRS,
};

const ASSESSMENT: Spec = {
  schemaVersion: (v, p) => v === 1 || fail(p),
  assessmentId: 'id', environment: ENV, decision: DEC, intentHash: 'h',
  intent: { mint: 'mint', usdNotional: 's', policyId: 's', side: ['ACQUIRE'], chain: ['solana'] },
  policy: { id: 's', version: 'i', hash: 'h' },
  reasons: list({ code: 's', severity: ['BLOCK', 'REVIEW', 'INFO'], field: 's?', message: 's', factIds: STRS }),
  coverage: { valid: 'i', required: 'i' },
  metrics: list({ formula: 's', label: 's', value: 's?', approximate: 'b', threshold: 's?', comparator: 's?', status: ['OK', 'VIOLATION', 'UNAVAILABLE'], inputs: STRS }),
  evidence: { facts: list(FACT), digest: 'h', attribution: { text: 's', links: list({ label: 's', url: 's' }, 20) } },
  agent: {
    status: 's', provider: 's?', model: 's?', rounds: 'i', note: 's', questions: STRS, uncertainties: STRS,
    modelCalls: list({ phase: 's', ok: 'b', ms: 'n', inputTokens: 'i?', outputTokens: 'i?', error: 's?' }),
    toolCalls: list({ tool: 's', args: primitives, round: 'i', accepted: 'b', rejectionReason: 's?', outcome: 's', factIds: STRS, ms: 'n?' }),
    rejected: list({ kind: 's', detail: 's' }),
    explanation: list({ text: 's', evidenceIds: STRS, origin: ['MODEL', 'SERVER'] }),
  },
  receipt: RECEIPT,
  subject: { revision: 'i' },
  providerCalls: list({ provider: 's', route: 's', at: 't', ms: 'n', httpStatus: 'i?', outcome: 's' }),
  timings: { totalMs: 'n', collectMs: 'n', aiMs: 'n' },
  limitations: STRS,
};

const WATCH: Spec = {
  watchId: 'id', environment: ENV, intent: { mint: 'mint', usdNotional: 's', policyId: 's' }, intentHash: 'h',
  lifecycle: ['ACTIVE', 'STOPPED', 'EXPIRED'], degraded: 'b', degradedReasons: STRS, expiresAt: 't', revision: 'i',
  currentDecision: (v, p) => v === null || check(v, DEC, p), currentReceiptExpiresAt: 't?',
  lastCheckAt: 't?', nextCheckAt: 't?', checks: 'i', stream: ['CONNECTED', 'CONNECTING', 'DISCONNECTED', 'DISABLED', 'DEGRADED'], lastEventSeq: 'i',
};

const STATUS: Spec = {
  receiptId: 's', environment: ENV, state: ['CURRENT', 'SUPERSEDED', 'REVOKED', 'EXPIRED'], decision: DEC, revision: 'i', currentRevision: 'i',
  issuedAt: 't', expiresAt: 't', checkedAt: 't', policyHash: 's', policyCurrent: 'b', revokedReason: 's?',
  // payloadHash: absent (older issuer) or a 64-hex SHA-256. null is malformed, exactly as in @sentinel/client parseStatus, so a
  // status cannot opt out of the payload binding by sending null (the verifier then refuses with STATUS_UNAVAILABLE).
  payloadHash: (v, p) => v === undefined || PRIM.h!(v) || fail(p),
};

export const readAssessment = (v: unknown): Assessment => read(v, ASSESSMENT, 'assessment');
export const readWatch = (v: unknown): WatchState => read(v, WATCH, 'watch');
export const readWatchEvent = (v: unknown): WatchEvent =>
  read(v, { seq: (x, p) => (PRIM.i!(x) && (x as number) >= 0) || fail(p), watchId: 's', type: WATCH_EVENT_TYPES, at: 't', revision: 'i', data: primitives }, 'event');
export const readReceiptStatus = (v: unknown): ReceiptStatus => read(v, STATUS, 'status');
export const readReceipt = (v: unknown): SignedReceipt => read(v, RECEIPT, 'receipt');
export const readKeySet = (v: unknown): KeySet =>
  read(v, { issuer: 's', environment: ENV, keys: list({ kid: 's', kty: 's', crv: 's', alg: 's', x: 's', use: 's', status: ['active', 'retiring', 'revoked'], notBefore: 't', notAfter: 't' }, 32) }, 'keyset');
export const readPolicy = (v: unknown): { config: PolicyConfig; hash: string } =>
  read(v, { config: { id: 's', version: 'i', receiptTtlSec: 'i', maxClockSkewSec: 'i' }, hash: 'h' }, 'policy');

export type ProviderState = 'UNKNOWN' | 'OK' | 'DEGRADED' | 'DOWN' | 'DISABLED';
const PROV = { state: ['UNKNOWN', 'OK', 'DEGRADED', 'DOWN', 'DISABLED'], lastSuccessAt: 't?' };
interface ProviderHealth { state: ProviderState; lastSuccessAt: string | null }
/**
 * CoinGecko REST health (CoinGecko plan support, 2026-12-03, additive): plan in use ('pro' | 'demo', null without a key),
 * its source ('config' | 'detected' | 'default') and the reason it is not OK. Optional (older servers omit them) and checked
 * leniently as bounded strings, so a new value never makes the whole health document unreadable.
 */
const CG_REST = { ...PROV, plan: 's?', planSource: 's?', reason: 's?' };
/**
 * The CoinGecko WebSocket reports the Worker's stream status (contracts StreamStatus), not a provider state: DISCONNECTED while
 * no watch is active, CONNECTING/CONNECTED while one is (hosted, 2026-12-03: with the CoinGecko key installed the stream reads
 * DISCONNECTED, which the provider-state list rejected, so the whole health document was unreadable and the badge said UNKNOWN).
 */
export type StreamState = 'CONNECTED' | 'CONNECTING' | 'DISCONNECTED' | 'DISABLED' | 'DEGRADED';
const CG_WS = { state: [...PROV.state, 'CONNECTED', 'CONNECTING', 'DISCONNECTED'], lastSuccessAt: 't?', reason: 's?', idle: 'b?' };
export interface Health {
  service: string;
  status: 'ok' | 'degraded';
  buildSha: string;
  environment: string;
  time: string | null;
  liveEnabled: boolean;
  accessEndsAt: string | null;
  policy: { id: string; version: number; hash: string };
  ai: { state: string; provider: string | null; model: string | null; lastSuccessAt: string | null };
  providers: {
    coingeckoRest: ProviderHealth & { plan?: string | null; planSource?: string | null; reason?: string | null };
    coingeckoWs: { state: ProviderState | StreamState; lastSuccessAt: string | null; reason?: string | null; idle?: boolean };
    solanaRpc: ProviderHealth;
  };
  budget: Record<string, number>;
  watches: { active: number; max: number };
}
export const readHealth = (v: unknown): Health =>
  read(v, {
    service: 's', status: ['ok', 'degraded'], buildSha: 's', environment: 's', time: 't?', liveEnabled: 'b', accessEndsAt: 't?',
    policy: { id: 's', version: 'i', hash: 's' }, ai: { state: 's', provider: 's?', model: 's?' },
    providers: { coingeckoRest: CG_REST, coingeckoWs: CG_WS, solanaRpc: PROV }, watches: { active: 'i', max: 'i' },
  }, 'health');

export interface DemoMint { mint: string; label: string; selection: string }
export const readDemoMints = (v: unknown): DemoMint[] => read<{ mints: DemoMint[] }>(v, { mints: list({ mint: 'mint', label: 's', selection: 's' }, 20) }, 'demo').mints;

export interface SessionInfo { token: string; expiresAt: string }
export const readSession = (v: unknown): SessionInfo => {
  const s = read<{ sessionToken: string; expiresAt: string }>(v, { sessionToken: re(/^[\x21-\x7e]{16,512}$/), expiresAt: 't' }, 'session');
  return { token: s.sessionToken, expiresAt: s.expiresAt };
};
