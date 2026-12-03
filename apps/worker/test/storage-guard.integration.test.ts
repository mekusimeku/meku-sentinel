// Integration tests (final review, worker lane): what bounds the stored assessments of one network (per-client and per-network
// hourly assessment limits) and of the whole environment (the storage guard), on real SentinelCore Durable Objects in local workerd
// (Miniflare), one fresh instance per test. Providers are SYNTHETIC fakes (test/fake-providers.mjs); client addresses are from the
// benchmarking range 198.18.0.0/15. Nothing here is a live result.
import { describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runInDurableObject } from 'cloudflare:test';
import {
  MAX_WATCH_SEC, RECHECK_INTERVAL_MS, REPLAY_INJECTIONS_PER_HOUR, REPLAY_STARTS_PER_HOUR, STORAGE_HIGH_SHARE, STREAM_DEBOUNCE_MS,
  STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR, WATCHES_PER_NETWORK, type RpcResult, type SentinelCore,
} from '../src/core';
import { HOUR, windowStart } from '../src/counters';
import type { Db } from '../src/db';
import { settings, type Env, type Settings } from '../src/env';
import { PURGE_INTERVAL_MS, REPLAY_RETENTION_MS, RETENTION_MS } from '../src/retention';
import { ASSESSMENTS_PER_CLIENT_PER_HOUR, ASSESSMENTS_PER_NETWORK_PER_HOUR, ASSESSMENTS_PER_SESSION_PER_HOUR, SESSION_TTL_MS } from '../src/sessions';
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

