/**
 * Unit & adversarial tests for `@sentinel/client` pre-sign verifier (`verifyDevnetTxReceiptForAction`).
 * Tests cryptographic binding between exact Solana transaction message bytes and Ed25519-signed
 * SENTINEL ALLOW receipts before wallet/Phantom signing.
 */
import { describe, expect, it } from 'vitest';
import {
  SENTINEL_DEVNET_TX_SCHEMA_VERSION,
  SOLANA_DEVNET_GENESIS_HASH,
  SOLANA_MAINNET_GENESIS_HASH,
  base64UrlDecode,
  decodeBase64Strict,
  encodeBase64,
  sha256HexSync,
  type DevnetTxAssessmentDecision,
  type KeySet,
} from '@sentinel/contracts';
import {
  buildDevnetTxReceipt,
  generateSigningKey,
  publicKeyEntry,
  signDevnetTxReceipt,
  SENTINEL_DEVNET_TX_RECEIPT_DOMAIN as RECEIPTS_DOMAIN,
} from '@sentinel/receipts';
import {
  SENTINEL_DEVNET_TX_RECEIPT_DOMAIN as CLIENT_DOMAIN,
  verifyDevnetTxReceipt,
  verifyDevnetTxReceiptForAction,
} from '@sentinel/client';

const T0 = Date.UTC(2026, 11, 8, 12, 0, 0);
const DAY = 86_400_000;
const TX_BYTES = Uint8Array.from([1, 0, 1, 2, ...Array.from({ length: 96 }, (_, i) => (i * 13 + 5) & 0xff)]);
const TX_SHA = sha256HexSync(TX_BYTES);

