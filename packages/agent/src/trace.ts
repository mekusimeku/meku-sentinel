import type { AgentTrace, AiStatus, ProviderCallRecord } from '@sentinel/contracts';
import { AGENT_NOTE } from './limits';
import type { ModelProvider } from './ports';
import { ModelCallError } from './provider';

/** Severity order used when merging statuses: a later problem never hides an earlier, worse one. */
const RANK: Readonly<Record<AiStatus, number>> = {
  OK: 0,
  DEGRADED: 1,
  INVALID_OUTPUT: 2,
  BUDGET_EXHAUSTED: 3,
  TIMEOUT: 4,
  DISABLED: 5,
  BLOCKED: 6,
};

export function worseStatus(a: AiStatus, b: AiStatus): AiStatus {
  return RANK[b] > RANK[a] ? b : a;
}

export function newTrace(provider: ModelProvider | null): AgentTrace {
  return {
    status: provider ? 'OK' : 'DISABLED',
    provider: provider ? provider.provider : null,
    model: provider ? provider.model : null,
    rounds: 0,
    modelCalls: [],
    questions: [],
    uncertainties: [],
    toolCalls: [],
    rejected: [],
    explanation: [],
    note: AGENT_NOTE,
  };
}

/** Trace for an assessment where the AI was not run at all (e.g. runtime AI not configured -> BLOCKED). */
export function inactiveTrace(status: Extract<AiStatus, 'DISABLED' | 'BLOCKED' | 'BUDGET_EXHAUSTED'>): AgentTrace {
  return { ...newTrace(null), status };
}

export type ModelCallFailure = 'TIMEOUT' | 'PROVIDER_ERROR' | 'EMPTY_OUTPUT' | 'TOO_LARGE' | 'ASYNC_UNSUPPORTED' | 'BUDGET_DENIED';

/** Map anything a provider threw to a fixed code (raw messages are never kept). */
export function failureCode(e: unknown): ModelCallFailure {
  if (e instanceof ModelCallError) return e.code;
  if (e instanceof Error && e.name === 'DeadlineExceeded') return 'TIMEOUT';
  return 'PROVIDER_ERROR';
}

export function statusForFailure(code: ModelCallFailure): AiStatus {
  switch (code) {
    case 'TIMEOUT':
      return 'TIMEOUT';
    case 'BUDGET_DENIED':
      return 'BUDGET_EXHAUSTED';
    case 'EMPTY_OUTPUT':
    case 'TOO_LARGE':
      return 'INVALID_OUTPUT';
    default:
      return 'DEGRADED';
  }
}

export function callOutcome(code: ModelCallFailure | null, invalid: boolean): ProviderCallRecord['outcome'] {
  if (code === null) return invalid ? 'INVALID' : 'OK';
  switch (code) {
    case 'TIMEOUT':
      return 'TIMEOUT';
    case 'BUDGET_DENIED':
      return 'BUDGET_DENIED';
    case 'TOO_LARGE':
      return 'TOO_LARGE';
    case 'EMPTY_OUTPUT':
      return 'INVALID';
    default:
      return 'NETWORK_ERROR';
  }
}
