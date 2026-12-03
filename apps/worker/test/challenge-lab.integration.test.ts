// Integration tests (final review, worker lane): Challenge Lab (replay) watches on real SentinelCore Durable Objects in local
// workerd (Miniflare), one fresh instance per test. Replay evidence is SYNTHETIC by construction; client addresses are from the
// benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { describe, expect, it } from 'vitest';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type { WatchEvent } from '@sentinel/contracts';
import { REPLAY_INJECTIONS_PER_HOUR, REPLAY_STARTS_PER_HOUR, type RpcResult, type SentinelCore } from '../src/core';
import { HOUR, windowStart } from '../src/counters';
import type { Db } from '../src/db';
import { REPLAY_RETENTION_MS, RETENTION_MS } from '../src/retention';
import type { Principal } from '../src/service';

type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'replayStart' | 'replayInject' | 'getWatch' | 'stopWatch' | 'receiptStatus' | 'startWatch' | 'health' | 'getAssessment'>;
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

// ---------- injection quotas (release review SECURITY-2) ----------
const KINDS = ['ses', 'cli', 'net'] as const;
type Kind = (typeof KINDS)[number];
const keyOf = (p: Principal, k: Kind) => `rl:inject:${k}:${k === 'ses' ? p.sessionId : k === 'cli' ? p.bucket : p.network}`;
/** This hour's injection counters of a principal (session, client, network). */
const used = (stub: DurableObjectStub, p: Principal) => runInDurableObject(stub, (raw) => {
  const db = (raw as unknown as Inst).db;
  const ws = windowStart(Date.now(), HOUR);
  return Object.fromEntries(KINDS.map((k) => {
    const r = db.first<{ window_start: number; count: number }>('SELECT window_start, count FROM counters WHERE key = ?', keyOf(p, k));
    return [k, r && r.window_start === ws ? r.count : 0];
  })) as Record<Kind, number>;
});
/** Sets one of this hour's injection counters of a principal (as if that many injections had already been made). */
const setUsed = (stub: DurableObjectStub, p: Principal, k: Kind, n: number) => runInDurableObject(stub, (raw) => {
  (raw as unknown as Inst).db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count', keyOf(p, k), windowStart(Date.now(), HOUR), n);
});
const assessments = (stub: DurableObjectStub) => runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.first<{ n: number }>('SELECT COUNT(*) AS n FROM assessments')!.n);

