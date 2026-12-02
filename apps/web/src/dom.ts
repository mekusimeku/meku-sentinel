/**
 * Minimal, module-scoped DOM typing for the SENTINEL UI.
 *
 * The repository typechecks every `apps/*\/src` file under one program whose `lib` is
 * ES2024 + WebWorker (the Cloudflare Worker target). Pulling `lib.dom` into that program would
 * change global types for every other package, so the UI declares the small DOM surface it
 * uses here and reaches the real objects through `globalThis`.
 *
 * Security rule enforced by construction: there is no `innerHTML`/`insertAdjacentHTML` in this
 * surface. All text reaches the document through `textContent` or `append(string)`, which
 * create text nodes and never parse markup.
 */

export interface DomEvent {
  readonly type: string;
  readonly target: unknown;
  readonly key?: string;
  readonly shiftKey?: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

export interface ClassList {
  add(...t: string[]): void;
  remove(...t: string[]): void;
  toggle(t: string, force?: boolean): boolean;
  contains(t: string): boolean;
}

export interface El {
  textContent: string | null;
  className: string;
  id: string;
  hidden: boolean;
  tabIndex: number;
  readonly tagName: string;
  readonly classList: ClassList;
  readonly style: { setProperty(name: string, value: string): void; removeProperty(name: string): string };
  readonly dataset: Record<string, string | undefined>;
  readonly isConnected: boolean;
  readonly parentElement: El | null;
  readonly firstElementChild: El | null;
  readonly childElementCount: number;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  toggleAttribute(name: string, force?: boolean): boolean;
  append(...nodes: Array<El | string>): void;
  prepend(...nodes: Array<El | string>): void;
  replaceChildren(...nodes: Array<El | string>): void;
  remove(): void;
  addEventListener(type: string, fn: (e: DomEvent) => void, opts?: { once?: boolean; passive?: boolean }): void;
  removeEventListener(type: string, fn: (e: DomEvent) => void): void;
  focus(opts?: { preventScroll?: boolean }): void;
  blur(): void;
  scrollIntoView(opts?: { behavior?: 'auto' | 'smooth'; block?: 'start' | 'center' | 'nearest' }): void;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): ArrayLike<El>;
  closest(selector: string): El | null;
  contains(other: El | null): boolean;
}

export interface InputEl extends El {
  value: string;
  disabled: boolean;
  checked: boolean;
  readOnly: boolean;
  select(): void;
}

export interface DetailsEl extends El {
  open: boolean;
}

export interface MediaQueryList {
  readonly matches: boolean;
  addEventListener(type: 'change', fn: () => void): void;
}

export interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export interface Doc {
  readonly body: El;
  readonly head: El;
  readonly documentElement: El;
  readonly activeElement: El | null;
  title: string;
  createElement(tag: string): El;
  getElementById(id: string): El | null;
  querySelector(selector: string): El | null;
  addEventListener(type: string, fn: (e: DomEvent) => void): void;
  execCommand?(cmd: string): boolean;
}

export interface Win {
  readonly location: { hash: string; origin: string; pathname: string; replace(url: string): void };
  readonly navigator: { clipboard?: { writeText(s: string): Promise<void> } };
  readonly history: { replaceState(data: unknown, unused: string, url?: string): void };
  readonly innerWidth: number;
  addEventListener(type: string, fn: (e: DomEvent) => void): void;
  removeEventListener(type: string, fn: (e: DomEvent) => void): void;
  matchMedia(q: string): MediaQueryList;
  scrollTo(opts: { top: number; behavior?: 'auto' | 'smooth' }): void;
}

const g = globalThis as unknown as { document?: Doc; sessionStorage?: StorageLike };

export function doc(): Doc {
  if (!g.document) throw new Error('SENTINEL UI requires a browser document');
  return g.document;
}

export function win(): Win {
  return globalThis as unknown as Win;
}

