#!/usr/bin/env node
// Reproducible production build: web UI -> embedded asset module -> single ESM Worker bundle -> content-addressed deploy chunks.
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const gitSha = git('rev-parse', 'HEAD');
const dirty = git('status', '--porcelain').length > 0;
const out = join(root, 'dist');
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'deploy', 'chunks'), { recursive: true });

// 1) web UI
if (existsSync(join(root, 'apps/web/build.mjs'))) execFileSync(process.execPath, [join(root, 'apps/web/build.mjs')], { cwd: root, stdio: 'inherit' });
const webDist = join(root, 'apps/web/dist');
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8', json: 'application/json' };
const assets = {};
if (existsSync(webDist)) {
  for (const f of readdirSync(webDist)) {
    const ext = f.split('.').pop();
    if (!types[ext]) continue;
    assets[f] = { type: types[ext], body: readFileSync(join(webDist, f), 'utf8') };
  }
}
if (!assets['index.html']) throw new Error('web build missing index.html');

// 2) worker bundle with the UI embedded through a virtual module
const uiPlugin = {
  name: 'ui-assets',
  setup(b) {
    b.onResolve({ filter: /\/ui-assets$/ }, (a) => ({ path: a.path, namespace: 'ui-assets' }));
    b.onLoad({ filter: /.*/, namespace: 'ui-assets' }, () => ({ contents: `export const UI_ASSETS = ${JSON.stringify(assets)};`, loader: 'js' }));
  },
};
const alias = Object.fromEntries(['contracts', 'policy', 'evidence', 'receipts', 'agent', 'client'].map((p) => [`@sentinel/${p}`, join(root, `packages/${p}/src/index.ts`)]));
const res = await build({
  entryPoints: [join(root, 'apps/worker/src/index.ts')],
  bundle: true, format: 'esm', platform: 'neutral', target: 'es2023', minify: true, legalComments: 'none', sourcemap: false,
  external: ['cloudflare:workers'], alias, plugins: [uiPlugin], write: false, metafile: true, conditions: ['worker', 'browser'], mainFields: ['module', 'main'],
  define: { 'process.env.NODE_ENV': '"production"' },
});
const code = res.outputFiles[0].text;
writeFileSync(join(out, 'worker.js'), code);

// 3) content-addressed chunks (each a JSON string literal so it can be embedded verbatim in a deploy call)
const CHUNK = 20_000;
const chunks = [];
for (let i = 0; i < code.length; i += CHUNK) {
  const text = code.slice(i, i + CHUNK);
  const h = sha256(text);
  writeFileSync(join(out, 'deploy', 'chunks', `${String(chunks.length).padStart(2, '0')}-${h.slice(0, 16)}.json.txt`), JSON.stringify(text));
  chunks.push({ index: chunks.length, sha256: h, chars: text.length });
}
const vars = JSON.parse(readFileSync(join(root, 'apps/worker/wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, '')).vars;
const manifest = {
  name: 'meku-sentinel', gitSha, dirty, bundleSha256: sha256(code), bundleChars: code.length, chunkChars: CHUNK, chunks,
  compatibility_date: '2026-11-25',
  bindings: [
    { type: 'durable_object_namespace', name: 'SENTINEL_CORE', class_name: 'SentinelCore' },
    { type: 'ai', name: 'AI' },
    ...Object.entries({ ...vars, BUILD_SHA: gitSha, SENTINEL_LIVE_ENABLED: 'true' }).map(([name, text]) => ({ type: 'plain_text', name, text })),
  ],
  migrations: { new_tag: 'v1', new_sqlite_classes: ['SentinelCore'] },
  uiAssets: Object.fromEntries(Object.entries(assets).map(([k, v]) => [k, { bytes: Buffer.byteLength(v.body), sha256: sha256(v.body) }])),
  inputs: Object.keys(res.metafile.inputs).length,
};
writeFileSync(join(out, 'deploy', 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ gitSha, dirty, bundleBytes: Buffer.byteLength(code), bundleSha256: manifest.bundleSha256, chunks: chunks.length, ui: manifest.uiAssets }, null, 2));
