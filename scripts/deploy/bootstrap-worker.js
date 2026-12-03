// One-time bootstrap: a relay-only Worker so the first real bundle can be staged without credentials.
// Same rules as apps/worker/src/staging.ts. Replaced by the real Worker on the first full deploy.
const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const m = /^\/__stage\/([0-9a-f]{64})$/.exec(u.pathname);
    if (req.method === 'PUT' && m) {
      // The per-deploy stage token must be sent and must match the record's `token` (no or malformed token: 404 without a KV read).
      const token = req.headers.get('x-stage-token');
      if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) return new Response('not found', { status: 404 });
      const raw = await env.DEPLOY_STAGING.get('expected');
      let e = null;
      try { e = raw ? JSON.parse(raw) : null; } catch { e = null; }
      if (!e || !Array.isArray(e.hashes) || typeof e.token !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(e.token) || Date.now() > e.until) return new Response('not found', { status: 404 });
      if ((await hex(token)) !== (await hex(e.token))) return new Response('forbidden', { status: 403 });
      if (!e.hashes.includes(m[1])) return new Response('not found', { status: 404 });
      const body = await req.text();
      if (body.length > 65536) return new Response('too large', { status: 413 });
      if ((await hex(body)) !== m[1]) return new Response('hash mismatch', { status: 400 });
      // A stored chunk (same bytes) is not written again while it is younger than 23 h; an absent, older or metadata-less copy is
      // written (again) with metadata { at }, so it outlives this deploy (its TTL is 24 h; CHUNK_TRUST_MS in staging.ts).
      const { value, metadata } = await env.DEPLOY_STAGING.getWithMetadata(`chunk-${m[1]}`);
      const at = value !== null && typeof metadata?.at === 'number' && Number.isFinite(metadata.at) ? metadata.at : null;
      const now = Date.now();
      if (at === null || now - at >= 82_800_000) await env.DEPLOY_STAGING.put(`chunk-${m[1]}`, body, { expirationTtl: 86400, metadata: { at: now } });
      return new Response(null, { status: 204 });
    }
    return new Response('MEKU SENTINEL is being deployed. Please check back shortly.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '60' } });
  },
};
