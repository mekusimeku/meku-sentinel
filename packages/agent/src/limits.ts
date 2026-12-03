/** Server-owned bounds for the AI planner/explainer. The model can never change these. */
export const AGENT_LIMITS = Object.freeze({
  /** Hard ceilings; AgentInput.maxToolCalls / maxRounds are clamped to these. */
  maxToolCalls: 6,
  maxRounds: 2,
  maxQuestions: 4,
  maxUncertainties: 6,
  maxClaimIds: 16,
  /**
   * What the PLAN prompt asks for (rule 7). Smaller than the trace caps above, which stay the hard bound on what is kept
   * when a model ignores the request. Output length is the main PLAN latency driver (docs/AI_PROVIDER.md).
   */
  planAskQuestions: 2,
  planAskUncertainties: 2,
  planAskWords: 15,
  planAskClaimIds: 6,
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
  /**
   * Visible-output caps. Measured live (gpt-oss-20b): PLAN 209-359 and EXPLAIN 174-321 completion tokens in total,
   * hidden reasoning included; PLAN with a pool catalog and no brevity rule 410-648 (hosted JUP prompt, 2026-12-03), so
   * PLAN asks for a short answer (planAsk*) and is capped at 320 + the reasoning allowance. A runaway-reasoning completion (observed: 1,900 tokens, 14.9 s, no content) must end
   * inside the per-call cap so the bounded repair attempt can still run.
   */
  planMaxTokens: 320,
  explainMaxTokens: 450,
});

export const AI_PROVIDER_ID = 'cloudflare-workers-ai';

/**
 * Default runtime model, chosen from the measured live checks (docs/AI_PROVIDER.md). gpt-oss-20b measured
 * 2026-12-02 ~14:17-14:20 UTC: PLAN 3.0-3.4 s, EXPLAIN 2.1-3.5 s, 21-39 Neurons per request (gpt-oss-120b measured
 * 10.3 s / 11.9 s at the same time, above the 9 s per-call cap). Fitted rates for 20b: ~0.0182 Neurons per input
 * token and ~0.0272 per output token. Worst case per request at these bounds (prompt <= ~14,900 characters with
 * the system prompt and schema, at most 800 output tokens = 450 + 350 reasoning allowance): ~97 Neurons at the measured
 * ~3.6 characters per token (~4,100 input tokens), ~157 Neurons at a pessimistic 2 characters per token (base58-dense).
 */
export const DEFAULT_AI_MODEL = '@cf/openai/gpt-oss-20b';

/**
 * Daily Workers AI request cap, mirroring the worker default (`AI_DAILY_CALL_CAP`, apps/worker/src/env.ts, 50; max 53).
 * The worker enforces it through its BudgetGate (provider WORKERS_AI, one unit per model request, applied with
 * withAiBudget); this constant is documentation and a default, not the enforcement point. The cap is shared by
 * every user of one deployment, and AI runs only for interactive assessments (background re-checks pass no
 * provider). One assessment uses 1 request (EXPLAIN only, when no optional tool can run) or typically 2 (PLAN +
 * EXPLAIN); the theoretical maximum is 12 (two PLAN rounds and EXPLAIN, each with one repair attempt, each request
 * possibly hedged once), far fewer under the deadlines. Every request counts. After the cap the AI status is
 * BUDGET_EXHAUSTED and assessments stay deterministic.
 * Neurons at the cap: ~4,850 worst case at the measured token ratio and ~7,850 at the pessimistic ratio, both under
 * the docs-stated (unverified) 10,000 per day free allocation; ~1,100-2,000 at the measured typical cost.
 * The worker clamps any configured value to at most 53 (53 x 157 = 8,321).
 */
export const AI_DAILY_REQUEST_CAP = 50;

export const AGENT_NOTE =
  'The AI selects read-only evidence tools and writes explanations; it never decides. Decisions come from the deterministic policy.';

/**
 * Server signal appended to AgentTrace.note whenever no optional read-only check finished OK (AI disabled,
 * failed or timed out, an empty plan, or every selected check rejected, skipped or failed). Which optional
 * checks run is the model's choice and hostile token metadata reaches the PLAN prompt, so consumers must be
 * able to see that the decision rests on the mandatory evidence alone.
 */
export const NO_OPTIONAL_CHECK_NOTE = 'No optional read-only check completed: the decision rests on the mandatory evidence only.';
/** Trace note when PLAN is skipped because no offered tool could run (no eligible pool, or no market-data access). */
export const NO_USABLE_TOOL_NOTE = 'No optional read-only check was available for this evidence (no eligible pool or no market-data access), so the planner was not called.';
