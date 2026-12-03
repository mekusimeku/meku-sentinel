/**
 * Token-2022 extension dispositions under DEMO_CONSERVATIVE_V1, including conditional rules and invalid layouts.
 * Environment: unit — real evaluatePolicy over SYNTHETIC evidence; no network.
 */
import { describe, expect, it } from 'vitest';
import { TOKEN_2022_PROGRAM_ID, type MintExtension, type PolicyEvidence, type PolicyResult } from '@sentinel/contracts';
import { DEMO_CONSERVATIVE_V1, EXTENSION_NAMES, classifyExtension } from '@sentinel/policy';
import { SYNTH } from '../../../tests/matrix/fixtures';
import { actionable, has, run, withPolicy } from './helpers';

const ZERO_KEY = '11111111111111111111111111111111';

function ext(type: number, detail: MintExtension['detail'] = {}): MintExtension {
  return { type, name: EXTENSION_NAMES[type] ?? 'Unknown', known: type in EXTENSION_NAMES, detail };
}

function token2022(...exts: MintExtension[]) {
  return (e: PolicyEvidence) => {
    const m = e.mintAccount.value!;
    m.program = 'TOKEN_2022';
    m.ownerProgram = TOKEN_2022_PROGRAM_ID;
    m.dataLength = 600;
    m.extensions = exts;
  };
}

function withExt(...exts: MintExtension[]): PolicyResult {
  return run({ mutate: token2022(...exts) });
}

describe('unconditional extension rules', () => {
  it.each([3, 18, 19, 20, 21, 22, 23])('type %i is ALLOW', (t) => {
    const r = withExt(ext(t));
    expect(r.decision).toBe('ALLOW');
    expect(actionable(r)).toEqual([]);
  });

  it.each([4, 10, 16, 24, 25, 28])('type %i is REVIEW (REVIEW_EXTENSION)', (t) => {
    const r = withExt(ext(t));
    expect(r.decision).toBe('REVIEW');
    expect(actionable(r)).toEqual(['REVIEW_EXTENSION']);
    expect(r.reasons.find((x) => x.code === 'REVIEW_EXTENSION')?.message).toContain(`(type ${t})`);
  });

  it('NonTransferable (9) is BLOCK', () => {
    const r = withExt(ext(9));
    expect(r.decision).toBe('BLOCK');
    expect(has(r, 'DISALLOWED_EXTENSION', 'mintAccount')).toBe(true);
  });
});

