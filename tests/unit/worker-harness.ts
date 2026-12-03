/**
 * FIXTURE harness (no network, no Durable Object runtime): runs the REAL worker engine (apps/worker/src/engine.ts), Store,
 * Db and KeyRing on an in-memory node:sqlite database shaped like the Durable Object SqlStorage API, against the evidence
 * package's synthetic fixture world (fake fetch, fixed clock). Used to drive interleavings that a Durable Object allows at
 * await points (an admin kill switch or a watch re-check arriving while an assessment awaits Workers AI).
 * Placeholders only: the CoinGecko key below is not a real key.
 */
import { DatabaseSync } from 'node:sqlite';
import { fixedClock, type BudgetGate, type FetchLike, type PolicyEvidence } from '@sentinel/contracts';
import { verifyForAction } from '@sentinel/client';
import { Db } from '../../apps/worker/src/db';
import { KILL_SWITCH_META, Store } from '../../apps/worker/src/store';
import { KeyRing } from '../../apps/worker/src/keys';
import { settings, type Env } from '../../apps/worker/src/env';
import { CoinGeckoPlan } from '../../apps/worker/src/cgplan';
import { currentPolicyHash, type EngineContext, type StreamObservation } from '../../apps/worker/src/engine';
import { baseWorld, MINT, NOW_MS, POOL_A, POOL_B, POOL_C, type FixturePool, type World } from '../../packages/evidence/test/fixtures/world';

export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export { MINT, NOW_MS, POOL_A, POOL_B, POOL_C };
export const INTENT = { chain: 'solana' as const, mint: MINT, side: 'ACQUIRE' as const, usdNotional: '250', policyId: 'demo-conservative-v1' as const };

/** SqlStorage + DurableObjectStorage look-alike over node:sqlite (one connection, synchronous, real transactions). */
export function memoryDb(): Db {
  const d = new DatabaseSync(':memory:');
  const sql = {
    exec(q: string, ...b: unknown[]) {
      const s = d.prepare(q);
      if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(q)) {
        const rows = s.all(...(b as never[])).map((r) => ({ ...(r as object) }));
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const r = s.run(...(b as never[]));
      return { toArray: () => [], rowsWritten: Number(r.changes) };
    },
  };
  const storage = {
    transactionSync<T>(fn: () => T): T {
      d.exec('BEGIN');
      try {
        const v = fn();
        d.exec('COMMIT');
        return v;
      } catch (e) {
        d.exec('ROLLBACK');
        throw e;
      }
    },
  };
  const db = new Db(sql as never, storage as never);
  db.migrate();
  return db;
}

/** A liquid USDC-paired fixture world: ALLOW under demo-conservative-v1 when nothing is wrong. */
export function usdcWorld(over: Partial<World> = {}, pools?: FixturePool[]): World {
  return baseWorld({
    pools: pools ?? [
      { address: POOL_A, base: MINT, quote: USDC, reserve: '500000', h1: { buys: 12, sells: 9 } },
      { address: POOL_B, base: MINT, quote: USDC, reserve: '200000', h1: { buys: 10, sells: 7 } },
    ],
    prices: { [POOL_A]: '1.2345', [POOL_B]: '1.2346', [POOL_C]: '1.2347' },
    tradeAgeSec: { [POOL_A]: 20, [POOL_B]: 22, [POOL_C]: 24 },
    ...over,
  });
}

/** The same world after the pool reserves collapsed below the policy minimum: BLOCK. */
export function collapsedWorld(): World {
  return usdcWorld({}, [
    { address: POOL_A, base: MINT, quote: USDC, reserve: '40000', h1: { buys: 12, sells: 9 } },
    { address: POOL_B, base: MINT, quote: USDC, reserve: '30000', h1: { buys: 10, sells: 7 } },
  ]);
}

export interface Shared {
  db: Db;
  store: Store;
  keys: KeyRing;
  env: Env;
  clock: ReturnType<typeof fixedClock>;
  killSwitch(on: boolean): void;
}

export function shared(env: Partial<Env> = {}): Shared {
  const db = memoryDb();
  const fullEnv = { SENTINEL_LIVE_ENABLED: 'true', COINGECKO_API_KEY: 'test-cg-key-not-real-0000', ...env } as Env;
  return {
    db, store: new Store(db, 'live'), keys: new KeyRing(db, 'live', undefined), env: fullEnv, clock: fixedClock(NOW_MS),
    killSwitch: (on) => db.setMeta(KILL_SWITCH_META, on ? '1' : '0'),
  };
}

/** EngineContext wired like SentinelCore.engine(): conditions() reads the persisted kill switch at call time. */
export function engineCtx(sh: Shared, fetch: FetchLike, budget: BudgetGate, stream: StreamObservation | null = null): EngineContext {
  const cfg = settings(sh.env, 'live');
  return {
    environment: 'live', settings: cfg, env: sh.env, store: sh.store, keys: sh.keys, budget: budget as unknown as EngineContext['budget'], clock: sh.clock, fetch,
    // the CoinGecko plan state lives in the shared database, as in the Durable Object (meta)
    cgPlan: new CoinGeckoPlan(sh.db, cfg.coingeckoPlan, () => sh.clock.now()),
    conditions: () => {
      const c: PolicyEvidence['conditions'] = [];
      if (sh.db.getMeta(KILL_SWITCH_META) === '1') c.push('KILL_SWITCH_ACTIVE');
      return c;
    },
    streamObservation: () => stream,
    aiEnabled: () => true,
  };
}

/** Inserts an ACTIVE watch row for (principal, intent) exactly as SentinelCore.createWatchRow does. */
export function insertWatch(sh: Shared, id: string, principal: string, subjectKey: string, intentHash: string, durationMs = 900_000): void {
  const now = sh.clock.now();
  sh.db.run(
    `INSERT INTO watches (id, principal, subject_key, intent, intent_hash, mint, lifecycle, created_at, expires_at, next_check_at, replay_state)
     VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, NULL)`,
    id, principal, subjectKey, JSON.stringify(INTENT), intentHash, MINT, now, now + durationMs, now + 30_000,
  );
}

/** The independent consumer (packages/client) against this harness's keyset and status, in process. */
export async function verify(sh: Shared, receipt: unknown, now: number) {
  const s = settings(sh.env, 'live');
  const ph = await currentPolicyHash();
  const inProcess = async (u: string): Promise<Response> => {
    const url = new URL(u);
    const j = (v: unknown, st = 200) => new Response(JSON.stringify(v), { status: st, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/.well-known/sentinel-keys.json') return j(await sh.keys.keyset(s.issuer, now));
    const m = /^\/api\/v1\/receipts\/([A-Za-z0-9_-]+)\/status$/.exec(url.pathname);
    if (m) { const st = sh.store.receiptStatus(m[1]!, now, ph); return st ? j(st) : j({ error: 'not found' }, 404); }
    return j({}, 404);
  };
  return verifyForAction(receipt, INTENT, {
    issuer: s.issuer, audience: s.audience, keysetUrl: `${s.origin}/.well-known/sentinel-keys.json`,
    statusUrl: (id) => `${s.origin}/api/v1/receipts/${id}/status`, fetch: inProcess as never, clock: { now: () => now },
    expectedPolicyHash: ph, maxTtlSec: 60,
  });
}

/** Waits (real time, bounded) until `cond` holds; the engine under test awaits real promises between steps. */
export async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2_000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
}
