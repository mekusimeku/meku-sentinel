/**
 * MCP wire constants for the hand-rolled Streamable HTTP endpoint (no runtime dependencies).
 *
 * Verified against the MCP specification sources (modelcontextprotocol/modelcontextprotocol,
 * docs/specification/{2025-03-26,2025-06-18,2025-11-25,2026-07-28}):
 *  - "legacy" era (initialize handshake): 2025-03-26, 2025-06-18, 2025-11-25.
 *  - "modern" era (per-request `_meta` envelope, `server/discover`, no handshake): 2026-07-28.
 * The server is dual-era and stateless: it never issues `Mcp-Session-Id`.
 */

export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const; // newest first
export const MODERN_VERSIONS = ['2026-07-28'] as const;
export type LegacyVersion = (typeof LEGACY_VERSIONS)[number];
export type ModernVersion = (typeof MODERN_VERSIONS)[number];
export type ProtocolVersion = LegacyVersion | ModernVersion;

/** Every version this endpoint serves, newest first (advertised by server/discover and -32022 errors). */
export const SUPPORTED_VERSIONS: readonly ProtocolVersion[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
/** Answer for `initialize` when the requested version is not supported (latest legacy revision). */
export const LATEST_LEGACY_VERSION: LegacyVersion = '2025-11-25';
/** Spec (2025-06-18+ transports): a request without MCP-Protocol-Version is assumed to be 2025-03-26. */
export const HEADERLESS_VERSION: LegacyVersion = '2025-03-26';

export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';
export const META_SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  /** 2026-07-28: header/body disagreement or missing standard header. */
  HEADER_MISMATCH: -32020,
  /** 2026-07-28: requested protocol version not implemented (data: { supported, requested }). */
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
  /**
   * Application-defined (outside the JSON-RPC reserved range -32768..-32000, as 2026-07-28 recommends):
   * tools/call without a valid SENTINEL session bearer token. Always paired with HTTP 401 + WWW-Authenticate.
   */
  UNAUTHORIZED: -31401,
} as const;

export type Era = { kind: 'legacy'; version: LegacyVersion } | { kind: 'modern'; version: ModernVersion };

export function isLegacyVersion(v: unknown): v is LegacyVersion {
  return typeof v === 'string' && (LEGACY_VERSIONS as readonly string[]).includes(v);
}
export function isModernVersion(v: unknown): v is ModernVersion {
  return typeof v === 'string' && (MODERN_VERSIONS as readonly string[]).includes(v);
}

/** Feature switches that differ between protocol revisions. */
export function eraFeatures(era: Era): { structured: boolean; toolTitle: boolean; batching: boolean; modern: boolean } {
  if (era.kind === 'modern') return { structured: true, toolTitle: true, batching: false, modern: true };
  const v = era.version;
  return {
    // outputSchema / structuredContent and top-level Tool.title arrived in 2025-06-18.
    structured: v !== '2025-03-26',
    toolTitle: v !== '2025-03-26',
    // JSON-RPC batching: required to be received in 2025-03-26, removed in 2025-06-18.
    batching: v === '2025-03-26',
    modern: false,
  };
}

/** Hard limits of the endpoint (independent of the deployment-configured body cap). */
export const LIMITS = {
  /** tools/call `arguments`, measured as UTF-8 bytes of their JSON serialization. */
  maxArgumentBytes: 8 * 1024,
  /** tools/call `arguments` nesting depth (objects/arrays) and value count, checked iteratively before serialization. */
  maxArgumentDepth: 32,
  maxArgumentNodes: 2048,
  /** 2025-03-26 JSON-RPC batch size. */
  maxBatchItems: 8,
  /** tools/call requests executed per 2025-03-26 batch (each can take seconds and consumes provider budget). */
  maxBatchToolCalls: 2,
  /** Total time budget of one batch: no further tools/call is started once it is spent (the rest are answered -32600). */
  batchTimeBudgetMs: 15_000,
  /** Longest JSON-RPC string id echoed back. */
  maxStringIdLength: 256,
  /** tools/list + server/discover freshness hint (2026-07-28 CacheableResult). The tool set is static per deployment. */
  listTtlMs: 300_000,
} as const;
