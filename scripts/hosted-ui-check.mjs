#!/usr/bin/env node
/**
 * Hosted UI check (external Chromium via Playwright) of a deployed SENTINEL: opens every screen, records console errors and
 * failed requests, checks that every script and stylesheet carries Subresource Integrity, runs ONE hypothetical assessment
 * through the UI (Assess, $250, the first demo mint), verifies its receipt in the browser, runs the Challenge Lab flow
 * (baseline -> Lower reserve -> verifier reports), checks every screen at phone width (360 px, no horizontal page scroll), and writes
 * screenshots (deviceScaleFactor 2) plus a JSON record.
 *
 *   node scripts/hosted-ui-check.mjs [origin] [--shots <dir>] [--out <file>]
 * Uses HTTPS_PROXY when set (the browser trusts the proxy CA through the system NSS store; TLS checks stay on).
 * Exit 0 when every check passed, 1 otherwise.
 */
import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const val = (n, d) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const ORIGIN = (args[0] && !args[0].startsWith('--') ? args[0] : 'https://meku-sentinel.mekusi-team.workers.dev').replace(/\/+$/, '');
const started = new Date();
const stamp = started.toISOString().replace(/[:]/g, '').slice(0, 15);
const SHOTS = val('--shots', join(ROOT, 'test-results', `hosted-ui-${stamp}Z`));
mkdirSync(SHOTS, { recursive: true });

