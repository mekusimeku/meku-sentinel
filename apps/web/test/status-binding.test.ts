/**
 * Environment: unit (Node WebCrypto Ed25519). The in-browser verifier with the status-to-payload binding
 * (ReceiptStatus.payloadHash = SHA-256 of the JCS payload, ops review fix): a receipt re-signed with the real key
 * for another intent under a genuine, CURRENT receipt id is refused. Synthetic fixtures only.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { canonicalize, fixedClock, sha256Hex, type ReceiptStatus, type SignedReceipt } from '@sentinel/contracts';
import { GuardError, readReceiptStatus } from '../src/guards';
import { verifyReceiptInBrowser, type BrowserVerifierConfig } from '../src/verify';
import { POLICY, intentFor, keyset, makeWorld, receiptFor, statusFor, type World } from '../../../tests/ui/fixtures/factory';

let w: World;
beforeAll(async () => {
  w = await makeWorld(Date.parse('2026-12-02T12:00:00.000Z'));
});

function cfg(status: ReceiptStatus, mint: string): BrowserVerifierConfig {
  const fetch = async (url: string): Promise<Response> =>
    new Response(JSON.stringify(url.includes('sentinel-keys.json') ? keyset(w.live, w.now) : status), { status: 200 });
  return {
    consumer: 'live consumer', environment: 'live', keysetUrl: '/.well-known/sentinel-keys.json', statusUrl: (id) => `/api/v1/receipts/${id}/status`,
    expectedIssuer: null, expectedAudience: null, expectedPolicyHash: w.policyHash, expectedIntent: intentFor(mint),
    maxTtlSec: POLICY.receiptTtlSec, maxClockSkewSec: POLICY.maxClockSkewSec, requireAllow: true, fetch, clock: fixedClock(w.now),
  };
}

const hashOf = async (r: SignedReceipt) => sha256Hex(canonicalize(r.payload));

describe('verifyReceiptInBrowser: status payloadHash binding', () => {
  it('proceeds when the status payloadHash matches the receipt payload', async () => {
    const r = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!) });
    const rep = await verifyReceiptInBrowser(r, cfg(statusFor(r, w.now, { payloadHash: await hashOf(r) }), w.mints[0]!));
    expect(rep.refusals).toEqual([]);
    expect(rep.proceed).toBe(true);
  });

  it('refuses a same-key forgery for another intent under the genuine receipt id (STATUS_NOT_CURRENT)', async () => {
    const genuine = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!) });
    const forged = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[1]!), receiptId: genuine.payload.receiptId });
    const rep = await verifyReceiptInBrowser(forged, cfg(statusFor(genuine, w.now, { payloadHash: await hashOf(genuine) }), w.mints[1]!));
    expect(rep.signatureValid).toBe(true);
    expect(rep.refusals).toEqual(['STATUS_NOT_CURRENT']);
    expect(rep.proceed).toBe(false);
  });

  // Ops follow-up: the web guard and verifier agree with @sentinel/client parseStatus on the downgrade case. Only an absent
  // payloadHash means "older issuer, no binding"; null, or anything that is not 64 lowercase hex, is a malformed status.
  it('the guard accepts payloadHash only when absent or 64 lowercase hex (null is malformed, as in @sentinel/client)', async () => {
    const r = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!) });
    const base = statusFor(r, w.now);
    expect(readReceiptStatus(base).payloadHash).toBeUndefined();
    const good = await hashOf(r);
    expect(readReceiptStatus({ ...base, payloadHash: good }).payloadHash).toBe(good);
    for (const bad of [null, '', 'ABC', 'g'.repeat(64), 'A'.repeat(64), good.slice(1), `${good}0`, 42, {}]) {
      expect(() => readReceiptStatus({ ...base, payloadHash: bad }), JSON.stringify(bad)).toThrow(GuardError);
    }
  });

  it('a status with payloadHash null is refused (STATUS_UNAVAILABLE), never read as "no binding"', async () => {
    const genuine = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!) });
    const forged = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[1]!), receiptId: genuine.payload.receiptId });
    for (const [receipt, mint] of [[genuine, w.mints[0]!], [forged, w.mints[1]!]] as const) {
      const rep = await verifyReceiptInBrowser(receipt, cfg(statusFor(genuine, w.now, { payloadHash: null as never }), mint));
      expect(rep.signatureValid).toBe(true);
      expect(rep.refusals).toEqual(['STATUS_UNAVAILABLE']);
      expect(rep.proceed).toBe(false);
    }
    // Documented compatibility (same as @sentinel/client): a status WITHOUT payloadHash still verifies the genuine receipt.
    const legacy = await verifyReceiptInBrowser(genuine, cfg(statusFor(genuine, w.now), w.mints[0]!));
    expect(legacy.refusals).toEqual([]);
    expect(legacy.proceed).toBe(true);
  });
});
