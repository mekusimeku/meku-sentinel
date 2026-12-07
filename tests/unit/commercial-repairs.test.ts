/**
 * UNIT tests (environment: Node, in-memory SQLite, fake fetch; no network).
 * Covers commercial-convergence repairs:
 *  - Repair 1: provider_health.last_core_failure_at separation + fallback RPC 403/429 negative-cache cooldown
 *  - Repair 3: SENTINEL_ACCESS_ENDS_AT="none" parsing + partner API key storage/auth hygiene
 * Placeholders only: no real keys or literal 43-char session/API key tokens appear in this file.
 */
import { describe, expect, it } from 'vitest';
import { fixedClock, type FetchLike } from '@sentinel/contracts';
import { collectMandatoryEvidence, RPC_FALLBACK_COOLDOWN_MS } from '@sentinel/evidence';
import { DEMO_CONSERVATIVE_V1 } from '@sentinel/policy';
import { SqlBudget } from '../../apps/worker/src/budget';
import { settings, type Env } from '../../apps/worker/src/env';
import { apiKeyIdFor, createApiKey, listApiKeys, newApiKeyToken } from '../../apps/worker/src/api-keys';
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
});

describe('Repair 3: SENTINEL_ACCESS_ENDS_AT="none" and partner API key unit invariants', () => {
  const baseEnv = {} as Env;
  const DEFAULT_CUTOFF = Date.parse('2026-12-31T23:59:59Z');

  it('supports explicit SENTINEL_ACCESS_ENDS_AT="none" while keeping unset/invalid fail-safe to 2026-12-31T23:59:59Z', () => {
    expect(settings(baseEnv, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: 'not-a-date' }, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: '2026-12-31T23:59:59Z' }, 'live').accessEndsAtMs).toBe(DEFAULT_CUTOFF);
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: 'none' }, 'live').accessEndsAtMs).toBeNull();
    expect(settings({ ...baseEnv, SENTINEL_ACCESS_ENDS_AT: '  NONE  ' }, 'live').accessEndsAtMs).toBeNull();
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
