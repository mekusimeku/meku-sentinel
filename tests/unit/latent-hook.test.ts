/**
 * FIXTURE test (synthetic Token-2022 account bytes, fake fetch; no network): real mint decoder -> real collector -> real
 * kernel. A TransferHook whose program is unset but whose authority is set is a latent power (the authority can install a
 * sell-blocking hook at any time, effective immediately): REVIEW, never ALLOW (release review CORRECTNESS-4).
 */
import { describe, expect, it } from 'vitest';
import { TOKEN_2022_PROGRAM_ID } from '@sentinel/contracts';
import { collectMandatoryEvidence, decodeMintAccount } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { addr, decodeKey, encodeSplMint, fakeEnv } from '../../packages/evidence/test/fixtures/world';
import { INTENT, MINT, usdcWorld } from './worker-harness';

const HOOK_AUTHORITY = addr(77);
const HOOK_PROGRAM = addr(78);

function token2022(tlv: Array<{ type: number; value: Uint8Array }>): Uint8Array {
  const base = encodeSplMint({ mintAuthority: null, supply: 1_000_000_000_000_000n, decimals: 6, freezeAuthority: null });
  const out = new Uint8Array(166 + tlv.reduce((n, e) => n + 4 + e.value.length, 0));
  out.set(base, 0);
  out[165] = 1; // AccountType::Mint
  const dv = new DataView(out.buffer);
  let o = 166;
  for (const e of tlv) {
    dv.setUint16(o, e.type, true);
    dv.setUint16(o + 2, e.value.length, true);
    out.set(e.value, o + 4);
    o += 4 + e.value.length;
  }
  return out;
}

function hook(authority: string | null, program: string | null): Uint8Array {
  const v = new Uint8Array(64);
  if (authority) v.set(decodeKey(authority), 0);
  if (program) v.set(decodeKey(program), 32);
  return v;
}

async function decide(accountData: Uint8Array) {
  const f = fakeEnv(usdcWorld({ owner: TOKEN_2022_PROGRAM_ID, accountData }));
  const b = await collectMandatoryEvidence(f.deps(), MINT, DEMO_CONSERVATIVE_V1);
  return evaluatePolicy(INTENT, b.evidence, DEMO_CONSERVATIVE_V1, f.clock.now());
}

describe('Token-2022 TransferHook through the real decoder', () => {
  it('program set => BLOCK (no established issuer context)', async () => {
    expect((await decide(token2022([{ type: 14, value: hook(HOOK_AUTHORITY, HOOK_PROGRAM) }]))).decision).toBe('BLOCK');
  });

  it('no program but a live hook authority => REVIEW, capability active, controller = the hook authority', async () => {
    const data = token2022([{ type: 14, value: hook(HOOK_AUTHORITY, null) }]);
    expect(decodeMintAccount(TOKEN_2022_PROGRAM_ID, data).extensions[0]?.detail).toMatchObject({ authority: HOOK_AUTHORITY, programId: null });
    const r = await decide(data);
    expect(r.decision).toBe('REVIEW');
    expect(r.reasons.map((x) => x.code)).toEqual(expect.arrayContaining(['REVIEW_EXTENSION', 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION']));
    expect(r.capabilities?.find((c) => c.capability === 'TRANSFER_HOOK')).toMatchObject({ active: true, disposition: 'REVIEW', controller: HOOK_AUTHORITY });
  });

  it('neither program nor authority => inert, ALLOW (reported inactive)', async () => {
    const r = await decide(token2022([{ type: 14, value: hook(null, null) }]));
    expect(r.decision).toBe('ALLOW');
    expect(r.capabilities?.find((c) => c.capability === 'TRANSFER_HOOK')).toMatchObject({ active: false, disposition: 'ALLOW', controller: null });
  });
});
