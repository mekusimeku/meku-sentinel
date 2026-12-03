/**
 * Environment: unit/fixture (in-process fake SENTINEL public endpoints, real Ed25519 signatures, fixed clock).
 * Status-to-payload binding (ops review fix, MISSED security item): ReceiptStatus.payloadHash = SHA-256(JCS(payload)).
 * A receipt re-signed with the issuer's own key for ANOTHER intent under a genuine, CURRENT receipt id must be refused.
 */
import { describe, expect, it } from 'vitest';
import { POLICY_ID, canonicalize, intentHash, sha256Hex } from '@sentinel/contracts';
import { verifyForAction } from '@sentinel/client';
import { INTENT, makeWorld } from './harness';

const OTHER_INTENT = { ...INTENT, mint: 'So11111111111111111111111111111111111111112', usdNotional: '999', policyId: POLICY_ID };

describe('receipt status binds the signed payload (payloadHash)', () => {
  it('a genuine receipt proceeds when the status carries its payloadHash', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    w.register(r, { payloadHash: await sha256Hex(canonicalize(r.payload)) });
    expect(await verifyForAction(r, INTENT, w.cfg())).toMatchObject({ proceed: true, refusals: [] });
  });

  it('a receipt forged with the real signing key under a genuine CURRENT receipt id is refused (STATUS_NOT_CURRENT)', async () => {
    const w = await makeWorld();
    const genuine = await w.issue();
    w.register(genuine, { payloadHash: await sha256Hex(canonicalize(genuine.payload)) });
    // Same key, receiptId, revision, decision and times; only the intent differs (the attacker's chosen action).
    const forged = await w.issue({
      receiptId: genuine.payload.receiptId, intentHash: await intentHash(OTHER_INTENT), register: false,
      issuedAtMs: Date.parse(genuine.payload.issuedAt), expiresAtMs: Date.parse(genuine.payload.expiresAt),
    });
    const res = await verifyForAction(forged, OTHER_INTENT, w.cfg());
    expect(res.proceed).toBe(false);
    expect(res.refusals).toEqual(['STATUS_NOT_CURRENT']);
    // the genuine receipt is unaffected
    expect((await verifyForAction(genuine, INTENT, w.cfg())).proceed).toBe(true);
  });

  it('documented compatibility: an older issuer that omits payloadHash gives no payload binding (the forgery is not detected)', async () => {
    const w = await makeWorld();
    const genuine = await w.issue();
    const forged = await w.issue({
      receiptId: genuine.payload.receiptId, intentHash: await intentHash(OTHER_INTENT), register: false,
      issuedAtMs: Date.parse(genuine.payload.issuedAt), expiresAtMs: Date.parse(genuine.payload.expiresAt),
    });
    expect((await verifyForAction(forged, OTHER_INTENT, w.cfg())).proceed).toBe(true);
  });

  it('a malformed payloadHash makes the status unusable (STATUS_UNAVAILABLE, fail closed)', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    for (const bad of ['', 'ABC', 'g'.repeat(64), 'A'.repeat(64), 42, null]) {
      w.register(r, { payloadHash: bad as never });
      const res = await verifyForAction(r, INTENT, w.cfg());
      expect(res.proceed).toBe(false);
      expect(res.refusals).toContain('STATUS_UNAVAILABLE');
    }
  });

  // Ops-verifier follow-up (payloadHash compatibility): the status contract is closed. This is why adding payloadHash was a
  // breaking change for pre-change builds (docs/API.md "Receipts", packages/client/README.md), and why any future field is too.
  it('documented breaking change: a status carrying a field this build does not know is STATUS_UNAVAILABLE (closed contract)', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const payloadHash = await sha256Hex(canonicalize(r.payload));
    w.register(r, { payloadHash });
    expect(await verifyForAction(r, INTENT, w.cfg())).toMatchObject({ proceed: true, refusals: [] });
    w.register(r, { payloadHash, futureField: 'x' } as never);
    const res = await verifyForAction(r, INTENT, w.cfg());
    expect(res.proceed).toBe(false);
    expect(res.refusals).toContain('STATUS_UNAVAILABLE');
  });
});
