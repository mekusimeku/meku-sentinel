import type { CgAuthFailure, CgPlan, CgPlanSetting } from './cgplan';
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
  /**
   * baseUrl: https://pro-api.coingecko.com/api/v3 (paid plans) or https://api.coingecko.com/api/v3 (Demo); anything else is
   * refused. The key is sent only as the header bound to the root in use (x-cg-pro-api-key / x-cg-demo-api-key).
   * Additive, optional (CoinGecko plan support, 2026-12-03):
   *  - plan: 'auto' (default) starts at baseUrl's plan and switches once per request when CoinGecko answers the documented
   *    wrong-key-type code (10011 at the paid root, 10010 at the Demo root); 'pro' / 'demo' fix the plan (its root is used
   *    whatever baseUrl says) and never switch;
   *  - onPlanDetected: called when 'auto' switched plans (so the caller can persist it);
   *  - onAuthFailure: called when CoinGecko refused the key (KEY_REJECTED / WRONG_KEY_TYPE, numeric error code only).
   */
  coingecko: {
    baseUrl: string;
    apiKey: string | null;
    plan?: CgPlanSetting;
    onPlanDetected?: (plan: CgPlan) => void;
    onAuthFailure?: (f: CgAuthFailure) => void;
  };
  /**
   * rpcUrl first, then fallbackRpcUrls in order; the first endpoint whose genesis proves mainnet is pinned for the collection.
   * Optional `fallbackCooldown` (URL -> epoch ms until which a fallback that refused `getGenesisHash` with 403/429 is skipped)
   * lets long-lived callers (e.g. Durable Objects) avoid repeated fallback thrashing without introducing global mutable state.
   */
  solana: { rpcUrl: string; fallbackRpcUrls?: string[]; fallbackCooldown?: Map<string, number> };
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
