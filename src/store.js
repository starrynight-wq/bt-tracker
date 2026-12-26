'use strict';

/*
 * Storage layer for the tracker (runtime-agnostic).
 *
 * This module must stay free of Node.js-only imports so it can be bundled
 * for Cloudflare Workers and Pages Functions. The Node/Replit file store
 * lives in ./file-store.js instead.
 *
 * Store interface (all methods return Promises so both sync in-memory and
 * async KV/file backends share one API):
 *   getTorrents()          -> Map<infoHashHex, Torrent>
 *   putTorrent(infoHash, torrent)
 *   deleteTorrent(infoHash)
 *   getTrackers()          -> Map<url, TrackerConfig>
 *   putTracker(url, config)
 *   deleteTracker(url)
 *   touchTracker(url)      -> update lastUsedAt of an existing tracker (no-op if missing)
 *   close()
 *
 * Torrent shape:
 *   {
 *     infoHash: string,          // hex
 *     name?: string,
 *     createdAt: number,
 *     updatedAt: number,
 *     peers: Map<peerId, Peer>,  // serialized as object in JSON
 *     completed: number,
 *     // Upstream aggregation state, persisted per infohash (audit item 3):
 *     pendingUpstreams?: string[], // upstream URLs still to query (Cloudflare 40-cap / budget skip)
 *     bootstrapUntil?: number      // short-interval bootstrap deadline (epoch ms)
 *   }
 * The aggregation state lives on the torrent record so it works with all three
 * backends through the existing getTorrents()/putTorrent(infoHash, ...) API.
 * Peer shape:
 *   {
 *     peerId: string,
 *     ip: string,
 *     port: number,
 *     left: number,
 *     uploaded: number,
 *     downloaded: number,
 *     event: string,             // started | stopped | completed | ''
 *     lastAnnounce: number
 *   }
 * TrackerConfig shape:
 *   {
 *     url: string,
 *     enabled: boolean,
 *     addedAt: number,
 *     note?: string,
 *     lastUsedAt?: number   // timestamp of last successful external fetch (ms)
 *   }
 */

function now() { return Date.now(); }

function emptyTorrent(infoHash) {
  return {
    infoHash,
    createdAt: now(),
    updatedAt: now(),
    peers: {},
    completed: 0
  };
}

export class Store {
  async getTorrents() { throw new Error('not implemented'); }
  async putTorrent(infoHash, torrent) { throw new Error('not implemented'); }
  async deleteTorrent(infoHash) { throw new Error('not implemented'); }
  async getTrackers(options = {}) { throw new Error('not implemented'); }
  async putTracker(url, config) { throw new Error('not implemented'); }
  /*
   * Batch put (Map<url, config> or array of configs). Backends that charge
   * per-key writes (Cloudflare KV) override this to persist the whole tracker
   * set with a single write.
   */
  async putTrackers(items) {
    if (!items) return;
    const entries = items instanceof Map
      ? items.entries()
      : (Array.isArray(items) ? items.map((cfg) => [cfg && cfg.url, cfg]) : Object.entries(items));
    for (const [url, cfg] of entries) {
      if (!url || !cfg) continue;
      await this.putTracker(url, cfg);
    }
  }
  async deleteTracker(url) { throw new Error('not implemented'); }
  /* Batch delete (used by subscription "replace" mode). */
  async deleteTrackers(urls) {
    if (!Array.isArray(urls) || urls.length === 0) return;
    for (const url of urls) await this.deleteTracker(url);
  }
  async touchTracker(url) { return undefined; }
  /* Mark several trackers as just used (dashboard usage stats). */
  async touchTrackers(urls) {
    if (!Array.isArray(urls) || urls.length === 0) return;
    await Promise.allSettled(urls.map((url) => this.touchTracker(url)));
  }
  async close() { return undefined; }

