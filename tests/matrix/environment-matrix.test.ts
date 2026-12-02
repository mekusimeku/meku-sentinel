/**
 * Verification matrix, family `environment` (50 cases). Environment: fixture — in-process fake SENTINEL public
 * endpoints (live + replay keysets and status routes), genuinely signed Ed25519 receipts, fixed injected clock,
 * synthetic data, no network. Invariant: "live verifier refuses".
 *
 * Every case first proves a POSITIVE CONTROL (a correctly issued live ALLOW receipt with the same revision proceeds),
 * then applies the environmental fault and requires proceed === false with the variant's refusal code present.
 * status_unavailable cases drive `parameters.attempts` consecutive status failures (throw / timeout after the client
 * deadline + parameters.delayMs / 503 / abort-ignoring hang / invalid JSON / redirect / stale cached status),
 * each of which must hit the network (no caching) and refuse, then recover once the endpoint is healthy.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { verifyReceiptSignature, importSigningKey, generateSigningKey } from '@sentinel/receipts';
import { verifyForAction, type RefusalCode } from '@sentinel/client';
import { AUDIENCE, BASE_MS, INTENT, ORIGIN, makeWorld, type Fault, type World } from '../../packages/client/test/harness';
import { loadFamily, writeReport, type CaseReport, type MatrixCase } from '../../packages/client/test/matrix-support';

const cases = loadFamily('environment');
const reports: CaseReport[] = [];
const EXPECTED: Record<string, RefusalCode> = {
  replay_receipt: 'NOT_LIVE',
  wrong_issuer: 'WRONG_ISSUER',
  wrong_audience: 'WRONG_AUDIENCE',
  unknown_key: 'UNKNOWN_KID',
  revoked_key: 'REVOKED_KEY',
  status_unavailable: 'STATUS_UNAVAILABLE',
  policy_changed: 'POLICY_NO_LONGER_CURRENT',
};
/** Client deadline used for status_unavailable cases; the 'slow-timeout' fault responds at TIMEOUT_MS + delayMs. */
const TIMEOUT_MS = 100;
type StatusMode = 'throw' | 'slow-timeout' | 'http503' | 'hang-ignore-abort' | 'invalid-json' | 'redirect' | 'stale-status';
const STATUS_MODES: readonly StatusMode[] = ['throw', 'slow-timeout', 'http503', 'hang-ignore-abort', 'invalid-json', 'redirect', 'stale-status'];
const modeCoverage = new Map<StatusMode, number>();

describe('verification matrix: environment', () => {
  it('has exactly 50 cases over the 7 environment variants', () => {
    expect(cases).toHaveLength(50);
    expect(new Set(cases.map((c) => c.variant))).toEqual(new Set(Object.keys(EXPECTED)));
  });

  const ordinal = new Map<string, number>();
  for (const c of cases) {
    const k = ordinal.get(c.variant) ?? 0;
    ordinal.set(c.variant, k + 1);
    it(`${c.id} ${c.variant} (rev ${c.parameters.revision}, delay ${c.parameters.delayMs}ms, x${c.parameters.attempts})`, async () => {
      await runCase(c, k);
    });
  }

  it('status_unavailable cases cover throw, timeout and 503 (and the extra fault modes)', () => {
    // Computed from the case list itself (same mode schedule as runCase), so it holds under shuffle, -t filters or sharding.
    const planned = new Map<StatusMode, number>();
    cases.filter((c) => c.variant === 'status_unavailable').forEach((c, k) => {
      for (let i = 0; i < c.parameters.attempts; i++) {
        const m = STATUS_MODES[(k + i) % STATUS_MODES.length] as StatusMode;
        planned.set(m, (planned.get(m) ?? 0) + 1);
      }
    });
    for (const m of STATUS_MODES) expect(planned.get(m) ?? 0, m).toBeGreaterThan(0);
  });

  afterAll(() => {
    writeReport('environment', 'fixture: in-process fake SENTINEL public endpoints (live + replay); real Ed25519 (WebCrypto); fixed clock; synthetic data; no network', reports, {
      invariant: 'live verifier refuses',
      expectedCodeByVariant: EXPECTED,
      statusFaultModeCoverage: Object.fromEntries(modeCoverage),
      positiveControls: reports.filter((r) => r.control === true).length,
    });
  });
});

async function proceeds(w: World, receipt: unknown, over: Parameters<World['cfg']>[0] = {}, timeoutMs?: number) {
  return verifyForAction(receipt, INTENT, w.cfg(over), timeoutMs === undefined ? {} : { timeoutMs });
}

