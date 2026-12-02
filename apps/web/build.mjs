#!/usr/bin/env node
/**
 * Builds the SENTINEL web UI into apps/web/dist/.
 * - app.js (entry) plus content-hashed ES module chunks (esbuild code splitting). The Watch, Lab and
 *   Developers screens and the in-browser verifier are separate chunks loaded on demand.
 * - app.css plus one small stylesheet per lazy screen. No inline script or style.
 * - Subresource Integrity (sha384) covers every file: app.js/app.css and the chunks app.js imports
 *   statically are referenced from index.html with `integrity`; lazy files are listed with their
 *   sha384 in <meta name="sentinel-lazy">, and src/lazy.ts fetches each one through a <link> that
 *   carries that integrity before the module is imported (see apps/web/README.md).
 * - Size budgets (minified, uncompressed): first-paint JS (app.js + its static imports) <= 45 KB,
 *   first-paint CSS (app.css) <= 15 KB, and all JS <= 75 KB / all CSS <= 20 KB. Over budget fails the
 *   build; `--report-only` (or SENTINEL_WEB_BUDGET=report) only warns.
 * - Every JS file is scanned for forbidden patterns (innerHTML, eval, inline handlers, secret markers).
 * Usage: node apps/web/build.mjs [--strict-budget|--report-only]   (or import { buildWeb } from './build.mjs')
 */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
/** Budgets in bytes. `initial.*` is what the first paint needs; `total.*` bounds everything shipped. */
export const BUDGET = { 'initial.js': 45 * 1024, 'initial.css': 15 * 1024, 'total.js': 75 * 1024, 'total.css': 20 * 1024 };
/** Stylesheets that load together with a lazy module (key: module file name without extension). */
const LAZY_CSS = { assessment: 'src/assessment.css', watch: 'src/watch.css', lab: 'src/lab.css', developers: 'src/developers.css', verify: 'src/report.css' };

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
const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const CSS_TARGET = ['chrome111', 'safari16.4', 'firefox119'];

async function cssFile(rel) {
  const r = await build({ entryPoints: [path.join(here, rel)], bundle: true, minify: true, write: false, target: CSS_TARGET, logLevel: 'silent' });
  return Buffer.from(r.outputFiles[0].contents);
}

