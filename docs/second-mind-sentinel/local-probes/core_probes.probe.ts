/**
 * LOCAL-ONLY probes (worker SENTINEL2) of the REAL apps/worker/src/core.ts `SentinelCore` class, loaded under node with a
 * stand-in for `cloudflare:workers` and node:sqlite in place of Durable Object SQLite (./harness/fake-do.mjs).
 * Tier LOCAL. This is NOT workerd: no input/output gates, node's event loop, node's WebCrypto.
 * Run from the repository root: node --experimental-transform-types --no-warnings \
 *        --import ./docs/second-mind-sentinel/local-probes/harness/register.mjs --test <this file>
 * PROBE_EXPECT=baseline prints what the unfixed tree does instead of asserting the fixed behaviour for S2-01 / S2-02.
 */
import { describe, expect, it } from 'vitest';
import { FakeDoStorage, ctxFor } from './harness/fake-do.mjs';
import { allowDecision, buildPayoutRequest } from '../../../tests/unit/fable_second_mind_support.ts';

const ROOT = process.env.SENTINEL_ROOT || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const BASELINE = process.env.PROBE_EXPECT === 'baseline';
const { SentinelCore } = await import(`${ROOT}/apps/worker/src/core.ts`);
const REV = 'sentinel-devnet-tx-v1';
const note = (o: unknown) => console.log(JSON.stringify(o));

async function boot(storage = new FakeDoStorage(), env: Record<string, string> = { SENTINEL_DEVNET_STOP_EPOCH: '1' }) {
  const ctx = ctxFor(storage);
  const core = new SentinelCore(ctx, env);
  await Promise.all(ctx.pending);
  return { core, storage, env };
}
async function guest(core: any, ip = '203.0.113.7') {
  const s = await core.sessionCreate('live', ip);
  if (!s.ok) throw new Error(`session: ${JSON.stringify(s)}`);
  const a = await core.authenticate('live', s.value.sessionToken);
  return a.value;
}
function freshAllow(stopEpoch: number) {
  const now = Date.now();
  const { request } = buildPayoutRequest({ stopEpoch, expiresAtMs: now + 120_000 });
  return allowDecision(request, { nowMs: now, policyRevision: REV });
}
const opts = (envStopEpoch: number) => ({ envStopEpoch, envPolicyRevision: REV });

describe('S2-01 sign-time race on the real SentinelCore (first signature: the key is generated, which awaits)', () => {
  it('DO-PROBE-01 kill switch engaged while the signing key is generated', async () => {
    const { core } = await boot();
    const p = await guest(core);
    const pending = core.signDevnetTxDecision('live', p, freshAllow(1), { envStopEpoch: 1 });
    const ks = await core.adminKillSwitch('live', true);
    expect(ks.ok).toBe(true);
    const res = await pending;
    note({ probe: 'DO-PROBE-01', ok: res.ok, decision: res.value?.receipt.decision, reasons: res.value?.receipt.reasonCodes, stopEpoch: res.value?.receipt.stopEpoch });
    if (!BASELINE) {
      expect(res.value.receipt.decision).toBe('DENY');
      expect(res.value.receipt.reasonCodes).toContain('KILL_SWITCH_ACTIVE');
    }
  });

  it('DO-PROBE-02 STOP epoch advanced while the signing key is generated', async () => {
    const { core } = await boot();
    const p = await guest(core);
    const pending = core.signDevnetTxDecision('live', p, freshAllow(1), { envStopEpoch: 1 });
    const sync = await core.syncDevnetStopEpoch('live', { requestedStopEpoch: 2, ...opts(1) });
    expect(sync.value.advanced).toBe(true);
    const res = await pending;
    note({ probe: 'DO-PROBE-02', decision: res.value?.receipt.decision, reasons: res.value?.receipt.reasonCodes, stopEpoch: res.value?.receipt.stopEpoch });
    if (!BASELINE) {
      expect(res.value.receipt.decision).toBe('DENY');
      expect(res.value.receipt.reasonCodes).toEqual(['STALE_STOP_EPOCH']);
      expect(res.value.receipt.stopEpoch).toBe(2);
    }
  });

  it('DO-PROBE-03 session revoked while the signing key is generated', async () => {
    const { core } = await boot();
    const p = await guest(core);
    const pending = core.signDevnetTxDecision('live', p, freshAllow(1), { envStopEpoch: 1 });
    const rev = await core.adminRevokeSession('live', p.sessionId);
    expect(rev.ok).toBe(true);
    const res = await pending;
    note({ probe: 'DO-PROBE-03', ok: res.ok, code: res.error?.code, decision: res.value?.receipt.decision });
    if (!BASELINE) {
      expect(res.ok).toBe(false);
      expect(res.error.code).toBe('UNAUTHORIZED');
    }
  });

  it('DO-PROBE-04 no race: ALLOW when nothing changes; DENY when the switch is already on; revoked credential refused', async () => {
    const { core } = await boot();
    const p = await guest(core);
    const ok = await core.signDevnetTxDecision('live', p, freshAllow(1), { envStopEpoch: 1 });
    expect(ok.value.receipt.decision).toBe('ALLOW');
    expect(ok.value.receipt.stopEpoch).toBe(1);
    await core.adminKillSwitch('live', true);
    const denied = await core.signDevnetTxDecision('live', p, freshAllow(1), { envStopEpoch: 1 });
    expect(denied.value.receipt.decision).toBe('DENY');
    expect(denied.value.receipt.reasonCodes).toEqual(['KILL_SWITCH_ACTIVE', 'STALE_STOP_EPOCH']); // the switch also moved the epoch 1 -> 2
    await core.adminKillSwitch('live', false);
    await core.adminRevokeSession('live', p.sessionId);
    const refused = await core.signDevnetTxDecision('live', p, freshAllow(2), { envStopEpoch: 1 });
    expect(refused.error.code).toBe('UNAUTHORIZED');
    const guardRefused = await core.devnetTxGuardState('live', p, opts(1));
    expect(guardRefused.error.code).toBe('UNAUTHORIZED');
  });
});