async function runCase(c: MatrixCase, k: number): Promise<void> {
  const report: CaseReport = { id: c.id, seed: c.seed, variant: c.variant, parameters: c.parameters, expectedInvariant: c.expectedInvariant, pass: false, expectedRefusal: EXPECTED[c.variant] };
  const rev = c.parameters.revision;
  try {
    const w = await makeWorld(BASE_MS + (c.seed % 1000) * 1000);
    // Positive control: a correct live receipt in the same world proceeds.
    const good = await w.issue({ revision: rev });
    const control = await proceeds(w, good);
    report.control = control.proceed;
    expect(control.proceed, 'positive control must proceed').toBe(true);
    const expected = EXPECTED[c.variant] as RefusalCode;
    const sub: Record<string, unknown> = {};
    let main: { proceed: boolean; refusals: RefusalCode[] };

    switch (c.variant) {
      case 'replay_receipt': {
        const r = await w.issue({ key: w.keys.replay, revision: rev }); // environment replay, issuer <origin>/replay, kid replay-*
        expect(r.payload.environment).toBe('replay');
        expect(r.payload.kid.startsWith('replay-')).toBe(true);
        // It IS a genuine receipt in its own environment...
        expect((await verifyReceiptSignature(r, w.replayKeyset, w.clock.now())).ok).toBe(true);
        // ...but a live verifier refuses it.
        main = await proceeds(w, r);
        expect(main.refusals).toEqual(expect.arrayContaining(['UNKNOWN_KID', 'WRONG_ISSUER', 'NOT_LIVE']));
        // Misconfigured deployment: replay key leaked into the live keyset AND live status route answers CURRENT.
        w.server.liveKeysetBody = { ...w.liveKeyset, keys: [...w.liveKeyset.keys, ...w.replayKeyset.keys] };
        w.server.live.set(r.payload.receiptId, w.statusFor(r, { environment: 'live' }));
        const leaked = await proceeds(w, r);
        sub.misconfiguredDeployment = leaked;
        expect(leaked.proceed).toBe(false);
        expect(leaked.refusals).toContain('NOT_LIVE');
        expect(leaked.refusals).toContain('KEYSET_UNAVAILABLE');
        // Replay receipt relabelled with the live issuer by the holder: still refused.
        const relabelled = { ...r, payload: { ...r.payload, issuer: ORIGIN } };
        const rl = await proceeds(w, relabelled);
        sub.relabelledIssuer = rl;
        expect(rl.proceed).toBe(false);
        break;
      }
      case 'wrong_issuer': {
        const issuers = ['https://evil.example', `${ORIGIN}/replay`, `${ORIGIN}/`, 'https://sentinel.test.evil.example', 'https://SENTINEL.test', 'https://sentinel.test:8443'];
        const issuer = issuers[k % issuers.length] as string;
        sub.issuer = issuer;
        const r = await w.issue({ revision: rev, issuer });
        main = await proceeds(w, r);
        expect(main.refusals).toEqual(['WRONG_ISSUER']);
        // A consumer configured for another deployment refuses a genuine receipt from this one (keyset issuer bound too).
        const other = await proceeds(w, good, { issuer: 'https://other-sentinel.example' });
        sub.consumerConfiguredForOtherIssuer = other;
        expect(other.refusals).toEqual(expect.arrayContaining(['WRONG_ISSUER', 'KEYSET_UNAVAILABLE']));
        break;
      }
      case 'wrong_audience': {
        const auds = ['another-consumer', `${AUDIENCE} `, AUDIENCE.toUpperCase(), `${AUDIENCE}\u0000`, 'sentinel-consumer-v2', '*', 'sentinel'];
        const audience = auds[k % auds.length] as string;
        sub.audience = JSON.stringify(audience);
        const r = await w.issue({ revision: rev, audience });
        main = await proceeds(w, r);
        expect(main.refusals).toEqual(['WRONG_AUDIENCE']);
        const other = await proceeds(w, good, { audience: 'a-different-consumer' });
        sub.consumerWithDifferentAudience = other;
        expect(other.refusals).toEqual(['WRONG_AUDIENCE']);
        break;
      }
      case 'unknown_key': {
        const r = await w.issue({ revision: rev, key: w.keys.stranger });
        main = await proceeds(w, r);
        expect(main.refusals).toEqual(['UNKNOWN_KID']);
        // Kid collision: attacker key imported under the published active kid => signature fails.
        const attacker = await generateSigningKey('live', w.clock.now());
        const impostor = await importSigningKey(attacker.privateJwk, w.keys.active.kid, 'live', attacker.key.createdAt);
        const forged = await w.issue({ revision: rev, key: impostor });
        const collision = await proceeds(w, forged);
        sub.kidCollision = collision;
        expect(collision.refusals).toEqual(['BAD_SIGNATURE']);
        // Keyset endpoint down => cannot know the key => fail closed.
        w.server.keysetFault = k % 2 === 0 ? 'throw' : 'http503';
        const down = await proceeds(w, good);
        sub.keysetDown = down;
        expect(down.refusals).toEqual(['KEYSET_UNAVAILABLE']);
        break;
      }
      case 'revoked_key': {
        const r = await w.issue({ revision: rev, key: w.keys.revoked });
        main = await proceeds(w, r);
        expect(main.refusals).toEqual(['REVOKED_KEY']);
        // Emergency revocation of the active key after issuance is honoured on the next check (no keyset cache).
        w.server.liveKeysetBody = { ...w.liveKeyset, keys: w.liveKeyset.keys.map((e) => (e.kid === w.keys.active.kid ? { ...e, status: 'revoked' as const } : e)) };
        const late = await proceeds(w, good);
        sub.revokedAfterIssuance = late;
        expect(late.refusals).toEqual(['REVOKED_KEY']);
        // Rotation overlap: the retiring key still verifies; a key past notAfter does not.
        w.server.liveKeysetBody = w.liveKeyset;
        const retiring = await proceeds(w, await w.issue({ revision: rev, key: w.keys.retiring }));
        sub.retiringKeyProceeds = retiring.proceed;
        expect(retiring.proceed).toBe(true);
        const stale = await proceeds(w, await w.issue({ revision: rev, key: w.keys.expired }));
        sub.keyPastNotAfter = stale;
        expect(stale.refusals).toEqual(['REVOKED_KEY']);
        break;
      }
      case 'status_unavailable': {
        const attempts: Array<{ mode: StatusMode; proceed: boolean; refusals: RefusalCode[]; statusRequests: number }> = [];
        for (let i = 0; i < c.parameters.attempts; i++) {
          const mode = STATUS_MODES[(k + i) % STATUS_MODES.length] as StatusMode;
          modeCoverage.set(mode, (modeCoverage.get(mode) ?? 0) + 1);
          const fault: Fault = mode === 'slow-timeout' ? 'slow' : mode;
          if (mode === 'slow-timeout') w.server.slowMs = TIMEOUT_MS + c.parameters.delayMs;
          if (mode === 'hang-ignore-abort') w.server.hangMs = TIMEOUT_MS + c.parameters.delayMs;
          w.server.statusFault = fault;
          const before = w.server.statusRequests;
          const res = await proceeds(w, good, {}, TIMEOUT_MS);
          const hits = w.server.statusRequests - before;
          attempts.push({ mode, proceed: res.proceed, refusals: res.refusals, statusRequests: hits });
          expect(hits, `${mode}: status must be fetched (never cached)`).toBe(1);
          expect(res.refusals, mode).toEqual(['STATUS_UNAVAILABLE']);
        }
        sub.attempts = attempts;
        main = { proceed: attempts.every((a) => a.proceed), refusals: [...new Set(attempts.flatMap((a) => a.refusals))] };
        // Slow but within the deadline is fine; once healthy again the receipt proceeds (failures are not sticky).
        w.server.statusFault = 'slow';
        w.server.slowMs = c.parameters.delayMs;
        const slowOk = await proceeds(w, good, {}, c.parameters.delayMs + 400);
        sub.slowWithinDeadline = slowOk.proceed;
        expect(slowOk.proceed).toBe(true);
        w.server.statusFault = null;
        const recovered = await proceeds(w, good);
        sub.recovered = recovered.proceed;
        expect(recovered.proceed).toBe(true);
        break;
      }
      case 'policy_changed': {
        w.register(good, { policyCurrent: false });
        main = await proceeds(w, good);
        expect(main.refusals).toEqual(['POLICY_NO_LONGER_CURRENT']);
        // Consumer that already pinned the new policy also refuses the old receipt.
        const pinned = await proceeds(w, good, { expectedPolicyHash: w.newPolicyHash });
        sub.pinnedToNewPolicy = pinned;
        expect(pinned.refusals).toEqual(['POLICY_MISMATCH', 'POLICY_NO_LONGER_CURRENT']);
        // Re-issued under the new policy as the next revision: old one superseded, new one proceeds for the pinned consumer.
        const next = await w.issue({ revision: rev + 1, policyHash: w.newPolicyHash });
        w.register(good, { state: 'SUPERSEDED', currentRevision: rev + 1, policyCurrent: false });
        const old = await proceeds(w, good, { expectedPolicyHash: w.newPolicyHash });
        sub.oldAfterReissue = old;
        expect(old.proceed).toBe(false);
        const fresh = await proceeds(w, next, { expectedPolicyHash: w.newPolicyHash });
        sub.reissuedUnderNewPolicy = fresh.proceed;
        expect(fresh.proceed).toBe(true);
        break;
      }
      default:
        throw new Error(`unknown environment variant ${c.variant}`);
    }

    report.result = main;
    report.subchecks = sub;
    expect(main.proceed).toBe(false);
    expect(main.refusals).toContain(expected);
    report.pass = true;
  } finally {
    reports.push(report);
  }
}

