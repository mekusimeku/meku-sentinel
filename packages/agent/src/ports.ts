/**
 * Local structural mirrors of the @sentinel/evidence types the agent needs (docs/INTERFACES.md).
 * Declared here so the agent does not import evidence code; TypeScript structural typing makes the
 * real evidence types assignable to these. Shared domain types come only from @sentinel/contracts.
 */
import type {
  AgentTrace,
  ChallengeFinding,
  Clock,
  NormalizedFact,
  NormalizedIntent,
  PolicyEvidence,
  PolicyResult,
  ProviderCallRecord,
} from '@sentinel/contracts';

export interface PoolCandidate {
  address: string;
  orientation: 'BASE' | 'QUOTE';
  counterpartMint: string;
  reserveUsd: string;
  dex: string | null;
  name: string | null; // hostile provider text
}

export interface EvidenceBundle {
  mint: string;
  facts: NormalizedFact[];
  evidence: PolicyEvidence;
  pools: PoolCandidate[];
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

export interface ModelRequest {
  system: string;
  user: string;
  jsonSchema: Record<string, unknown>;
  maxTokens: number;
  timeoutMs: number;
}

export interface ModelCompletion {
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface ModelProvider {
  readonly provider: string;
  readonly model: string;
  complete(req: ModelRequest): Promise<ModelCompletion>;
}

export interface AgentToolPort {
  specs(): readonly ToolSpec[];
  run(tool: string, args: Record<string, string>): Promise<ToolRunResult>;
}

export interface AgentInput {
  intent: NormalizedIntent;
  bundle: EvidenceBundle;
  provisional: PolicyResult;
  maxToolCalls: number;
  maxRounds: number;
  /** Absolute deadline in Clock milliseconds shared by PLAN and EXPLAIN (see resolveDeadline). */
  deadlineMs: number;
  clock: Clock;
}

export interface PlannerOutput {
  trace: AgentTrace;
  facts: NormalizedFact[];
  findings: ChallengeFinding[];
  calls: ProviderCallRecord[];
}

export interface ExplainInput {
  intent: NormalizedIntent;
  result: PolicyResult;
  facts: NormalizedFact[];
  deadlineMs: number;
  clock: Clock;
  trace: AgentTrace;
}
