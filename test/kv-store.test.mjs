import test from 'node:test';
import assert from 'node:assert/strict';

import { KvStore, MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';

class CountingKV {
  constructor() {
    this.map = new Map();
    this.ops = { get: 0, put: 0, delete: 0, list: 0 };
  }
  async get(key) {
    this.ops.get++;
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async put(key, value) {
    this.ops.put++;
    this.map.set(key, String(value));
  }
  async delete(key) {
    this.ops.delete++;
    this.map.delete(key);
  }
  async list({ prefix = '' } = {}) {
    this.ops.list++;
    return {
      keys: [...this.map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true
    };
  }
  resetOps() { this.ops = { get: 0, put: 0, delete: 0, list: 0 }; }
}

function makeKvStore() {
  const trackers = new CountingKV();
  const store = new KvStore({
    torrentsNamespace: new CountingKV(),
    trackersNamespace: trackers,
    alertsNamespace: new CountingKV()
  });
  return { store, trackers };
}

function makeTracker(store) {
  return new Tracker({
    store,
    interval: 1800,
    minInterval: 900,
    trackerId: 'kv-test',
    adapter: { fetchPeersBatch: async () => ({ results: [], pendingUrls: [], unsupportedUrls: [] }) }
  });
}

test('KvStore persists the whole tracker set with a single write (1000 trackers)', async () => {
  const { store, trackers } = makeKvStore();
  trackers.resetOps();
  const batch = new Map();
  for (let i = 0; i < 1000; i++) {
    const url = `http://tracker${i}.example/announce`;
    batch.set(url, { url, enabled: true, addedAt: i, note: '' });
  }
  await store.putTrackers(batch);
  assert.equal(trackers.ops.put, 1, '1000 trackers must be written in one KV put');
  assert.ok(trackers.ops.get <= 2, `expected <=2 gets, got ${trackers.ops.get}`);
  assert.ok(trackers.ops.list <= 1, 'at most one legacy-layout probe on the first write');

  trackers.resetOps();
  const map = await store.getTrackers();
  assert.equal(map.size, 1000);
  assert.equal(trackers.ops.get, 1, 'getTrackers reads one document');
  assert.equal(trackers.ops.list, 0);
  assert.equal(trackers.ops.put, 0);
});

test('tracker.importTrackers(1000) performs a single KV write', async () => {
  const { store, trackers } = makeKvStore();
  const tracker = makeTracker(store);
  const items = Array.from({ length: 1000 }, (_, i) => `http://import${i}.example/announce`);
  trackers.resetOps();
  const result = await tracker.importTrackers(items);
  assert.equal(result.imported, 1000);
  assert.equal(trackers.ops.put, 1, `import must use one put, got ${trackers.ops.put}`);
  assert.ok(trackers.ops.get <= 3);
  assert.equal((await store.getTrackers()).size, 1000);
});

test('touchTrackers(40 used upstreams) performs a single KV write', async () => {
  const { store, trackers } = makeKvStore();
  const batch = new Map();
  for (let i = 0; i < 50; i++) {
    const url = `http://used${i}.example/announce`;
    batch.set(url, { url, enabled: true, addedAt: i });
  }
  await store.putTrackers(batch);

  trackers.resetOps();
  const used = [...batch.keys()].slice(0, 40);
  await store.touchTrackers(used);
  assert.equal(trackers.ops.put, 1, 'touching 40 trackers must be one write');
  assert.equal(trackers.ops.get, 1);

  const map = await store.getTrackers();
  for (const url of used) assert.ok(map.get(url).lastUsedAt > 0);
  for (const url of [...batch.keys()].slice(40)) {
    assert.equal(map.get(url).lastUsedAt, undefined);
  }
});

test('single putTracker/deleteTracker still use one read + one write', async () => {
  const { store, trackers } = makeKvStore();
  trackers.resetOps();
  await store.putTracker('http://one.example/announce', { url: 'http://one.example/announce', enabled: true, addedAt: 1 });
  assert.equal(trackers.ops.put, 1);
  assert.equal(trackers.ops.get, 1);
  assert.equal(trackers.ops.list, 1, 'first read may probe legacy layout');

  trackers.resetOps();
  await store.deleteTracker('http://one.example/announce');
  assert.equal(trackers.ops.put, 1);
  assert.equal(trackers.ops.get, 1);
  assert.equal(trackers.ops.list, 0);
  assert.equal((await store.getTrackers()).size, 0);
});

test('empty tracker set is marked once so repeated reads stay a single get', async () => {
  const { store, trackers } = makeKvStore();
  trackers.resetOps();
  let map = await store.getTrackers();
  assert.equal(map.size, 0);
  assert.equal(trackers.ops.list, 1, 'first read probes legacy layout once');
  assert.equal(trackers.ops.put, 1, 'writes an empty marker document once');

  trackers.resetOps();
  map = await store.getTrackers();
  assert.equal(map.size, 0);
  assert.equal(trackers.ops.get, 1);
  assert.equal(trackers.ops.list, 0, 'no repeated legacy probing per announce');
  assert.equal(trackers.ops.put, 0);
});

test('legacy one-key-per-tracker layout is migrated on first read', async () => {
  const { store, trackers } = makeKvStore();
  // simulate the old layout: one KV key per tracker, no compact document
  for (let i = 0; i < 3; i++) {
    trackers.map.set(`bt:http://legacy${i}.example/announce`, JSON.stringify({
      url: `http://legacy${i}.example/announce`,
      enabled: true,
      addedAt: i,
      lastUsedAt: i === 0 ? 123 : 0
    }));
  }
  trackers.resetOps();
  const map = await store.getTrackers();
  assert.equal(map.size, 3);
  assert.equal(trackers.ops.list, 1, 'legacy scan lists once');
  assert.equal(trackers.ops.get, 4, 'config probe + 3 legacy gets');
  assert.equal(trackers.ops.put, 1, 'migration compacts to one document with one write');

  // subsequent reads hit only the compact document
  trackers.resetOps();
  const again = await store.getTrackers();
  assert.equal(again.size, 3);
  assert.equal(again.get('http://legacy0.example/announce').lastUsedAt, 123);
  assert.equal(trackers.ops.list, 0);
  assert.equal(trackers.ops.get, 1);
});

test('KvStore works with the default MemoryStore for non-KV use', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  const r = await tracker.importTrackers(['http://a.example/announce', 'http://b.example/announce']);
  assert.equal(r.imported, 2);
  assert.equal((await store.getTrackers()).size, 2);
});

test('legacy migration still serves reads when the KV write quota is exhausted', async () => {
  const { store, trackers } = makeKvStore();
  for (let i = 0; i < 3; i++) {
    trackers.map.set(`bt:http://legacy${i}.example/announce`, JSON.stringify({
      url: `http://legacy${i}.example/announce`,
      enabled: true,
      addedAt: i
    }));
  }

  // Simulate Cloudflare free-plan error 10048: every document write is rejected.
  const realPut = trackers.put.bind(trackers);
  let documentWrites = 0;
  trackers.put = async (key, value) => {
    if (key === 'bt:__trackers__') {
      documentWrites++;
      throw new Error('KV PUT failed: 429 your account has reached the free usage limit (10048)');
    }
    return realPut(key, value);
  };

  trackers.resetOps();
  const first = await store.getTrackers();
  assert.equal(first.size, 3, 'read must succeed even if migration cannot be persisted');
  assert.equal(documentWrites, 1, 'migration attempted exactly one document write');
  assert.equal(trackers.ops.list, 1);
  assert.equal(trackers.ops.get, 4, 'one document probe + three legacy gets');

  // The migrated map is cached in-memory until the quota resets, so reads do
  // not repeat the expensive legacy scan.
  trackers.resetOps();
  const second = await store.getTrackers();
  assert.equal(second.size, 3);
  assert.equal(documentWrites, 1, 'cached migration must not retry the write');
  assert.equal(trackers.ops.list, 0);
  assert.equal(trackers.ops.get, 0);
});