#!/usr/bin/env node
// Push every chunk listed in dist/deploy/manifest.json to the content-addressed relay (PUT /__stage/<sha256>).
// The relay accepts only hashes that an authenticated Cloudflare API call listed as expected; nothing secret is sent.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
const base = process.argv[2] ?? 'https://meku-sentinel.mekusi-team.workers.dev';
const m = JSON.parse(readFileSync('dist/deploy/manifest.json', 'utf8'));
const files = readdirSync('dist/deploy/chunks');
let ok = 0;
for (const c of m.chunks) {
  const f = files.find((x) => x.startsWith(`${String(c.index).padStart(2, '0')}-${c.sha256.slice(0, 16)}`));
  const text = JSON.parse(readFileSync(`dist/deploy/chunks/${f}`, 'utf8'));
  if (createHash('sha256').update(text).digest('hex') !== c.sha256) throw new Error(`local chunk ${c.index} hash mismatch`);
  const r = await fetch(`${base}/__stage/${c.sha256}`, { method: 'PUT', body: text, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  console.log(`chunk ${c.index} ${c.sha256.slice(0, 16)} -> ${r.status}`);
  if (r.status === 204) ok++;
}
// the deploy manifest itself (minus UI asset details), content-addressed too, so the assemble call only needs its hash
const minimal = JSON.stringify({ name: m.name, gitSha: m.gitSha, dirty: m.dirty, bundleSha256: m.bundleSha256, compatibility_date: m.compatibility_date, bindings: m.bindings, migrations: m.migrations, chunks: m.chunks.map((c) => ({ index: c.index, sha256: c.sha256 })) });
const mh = createHash('sha256').update(minimal).digest('hex');
const mr = await fetch(`${base}/__stage/${mh}`, { method: 'PUT', body: minimal, headers: { 'content-type': 'text/plain; charset=utf-8' } });
console.log(`manifest ${mh.slice(0, 16)} -> ${mr.status}`);
console.log(JSON.stringify({ staged: ok, total: m.chunks.length, manifestSha256: mh, gitSha: m.gitSha, bundleSha256: m.bundleSha256 }));
process.exit(ok === m.chunks.length && mr.status === 204 ? 0 : 1);
