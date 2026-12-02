/**
 * Environment: unit (Node WebCrypto Ed25519). The in-browser verifier against synthetic, freshly
 * signed fixture receipts with a scripted same-origin fetch. Every refusal path fails closed.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { fixedClock, type KeySet, type ReceiptStatus, type SignedReceipt } from '@sentinel/contracts';
import { canonDecimal, verifyReceiptInBrowser, type BrowserVerifierConfig } from '../src/verify';
import { POLICY, intentFor, keyset, makeWorld, receiptFor, statusFor, type World } from '../../../tests/ui/fixtures/factory';

let w: World;
beforeAll(async () => {
  w = await makeWorld(Date.parse('2026-12-02T12:00:00.000Z'));
});

interface Served { keyset?: KeySet | null; status?: ReceiptStatus | null }
function cfg(env: 'live' | 'replay', served: Served, over: Partial<BrowserVerifierConfig> = {}): BrowserVerifierConfig {
  const fetch = async (url: string): Promise<Response> => {
    const body = url.includes('sentinel-keys.json') ? served.keyset : served.status;
    return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('{"error":{}}', { status: 503 });
  };
  return {
    consumer: `${env} consumer`, environment: env,
    keysetUrl: env === 'replay' ? '/replay/.well-known/sentinel-keys.json' : '/.well-known/sentinel-keys.json',
    statusUrl: (id) => `/api/v1/receipts/${id}/status`,
    expectedIssuer: null, expectedAudience: null, expectedPolicyHash: w.policyHash, expectedIntent: intentFor(w.mints[0]!),
    maxTtlSec: POLICY.receiptTtlSec, maxClockSkewSec: POLICY.maxClockSkewSec, requireAllow: true, fetch, clock: fixedClock(w.now), ...over,
  };
}

async function allow(env: 'live' | 'replay' = 'live', revision = 1): Promise<SignedReceipt> {
  return receiptFor(w, { decision: 'ALLOW', env, revision, intent: intentFor(w.mints[0]!) });
}

describe('verifyReceiptInBrowser', () => {
  it('accepts a valid, current, live ALLOW receipt and reports every check as PASS/INFO', async () => {
    const r = await allow();
    const rep = await verifyReceiptInBrowser(r, cfg('live', { keyset: keyset(w.live, w.now), status: statusFor(r, w.now) }));
    expect(rep.refusals).toEqual([]);
    expect(rep.proceed).toBe(true);
    expect(rep.signatureValid).toBe(true);
    expect(rep.checks.filter((c) => c.outcome === 'FAIL')).toEqual([]);
    expect(rep.checks.map((c) => c.id)).toEqual(expect.arrayContaining(['schema', 'sig', 'intent', 'policy', 'exp', 'ttl', 'status', 'rev', 'decision']));
  });

  it('detects tampering with any signed field (BAD_SIGNATURE)', async () => {
    const r = await allow();
    for (const mutate of [(x: SignedReceipt) => (x.payload.revision = 2), (x: SignedReceipt) => (x.payload.audience = 'other'), (x: SignedReceipt) => (x.payload.expiresAt = '2026-12-02T12:59:00.000Z')]) {
      const t = structuredClone(r);
      mutate(t);
      const rep = await verifyReceiptInBrowser(t, cfg('live', { keyset: keyset(w.live, w.now), status: statusFor(t, w.now) }));
      expect(rep.refusals).toContain('BAD_SIGNATURE');
      expect(rep.proceed).toBe(false);
    }
  });

  it('a live consumer refuses a replay receipt with NOT_LIVE (and cannot find its key or issuer)', async () => {
    const r = await allow('replay');
    const rep = await verifyReceiptInBrowser(r, cfg('live', { keyset: keyset(w.live, w.now), status: null }));
    expect(rep.refusals).toEqual(expect.arrayContaining(['NOT_LIVE', 'WRONG_ISSUER', 'UNKNOWN_KID', 'STATUS_UNAVAILABLE']));
    expect(rep.proceed).toBe(false);
  });

  // Release review HOSTED-13: the cross-environment status lookup (a guaranteed 404, logged by browsers) is never sent.
  it('never requests the status of another environment\'s receipt, and still refuses it with STATUS_UNAVAILABLE', async () => {
    for (const [env, receiptEnv] of [['live', 'replay'], ['replay', 'live']] as const) {
      const r = await allow(receiptEnv);
      const urls: string[] = [];
      const base = cfg(env, { keyset: keyset(env === 'live' ? w.live : w.replay, w.now), status: statusFor(r, w.now) });
      const rep = await verifyReceiptInBrowser(r, { ...base, fetch: async (u, i) => { urls.push(String(u)); return base.fetch(u, i); } });
      expect(urls).toEqual([base.keysetUrl]);
      expect(rep.refusals).toContain('STATUS_UNAVAILABLE');
      expect(rep.checks.find((c) => c.id === 'status')?.detail).toMatch(/^Not requested/);
      expect(rep.proceed).toBe(false);
    }
    // a same-environment receipt still has its status looked up
    const r = await allow('live');
    const urls: string[] = [];
    const base = cfg('live', { keyset: keyset(w.live, w.now), status: statusFor(r, w.now) });
    expect((await verifyReceiptInBrowser(r, { ...base, fetch: async (u, i) => { urls.push(String(u)); return base.fetch(u, i); } })).proceed).toBe(true);
    expect(urls).toContain(`/api/v1/receipts/${r.payload.receiptId}/status`);
  });

  it('a replay consumer accepts the current replay receipt but refuses a superseded one', async () => {
    const r1 = await allow('replay', 1);
    const ok = await verifyReceiptInBrowser(r1, cfg('replay', { keyset: keyset(w.replay, w.now), status: statusFor(r1, w.now) }));
    expect(ok.proceed).toBe(true);
    const old = await verifyReceiptInBrowser(r1, cfg('replay', { keyset: keyset(w.replay, w.now), status: statusFor(r1, w.now, { state: 'SUPERSEDED', currentRevision: 2, revokedReason: 'LOWER_RESERVE' }) }));
    expect(old.refusals).toEqual(expect.arrayContaining(['STATUS_NOT_CURRENT', 'REVISION_MISMATCH']));
    expect(old.proceed).toBe(false);
  });

  it('fails closed on network errors (keyset or status unavailable)', async () => {
    const r = await allow();
    const a = await verifyReceiptInBrowser(r, cfg('live', { keyset: null, status: statusFor(r, w.now) }));
    expect(a.refusals).toEqual(expect.arrayContaining(['KEYSET_UNAVAILABLE', 'WRONG_ISSUER', 'UNKNOWN_KID']));
    const b = await verifyReceiptInBrowser(r, cfg('live', { keyset: keyset(w.live, w.now), status: null }));
    expect(b.refusals).toEqual(['STATUS_UNAVAILABLE']);
    const c = await verifyReceiptInBrowser(r, cfg('live', { keyset: keyset(w.live, w.now) }, { fetch: async () => { throw new TypeError('offline'); } }));
    expect(c.proceed).toBe(false);
  });

  it('enforces time: expiry, not-yet-valid with skew, maximum TTL', async () => {
    const r = await allow();
    const ks = keyset(w.live, w.now);
    const exp = await verifyReceiptInBrowser(r, cfg('live', { keyset: ks, status: statusFor(r, w.now) }, { clock: fixedClock(Date.parse(r.payload.expiresAt)) }));
    expect(exp.refusals).toContain('EXPIRED');
    const future = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!), issuedAt: w.now + 6000 });
    const nyv = await verifyReceiptInBrowser(future, cfg('live', { keyset: ks, status: statusFor(future, w.now) }));
    expect(nyv.refusals).toContain('NOT_YET_VALID');
    const long = await receiptFor(w, { decision: 'ALLOW', env: 'live', intent: intentFor(w.mints[0]!), ttlSec: 121 });
    const ttl = await verifyReceiptInBrowser(long, cfg('live', { keyset: ks, status: statusFor(long, w.now) }));
    expect(ttl.refusals).toContain('TTL_TOO_LONG');
  });

  it('binds the intent (canonical decimal) and the policy', async () => {
    const r = await allow();
    const ks = keyset(w.live, w.now);
    const st = statusFor(r, w.now);
    expect((await verifyReceiptInBrowser(r, cfg('live', { keyset: ks, status: st }, { expectedIntent: intentFor(w.mints[0]!, '250.000') }))).proceed).toBe(true);
    expect((await verifyReceiptInBrowser(r, cfg('live', { keyset: ks, status: st }, { expectedIntent: intentFor(w.mints[0]!, '250.01') }))).refusals).toContain('INTENT_MISMATCH');
    expect((await verifyReceiptInBrowser(r, cfg('live', { keyset: ks, status: st }, { expectedIntent: intentFor(w.mints[1]!) }))).refusals).toContain('INTENT_MISMATCH');
    expect((await verifyReceiptInBrowser(r, cfg('live', { keyset: ks, status: st }, { expectedPolicyHash: 'f'.repeat(64) }))).refusals).toContain('POLICY_MISMATCH');
    expect((await verifyReceiptInBrowser(r, cfg('live', { keyset: ks, status: { ...st, policyCurrent: false } }))).refusals).toContain('POLICY_NO_LONGER_CURRENT');
  });

  it('refuses REVIEW/BLOCK decisions (NOT_ALLOW), revoked keys and schema violations', async () => {
    const rv = await receiptFor(w, { decision: 'REVIEW', env: 'live', intent: intentFor(w.mints[0]!) });
    const ks = keyset(w.live, w.now);
    expect((await verifyReceiptInBrowser(rv, cfg('live', { keyset: ks, status: statusFor(rv, w.now) }))).refusals).toEqual(['NOT_ALLOW']);
    const r = await allow();
    expect((await verifyReceiptInBrowser(r, cfg('live', { keyset: keyset(w.live, w.now, { status: 'revoked' }), status: statusFor(r, w.now) }))).refusals).toContain('REVOKED_KEY');
    const extra = structuredClone(r) as unknown as { payload: Record<string, unknown> };
    extra.payload.note = 'unsigned extra field';
    expect((await verifyReceiptInBrowser(extra, cfg('live', { keyset: ks, status: statusFor(r, w.now) }))).refusals).toEqual(['SCHEMA']);
    expect((await verifyReceiptInBrowser({ payload: {}, signature: 'x' }, cfg('live', {}))).refusals).toEqual(['SCHEMA']);
    expect((await verifyReceiptInBrowser(null, cfg('live', {}))).proceed).toBe(false);
  });

  it('canonDecimal matches the contract normalisation', () => {
    expect(canonDecimal('0250.500')).toBe('250.5');
    expect(canonDecimal('250.0')).toBe('250');
    expect(canonDecimal('0.000001')).toBe('0.000001');
  });
});
