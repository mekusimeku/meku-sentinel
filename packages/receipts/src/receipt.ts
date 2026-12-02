/**
 * Signed decision receipts: Ed25519 over the UTF-8 bytes of RFC 8785 JCS(payload).
 * The receipt never carries key material or key URLs; verifiers resolve `kid` against a keyset they fetched themselves.
 */
import {
  base64UrlEncode,
  canonicalize,
  exactKeys,
  isPlainObject,
  parseRfc3339,
  toRfc3339,
  utf8,
  validateSignedReceiptShape,
  type Decision,
  type Environment,
  type KeySet,
  type PublicKeyEntry,
  type ReceiptPayload,
  type Result,
  type SignedReceipt,
} from '@sentinel/contracts';
import { decodeCanonicalB64u, isKidFor, type SigningKey } from './keys';

const ED25519 = { name: 'Ed25519' } as const;
/** Syntactically valid placeholder used only to run the frozen shape validator on an unsigned payload. */
const DUMMY_SIGNATURE = 'A'.repeat(86);

export interface ReceiptPayloadInput {
  receiptId: string;
  issuer: string;
  audience: string;
  environment: Environment;
  intentHash: string;
  policyHash: string;
  evidenceDigest: string;
  revision: number;
  decision: Decision;
  issuedAtMs: number;
  expiresAtMs: number;
  kid: string;
}

function assertPayload(payload: unknown): asserts payload is ReceiptPayload {
  const r = validateSignedReceiptShape({ payload, signature: DUMMY_SIGNATURE });
  if (!r.ok) throw new TypeError(`invalid receipt payload: ${r.errors.join('; ')}`);
  const p = payload as ReceiptPayload;
  if (!isKidFor(p.kid, p.environment)) throw new TypeError('kid is not bound to the receipt environment');
  const iat = parseRfc3339(p.issuedAt) as number;
  const exp = parseRfc3339(p.expiresAt) as number;
  if (!(exp > iat)) throw new RangeError('expiresAt must be after issuedAt');
}

export function buildReceiptPayload(a: ReceiptPayloadInput): ReceiptPayload {
  if (!Number.isSafeInteger(a.issuedAtMs) || !Number.isSafeInteger(a.expiresAtMs)) throw new RangeError('times must be integer epoch ms');
  const payload: ReceiptPayload = {
    version: 1,
    receiptId: a.receiptId,
    issuer: a.issuer,
    audience: a.audience,
    environment: a.environment,
    intentHash: a.intentHash,
    policyHash: a.policyHash,
    evidenceDigest: a.evidenceDigest,
    revision: a.revision,
    decision: a.decision,
    issuedAt: toRfc3339(a.issuedAtMs),
    expiresAt: toRfc3339(a.expiresAtMs),
    kid: a.kid,
    alg: 'Ed25519',
  };
  assertPayload(payload);
  return payload;
}

/** Exact bytes that are signed: UTF-8 of JCS(payload). */
export function receiptSigningBytes(payload: ReceiptPayload): Uint8Array<ArrayBuffer> {
  return utf8(canonicalize(payload));
}

export async function signReceipt(payload: ReceiptPayload, key: SigningKey): Promise<SignedReceipt> {
  assertPayload(payload);
  if (payload.kid !== key.kid) throw new TypeError('payload kid does not match signing key');
  if (payload.environment !== key.environment) throw new TypeError('payload environment does not match signing key environment');
  // Sign a field-by-field copy so no extra or accessor properties can ride along with the signed object.
  const copy: ReceiptPayload = {
    version: 1,
    receiptId: payload.receiptId,
    issuer: payload.issuer,
    audience: payload.audience,
    environment: payload.environment,
    intentHash: payload.intentHash,
    policyHash: payload.policyHash,
    evidenceDigest: payload.evidenceDigest,
    revision: payload.revision,
    decision: payload.decision,
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    kid: payload.kid,
    alg: 'Ed25519',
  };
  assertPayload(copy);
  const sig = new Uint8Array(await crypto.subtle.sign(ED25519, key.privateKey, receiptSigningBytes(copy)));
  const signature = base64UrlEncode(sig);
  if (sig.length !== 64 || signature.length !== 86) throw new Error('unexpected Ed25519 signature length');
  return { payload: copy, signature };
}

export type KeySetProblem = 'KEYSET_INVALID';

const ENTRY_FIELDS = ['kid', 'kty', 'crv', 'alg', 'x', 'use', 'status', 'notBefore', 'notAfter'] as const;

