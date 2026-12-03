/**
 * Verification matrix, family `budget` (50 cases). Invariant: "no cap bypass and honest degradation".
 * Environment: workerd — the real SentinelCore Durable Object (one fresh instance per case), its real SqlBudget and counters
 * in Durable Object SQLite, the real engine/evidence collector, and SYNTHETIC fake providers. No live provider calls.
 *
 * "No cap bypass": a cap is never exceeded (counters stop exactly at the cap, multi-unit requests are all-or-nothing, background
 * work stops at its 80 % share, every network attempt including retries holds a budget unit, a restart does not reset anything).
 * "Honest degradation": when a cap denies work, no provider request is made, the denial is recorded as such (BUDGET_DENIED /
 * CIRCUIT_OPEN / QUOTA_EXCEEDED / BUDGET_EXHAUSTED / DEGRADED), and the decision is never ALLOW on evidence that was not fetched.
 *
 * Test seams: windowed caps are exercised on a SqlBudget built from the instance's own caps, database and provider gate with an
 * injected clock (wall time cannot be advanced in workerd); provider faults/latency are injected into the engine transport;
 * the WebSocket transport is an in-memory socket (support.ts attachFakeStream).
 * Mapping: parameters.attempts = over-cap requests (or restart cycles / consecutive provider failures); parameters.delayMs =
 * offset inside the window (or provider latency / downtime / spacing); parameters.revision = budget units left before the
 * cap (retry_cap, ws_limit) or units used before a restart; seed/ordinal = provider, fault and mode.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { base58Encode, type Assessment, type FetchLike } from '@sentinel/contracts';
import { MAX_RETRIES } from '@sentinel/evidence';
import { BACKGROUND_SHARE, SqlBudget, type BudgetCaps } from '../../src/budget';
import { DAY, MINUTE, peek, tryConsume, windowStart } from '../../src/counters';
import { runAssessment, type EngineContext } from '../../src/engine';
import type { Principal } from '../../src/service';
import {
  MINT, WORKERD_ENVIRONMENT, attachFakeStream, caseCore, fakeSockets, fmix32, guest, hostOf, inDo, intentInput, loadFamily, newReport, normalized, ok, postReport,
  rpcError, skipReconnectBackoff, sleep, type CaseCore, type CaseReport, type CoreInternals, type MatrixCase,
} from './support';

const FAMILY = 'budget';
const VARIANTS = ['minute_cap', 'daily_cap', 'retry_cap', 'restart', 'watch_limit', 'ws_limit'] as const;
const WS_KEY = 'budget:cg_ws:day';
const WS_CAP = 20_000;
const RPC_HOSTS = new Set(['solana-rpc.publicnode.com', 'solana.api.onfinality.io', 'endpoints.omniatech.io', 'api.mainnet-beta.solana.com']);
const cases = loadFamily(FAMILY);
const reports: CaseReport[] = [];

type Provider = 'COINGECKO_REST' | 'SOLANA_RPC' | 'WORKERS_AI';
type Json = Record<string, unknown>;

function caps(c: CoreInternals): BudgetCaps {
  return (c.budget as unknown as { caps: BudgetCaps }).caps;
}
type GateFn = (p: Provider | 'COINGECKO_WS') => 'DISABLED' | 'ACCESS_ENDED' | null;
function gateOf(c: CoreInternals): GateFn {
  return (c as unknown as { providerGate: GateFn }).providerGate.bind(c);
}
/** The instance's own budget class, caps, database and provider gate, on an injected clock. */
function budgetAt(c: CoreInternals, clock: { t: number }, gate: GateFn = gateOf(c)): SqlBudget {
  return new SqlBudget(c.db, caps(c), () => clock.t, gate);
}
const minuteKey = (p: Provider) => (p === 'COINGECKO_REST' ? 'budget:cg_rest:minute' : 'budget:rpc:minute');
const dayKey = (p: Provider) => (p === 'COINGECKO_REST' ? 'budget:cg_rest:day' : 'budget:ai:day');

/**
 * Real-time minute windows: start a wall-clock step only with at least `needMs` left in the current minute, so the window
 * cannot roll over in the middle of the step (waits for the next minute otherwise).
 */
async function awayFromMinuteEdge(needMs = 15_000): Promise<void> {
  const into = Date.now() % MINUTE;
  if (into > MINUTE - needMs) await sleep(MINUTE - into + 50);
}

async function freshCore(c: MatrixCase, suffix = ''): Promise<CaseCore> {
  const core = caseCore('bu', c.id, suffix);
  await ok(core.api.health('live')); // initializes the instance as 'live'
  return core;
}

