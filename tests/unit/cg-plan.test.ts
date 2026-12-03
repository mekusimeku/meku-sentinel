/**
 * FIXTURE tests (synthetic world, fake fetch, fixed clock, in-memory SQLite; no network, no live provider): CoinGecko plan
 * support in the Worker (2026-12-03). The REAL engine, SqlBudget and CoinGeckoPlan run against the CoinGecko authentication
 * simulator (packages/evidence/test/fixtures/cg-auth.ts). Keys are placeholders ("not-real").
 */
import { describe, expect, it } from 'vitest';
import { runAssessment } from '../../apps/worker/src/engine';
import { SqlBudget, BACKGROUND_SHARE, BUCKET_SHARE, NETWORK_SHARE } from '../../apps/worker/src/budget';
import { CG_AUTH_META, CG_PLAN_META, CoinGeckoPlan, DEMO_REST_CAPS, effectiveRestCaps } from '../../apps/worker/src/cgplan';
import { settings } from '../../apps/worker/src/env';
import { MINUTE } from '../../apps/worker/src/counters';
import { fakeEnv } from '../../packages/evidence/test/fixtures/world';
import { cgSim, CG_DEMO, CG_PRO } from '../../packages/evidence/test/fixtures/cg-auth';
import { engineCtx, INTENT, memoryDb, NOW_MS, shared, usdcWorld, type Shared } from './worker-harness';

const KEY = 'cg-worker-key-not-real-0002';
const opts = (requestId: string) => ({ principal: 'p1', requestId, watchId: null, priority: 'interactive' as const, nextCheckAt: null });

/** SqlBudget wired like SentinelCore.init(): caps read at every reservation from the effective plan. */
function liveBudget(sh: Shared, plan: CoinGeckoPlan, clock: { t: number } = { t: NOW_MS }): SqlBudget {
  const cfg = settings(sh.env, 'live');
  return new SqlBudget(sh.db, () => {
    const rest = effectiveRestCaps(cfg.restRpmCap, cfg.restDailyCap, plan.current().plan);
    return { restMinute: rest.restMinute, restDaily: rest.restDaily, rpcMinute: cfg.rpcRpmCap, aiDaily: cfg.aiDailyCap, wsDailyMessages: 20_000 };
  }, () => clock.t, () => null);
}

const circuit = (sh: Shared) => sh.db.first<{ open_until: number; reason: string | null }>("SELECT open_until, reason FROM circuits WHERE provider = 'COINGECKO_REST'");

