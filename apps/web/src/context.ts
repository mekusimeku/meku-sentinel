import { isSolanaAddress, policyHash, POLICY_ID, type Assessment, type Environment, type FetchLike, type NormalizedIntent, type PolicyConfig, type SignedReceipt } from '@sentinel/contracts';
import type { Api } from './api';
import type { ServerClock } from './clock';
import type { StorageLike } from './dom';
import { USD_RE } from './format';
import type { Health } from './guards';
import { lazy } from './lazy';
import type { BrowserVerifierConfig, VerificationReport } from './verify';

export interface AppCtx {
  api: Api;
  clock: ServerClock;
  fetch: FetchLike;
  origin: string;
  /** Published policy (config + hash), cached; null when unavailable. */
  policy(): Promise<{ config: PolicyConfig; hash: string } | null>;
  health(): Health | null;
  refreshHealth(): Promise<void>;
  navigate(hash: string): void;
  /** Watches started from this tab: the intent the user submitted and the opening assessment. */
  watches: WatchMemory;
}

/**
 * Local trust pins of the browser consumer. The server's published policy is used only when its
 * hash recomputes locally, and its TTL and clock skew are clamped by constants it cannot raise.
 */
export const PIN = { audience: 'sentinel-consumer-v1', maxTtlSec: 900, maxClockSkewSec: 30 } as const;

export type ConsumerPins = Pick<BrowserVerifierConfig, 'expectedIssuer' | 'expectedAudience' | 'expectedPolicyHash' | 'maxTtlSec' | 'maxClockSkewSec'>;

export async function consumerPins(origin: string, env: Environment, pol: { config: PolicyConfig; hash: string } | null): Promise<ConsumerPins> {
  let ok = false;
  try {
    ok = pol !== null && (await policyHash(pol.config)) === pol.hash;
  } catch {
    ok = false;
  }
  const clamp = (v: number, max: number): number => (Number.isSafeInteger(v) ? Math.max(0, Math.min(v, max)) : 0);
  return {
    // Over https the issuer is pinned to this page's own origin; local http development falls back to the keyset's issuer.
    expectedIssuer: /^https:\/\/[^/]+$/.test(origin) ? (env === 'live' ? origin : `${origin}/replay`) : null,
    expectedAudience: PIN.audience,
    expectedPolicyHash: ok ? pol!.hash : null,
    maxTtlSec: ok ? clamp(pol!.config.receiptTtlSec, PIN.maxTtlSec) : null,
    maxClockSkewSec: ok ? clamp(pol!.config.maxClockSkewSec, PIN.maxClockSkewSec) : 0,
  };
}

/**
 * Runs the independent browser consumer for a receipt. `intent` must be the intent this page
 * submitted and `env` the environment of the screen — never values taken from the response.
 */
export async function runConsumer(ctx: AppCtx, receipt: SignedReceipt, intent: NormalizedIntent | null, env: Environment, consumer: string): Promise<VerificationReport> {
  const [{ verifyReceiptInBrowser }, pol] = await Promise.all([lazy('verify', () => import('./verify')), ctx.policy()]);
  return verifyReceiptInBrowser(receipt, {
    consumer,
    environment: env,
    keysetUrl: ctx.api.keysetPath(env),
    statusUrl: ctx.api.statusPath(env),
    ...(await consumerPins(ctx.origin, env, pol)),
    expectedIntent: intent,
    requireAllow: true,
    fetch: ctx.fetch,
    clock: ctx.clock,
  });
}

const WATCH_KEY = 'sentinel.watchIntents.v1';

/** Intents submitted from this tab per watch id (kept in sessionStorage so a reload can still verify). */
export class WatchMemory {
  private readonly intents = new Map<string, NormalizedIntent>();
  readonly assessments = new Map<string, Assessment>();
  constructor(private readonly store: StorageLike | null) {
    try {
      const raw = store?.getItem(WATCH_KEY);
      const o = raw && raw.length < 16_384 ? (JSON.parse(raw) as Record<string, { mint?: unknown; usd?: unknown }>) : {};
      for (const [id, v] of Object.entries(o)) {
        if (/^[A-Za-z0-9_-]{8,128}$/.test(id) && isSolanaAddress(v.mint) && typeof v.usd === 'string' && USD_RE.test(v.usd)) {
          this.intents.set(id, { chain: 'solana', mint: v.mint as string, side: 'ACQUIRE', usdNotional: v.usd, policyId: POLICY_ID });
        }
      }
    } catch {
      /* unreadable storage: start empty */
    }
  }
  intent(id: string): NormalizedIntent | null {
    return this.intents.get(id) ?? null;
  }
  remember(id: string, intent: NormalizedIntent, a: Assessment): void {
    this.intents.set(id, intent);
    this.assessments.set(id, a);
    const keep = [...this.intents].slice(-20);
    try {
      this.store?.setItem(WATCH_KEY, JSON.stringify(Object.fromEntries(keep.map(([k, v]) => [k, { mint: v.mint, usd: v.usdNotional }]))));
    } catch {
      /* storage unavailable: memory only */
    }
  }
}
