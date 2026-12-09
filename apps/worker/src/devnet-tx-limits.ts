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
 * on this route (API key required). Unset (undefined or whitespace-empty): the conservative default (120).
 * R-03: any present-but-malformed value fails closed (`0`), so an operator attempt to close guests (`off`, `00000`, `-0`, etc.)
 * never opens the route at 120.
 */
export function resolveDevnetTxGuestCap(raw: string | undefined): number {
  if (raw === undefined) return DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT;
  if (typeof raw !== 'string') return 0;
  const v = raw.trim();
  if (v.length === 0) return DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT;
  if (!/^(?:0|[1-9]\d{0,3})$/.test(v)) return 0;
  return Math.min(DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_MAX, Number(v));
}

/**
 * R-01: per-network share inside the guest ceiling (IPv4 /24 or IPv6 /48). At most 25% of `guestCap` (minimum 1 when
 * `guestCap >= 1`, capped by `ASSESSMENTS_PER_NETWORK_PER_HOUR`), so no single /24 or /48 can monopolize the shared guest ceiling.
 */
export function devnetTxGuestNetworkCap(guestCap: number): number {
  if (!Number.isSafeInteger(guestCap) || guestCap <= 0) return 0;
  return Math.min(ASSESSMENTS_PER_NETWORK_PER_HOUR, Math.max(1, Math.floor(guestCap / 4)));
}

const GUEST_CAPACITY_MESSAGE = 'devnet tx assessment capacity for guest sessions reached; try again later or use an API key';

/** The hourly counters one full devnet tx assessment (including outbound RPC) must fit under (consumed all-or-nothing). */
export function devnetTxLimitsFor(p: Principal, guestCap: number): DevnetTxLimit[] {
  if (p.kind === 'api_key' && p.limits) {
    return [{ key: `rl:devnet_tx:${p.sessionId}`, cap: p.limits.assessmentsPerHour, message: 'API key devnet tx assessment quota reached' }];
  }
  const netCap = devnetTxGuestNetworkCap(guestCap);
  return [
    { key: `rl:devnet_tx:${p.sessionId}`, cap: ASSESSMENTS_PER_SESSION_PER_HOUR, message: 'session devnet tx assessment quota reached' },
    { key: `rl:devnet_tx:cli:${bucketOf(p)}`, cap: ASSESSMENTS_PER_CLIENT_PER_HOUR, message: 'devnet tx assessment quota for this client address (IPv6 /64 or IPv4 address) reached' },
    // Keep DEVNET_TX_GUEST_LIMIT_KEY before network when guestCap === 0 so `0` reports the guest-capacity refusal directly.
    ...(guestCap <= 0 ? [{ key: DEVNET_TX_GUEST_LIMIT_KEY, cap: 0, message: GUEST_CAPACITY_MESSAGE }] : []),
    { key: `rl:devnet_tx:net:${networkOf(p)}`, cap: netCap, message: 'devnet tx assessment quota for this network (IPv6 /48 or IPv4 /24) reached' },
    ...(guestCap > 0 ? [{ key: DEVNET_TX_GUEST_LIMIT_KEY, cap: guestCap, message: GUEST_CAPACITY_MESSAGE }] : []),
  ];
}

/**
 * R-01: entry limits checked BEFORE local policy pre-checks. Partner API keys consume their 1 assessment unit here;
 * guest sessions check their per-session, per-client, and per-prefix (/24 or /48) caps here (and refuse immediately if `guestCap === 0`),
 * while the shared `rl:devnet_tx:guests` provider-call ceiling is charged only in `devnetTxRpcLimitsFor` right before outbound RPC.
 */
export function devnetTxEntryLimitsFor(p: Principal, guestCap: number): DevnetTxLimit[] {
  if (p.kind === 'api_key' && p.limits) {
    return devnetTxLimitsFor(p, guestCap);
  }
  if (guestCap <= 0) {
    return [{ key: DEVNET_TX_GUEST_LIMIT_KEY, cap: 0, message: GUEST_CAPACITY_MESSAGE }];
  }
  return [
    { key: `rl:devnet_tx:${p.sessionId}`, cap: ASSESSMENTS_PER_SESSION_PER_HOUR, message: 'session devnet tx assessment quota reached' },
    { key: `rl:devnet_tx:cli:${bucketOf(p)}`, cap: ASSESSMENTS_PER_CLIENT_PER_HOUR, message: 'devnet tx assessment quota for this client address (IPv6 /64 or IPv4 address) reached' },
    { key: `rl:devnet_tx:net:${networkOf(p)}`, cap: devnetTxGuestNetworkCap(guestCap), message: 'devnet tx assessment quota for this network (IPv6 /48 or IPv4 /24) reached' },
  ];
}

/** R-01: shared guest provider-call ceiling, consumed only when the route is about to call the Devnet RPC provider. */
export function devnetTxRpcLimitsFor(p: Principal, guestCap: number): DevnetTxLimit[] {
  if (p.kind === 'api_key' && p.limits) return [];
  return [{ key: DEVNET_TX_GUEST_LIMIT_KEY, cap: Math.max(0, guestCap), message: GUEST_CAPACITY_MESSAGE }];
}
