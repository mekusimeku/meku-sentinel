import type { BudgetDenial, BudgetGate, BudgetPriority, BudgetReportOptions, ProviderCallRecord } from '@sentinel/contracts';
import type { Db } from './db';
import { DAY, MINUTE, consumeInTx, peek } from './counters';

type Provider = ProviderCallRecord['provider'];

export interface BudgetCaps {
  restMinute: number;
  restDaily: number;
  rpcMinute: number;
  aiDaily: number;
  wsDailyMessages: number;
}

/** Share of every cap that background work (watch rechecks) may use; the rest is reserved for interactive requests. */
export const BACKGROUND_SHARE = 0.8;

/**
 * Per-client-bucket share of the shared caps (ops review fix SECURITY-3). A bucket is the keyed hash of a guest session's
 * IPv6 /64 or IPv4 address (sessions.ts), so opening more sessions does not buy more budget. One bucket may use at most
 * this fraction of each daily cap (and of the CoinGecko REST minute cap); watch rechecks spend their owner's share.
 */
export const BUCKET_SHARE: Readonly<Partial<Record<Provider, { day: number; minute?: number }>>> = {
  WORKERS_AI: { day: 0.2 },
  COINGECKO_REST: { day: 0.2, minute: 0.5 },
};
/**
 * Per-network share (follow-up to SECURITY-3): all client buckets of one network (keyed IPv6 /48 or IPv4 /24, sessions.ts)
 * together may use at most this fraction of each daily cap (and of the CoinGecko REST minute cap), so several /64s of one
 * allocation cannot act as several clients. Applies on top of the per-bucket share.
 */
export const NETWORK_SHARE: Readonly<Partial<Record<Provider, { day: number; minute?: number }>>> = {
  WORKERS_AI: { day: 0.35 },
  COINGECKO_REST: { day: 0.35, minute: 0.75 },
};
/**
 * The last NEWCOMER_RESERVE of each shared daily cap is kept for buckets that have used less than NEWCOMER_UNITS today
 * (about one AI-assisted assessment, or three assessments' worth of CoinGecko calls), so heavy users cannot take it all.
 */
export const NEWCOMER_RESERVE = 0.2;
export const NEWCOMER_UNITS: Readonly<Partial<Record<Provider, number>>> = { WORKERS_AI: 4, COINGECKO_REST: 15 };

/**
 * Persisted budget gate used by EVERY provider path (REST incl. retries, RPC, AI, WebSocket accounting).
 * Counters live in Durable Object SQLite, so they survive restarts and deploys.
 */
export class SqlBudget implements BudgetGate {
  /**
   * `caps` may be a function, read at every reservation: the SentinelCore passes the caps of the EFFECTIVE CoinGecko plan
   * (cgplan.ts: REST caps clamped under Demo), so a plan detected mid-collection applies to the very next attempt. Every
   * share below (per bucket, per network, background, newcomer reserve) is taken of these effective caps.
   */
  constructor(
    private readonly db: Db,
    private readonly capsSource: BudgetCaps | (() => BudgetCaps),
    private readonly now: () => number,
    private readonly gate: (provider: Provider) => BudgetDenial | null, // kill switch, access ended, live disabled
    private readonly bucket: string | null = null,
    private readonly network: string | null = null,
  ) {}

  /** The caps in force now. */
  get caps(): BudgetCaps {
    return typeof this.capsSource === 'function' ? this.capsSource() : this.capsSource;
  }

  /**
   * Same shared counters and gate, plus the per-bucket share for `bucket` (see BUCKET_SHARE / NEWCOMER_RESERVE) and, when
   * `network` is given, the per-network share of all buckets of that network (NETWORK_SHARE).
   */
  forBucket(bucket: string, network: string | null = null): SqlBudget {
    return new SqlBudget(this.db, this.capsSource, this.now, this.gate, bucket, network);
  }

