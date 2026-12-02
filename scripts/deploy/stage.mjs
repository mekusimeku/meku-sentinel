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
console.log(JSON.stringify({ staged: ok, total: m.chunks.length, gitSha: m.gitSha, bundleSha256: m.bundleSha256 }));
process.exit(ok === m.chunks.length ? 0 : 1);
