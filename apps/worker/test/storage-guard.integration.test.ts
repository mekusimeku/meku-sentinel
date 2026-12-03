// Integration tests (final review, worker lane): what bounds the stored assessments of one network (per-client and per-network
// hourly assessment limits) and of the whole environment (the storage guard), on real SentinelCore Durable Objects in local workerd
// (Miniflare), one fresh instance per test. Providers are SYNTHETIC fakes (test/fake-providers.mjs); client addresses are from the
// benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { describe, expect, it } from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';
import {
  RECHECK_INTERVAL_MS, REPLAY_INJECTIONS_PER_HOUR, REPLAY_STARTS_PER_HOUR, STORAGE_HIGH_SHARE, STREAM_DEBOUNCE_MS, WATCHES_PER_NETWORK,
  type RpcResult, type SentinelCore,
} from '../src/core';
import { HOUR, windowStart } from '../src/counters';
import type { Db } from '../src/db';
import { settings, type Env, type Settings } from '../src/env';
import { PURGE_INTERVAL_MS, REPLAY_RETENTION_MS, RETENTION_MS } from '../src/retention';
import { ASSESSMENTS_PER_CLIENT_PER_HOUR, ASSESSMENTS_PER_NETWORK_PER_HOUR, ASSESSMENTS_PER_SESSION_PER_HOUR } from '../src/sessions';
import type { Principal } from '../src/service';

const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'assess' | 'getAssessment' | 'startWatch' | 'getWatch' | 'stopWatch' | 'receiptStatus' | 'keyset' | 'adminKillSwitch' | 'health' | 'replayStart' | 'replayInject'>;
interface Inst { db: Db; cfg: Settings; alarm(): Promise<void>; onObservation(o: unknown): void }

