import { parseRfc3339, type Environment } from '@sentinel/contracts';
import { parseCgPlanSetting, type CgPlanSetting } from '@sentinel/evidence';

export interface Env {
  SENTINEL_CORE: DurableObjectNamespace;
  DEPLOY_STAGING?: KVNamespace; // content-addressed deploy relay (scripts/deploy); optional
  AI?: { run(model: string, input: unknown): Promise<unknown> };
  // plain vars (wrangler vars / deploy metadata)
  BUILD_SHA?: string;
  SENTINEL_PUBLIC_ORIGIN?: string; // e.g. https://meku-sentinel.mekusi-team.workers.dev
  SENTINEL_AUDIENCE?: string;
  SENTINEL_LIVE_ENABLED?: string; // 'true' to allow live provider calls
  SENTINEL_ACCESS_ENDS_AT?: string; // RFC3339 end of sponsored CoinGecko API access, or explicit 'none' for a Founder-owned key
  /** 'auto' (default: detected from CoinGecko's error codes) | 'pro' (any paid plan) | 'demo'; anything else means 'auto'. */
  COINGECKO_API_PLAN?: string;
  COINGECKO_REST_DAILY_CAP?: string;
  COINGECKO_REST_RPM_CAP?: string;
  COINGECKO_WS_URL?: string;
  COINGECKO_WS_ENABLED?: string; // 'false' disables the WebSocket stream only (operator switch); default enabled
  SOLANA_RPC_URL?: string;
  SOLANA_RPC_FALLBACK_URLS?: string; // comma-separated, tried in order after SOLANA_RPC_URL
  SOLANA_RPC_RPM_CAP?: string;
  SENTINEL_MAX_WATCHES?: string;
  SENTINEL_STORAGE_GUARD_MB?: string; // live Durable Object storage guard (MB); default 4096
  SENTINEL_REPLAY_STORAGE_GUARD_MB?: string; // Challenge Lab Durable Object storage guard (MB); default 1024
  AI_PROVIDER_MODEL?: string;
  AI_DAILY_CALL_CAP?: string;
  // secrets (never logged, never returned)
  COINGECKO_API_KEY?: string;
  SENTINEL_SIGNING_KEY?: string; // optional private JWK JSON for the live issuer
  SENTINEL_ADMIN_TOKEN?: string;
  // additive (Operation Eternal WS-3A / V35 / V37): Solana devnet serialized tx assessment config (strictly isolated from mainnet)
  /** Optional dedicated encrypted secret RPC URL (`https://devnet.helius-rpc.com/?api-key=...`) taking highest precedence over plain `SOLANA_DEVNET_RPC_URL`. */
  SOLANA_DEVNET_EXEC_RPC_URL?: string;
  SOLANA_DEVNET_RPC_URL?: string;
  /** Optional comma-separated ordered list of Solana Devnet HTTPS RPC endpoints for multi-provider failover (strictly Devnet-only). */
  SOLANA_DEVNET_RPC_URLS?: string;
  /** Optional bounded per-URL verified Devnet genesis cache TTL in ms (0..300000; default 0 uncached). */
  SENTINEL_DEVNET_GENESIS_CACHE_TTL_MS?: string;
  SENTINEL_DEVNET_TX_POLICY_REVISION?: string;
  SENTINEL_DEVNET_STOP_EPOCH?: string;
  /** Least-privilege bearer secret (`sntsync_<43 base64url>`) for monotonic devnet STOP-epoch sync from NEURA #2500. */
  SENTINEL_DEVNET_STOP_SYNC_TOKEN?: string;
  /**
   * SECRET (D-07; `wrangler secret put` or the dashboard's encrypted secret field, never a wrangler var): a free-tier
   * provider key for the devnet RPC gateway. Optional: without it the gateway is called keyless, as before. It is sent
   * as one request header only to the exact https host of SOLANA_DEVNET_RPC_URL, never on a redirect, and is never
   * logged, returned, signed into a receipt or placed in an error. Changing SOLANA_DEVNET_RPC_URL to another provider
   * re-binds the key to that host: remove or replace this secret first.
   */
  SOLANA_DEVNET_RPC_API_KEY?: string;
  /** Plain var, not a secret: the header name the provider expects for that key (default `x-api-key`). */
  SOLANA_DEVNET_RPC_API_KEY_HEADER?: string;
  /**
   * Plain var: devnet tx assessments per hour for ALL guest sessions together (0..3600, default 120; `0` = API key
   * required). Bounds the devnet RPC calls anonymous callers can cause; partner API keys keep their own per-key cap.
   */
  SENTINEL_DEVNET_TX_GUEST_PER_HOUR?: string;
}

export interface Settings {
  environment: Environment;
  origin: string;
  issuer: string;
  audience: string;
  buildSha: string;
  liveEnabled: boolean;
  /** Epoch ms when sponsored CoinGecko API access ends, or null when explicitly disabled via SENTINEL_ACCESS_ENDS_AT="none". */
  accessEndsAtMs: number | null;
  restDailyCap: number;
  restRpmCap: number;
  rpcRpmCap: number;
  aiDailyCap: number;
  maxWatches: number;
  maxWatchesPerSession: number;
  /**
   * Storage guard (release review SECURITY-MISSED, medium): above this many bytes of this environment's Durable Object storage,
   * new interactive assessments, watch starts and Lab injections are refused (503 BUDGET_EXHAUSTED) until the retention purge
   * frees space. Far below Cloudflare's 10 GB per-object limit, so sessions, keys, receipt status and re-checks keep working.
   */
  storageGuardBytes: number;
  /** COINGECKO_API_PLAN: the configured plan; the effective plan (auto: detected and stored) is in cgplan.ts. */
  coingeckoPlan: CgPlanSetting;
  coingeckoWsUrl: string;
  solanaRpcUrl: string;
  solanaRpcFallbacks: string[];
  aiModel: string;
  hasCoingeckoKey: boolean;
  hasAi: boolean;
  wsEnabled: boolean;
}