/** sessionStorage when available and usable (Safari private mode can throw); otherwise null. */
export function sessionStore(): StorageLike | null {
  try {
    const s = g.sessionStorage;
    if (!s) return null;
    const probe = '__sentinel_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}

export type Child = El | string | null | undefined | false;
export type Attrs = Record<string, string | number | boolean | null | undefined>;

function isAttrs(x: unknown): x is Attrs {
  return x !== null && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype;
}

/**
 * Element factory: `h('span.a.b#id', attrs?, ...children)`. Attribute values are set with
 * setAttribute (never parsed as markup); `on*`, `style` and `srcdoc` keys are refused so that no
 * handler or inline style can be smuggled through attributes. String children become text nodes.
 */
export function h(spec: string, ...rest: Array<Attrs | Child>): El {
  const [tag, ...parts] = spec.split(/(?=[.#])/);
  const el = doc().createElement(tag || 'div');
  const cls: string[] = [];
  for (const x of parts) {
    if (x[0] === '#') el.id = x.slice(1);
    else cls.push(x.slice(1));
  }
  if (cls.length) el.className = cls.join(' ');
  for (const c of rest) {
    if (isAttrs(c)) {
      for (const [k, v] of Object.entries(c)) {
        if (v === null || v === undefined || v === false) continue;
        if (/^on|^style$|^srcdoc$/i.test(k)) throw new Error(`refusing attribute ${k}`);
        if (k === 'class') el.className = `${el.className} ${String(v)}`.trim();
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    } else if (c !== null && c !== undefined && c !== false) el.append(c);
  }
  return el;
}

export function on(el: El, type: string, fn: (e: DomEvent) => void): void {
  el.addEventListener(type, fn);
}

export function prefersReducedMotion(): boolean {
  try {
    return win().matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return true;
  }
}

const B58 = '[1-9A-HJ-NP-Za-km-z]{32,44}';
const GT = /^(www\.)?geckoterminal\.com$/;
/**
 * Outbound links are allowlisted per purpose: the host AND path must fit what the label claims.
 * The visible link text is derived from the validated host, never from server text.
 */
export const LINK_RULES = {
  /** GeckoTerminal pool page (pool list, CoinGecko market facts). */
  pool: { host: GT, path: new RegExp(`^/solana/pools/${B58}$`), query: false },
  /** Provenance of a CoinGecko/GeckoTerminal market fact: pool or token page. */
  market: { host: GT, path: new RegExp(`^/solana/(pools|tokens)/${B58}$`), query: false },
  /** Provenance of a Solana RPC fact: an explorer address page. */
  chain: { host: /^(explorer\.solana\.com|solscan\.io)$/, path: new RegExp(`^/(address|account|token)/${B58}$`), query: false },
  /** Attribution: CoinGecko or GeckoTerminal pages (referral query allowed). */
  attribution: { host: /^(www\.)?(coingecko|geckoterminal)\.com$/, path: /^\/[A-Za-z0-9/_.-]{0,120}$/, query: true },
} as const;
export type LinkKind = keyof typeof LINK_RULES;

const HOST_LABEL: Array<[RegExp, string]> = [[/coingecko/, 'CoinGecko'], [/geckoterminal/, 'GeckoTerminal'], [/explorer\.solana/, 'Solana Explorer'], [/solscan/, 'Solscan']];
export const hostLabel = (host: string): string => HOST_LABEL.find(([re]) => re.test(host))?.[1] ?? host;

export function safeExternalUrl(raw: unknown, kind: LinkKind): URL | null {
  if (typeof raw !== 'string' || raw.length > 512) return null;
  try {
    const u = new URL(raw);
    const r = LINK_RULES[kind];
    if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash || !r.host.test(u.hostname) || !r.path.test(u.pathname)) return null;
    if (u.search && (!r.query || !/^\?[A-Za-z0-9_=&.-]{1,120}$/.test(u.search))) return null;
    return u;
  } catch {
    return null;
  }
}

/** External link (per-purpose allowlist, https only) or plain-text fallback. `label` replaces the host-derived text. */
export function extLink(url: unknown, kind: LinkKind, label?: string): El {
  const u = safeExternalUrl(url, kind);
  if (!u) return h('span.mono.muted', label ?? 'link withheld (not an allowed destination)');
  return h('a', { href: u.toString(), rel: 'noopener noreferrer external', target: '_blank' }, label ?? hostLabel(u.hostname), h('span.sr-only', ' (opens in a new tab)'));
}
