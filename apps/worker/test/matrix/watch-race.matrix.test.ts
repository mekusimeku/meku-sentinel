/**
 * Verification matrix, family `watch_race` (50 cases). Invariant: "no stale current pointer or favorable expired receipt".
 * Environment: workerd — the real SentinelCore Durable Object (engine, store, SQLite, alarms, key ring, stream supervisor),
 * one fresh instance per case, SYNTHETIC fake providers. No live provider calls.
 *
 * Case mapping (deterministic):
 *  - parameters.revision: the subject revision the watch reaches (watch start = revision 1, then revision-1 real re-checks
 *    through runAssessment with the scheduler's per-pass bundle cache) before the race is applied;
 *  - parameters.attempts: how many duplicate deliveries / concurrent writers / stop calls / restarts / expiry sweeps /
 *    disconnects / stale writers the variant applies;
 *  - parameters.delayMs: spacing or latency of the race (provider latency, gap between deliveries, outage length, offset past expiry);
 *  - seed: fmix32(seed) picks the release order, the fault kind and the stale revisions.
 * out_of_order runs two sub-modes on one subject: commit order (every writer sees the same market; revision follows commit
 * order) and then evidence order (CORRECTNESS-3): writers collect different worlds at distinct times, older ones a favourable
 * market and newer ones an adverse one (reserves collapsed below the policy minimum), and are released so the writers with
 * the oldest evidence commit last. The current decision must never rest on evidence older than any committed decision:
 * subjects.evidence_at never goes backwards, an older-evidence writer collects again (and, in the adverse world, never signs
 * ALLOW), and a direct commit of older evidence is refused with STALE_EVIDENCE.
 * After every case the subject is audited: receipts have exactly the revisions 1..N (CAS, no gaps or duplicates); the subject
 * pointer names revision N; every other receipt is SUPERSEDED or REVOKED; no receipt reads CURRENT at or after its expiresAt;
 * events are in seq order with non-decreasing revisions; revocation events name receipts that really are revoked; and the
 * independent verifier (@sentinel/client) proceeds on a receipt only when its status is CURRENT and its decision ALLOW.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { evictDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { randomId, type Assessment, type FetchLike, type NormalizedIntent, type ReceiptStatus, type SignedReceipt, type WatchEvent } from '@sentinel/contracts';
import { buildReceiptPayload, signReceipt } from '@sentinel/receipts';
import { currentPolicyHash, runAssessment, type EngineContext } from '../../src/engine';
import type { CommitInput, Store, WatchRow } from '../../src/store';
import type { KeyRing } from '../../src/keys';
import type { Principal } from '../../src/service';
import {
  MINT, WORKERD_ENVIRONMENT, attachFakeStream, caseCore, fakeSockets, fmix32, gate, guest, hostOf, inDo, intentInput, loadFamily, newReport, normalized, ok, postReport,
  skipReconnectBackoff, sleep, verifyAgainst, withEngineFetch, type CaseCore, type CaseReport, type CoreInternals, type MatrixCase,
} from './support';

const FAMILY = 'watch_race';
const VARIANTS = ['duplicate', 'out_of_order', 'concurrent_recheck', 'stop_vs_recheck', 'restart', 'expired', 'ws_disconnect', 'old_revision'] as const;
const RECHECK_MS = 30_000;
const cases = loadFamily(FAMILY);
const reports: CaseReport[] = [];

interface World {
  core: CaseCore;
  token: string;
  principal: Principal;
  watchId: string;
  subjectKey: string;
  intent: NormalizedIntent;
}

interface ReceiptAudit { id: string; revision: number; decision: string; state: ReceiptStatus['state']; stateAtExpiry: ReceiptStatus['state']; revokedReason: string | null; expiresAt: number }
interface Audit { lifecycle: WatchRow['lifecycle']; revision: number; currentReceiptId: string | null; receipts: ReceiptAudit[]; events: WatchEvent[]; watchCommits: number }

function row<T>(c: CoreInternals, q: string, ...b: SqlStorageValue[]): T | null {
  return c.db.first(q, ...b) as unknown as T | null;
}

async function audit(core: CaseCore, watchId: string): Promise<Audit> {
  return inDo(core, async (c) => {
    const w = row<WatchRow>(c, 'SELECT * FROM watches WHERE id = ?', watchId)!;
    const s = row<{ revision: number; current_receipt_id: string | null }>(c, 'SELECT revision, current_receipt_id FROM subjects WHERE subject_key = ?', w.subject_key);
    const hash = await currentPolicyHash();
    const now = Date.now();
    const rs = c.db.all('SELECT id, revision, decision, expires_at FROM receipts WHERE subject_key = ? ORDER BY revision ASC', w.subject_key) as unknown as Array<{ id: string; revision: number; decision: string; expires_at: number }>;
    const receipts = rs.map((r) => {
      const st = c.store.receiptStatus(r.id, now, hash)!;
      return { id: r.id, revision: r.revision, decision: r.decision, state: st.state, stateAtExpiry: c.store.receiptStatus(r.id, r.expires_at, hash)!.state, revokedReason: st.revokedReason, expiresAt: r.expires_at };
    });
    const commits = row<{ n: number }>(c, 'SELECT COUNT(*) AS n FROM assessments WHERE watch_id = ?', watchId)!.n;
    return { lifecycle: w.lifecycle, revision: s?.revision ?? 0, currentReceiptId: s?.current_receipt_id ?? null, receipts, events: c.store.events(watchId, 0, 1000), watchCommits: commits };
  });
}

/** The family invariant on persisted state (see file header). */
function assertSubject(a: Audit, label: string): void {
  const revs = a.receipts.map((r) => r.revision);
  expect(revs, `${label}: receipt revisions are exactly 1..N`).toEqual(Array.from({ length: a.revision }, (_, i) => i + 1));
  if (a.revision > 0) expect(a.currentReceiptId, `${label}: pointer names the highest revision`).toBe(a.receipts[a.receipts.length - 1]!.id);
  for (const r of a.receipts) {
    if (r.id !== a.currentReceiptId) expect(['SUPERSEDED', 'REVOKED'], `${label}: old receipt rev ${r.revision} must never read CURRENT`).toContain(r.state);
    expect(r.stateAtExpiry, `${label}: receipt rev ${r.revision} must not be CURRENT at its expiresAt`).not.toBe('CURRENT');
  }
  for (let i = 1; i < a.events.length; i++) {
    expect(a.events[i]!.seq, `${label}: event seq order`).toBeGreaterThan(a.events[i - 1]!.seq);
    expect(a.events[i]!.revision, `${label}: event revisions never go backwards`).toBeGreaterThanOrEqual(a.events[i - 1]!.revision);
  }
  for (const e of a.events) {
    expect(e.revision, `${label}: event revision <= subject revision`).toBeLessThanOrEqual(a.revision);
    const rid = (e.data as { receiptId?: unknown }).receiptId;
    if (typeof rid !== 'string') continue;
    const target = a.receipts.find((r) => r.id === rid);
    expect(target, `${label}: ${e.type} names a receipt of this subject`).toBeDefined();
    if (e.type === 'RECEIPT_REVOKED') expect(target!.state, `${label}: RECEIPT_REVOKED receipt is revoked`).toBe('REVOKED');
    if (e.type === 'RECEIPT_SUPERSEDED') expect(['SUPERSEDED', 'REVOKED']).toContain(target!.state);
  }
}

