/** Shared request context: allowlist, limits and provider helpers built from EvidenceDeps. */
import { toRfc3339, type FactStatus, type ProviderCallRecord } from '@sentinel/contracts';
import {
  clampRetries,
  COINGECKO_DEMO_HOST,
  COINGECKO_PRO_HOST,
  DEFAULT_CG_MAX_BODY_BYTES,
  DEFAULT_RPC_MAX_BODY_BYTES,
  DEFAULT_TIMEOUT_MS,
  defaultRandom,
  defaultSleep,
  type HttpEnv,
} from './http';
import { normalizeCgBaseUrl } from './coingecko';
import { cgFailureNote, cgPathOf, cgPlanOfBase, cgRequest, cgSession, CG_ENDPOINTS, type CgSession } from './cgplan';
import type { EvidenceDeps } from './types';

/** Upper bound for EvidenceDeps.limits.collectionBudgetMs. */
export const MAX_COLLECTION_BUDGET_MS = 120_000;

export interface EvidenceContext {
  env: HttpEnv;
  cgBase: string | null; // null => refused configuration
  apiKey: string | null;
  /** CoinGecko plan state shared by this collection's requests (one switch per request at most, see cgplan.ts). */
  cg: CgSession;
  rpcUrl: string | null; // null => refused configuration
  rpcUrls: string[]; // validated ordered endpoints (primary first); empty => refused configuration
  /** Optional negative-cache map (fallback URL -> cooldown expiry ms) supplied by long-lived callers. */
  rpcFallbackCooldown?: Map<string, number>;
  cgMaxBody: number;
  rpcMaxBody: number;
  iso(ms?: number | null): string;
}

function rpcHost(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function rpcUrlKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return url.replace(/\/+$/, '');
  }
}

export function buildContext(deps: EvidenceDeps): EvidenceContext {
  const cgBase = normalizeCgBaseUrl(deps.coingecko.baseUrl);
  const host = rpcHost(deps.solana.rpcUrl);
  // Both CoinGecko REST hosts: the paid-plan root and the Demo root. The key header is bound to its host in requestJson.
  const allowed = new Set<string>([COINGECKO_PRO_HOST, COINGECKO_DEMO_HOST]);
  if (host !== null) allowed.add(host);
  const rpcUrls: string[] = host === null ? [] : [deps.solana.rpcUrl];
  const seenRpc = new Set<string>(rpcUrls.map(rpcUrlKey));
  for (const u of (deps.solana.fallbackRpcUrls ?? []).slice(0, 3)) {
    const h = rpcHost(u);
    const k = rpcUrlKey(u);
    if (h !== null && !seenRpc.has(k)) { seenRpc.add(k); rpcUrls.push(u); allowed.add(h); }
  }
  const timeoutMs = deps.limits?.timeoutMs !== undefined && deps.limits.timeoutMs > 0 ? Math.min(deps.limits.timeoutMs, 60_000) : DEFAULT_TIMEOUT_MS;
  const budgetMs = deps.limits?.collectionBudgetMs;
  // Infinity (or any value above the cap) means the documented maximum, never "no deadline".
  const deadlineAtMs = typeof budgetMs === 'number' && budgetMs > 0 && !Number.isNaN(budgetMs) ? deps.clock.now() + Math.min(budgetMs, MAX_COLLECTION_BUDGET_MS) : null;
  const cap = deps.limits?.maxBodyBytes;
  const env: HttpEnv = {
    fetch: deps.fetch,
    clock: deps.clock,
    budget: deps.budget,
    priority: deps.priority,
    allowedHosts: allowed,
    timeoutMs,
    maxRetries: clampRetries(deps.limits?.maxRetries),
    sleep: deps.runtime?.sleep ?? defaultSleep,
    random: deps.runtime?.random ?? defaultRandom,
    deadlineAtMs,
  };
  const apiKey = typeof deps.coingecko.apiKey === 'string' && deps.coingecko.apiKey.length > 0 && !/[\r\n]/.test(deps.coingecko.apiKey) ? deps.coingecko.apiKey : null;
  const cg = cgSession({
    setting: deps.coingecko.plan,
    start: cgPlanOfBase(cgBase),
    apiKey,
    ...(deps.coingecko.onPlanDetected ? { onPlanDetected: deps.coingecko.onPlanDetected } : {}),
    ...(deps.coingecko.onAuthFailure ? { onAuthFailure: deps.coingecko.onAuthFailure } : {}),
  });
  return {
    env,
    cgBase,
    apiKey,
    cg,
    rpcUrl: rpcUrls[0] ?? null,
    rpcUrls,
    ...(deps.solana.fallbackCooldown ? { rpcFallbackCooldown: deps.solana.fallbackCooldown } : {}),
    cgMaxBody: cap !== undefined && cap > 0 ? cap : DEFAULT_CG_MAX_BODY_BYTES,
    rpcMaxBody: cap !== undefined && cap > 0 ? cap : DEFAULT_RPC_MAX_BODY_BYTES,
    iso: (ms) => toRfc3339(ms ?? deps.clock.now()),
  };
}

export type CgGetResult =
  | { ok: true; data: unknown; fetchedAtMs: number }
  | { ok: false; status: Exclude<FactStatus, 'OK' | 'STALE'>; note: string; fetchedAtMs: number | null };

/**
 * GET a CoinGecko onchain resource. 404 => MISSING (not indexed), INVALID body => INVALID, else ERROR.
 * `url` is built on ctx.cgBase; the request goes to the root of the session's CURRENT plan (cgplan.ts), so a plan detected by
 * a concurrent request of this collection applies at once.
 */
export async function cgGet(ctx: EvidenceContext, route: string, url: string | null, calls: ProviderCallRecord[], exactNumbers = false): Promise<CgGetResult> {
  const path = url === null ? null : cgPathOf(url);
  if (ctx.cgBase === null || path === null) {
    return { ok: false, status: 'ERROR', note: `refused: CoinGecko base URL must be ${CG_ENDPOINTS.pro.root} or ${CG_ENDPOINTS.demo.root}`, fetchedAtMs: null };
  }
  const r = await cgRequest(ctx.env, ctx.cg, { route, path, maxBodyBytes: ctx.cgMaxBody, exactNumbers }, calls);
  if (r.ok) return { ok: true, data: r.data, fetchedAtMs: r.fetchedAtMs };
  if (r.outcome === 'HTTP_ERROR' && r.httpStatus === 404) return { ok: false, status: 'MISSING', note: 'provider returned 404 (not indexed)', fetchedAtMs: r.fetchedAtMs };
  return { ok: false, status: r.outcome === 'INVALID' ? 'INVALID' : 'ERROR', note: cgFailureNote(r), fetchedAtMs: r.fetchedAtMs };
}
