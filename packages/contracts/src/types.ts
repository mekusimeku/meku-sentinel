/* Shared, versioned SENTINEL domain contracts. Schema version 1. Frozen for Wave 1. */
export const SCHEMA_VERSION = 1 as const;
export const POLICY_ID = 'demo-conservative-v1' as const;
export type PolicyId = typeof POLICY_ID;

export type Decision = 'ALLOW' | 'REVIEW' | 'BLOCK';
export type Environment = 'live' | 'replay';
export type FactSource = 'CG_REST' | 'CG_WS' | 'SOLANA_RPC' | 'DERIVED' | 'REPLAY_FIXTURE';
export type FactStatus = 'OK' | 'MISSING' | 'STALE' | 'INVALID' | 'ERROR';

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const SOLANA_MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export const COINGECKO_NETWORK_ID = 'solana';

/** Hypothetical intent as submitted by a machine. Never executed. */
export interface Intent {
  chain: 'solana';
  mint: string;
  side: 'ACQUIRE';
  usdNotional: string;
  policyId: PolicyId;
  requestId: string;
}

/** Intent fields covered by intentHash (requestId is an idempotency key, not an intent parameter). */
export interface NormalizedIntent {
  chain: 'solana';
  mint: string;
  side: 'ACQUIRE';
  usdNotional: string; // canonical decimal string
  policyId: PolicyId;
}

export type FactValue =
  | { type: 'decimal'; value: string }
  | { type: 'u64'; value: string }
  | { type: 'integer'; value: number }
  | { type: 'address'; value: string | null }
  | { type: 'boolean'; value: boolean }
  | { type: 'enum'; value: string }
  | { type: 'timestamp'; value: string }
  | { type: 'text'; value: string }
  | { type: 'extensions'; value: MintExtension[] };

export type Unit = 'USD' | 'USD_PER_TOKEN' | 'RAW_BASE_UNITS' | 'DECIMALS' | 'RATIO' | 'SECONDS' | 'SLOT' | 'COUNT' | 'NONE';

/** A single normalized, provenance-carrying observation. Immutable once issued. */
export interface NormalizedFact {
  id: string;
  source: FactSource;
  route: string; // method + fixed path template or RPC method; never credentials
  chain: 'solana';
  mint: string;
  pool: string | null;
  metric: string;
  value: FactValue | null;
  unit: Unit | null;
  fetchedAt: string;
  observedAt: string | null;
  slot: string | null;
  provenanceUrl: string | null;
  status: FactStatus;
  limitations: string[];
  digest: string; // sha256(JCS(fact without digest))
}

export type MintAccountState =
  | 'MINT' // initialized mint owned by SPL Token or Token-2022 with valid layout
  | 'NOT_FOUND'
  | 'NOT_TOKEN_PROGRAM' // owner is not SPL Token / Token-2022
  | 'NOT_MINT' // owned by a token program but not a mint (e.g. token account / multisig)
  | 'INVALID_LAYOUT'
  | 'UNINITIALIZED';

export type TokenProgram = 'SPL_TOKEN' | 'TOKEN_2022';

export type ExtensionDisposition = 'ALLOW' | 'REVIEW' | 'BLOCK';

export interface MintExtension {
  type: number; // Token-2022 ExtensionType discriminator
  name: string; // known name or 'Unknown'
  known: boolean;
  detail: Record<string, string | number | boolean | null>;
}

export interface MintAccountInfo {
  state: MintAccountState;
  program: TokenProgram | null;
  ownerProgram: string | null;
  dataLength: number | null;
  decimals: number | null;
  supplyRaw: string | null; // u64 base-10 string
  mintAuthority: string | null;
  freezeAuthority: string | null;
  extensions: MintExtension[];
  slot: string | null;
}

/** Each evidence field the policy reads, with status and the fact IDs that back it. */
export interface EvidenceField<T> {
  status: FactStatus;
  value: T | null;
  factIds: string[];
  observedAt: string | null; // provider/source timestamp, null if none supplied
  fetchedAt: string | null;
  note?: string;
}

export interface PoolSelection {
  address: string;
  orientation: 'BASE' | 'QUOTE'; // which side of the pool is the intent mint
  counterpartMint: string;
  reserveUsd: string; // provider-reported total pool reserve in USD (not executable depth)
  dex: string | null;
  candidates: number; // eligible pools considered
  name: string | null; // hostile text, display-escaped
}

export interface PricePoint {
  priceUsd: string; // USD per 1 whole token of the intent mint
  pool: string;
  tradeTx: string | null;
}

