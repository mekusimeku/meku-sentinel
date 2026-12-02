/** Environment: browser (Chromium) + synthetic fixtures. Autonomous watch screen and SSE timeline. */
import { expect, test } from '@playwright/test';
import { event, makeAssessment, makeWorld, sse, statusFor, watchFor, type World } from './fixtures/factory';
import { SESSION_TOKEN, SHOTS, mockApi, startStatic, watchPage } from './harness';

let server: Awaited<ReturnType<typeof startStatic>>;
let w: World;
test.beforeAll(async () => {
  server = await startStatic();
  w = await makeWorld();
});
test.afterAll(async () => server.close());

test('streams events with fetch(), resumes with Last-Event-ID, distinguishes NO_CHANGE from no data, and stops with confirmation', async ({ page }) => {
  const problems = await watchPage(page);
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  let watch = watchFor(w, a);
  const id = watch.watchId;
  const initial = [event(w, id, 1, 'WATCH_STARTED'), event(w, id, 2, 'ASSESSMENT_ISSUED', { decision: 'ALLOW' })];
  const sseHeaders: Array<Record<string, string>> = [];
  let stops = 0;
  const log = await mockApi(page, w, {
    [`GET /api/v1/watches/${id}`]: () => ({ body: { watch, currentReceipt: watch.lifecycle === 'ACTIVE' ? a.receipt : null, events: initial } }),
    [`GET /api/v1/watches/${id}/events`]: async (req) => {
      const h = await req.allHeaders();
      sseHeaders.push(h);
      const t = { 'content-type': 'text/event-stream' };
      if (sseHeaders.length === 1) return { headers: t, text: sse([event(w, id, 3, 'RECHECK_TRIGGERED', { trigger: 'timer' }), event(w, id, 4, 'NO_CHANGE', { decision: 'ALLOW' })]) };
      if (sseHeaders.length === 2) return { headers: t, text: sse([event(w, id, 4, 'NO_CHANGE', { decision: 'ALLOW' }), event(w, id, 5, 'STREAM_UPDATE', { source: 'CG_WS' }), event(w, id, 6, 'not json' as never)], 'id: 99\nevent: NO_CHANGE\ndata: {broken\n\n') };
      return { status: 503, headers: { 'retry-after': '30' }, body: { error: { code: 'PROVIDER_UNAVAILABLE', message: 'later', requestId: 'x', retryable: true } } };
    },
    [`DELETE /api/v1/watches/${id}`]: () => {
      stops++;
      watch = { ...watch, lifecycle: 'STOPPED', currentReceiptId: null, currentDecision: null };
      return { body: { watch } };
    },
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now(), stops ? { state: 'REVOKED', revokedReason: 'WATCH_STOPPED' } : {}) }),
  });
  await page.goto(`${server.url}/#/watch/${id}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Autonomous watch');
  await expect(page.locator('.kv-grid')).toContainText('ACTIVE');
  await expect(page.locator('.kv-grid')).toContainText('CONNECTED');
  await expect(page.locator('.consumer')).toContainText('CURRENT');
  // Streamed events appear; NO_CHANGE is spelled out as a completed recheck.
  await expect(page.locator('.event')).toHaveCount(5);
  await expect(page.locator('.ev-NO_CHANGE')).toContainText('Recheck complete — no change');
  await expect(page.locator('.ev-STREAM_UPDATE')).toHaveCount(1);
  await expect(page.locator('.conn')).toContainText(/Last event .* ago/);
  // fetch() carried the bearer token and resumed after the server closed the stream.
  expect(sseHeaders[0]!.authorization).toBe(`Bearer ${SESSION_TOKEN}`);
  expect(sseHeaders[0]!['last-event-id']).toBe('2');
  expect(sseHeaders[1]!['last-event-id']).toBe('4');
  expect(sseHeaders[0]!.accept).toBe('text/event-stream');
  await expect(page.locator('.conn')).toContainText(/reconnecting in/);
  await page.screenshot({ path: `${SHOTS}watch-1280.png`, fullPage: true });

  // Stop needs an explicit confirmation, then the receipt is reported revoked.
  await page.getByRole('button', { name: 'Stop watch' }).click();
  expect(stops).toBe(0);
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Stop watch' }).click();
  await page.getByRole('button', { name: 'Confirm: stop and revoke' }).click();
  await expect(page.locator('.kv-grid')).toContainText('STOPPED');
  // A stopped watch never keeps presenting a decision as current.
  await expect(page.locator('.kv-row').filter({ hasText: 'Current decision' })).toContainText('none current (STOPPED)');
  expect(stops).toBe(1);
  expect(log.filter((r) => r.method === 'DELETE')).toHaveLength(1);
  expect(problems).toEqual([]);
});

test('a watch started from a judge result navigates to its live screen; a foreign watch is not shown', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'REVIEW' });
  const watch = watchFor(w, a, { lastEventSeq: 0 });
  const log = await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a } }),
    'POST /api/v1/watches': () => ({ status: 201, body: { watch, assessment: a } }),
    [`GET /api/v1/watches/${watch.watchId}`]: () => ({ body: { watch, currentReceipt: a.receipt, events: [] } }),
    [`GET /api/v1/watches/${watch.watchId}/events`]: () => ({ headers: { 'content-type': 'text/event-stream' }, text: ': keepalive\n\n', delayMs: 200 }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
    'GET /api/v1/watches/wch_someone_elses_watch': () => ({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'not found', requestId: 'x', retryable: false } } }),
  });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await page.getByLabel('Watch duration').selectOption('300');
  await page.getByRole('button', { name: 'Watch this intent' }).click();
  await expect(page).toHaveURL(new RegExp(`#/watch/${watch.watchId}$`));
  const post = log.find((r) => r.method === 'POST' && r.path === '/api/v1/watches')!;
  expect((post.body as { durationSec: number }).durationSec).toBe(300);
  expect((post.body as { intent: { usdNotional: string } }).intent.usdNotional).toBe('250');
  await expect(page.locator('.event').first()).toContainText('No events yet');
  await expect(page.locator('.latest, .block').filter({ hasText: 'Assessment that opened this watch' })).toHaveCount(1);
  await page.goto(`${server.url}/#/watch/wch_someone_elses_watch`);
  await expect(page.getByText('Watch unavailable')).toBeVisible();
});

