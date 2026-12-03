#!/usr/bin/env node
/**
 * Deploy path 1 (docs/RUNBOOK.md): deploy exactly the built dist/worker.js with Wrangler, after checking that the build is the
 * current, clean commit and that the bundle on disk is the one the manifest hashed. Needs a Cloudflare API token in the
 * environment (CLOUDFLARE_API_TOKEN, or `wrangler login`); the token is read by Wrangler only, never by this script.
 *
 *   pnpm build && node scripts/deploy/wrangler-deploy.mjs [--dry-run]
 * Exit 0 when Wrangler succeeded; 1 when a check failed (nothing is deployed) or Wrangler failed.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const fail = (why) => { process.stderr.write(`wrangler-deploy: refused: ${why}\n`); process.exit(1); };
const dist = join(root, 'dist');
for (const f of ['worker.js', 'wrangler.jsonc', 'deploy/manifest.json']) if (!existsSync(join(dist, f))) fail(`dist/${f} is missing; run pnpm build first`);
const m = JSON.parse(readFileSync(join(dist, 'deploy/manifest.json'), 'utf8'));
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (m.dirty !== false) fail('the build was made from a dirty tree');
if (m.gitSha !== head) fail(`the build is for ${m.gitSha.slice(0, 7)}, HEAD is ${head.slice(0, 7)}; rebuild`);
const code = readFileSync(join(dist, 'worker.js'), 'utf8');
if (createHash('sha256').update(code).digest('hex') !== m.bundleSha256) fail('dist/worker.js does not match the manifest bundle hash');
const cfg = JSON.parse(readFileSync(join(dist, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
if (cfg.main !== 'worker.js' || cfg.no_bundle !== true || cfg.ai?.binding !== 'AI' || cfg.vars?.BUILD_SHA !== m.gitSha) fail('dist/wrangler.jsonc does not describe this build');
const args = ['wrangler', 'deploy', '--config', join(dist, 'wrangler.jsonc'), ...(process.argv.includes('--dry-run') ? ['--dry-run', '--outdir', join(dist, 'wrangler-dry-run')] : [])];
process.stderr.write(`wrangler-deploy: ${m.gitSha.slice(0, 7)} bundle ${m.bundleSha256.slice(0, 16)}… -> npx ${args.join(' ')}\n`);
const r = spawnSync('npx', ['--no-install', ...args], { cwd: root, stdio: 'inherit' });
process.exit(r.status === 0 ? 0 : 1);
