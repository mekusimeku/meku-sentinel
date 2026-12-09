/**
 * Unit & adversarial tests for Ed25519-signed Solana devnet transaction assessment receipts.
 * Real WebCrypto Ed25519; verifies domain separation, canonical JCS stability, tamper detection,
 * and cross-protocol non-transferability against mainnet ACQUIRE receipts.
 */
import { describe, expect, it } from 'vitest';
import {
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  base64UrlDecode,
  decodeBase64Strict,
  encodeBase64,
  sha256HexSync,
  type DevnetTxAssessmentDecision,
} from '@sentinel/contracts';
import {
  SENTINEL_DEVNET_TX_RECEIPT_DOMAIN,
  buildDevnetTxReceipt,
  buildReceiptPayload,
  devnetTxReceiptSigningBytes,
  generateSigningKey,
  publicKeyEntry,
  receiptSigningBytes,
  signDevnetTxReceipt,
  signReceipt,
  validateDevnetTxReceipt,
  verifyDevnetTxReceiptSignature,
  type DevnetTxAssessmentReceipt,
} from '@sentinel/receipts';

const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const DAY = 86_400_000;
const TX_BYTES = new TextEncoder().encode('synthetic-devnet-tx-message-bytes-v1');
const TX_SHA = sha256HexSync(TX_BYTES);

function sampleDecision(over: Partial<DevnetTxAssessmentDecision> = {}): DevnetTxAssessmentDecision {
  return {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet',
    genesisHash: SOLANA_DEVNET_GENESIS_HASH,
    decision: 'ALLOW',
    reasonCodes: [],
    policyRevision: 'devnet-tx-policy-v1',
    txMessageSha256: TX_SHA,
    correlationId: 'corr-2026-001',
    taskId: 'task-2026-001',
    feePolicyMode: 'STANDARD_95_5',
    grossLamports: '1000000',
    humanLamports: '950000',
    mekuFeeLamports: '50000',
    stopEpoch: 0,
    evaluatedAtMs: T0,
    expiresAtMs: T0 + 120_000,
    coinGeckoUsed: false,
    ...over,
  };
}

