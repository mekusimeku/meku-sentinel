// Cloudflare MCP sandbox code (async arrow function). Replace __MANIFEST_SHA256__ with the staged minimal manifest hash.
async () => {
  const NS = 'd50eeff6aa524287be1d84443be18b3a';
  const MANIFEST_SHA = '__MANIFEST_SHA256__';
  const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const get = async (h) => { const v = await cloudflare.request({ method: 'GET', path: `/accounts/${accountId}/storage/kv/namespaces/${NS}/values/chunk-${h}` }); return typeof v === 'string' ? v : new TextDecoder().decode(v); };
  const mt = await get(MANIFEST_SHA);
  if ((await hex(mt)) !== MANIFEST_SHA) return { deployed: false, reason: 'manifest hash mismatch' };
  const M = JSON.parse(mt);
  if (M.dirty) return { deployed: false, reason: 'manifest built from a dirty tree' };
  const parts = [];
  for (const c of M.chunks) {
    const t = await get(c.sha256);
    if ((await hex(t)) !== c.sha256) return { deployed: false, reason: `chunk ${c.index} hash mismatch` };
    parts.push(t);
  }
  const code = parts.join('');
  const bundleHash = await hex(code);
  if (bundleHash !== M.bundleSha256) return { deployed: false, reason: 'bundle hash mismatch' };
  // migration_tag is reported by the script list (not /settings); only this script's entry is read.
  const list = await cloudflare.request({ method: 'GET', path: `/accounts/${accountId}/workers/scripts` });
  const currentTag = (list.result || []).find((x) => x.id === M.name)?.migration_tag ?? null;
  const metadata = {
    main_module: 'worker.js', compatibility_date: M.compatibility_date, bindings: M.bindings,
    ...(currentTag === M.migrations.new_tag ? {} : { migrations: currentTag ? { ...M.migrations, old_tag: currentTag } : M.migrations }),
    observability: { enabled: true }, keep_bindings: ['secret_text'], tags: [`git-${M.gitSha.slice(0, 12)}`],
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.js', new Blob([code], { type: 'application/javascript+module' }), 'worker.js');
  const up = await cloudflare.request({ method: 'PUT', path: `/accounts/${accountId}/workers/scripts/${M.name}`, body: form });
  return { deployed: up.success, gitSha: M.gitSha, bundleHash, currentTag, errors: up.errors };
}
