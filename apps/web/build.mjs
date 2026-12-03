#!/usr/bin/env node
/**
 * Builds the SENTINEL web UI into apps/web/dist/.
 * - First paint: app.js, ONE unsplit bundle (entry src/app.ts) with no imports at all, loaded by
 *   index.html as <script type="module" integrity="sha384-…">. No byte of first-paint JavaScript can
 *   run unless it passed Subresource Integrity (a code-split first paint cannot promise that: a chunk
 *   whose modulepreload fails integrity is fetched again, unchecked, for the static import).
 * - Lazy modules (Watch, Lab, Developers, the result renderer, the verifier) are a second esbuild pass
 *   with code splitting: content-hashed `<name>-<hash>.js` entries plus shared `c-<hash>.js` chunks.
 *   They reach first-paint code only through src/shared.ts, which this pass rewrites to `./app.js`
 *   (already in the browser's module map as the verified copy). Each lazy module's files are listed
 *   with their sha384 in <meta name="sentinel-lazy">, dependencies first, and src/lazy.ts inserts them
 *   one by one as <script type=module integrity> / <link rel=stylesheet integrity> before import()
 *   (see apps/web/README.md).
 * - The build fails unless: app.js has no imports; every lazy file imports only "./app.js" and other
 *   lazy files, statically; every name a lazy file imports from "./app.js" is exported by app.js; no
 *   module is bundled both into app.js and into a lazy file (one instance of every module); and no
 *   first-paint module imports a lazy module directly.
 * - app.css plus one small stylesheet per lazy module. No inline script or style.
 * - Size budgets (minified, uncompressed): first-paint JS (app.js) <= 45 KB, first-paint CSS (app.css)
 *   <= 15 KB, and all JS <= 75 KB / all CSS <= 20 KB. Over budget fails the build; `--report-only`
 *   (or SENTINEL_WEB_BUDGET=report) only warns.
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
/** Lazy modules (names as in src/lazy.ts LazyModules) and their sources. */
export const LAZY = { assessment: 'src/views/assessment.ts', watch: 'src/views/watch.ts', lab: 'src/views/lab.ts', developers: 'src/views/developers.ts', verify: 'src/verify.ts' };
/** Stylesheets that load together with a lazy module. */
const LAZY_CSS = { assessment: 'src/assessment.css', watch: 'src/watch.css', lab: 'src/lab.css', developers: 'src/developers.css', verify: 'src/report.css' };
/** The first-paint ABI: lazy code imports app.js's modules through this file only. */
const SHARED = path.join(here, 'src/shared.ts');
const LAZY_SRC = new Map(Object.entries(LAZY).map(([k, rel]) => [path.join(here, rel), k]));

