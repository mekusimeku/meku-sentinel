/**
 * CoinGecko API plan support: the paid plans (Basic, Analyst, Lite, Pro, ...) and the free Demo plan use different REST roots
 * and key headers, and CoinGecko rejects a key sent to the other plan's root with a documented 401 error code.
 *
 *  - paid:  https://pro-api.coingecko.com/api/v3 + header x-cg-pro-api-key   (https://docs.coingecko.com/reference/authentication)
 *  - Demo:  https://api.coingecko.com/api/v3     + header x-cg-demo-api-key  (https://docs.coingecko.com/demo/reference/authentication)
 *  - errors (https://docs.coingecko.com/docs/errors-and-rate-limits): 10002 API key missing; 10005 endpoint not on the plan;
 *    10010 a paid key must use pro-api.coingecko.com; 10011 a Demo key must use api.coingecko.com.
 *
 * cgRequest() performs one CoinGecko GET for a plan session. With the plan setting 'auto', an HTTP 401 (CoinGecko's status for a
 * missing or invalid key) carrying the wrong-root code (10011 at the paid root, 10010 at the Demo root) switches the session to
 * the other plan, tells the caller (onPlanDetected,
 * so it can persist the plan) and repeats that same request ONCE at the other root; the repeat is a new attempt that goes
 * through the budget gate like any other. At most one switch per request, never a loop. A fixed plan ('pro' / 'demo') never
 * switches: a wrong-root code is then reported as WRONG_KEY_TYPE. The key header is always the one bound to the root in use
 * (http.ts refuses any other combination), and the key never appears in a URL, route, record or note.
 */
import type { ProviderCallRecord } from '@sentinel/contracts';
import {
  CG_DEMO_KEY_HEADER,
  CG_PRO_KEY_HEADER,
  COINGECKO_DEMO_HOST,
  COINGECKO_PRO_HOST,
  requestJson,
  type HttpEnv,
  type HttpFailure,
  type HttpSuccess,
} from './http';
import { httpFailureNote } from './solana';

/** CoinGecko API plan family: 'pro' = any paid plan (Basic, Analyst, Lite, Pro, ...), 'demo' = the free Demo plan. */
export type CgPlan = 'pro' | 'demo';
/** Configured plan: 'auto' (default) detects the key type from CoinGecko's own error codes; 'pro' / 'demo' fix it. */
export type CgPlanSetting = 'auto' | CgPlan;

export interface CgEndpoint {
  host: string;
  root: string;
  header: string;
}

export const CG_ENDPOINTS: Readonly<Record<CgPlan, CgEndpoint>> = {
  pro: { host: COINGECKO_PRO_HOST, root: `https://${COINGECKO_PRO_HOST}/api/v3`, header: CG_PRO_KEY_HEADER },
  demo: { host: COINGECKO_DEMO_HOST, root: `https://${COINGECKO_DEMO_HOST}/api/v3`, header: CG_DEMO_KEY_HEADER },
};

/** Documented CoinGecko error codes SENTINEL acts on (https://docs.coingecko.com/docs/errors-and-rate-limits). */
export const CG_ERROR = {
  API_KEY_MISSING: 10002,
  PLAN_RESTRICTED: 10005,
  /** Invalid API key: wrong key type, a paid (Pro) key must use pro-api.coingecko.com. */
  PRO_KEY_NEEDS_PRO_ROOT: 10010,
  /** Invalid API key: wrong key type, a Demo key must use api.coingecko.com. */
  DEMO_KEY_NEEDS_DEMO_ROOT: 10011,
} as const;

/** The code a root answers when the key belongs to the other plan: the paid root says 10011, the Demo root 10010. */
export const WRONG_ROOT_CODE: Readonly<Record<CgPlan, number>> = { pro: CG_ERROR.DEMO_KEY_NEEDS_DEMO_ROOT, demo: CG_ERROR.PRO_KEY_NEEDS_PRO_ROOT };

