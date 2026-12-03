/**
 * FIXTURE helper (synthetic): a CoinGecko authentication simulator in front of the fixture world, answering like CoinGecko's
 * documented authentication (https://docs.coingecko.com/docs/errors-and-rate-limits): each root accepts only its own key header,
 * a key of the other plan type gets 401 with error 10011 (Demo key at pro-api) or 10010 (paid key at api), no key gets 10002,
 * an endpoint outside the plan gets 403 with 10005. Error bodies are synthetic, in the documented
 * {"status":{"error_code":...,"error_message":...}} shape. Records header NAMES only, never values.
 */
import type { FetchLike } from '@sentinel/contracts';
import type { CgPlan } from '@sentinel/evidence';
import type { FakeEnv } from './world';

export const CG_PRO = 'pro-api.coingecko.com';
export const CG_DEMO = 'api.coingecko.com';
/** Synthetic provider message text: must never reach a note, record or fact. */
export const SIM_MESSAGE = 'provider-message-text-must-not-leak';
const PRO = CG_PRO;
const DEMO = CG_DEMO;
const SECRET_MESSAGE = SIM_MESSAGE;

export interface Seen { host: string; path: string; headers: string[]; status: number }

/** CoinGecko auth simulator in front of the fixture world (which serves pro-api paths). */
/**
 * opts.wrongKeyStatus: the HTTP status of the wrong-key-type refusals (10010 / 10011); default 401, as documented. 403 is an
 * undocumented variant used to pin that only a 401 switches plans.
 */
export function cgSim(f: FakeEnv, keyType: CgPlan | 'invalid', opts: { restrictedPath?: RegExp; demoAlsoRefuses?: boolean; wrongKeyStatus?: 401 | 403 } = {}): { fetch: FetchLike; seen: Seen[] } {
  const wrongKey = opts.wrongKeyStatus ?? 401;
  const seen: Seen[] = [];
  const err = (status: number, code: number): Response =>
    new Response(JSON.stringify({ status: { error_code: code, error_message: SECRET_MESSAGE } }), { status, headers: { 'content-type': 'application/json' } });
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.hostname !== PRO && u.hostname !== DEMO) return f.fetch(url, init);
    const h = new Headers(init?.headers);
    const names: string[] = [];
    h.forEach((_v, k) => { if (k.startsWith('x-cg-')) names.push(k); });
    const rec: Seen = { host: u.hostname, path: u.pathname, headers: names.sort(), status: 200 };
    seen.push(rec);
    const pro = h.get('x-cg-pro-api-key');
    const demo = h.get('x-cg-demo-api-key');
    let res: Response | null = null;
    if (u.hostname === PRO) {
      if (pro === null || demo !== null) res = err(401, 10002);
      else if (keyType === 'invalid') res = err(401, 10002);
      else if (keyType === 'demo') res = err(wrongKey, 10011);
    } else {
      if (demo === null || pro !== null) res = err(401, 10002);
      else if (keyType === 'invalid') res = err(401, 10002);
      else if (keyType === 'pro' || opts.demoAlsoRefuses) res = err(wrongKey, 10010);
    }
    if (res === null && opts.restrictedPath?.test(u.pathname)) res = err(403, 10005);
    if (res !== null) { rec.status = res.status; return res; }
    // Served by the fixture world (which only knows the pro-api host), with the key header stripped.
    return f.fetch(`https://${PRO}${u.pathname}${u.search}`, { ...init, headers: { accept: 'application/json' } });
  };
  return { fetch, seen };
}

