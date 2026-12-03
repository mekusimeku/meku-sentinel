// Unit tests (synthetic evidence) for lead-integration calibrations: C2 holder concentration and eligible counterparts.
import { describe, expect, it } from 'vitest';
import type { EvidenceField, HolderConcentrationInput, PolicyEvidence } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { buildIntent, buildValidEvidence, syntheticAddress } from '../../../tests/matrix/fixtures';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const holders = (pct: string, ageSec = 600, over: Partial<EvidenceField<HolderConcentrationInput>> = {}): EvidenceField<HolderConcentrationInput> => ({
  status: 'OK', value: { top20SharePct: pct, holdersCount: '4321', lastUpdated: iso(NOW - ageSec * 1000) }, factIds: ['ev:market.holders_top20_pct'],
  observedAt: iso(NOW - ageSec * 1000), fetchedAt: iso(NOW - 2000), ...over,
});
const noChainTop = (e: PolicyEvidence): PolicyEvidence => ({ ...e, topAccounts: { status: 'ERROR', value: null, factIds: ['ev:chain.top_accounts'], observedAt: null, fetchedAt: iso(NOW - 2000), note: 'RPC 429' } });
const codes = (e: PolicyEvidence, n = '250') => evaluatePolicy(buildIntent(n), e, DEMO_CONSERVATIVE_V1, NOW);

