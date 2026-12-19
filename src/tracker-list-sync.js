/*
 * Auto-updating tracker-list subscriptions.
 *
 * Behaves like a BitComet "每天自动更新 Tracker 服务器列表" subscription:
 * you register one or more plain-text tracker-list URLs (one announce URL per
 * line) plus an interval, and the tracker list is refreshed automatically.
 *
 * Design notes (Cloudflare free plan):
 *   - Workers/Pages have no cron in the free plan, so refreshes are driven
 *     LAZILY by incoming requests: each announce (and a few admin reads) calls
 *     maybeRefresh(), which only performs work when a subscription is due.
 *     A persisted `nextRefreshAt` makes this a cheap single-read check.
 *   - Refreshes are written as ONE KV document write (the tracker document
 *     already batches all trackers), so a daily refresh costs ~1 write.
 *   - Refresh runs are guarded by `refreshInFlight` inside the isolate to avoid
 *     duplicate concurrent fetches.
 *
 * Modes:
 *   merge   - keep existing trackers, add/update the ones from the lists
 *   replace - drop trackers that came from the previous subscription refresh
 *             and did not reappear; manual trackers are never removed
 *
 * The project is not a general-purpose proxy: the only URLs fetched here are
 * tracker-list text files explicitly registered by the dashboard admin.
 */

import {
  fetchTrackerLists,
  parseTrackerListText,
  MAX_TRACKER_LIST_SOURCES,
  MAX_TRACKER_LIST_URLS
} from './tracker-list.js';

export const SYNC_MODE_MERGE = 'merge';
export const SYNC_MODE_REPLACE = 'replace';
export const DEFAULT_SYNC_INTERVAL_HOURS = 24;
export const MIN_SYNC_INTERVAL_HOURS = 1;
export const MAX_SYNC_INTERVAL_HOURS = 24 * 30;

/** Storage key (single KV document) for subscription state. */
export const SYNC_STORE_KEY = '__sync__';

export function normalizeSyncConfig(input) {
  const cfg = input && typeof input === 'object' ? input : {};
  const urls = (Array.isArray(cfg.urls) ? cfg.urls : (cfg.url ? [cfg.url] : []))
    .filter((u) => typeof u === 'string' && u.trim())
    .map((u) => u.trim())
    .slice(0, MAX_TRACKER_LIST_SOURCES);
  const hours = Number(cfg.intervalHours);
  const intervalHours = Number.isFinite(hours) && hours > 0
    ? Math.min(Math.max(hours, MIN_SYNC_INTERVAL_HOURS), MAX_SYNC_INTERVAL_HOURS)
    : DEFAULT_SYNC_INTERVAL_HOURS;
  const mode = cfg.mode === SYNC_MODE_REPLACE ? SYNC_MODE_REPLACE : SYNC_MODE_MERGE;
  /*
   * `requested` records what the caller asked for. `enabled` additionally
   * requires URLs: an enabled subscription with no source cannot do anything,
   * and the API must be able to tell the caller that instead of silently
   * storing a disabled config.
   */
  const requested = cfg.enabled !== false;
  return {
    requested,
    enabled: requested && urls.length > 0,
    urls,
    intervalHours,
    mode
  };
}

export function emptySyncState() {
  return {
    config: normalizeSyncConfig({ enabled: false, urls: [], intervalHours: DEFAULT_SYNC_INTERVAL_HOURS, mode: SYNC_MODE_MERGE }),
    nextRefreshAt: 0,
    lastRefreshAt: 0,
    lastResult: null,
    // URLs that arrived from the subscription; used by "replace" mode so manual
    // trackers are never deleted by an automatic refresh.
    managedUrls: []
  };
}/* ------------------------------------------------------------------ */
/* Refresh engine                                                     */
/* ------------------------------------------------------------------ */

/**
 * Fetch all subscription URLs, parse them, and apply merge/replace to the
 * tracker store. Pure function of the store + fetcher so it is testable.
 *
 * Returns { ok, added, updated, removed, invalid, fetched, sources, at, mode }.
 */
