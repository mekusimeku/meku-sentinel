#!/usr/bin/env node
/**
 * MCP client transcript: drives a SENTINEL MCP endpoint with the OFFICIAL MCP TypeScript SDK v2 client
 * (@modelcontextprotocol/client: Client + StreamableHTTPClientTransport) and prints a JSON transcript of the
 * high-level steps AND every HTTP exchange on the wire. Session tokens are redacted everywhere.
 *
 * Usage:
 *   SENTINEL_SESSION_TOKEN=... node scripts/mcp-client-transcript.mjs <mcpUrl> --mint <mint> [--notional 100]
 *        [--era legacy|auto|2026-07-28] [--duration 120] [--create-session] [--no-watch]
 *   --create-session  when SENTINEL_SESSION_TOKEN is unset, create a guest session with POST <origin>/api/v1/sessions
 *
 * Steps: connect (initialize or server/discover), tools/list, tools/call sentinel_assess, sentinel_receipt_verify,
 * sentinel_watch_start, sentinel_watch_status, sentinel_watch_stop, sentinel_receipt_verify (post-stop).
 * Every assessment is a HYPOTHETICAL intent; nothing is traded or signed on-chain.
 * Exit code: 0 when every step completed (tool-level isError results are recorded, not hidden), 1 otherwise.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const USD_RE = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,6})?$/;

function usage(msg) {
  process.stderr.write(`${msg}\nusage: SENTINEL_SESSION_TOKEN=... node scripts/mcp-client-transcript.mjs <mcpUrl> --mint <mint> [--notional 100] [--era legacy|auto|2026-07-28] [--duration 120] [--create-session] [--no-watch]\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { url: null, mint: null, notional: '100', era: 'legacy', duration: 120, createSession: false, watch: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => (i + 1 < argv.length ? argv[++i] : usage(`missing value for ${a}`));
    if (a === '--mint') o.mint = next();
    else if (a === '--notional') o.notional = next();
    else if (a === '--era') o.era = next();
    else if (a === '--duration') o.duration = Number.parseInt(next(), 10);
    else if (a === '--create-session') o.createSession = true;
    else if (a === '--no-watch') o.watch = false;
    else if (!a.startsWith('--') && o.url === null) o.url = a;
    else usage(`unknown argument: ${a}`);
  }
  if (!o.url) usage('missing <mcpUrl>');
  let u;
  try {
    u = new URL(o.url);
  } catch {
    usage('invalid <mcpUrl>');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) usage('<mcpUrl> must be https (http only for localhost)');
  if (!o.mint || !MINT_RE.test(o.mint)) usage('--mint must be a base58 Solana mint address');
  if (!USD_RE.test(o.notional)) usage('--notional must be a decimal string like 100 or 99.5');
  if (!['legacy', 'auto', '2026-07-28'].includes(o.era)) usage('--era must be legacy, auto or 2026-07-28');
  if (!Number.isSafeInteger(o.duration) || o.duration < 60 || o.duration > 3600) usage('--duration must be 60..3600');
  return { ...o, url: u };
}

function sdkVersion() {
  try {
    const entry = fileURLToPath(import.meta.resolve('@modelcontextprotocol/client'));
    let dir = dirname(entry);
    for (let i = 0; i < 4; i++, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        if (pkg.name === '@modelcontextprotocol/client') return `${pkg.name}@${pkg.version}`;
      } catch {
        /* keep walking up */
      }
    }
  } catch {
    /* unresolvable */
  }
  return '@modelcontextprotocol/client@unknown';
}

const opts = parseArgs(process.argv.slice(2));
const secrets = [];
const redact = (v) => {
  let s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined) return v;
  for (const t of secrets) if (t) s = s.split(t).join('[REDACTED]');
  return typeof v === 'string' ? s : JSON.parse(s);
};

async function createGuestSession(origin) {
  const res = await fetch(`${origin}/api/v1/sessions`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}', redirect: 'error' });
  const body = await res.json().catch(() => null);
  if (res.status !== 201 || typeof body?.sessionToken !== 'string') throw new Error(`session creation failed: HTTP ${res.status}`);
  return body.sessionToken;
}

const exchanges = [];
function parseBody(text, contentType) {
  if (!text) return null;
  if ((contentType ?? '').includes('application/json')) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(0, 4000);
    }
  }
  return text.slice(0, 4000);
}

/** fetch wrapper that records each exchange (headers allow-listed, Authorization never recorded). */
async function recordingFetch(input, init = {}) {
  const started = Date.now();
  const reqHeaders = new Headers(init.headers ?? {});
  const shown = {};
  for (const k of ['content-type', 'accept', 'mcp-protocol-version', 'mcp-method', 'mcp-name', 'mcp-session-id', 'last-event-id']) if (reqHeaders.has(k)) shown[k] = reqHeaders.get(k);
  if (reqHeaders.has('authorization')) shown.authorization = 'Bearer [REDACTED]';
  const reqBody = typeof init.body === 'string' ? parseBody(init.body, 'application/json') : null;
  const res = await fetch(input, init);
  const clone = res.clone();
  const ct = res.headers.get('content-type');
  let resBody = null;
  if (ct && (ct.includes('application/json') || ct.includes('text/event-stream'))) resBody = parseBody(await clone.text(), ct);
  const resHeaders = {};
  for (const k of ['content-type', 'mcp-session-id', 'www-authenticate', 'allow', 'x-request-id']) if (res.headers.has(k)) resHeaders[k] = res.headers.get(k);
  exchanges.push(redact({ method: init.method ?? 'GET', url: String(input), requestHeaders: shown, requestBody: reqBody, status: res.status, responseHeaders: resHeaders, responseBody: resBody, ms: Date.now() - started }));
  return res;
}

