/**
 * Additive Ed25519-signed Solana devnet transaction assessment receipts.
 *
 * Uses strict domain separation (`SENTINEL_DEVNET_TX_RECEIPT_DOMAIN + "\n" + JCS(receipt)`)
 * so devnet transaction assessment signatures can NEVER collide with mainnet ACQUIRE receipts
 * (whose signing input begins with "{"). Signs assessment decisions only; never signs transactions.
 */
import {
  DEVNET_TX_ID_RE,
  DEVNET_TX_MAX_TTL_MS,
  DEVNET_TX_REASON_CODES,
  HASH_RE,
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  canonicalize,
  decodeBase64Strict,
  encodeBase64,
  exactKeys,
  isPlainObject,
  parseLamportsU64,
  utf8,
  type DevnetTxAssessmentDecision,
  type DevnetTxFeePolicyMode,
  type DevnetTxReasonCode,
  type Result,
} from '@sentinel/contracts';
import { decodeCanonicalB64u, type SigningKey } from './keys';

export const SENTINEL_DEVNET_TX_RECEIPT_DOMAIN = 'meku.sentinel.devnet_tx_assessment.v1' as const;

const ED25519 = { name: 'Ed25519' } as const;
const POLICY_REVISION_RE = /^[A-Za-z0-9._:/+-]{1,128}$/;
const AUDIENCE_RE = /^[\x21-\x7e]{1,128}$/;
const REASON_CODE_SET: ReadonlySet<string> = new Set(DEVNET_TX_REASON_CODES);
const MAX_RECEIPT_JSON_CHARS = 16 * 1024;

export const DEFAULT_DEVNET_TX_AUDIENCE = 'sentinel-consumer-v1' as const;

export const DEVNET_TX_RECEIPT_REQUIRED_KEYS = [
  'receiptId',
  'schemaVersion',
  'cluster',
  'genesisHash',
  'decision',
  'reasonCodes',
  'policyRevision',
  'audience',
  'txMessageSha256',
  'correlationId',
  'taskId',
  'feePolicyMode',
  'grossLamports',
  'humanLamports',
  'mekuFeeLamports',
  'stopEpoch',
  'evaluatedAtMs',
  'expiresAtMs',
  'coinGeckoUsed',
  'keyId',
] as const;

export interface DevnetTxAssessmentReceipt {
  receiptId: string;
  schemaVersion: typeof SENTINEL_DEVNET_TX_SCHEMA_VERSION;
  cluster: 'devnet';
  genesisHash: typeof SOLANA_DEVNET_GENESIS_HASH;
  decision: 'ALLOW' | 'DENY';
  reasonCodes: DevnetTxReasonCode[];
  policyRevision: string;
  audience: string;
  txMessageSha256: string;
  correlationId: string;
  taskId: string;
  feePolicyMode: DevnetTxFeePolicyMode;
  grossLamports: string;
  humanLamports: string;
  mekuFeeLamports: string;
  stopEpoch: number;
  evaluatedAtMs: number;
  expiresAtMs: number;
  coinGeckoUsed: false;
  keyId: string;
}

export interface SignedDevnetTxReceipt {
  receipt: DevnetTxAssessmentReceipt;
  signature: string;
  keyId: string;
}

export type DevnetTxSigningKey =
  | Pick<SigningKey, 'kid' | 'privateKey'>
  | { keyId: string; privateKey: CryptoKey };

export type DevnetTxSignatureFailure =
  | 'INVALID_RECEIPT_SCHEMA'
  | 'INVALID_PUBLIC_KEY'
  | 'KEY_ID_MISMATCH'
  | 'BAD_SIGNATURE';

function cloneCleanReceipt(r: DevnetTxAssessmentReceipt): DevnetTxAssessmentReceipt {
  return {
    receiptId: r.receiptId,
    schemaVersion: r.schemaVersion,
    cluster: r.cluster,
    genesisHash: r.genesisHash,
    decision: r.decision,
    reasonCodes: [...r.reasonCodes],
    policyRevision: r.policyRevision,
    audience: r.audience,
    txMessageSha256: r.txMessageSha256,
    correlationId: r.correlationId,
    taskId: r.taskId,
    feePolicyMode: r.feePolicyMode,
    grossLamports: r.grossLamports,
    humanLamports: r.humanLamports,
    mekuFeeLamports: r.mekuFeeLamports,
    stopEpoch: r.stopEpoch,
    evaluatedAtMs: r.evaluatedAtMs,
    expiresAtMs: r.expiresAtMs,
    coinGeckoUsed: false,
    keyId: r.keyId,
  };
}

