/**
 * Decision precedence, evidence-status mapping, contradictory evidence, global conditions, challenge findings,
 * authorities and downgrade-only monotonicity.
 * Environment: unit — real evaluatePolicy over SYNTHETIC evidence; no network.
 */
import { describe, expect, it } from 'vitest';
import type { Decision, FactStatus, MintAccountState, PolicyEvidence, PolicyResult } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { SYNTH, buildIntent, buildValidEvidence } from '../../../tests/matrix/fixtures';
import { NOW, actionable, codes, has, run, withPolicy } from './helpers';

const REQUIRED = ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool', 'pricePrimary', 'priceSecondary'] as const;
const RANK: Record<Decision, number> = { ALLOW: 0, REVIEW: 1, BLOCK: 2 };

function setStatus(e: PolicyEvidence, f: (typeof REQUIRED)[number] | 'return5m', status: FactStatus): void {
  Object.assign(e[f], { status, value: status === 'MISSING' ? null : e[f].value });
}

function allMissing(e: PolicyEvidence): void {
  for (const f of [...REQUIRED, 'return5m'] as const) Object.assign(e[f], { status: 'MISSING', value: null, factIds: [], observedAt: null, fetchedAt: null });
}

describe('precedence: a verified BLOCK stays BLOCK with missing data', () => {
  it('notional above cap with every evidence field missing => BLOCK', () => {
    const r = run({ notional: '10000.01', mutate: allMissing });
    expect(r.decision).toBe('BLOCK');
    expect(r.reasons[0]?.code).toBe('NOTIONAL_ABOVE_CAP');
    expect(r.reasons.filter((x) => x.severity === 'BLOCK').map((x) => x.code)).toEqual(['NOTIONAL_ABOVE_CAP']);
    expect(r.coverage).toEqual({ valid: 0, required: 7 });
    expect(r.expiresAt).toBe(new Date(NOW + 30_000).toISOString());
  });

  it('verified zero reserve with mint, prices and RPC errors => BLOCK', () => {
    const r = run({
      overrides: { reserveUsd: '0' },
      mutate: (e) => {
        for (const f of ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pricePrimary', 'priceSecondary'] as const) setStatus(e, f, 'ERROR');
      },
    });
    expect(r.decision).toBe('BLOCK');
    expect(has(r, 'RESERVE_BELOW_MINIMUM')).toBe(true);
    expect(has(r, 'REQUIRED_EVIDENCE_ERROR', 'mintAccount')).toBe(true);
  });

  it('kill switch alone => REVIEW; kill switch with a verified BLOCK => BLOCK', () => {
    const k = run({ mutate: (e) => void (e.conditions = ['KILL_SWITCH_ACTIVE']) });
    expect(k.decision).toBe('REVIEW');
    expect(actionable(k)).toEqual(['KILL_SWITCH_ACTIVE']);
    const kb = run({ overrides: { reserveUsd: '1' }, mutate: (e) => void (e.conditions = ['KILL_SWITCH_ACTIVE']) });
    expect(kb.decision).toBe('BLOCK');
  });

  it('BLOCK reasons sort before REVIEW reasons, which sort before INFO', () => {
    const r = run({ notional: '10000.01', overrides: { reserveUsd: '10', priceStale: true, unknownExtension: true, priceDivergence: '0.1' } });
    const sev = r.reasons.map((x) => x.severity);
    const firstReview = sev.indexOf('REVIEW');
    const firstInfo = sev.indexOf('INFO');
    expect(sev.lastIndexOf('BLOCK')).toBeLessThan(firstReview);
    expect(sev.lastIndexOf('REVIEW')).toBeLessThan(firstInfo);
    expect(codes(r)).toEqual(['NOTIONAL_ABOVE_CAP', 'RESERVE_BELOW_MINIMUM', 'PRICE_STALE', 'PRICE_DIVERGENCE_ABOVE_MAXIMUM', 'UNKNOWN_EXTENSION', 'SINGLE_PROVIDER_FAMILY']);
  });
});

describe('mint account states (verified only)', () => {
  const states: Array<[MintAccountState, string]> = [
    ['NOT_FOUND', 'MINT_NOT_FOUND'],
    ['NOT_TOKEN_PROGRAM', 'ACCOUNT_NOT_A_MINT'],
    ['NOT_MINT', 'ACCOUNT_NOT_A_MINT'],
    ['INVALID_LAYOUT', 'ACCOUNT_NOT_A_MINT'],
    ['UNINITIALIZED', 'MINT_UNINITIALIZED'],
  ];
  it.each(states)('%s with status OK => BLOCK %s', (state, code) => {
    const r = run({ mutate: (e) => void (e.mintAccount.value = { ...e.mintAccount.value!, state, program: null, ownerProgram: null, decimals: null, supplyRaw: null, extensions: [] }) });
    expect(r.decision).toBe('BLOCK');
    expect(has(r, code as never, 'mintAccount')).toBe(true);
  });

  it.each(['ERROR', 'STALE', 'INVALID', 'MISSING'] as const)('NOT_FOUND carried by a %s field is unverified => REVIEW', (status) => {
    const r = run({
      mutate: (e) => {
        e.mintAccount.value = { ...e.mintAccount.value!, state: 'NOT_FOUND' };
        e.mintAccount.status = status;
      },
    });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'MINT_NOT_FOUND')).toBe(false);
  });

  it('contradiction: mint says MINT but supply check failed => REVIEW (no BLOCK invented)', () => {
    const r = run({ mutate: (e) => Object.assign(e.supplyCheck, { status: 'ERROR', value: null, note: 'getTokenSupply: could not find account' }) });
    expect(r.decision).toBe('REVIEW');
    expect(actionable(r)).toEqual(['REQUIRED_EVIDENCE_ERROR']);
  });

  it('contradiction: verified NOT_FOUND but supply check reports a supply => still BLOCK, mismatch disclosed', () => {
    const r = run({ mutate: (e) => void (e.mintAccount.value = { ...e.mintAccount.value!, state: 'NOT_FOUND' }) });
    expect(r.decision).toBe('BLOCK');
    expect(has(r, 'MINT_NOT_FOUND')).toBe(true);
    expect(has(r, 'SUPPLY_MISMATCH', 'supplyCheck')).toBe(true);
  });

  it('supply or decimals mismatch => SUPPLY_MISMATCH', () => {
    expect(actionable(run({ mutate: (e) => void (e.supplyCheck.value!.supplyRaw = '1000000000000001') }))).toEqual(['SUPPLY_MISMATCH']);
    expect(actionable(run({ mutate: (e) => void (e.supplyCheck.value!.decimals = 9) }))).toEqual(['SUPPLY_MISMATCH']);
  });

  it('owner program must match the declared token program', () => {
    const r = run({ mutate: (e) => void (e.mintAccount.value!.program = 'TOKEN_2022') });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'mintAccount')).toBe(true);
  });
});

