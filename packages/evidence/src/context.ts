/** Shared request context: allowlist, limits and provider helpers built from EvidenceDeps. */
import { toRfc3339, type FactStatus, type ProviderCallRecord } from '@sentinel/contracts';
import {
  CG_API_KEY_HEADER,
  clampRetries,
  COINGECKO_PRO_HOST,
  DEFAULT_CG_MAX_BODY_BYTES,
  DEFAULT_RPC_MAX_BODY_BYTES,
  DEFAULT_TIMEOUT_MS,
  defaultRandom,
  defaultSleep,
  requestJson,
  type HttpEnv,
} from './http';
import { normalizeCgBaseUrl } from './coingecko';
import { httpFailureNote } from './solana';
import type { EvidenceDeps } from './types';

/** Upper bound for EvidenceDeps.limits.collectionBudgetMs. */
export const MAX_COLLECTION_BUDGET_MS = 120_000;

export interface EvidenceContext {
  env: HttpEnv;
  cgBase: string | null; // null => refused configuration
  apiKey: string | null;
  rpcUrl: string | null; // null => refused configuration
  rpcUrls: string[]; // validated ordered endpoints (primary first); empty => refused configuration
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

export function buildContext(deps: EvidenceDeps): EvidenceContext {
  const cgBase = normalizeCgBaseUrl(deps.coingecko.baseUrl);
  const host = rpcHost(deps.solana.rpcUrl);
  const allowed = new Set<string>([COINGECKO_PRO_HOST]);
  if (host !== null) allowed.add(host);
  const rpcUrls: string[] = host === null ? [] : [deps.solana.rpcUrl];
  for (const u of (deps.solana.fallbackRpcUrls ?? []).slice(0, 3)) {
    const h = rpcHost(u);
    if (h !== null && !rpcUrls.includes(u)) { rpcUrls.push(u); allowed.add(h); }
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
  return {
    env,
    cgBase,
    apiKey,
    rpcUrl: rpcUrls[0] ?? null,
    rpcUrls,
    cgMaxBody: cap !== undefined && cap > 0 ? cap : DEFAULT_CG_MAX_BODY_BYTES,
    rpcMaxBody: cap !== undefined && cap > 0 ? cap : DEFAULT_RPC_MAX_BODY_BYTES,
    iso: (ms) => toRfc3339(ms ?? deps.clock.now()),
  };
}

export type CgGetResult =
  | { ok: true; data: unknown; fetchedAtMs: number }
  | { ok: false; status: Exclude<FactStatus, 'OK' | 'STALE'>; note: string; fetchedAtMs: number | null };

/** GET a CoinGecko onchain resource. 404 => MISSING (not indexed), INVALID body => INVALID, else ERROR. */
export async function cgGet(ctx: EvidenceContext, route: string, url: string | null, calls: ProviderCallRecord[], exactNumbers = false): Promise<CgGetResult> {
  if (ctx.cgBase === null || url === null) {
    return { ok: false, status: 'ERROR', note: 'refused: CoinGecko base URL must be https://pro-api.coingecko.com/api/v3', fetchedAtMs: null };
  }
  const headers: Record<string, string> = { accept: 'application/json' };
  if (ctx.apiKey !== null) headers[CG_API_KEY_HEADER] = ctx.apiKey;
  const r = await requestJson(ctx.env, { provider: 'COINGECKO_REST', route, url, method: 'GET', headers, maxBodyBytes: ctx.cgMaxBody, exactNumbers }, calls);
  if (r.ok) return { ok: true, data: r.data, fetchedAtMs: r.fetchedAtMs };
  if (r.outcome === 'HTTP_ERROR' && r.httpStatus === 404) return { ok: false, status: 'MISSING', note: 'provider returned 404 (not indexed)', fetchedAtMs: r.fetchedAtMs };
  return { ok: false, status: r.outcome === 'INVALID' ? 'INVALID' : 'ERROR', note: httpFailureNote(r), fetchedAtMs: r.fetchedAtMs };
}
