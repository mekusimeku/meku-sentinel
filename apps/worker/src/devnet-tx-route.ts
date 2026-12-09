/**
 * Additive modular route handler for `POST /api/v1/tx-assessments` (Solana devnet serialized tx assessment).
 *
 * Strictly isolated from mainnet `ACQUIRE` (`POST /api/v1/assessments`):
 *  - ZERO CoinGecko calls or quota consumption (`coinGeckoUsed: false` always).
 *  - NEVER falls back to mainnet `SOLANA_RPC_URL` or `SOLANA_RPC_FALLBACK_URLS`.
 *  - Fails closed when `SOLANA_DEVNET_RPC_URL` is missing, non-HTTPS, mainnet/testnet, or unreachable.
 *  - Enforces strict JSON contract validation, kill switch, stopEpoch, devnet genesis + simulation,
 *    deterministic `evaluateDevnetTxPolicy`, and Ed25519 domain-separated receipt signing.
 */
import {
  ApiError,
  SOLANA_DEVNET_GENESIS_HASH,
  exactKeys,
  isPlainObject,
  validateDevnetTxAssessmentRequest,
  type DevnetTxAssessmentDecision,
  type FetchLike,
} from '@sentinel/contracts';
import { evaluateDevnetTxPolicy } from '@sentinel/policy';
import { formatDevnetRpcFailureDetail, validateDevnetRpcUrl, verifyDevnetGenesisAndSimulateTx } from '@sentinel/evidence';
import type { SignedDevnetTxReceipt } from '@sentinel/receipts';
import type { Env } from './env';
import { json } from './http';

export const DEFAULT_DEVNET_TX_POLICY_REVISION = 'devnet-tx-policy-v1' as const;
export const MAX_DEVNET_STOP_EPOCH_VALUE = 1_000_000_000;
export const MAX_DEVNET_STOP_EPOCH_STEP = 1_000;
const POLICY_REVISION_RE = /^[A-Za-z0-9._:/+-]{1,128}$/;
const STOP_EPOCH_RE = /^\d{1,12}$/;
const SYNC_REASON_RE = /^[\x20-\x7e]{1,128}$/;
/**
 * Response header that names a failed devnet RPC step on a signed DENY (D-07 diagnostics): fixed vocabulary, the HTTP
 * status, the configured RPC host name and the JSON-RPC method. Never a URL path or query, a provider key or provider text.
 * It is not part of the signed receipt and never changes a decision.
 */
export const DEVNET_RPC_FAILURE_HEADER = 'x-sentinel-rpc-failure' as const;
const RPC_FAILURE_HEADER_VALUE_RE = /^[A-Za-z0-9_.=\- ]{1,400}$/;

export interface DevnetTxGuardState {
  killSwitchActive: boolean;
  activeStopEpoch: number;
  policyRevision: string;
}

export interface DevnetStopEpochSyncResult {
  ok: boolean;
  stale: boolean;
  advanced: boolean;
  previousStopEpoch: number;
  activeStopEpoch: number;
  requestedStopEpoch: number;
  killSwitchActive: boolean;
  policyRevision: string;
}

/** Validates request body for `POST /api/v1/tx-assessments/stop-epoch`. */
export function parseDevnetStopEpochSyncBody(body: unknown): { stopEpoch: number; reason: string | null } {
  if (!isPlainObject(body)) {
    throw new ApiError('INVALID_REQUEST', 'body must be a JSON object');
  }
  const errs = exactKeys(body, ['stopEpoch'], ['reason']);
  if (errs.length > 0) {
    // S2-03: fixed text only. exactKeys names the unknown field, which is caller-supplied text; it is not repeated here.
    throw new ApiError('INVALID_REQUEST', 'body must be {"stopEpoch": integer} with an optional "reason" and no other field');
  }
  const stopEpoch = body.stopEpoch;
  if (typeof stopEpoch !== 'number' || !Number.isSafeInteger(stopEpoch) || stopEpoch < 1 || stopEpoch > MAX_DEVNET_STOP_EPOCH_VALUE) {
    throw new ApiError('INVALID_REQUEST', `stopEpoch must be an integer 1..${MAX_DEVNET_STOP_EPOCH_VALUE}`);
  }
  let reason: string | null = null;
  if (body.reason !== undefined) {
    if (typeof body.reason !== 'string' || !SYNC_REASON_RE.test(body.reason.trim())) {
      throw new ApiError('INVALID_REQUEST', 'reason must be 1..128 printable ASCII characters');
    }
    reason = body.reason.trim();
  }
  return { stopEpoch, reason };
}

