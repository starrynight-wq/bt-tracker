import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { INITIAL_PRIORITY, MAX_PRIORITY, DAILY_PRUNE_RATIO } from '../src/tracker-priority.js';
import { HEALTH_STATE } from '../src/tracker-health.js';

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

/*
 * Seed trackers with explicit priorities. Unless `markDay: false`, today's daily
 * checkpoint is recorded too: the very first request on a fresh deployment
 * normalises legacy priorities to 1 (upgrade path), which would otherwise wipe
 * the priorities these tests set up.
 */
async function seedTrackers(store, entries, { markDay = true } = {}) {
  for (const [url, cfg] of entries) {
    await store.putTracker(url, { url, enabled: true, addedAt: Date.now(), ...cfg });
  }
  if (markDay) await store.setMeta('priority-daily', { day: todayLabel(), at: 1 });
}

function todayLabel() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/* Mark the daily checkpoint as "yesterday" so the next request triggers a prune. */
async function markYesterday(store, day = '2000-01-01') {
  await store.setMeta('priority-daily', { day, at: 1 });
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

test('returning peers raises priority by 1; valid empty raises by 2', async () => {
  const store = new MemoryStore();
  const peersUrl = 'http://peers.example/announce';
  const emptyUrl = 'http://empty.example/announce';
  await seedTrackers(store, [
    [peersUrl, { priority: 1 }],
    [emptyUrl, { priority: 1 }]
  ]);

  const adapter = makeAdapter({
    [peersUrl]: { ok: true, peers: [{ ip: '9.9.9.9', port: 6881 }] },
    [emptyUrl]: { ok: true, peers: [] }
  });
  const tracker = makeTracker(store, adapter);

  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  const cfg = await store.getTrackers();
  assert.equal(cfg.get(peersUrl).priority, 2, 'peers -> +1');
  assert.equal(cfg.get(emptyUrl).priority, 3, 'valid without peers -> +2');
});

test('no conforming result raises priority by 5 and never disables the tracker', async () => {
  const store = new MemoryStore();
  const badUrl = 'http://bad.example/announce';
  await seedTrackers(store, [[badUrl, { priority: 90 }]]);

  const adapter = makeAdapter({ [badUrl]: { ok: false, kind: 'network', error: 'timeout' } });
  const tracker = makeTracker(store, adapter);

  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  let cfg = (await store.getTrackers()).get(badUrl);
  assert.equal(cfg.priority, 95, '90 + 5');
  assert.equal(cfg.enabled, true, 'priority alone never disables');

  // two more failures push it to the 100 clamp, still enabled
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  cfg = (await store.getTrackers()).get(badUrl);
  assert.equal(cfg.priority, MAX_PRIORITY);
  assert.equal(cfg.enabled, true, 'no kill switch at 100 any more');
});

test('a protocol-level "retry later" answer raises priority by 2 (valid answer)', async () => {
  const store = new MemoryStore();
  const url = 'http://busy.example/announce';
  await seedTrackers(store, [[url, { priority: 1 }]]);

  const adapter = makeAdapter({ [url]: { ok: false, kind: 'protocol', failureReason: 'retry after 1800 seconds' } });
  const tracker = makeTracker(store, adapter);

  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.priority, 3, '1 + 2');
  assert.equal(cfg.enabled, true);
});

test('a valid empty answer never disables a tracker even after many announces', async () => {
  const store = new MemoryStore();
  const url = 'http://quiet.example/announce';
  await seedTrackers(store, [[url, { priority: 1 }]]);

  const adapter = makeAdapter({ [url]: { ok: true, peers: [] } });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 60; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.priority, MAX_PRIORITY, 'clamped at 100');
  assert.equal(cfg.enabled, true);
});

test('newly added and imported trackers start at priority 1', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store, makeAdapter({}));

  await tracker.addTracker('http://added.example/announce');
  await tracker.importTrackers(['http://imported.example/announce']);

  const cfg = await store.getTrackers();
  assert.equal(cfg.get('http://added.example/announce').priority, INITIAL_PRIORITY);
  assert.equal(cfg.get('http://imported.example/announce').priority, INITIAL_PRIORITY);
});

test('trackers without a stored priority are treated as 1 when ordering', async () => {
  const store = new MemoryStore();
  const legacyUrl = 'http://legacy.example/announce';
  const mixedUrl = 'http://mixed.example/announce';
  await seedTrackers(store, [
    [legacyUrl, {}],
    [mixedUrl, { priority: 1 }]
  ]);

  const adapter = makeAdapter({});
  const tracker = makeTracker(store, adapter);
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  assert.deepEqual(adapter.calls[0], [legacyUrl, mixedUrl], 'equal priorities keep the original order');
  const legacy = (await store.getTrackers()).get(legacyUrl);
  assert.equal(legacy.priority, 3, 'missing priority starts at 1 then +2 for a valid empty answer');
});

/* ------------------------- daily 5% prune ------------------------- */

test('first ever request only records the day and does not prune', async () => {
  const store = new MemoryStore();
  await seedTrackers(store, [
    ['http://a.example/announce', { priority: 9 }],
    ['http://b.example/announce', { priority: 2 }]
  ], { markDay: false });
  const tracker = makeTracker(store, makeAdapter({}));
  tracker._adapter = null; // isolate the daily logic from announce scoring

  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });

  const meta = await store.getMeta('priority-daily');
  assert.ok(meta && meta.day, 'daily checkpoint recorded');
  assert.equal(meta.firstRun, true);
  const cfg = await store.getTrackers();
  assert.equal(cfg.get('http://a.example/announce').priority, 1, 'legacy priorities are normalised to 1 without pruning');
  assert.equal(cfg.get('http://b.example/announce').priority, 1);
  assert.equal(cfg.get('http://a.example/announce').health, undefined);
});