describe('CoinGeckoPlan (effective plan and source)', () => {
  it('auto: default pro, then the stored detection; a fixed plan is config and never changes', () => {
    const db = memoryDb();
    const auto = new CoinGeckoPlan(db, 'auto', () => NOW_MS);
    expect(auto.current()).toEqual({ plan: 'pro', source: 'default' });
    auto.detected('demo');
    expect(auto.current()).toEqual({ plan: 'demo', source: 'detected' });
    expect(db.getMeta(CG_PLAN_META)).toBe('demo');
    const fixed = new CoinGeckoPlan(db, 'pro', () => NOW_MS);
    expect(fixed.current()).toEqual({ plan: 'pro', source: 'config' });
    fixed.detected('demo');
    expect(fixed.current()).toEqual({ plan: 'pro', source: 'config' });
    expect(new CoinGeckoPlan(db, 'demo', () => NOW_MS).current()).toEqual({ plan: 'demo', source: 'config' });
    // a fixed plan stores nothing either, so switching COINGECKO_API_PLAN back to auto starts from a real detection only
    const db2 = memoryDb();
    new CoinGeckoPlan(db2, 'pro', () => NOW_MS).detected('demo');
    new CoinGeckoPlan(db2, 'demo', () => NOW_MS).detected('pro');
    expect(db2.getMeta(CG_PLAN_META)).toBeNull();
    expect(new CoinGeckoPlan(db2, 'auto', () => NOW_MS).current()).toEqual({ plan: 'pro', source: 'default' });
  });

  it('keyConfirmed (WebSocket gate): a REST success in this instance and no refusal since, for every plan setting', () => {
    for (const setting of ['auto', 'pro', 'demo'] as const) {
      const db = memoryDb();
      const clock = { t: NOW_MS };
      const plan = new CoinGeckoPlan(db, setting, () => clock.t);
      expect(plan.keyConfirmed(null), `${setting}: no success yet`).toBe(false);
      expect(plan.keyConfirmed(NOW_MS - 1), `${setting}: success before this instance started`).toBe(false);
      expect(plan.keyConfirmed(NOW_MS + 5), `${setting}: success in this instance`).toBe(true);
      // a refusal newer than (or as new as) the last success closes the gate, whatever COINGECKO_API_PLAN says
      clock.t = NOW_MS + 10;
      plan.authFailed({ reason: setting === 'auto' ? 'KEY_REJECTED' : 'WRONG_KEY_TYPE', errorCode: setting === 'demo' ? 10010 : 10011, plan: setting === 'demo' ? 'demo' : 'pro' });
      expect(plan.keyConfirmed(NOW_MS + 5), `${setting}: refused after the success`).toBe(false);
      expect(plan.keyConfirmed(NOW_MS + 10), `${setting}: refusal and success in the same ms`).toBe(false);
      expect(plan.keyConfirmed(NOW_MS + 11), `${setting}: accepted again after the refusal`).toBe(true);
    }
  });

  it('COINGECKO_API_PLAN: auto (default) | pro | demo; anything else is auto', () => {
    const plan = (v: string | undefined) => settings({ COINGECKO_API_PLAN: v } as never, 'live').coingeckoPlan;
    expect(plan(undefined)).toBe('auto');
    expect(plan('pro')).toBe('pro');
    expect(plan('demo')).toBe('demo');
    for (const v of ['Demo', 'PRO', 'analyst', 'paid', ' demo', '', 'auto']) expect(plan(v), v).toBe('auto');
  });

  it('keyConfirmed: only after a CoinGecko REST success in this instance (a pinned plan too, round-3 review)', () => {
    const db = memoryDb();
    const clock = { t: NOW_MS };
    const auto = new CoinGeckoPlan(db, 'auto', () => clock.t);
    expect(auto.keyConfirmed(null)).toBe(false);
    expect(auto.keyConfirmed(NOW_MS - 1)).toBe(false); // a success before this instance started (e.g. with the previous key)
    expect(auto.keyConfirmed(NOW_MS)).toBe(true);
    // a stored detection is not a confirmation either (it may predate a key change)
    auto.detected('pro');
    expect(auto.keyConfirmed(NOW_MS - 1)).toBe(false);
    clock.t += 60_000;
    const restarted = new CoinGeckoPlan(db, 'auto', () => clock.t);
    expect(restarted.keyConfirmed(NOW_MS)).toBe(false);
    expect(restarted.keyConfirmed(clock.t + 5)).toBe(true);
    // a pinned plan is not a confirmation either: COINGECKO_API_PLAN=pro may sit next to a Demo key
    expect(new CoinGeckoPlan(db, 'pro', () => clock.t).keyConfirmed(null)).toBe(false);
    expect(new CoinGeckoPlan(db, 'pro', () => clock.t).keyConfirmed(clock.t - 1)).toBe(false);
    expect(new CoinGeckoPlan(db, 'pro', () => clock.t).keyConfirmed(clock.t)).toBe(true);
    expect(new CoinGeckoPlan(db, 'demo', () => clock.t).keyConfirmed(null)).toBe(false); // Demo: the plan itself keeps the stream off anyway
  });

  it('a key refusal is stored as a coarse reason and the numeric code only', () => {
    const db = memoryDb();
    const p = new CoinGeckoPlan(db, 'auto', () => NOW_MS);
    p.authFailed({ reason: 'WRONG_KEY_TYPE', errorCode: 10011, plan: 'pro' });
    expect(JSON.parse(db.getMeta(CG_AUTH_META)!)).toEqual({ at: NOW_MS, reason: 'WRONG_KEY_TYPE', code: 10011 });
    expect(p.lastAuthFailure()).toEqual({ at: NOW_MS, reason: 'WRONG_KEY_TYPE', code: 10011 });
  });
});