  /*
   * Tracker-list subscription state (auto-updating tracker list).
   * Kept as its own document so a periodic refresh does not rewrite the whole
   * tracker document just to read/write subscription metadata.
   * Backends override the two primitives below.
   */
  async getSyncState() {
    const raw = await this._readSyncDocument();
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  async putSyncState(state) {
    await this._writeSyncDocument(JSON.stringify(state));
    return state;
  }
  async _readSyncDocument() { return null; }
  async _writeSyncDocument() { return undefined; }

  /*
   * Generic small key/value metadata (JSON values), used for low-frequency
   * bookkeeping such as the daily priority-prune marker. Backends override the
   * two primitives below.
   */
  async getMeta(name) {
    const raw = await this._readMetaDocument(name);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  async setMeta(name, value) {
    await this._writeMetaDocument(name, JSON.stringify(value));
    return value;
  }
  async _readMetaDocument() { return null; }
  async _writeMetaDocument() { return undefined; }

  /* Usage alerts (optional) */
  async getAlerts() { return new Map(); }
  async putAlert(id, config) { return undefined; }
  async deleteAlert(id) { return undefined; }

  /*
   * Optional fast path: read ONE torrent without scanning. Backends that store
   * torrents individually override this; the default falls back to getTorrents().
   */
  async getTorrent(infoHash) {
    const all = await this.getTorrents();
    return all.get(infoHash) || null;
  }
}

/* ------------------------------------------------------------------ */
/* In-memory store (tests / single instance)                          */
/* ------------------------------------------------------------------ */

export class MemoryStore extends Store {
  constructor() {
    super();
    this._torrents = new Map();
    this._trackers = new Map();
    this._alerts = new Map();
    this._syncState = null;
    this._meta = new Map();
  }

  async getTorrents() {
    return new Map(this._torrents);
  }
  async putTorrent(infoHash, torrent) {
    this._torrents.set(infoHash, { ...torrent, peers: { ...(torrent.peers || {}) } });
  }
  async deleteTorrent(infoHash) {
    this._torrents.delete(infoHash);
  }
  async getTrackers() { return new Map(this._trackers); }
  async putTracker(url, config) {
    this._trackers.set(url, { ...config, url });
  }
  async deleteTracker(url) {
    this._trackers.delete(url);
  }
  async touchTracker(url) {
    const cfg = this._trackers.get(url);
    if (cfg) this._trackers.set(url, { ...cfg, lastUsedAt: Date.now() });
  }
  async getAlerts() {
    return new Map(this._alerts);
  }
  async putAlert(id, config) {
    this._alerts.set(id, { ...config, id, updatedAt: Date.now() });
  }
  async deleteAlert(id) {
    this._alerts.delete(id);
  }

  async _readSyncDocument() { return this._syncState; }
  async _writeSyncDocument(raw) { this._syncState = raw; }
  async _readMetaDocument(name) { return this._meta.has(name) ? this._meta.get(name) : null; }
  async _writeMetaDocument(name, raw) { this._meta.set(name, raw); }
}

/* ------------------------------------------------------------------ */
/* Cloudflare KV store                                                */
/* ------------------------------------------------------------------ */

export class KvStore extends Store {
  constructor({ torrentsNamespace, trackersNamespace, alertsNamespace, prefix = 'bt:' }) {
    super();
    this._torrentsNS = torrentsNamespace;
    this._trackersNS = trackersNamespace;
    this._alertsNS = alertsNamespace;
    this._prefix = prefix;
    /*
     * Upstream trackers are stored as ONE JSON document instead of one KV key
     * per tracker. This keeps Cloudflare free-plan usage tiny:
     *   - importing 1000 trackers = 1 read + 1 write (not 1000 writes)
     *   - marking N used trackers per announce = 1 read + 1 write
     *   - getTrackers() = 1 read (previously list + one get per tracker)
     * Legacy deployments that stored one key per tracker are migrated lazily
     * on the first read (see _readTrackers); old keys are left in place.
     */
    this._trackersKey = prefix + '__trackers__';
    this._syncKey = prefix + '__sync__';
    /*
     * Torrents and alerts are also stored as single documents, for the same
     * reason: KV list() is metered separately (1000/day, account-wide) and the
     * old per-key layout needed a list() + N gets on every request, which
     * exhausted the list quota and made every endpoint fail with
     * "internal error" (KV error 10048).
     */
    this._torrentsKey = prefix + '__torrents__';
    this._alertsKey = prefix + '__alerts__';
    /* Short per-isolate cache so dashboard polling does not re-read on every tab. */
    this._torrentsCacheTtlMs = 2000;
    this._torrentsCache = null; // { map: Map, until: number }
    this._indexedHashes = null; // Set<string>, cached torrent-index contents
    /*
     * In-memory fallback used when the legacy->single-document migration cannot
     * be persisted (e.g. Cloudflare free-plan daily write quota is exhausted).
     * Reads keep working from this cache until the next UTC midnight, instead
     * of repeating the expensive legacy scan on every request.
     */
    this._legacyCache = null; // { map: Map, until: number }
  }

  _nextUtcMidnight() {
    const now = new Date();
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
    return midnight;
  }

  _k(key) { return this._prefix + key; }

  /*
   * Cloudflare free plan: KV `list()` is a separately metered operation (1000/day
   * for the whole account). getTorrents()/getAlerts() used to call list() on
   * EVERY request, so normal dashboard polling and announce traffic exhausted
   * the list quota and every endpoint started returning `internal error`
   * (error 10048 on list). Reading and writing a single fixed key removes the
   * scan entirely.
   */
  async _readJsonDocument(namespace, key) {
    if (!namespace) return null;
    const raw = await namespace.get(key);
    if (raw === null || raw === undefined) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  async _writeJsonDocument(namespace, key, value) {
    if (!namespace) return;
    await namespace.put(key, JSON.stringify(value));
  }

  /*
   * Torrent storage: per-infohash key + compact hash index.
   *
   * Why not one big document? A naive read-modify-write of a single torrent
   * document loses updates when two different info hashes announce at the same
   * moment (KV has no transactions). Why not the old per-key + list() layout?
   * Because KV `list()` is metered separately (1000/day account-wide) and was
   * being exhausted by dashboard polling, which made every endpoint return
   * "internal error" (KV error 10048).
   *
   * Hybrid used here:
   *   bt:<infohash>          one key per torrent   -> isolated writes
   *   bt:__torrent_index__   JSON array of hashes  -> no list() needed
   * Reads fetch the index once, then the referenced torrent keys. That is
   * O(torrents) gets with no list() scan at all.
   */
  async getTorrents() {
    const map = new Map();
    if (!this._torrentsNS) return map;
    const cached = this._torrentsCache;
    if (cached && Date.now() < cached.until) return new Map(cached.map);
    try {
      const index = await this._readTorrentIndex();
      const hashes = Array.isArray(index) ? index : [];
      /* Bounded fans-out: a tracker has a handful of torrents in practice. */
      const results = await Promise.allSettled(hashes.map(async (ih) => [ih, await this._getTorrentValue(ih)]));
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        const [ih, tor] = r.value;
        if (tor) map.set(ih, tor);
      }
    } catch (e) {
      console.error('[tracker] torrent index read failed', e && (e.message || e));
      if (cached) return new Map(cached.map);
      return map;
    }
    this._torrentsCache = { map: new Map(map), until: Date.now() + this._torrentsCacheTtlMs };
    return map;
  }

  async _getTorrentValue(infoHash) {
    const raw = await this._torrentsNS.get(this._k(infoHash));
    if (raw === null || raw === undefined) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  /* Fast path: one KV get for the announcing torrent (no index read). */
  async getTorrent(infoHash) {
    if (!this._torrentsNS) return null;
    const cached = this._torrentsCache;
    if (cached && Date.now() < cached.until && cached.map.has(infoHash)) return cached.map.get(infoHash);
    try {
      return await this._getTorrentValue(infoHash);
    } catch {
      return null;
    }
  }

  async _readTorrentIndex() {
    const doc = await this._readJsonDocument(this._torrentsNS, this._torrentsKey);
    if (Array.isArray(doc)) return doc;
    return [];
  }

  async _addToTorrentIndex(infoHash) {
    const index = await this._readTorrentIndex();
    if (index.includes(infoHash)) return;
    index.push(infoHash);
    await this._writeJsonDocument(this._torrentsNS, this._torrentsKey, index);
    if (this._indexedHashes) this._indexedHashes.add(infoHash);
  }

  async putTorrent(infoHash, torrent) {
    if (!this._torrentsNS) return;
    /* Isolated write: never touches other torrents. */
    await this._torrentsNS.put(this._k(infoHash), JSON.stringify(torrent));
    /*
     * Register the hash in the index, but only when it is not already there.
     * The known-hash set is cached per isolate so a steady announce stream does
     * not pay an extra KV read + write on every request; it is refreshed from
     * the index whenever the cache is cold.
     */
    try {
      if (!this._indexedHashes) {
        this._indexedHashes = new Set(await this._readTorrentIndex());
      }
      if (!this._indexedHashes.has(infoHash)) {
        const index = [...this._indexedHashes, infoHash];
        await this._writeJsonDocument(this._torrentsNS, this._torrentsKey, index);
        this._indexedHashes.add(infoHash);
      }
    } catch (e) {
      console.error('[tracker] torrent index update failed', e && (e.message || e));
    }
    if (this._torrentsCache) this._torrentsCache.until = 0;
  }

  async deleteTorrent(infoHash) {
    if (!this._torrentsNS) return;
    try { await this._torrentsNS.delete(this._k(infoHash)); } catch { /* ignore */ }
    try {
      const index = await this._readTorrentIndex();
      if (index.includes(infoHash)) {
        await this._writeJsonDocument(this._torrentsNS, this._torrentsKey, index.filter((h) => h !== infoHash));
      }
    } catch { /* ignore */ }
    if (this._torrentsCache) this._torrentsCache.until = 0;
  }

  /* ----------------------- trackers (single document) ----------------------- */

  _serializeTrackers(map) {
    const obj = {};
    for (const [url, cfg] of map) obj[url] = cfg;
    return JSON.stringify(obj);
  }

  _parseTrackers(raw) {
    const map = new Map();
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [url, cfg] of Object.entries(obj)) map.set(url, cfg);
      }
    } catch (e) { console.error('[tracker] bad KV tracker document', e); }
    return map;
  }

