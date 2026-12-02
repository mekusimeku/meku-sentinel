/** Vertical-slice fallback used ONLY when apps/worker/src/mcp/handler.ts is not yet present in the build. Honest 503. */
import type { Authenticate, SentinelService } from '../service';

export function createMcpHttpHandler(_s: SentinelService, _a: Authenticate, _o: unknown): (req: Request) => Promise<Response> {
  return async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP endpoint not deployed in this build (vertical slice)' } }), { status: 503, headers: { 'content-type': 'application/json' } });
}
