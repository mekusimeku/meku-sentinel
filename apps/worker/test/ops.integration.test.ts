// Integration tests (ops review fixes): real Worker + SentinelCore Durable Object in local workerd (Miniflare). Providers are
// SYNTHETIC fakes (test/fake-providers.mjs); client addresses are documentation ranges (2001:db8::/32, 192.0.2.0/24,
// 198.51.100.0/24, 203.0.113.0/24). Nothing here is a live result. Secrets in this file are placeholders containing "not-real".
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { env, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { verifyForAction, parseLiveKeySet } from '@sentinel/client';
import { base64UrlDecode, canonicalize, intentHash, normalizeIntent, sha256Hex, toHex, utf8, type Assessment, type ReceiptPayload, type ReceiptStatus } from '@sentinel/contracts';
import { generateSigningKey, importSigningKey, signReceipt, verifyReceiptSignature } from '@sentinel/receipts';
import { Db } from '../src/db';
import { SqlBudget } from '../src/budget';
import { KeyRing, ROTATION_OVERLAP_MS } from '../src/keys';
import { ADMIN_TOKEN_RE, adminAuthorized, ipBuckets, parseIpv6, sessionIdFor } from '../src/sessions';
import { DAY, HOUR, MINUTE, windowStart } from '../src/counters';
import { RETENTION_MS } from '../src/retention';

const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const LONGTAIL = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const SELF = (exports as unknown as { default: Fetcher }).default;
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`${ORIGIN}${path}`, init);
const jsonInit = (method: string, body: unknown, token?: string, extra: Record<string, string> = {}): RequestInit => ({
  method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
});
const auth = (t: string, extra: Record<string, string> = {}) => ({ headers: { authorization: `Bearer ${t}`, ...extra } });
const scenario = (s: Record<string, unknown>) => fetch('https://fake-control.test/scenario', { method: 'POST', body: JSON.stringify(s) });
let n = 0;
const intent = (o: Record<string, unknown> = {}) => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_ops_${Date.now()}_${n++}`, ...o });
const live = () => env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-live-v1'));
const replay = () => env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName('sentinel-replay-v1'));
const sql = <T = Record<string, unknown>>(stub: DurableObjectStub, q: string, ...b: unknown[]) =>
  runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...(b as SqlStorageValue[])).toArray() as T[]);

// Unique documentation-range addresses per test run, so per-client counters never collide between tests.
let net = 0;
const v6net = () => `2001:db8:${(0x100 + (Date.now() % 0xe00) + net++).toString(16)}`; // a fresh /48
const v4net = () => `198.51.${(Date.now() + net++) % 250}`; // a /24

async function session(ip: string): Promise<{ status: number; token: string | null; body: Record<string, unknown>; headers: Headers }> {
  const r = await call('/api/v1/sessions', { method: 'POST', headers: { 'cf-connecting-ip': ip } });
  const body = (await r.json()) as Record<string, unknown>;
  return { status: r.status, token: typeof body.sessionToken === 'string' ? body.sessionToken : null, body, headers: r.headers };
}
async function token(ip: string): Promise<string> {
  const s = await session(ip);
  expect(s.status, JSON.stringify(s.body)).toBe(201);
  return s.token!;
}

beforeEach(async () => {
  await scenario({ scenario: 'healthy', reserve1: '1646298.18', reserve2: '498020.30' });
  for (const stub of [live(), replay()]) {
    await runInDurableObject(stub, (_i, state) => {
      for (const t of ['circuits', 'counters']) { try { state.storage.sql.exec(`DELETE FROM ${t}`); } catch { /* not created yet */ } }
      try { state.storage.sql.exec("DELETE FROM meta WHERE key IN ('kill_switch', 'demo_longtail')"); } catch { /* not created yet */ }
    });
  }
});

// Watches started by a test must not hold capacity for the next one.
const started: Array<{ token: string; id: string; replay: boolean }> = [];
afterEach(async () => {
  for (const w of started.splice(0)) await call(`/api/v1/${w.replay ? 'replay/' : ''}watches/${w.id}`, { method: 'DELETE', ...auth(w.token) });
});
async function startWatch(t: string, replayLab = false): Promise<Response> {
  const r = replayLab
    ? await call('/api/v1/replay/watches', jsonInit('POST', { scenario: 'baseline-pass' }, t))
    : await call('/api/v1/watches', jsonInit('POST', { intent: intent(), durationSec: 120 }, t));
  if (r.status === 201) {
    const j = (await r.clone().json()) as { watch: { watchId: string } };
    started.push({ token: t, id: j.watch.watchId, replay: replayLab });
  }
  return r;
}

describe('client buckets and session limits (SECURITY-1)', () => {
  it('buckets IPv6 by /64 (any text form) and /48, IPv4 by address and /24; IPv4-mapped IPv6 is IPv4', () => {
    expect(parseIpv6('2001:db8::1')).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6('::')).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    for (const bad of ['', ':', '1:2:3:4:5:6:7:8:9', '2001:db8::1::2', 'g::1', '12345::1', '1.2.3.4', '::ffff:1.2.3.256']) expect(parseIpv6(bad)).toBeNull();
    const a = ipBuckets('2001:db8:a:b:1:2:3:4');
    expect(a).toEqual({ host: 'v6:2001:0db8:000a:000b::/64', net: 'v6:2001:0db8:000a::/48' });
    expect(ipBuckets('2001:DB8:A:B:ffff::9%eth0')).toEqual(a); // same /64: rotating the interface id does not help
    expect(ipBuckets('2001:db8:a:c::1').host).not.toBe(a.host);
    expect(ipBuckets('2001:db8:a:c::1').net).toBe(a.net);
    expect(ipBuckets('192.0.2.7')).toEqual({ host: 'v4:192.0.2.7', net: 'v4:192.0.2.0/24' });
    expect(ipBuckets('::ffff:192.0.2.7')).toEqual(ipBuckets('192.0.2.7'));
    expect(ipBuckets(null)).toEqual({ host: 'unknown', net: 'unknown' });
    expect(ipBuckets('not an ip')).toEqual({ host: 'unknown', net: 'unknown' });
  });

  it('address rotation inside one IPv6 /64 is one client: 12 sessions per hour, then 429 with Retry-After; refusals consume nothing', async () => {
    const p48 = v6net();
    for (let i = 1; i <= 12; i++) expect((await session(`${p48}:1::${i.toString(16)}`)).status).toBe(201);
    const refused = await session(`${p48}:1:ffff:ffff:ffff:fffe`);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(3600);
    // another /64 of the same /48 is another client
    expect((await session(`${p48}:2::1`)).status).toBe(201);
    // the refused request did not count against the network or global windows
    const counts = await sql<{ key: string; count: number }>(live(), "SELECT key, count FROM counters WHERE key LIKE 'rl:sess:%'");
    expect(counts.find((c) => c.key === 'rl:sess:global')!.count).toBe(13);
  });

  it('one IPv6 /48 or IPv4 /24 cannot take more than 60 sessions per hour of the global 600', async () => {
    const p48 = v6net();
    for (let s = 1; s <= 5; s++) for (let i = 1; i <= 12; i++) expect((await session(`${p48}:${s.toString(16)}::${i}`)).status).toBe(201);
    expect((await session(`${p48}:6::1`)).status).toBe(429); // a fresh /64, but the /48 is spent
    expect((await session(`${v6net()}:1::1`)).status).toBe(201); // other networks are unaffected
    const p24 = v4net();
    for (let i = 1; i <= 12; i++) expect((await session(`${p24}.9`)).status).toBe(201);
    expect((await session(`${p24}.9`)).status).toBe(429);
    expect((await session(`${p24}.10`)).status).toBe(201);
  });
});

describe('keyed client hash and IP data minimisation (SECURITY-9)', () => {
  it('stores only an HMAC of the client bucket under a random daily pepper kept in the Durable Object; rotation unlinks', async () => {
    const ip = `${v4net()}.33`;
    const s1 = await session(ip);
    const id1 = await sessionIdFor(s1.token!);
    const [row] = await sql<{ ip_hash: string }>(live(), 'SELECT ip_hash FROM sessions WHERE id = ?', id1);
    const [meta] = await sql<{ value: string }>(live(), "SELECT value FROM meta WHERE key = 'ip_pepper'");
    const pepper = JSON.parse(meta!.value) as { day: string; key: string };
    expect(pepper.day).toBe(new Date().toISOString().slice(0, 10));
    const k = await crypto.subtle.importKey('raw', base64UrlDecode(pepper.key) as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(`sentinel-client-bucket:host:v4:${ip}`)))).slice(0, 32);
    expect(row!.ip_hash).toBe(mac);
    // not the old unkeyed, enumerable construction
    expect(row!.ip_hash).not.toBe((await sha256Hex(`sentinel-ip:${pepper.day}:${ip}`)).slice(0, 32));
    // the raw address is stored nowhere
    for (const t of ['sessions', 'counters', 'meta']) {
      const dump = JSON.stringify(await sql(live(), `SELECT * FROM ${t}`));
      expect(dump).not.toContain(ip);
    }
    // a new UTC day replaces the pepper: the same address gets an unlinkable hash
    await sql(live(), "UPDATE meta SET value = ? WHERE key = 'ip_pepper'", JSON.stringify({ day: '2000-01-01', key: pepper.key }));
    const s2 = await session(ip);
    const [row2] = await sql<{ ip_hash: string }>(live(), 'SELECT ip_hash FROM sessions WHERE id = ?', await sessionIdFor(s2.token!));
    expect(row2!.ip_hash).not.toBe(row!.ip_hash);
    const [meta2] = await sql<{ value: string }>(live(), "SELECT value FROM meta WHERE key = 'ip_pepper'");
    expect(JSON.parse(meta2!.value).key).not.toBe(pepper.key);
  });
});

describe('watch slots per client and Challenge Lab capacity (SECURITY-2)', () => {
  it('live: one client (all of its sessions) holds at most 3 active watches', async () => {
    const ip = `${v4net()}.40`;
    const a = await token(ip);
    const b = await token(ip);
    expect((await startWatch(a)).status).toBe(201);
    expect((await startWatch(a)).status).toBe(201);
    expect((await startWatch(b)).status).toBe(201);
    const r = await startWatch(b);
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: { code: string; message: string } }).error).toMatchObject({ code: 'QUOTA_EXCEEDED', message: expect.stringContaining('client address') });
    expect((await startWatch(await token(`${v4net()}.41`))).status).toBe(201); // another client is unaffected
  });

  it('replay: at most 4 Challenge Lab watches per client, whatever the number of sessions', async () => {
    const ip = `${v6net()}:7::1`;
    const [a, b, c] = [await token(ip), await token(ip), await token(ip)];
    for (const t of [a, a, b, b]) expect((await startWatch(t, true)).status).toBe(201);
    expect((await startWatch(c, true)).status).toBe(429);
  });

  it('the Challenge Lab has its own capacity: a full live service does not block it, and replay is capped at 40', async () => {
    const fill = async (stub: DurableObjectStub, count: number) => {
      const now = Date.now();
      for (let i = 0; i < count; i++) {
        await sql(stub, "INSERT INTO watches (id, principal, subject_key, intent, intent_hash, mint, lifecycle, created_at, expires_at, next_check_at) VALUES (?, 'ses_filler', ?, '{}', 'x', ?, 'ACTIVE', ?, ?, NULL)",
          `wch_fill_${i}_aaaaaaaaaaaaaaaa`, `ses_filler|${i}`, MINT, now, now + HOUR);
      }
    };
    const clear = (stub: DurableObjectStub) => sql(stub, "DELETE FROM watches WHERE principal = 'ses_filler'");
    try {
      await fill(live(), 10);
      const t = await token(`${v4net()}.50`);
      const lr = await startWatch(t);
      expect(lr.status).toBe(429);
      expect(((await lr.json()) as { error: { message: string } }).error.message).toContain('global');
      expect((await startWatch(t, true)).status).toBe(201); // replay capacity is untouched by live watches
      await fill(replay(), 39); // 39 fillers + the watch above = 40
      expect((await startWatch(await token(`${v4net()}.51`), true)).status).toBe(429);
    } finally {
      await clear(live());
      await clear(replay());
    }
  });
});

describe('per-client budget shares (SECURITY-3)', () => {
  const caps = { restMinute: 60, restDaily: 5000, rpcMinute: 120, aiDaily: 50, wsDailyMessages: 20_000 };
  it('one client gets at most 20 % of the daily AI cap; the last 20 % is kept for clients that have used (almost) none', async () => {
    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`ops-test-budget-${Date.now()}`));
    await runInDurableObject(stub, async (_i, state) => {
      const T = Date.UTC(2026, 11, 2, 12, 0, 0);
      const b = new SqlBudget(new Db(state.storage.sql, state.storage), caps, () => T, () => null);
      const take = async (bucket: string, k: number) => { let ok = 0; for (let i = 0; i < k; i++) if ((await b.forBucket(bucket).reserve('WORKERS_AI', 1, 'interactive')).ok) ok++; return ok; };
      expect(await take('a', 11)).toBe(10); // share = 10 of 50
      expect(await b.forBucket('a').reserve('WORKERS_AI', 1, 'interactive')).toEqual({ ok: false, reason: 'DAILY_CAP' });
      for (const k of ['b', 'c', 'd']) expect(await take(k, 10)).toBe(10); // 40 used = 80 %
      expect(await take('e', 10)).toBe(4); // a newcomer may dip into the reserve for its first 4 units only
      expect(await take('f', 10)).toBe(4);
      expect(await take('g', 10)).toBe(2); // the global cap (50) still bounds everything
      expect(b.usage().aiDailyUsed).toBe(50);
      expect(await take('a', 1)).toBe(0);
      // REST: one client may use at most half of a minute's cap
      let ok = 0;
      for (let i = 0; i < 40; i++) if ((await b.forBucket('g').reserve('COINGECKO_REST', 1, 'interactive')).ok) ok++;
      expect(ok).toBe(30);
      expect((await b.forBucket('h').reserve('COINGECKO_REST', 1, 'interactive')).ok).toBe(true);
    });
  });

  it('an exhausted client share degrades only that client: REVIEW with BUDGET_DENIED call records, never ALLOW', async () => {
    const heavy = await token(`${v4net()}.60`);
    const [row] = await sql<{ ip_hash: string }>(live(), 'SELECT ip_hash FROM sessions WHERE id = ?', await sessionIdFor(heavy));
    await sql(live(), 'INSERT OR REPLACE INTO counters (key, window_start, count) VALUES (?, ?, ?)', `share:COINGECKO_REST:day:${row!.ip_hash}`, windowStart(Date.now(), DAY), 1000);
    const a = ((await (await call('/api/v1/assessments', jsonInit('POST', intent(), heavy))).json()) as { assessment: Assessment }).assessment;
    expect(a.decision).not.toBe('ALLOW');
    const cg = a.providerCalls.filter((c) => c.provider === 'COINGECKO_REST');
    expect(cg.length).toBeGreaterThan(0);
    expect(cg.every((c) => c.outcome === 'BUDGET_DENIED')).toBe(true);
    const other = ((await (await call('/api/v1/assessments', jsonInit('POST', intent(), await token(`${v4net()}.61`)))).json()) as { assessment: Assessment }).assessment;
    expect(other.providerCalls.some((c) => c.provider === 'COINGECKO_REST' && c.outcome === 'OK')).toBe(true);
    expect(other.decision).toBe('ALLOW');
  });

  it('the session response states the per-client limits', async () => {
    const s = await session(`${v4net()}.62`);
    expect(s.body.limits).toMatchObject({ maxActiveWatchesPerClient: 3, aiDailyUnitsPerClient: 10, coingeckoDailyCallsPerClient: 1000, sessionTtlSec: 3600 });
  });
});

describe('demo catalog uses the hardened HTTP helper (SECURITY-4)', () => {
  it('selects the live long-tail sample through requestJson and records an OK call (no false NETWORK_ERROR)', async () => {
    const before = ((await (await call('/api/v1/health')).json()) as { budget: { restDailyUsed: number } }).budget.restDailyUsed;
    const r = await call('/api/v1/demo/mints');
    expect(r.status).toBe(200);
    const { mints } = (await r.json()) as { mints: Array<{ mint: string; label: string; selection: string }> };
    expect(mints.map((m) => m.mint)).toEqual([MINT, LONGTAIL]);
    expect(mints[1]!.selection).not.toContain('<b>'); // the untrusted pool name is never echoed
    const [h] = await sql<{ last_outcome: string }>(live(), "SELECT last_outcome FROM provider_health WHERE provider = 'COINGECKO_REST'");
    expect(h!.last_outcome).toBe('OK');
    const after = ((await (await call('/api/v1/health')).json()) as { budget: { restDailyUsed: number } }).budget.restDailyUsed;
    expect(after).toBe(before + 1);
  });

  it('a redirect is refused without a throw: no sample, an HTTP_ERROR record, never followed', async () => {
    await scenario({ scenario: 'trending_redirect' });
    const r = await call('/api/v1/demo/mints');
    expect(r.status).toBe(200);
    expect(((await r.json()) as { mints: unknown[] }).mints).toHaveLength(1);
    const [h] = await sql<{ last_outcome: string }>(live(), "SELECT last_outcome FROM provider_health WHERE provider = 'COINGECKO_REST'");
    expect(h!.last_outcome).toBe('HTTP_ERROR');
    const calls = ((await (await fetch('https://fake-control.test/calls')).json()) as { calls: string[] }).calls;
    expect(calls.some((c) => c.includes('example.invalid'))).toBe(false);
  });
});

describe('admin token charset (SECURITY-5)', () => {
  const req = (h?: string) => new Request(`${ORIGIN}/api/v1/admin/kill-switch`, { method: 'POST', headers: h ? { authorization: h } : {} });
  it('accepts any printable-ASCII token of 24..512 characters (e.g. base64 with + / =), compared as digests', async () => {
    const secret = 'not-real+/=Admin~Token!@#$%^&*()_[]{}0123';
    expect(ADMIN_TOKEN_RE.test(secret)).toBe(true);
    expect(await adminAuthorized(req(`Bearer ${secret}`), secret)).toBe(true);
    expect(await adminAuthorized(req(`Bearer ${secret}x`), secret)).toBe(false);
    expect(await adminAuthorized(req(`Bearer ${secret.slice(0, -1)}`), secret)).toBe(false);
    expect(await adminAuthorized(req(), secret)).toBe(false);
    expect(await adminAuthorized(req(`Basic ${secret}`), secret)).toBe(false);
  });
  it('an unset, short or non-printable secret disables admin', async () => {
    for (const bad of [undefined, '', 'not-real-short', 'not real but long enough 1234567890', 'not-real-é-token-0123456789abcd']) {
      // even a request presenting a well-formed bearer is refused: the secret itself is unusable
      expect(await adminAuthorized(req('Bearer not-real-token-but-well-formed-0123'), bad)).toBe(false);
      if (bad && /^[\x21-\x7e]+$/.test(bad)) expect(await adminAuthorized(req(`Bearer ${bad}`), bad)).toBe(false);
    }
  });
});

describe('live signing-key rotation (SECURITY-6)', () => {
  it('a provisioned key that differs from the stored one rotates: the old key is retiring with an overlap, wiped, and still published', async () => {
    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`ops-test-keys-${Date.now()}`));
    await runInDurableObject(stub, async (_i, state) => {
      const db = new Db(state.storage.sql, state.storage);
      const T = Date.now();
      const k0 = await new KeyRing(db, 'live', undefined).signingKey(T); // Durable-Object-generated key (hosted today)
      const old = await signReceipt(await payloadFor(k0.kid, T), k0);
      const { privateJwk } = await generateSigningKey('live', T);
      const secret = JSON.stringify(privateJwk);
      const ring = new KeyRing(db, 'live', secret); // operator sets SENTINEL_SIGNING_KEY; the Worker redeploys
      const k1 = await ring.signingKey(T + 1000);
      expect(k1.kid).not.toBe(k0.kid);
      expect(k1.publicX).toBe(privateJwk.x);
      const rows = state.storage.sql.exec<{ kid: string; status: string; not_after: number; private_jwk: string }>('SELECT kid, status, not_after, private_jwk FROM keys ORDER BY created_at').toArray();
      expect(rows.map((r) => [r.kid, r.status])).toEqual([[k0.kid, 'retiring'], [k1.kid, 'active']]);
      expect(rows[0]!.not_after).toBeLessThanOrEqual(T + 1000 + ROTATION_OVERLAP_MS);
      expect(rows[0]!.private_jwk).toBe(''); // the retired private half is deleted
      const ks = await ring.keyset(ORIGIN, T + 2000);
      expect(parseLiveKeySet(ks, ORIGIN)!.get(k0.kid)!.status).toBe('retiring');
      // a receipt the old key signed before the rotation verifies during the overlap, not after it
      expect((await verifyReceiptSignature(old, ks, T + 2000)).ok).toBe(true);
      expect((await verifyReceiptSignature(old, ks, T + 1000 + ROTATION_OVERLAP_MS + 1)).ok).toBe(false);
      // a restart with the same secret changes nothing
      expect((await new KeyRing(db, 'live', secret).signingKey(T + 3000)).kid).toBe(k1.kid);
      expect(state.storage.sql.exec('SELECT kid FROM keys').toArray()).toHaveLength(2);
      // a provisioned key that the keyset lists as revoked is refused (fail closed, no signing)
      state.storage.sql.exec("UPDATE keys SET status = 'revoked' WHERE kid = ?", k1.kid);
      await expect(new KeyRing(db, 'live', secret).signingKey(T + 4000)).rejects.toThrow(/revoked/);
    });
  });

  it('a Durable-Object-generated key is replaced before its notAfter (never signs past it)', async () => {
    const stub = env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(`ops-test-keys-exp-${Date.now()}`));
    await runInDurableObject(stub, async (_i, state) => {
      const db = new Db(state.storage.sql, state.storage);
      const T = Date.now();
      const k0 = await new KeyRing(db, 'replay', undefined).signingKey(T);
      state.storage.sql.exec('UPDATE keys SET not_after = ? WHERE kid = ?', T + DAY, k0.kid);
      const k1 = await new KeyRing(db, 'replay', undefined).signingKey(T + 1000);
      expect(k1.kid).not.toBe(k0.kid);
      const st = state.storage.sql.exec<{ kid: string; status: string }>('SELECT kid, status FROM keys ORDER BY created_at').toArray();
      expect(st.map((r) => r.status)).toEqual(['retiring', 'active']);
    });
  });
});

async function payloadFor(kid: string, now: number): Promise<ReceiptPayload> {
  return {
    version: 1, receiptId: 'rcpt_rotationtest000000', issuer: ORIGIN, audience: 'sentinel-consumer-v1', environment: 'live',
    intentHash: await sha256Hex('intent (synthetic)'), policyHash: await sha256Hex('policy (synthetic)'), evidenceDigest: await sha256Hex('evidence (synthetic)'),
    revision: 1, decision: 'REVIEW', issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30_000).toISOString(), kid, alg: 'Ed25519',
  } as ReceiptPayload;
}

describe('retention purge from the Durable Object alarm (SECURITY-10, CLAIMS-10, SECURITY-9)', () => {
  it('deletes assessments, receipts, idempotency, finished watches, events, orphan subjects, old sessions, stream rows and ended counters', async () => {
    const t = await token(`${v4net()}.70`);
    const fresh = ((await (await call('/api/v1/assessments', jsonInit('POST', intent(), t))).json()) as { assessment: Assessment }).assessment;
    const now = Date.now();
    const old = now - RETENTION_MS - HOUR;
    const stub = live();
    await runInDurableObject(stub, (_i, state) => {
      const x = (q: string, ...b: SqlStorageValue[]) => state.storage.sql.exec(q, ...b);
      x("INSERT INTO assessments (id, principal, created_at, subject_key, revision, decision, watch_id, body) VALUES ('asm_purge_old_000000000', 'ses_old', ?, 'ses_old|x', 1, 'REVIEW', NULL, '{}')", old);
      x("INSERT INTO receipts (id, subject_key, revision, decision, issued_at, expires_at, policy_hash, payload, signature) VALUES ('rcpt_purge_old_00000000', 'ses_old|x', 1, 'REVIEW', ?, ?, 'p', '{}', 's')", old, old + 30_000);
      x("INSERT INTO subjects (subject_key, principal, intent_hash, revision, current_receipt_id) VALUES ('ses_old|x', 'ses_old', 'x', 1, 'rcpt_purge_old_00000000')");
      x("INSERT INTO idempotency (principal, request_id, intent_hash, assessment_id, created_at) VALUES ('ses_old', 'req_old_00000000', 'x', 'asm_purge_old_000000000', ?)", old);
      x("INSERT INTO watches (id, principal, subject_key, intent, intent_hash, mint, lifecycle, created_at, expires_at, stopped_at) VALUES ('wch_purge_old_000000000', 'ses_old', 'ses_old|x', '{}', 'x', ?, 'STOPPED', ?, ?, ?)", MINT, old - HOUR, old, old - 1);
      x("INSERT INTO watch_owners (watch_id, bucket) VALUES ('wch_purge_old_000000000', 'ses:ses_old')");
      x("INSERT INTO events (watch_id, type, at, revision, data) VALUES ('wch_purge_old_000000000', 'WATCH_STOPPED', ?, 1, '{}')", old);
      x("INSERT INTO sessions (id, created_at, expires_at, ip_hash) VALUES ('ses_purge_old', ?, ?, '00000000000000000000000000000000')", now - 3 * DAY, now - 2 * DAY);
      x("INSERT OR REPLACE INTO stream_obs (mint, price, pool, observed_at, received_at, reserve) VALUES ('PurgeTestMint1111111111111111111111111111', '1', NULL, ?, ?, NULL)", now - 2 * DAY, now - 2 * DAY);
      x("INSERT OR REPLACE INTO counters (key, window_start, count) VALUES ('rl:sess:ip:purgeold', ?, 3), ('share:WORKERS_AI:day:purgeold', ?, 3), ('share:COINGECKO_REST:minute:purgeold', ?, 3), ('budget:ai:day', ?, 1)",
        windowStart(now, HOUR) - HOUR, windowStart(now, DAY) - DAY, windowStart(now, MINUTE) - MINUTE, windowStart(now, DAY));
      x("INSERT OR REPLACE INTO meta (key, value) VALUES ('next_purge_at', '1')");
    });
    // an alarm is pending because data is retained (scheduled by the assessment)
    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).not.toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const ids = async (q: string) => (await sql<{ id: string }>(stub, q)).map((r) => r.id);
    expect(await ids("SELECT id FROM assessments WHERE id LIKE 'asm_purge_old%'")).toEqual([]);
    expect(await ids("SELECT id FROM receipts WHERE id LIKE 'rcpt_purge_old%'")).toEqual([]);
    expect(await ids("SELECT subject_key AS id FROM subjects WHERE subject_key = 'ses_old|x'")).toEqual([]);
    expect(await ids("SELECT request_id AS id FROM idempotency WHERE principal = 'ses_old'")).toEqual([]);
    expect(await ids("SELECT id FROM watches WHERE id = 'wch_purge_old_000000000'")).toEqual([]);
    expect(await ids("SELECT watch_id AS id FROM watch_owners WHERE watch_id = 'wch_purge_old_000000000'")).toEqual([]);
    expect(await ids("SELECT CAST(seq AS TEXT) AS id FROM events WHERE watch_id = 'wch_purge_old_000000000'")).toEqual([]);
    expect(await ids("SELECT id FROM sessions WHERE id = 'ses_purge_old'")).toEqual([]);
    expect(await ids("SELECT mint AS id FROM stream_obs WHERE mint = 'PurgeTestMint1111111111111111111111111111'")).toEqual([]);
    expect((await ids("SELECT key AS id FROM counters WHERE key LIKE '%purgeold' OR key = 'budget:ai:day'")).sort()).toEqual(['budget:ai:day']);
    // recent data is kept, and the next purge is scheduled
    expect(await ids(`SELECT id FROM assessments WHERE id = '${fresh.assessmentId}'`)).toEqual([fresh.assessmentId]);
    expect((await call(`/api/v1/receipts/${fresh.receipt.payload.receiptId}/status`)).status).toBe(200);
    const [next] = await sql<{ value: string }>(stub, "SELECT value FROM meta WHERE key = 'next_purge_at'");
    expect(Number(next!.value)).toBeGreaterThan(now);
    expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).not.toBeNull();
  });
});

async function readSse(r: Response, ms = 8000): Promise<string> {
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let text = '';
  const until = Date.now() + ms;
  try {
    while (Date.now() < until && !/\nid: \d+\n/.test(text)) {
      const chunk = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((res) => setTimeout(() => res({ done: true, value: undefined }), Math.max(1, until - Date.now())))]);
      if (chunk.done) break;
      text += dec.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return text;
}
const firstId = (text: string) => Number(/(?:^|\n)id: (\d+)\n/.exec(text)?.[1] ?? NaN);

describe('SSE resume and errors (HOSTED-2, HOSTED-6)', () => {
  it('resumes after ?after=<seq>; Last-Event-ID wins when both are sent', async () => {
    const t = await token(`${v4net()}.80`);
    const r = await startWatch(t, true);
    const { watch } = (await r.json()) as { watch: { watchId: string } };
    const g = (await (await call(`/api/v1/replay/watches/${watch.watchId}`, auth(t))).json()) as { events: Array<{ seq: number }> };
    const seqs = g.events.map((e) => e.seq);
    expect(seqs.length).toBeGreaterThanOrEqual(3);
    const viaAfter = await readSse(await call(`/api/v1/replay/watches/${watch.watchId}/events?after=${seqs[0]}`, auth(t)));
    expect(firstId(viaAfter)).toBe(seqs[1]);
    const both = await readSse(await call(`/api/v1/replay/watches/${watch.watchId}/events?after=${seqs[0]}`, auth(t, { 'last-event-id': String(seqs[1]) })));
    expect(firstId(both)).toBe(seqs[2]);
    const fromStart = await readSse(await call(`/api/v1/replay/watches/${watch.watchId}/events`, auth(t)));
    expect(firstId(fromStart)).toBe(seqs[0]);
  });

  it('unknown or malformed watch ids on the SSE routes get the REST error envelope with cache-control: no-store', async () => {
    const t = await token(`${v4net()}.81`);
    for (const path of ['/api/v1/watches/abcdefgh/events', '/api/v1/replay/watches/abcdefgh/events', '/api/v1/watches/wch_AAAAAAAAAAAAAAAAAAAA/events']) {
      const r = await call(path, auth(t));
      expect(r.status, path).toBe(404);
      expect(r.headers.get('content-type')).toMatch(/^application\/json/);
      expect(r.headers.get('cache-control')).toBe('no-store');
      const body = (await r.json()) as { error: Record<string, unknown> };
      expect(Object.keys(body.error).sort()).toEqual(['code', 'message', 'requestId', 'retryable']);
      expect(body.error).toMatchObject({ code: 'NOT_FOUND', requestId: r.headers.get('x-request-id'), retryable: false });
    }
  });
});

describe('one stream state everywhere (HOSTED-5)', () => {
  it('with the WebSocket switched off, health, /api/v1/stream/status and watches all say DISABLED', async () => {
    const h = (await (await call('/api/v1/health')).json()) as { providers: { coingeckoWs: { state: string } } };
    expect(h.providers.coingeckoWs.state).toBe('DISABLED');
    const s = (await (await call('/api/v1/stream/status')).json()) as { stream: { state: string } };
    expect(s.stream.state).toBe('DISABLED');
    const t = await token(`${v4net()}.90`);
    const r = await startWatch(t);
    expect(((await r.json()) as { watch: { stream: string } }).watch.stream).toBe('DISABLED');
  });
});

describe('REST conformance (HOSTED-7, HOSTED-8)', () => {
  const post = (body: BodyInit | null, ct?: string) => call('/api/v1/sessions', { method: 'POST', body, headers: { 'cf-connecting-ip': `${v4net()}.100`, ...(ct ? { 'content-type': ct } : {}) } });
  it('POST /api/v1/sessions takes no body or exactly {}; unknown fields are rejected, chunked bodies included', async () => {
    expect((await post(null)).status).toBe(201);
    expect((await post('{}', 'application/json')).status).toBe(201);
    expect((await post(' { } ', 'application/json')).status).toBe(201);
    const extra = await post('{"email":"x@example.invalid"}', 'application/json');
    expect(extra.status).toBe(400);
    expect(((await extra.json()) as { error: { code: string } }).error.code).toBe('INVALID_REQUEST');
    expect((await post('[]', 'application/json')).status).toBe(400);
    expect((await post('x', 'text/plain')).status).toBe(415);
    expect((await post(`{"pad":"${'x'.repeat(80)}"}`, 'application/json')).status).toBe(413);
    const chunked = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"a":')); c.enqueue(new TextEncoder().encode('1}')); c.close(); } });
    expect((await post(chunked, 'application/json')).status).toBe(400);
  });

  it('405 carries Allow; HEAD answers GET routes without a body (not the SSE stream); OPTIONS answers 204 with Allow and no CORS', async () => {
    const cases: Array<[string, string, string]> = [
      ['DELETE', '/api/v1/health', 'GET, HEAD, OPTIONS'],
      ['GET', '/api/v1/sessions', 'POST, OPTIONS'],
      ['PUT', '/api/v1/watches/wch_AAAAAAAAAAAAAAAAAAAA', 'GET, HEAD, DELETE, OPTIONS'],
      ['HEAD', '/api/v1/watches/wch_AAAAAAAAAAAAAAAAAAAA/events', 'GET, OPTIONS'],
      ['DELETE', '/.well-known/sentinel-keys.json', 'GET, HEAD, OPTIONS'],
    ];
    for (const [method, path, allow] of cases) {
      const r = await call(path, { method });
      expect(r.status, `${method} ${path}`).toBe(405);
      expect(r.headers.get('allow')).toBe(allow);
    }
    const head = await call('/api/v1/health', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await head.text()).toBe('');
    const opt = await call('/api/v1/assessments', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(opt.status).toBe(204);
    expect(opt.headers.get('allow')).toBe('POST, OPTIONS');
    let cors = false; opt.headers.forEach((_v, k) => { if (k.startsWith("access-control-")) cors = true; }); expect(cors).toBe(false);
  });

  it('GET /api/v1/ready is 200 when live assessments are accepted and 503 while the kill switch is on', async () => {
    const ok = await call('/api/v1/ready');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ ready: true, reasons: [] });
    await sql(live(), "INSERT OR REPLACE INTO meta (key, value) VALUES ('kill_switch', '1')");
    const off = await call('/api/v1/ready');
    expect(off.status).toBe(503);
    expect(off.headers.get('cache-control')).toBe('no-store');
    expect(await off.json()).toMatchObject({ ready: false, reasons: ['KILL_SWITCH'] });
  });

  it('the documented public endpoints exist: stream status and verifier info', async () => {
    expect((await call('/api/v1/stream/status')).status).toBe(200);
    const v = (await (await call('/.well-known/sentinel-verifier.json')).json()) as Record<string, unknown>;
    expect(Object.keys(v).sort()).toEqual(['audience', 'issuer', 'keysetPath', 'maxTtlSec', 'policyHash']);
  });
});

describe('receipt status binds the signed payload (MISSED security item)', () => {
  it('status.payloadHash = SHA-256(JCS(payload)); a receipt re-signed with the real live key for another intent is refused', async () => {
    const t = await token(`${v4net()}.110`);
    const i = intent();
    const a = ((await (await call('/api/v1/assessments', jsonInit('POST', i, t))).json()) as { assessment: Assessment }).assessment;
    expect(a.decision).toBe('ALLOW');
    const st = (await (await call(`/api/v1/receipts/${a.receipt.payload.receiptId}/status`)).json()) as ReceiptStatus;
    expect(st.payloadHash).toBe(await sha256Hex(canonicalize(a.receipt.payload)));
    // Simulate a stolen live signing key (read from Durable Object storage) and forge a receipt for another intent under
    // the genuine, CURRENT receipt id.
    const [k] = await sql<{ kid: string; private_jwk: string; created_at: number }>(live(), 'SELECT kid, private_jwk, created_at FROM keys WHERE kid = ?', a.receipt.payload.kid);
    const stolen = await importSigningKey(JSON.parse(k!.private_jwk) as JsonWebKey, k!.kid, 'live', new Date(k!.created_at).toISOString());
    const other = normalizeIntent({ ...i, mint: 'So11111111111111111111111111111111111111112', usdNotional: '100000' } as never);
    const forged = await signReceipt({ ...a.receipt.payload, intentHash: await intentHash(other) }, stolen);
    const cfg = {
      issuer: ORIGIN, audience: 'sentinel-consumer-v1', keysetUrl: `${ORIGIN}/.well-known/sentinel-keys.json`,
      statusUrl: (id: string) => `${ORIGIN}/api/v1/receipts/${id}/status`, fetch: ((u: string, init?: RequestInit) => SELF.fetch(u, init)) as never,
      clock: { now: () => Date.now() }, expectedPolicyHash: a.policy.hash, maxTtlSec: 60,
    };
    const genuine = await verifyForAction(a.receipt, normalizeIntent(i as never), cfg);
    expect(genuine).toMatchObject({ proceed: true, refusals: [] });
    const res = await verifyForAction(forged, other, cfg);
    expect(res.proceed).toBe(false);
    expect(res.refusals).toEqual(['STATUS_NOT_CURRENT']);
  });
});
