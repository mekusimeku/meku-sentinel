// Unit (fixture) tests for the CoinGecko WebSocket supervisor. Messages follow the official docs
// (docs/PROVIDER_NOTES.md); this is NOT live evidence.
import { describe, expect, it } from 'vitest';
import { StreamSupervisor, parseExact } from '../src/stream';

class FakeSocket extends EventTarget {
  sent: string[] = [];
  closed = false;
  send(s: string) { this.sent.push(s); }
  close() { this.closed = true; }
  accept() {}
  emit(obj: unknown) { this.dispatchEvent(new MessageEvent('message', { data: typeof obj === 'string' ? obj : JSON.stringify(obj) })); }
}

const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';

function setup(opts: { allowed?: boolean; budget?: number; plan?: () => 'pro' | 'demo'; keyConfirmed?: () => boolean } = {}) {
  let now = 1_796_213_300_000;
  const sock = new FakeSocket();
  const obs: unknown[] = [];
  const states: string[] = [];
  let budget = opts.budget ?? 1000;
  let headersSeen: Record<string, string> = {};
  let connects = 0;
  const sup = new StreamSupervisor({
    url: 'https://stream.coingecko.com/v1',
    apiKey: () => 'test-key-not-real',
    ...(opts.plan ? { plan: opts.plan } : {}),
    ...(opts.keyConfirmed ? { keyConfirmed: opts.keyConfirmed } : {}),
    allowed: () => opts.allowed ?? true,
    now: () => now,
    onObservation: (o) => obs.push(o),
    onStateChange: (s) => states.push(s),
    countMessage: () => budget-- > 0,
    connect: async (_url, headers) => { connects++; headersSeen = headers; return sock as unknown as WebSocket; },
  });
  return { sup, sock, obs, states, advance: (ms: number) => { now += ms; }, now: () => now, headers: () => headersSeen, connects: () => connects };
}