/** Independent consumer on the current receipt and up to three older ones: proceed only for a CURRENT ALLOW. */
async function assertVerifier(w: World, a: Audit, label: string, sub: Record<string, unknown>): Promise<void> {
  const ids = new Set<string>();
  if (a.currentReceiptId) ids.add(a.currentReceiptId);
  const older = a.receipts.filter((r) => r.id !== a.currentReceiptId);
  for (const r of [older[older.length - 1], older[0], older[Math.floor(older.length / 2)]]) if (r) ids.add(r.id);
  const checks: Array<{ revision: number; state: string; decision: string; proceed: boolean; refusals: string[] }> = [];
  for (const id of ids) {
    const signed = await inDo(w.core, (c) => c.store.signedReceipt(id));
    const ra = a.receipts.find((r) => r.id === id)!;
    const v = await verifyAgainst(w.core, signed!, w.intent);
    const st = await ok(w.core.api.receiptStatus('live', id));
    checks.push({ revision: ra.revision, state: st.state, decision: ra.decision, proceed: v.proceed, refusals: v.refusals });
    if (v.proceed) {
      expect(st.state, `${label}: verifier proceeded on rev ${ra.revision}`).toBe('CURRENT');
      expect(ra.decision).toBe('ALLOW');
      expect(id).toBe(a.currentReceiptId);
    }
    if (id !== a.currentReceiptId) expect(v.refusals, `${label}: old rev ${ra.revision}`).toContain('STATUS_NOT_CURRENT');
  }
  sub.verifier = checks;
}

async function setup(c: MatrixCase, suffix = ''): Promise<World> {
  const core = caseCore('wr', c.id, suffix);
  const g = await guest(core.api);
  const i = intentInput();
  const started = await ok(core.api.startWatch('live', g.principal, { intent: i, durationSec: 1800 }));
  const watchId = started.watch.watchId;
  const subjectKey = await inDo(core, (x) => row<{ subject_key: string }>(x, 'SELECT subject_key FROM watches WHERE id = ?', watchId)!.subject_key);
  const w: World = { core, token: g.token, principal: g.principal, watchId, subjectKey, intent: normalized(i) };
  await seedRevisions(w, c.parameters.revision);
  // Flush the start's 250 ms kick alarm now (the pass re-schedules for the next due check, >= 30 s away), so no automatic
  // scheduler pass can start in the middle of the race below.
  await runDurableObjectAlarm(core.stub);
  return w;
}

/** Real re-checks (same call as SentinelCore.tickInner, one shared per-pass bundle cache) until the subject reaches `target`. */
async function seedRevisions(w: World, target: number): Promise<void> {
  await inDo(w.core, async (c) => {
    const wr = row<WatchRow>(c, 'SELECT * FROM watches WHERE id = ?', w.watchId)!;
    const cache = new Map();
    while (c.store.subjectRevision(wr.subject_key) < target) {
      await runAssessment(c.engine(), JSON.parse(wr.intent) as NormalizedIntent, {
        principal: wr.principal, requestId: `watch_${wr.id}`, watchId: wr.id, priority: 'background', nextCheckAt: Date.now() + RECHECK_MS, bundleCache: cache,
      });
    }
  });
}

/** Make the watch due and deliver scheduler passes until one of them has re-checked it (a background alarm may be mid-pass). */
async function recheckNow(w: World): Promise<number> {
  return inDo(w.core, async (c) => {
    const before = c.store.subjectRevision(w.subjectKey);
    c.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', w.watchId);
    for (let i = 0; i < 4 && c.store.subjectRevision(w.subjectKey) === before; i++) await c.alarm();
    return c.store.subjectRevision(w.subjectKey) - before;
  });
}

const latency = (ms: number) => (real: FetchLike): FetchLike => async (i, init) => { if (ms > 0) await sleep(ms); return real(i, init); };

async function stopAll(w: World): Promise<void> {
  await w.core.api.stopWatch('live', w.principal, w.watchId);
}

// ---------------- variants ----------------

