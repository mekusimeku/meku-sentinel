/**
 * Published, versioned SENTINEL policy configurations and the Token-2022 extension catalog.
 * Pure data: no network, no clock, no storage.
 */
import {
  isSolanaAddress, POLICY_ID, parseDecimal, type ExtensionDisposition, type PolicyConfig } from '@sentinel/contracts';

/**
 * Token-2022 `ExtensionType` discriminator -> canonical name.
 * Names for every member defined by the official `@solana/spl-token` 0.4.x enum are copied verbatim
 * (asserted by packages/policy/test/extension-catalog.test.ts). Types 16, 17 and 24 are present in the
 * on-chain program's sequence but commented out ("Not implemented yet") in the TypeScript SDK; they carry
 * the names used by the Rust `spl-token-2022` program.
 */
export const EXTENSION_NAMES: Readonly<Record<number, string>> = Object.freeze({
  0: 'Uninitialized',
  1: 'TransferFeeConfig',
  2: 'TransferFeeAmount',
  3: 'MintCloseAuthority',
  4: 'ConfidentialTransferMint',
  5: 'ConfidentialTransferAccount',
  6: 'DefaultAccountState',
  7: 'ImmutableOwner',
  8: 'MemoTransfer',
  9: 'NonTransferable',
  10: 'InterestBearingConfig',
  11: 'CpiGuard',
  12: 'PermanentDelegate',
  13: 'NonTransferableAccount',
  14: 'TransferHook',
  15: 'TransferHookAccount',
  16: 'ConfidentialTransferFeeConfig',
  17: 'ConfidentialTransferFeeAmount',
  18: 'MetadataPointer',
  19: 'TokenMetadata',
  20: 'GroupPointer',
  21: 'TokenGroup',
  22: 'GroupMemberPointer',
  23: 'TokenGroupMember',
  24: 'ConfidentialMintBurn',
  25: 'ScaledUiAmountConfig',
  26: 'PausableConfig',
  27: 'PausableAccount',
  28: 'PermissionedBurn',
});

/**
 * Extension types that only ever live on token accounts (never on a mint). Seeing one on a mint means the
 * decoder or the account is not what it claims to be, so the mint evidence is INVALID. `0` (Uninitialized)
 * is TLV padding and is never a real extension entry either.
 */
export const ACCOUNT_ONLY_EXTENSION_TYPES: ReadonlySet<number> = new Set([2, 5, 7, 8, 11, 13, 15, 17, 27]);
export const NON_EXTENSION_TYPES: ReadonlySet<number> = new Set([0]);

const EXTENSION_RULES_V1: Record<string, ExtensionDisposition> = {
  '1': 'REVIEW', // TransferFeeConfig: nonzero fee => REVIEW; zero fee with a fee config authority => REVIEW (latent); zero fee and no authority => ALLOW
  '3': 'ALLOW', // MintCloseAuthority
  '4': 'REVIEW', // ConfidentialTransferMint
  '6': 'BLOCK', // DefaultAccountState: applies only when the default state is Frozen; Initialized => ALLOW
  '9': 'BLOCK', // NonTransferable
  '10': 'REVIEW', // InterestBearingConfig
  '12': 'BLOCK', // PermanentDelegate: applies only when a delegate is set; null delegate => ALLOW
  '14': 'BLOCK', // TransferHook: applies when a hook program is set; no program but a hook authority => REVIEW (latent); neither => ALLOW
  '16': 'REVIEW', // ConfidentialTransferFeeConfig
  '18': 'ALLOW', // MetadataPointer
  '19': 'ALLOW', // TokenMetadata
  '20': 'ALLOW', // GroupPointer
  '21': 'ALLOW', // TokenGroup
  '22': 'ALLOW', // GroupMemberPointer
  '23': 'ALLOW', // TokenGroupMember
  '24': 'REVIEW', // ConfidentialMintBurn
  '25': 'REVIEW', // ScaledUiAmountConfig
  '26': 'REVIEW', // PausableConfig: escalates to BLOCK while the mint is currently paused
  '28': 'REVIEW', // PermissionedBurn: an authority gates burns
};

const DESCRIPTION_V1 = [
  'Illustrative, conservative risk controls for a HYPOTHETICAL acquisition intent of a Solana SPL / Token-2022 mint.',
  'These thresholds are demo settings chosen for a hackathon: they are not investment advice, not a fraud, scam or',
  'rug-pull determination, and not a measure of price impact or executable liquidity.',
  'Exposure is notional / provider-reported pool reserve in USD; concentration is the share of supply held by the',
  'largest token accounts (not owners). Both prices come from CoinGecko onchain pools, so the cross-check compares',
  'two observations from one provider family, not two independent providers.',
  'Conditional extension rules (v1): TransferFeeConfig is REVIEW with a nonzero fee, and also with a zero fee while a',
  'transfer fee config authority is set (latent: it can raise the fee after acquisition); it is ALLOW only with a zero fee',
  'and no fee config authority. DefaultAccountState applies only when Frozen. PermanentDelegate applies when a delegate',
  'is set. TransferHook applies when a hook program is set; with no program but a hook authority it is REVIEW (latent:',
  'the authority can install a program at any time), and ALLOW only with neither. PausableConfig is REVIEW and',
  'escalates to BLOCK while paused. A BLOCK rule whose detail cannot be verified is downgraded to REVIEW.',
  'Account-only extension types on a mint make the mint evidence INVALID.',
  'Provider listing context rule (administrativeCapabilityContext): an active permanent delegate or transfer hook is',
  'BLOCK, or REVIEW (never ALLOW) when CoinGecko reports a coin id or GeckoTerminal-verified metadata for the token.',
  'A listing is not vetting of the issuer and does not establish legitimacy: a human must verify the issuer',
  'independently. A CoinGecko is_honeypot = yes flag is BLOCK (provider-reported, not a SENTINEL finding).',
  'Administrative capabilities are reported as powers someone holds, not as an allegation of malicious behavior.',
  'SENTINEL never trades, holds keys, signs transactions or moves funds.',
].join(' ');

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