describe('Challenge Lab injections are rate limited per session, client and network (release review SECURITY-2)', () => {
  it('per session: the 60th injection of the hour is signed, the 61st is refused with QUOTA_EXCEEDED and changes nothing', async () => {
    const live = fresh('inj-ses-sessions');
    const { stub, api } = fresh('inj-ses');
    try {
      expect(REPLAY_INJECTIONS_PER_HOUR).toEqual({ session: 60, client: 120, network: 240 });
      const p = await principal(live.api, '198.18.96.1');
      const w = (await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }))).watch.watchId;
      expect(await used(stub, p)).toEqual({ ses: 0, cli: 0, net: 0 }); // starting a watch is not an injection
      expect((await ok(api.replayInject('replay', p, w, { change: 'LOWER_RESERVE' }))).assessment.decision).toBe('BLOCK');
      expect(await used(stub, p)).toEqual({ ses: 1, cli: 1, net: 1 });
      await setUsed(stub, p, 'ses', REPLAY_INJECTIONS_PER_HOUR.session - 1);
      expect((await ok(api.replayInject('replay', p, w, { change: 'RESTORE' }))).assessment.decision).toBe('ALLOW');
      const before = { watch: (await ok(api.getWatch('replay', p, w))).watch, rows: await assessments(stub), used: await used(stub, p) };
      expect(before.used).toEqual({ ses: 60, cli: 2, net: 2 });
      const r = await api.replayInject('replay', p, w, { change: 'LOWER_RESERVE' });
      expect(r).toEqual({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('this session'), retryAfterSec: 600 } });
      // nothing was consumed, assessed, stored or changed by the refused injection
      expect(await used(stub, p)).toEqual(before.used);
      expect(await assessments(stub)).toBe(before.rows);
      const after = (await ok(api.getWatch('replay', p, w))).watch;
      expect(after).toMatchObject({ currentDecision: 'ALLOW', revision: before.watch.revision, checks: before.watch.checks, currentReceiptId: before.watch.currentReceiptId });
      const state = await runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.first<{ replay_state: string }>('SELECT replay_state FROM watches WHERE id = ?', w)!.replay_state);
      expect(JSON.parse(state).reserveUsd).not.toBe('40000');
      // reading, re-checking and stopping still work
      await recheckOnly(stub, w);
      expect((await ok(api.getWatch('replay', p, w))).watch.checks).toBe(before.watch.checks + 1);
      await ok(api.stopWatch('replay', p, w));
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('per client: new sessions from the same address share 120 injections an hour; a session from another address is not affected', async () => {
    const live = fresh('inj-cli-sessions');
    const { stub, api } = fresh('inj-cli');
    try {
      const p1 = await principal(live.api, '198.18.97.1');
      const p2 = await principal(live.api, '198.18.97.1');
      const other = await principal(live.api, '198.18.98.1');
      expect(p2.bucket).toBe(p1.bucket);
      expect(other.bucket).not.toBe(p1.bucket);
      const w1 = (await ok(api.replayStart('replay', p1, { scenario: 'baseline-pass' }))).watch.watchId;
      const w2 = (await ok(api.replayStart('replay', p2, { scenario: 'baseline-pass' }))).watch.watchId;
      const w3 = (await ok(api.replayStart('replay', other, { scenario: 'baseline-pass' }))).watch.watchId;
      await setUsed(stub, p1, 'cli', REPLAY_INJECTIONS_PER_HOUR.client - 1);
      await ok(api.replayInject('replay', p1, w1, { change: 'STALE_PRICE' }));
      const r = await api.replayInject('replay', p2, w2, { change: 'STALE_PRICE' });
      expect(r).toMatchObject({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('client address'), retryAfterSec: 600 } });
      expect(await used(stub, p2)).toEqual({ ses: 0, cli: 120, net: 1 }); // all-or-nothing: p2's own session counter is untouched
      expect((await ok(api.replayInject('replay', other, w3, { change: 'STALE_PRICE' }))).assessment.decision).toBe('REVIEW');
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('per network: clients of one IPv4 /24 share 240 injections an hour', async () => {
    const live = fresh('inj-net-sessions');
    const { stub, api } = fresh('inj-net');
    try {
      const a = await principal(live.api, '198.18.99.1');
      const b = await principal(live.api, '198.18.99.2');
      const elsewhere = await principal(live.api, '198.19.99.2');
      expect(b.bucket).not.toBe(a.bucket);
      expect(b.network).toBe(a.network);
      expect(elsewhere.network).not.toBe(a.network);
      const wb = (await ok(api.replayStart('replay', b, { scenario: 'baseline-pass' }))).watch.watchId;
      const we = (await ok(api.replayStart('replay', elsewhere, { scenario: 'baseline-pass' }))).watch.watchId;
      await setUsed(stub, a, 'net', REPLAY_INJECTIONS_PER_HOUR.network);
      const r = await api.replayInject('replay', b, wb, { change: 'REMOVE_PRICE' });
      expect(r).toMatchObject({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('network'), retryAfterSec: 600 } });
      expect(await used(stub, b)).toEqual({ ses: 0, cli: 0, net: 240 });
      await ok(api.replayInject('replay', elsewhere, we, { change: 'REMOVE_PRICE' }));
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });
});

// ---------- retention (release review SECURITY-2) ----------
/** Moves every stored time of an instance `ms` into the past (as if all of it had been written that long ago). */
const age = (stub: DurableObjectStub, ms: number) => runInDurableObject(stub, async (raw, state) => {
  const db = (raw as unknown as Inst).db;
  db.run('UPDATE assessments SET created_at = created_at - ?', ms);
  db.run('UPDATE receipts SET issued_at = issued_at - ?, expires_at = expires_at - ?', ms, ms);
  db.run('UPDATE watches SET created_at = created_at - ?, expires_at = expires_at - ?, stopped_at = stopped_at - ?', ms, ms, ms);
  db.run('UPDATE events SET at = at - ?', ms);
  db.run('UPDATE idempotency SET created_at = created_at - ?', ms);
  db.run("INSERT INTO meta (key, value) VALUES ('next_purge_at', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
  await (raw as unknown as Inst).alarm();
  await state.storage.deleteAlarm();
});
const counts = (stub: DurableObjectStub) => runInDurableObject(stub, (raw) => {
  const db = (raw as unknown as Inst).db;
  const n = (t: string) => db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)!.n;
  return { assessments: n('assessments'), receipts: n('receipts'), watches: n('watches'), events: n('events') };
});

