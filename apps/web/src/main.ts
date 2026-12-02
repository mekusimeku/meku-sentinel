/** MEKU SI · SENTINEL — judge-facing UI entry point: binds the static shell, health badge and hash router. */
import { systemClock, type FetchLike, type PolicyConfig } from '@sentinel/contracts';
import { Api } from './api';
import { ServerClock } from './clock';
import type { AppCtx } from './context';
import { doc, sessionStore, win, type El } from './dom';
import { fmtTime } from './format';
import type { Health } from './guards';
import { Scope, setLiveRegion } from './ui';
import { developersView } from './views/developers';
import { judgeView } from './views/judge';
import { labView } from './views/lab';
import { watchView } from './views/watch';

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
  const api = new Api({ fetch: fetchFn, clock, storage: sessionStore() });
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
    watchAssessments: new Map(),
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
    const view =
      route.name === 'watch' ? watchView(ctx, scope, route.id) :
      route.name === 'lab' ? labView(ctx, scope) :
      route.name === 'developers' ? developersView(ctx, scope) :
      judgeView(ctx, scope);
    d.title = `${route.name === 'lab' ? 'REPLAY · Challenge Lab · ' : route.name === 'judge' ? '' : `${route.name[0]!.toUpperCase()}${route.name.slice(1)} · `}MEKU SI · SENTINEL`;
    main.replaceChildren(view);
    renderBadge();
    if (focus) {
      w.scrollTo({ top: 0 });
      main.querySelector('h1')?.focus({ preventScroll: true });
    }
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
