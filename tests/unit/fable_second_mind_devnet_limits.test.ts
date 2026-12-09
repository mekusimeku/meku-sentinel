/**
 * Hourly limits of `POST /api/v1/tx-assessments` (apps/worker/src/devnet-tx-limits.ts) run against the REAL fixed-window
 * counters on an in-memory node:sqlite database (tests/unit/worker-harness.ts). FIXTURE: no Durable Object runtime.
 *
 *  - LIMIT-01: defect S2-02. Guest sessions from any number of sessions, clients and networks share one hourly ceiling.
 *  - LIMIT-02: partner API keys are not counted against that ceiling and guests cannot use up a key's share.
 *  - LIMIT-03: the existing per-session, per-client and per-network caps are unchanged.
 *  - LIMIT-04: the configured ceiling is parsed strictly; `0` refuses guests.
 *  - LIMIT-05: defect S2-05. One request consumes one quota unit, however often its route reads the guard.
 */
import { describe, expect, it } from 'vitest';
import { HOUR, consumeAllInTx, peek } from '../../apps/worker/src/counters';
import type { Db } from '../../apps/worker/src/db';
import {
  DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT,
  DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_MAX,
  DEVNET_TX_GUEST_LIMIT_KEY,
  devnetTxLimitsFor,
  resolveDevnetTxGuestCap,
} from '../../apps/worker/src/devnet-tx-limits';
import { guardReaderForRequest, type DevnetTxGuardState } from '../../apps/worker/src/devnet-tx-route';
import type { Principal } from '../../apps/worker/src/service';
import { ASSESSMENTS_PER_CLIENT_PER_HOUR, ASSESSMENTS_PER_NETWORK_PER_HOUR, ASSESSMENTS_PER_SESSION_PER_HOUR } from '../../apps/worker/src/sessions';
import { memoryDb } from './worker-harness';

const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const hex = (n: number, len: number): string => n.toString(16).padStart(len, '0');

function guest(session: number, client: number, network: number): Principal {
  return { kind: 'session', sessionId: `ses_${hex(session, 40)}`, bucket: hex(client, 32), network: hex(network, 32) };
}
function partner(n: number, assessmentsPerHour: number): Principal {
  const id = `key_${hex(n, 40)}`;
  return { kind: 'api_key', sessionId: id, bucket: `key:${id}`, network: `key:${id}`, scope: 'assess', limits: { assessmentsPerHour, maxWatches: 0 } };
}
/** One admission attempt, exactly as SentinelCore.devnetTxGuardState consumes it. Returns the refusing limit's message or null. */
function admit(db: Db, p: Principal, guestCap: number, now = NOW): string | null {
  const refused = db.tx(() => consumeAllInTx(db, devnetTxLimitsFor(p, guestCap), 1, now, HOUR));
  return refused ? refused.message : null;
}