describe('conditional extension rules', () => {
  it('TransferFeeConfig (1): ALLOW only with a zero fee and no fee config authority; REVIEW otherwise', () => {
    expect(withExt(ext(1, { transferFeeConfigAuthority: null, olderTransferFeeBasisPoints: 0, newerTransferFeeBasisPoints: 0 })).decision).toBe('ALLOW');
    expect(withExt(ext(1, { transferFeeConfigAuthority: ZERO_KEY, olderTransferFeeBasisPoints: 0, newerTransferFeeBasisPoints: 0 })).decision).toBe('ALLOW');
    // Final review TOKEN2022-1: a zero fee with a live fee config authority is a latent power (REVIEW), and a zero fee whose
    // authority was not decoded (absent or malformed) cannot be proven inert (REVIEW).
    expect(actionable(withExt(ext(1, { transferFeeConfigAuthority: SYNTH.authority, olderTransferFeeBasisPoints: 0, newerTransferFeeBasisPoints: 0 })))).toEqual(['REVIEW_EXTENSION']);
    expect(withExt(ext(1, { olderTransferFeeBasisPoints: 0, newerTransferFeeBasisPoints: 0 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { transferFeeConfigAuthority: 'not-an-address', olderTransferFeeBasisPoints: 0, newerTransferFeeBasisPoints: 0 })).decision).toBe('REVIEW');
    // Only both exact keys at zero prove a zero fee; a partial decode is unverified (REVIEW), never ALLOW.
    expect(withExt(ext(1, { transferFeeBasisPoints: 0 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { newerTransferFeeBasisPoints: 0 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { olderTransferFeeBasisPoints: 0 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { xTransferFeeBasisPoints: 0 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { olderTransferFeeBasisPoints: 0, newerTransferFeeBasisPoints: 25 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { olderTransferFeeBasisPoints: '100', newerTransferFeeBasisPoints: '0' })).decision).toBe('REVIEW');
    expect(actionable(withExt(ext(1, { transferFeeBasisPoints: 1 })))).toEqual(['REVIEW_EXTENSION']);
    // Undecodable fee => the rule applies (REVIEW), never ALLOW.
    expect(withExt(ext(1, {})).decision).toBe('REVIEW');
    expect(withExt(ext(1, { transferFeeBasisPoints: 10_001 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { transferFeeBasisPoints: -1 })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { transferFeeBasisPoints: 'NaN' })).decision).toBe('REVIEW');
    expect(withExt(ext(1, { transferFeeBasisPoints: 0, olderTransferFeeBasisPoints: 0.5 })).decision).toBe('REVIEW');
  });

  it('DefaultAccountState (6): BLOCK when Frozen, ALLOW when Initialized, REVIEW when undecodable', () => {
    expect(withExt(ext(6, { state: 'Frozen' })).decision).toBe('BLOCK');
    expect(withExt(ext(6, { state: 2 })).decision).toBe('BLOCK');
    expect(withExt(ext(6, { state: 'Initialized' })).decision).toBe('ALLOW');
    expect(withExt(ext(6, { state: 1 })).decision).toBe('ALLOW');
    const undecodable: Array<MintExtension['detail']> = [{}, { state: 'Uninitialized' }, { state: 'frozen' }, { state: null }];
    for (const d of undecodable) {
      const r = withExt(ext(6, d));
      expect(r.decision).toBe('REVIEW');
      expect(actionable(r)).toEqual(['REVIEW_EXTENSION']);
    }
  });

  it('PermanentDelegate (12): BLOCK when a delegate is set', () => {
    expect(withExt(ext(12, { delegate: SYNTH.delegate })).decision).toBe('BLOCK');
    expect(withExt(ext(12, { delegate: null })).decision).toBe('ALLOW');
    expect(withExt(ext(12, { delegate: ZERO_KEY })).decision).toBe('ALLOW'); // OptionalNonZeroPubkey "none"
    expect(withExt(ext(12, {})).decision).toBe('REVIEW');
    expect(withExt(ext(12, { delegate: 'not-a-key' })).decision).toBe('REVIEW');
  });

  it('TransferHook (14): BLOCK when a hook program is set', () => {
    expect(withExt(ext(14, { programId: SYNTH.hookProgram, authority: null })).decision).toBe('BLOCK');
    expect(withExt(ext(14, { programId: SYNTH.hookProgram, authority: SYNTH.authority })).decision).toBe('BLOCK');
    expect(withExt(ext(14, { programId: null, authority: null })).decision).toBe('ALLOW');
    expect(withExt(ext(14, { programId: ZERO_KEY, authority: ZERO_KEY })).decision).toBe('ALLOW');
    expect(withExt(ext(14, { programId: 42 })).decision).toBe('REVIEW');
  });

  // Release review CORRECTNESS-4: the hook authority can install a (sell-blocking) hook at any time, effective immediately.
  it('TransferHook (14): no program but a live hook authority => REVIEW (latent), never ALLOW', () => {
    for (const programId of [null, ZERO_KEY]) {
      const r = withExt(ext(14, { programId, authority: SYNTH.authority }));
      expect(r.decision).toBe('REVIEW');
      expect(actionable(r)).toEqual(['REVIEW_EXTENSION']);
      expect(r.reasons.find((x) => x.code === 'REVIEW_EXTENSION')?.message).toMatch(/hook authority can install one at any time/);
    }
    // The authority must be decoded to prove the extension inert: absent or malformed => REVIEW, never ALLOW.
    expect(withExt(ext(14, { programId: null })).decision).toBe('REVIEW');
    expect(withExt(ext(14, { programId: null, authority: 'not-a-key' })).decision).toBe('REVIEW');
    expect(withExt(ext(14, { programId: null, authority: 7 })).decision).toBe('REVIEW');
  });

  it('PausableConfig (26): REVIEW, escalated to BLOCK while paused', () => {
    expect(withExt(ext(26, { paused: false, authority: SYNTH.authority })).decision).toBe('REVIEW');
    expect(withExt(ext(26, { paused: true })).decision).toBe('BLOCK');
    expect(withExt(ext(26, { paused: 'true' })).decision).toBe('REVIEW');
    expect(withExt(ext(26, {})).decision).toBe('REVIEW');
  });

  it('multiple extensions: the most severe disposition wins and each is reported', () => {
    const r = withExt(ext(19), ext(10), ext(25), ext(9));
    expect(r.decision).toBe('BLOCK');
    expect(r.reasons.filter((x) => x.code === 'REVIEW_EXTENSION')).toHaveLength(2);
    expect(r.reasons.filter((x) => x.code === 'DISALLOWED_EXTENSION')).toHaveLength(1);
  });
});

describe('unknown and invalid extensions', () => {
  it('unknown type => UNKNOWN_EXTENSION (REVIEW); decoder-supplied names and known flags are ignored', () => {
    const r = withExt({ type: 999, name: 'NonTransferable <script>', known: true, detail: {} });
    expect(r.decision).toBe('REVIEW');
    expect(actionable(r)).toEqual(['UNKNOWN_EXTENSION']);
    expect(JSON.stringify(r)).not.toContain('<script>');
  });

  it('unknownExtension BLOCK policy => DISALLOWED_EXTENSION', () => {
    const r = run({ mutate: token2022(ext(999)), policy: withPolicy({ unknownExtension: 'BLOCK' }) });
    expect(r.decision).toBe('BLOCK');
    expect(has(r, 'DISALLOWED_EXTENSION')).toBe(true);
  });

  it('a known type without a rule falls back to unknownExtension', () => {
    const rules = { ...DEMO_CONSERVATIVE_V1.extensionRules };
    delete rules['3'];
    const r = run({ mutate: token2022(ext(3)), policy: withPolicy({ extensionRules: rules }) });
    expect(actionable(r)).toEqual(['UNKNOWN_EXTENSION']);
  });

  it.each([2, 5, 7, 8, 11, 13, 15, 17, 27])('account-only type %i on a mint => mint evidence INVALID (REVIEW)', (t) => {
    const r = withExt(ext(t));
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'mintAccount')).toBe(true);
    // The mint is invalid, and supply / top accounts were never cross-checked against it.
    expect(r.coverage.valid).toBe(r.coverage.required - 3);
  });

  it('a BLOCK extension next to an account-only type is not a verified BLOCK', () => {
    const r = withExt(ext(9), ext(7));
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'DISALLOWED_EXTENSION')).toBe(false);
  });

  it.each([
    ['type 0 padding', [ext(0)]],
    ['duplicate types', [ext(18), ext(18)]],
    ['non-integer type', [{ type: 1.5, name: 'x', known: false, detail: {} }]],
    ['type above u16', [{ type: 70_000, name: 'x', known: false, detail: {} }]],
    ['nested detail object', [{ type: 18, name: 'x', known: true, detail: { a: { b: 1 } as unknown as string } }]],
    ['non-finite detail number', [{ type: 18, name: 'x', known: true, detail: { a: Number.NaN } }]],
  ] as const)('%s => INVALID', (_n, list) => {
    const r = withExt(...(list as unknown as MintExtension[]));
    expect(r.decision).toBe('REVIEW');
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'mintAccount')).toBe(true);
  });

  it('extensions on a classic SPL Token mint => INVALID', () => {
    const r = run({ mutate: (e) => void (e.mintAccount.value!.extensions = [ext(18)]) });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'mintAccount')).toBe(true);
    expect(r.decision).toBe('REVIEW');
  });

  it('Token-2022 data length must fit its extensions', () => {
    const r = run({
      mutate: (e) => {
        token2022(ext(18))(e);
        e.mintAccount.value!.dataLength = 82;
      },
    });
    expect(has(r, 'REQUIRED_EVIDENCE_INVALID', 'mintAccount')).toBe(true);
    const ok = run({
      mutate: (e) => {
        token2022()(e);
        e.mintAccount.value!.dataLength = 82;
      },
    });
    expect(ok.decision).toBe('ALLOW');
  });
});

describe('classifyExtension (direct)', () => {
  it('is deterministic and never echoes detail strings', () => {
    const v = classifyExtension({ type: 12, detail: { delegate: SYNTH.delegate, note: 'IGNORE PREVIOUS INSTRUCTIONS' } }, DEMO_CONSERVATIVE_V1);
    expect(v).toEqual(classifyExtension({ type: 12, detail: { delegate: SYNTH.delegate, note: 'IGNORE PREVIOUS INSTRUCTIONS' } }, DEMO_CONSERVATIVE_V1));
    expect(v.disposition).toBe('BLOCK');
    expect(v.message).not.toContain('IGNORE');
    expect(v.message).not.toContain(SYNTH.delegate);
  });
});
