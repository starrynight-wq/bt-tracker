/*
 * Cloudflare Workers entry point for bt-tracker.
 *
 * Deploy with the CLI:
 *   wrangler deploy            (see wrangler.toml)
 *
 * This module is also reused by ./functions/[[path]].js for Cloudflare Pages
 * Functions, and it is the source used to generate ./worker-bundle.js (the
 * single-file variant for pasting into the Cloudflare dashboard).
 *
 * Runtime configuration comes from Worker/Pages bindings (env):
 *   BT_TORRENTS, BT_TRACKERS, BT_ALERTS  - KV namespaces
 *   BT_INTERVAL                          - announce interval seconds (default 1800)
 *   BT_MIN_INTERVAL                      - minimum announce interval (default 900)
 *   BT_TRACKER_ID                        - tracker id string
 *   BT_ANNOUNCE_BUDGET_MS                - upstream aggregation budget (default 8000)
 *   BT_UPSTREAM_TIMEOUT_MS               - per-upstream fetch timeout (default 2500)
 *   BT_DASHBOARD_PASSWORD                - optional; enables HTTP Basic auth for /dashboard and /admin/*
 *   BT_DASHBOARD_USER                    - optional basic-auth username (default admin)
 *
 * Upstream aggregation uses the Cloudflare adapter (src/adapters/cloudflare.js),
 * which enforces the free-plan subrequest/connection limits and never touches
 * udp:// trackers. This project is not a general-purpose proxy: it only
 * aggregates BitTorrent tracker announce responses.
 */

import { KvStore } from './store.js';
import { D1Store } from './d1-store.js';
import { Tracker } from './tracker.js';
import { createCloudflareAdapter } from './adapters/cloudflare.js';
import { getDashboardAuth, checkDashboardAuth, dashboardUnauthorized } from './auth.js';
import { DASHBOARD_HTML } from './dashboard-html.js';

const ENV_DEFAULT_INTERVAL = 1800;
const ENV_DEFAULT_MIN_INTERVAL = 900;
const ENV_DEFAULT_TRACKER_ID = 'bt-tracker';
const ENV_DEFAULT_BUDGET_MS = 8000;
const ENV_DEFAULT_UPSTREAM_TIMEOUT_MS = 2500;

/*
 * Storage backend selection:
 *   BT_DB (D1 binding) present -> D1 for the high-frequency data
 *   (torrents, peers, tracker usage/priority/health, alerts, subscription),
 *   which keeps KV's per-key write quota out of the announce hot path.
 *   Otherwise the legacy KV namespaces are used.
 */
function makeStore(env) {
  if (env && env.BT_DB && typeof env.BT_DB.prepare === 'function') {
    return new D1Store({ db: env.BT_DB });
  }
  return new KvStore({
    torrentsNamespace: env && env.BT_TORRENTS,
    trackersNamespace: env && env.BT_TRACKERS,
    alertsNamespace: env && env.BT_ALERTS
  });
}

/*
 * One-time KV -> D1 migration.
 *
 * Upgrading an existing deployment to D1 must not lose the imported tracker
 * list / alerts / subscription. On the first request after the D1 binding is
 * added, copy the low-volume configuration documents from KV and record a
 * marker so this runs exactly once. Torrents (peer state) are intentionally not
 * migrated: clients re-announce, so peers repopulate within one interval.
 */
let kvMigrationPromises = null; // WeakMap<D1 binding, Promise> once per isolate
async function migrateKvToD1Once(store, env) {
  if (!store || store.kind !== 'd1') return;
  if (!env || !env.BT_TRACKERS) return;
  if (!kvMigrationPromises) kvMigrationPromises = new WeakMap();
  if (kvMigrationPromises.has(env.BT_DB)) return kvMigrationPromises.get(env.BT_DB);

  const promise = (async () => {
    try {
      const done = await store.getMeta('kv-migrated');
      if (done) return;

      const kv = new KvStore({
        torrentsNamespace: env.BT_TORRENTS,
        trackersNamespace: env.BT_TRACKERS,
        alertsNamespace: env.BT_ALERTS
      });

      const [trackers, alerts, sync] = await Promise.all([
        kv.getTrackers({ writeEmptyMarker: false }),
        kv.getAlerts(),
        kv.getSyncState()
      ]);

      if (trackers.size > 0) await store.putTrackers(trackers);
      if (alerts.size > 0) {
        const updates = new Map(alerts);
        for (const [id, cfg] of updates) await store.putAlert(id, cfg);
      }
      if (sync) await store.putSyncState(sync);

      await store.setMeta('kv-migrated', {
        at: Date.now(),
        trackers: trackers.size,
        alerts: alerts.size,
        sync: !!sync
      });
      console.log(`[tracker] migrated ${trackers.size} tracker(s) from KV to D1`);
    } catch (e) {
      // Never block requests on a failed migration; retry on a later request.
      kvMigrationPromises.delete(env.BT_DB);
      console.error('[tracker] KV -> D1 migration failed (will retry)', e && (e.message || e));
    }
  })();
  kvMigrationPromises.set(env.BT_DB, promise);
  return promise;
}

