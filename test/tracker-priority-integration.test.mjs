import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { INITIAL_PRIORITY, DISABLE_PRIORITY } from '../src/tracker-priority.js';

const IH = 'cccccccccccccccccccccccccccccccccccccccc';

function announceUrl() {
  return `http://t/announce?info_hash=${IH}&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1`;
}

/** Adapter stub that records the order of URLs it was asked to fetch. */
function makeAdapter(behaviourByUrl, { cap = Number.POSITIVE_INFINITY } = {}) {
  const calls = [];
  return {
    calls,
    maxUpstreamsPerCall: cap,
    fetchPeersBatch: async (_ih, _params, urls) => {
      calls.push(urls.slice());
      const results = urls.map((url) => {
        const behaviour = behaviourByUrl[url] || { ok: true, peers: [] };
        return { url, ...behaviour };
      });
      return { results, pendingUrls: [], unsupportedUrls: [] };
    }
  };
}

function makeTracker(store, adapter) {
  return new Tracker({
    store, interval: 1800, minInterval: 900, trackerId: 'priority-test',
    budgetMs: 4000, adapter
  });
}

async function seedTrackers(store, entries) {
  for (const [url, cfg] of entries) {
    await store.putTracker(url, { url, enabled: true, addedAt: Date.now(), ...cfg });
  }
}

test('fan-out order follows priority from low to high', async () => {
  const store = new MemoryStore();
  await seedTrackers(store, [
    ['http://low.example/announce', { priority: 90 }],
    ['http://high.example/announce', { priority: 10 }],
    ['http://mid.example/announce', { priority: 50 }],
    ['http://best.example/announce', { priority: 1 }]
  ]);

  const adapter = makeAdapter({});
  const tracker = makeTracker(store, adapter);
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  assert.equal(adapter.calls.length, 1);
  assert.deepEqual(adapter.calls[0], [
    'http://best.example/announce', // 1
    'http://high.example/announce', // 10
    'http://mid.example/announce',  // 50
    'http://low.example/announce'   // 90
  ]);
});

test('a tight adapter cap keeps the highest-priority trackers and drops the worst', async () => {
  const store = new MemoryStore();
  await seedTrackers(store, [
    ['http://p90.example/announce', { priority: 90 }],
    ['http://p5.example/announce', { priority: 5 }],
    ['http://p40.example/announce', { priority: 40 }],
    ['http://p70.example/announce', { priority: 70 }]
  ]);

  const adapter = makeAdapter({}, { cap: 2 });
  const tracker = makeTracker(store, adapter);
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  assert.deepEqual(adapter.calls[0], ['http://p5.example/announce', 'http://p40.example/announce']);
});

test('returning peers lowers priority by 3; valid empty answer lowers by 1', async () => {
  const store = new MemoryStore();
  const peersUrl = 'http://peers.example/announce';
  const emptyUrl = 'http://empty.example/announce';
  await seedTrackers(store, [
    [peersUrl, { priority: 50 }],
    [emptyUrl, { priority: 50 }]
  ]);

  const adapter = makeAdapter({
    [peersUrl]: { ok: true, peers: [{ ip: '9.9.9.9', port: 6881 }] },
    [emptyUrl]: { ok: true, peers: [] }
  });
  const tracker = makeTracker(store, adapter);

  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  const cfg = await store.getTrackers();
  assert.equal(cfg.get(peersUrl).priority, 47, 'peers -> -3');
  assert.equal(cfg.get(emptyUrl).priority, 49, 'valid without peers -> -1');
});

test('leading trackers keep improving and reach the floor of 1', async () => {
  const store = new MemoryStore();
  const url = 'http://good.example/announce';
  await seedTrackers(store, [[url, { priority: 10 }]]);

  const adapter = makeAdapter({ [url]: { ok: true, peers: [{ ip: '9.9.9.9', port: 6881 }] } });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 5; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.priority, 1, 'priority must clamp at 1');
});