describe('STOP epoch sync and kill switch on the real SentinelCore', () => {
  it('DO-PROBE-05 monotonic, bounded step, replay-safe, never touches the kill switch', async () => {
    const { core } = await boot();
    const p = await guest(core);
    const g = async () => (await core.devnetTxGuardReadOnly('live', p, opts(1))).value;
    expect((await g()).activeStopEpoch).toBe(1);

    const up7 = (await core.syncDevnetStopEpoch('live', { requestedStopEpoch: 7, ...opts(1) })).value;
    expect([up7.ok, up7.advanced, up7.previousStopEpoch, up7.activeStopEpoch]).toEqual([true, true, 1, 7]);
    // equal: accepted, nothing moves
    const eq7 = (await core.syncDevnetStopEpoch('live', { requestedStopEpoch: 7, ...opts(1) })).value;
    expect([eq7.ok, eq7.stale, eq7.advanced, eq7.activeStopEpoch]).toEqual([true, false, false, 7]);
    // lower (a replayed old sync request): stale, nothing moves
    for (const old of [6, 2, 1]) {
      const r = (await core.syncDevnetStopEpoch('live', { requestedStopEpoch: old, ...opts(1) })).value;
      expect([r.ok, r.stale, r.advanced, r.activeStopEpoch]).toEqual([false, true, false, 7]);
    }
    expect((await g()).activeStopEpoch).toBe(7);
    // bounded step: +1000 allowed, +1001 refused
    const tooFar = await core.syncDevnetStopEpoch('live', { requestedStopEpoch: 7 + 1001, ...opts(1) });
    expect(tooFar.ok).toBe(false);
    expect(tooFar.error.code).toBe('INVALID_REQUEST');
    expect((await g()).activeStopEpoch).toBe(7);
    const edge = (await core.syncDevnetStopEpoch('live', { requestedStopEpoch: 7 + 1000, ...opts(1) })).value;
    expect(edge.activeStopEpoch).toBe(1007);
    // invalid values
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_001, '8', null, undefined]) {
      const r = await core.syncDevnetStopEpoch('live', { requestedStopEpoch: bad, ...opts(1) });
      expect(r.ok).toBe(false);
    }
    expect((await g()).activeStopEpoch).toBe(1007);
    // replay environment is refused
    const replay = await core.syncDevnetStopEpoch('replay', { requestedStopEpoch: 2000, ...opts(1) });
    expect(replay.ok).toBe(false);

    // kill switch supremacy: engage, then sync; the switch stays on and the result says so
    await core.adminKillSwitch('live', true);
    expect((await g()).killSwitchActive).toBe(true);
    expect((await g()).activeStopEpoch).toBe(1008); // engaging the switch moved the epoch by exactly one
    const during = (await core.syncDevnetStopEpoch('live', { requestedStopEpoch: 1010, ...opts(1) })).value;
    expect([during.advanced, during.killSwitchActive, during.activeStopEpoch]).toEqual([true, true, 1010]);
    expect((await g()).killSwitchActive).toBe(true);
    // releasing the switch never lowers the epoch
    await core.adminKillSwitch('live', false);
    expect((await g()).killSwitchActive).toBe(false);
    expect((await g()).activeStopEpoch).toBe(1010);
    // the env floor passed by the Worker can only raise the value
    expect((await core.devnetTxGuardReadOnly('live', p, opts(5000))).value.activeStopEpoch).toBe(5000);
    expect((await core.devnetTxGuardReadOnly('live', p, opts(0))).value.activeStopEpoch).toBe(1010);
  });

  it('DO-PROBE-06 Durable Object restart: the stored epoch and the kill switch survive; env floor vs stored value', async () => {
    const first = await boot();
    const p = await guest(first.core);
    await first.core.syncDevnetStopEpoch('live', { requestedStopEpoch: 9, ...opts(1) });
    await first.core.adminKillSwitch('live', true); // 9 -> 10, switch on

    // restart: new instance, same storage, same env
    const second = await boot(first.storage);
    const g2 = (await second.core.devnetTxGuardReadOnly('live', p, opts(1))).value;
    expect([g2.killSwitchActive, g2.activeStopEpoch]).toEqual([true, 10]);
    // a sync after the restart still cannot go back, and still does not clear the switch
    const stale = (await second.core.syncDevnetStopEpoch('live', { requestedStopEpoch: 9, ...opts(1) })).value;
    expect([stale.stale, stale.activeStopEpoch, stale.killSwitchActive]).toEqual([true, 10, true]);

    // restart with a LOWER env floor (0 / unset): the stored value still wins
    const third = await boot(first.storage, {});
    expect((await third.core.devnetTxGuardReadOnly('live', p, { envStopEpoch: 0, envPolicyRevision: REV })).value.activeStopEpoch).toBe(10);
    // restart with a HIGHER env floor: the env value wins
    const fourth = await boot(first.storage, { SENTINEL_DEVNET_STOP_EPOCH: '50' });
    expect((await fourth.core.devnetTxGuardReadOnly('live', p, { envStopEpoch: 50, envPolicyRevision: REV })).value.activeStopEpoch).toBe(50);
    // malformed env floor in the object's own env: fails closed (no guard value)
    const fifth = await boot(first.storage, { SENTINEL_DEVNET_STOP_EPOCH: 'ten' });
    const bad = await fifth.core.devnetTxGuardReadOnly('live', p, { envStopEpoch: 1, envPolicyRevision: REV });
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('DO-PROBE-07 (observation S2-O1) an env-only floor is not stored: lowering or removing the variable lowers the active epoch', async () => {
    const a = await boot(new FakeDoStorage(), { SENTINEL_DEVNET_STOP_EPOCH: '5' });
    const p = await guest(a.core);
    expect((await a.core.devnetTxGuardReadOnly('live', p, { envStopEpoch: 5, envPolicyRevision: REV })).value.activeStopEpoch).toBe(5);
    const b = await boot(a.storage, {});
    const after = (await b.core.devnetTxGuardReadOnly('live', p, { envStopEpoch: 0, envPolicyRevision: REV })).value.activeStopEpoch;
    note({ probe: 'DO-PROBE-07', epochWithEnv5: 5, epochAfterEnvRemoved: after });
    expect(after).toBe(0);
  });

  it('DO-PROBE-08 (observation S2-O2) with epoch tracking at 0 the kill switch does not move the epoch', async () => {
    const a = await boot(new FakeDoStorage(), {});
    const p = await guest(a.core);
    await a.core.adminKillSwitch('live', true);
    await a.core.adminKillSwitch('live', false);
    const g = (await a.core.devnetTxGuardReadOnly('live', p, { envStopEpoch: 0, envPolicyRevision: REV })).value;
    note({ probe: 'DO-PROBE-08', epochAfterKillSwitchCycleAtZero: g.activeStopEpoch });
    expect(g.activeStopEpoch).toBe(0);
  });
});

