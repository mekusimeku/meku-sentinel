/**
 * FIXTURE tests (synthetic world, fake fetch, fixed clock, in-memory SQLite; no network, no live provider): decision-path
 * races that a Durable Object allows at await points, and the watch view of the subject's receipt.
 *  - CORRECTNESS-1: kill switch turned on while an assessment awaits Workers AI; the sweep revokes every current ALLOW.
 *  - CORRECTNESS-3: a decision built from older evidence never supersedes one built from newer evidence.
 *  - CORRECTNESS-6 / MISSED: watch state never shows a revoked or expired receipt as current; an interactive commit on a
 *    watched subject is announced on the watch.
 *  - HOSTED-3: a BLOCK followed by a REVIEW that only reflects unavailable evidence is worded as such.
 * Interleavings are driven by deferred promises inside the fake AI binding, not by timing.
 */
import { describe, expect, it } from 'vitest';
import { finalizeFact, intentHash, type AgentSentence, type Assessment, type NormalizedFact } from '@sentinel/contracts';
import { currentPolicyHash, modelSentencesStillBacked, runAssessment, subjectKeyFor } from '../../apps/worker/src/engine';
import { toWatchState, type WatchRow } from '../../apps/worker/src/store';
import { fakeEnv, type FakeEnv } from '../../packages/evidence/test/fixtures/world';
import { collapsedWorld, engineCtx, insertWatch, INTENT, MINT, POOL_A, POOL_B, shared, usdcWorld, USDC, verify, type Shared } from './worker-harness';

const opts = (requestId: string, over: Partial<Parameters<typeof runAssessment>[2]> = {}) =>
  ({ principal: 'p1', requestId, watchId: null, priority: 'interactive' as const, nextCheckAt: null, ...over });

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** A fetch that serves whichever fixture world is current (the "market" can change while an assessment is in flight). */
function switchable(first: FakeEnv): { fetch: FakeEnv['fetch']; use(e: FakeEnv): void } {
  let cur = first;
  return { fetch: (u, i) => cur.fetch(u, i), use: (e) => { cur = e; } };
}

async function subjectOf(principal = 'p1'): Promise<string> {
  return subjectKeyFor(principal, await intentHash(INTENT));
}

function watchState(sh: Shared, id: string, now: number) {
  const row = sh.db.first('SELECT * FROM watches WHERE id = ?', id) as unknown as WatchRow;
  return toWatchState(row, 'live', sh.store, sh.db, 'DISABLED', now);
}

