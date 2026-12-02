/**
 * Environment: browser (Chromium) + synthetic fixtures. Regression tests for the independent
 * review probes: the page binds results to the intent it submitted and to the screen's environment
 * (P2, P8), headlines the signed decision (P1), retires expired decisions (P4), degrades a single
 * malformed fact (P5), labels evidence honestly (P6), binds links to their purpose, and refuses to
 * run lazy code that fails Subresource Integrity (every file: tests/ui/sri.spec.ts).
 */
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { makeAssessment, makeWorld, statusFor, watchFor, type World } from './fixtures/factory';
import { DIST, SHOTS, mockApi, startStatic, watchPage } from './harness';

let server: Awaited<ReturnType<typeof startStatic>>;
let w: World;
test.beforeAll(async () => {
  server = await startStatic();
  w = await makeWorld();
});
test.afterAll(async () => server.close());

test('a receipt for another mint than the one submitted is refused, never PROCEED (P2)', async ({ page }) => {
  const problems = await watchPage(page);
  const other = await makeAssessment(w, { decision: 'ALLOW', mint: w.mints[1] }); // self-consistent, but for mints[1]
  const log = await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: other } }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(other.receipt, Date.now()) }),
  });
  await page.goto(server.url);
  await expect(page.locator('.mint-option input').first()).toBeChecked();
  await page.getByRole('button', { name: 'Run assessment' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('INVALID_RESPONSE');
  await expect(alert).toContainText('INTENT_MISMATCH');
  await expect(page.locator('.decision-word')).toHaveCount(0);
  await expect(page.getByText(/PROCEED/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Verify receipt' })).toHaveCount(0);
  expect((log.find((r) => r.path === '/api/v1/assessments')!.body as { mint: string }).mint).toBe(w.mints[0]);
  expect(problems).toEqual([]);
});

test('the live Judge screen refuses a replay assessment instead of verifying it with a replay consumer (P8)', async ({ page }) => {
  const replay = await makeAssessment(w, { decision: 'ALLOW', env: 'replay' });
  await mockApi(page, w, { 'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: replay } }) });
  await page.goto(server.url);
  await expect(page.locator('#live-badge')).toHaveText('LIVE');
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.getByRole('alert')).toContainText('ENVIRONMENT_MISMATCH');
  await expect(page.locator('.decision-word, .report')).toHaveCount(0);
});

test('an unsigned decision that disagrees with the signed receipt is an error, not a headline (P1)', async ({ page }) => {
  const review = await makeAssessment(w, { decision: 'REVIEW' });
  await mockApi(page, w, { 'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: { ...review, decision: 'ALLOW', reasons: [] } } }) });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.getByRole('alert')).toContainText('DECISION_MISMATCH');
  await expect(page.getByRole('alert')).toContainText('signed receipt says REVIEW');
  await expect(page.locator('.decision-word')).toHaveCount(0);
  await expect(page.getByText('Every required check passed under this policy.')).toHaveCount(0);
});

test('an ALLOW whose receipt already expired is shown as EXPIRED, not as a current ALLOW (P4)', async ({ page }) => {
  const old = await makeAssessment(w, { decision: 'ALLOW', issuedAt: Date.now() - 600_000 });
  await mockApi(page, w, {
    'POST /api/v1/assessments': () => ({ status: 200, headers: { 'idempotent-replay': 'true' }, body: { assessment: old } }),
    'GET /api/v1/receipts/*': () => ({ body: statusFor(old.receipt, Date.now(), { state: 'EXPIRED' }) }),
  });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  const card = page.locator('section.decision');
  await expect(card).toHaveClass(/is-void/);
  await expect(card.locator('.decision-void')).toHaveText('EXPIRED');
  await expect(card.locator('.decision-text')).toHaveText('EXPIRED — by server time this decision no longer applies. Re-assess.');
  await expect(card).not.toContainText('Every required check passed');
  await expect(card.locator('.decision-word')).toHaveCSS('text-decoration-line', 'line-through');
  await expect(page.locator('.status-line [role="status"]')).toContainText('is EXPIRED by server time and no longer applies');
  await expect(card.locator('.expiry')).toContainText('EXPIRED');
  await card.getByRole('button', { name: 'Verify receipt' }).click();
  await expect(page.locator('.refusals')).toContainText('EXPIRED');
  await card.screenshot({ path: `${SHOTS}judge-expired-1280.png` });
});

test('one malformed fact degrades to one inert row; labels and links stay honest (P5, P6, links)', async ({ page }) => {
  const problems = await watchPage(page);
  const a = await makeAssessment(w, { decision: 'REVIEW' });
  const facts = a.evidence.facts.map((f) => {
    if (f.id === 'f_cg_name') return { ...f, value: { type: 'extensions', value: 'oops' } };
    if (f.id === 'f_cg_reserve') return { ...f, provenanceUrl: 'https://github.com/attacker/x' };
    if (f.id === 'f_cg_price2') return { ...f, provenanceUrl: `https://www.geckoterminal.com/solana/pools/${w.pool}` }; // URL of another pool
    if (f.id === 'f_rpc_program') return { ...f, provenanceUrl: `https://www.geckoterminal.com/solana/pools/${w.pool}` }; // chain fact claiming a market page
    return f;
  });
  await mockApi(page, w, { 'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: { ...a, evidence: { ...a.evidence, facts } } } }) });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('.decision-word')).toHaveText('REVIEW');
  await expect(page.locator('.decision-env')).toHaveText('LIVE EVIDENCE');
  await page.locator('details.drawer > summary').click();
  await expect(page.locator('.fact')).toHaveCount(facts.length);
  await expect(page.locator('.fact').filter({ hasText: 'token.name' })).toContainText('unrenderable value (malformed extensions)');
  await expect(page.locator('a[href^="https://github.com"]')).toHaveCount(0);
  await expect(page.locator('.fact').filter({ hasText: 'pool.reserveUsd' })).toContainText('link withheld');
  await expect(page.locator('.fact').filter({ hasText: 'mint.program' }).locator('a')).toHaveCount(0);
  // Pool list: only links whose URL is that very pool's GeckoTerminal page.
  const poolLinks = page.locator('.pool-links a');
  await expect(poolLinks).toHaveCount(1);
  await expect(poolLinks).toHaveAttribute('href', `https://www.geckoterminal.com/solana/pools/${w.pool}`);
  await expect(poolLinks).toContainText(`Pool ${w.pool.slice(0, 4)}…${w.pool.slice(-4)} on GeckoTerminal`);
  // Server attribution links are labelled by their validated host; the javascript: one is withheld.
  await expect(page.locator('.attribution a', { hasText: 'CoinGecko' }).first()).toBeVisible();
  await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
  expect(problems).toEqual([]);
});

test('"LIVE EVIDENCE" appears only when at least one live fact is valid (P6)', async ({ page }) => {
  const a = await makeAssessment(w, { decision: 'REVIEW' });
  const facts = a.evidence.facts.map((f) => (f.source === 'DERIVED' ? f : { ...f, status: 'MISSING' as const, value: null }));
  await mockApi(page, w, { 'POST /api/v1/assessments': () => ({ status: 201, body: { assessment: { ...a, providerCalls: [], evidence: { ...a.evidence, facts } } } }) });
  await page.goto(server.url);
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await expect(page.locator('.decision-word')).toHaveText('REVIEW');
  await expect(page.locator('.decision-env')).toHaveText('LIVE · NO VALID EVIDENCE');
});

test('the Lab holds injected receipts to the pinned baseline intent', async ({ page }) => {
  const base = await makeAssessment(w, { decision: 'ALLOW', env: 'replay', revision: 1 });
  const foreign = await makeAssessment(w, { decision: 'BLOCK', env: 'replay', revision: 2, mint: w.mints[1] });
  const watch = watchFor(w, base);
  await mockApi(page, w, {
    'POST /api/v1/replay/watches': () => ({ status: 201, body: { watch, assessment: base } }),
    [`POST /api/v1/replay/watches/${watch.watchId}/inject`]: () => ({ body: { watch: { ...watch, revision: 2 }, assessment: foreign, previousReceiptStatus: null } }),
  });
  await page.goto(`${server.url}/#/lab`);
  await page.getByRole('button', { name: 'Start controlled replay' }).click();
  await expect(page.locator('.decision-word')).toHaveText('ALLOW');
  await page.getByRole('button', { name: /Lower reserve/ }).click();
  await expect(page.getByRole('alert')).toContainText('INTENT_MISMATCH');
  await expect(page.locator('.decision-word')).toHaveText('ALLOW'); // the baseline stays; BLOCK for another mint is not shown
  await expect(page.locator('.report')).toHaveCount(0);
});

test('lazy screens refuse to run when a file fails Subresource Integrity', async ({ page }) => {
  // Every JS file, initial and lazy, is tampered in turn in tests/ui/sri.spec.ts; this keeps the original Lab case.
  const manifest = JSON.parse(readFileSync(`${DIST}web-manifest.json`, 'utf8')) as { lazy: Record<string, string[]> };
  const labJs = manifest.lazy.lab!.filter((f) => f.endsWith('.js')).at(-1)!;
  const tampered = await startStatic((file, body) => (file === labJs ? Buffer.concat([Buffer.from('globalThis.__tampered = 1;\n'), body]) : body));
  try {
    await mockApi(page, w);
    await page.goto(`${tampered.url}/#/lab`);
    // Explicit page states only (no sleeps), with a generous bound for a loaded machine.
    await expect(page.locator('#main h1')).toHaveText('Screen unavailable', { timeout: 20_000 });
    await expect(page.getByRole('alert')).toContainText('LOAD_FAILED');
    expect(tampered.requests.get(labJs)).toBe(1);
    expect(await page.evaluate('globalThis.__tampered')).toBeUndefined();
    await expect(page.getByRole('button', { name: 'Start controlled replay' })).toHaveCount(0);
    // The untampered screens still work from the same page.
    await page.goto(`${tampered.url}/#/developers`);
    await expect(page.locator('#main h1')).toHaveText('Wire SENTINEL into an agent.', { timeout: 20_000 });
    expect(await page.evaluate('globalThis.__tampered')).toBeUndefined();
  } finally {
    await tampered.close();
  }
});