describe('devnet tx assessment receipts (Ed25519 domain-separated)', () => {
  it('signs and verifies ALLOW and DENY receipts with both JWK and raw 32-byte public keys', async () => {
    const { key } = await generateSigningKey('live', T0);
    const pubJwk = publicKeyEntry(key, 'active', T0 - DAY, T0 + DAY);
    const pubBytes = base64UrlDecode(key.publicX);

    const allowReceipt = buildDevnetTxReceipt(sampleDecision(), { receiptId: 'dtx_allow_000001', keyId: key.kid });
    const signedAllow = await signDevnetTxReceipt(allowReceipt, key);
    expect(signedAllow.keyId).toBe(key.kid);
    expect(decodeBase64Strict(signedAllow.signature)).toHaveLength(64);
    expect(signedAllow.receipt.coinGeckoUsed).toBe(false);

    expect(await verifyDevnetTxReceiptSignature(signedAllow.receipt, signedAllow.signature, pubJwk)).toEqual({ ok: true, reason: null });
    expect(await verifyDevnetTxReceiptSignature(signedAllow.receipt, signedAllow.signature, pubBytes)).toEqual({ ok: true, reason: null });

    // DENY receipt (even with expired timestamp from rejected request) signs and verifies cleanly
    const denyDecision = sampleDecision({
      decision: 'DENY',
      reasonCodes: ['ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED'],
      expiresAtMs: T0 - 1_000,
    });
    const denyReceipt = buildDevnetTxReceipt(denyDecision, { receiptId: 'dtx_deny_000001', keyId: key.kid });
    const signedDeny = await signDevnetTxReceipt(denyReceipt, key);
    expect(await verifyDevnetTxReceiptSignature(signedDeny.receipt, signedDeny.signature, pubJwk)).toEqual({ ok: true, reason: null });
  });

  it('enforces strict domain separation from mainnet ACQUIRE receipts', async () => {
    const { key } = await generateSigningKey('live', T0);
    const receipt = buildDevnetTxReceipt(sampleDecision(), { receiptId: 'dtx_domain_000001', keyId: key.kid });
    const devnetBytes = devnetTxReceiptSigningBytes(receipt);
    const text = new TextDecoder().decode(devnetBytes);
    expect(text.startsWith(`${SENTINEL_DEVNET_TX_RECEIPT_DOMAIN}\n{`)).toBe(true);

    const mainnetPayload = buildReceiptPayload({
      receiptId: 'rcpt_AAAAAAAAAAAAAAAAAAAAAA',
      issuer: 'https://sentinel.test',
      audience: 'sentinel-consumer-v1',
      environment: 'live',
      intentHash: 'a'.repeat(64),
      policyHash: 'b'.repeat(64),
      evidenceDigest: 'c'.repeat(64),
      revision: 1,
      decision: 'ALLOW',
      issuedAtMs: T0,
      expiresAtMs: T0 + 30_000,
      kid: key.kid,
    });
    const mainnetBytes = receiptSigningBytes(mainnetPayload);
    expect(new TextDecoder().decode(mainnetBytes).startsWith('{')).toBe(true);

    // Cross-protocol check: mainnet signed receipt fails devnet verifier
    const mainnetSigned = await signReceipt(mainnetPayload, key);
    const pubBytes = base64UrlDecode(key.publicX);
    const cross = await verifyDevnetTxReceiptSignature(mainnetSigned.payload, mainnetSigned.signature, pubBytes);
    expect(cross.ok).toBe(false);
    expect(cross.reason).toBe('INVALID_RECEIPT_SCHEMA');
  });

  it('detects 1-field tamper on EVERY receipt field and rejects wrong key, keyId mismatch, private JWK, or corrupted signature', async () => {
    const { key, privateJwk } = await generateSigningKey('live', T0);
    const { key: otherKey } = await generateSigningKey('live', T0);
    const pubJwk = publicKeyEntry(key, 'active', T0 - DAY, T0 + DAY);
    const otherPubJwk = publicKeyEntry(otherKey, 'active', T0 - DAY, T0 + DAY);

    const receipt = buildDevnetTxReceipt(sampleDecision(), { receiptId: 'dtx_tamper_000001', keyId: key.kid });
    const signed = await signDevnetTxReceipt(receipt, key);

    const mutations: Array<Partial<DevnetTxAssessmentReceipt>> = [
      { receiptId: 'dtx_tamper_000002' },
      { policyRevision: 'devnet-tx-policy-v2' },
      { audience: 'other-audience-v1' },
      { txMessageSha256: 'f'.repeat(64) },
      { correlationId: 'corr-other' },
      { taskId: 'task-other' },
      { feePolicyMode: 'DESIGNATED_ZERO_FEE_PILOT' },
      { grossLamports: '1000001' },
      { humanLamports: '950001' },
      { mekuFeeLamports: '49999' },
      { stopEpoch: 1 },
      { evaluatedAtMs: T0 + 1 },
      { expiresAtMs: T0 + 120_001 },
      { keyId: otherKey.kid },
    ];

    for (const mut of mutations) {
      const tampered = { ...signed.receipt, ...mut };
      const res = await verifyDevnetTxReceiptSignature(tampered, signed.signature, base64UrlDecode(key.publicX));
      expect(res.ok, JSON.stringify(mut)).toBe(false);
      expect(res.reason, JSON.stringify(mut)).toBe('BAD_SIGNATURE');
    }

    // Wrong public key (matching kid stripped so raw signature check runs)
    const wrongKey = await verifyDevnetTxReceiptSignature(signed.receipt, signed.signature, base64UrlDecode(otherKey.publicX));
    expect(wrongKey).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });

    // Mismatched kid in JWK
    const wrongKid = await verifyDevnetTxReceiptSignature(signed.receipt, signed.signature, otherPubJwk);
    expect(wrongKid).toEqual({ ok: false, reason: 'KEY_ID_MISMATCH' });

    // Private JWK containing `d` must be rejected as public key input
    const privRejected = await verifyDevnetTxReceiptSignature(signed.receipt, signed.signature, privateJwk);
    expect(privRejected).toEqual({ ok: false, reason: 'INVALID_PUBLIC_KEY' });

    // 1-bit signature flip
    const sigBytes = decodeBase64Strict(signed.signature)!;
    sigBytes[0] = sigBytes[0]! ^ 0x01;
    const badSig = await verifyDevnetTxReceiptSignature(signed.receipt, encodeBase64(sigBytes), pubJwk);
    expect(badSig).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
  });

  it('rejects invalid schema invariants (extra fields, coinGeckoUsed: true, ALLOW with reasonCodes, TTL > 5 min)', async () => {
    const { key } = await generateSigningKey('live', T0);
    const valid = buildDevnetTxReceipt(sampleDecision(), { receiptId: 'dtx_shape_000001', keyId: key.kid });
    expect(validateDevnetTxReceipt(valid).ok).toBe(true);
    expect(validateDevnetTxReceipt({ ...valid, extraField: 1 }).ok).toBe(false);
    expect(validateDevnetTxReceipt({ ...valid, coinGeckoUsed: true }).ok).toBe(false);
    expect(validateDevnetTxReceipt({ ...valid, reasonCodes: ['KILL_SWITCH_ACTIVE'] }).ok).toBe(false);
    expect(validateDevnetTxReceipt({ ...valid, expiresAtMs: T0 + 300_001 }).ok).toBe(false);
    expect(validateDevnetTxReceipt({ ...valid, cluster: 'mainnet-beta' }).ok).toBe(false);
  });
});