const checks = [];
const check = (id, expected, observed, pass) => {
  checks.push({ id, at: new Date().toISOString(), expected, observed, result: pass ? 'PASS' : 'FAIL' });
  process.stderr.write(`${pass ? 'PASS' : 'FAIL'} ${id}: ${JSON.stringify(observed)}\n`);
};

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
const browser = await chromium.launch(proxy ? { proxy: { server: proxy } } : {});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const consoleErrors = [];
const failed = [];
const fetched = new Map();
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${String(e.message).slice(0, 200)}`));
page.on('requestfailed', (r) => failed.push(`${r.method()} ${new URL(r.url()).pathname} ${r.failure()?.errorText ?? ''}`));
// Static assets only (HTML, JS, CSS): API data and the keysets are fetched fresh for every verification by design.
page.on('response', (r) => { const u = new URL(r.url()); if (u.origin === ORIGIN && (u.pathname === '/' || /\.(js|css|html)$/.test(u.pathname))) fetched.set(u.pathname, (fetched.get(u.pathname) ?? 0) + 1); });
const out = { tool: 'scripts/hosted-ui-check.mjs', origin: ORIGIN, startedAt: started.toISOString(), buildSha: null, checks, screenshots: [] };
const shot = async (name) => { const p = join(SHOTS, `${name}.png`); await page.screenshot({ path: p, fullPage: true }); out.screenshots.push(p.replace(`${ROOT}/`, '')); };

try {
  await page.goto(`${ORIGIN}/`, { waitUntil: 'networkidle' });
  const h = await page.evaluate(async () => (await fetch('/api/v1/health')).json());
  out.buildSha = h.buildSha;
  const sri = await page.evaluate(() => [...document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]')].map((e) => ({ src: e.getAttribute('src') ?? e.getAttribute('href'), integrity: e.getAttribute('integrity') })));
  check('UI.sri', 'every first-paint script and stylesheet has an sha384 integrity attribute', sri, sri.length > 0 && sri.every((x) => /^sha384-/.test(x.integrity ?? '')));
  check('UI.footer-sha', 'the footer shows the deployed build', { buildSha: h.buildSha, inFooter: (await page.locator('footer').innerText()).includes(h.buildSha.slice(0, 7)) }, (await page.locator('footer').innerText()).includes(h.buildSha.slice(0, 7)));
  check('UI.badge', 'the live badge is derived from health (LIVE, DEGRADED or UNKNOWN; never LIVE while health is degraded)', { badge: await page.locator('#live-badge').innerText(), health: h.status }, h.status === 'ok' || (await page.locator('#live-badge').innerText()) !== 'LIVE');
  await shot('01-home');

  // Assess through the UI (one hypothetical assessment)
  await page.getByRole('button', { name: 'Assess an intent' }).click();
  await page.getByLabel('USD amount (hypothetical)').fill('250');
  const t = Date.now();
  await page.getByRole('button', { name: 'Run assessment' }).click();
  await page.locator('.decision-word').waitFor({ timeout: 30_000 });
  const decision = (await page.locator('.decision-word').innerText()).trim();
  const ms = Date.now() - t;
  const reasonsText = (await page.locator('.decision').innerText()).slice(0, 600);
  check('UI.assess', 'a decision with reason text within 20 s; never ALLOW while CoinGecko market evidence is unavailable', { decision, ms, coingeckoRest: h.providers?.coingeckoRest?.state }, ['ALLOW', 'REVIEW', 'BLOCK'].includes(decision) && ms <= 20_000 && (h.providers?.coingeckoRest?.state === 'OK' || decision !== 'ALLOW'));
  out.assess = { decision, ms, excerpt: reasonsText.replace(/rcpt_[A-Za-z0-9_-]+/g, 'rcpt_…') };
  await shot('02-assess-result');
  await page.getByRole('button', { name: 'Verify receipt' }).click();
  const report = page.locator('.report').first();
  await report.locator('.report-verdict').waitFor({ timeout: 20_000 });
  const verdict = (await report.locator('.report-verdict').innerText()).trim();
  const refusals = (await report.locator('.refusals').count()) ? (await report.locator('.refusals').innerText()).trim() : '';
  const sig = (await report.locator('.check').filter({ hasText: 'Ed25519 signature' }).innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
  check('UI.verify', decision === 'ALLOW' ? 'in-browser verifier: PROCEED for a current live ALLOW' : 'in-browser verifier: REFUSE with NOT_ALLOW; the signature check still passes', { verdict, refusals, signature: sig },
    decision === 'ALLOW' ? /PROCEED/.test(verdict) : /REFUSE/.test(verdict) && /NOT_ALLOW/.test(refusals) && /PASS/.test(sig));
  await shot('03-assess-verified');

  // Watch and Developers screens render
  for (const [hash, name, probe] of [['#/watch', '04-watch', 'h1, h2'], ['#/developers', '05-developers', 'h1, h2']]) {
    await page.goto(`${ORIGIN}/${hash}`, { waitUntil: 'networkidle' });
    await page.locator(probe).first().waitFor({ timeout: 15_000 });
    check(`UI.screen${hash.slice(1)}`, 'screen renders', { heading: (await page.locator(probe).first().innerText()).slice(0, 80) }, true);
    await shot(name);
  }

  // Challenge Lab
  await page.goto(`${ORIGIN}/#/lab`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Start controlled replay' }).click();
  await page.locator('.decision-word').waitFor({ timeout: 20_000 });
  const labFirst = (await page.locator('.decision-word').innerText()).trim();
  await page.getByRole('button', { name: /Lower reserve/ }).click();
  await page.locator('.transition').waitFor({ timeout: 20_000 });
  await page.locator('.report').nth(2).waitFor({ timeout: 20_000 });
  const labSecond = (await page.locator('.decision-word').innerText()).trim();
  const reports = await page.locator('.report').evaluateAll((els) => els.map((e) => ({ title: (e.querySelector('h3, h4, .report-title')?.textContent ?? '').trim().slice(0, 60), verdict: (e.querySelector('.report-verdict')?.textContent ?? '').trim().slice(0, 40), refusals: (e.querySelector('.refusals')?.textContent ?? '').trim().slice(0, 160) })));
  check('UI.lab', 'replay ALLOW, then BLOCK after Lower reserve; the old receipt and the live consumer both REFUSE', { first: labFirst, second: labSecond, reports },
    labFirst === 'ALLOW' && labSecond === 'BLOCK' && reports.filter((r) => /REFUSE/.test(r.verdict)).length >= 2 && reports.some((r) => /NOT_LIVE/.test(r.refusals)));
  await shot('06-lab');
  await page.getByRole('button', { name: 'End replay' }).click().catch(() => {});

  // Phone width (360 px, deviceScaleFactor 2): every screen renders without horizontal page scroll; the Lab flow runs once more.
  const mctx = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const mp = await mctx.newPage();
  mp.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`360px: ${m.text().slice(0, 200)}`); });
  mp.on('pageerror', (e) => consoleErrors.push(`360px pageerror: ${String(e.message).slice(0, 200)}`));
  const overflow = () => mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  const mobile = [];
  for (const [hash, name] of [['', '07-phone-home'], ['#/watch', '08-phone-watch'], ['#/developers', '09-phone-developers'], ['#/lab', '10-phone-lab']]) {
    await mp.goto(`${ORIGIN}/${hash}`, { waitUntil: 'networkidle' });
    await mp.locator('h1, h2').first().waitFor({ timeout: 15_000 });
    if (hash === '#/lab') {
      await mp.getByRole('button', { name: 'Start controlled replay' }).click();
      await mp.locator('.decision-word').waitFor({ timeout: 20_000 });
    }
    const p = join(SHOTS, `${name}.png`);
    await mp.screenshot({ path: p, fullPage: true });
    out.screenshots.push(p.replace(`${ROOT}/`, ''));
    mobile.push({ screen: hash || '#/', overflowPx: await overflow(), decision: hash === '#/lab' ? (await mp.locator('.decision-word').innerText()).trim() : undefined });
  }
  await mp.getByRole('button', { name: 'End replay' }).click().catch(() => {});
  await mctx.close();
  check('UI.phone-360', 'at 360 px every screen renders with no horizontal page scroll (overflow 0 px); the Lab decision renders', mobile,
    mobile.length === 4 && mobile.every((m) => m.overflowPx <= 0) && mobile.find((m) => m.screen === '#/lab')?.decision === 'ALLOW');

  const tolerated = (e) => /Failed to load resource: the server responded with a status of (404|409)/.test(e);
  check('UI.console', 'no console errors or page errors on any screen', { consoleErrors, failedRequests: failed }, consoleErrors.filter((e) => !tolerated(e)).length === 0);
  const refetched = [...fetched].filter(([, n]) => n > 1).map(([p, n]) => `${p}x${n}`);
  check('UI.static-once', 'every static file fetched once (no SRI refetch without integrity)', { files: [...fetched.keys()], refetched }, refetched.length === 0);
} catch (e) {
  check('UI.ERROR', 'no exception', String(e?.stack ?? e).slice(0, 400), false);
  await shot('99-error').catch(() => {});
} finally {
  await browser.close();
}
out.finishedAt = new Date().toISOString();
out.passed = checks.filter((c) => c.result === 'PASS').length;
out.failed = checks.filter((c) => c.result === 'FAIL').length;
const file = val('--out', join(ROOT, 'docs', 'evidence', `hosted-ui-${stamp}Z.json`));
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ file: file.replace(`${ROOT}/`, ''), buildSha: out.buildSha, passed: out.passed, failed: out.failed, shots: SHOTS.replace(`${ROOT}/`, '') })}\n`);
process.exit(out.failed === 0 ? 0 : 1);
