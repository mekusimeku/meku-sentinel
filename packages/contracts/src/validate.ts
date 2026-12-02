import { isSolanaAddress } from './base58';
import { normalizeDecimalString, parseDecimal } from './decimal';
import { parseRfc3339 } from './time';
import { POLICY_ID, type Intent, type NormalizedIntent, type SignedReceipt, type ReceiptPayload } from './types';

export type Result<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export const USD_NOTIONAL_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/;
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
export const HASH_RE = /^[0-9a-f]{64}$/;
export const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/;
export const OPAQUE_ID_RE = /^[a-z]{2,4}_[A-Za-z0-9_-]{16,64}$/;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

export function exactKeys(o: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): string[] {
  const errs: string[] = [];
  const allowed = new Set([...required, ...optional]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) errs.push(`unknown field: ${k.slice(0, 40)}`);
  for (const k of required) if (!(k in o)) errs.push(`missing field: ${k}`);
  return errs;
}

/** Strict intent validation per contracts/intent.schema.json plus runtime rules. */
export function validateIntent(input: unknown): Result<Intent> {
  if (!isPlainObject(input)) return { ok: false, errors: ['intent must be a JSON object'] };
  const errors = exactKeys(input, ['chain', 'mint', 'side', 'usdNotional', 'policyId', 'requestId']);
  const { chain, mint, side, usdNotional, policyId, requestId } = input;
  if ('chain' in input && chain !== 'solana') errors.push('chain must be "solana"');
  if ('mint' in input && !isSolanaAddress(mint)) errors.push('mint must be a canonical base58 32-byte Solana address');
  if ('side' in input && side !== 'ACQUIRE') errors.push('side must be "ACQUIRE" (hypothetical)');
  if ('usdNotional' in input) {
    if (typeof usdNotional !== 'string' || !USD_NOTIONAL_RE.test(usdNotional)) errors.push('usdNotional must be a decimal string with <=12 integer and <=6 fractional digits');
    else if (!parseDecimal(usdNotional).isPositive()) errors.push('usdNotional must be strictly positive');
  }
  if ('policyId' in input && policyId !== POLICY_ID) errors.push(`policyId must be "${POLICY_ID}"`);
  if ('requestId' in input && (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId))) errors.push('requestId must match ^[A-Za-z0-9_-]{8,80}$');
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: input as unknown as Intent };
}

export function normalizeIntent(i: Intent | NormalizedIntent): NormalizedIntent {
  return { chain: 'solana', mint: i.mint, side: 'ACQUIRE', usdNotional: normalizeDecimalString(i.usdNotional), policyId: i.policyId };
}

/** Structural validation of a signed receipt (no signature check). */
export function validateSignedReceiptShape(input: unknown): Result<SignedReceipt> {
  if (!isPlainObject(input)) return { ok: false, errors: ['receipt must be an object'] };
  const errors = exactKeys(input, ['payload', 'signature']);
  if (typeof input.signature !== 'string' || !SIGNATURE_RE.test(input.signature)) errors.push('signature must be 86-char base64url');
  const p = input.payload;
  if (!isPlainObject(p)) return { ok: false, errors: [...errors, 'payload must be an object'] };
  errors.push(...exactKeys(p, ['version', 'receiptId', 'issuer', 'audience', 'environment', 'intentHash', 'policyHash', 'evidenceDigest', 'revision', 'decision', 'issuedAt', 'expiresAt', 'kid', 'alg']));
  if (p.version !== 1) errors.push('version must be 1');
  if (typeof p.receiptId !== 'string' || p.receiptId.length < 16 || p.receiptId.length > 128) errors.push('receiptId length');
  if (typeof p.issuer !== 'string' || p.issuer.length > 256 || !/^https:\/\/[^\s]+$/.test(p.issuer)) errors.push('issuer must be an https URI');
  if (typeof p.audience !== 'string' || p.audience.length < 1 || p.audience.length > 128) errors.push('audience length');
  if (p.environment !== 'live' && p.environment !== 'replay') errors.push('environment must be live|replay');
  for (const k of ['intentHash', 'policyHash', 'evidenceDigest'] as const) if (typeof p[k] !== 'string' || !HASH_RE.test(p[k] as string)) errors.push(`${k} must be 64 lowercase hex`);
  if (!Number.isSafeInteger(p.revision) || (p.revision as number) < 1) errors.push('revision must be a positive safe integer');
  if (p.decision !== 'ALLOW' && p.decision !== 'REVIEW' && p.decision !== 'BLOCK') errors.push('decision invalid');
  if (parseRfc3339(p.issuedAt) === null) errors.push('issuedAt must be RFC3339');
  if (parseRfc3339(p.expiresAt) === null) errors.push('expiresAt must be RFC3339');
  if (typeof p.kid !== 'string' || p.kid.length < 1 || p.kid.length > 128) errors.push('kid length');
  if (p.alg !== 'Ed25519') errors.push('alg must be Ed25519');
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: input as unknown as SignedReceipt };
}

export type { ReceiptPayload };
