import { describe, expect, it } from 'vitest';
import {
  DEVNET_TX_MAX_TTL_MS,
  PHANTOM_LIGHTHOUSE_PROGRAM_ID,
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MAINNET_GENESIS_HASH,
  SOLANA_MEMO_PROGRAM_ID,
  SOLANA_MEMO_V1_PROGRAM_ID,
  SOLANA_SYSTEM_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  U64_MAX,
  base58Decode,
  base58Encode,
  computeDevnetCanonicalSplit,
  encodeBase64,
  sha256HexSync,
  validateDevnetTxAssessmentDecision,
  type DevnetTxAssessmentRequest,
} from '@sentinel/contracts';
import { evaluateDevnetTxPolicy, type EvaluateDevnetTxPolicyInput } from '@sentinel/policy';

const BPF_UPGRADEABLE_LOADER_ID = 'BPFLoaderUpgradeab1e11111111111111111111111';

function makePubkey(seed: number): string {
  const b = new Uint8Array(32);
  for (let i = 0; i < 32; i++) b[i] = ((seed * 41 + i * 17 + 11) & 0xff) || 1;
  return base58Encode(b);
}

const FEE_PAYER = makePubkey(10);
const OTHER_SIGNER = makePubkey(11);
const HUMAN_WALLET = makePubkey(12);
const FEE_TREASURY = makePubkey(13);
const ATTACKER_WALLET = makePubkey(14);
const ALT_TABLE_KEY = makePubkey(15);
const RECENT_BLOCKHASH = makePubkey(99);
const NOW_MS = 1_796_675_000_000;
const utf8 = new TextEncoder();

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

function systemIxData(lamports: bigint, opcode = 2): Uint8Array {
  const buf = new Uint8Array(12);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, opcode, true);
  dv.setBigUint64(4, lamports, true);
  return buf;
}

interface RawIx {
  programIdIndex: number;
  accountIndices: number[];
  data: Uint8Array;
}

function buildSolanaMessage(opts: {
  version: 'legacy' | 0;
  header?: [number, number, number];
  accountKeys: string[];
  instructions: RawIx[];
  addressTableLookups?: Array<{ accountKey: string; writableIndexes: number[]; readonlyIndexes: number[] }>;
}): Uint8Array {
  const out: number[] = [];
  if (opts.version === 0) out.push(0x80);
  const [reqSigs, roSigned, roUnsigned] = opts.header ?? [1, 0, 1];
  out.push(reqSigs, roSigned, roUnsigned);
  out.push(...encodeCompactU16(opts.accountKeys.length));
  for (const k of opts.accountKeys) out.push(...base58Decode(k));
  out.push(...base58Decode(RECENT_BLOCKHASH));
  out.push(...encodeCompactU16(opts.instructions.length));
  for (const ix of opts.instructions) {
    out.push(ix.programIdIndex);
    out.push(...encodeCompactU16(ix.accountIndices.length));
    out.push(...ix.accountIndices);
    out.push(...encodeCompactU16(ix.data.length));
    out.push(...ix.data);
  }
  if (opts.version === 0) {
    const alts = opts.addressTableLookups ?? [];
    out.push(...encodeCompactU16(alts.length));
    for (const alt of alts) {
      out.push(...base58Decode(alt.accountKey));
      out.push(...encodeCompactU16(alt.writableIndexes.length));
      out.push(...alt.writableIndexes);
      out.push(...encodeCompactU16(alt.readonlyIndexes.length));
      out.push(...alt.readonlyIndexes);
    }
  }
  return Uint8Array.from(out);
}

function makeStandard95_5Case(opts: {
  version?: 'legacy' | 0;
  grossLamports?: bigint;
  memo?: string;
  memoProgramId?: string;
} = {}): EvaluateDevnetTxPolicyInput {
  const gross = opts.grossLamports ?? 1_000_000n;
  const split = computeDevnetCanonicalSplit({ grossLamports: gross, feePolicyMode: 'STANDARD_95_5' });
  const memoText = opts.memo ?? 'meku:task-100:corr-100';
  const memoProg = opts.memoProgramId ?? SOLANA_MEMO_PROGRAM_ID;

  const accountKeys =
    split.mekuFeeLamports > 0n
      ? [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, memoProg]
      : [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, memoProg];

  const sysIdx = accountKeys.indexOf(SOLANA_SYSTEM_PROGRAM_ID);
  const memoIdx = accountKeys.indexOf(memoProg);

  const instructions: RawIx[] = [
    { programIdIndex: sysIdx, accountIndices: [0, 1], data: systemIxData(split.humanLamports) },
  ];
  const expectedTransfers = [{ recipient: HUMAN_WALLET, lamports: split.humanLamports.toString() }];
  if (split.mekuFeeLamports > 0n) {
    instructions.push({ programIdIndex: sysIdx, accountIndices: [0, 2], data: systemIxData(split.mekuFeeLamports) });
    expectedTransfers.push({ recipient: FEE_TREASURY, lamports: split.mekuFeeLamports.toString() });
  }
  instructions.push({ programIdIndex: memoIdx, accountIndices: [], data: utf8.encode(memoText) });

  const msgBytes = buildSolanaMessage({
    version: opts.version ?? 'legacy',
    header: [1, 0, 2],
    accountKeys,
    instructions,
  });

  const request: DevnetTxAssessmentRequest = {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet',
    correlationId: 'corr-100',
    taskId: 'task-100',
    serializedMessageBase64: encodeBase64(msgBytes),
    txMessageSha256: sha256HexSync(msgBytes),
    feePayer: FEE_PAYER,
    expectedTransfers,
    grossLamports: split.grossLamports.toString(),
    humanLamports: split.humanLamports.toString(),
    mekuFeeLamports: split.mekuFeeLamports.toString(),
    feePolicyMode: 'STANDARD_95_5',
    expectedMemo: memoText,
    stopEpoch: 5,
    expiresAtMs: NOW_MS + 60_000,
  };

  return {
    request,
    observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
    nowMs: NOW_MS,
    killSwitchActive: false,
    activeStopEpoch: 5,
    policyRevision: 'devnet-tx-policy-v1',
    assessmentId: 'asmt-100',
    simulatedOk: true,
    simulationError: null,
  };
}

