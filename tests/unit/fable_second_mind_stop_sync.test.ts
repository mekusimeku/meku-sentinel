/**
 * STOP-epoch sync boundary: who may call `POST /api/v1/tx-assessments/stop-epoch` and what its request parser returns.
 * FIXTURE tests of the pure helpers (apps/worker/src/sessions.ts, apps/worker/src/devnet-tx-route.ts); the Durable Object
 * side (monotonic write, bounded step, restart) needs the Workers runtime and is covered by the integration suite.
 *
 *  - SYNC-01: least privilege: the sync token and the admin token authorise the sync; nothing else does; the sync token is
 *    not an admin credential; an unset or malformed secret disables the route instead of opening it.
 *  - SYNC-02: defect S2-03. The request parser never echoes caller-supplied text in its error message.
 *  - SYNC-03: accepted and refused request bodies; env floor parsing fails closed.
 *  - SYNC-04: defect S2-04. A malformed epoch variable can never keep the operator kill switch from engaging.
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '@sentinel/contracts';
import { MAX_DEVNET_STOP_EPOCH_VALUE, devnetStopEpochAfterKillSwitch, parseDevnetStopEpochEnv, parseDevnetStopEpochSyncBody, resolveDevnetTxPolicyRevision } from '../../apps/worker/src/devnet-tx-route';
import { DEVNET_STOP_SYNC_TOKEN_RE, adminAuthorized, devnetStopSyncAuthorized, extractCredential } from '../../apps/worker/src/sessions';

/** Assembled at run time so no token-shaped literal is stored in the repository (secret-scan hygiene). */
const SYNC = ['sntsync', 'testSyncTokenNotReal00000000000000000000003'].join('_');
const ADMIN = 'admin-token-not-real-111111111111';
const req = (authorization?: string, extra: Record<string, string> = {}): Request =>
  new Request('https://sentinel.example/api/v1/tx-assessments/stop-epoch', { method: 'POST', headers: { ...(authorization !== undefined ? { authorization } : {}), ...extra } });

