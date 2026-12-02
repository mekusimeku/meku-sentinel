/**
 * Exact threshold boundaries (equality passes; strictly beyond violates), computed with exact rationals.
 * Environment: unit — real evaluatePolicy over SYNTHETIC evidence; no network.
 */
import { describe, expect, it } from 'vitest';
import type { PolicyEvidence } from '@sentinel/contracts';
import { NOW, actionable, ago, has, iso, metric, run } from './helpers';

describe('pool reserve minimum (reserve < 50000 blocks)', () => {
  it('49999.99 => BLOCK RESERVE_BELOW_MINIMUM', () => {
    const r = run({ overrides: { reserveUsd: '49999.99' } });
    expect(r.decision).toBe('BLOCK');
    expect(actionable(r)).toEqual(['RESERVE_BELOW_MINIMUM']);
  });
  it('50000 => ALLOW', () => {
    const r = run({ overrides: { reserveUsd: '50000' } });
    expect(r.decision).toBe('ALLOW');
  });
  it('0 is a verified insufficient reserve, with no exposure metric', () => {
    const r = run({ overrides: { reserveUsd: '0' } });
    expect(actionable(r)).toEqual(['RESERVE_BELOW_MINIMUM']);
    expect(metric(r, 'exposureRatio').status).toBe('UNAVAILABLE');
  });
  it('provider formats with trailing .0 and exponents are exact', () => {
    expect(run({ overrides: { reserveUsd: '50000.0' } }).decision).toBe('ALLOW');
    expect(run({ overrides: { reserveUsd: '5e4' } }).decision).toBe('ALLOW');
    expect(run({ overrides: { reserveUsd: '4.999999e4' } }).decision).toBe('BLOCK');
    // ~96-char provider decimal (synthetic, shaped like live CoinGecko onchain reserves)
    const long = `50000.${'0'.repeat(89)}1`;
    expect(long.length).toBeGreaterThan(90);
    expect(run({ overrides: { reserveUsd: long } }).decision).toBe('ALLOW');
  });
});

describe('notional cap (notional > 10000 blocks)', () => {
  it('10000 => ALLOW', () => {
    expect(run({ notional: '10000', overrides: { reserveUsd: '3000000' } }).decision).toBe('ALLOW');
  });
  it('10000.01 => BLOCK NOTIONAL_ABOVE_CAP only', () => {
    const r = run({ notional: '10000.01', overrides: { reserveUsd: '3000000' } });
    expect(r.decision).toBe('BLOCK');
    expect(actionable(r)).toEqual(['NOTIONAL_ABOVE_CAP']);
    expect(r.reasons[0]?.field).toBe('intent');
  });
});

describe('exposure ratio (notional / reserve > 0.005 blocks)', () => {
  it('exactly 0.005 passes (250 / 50000 and 10000 / 2000000)', () => {
    const a = run({ notional: '250', overrides: { reserveUsd: '50000' } });
    expect(a.decision).toBe('ALLOW');
    expect(metric(a, 'exposureRatio')).toMatchObject({ value: '0.005', approximate: false, status: 'OK', threshold: '0.005', comparator: '>' });
    expect(run({ notional: '10000', overrides: { reserveUsd: '2000000' } }).decision).toBe('ALLOW');
  });
  it('250.000001 / 50000 => BLOCK EXPOSURE_ABOVE_MAXIMUM', () => {
    const r = run({ notional: '250.000001', overrides: { reserveUsd: '50000' } });
    expect(r.decision).toBe('BLOCK');
    expect(actionable(r)).toEqual(['EXPOSURE_ABOVE_MAXIMUM']);
    expect(metric(r, 'exposureRatio')).toMatchObject({ value: '0.00500000002', status: 'VIOLATION' });
  });
  it('non-terminating ratios are rendered 12dp half-even and marked approximate', () => {
    const r = run({ notional: '100', overrides: { reserveUsd: '3000000' } });
    expect(metric(r, 'exposureRatio')).toMatchObject({ value: '0.000033333333', approximate: true, status: 'OK' });
  });
  it('label says it is not price impact or executable liquidity', () => {
    expect(metric(run(), 'exposureRatio').label).toContain('notional / reported pool reserve (not price impact or executable liquidity)');
  });
});

