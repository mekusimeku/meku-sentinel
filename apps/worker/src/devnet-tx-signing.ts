/**
 * Sign-time guard for Solana devnet transaction assessment decisions.
 *
 * Kept free of Workers-runtime imports so the ordering it guarantees can be unit-tested: `SentinelCore.signDevnetTxDecision`
 * supplies the key ring and the synchronous storage reads.
 */
import {
  ApiError,
  DEVNET_TX_MAX_TTL_MS,
  DEVNET_TX_REASON_CODES,
  validateDevnetTxAssessmentDecision,
  type DevnetTxAssessmentDecision,
  type DevnetTxReasonCode,
} from '@sentinel/contracts';
import { buildDevnetTxReceipt, signDevnetTxReceipt, type DevnetTxSigningKey, type SignedDevnetTxReceipt } from '@sentinel/receipts';

/** What the signer must know about the world at the instant it builds a receipt. */
export interface DevnetTxLiveGuard {
  /** The caller's session or API key has been revoked. */
  principalRevoked: boolean;
  killSwitchActive: boolean;
  activeStopEpoch: number;
  policyRevision?: string;
}

export interface DevnetTxSigningDeps {
  now: () => number;
  /** Obtains the signing key. May await (key import, generation, rotation), so other work can run meanwhile. */
  signingKey: (nowMs: number) => Promise<DevnetTxSigningKey>;
  /** SYNCHRONOUS read of the live guard from storage. */
  readLive: () => DevnetTxLiveGuard;
  newReceiptId: () => string;
  /** R2: authenticated audience label bound into the signed receipt. */
  audience?: string;
  /** R-05: synchronous hook invoked when an ALLOW receipt is about to be returned (persists activeStopEpoch floor). */
  onSignedAllow?: (stopEpoch: number) => void;
}

const REASON_ORDER: ReadonlyMap<DevnetTxReasonCode, number> = new Map(DEVNET_TX_REASON_CODES.map((c, idx) => [c, idx] as const));

/**
 * The decision that may be signed now: the evaluated decision, downgraded to DENY when the live guard forbids an ALLOW
 * (kill switch on, STOP epoch moved, assessment expired or its TTL too long). Never upgrades a DENY.
 */
export function finalizeDevnetTxDecision(
  base: DevnetTxAssessmentDecision,
  live: Pick<DevnetTxLiveGuard, 'killSwitchActive' | 'activeStopEpoch' | 'policyRevision'>,
  nowMs: number,
): DevnetTxAssessmentDecision {
  const reasons = new Set<DevnetTxReasonCode>(base.reasonCodes);
  if (live.killSwitchActive !== false) reasons.add('KILL_SWITCH_ACTIVE');
  if (base.decision === 'ALLOW') {
    if (base.stopEpoch !== live.activeStopEpoch) reasons.add('STALE_STOP_EPOCH');
    if (nowMs >= base.expiresAtMs || base.expiresAtMs - nowMs > DEVNET_TX_MAX_TTL_MS) {
      reasons.add('ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED');
    }
  }
  const sortedReasons = [...reasons].sort(
    (a, b) => (REASON_ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) - (REASON_ORDER.get(b) ?? Number.MAX_SAFE_INTEGER),
  );
  return {
    ...base,
    ...(typeof live.policyRevision === 'string' && live.policyRevision.length > 0
      ? { policyRevision: live.policyRevision }
      : {}),
    decision: base.decision === 'ALLOW' && sortedReasons.length === 0 ? 'ALLOW' : 'DENY',
    reasonCodes: sortedReasons,
    stopEpoch: live.activeStopEpoch,
    evaluatedAtMs: nowMs,
    coinGeckoUsed: false,
  };
}

const revokedInFlight = (): ApiError => new ApiError('UNAUTHORIZED', 'credential was revoked while assessment was in flight');

/** How often an ALLOW may be re-built when the guard changed under its signature (the second pass signs a DENY). */
const MAX_SIGN_PASSES = 2;

/**
 * Validates a decision, re-checks the live guard and signs the receipt.
 *
 * Ordering (defect S2-01): the signing key is obtained FIRST. Only then, with no await in between, are the revocation,
 * the kill switch and the STOP epoch read and the receipt built. A kill switch, a STOP-epoch sync or a revocation that
 * lands while the key is loaded, generated or rotated is therefore always seen by the decision that gets signed.
 *
 * The signature itself also awaits. When it resolves, the guard is read once more: an ALLOW is released only if nothing
 * changed while it was being signed; otherwise it is discarded and the live state is signed instead (a DENY), or the
 * call is refused when the credential was revoked. A DENY is released at once: it can never authorise anything.
 *
 * This closes the window inside the signer. It does not, and cannot, recall a receipt that has already left it.
 */
export async function signDevnetTxDecisionGuarded(
  decisionInput: unknown,
  deps: DevnetTxSigningDeps,
): Promise<SignedDevnetTxReceipt> {
  // Cheap early refusal: no key work for a credential that is already revoked.
  if (deps.readLive().principalRevoked) throw revokedInFlight();
  const checked = validateDevnetTxAssessmentDecision(decisionInput);
  if (!checked.ok) {
    throw new ApiError('INTERNAL', 'invalid devnet tx decision');
  }
  const base = checked.value;

  // Every await that is not the signature happens here, before any guard value is read for the receipt.
  const key = await deps.signingKey(deps.now());
  const keyId = 'kid' in key ? key.kid : key.keyId;

  for (let pass = 1; pass <= MAX_SIGN_PASSES; pass++) {
    // ---- synchronous section: live guard read + receipt build (no await) ----
    const now = deps.now();
    const live = deps.readLive();
    if (live.principalRevoked) throw revokedInFlight();
    const finalDecision = finalizeDevnetTxDecision(base, live, now);
    const receipt = buildDevnetTxReceipt(finalDecision, {
      receiptId: deps.newReceiptId(),
      keyId,
      ...(deps.audience !== undefined ? { audience: deps.audience } : {}),
    });
    // ---- end of synchronous section ----

    const signed = await signDevnetTxReceipt(receipt, key);
    if (signed.receipt.decision !== 'ALLOW') return signed;

    const after = deps.readLive();
    if (after.principalRevoked) throw revokedInFlight();
    if (
      after.killSwitchActive === false &&
      after.activeStopEpoch === live.activeStopEpoch &&
      (after.policyRevision === undefined || after.policyRevision === live.policyRevision)
    ) {
      deps.onSignedAllow?.(signed.receipt.stopEpoch);
      return signed;
    }
    // The guard changed while the ALLOW was being signed: drop it and sign what is true now.
  }
  // Unreachable in practice (a changed guard makes the next pass a DENY, which returns above); never release an ALLOW here.
  throw new ApiError('PROVIDER_UNAVAILABLE', 'devnet tx guard changed while signing; retry', 5);
}
