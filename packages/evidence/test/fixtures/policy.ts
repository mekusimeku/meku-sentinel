/**
 * FIXTURE: a test-only PolicyConfig. The evidence lane only reads `return5mToleranceSec` from the policy;
 * the published policy (DEMO_CONSERVATIVE_V1) lives in @sentinel/policy and is not duplicated here.
 */
import { POLICY_ID, type PolicyConfig } from '@sentinel/contracts';

export const TEST_POLICY: PolicyConfig = {
  id: POLICY_ID,
  version: 0,
  description: 'evidence-lane test fixture (not the published policy)',
  maxNotionalUsd: '10000',
  minPoolReserveUsd: '50000',
  maxExposureRatio: '0.005',
  maxPriceDivergence: '0.05',
  priceAlignmentToleranceSec: 60,
  maxAbsReturn5m: '0.2',
  return5mToleranceSec: 60,
  maxTopAccountShare: '0.5',
  topAccountsSample: 10,
  requireTopAccounts: false,
  requirePriceCrossCheck: true,
  marketPriceMaxAgeSec: 180,
  marketSnapshotMaxAgeSec: 120,
  rpcMaxAgeSec: 60,
  receiptTtlSec: 120,
  maxClockSkewSec: 5,
  mintAuthority: 'REVIEW',
  freezeAuthority: 'REVIEW',
  extensionRules: {},
  unknownExtension: 'REVIEW',
};
