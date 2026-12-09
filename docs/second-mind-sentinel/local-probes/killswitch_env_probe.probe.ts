/**
 * LOCAL-ONLY probe (worker SENTINEL2), real SentinelCore under the node stand-in (see core_probes.test.ts).
 * S2-04: a malformed SENTINEL_DEVNET_STOP_EPOCH must never prevent the operator kill switch from engaging.
 * PROBE_EXPECT=baseline prints what the unfixed tree does.
 */
import { describe, expect, it } from 'vitest';
import { FakeDoStorage, ctxFor } from './harness/fake-do.mjs';
const ROOT = process.env.SENTINEL_ROOT || new URL('../../..', import.meta.url).pathname.replace(/\/$/, '');
const BASELINE = process.env.PROBE_EXPECT === 'baseline';
const { SentinelCore } = await import(`${ROOT}/apps/worker/src/core.ts`);
const note = (o: unknown) => console.log(JSON.stringify(o));

describe('S2-04 kill switch vs. a malformed devnet STOP epoch variable', () => {
  it('DO-PROBE-11 engaging the kill switch with SENTINEL_DEVNET_STOP_EPOCH malformed', async () => {
    for (const bad of ['ten', '-1', '1.5', '1e3']) {
      const storage = new FakeDoStorage();
      // a stored epoch from an earlier, correctly configured period
      const first = new SentinelCore(ctxFor(storage), { SENTINEL_DEVNET_STOP_EPOCH: '4' });
      expect((await first.syncDevnetStopEpoch('live', { requestedStopEpoch: 6, envStopEpoch: 4 })).value.activeStopEpoch).toBe(6);
      // redeploy with a malformed variable
      const core = new SentinelCore(ctxFor(storage), { SENTINEL_DEVNET_STOP_EPOCH: bad });
      const on = await core.adminKillSwitch('live', true);
      const health = await core.health('live');
      note({ probe: 'DO-PROBE-11', env: bad, killSwitchCallOk: on.ok, error: on.error?.code ?? null, killSwitchEngaged: health.value?.killSwitch });
      if (!BASELINE) {
        expect(on.ok).toBe(true);
        expect(health.value.killSwitch).toBe(true);
        // after the variable is repaired, the stored epoch has moved by one (6 -> 7): pre-switch receipts are stale
        const repaired = new SentinelCore(ctxFor(storage), { SENTINEL_DEVNET_STOP_EPOCH: '4' });
        const s = await repaired.syncDevnetStopEpoch('live', { requestedStopEpoch: 7, envStopEpoch: 4 });
        expect([s.value.previousStopEpoch, s.value.activeStopEpoch, s.value.advanced, s.value.killSwitchActive]).toEqual([7, 7, false, true]);
        // and the switch can be released again while the variable is still malformed
        const off = await core.adminKillSwitch('live', false);
        expect(off.ok).toBe(true);
        expect((await core.health('live')).value.killSwitch).toBe(false);
      }
    }
  });
});
