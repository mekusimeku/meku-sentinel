/**
 * Deterministic fail-closed Solana devnet serialized transaction assessment policy.
 *
 * Pure: no network, no model, no storage, no wall clock (time is injected via `nowMs`),
 * no CoinGecko calls (`coinGeckoUsed: false` always), and exact BigInt integer arithmetic only.
 * Never mutates inputs; never throws on untrusted/malformed requests — every violation fails closed as DENY.
 */
import {
  DEVNET_TX_DEFAULT_ALLOWED_PROGRAMS,
  DEVNET_TX_ID_RE,
  DEVNET_TX_MAX_TTL_MS,
  DEVNET_TX_PERMITTED_PROGRAMS,
  DEVNET_TX_REASON_CODES,
  HASH_RE,
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_SYSVAR_CLOCK_ID,
  SOLANA_SYSVAR_RENT_ID,
  computeDevnetCanonicalSplit,
  decodeBase64Strict,
  isPlainObject,
  isSolanaAddress,
  isValidDevnetMemo,
  parseLamportsU64,
  parseSolanaTransactionMessage,
  sha256HexSync,
  timingSafeEqual,
  type DevnetCanonicalSplit,
  type DevnetTxAssessmentDecision,
  type DevnetTxAssessmentRequest,
  type DevnetTxFeePolicyMode,
  type DevnetTxReasonCode,
  type ParsedSolanaTransactionMessage,
} from '@sentinel/contracts';

export interface EvaluateDevnetTxPolicyInput {
  request: DevnetTxAssessmentRequest;
  observedGenesisHash: string;
  nowMs: number;
  killSwitchActive: boolean;
  activeStopEpoch: number;
  policyRevision: string;
  assessmentId?: string;
  simulatedOk?: boolean;
  simulationError?: string | null;
}

const REASON_ORDER: ReadonlyMap<DevnetTxReasonCode, number> = new Map(
  DEVNET_TX_REASON_CODES.map((code, idx) => [code, idx] as const),
);

const PERMITTED_PROGRAMS: ReadonlySet<string> = new Set(DEVNET_TX_PERMITTED_PROGRAMS);

const ALLOWED_REQUEST_KEYS: ReadonlySet<string> = new Set([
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
  'pilotDesignationId',
  'expectedMemo',
  'allowedPrograms',
  'stopEpoch',
  'expiresAtMs',
]);

const MAX_EXPECTED_TRANSFERS = 16;
const POLICY_REVISION_RE = /^[A-Za-z0-9._:/+-]{1,128}$/;

interface ParsedExpectedTransfer {
  recipient: string;
  lamports: bigint;
}

function parseExpectedTransfers(raw: unknown): ParsedExpectedTransfer[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EXPECTED_TRANSFERS) return null;
  const out: ParsedExpectedTransfer[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    const keys = Object.keys(item);
    if (keys.length !== 2 || !('recipient' in item) || !('lamports' in item)) return null;
    if (!isSolanaAddress(item.recipient)) return null;
    if (typeof item.lamports !== 'string') return null;
    const lamports = parseLamportsU64(item.lamports, { allowZero: false });
    if (lamports === null) return null;
    out.push({ recipient: item.recipient, lamports });
  }
  return out;
}

function transfersMatchSplit(transfers: readonly ParsedExpectedTransfer[], split: DevnetCanonicalSplit): boolean {
  if (split.mekuFeeLamports === 0n) {
    return transfers.length === 1 && transfers[0]!.lamports === split.humanLamports;
  }
  if (transfers.length !== 2) return false;
  if (transfers[0]!.recipient === transfers[1]!.recipient) return false;
  const a = transfers[0]!.lamports;
  const b = transfers[1]!.lamports;
  return (
    (a === split.humanLamports && b === split.mekuFeeLamports) ||
    (a === split.mekuFeeLamports && b === split.humanLamports)
  );
}

/**
 * Deterministically evaluates a Solana devnet serialized transaction assessment request.
 * Returns decision === "ALLOW" if and only if every invariant holds (reasonCodes is empty).
 */
