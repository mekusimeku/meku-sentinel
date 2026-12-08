#!/usr/bin/env node
// Secret scan over (1) tracked working tree, (2) every blob in full git history, (3) build output (dist/), (4) optional extra files.
// Never prints matched secret values: only file, rule and a redacted fingerprint.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RULES = [
  { id: 'coingecko-key', re: /\bCG-[A-Za-z0-9]{20,40}\b/g },
  { id: 'pem-private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g },
  { id: 'jwk-private-d', re: /"d"\s*:\s*"[A-Za-z0-9_-]{40,}"/g },
  { id: 'sentinel-session-token', re: /\bsntl_[A-Za-z0-9_-]{43}\b/g },
  { id: 'sentinel-api-key', re: /\bsntk_[A-Za-z0-9_-]{43}\b/g },
  { id: 'sentinel-devnet-stop-sync-token', re: /\bsntsync_[A-Za-z0-9_-]{43}\b/g },
  { id: 'github-token', re: /\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}\b/g },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9]{32,}\b/g },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'solana-secret-key-array', re: /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/g },
  // The optional closing quote after the name also catches the JSON form used by wrangler "vars" ("NAME": "value").
  { id: 'assigned-secret', re: /\b(?:COINGECKO_API_KEY|SENTINEL_SIGNING_KEY|SENTINEL_ADMIN_TOKEN|SENTINEL_DEVNET_STOP_SYNC_TOKEN|SOLANA_DEVNET_RPC_API_KEY|AI_PROVIDER_API_KEY|CLOUDFLARE_API_TOKEN)["']?[ \t]*[:=][ \t]*["']?[A-Za-z0-9_\-+/]{16,}/g },
  // Keyed provider URLs (e.g. a keyed Solana RPC: https://host/?api-key=<uuid>); the documented "…" placeholder never matches.
  { id: 'keyed-url', re: /https:\/\/[^\s"'<>]+[?&](?:api[-_]?key|apikey|token|key)=[A-Za-z0-9_-]{16,}/gi },
];
const ALLOW_FILES = [/^scripts\/secret-scan\.mjs$/];
// Documented convention: obvious test placeholders must contain "not-real" (or be the proxy placeholder) to be exempt.
const PLACEHOLDER = /not-real|proxy-injected/i;
const fp = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);
const findings = [];
const extraLiterals = [process.env.COINGECKO_API_KEY, process.env.SOLANA_RPC_URL].filter((v) => typeof v === 'string' && v.length >= 12 && v !== 'proxy-injected');

function scanText(where, text) {
  if (ALLOW_FILES.some((r) => r.test(where.replace(/^[^:]+:/, '')))) return;
  for (const r of RULES) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(text))) {
      if (r.id === 'assigned-secret' && PLACEHOLDER.test(m[0] + text.slice(m.index + m[0].length, m.index + m[0].length + 24))) continue;
      findings.push({ where, rule: r.id, fingerprint: fp(m[0]) });
    }
  }
  for (const lit of extraLiterals) if (text.includes(lit)) findings.push({ where, rule: 'exact-configured-key', fingerprint: fp(lit) });
}

const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
// (1) working tree (tracked + untracked, not ignored)
const files = git('ls-files', '-co', '--exclude-standard').split('\n').filter(Boolean);
for (const f of files) {
  const p = join(root, f);
  if (!existsSync(p) || statSync(p).size > 4_000_000) continue;
  scanText(`tree:${f}`, readFileSync(p, 'utf8'));
}
// (2) full history: every blob reachable from any ref
const blobs = new Set();
for (const line of git('rev-list', '--all', '--objects').split('\n')) {
  const [sha, path] = line.split(' ');
  if (sha && path) blobs.add(`${sha} ${path}`);
}
for (const b of blobs) {
  const [sha, path] = b.split(' ');
  let t;
  try { t = execFileSync('git', ['cat-file', '-p', sha], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }); } catch { continue; }
  scanText(`history:${path}@${sha.slice(0, 8)}`, t);
}
// commit messages too
scanText('history:commit-messages', git('log', '--all', '--format=%B'));
// (3) build output
function walk(d) { for (const e of readdirSync(d)) { const p = join(d, e); statSync(p).isDirectory() ? walk(p) : scanText(`dist:${p.slice(root.length + 1)}`, readFileSync(p, 'utf8')); } }
if (existsSync(join(root, 'dist'))) walk(join(root, 'dist'));
// (4) extra paths from argv (e.g. downloaded deployed bundle)
for (const extra of process.argv.slice(2)) if (existsSync(extra)) scanText(`extra:${extra}`, readFileSync(extra, 'utf8'));

const summary = { scannedTreeFiles: files.length, scannedHistoryBlobs: blobs.size, findings: findings.length, rules: RULES.map((r) => r.id) };
console.log(JSON.stringify({ summary, findings: findings.slice(0, 50) }, null, 2));
process.exit(findings.length ? 1 : 0);
