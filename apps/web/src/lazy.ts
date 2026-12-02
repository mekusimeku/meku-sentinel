/**
 * On-demand code (the Watch, Lab and Developers screens, the result renderer and the verifier),
 * used only after every one of its files passed Subresource Integrity.
 *
 * index.html (the integrity root, like the `integrity` on app.js) lists each lazy module's files with
 * their sha384 in `<meta name="sentinel-lazy">`: stylesheets, then scripts with dependencies first.
 * Stylesheets load as `<link rel=stylesheet integrity>`. Scripts load as
 * `<script type=module integrity>`, strictly one after another: a script is inserted only after every
 * script before it in the list has loaded, so when the browser resolves its static imports, each one
 * (`./app.js` or a shared lazy chunk) is already in the module map as the verified copy and is never
 * fetched again (without integrity). The module is then taken from the module map with `import()`.
 *
 * Fail closed: a missing or malformed entry, a digest mismatch, a network failure, a browser that
 * cannot enforce integrity on scripts and stylesheets, or no answer within LAZY_TIMEOUT_MS rejects,
 * and the screen shows LOAD_FAILED. After a failure nothing later in the list is inserted and the
 * module is never imported. Only `<script>`/`<link>` elements with `integrity` are used, so this
 * needs no `modulepreload` support.
 */
import { doc, h } from './dom';

/** The lazy modules and their types (type-only: none of them is bundled into app.js). */
export interface LazyModules {
  assessment: typeof import('./views/assessment');
  watch: typeof import('./views/watch');
  lab: typeof import('./views/lab');
  developers: typeof import('./views/developers');
  verify: typeof import('./verify');
}
export type LazyName = keyof LazyModules;

/** Upper bound for loading one lazy module: past it lazy() rejects, so the UI always reaches a state. */
export const LAZY_TIMEOUT_MS = 30_000;

const HREF_RE = /^\/[A-Za-z0-9_-]+\.(js|css)$/;
const SRI_RE = /^sha384-[A-Za-z0-9+/]{64}$/;
type Entry = [href: string, integrity: string];

/** Files loaded (or loading) with integrity in this document, per href. Failed and timed-out files are forgotten, so a retry fetches again. */
const files = new Map<string, Promise<void>>();
const loaded = new Set<string>();

/** True only where the browser enforces `integrity` on scripts and stylesheets; elsewhere no lazy code is loaded. */
export function sriSupported(): boolean {
  const g = globalThis as { HTMLScriptElement?: { prototype: object }; HTMLLinkElement?: { prototype: object } };
  return !!g.HTMLScriptElement && !!g.HTMLLinkElement && 'integrity' in g.HTMLScriptElement.prototype && 'integrity' in g.HTMLLinkElement.prototype;
}

function entries(name: string): Entry[] {
  let t: unknown;
  try {
    const raw = doc().querySelector('meta[name="sentinel-lazy"]')?.getAttribute('content');
    t = raw ? JSON.parse(raw) : null;
  } catch {
    t = null;
  }
  const list = t && typeof t === 'object' && !Array.isArray(t) && Object.hasOwn(t, name) ? (t as Record<string, unknown>)[name] : null;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`no integrity entry for module ${name}`);
  for (const e of list) {
    if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || typeof e[1] !== 'string' || !HREF_RE.test(e[0]) || !SRI_RE.test(e[1])) throw new Error(`malformed integrity entry for module ${name}`);
  }
  const out = list as Entry[];
  if (!out.some(([f]) => f.endsWith('.js'))) throw new Error(`no script listed for module ${name}`);
  return out;
}

/** Inserts one file with its integrity; resolves on `load` (the browser verified it), rejects on `error`. */
function insert(href: string, integrity: string): Promise<void> {
  const known = files.get(href);
  if (known) return known;
  const el = href.endsWith('.css') ? h('link', { rel: 'stylesheet', href, integrity }) : h('script', { type: 'module', src: href, integrity });
  const p = new Promise<void>((ok, fail) => {
    el.addEventListener('load', () => (loaded.add(href), ok()));
    el.addEventListener('error', () => fail(new Error(`${href} failed its integrity check or could not be fetched`)));
  });
  files.set(href, p);
  p.catch(() => files.get(href) === p && files.delete(href));
  doc().head.append(el);
  return p;
}

/** Loads every file of a module (scripts strictly in order) and resolves with the entry script's href. */
async function loadFiles(list: Entry[]): Promise<string> {
  const css = Promise.all(list.filter(([f]) => f.endsWith('.css')).map(([f, s]) => insert(f, s)));
  css.catch(() => undefined); // reported below; scripts stop at their own first failure
  const js = list.filter(([f]) => f.endsWith('.js'));
  for (const [f, s] of js) await insert(f, s);
  await css;
  return js[js.length - 1]![0];
}

/**
 * Loads lazy module `name` (every file through integrity, see above) and imports it from the module
 * map. Always settles: rejects on any failure and after `timeoutMs`.
 */
export function lazy<K extends LazyName>(name: K, timeoutMs = LAZY_TIMEOUT_MS): Promise<LazyModules[K]> {
  let list: Entry[];
  try {
    if (!sriSupported()) throw new Error('this browser cannot enforce Subresource Integrity on scripts and stylesheets; on-demand code is not loaded');
    list = entries(name);
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
  return new Promise<LazyModules[K]>((ok, fail) => {
    const timer = setTimeout(() => {
      // Forget files that never answered, so a retry inserts them again instead of waiting forever.
      for (const [f] of list) if (!loaded.has(f)) files.delete(f);
      fail(new Error(`module ${name} did not load within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    loadFiles(list)
      .then((entry) => import(entry) as Promise<LazyModules[K]>)
      .then(
        (m) => (clearTimeout(timer), ok(m)),
        (e: unknown) => (clearTimeout(timer), fail(e instanceof Error ? e : new Error(String(e)))),
      );
  });
}