export interface DevnetTxRouteInput {
  env: Env;
  body: unknown;
  getGuardState: () => Promise<DevnetTxGuardState>;
  /** R-01: charges the shared guest provider-call ceiling right before outbound RPC (no-op for partner API keys). */
  admitRpc?: () => Promise<void>;
  /** R-02: when 'session', omits the configured RPC hostname from `x-sentinel-rpc-failure`. */
  callerKind?: 'session' | 'api_key';
  signDecision: (decision: DevnetTxAssessmentDecision) => Promise<SignedDevnetTxReceipt>;
  fetchFn?: FetchLike | typeof fetch;
  nowMs?: () => number;
  rpcTimeoutMs?: number;
  allowInsecureLocalhost?: boolean;
  /** Test seam: the wait before a retried HTTP 429. */
  rpcSleepFn?: (ms: number) => Promise<void>;
}

/**
 * Guard reader for ONE request: the first read is the quota-consuming admission (`admit`), every later read of the same
 * request is the read-only one (`reread`).
 *
 * S2-05: a route that reads the guard again after the RPC await (to see a kill switch or STOP-epoch change) must not pay
 * the hourly quota a second time for the same assessment, and must not be refused by the quota after the RPC calls were
 * already spent. Both readers refuse a revoked credential.
 */
export function guardReaderForRequest(
  admit: () => Promise<DevnetTxGuardState>,
  reread: () => Promise<DevnetTxGuardState>,
): () => Promise<DevnetTxGuardState> {
  let admitted = false;
  return () => {
    if (admitted) return reread();
    admitted = true;
    return admit();
  };
}

/** Resolves the configured devnet tx policy revision or falls back to the pinned default. */
export function resolveDevnetTxPolicyRevision(env: Pick<Env, 'SENTINEL_DEVNET_TX_POLICY_REVISION'>): string {
  const raw = typeof env.SENTINEL_DEVNET_TX_POLICY_REVISION === 'string'
    ? env.SENTINEL_DEVNET_TX_POLICY_REVISION.trim()
    : '';
  return raw.length > 0 && POLICY_REVISION_RE.test(raw) ? raw : DEFAULT_DEVNET_TX_POLICY_REVISION;
}

/**
 * Parses optional `SENTINEL_DEVNET_STOP_EPOCH` (integer `0..MAX_DEVNET_STOP_EPOCH_VALUE`, default 0).
 * Fails closed (503) if explicitly set to a malformed non-empty value or above `MAX_DEVNET_STOP_EPOCH_VALUE` (R-04).
 */
