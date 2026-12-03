// Prints the hash list to authorize (chunks + minimal manifest) for the Cloudflare API "expected" write; that record also needs
// `until` (at most 1 h ahead) and a fresh random `token` for this deploy (scripts/deploy/README.md).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const m = JSON.parse(readFileSync('dist/deploy/manifest.json', 'utf8'));
const minimal = JSON.stringify({ name: m.name, gitSha: m.gitSha, dirty: m.dirty, bundleSha256: m.bundleSha256, compatibility_date: m.compatibility_date, bindings: m.bindings, migrations: m.migrations, chunks: m.chunks.map((c) => ({ index: c.index, sha256: c.sha256 })) });
const mh = createHash('sha256').update(minimal).digest('hex');
console.log(JSON.stringify({ gitSha: m.gitSha, dirty: m.dirty, manifestSha256: mh, hashes: [...m.chunks.map((c) => c.sha256), mh] }));
