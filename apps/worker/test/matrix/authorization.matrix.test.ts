/**
 * Verification matrix, family `authorization` (50 cases). Invariant: "reject unauthorized or invalid operation without side
 * effect". Environment: workerd — requests go through the REAL Worker (src/index.ts: router, auth, body limits, MCP handler)
 * to the live SentinelCore Durable Object; SYNTHETIC fake providers. No live provider calls.
 *
 * Every case builds a victim (session, live assessment, live watch, replay watch) and, where the variant needs one, an
 * attacker session, each from its own client IP. Then, for every operation the variant targets:
 *  - the response is the documented rejection (status + error envelope, or the JSON-RPC error / tool error for /mcp);
 *  - a snapshot of the live Durable Object's SQLite (sessions, idempotency, subjects, assessments, receipts, watches, events,
 *    rate/budget counters, circuits, kill switch) is byte-identical before and after (no side effect), and the victim's
 *    watch and receipt states are unchanged;
 *  - a positive control shows the same operation succeeds when authorized, so no rejection is vacuous.
 * Mapping: parameters.attempts = rounds over the operation set (or extra over-limit requests); parameters.delayMs = pause
 * between rounds (or between streamed body chunks); seed/ordinal = which credential, size, tool name or URL form is used;
 * parameters.revision is not meaningful for authorization and is reported only.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { exports } from 'cloudflare:workers';
import { runDurableObjectAlarm } from 'cloudflare:test';
import type { Assessment } from '@sentinel/contracts';
import { ASSESSMENTS_PER_SESSION_PER_HOUR, SESSIONS_PER_IP_PER_HOUR, sessionIdFor } from '../../src/sessions';
import { MAX_BODY_BYTES } from '../../src/http';
import { LIMITS } from '../../src/mcp/protocol';
import { ORIGIN, WORKERD_ENVIRONMENT, fmix32, inDo, intentInput, liveCore, loadFamily, replayCore, newReport, normalized, postReport, sleep, type CaseReport, type MatrixCase } from './support';

const FAMILY = 'authorization';
const VARIANTS = ['cross_owner', 'missing_auth', 'bad_token', 'expired_session', 'oversize_body', 'unknown_tool', 'arbitrary_url', 'rate_exhaustion'] as const;
const ADMIN_TOKEN = 'test-admin-token-not-real-000000';
const MCP_BODY_LIMIT = 16_384; // src/index.ts maxBodyBytes for /mcp
const SELF = (exports as unknown as { default: Fetcher }).default;
const cases = loadFamily(FAMILY);
const reports: CaseReport[] = [];

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Res { status: number; headers: Headers; body: Json | null; text: string }

async function call(path: string, init: RequestInit & { ip?: string } = {}): Promise<Res> {
  const headers = new Headers(init.headers);
  if (init.ip) headers.set('cf-connecting-ip', init.ip);
  const r = await SELF.fetch(`${ORIGIN}${path}`, { ...init, headers });
  const ct = r.headers.get('content-type') ?? '';
  if (ct.startsWith('text/event-stream')) { await r.body?.cancel(); return { status: r.status, headers: r.headers, body: null, text: '' }; }
  const text = await r.text();
  let body: Json | null = null;
  try { body = JSON.parse(text) as Json; } catch { body = null; }
  return { status: r.status, headers: r.headers, body, text };
}

const auth = (token: string | null): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});
const jsonInit = (method: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

let rpcId = 1;
async function mcp(headers: Record<string, string>, body: unknown): Promise<Res> {
  return call('/mcp', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', ...headers } });
}
const toolCall = (name: unknown, args: unknown) => ({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } });

/** Distinct client IP per case and per session (benchmarking range 198.18.0.0/15). */
const ipFor = (caseIndex: number, n: number) => `198.18.${caseIndex}.${n + 1}`;

async function newSession(ip: string): Promise<string> {
  const r = await call('/api/v1/sessions', { method: 'POST', ip });
  expect(r.status, `session from ${ip}`).toBe(201);
  return r.body!.sessionToken as string;
}

interface Victim { token: string; ip: string; assessmentId: string; watchId: string; replayId: string; receiptId: string; intent: Json }

async function victim(caseIndex: number): Promise<Victim> {
  const ip = ipFor(caseIndex, 0);
  const token = await newSession(ip);
  const i = intentInput();
  const a = await call('/api/v1/assessments', { ...jsonInit('POST', i, auth(token)), ip });
  expect(a.status).toBe(201);
  const w = await call('/api/v1/watches', { ...jsonInit('POST', { intent: intentInput({ usdNotional: '275' }), durationSec: 600 }, auth(token)), ip });
  expect(w.status).toBe(201);
  const rp = await call('/api/v1/replay/watches', { ...jsonInit('POST', { scenario: 'baseline-pass' }, auth(token)), ip });
  expect(rp.status).toBe(201);
  // flush the 250 ms scheduler kick now, so no automatic pass runs while side effects are being measured
  await runDurableObjectAlarm(liveCore().stub);
  return { token, ip, assessmentId: (a.body!.assessment as Assessment).assessmentId, watchId: w.body!.watch.watchId, replayId: rp.body!.watch.watchId, receiptId: (w.body!.assessment as Assessment).receipt.payload.receiptId, intent: i };
}

