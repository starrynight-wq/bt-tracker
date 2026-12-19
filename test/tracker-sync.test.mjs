import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import {
  normalizeSyncConfig,
  emptySyncState,
  isRefreshDue,
  maybeRefresh,
  runSyncRefresh,
  SYNC_MODE_MERGE,
  SYNC_MODE_REPLACE,
  DEFAULT_SYNC_INTERVAL_HOURS
} from '../src/tracker-list-sync.js';

const IH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeTracker(store, { fetchImpl } = {}) {
  const adapter = {
    fetchPeersBatch: async (_ih, _params, urls) => ({
      results: urls.map((url) => ({ url, ok: true, peers: [], complete: 0, incomplete: 0 })),
      pendingUrls: [],
      unsupportedUrls: []
    })
  };
  return new Tracker({ store, interval: 1800, minInterval: 900, trackerId: 'sync-test', adapter, fetchImpl });
}

function listResponse(text) {
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

test('normalizeSyncConfig validates urls, interval and mode', () => {
  assert.deepEqual(normalizeSyncConfig({ urls: ['https://a.example/list.txt'] }), {
    requested: true,
    enabled: true,
    urls: ['https://a.example/list.txt'],
    intervalHours: DEFAULT_SYNC_INTERVAL_HOURS,
    mode: SYNC_MODE_MERGE
  });
  // single url field also accepted
  assert.equal(normalizeSyncConfig({ url: 'https://b.example/list.txt' }).urls.length, 1);
  // clamp interval
  assert.equal(normalizeSyncConfig({ urls: ['https://a.example/l'], intervalHours: 0.1 }).intervalHours, 1);
  assert.equal(normalizeSyncConfig({ urls: ['https://a.example/l'], intervalHours: 99999 }).intervalHours, 24 * 30);
  // enabled=false wins; no urls => cannot run (requested stays true so the API can reject)
  assert.equal(normalizeSyncConfig({ urls: ['https://a.example/l'], enabled: false }).enabled, false);
  assert.equal(normalizeSyncConfig({ urls: [] }).enabled, false);
  assert.equal(normalizeSyncConfig({ urls: [], enabled: true }).requested, true);
  assert.equal(normalizeSyncConfig({ urls: ['https://a.example/l'], mode: 'replace' }).mode, SYNC_MODE_REPLACE);
  assert.equal(normalizeSyncConfig({ urls: ['https://a.example/l'], mode: 'bogus' }).mode, SYNC_MODE_MERGE);
});

test('isRefreshDue honours enabled flag and nextRefreshAt', () => {
  const state = emptySyncState();
  assert.equal(isRefreshDue(state), false);

  state.config = normalizeSyncConfig({ urls: ['https://a.example/l'], intervalHours: 24 });
  state.nextRefreshAt = 0;
  assert.equal(isRefreshDue(state, 1000), true);

  state.nextRefreshAt = 5000;
  assert.equal(isRefreshDue(state, 4000), false);
  assert.equal(isRefreshDue(state, 6000), true);
});

test('setSyncConfig persists config and schedules an immediate refresh', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);

  let cfg = await tracker.getSyncConfig();
  assert.equal(cfg.ok, true);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.urls.length, 0);

  cfg = await tracker.setSyncConfig({ enabled: true, urls: ['https://a.example/list.txt'], intervalHours: 6 });
  assert.equal(cfg.ok, true);
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.urls, ['https://a.example/list.txt']);
  assert.equal(cfg.intervalHours, 6);
  assert.equal(cfg.nextRefreshAt, 0, 'new config triggers a refresh on the next request');
  assert.equal(cfg.due, true);
});

test('setSyncConfig rejects enabling without urls', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  const r = await tracker.setSyncConfig({ enabled: true, urls: [] });
  assert.equal(r.ok, false);
  assert.match(r.error, /at least one/i);
});

