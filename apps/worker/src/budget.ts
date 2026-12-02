import type { BudgetDenial, BudgetGate, BudgetPriority, ProviderCallRecord } from '@sentinel/contracts';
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
 * Persisted budget gate used by EVERY provider path (REST incl. retries, RPC, AI, WebSocket accounting).
 * Counters live in Durable Object SQLite, so they survive restarts and deploys.
 */
export class SqlBudget implements BudgetGate {
  constructor(
    private readonly db: Db,
    private readonly caps: BudgetCaps,
    private readonly now: () => number,
    private readonly gate: (provider: Provider) => BudgetDenial | null, // kill switch, access ended, live disabled
  ) {}

  private limits(provider: Provider): Array<{ key: string; cap: number; window: number }> {
    switch (provider) {
      case 'COINGECKO_REST':
        return [
          { key: 'budget:cg_rest:minute', cap: this.caps.restMinute, window: MINUTE },
          { key: 'budget:cg_rest:day', cap: this.caps.restDaily, window: DAY },
        ];
      case 'SOLANA_RPC':
        return [{ key: 'budget:rpc:minute', cap: this.caps.rpcMinute, window: MINUTE }];
      case 'WORKERS_AI':
        return [{ key: 'budget:ai:day', cap: this.caps.aiDaily, window: DAY }];
      case 'COINGECKO_WS':
        return [{ key: 'budget:cg_ws:day', cap: this.caps.wsDailyMessages, window: DAY }];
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
    const ok = this.db.tx(() => {
      for (const l of lims) {
        const cap = priority === 'background' ? Math.floor(l.cap * BACKGROUND_SHARE) : l.cap;
        if (peek(this.db, l.key, now, l.window) + units > cap) return l.window === DAY ? 'DAILY_CAP' : 'MINUTE_CAP';
      }
      for (const l of lims) consumeInTx(this.db, l.key, units, l.cap, now, l.window);
      return null;
    });
    return ok === null ? { ok: true } : { ok: false, reason: ok as BudgetDenial };
  }

  report(provider: Provider, outcome: ProviderCallRecord['outcome'], httpStatus: number | null): void {
    const now = this.now();
    if (outcome === 'OK') {
      this.db.run(
        `INSERT INTO circuits (provider, open_until, consecutive_failures, last_status, reason) VALUES (?, 0, 0, ?, NULL)
         ON CONFLICT(provider) DO UPDATE SET consecutive_failures = 0, last_status = excluded.last_status`,
        provider, httpStatus,
      );
      this.db.run(
        `INSERT INTO provider_health (provider, last_success_at, last_outcome) VALUES (?, ?, 'OK')
         ON CONFLICT(provider) DO UPDATE SET last_success_at = excluded.last_success_at, last_outcome = 'OK'`,
        provider, now,
      );
      return;
    }
    if (outcome === 'BUDGET_DENIED' || outcome === 'CIRCUIT_OPEN' || outcome === 'DISABLED') return; // nothing was attempted
    this.db.run(
      `INSERT INTO provider_health (provider, last_failure_at, last_outcome) VALUES (?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET last_failure_at = excluded.last_failure_at, last_outcome = excluded.last_outcome`,
      provider, now, outcome,
    );
    // An RPC endpoint refusing (403/429) is handled by ordered per-method failover; it must not trip the shared RPC circuit.
    if (provider === 'SOLANA_RPC' && (httpStatus === 403 || httpStatus === 429)) return;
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