export function parseDevnetStopEpochEnv(raw: string | undefined): number {
  if (typeof raw !== 'string') {
    if (raw === undefined) return 0;
    throw new ApiError('PROVIDER_UNAVAILABLE', 'invalid devnet stop epoch configuration');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 0;
  if (!STOP_EPOCH_RE.test(trimmed)) {
    throw new ApiError('PROVIDER_UNAVAILABLE', 'invalid devnet stop epoch configuration');
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_DEVNET_STOP_EPOCH_VALUE) {
    throw new ApiError('PROVIDER_UNAVAILABLE', 'invalid devnet stop epoch configuration');
  }
  return n;
}

/**
 * U-02: safe parser for emergency STOP-epoch sync and kill-switch paths that must never fail with 503 when
 * `SENTINEL_DEVNET_STOP_EPOCH` is malformed (returns 0 so the stored epoch floor governs cleanly).
 */
export function parseDevnetStopEpochEnvBestEffort(raw: string | undefined): number {
  try {
    return parseDevnetStopEpochEnv(raw);
  } catch {
    return 0;
  }
}

/**
 * The devnet STOP epoch to store when the operator kill switch is engaged, or null when nothing is to be written
 * (epoch tracking is off: the value is 0).
 *
 * S2-04: `readActive` throws when SENTINEL_DEVNET_STOP_EPOCH is malformed. That must never stop the kill switch from
 * engaging (it runs in the same transaction), so the stored value alone is used then. The devnet route itself already
 * fails closed on a malformed variable.
 */
export function devnetStopEpochAfterKillSwitch(readActive: () => number, storedStopEpoch: number): number | null {
  let current: number;
  try {
    current = readActive();
  } catch {
    current = storedStopEpoch;
  }
  if (typeof current !== 'number' || !Number.isSafeInteger(current) || current < 1) return null;
  return current + 1;
}

function receiptResponse(signed: SignedDevnetTxReceipt, rpcFailure: string | null = null): Response {
  // The diagnostic header is attached to a DENY only, and only when it is plain header-safe text.
  const extra: Record<string, string> =
    rpcFailure !== null && signed.receipt.decision !== 'ALLOW' && RPC_FAILURE_HEADER_VALUE_RE.test(rpcFailure)
      ? { [DEVNET_RPC_FAILURE_HEADER]: rpcFailure }
      : {};
  return json(
    {
      ok: signed.receipt.decision === 'ALLOW',
      receipt: signed.receipt,
      signature: signed.signature,
      keyId: signed.keyId,
    },
    200,
    extra,
  );
}

/**
 * Handles an authenticated `POST /api/v1/tx-assessments` request.
 * Preserves Sentinel's assessment convention:
 *  - Structural / auth / media / body-cap violations return 4xx `ApiError` (never echoing hostile input).
 *  - Valid requests return HTTP 200 with `{ ok: decision === 'ALLOW', receipt, signature, keyId }` and
 *    `Cache-Control: no-store` (for both ALLOW and signed DENY receipts).
 */
export async function handleDevnetTxAssessmentRoute(input: DevnetTxRouteInput): Promise<Response> {
  const validated = validateDevnetTxAssessmentRequest(input.body);
  if (!validated.ok) {
    throw new ApiError('INVALID_REQUEST', 'invalid devnet transaction assessment request');
  }
  const request = validated.value;

  const guard = await input.getGuardState();
  const clockNow = input.nowMs ?? (() => Date.now());
  const t0 = clockNow();

  // 1. Kill switch active -> fail closed immediately with ZERO outbound RPC calls.
  if (guard.killSwitchActive !== false) {
    const denied = evaluateDevnetTxPolicy({
      request,
      observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
      nowMs: t0,
      killSwitchActive: true,
      activeStopEpoch: guard.activeStopEpoch,
      policyRevision: guard.policyRevision,
    });
    const signed = await input.signDecision(denied);
    return receiptResponse(signed);
  }

  // 2. Strictly resolve SOLANA_DEVNET_RPC_URL (NEVER falls back to mainnet SOLANA_RPC_URL!).
  const rawRpcUrl = typeof input.env.SOLANA_DEVNET_RPC_URL === 'string'
    ? input.env.SOLANA_DEVNET_RPC_URL.trim()
    : '';
  if (rawRpcUrl.length === 0) {
    const denied = evaluateDevnetTxPolicy({
      request,
      observedGenesisHash: '',
      nowMs: t0,
      killSwitchActive: false,
      activeStopEpoch: guard.activeStopEpoch,
      policyRevision: guard.policyRevision,
      simulatedOk: false,
      simulationError: 'DEVNET_RPC_NOT_CONFIGURED',
    });
    const signed = await input.signDecision(denied);
    return receiptResponse(signed);
  }

  const allowInsecureLocalhost = input.allowInsecureLocalhost === true;
  const urlCheck = validateDevnetRpcUrl(rawRpcUrl, { allowInsecureLocalhost });
  if (!urlCheck.ok) {
    const denied = evaluateDevnetTxPolicy({
      request,
      observedGenesisHash: '',
      nowMs: t0,
      killSwitchActive: false,
      activeStopEpoch: guard.activeStopEpoch,
      policyRevision: guard.policyRevision,
      ...(urlCheck.code === 'NON_DEVNET_CLUSTER_FORBIDDEN'
        ? {}
        : { simulatedOk: false, simulationError: urlCheck.reason }),
    });
    const signed = await input.signDecision(denied);
    return receiptResponse(signed);
  }

  // 3. Deterministic local policy pre-check before outbound RPC (avoids wasting devnet RPC on invalid intents).
  const preCheck = evaluateDevnetTxPolicy({
    request,
    observedGenesisHash: SOLANA_DEVNET_GENESIS_HASH,
    nowMs: t0,
    killSwitchActive: false,
    activeStopEpoch: guard.activeStopEpoch,
    policyRevision: guard.policyRevision,
  });
  if (preCheck.decision !== 'ALLOW') {
    const signed = await input.signDecision(preCheck);
    return receiptResponse(signed);
  }

  // 4. Live devnet RPC genesis hash verification + unsigned tx simulation (ZERO broadcast, ZERO CoinGecko).
  // R-01: charge the shared guest provider-call ceiling ONLY now, after kill-switch, URL, and pre-check exits passed.
  if (input.admitRpc) {
    await input.admitRpc();
  }
  const rpcRes = await verifyDevnetGenesisAndSimulateTx({
    rpcUrl: urlCheck.url,
    serializedMessageBase64: request.serializedMessageBase64,
    feePayer: request.feePayer,
    fetchFn: input.fetchFn,
    timeoutMs: input.rpcTimeoutMs,
    allowInsecureLocalhost,
    // D-07: optional provider key (Worker SECRET). The evidence layer attaches it as one header only to the exact
    // https host of the validated SOLANA_DEVNET_RPC_URL; it never reaches a result, a receipt, a response or an error.
    rpcApiKey: input.env.SOLANA_DEVNET_RPC_API_KEY,
    rpcApiKeyHeader: input.env.SOLANA_DEVNET_RPC_API_KEY_HEADER,
    sleepFn: input.rpcSleepFn,
  });
  // R-02: guest sessions receive diagnostic status/method/stage without the configured provider hostname.
  const rpcFailureNote = rpcRes.rpcFailure
    ? formatDevnetRpcFailureDetail(rpcRes.rpcFailure, { includeHost: input.callerKind !== 'session' })
    : null;

  const observedGenesisHash = rpcRes.observedGenesisHash ?? '';
  const clusterRejected = rpcRes.errorCode === 'NON_DEVNET_CLUSTER_FORBIDDEN';
  const simPassed = rpcRes.ok && rpcRes.simulatedOk && observedGenesisHash === SOLANA_DEVNET_GENESIS_HASH;
  const simulatedOk = simPassed ? true : clusterRejected ? undefined : false;
  const simulationError = simPassed
    ? null
    : clusterRejected
      ? null
      : (rpcRes.simulationError ?? 'DEVNET_SIMULATION_FAILED');

  // 5. Final deterministic policy evaluation with live devnet genesis & simulation verdict.
  // SENTINEL-3: the guard above was read BEFORE the RPC await. A kill switch, a STOP-epoch sync or a
  // policy-revision change that lands while genesis verification / simulation is in flight must be
  // reflected in the decision that gets signed. Re-read it now and evaluate with the live values
  // only; if the re-read fails the route throws and no receipt is issued (fail closed).
  const liveGuard = await input.getGuardState();
  const liveKillSwitchActive = liveGuard.killSwitchActive !== false;
  const t1 = clockNow();
  const finalDecision = evaluateDevnetTxPolicy({
    request,
    observedGenesisHash,
    nowMs: t1,
    killSwitchActive: liveKillSwitchActive,
    activeStopEpoch: liveGuard.activeStopEpoch,
    policyRevision: liveGuard.policyRevision,
    ...(simulatedOk !== undefined ? { simulatedOk } : {}),
    ...(simulationError !== null ? { simulationError } : {}),
  });

  // Belt-and-suspenders fail-closed guard: never permit ALLOW unless RPC verified devnet genesis + simulation.
  if (!simPassed && finalDecision.decision === 'ALLOW') {
    const forcedDeny = evaluateDevnetTxPolicy({
      request,
      observedGenesisHash: '',
      nowMs: t1,
      killSwitchActive: liveKillSwitchActive,
      activeStopEpoch: liveGuard.activeStopEpoch,
      policyRevision: liveGuard.policyRevision,
      simulatedOk: false,
      simulationError: 'DEVNET_SIMULATION_FAILED',
    });
    const signed = await input.signDecision(forcedDeny);
    return receiptResponse(signed, rpcFailureNote);
  }

  // 6. Sign canonical domain-separated Ed25519 receipt inside SentinelCore DO (re-checks kill switch/epoch/revocation).
  const signed = await input.signDecision(finalDecision);
  return receiptResponse(signed, rpcFailureNote);
}