export async function buildWeb({ outdir = path.join(here, 'dist'), quiet = false, strictBudget = true } = {}) {
  await rm(outdir, { recursive: true, force: true });
  await mkdir(outdir, { recursive: true });

  const js = await build({
    entryPoints: { app: path.join(here, 'src/main.ts') },
    absWorkingDir: here,
    bundle: true,
    splitting: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'chrome111', 'safari16.4', 'firefox119'],
    outdir: path.join(here, 'dist'),
    entryNames: '[name]',
    chunkNames: 'c-[hash]',
    write: false,
    metafile: true,
    legalComments: 'none',
    charset: 'utf8',
    sourcemap: false,
    alias: { '@sentinel/contracts': path.join(repoRoot, 'packages/contracts/src/index.ts') },
    // The frozen contracts package is pure (constants and functions only), so unused modules
    // such as the Rational class can be dropped even though they have static initializers.
    plugins: [pureContracts],
    logLevel: 'silent',
  });

  /** name ('app.js', 'c-XXXX.js') -> { buf, meta } */
  const out = new Map();
  const base = (p) => path.basename(p);
  const metaByName = new Map(Object.entries(js.metafile.outputs).map(([p, m]) => [base(p), m]));
  for (const f of js.outputFiles) out.set(base(f.path), { buf: Buffer.from(f.contents), meta: metaByName.get(base(f.path)) });
  if (!out.has('app.js')) throw new Error('apps/web build: entry app.js missing');
  for (const [name, { buf }] of out) {
    for (const [re, what] of FORBIDDEN) if (re.test(buf.toString('utf8'))) throw new Error(`apps/web build: forbidden pattern in ${name} (${what})`);
  }

  /** Static-import closure of a JS file, dependencies first. */
  const closure = (start, seen = new Set()) => {
    const order = [];
    const visit = (n) => {
      if (seen.has(n)) return;
      seen.add(n);
      for (const i of out.get(n).meta.imports) if (i.kind === 'import-statement') visit(base(i.path));
      order.push(n);
    };
    visit(start);
    return order;
  };
  const initial = closure('app.js');
  const initialSet = new Set(initial);

  // Lazy modules: every dynamic-import target, with the files it needs that the first paint did not load.
  const files = new Map([['app.js', out.get('app.js').buf]]);
  for (const n of initial) files.set(n, out.get(n).buf);
  const entryOf = {}; // lazy module name -> its entry chunk
  const srcOf = {}; // lazy module name -> its source file (metafile input path)
  for (const [name, { meta, buf }] of out) {
    files.set(name, buf);
    if (meta.entryPoint && name !== 'app.js') {
      entryOf[path.basename(meta.entryPoint, '.ts')] = name;
      srcOf[path.basename(meta.entryPoint, '.ts')] = meta.entryPoint;
    }
  }
  for (const mod of Object.keys(LAZY_CSS)) if (!entryOf[mod]) throw new Error(`apps/web build: expected a lazy module "${mod}"`);
  const cssOf = {};
  for (const [mod, rel] of Object.entries(LAZY_CSS)) {
    const buf = await cssFile(rel);
    const cssName = `${mod}-${sha256(buf).slice(0, 10)}.css`;
    files.set(cssName, buf);
    cssOf[mod] = [`/${cssName}`, sri(buf)];
  }
  // Each lazy module lists its stylesheets (its own and those of every lazy module whose code it bundles), then its JS, dependencies first.
  const lazy = {};
  for (const [mod, entry] of Object.entries(entryOf)) {
    const js = closure(entry, new Set(initialSet));
    const css = Object.keys(entryOf).filter((m) => cssOf[m] && js.some((n) => out.get(n).meta.inputs[srcOf[m]])).map((m) => cssOf[m]);
    lazy[mod] = [...css, ...js.map((n) => [`/${n}`, sri(out.get(n).buf)])];
  }

  const cssBuf = await cssFile('src/app.css');
  files.set('app.css', cssBuf);

  const template = await readFile(path.join(here, 'src/index.html'), 'utf8');
  const preload = initial.filter((n) => n !== 'app.js').map((n) => `<link rel="modulepreload" href="/${n}" integrity="${sri(out.get(n).buf)}">`).join('\n');
  const html = template
    .replace('%JS_SRI%', sri(out.get('app.js').buf))
    .replace('%CSS_SRI%', sri(cssBuf))
    .replace('%PRELOAD%', preload)
    .replace('%LAZY%', attr(JSON.stringify(lazy)));
  if (/%[A-Z_]+%/.test(html)) throw new Error('apps/web build: unreplaced placeholder in index.html');
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) || /\sstyle=|<style/i.test(html)) throw new Error('apps/web build: inline script/style in index.html');
  const htmlBuf = Buffer.from(html, 'utf8');
  files.set('index.html', htmlBuf);

  for (const [name, buf] of files) await writeFile(path.join(outdir, name), buf);

  const gz = (b) => gzipSync(b, { level: 9 }).length;
  const manifest = {};
  for (const [name, buf] of [...files].sort(([a], [b]) => a.localeCompare(b))) manifest[name] = { bytes: buf.length, gzip: gz(buf), sha256: sha256(buf), sri: sri(buf) };
  const sum = (names) => names.reduce((s, n) => s + files.get(n).length, 0);
  const names = [...files.keys()];
  const measured = {
    'initial.js': sum(initial),
    'initial.css': cssBuf.length,
    'total.js': sum(names.filter((n) => n.endsWith('.js'))),
    'total.css': sum(names.filter((n) => n.endsWith('.css'))),
  };
  await writeFile(path.join(outdir, 'web-manifest.json'), `${JSON.stringify({ files: manifest, initial, lazy: Object.fromEntries(Object.entries(lazy).map(([k, v]) => [k, v.map(([h]) => h.slice(1))])), measured, budget: BUDGET }, null, 2)}\n`);

  if (!quiet) {
    for (const [f, v] of Object.entries(manifest)) console.log(`apps/web/dist/${f.padEnd(22)} ${String(v.bytes).padStart(7)} bytes (gzip ${String(v.gzip).padStart(5)})  sha256 ${v.sha256.slice(0, 16)}…`);
    for (const [k, v] of Object.entries(measured)) console.log(`budget ${k.padEnd(11)} ${String(v).padStart(7)} / ${BUDGET[k]} bytes`);
  }
  const over = Object.entries(BUDGET).filter(([k, max]) => measured[k] > max);
  if (over.length) {
    const msg = `apps/web build: OVER BUDGET: ${over.map(([k]) => `${k} ${measured[k]} > ${BUDGET[k]}`).join(', ')}`;
    if (strictBudget) throw new Error(msg);
    console.warn(msg);
  }
  return { files: manifest, measured, initial, lazy };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const reportOnly = process.argv.includes('--report-only') || process.env.SENTINEL_WEB_BUDGET === 'report';
  buildWeb({ strictBudget: !reportOnly }).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
