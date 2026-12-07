/**
 * Environment: unit (Node). The health guard accepts the additive CoinGecko plan fields (CoinGecko plan support, 2026-12-03)
 * as well as health documents from servers that do not send them, so the hosted UI keeps working across the change.
 */
import { describe, expect, it } from 'vitest';
import { GuardError, readHealth } from '../src/guards';
import { health, makeWorld } from '../../../tests/ui/fixtures/factory';

const world = await makeWorld();
const withProviders = (rest: Record<string, unknown>, ws: Record<string, unknown> = {}) => {
  const base = health(world);
  const p = base.providers as Record<string, Record<string, unknown>>;
  return { ...base, providers: { ...p, coingeckoRest: { ...p.coingeckoRest, ...rest }, coingeckoWs: { ...p.coingeckoWs, ...ws } } };
};

describe('readHealth and the CoinGecko plan fields', () => {
  it('accepts plan, planSource and reason on coingeckoRest, and reason on coingeckoWs, and keeps them', () => {
    const h = readHealth(withProviders({ plan: 'demo', planSource: 'detected', reason: null }, { state: 'DISABLED', reason: 'PLAN_NOT_SUPPORTED' }));
    expect(h.providers.coingeckoRest).toMatchObject({ plan: 'demo', planSource: 'detected', reason: null });
    expect(h.providers.coingeckoWs).toMatchObject({ state: 'DISABLED', reason: 'PLAN_NOT_SUPPORTED' });
  });
  it('accepts every server state: no key (nulls), a fixed plan with a key refusal, the default plan', () => {
    for (const rest of [
      { state: 'DISABLED', plan: null, planSource: null, reason: 'NO_API_KEY' },
      { state: 'DOWN', plan: 'pro', planSource: 'config', reason: 'WRONG_KEY_TYPE' },
      { state: 'DOWN', plan: 'pro', planSource: 'default', reason: 'KEY_REJECTED' },
      { state: 'OK', plan: 'pro', planSource: 'default', reason: null },
      { state: 'DOWN', plan: 'demo', planSource: 'detected', reason: 'CIRCUIT_OPEN' },
    ]) expect(readHealth(withProviders(rest)).providers.coingeckoRest, JSON.stringify(rest)).toMatchObject(rest);
  });
  it('accepts a server that does not send the fields (older deployment)', () => {
    const h = readHealth(health(world));
    expect(h.providers.coingeckoRest.plan).toBeUndefined();
  });
  it('accepts the full document shape the Worker sends (extra keys such as retention, storage, killSwitch)', () => {
    const doc = { ...withProviders({ plan: 'pro', planSource: 'default', reason: null }, { reason: 'WS_DISABLED' }), killSwitch: false, retention: { state: 'OK' }, storage: { state: 'OK', usedPercent: 0 } };
    expect(readHealth(doc).status).toBe('ok');
  });
  it('accepts every stream status the Worker reports for the CoinGecko WebSocket (hosted, 2026-12-03: DISCONNECTED was rejected)', () => {
    for (const state of ['CONNECTED', 'CONNECTING', 'DISCONNECTED', 'DISABLED', 'DEGRADED']) {
      expect(readHealth(withProviders({ plan: 'pro', planSource: 'default', reason: null }, { state, reason: null })).providers.coingeckoWs.state).toBe(state);
    }
    expect(() => readHealth(withProviders({}, { state: 'CONNECTED_MAYBE' }))).toThrow(GuardError);
  });
  it('still rejects a wrongly typed field', () => {
    expect(() => readHealth(withProviders({ plan: 5 }))).toThrow(GuardError);
    expect(() => readHealth(withProviders({ reason: { code: 'x' } }))).toThrow(GuardError);
    expect(() => readHealth(withProviders({}, { reason: 7 }))).toThrow(GuardError);
    expect(() => readHealth(withProviders({}, { idle: 'yes' }))).toThrow(GuardError);
  });
  it('accepts additive coingeckoWs.idle boolean and nullable accessEndsAt', () => {
    const doc = { ...withProviders({ plan: 'pro', planSource: 'default', reason: null }, { state: 'DISCONNECTED', reason: null, idle: true }), accessEndsAt: null };
    const h = readHealth(doc);
    expect(h.providers.coingeckoWs.idle).toBe(true);
    expect(h.accessEndsAt).toBeNull();
  });
});
