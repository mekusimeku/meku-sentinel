/**
 * Independent pre-sign verifier for Solana devnet serialized transaction assessment receipts.
 *
 * Written independently of the receipt signer package (consumer never shares signer code paths).
 * Enforces fail-closed cryptographic binding between the exact Solana transaction message bytes
 * about to be signed by the user signer and the Ed25519-signed SENTINEL ALLOW receipt:
 *  - Recomputes SHA-256 over `expectedTxMessageBytes` and checks constant-time equality with `receipt.txMessageSha256`.
 *  - Verifies Ed25519 signature over `${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n${JCS(receipt)}`.
 *  - Enforces `decision === "ALLOW"`, `cluster === "devnet"`, `genesisHash === SOLANA_DEVNET_GENESIS_HASH`,
 *    `nowMs < expiresAtMs`, `expiresAtMs - evaluatedAtMs <= 300_000`, `stopEpoch === expectedStopEpoch`,
 *    optional `policyRevision === expectedPolicyRevision`, and `coinGeckoUsed === false`.
 *  - Fails closed with deterministic typed reason codes on ANY mismatch, expiry, stale epoch, tamper, or non-ALLOW.
 */
import {
  DEVNET_TX_ID_RE,
  DEVNET_TX_MAX_MESSAGE_BYTES,
  DEVNET_TX_MAX_TTL_MS,
  DEVNET_TX_REASON_CODES,
  HASH_RE,
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  canonicalize,
  decodeBase64Strict,
  exactKeys,
  isPlainObject,
  parseLamportsU64,
  parseRfc3339,
  sha256HexSync,
  timingSafeEqual,
  utf8,
} from '@sentinel/contracts';
import { canonicalB64u } from './parse';

export const SENTINEL_DEVNET_TX_RECEIPT_DOMAIN = 'meku.sentinel.devnet_tx_assessment.v1' as const;

const ED25519 = { name: 'Ed25519' } as const;
const MAX_RECEIPT_JSON_CHARS = 16 * 1024;
const MAX_FUTURE_SKEW_CAP_MS = 5_000;
const POLICY_REVISION_RE = /^[A-Za-z0-9._:/+-]{1,128}$/;
const AUDIENCE_RE = /^[\x21-\x7e]{1,128}$/;
const REASON_CODE_SET: ReadonlySet<string> = new Set(DEVNET_TX_REASON_CODES);

