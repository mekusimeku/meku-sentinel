/**
 * UNIT tests: REPLAY_FIXTURE bundles (synthetic, clearly labelled, no network).
 */
import { describe, expect, it } from 'vitest';
import { base58Encode, evidenceDigest, factDigest, isSolanaAddress, parseDecimal, Rational, sha256Hex } from '@sentinel/contracts';
import {
  applyReplayChange,
  buildSyntheticBundle,
  SYNTHETIC_BASELINE,
  SYNTHETIC_POOL_PRIMARY,
  SYNTHETIC_POOL_SECONDARY,
  SYNTHETIC_QUOTE_MINT,
  SYNTHETIC_REPLAY_MINT,
  SYNTHETIC_UNKNOWN_EXTENSION_TYPE,
  EXTENSION_TYPE_NAMES,
} from '@sentinel/evidence';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

async function derived(label: string): Promise<string> {
  const hex = await sha256Hex(label);
  return base58Encode(Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16))));
}

describe('synthetic constants', () => {
  it('fixed synthetic addresses are the documented sha256 derivations', async () => {
    expect(SYNTHETIC_REPLAY_MINT).toBe(await derived('meku-sentinel/replay-fixture/mint/v1'));
    expect(SYNTHETIC_POOL_PRIMARY).toBe(await derived('meku-sentinel/replay-fixture/pool/1'));
    expect(SYNTHETIC_POOL_SECONDARY).toBe(await derived('meku-sentinel/replay-fixture/pool/2'));
    // lead integration: the replay counterpart is the real USDC mint so the synthetic pool is eligible under demo-conservative-v1
    expect(SYNTHETIC_QUOTE_MINT).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    for (const a of [SYNTHETIC_REPLAY_MINT, SYNTHETIC_POOL_PRIMARY, SYNTHETIC_POOL_SECONDARY, SYNTHETIC_QUOTE_MINT]) expect(isSolanaAddress(a)).toBe(true);
    expect(EXTENSION_TYPE_NAMES[SYNTHETIC_UNKNOWN_EXTENSION_TYPE]).toBeUndefined();
  });
});