describe('detection is persisted and used by the next assessment', () => {
  it('Demo key: the first assessment meets one 10011 and switches; the next goes straight to the Demo root', async () => {
    const sh = shared({ COINGECKO_API_KEY: KEY });
    const f = fakeEnv(usdcWorld());
    const sim = cgSim(f, 'demo');
    const ctx = engineCtx(sh, sim.fetch, f.budget);
    const a1 = await runAssessment(ctx, INTENT, opts('r1'));
    expect(a1.decision).toBe('ALLOW');
    expect(sh.db.getMeta(CG_PLAN_META)).toBe('demo');
    expect(sim.seen.filter((s) => s.host === CG_PRO).map((s) => s.status)).toEqual([401]);
    expect(a1.providerCalls.filter((c) => c.provider === 'COINGECKO_REST' && c.httpStatus === 401).map((c) => c.route)).toEqual([`GET /onchain/networks/solana/tokens/{mint} [${CG_PRO}]`]);
    const before = sim.seen.length;
    const a2 = await runAssessment(engineCtx(sh, sim.fetch, f.budget), INTENT, opts('r2'));
    expect(a2.decision).toBe('ALLOW');
    const second = sim.seen.slice(before);
    expect(second.length).toBeGreaterThan(0);
    expect(second.every((s) => s.host === CG_DEMO && s.status === 200 && s.headers.join() === 'x-cg-demo-api-key')).toBe(true);
    expect(a2.providerCalls.some((c) => c.httpStatus === 401)).toBe(false);
  });

  it('COINGECKO_API_PLAN=pro with a Demo key: no switch, nothing stored as detected, WRONG_KEY_TYPE recorded, never ALLOW', async () => {
    const sh = shared({ COINGECKO_API_KEY: KEY, COINGECKO_API_PLAN: 'pro' });
    const f = fakeEnv(usdcWorld());
    const sim = cgSim(f, 'demo');
    const a = await runAssessment(engineCtx(sh, sim.fetch, f.budget), INTENT, opts('r1'));
    expect(a.decision).not.toBe('ALLOW');
    expect(sh.db.getMeta(CG_PLAN_META)).toBeNull();
    expect(sim.seen.every((s) => s.host === CG_PRO)).toBe(true);
    expect(JSON.parse(sh.db.getMeta(CG_AUTH_META)!)).toMatchObject({ reason: 'WRONG_KEY_TYPE', code: 10011 });
  });
});

describe('circuits: only a real key refusal opens the auth circuit', () => {
  it('a plan switch (10011 under auto) opens no circuit; 10002 opens the 10-minute auth circuit', async () => {
    const sh = shared({ COINGECKO_API_KEY: KEY });
    const plan = new CoinGeckoPlan(sh.db, 'auto', () => NOW_MS);
    const f = fakeEnv(usdcWorld());
    await runAssessment({ ...engineCtx(sh, cgSim(f, 'demo').fetch, liveBudget(sh, plan)), cgPlan: plan }, INTENT, opts('r1'));
    expect(circuit(sh)?.open_until ?? 0).toBe(0);

    const sh2 = shared({ COINGECKO_API_KEY: KEY });
    const plan2 = new CoinGeckoPlan(sh2.db, 'auto', () => NOW_MS);
    const f2 = fakeEnv(usdcWorld());
    const a = await runAssessment({ ...engineCtx(sh2, cgSim(f2, 'invalid').fetch, liveBudget(sh2, plan2)), cgPlan: plan2 }, INTENT, opts('r1'));
    expect(a.decision).not.toBe('ALLOW');
    expect(circuit(sh2)).toMatchObject({ open_until: NOW_MS + 10 * MINUTE, reason: 'AUTH' });
    expect(JSON.parse(sh2.db.getMeta(CG_AUTH_META)!)).toMatchObject({ reason: 'KEY_REJECTED', code: 10002 });
  });

  it('10005 (endpoint not on the plan) opens no circuit', async () => {
    const sh = shared({ COINGECKO_API_KEY: KEY, COINGECKO_API_PLAN: 'demo' });
    const plan = new CoinGeckoPlan(sh.db, 'demo', () => NOW_MS);
    const f = fakeEnv(usdcWorld());
    const a = await runAssessment({ ...engineCtx(sh, cgSim(f, 'demo', { restrictedPath: /\/info$/ }).fetch, liveBudget(sh, plan)), cgPlan: plan }, INTENT, opts('r1'));
    expect(a.providerCalls.some((c) => c.httpStatus === 403)).toBe(true);
    expect(circuit(sh)?.open_until ?? 0).toBe(0);
    expect(sh.db.getMeta(CG_AUTH_META)).toBeNull();
  });
});

