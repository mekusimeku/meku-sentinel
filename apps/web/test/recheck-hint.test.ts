/** Environment: unit (Node). The watch form claims price-triggered rechecks only while health says the price stream is usable. */
import { describe, expect, it } from 'vitest';
import { readHealth } from '../src/guards';
import { recheckHint } from '../src/views/intentForm';
import { health, makeWorld } from '../../../tests/ui/fixtures/factory';

const world = await makeWorld();
const ws = (state: string) => {
  const base = health(world);
  return readHealth({ ...base, providers: { ...(base.providers as object), coingeckoWs: { state, lastSuccessAt: null } } });
};

describe('watch recheck hint (release review CLAIMS-10)', () => {
  it('promises earlier rechecks only when the stream is connected', () => {
    expect(recheckHint(ws('CONNECTED'))).toBe('Rechecks every 30 s, sooner on CoinGecko price updates.');
    expect(recheckHint(ws('OK'))).toBe('Rechecks every 30 s, sooner on CoinGecko price updates.');
    for (const s of ['DISABLED', 'DOWN', 'DEGRADED', 'UNKNOWN', 'DISCONNECTED', 'CONNECTING']) expect(recheckHint(ws(s)), s).not.toMatch(/sooner on CoinGecko price updates\.$/);
  });
  it('says the stream is not available on a deployment without it', () => {
    expect(recheckHint(ws('DISABLED'))).toMatch(/not available on this deployment/);
  });
  it('stays conditional while health is unknown', () => {
    expect(recheckHint(null)).toMatch(/when the price stream is available/);
  });
});
