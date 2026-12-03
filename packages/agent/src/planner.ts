/**
 * Bounded AI planner. The model may only pick read-only tools from the server's catalog with typed
 * arguments; every field it returns is re-validated here. It never returns or influences decisions,
 * policy, budgets, URLs, keys or signing. Tool findings are passed through unchanged in number
 * (downgrade-only); nothing returned here can remove a reason.
 */
import {
  canonicalize,
  isSolanaAddress,
  toRfc3339,
  type AgentToolCall,
  type AgentTrace,
  type ChallengeFinding,
  type NormalizedFact,
  type ProviderCallRecord,
} from '@sentinel/contracts';
import { attempt, raceTimeout, remainingMs, resolveDeadline, DeadlineExceeded } from './deadline';
import { parseModelJson } from './json';
import { AGENT_LIMITS, NO_OPTIONAL_CHECK_NOTE, NO_USABLE_TOOL_NOTE } from './limits';
import type { AgentInput, AgentToolPort, ModelProvider, PlannerOutput, ToolRunResult, ToolSpec } from './ports';
import { buildPlanUser, PLAN_SYSTEM_PROMPT, type PriorToolResult } from './prompts';
import { planSchema } from './schemas';
import { checkProse, findForbiddenKeys, isForbiddenKey, safeLabel } from './text';
import { callOutcome, failureCode, newTrace, statusForFailure, worseStatus } from './trace';

type Rejection = AgentTrace['rejected'][number];

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_TOOL_ITEMS_EXAMINED = 16;
const MAX_ARG_VALUE_CHARS = 64;

