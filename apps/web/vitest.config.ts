/** Unit tests for the web UI modules (environment: unit, Node; no browser, no network). */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { alias } from '../../vitest.config.ts';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  resolve: { alias },
  test: { name: 'web', environment: 'node', include: ['apps/web/test/**/*.test.ts'] },
});