test('the watch start form posts the chosen duration', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  const watch = watchFor(w, a);
  const log = await mockApi(page, w, {
    'POST /api/v1/watches': () => ({ status: 201, body: { watch, assessment: a } }),
    [`GET /api/v1/watches/${watch.watchId}`]: () => ({ body: { watch, currentReceipt: a.receipt, events: [] } }),
    [`GET /api/v1/watches/${watch.watchId}/events`]: () => ({ status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'x', requestId: 'x', retryable: false } } }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
  });
  await page.goto(`${server.url}/#/watch`);
  await page.getByLabel('Watch duration').selectOption('3600');
  await page.getByRole('button', { name: 'Start watch' }).click();
  await expect(page).toHaveURL(new RegExp(`#/watch/${watch.watchId}$`));
  expect((log.find((r) => r.path === '/api/v1/watches')!.body as { durationSec: number }).durationSec).toBe(3600);
  await expect(page.locator('.conn')).toContainText('closed — server refused the stream (HTTP 401)');
});

test('a reset event re-fetches the watch and resumes from the new head sequence', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  let watch = watchFor(w, a, { lastEventSeq: 3 });
  const id = watch.watchId;
  const opens: Array<string | undefined> = [];
  let gets = 0;
  await mockApi(page, w, {
    [`GET /api/v1/watches/${id}`]: () => {
      gets++;
      if (gets > 1) watch = { ...watch, lastEventSeq: 40 };
      return { body: { watch, currentReceipt: a.receipt, events: gets > 1 ? [event(w, id, 40, 'NO_CHANGE', { decision: 'ALLOW' })] : [event(w, id, 3, 'WATCH_STARTED')] } };
    },
    [`GET /api/v1/watches/${id}/events`]: async (req) => {
      opens.push((await req.allHeaders())['last-event-id']);
      return opens.length === 1 ? { headers: { 'content-type': 'text/event-stream' }, text: 'event: reset\n\n' } : { status: 404, body: { error: { code: 'NOT_FOUND', message: 'x', requestId: 'x', retryable: false } } };
    },
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
  });
  await page.goto(`${server.url}/#/watch/${id}`);
  await expect(page.locator('.ev-NO_CHANGE')).toHaveCount(1);
  await expect(page.locator('.ev-WATCH_STARTED')).toHaveCount(0);
  await expect.poll(() => opens.length).toBe(2);
  expect(opens).toEqual(['3', '40']);
});

test('the watch grid stops presenting ALLOW once its receipt has expired by server time (P4)', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW', issuedAt: Date.now() - 600_000 });
  const watch = watchFor(w, a); // currentReceiptExpiresAt = the expired receipt's expiresAt
  await mockApi(page, w, {
    [`GET /api/v1/watches/${watch.watchId}`]: () => ({ body: { watch, currentReceipt: a.receipt, events: [] } }),
    [`GET /api/v1/watches/${watch.watchId}/events`]: () => ({ headers: { 'content-type': 'text/event-stream' }, text: ': keepalive\n\n', delayMs: 200 }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now(), { state: 'EXPIRED' }) }),
  });
  await page.goto(`${server.url}/#/watch/${watch.watchId}`);
  const row = page.locator('.kv-row').filter({ hasText: 'Current decision' });
  await expect(row).toContainText('none current (receipt expired)');
  await expect(row.locator('.dec')).toHaveCount(0);
  await expect(page.locator('.consumer')).toContainText('receipt EXPIRED — no longer applies');
});

test('starting a watch is refused when the server answers for another intent', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  const other = await makeAssessment(w, { decision: 'ALLOW', mint: w.mints[1] });
  await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a } }),
    'POST /api/v1/watches': () => ({ status: 201, body: { watch: watchFor(w, other), assessment: other } }),
  });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('.decision-word')).toHaveText('ALLOW');
  await page.getByRole('button', { name: 'Watch this intent' }).click();
  await expect(page.locator('.watch-action [role="alert"]')).toContainText('INTENT_MISMATCH');
  await expect(page).not.toHaveURL(/#\/watch\//);
});