describe('one network alone stays below each storage guard, WebSocket-triggered re-checks included (final-review follow-ups)', () => {
  // Bytes each stored item adds at most (growth of ctx.storage.sql.databaseSize, local workerd, synthetic providers, every provider
  // call OK; measured 2026-12-03 over 24 items each: a live re-check 43,008, a WebSocket-pulled live re-check with its
  // RECHECK_TRIGGERED event 43,349, an interactive live assessment 42,325, a Lab start 40,107, a Lab injection 39,424, a compact Lab
  // re-check 2,517). Rounded up to whole 4 KiB pages (or 3 KiB), and checked against fresh measurements below.
  const BYTES = { liveItem: 45_056, labAssessment: 40_960, labCompactRecheck: 3_072 };

  /**
   * Hours of a span of `spanH` hours in which one network can appear as two. The keyed network hash changes once per UTC day (at the
   * day's first use); a session keeps the hash it was created with for its 1 h TTL and can start a watch of up to 1 h at its end, so
   * the old day's hash can still hold watches and hourly counters up to 2 h after midnight (docs/RUNBOOK.md, "Abuse limits").
   */
  function doubledHours(spanH: number): number {
    const edge = (SESSION_TTL_MS + MAX_WATCH_SEC * 1000) / HOUR; // 2
    let worst = 0;
    for (let t = 0; t < 24; t += 0.25) {
      let h = 0;
      for (let d = 0; d * 24 < t + spanH; d++) h += Math.max(0, Math.min(t + spanH, d * 24 + edge) - Math.max(t, d * 24));
      worst = Math.max(worst, h);
    }
    return worst;
  }
  /** Hours whose stored items one network can hold at once: retention + the purge interval, + 1 for the partial fixed counter windows at both ends, + the doubled hours. */
  const heldHours = (retentionMs: number) => {
    const span = (retentionMs + PURGE_INTERVAL_MS) / HOUR;
    return span + 1 + doubledHours(span);
  };

  it('live: 3 watches re-checked every 30 s plus 120 counter units an hour (assessments, starts, WebSocket-pulled re-checks), held 185 h, stay below the 4096 MiB guard', () => {
    // A WebSocket pull spends a unit of the network's hourly assessment counter, so all pulls and interactive assessments of one
    // network together are at most ASSESSMENTS_PER_NETWORK_PER_HOUR an hour; every other re-check is at least RECHECK_INTERVAL_MS apart.
    expect(STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR).toBeLessThanOrEqual(ASSESSMENTS_PER_NETWORK_PER_HOUR);
    const itemsPerHour = WATCHES_PER_NETWORK.live * (HOUR / RECHECK_INTERVAL_MS) + ASSESSMENTS_PER_NETWORK_PER_HOUR; // 360 + 120
    expect(doubledHours((RETENTION_MS + PURGE_INTERVAL_MS) / HOUR)).toBe(15);
    const worst = itemsPerHour * BYTES.liveItem * heldHours(RETENTION_MS); // 480 x 45,056 B x 185 h
    expect(worst).toBeLessThan(settings({} as Env, 'live').storageGuardBytes); // about 4.00e9 of 4.29e9 bytes
    // Before round 3 a pull spent nothing: 240 re-checks per watch an hour would be about 7.0e9, above the guard.
    expect((WATCHES_PER_NETWORK.live * (HOUR / STREAM_DEBOUNCE_MS) + ASSESSMENTS_PER_NETWORK_PER_HOUR) * BYTES.liveItem * heldHours(RETENTION_MS))
      .toBeGreaterThan(settings({} as Env, 'live').storageGuardBytes);
  });

  it('Challenge Lab: starts and injections at the per-network caps plus 8 compact re-checking watches, held 29 h, stay below 1024 MiB', () => {
    const perHour = (REPLAY_STARTS_PER_HOUR.network + REPLAY_INJECTIONS_PER_HOUR.network) * BYTES.labAssessment
      + WATCHES_PER_NETWORK.replay * (HOUR / RECHECK_INTERVAL_MS) * BYTES.labCompactRecheck;
    expect(doubledHours((REPLAY_RETENTION_MS + PURGE_INTERVAL_MS) / HOUR)).toBe(3);
    expect(perHour * heldHours(REPLAY_RETENTION_MS)).toBeLessThan(settings({} as Env, 'replay').storageGuardBytes); // about 0.66e9 of 1.07e9 bytes
  });

  it('the byte figures are upper bounds: live re-checks (regular and WebSocket-pulled) and assessments with every provider call OK', async () => {
    await fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' }) });
    const N = 12;
    const { stub, api } = fresh('bytes');
    try {
      const p = await principal(api, '198.18.127.1');
      const id = (await ok(api.startWatch('live', p, { intent: intent(), durationSec: 600 }))).watch.watchId;
      // Budget and quota windows are cleared before each item, so no provider call is refused (a refused call stores less).
      const measured = await runInDurableObject(stub, async (raw, state) => {
        const i = raw as unknown as Inst;
        const clear = () => i.db.run("DELETE FROM counters WHERE key LIKE 'budget:%' OR key LIKE 'share:%' OR key LIKE 'rl:%'");
        const allOk = () => (JSON.parse(i.db.first<{ body: string }>('SELECT body FROM assessments WHERE watch_id = ? ORDER BY revision DESC LIMIT 1', id)!.body) as { providerCalls: Array<{ outcome: string }> })
          .providerCalls.every((c) => c.outcome === 'OK');
        const grow = async (pull: boolean) => {
          const d0 = state.storage.sql.databaseSize;
          let ok2 = 0;
          for (let k = 0; k < N; k++) {
            clear();
            if (pull) {
              const now = Date.now();
              i.db.run('UPDATE watches SET last_check_at = ?, next_check_at = ? WHERE id = ?', now - 20_000, now + 10_000, id);
              i.onObservation({ mint: MINT, price: k % 2 ? '1.10' : '1.00', pool: 'pool', observedAtMs: now, receivedAtMs: now, reserveUsd: '100000' });
              if (i.db.first<{ next_check_at: number }>('SELECT next_check_at FROM watches WHERE id = ?', id)!.next_check_at > now + 2_000) throw new Error('price move did not pull the re-check');
            }
            i.db.run('UPDATE watches SET next_check_at = 1 WHERE id = ?', id);
            await i.alarm();
            if (allOk()) ok2++;
          }
          return { perItem: (state.storage.sql.databaseSize - d0) / N, allOk: ok2 };
        };
        return { regular: await grow(false), pulled: await grow(true) };
      });
      expect(measured.regular.allOk).toBe(N);
      expect(measured.pulled.allOk).toBe(N);
      expect(measured.regular.perItem).toBeLessThanOrEqual(BYTES.liveItem);
      expect(measured.pulled.perItem).toBeLessThanOrEqual(BYTES.liveItem);
      expect(measured.regular.perItem).toBeGreaterThan(BYTES.liveItem * 0.8); // a full body, not a starved or compact one
      await quiesce(stub);
      const d0 = await runInDurableObject(stub, (_i, state) => state.storage.sql.databaseSize);
      for (let k = 0; k < N; k++) {
        await inst(stub, (i) => i.db.run("DELETE FROM counters WHERE key LIKE 'budget:%' OR key LIKE 'share:%' OR key LIKE 'rl:%'"));
        const a = (await ok(api.assess('live', p, intent()))).assessment;
        expect(a.providerCalls.every((c) => c.outcome === 'OK')).toBe(true);
      }
      expect(((await runInDurableObject(stub, (_i, state) => state.storage.sql.databaseSize)) - d0) / N).toBeLessThanOrEqual(BYTES.liveItem);
    } finally {
      await quiesce(stub);
    }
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

  it('a WebSocket pull spends a unit of its network\'s hourly assessment counter; past the early share (60) a price move pulls nothing', async () => {
    const { stub, api } = fresh('ws-quota');
    try {
      const p = await principal(api, '198.18.128.1');
      const id = (await ok(api.startWatch('live', p, { intent: intent(), durationSec: 600 }))).watch.watchId;
      const net = keys(p).net;
      expect(await used(stub, net)).toBe(1); // the start
      const triggered = () => inst(stub, (i) => i.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE watch_id = ? AND type = 'RECHECK_TRIGGERED'", id)!.n);
      /** A 10 % price move with the last re-check 20 s ago and the next one due in 10 s; returns how far ahead the next one is then. */
      const move = (price: string) => inst(stub, (i) => {
        const now = Date.now();
        i.db.run('UPDATE watches SET last_check_at = ?, next_check_at = ? WHERE id = ?', now - 20_000, now + 10_000, id);
        i.onObservation({ mint: MINT, price, pool: 'pool', observedAtMs: now, receivedAtMs: now, reserveUsd: '100000' });
        return i.db.first<{ next_check_at: number }>('SELECT next_check_at FROM watches WHERE id = ?', id)!.next_check_at - now;
      });
      expect(await move('1.00')).toBeLessThanOrEqual(2_000); // pulled: due now (15 s after the last re-check)
      expect({ used: await used(stub, net), events: await triggered() }).toEqual({ used: 2, events: 1 });

      await setUsed(stub, net, STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR);
      expect(STREAM_EARLY_RECHECKS_PER_NETWORK_PER_HOUR).toBe(60);
      expect(await move('1.10')).toBeGreaterThanOrEqual(9_000); // not pulled: still due in 10 s, at the regular schedule
      expect({ used: await used(stub, net), events: await triggered() }).toEqual({ used: 60, events: 1 });
      // interactive assessments keep the rest of the network's 120
      expect((await api.assess('live', p, intent())).ok).toBe(true);
      expect(await used(stub, net)).toBe(61);
    } finally {
      await quiesce(stub);
    }
  });
});

describe('GET /api/v1/health reports the Challenge Lab storage guard as storage.lab (final-review round 3)', () => {
  const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
  const SELF = (exports as unknown as { default: Fetcher }).default;
  const lab = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-replay-v1'));
  type Health = { status: string; storage: { state: string; usedPercent: number; lab: { state: string; usedPercent: number | null } } };
  const health = async () => (await (await SELF.fetch(`${ORIGIN}/api/v1/health`)).json()) as Health;

  it('the Lab guard is visible on its own; the live state and status are unchanged by it', async () => {
    const before = await health();
    expect(before.storage).toMatchObject({ state: 'OK', lab: { state: 'OK', usedPercent: 0 } });
    try {
      await guardAt(lab, 1);
      const full = await health();
      expect(full.storage).toEqual({ state: before.storage.state, usedPercent: before.storage.usedPercent, lab: { state: 'FULL', usedPercent: 100 } });
      expect(full.status).toBe(before.status);
      await guardAt(lab, 0.85);
      expect((await health()).storage.lab).toEqual({ state: 'HIGH', usedPercent: 80 });
    } finally {
      await runInDurableObject(lab, (raw) => { (raw as unknown as Inst).cfg.storageGuardBytes = settings(env as unknown as Env, 'replay').storageGuardBytes; });
    }
    expect((await health()).storage.lab).toEqual({ state: 'OK', usedPercent: 0 });
  });
});
