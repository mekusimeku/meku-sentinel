/**
 * Sign-time guard of the devnet tx signer (apps/worker/src/devnet-tx-signing.ts, used by SentinelCore.signDevnetTxDecision).
 * FIXTURE tests: real WebCrypto Ed25519, a deferred promise stands in for a slow key load or signature, plain variables
 * stand in for the Durable Object's storage. Interleavings are driven by deferred promises, not by timing.
 *
 *  - SIGN-01: defect S2-01. The kill switch, the STOP epoch or a revocation that lands while the signing key is being
 *    obtained must be seen by the decision that gets signed.
 *  - SIGN-02: the same change landing while the signature itself is computed: the ALLOW is discarded, a DENY is signed.
 *  - SIGN-03: an unchanged guard still yields an ALLOW that the independent client verifier accepts.
 *  - SIGN-04: the signer never upgrades a DENY, never changes the policy revision, and refuses malformed decisions.
 *  - SIGN-05: receipt ids are unique and well formed.
 */
import { describe, expect, it } from 'vitest';
import { ApiError, DEVNET_TX_MAX_TTL_MS, base64UrlDecode, randomId, type DevnetTxAssessmentDecision } from '@sentinel/contracts';
import { generateSigningKey, verifyDevnetTxReceiptSignature, type SigningKey } from '@sentinel/receipts';
import { verifyDevnetTxReceiptForAction } from '@sentinel/client';
import { finalizeDevnetTxDecision, signDevnetTxDecisionGuarded, type DevnetTxLiveGuard, type DevnetTxSigningDeps } from '../../apps/worker/src/devnet-tx-signing';
import { NOW_MS, POLICY_REVISION, allowDecision, buildPayoutRequest, deferred } from './fable_second_mind_support';

interface World {
  live: DevnetTxLiveGuard;
  key: SigningKey;
  /** Resolve to let the key load finish. Null: the key is available at once. */
  keyGate: ReturnType<typeof deferred> | null;
  liveReads: number;
  ids: string[];
  deps: DevnetTxSigningDeps;
}

async function world(over: Partial<DevnetTxLiveGuard> = {}, gated = false): Promise<World> {
  const { key } = await generateSigningKey('live', NOW_MS);
  const w: World = {
    live: { principalRevoked: false, killSwitchActive: false, activeStopEpoch: 1, ...over },
    key,
    keyGate: gated ? deferred() : null,
    liveReads: 0,
    ids: [],
    deps: undefined as unknown as DevnetTxSigningDeps,
  };
  w.deps = {
    now: () => NOW_MS,
    signingKey: async () => {
      if (w.keyGate) await w.keyGate.promise;
      return w.key;
    },
    readLive: () => {
      w.liveReads += 1;
      return { ...w.live };
    },
    newReceiptId: () => {
      const id = randomId('dtx_', 16);
      w.ids.push(id);
      return id;
    },
  };
  return w;
}

const fixture = () => {
  const { request, messageBytes } = buildPayoutRequest({ stopEpoch: 1 });
  return { decision: allowDecision(request), messageBytes };
};

async function expectApiError(p: Promise<unknown>, code: string): Promise<ApiError> {
  let caught: unknown = null;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ApiError);
  expect((caught as ApiError).code).toBe(code);
  return caught as ApiError;
}

