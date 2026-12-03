#!/usr/bin/env node
// Push every chunk listed in dist/deploy/manifest.json to the content-addressed relay (PUT /__stage/<sha256>).
// The relay accepts only hashes that an authenticated Cloudflare API call listed as expected, together with that deploy's stage
// token: STAGE_TOKEN (environment) must hold the `token` of the expected record. It is sent only in the x-stage-token header and
// never printed. No Cloudflare credential is sent.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const base = process.argv[2] ?? 'https://meku-sentinel.mekusi-team.workers.dev';
const token = process.env.STAGE_TOKEN ?? '';
if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
  console.error('STAGE_TOKEN must be set to the token of this deploy\'s expected record (32..128 characters A-Z a-z 0-9 _ -).');
  process.exit(2);
}
const headers = { 'content-type': 'text/plain; charset=utf-8', 'x-stage-token': token };
// The relay caches the expected record (or its absence) for 30 s per isolate: a 404/403 right after the record was written is
// retried for up to 40 s.
const started = Date.now();
async function stage(hash, body) {
  for (;;) {
    const r = await fetch(`${base}/__stage/${hash}`, { method: 'PUT', body, headers });
    if ((r.status !== 404 && r.status !== 403) || Date.now() - started > 40_000) return r;
    await r.body?.cancel();
    await new Promise((res) => setTimeout(res, 5_000));
  }
}
const m = JSON.parse(readFileSync('dist/deploy/manifest.json', 'utf8'));
const files = readdirSync('dist/deploy/chunks');
let ok = 0;
for (const c of m.chunks) {
  const f = files.find((x) => x.startsWith(`${String(c.index).padStart(2, '0')}-${c.sha256.slice(0, 16)}`));
  const text = JSON.parse(readFileSync(`dist/deploy/chunks/${f}`, 'utf8'));
  if (createHash('sha256').update(text).digest('hex') !== c.sha256) throw new Error(`local chunk ${c.index} hash mismatch`);
  const r = await stage(c.sha256, text);
  console.log(`chunk ${c.index} ${c.sha256.slice(0, 16)} -> ${r.status}`);
  if (r.status === 204) ok++;
}
// the deploy manifest itself (minus UI asset details), content-addressed too, so the assemble call only needs its hash
const minimal = JSON.stringify({ name: m.name, gitSha: m.gitSha, dirty: m.dirty, bundleSha256: m.bundleSha256, compatibility_date: m.compatibility_date, bindings: m.bindings, migrations: m.migrations, chunks: m.chunks.map((c) => ({ index: c.index, sha256: c.sha256 })) });
const mh = createHash('sha256').update(minimal).digest('hex');
const mr = await stage(mh, minimal);
console.log(`manifest ${mh.slice(0, 16)} -> ${mr.status}`);
console.log(JSON.stringify({ staged: ok, total: m.chunks.length, manifestSha256: mh, gitSha: m.gitSha, bundleSha256: m.bundleSha256 }));
process.exit(ok === m.chunks.length && mr.status === 204 ? 0 : 1);
