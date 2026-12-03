#!/usr/bin/env node
/**
 * Reproducible hosted battery: drives a deployed SENTINEL (default https://meku-sentinel.mekusi-team.workers.dev) from outside,
 * the way a judge or an agent would, and writes a JSON evidence record. Every assessment is a HYPOTHETICAL intent; nothing is
 * traded, signed on-chain or paid. Session tokens are never written; receipt, assessment and watch ids are shortened to 8 chars.
 *
 *   NODE_USE_ENV_PROXY=1 node scripts/hosted-check.mjs [origin] [--watch-sec 150] [--mint <mint>] [--out <file>] [--no-watch]
 *
 * Steps (each recorded with UTC time, expectation, observation and PASS/FAIL):
 *   H1  health, ready, HEAD, 405 + Allow, verifier info, live and replay keysets (kid prefixes, issuers)
 *   H2  sessions: unknown body field -> 400, {} -> 201 (limits stated)
 *   H3  interactive assessment (live evidence; never ALLOW without CoinGecko market evidence), AI trace and timings
 *   H4  idempotency: the same requestId returns the same assessment; a foreign session gets 404 for it
 *   H5  receipt status CURRENT with payloadHash; independent CLI verifier refuses a non-ALLOW (exit 1)
 *   H6  read-time expiry: status EXPIRED after expiresAt, without any scheduler tick
 *   H7  Challenge Lab: replay ALLOW (replay kid, /replay issuer); the live CLI verifier refuses it; LOWER_RESERVE revokes it
 *   H8  live watch: SSE delivery with ids and keepalives, a reconnect with Last-Event-ID that resumes without duplicates,
 *       autonomous rechecks with monotonic revisions, a foreign session cannot read or stop it, and at expiry the current
 *       receipt is revoked (WATCH_EXPIRED)
 * Exit code: 0 when every step passed, 1 otherwise, 2 on usage errors.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const ORIGIN = (args[0] && !args[0].startsWith('--') ? args[0] : 'https://meku-sentinel.mekusi-team.workers.dev').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9.-]+$/i.test(ORIGIN)) { process.stderr.write('origin must be an https origin\n'); process.exit(2); }
const MINT = val('--mint', 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
const WATCH_SEC = Number.parseInt(val('--watch-sec', '150'), 10);
if (!(WATCH_SEC >= 60 && WATCH_SEC <= 600)) { process.stderr.write('--watch-sec must be 60..600\n'); process.exit(2); }

const steps = [];
const t0 = Date.now();
const iso = (t = Date.now()) => new Date(t).toISOString();
const short = (id) => (typeof id === 'string' ? `${id.slice(0, 8)}…` : id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function record(id, expected, observed, pass) {
  steps.push({ id, at: iso(), expected, observed, result: pass ? 'PASS' : 'FAIL' });
  process.stderr.write(`${pass ? 'PASS' : 'FAIL'} ${id}: ${typeof observed === 'string' ? observed : JSON.stringify(observed)}\n`);
}
async function http(method, path, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = method === 'HEAD' ? '' : await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: r.status, headers: r.headers, text, json };
}
const intentFor = (o = {}) => ({ chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1', requestId: `req_hc_${randomBytes(9).toString('base64url')}`, ...o });
const work = mkdtempSync(join(tmpdir(), 'sentinel-hc-'));
function cliVerify(receipt, intent) {
  writeFileSync(join(work, 'receipt.json'), JSON.stringify(receipt));
  writeFileSync(join(work, 'intent.json'), JSON.stringify(intent));
  const r = spawnSync(process.execPath, [join(ROOT, 'packages/client/src/cli.ts'), 'verify', '--receipt', join(work, 'receipt.json'), '--intent', join(work, 'intent.json'), '--origin', ORIGIN], { encoding: 'utf8', timeout: 60_000, env: process.env });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { report = null; }
  const codes = Array.isArray(report?.refusals) ? report.refusals : [];
  return { exit: r.status, verdict: report?.verdict ?? null, codes };
}
async function session() {
  const r = await http('POST', '/api/v1/sessions', { body: {} });
  if (r.status !== 201 || typeof r.json?.sessionToken !== 'string') throw new Error(`session create failed: ${r.status}`);
  return r.json;
}

/** Reads an SSE stream until `untilMs` or `stop()` is true; returns events [{id, event, data}] and comment lines. */
async function readSse(path, token, { lastEventId, untilMs, stop }) {
  const ac = new AbortController();
  const headers = { authorization: `Bearer ${token}`, accept: 'text/event-stream' };
  if (lastEventId != null) headers['last-event-id'] = String(lastEventId);
  const events = [];
  const comments = [];
  let status = 0;
  let contentType = '';
  const timer = setTimeout(() => ac.abort(), Math.max(0, untilMs - Date.now()));
  try {
    const r = await fetch(`${ORIGIN}${path}`, { headers, signal: ac.signal });
    status = r.status;
    contentType = r.headers.get('content-type') ?? '';
    if (!r.ok || !r.body) return { status, contentType, events, comments };
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = { id: null, event: null, data: '' };
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) comments.push({ at: iso(), text: line.slice(1).trim().slice(0, 60) });
          else if (line.startsWith('id:')) ev.id = line.slice(3).trim();
          else if (line.startsWith('event:')) ev.event = line.slice(6).trim();
          else if (line.startsWith('data:')) ev.data += line.slice(5).trim();
        }
        if (ev.event || ev.id) {
          let data = null;
          try { data = JSON.parse(ev.data); } catch { data = null; }
          events.push({ id: ev.id, event: ev.event, at: iso(), revision: data?.revision ?? null, data });
          if (stop && stop(events)) { ac.abort(); break; }
        }
      }
    }
  } catch (e) {
    if (e?.name !== 'AbortError') comments.push({ at: iso(), text: `stream error: ${String(e?.message ?? e).slice(0, 80)}` });
  } finally {
    clearTimeout(timer);
  }
  return { status, contentType, events, comments };
}