/** Any value other than 'pro' or 'demo' (including unset) means 'auto'. */
export function parseCgPlanSetting(v: unknown): CgPlanSetting {
  return v === 'pro' || v === 'demo' ? v : 'auto';
}

export const otherCgPlan = (p: CgPlan): CgPlan => (p === 'pro' ? 'demo' : 'pro');

/** The plan whose root `base` is (a normalized root), or null. */
export function cgPlanOfBase(base: string | null): CgPlan | null {
  if (base === CG_ENDPOINTS.pro.root) return 'pro';
  if (base === CG_ENDPOINTS.demo.root) return 'demo';
  return null;
}

/** The path after either CoinGecko root (e.g. '/onchain/networks/solana/tokens/...'), or null when `url` is under neither. */
export function cgPathOf(url: string): string | null {
  for (const ep of [CG_ENDPOINTS.pro, CG_ENDPOINTS.demo]) {
    if (url.startsWith(`${ep.root}/`)) return url.slice(ep.root.length);
  }
  return null;
}

/** Why CoinGecko refused a key: KEY_REJECTED (missing or invalid key) or WRONG_KEY_TYPE (key of the other plan). */
export type CgAuthReason = 'KEY_REJECTED' | 'WRONG_KEY_TYPE';
export interface CgAuthFailure {
  reason: CgAuthReason;
  /** CoinGecko's numeric error code, when the body carried one. */
  errorCode: number | null;
  /** Plan (root) the refused request was sent to. */
  plan: CgPlan;
}

/** Mutable plan state shared by the requests of one evidence collection (or one Worker-side read). */
export interface CgSession {
  /** Effective plan; switched in place (auto only) when CoinGecko says the key belongs to the other plan. */
  plan: CgPlan;
  readonly auto: boolean;
  readonly apiKey: string | null;
  readonly onPlanDetected?: (plan: CgPlan) => void;
  readonly onAuthFailure?: (f: CgAuthFailure) => void;
}

export function cgSession(o: {
  setting?: CgPlanSetting;
  /** Starting plan under 'auto' (e.g. the plan detected earlier); default 'pro'. Ignored for a fixed plan. */
  start?: CgPlan | null;
  apiKey: string | null;
  onPlanDetected?: (plan: CgPlan) => void;
  onAuthFailure?: (f: CgAuthFailure) => void;
}): CgSession {
  const setting = parseCgPlanSetting(o.setting);
  const s: CgSession = {
    plan: setting === 'auto' ? (o.start ?? 'pro') : setting,
    auto: setting === 'auto',
    apiKey: o.apiKey,
    ...(o.onPlanDetected ? { onPlanDetected: o.onPlanDetected } : {}),
    ...(o.onAuthFailure ? { onAuthFailure: o.onAuthFailure } : {}),
  };
  return s;
}

export interface CgRequest {
  /** Fixed route template, e.g. 'GET /onchain/networks/solana/tokens/{mint}'; the call record adds ' [<host>]'. */
  route: string;
  /** Path under the root, e.g. '/onchain/networks/solana/tokens/<mint>?include=top_pools'. */
  path: string;
  maxBodyBytes: number;
  exactNumbers?: boolean;
  timeoutMs?: number;
}

/** How CoinGecko refused a request: the two auth reasons, or PLAN_RESTRICTED (10005, endpoint not on the plan). */
export type CgRefusal = CgAuthReason | 'PLAN_RESTRICTED';
export type CgResult = (HttpSuccess & { host: string }) | (HttpFailure & { host: string; refusal?: CgRefusal });

/** Call-record label: the route template plus the CoinGecko host the call was for (never a URL, query or key). */
export function cgRouteLabel(route: string, host: string): string {
  return `${route} [${host}]`;
}

/**
 * One CoinGecko REST GET under the session's plan (see the module comment). Every attempt, the plan-switch repeat included,
 * reserves budget first and produces a call record naming the host.
 */
