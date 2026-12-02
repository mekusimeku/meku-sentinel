/**
 * On-demand screens and the verifier, loaded only after their files pass Subresource Integrity.
 *
 * The build lists every lazy file with its sha384 in `<meta name="sentinel-lazy">` (index.html is
 * the integrity root, exactly like the `integrity` on app.js). Each file is first fetched through a
 * `<link rel=modulepreload|stylesheet integrity=…>`; the browser keeps the verified module in its
 * module map, and the later `import()` resolves to that copy. A missing entry, a digest mismatch
 * or a network failure rejects (fail closed): the module is never imported.
 */
import { doc, h } from './dom';

type Table = Record<string, Array<[string, string]>>;
const fetched = new Map<string, Promise<void>>();
let table: Table | null | undefined;

function readTable(): Table | null {
  try {
    const raw = doc().querySelector('meta[name="sentinel-lazy"]')?.getAttribute('content');
    const t = raw ? (JSON.parse(raw) as unknown) : null;
    return t && typeof t === 'object' && !Array.isArray(t) ? (t as Table) : null;
  } catch {
    return null;
  }
}

function fetchVerified(href: string, integrity: string): Promise<void> {
  let p = fetched.get(href);
  if (p) return p;
  if (!/^\/[A-Za-z0-9_-]+\.(js|css)$/.test(href) || !/^sha384-[A-Za-z0-9+/]{64}$/.test(integrity)) return Promise.reject(new Error('malformed lazy entry'));
  const el = h('link', { rel: href.endsWith('.css') ? 'stylesheet' : 'modulepreload', href, integrity });
  p = new Promise<void>((ok, fail) => {
    el.addEventListener('load', () => ok());
    el.addEventListener('error', () => fail(new Error(`${href} failed its integrity check or could not be fetched`)));
  });
  fetched.set(href, p);
  p.catch(() => fetched.delete(href));
  doc().head.append(el);
  return p;
}

/** Fetches (with integrity) every file module `name` needs, then runs `load` (the dynamic import). */
export function lazy<T>(name: string, load: () => Promise<T>): Promise<T> {
  if (table === undefined) table = readTable();
  const list = table?.[name];
  if (!Array.isArray(list) || list.length === 0) return Promise.reject(new Error(`no integrity entry for module ${name}`));
  return Promise.all(list.map(([href, sri]) => fetchVerified(href, sri))).then(load);
}
