/**
 * CoinGecko plan state of one environment's Durable Object (CoinGecko plan support, 2026-12-03).
 *
 * COINGECKO_API_PLAN 'pro' / 'demo' fixes the plan (source 'config'). Under 'auto' (default) the effective plan is the one last
 * detected and stored in meta (source 'detected': evidence collection saw CoinGecko's wrong-key-type code and switched, see
 * packages/evidence/src/cgplan.ts), else 'pro' (source 'default': the sponsor key is a paid Analyst key).
 *
 * The Demo plan has 10,000 call credits a month and 100 calls a minute (CoinGecko docs/pricing), so the REST caps are clamped
 * while the effective plan is 'demo': DEMO_REST_CAPS (300 a day ~ 10,000 / 31 days with margin; 30 a minute). Only the numeric
 * CoinGecko error code and a coarse reason are ever stored; never the provider's message text or anything key-like.
 */
import type { CgAuthFailure, CgAuthReason, CgPlan, CgPlanSetting } from '@sentinel/evidence';
import type { Db } from './db';

export type CgPlanSource = 'config' | 'detected' | 'default';
/** meta key: plan detected under 'auto' ('pro' | 'demo'). */
export const CG_PLAN_META = 'coingecko_plan_detected';
/** meta key: last CoinGecko key refusal, JSON { at, reason, code }. */
export const CG_AUTH_META = 'coingecko_auth_failure';
/** REST caps while the effective plan is Demo (each a ceiling on the configured cap). */
export const DEMO_REST_CAPS = { minute: 30, day: 300 } as const;

export interface CgAuthRecord {
  at: number;
  reason: CgAuthReason;
  code: number | null;
}

/** What the engine needs: the effective plan now, and where to report a detected plan or a refused key. */
export interface CgPlanPort {
  current(): { plan: CgPlan; source: CgPlanSource };
  detected(plan: CgPlan): void;
  authFailed(f: CgAuthFailure): void;
}

export class CoinGeckoPlan implements CgPlanPort {
  /** When this object was built: once per Durable Object instance (SentinelCore.init()). */
  private readonly startedAt: number;

  constructor(
    private readonly db: Db,
    private readonly setting: CgPlanSetting,
    private readonly now: () => number,
  ) {
    this.startedAt = now();
  }

  current(): { plan: CgPlan; source: CgPlanSource } {
    if (this.setting !== 'auto') return { plan: this.setting, source: 'config' };
    const d = this.db.getMeta(CG_PLAN_META);
    if (d === 'pro' || d === 'demo') return { plan: d, source: 'detected' };
    return { plan: 'pro', source: 'default' };
  }

  /**
   * Whether the key is known to be good for its plan, so it may be used outside REST (the WebSocket, paid plans only; the plan
   * itself is checked separately). Yes only once CoinGecko REST has accepted the key in this instance (`lastRestSuccessAt`,
   * provider_health, at or after this object's start) and no key refusal (KEY_REJECTED / WRONG_KEY_TYPE) is as new as that
   * success; the same rule for every COINGECKO_API_PLAN setting. Before that the type is unknown: a paid key never causes a
   * detection, a stored detection may predate a key change (changing a Worker secret deploys a new version, which starts new
   * Durable Object instances), and a pinned plan may not match the installed key (round-3 review: COINGECKO_API_PLAN=pro with a
   * Demo key). So a Demo key, or a key CoinGecko has refused, is never sent to the stream as a paid-plan key.
   */
  keyConfirmed(lastRestSuccessAt: number | null): boolean {
    if (lastRestSuccessAt === null || lastRestSuccessAt < this.startedAt) return false;
    const refusal = this.lastAuthFailure();
    return refusal === null || refusal.at < lastRestSuccessAt; // a refusal wins a tie, as in health's restReason
  }

  /** Persists a plan detected under 'auto' (a fixed plan never changes). */
  detected(plan: CgPlan): void {
    if (this.setting !== 'auto') return;
    if (this.db.getMeta(CG_PLAN_META) !== plan) this.db.setMeta(CG_PLAN_META, plan);
  }

  authFailed(f: CgAuthFailure): void {
    const code = typeof f.errorCode === 'number' && Number.isSafeInteger(f.errorCode) ? f.errorCode : null;
    const rec: CgAuthRecord = { at: this.now(), reason: f.reason === 'WRONG_KEY_TYPE' ? 'WRONG_KEY_TYPE' : 'KEY_REJECTED', code };
    this.db.setMeta(CG_AUTH_META, JSON.stringify(rec));
  }

  lastAuthFailure(): CgAuthRecord | null {
    let v: unknown;
    try {
      v = JSON.parse(this.db.getMeta(CG_AUTH_META) ?? 'null');
    } catch {
      return null;
    }
    if (typeof v !== 'object' || v === null) return null;
    const r = v as Record<string, unknown>;
    if (typeof r.at !== 'number' || (r.reason !== 'KEY_REJECTED' && r.reason !== 'WRONG_KEY_TYPE')) return null;
    return { at: r.at, reason: r.reason, code: typeof r.code === 'number' ? r.code : null };
  }
}

/** REST caps for the effective plan: the configured caps, clamped to DEMO_REST_CAPS under Demo. */
export function effectiveRestCaps(restMinute: number, restDaily: number, plan: CgPlan): { restMinute: number; restDaily: number } {
  return plan === 'demo'
    ? { restMinute: Math.min(restMinute, DEMO_REST_CAPS.minute), restDaily: Math.min(restDaily, DEMO_REST_CAPS.day) }
    : { restMinute, restDaily };
}
