import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { fileURLToPath } from 'node:url';
import { alias } from '../../vitest.config.ts';
import { outbound as fakeProviders } from './test/fake-providers.mjs';
import { handleReport, REPORT_HOST } from './test/matrix/report-sink.ts';

/**
 * Project `matrix-worker`: the verification-matrix families that need the real Worker + SentinelCore Durable Object
 * (watch_race, authorization, budget). Same wrangler config and SYNTHETIC fake providers as the `worker` project; the
 * outbound handler additionally accepts per-family reports (test/matrix/report-sink.ts) because workerd cannot write
 * to the host filesystem. These suites never switch the fake-provider scenario (faults are injected per case inside the
 * Durable Object), so they cannot disturb, or be disturbed by, other suites that share the fake.
 */
export default defineConfig({
  resolve: { alias: Object.entries(alias).map(([find, replacement]) => ({ find, replacement })) },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: fileURLToPath(new URL('./wrangler.jsonc', import.meta.url)) },
      miniflare: {
        bindings: {
          SENTINEL_LIVE_ENABLED: 'true',
          COINGECKO_API_KEY: 'test-key-not-real-0000',
          SENTINEL_ADMIN_TOKEN: 'test-admin-token-not-real-000000',
          BUILD_SHA: 'abc1234',
          COINGECKO_WS_URL: 'https://stream.coingecko.com/v1',
          // Miniflare's outbound cannot serve WebSocket upgrades: the stream stays off by default and the ws_* cases swap in
          // an in-memory socket on the one Durable Object instance they use (see test/matrix/support.ts).
          COINGECKO_WS_ENABLED: 'false',
        },
        outboundService: async (req: Request) => (new URL(req.url).hostname === REPORT_HOST ? handleReport(req) : fakeProviders(req)),
      },
    }),
  ],
  test: {
    name: 'matrix-worker', include: ['test/matrix/**/*.matrix.test.ts'], testTimeout: 90_000, hookTimeout: 60_000,
    // Same run stamp as the root config (reused when the root already stamped this invocation); see tests/matrix/run-stamp.ts.
    globalSetup: [fileURLToPath(new URL('../../tests/matrix/global-setup.ts', import.meta.url))],
  },
});