describe('StreamSupervisor (fixture)', () => {
  it('parses provider numbers exactly from source text', () => {
    expect(parseExact('{"p":0.24153117016379202123,"t":1796213220}')).toEqual({ p: '0.24153117016379202123', t: '1796213220' });
  });

  it('Demo plan (no WebSocket access on Demo): never connects, never sends a key header, state DISABLED', async () => {
    const t = setup({ plan: () => 'demo' });
    expect(await t.sup.sync([MINT])).toBeNull();
    expect(t.connects()).toBe(0);
    expect(t.headers()).toEqual({});
    expect(t.sup.status()).toBe('DISABLED');
  });

  it('a plan that turns out to be Demo while connected closes the socket at the next sync', async () => {
    let plan: 'pro' | 'demo' = 'pro';
    const t = setup({ plan: () => plan });
    await t.sup.sync([MINT]);
    expect(t.connects()).toBe(1);
    plan = 'demo';
    expect(await t.sup.sync([MINT])).toBeNull();
    expect(t.sock.closed).toBe(true);
    expect(t.sup.status()).toBe('DISABLED');
    t.advance(120_000);
    await t.sup.sync([MINT]);
    expect(t.connects()).toBe(1);
  });

  it('key type not confirmed yet (auto, no CoinGecko REST success in this instance): no connection, no key sent, no extra tick', async () => {
    let confirmed = false;
    const t = setup({ plan: () => 'pro', keyConfirmed: () => confirmed });
    expect(await t.sup.sync([MINT])).toBeNull();
    t.advance(120_000);
    expect(await t.sup.sync([MINT])).toBeNull();
    expect(t.connects()).toBe(0);
    expect(t.headers()).toEqual({});
    expect(t.sup.status()).toBe('DISCONNECTED');
    // once REST has accepted the key the next pass connects, with the paid-plan header
    confirmed = true;
    expect(await t.sup.sync([MINT])).toBe(t.now() + 30_000);
    expect(t.connects()).toBe(1);
    expect(Object.keys(t.headers()).filter((k) => k.startsWith('x-cg-'))).toEqual(['x-cg-pro-api-key']);
  });

  it('key refused by CoinGecko REST while connected (keyConfirmed turns false): socket closed, DISCONNECTED, no reconnect until confirmed again', async () => {
    let confirmed = true;
    const t = setup({ plan: () => 'pro', keyConfirmed: () => confirmed });
    await t.sup.sync([MINT]);
    t.sock.emit({ type: 'confirm_subscription', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
    expect(t.connects()).toBe(1);
    confirmed = false; // e.g. REST answered KEY_REJECTED / WRONG_KEY_TYPE after the stream had opened
    expect(await t.sup.sync([MINT])).toBeNull();
    expect(t.sock.closed).toBe(true);
    expect(t.sup.status()).toBe('DISCONNECTED');
    // the closed socket's own late 'close' event (a real WebSocket sends one) is not a drop: no DEGRADED, no reconnect timer
    t.sock.dispatchEvent(Object.assign(new Event('close'), { code: 1000 }));
    expect(t.sup.status()).toBe('DISCONNECTED');
    expect(t.states).not.toContain('DEGRADED');
    expect(t.sup.diagnostics().nextReconnectAt).toBeNull();
    t.advance(120_000);
    expect(await t.sup.sync([MINT])).toBeNull();
    expect(t.connects()).toBe(1); // the key is not sent again while refused
    confirmed = true;
    t.sock.closed = false;
    await t.sup.sync([MINT]);
    expect(t.connects()).toBe(2);
    expect(t.sup.status()).toBe('CONNECTING');
  });

  it('suspend() (CoinGecko REST refused the key) closes at once and reports DISCONNECTED', async () => {
    const t = setup({ plan: () => 'pro' });
    await t.sup.sync([MINT]);
    expect(t.sup.status()).toBe('CONNECTING');
    t.sup.suspend('CoinGecko REST refused the key');
    expect(t.sock.closed).toBe(true);
    expect(t.sup.status()).toBe('DISCONNECTED');
  });

  it('follows the documented handshake, sends key only as header, subscribes solana:<mint>', async () => {
    const t = setup({ plan: () => 'pro' });
    await t.sup.sync([MINT]);
    expect(Object.keys(t.headers()).filter((k) => k.startsWith('x-cg-'))).toEqual(['x-cg-pro-api-key']);
    expect(t.headers()['x-cg-pro-api-key']).toBe('test-key-not-real');
    expect(JSON.parse(t.sock.sent[0]!)).toEqual({ command: 'subscribe', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
    t.sock.emit({ code: 3000, message: 'Connection established', uuid: 'x' });
    t.sock.emit({ type: 'welcome', sid: 'x' });
    t.sock.emit({ type: 'confirm_subscription', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
    const set = JSON.parse(t.sock.sent[1]!);
    expect(set.command).toBe('message');
    expect(JSON.parse(set.data)).toEqual({ 'network_id:token_addresses': [`solana:${MINT}`], action: 'set_tokens' });
    t.sock.emit({ code: 2000, message: `Subscription successful for solana:${MINT}` });
    expect(t.sup.status()).toBe('CONNECTED');
    const d = t.sup.diagnostics();
    expect(d.handshake).toEqual({ connectionEstablished: true, welcome: true, subscriptionConfirmed: true, tokensAcknowledged: 1 });
    expect(JSON.stringify(d)).not.toContain('test-key-not-real');
  });

  it('accepts only well-formed G1 updates for subscribed solana mints', async () => {
    const t = setup();
    await t.sup.sync([MINT]);
    t.sock.emit({ type: 'confirm_subscription', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
    const tSec = Math.floor(t.now() / 1000) - 2;
    t.sock.emit(`{"c":"G1","n":"solana","ta":"${MINT}","p":0.2415311702,"pp":-3.1,"m":1,"v":2,"r":1646298.18,"tr":3465229.49,"pa":"${POOL}","t":${tSec}}`);
    expect(t.obs).toHaveLength(1);
    expect(t.obs[0]).toMatchObject({ mint: MINT, price: '0.2415311702', pool: POOL, observedAtMs: tSec * 1000, reserveUsd: '1646298.18' });
    const bad = [
      { c: 'G1', n: 'bsc', ta: MINT, p: 1, t: tSec }, // wrong chain
      { c: 'G1', n: 'solana', ta: 'So11111111111111111111111111111111111111112', p: 1, t: tSec }, // not subscribed
      { c: 'G1', n: 'solana', ta: MINT, p: -1, t: tSec }, // negative price
      { c: 'G1', n: 'solana', ta: MINT, p: 0, t: tSec }, // zero price
      { c: 'G1', n: 'solana', ta: MINT, p: null, t: tSec }, // null
      { c: 'G1', n: 'solana', ta: MINT, p: 1, t: tSec + 3600 }, // future timestamp
      { c: 'G1', n: 'solana', ta: MINT, p: 1 }, // missing t
      { c: 'G1', n: 'solana', ta: MINT, p: '1e999', t: tSec }, // absurd exponent
    ];
    for (const b of bad) t.sock.emit(b);
    t.sock.emit('not json');
    expect(t.obs).toHaveLength(1);
  });

  it('closes and degrades when the WebSocket credit budget is exhausted', async () => {
    const t = setup({ budget: 0 });
    await t.sup.sync([MINT]);
    t.sock.emit({ type: 'confirm_subscription', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
    t.sock.emit({ c: 'G1', n: 'solana', ta: MINT, p: 1, t: Math.floor(t.now() / 1000) });
    expect(t.obs).toHaveLength(0);
    expect(t.sup.status()).toBe('DEGRADED');
    expect(t.sock.closed).toBe(true);
  });

  it('reconnects with bounded exponential backoff after close; silence >45 s is treated as dead', async () => {
    const t = setup();
    await t.sup.sync([MINT]);
    t.sock.emit({ type: 'confirm_subscription', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
    t.sock.dispatchEvent(new Event('close'));
    expect(t.sup.status()).toBe('DEGRADED');
    const d1 = Date.parse(t.sup.diagnostics().nextReconnectAt!) - t.now();
    expect(d1).toBeGreaterThanOrEqual(500);
    expect(d1).toBeLessThanOrEqual(1000);
    t.advance(1000);
    await t.sup.sync([MINT]);
    t.sock.emit({ type: 'confirm_subscription', identifier: '{"channel":"OnchainSimpleTokenPrice"}' });
    expect(t.sup.status()).toBe('CONNECTED');
    t.advance(46_000);
    await t.sup.sync([MINT]);
    expect(t.sup.status()).toBe('DEGRADED');
  });

  it('does not connect without active watches or when not allowed', async () => {
    const a = setup();
    expect(await a.sup.sync([])).toBeNull();
    expect(a.sock.sent).toHaveLength(0);
    const b = setup({ allowed: false });
    expect(await b.sup.sync([MINT])).toBeNull();
    expect(b.sup.status()).toBe('DISABLED');
  });
});
