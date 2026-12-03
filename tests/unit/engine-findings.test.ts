/**
 * FIXTURE tests (synthetic world, fake fetch, fixed clock, in-memory SQLite; no network, no live provider): the worker engine
 * (apps/worker/src/engine.ts runAssessment) applies the downgrade-only findings of the model's optional read tools, on the first
 * evaluation and after an evidence re-collection, and a tool finding never upgrades a decision (release review TESTS-1).
 * The Workers AI binding is scripted: its PLAN asks for `pool_price_crosscheck` on a third pool whose price is set per test.
 */
import { describe, expect, it } from 'vitest';
import { runAssessment } from '../../apps/worker/src/engine';
import { fakeEnv } from '../../packages/evidence/test/fixtures/world';
import { engineCtx, INTENT, MINT, POOL_A, POOL_B, POOL_C, shared, usdcWorld, USDC, type Shared } from './worker-harness';

const opts = (requestId: string, over: Partial<Parameters<typeof runAssessment>[2]> = {}) =>
  ({ principal: 'p1', requestId, watchId: null, priority: 'interactive' as const, nextCheckAt: null, ...over });
const EXPLAIN = JSON.stringify({ sentences: [] });

/** Three liquid pools; the third (only reachable through the optional tool) trades at `poolC` (A and B at 1.2345 / 1.2346). */
const world = (poolC: string, over: Parameters<typeof usdcWorld>[0] = {}) => usdcWorld({ prices: { [POOL_A]: '1.2345', [POOL_B]: '1.2346', [POOL_C]: poolC }, ...over }, [
  { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: { buys: 12, sells: 9 } },
  { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: { buys: 10, sells: 7 } },
  { address: POOL_C, base: MINT, quote: USDC, reserve: '150000', h1: { buys: 8, sells: 6 } },
]);

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** A harness whose Workers AI plans `pool_price_crosscheck` on POOL_C (or no tool call); `explain` may hold the explanation step. */
function withPlan(crosscheck: boolean, explain: () => Promise<void> = async () => undefined): Shared {
  const plan = JSON.stringify({ questions: [], tool_calls: crosscheck ? [{ tool: 'pool_price_crosscheck', args: { pool: POOL_C } }] : [], uncertainties: [], claim_evidence_ids: [] });
  return shared({
    AI: {
      async run(_model: string, input: { messages: Array<{ content: string }> }) {
        if (!input.messages[0]!.content.startsWith('You write the explanation')) return { response: plan };
        await explain();
        return { response: EXPLAIN };
      },
    },
  } as never);
}
const crosscheckRan = (a: Awaited<ReturnType<typeof runAssessment>>) =>
  a.agent.toolCalls.some((t) => t.tool === 'pool_price_crosscheck' && t.accepted && t.outcome === 'OK');

describe('the worker engine applies the downgrade-only findings of the optional read tools (release review TESTS-1)', () => {
  it('control: without a tool call the three-pool world is ALLOW', async () => {
    const f = fakeEnv(world('1.6'));
    const a = await runAssessment(engineCtx(withPlan(false), f.fetch, f.budget), INTENT, opts('f0'));
    expect(a.decision).toBe('ALLOW');
    expect(a.agent.toolCalls).toEqual([]);
  });

  it('a CHALLENGE_DISCREPANCY from pool_price_crosscheck (third pool about 30 % away) turns ALLOW into a signed REVIEW', async () => {
    const sh = withPlan(true);
    const f = fakeEnv(world('1.6'));
    const a = await runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('f1'));
    expect(crosscheckRan(a)).toBe(true);
    expect(a.decision).toBe('REVIEW');
    expect(a.receipt.payload.decision).toBe('REVIEW');
    expect(a.reasons.map((r) => r.code)).toContain('CHALLENGE_DISCREPANCY');
    // the stored current decision of the subject is the REVIEW, not the provisional ALLOW
    expect(sh.store.receiptStatus(a.receipt.payload.receiptId, sh.clock.now(), a.receipt.payload.policyHash)?.state).toBe('CURRENT');
  });

  it('a tool finding that agrees never upgrades: a REVIEW (stale primary price) stays REVIEW when the third pool agrees', async () => {
    const f = fakeEnv(world('1.2347', { tradeAgeSec: { [POOL_A]: 75, [POOL_B]: 22, [POOL_C]: 24 } }));
    const a = await runAssessment(engineCtx(withPlan(true), f.fetch, f.budget), INTENT, opts('f2'));
    expect(crosscheckRan(a)).toBe(true);
    expect(a.decision).toBe('REVIEW');
    expect(a.reasons.map((r) => r.code)).toContain('PRICE_STALE');
    expect(a.reasons.map((r) => r.code)).not.toContain('CHALLENGE_DISCREPANCY');
    // and an agreeing third pool on a healthy world leaves ALLOW as it is
    const g = fakeEnv(world('1.2347'));
    const b = await runAssessment(engineCtx(withPlan(true), g.fetch, g.budget), INTENT, opts('f3'));
    expect(crosscheckRan(b)).toBe(true);
    expect(b.decision).toBe('ALLOW');
  });

  it('after an evidence re-collection (a newer decision committed meanwhile) the tool findings still apply: REVIEW, not ALLOW', async () => {
    const explainCalled = deferred();
    const release = deferred();
    const sh = withPlan(true, async () => { explainCalled.resolve(); await release.promise; });
    const f = fakeEnv(world('1.6'));
    const pA = runAssessment(engineCtx(sh, f.fetch, f.budget), INTENT, opts('fA'));
    await explainCalled.promise; // A planned (finding recorded) and awaits the model's explanation
    sh.clock.advance(5_000);
    // B: a watch re-check of the same intent (background: no model, no tools) collects newer evidence and commits ALLOW
    const g = fakeEnv(world('1.6'));
    const b = await runAssessment(engineCtx(sh, g.fetch, g.budget), INTENT, opts('fB', { priority: 'background' }));
    expect(b.decision).toBe('ALLOW');
    sh.clock.advance(1_000);
    release.resolve();
    const a = await pA;
    expect(a.agent.note).toMatch(/collected again before signing/);
    expect(crosscheckRan(a)).toBe(true);
    expect(a.decision).toBe('REVIEW');
    expect(a.receipt.payload.decision).toBe('REVIEW');
    expect(a.reasons.map((r) => r.code)).toContain('CHALLENGE_DISCREPANCY');
    expect(a.subject.revision).toBe(b.subject.revision + 1);
  });
});