export interface Return5mInput {
  closeNow: string;
  close5m: string;
  tNow: string;
  t5m: string;
  pool: string;
}

export interface TopAccountsInput {
  rawAmounts: string[]; // raw base-unit amounts for unique top token accounts (not owners)
  sampleSize: number;
  slot: string | null;
}

/** CoinGecko holders distribution (beta): share of total supply held by the top-20 holders (all wallet types). Calibration C2. */
export interface HolderConcentrationInput {
  top20SharePct: string; // decimal percent string, e.g. "71.0616" (= top_10 + 11_20)
  holdersCount: string | null;
  lastUpdated: string; // provider timestamp (also EvidenceField.observedAt)
}

/**
 * Provider-reported listing context (CoinGecko token info). Used ONLY to choose between refusal types (BLOCK vs REVIEW)
 * for administrative Token-2022 capabilities; it can never produce or upgrade to ALLOW. A listing is not vetting of the
 * issuer: CoinGecko states that token metadata is unvetted unless GeckoTerminal-verified, and meme coins can carry both.
 */
export interface IssuerContextInput {
  listedOnCoinGecko: boolean | null; // a CoinGecko coin id exists for this token (a listing, not an issuer vetting)
  gtVerified: boolean | null; // GeckoTerminal-verified metadata (image, links, description), not an issuer vetting
  honeypot: 'yes' | 'no' | 'unknown' | null; // CoinGecko security flag `is_honeypot`
}

export type CapabilityClass =
  | 'ISSUER_ADMINISTRATION'
  | 'SUPPLY_CONTROL'
  | 'TRANSFER_LOGIC'
  | 'TRANSFER_RESTRICTION'
  | 'ECONOMIC_TERMS'
  | 'PRIVACY'
  | 'PROVIDER_SECURITY_FLAG'
  | 'UNKNOWN';

/** Explainable assessment of one token capability: a capability is a power someone holds, not an accusation. */
export interface CapabilityAssessment {
  capability: string; // e.g. PERMANENT_DELEGATE, FREEZE_AUTHORITY, TRANSFER_HOOK
  class: CapabilityClass;
  active: boolean;
  controller: string | null; // decoded authority / delegate / program address when available
  effect: string; // what it technically enables
  legitimateUses: string; // common legitimate reasons issuers use it
  agentRisk: string; // why it matters for an autonomous acquisition
  disposition: ExtensionDisposition;
  basis: string; // why this disposition under this policy (incl. context); deterministic text
  factIds: string[];
}

/** Downgrade-only challenge produced by an optional (planner-selected) read tool. */
export interface ChallengeFinding {
  code: 'CHALLENGE_DISCREPANCY';
  tool: string;
  factIds: string[];
  summary: string; // server-generated text; never model text
}

export interface PolicyEvidence {
  network: EvidenceField<{ genesisHash: string; matchesMainnet: boolean }>;
  mintAccount: EvidenceField<MintAccountInfo>;
  supplyCheck: EvidenceField<{ supplyRaw: string; decimals: number; slot: string | null }>;
  topAccounts: EvidenceField<TopAccountsInput>;
  /** Optional provider listing context (calibration C5). Missing/not OK => not provider-listed (stricter refusal type). */
  issuerContext?: EvidenceField<IssuerContextInput>;
  /** Optional alternative concentration source (calibration C2). Undefined/not OK => not available. */
  holderConcentration?: EvidenceField<HolderConcentrationInput>;
  pool: EvidenceField<PoolSelection>;
  pricePrimary: EvidenceField<PricePoint>;
  priceSecondary: EvidenceField<PricePoint>;
  return5m: EvidenceField<Return5mInput>;
  findings: ChallengeFinding[];
  /** Global conditions known before evaluation (provider degraded, access ended, kill switch). */
  conditions: Array<'PROVIDER_DEGRADED' | 'PROVIDER_ACCESS_ENDED' | 'KILL_SWITCH_ACTIVE'>;
}

export type ReasonSeverity = 'BLOCK' | 'REVIEW' | 'INFO';

