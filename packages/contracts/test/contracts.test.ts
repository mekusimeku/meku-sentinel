import { describe, expect, it } from 'vitest';
import {
  Rational, parseDecimal, parseProviderDecimal, normalizeDecimalString, parseRawAmount,
  base58Decode, base58Encode, isSolanaAddress, canonicalize, validateIntent, normalizeIntent,
  intentHash, sha256Hex, base64UrlEncode, base64UrlDecode, parseRfc3339, toRfc3339,
  validateSignedReceiptShape, finalizeFact, evidenceDigest,
} from '@sentinel/contracts';

describe('Rational exact arithmetic', () => {
  it('boundary comparisons are exact (no float)', () => {
    const ratio = parseDecimal('250').div(parseDecimal('50000'));
    expect(ratio.eq(parseDecimal('0.005'))).toBe(true);
    const over = parseDecimal('250.01').div(parseDecimal('50000'));
    expect(over.gt(parseDecimal('0.005'))).toBe(true);
    expect(parseDecimal('0.1').add(parseDecimal('0.2')).eq(parseDecimal('0.3'))).toBe(true);
  });
  it('divergence formula exact at 0.05 and 0.050001', () => {
    const d = (a: string, b: string) => { const p1 = parseDecimal(a), p2 = parseDecimal(b); return p1.sub(p2).abs().div(p1.add(p2).div(Rational.of(2n))); };
    expect(d('2.05', '1.95').eq(parseDecimal('0.05'))).toBe(true);
    expect(d('2.050001', '1.949999').eq(parseDecimal('0.050001'))).toBe(true);
  });
  it('rejects NaN, Infinity, hex, exponent in strict mode, negatives by default', () => {
    for (const bad of ['NaN', 'Infinity', '-Infinity', '0x10', '1e5', '', ' 1', '1 ', '+1', '01', '1.', '.5', '-1']) {
      expect(() => parseDecimal(bad), bad).toThrow();
    }
    expect(parseDecimal('-1', { allowNegative: true }).isNegative()).toBe(true);
  });
  it('provider decimals: long precision, trailing .0, bounded exponents', () => {
    const long = '3465229.49642447823899050980390303326147735473267099293903826745150510273779689297234866691065';
    expect(parseProviderDecimal(long).toFixed(2, 'down')).toBe('3465229.49');
    expect(parseProviderDecimal('6861485400285268.0').eq(Rational.of(6861485400285268n))).toBe(true);
    expect(parseProviderDecimal('1.2e-7').eq(parseDecimal('0.00000012'))).toBe(true);
    expect(() => parseProviderDecimal('1e999999')).toThrow();
    expect(() => parseProviderDecimal('NaN')).toThrow();
    expect(() => parseProviderDecimal('Infinity')).toThrow();
  });
  it('toFixed rounding and exact rendering', () => {
    expect(Rational.of(1n, 3n).toFixed(4)).toBe('0.3333');
    expect(Rational.of(5n, 2n).toFixed(0, 'halfEven')).toBe('2');
    expect(Rational.of(7n, 2n).toFixed(0, 'halfEven')).toBe('4');
    expect(Rational.of(1n, 3n).toExactDecimal()).toBeNull();
    expect(Rational.of(1n, 8n).toExactDecimal()).toBe('0.125');
    expect(() => Rational.of(1n, 0n)).toThrow();
    expect(() => Rational.ONE.div(Rational.ZERO)).toThrow();
  });
  it('normalizes decimals for hashing', () => {
    expect(normalizeDecimalString('250.10')).toBe('250.1');
    expect(normalizeDecimalString('250.000000')).toBe('250');
    expect(normalizeDecimalString('0.010')).toBe('0.01');
  });
  it('raw u64 amounts are bigint, fractional/negative rejected', () => {
    expect(parseRawAmount('18446744073709551615')).toBe((1n << 64n) - 1n);
    for (const bad of ['1.5', '-1', '01', '', '1e3']) expect(() => parseRawAmount(bad)).toThrow();
  });
});

describe('base58 / Solana address', () => {
  it('round-trips and validates 32-byte canonical addresses', () => {
    const jup = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
    expect(base58Decode(jup).length).toBe(32);
    expect(base58Encode(base58Decode(jup))).toBe(jup);
    expect(isSolanaAddress(jup)).toBe(true);
    expect(isSolanaAddress('11111111111111111111111111111111')).toBe(true);
    expect(isSolanaAddress('0OIl11111111111111111111111111111')).toBe(false);
    expect(isSolanaAddress('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDv')).toBe(false); // too short / wrong length
    expect(isSolanaAddress('1JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN')).toBe(false); // 33 bytes
    expect(isSolanaAddress(null)).toBe(false);
  });
});

