import { ApiError, type Environment } from '@sentinel/contracts';
import { SentinelCore, type RpcResult, type StorageState } from './core';
import type { Env } from './env';
import { DEFAULT_ORIGIN } from './env';
import { errorResponse, fromRpcError, json, newRequestId, readEmptyObject, readJson, withHeaders } from './http';
import { ADMIN_TOKEN_RE, adminAuthorized, bucketOf, devnetStopSyncAuthorized, extractCredential } from './sessions';
import { resolveDevnetTxGuestCap } from './devnet-tx-limits';
import { buildAgentCard, buildLlmsTxt, buildMcpDiscovery, DISCOVERY_CACHE_CONTROL, safeBuildSha } from './discovery';
import { UI_ASSETS } from './ui-assets';
import { createMcpHttpHandler } from './mcp/handler';
import { stageChunk } from './staging';
import { verifyForAction } from '@sentinel/client';
import type { Principal, SentinelService } from './service';
import {
  guardReaderForRequest,
  handleDevnetTxAssessmentRoute,
  parseDevnetStopEpochEnv,
  parseDevnetStopEpochEnvBestEffort,
  parseDevnetStopEpochSyncBody,
  resolveDevnetTxPolicyRevision,
} from './devnet-tx-route';

export { SentinelCore };

type CoreStub = DurableObjectStub<SentinelCore>;

function core(env: Env, environment: Environment): CoreStub {
  return env.SENTINEL_CORE.get(env.SENTINEL_CORE.idFromName(environment === 'live' ? 'sentinel-live-v1' : 'sentinel-replay-v1')) as unknown as CoreStub;
}

async function unwrap<T>(p: Promise<RpcResult<T>>): Promise<T> {
  const r = (await p) as RpcResult<T>;
  if (!r.ok) throw fromRpcError(r.error);
  return r.value;
}

/** Raw client address as Cloudflare reports it; the Durable Object reduces it to a keyed /64 or /32 bucket hash and never stores it. */
function clientIp(req: Request): string | null {
  const ip = req.headers.get('cf-connecting-ip');
  return ip && ip.length <= 64 ? ip : null;
}

async function authenticate(env: Env, req: Request): Promise<Principal | null> {
  return unwrap(core(env, 'live').authenticate('live', extractCredential(req)));
}

async function requireAuth(env: Env, req: Request): Promise<Principal> {
  const p = await authenticate(env, req);
  if (!p) throw new ApiError('UNAUTHORIZED', 'missing, invalid or expired session token (POST /api/v1/sessions)');
  return p;
}

/** Fail-closed admin verification for credential lifecycle routes: 503 when SENTINEL_ADMIN_TOKEN is unset/malformed, 401 when bearer is missing/wrong. */
async function requireAdmin(req: Request, secret: string | undefined): Promise<void> {
  if (typeof secret !== 'string' || !ADMIN_TOKEN_RE.test(secret)) {
    throw new ApiError('PROVIDER_UNAVAILABLE', 'admin API is disabled');
  }
  if (!(await adminAuthorized(req, secret))) {
    throw new ApiError('UNAUTHORIZED', 'missing or invalid admin bearer token');
  }
}

function service(env: Env): SentinelService {
  const live = core(env, 'live');
  return {
    assess: (p, intent) => unwrap(live.assess('live', p, intent)),
    getAssessment: (p, id) => unwrap(live.getAssessment('live', p, id)),
    startWatch: (p, body) => unwrap(live.startWatch('live', p, body)),
    getWatch: (p, id) => unwrap(live.getWatch('live', p, id)),
    stopWatch: (p, id) => unwrap(live.stopWatch('live', p, id)),
    receiptStatus: (id) => unwrap(live.receiptStatus('live', id)),
    keyset: () => unwrap(live.keyset('live')),
    verifierInfo: () => unwrap(live.verifierInfo('live')),
  };
}

function originOf(env: Env): string {
  return env.SENTINEL_PUBLIC_ORIGIN && /^https:\/\/[a-z0-9.-]+$/.test(env.SENTINEL_PUBLIC_ORIGIN) ? env.SENTINEL_PUBLIC_ORIGIN : DEFAULT_ORIGIN;
}