const steps = [];
async function step(name, fn) {
  const t0 = Date.now();
  try {
    const result = await fn();
    steps.push(redact({ step: name, ok: true, ms: Date.now() - t0, result }));
    return result;
  } catch (e) {
    steps.push({ step: name, ok: false, ms: Date.now() - t0, error: redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e)) });
    throw e;
  }
}

const summarizeTool = (r) => ({ isError: r.isError === true, text: r.content?.find((c) => c.type === 'text')?.text ?? null, structuredContent: r.structuredContent ?? null });

async function main() {
  const startedAt = new Date().toISOString();
  let token = process.env.SENTINEL_SESSION_TOKEN?.trim() || null;
  let tokenSource = token ? 'env:SENTINEL_SESSION_TOKEN' : 'none';
  if (!token && opts.createSession) {
    token = await createGuestSession(opts.url.origin);
    tokenSource = 'guest session via POST /api/v1/sessions';
  }
  if (token) secrets.push(token);

  const clientOptions = opts.era === 'legacy' ? {} : { versionNegotiation: { mode: opts.era === 'auto' ? 'auto' : { pin: '2026-07-28' } } };
  const client = new Client({ name: 'sentinel-mcp-transcript', version: '1.0.0' }, clientOptions);
  const transport = new StreamableHTTPClientTransport(opts.url, {
    fetch: recordingFetch,
    ...(token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}),
  });
  const requestId = `mcp-tx-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const intent = { chain: 'solana', mint: opts.mint, side: 'ACQUIRE', usdNotional: opts.notional, policyId: 'demo-conservative-v1', requestId };
  const { requestId: _omit, ...expectedIntent } = intent;
  let ok = true;
  try {
    await step('connect', async () => {
      await client.connect(transport);
      return {
        era: client.getProtocolEra(),
        negotiatedProtocolVersion: transport.protocolVersion ?? null,
        serverVersion: client.getServerVersion() ?? null,
        capabilities: client.getServerCapabilities() ?? null,
        instructions: client.getInstructions() ?? null,
        sessionId: transport.sessionId ?? null,
      };
    });
    await step('tools/list', async () => {
      const { tools } = await client.listTools();
      return tools.map((t) => ({ name: t.name, title: t.title ?? null, annotations: t.annotations ?? null, hasOutputSchema: t.outputSchema !== undefined }));
    });
    const assessed = await step('tools/call sentinel_assess', async () => summarizeTool(await client.callTool({ name: 'sentinel_assess', arguments: { intent } })));
    const receipt = assessed.structuredContent?.assessment?.receipt;
    if (receipt) {
      await step('tools/call sentinel_receipt_verify', async () => summarizeTool(await client.callTool({ name: 'sentinel_receipt_verify', arguments: { receipt, intent: expectedIntent } })));
    }
    if (opts.watch) {
      const started = await step('tools/call sentinel_watch_start', async () =>
        summarizeTool(await client.callTool({ name: 'sentinel_watch_start', arguments: { intent: { ...intent, requestId: `${requestId}-w` }, durationSec: opts.duration } })),
      );
      const watchId = started.structuredContent?.watch?.watchId;
      if (watchId) {
        await step('tools/call sentinel_watch_status', async () => summarizeTool(await client.callTool({ name: 'sentinel_watch_status', arguments: { watchId } })));
        await step('tools/call sentinel_watch_stop', async () => summarizeTool(await client.callTool({ name: 'sentinel_watch_stop', arguments: { watchId } })));
        const watchReceipt = started.structuredContent?.assessment?.receipt;
        if (watchReceipt) {
          await step('tools/call sentinel_receipt_verify (after stop)', async () =>
            summarizeTool(await client.callTool({ name: 'sentinel_receipt_verify', arguments: { receipt: watchReceipt, intent: expectedIntent } })),
          );
        }
      }
    }
  } catch {
    ok = false;
  } finally {
    await client.close().catch(() => undefined);
  }
  const out = redact({
    transcript: 'meku-sentinel mcp-client-transcript',
    client: sdkVersion(),
    target: opts.url.href,
    era: opts.era,
    auth: tokenSource,
    startedAt,
    finishedAt: new Date().toISOString(),
    ok,
    note: 'Hypothetical intents only. SENTINEL never trades, holds keys, signs transactions or moves funds. Tokens are redacted.',
    steps,
    http: exchanges,
  });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => {
  process.stderr.write(`transcript failed: ${redact(e instanceof Error ? e.message : String(e))}\n`);
  process.exitCode = 1;
});
