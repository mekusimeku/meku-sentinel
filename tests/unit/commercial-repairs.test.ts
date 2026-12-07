/**
 * UNIT tests (environment: Node, in-memory SQLite, fake fetch; no network).
 * Covers commercial-convergence repairs:
 *  - Repair 1: provider_health.last_core_failure_at separation + fallback RPC 403/429 negative-cache cooldown
 *  - Repair 3: SENTINEL_ACCESS_ENDS_AT="none" parsing + partner API key storage/auth hygiene
 * Placeholders only: no real keys or literal 43-char session/API key tokens appear in this file.
 */
import { describe, expect, it } from 'vitest';
import { fixedClock, SOLANA_MAINNET_GENESIS_HASH, type FetchLike } from '@sentinel/contracts';
import { collectMandatoryEvidence, RPC_FALLBACK_COOLDOWN_MS } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1 } from '@sentinel/policy';
import { SqlBudget } from '../../apps/worker/src/budget';
import { settings, type Env } from '../../apps/worker/src/env';
import { API_KEY_AUDIT_RETENTION_MS, MAX_API_KEYS, apiKeyIdFor, createApiKey, listApiKeys, newApiKeyToken } from '../../apps/worker/src/api-keys';
import { purgeExpired } from '../../apps/worker/src/retention';
import { authenticateToken, bucketOf, extractCredential, networkOf } from '../../apps/worker/src/sessions';
import { baseWorld, fakeEnv, RPC_URL } from '../../packages/evidence/test/fixtures/world';
import { memoryDb, MINT, NOW_MS } from './worker-harness';

const CAPS = { restMinute: 1_000, restDaily: 100_000, rpcMinute: 1_000, aiDaily: 50, wsDailyMessages: 1_000 };
const FALLBACKS: Record<string, number> = { 'fb1.fixture.invalid': 429, 'fb2.fixture.invalid': 429, 'fb3.fixture.invalid': 403 };
const FALLBACK_URLS = Object.keys(FALLBACKS).map((h) => `https://${h}/`);