const RECEIPT_REQUIRED_KEYS = [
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

export const DEVNET_TX_VERIFY_REASON_CODES = [
  'INVALID_VERIFY_INPUT',
  'INVALID_RECEIPT_SCHEMA',
  'INVALID_PUBLIC_KEY',
  'KEY_ID_MISMATCH',
  'REVOKED_KEY',
  'KEY_NOT_VALID',
  'INVALID_SIGNATURE',
  'NON_ALLOW_DECISION',
  'CLUSTER_MISMATCH',
  'GENESIS_HASH_MISMATCH',
  'COINGECKO_USED_FORBIDDEN',
  'RECEIPT_NOT_YET_VALID',
  'RECEIPT_EXPIRED',
  'TTL_EXCEEDED',
  'STOP_EPOCH_MISMATCH',
  'POLICY_REVISION_MISMATCH',
  'AUDIENCE_MISMATCH',
  'INVALID_EXPECTED_TX_MESSAGE',
  'TX_MESSAGE_HASH_MISMATCH',
] as const;

export type DevnetTxVerifyReasonCode = (typeof DEVNET_TX_VERIFY_REASON_CODES)[number];

export interface VerifyDevnetTxReceiptInput {
  receipt: unknown;
  signatureBase64: unknown;
  publicKeyJwkOrBytes: unknown;
  expectedTxMessageBytes: Uint8Array;
  expectedCluster?: 'devnet';
  expectedPolicyRevision?: string;
  expectedAudience?: string;
  expectedStopEpoch: number;
  nowMs: number;
  maxFutureSkewMs?: number;
}

export interface VerifyDevnetTxReceiptResult {
  ok: boolean;
  proceed: boolean;
  reasonCodes: DevnetTxVerifyReasonCode[];
  computedTxMessageSha256: string | null;
}

function snapshotPlain(input: unknown): Record<string, unknown> | null {
  if (!isPlainObject(input)) return null;
  try {
    const s = JSON.stringify(input);
    if (typeof s !== 'string' || s.length > MAX_RECEIPT_JSON_CHARS) return null;
    const parsed = JSON.parse(s) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasValidReceiptSchema(r: Record<string, unknown>): boolean {
  if (exactKeys(r, RECEIPT_REQUIRED_KEYS).length > 0) return false;
  if (typeof r.receiptId !== 'string' || !DEVNET_TX_ID_RE.test(r.receiptId)) return false;
  if (r.schemaVersion !== SENTINEL_DEVNET_TX_SCHEMA_VERSION) return false;
  if (r.cluster !== 'devnet') return false;
  if (r.genesisHash !== SOLANA_DEVNET_GENESIS_HASH) return false;
  if (r.decision !== 'ALLOW' && r.decision !== 'DENY') return false;
  if (!Array.isArray(r.reasonCodes)) return false;
  const seen = new Set<string>();
  for (const c of r.reasonCodes) {
    if (typeof c !== 'string' || !REASON_CODE_SET.has(c) || seen.has(c)) return false;
    seen.add(c);
  }
  if (r.decision === 'ALLOW' && r.reasonCodes.length !== 0) return false;
  if (r.decision === 'DENY' && r.reasonCodes.length === 0) return false;
  if (typeof r.policyRevision !== 'string' || !POLICY_REVISION_RE.test(r.policyRevision)) return false;
  if (typeof r.audience !== 'string' || !AUDIENCE_RE.test(r.audience)) return false;
  if (typeof r.txMessageSha256 !== 'string' || !HASH_RE.test(r.txMessageSha256)) return false;
  if (typeof r.correlationId !== 'string' || !DEVNET_TX_ID_RE.test(r.correlationId)) return false;
  if (typeof r.taskId !== 'string' || !DEVNET_TX_ID_RE.test(r.taskId)) return false;
  if (r.feePolicyMode !== 'STANDARD_95_5' && r.feePolicyMode !== 'DESIGNATED_ZERO_FEE_PILOT') return false;
  const allowZero = r.decision !== 'ALLOW';
  if (typeof r.grossLamports !== 'string' || parseLamportsU64(r.grossLamports, { allowZero }) === null) return false;
  if (typeof r.humanLamports !== 'string' || parseLamportsU64(r.humanLamports, { allowZero }) === null) return false;
  if (typeof r.mekuFeeLamports !== 'string' || parseLamportsU64(r.mekuFeeLamports, { allowZero: true }) === null) return false;
  for (const k of ['stopEpoch', 'evaluatedAtMs', 'expiresAtMs'] as const) {
    if (typeof r[k] !== 'number' || !Number.isSafeInteger(r[k]) || (r[k] as number) < 0) return false;
  }
  if (r.decision === 'ALLOW' && ((r.evaluatedAtMs as number) <= 0 || (r.expiresAtMs as number) <= (r.evaluatedAtMs as number))) {
    return false;
  }
  if (r.coinGeckoUsed !== false) return false;
  if (typeof r.keyId !== 'string' || !DEVNET_TX_ID_RE.test(r.keyId)) return false;
  return true;
}

interface ResolvedPublicKey {
  bytes: Uint8Array | null;
  reasons: DevnetTxVerifyReasonCode[];
}

function checkKeyEntry(
  entry: Record<string, unknown>,
  expectedKeyId: string | null,
  nowMs: number | null,
  evaluatedAtMs: number | null,
): ResolvedPublicKey {
  const reasons: DevnetTxVerifyReasonCode[] = [];
  if (entry.kty !== 'OKP' || entry.crv !== 'Ed25519' || entry.d !== undefined) {
    return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
  }
  if (entry.alg !== undefined && entry.alg !== 'Ed25519' && entry.alg !== 'EdDSA') {
    return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
  }
  if (entry.use !== undefined && entry.use !== 'sig') {
    return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
  }
  const x = canonicalB64u(entry.x, 32);
  if (!x) return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };

  if (entry.kid !== undefined) {
    if (typeof entry.kid !== 'string' || (expectedKeyId !== null && entry.kid !== expectedKeyId)) {
      reasons.push('KEY_ID_MISMATCH');
    }
  }
  if (entry.status !== undefined) {
    if (entry.status === 'revoked') {
      reasons.push('REVOKED_KEY');
    } else if (entry.status !== 'active' && entry.status !== 'retiring') {
      reasons.push('INVALID_PUBLIC_KEY');
    }
  }
  if (entry.notBefore !== undefined || entry.notAfter !== undefined) {
    const nb = parseRfc3339(entry.notBefore);
    const na = parseRfc3339(entry.notAfter);
    if (nb === null || na === null || na <= nb) {
      reasons.push('KEY_NOT_VALID');
    } else {
      if (nowMs !== null && (nowMs < nb || nowMs >= na)) reasons.push('KEY_NOT_VALID');
      if (evaluatedAtMs !== null && (evaluatedAtMs < nb || evaluatedAtMs >= na)) reasons.push('KEY_NOT_VALID');
    }
  }
  return { bytes: x, reasons };
}

function resolvePublicKey(
  publicKeyJwkOrBytes: unknown,
  expectedKeyId: string | null,
  nowMs: number | null,
  evaluatedAtMs: number | null,
): ResolvedPublicKey {
  if (publicKeyJwkOrBytes instanceof Uint8Array) {
    if (publicKeyJwkOrBytes.length !== 32) {
      return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
    }
    return { bytes: new Uint8Array(publicKeyJwkOrBytes), reasons: [] };
  }

  if (!isPlainObject(publicKeyJwkOrBytes)) {
    return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
  }

  // Support Sentinel KeySet (`/.well-known/sentinel-keys.json`) in addition to single JWK
  if (Array.isArray(publicKeyJwkOrBytes.keys)) {
    if (publicKeyJwkOrBytes.environment !== undefined && publicKeyJwkOrBytes.environment !== 'live') {
      return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
    }
    if (publicKeyJwkOrBytes.keys.length === 0 || publicKeyJwkOrBytes.keys.length > 32) {
      return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
    }
    if (expectedKeyId === null) {
      return { bytes: null, reasons: ['KEY_ID_MISMATCH'] };
    }
    let matched: Record<string, unknown> | null = null;
    const seenKids = new Set<string>();
    for (const item of publicKeyJwkOrBytes.keys) {
      if (!isPlainObject(item) || typeof item.kid !== 'string' || seenKids.has(item.kid)) {
        return { bytes: null, reasons: ['INVALID_PUBLIC_KEY'] };
      }
      seenKids.add(item.kid);
      if (item.kid === expectedKeyId) matched = item;
    }
    if (!matched) {
      return { bytes: null, reasons: ['KEY_ID_MISMATCH'] };
    }
    return checkKeyEntry(matched, expectedKeyId, nowMs, evaluatedAtMs);
  }

  return checkKeyEntry(publicKeyJwkOrBytes, expectedKeyId, nowMs, evaluatedAtMs);
}

/**
 * Verifies a SENTINEL Ed25519-signed Solana devnet transaction assessment receipt immediately
 * before client signing. Fails closed on ANY mismatch, expiry, stale epoch, signature
 * error, or non-ALLOW decision. Never throws on untrusted inputs.
 */
export async function verifyDevnetTxReceiptForAction(
  input: VerifyDevnetTxReceiptInput,
): Promise<VerifyDevnetTxReceiptResult> {
  const reasons = new Set<DevnetTxVerifyReasonCode>();
  const add = (code: DevnetTxVerifyReasonCode): void => {
    reasons.add(code);
  };

  if (!isPlainObject(input)) {
    return { ok: false, proceed: false, reasonCodes: ['INVALID_VERIFY_INPUT'], computedTxMessageSha256: null };
  }

  const nowMsValid = typeof input.nowMs === 'number' && Number.isSafeInteger(input.nowMs) && input.nowMs >= 0;
  if (!nowMsValid) add('INVALID_VERIFY_INPUT');

  const stopEpochValid =
    typeof input.expectedStopEpoch === 'number' &&
    Number.isSafeInteger(input.expectedStopEpoch) &&
    input.expectedStopEpoch >= 0;
  if (!stopEpochValid) add('INVALID_VERIFY_INPUT');

  const expectedCluster = input.expectedCluster === undefined ? 'devnet' : input.expectedCluster;
  if (expectedCluster !== 'devnet') {
    add('CLUSTER_MISMATCH');
  }

  let maxFutureSkewMs = 0;
  if (input.maxFutureSkewMs !== undefined) {
    if (
      typeof input.maxFutureSkewMs !== 'number' ||
      !Number.isSafeInteger(input.maxFutureSkewMs) ||
      input.maxFutureSkewMs < 0 ||
      input.maxFutureSkewMs > MAX_FUTURE_SKEW_CAP_MS
    ) {
      add('INVALID_VERIFY_INPUT');
    } else {
      maxFutureSkewMs = input.maxFutureSkewMs;
    }
  }

  let computedTxMessageSha256: string | null = null;
  if (
    !(input.expectedTxMessageBytes instanceof Uint8Array) ||
    input.expectedTxMessageBytes.length === 0 ||
    input.expectedTxMessageBytes.length > DEVNET_TX_MAX_MESSAGE_BYTES
  ) {
    add('INVALID_EXPECTED_TX_MESSAGE');
    add('TX_MESSAGE_HASH_MISMATCH');
  } else {
    computedTxMessageSha256 = sha256HexSync(input.expectedTxMessageBytes);
  }

  const snap = snapshotPlain(input.receipt);
  const schemaOk = snap !== null && hasValidReceiptSchema(snap);
  if (!schemaOk) {
    add('INVALID_RECEIPT_SCHEMA');
  }

  const expectedKeyId = snap !== null && typeof snap.keyId === 'string' && DEVNET_TX_ID_RE.test(snap.keyId)
    ? snap.keyId
    : null;
  const evaluatedAtMs =
    snap !== null && typeof snap.evaluatedAtMs === 'number' && Number.isSafeInteger(snap.evaluatedAtMs) && snap.evaluatedAtMs >= 0
      ? snap.evaluatedAtMs
      : null;
  const expiresAtMs =
    snap !== null && typeof snap.expiresAtMs === 'number' && Number.isSafeInteger(snap.expiresAtMs) && snap.expiresAtMs >= 0
      ? snap.expiresAtMs
      : null;

  if (snap !== null) {
    if (snap.decision !== 'ALLOW' || (Array.isArray(snap.reasonCodes) && snap.reasonCodes.length > 0)) {
      add('NON_ALLOW_DECISION');
    }
    if (snap.cluster !== 'devnet') {
      add('CLUSTER_MISMATCH');
    }
    if (snap.genesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
      add('GENESIS_HASH_MISMATCH');
    }
    if (snap.coinGeckoUsed !== false) {
      add('COINGECKO_USED_FORBIDDEN');
    }
    if (
      !stopEpochValid ||
      typeof snap.stopEpoch !== 'number' ||
      !Number.isSafeInteger(snap.stopEpoch) ||
      snap.stopEpoch !== input.expectedStopEpoch
    ) {
      add('STOP_EPOCH_MISMATCH');
    }
    if (input.expectedPolicyRevision !== undefined) {
      if (
        typeof input.expectedPolicyRevision !== 'string' ||
        !POLICY_REVISION_RE.test(input.expectedPolicyRevision) ||
        snap.policyRevision !== input.expectedPolicyRevision
      ) {
        add('POLICY_REVISION_MISMATCH');
      }
    }
    if (input.expectedAudience !== undefined) {
      if (
        typeof input.expectedAudience !== 'string' ||
        !AUDIENCE_RE.test(input.expectedAudience) ||
        snap.audience !== input.expectedAudience
      ) {
        add('AUDIENCE_MISMATCH');
      }
    }

    if (evaluatedAtMs !== null && expiresAtMs !== null) {
      if (expiresAtMs > evaluatedAtMs && expiresAtMs - evaluatedAtMs > DEVNET_TX_MAX_TTL_MS) {
        add('TTL_EXCEEDED');
      }
      if (nowMsValid) {
        if (input.nowMs >= expiresAtMs) {
          add('RECEIPT_EXPIRED');
        }
        if (evaluatedAtMs > input.nowMs + maxFutureSkewMs) {
          add('RECEIPT_NOT_YET_VALID');
        }
      }
    }

    if (
      computedTxMessageSha256 === null ||
      typeof snap.txMessageSha256 !== 'string' ||
      !HASH_RE.test(snap.txMessageSha256) ||
      !timingSafeEqual(computedTxMessageSha256, snap.txMessageSha256)
    ) {
      add('TX_MESSAGE_HASH_MISMATCH');
    }
  } else {
    add('TX_MESSAGE_HASH_MISMATCH');
  }

  // Public key and Ed25519 signature verification over canonical domain-separated payload
  const pubRes = resolvePublicKey(
    input.publicKeyJwkOrBytes,
    expectedKeyId,
    nowMsValid ? input.nowMs : null,
    evaluatedAtMs,
  );
  for (const r of pubRes.reasons) add(r);

  const sigBytes = decodeBase64Strict(input.signatureBase64, 128);
  if (sigBytes === null || sigBytes.length !== 64) {
    add('INVALID_SIGNATURE');
  } else if (schemaOk && snap !== null && pubRes.bytes !== null) {
    try {
      const pubKey = await crypto.subtle.importKey('raw', pubRes.bytes as Uint8Array<ArrayBuffer>, ED25519, false, ['verify']);
      const signingBytes = utf8(`${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n${canonicalize(snap)}`);
      const valid = await crypto.subtle.verify(ED25519, pubKey, sigBytes as Uint8Array<ArrayBuffer>, signingBytes);
      if (!valid) add('INVALID_SIGNATURE');
    } catch {
      add('INVALID_SIGNATURE');
    }
  }

  const ordered = DEVNET_TX_VERIFY_REASON_CODES.filter((code) => reasons.has(code));
  const ok = ordered.length === 0;
  return {
    ok,
    proceed: ok,
    reasonCodes: ordered,
    computedTxMessageSha256,
  };
}

export { verifyDevnetTxReceiptForAction as verifyDevnetTxReceipt };
