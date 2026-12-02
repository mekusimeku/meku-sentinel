/**
 * Environment: unit (in-process, real WebCrypto Ed25519, injected times; no network).
 * Covers sign/verify roundtrip, JCS determinism, key rotation overlap, revoked/unknown/out-of-window keys,
 * alg pinning, malformed signatures and tamper detection for every payload field.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  base64UrlDecode,
  base64UrlEncode,
  canonicalize,
  sha256Hex,
  validateSignedReceiptShape,
  type KeySet,
  type ReceiptPayload,
  type SignedReceipt,
} from '@sentinel/contracts';
import {
  KID_RE,
  buildReceiptPayload,
  generateSigningKey,
  importSigningKey,
  isKidFor,
  kidForPublicKey,
  publicKeyEntry,
  receiptSigningBytes,
  signReceipt,
  validateKeySet,
  verifyReceiptSignature,
  type SigningKey,
} from '@sentinel/receipts';

const T0 = Date.UTC(2026, 11, 2, 12, 0, 0);
const ISSUER = 'https://sentinel.test';
const H = (c: string) => c.repeat(64);

function input(key: SigningKey, over: Partial<Parameters<typeof buildReceiptPayload>[0]> = {}) {
  return {
    receiptId: 'rct_AAAAAAAAAAAAAAAAAAAAAA',
    issuer: ISSUER,
    audience: 'sentinel-consumer-v1',
    environment: key.environment,
    intentHash: H('a'),
    policyHash: H('b'),
    evidenceDigest: H('c'),
    revision: 3,
    decision: 'ALLOW' as const,
    issuedAtMs: T0,
    expiresAtMs: T0 + 60_000,
    kid: key.kid,
    ...over,
  };
}

function keyset(entries: ReturnType<typeof publicKeyEntry>[], environment: 'live' | 'replay' = 'live'): KeySet {
  return { issuer: ISSUER, environment, keys: entries };
}

const DAY = 86_400_000;

describe('signing keys', () => {
  it('generates kid `${env}-${yyyymmdd}-${8 b64u}`, a clean private JWK and a non-extractable signing key', async () => {
    const { key, privateJwk } = await generateSigningKey('live', T0);
    expect(key.kid).toMatch(/^live-20261202-[A-Za-z0-9_-]{8}$/);
    expect(KID_RE.test(key.kid)).toBe(true);
    expect(Object.keys(privateJwk).sort()).toEqual(['crv', 'd', 'kty', 'x']);
    expect(privateJwk.x).toBe(key.publicX);
    expect(base64UrlDecode(key.publicX)).toHaveLength(32);
    expect(key.privateKey.type).toBe('private');
    expect(key.privateKey.extractable).toBe(false);
    expect(key.createdAt).toBe('2026-12-02T12:00:00.000Z');
    const r = await generateSigningKey('replay', T0);
    expect(r.key.kid.startsWith('replay-20261202-')).toBe(true);
    expect(isKidFor(r.key.kid, 'live')).toBe(false);
  });

  it('kids are random (no collisions across generations)', async () => {
    const kids = new Set<string>();
    for (let i = 0; i < 12; i++) kids.add((await generateSigningKey('live', T0)).key.kid);
    expect(kids.size).toBe(12);
  });

  it('importSigningKey round-trips a persisted JWK and rejects bad material', async () => {
    const { key, privateJwk } = await generateSigningKey('live', T0);
    const again = await importSigningKey(privateJwk, key.kid, 'live', key.createdAt);
    expect(again.publicX).toBe(key.publicX);
    const p = buildReceiptPayload(input(again));
    const signed = await signReceipt(p, again);
    expect((await verifyReceiptSignature(signed, keyset([publicKeyEntry(key, 'active', T0 - DAY, T0 + DAY)]), T0)).ok).toBe(true);

    const other = await generateSigningKey('live', T0);
    await expect(importSigningKey({ ...privateJwk, x: other.privateJwk.x }, key.kid, 'live', key.createdAt)).rejects.toThrow();
    await expect(importSigningKey({ ...privateJwk, crv: 'X25519' }, key.kid, 'live', key.createdAt)).rejects.toThrow();
    await expect(importSigningKey({ ...privateJwk, kty: 'EC' }, key.kid, 'live', key.createdAt)).rejects.toThrow();
    await expect(importSigningKey({ ...privateJwk, d: `${privateJwk.d}A` }, key.kid, 'live', key.createdAt)).rejects.toThrow();
    await expect(importSigningKey(privateJwk, key.kid, 'replay', key.createdAt)).rejects.toThrow(); // kid bound to live
    for (const badKid of ['k1', 'live-', 'live-abc', 'live-bad kid!', `live-${'a'.repeat(65)}`, 'LIVE-20261202-AAAAAAAA', 'replay-20261202-AAAAAAAA']) {
      await expect(importSigningKey(privateJwk, badKid, 'live', key.createdAt), badKid).rejects.toThrow();
    }
    // Only the frozen kid format is accepted; an operator key gets a kid derived from its own public key.
    await expect(importSigningKey(privateJwk, 'live-secret-20261202', 'live', key.createdAt)).rejects.toThrow();
    const derived = await kidForPublicKey('live', key.publicX, T0);
    expect(derived).toMatch(/^live-20261202-[A-Za-z0-9_-]{8}$/);
    expect(await kidForPublicKey('live', key.publicX, T0)).toBe(derived);
    const other2 = await generateSigningKey('live', T0);
    expect(await kidForPublicKey('live', other2.key.publicX, T0)).not.toBe(derived);
    expect((await importSigningKey(privateJwk, derived, 'live', key.createdAt)).kid).toBe(derived);
    await expect(kidForPublicKey('live', 'not-a-key', T0)).rejects.toThrow();
    await expect(importSigningKey(privateJwk, key.kid, 'live', 'yesterday')).rejects.toThrow();
  });

  it('publicKeyEntry publishes only public material with a validity window', async () => {
    const { key, privateJwk } = await generateSigningKey('live', T0);
    const e = publicKeyEntry(key, 'active', T0, T0 + DAY);
    expect(e).toEqual({ kid: key.kid, kty: 'OKP', crv: 'Ed25519', alg: 'Ed25519', x: key.publicX, use: 'sig', status: 'active', notBefore: '2026-12-02T12:00:00.000Z', notAfter: '2026-12-03T12:00:00.000Z' });
    expect(JSON.stringify(e)).not.toContain(privateJwk.d as string);
    expect(() => publicKeyEntry(key, 'active', T0, T0)).toThrow();
    expect(() => publicKeyEntry(key, 'bogus' as never, T0, T0 + 1)).toThrow();
  });
});

describe('receipt payload + signing', () => {
  it('builds a schema-valid payload and an 86-char base64url signature over UTF-8 JCS(payload)', async () => {
    const { key } = await generateSigningKey('live', T0);
    const p = buildReceiptPayload(input(key));
    expect(p).toMatchObject({ version: 1, alg: 'Ed25519', issuedAt: '2026-12-02T12:00:00.000Z', expiresAt: '2026-12-02T12:01:00.000Z' });
    const s = await signReceipt(p, key);
    expect(s.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(validateSignedReceiptShape(s).ok).toBe(true);
    expect(new TextDecoder().decode(receiptSigningBytes(p))).toBe(canonicalize(p));
    // Independent check with raw WebCrypto against the published x.
    const pub = await crypto.subtle.importKey('raw', base64UrlDecode(key.publicX) as Uint8Array<ArrayBuffer>, { name: 'Ed25519' }, false, ['verify']);
    expect(await crypto.subtle.verify({ name: 'Ed25519' }, pub, base64UrlDecode(s.signature) as Uint8Array<ArrayBuffer>, new TextEncoder().encode(canonicalize(p)))).toBe(true);
  });

  it('Ed25519 is deterministic: same payload + key => same signature', async () => {
    const { key } = await generateSigningKey('live', T0);
    const p = buildReceiptPayload(input(key));
    expect((await signReceipt(p, key)).signature).toBe((await signReceipt({ ...p }, key)).signature);
  });

  it('rejects malformed payloads and cross-environment signing', async () => {
    const { key } = await generateSigningKey('live', T0);
    const replay = (await generateSigningKey('replay', T0)).key;
    expect(() => buildReceiptPayload(input(key, { intentHash: 'A'.repeat(64) }))).toThrow();
    expect(() => buildReceiptPayload(input(key, { revision: 0 }))).toThrow();
    expect(() => buildReceiptPayload(input(key, { issuer: 'http://sentinel.test' }))).toThrow();
    expect(() => buildReceiptPayload(input(key, { expiresAtMs: T0 }))).toThrow();
    expect(() => buildReceiptPayload(input(key, { receiptId: 'short' }))).toThrow();
    expect(() => buildReceiptPayload(input(key, { environment: 'replay' }))).toThrow(); // live kid in replay receipt
    expect(() => buildReceiptPayload(input(key, { issuedAtMs: Number.NaN }))).toThrow();
    const p = buildReceiptPayload(input(key));
    await expect(signReceipt(p, replay)).rejects.toThrow(); // kid mismatch
    await expect(signReceipt({ ...p, extra: 1 } as unknown as ReceiptPayload, key)).rejects.toThrow();
    await expect(signReceipt({ ...p, alg: 'none' } as unknown as ReceiptPayload, key)).rejects.toThrow();
    const rp = buildReceiptPayload(input(replay));
    await expect(signReceipt({ ...rp, kid: key.kid, environment: 'live' }, replay)).rejects.toThrow();
  });
});

describe('verifyReceiptSignature', () => {
  async function setup() {
    const { key } = await generateSigningKey('live', T0 - DAY);
    const ks = keyset([publicKeyEntry(key, 'active', T0 - DAY, T0 + DAY)]);
    const r = await signReceipt(buildReceiptPayload(input(key)), key);
    return { key, ks, r };
  }

  it('roundtrip verifies, and JCS makes key order irrelevant', async () => {
    const { ks, r } = await setup();
    expect(await verifyReceiptSignature(r, ks, T0)).toEqual({ ok: true, reason: null });
    const reversed = Object.fromEntries(Object.entries(r.payload).reverse()) as unknown as ReceiptPayload;
    expect(JSON.stringify(reversed)).not.toBe(JSON.stringify(r.payload));
    expect(canonicalize(reversed)).toBe(canonicalize(r.payload));
    const viaJson = JSON.parse(JSON.stringify({ signature: r.signature, payload: reversed })) as SignedReceipt;
    expect((await verifyReceiptSignature(viaJson, ks, T0)).ok).toBe(true);
  });

  it('detects tampering of every payload field', async () => {
    const { ks, r } = await setup();
    const tampered: Array<[keyof ReceiptPayload, unknown]> = [
      ['receiptId', 'rct_BBBBBBBBBBBBBBBBBBBBBB'], ['issuer', 'https://evil.example'], ['audience', 'someone-else'],
      ['intentHash', H('d')], ['policyHash', H('e')], ['evidenceDigest', H('f')], ['revision', 4], ['decision', 'BLOCK'],
      ['issuedAt', '2026-12-02T12:00:00.001Z'], ['expiresAt', '2026-12-02T13:00:00.000Z'],
    ];
    for (const [field, value] of tampered) {
      const m = { ...r, payload: { ...r.payload, [field]: value } } as SignedReceipt;
      expect(await verifyReceiptSignature(m, ks, T0), field).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    }
    // Same instant, different RFC3339 spelling is still a different signed byte string.
    const spelled = { ...r, payload: { ...r.payload, issuedAt: '2026-12-02T12:00:00Z' } } as SignedReceipt;
    expect((await verifyReceiptSignature(spelled, ks, T0)).reason).toBe('BAD_SIGNATURE');
  });

  it('pins alg Ed25519 and validates shape', async () => {
    const { ks, r } = await setup();
    for (const alg of ['none', 'EdDSA', 'HS256', 'ed25519', 'RS256']) {
      const m = { ...r, payload: { ...r.payload, alg } } as unknown as SignedReceipt;
      expect((await verifyReceiptSignature(m, ks, T0)).reason, alg).toBe('ALG');
    }
    expect((await verifyReceiptSignature({ ...r, payload: { ...r.payload, version: 2 } } as unknown as SignedReceipt, ks, T0)).reason).toBe('SCHEMA');
    expect((await verifyReceiptSignature({ ...r, extra: true } as unknown as SignedReceipt, ks, T0)).reason).toBe('SCHEMA');
    expect((await verifyReceiptSignature(null as unknown as SignedReceipt, ks, T0)).reason).toBe('SCHEMA');
  });

  it('cyclic or oversized inputs are SCHEMA, never a throw', async () => {
    const { ks, r } = await setup();
    const cyclic: Record<string, unknown> = { ...r };
    cyclic.self = cyclic;
    expect((await verifyReceiptSignature(cyclic as unknown as SignedReceipt, ks, T0)).reason).toBe('SCHEMA');
    expect((await verifyReceiptSignature({ ...r, payload: { ...r.payload, audience: 'x'.repeat(9000) } }, ks, T0)).reason).toBe('SCHEMA');
  });

  it('rejects malformed and non-canonical signatures', async () => {
    const { ks, r } = await setup();
    const sigBytes = base64UrlDecode(r.signature);
    const flipped = new Uint8Array(sigBytes);
    flipped[10] = (flipped[10] ?? 0) ^ 1;
    expect((await verifyReceiptSignature({ ...r, signature: base64UrlEncode(flipped) }, ks, T0)).reason).toBe('BAD_SIGNATURE');
    expect((await verifyReceiptSignature({ ...r, signature: r.signature.slice(0, 85) }, ks, T0)).reason).toBe('SCHEMA');
    expect((await verifyReceiptSignature({ ...r, signature: `${r.signature.slice(0, 85)}+` }, ks, T0)).reason).toBe('SCHEMA');
    expect((await verifyReceiptSignature({ ...r, signature: 'A'.repeat(86) }, ks, T0)).reason).toBe('BAD_SIGNATURE');
    // Non-canonical encoding of the SAME 64 bytes (unused low bits of the last char set) is rejected.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(r.signature[85] as string);
    const nonCanon = `${r.signature.slice(0, 85)}${alphabet[last | 1]}`;
    expect(nonCanon).not.toBe(r.signature);
    expect(base64UrlEncode(base64UrlDecode(nonCanon))).toBe(r.signature); // decodes to identical bytes
    expect((await verifyReceiptSignature({ ...r, signature: nonCanon }, ks, T0)).reason).toBe('BAD_SIGNATURE');
  });

  it('unknown kid, revoked key, key outside validity window, environment mismatch, invalid keyset', async () => {
    const { key, ks, r } = await setup();
    const stranger = (await generateSigningKey('live', T0)).key;
    expect((await verifyReceiptSignature(r, keyset([publicKeyEntry(stranger, 'active', T0 - DAY, T0 + DAY)]), T0)).reason).toBe('UNKNOWN_KID');
    expect((await verifyReceiptSignature(r, keyset([publicKeyEntry(key, 'revoked', T0 - DAY, T0 + DAY)]), T0)).reason).toBe('REVOKED_KEY');
    expect((await verifyReceiptSignature(r, ks, T0 + DAY)).reason).toBe('KEY_NOT_VALID'); // notAfter is exclusive
    expect((await verifyReceiptSignature(r, ks, T0 + DAY - 1)).ok).toBe(true);
    expect((await verifyReceiptSignature(r, keyset([publicKeyEntry(key, 'active', T0 + 1, T0 + DAY)]), T0 + 2)).reason).toBe('KEY_NOT_VALID'); // issued before key existed
    expect((await verifyReceiptSignature(r, { ...ks, environment: 'replay' }, T0)).reason).toBe('KEYSET_INVALID'); // live kid in replay keyset
    const replayKs = keyset([], 'replay');
    expect((await verifyReceiptSignature(r, replayKs, T0)).reason).toBe('ENVIRONMENT_MISMATCH');
    const dup = keyset([publicKeyEntry(key, 'active', T0 - DAY, T0 + DAY), publicKeyEntry(key, 'retiring', T0 - DAY, T0 + DAY)]);
    expect((await verifyReceiptSignature(r, dup, T0)).reason).toBe('KEYSET_INVALID');
    const badAlg = { ...ks, keys: [{ ...ks.keys[0], alg: 'EdDSA' }] } as unknown as KeySet;
    expect((await verifyReceiptSignature(r, badAlg, T0)).reason).toBe('KEYSET_INVALID');
    const extra = { ...ks, keys: [{ ...ks.keys[0], jku: 'https://evil.example/keys' }] } as unknown as KeySet;
    expect((await verifyReceiptSignature(r, extra, T0)).reason).toBe('KEYSET_INVALID');
    expect(validateKeySet(ks).ok).toBe(true);
  });

  it('key rotation overlap: retiring key still verifies, new key verifies, revoked never', async () => {
    const old = (await generateSigningKey('live', T0 - 30 * DAY)).key;
    const neu = (await generateSigningKey('live', T0 - DAY)).key;
    const rOld = await signReceipt(buildReceiptPayload(input(old)), old);
    const rNew = await signReceipt(buildReceiptPayload(input(neu)), neu);
    const overlap = keyset([publicKeyEntry(old, 'retiring', T0 - 30 * DAY, T0 + DAY), publicKeyEntry(neu, 'active', T0 - DAY, T0 + 90 * DAY)]);
    expect((await verifyReceiptSignature(rOld, overlap, T0)).ok).toBe(true);
    expect((await verifyReceiptSignature(rNew, overlap, T0)).ok).toBe(true);
    // A receipt claiming the new kid but signed by the old key fails.
    const crossed = { ...rOld, payload: { ...rOld.payload, kid: neu.kid } };
    expect((await verifyReceiptSignature(crossed, overlap, T0)).reason).toBe('BAD_SIGNATURE');
    const afterRevocation = keyset([publicKeyEntry(old, 'revoked', T0 - 30 * DAY, T0 + DAY), publicKeyEntry(neu, 'active', T0 - DAY, T0 + 90 * DAY)]);
    expect((await verifyReceiptSignature(rOld, afterRevocation, T0)).reason).toBe('REVOKED_KEY');
    expect((await verifyReceiptSignature(rNew, afterRevocation, T0)).ok).toBe(true);
  });

  it('replay receipts verify only against the replay keyset', async () => {
    const replay = (await generateSigningKey('replay', T0 - DAY)).key;
    const rr = await signReceipt(buildReceiptPayload(input(replay, { issuer: `${ISSUER}/replay` })), replay);
    const replayKs: KeySet = { issuer: `${ISSUER}/replay`, environment: 'replay', keys: [publicKeyEntry(replay, 'active', T0 - DAY, T0 + DAY)] };
    expect((await verifyReceiptSignature(rr, replayKs, T0)).ok).toBe(true);
    expect((await verifyReceiptSignature(rr, keyset([]), T0)).reason).toBe('ENVIRONMENT_MISMATCH');
  });

  it('signature covers exactly JCS bytes: sha256 of signed bytes is stable across key orderings', async () => {
    const { r } = await setup();
    const a = await sha256Hex(receiptSigningBytes(r.payload));
    const b = await sha256Hex(receiptSigningBytes(Object.fromEntries(Object.entries(r.payload).sort()) as unknown as ReceiptPayload));
    expect(a).toBe(b);
  });
});

describe('package hygiene', () => {
  it('receipts sources contain no trading, transaction or wallet code and no clock reads', () => {
    const dir = fileURLToPath(new URL('../src/', import.meta.url));
    const forbidden = [/swap/i, /sendTransaction/i, /sendRawTransaction/i, /signTransaction/i, /signAllTransactions/i, /wallet/i, /@solana\//, /Date\.now\s*\(/, /\bfetch\s*\(/];
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const src = readFileSync(`${dir}${f}`, 'utf8');
      for (const re of forbidden) expect(re.test(src), `${f} matches ${re}`).toBe(false);
    }
  });
});
