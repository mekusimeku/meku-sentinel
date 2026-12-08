/**
 * Additive Solana devnet serialized transaction assessment contracts,
 * canonical 95/5 integer split helper, strict validators, and zero-dependency
 * Solana Legacy / Versioned v0 Message wire decoder.
 *
 * Pure: no network, no wall clock, no floats, no Node-only imports.
 */
import { base58Encode, isSolanaAddress } from './base58';
import { U64_MAX, parseRawAmount } from './decimal';
import { HASH_RE, exactKeys, isPlainObject, type Result } from './validate';

// ---------------------------------------------------------------------------------------------------------------
// Constants

export const SOLANA_DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' as const;
export const SENTINEL_DEVNET_TX_SCHEMA_VERSION = 'sentinel.devnet_tx_assessment.v1' as const;
export const SOLANA_SYSTEM_PROGRAM_ID = '11111111111111111111111111111111' as const;
export const SOLANA_MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' as const;
export const SOLANA_MEMO_V1_PROGRAM_ID = 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo' as const;
export const SOLANA_COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111' as const;
export const PHANTOM_LIGHTHOUSE_PROGRAM_ID = 'L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95' as const;
export const SOLANA_SYSVAR_CLOCK_ID = 'SysvarC1ock11111111111111111111111111111111' as const;
export const SOLANA_SYSVAR_RENT_ID = 'SysvarRent111111111111111111111111111111111' as const;

export const DEVNET_TX_DEFAULT_ALLOWED_PROGRAMS = Object.freeze([
  SOLANA_SYSTEM_PROGRAM_ID,
  SOLANA_MEMO_PROGRAM_ID,
] as const);

export const DEVNET_TX_PERMITTED_PROGRAMS = Object.freeze([
  SOLANA_SYSTEM_PROGRAM_ID,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_MEMO_V1_PROGRAM_ID,
  SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
  PHANTOM_LIGHTHOUSE_PROGRAM_ID,
] as const);

export const DEVNET_TX_MAX_MESSAGE_BYTES = 1232 as const;
export const DEVNET_TX_MAX_MEMO_BYTES = 566 as const;
export const DEVNET_TX_MAX_TTL_MS = 300_000 as const;
export const DEVNET_TX_MAX_COMPUTE_UNIT_LIMIT = 1_400_000 as const;
export const DEVNET_TX_DEFAULT_CU_PER_INSTRUCTION = 200_000n;
export const DEVNET_TX_MAX_PRIORITY_FEE_LAMPORTS = 1_000_000n; // Hard 0.001 SOL ceiling against priority-fee drain
export const DEVNET_TX_FEE_BPS = 500n;
export const DEVNET_TX_BPS_DENOMINATOR = 10_000n;

const DEVNET_TX_MAX_EXPECTED_TRANSFERS = 16;
const DEVNET_TX_MAX_BASE64_CHARS = 8192;
const SYSTEM_TRANSFER_OPCODE = 2;
const SYSTEM_TRANSFER_DATA_LEN = 12;
const COMPUTE_BUDGET_MIN_HEAP_BYTES = 32 * 1024;
const COMPUTE_BUDGET_MAX_HEAP_BYTES = 256 * 1024;
const COMPUTE_BUDGET_MAX_LOADED_DATA_BYTES = 64 * 1024 * 1024;
const LIGHTHOUSE_MIN_ASSERT_DISCRIMINATOR = 2;
const LIGHTHOUSE_MAX_ASSERT_DISCRIMINATOR = 15; // Excludes MemoryWrite(0), MemoryClose(1), MerkleTree(16), Bubblegum(17)
const LIGHTHOUSE_MAX_ASSERT_DATA_BYTES = 256;
const LIGHTHOUSE_MAX_LOG_LEVEL = 7;

export const DEVNET_TX_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

// ---------------------------------------------------------------------------------------------------------------
// Domain types

export type DevnetTxFeePolicyMode = 'STANDARD_95_5' | 'DESIGNATED_ZERO_FEE_PILOT';

export const DEVNET_TX_REASON_CODES = [
  'KILL_SWITCH_ACTIVE',
  'NON_DEVNET_CLUSTER_FORBIDDEN',
  'ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED',
  'STALE_STOP_EPOCH',
  'TX_MESSAGE_HASH_MISMATCH',
  'MALFORMED_OR_UNSUPPORTED_TX_MESSAGE',
  'PROGRAM_NOT_ALLOWLISTED',
  'FEE_PAYER_MISMATCH',
  'TRANSFER_INTENT_MISMATCH',
  'SPLIT_POLICY_VIOLATION',
  'MEMO_MISMATCH',
  'DEVNET_SIMULATION_FAILED',
  'INVALID_ASSESSMENT_REQUEST',
] as const;

export type DevnetTxReasonCode = (typeof DEVNET_TX_REASON_CODES)[number];

export interface DevnetTxExpectedTransfer {
  recipient: string;
  lamports: string;
}

export interface DevnetTxAssessmentRequest {
  schemaVersion: typeof SENTINEL_DEVNET_TX_SCHEMA_VERSION;
  cluster: 'devnet';
  correlationId: string;
  taskId: string;
  serializedMessageBase64: string;
  txMessageSha256: string;
  feePayer: string;
  expectedTransfers: DevnetTxExpectedTransfer[];
  grossLamports: string;
  humanLamports: string;
  mekuFeeLamports: string;
  feePolicyMode: DevnetTxFeePolicyMode;
  pilotDesignationId?: string;
  expectedMemo?: string;
  allowedPrograms?: string[];
  stopEpoch: number;
  expiresAtMs: number;
}

