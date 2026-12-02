import type {
  BudgetGate,
  BudgetPriority,
  ChallengeFinding,
  Clock,
  FetchLike,
  NormalizedFact,
  PolicyEvidence,
  ProviderCallRecord,
} from '@sentinel/contracts';

/**
 * Optional scheduling seam (additive to the frozen interface): lets tests replace the retry backoff
 * sleep and jitter source. Production code never needs to set it.
 */
export interface EvidenceRuntime {
  sleep?: (ms: number) => Promise<void>;
  /** Uniform [0, 1) source used only for retry jitter (never for money/prices). */
  random?: () => number;
}

export interface EvidenceDeps {
  fetch: FetchLike;
  clock: Clock;
  budget: BudgetGate;
  priority: BudgetPriority;
  coingecko: { baseUrl: string; apiKey: string | null }; // key sent only as x-cg-pro-api-key header
  /** rpcUrl first, then fallbackRpcUrls in order; the first endpoint whose genesis proves mainnet is pinned for the collection. */
  solana: { rpcUrl: string; fallbackRpcUrls?: string[] };
  /**
   * collectionBudgetMs (additive, optional): overall budget on the injected clock for ONE collectMandatoryEvidence or
   * runOptionalTool call, counted from its start (capped at MAX_COLLECTION_BUDGET_MS). Requests not started before it ends
   * become ERROR ('not started: evidence collection deadline reached') with no budget reservation and no call record;
   * attempt timeouts are clamped to the time left and no retry is scheduled past it. Unset => no overall deadline.
   */
  limits?: { timeoutMs?: number; maxBodyBytes?: number; maxRetries?: number; collectionBudgetMs?: number };
  runtime?: EvidenceRuntime;
}

/** Pool activity counters copied from the already-fetched pool snapshot (used by pool_activity_context). */
export interface PoolActivity {
  buysM5: number | null;
  sellsM5: number | null;
  buysH1: number | null;
  sellsH1: number | null;
  volumeUsdM5: string | null;
  volumeUsdH1: string | null;
}

export interface PoolCandidate {
  address: string;
  orientation: 'BASE' | 'QUOTE';
  counterpartMint: string;
  reserveUsd: string;
  dex: string | null;
  name: string | null;
  /** Additive optional field: m5/h1 activity from the token snapshot (no extra network call needed). */
  activity?: PoolActivity;
}

export interface EvidenceBundle {
  mint: string;
  facts: NormalizedFact[]; // all facts incl. derived ones
  evidence: PolicyEvidence; // policy input; findings: [] ; conditions: []
  pools: PoolCandidate[]; // eligible pools, sorted (reserve desc, address asc)
  calls: ProviderCallRecord[];
  context: { symbol: string | null; name: string | null }; // hostile text, for display/model data only
}

export interface ToolSpec {
  name: string;
  description: string;
  args: Record<string, { type: 'pool' | 'enum'; values?: string[] }>;
  costUnits: number;
}

export interface ToolRunResult {
  facts: NormalizedFact[];
  findings: ChallengeFinding[];
  calls: ProviderCallRecord[];
  summary: Record<string, string>;
}

export interface SyntheticParams {
  reserveUsd: string | null;
  priceStale: boolean;
  unknownExtension: boolean;
  priceDivergence: string;
  removePrice?: boolean;
}
