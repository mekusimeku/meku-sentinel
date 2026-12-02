/**
 * Browser tests for the web UI (environment: browser + fixtures). Chromium loads the built
 * apps/web/dist from a local static server; every /api/**, keyset and status request is answered
 * by page.route() with SYNTHETIC fixtures (tests/ui/fixtures). No network, no real provider data.
 * Run: node apps/web/build.mjs && npx playwright test --config tests/ui/playwright.config.ts
 */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  outputDir: '../../test-results/ui/artifacts',
  fullyParallel: true,
  workers: 4,
  timeout: 30_000,
  expect: { timeout: 8_000 },
  reporter: [['list']],
  use: { browserName: 'chromium', viewport: { width: 1280, height: 900 }, trace: 'off', screenshot: 'off' },
});