describe('evaluateDevnetTxPolicy — valid ALLOW paths', () => {
  it('ALLOWs valid 95/5 split (1 human transfer + 1 fee transfer + memo) in Legacy and Versioned v0 (0 ALTs)', () => {
    for (const version of ['legacy', 0] as const) {
      const input = makeStandard95_5Case({ version });
      const res = evaluateDevnetTxPolicy(input);
      expect(res.decision).toBe('ALLOW');
      expect(res.reasonCodes).toEqual([]);
      expect(res.coinGeckoUsed).toBe(false);
      expect(res.genesisHash).toBe(SOLANA_DEVNET_GENESIS_HASH);
      expect(res.cluster).toBe('devnet');
      expect(res.evaluatedAtMs).toBe(NOW_MS);
      expect(res.grossLamports).toBe('1000000');
      expect(res.humanLamports).toBe('950000');
      expect(res.mekuFeeLamports).toBe('50000');
      expect(validateDevnetTxAssessmentDecision(res).ok).toBe(true);
    }
  });

  it('ALLOWs valid DESIGNATED_ZERO_FEE_PILOT (1 transfer + memo, fee = 0)', () => {
    const memo = 'meku:pilot-zero-fee:task-200';
    const msgBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 2, accountIndices: [0, 1], data: systemIxData(500_000n) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode(memo) },
      ],
    });
    const res = evaluateDevnetTxPolicy({
      request: {
        schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
        cluster: 'devnet',
        correlationId: 'corr-200',
        taskId: 'task-200',
        serializedMessageBase64: encodeBase64(msgBytes),
        txMessageSha256: sha256HexSync(msgBytes),
        feePayer: FEE_PAYER,
        expectedTransfers: [{ recipient: HUMAN_WALLET, lamports: '500000' }],
        grossLamports: '500000',
        humanLamports: '500000',
        mekuFeeLamports: '0',
        feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
        pilotDesignationId: 'pilot-eternal-zero-fee-01',
        expectedMemo: memo,
        stopEpoch: 7,
        expiresAtMs: NOW_MS + DEVNET_TX_MAX_TTL_MS, // exact 300_000ms boundary
      },
      observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
      nowMs: NOW_MS,
      killSwitchActive: false,
      activeStopEpoch: 7,
      policyRevision: 'devnet-tx-policy-v1',
      simulatedOk: true,
    });
    expect(res.decision).toBe('ALLOW');
    expect(res.reasonCodes).toEqual([]);
    expect(res.coinGeckoUsed).toBe(false);
    expect(res.mekuFeeLamports).toBe('0');
    expect(res.humanLamports).toBe('500000');
  });

  it('ALLOWs human-favoring rounding edge cases (gross = 101 -> human 96, fee 5; gross = 19 -> human 19, fee 0; U64_MAX)', () => {
    const r101 = evaluateDevnetTxPolicy(makeStandard95_5Case({ grossLamports: 101n }));
    expect(r101.decision).toBe('ALLOW');
    expect(r101.humanLamports).toBe('96');
    expect(r101.mekuFeeLamports).toBe('5');

    const r19 = evaluateDevnetTxPolicy(makeStandard95_5Case({ grossLamports: 19n }));
    expect(r19.decision).toBe('ALLOW');
    expect(r19.humanLamports).toBe('19');
    expect(r19.mekuFeeLamports).toBe('0');

    const rMax = evaluateDevnetTxPolicy(makeStandard95_5Case({ grossLamports: U64_MAX }));
    expect(rMax.decision).toBe('ALLOW');
    expect(BigInt(rMax.humanLamports) + BigInt(rMax.mekuFeeLamports)).toBe(U64_MAX);
  });

  it('ALLOWs Memo v1 only when explicitly listed in allowedPrograms, and System-only tx without memo', () => {
    const v1Case = makeStandard95_5Case({ memoProgramId: SOLANA_MEMO_V1_PROGRAM_ID });
    // Default allowlist excludes Memo v1
    const deniedDefault = evaluateDevnetTxPolicy(v1Case);
    expect(deniedDefault.decision).toBe('DENY');
    expect(deniedDefault.reasonCodes).toEqual(['PROGRAM_NOT_ALLOWLISTED']);

    // Opting into Memo v1 explicitly allows it
    const allowedExplicit = evaluateDevnetTxPolicy({
      ...v1Case,
      request: {
        ...v1Case.request,
        allowedPrograms: [SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_V1_PROGRAM_ID],
      },
    });
    expect(allowedExplicit.decision).toBe('ALLOW');

    // System-only tx with allowedPrograms: [SystemProgram] and no memo
    const sysOnlyBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(95n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(5n) },
      ],
    });
    const sysOnlyRes = evaluateDevnetTxPolicy({
      request: {
        schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
        cluster: 'devnet',
        correlationId: 'corr-sys',
        taskId: 'task-sys',
        serializedMessageBase64: encodeBase64(sysOnlyBytes),
        txMessageSha256: sha256HexSync(sysOnlyBytes),
        feePayer: FEE_PAYER,
        expectedTransfers: [
          { recipient: HUMAN_WALLET, lamports: '95' },
          { recipient: FEE_TREASURY, lamports: '5' },
        ],
        grossLamports: '100',
        humanLamports: '95',
        mekuFeeLamports: '5',
        feePolicyMode: 'STANDARD_95_5',
        allowedPrograms: [SOLANA_SYSTEM_PROGRAM_ID],
        stopEpoch: 5,
        expiresAtMs: NOW_MS + 10_000,
      },
      observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
      nowMs: NOW_MS,
      killSwitchActive: false,
      activeStopEpoch: 5,
      policyRevision: 'devnet-tx-policy-v1',
    });
    expect(sysOnlyRes.decision).toBe('ALLOW');
  });
});

