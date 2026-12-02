/**
 * Cloudflare Workers AI provider (binding `env.AI.run(model, input)`).
 * - Builds the request per model family (legacy Workers AI JSON mode vs OpenAI-style chat completions).
 * - Races every call against its timeout and aborts it when supported.
 * - Normalizes the response shapes seen on Workers AI into { text, inputTokens, outputTokens }.
 * - Never logs or returns prompts, and never surfaces raw provider error text.
 */
import type { BudgetGate, BudgetPriority } from '@sentinel/contracts';
import { raceTimeout } from './deadline';
import { AGENT_LIMITS, AI_PROVIDER_ID } from './limits';
import type { ModelCompletion, ModelProvider, ModelRequest } from './ports';

/** Minimal binding surface; the real `Ai` binding (with its optional options argument) is assignable. */
export interface WorkersAiBinding {
  run(model: string, input: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
}

export type ModelErrorCode = 'TIMEOUT' | 'PROVIDER_ERROR' | 'EMPTY_OUTPUT' | 'TOO_LARGE' | 'ASYNC_UNSUPPORTED' | 'BUDGET_DENIED';

/** Error with a fixed, non-sensitive code. Raw provider messages are deliberately dropped. */
export class ModelCallError extends Error {
  readonly code: ModelErrorCode;
  constructor(code: ModelErrorCode) {
    super(code);
    this.name = 'ModelCallError';
    this.code = code;
  }
}

/**
 * Request family per model. 'legacy' = Workers AI JSON mode (`json_schema` is the raw schema);
 * 'chat' = OpenAI chat-completions style (`json_schema: { name, schema, strict }`).
 */
export interface ModelProfile {
  format: 'legacy' | 'chat';
  /** Extra fields merged into the request (e.g. low reasoning effort for reasoning models). */
  extra: Record<string, unknown>;
  /** Added to maxTokens for models that spend output tokens on hidden reasoning. */
  reasoningTokenAllowance: number;
}

const PROFILES: Readonly<Record<string, ModelProfile>> = {
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast': { format: 'legacy', extra: {}, reasoningTokenAllowance: 0 },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { format: 'legacy', extra: {}, reasoningTokenAllowance: 0 },
  '@cf/openai/gpt-oss-120b': { format: 'chat', extra: { reasoning_effort: 'low' }, reasoningTokenAllowance: 600 },
  // 20b at ~127 tokens/s: PLAN and EXPLAIN 450 + 350 = 800 tokens (~6.3 s worst case, a runaway included), so a
  // runaway ends inside the 9 s call cap and the bounded repair attempt can still run. Normal: 174-359 tokens.
  '@cf/openai/gpt-oss-20b': { format: 'chat', extra: { reasoning_effort: 'low' }, reasoningTokenAllowance: 350 },
  '@cf/qwen/qwen3.8-27b': { format: 'chat', extra: { chat_template_kwargs: { enable_thinking: false } }, reasoningTokenAllowance: 0 },
};

export function modelProfile(model: string): ModelProfile {
  return PROFILES[model] ?? { format: 'legacy', extra: {}, reasoningTokenAllowance: 0 };
}

/** Exact `ai.run` input for a request (exported for tests and for the documented live check). */
export function buildWorkersAiInput(model: string, req: ModelRequest): Record<string, unknown> {
  const p = modelProfile(model);
  const maxTokens = Math.max(16, Math.floor(req.maxTokens)) + p.reasoningTokenAllowance;
  const response_format =
    p.format === 'legacy'
      ? { type: 'json_schema', json_schema: req.jsonSchema }
      : { type: 'json_schema', json_schema: { name: 'sentinel_output', schema: req.jsonSchema, strict: true } };
  return {
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.user },
    ],
    response_format,
    max_tokens: maxTokens,
    temperature: 0,
    ...p.extra,
  };
}