describe('devnet tx signer: live guard at the moment of signing', () => {
  it('SIGN-01 (S2-01) a kill switch, STOP-epoch advance or revocation that lands while the signing key is obtained is never signed as ALLOW', async () => {
    const { decision } = fixture();

    // Kill switch engaged during the key await.
    const ks = await world({}, true);
    const ksPending = signDevnetTxDecisionGuarded(decision, ks.deps);
    await Promise.resolve();
    ks.live.killSwitchActive = true;
    ks.keyGate!.resolve();
    const ksSigned = await ksPending;
    expect(ksSigned.receipt.decision).toBe('DENY');
    expect(ksSigned.receipt.reasonCodes).toEqual(['KILL_SWITCH_ACTIVE']);
    expect((await verifyDevnetTxReceiptSignature(ksSigned.receipt, ksSigned.signature, base64UrlDecode(ks.key.publicX))).ok).toBe(true);

    // STOP epoch advanced during the key await: DENY that carries the live epoch.
    const ep = await world({}, true);
    const epPending = signDevnetTxDecisionGuarded(decision, ep.deps);
    await Promise.resolve();
    ep.live.activeStopEpoch = 2;
    ep.keyGate!.resolve();
    const epSigned = await epPending;
    expect(epSigned.receipt.decision).toBe('DENY');
    expect(epSigned.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
    expect(epSigned.receipt.stopEpoch).toBe(2);

    // Credential revoked during the key await: no receipt at all.
    const rv = await world({}, true);
    const rvPending = signDevnetTxDecisionGuarded(decision, rv.deps);
    await Promise.resolve();
    rv.live.principalRevoked = true;
    rv.keyGate!.resolve();
    await expectApiError(rvPending, 'UNAUTHORIZED');
    expect(rv.ids).toHaveLength(0);
  });

  it('SIGN-02 the same change landing while the signature is computed: the ALLOW is discarded and a DENY is returned', async () => {
    const { decision } = fixture();

    for (const change of ['KILL_SWITCH', 'STOP_EPOCH', 'REVOKED'] as const) {
      const w = await world();
      // A key whose first signature yields to other work: the guard changes in that gap.
      const realSign = crypto.subtle.sign.bind(crypto.subtle);
      let signCalls = 0;
      const original = crypto.subtle.sign;
      (crypto.subtle as unknown as { sign: unknown }).sign = async (...args: Parameters<typeof realSign>) => {
        signCalls += 1;
        const out = await realSign(...args);
        if (signCalls === 1) {
          if (change === 'KILL_SWITCH') w.live.killSwitchActive = true;
          if (change === 'STOP_EPOCH') w.live.activeStopEpoch = 2;
          if (change === 'REVOKED') w.live.principalRevoked = true;
        }
        return out;
      };
      try {
        if (change === 'REVOKED') {
          await expectApiError(signDevnetTxDecisionGuarded(decision, w.deps), 'UNAUTHORIZED');
          continue;
        }
        const signed = await signDevnetTxDecisionGuarded(decision, w.deps);
        expect(signed.receipt.decision).toBe('DENY');
        expect(signed.receipt.reasonCodes).toEqual([change === 'KILL_SWITCH' ? 'KILL_SWITCH_ACTIVE' : 'STALE_STOP_EPOCH']);
        if (change === 'STOP_EPOCH') expect(signed.receipt.stopEpoch).toBe(2);
        expect(signCalls).toBe(2);
        // The discarded ALLOW and the returned DENY have different receipt ids; only the DENY left the signer.
        expect(w.ids).toHaveLength(2);
        expect(signed.receipt.receiptId).toBe(w.ids[1]!);
        expect((await verifyDevnetTxReceiptSignature(signed.receipt, signed.signature, base64UrlDecode(w.key.publicX))).ok).toBe(true);
      } finally {
        (crypto.subtle as unknown as { sign: unknown }).sign = original;
      }
    }
  });

  it('SIGN-03 an unchanged guard yields one ALLOW that the client verifier accepts; the guard is read after the key, and again after the signature', async () => {
    const { decision, messageBytes } = fixture();
    const w = await world({}, true);
    const pending = signDevnetTxDecisionGuarded(decision, w.deps);
    await Promise.resolve();
    const readsBeforeKey = w.liveReads;
    w.keyGate!.resolve();
    const signed = await pending;
    expect(signed.receipt.decision).toBe('ALLOW');
    expect(signed.receipt.reasonCodes).toEqual([]);
    expect(signed.receipt.stopEpoch).toBe(1);
    expect(signed.receipt.policyRevision).toBe(POLICY_REVISION);
    expect(w.ids).toHaveLength(1);
    // At least one read after the key became available and one after the signature.
    expect(w.liveReads - readsBeforeKey).toBeGreaterThanOrEqual(2);

    const verified = await verifyDevnetTxReceiptForAction({
      receipt: signed.receipt,
      signatureBase64: signed.signature,
      publicKeyJwkOrBytes: base64UrlDecode(w.key.publicX),
      expectedTxMessageBytes: messageBytes,
      expectedStopEpoch: 1,
      expectedPolicyRevision: POLICY_REVISION,
      nowMs: NOW_MS + 1_000,
    });
    expect(verified.proceed).toBe(true);
  });

  it('SIGN-04 never upgrades a DENY, keeps the evaluated policy revision, and refuses malformed, expired or over-long decisions', async () => {
    const { decision } = fixture();
    const w = await world();

    // A DENY stays a DENY with its own reasons, whatever the live guard says.
    const deny: DevnetTxAssessmentDecision = { ...decision, decision: 'DENY', reasonCodes: ['DEVNET_SIMULATION_FAILED'] };
    const signedDeny = await signDevnetTxDecisionGuarded(deny, w.deps);
    expect(signedDeny.receipt.decision).toBe('DENY');
    expect(signedDeny.receipt.reasonCodes).toEqual(['DEVNET_SIMULATION_FAILED']);
    expect(finalizeDevnetTxDecision(deny, { killSwitchActive: false, activeStopEpoch: 1 }, NOW_MS).decision).toBe('DENY');
    // A decision that claims ALLOW but carries reasons is not a valid decision.
    await expectApiError(signDevnetTxDecisionGuarded({ ...decision, reasonCodes: ['DEVNET_SIMULATION_FAILED'] }, w.deps), 'INTERNAL');

    // Kill switch already on: DENY; reasons are ordered canonically (kill switch first).
    const on = await world({ killSwitchActive: true, activeStopEpoch: 4 });
    const signedOn = await signDevnetTxDecisionGuarded(decision, on.deps);
    expect(signedOn.receipt.decision).toBe('DENY');
    expect(signedOn.receipt.reasonCodes).toEqual(['KILL_SWITCH_ACTIVE', 'STALE_STOP_EPOCH']);
    expect(signedOn.receipt.stopEpoch).toBe(4);

    // Expiry is exclusive and the TTL is capped at signing time.
    for (const [expiresAtMs, expected] of [
      [NOW_MS, 'DENY'],
      [NOW_MS + 1, 'ALLOW'],
      [NOW_MS + DEVNET_TX_MAX_TTL_MS, 'ALLOW'],
      [NOW_MS + DEVNET_TX_MAX_TTL_MS + 1, 'DENY'],
    ] as const) {
      const f = finalizeDevnetTxDecision({ ...decision, expiresAtMs }, { killSwitchActive: false, activeStopEpoch: 1 }, NOW_MS);
      expect(f.decision).toBe(expected);
      if (expected === 'DENY') expect(f.reasonCodes).toEqual(['ASSESSMENT_EXPIRED_OR_TTL_EXCEEDED']);
    }

    // The receipt carries the revision the decision was evaluated under; a malformed revision is never signed.
    const other = await signDevnetTxDecisionGuarded({ ...decision, policyRevision: 'sentinel-devnet-tx-v2' }, w.deps);
    expect(other.receipt.policyRevision).toBe('sentinel-devnet-tx-v2');
    for (const bad of ['bad revision with spaces', 'rev\u00e9', 'x'.repeat(129), '']) {
      let threw = false;
      try {
        await signDevnetTxDecisionGuarded({ ...decision, policyRevision: bad }, w.deps);
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
    }

    // Malformed decisions: refused with a generic error that echoes nothing.
    for (const bad of [null, 'ALLOW', [], {}, { ...decision, decision: 'MAYBE' }, { ...decision, extra: '<script>HOSTILE_TOKEN</script>' }, { ...decision, stopEpoch: -1 }]) {
      const err = await expectApiError(signDevnetTxDecisionGuarded(bad, w.deps), 'INTERNAL');
      expect(err.message).toBe('invalid devnet tx decision');
    }

    // A principal revoked before signing starts gets no receipt and no key work.
    const revoked = await world({ principalRevoked: true });
    await expectApiError(signDevnetTxDecisionGuarded(decision, revoked.deps), 'UNAUTHORIZED');
    expect(revoked.ids).toHaveLength(0);
  });

  it('SIGN-05 receipt ids are unique and well formed across many signatures', async () => {
    const { decision } = fixture();
    const w = await world();
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const signed = await signDevnetTxDecisionGuarded(decision, w.deps);
      expect(signed.receipt.receiptId).toMatch(/^dtx_[A-Za-z0-9_-]{22}$/);
      seen.add(signed.receipt.receiptId);
    }
    expect(seen.size).toBe(200);
  });
});