describe('the Challenge Lab keeps its synthetic data one day; live data keeps seven (release review SECURITY-2)', () => {
  it('replay: a finished Lab watch, its assessments, receipts and events are purged once they are a day old; health reports 1 day', async () => {
    const live = fresh('ret-sessions');
    const { stub, api } = fresh('ret-replay');
    try {
      expect(REPLAY_RETENTION_MS).toBe(24 * HOUR);
      const p = await principal(live.api, '198.18.100.1');
      const w = (await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }))).watch.watchId;
      await ok(api.replayInject('replay', p, w, { change: 'LOWER_RESERVE' }));
      await ok(api.stopWatch('replay', p, w));
      const stored = await counts(stub);
      expect(stored.assessments).toBe(2);
      await age(stub, REPLAY_RETENTION_MS - 10 * 60_000); // not a day old yet: kept
      expect(await counts(stub)).toEqual(stored);
      await age(stub, 20 * 60_000); // now more than a day old: gone
      expect(await counts(stub)).toEqual({ assessments: 0, receipts: 0, watches: 0, events: 0 });
      expect(((await ok(api.health('replay'))) as { retention: { retentionDays: number; state: string } }).retention).toMatchObject({ retentionDays: 1, state: 'OK' });
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('live (control): the same day-old data is kept until it is seven days old', async () => {
    const { stub, api } = fresh('ret-live');
    try {
      const p = await principal(api, '198.18.101.1');
      const intent = { chain: 'solana', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_ret_${Date.now()}` };
      const w = (await ok(api.startWatch('live', p, { intent, durationSec: 60 }))).watch.watchId;
      await ok(api.stopWatch('live', p, w));
      const stored = await counts(stub);
      expect(stored.assessments).toBeGreaterThanOrEqual(1);
      await age(stub, REPLAY_RETENTION_MS + HOUR);
      expect(await counts(stub)).toEqual(stored);
      await age(stub, RETENTION_MS - REPLAY_RETENTION_MS);
      expect(await counts(stub)).toEqual({ assessments: 0, receipts: 0, watches: 0, events: 0 });
      expect(((await ok(api.health('live'))) as { retention: { retentionDays: number } }).retention.retentionDays).toBe(7);
    } finally {
      await quiesce(stub);
    }
  });
});

// ---------- stored size of the Challenge Lab (release review SECURITY-MISSED, low) ----------
const stored = (stub: DurableObjectStub, id: string) => runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.first<{ decision: string; body: string }>('SELECT decision, body FROM assessments WHERE id = ?', id)!);
const issued = (stub: DurableObjectStub, watchId: string) => runInDurableObject(stub, (raw) => ((raw as unknown as Inst).db.all('SELECT type, data FROM events WHERE watch_id = ? ORDER BY seq', watchId) as Array<{ type: string; data: string }>)
  .filter((e) => e.type === 'ASSESSMENT_ISSUED').map((e) => JSON.parse(e.data) as { assessmentId: string; decision: string; origin: string }));

describe('Challenge Lab re-checks that change nothing store a compact record (release review SECURITY-MISSED, low)', () => {
  it('a NO_CHANGE re-check stores a few hundred bytes; starts, injections and changed decisions keep their full body', async () => {
    const live = fresh('compact-sessions');
    const { stub, api } = fresh('compact');
    try {
      const p = await principal(live.api, '198.18.102.1');
      const start = await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }));
      const w = start.watch.watchId;
      await recheckOnly(stub, w); // ALLOW -> ALLOW
      const inj = await ok(api.replayInject('replay', p, w, { change: 'LOWER_RESERVE' })); // ALLOW -> BLOCK (interactive)
      await recheckOnly(stub, w); // BLOCK -> BLOCK
      const ids = await issued(stub, w);
      expect(ids.map((e) => [e.decision, e.origin])).toEqual([['ALLOW', 'THIS_WATCH'], ['ALLOW', 'THIS_WATCH'], ['BLOCK', 'THIS_WATCH'], ['BLOCK', 'THIS_WATCH']]);
      const [first, same, injected, sameAgain] = await Promise.all(ids.map((e) => stored(stub, e.assessmentId)));
      for (const full of [first!, injected!]) {
        expect(full.body.length).toBeGreaterThan(10_000);
        expect(JSON.parse(full.body)).toHaveProperty('evidence');
      }
      expect(ids[0]!.assessmentId).toBe(start.assessment.assessmentId);
      expect(ids[2]!.assessmentId).toBe(inj.assessment.assessmentId);
      for (const [row, e] of [[same!, ids[1]!], [sameAgain!, ids[3]!]] as const) {
        expect(row.body.length).toBeLessThan(400);
        expect(JSON.parse(row.body)).toMatchObject({ compact: 'NO_CHANGE_RECHECK', assessmentId: e.assessmentId, decision: e.decision });
        // a compact record has no assessment body: looked up by id it is absent, like a purged one
        expect(await api.getAssessment('replay', p, e.assessmentId)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
      }
      expect((await ok(api.getAssessment('replay', p, inj.assessment.assessmentId))).assessment.assessmentId).toBe(inj.assessment.assessmentId);
      // the watch state is unaffected: it reports the current receipt and decision as before
      expect((await ok(api.getWatch('replay', p, w))).watch).toMatchObject({ currentDecision: 'BLOCK', checks: 4, revision: 4, currentReceiptState: 'CURRENT' });
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('live (control): a NO_CHANGE re-check keeps its full assessment, which GET /assessments/:id serves', async () => {
    const { stub, api } = fresh('compact-live');
    try {
      const p = await principal(api, '198.18.103.1');
      const intent = { chain: 'solana', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_cmp_${Date.now()}` };
      const w = (await ok(api.startWatch('live', p, { intent, durationSec: 60 }))).watch.watchId;
      await recheckOnly(stub, w);
      const ids = await issued(stub, w);
      expect(ids).toHaveLength(2);
      expect(ids[1]!.decision).toBe(ids[0]!.decision);
      const row = await stored(stub, ids[1]!.assessmentId);
      expect(row.body.length).toBeGreaterThan(10_000);
      expect((await ok(api.getAssessment('live', p, ids[1]!.assessmentId))).assessment.assessmentId).toBe(ids[1]!.assessmentId);
    } finally {
      await quiesce(stub);
    }
  });
});

