/**
 * Environment: browser (Chromium) + synthetic fixtures. Subresource Integrity never fails open.
 * - Every emitted JS file (app.js and every lazy chunk, from dist/web-manifest.json) is tampered in
 *   turn, on every request: its code never executes and the UI shows a fail-closed state wherever the
 *   file is needed. Chromium itself reports the integrity failure.
 * - In a full walk through every screen and the verifier, every file is fetched exactly once, so no
 *   file is ever fetched a second time (without integrity) for a static import or import().
 * - lazy() fails closed where integrity cannot be enforced, and always settles (timeout).
 * No fixed sleeps: every step waits for an explicit page state, with generous bounds for loaded machines.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type ConsoleMessage, type Page, type Route } from '@playwright/test';
import { LAZY_TIMEOUT_MS } from '../../apps/web/src/lazy';
import { makeAssessment, makeWorld, statusFor, type World } from './fixtures/factory';
import { DIST, mockApi, startStatic } from './harness';

type Manifest = { files: Record<string, unknown>; initial: string[]; lazy: Record<string, string[]> };
const manifest = JSON.parse(readFileSync(`${DIST}web-manifest.json`, 'utf8')) as Manifest;
const JS_FILES = Object.keys(manifest.files).filter((f) => f.endsWith('.js'));
const SLOW = { timeout: 20_000 };

let w: World;
test.beforeAll(async () => {
  w = await makeWorld();
});

/** The marker runs first in the module body, so any execution of a tampered file is recorded. */
const tamperOnly = (target: string) => (file: string, body: Buffer): Buffer =>
  file === target ? Buffer.concat([Buffer.from(`globalThis.__tampered = (globalThis.__tampered || []).concat(${JSON.stringify(file)});\n`), body]) : body;
const tamperedRan = (page: Page): Promise<unknown> => page.evaluate('globalThis.__tampered');

async function judgeApi(page: Page): Promise<void> {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a } }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
  });
}

/** Opens a fresh document where lazy module `mod` is needed and waits for its fail-closed state. */
async function expectFailClosed(page: Page, base: string, mod: string, n: number): Promise<void> {
  const url = `${base}/?doc=${n}`;
  if (mod === 'watch' || mod === 'lab' || mod === 'developers') {
    await page.goto(`${url}#/${mod}`);
    await expect(page.locator('#main h1')).toHaveText('Screen unavailable', SLOW);
    await expect(page.getByRole('alert')).toContainText('LOAD_FAILED');
    await expect(page.locator('#main')).not.toContainText(mod === 'lab' ? 'Start controlled replay' : mod === 'watch' ? 'Start watch' : 'Wire SENTINEL');
  } else if (mod === 'assessment') {
    await page.goto(url);
    await page.getByRole('button', { name: 'Run assessment' }).click();
    await expect(page.getByRole('alert')).toContainText('LOAD_FAILED', SLOW);
    await expect(page.locator('.decision-word')).toHaveCount(0);
  } else if (mod === 'verify') {
    await page.goto(url);
    await page.getByRole('button', { name: 'Run assessment' }).click();
    await expect(page.locator('.decision-word')).toHaveText('ALLOW', SLOW);
    await page.getByRole('button', { name: 'Verify receipt' }).click();
    await expect(page.locator('.verify-out')).toHaveText('Verification could not run. A consumer must refuse.', SLOW);
    await expect(page.locator('.report')).toHaveCount(0);
  } else {
    throw new Error(`no fail-closed check for lazy module ${mod}`);
  }
}

test('the build emits one first-paint script and lists every other JS file as a lazy, integrity-checked file', () => {
  expect(manifest.initial).toEqual(['app.js']);
  const listed = new Set(Object.values(manifest.lazy).flat());
  expect(JS_FILES.filter((f) => f !== 'app.js' && !listed.has(f))).toEqual([]);
  expect(Object.keys(manifest.lazy).sort()).toEqual(['assessment', 'developers', 'lab', 'verify', 'watch']);
  const html = readFileSync(`${DIST}index.html`, 'utf8');
  expect(html.match(/<script\b[^>]*>/g)).toEqual([expect.stringMatching(/^<script type="module" src="\/app\.js" integrity="sha384-[A-Za-z0-9+/]{64}">$/)]);
  expect(html).not.toContain('modulepreload');
});

for (const file of JS_FILES) {
  test(`tampered ${file} never executes and the UI fails closed`, async ({ page }) => {
    test.setTimeout(90_000);
    const s = await startStatic(tamperOnly(file));
    const integrityErrors: string[] = [];
    const onConsole = (m: ConsoleMessage): void => {
      if (/integrity/i.test(m.text()) && m.text().includes(`/${file}`)) integrityErrors.push(m.text());
    };
    page.on('console', onConsole);
    try {
      await judgeApi(page);
      if (file === 'app.js') {
        // goto waits for the load event, which follows the (failed) module script: app.js has had its chance to run.
        await page.goto(s.url);
        await expect(page.locator('#boot-note')).toBeVisible(SLOW);
        await expect(page.locator('#boot-note')).toContainText('the interface did not start');
        await expect(page.getByRole('button', { name: 'Run assessment' })).toHaveCount(0);
        await expect(page.locator('#live-badge')).toHaveText('UNKNOWN');
        expect(await tamperedRan(page)).toBeUndefined();
      } else {
        const mods = Object.keys(manifest.lazy).filter((m) => manifest.lazy[m]!.includes(file));
        expect(mods.length, `${file} is listed for some lazy module`).toBeGreaterThan(0);
        // The verifier is reached through the result renderer; when both need this file, the renderer's failure is the fail-closed state.
        const reachable = mods.filter((m) => m !== 'verify' || !manifest.lazy.assessment!.includes(file));
        let n = 0;
        for (const mod of reachable) {
          await expectFailClosed(page, s.url, mod, ++n);
          expect(await tamperedRan(page), `${file} via ${mod}`).toBeUndefined();
        }
      }
      expect(s.requests.get(file) ?? 0).toBeGreaterThan(0); // the tampered file really was requested
      await expect.poll(() => integrityErrors.length, SLOW).toBeGreaterThan(0); // and Chromium blocked it for integrity
    } finally {
      page.off('console', onConsole);
      await s.close();
    }
  });
}

