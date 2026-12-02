/**
 * Vertical-slice fallback used ONLY when packages/agent is not yet present in the build (build/test alias).
 * No model is called; the trace says so. It never fabricates AI output. Replaced by @sentinel/agent when merged.
 */
import type { AgentSentence, AgentTrace, ChallengeFinding, Clock, NormalizedFact, NormalizedIntent, PolicyResult, ProviderCallRecord } from '@sentinel/contracts';

export interface ModelProvider { readonly provider: string; readonly model: string; complete(req: { system: string; user: string; jsonSchema: Record<string, unknown>; maxTokens: number; timeoutMs: number }): Promise<{ text: string; inputTokens: number | null; outputTokens: number | null }> }
export interface AgentToolPort { specs(): readonly unknown[]; run(tool: string, args: Record<string, string>): Promise<unknown> }

export function workersAiProvider(_ai: unknown, model: string): ModelProvider {
  return { provider: 'cloudflare-workers-ai', model, complete: async () => { throw new Error('AI planner not in this build'); } };
}

const NOTE = 'AI planner not in this build (vertical slice). Decisions come from the deterministic policy; explanation sentences are server-generated.';

export async function runPlanner(_p: ModelProvider | null, _t: AgentToolPort, _i: unknown): Promise<{ trace: AgentTrace; facts: NormalizedFact[]; findings: ChallengeFinding[]; calls: ProviderCallRecord[] }> {
  return {
    trace: { status: 'DISABLED', provider: null, model: null, rounds: 0, modelCalls: [], questions: [], uncertainties: [], toolCalls: [], rejected: [], explanation: [], note: NOTE },
    facts: [], findings: [], calls: [],
  };
}

export function serverSentences(result: PolicyResult, _facts: NormalizedFact[]): AgentSentence[] {
  const out: AgentSentence[] = [{ text: `Decision ${result.decision} under demo-conservative-v1 (coverage ${result.coverage.valid}/${result.coverage.required}).`, evidenceIds: [], origin: 'SERVER' }];
  for (const r of result.reasons.slice(0, 8)) out.push({ text: `${r.severity}: ${r.message}`, evidenceIds: r.factIds.slice(0, 6), origin: 'SERVER' });
  for (const m of result.metrics) if (m.value !== null) out.push({ text: `${m.label}: ${m.value}${m.threshold ? ` (threshold ${m.threshold})` : ''}.`, evidenceIds: m.inputs.slice(0, 6), origin: 'SERVER' });
  return out;
}

export async function explain(_p: ModelProvider | null, a: { intent: NormalizedIntent; result: PolicyResult; facts: NormalizedFact[]; deadlineMs: number; clock: Clock; trace: AgentTrace }): Promise<AgentTrace> {
  return { ...a.trace, explanation: serverSentences(a.result, a.facts) };
}
