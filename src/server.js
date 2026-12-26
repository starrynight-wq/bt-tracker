import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FileStore } from './file-store.js';
import { Tracker } from './tracker.js';
import { createNodeAdapter } from './adapters/node.js';
import { getDashboardAuth, authenticateHeader, dashboardUnauthorized } from './auth.js';

const PORT = Number(process.env.PORT || 3000);
const INTERVAL = Number(process.env.TRACKER_INTERVAL || 1800);
const MIN_INTERVAL = Number(process.env.TRACKER_MIN_INTERVAL || 900);
const TRACKER_ID = process.env.TRACKER_ID || 'bt-tracker';
const ANNOUNCE_BUDGET_MS = Number(process.env.TRACKER_ANNOUNCE_BUDGET_MS || 8000);
const UPSTREAM_CONCURRENCY = Number(process.env.TRACKER_UPSTREAM_CONCURRENCY || 24);
const UPSTREAM_TIMEOUT_MS = Number(process.env.TRACKER_UPSTREAM_TIMEOUT_MS || 3000);
const DASHBOARD_AUTH = getDashboardAuth(process.env);

const store = new FileStore({
  torrentsPath: process.env.TORRENTS_PATH,
  trackersPath: process.env.TRACKERS_PATH,
  alertsPath: process.env.ALERTS_PATH
});

const tracker = new Tracker({
  store,
  interval: INTERVAL,
  minInterval: MIN_INTERVAL,
  trackerId: TRACKER_ID,
  budgetMs: ANNOUNCE_BUDGET_MS,
  dailyPruneTieMaxFactor: process.env.BT_DAILY_PRUNE_TIE_MAX_FACTOR !== undefined
    ? Number(process.env.BT_DAILY_PRUNE_TIE_MAX_FACTOR)
    : undefined,
  /* Upstream aggregation adapter for Node/Replit (bounded concurrency,
   * per-request timeouts, udp:// skipped). Same tracker core as Workers. */
  adapter: createNodeAdapter({
    concurrency: UPSTREAM_CONCURRENCY,
    perRequestTimeoutMs: UPSTREAM_TIMEOUT_MS
  })
});

async function init() {
  await store.init();
}

const DASHBOARD_PATH = process.env.DASHBOARD_PATH || join(process.cwd(), 'public', 'dashboard.html');
let dashboardHtml = null;
async function loadDashboardHtml() {
  try {
    dashboardHtml = await readFile(DASHBOARD_PATH, 'utf8');
  } catch (e) {
    console.error('[tracker] failed to load dashboard.html', e);
  }
}

/*
 * Resolve the client's real IP.
 *
 * Peers must be announced with a routable address; storing 0.0.0.0 means the
 * peer is dropped from every response. When behind a reverse proxy/tunnel the
 * socket address is the proxy, so honour the usual forwarding headers first.
 */
function clientIpOf(req) {
  const forwarded = req.headers['cf-connecting-ip']
    || req.headers['x-real-ip']
    || (req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : '');
  if (forwarded) return String(forwarded).trim();
  const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '';
  if (socketIp.startsWith('::ffff:')) return socketIp.slice(7);
  return socketIp;
}