describe('quota of the assessment guard on the real SentinelCore', () => {
  it('DO-PROBE-09 per-session hourly cap; the read-only guard consumes nothing', async () => {
    const { core } = await boot();
    const p = await guest(core);
    for (let i = 0; i < 40; i++) expect((await core.devnetTxGuardReadOnly('live', p, opts(1))).ok).toBe(true);
    let okCount = 0;
    let refused: any = null;
    for (let i = 0; i < 40 && !refused; i++) {
      const r = await core.devnetTxGuardState('live', p, opts(1));
      if (r.ok) okCount++; else refused = r.error;
    }
    note({ probe: 'DO-PROBE-09', okCount, refused });
    expect(okCount).toBe(30);
    expect(refused.code).toBe('QUOTA_EXCEEDED');
  });

  it('DO-PROBE-10 (S2-02) guest sessions from many networks share one hourly ceiling for RPC-spending assessments', async () => {
    const { core } = await boot();
    let okCount = 0;
    let refusedCode: string | null = null;
    // 40 networks x 10 sessions x 30 assessments = 12,000 attempts if nothing global stops them.
    outer: for (let net = 0; net < 40; net++) {
      for (let host = 1; host <= 10; host++) {
        const p = await guest(core, `198.${net}.${host}.9`);
        for (let i = 0; i < 30; i++) {
          const r = await core.devnetTxGuardState('live', p, opts(1));
          if (r.ok) okCount++;
          else if (r.error.code === 'QUOTA_EXCEEDED' && /capacity/.test(r.error.message)) { refusedCode = r.error.code; break outer; }
          else break;
        }
      }
    }
    note({ probe: 'DO-PROBE-10', guestAssessmentsAdmittedInOneHour: okCount, globalRefusal: refusedCode });
    if (!BASELINE) {
      expect(refusedCode).toBe('QUOTA_EXCEEDED');
      expect(okCount).toBeLessThan(1000);
    }
  });
});