/** Reject cross-site mutation (CSRF/DNS-rebinding defense): Origin, when present, must be our own. */
function checkOrigin(env: Env, req: Request): void {
  const o = req.headers.get('origin');
  if (o && o !== originOf(env) && o !== new URL(req.url).origin) throw new ApiError('FORBIDDEN', 'cross-origin request refused');
}

function staticAsset(path: string): Response | null {
  const key = path === '/' || path === '/index.html' ? 'index.html' : path.slice(1);
  // Own entries only: the asset map is a plain object literal, so `/constructor`, `/__proto__`, `/toString` ... would otherwise
  // resolve to Object.prototype members (release review SECURITY-5) instead of falling through to the JSON 404.
  const a = Object.hasOwn(UI_ASSETS, key) ? UI_ASSETS[key] : undefined;
  if (!a) return null;
  // index.html pins app.js/app.css (fixed names) by sha384, so those three always revalidate: a deploy must never pair a
  // new index.html with a cached old app.js (SRI would block the boot). Content-hashed lazy files can be cached.
  const revalidate = key === 'index.html' || key === 'app.js' || key === 'app.css' || key === 'web-manifest.json';
  return new Response(a.body, { headers: { 'content-type': a.type, 'cache-control': revalidate ? 'no-cache' : 'public, max-age=300' } });
}

