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
  validateDevnetTxAssessmentRequest,
  type DevnetTxAssessmentDecision,
  type FetchLike,
} from '@sentinel/contracts';
import { evaluateDevnetTxPolicy } from '@sentinel/policy';
import { validateDevnetRpcUrl, verifyDevnetGenesisAndSimulateTx } from '@sentinel/evidence';
import type { SignedDevnetTxReceipt } from '@sentinel/receipts';
import type { Env } from './env';
import { json } from './http';

export const DEFAULT_DEVNET_TX_POLICY_REVISION = 'devnet-tx-policy-v1' as const;
const POLICY_REVISION_RE = /^[A-Za-z0-9._:/+-]{1,128}$/;
const STOP_EPOCH_RE = /^\d{1,12}$/;

export interface DevnetTxGuardState {
  killSwitchActive: boolean;
  activeStopEpoch: number;
  policyRevision: string;
}

export interface DevnetTxRouteInput {
  env: Env;
  body: unknown;
  getGuardState: () => Promise<DevnetTxGuardState>;
  signDecision: (decision: DevnetTxAssessmentDecision) => Promise<SignedDevnetTxReceipt>;
  fetchFn?: FetchLike | typeof fetch;
  nowMs?: () => number;
  rpcTimeoutMs?: number;
  allowInsecureLocalhost?: boolean;
}

/** Resolves the configured devnet tx policy revision or falls back to the pinned default. */
export function resolveDevnetTxPolicyRevision(env: Pick<Env, 'SENTINEL_DEVNET_TX_POLICY_REVISION'>): string {
  const raw = typeof env.SENTINEL_DEVNET_TX_POLICY_REVISION === 'string'
    ? env.SENTINEL_DEVNET_TX_POLICY_REVISION.trim()
    : '';
  return raw.length > 0 && POLICY_REVISION_RE.test(raw) ? raw : DEFAULT_DEVNET_TX_POLICY_REVISION;
}

/**
 * Parses optional `SENTINEL_DEVNET_STOP_EPOCH` (non-negative safe integer, default 0).
 * Fails closed (503) if explicitly set to a malformed non-empty value.
 */
export function parseDevnetStopEpochEnv(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 0;
  if (!STOP_EPOCH_RE.test(trimmed)) {
    throw new ApiError('PROVIDER_UNAVAILABLE', 'invalid devnet stop epoch configuration');
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ApiError('PROVIDER_UNAVAILABLE', 'invalid devnet stop epoch configuration');
  }
  return n;
}

function receiptResponse(signed: SignedDevnetTxReceipt): Response {
  return json(
    {
      ok: signed.receipt.decision === 'ALLOW',
      receipt: signed.receipt,
      signature: signed.signature,
      keyId: signed.keyId,
    },
    200,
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
  const rpcRes = await verifyDevnetGenesisAndSimulateTx({
    rpcUrl: urlCheck.url,
    serializedMessageBase64: request.serializedMessageBase64,
    feePayer: request.feePayer,
    fetchFn: input.fetchFn,
    timeoutMs: input.rpcTimeoutMs,
    allowInsecureLocalhost,
  });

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
  const t1 = clockNow();
  const finalDecision = evaluateDevnetTxPolicy({
    request,
    observedGenesisHash,
    nowMs: t1,
    killSwitchActive: false,
    activeStopEpoch: guard.activeStopEpoch,
    policyRevision: guard.policyRevision,
    ...(simulatedOk !== undefined ? { simulatedOk } : {}),
    ...(simulationError !== null ? { simulationError } : {}),
  });

  // Belt-and-suspenders fail-closed guard: never permit ALLOW unless RPC verified devnet genesis + simulation.
  if (!simPassed && finalDecision.decision === 'ALLOW') {
    const forcedDeny = evaluateDevnetTxPolicy({
      request,
      observedGenesisHash: '',
      nowMs: t1,
      killSwitchActive: false,
      activeStopEpoch: guard.activeStopEpoch,
      policyRevision: guard.policyRevision,
      simulatedOk: false,
      simulationError: 'DEVNET_SIMULATION_FAILED',
    });
    const signed = await input.signDecision(forcedDeny);
    return receiptResponse(signed);
  }

  // 6. Sign canonical domain-separated Ed25519 receipt inside SentinelCore DO (re-checks kill switch/epoch/revocation).
  const signed = await input.signDecision(finalDecision);
  return receiptResponse(signed);
}
