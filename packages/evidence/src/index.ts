export type {
  EvidenceDeps,
  EvidenceRuntime,
  PoolActivity,
  PoolCandidate,
  EvidenceBundle,
  ToolSpec,
  ToolRunResult,
  SyntheticParams,
} from './types';
export { collectMandatoryEvidence, RPC_FALLBACK_COOLDOWN_MS } from './collect';
export { OPTIONAL_TOOLS, runOptionalTool, EvidenceToolError, type EvidenceToolErrorCode, POOL_PRICE_MAX_DIVERGENCE, POOL_PRICE_MAX_GAP_SEC } from './tools';
export {
  buildSyntheticBundle,
  applyReplayChange,
  SYNTHETIC_BASELINE,
  SYNTHETIC_REPLAY_MINT,
  SYNTHETIC_POOL_PRIMARY,
  SYNTHETIC_POOL_SECONDARY,
  SYNTHETIC_QUOTE_MINT,
  SYNTHETIC_UNKNOWN_EXTENSION_TYPE,
  type ReplayChange,
} from './synthetic';
export { FACT_IDS, topAccountFactId } from './facts';
export { decodeMintAccount, EXTENSION_TYPE_NAMES } from './mint-decoder';
export { CG_ROUTES } from './coingecko';
export { RPC_ROUTES } from './solana';
export { sanitizeText } from './text';
export { COINGECKO_PRO_HOST, COINGECKO_DEMO_HOST, CG_PRO_KEY_HEADER, CG_DEMO_KEY_HEADER, DEFAULT_TIMEOUT_MS, DEFAULT_CG_MAX_BODY_BYTES, DEFAULT_RPC_MAX_BODY_BYTES, MAX_RETRIES } from './http';
// Additive (CoinGecko plan support, 2026-12-03): paid and Demo plans, plan detection from CoinGecko's documented error codes.
export {
  CG_ENDPOINTS,
  CG_ERROR,
  WRONG_ROOT_CODE,
  cgRequest,
  cgSession,
  cgFailureNote,
  cgRouteLabel,
  parseCgPlanSetting,
  otherCgPlan,
  type CgPlan,
  type CgPlanSetting,
  type CgSession,
  type CgAuthFailure,
  type CgAuthReason,
  type CgRefusal,
  type CgRequest,
  type CgResult,
} from './cgplan';
// Additive (ops review fix SECURITY-4): the hardened helper, so Worker-side catalog reads use the same allowlist, budget,
// circuit accounting, redirect refusal and streamed body cap as evidence collection.
export { requestJson, defaultRandom, defaultSleep, CG_API_KEY_HEADER, type HttpEnv, type HttpRequest, type HttpResult } from './http';
// Additive (Operation Eternal WS-3A / V36): pure Web-Standards Solana devnet genesis + simulateTransaction verifier (zero CoinGecko).
export {
  DEVNET_RPC_API_KEY_DEFAULT_HEADER,
  DEVNET_RPC_API_KEY_MAX_CHARS,
  DEVNET_RPC_API_KEY_MIN_CHARS,
  DEVNET_RPC_DEFAULT_GENESIS_CACHE_TTL_MS,
  DEVNET_RPC_DEFAULT_MAX_BODY_BYTES,
  DEVNET_RPC_DEFAULT_RETRY_DELAY_MS,
  DEVNET_RPC_DEFAULT_TIMEOUT_MS,
  DEVNET_RPC_MAX_BODY_BYTES_CAP,
  DEVNET_RPC_MAX_RATE_LIMIT_RETRIES,
  DEVNET_RPC_MAX_RETRY_AFTER_MS,
  DEVNET_RPC_MAX_TIMEOUT_MS,
  DEVNET_RPC_MAX_URL_CHARS,
  DEVNET_RPC_MIN_TIMEOUT_MS,
  bindDevnetRpcApiKey,
  classifyDevnetRpcRetryAfter,
  createDevnetTxRpcPoolState,
  extractServerDevnetRpcUrlSecret,
  formatDevnetRpcFailureDetail,
  formatDevnetRpcUsageDetail,
  validateDevnetRpcUrl,
  verifyDevnetGenesisAndSimulateTx,
  wrapUnsignedSolanaTransaction,
  type DevnetRpcFailureDetail,
  type DevnetRpcKeyBinding,
  type DevnetRpcRetryAfterKind,
  type DevnetRpcUsageDetail,
  type DevnetTxRpcErrorCode,
  type DevnetTxRpcPoolState,
  type ExtractedServerDevnetRpcUrl,
  type ValidateDevnetRpcUrlOptions,
  type ValidateDevnetRpcUrlResult,
  type VerifyDevnetGenesisAndSimulateTxInput,
  type VerifyDevnetTxRpcResult,
} from './devnet-tx-rpc';
