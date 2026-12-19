import test from 'node:test';
import assert from 'node:assert/strict';

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { createCloudflareAdapter } from '../src/adapters/cloudflare.js';
import { decodeSync } from '../src/bencode.js';

const IH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeTracker(store, adapter) {
  return new Tracker({ store, interval: 1800, minInterval: 900, trackerId: 'rotation-test', budgetMs: 4000, adapter });
}

async function seed(store, total) {
  for (let i = 0; i < total; i++) {
    const url = `http://tracker${String(i).padStart(4, '0')}.example/announce`;
    await store.putTracker(url, { url, enabled: true, addedAt: Date.now() });
  }
}

function announceUrl() {
  return `http://t/announce?info_hash=${IH}&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1`;
}

function okFetch(seen) {
  return async (url) => {
    seen.push(new URL(url).hostname);
    return new Response(new Uint8Array([0x64, 0x65, 0x65]), { status: 200 });
  };
}

test('rotation: a 40-cap adapter never reports a large list as permanently pending', async () => {
  const store = new MemoryStore();
  await seed(store, 1242);
  const seen = [];
  const adapter = createCloudflareAdapter({ fetchImpl: okFetch(seen) });
  const tracker = makeTracker(store, adapter);

  const res = await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.5' });
  const body = decodeSync(new Uint8Array(await res.arrayBuffer()));

  assert.equal(seen.length, 40, 'one announce queries at most the adapter cap');
  assert.equal(body.interval, 1800, 'no bootstrap interval when the window is bounded');

  const torrent = (await store.getTorrents()).get(IH);
  assert.equal(Number.isInteger(torrent.upstreamCursor), true, 'a rotation cursor is persisted');
  assert.equal(torrent.upstreamCursor, 40, 'cursor advanced by the batch size');
  assert.equal(torrent.pendingUpstreams.length, 0, 'unqueried upstreams are NOT pending; they rotate in later');
});

test('rotation: cursor advances and eventually covers every enabled upstream', async () => {
  const store = new MemoryStore();
  const total = 137;
  await seed(store, total);
  const seen = new Set();
  const adapter = createCloudflareAdapter({ fetchImpl: okFetch([]) });
  const tracker = makeTracker(store, adapter);

  for (let round = 0; round < 10; round++) {
    const res = await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.5' });
    const body = decodeSync(new Uint8Array(await res.arrayBuffer()));
    assert.equal(body.interval, 1800, `round ${round + 1} must keep the normal interval`);
  }
  // collect hosts from a fresh pass so we can assert coverage deterministically
  const captured = [];
  const capturingAdapter = createCloudflareAdapter({ fetchImpl: okFetch(captured) });
  const tracker2 = makeTracker(store, capturingAdapter);
  const torrent = (await store.getTorrents()).get(IH);
  torrent.upstreamCursor = 0;
  await store.putTorrent(IH, torrent);
  for (let round = 0; round < 10; round++) {
    await tracker2.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.5' });
  }
  for (const host of captured) seen.add(host);
  assert.equal(seen.size, total, `all ${total} upstreams must be rotated in, saw ${seen.size}`);
});

test('rotation skips disabled trackers and stale pending entries', async () => {
  const store = new MemoryStore();
  await store.putTracker('http://on1.example/announce', { url: 'http://on1.example/announce', enabled: true });
  await store.putTracker('http://off.example/announce', { url: 'http://off.example/announce', enabled: false });
  await store.putTracker('http://on2.example/announce', { url: 'http://on2.example/announce', enabled: true });

  const seen = [];
  const tracker = makeTracker(store, createCloudflareAdapter({ fetchImpl: okFetch(seen) }));
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.5' });

  assert.deepEqual(seen.sort(), ['on1.example', 'on2.example']);
});

test('rotation preserves the pending-first ordering when the budget cut a batch off', async () => {
  const store = new MemoryStore();
  await seed(store, 10);
  const order = [];
  const adapter = {
    maxUpstreamsPerCall: 5,
    fetchPeersBatch: async (_ih, _params, urls) => {
      order.push(urls.slice());
      // first round: only the first 2 settle, the rest is pending
      const results = urls.slice(0, 2).map((url) => ({ url, ok: true, peers: [] }));
      return { results, pendingUrls: urls.slice(2), unsupportedUrls: [] };
    }
  };
  const tracker = makeTracker(store, adapter);

  const first = await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.5' });
  const firstBody = decodeSync(new Uint8Array(await first.arrayBuffer()));
  assert.equal(firstBody.interval, 120, 'incomplete batch uses the bootstrap interval');
  assert.deepEqual(order[0], [
    'http://tracker0000.example/announce',
    'http://tracker0001.example/announce',
    'http://tracker0002.example/announce',
    'http://tracker0003.example/announce',
    'http://tracker0004.example/announce'
  ]);

  const torrent = (await store.getTorrents()).get(IH);
  const pending = torrent.pendingUpstreams.slice();
  assert.deepEqual(pending, [
    'http://tracker0002.example/announce',
    'http://tracker0003.example/announce',
    'http://tracker0004.example/announce'
  ]);

  /*
   * Next announce: pending URLs are planned FIRST. The window then continues
   * from the rotation cursor (which advanced to index 5 after round 1), so the
   * plan is [3 pending][2 from the rotating window].
   */
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.5' });
  assert.deepEqual(order[1].slice(0, 3), pending, 'pending upstreams are retried first');
  assert.equal(order[1].length, 5, 'the batch still respects the adapter cap');
});