/**
 * Environment: unit (Node) with a minimal fake document. The on-demand loader (src/lazy.ts): files are
 * inserted only with their integrity, scripts strictly one after another (a file is never inserted
 * before the files it imports have loaded), any failure stops the chain, a browser that cannot enforce
 * integrity is refused, and lazy() always settles (timeout). Browser behaviour is covered by
 * tests/ui/sri.spec.ts.
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LAZY_TIMEOUT_MS, lazy } from '../src/lazy';

class FakeEl {
  className = '';
  id = '';
  readonly attrs = new Map<string, string>();
  private readonly on = new Map<string, Array<() => void>>();
  constructor(readonly tagName: string) {}
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  append(): void {}
  addEventListener(t: string, fn: () => void): void {
    this.on.set(t, [...(this.on.get(t) ?? []), fn]);
  }
  fire(t: 'load' | 'error'): void {
    for (const fn of this.on.get(t) ?? []) fn();
  }
}

const SRI = (c: string): string => `sha384-${c.repeat(64)}`;
let table: Record<string, unknown> = {};
const inserted: FakeEl[] = [];
const g = globalThis as Record<string, unknown>;
const saved = { document: g.document, HTMLScriptElement: g.HTMLScriptElement, HTMLLinkElement: g.HTMLLinkElement };
const withIntegrity = (): unknown => class { get integrity(): string { return ''; } };

beforeAll(() => {
  g.document = {
    head: { append: (el: FakeEl) => void inserted.push(el) },
    createElement: (tag: string) => new FakeEl(tag),
    querySelector: (sel: string) => (sel === 'meta[name="sentinel-lazy"]' ? { getAttribute: () => JSON.stringify(table) } : null),
  };
  g.HTMLScriptElement = withIntegrity();
  g.HTMLLinkElement = withIntegrity();
});
afterAll(() => Object.assign(g, saved));
afterEach(() => {
  vi.useRealTimers();
  g.HTMLScriptElement = withIntegrity();
  g.HTMLLinkElement = withIntegrity();
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const srcs = (): string[] => inserted.map((e) => e.getAttribute('src') ?? e.getAttribute('href') ?? '?');
const el = (href: string): FakeEl => inserted.filter((e) => (e.getAttribute('src') ?? e.getAttribute('href')) === href).at(-1)!;

describe('lazy(): Subresource Integrity on every on-demand file', () => {
  it('refuses where the browser cannot enforce integrity on scripts, and inserts nothing', async () => {
    table = { watch: [['/u-a.js', SRI('A')]] };
    delete g.HTMLScriptElement;
    const before = inserted.length;
    await expect(lazy('watch')).rejects.toThrow(/cannot enforce Subresource Integrity/);
    g.HTMLScriptElement = withIntegrity();
    delete g.HTMLLinkElement;
    await expect(lazy('watch')).rejects.toThrow(/cannot enforce Subresource Integrity/);
    expect(inserted.length).toBe(before);
  });

  it('refuses a module without an entry, or with a malformed one, and inserts nothing', async () => {
    const before = inserted.length;
    table = { watch: [['/m-a.js', SRI('A')]] };
    await expect(lazy('lab')).rejects.toThrow(/no integrity entry for module lab/);
    for (const bad of [
      [['https://cdn.example/m.js', SRI('A')]],
      [['/../m.js', SRI('A')]],
      [['/m-b.js', `sha256-${'A'.repeat(44)}`]],
      [['/m-b.js']],
      [['/m-b.css', SRI('A')]], // no script at all
      [],
      'nope',
    ]) {
      table = { lab: bad };
      await expect(lazy('lab'), JSON.stringify(bad)).rejects.toThrow(/integrity entry|no script/);
    }
    table = { watch: [['/m-a.js', SRI('A')]] };
    await expect(lazy('constructor' as 'lab')).rejects.toThrow(/no integrity entry/); // inherited properties are not entries
    expect(inserted.length).toBe(before);
  });

  it('inserts scripts strictly in order, each only after the one before it loaded, all with their integrity', async () => {
    table = { watch: [['/s-w.css', SRI('C')], ['/s-shared.js', SRI('S')], ['/s-watch.js', SRI('W')]] };
    const before = inserted.length;
    const p = lazy('watch');
    p.catch(() => undefined);
    await flush();
    // The stylesheet and the first script only: the entry imports the shared chunk, so it must wait.
    expect(srcs().slice(before)).toEqual(['/s-w.css', '/s-shared.js']);
    const css = el('/s-w.css');
    const shared = el('/s-shared.js');
    expect([css.tagName, css.getAttribute('rel'), css.getAttribute('integrity')]).toEqual(['link', 'stylesheet', SRI('C')]);
    expect([shared.tagName, shared.getAttribute('type'), shared.getAttribute('integrity')]).toEqual(['script', 'module', SRI('S')]);
    shared.fire('load');
    css.fire('load');
    await flush();
    expect(srcs().slice(before)).toEqual(['/s-w.css', '/s-shared.js', '/s-watch.js']);
    expect(el('/s-watch.js').getAttribute('integrity')).toBe(SRI('W'));
    el('/s-watch.js').fire('load');
    // Node has no such module: the final import() rejects, so the call still settles.
    await expect(p).rejects.toBeTruthy();
  });

  it('stops at the first file that fails integrity: nothing after it is inserted and the module is never imported', async () => {
    table = { lab: [['/f-shared.js', SRI('S')], ['/f-lab.js', SRI('L')]] };
    const before = inserted.length;
    const p = lazy('lab');
    await flush();
    el('/f-shared.js').fire('error');
    await expect(p).rejects.toThrow('/f-shared.js failed its integrity check or could not be fetched');
    await flush();
    expect(srcs().slice(before)).toEqual(['/f-shared.js']);
    // A retry fetches the failed file again, with its integrity (failures are not cached as successes).
    const again = lazy('lab');
    again.catch(() => undefined);
    await flush();
    expect(srcs().slice(before)).toEqual(['/f-shared.js', '/f-shared.js']);
    el('/f-shared.js').fire('error');
    await expect(again).rejects.toThrow(/integrity/);
  });

  it('reuses files that already loaded for another module and inserts only the missing ones', async () => {
    table = { watch: [['/r-shared.js', SRI('S')], ['/r-watch.js', SRI('W')]], lab: [['/r-shared.js', SRI('S')], ['/r-lab.js', SRI('L')]] };
    const before = inserted.length;
    const w = lazy('watch');
    w.catch(() => undefined);
    await flush();
    el('/r-shared.js').fire('load');
    await flush();
    const l = lazy('lab');
    l.catch(() => undefined);
    await flush();
    expect(srcs().slice(before)).toEqual(['/r-shared.js', '/r-watch.js', '/r-lab.js']);
  });

  it('always settles: rejects after the timeout when a file never answers, and a retry inserts it again', async () => {
    vi.useFakeTimers();
    table = { developers: [['/t-dev.js', SRI('D')]] };
    const before = inserted.length;
    const p = lazy('developers');
    const seen = p.then(() => 'resolved', (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(LAZY_TIMEOUT_MS - 1);
    expect(await Promise.race([seen, Promise.resolve('pending')])).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await seen).toBe('module developers did not load within 30 s');
    const again = lazy('developers', 5_000);
    const seen2 = again.then(() => 'resolved', (e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(0);
    expect(srcs().slice(before)).toEqual(['/t-dev.js', '/t-dev.js']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await seen2).toBe('module developers did not load within 5 s');
    expect(LAZY_TIMEOUT_MS).toBe(30_000);
  });

  it('names exactly the lazy modules the build emits (src/lazy.ts LazyModules = build.mjs LAZY)', () => {
    const src = readFileSync(new URL('../src/lazy.ts', import.meta.url), 'utf8');
    const iface = src.slice(src.indexOf('export interface LazyModules'), src.indexOf('}', src.indexOf('export interface LazyModules')));
    const typed = Object.fromEntries([...iface.matchAll(/^\s+(\w+): typeof import\('\.\/([^']+)'\);$/gm)].map((m) => [m[1], `src/${m[2]}.ts`]));
    const build = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
    const line = /^export const LAZY = (\{[^}]*\});$/m.exec(build)![1]!;
    const built = Object.fromEntries([...line.matchAll(/(\w+): '([^']+)'/g)].map((m) => [m[1], m[2]]));
    expect(Object.keys(typed).length).toBe(5);
    expect(typed).toEqual(built);
  });
});
