/**
 * Self-contained SPL Token / Token-2022 mint account decoder (no runtime dependencies).
 * Layout rules mirror the on-chain programs:
 *  - SPL Token: a mint is exactly 82 bytes; 165 (token account) / 355 (multisig) are NOT_MINT; other sizes INVALID_LAYOUT.
 *  - Token-2022: 82 bytes = mint without extensions; 165 / 355 = NOT_MINT; otherwise >= 166 bytes with zero padding
 *    in [82, 165), byte[165] = AccountType (1 = Mint, 2 = Account => NOT_MINT) followed by TLV entries
 *    (u16 LE type, u16 LE length, value) until the end or an Uninitialized (0) type.
 *  - Base layout: COption<Pubkey> mintAuthority (u32 tag 0|1 + 32 bytes), u64 supply, u8 decimals,
 *    u8 isInitialized (0 => UNINITIALIZED, >1 => INVALID_LAYOUT), COption<Pubkey> freezeAuthority.
 * u64/i64 values are decoded with bigint and emitted as base-10 strings; f64 fields are rendered as exact decimals.
 */
import {
  base58Encode,
  Rational,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  type MintAccountInfo,
  type MintExtension,
} from '@sentinel/contracts';
import { sanitizeText } from './text';

export const MINT_LEN = 82;
export const ACCOUNT_LEN = 165;
export const MULTISIG_LEN = 355;
export const ACCOUNT_TYPE_INDEX = 165;
export const TLV_START = 166;
export const ACCOUNT_TYPE_MINT = 1;
export const ACCOUNT_TYPE_ACCOUNT = 2;

/** Token-2022 ExtensionType discriminators (spl-token-2022 `ExtensionType`). */
export const EXTENSION_TYPE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  1: 'TransferFeeConfig',
  2: 'TransferFeeAmount',
  3: 'MintCloseAuthority',
  4: 'ConfidentialTransferMint',
  5: 'ConfidentialTransferAccount',
  6: 'DefaultAccountState',
  7: 'ImmutableOwner',
  8: 'MemoTransfer',
  9: 'NonTransferable',
  10: 'InterestBearingConfig',
  11: 'CpiGuard',
  12: 'PermanentDelegate',
  13: 'NonTransferableAccount',
  14: 'TransferHook',
  15: 'TransferHookAccount',
  16: 'ConfidentialTransferFeeConfig',
  17: 'ConfidentialTransferFeeAmount',
  18: 'MetadataPointer',
  19: 'TokenMetadata',
  20: 'GroupPointer',
  21: 'TokenGroup',
  22: 'GroupMemberPointer',
  23: 'TokenGroupMember',
  24: 'ConfidentialMintBurn',
  25: 'ScaledUiAmountConfig',
  26: 'PausableConfig',
  27: 'PausableAccount',
  28: 'PermissionedBurn',
});

/** Fixed value sizes for extensions whose details we decode (a size mismatch is a malformed TLV). */
const FIXED_SIZES: Readonly<Record<number, number>> = Object.freeze({
  1: 108, // TransferFeeConfig
  3: 32, // MintCloseAuthority
  4: 65, // ConfidentialTransferMint
  6: 1, // DefaultAccountState
  9: 0, // NonTransferable
  10: 52, // InterestBearingConfig
  12: 32, // PermanentDelegate
  14: 64, // TransferHook
  18: 64, // MetadataPointer
  20: 64, // GroupPointer
  21: 80, // TokenGroup
  22: 64, // GroupMemberPointer
  23: 72, // TokenGroupMember
  25: 56, // ScaledUiAmountConfig
  26: 33, // PausableConfig
  28: 32, // PermissionedBurn
});

const DEFAULT_ACCOUNT_STATES = ['Uninitialized', 'Initialized', 'Frozen'] as const;

class LayoutError extends Error {}

function pubkeyAt(d: Uint8Array, off: number): string {
  if (off + 32 > d.length) throw new LayoutError('pubkey out of bounds');
  return base58Encode(d.subarray(off, off + 32));
}

/** OptionalNonZeroPubkey: all-zero key means None. */
function optionalNonZeroPubkey(d: Uint8Array, off: number): string | null {
  if (off + 32 > d.length) throw new LayoutError('pubkey out of bounds');
  for (let i = off; i < off + 32; i++) if (d[i] !== 0) return base58Encode(d.subarray(off, off + 32));
  return null;
}

function u16(dv: DataView, off: number): number {
  return dv.getUint16(off, true);
}
function u32(dv: DataView, off: number): number {
  return dv.getUint32(off, true);
}
function u64(dv: DataView, off: number): string {
  return dv.getBigUint64(off, true).toString();
}
function i64(dv: DataView, off: number): string {
  return dv.getBigInt64(off, true).toString();
}
function i16(dv: DataView, off: number): number {
  return dv.getInt16(off, true);
}
function bool(d: Uint8Array, off: number): boolean {
  const b = d[off];
  if (b === 0) return false;
  if (b === 1) return true;
  throw new LayoutError('invalid bool');
}

