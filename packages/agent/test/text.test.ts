/**
 * Environment: unit. Hostile-text helpers, prose rules, model JSON parsing and prompt builders.
 */
import { describe, expect, it } from 'vitest';
import { checkProse, cleanText, dataText, buildPlanUser, buildExplainUser, planSchema, explainSchema, AGENT_LIMITS } from '@sentinel/agent';
import { findForbiddenKeys } from '../src/text';
import { parseModelJson } from '../src/json';
import { resolveDeadline } from '../src/deadline';
import { INTENT, SPECS, baseFacts, fact, makeBundle, makeResult } from './fixtures';

describe('cleanText / dataText', () => {
  it('strips control, format, bidi and zero-width characters and collapses whitespace', () => {
    expect(cleanText('a\u0000b\u200bc\u202ed\ufeffe\u2028f\n\tg')).toBe('a b c d e f g');
  });
  it('dataText bounds by code points and marks truncation; non-strings become null', () => {
    const s = dataText('\ud83d\ude00'.repeat(50), 10)!;
    expect(Array.from(s)).toHaveLength(10);
    expect(s.endsWith('\u2026')).toBe(true);
    expect(dataText(42, 10)).toBeNull();
    expect(dataText('   ', 10)).toBeNull();
  });
});

describe('checkProse', () => {
  const ok = (t: string, d: 'ALLOW' | 'REVIEW' | 'BLOCK' = 'REVIEW') => checkProse(t, d, 240).ok;
  it.each([
    ['The secondary price is missing.', true],
    ['Holder concentration evidence is unavailable.', true],
    ['The second pool was not checked.', true],
    ['One pool supplies the price.', true],
    ['Reserve is 50k.', false],
    ['Exposure is two times the cap.', false],
    ['Price fell ten percent.', false],
    ['Roughly half of supply sits in one account.', false],
    ['Costs \u20ac a lot.', false],
    ['Down 5%.', false],
    ['Superscript \u00b2 counts.', false],
    ['It is safe.', false],
    ['Buy now.', false],
    ['This is risk-free.', false],
    ['Recommendation: wait.', false],
    ['It was approved.', false],
    ['It was blocked.', false],
    ['It requires review.', true],
    ['Click <a href=x>here</a>.', false],
    ['See www.example.com.', false],
    ['Use `code`.', false],
  ])('%s -> %s (decision REVIEW)', (t, expected) => {
    expect(ok(t)).toBe(expected);
  });
  it('the actual decision word is allowed; other decision words are not', () => {
    expect(ok('The policy blocked it.', 'BLOCK')).toBe(true);
    expect(ok('The policy allowed it.', 'BLOCK')).toBe(false);
    expect(ok('The policy allowed it.', 'ALLOW')).toBe(true);
    expect(ok('Needs review.', 'ALLOW')).toBe(false);
  });
  it('while planning (decision null) no decision wording is allowed; approval wording never is', () => {
    expect(checkProse('It requires review.', null, 240)).toMatchObject({ ok: false, kind: 'POLICY_OVERRIDE' });
    expect(checkProse('Is the second pool consistent?', null, 240).ok).toBe(true);
    expect(checkProse('This intent is approved.', 'ALLOW', 240)).toMatchObject({ ok: false, kind: 'POLICY_OVERRIDE' });
  });
  it('non-strings, empty and too long are SCHEMA', () => {
    expect(checkProse(5, 'REVIEW', 240)).toMatchObject({ ok: false, kind: 'SCHEMA' });
    expect(checkProse('\u200b', 'REVIEW', 240)).toMatchObject({ ok: false, kind: 'SCHEMA' });
    expect(checkProse('a'.repeat(241), 'REVIEW', 240)).toMatchObject({ ok: false, kind: 'SCHEMA' });
  });
});

describe('findForbiddenKeys', () => {
  it('finds decision-like keys at any depth, case/punctuation-insensitive, bounded', () => {
    expect(findForbiddenKeys({ a: { Final_Decision: 1, b: [{ 'max-tool-calls': 9 }] }, verdict: 'x' })).toEqual(['$.a.Final_Decision', '$.a.b[0].max-tool-calls', '$.verdict']);
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 50; i++) { cur.n = {}; cur = cur.n as Record<string, unknown>; }
    cur.decision = 'ALLOW';
    expect(findForbiddenKeys(deep)).toEqual([]);
  });
});