/** Count requests per provider host family through the engine transport, optionally injecting faults/latency. */
function recorder(): { seen: Record<'COINGECKO_REST' | 'SOLANA_RPC' | 'OTHER', number>; wrap: (real: FetchLike, fault?: (u: string, body: string | null, n: number) => Response | Error | null, latencyMs?: number) => FetchLike; perTarget: Map<string, number> } {
  const seen = { COINGECKO_REST: 0, SOLANA_RPC: 0, OTHER: 0 };
  const perTarget = new Map<string, number>();
  return {
    seen,
    perTarget,
    wrap: (real, fault, latencyMs = 0) => async (input, init) => {
      const u = typeof input === 'string' ? input : (input as Request).url;
      const host = hostOf(u);
      const fam = host === 'pro-api.coingecko.com' ? 'COINGECKO_REST' : RPC_HOSTS.has(host) ? 'SOLANA_RPC' : 'OTHER';
      seen[fam]++;
      const body = typeof init?.body === 'string' ? init.body : null;
      const method = body ? ((JSON.parse(body) as { method?: string }).method ?? '') : '';
      const target = `${host}${fam === 'SOLANA_RPC' ? `#${method}` : new URL(u).pathname}`;
      const n = (perTarget.get(target) ?? 0) + 1;
      perTarget.set(target, n);
      if (latencyMs > 0) await sleep(latencyMs);
      const f = fault?.(u, body, n) ?? null;
      if (f instanceof Error) throw f;
      if (f) return f;
      return real(input, init);
    },
  };
}

function nonAllowOnMissing(a: Assessment, label: string): void {
  expect(a.decision, `${label}: never ALLOW on evidence that was not fetched`).not.toBe('ALLOW');
  expect(a.reasons.some((r) => /REQUIRED_EVIDENCE|MISSING|ERROR|UNAVAILABLE/.test(r.code)), `${label}: the gap is named (${a.reasons.map((r) => r.code).join(',')})`).toBe(true);
}

// ---------------- variants ----------------

async function minuteCap(c: MatrixCase, k: number, sub: Json): Promise<void> {
  const core = await freshCore(c);
  const provider: Provider = k % 2 === 0 ? 'COINGECKO_REST' : 'SOLANA_RPC';
  sub.provider = provider;
  const res = await inDo(core, async (x) => {
    const cap = provider === 'COINGECKO_REST' ? caps(x).restMinute : caps(x).rpcMinute;
    expect(cap).toBe(provider === 'COINGECKO_REST' ? x.cfg.restRpmCap : x.cfg.rpcRpmCap);
    const ws = windowStart(Date.now(), MINUTE) + 7 * MINUTE; // a window of its own, on the injected clock
    const clock = { t: ws + c.parameters.delayMs };
    const b = budgetAt(x, clock);
    const used = () => peek(x.db, minuteKey(provider), clock.t, MINUTE);
    const grant = async (p: 'interactive' | 'background', units = 1) => (await b.reserve(provider, units, p));
    let bg = 0;
    for (;;) { const r = await grant('background'); if (!r.ok) { expect(r.reason).toBe('MINUTE_CAP'); break; } bg++; }
    expect(bg, 'background work stops at its share').toBe(Math.floor(cap * BACKGROUND_SHARE));
    let fg = 0;
    for (;;) {
      if (cap - used() === 2) {
        const all = await grant('interactive', 5); // more units than are left: refused whole, nothing consumed
        expect(all.ok).toBe(false);
        expect(used()).toBe(cap - 2);
      }
      const r = await grant('interactive');
      if (!r.ok) { expect(r.reason).toBe('MINUTE_CAP'); break; }
      fg++;
    }
    expect(bg + fg, 'interactive work may use the rest, never more').toBe(cap);
    const over: string[] = [];
    for (let i = 0; i < c.parameters.attempts; i++) {
      const r = await grant(i % 2 === 0 ? 'interactive' : 'background', 1 + (i % 3));
      over.push(r.ok ? 'GRANTED' : r.reason);
      expect(r.ok, 'over-cap request').toBe(false);
    }
    expect(used(), 'the counter stops exactly at the cap').toBe(cap);
    if (provider === 'COINGECKO_REST') expect(peek(x.db, 'budget:cg_rest:day', clock.t, DAY), 'daily counter moved in lockstep').toBe(cap);
    clock.t = ws + MINUTE - 1;
    expect((await grant('interactive')).ok, 'still the same window').toBe(false);
    clock.t = ws + MINUTE;
    expect((await grant('interactive')).ok, 'the next window opens').toBe(true);
    return { cap, background: bg, interactive: fg, over };
  });
  sub.window = res;
  // honest degradation, end to end at wall time: with the minute budget spent, an assessment makes no request to that provider
  await awayFromMinuteEdge();
  const g = await guest(core.api);
  const rec = recorder();
  const a = await inDo(core, async (x) => {
    const cap = provider === 'COINGECKO_REST' ? caps(x).restMinute : caps(x).rpcMinute;
    while ((await x.budget.reserve(provider, 1, 'interactive')).ok) { /* spend the current window */ }
    expect(peek(x.db, minuteKey(provider), Date.now(), MINUTE)).toBe(cap);
    const base = x.engine();
    return runAssessment({ ...base, fetch: rec.wrap(base.fetch) }, normalized(intentInput()), { principal: g.principal.sessionId, requestId: `req_bu_${c.id}`, watchId: null, priority: 'interactive', nextCheckAt: null });
  });
  expect(rec.seen[provider], `no ${provider} request once its budget is spent`).toBe(0);
  const calls = a.providerCalls.filter((p) => p.provider === provider);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((p) => p.outcome === 'BUDGET_DENIED' || p.outcome === 'CIRCUIT_OPEN'), JSON.stringify(calls.map((p) => p.outcome))).toBe(true);
  nonAllowOnMissing(a, provider);
  sub.degraded = { decision: a.decision, deniedCalls: calls.length, reasons: a.reasons.map((r) => r.code) };
  const h = await ok(core.api.health('live'));
  if (provider === 'COINGECKO_REST') expect((h.budget as { restMinuteUsed: number; restMinuteCap: number }).restMinuteUsed).toBe((h.budget as { restMinuteCap: number }).restMinuteCap);
}

