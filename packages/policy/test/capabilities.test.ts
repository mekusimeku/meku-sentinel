// Unit tests (synthetic evidence): calibration C5 — explainable, context-aware Token-2022 capability policy.
import { describe, expect, it } from 'vitest';
import type { EvidenceField, IssuerContextInput, MintExtension, PolicyEvidence } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy, validatePolicyConfig } from '@sentinel/policy';
import { buildIntent, buildValidEvidence, syntheticAddress } from '../../../tests/matrix/fixtures';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const ctx = (v: Partial<IssuerContextInput>, status: 'OK' | 'ERROR' = 'OK'): EvidenceField<IssuerContextInput> =>
  status === 'OK'
    ? { status, value: { listedOnCoinGecko: false, gtVerified: false, honeypot: 'unknown', ...v }, factIds: ['ev:market.issuer_context'], observedAt: null, fetchedAt: new Date(NOW - 2000).toISOString() }
    : { status, value: null, factIds: ['ev:market.issuer_context'], observedAt: null, fetchedAt: new Date(NOW - 2000).toISOString(), note: 'HTTP 401' };
const DELEGATE = syntheticAddress(60);
const HOOK = syntheticAddress(61);
const FEE_AUTHORITY = syntheticAddress(65);
const ext = {
  permanentDelegate: { type: 12, name: 'PermanentDelegate', known: true, detail: { delegate: DELEGATE } },
  noDelegate: { type: 12, name: 'PermanentDelegate', known: true, detail: { delegate: null } },
  hook: { type: 14, name: 'TransferHook', known: true, detail: { authority: null, programId: HOOK } },
  noHook: { type: 14, name: 'TransferHook', known: true, detail: { authority: null, programId: null } },
  latentHook: { type: 14, name: 'TransferHook', known: true, detail: { authority: syntheticAddress(64), programId: null } },
  nonTransferable: { type: 9, name: 'NonTransferable', known: true, detail: {} },
  frozenDefault: { type: 6, name: 'DefaultAccountState', known: true, detail: { state: 'Frozen' } },
  paused: { type: 26, name: 'PausableConfig', known: true, detail: { authority: null, paused: true } },
  metadata: { type: 18, name: 'MetadataPointer', known: true, detail: { authority: null, metadataAddress: null } },
  inertFee: { type: 1, name: 'TransferFeeConfig', known: true, detail: { transferFeeConfigAuthority: null, olderMaximumFee: '0', olderTransferFeeBasisPoints: 0, newerMaximumFee: '0', newerTransferFeeBasisPoints: 0 } },
  latentFee: { type: 1, name: 'TransferFeeConfig', known: true, detail: { transferFeeConfigAuthority: FEE_AUTHORITY, olderMaximumFee: '0', olderTransferFeeBasisPoints: 0, newerMaximumFee: '0', newerTransferFeeBasisPoints: 0 } },
  activeFee: { type: 1, name: 'TransferFeeConfig', known: true, detail: { transferFeeConfigAuthority: FEE_AUTHORITY, olderMaximumFee: '5000', olderTransferFeeBasisPoints: 50, newerMaximumFee: '5000', newerTransferFeeBasisPoints: 50 } },
} satisfies Record<string, MintExtension>;

