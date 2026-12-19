import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { HEALTH_STATE, FAILURE_WINDOW_MS, TEMP_UNAVAILABLE_MS } from '../src/tracker-health.js';
import { decodeSync } from '../src/bencode.js';

const IH = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function announceUrl() {
  return `http://t/announce?info_hash=${IH}&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1`;
}

/* Adapter stub driven by a per-URL behaviour map. */
function makeAdapter(behaviour, calls = []) {
  return {
    maxUpstreamsPerCall: 40,
    fetchPeersBatch: async (_ih, _params, urls) => {
      const results = urls.map((url) => {
        calls.push(url);
        const b = behaviour[url] || { ok: true, peers: [] };
        return { url, ...b };
      });
      return { results, pendingUrls: [], unsupportedUrls: [] };
    }
  };
}

function makeTracker(store, adapter, extra = {}) {
  return new Tracker({
    store, interval: 1800, minInterval: 900, trackerId: 'health-integration',
    budgetMs: 4000, adapter, ...extra
  });
}

async function seed(store, urls) {
  for (const url of urls) {
    await store.putTracker(url, { url, enabled: true, addedAt: Date.now() });
  }
}

function okBody(res) {
  return decodeSync(new Uint8Array(res.arrayBuffer ? res.arrayBuffer() : []));
}

test('failures are recorded and the tracker is skipped once it is unavailable', async () => {
  const store = new MemoryStore();
  const deadUrl = 'http://dead.example/announce';
  const goodUrl = 'http://good.example/announce';
  await seed(store, [deadUrl, goodUrl]);

  const calls = [];
  const adapter = makeAdapter({
    [deadUrl]: { ok: false, kind: 'http', status: 500, error: 'http 500' },
    [goodUrl]: { ok: true, peers: [{ ip: '9.9.9.9', port: 6881 }] }
  }, calls);
  const tracker = makeTracker(store, adapter);

  /* 5 announces -> 5 failures for deadUrl -> temporarily unavailable */
  for (let i = 0; i < 5; i++) {
    const res = await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
    assert.equal(res.status, 200);
  }

  const cfg = (await store.getTrackers()).get(deadUrl);
  assert.equal(cfg.health.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE);
  assert.ok(cfg.health.unavailableUntil > Date.now());

  /* the healthy tracker keeps working and was never penalised */
  const goodCfg = (await store.getTrackers()).get(goodUrl);
  assert.equal(goodCfg.health.state, HEALTH_STATE.OK);

  /* next announce must NOT contact the unavailable tracker */
  const before = calls.filter((u) => u === deadUrl).length;
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  const after = calls.filter((u) => u === deadUrl).length;
  assert.equal(after, before, 'unavailable tracker must be skipped entirely');
  assert.ok(calls.filter((u) => u === goodUrl).length > before, 'healthy tracker still queried');
});

test('a valid zero-peer response is never treated as a failure', async () => {
  const store = new MemoryStore();
  const url = 'http://empty.example/announce';
  await seed(store, [url]);

  const adapter = makeAdapter({ [url]: { ok: true, peers: [], complete: 0, incomplete: 0 } });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 10; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.health.state, HEALTH_STATE.OK, 'zero peers is a valid answer');
  assert.equal(cfg.health.failureTimes.length, 0);
  /*
   * Successful outcomes only write when something actually changes (KV quota);
   * after the first success the record is already clean, so this stays 1.
   */
  assert.ok(cfg.health.totalSuccesses >= 1, 'the successful response was recorded');
});

test('a protocol-level "retry later" response is neutral, not a failure', async () => {
  const store = new MemoryStore();
  const url = 'http://ratelimit.example/announce';
  await seed(store, [url]);

  const adapter = makeAdapter({
    [url]: { ok: false, kind: 'protocol', failureReason: 'retry after 1800 seconds' }
  });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 10; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  const cfg = (await store.getTrackers()).get(url);
  /*
   * A neutral outcome records nothing at all (no read-modify-write), so the
   * tracker record still has no health field — which is exactly the desired
   * "alive but busy, do not punish it" behaviour.
   */
  assert.equal(cfg.health, undefined, 'neutral outcomes must not create a penalty record');
  assert.equal(cfg.enabled, true);
});

test('a timeout counts as a failure', async () => {
  const store = new MemoryStore();
  const url = 'http://timeout.example/announce';
  await seed(store, [url]);

  const adapter = makeAdapter({ [url]: { ok: false, kind: 'network', error: 'timeout' } });
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 5; i++) {
    await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  }
  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.health.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE);
  assert.equal(cfg.health.lastErrorKind, 'network');
});