test('first request of a new day marks the worst 5% long-term unavailable and resets all priorities', async () => {
  const store = new MemoryStore();
  const urls = [];
  // 100 evaluated trackers -> k = 5; 6 share the max value 10, a small tie
  // group that is fully included at the 5% boundary.
  for (let i = 0; i < 100; i++) urls.push(`http://t${i}.example/announce`);
  await seedTrackers(store, urls.map((url, i) => [url, { priority: i < 6 ? 10 : 2 }]));
  await markYesterday(store);

  const tracker = makeTracker(store, makeAdapter({}));
  // Avoid contacting upstreams; the daily prune runs before the announce plan.
  tracker._adapter = null;
  const summary = await tracker.runDailyPriorityPrune(Date.now());

  assert.equal(summary.ratio, DAILY_PRUNE_RATIO);
  assert.equal(summary.k, 5);
  assert.equal(summary.threshold, 10);
  assert.equal(summary.pruned, 6, 'all trackers tied at the boundary value are pruned');
  assert.equal(summary.poolSize, 100);
  assert.equal(summary.reset, 100, 'every tracker priority was reset');

  const cfg = await store.getTrackers();
  for (const url of urls) {
    assert.equal(cfg.get(url).priority, 1, 'all priorities reset to 1');
  }
  for (const url of urls.slice(0, 6)) {
    assert.equal(cfg.get(url).health.state, HEALTH_STATE.LONGTERM_UNAVAILABLE);
    assert.ok(cfg.get(url).health.unavailableUntil > Date.now());
  }
  for (const url of urls.slice(6)) {
    assert.equal(cfg.get(url).health, undefined, 'non-pruned trackers stay healthy');
  }

  const marker = await store.getMeta('priority-daily');
  assert.equal(marker.day, summary.day);
  assert.equal(marker.pruned, 6);
});

test('daily prune does not run twice on the same day', async () => {
  const store = new MemoryStore();
  await seedTrackers(store, [
    ['http://a.example/announce', { priority: 10 }],
    ['http://b.example/announce', { priority: 2 }]
  ]);
  await markYesterday(store);
  const tracker = makeTracker(store, makeAdapter({}));
  tracker._adapter = null;

  const first = await tracker.runDailyPriorityPrune(Date.now());
  assert.ok(first && first.pruned >= 1);
  const second = await tracker.runDailyPriorityPrune(Date.now());
  assert.equal(second, null, 'same day -> no second run');
});

test('daily prune skips trackers that were never contacted (priority 1)', async () => {
  const store = new MemoryStore();
  await seedTrackers(store, [
    ['http://idle1.example/announce', { priority: 1 }],
    ['http://idle2.example/announce', { priority: 1 }]
  ]);
  await markYesterday(store);
  const tracker = makeTracker(store, makeAdapter({}));
  tracker._adapter = null;

  const summary = await tracker.runDailyPriorityPrune(Date.now());
  assert.equal(summary.pruned, 0);
  assert.equal(summary.poolSize, 0);
  const cfg = await store.getTrackers();
  assert.equal(cfg.get('http://idle1.example/announce').health, undefined, 'idle trackers never become long-term unavailable');
});

test('repeated daily prunes escalate a tracker to stopped service (3 long-term marks / 180d)', async () => {
  const store = new MemoryStore();
  const url = 'http://bad.example/announce';
  await seedTrackers(store, [[url, { priority: 10 }]]);
  const tracker = makeTracker(store, makeAdapter({}));
  tracker._adapter = null;

  const DAY = 24 * 60 * 60 * 1000;
  const start = Date.now();
  for (let day = 0; day < 3; day++) {
    const now = start + day * DAY;
    await store.setMeta('priority-daily', { day: `2000-01-0${day + 1}`, at: 1 });
    // re-score the tracker each day so it is in the pool again
    const cfg = (await store.getTrackers()).get(url);
    await store.putTracker(url, { ...cfg, priority: 10, health: { ...cfg.health, state: HEALTH_STATE.LONGTERM_UNAVAILABLE, unavailableUntil: 0 } });
    await tracker.runDailyPriorityPrune(now);
  }

  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.health.longtermMarks.length, 3);
  assert.equal(cfg.health.state, HEALTH_STATE.STOPPED);
  assert.equal(cfg.enabled, false, 'stopped service disables the tracker');
});

test('getUpstreamHealth exposes priority bands and the last daily prune', async () => {
  const store = new MemoryStore();
  await seedTrackers(store, [
    ['http://a.example/announce', { priority: 1 }],
    ['http://b.example/announce', { priority: 30 }],
    ['http://c.example/announce', { priority: 100 }]
  ]);
  await store.setMeta('priority-daily', { day: '2000-01-01', pruned: 2, threshold: 30 });

  const tracker = makeTracker(store, makeAdapter({}));
  const health = await tracker.getUpstreamHealth();
  assert.equal(health.ok, true);
  assert.equal(health.byPriorityBand.high, 1);
  assert.equal(health.byPriorityBand.normal, 1);
  assert.equal(health.byPriorityBand.max, 1);
  assert.equal(health.dailyPrune.pruned, 2);
  assert.deepEqual(health.fanOutOrder.map((x) => x.url), [
    'http://a.example/announce',  // 1
    'http://b.example/announce',  // 30
    'http://c.example/announce'   // 100
  ]);
});