export interface DevnetTxAssessmentDecision {
  schemaVersion: typeof SENTINEL_DEVNET_TX_SCHEMA_VERSION;
  assessmentId?: string;
  cluster: 'devnet';
  genesisHash: typeof SOLANA_DEVNET_GENESIS_HASH;
  decision: 'ALLOW' | 'DENY';
  reasonCodes: DevnetTxReasonCode[];
  policyRevision: string;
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
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical 95/5 human-favoring integer split

export interface DevnetSplitInput {
  grossLamports: bigint | string;
  feePolicyMode: DevnetTxFeePolicyMode;
  pilotDesignationId?: string;
}

export interface DevnetCanonicalSplit {
  feePolicyMode: DevnetTxFeePolicyMode;
  grossLamports: bigint;
  humanLamports: bigint;
  mekuFeeLamports: bigint;
  pilotDesignationId?: string;
}

export function parseLamportsU64(v: unknown, opts: { allowZero?: boolean } = {}): bigint | null {
  let n: bigint;
  if (typeof v === 'bigint') {
    n = v;
  } else if (typeof v === 'string') {
    try {
      n = parseRawAmount(v, 20);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (n < 0n || n > U64_MAX) return null;
  if (!opts.allowZero && n === 0n) return null;
  return n;
}

/**
 * Computes the canonical integer payout split using exact BigInt arithmetic.
 * - STANDARD_95_5: mekuFeeLamports = floor(gross * 500 / 10_000), humanLamports = gross - mekuFeeLamports (human-favoring).
 * - DESIGNATED_ZERO_FEE_PILOT: mekuFeeLamports = 0n, humanLamports = gross (requires non-empty pilotDesignationId).
 */
export function computeDevnetCanonicalSplit(input: DevnetSplitInput): DevnetCanonicalSplit {
  if (!isPlainObject(input)) {
    throw new TypeError('split input must be an object');
  }
  const gross = parseLamportsU64(input.grossLamports, { allowZero: false });
  if (gross === null) {
    throw new RangeError('grossLamports must be a positive u64 integer');
  }
  if (input.feePolicyMode === 'STANDARD_95_5') {
    if (input.pilotDesignationId !== undefined) {
      throw new RangeError('pilotDesignationId is only permitted under DESIGNATED_ZERO_FEE_PILOT');
    }
    const mekuFeeLamports = (gross * DEVNET_TX_FEE_BPS) / DEVNET_TX_BPS_DENOMINATOR;
    const humanLamports = gross - mekuFeeLamports;
    return {
      feePolicyMode: 'STANDARD_95_5',
      grossLamports: gross,
      humanLamports,
      mekuFeeLamports,
    };
  }
  if (input.feePolicyMode === 'DESIGNATED_ZERO_FEE_PILOT') {
    if (typeof input.pilotDesignationId !== 'string' || !DEVNET_TX_ID_RE.test(input.pilotDesignationId)) {
      throw new RangeError('DESIGNATED_ZERO_FEE_PILOT requires a valid non-empty pilotDesignationId');
    }
    return {
      feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
      grossLamports: gross,
      humanLamports: gross,
      mekuFeeLamports: 0n,
      pilotDesignationId: input.pilotDesignationId,
    };
  }
  throw new RangeError('feePolicyMode must be STANDARD_95_5 or DESIGNATED_ZERO_FEE_PILOT');
}

// ---------------------------------------------------------------------------------------------------------------
// Strict standard Base64 and pure synchronous FIPS 180-4 SHA-256

const BASE64_STD_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

/** Strict canonical standard Base64 decoder (no whitespace, no non-canonical trailing pad bits). */
export function decodeBase64Strict(input: unknown, maxChars = DEVNET_TX_MAX_BASE64_CHARS): Uint8Array | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > maxChars) return null;
  if (input.length % 4 !== 0 || !BASE64_STD_RE.test(input)) return null;
  let bin: string;
  try {
    bin = atob(input);
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  if (encodeBase64(out) !== input) return null;
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure zero-dependency synchronous FIPS 180-4 SHA-256 hex digest (lowercase 64 chars). */
export function sha256HexSync(data: Uint8Array): string {
  const len = data.length;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(paddedLen - 8, BigInt(len) * 8n, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return (
    h0.toString(16).padStart(8, '0') +
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    h3.toString(16).padStart(8, '0') +
    h4.toString(16).padStart(8, '0') +
    h5.toString(16).padStart(8, '0') +
    h6.toString(16).padStart(8, '0') +
    h7.toString(16).padStart(8, '0')
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Pure zero-dependency Solana Legacy & Versioned v0 Message wire decoder

export type SolanaMessageParseErrorCode =
  | 'INVALID_INPUT'
  | 'MESSAGE_TOO_LARGE'
  | 'TRUNCATED_MESSAGE'
  | 'UNSUPPORTED_MESSAGE_VERSION'
  | 'INVALID_HEADER'
  | 'NON_CANONICAL_COMPACT_U16'
  | 'DUPLICATE_ACCOUNT_KEY'
  | 'INVALID_ACCOUNT_INDEX'
  | 'INVALID_PROGRAM_PRIVILEGE'
  | 'ADDRESS_TABLE_LOOKUPS_FORBIDDEN'
  | 'TRAILING_BYTES'
  | 'UNSUPPORTED_SYSTEM_INSTRUCTION'
  | 'INVALID_SYSTEM_TRANSFER_DATA'
  | 'INVALID_SYSTEM_TRANSFER_ACCOUNTS'
  | 'INVALID_SYSTEM_TRANSFER_PRIVILEGES'
  | 'INVALID_SYSTEM_TRANSFER_SELF'
  | 'INVALID_MEMO'
  | 'INVALID_MEMO_UTF8'
  | 'INVALID_COMPUTE_BUDGET_INSTRUCTION'
  | 'COMPUTE_BUDGET_FEE_CAP_EXCEEDED'
  | 'UNSUPPORTED_LIGHTHOUSE_INSTRUCTION';

export interface SolanaMessageHeader {
  numRequiredSignatures: number;
  numReadonlySignedAccounts: number;
  numReadonlyUnsignedAccounts: number;
}

export interface DecodedCompiledInstruction {
  instructionIndex: number;
  programIdIndex: number;
  programId: string;
  accountIndices: number[];
  accounts: string[];
  data: Uint8Array;
}

export interface DecodedSystemTransfer {
  instructionIndex: number;
  from: string;
  to: string;
  lamports: bigint;
}

export interface DecodedMemoInstruction {
  instructionIndex: number;
  programId: string;
  text: string;
}

export interface DecodedComputeBudgetInstruction {
  instructionIndex: number;
  opcode: 1 | 2 | 3 | 4;
  kind: 'RequestHeapFrame' | 'SetComputeUnitLimit' | 'SetComputeUnitPrice' | 'SetLoadedAccountsDataSizeLimit';
  value: bigint;
}

export interface DecodedLighthouseAssertion {
  instructionIndex: number;
  discriminator: number;
  logLevel: number;
  accounts: string[];
  dataLength: number;
}

export interface ParsedSolanaTransactionMessage {
  version: 'legacy' | 0;
  header: SolanaMessageHeader;
  accountKeys: string[];
  writableAccounts: string[];
  feePayer: string;
  recentBlockhash: string;
  instructions: DecodedCompiledInstruction[];
  transfers: DecodedSystemTransfer[];
  memos: DecodedMemoInstruction[];
  computeBudgetInstructions: DecodedComputeBudgetInstruction[];
  lighthouseAssertions: DecodedLighthouseAssertion[];
  estimatedPriorityFeeLamports: bigint;
  addressTableLookupsCount: 0;
  byteLength: number;
}

export type ParseSolanaTransactionMessageResult =
  | { ok: true; value: ParsedSolanaTransactionMessage }
  | { ok: false; code: SolanaMessageParseErrorCode; message: string };

type CompactU16Result =
  | { ok: true; value: number; nextOffset: number }
  | { ok: false; code: 'TRUNCATED_MESSAGE' | 'NON_CANONICAL_COMPACT_U16'; message: string };

/** Strict canonical minimal Solana short_vec / compact-u16 decoder. */
function readCompactU16(bytes: Uint8Array, offset: number): CompactU16Result {
  if (offset >= bytes.length) {
    return { ok: false, code: 'TRUNCATED_MESSAGE', message: 'unexpected end of message reading compact-u16' };
  }
  const b0 = bytes[offset]!;
  if ((b0 & 0x80) === 0) {
    return { ok: true, value: b0, nextOffset: offset + 1 };
  }
  if (offset + 1 >= bytes.length) {
    return { ok: false, code: 'TRUNCATED_MESSAGE', message: 'unexpected end of message reading 2-byte compact-u16' };
  }
  const b1 = bytes[offset + 1]!;
  if ((b1 & 0x80) === 0) {
    if (b1 === 0) {
      return { ok: false, code: 'NON_CANONICAL_COMPACT_U16', message: 'non-canonical 2-byte compact-u16 encoding' };
    }
    return { ok: true, value: (b0 & 0x7f) | (b1 << 7), nextOffset: offset + 2 };
  }
  if (offset + 2 >= bytes.length) {
    return { ok: false, code: 'TRUNCATED_MESSAGE', message: 'unexpected end of message reading 3-byte compact-u16' };
  }
  const b2 = bytes[offset + 2]!;
  if ((b2 & 0x80) !== 0 || b2 === 0 || b2 > 3) {
    return { ok: false, code: 'NON_CANONICAL_COMPACT_U16', message: 'non-canonical or overflowing 3-byte compact-u16 encoding' };
  }
  return {
    ok: true,
    value: (b0 & 0x7f) | ((b1 & 0x7f) << 7) | (b2 << 14),
    nextOffset: offset + 3,
  };
}

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();

/**
 * Deterministically decodes a serialized Solana Legacy or Versioned v0 Message.
 * Fail-closed: rejects oversized (>1232 bytes), truncated, non-canonical compact-u16,
 * trailing garbage bytes, unsupported versions, non-empty v0 address table lookups (ALTs),
 * duplicate static accounts, non-Transfer SystemProgram instructions, and invalid UTF-8 memos.
 */
export function parseSolanaTransactionMessage(messageBytes: Uint8Array): ParseSolanaTransactionMessageResult {
  if (!(messageBytes instanceof Uint8Array)) {
    return { ok: false, code: 'INVALID_INPUT', message: 'messageBytes must be a Uint8Array' };
  }
  const len = messageBytes.length;
  if (len === 0) {
    return { ok: false, code: 'TRUNCATED_MESSAGE', message: 'messageBytes is empty' };
  }
  if (len > DEVNET_TX_MAX_MESSAGE_BYTES) {
    return { ok: false, code: 'MESSAGE_TOO_LARGE', message: `message length ${len} exceeds max ${DEVNET_TX_MAX_MESSAGE_BYTES} bytes` };
  }

  let offset = 0;
  let version: 'legacy' | 0;
  const firstByte = messageBytes[0]!;
  if ((firstByte & 0x80) === 0) {
    version = 'legacy';
  } else if (firstByte === 0x80) {
    version = 0;
    offset = 1;
  } else {
    return { ok: false, code: 'UNSUPPORTED_MESSAGE_VERSION', message: `unsupported message version prefix 0x${firstByte.toString(16)}` };
  }

  // MessageHeader (3 bytes)
  if (offset + 3 > len) {
    return { ok: false, code: 'TRUNCATED_MESSAGE', message: 'message truncated in header' };
  }
  const numRequiredSignatures = messageBytes[offset]!;
  const numReadonlySignedAccounts = messageBytes[offset + 1]!;
  const numReadonlyUnsignedAccounts = messageBytes[offset + 2]!;
  offset += 3;

  if (numRequiredSignatures < 1) {
    return { ok: false, code: 'INVALID_HEADER', message: 'numRequiredSignatures must be at least 1' };
  }
  if (numReadonlySignedAccounts >= numRequiredSignatures) {
    return { ok: false, code: 'INVALID_HEADER', message: 'fee payer must be a writable signer' };
  }

  // Static account keys
  const numKeysRes = readCompactU16(messageBytes, offset);
  if (!numKeysRes.ok) return numKeysRes;
  const numKeys = numKeysRes.value;
  offset = numKeysRes.nextOffset;

  if (numKeys < 1 || numKeys > 256) {
    return { ok: false, code: 'INVALID_HEADER', message: `invalid static account key count ${numKeys}` };
  }
  if (numRequiredSignatures + numReadonlyUnsignedAccounts > numKeys) {
    return { ok: false, code: 'INVALID_HEADER', message: 'header account counts exceed static account key count' };
  }
  if (offset + numKeys * 32 > len) {
    return { ok: false, code: 'TRUNCATED_MESSAGE', message: 'message truncated while reading static account keys' };
  }

  const accountKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < numKeys; i++) {
    const pubkey = base58Encode(messageBytes.subarray(offset, offset + 32));
    offset += 32;
    if (seenKeys.has(pubkey)) {
      return { ok: false, code: 'DUPLICATE_ACCOUNT_KEY', message: `duplicate static account key at index ${i}` };
    }
    seenKeys.add(pubkey);
    accountKeys.push(pubkey);
  }

  // Recent blockhash (32 bytes)
  if (offset + 32 > len) {
    return { ok: false, code: 'TRUNCATED_MESSAGE', message: 'message truncated while reading recentBlockhash' };
  }
  const recentBlockhash = base58Encode(messageBytes.subarray(offset, offset + 32));
  offset += 32;

  // Compiled instructions
  const numIxRes = readCompactU16(messageBytes, offset);
  if (!numIxRes.ok) return numIxRes;
  const numInstructions = numIxRes.value;
  offset = numIxRes.nextOffset;

  const instructions: DecodedCompiledInstruction[] = [];
  const transfers: DecodedSystemTransfer[] = [];
  const memos: DecodedMemoInstruction[] = [];
  const computeBudgetInstructions: DecodedComputeBudgetInstruction[] = [];
  const lighthouseAssertions: DecodedLighthouseAssertion[] = [];
  const seenComputeBudgetOpcodes = new Set<number>();
  let explicitComputeUnitLimit: bigint | null = null;
  let computeUnitPriceMicroLamports = 0n;

  // Exact Solana message header account privilege partitions
  const numWritableSigned = numRequiredSignatures - numReadonlySignedAccounts;
  const numUnsignedWritableEnd = accountKeys.length - numReadonlyUnsignedAccounts;
  const isSigner = (idx: number): boolean => idx < numRequiredSignatures;
  const isWritable = (idx: number): boolean =>
    idx < numWritableSigned || (idx >= numRequiredSignatures && idx < numUnsignedWritableEnd);

  const writableAccounts: string[] = [];
  for (let idx = 0; idx < accountKeys.length; idx++) {
    if (isWritable(idx)) {
      writableAccounts.push(accountKeys[idx]!);
    }
  }

  for (let i = 0; i < numInstructions; i++) {
    if (offset >= len) {
      return { ok: false, code: 'TRUNCATED_MESSAGE', message: `instruction ${i} truncated at programIdIndex` };
    }
    const programIdIndex = messageBytes[offset]!;
    offset += 1;
    if (programIdIndex >= accountKeys.length) {
      return { ok: false, code: 'INVALID_ACCOUNT_INDEX', message: `instruction ${i} programIdIndex ${programIdIndex} out of bounds` };
    }
    if (programIdIndex < numRequiredSignatures) {
      return { ok: false, code: 'INVALID_PROGRAM_PRIVILEGE', message: `instruction ${i} programIdIndex ${programIdIndex} cannot be a required signer` };
    }

    const acctLenRes = readCompactU16(messageBytes, offset);
    if (!acctLenRes.ok) return acctLenRes;
    const acctLen = acctLenRes.value;
    offset = acctLenRes.nextOffset;
    if (offset + acctLen > len) {
      return { ok: false, code: 'TRUNCATED_MESSAGE', message: `instruction ${i} truncated in accountIndices` };
    }

    const accountIndices: number[] = [];
    const accounts: string[] = [];
    for (let j = 0; j < acctLen; j++) {
      const idx = messageBytes[offset]!;
      offset += 1;
      if (idx >= accountKeys.length) {
        return { ok: false, code: 'INVALID_ACCOUNT_INDEX', message: `instruction ${i} account index ${idx} out of bounds` };
      }
      accountIndices.push(idx);
      accounts.push(accountKeys[idx]!);
    }

    const dataLenRes = readCompactU16(messageBytes, offset);
    if (!dataLenRes.ok) return dataLenRes;
    const dataLen = dataLenRes.value;
    offset = dataLenRes.nextOffset;
    if (offset + dataLen > len) {
      return { ok: false, code: 'TRUNCATED_MESSAGE', message: `instruction ${i} truncated in data` };
    }

    const data = messageBytes.slice(offset, offset + dataLen);
    offset += dataLen;

    const programId = accountKeys[programIdIndex]!;
    instructions.push({
      instructionIndex: i,
      programIdIndex,
      programId,
      accountIndices,
      accounts,
      data,
    });

    if (programId === SOLANA_SYSTEM_PROGRAM_ID) {
      if (isWritable(programIdIndex)) {
        return {
          ok: false,
          code: 'INVALID_PROGRAM_PRIVILEGE',
          message: `instruction ${i} SystemProgram account cannot be writable`,
        };
      }
      if (data.length < 4) {
        return { ok: false, code: 'UNSUPPORTED_SYSTEM_INSTRUCTION', message: `instruction ${i} SystemProgram data shorter than 4-byte opcode` };
      }
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const opcode = dv.getUint32(0, true);
      if (opcode !== SYSTEM_TRANSFER_OPCODE) {
        return { ok: false, code: 'UNSUPPORTED_SYSTEM_INSTRUCTION', message: `instruction ${i} SystemProgram opcode ${opcode} is not Transfer (2)` };
      }
      if (data.length !== SYSTEM_TRANSFER_DATA_LEN) {
        return { ok: false, code: 'INVALID_SYSTEM_TRANSFER_DATA', message: `instruction ${i} SystemProgram Transfer data length ${data.length} must be exactly 12 bytes` };
      }
      if (accountIndices.length !== 2) {
        return { ok: false, code: 'INVALID_SYSTEM_TRANSFER_ACCOUNTS', message: `instruction ${i} SystemProgram Transfer must specify exactly 2 accounts` };
      }
      const fromIndex = accountIndices[0]!;
      const toIndex = accountIndices[1]!;
      if (fromIndex === toIndex) {
        return { ok: false, code: 'INVALID_SYSTEM_TRANSFER_SELF', message: `instruction ${i} SystemProgram Transfer cannot transfer to self` };
      }
      if (!isSigner(fromIndex) || !isWritable(fromIndex)) {
        return { ok: false, code: 'INVALID_SYSTEM_TRANSFER_PRIVILEGES', message: `instruction ${i} SystemProgram Transfer source index ${fromIndex} must be a writable signer` };
      }
      if (!isWritable(toIndex)) {
        return { ok: false, code: 'INVALID_SYSTEM_TRANSFER_PRIVILEGES', message: `instruction ${i} SystemProgram Transfer destination index ${toIndex} must be writable` };
      }
      const lamports = dv.getBigUint64(4, true);
      transfers.push({
        instructionIndex: i,
        from: accounts[0]!,
        to: accounts[1]!,
        lamports,
      });
    } else if (programId === SOLANA_MEMO_PROGRAM_ID || programId === SOLANA_MEMO_V1_PROGRAM_ID) {
      if (isWritable(programIdIndex)) {
        return {
          ok: false,
          code: 'INVALID_PROGRAM_PRIVILEGE',
          message: `instruction ${i} Memo program account cannot be writable`,
        };
      }
      if (data.length === 0 || data.length > DEVNET_TX_MAX_MEMO_BYTES) {
        return { ok: false, code: 'INVALID_MEMO', message: `instruction ${i} Memo byte length ${data.length} must be in 1..${DEVNET_TX_MAX_MEMO_BYTES} bytes` };
      }
      for (let k = 0; k < data.length; k++) {
        if (data[k] === 0) {
          return { ok: false, code: 'INVALID_MEMO', message: `instruction ${i} Memo data contains NUL byte` };
        }
      }
      let text: string;
      try {
        text = strictUtf8Decoder.decode(data);
      } catch {
        return { ok: false, code: 'INVALID_MEMO_UTF8', message: `instruction ${i} Memo data is not valid UTF-8` };
      }
      memos.push({ instructionIndex: i, programId, text });
    } else if (programId === SOLANA_COMPUTE_BUDGET_PROGRAM_ID) {
      if (isWritable(programIdIndex)) {
        return {
          ok: false,
          code: 'INVALID_PROGRAM_PRIVILEGE',
          message: `instruction ${i} ComputeBudget program account cannot be writable`,
        };
      }
      if (accountIndices.length !== 0) {
        return {
          ok: false,
          code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
          message: `instruction ${i} ComputeBudget instruction must specify 0 accounts`,
        };
      }
      if (data.length < 1) {
        return {
          ok: false,
          code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
          message: `instruction ${i} ComputeBudget data is empty`,
        };
      }
      const cbOpcode = data[0]!;
      if (seenComputeBudgetOpcodes.has(cbOpcode)) {
        return {
          ok: false,
          code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
          message: `instruction ${i} duplicate ComputeBudget opcode ${cbOpcode}`,
        };
      }
      seenComputeBudgetOpcodes.add(cbOpcode);
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      if (cbOpcode === 1) {
        if (data.length !== 5) {
          return {
            ok: false,
            code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
            message: `instruction ${i} RequestHeapFrame must be 5 bytes`,
          };
        }
        const heapBytes = dv.getUint32(1, true);
        if (
          heapBytes < COMPUTE_BUDGET_MIN_HEAP_BYTES ||
          heapBytes > COMPUTE_BUDGET_MAX_HEAP_BYTES ||
          heapBytes % 1024 !== 0
        ) {
          return {
            ok: false,
            code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
            message: `instruction ${i} RequestHeapFrame ${heapBytes} outside 32KiB..256KiB 1KiB-aligned bounds`,
          };
        }
        computeBudgetInstructions.push({
          instructionIndex: i,
          opcode: 1,
          kind: 'RequestHeapFrame',
          value: BigInt(heapBytes),
        });
      } else if (cbOpcode === 2) {
        if (data.length !== 5) {
          return {
            ok: false,
            code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
            message: `instruction ${i} SetComputeUnitLimit must be 5 bytes`,
          };
        }
        const units = dv.getUint32(1, true);
        if (units < 1 || units > DEVNET_TX_MAX_COMPUTE_UNIT_LIMIT) {
          return {
            ok: false,
            code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
            message: `instruction ${i} SetComputeUnitLimit ${units} outside 1..${DEVNET_TX_MAX_COMPUTE_UNIT_LIMIT}`,
          };
        }
        explicitComputeUnitLimit = BigInt(units);
        computeBudgetInstructions.push({
          instructionIndex: i,
          opcode: 2,
          kind: 'SetComputeUnitLimit',
          value: explicitComputeUnitLimit,
        });
      } else if (cbOpcode === 3) {
        if (data.length !== 9) {
          return {
            ok: false,
            code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
            message: `instruction ${i} SetComputeUnitPrice must be 9 bytes`,
          };
        }
        computeUnitPriceMicroLamports = dv.getBigUint64(1, true);
        computeBudgetInstructions.push({
          instructionIndex: i,
          opcode: 3,
          kind: 'SetComputeUnitPrice',
          value: computeUnitPriceMicroLamports,
        });
      } else if (cbOpcode === 4) {
        if (data.length !== 5) {
          return {
            ok: false,
            code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
            message: `instruction ${i} SetLoadedAccountsDataSizeLimit must be 5 bytes`,
          };
        }
        const loadedBytes = dv.getUint32(1, true);
        if (loadedBytes < 1 || loadedBytes > COMPUTE_BUDGET_MAX_LOADED_DATA_BYTES) {
          return {
            ok: false,
            code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
            message: `instruction ${i} SetLoadedAccountsDataSizeLimit ${loadedBytes} out of bounds`,
          };
        }
        computeBudgetInstructions.push({
          instructionIndex: i,
          opcode: 4,
          kind: 'SetLoadedAccountsDataSizeLimit',
          value: BigInt(loadedBytes),
        });
      } else {
        return {
          ok: false,
          code: 'INVALID_COMPUTE_BUDGET_INSTRUCTION',
          message: `instruction ${i} unsupported ComputeBudget opcode ${cbOpcode}`,
        };
      }
    } else if (programId === PHANTOM_LIGHTHOUSE_PROGRAM_ID) {
      if (isWritable(programIdIndex)) {
        return {
          ok: false,
          code: 'INVALID_PROGRAM_PRIVILEGE',
          message: `instruction ${i} Lighthouse program account cannot be writable`,
        };
      }
      if (data.length < 3 || data.length > LIGHTHOUSE_MAX_ASSERT_DATA_BYTES) {
        return {
          ok: false,
          code: 'UNSUPPORTED_LIGHTHOUSE_INSTRUCTION',
          message: `instruction ${i} Lighthouse instruction data length ${data.length} outside 3..${LIGHTHOUSE_MAX_ASSERT_DATA_BYTES}`,
        };
      }
      const disc = data[0]!;
      const logLevel = data[1]!;
      // Strictly forbid MemoryWrite (0), MemoryClose (1), Merkle/Bubblegum (16..17), and unknown discriminators (>15).
      if (disc < LIGHTHOUSE_MIN_ASSERT_DISCRIMINATOR || disc > LIGHTHOUSE_MAX_ASSERT_DISCRIMINATOR) {
        return {
          ok: false,
          code: 'UNSUPPORTED_LIGHTHOUSE_INSTRUCTION',
          message: `instruction ${i} Lighthouse discriminator ${disc} is forbidden (only read-only account/clock assertions 2..15 allowed)`,
        };
      }
      if (logLevel > LIGHTHOUSE_MAX_LOG_LEVEL) {
        return {
          ok: false,
          code: 'UNSUPPORTED_LIGHTHOUSE_INSTRUCTION',
          message: `instruction ${i} Lighthouse logLevel ${logLevel} exceeds max ${LIGHTHOUSE_MAX_LOG_LEVEL}`,
        };
      }
      const expectedAcctLen = disc === 15 ? 0 : disc === 4 ? 2 : 1;
      if (accountIndices.length !== expectedAcctLen) {
        return {
          ok: false,
          code: 'UNSUPPORTED_LIGHTHOUSE_INSTRUCTION',
          message: `instruction ${i} Lighthouse assertion discriminator ${disc} must reference exactly ${expectedAcctLen} account(s)`,
        };
      }
      lighthouseAssertions.push({
        instructionIndex: i,
        discriminator: disc,
        logLevel,
        accounts,
        dataLength: data.length,
      });
    }
  }

  let estimatedPriorityFeeLamports = 0n;
  if (computeUnitPriceMicroLamports > 0n) {
    const nonComputeBudgetCount = BigInt(Math.max(1, instructions.length - computeBudgetInstructions.length));
    const effectiveUnits =
      explicitComputeUnitLimit !== null
        ? explicitComputeUnitLimit
        : nonComputeBudgetCount * DEVNET_TX_DEFAULT_CU_PER_INSTRUCTION;
    estimatedPriorityFeeLamports = (effectiveUnits * computeUnitPriceMicroLamports + 999_999n) / 1_000_000n;
    if (estimatedPriorityFeeLamports > DEVNET_TX_MAX_PRIORITY_FEE_LAMPORTS) {
      return {
        ok: false,
        code: 'COMPUTE_BUDGET_FEE_CAP_EXCEEDED',
        message: `priority fee ${estimatedPriorityFeeLamports.toString()} lamports exceeds cap ${DEVNET_TX_MAX_PRIORITY_FEE_LAMPORTS.toString()}`,
      };
    }
  }

  // Versioned v0 Address Table Lookups — fail-closed if non-empty
  if (version === 0) {
    const altLenRes = readCompactU16(messageBytes, offset);
    if (!altLenRes.ok) return altLenRes;
    if (altLenRes.value !== 0) {
      return { ok: false, code: 'ADDRESS_TABLE_LOOKUPS_FORBIDDEN', message: `v0 message contains ${altLenRes.value} address table lookup(s); ALTs are forbidden` };
    }
    offset = altLenRes.nextOffset;
  }

  // Reject any trailing garbage bytes
  if (offset !== len) {
    return { ok: false, code: 'TRAILING_BYTES', message: `message has ${len - offset} trailing byte(s)` };
  }

  return {
    ok: true,
    value: {
      version,
      header: {
        numRequiredSignatures,
        numReadonlySignedAccounts,
        numReadonlyUnsignedAccounts,
      },
      accountKeys,
      writableAccounts,
      feePayer: accountKeys[0]!,
      recentBlockhash,
      instructions,
      transfers,
      memos,
      computeBudgetInstructions,
      lighthouseAssertions,
      estimatedPriorityFeeLamports,
      addressTableLookupsCount: 0,
      byteLength: len,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Strict contract validators

const REQUEST_REQUIRED_KEYS = [
  'schemaVersion',
  'cluster',
  'correlationId',
  'taskId',
  'serializedMessageBase64',
  'txMessageSha256',
  'feePayer',
  'expectedTransfers',
  'grossLamports',
  'humanLamports',
  'mekuFeeLamports',
  'feePolicyMode',
  'stopEpoch',
  'expiresAtMs',
] as const;

const REQUEST_OPTIONAL_KEYS = ['pilotDesignationId', 'expectedMemo', 'allowedPrograms'] as const;

const DECISION_REQUIRED_KEYS = [
  'schemaVersion',
  'cluster',
  'genesisHash',
  'decision',
  'reasonCodes',
  'policyRevision',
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
] as const;

const DECISION_OPTIONAL_KEYS = ['assessmentId'] as const;

const REASON_CODE_SET: ReadonlySet<string> = new Set(DEVNET_TX_REASON_CODES);
const PERMITTED_PROGRAM_SET: ReadonlySet<string> = new Set(DEVNET_TX_PERMITTED_PROGRAMS);

export function isValidDevnetMemo(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || !v.isWellFormed() || v.includes('\0')) return false;
  return utf8Encoder.encode(v).length <= DEVNET_TX_MAX_MEMO_BYTES;
}

/** Strict structural validation of a DevnetTxAssessmentRequest. */
export function validateDevnetTxAssessmentRequest(input: unknown): Result<DevnetTxAssessmentRequest> {
  if (!isPlainObject(input)) return { ok: false, errors: ['request must be a JSON object'] };
  const errors = exactKeys(input, REQUEST_REQUIRED_KEYS, REQUEST_OPTIONAL_KEYS);

  if ('schemaVersion' in input && input.schemaVersion !== SENTINEL_DEVNET_TX_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be "${SENTINEL_DEVNET_TX_SCHEMA_VERSION}"`);
  }
  if ('cluster' in input && input.cluster !== 'devnet') {
    errors.push('cluster must be "devnet"');
  }
  if ('correlationId' in input && (typeof input.correlationId !== 'string' || !DEVNET_TX_ID_RE.test(input.correlationId))) {
    errors.push('correlationId must match ^[A-Za-z0-9._:/-]{1,128}$');
  }
  if ('taskId' in input && (typeof input.taskId !== 'string' || !DEVNET_TX_ID_RE.test(input.taskId))) {
    errors.push('taskId must match ^[A-Za-z0-9._:/-]{1,128}$');
  }
  if ('serializedMessageBase64' in input) {
    const decoded = decodeBase64Strict(input.serializedMessageBase64);
    if (decoded === null || decoded.length === 0 || decoded.length > DEVNET_TX_MAX_MESSAGE_BYTES) {
      errors.push(`serializedMessageBase64 must be canonical base64 decoding to 1..${DEVNET_TX_MAX_MESSAGE_BYTES} bytes`);
    }
  }
  if ('txMessageSha256' in input && (typeof input.txMessageSha256 !== 'string' || !HASH_RE.test(input.txMessageSha256))) {
    errors.push('txMessageSha256 must be 64 lowercase hex characters');
  }
  if ('feePayer' in input && !isSolanaAddress(input.feePayer)) {
    errors.push('feePayer must be a canonical base58 32-byte Solana address');
  }
  if ('expectedTransfers' in input) {
    if (!Array.isArray(input.expectedTransfers) || input.expectedTransfers.length === 0 || input.expectedTransfers.length > DEVNET_TX_MAX_EXPECTED_TRANSFERS) {
      errors.push(`expectedTransfers must be a non-empty array of 1..${DEVNET_TX_MAX_EXPECTED_TRANSFERS} transfers`);
    } else {
      const seenRecipients = new Set<string>();
      const validFeePayer = isSolanaAddress(input.feePayer) ? input.feePayer : null;
      for (let i = 0; i < input.expectedTransfers.length; i++) {
        const t = input.expectedTransfers[i];
        if (!isPlainObject(t)) {
          errors.push(`expectedTransfers[${i}] must be an object`);
          continue;
        }
        const tErrs = exactKeys(t, ['recipient', 'lamports']);
        for (const e of tErrs) errors.push(`expectedTransfers[${i}]: ${e}`);
        if ('recipient' in t) {
          if (!isSolanaAddress(t.recipient)) {
            errors.push(`expectedTransfers[${i}].recipient must be a canonical Solana address`);
          } else {
            if (validFeePayer !== null && t.recipient === validFeePayer) {
              errors.push(`expectedTransfers[${i}].recipient cannot equal feePayer (self-transfer forbidden)`);
            }
            if (seenRecipients.has(t.recipient)) {
              errors.push(`expectedTransfers contains duplicate recipient: ${t.recipient}`);
            } else {
              seenRecipients.add(t.recipient);
            }
          }
        }
        if ('lamports' in t && (typeof t.lamports !== 'string' || parseLamportsU64(t.lamports, { allowZero: false }) === null)) {
          errors.push(`expectedTransfers[${i}].lamports must be a positive u64 integer string`);
        }
      }
    }
  }
  if ('grossLamports' in input && (typeof input.grossLamports !== 'string' || parseLamportsU64(input.grossLamports, { allowZero: false }) === null)) {
    errors.push('grossLamports must be a positive u64 integer string');
  }
  if ('humanLamports' in input && (typeof input.humanLamports !== 'string' || parseLamportsU64(input.humanLamports, { allowZero: false }) === null)) {
    errors.push('humanLamports must be a positive u64 integer string');
  }
  if ('mekuFeeLamports' in input && (typeof input.mekuFeeLamports !== 'string' || parseLamportsU64(input.mekuFeeLamports, { allowZero: true }) === null)) {
    errors.push('mekuFeeLamports must be a non-negative u64 integer string');
  }

  const mode = input.feePolicyMode;
  if ('feePolicyMode' in input && mode !== 'STANDARD_95_5' && mode !== 'DESIGNATED_ZERO_FEE_PILOT') {
    errors.push('feePolicyMode must be "STANDARD_95_5" or "DESIGNATED_ZERO_FEE_PILOT"');
  }
  if (mode === 'DESIGNATED_ZERO_FEE_PILOT') {
    if (typeof input.pilotDesignationId !== 'string' || !DEVNET_TX_ID_RE.test(input.pilotDesignationId)) {
      errors.push('pilotDesignationId is required and must match ^[A-Za-z0-9._:/-]{1,128}$ for DESIGNATED_ZERO_FEE_PILOT');
    }
  } else if (mode === 'STANDARD_95_5' && input.pilotDesignationId !== undefined) {
    errors.push('pilotDesignationId is not permitted for STANDARD_95_5');
  }

  if (input.expectedMemo !== undefined && !isValidDevnetMemo(input.expectedMemo)) {
    errors.push(`expectedMemo must be a non-empty UTF-8 string of <=${DEVNET_TX_MAX_MEMO_BYTES} bytes without NUL`);
  }

  if (input.allowedPrograms !== undefined) {
    if (!Array.isArray(input.allowedPrograms) || input.allowedPrograms.length === 0 || input.allowedPrograms.length > 8) {
      errors.push('allowedPrograms must be a non-empty array of unique Solana program addresses');
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < input.allowedPrograms.length; i++) {
        const p = input.allowedPrograms[i];
        if (!isSolanaAddress(p)) {
          errors.push(`allowedPrograms[${i}] must be a canonical Solana address`);
        } else if (!PERMITTED_PROGRAM_SET.has(p)) {
          errors.push(`allowedPrograms[${i}] is not in the permitted Devnet settlement/guardrail program set: ${p}`);
        } else if (seen.has(p)) {
          errors.push(`allowedPrograms contains duplicate program: ${p}`);
        } else {
          seen.add(p);
        }
      }
    }
  }

  if ('stopEpoch' in input && (typeof input.stopEpoch !== 'number' || !Number.isSafeInteger(input.stopEpoch) || input.stopEpoch < 0)) {
    errors.push('stopEpoch must be a non-negative safe integer');
  }
  if ('expiresAtMs' in input && (typeof input.expiresAtMs !== 'number' || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= 0)) {
    errors.push('expiresAtMs must be a positive safe integer');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: input as unknown as DevnetTxAssessmentRequest };
}

/** Strict structural validation of a DevnetTxAssessmentDecision. */
export function validateDevnetTxAssessmentDecision(input: unknown): Result<DevnetTxAssessmentDecision> {
  if (!isPlainObject(input)) return { ok: false, errors: ['decision must be a JSON object'] };
  const errors = exactKeys(input, DECISION_REQUIRED_KEYS, DECISION_OPTIONAL_KEYS);

  if ('schemaVersion' in input && input.schemaVersion !== SENTINEL_DEVNET_TX_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be "${SENTINEL_DEVNET_TX_SCHEMA_VERSION}"`);
  }
  if (input.assessmentId !== undefined && (typeof input.assessmentId !== 'string' || !DEVNET_TX_ID_RE.test(input.assessmentId))) {
    errors.push('assessmentId must match ^[A-Za-z0-9._:/-]{1,128}$');
  }
  if ('cluster' in input && input.cluster !== 'devnet') {
    errors.push('cluster must be "devnet"');
  }
  if ('genesisHash' in input && input.genesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
    errors.push(`genesisHash must be "${SOLANA_DEVNET_GENESIS_HASH}"`);
  }
  if ('decision' in input && input.decision !== 'ALLOW' && input.decision !== 'DENY') {
    errors.push('decision must be "ALLOW" or "DENY"');
  }
  if ('reasonCodes' in input) {
    if (!Array.isArray(input.reasonCodes)) {
      errors.push('reasonCodes must be an array');
    } else {
      const seen = new Set<string>();
      for (const c of input.reasonCodes) {
        if (typeof c !== 'string' || !REASON_CODE_SET.has(c)) {
          errors.push(`unknown reasonCode: ${String(c).slice(0, 64)}`);
        } else if (seen.has(c)) {
          errors.push(`duplicate reasonCode: ${c}`);
        } else {
          seen.add(c);
        }
      }
      if (input.decision === 'ALLOW' && input.reasonCodes.length > 0) {
        errors.push('ALLOW decision must have empty reasonCodes');
      }
      if (input.decision === 'DENY' && input.reasonCodes.length === 0) {
        errors.push('DENY decision must include at least one reasonCode');
      }
    }
  }
  if ('policyRevision' in input && (typeof input.policyRevision !== 'string' || input.policyRevision.length === 0 || input.policyRevision.length > 128)) {
    errors.push('policyRevision must be a non-empty string (<=128 chars)');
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
  if ('grossLamports' in input && (typeof input.grossLamports !== 'string' || parseLamportsU64(input.grossLamports, { allowZero: true }) === null)) {
    errors.push('grossLamports must be a u64 integer string');
  }
  if ('humanLamports' in input && (typeof input.humanLamports !== 'string' || parseLamportsU64(input.humanLamports, { allowZero: true }) === null)) {
    errors.push('humanLamports must be a u64 integer string');
  }
  if ('mekuFeeLamports' in input && (typeof input.mekuFeeLamports !== 'string' || parseLamportsU64(input.mekuFeeLamports, { allowZero: true }) === null)) {
    errors.push('mekuFeeLamports must be a u64 integer string');
  }
  for (const k of ['stopEpoch', 'evaluatedAtMs', 'expiresAtMs'] as const) {
    if (k in input && (typeof input[k] !== 'number' || !Number.isSafeInteger(input[k]) || (input[k] as number) < 0)) {
      errors.push(`${k} must be a non-negative safe integer`);
    }
  }
  if ('coinGeckoUsed' in input && input.coinGeckoUsed !== false) {
    errors.push('coinGeckoUsed must be false');
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: input as unknown as DevnetTxAssessmentDecision };
}