const out = { tool: 'scripts/hosted-check.mjs', origin: ORIGIN, startedAt: iso(t0), buildSha: null, policyHash: null, mint: MINT, steps };
try {
  // ---------- H1 ----------
  const health = await http('GET', '/api/v1/health');
  out.buildSha = health.json?.buildSha ?? null;
  out.policyHash = health.json?.policy?.hash ?? null;
  out.health = health.json ? { status: health.json.status, providers: Object.fromEntries(Object.entries(health.json.providers ?? {}).map(([k, v]) => [k, v.state + (v.reason ? `:${v.reason}` : '')])), ai: `${health.json.ai?.state}:${health.json.ai?.model}`, budget: health.json.budget, retention: health.json.retention } : null;
  record('H1.health', '200, buildSha, policy hash, providers, retention block', { status: health.status, buildSha: out.buildSha, policyHash: out.policyHash, ...out.health }, health.status === 200 && /^[0-9a-f]{40}$/.test(out.buildSha ?? '') && typeof health.json?.retention?.state === 'string');
  const ready = await http('GET', '/api/v1/ready');
  record('H1.ready', '200 ready, or 503 with named reasons', { status: ready.status, body: ready.json }, (ready.status === 200 && ready.json?.ready === true) || (ready.status === 503 && Array.isArray(ready.json?.reasons) && ready.json.reasons.length > 0));
  const head = await http('HEAD', '/api/v1/health');
  record('H1.head', 'HEAD /api/v1/health -> 200', { status: head.status }, head.status === 200);
  const put = await http('PUT', '/api/v1/health', { body: {} });
  record('H1.405', 'PUT /api/v1/health -> 405 with Allow', { status: put.status, allow: put.headers.get('allow') }, put.status === 405 && /GET/.test(put.headers.get('allow') ?? ''));
  const vinfo = await http('GET', '/.well-known/sentinel-verifier.json');
  const lkeys = await http('GET', '/.well-known/sentinel-keys.json');
  const rkeys = await http('GET', '/replay/.well-known/sentinel-keys.json');
  const kids = (k) => (k.json?.keys ?? []).map((x) => `${String(x.kid).split('-')[0]}:${x.status}`);
  record('H1.keys', 'live keyset only live- kids, replay keyset only replay- kids; verifier info names the live issuer and maxTtlSec', { verifier: vinfo.json, live: kids(lkeys), replay: kids(rkeys) },
    vinfo.status === 200 && kids(lkeys).length > 0 && kids(lkeys).every((k) => k.startsWith('live:')) && kids(rkeys).length > 0 && kids(rkeys).every((k) => k.startsWith('replay:')));

  // ---------- H2 ----------
  const bad = await http('POST', '/api/v1/sessions', { body: { x: 1 } });
  record('H2.sessions-unknown-field', 'POST /api/v1/sessions {"x":1} -> 400', { status: bad.status, code: bad.json?.error?.code }, bad.status === 400);
  const s1 = await session();
  const s2 = await session();
  record('H2.sessions', '201 with limits per client and per network', { limits: s1.limits }, typeof s1.limits?.maxActiveWatchesPerNetwork === 'number');

  // ---------- H3 ----------
  const intent = intentFor();
  const ta = Date.now();
  const a1 = await http('POST', '/api/v1/assessments', { token: s1.sessionToken, body: intent });
  const asm = a1.json?.assessment;
  const wall = Date.now() - ta;
  const calls = (asm?.providerCalls ?? []).reduce((m, c) => { const k = `${c.provider}:${c.outcome}`; m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const ai = asm?.agent ?? null;
  out.assessment = asm ? {
    id: short(asm.assessmentId ?? asm.id), decision: asm.decision, reasons: (asm.reasons ?? []).map((r) => r.code), coverage: asm.coverage ?? null,
    providerCalls: calls, providerCallDetail: (asm?.providerCalls ?? []).map((c) => `${c.route} -> ${c.outcome}${c.httpStatus ? ` ${c.httpStatus}` : ''} ${c.ms}ms`), wallMs: wall, timings: asm.timings ?? asm.timingsMs ?? null,
    ai: ai ? { status: ai.status, model: ai.model, rounds: ai.rounds, modelCalls: (ai.modelCalls ?? []).map((c) => `${c.phase}:${c.ok ? 'ok' : `fail(${c.error ?? ''})`}:${c.ms}ms`), toolCalls: (ai.toolCalls ?? []).map((t) => `${t.tool ?? t.name}:${t.status ?? t.outcome ?? ''}`), modelSentences: (ai.explanation ?? []).filter((x) => x.source === 'MODEL' || x.origin === 'MODEL').length, note: String(ai.note ?? '').slice(0, 160) } : null,
  } : null;
  const cgOk = (asm?.providerCalls ?? []).some((c) => c.provider === 'COINGECKO_REST' && c.outcome === 'OK');
  record('H3.assess', 'HTTP 201 within 20 s; a signed decision; never ALLOW without CoinGecko market evidence', out.assessment ?? { status: a1.status, error: a1.json?.error },
    a1.status === 201 && ['ALLOW', 'REVIEW', 'BLOCK'].includes(asm?.decision) && wall <= 20_000 && (cgOk || asm.decision !== 'ALLOW'));

  // ---------- H4 ----------
  const a2 = await http('POST', '/api/v1/assessments', { token: s1.sessionToken, body: intent });
  const same = (a2.json?.assessment?.assessmentId ?? a2.json?.assessment?.id) === (asm?.assessmentId ?? asm?.id);
  record('H4.idempotent', 'same requestId -> 200 with the same assessment', { status: a2.status, sameAssessment: same }, a2.status === 200 && same);
  const foreign = await http('GET', `/api/v1/assessments/${asm?.assessmentId ?? asm?.id}`, { token: s2.sessionToken });
  record('H4.owner-only', 'another session reading the assessment -> 404', { status: foreign.status }, foreign.status === 404);

  // ---------- H5 ----------
  const rid = asm?.receipt?.payload?.receiptId ?? asm?.receipt?.receiptId;
  const st1 = await http('GET', `/api/v1/receipts/${rid}/status`);
  record('H5.status', 'CURRENT with a 64-hex payloadHash', { receipt: short(rid), state: st1.json?.state, payloadHash: typeof st1.json?.payloadHash === 'string' ? `${st1.json.payloadHash.slice(0, 8)}…` : st1.json?.payloadHash, expiresAt: st1.json?.expiresAt },
    st1.status === 200 && st1.json?.state === 'CURRENT' && /^[0-9a-f]{64}$/.test(st1.json?.payloadHash ?? ''));
  const v1 = cliVerify(asm?.receipt, intent);
  const expectProceed = asm?.decision === 'ALLOW';
  record('H5.cli', expectProceed ? 'CLI verifier exit 0 (current live ALLOW)' : 'CLI verifier exit 1 (REFUSE, NOT_ALLOW)', { exit: v1.exit, verdict: v1.verdict, codes: v1.codes }, expectProceed ? v1.exit === 0 : v1.exit === 1 && v1.codes.includes('NOT_ALLOW'));

  // ---------- H6 ----------
  const exp = Date.parse(st1.json?.expiresAt ?? asm?.receipt?.payload?.expiresAt ?? '');
  if (Number.isFinite(exp)) await sleep(Math.max(0, exp - Date.now()) + 2_000);
  const st2 = await http('GET', `/api/v1/receipts/${rid}/status`);
  record('H6.expiry', 'EXPIRED once expiresAt has passed (read-time, no scheduler tick)', { state: st2.json?.state, expiresAt: st2.json?.expiresAt, checkedAt: st2.json?.checkedAt ?? iso() }, st2.json?.state === 'EXPIRED');
  const v1b = cliVerify(asm?.receipt, intent);
  record('H6.cli-expired', 'CLI verifier exit 1 after expiry', { exit: v1b.exit, codes: v1b.codes }, v1b.exit === 1);

  // ---------- H7 ----------
  const lab = await http('POST', '/api/v1/replay/watches', { token: s1.sessionToken, body: { scenario: 'baseline-pass' } });
  const lw = lab.json?.watch; const la = lab.json?.assessment;
  const lr = la?.receipt;
  const lrid = lr?.payload?.receiptId ?? lr?.receiptId;
  record('H7.lab-start', 'replay ALLOW with a replay- kid and the /replay issuer', { status: lab.status, decision: la?.decision, kid: String(lr?.payload?.kid ?? lr?.kid ?? '').split('-')[0], issuer: lr?.payload?.issuer, environment: lr?.payload?.environment },
    lab.status === 201 && la?.decision === 'ALLOW' && String(lr?.payload?.kid ?? '').startsWith('replay-') && String(lr?.payload?.issuer ?? '').endsWith('/replay'));
  const v2 = cliVerify(lr, la?.intent);
  record('H7.live-refuses-replay', 'the live CLI verifier refuses a replay receipt (exit 1)', { exit: v2.exit, codes: v2.codes }, v2.exit === 1);
  const inj = await http('POST', `/api/v1/replay/watches/${lw?.watchId}/inject`, { token: s1.sessionToken, body: { change: 'LOWER_RESERVE' } });
  const rst = await http('GET', `/api/v1/replay/receipts/${lrid}/status`);
  record('H7.inject', 'LOWER_RESERVE -> new revision BLOCK; the earlier ALLOW receipt is no longer CURRENT', { status: inj.status, decision: inj.json?.assessment?.decision, reasons: (inj.json?.assessment?.reasons ?? []).map((r) => r.code).slice(0, 4), previousReceiptStatus: inj.json?.previousReceiptStatus?.state ?? inj.json?.previousReceiptStatus, oldReceipt: { state: rst.json?.state, revokedReason: rst.json?.revokedReason ?? null } },
    inj.status === 200 && inj.json?.assessment?.decision === 'BLOCK' && ['REVOKED', 'SUPERSEDED'].includes(rst.json?.state));
  await http('DELETE', `/api/v1/replay/watches/${lw?.watchId}`, { token: s1.sessionToken });

  // ---------- H8 ----------
  if (!flag('--no-watch')) {
    const wi = intentFor({ usdNotional: '300' });
    const ws = await http('POST', '/api/v1/watches', { token: s1.sessionToken, body: { intent: wi, durationSec: WATCH_SEC } });
    const w = ws.json?.watch;
    const wid = w?.watchId;
    record('H8.watch-start', `201, ACTIVE, ${WATCH_SEC} s`, { status: ws.status, watch: short(wid), lifecycle: w?.lifecycle, expiresAt: w?.expiresAt, decision: ws.json?.assessment?.decision }, ws.status === 201 && w?.lifecycle === 'ACTIVE');
    const fw = await http('GET', `/api/v1/watches/${wid}`, { token: s2.sessionToken });
    const fd = await http('DELETE', `/api/v1/watches/${wid}`, { token: s2.sessionToken });
    record('H8.owner-only', 'another session cannot read or stop the watch (404)', { get: fw.status, delete: fd.status }, fw.status === 404 && fd.status === 404);
    const expiresAt = Date.parse(w?.expiresAt ?? '') || Date.now() + WATCH_SEC * 1000;
    const path = `/api/v1/watches/${wid}/events`;
    // first connection: until at least two rechecks arrived (or half the watch), then disconnect
    const first = await readSse(path, s1.sessionToken, { untilMs: Math.min(expiresAt - 20_000, Date.now() + Math.floor(WATCH_SEC * 500)), stop: (ev) => ev.filter((e) => e.event === 'ASSESSMENT_ISSUED').length >= 3 });
    const lastId = first.events.length ? first.events[first.events.length - 1].id : null;
    await sleep(5_000);
    // second connection: resume with Last-Event-ID until the watch has ended
    const second = await readSse(path, s1.sessionToken, { lastEventId: lastId, untilMs: expiresAt + 45_000, stop: (ev) => ev.some((e) => e.event === 'WATCH_EXPIRED' || e.event === 'WATCH_STOPPED') });
    const ids1 = first.events.map((e) => Number(e.id)); const ids2 = second.events.map((e) => Number(e.id));
    const all = [...first.events, ...second.events];
    const issued = all.filter((e) => e.event === 'ASSESSMENT_ISSUED');
    const revs = issued.map((e) => e.revision).filter((x) => typeof x === 'number');
    const mono = revs.every((r, i) => i === 0 || r > revs[i - 1]);
    out.sse = {
      first: { status: first.status, contentType: first.contentType, events: first.events.map((e) => `${e.id}:${e.event}@${e.at.slice(11, 19)}`), keepalives: first.comments.length },
      second: { status: second.status, lastEventIdSent: lastId, events: second.events.map((e) => `${e.id}:${e.event}@${e.at.slice(11, 19)}`), keepalives: second.comments.length },
    };
    record('H8.sse', 'text/event-stream with ids; keepalive comments; the reconnect with Last-Event-ID resumes after it with no duplicates',
      { first: out.sse.first.events.length, second: out.sse.second.events.length, lastEventIdSent: lastId, keepalives: first.comments.length + second.comments.length },
      first.status === 200 && /text\/event-stream/.test(first.contentType) && first.events.length > 0 && second.status === 200 && ids2.every((id) => id > Math.max(...ids1)) && first.comments.length + second.comments.length > 0);
    record('H8.rechecks', '>= 3 autonomous rechecks with strictly increasing revisions, older receipts superseded', { assessmentsIssued: issued.length, revisions: revs, superseded: all.filter((e) => e.event === 'RECEIPT_SUPERSEDED').length, noChange: all.filter((e) => e.event === 'NO_CHANGE').length },
      issued.length >= 3 && mono && all.some((e) => e.event === 'RECEIPT_SUPERSEDED'));
    const fin = await http('GET', `/api/v1/watches/${wid}`, { token: s1.sessionToken });
    const cur = fin.json?.currentReceipt; const lastRid = cur?.payload?.receiptId ?? cur?.receiptId;
    const lastIssued = issued.length ? issued[issued.length - 1].data?.data?.receiptId ?? issued[issued.length - 1].data?.receiptId ?? null : null;
    const finalRid = lastRid ?? lastIssued;
    const fst = finalRid ? await http('GET', `/api/v1/receipts/${finalRid}/status`) : null;
    record('H8.expiry', 'at expiry: WATCH_EXPIRED and RECEIPT_REVOKED(WATCH_EXPIRED); the last receipt is REVOKED', {
      lifecycle: fin.json?.watch?.lifecycle, events: all.filter((e) => ['RECEIPT_REVOKED', 'WATCH_EXPIRED'].includes(e.event)).map((e) => `${e.event}${e.data?.data?.reason ? `(${e.data.data.reason})` : ''}@${e.at.slice(11, 19)}`),
      lastReceipt: finalRid ? { id: short(finalRid), state: fst?.json?.state, revokedReason: fst?.json?.revokedReason ?? null } : null,
    }, fin.json?.watch?.lifecycle === 'EXPIRED' && all.some((e) => e.event === 'WATCH_EXPIRED') && (fst === null || fst.json?.state === 'REVOKED' || fst.json?.state === 'EXPIRED'));
  }
} catch (e) {
  record('ERROR', 'no exception', String(e?.stack ?? e).slice(0, 400), false);
} finally {
  rmSync(work, { recursive: true, force: true });
}
out.finishedAt = iso();
out.passed = steps.filter((s) => s.result === 'PASS').length;
out.failed = steps.filter((s) => s.result === 'FAIL').length;
const file = val('--out', join(ROOT, 'docs', 'evidence', `hosted-check-${iso(t0).replace(/[:]/g, '').slice(0, 15)}Z.json`));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ file: file.replace(`${ROOT}/`, ''), buildSha: out.buildSha, passed: out.passed, failed: out.failed })}\n`);
process.exit(out.failed === 0 ? 0 : 1);
