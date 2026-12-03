/**
 * Token-2022 extension validation and classification against a policy's extension rules.
 * Extension entries come from a decoder of untrusted account data: every field is re-validated here and
 * the evidence-supplied `name` / `known` flags are ignored (the catalog below is authoritative).
 */
import { isSolanaAddress, type ExtensionDisposition, type PolicyConfig, type TokenProgram } from '@sentinel/contracts';
import { ACCOUNT_ONLY_EXTENSION_TYPES, EXTENSION_NAMES, NON_EXTENSION_TYPES } from './config';

export type DetailValue = string | number | boolean | null;
export interface ValidatedExtension {
  type: number;
  detail: Readonly<Record<string, DetailValue>>;
}

export type ExtensionReasonCode = 'UNKNOWN_EXTENSION' | 'DISALLOWED_EXTENSION' | 'REVIEW_EXTENSION';

export interface ExtensionVerdict {
  type: number;
  name: string;
  known: boolean;
  disposition: ExtensionDisposition;
  code: ExtensionReasonCode | null;
  /** Deterministic server text; never echoes decoder-supplied strings. */
  message: string;
  /** False only when the extension is present but provably inert (e.g. zero fee and no fee authority, no delegate, no hook program and no hook authority). */
  active: boolean;
  /**
   * True when the targeted risk is not configured yet but a live authority can configure it at any time (TransferHook with
   * no program but a hook authority, effective immediately; TransferFeeConfig with a zero fee but a fee config authority,
   * effective two epochs later). A latent BLOCK rule is REVIEW, never ALLOW; a latent REVIEW rule is REVIEW.
   */
  latent: boolean;
}

const MAX_EXTENSIONS = 64;
const MAX_DETAIL_KEYS = 32;
const MAX_DETAIL_STRING = 256;
/** The all-zero public key; Token-2022 `OptionalNonZeroPubkey` encodes "none" with it. */
const ZERO_PUBKEY = '11111111111111111111111111111111';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function validateDetail(d: unknown): Record<string, DetailValue> | null {
  if (!isPlainObject(d)) return null;
  const keys = Object.keys(d);
  if (keys.length > MAX_DETAIL_KEYS) return null;
  const out: Record<string, DetailValue> = Object.create(null);
  for (const k of keys) {
    if (k.length === 0 || k.length > 64) return null;
    const v = d[k];
    if (v === null || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number') {
      if (!Number.isFinite(v)) return null;
      out[k] = v;
    } else if (typeof v === 'string') {
      if (v.length > MAX_DETAIL_STRING) return null;
      out[k] = v;
    } else return null;
  }
  return out;
}

/**
 * Validates the decoded extension list of an initialized mint. Returns a problem string (server text) when the
 * list cannot describe a real mint: wrong container, malformed entries, duplicates, padding or account-only types,
 * or any extension on a classic SPL Token mint.
 */
export function validateExtensions(raw: unknown, program: TokenProgram): { ok: true; list: ValidatedExtension[] } | { ok: false; problem: string } {
  if (!Array.isArray(raw)) return { ok: false, problem: 'extensions is not a list' };
  if (raw.length > MAX_EXTENSIONS) return { ok: false, problem: 'too many extensions' };
  if (program === 'SPL_TOKEN' && raw.length > 0) return { ok: false, problem: 'a classic SPL Token mint cannot carry Token-2022 extensions' };
  const seen = new Set<number>();
  const list: ValidatedExtension[] = [];
  for (const e of raw) {
    if (!isPlainObject(e)) return { ok: false, problem: 'extension entry is not an object' };
    const t = e.type;
    if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 0 || t > 65_535) return { ok: false, problem: 'extension type is not a u16' };
    if (NON_EXTENSION_TYPES.has(t)) return { ok: false, problem: 'extension type 0 (Uninitialized) is padding, not an extension' };
    if (ACCOUNT_ONLY_EXTENSION_TYPES.has(t)) return { ok: false, problem: `account-only extension type ${t} appears on a mint` };
    if (seen.has(t)) return { ok: false, problem: `duplicate extension type ${t}` };
    seen.add(t);
    const detail = validateDetail(e.detail);
    if (detail === null) return { ok: false, problem: `extension type ${t} has malformed detail` };
    list.push({ type: t, detail });
  }
  list.sort((a, b) => a.type - b.type);
  return { ok: true, list };
}

