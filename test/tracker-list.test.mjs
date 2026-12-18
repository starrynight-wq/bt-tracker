import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseTrackerListText,
  fetchTrackerList,
  fetchTrackerLists,
  MAX_TRACKER_LIST_BYTES
} from '../src/tracker-list.js';
import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';

const SAMPLE_LIST = `\uFEFF# ngosang-style tracker list\r
udp://open.stealth.si:80/announce\r
\r
http://tracker.opentrackr.org:1337/announce\r
https://tracker.aburaya.live:443/announce\r
http://tracker.opentrackr.org:1337/announce\r
; another comment\r
not a tracker url\r
wss://tracker.example/ws\r
`;

function textResponse(body, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
}

function makeTracker(store, fetchImpl) {
  return new Tracker({
    store,
    interval: 1800,
    minInterval: 900,
    trackerId: 'tracker-list-test',
    adapter: { fetchPeersBatch: async () => ({ results: [], pendingUrls: [], unsupportedUrls: [] }) }
  });
}

test('parseTrackerListText handles BOM, CRLF, comments, dedupe and junk lines', () => {
  const urls = parseTrackerListText(SAMPLE_LIST);
  assert.deepEqual(urls, [
    'udp://open.stealth.si:80/announce',
    'http://tracker.opentrackr.org:1337/announce',
    'https://tracker.aburaya.live:443/announce',
    'wss://tracker.example/ws'
  ]);
  assert.deepEqual(parseTrackerListText(''), []);
  assert.deepEqual(parseTrackerListText(null), []);
});

test('fetchTrackerList rejects non-http(s) sources', async () => {
  const r = await fetchTrackerList('ftp://example.com/list.txt');
  assert.equal(r.ok, false);
  assert.match(r.error, /http\(s\)/);
});

test('fetchTrackerList returns text and size on success', async () => {
  const r = await fetchTrackerList('https://list.example/trackers.txt', {
    fetchImpl: async () => textResponse(SAMPLE_LIST)
  });
  assert.equal(r.ok, true);
  assert.equal(r.url, 'https://list.example/trackers.txt');
  assert.equal(typeof r.bytes, 'number');
  assert.ok(r.text.includes('tracker.opentrackr.org'));
});

test('fetchTrackerList handles HTTP errors, oversize lists and timeouts', async () => {
  const notFound = await fetchTrackerList('https://list.example/x', {
    fetchImpl: async () => textResponse('nope', 404)
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.error, 'http 404');

  const huge = await fetchTrackerList('https://list.example/huge', {
    fetchImpl: async () => textResponse('x'.repeat(100)),
    maxBytes: 10
  });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /too large/);
  assert.ok(MAX_TRACKER_LIST_BYTES > 0);

  const started = Date.now();
  const timedOut = await fetchTrackerList('https://list.example/hang', {
    fetchImpl: () => new Promise(() => {}),
    timeoutMs: 100
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error, 'timeout');
  assert.ok(Date.now() - started < 1000);
});

test('fetchTrackerLists resolves all sources with allSettled', async () => {
  const results = await fetchTrackerLists(['https://a.example/list', 'https://b.example/list'], {
    fetchImpl: async (url) => (String(url).includes('a.example') ? textResponse('http://a.example/announce') : textResponse('', 500))
  });
  assert.equal(results.length, 2);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[0].value.ok, true);
  assert.equal(results[1].value.ok, false);
});

test('importTrackersFromUrls imports http(s) trackers and reports unsupported lines', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  const result = await tracker.importTrackersFromUrls(['https://cdn.example/trackers_best.txt'], {
    fetchImpl: async () => textResponse(SAMPLE_LIST)
  });

  assert.equal(result.ok, true);
  assert.equal(result.fetched, 4, 'four URL-looking lines parsed from the list');
  assert.equal(result.imported, 2, 'only http/https trackers are stored');
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].ok, true);
  assert.equal(result.sources[0].parsed, 4);

  const invalidReasons = result.invalid.map((x) => x.reason).join(' ');
  assert.match(invalidReasons, /udp/);
  assert.match(invalidReasons, /scheme/);

  const trackers = await store.getTrackers();
  assert.equal(trackers.size, 2);
  assert.equal(trackers.has('http://tracker.opentrackr.org:1337/announce'), true);
  assert.equal(trackers.has('https://tracker.aburaya.live:443/announce'), true);
});

test('importTrackersFromUrls keeps importing when one source fails', async () => {
  const store = new MemoryStore();
  const tracker = makeTracker(store);
  const result = await tracker.importTrackersFromUrls(
    ['https://bad.example/list', 'https://good.example/list'],
    {
      fetchImpl: async (url) => (String(url).includes('bad.example')
        ? textResponse('boom', 500)
        : textResponse('http://good.example/announce\n'))
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.imported, 1);
  assert.equal(result.sources.length, 2);
  assert.equal(result.sources[0].ok, false);
  assert.equal(result.sources[1].ok, true);
});

test('importTrackersFromUrls fails when all sources fail', async () => {
  const tracker = makeTracker(new MemoryStore());
  const result = await tracker.importTrackersFromUrls(['https://bad.example/list'], {
    fetchImpl: async () => textResponse('down', 503)
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'failed to fetch tracker list');
});

test('importTrackersFromUrls requires at least one source', async () => {
  const tracker = makeTracker(new MemoryStore());
  const result = await tracker.importTrackersFromUrls([]);
  assert.equal(result.ok, false);
  assert.match(result.error, /source/);
});