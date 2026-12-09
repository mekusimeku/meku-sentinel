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
import {
  DEVNET_RPC_DEFAULT_GENESIS_CACHE_TTL_MS,
  createDevnetTxRpcPoolState,
  validateDevnetRpcUrl,
  verifyDevnetGenesisAndSimulateTx,
  type DevnetTxRpcPoolState,
} from '@sentinel/evidence';
import type { SignedDevnetTxReceipt } from '@sentinel/receipts';
import type { Env } from './env';
import { json } from './http';

export const DEFAULT_DEVNET_TX_POLICY_REVISION = 'devnet-tx-policy-v1' as const;
export const MAX_DEVNET_STOP_EPOCH_VALUE = 1_000_000_000;
export const MAX_DEVNET_STOP_EPOCH_STEP = 1_000;
const POLICY_REVISION_RE = /^[A-Za-z0-9._:/+-]{1,128}$/;
const STOP_EPOCH_RE = /^\d{1,12}$/;
const SYNC_REASON_RE = /^[\x20-\x7e]{1,128}$/;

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
    throw new ApiError('INVALID_REQUEST', errs.join('; '));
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
  signDecision: (decision: DevnetTxAssessmentDecision) => Promise<SignedDevnetTxReceipt>;
  fetchFn?: FetchLike | typeof fetch;
  nowMs?: () => number;
  rpcTimeoutMs?: number;
  allowInsecureLocalhost?: boolean;
  rpcPoolState?: DevnetTxRpcPoolState;
  genesisCacheTtlMs?: number;
}

const LIVE_DEVNET_TX_RPC_POOL_STATE: DevnetTxRpcPoolState = createDevnetTxRpcPoolState();

export function resolveDevnetGenesisCacheTtlMs(
  env: Pick<Env, 'SENTINEL_DEVNET_GENESIS_CACHE_TTL_MS'>,
): number {
  const raw = typeof env.SENTINEL_DEVNET_GENESIS_CACHE_TTL_MS === 'string'
    ? env.SENTINEL_DEVNET_GENESIS_CACHE_TTL_MS.trim()
    : '';
  if (raw.length === 0 || !/^\d{1,7}$/.test(raw)) return 0;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return 0;
  return Math.min(n, DEVNET_RPC_DEFAULT_GENESIS_CACHE_TTL_MS);
}

/**
 * Resolves ordered, deduplicated Solana Devnet RPC candidate URLs from `SOLANA_DEVNET_RPC_URLS`
 * and `SOLANA_DEVNET_RPC_URL`. Strictly isolated from mainnet `SOLANA_RPC_URL` / `SOLANA_RPC_FALLBACK_URLS`.
 */
export function resolveDevnetRpcCandidateUrls(
  env: Pick<Env, 'SOLANA_DEVNET_RPC_URL' | 'SOLANA_DEVNET_RPC_URLS'>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushRaw = (raw: string | undefined): void => {
    if (typeof raw !== 'string') return;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  pushRaw(env.SOLANA_DEVNET_RPC_URLS);
  pushRaw(env.SOLANA_DEVNET_RPC_URL);
  return out;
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

  // 2. Strictly resolve SOLANA_DEVNET_RPC_URLS / SOLANA_DEVNET_RPC_URL (NEVER falls back to mainnet SOLANA_RPC_URL!).
  const rawRpcCandidates = resolveDevnetRpcCandidateUrls(input.env);
  if (rawRpcCandidates.length === 0) {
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
  const validatedRpcUrls: string[] = [];
  for (const rawCandidate of rawRpcCandidates) {
    const urlCheck = validateDevnetRpcUrl(rawCandidate, { allowInsecureLocalhost });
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
    if (!validatedRpcUrls.includes(urlCheck.url)) {
      validatedRpcUrls.push(urlCheck.url);
    }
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

  // 4. Live devnet RPC genesis hash verification + unsigned tx simulation across verified multi-provider pool (ZERO broadcast, ZERO CoinGecko).
  const envGenesisTtl = resolveDevnetGenesisCacheTtlMs(input.env);
  const usePool =
    input.rpcPoolState !== undefined ||
    validatedRpcUrls.length > 1 ||
    envGenesisTtl > 0;
  const effectivePool = input.rpcPoolState ?? (usePool ? LIVE_DEVNET_TX_RPC_POOL_STATE : undefined);
  const effectiveGenesisTtl =
    input.genesisCacheTtlMs ??
    (input.rpcPoolState !== undefined ? DEVNET_RPC_DEFAULT_GENESIS_CACHE_TTL_MS : envGenesisTtl);

  const rpcRes = await verifyDevnetGenesisAndSimulateTx({
    rpcUrl: validatedRpcUrls[0]!,
    rpcUrls: validatedRpcUrls,
    serializedMessageBase64: request.serializedMessageBase64,
    feePayer: request.feePayer,
    fetchFn: input.fetchFn,
    timeoutMs: input.rpcTimeoutMs,
    allowInsecureLocalhost,
    rpcPoolState: effectivePool,
    genesisCacheTtlMs: effectiveGenesisTtl,
    nowMs: t0,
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
