import { describe, expect, it } from 'vitest';
import {
  DEVNET_TX_DEFAULT_ALLOWED_PROGRAMS,
  DEVNET_TX_MAX_MEMO_BYTES,
  DEVNET_TX_MAX_MESSAGE_BYTES,
  DEVNET_TX_MAX_PRIORITY_FEE_LAMPORTS,
  PHANTOM_LIGHTHOUSE_PROGRAM_ID,
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_MEMO_V1_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  U64_MAX,
  base58Decode,
  base58Encode,
  computeDevnetCanonicalSplit,
  decodeBase64Strict,
  encodeBase64,
  parseSolanaTransactionMessage,
  sha256Hex,
  sha256HexSync,
  validateDevnetTxAssessmentDecision,
  validateDevnetTxAssessmentRequest,
} from '@sentinel/contracts';

// Deterministic synthetic 32-byte test pubkeys & blockhash
function makePubkey(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = ((seed * 37 + i * 13 + 7) & 0xff) || 1;
  return base58Encode(b);
}

const FEE_PAYER = makePubkey(1);
const HUMAN_WALLET = makePubkey(2);
const FEE_TREASURY = makePubkey(3);
const ALT_TABLE_KEY = makePubkey(4);
const BLOCKHASH = makePubkey(99);

function encodeCompactU16(val: number): number[] {
  const out: number[] = [];
  let rem = val;
  for (;;) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      return out;
    }
    elem |= 0x80;
    out.push(elem);
  }
}

function systemTransferData(lamports: bigint, opcode = 2): Uint8Array {
  const buf = new Uint8Array(12);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, opcode, true);
  dv.setBigUint64(4, lamports, true);
  return buf;
}

interface BuildIx {
  programIdIndex: number;
  accountIndices: number[];
  data: Uint8Array;
}

function buildMessageBytes(opts: {
  version: 'legacy' | 0;
  header?: [number, number, number];
  accountKeys: string[];
  recentBlockhash?: string;
  instructions: BuildIx[];
  addressTableLookups?: Array<{ accountKey: string; writableIndexes: number[]; readonlyIndexes: number[] }>;
}): Uint8Array {
  const parts: number[] = [];
  if (opts.version === 0) parts.push(0x80);
  const [reqSigs, roSigned, roUnsigned] = opts.header ?? [1, 0, 1];
  parts.push(reqSigs, roSigned, roUnsigned);
  parts.push(...encodeCompactU16(opts.accountKeys.length));
  for (const k of opts.accountKeys) parts.push(...base58Decode(k));
  parts.push(...base58Decode(opts.recentBlockhash ?? BLOCKHASH));
  parts.push(...encodeCompactU16(opts.instructions.length));
  for (const ix of opts.instructions) {
    parts.push(ix.programIdIndex);
    parts.push(...encodeCompactU16(ix.accountIndices.length));
    parts.push(...ix.accountIndices);
    parts.push(...encodeCompactU16(ix.data.length));
    parts.push(...ix.data);
  }
  if (opts.version === 0) {
    const alts = opts.addressTableLookups ?? [];
    parts.push(...encodeCompactU16(alts.length));
    for (const alt of alts) {
      parts.push(...base58Decode(alt.accountKey));
      parts.push(...encodeCompactU16(alt.writableIndexes.length));
      parts.push(...alt.writableIndexes);
      parts.push(...encodeCompactU16(alt.readonlyIndexes.length));
      parts.push(...alt.readonlyIndexes);
    }
  }
  return Uint8Array.from(parts);
}

