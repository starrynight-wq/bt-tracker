/*
 * Cloudflare Pages deployment helper (Direct Upload API, no wrangler required).
 *
 * Usage:
 *   CF_TOKEN=... CF_ACCOUNT=... DASHBOARD_PASSWORD=... node scripts/cf-pages-deploy.mjs
 *
 * It will:
 *   1. verify the token
 *   2. create the Pages project if missing (production branch: main)
 *   3. create the D1 database `bt-tracker` if missing and ensure its table
 *      exists, then bind it as BT_DB (high-frequency data; avoids KV write quota)
 *   4. upload public/ assets (hash-addressed) including dashboard.html
 *   5. upload src/worker-bundle.js as an advanced-mode _worker.js bundle
 *   6. attach _routes.json and project env vars (KV/plain/secret/D1)
 *   7. print the production URL and latest deployment id
 *
 * Set SKIP_D1=1 to deploy KV-only.
 *
 * This project only aggregates BitTorrent tracker announces; it is not a
 * general-purpose proxy.
 */

import { readFile, writeFile, mkdir, cp, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN = process.env.CF_TOKEN;
const ACCOUNT = process.env.CF_ACCOUNT;
const PROJECT = process.env.CF_PAGES_PROJECT || 'bt-tracker-pages';
const BRANCH = process.env.CF_PAGES_BRANCH || 'main';
const PASSWORD = process.env.DASHBOARD_PASSWORD;
const USER = process.env.DASHBOARD_USER || 'admin';
const D1_NAME = process.env.BT_D1_NAME || 'bt-tracker';
const SKIP_D1 = process.env.SKIP_D1 === '1' || process.env.SKIP_D1 === 'true';
const D1_SCHEMA_SQL = 'CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)';
const BASE = 'https://api.cloudflare.com/client/v4';
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

if (!TOKEN || !ACCOUNT) {
  console.error('CF_TOKEN and CF_ACCOUNT are required');
  process.exit(2);
}

function log(...args) { console.log('[cf-pages]', ...args); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, endpoint, body, { token = TOKEN, allow404 = false } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== undefined && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  } else {
    payload = body;
  }
  const res = await fetch(BASE + endpoint, { method, headers, body: payload });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (allow404 && res.status === 404) return null;
  if (!res.ok || !data || data.success === false) {
    const detail = data && data.errors && data.errors.length ? JSON.stringify(data.errors) : text.slice(0, 500);
    throw new Error(`${method} ${endpoint} -> HTTP ${res.status}: ${detail}`);
  }
  return data.result;
}

const IGNORE = new Set(['_worker.js', '_routes.json', '_headers', '_redirects']);

async function walk(dir, start = dir, out = new Map()) {
  for (const entry of await readdir(dir)) {
    if (entry === 'functions' || entry === 'node_modules' || entry === '.git') continue;
    const full = path.join(dir, entry);
    const rel = path.relative(start, full).split(path.sep).join('/');
    if (IGNORE.has(rel)) continue;
    const info = await stat(full);
    if (info.isDirectory()) await walk(full, start, out);
    else out.set(rel, full);
  }
  return out;
}

/* Assets are content-addressed; any stable 32-hex key is accepted by the API.
 * wrangler uses blake3(base64(content)+ext); SHA-256 truncated is deterministic
 * and keeps this helper dependency-free. */
function hashFile(buffer, fileName) {
  return createHash('sha256').update(Buffer.concat([buffer, Buffer.from(path.extname(fileName))])).digest('hex').slice(0, 32);
}

function contentTypeFor(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.html') return 'text/html; charset=utf-8';
  if (ext === '.json') return 'application/json; charset=utf-8';
  if (ext === '.css') return 'text/css; charset=utf-8';
  if (ext === '.js' || ext === '.mjs') return 'text/javascript; charset=utf-8';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.png') return 'image/png';
  return 'application/octet-stream';
}