describe('kill switch vs. an assessment in flight (CORRECTNESS-1)', () => {
  it('control: without the kill switch the fixture world is ALLOW and verifies as proceed', async () => {
    const sh = shared();
    const f = fakeEnv(usdcWorld());
    const a = await runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('r0'));
    expect(a.decision).toBe('ALLOW');
    expect((await verify(sh, a.receipt, sh.clock.now() + 1_000)).proceed).toBe(true);
  });

  it('turned on while the planner awaits Workers AI => the signed decision is REVIEW (KILL_SWITCH_ACTIVE), never ALLOW', async () => {
    let aiCalls = 0;
    const sh: Shared = shared({
      AI: {
        async run() {
          aiCalls++;
          sh.killSwitch(true); // POST /api/v1/admin/kill-switch handled by the Durable Object during this await
          throw new Error('model unavailable');
        },
      },
    });
    const f = fakeEnv(usdcWorld());
    const a = await runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('r1'));
    expect(aiCalls).toBeGreaterThan(0);
    expect(a.decision).toBe('REVIEW');
    expect(a.receipt.payload.decision).toBe('REVIEW');
    expect(a.reasons.map((r) => r.code)).toContain('KILL_SWITCH_ACTIVE');
    expect(a.agent.explanation.every((s) => s.origin === 'SERVER')).toBe(true);
    expect(a.agent.note).toMatch(/a global condition \(kill switch or provider access\) changed before signing/);
    const v = await verify(sh, a.receipt, sh.clock.now() + 1_000);
    expect(v.proceed).toBe(false);
    expect(v.refusals).toContain('NOT_ALLOW');
  });

  it('the commit itself refuses an ALLOW while the switch is on, even if the caller read stale conditions', async () => {
    const sh = shared();
    const f = fakeEnv(usdcWorld());
    const ctx = { ...engineCtx(sh, f.fetch, f.budget), conditions: () => [] }; // a caller that never sees the switch
    sh.killSwitch(true);
    await expect(runAssessment(ctx, INTENT, opts('r2'))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(sh.db.first("SELECT COUNT(*) AS n FROM receipts WHERE decision = 'ALLOW'")).toEqual({ n: 0 });
    // a non-ALLOW decision is still recorded while the switch is on
    const g = fakeEnv(collapsedWorld());
    expect((await runAssessment({ ...engineCtx(sh, g.fetch, g.budget), conditions: () => [] }, INTENT, opts('r3'))).decision).toBe('BLOCK');
  });

  it('the sweep revokes EVERY current live ALLOW (interactive receipts included) and announces watch receipts', async () => {
    const sh = shared();
    const f = fakeEnv(usdcWorld());
    // an interactive ALLOW (no watch) for session p1, and a watched ALLOW for session p2
    const interactive = await runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('r4'));
    const sk2 = await subjectOf('p2');
    insertWatch(sh, 'wch_KillSwitchSweep01', 'p2', sk2, await intentHash(INTENT));
    const watched = await runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('r5', { principal: 'p2', watchId: 'wch_KillSwitchSweep01', nextCheckAt: sh.clock.now() + 30_000 }));
    expect([interactive.decision, watched.decision]).toEqual(['ALLOW', 'ALLOW']);
    const now = sh.clock.now() + 1_000;
    const revoked = sh.db.tx(() => { sh.killSwitch(true); return sh.store.killSwitchSweepInTx(now); });
    expect(revoked).toBe(2);
    const ph = await currentPolicyHash();
    for (const a of [interactive, watched]) {
      expect(sh.store.receiptStatus(a.receipt.payload.receiptId, now, ph)).toMatchObject({ state: 'REVOKED', revokedReason: 'KILL_SWITCH' });
      const v = await verify(sh, a.receipt, now + 1_000);
      expect(v.proceed).toBe(false);
      expect(v.refusals).toContain('STATUS_NOT_CURRENT');
    }
    expect(sh.store.events('wch_KillSwitchSweep01', 0, 100).filter((e) => e.type === 'RECEIPT_REVOKED').map((e) => e.data)).toEqual([{ receiptId: watched.receipt.payload.receiptId, reason: 'KILL_SWITCH' }]);
    // the watch stays ACTIVE but no longer shows a current decision (CORRECTNESS-6)
    expect(watchState(sh, 'wch_KillSwitchSweep01', now)).toMatchObject({ lifecycle: 'ACTIVE', currentDecision: null, currentReceiptState: 'REVOKED', currentReceiptId: watched.receipt.payload.receiptId });
    // idempotent: nothing left to revoke
    expect(sh.db.tx(() => sh.store.killSwitchSweepInTx(now + 1))).toBe(0);
  });
});