describe('price divergence (> 0.05 reviews)', () => {
  it('0.05 => ALLOW', () => {
    const r = run({ overrides: { priceDivergence: '0.05' } });
    expect(r.decision).toBe('ALLOW');
    expect(metric(r, 'priceDivergence')).toMatchObject({ value: '0.05', status: 'OK' });
  });
  it.each(['0.050001', '0.0500000000000000001'])('%s => REVIEW PRICE_DIVERGENCE_ABOVE_MAXIMUM', (d) => {
    const r = run({ overrides: { priceDivergence: d } });
    expect(r.decision).toBe('REVIEW');
    expect(actionable(r)).toEqual(['PRICE_DIVERGENCE_ABOVE_MAXIMUM']);
  });
  it('SINGLE_PROVIDER_FAMILY is always disclosed when both CoinGecko prices are used', () => {
    expect(has(run(), 'SINGLE_PROVIDER_FAMILY', 'priceSecondary')).toBe(true);
  });
});

describe('5-minute return (> 0.15 reviews; unavailable is informational)', () => {
  const ret = (closeNow: string, close5m = '2') => run({ mutate: (e) => Object.assign(e.return5m.value!, { closeNow, close5m }) });
  it('+0.15 and -0.15 pass', () => {
    expect(ret('2.3').decision).toBe('ALLOW');
    expect(metric(ret('2.3'), 'absReturn5m').value).toBe('0.15');
    expect(ret('1.7').decision).toBe('ALLOW');
  });
  it('+0.150001 and -0.150001 review', () => {
    for (const c of ['2.300002', '1.699998']) {
      const r = ret(c);
      expect(r.decision).toBe('REVIEW');
      expect(actionable(r)).toEqual(['RETURN_5M_ABOVE_MAXIMUM']);
    }
  });
  it('missing or mistimed return is INFO only', () => {
    const missing = run({ mutate: (e) => Object.assign(e.return5m, { status: 'MISSING', value: null }) });
    expect(missing.decision).toBe('ALLOW');
    expect(has(missing, 'RETURN_5M_UNAVAILABLE')).toBe(true);
    const old = run({ mutate: (e) => Object.assign(e.return5m.value!, { tNow: ago(181), t5m: ago(481) }) });
    expect(old.decision).toBe('ALLOW');
    expect(has(old, 'RETURN_5M_UNAVAILABLE')).toBe(true);
    const edge = run({ mutate: (e) => Object.assign(e.return5m.value!, { tNow: ago(180), t5m: ago(660) }) });
    expect(has(edge, 'RETURN_5M_UNAVAILABLE')).toBe(false);
    const span = run({ mutate: (e) => Object.assign(e.return5m.value!, { tNow: ago(60), t5m: ago(541) }) });
    expect(has(span, 'RETURN_5M_UNAVAILABLE')).toBe(true);
  });
});

describe('top token account share (> 0.75 reviews)', () => {
  const share = (amounts: string[]) => run({ mutate: (e) => void (e.topAccounts.value!.rawAmounts = amounts) });
  it('0.75 => ALLOW', () => {
    const r = share(['500000000000000', '250000000000000']);
    expect(r.decision).toBe('ALLOW');
    expect(metric(r, 'topAccountShare')).toMatchObject({ value: '0.75', status: 'OK' });
    expect(metric(r, 'topAccountShare').label).toContain('top token accounts (not owners)');
  });
  it('0.750001 => REVIEW TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM', () => {
    const r = share(['750001000000000']);
    expect(r.decision).toBe('REVIEW');
    expect(actionable(r)).toEqual(['TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM']);
  });
  it('share exactly 1 is valid evidence (REVIEW for concentration); supply + 1 raw unit is INVALID', () => {
    const all = share(['600000000000000', '400000000000000']);
    expect(actionable(all)).toEqual(['TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM']);
    expect(metric(all, 'topAccountShare').value).toBe('1');
    const over = share(['600000000000000', '400000000000001']);
    expect(actionable(over)).toEqual(['REQUIRED_EVIDENCE_INVALID']);
    expect(has(over, 'REQUIRED_EVIDENCE_INVALID', 'topAccounts')).toBe(true);
    expect(metric(over, 'topAccountShare').status).toBe('UNAVAILABLE');
    const single = share(['1000000000000001']);
    expect(has(single, 'REQUIRED_EVIDENCE_INVALID', 'topAccounts')).toBe(true);
  });
  it('equal balances (ties) are legitimate', () => {
    expect(share(['100000000000000', '100000000000000', '0']).decision).toBe('ALLOW');
  });
});