const server = createServer(async (req, res) => {
  // Node http server doesn't give a Request object; build a minimal one
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const method = req.method;

  // Collect body for admin endpoints
  let body = '';
  await new Promise((resolve, reject) => {
    req.on('data', chunk => { body += chunk; });
    req.on('end', resolve);
    req.on('error', reject);
  });

  const path = url.pathname;
  const query = {};
  for (const [k, v] of url.searchParams) query[k] = v;

  const send = (status, content, type = 'text/plain; charset=utf-8', extraHeaders = {}) => {
    res.writeHead(status, {
      'Content-Type': type,
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders
    });
    res.end(content);
  };

  try {
    // Dashboard HTML (optional password protection)
    if (path === '/dashboard' || path === '/dashboard/' || path === '/dashboard.html') {
      if (DASHBOARD_AUTH && !authenticateHeader(req.headers.authorization, DASHBOARD_AUTH)) {
        send(401, 'Authentication required', 'text/plain; charset=utf-8', {
          'WWW-Authenticate': 'Basic realm="bt-tracker dashboard", charset="UTF-8"',
          'Cache-Control': 'no-store'
        });
        return;
      }
      if (!dashboardHtml) return send(500, 'dashboard not loaded');
      send(200, dashboardHtml, 'text/html; charset=utf-8', { 'Cache-Control': 'no-store' });
      return;
    }

    // tracker announce/scrape/stats (public)
    if (path === '/announce' || path === '/scrape' || path === '/stats') {
      /* Request-driven tracker-list subscription refresh (no cron in Workers). */
      if (path === '/announce') {
        tracker.maybeSyncTrackers().catch(() => {});
        /* Lazy availability maintenance: expire cooldowns / delete stopped trackers. */
        tracker.maintainUpstreamHealth().catch(() => {});
      }
      /*
       * Daily priority checkpoint is run by tracker.handleRequest() below for
       * /announce, /scrape and /stats alike (idempotent once per day).
       */
      // Build a Request-like object for tracker.handleRequest
      const fakeReq = { url: url.toString() };
      const response = await tracker.handleRequest(fakeReq, {
        budgetMs: ANNOUNCE_BUDGET_MS,
        /* Real client IP (honouring a reverse proxy / tunnel in front). */
        clientIp: clientIpOf(req)
      });
      // Keep the body as raw bytes: announce responses are bencoded and may
      // contain arbitrary binary peer data (compact peers), so decoding to a
      // JS string would corrupt it.
      const payload = Buffer.from(await response.arrayBuffer());
      send(response.status, payload, response.headers.get('content-type') || 'text/plain');
      return;
    }

    // admin endpoints: protected together with the dashboard
    if (path.startsWith('/admin/') && DASHBOARD_AUTH && !authenticateHeader(req.headers.authorization, DASHBOARD_AUTH)) {
      send(401, 'Authentication required', 'text/plain; charset=utf-8', {
        'WWW-Authenticate': 'Basic realm="bt-tracker dashboard", charset="UTF-8"',
        'Cache-Control': 'no-store'
      });
      return;
    }

    // admin API (JSON)
    if (path === '/admin/trackers') {
      if (method === 'GET') {
        const r = await tracker.listTrackers();
        send(200, JSON.stringify(r), 'application/json');
      } else if (method === 'POST') {
        const d = body ? JSON.parse(body || '{}') : {};
        const r = await tracker.addTracker(d.url, d.enabled !== false, d.note);
        send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
      } else {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
      }
      return;
    }
    // batch import upstream trackers:
    //   { trackers: [url | {url,enabled,note}], merge? }
    //   { url: "https://.../trackers_best.txt", merge? }  (plain-text tracker list)
    //   { urls: ["https://...", ...], merge? }
    if (path === '/admin/trackers/import') {
      if (method !== 'POST') {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
        return;
      }
      let parsed;
      try { parsed = JSON.parse(body || '{}'); } catch {
        send(400, JSON.stringify({ ok: false, error: 'invalid json' }), 'application/json');
        return;
      }
      const merge = query.merge !== 'false' && !(parsed && parsed.merge === false);
      const sourceUrls = parsed && (Array.isArray(parsed.urls)
        ? parsed.urls
        : (typeof parsed.url === 'string' ? [parsed.url] : []));
      if (sourceUrls.length > 0) {
        const r = await tracker.importTrackersFromUrls(sourceUrls, { merge });
        send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
        return;
      }
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.trackers) ? parsed.trackers : null);
      if (!list) {
        send(400, JSON.stringify({ ok: false, error: 'invalid format: trackers or url required' }), 'application/json');
        return;
      }
      const r = await tracker.importTrackers(list, { merge });
      send(200, JSON.stringify(r), 'application/json');
      return;
    }

    // export tracker list: format=json (default) or format=txt (one URL per line)
    if (path === '/admin/trackers/export') {
      if (method !== 'GET') {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
        return;
      }
      if ((query.format || 'json') === 'txt') {
        const list = await tracker.getTrackerList({ includeDisabled: query.all === '1' || query.all === 'true' });
        send(200, list.text, 'text/plain; charset=utf-8', {
          'Content-Disposition': 'attachment; filename="trackers.txt"',
          'Cache-Control': 'no-store'
        });
        return;
      }
      const data = await tracker.exportTrackers();
      send(200, JSON.stringify(data), 'application/json; charset=utf-8', {
        'Content-Disposition': 'attachment; filename="trackers.json"',
        'Cache-Control': 'no-store'
      });
      return;
    }

    /*
     * Subscription routes MUST come before the /admin/trackers/<url> wildcard,
     * otherwise "sync" is treated as a tracker URL.
     */
    if (path === '/admin/trackers/sync') {
      if (method === 'GET') {
        send(200, JSON.stringify(await tracker.getSyncConfig()), 'application/json');
      } else if (method === 'POST' || method === 'PATCH') {
        const d = body ? JSON.parse(body || '{}') : {};
        const r = await tracker.setSyncConfig(d);
        send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
      } else if (method === 'DELETE') {
        const r = await tracker.setSyncConfig({ enabled: false, urls: [] });
        send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
      } else {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
      }
      return;
    }
    if (path === '/admin/trackers/sync/refresh') {
      if (method !== 'POST') {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
        return;
      }
      const r = await tracker.refreshSyncNow();
      send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
      return;
    }

    const m = path.match(/^\/admin\/trackers\/(.+)$/);
    if (m) {
      const url2 = decodeURIComponent(m[1]);
      if (method === 'DELETE') {
        const r = await tracker.removeTracker(url2);
        send(200, JSON.stringify(r), 'application/json');
      } else if (method === 'PATCH') {
        const d = body ? JSON.parse(body || '{}') : {};
        const r = await tracker.setTracker(url2, { enabled: d.enabled, note: d.note, priority: d.priority });
        send(200, JSON.stringify(r), 'application/json');
      } else {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
      }
      return;
    }

    // admin alerts API
    if (path === '/admin/alerts') {
      if (method === 'GET') {
        const r = await tracker.listAlerts();
        send(200, JSON.stringify(r), 'application/json');
      } else if (method === 'POST') {
        const d = body ? JSON.parse(body || '{}') : {};
        const r = await tracker.addAlert(d);
        send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
      } else {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
      }
      return;
    }
    const m2 = path.match(/^\/admin\/alerts\/(.+)$/);
    if (m2) {
      const id = decodeURIComponent(m2[1]);
      if (method === 'DELETE') {
        const r = await tracker.deleteAlert(id);
        send(200, JSON.stringify(r), 'application/json');
      } else if (method === 'PATCH') {
        const d = body ? JSON.parse(body || '{}') : {};
        const r = await tracker.updateAlert(id, d);
        send(200, JSON.stringify(r), 'application/json');
      } else {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
      }
      return;
    }
    if (path === '/admin/export') {
      const r = await tracker.exportTorrents();
      send(200, JSON.stringify(r.data), 'application/json');
      return;
    }
    if (path === '/admin/import') {
      if (method !== 'POST') {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
        return;
      }
      let data;
      try { data = JSON.parse(body || '{}'); } catch { send(400, JSON.stringify({ ok: false, error: 'invalid json' }), 'application/json'); return; }
      const merge = query.merge !== 'false';
      const r = await tracker.importTorrents(data, { merge });
      send(200, JSON.stringify(r), 'application/json');
      return;
    }

    if (path === '/admin/tracker-links') {
      const includeDisabled = query.enabled === 'all';
      const r = await tracker.getTrackerLinks({ includeDisabled, date: query.date || null });
      send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
      return;
    }

    // live upstream connectivity probe (diagnostics)
    if (path === '/admin/upstreams/probe') {
      if (method !== 'GET') {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
        return;
      }
      const r = await tracker.probeUpstreams({ limit: query.limit });
      send(r.ok ? 200 : 400, JSON.stringify(r), 'application/json');
      return;
    }

    // upstream availability state (health rules) + manual maintenance
    if (path === '/admin/upstreams/health') {
      if (method === 'GET') {
        send(200, JSON.stringify(await tracker.getUpstreamHealth()), 'application/json');
      } else if (method === 'POST') {
        send(200, JSON.stringify(await tracker.maintainUpstreamHealth()), 'application/json');
      } else {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
      }
      return;
    }
    if (path === '/admin/upstreams/priorities/reset') {
      if (method !== 'POST') {
        send(405, JSON.stringify({ ok: false, error: 'method not allowed' }), 'application/json');
        return;
      }
      send(200, JSON.stringify(await tracker.resetPriorities()), 'application/json');
      return;
    }

    send(404, 'not found');
  } catch (e) {
    console.error('[tracker] request error', e);
    send(500, 'internal error');
  }
});

init().then(async () => {
  await loadDashboardHtml();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[tracker] listening on http://0.0.0.0:${PORT}`);
  });
}).catch(err => {
  console.error('[tracker] init failed', err);
  process.exit(1);
});