describe('C2: CoinGecko holders as alternative concentration source', () => {
  it('baseline sanity: fully valid fixture is ALLOW with 7/7 coverage', () => {
    const r = codes(buildValidEvidence(NOW));
    expect(r.decision).toBe('ALLOW');
    expect(r.coverage).toEqual({ valid: 7, required: 7 });
  });
  it('chain top accounts refused (429) and no holder data => REVIEW (abstain), as before', () => {
    const r = codes(noChainTop(buildValidEvidence(NOW)));
    expect(r.decision).toBe('REVIEW');
    expect(r.reasons.map((x) => x.code)).toContain('REQUIRED_EVIDENCE_ERROR');
  });
  it('chain refused but fresh holder data below max => concentration satisfied; INFO surfaced; coverage 7/7', () => {
    const r = codes({ ...noChainTop(buildValidEvidence(NOW)), holderConcentration: holders('47.75') });
    expect(r.decision).toBe('ALLOW');
    expect(r.coverage).toEqual({ valid: 7, required: 7 });
    const info = r.reasons.find((x) => x.code === 'CONCENTRATION_FROM_HOLDERS');
    expect(info?.severity).toBe('INFO');
    const m = r.metrics.find((x) => x.name === 'topAccountShare');
    expect(m?.value).toBe('0.4775');
    expect(m?.label).toMatch(/holders/i);
  });
  it('holder data never stands in for chain top accounts that are INCONSISTENT (identity / amount mismatch) => REVIEW', () => {
    const base = buildValidEvidence(NOW);
    const invalidStatus = codes({ ...base, topAccounts: { ...base.topAccounts, status: 'INVALID', value: null }, holderConcentration: holders('47.75') });
    expect(invalidStatus.decision).toBe('REVIEW');
    expect(invalidStatus.reasons.some((x) => x.code === 'REQUIRED_EVIDENCE_INVALID' && x.field === 'topAccounts')).toBe(true);
    expect(invalidStatus.reasons.find((x) => x.code === 'CONCENTRATION_FROM_HOLDERS')?.message).toMatch(/inconsistent/);
    const overSupply = codes({ ...base, topAccounts: { ...base.topAccounts, value: { ...base.topAccounts.value!, rawAmounts: ['18446744073709551615'] } }, holderConcentration: holders('47.75') });
    expect(overSupply.decision).toBe('REVIEW');
    expect(overSupply.reasons.some((x) => x.code === 'REQUIRED_EVIDENCE_INVALID' && x.field === 'topAccounts')).toBe(true);
  });
  it('holder share above 0.75 => REVIEW TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM; exactly 75 passes', () => {
    expect(codes({ ...noChainTop(buildValidEvidence(NOW)), holderConcentration: holders('75.0001') }).reasons.map((x) => x.code)).toContain('TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM');
    expect(codes({ ...noChainTop(buildValidEvidence(NOW)), holderConcentration: holders('75') }).decision).toBe('ALLOW');
  });
  it('when both sources exist, the stricter (larger) share decides', () => {
    const r = codes({ ...buildValidEvidence(NOW), holderConcentration: holders('80') });
    expect(r.decision).toBe('REVIEW');
    expect(r.reasons.some((x) => x.code === 'TOP_ACCOUNT_SHARE_ABOVE_MAXIMUM' && x.field === 'holderConcentration')).toBe(true);
  });
  it('stale (>24 h), future-dated, inconsistent, malformed or out-of-range holder data is ignored => abstain', () => {
    const bad: Array<EvidenceField<HolderConcentrationInput>> = [
      holders('40', 86_401),
      holders('40', -60),
      holders('40', 600, { observedAt: iso(NOW - 1000) }),
      holders('NaN'), holders('-1'), holders('100.0001'), holders('1e9'),
      holders('40', 600, { status: 'MISSING', value: null }),
      holders('40', 600, { factIds: [] }),
    ];
    for (const h of bad) expect(codes({ ...noChainTop(buildValidEvidence(NOW)), holderConcentration: h }).decision, JSON.stringify(h)).toBe('REVIEW');
  });
  // Release review CORRECTNESS-5: holder data that fills the required slot bounds the receipt like every other required field.
  it('an ALLOW resting on holder data expires no later than that data reaches its maximum age (boundary)', () => {
    const e = { ...noChainTop(buildValidEvidence(NOW)), holderConcentration: holders('40', 86_390) };
    const r = codes(e);
    expect(r.decision).toBe('ALLOW');
    expect(r.reasons.map((x) => x.code)).toContain('CONCENTRATION_FROM_HOLDERS');
    expect(r.expiresAt).toBe(iso(NOW + 10_000)); // 86,400 s max age - 86,390 s old = 10 s, earlier than the 30 s TTL
    // Inside the window it still holds; at the deadline the same evidence no longer supports ALLOW.
    expect(evaluatePolicy(buildIntent('250'), e, DEMO_CONSERVATIVE_V1, NOW + 9_999).decision).toBe('ALLOW');
    const atDeadline = evaluatePolicy(buildIntent('250'), e, DEMO_CONSERVATIVE_V1, NOW + 10_000);
    expect(atDeadline.decision).toBe('REVIEW');
    expect(atDeadline.reasons.map((x) => x.code)).toContain('RECEIPT_WINDOW_CLOSED');
    expect(evaluatePolicy(buildIntent('250'), e, DEMO_CONSERVATIVE_V1, NOW + 10_001).decision).toBe('REVIEW');
    // Fresh holder data leaves the usual TTL in place.
    expect(codes({ ...noChainTop(buildValidEvidence(NOW)), holderConcentration: holders('40', 600) }).expiresAt).toBe(iso(NOW + 30_000));
    // Every re-evaluation inside an issued window gives the same decision (receipt never outlives its evidence).
    for (let t = NOW; t < Date.parse(r.expiresAt); t += 1_000) expect(evaluatePolicy(buildIntent('250'), e, DEMO_CONSERVATIVE_V1, t).decision).toBe('ALLOW');
  });
  // Decision-lane follow-up: the holder deadline applies only when holder data stands in for the chain top accounts. With
  // fresh, consistent chain top accounts the chain data backs the concentration check (bounded by the RPC deadline), and
  // ageing holder data must not shrink or close the receipt window.
  it('fresh chain top accounts: holder data near or at its maximum age does not bound the receipt window (boundary)', () => {
    const base = buildValidEvidence(NOW);
    const baseline = codes(base);
    expect(baseline.decision).toBe('ALLOW');
    for (const ageSec of [86_390, 86_399, 86_400]) {
      const e = { ...base, holderConcentration: holders('40', ageSec) };
      const r = codes(e);
      expect(r.decision, `holder age ${ageSec} s`).toBe('ALLOW');
      expect(r.expiresAt, `holder age ${ageSec} s`).toBe(baseline.expiresAt);
      expect(r.reasons.map((x) => x.code)).not.toContain('RECEIPT_WINDOW_CLOSED');
      expect(r.reasons.map((x) => x.code)).not.toContain('CONCENTRATION_FROM_HOLDERS');
      // The window stays sound: the holder data ages out inside it, the chain data still holds, the decision is unchanged.
      for (let t = NOW; t < Date.parse(r.expiresAt); t += 1_000) expect(evaluatePolicy(buildIntent('250'), e, DEMO_CONSERVATIVE_V1, t).decision).toBe('ALLOW');
    }
    // Holder data still feeds the stricter share check while chain data is used.
    expect(codes({ ...base, holderConcentration: holders('80', 86_400) }).decision).toBe('REVIEW');
  });
  it('chain top accounts present but stale: holder data stands in, so its maximum age still bounds the window (boundary)', () => {
    const base = buildValidEvidence(NOW);
    const staleTop = { ...base, topAccounts: { ...base.topAccounts, fetchedAt: iso(NOW - (DEMO_CONSERVATIVE_V1.rpcMaxAgeSec + 1) * 1000) } };
    const e = { ...staleTop, holderConcentration: holders('40', 86_390) };
    const r = codes(e);
    expect(r.decision).toBe('ALLOW');
    expect(r.expiresAt).toBe(iso(NOW + 10_000)); // bounded by the holder data, not the 30 s TTL
    const atDeadline = evaluatePolicy(buildIntent('250'), e, DEMO_CONSERVATIVE_V1, NOW + 10_000);
    expect(atDeadline.decision).toBe('REVIEW');
    expect(atDeadline.reasons.map((x) => x.code)).toContain('RECEIPT_WINDOW_CLOSED');
    // Without holder data the stale chain top accounts are required evidence => REVIEW (abstain), as before.
    expect(codes(staleTop).decision).toBe('REVIEW');
  });
});

describe('eligible counterpart assets', () => {
  it('a pool whose counterpart is not WSOL/USDC/USDT is INVALID evidence => REVIEW, never BLOCK/ALLOW from its reserve', () => {
    const e = buildValidEvidence(NOW);
    const pool = { ...e.pool, value: { ...e.pool.value!, counterpartMint: syntheticAddress(77), reserveUsd: '9957381942.9412' } };
    const r = codes({ ...e, pool });
    expect(r.decision).toBe('REVIEW');
    expect(r.reasons.some((x) => x.code === 'REQUIRED_EVIDENCE_INVALID' && x.field === 'pool')).toBe(true);
    const tiny = codes({ ...e, pool: { ...pool, value: { ...pool.value, reserveUsd: '10' } } });
    expect(tiny.decision).toBe('REVIEW');
    expect(tiny.reasons.map((x) => x.code)).not.toContain('RESERVE_BELOW_MINIMUM');
  });
  it('the published list is exactly WSOL, USDC, USDT', () => {
    expect(DEMO_CONSERVATIVE_V1.eligibleCounterpartMints).toEqual([
      'So11111111111111111111111111111111111111112', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    ]);
  });
});