describe('buildSyntheticBundle (unit)', () => {
  it('baseline: every field OK, all facts REPLAY_FIXTURE with replay:// routes, digests valid', async () => {
    const b = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE }, NOW);
    const e = b.evidence;
    for (const k of ['network', 'mintAccount', 'supplyCheck', 'topAccounts', 'pool', 'pricePrimary', 'priceSecondary', 'return5m'] as const) expect(e[k].status, k).toBe('OK');
    expect(e.pool.value).toMatchObject({ address: SYNTHETIC_POOL_PRIMARY, reserveUsd: '1000000', candidates: 2 });
    expect(e.pricePrimary.value?.priceUsd).toBe('2');
    expect(e.priceSecondary.value?.priceUsd).toBe('2');
    expect(e.pricePrimary.observedAt).toBe(new Date(NOW - 5000).toISOString());
    expect(e.mintAccount.value).toMatchObject({ state: 'MINT', program: 'SPL_TOKEN', mintAuthority: null, freezeAuthority: null, extensions: [] });
    expect(b.calls).toEqual([]);
    expect(b.pools.map((p) => p.address)).toEqual([SYNTHETIC_POOL_PRIMARY, SYNTHETIC_POOL_SECONDARY]);
    for (const f of b.facts) {
      expect(f.source).toBe('REPLAY_FIXTURE');
      expect(f.route.startsWith('replay://fixture/')).toBe(true);
      expect(f.provenanceUrl).toBeNull();
      expect(f.limitations[0]).toContain('synthetic');
      const { digest, ...rest } = f;
      expect(await factDigest(rest)).toBe(digest);
    }
    await expect(evidenceDigest(b.facts)).resolves.toMatch(/^[0-9a-f]{64}$/);
    // low concentration: top-10 share = 7.75%
    const top10 = (e.topAccounts.value?.rawAmounts ?? []).slice(0, 10).reduce((s, a) => s + BigInt(a), 0n);
    expect(Rational.of(top10, BigInt(e.supplyCheck.value?.supplyRaw ?? '1')).eq(parseDecimal('0.0775'))).toBe(true);
  });

  it.each(['0', '0.05', '0.050001', '0.2', '1.999999'])('secondary price diverges by exactly %s', async (d) => {
    const b = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE, priceDivergence: d }, NOW);
    const p1 = parseDecimal(b.evidence.pricePrimary.value?.priceUsd ?? '');
    const p2 = parseDecimal(b.evidence.priceSecondary.value?.priceUsd ?? '');
    const div = p1.sub(p2).abs().div(p1.add(p2).div(Rational.of(2n)));
    expect(div.eq(parseDecimal(d))).toBe(true);
    expect(b.evidence.priceSecondary.observedAt).toBe(b.evidence.pricePrimary.observedAt);
  });

  it('LOWER_RESERVE / zero / null reserve', async () => {
    const low = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, applyReplayChange({ ...SYNTHETIC_BASELINE }, 'LOWER_RESERVE'), NOW);
    expect(low.evidence.pool.value?.reserveUsd).toBe('1000');
    const zero = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE, reserveUsd: '0' }, NOW);
    expect(zero.evidence.pool).toMatchObject({ status: 'OK', value: { reserveUsd: '0', candidates: 0 } });
    expect(zero.pools).toEqual([]);
    const none = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE, reserveUsd: null }, NOW);
    expect(none.evidence.pool.status).toBe('MISSING');
    expect(none.evidence.pool.value).toBeNull();
  });

  it('STALE_PRICE moves both price observations one hour back; REMOVE_PRICE drops the primary price', async () => {
    const stale = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, applyReplayChange({ ...SYNTHETIC_BASELINE }, 'STALE_PRICE'), NOW);
    expect(stale.evidence.pricePrimary).toMatchObject({ status: 'OK', observedAt: new Date(NOW - 3_600_000).toISOString() });
    expect(stale.evidence.priceSecondary.observedAt).toBe(stale.evidence.pricePrimary.observedAt);
    const removed = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, applyReplayChange({ ...SYNTHETIC_BASELINE }, 'REMOVE_PRICE'), NOW);
    expect(removed.evidence.pricePrimary).toMatchObject({ status: 'MISSING', value: null });
  });

  it('DIVERGE_PRICE and RESTORE', async () => {
    const p = applyReplayChange(applyReplayChange({ ...SYNTHETIC_BASELINE }, 'DIVERGE_PRICE'), 'LOWER_RESERVE');
    expect(p).toMatchObject({ priceDivergence: '0.2', reserveUsd: '1000' });
    expect(applyReplayChange(p, 'RESTORE')).toEqual(SYNTHETIC_BASELINE);
  });

  it('unknownExtension => Token-2022 with one unknown extension', async () => {
    const b = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE, unknownExtension: true }, NOW);
    expect(b.evidence.mintAccount.value).toMatchObject({ program: 'TOKEN_2022', extensions: [{ type: SYNTHETIC_UNKNOWN_EXTENSION_TYPE, known: false, name: 'Unknown' }] });
  });

  it('deterministic and input-validated', async () => {
    const a = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE }, NOW);
    const c = await buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE }, NOW);
    expect(c).toEqual(a);
    await expect(buildSyntheticBundle('bad', { ...SYNTHETIC_BASELINE }, NOW)).rejects.toThrow();
    await expect(buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE, priceDivergence: '2' }, NOW)).rejects.toThrow();
    await expect(buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE, priceDivergence: '-0.1' }, NOW)).rejects.toThrow();
    await expect(buildSyntheticBundle(SYNTHETIC_REPLAY_MINT, { ...SYNTHETIC_BASELINE, reserveUsd: '1e5' }, NOW)).rejects.toThrow();
  });
});
