import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { fileURLToPath } from 'node:url';
import { alias } from '../../vitest.config';
import { outbound } from './test/fake-providers.mjs';

export default defineConfig({
  resolve: { alias },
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
        },
        outboundService: outbound,
      },
    }),
  ],
  test: { name: 'worker', include: ['test/**/*.integration.test.ts'], testTimeout: 30_000 },
});