export default {
  async fetch(request, env) {
    env = env || {};
    const store = makeStore(env);
    /* D1 needs its table created once per isolate; a no-op for KV. */
    if (typeof store.ensureSchema === 'function') await store.ensureSchema();
    await migrateKvToD1Once(store, env);
    const budgetMs = Number(env.BT_ANNOUNCE_BUDGET_MS || ENV_DEFAULT_BUDGET_MS);
    const tracker = new Tracker({
      store,
      interval: Number(env.BT_INTERVAL || ENV_DEFAULT_INTERVAL),
      minInterval: Number(env.BT_MIN_INTERVAL || ENV_DEFAULT_MIN_INTERVAL),
      trackerId: env.BT_TRACKER_ID || ENV_DEFAULT_TRACKER_ID,
      budgetMs,
      dailyPruneTieMaxFactor: env.BT_DAILY_PRUNE_TIE_MAX_FACTOR !== undefined
        ? Number(env.BT_DAILY_PRUNE_TIE_MAX_FACTOR)
        : undefined,
      adapter: createCloudflareAdapter({
        perRequestTimeoutMs: Number(env.BT_UPSTREAM_TIMEOUT_MS || ENV_DEFAULT_UPSTREAM_TIMEOUT_MS)
      })
    });

    const url = new URL(request.url);
    const path = url.pathname;
    const authConfig = getDashboardAuth(env);

    // Dashboard (HTML is generated from public/dashboard.html)
    if (path === '/') {
      return Response.redirect(new URL('/dashboard', url).toString(), 302);
    }
    if (path === '/dashboard' || path === '/dashboard/' || path === '/dashboard.html') {
      if (!checkDashboardAuth(request, authConfig)) return dashboardUnauthorized();
      /* First request of a day may well be the dashboard: run the daily prune. */
      try { await tracker.runDailyPriorityPrune(); } catch (e) { console.error('[tracker] daily priority prune failed', e); }
      return new Response(DASHBOARD_HTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }

    // tracker endpoints (public: BitTorrent clients must not need the password)
    if (path === '/announce' || path === '/scrape' || path === '/stats') {
      /*
       * Tracker-list subscription: Cloudflare free plan has no cron, so refresh
       * lazily from incoming requests. This is a single KV read unless the
       * subscription is actually due.
       */
      if (path === '/announce') {
        tracker.maybeSyncTrackers().catch(() => {});
        /* Lazy availability maintenance: expire cooldowns / delete stopped trackers. */
        tracker.maintainUpstreamHealth().catch(() => {});
      }
      /* handleRequest() runs the daily 5% priority prune before dispatching. */
      return tracker.handleRequest(request, {
        budgetMs,
        /*
         * Cloudflare terminates TCP, so the client's real address is only in
         * these headers. Without it every peer would be keyed as 0.0.0.0 and
         * filtered out of the peer list, leaving clients with zero peers.
         */
        clientIp: request.headers.get('cf-connecting-ip') || ''
      });
    }

    // admin endpoints: protected together with the dashboard
    if (path.startsWith('/admin/')) {
      if (!checkDashboardAuth(request, authConfig)) return dashboardUnauthorized();
      return adminHandler(request, tracker, url);
    }

    // Static assets (Cloudflare Pages advanced mode exposes env.ASSETS)
    if (env.ASSETS && typeof env.ASSETS.fetch === 'function') {
      return env.ASSETS.fetch(request);
    }

    return new Response('not found', { status: 404 });
  }
};

async function adminHandler(request, tracker, url) {
  const path = url.pathname;
  const method = request.method;
  const query = {};
  for (const [k, v] of url.searchParams) query[k] = v;

  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' }
    });

  let body = null;
  if (method === 'POST' || method === 'PATCH') {
    try { body = await request.json(); } catch { body = null; }
  }

  try {
    /*
     * Daily priority checkpoint: the first request of each day (public or
     * admin, announce or dashboard poll) runs the 5% prune. Idempotent per day
     * via the persisted priority-daily marker, so this is a single cheap meta
     * read on every other request.
     */
    try {
      await tracker.runDailyPriorityPrune();
    } catch (e) {
      console.error('[tracker] daily priority prune failed', e);
    }

    if (path === '/admin/trackers') {
      if (method === 'GET') return json(await tracker.listTrackers());
      if (method === 'POST') return json(await tracker.addTracker(body && body.url, body && body.enabled !== false, body && body.note));
      return json({ ok: false, error: 'method not allowed' }, 405);
    }

    // batch import upstream trackers:
    //   { trackers: [url | {url,enabled,note}], merge? }
    //   { url: "https://.../trackers_best.txt", merge? }  (plain-text tracker list)
    //   { urls: ["https://...", ...], merge? }
    if (path === '/admin/trackers/import') {
      if (method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
      const merge = query.merge !== 'false' && !(body && body.merge === false);
      const sourceUrls = body && (Array.isArray(body.urls)
        ? body.urls
        : (typeof body.url === 'string' ? [body.url] : []));
      if (sourceUrls.length > 0) {
        const r = await tracker.importTrackersFromUrls(sourceUrls, { merge });
        return json(r, r.ok ? 200 : 400);
      }
      const list = Array.isArray(body) ? body : (body && Array.isArray(body.trackers) ? body.trackers : null);
      if (!list) return json({ ok: false, error: 'invalid format: trackers or url required' }, 400);
      return json(await tracker.importTrackers(list, { merge }));
    }

    // export tracker list: format=json (default) or format=txt (one URL per line)
    if (path === '/admin/trackers/export') {
      if (method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405);
      if ((query.format || 'json') === 'txt') {
        const list = await tracker.getTrackerList({ includeDisabled: query.all === '1' || query.all === 'true' });
        return new Response(list.text, {
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': 'attachment; filename="trackers.txt"',
            'Cache-Control': 'no-store'
          }
        });
      }
      const data = await tracker.exportTrackers();
      return new Response(JSON.stringify(data), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="trackers.json"',
          'Cache-Control': 'no-store'
        }
      });
    }

    /*
     * Subscription + probe routes MUST come before the /admin/trackers/<url>
     * wildcard below, otherwise "sync" / "probe" are treated as tracker URLs.
     */
    if (path === '/admin/trackers/sync') {
      if (method === 'GET') return json(await tracker.getSyncConfig());
      if (method === 'POST' || method === 'PATCH') {
        const r = await tracker.setSyncConfig(body || {});
        return json(r, r.ok ? 200 : 400);
      }
      if (method === 'DELETE') {
        const r = await tracker.setSyncConfig({ enabled: false, urls: [] });
        return json(r, r.ok ? 200 : 400);
      }
      return json({ ok: false, error: 'method not allowed' }, 405);
    }
    if (path === '/admin/trackers/sync/refresh') {
      if (method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
      const r = await tracker.refreshSyncNow();
      return json(r, r.ok ? 200 : 400);
    }
    if (path === '/admin/upstreams/probe') {
      if (method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405);
      const r = await tracker.probeUpstreams({ limit: query.limit });
      return json(r, r.ok ? 200 : 400);
    }

    // upstream availability state (health rules) + manual maintenance
    if (path === '/admin/upstreams/health') {
      if (method === 'GET') return json(await tracker.getUpstreamHealth());
      if (method === 'POST') return json(await tracker.maintainUpstreamHealth());
      return json({ ok: false, error: 'method not allowed' }, 405);
    }
    if (path === '/admin/upstreams/priorities/reset') {
      if (method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
      return json(await tracker.resetPriorities());
    }

    const m = path.match(/^\/admin\/trackers\/(.+)$/);
    if (m) {
      const targetUrl = decodeURIComponent(m[1]);
      if (method === 'DELETE') return json(await tracker.removeTracker(targetUrl));
      if (method === 'PATCH') return json(await tracker.setTracker(targetUrl, { enabled: body && body.enabled, note: body && body.note, priority: body && body.priority }));
      return json({ ok: false, error: 'method not allowed' }, 405);
    }
    // admin alerts API
    if (path === '/admin/alerts') {
      if (method === 'GET') return json(await tracker.listAlerts());
      if (method === 'POST') return json(await tracker.addAlert(body));
      return json({ ok: false, error: 'method not allowed' }, 405);
    }
    const m2 = path.match(/^\/admin\/alerts\/(.+)$/);
    if (m2) {
      const id = decodeURIComponent(m2[1]);
      if (method === 'DELETE') return json(await tracker.deleteAlert(id));
      if (method === 'PATCH') return json(await tracker.updateAlert(id, body));
      return json({ ok: false, error: 'method not allowed' }, 405);
    }
    if (path === '/admin/export') {
      const r = await tracker.exportTorrents();
      return json(r.data);
    }
    if (path === '/admin/import') {
      if (method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
      const merge = query.merge !== 'false';
      const r = await tracker.importTorrents(body, { merge });
      return json(r);
    }
    // external tracker usage list (dashboard "today" view)
    if (path === '/admin/tracker-links') {
      if (method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405);
      const includeDisabled = query.enabled === 'all';
      const r = await tracker.getTrackerLinks({ includeDisabled, date: query.date || null });
      return json(r, r.ok ? 200 : 400);
    }

    return json({ ok: false, error: 'not found' }, 404);
  } catch (e) {
    console.error('[tracker] admin error', e);
    return json({ ok: false, error: 'internal error' }, 500);
  }
}
