/**
 * Strict parsers for the two public documents the consumer trusts: the live keyset and a receipt status.
 * Written independently of the issuer's code paths on purpose (the consumer must not share the signer's bugs).
 */
import {
  HASH_RE,
  base64UrlDecode,
  base64UrlEncode,
  exactKeys,
  isPlainObject,
  parseRfc3339,
  type ReceiptStatus,
} from '@sentinel/contracts';

export interface TrustedKey {
  kid: string;
  x: Uint8Array;
  status: 'active' | 'retiring' | 'revoked';
  notBeforeMs: number;
  notAfterMs: number;
}

/** Live kids only. A replay key can never be trusted by a live consumer, even if it appears in a live keyset. */
/** Frozen kid format (docs/INTERFACES.md): `live-${yyyymmdd}-${8 base64url chars}`. */
export const LIVE_KID_RE = /^live-\d{8}-[A-Za-z0-9_-]{8}$/;

export function canonicalB64u(s: unknown, bytes: number): Uint8Array | null {
  if (typeof s !== 'string' || s.length === 0 || s.length > 200) return null;
  try {
    const b = base64UrlDecode(s);
    return b.length === bytes && base64UrlEncode(b) === s ? b : null;
  } catch {
    return null;
  }
}

/**
 * Parses a keyset and returns the trusted live keys by kid, or null when the document is not a valid live keyset
 * for `issuer` (wrong issuer, wrong environment, malformed or duplicate entries => the whole keyset is unusable).
 */
export function parseLiveKeySet(v: unknown, issuer: string): Map<string, TrustedKey> | null {
  if (!isPlainObject(v) || exactKeys(v, ['issuer', 'environment', 'keys']).length) return null;
  if (v.issuer !== issuer || v.environment !== 'live' || !Array.isArray(v.keys) || v.keys.length > 32) return null;
  const out = new Map<string, TrustedKey>();
  const seen = new Set<string>();
  for (const k of v.keys as unknown[]) {
    if (!isPlainObject(k) || exactKeys(k, ['kid', 'kty', 'crv', 'alg', 'x', 'use', 'status', 'notBefore', 'notAfter']).length) return null;
    if (typeof k.kid !== 'string' || k.kid.length < 1 || k.kid.length > 128 || seen.has(k.kid)) return null;
    seen.add(k.kid);
    if (k.kty !== 'OKP' || k.crv !== 'Ed25519' || k.alg !== 'Ed25519' || k.use !== 'sig') return null;
    if (k.status !== 'active' && k.status !== 'retiring' && k.status !== 'revoked') return null;
    const x = canonicalB64u(k.x, 32);
    const nb = parseRfc3339(k.notBefore);
    const na = parseRfc3339(k.notAfter);
    if (!x || nb === null || na === null || na <= nb) return null;
    // A live keyset holds only live kids. Anything else (e.g. a leaked replay key) is a misconfiguration: fail closed.
    if (!LIVE_KID_RE.test(k.kid)) return null;
    out.set(k.kid, { kid: k.kid, x, status: k.status, notBeforeMs: nb, notAfterMs: na });
  }
  return out;
}

const STATUS_FIELDS = ['receiptId', 'environment', 'state', 'decision', 'revision', 'currentRevision', 'issuedAt', 'expiresAt', 'checkedAt', 'policyHash', 'policyCurrent', 'revokedReason'] as const;

/** Strict ReceiptStatus parse; null when anything is off. */
export function parseStatus(v: unknown): ReceiptStatus | null {
  // payloadHash: optional for compatibility with older issuers; when present it must be a SHA-256 hex digest.
  if (!isPlainObject(v) || exactKeys(v, STATUS_FIELDS, ['payloadHash']).length) return null;
  if (v.payloadHash !== undefined && (typeof v.payloadHash !== 'string' || !HASH_RE.test(v.payloadHash))) return null;
  if (typeof v.receiptId !== 'string' || v.receiptId.length < 16 || v.receiptId.length > 128) return null;
  if (v.environment !== 'live' && v.environment !== 'replay') return null;
  if (v.state !== 'CURRENT' && v.state !== 'SUPERSEDED' && v.state !== 'REVOKED' && v.state !== 'EXPIRED') return null;
  if (v.decision !== 'ALLOW' && v.decision !== 'REVIEW' && v.decision !== 'BLOCK') return null;
  for (const n of [v.revision, v.currentRevision]) if (!Number.isSafeInteger(n) || (n as number) < 1) return null;
  for (const t of [v.issuedAt, v.expiresAt, v.checkedAt]) if (parseRfc3339(t) === null) return null;
  if (typeof v.policyHash !== 'string' || !HASH_RE.test(v.policyHash)) return null;
  if (typeof v.policyCurrent !== 'boolean') return null;
  if (v.revokedReason !== null && (typeof v.revokedReason !== 'string' || v.revokedReason.length > 256)) return null;
  return v as unknown as ReceiptStatus;
}
