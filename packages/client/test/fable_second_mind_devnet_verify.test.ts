/**
 * Boundary review of the independent pre-sign verifier (`verifyDevnetTxReceiptForAction`). FIXTURE tests: real WebCrypto
 * Ed25519; receipts are signed either through @sentinel/receipts or, for payloads that package refuses to build, directly
 * over the documented signing bytes, so that a "validly signed but wrong" receipt can be put in front of the verifier.
 *
 *  - VERIFY-01: tampering of any of the 19 receipt fields is refused.
 *  - VERIFY-02: a DENY never verifies as ALLOW, however it is rewritten.
 *  - VERIFY-03: key validity window: inclusive notBefore, EXCLUSIVE notAfter, for both "now" and the evaluation time.
 *  - VERIFY-04: key id confusion: exact kid match in a pinned keyset, no fallback to another key.
 *  - VERIFY-05: TTL and clock-skew bounds; exclusive expiry.
 *  - VERIFY-06: the expected STOP epoch is required.
 *  - VERIFY-07: malformed input never throws and never proceeds.
 *  - VERIFY-08: field order does not matter; duplicate keys, extra fields and non-ASCII look-alikes are refused.
 */
import { describe, expect, it } from 'vitest';
import {
  DEVNET_TX_MAX_TTL_MS,
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  base64UrlDecode,
  canonicalize,
  encodeBase64,
  sha256HexSync,
  type DevnetTxAssessmentDecision,
  type KeySet,
} from '@sentinel/contracts';
import {
  DEVNET_TX_RECEIPT_REQUIRED_KEYS,
  SENTINEL_DEVNET_TX_RECEIPT_DOMAIN,
  buildDevnetTxReceipt,
  generateSigningKey,
  publicKeyEntry,
  signDevnetTxReceipt,
  type DevnetTxAssessmentReceipt,
  type SigningKey,
} from '@sentinel/receipts';
import { verifyDevnetTxReceiptForAction, type VerifyDevnetTxReceiptInput } from '@sentinel/client';

const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const DAY = 86_400_000;
const TX_BYTES = Uint8Array.from([1, 0, 1, 3, ...Array.from({ length: 120 }, (_, i) => (i * 17 + 3) & 0xff)]);
const TX_SHA = sha256HexSync(TX_BYTES);
const ISSUER = 'https://meku-sentinel-devnet-staging.mekusi-team.workers.dev';

function decision(over: Partial<DevnetTxAssessmentDecision> = {}): DevnetTxAssessmentDecision {
  return {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet',
    genesisHash: SOLANA_DEVNET_GENESIS_HASH,
    decision: 'ALLOW',
    reasonCodes: [],
    policyRevision: 'sentinel-devnet-tx-v1',
    txMessageSha256: TX_SHA,
    correlationId: 'corr-boundary-01',
    taskId: 'task-boundary-01',
    feePolicyMode: 'STANDARD_95_5',
    grossLamports: '1000000',
    humanLamports: '950000',
    mekuFeeLamports: '50000',
    stopEpoch: 3,
    evaluatedAtMs: T0,
    expiresAtMs: T0 + 180_000,
    coinGeckoUsed: false,
    ...over,
  };
}

/** Signs ANY object over the documented signing bytes (domain + "\n" + JCS), bypassing the receipt builder's own checks. */
async function rawSign(payload: unknown, key: SigningKey): Promise<string> {
  const bytes = new TextEncoder().encode(`${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n${canonicalize(payload)}`);
  return encodeBase64(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key.privateKey, bytes)));
}

async function signedAllow(over: Partial<DevnetTxAssessmentDecision> = {}): Promise<{ key: SigningKey; receipt: DevnetTxAssessmentReceipt; signature: string; pub: Uint8Array }> {
  const { key } = await generateSigningKey('live', T0);
  const signed = await signDevnetTxReceipt(buildDevnetTxReceipt(decision(over), { receiptId: 'dtx_boundary_000001', keyId: key.kid }), key);
  return { key, receipt: signed.receipt, signature: signed.signature, pub: base64UrlDecode(key.publicX) };
}

