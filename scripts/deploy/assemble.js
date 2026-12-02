// Cloudflare MCP sandbox code (async arrow function). Replace __MANIFEST__ with dist/deploy/manifest.json content.
async () => {
  const NS = 'd50eeff6aa524287be1d84443be18b3a';
  const M = __MANIFEST__;
  if (M.dirty) return { deployed: false, reason: 'manifest built from a dirty tree' };
  const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const parts = [];
  for (const c of M.chunks) {
    const v = await cloudflare.request({ method: 'GET', path: `/accounts/${accountId}/storage/kv/namespaces/${NS}/values/chunk-${c.sha256}` });
    const t = typeof v === 'string' ? v : new TextDecoder().decode(v);
    if ((await hex(t)) !== c.sha256) return { deployed: false, reason: `chunk ${c.index} hash mismatch` };
    parts.push(t);
  }
  const code = parts.join('');
  const bundleHash = await hex(code);
  if (bundleHash !== M.bundleSha256) return { deployed: false, reason: 'bundle hash mismatch', bundleHash };
  let currentTag = null;
  // migration_tag is reported by the script list (not by /settings). Only this script's entry is read; nothing else is returned.
  const list = await cloudflare.request({ method: 'GET', path: `/accounts/${accountId}/workers/scripts` });
  currentTag = (list.result || []).find((x) => x.id === M.name)?.migration_tag ?? null;
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: M.compatibility_date,
    bindings: M.bindings,
    ...(currentTag === M.migrations.new_tag ? {} : { migrations: currentTag ? { ...M.migrations, old_tag: currentTag } : M.migrations }),
    observability: { enabled: true },
    keep_bindings: ['secret_text'],
    tags: [`git:${M.gitSha.slice(0, 12)}`],
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker.js', new Blob([code], { type: 'application/javascript+module' }), 'worker.js');
  const up = await cloudflare.request({ method: 'PUT', path: `/accounts/${accountId}/workers/scripts/${M.name}`, body: form });
  const sub = await cloudflare.request({ method: 'POST', path: `/accounts/${accountId}/workers/scripts/${M.name}/subdomain`, body: { enabled: true, previews_enabled: false } });
  return { deployed: up.success, migrationApplied: currentTag !== M.migrations.new_tag, id: up.result?.id, etag: up.result?.etag, deploymentId: up.result?.deployment_id ?? null, bundleHash, gitSha: M.gitSha, subdomainEnabled: sub.success };
}
