/*
 * Cloudflare D1 store.
 *
 * WHY: the free KV plan meters writes per key (~1000/day) and lists
 * separately (~1000/day). An announce mutates a torrent row, the tracker usage
 * document and the tracker health document, so a busy tracker burns the daily
 * KV write quota almost immediately. D1 free plan allows ~100k rows written and
 * ~5M rows read per day, which is the right backend for the high-frequency
 * data (announce traffic, tracker usage/priority/health).
 *
 * Layout: one narrow `documents` table holding JSON documents, chosen so the
 * hot path stays at ONE row read + ONE row write per document:
 *
 *   torrent:<infoHash>  one row per torrent (peers / completed / cursor state)
 *   torrent-index       compact list of known info-hashes
 *   trackers            every upstream tracker config (usage, priority, health)
 *   alerts              usage alert rules
 *   sync                tracker-list subscription state
 *
 * This keeps D1 row accounting tiny compared with one row per tracker
 * (1242 trackers would otherwise cost 1242 rows read on every announce).
 *
 * The store is created only when a D1 binding exists (env.BT_DB); otherwise the
 * worker falls back to KvStore. See README "D1" section for setup.
 */

import { Store } from './store.js';

const TABLE = 'documents';

const SQL = {
  createTable:
    'CREATE TABLE IF NOT EXISTS documents (' +
    'key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL' +
    ')',
  get: `SELECT value FROM ${TABLE} WHERE key = ?`,
  getAll: `SELECT key, value FROM ${TABLE} WHERE key IN `, // built per call
  put: `INSERT INTO ${TABLE} (key, value, updated_at) VALUES (?, ?, ?) ` +
       `ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  del: `DELETE FROM ${TABLE} WHERE key = ?`,
  listPrefix: `SELECT key FROM ${TABLE} WHERE key LIKE ?`
};

const TORRENT_PREFIX = 'torrent:';
const INDEX_KEY = 'torrent-index';
const TRACKERS_KEY = 'trackers';
const ALERTS_KEY = 'alerts';
const SYNC_KEY = 'sync';

export class D1Store extends Store {
  constructor({ db, prefix = 'bt-' } = {}) {
    super();
    this._db = db;
    this._prefix = prefix;
    this._indexedHashes = null; // Set<string>, cached torrent index
    this._schemaReady = null;   // Promise, created once per isolate
    this.kind = 'd1';
  }

  _key(name) { return this._prefix + name; }

  /* Small metadata slots (daily priority prune marker, KV migration marker). */
  async getMeta(name) {
    const raw = await this._get('meta:' + name);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  async setMeta(name, value) {
    await this._put('meta:' + name, JSON.stringify(value));
    return value;
  }

  /** Create the table on first use (cached per isolate). */
  ensureSchema() {
    if (!this._db) return Promise.resolve();
    if (!this._schemaReady) {
      this._schemaReady = this._db.prepare(SQL.createTable).run()
        .catch((e) => {
          this._schemaReady = null; // retry on the next call
          throw e;
        });
    }
    return this._schemaReady;
  }

  /* ----------------------- primitives ----------------------- */

  async _get(name) {
    const row = await this._db.prepare(SQL.get).bind(this._key(name)).first();
    return row && typeof row.value === 'string' ? row.value : null;
  }

  async _put(name, value) {
    await this._db.prepare(SQL.put).bind(this._key(name), value, Date.now()).run();
  }

  async _putMany(entries) {
    if (!entries || entries.length === 0) return;
    const now = Date.now();
    const stmts = entries.map(([name, value]) =>
      this._db.prepare(SQL.put).bind(this._key(name), value, now));
    if (typeof this._db.batch === 'function') await this._db.batch(stmts);
    else for (const st of stmts) await st.run();
  }

  async _del(name) {
    await this._db.prepare(SQL.del).bind(this._key(name)).run();
  }

  /* ----------------------- torrents ----------------------- */

  async _readIndex() {
    if (this._indexedHashes) return this._indexedHashes;
    const raw = await this._get(INDEX_KEY);
    if (!raw) {
      this._indexedHashes = new Set();
      return this._indexedHashes;
    }
    try {
      const arr = JSON.parse(raw);
      this._indexedHashes = new Set(Array.isArray(arr) ? arr : []);
    } catch {
      this._indexedHashes = new Set();
    }
    return this._indexedHashes;
  }

  async _writeIndex(hashes) {
    this._indexedHashes = new Set(hashes);
    await this._put(INDEX_KEY, JSON.stringify([...this._indexedHashes]));
  }

  async getTorrent(infoHash) {
    if (!infoHash) return null;
    const raw = await this._get(TORRENT_PREFIX + infoHash);
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw);
      return obj && typeof obj === 'object' ? obj : null;
    } catch {
      return null;
    }
  }

  async getTorrents() {
    const hashes = await this._readIndex();
    const map = new Map();
    if (hashes.size === 0) return map;
    const list = [...hashes];
    /*
     * One statement per torrent, executed as a single D1 batch round-trip.
     * D1 reports rows read, not statements, so this is the cheapest way to
     * load everything the dashboard/stats need.
     */
    const stmts = list.map((h) => this._db.prepare(SQL.get).bind(this._key(TORRENT_PREFIX + h)));
    let rows = [];
    if (typeof this._db.batch === 'function') {
      const results = await this._db.batch(stmts);
      rows = results.map((r) => (r && r.results && r.results[0]) || null);
    } else {
      for (const st of stmts) rows.push(await st.first());
    }
    for (let i = 0; i < list.length; i++) {
      const row = rows[i];
      if (!row || typeof row.value !== 'string') continue;
      try {
        const obj = JSON.parse(row.value);
        if (obj && typeof obj === 'object') map.set(list[i], obj);
      } catch { /* skip */ }
    }
    return map;
  }

  async putTorrent(infoHash, torrent) {
    if (!infoHash) return;
    const entries = [[TORRENT_PREFIX + infoHash, JSON.stringify(torrent)]];
    const hashes = await this._readIndex();
    if (!hashes.has(infoHash)) {
      hashes.add(infoHash);
      entries.push([INDEX_KEY, JSON.stringify([...hashes])]);
    }
    await this._putMany(entries);
  }

  async deleteTorrent(infoHash) {
    if (!infoHash) return;
    await this._del(TORRENT_PREFIX + infoHash);
    const hashes = await this._readIndex();
    if (hashes.delete(infoHash)) await this._writeIndex(hashes);
  }

  /* ----------------------- trackers ----------------------- */

  async _readTrackers() {
    const raw = await this._get(TRACKERS_KEY);
    const map = new Map();
    if (!raw) return map;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [url, cfg] of Object.entries(obj)) map.set(url, cfg);
      }
    } catch (e) { console.error('[tracker] bad D1 tracker document', e); }
    return map;
  }

  async _writeTrackers(map) {
    const obj = {};
    for (const [url, cfg] of map) obj[url] = cfg;
    await this._put(TRACKERS_KEY, JSON.stringify(obj));
  }

  async getTrackers() {
    return this._readTrackers();
  }
  async putTracker(url, config) {
    if (!url) return;
    const map = await this._readTrackers();
    map.set(url, { ...config, url });
    await this._writeTrackers(map);
  }
  async putTrackers(items) {
    if (!items) return;
    const entries = items instanceof Map
      ? [...items.entries()]
      : (Array.isArray(items) ? items.map((cfg) => [cfg && cfg.url, cfg]) : Object.entries(items));
    if (entries.length === 0) return;
    const map = await this._readTrackers();
    for (const [url, cfg] of entries) {
      if (!url || !cfg) continue;
      map.set(url, { ...cfg, url });
    }
    await this._writeTrackers(map);
  }
  async deleteTracker(url) {
    const map = await this._readTrackers();
    if (!map.delete(url)) return;
    await this._writeTrackers(map);
  }
  async deleteTrackers(urls) {
    if (!Array.isArray(urls) || urls.length === 0) return;
    const map = await this._readTrackers();
    let changed = false;
    for (const url of urls) if (map.delete(url)) changed = true;
    if (changed) await this._writeTrackers(map);
  }
  async touchTracker(url) { await this.touchTrackers([url]); }
  async touchTrackers(urls) {
    if (!Array.isArray(urls) || urls.length === 0) return;
    const map = await this._readTrackers();
    const now = Date.now();
    let touched = false;
    for (const url of new Set(urls)) {
      const cfg = map.get(url);
      if (!cfg) continue;
      map.set(url, { ...cfg, lastUsedAt: now });
      touched = true;
    }
    if (touched) await this._writeTrackers(map);
  }

  /* ----------------------- alerts ----------------------- */

  async getAlerts() {
    const raw = await this._get(ALERTS_KEY);
    const map = new Map();
    if (!raw) return map;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        for (const [id, a] of Object.entries(obj)) map.set(id, a);
      }
    } catch { /* ignore */ }
    return map;
  }
  async putAlert(id, config) {
    if (!id) return;
    const map = await this.getAlerts();
    map.set(id, { ...config, id, updatedAt: Date.now() });
    await this._writeAlerts(map);
  }
  async deleteAlert(id) {
    const map = await this.getAlerts();
    if (!map.delete(id)) return;
    await this._writeAlerts(map);
  }
  async _writeAlerts(map) {
    const obj = {};
    for (const [id, a] of map) obj[id] = a;
    await this._put(ALERTS_KEY, JSON.stringify(obj));
  }

  /* ----------------------- subscription state ----------------------- */

  async getSyncState() {
    const raw = await this._get(SYNC_KEY);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  async putSyncState(state) {
    await this._put(SYNC_KEY, JSON.stringify(state));
    return state;
  }
}

/** Schema statement, exported for `wrangler d1 execute` setups. */
export const D1_SCHEMA = SQL.createTable + ';';