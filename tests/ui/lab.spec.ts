/** Environment: browser (Chromium) + synthetic REPLAY fixtures. Challenge Lab supersede/revoke/refusal flow. */
import { expect, test } from '@playwright/test';
import { makeAssessment, makeWorld, statusFor, watchFor, type World } from './fixtures/factory';
import { SHOTS, mockApi, startStatic, watchPage } from './harness';

let server: Awaited<ReturnType<typeof startStatic>>;
let w: World;
test.beforeAll(async () => {
  server = await startStatic();
  w = await makeWorld();
});
test.afterAll(async () => server.close());

test('REPLAY banner, baseline, injected change, superseded receipt and refusing consumers', async ({ page }) => {
  const problems = await watchPage(page);
  // The shared harness tolerates 'Failed to load resource'; the Lab demo flow must not log even that (release review HOSTED-13).
  const resourceErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') resourceErrors.push(m.text()); });
  const base = await makeAssessment(w, { decision: 'ALLOW', env: 'replay', revision: 1 });
  const after = await makeAssessment(w, { decision: 'BLOCK', env: 'replay', revision: 2 });
  const watch = watchFor(w, base);
  const statuses = new Map([
    [base.receipt.payload.receiptId, statusFor(base.receipt, Date.now(), { state: 'SUPERSEDED', currentRevision: 2, revokedReason: 'LOWER_RESERVE injected' })],
    [after.receipt.payload.receiptId, statusFor(after.receipt, Date.now())],
  ]);
  const log = await mockApi(page, w, {
    'POST /api/v1/replay/watches': () => ({ status: 201, body: { watch, assessment: base } }),
    [`POST /api/v1/replay/watches/${watch.watchId}/inject`]: () => ({ body: { watch: { ...watch, revision: 2 }, assessment: after, previousReceiptStatus: statuses.get(base.receipt.payload.receiptId) } }),
    'GET /api/v1/replay/receipts/*': (_r, path) => {
      const s = statuses.get(path.split('/')[5]!);
      return s ? { body: s } : { status: 404, body: { error: { code: 'NOT_FOUND', message: 'unknown', requestId: 'x', retryable: false } } };
    },
    'GET /api/v1/receipts/*': () => ({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'unknown', requestId: 'x', retryable: false } } }),
    [`DELETE /api/v1/replay/watches/${watch.watchId}`]: () => ({ body: { watch: { ...watch, lifecycle: 'STOPPED' } } }),
  });
  await page.goto(`${server.url}/#/lab`);
  await expect(page.locator('.replay-banner')).toContainText('REPLAY · CONTROLLED TEST');
  await expect(page.locator('#live-badge')).toHaveText('REPLAY');
  await expect(page.locator('html')).toHaveClass(/is-replay/);
  await page.getByRole('button', { name: 'Start controlled replay' }).click();
  await expect(page.locator('.decision-word')).toHaveText('ALLOW');
  await expect(page.locator('.replay-ribbon')).toBeVisible();
  await expect(page.locator('.decision-env')).toHaveText('REPLAY');
  await page.getByRole('button', { name: /Lower reserve/ }).click();
  await expect(page.locator('.transition')).toContainText('SUPERSEDED');
  await expect(page.locator('.inject strong').first()).toHaveText('Lower reserve');
  await expect(page.locator('.transition')).toContainText('LOWER_RESERVE injected');
  await expect(page.locator('.decision-word')).toHaveText('BLOCK');

  const reports = page.locator('.report');
  await expect(reports).toHaveCount(3);
  const old = reports.filter({ hasText: 'Replay consumer — OLD receipt' });
  await expect(old.locator('.report-verdict')).toContainText('REFUSE');
  await expect(old.locator('.refusals')).toContainText('STATUS_NOT_CURRENT');
  await expect(old.locator('.refusals')).toContainText('REVISION_MISMATCH');
  await expect(old.locator('.check').filter({ hasText: 'Ed25519 signature' })).toContainText('PASS');
  const live = reports.filter({ hasText: 'Live consumer — replay receipt' });
  await expect(live.locator('.refusals')).toContainText('NOT_LIVE');
  await expect(live.locator('.report-verdict')).toContainText('REFUSE');
  const fresh = reports.filter({ hasText: 'Replay consumer — NEW receipt' });
  await expect(fresh.locator('.refusals')).toHaveText(/NOT_ALLOW/);
  expect(log.some((r) => r.path === '/replay/.well-known/sentinel-keys.json')).toBe(true);
  expect(log.some((r) => r.path === '/.well-known/sentinel-keys.json')).toBe(true);
  // the live consumer refuses the replay receipt without asking the live status route about it (a guaranteed 404)
  expect(log.some((r) => r.path.startsWith('/api/v1/receipts/'))).toBe(false);
  await expect(live.locator('.check').filter({ hasText: 'Status is CURRENT' })).toContainText('Not requested');
  await page.screenshot({ path: `${SHOTS}lab-1280.png`, fullPage: true });

  await page.getByRole('button', { name: 'End replay' }).click();
  await expect(page.locator('.status-line')).toContainText('Replay ended');
  await expect(page.getByText('Revocation is only as fast as consumers check status', { exact: false })).toBeVisible();
  expect(problems).toEqual([]);
  expect(resourceErrors).toEqual([]);
});
