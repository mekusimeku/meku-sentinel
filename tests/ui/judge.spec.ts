/** Environment: browser (Chromium) + synthetic fixtures. Judge mode end to end against the built UI. */
import { expect, test } from '@playwright/test';
import { HOSTILE_NAME, health, makeAssessment, makeWorld, statusFor, type World } from './fixtures/factory';
import { SESSION_TOKEN, SHOTS, mockApi, startStatic, watchPage } from './harness';

let server: Awaited<ReturnType<typeof startStatic>>;
let w: World;
test.beforeAll(async () => {
  server = await startStatic();
  w = await makeWorld();
});
test.afterAll(async () => server.close());

test('renders the hero, one primary action and a LIVE badge only from health', async ({ page }) => {
  const problems = await watchPage(page);
  await mockApi(page, w);
  await page.goto(server.url);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('BEFORE AN AI SPENDS, IT SHOULD KNOW WHAT IT IS DOING.');
  await expect(page.getByText('A live, evidence-backed decision firewall for AI agents on Solana.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Assess an intent' })).toBeVisible();
  await expect(page.locator('.btn-primary')).toHaveCount(1);
  await expect(page.locator('#live-badge')).toHaveText('LIVE');
  await expect(page.getByText('MEKU SI', { exact: true }).first()).toBeVisible();
  await expect(page.locator('.mint-option')).toHaveCount(3);
  await page.screenshot({ path: `${SHOTS}judge-hero-1280.png` });
  expect(problems).toEqual([]);
});

test('badge is DEGRADED when live data is disabled and UNKNOWN when health fails', async ({ page }) => {
  await mockApi(page, w, { 'GET /api/v1/health': () => ({ body: health(w, { liveEnabled: false }) }) });
  await page.goto(server.url);
  await expect(page.locator('#live-badge')).toHaveText('DEGRADED');
  const p2 = await page.context().newPage();
  await mockApi(p2, w, { 'GET /api/v1/health': () => ({ status: 503, body: { error: { code: 'INTERNAL', message: 'down', requestId: 'x', retryable: true } } }) });
  await p2.goto(server.url);
  await expect(p2.locator('#live-badge')).toHaveText('UNKNOWN');
});

test('assess flow: honest waiting state, decision, reasons, evidence, attribution, AI trace and verification', async ({ page }) => {
  const problems = await watchPage(page);
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  const log = await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a }, delayMs: 700 }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
  });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Assess an intent' }).click();
  await expect(page.locator('.mint-option input:checked')).toHaveCount(1);
  await page.getByLabel('USD amount (hypothetical)').fill('250');
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.getByText('Request sent — gathering live evidence…')).toBeVisible();
  await expect(page.locator('.decision-word')).toHaveText('ALLOW');
  await expect(page.getByText(/ALLOW means only: passes this configured policy at this instant — not advice, not a guarantee, not a spending permission/)).toBeVisible();
  await expect(page.getByText('8 / 8 required evidence fields valid')).toBeVisible();
  await expect(page.locator('.expiry')).toContainText(/in 0[01]:\d\d/);
  await expect(page.locator('.decision')).toContainText(a.receipt.payload.receiptId);

  // The request is exactly the hypothetical intent, authenticated with the guest session.
  const post = log.find((r) => r.method === 'POST' && r.path === '/api/v1/assessments')!;
  expect(post.headers.authorization).toBe(`Bearer ${SESSION_TOKEN}`);
  const body = post.body as Record<string, string>;
  expect(Object.keys(body).sort()).toEqual(['chain', 'mint', 'policyId', 'requestId', 'side', 'usdNotional']);
  expect(body).toMatchObject({ chain: 'solana', mint: w.mints[0], side: 'ACQUIRE', usdNotional: '250', policyId: 'demo-conservative-v1' });
  expect(body.requestId).toMatch(/^[A-Za-z0-9_-]{8,80}$/);
  expect(log.some((r) => r.path.includes('token') || JSON.stringify(r.headers).includes('x-cg'))).toBe(false);

  // Server timeline from providerCalls (real outcomes, including the 429).
  await expect(page.locator('.wf-row')).toHaveCount(5);
  await expect(page.locator('.waterfall')).toContainText('HTTP_ERROR 429');
  // AI panel: status, provider/model, accepted/rejected tools, MODEL/SERVER origins.
  const ai = page.locator('.agent');
  await expect(ai).toContainText('fixture-model');
  await expect(ai).toContainText('1 accepted · 1 rejected');
  await expect(ai.locator('.tag-model')).toHaveText('MODEL');
  await expect(ai).toContainText('MODEL sentences are unverified AI commentary');
  await expect(ai).toContainText('Open questions (AI, unverified)');
  await expect(ai).toContainText('Is the second pool liquid enough to be a meaningful cross-check?');
  await expect(ai.locator('.tag-server')).toHaveText('SERVER');
  await expect(ai.locator('.chip-missing')).toHaveCount(1);
  // Attribution next to market data, with per-pool GeckoTerminal links and no javascript: link.
  await expect(page.locator('.attribution')).toContainText('On-chain data provided by GeckoTerminal · Powered by CoinGecko API');
  await expect(page.locator('.attribution a[href="https://www.coingecko.com/en/api"]').first()).toBeVisible();
  await expect(page.locator(`.attribution a[href="https://www.geckoterminal.com/solana/pools/${w.pool}"]`)).toHaveCount(1);
  await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
  // Evidence chips open the drawer and focus the fact.
  await page.locator('.reason .chip, .sentences .chip').first().click();
  await expect(page.locator('details.drawer')).toHaveAttribute('open', '');
  await expect(page.locator('.fact')).toHaveCount(a.evidence.facts.length);
  await expect(page.locator('.metric').first()).toContainText('usdNotional / pool.reserveUsd');
  await expect(page.locator('.fact').filter({ hasText: 'mint.freezeAuthority' })).toContainText('none (null)');
  await expect(page.locator('.fact').filter({ hasText: 'mint.supplyRaw' })).toContainText('312345678');
  // Never a "safe token" badge.
  await expect(page.getByText(/safe token/i)).toHaveCount(0);

  // Independent in-browser verification (Chromium WebCrypto Ed25519).
  await page.getByRole('button', { name: 'Verify receipt' }).click();
  const report = page.locator('.report');
  await expect(report.locator('.report-verdict')).toContainText('PROCEED');
  await expect(report.locator('.check-FAIL')).toHaveCount(0);
  await expect(report.locator('.check').filter({ hasText: 'Ed25519 signature over JCS payload' })).toContainText('PASS');
  await page.screenshot({ path: `${SHOTS}judge-allow-1280.png`, fullPage: true });
  expect(problems).toEqual([]);
});