describe('Repair 1: RPC core failure separation & fallback 403/429 cooldown', () => {
  it('heavy getTokenLargestAccounts timeout + fallback 429/403 bumps last_failure_at without bumping last_core_failure_at', async () => {
    const db = memoryDb();
    let now = NOW_MS;
    const budget = new SqlBudget(db, CAPS, () => now, () => null);
    const f = fakeEnv(baseWorld());
    const fallbackHits: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      const host = new URL(url).hostname;
      if (host in FALLBACKS) {
        fallbackHits.push(host);
        return new Response('refused', { status: FALLBACKS[host] });
      }
      if (url.startsWith(RPC_URL) && (JSON.parse(String(init?.body)) as { method: string }).method === 'getTokenLargestAccounts') {
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
      }
      return f.fetch(url, init);
    };
    const cooldown = new Map<string, number>();
    const clock = { now: () => now };
    const run = () =>
      collectMandatoryEvidence(
        {
          ...f.deps({ fetch, limits: { timeoutMs: 120 }, solana: { rpcUrl: RPC_URL, fallbackRpcUrls: FALLBACK_URLS, fallbackCooldown: cooldown } }),
          clock,
          budget,
        },
        MINT,
        DEMO_CONSERVATIVE_V1,
      );

    // Run 1: fallbacks are probed once and cached in cooldown; primary core reads succeed.
    const b1 = await run();
    expect(b1.evidence.network.status).toBe('OK');
    expect(b1.evidence.mintAccount.status).toBe('OK');
    expect(b1.evidence.supplyCheck.status).toBe('OK');
    expect(b1.evidence.topAccounts.status).not.toBe('OK');
    expect(fallbackHits.sort()).toEqual(['fb1.fixture.invalid', 'fb2.fixture.invalid', 'fb3.fixture.invalid']);

    const ph = db.first<{ last_success_at: number | null; last_failure_at: number | null; last_core_failure_at: number | null }>(
      "SELECT last_success_at, last_failure_at, last_core_failure_at FROM provider_health WHERE provider = 'SOLANA_RPC'",
    );
    expect(ph?.last_success_at).toBe(NOW_MS);
    expect(ph?.last_failure_at).toBe(NOW_MS);
    expect(ph?.last_core_failure_at).toBeNull();
    expect(cooldown.size).toBe(3);

    // Run 2 (10 s later, within cooldown): ZERO fallback requests are sent.
    fallbackHits.length = 0;
    now += 10_000;
    const b2 = await run();
    expect(b2.evidence.network.status).toBe('OK');
    expect(b2.evidence.mintAccount.status).toBe('OK');
    expect(fallbackHits).toEqual([]);

    // Run 3 (after cooldown expires): fallbacks are probed again.
    now += RPC_FALLBACK_COOLDOWN_MS + 1;
    await run();
    expect(fallbackHits.sort()).toEqual(['fb1.fixture.invalid', 'fb2.fixture.invalid', 'fb3.fixture.invalid']);
  });

  it('genuine total 403/429 outage across all RPC endpoints DOES bump last_core_failure_at', async () => {
    const db = memoryDb();
    let now = NOW_MS;
    const budget = new SqlBudget(db, CAPS, () => now, () => null);
    const f = fakeEnv(baseWorld());
    // Seed an earlier success so we verify last_core_failure_at overtakes last_success_at
    budget.report('SOLANA_RPC', 'OK', 200);
    now += 5_000;
    const fetch: FetchLike = async (url, init) => {
      const host = new URL(url).hostname;
      if (host === new URL(RPC_URL).hostname) return new Response('forbidden', { status: 403 });
      if (host in FALLBACKS) return new Response('refused', { status: FALLBACKS[host] });
      return f.fetch(url, init);
    };
    const b = await collectMandatoryEvidence(
      {
        ...f.deps({ fetch, limits: { timeoutMs: 120 }, solana: { rpcUrl: RPC_URL, fallbackRpcUrls: FALLBACK_URLS } }),
        clock: fixedClock(now),
        budget,
      },
      MINT,
      DEMO_CONSERVATIVE_V1,
    );
    expect(b.evidence.network.status).not.toBe('OK');
    expect(b.evidence.mintAccount.status).toBe('ERROR');
    const ph = db.first<{ last_success_at: number | null; last_core_failure_at: number | null }>(
      "SELECT last_success_at, last_core_failure_at FROM provider_health WHERE provider = 'SOLANA_RPC'",
    );
    expect(ph?.last_success_at).toBe(NOW_MS);
    expect(ph?.last_core_failure_at).toBe(NOW_MS + 5_000);
  });

  it('primary 503 outage bumps last_core_failure_at and opens circuit after 3 failures', () => {
    const db = memoryDb();
    let now = NOW_MS;
    const budget = new SqlBudget(db, CAPS, () => now, () => null);
    budget.report('SOLANA_RPC', 'OK', 200);
    now += 1_000;
    for (let i = 0; i < 3; i++) budget.report('SOLANA_RPC', 'HTTP_ERROR', 503);
    const ph = db.first<{ last_success_at: number | null; last_core_failure_at: number | null }>(
      "SELECT last_success_at, last_core_failure_at FROM provider_health WHERE provider = 'SOLANA_RPC'",
    );
    expect(ph?.last_core_failure_at).toBe(NOW_MS + 1_000);
    const c = db.first<{ open_until: number; reason: string | null }>("SELECT open_until, reason FROM circuits WHERE provider = 'SOLANA_RPC'");
    expect(c?.open_until).toBe(now + 30_000);
    expect(c?.reason).toBe('SUSTAINED_FAILURE');
  });

  it('MEDIUM-2: non-core OK ({ health: false }) does NOT advance last_core_success_at or reset circuit failures', () => {
    const db = memoryDb();
    let now = NOW_MS;
    const budget = new SqlBudget(db, CAPS, () => now, () => null);
    budget.report('SOLANA_RPC', 'OK', 200);
    now += 1_000;
    budget.report('SOLANA_RPC', 'HTTP_ERROR', 503);
    now += 1_000;
    // Non-core heavy read succeeds later: must NOT mask the core failure or reset consecutive_failures
    budget.report('SOLANA_RPC', 'OK', 200, { health: false });
    const ph = db.first<{ last_success_at: number | null; last_core_success_at: number | null; last_core_failure_at: number | null }>(
      "SELECT last_success_at, last_core_success_at, last_core_failure_at FROM provider_health WHERE provider = 'SOLANA_RPC'",
    );
    expect(ph?.last_success_at).toBe(NOW_MS + 2_000);
    expect(ph?.last_core_success_at).toBe(NOW_MS);
    expect(ph?.last_core_failure_at).toBe(NOW_MS + 1_000);
    const c = db.first<{ consecutive_failures: number }>("SELECT consecutive_failures FROM circuits WHERE provider = 'SOLANA_RPC'");
    expect(c?.consecutive_failures).toBe(1);
  });

  it('MEDIUM-2: heavyOnly fallback prove failure does NOT mask a core getAccountInfo health failure on the same fallback', async () => {
    const db = memoryDb();
    let now = NOW_MS;
    const budget = new SqlBudget(db, CAPS, () => now, () => null);
    const f = fakeEnv(baseWorld());
    // Primary proves mainnet, fails getTokenLargestAccounts immediately, and fails getAccountInfo AFTER heavyOnly has probed fb1.
    // fb1 returns 503 on getGenesisHash. Even though heavyOnly probed fb1 first (exempt), core getAccountInfo must upgrade
    // the prove call so fb1's 503 is recorded in last_core_failure_at.
    let fbProbes = 0;
    let releaseAccount!: () => void;
    const accountGate = new Promise<void>((r) => { releaseAccount = r; });
    const fetch: FetchLike = async (url, init) => {
      const host = new URL(url).hostname;
      if (host === 'fb1.fixture.invalid') {
        fbProbes++;
        releaseAccount();
        return new Response('unavailable', { status: 503 });
      }
      if (url.startsWith(RPC_URL)) {
        const body = JSON.parse(String(init?.body)) as { method: string };
        if (body.method === 'getTokenLargestAccounts') return new Response('err', { status: 503 });
        if (body.method === 'getAccountInfo') {
          await accountGate;
          now += 500;
          return new Response('refused', { status: 403 });
        }
      }
      return f.fetch(url, init);
    };
    const b = await collectMandatoryEvidence(
      {
        ...f.deps({ fetch, limits: { maxRetries: 0 }, solana: { rpcUrl: RPC_URL, fallbackRpcUrls: ['https://fb1.fixture.invalid/'] } }),
        clock: { now: () => now },
        budget,
      },
      MINT,
      DEMO_CONSERVATIVE_V1,
    );
    expect(b.evidence.mintAccount.status).toBe('ERROR');
    expect(fbProbes).toBe(2); // 1 exempt heavyOnly probe + 1 upgraded core probe
    const ph = db.first<{ last_core_success_at: number | null; last_core_failure_at: number | null }>(
      "SELECT last_core_success_at, last_core_failure_at FROM provider_health WHERE provider = 'SOLANA_RPC'",
    );
    expect(ph?.last_core_failure_at).not.toBeNull();
    expect(ph!.last_core_failure_at!).toBeGreaterThanOrEqual(ph!.last_core_success_at!);
  });

  it('MEDIUM-2: when all fallbacks are cooled down, primary still retries transient 429 on getGenesisHash', async () => {
    const db = memoryDb();
    const now = NOW_MS;
    const budget = new SqlBudget(db, CAPS, () => now, () => null);
    const f = fakeEnv(baseWorld());
    const cooldown = new Map<string, number>(FALLBACK_URLS.map((u) => [u, now + RPC_FALLBACK_COOLDOWN_MS]));
    let primaryGenesisCalls = 0;
    let fallbackCalls = 0;
    const fetch: FetchLike = async (url, init) => {
      const host = new URL(url).hostname;
      if (host in FALLBACKS) {
        fallbackCalls++;
        return new Response('refused', { status: 403 });
      }
      if (url.startsWith(RPC_URL) && (JSON.parse(String(init?.body)) as { method: string }).method === 'getGenesisHash') {
        primaryGenesisCalls++;
        if (primaryGenesisCalls === 1) return new Response('rate limited', { status: 429 });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: SOLANA_MAINNET_GENESIS_HASH }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      return f.fetch(url, init);
    };
    const b = await collectMandatoryEvidence(
      {
        ...f.deps({ fetch, solana: { rpcUrl: RPC_URL, fallbackRpcUrls: FALLBACK_URLS, fallbackCooldown: cooldown } }),
        clock: fixedClock(now),
        budget,
      },
      MINT,
      DEMO_CONSERVATIVE_V1,
    );
    expect(fallbackCalls).toBe(0);
    expect(primaryGenesisCalls).toBe(2); // transient 429 retried on primary because no non-cooled-down fallback exists
    expect(b.evidence.network.status).toBe('OK');
    expect(b.evidence.mintAccount.status).toBe('OK');
  });
});