describe('RFC 8785 JCS', () => {
  it('sorts keys by UTF-16 code units and serializes literals', () => {
    expect(canonicalize({ b: 1, a: [true, null, 'x'], '€': 2, '\r': 3, '1': 4 })).toBe('{"\\r":3,"1":4,"a":[true,null,"x"],"b":1,"€":2}');
  });
  it('RFC 8785 number serialization samples', () => {
    expect(canonicalize([0, -0, 1e21, 1e-7, 333333333.33333329, 4.5, 2e-3])).toBe('[0,0,1e+21,1e-7,333333333.3333333,4.5,0.002]');
  });
  it('rejects non-finite, lone surrogates, undefined, class instances', () => {
    expect(() => canonicalize(Number.NaN)).toThrow();
    expect(() => canonicalize('\ud800')).toThrow();
    expect(() => canonicalize({ a: undefined })).toThrow();
    expect(() => canonicalize(new Date())).toThrow();
  });
});

describe('intent validation', () => {
  const good = { chain: 'solana', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', side: 'ACQUIRE', usdNotional: '250.10', policyId: 'demo-conservative-v1', requestId: 'req_12345678' };
  it('accepts a valid intent and normalizes before hashing', async () => {
    const r = validateIntent(good);
    expect(r.ok).toBe(true);
    const n = normalizeIntent(good as never);
    expect(n.usdNotional).toBe('250.1');
    const h1 = await intentHash(n);
    const h2 = await intentHash(normalizeIntent({ ...good, usdNotional: '250.100000', requestId: 'other_req_1' } as never));
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });
  it('rejects unknown fields, zero/negative/NaN notional, wrong chain/side/policy, bad mint', () => {
    const cases: Array<Record<string, unknown>> = [
      { ...good, extra: 1 }, { ...good, usdNotional: '0' }, { ...good, usdNotional: '-1' }, { ...good, usdNotional: 'NaN' },
      { ...good, usdNotional: 'Infinity' }, { ...good, usdNotional: 250 }, { ...good, usdNotional: '1234567890123' },
      { ...good, usdNotional: '1.1234567' }, { ...good, chain: 'ethereum' }, { ...good, side: 'DISPOSE' },
      { ...good, policyId: 'custom' }, { ...good, mint: 'not-a-mint' }, { ...good, requestId: 'x' }, { ...good, mint: undefined },
    ];
    for (const c of cases) expect(validateIntent(JSON.parse(JSON.stringify(c))).ok, JSON.stringify(c)).toBe(false);
    expect(validateIntent([]).ok).toBe(false);
    expect(validateIntent(null).ok).toBe(false);
  });
});

describe('bytes, time, receipts shape, digests', () => {
  it('sha256 and base64url', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const b = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
    expect(base64UrlDecode(base64UrlEncode(b))).toEqual(b);
  });
  it('strict RFC3339', () => {
    expect(parseRfc3339('2026-12-02T12:08:21Z')).toBe(Date.UTC(2026, 11, 2, 12, 8, 21));
    expect(parseRfc3339('2026-02-30T00:00:00Z')).toBeNull();
    expect(parseRfc3339('2026-12-02 12:08:21')).toBeNull();
    expect(toRfc3339(0)).toBe('1970-01-01T00:00:00.000Z');
  });
  it('receipt shape rejects extra fields', () => {
    const payload = { version: 1, receiptId: 'rcpt_abcdefghijklmnop', issuer: 'https://x.example', audience: 'a', environment: 'live', intentHash: 'a'.repeat(64), policyHash: 'b'.repeat(64), evidenceDigest: 'c'.repeat(64), revision: 1, decision: 'ALLOW', issuedAt: '2026-12-02T00:00:00.000Z', expiresAt: '2026-12-02T00:00:30.000Z', kid: 'k1', alg: 'Ed25519' };
    expect(validateSignedReceiptShape({ payload, signature: 'A'.repeat(86) }).ok).toBe(true);
    expect(validateSignedReceiptShape({ payload: { ...payload, extra: 1 }, signature: 'A'.repeat(86) }).ok).toBe(false);
    expect(validateSignedReceiptShape({ payload: { ...payload, alg: 'none' }, signature: 'A'.repeat(86) }).ok).toBe(false);
  });
  it('fact and evidence digests are deterministic and order-independent', async () => {
    const base = { source: 'DERIVED' as const, route: 'x', chain: 'solana' as const, mint: 'm', pool: null, metric: 'k', value: null, unit: null, fetchedAt: 't', observedAt: null, slot: null, provenanceUrl: null, status: 'MISSING' as const, limitations: [] };
    const a = await finalizeFact({ ...base, id: 'f1' });
    const b = await finalizeFact({ ...base, id: 'f2' });
    expect(await evidenceDigest([a, b])).toBe(await evidenceDigest([b, a]));
    await expect(evidenceDigest([a, a])).rejects.toThrow();
  });
});
