/**
 * Environment: browser (Chromium emulation) + synthetic fixtures. Responsive layout (320–430 px),
 * keyboard access, visible focus, landmarks and reduced motion. Emulation is not device evidence:
 * real iPhone Safari testing is tracked separately.
 */
import { expect, test, type Page } from '@playwright/test';
import { event, makeAssessment, makeWorld, sse, statusFor, watchFor, type World } from './fixtures/factory';
import { SHOTS, mockApi, noOverflow, startStatic } from './harness';

let server: Awaited<ReturnType<typeof startStatic>>;
let w: World;
test.beforeAll(async () => {
  server = await startStatic();
  w = await makeWorld();
});
test.afterAll(async () => server.close());

async function fullMock(page: Page): Promise<void> {
  const a = await makeAssessment(w, { decision: 'REVIEW', hostile: true });
  const replay = await makeAssessment(w, { decision: 'ALLOW', env: 'replay' });
  const watch = watchFor(w, a);
  const rwatch = watchFor(w, replay);
  await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a } }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
    'GET /api/v1/replay/receipts/*': () => ({ body: statusFor(replay.receipt, Date.now()) }),
    [`GET /api/v1/watches/${watch.watchId}`]: () => ({ body: { watch, currentReceipt: a.receipt, events: [event(w, watch.watchId, 1, 'WATCH_STARTED'), event(w, watch.watchId, 2, 'NO_CHANGE', { decision: 'REVIEW', note: 'x'.repeat(200) })] } }),
    [`GET /api/v1/watches/${watch.watchId}/events`]: () => ({ headers: { 'content-type': 'text/event-stream' }, text: sse([event(w, watch.watchId, 3, 'DECISION_CHANGED', { from: 'ALLOW', to: 'REVIEW' })]), delayMs: 100 }),
    'POST /api/v1/replay/watches': () => ({ status: 201, body: { watch: rwatch, assessment: replay } }),
  });
}

for (const width of [320, 375, 390, 430]) {
  test(`no horizontal overflow at ${width} px on every screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await fullMock(page);
    await page.goto(server.url);
    expect(await noOverflow(page)).toEqual({ scroll: width, inner: width });
    await page.getByRole('button', { name: 'Run assessment' }).click();
    await expect(page.locator('.decision-word')).toHaveText('REVIEW');
    await page.locator('details.drawer > summary').click();
    await page.locator('details.ids > summary').click();
    await page.getByRole('button', { name: 'Verify receipt' }).click();
    await expect(page.locator('.report')).toBeVisible();
    expect(await noOverflow(page), 'judge result').toEqual({ scroll: width, inner: width });
    await page.screenshot({ path: `${SHOTS}judge-${width}.png` });
    await page.locator('.decision').screenshot({ path: `${SHOTS}judge-decision-${width}.png` });
    for (const route of ['#/watch/wch_live_fixture0000001', '#/watch', '#/lab', '#/developers']) {
      await page.goto(`${server.url}/${route}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      if (route === '#/lab') {
        await page.getByRole('button', { name: 'Start controlled replay' }).click();
        await expect(page.locator('.decision-word')).toHaveText('ALLOW');
      }
      if (route.startsWith('#/watch/')) await expect(page.locator('.ev-DECISION_CHANGED')).toHaveCount(1);
      expect(await noOverflow(page), route).toEqual({ scroll: width, inner: width });
      await page.screenshot({ path: `${SHOTS}${route.replace(/[#/]/g, '') || 'home'}-${width}.png`, fullPage: true });
    }
  });
}

test('keyboard: skip link, nav and the primary button are reachable with a visible orange focus ring', async ({ page }) => {
  await fullMock(page);
  await page.goto(server.url);
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip')).toBeFocused();
  let reached = false;
  for (let i = 0; i < 12 && !reached; i++) {
    await page.keyboard.press('Tab');
    reached = (await page.evaluate("document.activeElement && document.activeElement.textContent === 'Assess an intent'")) as boolean;
  }
  expect(reached).toBe(true);
  const ring = (await page.evaluate("(() => { const s = getComputedStyle(document.activeElement); return [s.outlineStyle, s.outlineColor, s.outlineWidth].join(' '); })()")) as string;
  expect(ring).toBe('solid rgb(255, 96, 0) 3px');
  await page.keyboard.press('Enter');
  await expect(page.locator('.mint-option input').first()).toBeFocused();
  // The whole flow works from the keyboard: submit the form with Enter in the amount field.
  await page.getByLabel('USD amount (hypothetical)').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.decision-word')).toHaveText('REVIEW');
  await page.locator('main').screenshot({ path: `${SHOTS}focus-1280.png` });
});

test('landmarks, labels and live regions are present', async ({ page }) => {
  await fullMock(page);
  await page.goto(server.url);
  await expect(page.getByRole('banner')).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.getByRole('contentinfo')).toHaveCount(1);
  await expect(page.locator('#announcer[aria-live="polite"]')).toHaveCount(1);
  await expect(page.locator('.status-line [role="status"][aria-live="polite"]')).toHaveCount(1);
  await expect(page.locator('.status-line .num[aria-live], .conn[aria-live], .conn[role]')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Assess' })).toHaveAttribute('aria-current', 'page');
  for (const input of await page.locator('main input:not([type=radio]), main select').all()) {
    const named = (await input.getAttribute('aria-label')) ?? (await input.getAttribute('id'));
    expect(named).toBeTruthy();
  }
  expect(await page.evaluate('document.documentElement.lang')).toBe('en');
});

test('reduced motion disables animation; default motion keeps only state transitions', async ({ browser }) => {
  for (const reducedMotion of ['reduce', 'no-preference'] as const) {
    const ctx = await browser.newContext({ reducedMotion });
    const page = await ctx.newPage();
    await fullMock(page);
    await page.goto(server.url);
    await page.getByRole('button', { name: 'Run assessment' }).click();
    await expect(page.locator('.decision-word')).toHaveText('REVIEW');
    const anim = await page.locator('.decision').evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { animationName: string } }).getComputedStyle(el).animationName);
    expect(anim).toBe(reducedMotion === 'reduce' ? 'none' : 'arrive');
    await ctx.close();
  }
});