type Activation = 'ACTIVE' | 'INACTIVE' | 'LATENT' | 'UNVERIFIED' | 'ESCALATED';

function has(d: Readonly<Record<string, DetailValue>>, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(d, k);
}

/** Optional non-zero pubkey semantics: null or the zero key => none; valid address => set; else unverifiable. */
function optionalKey(d: Readonly<Record<string, DetailValue>>, k: string): 'NONE' | 'SET' | 'UNVERIFIED' {
  if (!has(d, k)) return 'UNVERIFIED';
  const v = d[k];
  if (v === null || v === ZERO_PUBKEY) return 'NONE';
  return isSolanaAddress(v) ? 'SET' : 'UNVERIFIED';
}

function basisPoints(v: DetailValue | undefined): number | null {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 10_000) return v;
  if (typeof v === 'string' && /^(0|[1-9][0-9]{0,4})$/.test(v)) {
    const n = Number(v);
    return n <= 10_000 ? n : null;
  }
  return null;
}

/** u64 decimal string as the decoder emits it (maximum fee in raw token units); anything else is not echoed. */
function rawU64(v: DetailValue | undefined): string | null {
  return typeof v === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(v) && (v.length < 20 || v <= '18446744073709551615') ? v : null;
}

/** Server text for the decoded fee terms: basis points and maximum fee (raw units) of the older and newer fee. */
function feeTerms(d: Readonly<Record<string, DetailValue>>): string {
  const one = (label: string, bpKey: string, maxKey: string) => {
    const bp = basisPoints(d[bpKey]);
    const max = rawU64(d[maxKey]);
    return `${label} ${bp === null ? 'not decoded' : `${bp} bps`}, maximum fee ${max === null ? 'not decoded' : `${max} raw units`}`;
  };
  return `${one('older fee', 'olderTransferFeeBasisPoints', 'olderMaximumFee')}; ${one('newer fee', 'newerTransferFeeBasisPoints', 'newerMaximumFee')}`;
}

/** Whether the risk an extension rule targets is actually configured on this mint. */
function activation(e: ValidatedExtension): { a: Activation; note: string } {
  const d = e.detail;
  switch (e.type) {
    case 1: {
      // TransferFeeConfig: both the older (in force until the newer epoch) and the newer fee must be decoded.
      // Any other *TransferFeeBasisPoints key must also be well-formed; a nonzero value anywhere is ACTIVE.
      // A zero fee is inert only when no transfer fee config authority is set: a live authority can schedule a fee of up
      // to 10000 bps (100%) with any maximum fee at any time (SetTransferFee, effective two epochs later), so zero fee
      // with a live authority is LATENT, never ALLOW under a REVIEW rule (final review TOKEN2022-1).
      const keys = Object.keys(d).filter((k) => /transferfeebasispoints$/i.test(k)).sort();
      let any = false;
      for (const k of keys) {
        const bp = basisPoints(d[k]);
        if (bp === null) return { a: 'UNVERIFIED', note: 'fee basis points malformed' };
        if (bp > 0) any = true;
      }
      const terms = feeTerms(d);
      const auth = optionalKey(d, 'transferFeeConfigAuthority');
      const who =
        auth === 'SET'
          ? 'the transfer fee config authority (the controller) can change the fee, up to 10000 bps (100%) with any maximum fee, effective two epochs after it is set'
          : auth === 'NONE'
            ? 'no transfer fee config authority is set, so nobody can change the fee'
            : 'the transfer fee config authority was not decoded';
      if (any) return { a: 'ACTIVE', note: `a nonzero transfer fee is configured (${terms}); ${who}` };
      if (!('olderTransferFeeBasisPoints' in d) || !('newerTransferFeeBasisPoints' in d)) return { a: 'UNVERIFIED', note: 'older and newer fee basis points were not both decoded' };
      if (auth === 'NONE') return { a: 'INACTIVE', note: `transfer fee is zero (${terms}) and ${who}` };
      if (auth === 'SET') return { a: 'LATENT', note: `transfer fee is zero (${terms}), but ${who}` };
      return { a: 'UNVERIFIED', note: `transfer fee is zero (${terms}), but ${who}` };
    }
    case 6: {
      const s = d.state;
      if (s === 'Frozen' || s === 2) return { a: 'ACTIVE', note: 'new token accounts start frozen' };
      if (s === 'Initialized' || s === 1) return { a: 'INACTIVE', note: 'new token accounts start initialized' };
      return { a: 'UNVERIFIED', note: 'default account state not decoded' };
    }
    case 12: {
      const k = optionalKey(d, 'delegate');
      if (k === 'SET') return { a: 'ACTIVE', note: 'a permanent delegate can move or burn any holder balance' };
      if (k === 'NONE') return { a: 'INACTIVE', note: 'no permanent delegate is set' };
      return { a: 'UNVERIFIED', note: 'permanent delegate not decoded' };
    }
    case 14: {
      // The hook authority can set or replace the hook program at any time (TransferHook Update instruction, effective
      // immediately), so "no program" is inert only when no authority is set either.
      const k = optionalKey(d, 'programId');
      if (k === 'SET') return { a: 'ACTIVE', note: 'every transfer invokes an external hook program' };
      if (k !== 'NONE') return { a: 'UNVERIFIED', note: 'transfer hook program not decoded' };
      const auth = optionalKey(d, 'authority');
      if (auth === 'NONE') return { a: 'INACTIVE', note: 'no transfer hook program and no hook authority are set' };
      if (auth === 'SET') return { a: 'LATENT', note: 'no transfer hook program is set, but the hook authority can install one at any time, effective immediately' };
      return { a: 'UNVERIFIED', note: 'no transfer hook program is set, but the hook authority was not decoded' };
    }
    case 26: {
      if (d.paused === true) return { a: 'ESCALATED', note: 'the mint is currently paused' };
      if (d.paused === false) return { a: 'ACTIVE', note: 'an authority can pause all transfers' };
      return { a: 'UNVERIFIED', note: 'pause state not decoded' };
    }
    default:
      return { a: 'ACTIVE', note: 'extension present' };
  }
}