describe('devnet-tx constants', () => {
  it('exports exact canonical Solana devnet constants', () => {
    expect(SOLANA_DEVNET_GENESIS_HASH).toBe('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
    expect(SENTINEL_DEVNET_TX_SCHEMA_VERSION).toBe('sentinel.devnet_tx_assessment.v1');
    expect(SOLANA_SYSTEM_PROGRAM_ID).toBe('11111111111111111111111111111111');
    expect(SOLANA_MEMO_PROGRAM_ID).toBe('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
    expect(SOLANA_MEMO_V1_PROGRAM_ID).toBe('Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo');
    expect(DEVNET_TX_DEFAULT_ALLOWED_PROGRAMS).toEqual([SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID]);
  });
});

describe('computeDevnetCanonicalSplit', () => {
  it('computes exact human-favoring 95/5 BigInt splits across rounding edges and U64_MAX', () => {
    expect(computeDevnetCanonicalSplit({ grossLamports: 100n, feePolicyMode: 'STANDARD_95_5' })).toEqual({
      feePolicyMode: 'STANDARD_95_5',
      grossLamports: 100n,
      humanLamports: 95n,
      mekuFeeLamports: 5n,
    });
    // Rounding edge: gross=101 -> fee=floor(5.05)=5, human=96 (human-favoring)
    expect(computeDevnetCanonicalSplit({ grossLamports: '101', feePolicyMode: 'STANDARD_95_5' })).toEqual({
      feePolicyMode: 'STANDARD_95_5',
      grossLamports: 101n,
      humanLamports: 96n,
      mekuFeeLamports: 5n,
    });
    expect(computeDevnetCanonicalSplit({ grossLamports: 119n, feePolicyMode: 'STANDARD_95_5' })).toEqual({
      feePolicyMode: 'STANDARD_95_5',
      grossLamports: 119n,
      humanLamports: 114n,
      mekuFeeLamports: 5n,
    });
    expect(computeDevnetCanonicalSplit({ grossLamports: 120n, feePolicyMode: 'STANDARD_95_5' })).toEqual({
      feePolicyMode: 'STANDARD_95_5',
      grossLamports: 120n,
      humanLamports: 114n,
      mekuFeeLamports: 6n,
    });
    expect(computeDevnetCanonicalSplit({ grossLamports: 19n, feePolicyMode: 'STANDARD_95_5' })).toEqual({
      feePolicyMode: 'STANDARD_95_5',
      grossLamports: 19n,
      humanLamports: 19n,
      mekuFeeLamports: 0n,
    });
    const maxSplit = computeDevnetCanonicalSplit({ grossLamports: U64_MAX, feePolicyMode: 'STANDARD_95_5' });
    expect(maxSplit.mekuFeeLamports).toBe((U64_MAX * 500n) / 10_000n);
    expect(maxSplit.humanLamports + maxSplit.mekuFeeLamports).toBe(U64_MAX);
  });

  it('computes DESIGNATED_ZERO_FEE_PILOT with required pilotDesignationId and rejects invalid inputs', () => {
    expect(
      computeDevnetCanonicalSplit({
        grossLamports: '5000000',
        feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
        pilotDesignationId: 'pilot-2026-w1',
      }),
    ).toEqual({
      feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
      grossLamports: 5_000_000n,
      humanLamports: 5_000_000n,
      mekuFeeLamports: 0n,
      pilotDesignationId: 'pilot-2026-w1',
    });

    expect(() => computeDevnetCanonicalSplit({ grossLamports: 100n, feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT' })).toThrow();
    expect(() =>
      computeDevnetCanonicalSplit({ grossLamports: 100n, feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT', pilotDesignationId: '' }),
    ).toThrow();
    expect(() =>
      computeDevnetCanonicalSplit({ grossLamports: 100n, feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT', pilotDesignationId: '   ' }),
    ).toThrow();
    expect(() =>
      computeDevnetCanonicalSplit({ grossLamports: 100n, feePolicyMode: 'STANDARD_95_5', pilotDesignationId: 'pilot-1' }),
    ).toThrow();
    expect(() => computeDevnetCanonicalSplit({ grossLamports: 0n, feePolicyMode: 'STANDARD_95_5' })).toThrow();
    expect(() => computeDevnetCanonicalSplit({ grossLamports: -1n, feePolicyMode: 'STANDARD_95_5' })).toThrow();
    expect(() => computeDevnetCanonicalSplit({ grossLamports: U64_MAX + 1n, feePolicyMode: 'STANDARD_95_5' })).toThrow();
    expect(() => computeDevnetCanonicalSplit({ grossLamports: '0100', feePolicyMode: 'STANDARD_95_5' })).toThrow();
  });
});

describe('sha256HexSync & strict Base64', () => {
  it('sha256HexSync matches Web Crypto sha256Hex on NIST vectors and SHA-256 block boundaries', async () => {
    const enc = new TextEncoder();
    expect(sha256HexSync(new Uint8Array(0))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256HexSync(enc.encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

    for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1232]) {
      const buf = new Uint8Array(size);
      for (let i = 0; i < size; i++) buf[i] = (i * 31 + 17) & 0xff;
      expect(sha256HexSync(buf)).toBe(await sha256Hex(buf));
    }
  });

  it('strict Base64 rejects whitespace, base64url chars, unpadded, and non-canonical pad bits', () => {
    const raw = new Uint8Array([0, 1, 254, 255]);
    const b64 = encodeBase64(raw);
    expect(decodeBase64Strict(b64)).toEqual(raw);
    expect(decodeBase64Strict(` ${b64}`)).toBeNull();
    expect(decodeBase64Strict(`${b64}\n`)).toBeNull();
    expect(decodeBase64Strict(b64.replace(/=+$/, ''))).toBeNull();
    // Non-canonical trailing pad bit: [0] encodes canonically as "AA=="; "AB==" decodes to [0] in atob but fails round-trip
    expect(decodeBase64Strict('AA==')).toEqual(new Uint8Array([0]));
    expect(decodeBase64Strict('AB==')).toBeNull();
    expect(decodeBase64Strict('_-==')).toBeNull();
  });
});

describe('parseSolanaTransactionMessage', () => {
  const utf8 = new TextEncoder();

  it('decodes Legacy message with 2 System transfers (incl. u64 > MAX_SAFE_INTEGER) + Memo v2', () => {
    const bigLamports = 9_007_199_254_740_995n; // > 2^53 - 1
    const msg = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemTransferData(bigLamports) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemTransferData(500n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode('task:eternal-1') },
      ],
    });
    const res = parseSolanaTransactionMessage(msg);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.version).toBe('legacy');
    expect(res.value.feePayer).toBe(FEE_PAYER);
    expect(res.value.recentBlockhash).toBe(BLOCKHASH);
    expect(res.value.transfers).toEqual([
      { instructionIndex: 0, from: FEE_PAYER, to: HUMAN_WALLET, lamports: bigLamports },
      { instructionIndex: 1, from: FEE_PAYER, to: FEE_TREASURY, lamports: 500n },
    ]);
    expect(res.value.memos).toEqual([
      { instructionIndex: 2, programId: SOLANA_MEMO_PROGRAM_ID, text: 'task:eternal-1' },
    ]);
    expect(res.value.addressTableLookupsCount).toBe(0);
    expect(res.value.byteLength).toBe(msg.length);
  });

  it('decodes Versioned v0 message with 0 ALTs and multi-byte compact-u16 memo (150 bytes)', () => {
    const longMemo = 'm'.repeat(150);
    const msg = buildMessageBytes({
      version: 0,
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_V1_PROGRAM_ID],
      instructions: [
        { programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(1000n) },
        { programIdIndex: 3, accountIndices: [0], data: utf8.encode(longMemo) },
      ],
      addressTableLookups: [],
    });
    const res = parseSolanaTransactionMessage(msg);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.version).toBe(0);
    expect(res.value.transfers).toEqual([{ instructionIndex: 0, from: FEE_PAYER, to: HUMAN_WALLET, lamports: 1000n }]);
    expect(res.value.memos).toEqual([{ instructionIndex: 1, programId: SOLANA_MEMO_V1_PROGRAM_ID, text: longMemo }]);
  });

  it('accepts exact 1232-byte message (with <=566B memos) and rejects 1233-byte oversized message', () => {
    const firstMemo = 'a'.repeat(500);
    const base = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode(firstMemo) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode('x'.repeat(200)) },
      ],
    });
    const padDelta = DEVNET_TX_MAX_MESSAGE_BYTES - base.length;
    expect(200 + padDelta).toBeLessThanOrEqual(DEVNET_TX_MAX_MEMO_BYTES);
    const exactMax = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode(firstMemo) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode('x'.repeat(200 + padDelta)) },
      ],
    });
    expect(exactMax.length).toBe(1232);
    expect(parseSolanaTransactionMessage(exactMax).ok).toBe(true);

    const oversized = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode(firstMemo) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode('x'.repeat(200 + padDelta + 1)) },
      ],
    });
    expect(oversized.length).toBe(1233);
    const overRes = parseSolanaTransactionMessage(oversized);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) expect(overRes.code).toBe('MESSAGE_TOO_LARGE');
  });

  it('M1: enforces Solana header signer/writable privileges on programIdIndex and System Transfer accounts, and rejects self-transfer', () => {
    // programIdIndex < numRequiredSignatures (SystemProgram placed in required signer range)
    const progIsSigner = buildMessageBytes({
      version: 'legacy',
      header: [2, 1, 0],
      accountKeys: [FEE_PAYER, SOLANA_SYSTEM_PROGRAM_ID, HUMAN_WALLET],
      instructions: [{ programIdIndex: 1, accountIndices: [0, 2], data: systemTransferData(100n) }],
    });
    const rProgSigner = parseSolanaTransactionMessage(progIsSigner);
    expect(rProgSigner.ok).toBe(false);
    if (!rProgSigner.ok) expect(rProgSigner.code).toBe('INVALID_PROGRAM_PRIVILEGE');

    // Transfer source is NOT a signer (index 1 >= numRequiredSignatures=1)
    const fromUnsigned = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, FEE_TREASURY, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 3, accountIndices: [1, 2], data: systemTransferData(100n) }],
    });
    const rFromUnsigned = parseSolanaTransactionMessage(fromUnsigned);
    expect(rFromUnsigned.ok).toBe(false);
    if (!rFromUnsigned.ok) expect(rFromUnsigned.code).toBe('INVALID_SYSTEM_TRANSFER_PRIVILEGES');

    // Transfer source is readonly signed (header [2, 1, 1]: idx 1 is readonly signer)
    const fromRoSigned = buildMessageBytes({
      version: 'legacy',
      header: [2, 1, 1],
      accountKeys: [FEE_PAYER, FEE_TREASURY, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 3, accountIndices: [1, 2], data: systemTransferData(100n) }],
    });
    const rFromRoSigned = parseSolanaTransactionMessage(fromRoSigned);
    expect(rFromRoSigned.ok).toBe(false);
    if (!rFromRoSigned.ok) expect(rFromRoSigned.code).toBe('INVALID_SYSTEM_TRANSFER_PRIVILEGES');

    // Transfer destination is readonly unsigned (header [1, 0, 2]: idx 1 and 2 are readonly unsigned)
    const toRoUnsigned = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) }],
    });
    const rToRoUnsigned = parseSolanaTransactionMessage(toRoUnsigned);
    expect(rToRoUnsigned.ok).toBe(false);
    if (!rToRoUnsigned.ok) expect(rToRoUnsigned.code).toBe('INVALID_SYSTEM_TRANSFER_PRIVILEGES');

    // Transfer destination is readonly signed (header [2, 1, 1]: idx 1 is readonly signer)
    const toRoSigned = buildMessageBytes({
      version: 'legacy',
      header: [2, 1, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) }],
    });
    const rToRoSigned = parseSolanaTransactionMessage(toRoSigned);
    expect(rToRoSigned.ok).toBe(false);
    if (!rToRoSigned.ok) expect(rToRoSigned.code).toBe('INVALID_SYSTEM_TRANSFER_PRIVILEGES');

    // Wire-level self-transfer (fromIndex === toIndex)
    const selfTx = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 1, accountIndices: [0, 0], data: systemTransferData(100n) }],
    });
    const rSelf = parseSolanaTransactionMessage(selfTx);
    expect(rSelf.ok).toBe(false);
    if (!rSelf.ok) expect(rSelf.code).toBe('INVALID_SYSTEM_TRANSFER_SELF');
  });

  it('L1: enforces memo <= 566 UTF-8 bytes and rejects NUL bytes in memo wire data', () => {
    const ok566 = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, SOLANA_MEMO_PROGRAM_ID],
      instructions: [{ programIdIndex: 1, accountIndices: [], data: utf8.encode('m'.repeat(566)) }],
    });
    expect(parseSolanaTransactionMessage(ok566).ok).toBe(true);

    const over567 = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, SOLANA_MEMO_PROGRAM_ID],
      instructions: [{ programIdIndex: 1, accountIndices: [], data: utf8.encode('m'.repeat(567)) }],
    });
    const rOver = parseSolanaTransactionMessage(over567);
    expect(rOver.ok).toBe(false);
    if (!rOver.ok) expect(rOver.code).toBe('INVALID_MEMO');

    // Multi-byte UTF-8: 190 x 3-byte char = 570 bytes (> 566 bytes)
    const multiByteOver = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, SOLANA_MEMO_PROGRAM_ID],
      instructions: [{ programIdIndex: 1, accountIndices: [], data: utf8.encode('€'.repeat(190)) }],
    });
    const rMulti = parseSolanaTransactionMessage(multiByteOver);
    expect(rMulti.ok).toBe(false);
    if (!rMulti.ok) expect(rMulti.code).toBe('INVALID_MEMO');

    // NUL byte in memo
    const nulMemo = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, SOLANA_MEMO_PROGRAM_ID],
      instructions: [{ programIdIndex: 1, accountIndices: [], data: utf8.encode('task\0smuggled') }],
    });
    const rNul = parseSolanaTransactionMessage(nulMemo);
    expect(rNul.ok).toBe(false);
    if (!rNul.ok) expect(rNul.code).toBe('INVALID_MEMO');
  });

  it('rejects v0 address table lookups (ALT smuggling) fail-closed', () => {
    const msg = buildMessageBytes({
      version: 0,
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) }],
      addressTableLookups: [{ accountKey: ALT_TABLE_KEY, writableIndexes: [0], readonlyIndexes: [] }],
    });
    const res = parseSolanaTransactionMessage(msg);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('ADDRESS_TABLE_LOOKUPS_FORBIDDEN');
  });

  it('rejects non-Transfer SystemProgram opcodes (CreateAccount, Assign, AdvanceNonce, Allocate, TransferWithSeed)', () => {
    for (const opcode of [0, 1, 3, 4, 8, 11]) {
      const msg = buildMessageBytes({
        version: 'legacy',
        header: [1, 0, 1],
        accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
        instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n, opcode) }],
      });
      const res = parseSolanaTransactionMessage(msg);
      expect(res.ok, `opcode=${opcode}`).toBe(false);
      if (!res.ok) expect(res.code).toBe('UNSUPPORTED_SYSTEM_INSTRUCTION');
    }
  });

  it('rejects malformed System Transfer data length or account count', () => {
    const badData13 = new Uint8Array(13);
    badData13.set(systemTransferData(100n), 0);
    const msg13 = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: badData13 }],
    });
    const res13 = parseSolanaTransactionMessage(msg13);
    expect(res13.ok).toBe(false);
    if (!res13.ok) expect(res13.code).toBe('INVALID_SYSTEM_TRANSFER_DATA');

    const msg3Accts = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 3, accountIndices: [0, 1, 2], data: systemTransferData(100n) }],
    });
    const res3Accts = parseSolanaTransactionMessage(msg3Accts);
    expect(res3Accts.ok).toBe(false);
    if (!res3Accts.ok) expect(res3Accts.code).toBe('INVALID_SYSTEM_TRANSFER_ACCOUNTS');
  });

  it('rejects truncated messages, trailing garbage bytes, unsupported versions, non-canonical compact-u16, invalid UTF-8 memo, duplicates, bad header', () => {
    const goodLegacy = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) }],
    });
    // Truncated at every prefix length
    for (let cut = 0; cut < goodLegacy.length; cut++) {
      const r = parseSolanaTransactionMessage(goodLegacy.subarray(0, cut));
      expect(r.ok, `cut=${cut}`).toBe(false);
    }
    // Trailing garbage byte (legacy and v0)
    const trailingLegacy = new Uint8Array(goodLegacy.length + 1);
    trailingLegacy.set(goodLegacy, 0);
    const rTrailLegacy = parseSolanaTransactionMessage(trailingLegacy);
    expect(rTrailLegacy.ok).toBe(false);
    if (!rTrailLegacy.ok) expect(rTrailLegacy.code).toBe('TRAILING_BYTES');

    const goodV0 = buildMessageBytes({
      version: 0,
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: systemTransferData(100n) }],
    });
    const trailingV0 = new Uint8Array(goodV0.length + 1);
    trailingV0.set(goodV0, 0);
    const rTrailV0 = parseSolanaTransactionMessage(trailingV0);
    expect(rTrailV0.ok).toBe(false);
    if (!rTrailV0.ok) expect(rTrailV0.code).toBe('TRAILING_BYTES');

    // Unsupported version prefix 0x81
    const v1 = new Uint8Array(goodV0);
    v1[0] = 0x81;
    const rV1 = parseSolanaTransactionMessage(v1);
    expect(rV1.ok).toBe(false);
    if (!rV1.ok) expect(rV1.code).toBe('UNSUPPORTED_MESSAGE_VERSION');

    // Non-canonical 2-byte compact-u16 for v0 ALT count (0x80 0x00 instead of 0x00)
    const nonCanonV0 = new Uint8Array(goodV0.length + 1);
    nonCanonV0.set(goodV0.subarray(0, goodV0.length - 1), 0);
    nonCanonV0[goodV0.length - 1] = 0x80;
    nonCanonV0[goodV0.length] = 0x00;
    const rNonCanon = parseSolanaTransactionMessage(nonCanonV0);
    expect(rNonCanon.ok).toBe(false);
    if (!rNonCanon.ok) expect(rNonCanon.code).toBe('NON_CANONICAL_COMPACT_U16');

    // Invalid UTF-8 in Memo
    const badUtf8Memo = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, SOLANA_MEMO_PROGRAM_ID],
      instructions: [{ programIdIndex: 1, accountIndices: [], data: new Uint8Array([0xff, 0xfe]) }],
    });
    const rUtf8 = parseSolanaTransactionMessage(badUtf8Memo);
    expect(rUtf8.ok).toBe(false);
    if (!rUtf8.ok) expect(rUtf8.code).toBe('INVALID_MEMO_UTF8');

    // Duplicate account key
    const dupKeys = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, FEE_PAYER, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [],
    });
    const rDup = parseSolanaTransactionMessage(dupKeys);
    expect(rDup.ok).toBe(false);
    if (!rDup.ok) expect(rDup.code).toBe('DUPLICATE_ACCOUNT_KEY');

    // Invalid header (0 required signatures)
    const zeroSigs = buildMessageBytes({
      version: 'legacy',
      header: [0, 0, 1],
      accountKeys: [FEE_PAYER, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [],
    });
    const rZeroSigs = parseSolanaTransactionMessage(zeroSigs);
    expect(rZeroSigs.ok).toBe(false);
    if (!rZeroSigs.ok) expect(rZeroSigs.code).toBe('INVALID_HEADER');
  });

  it('decodes non-System/non-Memo program instructions cleanly so policy can reject via PROGRAM_NOT_ALLOWLISTED', () => {
    const msg = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SPL_TOKEN_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: new Uint8Array([3, 1, 0, 0, 0, 0, 0, 0, 0]) }],
    });
    const res = parseSolanaTransactionMessage(msg);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.instructions[0]?.programId).toBe(SPL_TOKEN_PROGRAM_ID);
    expect(res.value.transfers).toEqual([]);
  });
});