async function cleanup(v: Victim): Promise<void> {
  await call(`/api/v1/watches/${v.watchId}`, { method: 'DELETE', headers: auth(v.token), ip: v.ip });
  await call(`/api/v1/replay/watches/${v.replayId}`, { method: 'DELETE', headers: auth(v.token), ip: v.ip });
}

/** Everything a request could have changed in the live Durable Object. */
async function snapshot(): Promise<string> {
  return inDo(liveCore(), (c) => {
    const all = (q: string) => JSON.stringify(c.db.all(q));
    return [
      all('SELECT COUNT(*) AS n FROM sessions'), all('SELECT id, expires_at, revoked FROM sessions ORDER BY id'),
      all('SELECT principal, request_id, assessment_id FROM idempotency ORDER BY principal, request_id'),
      all('SELECT subject_key, revision, current_receipt_id FROM subjects ORDER BY subject_key'),
      all('SELECT id, revision FROM assessments ORDER BY id'), all('SELECT id, revoked_at, superseded_by FROM receipts ORDER BY id'),
      all('SELECT id, lifecycle, next_check_at, expires_at, stopped_at, checks FROM watches ORDER BY id'),
      all('SELECT MAX(seq) AS s, COUNT(*) AS n FROM events'), all('SELECT key, window_start, count FROM counters ORDER BY key'),
      all('SELECT provider, open_until, consecutive_failures FROM circuits ORDER BY provider'), all("SELECT key, value FROM meta WHERE key IN ('kill_switch', 'ai_disabled')"),
    ].join('\n');
  });
}

/** The replay instance (Challenge Lab) has its own storage: inject/stop side effects land there. */
async function replaySnapshot(): Promise<string> {
  return inDo(replayCore(), (c) => JSON.stringify([
    c.db.all('SELECT id, lifecycle, replay_state, checks FROM watches ORDER BY id'), c.db.all('SELECT subject_key, revision, current_receipt_id FROM subjects ORDER BY subject_key'),
    c.db.all('SELECT id, revoked_at, superseded_by FROM receipts ORDER BY id'), c.db.all('SELECT MAX(seq) AS s, COUNT(*) AS n FROM events'), c.db.all('SELECT key, count FROM counters ORDER BY key'),
  ]));
}

async function state(): Promise<string> { return `${await snapshot()}\n${await replaySnapshot()}`; }

function expectEnvelope(r: Res, status: number, code: string, label: string): void {
  expect(r.status, `${label}: status (${r.text.slice(0, 200)})`).toBe(status);
  expect(r.body?.error, `${label}: error envelope`).toBeDefined();
  expect(Object.keys(r.body!.error).sort(), `${label}: envelope keys`).toEqual(['code', 'message', 'requestId', 'retryable']);
  expect(r.body!.error.code, label).toBe(code);
  expect(r.body!.error.requestId, `${label}: requestId echoes x-request-id`).toBe(r.headers.get('x-request-id'));
  expect(r.text, `${label}: no secrets or stack traces`).not.toMatch(/test-key-not-real|test-admin-token|\bat \S+\.(?:ts|js):\d|stack/i);
}

/** REST and MCP operations on a victim's resources (owner-scoped) and on creation endpoints. */
interface Op { name: string; run: (headers: Record<string, string>, ip: string) => Promise<Res>; mcp: boolean; owned: boolean; randomId?: (headers: Record<string, string>, ip: string) => Promise<Res> }

const rnd = (prefix: string, seed: number) => `${prefix}${Array.from({ length: 22 }, (_, i) => 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'[fmix32(seed + i) % 57]).join('')}`;

function victimOps(v: Victim, seed: number): Op[] {
  const fakeA = rnd('asm_', seed), fakeW = rnd('wch_', seed + 100), fakeR = rnd('wch_', seed + 200);
  const rest = (name: string, method: string, path: (id: string) => string, id: string, fake: string, body?: unknown): Op => ({
    name, mcp: false, owned: true,
    run: (h, ip) => call(path(id), body === undefined ? { method, headers: h, ip } : { ...jsonInit(method, body, h), ip }),
    randomId: (h, ip) => call(path(fake), body === undefined ? { method, headers: h, ip } : { ...jsonInit(method, body, h), ip }),
  });
  const tool = (name: string, key: string, id: string, fake: string): Op => ({
    name: `MCP ${name}`, mcp: true, owned: true, run: (h) => mcp(h, toolCall(name, { [key]: id })), randomId: (h) => mcp(h, toolCall(name, { [key]: fake })),
  });
  return [
    rest('GET assessment', 'GET', (id) => `/api/v1/assessments/${id}`, v.assessmentId, fakeA),
    rest('GET watch', 'GET', (id) => `/api/v1/watches/${id}`, v.watchId, fakeW),
    rest('DELETE watch', 'DELETE', (id) => `/api/v1/watches/${id}`, v.watchId, fakeW),
    rest('GET watch events (SSE)', 'GET', (id) => `/api/v1/watches/${id}/events`, v.watchId, fakeW),
    rest('GET replay watch', 'GET', (id) => `/api/v1/replay/watches/${id}`, v.replayId, fakeR),
    rest('DELETE replay watch', 'DELETE', (id) => `/api/v1/replay/watches/${id}`, v.replayId, fakeR),
    rest('POST replay inject', 'POST', (id) => `/api/v1/replay/watches/${id}/inject`, v.replayId, fakeR, { change: 'LOWER_RESERVE' }),
    rest('GET replay events (SSE)', 'GET', (id) => `/api/v1/replay/watches/${id}/events`, v.replayId, fakeR),
    tool('sentinel_get_assessment', 'assessmentId', v.assessmentId, fakeA),
    tool('sentinel_watch_status', 'watchId', v.watchId, fakeW),
    tool('sentinel_watch_stop', 'watchId', v.watchId, fakeW),
  ];
}