export function evaluateDevnetTxPolicy(input: EvaluateDevnetTxPolicyInput): DevnetTxAssessmentDecision {
  const reasons = new Set<DevnetTxReasonCode>();
  const add = (code: DevnetTxReasonCode): void => {
    reasons.add(code);
  };

  const validInput = isPlainObject(input);
  const rawInput: Record<string, unknown> = validInput ? (input as unknown as Record<string, unknown>) : {};
  const rawReq: Record<string, unknown> | null = isPlainObject(rawInput.request)
    ? (rawInput.request as Record<string, unknown>)
    : null;

  // 1. Kill switch (strict === false required)
  if (rawInput.killSwitchActive !== false) {
    add('KILL_SWITCH_ACTIVE');
  }

  // Envelope / metadata sanity (fail-closed)
  const policyRevision =
    typeof rawInput.policyRevision === 'string' && POLICY_REVISION_RE.test(rawInput.policyRevision)
      ? rawInput.policyRevision
      : '';
  if (policyRevision.length === 0) {
    add('INVALID_ASSESSMENT_REQUEST');
  }

  const assessmentId =
    rawInput.assessmentId === undefined
      ? undefined
      : typeof rawInput.assessmentId === 'string' && DEVNET_TX_ID_RE.test(rawInput.assessmentId)
        ? rawInput.assessmentId
        : null;
  if (assessmentId === null) {
    add('INVALID_ASSESSMENT_REQUEST');
  }

  if (rawReq === null) {
    add('INVALID_ASSESSMENT_REQUEST');
  } else {
    for (const k of Object.keys(rawReq)) {
      if (!ALLOWED_REQUEST_KEYS.has(k)) {
        add('INVALID_ASSESSMENT_REQUEST');
        break;
      }
    }
    if (rawReq.schemaVersion !== SENTINEL_DEVNET_TX_SCHEMA_VERSION) {
      add('INVALID_ASSESSMENT_REQUEST');
    }
    if (typeof rawReq.correlationId !== 'string' || !DEVNET_TX_ID_RE.test(rawReq.correlationId)) {
      add('INVALID_ASSESSMENT_REQUEST');
    }
    if (typeof rawReq.taskId !== 'string' || !DEVNET_TX_ID_RE.test(rawReq.taskId)) {
      add('INVALID_ASSESSMENT_REQUEST');
    }
  }

  // 2. Strict devnet cluster & observed genesis hash
  if (rawReq?.cluster !== 'devnet' || rawInput.observedGenesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
    add('NON_DEVNET_CLUSTER_FORBIDDEN');
  }

  // 3. Freshness: expiry & 5-minute max TTL (300_000ms)
  const nowMsValid =
    typeof rawInput.nowMs === 'number' && Number.isSafeInteger(rawInput.nowMs) && rawInput.nowMs >= 0;
  const expiresAtMsValid =
    typeof rawReq?.expiresAtMs === 'number' &&
    Number.isSafeInteger(rawReq.expiresAtMs) &&
    (rawReq.expiresAtMs as number) > 0;
  if (!nowMsValid || !expiresAtMsValid) {
    add('ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED');
  } else {
    const nowMs = rawInput.nowMs as number;
    const expiresAtMs = rawReq!.expiresAtMs as number;
    if (nowMs >= expiresAtMs || expiresAtMs - nowMs > DEVNET_TX_MAX_TTL_MS) {
      add('ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED');
    }
  }

  // 4. Stop epoch exact match (rejects both stale < and spoofed future > epochs)
  const activeStopEpochValid =
    typeof rawInput.activeStopEpoch === 'number' &&
    Number.isSafeInteger(rawInput.activeStopEpoch) &&
    rawInput.activeStopEpoch >= 0;
  const reqStopEpochValid =
    typeof rawReq?.stopEpoch === 'number' &&
    Number.isSafeInteger(rawReq.stopEpoch) &&
    (rawReq.stopEpoch as number) >= 0;
  if (!activeStopEpochValid || !reqStopEpochValid) {
    add('STALE_STOP_EPOCH');
  } else if ((rawReq!.stopEpoch as number) !== (rawInput.activeStopEpoch as number)) {
    add('STALE_STOP_EPOCH');
  }

  // 5 & 6. Base64 decode, SHA-256 binding, and pure Solana Message wire decode
  const decodedBytes = rawReq !== null ? decodeBase64Strict(rawReq.serializedMessageBase64) : null;
  const computedSha256 = decodedBytes !== null ? sha256HexSync(decodedBytes) : null;

  const claimedSha256 =
    typeof rawReq?.txMessageSha256 === 'string' && HASH_RE.test(rawReq.txMessageSha256)
      ? rawReq.txMessageSha256
      : null;

  if (claimedSha256 === null || computedSha256 === null || !timingSafeEqual(computedSha256, claimedSha256)) {
    add('TX_MESSAGE_HASH_MISMATCH');
  }

  let parsedMsg: ParsedSolanaTransactionMessage | null = null;
  if (decodedBytes === null) {
    add('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
  } else {
    const parsed = parseSolanaTransactionMessage(decodedBytes);
    if (!parsed.ok) {
      add('MALFORMED_OR_UNSUPPORTED_TX_MESSAGE');
    } else {
      parsedMsg = parsed.value;
    }
  }

  // 7. Program allowlist (strict subset of {SystemProgram, MemoProgram})
  let effectiveAllowedPrograms: ReadonlySet<string> = new Set(DEVNET_TX_DEFAULT_ALLOWED_PROGRAMS);
  if (rawReq !== null && rawReq.allowedPrograms !== undefined) {
    const ap = rawReq.allowedPrograms;
    if (!Array.isArray(ap) || ap.length === 0 || ap.length > 8) {
      add('PROGRAM_NOT_ALLOWLISTED');
      effectiveAllowedPrograms = new Set();
    } else {
      const subset = new Set<string>();
      for (const p of ap) {
        if (!isSolanaAddress(p) || !PERMITTED_PROGRAMS.has(p) || subset.has(p)) {
          add('PROGRAM_NOT_ALLOWLISTED');
        } else {
          subset.add(p);
        }
      }
      effectiveAllowedPrograms = subset;
    }
  }

  if (parsedMsg !== null) {
    for (const ix of parsedMsg.instructions) {
      if (!effectiveAllowedPrograms.has(ix.programId)) {
        add('PROGRAM_NOT_ALLOWLISTED');
      }
    }
  }

  // 8. Single-signer [1, 0, *] header, fee payer match & all transfer sources must be feePayer
  const reqFeePayer = rawReq !== null && isSolanaAddress(rawReq.feePayer) ? rawReq.feePayer : null;
  if (reqFeePayer === null) {
    add('FEE_PAYER_MISMATCH');
  } else if (parsedMsg !== null) {
    if (
      parsedMsg.header.numRequiredSignatures !== 1 ||
      parsedMsg.header.numReadonlySignedAccounts !== 0 ||
      parsedMsg.feePayer !== reqFeePayer
    ) {
      add('FEE_PAYER_MISMATCH');
    }
    for (const t of parsedMsg.transfers) {
      if (t.from !== reqFeePayer) {
        add('FEE_PAYER_MISMATCH');
      }
    }
  }

  // 9. Exact transfer intent match (count, order, unique non-self recipients, lamports, and total === grossLamports)
  const expectedTransfers = rawReq !== null ? parseExpectedTransfers(rawReq.expectedTransfers) : null;
  const grossLamports =
    rawReq !== null && typeof rawReq.grossLamports === 'string'
      ? parseLamportsU64(rawReq.grossLamports, { allowZero: false })
      : null;

  if (expectedTransfers === null || grossLamports === null) {
    add('TRANSFER_INTENT_MISMATCH');
  } else {
    let expectedTotal = 0n;
    const seenExpectedRecipients = new Set<string>();
    for (const t of expectedTransfers) {
      expectedTotal += t.lamports;
      if (
        (reqFeePayer !== null && t.recipient === reqFeePayer) ||
        (parsedMsg !== null && t.recipient === parsedMsg.feePayer)
      ) {
        add('TRANSFER_INTENT_MISMATCH');
      }
      if (seenExpectedRecipients.has(t.recipient)) {
        add('TRANSFER_INTENT_MISMATCH');
      } else {
        seenExpectedRecipients.add(t.recipient);
      }
    }
    if (expectedTotal !== grossLamports) {
      add('TRANSFER_INTENT_MISMATCH');
    }
    if (parsedMsg !== null) {
      if (parsedMsg.transfers.length !== expectedTransfers.length) {
        add('TRANSFER_INTENT_MISMATCH');
      } else {
        let decodedTotal = 0n;
        const seenDecodedRecipients = new Set<string>();
        for (let i = 0; i < expectedTransfers.length; i++) {
          const dt = parsedMsg.transfers[i]!;
          const et = expectedTransfers[i]!;
          decodedTotal += dt.lamports;
          if (
            dt.to !== et.recipient ||
            dt.lamports !== et.lamports ||
            dt.lamports <= 0n ||
            dt.to === dt.from ||
            dt.to === parsedMsg.feePayer ||
            (reqFeePayer !== null && dt.to === reqFeePayer) ||
            seenDecodedRecipients.has(dt.to)
          ) {
            add('TRANSFER_INTENT_MISMATCH');
          }
          seenDecodedRecipients.add(dt.to);
        }
        if (decodedTotal !== grossLamports) {
          add('TRANSFER_INTENT_MISMATCH');
        }
      }

      // Unconditional account containment invariant across ALL transactions:
      // 1. Every unsigned writable account MUST belong strictly to expectedTransfers.recipient.
      // 2. Every non-invoked unsigned static account key MUST belong strictly to
      //    { feePayer, ...expectedTransfers.recipient, ...effectiveAllowedPrograms, SysvarClock, SysvarRent }.
      // 3. Every Lighthouse assertion target account MUST belong strictly to
      //    { feePayer, ...expectedTransfers.recipient, SysvarClock, SysvarRent }.
      const permittedTargetAccounts = new Set<string>([
        parsedMsg.feePayer,
        SOLANA_SYSVAR_CLOCK_ID,
        SOLANA_SYSVAR_RENT_ID,
      ]);
      const permittedWritable = new Set<string>([parsedMsg.feePayer]);
      for (const et of expectedTransfers) {
        permittedWritable.add(et.recipient);
        permittedTargetAccounts.add(et.recipient);
      }
      const signerAccounts = new Set<string>(parsedMsg.accountKeys.slice(0, parsedMsg.header.numRequiredSignatures));
      for (const wAcct of parsedMsg.writableAccounts) {
        if (!signerAccounts.has(wAcct) && !permittedWritable.has(wAcct)) {
          add('TRANSFER_INTENT_MISMATCH');
        }
      }
      const invokedPrograms = new Set<string>(parsedMsg.instructions.map((ix) => ix.programId));
      for (let idx = parsedMsg.header.numRequiredSignatures; idx < parsedMsg.accountKeys.length; idx++) {
        const acct = parsedMsg.accountKeys[idx]!;
        if (!invokedPrograms.has(acct) && !permittedTargetAccounts.has(acct) && !effectiveAllowedPrograms.has(acct)) {
          add('TRANSFER_INTENT_MISMATCH');
        }
      }
      for (const lh of parsedMsg.lighthouseAssertions) {
        for (const targetAcct of lh.accounts) {
          if (!permittedTargetAccounts.has(targetAcct)) {
            add('TRANSFER_INTENT_MISMATCH');
          }
        }
      }
    }
  }

  // 10. Exact integer split conservation check (95/5 human-favoring floor vs zero-fee pilot)
  const humanLamports =
    rawReq !== null && typeof rawReq.humanLamports === 'string'
      ? parseLamportsU64(rawReq.humanLamports, { allowZero: false })
      : null;
  const mekuFeeLamports =
    rawReq !== null && typeof rawReq.mekuFeeLamports === 'string'
      ? parseLamportsU64(rawReq.mekuFeeLamports, { allowZero: true })
      : null;
  const rawMode = rawReq?.feePolicyMode;
  const feePolicyMode: DevnetTxFeePolicyMode | null =
    rawMode === 'STANDARD_95_5' || rawMode === 'DESIGNATED_ZERO_FEE_PILOT' ? rawMode : null;

  if (grossLamports === null || humanLamports === null || mekuFeeLamports === null || feePolicyMode === null) {
    add('SPLIT_POLICY_VIOLATION');
  } else {
    let canonical: DevnetCanonicalSplit | null = null;
    try {
      canonical = computeDevnetCanonicalSplit({
        grossLamports,
        feePolicyMode,
        pilotDesignationId: rawReq!.pilotDesignationId as string | undefined,
      });
    } catch {
      canonical = null;
    }

    if (
      canonical === null ||
      humanLamports !== canonical.humanLamports ||
      mekuFeeLamports !== canonical.mekuFeeLamports ||
      humanLamports + mekuFeeLamports !== grossLamports ||
      (expectedTransfers !== null && !transfersMatchSplit(expectedTransfers, canonical))
    ) {
      add('SPLIT_POLICY_VIOLATION');
    }
  }

  // 11. Memo verification (must match expectedMemo when provided; forbid unrequested memos when omitted)
  if (rawReq !== null) {
    if (rawReq.expectedMemo !== undefined) {
      if (!isValidDevnetMemo(rawReq.expectedMemo)) {
        add('MEMO_MISMATCH');
      } else if (parsedMsg !== null) {
        if (parsedMsg.memos.length !== 1 || parsedMsg.memos[0]!.text !== rawReq.expectedMemo) {
          add('MEMO_MISMATCH');
        }
      }
    } else if (parsedMsg !== null && parsedMsg.memos.length > 0) {
      add('MEMO_MISMATCH');
    }
  }

  // 12. Devnet simulation check (fail-closed if simulatedOk === false or error present)
  if (rawInput.simulatedOk !== undefined && typeof rawInput.simulatedOk !== 'boolean') {
    add('DEVNET_SIMULATION_FAILED');
  } else if (rawInput.simulatedOk === false) {
    add('DEVNET_SIMULATION_FAILED');
  }
  if (rawInput.simulationError !== undefined && rawInput.simulationError !== null) {
    if (typeof rawInput.simulationError !== 'string' || rawInput.simulationError.trim().length > 0) {
      add('DEVNET_SIMULATION_FAILED');
    }
  }

  const reasonCodes = [...reasons].sort(
    (a, b) => (REASON_ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) - (REASON_ORDER.get(b) ?? Number.MAX_SAFE_INTEGER),
  );

  const safeCorrelationId =
    typeof rawReq?.correlationId === 'string' && DEVNET_TX_ID_RE.test(rawReq.correlationId)
      ? rawReq.correlationId
      : '';
  const safeTaskId =
    typeof rawReq?.taskId === 'string' && DEVNET_TX_ID_RE.test(rawReq.taskId)
      ? rawReq.taskId
      : '';

  const decision: DevnetTxAssessmentDecision = {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    ...(typeof assessmentId === 'string' ? { assessmentId } : {}),
    cluster: 'devnet',
    genesisHash: SOLANA_DEVNET_GENESIS_HASH,
    decision: reasonCodes.length === 0 ? 'ALLOW' : 'DENY',
    reasonCodes,
    policyRevision,
    txMessageSha256: computedSha256 ?? claimedSha256 ?? '0'.repeat(64),
    correlationId: safeCorrelationId,
    taskId: safeTaskId,
    feePolicyMode: feePolicyMode ?? 'STANDARD_95_5',
    grossLamports: grossLamports !== null ? grossLamports.toString() : '0',
    humanLamports: humanLamports !== null ? humanLamports.toString() : '0',
    mekuFeeLamports: mekuFeeLamports !== null ? mekuFeeLamports.toString() : '0',
    stopEpoch: activeStopEpochValid ? (rawInput.activeStopEpoch as number) : 0,
    evaluatedAtMs: nowMsValid ? (rawInput.nowMs as number) : 0,
    expiresAtMs: expiresAtMsValid ? (rawReq!.expiresAtMs as number) : 0,
    coinGeckoUsed: false,
  };

  return decision;
}
