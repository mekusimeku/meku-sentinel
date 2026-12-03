/**
 * LOCAL INTEGRATION (not hosted, no external network): proves interoperability of SENTINEL's MCP surfaces with the
 * OFFICIAL MCP TypeScript SDK v2 client (@modelcontextprotocol/client 2.4.0).
 *  1. Hand-rolled Streamable HTTP handler (apps/worker/src/mcp/handler.ts) served by a local node:http adapter and
 *     driven by Client + StreamableHTTPClientTransport in legacy (initialize) and modern (2026-07-28) eras.
 *     The SDK client validates every structuredContent against our outputSchema (Ajv) on callTool.
 *  2. The stdio bridge (packages/mcp-stdio, official @modelcontextprotocol/server) spawned via StdioClientTransport,
 *     bridging to a local fake REST API on the same node:http server.
 * The SentinelService behind both is the synthetic in-memory test double (no CoinGecko / Solana access).
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ApiError, HTTP_STATUS } from '@sentinel/contracts';
import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMcpHttpHandler } from '../../apps/worker/src/mcp/handler';
import type { Principal } from '../../apps/worker/src/service';
import { createFakeService, fakeAuthenticate, FAKE_TOKENS, MINT_ALLOW, type FakeService } from '../../apps/worker/test/mcp-fake-service';

type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const STDIO_ENTRY = fileURLToPath(new URL('../../packages/mcp-stdio/src/server.ts', import.meta.url));
const TOOL_NAMES = ['sentinel_assess', 'sentinel_get_assessment', 'sentinel_watch_start', 'sentinel_watch_status', 'sentinel_watch_stop', 'sentinel_receipt_verify'];

let server: Server;
let base: string;
let svc: FakeService;
let sessions = 0;
const guestTokens = new Map<string, Principal>();

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
  const method = req.method ?? 'GET';
  return new Request(new URL(req.url ?? '/', base), { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks) });
}

async function send(res: ServerResponse, r: Response): Promise<void> {
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => (headers[k] = v));
  res.writeHead(r.status, headers);
  res.end(Buffer.from(await r.arrayBuffer()));
}

/** Synthetic REST surface (subset of docs/API.md) used only by the stdio bridge test. */
async function fakeRest(req: Request): Promise<Response> {
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const u = new URL(req.url);
  try {
    if (req.method === 'POST' && u.pathname === '/api/v1/sessions') {
      const token = `tok_guest_${String(++sessions).padStart(16, '0')}`;
      guestTokens.set(token, { kind: 'session', sessionId: `sess-guest-${sessions}` });
      return json(201, { sessionToken: token, expiresAt: '2026-12-02T13:00:00.000Z', limits: { assessmentsPerHour: 20, maxActiveWatches: 2, maxWatchSec: 3600 } });
    }
    const p = await restAuth(req);
    if (!p) return json(401, { error: { code: 'UNAUTHORIZED', message: 'missing or invalid session', requestId: 'r', retryable: false } });
    if (req.method === 'POST' && u.pathname === '/api/v1/assessments') {
      const r = await svc.assess(p, await req.json());
      return json(r.status, { assessment: r.assessment });
    }
    let m = /^\/api\/v1\/assessments\/([^/]+)$/.exec(u.pathname);
    if (req.method === 'GET' && m) return json(200, await svc.getAssessment(p, decodeURIComponent(m[1]!)));
    if (req.method === 'POST' && u.pathname === '/api/v1/watches') return json(201, await svc.startWatch(p, await req.json()));
    m = /^\/api\/v1\/watches\/([^/]+)$/.exec(u.pathname);
    if (m && req.method === 'GET') return json(200, await svc.getWatch(p, decodeURIComponent(m[1]!)));
    if (m && req.method === 'DELETE') return json(200, await svc.stopWatch(p, decodeURIComponent(m[1]!)));
    return json(404, { error: { code: 'NOT_FOUND', message: 'route not found', requestId: 'r', retryable: false } });
  } catch (e) {
    if (e instanceof ApiError) return json(HTTP_STATUS[e.code], e.body('r'));
    return json(500, { error: { code: 'INTERNAL', message: 'internal', requestId: 'r', retryable: true } });
  }
}

async function restAuth(req: Request): Promise<Principal | null> {
  const fixed = await fakeAuthenticate(req);
  if (fixed) return fixed;
  const m = /^Bearer (\S+)$/.exec(req.headers.get('authorization') ?? '');
  return (m && guestTokens.get(m[1]!)) ?? null;
}

