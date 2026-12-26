import test from 'node:test';
import assert from 'node:assert/strict';

import { D1Store, D1_SCHEMA } from '../src/d1-store.js';
import { Tracker } from '../src/tracker.js';

/*
 * Minimal in-memory stand-in for the Cloudflare D1 binding API used by
 * D1Store:
 *   db.prepare(sql).bind(...args).first() / .run()
 *   db.batch([statements]) -> [{ results: [...] }]
 * It implements exactly the SQL shapes D1Store issues (see src/d1-store.js),
 * which is enough to exercise the storage semantics without a real D1.
 */
function makeD1() {
  const rows = new Map();
  const log = { statements: 0, batches: 0 };
  let schemaReady = false;

  function run(sql, args) {
    log.statements++;
    const s = sql.trim().replace(/\s+/g, ' ');
    if (/^CREATE TABLE IF NOT EXISTS documents/i.test(s)) { schemaReady = true; return { results: [] }; }
    if (!schemaReady) throw new Error('no such table: documents');
    if (/^SELECT value FROM documents WHERE key = \?$/i.test(s)) {
      const row = rows.get(args[0]);
      return { results: row ? [{ value: row.value }] : [] };
    }
    if (/^INSERT INTO documents/i.test(s)) {
      rows.set(args[0], { value: args[1], updated_at: args[2] });
      return { results: [] };
    }
    if (/^DELETE FROM documents WHERE key = \?$/i.test(s)) {
      rows.delete(args[0]);
      return { results: [] };
    }
    if (/^SELECT key FROM documents WHERE key LIKE \?$/i.test(s)) {
      const prefix = String(args[0]).replace(/%$/, '');
      return { results: [...rows.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) };
    }
    throw new Error('unsupported SQL in fake D1: ' + s);
  }

  function makeStatement(sql, args = []) {
    return {
      _sql: sql, _args: args,
      bind(...a) { return makeStatement(sql, a); },
      async first() {
        const r = run(sql, args);
        return r.results[0] || null;
      },
      async run() { run(sql, args); return { success: true }; }
    };
  }

  return {
    prepare(sql) { return makeStatement(sql); },
    async batch(stmts) {
      log.batches++;
      return stmts.map((st) => {
        const r = run(st._sql, st._args);
        return { results: r.results };
      });
    },
    _rows: rows,
    _log: log
  };
}

test('D1_SCHEMA creates the documents table', () => {
  assert.match(D1_SCHEMA, /CREATE TABLE IF NOT EXISTS documents/);
  assert.match(D1_SCHEMA, /key TEXT PRIMARY KEY/);
});

test('D1Store stores, reads and deletes torrents with an index', async () => {
  const db = makeD1();
  const store = new D1Store({ db });
  await store.ensureSchema();

  const ih = 'a'.repeat(40);
  await store.putTorrent(ih, { infoHash: ih, peers: { '1.1.1.1:6881': { ip: '1.1.1.1', port: 6881, left: 0 } }, completed: 1 });

  // hot path: getTorrent must be a single row read, not a scan
  const one = await store.getTorrent(ih);
  assert.equal(one.infoHash, ih);
  assert.equal(one.peers['1.1.1.1:6881'].port, 6881);

  const all = await store.getTorrents();
  assert.equal(all.size, 1);
  assert.equal(all.get(ih).completed, 1);

  await store.deleteTorrent(ih);
  assert.equal(await store.getTorrent(ih), null);
  assert.equal((await store.getTorrents()).size, 0);
});

test('D1Store keeps multiple torrents isolated', async () => {
  const db = makeD1();
  const store = new D1Store({ db });
  await store.ensureSchema();

  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  await store.putTorrent(a, { infoHash: a, peers: {}, completed: 1 });
  await store.putTorrent(b, { infoHash: b, peers: {}, completed: 2 });

  const all = await store.getTorrents();
  assert.equal(all.size, 2);
  assert.equal(all.get(a).completed, 1);
  assert.equal(all.get(b).completed, 2);
});

test('D1Store round-trips trackers, alerts and subscription state', async () => {
  const db = makeD1();
  const store = new D1Store({ db });
  await store.ensureSchema();

  await store.putTracker('http://a/announce', { url: 'http://a/announce', enabled: true, priority: 47 });
  await store.putTracker('http://b/announce', { url: 'http://b/announce', enabled: true, priority: 50 });
  const trackers = await store.getTrackers();
  assert.equal(trackers.size, 2);
  assert.equal(trackers.get('http://a/announce').priority, 47);

  await store.putTrackers(new Map([['http://c/announce', { url: 'http://c/announce', enabled: true, priority: 52 }]]));
  assert.equal((await store.getTrackers()).size, 3);

  await store.putAlert('cpu', { id: 'cpu', metric: 'torrents', threshold: 10 });
  assert.equal((await store.getAlerts()).get('cpu').threshold, 10);

  await store.putSyncState({ enabled: true, urls: ['https://list'], intervalHours: 24 });
  assert.equal((await store.getSyncState()).intervalHours, 24);

  await store.deleteTracker('http://b/announce');
  assert.equal((await store.getTrackers()).size, 2);
});

test('D1Store works end-to-end as the tracker backend (announce + priority update)', async () => {
  const db = makeD1();
  const store = new D1Store({ db });
  await store.ensureSchema();

  const url = 'http://good.example/announce';
  await store.putTracker(url, { url, enabled: true, addedAt: Date.now(), priority: 50 });

  const adapter = {
    maxUpstreamsPerCall: 40,
    fetchPeersBatch: async (_ih, _params, urls) => ({
      results: urls.map((u) => ({ url: u, ok: true, peers: [{ ip: '9.9.9.9', port: 6881 }] })),
      pendingUrls: [],
      unsupportedUrls: []
    })
  };
  const tracker = new Tracker({ store, interval: 1800, minInterval: 900, trackerId: 'd1-e2e', budgetMs: 4000, adapter });

  const ih = '0123456789abcdef0123456789abcdef01234567';
  const res = await tracker.handleRequest({
    url: `http://t/announce?info_hash=${ih}&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1`
  }, { clientIp: '203.0.113.9' });
  assert.equal(res.status, 200);

  const tor = await store.getTorrent(ih);
  assert.ok(tor, 'torrent persisted in D1');
  // peers are keyed by peer_id; the stored address is the real client IP
  const peer = tor.peers['abcdefghijklmnopqrst'];
  assert.equal(peer.port, 6881);
  assert.equal(peer.ip, '203.0.113.9');

  const cfg = (await store.getTrackers()).get(url);
  assert.equal(cfg.priority, 47, 'peer-returning tracker improved by 3');
});