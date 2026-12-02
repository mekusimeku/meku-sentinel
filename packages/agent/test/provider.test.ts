/**
 * Environment: unit. Workers AI provider request building and response normalization against
 * synthetic binding stubs (shapes mirror those recorded in docs/AI_PROVIDER.md). No network.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BudgetGate } from '@sentinel/contracts';
import { buildWorkersAiInput, ModelCallError, normalizeWorkersAiOutput, withAiBudget, workersAiProvider, type ModelRequest } from '@sentinel/agent';

const REQ: ModelRequest = { system: 'SYS', user: '{"x":1}', jsonSchema: { type: 'object' }, maxTokens: 500, timeoutMs: 1000 };

afterEach(() => {
  vi.useRealTimers();
});

describe('buildWorkersAiInput', () => {
  it('legacy JSON mode passes the raw schema with temperature 0', () => {
    const b = buildWorkersAiInput('@cf/meta/llama-3.3-70b-instruct-fp8-fast', REQ);
    expect(b).toEqual({
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: '{"x":1}' },
      ],
      response_format: { type: 'json_schema', json_schema: { type: 'object' } },
      max_tokens: 500,
      temperature: 0,
    });
  });
  it('chat-style models wrap the schema and add low reasoning effort plus a reasoning token allowance', () => {
    const b = buildWorkersAiInput('@cf/openai/gpt-oss-120b', REQ) as Record<string, any>;
    expect(b.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'sentinel_output', schema: { type: 'object' }, strict: true } });
    expect(b.reasoning_effort).toBe('low');
    expect(b.max_tokens).toBeGreaterThan(500);
    expect(b.temperature).toBe(0);
  });
  it('qwen disables thinking; unknown models default to legacy', () => {
    expect((buildWorkersAiInput('@cf/qwen/qwen3.8-27b', REQ) as any).chat_template_kwargs).toEqual({ enable_thinking: false });
    expect((buildWorkersAiInput('@cf/unknown/model', REQ) as any).response_format.json_schema).toEqual({ type: 'object' });
  });
});

describe('normalizeWorkersAiOutput', () => {
  it('legacy { response: string, usage }', () => {
    expect(normalizeWorkersAiOutput({ response: '{"a":1}', usage: { prompt_tokens: 10, completion_tokens: 3 } })).toEqual({ text: '{"a":1}', inputTokens: 10, outputTokens: 3 });
  });
  it('legacy JSON mode with an already-parsed object in response', () => {
    expect(normalizeWorkersAiOutput({ response: { a: 1 } }).text).toBe('{"a":1}');
  });
  it('REST hybrid shape (choices + response object) as recorded live for llama/mistral', () => {
    const r = { id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '{"a":1}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1533, completion_tokens: 249, total_tokens: 1782, neurons: 91.9 }, response: { a: 1 }, tool_calls: [] };
    expect(normalizeWorkersAiOutput(r)).toEqual({ text: '{"a":1}', inputTokens: 1533, outputTokens: 249 });
  });
  it('OpenAI chat-completions shape (gpt-oss / qwen), reasoning_content ignored', () => {
    const r = { choices: [{ message: { role: 'assistant', content: '{"b":2}', reasoning_content: 'hidden chain of thought' } }], usage: { prompt_tokens: 5, completion_tokens: 7 } };
    const n = normalizeWorkersAiOutput(r);
    expect(n).toEqual({ text: '{"b":2}', inputTokens: 5, outputTokens: 7 });
    expect(JSON.stringify(n)).not.toContain('hidden');
  });
  it('Responses API shape', () => {
    const r = { output: [{ type: 'reasoning', content: [] }, { type: 'message', content: [{ type: 'output_text', text: '{"c":3}' }] }], usage: { input_tokens: 4, output_tokens: 2 } };
    expect(normalizeWorkersAiOutput(r)).toEqual({ text: '{"c":3}', inputTokens: 4, outputTokens: 2 });
  });
  it('bare string; invalid usage numbers become null', () => {
    expect(normalizeWorkersAiOutput('{"d":4}')).toEqual({ text: '{"d":4}', inputTokens: null, outputTokens: null });
    expect(normalizeWorkersAiOutput({ response: 'x', usage: { prompt_tokens: -1, completion_tokens: 1.5 } })).toEqual({ text: 'x', inputTokens: null, outputTokens: null });
  });
  it('rejects async queue responses, empty output and oversize output with fixed codes', () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as ModelCallError).code;
      }
      return null;
    };
    expect(code(() => normalizeWorkersAiOutput({ request_id: 'abc' }))).toBe('ASYNC_UNSUPPORTED');
    expect(code(() => normalizeWorkersAiOutput({ response: '   ' }))).toBe('EMPTY_OUTPUT');
    expect(code(() => normalizeWorkersAiOutput({ choices: [{ message: { content: null } }] }))).toBe('EMPTY_OUTPUT');
    expect(code(() => normalizeWorkersAiOutput(null))).toBe('EMPTY_OUTPUT');
    expect(code(() => normalizeWorkersAiOutput({ response: 'x'.repeat(40_000) }))).toBe('TOO_LARGE');
  });
});

describe('workersAiProvider', () => {
  it('calls ai.run with the model and built input and identifies itself', async () => {
    const run = vi.fn(async () => ({ response: '{"ok":true}', usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const p = workersAiProvider({ run }, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    expect(p.provider).toBe('cloudflare-workers-ai');
    expect(p.model).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    const out = await p.complete(REQ);
    expect(out.text).toBe('{"ok":true}');
    const call = run.mock.calls[0] as unknown as [string, any, { signal: AbortSignal }];
    expect(call[0]).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    expect(call[1].messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(call[2].signal).toBeInstanceOf(AbortSignal);
  });
  it('times out a never-resolving binding and aborts it', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const p = workersAiProvider({ run: (_m, _i, o) => { signal = o?.signal; return new Promise(() => {}); } }, '@cf/x/y');
    const pending = p.complete({ ...REQ, timeoutMs: 2000 });
    const assertion = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(2001);
    await assertion;
    expect(signal?.aborted).toBe(true);
  });
  it('maps binding errors to PROVIDER_ERROR without keeping the raw message', async () => {
    const p = workersAiProvider({ run: async () => { throw new Error('upstream said: token=not-real-SECRET-123'); } }, '@cf/x/y');
    const err = (await p.complete(REQ).catch((e: unknown) => e)) as ModelCallError;
    expect(err).toBeInstanceOf(ModelCallError);
    expect(err.code).toBe('PROVIDER_ERROR');
    expect(String(err.message)).not.toContain('SECRET');
  });
  it('a synchronous throw from the binding is also contained', async () => {
    const p = workersAiProvider({ run: () => { throw new TypeError('boom'); } }, '@cf/x/y');
    await expect(p.complete(REQ)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  });
});

describe('withAiBudget', () => {
  const gate = (ok: boolean) => {
    const reports: unknown[][] = [];
    const g: BudgetGate = {
      reserve: vi.fn(async () => (ok ? { ok: true as const } : { ok: false as const, reason: 'DAILY_CAP' as const })),
      report: (...a: unknown[]) => { reports.push(a); },
    };
    return { g, reports };
  };
  it('reserves one WORKERS_AI unit per call and reports OK', async () => {
    const { g, reports } = gate(true);
    const inner = { provider: 'p', model: 'm', complete: vi.fn(async () => ({ text: '{}', inputTokens: 1, outputTokens: 1 })) };
    await withAiBudget(inner, g, 'interactive').complete(REQ);
    expect(g.reserve).toHaveBeenCalledWith('WORKERS_AI', 1, 'interactive');
    expect(reports).toEqual([['WORKERS_AI', 'OK', null]]);
  });
  it('denial throws BUDGET_DENIED before any model call', async () => {
    const { g } = gate(false);
    const inner = { provider: 'p', model: 'm', complete: vi.fn(async () => ({ text: '{}', inputTokens: 1, outputTokens: 1 })) };
    await expect(withAiBudget(inner, g, 'background').complete(REQ)).rejects.toMatchObject({ code: 'BUDGET_DENIED' });
    expect(inner.complete).not.toHaveBeenCalled();
  });
  it('reports TIMEOUT outcomes from the inner provider', async () => {
    const { g, reports } = gate(true);
    const inner = { provider: 'p', model: 'm', complete: async () => { throw new ModelCallError('TIMEOUT'); } };
    await expect(withAiBudget(inner, g, 'interactive').complete(REQ)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(reports).toEqual([['WORKERS_AI', 'TIMEOUT', null]]);
  });
});

describe('workersAiProvider hedging (tail latency; real timers, short delays)', () => {
  const ok = (tag: string) => ({ choices: [{ message: { content: JSON.stringify({ tag }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  /** A binding whose n-th call resolves after delays[n] ms (or never, for -1) and records aborts. */
  function binding(delays: number[], fail: boolean[] = []) {
    const calls: Array<{ aborted: boolean }> = [];
    const ai = {
      run: (_m: string, _i: unknown, o?: { signal?: AbortSignal }) => {
        const n = calls.length;
        const rec = { aborted: false };
        calls.push(rec);
        o?.signal?.addEventListener('abort', () => { rec.aborted = true; });
        const d = delays[n] ?? -1;
        return new Promise((resolve, reject) => {
          if (d < 0) return;
          setTimeout(() => (fail[n] ? reject(new Error('boom')) : resolve(ok(`leg${n}`))), d);
        });
      },
    };
    return { ai, calls };
  }
  const req = { ...REQ, timeoutMs: 400 };

  it('a fast first leg never hedges and never reserves', async () => {
    const { ai, calls } = binding([10]);
    const reserve = vi.fn(async () => true);
    const out = await workersAiProvider(ai, '@cf/openai/gpt-oss-20b', { afterMs: 100, reserve }).complete(req);
    expect(JSON.parse(out.text).tag).toBe('leg0');
    expect(calls).toHaveLength(1);
    expect(reserve).not.toHaveBeenCalled();
  });
  it('a slow first leg gets one hedge; the faster hedge wins and the slow leg is aborted', async () => {
    const { ai, calls } = binding([-1, 20]);
    const reserve = vi.fn(async () => true);
    const out = await workersAiProvider(ai, '@cf/openai/gpt-oss-20b', { afterMs: 50, reserve }).complete(req);
    expect(JSON.parse(out.text).tag).toBe('leg1');
    expect(calls).toHaveLength(2);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(calls[0]!.aborted).toBe(true);
  });
  it('no hedge without a budget unit: the first leg runs alone and can still time out', async () => {
    const { ai, calls } = binding([-1, 5]);
    const reserve = vi.fn(async () => false);
    await expect(workersAiProvider(ai, '@cf/openai/gpt-oss-20b', { afterMs: 50, reserve }).complete(req)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(calls).toHaveLength(1);
  });
  it('a first leg that fails before the hedge delay fails the call (provider errors are not turned into retries)', async () => {
    const { ai, calls } = binding([5, 5], [true, false]);
    const reserve = vi.fn(async () => true);
    await expect(workersAiProvider(ai, '@cf/openai/gpt-oss-20b', { afterMs: 100, reserve }).complete(req)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    expect(calls).toHaveLength(1);
    expect(reserve).not.toHaveBeenCalled();
  });
  it('a leg failing while the other still runs does not end the call', async () => {
    const { ai } = binding([120, 60], [false, true]);
    const out = await workersAiProvider(ai, '@cf/openai/gpt-oss-20b', { afterMs: 30, reserve: async () => true }).complete(req);
    expect(JSON.parse(out.text).tag).toBe('leg0');
  });
  it('both legs slow: one TIMEOUT for the call and every leg aborted', async () => {
    const { ai, calls } = binding([-1, -1]);
    await expect(workersAiProvider(ai, '@cf/openai/gpt-oss-20b', { afterMs: 50, reserve: async () => true }).complete(req)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.aborted)).toBe(true);
  });
  it('without hedge options the provider behaves as before (single request)', async () => {
    const { ai, calls } = binding([-1, 5]);
    await expect(workersAiProvider(ai, '@cf/openai/gpt-oss-20b').complete(req)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(calls).toHaveLength(1);
  });
});