test('the watch consumer verifies against the intent this tab submitted, also after a reload; a foreign watch refuses', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  const watch = watchFor(w, a);
  let served = watch;
  await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: a } }),
    'POST /api/v1/watches': () => ({ status: 201, body: { watch, assessment: a } }),
    [`GET /api/v1/watches/${watch.watchId}`]: () => ({ body: { watch: served, currentReceipt: a.receipt, events: [] } }),
    [`GET /api/v1/watches/${watch.watchId}/events`]: () => ({ headers: { 'content-type': 'text/event-stream' }, text: ': keepalive\n\n', delayMs: 200 }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
  });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await page.getByRole('button', { name: 'Watch this intent' }).click();
  await expect(page).toHaveURL(new RegExp(`#/watch/${watch.watchId}$`));
  await page.reload();
  await page.getByRole('button', { name: 'Verify signature + status' }).click();
  const report = page.locator('.consumer .report');
  await expect(report.locator('.report-verdict')).toContainText('PROCEED');
  await expect(report.locator('.check').filter({ hasText: 'Intent hash matches the action' })).toContainText('PASS');

  // The server later claims the watch is for another mint: the page refuses to show it.
  served = { ...watch, intent: { ...watch.intent, mint: w.mints[1]! } };
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('INTENT_MISMATCH');

  // A watch this tab never started has no submitted intent: the consumer refuses.
  served = watch;
  await page.evaluate('sessionStorage.removeItem("sentinel.watchIntents.v1")');
  await page.reload();
  await expect(page.locator('.consumer')).toContainText('Not started from this tab');
  await page.getByRole('button', { name: 'Verify signature + status' }).click();
  await expect(report.locator('.refusals')).toContainText('INTENT_MISMATCH');
  await expect(report.locator('.report-verdict')).toContainText('REFUSE');
});

test('a reset never reconnects with the stale id, and a refused stream is not restarted by a later reload (P7)', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  let watch = watchFor(w, a, { lastEventSeq: 3 });
  const id = watch.watchId;
  const opens: Array<string | undefined> = [];
  let gets = 0;
  await mockApi(page, w, {
    [`GET /api/v1/watches/${id}`]: () => {
      gets++;
      if (gets > 1) watch = { ...watch, lastEventSeq: 40 };
      // The re-fetch after the reset is slow: longer than the 1 s reconnect delay.
      return { body: { watch, currentReceipt: a.receipt, events: gets > 1 ? [event(w, id, 40, 'NO_CHANGE', { decision: 'ALLOW' })] : [event(w, id, 3, 'WATCH_STARTED')] }, delayMs: gets === 2 ? 2500 : 0 };
    },
    [`GET /api/v1/watches/${id}/events`]: async (req) => {
      opens.push((await req.allHeaders())['last-event-id']);
      return opens.length === 1 ? { headers: { 'content-type': 'text/event-stream' }, text: 'event: reset\n\n' } : { status: 404, body: { error: { code: 'NOT_FOUND', message: 'x', requestId: 'x', retryable: false } } };
    },
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
    // The stop is acknowledged, but the next GET still reports ACTIVE (eventual consistency): the reload must not reopen a refused stream.
    [`DELETE /api/v1/watches/${id}`]: () => ({ body: { watch: { ...watch, lifecycle: 'STOPPED' } } }),
  });
  await page.goto(`${server.url}/#/watch/${id}`);
  await expect(page.locator('.ev-NO_CHANGE')).toHaveCount(1);
  await expect.poll(() => opens.length, { timeout: 10_000 }).toBe(2);
  await expect(page.locator('.conn')).toContainText('server refused the stream (HTTP 404)');
  expect(opens).toEqual(['3', '40']);
  expect(gets).toBe(2);
  await page.getByRole('button', { name: 'Stop watch' }).click();
  await page.getByRole('button', { name: 'Confirm: stop and revoke' }).click();
  await expect.poll(() => gets).toBe(3);
  await page.waitForTimeout(1500);
  expect(opens).toEqual(['3', '40']);
});

test('no event stream is opened (or kept) past the logical expiry of the watch', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'ALLOW' });
  const watch = watchFor(w, a, { expiresAt: new Date(Date.now() - 5_000).toISOString() }); // server still says ACTIVE
  let opens = 0;
  await mockApi(page, w, {
    [`GET /api/v1/watches/${watch.watchId}`]: () => ({ body: { watch, currentReceipt: a.receipt, events: [] } }),
    [`GET /api/v1/watches/${watch.watchId}/events`]: () => (opens++, { headers: { 'content-type': 'text/event-stream' }, text: ': keepalive\n\n' }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(a.receipt, Date.now()) }),
  });
  await page.goto(`${server.url}/#/watch/${watch.watchId}`);
  await expect(page.locator('.kv-row').filter({ hasText: 'Watch ends' })).toContainText('ended (logical expiry)');
  await expect(page.locator('.conn')).toContainText('closed — the watch reached its logical expiry');
  await page.waitForTimeout(1500);
  expect(opens).toBe(0);
});