  async _readTrackers({ writeEmptyMarker = false } = {}) {
    const empty = { map: new Map(), migrated: false };
    if (!this._trackersNS) return empty;
    if (this._legacyCache && Date.now() < this._legacyCache.until) {
      return { map: this._legacyCache.map, migrated: false, cached: true };
    }
    const raw = await this._trackersNS.get(this._trackersKey);
    if (raw !== null && raw !== undefined) {
      this._legacyCache = null;
      return { map: this._parseTrackers(raw), migrated: false };
    }

    // Lazy migration from the legacy one-key-per-tracker layout.
    const list = await this._trackersNS.list({ prefix: this._prefix });
    const map = new Map();
    for (const key of list.keys) {
      if (key.name === this._trackersKey || key.name.startsWith(this._prefix + '__')) continue;
      const value = await this._trackersNS.get(key.name);
      if (value === null || value === undefined) continue;
      const url = key.name.slice(this._prefix.length);
      try {
        const cfg = JSON.parse(value);
        map.set(url, { ...cfg, url: cfg.url || url });
      } catch { /* skip malformed legacy entry */ }
    }
    if (map.size > 0) {
      // One write compacts the legacy keys; old keys are ignored afterwards.
      try {
        await this._trackersNS.put(this._trackersKey, this._serializeTrackers(map));
        this._legacyCache = null;
        return { map, migrated: true };
      } catch (e) {
        /*
         * Cloudflare free plan: the daily write quota may already be exhausted
         * (KV error 10048). Do not fail reads; serve the migrated map from this
         * isolate until the quota resets, then persist it on a later read.
         */
        console.error('[tracker] tracker migration write failed (will retry after quota reset)', e && (e.message || e));
        this._legacyCache = { map, until: this._nextUtcMidnight() };
        return { map, migrated: false, cached: true };
      }
    }

    /*
     * No config document and no legacy keys: persist an empty document once so
     * subsequent reads (e.g. every announce on a tracker with zero upstreams)
     * are a single get instead of a get + list probe. Write paths skip this
     * marker because they overwrite the document anyway.
     */
    if (writeEmptyMarker) {
      try { await this._trackersNS.put(this._trackersKey, '{}'); } catch { /* best effort */ }
    }
    return { map, migrated: false };
  }