/** Exact decimal rendering of an IEEE-754 double read from raw bytes (no float arithmetic). */
export function f64ToExactDecimal(dv: DataView, off: number): string {
  const bits = dv.getBigUint64(off, true);
  const sign = bits >> 63n;
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  if (exp === 0x7ff) return frac === 0n ? (sign ? '-Infinity' : 'Infinity') : 'NaN';
  let mant: bigint;
  let e2: number;
  if (exp === 0) {
    mant = frac;
    e2 = -1074;
  } else {
    mant = frac | (1n << 52n);
    e2 = exp - 1075;
  }
  let r = e2 >= 0 ? Rational.of(mant << BigInt(e2)) : Rational.of(mant, 1n << BigInt(-e2));
  if (sign) r = r.neg();
  const exact = r.toExactDecimal();
  if (exact === null) return 'NaN';
  const s = r.toString();
  return s.length > 64 ? r.toFixed(24, 'halfEven') : s;
}

type Detail = Record<string, string | number | boolean | null>;

function readBorshString(d: Uint8Array, dv: DataView, off: number, end: number): { s: string; next: number } {
  if (off + 4 > end) throw new LayoutError('string length out of bounds');
  const len = u32(dv, off);
  const start = off + 4;
  if (start + len > end) throw new LayoutError('string out of bounds');
  const s = new TextDecoder('utf-8', { fatal: false }).decode(d.subarray(start, start + len));
  return { s, next: start + len };
}

function decodeExtensionDetail(type: number, d: Uint8Array, dv: DataView, off: number, len: number): Detail {
  const expected = FIXED_SIZES[type];
  if (expected !== undefined && len !== expected) throw new LayoutError(`extension ${type} has length ${len}, expected ${expected}`);
  switch (type) {
    case 1:
      return {
        transferFeeConfigAuthority: optionalNonZeroPubkey(d, off),
        withdrawWithheldAuthority: optionalNonZeroPubkey(d, off + 32),
        withheldAmount: u64(dv, off + 64),
        olderTransferFeeEpoch: u64(dv, off + 72),
        olderMaximumFee: u64(dv, off + 80),
        olderTransferFeeBasisPoints: u16(dv, off + 88),
        newerTransferFeeEpoch: u64(dv, off + 90),
        newerMaximumFee: u64(dv, off + 98),
        newerTransferFeeBasisPoints: u16(dv, off + 106),
      };
    case 3:
      return { closeAuthority: optionalNonZeroPubkey(d, off) };
    case 4:
      return {
        authority: optionalNonZeroPubkey(d, off),
        autoApproveNewAccounts: bool(d, off + 32),
        auditorElgamalPubkeyPresent: optionalNonZeroPubkey(d, off + 33) !== null,
      };
    case 6: {
      const st = d[off] ?? 255;
      const name = DEFAULT_ACCOUNT_STATES[st];
      if (name === undefined) throw new LayoutError('invalid default account state');
      return { state: name };
    }
    case 9:
      return {};
    case 10:
      return {
        rateAuthority: optionalNonZeroPubkey(d, off),
        initializationTimestamp: i64(dv, off + 32),
        preUpdateAverageRateBps: i16(dv, off + 40),
        lastUpdateTimestamp: i64(dv, off + 42),
        currentRateBps: i16(dv, off + 50),
      };
    case 12:
      return { delegate: optionalNonZeroPubkey(d, off) };
    case 14:
      return { authority: optionalNonZeroPubkey(d, off), programId: optionalNonZeroPubkey(d, off + 32) };
    case 16:
      return len >= 65 ? { authority: optionalNonZeroPubkey(d, off), harvestToMintEnabled: bool(d, off + 64) } : {};
    case 18:
      return { authority: optionalNonZeroPubkey(d, off), metadataAddress: optionalNonZeroPubkey(d, off + 32) };
    case 19: {
      const end = off + len;
      if (len < 64) throw new LayoutError('token metadata too short');
      const updateAuthority = optionalNonZeroPubkey(d, off);
      const metadataMint = pubkeyAt(d, off + 32);
      const name = readBorshString(d, dv, off + 64, end);
      const symbol = readBorshString(d, dv, name.next, end);
      const uri = readBorshString(d, dv, symbol.next, end);
      if (uri.next + 4 > end) throw new LayoutError('additional metadata out of bounds');
      const pairs = u32(dv, uri.next);
      return {
        updateAuthority,
        metadataMint,
        name: sanitizeText(name.s),
        symbol: sanitizeText(symbol.s),
        uriLength: uri.s.length,
        additionalMetadataCount: pairs,
      };
    }
    case 20:
      return { authority: optionalNonZeroPubkey(d, off), groupAddress: optionalNonZeroPubkey(d, off + 32) };
    case 21:
      return { updateAuthority: optionalNonZeroPubkey(d, off), groupMint: pubkeyAt(d, off + 32), size: u64(dv, off + 64), maxSize: u64(dv, off + 72) };
    case 22:
      return { authority: optionalNonZeroPubkey(d, off), memberAddress: optionalNonZeroPubkey(d, off + 32) };
    case 23:
      return { memberMint: pubkeyAt(d, off), group: pubkeyAt(d, off + 32), memberNumber: u64(dv, off + 64) };
    case 25:
      return {
        authority: optionalNonZeroPubkey(d, off),
        multiplier: f64ToExactDecimal(dv, off + 32),
        newMultiplierEffectiveTimestamp: i64(dv, off + 40),
        newMultiplier: f64ToExactDecimal(dv, off + 48),
      };
    case 26:
      return { authority: optionalNonZeroPubkey(d, off), paused: bool(d, off + 32) };
    case 28:
      return { authority: optionalNonZeroPubkey(d, off) };
    default:
      return { valueLength: len };
  }
}