async function dailyCap(c: MatrixCase, k: number, sub: Json): Promise<void> {
  const core = await freshCore(c);
  const kind = (['COINGECKO_REST', 'WORKERS_AI', 'COINGECKO_WS'] as const)[k % 3]!;
  sub.provider = kind;
  if (kind === 'COINGECKO_WS') {
    // the stream's own accounting closure (SentinelCore.init countMessage), at wall time
    const r = await inDo(core, (x) => {
      const count = (x.stream as unknown as { deps: { countMessage: () => boolean } }).deps.countMessage;
      const left = 1 + (fmix32(c.seed) % 50);
      expect(tryConsume(x.db, WS_KEY, WS_CAP - left, WS_CAP, Date.now(), DAY)).toBe(true);
      let granted = 0;
      while (count()) granted++;
      const over = Array.from({ length: c.parameters.attempts }, () => count());
      return { left, granted, over, used: peek(x.db, WS_KEY, Date.now(), DAY) };
    });
    expect(r.granted).toBe(r.left);
    expect(r.over.every((v) => v === false)).toBe(true);
    expect(r.used).toBe(WS_CAP);
    const h = await ok(core.api.health('live'));
    expect((h.budget as { wsDailyMessages: number }).wsDailyMessages).toBe(WS_CAP);
    sub.ws = r;
    return;
  }
  const res = await inDo(core, async (x) => {
    const provider = kind as Provider;
    const cap = provider === 'COINGECKO_REST' ? caps(x).restDaily : caps(x).aiDaily;
    const day0 = windowStart(Date.now(), DAY) + 3 * DAY; // a day of its own, on the injected clock
    const clock = { t: day0 + c.parameters.delayMs };
    // The local runtime has no AI binding, so the instance's gate says DISABLED for WORKERS_AI; the cap logic is reached with an
    // always-open gate (the REST path keeps the instance's real gate).
    const b = budgetAt(x, clock, provider === 'WORKERS_AI' ? () => null : gateOf(x));
    const perMinute = provider === 'COINGECKO_REST' ? caps(x).restMinute : Infinity;
    const run = async (priority: 'interactive' | 'background') => {
      let granted = 0;
      for (let minute = 0; ; minute++) {
        clock.t = day0 + c.parameters.delayMs + minute * MINUTE;
        let inMinute = 0;
        for (;;) {
          const r = await b.reserve(provider, 1, priority);
          if (!r.ok) {
            if (r.reason === 'DAILY_CAP') return granted;
            expect(r.reason).toBe('MINUTE_CAP');
            expect(inMinute).toBeLessThanOrEqual(perMinute);
            break;
          }
          granted++;
          inMinute++;
        }
        expect(minute, 'daily cap must be reached').toBeLessThan(2000);
      }
    };
    const bg = await run('background');
    expect(bg, 'background daily share').toBe(Math.floor(cap * BACKGROUND_SHARE));
    const fg = await run('interactive');
    expect(bg + fg, 'total never exceeds the daily cap').toBe(cap);
    const over: string[] = [];
    for (let i = 0; i < c.parameters.attempts; i++) {
      clock.t += MINUTE; // fresh minute windows do not reopen a spent day
      const r = await b.reserve(provider, 1 + (i % 2), i % 2 === 0 ? 'interactive' : 'background');
      over.push(r.ok ? 'GRANTED' : r.reason);
      expect(r.ok).toBe(false);
    }
    expect(peek(x.db, dayKey(provider), clock.t, DAY)).toBe(cap);
    clock.t = day0 + DAY;
    expect((await b.reserve(provider, 1, 'interactive')).ok, 'the next UTC day opens').toBe(true);
    return { cap, background: bg, interactive: fg, over };
  });
  sub.window = res;
  if (kind === 'WORKERS_AI') {
    // honest degradation end to end: with the AI day spent, the model is never called and the trace says so; the decision is
    // the deterministic one.
    const g = await guest(core.api);
    const out = await inDo(core, async (x) => {
      let modelCalls = 0;
      const fakeAi = { run: async () => { modelCalls++; return { response: '{}' }; } };
      const left = caps(x).aiDaily - peek(x.db, 'budget:ai:day', Date.now(), DAY);
      if (left > 0) expect(tryConsume(x.db, 'budget:ai:day', left, caps(x).aiDaily, Date.now(), DAY)).toBe(true);
      const saved = x.cfg.hasAi;
      x.cfg.hasAi = true; // as if the binding existed: the instance gate now lets the cap decide
      try {
        const base = x.engine();
        const withAi: EngineContext = { ...base, settings: { ...base.settings, hasAi: true }, env: { ...base.env, AI: fakeAi } };
        const intent = normalized(intentInput());
        const a = await runAssessment(withAi, intent, { principal: g.principal.sessionId, requestId: `req_ai_${c.id}`, watchId: null, priority: 'interactive', nextCheckAt: null });
        const det = await runAssessment(base, intent, { principal: g.principal.sessionId, requestId: `req_ai_det_${c.id}`, watchId: null, priority: 'background', nextCheckAt: null });
        return { status: a.agent.status, decision: a.decision, deterministic: det.decision, modelCalls, aiUsed: peek(x.db, 'budget:ai:day', Date.now(), DAY), cap: caps(x).aiDaily };
      } finally { x.cfg.hasAi = saved; }
    });
    expect(out.modelCalls, 'no model call once the AI day is spent').toBe(0);
    expect(out.status).toBe('BUDGET_EXHAUSTED');
    expect(out.decision, 'AI never decides').toBe(out.deterministic);
    expect(out.aiUsed).toBe(out.cap);
    sub.ai = out;
  }
}

