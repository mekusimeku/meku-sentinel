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

/** Runs in the page: outline colour vs the nearest opaque background behind the ring (the ring is drawn outside the element). */
const RING_PROBE = `(() => {
  const el = document.activeElement;
  const rgb = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]) => { const f = (x) => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  let p = el.parentElement, bg = 'rgb(255, 255, 255)';
  for (; p; p = p.parentElement) { const c = getComputedStyle(p).backgroundColor; const v = rgb(c); if (v.length === 3 || (v.length === 4 && v[3] === 1)) { bg = c; break; } }
  const s = getComputedStyle(el);
  const [a, b] = [lum(rgb(s.outlineColor)), lum(rgb(bg))].sort((x, y) => y - x);
  return { tag: el.tagName, text: (el.textContent || '').trim().slice(0, 30), inDecision: !!el.closest('.decision'), style: s.outlineStyle, width: s.outlineWidth, ratio: (a + 0.05) / (b + 0.05), color: s.outlineColor, bg };
})()`;

test('keyboard focus stays visible (>= 3:1) on every control of the REVIEW, ALLOW and BLOCK cards (P3)', async ({ page }) => {
  const cards = { REVIEW: await makeAssessment(w, { decision: 'REVIEW' }), ALLOW: await makeAssessment(w, { decision: 'ALLOW' }), BLOCK: await makeAssessment(w, { decision: 'BLOCK' }) };
  let next: keyof typeof cards = 'REVIEW';
  await mockApi(page, w, { 'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: cards[next] } }) });
  await page.goto(server.url);
  for (const d of ['REVIEW', 'ALLOW', 'BLOCK'] as const) {
    next = d;
    await page.getByLabel('USD amount (hypothetical)').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.decision-word')).toHaveText(d);
    await expect(page.locator('.decision-word')).toBeFocused();
    const seen: string[] = [];
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      const r = (await page.evaluate(RING_PROBE)) as { tag: string; text: string; inDecision: boolean; style: string; width: string; ratio: number; color: string; bg: string };
      if (!r.inDecision) break;
      seen.push(r.text);
      expect(r.style, `${d} ${r.text}`).toBe('solid');
      expect(r.width, `${d} ${r.text}`).toBe('3px');
      expect(r.ratio, `${d} card: ring ${r.color} on ${r.bg} for "${r.text}"`).toBeGreaterThanOrEqual(3);
    }
    expect(seen.length, `${d}: focusable controls reached`).toBeGreaterThanOrEqual(4); // Verify, Watch, duration, Copy, details…
    if (d === 'REVIEW') await page.locator('.decision').screenshot({ path: `${SHOTS}focus-review-1280.png` });
  }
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

for (const reducedMotion of ['reduce', 'no-preference'] as const) {
  test(`the integrity boot note stays hidden during a normal slow start (${reducedMotion})`, async ({ browser }) => {
    const ctx = await browser.newContext({ reducedMotion });
    const page = await ctx.newPage();
    const w = await makeWorld();
    try {
      await mockApi(page, w);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      await page.route((u) => u.pathname === '/app.js', async (r) => { await held; await r.continue(); });
      await page.goto(server.url, { waitUntil: 'commit' });
      await page.waitForSelector('#boot-note', { state: 'attached' });
      // Well inside the 1.2 s grace period: a normal (slow) start must not show "the interface did not start".
      await page.waitForTimeout(400);
      await expect(page.locator('#boot-note')).toBeHidden();
      release();
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    } finally {
      await ctx.close();
    }
  });
}
