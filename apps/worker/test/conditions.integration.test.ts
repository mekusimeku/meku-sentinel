// Integration tests (final review, worker lane): the global policy conditions that SentinelCore.conditions() adds at signing
// time, KILL_SWITCH_ACTIVE and PROVIDER_ACCESS_ENDED, take effect in the real Durable Object (release review TESTS-3 and
// TESTS-MISSED), on fresh SentinelCore instances in local workerd (Miniflare). Providers are SYNTHETIC fakes
// (test/fake-providers.mjs); client addresses are from the benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { beforeEach, describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { Assessment } from '@sentinel/contracts';
import type { RpcResult, SentinelCore } from '../src/core';
import type { Db } from '../src/db';
import type { EngineContext } from '../src/engine';
import type { Settings } from '../src/env';
import type { Principal } from '../src/service';

const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'assess' | 'startWatch' | 'getWatch' | 'replayStart' | 'adminKillSwitch'>;
interface Inst {
  db: Db;
  cfg: Settings;
  alarm(): Promise<void>;
  engine(...a: unknown[]): EngineContext;
  assess(environment: 'live', p: Principal, input: unknown): Promise<RpcResult<{ assessment: Assessment }>>;
}

let seq = 0;
function fresh(tag: string): { stub: DurableObjectStub; api: Api } {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`cond-${tag}-${Date.now()}-${seq++}`));
  return { stub, api: stub as unknown as Api };
}
async function ok<T>(p: Promise<RpcResult<T>>): Promise<T> {
  const r = await p;
  if (!r.ok) throw new Error(`RPC failed: ${r.error.code} ${r.error.message}`);
  return r.value;
}
async function principal(api: Api, ip: string): Promise<Principal> {
  const s = await ok(api.sessionCreate('live', ip));
  const p = await ok(api.authenticate('live', s.sessionToken));
  if (!p) throw new Error('fresh session did not authenticate');
  return p;
}
const intent = (o: Record<string, unknown> = {}) => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_cond_${Date.now()}_${seq++}`, ...o });
const codes = (a: Assessment) => a.reasons.map((r) => r.code);
async function quiesce(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'");
    await state.storage.deleteAlarm();
  });
}
/**
 * Runs an interactive assessment inside the object; `beforeSigning` runs once the evidence is collected and the model is done,
 * right before the engine reads its signing key (the moment an operator action or the access end can land on an assessment in
 * flight). Returns the RPC result.
 */
const assessWith = (stub: DurableObjectStub, p: Principal, beforeSigning: (i: Inst) => void) => runInDurableObject(stub, async (raw) => {
  const inst = raw as unknown as Inst;
  const original = inst.engine;
  let fired = false;
  inst.engine = (...a: unknown[]) => {
    const ctx = original.apply(inst, a);
    const keys = new Proxy(ctx.keys, {
      get(t, k) {
        if (k === 'signingKey') return async (now: number) => { if (!fired) { fired = true; beforeSigning(inst); } return t.signingKey(now); };
        const v = Reflect.get(t, k, t) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    return { ...ctx, keys } as EngineContext;
  };
  try {
    const r = await inst.assess('live', p, intent());
    expect(fired).toBe(true);
    return r;
  } finally {
    inst.engine = original;
  }
});
/**
 * Runs one scheduler pass in which exactly `id` is due; returns the assessment it committed for the watch (for a Challenge Lab
 * re-check that changed nothing, the compact record: its decision only).
 */
const recheck = (stub: DurableObjectStub, id: string) => runInDurableObject(stub, async (raw) => {
  const inst = raw as unknown as Inst;
  inst.db.run("UPDATE watches SET next_check_at = ? WHERE lifecycle = 'ACTIVE' AND id != ?", Date.now() + 600_000, id);
  inst.db.run('UPDATE watches SET next_check_at = 1 WHERE id = ?', id);
  await inst.alarm();
  const row = inst.db.first<{ body: string }>('SELECT body FROM assessments WHERE watch_id = ? ORDER BY revision DESC LIMIT 1', id)!;
  return JSON.parse(row.body) as Assessment;
});

beforeEach(async () => {
  // a healthy synthetic market: without the conditions under test every assessment here is ALLOW
  await fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' }) });
});

describe('KILL_SWITCH_ACTIVE from SentinelCore.conditions() (release review TESTS-3)', () => {
  it('control: the same assessment without the switch signs ALLOW', async () => {
    const { stub, api } = fresh('ks-control');
    const p = await principal(api, '198.18.130.1');
    const r = await assessWith(stub, p, () => undefined);
    expect(r.ok && r.value.assessment.decision).toBe('ALLOW');
  });

  it('turned on while an assessment is in flight (evidence already collected): it signs an honest REVIEW, not ALLOW and not CONFLICT', async () => {
    const { stub, api } = fresh('ks-flight');
    const p = await principal(api, '198.18.130.2');
    const r = await assessWith(stub, p, (i) => i.db.setMeta('kill_switch', '1'));
    expect(r.ok).toBe(true);
    const a = r.ok ? r.value.assessment : null;
    expect(a?.decision).toBe('REVIEW');
    expect(a?.receipt.payload.decision).toBe('REVIEW');
    expect(codes(a!)).toContain('KILL_SWITCH_ACTIVE');
  });

  it('while it is on, a watch re-check signs REVIEW with the KILL_SWITCH_ACTIVE reason and the watch is not marked failed', async () => {
    const { stub, api } = fresh('ks-watch');
    try {
      const p = await principal(api, '198.18.130.3');
      const w = await ok(api.startWatch('live', p, { intent: intent(), durationSec: 120 }));
      expect(w.assessment.decision).toBe('ALLOW');
      expect((await ok(api.adminKillSwitch('live', true))).killSwitch).toBe(true);
      const a = await recheck(stub, w.watch.watchId);
      expect(a.decision).toBe('REVIEW');
      expect(codes(a)).toContain('KILL_SWITCH_ACTIVE');
      const st = (await ok(api.getWatch('live', p, w.watch.watchId))).watch;
      expect(st).toMatchObject({ currentDecision: 'REVIEW', checks: 2 });
      expect(st.degradedReasons ?? []).not.toContain('RECHECK_FAILED');
    } finally {
      await quiesce(stub);
    }
  });

  it('Challenge Lab: with its kill switch on, a re-check of the (synthetic, always collectable) world signs REVIEW, not ALLOW', async () => {
    const live = fresh('ks-lab-sessions');
    const { stub, api } = fresh('ks-lab');
    try {
      const p = await principal(live.api, '198.18.130.4');
      const w = (await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }))).watch.watchId;
      await runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.setMeta('kill_switch', '1'));
      const a = await recheck(stub, w);
      expect(a.decision).toBe('REVIEW');
      expect(codes(a)).toContain('KILL_SWITCH_ACTIVE');
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });
});

describe('PROVIDER_ACCESS_ENDED from SentinelCore.conditions() (release review TESTS-MISSED)', () => {
  it('the access end passing while an assessment is in flight (evidence already collected): REVIEW, never ALLOW', async () => {
    const { stub, api } = fresh('access-flight');
    const p = await principal(api, '198.18.131.1');
    const r = await assessWith(stub, p, (i) => { i.cfg.accessEndsAtMs = Date.now() - 1; });
    expect(r.ok).toBe(true);
    const a = r.ok ? r.value.assessment : null;
    expect(a?.decision).toBe('REVIEW');
    expect(a?.receipt.payload.decision).toBe('REVIEW');
    expect(codes(a!)).toContain('PROVIDER_ACCESS_ENDED');
  });

  it('after the access end, a live watch re-check signs REVIEW with the PROVIDER_ACCESS_ENDED reason', async () => {
    const { stub, api } = fresh('access-watch');
    try {
      const p = await principal(api, '198.18.131.2');
      const w = await ok(api.startWatch('live', p, { intent: intent(), durationSec: 120 }));
      expect(w.assessment.decision).toBe('ALLOW');
      await runInDurableObject(stub, (raw) => { (raw as unknown as Inst).cfg.accessEndsAtMs = Date.now() - 1; });
      const a = await recheck(stub, w.watch.watchId);
      expect(a.decision).toBe('REVIEW');
      expect(codes(a)).toContain('PROVIDER_ACCESS_ENDED');
    } finally {
      await quiesce(stub);
    }
  });

  it('control: the provider access end does not apply to the Challenge Lab (synthetic data): its re-check stays ALLOW', async () => {
    const live = fresh('access-lab-sessions');
    const { stub, api } = fresh('access-lab');
    try {
      const p = await principal(live.api, '198.18.131.3');
      const w = (await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }))).watch.watchId;
      await runInDurableObject(stub, (raw) => { (raw as unknown as Inst).cfg.accessEndsAtMs = Date.now() - 1; });
      const a = await recheck(stub, w);
      expect(a.decision).toBe('ALLOW'); // unchanged, so the Lab stores only its compact record (decision, no reasons)
      expect((await ok(api.getWatch('replay', p, w))).watch).toMatchObject({ currentDecision: 'ALLOW', checks: 2 });
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });
});
