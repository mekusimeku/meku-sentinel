/**
 * Cross-checks the policy's Token-2022 extension catalog against the official @solana/spl-token SDK (dev dependency,
 * pinned in the root package.json). The SDK is only used here, never shipped.
 * Environment: unit (installed SDK enum and source; no network).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { ExtensionType, isAccountExtension, isMintExtension } from '@solana/spl-token';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_ONLY_EXTENSION_TYPES, DEMO_CONSERVATIVE_V1, EXTENSION_NAMES } from '@sentinel/policy';

/** Numeric members of the TS enum (TypeScript numeric enums are reverse-mapped). */
const sdkMembers: Array<[string, number]> = Object.entries(ExtensionType).filter((e): e is [string, number] => typeof e[1] === 'number');

/** Members the SDK lists in sequence but leaves commented out as "Not implemented yet". */
function sdkCommentedOut(): string[] {
  const require = createRequire(import.meta.url);
  // The package exports map hides package.json; resolve the CJS entry (<pkg>/lib/cjs/index.js) and walk up.
  const pkgDir = dirname(dirname(dirname(require.resolve('@solana/spl-token'))));
  const src = readFileSync(join(pkgDir, 'lib', 'esm', 'extensions', 'extensionType.js'), 'utf8');
  return [...src.matchAll(/\/\/\s*([A-Za-z]+),\s*\/\/\s*Not implemented yet/g)].map((m) => m[1] as string);
}

describe('EXTENSION_NAMES vs official @solana/spl-token ExtensionType', () => {
  it('matches every SDK enum member exactly (value -> name)', () => {
    expect(sdkMembers.length).toBeGreaterThanOrEqual(26);
    for (const [name, value] of sdkMembers) expect(EXTENSION_NAMES[value], `type ${value}`).toBe(name);
  });

  it('adds only the program types the SDK leaves unimplemented (16, 17, 24)', () => {
    const sdkValues = new Set(sdkMembers.map(([, v]) => v));
    const extra = Object.keys(EXTENSION_NAMES).map(Number).filter((t) => !sdkValues.has(t)).sort((a, b) => a - b);
    expect(extra).toEqual([16, 17, 24]);
    expect(sdkCommentedOut()).toEqual(['ConfidentialTransferFee', 'ConfidentialTransferFeeAmount', 'ConfidentialMintBurn']);
    expect([EXTENSION_NAMES[16], EXTENSION_NAMES[17], EXTENSION_NAMES[24]]).toEqual(['ConfidentialTransferFeeConfig', 'ConfidentialTransferFeeAmount', 'ConfidentialMintBurn']);
  });

  it('catalog keys are contiguous 0..max', () => {
    const keys = Object.keys(EXTENSION_NAMES).map(Number).sort((a, b) => a - b);
    expect(keys).toEqual(Array.from({ length: keys.length }, (_, i) => i));
  });

  it('account-only set agrees with the SDK classification', () => {
    for (const [name, value] of sdkMembers) {
      if (value === ExtensionType.Uninitialized) continue;
      expect(ACCOUNT_ONLY_EXTENSION_TYPES.has(value), name).toBe(isAccountExtension(value));
      expect(!ACCOUNT_ONLY_EXTENSION_TYPES.has(value), name).toBe(isMintExtension(value));
    }
    // 17 (ConfidentialTransferFeeAmount) is an account extension in the on-chain program; 16 and 24 are mint extensions.
    expect(ACCOUNT_ONLY_EXTENSION_TYPES.has(17)).toBe(true);
    expect(ACCOUNT_ONLY_EXTENSION_TYPES.has(16)).toBe(false);
    expect(ACCOUNT_ONLY_EXTENSION_TYPES.has(24)).toBe(false);
  });

  it('every mint extension has an explicit v1 rule, and no account-only type has one', () => {
    const rules = DEMO_CONSERVATIVE_V1.extensionRules;
    for (const t of Object.keys(EXTENSION_NAMES).map(Number)) {
      if (t === 0) continue;
      if (ACCOUNT_ONLY_EXTENSION_TYPES.has(t)) expect(rules[String(t)], `type ${t}`).toBeUndefined();
      else expect(rules[String(t)], `type ${t}`).toBeDefined();
    }
  });

  it('pins the specified numeric discriminators', () => {
    const want: Record<string, number> = {
      TransferFeeConfig: 1,
      MintCloseAuthority: 3,
      ConfidentialTransferMint: 4,
      DefaultAccountState: 6,
      NonTransferable: 9,
      InterestBearingConfig: 10,
      PermanentDelegate: 12,
      TransferHook: 14,
      MetadataPointer: 18,
      TokenMetadata: 19,
      GroupPointer: 20,
      TokenGroup: 21,
      GroupMemberPointer: 22,
      TokenGroupMember: 23,
      ScaledUiAmountConfig: 25,
      PausableConfig: 26,
    };
    for (const [name, value] of Object.entries(want)) {
      expect((ExtensionType as unknown as Record<string, number>)[name]).toBe(value);
      expect(EXTENSION_NAMES[value]).toBe(name);
    }
  });
});
