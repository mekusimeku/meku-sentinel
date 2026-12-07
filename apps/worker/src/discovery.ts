/**
 * Public, cacheable machine-discovery documents (GET /llms.txt, GET /.well-known/mcp.json, GET /.well-known/agent-card.json).
 * Every description is truthful, non-financial, and generated directly from the canonical origin, build SHA, and fixed MCP tool list.
 */
import { SUPPORTED_VERSIONS } from './mcp/protocol';
import { DISCLAIMER, PROVENANCE_NOTE, TOOLS } from './mcp/tools';

export const REPOSITORY_URL = 'https://github.com/mekusimeku/meku-sentinel';
export const DISCOVERY_CACHE_CONTROL = 'public, max-age=300';

export function safeBuildSha(raw: string | undefined): string {
  return typeof raw === 'string' && /^[0-9a-f]{7,40}$/.test(raw) ? raw : 'unknown';
}

export function buildLlmsTxt(origin: string, buildSha: string): string {
  const toolLines = TOOLS.map((t) => `- \`${t.name}\`: ${t.title} — ${t.description}`).join('\n');
  return [
    '# MEKU SENTINEL',
    '',
    '> Evidence-backed, revocable decision firewall for AI agents evaluating hypothetical Solana long-tail asset acquisitions.',
    '',
    '## Safety & Scope Boundary',
    `- ${DISCLAIMER}`,
    '- Deterministic versioned policy (`demo-conservative-v1`) makes every ALLOW / REVIEW / BLOCK decision; the AI planner never decides or loosens policy.',
    '- Missing, stale, invalid, or unavailable evidence yields `REVIEW`, never `ALLOW`.',
    '- Receipts are short-lived, Ed25519-signed, and revocable; consumers must verify signature, intentHash, policyHash, TTL, and live status before relying on an ALLOW receipt.',
    `- Data provenance: ${PROVENANCE_NOTE}. Not affiliated with or endorsed by CoinGecko, Superteam, or Solana Foundation.`,
    '',
    '## Canonical Deployment',
    `- Origin: ${origin}`,
    `- Build SHA: ${buildSha}`,
    `- Source Repository: ${REPOSITORY_URL}`,
    '',
    '## Machine Discovery',
    `- MCP Discovery Card: ${origin}/.well-known/mcp.json`,
    `- Agent Card: ${origin}/.well-known/agent-card.json`,
    `- Live Public Keyset (Ed25519): ${origin}/.well-known/sentinel-keys.json`,
    `- Verifier Configuration: ${origin}/.well-known/sentinel-verifier.json`,
    `- Replay / Challenge Lab Keyset (synthetic, non-live): ${origin}/replay/.well-known/sentinel-keys.json`,
    '',
    '## REST Endpoints',
    `- Service Health: GET ${origin}/api/v1/health`,
    `- Readiness Probe: GET ${origin}/api/v1/ready`,
    `- Published Policy: GET ${origin}/api/v1/policies/demo-conservative-v1`,
    `- Create Guest Session (60-minute bearer token): POST ${origin}/api/v1/sessions`,
    `- Assess Hypothetical Intent: POST ${origin}/api/v1/assessments`,
    `- Read Stored Assessment: GET ${origin}/api/v1/assessments/{assessmentId}`,
    `- Start Autonomous Watch: POST ${origin}/api/v1/watches`,
    `- Watch Status & Recent Events: GET ${origin}/api/v1/watches/{watchId}`,
    `- Watch Event Stream (SSE): GET ${origin}/api/v1/watches/{watchId}/events`,
    `- Stop Watch & Revoke Receipt: DELETE ${origin}/api/v1/watches/{watchId}`,
    `- Public Receipt Status (capability ID): GET ${origin}/api/v1/receipts/{receiptId}/status`,
    '',
    '## MCP Endpoint (Streamable HTTP)',
    `- Endpoint: POST ${origin}/mcp (stateless POST-only; GET /mcp returns HTTP 405 with Allow: POST per MCP Streamable HTTP spec)`,
    `- Supported Protocol Versions: ${SUPPORTED_VERSIONS.join(', ')}`,
    '- Authentication for `tools/call`: `Authorization: Bearer <sessionToken|apiKey>` or `X-Sentinel-API-Key: <apiKey>`. `initialize`, `ping`, `server/discover`, and `tools/list` do not require auth.',
    '',
    '### MCP Tools',
    toolLines,
    '',
    '## Verification & CLI',
    `- Reference verifier CLI and packages: ${REPOSITORY_URL}`,
    '- Run `node packages/client/src/cli.ts verify` against the published keyset and receipt status endpoint.',
    '',
  ].join('\n');
}

