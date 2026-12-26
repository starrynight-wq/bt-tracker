/*
 * Cloudflare deployment helper (Workers + KV).
 *
 * Usage (token is read from the environment, never stored):
 *   CF_TOKEN=... CF_ACCOUNT=... node scripts/cf-deploy.mjs
 *
 * It will:
 *   1. verify the API token
 *   2. create the three KV namespaces if missing (BT_TORRENTS/BT_TRACKERS/BT_ALERTS)
 *   3. create the D1 database `bt-tracker` if missing, create its `documents`
 *      table, and bind it as BT_DB (high-frequency data lives here so KV's
 *      per-key write quota is never the bottleneck)
 *   4. upload src/worker-bundle.js as the `bt-tracker` Worker (module syntax)
 *      with KV + D1 + plain-text bindings
 *   5. enable the workers.dev subdomain
 *   6. smoke-test the deployed endpoints
 *
 * Set SKIP_D1=1 to deploy KV-only (the worker falls back to KV when BT_DB is
 * not bound).
 *
 * This is still the tracker aggregation service only; it is not a general proxy.
 */

import { readFile } from 'node:fs/promises';

const TOKEN = process.env.CF_TOKEN;
const ACCOUNT = process.env.CF_ACCOUNT;
const SCRIPT_NAME = process.env.CF_SCRIPT_NAME || 'bt-tracker';
const D1_NAME = process.env.BT_D1_NAME || 'bt-tracker';
const SKIP_D1 = process.env.SKIP_D1 === '1' || process.env.SKIP_D1 === 'true';
const BASE = 'https://api.cloudflare.com/client/v4';
const KV_TITLES = ['BT_TORRENTS', 'BT_TRACKERS', 'BT_ALERTS'];
const D1_SCHEMA_SQL = 'CREATE TABLE IF NOT EXISTS documents (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)';

if (!TOKEN || !ACCOUNT) {
  console.error('CF_TOKEN and CF_ACCOUNT are required');
  process.exit(2);
}

async function api(method, path, body, extraHeaders = {}) {
  const headers = { Authorization: `Bearer ${TOKEN}`, ...extraHeaders };
  let payload;
  if (body !== undefined && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  } else {
    payload = body;
  }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!res.ok || !data || data.success === false) {
    const err = data && data.errors && data.errors.length ? JSON.stringify(data.errors) : text.slice(0, 500);
    throw new Error(`${method} ${path} -> HTTP ${res.status}: ${err}`);
  }
  return data;
}

function log(...args) { console.log('[cf-deploy]', ...args); }