describe('commit ordering follows evidence time, not commit time (CORRECTNESS-3)', () => {
  /**
   * A (interactive) collects a favourable world at T0 and awaits the model; B (same subject, e.g. a watch re-check)
   * collects at T0+5 s, sees collapsed reserves and commits BLOCK; then A resumes.
   */
  async function race(worldForRecollection: 'collapsed' | 'recovered') {
    const gate = deferred();
    const aiCalled = deferred();
    const sh: Shared = shared({ AI: { async run() { aiCalled.resolve(); await gate.promise; throw new Error('model unavailable'); } } });
    const good = fakeEnv(usdcWorld());
    const bad = fakeEnv(collapsedWorld());
    const marketForA = switchable(good);
    const pA = runAssessment(engineCtx(sh, marketForA.fetch, good.budget), INTENT, opts('rA'));
    await aiCalled.promise;
    sh.clock.advance(5_000);
    const b = await runAssessment(engineCtx(sh, bad.fetch, bad.budget), INTENT, opts('rB', { priority: 'background' }));
    expect(b.decision).toBe('BLOCK');
    expect(b.subject.revision).toBe(1);
    // the market A will see if it collects again
    marketForA.use(worldForRecollection === 'collapsed' ? fakeEnv(collapsedWorld()) : fakeEnv(usdcWorld()));
    sh.clock.advance(1_000);
    gate.resolve();
    const a = await pA;
    return { sh, a, b };
  }

  it('an in-flight ALLOW built from older evidence never supersedes a newer BLOCK: it collects again and signs BLOCK', async () => {
    const { sh, a, b } = await race('collapsed');
    expect(a.decision).toBe('BLOCK');
    expect(a.subject.revision).toBe(2);
    expect(a.agent.note).toMatch(/collected again before signing/);
    const t = sh.clock.now();
    const ph = await currentPolicyHash();
    expect(sh.store.receiptStatus(a.receipt.payload.receiptId, t, ph)?.state).toBe('CURRENT');
    expect(sh.store.receiptStatus(b.receipt.payload.receiptId, t, ph)?.state).toBe('SUPERSEDED');
    // the current decision rests on evidence at least as new as the BLOCK it replaced
    const ts = (x: Assessment) => Date.parse(x.evidence.facts.find((f) => f.id === 'ev:market.pool_reserve_usd')!.fetchedAt);
    expect(ts(a)).toBeGreaterThanOrEqual(ts(b));
    // both collections are on the provider-call record (nothing hidden)
    expect(a.providerCalls.filter((c) => c.route.startsWith('GET /onchain/networks/solana/tokens/{mint}') && !c.route.includes('info')).length).toBe(2);
    expect((await verify(sh, a.receipt, t + 1_000)).proceed).toBe(false);
  });

  it('when the newer collection is favourable again, the ALLOW rests on evidence newer than the BLOCK it supersedes', async () => {
    const { sh, a, b } = await race('recovered');
    expect(a.decision).toBe('ALLOW');
    const ts = (x: Assessment) => Date.parse(x.evidence.facts.find((f) => f.id === 'ev:market.pool_reserve_usd')!.fetchedAt);
    expect(ts(a)).toBeGreaterThan(ts(b));
    expect(sh.store.subjectHead(await subjectOf()).evidenceAt).toBeGreaterThan(Date.parse(b.createdAt) - b.timings.totalMs);
  });

  it('Store.commit refuses a candidate whose evidence is older than the current decision (nothing is written)', async () => {
    const sh = shared();
    const f = fakeEnv(usdcWorld());
    const first = await runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('rC'));
    const sk = await subjectOf();
    const head = sh.store.subjectHead(sk);
    expect(head).toEqual({ revision: 1, evidenceAt: Date.parse(first.createdAt) - first.timings.totalMs });
    const stale = { ...first.receipt, payload: { ...first.receipt.payload, receiptId: 'rcpt_StaleEvidence00001', revision: 2 } };
    const r = sh.store.commit({
      subjectKey: sk, principal: 'p1', intentHash: first.intentHash, expectedRevision: 1, receipt: stale,
      assessment: { ...first, assessmentId: 'asm_StaleEvidence000001' }, watchId: null, nextCheckAt: null, evidenceAt: head.evidenceAt! - 1,
    }, sh.clock.now());
    expect(r).toEqual({ ok: false, reason: 'STALE_EVIDENCE', currentRevision: 1 });
    expect(sh.store.subjectHead(sk).revision).toBe(1);
    expect(sh.store.receiptStatus('rcpt_StaleEvidence00001', sh.clock.now(), await currentPolicyHash())).toBeNull();
    // A lost revision CAS keeps its original result shape (no reason field) ...
    const lost = sh.store.commit({
      subjectKey: sk, principal: 'p1', intentHash: first.intentHash, expectedRevision: 0, receipt: { ...stale, payload: { ...stale.payload, revision: 1 } },
      assessment: { ...first, assessmentId: 'asm_LostCasWriter0000001' }, watchId: null, nextCheckAt: null, evidenceAt: head.evidenceAt! + 10,
    }, sh.clock.now());
    expect(lost).toEqual({ ok: false, currentRevision: 1 });
    // ... and a caller that sends no evidence time gets no ordering check and leaves the recorded one unchanged.
    const legacy = sh.store.commit({
      subjectKey: sk, principal: 'p1', intentHash: first.intentHash, expectedRevision: 1, receipt: stale,
      assessment: { ...first, assessmentId: 'asm_NoEvidenceTime00001' }, watchId: null, nextCheckAt: null,
    }, sh.clock.now());
    expect(legacy.ok).toBe(true);
    expect(sh.store.subjectHead(sk)).toEqual({ revision: 2, evidenceAt: head.evidenceAt });
  });
});

