#!/usr/bin/env node
/**
 * Live market sample (gates G04 and G06): one hypothetical ACQUIRE assessment per mint against a hosted SENTINEL, using the
 * hosted Worker's own CoinGecko and Solana access (no key on this machine). Every attempt is recorded, whatever the outcome.
 * Per mint it keeps: decision, reasons, coverage, the market facts (network, pool, pool sides, counterpart, reserve, prices
 * with their source timestamps and provenance links) and every provider call (route template, outcome, HTTP status, ms).
 *
 *   node scripts/live-market-sample.mjs [origin] [--mint <mint>]... [--usd 250] [--parallel] [--out <file>]
 * --parallel sends every assessment at once (overlapping collections, e.g. the same heavy mint three times) instead of one by one.
 * Without --mint it assesses the server's curated demo mints (GET /api/v1/demo/mints: a liquid reference and a long-tail
 * mint selected live from CoinGecko trending pools). Writes docs/evidence/live-market-<UTC>Z.json; no session token is kept.
 * Exit 0 when every assessment returned 201 (the decision itself is not judged here).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const ORIGIN = (args[0] && !args[0].startsWith('--') ? args[0] : 'https://meku-sentinel.mekusi-team.workers.dev').replace(/\/+$/, '');
if (!/^https:\/\/[a-z0-9.-]+$/i.test(ORIGIN)) { process.stderr.write('origin must be an https origin\n'); process.exit(2); }
const USD = val('--usd', '250');
const PARALLEL = args.includes('--parallel');
const mintsArg = args.flatMap((a, i) => (a === '--mint' && args[i + 1] ? [args[i + 1]] : []));
const started = new Date();
const stamp = started.toISOString().replace(/[:]/g, '').slice(0, 15);

async function http(method, path, { token, body } = {}) {
  const h = {};
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const t = Date.now();
  const r = await fetch(`${ORIGIN}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: r.status, json, ms: Date.now() - t };
}

const MARKET = /^ev:market\.(pool_selected|pool_orientation|pool_counterpart|pool_reserve_usd|pool_candidates|price_primary|price_secondary|holders_top20_pct|token_symbol)$/;
const fact = (f) => ({ id: f.id, status: f.status, source: f.source, route: f.route, pool: f.pool ?? null, value: f.value ?? null, unit: f.unit ?? null, observedAt: f.observedAt ?? null, fetchedAt: f.fetchedAt ?? null, provenanceUrl: f.provenanceUrl ?? null });

const health = (await http('GET', '/api/v1/health')).json;
const mints = mintsArg.length > 0 ? mintsArg.map((m) => ({ mint: m, label: 'command line', selection: 'given with --mint' })) : (await http('GET', '/api/v1/demo/mints')).json?.mints ?? [];
const s = await http('POST', '/api/v1/sessions', { body: {} });
if (s.status !== 201 || !s.json?.sessionToken) { process.stderr.write(`session failed: ${s.status}\n`); process.exit(1); }
const token = s.json.sessionToken;

async function assess(m) {
  const intent = { chain: 'solana', mint: m.mint, side: 'ACQUIRE', usdNotional: USD, policyId: 'demo-conservative-v1', requestId: `req_lm_${randomBytes(9).toString('base64url')}` };
  const at = new Date().toISOString();
  const r = await http('POST', '/api/v1/assessments', { token, body: intent });
  const a = r.json?.assessment ?? null;
  const facts = a?.evidence?.facts ?? a?.facts ?? [];
  const ai = a?.agent ?? null;
  return {
    mint: m.mint, label: m.label, selection: m.selection, at, httpStatus: r.status, wallMs: r.ms,
    decision: a?.decision ?? null, reasons: (a?.reasons ?? []).map((x) => `${x.severity}:${x.code}`), coverage: a?.coverage ?? null,
    network: facts.find((f) => f.id === 'ev:chain.genesis')?.value ?? null,
    market: facts.filter((f) => MARKET.test(f.id)).map(fact),
    receipt: a?.receipt ? { id: a.receipt.receiptId ?? a.receipt.id ?? null, kid: a.receipt.kid ?? a.receipt.protected?.kid ?? null } : null,
    providerCalls: (a?.providerCalls ?? []).map((c) => `${c.provider} ${c.route} -> ${c.outcome}${c.httpStatus ? ` ${c.httpStatus}` : ''} ${c.ms}ms`),
    ai: ai ? { status: ai.status, model: ai.model, modelCalls: (ai.modelCalls ?? []).map((c) => `${c.phase}:${c.ok ? 'ok' : `fail(${c.error ?? ''})`}:${c.ms}ms`), toolCalls: (ai.toolCalls ?? []).map((t) => `${t.tool}:${t.outcome}`) } : null,
    timings: a?.timings ?? null,
    error: a ? null : r.json?.error ?? null,
  };
}

const runs = [];
const report = (x) => process.stderr.write(`${x.mint} -> ${x.httpStatus} ${x.decision ?? x.error?.code ?? ''} (${x.wallMs} ms)\n`);
if (PARALLEL) {
  for (const x of await Promise.all(mints.map((m) => assess(m)))) { runs.push(x); report(x); }
} else {
  for (const m of mints) { const x = await assess(m); runs.push(x); report(x); }
}

const out = {
  tool: 'scripts/live-market-sample.mjs', origin: ORIGIN, startedAt: started.toISOString(), finishedAt: new Date().toISOString(),
  buildSha: health?.buildSha ?? null, policyHash: health?.policy?.hash ?? null, coingeckoRest: health?.providers?.coingeckoRest ?? null,
  usdNotional: USD, parallel: PARALLEL, note: 'Hypothetical intents only. SENTINEL never trades, holds keys, signs transactions or moves funds. Session token not kept.',
  runs,
};
const file = val('--out', join(ROOT, 'docs', 'evidence', `live-market-${stamp}Z.json`));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ file: file.replace(`${ROOT}/`, ''), buildSha: out.buildSha, runs: runs.map((x) => ({ mint: x.mint, status: x.httpStatus, decision: x.decision })) })}\n`);
process.exit(runs.length > 0 && runs.every((x) => x.httpStatus === 201) ? 0 : 1);
