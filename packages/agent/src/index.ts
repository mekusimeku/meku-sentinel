/**
 * @sentinel/agent: bounded AI planner/explainer (docs/INTERFACES.md).
 * The model selects read-only evidence tools and writes evidence-cited prose; it never decides.
 */
export type {
  AgentInput,
  AgentToolPort,
  EvidenceBundle,
  ExplainInput,
  ModelCompletion,
  ModelProvider,
  ModelRequest,
  PlannerOutput,
  PoolCandidate,
  ToolRunResult,
  ToolSpec,
} from './ports';
export { runPlanner } from './planner';
export { explain, serverSentences } from './explain';
export {
  workersAiProvider,
  withAiBudget,
  buildWorkersAiInput,
  normalizeWorkersAiOutput,
  modelProfile,
  ModelCallError,
  type ModelErrorCode,
  type ModelProfile,
  type WorkersAiBinding,
} from './provider';
export { AGENT_LIMITS, AGENT_NOTE, AI_PROVIDER_ID, DEFAULT_AI_MODEL, AI_DAILY_REQUEST_CAP, NO_OPTIONAL_CHECK_NOTE, NO_USABLE_TOOL_NOTE } from './limits';
export { newTrace, inactiveTrace, worseStatus } from './trace';
export { checkProse, cleanText, dataText, type ProseCheck } from './text';
export { PLAN_SYSTEM_PROMPT, explainSystemPrompt, buildPlanUser, buildExplainUser, promptDecimal } from './prompts';
export { planSchema, explainSchema } from './schemas';
export { resolveDeadline } from './deadline';