describe('model sentences after an evidence re-collection (decision follow-up)', () => {
  const RESERVE_SENTENCE = 'The selected pool reports its reserve in dollars from the provider snapshot.';
  const DECIMALS_SENTENCE = 'The mint decimals were read from the chain account of the token.';
  const PLAN = JSON.stringify({ questions: [], tool_calls: [], uncertainties: [], claim_evidence_ids: [] });
  const EXPLAIN = JSON.stringify({ sentences: [
    { text: RESERVE_SENTENCE, evidence_ids: ['ev:market.pool_reserve_usd'] },
    { text: DECIMALS_SENTENCE, evidence_ids: ['ev:chain.mint_decimals'] },
  ] });

  /**
   * A (interactive, with a scripted Workers AI binding) collects `first` and is held while the model explains; B (a watch
   * re-check of the same intent) collects `second` 5 s later and commits; A then collects again (from `second`) before signing.
   */
  async function raceWithModel(second: ReturnType<typeof usdcWorld>) {
    const explainCalled = deferred();
    const release = deferred();
    const sh: Shared = shared({
      AI: {
        async run(_model: string, input: { messages: Array<{ content: string }> }) {
          if (!input.messages[0]!.content.startsWith('You write the explanation')) return { response: PLAN };
          explainCalled.resolve();
          await release.promise;
          return { response: EXPLAIN };
        },
      },
    });
    const market = switchable(fakeEnv(usdcWorld()));
    const pA = runAssessment(engineCtx(sh, market.fetch, fakeEnv(usdcWorld()).budget), INTENT, opts('mA'));
    await explainCalled.promise;
    sh.clock.advance(5_000);
    const later = fakeEnv(second);
    const b = await runAssessment(engineCtx(sh, later.fetch, later.budget), INTENT, opts('mB', { priority: 'background' }));
    market.use(fakeEnv(second));
    sh.clock.advance(1_000);
    release.resolve();
    const a = await pA;
    return { a, b, model: a.agent.explanation.filter((x) => x.origin === 'MODEL').map((x) => x.text) };
  }

  it('control: when no cited fact changed, the model sentences are kept after collecting again', async () => {
    const { a, b, model } = await raceWithModel(usdcWorld());
    expect(b.decision).toBe('ALLOW');
    expect(a.decision).toBe('ALLOW');
    expect(a.agent.note).toMatch(/collected again before signing\./);
    expect(model).toEqual([RESERVE_SENTENCE, DECIMALS_SENTENCE]);
  });

  it('same decision, but a cited fact changed value: that sentence is discarded, sentences on unchanged facts stay', async () => {
    const moved = usdcWorld({}, [
      { address: POOL_A, base: MINT, quote: USDC, reserve: '450000', h1: { buys: 12, sells: 9 } },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: { buys: 10, sells: 7 } },
    ]);
    const { a, model } = await raceWithModel(moved);
    expect(a.decision).toBe('ALLOW'); // unchanged decision: the old gate alone would have kept both sentences
    expect(model).toEqual([DECIMALS_SENTENCE]);
    expect(a.agent.note).toMatch(/collected again before signing; 1 model sentence\(s\) discarded \(a cited fact changed in status or value\)\./);
    // the surviving sentence cites a fact whose value is the same in the signed evidence
    const reserve = a.evidence.facts.find((f) => f.id === 'ev:market.pool_reserve_usd')!;
    expect(JSON.stringify(reserve.value)).toContain('450000');
  });

  it('a changed decision discards every model sentence', async () => {
    const { a, model } = await raceWithModel(collapsedWorld());
    expect(a.decision).toBe('BLOCK');
    expect(model).toEqual([]);
    expect(a.agent.note).toMatch(/model sentences discarded \(decision changed\)/);
  });

  it('modelSentencesStillBacked: same status and value hash keeps a sentence; a status or value change, a missing fact or no citation drops it', async () => {
    const fact = (id: string, value: string, status: NormalizedFact['status'], fetchedAt: string) => finalizeFact({
      id, source: 'CG_REST', route: 'GET /x', chain: 'solana', mint: MINT, pool: null, metric: 'm', value: { type: 'decimal', value }, unit: 'USD',
      fetchedAt, observedAt: null, slot: null, provenanceUrl: null, status, limitations: [],
    });
    const old = [await fact('ev:a', '1', 'OK', '2026-12-03T00:00:00Z'), await fact('ev:b', '2', 'OK', '2026-12-03T00:00:00Z'), await fact('ev:c', '3', 'OK', '2026-12-03T00:00:00Z'), await fact('ev:d', '4', 'OK', '2026-12-03T00:00:00Z')];
    const now = [await fact('ev:a', '1', 'OK', '2026-12-03T00:00:09Z'), await fact('ev:b', '2', 'ERROR', '2026-12-03T00:00:09Z'), await fact('ev:c', '3.5', 'OK', '2026-12-03T00:00:09Z')];
    const s = (text: string, evidenceIds: string[], origin: AgentSentence['origin'] = 'MODEL'): AgentSentence => ({ text, evidenceIds, origin });
    const kept = await modelSentencesStillBacked([
      s('same', ['ev:a']), s('status', ['ev:a', 'ev:b']), s('value', ['ev:c']), s('gone', ['ev:d']), s('none', []), s('server', ['ev:a'], 'SERVER'),
    ], old, now);
    expect(kept.map((x) => x.text)).toEqual(['same']);
  });
});