async function duplicate(c: MatrixCase, k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const R = c.parameters.revision;
  const n = c.parameters.attempts;
  // (1) the same due re-check delivered n times in sequence: exactly one new revision
  const rev0 = (await audit(w.core, w.watchId)).revision;
  expect(rev0).toBe(R);
  expect(await recheckNow(w)).toBe(1);
  for (let i = 1; i < n; i++) {
    await sleep(c.parameters.delayMs);
    await inDo(w.core, (x) => x.alarm());
  }
  const a1 = await audit(w.core, w.watchId);
  expect(a1.revision, 'sequential duplicate deliveries').toBe(R + 1);
  // (2) n concurrent deliveries of one due re-check: the serialized scheduler re-checks once
  const conc = await inDo(w.core, async (x) => {
    x.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', w.watchId);
    const before = x.store.subjectRevision(w.subjectKey);
    await Promise.all(Array.from({ length: Math.max(2, n) }, () => x.alarm()));
    if (x.store.subjectRevision(w.subjectKey) === before) await x.alarm(); // a pass that had already selected its due rows was joined
    return x.store.subjectRevision(w.subjectKey) - before;
  });
  expect(conc, 'concurrent duplicate deliveries').toBe(1);
  // (3) the same interactive request (same requestId) repeated n times, sequentially then concurrently: one assessment
  const i = intentInput({ requestId: `req_dup_${c.id}_${k}` });
  const first = await ok(w.core.api.assess('live', w.principal, i));
  expect(first.status).toBe(201);
  const replays: Array<{ status: number; same: boolean }> = [];
  for (let j = 1; j < n; j++) {
    await sleep(c.parameters.delayMs);
    const again = await ok(w.core.api.assess('live', w.principal, i));
    replays.push({ status: again.status, same: again.assessment.assessmentId === first.assessment.assessmentId });
    expect(again.status).toBe(200);
    expect(again.assessment.assessmentId).toBe(first.assessment.assessmentId);
  }
  const i2 = intentInput({ requestId: `req_dupc_${c.id}_${k}` });
  const burst = await Promise.all(Array.from({ length: Math.max(2, n) }, () => ok(w.core.api.assess('live', w.principal, i2))));
  const ids = new Set(burst.map((b) => b.assessment.assessmentId));
  sub.concurrentDuplicateRequests = { sent: burst.length, distinctAssessments: ids.size, statuses: burst.map((b) => b.status) };
  expect(ids.size, 'concurrent duplicates of one requestId must yield one assessment').toBe(1);
  expect(burst.filter((b) => b.status === 201)).toHaveLength(1);
  const a = await audit(w.core, w.watchId);
  expect(a.revision, 'one revision per distinct request').toBe(R + 4);
  sub.sequentialReplays = replays;
  return w;
}

async function outOfOrder(c: MatrixCase, _k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const R = c.parameters.revision;
  const n = c.parameters.attempts + 1;
  const h = fmix32(c.seed);
  // release order: a seed-chosen permutation that is never the start order (reverse when the shuffle is the identity)
  const order = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1, x = h; i > 0; i--, x = fmix32(x + i)) { const j = x % (i + 1); [order[i], order[j]] = [order[j]!, order[i]!]; }
  if (order.every((v, i) => v === i)) order.reverse();
  const results = await inDo(w.core, async (x) => {
    const wr = row<WatchRow>(x, 'SELECT * FROM watches WHERE id = ?', w.watchId)!;
    const gates = order.map(() => gate());
    const resolved: number[] = [];
    const runs = Array.from({ length: n }, (_, idx) => {
      const base: EngineContext = x.engine();
      const ctx: EngineContext = { ...base, fetch: async (u, init) => { await gates[idx]!.wait(); return base.fetch(u, init); } };
      return runAssessment(ctx, JSON.parse(wr.intent) as NormalizedIntent, {
        principal: wr.principal, requestId: `watch_${wr.id}`, watchId: wr.id, priority: 'background', nextCheckAt: Date.now() + RECHECK_MS,
      }).then((a) => { resolved.push(idx); return a; });
    });
    for (const idx of order) {
      gates[idx]!.open();
      await sleep(c.parameters.delayMs);
    }
    const settled = await Promise.allSettled(runs);
    return { resolved, settled: settled.map((s, idx) => (s.status === 'fulfilled' ? { idx, revision: s.value.subject.revision, decision: s.value.decision } : { idx, error: String((s.reason as Error)?.message ?? s.reason).slice(0, 120) })) };
  });
  sub.releaseOrder = order;
  sub.runs = results.settled;
  const done = results.settled.filter((r): r is { idx: number; revision: number; decision: Assessment['decision'] } => 'revision' in r);
  expect(done.length, 'at least one out-of-order writer commits').toBeGreaterThan(0);
  for (const r of results.settled) if (!('revision' in r)) expect(r.error, 'a writer may only lose the CAS race (CONFLICT), never corrupt state').toMatch(/conflict/i);
  // revisions follow commit order, never start order
  const byResolution = results.resolved.map((idx) => done.find((d) => d.idx === idx)!.revision);
  for (let i = 1; i < byResolution.length; i++) expect(byResolution[i]!).toBeGreaterThan(byResolution[i - 1]!);
  expect(new Set(done.map((d) => d.revision)).size).toBe(done.length);
  const a = await audit(w.core, w.watchId);
  expect(a.revision).toBe(R + done.length);
  sub.commitOrder = { writers: n, committed: done.length };
  sub.evidenceOrder = await evidenceOrder(w, c);
  return w;
}

