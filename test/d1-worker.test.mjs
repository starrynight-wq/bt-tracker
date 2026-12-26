import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/worker.js';

/*
 * Worker-level integration test for the D1 backend:
 *   - BT_DB bound -> D1Store is selected
 *   - one-time KV -> D1 migration copies trackers/alerts/subscription
 *   - announce works against D1 and updates priority
 *   - /admin/upstreams/health reports priority + fan-out order
 *   - /admin/upstreams/priorities/reset re-enables priority-disabled trackers
 */

/* ---- tiny fake D1 binding (implements the SQL shapes used by D1Store) ---- */
function makeD1() {
  const rows = new Map();
  let schema = false;
  function run(sql, args) {
    const s = sql.trim().replace(/\s+/g, ' ');
    if (/^CREATE TABLE IF NOT EXISTS documents/i.test(s)) { schema = true; return []; }
    if (!schema) throw new Error('no such table: documents');
    if (/^SELECT value FROM documents WHERE key = \?$/i.test(s)) {
      const row = rows.get(args[0]);
      return row ? [{ value: row.value }] : [];
    }
    if (/^INSERT INTO documents/i.test(s)) {
      rows.set(args[0], { value: args[1], updated_at: args[2] });
      return [];
    }
    if (/^DELETE FROM documents WHERE key = \?$/i.test(s)) { rows.delete(args[0]); return []; }
    throw new Error('unsupported SQL: ' + s);
  }
  function stmt(sql, args = []) {
    return {
      _sql: sql, _args: args,
      bind(...a) { return stmt(sql, a); },
      async first() { return run(sql, args)[0] || null; },
      async run() { run(sql, args); return { success: true }; }
    };
  }
  return {
    prepare(sql) { return stmt(sql); },
    async batch(stmts) { return stmts.map((st) => ({ results: run(st._sql, st._args) })); },
    _rows: rows
  };
}