/** Strict structural validation of a DevnetTxAssessmentReceipt (exact 19 canonical fields). */
export function validateDevnetTxReceipt(input: unknown): Result<DevnetTxAssessmentReceipt> {
  if (!isPlainObject(input)) return { ok: false, errors: ['receipt must be a plain JSON object'] };
  const errors = exactKeys(input, DEVNET_TX_RECEIPT_REQUIRED_KEYS);

  if ('receiptId' in input && (typeof input.receiptId !== 'string' || !DEVNET_TX_ID_RE.test(input.receiptId))) {
    errors.push('receiptId must match ^[A-Za-z0-9._:/-]{1,128}$');
  }
  if ('schemaVersion' in input && input.schemaVersion !== SENTINEL_DEVNET_TX_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be "${SENTINEL_DEVNET_TX_SCHEMA_VERSION}"`);
  }
  if ('cluster' in input && input.cluster !== 'devnet') {
    errors.push('cluster must be "devnet"');
  }
  if ('genesisHash' in input && input.genesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
    errors.push(`genesisHash must be "${SOLANA_DEVNET_GENESIS_HASH}"`);
  }
  const decision = input.decision;
  if ('decision' in input && decision !== 'ALLOW' && decision !== 'DENY') {
    errors.push('decision must be "ALLOW" or "DENY"');
  }
  if ('reasonCodes' in input) {
    if (!Array.isArray(input.reasonCodes)) {
      errors.push('reasonCodes must be an array');
    } else {
      const seen = new Set<string>();
      for (const c of input.reasonCodes) {
        if (typeof c !== 'string' || !REASON_CODE_SET.has(c)) {
          errors.push('reasonCodes contains unknown code');
        } else if (seen.has(c)) {
          errors.push('reasonCodes contains duplicate code');
        } else {
          seen.add(c);
        }
      }
      if (decision === 'ALLOW' && input.reasonCodes.length > 0) {
        errors.push('ALLOW receipt must have empty reasonCodes');
      }
      if (decision === 'DENY' && input.reasonCodes.length === 0) {
        errors.push('DENY receipt must include at least one reasonCode');
      }
    }
  }
  if ('policyRevision' in input && (typeof input.policyRevision !== 'string' || !POLICY_REVISION_RE.test(input.policyRevision))) {
    errors.push('policyRevision must match ^[A-Za-z0-9._:/+-]{1,128}$');
  }
  if ('audience' in input && (typeof input.audience !== 'string' || !AUDIENCE_RE.test(input.audience))) {
    errors.push('audience must match ^[\\x21-\\x7e]{1,128}$');
  }
  if ('txMessageSha256' in input && (typeof input.txMessageSha256 !== 'string' || !HASH_RE.test(input.txMessageSha256))) {
    errors.push('txMessageSha256 must be 64 lowercase hex characters');
  }
  if ('correlationId' in input && (typeof input.correlationId !== 'string' || !DEVNET_TX_ID_RE.test(input.correlationId))) {
    errors.push('correlationId must match ^[A-Za-z0-9._:/-]{1,128}$');
  }
  if ('taskId' in input && (typeof input.taskId !== 'string' || !DEVNET_TX_ID_RE.test(input.taskId))) {
    errors.push('taskId must match ^[A-Za-z0-9._:/-]{1,128}$');
  }
  if ('feePolicyMode' in input && input.feePolicyMode !== 'STANDARD_95_5' && input.feePolicyMode !== 'DESIGNATED_ZERO_FEE_PILOT') {
    errors.push('feePolicyMode must be "STANDARD_95_5" or "DESIGNATED_ZERO_FEE_PILOT"');
  }

  const allowZeroAmounts = decision !== 'ALLOW';
  if ('grossLamports' in input && (typeof input.grossLamports !== 'string' || parseLamportsU64(input.grossLamports, { allowZero: allowZeroAmounts }) === null)) {
    errors.push('grossLamports must be a valid u64 integer string');
  }
  if ('humanLamports' in input && (typeof input.humanLamports !== 'string' || parseLamportsU64(input.humanLamports, { allowZero: allowZeroAmounts }) === null)) {
    errors.push('humanLamports must be a valid u64 integer string');
  }
  if ('mekuFeeLamports' in input && (typeof input.mekuFeeLamports !== 'string' || parseLamportsU64(input.mekuFeeLamports, { allowZero: true }) === null)) {
    errors.push('mekuFeeLamports must be a non-negative u64 integer string');
  }

  for (const k of ['stopEpoch', 'evaluatedAtMs', 'expiresAtMs'] as const) {
    if (k in input && (typeof input[k] !== 'number' || !Number.isSafeInteger(input[k]) || (input[k] as number) < 0)) {
      errors.push(`${k} must be a non-negative safe integer`);
    }
  }
  if (
    decision === 'ALLOW' &&
    typeof input.evaluatedAtMs === 'number' &&
    typeof input.expiresAtMs === 'number' &&
    Number.isSafeInteger(input.evaluatedAtMs) &&
    Number.isSafeInteger(input.expiresAtMs)
  ) {
    if (input.evaluatedAtMs <= 0 || input.expiresAtMs <= input.evaluatedAtMs) {
      errors.push('ALLOW receipt must satisfy 0 < evaluatedAtMs < expiresAtMs');
    } else if (input.expiresAtMs - input.evaluatedAtMs > DEVNET_TX_MAX_TTL_MS) {
      errors.push(`ALLOW receipt TTL exceeds max ${DEVNET_TX_MAX_TTL_MS} ms`);
    }
  }
  if ('coinGeckoUsed' in input && input.coinGeckoUsed !== false) {
    errors.push('coinGeckoUsed must be false');
  }
  if ('keyId' in input && (typeof input.keyId !== 'string' || !DEVNET_TX_ID_RE.test(input.keyId))) {
    errors.push('keyId must match ^[A-Za-z0-9._:/-]{1,128}$');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: cloneCleanReceipt(input as unknown as DevnetTxAssessmentReceipt) };
}

/** Builds a validated 20-field DevnetTxAssessmentReceipt from a deterministic policy decision. */
export function buildDevnetTxReceipt(
  decision: DevnetTxAssessmentDecision,
  opts: { receiptId: string; keyId: string; audience?: string },
): DevnetTxAssessmentReceipt {
  if (!isPlainObject(decision) || !isPlainObject(opts)) {
    throw new TypeError('decision and opts objects are required');
  }
  const candidate: DevnetTxAssessmentReceipt = {
    receiptId: opts.receiptId,
    schemaVersion: decision.schemaVersion,
    cluster: decision.cluster,
    genesisHash: decision.genesisHash,
    decision: decision.decision,
    reasonCodes: Array.isArray(decision.reasonCodes) ? [...decision.reasonCodes] : ([] as DevnetTxReasonCode[]),
    policyRevision: decision.policyRevision,
    audience: opts.audience === undefined ? DEFAULT_DEVNET_TX_AUDIENCE : opts.audience,
    txMessageSha256: decision.txMessageSha256,
    correlationId: decision.correlationId,
    taskId: decision.taskId,
    feePolicyMode: decision.feePolicyMode,
    grossLamports: decision.grossLamports,
    humanLamports: decision.humanLamports,
    mekuFeeLamports: decision.mekuFeeLamports,
    stopEpoch: decision.stopEpoch,
    evaluatedAtMs: decision.evaluatedAtMs,
    expiresAtMs: decision.expiresAtMs,
    coinGeckoUsed: decision.coinGeckoUsed,
    keyId: opts.keyId,
  };
  const checked = validateDevnetTxReceipt(candidate);
  if (!checked.ok) {
    throw new TypeError(`invalid devnet tx receipt: ${checked.errors.join('; ')}`);
  }
  return checked.value;
}

/**
 * Exact domain-separated bytes signed by Ed25519:
 * UTF-8 of `${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n${JCS(receipt)}`.
 */
export function devnetTxReceiptSigningBytes(receipt: DevnetTxAssessmentReceipt): Uint8Array<ArrayBuffer> {
  const checked = validateDevnetTxReceipt(receipt);
  if (!checked.ok) {
    throw new TypeError(`invalid devnet tx receipt: ${checked.errors.join('; ')}`);
  }
  return utf8(`${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n${canonicalize(checked.value)}`);
}

/** Signs a DevnetTxAssessmentReceipt with Ed25519 over the domain-separated canonical payload. */
export async function signDevnetTxReceipt(
  receipt: DevnetTxAssessmentReceipt,
  key: DevnetTxSigningKey,
): Promise<SignedDevnetTxReceipt> {
  if (!key || typeof key !== 'object') {
    throw new TypeError('signing key is required');
  }
  const keyId = 'kid' in key ? key.kid : key.keyId;
  if (typeof keyId !== 'string' || !DEVNET_TX_ID_RE.test(keyId)) {
    throw new TypeError('signing key must have a valid keyId');
  }
  const checked = validateDevnetTxReceipt(receipt);
  if (!checked.ok) {
    throw new TypeError(`invalid devnet tx receipt: ${checked.errors.join('; ')}`);
  }
  const copy = checked.value;
  if (copy.keyId !== keyId) {
    throw new TypeError('receipt keyId does not match signing key');
  }
  const signingBytes = utf8(`${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n${canonicalize(copy)}`);
  const sigBytes = new Uint8Array(await crypto.subtle.sign(ED25519, key.privateKey, signingBytes));
  if (sigBytes.length !== 64) {
    throw new Error('unexpected Ed25519 signature length');
  }
  const signature = encodeBase64(sigBytes);
  return { receipt: copy, signature, keyId };
}

function extractRawPublicKeyBytes(
  publicKeyJwkOrBytes: unknown,
  expectedKeyId: string,
): { ok: true; bytes: Uint8Array } | { ok: false; reason: 'INVALID_PUBLIC_KEY' | 'KEY_ID_MISMATCH' } {
  if (publicKeyJwkOrBytes instanceof Uint8Array) {
    if (publicKeyJwkOrBytes.length !== 32) return { ok: false, reason: 'INVALID_PUBLIC_KEY' };
    return { ok: true, bytes: new Uint8Array(publicKeyJwkOrBytes) };
  }
  if (!isPlainObject(publicKeyJwkOrBytes)) {
    return { ok: false, reason: 'INVALID_PUBLIC_KEY' };
  }
  const jwk = publicKeyJwkOrBytes;
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || jwk.d !== undefined) {
    return { ok: false, reason: 'INVALID_PUBLIC_KEY' };
  }
  if (jwk.alg !== undefined && jwk.alg !== 'Ed25519' && jwk.alg !== 'EdDSA') {
    return { ok: false, reason: 'INVALID_PUBLIC_KEY' };
  }
  if (jwk.use !== undefined && jwk.use !== 'sig') {
    return { ok: false, reason: 'INVALID_PUBLIC_KEY' };
  }
  if (jwk.kid !== undefined) {
    if (typeof jwk.kid !== 'string' || jwk.kid !== expectedKeyId) {
      return { ok: false, reason: 'KEY_ID_MISMATCH' };
    }
  }
  const x = decodeCanonicalB64u(jwk.x, 32);
  if (x === null) return { ok: false, reason: 'INVALID_PUBLIC_KEY' };
  return { ok: true, bytes: x };
}

/**
 * Low-level cryptographic signature verification of a DevnetTxAssessmentReceipt.
 * Does NOT check expiry, stopEpoch, txMessageSha256 binding, or ALLOW decision — use
 * `@sentinel/client`'s `verifyDevnetTxReceiptForAction` for full pre-sign enforcement.
 */
export async function verifyDevnetTxReceiptSignature(
  receipt: unknown,
  signatureBase64: unknown,
  publicKeyJwkOrBytes: unknown,
): Promise<{ ok: boolean; reason: DevnetTxSignatureFailure | null }> {
  let snap: unknown;
  try {
    const raw = JSON.stringify(receipt);
    snap = typeof raw === 'string' && raw.length <= MAX_RECEIPT_JSON_CHARS ? (JSON.parse(raw) as unknown) : null;
  } catch {
    snap = null;
  }
  const checked = validateDevnetTxReceipt(snap);
  if (!checked.ok) return { ok: false, reason: 'INVALID_RECEIPT_SCHEMA' };

  const keyRes = extractRawPublicKeyBytes(publicKeyJwkOrBytes, checked.value.keyId);
  if (!keyRes.ok) return { ok: false, reason: keyRes.reason };

  const sigBytes = decodeBase64Strict(signatureBase64, 128);
  if (sigBytes === null || sigBytes.length !== 64) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }

  try {
    const pub = await crypto.subtle.importKey('raw', keyRes.bytes as Uint8Array<ArrayBuffer>, ED25519, false, ['verify']);
    const payloadBytes = utf8(`${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n${canonicalize(checked.value)}`);
    const valid = await crypto.subtle.verify(ED25519, pub, sigBytes as Uint8Array<ArrayBuffer>, payloadBytes);
    return valid ? { ok: true, reason: null } : { ok: false, reason: 'BAD_SIGNATURE' };
  } catch {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
}