/** Strict keyset validation: exact fields, Ed25519 only, kids bound to the keyset environment, no duplicates. */
export function validateKeySet(input: unknown): Result<KeySet> {
  if (!isPlainObject(input)) return { ok: false, errors: ['keyset must be an object'] };
  const errors = exactKeys(input, ['issuer', 'environment', 'keys']);
  const env = input.environment;
  if (env !== 'live' && env !== 'replay') errors.push('environment must be live|replay');
  if (typeof input.issuer !== 'string' || input.issuer.length > 256 || !/^https:\/\/[^\s]+$/.test(input.issuer)) errors.push('issuer must be an https URI');
  if (!Array.isArray(input.keys) || input.keys.length > 32) {
    errors.push('keys must be an array of at most 32 entries');
    return { ok: false, errors };
  }
  const seen = new Set<string>();
  input.keys.forEach((k: unknown, i: number) => {
    if (!isPlainObject(k)) { errors.push(`keys[${i}] must be an object`); return; }
    errors.push(...exactKeys(k, ENTRY_FIELDS).map((e) => `keys[${i}] ${e}`));
    if (env === 'live' || env === 'replay') {
      if (!isKidFor(k.kid, env)) errors.push(`keys[${i}].kid not bound to ${env}`);
    }
    if (typeof k.kid === 'string') {
      if (seen.has(k.kid)) errors.push(`keys[${i}].kid duplicate`);
      seen.add(k.kid);
    }
    if (k.kty !== 'OKP' || k.crv !== 'Ed25519' || k.alg !== 'Ed25519' || k.use !== 'sig') errors.push(`keys[${i}] must be OKP/Ed25519/sig`);
    if (!decodeCanonicalB64u(k.x, 32)) errors.push(`keys[${i}].x must be canonical 32-byte base64url`);
    if (k.status !== 'active' && k.status !== 'retiring' && k.status !== 'revoked') errors.push(`keys[${i}].status invalid`);
    const nb = parseRfc3339(k.notBefore);
    const na = parseRfc3339(k.notAfter);
    if (nb === null || na === null || na <= nb) errors.push(`keys[${i}] validity window invalid`);
  });
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: input as unknown as KeySet };
}

export type SignatureFailure =
  | 'ALG'
  | 'SCHEMA'
  | 'KEYSET_INVALID'
  | 'ENVIRONMENT_MISMATCH'
  | 'UNKNOWN_KID'
  | 'REVOKED_KEY'
  | 'KEY_NOT_VALID'
  | 'BAD_SIGNATURE';

/** Key usable at time t: [notBefore, notAfter). */
export function keyValidAt(entry: PublicKeyEntry, t: number): boolean {
  const nb = parseRfc3339(entry.notBefore);
  const na = parseRfc3339(entry.notAfter);
  return nb !== null && na !== null && t >= nb && t < na;
}

/**
 * Verifies the Ed25519 signature of a receipt against a keyset the caller obtained independently.
 * Pins alg Ed25519; the key is selected only by `kid` from the supplied keyset (receipts can never point at keys).
 * 'retiring' keys still verify (rotation overlap); 'revoked' keys never do. Key validity must cover both `nowMs`
 * and the receipt's `issuedAt`. Does NOT check issuer/audience/intent/expiry/status - that is the consumer's job.
 */
export async function verifyReceiptSignature(r: SignedReceipt, keyset: KeySet, nowMs: number): Promise<{ ok: boolean; reason: SignatureFailure | null }> {
  const fail = (reason: SignatureFailure) => ({ ok: false, reason });
  // Plain-data snapshot so every check below sees the same values (no getters/proxies/toJSON games).
  let rec: unknown;
  try {
    const json = JSON.stringify(r);
    rec = typeof json === 'string' && json.length <= 8192 ? (JSON.parse(json) as unknown) : null;
  } catch {
    rec = null;
  }
  if (isPlainObject(rec) && isPlainObject(rec.payload) && rec.payload.alg !== 'Ed25519') return fail('ALG');
  const shape = validateSignedReceiptShape(rec);
  if (!shape.ok) return fail('SCHEMA');
  const ks = validateKeySet(keyset);
  if (!ks.ok) return fail('KEYSET_INVALID');
  const p = shape.value.payload;
  if (ks.value.environment !== p.environment || !isKidFor(p.kid, p.environment)) return fail('ENVIRONMENT_MISMATCH');
  const entry = ks.value.keys.find((k) => k.kid === p.kid);
  if (!entry) return fail('UNKNOWN_KID');
  if (entry.status === 'revoked') return fail('REVOKED_KEY');
  const iat = parseRfc3339(p.issuedAt) as number;
  if (!Number.isFinite(nowMs) || !keyValidAt(entry, nowMs) || !keyValidAt(entry, iat)) return fail('KEY_NOT_VALID');
  const sig = decodeCanonicalB64u(shape.value.signature, 64);
  const x = decodeCanonicalB64u(entry.x, 32);
  if (!sig || !x) return fail('BAD_SIGNATURE');
  try {
    const pub = await crypto.subtle.importKey('raw', x as Uint8Array<ArrayBuffer>, ED25519, false, ['verify']);
    const ok = await crypto.subtle.verify(ED25519, pub, sig as Uint8Array<ArrayBuffer>, receiptSigningBytes(p));
    return ok ? { ok: true, reason: null } : fail('BAD_SIGNATURE');
  } catch {
    return fail('BAD_SIGNATURE');
  }
}