/* ---- minimal KV namespace (used to seed the pre-migration state) ---- */
class MemoryKV {
  constructor() { this.map = new Map(); }
  async get(key) { return this.map.has(key) ? this.map.get(key) : null; }
  async put(key, value) { this.map.set(key, String(value)); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = '' } = {}) {
    return { keys: [...this.map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
  }
}

function makeEnv({ withD1 = true } = {}) {
  const kvs = { BT_TORRENTS: new MemoryKV(), BT_TRACKERS: new MemoryKV(), BT_ALERTS: new MemoryKV() };
  // make them share one backing map so the legacy single-KV layout works
  const kv = new MemoryKV();
  const env = {
    BT_TORRENTS: kv, BT_TRACKERS: kv, BT_ALERTS: kv,
    BT_INTERVAL: '1800', BT_MIN_INTERVAL: '900', BT_TRACKER_ID: 'd1-test',
    BT_ANNOUNCE_BUDGET_MS: '4000'
  };
  if (withD1) env.BT_DB = makeD1();
  return env;
}

const ADMIN = { Authorization: 'Basic ' + Buffer.from('admin:').toString('base64') };

test('worker uses D1 when BT_DB is bound and migrates KV trackers once', async () => {
  const env = makeEnv();
  const kv = env.BT_TRACKERS;

  /* seed legacy KV state: trackers doc + sync doc */
  await kv.put('bt:__trackers__', JSON.stringify({
    'http://legacy1.example/announce': { url: 'http://legacy1.example/announce', enabled: true, priority: 50 },
    'http://legacy2.example/announce': { url: 'http://legacy2.example/announce', enabled: true, priority: 50 }
  }));
  await kv.put('bt:__sync__', JSON.stringify({ config: { enabled: true, urls: ['https://list'], intervalHours: 24, mode: 'merge' } }));

  const listRes = await worker.fetch(new Request('https://t.test/admin/trackers', { headers: ADMIN }), env);
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.equal(listed.trackers.length, 2, 'KV trackers must be migrated into D1');

  /* marker set so the migration does not repeat */
  const d1keys = [...env.BT_DB._rows.keys()].filter((k) => k === 'bt-meta:kv-migrated');
  assert.equal(d1keys.length, 1, 'migration marker written once');

  /* subscription state migrated too */
  const syncRes = await worker.fetch(new Request('https://t.test/admin/trackers/sync', { headers: ADMIN }), env);
  const sync = await syncRes.json();
  assert.equal(sync.enabled, true);
  assert.deepEqual(sync.urls, ['https://list']);
});

test('announce on D1 stores peers and updates priority; health API exposes order', async () => {
  const env = makeEnv();
  const kv = env.BT_TRACKERS;
  await kv.put('bt:__trackers__', JSON.stringify({
    'http://good.example/announce': { url: 'http://good.example/announce', enabled: true, priority: 60 },
    'http://bad.example/announce': { url: 'http://bad.example/announce', enabled: true, priority: 40 }
  }));

  const ih = '0123456789abcdef0123456789abcdef01234567';
  const res = await worker.fetch(new Request(
    `https://t.test/announce?info_hash=${ih}&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1`,
    { headers: { 'CF-Connecting-IP': '203.0.113.9' } }
  ), env);
  assert.equal(res.status, 200);

  /* torrent was persisted in D1 */
  const keys = [...env.BT_DB._rows.keys()];
  assert.ok(keys.some((k) => k.includes(ih)), 'torrent row written to D1');

  /* health API lists priorities and the fan-out order (low number first) */
  const health = await (await worker.fetch(new Request('https://t.test/admin/upstreams/health', { headers: ADMIN }), env)).json();
  assert.equal(health.ok, true);
  assert.equal(health.count, 2);
  const good = health.trackers.find((t) => t.url === 'http://good.example/announce');
  const bad = health.trackers.find((t) => t.url === 'http://bad.example/announce');
  /*
   * The worker builds its own Cloudflare adapter, so example.com upstreams are
   * really attempted and fail here. No conforming result -> +2 each:
   *   60 -> 62 and 40 -> 42. The relative order is unchanged.
   */
  assert.equal(good.priority, 62, 'initial 60 + 2 for an unreachable upstream');
  assert.equal(bad.priority, 42, 'initial 40 + 2 for an unreachable upstream');
  assert.deepEqual(health.fanOutOrder.map((x) => x.url), ['http://bad.example/announce', 'http://good.example/announce'],
    'fan-out order is priority ascending (low number first)');
  assert.equal(health.byPriorityBand.normal, 1, '42 is in the normal band (21-60)');
  assert.equal(health.byPriorityBand.low, 1, '62 is in the low band (61-99)');
});

test('reset priorities re-enables priority-disabled trackers', async () => {
  const env = makeEnv();
  /* directly seed D1 after schema creation via a first worker call */
  await worker.fetch(new Request('https://t.test/stats'), env);
  const store = new (await import('../src/d1-store.js')).D1Store({ db: env.BT_DB });
  await store.ensureSchema();
  await store.putTracker('http://dead.example/announce', {
    url: 'http://dead.example/announce', enabled: false, priority: 100, disabledBy: 'priority'
  });
  await store.putTracker('http://manual.example/announce', {
    url: 'http://manual.example/announce', enabled: false, priority: 50
  });

  const res = await worker.fetch(new Request('https://t.test/admin/upstreams/priorities/reset', { method: 'POST', headers: ADMIN }), env);
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.ok, true);
  assert.ok(out.reenabled >= 1);

  const trackers = await store.getTrackers();
  const dead = trackers.get('http://dead.example/announce');
  assert.equal(dead.priority, 50);
  assert.equal(dead.enabled, true, 'priority kill switch is cleared');
  assert.equal(dead.disabledBy, undefined);
  const manual = trackers.get('http://manual.example/announce');
  assert.equal(manual.enabled, false, 'manually disabled trackers stay disabled');
});