export const DEMO_CONSERVATIVE_V1: PolicyConfig = deepFreeze({
  id: POLICY_ID,
  version: 1,
  description: DESCRIPTION_V1,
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
  extensionRules: EXTENSION_RULES_V1,
  unknownExtension: 'REVIEW',
  // Calibration C2 (docs/POLICY_CALIBRATION.md): CoinGecko top-20 holder distribution may satisfy the concentration requirement.
  holderConcentrationMaxAgeSec: 86_400,
  // C5: a provider listing (CoinGecko coin id or GeckoTerminal-verified metadata) picks REVIEW instead of BLOCK for an active
  // permanent delegate or transfer hook. A listing is not vetting of the issuer; it can never produce ALLOW.
  administrativeCapabilityContext: 'PROVIDER_LISTED_SELECTS_REVIEW',
  // Pools must pair the mint with one of these assets: wrapped SOL, USDC, USDT (anti reserve-inflation).
  eligibleCounterpartMints: [
    'So11111111111111111111111111111111111111112',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  ],
} satisfies PolicyConfig);

const POLICIES: ReadonlyMap<string, PolicyConfig> = new Map([[DEMO_CONSERVATIVE_V1.id, DEMO_CONSERVATIVE_V1]]);

/** Only known, published policy ids resolve. Unknown or non-string ids return null. */
export function getPolicy(id: string): PolicyConfig | null {
  if (typeof id !== 'string') return null;
  return POLICIES.get(id) ?? null;
}

const DISPOSITIONS: ReadonlySet<string> = new Set(['ALLOW', 'REVIEW', 'BLOCK']);

function isIntIn(v: unknown, min: number, max: number): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
}

function isNonNegDecimal(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  try {
    return !parseDecimal(v, { maxLength: 40 }).isNegative();
  } catch {
    return false;
  }
}

/** Structural validation of a policy configuration. Returns human-readable problems (empty when valid). */
export function validatePolicyConfig(p: unknown): string[] {
  const errs: string[] = [];
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return ['policy must be an object'];
  const c = p as Record<string, unknown>;
  if (c.id !== POLICY_ID) errs.push('id');
  if (!isIntIn(c.version, 1, 1_000_000)) errs.push('version');
  if (typeof c.description !== 'string') errs.push('description');
  for (const k of ['maxNotionalUsd', 'minPoolReserveUsd', 'maxExposureRatio', 'maxPriceDivergence', 'maxAbsReturn5m', 'maxTopAccountShare'] as const) {
    if (!isNonNegDecimal(c[k])) errs.push(k);
  }
  for (const k of ['priceAlignmentToleranceSec', 'return5mToleranceSec', 'marketPriceMaxAgeSec', 'marketSnapshotMaxAgeSec', 'rpcMaxAgeSec', 'maxClockSkewSec'] as const) {
    if (!isIntIn(c[k], 0, 86_400)) errs.push(k);
  }
  if (!isIntIn(c.receiptTtlSec, 1, 86_400)) errs.push('receiptTtlSec');
  if (!isIntIn(c.topAccountsSample, 1, 1_000)) errs.push('topAccountsSample');
  if (typeof c.requireTopAccounts !== 'boolean') errs.push('requireTopAccounts');
  if (typeof c.requirePriceCrossCheck !== 'boolean') errs.push('requirePriceCrossCheck');
  if (c.mintAuthority !== 'ALLOW' && c.mintAuthority !== 'REVIEW') errs.push('mintAuthority');
  if (c.freezeAuthority !== 'ALLOW' && c.freezeAuthority !== 'REVIEW') errs.push('freezeAuthority');
  if (c.unknownExtension !== 'REVIEW' && c.unknownExtension !== 'BLOCK') errs.push('unknownExtension');
  if (c.holderConcentrationMaxAgeSec !== undefined && !isIntIn(c.holderConcentrationMaxAgeSec, 0, 7 * 86_400)) errs.push('holderConcentrationMaxAgeSec');
  if (c.administrativeCapabilityContext !== undefined && c.administrativeCapabilityContext !== 'PROVIDER_LISTED_SELECTS_REVIEW') errs.push('administrativeCapabilityContext');
  if (c.eligibleCounterpartMints !== undefined) {
    const l = c.eligibleCounterpartMints;
    if (!Array.isArray(l) || l.length > 16 || !l.every((m) => isSolanaAddress(m)) || new Set(l).size !== l.length) errs.push('eligibleCounterpartMints');
  }
  const rules = c.extensionRules;
  if (typeof rules !== 'object' || rules === null || Array.isArray(rules)) {
    errs.push('extensionRules');
  } else {
    for (const [k, v] of Object.entries(rules as Record<string, unknown>)) {
      if (!/^(0|[1-9][0-9]{0,4})$/.test(k) || Number(k) > 65_535 || typeof v !== 'string' || !DISPOSITIONS.has(v)) {
        errs.push('extensionRules');
        break;
      }
    }
  }
  return errs;
}
