// Cloudflare MCP sandbox code (async arrow function). Replace CHUNK and EXPECTED before running.
async () => {
  const NS = 'd50eeff6aa524287be1d84443be18b3a'; // meku-sentinel-deploy-staging
  const EXPECTED = '__EXPECTED_SHA256__';
  const text = __CHUNK_JSON_LITERAL__;
  const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const got = await hex(text);
  if (got !== EXPECTED) return { stored: false, reason: 'hash mismatch', got, expected: EXPECTED, chars: text.length };
  await cloudflare.request({ method: 'PUT', path: `/accounts/${accountId}/storage/kv/namespaces/${NS}/values/chunk-${EXPECTED}`, body: text, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  return { stored: true, sha256: got, chars: text.length };
}