describe('evidence age (age > max is stale; age == max leaves no receipt window)', () => {
  it('price 59 s => ALLOW expiring at now + 1 s', () => {
    const r = run({ mutate: (e) => void (e.pricePrimary.observedAt = ago(59)) });
    expect(r.decision).toBe('ALLOW');
    expect(r.expiresAt).toBe(iso(NOW + 1000));
  });
  it('price 60 s => no PRICE_STALE, but RECEIPT_WINDOW_CLOSED', () => {
    const r = run({ mutate: (e) => void (e.pricePrimary.observedAt = ago(60)) });
    expect(has(r, 'PRICE_STALE')).toBe(false);
    expect(actionable(r)).toEqual(['RECEIPT_WINDOW_CLOSED']);
    expect(r.decision).toBe('REVIEW');
    expect(metric(r, 'priceAgeSec')).toMatchObject({ value: '60', status: 'OK', threshold: '60' });
  });
  it('price 60.001 s and 61 s => PRICE_STALE', () => {
    for (const ms of [60_001, 61_000]) {
      const r = run({ mutate: (e) => void (e.pricePrimary.observedAt = iso(NOW - ms)) });
      expect(actionable(r)).toEqual(['PRICE_STALE']);
      expect(metric(r, 'priceAgeSec').status).toBe('VIOLATION');
    }
  });
  it('pool snapshot 60 s => RECEIPT_WINDOW_CLOSED; 61 s => REQUIRED_EVIDENCE_STALE(pool)', () => {
    expect(actionable(run({ mutate: (e) => void (e.pool.fetchedAt = ago(60)) }))).toEqual(['RECEIPT_WINDOW_CLOSED']);
    const r = run({ mutate: (e) => void (e.pool.fetchedAt = ago(61)) });
    expect(actionable(r)).toEqual(['REQUIRED_EVIDENCE_STALE']);
    expect(has(r, 'REQUIRED_EVIDENCE_STALE', 'pool')).toBe(true);
  });
  it('RPC evidence 90 s => RECEIPT_WINDOW_CLOSED; 91 s => REQUIRED_EVIDENCE_STALE(field)', () => {
    for (const f of ['network', 'mintAccount', 'supplyCheck', 'topAccounts'] as const) {
      expect(actionable(run({ mutate: (e) => void (e[f].fetchedAt = ago(90)) }))).toEqual(['RECEIPT_WINDOW_CLOSED']);
      const r = run({ mutate: (e) => void (e[f].fetchedAt = ago(91)) });
      expect(actionable(r)).toEqual(['REQUIRED_EVIDENCE_STALE']);
      expect(has(r, 'REQUIRED_EVIDENCE_STALE', f)).toBe(true);
      expect(metric(r, 'rpcAgeSec')).toMatchObject({ value: '91', status: 'VIOLATION' });
    }
  });
});

describe('clock skew (timestamps > 5 s in the future are invalid)', () => {
  it('+5 s passes', () => {
    // A provider clock 5 s ahead stamps both the trade and the response.
    const r = run({ mutate: (e) => void Object.assign(e.pricePrimary, { observedAt: iso(NOW + 5000), fetchedAt: iso(NOW + 5000) }) });
    expect(r.decision).toBe('ALLOW');
    expect(metric(r, 'priceAgeSec').value).toBe('0');
  });
  it('+5.001 s and +6 s => TIMESTAMP_IN_FUTURE', () => {
    for (const ms of [5001, 6000]) {
      const r = run({ mutate: (e) => void (e.pricePrimary.observedAt = iso(NOW + ms)) });
      expect(r.decision).toBe('REVIEW');
      expect(actionable(r)).toEqual(['TIMESTAMP_IN_FUTURE']);
      expect(has(r, 'TIMESTAMP_IN_FUTURE', 'pricePrimary')).toBe(true);
    }
  });
  it('future fetchedAt on RPC evidence invalidates that field', () => {
    const r = run({ mutate: (e) => void (e.mintAccount.fetchedAt = iso(NOW + 6000)) });
    expect(has(r, 'TIMESTAMP_IN_FUTURE', 'mintAccount')).toBe(true);
    // mintAccount is invalid, so supplyCheck and topAccounts lose their cross-check too.
    expect(r.coverage.valid).toBe(4);
  });
});

describe('price alignment (|t1 - t2| > 60 s reviews)', () => {
  // Both prices are bounded by the 60 s maximum age, so alignment is only reachable on its own inside the skew window.
  const skewedPrimary = (e: PolicyEvidence): void => void Object.assign(e.pricePrimary, { observedAt: iso(NOW + 5000), fetchedAt: iso(NOW + 5000) });
  it('60 s apart passes, 61 s apart => PRICE_TIMESTAMPS_UNALIGNED', () => {
    expect(run({ mutate: (e) => (skewedPrimary(e), void (e.priceSecondary.observedAt = ago(55))) }).decision).toBe('ALLOW');
    const r = run({ mutate: (e) => (skewedPrimary(e), void (e.priceSecondary.observedAt = ago(56))) });
    expect(actionable(r)).toEqual(['PRICE_TIMESTAMPS_UNALIGNED']);
  });
});