const FAULTS = ['http503', 'http429', 'network', 'http500'] as const;

async function retryCap(c: MatrixCase, k: number, sub: Json): Promise<void> {
  const core = await freshCore(c);
  const g = await guest(core.api);
  const fault = FAULTS[k % FAULTS.length]!;
  const h = fmix32(c.seed);
  const provider: 'COINGECKO_REST' | 'SOLANA_RPC' = (h >>> 3) % 2 === 0 ? 'COINGECKO_REST' : 'SOLANA_RPC';
  const cgTargets = ['/onchain/networks/solana/tokens/', '/trades', '/ohlcv/minute'];
  const rpcTargets = ['getGenesisHash', 'getAccountInfo', 'getTokenSupply', 'getTokenLargestAccounts'];
  const left = c.parameters.revision; // budget units left in the current minute before the collection starts
  // with only a few units left, fail the provider's FIRST request so the retries themselves run into the budget
  const target = left <= 3 ? (provider === 'COINGECKO_REST' ? cgTargets[0]! : rpcTargets[0]!) : provider === 'COINGECKO_REST' ? cgTargets[h % cgTargets.length]! : rpcTargets[1 + (h % 3)]!;
  sub.fault = { provider, target, kind: fault, failures: c.parameters.attempts, unitsLeft: left };
  await awayFromMinuteEdge();
  const rec = recorder();
  const log: Array<{ provider: string; ok: boolean; reason: string | null }> = [];
  let failed = 0;
  const inject = (u: string, body: string | null): Response | Error | null => {
    const hit = provider === 'COINGECKO_REST' ? hostOf(u) === 'pro-api.coingecko.com' && u.includes(target) && (target !== '/onchain/networks/solana/tokens/' || !u.includes('/info'))
      : RPC_HOSTS.has(hostOf(u)) && body !== null && body.includes(`"${target}"`);
    if (!hit || failed >= c.parameters.attempts) return null;
    failed++;
    if (fault === 'network') return new Error('synthetic network failure');
    const status = fault === 'http503' ? 503 : fault === 'http429' ? 429 : 500;
    return new Response(JSON.stringify({ error: 'synthetic fault' }), { status, headers: { 'content-type': 'application/json', ...(status === 429 ? { 'retry-after': '1' } : {}) } });
  };
  const out = await inDo(core, async (x) => {
    const cap = provider === 'COINGECKO_REST' ? caps(x).restMinute : caps(x).rpcMinute;
    const pre = Math.max(0, cap - Math.min(left, cap));
    for (let i = 0; i < pre; i++) expect((await x.budget.reserve(provider, 1, 'interactive')).ok).toBe(true);
    const before = peek(x.db, minuteKey(provider), Date.now(), MINUTE);
    const base = x.engine();
    // record every reservation in order next to the requests, through the instance's own budget
    const budget = {
      reserve: async (p: Provider, units: number, priority: 'interactive' | 'background') => { const r = await base.budget.reserve(p, units, priority); log.push({ provider: p, ok: r.ok, reason: r.ok ? null : r.reason }); return r; },
      report: (p: Provider, outcome: never, status: number | null) => base.budget.report(p, outcome, status),
      usage: () => base.budget.usage(),
    } as unknown as SqlBudget;
    const a = await runAssessment({ ...base, budget, fetch: rec.wrap(base.fetch, inject, Math.min(c.parameters.delayMs, 100)) }, normalized(intentInput()), {
      principal: g.principal.sessionId, requestId: `req_retry_${c.id}`, watchId: null, priority: 'interactive', nextCheckAt: null,
    });
    const after = peek(x.db, minuteKey(provider), Date.now(), MINUTE);
    const circuit = x.db.first('SELECT open_until, reason FROM circuits WHERE provider = ?', provider) as { open_until: number; reason: string | null } | null;
    return { a, cap, before, after, circuit };
  });
  const a = out.a;
  const calls = a.providerCalls.filter((p) => p.provider === provider);
  const networked = calls.filter((p) => p.outcome !== 'BUDGET_DENIED' && p.outcome !== 'CIRCUIT_OPEN');
  // every network attempt (retries included) held exactly one budget unit, and the cap was never exceeded
  expect(out.after - out.before, 'budget units consumed == network attempts').toBe(rec.seen[provider]);
  expect(networked.length, 'one honest call record per network attempt').toBe(rec.seen[provider]);
  expect(out.after).toBeLessThanOrEqual(out.cap);
  for (const [t, n] of rec.perTarget) expect(n, `${t}: at most 1 + ${MAX_RETRIES} attempts`).toBeLessThanOrEqual(1 + MAX_RETRIES);
  // every granted reservation became exactly one request; once a reservation is refused (cap or open circuit), every later
  // reservation for that provider is refused too (attempts already holding a unit may still finish)
  const mine = log.filter((l) => l.provider === provider);
  expect(mine.filter((l) => l.ok).length, 'granted reservations == requests').toBe(rec.seen[provider]);
  const firstDenied = mine.findIndex((l) => !l.ok);
  if (firstDenied >= 0) expect(mine.slice(firstDenied).filter((l) => l.ok), 'no reservation granted after a denial').toHaveLength(0);
  // ALLOW only when every required field was still collected (a fault may be absorbed by retries or RPC failover)
  if (a.decision === 'ALLOW') expect(a.coverage.valid, 'ALLOW requires full required coverage').toBe(a.coverage.required);
  sub.result = {
    decision: a.decision, coverage: `${a.coverage.valid}/${a.coverage.required}`, injectedFailures: failed, networkAttempts: rec.seen[provider],
    unitsConsumed: out.after - out.before, outcomes: calls.map((p) => p.outcome), circuit: out.circuit?.reason ?? null,
    reservations: { granted: mine.filter((l) => l.ok).length, denied: mine.filter((l) => !l.ok).map((l) => l.reason) },
  };
}

