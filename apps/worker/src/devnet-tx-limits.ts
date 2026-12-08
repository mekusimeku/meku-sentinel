/**
 * Hourly limits of `POST /api/v1/tx-assessments` (each admitted assessment may spend devnet RPC calls: one genesis check and
 * one simulation, each repeated at most once after an HTTP 429).
 *
 * Kept free of Workers-runtime imports so the limits can be unit-tested with the real counters.
 */
import type { Principal } from './service';
import { ASSESSMENTS_PER_CLIENT_PER_HOUR, ASSESSMENTS_PER_NETWORK_PER_HOUR, ASSESSMENTS_PER_SESSION_PER_HOUR, bucketOf, networkOf } from './sessions';

export interface DevnetTxLimit {
  key: string;
  cap: number;
  message: string;
}

/**
 * Ceiling for ALL guest sessions together, per hour (defect S2-02). A guest session is free to create, and the per-session,
 * per-client and per-network caps multiply with the number of sessions and networks, so without one shared ceiling the
 * RPC allowance of the devnet provider key (D-07) could be spent by anonymous callers alone. Partner API keys are not
 * counted here: each key has its own admin-set hourly cap, and guests can never use up a partner's share.
 */
export const DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT = 120;
export const DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_MAX = 3600;
export const DEVNET_TX_GUEST_LIMIT_KEY = 'rl:devnet_tx:guests';

/**
 * `SENTINEL_DEVNET_TX_GUEST_PER_HOUR` (plain var): 0..3600 guest assessments per hour in total; `0` refuses guest sessions
 * on this route (API key required). Unset or malformed: the conservative default.
 */
export function resolveDevnetTxGuestCap(raw: string | undefined): number {
  if (typeof raw !== 'string') return DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT;
  const v = raw.trim();
  if (!/^\d{1,4}$/.test(v)) return DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT;
  return Math.min(DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_MAX, Number(v));
}

/** The hourly counters one devnet tx assessment must fit under (consumed all-or-nothing). */
export function devnetTxLimitsFor(p: Principal, guestCap: number): DevnetTxLimit[] {
  if (p.kind === 'api_key' && p.limits) {
    return [{ key: `rl:devnet_tx:${p.sessionId}`, cap: p.limits.assessmentsPerHour, message: 'API key devnet tx assessment quota reached' }];
  }
  return [
    { key: `rl:devnet_tx:${p.sessionId}`, cap: ASSESSMENTS_PER_SESSION_PER_HOUR, message: 'session devnet tx assessment quota reached' },
    { key: `rl:devnet_tx:cli:${bucketOf(p)}`, cap: ASSESSMENTS_PER_CLIENT_PER_HOUR, message: 'devnet tx assessment quota for this client address (IPv6 /64 or IPv4 address) reached' },
    { key: `rl:devnet_tx:net:${networkOf(p)}`, cap: ASSESSMENTS_PER_NETWORK_PER_HOUR, message: 'devnet tx assessment quota for this network (IPv6 /48 or IPv4 /24) reached' },
    { key: DEVNET_TX_GUEST_LIMIT_KEY, cap: guestCap, message: 'devnet tx assessment capacity for guest sessions reached; try again later or use an API key' },
  ];
}