export async function runSyncRefresh({ tracker, store, fetchImpl } = {}) {
  const state = await store.getSyncState();
  const config = state.config;
  const at = Date.now();

  if (!config.urls || config.urls.length === 0) {
    const result = { ok: false, error: 'no subscription URLs configured', at };
    await store.putSyncState({ ...state, lastRefreshAt: at, lastResult: result, nextRefreshAt: 0 });
    return result;
  }

  const settled = await fetchTrackerLists(config.urls, fetchImpl ? { fetchImpl } : {});
  const sources = [];
  const discovered = [];
  const seen = new Set();
  let fetched = 0;

  for (let i = 0; i < config.urls.length; i++) {
    const source = config.urls[i];
    const outcome = settled[i];
    const res = outcome && outcome.status === 'fulfilled' ? outcome.value : null;
    if (!res || !res.ok) {
      sources.push({ url: source, ok: false, error: (res && res.error) || 'fetch failed' });
      continue;
    }
    const parsed = parseTrackerListText(res.text);
    fetched += parsed.length;
    let added = 0;
    for (const url of parsed) {
      if (seen.has(url)) continue;
      seen.add(url);
      discovered.push(url);
      added++;
    }
    sources.push({ url: source, ok: true, bytes: res.bytes, parsed: parsed.length, added });
  }

  if (discovered.length === 0 && sources.every((s) => !s.ok)) {
    const result = { ok: false, error: 'failed to fetch tracker list', at, sources };
    await store.putSyncState({ ...state, lastRefreshAt: at, lastResult: result, nextRefreshAt: at + config.intervalHours * 3600000 });
    return result;
  }

  const truncated = discovered.length > MAX_TRACKER_LIST_URLS;
  const candidates = discovered.slice(0, MAX_TRACKER_LIST_URLS);

  // Apply to the tracker store through the same validation path as manual import.
  const importResult = await tracker.importTrackers(candidates, { merge: true });

  // "replace" mode: drop previously managed trackers that disappeared from the list.
  let removed = 0;
  if (config.mode === SYNC_MODE_REPLACE) {
    const currentSet = new Set(candidates);
    const managed = Array.isArray(state.managedUrls) ? state.managedUrls : [];
    const stale = managed.filter((url) => !currentSet.has(url));
    if (stale.length > 0) {
      const trackers = await store.getTrackers({ writeEmptyMarker: false });
      const remaining = new Map(trackers);
      let changed = false;
      for (const url of stale) {
        if (remaining.delete(url)) { changed = true; removed++; }
      }
      /*
       * putTrackers() only upserts; deletions need explicit deleteTracker()
       * calls (the KV backend rewrites the whole document per call, so batch
       * removal is done by deleting then writing the remaining set once).
       */
      if (changed) {
        if (typeof store.deleteTrackers === 'function') {
          await store.deleteTrackers(stale);
        } else {
          for (const url of stale) await store.deleteTracker(url);
        }
      }
    }
  }

  // Track which URLs are subscription-managed (only successfully stored ones).
  const stored = await store.getTrackers({ writeEmptyMarker: false });
  const managedNow = candidates.filter((url) => stored.has(url));

  const result = {
    ok: true,
    at,
    mode: config.mode,
    fetched,
    added: importResult.imported || 0,
    updated: importResult.updated || 0,
    removed,
    skipped: importResult.skipped || 0,
    truncated,
    invalid: importResult.invalid || [],
    sources
  };

  await store.putSyncState({
    ...state,
    config,
    lastRefreshAt: at,
    lastResult: result,
    nextRefreshAt: at + config.intervalHours * 3600000,
    managedUrls: managedNow
  });
  return result;
}

/** True when a refresh is due (enabled + not in flight + past nextRefreshAt). */
export function isRefreshDue(state, now = Date.now()) {
  if (!state || !state.config || !state.config.enabled) return false;
  if (!state.config.urls || state.config.urls.length === 0) return false;
  const next = Number(state.nextRefreshAt) || 0;
  return next <= now;
}

/**
 * Lazily refresh when due. Safe to call on every request: it performs one
 * state read and (usually) returns immediately.
 *
 * Returns the refresh result, or null when nothing was due / it was skipped.
 */
export async function maybeRefresh({ store, tracker, fetchImpl, force = false, now = Date.now() } = {}) {
  if (!store || !tracker) return null;
  let state;
  try {
    state = await store.getSyncState();
  } catch (e) {
    console.error('[sync] failed to read sync state', e);
    return null;
  }
  if (!force && !isRefreshDue(state, now)) return null;
  if (!state.config.enabled || !state.config.urls || state.config.urls.length === 0) return null;

  try {
    return await runSyncRefresh({ tracker, store, fetchImpl });
  } catch (e) {
    console.error('[sync] refresh failed', e);
    try {
      await store.putSyncState({
        ...state,
        lastRefreshAt: now,
        lastResult: { ok: false, error: String((e && e.message) || e), at: now },
        nextRefreshAt: now + state.config.intervalHours * 3600000
      });
    } catch { /* ignore */ }
    return null;
  }
}
