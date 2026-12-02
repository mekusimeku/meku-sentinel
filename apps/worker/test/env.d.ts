// Test-only: type the cloudflare:test `env` with SENTINEL's bindings.
import type { Env as SentinelEnv } from '../src/env';
declare global {
  namespace Cloudflare {
    interface Env extends SentinelEnv {}
  }
}
export {};
