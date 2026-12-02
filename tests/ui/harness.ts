/**
 * Test harness (environment: browser + fixtures): a tiny static server for apps/web/dist with the
 * production CSP, and a page.route() API mock that records every request. All data is synthetic.
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Page, Request } from '@playwright/test';
import { POLICY, health, keyset, type World } from './fixtures/factory';

export const DIST = fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));
export const SHOTS = fileURLToPath(new URL('../../test-results/ui/', import.meta.url));
export const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";
export const SESSION_TOKEN = 'fixture-session-token-0123456789abcdef';

const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };

/**
 * Serves dist/ like the Worker does: index.html, app.js/app.css and the content-hashed chunks.
 * `tamper` lets a test alter a file (it also gets how many times that file was requested, 1-based);
 * `requests` counts the requests per file.
 */
export async function startStatic(tamper?: (file: string, body: Buffer, nth: number) => Buffer): Promise<{ url: string; requests: Map<string, number>; close(): Promise<void> }> {
  const requests = new Map<string, number>();
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0]!;
    const file = path === '/' ? 'index.html' : path.slice(1);
    const nth = (requests.get(file) ?? 0) + 1;
    requests.set(file, nth);
    const ext = /^[A-Za-z0-9_.-]+\.(html|js|css)$/.exec(file)?.[1];
    if (!ext || file.includes('..')) {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"NOT_FOUND","message":"not found","requestId":"static","retryable":false}}');
      return;
    }
    readFile(`${DIST}${file}`).then(
      (buf) => res.writeHead(200, { 'content-type': TYPES[ext]!, 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' }).end(tamper ? tamper(file, buf, nth) : buf),
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => {
      server.close(() => r());
      server.closeAllConnections();
    }),
  };
}

export interface Reply { status?: number; body?: unknown; text?: string; headers?: Record<string, string>; delayMs?: number }
export type Handler = (req: Request, path: string) => Reply | Promise<Reply>;
export interface Recorded { method: string; path: string; headers: Record<string, string>; body: unknown }

/** Installs fixture handlers; `over` keys are "METHOD /path" (exact) or "METHOD /prefix*". */
export async function mockApi(page: Page, w: World, over: Record<string, Handler> = {}): Promise<Recorded[]> {
  const log: Recorded[] = [];
  const base: Record<string, Handler> = {
    'GET /api/v1/health': () => ({ body: health(w) }),
    'GET /api/v1/demo/mints': () => ({ body: { mints: [
      { mint: w.mints[0], label: 'Fixture token A (synthetic)', selection: 'Synthetic test fixture — not chosen from live data' },
      { mint: w.mints[1], label: 'Fixture token B (synthetic)', selection: 'Synthetic test fixture — not chosen from live data' },
    ] } }),
    'GET /api/v1/policies/demo-conservative-v1': () => ({ body: { config: POLICY, hash: w.policyHash } }),
    'POST /api/v1/sessions': () => ({ status: 201, body: { sessionToken: SESSION_TOKEN, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), limits: { assessmentsPerHour: 20, maxActiveWatches: 2, maxWatchSec: 3600 } } }),
    'GET /.well-known/sentinel-keys.json': () => ({ body: keyset(w.live, w.now) }),
    'GET /replay/.well-known/sentinel-keys.json': () => ({ body: keyset(w.replay, w.now) }),
  };
  const handlers = { ...base, ...over };
  const handle = async (route: import('@playwright/test').Route): Promise<void> => {
    const req = route.request();
    const url = new URL(req.url());
    const key = `${req.method()} ${url.pathname}`;
    let body: unknown = null;
    try {
      body = req.postData() ? JSON.parse(req.postData()!) : null;
    } catch {
      body = req.postData();
    }
    log.push({ method: req.method(), path: url.pathname, headers: await req.allHeaders(), body });
    const h = handlers[key] ?? Object.entries(handlers).find(([k]) => k.endsWith('*') && key.startsWith(k.slice(0, -1)))?.[1];
    const r: Reply = h ? await h(req, url.pathname) : { status: 404, body: { error: { code: 'NOT_FOUND', message: 'no fixture', requestId: 'fixture', retryable: false } } };
    if (r.delayMs) await new Promise((x) => setTimeout(x, r.delayMs));
    await route.fulfill({
      status: r.status ?? 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-request-id': 'req-fixture', date: new Date().toUTCString(), ...r.headers },
      body: r.text ?? JSON.stringify(r.body ?? null),
    });
  };
  await page.route('**/api/**', handle);
  await page.route('**/.well-known/**', handle);
  return log;
}

/** Collects CSP violations and page errors so every test can assert there were none. */
export async function watchPage(page: Page): Promise<string[]> {
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  await page.addInitScript({ content: "document.addEventListener('securitypolicyviolation', (e) => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));" });
  return problems;
}

export const noOverflow = (page: Page): Promise<{ scroll: number; inner: number }> =>
  page.evaluate('({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth })') as Promise<{ scroll: number; inner: number }>;