test('a stopped tracker is disabled immediately and removed after 180 days', async () => {
  const store = new MemoryStore();
  const url = 'http://gone.example/announce';
  await seed(store, [url]);

  /* Build up the state machine directly to the stopped state */
  const { recordOutcome, emptyHealth, DELETE_AFTER_MS } = await import('../src/tracker-health.js');
  let health = emptyHealth();
  const forceLongterm = (h, at) => {
    let x = h;
    for (let m = 0; m < 3; m++) {
      for (let i = 0; i < 5; i++) x = recordOutcome(x, 'failure', at + m * 10 * 1000 + i, { kind: 'network' }).health;
    }
    return x;
  };
  const t0 = Date.now() - 400 * 24 * 3600 * 1000;
  health = forceLongterm(health, t0);
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, t0 + 40 * 24 * 3600 * 1000);
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, t0 + 80 * 24 * 3600 * 1000);
  assert.equal(health.state, HEALTH_STATE.STOPPED);

  /* Pretend it was just stopped today: grace period still running */
  const freshStop = { ...health, deleteAfter: Date.now() + DELETE_AFTER_MS, unavailableUntil: Date.now() + DELETE_AFTER_MS };
  await store.putTracker(url, { url, enabled: false, health: freshStop });

  let stats = await tracker0Stats(store);
  assert.equal(stats.trackers, 1);

  /* Not deleted yet */
  let maintenance = await makeTracker(store, makeAdapter({})).maintainUpstreamHealth();
  assert.deepEqual(maintenance.deleted, []);

  /* Move the grace period into the past */
  await store.putTracker(url, { ...freshStop, url, health: { ...freshStop, deleteAfter: Date.now() - 1000 } });
  maintenance = await makeTracker(store, makeAdapter({})).maintainUpstreamHealth();
  assert.deepEqual(maintenance.deleted, [url]);
  stats = await tracker0Stats(store);
  assert.equal(stats.trackers, 0, 'stopped tracker must be deleted after the grace period');
});

async function tracker0Stats(store) {
  const t = await store.getTrackers();
  return { trackers: t.size };
}

test('getUpstreamHealth summarises states for the dashboard', async () => {
  const store = new MemoryStore();
  await seed(store, ['http://a.example/announce', 'http://b.example/announce']);

  const { recordOutcome, emptyHealth } = await import('../src/tracker-health.js');
  let health = emptyHealth();
  for (let i = 0; i < 5; i++) health = recordOutcome(health, 'failure', Date.now() + i, { kind: 'network' }).health;
  await store.putTracker('http://a.example/announce', { url: 'http://a.example/announce', enabled: true, health });

  const tracker = makeTracker(store, makeAdapter({}));
  const summary = await tracker.getUpstreamHealth();
  assert.equal(summary.ok, true);
  assert.equal(summary.count, 2);
  assert.equal(summary.byState[HEALTH_STATE.OK], 1);
  assert.equal(summary.byState[HEALTH_STATE.TEMPORARILY_UNAVAILABLE], 1);

  const broken = summary.trackers.find((t) => t.url === 'http://a.example/announce');
  assert.equal(broken.available, false);
  assert.equal(broken.label, '暂时不可用');
  assert.equal(broken.lastErrorKind, 'network');
});

test('maintenance called on announce clears an elapsed cooldown and retries the tracker', async () => {
  const store = new MemoryStore();
  const url = 'http://recover.example/announce';
  await seed(store, [url]);

  const calls = [];
  const adapter = makeAdapter({ [url]: { ok: false, kind: 'network', error: 'timeout' } }, calls);
  const tracker = makeTracker(store, adapter);

  for (let i = 0; i < 5; i++) await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  let cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.health.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE);

  /* Force the cooldown to have elapsed */
  await store.putTracker(url, {
    ...cfg,
    health: { ...cfg.health, unavailableUntil: Date.now() - 1000 }
  });

  await tracker.maintainUpstreamHealth();
  cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.health.state, HEALTH_STATE.OK, 'expired penalty must be cleared');
  assert.equal(cfg.health.unavailableUntil, 0);

  /* And it is queried again */
  const before = calls.length;
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.9' });
  assert.ok(calls.length > before, 'tracker must be retried after the cooldown');
});