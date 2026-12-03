#!/usr/bin/env node
/**
 * Live CoinGecko WebSocket evidence through a hosted watch (gates G10/G11), using only the public API.
 * Starts one watch (default JUP, 120 s), reads its SSE events for the whole watch, polls the watch status and /api/v1/health
 * (stream state, WebSocket message counter) six times, and prints one JSON document. No session token is kept; the CoinGecko key
 * is a Worker secret and never leaves Cloudflare.
 *
 *   NODE_USE_ENV_PROXY=1 node scripts/ws-live-evidence.mjs [mint] [durationSec] > docs/evidence/ws-live-<UTC>Z.json
 */
import { randomBytes } from 'node:crypto';
const ORIGIN = 'https://meku-sentinel.mekusi-team.workers.dev';
const MINT = process.argv[2] ?? 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const DUR = Number(process.argv[3] ?? 120);
const iso = () => new Date().toISOString();
async function http(method, path, { token, body } = {}) {
  const h = {}; if (token) h.authorization = `Bearer ${token}`; if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, json: j };
}
const out = { tool: 'scripts/ws-live-evidence.mjs', origin: ORIGIN, mint: MINT, durationSec: DUR, startedAt: iso(), polls: [], events: [] };
const h0 = await http('GET', '/api/v1/health');
out.buildSha = h0.json?.buildSha; out.healthBefore = { coingeckoWs: h0.json?.providers?.coingeckoWs, wsDailyMessages: h0.json?.budget?.wsDailyMessages };
const s = await http('POST', '/api/v1/sessions', { body: {} });
const token = s.json.sessionToken;
const intent = { chain: 'solana', mint: MINT, side: 'ACQUIRE', usdNotional: '200', policyId: 'demo-conservative-v1', requestId: `req_ws_${randomBytes(9).toString('base64url')}` };
const w = await http('POST', '/api/v1/watches', { token, body: { intent, durationSec: DUR } });
const wid = w.json?.watch?.watchId; out.watchStart = { status: w.status, lifecycle: w.json?.watch?.lifecycle, stream: w.json?.watch?.stream, expiresAt: w.json?.watch?.expiresAt };
const expiresAt = Date.parse(w.json?.watch?.expiresAt);
const poll = async (label) => {
  const g = await http('GET', `/api/v1/watches/${wid}`, { token }); const h = await http('GET', '/api/v1/health');
  out.polls.push({ at: iso(), label, lifecycle: g.json?.watch?.lifecycle, stream: g.json?.watch?.stream, degraded: g.json?.watch?.degraded ?? null, healthWs: h.json?.providers?.coingeckoWs, wsDailyMessages: h.json?.budget?.wsDailyMessages });
};
// SSE reader for the whole watch
const ac = new AbortController(); setTimeout(() => ac.abort(), expiresAt - Date.now() + 40_000);
const sse = (async () => {
  try {
    const r = await fetch(`${ORIGIN}/api/v1/watches/${wid}/events`, { headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' }, signal: ac.signal });
    const dec = new TextDecoder(); let buf = '';
    for await (const c of r.body) {
      buf += dec.decode(c, { stream: true }); let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const b = buf.slice(0, i); buf = buf.slice(i + 2); const ev = { id: null, event: null, data: '' };
        for (const l of b.split('\n')) { if (l.startsWith('id:')) ev.id = l.slice(3).trim(); else if (l.startsWith('event:')) ev.event = l.slice(6).trim(); else if (l.startsWith('data:')) ev.data += l.slice(5).trim(); }
        if (!ev.event) continue;
        let d = null; try { d = JSON.parse(ev.data); } catch {}
        const keep = ['RECHECK_TRIGGERED', 'STREAM_RESTORED', 'STREAM_DEGRADED', 'WATCH_EXPIRED', 'WATCH_STARTED'].includes(ev.event);
        out.events.push({ id: ev.id, event: ev.event, receivedAt: iso(), at: d?.at ?? null, revision: d?.revision ?? null, data: keep ? (d?.data ?? null) : undefined, decision: d?.data?.decision ?? undefined });
        if (ev.event === 'WATCH_EXPIRED') { ac.abort(); return; }
      }
    }
  } catch {}
})();
await poll('after start');
for (let t = 0; t < 4; t++) { await new Promise((r) => setTimeout(r, Math.max(5_000, (expiresAt - Date.now()) / (5 - t)))); await poll(`during ${t + 1}`); }
await sse;
await new Promise((r) => setTimeout(r, 5_000));
await poll('after expiry');
out.finishedAt = iso();
out.note = 'Hypothetical intent only. Session token not kept. The CoinGecko key is a Worker secret and never leaves Cloudflare.';
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
