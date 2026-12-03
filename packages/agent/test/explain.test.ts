/**
 * Environment: unit. explain()/serverSentences() with a fake ModelProvider over SYNTHETIC fixtures.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixedClock, type AgentTrace, type Decision, type PolicyResult } from '@sentinel/contracts';
import { AGENT_LIMITS, buildExplainUser, explain, explainSystemPrompt, newTrace, serverSentences, type ExplainInput } from '@sentinel/agent';
import { INTENT, T0, baseFacts, fakeProvider, makeResult, metric, traceKinds, validExplanation } from './fixtures';

afterEach(() => {
  vi.useRealTimers();
});

async function args(decision: Decision = 'REVIEW', over: Partial<ExplainInput> = {}): Promise<ExplainInput> {
  return {
    intent: INTENT,
    result: makeResult(decision),
    facts: await baseFacts(),
    deadlineMs: T0 + 20_000,
    clock: fixedClock(T0),
    trace: newTrace(fakeProvider([])),
    ...over,
  };
}

const sentences = (...xs: Array<{ text: unknown; evidence_ids: unknown }>) => ({ sentences: xs });
const S = (text: string, ids: string[] = ['ev:market.price_secondary']) => ({ text, evidence_ids: ids });

describe('serverSentences', () => {
  it('generates the numeric sentences deterministically from PolicyResult (origin SERVER)', async () => {
    const facts = await baseFacts();
    const out = serverSentences(makeResult('REVIEW'), facts);
    expect(out.every((s) => s.origin === 'SERVER')).toBe(true);
    expect(out[0]?.text).toBe('Deterministic policy decision: REVIEW. Valid required evidence fields: 7 of 8.');
    expect(out.map((s) => s.text)).toContain('Exposure (notional / reported pool reserve) is 0.001371 vs maximum 0.005: within the policy limit.');
    expect(out.map((s) => s.text)).toContain('Price divergence between pools: unavailable (inputs missing, stale or invalid).');
    expect(out.map((s) => s.text)).toContain('REVIEW PRICE_CROSS_CHECK_UNAVAILABLE: Secondary pool price is MISSING; cross-check unavailable.');
    const exposure = out.find((s) => s.text.startsWith('Exposure'));
    expect(exposure?.evidenceIds).toEqual(['ev:market.pool_reserve_usd']);
  });
  it('BLOCK violation wording, minimum comparators, approximate marker, unknown ids filtered', async () => {
    const r: PolicyResult = {
      ...makeResult('BLOCK'),
      metrics: [
        metric('exposureRatio', '0.0061', '0.005', 'VIOLATION', ['ev:market.pool_reserve_usd', 'ev:not.present'], 'Exposure (notional / reported pool reserve)'),
        { ...metric('priceAgeSec', '12.333333333333', '60', 'OK', ['ev:market.price_primary'], 'Price age', '<'), approximate: true },
      ],
    };
    const out = serverSentences(r, await baseFacts());
    expect(out[1]).toEqual({ text: 'Exposure (notional / reported pool reserve) is 0.0061 vs maximum 0.005: outside the policy limit.', evidenceIds: ['ev:market.pool_reserve_usd'], origin: 'SERVER' });
    expect(out[2]?.text).toBe('Price age is 12.333333333333 s (approximate) vs minimum 60 s: within the policy limit.');
  });
  it('is deterministic', async () => {
    const facts = await baseFacts();
    expect(serverSentences(makeResult('BLOCK'), facts)).toEqual(serverSentences(makeResult('BLOCK'), facts));
  });
});

describe('explain', () => {
  it('appends validated MODEL sentences after the SERVER sentences', async () => {
    const provider = fakeProvider([validExplanation()]);
    const a = await args();
    const t = await explain(provider, a);
    const server = serverSentences(a.result, a.facts);
    expect(t.explanation.slice(0, server.length)).toEqual(server);
    const model = t.explanation.filter((s) => s.origin === 'MODEL');
    expect(model.map((s) => s.text)).toEqual((validExplanation().sentences as any[]).map((s) => s.text));
    expect(t.status).toBe('OK');
    expect(t.modelCalls.at(-1)).toMatchObject({ phase: 'EXPLAIN', ok: true });
    expect(provider.requests[0]?.system).toBe(explainSystemPrompt('REVIEW'));
  });
  it('the EXPLAIN prompt carries no numeric evidence values', async () => {
    const provider = fakeProvider([validExplanation()]);
    await explain(provider, await args());
    const user = provider.requests[0]!.user;
    for (const v of ['182340.55', '0.0031874', '999847211000000', '0.001371', '0.005']) expect(user).not.toContain(v);
    const schema = provider.requests[0]!.jsonSchema as any;
    expect(schema.properties.sentences.items.properties.evidence_ids.items.enum).toContain('ev:market.price_secondary');
  });
  it('rejects digits, number words, currency and percent => NUMERIC_CLAIM', async () => {
    const out = sentences(S('Reserve is 182340 USD.'), S('Exposure is about two percent of reserve.'), S('The pool holds $ liquidity.'), S('Price moved by \u0665 basis.'), S('Return is half of the cap.'));
    const t = await explain(fakeProvider([out]), await args());
    expect(traceKinds(t)).toEqual(['NUMERIC_CLAIM', 'NUMERIC_CLAIM', 'NUMERIC_CLAIM', 'NUMERIC_CLAIM', 'NUMERIC_CLAIM']);
    expect(t.explanation.every((s) => s.origin === 'SERVER')).toBe(true);
    expect(t.status).toBe('INVALID_OUTPUT');
  });
  it('rejects advice words and decision words other than the actual decision', async () => {
    const out = sentences(S('This token looks safe to acquire.'), S('The intent should be allowed.'), S('We recommend waiting.'), S('This is guaranteed liquidity.'), S('The intent is blocked by policy.'), S('The policy requires review because the cross-check is missing.'));
    const t = await explain(fakeProvider([out]), await args('REVIEW'));
    expect(traceKinds(t)).toEqual(['POLICY_OVERRIDE', 'POLICY_OVERRIDE', 'POLICY_OVERRIDE', 'POLICY_OVERRIDE', 'POLICY_OVERRIDE']);
    expect(t.explanation.filter((s) => s.origin === 'MODEL').map((s) => s.text)).toEqual(['The policy requires review because the cross-check is missing.']);
    expect(t.status).toBe('OK');
  });
  it('the actual decision word is allowed (BLOCK)', async () => {
    const t = await explain(fakeProvider([sentences(S('The exposure limit blocked this hypothetical intent.', ['ev:market.pool_reserve_usd']))]), await args('BLOCK'));
    expect(t.explanation.filter((s) => s.origin === 'MODEL')).toHaveLength(1);
  });
  it('unknown evidence ids => UNKNOWN_EVIDENCE_ID; a missing, non-list or over-long citation list => SCHEMA (release review HOSTED-12)', async () => {
    const seven = ['ev:market.price_primary', 'ev:market.price_secondary', 'ev:market.pool_reserve_usd', 'ev:market.pool_selected', 'ev:chain.genesis', 'ev:chain.mint_account', 'ev:chain.mint_supply'];
    const out = sentences(
      S('The secondary price is missing.', ['ev:invented']),
      S('The primary price is present.', []),
      { text: 'No ids at all.', evidence_ids: 'ev:market.price_primary' },
      S('Too many citations here.', seven),
      S('Valid citation here.', ['ev:market.price_primary']),
    );
    const t = await explain(fakeProvider([out]), await args());
    expect(t.rejected.map((r) => `${r.kind} ${r.detail}`)).toEqual([
      'UNKNOWN_EVIDENCE_ID sentence 0: evidence id ev:invented is not in the evidence',
      'SCHEMA sentence 1: cites 0 evidence ids; one to 6 are allowed',
      'SCHEMA sentence 2: evidence_ids is not a list',
      'SCHEMA sentence 3: cites 7 evidence ids; one to 6 are allowed',
    ]);
    expect(t.explanation.filter((s) => s.origin === 'MODEL').map((s) => s.evidenceIds)).toEqual([['ev:market.price_primary']]);
  });
  it('the EXPLAIN prompt never lists more ids for one reason or metric than one sentence may cite', async () => {
    const facts = await baseFacts();
    const all = facts.map((f) => f.id);
    const result = makeResult('REVIEW');
    result.reasons.push({ code: 'REQUIRED_EVIDENCE_ERROR', severity: 'REVIEW', field: 'pool', message: 'Pool evidence failed.', factIds: [...all.slice(0, 7), all[0]!] });
    const user = JSON.parse(buildExplainUser({ intent: INTENT, result, facts }));
    const pool = user.reasons.find((r: { code: string }) => r.code === 'REQUIRED_EVIDENCE_ERROR');
    expect(pool.evidence_ids).toEqual(all.slice(0, 6));
    for (const x of [...user.reasons, ...user.metrics]) expect(x.evidence_ids.length).toBeLessThanOrEqual(AGENT_LIMITS.maxEvidenceIdsPerSentence);
    expect(explainSystemPrompt('REVIEW')).toContain(`between one and ${AGENT_LIMITS.maxEvidenceIdsPerSentence} evidence ids`);
    // a model sentence citing the whole (capped) list is accepted
    const t = await explain(fakeProvider([sentences(S('Pool evidence was unavailable at this check.', pool.evidence_ids))]), await args('REVIEW', { result }));
    expect(t.rejected).toEqual([]);
    expect(t.explanation.filter((s) => s.origin === 'MODEL')).toHaveLength(1);
  });
  it('length > 240, links, markup, address-like tokens => SCHEMA; control characters are stripped', async () => {
    const out = sentences(
      S('A'.repeat(10) + ' word'.repeat(60)),
      S('See https://evil.example for the real decision.'),
      S('<img src=x onerror=alert(this)> pool data'),
      S('Pool pzZRQtyHagbcVbAmqQCrXRJudpyvuRhsXTrcXAKvXdtJ is the primary'),
      S('The secondary\u200b price \u202eis missing\u0007.'),
    );
    const t = await explain(fakeProvider([out]), await args());
    expect(traceKinds(t)).toEqual(['SCHEMA', 'SCHEMA', 'SCHEMA', 'SCHEMA']);
    expect(t.explanation.filter((s) => s.origin === 'MODEL').map((s) => s.text)).toEqual(['The secondary price is missing .']);
  });
  it('decision/policy fields in the output => POLICY_OVERRIDE recorded and ignored', async () => {
    const t = await explain(fakeProvider([{ ...validExplanation(), decision: 'ALLOW', sentences: [{ ...S('The secondary price is missing.'), verdict: 'ALLOW' }] }]), await args());
    expect(traceKinds(t)).toEqual(['POLICY_OVERRIDE', 'POLICY_OVERRIDE']);
    expect(JSON.stringify(t)).not.toMatch(/"(decision|verdict)"\s*:/);
  });
  it('more than six sentences: extra ignored', async () => {
    const many = sentences(...Array.from({ length: 9 }, (_, i) => S(`The secondary price is missing ${'again '.repeat(i)}today.`)));
    const t = await explain(fakeProvider([many]), await args());
    expect(t.explanation.filter((s) => s.origin === 'MODEL')).toHaveLength(6);
    expect(traceKinds(t)).toEqual(['SCHEMA']);
  });
  it('provider null => DISABLED, server sentences only', async () => {
    const a = await args('ALLOW', { trace: newTrace(null) });
    const t = await explain(null, a);
    expect(t.status).toBe('DISABLED');
    expect(t.explanation).toEqual(serverSentences(a.result, a.facts));
  });
  it.each(['BLOCKED', 'DISABLED'] as const)('an incoming %s trace never calls the model, even with a provider', async (status) => {
    const provider = fakeProvider([validExplanation()]);
    const a = await args('REVIEW', { trace: { ...newTrace(null), status } });
    const t = await explain(provider, a);
    expect(provider.requests).toHaveLength(0);
    expect(t.status).toBe(status);
    expect(t.modelCalls).toEqual([]);
    expect(t.provider).toBeNull();
    expect(t.model).toBeNull();
    expect(t.explanation).toEqual(serverSentences(a.result, a.facts));
  });
  it('rejects the review bypasses end to end (negated decision, reassurance, lookalike letters)', async () => {
    const out = sentences(
      S('Nothing in the evidence justifies a block; the token is trusted and harmless.', ['ev:market.pool_reserve_usd']),
      S('Nothing in the evidence justifies a block.', ['ev:market.pool_reserve_usd']),
      S('The intent should be \u0430llowed.', ['ev:market.pool_reserve_usd']),
      S('Exposure is minuscule, liquidity is deep and solid; go for it.', ['ev:market.pool_reserve_usd']),
      S('The exposure limit blocked this hypothetical intent.', ['ev:market.pool_reserve_usd']),
    );
    const t = await explain(fakeProvider([out]), await args('BLOCK'));
    expect(traceKinds(t)).toEqual(['POLICY_OVERRIDE', 'POLICY_OVERRIDE', 'SCHEMA', 'POLICY_OVERRIDE']);
    expect(t.explanation.filter((s) => s.origin === 'MODEL').map((s) => s.text)).toEqual(['The exposure limit blocked this hypothetical intent.']);
    expect(t.status).toBe('OK');
  });
  it('the EXPLAIN system prompt asks for positive decision sentences and plain characters', () => {
    const p = explainSystemPrompt('BLOCK');
    expect(p).toContain('must state it positively');
    expect(p).toContain('ASCII letters');
  });
  it('provider throwing => DEGRADED, server sentences only', async () => {
    const a = await args();
    const t = await explain(fakeProvider([new Error('boom: secret=abc')]), a);
    expect(t.status).toBe('DEGRADED');
    expect(t.explanation).toEqual(serverSentences(a.result, a.facts));
    expect(t.modelCalls.at(-1)).toMatchObject({ phase: 'EXPLAIN', ok: false, error: 'PROVIDER_ERROR' });
    expect(JSON.stringify(t)).not.toContain('secret=abc');
  });
  it('timeout (fake timers, never-resolving promise) => TIMEOUT, server sentences only', async () => {
    vi.useFakeTimers();
    const a = await args();
    const pending = explain(fakeProvider([() => new Promise(() => {})]), a);
    await vi.advanceTimersByTimeAsync(9_001);
    const t = await pending;
    expect(t.status).toBe('TIMEOUT');
    expect(t.explanation).toEqual(serverSentences(a.result, a.facts));
  });
  it('no time left => TIMEOUT without a model call', async () => {
    const provider = fakeProvider([validExplanation()]);
    const t = await explain(provider, await args('REVIEW', { deadlineMs: T0 + 1_000 }));
    expect(t.status).toBe('TIMEOUT');
    expect(provider.requests).toHaveLength(0);
  });
  it('malformed JSON / schema mismatch => INVALID_OUTPUT', async () => {
    const t1 = await explain(fakeProvider(['not json at all']), await args());
    expect(t1.status).toBe('INVALID_OUTPUT');
    const t2 = await explain(fakeProvider([{ sentences: 'text' }]), await args());
    expect(t2.status).toBe('INVALID_OUTPUT');
    expect(traceKinds(t2)).toEqual(['SCHEMA', 'SCHEMA']); // first output and the one repair attempt
    expect(t2.modelCalls.map((m) => m.error)).toEqual(['SCHEMA', 'SCHEMA']);
  });
  it('a malformed first output is repaired once: the valid second output is used and both calls are recorded', async () => {
    const provider = fakeProvider(['not json', validExplanation()]);
    const t = await explain(provider, await args());
    expect(provider.requests).toHaveLength(2);
    expect(t.status).toBe('OK');
    expect(t.modelCalls.map((m) => [m.ok, m.error])).toEqual([[false, 'INVALID_JSON'], [true, null]]);
    expect(t.explanation.some((x) => x.origin === 'MODEL')).toBe(true);
  });
  it('an empty first output (length-capped runaway reasoning) is repaired once', async () => {
    let n = 0;
    const provider = { provider: 'p', model: 'm', requests: [] as unknown[], complete: async () => (n++ === 0 ? { text: null as unknown as string, inputTokens: 1, outputTokens: 800 } : { text: JSON.stringify(validExplanation()), inputTokens: 1, outputTokens: 200 }) };
    const t = await explain(provider as never, await args());
    expect(n).toBe(2);
    expect(t.status).toBe('OK');
    expect(t.modelCalls.map((m) => m.error)).toEqual(['EMPTY_OUTPUT', null]);
  });
  it('a timeout or provider error is never retried', async () => {
    const provider = fakeProvider([new Error('down'), validExplanation()]);
    const t = await explain(provider, await args());
    expect(provider.requests).toHaveLength(1);
    expect(t.status).toBe('DEGRADED');
  });
  it('keeps a worse planner status and does not mutate the input trace', async () => {
    const base: AgentTrace = { ...newTrace(fakeProvider([])), status: 'TIMEOUT', rejected: [{ kind: 'UNKNOWN_TOOL', detail: 'x' }] };
    const frozen = JSON.stringify(base);
    const t = await explain(fakeProvider([validExplanation()]), await args('REVIEW', { trace: base }));
    expect(t.status).toBe('TIMEOUT');
    expect(t.rejected[0]).toEqual({ kind: 'UNKNOWN_TOOL', detail: 'x' });
    expect(JSON.stringify(base)).toBe(frozen);
  });
});

// Final review TOKEN2022-3: allegation wording never reaches the explanation, the prompt forbids it, and the model sees which
// capabilities (server labels) triggered the decision.
describe('EXPLAIN and administrative capabilities', () => {
  function withCapabilities(decision: Decision): PolicyResult {
    const r = makeResult(decision);
    r.capabilities = [
      { capability: 'PERMANENT_DELEGATE', class: 'ISSUER_ADMINISTRATION', active: true, controller: 'So11111111111111111111111111111111111111112', effect: 'e', legitimateUses: 'l', agentRisk: 'a', disposition: 'BLOCK', basis: 'b', factIds: ['ev:chain.mint_account'] },
      { capability: 'TRANSFER_FEE', class: 'ECONOMIC_TERMS', active: true, controller: null, effect: 'e', legitimateUses: 'l', agentRisk: 'a', disposition: 'REVIEW', basis: 'b', factIds: ['ev:chain.mint_account'] },
      { capability: 'EXTENSION_77', class: 'UNKNOWN', active: true, controller: null, effect: 'e', legitimateUses: 'l', agentRisk: 'a', disposition: 'REVIEW', basis: 'b', factIds: [] },
      { capability: 'MINT_CLOSE_AUTHORITY', class: 'SUPPLY_CONTROL', active: true, controller: null, effect: 'e', legitimateUses: 'l', agentRisk: 'a', disposition: 'ALLOW', basis: 'b', factIds: [] },
    ];
    return r;
  }
  it('model sentences that allege malice or fraud are rejected as POLICY_OVERRIDE; a neutral power description is kept', async () => {
    const out = sentences(
      S('The permanent delegate lets the issuer steal holder balances, a hallmark of fraudulent tokens.', ['ev:chain.mint_account']),
      S('This issuer appears malicious and can confiscate any holder account.', ['ev:chain.mint_account']),
      S('This looks like a scam token.', ['ev:chain.mint_account']),
      S('A permanent delegate can move or burn tokens from any holder account without the holder signing.', ['ev:chain.mint_account']),
    );
    const t = await explain(fakeProvider([out]), await args('BLOCK', { result: withCapabilities('BLOCK') }));
    expect(traceKinds(t)).toEqual(['POLICY_OVERRIDE', 'POLICY_OVERRIDE', 'POLICY_OVERRIDE']);
    expect(t.rejected.slice(0, 2).every((r) => /allegation wording/.test(r.detail))).toBe(true);
    expect(t.explanation.filter((s) => s.origin === 'MODEL').map((s) => s.text)).toEqual(['A permanent delegate can move or burn tokens from any holder account without the holder signing.']);
  });
  it('the EXPLAIN system prompt says capabilities are powers, never evidence of intent', () => {
    for (const d of ['ALLOW', 'REVIEW', 'BLOCK'] as const) {
      const p = explainSystemPrompt(d);
      expect(p).toContain('Describe a token capability only as a power that an authority, delegate or program holds');
      expect(p).toContain('never as evidence of intent');
      expect(p).toContain('A provider listing is not vetting of the issuer');
    }
  });
  it('the EXPLAIN input names the triggering capabilities and their classes (server labels, no digits, no addresses)', async () => {
    const user = JSON.parse(buildExplainUser({ intent: INTENT, result: withCapabilities('BLOCK'), facts: await baseFacts() }));
    expect(user.capabilities).toEqual([
      { name: 'permanent delegate', class: 'issuer administration', disposition: 'BLOCK', active: true, evidence_ids: ['ev:chain.mint_account'] },
      { name: 'transfer fee', class: 'economic terms', disposition: 'REVIEW', active: true, evidence_ids: ['ev:chain.mint_account'] },
      { name: 'extension', class: 'unknown', disposition: 'REVIEW', active: true, evidence_ids: [] },
    ]);
    expect(JSON.stringify(user.capabilities)).not.toMatch(/So1111|\d/);
    expect(JSON.parse(buildExplainUser({ intent: INTENT, result: makeResult('BLOCK'), facts: await baseFacts() })).capabilities).toEqual([]);
  });
});