const FORBIDDEN = [
  [/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write/, 'HTML injection sink'],
  [/\beval\(|new Function\(/, 'dynamic code evaluation'],
  [/x-cg-(?:pro|demo)-api-key|COINGECKO_API_KEY|SENTINEL_SIGNING_KEY|SENTINEL_ADMIN_TOKEN|BEGIN PRIVATE KEY/, 'secret marker'],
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

/** Resolves a relative import of an apps/web/src file to its absolute .ts path (null for anything else). */
const srcPath = (args) => {
  if (!/^\.\.?\//.test(args.path) || !args.importer.startsWith(path.join(here, 'src') + path.sep)) return null;
  const p = path.resolve(path.dirname(args.importer), args.path);
  return p.endsWith('.ts') ? p : `${p}.ts`;
};
/** First pass: first-paint code may reach a lazy module only through lazy() (src/lazy.ts), never by import. */
const noLazyImports = {
  name: 'no-lazy-imports',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\// }, (args) => {
      const mod = LAZY_SRC.get(srcPath(args));
      return mod ? { errors: [{ text: `first-paint code (${path.relative(here, args.importer)}) imports the lazy module "${mod}"; load it with lazy('${mod}')` }] } : undefined;
    });
  },
};
/** Second pass: src/shared.ts is app.js itself (already loaded and verified), never a bundled copy. */
const sharedIsApp = {
  name: 'shared-is-app',
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/(.*\/)?shared$/ }, (args) => (srcPath(args) === SHARED ? { path: './app.js', external: true } : undefined));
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

  const common = {
    absWorkingDir: here,
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022', 'chrome111', 'safari16.4', 'firefox119'],
    outdir: path.join(here, 'dist'),
    write: false,
    metafile: true,
    legalComments: 'none',
    charset: 'utf8',
    sourcemap: false,
    alias: { '@sentinel/contracts': path.join(repoRoot, 'packages/contracts/src/index.ts') },
    logLevel: 'silent',
  };
  // The frozen contracts package is pure (constants and functions only), so unused modules
  // such as the Rational class can be dropped even though they have static initializers.
  const first = await build({ ...common, entryPoints: { app: path.join(here, 'src/app.ts') }, splitting: false, entryNames: '[name]', plugins: [pureContracts, noLazyImports] });
  const later = await build({
    ...common,
    entryPoints: Object.fromEntries(Object.entries(LAZY).map(([k, rel]) => [k, path.join(here, rel)])),
    splitting: true,
    entryNames: '[name]-[hash]',
    chunkNames: 'c-[hash]',
    plugins: [pureContracts, sharedIsApp],
  });

  /** name ('app.js', 'watch-XXXX.js', 'c-XXXX.js') -> { buf, meta } */
  const out = new Map();
  const base = (p) => path.basename(p);
  for (const r of [first, later]) {
    const metaByName = new Map(Object.entries(r.metafile.outputs).map(([p, m]) => [base(p), m]));
    for (const f of r.outputFiles) {
      if (out.has(base(f.path))) throw new Error(`apps/web build: two outputs named ${base(f.path)}`);
      out.set(base(f.path), { buf: Buffer.from(f.contents), meta: metaByName.get(base(f.path)) });
    }
  }
  const app = out.get('app.js');
  if (!app) throw new Error('apps/web build: entry app.js missing');
  for (const [name, { buf }] of out) {
    for (const [re, what] of FORBIDDEN) if (re.test(buf.toString('utf8'))) throw new Error(`apps/web build: forbidden pattern in ${name} (${what})`);
  }

  // First paint is exactly one file: anything app.js imported would be fetched by the browser without integrity.
  if (app.meta.imports.length) throw new Error(`apps/web build: app.js must not import anything (it is the single SRI-checked first-paint bundle), found ${app.meta.imports.map((i) => i.path).join(', ')}`);
  const appExports = new Set(app.meta.exports);
  const appInputs = new Set(Object.entries(app.meta.inputs).filter(([, v]) => v.bytesInOutput > 0).map(([k]) => k));
  for (const [name, { buf, meta }] of out) {
    if (name === 'app.js') continue;
    for (const i of meta.imports) {
      const ok = i.kind === 'import-statement' && (i.external ? i.path === './app.js' : out.has(base(i.path)) && base(i.path) !== 'app.js');
      if (!ok) throw new Error(`apps/web build: ${name} has a ${i.kind} of ${i.path}; lazy files may only import "./app.js" and other lazy files, statically`);
    }
    // One instance of every module: a lazy file must not bundle its own copy of anything app.js contains.
    const dup = Object.entries(meta.inputs).filter(([k, v]) => v.bytesInOutput > 0 && appInputs.has(k)).map(([k]) => k);
    if (dup.length) throw new Error(`apps/web build: ${name} duplicates first-paint code from ${dup.join(', ')}; import it through src/shared.ts`);
    const text = buf.toString('utf8');
    const clauses = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/app\.js"/g)];
    if (clauses.length !== text.split('"./app.js"').length - 1) throw new Error(`apps/web build: ${name} imports "./app.js" in an unsupported form`);
    for (const [, list] of clauses) {
      for (const spec of list.split(',')) {
        const imported = spec.trim().split(/\s+as\s+/)[0];
        if (imported && !appExports.has(imported)) throw new Error(`apps/web build: ${name} imports "${imported}" from ./app.js, which app.js does not export`);
      }
    }
  }

  /** Static-import closure of a lazy file, dependencies first; "./app.js" is excluded (already loaded). */
  const closure = (start) => {
    const order = [];
    const seen = new Set();
    const visit = (n) => {
      if (seen.has(n)) return;
      seen.add(n);
      for (const i of out.get(n).meta.imports) if (!i.external) visit(base(i.path));
      order.push(n);
    };
    visit(start);
    return order;
  };
  const initial = ['app.js'];

  const files = new Map();
  for (const [name, { buf }] of out) files.set(name, buf);
  const entryOf = {}; // lazy module name -> its entry file
  const srcOf = {}; // lazy module name -> its source file (metafile input path)
  for (const [name, { meta }] of out) {
    if (meta.entryPoint && name !== 'app.js') {
      const mod = LAZY_SRC.get(path.join(here, meta.entryPoint));
      if (!mod) throw new Error(`apps/web build: unexpected entry ${meta.entryPoint}`);
      entryOf[mod] = name;
      srcOf[mod] = meta.entryPoint;
    }
  }
  for (const mod of Object.keys(LAZY)) if (!entryOf[mod]) throw new Error(`apps/web build: expected a lazy module "${mod}"`);
  const cssOf = {};
  for (const [mod, rel] of Object.entries(LAZY_CSS)) {
    const buf = await cssFile(rel);
    const cssName = `${mod}-${sha256(buf).slice(0, 10)}.css`;
    files.set(cssName, buf);
    cssOf[mod] = [`/${cssName}`, sri(buf)];
  }
  // Each lazy module lists its stylesheets (its own and those of every lazy module whose code it bundles), then its JS, dependencies first (entry last).
  const lazy = {};
  for (const [mod, entry] of Object.entries(entryOf)) {
    const js = closure(entry);
    const css = Object.keys(entryOf).filter((m) => cssOf[m] && js.some((n) => out.get(n).meta.inputs[srcOf[m]])).map((m) => cssOf[m]);
    lazy[mod] = [...css, ...js.map((n) => [`/${n}`, sri(out.get(n).buf)])];
  }

  const cssBuf = await cssFile('src/app.css');
  files.set('app.css', cssBuf);

  const template = await readFile(path.join(here, 'src/index.html'), 'utf8');
  const html = template
    .replace('%JS_SRI%', sri(app.buf))
    .replace('%CSS_SRI%', sri(cssBuf))
    .replace('%LAZY%', attr(JSON.stringify(lazy)));
  if (/%[A-Z_]+%/.test(html)) throw new Error('apps/web build: unreplaced placeholder in index.html');
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html) || /\sstyle=|<style/i.test(html)) throw new Error('apps/web build: inline script/style in index.html');
  if ((html.match(/<script\b/gi) ?? []).length !== 1 || /modulepreload/i.test(html)) throw new Error('apps/web build: index.html must load exactly one script (app.js) and no modulepreload');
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
