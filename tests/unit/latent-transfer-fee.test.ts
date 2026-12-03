/**
 * FIXTURE test (synthetic Token-2022 account bytes, fake fetch; no network): real mint decoder -> real collector -> real
 * kernel. A TransferFeeConfig whose fee is zero but whose transfer fee config authority is set is a latent power: the
 * authority can schedule a fee of up to 10000 bps (100%) with any maximum fee after the agent acquires (SetTransferFee,
 * effective two epochs later). It is REVIEW, never ALLOW, and the authority is reported as controller (final review
 * TOKEN2022-1 and TOKEN2022-4). Only a zero fee with no fee config authority is inert.
 */
import { describe, expect, it } from 'vitest';
import { TOKEN_2022_PROGRAM_ID } from '@sentinel/contracts';
import { collectMandatoryEvidence, decodeMintAccount } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1, evaluatePolicy } from '@sentinel/policy';
import { addr, decodeKey, encodeSplMint, fakeEnv } from '../../packages/evidence/test/fixtures/world';
import { INTENT, MINT, usdcWorld } from './worker-harness';

const FEE_AUTHORITY = addr(87);
const WITHDRAW_AUTHORITY = addr(88);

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

/** TransferFeeConfig (108 bytes): config authority, withdraw authority, withheld amount, older fee, newer fee. */
function transferFee(o: { authority: string | null; olderBps: number; newerBps: number; maxFee: bigint }): Uint8Array {
  const v = new Uint8Array(108);
  const dv = new DataView(v.buffer);
  if (o.authority) v.set(decodeKey(o.authority), 0);
  v.set(decodeKey(WITHDRAW_AUTHORITY), 32);
  dv.setBigUint64(64, 0n, true); // withheld amount
  dv.setBigUint64(72, 600n, true); // older epoch
  dv.setBigUint64(80, o.maxFee, true);
  dv.setUint16(88, o.olderBps, true);
  dv.setBigUint64(90, 600n, true); // newer epoch
  dv.setBigUint64(98, o.maxFee, true);
  dv.setUint16(106, o.newerBps, true);
  return v;
}

async function decide(accountData: Uint8Array) {
  const f = fakeEnv(usdcWorld({ owner: TOKEN_2022_PROGRAM_ID, accountData }));
  const b = await collectMandatoryEvidence(f.deps(), MINT, DEMO_CONSERVATIVE_V1);
  return evaluatePolicy(INTENT, b.evidence, DEMO_CONSERVATIVE_V1, f.clock.now());
}

describe('Token-2022 TransferFeeConfig through the real decoder', () => {
  it('zero fee but a live fee config authority => REVIEW, capability active, controller = the fee config authority', async () => {
    const data = token2022([{ type: 1, value: transferFee({ authority: FEE_AUTHORITY, olderBps: 0, newerBps: 0, maxFee: 0n }) }]);
    expect(decodeMintAccount(TOKEN_2022_PROGRAM_ID, data).extensions[0]?.detail).toMatchObject({ transferFeeConfigAuthority: FEE_AUTHORITY, olderTransferFeeBasisPoints: 0, newerTransferFeeBasisPoints: 0 });
    const r = await decide(data);
    expect(r.decision).toBe('REVIEW');
    expect(r.reasons.map((x) => x.code)).toEqual(expect.arrayContaining(['REVIEW_EXTENSION', 'ADMINISTRATIVE_CAPABILITY_NOT_ALLEGATION']));
    const fee = r.capabilities?.find((c) => c.capability === 'TRANSFER_FEE');
    expect(fee).toMatchObject({ active: true, disposition: 'REVIEW', controller: FEE_AUTHORITY });
    expect(fee?.basis).toMatch(/older fee 0 bps, maximum fee 0 raw units; newer fee 0 bps, maximum fee 0 raw units/);
    expect(fee?.basis).toMatch(/up to 10000 bps \(100%\)/);
  });

  it('a 100% fee with the largest maximum fee => REVIEW, and the basis states the magnitude', async () => {
    const r = await decide(token2022([{ type: 1, value: transferFee({ authority: FEE_AUTHORITY, olderBps: 10_000, newerBps: 10_000, maxFee: 2n ** 64n - 1n }) }]));
    expect(r.decision).toBe('REVIEW');
    expect(r.capabilities?.find((c) => c.capability === 'TRANSFER_FEE')?.basis).toMatch(/older fee 10000 bps, maximum fee 18446744073709551615 raw units/);
  });

  it('zero fee and no fee config authority => inert, ALLOW (reported inactive, no controller)', async () => {
    const r = await decide(token2022([{ type: 1, value: transferFee({ authority: null, olderBps: 0, newerBps: 0, maxFee: 0n }) }]));
    expect(r.decision).toBe('ALLOW');
    expect(r.capabilities?.find((c) => c.capability === 'TRANSFER_FEE')).toMatchObject({ active: false, disposition: 'ALLOW', controller: null });
  });
});