describe('Challenge Lab starts are limited per client and per network too (release review SECURITY-MISSED, low)', () => {
  const startKey = (p: Principal, k: 'cli' | 'net') => `rl:replay:${k}:${k === 'cli' ? p.bucket : p.network}`;
  const seed = (stub: DurableObjectStub, key: string, n: number) => runInDurableObject(stub, (raw) => {
    (raw as unknown as Inst).db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count', key, windowStart(Date.now(), HOUR), n);
  });
  it('120 per client and 240 per network an hour, all-or-nothing; another network is not affected', async () => {
    const live = fresh('starts-sessions');
    const { stub, api } = fresh('starts');
    try {
      expect(REPLAY_STARTS_PER_HOUR).toEqual({ session: 60, client: 120, network: 240 });
      const a = await principal(live.api, '198.18.104.1');
      const a2 = await principal(live.api, '198.18.104.1');
      const b = await principal(live.api, '198.18.104.2');
      const elsewhere = await principal(live.api, '198.19.104.2');
      await seed(stub, startKey(a, 'cli'), REPLAY_STARTS_PER_HOUR.client);
      expect(await api.replayStart('replay', a2, { scenario: 'baseline-pass' })).toMatchObject({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('client address'), retryAfterSec: 600 } });
      await seed(stub, startKey(a, 'net'), REPLAY_STARTS_PER_HOUR.network);
      expect(await api.replayStart('replay', b, { scenario: 'baseline-pass' })).toMatchObject({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('network') } });
      const sessionUnits = await runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.all("SELECT key FROM counters WHERE key LIKE 'rl:replay:ses_%'") as unknown[]);
      expect(sessionUnits).toEqual([]); // refused starts consumed nothing
      expect(await runInDurableObject(stub, (raw) => (raw as unknown as Inst).db.first<{ n: number }>('SELECT COUNT(*) AS n FROM watches')!.n)).toBe(0);
      await ok(api.replayStart('replay', elsewhere, { scenario: 'baseline-pass' }));
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });
});