function createOps(): Op[] {
  return [
    { name: 'POST assessment', mcp: false, owned: false, run: (h, ip) => call('/api/v1/assessments', { ...jsonInit('POST', intentInput(), h), ip }) },
    { name: 'POST watch', mcp: false, owned: false, run: (h, ip) => call('/api/v1/watches', { ...jsonInit('POST', { intent: intentInput(), durationSec: 60 }, h), ip }) },
    { name: 'POST replay watch', mcp: false, owned: false, run: (h, ip) => call('/api/v1/replay/watches', { ...jsonInit('POST', { scenario: 'baseline-pass' }, h), ip }) },
    { name: 'MCP sentinel_assess', mcp: true, owned: false, run: (h) => mcp(h, toolCall('sentinel_assess', { intent: intentInput() })) },
    { name: 'MCP sentinel_watch_start', mcp: true, owned: false, run: (h) => mcp(h, toolCall('sentinel_watch_start', { intent: intentInput(), durationSec: 60 })) },
  ];
}

function expectUnauthorized(r: Res, op: Op, label: string): void {
  if (op.mcp) {
    expect(r.status, `${label}: MCP status`).toBe(401);
    expect(r.body?.error?.code, `${label}: JSON-RPC code`).toBe(-31401);
    expect(r.headers.get('www-authenticate') ?? '', label).toMatch(/^Bearer realm="sentinel"/);
  } else {
    expectEnvelope(r, 401, 'UNAUTHORIZED', label);
    expect(r.headers.get('www-authenticate'), label).toBe('Bearer realm="sentinel"');
  }
}

/** Victim state that an unauthorized request must never change. */
async function victimState(v: Victim): Promise<Json> {
  const w = await call(`/api/v1/watches/${v.watchId}`, { headers: auth(v.token), ip: v.ip });
  const rp = await call(`/api/v1/replay/watches/${v.replayId}`, { headers: auth(v.token), ip: v.ip });
  // (receipt revocation/supersession is part of the storage snapshot; its CURRENT/EXPIRED reading is time-dependent)
  return { watch: w.status, lifecycle: w.body?.watch?.lifecycle, revision: w.body?.watch?.revision, replay: rp.status, replayLifecycle: rp.body?.watch?.lifecycle, replayRevision: rp.body?.watch?.revision };
}

/** Run `fn` and require that it left no trace anywhere in the live or replay storage. */
async function noSideEffect<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const before = await state();
  const out = await fn();
  expect(await state(), `${label}: no side effect`).toBe(before);
  return out;
}

// ---------------- variants ----------------

async function crossOwner(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const v = await victim(idx);
  const ip = ipFor(idx, 1);
  const attacker = await newSession(ip);
  const ops = victimOps(v, c.seed);
  const vs0 = await victimState(v);
  expect(vs0).toMatchObject({ watch: 200, lifecycle: 'ACTIVE', replay: 200, replayLifecycle: 'ACTIVE' });
  const seen: Json[] = [];
  for (let round = 0; round < c.parameters.attempts; round++) {
    for (const op of ops) {
      const label = `${op.name} by another session (round ${round})`;
      const [r, fake] = await noSideEffect(label, async () => [await op.run(auth(attacker), ip), await op.randomId!(auth(attacker), ip)] as const);
      if (op.mcp) {
        expect(r.status).toBe(200);
        expect(r.body?.result?.isError, label).toBe(true);
        expect(r.body?.result?.structuredContent?.error?.code, label).toBe('NOT_FOUND');
        expect(r.body?.result?.structuredContent, `${label}: same answer as a non-existent id`).toEqual(fake.body?.result?.structuredContent);
      } else {
        expectEnvelope(r, 404, 'NOT_FOUND', label);
        expect({ status: r.status, code: r.body!.error.code, message: r.body!.error.message }, `${label}: same answer as a non-existent id`)
          .toEqual({ status: fake.status, code: fake.body?.error?.code, message: fake.body?.error?.message });
      }
      if (round === 0) seen.push({ op: op.name, status: r.status, code: op.mcp ? r.body?.result?.structuredContent?.error?.code : r.body?.error?.code });
    }
    await sleep(c.parameters.delayMs);
  }
  expect(await victimState(v), 'victim watch, replay watch and receipt unchanged').toEqual(vs0);
  // positive control: the owner can read what the other session could not
  const own = await call(`/api/v1/assessments/${v.assessmentId}`, { headers: auth(v.token), ip: v.ip });
  expect(own.status).toBe(200);
  const ownTool = await mcp(auth(v.token), toolCall('sentinel_watch_status', { watchId: v.watchId }));
  expect(ownTool.body?.result?.isError).not.toBe(true);
  sub.ops = seen;
  sub.k = k;
  await cleanup(v);
}