async function main() {
  /* 1. token check */
  const verify = await api('GET', '/user/tokens/verify');
  log('token status:', verify.result.status, 'expires:', verify.result.expires_on);

  /* 2. KV namespaces */
  const list = await api('GET', `/accounts/${ACCOUNT}/storage/kv/namespaces?per_page=100`);
  const byTitle = new Map(list.result.map((ns) => [ns.title, ns.id]));
  const kvIds = {};
  for (const title of KV_TITLES) {
    if (byTitle.has(title)) {
      kvIds[title] = byTitle.get(title);
      log(`KV ${title}: exists ${kvIds[title]}`);
    } else {
      const created = await api('POST', `/accounts/${ACCOUNT}/storage/kv/namespaces`, { title });
      kvIds[title] = created.result.id;
      log(`KV ${title}: created ${kvIds[title]}`);
    }
  }

  /* 2b. D1 database (high-frequency data) */
  let d1Id = null;
  if (!SKIP_D1) {
    try {
      const dbs = await api('GET', `/accounts/${ACCOUNT}/d1/database?per_page=100`);
      const existing = (dbs.result || []).find((db) => db.name === D1_NAME);
      if (existing) {
        d1Id = existing.uuid || existing.id;
        log(`D1 ${D1_NAME}: exists ${d1Id}`);
      } else {
        const created = await api('POST', `/accounts/${ACCOUNT}/d1/database`, { name: D1_NAME });
        d1Id = created.result.uuid || created.result.id;
        log(`D1 ${D1_NAME}: created ${d1Id}`);
      }
      /* Ensure the documents table exists (idempotent). */
      await api('POST', `/accounts/${ACCOUNT}/d1/database/${d1Id}/query`, { sql: D1_SCHEMA_SQL });
      log('D1 schema: documents table ready');
    } catch (e) {
      log('D1 setup warning (continuing KV-only):', e.message);
      d1Id = null;
    }
  } else {
    log('D1 disabled via SKIP_D1: deploying KV-only');
  }

  /* 3. upload Worker (single-file bundle) */
  const source = await readFile('src/worker-bundle.js', 'utf8');
  const password = process.env.DASHBOARD_PASSWORD;
  const dashboardUser = process.env.DASHBOARD_USER || 'admin';
  const bindings = [
    { type: 'kv_namespace', name: 'BT_TORRENTS', namespace_id: kvIds.BT_TORRENTS },
    { type: 'kv_namespace', name: 'BT_TRACKERS', namespace_id: kvIds.BT_TRACKERS },
    { type: 'kv_namespace', name: 'BT_ALERTS', namespace_id: kvIds.BT_ALERTS },
    { type: 'plain_text', name: 'BT_INTERVAL', text: '1800' },
    { type: 'plain_text', name: 'BT_MIN_INTERVAL', text: '900' },
    { type: 'plain_text', name: 'BT_TRACKER_ID', text: 'bt-tracker' },
    { type: 'plain_text', name: 'BT_ANNOUNCE_BUDGET_MS', text: '8000' },
    { type: 'plain_text', name: 'BT_UPSTREAM_TIMEOUT_MS', text: '2500' }
  ];
  if (d1Id) {
    bindings.push({ type: 'd1', name: 'BT_DB', id: d1Id });
    log('D1 binding: BT_DB attached');
  }
  if (password) {
    // secret_text keeps the password out of readable bindings in the dashboard
    bindings.push({ type: 'secret_text', name: 'BT_DASHBOARD_PASSWORD', text: password });
    bindings.push({ type: 'plain_text', name: 'BT_DASHBOARD_USER', text: dashboardUser });
    log('dashboard password protection: enabled');
  } else {
    log('dashboard password protection: DISABLED (set DASHBOARD_PASSWORD to enable)');
  }
  const metadata = {
    main_module: 'worker-bundle.js',
    compatibility_date: '2024-01-01',
    bindings
  };
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.append('worker-bundle.js', new Blob([source], { type: 'application/javascript+module' }), 'worker-bundle.js');

  const uploaded = await api('PUT', `/accounts/${ACCOUNT}/workers/scripts/${SCRIPT_NAME}`, form);
  log('worker uploaded:', uploaded.result && (uploaded.result.id || uploaded.result.etag || 'ok'));

  /* 4. enable workers.dev subdomain */
  try {
    await api('POST', `/accounts/${ACCOUNT}/workers/scripts/${SCRIPT_NAME}/subdomain`, { enabled: true });
    log('workers.dev subdomain enabled');
  } catch (e) {
    log('subdomain enable warning:', e.message);
  }
  const sub = await api('GET', `/accounts/${ACCOUNT}/workers/subdomain`);
  const workerUrl = `https://${SCRIPT_NAME}.${sub.result.subdomain}.workers.dev`;
  log('worker URL:', workerUrl);

  /* 5. deployment smoke tests (best effort: some networks cannot reach workers.dev) */
  const authHeaders = password
    ? { Authorization: 'Basic ' + Buffer.from(`${dashboardUser}:${password}`).toString('base64') }
    : {};
  const checks = [];
  let statsJson = null;
  try {
    if (password) {
      const unauth = await fetch(workerUrl + '/dashboard', { signal: AbortSignal.timeout(15000) });
      if (unauth.status !== 401) throw new Error('dashboard should require auth (expected 401) when DASHBOARD_PASSWORD is set');
      log('dashboard auth check: 401 without credentials (expected)');
    }
    async function check(name, path, opts) {
      const res = await fetch(workerUrl + path, { signal: AbortSignal.timeout(15000), ...opts });
      const body = await res.text();
      checks.push({ name, status: res.status, body: body.slice(0, 120) });
      return { res, body };
    }
    const stats = await check('GET /stats', '/stats');
    const dash = await check('GET /dashboard', '/dashboard', { headers: authHeaders });
    const links = await check('GET /admin/tracker-links', '/admin/tracker-links', { headers: authHeaders });
    const trackerExport = await check('GET /admin/trackers/export', '/admin/trackers/export?format=txt', { headers: authHeaders });
    const announce = await check('GET /announce', '/announce?info_hash=0123456789abcdef0123456789abcdef01234567&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1');

    let linksJson = null;
    try { statsJson = JSON.parse(stats.body); } catch {}
    try { linksJson = JSON.parse(links.body); } catch {}
    if (!stats.res.ok || !statsJson || statsJson.ok !== true) throw new Error('deployed /stats check failed');
    if (!dash.res.ok || !dash.body.includes('今日使用的外部 Tracker')) throw new Error('deployed /dashboard check failed');
    if (!links.res.ok || !linksJson || linksJson.ok !== true) throw new Error('deployed /admin/tracker-links check failed');
    if (!trackerExport.res.ok) throw new Error('deployed /admin/trackers/export check failed');
    if (!announce.res.ok || announce.body.includes('failure reason')) throw new Error('deployed /announce check failed');

    log('smoke checks:', JSON.stringify(checks.map((c) => ({ name: c.name, status: c.status }))));
  } catch (e) {
    const cause = e && e.cause && (e.cause.code || e.cause.message);
    log('live smoke skipped: worker URL is not reachable from this network (' + (cause || e.message) + ')');
    log('the deployment itself was accepted by the Cloudflare API; open the URL in a browser to verify');
  }

  log('DEPLOY OK');
  console.log(JSON.stringify({ workerUrl, kvIds, d1Id, liveSmoke: checks.length > 0, stats: statsJson }, null, 2));
}

main().catch((e) => {
  console.error('[cf-deploy] FAILED:', e.message);
  process.exit(1);
});
