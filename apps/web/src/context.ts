import type { Environment, FetchLike, NormalizedIntent, PolicyConfig, SignedReceipt } from '@sentinel/contracts';
import type { Api } from './api';
import type { ServerClock } from './clock';
import type { Health } from './guards';
import { verifyReceiptInBrowser, type VerificationReport } from './verify';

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
  /** Most recent assessment per watch id seen in this tab (GET /watches does not return it). */
  watchAssessments: Map<string, import('@sentinel/contracts').Assessment>;
}

/** Runs the independent browser consumer for a receipt, pinned to the published policy and TTL. */
export async function runConsumer(ctx: AppCtx, receipt: SignedReceipt, intent: NormalizedIntent, env: Environment, consumer: string): Promise<VerificationReport> {
  const pol = await ctx.policy();
  return verifyReceiptInBrowser(receipt, {
    consumer,
    environment: env,
    keysetUrl: ctx.api.keysetPath(env),
    statusUrl: ctx.api.statusPath(env),
    expectedIssuer: null,
    expectedAudience: null,
    expectedPolicyHash: pol?.hash ?? null,
    expectedIntent: intent,
    maxTtlSec: pol?.config.receiptTtlSec ?? null,
    maxClockSkewSec: pol?.config.maxClockSkewSec ?? 0,
    requireAllow: true,
    fetch: ctx.fetch,
    clock: ctx.clock,
  });
}