  private limits(provider: Provider): Array<{ key: string; cap: number; window: number }> {
    const caps = this.caps;
    switch (provider) {
      case 'COINGECKO_REST':
        return [
          { key: 'budget:cg_rest:minute', cap: caps.restMinute, window: MINUTE },
          { key: 'budget:cg_rest:day', cap: caps.restDaily, window: DAY },
        ];
      case 'SOLANA_RPC':
        return [{ key: 'budget:rpc:minute', cap: caps.rpcMinute, window: MINUTE }];
      case 'WORKERS_AI':
        return [{ key: 'budget:ai:day', cap: caps.aiDaily, window: DAY }];
      case 'COINGECKO_WS':
        return [{ key: 'budget:cg_ws:day', cap: caps.wsDailyMessages, window: DAY }];
    }
  }

  async reserve(provider: Provider, units: number, priority: BudgetPriority): Promise<{ ok: true } | { ok: false; reason: BudgetDenial }> {
    const g = this.gate(provider);
    if (g) return { ok: false, reason: g };
    if (!Number.isInteger(units) || units < 1 || units > 100) return { ok: false, reason: 'DISABLED' };
    const now = this.now();
    const c = this.db.first<{ open_until: number }>('SELECT open_until FROM circuits WHERE provider = ?', provider);
    if (c && c.open_until > now) return { ok: false, reason: 'CIRCUIT_OPEN' };
    const lims = this.limits(provider);
    const share = this.bucket === null ? undefined : BUCKET_SHARE[provider];
    const ok = this.db.tx(() => {
      const checks: Array<{ key: string; cap: number; window: number }> = [];
      let newcomer = true;
      if (share && this.bucket !== null) {
        for (const l of lims) {
          const frac = l.window === DAY ? share.day : share.minute;
          if (frac === undefined) continue;
          const key = `share:${provider}:${l.window === DAY ? 'day' : 'minute'}:${this.bucket}`;
          if (l.window === DAY) newcomer = peek(this.db, key, now, DAY) < (NEWCOMER_UNITS[provider] ?? 0);
          checks.push({ key, cap: Math.max(1, Math.floor(l.cap * frac)), window: l.window });
        }
      }
      const netShare = this.bucket === null || this.network === null ? undefined : NETWORK_SHARE[provider];
      if (netShare && this.network !== null) {
        for (const l of lims) {
          const frac = l.window === DAY ? netShare.day : netShare.minute;
          if (frac === undefined) continue;
          // `share:<provider>:<window>:net:<hash>`: also matched by the retention purge of ended share counters.
          checks.push({ key: `share:${provider}:${l.window === DAY ? 'day' : 'minute'}:net:${this.network}`, cap: Math.max(1, Math.floor(l.cap * frac)), window: l.window });
        }
      }
      for (const l of lims) {
        let cap = priority === 'background' ? Math.floor(l.cap * BACKGROUND_SHARE) : l.cap;
        if (share && l.window === DAY && !newcomer) cap = Math.min(cap, Math.floor(l.cap * (1 - NEWCOMER_RESERVE)));
        checks.push({ key: l.key, cap, window: l.window });
      }
      for (const c of checks) {
        if (peek(this.db, c.key, now, c.window) + units > c.cap) return c.window === DAY ? 'DAILY_CAP' : 'MINUTE_CAP';
      }
      for (const c of checks) consumeInTx(this.db, c.key, units, c.cap, now, c.window);
      return null;
    });
    return ok === null ? { ok: true } : { ok: false, reason: ok as BudgetDenial };
  }