test('a tampered lazy stylesheet fails closed too: its module is not used', async ({ page }) => {
  test.setTimeout(90_000);
  const cssFiles = [...new Set(Object.values(manifest.lazy).flat().filter((f) => f.endsWith('.css')))];
  expect(cssFiles.length).toBeGreaterThan(0);
  let n = 0;
  for (const file of cssFiles) {
    const s = await startStatic((f, body) => (f === file ? Buffer.concat([body, Buffer.from('\nbody{display:none}\n')]) : body));
    try {
      await page.unrouteAll();
      await judgeApi(page);
      // The first module that lists this stylesheet (the verifier is reached through the result renderer).
      const mod = Object.keys(manifest.lazy).find((m) => manifest.lazy[m]!.includes(file) && (m !== 'verify' || !manifest.lazy.assessment!.includes(file)))!;
      await expectFailClosed(page, s.url, mod, ++n);
      expect(s.requests.get(file), file).toBe(1);
    } finally {
      await s.close();
    }
  }
});

test('every file is fetched exactly once while every screen and the verifier run (never again without integrity)', async ({ page }) => {
  test.setTimeout(60_000);
  // Any second request would be served tampered: a refetch for a static import or import() would show up here.
  const s = await startStatic((file, body, nth) => (nth > 1 ? tamperOnly(file)(file, body) : body));
  try {
    await judgeApi(page);
    await page.goto(s.url);
    await page.getByRole('button', { name: 'Run assessment' }).click();
    await expect(page.locator('.decision-word')).toHaveText('ALLOW', SLOW);
    await page.getByRole('button', { name: 'Verify receipt' }).click();
    await expect(page.locator('.report-verdict')).toContainText('PROCEED', SLOW);
    await page.goto(`${s.url}/#/watch`);
    await expect(page.getByRole('button', { name: 'Start watch' })).toBeVisible(SLOW);
    await page.goto(`${s.url}/#/lab`);
    await expect(page.getByRole('button', { name: 'Start controlled replay' })).toBeVisible(SLOW);
    await page.goto(`${s.url}/#/developers`);
    await expect(page.locator('#main h1')).toHaveText('Wire SENTINEL into an agent.', SLOW);
    const served = Object.keys(manifest.files).filter((f) => f !== 'web-manifest.json');
    expect(Object.fromEntries(served.map((f) => [f, s.requests.get(f) ?? 0]))).toEqual(Object.fromEntries(served.map((f) => [f, 1])));
    expect(await tamperedRan(page)).toBeUndefined();
  } finally {
    await s.close();
  }
});

test('on-demand code is refused (LOAD_FAILED, nothing fetched) where the browser cannot enforce integrity', async ({ page }) => {
  const s = await startStatic();
  try {
    await mockApi(page, w);
    await page.addInitScript({ content: 'delete HTMLScriptElement.prototype.integrity;' });
    await page.goto(`${s.url}/#/developers`);
    await expect(page.locator('#main h1')).toHaveText('Screen unavailable', SLOW);
    await expect(page.getByRole('alert')).toContainText('LOAD_FAILED');
    expect([...s.requests.keys()].filter((f) => !['index.html', 'app.js', 'app.css'].includes(f))).toEqual([]);
  } finally {
    await s.close();
  }
});

test('lazy() always settles: a file that never answers ends in LOAD_FAILED after the timeout, and Retry then loads it', async ({ page }) => {
  const s = await startStatic();
  try {
    await mockApi(page, w);
    const devJs = manifest.lazy.developers!.filter((f) => f.endsWith('.js'));
    const held: Route[] = [];
    const isDevJs = (u: URL): boolean => devJs.some((f) => u.pathname === `/${f}`);
    await page.route(isDevJs, (route) => void held.push(route)); // never answered while held
    await page.clock.install();
    await page.goto(`${s.url}/#/developers`, { waitUntil: 'domcontentloaded' }); // a pending script also holds back the load event
    await expect.poll(() => held.length, SLOW).toBeGreaterThan(0);
    await expect(page.locator('#main')).toContainText('Loading…');
    await page.clock.fastForward(LAZY_TIMEOUT_MS);
    await expect(page.locator('#main h1')).toHaveText('Screen unavailable', SLOW);
    await expect(page.getByRole('alert')).toContainText('LOAD_FAILED');
    // The file finally arrives (still checked against its integrity); Retry then shows the screen.
    await page.unroute(isDevJs);
    for (const r of held.splice(0)) await r.continue();
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.locator('#main h1')).toHaveText('Wire SENTINEL into an agent.', SLOW);
  } finally {
    await s.close();
  }
});