const input = (over: Partial<VerifyDevnetTxReceiptInput> & Pick<VerifyDevnetTxReceiptInput, 'receipt' | 'signatureBase64' | 'publicKeyJwkOrBytes'>): VerifyDevnetTxReceiptInput => ({
  expectedTxMessageBytes: TX_BYTES,
  expectedStopEpoch: 3,
  nowMs: T0 + 1_000,
  ...over,
});

describe('devnet tx pre-sign verifier: boundaries', () => {
  it('VERIFY-01 a change to any one of the 20 signed fields is refused', async () => {
    const s = await signedAllow();
    expect((await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub }))).proceed).toBe(true);
    expect(DEVNET_TX_RECEIPT_REQUIRED_KEYS).toHaveLength(20);
    expect(Object.keys(s.receipt).sort()).toEqual([...DEVNET_TX_RECEIPT_REQUIRED_KEYS].sort());

    // A schema-valid replacement value for every field, so the refusal comes from the signature, not from the schema.
    const replacement: Record<(typeof DEVNET_TX_RECEIPT_REQUIRED_KEYS)[number], unknown> = {
      receiptId: 'dtx_boundary_000002',
      schemaVersion: null, // a constant: any other value is a schema failure
      cluster: null, // constant
      genesisHash: null, // constant
      decision: null, // handled in VERIFY-02
      reasonCodes: null, // handled in VERIFY-02
      policyRevision: 'sentinel-devnet-tx-v2',
      audience: 'other-consumer-v1',
      txMessageSha256: TX_SHA.replace(/^./, TX_SHA[0] === 'a' ? 'b' : 'a'),
      correlationId: 'corr-boundary-02',
      taskId: 'task-boundary-02',
      feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT',
      grossLamports: '1000001',
      humanLamports: '950001',
      mekuFeeLamports: '49999',
      stopEpoch: 4,
      evaluatedAtMs: T0 + 1,
      expiresAtMs: T0 + 180_001,
      coinGeckoUsed: null, // constant
      keyId: 'live-20261208-AAAAAAAA',
    };
    for (const field of DEVNET_TX_RECEIPT_REQUIRED_KEYS) {
      const value = replacement[field];
      const candidates: unknown[] = value === null ? ['tampered', 0, true, null, [], ['STALE_STOP_EPOCH']] : [value];
      for (const v of candidates) {
        // Only real changes count (an ALLOW's reasonCodes already are []; coinGeckoUsed already is false).
        if (JSON.stringify(v) === JSON.stringify((s.receipt as unknown as Record<string, unknown>)[field])) continue;
        const res = await verifyDevnetTxReceiptForAction(
          input({
            receipt: { ...s.receipt, [field]: v },
            signatureBase64: s.signature,
            publicKeyJwkOrBytes: s.pub,
            // Give the tampered value every chance: the verifier is told to expect it.
            expectedStopEpoch: field === 'stopEpoch' ? 4 : 3,
            ...(field === 'policyRevision' ? { expectedPolicyRevision: 'sentinel-devnet-tx-v2' } : {}),
            ...(field === 'audience' ? { expectedAudience: 'other-consumer-v1' } : {}),
          }),
        );
        expect(res.proceed).toBe(false);
        expect(res.ok).toBe(false);
        expect(res.reasonCodes.includes('INVALID_SIGNATURE') || res.reasonCodes.includes('INVALID_RECEIPT_SCHEMA')).toBe(true);
      }
      // Removing the field is a schema failure.
      const { [field]: _removed, ...rest } = s.receipt as unknown as Record<string, unknown>;
      void _removed;
      const removed = await verifyDevnetTxReceiptForAction(input({ receipt: rest, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub }));
      expect(removed.proceed).toBe(false);
      expect(removed.reasonCodes).toContain('INVALID_RECEIPT_SCHEMA');
    }
    // A signature from another receipt of the same key does not transfer.
    const other = await signDevnetTxReceipt(buildDevnetTxReceipt(decision({ taskId: 'task-boundary-99' }), { receiptId: 'dtx_boundary_000099', keyId: s.key.kid }), s.key);
    const swapped = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: other.signature, publicKeyJwkOrBytes: s.pub }));
    expect(swapped.reasonCodes).toEqual(['INVALID_SIGNATURE']);
  });

  it('VERIFY-02 a signed DENY never verifies as ALLOW', async () => {
    const { key } = await generateSigningKey('live', T0);
    const pub = base64UrlDecode(key.publicX);
    const deny = await signDevnetTxReceipt(
      buildDevnetTxReceipt(decision({ decision: 'DENY', reasonCodes: ['DEVNET_SIMULATION_FAILED'] }), { receiptId: 'dtx_boundary_deny_01', keyId: key.kid }),
      key,
    );
    const asIs = await verifyDevnetTxReceiptForAction(input({ receipt: deny.receipt, signatureBase64: deny.signature, publicKeyJwkOrBytes: pub }));
    expect(asIs.proceed).toBe(false);
    expect(asIs.reasonCodes).toEqual(['NON_ALLOW_DECISION']);

    const rewrites: unknown[] = [
      { ...deny.receipt, decision: 'ALLOW', reasonCodes: [] }, // the obvious forgery
      { ...deny.receipt, decision: 'ALLOW' }, // ALLOW that still lists a reason
      { ...deny.receipt, reasonCodes: [] }, // DENY without reasons
      { ...deny.receipt, decision: 'allow', reasonCodes: [] },
      { ...deny.receipt, decision: 'ALLOW ', reasonCodes: [] },
      { ...deny.receipt, decision: ['ALLOW'], reasonCodes: [] },
      { ...deny.receipt, decision: true, reasonCodes: [] },
      { ...deny.receipt, decision: 'ALLOW', reasonCodes: null },
      { ...deny.receipt, decision: 'ALLOW', reasonCodes: {} },
    ];
    for (const receipt of rewrites) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt, signatureBase64: deny.signature, publicKeyJwkOrBytes: pub }));
      expect(res.proceed).toBe(false);
      expect(res.ok).toBe(false);
    }
    // Even an issuer-signed inconsistent payload (ALLOW that lists reasons; DENY with none) is refused by the verifier itself.
    for (const payload of [
      { ...deny.receipt, decision: 'ALLOW' },
      { ...deny.receipt, reasonCodes: [] },
    ]) {
      const sig = await rawSign(payload, key);
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: payload, signatureBase64: sig, publicKeyJwkOrBytes: pub }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('NON_ALLOW_DECISION');
      expect(res.reasonCodes).toContain('INVALID_RECEIPT_SCHEMA');
    }
  });

  it('VERIFY-03 key validity window: notBefore is inclusive, notAfter is exclusive, for "now" and for the evaluation time', async () => {
    const s = await signedAllow(); // evaluatedAtMs = T0, expiresAtMs = T0 + 180 s
    const verifyWith = async (notBefore: number, notAfter: number, nowMs: number, asKeySet: boolean) => {
      const entry = publicKeyEntry(s.key, 'active', notBefore, notAfter);
      const keySet: KeySet = { issuer: ISSUER, environment: 'live', keys: [entry] };
      return verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: asKeySet ? keySet : entry, nowMs }));
    };
    for (const asKeySet of [false, true]) {
      // "now" against notAfter (key entries carry whole seconds)
      const na = T0 + 60_000;
      expect((await verifyWith(T0 - DAY, na, na - 1, asKeySet)).proceed).toBe(true);
      const atNotAfter = await verifyWith(T0 - DAY, na, na, asKeySet);
      expect(atNotAfter.proceed).toBe(false);
      expect(atNotAfter.reasonCodes).toEqual(['KEY_NOT_VALID']);
      expect((await verifyWith(T0 - DAY, na, na + 1, asKeySet)).reasonCodes).toEqual(['KEY_NOT_VALID']);

      // evaluation time against notBefore / notAfter
      expect((await verifyWith(T0, T0 + DAY, T0 + 1_000, asKeySet)).proceed).toBe(true); // evaluatedAt === notBefore
      expect((await verifyWith(T0 + 1_000, T0 + DAY, T0 + 1_000, asKeySet)).reasonCodes).toEqual(['KEY_NOT_VALID']); // evaluated before notBefore
      // A receipt evaluated exactly at the key's notAfter was signed outside the window, even if "now" were inside another one.
      const lateSigned = await signDevnetTxReceipt(
        buildDevnetTxReceipt(decision({ evaluatedAtMs: T0 + 60_000, expiresAtMs: T0 + 120_000 }), { receiptId: 'dtx_boundary_late_01', keyId: s.key.kid }),
        s.key,
      );
      const entry = publicKeyEntry(s.key, 'active', T0 - DAY, T0 + 60_000);
      const res = await verifyDevnetTxReceiptForAction(
        input({ receipt: lateSigned.receipt, signatureBase64: lateSigned.signature, publicKeyJwkOrBytes: asKeySet ? { issuer: ISSUER, environment: 'live', keys: [entry] } : entry, nowMs: T0 + 59_999, maxFutureSkewMs: 5_000 }),
      );
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('KEY_NOT_VALID');
    }

    // A malformed or inverted window is not valid; a retiring key inside its window still verifies; any other status does not.
    const base = publicKeyEntry(s.key, 'active', T0 - DAY, T0 + DAY);
    for (const bad of [
      { ...base, notAfter: base.notBefore },
      { ...base, notBefore: base.notAfter, notAfter: base.notBefore },
      { ...base, notAfter: 'never' },
      { ...base, notBefore: 12345 },
      { ...base, notAfter: undefined },
    ]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: bad }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('KEY_NOT_VALID');
    }
    expect((await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: { ...base, status: 'retiring' } }))).proceed).toBe(true);
    for (const status of ['revoked', 'pending', 'ACTIVE', '', null, 1]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: { ...base, status } }));
      expect(res.proceed).toBe(false);
    }
  });

  it('VERIFY-04 key id confusion: exact kid match inside the pinned keyset and no fallback to another key', async () => {
    const a = await signedAllow();
    const { key: keyB } = await generateSigningKey('live', T0);
    const entryA = publicKeyEntry(a.key, 'active', T0 - DAY, T0 + DAY);
    const entryB = publicKeyEntry(keyB, 'active', T0 - DAY, T0 + DAY);
    const both: KeySet = { issuer: ISSUER, environment: 'live', keys: [entryB, entryA] };
    expect((await verifyDevnetTxReceiptForAction(input({ receipt: a.receipt, signatureBase64: a.signature, publicKeyJwkOrBytes: both }))).proceed).toBe(true);

    // Signed by B while naming A's kid: A's key is selected and the signature fails.
    const forgedPayload = { ...a.receipt, taskId: 'task-forged-01' };
    const forgedSig = await rawSign(forgedPayload, keyB);
    const forged = await verifyDevnetTxReceiptForAction(input({ receipt: forgedPayload, signatureBase64: forgedSig, publicKeyJwkOrBytes: both }));
    expect(forged.proceed).toBe(false);
    expect(forged.reasonCodes).toEqual(['INVALID_SIGNATURE']);

    // A kid that is not in the keyset: refused, even though the signature is valid under a key that IS in the keyset.
    const unknownKidPayload = { ...a.receipt, keyId: 'live-20261208-ZZZZZZZZ' };
    const unknownKidSig = await rawSign(unknownKidPayload, a.key);
    for (const keys of [both, { issuer: ISSUER, environment: 'live', keys: [entryA] } as KeySet]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: unknownKidPayload, signatureBase64: unknownKidSig, publicKeyJwkOrBytes: keys }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toEqual(['KEY_ID_MISMATCH']);
    }
    // A single pinned JWK whose kid differs from the receipt's: refused.
    const mismatch = await verifyDevnetTxReceiptForAction(input({ receipt: unknownKidPayload, signatureBase64: unknownKidSig, publicKeyJwkOrBytes: entryA }));
    expect(mismatch.proceed).toBe(false);
    expect(mismatch.reasonCodes).toEqual(['KEY_ID_MISMATCH']);

    // Unusable keysets are refused as a whole.
    const unusable: unknown[] = [
      { issuer: ISSUER, environment: 'live', keys: [] },
      { issuer: ISSUER, environment: 'live', keys: [entryA, { ...entryB, kid: entryA.kid }] }, // duplicate kid
      { issuer: ISSUER, environment: 'live', keys: [entryA, null] },
      { issuer: ISSUER, environment: 'live', keys: [{ ...entryA, kid: undefined }] },
      { issuer: ISSUER, environment: 'replay', keys: [entryA] },
      { issuer: ISSUER, environment: 'live', keys: Array.from({ length: 33 }, () => entryA) },
      { issuer: ISSUER, environment: 'live', keys: [{ ...entryA, d: 'private-part-present' }] },
      { issuer: ISSUER, environment: 'live', keys: [{ ...entryA, kty: 'EC' }] },
      { issuer: ISSUER, environment: 'live', keys: [{ ...entryA, x: `${entryA.x}=` }] },
      { issuer: ISSUER, environment: 'live', keys: [{ ...entryA, use: 'enc' }] },
      { issuer: ISSUER, environment: 'live', keys: [{ ...entryA, alg: 'ES256' }] },
    ];
    for (const ks of unusable) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: a.receipt, signatureBase64: a.signature, publicKeyJwkOrBytes: ks }));
      expect(res.proceed).toBe(false);
    }
    // Public keys of the wrong shape.
    for (const pk of [null, undefined, 'key', 42, [], new Uint8Array(31), new Uint8Array(33), new Uint8Array(0), {}, { keys: 'x' }]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: a.receipt, signatureBase64: a.signature, publicKeyJwkOrBytes: pk }));
      expect(res.proceed).toBe(false);
    }
  });

  it('VERIFY-05 TTL and clock-skew bounds; expiry is exclusive', async () => {
    // TTL exactly at the cap verifies; one millisecond more does not, even when the issuer key signed it.
    const atCap = await signedAllow({ expiresAtMs: T0 + DEVNET_TX_MAX_TTL_MS });
    expect((await verifyDevnetTxReceiptForAction(input({ receipt: atCap.receipt, signatureBase64: atCap.signature, publicKeyJwkOrBytes: atCap.pub }))).proceed).toBe(true);
    const overPayload = { ...atCap.receipt, expiresAtMs: T0 + DEVNET_TX_MAX_TTL_MS + 1 };
    const over = await verifyDevnetTxReceiptForAction(input({ receipt: overPayload, signatureBase64: await rawSign(overPayload, atCap.key), publicKeyJwkOrBytes: atCap.pub }));
    expect(over.proceed).toBe(false);
    expect(over.reasonCodes).toEqual(['TTL_EXCEEDED']);

    // Expiry: the last valid instant is expiresAtMs - 1.
    const s = await signedAllow();
    const at = (nowMs: number, maxFutureSkewMs?: number) =>
      verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, nowMs, ...(maxFutureSkewMs !== undefined ? { maxFutureSkewMs } : {}) }));
    expect((await at(s.receipt.expiresAtMs - 1)).proceed).toBe(true);
    expect((await at(s.receipt.expiresAtMs)).reasonCodes).toEqual(['RECEIPT_EXPIRED']);
    expect((await at(s.receipt.expiresAtMs + 1)).reasonCodes).toEqual(['RECEIPT_EXPIRED']);
    // No skew allowance ever extends the expiry.
    expect((await at(s.receipt.expiresAtMs, 5_000)).reasonCodes).toEqual(['RECEIPT_EXPIRED']);

    // A receipt from the future: refused by default, tolerated only within the configured skew, which is capped at 5 s.
    expect((await at(T0)).proceed).toBe(true);
    expect((await at(T0 - 1)).reasonCodes).toEqual(['RECEIPT_NOT_YET_VALID']);
    expect((await at(T0 - 5_000, 5_000)).proceed).toBe(true);
    expect((await at(T0 - 5_001, 5_000)).reasonCodes).toEqual(['RECEIPT_NOT_YET_VALID']);
    for (const badSkew of [5_001, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100', null]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, maxFutureSkewMs: badSkew as number }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('INVALID_VERIFY_INPUT');
    }
    // "now" must be a real instant.
    for (const badNow of [undefined, null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', new Date(T0)]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, nowMs: badNow as number }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('INVALID_VERIFY_INPUT');
    }
  });

  it('VERIFY-06 the expected STOP epoch is required and must match exactly', async () => {
    const s = await signedAllow(); // stopEpoch 3
    for (const bad of [undefined, null, '3', 3.5, -3, Number.NaN, Number.POSITIVE_INFINITY, [3], { epoch: 3 }, true]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, expectedStopEpoch: bad as number }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('INVALID_VERIFY_INPUT');
      expect(res.reasonCodes).toContain('STOP_EPOCH_MISMATCH');
    }
    for (const other of [0, 2, 4, Number.MAX_SAFE_INTEGER]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, expectedStopEpoch: other }));
      expect(res.reasonCodes).toEqual(['STOP_EPOCH_MISMATCH']);
    }
    // A malformed expected policy revision is a mismatch, never a pass.
    for (const rev of ['', 'has space', 5, null, {}]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, expectedPolicyRevision: rev as string }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('POLICY_REVISION_MISMATCH');
    }
    // The only accepted cluster is devnet.
    const wrongCluster = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, expectedCluster: 'mainnet-beta' as unknown as 'devnet' }));
    expect(wrongCluster.reasonCodes).toEqual(['CLUSTER_MISMATCH']);
  });

  it('VERIFY-07 malformed input never throws and never proceeds', async () => {
    const s = await signedAllow();
    const cyclic: Record<string, unknown> = { ...s.receipt };
    cyclic.self = cyclic;
    const throwing = Object.defineProperty({ ...s.receipt }, 'taskId', { enumerable: true, get() { throw new Error('boom'); } });
    const receipts: unknown[] = [
      undefined, null, 0, 1, '', 'ALLOW', true, [], [s.receipt], () => s.receipt, Symbol('r'), 10n,
      {}, { decision: 'ALLOW' }, cyclic, throwing,
      { ...s.receipt, stopEpoch: 10n },
      { ...s.receipt, taskId: 'x'.repeat(20_000) },
      { ...s.receipt, toJSON: () => ({ decision: 'ALLOW' }) },
      Object.create(s.receipt),
      new (class Receipt { decision = 'ALLOW'; })(),
      new Proxy({}, { ownKeys() { throw new Error('proxy'); } }),
      JSON.stringify(s.receipt),
    ];
    for (const receipt of receipts) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub }));
      expect(res.ok).toBe(false);
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes.length).toBeGreaterThan(0);
    }
    for (const signatureBase64 of [undefined, null, '', 'AAAA', 'not base64!', 12, {}, [], s.signature.slice(0, -4), `${s.signature}AAAA`, s.signature.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), ` ${s.signature}`, 'A'.repeat(4096)]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64, publicKeyJwkOrBytes: s.pub }));
      // (the base64url rewrite is identical to the original when the signature has no '+', '/' or '=': then it must still be the valid one)
      if (signatureBase64 === s.signature) continue;
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('INVALID_SIGNATURE');
    }
    for (const expectedTxMessageBytes of [undefined, null, '', TX_SHA, [...TX_BYTES], new Uint8Array(0), new Uint8Array(1233), TX_BYTES.buffer]) {
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: s.receipt, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub, expectedTxMessageBytes: expectedTxMessageBytes as Uint8Array }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('TX_MESSAGE_HASH_MISMATCH');
    }
    for (const whole of [undefined, null, 'x', 1, [], [s.receipt]]) {
      const res = await verifyDevnetTxReceiptForAction(whole as unknown as VerifyDevnetTxReceiptInput);
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toEqual(['INVALID_VERIFY_INPUT']);
    }
  });

  it('VERIFY-08 field order is irrelevant; duplicate keys, extra fields and non-ASCII look-alikes are refused', async () => {
    const s = await signedAllow();
    // Same content, reversed key order: still valid (the signature is over the canonical form).
    const reversed = Object.fromEntries(Object.entries(s.receipt).reverse());
    expect(Object.keys(reversed)[0]).toBe('keyId');
    expect((await verifyDevnetTxReceiptForAction(input({ receipt: reversed, signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub }))).proceed).toBe(true);
    // A JSON round trip (what a consumer does with the HTTP body) changes nothing.
    expect((await verifyDevnetTxReceiptForAction(input({ receipt: JSON.parse(JSON.stringify(s.receipt)), signatureBase64: s.signature, publicKeyJwkOrBytes: s.pub }))).proceed).toBe(true);

    // Duplicate keys in the JSON text: whichever value the parser keeps, a changed value breaks the signature.
    const { key } = await generateSigningKey('live', T0);
    const deny = await signDevnetTxReceipt(
      buildDevnetTxReceipt(decision({ decision: 'DENY', reasonCodes: ['STALE_STOP_EPOCH'] }), { receiptId: 'dtx_boundary_dup_01', keyId: key.kid }),
      key,
    );
    const text = JSON.stringify(deny.receipt).replace(/\}$/, ',"decision":"ALLOW","reasonCodes":[]}');
    const dupParsed = JSON.parse(text) as Record<string, unknown>;
    expect(dupParsed.decision).toBe('ALLOW'); // the parser kept the last value
    const dup = await verifyDevnetTxReceiptForAction(input({ receipt: dupParsed, signatureBase64: deny.signature, publicKeyJwkOrBytes: base64UrlDecode(key.publicX) }));
    expect(dup.proceed).toBe(false);
    expect(dup.reasonCodes).toContain('INVALID_SIGNATURE');

    // Extra field: refused (exact 19 keys), also when the issuer key signed the extended payload.
    const extra = { ...s.receipt, note: 'approved by operator' };
    const extraRes = await verifyDevnetTxReceiptForAction(input({ receipt: extra, signatureBase64: await rawSign(extra, s.key), publicKeyJwkOrBytes: s.pub }));
    expect(extraRes.proceed).toBe(false);
    expect(extraRes.reasonCodes).toContain('INVALID_RECEIPT_SCHEMA');

    // Non-ASCII look-alikes, full-width digits, zero-width characters, lone surrogates: not valid identifiers or amounts.
    const lookAlikes: Array<Partial<Record<keyof DevnetTxAssessmentReceipt, unknown>>> = [
      { taskId: 'tаsk-boundary-01' }, // Cyrillic a
      { correlationId: 'corr-boundary-01​' }, // zero-width space
      { policyRevision: 'sentinel-devnet-tx-v１' }, // full-width digit
      { grossLamports: '１000000' },
      { humanLamports: '950000 ' },
      { mekuFeeLamports: '+50000' },
      { grossLamports: '01000000' },
      { receiptId: 'dtx_\ud800' }, // lone surrogate
      { decision: 'ALLΟW' }, // Greek Omicron
      { cluster: 'devnet\u0000' },
      { stopEpoch: '3' },
      { stopEpoch: 3.0000001 },
      { evaluatedAtMs: -1 },
      { coinGeckoUsed: 0 },
    ];
    for (const change of lookAlikes) {
      const payload = { ...s.receipt, ...change };
      let sig = s.signature;
      try {
        sig = await rawSign(payload, s.key); // give it a valid issuer signature whenever the payload can be canonicalised
      } catch {
        /* a lone surrogate cannot be canonicalised: keep the original signature */
      }
      const res = await verifyDevnetTxReceiptForAction(input({ receipt: payload, signatureBase64: sig, publicKeyJwkOrBytes: s.pub }));
      expect(res.proceed).toBe(false);
      expect(res.reasonCodes).toContain('INVALID_RECEIPT_SCHEMA');
    }
  });
});
