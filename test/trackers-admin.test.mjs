import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';

function makeTracker(store) {
  return new Tracker({
    store,
    interval: 1800,
    minInterval: 900,
    trackerId: 'trackers-admin-test',
    adapter: { fetchPeersBatch: async () => ({ results: [], pendingUrls: [], unsupportedUrls: [] }) }
  });
}

test('addTracker rejects udp:// and invalid URLs', async () => {
  const tracker = makeTracker(new MemoryStore());
  assert.equal((await tracker.addTracker('udp://tracker.example:1337/announce')).ok, false);
  assert.equal((await tracker.addTracker('not a url')).ok, false);
  assert.equal((await tracker.addTracker('http://ok.example/announce')).ok, true);
});

test('importTrackers imports strings and objects, skipping invalid and duplicate entries', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);

  const result = await tracker.importTrackers([
    'http://a.example/announce',
    'https://b.example/announce',
    'udp://c.example:1337/announce',
    'not-a-url',
    { url: 'http://a.example/announce' } // duplicate inside the batch
  ]);

  assert.equal(result.ok, true);
  assert.equal(result.total, 5);
  assert.equal(result.imported, 2);
  assert.equal(result.updated, 0);
  assert.equal(result.skipped, 3);
  assert.equal(result.invalid.length, 2);
  assert.deepEqual(result.invalid.map((x) => x.url), ['udp://c.example:1337/announce', 'not-a-url']);

  const trackers = await store.getTrackers();
  assert.equal(trackers.size, 2);
  assert.equal(trackers.get('http://a.example/announce').enabled, true);
});

test('importTrackers updates existing trackers when merge is enabled', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  await tracker.addTracker('http://a.example/announce', true, 'old note');

  const result = await tracker.importTrackers([
    { url: 'http://a.example/announce', enabled: false, note: 'new note' }
  ]);
  assert.equal(result.imported, 0);
  assert.equal(result.updated, 1);
  assert.equal(result.skipped, 0);

  const cfg = (await store.getTrackers()).get('http://a.example/announce');
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.note, 'new note');
});

test('importTrackers with merge=false skips existing entries', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  await tracker.addTracker('http://a.example/announce');

  const result = await tracker.importTrackers(['http://a.example/announce', 'http://b.example/announce'], { merge: false });
  assert.equal(result.imported, 1);
  assert.equal(result.updated, 0);
  assert.equal(result.skipped, 1);
  assert.equal((await store.getTrackers()).size, 2);
});

test('exportTrackers returns a JSON-friendly list with usage fields', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  await tracker.addTracker('http://a.example/announce', true, 'primary');
  await tracker.addTracker('http://b.example/announce', false, 'backup');
  await store.touchTracker('http://a.example/announce');

  const data = await tracker.exportTrackers();
  assert.equal(data.ok, true);
  assert.equal(data.version, 1);
  assert.equal(data.count, 2);
  assert.equal(data.trackers.length, 2);

  const a = data.trackers.find((t) => t.url === 'http://a.example/announce');
  const b = data.trackers.find((t) => t.url === 'http://b.example/announce');
  assert.equal(a.enabled, true);
  assert.equal(a.note, 'primary');
  assert.ok(a.lastUsedAt > 0);
  assert.equal(b.enabled, false);
  assert.equal(b.note, 'backup');
});

test('getTrackerList returns enabled URLs as text by default', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  await tracker.addTracker('http://a.example/announce');
  await tracker.addTracker('http://b.example/announce', false);

  const list = await tracker.getTrackerList();
  assert.equal(list.ok, true);
  assert.equal(list.count, 1);
  assert.deepEqual(list.urls, ['http://a.example/announce']);
  assert.equal(list.text, 'http://a.example/announce\n');

  const all = await tracker.getTrackerList({ includeDisabled: true });
  assert.equal(all.count, 2);
  assert.equal(all.text.split('\n').filter(Boolean).length, 2);
});
