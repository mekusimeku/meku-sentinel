/** Shared UI building blocks. Everything renders text through text nodes only. */
import { describeFailure } from './api';
import { doc, h, win, type Child, type El, type InputEl } from './dom';

/** Lifetime scope for a view: timers and fetches are cancelled when the view is replaced. */
export class Scope {
  private readonly ctrl = new AbortController();
  private readonly timers: number[] = [];
  get signal(): AbortSignal {
    return this.ctrl.signal;
  }
  get disposed(): boolean {
    return this.ctrl.signal.aborted;
  }
  /** Repeating timer (runs once immediately); returns a stop function. */
  every(ms: number, fn: () => void): () => void {
    if (this.disposed) return () => undefined;
    fn();
    const t = setInterval(fn, ms) as unknown as number;
    this.timers.push(t);
    return () => clearInterval(t);
  }
  later(ms: number, fn: () => void): void {
    if (!this.disposed) this.timers.push(setTimeout(() => this.disposed || fn(), ms) as unknown as number);
  }
  dispose(): void {
    this.ctrl.abort();
    for (const t of this.timers) clearInterval(t), clearTimeout(t);
  }
}

let live: El | null = null;
export const setLiveRegion = (el: El | null): void => {
  live = el;
};
/** Polite screen-reader announcement for state changes (never for ticking counters). */
export function announce(msg: string): void {
  const r = live;
  if (!r) return;
  r.textContent = '';
  setTimeout(() => (r.textContent = msg), 30);
}

export const tag = (text: string, kind: string): El => h(`span.tag.tag-${kind}`, text);
export const label = (text: string): El => h('span.label', text);
export const mono = (text: string, cls = ''): El => h('span.mono', { class: cls }, text);
export const num = (text: string | number): El => h('span.num', String(text));

export const sectionHead = (index: string, title: string, sub?: string): El =>
  h('header.section-head', h('span.section-index', { 'aria-hidden': 'true' }, index), h('h2', title), sub && h('p.section-sub', sub));

/** Definition grid of label/value pairs. */
export function kv(rows: Array<[string, Child | Child[]]>, cls = ''): El {
  const dl = h('dl.kv', { class: cls });
  for (const [k, v] of rows) dl.append(h('div.kv-row', h('dt', k), h('dd', ...(Array.isArray(v) ? v : [v]))));
  return dl;
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await win().navigator.clipboard!.writeText(text);
    return true;
  } catch {
    const ta = h('textarea.sr-only', { readonly: true, 'aria-hidden': 'true' }) as InputEl;
    ta.value = text;
    doc().body.append(ta);
    ta.select();
    const ok = doc().execCommand?.('copy') ?? false;
    ta.remove();
    return ok;
  }
}

export function copyButton(text: () => string, what: string): El {
  const b = h('button.btn-copy', { type: 'button', 'aria-label': `Copy ${what}` }, 'Copy');
  b.addEventListener('click', () => {
    void writeClipboard(text()).then((ok) => {
      b.textContent = ok ? 'Copied' : 'Select & copy';
      announce(ok ? `${what} copied` : `Copy failed; select the ${what} manually`);
      setTimeout(() => (b.textContent = 'Copy'), 1600);
    });
  });
  return b;
}

/** Full, wrapping, copyable address or hash. */
export const copyable = (value: string, what: string): El => h('span.copyable', h('span.mono.break', value), copyButton(() => value, what));

export function errorBox(e: unknown, retry?: () => void): El {
  const d = describeFailure(e);
  return h('div.notice.notice-error', { role: 'alert' }, h('strong', d.title), h('p', d.detail), retry && button('Retry', 'btn-ghost', retry));
}

export const notice = (title: string, ...body: Child[]): El => h('div.notice.notice-warn', h('strong', title), ...body);

export function button(text: string, cls: string, onClick: () => void): El {
  const b = h('button.btn', { type: 'button', class: cls }, text);
  b.addEventListener('click', onClick);
  return b;
}

export function setBusy(b: El, busy: boolean, busyText?: string): void {
  (b as InputEl).disabled = busy;
  if (busy) b.setAttribute('aria-busy', 'true');
  else b.removeAttribute('aria-busy');
  // Only plain-text buttons swap their label; structured buttons keep their children.
  if (busy && busyText) {
    b.dataset.label ??= b.textContent ?? '';
    b.textContent = busyText;
  } else if (!busy && b.dataset.label !== undefined) {
    b.textContent = b.dataset.label;
    delete b.dataset.label;
  }
}

/** Clones a static, author-written <template> from index.html (no data is ever parsed as markup). */
export function fromTemplate(id: string): El {
  const t = doc().getElementById(id) as (El & { content?: { cloneNode(deep: boolean): unknown } }) | null;
  const wrap = h('div.tpl');
  if (t?.content) wrap.append(t.content.cloneNode(true) as El);
  return wrap;
}