function codeFor(disposition: ExtensionDisposition, known: boolean, ruled: boolean): ExtensionReasonCode | null {
  if (disposition === 'ALLOW') return null;
  if (disposition === 'BLOCK') return 'DISALLOWED_EXTENSION';
  return known && ruled ? 'REVIEW_EXTENSION' : 'UNKNOWN_EXTENSION';
}

/** Classify one validated extension under a policy. Deterministic. */
export function classifyExtension(e: ValidatedExtension, policy: PolicyConfig): ExtensionVerdict {
  const name = Object.prototype.hasOwnProperty.call(EXTENSION_NAMES, e.type) ? (EXTENSION_NAMES[e.type] as string) : null;
  const known = name !== null;
  const label = known ? `Token-2022 extension ${name} (type ${e.type})` : `Unknown Token-2022 extension type ${e.type}`;
  const rules = policy.extensionRules;
  const key = String(e.type);
  const rule = Object.prototype.hasOwnProperty.call(rules, key) ? rules[key] : undefined;
  if (!known || rule === undefined) {
    const disposition = policy.unknownExtension;
    const why = known ? 'has no rule in this policy version' : 'is not in the extension catalog';
    return { type: e.type, name: name ?? 'Unknown', known, disposition, code: codeFor(disposition, known, false), message: `${label} ${why}; policy treats it as ${disposition}.`, active: true, latent: false };
  }
  const { a, note } = activation(e);
  let disposition: ExtensionDisposition;
  let suffix: string;
  switch (a) {
    case 'INACTIVE':
      disposition = 'ALLOW';
      suffix = `${note}; rule ${rule} does not apply`;
      break;
    case 'ESCALATED':
      disposition = 'BLOCK';
      suffix = `${note}; escalated to BLOCK`;
      break;
    case 'UNVERIFIED':
      disposition = rule === 'BLOCK' ? 'REVIEW' : rule;
      suffix = rule === 'BLOCK' ? `${note}; a BLOCK rule needs verified detail, so it is REVIEW` : `${note}; rule ${rule}`;
      break;
    case 'LATENT':
      // A power someone can switch on after the agent acquires: never ALLOW under a BLOCK or REVIEW rule.
      disposition = rule === 'BLOCK' ? 'REVIEW' : rule;
      suffix = rule === 'BLOCK' ? `${note}; a latent BLOCK rule is REVIEW` : `${note}; rule ${rule}`;
      break;
    default:
      disposition = rule;
      suffix = `${note}; rule ${rule}`;
  }
  return { type: e.type, name: name as string, known, disposition, code: codeFor(disposition, true, true), message: `${label}: ${suffix}.`, active: a !== 'INACTIVE', latent: a === 'LATENT' };
}
