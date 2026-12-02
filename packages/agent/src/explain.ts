/**
 * Explanations. Numeric sentences are generated deterministically by the server from PolicyResult;
 * the model may only add digit-free, evidence-cited prose that does not contradict the decision.
 */
import type { AgentSentence, AgentTrace, NormalizedFact, PolicyResult } from '@sentinel/contracts';
import { attempt, raceTimeout, remainingMs, resolveDeadline } from './deadline';
import { parseModelJson } from './json';
import { AGENT_LIMITS } from './limits';
import type { ExplainInput, ModelProvider } from './ports';
import { buildExplainUser, explainSystemPrompt } from './prompts';
import { explainSchema } from './schemas';
import { checkProse, cleanText, findForbiddenKeys, isForbiddenKey, safeLabel, truncate } from './text';
import { failureCode, statusForFailure, worseStatus } from './trace';

type Rejection = AgentTrace['rejected'][number];

function unique(xs: string[]): string[] {
  return [...new Set(xs)];
}

function boundWord(c: PolicyResult['metrics'][number]['comparator']): string {
  return c === '>' || c === '>=' ? 'maximum' : c === '<' || c === '<=' ? 'minimum' : 'threshold';
}

/** Deterministic, server-generated sentences (the only place numbers appear). Always included. */
export function serverSentences(result: PolicyResult, facts: NormalizedFact[]): AgentSentence[] {
  const known = new Set(facts.map((f) => f.id));
  const ids = (xs: readonly string[]) => unique(xs.filter((x) => known.has(x)));
  const out: AgentSentence[] = [];
  out.push({
    text: `Deterministic policy decision: ${result.decision}. Valid required evidence fields: ${result.coverage.valid} of ${result.coverage.required}.`,
    evidenceIds: [],
    origin: 'SERVER',
  });
  for (const m of result.metrics) {
    const label = truncate(cleanText(m.label || m.name), 120);
    let text: string;
    if (m.value === null || m.status === 'UNAVAILABLE') {
      text = `${label}: unavailable (inputs missing, stale or invalid).`;
    } else {
      const unit = m.name.endsWith('Sec') ? ' s' : '';
      const approx = m.approximate ? ' (approximate)' : '';
      const vs = m.threshold !== null ? ` vs ${boundWord(m.comparator)} ${m.threshold}${unit}` : '';
      const verdict = m.status === 'VIOLATION' ? 'outside the policy limit' : 'within the policy limit';
      text = `${label} is ${m.value}${unit}${approx}${vs}: ${verdict}.`;
    }
    out.push({ text, evidenceIds: ids(m.inputs), origin: 'SERVER' });
  }
  for (const r of result.reasons) {
    const msg = truncate(cleanText(r.message), 240);
    out.push({ text: `${r.severity} ${r.code}: ${msg}`, evidenceIds: ids(r.factIds), origin: 'SERVER' });
  }
  return out;
}