async function main() {
  const verify = await api('GET', '/user/tokens/verify');
  log('token status:', verify.status, 'expires:', verify.expires_on);

  /* 1. ensure Pages project */
  let project = await api('GET', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`, undefined, { allow404: true });
  if (!project) {
    project = await api('POST', `/accounts/${ACCOUNT}/pages/projects`, {
      name: PROJECT,
      production_branch: BRANCH,
      deployment_configs: {
        production: { compatibility_date: '2024-01-01' },
        preview: { compatibility_date: '2024-01-01' }
      }
    });
    log('project created:', PROJECT, '->', project.subdomain);
  } else {
    log('project exists:', PROJECT, '->', project.subdomain);
  }

  /* 2b. D1 database (high-frequency data) */
  let d1Id = process.env.BT_D1_ID || null;
  if (d1Id) log(`D1 ${D1_NAME}: using BT_D1_ID ${d1Id}`);
  if (!SKIP_D1) {
    try {
      const findD1 = async () => {
        const dbs = await api('GET', `/accounts/${ACCOUNT}/d1/database?per_page=100`);
        return (dbs.result || []).find((db) => db.name === D1_NAME) || null;
      };
      if (!d1Id) {
        const existing = await findD1();
        if (existing) {
          d1Id = existing.uuid || existing.id;
          log(`D1 ${D1_NAME}: exists ${d1Id}`);
        }
      }
      if (!d1Id) {
        try {
          const created = await api('POST', `/accounts/${ACCOUNT}/d1/database`, { name: D1_NAME });
          d1Id = created.result.uuid || created.result.id;
          log(`D1 ${D1_NAME}: created ${d1Id}`);
        } catch (e) {
          /*
           * D1's list API is eventually consistent: when the Worker deploy
           * created the database moments before, this call can see an empty
           * list and then fail with 409 "already exists". Poll for it instead
           * of falling back to KV-only.
           */
          if (!/already exists|7502/i.test(e.message)) throw e;
          for (let i = 0; i < 20 && !d1Id; i++) {
            await sleep(3000);
            const db = await findD1();
            if (db) d1Id = db.uuid || db.id;
          }
          if (!d1Id) throw e;
          log(`D1 ${D1_NAME}: already exists ${d1Id} (detected after retry)`);
        }
      }
      await api('POST', `/accounts/${ACCOUNT}/d1/database/${d1Id}/query`, { sql: D1_SCHEMA_SQL });
      log('D1 schema: documents table ready');
    } catch (e) {
      log('D1 setup warning (continuing KV-only):', e.message);
      d1Id = null;
    }
  } else {
    log('D1 disabled via SKIP_D1: deploying KV-only');
  }

  /* 2. project env vars / secret (KV bindings are attached in the worker bundle metadata) */
  const envVars = {
    BT_INTERVAL: { value: '1800', type: 'plain_text' },
    BT_MIN_INTERVAL: { value: '900', type: 'plain_text' },
    BT_TRACKER_ID: { value: 'bt-tracker', type: 'plain_text' },
    BT_ANNOUNCE_BUDGET_MS: { value: '8000', type: 'plain_text' },
    BT_UPSTREAM_TIMEOUT_MS: { value: '2500', type: 'plain_text' },
    BT_DASHBOARD_USER: { value: USER, type: 'plain_text' }
  };
  if (PASSWORD) envVars.BT_DASHBOARD_PASSWORD = { value: PASSWORD, type: 'secret_text' };
  const kvNamespaces = {
    BT_TORRENTS: { namespace_id: process.env.BT_TORRENTS_ID || '72f853bb710140fb9f56cac7d1cc574d' },
    BT_TRACKERS: { namespace_id: process.env.BT_TRACKERS_ID || '0df9e05ca2f14e8f8c66c629c0ee540a' },
    BT_ALERTS: { namespace_id: process.env.BT_ALERTS_ID || '1a3a135aec384a2498d983cc41d2a57a' }
  };
  const perEnv = { env_vars: envVars, kv_namespaces: kvNamespaces };
  if (d1Id) perEnv.d1_databases = { BT_DB: { id: d1Id } };
  const productionWrangler = project.deployment_configs
    && project.deployment_configs.production
    && project.deployment_configs.production.wrangler_config_hash
    ? { wrangler_config_hash: project.deployment_configs.production.wrangler_config_hash }
    : {};
  try {
    project = await api('PATCH', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`, {
      deployment_configs: {
        production: { ...perEnv, ...productionWrangler },
        preview: { ...perEnv }
      }
    });
    log('project env vars + KV/D1 bindings set', PASSWORD ? '(dashboard password: enabled)' : '(dashboard password: NOT set)');
  } catch (e) {
    if (d1Id && perEnv.d1_databases) {
      /*
       * Older API versions reject d1_databases in deployment_configs; the D1
       * binding is still attached through the deployment's worker bundle
       * metadata below, so continue without it.
       */
      log('project config rejected with d1_databases, retrying without it:', e.message);
      delete perEnv.d1_databases;
      project = await api('PATCH', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`, {
        deployment_configs: {
          production: { ...perEnv, ...productionWrangler },
          preview: { ...perEnv }
        }
      });
      log('project env vars + KV bindings set (D1 via bundle metadata only)');
    } else {
      throw e;
    }
  }

  /* 3. prepare deployment directory: public assets + advanced-mode _worker.js */
  const deployDir = path.join(tmpdir(), `bt-pages-${Date.now()}`);
  await mkdir(deployDir, { recursive: true });
  await cp(path.join(ROOT, 'public'), deployDir, { recursive: true });
  const workerBundle = await readFile(path.join(ROOT, 'src/worker-bundle.js'), 'utf8');
  await writeFile(path.join(deployDir, '_worker.js'), workerBundle, 'utf8');
  const routes = await readFile(path.join(ROOT, 'public/_routes.json'), 'utf8');

  /* 4. upload assets (hash-addressed) */
  const files = await walk(deployDir);
  const fileMap = [];
  for (const [rel, full] of files) {
    const buffer = await readFile(full);
    fileMap.push({ rel, buffer, hash: hashFile(buffer, rel), size: buffer.length, contentType: contentTypeFor(rel) });
  }
  log('assets to upload:', fileMap.map((f) => f.rel).join(', '));

  const jwt = (await api('GET', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}/upload-token`)).jwt;
  const assetJson = async (endpoint, body) => {
    const res = await fetch(BASE + endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${endpoint} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
    try { return JSON.parse(text).result; } catch { return null; }
  };

  const missing = await assetJson('/pages/assets/check-missing', { hashes: fileMap.map((f) => f.hash) });
  const missingSet = new Set(missing || []);
  const toUpload = fileMap.filter((f) => missingSet.has(f.hash));
  if (toUpload.length > 0) {
    await assetJson('/pages/assets/upload', toUpload.map((f) => ({
      key: f.hash,
      value: f.buffer.toString('base64'),
      metadata: { contentType: f.contentType },
      base64: true
    })));
  }
  await assetJson('/pages/assets/upsert-hashes', { hashes: fileMap.map((f) => f.hash) });
  log('assets uploaded:', toUpload.length, 'new,', fileMap.length - toUpload.length, 'cached');

  const manifest = Object.fromEntries(fileMap.map((f) => [`/${f.rel}`, f.hash]));

  /* 5. build the worker bundle (inner multipart, same shape as wrangler's) */
  const bindings = [
    { type: 'kv_namespace', name: 'BT_TORRENTS', namespace_id: process.env.BT_TORRENTS_ID || '72f853bb710140fb9f56cac7d1cc574d' },
    { type: 'kv_namespace', name: 'BT_TRACKERS', namespace_id: process.env.BT_TRACKERS_ID || '0df9e05ca2f14e8f8c66c629c0ee540a' },
    { type: 'kv_namespace', name: 'BT_ALERTS', namespace_id: process.env.BT_ALERTS_ID || '1a3a135aec384a2498d983cc41d2a57a' },
    { type: 'plain_text', name: 'BT_INTERVAL', text: '1800' },
    { type: 'plain_text', name: 'BT_MIN_INTERVAL', text: '900' },
    { type: 'plain_text', name: 'BT_TRACKER_ID', text: 'bt-tracker' },
    { type: 'plain_text', name: 'BT_ANNOUNCE_BUDGET_MS', text: '8000' },
    { type: 'plain_text', name: 'BT_UPSTREAM_TIMEOUT_MS', text: '2500' }
  ];
  if (d1Id) bindings.push({ type: 'd1', name: 'BT_DB', id: d1Id });
  const inner = new FormData();
  inner.append('metadata', new Blob([JSON.stringify({
    main_module: '_worker.js',
    compatibility_date: '2024-01-01',
    bindings
  })], { type: 'application/json' }));
  inner.append('_worker.js', new Blob([workerBundle], { type: 'application/javascript+module' }), '_worker.js');
  const workerBlob = await new Response(inner).blob();

  /* 6. create deployment */
  const deploymentForm = new FormData();
  deploymentForm.append('manifest', JSON.stringify(manifest));
  deploymentForm.append('branch', BRANCH);
  deploymentForm.append('commit_message', `API deploy ${new Date().toISOString()} (bt-tracker)`);
  deploymentForm.append('_worker.bundle', workerBlob, '_worker.bundle');
  deploymentForm.append('_routes.json', new Blob([routes], { type: 'application/json' }), '_routes.json');

  const deployment = await api('POST', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}/deployments`, deploymentForm);
  log('deployment:', deployment.id, 'url:', deployment.url);
  if (deployment.aliases) log('aliases:', deployment.aliases.join(', '));

  const productionUrl = `https://${PROJECT}.pages.dev`;
  log('production URL:', productionUrl);
  console.log(JSON.stringify({
    project: PROJECT,
    productionUrl,
    deploymentId: deployment.id,
    deploymentUrl: deployment.url,
    aliases: deployment.aliases,
    passwordProtected: !!PASSWORD,
    d1Id
  }, null, 2));
}

main().catch((e) => {
  console.error('[cf-pages] FAILED:', e.message);
  process.exit(1);
});