function parseTlv(d: Uint8Array, dv: DataView, start: number): MintExtension[] {
  const out: MintExtension[] = [];
  const seen = new Set<number>();
  let i = start;
  while (i < d.length) {
    if (d.length - i < 2) break; // a trailing byte may be left over after a realloc
    const type = u16(dv, i);
    if (type === 0) break; // Uninitialized terminates the TLV region
    if (d.length - i < 4) throw new LayoutError('truncated TLV length');
    const len = u16(dv, i + 2);
    const valueStart = i + 4;
    if (valueStart + len > d.length) throw new LayoutError('TLV value overruns account data');
    if (seen.has(type)) throw new LayoutError(`duplicate extension ${type}`);
    seen.add(type);
    const name = EXTENSION_TYPE_NAMES[type];
    out.push({
      type,
      name: name ?? 'Unknown',
      known: name !== undefined,
      detail: name !== undefined ? decodeExtensionDetail(type, d, dv, valueStart, len) : { valueLength: len },
    });
    i = valueStart + len;
  }
  return out;
}

function emptyInfo(state: MintAccountInfo['state'], owner: string | null, len: number | null, program: MintAccountInfo['program']): MintAccountInfo {
  return { state, program, ownerProgram: owner, dataLength: len, decimals: null, supplyRaw: null, mintAuthority: null, freezeAuthority: null, extensions: [], slot: null };
}

function decodeCOption(d: Uint8Array, dv: DataView, off: number): string | null {
  const tag = u32(dv, off);
  if (tag === 0) return null;
  if (tag === 1) return pubkeyAt(d, off + 4);
  throw new LayoutError('invalid COption tag');
}

/**
 * Decodes an account owned by `owner` with raw `data`. Returns a MintAccountInfo with `slot: null`
 * (the caller fills in the RPC context slot). Never throws.
 */
export function decodeMintAccount(owner: string, data: Uint8Array): MintAccountInfo {
  const len = data.length;
  let program: MintAccountInfo['program'];
  if (owner === SPL_TOKEN_PROGRAM_ID) program = 'SPL_TOKEN';
  else if (owner === TOKEN_2022_PROGRAM_ID) program = 'TOKEN_2022';
  else return emptyInfo('NOT_TOKEN_PROGRAM', owner, len, null);

  if (len === ACCOUNT_LEN || len === MULTISIG_LEN) return emptyInfo('NOT_MINT', owner, len, program);
  if (program === 'SPL_TOKEN' && len !== MINT_LEN) return emptyInfo('INVALID_LAYOUT', owner, len, program);
  if (program === 'TOKEN_2022' && len !== MINT_LEN && len < TLV_START) return emptyInfo('INVALID_LAYOUT', owner, len, program);

  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (program === 'TOKEN_2022' && len > MINT_LEN) {
    const accountType = data[ACCOUNT_TYPE_INDEX];
    if (accountType === ACCOUNT_TYPE_ACCOUNT) return emptyInfo('NOT_MINT', owner, len, program);
    if (accountType !== ACCOUNT_TYPE_MINT) return emptyInfo('INVALID_LAYOUT', owner, len, program);
    for (let i = MINT_LEN; i < ACCOUNT_TYPE_INDEX; i++) if (data[i] !== 0) return emptyInfo('INVALID_LAYOUT', owner, len, program);
  }

  const initialized = data[45];
  if (initialized === 0) return emptyInfo('UNINITIALIZED', owner, len, program);
  if (initialized !== 1) return emptyInfo('INVALID_LAYOUT', owner, len, program);
  try {
    const mintAuthority = decodeCOption(data, dv, 0);
    const supplyRaw = u64(dv, 36);
    const decimals = data[44] ?? 0;
    const freezeAuthority = decodeCOption(data, dv, 46);
    const extensions = program === 'TOKEN_2022' && len > MINT_LEN ? parseTlv(data, dv, TLV_START) : [];
    return { state: 'MINT', program, ownerProgram: owner, dataLength: len, decimals, supplyRaw, mintAuthority, freezeAuthority, extensions, slot: null };
  } catch (e) {
    if (e instanceof LayoutError || e instanceof RangeError) return emptyInfo('INVALID_LAYOUT', owner, len, program);
    throw e;
  }
}