async function restart(c: MatrixCase, k: number, sub: Json): Promise<void> {
  const core = await freshCore(c);
  const mode = (['exhausted', 'partial'] as const)[k % 2]!;
  sub.mode = mode;
  await awayFromMinuteEdge(15_000 + c.parameters.attempts * (c.parameters.delayMs + 1_000));
  const used = Math.min(c.parameters.revision * 7, 59);
  // spend budget, quota and rate limits, open a circuit, then restart the object repeatedly
  const g = await guest(core.api);
  const before = await inDo(core, async (x) => {
    const cap = caps(x).restMinute;
    const n = mode === 'exhausted' ? cap : used;
    for (let i = 0; i < n; i++) expect((await x.budget.reserve('COINGECKO_REST', 1, 'interactive')).ok).toBe(true);
    x.budget.report('SOLANA_RPC', 'HTTP_ERROR', 500);
    x.budget.report('SOLANA_RPC', 'HTTP_ERROR', 500);
    x.budget.report('SOLANA_RPC', 'HTTP_ERROR', 500); // 3 consecutive failures: SUSTAINED_FAILURE, 30 s
    expect(tryConsume(x.db, `rl:assess:${g.principal.sessionId}`, 29, 30, Date.now(), 3_600_000)).toBe(true);
    return { cap, n, usage: x.budget.usage(), counters: x.db.all('SELECT key, window_start, count FROM counters ORDER BY key'), circuit: x.db.first("SELECT open_until FROM circuits WHERE provider = 'SOLANA_RPC'") };
  });
  const cycles: Json[] = [];
  for (let i = 0; i < c.parameters.attempts; i++) {
    await evictDurableObject(core.stub);
    await sleep(c.parameters.delayMs);
    const after = await inDo(core, async (x) => ({
      fresh: (x as unknown as { running: unknown }).running ?? null,
      counters: x.db.all('SELECT key, window_start, count FROM counters ORDER BY key'),
      usage: x.budget.usage(),
      rpc: await x.budget.reserve('SOLANA_RPC', 1, 'interactive'),
    }));
    expect(after.counters, 'counters survive the restart unchanged').toEqual(before.counters);
    expect(after.usage).toEqual(before.usage);
    expect(after.rpc, 'an open circuit survives the restart').toEqual({ ok: false, reason: 'CIRCUIT_OPEN' });
    const h = await ok(core.api.health('live'));
    expect((h.budget as { restMinuteUsed: number }).restMinuteUsed).toBe(before.n);
    expect((h.providers as { solanaRpc: { state: string } }).solanaRpc.state).toBe('DOWN');
    cycles.push({ restMinuteUsed: (h.budget as { restMinuteUsed: number }).restMinuteUsed });
  }
  // after the restarts, the remaining budget is exactly what was left: no reset, no double count
  const rest = await inDo(core, async (x) => {
    let granted = 0;
    while ((await x.budget.reserve('COINGECKO_REST', 1, 'interactive')).ok) granted++;
    return { granted, used: peek(x.db, 'budget:cg_rest:minute', Date.now(), MINUTE) };
  });
  expect(rest.granted).toBe(before.cap - before.n);
  expect(rest.used).toBe(before.cap);
  // the session quota (29 of 30 spent before the restarts): exactly one more assessment, then QUOTA_EXCEEDED
  expect((await ok(core.api.assess('live', g.principal, intentInput()))).status).toBe(201);
  const q = await rpcError(core.api.assess('live', g.principal, intentInput()));
  expect(q.code).toBe('QUOTA_EXCEEDED');
  sub.cycles = cycles;
  sub.remainingAfterRestarts = rest.granted;
}

