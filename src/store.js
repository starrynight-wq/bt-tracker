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

  /* Usage alerts (optional) */
  async getAlerts() { return new Map(); }
  async putAlert(id, config) { return undefined; }
  async deleteAlert(id) { return undefined; }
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

  async getTorrents() {
    const map = new Map();
    if (!this._torrentsNS) return map;
    const list = await this._torrentsNS.list({ prefix: this._prefix });
    for (const key of list.keys) {
      const raw = await this._torrentsNS.get(key.name);
      if (!raw) continue;
      try {
        const obj = JSON.parse(raw);
        const ih = key.name.slice(this._prefix.length);
        map.set(ih, obj);
      } catch (e) { console.error('[tracker] bad KV torrent entry', key.name, e); }
    }
    return map;
  }
  async putTorrent(infoHash, torrent) {
    await this._torrentsNS.put(this._k(infoHash), JSON.stringify(torrent));
  }
  async deleteTorrent(infoHash) {
    await this._torrentsNS.delete(this._k(infoHash));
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
    const list = await this._alertsNS.list({ prefix: this._prefix });
    for (const key of list.keys) {
      const raw = await this._alertsNS.get(key.name);
      if (!raw) continue;
      try { map.set(key.name.slice(this._prefix.length), JSON.parse(raw)); } catch {}
    }
    return map;
  }
  async putAlert(id, config) {
    if (!this._alertsNS) return;
    await this._alertsNS.put(this._k(id), JSON.stringify({ ...config, id, updatedAt: Date.now() }));
  }
  async deleteAlert(id) {
    if (!this._alertsNS) return;
    await this._alertsNS.delete(this._k(id));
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