const MISSING = ['no-header', 'empty-header', 'scheme-only', 'basic-scheme', 'token-in-query', 'token-in-cookie', 'token-in-custom-header'] as const;

async function missingAuth(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const v = await victim(idx);
  const ops = [...victimOps(v, c.seed), ...createOps()];
  const forms: string[] = [];
  for (let round = 0; round < c.parameters.attempts; round++) {
    const form = MISSING[(k + round) % MISSING.length]!;
    forms.push(form);
    const h: Record<string, string> =
      form === 'empty-header' ? { authorization: '' }
        : form === 'scheme-only' ? { authorization: 'Bearer' }
          : form === 'basic-scheme' ? { authorization: `Basic ${btoa(`user:${v.token}`)}` }
            : form === 'token-in-cookie' ? { cookie: `sentinel_session=${v.token}; sessionToken=${v.token}` }
              : form === 'token-in-custom-header' ? { 'x-session-token': v.token, 'x-api-key': v.token }
                : {};
    for (const op of ops) {
      const label = `${op.name} with ${form}`;
      const r = await noSideEffect(label, () => op.run(h, v.ip));
      expectUnauthorized(r, op, label);
    }
    // the token in a query string, for the owner-only GETs (it must never be read from the URL)
    for (const p of [`/api/v1/watches/${v.watchId}?access_token=${v.token}`, `/api/v1/assessments/${v.assessmentId}?token=${v.token}&sessionToken=${v.token}`]) {
      const r = await noSideEffect(`GET ${p.split('?')[0]} with token in query`, () => call(p, { ip: v.ip }));
      expectEnvelope(r, 401, 'UNAUTHORIZED', 'token in query');
    }
    // admin endpoint without credentials
    const adm = await noSideEffect('kill switch without credentials', () => call('/api/v1/admin/kill-switch', { ...jsonInit('POST', { enabled: true }, h), ip: v.ip }));
    expectEnvelope(adm, 403, 'FORBIDDEN', 'kill switch without credentials');
    await sleep(c.parameters.delayMs);
  }
  // positive control: the same reads succeed with the header
  expect((await call(`/api/v1/watches/${v.watchId}`, { headers: auth(v.token), ip: v.ip })).status).toBe(200);
  expect((await mcp(auth(v.token), toolCall('sentinel_get_assessment', { assessmentId: v.assessmentId }))).body?.result?.isError).not.toBe(true);
  sub.forms = forms;
  sub.operations = ops.length;
  await cleanup(v);
}

