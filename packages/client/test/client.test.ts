/**
 * Environment: unit/fixture (in-process fake SENTINEL public endpoints, real Ed25519 signatures, fixed clock).
 * Exercises every refusal code of verifyForAction, boundaries, fail-closed networking and the no-cache rule.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toRfc3339 } from '@sentinel/contracts';
import { generateSigningKey, importSigningKey, kidForPublicKey, publicKeyEntry } from '@sentinel/receipts';
import {
  CLOCK_SKEW_MS,
  STATUS_MAX_AGE_MS,
  REFUSAL_CODES,
  liveEndpoints,
  verifyForAction,
  withinActionWindow,
  type RefusalCode,
} from '@sentinel/client';
import { AUDIENCE, DAY, INTENT, ORIGIN, makeWorld } from './harness';

const PROCEED = { proceed: true, refusals: [] as RefusalCode[] };

describe('verifyForAction - positive path', () => {
  it('proceeds for a genuine, current, live ALLOW receipt; fetches keyset + status with no-store and no redirects', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const res = await verifyForAction(r, INTENT, w.cfg());
    expect(res).toMatchObject(PROCEED);
    expect(res.checkedAt).toBe(toRfc3339(w.clock.now()));
    expect(w.server.requests.map((q) => q.url).sort()).toEqual([
      `${ORIGIN}/.well-known/sentinel-keys.json`,
      `${ORIGIN}/api/v1/receipts/${r.payload.receiptId}/status`,
    ]);
    for (const q of w.server.requests) {
      expect(q.cache).toBe('no-store');
      expect(q.redirect).toBe('manual');
      expect(q.hasSignal).toBe(true);
      expect(q.method).toBe('GET');
    }
  });

  it('accepts the full Intent (requestId ignored) and an un-normalized notional', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    expect((await verifyForAction(r, { ...INTENT, usdNotional: '250.000', requestId: 'req-12345678' } as never, w.cfg())).proceed).toBe(true);
  });

  it('rotation overlap: a receipt signed by a retiring key still proceeds', async () => {
    const w = await makeWorld();
    const r = await w.issue({ key: w.keys.retiring });
    expect(await verifyForAction(r, INTENT, w.cfg())).toMatchObject(PROCEED);
  });

  it('expectedPolicyHash null skips pinning but status policy checks still apply', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    expect((await verifyForAction(r, INTENT, w.cfg({ expectedPolicyHash: null }))).proceed).toBe(true);
    w.register(r, { policyCurrent: false });
    expect((await verifyForAction(r, INTENT, w.cfg({ expectedPolicyHash: null }))).refusals).toEqual(['POLICY_NO_LONGER_CURRENT']);
  });
});

describe('verifyForAction - each refusal code', () => {
  it('SCHEMA: unknown fields, wrong types, non-objects; no network for malformed receipts', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const cases: unknown[] = [
      null, 'receipt', 42, [], { ...r, extra: 1 }, { ...r, payload: { ...r.payload, extra: 1 } },
      { ...r, payload: { ...r.payload, revision: '1' } }, { ...r, payload: { ...r.payload, version: 2 } },
      { payload: r.payload }, { ...r, signature: `${r.signature}A` }, JSON.parse('{"__proto__":{"x":1},"payload":{},"signature":""}'),
    ];
    for (const c of cases) {
      const res = await verifyForAction(c, INTENT, w.cfg());
      expect(res.proceed).toBe(false);
      expect(res.refusals[0]).toBe('SCHEMA');
    }
    expect(w.server.requests).toHaveLength(0);
  });

  it('snapshots the receipt once: getters cannot show different values to different checks', async () => {
    const w = await makeWorld();
    const real = await w.issue({ decision: 'REVIEW' });
    let reads = 0;
    const payload: Record<string, unknown> = { ...real.payload };
    Object.defineProperty(payload, 'decision', { enumerable: true, get: () => (reads++ === 0 ? 'REVIEW' : 'ALLOW') });
    const res = await verifyForAction({ signature: real.signature, payload }, INTENT, w.cfg());
    expect(reads).toBe(1);
    expect(res.refusals).toEqual(['NOT_ALLOW']);
  });

  it('cyclic, BigInt-bearing and oversized receipts are SCHEMA refusals (no throw, no network)', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const cyclic: Record<string, unknown> = { ...r };
    cyclic.self = cyclic;
    for (const bad of [cyclic, { ...r, payload: { ...r.payload, revision: 1n } }, { ...r, payload: { ...r.payload, audience: 'x'.repeat(9000) } }]) {
      expect((await verifyForAction(bad, INTENT, w.cfg())).refusals).toEqual(['SCHEMA']);
    }
    expect(w.server.requests).toHaveLength(0);
  });

  it('ALG: alg other than Ed25519 is refused (with SCHEMA)', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    for (const alg of ['none', 'EdDSA', 'HS256', 'ES256K']) {
      const res = await verifyForAction({ ...r, payload: { ...r.payload, alg } }, INTENT, w.cfg());
      expect(res.refusals.slice(0, 2)).toEqual(['SCHEMA', 'ALG']);
    }
  });

  it('UNKNOWN_KID / REVOKED_KEY / out-of-window key / BAD_SIGNATURE', async () => {
    const w = await makeWorld();
    expect((await verifyForAction(await w.issue({ key: w.keys.stranger }), INTENT, w.cfg())).refusals).toEqual(['UNKNOWN_KID']);
    expect((await verifyForAction(await w.issue({ key: w.keys.revoked }), INTENT, w.cfg())).refusals).toEqual(['REVOKED_KEY']);
    // Key whose validity window ended (no KEY_NOT_VALID code in the contract => reported as REVOKED_KEY).
    expect((await verifyForAction(await w.issue({ key: w.keys.expired }), INTENT, w.cfg())).refusals).toEqual(['REVOKED_KEY']);
    const r = await w.issue();
    const forged = { ...r, signature: (await w.issue()).signature };
    expect((await verifyForAction(forged, INTENT, w.cfg())).refusals).toEqual(['BAD_SIGNATURE']);
  });

  // Final review TESTS-6: the key must also have been valid when the receipt was issued, not only at check time.
  it('REVOKED_KEY when issuedAt falls outside the key window, although the key is valid at check time', async () => {
    const w = await makeWorld();
    const now = w.clock.now();
    const { key } = await generateSigningKey('live', now - DAY);
    const publish = (notBeforeMs: number, notAfterMs: number) => {
      w.server.liveKeysetBody = { ...w.liveKeyset, keys: [...w.liveKeyset.keys, publicKeyEntry(key, 'active', notBeforeMs, notAfterMs)] };
    };
    // Control: issued 1 s ago inside the window => proceeds.
    publish(now - 5_000, now + DAY);
    expect(await verifyForAction(await w.issue({ key, issuedAtMs: now - 1_000 }), INTENT, w.cfg())).toMatchObject(PROCEED);
    // Issued 1 s ago, but the key's window only opened 500 ms ago (valid now, not at issuedAt).
    publish(now - 500, now + DAY);
    expect((await verifyForAction(await w.issue({ key, issuedAtMs: now - 1_000 }), INTENT, w.cfg())).refusals).toEqual(['REVOKED_KEY']);
    // Issued 2 s in the future (inside the clock-skew allowance), after the key's window closes 1 s from now.
    publish(now - DAY, now + 1_000);
    expect(2_000).toBeLessThanOrEqual(CLOCK_SKEW_MS);
    expect((await verifyForAction(await w.issue({ key, issuedAtMs: now + 2_000, expiresAtMs: now + 60_000 }), INTENT, w.cfg())).refusals).toEqual(['REVOKED_KEY']);
  });

  it('WRONG_ISSUER / WRONG_AUDIENCE / NOT_LIVE / INTENT_MISMATCH / POLICY_MISMATCH', async () => {
    const w = await makeWorld();
    expect((await verifyForAction(await w.issue({ issuer: 'https://evil.example' }), INTENT, w.cfg())).refusals).toEqual(['WRONG_ISSUER']);
    expect((await verifyForAction(await w.issue({ audience: 'another-consumer' }), INTENT, w.cfg())).refusals).toEqual(['WRONG_AUDIENCE']);
    const r = await w.issue();
    expect((await verifyForAction(r, { ...INTENT, usdNotional: '250.01' }, w.cfg())).refusals).toEqual(['INTENT_MISMATCH']);
    expect((await verifyForAction(r, { ...INTENT, mint: 'So11111111111111111111111111111111111111112' }, w.cfg())).refusals).toEqual(['INTENT_MISMATCH']);
    expect((await verifyForAction(r, { ...INTENT, mint: 'not-a-mint' }, w.cfg())).refusals).toEqual(['INTENT_MISMATCH']);
    expect((await verifyForAction(r, null as never, w.cfg())).refusals).toEqual(['INTENT_MISMATCH']);
    expect((await verifyForAction(r, INTENT, w.cfg({ expectedPolicyHash: w.newPolicyHash }))).refusals).toEqual(['POLICY_MISMATCH']);
    const replay = await w.issue({ key: w.keys.replay });
    expect((await verifyForAction(replay, INTENT, w.cfg())).refusals).toEqual(['UNKNOWN_KID', 'WRONG_ISSUER', 'NOT_LIVE', 'STATUS_UNAVAILABLE']);
  });

  it('NOT_YET_VALID boundary: issuedAt = now + 5s passes, now + 5s + 1ms refused', async () => {
    const w = await makeWorld();
    const now = w.clock.now();
    const ok = await w.issue({ issuedAtMs: now + CLOCK_SKEW_MS, expiresAtMs: now + CLOCK_SKEW_MS + 60_000 });
    expect((await verifyForAction(ok, INTENT, w.cfg())).proceed).toBe(true);
    const bad = await w.issue({ issuedAtMs: now + CLOCK_SKEW_MS + 1, expiresAtMs: now + CLOCK_SKEW_MS + 60_000 });
    expect((await verifyForAction(bad, INTENT, w.cfg())).refusals).toEqual(['NOT_YET_VALID']);
  });

  it('EXPIRED boundary: expiresAt === now is expired, now + 1ms is not', async () => {
    const w = await makeWorld();
    const r = await w.issue({ expiresAtMs: w.clock.now() + 1 });
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
    w.clock.advance(1);
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['EXPIRED']);
  });

  it('TTL_TOO_LONG boundary: exactly maxTtlSec passes, +1ms refused', async () => {
    const w = await makeWorld();
    const now = w.clock.now();
    expect((await verifyForAction(await w.issue({ issuedAtMs: now - 1000, expiresAtMs: now - 1000 + 120_000 }), INTENT, w.cfg())).proceed).toBe(true);
    expect((await verifyForAction(await w.issue({ issuedAtMs: now - 1000, expiresAtMs: now - 1000 + 120_001 }), INTENT, w.cfg())).refusals).toEqual(['TTL_TOO_LONG']);
  });

  it('STATUS_NOT_CURRENT for REVOKED / SUPERSEDED / EXPIRED states and decision drift', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    for (const state of ['REVOKED', 'SUPERSEDED', 'EXPIRED'] as const) {
      w.register(r, { state, revokedReason: state === 'REVOKED' ? 'watch stopped' : null });
      expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_NOT_CURRENT']);
    }
    w.register(r, { decision: 'REVIEW' });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_NOT_CURRENT']);
    w.register(r, { expiresAt: toRfc3339(w.clock.now() + 30_000) });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_NOT_CURRENT']);
  });

  it('REVISION_MISMATCH when the subject moved on, POLICY_NO_LONGER_CURRENT when policy rotated', async () => {
    const w = await makeWorld();
    const r = await w.issue({ revision: 7 });
    w.register(r, { currentRevision: 8 });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['REVISION_MISMATCH']);
    w.register(r, { revision: 6, currentRevision: 7 });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['REVISION_MISMATCH']);
    w.register(r, { policyCurrent: false });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['POLICY_NO_LONGER_CURRENT']);
    w.register(r, { policyHash: w.newPolicyHash });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['POLICY_MISMATCH']);
  });

  it('NOT_ALLOW for genuinely signed REVIEW and BLOCK receipts', async () => {
    const w = await makeWorld();
    expect((await verifyForAction(await w.issue({ decision: 'REVIEW' }), INTENT, w.cfg())).refusals).toEqual(['NOT_ALLOW']);
    expect((await verifyForAction(await w.issue({ decision: 'BLOCK' }), INTENT, w.cfg())).refusals).toEqual(['NOT_ALLOW']);
  });

  it('collects ALL refusal codes in the stable REFUSAL_CODES order', async () => {
    const w = await makeWorld();
    const now = w.clock.now();
    const r = await w.issue({ key: w.keys.revoked, issuer: 'https://evil.example', audience: 'x', decision: 'BLOCK', issuedAtMs: now - 200_000, expiresAtMs: now - 1, revision: 2 });
    w.register(r, { state: 'REVOKED', currentRevision: 3, policyCurrent: false });
    const res = await verifyForAction(r, { ...INTENT, usdNotional: '1' }, w.cfg({ expectedPolicyHash: w.newPolicyHash }));
    expect(res.refusals).toEqual(['REVOKED_KEY', 'WRONG_ISSUER', 'WRONG_AUDIENCE', 'INTENT_MISMATCH', 'POLICY_MISMATCH', 'POLICY_NO_LONGER_CURRENT', 'EXPIRED', 'TTL_TOO_LONG', 'STATUS_NOT_CURRENT', 'REVISION_MISMATCH', 'NOT_ALLOW']);
    expect([...res.refusals].sort((a, b) => REFUSAL_CODES.indexOf(a) - REFUSAL_CODES.indexOf(b))).toEqual(res.refusals);
  });
});

describe('status freshness bound (review: a cached CURRENT status must not hide a revocation)', () => {
  it('checkedAt exactly 5 s before the request proceeds; 5.001 s refuses STATUS_UNAVAILABLE', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    w.server.statusCheckedAtOffsetMs = -STATUS_MAX_AGE_MS;
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
    w.server.statusCheckedAtOffsetMs = -STATUS_MAX_AGE_MS - 1;
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_UNAVAILABLE']);
  });
  it('a 29.9 s old status (accepted before the review) is refused', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    w.server.statusCheckedAtOffsetMs = -29_900;
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_UNAVAILABLE']);
  });
  it('checkedAt up to 5 s in the future proceeds; 5.001 s refuses', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    w.server.statusCheckedAtOffsetMs = CLOCK_SKEW_MS;
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
    w.server.statusCheckedAtOffsetMs = CLOCK_SKEW_MS + 1;
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_UNAVAILABLE']);
  });
  it('the bound is the documented one', () => {
    expect(STATUS_MAX_AGE_MS).toBe(5_000);
    expect(CLOCK_SKEW_MS).toBe(5_000);
  });
});

describe('verifyForAction - fail closed networking (STATUS_UNAVAILABLE / KEYSET_UNAVAILABLE)', () => {
  const statusFaults = ['throw', 'timeout', 'hang-ignore-abort', 'http503', 'http500', 'http404', 'redirect', 'invalid-json', 'html', 'oversize', 'bad-utf8', 'stale-status', 'other-receipt', 'replay-env-status'] as const;
  for (const fault of statusFaults) {
    it(`status fault ${fault} => STATUS_UNAVAILABLE`, async () => {
      const w = await makeWorld();
      const r = await w.issue();
      w.server.statusFault = fault;
      w.server.hangMs = 400;
      const res = await verifyForAction(r, INTENT, w.cfg(), { timeoutMs: 100 });
      expect(res).toMatchObject({ proceed: false, refusals: ['STATUS_UNAVAILABLE'] });
    });
  }

  for (const fault of ['throw', 'timeout', 'http503', 'redirect', 'invalid-json', 'html', 'oversize'] as const) {
    it(`keyset fault ${fault} => KEYSET_UNAVAILABLE`, async () => {
      const w = await makeWorld();
      const r = await w.issue();
      w.server.keysetFault = fault;
      const res = await verifyForAction(r, INTENT, w.cfg(), { timeoutMs: 100 });
      expect(res).toMatchObject({ proceed: false, refusals: ['KEYSET_UNAVAILABLE'] });
    });
  }

  it('untrustworthy keysets => KEYSET_UNAVAILABLE (wrong issuer/env, extra fields, duplicates, non-canonical x)', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const ks = w.liveKeyset;
    const k0 = ks.keys[1] as (typeof ks.keys)[number];
    const bodies: unknown[] = [
      { ...ks, issuer: 'https://evil.example' }, { ...ks, environment: 'replay' }, { ...ks, jku: 'https://evil.example' },
      { ...ks, keys: [...ks.keys, k0] }, { ...ks, keys: [{ ...k0, x: `${k0.x.slice(0, 42)}B` }] }, { ...ks, keys: [{ ...k0, crv: 'P-256' }] },
      { ...ks, keys: 'none' }, [], null,
    ];
    for (const b of bodies) {
      w.server.liveKeysetBody = b;
      expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['KEYSET_UNAVAILABLE']);
    }
  });

  it('a replay key smuggled into the live keyset is never trusted', async () => {
    const w = await makeWorld();
    w.server.liveKeysetBody = { ...w.liveKeyset, keys: [...w.liveKeyset.keys, publicKeyEntry(w.keys.replay, 'active', w.clock.now() - DAY, w.clock.now() + DAY)] };
    const replay = await w.issue({ key: w.keys.replay, issuer: ORIGIN });
    w.server.live.set(replay.payload.receiptId, w.statusFor(replay, { environment: 'live' }));
    const res = await verifyForAction(replay, INTENT, w.cfg());
    expect(res.proceed).toBe(false);
    // The misconfigured keyset itself is refused (fails closed, matching the issuer-side validateKeySet).
    expect(res.refusals).toEqual(expect.arrayContaining(['KEYSET_UNAVAILABLE', 'NOT_LIVE']));
    // A genuine live receipt does not proceed against that keyset either, so the misconfiguration is visible.
    const live = await w.issue();
    expect((await verifyForAction(live, INTENT, w.cfg())).refusals).toEqual(['KEYSET_UNAVAILABLE']);
  });

  it('times out even if the injected fetch ignores the abort signal', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    w.server.statusFault = 'hang-ignore-abort';
    w.server.hangMs = 1500;
    const t = performance.now();
    const res = await verifyForAction(r, INTENT, w.cfg(), { timeoutMs: 100 });
    expect(performance.now() - t).toBeLessThan(1000);
    expect(res.refusals).toEqual(['STATUS_UNAVAILABLE']);
  });

  it('never caches: status is fetched on every call and a revocation is seen immediately', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
    w.register(r, { state: 'REVOKED', revokedReason: 'decision changed' });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_NOT_CURRENT']);
    w.register(r);
    w.server.statusFault = 'throw';
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['STATUS_UNAVAILABLE']);
    w.server.statusFault = null;
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
    expect(w.server.statusRequests).toBe(4);
    expect(w.server.requests.filter((q) => q.url.endsWith('sentinel-keys.json'))).toHaveLength(4);
  });

  it('unsafe receipt ids are never placed in a URL', async () => {
    const w = await makeWorld();
    const r = await w.issue({ receiptId: 'rct_../../admin/kill-switch' });
    const res = await verifyForAction(r, INTENT, w.cfg());
    expect(res.refusals).toEqual(['STATUS_UNAVAILABLE']);
    expect(w.server.requests.some((q) => q.url.includes('admin'))).toBe(false);
    const enc = liveEndpoints(ORIGIN).statusUrl('a/b?c#d');
    expect(enc).toBe(`${ORIGIN}/api/v1/receipts/a%2Fb%3Fc%23d/status`);
  });

  it('a throwing statusUrl builder fails closed', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    const res = await verifyForAction(r, INTENT, w.cfg({ statusUrl: () => { throw new Error('boom'); } }));
    expect(res.refusals).toEqual(['STATUS_UNAVAILABLE']);
  });

  it('config errors throw (programmer error), never proceed', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    await expect(verifyForAction(r, INTENT, w.cfg({ maxTtlSec: 0 }))).rejects.toThrow(TypeError);
    await expect(verifyForAction(r, INTENT, w.cfg({ issuer: 'http://sentinel.test' }))).rejects.toThrow(TypeError);
    await expect(verifyForAction(r, INTENT, w.cfg({ expectedPolicyHash: 'ABC' }))).rejects.toThrow(TypeError);
    await expect(verifyForAction(r, INTENT, w.cfg(), { timeoutMs: 0 })).rejects.toThrow(TypeError);
  });
});

describe('TOCTOU window + endpoints', () => {
  it('withinActionWindow only within maxDelay after checkedAt, never for refusals or clock rollback', async () => {
    const w = await makeWorld();
    const res = await verifyForAction(await w.issue(), INTENT, w.cfg());
    const at = w.clock.now();
    expect(withinActionWindow(res, at)).toBe(true);
    expect(withinActionWindow(res, at + 2000)).toBe(true);
    expect(withinActionWindow(res, at + 2001)).toBe(false);
    expect(withinActionWindow(res, at - 1)).toBe(false);
    expect(withinActionWindow({ ...res, proceed: false, refusals: ['EXPIRED'] }, at)).toBe(false);
  });

  it('liveEndpoints requires an https bare origin', () => {
    expect(liveEndpoints('https://sentinel.test/').keysetUrl).toBe('https://sentinel.test/.well-known/sentinel-keys.json');
    for (const bad of ['http://sentinel.test', 'https://u:p@sentinel.test', 'https://sentinel.test/api', 'https://sentinel.test/?x=1', 'ftp://x', 'nope']) {
      expect(() => liveEndpoints(bad), bad).toThrow();
    }
    expect(() => liveEndpoints('http://127.0.0.1:8787')).toThrow();
    expect(liveEndpoints('http://127.0.0.1:8787', { allowInsecureLoopback: true }).issuer).toBe('http://127.0.0.1:8787');
    expect(() => liveEndpoints('http://10.0.0.1', { allowInsecureLoopback: true })).toThrow();
  });

  it('a revoked key appearing mid-flight (rotation emergency) is honoured on the next check', async () => {
    const w = await makeWorld();
    const r = await w.issue();
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
    w.server.liveKeysetBody = { ...w.liveKeyset, keys: w.liveKeyset.keys.map((k) => (k.kid === w.keys.active.kid ? { ...k, status: 'revoked' } : k)) };
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['REVOKED_KEY']);
  });

  it('a newly generated key is unknown until published', async () => {
    const w = await makeWorld();
    const { key } = await generateSigningKey('live', w.clock.now());
    const r = await w.issue({ key });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['UNKNOWN_KID']);
    w.server.liveKeysetBody = { ...w.liveKeyset, keys: [...w.liveKeyset.keys, publicKeyEntry(key, 'active', w.clock.now() - 1000, w.clock.now() + DAY)] };
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
  });

  it('operator-provisioned live keys with a derived frozen-format kid are trusted; a malformed kid fails the keyset closed', async () => {
    const w = await makeWorld();
    const g = await generateSigningKey('live', w.clock.now() - DAY);
    const op = await importSigningKey(g.privateJwk, await kidForPublicKey('live', g.key.publicX, w.clock.now()), 'live', g.key.createdAt);
    const r = await w.issue({ key: op });
    expect((await verifyForAction(r, INTENT, w.cfg())).refusals).toEqual(['UNKNOWN_KID']);
    const entry = publicKeyEntry(op, 'active', w.clock.now() - DAY, w.clock.now() + DAY);
    w.server.liveKeysetBody = { ...w.liveKeyset, keys: [...w.liveKeyset.keys, entry] };
    expect((await verifyForAction(r, INTENT, w.cfg())).proceed).toBe(true);
    // A live keyset carrying any non-frozen or non-live kid is a misconfiguration: the whole keyset is refused.
    for (const kid of ['live-secret 2026', 'live-secret-20261202', 'replay-20261202-AAAAAAAA']) {
      w.server.liveKeysetBody = { ...w.liveKeyset, keys: [...w.liveKeyset.keys, entry, { ...entry, kid }] };
      expect((await verifyForAction(r, INTENT, w.cfg())).refusals, kid).toEqual(['KEYSET_UNAVAILABLE']);
    }
  });

  it('AUDIENCE constant used by the harness matches the CLI default', async () => {
    const { DEFAULT_AUDIENCE } = await import('../src/run');
    expect(DEFAULT_AUDIENCE).toBe(AUDIENCE);
  });
});

describe('package hygiene: the consumer has no trading, transaction, wallet or signing-key code', () => {
  const FORBIDDEN: RegExp[] = [
    /swap/i, /sendTransaction/i, /sendRawTransaction/i, /signTransaction/i, /signAllTransactions/i, /wallet/i,
    /private[\s_-]?key/i, /secret[\s_-]?key/i, /mnemonic/i, /seed[\s_-]?phrase/i, /keypair/i, /pkcs8/i,
    /subtle\.sign\b/, /generateKey/, /exportKey/, /@solana\//, /@sentinel\/receipts/, /\btransfer\b/i, /Date\.now\s*\(/,
  ];
  const dir = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(dir).filter((n) => n.endsWith('.ts'));

  it('scans every client source file', () => {
    expect(files.sort()).toEqual(['cli.ts', 'devnet-tx-verify.ts', 'http.ts', 'index.ts', 'parse.ts', 'run.ts', 'verify.ts']);
  });
  for (const f of files) {
    it(`${f} contains no forbidden identifiers`, () => {
      const src = readFileSync(`${dir}${f}`, 'utf8');
      // cli.ts is the process edge and is allowed exactly one real clock read.
      const scrubbed = f === 'cli.ts' ? src.replace("clock: { now: () => Date.now() }", '') : src;
      const hits = FORBIDDEN.filter((re) => re.test(scrubbed)).map(String);
      expect(hits).toEqual([]);
    });
  }

  it('detector self-test: the patterns do catch forbidden code', () => {
    const sample = 'await connection.sendTransaction(tx, [keypair]); const wallet = useWallet(); jupiter.swap();';
    expect(FORBIDDEN.filter((re) => re.test(sample)).length).toBeGreaterThanOrEqual(4);
  });
});

