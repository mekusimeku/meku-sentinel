/**
 * Pool eligibility and selection (pure; no I/O). Applied to the normalized top-pools snapshot:
 *
 *  1. Counterpart: when the policy publishes `eligibleCounterpartMints`, only pools pairing the intent mint with one of
 *     those assets are eligible. A pool against an obscure counterpart can report an inflated USD reserve through that
 *     counterpart's own (manipulable) price.
 *  2. Activity: a pool whose snapshot reports zero buys AND zero sells in the last hour is inactive. Inactive pools are
 *     never used as the primary or secondary price pool while an active eligible pool exists. Missing counters are not
 *     treated as inactivity (the provider reports them for every pool; staleness is still judged by policy).
 *  3. Selection: greatest provider reserve among the active eligible pools (ties by address); the runner-up is the
 *     cross-check pool. Pools are never summed.
 *
 * Fallbacks, both of which can never support an ALLOW:
 *  - INACTIVE_ONLY: every eligible pool with a positive reserve is inactive. The largest is reported for its reserve
 *    only (a small reserve can still BLOCK); no trade price or candle is taken from it, so the required primary price is
 *    MISSING.
 *  - ZERO_RESERVE: no eligible pool reports a positive reserve; the best eligible zero-reserve pool is reported so
 *    policy blocks on reserve.
 */
import type { TokenSnapshot } from './coingecko';
import type { PoolCandidate } from './types';

export type PoolSelectionMode = 'ACTIVE' | 'INACTIVE_ONLY' | 'ZERO_RESERVE' | 'NONE';

export interface PoolPlan {
  mode: PoolSelectionMode;
  /** Pool reported in the `pool` evidence field (null => MISSING). */
  selected: PoolCandidate | null;
  /** Second active eligible pool for the price cross-check (ACTIVE mode only). */
  secondary: PoolCandidate | null;
  /** Whether trade prices / candles may be taken from `selected` (false for an inactive pool). */
  pricesFromSelected: boolean;
  /** Active eligible pools, reserve desc then address asc (=> EvidenceBundle.pools). */
  usable: PoolCandidate[];
  /** Positive-reserve pools excluded because their counterpart is not an eligible counterpart asset. */
  excludedCounterpart: PoolCandidate[];
  /** Eligible-counterpart, positive-reserve pools with zero buys and zero sells in the last hour. */
  inactive: PoolCandidate[];
}

/** True only when the provider snapshot reports exactly zero buys and zero sells in the last hour. */
export function isInactiveH1(p: PoolCandidate): boolean {
  const a = p.activity;
  return a !== undefined && a.buysH1 === 0 && a.sellsH1 === 0;
}

export function planPools(snapshot: Pick<TokenSnapshot, 'pools' | 'zeroReservePools'>, eligibleCounterpartMints: readonly string[] | undefined): PoolPlan {
  const allowed = new Set(eligibleCounterpartMints ?? []);
  const counterpartOk = (p: PoolCandidate): boolean => allowed.size === 0 || allowed.has(p.counterpartMint);
  const excludedCounterpart = snapshot.pools.filter((p) => !counterpartOk(p));
  const eligible = snapshot.pools.filter(counterpartOk);
  const inactive = eligible.filter(isInactiveH1);
  const usable = eligible.filter((p) => !isInactiveH1(p));
  const base = { usable, excludedCounterpart, inactive };
  if (usable.length > 0) {
    return { ...base, mode: 'ACTIVE', selected: usable[0] as PoolCandidate, secondary: usable[1] ?? null, pricesFromSelected: true };
  }
  if (inactive.length > 0) {
    return { ...base, mode: 'INACTIVE_ONLY', selected: inactive[0] as PoolCandidate, secondary: null, pricesFromSelected: false };
  }
  const zero = snapshot.zeroReservePools.find(counterpartOk) ?? null;
  if (zero !== null) return { ...base, mode: 'ZERO_RESERVE', selected: zero, secondary: null, pricesFromSelected: true };
  return { ...base, mode: 'NONE', selected: null, secondary: null, pricesFromSelected: false };
}

/** Bounded, deterministic explanation lines for excluded pools (addresses only; never provider text). */
export function describeExcluded(pools: readonly PoolCandidate[], what: (p: PoolCandidate) => string, max = 8): string[] {
  const lines = pools.slice(0, max).map((p) => `${p.address}: ${what(p)}`);
  if (pools.length > max) lines.push(`and ${pools.length - max} more`);
  return lines;
}