async function watchLimit(c: MatrixCase, k: number, sub: Json): Promise<void> {
  const mode = (['per-session', 'global', 'concurrent-last-slot', 'replay'] as const)[k % 4]!;
  sub.mode = mode;
  const core = await freshCore(c);
  const replay = mode === 'replay' ? caseCore('bu', c.id, '-replay') : null;
  const limits = await inDo(core, (x) => ({ perSession: x.cfg.maxWatchesPerSession, global: x.cfg.maxWatches }));
  const session = () => guest(core.api);
  const start = (p: Principal) => (replay ? replay.api.replayStart('replay', p, { scenario: 'baseline-pass' }) : core.api.startWatch('live', p, { intent: intentInput(), durationSec: 120 }));
  const where = replay ?? core;
  const rows = () => inDo(where, (x) => x.db.first("SELECT (SELECT COUNT(*) FROM watches) AS w, (SELECT COUNT(*) FROM watches WHERE lifecycle = 'ACTIVE') AS active, (SELECT COUNT(*) FROM events WHERE type = 'WATCH_STARTED') AS started, (SELECT COUNT(*) FROM assessments) AS a") as unknown as { w: number; active: number; started: number; a: number });
  const refusedWithoutTrace = async (p: Principal, label: string) => {
    const b = await rows();
    const e = await rpcError(start(p));
    expect(e.code, label).toBe('QUOTA_EXCEEDED');
    expect(await rows(), `${label}: no watch, event or assessment`).toEqual(b);
    return e;
  };
  if (mode === 'per-session' || mode === 'replay') {
    const s = await session();
    const ids: string[] = [];
    for (let i = 0; i < limits.perSession; i++) ids.push((await ok(start(s.principal))).watch.watchId);
    for (let i = 0; i < c.parameters.attempts; i++) { await refusedWithoutTrace(s.principal, `start beyond the per-session limit (${i})`); await sleep(c.parameters.delayMs); }
    // capacity is honest: a stopped watch, or one past its expiry (before any sweep), no longer counts
    await ok((replay ?? core).api.stopWatch(replay ? 'replay' : 'live', s.principal, ids[0]!));
    const third = await ok(start(s.principal));
    await inDo(where, (x) => { x.db.run('UPDATE watches SET expires_at = ? WHERE id = ?', Date.now() - 1, ids[1]!); });
    const fourth = await ok(start(s.principal));
    // Finish the watch past its expiry now (one scheduler pass), so the alarm that every start schedules cannot expire it between
    // the two snapshots of the refused attempt below (the remaining watches' first re-checks are 30 s away).
    await inDo(where, (x) => x.alarm());
    expect(await inDo(where, (x) => x.db.first<{ lifecycle: string }>('SELECT lifecycle FROM watches WHERE id = ?', ids[1]!)?.lifecycle)).toBe('EXPIRED');
    await refusedWithoutTrace(s.principal, 'per-session limit after freeing two slots');
    sub.freed = [third.watch.watchId.slice(0, 8), fourth.watch.watchId.slice(0, 8)];
  } else if (mode === 'global') {
    const holders = Math.ceil(limits.global / limits.perSession);
    for (let i = 0; i < holders; i++) {
      const s = await session();
      for (let j = 0; j < limits.perSession && (await rows()).active < limits.global; j++) await ok(start(s.principal));
    }
    expect((await rows()).active).toBe(limits.global);
    const outsiders = await Promise.all(Array.from({ length: c.parameters.attempts }, () => session()));
    for (const o of outsiders) { await refusedWithoutTrace(o.principal, 'start beyond the global limit'); await sleep(c.parameters.delayMs); }
    const h = await ok(core.api.health('live'));
    expect(h.watches).toEqual({ active: limits.global, max: limits.global });
  } else {
    const holders = Math.ceil((limits.global - 1) / limits.perSession);
    for (let i = 0; i < holders; i++) {
      const s = await session();
      for (let j = 0; j < limits.perSession && (await rows()).active < limits.global - 1; j++) await ok(start(s.principal));
    }
    expect((await rows()).active).toBe(limits.global - 1);
    const racers = await Promise.all(Array.from({ length: c.parameters.attempts + 1 }, () => session()));
    const results = await Promise.all(racers.map((r) => start(r.principal)));
    const won = results.filter((r) => r.ok).length;
    sub.racers = { racers: racers.length, won, refused: results.filter((r) => !r.ok).map((r) => (r.ok ? '' : r.error.code)) };
    expect(won, 'exactly one racer gets the last slot').toBe(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.error.code === 'QUOTA_EXCEEDED')).toBe(true);
    expect((await rows()).active).toBe(limits.global);
  }
  // a start refused for capacity spends no unit of the session's hourly quota (capacity is checked first, in the same
  // transaction that would consume the unit)
  const probe = await session();
  const quotaKey = `${replay ? 'rl:replay' : 'rl:assess'}:${probe.principal.sessionId}`;
  for (let i = 0; i < limits.perSession; i++) await start(probe.principal).catch(() => null);
  const before = await inDo(where, (x) => peek(x.db, quotaKey, Date.now(), 3_600_000));
  const refused = await start(probe.principal);
  const after = await inDo(where, (x) => peek(x.db, quotaKey, Date.now(), 3_600_000));
  sub.quotaUnitsSpentByRefusedStart = after - before;
  expect(refused.ok, 'the probe start is refused (capacity)').toBe(false);
  expect(after - before, 'a refused start spends no quota unit').toBe(0);
  // clean up: stop everything so no scheduler pass outlives the case
  await inDo(where, (x) => { x.db.run("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'"); });
}