describe('Demo REST caps', () => {
  it('effective caps: min(configured, 30/min) and min(configured, 300/day) under Demo; unchanged on a paid plan', () => {
    expect(DEMO_REST_CAPS).toEqual({ minute: 30, day: 300 });
    expect(effectiveRestCaps(60, 5000, 'demo')).toEqual({ restMinute: 30, restDaily: 300 });
    expect(effectiveRestCaps(20, 100, 'demo')).toEqual({ restMinute: 20, restDaily: 100 });
    expect(effectiveRestCaps(60, 5000, 'pro')).toEqual({ restMinute: 60, restDaily: 5000 });
  });

  it('a detected Demo plan clamps the minute cap at once (31st call refused), and the shares follow the clamped caps', async () => {
    const sh = shared({ COINGECKO_API_KEY: KEY });
    const plan = new CoinGeckoPlan(sh.db, 'auto', () => NOW_MS);
    const clock = { t: NOW_MS };
    const b = liveBudget(sh, plan, clock);
    expect(b.caps.restMinute).toBe(60);
    plan.detected('demo');
    expect(b.caps).toMatchObject({ restMinute: 30, restDaily: 300 });
    let ok = 0;
    while ((await b.reserve('COINGECKO_REST', 1, 'interactive')).ok) ok++;
    expect(ok).toBe(30);
    expect(await b.reserve('COINGECKO_REST', 1, 'interactive')).toEqual({ ok: false, reason: 'MINUTE_CAP' });
    // background share and per-client share of the clamped caps, in a fresh minute
    clock.t += MINUTE;
    let bg = 0;
    while ((await b.reserve('COINGECKO_REST', 1, 'background')).ok) bg++;
    expect(bg).toBe(Math.floor(30 * BACKGROUND_SHARE));
    clock.t += MINUTE;
    const client = b.forBucket('bucket-a');
    let mine = 0;
    while ((await client.reserve('COINGECKO_REST', 1, 'interactive')).ok) mine++;
    expect(mine).toBe(Math.floor(30 * BUCKET_SHARE.COINGECKO_REST!.minute!));
  });

  it('a client budget made BEFORE the detection follows it: per-client and per-network shares of the clamped caps', async () => {
    const sh = shared({ COINGECKO_API_KEY: KEY });
    const plan = new CoinGeckoPlan(sh.db, 'auto', () => NOW_MS);
    const clock = { t: NOW_MS };
    const b = liveBudget(sh, plan, clock);
    // as in an assessment: the bucketed budget exists when evidence collection starts, the plan is detected mid-collection
    const client = b.forBucket('bucket-b', 'net-1');
    const neighbour = b.forBucket('bucket-c', 'net-1');
    expect(client.caps.restMinute).toBe(60);
    plan.detected('demo');
    expect(client.caps).toMatchObject({ restMinute: 30, restDaily: 300 });
    let mine = 0;
    while ((await client.reserve('COINGECKO_REST', 1, 'interactive')).ok) mine++;
    expect(mine).toBe(Math.floor(30 * BUCKET_SHARE.COINGECKO_REST!.minute!)); // 15, not the paid-plan share of 30
    let theirs = 0;
    while ((await neighbour.reserve('COINGECKO_REST', 1, 'interactive')).ok) theirs++;
    expect(mine + theirs).toBe(Math.floor(30 * NETWORK_SHARE.COINGECKO_REST!.minute!)); // the network's 22, not 45
  });

  it('the daily cap is 300 under Demo', async () => {
    const sh = shared({ COINGECKO_API_KEY: KEY, COINGECKO_API_PLAN: 'demo' });
    const plan = new CoinGeckoPlan(sh.db, 'demo', () => NOW_MS);
    const clock = { t: NOW_MS };
    const b = liveBudget(sh, plan, clock);
    let ok = 0;
    for (let m = 0; m < 20; m++, clock.t += MINUTE) {
      while ((await b.reserve('COINGECKO_REST', 1, 'interactive')).ok) ok++;
    }
    expect(ok).toBe(300);
    expect(await b.reserve('COINGECKO_REST', 1, 'interactive')).toEqual({ ok: false, reason: 'DAILY_CAP' });
  });
});