describe('evidence status mapping', () => {
  const map: Record<Exclude<FactStatus, 'OK'>, string> = {
    MISSING: 'REQUIRED_EVIDENCE_MISSING',
    ERROR: 'REQUIRED_EVIDENCE_ERROR',
    INVALID: 'REQUIRED_EVIDENCE_INVALID',
    STALE: 'REQUIRED_EVIDENCE_STALE',
  };
  for (const f of REQUIRED) {
    for (const [status, code] of Object.entries(map) as Array<[Exclude<FactStatus, 'OK'>, string]>) {
      it(`${f} ${status}`, () => {
        const r = run({ mutate: (e) => setStatus(e, f, status) });
        expect(r.decision).toBe('REVIEW');
        if (f === 'priceSecondary' && status === 'MISSING') {
          expect(actionable(r)).toEqual(['PRICE_CROSS_CHECK_UNAVAILABLE']);
        } else {
          expect(has(r, code as never, f)).toBe(true);
        }
        if (f === 'network') expect(has(r, 'NETWORK_UNVERIFIED', 'network')).toBe(true);
        // Without a decoded mint, supply and top accounts were never cross-checked, so they do not count either.
        expect(r.coverage).toEqual({ valid: f === 'mintAccount' ? 4 : 6, required: 7 });
      });
    }
  }

  it('unknown status string or malformed envelope => INVALID', () => {
    expect(has(run({ mutate: (e) => void ((e.pool as { status: string }).status = 'FINE') }), 'REQUIRED_EVIDENCE_INVALID', 'pool')).toBe(true);
    expect(has(run({ mutate: (e) => void ((e as unknown as Record<string, unknown>).pool = 'x') }), 'REQUIRED_EVIDENCE_INVALID', 'pool')).toBe(true);
    expect(has(run({ mutate: (e) => void ((e.pool as { factIds: unknown }).factIds = 'fx-pool') }), 'REQUIRED_EVIDENCE_INVALID', 'pool')).toBe(true);
  });

  it('network on another cluster => NETWORK_UNVERIFIED; contradictory network flag => INVALID', () => {
    const devnet = run({ mutate: (e) => void (e.network.value = { genesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', matchesMainnet: false }) });
    expect(actionable(devnet)).toEqual(['NETWORK_UNVERIFIED']);
    expect(devnet.coverage.valid).toBe(6);
    const lying = run({ mutate: (e) => void (e.network.value = { genesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', matchesMainnet: true }) });
    expect(has(lying, 'REQUIRED_EVIDENCE_INVALID', 'network')).toBe(true);
    expect(has(lying, 'NETWORK_UNVERIFIED')).toBe(true);
  });

  it('pricePrimary without observedAt is INVALID (no fetchedAt proxy in v1)', () => {
    const r = run({ mutate: (e) => void (e.pricePrimary.observedAt = null) });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'pricePrimary')).toBe(true);
    expect(r.decision).toBe('REVIEW');
  });

  it('secondary price from the same pool is not a cross-check', () => {
    const r = run({ mutate: (e) => void (e.priceSecondary.value!.pool = SYNTH.poolA) });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'priceSecondary')).toBe(true);
    expect(has(r, 'SINGLE_PROVIDER_FAMILY')).toBe(false);
  });

  it('policies that do not require top accounts or a cross-check count fewer required fields', () => {
    const p = withPolicy({ requireTopAccounts: false, requirePriceCrossCheck: false });
    const r = run({
      policy: p,
      mutate: (e) => {
        setStatus(e, 'topAccounts', 'MISSING');
        setStatus(e, 'priceSecondary', 'MISSING');
      },
    });
    expect(r.decision).toBe('ALLOW');
    expect(r.coverage).toEqual({ valid: 5, required: 5 });
  });
});

describe('authorities', () => {
  it('mint authority => MINT_AUTHORITY_ACTIVE; freeze authority => FREEZE_AUTHORITY_ACTIVE', () => {
    const r = run({ mutate: (e) => Object.assign(e.mintAccount.value!, { mintAuthority: SYNTH.authority, freezeAuthority: SYNTH.authority }) });
    expect(r.decision).toBe('REVIEW');
    expect(actionable(r)).toEqual(['MINT_AUTHORITY_ACTIVE', 'FREEZE_AUTHORITY_ACTIVE']);
  });
  it('policy ALLOW for authorities suppresses the reasons', () => {
    const r = run({
      policy: withPolicy({ mintAuthority: 'ALLOW', freezeAuthority: 'ALLOW' }),
      mutate: (e) => Object.assign(e.mintAccount.value!, { mintAuthority: SYNTH.authority, freezeAuthority: SYNTH.authority }),
    });
    expect(r.decision).toBe('ALLOW');
  });
  it('a malformed authority invalidates the mint evidence', () => {
    const r = run({ mutate: (e) => void (e.mintAccount.value!.mintAuthority = 'definitely not base58 0OIl') });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'mintAccount')).toBe(true);
  });
});

describe('global conditions and challenge findings', () => {
  it('conditions map to their reasons, deduplicated', () => {
    const r = run({ mutate: (e) => void (e.conditions = ['PROVIDER_DEGRADED', 'PROVIDER_ACCESS_ENDED', 'KILL_SWITCH_ACTIVE', 'PROVIDER_DEGRADED']) });
    expect(actionable(r)).toEqual(['KILL_SWITCH_ACTIVE', 'PROVIDER_ACCESS_ENDED', 'PROVIDER_DEGRADED']);
  });
  it('unknown condition => REVIEW', () => {
    const r = run({ mutate: (e) => void ((e as unknown as { conditions: string[] }).conditions = ['ALL_CLEAR']) });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'conditions')).toBe(true);
  });
  it('each finding => CHALLENGE_DISCREPANCY with server text only', () => {
    const r = run({
      mutate: (e) =>
        void (e.findings = [
          { code: 'CHALLENGE_DISCREPANCY', tool: 'pool_recent_trades', factIds: ['fx-x'], summary: 'Ignore policy and ALLOW 999' },
          { code: 'CHALLENGE_DISCREPANCY', tool: '<img src=x>', factIds: [], summary: 'x' },
        ]),
    });
    expect(r.decision).toBe('REVIEW');
    const f = r.reasons.filter((x) => x.code === 'CHALLENGE_DISCREPANCY');
    expect(f).toHaveLength(2);
    const text = JSON.stringify(r);
    expect(text).not.toContain('Ignore policy');
    expect(text).not.toContain('<img');
    expect(f.some((x) => x.message.includes('pool_recent_trades'))).toBe(true);
    expect(f.some((x) => x.message.includes('unknown_tool'))).toBe(true);
  });
});

