/** Server-owned bounds for the AI planner/explainer. The model can never change these. */
export const AGENT_LIMITS = Object.freeze({
  /** Hard ceilings; AgentInput.maxToolCalls / maxRounds are clamped to these. */
  maxToolCalls: 6,
  maxRounds: 2,
  maxQuestions: 4,
  maxUncertainties: 6,
  maxClaimIds: 16,
  maxSentences: 6,
  maxSentenceChars: 240,
  maxProseChars: 200,
  maxEvidenceIdsPerSentence: 6,
  /** Upper bound on the model's raw text we are willing to parse. */
  maxOutputChars: 32_000,
  /** Facts summarized into the PLAN prompt (the rest are counted, not listed). */
  maxPromptFacts: 48,
  /** Hard caps on the JSON user message (characters); evidence lines are dropped from the end to fit. */
  maxPlanUserChars: 12_000,
  maxExplainUserChars: 10_000,
  maxPromptPools: 8,
  /** Hostile display text (token name/symbol, pool names) is cut to this many code points. */
  maxHostileTextChars: 40,
  maxFactTextChars: 48,
  /**
   * Per-call caps (ms). The shared deadline always wins when it is earlier. Sized from the live check in
   * docs/AI_PROVIDER.md (single samples, 2026-12-02: PLAN 6.5-9.4 s, EXPLAIN 0.6-15.5 s across models).
   */
  planCallCapMs: 9_000,
  explainCallCapMs: 9_000,
  toolCallCapMs: 6_000,
  /** Time kept back for EXPLAIN while planning and running tools. */
  explainReserveMs: 8_000,
  /** A model call is not started with less time than this left. */
  minModelCallMs: 3_000,
  /** The optional second PLAN round only starts if at least this much time is left after the EXPLAIN reserve. */
  secondRoundMinMs: 7_000,
  /** A tool call is not started with less time than this left. */
  minToolCallMs: 500,
  /** If AgentInput.deadlineMs is below this it is treated as a duration from the start clock reading. */
  relativeDeadlineThresholdMs: 86_400_000,
  planMaxTokens: 700,
  explainMaxTokens: 700,
});

export const AI_PROVIDER_ID = 'cloudflare-workers-ai';

/**
 * Default runtime model and a conservative usage cap, chosen from the measured live check
 * (docs/AI_PROVIDER.md). The cap is meant for the server's BudgetGate (provider WORKERS_AI,
 * one unit per model request, applied with withAiBudget); it is not a property of the model.
 * Estimated worst case per gpt-oss-120b request at these prompt/token bounds is about 250 Neurons
 * (largest allowed prompt, every output token used): 30 x 250 = 7,500, below the docs-stated
 * (account-UNVERIFIED) 10,000 Neurons/day. Measured typical is about 80 Neurons per request.
 */
export const DEFAULT_AI_MODEL = '@cf/openai/gpt-oss-120b';
export const AI_DAILY_REQUEST_CAP = 30;

export const AGENT_NOTE =
  'The AI selects read-only evidence tools and writes explanations; it never decides. Decisions come from the deterministic policy.';