describe('Repair 3: SENTINEL_ACCESS_ENDS_AT="none", strict RFC3339, URL dedup, and partner API key invariants', () => {
  const baseEnv = {} as Env;
  const DEFAULT_CUTOFF = Date.parse('2026-12-31T23:59:59Z');

  it('LOW-1: supports explicit "none" and strict RFC3339 while failing safe on bare years like "9999" and invalid dates', () => {
    expect(settings(baseEnv, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: 'not-a-date' }, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: '9999' }, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: '2027-01-01' }, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: '2026-12-31T23:59:59Z' }, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: '2027-06-01T00:00:00Z' }, 'live').accessEndsAtMs).toBe(Date.parse('2027-06-01T00:00:00Z'));
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: 'none' }, 'live').accessEndsAtMs).toBeNull();
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: '  NONE  ' }, 'live').accessEndsAtMs).toBeNull();
  });

  it('LOW-3: deduplicates SOLANA_RPC_FALLBACK_URLS against SOLANA_RPC_URL and each other ignoring trailing slashes', () => {
    const s = settings(
      {
        ...baseEnv,
        SOLANA_RPC_URL: 'https://rpc-primary.example/',
        SOLANA_RPC_FALLBACK_URLS:
          'https://rpc-primary.example,https://fb-a.example/,https://fb-a.example,https://fb-b.example/v1/,https://fb-b.example/v1,https://fb-c.example',
      },
      'live',
    );
    expect(s.solanaRpcUrl).toBe('https://rpc-primary.example/');
    expect(s.solanaRpcFallbacks).toEqual(['https://fb-a.example/', 'https://fb-b.example/v1/', 'https://fb-c.example']);
  });

  it('LOW-2: MAX_API_KEYS counts active keys only and retention prunes old inactive keys without touching active keys', async () => {
    const db = memoryDb();
    // Seed MAX_API_KEYS soft-revoked historical keys — must NOT block creating a new active key
    for (let i = 0; i < MAX_API_KEYS; i++) {
      const id = `key_${i.toString(16).padStart(40, '0')}`;
      db.run(
        "INSERT INTO api_keys (id, prefix, label, scope, tier, created_at, expires_at, revoked_at, assessments_per_hour, max_watches) VALUES (?, 'sntk_000000', 'Old', 'full', 'partner', ?, NULL, ?, 120, 3)",
        id, NOW_MS - API_KEY_AUDIT_RETENTION_MS - 10_000, NOW_MS - API_KEY_AUDIT_RETENTION_MS - 1_000,
      );
    }
    const created = await createApiKey(db, { label: 'Fresh Active Key' }, NOW_MS);
    expect(created.key.active).toBe(true);

    // Also add one recently revoked key (< 90 d old) that should survive purgeExpired
    const recentRevokedId = `key_${'a'.repeat(40)}`;
    db.run(
      "INSERT INTO api_keys (id, prefix, label, scope, tier, created_at, expires_at, revoked_at, assessments_per_hour, max_watches) VALUES (?, 'sntk_aaaaaa', 'Recent', 'full', 'partner', ?, NULL, ?, 120, 3)",
      recentRevokedId, NOW_MS - 10_000, NOW_MS - 5_000,
    );

    purgeExpired(db, NOW_MS);
    const remaining = db.all<{ id: string }>('SELECT id FROM api_keys ORDER BY id').map((r) => r.id);
    expect(remaining.sort()).toEqual([created.key.keyId, recentRevokedId].sort());
  });

  it('stores only SHA-256-derived key id + short prefix, isolates buckets, and rejects revoked/expired/malformed tokens', async () => {
    const db = memoryDb();
    const created = await createApiKey(db, { label: 'Partner Preview A', tier: 'founding', scope: 'full', ttlSec: 3600, assessmentsPerHour: 200, maxWatches: 4 }, NOW_MS);
    expect(created.apiKey).toMatch(/^sntk_[A-Za-z0-9_-]{43}$/);
    expect(created.key.keyId).toBe(await apiKeyIdFor(created.apiKey));
    expect(created.key.prefix).toBe(created.apiKey.slice(0, 11));
    expect(created.key.active).toBe(true);
    expect(created.key.limits).toEqual({ assessmentsPerHour: 200, maxWatches: 4 });

    // Plaintext secret MUST NEVER appear anywhere in SQLite or listApiKeys()
    const dump = JSON.stringify(db.all('SELECT * FROM api_keys'));
    expect(dump).not.toContain(created.apiKey);
    const listed = listApiKeys(db, NOW_MS);
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(created.apiKey);

    // Valid authentication
    const principal = await authenticateToken(db, created.apiKey, NOW_MS + 1000);
    expect(principal).toMatchObject({
      kind: 'api_key',
      sessionId: created.key.keyId,
      scope: 'full',
      limits: { assessmentsPerHour: 200, maxWatches: 4 },
    });
    expect(bucketOf(principal!)).toBe(`key:${created.key.keyId}`);
    expect(networkOf(principal!)).toBe(`key:${created.key.keyId}`);

    // Expired key rejected
    expect(await authenticateToken(db, created.apiKey, NOW_MS + 3600_000)).toBeNull();

    // Revoked key rejected
    db.run('UPDATE api_keys SET revoked_at = ? WHERE id = ?', NOW_MS + 2000, created.key.keyId);
    expect(await authenticateToken(db, created.apiKey, NOW_MS + 2001)).toBeNull();

    // Unknown & malformed keys rejected
    expect(await authenticateToken(db, newApiKeyToken(), NOW_MS)).toBeNull();
    expect(await authenticateToken(db, 'sntk_too_short', NOW_MS)).toBeNull();
  });

  it('extractCredential supports Bearer and X-Sentinel-API-Key without falling back past invalid Authorization', () => {
    const key = newApiKeyToken();
    const guest = `sntl_${'a'.repeat(43)}`;
    expect(extractCredential(new Request('https://example.test', { headers: { authorization: `Bearer ${key}` } }))).toBe(key);
    expect(extractCredential(new Request('https://example.test', { headers: { authorization: `Bearer ${guest}` } }))).toBe(guest);
    expect(extractCredential(new Request('https://example.test', { headers: { 'x-sentinel-api-key': key } }))).toBe(key);
    // X-Sentinel-API-Key rejects guest sntl_ tokens and short values
    expect(extractCredential(new Request('https://example.test', { headers: { 'x-sentinel-api-key': guest } }))).toBeNull();
    expect(extractCredential(new Request('https://example.test', { headers: { 'x-sentinel-api-key': 'invalid' } }))).toBeNull();
    // Explicit malformed Authorization header must NOT fall back to X-Sentinel-API-Key
    expect(extractCredential(new Request('https://example.test', { headers: { authorization: 'Basic abc', 'x-sentinel-api-key': key } }))).toBeNull();
  });
});