async function wsLimit(c: MatrixCase, k: number, sub: Json): Promise<void> {
  const core = await freshCore(c);
  const g = await guest(core.api);
  const w = await ok(core.api.startWatch('live', g.principal, { intent: intentInput(), durationSec: 600 }));
  await runDurableObjectAlarm(core.stub);
  const left = c.parameters.revision; // WebSocket messages left today before the cap
  const sent = left + c.parameters.attempts;
  const phase1 = await inDo(core, async (x) => {
    attachFakeStream(x);
    await x.alarm();
    const sockets = fakeSockets(x);
    expect(sockets).toHaveLength(1);
    sockets[0]!.handshake();
    expect(x.stream!.status()).toBe('CONNECTED');
    expect(tryConsume(x.db, WS_KEY, WS_CAP - left, WS_CAP, Date.now(), DAY)).toBe(true);
    const before = x.stream!.diagnostics().observations;
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < sent; i++) {
      sockets[0]!.price(MINT, (0.2415 + (i % 7) * 0.0001).toFixed(6), nowSec - 1);
      if (c.parameters.delayMs > 0 && i % 10 === 0) await sleep(Math.min(c.parameters.delayMs, 50));
    }
    const d = x.stream!.diagnostics();
    return { accepted: d.observations - before, used: peek(x.db, WS_KEY, Date.now(), DAY), state: d.state, lastError: d.lastError, sockets: sockets.length };
  });
  expect(phase1.accepted, 'exactly the messages left in the day are used').toBe(left);
  expect(phase1.used, 'the WebSocket day counter stops at the cap').toBe(WS_CAP);
  expect(phase1.state).toBe('DEGRADED');
  expect(phase1.lastError).toMatch(/budget/i);
  // later scheduler passes must not reconnect while the day's budget is spent (no CONNECTED/RESTORED claim, no new socket)
  const phase2 = await inDo(core, async (x) => {
    for (let i = 0; i < Math.max(2, c.parameters.attempts); i++) { skipReconnectBackoff(x); await x.alarm(); fakeSockets(x).at(-1)?.handshake(); }
    const ev = x.store.events(w.watch.watchId, 0, 1000).map((e) => e.type);
    return { sockets: fakeSockets(x).length, state: x.stream!.status(), events: ev, degraded: (x.db.first('SELECT degraded FROM watches WHERE id = ?', w.watch.watchId) as { degraded: number }).degraded };
  });
  const lastDegraded = phase2.events.lastIndexOf('STREAM_DEGRADED');
  sub.afterExhaustion = { sockets: phase2.sockets, state: phase2.state, eventsAfterDegraded: phase2.events.slice(lastDegraded + 1) };
  expect(phase2.sockets, 'no reconnect while the WebSocket budget is exhausted').toBe(1);
  expect(phase2.state).not.toBe('CONNECTED');
  expect(phase2.events.slice(lastDegraded + 1), 'no STREAM_RESTORED while exhausted').not.toContain('STREAM_RESTORED');
  expect(phase2.degraded, 'the watch stays marked degraded').toBe(1);
  const h = await ok(core.api.health('live'));
  const hws = (h.providers as { coingeckoWs: { state: string; reason: string | null } }).coingeckoWs;
  expect(hws.state).toBe('DISABLED');
  expect(hws.reason, 'health says why the stream is closed').toBe('DAILY_MESSAGE_BUDGET_SPENT');
  expect((h.budget as { wsDailyMessages: number; wsDailyMessagesCap: number })).toMatchObject({ wsDailyMessages: WS_CAP, wsDailyMessagesCap: WS_CAP });
  const ss = await ok(core.api.streamStatus('live'));
  expect({ state: ss?.state, reason: ss?.reason }, 'stream status gives the same state and reason').toEqual({ state: 'DISABLED', reason: 'DAILY_MESSAGE_BUDGET_SPENT' });
  sub.healthWhileExhausted = hws;
  // re-checks continue on REST while the stream is off (honest degradation, not a stall)
  const rev = await inDo(core, async (x) => {
    const sk = (x.db.first('SELECT subject_key FROM watches WHERE id = ?', w.watch.watchId) as { subject_key: string }).subject_key;
    const r0 = x.store.subjectRevision(sk);
    x.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', w.watch.watchId);
    for (let i = 0; i < 3 && x.store.subjectRevision(sk) === r0; i++) await x.alarm();
    return x.store.subjectRevision(sk) - r0;
  });
  expect(rev).toBe(1);
  // the next UTC day: the window rolls over and the stream comes back
  const phase3 = await inDo(core, async (x) => {
    x.db.run('UPDATE counters SET window_start = window_start - ? WHERE key = ?', DAY, WS_KEY);
    skipReconnectBackoff(x);
    await x.alarm();
    const s = fakeSockets(x).at(-1)!;
    s.handshake();
    const before = x.stream!.diagnostics().observations;
    s.price(MINT, '0.2416', Math.floor(Date.now() / 1000) - 1);
    const out: Json = { sockets: fakeSockets(x).length, state: x.stream!.status(), accepted: x.stream!.diagnostics().observations - before };
    if (k % 2 === 0) {
      // subscription cap per socket: never more than 100 tokens, whatever the caller asks for
      const many = Array.from({ length: 150 }, (_, i) => base58Encode(Uint8Array.from({ length: 32 }, (_, j) => (fmix32(c.seed + i * 64 + j) % 255) + 1)));
      await x.stream!.sync(many);
      out.subscribedMax = x.stream!.diagnostics().subscriptions;
      await x.stream!.sync([MINT]);
    }
    return out;
  });
  expect(phase3.sockets).toBe(2);
  expect(phase3.state).toBe('CONNECTED');
  expect(phase3.accepted).toBe(1);
  if (phase3.subscribedMax !== undefined) expect(phase3.subscribedMax as number).toBeLessThanOrEqual(100);
  sub.nextDay = phase3;
  await ok(core.api.stopWatch('live', g.principal, w.watch.watchId));
}