const int = (v: string | undefined, d: number, min: number, max: number) => {
  const n = v && /^\d{1,9}$/.test(v) ? Number(v) : d;
  return Math.min(max, Math.max(min, n));
};

// Optional ?api-key= for keyed providers (e.g. a free Helius account) — set SOLANA_RPC_URL as a Worker SECRET in that case.
const RPC_URL_RE = /^https:\/\/[a-z0-9.-]+(\/[A-Za-z0-9/_-]*)?(\?api-key=[A-Za-z0-9-]{8,128})?$/;

export const DEFAULT_ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';

/** Canonical key for RPC URL deduplication (lowercase host + strip trailing path slashes, preserving query). */
function rpcUrlKey(u: string): string {
  try {
    const p = new URL(u);
    return `${p.protocol}//${p.hostname.toLowerCase()}${p.pathname.replace(/\/+$/, '')}${p.search}`;
  } catch {
    return u.replace(/\/+$/, '');
  }
}

export function settings(env: Env, environment: Environment): Settings {
  const origin = (env.SENTINEL_PUBLIC_ORIGIN && /^https:\/\/[a-z0-9.-]+$/.test(env.SENTINEL_PUBLIC_ORIGIN) ? env.SENTINEL_PUBLIC_ORIGIN : DEFAULT_ORIGIN);
  const rawEnds = env.SENTINEL_ACCESS_ENDS_AT?.trim();
  const defaultEndsMs = Date.parse('2026-12-31T23:59:59Z');
  const accessEndsAtMs =
    rawEnds && rawEnds.toLowerCase() === 'none'
      ? null
      : (() => {
          const parsed = rawEnds ? parseRfc3339(rawEnds) : null;
          return parsed !== null ? parsed : defaultEndsMs;
        })();
  // PublicNode first: the Solana Foundation public endpoint answers HTTP 403 to Cloudflare Workers egress (hosted probe
  // 2026-12-02T13:27Z). Every endpoint must prove mainnet via getGenesisHash before any mint data is read from it.
  const solanaRpcUrl = env.SOLANA_RPC_URL && RPC_URL_RE.test(env.SOLANA_RPC_URL) ? env.SOLANA_RPC_URL : 'https://solana-rpc.publicnode.com';
  const seenRpc = new Set<string>([rpcUrlKey(solanaRpcUrl)]);
  const solanaRpcFallbacks: string[] = [];
  for (const raw of (env.SOLANA_RPC_FALLBACK_URLS ?? 'https://solana.api.onfinality.io/public,https://endpoints.omniatech.io/v1/sol/mainnet/public,https://api.mainnet-beta.solana.com').split(',')) {
    const u = raw.trim();
    if (!RPC_URL_RE.test(u)) continue;
    const k = rpcUrlKey(u);
    if (seenRpc.has(k)) continue;
    seenRpc.add(k);
    solanaRpcFallbacks.push(u);
    if (solanaRpcFallbacks.length >= 3) break;
  }
  return {
    environment,
    origin,
    issuer: environment === 'live' ? origin : `${origin}/replay`,
    audience: env.SENTINEL_AUDIENCE && /^[a-z0-9:._-]{1,64}$/.test(env.SENTINEL_AUDIENCE) ? env.SENTINEL_AUDIENCE : 'sentinel-consumer-v1',
    buildSha: env.BUILD_SHA && /^[0-9a-f]{7,40}$/.test(env.BUILD_SHA) ? env.BUILD_SHA : 'unknown',
    liveEnabled: env.SENTINEL_LIVE_ENABLED === 'true',
    accessEndsAtMs,
    restDailyCap: int(env.COINGECKO_REST_DAILY_CAP, 5000, 0, 20000),
    restRpmCap: int(env.COINGECKO_REST_RPM_CAP, 60, 0, 400),
    rpcRpmCap: int(env.SOLANA_RPC_RPM_CAP, 120, 0, 600),
    aiDailyCap: int(env.AI_DAILY_CALL_CAP, 50, 0, 53), // 53 x ~157 Neurons (pessimistic worst case, 800-token cap) = ~8,300 < 10,000/day free allocation
    maxWatches: int(env.SENTINEL_MAX_WATCHES, 10, 0, 25),
    maxWatchesPerSession: 2,
    storageGuardBytes: (environment === 'live' ? int(env.SENTINEL_STORAGE_GUARD_MB, 4096, 64, 8192) : int(env.SENTINEL_REPLAY_STORAGE_GUARD_MB, 1024, 64, 8192)) * 1024 * 1024,
    coingeckoPlan: parseCgPlanSetting(env.COINGECKO_API_PLAN),
    coingeckoWsUrl: env.COINGECKO_WS_URL && /^https:\/\/stream\.coingecko\.com\/[A-Za-z0-9/_-]*$/.test(env.COINGECKO_WS_URL) ? env.COINGECKO_WS_URL : 'https://stream.coingecko.com/v1',
    solanaRpcUrl,
    solanaRpcFallbacks,
    aiModel: env.AI_PROVIDER_MODEL && /^@cf\/[a-z0-9._/-]{3,80}$/.test(env.AI_PROVIDER_MODEL) ? env.AI_PROVIDER_MODEL : '@cf/openai/gpt-oss-20b',
    hasCoingeckoKey: typeof env.COINGECKO_API_KEY === 'string' && env.COINGECKO_API_KEY.length >= 8,
    hasAi: !!env.AI && typeof env.AI.run === 'function',
    wsEnabled: env.COINGECKO_WS_ENABLED !== 'false',
  };
}
