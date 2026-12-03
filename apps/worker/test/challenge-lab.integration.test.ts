// Integration tests (final review, worker lane): Challenge Lab (replay) watches on real SentinelCore Durable Objects in local
// workerd (Miniflare), one fresh instance per test. Replay evidence is SYNTHETIC by construction; client addresses are from the
// benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { describe, expect, it } from 'vitest';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type { WatchEvent } from '@sentinel/contracts';
import type { RpcResult, SentinelCore } from '../src/core';
import type { Db } from '../src/db';
import type { Principal } from '../src/service';

type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'replayStart' | 'replayInject' | 'getWatch' | 'stopWatch' | 'receiptStatus'>;
interface Inst { db: Db; alarm(): Promise<void> }

let seq = 0;
function fresh(tag: string): { stub: DurableObjectStub; api: Api } {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`lab-${tag}-${Date.now()}-${seq++}`));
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
/** Stops every watch of an instance and clears its alarm, so no scheduler pass outlives the test. */
async function quiesce(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'");
    await state.storage.deleteAlarm();
  });
}
/** Runs one scheduler pass in which exactly `id` is due (every other watch of the instance is pushed out of the pass). */
async function recheckOnly(stub: DurableObjectStub, id: string): Promise<void> {
  await runInDurableObject(stub, async (raw) => {
    const inst = raw as unknown as Inst;
    inst.db.run("UPDATE watches SET next_check_at = ? WHERE lifecycle = 'ACTIVE' AND id != ?", Date.now() + 600_000, id);
    inst.db.run('UPDATE watches SET next_check_at = 1 WHERE id = ?', id);
    await inst.alarm();
  });
}

describe('every Challenge Lab watch has its own subject (release review DELTA-1)', () => {
  it('two Lab watches of one session: a baseline re-check of B never supersedes the injected BLOCK of A, and nothing is announced across', async () => {
    const live = fresh('two-sessions');
    const { stub, api } = fresh('two');
    try {
      const p = await principal(live.api, '198.18.90.1');
      const a = await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }));
      const b = await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }));
      expect(a.assessment.decision).toBe('ALLOW');
      expect(b.assessment.decision).toBe('ALLOW');
      // Each watch starts its own revision chain at 1, although both watch the same fixed replay intent of one session.
      expect(a.assessment.receipt.payload.revision).toBe(1);
      expect(b.assessment.receipt.payload.revision).toBe(1);
      expect(a.watch.intentHash).toBe(b.watch.intentHash);
      const subjects = await runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.all('SELECT id, subject_key FROM watches ORDER BY id') as Array<{ id: string; subject_key: string }>);
      expect(new Set(subjects.map((s) => s.subject_key)).size).toBe(2);

      const inj = await ok(api.replayInject('replay', p, a.watch.watchId, { change: 'LOWER_RESERVE' }));
      expect(inj.assessment.decision).toBe('BLOCK');
      const aBlock = inj.assessment.receipt.payload.receiptId;
      const seqBefore = (await ok(api.getWatch('replay', p, a.watch.watchId))).watch.lastEventSeq;

      // B (its baseline world, never injected) re-checks: ALLOW on its own subject.
      await recheckOnly(stub, b.watch.watchId);
      const stB = await ok(api.getWatch('replay', p, b.watch.watchId));
      expect(stB.watch).toMatchObject({ currentDecision: 'ALLOW', checks: 2, revision: 2 });

      // A keeps its BLOCK: same receipt, still CURRENT, no event of B's commit on A.
      const stA = await ok(api.getWatch('replay', p, a.watch.watchId));
      expect(stA.watch).toMatchObject({ currentDecision: 'BLOCK', currentReceiptId: aBlock, currentReceiptState: 'CURRENT', revision: 2 });
      expect(stA.watch.lastEventSeq).toBe(seqBefore);
      expect((await ok(api.receiptStatus('replay', aBlock))).state).toBe('CURRENT');
      const allA = await runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.all('SELECT type, data FROM events WHERE watch_id = ? ORDER BY seq', a.watch.watchId) as Array<{ type: string; data: string }>);
      expect(allA.filter((e) => JSON.parse(e.data).origin === 'OTHER_WATCH')).toEqual([]);
      expect(allA.some((e) => e.type === 'RECEIPT_SUPERSEDED' && JSON.parse(e.data).receiptId === aBlock)).toBe(false);

      // A's own re-check reads its own (injected) world: still BLOCK.
      await recheckOnly(stub, a.watch.watchId);
      const after = await ok(api.getWatch('replay', p, a.watch.watchId));
      expect(after.watch).toMatchObject({ currentDecision: 'BLOCK', revision: 3, checks: 3 });
      const own = after.events.filter((e: WatchEvent) => e.type === 'ASSESSMENT_ISSUED').map((e) => e.data.origin);
      expect(new Set(own)).toEqual(new Set(['THIS_WATCH']));

      // Stopping B revokes only B's receipt.
      await ok(api.stopWatch('replay', p, b.watch.watchId));
      expect((await ok(api.getWatch('replay', p, a.watch.watchId))).watch).toMatchObject({ currentDecision: 'BLOCK', currentReceiptState: 'CURRENT' });
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('a Lab watch whose world is injected keeps its own chain across its own re-checks (control)', async () => {
    const live = fresh('one-sessions');
    const { stub, api } = fresh('one');
    try {
      const p = await principal(live.api, '198.18.91.1');
      const w = (await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }))).watch.watchId;
      expect((await ok(api.replayInject('replay', p, w, { change: 'STALE_PRICE' }))).assessment.decision).toBe('REVIEW');
      await recheckOnly(stub, w);
      expect((await ok(api.getWatch('replay', p, w))).watch).toMatchObject({ currentDecision: 'REVIEW', revision: 3 });
      await runDurableObjectAlarm(stub);
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });
});