describe('watch view of the subject receipt (CORRECTNESS-6, MISSED, HOSTED-3)', () => {
  it('an interactive commit on a watched subject is announced on the watch, which then reports the new receipt', async () => {
    const sh = shared();
    const sk = await subjectOf();
    insertWatch(sh, 'wch_InteractiveOnWatch1', 'p1', sk, await intentHash(INTENT));
    const good = fakeEnv(usdcWorld());
    const w = await runAssessment(engineCtx(sh, good.fetch, good.budget), INTENT, opts('w1', { watchId: 'wch_InteractiveOnWatch1', priority: 'background', nextCheckAt: sh.clock.now() + 30_000 }));
    expect(w.decision).toBe('ALLOW');
    sh.clock.advance(2_000);
    const bad = fakeEnv(collapsedWorld());
    const i = await runAssessment(engineCtx(sh, bad.fetch, bad.budget), INTENT, opts('i1'));
    expect(i.decision).toBe('BLOCK');
    const evs = sh.store.events('wch_InteractiveOnWatch1', 0, 100);
    const after = evs.slice(evs.findIndex((e) => e.data.assessmentId === i.assessmentId));
    expect(after.map((e) => e.type)).toEqual(['ASSESSMENT_ISSUED', 'DECISION_CHANGED', 'RECEIPT_REVOKED']);
    expect(after[0]!.data).toMatchObject({ receiptId: i.receipt.payload.receiptId, decision: 'BLOCK', origin: 'INTERACTIVE' });
    expect(after[1]!.data).toMatchObject({ from: 'ALLOW', to: 'BLOCK', direction: 'STRICTER', basis: 'EVIDENCE_CHANGED', origin: 'INTERACTIVE' });
    expect(after[2]!.data).toEqual({ receiptId: w.receipt.payload.receiptId, by: i.receipt.payload.receiptId, reason: 'ADVERSE_RECHECK' });
    // the watch's own check counter is untouched by an interactive assessment
    expect((sh.db.first('SELECT checks FROM watches WHERE id = ?', 'wch_InteractiveOnWatch1') as { checks: number }).checks).toBe(1);
    // the watch never points at the revoked receipt as current: it reports the interactive (current) one
    expect(watchState(sh, 'wch_InteractiveOnWatch1', sh.clock.now())).toMatchObject({ currentReceiptId: i.receipt.payload.receiptId, currentDecision: 'BLOCK', currentReceiptState: 'CURRENT', revision: 2 });
  });

  it('an expired receipt on an ACTIVE watch is not shown as the current decision', async () => {
    const sh = shared();
    const sk = await subjectOf();
    insertWatch(sh, 'wch_ExpiredReceipt0001', 'p1', sk, await intentHash(INTENT));
    const f = fakeEnv(usdcWorld());
    const a = await runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('e1', { watchId: 'wch_ExpiredReceipt0001', nextCheckAt: sh.clock.now() + 30_000 }));
    const exp = Date.parse(a.receipt.payload.expiresAt);
    expect(watchState(sh, 'wch_ExpiredReceipt0001', exp - 1)).toMatchObject({ lifecycle: 'ACTIVE', currentDecision: 'ALLOW', currentReceiptState: 'CURRENT' });
    expect(watchState(sh, 'wch_ExpiredReceipt0001', exp)).toMatchObject({ lifecycle: 'ACTIVE', currentDecision: null, currentReceiptState: 'EXPIRED', currentReceiptId: a.receipt.payload.receiptId });
  });

  it('a verified BLOCK followed by a REVIEW only because evidence became unavailable is not announced as a clearance', async () => {
    const sh = shared();
    const sk = await subjectOf();
    insertWatch(sh, 'wch_BlockThenNoEvidence', 'p1', sk, await intentHash(INTENT));
    const bad = fakeEnv(collapsedWorld());
    const first = await runAssessment(engineCtx(sh, bad.fetch, bad.budget), INTENT, opts('h1', { watchId: 'wch_BlockThenNoEvidence', priority: 'background', nextCheckAt: sh.clock.now() + 30_000 }));
    expect(first.decision).toBe('BLOCK');
    sh.clock.advance(30_000);
    // every provider refuses at the next check (public RPCs 429/403, CoinGecko unavailable)
    const none = fakeEnv(collapsedWorld(), [], { denyAfter: 0 });
    const second = await runAssessment(engineCtx(sh, none.fetch, none.budget), INTENT, opts('h2', { watchId: 'wch_BlockThenNoEvidence', priority: 'background', nextCheckAt: sh.clock.now() + 30_000 }));
    expect(second.decision).toBe('REVIEW'); // still a refusal: never ALLOW
    expect(second.coverage.valid).toBeLessThan(second.coverage.required);
    const changed = sh.store.events('wch_BlockThenNoEvidence', 0, 100).filter((e) => e.type === 'DECISION_CHANGED');
    expect(changed).toHaveLength(1);
    expect(changed[0]!.data).toMatchObject({ from: 'BLOCK', to: 'REVIEW', direction: 'LESS_STRICT', basis: 'EVIDENCE_UNAVAILABLE', origin: 'THIS_WATCH' });
    expect(String(changed[0]!.data.note)).toMatch(/not re-verified\. This is not a clearance: REVIEW still bars autonomous action/);
  });
});