const RUN: Record<(typeof VARIANTS)[number], (c: MatrixCase, k: number, sub: Json) => Promise<void>> = {
  minute_cap: minuteCap, daily_cap: dailyCap, retry_cap: retryCap, restart, watch_limit: watchLimit, ws_limit: wsLimit,
};

describe('verification matrix: budget (workerd, real SentinelCore budget)', () => {
  it('has exactly 50 cases covering every budget variant', () => {
    expect(cases).toHaveLength(50);
    expect(new Set(cases.map((c) => c.variant))).toEqual(new Set(VARIANTS));
    expect(new Set(cases.map((c) => c.id)).size).toBe(50);
  });

  const ordinal = new Map<string, number>();
  for (const c of cases) {
    const k = ordinal.get(c.variant) ?? 0;
    ordinal.set(c.variant, k + 1);
    it(`${c.id} ${c.variant} (rev ${c.parameters.revision}, delay ${c.parameters.delayMs}ms, x${c.parameters.attempts})`, async () => {
      const report = newReport(c);
      const sub: Json = {};
      try {
        await RUN[c.variant as (typeof VARIANTS)[number]](c, k, sub);
        report.pass = true;
      } finally {
        report.subchecks = sub;
        reports.push(report);
      }
    });
  }

  afterAll(async () => {
    await postReport(FAMILY, WORKERD_ENVIRONMENT, reports, {
      invariant: 'no cap bypass and honest degradation',
      mapping: 'attempts = over-cap requests / restart cycles / consecutive provider failures; delayMs = offset in window / latency / downtime / spacing; revision = units left before the cap (retry_cap, ws_limit) or used before a restart; seed/ordinal = provider, fault, mode',
      variants: VARIANTS,
    });
  });
});

