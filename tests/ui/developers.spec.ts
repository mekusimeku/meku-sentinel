/** Environment: browser (Chromium) + synthetic fixtures. Developer screen content and secret hygiene. */
import { expect, test } from '@playwright/test';
import { health, makeAssessment, makeWorld, type World } from './fixtures/factory';
import { SESSION_TOKEN, SHOTS, mockApi, startStatic, watchPage } from './harness';

let server: Awaited<ReturnType<typeof startStatic>>;
let w: World;
test.beforeAll(async () => {
  server = await startStatic();
  w = await makeWorld();
});
test.afterAll(async () => server.close());

test('developer panel: credential-free curl, MCP setup, CLI, build SHA and policy hash, links and disclaimer', async ({ page }) => {
  const problems = await watchPage(page);
  await mockApi(page, w);
  await page.goto(`${server.url}/#/developers`);
  const main = page.locator('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Wire SENTINEL into an agent.');
  await expect(main).toContainText(`curl -sS -X POST '${server.url}/api/v1/sessions'`);
  await expect(main).toContainText(`"mint":"${w.mints[0]}"`);
  await expect(main).toContainText(`${server.url}/api/v1/receipts/<RECEIPT_ID>/status`);
  await expect(main).toContainText(`"url": "${server.url}/mcp"`);
  await expect(main).toContainText('"Authorization": "Bearer <SESSION_TOKEN>"');
  await expect(main).toContainText('packages/mcp-stdio');
  await expect(main).toContainText('node packages/client/src/cli.ts verify');
  await expect(main).toContainText('0123456789abcdef0123456789abcdef01234567');
  await expect(main).toContainText(w.policyHash);
  await expect(main).not.toContainText('publication pending');
  const repoLink = main.locator('a[href="https://github.com/mekusimeku/meku-sentinel"]');
  await expect(repoLink).toHaveCount(1);
  await expect(repoLink).toHaveText('github.com/mekusimeku/meku-sentinel');
  await expect(main.locator('a[href="https://github.com/mekusimeku/meku-sentinel#readme"]')).toHaveCount(1);
  await expect(main).toContainText('no tracking, no analytics, no cookies');
  await expect(main).toContainText('Not affiliated with or endorsed by CoinGecko, Superteam or Solana Foundation.');
  await expect(page.locator('.code .btn-copy').first()).toBeVisible();
  await page.screenshot({ path: `${SHOTS}developers-1280.png`, fullPage: true });
  expect(problems).toEqual([]);
});

test('no secret ever reaches the DOM, URLs or storage other than the guest token in sessionStorage', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  const log = await mockApi(page, w, { 'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a } }) });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('.decision-word')).toHaveText('ALLOW');
  for (const route of ['#/', '#/developers', '#/lab', '#/watch']) {
    await page.goto(`${server.url}/${route}`);
    const html = (await page.content()) + (await page.evaluate('document.body.innerText') as string);
    expect(html).not.toContain(SESSION_TOKEN);
    expect(html).not.toMatch(/x-cg-(?:pro|demo)-api-key|COINGECKO_API_KEY|SENTINEL_SIGNING_KEY|SENTINEL_ADMIN_TOKEN|PRIVATE KEY/);
    expect(html.match(/Bearer (?!<SESSION_TOKEN>|&lt;SESSION_TOKEN&gt;)\S+/g) ?? []).toEqual([]);
  }
  expect(log.every((r) => !r.path.includes(SESSION_TOKEN) && !r.path.includes('token='))).toBe(true);
  expect(await page.evaluate('document.cookie')).toBe('');
  expect(await page.evaluate('localStorage.length')).toBe(0);
  const stored = await page.evaluate('JSON.stringify(Object.keys(sessionStorage))');
  expect(stored).toBe('["sentinel.guestSession.v1"]');
});

test('developer panel shows the CoinGecko plan in use and why REST is not OK (CoinGecko plan support)', async ({ page }) => {
  const problems = await watchPage(page);
  const base = health(w);
  const p = base.providers as Record<string, Record<string, unknown>>;
  await mockApi(page, w, {
    'GET /api/v1/health': () => ({ body: { ...base, providers: { ...p, coingeckoRest: { ...p.coingeckoRest, plan: 'demo', planSource: 'detected', reason: 'KEY_REJECTED' }, coingeckoWs: { state: 'DISABLED', lastSuccessAt: null, reason: 'PLAN_NOT_SUPPORTED' } } } }),
  });
  await page.goto(`${server.url}/#/developers`);
  await expect(page.locator('#dev-build')).toContainText('CoinGecko plan');
  await expect(page.locator('#dev-build')).toContainText('Demo (REST only, no price stream) · KEY_REJECTED');
  expect(problems).toEqual([]);
});

test('developer panel shows neutral IDLE state for CoinGecko WebSocket when no watches are active', async ({ page }) => {
  const problems = await watchPage(page);
  const base = health(w, { watches: { active: 0, max: 10 } });
  const p = base.providers as Record<string, Record<string, unknown>>;
  await mockApi(page, w, {
    'GET /api/v1/health': () => ({
      body: {
        ...base,
        providers: {
          ...p,
          coingeckoWs: { state: 'DISCONNECTED', lastSuccessAt: null, reason: null, idle: true },
        },
      },
    }),
  });
  await page.goto(`${server.url}/#/developers`);
  const wsTag = page.locator('#dev-build .tag-neutral');
  await expect(wsTag).toHaveCount(1);
  await expect(wsTag).toHaveText('IDLE');
  await expect(page.locator('#dev-build')).toContainText('connects during active watches');
  expect(problems).toEqual([]);
});