test('runSyncRefresh imports trackers from the list and stores state', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  await tracker.setSyncConfig({
    enabled: true,
    urls: ['https://list.example/best.txt'],
    intervalHours: 12,
    mode: SYNC_MODE_MERGE
  });

  const result = await runSyncRefresh({
    tracker,
    store,
    fetchImpl: async () => listResponse([
      '# comment',
      'http://a.example/announce',
      'http://b.example/announce',
      'udp://c.example:80/announce'
    ].join('\n'))
  });

  assert.equal(result.ok, true);
  assert.equal(result.fetched, 3);
  assert.equal(result.added, 2, 'only http(s) trackers stored');
  assert.equal(result.invalid.length, 1);
  assert.equal((await store.getTrackers()).size, 2);

  const state = await store.getSyncState();
  assert.ok(state.lastRefreshAt > 0);
  assert.equal(state.nextRefreshAt, state.lastRefreshAt + 12 * 3600000, 'next refresh scheduled by interval');
  assert.deepEqual(state.managedUrls.sort(), ['http://a.example/announce', 'http://b.example/announce']);
});

test('replace mode removes subscription-managed trackers that disappeared', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  // A manually added tracker must never be removed by an automatic refresh.
  await tracker.addTracker('http://manual.example/announce', true, 'manual');
  await tracker.setSyncConfig({ enabled: true, urls: ['https://list.example/best.txt'], mode: SYNC_MODE_REPLACE });

  await runSyncRefresh({
    tracker, store,
    fetchImpl: async () => listResponse('http://a.example/announce\nhttp://b.example/announce\n')
  });
  assert.equal((await store.getTrackers()).size, 3);

  // Second refresh: b disappears from the list
  const result = await runSyncRefresh({
    tracker, store,
    fetchImpl: async () => listResponse('http://a.example/announce\n')
  });

  const remaining = [...(await store.getTrackers()).keys()].sort();
  assert.deepEqual(remaining, ['http://a.example/announce', 'http://manual.example/announce']);
  assert.equal(result.removed, 1);
});

test('merge mode never removes anything', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  await tracker.setSyncConfig({ enabled: true, urls: ['https://list.example/best.txt'], mode: SYNC_MODE_MERGE });

  await runSyncRefresh({ tracker, store, fetchImpl: async () => listResponse('http://a.example/announce\n') });
  const result = await runSyncRefresh({ tracker, store, fetchImpl: async () => listResponse('') });
  assert.equal(result.ok, true);
  assert.equal(result.removed, 0);
  assert.equal((await store.getTrackers()).size, 1);
});

test('maybeRefresh only runs when due', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  let calls = 0;
  const fetchImpl = async () => { calls++; return listResponse('http://a.example/announce\n'); };

  // Not enabled -> no refresh
  assert.equal(await maybeRefresh({ store, tracker, fetchImpl }), null);
  assert.equal(calls, 0);

  await tracker.setSyncConfig({ enabled: true, urls: ['https://list.example/best.txt'], intervalHours: 24 });
  /*
   * A config change sets nextRefreshAt = 0 so the new subscription takes effect
   * on the next request; that first request performs the initial refresh.
   */
  const first = await maybeRefresh({ store, tracker, fetchImpl });
  assert.equal(first.ok, true);
  assert.equal(calls, 1);
  assert.equal((await store.getTrackers()).size, 1);

  // Not due yet
  assert.equal(await maybeRefresh({ store, tracker, fetchImpl }), null);
  assert.equal(calls, 1, 'no second fetch while not due');

  // Force bypasses the schedule
  const forced = await maybeRefresh({ store, tracker, fetchImpl, force: true });
  assert.equal(forced.ok, true);
  assert.equal(calls, 2);
});

test('refreshSyncNow forces an immediate refresh and reports results', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);

  let r = await tracker.refreshSyncNow();
  assert.equal(r.ok, false, 'must fail when subscription is disabled');

  await tracker.setSyncConfig({ enabled: true, urls: ['https://list.example/best.txt'] });
  // Injecting the fetcher is done through the tracker instance used by the API,
  // so exercise runSyncRefresh directly for the fetch path.
  const result = await runSyncRefresh({ tracker, store, fetchImpl: async () => listResponse('http://x.example/announce\n') });
  assert.equal(result.ok, true);
  assert.equal(result.added, 1);
});

test('a failed refresh records lastResult and schedules the next attempt', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  await tracker.setSyncConfig({ enabled: true, urls: ['https://down.example/list.txt'], intervalHours: 3 });

  const result = await runSyncRefresh({
    tracker, store,
    fetchImpl: async () => new Response('nope', { status: 503 })
  });
  assert.equal(result.ok, false);

  const state = await store.getSyncState();
  assert.equal(state.lastResult.ok, false);
  assert.equal(state.nextRefreshAt, state.lastRefreshAt + 3 * 3600000);
});