  report(provider: Provider, outcome: ProviderCallRecord['outcome'], httpStatus: number | null, opts?: BudgetReportOptions): void {
    const now = this.now();
    if (outcome === 'OK') {
      const coreSuccess = opts?.health !== false && opts?.circuit !== false;
      if (coreSuccess) {
        this.db.run(
          `INSERT INTO circuits (provider, open_until, consecutive_failures, last_status, reason) VALUES (?, 0, 0, ?, NULL)
           ON CONFLICT(provider) DO UPDATE SET consecutive_failures = 0, last_status = excluded.last_status`,
          provider, httpStatus,
        );
        this.db.run(
          `INSERT INTO provider_health (provider, last_success_at, last_core_success_at, last_outcome) VALUES (?, ?, ?, 'OK')
           ON CONFLICT(provider) DO UPDATE SET last_success_at = excluded.last_success_at, last_core_success_at = excluded.last_core_success_at, last_outcome = 'OK'`,
          provider, now, now,
        );
      } else {
        // Non-core OK (e.g. getTokenLargestAccounts with health: false): update raw last_success_at without clearing
        // core health degradation or resetting the shared provider circuit.
        this.db.run(
          `INSERT INTO provider_health (provider, last_success_at, last_outcome) VALUES (?, ?, 'OK')
           ON CONFLICT(provider) DO UPDATE SET last_success_at = excluded.last_success_at, last_outcome = 'OK'`,
          provider, now,
        );
      }
      return;
    }
    if (outcome === 'BUDGET_DENIED' || outcome === 'CIRCUIT_OPEN' || outcome === 'DISABLED') return; // nothing was attempted
    const isRpcRefusal = provider === 'SOLANA_RPC' && (httpStatus === 403 || httpStatus === 429);
    // Core health failure: non-core heavy reads (opts.circuit === false / opts.health === false) and individual absorbed
    // RPC 403/429 failover refusals still record raw last_failure_at for observability, without bumping last_core_failure_at.
    // Callers pass { health: true } explicitly when a core RPC read fails across every configured endpoint with 403/429.
    const coreFailure = opts?.health === true || (opts?.health !== false && opts?.circuit !== false && !isRpcRefusal);
    if (coreFailure) {
      this.db.run(
        `INSERT INTO provider_health (provider, last_failure_at, last_core_failure_at, last_outcome) VALUES (?, ?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET last_failure_at = excluded.last_failure_at, last_core_failure_at = excluded.last_core_failure_at, last_outcome = excluded.last_outcome`,
        provider, now, now, outcome,
      );
    } else {
      this.db.run(
        `INSERT INTO provider_health (provider, last_failure_at, last_outcome) VALUES (?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET last_failure_at = excluded.last_failure_at, last_outcome = excluded.last_outcome`,
        provider, now, outcome,
      );
    }
    // An RPC endpoint refusing (403/429) is handled by ordered per-method failover; it must not trip the shared RPC circuit.
    if (isRpcRefusal) return;
    // A failure the caller marked as covered by other evidence (getTokenLargestAccounts: CoinGecko holders, policy C2) is
    // recorded above but never counts toward the shared circuit (hosted, 2026-12-03: overlapping heavy-read timeouts opened it).
    if (opts?.circuit === false) return;
    const row = this.db.first<{ consecutive_failures: number }>('SELECT consecutive_failures FROM circuits WHERE provider = ?', provider);
    const failures = (row?.consecutive_failures ?? 0) + 1;
    let openFor = 0;
    let reason: string | null = null;
    // invalid/expired CoinGecko credential: hard stop, no key fallback. (RPC 403s are endpoint refusals handled by ordered failover.)
    if ((httpStatus === 401 || httpStatus === 403) && provider === 'COINGECKO_REST') { openFor = 10 * MINUTE; reason = 'AUTH'; }
    else if (httpStatus === 429) { openFor = MINUTE; reason = 'RATE_LIMITED'; }
    else if (failures >= 3) { openFor = 30_000; reason = 'SUSTAINED_FAILURE'; }
    this.db.run(
      `INSERT INTO circuits (provider, open_until, consecutive_failures, last_status, reason) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET open_until = MAX(circuits.open_until, excluded.open_until), consecutive_failures = excluded.consecutive_failures,
       last_status = excluded.last_status, reason = COALESCE(excluded.reason, circuits.reason)`,
      provider, openFor ? now + openFor : 0, failures, httpStatus, reason,
    );
  }

  usage(): { restMinuteUsed: number; restDailyUsed: number; rpcMinuteUsed: number; aiDailyUsed: number; wsDailyMessages: number } {
    const now = this.now();
    return {
      restMinuteUsed: peek(this.db, 'budget:cg_rest:minute', now, MINUTE),
      restDailyUsed: peek(this.db, 'budget:cg_rest:day', now, DAY),
      rpcMinuteUsed: peek(this.db, 'budget:rpc:minute', now, MINUTE),
      aiDailyUsed: peek(this.db, 'budget:ai:day', now, DAY),
      wsDailyMessages: peek(this.db, 'budget:cg_ws:day', now, DAY),
    };
  }
}