describe('evaluateDevnetTxPolicy — adversarial fail-closed DENY checks', () => {
  it('DENYs rounding abuse (gross = 101 -> fee = 6, human = 95) with SPLIT_POLICY_VIOLATION', () => {
    const msgBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(95n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(6n) },
      ],
    });
    const res = evaluateDevnetTxPolicy({
      request: {
        schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
        cluster: 'devnet',
        correlationId: 'corr-round',
        taskId: 'task-round',
        serializedMessageBase64: encodeBase64(msgBytes),
        txMessageSha256: sha256HexSync(msgBytes),
        feePayer: FEE_PAYER,
        expectedTransfers: [
          { recipient: HUMAN_WALLET, lamports: '95' },
          { recipient: FEE_TREASURY, lamports: '6' },
        ],
        grossLamports: '101',
        humanLamports: '95',
        mekuFeeLamports: '6',
        feePolicyMode: 'STANDARD_95_5',
        stopEpoch: 5,
        expiresAtMs: NOW_MS + 30_000,
      },
      observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
      nowMs: NOW_MS,
      killSwitchActive: false,
      activeStopEpoch: 5,
      policyRevision: 'devnet-tx-policy-v1',
      simulatedOk: true,
    });
    expect(res.decision).toBe('DENY');
    expect(res.reasonCodes).toEqual(['SPLIT_POLICY_VIOLATION']);
  });

  it('DENYs DESIGNATED_ZERO_FEE_PILOT without pilotDesignationId and transfer-splitting evasion', () => {
    const base = makeStandard95_5Case({ grossLamports: 100n });
    // Transfer-splitting attack: claims 95/5 in metadata, but puts [50, 50] in transfers
    const splitEvadeMsg = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(50n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
      ],
    });
    const rEvade = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(splitEvadeMsg),
        txMessageSha256: sha256HexSync(splitEvadeMsg),
        expectedTransfers: [
          { recipient: HUMAN_WALLET, lamports: '50' },
          { recipient: FEE_TREASURY, lamports: '50' },
        ],
        expectedMemo: undefined,
      },
    });
    expect(rEvade.decision).toBe('DENY');
    expect(rEvade.reasonCodes).toEqual(['SPLIT_POLICY_VIOLATION']);

    // Missing pilotDesignationId under DESIGNATED_ZERO_FEE_PILOT
    const pilotMsg = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 1],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [{ programIdIndex: 2, accountIndices: [0, 1], data: systemIxData(100n) }],
    });
    const rNoPilot = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(pilotMsg),
        txMessageSha256: sha256HexSync(pilotMsg),
        expectedTransfers: [{ recipient: HUMAN_WALLET, lamports: '100' }],
        grossLamports: '100',
        humanLamports: '100',
        mekuFeeLamports: '0',
        feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
        expectedMemo: undefined,
      },
    });
    expect(rNoPilot.decision).toBe('DENY');
    expect(rNoPilot.reasonCodes).toEqual(['SPLIT_POLICY_VIOLATION']);
  });

  it('DENYs mainnet genesis hash and cluster: "mainnet-beta" with NON_DEVNET_CLUSTER_FORBIDDEN', () => {
    const base = makeStandard95_5Case();
    const rMainnetHash = evaluateDevnetTxPolicy({ ...base, observedGenesisHash: SOLANA_MAINNET_GENESIS_HASH });
    expect(rMainnetHash.decision).toBe('DENY');
    expect(rMainnetHash.reasonCodes).toEqual(['NON_DEVNET_CLUSTER_FORBIDDEN']);

    const rMainnetCluster = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, cluster: 'mainnet-beta' as unknown as 'devnet' },
    });
    expect(rMainnetCluster.decision).toBe('DENY');
    expect(rMainnetCluster.reasonCodes).toEqual(['NON_DEVNET_CLUSTER_FORBIDDEN']);
  });

  it('DENYs 1-bit txMessageSha256 tamper with TX_MESSAGE_HASH_MISMATCH', () => {
    const base = makeStandard95_5Case();
    const orig = base.request.txMessageSha256;
    const flippedNibble = (parseInt(orig[0]!, 16) ^ 1).toString(16);
    const tamperedHash = flippedNibble + orig.slice(1);
    const res = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, txMessageSha256: tamperedHash },
    });
    expect(res.decision).toBe('DENY');
    expect(res.reasonCodes).toEqual(['TX_MESSAGE_HASH_MISMATCH']);
  });

  it('DENYs extra hidden drain transfer instruction with TRANSFER_INTENT_MISMATCH', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000_000n });
    const drainBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, ATTACKER_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 4, accountIndices: [0, 1], data: systemIxData(950_000n) },
        { programIdIndex: 4, accountIndices: [0, 2], data: systemIxData(50_000n) },
        { programIdIndex: 4, accountIndices: [0, 3], data: systemIxData(10_000_000n) }, // hidden drain!
        { programIdIndex: 5, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const res = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(drainBytes),
        txMessageSha256: sha256HexSync(drainBytes),
      },
    });
    expect(res.decision).toBe('DENY');
    expect(res.reasonCodes).toEqual(['TRANSFER_INTENT_MISMATCH']);
  });

  it('DENYs non-allowlisted SPL Token and BPF Loader programs (even if smuggled in allowedPrograms)', () => {
    for (const badProgram of [SPL_TOKEN_PROGRAM_ID, BPF_UPGRADEABLE_LOADER_ID]) {
      const base = makeStandard95_5Case({ grossLamports: 1_000n });
      const msgBytes = buildSolanaMessage({
        version: 'legacy',
        header: [1, 0, 3],
        accountKeys: [
          FEE_PAYER,
          HUMAN_WALLET,
          FEE_TREASURY,
          SOLANA_SYSTEM_PROGRAM_ID,
          SOLANA_MEMO_PROGRAM_ID,
          badProgram,
        ],
        instructions: [
          { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950n) },
          { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
          { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
          { programIdIndex: 5, accountIndices: [0, 1], data: new Uint8Array([1, 2, 3, 4]) },
        ],
      });
      const rDefault = evaluateDevnetTxPolicy({
        ...base,
        request: {
          ...base.request,
          serializedMessageBase64: encodeBase64(msgBytes),
          txMessageSha256: sha256HexSync(msgBytes),
        },
      });
      expect(rDefault.decision).toBe('DENY');
      expect(rDefault.reasonCodes).toEqual(['PROGRAM_NOT_ALLOWLISTED']);

      // Attempting to widen allowedPrograms to include badProgram still fails closed!
      const rWidened = evaluateDevnetTxPolicy({
        ...base,
        request: {
          ...base.request,
          serializedMessageBase64: encodeBase64(msgBytes),
          txMessageSha256: sha256HexSync(msgBytes),
          allowedPrograms: [SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID, badProgram],
        },
      });
      expect(rWidened.decision).toBe('DENY');
      expect(rWidened.reasonCodes).toEqual(['PROGRAM_NOT_ALLOWLISTED']);
    }
  });

  it('DENYs Versioned v0 ALT smuggling with MALFORMED_OR_UNSUPPORTED_TX_MESSAGE', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000n });
    const altBytes = buildSolanaMessage({
      version: 0,
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
      addressTableLookups: [{ accountKey: ALT_TABLE_KEY, writableIndexes: [0], readonlyIndexes: [1] }],
    });
    const res = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(altBytes),
        txMessageSha256: sha256HexSync(altBytes),
      },
    });
    expect(res.decision).toBe('DENY');
    expect(res.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);
  });

  it('DENYs System Assign opcode (opcode = 1) with MALFORMED_OR_UNSUPPORTED_TX_MESSAGE', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000n });
    const assignBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 3, accountIndices: [0], data: systemIxData(0n, 1) }, // System Assign!
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const res = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(assignBytes),
        txMessageSha256: sha256HexSync(assignBytes),
      },
    });
    expect(res.decision).toBe('DENY');
    expect(res.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);
  });

  it('DENYs feePayer mismatch and transfer source != feePayer with FEE_PAYER_MISMATCH', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000n });
    const wrongFeePayer = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, feePayer: OTHER_SIGNER },
    });
    expect(wrongFeePayer.decision).toBe('DENY');
    expect(wrongFeePayer.reasonCodes).toEqual(['FEE_PAYER_MISMATCH']);

    const foreignFromBytes = buildSolanaMessage({
      version: 'legacy',
      header: [2, 0, 2],
      accountKeys: [FEE_PAYER, OTHER_SIGNER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 4, accountIndices: [1, 2], data: systemIxData(950n) }, // from = OTHER_SIGNER != FEE_PAYER
        { programIdIndex: 4, accountIndices: [0, 3], data: systemIxData(50n) },
        { programIdIndex: 5, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rForeignFrom = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(foreignFromBytes),
        txMessageSha256: sha256HexSync(foreignFromBytes),
      },
    });
    expect(rForeignFrom.decision).toBe('DENY');
    expect(rForeignFrom.reasonCodes).toEqual(['FEE_PAYER_MISMATCH']);
  });

  it('DENYs memo mismatch and forged duplicate memo instruction with MEMO_MISMATCH', () => {
    const base = makeStandard95_5Case();
    const rWrongMemo = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, expectedMemo: 'meku:different-memo' },
    });
    expect(rWrongMemo.decision).toBe('DENY');
    expect(rWrongMemo.reasonCodes).toEqual(['MEMO_MISMATCH']);

    const doubleMemoBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950_000n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50_000n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode('forged-extra-memo') },
      ],
    });
    const rDoubleMemo = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(doubleMemoBytes),
        txMessageSha256: sha256HexSync(doubleMemoBytes),
      },
    });
    expect(rDoubleMemo.decision).toBe('DENY');
    expect(rDoubleMemo.reasonCodes).toEqual(['MEMO_MISMATCH']);
  });

  it('DENYs stale stopEpoch, expired expiresAtMs, excessive TTL (>300_000ms), killSwitchActive, and simulation failure', () => {
    const base = makeStandard95_5Case();

    const rStaleEpoch = evaluateDevnetTxPolicy({ ...base, activeStopEpoch: 6 });
    expect(rStaleEpoch.decision).toBe('DENY');
    expect(rStaleEpoch.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    expect(rStaleEpoch.stopEpoch).toBe(6);

    // M2: spoofed future stopEpoch must be DENIED and decision.stopEpoch bound strictly to activeStopEpoch
    const rFutureEpoch = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, stopEpoch: 99 },
      activeStopEpoch: 5,
    });
    expect(rFutureEpoch.decision).toBe('DENY');
    expect(rFutureEpoch.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    expect(rFutureEpoch.stopEpoch).toBe(5);

    const rExpiredExact = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, expiresAtMs: NOW_MS },
    });
    expect(rExpiredExact.decision).toBe('DENY');
    expect(rExpiredExact.reasonCodes).toEqual(['ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED']);

    const rExpiredPast = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, expiresAtMs: NOW_MS - 1 },
    });
    expect(rExpiredPast.decision).toBe('DENY');
    expect(rExpiredPast.reasonCodes).toEqual(['ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED']);

    const rExcessTtl = evaluateDevnetTxPolicy({
      ...base,
      request: { ...base.request, expiresAtMs: NOW_MS + DEVNET_TX_MAX_TTL_MS + 1 },
    });
    expect(rExcessTtl.decision).toBe('DENY');
    expect(rExcessTtl.reasonCodes).toEqual(['ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED']);

    const rKill = evaluateDevnetTxPolicy({ ...base, killSwitchActive: true });
    expect(rKill.decision).toBe('DENY');
    expect(rKill.reasonCodes).toEqual(['KILL_SWITCH_ACTIVE']);

    const rSimFalse = evaluateDevnetTxPolicy({ ...base, simulatedOk: false, simulationError: 'InsufficientFundsForRent' });
    expect(rSimFalse.decision).toBe('DENY');
    expect(rSimFalse.reasonCodes).toEqual(['DEVNET_SIMULATION_FAILED']);

    const rSimErrContradiction = evaluateDevnetTxPolicy({ ...base, simulatedOk: true, simulationError: 'InstructionError' });
    expect(rSimErrContradiction.decision).toBe('DENY');
    expect(rSimErrContradiction.reasonCodes).toEqual(['DEVNET_SIMULATION_FAILED']);
  });

  it('fails closed deterministically on hostile/null/malformed inputs without throwing or echoing hostile strings', () => {
    const hostile = evaluateDevnetTxPolicy({
      request: {
        schemaVersion: 'bad',
        cluster: 'mainnet-beta',
        correlationId: '<script>alert(1)</script>',
        taskId: 'bad\ntask',
        serializedMessageBase64: '!!!not-base64!!!',
        txMessageSha256: 'not-a-hash',
        feePayer: 'bad',
        expectedTransfers: [],
        grossLamports: '0',
        humanLamports: '0',
        mekuFeeLamports: '0',
        feePolicyMode: 'FREE_FOR_ALL',
        stopEpoch: -1,
        expiresAtMs: -1,
        extraHostileField: 'boom',
      } as unknown as DevnetTxAssessmentRequest,
      observedGenesisHash: SOLANA_MAINNET_GENESIS_HASH,
      nowMs: NOW_MS,
      killSwitchActive: true,
      activeStopEpoch: 1,
      policyRevision: '<bad>',
      simulatedOk: false,
    });
    expect(hostile.decision).toBe('DENY');
    expect(hostile.coinGeckoUsed).toBe(false);
    expect(hostile.correlationId).toBe('');
    expect(hostile.taskId).toBe('');
    expect(hostile.policyRevision).toBe('');
    expect(hostile.reasonCodes).toContain('KILL_SWITCH_ACTIVE');
    expect(hostile.reasonCodes).toContain('NON_DEVNET_CLUSTER_FORBIDDEN');
    expect(hostile.reasonCodes).toContain('INVALID_ASSESSMENT_REQUEST');
    expect(hostile.reasonCodes).toContain('DEVNET_SIMULATION_FAILED');

    const nullish = evaluateDevnetTxPolicy(null as unknown as EvaluateDevnetTxPolicyInput);
    expect(nullish.decision).toBe('DENY');
    expect(nullish.coinGeckoUsed).toBe(false);
    expect(nullish.reasonCodes.length).toBeGreaterThan(0);
  });

  it('DENYs recipient swap, lamports tamper, trailing garbage byte, and oversized 1233-byte message; never mutates frozen input', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000n });

    // Recipient swap in wire bytes
    const swapBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, ATTACKER_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rSwap = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(swapBytes),
        txMessageSha256: sha256HexSync(swapBytes),
      },
    });
    expect(rSwap.decision).toBe('DENY');
    expect(rSwap.reasonCodes).toEqual(['TRANSFER_INTENT_MISMATCH']);

    // Lamports tamper in wire bytes (949 instead of 950)
    const tamperAmtBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(949n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rTamperAmt = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(tamperAmtBytes),
        txMessageSha256: sha256HexSync(tamperAmtBytes),
      },
    });
    expect(rTamperAmt.decision).toBe('DENY');
    expect(rTamperAmt.reasonCodes).toEqual(['TRANSFER_INTENT_MISMATCH']);

    // Trailing garbage byte with matching sha256
    const rawOk = Uint8Array.from(atob(base.request.serializedMessageBase64), (c) => c.charCodeAt(0));
    const withTrail = new Uint8Array(rawOk.length + 1);
    withTrail.set(rawOk, 0);
    withTrail[rawOk.length] = 0x42;
    const rTrail = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(withTrail),
        txMessageSha256: sha256HexSync(withTrail),
      },
    });
    expect(rTrail.decision).toBe('DENY');
    expect(rTrail.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);

    // Oversized 1233-byte message with matching sha256
    const oversized = new Uint8Array(1233);
    oversized.set(rawOk, 0);
    const rOver = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(oversized),
        txMessageSha256: sha256HexSync(oversized),
      },
    });
    expect(rOver.decision).toBe('DENY');
    expect(rOver.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);

    // Immutability & determinism check on deeply frozen input
    const frozenInput = Object.freeze({
      ...base,
      request: Object.freeze({
        ...base.request,
        expectedTransfers: Object.freeze(base.request.expectedTransfers.map((t) => Object.freeze({ ...t }))) as unknown as DevnetTxAssessmentRequest['expectedTransfers'],
      }),
    });
    const d1 = evaluateDevnetTxPolicy(frozenInput);
    const d2 = evaluateDevnetTxPolicy(frozenInput);
    expect(d1).toEqual(d2);
    expect(d1.decision).toBe('ALLOW');
  });

  it('H1: DENYs self-transfer (to === feePayer) and duplicate-recipient collapse', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000n });

    // 1. Wire-level self-transfer (from = feePayer, to = feePayer) + matching expectedTransfers
    const selfWireBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 2, accountIndices: [0, 0], data: systemIxData(950n) },
        { programIdIndex: 2, accountIndices: [0, 1], data: systemIxData(50n) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rSelfWire = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(selfWireBytes),
        txMessageSha256: sha256HexSync(selfWireBytes),
        expectedTransfers: [
          { recipient: FEE_PAYER, lamports: '950' },
          { recipient: FEE_TREASURY, lamports: '50' },
        ],
      },
    });
    expect(rSelfWire.decision).toBe('DENY');
    expect(rSelfWire.reasonCodes).toContain('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
    expect(rSelfWire.reasonCodes).toContain('TRANSFER_INTENT_MISMATCH');

    // 2. Non-wire-self transfer whose destination is feePayer (from = OTHER_SIGNER, to = FEE_PAYER)
    const toFeePayerBytes = buildSolanaMessage({
      version: 'legacy',
      header: [2, 0, 2],
      accountKeys: [FEE_PAYER, OTHER_SIGNER, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [1, 0], data: systemIxData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rToFeePayer = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(toFeePayerBytes),
        txMessageSha256: sha256HexSync(toFeePayerBytes),
        expectedTransfers: [
          { recipient: FEE_PAYER, lamports: '950' },
          { recipient: FEE_TREASURY, lamports: '50' },
        ],
      },
    });
    expect(rToFeePayer.decision).toBe('DENY');
    expect(rToFeePayer.reasonCodes).toContain('FEE_PAYER_MISMATCH');
    expect(rToFeePayer.reasonCodes).toContain('TRANSFER_INTENT_MISMATCH');

    // 3. Duplicate-recipient collapse under STANDARD_95_5 (both human & fee transfers sent to HUMAN_WALLET)
    const dupRecipBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 2, accountIndices: [0, 1], data: systemIxData(950n) },
        { programIdIndex: 2, accountIndices: [0, 1], data: systemIxData(50n) },
        { programIdIndex: 3, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rDupRecip = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(dupRecipBytes),
        txMessageSha256: sha256HexSync(dupRecipBytes),
        expectedTransfers: [
          { recipient: HUMAN_WALLET, lamports: '950' },
          { recipient: HUMAN_WALLET, lamports: '50' },
        ],
      },
    });
    expect(rDupRecip.decision).toBe('DENY');
    expect(rDupRecip.reasonCodes).toContain('TRANSFER_INTENT_MISMATCH');
    expect(rDupRecip.reasonCodes).toContain('SPLIT_POLICY_VIOLATION');

    // 4. Duplicate recipient with differing amounts under DESIGNATED_ZERO_FEE_PILOT
    const rDupPilot = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(dupRecipBytes),
        txMessageSha256: sha256HexSync(dupRecipBytes),
        expectedTransfers: [
          { recipient: HUMAN_WALLET, lamports: '950' },
          { recipient: HUMAN_WALLET, lamports: '50' },
        ],
        grossLamports: '1000',
        humanLamports: '1000',
        mekuFeeLamports: '0',
        feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
        pilotDesignationId: 'pilot-dup-test',
      },
    });
    expect(rDupPilot.decision).toBe('DENY');
    expect(rDupPilot.reasonCodes).toContain('TRANSFER_INTENT_MISMATCH');
    expect(rDupPilot.reasonCodes).toContain('SPLIT_POLICY_VIOLATION');
  });

  it('M1: DENYs wire-header privilege violations (program as signer, unsigned/readonly source, readonly destination)', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000n });

    // Program ID placed in signer range (header [2, 1, 1]: idx 1 is required signer)
    const progSignerBytes = buildSolanaMessage({
      version: 'legacy',
      header: [2, 1, 1],
      accountKeys: [FEE_PAYER, SOLANA_SYSTEM_PROGRAM_ID, HUMAN_WALLET, FEE_TREASURY, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 1, accountIndices: [0, 2], data: systemIxData(950n) },
        { programIdIndex: 1, accountIndices: [0, 3], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rProgSigner = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(progSignerBytes),
        txMessageSha256: sha256HexSync(progSignerBytes),
      },
    });
    expect(rProgSigner.decision).toBe('DENY');
    expect(rProgSigner.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);

    // Recipient placed in readonly unsigned range (header [1, 0, 3]: idx 2=FEE_TREASURY is readonly!)
    const roDestBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 3],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rRoDest = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(roDestBytes),
        txMessageSha256: sha256HexSync(roDestBytes),
      },
    });
    expect(rRoDest.decision).toBe('DENY');
    expect(rRoDest.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);

    // Transfer source is unsigned (header [1, 0, 2]: idx 1=OTHER_SIGNER is unsigned)
    const unsignedSrcBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, OTHER_SIGNER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 4, accountIndices: [1, 2], data: systemIxData(950n) },
        { programIdIndex: 4, accountIndices: [0, 3], data: systemIxData(50n) },
        { programIdIndex: 5, accountIndices: [], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rUnsignedSrc = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(unsignedSrcBytes),
        txMessageSha256: sha256HexSync(unsignedSrcBytes),
      },
    });
    expect(rUnsignedSrc.decision).toBe('DENY');
    expect(rUnsignedSrc.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);
  });

  it('L1: DENYs unrequested memo when expectedMemo is omitted, oversized >566B memo, and NUL-byte memo', () => {
    const base = makeStandard95_5Case({ grossLamports: 1_000n });

    // Unrequested memo smuggled into a tx where expectedMemo is undefined
    const rUnrequested = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        expectedMemo: undefined,
      },
    });
    expect(rUnrequested.decision).toBe('DENY');
    expect(rUnrequested.reasonCodes).toEqual(['MEMO_MISMATCH']);

    // Oversized 567-byte memo in wire message
    const overMemo = 'z'.repeat(567);
    const overMemoBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode(overMemo) },
      ],
    });
    const rOverMemo = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(overMemoBytes),
        txMessageSha256: sha256HexSync(overMemoBytes),
        expectedMemo: undefined,
      },
    });
    expect(rOverMemo.decision).toBe('DENY');
    expect(rOverMemo.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);

    // NUL-byte memo in wire message
    const nulMemoBytes = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 2],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(950n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(50n) },
        { programIdIndex: 4, accountIndices: [], data: utf8.encode('meku:task\0hidden') },
      ],
    });
    const rNulMemo = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(nulMemoBytes),
        txMessageSha256: sha256HexSync(nulMemoBytes),
        expectedMemo: undefined,
      },
    });
    expect(rNulMemo.decision).toBe('DENY');
    expect(rNulMemo.reasonCodes).toEqual(['MALFORMED_OR_UNSUPPORTED_TX_MESSAGE']);
  });

  it('V34: ALLOWs bounded +52-byte Phantom Lighthouse & ComputeBudget guardrails ONLY when allowlisted and DENYs privilege/fee/mutation abuses', () => {
    const base = makeStandard95_5Case({ grossLamports: 20_000_000n });
    const lhData = new Uint8Array(16);
    lhData[0] = 6; // AssertAccountInfoMulti
    lhData[1] = 0;
    lhData[2] = 2;
    lhData[3] = 0;
    new DataView(lhData.buffer).setBigUint64(4, 479_995_000n, true);
    lhData[12] = 4;
    lhData[13] = 3;

    const lhMsgBytes = buildSolanaMessage({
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
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(19_000_000n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(1_000_000n) },
        { programIdIndex: 4, accountIndices: [0], data: utf8.encode(base.request.expectedMemo!) },
        { programIdIndex: 5, accountIndices: [0], data: lhData },
      ],
    });

    // Without PHANTOM_LIGHTHOUSE_PROGRAM_ID in allowedPrograms -> DENY PROGRAM_NOT_ALLOWLISTED
    const rLhDefault = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(lhMsgBytes),
        txMessageSha256: sha256HexSync(lhMsgBytes),
      },
    });
    expect(rLhDefault.decision).toBe('DENY');
    expect(rLhDefault.reasonCodes).toEqual(['PROGRAM_NOT_ALLOWLISTED']);

    // With PHANTOM_LIGHTHOUSE_PROGRAM_ID in allowedPrograms -> ALLOW
    const rLhAllow = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(lhMsgBytes),
        txMessageSha256: sha256HexSync(lhMsgBytes),
        allowedPrograms: [SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID, PHANTOM_LIGHTHOUSE_PROGRAM_ID],
      },
    });
    expect(rLhAllow.decision).toBe('ALLOW');
    expect(rLhAllow.reasonCodes).toEqual([]);

    // Extra writable account smuggled alongside Lighthouse assertion -> DENY TRANSFER_INTENT_MISMATCH
    const smuggledWritableMsg = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 3], // idx 3 = ATTACKER_WALLET is writable!
      accountKeys: [
        FEE_PAYER,
        HUMAN_WALLET,
        FEE_TREASURY,
        ATTACKER_WALLET,
        SOLANA_SYSTEM_PROGRAM_ID,
        SOLANA_MEMO_PROGRAM_ID,
        PHANTOM_LIGHTHOUSE_PROGRAM_ID,
      ],
      instructions: [
        { programIdIndex: 4, accountIndices: [0, 1], data: systemIxData(19_000_000n) },
        { programIdIndex: 4, accountIndices: [0, 2], data: systemIxData(1_000_000n) },
        { programIdIndex: 5, accountIndices: [0], data: utf8.encode(base.request.expectedMemo!) },
        { programIdIndex: 6, accountIndices: [3], data: lhData },
      ],
    });
    const rSmuggled = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(smuggledWritableMsg),
        txMessageSha256: sha256HexSync(smuggledWritableMsg),
        allowedPrograms: [SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID, PHANTOM_LIGHTHOUSE_PROGRAM_ID],
      },
    });
    expect(rSmuggled.decision).toBe('DENY');
    expect(rSmuggled.reasonCodes).toEqual(['TRANSFER_INTENT_MISMATCH']);

    // ComputeBudget bounded pair + Versioned v0 (0 ALTs) -> ALLOW
    const cbLimit = new Uint8Array(5);
    cbLimit[0] = 2;
    new DataView(cbLimit.buffer).setUint32(1, 200_000, true);
    const cbPrice = new Uint8Array(9);
    cbPrice[0] = 3;
    new DataView(cbPrice.buffer).setBigUint64(1, 2_500n, true);

    const v0CbLhMsg = buildSolanaMessage({
      version: 0,
      header: [1, 0, 4],
      accountKeys: [
        FEE_PAYER,
        HUMAN_WALLET,
        FEE_TREASURY,
        SOLANA_SYSTEM_PROGRAM_ID,
        SOLANA_MEMO_PROGRAM_ID,
        SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
        PHANTOM_LIGHTHOUSE_PROGRAM_ID,
      ],
      instructions: [
        { programIdIndex: 5, accountIndices: [], data: cbLimit },
        { programIdIndex: 5, accountIndices: [], data: cbPrice },
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(19_000_000n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(1_000_000n) },
        { programIdIndex: 4, accountIndices: [0], data: utf8.encode(base.request.expectedMemo!) },
        { programIdIndex: 6, accountIndices: [0], data: lhData },
      ],
      addressTableLookups: [],
    });
    const rV0Allow = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(v0CbLhMsg),
        txMessageSha256: sha256HexSync(v0CbLhMsg),
        allowedPrograms: [
          SOLANA_SYSTEM_PROGRAM_ID,
          SOLANA_MEMO_PROGRAM_ID,
          SOLANA_COMPUTE_BUDGET_PROGRAM_ID,
          PHANTOM_LIGHTHOUSE_PROGRAM_ID,
        ],
      },
    });
    expect(rV0Allow.decision).toBe('ALLOW');
    expect(rV0Allow.reasonCodes).toEqual([]);

    // [HIGH-01] Even WITHOUT guardrail instructions, co-signer headers [2, 0, *], unapproved writable/readonly
    // third-party static accounts, writable System/Memo program keys, 0-byte Memo, and Lighthouse disc=16 MUST DENY!
    const coSignerNoGuardrailMsg = buildSolanaMessage({
      version: 'legacy',
      header: [2, 0, 2],
      accountKeys: [FEE_PAYER, OTHER_SIGNER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 4, accountIndices: [0, 2], data: systemIxData(19_000_000n) },
        { programIdIndex: 4, accountIndices: [0, 3], data: systemIxData(1_000_000n) },
        { programIdIndex: 5, accountIndices: [0], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rCoSigner = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(coSignerNoGuardrailMsg),
        txMessageSha256: sha256HexSync(coSignerNoGuardrailMsg),
      },
    });
    expect(rCoSigner.decision).toBe('DENY');
    expect(rCoSigner.reasonCodes).toEqual(['FEE_PAYER_MISMATCH']);

    const extraReadonlyNoGuardrailMsg = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 3],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, ATTACKER_WALLET, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID],
      instructions: [
        { programIdIndex: 4, accountIndices: [0, 1], data: systemIxData(19_000_000n) },
        { programIdIndex: 4, accountIndices: [0, 2], data: systemIxData(1_000_000n) },
        { programIdIndex: 5, accountIndices: [0], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rExtraReadonly = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(extraReadonlyNoGuardrailMsg),
        txMessageSha256: sha256HexSync(extraReadonlyNoGuardrailMsg),
      },
    });
    expect(rExtraReadonly.decision).toBe('DENY');
    expect(rExtraReadonly.reasonCodes).toEqual(['TRANSFER_INTENT_MISMATCH']);

    const writableMemoProgMsg = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 1], // MemoProgram at index 3 is marked writable!
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_MEMO_PROGRAM_ID, SOLANA_SYSTEM_PROGRAM_ID],
      instructions: [
        { programIdIndex: 4, accountIndices: [0, 1], data: systemIxData(19_000_000n) },
        { programIdIndex: 4, accountIndices: [0, 2], data: systemIxData(1_000_000n) },
        { programIdIndex: 3, accountIndices: [0], data: utf8.encode(base.request.expectedMemo!) },
      ],
    });
    const rWritableMemoProg = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(writableMemoProgMsg),
        txMessageSha256: sha256HexSync(writableMemoProgMsg),
      },
    });
    expect(rWritableMemoProg.decision).toBe('DENY');
    expect(rWritableMemoProg.reasonCodes).toContain('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');

    const disc16LhMsg = buildSolanaMessage({
      version: 'legacy',
      header: [1, 0, 3],
      accountKeys: [FEE_PAYER, HUMAN_WALLET, FEE_TREASURY, SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID, PHANTOM_LIGHTHOUSE_PROGRAM_ID],
      instructions: [
        { programIdIndex: 3, accountIndices: [0, 1], data: systemIxData(19_000_000n) },
        { programIdIndex: 3, accountIndices: [0, 2], data: systemIxData(1_000_000n) },
        { programIdIndex: 4, accountIndices: [0], data: utf8.encode(base.request.expectedMemo!) },
        { programIdIndex: 5, accountIndices: [0], data: new Uint8Array([16, 0, 1, 2]) },
      ],
    });
    const rDisc16 = evaluateDevnetTxPolicy({
      ...base,
      request: {
        ...base.request,
        serializedMessageBase64: encodeBase64(disc16LhMsg),
        txMessageSha256: sha256HexSync(disc16LhMsg),
        allowedPrograms: [SOLANA_SYSTEM_PROGRAM_ID, SOLANA_MEMO_PROGRAM_ID, PHANTOM_LIGHTHOUSE_PROGRAM_ID],
      },
    });
    expect(rDisc16.decision).toBe('DENY');
    expect(rDisc16.reasonCodes).toContain('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
  });
});