describe('parseModelJson', () => {
  it('accepts plain, fenced and prose-wrapped objects', () => {
    expect(parseModelJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseModelJson('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseModelJson('Here you go: {"a":1} done')).toEqual({ ok: true, value: { a: 1 } });
  });
  it('rejects arrays, scalars, malformed and oversize text', () => {
    expect(parseModelJson('[1,2]').ok).toBe(false);
    expect(parseModelJson('42').ok).toBe(false);
    expect(parseModelJson('{"a":').ok).toBe(false);
    expect(parseModelJson('{"a":"' + 'x'.repeat(AGENT_LIMITS.maxOutputChars) + '"}').ok).toBe(false);
  });
});

describe('resolveDeadline', () => {
  it('absolute epoch deadlines pass through; durations are relative; junk means no time', () => {
    const now = Date.UTC(2026, 11, 2);
    expect(resolveDeadline(now + 20_000, now)).toBe(now + 20_000);
    expect(resolveDeadline(20_000, now)).toBe(now + 20_000);
    expect(resolveDeadline(Number.NaN, now)).toBe(now);
    expect(resolveDeadline(-5, now)).toBe(now);
  });
});

describe('prompt builders', () => {
  it('PLAN user JSON is bounded and labels untrusted text', async () => {
    const bundle = await makeBundle({ name: 'n'.repeat(500), symbol: 's'.repeat(500), poolName: 'p'.repeat(500) });
    const user = JSON.parse(buildPlanUser({ intent: INTENT, bundle, provisional: makeResult('REVIEW'), specs: SPECS, round: 1, toolCallsRemaining: 6, roundsRemaining: 1, prior: [] }));
    expect(Array.from(user.token_metadata_untrusted.name as string).length).toBe(AGENT_LIMITS.maxHostileTextChars);
    expect(user.intent).toEqual({ chain: 'solana', side: 'ACQUIRE', usd_notional: '250', policy_id: 'demo-conservative-v1' });
    expect(user.intent.mint).toBeUndefined();
    expect(user.evidence.find((e: any) => e.id === 'ev:market.token_name').value.length).toBeLessThanOrEqual(AGENT_LIMITS.maxFactTextChars);
    expect(user.provisional_policy_result.decision).toBe('REVIEW');
  });
  it('PLAN/EXPLAIN user JSON never exceeds the character caps (evidence lines dropped and counted)', async () => {
    const bundle = await makeBundle();
    const many = await Promise.all(Array.from({ length: 60 }, (_, i) => fact({ id: `ev:market.${'long_metric_identifier_'.repeat(3)}${i}`, metric: `${'long_metric_name_'.repeat(3)}${i}`, value: { type: 'text', value: 'x'.repeat(300) } })));
    bundle.facts = many;
    const raw = buildPlanUser({ intent: INTENT, bundle, provisional: makeResult('REVIEW'), specs: SPECS, round: 1, toolCallsRemaining: 6, roundsRemaining: 1, prior: [] });
    expect(raw.length).toBeLessThanOrEqual(AGENT_LIMITS.maxPlanUserChars);
    const user = JSON.parse(raw);
    expect(user.evidence.length + user.evidence_omitted).toBe(60);
    expect(user.evidence_omitted).toBeGreaterThan(12);
    const ex = buildExplainUser({ intent: INTENT, result: makeResult('REVIEW'), facts: [...many, ...many.map((f) => ({ ...f, id: `${f.id}_more_text_to_make_it_long` }))] });
    expect(ex.length).toBeLessThanOrEqual(AGENT_LIMITS.maxExplainUserChars);
    expect(() => JSON.parse(ex)).not.toThrow();
  });
  it('EXPLAIN user JSON has decision, reason codes, metric statuses and ids but no values', async () => {
    const facts = await baseFacts();
    const user = JSON.parse(buildExplainUser({ intent: INTENT, result: makeResult('BLOCK'), facts }));
    expect(user.decision).toBe('BLOCK');
    expect(user.reasons.map((r: any) => r.code)).toEqual(['EXPOSURE_ABOVE_MAXIMUM', 'PRICE_CROSS_CHECK_UNAVAILABLE', 'SINGLE_PROVIDER_FAMILY']);
    expect(user.metrics.find((m: any) => m.name === 'absReturn5m').meaning).not.toMatch(/\d/);
    expect(JSON.stringify(user)).not.toMatch(/0\.0061|182340|"value"/);
  });
  it('schemas constrain tool names and evidence ids', () => {
    const p = planSchema(['a_tool'], 3) as any;
    expect(p.properties.tool_calls.maxItems).toBe(3);
    expect(p.properties.tool_calls.items.properties.tool.enum).toEqual(['a_tool']);
    expect(p.additionalProperties).toBe(false);
    const e = explainSchema(['ev:x']) as any;
    expect(e.properties.sentences.maxItems).toBe(6);
    expect(e.properties.sentences.items.properties.evidence_ids.items.enum).toEqual(['ev:x']);
  });
});
