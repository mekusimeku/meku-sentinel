// One-time bootstrap: a relay-only Worker so the first real bundle can be staged without credentials.
// Same rules as apps/worker/src/staging.ts. Replaced by the real Worker on the first full deploy.
const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const m = /^\/__stage\/([0-9a-f]{64})$/.exec(u.pathname);
    if (req.method === 'PUT' && m) {
      const raw = await env.DEPLOY_STAGING.get('expected');
      let e = null;
      try { e = raw ? JSON.parse(raw) : null; } catch { e = null; }
      if (!e || !Array.isArray(e.hashes) || !e.hashes.includes(m[1]) || Date.now() > e.until) return new Response('not found', { status: 404 });
      const body = await req.text();
      if (body.length > 65536) return new Response('too large', { status: 413 });
      if ((await hex(body)) !== m[1]) return new Response('hash mismatch', { status: 400 });
      await env.DEPLOY_STAGING.put(`chunk-${m[1]}`, body, { expirationTtl: 86400 });
      return new Response(null, { status: 204 });
    }
    return new Response('MEKU SENTINEL is being deployed. Please check back shortly.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '60' } });
  },
};