function allowDecision(over: Partial<DevnetTxAssessmentDecision> = {}): DevnetTxAssessmentDecision {
  return {
    schemaVersion: SENTINEL_DEVNET_TX_SCHEMA_VERSION,
    cluster: 'devnet',
    genesisHash: SOLANA_DEVNET_GENESIS_HASH,
    decision: 'ALLOW',
    reasonCodes: [],
    policyRevision: 'devnet-tx-policy-v1',
    txMessageSha256: TX_SHA,
    correlationId: 'corr-presign-01',
    taskId: 'task-presign-01',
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

describe('@sentinel/client verifyDevnetTxReceiptForAction (pre-sign binding)', () => {
  it('shares the exact domain separation string with @sentinel/receipts and exports verifyDevnetTxReceipt alias', () => {
    expect(CLIENT_DOMAIN).toBe('meku.sentinel.devnet_tx_assessment.v1');
    expect(CLIENT_DOMAIN).toBe(RECEIPTS_DOMAIN);
    expect(verifyDevnetTxReceipt).toBe(verifyDevnetTxReceiptForAction);
  });

  it('PASSES for valid signed ALLOW receipt with raw bytes, JWK, and KeySet public key inputs', async () => {
    const { key } = await generateSigningKey('live', T0);
    const receipt = buildDevnetTxReceipt(allowDecision(), { receiptId: 'dtx_ok_000001', keyId: key.kid });
    const signed = await signDevnetTxReceipt(receipt, key);
    const pubBytes = base64UrlDecode(key.publicX);
    const pubJwk = publicKeyEntry(key, 'active', T0 - DAY, T0 + DAY);
    const keySet: KeySet = { issuer: 'https://meku-sentinel.mekusi-team.workers.dev', environment: 'live', keys: [pubJwk] };

    for (const pub of [pubBytes, pubJwk, keySet]) {
      const res = await verifyDevnetTxReceiptForAction({
        receipt: signed.receipt,
        signatureBase64: signed.signature,
        publicKeyJwkOrBytes: pub,
        expectedTxMessageBytes: TX_BYTES,
        expectedCluster: 'devnet',
        expectedPolicyRevision: 'devnet-tx-policy-v1',
        expectedStopEpoch: 3,
        nowMs: T0 + 5_000,
      });
      expect(res).toEqual({
        ok: true,
        proceed: true,
        reasonCodes: [],
        computedTxMessageSha256: TX_SHA,
      });
    }
  });

  it('FAILS with TX_MESSAGE_HASH_MISMATCH on 1-bit transaction substitution after receipt issuance', async () => {
    const { key } = await generateSigningKey('live', T0);
    const receipt = buildDevnetTxReceipt(allowDecision(), { receiptId: 'dtx_sub_000001', keyId: key.kid });
    const signed = await signDevnetTxReceipt(receipt, key);

    const tamperedTx = new Uint8Array(TX_BYTES);
    tamperedTx[tamperedTx.length - 1] = tamperedTx[tamperedTx.length - 1]! ^ 0x01; // flip 1 bit!

    const res = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: base64UrlDecode(key.publicX),
      expectedTxMessageBytes: tamperedTx,
      expectedCluster: 'devnet',
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });

    expect(res.ok).toBe(false);
    expect(res.proceed).toBe(false);
    expect(res.reasonCodes).toEqual(['TX_MESSAGE_HASH_MISMATCH']);
    expect(res.computedTxMessageSha256).toBe(sha256HexSync(tamperedTx));
  });

  it('FAILS with RECEIPT_EXPIRED at exact expiry boundary (nowMs === expiresAtMs) and after expiry', async () => {
    const { key } = await generateSigningKey('live', T0);
    const receipt = buildDevnetTxReceipt(allowDecision(), { receiptId: 'dtx_exp_000001', keyId: key.kid });
    const signed = await signDevnetTxReceipt(receipt, key);
    const pubBytes = base64UrlDecode(key.publicX);

    // 1 ms before expiry -> PASS
    const justBefore = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: signed.receipt.expiresAtMs - 1,
    });
    expect(justBefore.ok).toBe(true);

    // Exact boundary nowMs === expiresAtMs -> FAIL
    const atExpiry = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: signed.receipt.expiresAtMs,
    });
    expect(atExpiry.ok).toBe(false);
    expect(atExpiry.reasonCodes).toContain('RECEIPT_EXPIRED');

    // Future-dated receipt (nowMs < evaluatedAtMs) -> FAIL
    const notYetValid = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 - 1,
    });
    expect(notYetValid.ok).toBe(false);
    expect(notYetValid.reasonCodes).toContain('RECEIPT_NOT_YET_VALID');
  });

  it('FAILS with STOP_EPOCH_MISMATCH on stale or future stopEpoch', async () => {
    const { key } = await generateSigningKey('live', T0);
    const receipt = buildDevnetTxReceipt(allowDecision({ stopEpoch: 3 }), { receiptId: 'dtx_ep_000001', keyId: key.kid });
    const signed = await signDevnetTxReceipt(receipt, key);
    const pubBytes = base64UrlDecode(key.publicX);

    const stale = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 4,
      nowMs: T0 + 1_000,
    });
    expect(stale.ok).toBe(false);
    expect(stale.reasonCodes).toEqual(['STOP_EPOCH_MISMATCH']);

    const future = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 2,
      nowMs: T0 + 1_000,
    });
    expect(future.ok).toBe(false);
    expect(future.reasonCodes).toEqual(['STOP_EPOCH_MISMATCH']);
  });

  it('FAILS with NON_ALLOW_DECISION for a cryptographically valid signed DENY receipt', async () => {
    const { key } = await generateSigningKey('live', T0);
    const denyReceipt = buildDevnetTxReceipt(
      allowDecision({ decision: 'DENY', reasonCodes: ['DEVNET_SIMULATION_FAILED'] }),
      { receiptId: 'dtx_deny_000001', keyId: key.kid },
    );
    const signedDeny = await signDevnetTxReceipt(denyReceipt, key);

    const res = await verifyDevnetTxReceiptForAction({
      receipt: signedDeny.receipt,
      signatureBase64: signedDeny.signature,
      publicKeyJwkOrBytes: base64UrlDecode(key.publicX),
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(res.ok).toBe(false);
    expect(res.proceed).toBe(false);
    expect(res.reasonCodes).toEqual(['NON_ALLOW_DECISION']);
  });

  it('FAILS on policyRevision mismatch, tampered signature, revoked/expired key, replay keyset, and getter-based TOCTOU tricks', async () => {
    const { key } = await generateSigningKey('live', T0);
    const receipt = buildDevnetTxReceipt(allowDecision(), { receiptId: 'dtx_adv_000001', keyId: key.kid });
    const signed = await signDevnetTxReceipt(receipt, key);
    const pubBytes = base64UrlDecode(key.publicX);

    // Wrong expectedPolicyRevision
    const wrongRev = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedPolicyRevision: 'devnet-tx-policy-v2',
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(wrongRev.ok).toBe(false);
    expect(wrongRev.reasonCodes).toEqual(['POLICY_REVISION_MISMATCH']);

    // Wrong expectedAudience (R2)
    const wrongAud = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedAudience: 'neura-2500-private-staging',
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(wrongAud.ok).toBe(false);
    expect(wrongAud.reasonCodes).toEqual(['AUDIENCE_MISMATCH']);

    // 1-bit tampered signature
    const sigBytes = decodeBase64Strict(signed.signature)!;
    sigBytes[63] = sigBytes[63]! ^ 0x80;
    const badSig = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: encodeBase64(sigBytes),
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(badSig.ok).toBe(false);
    expect(badSig.reasonCodes).toEqual(['INVALID_SIGNATURE']);

    // Revoked JWK entry
    const revokedJwk = publicKeyEntry(key, 'revoked', T0 - DAY, T0 + DAY);
    const revRes = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: revokedJwk,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(revRes.ok).toBe(false);
    expect(revRes.reasonCodes).toContain('REVOKED_KEY');

    // Expired JWK entry
    const expiredJwk = publicKeyEntry(key, 'active', T0 - 2 * DAY, T0 - DAY);
    const expKeyRes = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: expiredJwk,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(expKeyRes.ok).toBe(false);
    expect(expKeyRes.reasonCodes).toContain('KEY_NOT_VALID');

    // Replay KeySet rejected fail-closed
    const replayKeySet: KeySet = {
      issuer: 'https://meku-sentinel.mekusi-team.workers.dev/replay',
      environment: 'replay',
      keys: [publicKeyEntry(key, 'active', T0 - DAY, T0 + DAY)],
    };
    const replayRes = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: replayKeySet,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(replayRes.ok).toBe(false);
    expect(replayRes.reasonCodes).toContain('INVALID_PUBLIC_KEY');

    // Mutated genesisHash / coinGeckoUsed: true / cluster: mainnet-beta rejected
    const badCluster = await verifyDevnetTxReceiptForAction({
      receipt: { ...signed.receipt, cluster: 'mainnet-beta', genesisHash: SOLANA_MAINNET_GENESIS_HASH, coinGeckoUsed: true },
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(badCluster.ok).toBe(false);
    expect(badCluster.reasonCodes).toContain('CLUSTER_MISMATCH');
    expect(badCluster.reasonCodes).toContain('GENESIS_HASH_MISMATCH');
    expect(badCluster.reasonCodes).toContain('COINGECKO_USED_FORBIDDEN');

    // Getter-based TOCTOU payload is frozen on first JSON snapshot
    let reads = 0;
    const trickyReceipt = {
      ...signed.receipt,
      get txMessageSha256() {
        reads++;
        return reads === 1 ? '0'.repeat(64) : TX_SHA;
      },
    };
    const trickyRes = await verifyDevnetTxReceiptForAction({
      receipt: trickyReceipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: pubBytes,
      expectedTxMessageBytes: TX_BYTES,
      expectedStopEpoch: 3,
      nowMs: T0 + 1_000,
    });
    expect(trickyRes.ok).toBe(false);
    expect(trickyRes.reasonCodes).toContain('TX_MESSAGE_HASH_MISMATCH');
    expect(reads).toBe(1);
  });
});