const ID = '([A-Za-z0-9_-]{8,48})';
/** Routes whose GET response is an open-ended stream: HEAD is not offered for them (it would hold a stream open for nothing). */
const STREAM_ROUTE = /\/events$/;
const routes: Array<[string, RegExp, (env: Env, req: Request, m: RegExpExecArray, requestId: string) => Promise<Response>]> = [
  // Health is the live service's; `storage.lab` adds the Challenge Lab's own storage guard (a separate Durable Object, whose FULL
  // refuses only Lab starts and injections and leaves `status` alone). UNKNOWN when the Lab object does not answer.
  ['GET', /^\/api\/v1\/health$/, async (env) => {
    const [h, lab] = await Promise.all([
      unwrap(core(env, 'live').health('live')) as Promise<Record<string, unknown>>,
      (core(env, 'replay').storageGuard('replay') as Promise<RpcResult<StorageState>>).then((r) => (r.ok ? r.value : null), () => null),
    ]);
    return json({ ...h, storage: { ...(h.storage as StorageState), lab: lab ?? { state: 'UNKNOWN', usedPercent: null } } });
  }],
  // Ready = the live service accepts assessments and may call providers: SENTINEL_LIVE_ENABLED=true and the kill switch off.
  // Degraded providers do not make it unready (they yield REVIEW, a valid answer); `status` carries that.
  ['GET', /^\/api\/v1\/ready$/, async (env) => {
    const h = (await unwrap(core(env, 'live').health('live'))) as { status?: unknown; liveEnabled?: unknown; killSwitch?: unknown };
    const reasons = h.killSwitch === true ? ['KILL_SWITCH'] : h.liveEnabled !== true ? ['LIVE_DISABLED'] : [];
    const ready = reasons.length === 0;
    return json({ ready, status: h.status, reasons }, ready ? 200 : 503, ready ? {} : { 'retry-after': '60' });
  }],
  ['GET', /^\/api\/v1\/stream\/status$/, async (env) => json({ stream: await unwrap(core(env, 'live').streamStatus('live')) })],
  ['GET', /^\/api\/v1\/policies\/demo-conservative-v1$/, async () => {
    const { DEMO_CONSERVATIVE_V1 } = await import('@sentinel/policy');
    const { currentPolicyHash } = await import('./engine');
    return json({ config: DEMO_CONSERVATIVE_V1, hash: await currentPolicyHash() });
  }],
  ['GET', /^\/api\/v1\/demo\/mints$/, async (env) => json({ mints: await unwrap(core(env, 'live').demoMints('live')) })],
  ['POST', /^\/api\/v1\/sessions$/, async (env, req) => {
    checkOrigin(env, req);
    await readEmptyObject(req, 64); // no body, or exactly {} (unknown fields rejected), chunked bodies included
    return json(await unwrap(core(env, 'live').sessionCreate('live', clientIp(req))), 201);
  }],
  ['POST', /^\/api\/v1\/assessments$/, async (env, req) => {
    checkOrigin(env, req);
    const p = await requireAuth(env, req);
    const body = await readJson(req);
    const r = await service(env).assess(p, body);
    return json({ assessment: r.assessment }, r.status, r.status === 200 ? { 'idempotent-replay': 'true' } : {});
  }],
  ['POST', /^\/api\/v1\/tx-assessments$/, async (env, req) => {
    checkOrigin(env, req);
    const p = await requireAuth(env, req);
    const body = await readJson(req);
    const envStopEpoch = parseDevnetStopEpochEnv(env.SENTINEL_DEVNET_STOP_EPOCH);
    const envPolicyRevision = resolveDevnetTxPolicyRevision(env);
    const envGuestCap = resolveDevnetTxGuestCap(env.SENTINEL_DEVNET_TX_GUEST_PER_HOUR);
    return handleDevnetTxAssessmentRoute({
      env,
      body,
      callerKind: p.kind,
      // S2-05: one quota unit per assessment. The first guard read admits the request (and consumes the quota); any later
      // read by the same request is the read-only guard, which still refuses a revoked credential.
      getGuardState: guardReaderForRequest(
        () => unwrap(core(env, 'live').devnetTxGuardState('live', p, { envStopEpoch, envPolicyRevision, envGuestCap })),
        () => unwrap(core(env, 'live').devnetTxGuardReadOnly('live', p, { envStopEpoch, envPolicyRevision })),
      ),
      admitRpc: () => unwrap(core(env, 'live').devnetTxAdmitRpc('live', p, { envGuestCap })),
      readDurableGenesisCache: () => unwrap(core(env, 'live').devnetTxReadDurableGenesisCache('live')),
      writeDurableGenesisVerified: (cleanUrl, untilMs) =>
        unwrap(core(env, 'live').devnetTxRecordDurableGenesisVerified('live', cleanUrl, untilMs)),
      signDecision: (decision) => unwrap(core(env, 'live').signDevnetTxDecision('live', p, decision, { envStopEpoch, envPolicyRevision })),
    });
  }],
  ['GET', /^\/api\/v1\/tx-assessments\/guard$/, async (env, req) => {
    const p = await requireAuth(env, req);
    const envStopEpoch = parseDevnetStopEpochEnv(env.SENTINEL_DEVNET_STOP_EPOCH);
    const envPolicyRevision = resolveDevnetTxPolicyRevision(env);
    const guard = await unwrap(core(env, 'live').devnetTxGuardReadOnly('live', p, { envStopEpoch, envPolicyRevision }));
    return json({ ok: true, cluster: 'devnet', ...guard }, 200);
  }],
  ['POST', /^\/api\/v1\/tx-assessments\/stop-epoch$/, async (env, req, _m, requestId) => {
    checkOrigin(env, req);
    const auth = await devnetStopSyncAuthorized(req, env.SENTINEL_DEVNET_STOP_SYNC_TOKEN, env.SENTINEL_ADMIN_TOKEN);
    if (!auth.configured) {
      throw new ApiError('PROVIDER_UNAVAILABLE', 'devnet stop epoch sync is disabled');
    }
    if (!auth.authorized) {
      throw new ApiError('UNAUTHORIZED', 'missing or invalid devnet stop epoch sync bearer token');
    }
    const parsed = parseDevnetStopEpochSyncBody(await readJson(req, 256));
    // U-02: emergency STOP-epoch sync works whatever SENTINEL_DEVNET_STOP_EPOCH holds.
    const envStopEpoch = parseDevnetStopEpochEnvBestEffort(env.SENTINEL_DEVNET_STOP_EPOCH);
    const envPolicyRevision = resolveDevnetTxPolicyRevision(env);
    const res = await unwrap(
      core(env, 'live').syncDevnetStopEpoch('live', {
        requestedStopEpoch: parsed.stopEpoch,
        envStopEpoch,
        envPolicyRevision,
      }),
    );
    if (res.stale) {
      return json(
        {
          ok: false,
          error: {
            code: 'STALE_STOP_EPOCH',
            message: 'cannot downgrade devnet stopEpoch below active epoch',
            requestId,
            retryable: false,
          },
          activeStopEpoch: res.activeStopEpoch,
          requestedStopEpoch: res.requestedStopEpoch,
          killSwitchActive: res.killSwitchActive,
          policyRevision: res.policyRevision,
        },
        409,
      );
    }
    return json(
      {
        ok: true,
        cluster: 'devnet',
        advanced: res.advanced,
        previousStopEpoch: res.previousStopEpoch,
        activeStopEpoch: res.activeStopEpoch,
        killSwitchActive: res.killSwitchActive,
        policyRevision: res.policyRevision,
      },
      200,
    );
  }],
  ['GET', new RegExp(`^/api/v1/assessments/${ID}$`), async (env, req, m) => json(await service(env).getAssessment(await requireAuth(env, req), m[1]!))],
  ['POST', /^\/api\/v1\/watches$/, async (env, req) => {
    checkOrigin(env, req);
    const p = await requireAuth(env, req);
    return json(await service(env).startWatch(p, await readJson(req)), 201);
  }],
  ['GET', new RegExp(`^/api/v1/watches/${ID}$`), async (env, req, m) => json(await service(env).getWatch(await requireAuth(env, req), m[1]!))],
  ['DELETE', new RegExp(`^/api/v1/watches/${ID}$`), async (env, req, m) => { checkOrigin(env, req); return json(await service(env).stopWatch(await requireAuth(env, req), m[1]!)); }],
  ['GET', new RegExp(`^/api/v1/(?:replay/)?watches/${ID}/events$`), async (env, req, m, requestId) => {
    const p = await requireAuth(env, req);
    const environment: Environment = new URL(req.url).pathname.startsWith('/api/v1/replay/') ? 'replay' : 'live';
    const headers: Record<string, string> = { 'x-sentinel-env': environment, 'x-sentinel-principal': p.sessionId, 'x-sentinel-bucket': bucketOf(p), 'x-request-id': requestId };
    const lastEventId = req.headers.get('last-event-id');
    if (lastEventId) headers['last-event-id'] = lastEventId; // forwarded only when sent, so ?after=<seq> still applies otherwise
    const fwd = new Request(req.url, { method: 'GET', headers });
    void m;
    return core(env, environment).fetch(fwd);
  }],
  ['GET', new RegExp(`^/api/v1/receipts/${ID}/status$`), async (env, _req, m) => json(await service(env).receiptStatus(m[1]!))],
  ['GET', /^\/\.well-known\/sentinel-keys\.json$/, async (env) => json(await unwrap(core(env, 'live').keyset('live')), 200, { 'cache-control': 'public, max-age=60' })],
  ['GET', /^\/\.well-known\/sentinel-verifier\.json$/, async (env) => json(await unwrap(core(env, 'live').verifierInfo('live')))],
  // public machine discovery (non-financial, cacheable; inherits HEAD, OPTIONS, 405, x-request-id and security headers)
  ['GET', /^\/llms\.txt$/, async (env) => new Response(buildLlmsTxt(originOf(env), safeBuildSha(env.BUILD_SHA)), { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': DISCOVERY_CACHE_CONTROL } })],
  ['GET', /^\/\.well-known\/mcp\.json$/, async (env) => json(buildMcpDiscovery(originOf(env), safeBuildSha(env.BUILD_SHA)), 200, { 'cache-control': DISCOVERY_CACHE_CONTROL })],
  ['GET', /^\/\.well-known\/agent-card\.json$/, async (env) => json(buildAgentCard(originOf(env), safeBuildSha(env.BUILD_SHA)), 200, { 'cache-control': DISCOVERY_CACHE_CONTROL })],
  // replay / challenge lab (separate DO instance, storage and key namespace)
  ['GET', /^\/replay\/\.well-known\/sentinel-keys\.json$/, async (env) => json(await unwrap(core(env, 'replay').keyset('replay')), 200, { 'cache-control': 'public, max-age=60' })],
  ['POST', /^\/api\/v1\/replay\/watches$/, async (env, req) => { checkOrigin(env, req); const p = await requireAuth(env, req); return json(await unwrap(core(env, 'replay').replayStart('replay', p, await readJson(req))), 201); }],
  ['POST', new RegExp(`^/api/v1/replay/watches/${ID}/inject$`), async (env, req, m) => { checkOrigin(env, req); const p = await requireAuth(env, req); return json(await unwrap(core(env, 'replay').replayInject('replay', p, m[1]!, await readJson(req)))); }],
  ['GET', new RegExp(`^/api/v1/replay/watches/${ID}$`), async (env, req, m) => json(await unwrap(core(env, 'replay').getWatch('replay', await requireAuth(env, req), m[1]!)))],
  ['DELETE', new RegExp(`^/api/v1/replay/watches/${ID}$`), async (env, req, m) => { checkOrigin(env, req); return json(await unwrap(core(env, 'replay').stopWatch('replay', await requireAuth(env, req), m[1]!))); }],
  ['GET', new RegExp(`^/api/v1/replay/receipts/${ID}/status$`), async (env, _req, m) => json(await unwrap(core(env, 'replay').receiptStatus('replay', m[1]!)))],
  // deploy staging relay (content-addressed + manifest-authorized; see src/staging.ts)
  ['PUT', /^\/__stage\/([0-9a-f]{64})$/, async (env, req, m) => stageChunk(env, req, m[1]!)],
  // admin (secret bearer; disabled when the secret is unset)
  ['POST', /^\/api\/v1\/admin\/kill-switch$/, async (env, req) => {
    if (!(await adminAuthorized(req, env.SENTINEL_ADMIN_TOKEN))) throw new ApiError('FORBIDDEN', 'admin not permitted');
    const body = await readJson(req, 64);
    if (typeof body !== 'object' || body === null || typeof (body as { enabled?: unknown }).enabled !== 'boolean' || Object.keys(body).length !== 1) throw new ApiError('INVALID_REQUEST', 'body must be {"enabled": boolean}');
    const enabled = (body as { enabled: boolean }).enabled;
    const live = await unwrap(core(env, 'live').adminKillSwitch('live', enabled, env.SENTINEL_DEVNET_STOP_EPOCH));
    return json({ live });
  }],
  ['POST', /^\/api\/v1\/admin\/keys$/, async (env, req) => {
    await requireAdmin(req, env.SENTINEL_ADMIN_TOKEN);
    checkOrigin(env, req);
    const body = await readJson(req, 1024);
    return json(await unwrap(core(env, 'live').adminCreateApiKey('live', body)), 201);
  }],
  ['GET', /^\/api\/v1\/admin\/keys$/, async (env, req) => {
    await requireAdmin(req, env.SENTINEL_ADMIN_TOKEN);
    return json(await unwrap(core(env, 'live').adminListApiKeys('live')));
  }],
  ['DELETE', new RegExp(`^/api/v1/admin/keys/${ID}$`), async (env, req, m) => {
    await requireAdmin(req, env.SENTINEL_ADMIN_TOKEN);
    checkOrigin(env, req);
    const live = await unwrap(core(env, 'live').adminRevokeApiKey('live', m[1]!));
    const replay = await unwrap(core(env, 'replay').adminRevokePrincipal('replay', m[1]!, 'API_KEY_REVOKED'));
    return json({ ...live, replayWatchesStopped: replay.watchesStopped, replayReceiptsRevoked: replay.receiptsRevoked });
  }],
  ['POST', new RegExp(`^/api/v1/admin/sessions/${ID}/revoke$`), async (env, req, m) => {
    await requireAdmin(req, env.SENTINEL_ADMIN_TOKEN);
    checkOrigin(env, req);
    await readEmptyObject(req, 64);
    const live = await unwrap(core(env, 'live').adminRevokeSession('live', m[1]!));
    const replay = await unwrap(core(env, 'replay').adminRevokePrincipal('replay', m[1]!, 'SESSION_REVOKED'));
    return json({ ...live, replayWatchesStopped: replay.watchesStopped, replayReceiptsRevoked: replay.receiptsRevoked });
  }],
];


export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const requestId = newRequestId();
    const url = new URL(req.url);
    void ctx;
    try {
      if (url.pathname === '/mcp') {
        const svc = service(env);
        // Built per request: Durable Object stubs are request-scoped I/O objects in Workers and must not be reused across requests.
        const handler = createMcpHttpHandler(svc, (r) => authenticate(env, r), {
          serverName: 'meku-sentinel', serverVersion: env.BUILD_SHA ?? 'dev', allowedOrigins: [originOf(env)], maxBodyBytes: 16_384,
          // Same independent verifier as the external CLI; its two public reads are answered in-process from the live service.
          verifyReceipt: async (receipt, intent) => {
            const info = await svc.verifierInfo();
            const origin = originOf(env);
            const inProcessFetch = async (u: string): Promise<Response> => {
              const url = new URL(u);
              if (url.origin !== origin) throw new Error('verifier may only read this issuer');
              if (url.pathname === info.keysetPath) return json(await svc.keyset());
              const m = /^\/api\/v1\/receipts\/([A-Za-z0-9_-]{16,128})\/status$/.exec(url.pathname);
              if (m) {
                try { return json(await svc.receiptStatus(m[1]!)); } catch { return json({ error: 'not found' }, 404); }
              }
              throw new Error('unexpected verifier read');
            };
            const r = await verifyForAction(receipt, intent, {
              issuer: info.issuer, audience: info.audience, keysetUrl: `${origin}${info.keysetPath}`,
              statusUrl: (id) => `${origin}/api/v1/receipts/${encodeURIComponent(id)}/status`,
              fetch: inProcessFetch as never, clock: { now: () => Date.now() }, expectedPolicyHash: info.policyHash, maxTtlSec: info.maxTtlSec,
            });
            return { proceed: r.proceed, refusals: [...r.refusals], checkedAt: r.checkedAt };
          },
        });
        return withHeaders(await handler(req), requestId);
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        const a = staticAsset(url.pathname);
        if (a) return withHeaders(a, requestId);
      }
      const allowed = new Set<string>();
      for (const [method, re, handler] of routes) {
        const m = re.exec(url.pathname);
        if (!m) continue;
        allowed.add(method);
        const head = req.method === 'HEAD' && method === 'GET' && !STREAM_ROUTE.test(url.pathname);
        if (head) allowed.add('HEAD');
        if (method !== req.method && !head) continue;
        const resp = await handler(env, req, m, requestId);
        if (!head) return withHeaders(resp, requestId);
        // HEAD: the GET response's status and headers, no body.
        try { await resp.body?.cancel(); } catch { /* ignore */ }
        return withHeaders(new Response(null, { status: resp.status, headers: resp.headers }), requestId);
      }
      if (allowed.size) {
        if (allowed.has('GET') && !STREAM_ROUTE.test(url.pathname)) allowed.add('HEAD');
        allowed.add('OPTIONS');
        const allow = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'].filter((x) => allowed.has(x)).join(', ');
        // OPTIONS: same-origin API, so no CORS headers are ever sent (a cross-origin preflight therefore fails, as intended).
        if (req.method === 'OPTIONS') return withHeaders(new Response(null, { status: 204, headers: { allow, 'cache-control': 'no-store' } }), requestId);
        return withHeaders(errorResponse(new ApiError('METHOD_NOT_ALLOWED', 'method not allowed'), requestId), requestId, { allow });
      }
      throw new ApiError('NOT_FOUND', 'not found');
    } catch (e) {
      return withHeaders(errorResponse(e, requestId), requestId);
    }
  },
} satisfies ExportedHandler<Env>;