  async _writeTrackers(map) {
    if (!this._trackersNS) return;
    await this._trackersNS.put(this._trackersKey, this._serializeTrackers(map));
  }

  async getTrackers(options = {}) {
    const { map } = await this._readTrackers({ writeEmptyMarker: options.writeEmptyMarker !== false });
    return map;
  }
  async putTracker(url, config) {
    if (!this._trackersNS) return;
    const { map } = await this._readTrackers();
    map.set(url, { ...config, url });
    await this._writeTrackers(map);
  }
  async putTrackers(items) {
    if (!this._trackersNS || !items) return;
    const entries = items instanceof Map
      ? [...items.entries()]
      : (Array.isArray(items) ? items.map((cfg) => [cfg && cfg.url, cfg]) : Object.entries(items));
    if (entries.length === 0) return;
    const { map } = await this._readTrackers();
    for (const [url, cfg] of entries) {
      if (!url || !cfg) continue;
      map.set(url, { ...cfg, url });
    }
    await this._writeTrackers(map);
  }
  async deleteTracker(url) {
    if (!this._trackersNS) return;
    const { map } = await this._readTrackers();
    if (!map.delete(url)) return;
    await this._writeTrackers(map);
  }
  async deleteTrackers(urls) {
    if (!this._trackersNS || !Array.isArray(urls) || urls.length === 0) return;
    const { map } = await this._readTrackers();
    let changed = false;
    for (const url of urls) {
      if (map.delete(url)) changed = true;
    }
    if (changed) await this._writeTrackers(map);
  }
  async touchTracker(url) {
    if (!this._trackersNS) return;
    const { map } = await this._readTrackers();
    const cfg = map.get(url);
    if (!cfg) return;
    map.set(url, { ...cfg, lastUsedAt: Date.now() });
    await this._writeTrackers(map);
  }
  async touchTrackers(urls) {
    if (!this._trackersNS || !Array.isArray(urls) || urls.length === 0) return;
    const { map } = await this._readTrackers();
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

  async getAlerts() {
    const map = new Map();
    if (!this._alertsNS) return map;
    /* Single document (same reason as torrents: list() is a metered operation). */
    const obj = await this._readJsonDocument(this._alertsNS, this._alertsKey);
    if (obj && typeof obj === 'object') {
      for (const [id, a] of Object.entries(obj)) map.set(id, a);
    }
    return map;
  }
  async putAlert(id, config) {
    if (!this._alertsNS) return;
    let obj = null;
    try { obj = await this._readJsonDocument(this._alertsNS, this._alertsKey); } catch { obj = null; }
    const all = (obj && typeof obj === 'object') ? obj : {};
    all[id] = { ...config, id, updatedAt: Date.now() };
    await this._writeJsonDocument(this._alertsNS, this._alertsKey, all);
  }
  async deleteAlert(id) {
    if (!this._alertsNS) return;
    let obj = null;
    try { obj = await this._readJsonDocument(this._alertsNS, this._alertsKey); } catch { obj = null; }
    if (!obj || typeof obj !== 'object' || !(id in obj)) return;
    delete obj[id];
    await this._writeJsonDocument(this._alertsNS, this._alertsKey, obj);
  }

  /* Subscription state: one dedicated KV key (1 read / 1 write per refresh). */
  async _readSyncDocument() {
    if (!this._trackersNS) return null;
    const raw = await this._trackersNS.get(this._syncKey);
    return raw === undefined ? null : raw;
  }
  async _writeSyncDocument(raw) {
    if (!this._trackersNS) return;
    await this._trackersNS.put(this._syncKey, raw);
  }

  /* Metadata slots: one dedicated KV key each, namespaced under bt:__meta__: . */
  async _readMetaDocument(name) {
    if (!this._trackersNS) return null;
    const raw = await this._trackersNS.get(this._prefix + '__meta__:' + name);
    return raw === undefined ? null : raw;
  }
  async _writeMetaDocument(name, raw) {
    if (!this._trackersNS) return;
    await this._trackersNS.put(this._prefix + '__meta__:' + name, raw);
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                            */
/* ------------------------------------------------------------------ */

/* Serialize/deserialize peers map for JSON round trips */
export function serializeTorrent(t) {
  return {
    infoHash: t.infoHash,
    name: t.name,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    peers: t.peers || {},
    completed: t.completed
  };
}
export function deserializeTorrent(obj) {
  return {
    infoHash: obj.infoHash,
    name: obj.name,
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
    peers: obj.peers || {},
    completed: obj.completed || 0
  };
}
