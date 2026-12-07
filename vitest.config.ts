import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));
export const alias = {
  '@sentinel/contracts': r('./packages/contracts/src/index.ts'),
  '@sentinel/policy': r('./packages/policy/src/index.ts'),
  '@sentinel/evidence': r('./packages/evidence/src/index.ts'),
  '@sentinel/receipts': r('./packages/receipts/src/index.ts'),
  '@sentinel/agent': r('./packages/agent/src/index.ts'),
  '@sentinel/client': r('./packages/client/src/index.ts'),
};

export default defineConfig({
  resolve: { alias },
  test: {
    // Stamps the verification-matrix run (run id + git HEAD) and, for a run with both matrix projects, clears old reports.
    globalSetup: ['./tests/matrix/global-setup.ts'],
    projects: [
      { resolve: { alias }, test: { name: 'unit', environment: 'node', include: ['packages/*/test/**/*.test.ts', 'tests/unit/**/*.test.ts', 'apps/worker/test/stream.test.ts', 'apps/worker/test/devnet-tx-route.test.ts', 'tests/live/**/*.test.ts'] } },
      { resolve: { alias }, test: { name: 'matrix', environment: 'node', include: ['tests/matrix/**/*.test.ts'] } },
      { resolve: { alias }, test: { name: 'integration', environment: 'node', include: ['apps/worker/test/mcp*.test.ts', 'tests/integration/**/*.test.ts'], testTimeout: 60_000 } },
      './apps/worker/vitest.config.ts',
      './apps/worker/vitest.matrix.config.ts',
      { resolve: { alias }, test: { name: 'web', environment: 'node', include: ['apps/web/test/**/*.test.ts'] } },
    ],
  },
});