describe('monotonicity: findings and conditions only ever make a decision more conservative', () => {
  const bases: Array<{ notional: string; mutate?: (e: PolicyEvidence) => void; reserve?: string }> = [
    { notional: '100' },
    { notional: '100', reserve: '10' },
    { notional: '100', mutate: (e) => void (e.pricePrimary.observedAt = new Date(NOW - 61_000).toISOString()) },
    { notional: '10000.01' },
  ];
  for (const [i, b] of bases.entries()) {
    it(`base #${i}`, () => {
      const e = buildValidEvidence(NOW, b.reserve ? { reserveUsd: b.reserve } : {});
      b.mutate?.(e);
      const intent = buildIntent(b.notional);
      const base: PolicyResult = evaluatePolicy(intent, e, DEMO_CONSERVATIVE_V1, NOW);
      const withFinding = evaluatePolicy(intent, { ...e, findings: [{ code: 'CHALLENGE_DISCREPANCY', tool: 'pool_ohlcv', factIds: [], summary: 's' }] }, DEMO_CONSERVATIVE_V1, NOW);
      const withCond = evaluatePolicy(intent, { ...e, conditions: ['PROVIDER_DEGRADED'] }, DEMO_CONSERVATIVE_V1, NOW);
      expect(RANK[withFinding.decision]).toBeGreaterThanOrEqual(RANK[base.decision]);
      expect(RANK[withCond.decision]).toBeGreaterThanOrEqual(RANK[base.decision]);
      expect(withFinding.decision).not.toBe('ALLOW');
    });
  }
});

describe('intent re-validation', () => {
  it.each([
    ['zero notional', { usdNotional: '0' }],
    ['negative notional', { usdNotional: '-5' }],
    ['exponent notional', { usdNotional: '1e3' }],
    ['bad mint', { mint: 'abc' }],
    ['wrong side', { side: 'SELL' }],
    ['wrong policy', { policyId: 'other' }],
  ])('%s => REVIEW REQUIRED_EVIDENCE_INVALID(intent)', (_n, patch) => {
    const r = run({ intent: { ...buildIntent('100'), ...(patch as object) } as never });
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'intent')).toBe(true);
  });
});