test('no conforming result raises priority by 2 and reaching 100 disables the tracker', async () => {
  const store = new MemoryStore();
  const badUrl = 'http://bad.example/announce';
  await seedTrackers(store, [[badUrl, { priority: 94 }]]);

  const adapter = makeAdapter({ [badUrl]: { ok: false, kind: 'network', error: 'timeout' } });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 3; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }

  let cfg = (await store.getTrackers()).get(badUrl);
  assert.equal(cfg.priority, DISABLE_PRIORITY, '94 -> 96 -> 98 -> 100');
  assert.equal(cfg.enabled, false, 'priority 100 disables the tracker');

  /* the disabled tracker must no longer be contacted */
  const before = adapter.calls.length;
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  assert.equal(adapter.calls.length, before, 'disabled tracker must be skipped');
});

test('a protocol-level "retry later" answer improves priority instead of disabling', async () => {
  const store = new MemoryStore();
  const url = 'http://busy.example/announce';
  await seedTrackers(store, [[url, { priority: 50 }]]);

  const adapter = makeAdapter({ [url]: { ok: false, kind: 'protocol', failureReason: 'retry after 1800 seconds' } });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 3; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.priority, 47, 'each valid-but-busy answer is -1');
  assert.equal(cfg.enabled, true);
});

test('a valid empty answer never disables a tracker even after many announces', async () => {
  const store = new MemoryStore();
  const url = 'http://quiet.example/announce';
  await seedTrackers(store, [[url, { priority: 50 }]]);

  const adapter = makeAdapter({ [url]: { ok: true, peers: [] } });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 60; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.priority, 1, 'improves to the floor');
  assert.equal(cfg.enabled, true);
});

test('newly added and imported trackers start at priority 50', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store, makeAdapter({}));

  await tracker.addTracker('http://added.example/announce');
  await tracker.importTrackers(['http://imported.example/announce']);

  const cfg = await store.getTrackers();
  assert.equal(cfg.get('http://added.example/announce').priority, INITIAL_PRIORITY);
  assert.equal(cfg.get('http://imported.example/announce').priority, INITIAL_PRIORITY);
});

test('trackers without a stored priority are treated as 50 when ordering', async () => {
  const store = new MemoryStore();
  // simulate a record created before the priority feature
  const legacyUrl = 'http://legacy.example/announce';
  const mixedUrl = 'http://mixed.example/announce';
  await seedTrackers(store, [
    [legacyUrl, {}],
    [mixedUrl, { priority: 10 }]
  ]);

  const adapter = makeAdapter({});
  const tracker = makeTracker(store, adapter);
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  assert.deepEqual(adapter.calls[0], [mixedUrl, legacyUrl], 'priority 10 before default 50');
  const legacy = (await store.getTrackers()).get(legacyUrl);
  assert.equal(legacy.priority, 49, 'missing priority starts at 50 then applies -1');
});

test('priority improves relative position on the next announce', async () => {
  const store = new MemoryStore();
  const a = 'http://a.example/announce';
  const b = 'http://b.example/announce';
  await seedTrackers(store, [
    [a, { priority: 60 }],
    [b, { priority: 40 }]
  ]);

  // a returns peers, b returns nothing valid
  const adapter = makeAdapter({
    [a]: { ok: true, peers: [{ ip: '9.9.9.9', port: 6881 }] },
    [b]: { ok: true, peers: [] }
  });
  const tracker = makeTracker(store, adapter);

  let cfg = await store.getTrackers();
  assert.equal(cfg.get(a).priority, 60);
  assert.equal(cfg.get(b).priority, 40);

  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  cfg = await store.getTrackers();
  assert.equal(cfg.get(a).priority, 57, '60 - 3');
  assert.equal(cfg.get(b).priority, 39, '40 - 1');

  // a starts 20 behind but gains 2 per announce relative to b (-3 vs -1),
  // so it needs more than 10 announces to overtake.
  for (let i = 0; i < 12; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  cfg = await store.getTrackers();
  assert.ok(cfg.get(a).priority < cfg.get(b).priority, 'a overtakes b after repeated peer returns');
});