function parseError(body: unknown): ApiError {
  let caught: unknown = null;
  try {
    parseDevnetStopEpochSyncBody(body);
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(ApiError);
  expect((caught as ApiError).code).toBe('INVALID_REQUEST');
  return caught as ApiError;
}

describe('STOP-epoch sync boundary', () => {
  it('SYNC-01 least privilege: only the sync token or the admin token; the sync token is not an admin credential', async () => {
    expect(DEVNET_STOP_SYNC_TOKEN_RE.test(SYNC)).toBe(true);

    // Authorised.
    expect(await devnetStopSyncAuthorized(req(`Bearer ${SYNC}`), SYNC, ADMIN)).toEqual({ configured: true, authorized: true });
    expect(await devnetStopSyncAuthorized(req(`Bearer ${ADMIN}`), SYNC, ADMIN)).toEqual({ configured: true, authorized: true });
    expect(await devnetStopSyncAuthorized(req(`Bearer ${SYNC}`), SYNC, undefined)).toEqual({ configured: true, authorized: true });
    expect(await devnetStopSyncAuthorized(req(`Bearer ${ADMIN}`), undefined, ADMIN)).toEqual({ configured: true, authorized: true });

    // Not authorised: missing, malformed, near-miss, other schemes, a guest or partner credential, a token in another header.
    const guest = `sntl_${'A'.repeat(43)}`;
    const partner = `sntk_${'B'.repeat(43)}`;
    const refused: Array<Request> = [
      req(),
      req(''),
      req('Bearer '),
      req(`Bearer ${SYNC}x`),
      req(`Bearer ${SYNC.slice(0, -1)}`),
      req(`Bearer ${SYNC.toUpperCase()}`),
      req(`bearer ${SYNC}`),
      req(`Basic ${SYNC}`),
      req(`Bearer ${SYNC} extra`),
      req(`Bearer ${guest}`),
      req(`Bearer ${partner}`),
      req(undefined, { 'x-sentinel-api-key': SYNC }),
      req(undefined, { 'x-sentinel-api-key': partner }),
      req(`Bearer ${'x'.repeat(600)}`),
    ];
    for (const r of refused) expect(await devnetStopSyncAuthorized(r, SYNC, ADMIN)).toEqual({ configured: true, authorized: false });

    // A token for one secret never matches the other secret's slot by accident.
    expect((await devnetStopSyncAuthorized(req(`Bearer ${SYNC}`), undefined, ADMIN)).authorized).toBe(false);
    expect((await devnetStopSyncAuthorized(req(`Bearer ${ADMIN}`), SYNC, undefined)).authorized).toBe(false);

    // The sync token is not an admin credential (kill switch, API keys and revocation use adminAuthorized).
    expect(await adminAuthorized(req(`Bearer ${SYNC}`), ADMIN)).toBe(false);
    expect(await adminAuthorized(req(`Bearer ${ADMIN}`), ADMIN)).toBe(true);
    // ... and it is not a caller credential for the assessment routes either.
    expect(extractCredential(req(`Bearer ${SYNC}`))).toBe(SYNC); // extracted as an opaque bearer ...
    expect(/^sntl_|^sntk_/.test(SYNC)).toBe(false); // ... that is neither a session nor an API key token

    // Unset or malformed secrets: the route is disabled (503 at the router), never open.
    for (const [sync, admin] of [
      [undefined, undefined],
      ['', ''],
      ['sntsync_short', 'short'],
      [`${SYNC}=`, 'has space in the admin token 0000000'],
      [SYNC.replace('sntsync_', 'sync_'), undefined],
    ] as const) {
      for (const bearer of [SYNC, ADMIN, 'short', 'sntsync_short', '']) {
        expect(await devnetStopSyncAuthorized(req(`Bearer ${bearer}`), sync, admin)).toEqual({ configured: false, authorized: false });
      }
    }
  });

  it('SYNC-02 (S2-03) the request parser never echoes caller-supplied text', () => {
    const hostile = '<script>alert(1)</script>HOSTILE_TOKEN';
    const bodies: unknown[] = [
      { stopEpoch: 2, [hostile]: 1 },
      { [hostile]: hostile },
      { stopEpoch: hostile },
      { stopEpoch: 2, reason: `${hostile}\u0000` },
      { stopEpoch: 2, reason: hostile.repeat(8) },
      { stopEpoch: 2, reason: { toString: () => hostile } },
      hostile,
      [hostile],
    ];
    for (const body of bodies) {
      const err = parseError(body);
      expect(err.message).not.toContain('HOSTILE_TOKEN');
      expect(err.message).not.toContain('script');
      expect(err.message).not.toContain('<');
      expect(err.body('req_test').error.message).toBe(err.message);
    }
  });

  it('SYNC-03 accepted and refused bodies; the env floor and the policy revision are parsed strictly', () => {
    expect(parseDevnetStopEpochSyncBody({ stopEpoch: 1 })).toEqual({ stopEpoch: 1, reason: null });
    expect(parseDevnetStopEpochSyncBody({ stopEpoch: MAX_DEVNET_STOP_EPOCH_VALUE, reason: '  neura stop #7  ' })).toEqual({ stopEpoch: MAX_DEVNET_STOP_EPOCH_VALUE, reason: 'neura stop #7' });
    for (const body of [
      null, undefined, 7, '7', [], [7], {},
      { stopEpoch: 0 }, { stopEpoch: -1 }, { stopEpoch: 1.5 }, { stopEpoch: '2' }, { stopEpoch: Number.NaN }, { stopEpoch: Number.POSITIVE_INFINITY },
      { stopEpoch: MAX_DEVNET_STOP_EPOCH_VALUE + 1 }, { stopEpoch: null }, { stopEpoch: [2] },
      { stopEpoch: 2, reason: '' }, { stopEpoch: 2, reason: '   ' }, { stopEpoch: 2, reason: 'x'.repeat(129) }, { stopEpoch: 2, reason: 'line\nbreak' }, { stopEpoch: 2, reason: 'café' }, { stopEpoch: 2, reason: 5 },
      { stopEpoch: 2, killSwitch: false }, { stopEpoch: 2, enabled: false }, { stopEpoch: 2, policyRevision: 'x' },
    ]) {
      parseError(body);
    }

    // Env floor: unset means 0; a malformed value fails closed (503), it is never read as 0.
    expect(parseDevnetStopEpochEnv(undefined)).toBe(0);
    expect(parseDevnetStopEpochEnv('  ')).toBe(0);
    expect(parseDevnetStopEpochEnv(' 12 ')).toBe(12);
    for (const bad of ['-1', '1.5', '1e3', 'ten', '0x10', '1 2', '9999999999999']) {
      let caught: unknown = null;
      try {
        parseDevnetStopEpochEnv(bad);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).code).toBe('PROVIDER_UNAVAILABLE');
      expect((caught as ApiError).message).not.toContain(bad);
    }

    // Policy revision: a well-formed value is used as is. (Observation S2-06: a malformed value is replaced by the default
    // label instead of failing closed; that behaviour is asserted by the existing route test and is not changed here.)
    expect(resolveDevnetTxPolicyRevision({ SENTINEL_DEVNET_TX_POLICY_REVISION: ' sentinel-devnet-tx-v1 ' })).toBe('sentinel-devnet-tx-v1');
    for (const rev of ['a', 'A.b_c:d/e+f-1', 'x'.repeat(128)]) expect(resolveDevnetTxPolicyRevision({ SENTINEL_DEVNET_TX_POLICY_REVISION: rev })).toBe(rev);
  });

  it('SYNC-04 (S2-04) the epoch written when the kill switch engages: +1 while tracking is on, never a throw', () => {
    // Normal: the active epoch (max of variable, stored value) moves by exactly one.
    expect(devnetStopEpochAfterKillSwitch(() => 1, 0)).toBe(2);
    expect(devnetStopEpochAfterKillSwitch(() => 9, 7)).toBe(10);
    // Tracking off (0): nothing is written.
    expect(devnetStopEpochAfterKillSwitch(() => 0, 0)).toBeNull();

    // The variable is malformed: reading the active epoch throws exactly as SentinelCore.devnetActiveStopEpoch does.
    for (const bad of ['ten', '-1', '1.5', '1e3']) {
      const readActive = (): number => Math.max(parseDevnetStopEpochEnv(bad), 6);
      let threw = false;
      try {
        readActive();
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      // ... and the helper still answers, from the stored value alone.
      expect(devnetStopEpochAfterKillSwitch(readActive, 6)).toBe(7);
      expect(devnetStopEpochAfterKillSwitch(readActive, 0)).toBeNull();
    }
    // Nonsense from either source never produces a write.
    for (const v of [Number.NaN, -3, 2.5, Number.POSITIVE_INFINITY]) {
      expect(devnetStopEpochAfterKillSwitch(() => v, 0)).toBeNull();
      expect(devnetStopEpochAfterKillSwitch(() => { throw new Error('unreadable'); }, v)).toBeNull();
    }
  });
});