export function buildMcpDiscovery(origin: string, buildSha: string): Record<string, unknown> {
  return {
    name: 'meku-sentinel',
    title: 'MEKU SENTINEL Decision Firewall',
    description:
      'Evidence-backed, revocable decision firewall for AI agents evaluating hypothetical Solana long-tail asset acquisitions under deterministic policy demo-conservative-v1.',
    version: buildSha,
    endpoint: `${origin}/mcp`,
    transport: 'streamable-http',
    method: 'POST',
    stateless: true,
    protocolVersions: [...SUPPORTED_VERSIONS],
    authentication: {
      schemes: ['bearer', 'api-key'],
      bearerHeader: 'Authorization',
      apiKeyHeader: 'X-Sentinel-API-Key',
      sessionEndpoint: `${origin}/api/v1/sessions`,
      requiredFor: ['tools/call'],
      publicMethods: ['initialize', 'ping', 'server/discover', 'tools/list'],
    },
    capabilities: { tools: { listChanged: false } },
    tools: TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      outputSchema: t.outputSchema,
      annotations: { title: t.title, ...t.annotations },
    })),
    discovery: {
      llmsTxt: `${origin}/llms.txt`,
      agentCard: `${origin}/.well-known/agent-card.json`,
      health: `${origin}/api/v1/health`,
      ready: `${origin}/api/v1/ready`,
      policy: `${origin}/api/v1/policies/demo-conservative-v1`,
      keyset: `${origin}/.well-known/sentinel-keys.json`,
      verifier: `${origin}/.well-known/sentinel-verifier.json`,
    },
    repository: REPOSITORY_URL,
    provenance: PROVENANCE_NOTE,
    limitations: [
      DISCLAIMER,
      'Deterministic versioned policy decides ALLOW / REVIEW / BLOCK; the AI planner never decides or loosens policy.',
      'Missing, stale, or unavailable evidence yields REVIEW, never ALLOW.',
    ],
  };
}

export function buildAgentCard(origin: string, buildSha: string): Record<string, unknown> {
  return {
    name: 'MEKU SENTINEL',
    description:
      'Evidence-backed, revocable decision firewall for AI agents on Solana. Evaluates hypothetical acquisition intents under deterministic versioned policy and issues short-lived Ed25519-signed receipts. Never trades, holds keys, signs transactions, or moves funds; not investment or financial advice.',
    url: origin,
    version: buildSha,
    provider: {
      organization: 'MEKU SI',
      url: REPOSITORY_URL,
    },
    documentationUrl: `${origin}/llms.txt`,
    repositoryUrl: REPOSITORY_URL,
    capabilities: {
      streaming: true,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    authentication: {
      schemes: ['Bearer', 'X-Sentinel-API-Key'],
      guestSessionEndpoint: `${origin}/api/v1/sessions`,
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json', 'text/event-stream'],
    interfaces: {
      rest: {
        baseUrl: `${origin}/api/v1`,
        health: `${origin}/api/v1/health`,
        ready: `${origin}/api/v1/ready`,
        policy: `${origin}/api/v1/policies/demo-conservative-v1`,
        sessions: `${origin}/api/v1/sessions`,
        keyset: `${origin}/.well-known/sentinel-keys.json`,
        verifier: `${origin}/.well-known/sentinel-verifier.json`,
      },
      sse: {
        watchEvents: `${origin}/api/v1/watches/{watchId}/events`,
      },
      mcp: {
        endpoint: `${origin}/mcp`,
        method: 'POST',
        transport: 'streamable-http',
        protocolVersions: [...SUPPORTED_VERSIONS],
        discovery: `${origin}/.well-known/mcp.json`,
      },
    },
    skills: [
      {
        id: 'solana-acquisition-firewall',
        name: 'Hypothetical Solana Acquisition Firewall',
        description:
          'Collects CoinGecko onchain market evidence and Solana mainnet mint state, applies deterministic policy demo-conservative-v1, and returns ALLOW / REVIEW / BLOCK with Ed25519-signed receipts.',
        tags: ['solana', 'policy', 'firewall', 'hypothetical', 'ed25519'],
      },
      {
        id: 'autonomous-watch-revocation',
        name: 'Autonomous Watch and Receipt Revocation',
        description:
          'Re-checks monitored hypothetical intents periodically and on price updates, superseding or revoking prior ALLOW receipts when evidence degrades.',
        tags: ['monitoring', 'revocation', 'sse', 'receipts'],
      },
      {
        id: 'receipt-verification',
        name: 'Fail-Closed Ed25519 Receipt Verification',
        description:
          'Verifies Ed25519 signature, issuer, audience, live environment, intent hash, policy hash, validity window, and live revocation/supersession status.',
        tags: ['verification', 'ed25519', 'jcs', 'fail-closed'],
      },
    ],
    provenance: PROVENANCE_NOTE,
    limitations: [
      DISCLAIMER,
      'ALLOW means only that the configured policy passed at that instant; it is not investment advice or a guarantee of executable liquidity.',
      'Missing, stale, or unavailable evidence yields REVIEW, never ALLOW.',
    ],
  };
}