export async function explain(provider: ModelProvider | null, a: ExplainInput): Promise<AgentTrace> {
  const trace: AgentTrace = {
    ...a.trace,
    modelCalls: [...a.trace.modelCalls],
    rejected: [...a.trace.rejected],
    explanation: [],
  };
  const server = serverSentences(a.result, a.facts);
  trace.explanation = server;
  if (provider === null) {
    trace.status = worseStatus(trace.status, 'DISABLED');
    return trace;
  }
  // An AI the server has switched off or blocked for this assessment is never called, whatever provider is
  // passed: the trace keeps saying BLOCKED/DISABLED and carries server sentences only (no model call, no AI budget).
  if (trace.status === 'BLOCKED' || trace.status === 'DISABLED') return trace;
  if (trace.provider === null) trace.provider = provider.provider;
  if (trace.model === null) trace.model = provider.model;
  const reject = (r: Rejection) => {
    if (trace.rejected.length < 96) trace.rejected.push(r);
  };

  const { clock } = a;
  const deadline = resolveDeadline(a.deadlineMs, clock.now());
  const left = remainingMs(clock, deadline);
  if (left < AGENT_LIMITS.minModelCallMs) {
    trace.status = worseStatus(trace.status, 'TIMEOUT');
    return trace;
  }
  const listed = a.facts.slice(0, 64);
  const known = new Set(a.facts.map((f) => f.id));
  // One bounded repair attempt, as in PLAN: an empty (e.g. length-capped runaway reasoning), malformed or
  // schema-invalid output is re-requested once if the deadline still allows a model call. Every attempt is
  // recorded; a timeout or provider error is never retried.
  let v: Record<string, unknown> | null = null;
  let ms = 0;
  let tokens = { inputTokens: null as number | null, outputTokens: null as number | null };
  for (let tryNo = 1; tryNo <= 2 && v === null; tryNo++) {
    const tryLeft = remainingMs(clock, deadline);
    if (tryLeft < AGENT_LIMITS.minModelCallMs) {
      if (tryNo === 1) trace.status = worseStatus(trace.status, 'TIMEOUT');
      break;
    }
    const timeoutMs = Math.min(AGENT_LIMITS.explainCallCapMs, tryLeft);
    const t0 = clock.now();
    let text: string | null = null;
    tokens = { inputTokens: null, outputTokens: null };
    let failure: ReturnType<typeof failureCode> | null = null;
    try {
      const c = await raceTimeout(
        attempt(() =>
          provider.complete({
            system: explainSystemPrompt(a.result.decision),
            user: buildExplainUser({ intent: a.intent, result: a.result, facts: a.facts }),
            jsonSchema: explainSchema(listed.map((f) => f.id)),
            maxTokens: AGENT_LIMITS.explainMaxTokens,
            timeoutMs,
          }),
        ),
        timeoutMs,
      );
      text = typeof c?.text === 'string' ? c.text : null;
      tokens = { inputTokens: c?.inputTokens ?? null, outputTokens: c?.outputTokens ?? null };
    } catch (e) {
      failure = failureCode(e);
    }
    if (failure === null && text === null) failure = 'EMPTY_OUTPUT';
    ms = Math.max(0, clock.now() - t0);
    if (failure !== null || text === null) {
      const code = failure ?? 'EMPTY_OUTPUT';
      trace.modelCalls.push({ phase: 'EXPLAIN', ok: false, ms, ...tokens, error: code });
      if (code === 'EMPTY_OUTPUT' && tryNo === 1) continue;
      trace.status = worseStatus(trace.status, statusForFailure(code));
      return trace;
    }
    const parsed = parseModelJson(text);
    if (!parsed.ok) {
      trace.modelCalls.push({ phase: 'EXPLAIN', ok: false, ms, ...tokens, error: 'INVALID_JSON' });
      reject({ kind: 'SCHEMA', detail: `explanation${tryNo > 1 ? ' (repair attempt)' : ''}: ${parsed.detail}` });
      if (tryNo > 1) trace.status = worseStatus(trace.status, 'INVALID_OUTPUT');
      continue;
    }
    if (!Array.isArray(parsed.value.sentences)) {
      trace.modelCalls.push({ phase: 'EXPLAIN', ok: false, ms, ...tokens, error: 'SCHEMA' });
      reject({ kind: 'SCHEMA', detail: `explanation${tryNo > 1 ? ' (repair attempt)' : ''}: sentences missing or not an array` });
      if (tryNo > 1) trace.status = worseStatus(trace.status, 'INVALID_OUTPUT');
      continue;
    }
    v = parsed.value;
  }
  if (v === null) {
    // Malformed first output and no time for the repair attempt, or both attempts unusable.
    if (trace.modelCalls.some((m) => m.phase === 'EXPLAIN' && (m.error === 'INVALID_JSON' || m.error === 'SCHEMA' || m.error === 'EMPTY_OUTPUT'))) {
      trace.status = worseStatus(trace.status, 'INVALID_OUTPUT');
    }
    return trace;
  }
  for (const k of Object.keys(v)) {
    if (k === 'sentences') continue;
    reject(isForbiddenKey(k) ? { kind: 'POLICY_OVERRIDE', detail: `explanation field ${safeLabel(k, 32)} ignored` } : { kind: 'SCHEMA', detail: `unexpected explanation field ${safeLabel(k, 32)} ignored` });
    for (const p of findForbiddenKeys(v[k], `$.${safeLabel(k, 32)}`)) reject({ kind: 'POLICY_OVERRIDE', detail: `nested field ${p} ignored` });
  }
  trace.modelCalls.push({ phase: 'EXPLAIN', ok: true, ms, ...tokens, error: null });
  const accepted: AgentSentence[] = [];
  const items = v.sentences as unknown[];
  items.forEach((s, i) => {
    if (i >= AGENT_LIMITS.maxSentences) {
      if (i === AGENT_LIMITS.maxSentences) reject({ kind: 'SCHEMA', detail: `more than ${AGENT_LIMITS.maxSentences} sentences; extra ignored` });
      return;
    }
    if (typeof s !== 'object' || s === null || Array.isArray(s)) return reject({ kind: 'SCHEMA', detail: `sentence ${i}: not an object` });
    const o = s as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (k === 'text' || k === 'evidence_ids') continue;
      reject(isForbiddenKey(k) ? { kind: 'POLICY_OVERRIDE', detail: `sentence ${i}: field ${safeLabel(k, 32)} ignored` } : { kind: 'SCHEMA', detail: `sentence ${i}: field ${safeLabel(k, 32)} ignored` });
    }
    const evid = o.evidence_ids;
    // Shape and count are schema rules (evidence_ids: array, minItems 1, maxItems maxEvidenceIdsPerSentence): SCHEMA.
    // UNKNOWN_EVIDENCE_ID is reserved for an id that is not in the evidence (release review HOSTED-12).
    if (!Array.isArray(evid)) return reject({ kind: 'SCHEMA', detail: `sentence ${i}: evidence_ids is not a list` });
    if (evid.length === 0 || evid.length > AGENT_LIMITS.maxEvidenceIdsPerSentence) {
      return reject({ kind: 'SCHEMA', detail: `sentence ${i}: cites ${evid.length} evidence ids; one to ${AGENT_LIMITS.maxEvidenceIdsPerSentence} are allowed` });
    }
    const bad = evid.find((x) => typeof x !== 'string' || !known.has(x));
    if (bad !== undefined) return reject({ kind: 'UNKNOWN_EVIDENCE_ID', detail: `sentence ${i}: evidence id ${safeLabel(bad, 64)} is not in the evidence` });
    const c = checkProse(o.text, a.result.decision, AGENT_LIMITS.maxSentenceChars);
    if (!c.ok) return reject({ kind: c.kind, detail: `sentence ${i}: ${c.detail}` });
    if (accepted.some((x) => x.text === c.text)) return;
    accepted.push({ text: c.text, evidenceIds: unique(evid as string[]), origin: 'MODEL' });
  });
  if (items.length > 0 && accepted.length === 0) trace.status = worseStatus(trace.status, 'INVALID_OUTPUT');
  trace.explanation = [...server, ...accepted];
  return trace;
}
