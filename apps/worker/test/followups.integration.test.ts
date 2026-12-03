// Integration tests (worker follow-ups, round 2): real SentinelCore Durable Objects in local workerd (Miniflare), one fresh
// instance per test unless the route-level check needs the Worker's own live instance. Providers are SYNTHETIC fakes
// (test/fake-providers.mjs); client addresses are documentation / benchmarking ranges (2001:db8::/32, 198.18.0.0/15).
// Nothing here is a live result. Secrets in this file are placeholders containing "not-real".
import { describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type { Assessment, WatchEvent, WatchState } from '@sentinel/contracts';
import type { RpcResult, SentinelCore } from '../src/core';
import { PURGE_RETRY_MS, WATCHES_PER_NETWORK, WS_DAILY_MESSAGES } from '../src/core';
import { Db } from '../src/db';
import { SqlBudget } from '../src/budget';
import { DAY, HOUR, tryConsume, windowStart } from '../src/counters';
import { PURGE_INTERVAL_MS, RETENTION_MS } from '../src/retention';
import type { EngineContext } from '../src/engine';
import type { KeyRing } from '../src/keys';
import type { Principal } from '../src/service';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const SELF = (exports as unknown as { default: Fetcher }).default;

type Api = Pick<SentinelCore, 'sessionCreate' | 'authenticate' | 'assess' | 'startWatch' | 'stopWatch' | 'getWatch' | 'replayStart' | 'replayInject' | 'health' | 'streamStatus' | 'adminKillSwitch'>;
interface Inst {
  db: Db;
  cfg: { wsEnabled: boolean };
  engine(...a: unknown[]): EngineContext;
  alarm(): Promise<void>;
}

let seq = 0;
function fresh(tag: string): { stub: DurableObjectStub; api: Api } {
  const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`followups-${tag}-${Date.now()}-${seq++}`));
  return { stub, api: stub as unknown as Api };
}
async function ok<T>(p: Promise<RpcResult<T>>): Promise<T> {
  const r = await p;
  if (!r.ok) throw new Error(`RPC failed: ${r.error.code} ${r.error.message}`);
  return r.value;
}
const intent = (o: Record<string, unknown> = {}) => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_fu_${Date.now()}_${seq++}`, ...o });
async function principal(api: Api, ip: string): Promise<Principal> {
  const s = await ok(api.sessionCreate('live', ip));
  const p = await ok(api.authenticate('live', s.sessionToken));
  if (!p) throw new Error('fresh session did not authenticate');
  return p;
}
const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...b: SqlStorageValue[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...b).toArray() as T[]);
/** Stops every watch of an instance and clears its alarm, so no scheduler pass outlives the test. */
async function quiesce(stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    state.storage.sql.exec("UPDATE watches SET lifecycle = 'STOPPED', next_check_at = NULL WHERE lifecycle = 'ACTIVE'");
    await state.storage.deleteAlarm();
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function gate(): { wait: () => Promise<void>; open: () => void } {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { wait: () => p, open };
}
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 4000 && !cond(); i++) await sleep(5);
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
}

describe('per-network watch and budget totals (follow-up to SECURITY-2 / SECURITY-3)', () => {
  it('a session carries the keyed /48 or /24 network hash; the raw address is stored nowhere', async () => {
    const { stub, api } = fresh('nethash');
    const a = await principal(api, '2001:db8:4800:1::1');
    const b = await principal(api, '2001:db8:4800:2::7');
    const c = await principal(api, '2001:db8:4801:1::1');
    for (const p of [a, b, c]) {
      expect(p.bucket).toMatch(/^[0-9a-f]{32}$/);
      expect(p.network).toMatch(/^[0-9a-f]{32}$/);
    }
    expect(a.bucket).not.toBe(b.bucket); // two /64s: two clients ...
    expect(a.network).toBe(b.network); // ... of one /48
    expect(c.network).not.toBe(a.network);
    expect(a.network).not.toBe(a.bucket);
    const v4 = [await principal(api, '198.18.40.1'), await principal(api, '198.18.40.2'), await principal(api, '198.18.41.1')];
    expect(v4[0]!.network).toBe(v4[1]!.network);
    expect(v4[0]!.bucket).not.toBe(v4[1]!.bucket);
    expect(v4[2]!.network).not.toBe(v4[0]!.network);
    const rows = await sql<{ ip_hash: string; net_hash: string }>(stub, 'SELECT ip_hash, net_hash FROM sessions');
    expect(rows.map((r) => r.net_hash).sort()).toEqual([a, b, c, ...v4].map((p) => p.network).sort());
    const dump = JSON.stringify([await sql(stub, 'SELECT * FROM sessions'), await sql(stub, 'SELECT * FROM counters'), await sql(stub, 'SELECT * FROM meta')]);
    for (const raw of ['2001:db8:4800', '2001:0db8:4800', '198.18.40']) expect(dump).not.toContain(raw);
  });

  it('live: one IPv6 /48 (or IPv4 /24) holds at most 3 active watches, whatever the number of /64s; other networks are unaffected', async () => {
    const { stub, api } = fresh('live-net');
    try {
      expect(WATCHES_PER_NETWORK.live).toBe(3);
      const start = (p: Principal) => api.startWatch('live', p, { intent: intent(), durationSec: 120 });
      for (const [label, ipOf, other] of [
        ['IPv6 /48', (i: number) => `2001:db8:4810:${i}::1`, '2001:db8:4811:1::1'],
        ['IPv4 /24', (i: number) => `198.18.50.${i}`, '198.18.51.1'],
      ] as const) {
        const results: Array<RpcResult<unknown>> = [];
        for (let i = 1; i <= WATCHES_PER_NETWORK.live + 1; i++) results.push(await start(await principal(api, ipOf(i)))); // one watch per client
        expect(results.slice(0, WATCHES_PER_NETWORK.live).every((r) => r.ok), label).toBe(true);
        const refused = results[WATCHES_PER_NETWORK.live]!;
        expect(refused.ok, label).toBe(false);
        if (!refused.ok) {
          expect(refused.error.code).toBe('QUOTA_EXCEEDED');
          expect(refused.error.message).toContain('network (IPv6 /48 or IPv4 /24)');
          expect(refused.error.retryAfterSec).toBe(120);
        }
        expect((await start(await principal(api, other))).ok, `${label}: another network`).toBe(true);
        await quiesce(stub); // free the global capacity (10) for the next network kind
      }
    } finally {
      await quiesce(stub);
    }
  });

  it('Challenge Lab: one /48 holds at most 8 watches across its /64s (4 per client)', async () => {
    const live = fresh('lab-sessions');
    const { stub, api } = fresh('lab-net');
    try {
      const lab = (p: Principal) => api.replayStart('replay', p, { scenario: 'baseline-pass' });
      const outcomes: boolean[] = [];
      for (let client = 1; client <= 3; client++) {
        for (let s = 0; s < 2; s++) {
          const p = await principal(live.api, `2001:db8:4820:${client}::${s + 1}`);
          for (let k = 0; k < 2; k++) outcomes.push((await lab(p)).ok);
        }
      }
      // clients 1 and 2 fill the network's 8 Lab slots; client 3 (a third /64) gets none
      expect(outcomes).toEqual([true, true, true, true, true, true, true, true, false, false, false, false]);
      const r = await lab(await principal(live.api, '2001:db8:4820:3::9'));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.message).toContain('network');
      expect((await lab(await principal(live.api, '2001:db8:4821:1::1'))).ok, 'another /48').toBe(true);
      const owners = await sql<{ n: number; nets: number }>(stub, "SELECT COUNT(*) AS n, COUNT(DISTINCT network) AS nets FROM watch_owners o JOIN watches w ON w.id = o.watch_id WHERE w.lifecycle = 'ACTIVE'");
      expect(owners).toEqual([{ n: 9, nets: 2 }]);
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('budget: all clients of one network together get at most 35 % of each daily cap (and 75 % of the REST minute cap)', async () => {
    const { stub } = fresh('budget-net');
    await runInDurableObject(stub, async (_i, state) => {
      const T = Date.UTC(2026, 11, 3, 12, 0, 0);
      const caps = { restMinute: 60, restDaily: 5000, rpcMinute: 120, aiDaily: 50, wsDailyMessages: 20_000 };
      const b = new SqlBudget(new Db(state.storage.sql, state.storage), caps, () => T, () => null);
      const take = async (bucket: string, network: string, provider: 'WORKERS_AI' | 'COINGECKO_REST', k: number) => {
        let n = 0;
        for (let i = 0; i < k; i++) if ((await b.forBucket(bucket, network).reserve(provider, 1, 'interactive')).ok) n++;
        return n;
      };
      // AI: 20 % per client (10), 35 % per network (17)
      expect(await take('a1', 'N', 'WORKERS_AI', 11)).toBe(10);
      expect(await take('a2', 'N', 'WORKERS_AI', 11)).toBe(7);
      expect(await b.forBucket('a3', 'N').reserve('WORKERS_AI', 1, 'interactive')).toEqual({ ok: false, reason: 'DAILY_CAP' });
      expect(await take('b1', 'M', 'WORKERS_AI', 11), 'another network is unaffected').toBe(10);
      // REST minute: 50 % per client (30), 75 % per network (45)
      expect(await take('a1', 'N', 'COINGECKO_REST', 31)).toBe(30);
      expect(await take('a2', 'N', 'COINGECKO_REST', 31)).toBe(15);
      expect(await take('b1', 'M', 'COINGECKO_REST', 20), 'the rest of the shared minute cap (60 - 45)').toBe(15);
    });
    // REST day: 35 % of 5,000 = 1,750 per network
    await runInDurableObject(stub, async (_i, state) => {
      const T = Date.UTC(2026, 11, 3, 13, 0, 0);
      const db = new Db(state.storage.sql, state.storage);
      const b = new SqlBudget(db, { restMinute: 60, restDaily: 5000, rpcMinute: 120, aiDaily: 50, wsDailyMessages: 20_000 }, () => T, () => null);
      db.run('INSERT OR REPLACE INTO counters (key, window_start, count) VALUES (?, ?, ?)', 'share:COINGECKO_REST:day:net:P', windowStart(T, DAY), 1749);
      expect((await b.forBucket('p1', 'P').reserve('COINGECKO_REST', 1, 'interactive')).ok).toBe(true);
      expect(await b.forBucket('p2', 'P').reserve('COINGECKO_REST', 1, 'interactive')).toEqual({ ok: false, reason: 'DAILY_CAP' });
      expect((await b.forBucket('q1', 'Q').reserve('COINGECKO_REST', 1, 'interactive')).ok).toBe(true);
      // a system read (no bucket) is not subject to client or network shares
      expect((await b.reserve('COINGECKO_REST', 1, 'interactive')).ok).toBe(true);
    });
  });

  it('a spent network share degrades every client of that network honestly (REVIEW, BUDGET_DENIED), never another network', async () => {
    const { stub, api } = fresh('degrade-net');
    const spentA = await principal(api, '2001:db8:4830:1::1');
    const sibling = await principal(api, '2001:db8:4830:2::1'); // another /64 of the same /48, nothing used itself
    const outsider = await principal(api, '2001:db8:4831:1::1');
    await sql(stub, 'INSERT OR REPLACE INTO counters (key, window_start, count) VALUES (?, ?, ?)', `share:COINGECKO_REST:day:net:${spentA.network!}`, windowStart(Date.now(), DAY), 1750);
    const a = (await ok(api.assess('live', sibling, intent()))).assessment;
    expect(a.decision).not.toBe('ALLOW');
    const cg = a.providerCalls.filter((c) => c.provider === 'COINGECKO_REST');
    expect(cg.length).toBeGreaterThan(0);
    expect(cg.every((c) => c.outcome === 'BUDGET_DENIED')).toBe(true);
    const o = (await ok(api.assess('live', outsider, intent()))).assessment;
    expect(o.providerCalls.some((c) => c.provider === 'COINGECKO_REST' && c.outcome === 'OK')).toBe(true);
    expect(o.decision).toBe('ALLOW');
  });

  it('the session response states the per-network limits next to the per-client ones', async () => {
    const r = await SELF.fetch(`${ORIGIN}/api/v1/sessions`, { method: 'POST', headers: { 'cf-connecting-ip': `198.19.${(Date.now() >> 4) % 250}.77` } });
    expect(r.status).toBe(201);
    const body = (await r.json()) as { limits: Record<string, number> };
    expect(body.limits).toMatchObject({ maxActiveWatchesPerClient: 3, maxActiveWatchesPerNetwork: 3, aiDailyUnitsPerClient: 10, aiDailyUnitsPerNetwork: 17, coingeckoDailyCallsPerClient: 1000, coingeckoDailyCallsPerNetwork: 1750 });
  });
});

describe('per-pass evidence reuse never carries one owner\'s budget refusal to another (worker-verifier follow-up)', () => {
  it('two networks watch one mint in one pass; the spent network re-checks with BUDGET_DENIED, the other collects its own evidence', async () => {
    const { stub, api } = fresh('cache-net');
    try {
      const spent = await principal(api, '2001:db8:4840:1::1');
      const other = await principal(api, '2001:db8:4841:1::1');
      const ws = (await ok(api.startWatch('live', spent, { intent: intent(), durationSec: 600 }))).watch.watchId;
      const wo = (await ok(api.startWatch('live', other, { intent: intent(), durationSec: 600 }))).watch.watchId;
      await runDurableObjectAlarm(stub); // flush the starts' kick; the next pass is >= 30 s away
      await sql(stub, 'INSERT OR REPLACE INTO counters (key, window_start, count) VALUES (?, ?, ?)', `share:COINGECKO_REST:day:net:${spent.network!}`, windowStart(Date.now(), DAY), 1750);
      // The spent network's watch is due first, so its bundle (with BUDGET_DENIED calls) is collected first in this pass.
      await sql(stub, 'UPDATE watches SET next_check_at = 1 WHERE id = ?', ws);
      await sql(stub, 'UPDATE watches SET next_check_at = 2 WHERE id = ?', wo);
      const latest = async (w: string) => JSON.parse((await sql<{ body: string }>(stub, 'SELECT body FROM assessments WHERE watch_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', w))[0]!.body) as Assessment;
      const checks = async (w: string) => (await sql<{ checks: number }>(stub, 'SELECT checks FROM watches WHERE id = ?', w))[0]!.checks;
      const [cs, co] = [await checks(ws), await checks(wo)];
      await runInDurableObject(stub, async (inst) => { await (inst as unknown as Inst).alarm(); });
      expect(await checks(ws), 'the spent network watch was re-checked in this pass').toBe(cs + 1);
      expect(await checks(wo), 'the other network watch was re-checked in this pass').toBe(co + 1);
      const s = await latest(ws);
      const sc = s.providerCalls.filter((c) => c.provider === 'COINGECKO_REST');
      expect(sc.length).toBeGreaterThan(0);
      expect(sc.every((c) => c.outcome === 'BUDGET_DENIED')).toBe(true);
      expect(s.decision).not.toBe('ALLOW');
      const o = await latest(wo);
      expect(o.providerCalls.some((c) => c.provider === 'COINGECKO_REST' && c.outcome === 'OK'), 'the other network collected its own CoinGecko evidence').toBe(true);
      expect(o.providerCalls.some((c) => c.outcome === 'BUDGET_DENIED')).toBe(false);
      expect(o.decision).toBe('ALLOW');
    } finally {
      await quiesce(stub);
    }
  });
});

describe('a start refused for capacity spends no quota (follow-up)', () => {
  it('live: per-session and per-network refusals leave the hourly assessment quota untouched; a spent quota creates nothing', async () => {
    const { stub, api } = fresh('quota');
    try {
      const p = await principal(api, '198.18.60.1');
      const used = async (q: Principal) => (await sql<{ count: number; window_start: number }>(stub, 'SELECT count, window_start FROM counters WHERE key = ?', `rl:assess:${q.sessionId}`))
        .filter((r) => r.window_start === windowStart(Date.now(), HOUR)).map((r) => r.count)[0] ?? 0;
      const start = (q: Principal) => api.startWatch('live', q, { intent: intent(), durationSec: 120 });
      expect((await start(p)).ok).toBe(true);
      expect((await start(p)).ok).toBe(true);
      expect(await used(p)).toBe(2);
      for (let i = 0; i < 3; i++) {
        const r = await start(p);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error.message).toContain('per-session');
      }
      expect(await used(p), 'refused starts spend nothing').toBe(2);
      // a spent hourly quota refuses the start before anything is written (all-or-nothing)
      const q = await principal(api, '198.18.61.1');
      await sql(stub, 'INSERT OR REPLACE INTO counters (key, window_start, count) VALUES (?, ?, 30)', `rl:assess:${q.sessionId}`, windowStart(Date.now(), HOUR));
      const watchesBefore = (await sql<{ n: number }>(stub, 'SELECT COUNT(*) AS n FROM watches'))[0]!.n;
      const r = await start(q);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatchObject({ code: 'QUOTA_EXCEEDED', message: 'session assessment quota reached', retryAfterSec: 600 });
      expect((await sql<{ n: number }>(stub, 'SELECT COUNT(*) AS n FROM watches'))[0]!.n).toBe(watchesBefore);
      expect((await sql<{ n: number }>(stub, 'SELECT COUNT(*) AS n FROM watch_owners'))[0]!.n).toBe(watchesBefore);
    } finally {
      await quiesce(stub);
    }
  });

  it('Challenge Lab: a refused start does not use the hourly replay quota', async () => {
    const live = fresh('quota-lab-sessions');
    const { stub, api } = fresh('quota-lab');
    try {
      const p = await principal(live.api, '198.18.62.1');
      const used = async () => (await sql<{ count: number }>(stub, 'SELECT count FROM counters WHERE key = ?', `rl:replay:${p.sessionId}`))[0]?.count ?? 0;
      expect((await api.replayStart('replay', p, { scenario: 'baseline-pass' })).ok).toBe(true);
      expect((await api.replayStart('replay', p, { scenario: 'baseline-pass' })).ok).toBe(true);
      expect(await used()).toBe(2);
      expect((await api.replayStart('replay', p, { scenario: 'baseline-pass' })).ok).toBe(false);
      expect(await used()).toBe(2);
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });
});

describe('a failing retention purge never stalls the scheduler (follow-up)', () => {
  it('expiry and re-checks still run; the purge retries with backoff and succeeds once storage recovers', async () => {
    const { stub, api } = fresh('purge-fail');
    try {
      const p = await principal(api, '198.18.70.1');
      const w1 = (await ok(api.startWatch('live', p, { intent: intent(), durationSec: 600 }))).watch.watchId;
      const w2 = (await ok(api.startWatch('live', p, { intent: intent({ usdNotional: '300' }), durationSec: 600 }))).watch.watchId;
      await runDurableObjectAlarm(stub); // flush the start's kick; the next pass is >= 30 s away
      const old = Date.now() - RETENTION_MS - HOUR;
      // A real storage-level failure: the purge's DELETE on idempotency aborts (only the purge deletes idempotency rows).
      await runInDurableObject(stub, (_i, state) => {
        const x = state.storage.sql;
        x.exec("INSERT INTO idempotency (principal, request_id, intent_hash, assessment_id, created_at) VALUES ('ses_purge_fail', 'req_purge_fail_00', 'x', 'asm_x', ?)", old);
        x.exec("CREATE TRIGGER followups_purge_fails BEFORE DELETE ON idempotency BEGIN SELECT RAISE(ABORT, 'synthetic purge failure'); END");
      });
      const pass = async () => runInDurableObject(stub, async (inst, state) => {
        const x = state.storage.sql;
        x.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('next_purge_at', '1')");
        x.exec('UPDATE watches SET next_check_at = 0 WHERE id = ?', w1);
        const t0 = Date.now();
        await (inst as unknown as Inst).alarm();
        const meta = (k: string) => (x.exec('SELECT value FROM meta WHERE key = ?', k).toArray()[0] as { value: string } | undefined)?.value ?? null;
        return { t0, next: Number(meta('next_purge_at')), failures: meta('purge_failures'), alarm: await state.storage.getAlarm() };
      });
      await sql(stub, 'UPDATE watches SET expires_at = ? WHERE id = ?', Date.now() - 1, w2);
      const checks = async () => (await sql<{ checks: number; lifecycle: string }>(stub, 'SELECT checks, lifecycle FROM watches WHERE id IN (?, ?) ORDER BY id = ? DESC', w1, w2, w1)).map((r) => [r.checks, r.lifecycle]);
      const before = await checks();
      const first = await pass();
      const afterFirst = await checks();
      expect(afterFirst[0], 'the due watch was re-checked').toEqual([(before[0]![0] as number) + 1, 'ACTIVE']);
      expect(afterFirst[1]![1], 'the past-expiry watch was expired').toBe('EXPIRED');
      expect(first.failures).toBe('1');
      expect(first.next - first.t0).toBeGreaterThanOrEqual(PURGE_RETRY_MS - 1_000);
      expect(first.next - first.t0).toBeLessThanOrEqual(PURGE_RETRY_MS + 60_000);
      expect(first.alarm, 'the next alarm is still set').not.toBeNull();
      expect(await sql(stub, "SELECT request_id FROM idempotency WHERE principal = 'ses_purge_fail'"), 'the failed purge rolled back').toHaveLength(1);
      const second = await pass();
      expect(second.failures).toBe('2');
      const failing = (await ok(api.health('live'))) as { retention: Record<string, unknown> };
      expect(failing.retention, 'a persistent purge failure is reported in health').toMatchObject({ state: 'FAILING', consecutiveFailures: 2, retentionDays: 7 });
      expect(second.next - second.t0).toBeGreaterThanOrEqual(2 * PURGE_RETRY_MS - 1_000);
      expect((await checks())[0]![0]).toBe((before[0]![0] as number) + 2);
      // storage recovers: the next due purge succeeds and the backoff resets
      await sql(stub, 'DROP TRIGGER followups_purge_fails');
      const third = await pass();
      expect(third.failures).toBe('0');
      expect(third.next - third.t0).toBeGreaterThanOrEqual(PURGE_INTERVAL_MS - 1_000);
      expect(await sql(stub, "SELECT request_id FROM idempotency WHERE principal = 'ses_purge_fail'")).toHaveLength(0);
      const recovered = (await ok(api.health('live'))) as { retention: { state: string; consecutiveFailures: number; lastPurgeAt: string | null; nextPurgeAt: string | null } };
      expect(recovered.retention).toMatchObject({ state: 'OK', consecutiveFailures: 0 });
      expect(Date.parse(recovered.retention.lastPurgeAt!)).toBeGreaterThanOrEqual(Math.floor(third.t0 / 10_000) * 10_000);
      expect(Date.parse(recovered.retention.nextPurgeAt!)).toBeGreaterThan(third.t0);
    } finally {
      try { await sql(stub, 'DROP TRIGGER IF EXISTS followups_purge_fails'); } catch { /* already gone */ }
      await quiesce(stub);
    }
  });
});

describe('stream state reason (follow-up)', () => {
  it('health and /api/v1/stream/status name why the WebSocket is DISABLED (here: switched off by the operator)', async () => {
    const h = (await (await SELF.fetch(`${ORIGIN}/api/v1/health`)).json()) as { providers: { coingeckoWs: { state: string; reason: string | null } }; budget: Record<string, number> };
    expect(h.providers.coingeckoWs).toMatchObject({ state: 'DISABLED', reason: 'WS_DISABLED' });
    expect(h.budget.wsDailyMessagesCap).toBe(WS_DAILY_MESSAGES);
    const s = (await (await SELF.fetch(`${ORIGIN}/api/v1/stream/status`)).json()) as { stream: { state: string; reason: string | null } };
    expect(s.stream).toMatchObject({ state: 'DISABLED', reason: 'WS_DISABLED' });
  });

  it('a spent daily WebSocket budget reads DISABLED with reason DAILY_MESSAGE_BUDGET_SPENT, not an unexplained DISABLED', async () => {
    const { stub, api } = fresh('ws-reason');
    await ok(api.health('live')); // initialise the instance
    await runInDurableObject(stub, (inst) => { (inst as unknown as Inst).cfg.wsEnabled = true; });
    const ws = async () => {
      const h = await ok(api.health('live'));
      const s = await ok(api.streamStatus('live'));
      return { health: (h.providers as { coingeckoWs: { state: string; reason: string | null } }).coingeckoWs, status: { state: s?.state, reason: s?.reason }, used: (h.budget as { wsDailyMessages: number }).wsDailyMessages };
    };
    const open = await ws();
    expect(open.health).toMatchObject({ state: 'DISCONNECTED', reason: null }); // allowed; no active watch, so not connected
    expect(open.status).toEqual({ state: 'DISCONNECTED', reason: null });
    await runInDurableObject(stub, (inst) => { expect(tryConsume((inst as unknown as Inst).db, 'budget:cg_ws:day', WS_DAILY_MESSAGES, WS_DAILY_MESSAGES, Date.now(), DAY)).toBe(true); });
    const spent = await ws();
    expect(spent.health).toMatchObject({ state: 'DISABLED', reason: 'DAILY_MESSAGE_BUDGET_SPENT' });
    expect(spent.status).toEqual({ state: 'DISABLED', reason: 'DAILY_MESSAGE_BUDGET_SPENT' });
    expect(spent.used).toBe(WS_DAILY_MESSAGES);
    // the next UTC day: the window rolls over and the reason clears
    await sql(stub, "UPDATE counters SET window_start = window_start - ? WHERE key = 'budget:cg_ws:day'", DAY);
    expect((await ws()).health).toMatchObject({ state: 'DISCONNECTED', reason: null });
    // an operator kill switch is named as such
    await ok(api.adminKillSwitch('live', true));
    expect((await ws()).health).toMatchObject({ state: 'DISABLED', reason: 'KILL_SWITCH' });
    await ok(api.adminKillSwitch('live', false));
  });
});

describe('scheduler pass re-checks use the fresh watch row (follow-ups)', () => {
  it('replay: an injection that commits while an earlier re-check of the same pass awaits is not re-checked away', async () => {
    const live = fresh('replay-fresh-sessions');
    const { stub, api } = fresh('replay-fresh');
    try {
      const p1 = await principal(live.api, '198.18.80.1');
      const p2 = await principal(live.api, '198.18.81.1');
      const w1 = (await ok(api.replayStart('replay', p1, { scenario: 'baseline-pass' }))).watch.watchId;
      const w2 = (await ok(api.replayStart('replay', p2, { scenario: 'baseline-pass' }))).watch.watchId;
      await runDurableObjectAlarm(stub); // flush the kick; nothing is due for 30 s
      const out = await runInDurableObject(stub, async (raw) => {
        const inst = raw as unknown as Inst;
        const hold = gate();
        let held = false;
        let calls = 0;
        const original = inst.engine;
        // Seam: the FIRST signing-key read (w1's re-check, after its collection) waits until released.
        inst.engine = (...a: unknown[]) => {
          const ctx = original.apply(inst, a);
          const keys = new Proxy(ctx.keys, {
            get(t, k) {
              if (k === 'signingKey') return async (now: number) => { if (calls++ === 0) { held = true; await hold.wait(); } return t.signingKey(now); };
              const v = Reflect.get(t, k, t) as unknown;
              return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
            },
          }) as KeyRing;
          return { ...ctx, keys };
        };
        try {
          inst.db.run('UPDATE watches SET next_check_at = 1 WHERE id = ?', w1);
          inst.db.run('UPDATE watches SET next_check_at = 2 WHERE id = ?', w2);
          const pass = inst.alarm(); // selects [w1, w2] as due at its start
          await until(() => held, "w1's re-check to reach signing");
          // the Challenge Lab injection on w2 commits while w1's re-check awaits
          const inj = (await (raw as unknown as Api).replayInject('replay', p2, w2, { change: 'LOWER_RESERVE' })) as RpcResult<{ assessment: Assessment }>;
          hold.open();
          await pass;
          // (columns, not the body: a Challenge Lab re-check that changed nothing stores only a compact record)
          const last = inst.db.first('SELECT id, revision, decision FROM assessments WHERE watch_id = ? ORDER BY revision DESC LIMIT 1', w2) as { id: string; revision: number; decision: string };
          return { inj, last };
        } finally {
          inst.engine = original;
        }
      });
      expect(out.inj.ok).toBe(true);
      const injected = out.inj.ok ? out.inj.value.assessment : null;
      expect(injected?.decision).toBe('BLOCK');
      // w2's re-check in the same pass ran AFTER the injection and used the injected parameters
      expect(out.last.id).not.toBe(injected?.assessmentId);
      expect(out.last.revision).toBe(injected!.subject.revision + 1);
      expect(out.last.decision, 'the re-check keeps the injected world').toBe('BLOCK');
      const st = await ok(api.getWatch('replay', p2, w2));
      expect(st.watch.currentDecision).toBe('BLOCK');
    } finally {
      await quiesce(stub);
      await quiesce(live.stub);
    }
  });

  it('a watch stopped while its re-check ran: the new receipt is revoked and every other active watch of the subject is told', async () => {
    const { stub, api } = fresh('stop-recheck');
    try {
      const p = await principal(api, '198.18.90.1');
      const i = intent();
      const a = (await ok(api.startWatch('live', p, { intent: i, durationSec: 600 }))).watch.watchId;
      const b = (await ok(api.startWatch('live', p, { intent: { ...i, requestId: `${i.requestId}_b` }, durationSec: 600 }))).watch.watchId; // same subject
      await runDurableObjectAlarm(stub);
      const out = await runInDurableObject(stub, async (raw) => {
        const inst = raw as unknown as Inst;
        const hold = gate();
        let held = false;
        const original = inst.engine;
        inst.engine = (...x: unknown[]) => {
          const ctx = original.apply(inst, x);
          return { ...ctx, fetch: async (u: string, init?: RequestInit) => { held = true; await hold.wait(); return ctx.fetch(u, init); } };
        };
        try {
          inst.db.run('UPDATE watches SET next_check_at = 0 WHERE id = ?', a);
          inst.db.run('UPDATE watches SET next_check_at = ? WHERE id = ?', Date.now() + 600_000, b);
          const pass = inst.alarm();
          await until(() => held, "watch A's re-check to be collecting");
          const stopped = (await (raw as unknown as Api).stopWatch('live', p, a)) as RpcResult<{ watch: WatchState }>;
          hold.open();
          await pass;
          const rid = (inst.db.first('SELECT current_receipt_id AS r FROM subjects s JOIN watches w ON w.subject_key = s.subject_key WHERE w.id = ?', a) as { r: string }).r;
          const evB = (inst.db.all('SELECT type, data FROM events WHERE watch_id = ? ORDER BY seq', b) as Array<{ type: string; data: string }>).map((e) => ({ type: e.type, data: JSON.parse(e.data) as WatchEvent['data'] }));
          const evA = (inst.db.all('SELECT type, data FROM events WHERE watch_id = ? ORDER BY seq', a) as Array<{ type: string; data: string }>).map((e) => ({ type: e.type, data: JSON.parse(e.data) as WatchEvent['data'] }));
          const rec = inst.db.first('SELECT revoked_at, revoked_reason FROM receipts WHERE id = ?', rid) as { revoked_at: number | null; revoked_reason: string | null };
          return { stopped, rid, evA, evB, rec };
        } finally {
          inst.engine = original;
        }
      });
      expect(out.stopped.ok && out.stopped.value.watch.lifecycle).toBe('STOPPED');
      // the re-check committed a new receipt after the stop; it is revoked at once ...
      expect(out.evB.some((e) => e.type === 'ASSESSMENT_ISSUED' && e.data.receiptId === out.rid && e.data.origin === 'OTHER_WATCH')).toBe(true);
      expect(out.rec).toMatchObject({ revoked_reason: 'WATCH_STOPPED' });
      expect(out.rec.revoked_at).not.toBeNull();
      // ... and the subject's other active watch is told, naming the stopped watch
      expect(out.evB.filter((e) => e.type === 'RECEIPT_REVOKED' && e.data.receiptId === out.rid).map((e) => e.data)).toEqual([{ receiptId: out.rid, reason: 'WATCH_STOPPED', byWatchId: a }]);
      expect(out.evA.filter((e) => e.type === 'RECEIPT_REVOKED' && e.data.receiptId === out.rid).map((e) => e.data)).toEqual([{ receiptId: out.rid, reason: 'STOPPED_DURING_RECHECK' }]);
      const st = await ok(api.getWatch('live', p, b));
      expect(st.watch).toMatchObject({ lifecycle: 'ACTIVE', currentReceiptId: out.rid, currentReceiptState: 'REVOKED', currentDecision: null });
      expect(st.currentReceipt).toBeNull();
    } finally {
      await quiesce(stub);
    }
  });
});