beforeAll(async () => {
  svc = createFakeService();
  const mcp = createMcpHttpHandler(svc, restAuth, {
    serverName: 'meku-sentinel',
    serverVersion: '1.0.0-local',
    allowedOrigins: [],
    maxBodyBytes: 32 * 1024,
    verifyReceipt: svc.verify,
  });
  server = createServer((req, res) => {
    void (async () => {
      const request = await toRequest(req);
      const path = new URL(request.url).pathname;
      await send(res, path === '/mcp' ? await mcp(request) : await fakeRest(request));
    })().catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function httpTransport(token: string | null) {
  return new StreamableHTTPClientTransport(new URL(`${base}/mcp`), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined);
}

const intent = (requestId: string, over: J = {}) => ({ chain: 'solana', mint: MINT_ALLOW, side: 'ACQUIRE', usdNotional: '100', policyId: 'demo-conservative-v1', requestId, ...over });

async function exercise(client: Client, tag: string) {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual(TOOL_NAMES);
  const assessed = await client.callTool({ name: 'sentinel_assess', arguments: { intent: intent(`req-${tag}-assess`) } });
  expect(assessed.isError).toBeFalsy();
  const sc = assessed.structuredContent as J;
  expect(sc.assessment.decision).toBe('ALLOW');
  const text = (assessed.content as J[])[0]!.text as string;
  expect(text).toContain(sc.assessment.receipt.payload.receiptId);
  expect(text).toContain('Market data: CoinGecko onchain API; chain data: Solana mainnet RPC');
  const { requestId: _r, ...expected } = intent('x');
  const verified = await client.callTool({ name: 'sentinel_receipt_verify', arguments: { receipt: sc.assessment.receipt, intent: expected } });
  expect((verified.structuredContent as J).proceed).toBe(true);
  const started = await client.callTool({ name: 'sentinel_watch_start', arguments: { intent: intent(`req-${tag}-watch`), durationSec: 300 } });
  const watchId = (started.structuredContent as J).watch.watchId as string;
  const status = await client.callTool({ name: 'sentinel_watch_status', arguments: { watchId } });
  expect((status.structuredContent as J).watch.lifecycle).toBe('ACTIVE');
  // Hosted endpoint and stdio bridge share one watch wording (the bridge reads watch.currentReceiptState too).
  const watchRid = (status.structuredContent as J).watch.currentReceiptId as string;
  expect((status.content as J[])[0]!.text).toContain(`Current decision ALLOW, receipt ${watchRid} (expires `);
  expect((status.structuredContent as J).currentReceipt.payload.receiptId).toBe(watchRid);
  const stopped = await client.callTool({ name: 'sentinel_watch_stop', arguments: { watchId } });
  expect((stopped.structuredContent as J).watch.lifecycle).toBe('STOPPED');
  const stopText = (stopped.content as J[])[0]!.text as string;
  expect(stopText).not.toMatch(/Current decision/);
  expect(stopText).toContain(`No current decision: receipt ${watchRid} is NOT current (the watch is STOPPED, so its receipt is revoked or expiring): do not act on it.`);
  const after = await client.callTool({ name: 'sentinel_watch_status', arguments: { watchId } });
  expect((after.content as J[])[0]!.text).not.toMatch(/Current decision/);
  expect((after.structuredContent as J).currentReceipt).toBeNull();
  const watchReceipt = (started.structuredContent as J).assessment.receipt;
  const refused = await client.callTool({ name: 'sentinel_receipt_verify', arguments: { receipt: watchReceipt, intent: expected } });
  expect(refused.structuredContent).toMatchObject({ proceed: false, refusals: ['STATUS_NOT_CURRENT'] });
  const got = await client.callTool({ name: 'sentinel_get_assessment', arguments: { assessmentId: sc.assessment.assessmentId } });
  expect((got.structuredContent as J).assessment.assessmentId).toBe(sc.assessment.assessmentId);
  const bad = await client.callTool({ name: 'sentinel_assess', arguments: { intent: intent(`req-${tag}-bad`, { mint: 'nope' }) } });
  expect(bad.isError).toBe(true);
  return { tools, sc };
}

describe('official SDK client over Streamable HTTP (local integration)', () => {
  it('legacy era (default initialize handshake, 2025-11-25): connect, listTools, callTool for all tools', async () => {
    const client = new Client({ name: 'sentinel-local-it', version: '1.0.0' });
    const transport = httpTransport(FAKE_TOKENS.alice);
    await client.connect(transport);
    expect(client.getProtocolEra()).toBe('legacy');
    expect(client.getServerVersion()).toMatchObject({ name: 'meku-sentinel', version: '1.0.0-local' });
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
    expect(client.getInstructions()).toMatch(/never trades/);
    expect(transport.sessionId).toBeUndefined();
    const { tools } = await exercise(client, 'legacy');
    expect(tools.find((t) => t.name === 'sentinel_watch_stop')!.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
    await client.close();
  });

  it('modern era (versionNegotiation auto => server/discover probe, 2026-07-28 envelopes and headers)', async () => {
    const client = new Client({ name: 'sentinel-local-it', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(httpTransport(FAKE_TOKENS.alice));
    expect(client.getProtocolEra()).toBe('modern');
    expect(client.getDiscoverResult()).toMatchObject({ supportedVersions: expect.arrayContaining(['2026-07-28', '2025-11-25']) });
    await exercise(client, 'modern');
    await client.close();
  });

  it('modern era pinned to 2026-07-28', async () => {
    const client = new Client({ name: 'sentinel-local-it', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    await client.connect(httpTransport(FAKE_TOKENS.bob));
    expect(client.getProtocolEra()).toBe('modern');
    const r = await client.callTool({ name: 'sentinel_assess', arguments: { intent: intent('req-pinned-0001') } });
    expect((r.structuredContent as J).assessment.decision).toBe('ALLOW');
    await client.close();
  });

  it('negotiates 2025-03-26 for an older client: no outputSchema, JSON carried in text', async () => {
    const client = new Client({ name: 'old-client', version: '1.0.0' }, { supportedProtocolVersions: ['2025-03-26'] });
    await client.connect(httpTransport(FAKE_TOKENS.alice));
    const { tools } = await client.listTools();
    expect(tools.every((t) => t.outputSchema === undefined)).toBe(true);
    const r = await client.callTool({ name: 'sentinel_assess', arguments: { intent: intent('req-old-00001') } });
    expect(r.structuredContent).toBeUndefined();
    expect(JSON.parse((r.content as J[])[1]!.text).assessment.decision).toBe('ALLOW');
    await client.close();
  });

  it('without a session token: initialize and tools/list work, tools/call is rejected with HTTP 401', async () => {
    const client = new Client({ name: 'anon', version: '1.0.0' });
    await client.connect(httpTransport(null));
    expect((await client.listTools()).tools).toHaveLength(6);
    await expect(client.callTool({ name: 'sentinel_assess', arguments: { intent: intent('req-anon-0001') } })).rejects.toThrow(/401|Unauthorized/i);
    await client.close();
  });

  it('the official client really validates structuredContent against our outputSchema (negative control)', async () => {
    const broken = createFakeService();
    const realAssess = broken.assess.bind(broken);
    broken.assess = async (p, i) => {
      const r = await realAssess(p, i);
      return { ...r, assessment: { ...r.assessment, decision: 'MAYBE' as never } };
    };
    const h = createMcpHttpHandler(broken, fakeAuthenticate, { serverName: 'broken', serverVersion: '0', allowedOrigins: [], maxBodyBytes: 32768 });
    const s2 = createServer((req, res) => void toRequest(req).then(h).then((r) => send(res, r)));
    await new Promise<void>((resolve) => s2.listen(0, '127.0.0.1', resolve));
    const url = new URL(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/mcp`);
    const client = new Client({ name: 'neg', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${FAKE_TOKENS.alice}` } } }));
    await client.listTools();
    await expect(client.callTool({ name: 'sentinel_assess', arguments: { intent: intent('req-neg-00001') } })).rejects.toThrow(/output schema/i);
    await client.close();
    await new Promise<void>((resolve) => s2.close(() => resolve()));
  });

  it('cross-session access is NOT_FOUND through the official client', async () => {
    const a = new Client({ name: 'a', version: '1' });
    await a.connect(httpTransport(FAKE_TOKENS.alice));
    const made = await a.callTool({ name: 'sentinel_assess', arguments: { intent: intent('req-cross-0001') } });
    const id = (made.structuredContent as J).assessment.assessmentId;
    const b = new Client({ name: 'b', version: '1' });
    await b.connect(httpTransport(FAKE_TOKENS.bob));
    const r = await b.callTool({ name: 'sentinel_get_assessment', arguments: { assessmentId: id } });
    expect(r.isError).toBe(true);
    expect((r.structuredContent as J).error.code).toBe('NOT_FOUND');
    await a.close();
    await b.close();
  });
});

describe('scripts/mcp-client-transcript.mjs (local integration)', () => {
  const SCRIPT = fileURLToPath(new URL('../../scripts/mcp-client-transcript.mjs', import.meta.url));
  const run = (args: string[], env: Record<string, string>) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      );
    });

  it.each(['legacy', 'auto'])('runs every step against the local endpoint (%s) and redacts the token', async (era) => {
    const r = await run([`${base}/mcp`, '--mint', MINT_ALLOW, '--notional', '100', '--era', era, '--duration', '120'], { SENTINEL_SESSION_TOKEN: FAKE_TOKENS.alice });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain(FAKE_TOKENS.alice);
    const t = JSON.parse(r.stdout) as J;
    expect(t.ok).toBe(true);
    expect(t.client).toBe('@modelcontextprotocol/client@2.4.0');
    expect(t.steps.map((s: J) => s.step)).toEqual([
      'connect',
      'tools/list',
      'tools/call sentinel_assess',
      'tools/call sentinel_receipt_verify',
      'tools/call sentinel_watch_start',
      'tools/call sentinel_watch_status',
      'tools/call sentinel_watch_stop',
      'tools/call sentinel_receipt_verify (after stop)',
    ]);
    expect(t.steps[0].result.era).toBe(era === 'legacy' ? 'legacy' : 'modern');
    expect(t.steps[3].result.structuredContent.proceed).toBe(true);
    expect(t.steps[7].result.structuredContent.proceed).toBe(false);
    expect(t.http.every((x: J) => !x.requestHeaders.authorization || x.requestHeaders.authorization === 'Bearer [REDACTED]')).toBe(true);
    expect(t.http.some((x: J) => x.responseHeaders['mcp-session-id'])).toBe(false);
  });

  it('records the 401 path without a token', async () => {
    const r = await run([`${base}/mcp`, '--mint', MINT_ALLOW, '--no-watch'], {});
    expect(r.code).toBe(1);
    const t = JSON.parse(r.stdout) as J;
    expect(t.steps.find((s: J) => s.step === 'tools/call sentinel_assess').ok).toBe(false);
    expect(t.http.some((x: J) => x.status === 401 && x.responseHeaders['www-authenticate'])).toBe(true);
  });
});

describe('stdio bridge (packages/mcp-stdio, official SDK server) via the official stdio client (local integration)', () => {
  it('spawns, lists the same tools/annotations as the hosted endpoint, and bridges calls with an auto-created guest session', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--experimental-strip-types', STDIO_ENTRY], // flag needed on Node 22.6-22.17; default-on from 22.18
      env: { PATH: process.env.PATH ?? '', SENTINEL_BASE_URL: base, SENTINEL_TIMEOUT_MS: '10000' },
      stderr: 'pipe',
    });
    const stdio = new Client({ name: 'stdio-it', version: '1.0.0' });
    await stdio.connect(transport);
    expect(stdio.getServerVersion()?.name).toBe('meku-sentinel-stdio');
    const stdioTools = (await stdio.listTools()).tools;

    const http = new Client({ name: 'http-ref', version: '1.0.0' });
    await http.connect(httpTransport(FAKE_TOKENS.alice));
    const hostedTools = (await http.listTools()).tools;
    expect(stdioTools.map((t) => t.name)).toEqual(hostedTools.map((t) => t.name));
    for (const t of stdioTools) {
      const h = hostedTools.find((x) => x.name === t.name)!;
      const hints = (a: J | undefined) => ({ r: a?.readOnlyHint, d: a?.destructiveHint, i: a?.idempotentHint, o: a?.openWorldHint });
      expect(hints(t.annotations), t.name).toEqual(hints(h.annotations));
      expect(Object.keys((t.inputSchema as J).properties).sort()).toEqual(Object.keys((h.inputSchema as J).properties).sort());
      expect((t.inputSchema as J).additionalProperties).toBe(false);
    }

    const before = sessions;
    await exercise(stdio, 'stdio');
    expect(sessions).toBe(before + 1); // one guest session, reused across calls
    await stdio.close();
    await http.close();
  });
});