/** Synthetic adverse world: every pool's reported reserve collapses below the policy minimum (50,000 USD). */
const COLLAPSED_RESERVE_USD = '40000';
const TOKEN_ROUTE = /^\/api\/v3\/onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The market a writer sees: the fake provider's world, with the token route's reserves collapsed while `adverse()`. */
function marketAt(real: FetchLike, adverse: () => boolean): FetchLike {
  return async (u, init) => {
    const r = await real(u, init);
    if (!adverse() || hostOf(u) !== 'pro-api.coingecko.com' || !TOKEN_ROUTE.test(new URL(u).pathname) || r.status !== 200) return r;
    const j = (await r.json()) as { included?: Array<{ attributes?: Record<string, unknown> }> };
    for (const p of j.included ?? []) if (p.attributes) p.attributes.reserve_in_usd = COLLAPSED_RESERVE_USD;
    return new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

interface CommitLog { writer: number; ok: boolean; reason: string | null; revision: number; decision: string; evidenceAt: number | null }

/** The engine's store, with every commit attempt (and its outcome) recorded in commit order. */
function recordingStore(store: Store, log: CommitLog[], writer: number): Store {
  return new Proxy(store, {
    get(t, k) {
      if (k === 'commit') {
        return (input: CommitInput, now: number) => {
          const res = t.commit(input, now);
          log.push({ writer, ok: res.ok, reason: res.ok ? null : res.reason ?? 'REVISION_CAS', revision: input.receipt.payload.revision, decision: input.receipt.payload.decision, evidenceAt: input.evidenceAt ?? null });
          return res;
        };
      }
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

/** The key ring, with the writer held at its signing-key read (after collection, planning and explanation) until released. */
function heldKeys(keys: KeyRing, held: { wait: () => Promise<void> }, onHeld: () => void): KeyRing {
  return new Proxy(keys, {
    get(t, k) {
      if (k === 'signingKey') return async (now: number) => { onHeld(); await held.wait(); return t.signingKey(now); };
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
}

function permuted<T>(xs: T[], seed: number): T[] {
  const out = [...xs];
  for (let i = out.length - 1, x = fmix32(seed); i > 0; i--, x = fmix32(x + i)) { const j = x % (i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

const TOKEN_CALL = (route: string) => route.startsWith('GET /onchain/networks/solana/tokens/{mint}') && !route.includes('info');

/**
 * Evidence-order sub-mode (CORRECTNESS-3). A control re-check first shows the favourable market gives ALLOW. Then attempts + 1
 * writers on the watch's subject: the first `older` collect the favourable market at distinct times and are held before
 * signing; then the market turns adverse and the `newer` ones collect it (distinct times) and are held too. Release: the
 * newer writers first (seed order), then the older ones (seed order), each settling before the next, so the writers with the
 * oldest evidence commit last. Seam: the provider MINUTE counters are reset before each collection, so a minute cap (the
 * budget family's subject) cannot turn the favourable world into REVIEW and hide a stale ALLOW.
 */
async function evidenceOrder(w: World, c: MatrixCase): Promise<Record<string, unknown>> {
  const n = c.parameters.attempts + 1;
  const h = fmix32(c.seed ^ 0x5bd1e995);
  const older = 1 + (h % (n - 1)); // 1 .. n-1 favourable (older) writers, the rest adverse (newer)
  const run = await inDo(w.core, async (x) => {
    const wr = row<WatchRow>(x, 'SELECT * FROM watches WHERE id = ?', w.watchId)!;
    const freshMinute = () => { x.db.run("DELETE FROM counters WHERE key IN ('budget:cg_rest:minute', 'budget:rpc:minute')"); };
    freshMinute();
    // control: the favourable (older) world gives ALLOW, so an older-evidence writer that won would be a stale ALLOW
    const control = await runAssessment(x.engine(), JSON.parse(wr.intent) as NormalizedIntent, {
      principal: wr.principal, requestId: `watch_${wr.id}`, watchId: wr.id, priority: 'background', nextCheckAt: Date.now() + RECHECK_MS,
    });
    const baseline = control.decision;
    const startRevision = x.store.subjectRevision(w.subjectKey);
    const startHead = x.store.subjectHead(w.subjectKey);
    let adverse = false;
    const log: CommitLog[] = [];
    const holds = Array.from({ length: n }, () => gate());
    const held = Array.from({ length: n }, () => false);
    const startedAt: number[] = [];
    const runs: Array<Promise<Assessment>> = [];
    const start = (idx: number) => {
      const base: EngineContext = x.engine();
      const ctx: EngineContext = {
        ...base, fetch: marketAt(base.fetch, () => adverse), store: recordingStore(base.store, log, idx), keys: heldKeys(base.keys, holds[idx]!, () => { held[idx] = true; }),
      };
      startedAt[idx] = Date.now();
      runs[idx] = runAssessment(ctx, JSON.parse(wr.intent) as NormalizedIntent, {
        principal: wr.principal, requestId: `watch_${wr.id}`, watchId: wr.id, priority: 'background', nextCheckAt: Date.now() + RECHECK_MS,
      });
      runs[idx]!.catch(() => undefined); // settled below; never an unhandled rejection
    };
    const untilHeld = async (idx: number) => { for (let i = 0; i < 4000 && !held[idx]; i++) await sleep(5); return held[idx]!; };
    const heldInTime: boolean[] = [];
    for (let i = 0; i < older; i++) { await sleep(2); freshMinute(); start(i); heldInTime.push(await untilHeld(i)); }
    await sleep(2);
    adverse = true; // the market changes: every later collection sees the collapsed reserves
    const flipAt = Date.now();
    for (let i = older; i < n; i++) { await sleep(2); freshMinute(); start(i); heldInTime.push(await untilHeld(i)); }
    const order = [...permuted(Array.from({ length: n - older }, (_, i) => older + i), h + 1), ...permuted(Array.from({ length: older }, (_, i) => i), h + 2)];
    const outcomes: Array<Record<string, unknown>> = [];
    for (const idx of order) {
      freshMinute();
      holds[idx]!.open();
      const r = await runs[idx]!.then((a) => ({ a }), (e: unknown) => ({ error: String((e as Error)?.message ?? e).slice(0, 120) }));
      if ('a' in r) {
        outcomes.push({
          writer: idx, older: idx < older, revision: r.a.subject.revision, decision: r.a.decision, recollected: /collected again before signing/.test(r.a.agent.note),
          tokenCollections: r.a.providerCalls.filter((p) => p.provider === 'COINGECKO_REST' && TOKEN_CALL(p.route)).length,
        });
      } else outcomes.push({ writer: idx, older: idx < older, error: r.error });
      await sleep(c.parameters.delayMs);
    }
    const head = x.store.subjectHead(w.subjectKey);
    // A direct commit of older evidence (the oldest writer's collection time) at the CURRENT revision: refused, nothing written.
    const counts = () => row<{ r: number; a: number; e: number }>(x, 'SELECT (SELECT COUNT(*) FROM receipts) AS r, (SELECT COUNT(*) FROM assessments) AS a, (SELECT COUNT(*) FROM events) AS e')!;
    const before = { ...counts(), ...x.store.subjectHead(w.subjectKey) };
    const latest = JSON.parse(row<{ body: string }>(x, 'SELECT a.body FROM assessments a JOIN subjects s ON s.subject_key = a.subject_key AND s.revision = a.revision WHERE a.subject_key = ?', w.subjectKey)!.body) as Assessment;
    const key = await x.keys.signingKey(Date.now());
    const hash = await currentPolicyHash();
    const now = Date.now();
    const payload = buildReceiptPayload({
      receiptId: randomId('rcpt_', 16), issuer: x.cfg.issuer, audience: x.cfg.audience, environment: 'live', intentHash: latest.intentHash, policyHash: hash,
      evidenceDigest: latest.evidence.digest, revision: head.revision + 1, decision: 'ALLOW', issuedAtMs: now, expiresAtMs: now + 20_000, kid: key.kid,
    });
    const receipt = await signReceipt(payload, key);
    const stale = x.store.commit({
      subjectKey: w.subjectKey, principal: wr.principal, intentHash: latest.intentHash, expectedRevision: head.revision, receipt,
      assessment: { ...latest, assessmentId: randomId('asm_', 16), receipt, decision: 'ALLOW', subject: { revision: head.revision + 1, watchId: w.watchId } },
      watchId: w.watchId, nextCheckAt: null, evidenceAt: startedAt[0]!,
    }, now);
    const after = { ...counts(), ...x.store.subjectHead(w.subjectKey) };
    return { startRevision, startHead, baseline, flipAt, startedAt, heldInTime, order, outcomes, log, head, stale, unchanged: JSON.stringify(after) === JSON.stringify(before) };
  });
  const sub: Record<string, unknown> = {
    writers: n, older, newer: n - older, releaseOrder: run.order, baselineDecision: run.baseline,
    outcomes: run.outcomes, commits: run.log.map((l) => ({ writer: l.writer, ok: l.ok, reason: l.reason, revision: l.revision, decision: l.decision, evidenceAfterFlipMs: l.evidenceAt === null ? null : l.evidenceAt - run.flipAt })),
    staleDirectCommit: run.stale,
  };
  expect(run.baseline, 'control: the older (favourable) world gives ALLOW').toBe('ALLOW');
  expect(run.heldInTime.every(Boolean), 'every writer collected and was held before signing').toBe(true);
  for (let i = 0; i < older; i++) expect(run.startedAt[i]!, 'older writers collected before the market changed').toBeLessThan(run.flipAt);
  // every writer commits exactly once, in release order (each settles before the next is released)
  expect(run.outcomes.map((o) => o.error ?? null), 'no writer fails').toEqual(run.outcomes.map(() => null));
  expect(run.outcomes.map((o) => o.revision)).toEqual(run.order.map((_, i) => run.startRevision + 1 + i));
  const commits = run.log.filter((l) => l.ok);
  expect(commits.map((l) => l.writer)).toEqual(run.order);
  // CORRECTNESS-3: the subject's evidence time never goes backwards, and no commit after the change rests on older evidence
  let prev = run.startHead.evidenceAt ?? -Infinity;
  for (const l of commits) {
    expect(l.evidenceAt, `writer ${l.writer}: commit carries its evidence time`).not.toBeNull();
    expect(l.evidenceAt!, `writer ${l.writer}: evidence time never goes backwards`).toBeGreaterThanOrEqual(prev);
    expect(l.evidenceAt!, `writer ${l.writer}: committed evidence is from the current (adverse) market`).toBeGreaterThanOrEqual(run.flipAt);
    expect(l.decision, `writer ${l.writer}: no ALLOW from the adverse market`).not.toBe('ALLOW');
    expect(l.decision, `writer ${l.writer}: the collapsed reserves are observed (BLOCK), not merely unavailable`).toBe('BLOCK');
    prev = l.evidenceAt!;
  }
  expect(run.head.evidenceAt, 'the pointer carries the newest committed evidence time').toBe(prev);
  expect(run.head.revision).toBe(run.startRevision + n);
  for (const o of run.outcomes.filter((x) => x.older === true)) {
    expect(o.recollected, `older writer ${String(o.writer)} collected again before signing`).toBe(true);
    expect(o.tokenCollections, `older writer ${String(o.writer)}: both collections are on its call record`).toBe(2);
    expect(o.decision).not.toBe('ALLOW');
  }
  // the store refuses an older-evidence decision at the current revision outright
  expect(run.stale).toEqual({ ok: false, reason: 'STALE_EVIDENCE', currentRevision: run.head.revision });
  expect(run.unchanged, 'a refused stale commit writes nothing').toBe(true);
  return sub;
}

async function concurrentRecheck(c: MatrixCase, _k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const R = c.parameters.revision;
  // a second watch of the same principal on the same mint (another subject): one pass must re-check both, sharing evidence
  const w2 = await ok(w.core.api.startWatch('live', w.principal, { intent: intentInput({ usdNotional: '300' }), durationSec: 1800 }));
  const before = await audit(w.core, w.watchId);
  const before2 = await audit(w.core, w2.watch.watchId);
  const passes = inDo(w.core, (x) => withLatency(x, c.parameters.delayMs, async () => {
    x.db.run('UPDATE watches SET next_check_at = 0 WHERE id IN (?, ?)', w.watchId, w2.watch.watchId);
    await Promise.all(Array.from({ length: c.parameters.attempts }, () => x.alarm()));
    const n1 = row<{ n: number }>(x, 'SELECT COUNT(*) AS n FROM assessments WHERE watch_id = ?', w.watchId)!.n;
    if (n1 === before.watchCommits) await x.alarm(); // joined a pass that had selected its rows before the update
  }));
  // an interactive assessment of the same subject races the scheduler passes
  await sleep(1);
  const interactive = await w.core.api.assess('live', w.principal, intentInput());
  await passes;
  const a = await audit(w.core, w.watchId);
  const a2 = await audit(w.core, w2.watch.watchId);
  sub.interactive = interactive.ok ? { revision: interactive.value.assessment.subject.revision, decision: interactive.value.assessment.decision } : interactive.error;
  expect(interactive.ok).toBe(true);
  expect(a.watchCommits - before.watchCommits, 'concurrent passes re-check a due watch exactly once').toBe(1);
  expect(a2.watchCommits - before2.watchCommits, 'the second watch on the mint is re-checked in the same pass').toBe(1);
  expect(a.revision, 'recheck + interactive commit = two distinct revisions').toBe(R + 2);
  expect(a2.revision).toBe(2);
  const pass = await inDo(w.core, (x) => x.db.all('SELECT body FROM assessments WHERE watch_id IN (?, ?) ORDER BY created_at DESC LIMIT 2', w.watchId, w2.watch.watchId) as unknown as Array<{ body: string }>);
  const restCalls = pass.map((p) => (JSON.parse(p.body) as Assessment).providerCalls.filter((x) => x.provider === 'COINGECKO_REST').length);
  sub.passRestCalls = restCalls;
  expect(restCalls.filter((n) => n === 0), 'per-mint dedup: one of the two re-checks reused the pass bundle').toHaveLength(1);
  assertSubject(a2, 'second watch');
  await ok(w.core.api.stopWatch('live', w.principal, w2.watch.watchId));
  return w;
}

function withLatency<R>(x: CoreInternals, ms: number, body: () => Promise<R>): Promise<R> {
  return withEngineFetch(x, latency(ms), body);
}

async function stopVsRecheck(c: MatrixCase, k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const mode = (['stop-during-collection', 'stop-before-pass', 'stop-after-commit'] as const)[k % 3]!;
  sub.mode = mode;
  const stops = () => Promise.all(Array.from({ length: c.parameters.attempts }, () => w.core.api.stopWatch('live', w.principal, w.watchId)));
  if (mode === 'stop-during-collection') {
    const g = gate();
    let entered = false;
    const pass = inDo(w.core, (x) => withEngineFetch(x, (real) => async (u, init) => { entered = true; await g.wait(); return real(u, init); }, () => {
      x.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', w.watchId);
      return x.alarm();
    }));
    for (let i = 0; i < 2000 && !entered; i++) await sleep(5); // generous: the machine may be loaded
    sub.recheckWasInFlight = entered;
    expect(entered, 'the re-check must be in flight when the stop arrives').toBe(true);
    await sleep(c.parameters.delayMs);
    const r = await stops();
    expect(r.every((x) => x.ok && x.value.watch.lifecycle === 'STOPPED')).toBe(true);
    g.open();
    await pass;
  } else if (mode === 'stop-before-pass') {
    await inDo(w.core, (x) => { x.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', w.watchId); });
    await sleep(c.parameters.delayMs);
    await stops();
    const before = (await audit(w.core, w.watchId)).revision;
    await inDo(w.core, (x) => x.alarm());
    expect((await audit(w.core, w.watchId)).revision, 'a stopped watch is never re-checked').toBe(before);
  } else {
    expect(await recheckNow(w)).toBe(1);
    await sleep(c.parameters.delayMs);
    await stops();
  }
  const a = await audit(w.core, w.watchId);
  expect(a.lifecycle).toBe('STOPPED');
  for (const r of a.receipts) expect(r.state, `rev ${r.revision} after stop`).not.toBe('CURRENT');
  expect(a.receipts[a.receipts.length - 1]!.state, 'the last receipt is revoked by the stop').toBe('REVOKED');
  expect(a.events.filter((e) => e.type === 'WATCH_STOPPED'), 'idempotent stop: one WATCH_STOPPED').toHaveLength(1);
  // no resurrection: a due marker on a stopped watch never produces a new revision
  const rev = a.revision;
  await inDo(w.core, async (x) => { x.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', w.watchId); await x.alarm(); });
  expect((await audit(w.core, w.watchId)).revision).toBe(rev);
  const st = await ok(w.core.api.getWatch('live', w.principal, w.watchId));
  expect(st.watch.lifecycle).toBe('STOPPED');
  expect(st.watch.nextCheckAt).toBeNull();
  return w;
}

async function restart(c: MatrixCase, _k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const R = c.parameters.revision;
  const kid0 = (await ok(w.core.api.keyset('live'))).keys.map((x) => x.kid);
  const cycles: Array<Record<string, unknown>> = [];
  for (let i = 0; i < c.parameters.attempts; i++) {
    const before = await audit(w.core, w.watchId);
    await evictDurableObject(w.core.stub);
    await sleep(c.parameters.delayMs);
    // durable state after the restart: same session, watch, pointer, receipt states, signing key and scheduled alarm
    const p = await ok(w.core.api.authenticate('live', w.token));
    expect(p?.sessionId).toBe(w.principal.sessionId);
    const after = await audit(w.core, w.watchId);
    expect(after.revision).toBe(before.revision);
    expect(after.currentReceiptId).toBe(before.currentReceiptId);
    expect(after.receipts.map((r) => r.state === 'CURRENT' ? 'CURRENT_OR_EXPIRED' : r.state === 'EXPIRED' ? 'CURRENT_OR_EXPIRED' : r.state))
      .toEqual(before.receipts.map((r) => r.state === 'CURRENT' ? 'CURRENT_OR_EXPIRED' : r.state === 'EXPIRED' ? 'CURRENT_OR_EXPIRED' : r.state));
    expect((await ok(w.core.api.keyset('live'))).keys.map((x) => x.kid)).toEqual(kid0);
    const memory = await inDo(w.core, async (x, state) => ({ alarm: await state.storage.getAlarm(), running: (x as unknown as { running: unknown }).running ?? null, obs: x.obs.size }));
    expect(memory.alarm, 'the scheduler alarm survives the restart').not.toBeNull();
    expect(memory.obs).toBe(0);
    // the restarted instance continues the revision sequence (never restarts at 1, never repeats one)
    expect(await recheckNow(w)).toBe(1);
    cycles.push({ revisionBefore: before.revision, revisionAfterRecheck: before.revision + 1 });
  }
  sub.cycles = cycles;
  const a = await audit(w.core, w.watchId);
  expect(a.revision).toBe(R + c.parameters.attempts);
  const cur = await inDo(w.core, (x) => x.store.signedReceipt(a.currentReceiptId!));
  expect(kid0).toContain(cur!.payload.kid);
  return w;
}

async function expired(c: MatrixCase, _k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const d = c.parameters.delayMs;
  const hash = await currentPolicyHash();
  // (1) receipt TTL: CURRENT strictly before expiresAt, EXPIRED at and after it (read time), consumer refuses after it
  const a0 = await audit(w.core, w.watchId);
  const cur = a0.receipts[a0.receipts.length - 1]!;
  expect(cur.decision, 'a favorable receipt is needed for this check to mean anything').toBe('ALLOW');
  const states = await inDo(w.core, (x) => ({
    before: x.store.receiptStatus(cur.id, cur.expiresAt - 1, hash)!.state,
    at: x.store.receiptStatus(cur.id, cur.expiresAt, hash)!.state,
    after: x.store.receiptStatus(cur.id, cur.expiresAt + d, hash)!.state,
  }));
  sub.receiptTtl = states;
  expect(states).toEqual({ before: 'CURRENT', at: 'EXPIRED', after: 'EXPIRED' });
  const signed = await inDo(w.core, (x) => x.store.signedReceipt(cur.id));
  const late = await verifyAgainst(w.core, signed!, w.intent, cur.expiresAt + d);
  sub.consumerAfterExpiry = late;
  expect(late.proceed).toBe(false);
  expect(late.refusals).toContain('EXPIRED');
  // (2) watch expiry: read-time EXPIRED at once; the sweep revokes the receipt exactly once however often it runs
  await inDo(w.core, (x) => { x.db.run('UPDATE watches SET expires_at = ? WHERE id = ?', Date.now() - 1 - d, w.watchId); });
  const readTime = await ok(w.core.api.getWatch('live', w.principal, w.watchId));
  expect(readTime.watch.lifecycle).toBe('EXPIRED');
  expect(readTime.watch.nextCheckAt).toBeNull();
  for (let i = 0; i < c.parameters.attempts; i++) await inDo(w.core, (x) => x.alarm());
  const a = await audit(w.core, w.watchId);
  expect(a.lifecycle).toBe('EXPIRED');
  expect(a.events.filter((e) => e.type === 'WATCH_EXPIRED')).toHaveLength(1);
  const last = a.receipts[a.receipts.length - 1]!;
  expect(last.state).toBe('REVOKED');
  expect(last.revokedReason).toBe('WATCH_EXPIRED');
  // (3) an expired watch is never re-checked and never yields a new favorable receipt
  await inDo(w.core, async (x) => { x.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', w.watchId); await x.alarm(); });
  expect((await audit(w.core, w.watchId)).revision).toBe(a.revision);
  const h = await ok(w.core.api.health('live'));
  sub.activeWatchesAfter = (h.watches as { active: number }).active;
  expect((h.watches as { active: number }).active).toBe(0);
  return w;
}

const DISCONNECTS = ['close', 'error', 'server-disconnect', 'reject-subscription', 'silence'] as const;

async function wsDisconnect(c: MatrixCase, k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const d = c.parameters.delayMs;
  const streamFacts = (a: Assessment) => a.evidence.facts.filter((f) => f.id === 'ev:market.price_stream').length;
  const lastAssessment = (x: CoreInternals) => JSON.parse(row<{ body: string }>(x, 'SELECT body FROM assessments WHERE watch_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', w.watchId)!.body) as Assessment;
  const fake = await inDo(w.core, async (x) => {
    const f = attachFakeStream(x);
    await x.alarm();
    return { n: f.sockets.length };
  });
  expect(fake.n, 'the stream connects for the active watch').toBe(1);
  const cycles: Array<Record<string, unknown>> = [];
  for (let i = 0; i < c.parameters.attempts; i++) {
    const kind = DISCONNECTS[(k + i) % DISCONNECTS.length]!;
    const fresh = i % 2 === 0;
    const r = await inDo(w.core, async (x) => {
      const sockets = fakeSockets(x);
      const s = sockets[sockets.length - 1]!;
      s.handshake();
      expect(x.stream!.status()).toBe('CONNECTED');
      const nowSec = Math.floor(Date.now() / 1000);
      s.price(MINT, (0.2415 + (i + 1) * 0.01).toFixed(4), nowSec - 1);
      expect(x.obs.get(MINT)).toBeDefined();
      // the outage
      if (kind === 'close') s.drop(1006);
      else if (kind === 'error') s.error();
      else if (kind === 'server-disconnect') s.emit({ type: 'disconnect', reason: 'synthetic' });
      else if (kind === 'reject-subscription') s.emit({ type: 'reject_subscription' });
      else { (x.stream as unknown as { lastMessageAt: number }).lastMessageAt = Date.now() - 46_000; await x.alarm(); }
      const st = x.stream!.status();
      const deg = row<{ degraded: number; degraded_reasons: string }>(x, 'SELECT degraded, degraded_reasons FROM watches WHERE id = ?', w.watchId)!;
      if (!fresh) { const o = x.obs.get(MINT)!; o.receivedAtMs = Date.now() - 60_000 - d - 1; } // older than the 60 s fusion window
      return { state: st, degraded: deg.degraded, reasons: deg.degraded_reasons };
    });
    expect(r.state, `${kind}: stream state after the outage`).toBe('DEGRADED');
    expect(r.degraded, `${kind}: watch marked degraded`).toBe(1);
    expect(JSON.parse(r.reasons)).toContain('STREAM_DEGRADED');
    await sleep(d);
    // re-checks continue while the stream is down; the observation is fused only while fresh
    expect(await recheckNow(w), `${kind}: re-check while degraded`).toBe(1);
    const fused = await inDo(w.core, (x) => streamFacts(lastAssessment(x)));
    expect(fused, fresh ? 'fresh observation is used' : 'stale observation is never used').toBe(fresh ? 1 : 0);
    const re = await inDo(w.core, async (x) => {
      skipReconnectBackoff(x);
      await x.alarm();
      const sockets = fakeSockets(x);
      sockets[sockets.length - 1]!.handshake();
      return { state: x.stream!.status(), sockets: sockets.length, degraded: row<{ degraded: number }>(x, 'SELECT degraded FROM watches WHERE id = ?', w.watchId)!.degraded };
    });
    expect(re.state, `${kind}: reconnected`).toBe('CONNECTED');
    expect(re.degraded).toBe(0);
    cycles.push({ kind, observationFresh: fresh, streamFactInRecheck: fused, sockets: re.sockets });
  }
  sub.cycles = cycles;
  const a = await audit(w.core, w.watchId);
  const types = a.events.map((e) => e.type);
  // every STREAM_DEGRADED is followed by a STREAM_RESTORED (honest, ordered stream events)
  let open = 0;
  for (const t of types) { if (t === 'STREAM_DEGRADED') open++; if (t === 'STREAM_RESTORED' && open > 0) open--; }
  expect(open).toBe(0);
  expect(types.filter((t) => t === 'STREAM_DEGRADED')).toHaveLength(c.parameters.attempts);
  const st = await ok(w.core.api.getWatch('live', w.principal, w.watchId));
  expect(st.watch.stream).toBe('CONNECTED');
  expect(st.watch.degraded).toBe(false);
  return w;
}

async function oldRevision(c: MatrixCase, _k: number, sub: Record<string, unknown>): Promise<World> {
  const w = await setup(c);
  const R = c.parameters.revision;
  const n = c.parameters.attempts;
  const hash = await currentPolicyHash();
  const writers: Array<Record<string, unknown>> = [];
  for (let i = 0; i < n; i++) {
    const stale = fmix32(c.seed + i) % R; // an expected revision some writer observed before revision R was committed
    const out = await inDo(w.core, async (x) => {
      const latest = row<{ body: string }>(x, 'SELECT a.body FROM assessments a JOIN subjects s ON s.subject_key = a.subject_key AND s.revision = a.revision WHERE a.subject_key = ?', w.subjectKey)!;
      const base = JSON.parse(latest.body) as Assessment;
      const counts = () => row<{ r: number; a: number; e: number }>(x, 'SELECT (SELECT COUNT(*) FROM receipts) AS r, (SELECT COUNT(*) FROM assessments) AS a, (SELECT COUNT(*) FROM events) AS e')!;
      const pointer = () => row<{ revision: number; current_receipt_id: string }>(x, 'SELECT revision, current_receipt_id FROM subjects WHERE subject_key = ?', w.subjectKey)!;
      const before = { ...counts(), ...pointer() };
      const key = await x.keys.signingKey(Date.now());
      const mk = async (revision: number): Promise<{ receipt: SignedReceipt; assessment: Assessment }> => {
        const now = Date.now();
        const payload = buildReceiptPayload({
          receiptId: randomId('rcpt_', 16), issuer: x.cfg.issuer, audience: x.cfg.audience, environment: 'live', intentHash: base.intentHash, policyHash: hash,
          evidenceDigest: base.evidence.digest, revision, decision: 'ALLOW', issuedAtMs: now, expiresAtMs: now + 20_000, kid: key.kid,
        });
        const receipt = await signReceipt(payload, key);
        return { receipt, assessment: { ...base, assessmentId: randomId('asm_', 16), receipt, decision: 'ALLOW', subject: { revision, watchId: w.watchId } } };
      };
      const staleW = await mk(stale + 1);
      await sleep(c.parameters.delayMs);
      const res = x.store.commit({ subjectKey: w.subjectKey, principal: w.principal.sessionId, intentHash: base.intentHash, expectedRevision: stale, receipt: staleW.receipt, assessment: staleW.assessment, watchId: w.watchId, nextCheckAt: Date.now() + RECHECK_MS }, Date.now());
      // a writer whose payload revision does not follow its expected revision is a programming error, refused outright
      const forged = await mk(R + 1);
      let forgedThrew = false;
      try { x.store.commit({ subjectKey: w.subjectKey, principal: w.principal.sessionId, intentHash: base.intentHash, expectedRevision: stale, receipt: forged.receipt, assessment: forged.assessment, watchId: w.watchId, nextCheckAt: null }, Date.now()); } catch { forgedThrew = true; }
      const after = { ...counts(), ...pointer() };
      const staleRow = row<{ n: number }>(x, 'SELECT COUNT(*) AS n FROM receipts WHERE id IN (?, ?)', staleW.receipt.payload.receiptId, forged.receipt.payload.receiptId)!.n;
      return { stale, res, forgedThrew, before, after, staleRow };
    });
    writers.push({ expectedRevision: out.stale, result: out.res, forgedRefused: out.forgedThrew });
    expect(out.res, 'a stale writer loses the CAS').toEqual({ ok: false, currentRevision: R });
    expect(out.forgedThrew).toBe(true);
    expect(out.after, 'no row, event or pointer change from rejected writers').toEqual(out.before);
    expect(out.staleRow).toBe(0);
  }
  sub.staleWriters = writers;
  // the old receipts themselves stay refused by the live status
  const a = await audit(w.core, w.watchId);
  expect(a.revision).toBe(R);
  for (const r of a.receipts.slice(0, -1)) expect(['SUPERSEDED', 'REVOKED']).toContain(r.state);
  return w;
}

const RUN: Record<(typeof VARIANTS)[number], (c: MatrixCase, k: number, sub: Record<string, unknown>) => Promise<World>> = {
  duplicate, out_of_order: outOfOrder, concurrent_recheck: concurrentRecheck, stop_vs_recheck: stopVsRecheck, restart, expired, ws_disconnect: wsDisconnect, old_revision: oldRevision,
};

describe('verification matrix: watch_race (workerd, real SentinelCore)', () => {
  it('has exactly 50 cases covering every watch_race variant', () => {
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
      const sub: Record<string, unknown> = {};
      try {
        const w = await RUN[c.variant as (typeof VARIANTS)[number]](c, k, sub);
        const a = await audit(w.core, w.watchId);
        assertSubject(a, `${c.id} ${c.variant}`);
        await assertVerifier(w, a, `${c.id} ${c.variant}`, sub);
        report.final = { lifecycle: a.lifecycle, revision: a.revision, receipts: a.receipts.length, currentState: a.receipts[a.receipts.length - 1]?.state ?? null, events: a.events.length };
        await stopAll(w);
        report.pass = true;
      } finally {
        report.subchecks = sub;
        reports.push(report);
      }
    });
  }

  afterAll(async () => {
    await postReport(FAMILY, WORKERD_ENVIRONMENT, reports, {
      invariant: 'no stale current pointer or favorable expired receipt',
      mapping: 'revision = subject revision reached by real re-checks before the race; attempts = duplicates/writers/stops/restarts/sweeps/disconnects/stale writers; delayMs = race spacing or latency; seed -> release order, fault kind, stale revisions',
      variants: VARIANTS,
    });
  });
});
