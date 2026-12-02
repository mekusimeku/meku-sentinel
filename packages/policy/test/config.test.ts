/**
 * DEMO_CONSERVATIVE_V1 configuration, getPolicy, policy validation and hash pinning.
 * Environment: unit (pure data; no network).
 */
import { describe, expect, it } from 'vitest';
import { POLICY_ID, policyHash } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy, getPolicy, validatePolicyConfig } from '@sentinel/policy';
import { buildIntent, buildValidEvidence } from '../../../tests/matrix/fixtures';
import { NOW, has, withPolicy } from './helpers';

/**
 * Golden hash of the published policy. Any change to DEMO_CONSERVATIVE_V1 changes every receipt's policyHash, so it
 * must come with a version bump, a new golden value and a retained baseline suite (see tests/verification_matrix.json).
 */
// Re-pinned at lead integration (calibration C2 + eligible counterparts, docs/POLICY_CALIBRATION.md); previous pin baabac46…343c.
const GOLDEN_POLICY_HASH = '858117cb9c8491e9ab76d834a9a39c523fd94501ee0145d3c18c2490095476e8';

describe('DEMO_CONSERVATIVE_V1', () => {
  it('publishes exactly the specified thresholds', () => {
    const p = DEMO_CONSERVATIVE_V1;
    expect(p.id).toBe(POLICY_ID);
    expect(p.id).toBe('demo-conservative-v1');
    expect(p.version).toBe(1);
    expect({
      maxNotionalUsd: p.maxNotionalUsd,
      minPoolReserveUsd: p.minPoolReserveUsd,
      maxExposureRatio: p.maxExposureRatio,
      maxPriceDivergence: p.maxPriceDivergence,
      priceAlignmentToleranceSec: p.priceAlignmentToleranceSec,
      maxAbsReturn5m: p.maxAbsReturn5m,
      return5mToleranceSec: p.return5mToleranceSec,
      maxTopAccountShare: p.maxTopAccountShare,
      topAccountsSample: p.topAccountsSample,
      requireTopAccounts: p.requireTopAccounts,
      requirePriceCrossCheck: p.requirePriceCrossCheck,
      marketPriceMaxAgeSec: p.marketPriceMaxAgeSec,
      marketSnapshotMaxAgeSec: p.marketSnapshotMaxAgeSec,
      rpcMaxAgeSec: p.rpcMaxAgeSec,
      receiptTtlSec: p.receiptTtlSec,
      maxClockSkewSec: p.maxClockSkewSec,
      mintAuthority: p.mintAuthority,
      freezeAuthority: p.freezeAuthority,
      unknownExtension: p.unknownExtension,
    }).toEqual({
      maxNotionalUsd: '10000',
      minPoolReserveUsd: '50000',
      maxExposureRatio: '0.005',
      maxPriceDivergence: '0.05',
      priceAlignmentToleranceSec: 60,
      maxAbsReturn5m: '0.15',
      return5mToleranceSec: 180,
      maxTopAccountShare: '0.75',
      topAccountsSample: 20,
      requireTopAccounts: true,
      requirePriceCrossCheck: true,
      marketPriceMaxAgeSec: 60,
      marketSnapshotMaxAgeSec: 60,
      rpcMaxAgeSec: 90,
      receiptTtlSec: 30,
      maxClockSkewSec: 5,
      mintAuthority: 'REVIEW',
      freezeAuthority: 'REVIEW',
      unknownExtension: 'REVIEW',
    });
  });

  it('publishes the extension rules keyed by decimal ExtensionType', () => {
    expect(DEMO_CONSERVATIVE_V1.extensionRules).toEqual({
      '1': 'REVIEW',
      '3': 'ALLOW',
      '4': 'REVIEW',
      '6': 'BLOCK',
      '9': 'BLOCK',
      '10': 'REVIEW',
      '12': 'BLOCK',
      '14': 'BLOCK',
      '16': 'REVIEW',
      '18': 'ALLOW',
      '19': 'ALLOW',
      '20': 'ALLOW',
      '21': 'ALLOW',
      '22': 'ALLOW',
      '23': 'ALLOW',
      '24': 'REVIEW',
      '25': 'REVIEW',
      '26': 'REVIEW',
      '28': 'REVIEW',
    });
    for (const t of [2, 5, 7, 8, 11, 13, 15, 17, 27]) expect(DEMO_CONSERVATIVE_V1.extensionRules[String(t)]).toBeUndefined();
  });

  it('states that the thresholds are illustrative and not advice or fraud detection', () => {
    const d = DEMO_CONSERVATIVE_V1.description.toLowerCase();
    expect(d).toContain('illustrative');
    expect(d).toContain('not investment advice');
    expect(d).toContain('not a fraud');
    expect(d).toContain('not a measure of price impact or executable liquidity');
    expect(d).toContain('never trades');
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(DEMO_CONSERVATIVE_V1)).toBe(true);
    expect(Object.isFrozen(DEMO_CONSERVATIVE_V1.extensionRules)).toBe(true);
    expect(() => {
      (DEMO_CONSERVATIVE_V1 as { maxNotionalUsd: string }).maxNotionalUsd = '1e9';
    }).toThrow(TypeError);
    expect(() => {
      (DEMO_CONSERVATIVE_V1.extensionRules as Record<string, string>)['9'] = 'ALLOW';
    }).toThrow(TypeError);
  });

  it('has a pinned JCS policy hash', async () => {
    expect(await policyHash(DEMO_CONSERVATIVE_V1)).toBe(GOLDEN_POLICY_HASH);
    expect(await policyHash(structuredClone(DEMO_CONSERVATIVE_V1))).toBe(GOLDEN_POLICY_HASH);
  });

  it('passes its own validation', () => {
    expect(validatePolicyConfig(DEMO_CONSERVATIVE_V1)).toEqual([]);
  });
});