/** Stable reason ordering: the array order below is the canonical sort order. */
export const REASON_CODES = [
  // BLOCK
  'MINT_NOT_FOUND',
  'ACCOUNT_NOT_A_MINT',
  'MINT_UNINITIALIZED',
  'DISALLOWED_EXTENSION',
  'NOTIONAL_ABOVE_CAP',
  'RESERVE_BELOW_MINIMUM',
  'EXPOSURE_ABOVE_MAXIMUM',
  'PROVIDER_HONEYPOT_FLAG',
  // REVIEW
  'KILL_SWITCH_ACTIVE',
  'PROVIDER_ACCESS_ENDED',
  'PROVIDER_DEGRADED',
  'NETWORK_UNVERIFIED',
  'REQUIRED_EVIDENCE_MISSING',
  'REQUIRED_EVIDENCE_ERROR',
  'REQUIRED_EVIDENCE_INVALID',
  'REQUIRED_EVIDENCE_STALE',
  'TIMESTAMP_IN_FUTURE',
  'PRICE_STALE',
  'PRICE_CROSS_CHECK_UNAVAILABLE',
  'PRICE_TIMESTAMPS_UNALIGNED',
  'PRICE_DIVERGENCE_ABOVE_MAXIMUM',
  'RETURN_5M_ABOVE_MAXIMUM',
  'TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM',
  'SUPPLY_MISMATCH',
  'UNKNOWN_EXTENSION',
  'REVIEW_EXTENSION',
  'MINT_AUTHORITY_ACTIVE',
  'FREEZE_AUTHORITY_ACTIVE',
  'CHALLENGE_DISCREPANCY',
  'RECEIPT_WINDOW_CLOSED',
  'PROVIDER_LISTED_ADMIN_CAPABILITY',
  // INFO
  'RETURN_5M_UNAVAILABLE',
  'SINGLE_PROVIDER_FAMILY',
  'CONCENTRATION_FROM_HOLDERS',
  'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

export interface Reason {
  code: ReasonCode;
  severity: ReasonSeverity;
  field: string | null; // evidence field name, when applicable
  message: string; // deterministic, server-generated
  factIds: string[];
}

export interface DerivedMetric {
  name: 'exposureRatio' | 'priceDivergence' | 'absReturn5m' | 'topAccountShare' | 'priceAgeSec' | 'marketSnapshotAgeSec' | 'rpcAgeSec';
  formula: string;
  label: string;
  value: string | null; // display decimal (exact when terminating, else 12dp halfEven, marked approximate)
  approximate: boolean;
  threshold: string | null;
  comparator: '<' | '<=' | '>' | '>=' | null; // the violating comparison
  status: 'OK' | 'VIOLATION' | 'UNAVAILABLE';
  inputs: string[]; // fact ids
}

export interface PolicyConfig {
  id: PolicyId;
  version: number;
  description: string;
  maxNotionalUsd: string;
  minPoolReserveUsd: string;
  maxExposureRatio: string;
  maxPriceDivergence: string;
  priceAlignmentToleranceSec: number;
  maxAbsReturn5m: string;
  return5mToleranceSec: number;
  maxTopAccountShare: string;
  topAccountsSample: number;
  requireTopAccounts: boolean; // concentration evidence required (chain top accounts OR CoinGecko holders, see C2)
  holderConcentrationMaxAgeSec?: number; // C2: max age of CoinGecko holders data (provider last_updated)
  eligibleCounterpartMints?: string[]; // pools must pair the mint with one of these assets (anti reserve-inflation)
  /**
   * C5: when set, a provider listing (CoinGecko coin id or GeckoTerminal-verified metadata) turns contextual administrative
   * BLOCKs into REVIEW (never ALLOW). A listing is not vetting of the issuer and does not establish legitimacy.
   */
  administrativeCapabilityContext?: 'PROVIDER_LISTED_SELECTS_REVIEW';
  requirePriceCrossCheck: boolean;
  marketPriceMaxAgeSec: number;
  marketSnapshotMaxAgeSec: number;
  rpcMaxAgeSec: number;
  receiptTtlSec: number;
  maxClockSkewSec: number;
  mintAuthority: 'ALLOW' | 'REVIEW';
  freezeAuthority: 'ALLOW' | 'REVIEW';
  extensionRules: Record<string, ExtensionDisposition>; // key: decimal ExtensionType
  unknownExtension: 'REVIEW' | 'BLOCK';
}

export interface PolicyResult {
  decision: Decision;
  reasons: Reason[];
  coverage: { valid: number; required: number };
  metrics: DerivedMetric[];
  /** Explainable token capability assessments (C5). Optional for backward compatibility. */
  capabilities?: CapabilityAssessment[];
  evaluatedAt: string;
  /** Receipt expiry for this decision: min(now+TTL, required-evidence deadlines). */
  expiresAt: string;
}

export interface ReceiptPayload {
  version: 1;
  receiptId: string;
  issuer: string;
  audience: string;
  environment: Environment;
  intentHash: string;
  policyHash: string;
  evidenceDigest: string;
  revision: number;
  decision: Decision;
  issuedAt: string;
  expiresAt: string;
  kid: string;
  alg: 'Ed25519';
}

export interface SignedReceipt {
  payload: ReceiptPayload;
  signature: string; // base64url, 86 chars
}

export type ReceiptState = 'CURRENT' | 'SUPERSEDED' | 'REVOKED' | 'EXPIRED';

export interface ReceiptStatus {
  receiptId: string;
  environment: Environment;
  state: ReceiptState;
  decision: Decision;
  revision: number;
  currentRevision: number;
  issuedAt: string;
  expiresAt: string;
  checkedAt: string;
  policyHash: string;
  policyCurrent: boolean;
  revokedReason: string | null;
  /**
   * Additive (ops review fix): SHA-256 hex of the UTF-8 RFC 8785 JCS of the stored, signed receipt payload. Binds the status to
   * the exact payload SENTINEL issued (intentHash, evidenceDigest, audience, ...), so a receipt re-signed with a stolen key for
   * another intent never matches the status of a genuine receipt id. Always sent by this Worker; verifiers refuse a mismatch.
   */
  payloadHash?: string;
}

export interface PublicKeyEntry {
  kid: string;
  kty: 'OKP';
  crv: 'Ed25519';
  alg: 'Ed25519';
  x: string; // base64url public key
  use: 'sig';
  status: 'active' | 'retiring' | 'revoked';
  notBefore: string;
  notAfter: string;
}

export interface KeySet {
  issuer: string;
  environment: Environment;
  keys: PublicKeyEntry[];
}

export type AiStatus = 'OK' | 'DEGRADED' | 'DISABLED' | 'BLOCKED' | 'TIMEOUT' | 'BUDGET_EXHAUSTED' | 'INVALID_OUTPUT';

export interface AgentToolCall {
  tool: string;
  args: Record<string, string>;
  round: number;
  accepted: boolean;
  rejectionReason: string | null;
  outcome: 'OK' | 'ERROR' | 'SKIPPED' | 'REJECTED';
  factIds: string[];
  ms: number | null;
}

export interface AgentSentence {
  text: string;
  evidenceIds: string[];
  origin: 'MODEL' | 'SERVER'; // numeric sentences are always SERVER-generated
}

export interface AgentTrace {
  status: AiStatus;
  provider: string | null; // e.g. 'cloudflare-workers-ai'
  model: string | null;
  rounds: number;
  modelCalls: Array<{ phase: 'PLAN' | 'EXPLAIN'; ok: boolean; ms: number; inputTokens: number | null; outputTokens: number | null; error: string | null }>;
  questions: string[];
  uncertainties: string[];
  toolCalls: AgentToolCall[];
  rejected: Array<{ kind: 'UNKNOWN_TOOL' | 'BAD_ARGS' | 'OVER_BUDGET' | 'UNKNOWN_EVIDENCE_ID' | 'NUMERIC_CLAIM' | 'POLICY_OVERRIDE' | 'SCHEMA'; detail: string }>;
  explanation: AgentSentence[];
  note: string; // e.g. "AI never decides; decision is deterministic policy output"
}

export interface ProviderCallRecord {
  provider: 'COINGECKO_REST' | 'COINGECKO_WS' | 'SOLANA_RPC' | 'WORKERS_AI';
  route: string;
  at: string;
  ms: number;
  httpStatus: number | null;
  /**
   * 'DISABLED' (additive, release review HOSTED-4): not attempted because the provider is switched off or not configured
   * (e.g. no CoinGecko key, live provider calls disabled, kill switch, provider access ended). 'BUDGET_DENIED' is reserved
   * for an exhausted minute/daily cap or an unavailable budget store.
   */
  outcome: 'OK' | 'HTTP_ERROR' | 'TIMEOUT' | 'INVALID' | 'BUDGET_DENIED' | 'CIRCUIT_OPEN' | 'DISABLED' | 'NETWORK_ERROR' | 'TOO_LARGE';
}

export interface Attribution {
  text: string; // e.g. "Market data provided by CoinGecko (GeckoTerminal onchain data)"
  links: Array<{ label: string; url: string }>;
}

export interface Assessment {
  schemaVersion: 1;
  assessmentId: string;
  environment: Environment;
  createdAt: string;
  requestId: string;
  intent: NormalizedIntent;
  intentHash: string;
  policy: { id: PolicyId; version: number; hash: string };
  decision: Decision;
  reasons: Reason[];
  coverage: { valid: number; required: number };
  metrics: DerivedMetric[];
  capabilities: CapabilityAssessment[];
  evidence: { facts: NormalizedFact[]; digest: string; attribution: Attribution };
  agent: AgentTrace;
  receipt: SignedReceipt;
  subject: { revision: number; watchId: string | null };
  providerCalls: ProviderCallRecord[];
  timings: { totalMs: number; collectMs: number; aiMs: number };
  limitations: string[];
}

export type WatchLifecycle = 'ACTIVE' | 'STOPPED' | 'EXPIRED';
export type StreamStatus = 'CONNECTED' | 'CONNECTING' | 'DISCONNECTED' | 'DISABLED' | 'DEGRADED';

export interface WatchState {
  watchId: string;
  environment: Environment;
  intent: NormalizedIntent;
  intentHash: string;
  lifecycle: WatchLifecycle;
  degraded: boolean;
  degradedReasons: string[];
  createdAt: string;
  expiresAt: string;
  revision: number;
  /** The subject's latest receipt, whatever its state (see currentReceiptState). */
  currentReceiptId: string | null;
  /** Non-null only while the watch is ACTIVE and currentReceiptState is CURRENT: never a revoked, superseded or expired receipt's decision. */
  currentDecision: Decision | null;
  /**
   * Additive (release review CORRECTNESS-6): read-time state of currentReceiptId, same rule as GET /receipts/:id/status
   * (null when the subject has no receipt yet). Always sent by this Worker.
   */
  currentReceiptState?: 'CURRENT' | 'SUPERSEDED' | 'REVOKED' | 'EXPIRED' | null;
  currentReceiptExpiresAt: string | null;
  lastCheckAt: string | null;
  nextCheckAt: string | null;
  checks: number;
  stream: StreamStatus;
  lastEventSeq: number;
}

export const WATCH_EVENT_TYPES = [
  'WATCH_STARTED',
  'RECHECK_TRIGGERED',
  'ASSESSMENT_ISSUED',
  'DECISION_CHANGED',
  'NO_CHANGE',
  'RECEIPT_SUPERSEDED',
  'RECEIPT_REVOKED',
  'STREAM_UPDATE',
  'STREAM_DEGRADED',
  'STREAM_RESTORED',
  'BUDGET_DEGRADED',
  'WATCH_STOPPED',
  'WATCH_EXPIRED',
  'REPLAY_INJECTION',
] as const;
export type WatchEventType = (typeof WATCH_EVENT_TYPES)[number];

export interface WatchEvent {
  seq: number;
  watchId: string;
  type: WatchEventType;
  at: string;
  revision: number;
  data: Record<string, string | number | boolean | null>;
}

export type ApiErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'PROVIDER_UNAVAILABLE'
  | 'BUDGET_EXHAUSTED'
  | 'KILL_SWITCH'
  | 'INTERNAL';

export interface ApiErrorBody {
  error: { code: ApiErrorCode; message: string; requestId: string; retryable: boolean };
}

/** Budget gate shared by every provider path (REST, RPC, AI). Persisted by the server. */
export type BudgetPriority = 'interactive' | 'background';
export type BudgetDenial = 'MINUTE_CAP' | 'DAILY_CAP' | 'CIRCUIT_OPEN' | 'ACCESS_ENDED' | 'DISABLED';
/**
 * `circuit: false` records a failure in provider health without counting it toward the provider circuit (a method that is slow
 * by nature and whose loss other evidence covers must not cut off every other call to that provider).
 * `health: false` records raw `last_failure_at` without bumping `last_core_failure_at` (so non-core heavy reads or absorbed
 * failover refusals do not stick `/api/v1/health` in `degraded`); `health: true` forces `last_core_failure_at` to update even
 * on a 403/429 refusal (used when every configured RPC endpoint fails a core read).
 */
export interface BudgetReportOptions {
  circuit?: boolean;
  health?: boolean;
}
export interface BudgetGate {
  reserve(provider: ProviderCallRecord['provider'], units: number, priority: BudgetPriority): Promise<{ ok: true } | { ok: false; reason: BudgetDenial }>;
  report(provider: ProviderCallRecord['provider'], outcome: ProviderCallRecord['outcome'], httpStatus: number | null, opts?: BudgetReportOptions): Promise<void> | void;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
