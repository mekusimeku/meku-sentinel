import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { fileURLToPath } from 'node:url';
import { alias } from '../../vitest.config.ts';
import { existsSync } from 'node:fs';
import { outbound } from './test/fake-providers.mjs';

// Vertical-slice fallbacks (same rule as scripts/build.mjs): only when the agent / MCP lanes are not merged yet.
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const sliceAlias: Array<{ find: string | RegExp; replacement: string }> = [];
if (!existsSync(here('../../packages/agent/src/index.ts'))) sliceAlias.push({ find: '@sentinel/agent', replacement: here('./src/slice/agent-fallback.ts') });
if (!existsSync(here('./src/mcp/handler.ts'))) sliceAlias.push({ find: /^\.\/mcp\/handler$/, replacement: here('./src/slice/mcp-unavailable.ts') });

export default defineConfig({
  resolve: { alias: [...sliceAlias, ...Object.entries(alias).filter(([k]) => !sliceAlias.some((a) => a.find === k)).map(([find, replacement]) => ({ find, replacement }))] },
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
          COINGECKO_WS_ENABLED: 'false', // stream logic is covered by test/stream.test.ts; Miniflare outbound cannot serve WS upgrades
        },
        outboundService: outbound,
      },
    }),
  ],
  // One file at a time: every file shares the fake providers' node-side scenario (test/fake-providers.mjs) and the named live /
  // replay Durable Objects, so a file that sets a failure scenario must never run while another file asserts a healthy result.
  test: { name: 'worker', include: ['test/**/*.integration.test.ts'], testTimeout: 30_000, hookTimeout: 30_000, fileParallelism: false },
});