describe('getPolicy', () => {
  it('resolves only known ids', () => {
    expect(getPolicy('demo-conservative-v1')).toBe(DEMO_CONSERVATIVE_V1);
    for (const id of ['', 'DEMO-CONSERVATIVE-V1', 'demo-conservative-v2', '__proto__', 'constructor', 'toString', ' demo-conservative-v1']) {
      expect(getPolicy(id)).toBeNull();
    }
    expect(getPolicy(1 as unknown as string)).toBeNull();
  });
});

describe('policy validation', () => {
  it('flags malformed fields', () => {
    expect(validatePolicyConfig(null)).not.toEqual([]);
    expect(validatePolicyConfig(withPolicy({ maxNotionalUsd: '1e4' }))).toContain('maxNotionalUsd');
    expect(validatePolicyConfig(withPolicy({ maxExposureRatio: '-0.1' }))).toContain('maxExposureRatio');
    expect(validatePolicyConfig(withPolicy({ receiptTtlSec: 0 }))).toContain('receiptTtlSec');
    expect(validatePolicyConfig(withPolicy({ rpcMaxAgeSec: 1.5 }))).toContain('rpcMaxAgeSec');
    expect(validatePolicyConfig(withPolicy({ extensionRules: { x: 'ALLOW' } }))).toContain('extensionRules');
    expect(validatePolicyConfig(withPolicy({ extensionRules: { '9': 'MAYBE' as 'ALLOW' } }))).toContain('extensionRules');
    expect(validatePolicyConfig(withPolicy({ unknownExtension: 'ALLOW' as 'REVIEW' }))).toContain('unknownExtension');
  });

  it('an invalid policy can only yield REVIEW, never ALLOW or a fabricated BLOCK', () => {
    const bad = withPolicy({ maxNotionalUsd: 'NaN' });
    const r = evaluatePolicy(buildIntent('100'), buildValidEvidence(NOW), bad, NOW);
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'policy')).toBe(true);
    expect(r.metrics.every((m) => m.status === 'UNAVAILABLE')).toBe(true);
    const r2 = evaluatePolicy(buildIntent('100'), buildValidEvidence(NOW), null as never, NOW);
    expect(r2.decision).toBe('REVIEW');
    expect(r2.coverage).toEqual({ valid: 0, required: 7 });
  });
});