function tokenCount(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function usageOf(o: Record<string, unknown>): { inputTokens: number | null; outputTokens: number | null } {
  const u = isObj(o.usage) ? o.usage : {};
  return {
    inputTokens: tokenCount(u.prompt_tokens) ?? tokenCount(u.input_tokens),
    outputTokens: tokenCount(u.completion_tokens) ?? tokenCount(u.output_tokens),
  };
}

function asText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (isObj(v) || Array.isArray(v)) {
    // Legacy JSON mode can return the already-parsed object in `response`.
    try {
      return JSON.stringify(v);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Normalize the shapes Workers AI returns for text generation:
 *  - `{ response: string | object, usage: { prompt_tokens, completion_tokens } }` (legacy models)
 *  - `{ choices: [{ message: { content } }], usage }` (OpenAI chat-completions style)
 *  - `{ output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens, output_tokens } }` (Responses API)
 *  - a bare string
 */
export function normalizeWorkersAiOutput(raw: unknown): ModelCompletion {
  let text: string | null = null;
  let usage: { inputTokens: number | null; outputTokens: number | null } = { inputTokens: null, outputTokens: null };
  if (typeof raw === 'string') {
    text = raw;
  } else if (isObj(raw)) {
    usage = usageOf(raw);
    if ('response' in raw && raw.response !== null && raw.response !== undefined) {
      text = asText(raw.response);
    } else if (Array.isArray(raw.choices)) {
      const first: unknown = raw.choices[0];
      const msg = isObj(first) && isObj(first.message) ? first.message : null;
      text = msg ? asText(msg.content) : null;
    } else if (typeof raw.output_text === 'string') {
      text = raw.output_text;
    } else if (Array.isArray(raw.output)) {
      const parts: string[] = [];
      for (const item of raw.output.slice(0, 16)) {
        if (!isObj(item) || item.type !== 'message' || !Array.isArray(item.content)) continue;
        for (const c of item.content.slice(0, 16)) if (isObj(c) && c.type === 'output_text' && typeof c.text === 'string') parts.push(c.text);
      }
      text = parts.length ? parts.join('') : null;
    } else if (typeof raw.request_id === 'string') {
      throw new ModelCallError('ASYNC_UNSUPPORTED');
    }
  }
  if (text === null || text.trim().length === 0) throw new ModelCallError('EMPTY_OUTPUT');
  if (text.length > AGENT_LIMITS.maxOutputChars) throw new ModelCallError('TOO_LARGE');
  return { text, ...usage };
}

/** Optional hedging for tail latency (observed live: a minority of binding calls queue well past the normal 2-4 s). */
export interface HedgeOptions {
  /** Start one duplicate request if the first has not answered after this many ms. */
  afterMs: number;
  /** Must reserve the duplicate's budget unit; a false/denied answer means no hedge (the first call continues alone). */
  reserve: () => Promise<boolean>;
}

/**
 * Workers AI provider. With `hedge`, a call that has not answered after `hedge.afterMs` gets exactly one duplicate
 * request (its budget unit reserved first); the first usable answer wins and the other request is aborted. A leg that
 * fails while the other is still running does not end the call. The per-call timeout covers both legs.
 */
export function workersAiProvider(ai: WorkersAiBinding, model: string, hedge?: HedgeOptions): ModelProvider {
  return {
    provider: AI_PROVIDER_ID,
    model,
    async complete(req: ModelRequest): Promise<ModelCompletion> {
      const input = buildWorkersAiInput(model, req);
      const controllers: AbortController[] = [];
      const leg = (): Promise<ModelCompletion> => {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        if (controller) controllers.push(controller);
        return Promise.resolve()
          .then(() => ai.run(model, input, controller ? { signal: controller.signal } : undefined))
          .then(normalizeWorkersAiOutput);
      };
      const abortAll = () => {
        for (const c of controllers) {
          try {
            c.abort();
          } catch {
            /* aborting is best effort */
          }
        }
      };
      const race = new Promise<ModelCompletion>((resolve, reject) => {
        let pending = 0;
        let settled = false;
        let firstError: unknown = null;
        let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
        let reserving = false; // the hedge's budget reservation is in flight
        const fail = () => {
          if (settled) return;
          settled = true;
          if (hedgeTimer) clearTimeout(hedgeTimer);
          reject(firstError ?? new ModelCallError('PROVIDER_ERROR'));
        };
        const start = () => {
          pending++;
          leg().then(
            (v) => {
              if (settled) return;
              settled = true;
              if (hedgeTimer) clearTimeout(hedgeTimer);
              resolve(v);
            },
            (e: unknown) => {
              pending--;
              if (firstError === null) firstError = e;
              // Fail once no leg is running and no hedge is about to start. A first leg that fails before the hedge
              // delay fails the call (a provider error is never turned into a retry); a failing leg never ends the
              // call while the other leg is still running.
              if (pending === 0 && !reserving) fail();
            },
          );
        };
        start();
        if (hedge !== undefined && hedge.afterMs > 0) {
          hedgeTimer = setTimeout(() => {
            hedgeTimer = null;
            if (settled || pending === 0) return;
            reserving = true;
            hedge
              .reserve()
              .catch(() => false)
              .then((ok) => {
                reserving = false;
                if (settled) return;
                if (ok) start();
                else if (pending === 0) fail();
              });
          }, Math.floor(hedge.afterMs));
        }
      });
      try {
        return await raceTimeout(race, req.timeoutMs, abortAll);
      } catch (e) {
        if (e instanceof Error && e.name === 'DeadlineExceeded') throw new ModelCallError('TIMEOUT');
        if (e instanceof ModelCallError) throw e;
        throw new ModelCallError('PROVIDER_ERROR');
      } finally {
        abortAll();
      }
    },
  };
}

/**
 * Decorator that reserves one WORKERS_AI budget unit per model call through the server's BudgetGate
 * (persisted daily cap) and reports the outcome. A denial throws BUDGET_DENIED before any call is made.
 */
export function withAiBudget(inner: ModelProvider, budget: BudgetGate, priority: BudgetPriority, unitsPerCall = 1): ModelProvider {
  return {
    provider: inner.provider,
    model: inner.model,
    async complete(req: ModelRequest): Promise<ModelCompletion> {
      const r = await budget.reserve('WORKERS_AI', unitsPerCall, priority);
      if (!r.ok) throw new ModelCallError('BUDGET_DENIED');
      try {
        const out = await inner.complete(req);
        await budget.report('WORKERS_AI', 'OK', null);
        return out;
      } catch (e) {
        const code = e instanceof ModelCallError ? e.code : 'PROVIDER_ERROR';
        await budget.report('WORKERS_AI', code === 'TIMEOUT' ? 'TIMEOUT' : code === 'TOO_LARGE' ? 'TOO_LARGE' : code === 'EMPTY_OUTPUT' ? 'INVALID' : 'NETWORK_ERROR', null);
        throw e;
      }
    },
  };
}
