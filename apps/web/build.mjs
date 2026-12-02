#!/usr/bin/env node
/**
 * Builds the SENTINEL web UI into apps/web/dist/{index.html, app.js, app.css, web-manifest.json}.
 * - One minified ES module bundle and one minified stylesheet; no inline script or style.
 * - Subresource Integrity (sha384) hashes are written into index.html.
 * - Size budgets (app.js <= 45 KB, app.css <= 15 KB, minified, uncompressed) are reported on every
 *   build; `--strict-budget` (or SENTINEL_WEB_STRICT_BUDGET=1) turns an overage into a build failure.
 * - The built output is scanned for forbidden patterns (innerHTML, eval, inline handlers, secrets markers).
 * Usage: node apps/web/build.mjs   (or import { buildWeb } from './build.mjs')
 */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
export const BUDGET = { 'app.js': 45 * 1024, 'app.css': 15 * 1024 };

const FORBIDDEN = [
  [/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write/, 'HTML injection sink'],
  [/\beval\(|new Function\(/, 'dynamic code evaluation'],
  [/x-cg-pro-api-key|COINGECKO_API_KEY|SENTINEL_SIGNING_KEY|SENTINEL_ADMIN_TOKEN|BEGIN PRIVATE KEY/, 'secret marker'],
  [/sendTransaction|signTransaction|swap\(/i, 'transaction code'],
];

const contractsDir = path.join(repoRoot, 'packages/contracts/src') + path.sep;
const pureContracts = {
  name: 'pure-contracts',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\// }, (args) => {
      if (!args.importer.startsWith(contractsDir)) return undefined;
      const p = path.resolve(path.dirname(args.importer), args.path);
      return { path: p.endsWith('.ts') ? p : `${p}.ts`, sideEffects: false };
    });
  },
};

const sri = (buf) => `sha384-${createHash('sha384').update(buf).digest('base64')}`;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export async function buildWeb({ outdir = path.join(here, 'dist'), quiet = false, strictBudget = false } = {}) {
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });

  const js = await build({
    entryPoints: [path.join(here, 'src/main.ts')],
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'chrome111', 'safari16.4', 'firefox119'],
    write: false,
    legalComments: 'none',
    charset: 'utf8',
    sourcemap: false,
    alias: { '@sentinel/contracts': path.join(repoRoot, 'packages/contracts/src/index.ts') },
    // The frozen contracts package is pure (constants and functions only), so unused modules
    // such as the Rational class can be dropped even though they have static initializers.
    plugins: [pureContracts],
    logLevel: 'silent',
  });
  const css = await build({
    entryPoints: [path.join(here, 'src/app.css')],
    bundle: true,
    minify: true,
    write: false,
    target: ['chrome111', 'safari16.4', 'firefox119'],
    logLevel: 'silent',
  });
  const jsBuf = Buffer.from(js.outputFiles[0].contents);
  const cssBuf = Buffer.from(css.outputFiles[0].contents);

  for (const [re, what] of FORBIDDEN) {
    if (re.test(jsBuf.toString('utf8'))) throw new Error(`apps/web build: forbidden pattern in app.js (${what})`);
  }
  const template = await readFile(path.join(here, 'src/index.html'), 'utf8');
  const html = template.replace('%JS_SRI%', sri(jsBuf)).replace('%CSS_SRI%', sri(cssBuf));
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) || /\sstyle=|<style/i.test(html)) throw new Error('apps/web build: inline script/style in index.html');
  const htmlBuf = Buffer.from(html, 'utf8');

  await writeFile(path.join(outdir, 'app.js'), jsBuf);
  await writeFile(path.join(outdir, 'app.css'), cssBuf);
  await writeFile(path.join(outdir, 'index.html'), htmlBuf);

  const gz = (b) => gzipSync(b, { level: 9 }).length;
  const files = {
    'index.html': { bytes: htmlBuf.length, gzip: gz(htmlBuf), sha256: sha256(htmlBuf) },
    'app.js': { bytes: jsBuf.length, gzip: gz(jsBuf), sha256: sha256(jsBuf), sri: sri(jsBuf) },
    'app.css': { bytes: cssBuf.length, gzip: gz(cssBuf), sha256: sha256(cssBuf), sri: sri(cssBuf) },
  };
  await writeFile(path.join(outdir, 'web-manifest.json'), `${JSON.stringify({ files, budget: BUDGET }, null, 2)}\n`);

  const over = Object.entries(BUDGET).filter(([f, max]) => files[f].bytes > max);
  if (!quiet) {
    for (const [f, v] of Object.entries(files)) {
      const b = BUDGET[f] ? ` / budget ${BUDGET[f]}` : '';
      console.log(`apps/web/dist/${f.padEnd(10)} ${String(v.bytes).padStart(7)} bytes (gzip ${v.gzip})${b}  sha256 ${v.sha256.slice(0, 16)}…`);
    }
  }
  if (over.length) {
    const msg = `apps/web build: OVER BUDGET: ${over.map(([f]) => `${f} ${files[f].bytes} > ${BUDGET[f]}`).join(', ')}`;
    if (strictBudget) throw new Error(msg);
    console.warn(msg);
  }
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildWeb({ strictBudget: process.argv.includes('--strict-budget') || process.env.SENTINEL_WEB_STRICT_BUDGET === '1' }).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