export async function cgRequest(env: HttpEnv, s: CgSession, req: CgRequest, calls: ProviderCallRecord[]): Promise<CgResult> {
  let switched = false;
  for (;;) {
    const plan = s.plan;
    const ep = CG_ENDPOINTS[plan];
    const switchCode = s.auto && !switched && s.apiKey !== null ? WRONG_ROOT_CODE[plan] : null;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (s.apiKey !== null) headers[ep.header] = s.apiKey;
    const r = await requestJson(
      env,
      {
        provider: 'COINGECKO_REST',
        route: cgRouteLabel(req.route, ep.host),
        url: `${ep.root}${req.path}`,
        method: 'GET',
        headers,
        maxBodyBytes: req.maxBodyBytes,
        ...(req.exactNumbers ? { exactNumbers: true } : {}),
        ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
        readProviderErrorCode: true,
        // Handled here, so they open no circuit: 10005 (either status) and, when a switch is still possible, the wrong-root
        // code on 401 only. A 403 carrying 10010/10011 is not a documented plan-switch signal: it is a key refusal (circuit).
        unreportedErrors: [
          { status: 401, code: CG_ERROR.PLAN_RESTRICTED },
          { status: 403, code: CG_ERROR.PLAN_RESTRICTED },
          ...(switchCode === null ? [] : [{ status: 401 as const, code: switchCode }]),
        ],
      },
      calls,
    );
    if (r.ok) return { ...r, host: ep.host };
    if (r.outcome !== 'HTTP_ERROR' || (r.httpStatus !== 401 && r.httpStatus !== 403)) return { ...r, host: ep.host };
    const code = r.providerErrorCode ?? null;
    if (switchCode !== null && r.httpStatus === 401 && code === switchCode) {
      // The key belongs to the other plan. Switch (once), let the caller persist it, and repeat this request there.
      switched = true;
      const next = otherCgPlan(plan);
      if (s.plan !== next) {
        s.plan = next;
        s.onPlanDetected?.(next);
      }
      continue;
    }
    if (code === CG_ERROR.PLAN_RESTRICTED) return { ...r, host: ep.host, refusal: 'PLAN_RESTRICTED' };
    const reason: CgAuthReason = code === CG_ERROR.PRO_KEY_NEEDS_PRO_ROOT || code === CG_ERROR.DEMO_KEY_NEEDS_DEMO_ROOT ? 'WRONG_KEY_TYPE' : 'KEY_REJECTED';
    s.onAuthFailure?.({ reason, errorCode: code, plan });
    return { ...r, host: ep.host, refusal: reason };
  }
}

const REFUSAL_TEXT: Record<CgRefusal, string> = {
  KEY_REJECTED: 'CoinGecko API key missing or rejected',
  WRONG_KEY_TYPE: 'CoinGecko API key type does not match the plan in use (COINGECKO_API_PLAN)',
  PLAN_RESTRICTED: 'endpoint not included in this CoinGecko API plan',
};

/**
 * Server-generated failure note: for a 401/403 the status, CoinGecko's numeric error code, the host and the cause
 * (e.g. 'HTTP 401 (CoinGecko error 10002) from pro-api.coingecko.com: CoinGecko API key missing or rejected'); otherwise the
 * shared transport note. Never provider text.
 */
export function cgFailureNote(r: HttpFailure & { host: string; refusal?: CgRefusal }): string {
  if (r.outcome === 'HTTP_ERROR' && (r.httpStatus === 401 || r.httpStatus === 403)) {
    const code = r.providerErrorCode !== undefined ? ` (CoinGecko error ${r.providerErrorCode})` : '';
    return `HTTP ${r.httpStatus}${code} from ${r.host}: ${REFUSAL_TEXT[r.refusal ?? 'KEY_REJECTED']}`;
  }
  return httpFailureNote(r);
}