test('REVIEW and BLOCK render reason text, not colour alone; verification refuses NOT_ALLOW', async ({ page }) => {
  const review = await makeAssessment(w, { decision: 'REVIEW' });
  const block = await makeAssessment(w, { decision: 'BLOCK' });
  let next = review;
  await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: next } }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(next.receipt, Date.now()) }),
  });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('.decision-word')).toHaveText('REVIEW');
  await expect(page.locator('.decision-text')).toContainText('Not approved');
  await expect(page.locator('.reason').first()).toContainText('PRICE_STALE');
  await expect(page.locator('.reason').first()).toContainText('The cross-check price observation is older than 300 s.');
  await expect(page.getByText('7 / 8 required evidence fields valid')).toBeVisible();
  await page.getByRole('button', { name: 'Verify receipt' }).click();
  await expect(page.locator('.report-verdict')).toContainText('REFUSE');
  await expect(page.locator('.refusals')).toContainText('NOT_ALLOW');
  await page.screenshot({ path: `${SHOTS}judge-review-1280.png`, fullPage: true });

  next = block;
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('.decision-word')).toHaveText('BLOCK');
  await expect(page.locator('.reason.sev-BLOCK')).toHaveCount(2);
  await expect(page.getByText('Pool reserve 1200.5 USD is below the policy minimum 50000 USD.')).toBeVisible();
  await expect(page.locator('.metric-VIOLATION')).toContainText('violates when value > 0.005');
  await page.screenshot({ path: `${SHOTS}judge-block-1280.png`, fullPage: true });
});

test('hostile token names and model text render as inert text', async ({ page }) => {
  const problems = await watchPage(page);
  const a = await makeAssessment(w, { decision: 'REVIEW', hostile: true });
  await mockApi(page, w, { 'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a } }) });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('.decision-word')).toHaveText('REVIEW');
  await page.locator('details.drawer > summary').click();
  await expect(page.locator('.fact').filter({ hasText: 'token.name' })).toContainText('<script>window.__pwned=1</script>');
  await expect(page.locator('.sentences')).toContainText(HOSTILE_NAME);
  expect(await page.evaluate('window.__pwned')).toBeUndefined();
  await expect(page.locator('main script, main img, main [onerror]')).toHaveCount(0);
  expect(problems).toEqual([]);
});

test('client-side validation blocks malformed intents before any request', async ({ page }) => {
  const log = await mockApi(page, w);
  await page.goto(server.url);
  await page.getByLabel('USD amount (hypothetical)').fill('1e3');
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('#judge-ue')).toContainText('plain decimal');
  await expect(page.getByLabel('USD amount (hypothetical)')).toHaveAttribute('aria-invalid', 'true');
  await page.getByLabel('USD amount (hypothetical)').fill('0');
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('#judge-ue')).toContainText('greater than zero');
  await page.getByLabel('USD amount (hypothetical)').fill('250');
  await page.getByLabel('Exact mint address').fill('NotAMint0OIl');
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('#judge-me')).toContainText('exact base58 Solana mint');
  expect(log.filter((r) => r.path === '/api/v1/assessments')).toHaveLength(0);
});

test('API errors are shown with their code and a retry that reuses the same requestId', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  let n = 0;
  const log = await mockApi(page, w, {
    'POST /api/v1/assessments': () => (++n === 1
      ? { status: 429, headers: { 'retry-after': '7' }, body: { error: { code: 'RATE_LIMITED', message: 'Too many assessments for this session.', requestId: 'req-err-1', retryable: true } } }
      : { status: 201, body: { assessment: a } }),
  });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('RATE_LIMITED (HTTP 429)');
  await expect(alert).toContainText('Retry after 7 s.');
  await alert.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('.decision-word')).toHaveText('ALLOW');
  const posts = log.filter((r) => r.path === '/api/v1/assessments').map((r) => (r.body as { requestId: string }).requestId);
  expect(posts).toHaveLength(2);
  expect(posts[0]).toBe(posts[1]);
});