describe('validateDevnetTxAssessmentRequest & validateDevnetTxAssessmentDecision', () => {
  const sampleMsg = buildMessageBytes({
    version: 'legacy',
    header: [1, 0, 1],
    accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID],
    instructions: [
      { programIdIndex: 3, accountIndices: [0, 1], data: systemTransferData(95n) },
      { programIdIndex: 3, accountIndices: [0, 2], data: systemTransferData(5n) },
    ],
  });
  const goodReq = {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet' as const,
    correlationId: 'corr-001',
    taskId: 'task-001',
    serializedMessageBase64: encodeBase64(sampleMsg),
    txMessageSha256: sha256HexSync(sampleMsg),
    feePayer: FEE_PAYER,
    expectedTransfers: [
      { recipient: HUMAN_WALLET, lamports: '95' },
      { recipient: FEE_TREASURY, lamports: '5' },
    ],
    grossLamports: '100',
    humanLamports: '95',
    mekuFeeLamports: '5',
    feePolicyMode: 'STANDARD_95_5' as const,
    stopEpoch: 1,
    expiresAtMs: 1_800_000_060_000,
  };

  it('accepts valid requests and rejects malformed / non-devnet / extra-field / disallowed-program requests', () => {
    expect(validateDevnetTxAssessmentRequest(goodReq).ok).toBe(true);
    expect(validateDevnetTxAssessmentRequest({ ...goodReq, extra: true }).ok).toBe(false);
    expect(validateDevnetTxAssessmentRequest({ ...goodReq, cluster: 'mainnet-beta' }).ok).toBe(false);
    expect(validateDevnetTxAssessmentRequest({ ...goodReq, allowedPrograms: [SPL_TOKEN_PROGRAM_ID] }).ok).toBe(false);
    expect(validateDevnetTxAssessmentRequest({ ...goodReq, feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT' }).ok).toBe(false);
    expect(
      validateDevnetTxAssessmentRequest({
        ...goodReq,
        feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
        pilotDesignationId: 'pilot-alpha',
        mekuFeeLamports: '0',
        humanLamports: '100',
      }).ok,
    ).toBe(true);
    expect(validateDevnetTxAssessmentRequest({ ...goodReq, txMessageSha256: 'ABCD'.repeat(16) }).ok).toBe(false);
    expect(validateDevnetTxAssessmentRequest({ ...goodReq, grossLamports: '0' }).ok).toBe(false);
    // H1: reject self-transfer (recipient === feePayer) and duplicate recipients
    expect(
      validateDevnetTxAssessmentRequest({
        ...goodReq,
        expectedTransfers: [
          { recipient: FEE_PAYER, lamports: '95' },
          { recipient: FEE_TREASURY, lamports: '5' },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateDevnetTxAssessmentRequest({
        ...goodReq,
        expectedTransfers: [
          { recipient: HUMAN_WALLET, lamports: '95' },
          { recipient: HUMAN_WALLET, lamports: '5' },
        ],
      }).ok,
    ).toBe(false);
  });

  it('validates DevnetTxAssessmentDecision shape and ALLOW/DENY invariants', () => {
    const goodAllow = {
      schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
      assessmentId: 'asmt-001',
      cluster: 'devnet' as const,
      genesisHash: SOLANA_DEVNET_GENESIS_HASH,
      decision: 'ALLOW' as const,
      reasonCodes: [],
      policyRevision: 'devnet-tx-policy-v1',
      txMessageSha256: sha256HexSync(sampleMsg),
      correlationId: 'corr-001',
      taskId: 'task-001',
      feePolicyMode: 'STANDARD_95_5' as const,
      grossLamports: '100',
      humanLamports: '95',
      mekuFeeLamports: '5',
      stopEpoch: 1,
      evaluatedAtMs: 1_800_000_000_000,
      expiresAtMs: 1_800_000_060_000,
      coinGeckoUsed: false as const,
    };
    expect(validateDevnetTxAssessmentDecision(goodAllow).ok).toBe(true);
    expect(validateDevnetTxAssessmentDecision({ ...goodAllow, coinGeckoUsed: true }).ok).toBe(false);
    expect(validateDevnetTxAssessmentDecision({ ...goodAllow, reasonCodes: ['KILL_SWITCH_ACTIVE'] }).ok).toBe(false);
    expect(validateDevnetTxAssessmentDecision({ ...goodAllow, decision: 'DENY', reasonCodes: [] }).ok).toBe(false);
    expect(
      validateDevnetTxAssessmentDecision({ ...goodAllow, decision: 'DENY', reasonCodes: ['KILL_SWITCH_ACTIVE'] }).ok,
    ).toBe(true);
  });
});

describe('Phantom iOS wallet guardrail wire decoders (V34: +52-byte Lighthouse & ComputeBudget)', () => {
  function cbSetCuLimit(units: number): Uint8Array {
    const b = new Uint8Array(5);
    b[0] = 2;
    new DataView(b.buffer).setUint32(1, units, true);
    return b;
  }

  function cbSetCuPrice(microLamports: bigint): Uint8Array {
    const b = new Uint8Array(9);
    b[0] = 3;
    new DataView(b.buffer).setBigUint64(1, microLamports, true);
    return b;
  }

  function lhAssertAccountInfoMultiLamportsAndOwner(minLamports: bigint): Uint8Array {
    // Exact 16-byte Lighthouse AssertAccountInfoMulti([Lamports >= minLamports, KnownOwner == System])
    const b = new Uint8Array(16);
    b[0] = 6; // AssertAccountInfoMulti
    b[1] = 0; // LogLevel::Silent
    b[2] = 2; // LEB128Vec len = 2
    b[3] = 0; // AccountInfoAssertion::Lamports
    new DataView(b.buffer).setBigUint64(4, minLamports, true);
    b[12] = 4; // IntegerOperator::GreaterThanOrEqual
    b[13] = 3; // AccountInfoAssertion::KnownOwner
    b[14] = 0; // KnownProgram::System
    b[15] = 0; // EquatableOperator::Equal
    return b;
  }

  it('decodes exact +52-byte (304 -> 356 msg / 369 -> 421 wire) Phantom Lighthouse AssertAccountInfoMulti and ComputeBudget pairs', () => {
    const memoBytes = new TextEncoder().encode('task:task-ios-devnet-1796744699381|corr:corr-ios-devnet-1796744699381');
    const baseMsg = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemTransferData(19_000_000n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemTransferData(1_000_000n) },
        { programIdIndex: 4, accountIndices: [0], data: memoBytes },
      ],
    });
    expect(baseMsg.length).toBe(304); // 1 + 64 + 304 = 369 wire bytes

    const lhMsg = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 3],
      accountKeys: [
        FEE_PAYER,
        HUMAN_WALLET,
        FEE_TREASURY,
        SOLANA_SYSTEM_PROGRAM_ID,
        SOLANA_MEMO_PROGRAM_ID,
        PHANTOM_LIGHTHOUSE_PROGRAM_ID,
      ],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemTransferData(19_000_000n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemTransferData(1_000_000n) },
        { programIdIndex: 4, accountIndices: [0], data: memoBytes },
        { programIdIndex: 5, accountIndices: [0], data: lhAssertAccountInfoMultiLamportsAndOwner(479_995_000n) },
      ],
    });
    expect(lhMsg.length).toBe(356); // 1 + 64 + 356 = 421 wire bytes (+52 bytes exact!)
    const parsedLh = parseSolanaTransactionMessage(lhMsg);
    expect(parsedLh.ok).toBe(true);
    if (parsedLh.ok) {
      expect(parsedLh.value.lighthouseAssertions).toEqual([
        { instructionIndex: 3, discriminator: 6, logLevel: 0, accounts: [FEE_PAYER], dataLength: 16 },
      ]);
      expect(parsedLh.value.writableAccounts).toEqual([FEE_PAYER, HUMAN_WALLET, FEE_TREASURY]);
    }

    const cbMsg = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 3],
      accountKeys: [
        FEE_PAYER,
        HUMAN_WALLET,
        FEE_TREASURY,
        SOLANA_SYSTEM_PROGRAM_ID,
        SOLANA_MEMO_PROGRAM_ID,
        SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
      ],
      instructions: [
        { programIdIndex: 5, accountIndices: [], data: cbSetCuLimit(200_000) },
        { programIdIndex: 5, accountIndices: [], data: cbSetCuPrice(1_000n) },
        { programIdIndex: 3, accountIndices: [0, 1], data: systemTransferData(19_000_000n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemTransferData(1_000_000n) },
        { programIdIndex: 4, accountIndices: [0], data: memoBytes },
      ],
    });
    expect(cbMsg.length).toBe(356); // 1 + 64 + 356 = 421 wire bytes (+52 bytes exact!)
    const parsedCb = parseSolanaTransactionMessage(cbMsg);
    expect(parsedCb.ok).toBe(true);
    if (parsedCb.ok) {
      expect(parsedCb.value.computeBudgetInstructions).toHaveLength(2);
      expect(parsedCb.value.estimatedPriorityFeeLamports).toBe(200n);
      expect(parsedCb.value.estimatedPriorityFeeLamports <= DEVNET_TX_MAX_PRIORITY_FEE_LAMPORTS).toBe(true);
    }
  });

  it('rejects Lighthouse MemoryWrite (0), MemoryClose (1), writable guardrail programs, and priority-fee drains', () => {
    for (const forbiddenDisc of [0, 1, 18]) {
      const badLh = buildMessageBytes({
        version: 'legacy',
        header: [1, 0, 3],
        accountKeys: [
          FEE_PAYER,
          HUMAN_WALLET,
          FEE_TREASURY,
          SOLANA_SYSTEM_PROGRAM_ID,
          SOLANA_MEMO_PROGRAM_ID,
          PHANTOM_LIGHTHOUSE_PROGRAM_ID,
        ],
        instructions: [
          { programIdIndex: 3, accountIndices: [0, 1], data: systemTransferData(950n) },
          { programIdIndex: 3, accountIndices: [0, 2], data: systemTransferData(50n) },
          { programIdIndex: 5, accountIndices: [0], data: new Uint8Array([forbiddenDisc, 0, 1, 0]) },
        ],
      });
      const r = parseSolanaTransactionMessage(badLh);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('UNSUPPORTED_LIGHTHOUSE_INSTRUCTION');
    }

    // Priority fee drain: 1,400,000 CU * 1,000,000 microLamports/CU = 1,400,000 lamports > 1,000,000 cap
    const drainCb = buildMessageBytes({
      version: 'legacy',
      header: [1, 0, 3],
      accountKeys: [
        FEE_PAYER,
        HUMAN_WALLET,
        FEE_TREASURY,
        SOLANA_SYSTEM_PROGRAM_ID,
        SOLANA_MEMO_PROGRAM_ID,
        SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
      ],
      instructions: [
        { programIdIndex: 5, accountIndices: [], data: cbSetCuLimit(1_400_000) },
        { programIdIndex: 5, accountIndices: [], data: cbSetCuPrice(1_000_000n) },
        { programIdIndex: 3, accountIndices: [0, 1], data: systemTransferData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemTransferData(50n) },
      ],
    });
    const rDrain = parseSolanaTransactionMessage(drainCb);
    expect(rDrain.ok).toBe(false);
    if (!rDrain.ok) expect(rDrain.code).toBe('COMPUTE_BUDGET_FEE_CAP_EXCEEDED');
  });
});