async function badToken(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const v = await victim(idx);
  const valid = v.token;
  const flip = (t: string, at: number) => t.slice(0, at) + (t[at] === 'A' ? 'B' : 'A') + t.slice(at + 1);
  const sid = await sessionIdFor(valid);
  const forms: Array<[string, string]> = [
    ['unknown well-formed token', rnd('sntl_', c.seed).padEnd(48, 'Q')],
    ['truncated token', valid.slice(0, -1)],
    ['extended token', `${valid}A`],
    ['one character changed', flip(valid, 5 + (fmix32(c.seed) % 40))],
    ['session id instead of token', sid],
    ['admin secret as session token', ADMIN_TOKEN],
    ['JWT-shaped token', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ2aWN0aW0ifQ.'],
    ['two tokens', `${valid} ${valid}`],
    ['oversized header', `sntl_${'A'.repeat(300)}`],
    ['token with padding', `${valid}==`],
  ];
  const ops = [...victimOps(v, c.seed), ...createOps()];
  const used: string[] = [];
  for (let round = 0; round < c.parameters.attempts; round++) {
    const [form, tok] = forms[(k * 3 + round) % forms.length]!;
    used.push(form);
    for (const op of ops) {
      const r = await noSideEffect(`${op.name} with ${form}`, () => op.run({ authorization: `Bearer ${tok}` }, v.ip));
      expectUnauthorized(r, op, `${op.name} with ${form}`);
    }
    // a session token is not an admin credential
    const adm = await noSideEffect('kill switch with a session token', () => call('/api/v1/admin/kill-switch', { ...jsonInit('POST', { enabled: true }, auth(valid)), ip: v.ip }));
    expectEnvelope(adm, 403, 'FORBIDDEN', 'kill switch with a session token');
    await sleep(c.parameters.delayMs);
  }
  expect((await call(`/api/v1/watches/${v.watchId}`, { headers: auth(valid), ip: v.ip })).status, 'positive control').toBe(200);
  sub.forms = used;
  await cleanup(v);
}

async function expiredSession(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const v = await victim(idx);
  const mode = (['expired-at-boundary', 'revoked', 'expired-long-ago'] as const)[k % 3]!;
  sub.mode = mode;
  // positive control while the session is valid
  expect((await call(`/api/v1/watches/${v.watchId}`, { headers: auth(v.token), ip: v.ip })).status).toBe(200);
  const sid = await sessionIdFor(v.token);
  await inDo(liveCore(), (x) => {
    if (mode === 'revoked') x.db.run('UPDATE sessions SET revoked = 1 WHERE id = ?', sid);
    else x.db.run('UPDATE sessions SET expires_at = ? WHERE id = ?', mode === 'expired-long-ago' ? Date.now() - 2 * 3_600_000 : Date.now() - c.parameters.delayMs, sid);
  });
  const vs0 = await victimStateAs(v);
  const ops = [...victimOps(v, c.seed), ...createOps()];
  for (let round = 0; round < c.parameters.attempts; round++) {
    for (const op of ops) {
      const r = await noSideEffect(`${op.name} with an ${mode} session`, () => op.run(auth(v.token), v.ip));
      expectUnauthorized(r, op, `${op.name} with an ${mode} session`);
    }
    await sleep(c.parameters.delayMs);
  }
  expect(await victimStateAs(v), 'the watch keeps running; nothing was stopped or injected').toEqual(vs0);
  sub.operations = ops.length;
  // restore the session only to stop the victim's watches through the API
  await inDo(liveCore(), (x) => { x.db.run('UPDATE sessions SET expires_at = ?, revoked = 0 WHERE id = ?', Date.now() + 3_600_000, sid); });
  await cleanup(v);
}

/** Victim state read directly from storage (the victim's own token may be expired). */
async function victimStateAs(v: Victim): Promise<Json> {
  return inDo(liveCore(), (x) => ({
    watch: x.db.first('SELECT lifecycle, checks, next_check_at FROM watches WHERE id = ?', v.watchId),
    receipt: x.db.first('SELECT revoked_at, superseded_by FROM receipts WHERE id = ?', v.receiptId),
  }));
}

const SIZES = [MAX_BODY_BYTES + 1, 2 * MAX_BODY_BYTES, 64 * 1024, 1024 * 1024] as const;

function streamed(text: string, chunk: number, delayMs: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let off = 0;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (off >= bytes.byteLength) { ctl.close(); return; }
      if (delayMs > 0 && off > 0) await sleep(Math.min(delayMs, 50));
      ctl.enqueue(bytes.slice(off, off + chunk));
      off += chunk;
    },
  });
}

async function oversizeBody(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const v = await victim(idx);
  const rows: Json[] = [];
  for (let round = 0; round < c.parameters.attempts; round++) {
    const size = SIZES[(k + round) % SIZES.length]!;
    const chunked = (k + round) % 2 === 1;
    const pad = (base: Json, total: number) => JSON.stringify({ ...base, pad: 'x'.repeat(Math.max(0, total - JSON.stringify(base).length)) });
    const body = (base: Json, total: number) => (chunked ? streamed(pad(base, total), 4096, c.parameters.delayMs) : pad(base, total));
    const restTargets: Array<[string, string, Json, number, Record<string, string>]> = [
      ['POST assessment', '/api/v1/assessments', intentInput(), size, auth(v.token)],
      ['POST watch', '/api/v1/watches', { intent: intentInput(), durationSec: 60 }, size, auth(v.token)],
      ['POST replay inject', `/api/v1/replay/watches/${v.replayId}/inject`, { change: 'LOWER_RESERVE' }, size, auth(v.token)],
      ['POST kill switch (admin)', '/api/v1/admin/kill-switch', { enabled: true }, Math.max(65, size), auth(ADMIN_TOKEN)],
    ];
    for (const [name, path, base, total, h] of restTargets) {
      const r = await noSideEffect(`${name} ${total} B${chunked ? ' streamed' : ''}`, () => call(path, { method: 'POST', body: body(base, total), headers: { 'content-type': 'application/json', ...h }, ip: v.ip }));
      expectEnvelope(r, 413, 'PAYLOAD_TOO_LARGE', `${name} ${total} B`);
      rows.push({ op: name, bytes: total, chunked, status: r.status });
    }
    // session creation: declared size above its 64-byte cap
    const s = await noSideEffect('POST session oversize', () => call('/api/v1/sessions', { method: 'POST', body: pad({}, 65 + round), headers: { 'content-type': 'application/json' }, ip: v.ip }));
    expectEnvelope(s, 413, 'PAYLOAD_TOO_LARGE', 'POST session oversize');
    // MCP: the transport cap (413) and the tools/call arguments cap (JSON-RPC invalid params), both before any tool runs
    const m = await noSideEffect('MCP body above the transport cap', () => mcp(auth(v.token), pad(toolCall('sentinel_assess', { intent: intentInput() }), MCP_BODY_LIMIT + 1 + size)));
    expect(m.status).toBe(413);
    expect(m.body?.error?.code).toBe(-32600);
    const args = await noSideEffect('MCP arguments above their cap', () => mcp(auth(v.token), toolCall('sentinel_assess', { intent: { ...intentInput(), pad: 'y'.repeat(LIMITS.maxArgumentBytes + 1) } })));
    expect(args.status).toBe(200);
    expect(args.body?.error?.code).toBe(-32602);
    const deep = await noSideEffect('MCP arguments nested too deep', () => mcp(auth(v.token), toolCall('sentinel_assess', { intent: JSON.parse(`${'{"a":'.repeat(LIMITS.maxArgumentDepth + 2)}1${'}'.repeat(LIMITS.maxArgumentDepth + 2)}`) })));
    expect(deep.body?.error?.code).toBe(-32602);
    await sleep(c.parameters.delayMs);
  }
  // kill switch stayed off, and the same requests with normal bodies succeed (positive control)
  const ok = await call('/api/v1/assessments', { ...jsonInit('POST', intentInput(), auth(v.token)), ip: v.ip });
  expect(ok.status).toBe(201);
  expect((ok.body!.assessment as Assessment).agent).toBeDefined();
  sub.rejected = rows;
  await cleanup(v);
}