function clampInt(v: unknown, lo: number, hi: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : lo;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validSpecs(tools: AgentToolPort): ToolSpec[] {
  let raw: readonly ToolSpec[];
  try {
    raw = tools.specs();
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ToolSpec[] = [];
  for (const s of raw as readonly unknown[]) {
    if (!isObj(s) || typeof s.name !== 'string' || !TOOL_NAME_RE.test(s.name) || seen.has(s.name) || !isObj(s.args)) continue;
    seen.add(s.name);
    out.push(s as unknown as ToolSpec);
  }
  return out;
}

/** Bounded copy of model-supplied args for the trace (hostile: keys/values reduced to safe labels). */
function traceArgs(args: unknown): Record<string, string> {
  if (!isObj(args)) return {};
  const out: Record<string, string> = {};
  for (const k of Object.keys(args).slice(0, 4)) {
    if (isForbiddenKey(k) || k === '__proto__' || k === 'constructor' || k === 'prototype') continue; // never echoed as a field
    const v = args[k];
    out[safeLabel(k, 32)] = typeof v === 'string' ? safeLabel(v, MAX_ARG_VALUE_CHARS) : '?';
  }
  return out;
}

/** Exact typed-argument check against the ToolSpec. The intent mint is implicit and never accepted. */
function checkArgs(spec: ToolSpec, args: unknown, pools: ReadonlySet<string>): { ok: true; args: Record<string, string> } | { ok: false; detail: string } {
  const a = args === undefined || args === null ? {} : args;
  if (!isObj(a)) return { ok: false, detail: 'args must be an object' };
  const declared = Object.keys(spec.args);
  for (const k of Object.keys(a)) if (!declared.includes(k)) return { ok: false, detail: `undeclared argument ${safeLabel(k, 32)}` };
  const out: Record<string, string> = {};
  for (const k of declared) {
    const def = spec.args[k];
    const v = a[k];
    if (def === undefined) return { ok: false, detail: 'invalid tool spec' };
    if (typeof v !== 'string') return { ok: false, detail: `argument ${safeLabel(k, 32)} missing or not a string` };
    if (v.length === 0 || v.length > MAX_ARG_VALUE_CHARS) return { ok: false, detail: `argument ${safeLabel(k, 32)} length` };
    if (def.type === 'pool') {
      if (!pools.has(v)) return { ok: false, detail: `argument ${safeLabel(k, 32)} is not an eligible pool` };
    } else if (def.type === 'enum') {
      if (!(def.values ?? []).includes(v)) return { ok: false, detail: `argument ${safeLabel(k, 32)} not in enum` };
    } else {
      return { ok: false, detail: 'unsupported argument type' };
    }
    out[k] = v;
  }
  return { ok: true, args: out };
}

function normalizeFinding(f: unknown, tool: string): ChallengeFinding {
  const o = isObj(f) ? f : {};
  return {
    code: 'CHALLENGE_DISCREPANCY',
    tool: typeof o.tool === 'string' && o.tool.length > 0 ? o.tool : tool,
    factIds: Array.isArray(o.factIds) ? o.factIds.filter((x): x is string => typeof x === 'string') : [],
    summary: typeof o.summary === 'string' && o.summary.length > 0 ? o.summary : `challenge discrepancy reported by ${tool}`,
  };
}

/** Defensive shape check of a tool result. Findings are never dropped (malformed ones are coerced). */
function normalizeToolResult(r: unknown, tool: string): ToolRunResult {
  const o = isObj(r) ? r : {};
  const facts = Array.isArray(o.facts) ? o.facts.filter((f): f is NormalizedFact => isObj(f) && typeof f.id === 'string') : [];
  const findings = Array.isArray(o.findings) ? o.findings.map((f) => normalizeFinding(f, tool)) : [];
  const calls = Array.isArray(o.calls) ? o.calls.filter((c): c is ProviderCallRecord => isObj(c) && typeof c.provider === 'string') : [];
  const summary: Record<string, string> = {};
  if (isObj(o.summary)) for (const [k, v] of Object.entries(o.summary).slice(0, 24)) if (typeof v === 'string') summary[k] = v;
  return { facts, findings, calls, summary };
}

function errorCode(e: unknown): string | null {
  return isObj(e) && typeof e.code === 'string' ? e.code : null;
}

const BUDGET_ERROR_CODES = new Set(['BUDGET_DENIED', 'BUDGET_EXHAUSTED', 'MINUTE_CAP', 'DAILY_CAP', 'CIRCUIT_OPEN', 'ACCESS_ENDED']);
/** AgentToolCall.rejectionReason for a tool whose provider call was not attempted because the provider is disabled. */
const PROVIDER_DISABLED = 'PROVIDER_DISABLED';

interface PlanRoundResult {
  usable: boolean;
  accepted: Array<{ tool: string; args: Record<string, string> }>;
}

export async function runPlanner(provider: ModelProvider | null, tools: AgentToolPort, input: AgentInput): Promise<PlannerOutput> {
  const { clock, bundle, intent, provisional } = input;
  const start = clock.now();
  const deadline = resolveDeadline(input.deadlineMs, start);
  const trace = newTrace(provider);
  const facts: NormalizedFact[] = [];
  const findings: ChallengeFinding[] = [];
  const calls: ProviderCallRecord[] = [];
  const maxCalls = clampInt(input.maxToolCalls, 0, AGENT_LIMITS.maxToolCalls);
  const maxRounds = clampInt(input.maxRounds, 0, AGENT_LIMITS.maxRounds);
  // Every return goes through here: when no optional read-only check finished OK, the trace says so explicitly.
  const finish = (): PlannerOutput => {
    if (!trace.toolCalls.some((c) => c.accepted && c.outcome === 'OK')) trace.note = `${trace.note} ${NO_OPTIONAL_CHECK_NOTE}`;
    return { trace, facts, findings, calls };
  };
  if (provider === null) return finish();
  if (maxRounds === 0) {
    trace.status = 'DISABLED';
    return finish();
  }

  const pools = new Set((bundle.pools ?? []).map((p) => p.address).filter((a) => isSolanaAddress(a)));
  // Offer only tools whose arguments can be satisfied: a pool tool without any eligible pool is unusable, and a
  // catalog of unusable tools was observed (live, gpt-oss-20b) to send the model into runaway hidden reasoning.
  const specs = validSpecs(tools).filter((s) => pools.size > 0 || !Object.values(s.args).some((d) => d.type === 'pool'));
  if (specs.length === 0) {
    // Nothing the model could choose would run: skip PLAN (no model call, no budget spent) and say so.
    trace.note = `${trace.note} ${NO_USABLE_TOOL_NOTE}`;
    return finish();
  }
  const specByName = new Map(specs.map((s) => [s.name, s]));
  const knownIds = new Set(bundle.facts.map((f) => f.id));
  const seenCalls = new Set<string>();
  let acceptedTotal = 0;
  let prior: PriorToolResult[] = [];
  let stop = false;

  const reject = (r: Rejection) => {
    if (trace.rejected.length < 64) trace.rejected.push(r);
  };
  const rejectCall = (round: number, tool: unknown, args: unknown, kind: Rejection['kind'], detail: string) => {
    reject({ kind, detail });
    if (trace.toolCalls.length < 32) {
      trace.toolCalls.push({ tool: safeLabel(tool, 64), args: traceArgs(args), round, accepted: false, rejectionReason: kind, outcome: 'REJECTED', factIds: [], ms: null });
    }
  };

  const validatePlan = (round: number, v: Record<string, unknown>): PlanRoundResult => {
    const required = ['questions', 'tool_calls', 'uncertainties', 'claim_evidence_ids'] as const;
    // 1. Fields that would steer decisions/policy are recorded and ignored.
    for (const k of Object.keys(v)) {
      if ((required as readonly string[]).includes(k)) continue;
      if (isForbiddenKey(k)) reject({ kind: 'POLICY_OVERRIDE', detail: `output field ${safeLabel(k, 32)} ignored` });
      else reject({ kind: 'SCHEMA', detail: `unexpected output field ${safeLabel(k, 32)} ignored` });
      for (const p of findForbiddenKeys(v[k], `$.${safeLabel(k, 32)}`)) reject({ kind: 'POLICY_OVERRIDE', detail: `nested field ${p} ignored` });
    }
    // 2. Structure: all four arrays must be present.
    const missing = required.filter((k) => !Array.isArray(v[k]));
    if (missing.length > 0) {
      reject({ kind: 'SCHEMA', detail: `missing or non-array field(s): ${missing.join(', ')}` });
      return { usable: false, accepted: [] };
    }
    // 3. Questions / uncertainties: model prose, same rules as explanations, and no decision wording at
    //    all (the decision is not final while planning).
    const decision = null;
    const prose = (items: unknown[], into: string[], cap: number, label: string) => {
      items.forEach((q, i) => {
        if (i >= cap) {
          if (i === cap) reject({ kind: 'SCHEMA', detail: `more than ${cap} ${label}; extra ignored` });
          return;
        }
        const c = checkProse(q, decision, AGENT_LIMITS.maxProseChars);
        if (!c.ok) reject({ kind: c.kind, detail: `${label}[${i}] (round ${round}): ${c.detail}` });
        else if (into.length < cap && !into.includes(c.text)) into.push(c.text);
      });
    };
    prose(v.questions as unknown[], trace.questions, AGENT_LIMITS.maxQuestions, 'questions');
    prose(v.uncertainties as unknown[], trace.uncertainties, AGENT_LIMITS.maxUncertainties, 'uncertainties');
    // 4. Claimed evidence ids must exist.
    (v.claim_evidence_ids as unknown[]).forEach((id, i) => {
      if (i >= AGENT_LIMITS.maxClaimIds) {
        if (i === AGENT_LIMITS.maxClaimIds) reject({ kind: 'SCHEMA', detail: 'too many claim_evidence_ids; extra ignored' });
        return;
      }
      if (typeof id !== 'string' || !knownIds.has(id)) reject({ kind: 'UNKNOWN_EVIDENCE_ID', detail: `claim_evidence_ids[${i}] ${safeLabel(id, 64)} is not in the evidence` });
    });
    // 5. Tool calls: catalog + exact typed args + budget.
    const accepted: PlanRoundResult['accepted'] = [];
    const items = v.tool_calls as unknown[];
    items.forEach((item, i) => {
      if (i >= MAX_TOOL_ITEMS_EXAMINED) {
        if (i === MAX_TOOL_ITEMS_EXAMINED) rejectCall(round, '?', {}, 'OVER_BUDGET', `${items.length - i} further tool calls ignored`);
        return;
      }
      if (!isObj(item)) return rejectCall(round, '?', {}, 'SCHEMA', `tool_calls[${i}] is not an object`);
      for (const k of Object.keys(item)) {
        if (k === 'tool' || k === 'args') continue;
        reject(isForbiddenKey(k) ? { kind: 'POLICY_OVERRIDE', detail: `tool_calls[${i}].${safeLabel(k, 32)} ignored` } : { kind: 'SCHEMA', detail: `tool_calls[${i}].${safeLabel(k, 32)} ignored` });
      }
      const name = item.tool;
      if (typeof name !== 'string') return rejectCall(round, '?', item.args, 'SCHEMA', `tool_calls[${i}].tool is not a string`);
      const spec = specByName.get(name);
      if (!spec) return rejectCall(round, name, item.args, 'UNKNOWN_TOOL', `tool ${safeLabel(name, 48)} is not in the catalog`);
      if (isObj(item.args)) {
        for (const k of Object.keys(item.args)) {
          if (!Object.hasOwn(spec.args, k) && isForbiddenKey(k)) reject({ kind: 'POLICY_OVERRIDE', detail: `tool_calls[${i}].args.${safeLabel(k, 32)} ignored` });
        }
      }
      const a = checkArgs(spec, item.args, pools);
      if (!a.ok) return rejectCall(round, name, item.args, 'BAD_ARGS', `${spec.name}: ${a.detail}`);
      const key = `${spec.name}|${canonicalize(a.args)}`;
      if (seenCalls.has(key)) return rejectCall(round, name, a.args, 'BAD_ARGS', `${spec.name}: duplicate call`);
      if (acceptedTotal >= maxCalls) return rejectCall(round, name, a.args, 'OVER_BUDGET', `tool call limit ${maxCalls} reached`);
      seenCalls.add(key);
      acceptedTotal++;
      accepted.push({ tool: spec.name, args: a.args });
    });
    return { usable: true, accepted };
  };

  for (let round = 1; round <= maxRounds && !stop; round++) {
    if (round > 1 && (!prior.some((p) => p.outcome === 'OK') || acceptedTotal >= maxCalls)) break;
    const planLeft = remainingMs(clock, deadline) - AGENT_LIMITS.explainReserveMs;
    if (round > 1 && planLeft < AGENT_LIMITS.secondRoundMinMs) break; // deadline does not allow a second round
    if (planLeft < AGENT_LIMITS.minModelCallMs) {
      // Round 1 without time is a timeout; a skipped second round is simply the deadline at work.
      if (round === 1) trace.status = worseStatus(trace.status, 'TIMEOUT');
      break;
    }
    const timeoutMs = Math.min(AGENT_LIMITS.planCallCapMs, planLeft);
    const user = buildPlanUser({
      intent,
      bundle,
      provisional,
      specs,
      round,
      toolCallsRemaining: maxCalls - acceptedTotal,
      roundsRemaining: maxRounds - round,
      prior,
    });
    const schema = planSchema(specs.map((s) => s.name), maxCalls - acceptedTotal);
    trace.rounds = round;
    // One bounded repair attempt: a malformed PLAN output is re-requested once if the deadline still allows a call.
    // Every attempt is recorded in the trace; a timeout or provider error is never retried.
    let plan: ReturnType<typeof validatePlan> | null = null;
    let invalidSeen = false;
    for (let tryNo = 1; tryNo <= 2 && plan === null; tryNo++) {
      const tryLeft = remainingMs(clock, deadline) - AGENT_LIMITS.explainReserveMs;
      if (tryNo > 1 && tryLeft < AGENT_LIMITS.minModelCallMs) break;
      const callTimeoutMs = tryNo === 1 ? timeoutMs : Math.min(AGENT_LIMITS.planCallCapMs, tryLeft);
      const t0 = clock.now();
      let text: string | null = null;
      let tokens = { inputTokens: null as number | null, outputTokens: null as number | null };
      let failure: ReturnType<typeof failureCode> | null = null;
      try {
        const c = await raceTimeout(
          attempt(() => provider.complete({ system: PLAN_SYSTEM_PROMPT, user, jsonSchema: schema, maxTokens: AGENT_LIMITS.planMaxTokens, timeoutMs: callTimeoutMs })),
          callTimeoutMs,
        );
        text = typeof c?.text === 'string' ? c.text : null;
        tokens = { inputTokens: c?.inputTokens ?? null, outputTokens: c?.outputTokens ?? null };
        if (text === null) failure = 'EMPTY_OUTPUT';
      } catch (e) {
        failure = failureCode(e);
      }
      const ms = Math.max(0, clock.now() - t0);
      const record = (ok: boolean, error: string | null, invalid: boolean) => {
        trace.modelCalls.push({ phase: 'PLAN', ok, ms, inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, error });
        calls.push({ provider: 'WORKERS_AI', route: `AI.run ${provider.model.replace(/[^A-Za-z0-9@/._:-]/g, '').slice(0, 96)}`, at: toRfc3339(t0), ms, httpStatus: null, outcome: callOutcome(failure, invalid) });
      };
      if (failure !== null || text === null) {
        const code = failure ?? 'EMPTY_OUTPUT';
        record(false, code, code === 'EMPTY_OUTPUT');
        // An empty output (e.g. a length-capped runaway of hidden reasoning) is a malformed output: repair once.
        if (code === 'EMPTY_OUTPUT') {
          invalidSeen = true;
          continue;
        }
        trace.status = worseStatus(trace.status, statusForFailure(code));
        break;
      }
      const parsed = parseModelJson(text);
      if (!parsed.ok) {
        record(false, 'INVALID_JSON', true);
        reject({ kind: 'SCHEMA', detail: `plan round ${round}${tryNo > 1 ? ' (repair attempt)' : ''}: ${parsed.detail}` });
        invalidSeen = true;
        continue;
      }
      const validated = validatePlan(round, parsed.value);
      if (!validated.usable) {
        record(false, 'SCHEMA', true);
        invalidSeen = true;
        continue;
      }
      record(true, null, false);
      plan = validated;
    }
    if (plan === null) {
      if (invalidSeen) trace.status = worseStatus(trace.status, 'INVALID_OUTPUT');
      break;
    }

    // Execute accepted read-only tools in parallel, each bounded by the shared deadline.
    const roundPrior: PriorToolResult[] = [];
    const results = await Promise.all(
      plan.accepted.map(async (c) => {
        const left = remainingMs(clock, deadline) - AGENT_LIMITS.explainReserveMs;
        const entry: AgentToolCall = { tool: c.tool, args: c.args, round, accepted: true, rejectionReason: null, outcome: 'SKIPPED', factIds: [], ms: null };
        if (left < AGENT_LIMITS.minToolCallMs) {
          entry.rejectionReason = 'DEADLINE';
          return { entry, result: null as ToolRunResult | null, timeout: true, budget: false, disabled: false };
        }
        const tt = clock.now();
        try {
          const raw = await raceTimeout(attempt(() => tools.run(c.tool, c.args)), Math.min(AGENT_LIMITS.toolCallCapMs, left));
          const result = normalizeToolResult(raw, c.tool);
          // A call refused by an open circuit never ran either; it is treated like a budget refusal, consistent with the thrown path.
          const budget = result.calls.some((x) => x.outcome === 'BUDGET_DENIED' || x.outcome === 'CIRCUIT_OPEN');
          // A provider call refused because the provider is switched off or its access ended (gate outcome DISABLED) never
          // ran: the tool did not check anything, so it is SKIPPED (not OK) and no further round can do better.
          const disabled = !budget && result.calls.some((x) => x.outcome === 'DISABLED');
          entry.ms = Math.max(0, clock.now() - tt);
          entry.outcome = budget || disabled ? 'SKIPPED' : 'OK';
          entry.rejectionReason = budget ? 'BUDGET_DENIED' : disabled ? PROVIDER_DISABLED : null;
          return { entry, result, timeout: false, budget, disabled };
        } catch (e) {
          entry.ms = Math.max(0, clock.now() - tt);
          const code = errorCode(e);
          if (e instanceof DeadlineExceeded) {
            entry.outcome = 'ERROR';
            entry.rejectionReason = 'TIMEOUT';
            return { entry, result: null, timeout: true, budget: false, disabled: false };
          }
          if (code !== null && BUDGET_ERROR_CODES.has(code)) {
            entry.outcome = 'SKIPPED';
            entry.rejectionReason = 'BUDGET_DENIED';
            return { entry, result: null, timeout: false, budget: true, disabled: false };
          }
          if (code === 'DISABLED') {
            entry.outcome = 'SKIPPED';
            entry.rejectionReason = PROVIDER_DISABLED;
            return { entry, result: null, timeout: false, budget: false, disabled: true };
          }
          if (code === 'UNKNOWN_TOOL' || code === 'BAD_ARGS') {
            entry.accepted = false;
            entry.outcome = 'REJECTED';
            entry.rejectionReason = code;
            reject({ kind: code, detail: `${c.tool}: rejected by the tool gateway` });
            return { entry, result: null, timeout: false, budget: false, disabled: false };
          }
          entry.outcome = 'ERROR';
          return { entry, result: null, timeout: false, budget: false, disabled: false };
        }
      }),
    );
    for (const r of results) {
      if (r.result) {
        const ids: string[] = [];
        for (const f of r.result.facts) {
          if (knownIds.has(f.id)) continue; // never duplicate an id already in the evidence
          knownIds.add(f.id);
          facts.push(f);
          ids.push(f.id);
        }
        r.entry.factIds = ids;
        findings.push(...r.result.findings);
        calls.push(...r.result.calls);
      }
      trace.toolCalls.push(r.entry);
      roundPrior.push({ tool: r.entry.tool, args: r.entry.args, outcome: r.entry.outcome, result: r.result });
      if (r.timeout) {
        trace.status = worseStatus(trace.status, 'TIMEOUT');
        stop = true;
      }
      if (r.budget) {
        reject({ kind: 'OVER_BUDGET', detail: `${r.entry.tool}: provider budget denied by the server gate` });
        trace.status = worseStatus(trace.status, 'BUDGET_EXHAUSTED');
        stop = true;
      }
      if (r.disabled) {
        // The model itself works, but the optional checks' provider is off: degraded, and no further PLAN round is spent.
        trace.status = worseStatus(trace.status, 'DEGRADED');
        stop = true;
      }
    }
    prior = roundPrior;
  }
  return finish();
}