describe('devnet tx assessment limits', () => {
  it('LIMIT-01 (S2-02) guest sessions from many clients and networks share one hourly ceiling', () => {
    const db = memoryDb();
    const cap = DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT;
    let admitted = 0;
    let firstRefusal: string | null = null;
    // 400 sessions, each from its own client and its own network, 30 attempts each: 12,000 attempts.
    for (let s = 1; s <= 400; s++) {
      const p = guest(s, 1000 + s, 5000 + s);
      for (let i = 0; i < ASSESSMENTS_PER_SESSION_PER_HOUR; i++) {
        const refused = admit(db, p, cap);
        if (refused === null) admitted++;
        else firstRefusal ??= refused;
      }
    }
    expect(admitted).toBe(cap);
    expect(firstRefusal).toContain('capacity for guest sessions');
    expect(peek(db, DEVNET_TX_GUEST_LIMIT_KEY, NOW, HOUR)).toBe(cap);

    // A refused attempt consumes nothing anywhere (all-or-nothing): the refused session's own counter stays at zero.
    const late = guest(9001, 9001, 9001);
    expect(admit(db, late, cap)).toContain('capacity for guest sessions');
    expect(peek(db, `rl:devnet_tx:${late.sessionId}`, NOW, HOUR)).toBe(0);

    // The window is one hour: the next hour admits again.
    expect(admit(db, late, cap, NOW + HOUR)).toBeNull();
  });

  it('LIMIT-02 partner API keys are outside the guest ceiling, and each key has only its own cap', () => {
    const db = memoryDb();
    const cap = 5;
    for (let s = 1; s <= 5; s++) expect(admit(db, guest(s, s, s), cap)).toBeNull();
    expect(admit(db, guest(6, 6, 6), cap)).toContain('capacity for guest sessions');

    // Guests are exhausted; a partner key is still admitted up to its own cap, and never touches the guest counter.
    const key = partner(1, 7);
    expect(devnetTxLimitsFor(key, cap).map((l) => l.key)).toEqual([`rl:devnet_tx:${key.sessionId}`]);
    for (let i = 0; i < 7; i++) expect(admit(db, key, cap)).toBeNull();
    expect(admit(db, key, cap)).toBe('API key devnet tx assessment quota reached');
    expect(peek(db, DEVNET_TX_GUEST_LIMIT_KEY, NOW, HOUR)).toBe(cap);
    // A second key is independent of the first.
    expect(admit(db, partner(2, 1), cap)).toBeNull();
  });

  it('LIMIT-03 the per-session, per-client and per-network caps still apply below the ceiling', () => {
    const db = memoryDb();
    const cap = DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_MAX;
    const limits = devnetTxLimitsFor(guest(1, 1, 1), cap);
    expect(limits.map((l) => l.cap)).toEqual([ASSESSMENTS_PER_SESSION_PER_HOUR, ASSESSMENTS_PER_CLIENT_PER_HOUR, ASSESSMENTS_PER_NETWORK_PER_HOUR, cap]);

    // One session: 30.
    for (let i = 0; i < ASSESSMENTS_PER_SESSION_PER_HOUR; i++) expect(admit(db, guest(1, 1, 1), cap)).toBeNull();
    expect(admit(db, guest(1, 1, 1), cap)).toBe('session devnet tx assessment quota reached');
    // Same client, new sessions: 60 in total.
    for (let i = 0; i < ASSESSMENTS_PER_CLIENT_PER_HOUR - ASSESSMENTS_PER_SESSION_PER_HOUR; i++) expect(admit(db, guest(2, 1, 1), cap)).toBeNull();
    expect(admit(db, guest(3, 1, 1), cap)).toContain('client address');
    // Same network, new clients: 120 in total.
    for (let c = 2; c <= 3; c++) for (let i = 0; i < ASSESSMENTS_PER_SESSION_PER_HOUR; i++) expect(admit(db, guest(10 + c, c, 1), cap)).toBeNull();
    expect(admit(db, guest(20, 4, 1), cap)).toContain('network');
  });

  it('LIMIT-04 the configured ceiling is parsed strictly; 0 and malformed values fail closed for guests without affecting API keys', () => {
    expect(resolveDevnetTxGuestCap(undefined)).toBe(DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT);
    expect(resolveDevnetTxGuestCap('')).toBe(DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT);
    expect(resolveDevnetTxGuestCap('   ')).toBe(DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_DEFAULT);
    expect(resolveDevnetTxGuestCap(' 300 ')).toBe(300);
    expect(resolveDevnetTxGuestCap('0')).toBe(0);
    expect(resolveDevnetTxGuestCap('3600')).toBe(3600);
    expect(resolveDevnetTxGuestCap('9999')).toBe(DEVNET_TX_GUEST_ASSESSMENTS_PER_HOUR_MAX);
    // R-03: present-but-malformed values fail closed (0), never widening a restrictive setting to 120.
    for (const bad of ['-1', '1e9', '12.5', 'unlimited', '99999', '0x10', '\u0967\u0968', 'Infinity', '00000', '-0', '0.0', 'off', 'none', 'false']) {
      expect(resolveDevnetTxGuestCap(bad)).toBe(0);
    }
    expect(resolveDevnetTxGuestCap(500 as unknown as string)).toBe(0);

    const db = memoryDb();
    expect(admit(db, guest(1, 1, 1), 0)).toContain('capacity for guest sessions');
    expect(admit(db, partner(1, 3), 0)).toBeNull();
  });

  it('LIMIT-05 (S2-05) one request = one quota unit: the first guard read admits, later reads of the same request are read-only', async () => {
    const db = memoryDb();
    const key = partner(1, 3); // an odd cap: with two units per request the 2nd request would be refused AFTER its RPC calls
    const guardNow: DevnetTxGuardState = { killSwitchActive: false, activeStopEpoch: 1, policyRevision: 'sentinel-devnet-tx-v1' };
    let consumingReads = 0;
    let readOnlyReads = 0;
    const admitRead = async (): Promise<DevnetTxGuardState> => {
      const refused = admit(db, key, 120);
      if (refused !== null) throw new Error(refused);
      consumingReads++;
      return { ...guardNow };
    };
    const reread = async (): Promise<DevnetTxGuardState> => {
      readOnlyReads++;
      return { ...guardNow };
    };

    for (let request = 1; request <= 3; request++) {
      const getGuardState = guardReaderForRequest(admitRead, reread);
      await getGuardState(); // admission, before the RPC await
      guardNow.killSwitchActive = request === 2; // a change that lands during the RPC await ...
      const second = await getGuardState(); // ... is seen by the re-read
      expect(second.killSwitchActive).toBe(request === 2);
      await getGuardState();
    }
    expect(consumingReads).toBe(3);
    expect(readOnlyReads).toBe(6);
    expect(peek(db, `rl:devnet_tx:${key.sessionId}`, NOW, HOUR)).toBe(3);
    // The 4th request is refused at admission, before any re-read (and so before any RPC call).
    const fourth = guardReaderForRequest(admitRead, reread);
    let refusedAt = '';
    try {
      await fourth();
    } catch (e) {
      refusedAt = (e as Error).message;
    }
    expect(refusedAt).toBe('API key devnet tx assessment quota reached');
    expect(readOnlyReads).toBe(6);
    // Each request gets its own reader: admission is never skipped for a new request.
    expect(consumingReads).toBe(3);
  });
});
