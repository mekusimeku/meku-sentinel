/** MEKU SI · SENTINEL — judge-facing UI entry point: binds the static shell, health badge and hash router. */
import { systemClock, type FetchLike, type PolicyConfig } from '@sentinel/contracts';
import { Api, ApiFailure } from './api';
import { ServerClock } from './clock';
import { WatchMemory, type AppCtx } from './context';
import { doc, h, sessionStore, win, type El } from './dom';
import { fmtTime } from './format';
import type { Health } from './guards';
import { lazy } from './lazy';
import { errorBox, Scope, setLiveRegion } from './ui';
import { judgeView } from './views/judge';

type View = (ctx: AppCtx, scope: Scope, id: string | null) => El;
/** Screens other than Judge mode are separate chunks, fetched with Subresource Integrity on first use (lazy.ts). */
const LAZY_VIEWS: Record<'watch' | 'lab' | 'developers', () => Promise<View>> = {
  watch: () => lazy('watch', () => import('./views/watch')).then((m) => m.watchView),
  lab: () => lazy('lab', () => import('./views/lab')).then((m) => m.labView),
  developers: () => lazy('developers', () => import('./views/developers')).then((m) => m.developersView),
};

export type Route = { name: 'judge' | 'lab' | 'developers' | 'watch'; id: string | null };

export function parseRoute(hash: string): Route {
  const m = /^#\/(lab|developers|watch)(?:\/([A-Za-z0-9_-]{8,128}))?$/.exec(hash);
  if (!m || (m[2] && m[1] !== 'watch')) return { name: 'judge', id: null };
  return { name: m[1] as Route['name'], id: m[2] ?? null };
}

export type BadgeState = 'LIVE' | 'DEGRADED' | 'UNKNOWN' | 'REPLAY';

/** LIVE only when the server itself reports status ok with live data enabled. */
export const badgeFor = (health: Health | null, replay: boolean): BadgeState =>
  replay ? 'REPLAY' : !health ? 'UNKNOWN' : health.status === 'ok' && health.liveEnabled ? 'LIVE' : 'DEGRADED';

const TITLES: Record<BadgeState, string> = {
  LIVE: 'Server reports live data healthy',
  DEGRADED: 'Server reports degraded status or live data disabled',
  UNKNOWN: 'Health not confirmed',
  REPLAY: 'Controlled replay: synthetic fixtures, not live data',
};

function boot(): void {
  const d = doc();
  const w = win();
  const $ = (id: string): El => d.getElementById(id)!;
  const clock = new ServerClock(systemClock);
  const fetchFn: FetchLike = (i, init) => fetch(i, init);
  const storage = sessionStore();
  const api = new Api({ fetch: fetchFn, clock, storage });
  const main = $('main');
  const badge = $('live-badge');
  const nav = d.querySelector('.nav')!.querySelectorAll('a');
  setLiveRegion($('announcer'));

  let health: Health | null = null;
  let healthAt = -1e9;
  let policy: Promise<{ config: PolicyConfig; hash: string } | null> | null = null;
  let route = parseRoute(w.location.hash);

  const renderBadge = (): void => {
    const s = badgeFor(health, route.name === 'lab');
    badge.className = `badge badge-${s}`;
    badge.querySelector('.badge-text')!.textContent = s;
    const t = `${TITLES[s]}${s === 'LIVE' && health?.time ? ` (${fmtTime(health.time)})` : ''}`;
    badge.setAttribute('title', t);
    badge.setAttribute('aria-label', `Data status ${s}. ${t}`);
    $('build-sha').textContent = `build ${health ? health.buildSha.slice(0, 12) : '—'}`;
  };

  const refreshHealth = async (): Promise<void> => {
    healthAt = clock.localNow();
    health = await api.health().catch(() => null);
    renderBadge();
  };

  const ctx: AppCtx = {
    api,
    clock,
    fetch: fetchFn,
    origin: w.location.origin,
    policy: () => (policy ??= api.policy().catch(() => (policy = null))),
    health: () => health,
    refreshHealth,
    navigate: (hash) => (w.location.hash === hash ? render(true) : (w.location.hash = hash)),
    watches: new WatchMemory(storage),
  };

  let scope = new Scope();
  const render = (focus: boolean): void => {
    scope.dispose();
    scope = new Scope();
    route = parseRoute(w.location.hash);
    for (let i = 0; i < nav.length; i++) {
      const a = nav[i]!;
      if (a.dataset.route === route.name) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    d.documentElement.classList.toggle('is-replay', route.name === 'lab');
    d.title = `${route.name === 'lab' ? 'REPLAY · Challenge Lab · ' : route.name === 'judge' ? '' : `${route.name[0]!.toUpperCase()}${route.name.slice(1)} · `}MEKU SI · SENTINEL`;
    const mount = (view: El): void => {
      main.replaceChildren(view);
      if (focus) {
        w.scrollTo({ top: 0 });
        main.querySelector('h1')?.focus({ preventScroll: true });
      }
    };
    const s = scope;
    const r = route;
    if (r.name === 'judge') mount(judgeView(ctx, s));
    else {
      main.replaceChildren(h('div.view', h('p.muted', { role: 'status' }, 'Loading…')));
      LAZY_VIEWS[r.name]().then(
        (view) => s.disposed || mount(view(ctx, s, r.id)),
        () => s.disposed || mount(h('div.view', h('h1', { tabindex: -1 }, 'Screen unavailable'),
          errorBox(new ApiFailure(0, 'LOAD_FAILED', 'This screen could not be loaded: a file failed its integrity check or the network failed. Nothing was executed.'), () => render(true)))),
      );
    }
    renderBadge();
    if (clock.localNow() - healthAt > 30_000) void refreshHealth();
  };

  // The skip link targets #main; keep the router from treating it as a route.
  d.querySelector('.skip')?.addEventListener('click', (e) => {
    e.preventDefault();
    main.focus();
  });
  w.addEventListener('hashchange', () => render(true));
  setInterval(() => void refreshHealth(), 60_000);
  render(false);
}

if ((globalThis as { document?: unknown }).document) boot();