function withMint(exts: MintExtension[], over: { freeze?: string | null; mintAuth?: string | null } = {}, issuer?: EvidenceField<IssuerContextInput>): PolicyEvidence {
  const e = buildValidEvidence(NOW);
  const m = e.mintAccount.value!;
  e.mintAccount = { ...e.mintAccount, value: { ...m, program: 'TOKEN_2022', ownerProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', dataLength: exts.length ? 400 : 82, extensions: exts, freezeAuthority: over.freeze ?? null, mintAuthority: over.mintAuth ?? null } };
  if (issuer) e.issuerContext = issuer;
  return e;
}
const run = (e: PolicyEvidence) => evaluatePolicy(buildIntent('250'), e, DEMO_CONSERVATIVE_V1, NOW);
const codes = (r: ReturnType<typeof run>) => r.reasons.map((x) => x.code);

describe('C5 administrative capabilities vs malicious behavior', () => {
  // Final review TOKEN2022-2: "provider-listed" (a CoinGecko coin id or GeckoTerminal-verified metadata) is what the signal is;
  // it is not vetting of the issuer. The outcome stays REVIEW (never ALLOW), and the text says so plainly.
  it('provider-listed (synthetic, PYUSD-shaped) active permanent delegate + hook => REVIEW PROVIDER_LISTED_ADMIN_CAPABILITY, never framed as legitimacy', () => {
    const r = run(withMint([ext.permanentDelegate, ext.hook, ext.metadata], { freeze: syntheticAddress(62), mintAuth: syntheticAddress(63) }, ctx({ listedOnCoinGecko: true, gtVerified: true })));
    expect(r.decision).toBe('REVIEW');
    expect(codes(r)).toContain('PROVIDER_LISTED_ADMIN_CAPABILITY');
    expect(codes(r)).not.toContain('DISALLOWED_EXTENSION');
    expect(codes(r)).toContain('ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION');
    const pd = r.capabilities!.find((c) => c.capability === 'PERMANENT_DELEGATE')!;
    expect(pd).toMatchObject({ class: 'ISSUER_ADMINISTRATION', active: true, controller: DELEGATE, disposition: 'REVIEW' });
    expect(pd.legitimateUses).toMatch(/stablecoin/i);
    expect(pd.basis).toMatch(/a CoinGecko coin id and GeckoTerminal-verified metadata/);
    expect(pd.basis).toMatch(/A listing is not vetting of the issuer and does not establish legitimacy/);
    expect(pd.basis).toMatch(/move or burn the tokens of every holder/);
    expect(pd.basis).toMatch(/a human must verify the issuer independently/);
    expect(pd.basis).toMatch(/never ALLOW/);
    const hook = r.capabilities!.find((c) => c.capability === 'TRANSFER_HOOK')!;
    expect(hook).toMatchObject({ controller: HOOK, disposition: 'REVIEW' });
    expect(hook.basis).toMatch(/restrict or block them, selling included/);
    expect(r.capabilities!.find((c) => c.capability === 'FREEZE_AUTHORITY')).toMatchObject({ disposition: 'REVIEW' });
    expect(r.reasons.find((x) => x.code === 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION')!.severity).toBe('INFO');
    expect(r.reasons.find((x) => x.code === 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION')!.message).toMatch(/neither evidence of malicious behavior nor evidence of legitimacy/);
    expect(r.reasons.find((x) => x.code === 'PROVIDER_LISTED_ADMIN_CAPABILITY')!.severity).toBe('REVIEW');
  });
  it('no server text frames a listing as legitimacy ("issuer-administered", "not a prohibition", "established issuer")', () => {
    for (const c of [ctx({ listedOnCoinGecko: true }), ctx({ gtVerified: true }), ctx({}), ctx({}, 'ERROR'), undefined]) {
      const r = run(withMint([ext.permanentDelegate, ext.hook], { freeze: syntheticAddress(62) }, c));
      const text = JSON.stringify([r.reasons, r.capabilities]);
      expect(text).not.toMatch(/issuer-administered|not a prohibition|established issuer|PYUSD/i);
    }
  });
  it('GeckoTerminal-verified metadata alone (the CoinGecko docs example is a meme coin) still only selects REVIEW, named as such', () => {
    const r = run(withMint([ext.permanentDelegate], {}, ctx({ listedOnCoinGecko: false, gtVerified: true })));
    expect(r.decision).toBe('REVIEW');
    const basis = r.capabilities![0]!.basis;
    expect(basis).toMatch(/CoinGecko reports a provider listing \(GeckoTerminal-verified metadata\)/);
    expect(basis).toMatch(/not vetting of the issuer/);
  });
  it('same capability without a provider listing (no coin id, no verified metadata) => BLOCK, explicitly not an allegation', () => {
    const r = run(withMint([ext.permanentDelegate], {}, ctx({ listedOnCoinGecko: false, gtVerified: false })));
    expect(r.decision).toBe('BLOCK');
    expect(codes(r)).toContain('DISALLOWED_EXTENSION');
    expect(r.capabilities![0]!.basis).toMatch(/not an allegation/);
    expect(r.capabilities![0]!.basis).toMatch(/CoinGecko reports no provider listing/);
    expect(r.capabilities![0]!.basis).toMatch(/blocked unless the token is provider-listed, and a listing would only select REVIEW/);
  });
  it('context unavailable or not provided => strict BLOCK (unchanged behavior)', () => {
    expect(run(withMint([ext.permanentDelegate], {}, ctx({}, 'ERROR'))).decision).toBe('BLOCK');
    expect(run(withMint([ext.hook]))).toMatchObject({ decision: 'BLOCK' });
  });
  it('hard incompatibilities stay BLOCK even for a provider-listed token', () => {
    for (const x of [ext.nonTransferable, ext.frozenDefault, ext.paused]) {
      const r = run(withMint([x], {}, ctx({ listedOnCoinGecko: true, gtVerified: true })));
      expect(r.decision, x.name).toBe('BLOCK');
    }
  });
  it('inert capabilities (no delegate, no hook program, zero fee without fee authority) are reported inactive and do not block', () => {
    const r = run(withMint([ext.noDelegate, ext.noHook, ext.inertFee, ext.metadata]));
    expect(r.decision).toBe('ALLOW');
    expect(r.capabilities!.filter((c) => c.capability !== 'METADATA').every((c) => c.active === false && c.disposition === 'ALLOW')).toBe(true);
  });
  // Release review CORRECTNESS-4: a hook authority with no program yet can install a sell-blocking hook at any time.
  it('latent transfer hook (no program, hook authority set) => REVIEW in every context, controller = the hook authority', () => {
    for (const c of [undefined, ctx({}, 'ERROR'), ctx({}), ctx({ listedOnCoinGecko: true, gtVerified: true })]) {
      const r = run(withMint([ext.latentHook], {}, c));
      expect(r.decision).toBe('REVIEW');
      expect(codes(r)).toContain('REVIEW_EXTENSION');
      expect(codes(r)).toContain('ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION');
      expect(codes(r)).not.toContain('DISALLOWED_EXTENSION');
      expect(r.capabilities!.find((x) => x.capability === 'TRANSFER_HOOK')).toMatchObject({ active: true, disposition: 'REVIEW', controller: syntheticAddress(64) });
    }
    // With a program set, the active hook keeps its context-dependent refusal (BLOCK / REVIEW), and the controller is the program.
    expect(run(withMint([ext.hook])).capabilities!.find((x) => x.capability === 'TRANSFER_HOOK')).toMatchObject({ active: true, disposition: 'BLOCK', controller: HOOK });
  });
  it('provider honeypot flag => BLOCK attributed to CoinGecko; "no"/"unknown" have no effect', () => {
    const yes = run(withMint([], {}, ctx({ honeypot: 'yes', listedOnCoinGecko: true })));
    expect(yes.decision).toBe('BLOCK');
    expect(yes.reasons.find((x) => x.code === 'PROVIDER_HONEYPOT_FLAG')!.message).toMatch(/provider-reported/);
    expect(run(withMint([], {}, ctx({ honeypot: 'no' }))).decision).toBe('ALLOW');
    expect(run(withMint([], {}, ctx({ honeypot: 'unknown' }))).decision).toBe('ALLOW');
  });
  it('property: no combination of context and active administrative capability ever yields ALLOW', () => {
    const contexts = [undefined, ctx({}, 'ERROR'), ctx({ listedOnCoinGecko: true }), ctx({ gtVerified: true }), ctx({ listedOnCoinGecko: true, gtVerified: true }), ctx({})];
    const sets = [[ext.permanentDelegate], [ext.hook], [ext.latentHook], [ext.latentFee], [ext.activeFee], [ext.permanentDelegate, ext.hook], [ext.paused], [ext.frozenDefault], [ext.nonTransferable]];
    for (const c of contexts) for (const s of sets) {
      expect(run(withMint(s, {}, c)).decision).not.toBe('ALLOW');
      expect(run(withMint([], { freeze: syntheticAddress(70) }, c)).decision).not.toBe('ALLOW');
      expect(run(withMint([], { mintAuth: syntheticAddress(71) }, c)).decision).not.toBe('ALLOW');
    }
  });
  it('without the published context rule, a provider listing does not soften anything, and the basis does not contradict itself', () => {
    const strict = { ...DEMO_CONSERVATIVE_V1, administrativeCapabilityContext: undefined };
    const r = evaluatePolicy(buildIntent('250'), withMint([ext.permanentDelegate], {}, ctx({ listedOnCoinGecko: true, gtVerified: true })), strict, NOW);
    expect(r.decision).toBe('BLOCK');
    const basis = r.capabilities![0]!.basis;
    // Final review TOKEN2022-6: the old text joined "established issuer context" with "...without an established issuer context is blocked".
    expect(basis).toMatch(/CoinGecko reports a provider listing/);
    expect(basis).toMatch(/blocks such a capability whatever the provider listing/);
    expect(basis).not.toMatch(/unless the token is provider-listed|without an established/);
  });
});

// Final review TOKEN2022-1: a zero fee is inert only when nobody can turn a fee on.
describe('TransferFeeConfig: zero fee with a live fee config authority is a latent power', () => {
  it('zero fee + fee config authority => REVIEW (REVIEW_EXTENSION), active, controller = the fee authority, basis states bps, maximum fee and who can change them', () => {
    for (const c of [undefined, ctx({}, 'ERROR'), ctx({}), ctx({ listedOnCoinGecko: true, gtVerified: true })]) {
      const r = run(withMint([ext.latentFee], {}, c));
      expect(r.decision).toBe('REVIEW');
      expect(codes(r)).toContain('REVIEW_EXTENSION');
      expect(codes(r)).toContain('ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION');
      const fee = r.capabilities!.find((x) => x.capability === 'TRANSFER_FEE')!;
      expect(fee).toMatchObject({ active: true, disposition: 'REVIEW', controller: FEE_AUTHORITY });
      expect(fee.basis).toMatch(/transfer fee is zero \(older fee 0 bps, maximum fee 0 raw units; newer fee 0 bps, maximum fee 0 raw units\)/);
      expect(fee.basis).toMatch(/transfer fee config authority \(the controller\) can change the fee, up to 10000 bps \(100%\)/);
    }
  });
  it('zero fee and no fee config authority => ALLOW, inactive, no controller, basis says nobody can change the fee', () => {
    const r = run(withMint([ext.inertFee]));
    expect(r.decision).toBe('ALLOW');
    const fee = r.capabilities!.find((x) => x.capability === 'TRANSFER_FEE')!;
    expect(fee).toMatchObject({ active: false, disposition: 'ALLOW', controller: null });
    expect(fee.basis).toMatch(/no transfer fee config authority is set, so nobody can change the fee/);
  });
  it('nonzero fee => REVIEW with the fee terms and the authority as controller', () => {
    const fee = run(withMint([ext.activeFee])).capabilities!.find((x) => x.capability === 'TRANSFER_FEE')!;
    expect(fee).toMatchObject({ active: true, disposition: 'REVIEW', controller: FEE_AUTHORITY });
    expect(fee.basis).toMatch(/a nonzero transfer fee is configured \(older fee 50 bps, maximum fee 5000 raw units; newer fee 50 bps, maximum fee 5000 raw units\)/);
  });
});

// Final review TOKEN2022-4: every capability held by a decoded authority names it.
describe('controllers: the decoded authority of each capability is reported', () => {
  const A = (n: number) => syntheticAddress(80 + n);
  const held: Array<[MintExtension, string, string]> = [
    [{ type: 1, name: 'TransferFeeConfig', known: true, detail: { transferFeeConfigAuthority: A(1), withdrawWithheldAuthority: A(9), olderMaximumFee: '10', olderTransferFeeBasisPoints: 5, newerMaximumFee: '10', newerTransferFeeBasisPoints: 5 } }, 'TRANSFER_FEE', A(1)],
    [{ type: 3, name: 'MintCloseAuthority', known: true, detail: { closeAuthority: A(2) } }, 'MINT_CLOSE_AUTHORITY', A(2)],
    [{ type: 4, name: 'ConfidentialTransferMint', known: true, detail: { authority: A(3), autoApproveNewAccounts: false, auditorElgamalPubkeyPresent: false } }, 'CONFIDENTIAL_TRANSFERS', A(3)],
    [{ type: 10, name: 'InterestBearingConfig', known: true, detail: { rateAuthority: A(4), currentRateBps: 10 } }, 'INTEREST_BEARING', A(4)],
    [{ type: 16, name: 'ConfidentialTransferFeeConfig', known: true, detail: { authority: A(5), harvestToMintEnabled: true } }, 'CONFIDENTIAL_TRANSFER_FEES', A(5)],
    [{ type: 25, name: 'ScaledUiAmountConfig', known: true, detail: { authority: A(6), multiplier: '1', newMultiplier: '1' } }, 'SCALED_UI_AMOUNT', A(6)],
    [{ type: 26, name: 'PausableConfig', known: true, detail: { authority: A(7), paused: false } }, 'PAUSABLE', A(7)],
    [{ type: 28, name: 'PermissionedBurn', known: true, detail: { authority: A(8) } }, 'PERMISSIONED_BURN', A(8)],
  ];
  it.each(held.map(([e, cap, who]) => [cap, e, who] as const))('%s reports its decoded authority as controller', (cap, e, who) => {
    const c = run(withMint([e])).capabilities!.find((x) => x.capability === cap)!;
    expect(c.controller).toBe(who);
  });
  it('an authority that is none (null or the zero key) is reported as no controller', () => {
    for (const none of [null, '11111111111111111111111111111111']) {
      const c = run(withMint([{ type: 26, name: 'PausableConfig', known: true, detail: { authority: none, paused: false } }])).capabilities!.find((x) => x.capability === 'PAUSABLE')!;
      expect(c.controller).toBeNull();
    }
  });
  const BAD_ADDRESSES = ['not-an-address <b>', 'So1111111111111111111111111111111111111111O', '1111', '0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl'];
  it('where the activation reads the authority, a value that is not a valid address is never echoed; the basis says it was not decoded and the capability is not ALLOW', () => {
    const zeroFee = { withdrawWithheldAuthority: null, olderMaximumFee: '0', olderTransferFeeBasisPoints: 0, newerMaximumFee: '0', newerTransferFeeBasisPoints: 0 };
    const nonzeroFee = { withdrawWithheldAuthority: null, olderMaximumFee: '10', olderTransferFeeBasisPoints: 5, newerMaximumFee: '10', newerTransferFeeBasisPoints: 5 };
    for (const bad of BAD_ADDRESSES) {
      for (const [e, cap, notDecoded] of [
        [{ type: 1, name: 'TransferFeeConfig', known: true, detail: { transferFeeConfigAuthority: bad, ...zeroFee } }, 'TRANSFER_FEE', /transfer fee config authority was not decoded/],
        [{ type: 1, name: 'TransferFeeConfig', known: true, detail: { transferFeeConfigAuthority: bad, ...nonzeroFee } }, 'TRANSFER_FEE', /transfer fee config authority was not decoded/],
        [{ type: 14, name: 'TransferHook', known: true, detail: { authority: bad, programId: null } }, 'TRANSFER_HOOK', /hook authority was not decoded/],
        [{ type: 12, name: 'PermanentDelegate', known: true, detail: { delegate: bad } }, 'PERMANENT_DELEGATE', /permanent delegate not decoded/],
      ] as Array<[MintExtension, string, RegExp]>) {
        const c = run(withMint([e])).capabilities!.find((x) => x.capability === cap)!;
        expect(c.controller, `${cap} ${bad}`).toBeNull();
        expect(c.disposition, `${cap} ${bad}`).not.toBe('ALLOW');
        expect(c.basis, `${cap} ${bad}`).toMatch(notDecoded);
        expect(c.basis).not.toContain(bad);
      }
    }
  });
  it('for every other capability a value that is not a valid address gives no controller and the policy rule applies unchanged (mint close stays ALLOW)', () => {
    const others: Array<[(who: string) => MintExtension, string]> = [
      [(who) => ({ type: 3, name: 'MintCloseAuthority', known: true, detail: { closeAuthority: who } }), 'MINT_CLOSE_AUTHORITY'],
      [(who) => ({ type: 4, name: 'ConfidentialTransferMint', known: true, detail: { authority: who, autoApproveNewAccounts: false, auditorElgamalPubkeyPresent: false } }), 'CONFIDENTIAL_TRANSFERS'],
      [(who) => ({ type: 10, name: 'InterestBearingConfig', known: true, detail: { rateAuthority: who, currentRateBps: 10 } }), 'INTEREST_BEARING'],
      [(who) => ({ type: 16, name: 'ConfidentialTransferFeeConfig', known: true, detail: { authority: who, harvestToMintEnabled: true } }), 'CONFIDENTIAL_TRANSFER_FEES'],
      [(who) => ({ type: 25, name: 'ScaledUiAmountConfig', known: true, detail: { authority: who, multiplier: '1', newMultiplier: '1' } }), 'SCALED_UI_AMOUNT'],
      [(who) => ({ type: 26, name: 'PausableConfig', known: true, detail: { authority: who, paused: false } }), 'PAUSABLE'],
      [(who) => ({ type: 28, name: 'PermissionedBurn', known: true, detail: { authority: who } }), 'PERMISSIONED_BURN'],
      // With a program set, the hook authority is not read: the program is the controller and the rule decides.
      [(who) => ({ type: 14, name: 'TransferHook', known: true, detail: { authority: who, programId: HOOK } }), 'TRANSFER_HOOK'],
    ];
    const valid = syntheticAddress(99);
    for (const [make, cap] of others) {
      const good = run(withMint([make(valid)])).capabilities!.find((x) => x.capability === cap)!;
      for (const bad of BAD_ADDRESSES) {
        const c = run(withMint([make(bad)])).capabilities!.find((x) => x.capability === cap)!;
        expect(c.controller, `${cap} ${bad}`).toBe(cap === 'TRANSFER_HOOK' ? HOOK : null);
        expect(c.disposition, `${cap} ${bad}`).toBe(good.disposition);
        expect(c.basis, `${cap} ${bad}`).toBe(good.basis);
        expect(c.basis).not.toMatch(/not decoded/);
      }
    }
    expect(run(withMint([others[0]![0]('1111')])).capabilities!.find((x) => x.capability === 'MINT_CLOSE_AUTHORITY')).toMatchObject({ controller: null, disposition: 'ALLOW' });
  });
  it('ConfidentialMintBurn stores no authority of its own: controller stays null', () => {
    const c = run(withMint([{ type: 24, name: 'ConfidentialMintBurn', known: true, detail: { valueLength: 196 } }])).capabilities!.find((x) => x.capability === 'CONFIDENTIAL_MINT_BURN')!;
    expect(c.controller).toBeNull();
  });
});

// Final review TOKEN2022-6: metadata / group types follow the policy's own rule; a basis never contradicts its disposition.
describe('metadata and group extensions follow the policy rules', () => {
  const pointer: MintExtension = { type: 18, name: 'MetadataPointer', known: true, detail: { authority: null, metadataAddress: null } };
  const tokenMetadata: MintExtension = { type: 19, name: 'TokenMetadata', known: true, detail: { updateAuthority: null, uriLength: 0 } };
  it('a policy that sets MetadataPointer (18) to BLOCK blocks it, with DISALLOWED_EXTENSION', () => {
    const p = { ...DEMO_CONSERVATIVE_V1, extensionRules: { ...DEMO_CONSERVATIVE_V1.extensionRules, '18': 'BLOCK' as const } };
    expect(validatePolicyConfig(p)).toEqual([]);
    const r = evaluatePolicy(buildIntent('250'), withMint([pointer]), p, NOW);
    expect(r.decision).toBe('BLOCK');
    expect(codes(r)).toContain('DISALLOWED_EXTENSION');
    expect(r.capabilities!.find((c) => c.capability === 'METADATA')).toMatchObject({ disposition: 'BLOCK' });
  });
  it('a policy that sets TokenMetadata (19) to REVIEW reviews it, with REVIEW_EXTENSION', () => {
    const p = { ...DEMO_CONSERVATIVE_V1, extensionRules: { ...DEMO_CONSERVATIVE_V1.extensionRules, '19': 'REVIEW' as const } };
    const r = evaluatePolicy(buildIntent('250'), withMint([tokenMetadata]), p, NOW);
    expect(r.decision).toBe('REVIEW');
    expect(codes(r)).toContain('REVIEW_EXTENSION');
  });
  it('a policy without a rule for 18 falls back to unknownExtension (BLOCK here), never ALLOW', () => {
    const rules: Record<string, 'ALLOW' | 'REVIEW' | 'BLOCK'> = { ...DEMO_CONSERVATIVE_V1.extensionRules };
    delete rules['18'];
    const p = { ...DEMO_CONSERVATIVE_V1, extensionRules: rules, unknownExtension: 'BLOCK' as const };
    expect(validatePolicyConfig(p)).toEqual([]);
    const r = evaluatePolicy(buildIntent('250'), withMint([pointer]), p, NOW);
    expect(r.decision).not.toBe('ALLOW');
    expect(r.decision).toBe('BLOCK');
    expect(r.capabilities!.find((c) => c.capability === 'METADATA')!.disposition).toBe('BLOCK');
  });
  it('the published policy still allows metadata and group pointers', () => {
    expect(run(withMint([pointer, tokenMetadata])).decision).toBe('ALLOW');
  });
  it('no capability basis says a rule applies ("rule BLOCK." / "rule REVIEW.") next to disposition ALLOW', () => {
    const variants = [
      DEMO_CONSERVATIVE_V1,
      { ...DEMO_CONSERVATIVE_V1, extensionRules: { ...DEMO_CONSERVATIVE_V1.extensionRules, '18': 'BLOCK' as const, '19': 'REVIEW' as const } },
      { ...DEMO_CONSERVATIVE_V1, administrativeCapabilityContext: undefined },
    ];
    const sets = [[pointer, tokenMetadata], [ext.permanentDelegate], [ext.latentFee], [ext.inertFee, ext.noDelegate, ext.noHook], [ext.hook, ext.metadata]];
    for (const p of variants) for (const s of sets) for (const c of [undefined, ctx({ listedOnCoinGecko: true })]) {
      const r = evaluatePolicy(buildIntent('250'), withMint(s, {}, c), p, NOW);
      for (const cap of r.capabilities!) {
        if (cap.disposition === 'ALLOW') expect(cap.basis, cap.capability).not.toMatch(/rule (BLOCK|REVIEW)\.|is blocked|selects REVIEW instead/);
      }
    }
  });
});

