// Integration tests (final review, worker lane): how long the keyed client and network hashes live, on real SentinelCore Durable
// Objects in local workerd (Miniflare), one fresh instance per test. Providers are SYNTHETIC fakes (test/fake-providers.mjs);
// client addresses are from the benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import type { RpcResult, SentinelCore } from '../src/core';
import type { Db } from '../src/db';
import { purgeExpired } from '../src/retention';
import type { Principal } from '../src/service';

const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'startWatch' | 'stopWatch' | 'replayStart'>;
interface Inst { db: Db; alarm(): Promise<void> }
interface Owner { watch_id: string; bucket: string; network: string | null }

let seq = 0;
function fresh(tag: string): { stub: DurableObjectStub; api: Api } {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`privacy-${tag}-${Date.now()}-${seq++}`));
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
const intent = () => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_pv_${Date.now()}_${seq++}` });
const owners = (stub: DurableObjectStub) => runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.all('SELECT watch_id, bucket, network FROM watch_owners ORDER BY watch_id') as unknown as Owner[]);
async function quiesce(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'");
    await state.storage.deleteAlarm();
  });
}

describe('a watch keeps the keyed client and network hashes only while it is active (release review DELTA-3 / SECURITY-4 / CLAIMS-8)', () => {
  it('live: an active watch holds its owner hashes; stopping it deletes them at once, while the other active watch keeps its own', async () => {
    const { stub, api } = fresh('live');
    try {
      const p = await principal(api, '198.18.92.1');
      const a = (await ok(api.startWatch('live', p, { intent: intent(), durationSec: 120 }))).watch.watchId;
      const b = (await ok(api.startWatch('live', p, { intent: { ...intent(), usdNotional: '240' }, durationSec: 120 }))).watch.watchId;
      const before = await owners(stub);
      expect(before.map((o) => o.watch_id).sort()).toEqual([a, b].sort());
      for (const o of before) {
        expect(o.bucket).toBe(p.bucket);
        expect(o.network).toBe(p.network);
        expect(o.bucket).toMatch(/^[0-9a-f]{32}$/);
      }
      await ok(api.stopWatch('live', p, a));
      expect((await owners(stub)).map((o) => o.watch_id)).toEqual([b]); // immediately, no purge needed
      await ok(api.stopWatch('live', p, a)); // idempotent
      expect((await owners(stub)).map((o) => o.watch_id)).toEqual([b]);
    } finally {
      await quiesce(stub);
    }
  });

  it('live: an expired watch loses its owner hashes in the scheduler pass that expires it', async () => {
    const { stub, api } = fresh('expiry');
    try {
      const p = await principal(api, '198.18.93.1');
      const id = (await ok(api.startWatch('live', p, { intent: intent(), durationSec: 60 }))).watch.watchId;
      expect((await owners(stub)).map((o) => o.watch_id)).toEqual([id]);
      await runInDurableObject(stub, async (raw) => {
        const inst = raw as unknown as Inst;
        inst.db.run('UPDATE watches SET expires_at = ? WHERE id = ?', Date.now() - 1, id);
        await inst.alarm();
        expect((inst.db.first('SELECT lifecycle FROM watches WHERE id = ?', id) as { lifecycle: string }).lifecycle).toBe('EXPIRED');
      });
      expect(await owners(stub)).toEqual([]);
    } finally {
      await quiesce(stub);
    }
  });

  it('Challenge Lab: stopping a Lab watch deletes its owner hashes in the replay Durable Object too', async () => {
    const live = fresh('lab-sessions');
    const { stub, api } = fresh('lab');
    try {
      const p = await principal(live.api, '198.18.94.1');
      const id = (await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }))).watch.watchId;
      expect((await owners(stub)).map((o) => [o.watch_id, o.bucket, o.network])).toEqual([[id, p.bucket, p.network]]);
      await ok(api.stopWatch('replay', p, id));
      expect(await owners(stub)).toEqual([]);
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('the retention purge removes any owner record whose watch is no longer active (e.g. a row written before this change)', async () => {
    const { stub, api } = fresh('legacy');
    try {
      const p = await principal(api, '198.18.95.1');
      const keep = (await ok(api.startWatch('live', p, { intent: intent(), durationSec: 120 }))).watch.watchId;
      await runInDurableObject(stub, (raw) => {
        const inst = raw as unknown as Inst;
        const now = Date.now();
        inst.db.run("INSERT INTO watches (id, principal, subject_key, intent, intent_hash, mint, lifecycle, created_at, expires_at, stopped_at) VALUES ('wch_legacyStopped00000', ?, 'k', '{}', 'x', ?, 'STOPPED', ?, ?, ?)", p.sessionId, MINT, now - 60_000, now + 60_000, now - 1_000);
        inst.db.run("INSERT INTO watch_owners (watch_id, bucket, network) VALUES ('wch_legacyStopped00000', ?, ?)", p.bucket!, p.network!);
        purgeExpired(inst.db, now);
      });
      expect((await owners(stub)).map((o) => o.watch_id)).toEqual([keep]);
    } finally {
      await quiesce(stub);
    }
  });
});
