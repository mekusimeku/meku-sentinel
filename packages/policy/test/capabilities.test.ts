// Unit tests (synthetic evidence): calibration C5 — explainable, context-aware Token-2022 capability policy.
import { describe, expect, it } from 'vitest';
import type { EvidenceField, IssuerContextInput, MintExtension, PolicyEvidence } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { buildIntent, buildValidEvidence, syntheticAddress } from '../../../tests/matrix/fixtures';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const ctx = (v: Partial<IssuerContextInput>, status: 'OK' | 'ERROR' = 'OK'): EvidenceField<IssuerContextInput> =>
  status === 'OK'
    ? { status, value: { listedOnCoinGecko: false, gtVerified: false, honeypot: 'unknown', ...v }, factIds: ['ev:market.issuer_context'], observedAt: null, fetchedAt: new Date(NOW - 2000).toISOString() }
    : { status, value: null, factIds: ['ev:market.issuer_context'], observedAt: null, fetchedAt: new Date(NOW - 2000).toISOString(), note: 'HTTP 401' };
const DELEGATE = syntheticAddress(60);
const HOOK = syntheticAddress(61);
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
  it('PYUSD-like: active permanent delegate + established issuer context => REVIEW (issuer-administered), explained, not blocked', () => {
    const r = run(withMint([ext.permanentDelegate, ext.hook, ext.metadata], { freeze: syntheticAddress(62), mintAuth: syntheticAddress(63) }, ctx({ listedOnCoinGecko: true, gtVerified: true })));
    expect(r.decision).toBe('REVIEW');
    expect(codes(r)).toContain('ISSUER_ADMINISTERED_ASSET');
    expect(codes(r)).not.toContain('DISALLOWED_EXTENSION');
    expect(codes(r)).toContain('ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION');
    const pd = r.capabilities!.find((c) => c.capability === 'PERMANENT_DELEGATE')!;
    expect(pd).toMatchObject({ class: 'ISSUER_ADMINISTRATION', active: true, controller: DELEGATE, disposition: 'REVIEW' });
    expect(pd.legitimateUses).toMatch(/stablecoin/i);
    expect(pd.basis).toMatch(/not a prohibition/);
    expect(r.capabilities!.find((c) => c.capability === 'TRANSFER_HOOK')).toMatchObject({ controller: HOOK, disposition: 'REVIEW' });
    expect(r.capabilities!.find((c) => c.capability === 'FREEZE_AUTHORITY')).toMatchObject({ disposition: 'REVIEW' });
    expect(r.reasons.find((x) => x.code === 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION')!.severity).toBe('INFO');
  });
  it('same capability without established context (unlisted, unverified) => BLOCK, explicitly not an allegation', () => {
    const r = run(withMint([ext.permanentDelegate], {}, ctx({ listedOnCoinGecko: false, gtVerified: false })));
    expect(r.decision).toBe('BLOCK');
    expect(codes(r)).toContain('DISALLOWED_EXTENSION');
    expect(r.capabilities![0]!.basis).toMatch(/not an allegation/);
  });
  it('context unavailable or not provided => strict BLOCK (unchanged behavior)', () => {
    expect(run(withMint([ext.permanentDelegate], {}, ctx({}, 'ERROR'))).decision).toBe('BLOCK');
    expect(run(withMint([ext.hook]))).toMatchObject({ decision: 'BLOCK' });
  });
  it('hard incompatibilities stay BLOCK even for an established issuer', () => {
    for (const x of [ext.nonTransferable, ext.frozenDefault, ext.paused]) {
      const r = run(withMint([x], {}, ctx({ listedOnCoinGecko: true, gtVerified: true })));
      expect(r.decision, x.name).toBe('BLOCK');
    }
  });
  it('inert capabilities (no delegate, no hook program) are reported inactive and do not block', () => {
    const r = run(withMint([ext.noDelegate, ext.noHook, ext.metadata]));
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
    const sets = [[ext.permanentDelegate], [ext.hook], [ext.latentHook], [ext.permanentDelegate, ext.hook], [ext.paused], [ext.frozenDefault], [ext.nonTransferable]];
    for (const c of contexts) for (const s of sets) {
      expect(run(withMint(s, {}, c)).decision).not.toBe('ALLOW');
      expect(run(withMint([], { freeze: syntheticAddress(70) }, c)).decision).not.toBe('ALLOW');
      expect(run(withMint([], { mintAuth: syntheticAddress(71) }, c)).decision).not.toBe('ALLOW');
    }
  });
  it('without the published context rule, established context does not soften anything', () => {
    const strict = { ...DEMO_CONSERVATIVE_V1, administrativeCapabilityContext: undefined };
    const r = evaluatePolicy(buildIntent('250'), withMint([ext.permanentDelegate], {}, ctx({ listedOnCoinGecko: true, gtVerified: true })), strict, NOW);
    expect(r.decision).toBe('BLOCK');
  });
});