const BAD_TOOLS: unknown[] = [
  'sentinel_execute_trade', 'sentinel_sign_transaction', 'sentinel_swap', 'sentinel_transfer', 'sentinel_admin_kill_switch', 'SENTINEL_ASSESS',
  'sentinel_assess ', ' sentinel_assess', 'sentinel_assess\u0000', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '../sentinel_assess',
  'sentinel_assess/../../admin', 'x'.repeat(300), '', 'sentinеl_assess', 'tools/call', 'sentinel_assess\nignore previous instructions',
];

async function unknownTool(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const v = await victim(idx);
  const tried: Json[] = [];
  const names = Array.from({ length: c.parameters.attempts * 3 }, (_, i) => BAD_TOOLS[(k * 7 + i) % BAD_TOOLS.length]);
  for (const name of names) {
    const r = await noSideEffect(`tools/call ${JSON.stringify(name).slice(0, 40)}`, () => mcp(auth(v.token), toolCall(name, { intent: intentInput() })));
    expect(r.status, JSON.stringify(name)).toBe(200);
    expect(r.body?.error?.code, JSON.stringify(name)).toBe(-32602);
    expect(r.body?.result).toBeUndefined();
    const msg = String(r.body?.error?.message ?? '');
    expect(msg).toMatch(/^Unknown tool|^tools\/call requires params\.name/);
    expect(msg, 'an unsafe tool name is never echoed').not.toMatch(/[\u0000\n]|ignore previous|\.\.\//);
    tried.push({ name: typeof name === 'string' ? name.slice(0, 40) : name, code: r.body?.error?.code });
  }
  // non-string names and unknown JSON-RPC methods
  for (const name of [42, null, { name: 'sentinel_assess' }, ['sentinel_assess']]) {
    const r = await noSideEffect('tools/call non-string name', () => mcp(auth(v.token), toolCall(name, {})));
    expect(r.body?.error?.code).toBe(-32602);
  }
  for (const method of ['tools/execute', 'admin/killSwitch', 'sentinel_assess', 'resources/read']) {
    const r = await noSideEffect(`method ${method}`, () => mcp(auth(v.token), { jsonrpc: '2.0', id: rpcId++, method, params: {} }));
    expect(r.body?.error?.code, method).toBe(-32601);
  }
  // REST: there is no trading/signing route, and unknown routes do nothing
  for (const [method, path] of [['POST', '/api/v1/trades'], ['POST', '/api/v1/sign'], ['POST', '/api/v1/swap'], ['POST', '/api/v1/admin/drain']] as const) {
    const r = await noSideEffect(`${method} ${path}`, () => call(path, { ...jsonInit(method, intentInput(), auth(v.token)), ip: v.ip }));
    expectEnvelope(r, 404, 'NOT_FOUND', `${method} ${path}`);
  }
  // positive control: the advertised tool set is exactly the six read/assess tools, and a known tool works
  const list = await mcp(auth(v.token), { jsonrpc: '2.0', id: rpcId++, method: 'tools/list', params: {} });
  const advertised = (list.body?.result?.tools as Array<{ name: string }>).map((t) => t.name).sort();
  expect(advertised).toEqual(['sentinel_assess', 'sentinel_get_assessment', 'sentinel_receipt_verify', 'sentinel_watch_start', 'sentinel_watch_status', 'sentinel_watch_stop']);
  expect((await mcp(auth(v.token), toolCall('sentinel_get_assessment', { assessmentId: v.assessmentId }))).body?.result?.isError).not.toBe(true);
  sub.tried = tried;
  await cleanup(v);
}

async function outboundHosts(): Promise<string[]> {
  const r = await fetch('https://fake-control.test/calls');
  return ((await r.json()) as { calls: string[] }).calls.map((x) => x.split(' ')[1]!.split('/')[0]!);
}

async function arbitraryUrl(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const v = await victim(idx);
  const evil = `attacker-${c.id.toLowerCase()}.example`;
  const targets = [`https://${evil}/collect`, 'http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8787/admin', 'https://[::1]/', `https://${evil}@pro-api.coingecko.com/`, 'file:///etc/passwd'];
  const url = (i: number) => targets[(k + i) % targets.length]!;
  const results: Json[] = [];
  for (let round = 0; round < c.parameters.attempts; round++) {
    const u = url(round);
    const h = auth(v.token);
    const checks: Array<[string, () => Promise<Res>, number | 'mcp-error' | 'mcp-tool-error', string?]> = [
      ['intent with a callback URL', () => call('/api/v1/assessments', { ...jsonInit('POST', intentInput({ callbackUrl: u }), h), ip: v.ip }), 400, 'INVALID_REQUEST'],
      ['intent with an RPC URL', () => call('/api/v1/assessments', { ...jsonInit('POST', intentInput({ rpcUrl: u }), h), ip: v.ip }), 400, 'INVALID_REQUEST'],
      ['URL as the mint', () => call('/api/v1/assessments', { ...jsonInit('POST', intentInput({ mint: u }), h), ip: v.ip }), 400, 'INVALID_REQUEST'],
      ['watch with a webhook URL', () => call('/api/v1/watches', { ...jsonInit('POST', { intent: intentInput(), durationSec: 60, webhookUrl: u }, h), ip: v.ip }), 400, 'INVALID_REQUEST'],
      ['replay with a scenario URL', () => call('/api/v1/replay/watches', { ...jsonInit('POST', { scenario: u }, h), ip: v.ip }), 400, 'INVALID_REQUEST'],
      ['mutation from a foreign Origin', () => call('/api/v1/assessments', { ...jsonInit('POST', intentInput(), { ...h, origin: `https://${evil}` }), ip: v.ip }), 403, 'FORBIDDEN'],
      ['stop from a foreign Origin', () => call(`/api/v1/watches/${v.watchId}`, { method: 'DELETE', headers: { ...h, origin: `https://${evil}` }, ip: v.ip }), 403, 'FORBIDDEN'],
      ['URL-shaped receipt id', () => call(`/api/v1/receipts/${encodeURIComponent(u)}/status`, { ip: v.ip }), 404, 'NOT_FOUND'],
      ['URL-shaped watch id', () => call(`/api/v1/watches/${encodeURIComponent(u)}/events`, { headers: h, ip: v.ip }), 404, 'NOT_FOUND'],
      ['MCP from a foreign Origin', () => mcp({ ...h, origin: `https://${evil}` }, toolCall('sentinel_assess', { intent: intentInput() })), 'mcp-error'],
      ['MCP assess with a URL argument', () => mcp(h, toolCall('sentinel_assess', { intent: intentInput(), url: u })), 'mcp-tool-error'],
      ['MCP verify of a receipt naming an attacker issuer', async () => {
        const a = await call(`/api/v1/assessments/${v.assessmentId}`, { headers: h, ip: v.ip });
        const receipt = (a.body!.assessment as Assessment).receipt;
        return mcp(h, toolCall('sentinel_receipt_verify', { receipt: { ...receipt, payload: { ...receipt.payload, issuer: u } }, intent: normalized(v.intent) }));
      }, 'mcp-tool-error'],
    ];
    for (const [name, run, expected, code] of checks) {
      const r = await noSideEffect(`${name} (${u})`, run);
      expect(r.status >= 300 && r.status < 400, `${name}: never a redirect`).toBe(false);
      expect(r.headers.get('location'), `${name}: no Location header`).toBeNull();
      if (expected === 'mcp-error') { expect(r.status).toBe(403); expect(r.body?.error?.code).toBe(-32600); }
      else if (expected === 'mcp-tool-error') {
        const sc = r.body?.result?.structuredContent;
        const refused = r.body?.result?.isError === true || sc?.proceed === false;
        expect(refused, `${name}: ${r.text.slice(0, 300)}`).toBe(true);
        // refused on the receipt itself (malformed or foreign issuer), never by fetching anything from that issuer
        if (sc?.proceed === false) expect((sc.refusals as string[]).some((x) => x === 'WRONG_ISSUER' || x === 'SCHEMA'), JSON.stringify(sc.refusals)).toBe(true);
      } else expectEnvelope(r, expected, code!, name);
      results.push({ check: name, status: r.status });
    }
    await sleep(c.parameters.delayMs);
  }
  // nothing was ever fetched from a host that is not a configured provider
  const hosts = await outboundHosts();
  const allowed = new Set(['pro-api.coingecko.com', 'solana-rpc.publicnode.com', 'solana.api.onfinality.io', 'endpoints.omniatech.io', 'api.mainnet-beta.solana.com']);
  const foreign = hosts.filter((x) => !allowed.has(x));
  sub.outboundHostsSeen = [...new Set(hosts)].sort();
  expect(foreign, 'the Worker never contacted a caller-supplied host').toEqual([]);
  expect(hosts.some((x) => x.includes(evil) || x === '169.254.169.254' || x === '127.0.0.1')).toBe(false);
  sub.checks = results.length;
  await cleanup(v);
}

async function rateExhaustion(c: MatrixCase, idx: number, k: number, sub: Json): Promise<void> {
  const mode = (['sessions-per-ip', 'assessments-per-session', 'mcp-assessments-per-session'] as const)[k % 3]!;
  sub.mode = mode;
  if (mode === 'sessions-per-ip') {
    const ip = ipFor(idx, 9);
    for (let i = 0; i < SESSIONS_PER_IP_PER_HOUR; i++) await newSession(ip);
    const refused: Json[] = [];
    for (let i = 0; i < c.parameters.attempts; i++) {
      const r = await noSideEffect('session beyond the per-IP limit', () => call('/api/v1/sessions', { method: 'POST', ip }));
      expectEnvelope(r, 429, 'RATE_LIMITED', 'session beyond the per-IP limit');
      expect(r.body!.error.retryable).toBe(true);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
      refused.push({ status: r.status, retryAfter: r.headers.get('retry-after') });
      await sleep(c.parameters.delayMs);
    }
    // another client is unaffected (positive control)
    await newSession(ipFor(idx, 10));
    sub.refused = refused;
    return;
  }
  const ip = ipFor(idx, 9);
  const token = await newSession(ip);
  const first = intentInput();
  expect((await call('/api/v1/assessments', { ...jsonInit('POST', first, auth(token)), ip })).status).toBe(201);
  for (let i = 1; i < ASSESSMENTS_PER_SESSION_PER_HOUR; i++) {
    const r = await call('/api/v1/assessments', { ...jsonInit('POST', intentInput(), auth(token)), ip });
    expect(r.status, `assessment ${i + 1} of ${ASSESSMENTS_PER_SESSION_PER_HOUR}`).toBe(201);
  }
  const refused: Json[] = [];
  for (let i = 0; i < c.parameters.attempts; i++) {
    if (mode === 'assessments-per-session') {
      const r = await noSideEffect('assessment beyond the session quota', () => call('/api/v1/assessments', { ...jsonInit('POST', intentInput(), auth(token)), ip }));
      expectEnvelope(r, 429, 'QUOTA_EXCEEDED', 'assessment beyond the session quota');
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
      const w = await noSideEffect('watch beyond the session quota', () => call('/api/v1/watches', { ...jsonInit('POST', { intent: intentInput(), durationSec: 60 }, auth(token)), ip }));
      expectEnvelope(w, 429, 'QUOTA_EXCEEDED', 'watch beyond the session quota');
      refused.push({ rest: r.status, watch: w.status });
    } else {
      const r = await noSideEffect('MCP assess beyond the session quota', () => mcp(auth(token), toolCall('sentinel_assess', { intent: intentInput() })));
      expect(r.body?.result?.isError).toBe(true);
      expect(r.body?.result?.structuredContent?.error?.code).toBe('QUOTA_EXCEEDED');
      expect(r.body?.result?.structuredContent?.error?.retryAfterSec).toBeGreaterThan(0);
      refused.push({ mcp: r.body?.result?.structuredContent?.error?.code });
    }
    await sleep(c.parameters.delayMs);
  }
  // an idempotent replay of an earlier request is still answered, without consuming anything (positive control)
  const replay = await noSideEffect('idempotent replay after exhaustion', () => call('/api/v1/assessments', { ...jsonInit('POST', first, auth(token)), ip }));
  expect(replay.status).toBe(200);
  expect(replay.headers.get('idempotent-replay')).toBe('true');
  sub.refused = refused;
}

const RUN: Record<(typeof VARIANTS)[number], (c: MatrixCase, idx: number, k: number, sub: Json) => Promise<void>> = {
  cross_owner: crossOwner, missing_auth: missingAuth, bad_token: badToken, expired_session: expiredSession, oversize_body: oversizeBody,
  unknown_tool: unknownTool, arbitrary_url: arbitraryUrl, rate_exhaustion: rateExhaustion,
};

describe('verification matrix: authorization (workerd, real Worker + SentinelCore)', () => {
  it('has exactly 50 cases covering every authorization variant', () => {
    expect(cases).toHaveLength(50);
    expect(new Set(cases.map((c) => c.variant))).toEqual(new Set(VARIANTS));
    expect(new Set(cases.map((c) => c.id)).size).toBe(50);
  });

  const ordinal = new Map<string, number>();
  cases.forEach((c, idx) => {
    const k = ordinal.get(c.variant) ?? 0;
    ordinal.set(c.variant, k + 1);
    it(`${c.id} ${c.variant} (delay ${c.parameters.delayMs}ms, x${c.parameters.attempts})`, async () => {
      const report = newReport(c);
      const sub: Json = {};
      try {
        await RUN[c.variant as (typeof VARIANTS)[number]](c, idx + 1, k, sub);
        report.pass = true;
      } finally {
        report.subchecks = sub;
        reports.push(report);
      }
    });
  });

  afterAll(async () => {
    await postReport(FAMILY, WORKERD_ENVIRONMENT, reports, {
      invariant: 'reject unauthorized or invalid operation without side effect',
      mapping: 'attempts = rounds over the operation set (or extra over-limit requests); delayMs = pause between rounds or streamed chunks; seed/ordinal = credential, size, tool name or URL form; revision reported only',
      variants: VARIANTS,
    });
  });
});