let seq = 0;
function fresh(tag: string): { stub: DurableObjectStub; api: Api } {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`guard-${tag}-${Date.now()}-${seq++}`));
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
const intent = (o: Record<string, unknown> = {}) => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_guard_${Date.now()}_${seq++}`, ...o });
const inst = <T>(stub: DurableObjectStub, f: (i: Inst) => T | Promise<T>) => runInDurableObject(stub, (raw) => f(raw as unknown as Inst));
const rows = (stub: DurableObjectStub) => inst(stub, (i) => i.db.first<{ n: number }>('SELECT COUNT(*) AS n FROM assessments')!.n);
/** This hour's count of one counter (0 when it has none in this window). */
const used = (stub: DurableObjectStub, key: string) => inst(stub, (i) => {
  const r = i.db.first<{ window_start: number; count: number }>('SELECT window_start, count FROM counters WHERE key = ?', key);
  return r && r.window_start === windowStart(Date.now(), HOUR) ? r.count : 0;
});
const setUsed = (stub: DurableObjectStub, key: string, n: number) => inst(stub, (i) => {
  i.db.run('INSERT INTO counters (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count', key, windowStart(Date.now(), HOUR), n);
});
const keys = (p: Principal) => ({ ses: `rl:assess:${p.sessionId}`, cli: `rl:assess:cli:${p.bucket}`, net: `rl:assess:net:${p.network}` });
async function quiesce(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'");
    await state.storage.deleteAlarm();
  });
}
/** Runs one scheduler pass in which exactly `id` is due. */
const recheck = (stub: DurableObjectStub, id: string) => inst(stub, async (i) => {
  i.db.run("UPDATE watches SET next_check_at = ? WHERE lifecycle = 'ACTIVE' AND id != ?", Date.now() + 600_000, id);
  i.db.run('UPDATE watches SET next_check_at = 1 WHERE id = ?', id);
  await i.alarm();
});
/** Sets this instance's storage guard so that its current storage is at `share` of it. */
const guardAt = (stub: DurableObjectStub, share: number) => runInDurableObject(stub, (raw, state) => {
  (raw as unknown as Inst).cfg.storageGuardBytes = Math.ceil(state.storage.sql.databaseSize / share);
});

describe('interactive assessments are limited per client and per network, not only per session (release review SECURITY-MISSED, medium)', () => {
  it('per client: the sessions of one address share 60 an hour (watch starts count); another network is not affected', async () => {
    const { stub, api } = fresh('client');
    try {
      expect([ASSESSMENTS_PER_SESSION_PER_HOUR, ASSESSMENTS_PER_CLIENT_PER_HOUR, ASSESSMENTS_PER_NETWORK_PER_HOUR]).toEqual([30, 60, 120]);
      const [a, b, c] = [await principal(api, '198.18.120.1'), await principal(api, '198.18.120.1'), await principal(api, '198.18.120.1')];
      const other = await principal(api, '198.18.121.1');
      expect(b.bucket).toBe(a.bucket);
      const i1 = intent();
      const first = await ok(api.assess('live', a, i1));
      expect({ ses: await used(stub, keys(a).ses), cli: await used(stub, keys(a).cli), net: await used(stub, keys(a).net) }).toEqual({ ses: 1, cli: 1, net: 1 });
      await setUsed(stub, keys(a).cli, ASSESSMENTS_PER_CLIENT_PER_HOUR - 1);
      await ok(api.assess('live', a, intent()));
      const before = await rows(stub);
      const r = await api.assess('live', b, intent());
      expect(r).toEqual({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('client address'), retryAfterSec: 600 } });
      const w = await api.startWatch('live', c, { intent: intent(), durationSec: 60 });
      expect(w).toMatchObject({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('client address') } });
      expect(await rows(stub)).toBe(before); // nothing assessed or stored
      // all-or-nothing: the refused requests consumed nothing anywhere
      expect([await used(stub, keys(b).ses), await used(stub, keys(c).ses), await used(stub, keys(b).net)]).toEqual([0, 0, 2]);
      // an idempotent replay of an earlier request is not a new assessment: still answered
      const again = await ok(api.assess('live', a, i1));
      expect(again.status).toBe(200);
      expect(again.assessment.assessmentId).toBe(first.assessment.assessmentId);
      expect((await api.assess('live', other, intent())).ok).toBe(true);
    } finally {
      await quiesce(stub);
    }
  });

  it('per network: the clients of one IPv4 /24 share 120 an hour', async () => {
    const { stub, api } = fresh('network');
    try {
      const a = await principal(api, '198.18.122.1');
      const b = await principal(api, '198.18.122.2');
      const elsewhere = await principal(api, '198.19.122.2');
      expect(b.bucket).not.toBe(a.bucket);
      expect(b.network).toBe(a.network);
      await setUsed(stub, keys(a).net, ASSESSMENTS_PER_NETWORK_PER_HOUR);
      expect(await api.assess('live', b, intent())).toMatchObject({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('network') } });
      expect(await api.startWatch('live', b, { intent: intent(), durationSec: 60 })).toMatchObject({ ok: false, error: { code: 'QUOTA_EXCEEDED', message: expect.stringContaining('network') } });
      expect([await used(stub, keys(b).ses), await used(stub, keys(b).cli)]).toEqual([0, 0]);
      expect((await api.assess('live', elsewhere, intent())).ok).toBe(true);
    } finally {
      await quiesce(stub);
    }
  });

  it('sessions report the new limits (additive fields)', async () => {
    const { api } = fresh('limits');
    const s = await ok(api.sessionCreate('live', '198.18.123.1'));
    expect(s.limits).toMatchObject({ assessmentsPerHour: 30, assessmentsPerHourPerClient: 60, assessmentsPerHourPerNetwork: 120 });
  });
});

describe('the storage guard pauses new stored work before the Durable Object fills up (release review SECURITY-MISSED, medium)', () => {
  it('defaults: 4 GB live, 1 GB Challenge Lab, configurable within 64 MB..8 GB', () => {
    const MB = 1024 * 1024;
    const e = {} as Env;
    expect(settings(e, 'live').storageGuardBytes).toBe(4096 * MB);
    expect(settings(e, 'replay').storageGuardBytes).toBe(1024 * MB);
    expect(settings({ SENTINEL_STORAGE_GUARD_MB: '2048', SENTINEL_REPLAY_STORAGE_GUARD_MB: '512' } as Env, 'live').storageGuardBytes).toBe(2048 * MB);
    expect(settings({ SENTINEL_STORAGE_GUARD_MB: '2048', SENTINEL_REPLAY_STORAGE_GUARD_MB: '512' } as Env, 'replay').storageGuardBytes).toBe(512 * MB);
    expect(settings({ SENTINEL_STORAGE_GUARD_MB: '99999' } as Env, 'live').storageGuardBytes).toBe(8192 * MB);
    expect(settings({ SENTINEL_STORAGE_GUARD_MB: '1' } as Env, 'live').storageGuardBytes).toBe(64 * MB);
    expect(settings({ SENTINEL_STORAGE_GUARD_MB: 'lots' } as Env, 'live').storageGuardBytes).toBe(4096 * MB);
  });

  it('live: at the guard, new assessments and watch starts get 503 BUDGET_EXHAUSTED; everything else keeps working; health says FULL', async () => {
    const { stub, api } = fresh('live');
    try {
      const p = await principal(api, '198.18.124.1');
      const started = await ok(api.startWatch('live', p, { intent: intent(), durationSec: 120 }));
      const id = started.watch.watchId;
      const receipt = started.assessment.receipt.payload.receiptId;
      const healthy = (await ok(api.health('live'))) as { storage: { state: string; usedPercent: number } };
      expect(healthy.storage.state).toBe('OK');
      expect(healthy.storage.usedPercent).toBe(0);

      await guardAt(stub, 1);
      const before = { rows: await rows(stub), ses: await used(stub, keys(p).ses) };
      const refused = { ok: false, error: { code: 'BUDGET_EXHAUSTED', message: expect.stringContaining('storage budget'), retryAfterSec: 3600 } };
      expect(await api.assess('live', p, intent())).toEqual(refused);
      expect(await api.startWatch('live', p, { intent: intent({ usdNotional: '240' }), durationSec: 60 })).toEqual(refused);
      expect({ rows: await rows(stub), ses: await used(stub, keys(p).ses) }).toEqual(before); // nothing stored, no quota used

      const full = (await ok(api.health('live'))) as { status: string; storage: { state: string; usedPercent: number } };
      expect(full.storage).toEqual({ state: 'FULL', usedPercent: 100 });
      expect(full.status).toBe('degraded');
      // still working: sessions, reads, receipt status, keyset, the kill switch, re-checks of running watches, stop
      const q = await principal(api, '198.18.124.2');
      expect(q.sessionId).not.toBe(p.sessionId);
      expect((await ok(api.getWatch('live', p, id))).watch.watchId).toBe(id);
      expect((await ok(api.getAssessment('live', p, started.assessment.assessmentId))).assessment.assessmentId).toBe(started.assessment.assessmentId);
      expect((await ok(api.receiptStatus('live', receipt))).receiptId).toBe(receipt);
      expect((await ok(api.keyset('live'))).keys.length).toBeGreaterThanOrEqual(1);
      expect((await ok(api.adminKillSwitch('live', true))).killSwitch).toBe(true);
      expect((await ok(api.adminKillSwitch('live', false))).killSwitch).toBe(false);
      const checks = (await ok(api.getWatch('live', p, id))).watch.checks;
      await recheck(stub, id);
      expect((await ok(api.getWatch('live', p, id))).watch.checks).toBe(checks + 1);
      await ok(api.stopWatch('live', p, id));

      await guardAt(stub, 0.85); // storage at 85 % of the guard
      expect(((await ok(api.health('live'))) as { storage: unknown }).storage).toEqual({ state: 'HIGH', usedPercent: 80 });
      expect(STORAGE_HIGH_SHARE).toBe(0.8);
      expect((await api.assess('live', p, intent())).ok).toBe(true); // below the guard again: accepted
    } finally {
      await quiesce(stub);
    }
  });

  it('Challenge Lab: at the guard, Lab starts and injections are refused; the running Lab watch still re-checks and stops', async () => {
    const live = fresh('lab-sessions');
    const { stub, api } = fresh('lab');
    try {
      const p = await principal(live.api, '198.18.125.1');
      const id = (await ok(api.replayStart('replay', p, { scenario: 'baseline-pass' }))).watch.watchId;
      await guardAt(stub, 1);
      const refused = { ok: false, error: { code: 'BUDGET_EXHAUSTED', message: expect.stringContaining('storage budget'), retryAfterSec: 3600 } };
      expect(await api.replayStart('replay', p, { scenario: 'baseline-pass' })).toEqual(refused);
      expect(await api.replayInject('replay', p, id, { change: 'LOWER_RESERVE' })).toEqual(refused);
      expect(await used(stub, `rl:inject:ses:${p.sessionId}`)).toBe(0);
      expect(((await ok(api.health('replay'))) as { storage: { state: string } }).storage.state).toBe('FULL');
      const checks = (await ok(api.getWatch('replay', p, id))).watch.checks;
      await recheck(stub, id);
      expect((await ok(api.getWatch('replay', p, id))).watch).toMatchObject({ checks: checks + 1, currentDecision: 'ALLOW' });
      await ok(api.stopWatch('replay', p, id));
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });
});

describe('one network alone stays below each storage guard, with WebSocket-triggered re-checks (final-review follow-up)', () => {
  // Bytes each stored item adds (growth of ctx.storage.sql.databaseSize per item, measured in local workerd with the synthetic
  // providers on 2026-12-03; docs/THREAT_MODEL.md, storage row): a live assessment, a live re-check, a Lab start or injection and a
  // compact Lab re-check, each with its receipt and events.
  const BYTES = { liveAssessment: 39_936, liveRecheck: 24_781, labAssessment: 38_912, labCompactRecheck: 2_560 };
  // For up to an hour after each daily pepper change one network can appear as two (docs/RUNBOOK.md): one more hour per day.
  const PEPPER_EDGE = 25 / 24;

  it('live: 3 watches re-checked every 15 s and 120 assessments an hour, kept 7 days + 1 h, stay below the 4096 MiB guard', () => {
    const rechecksPerWatchHour = HOUR / STREAM_DEBOUNCE_MS; // 240: every re-check pulled forward by a material price move
    const perHour = WATCHES_PER_NETWORK.live * rechecksPerWatchHour * BYTES.liveRecheck + ASSESSMENTS_PER_NETWORK_PER_HOUR * BYTES.liveAssessment;
    const worst = perHour * ((RETENTION_MS + PURGE_INTERVAL_MS) / HOUR) * PEPPER_EDGE;
    expect(worst).toBeLessThan(settings({} as Env, 'live').storageGuardBytes); // about 3.98e9 of 4.29e9 bytes (with 4 watches: about 5.0e9)
  });

  it('Challenge Lab: starts and injections at the per-network caps plus 8 compact re-checking watches, kept 1 day + 1 h, stay below 1024 MiB', () => {
    const perHour = (REPLAY_STARTS_PER_HOUR.network + REPLAY_INJECTIONS_PER_HOUR.network) * BYTES.labAssessment
      + WATCHES_PER_NETWORK.replay * (HOUR / RECHECK_INTERVAL_MS) * BYTES.labCompactRecheck;
    const worst = perHour * ((REPLAY_RETENTION_MS + PURGE_INTERVAL_MS) / HOUR) * PEPPER_EDGE;
    expect(worst).toBeLessThan(settings({} as Env, 'replay').storageGuardBytes); // about 0.55e9 of 1.07e9 bytes
  });

  it('a WebSocket price move never pulls a live re-check closer than STREAM_DEBOUNCE_MS after the previous one', async () => {
    const { stub, api } = fresh('ws-cadence');
    try {
      const p = await principal(api, '198.18.126.1');
      const id = (await ok(api.startWatch('live', p, { intent: intent(), durationSec: 600 }))).watch.watchId;
      const gaps = await inst(stub, (i) => {
        const out: number[] = [];
        for (const [k, sinceLast] of [[0, 1_000], [1, 14_000], [2, 15_500], [3, 29_000]] as const) {
          const now = Date.now();
          i.db.run('UPDATE watches SET last_check_at = ?, next_check_at = ? WHERE id = ?', now - sinceLast, now - sinceLast + RECHECK_INTERVAL_MS, id);
          // each observation moves the price by 10 % against the last one: always material
          i.onObservation({ mint: MINT, price: (1 + k / 10).toFixed(2), pool: 'pool', observedAtMs: now, receivedAtMs: now, reserveUsd: '100000' });
          const w = i.db.first<{ last_check_at: number; next_check_at: number }>('SELECT last_check_at, next_check_at FROM watches WHERE id = ?', id)!;
          out.push(w.next_check_at - w.last_check_at);
        }
        return out;
      });
      for (const g of gaps) expect(g).toBeGreaterThanOrEqual(STREAM_DEBOUNCE_MS);
      expect(gaps[0]).toBe(STREAM_DEBOUNCE_MS); // pulled forward from 30 s to exactly 15 s after the last re-check
    } finally {
      await quiesce(stub);
    }
  });
});
