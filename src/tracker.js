'use strict';

/*
 * BitTorrent tracker core (HTTP/HTTPS announce + scrape).
 *
 * Works in Node.js (Replit) and Cloudflare Workers/Pages: platform-specific
 * transport details live behind an injected adapter (src/adapters/*.js).
 *
 * Announce request query parameters (standard):
 *   info_hash (20 bytes), peer_id (20 bytes), ip, port,
 *   uploaded, downloaded, left, event (started|stopped|completed|empty),
 *   compact (0/1), numwant, no_peer_id (0/1), supportcrypto, ipv6
 *
 * Response (bencoded dict):
 *   d
 *     complete: <int>      // seeders count
 *     incomplete: <int>    // leechers count
 *     interval: <int>      // announce interval seconds
 *     min interval: <int>
 *     tracker id: <str>    (optional)
 *     peers: <compact bytes> or <list of dicts>
 *   e
 *
 * ---------------------------------------------------------------------------
 * AGGREGATION AUDIT (2026-11-26, before this refactor):
 *   1. Upstream querying was SERIAL: `for (const [url, cfg] of trackers)` with
 *      `await this._fetchExternal(url, ...)` inside the loop. One dead upstream
 *      delayed every later upstream, so N dead trackers could take N × timeout.
 *   2. worker.js `externalFetch` had NO AbortSignal.timeout at all (the Node
 *      server used 8 s per request, but serially). A hanging fetch could hang
 *      the whole announce.
 *   3. store.js had no per-infohash aggregation state: torrent records only
 *      carried peers/completed. `pendingUpstreams` and `bootstrapUntil` are now
 *      persisted on the torrent record (still keyed by infohash via
 *      getTorrents/putTorrent, so all three store backends support it).
 *   4. DEFAULT_INTERVAL was 1800 s, DEFAULT_MIN_INTERVAL was 900 s.
 *
 * Aggregation is now BUDGET-DRIVEN: announce() gives the adapter a batch of
 * upstream URLs plus a wall-clock budget (default 8000 ms, leaving ~2 s of the
 * client's ~10 s receive timeout). The adapter resolves within the budget using
 * Promise.allSettled + a bounded connection pool, and returns whatever settled.
 * URLs not queried in time are stored as pendingUpstreams and retried on the
 * next announce. While pending upstreams remain, a short bootstrap interval
 * (120 s) is advertised so the client re-announces soon; once the pending list
 * is cleared (or the bootstrap window expires) the normal interval is restored.
 *
 * NOTE: this project is NOT a general-purpose proxy. It only performs
 * BitTorrent tracker announce aggregation for its own clients.
 * ---------------------------------------------------------------------------
 */

import { encode, encodeStr } from './bencode.js';
import { serializeTorrent, deserializeTorrent } from './store.js';
import { parseRawQuery } from './http-query.js';
import {
  normalizeSyncConfig,
  emptySyncState,
  maybeRefresh as maybeRefreshSync,
  runSyncRefresh,
  isRefreshDue,
  SYNC_MODE_MERGE,
  SYNC_MODE_REPLACE
} from './tracker-list-sync.js';
import {
  HEALTH_STATE,
  emptyHealth,
  classifyResult,
  isTrackerAvailable,
  describeHealth,
  recordOutcome,
  maintainHealth,
  markLongtermUnavailable
} from './tracker-health.js';
import {
  INITIAL_PRIORITY,
  PRIORITY_OUTCOME,
  DAILY_PRUNE_RATIO,
  DAILY_PRUNE_TIE_MAX_FACTOR,
  classifyPriorityOutcome,
  applyPriority,
  clampPriority,
  priorityBand,
  orderByPriority,
  selectDailyWorst
} from './tracker-priority.js';
import {
  fetchTrackerLists,
  parseTrackerListText,
  MAX_TRACKER_LIST_SOURCES,
  MAX_TRACKER_LIST_URLS
} from './tracker-list.js';

const DEFAULT_INTERVAL = 1800;   // 30 min
const DEFAULT_MIN_INTERVAL = 900; // 15 min
const MAX_NUMWANT = 200;
const DEFAULT_NUMWANT = 50;
const PEER_TTL_MS = 30 * 60 * 1000; // peers expire after 30 min silence
const COMPACT_PEER = 6;   // 4 ip + 2 port

/* Budget-driven aggregation (see header). */
const DEFAULT_BUDGET_MS = 8000;          // client receive timeout ~10 s -> 2 s margin
const BOOTSTRAP_INTERVAL = 120;          // seconds, only while upstream results are incomplete
const BOOTSTRAP_WINDOW_FACTOR = 5;       // bootstrapUntil = now + 5 * BOOTSTRAP_INTERVAL
const MAX_PENDING_UPSTREAMS = 2000;      // cap persisted pending list size (rotation keeps it small in practice)
const MIN_BUDGET_MS = 250;
const MAX_BUDGET_MS = 30000;

function isCompact(val) {
  // compact=1 means compact peer list
  return val === 1 || val === '1' || val === true;
}

/*
 * Validate an upstream tracker URL for import.
 * Returns null when valid, otherwise a human readable reason.
 * udp:// trackers are rejected because neither adapter can fetch them.
 */
function validateTrackerUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return 'missing url';
  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return 'invalid url';
  }
  if (parsed.protocol === 'udp:') return 'unsupported udp:// tracker (UDP is not available)';
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `unsupported scheme: ${parsed.protocol}`;
  }
  return null;
}

function parseQuery(urlStr) {
  const u = new URL(urlStr);
  const q = {};
  for (const [k, v] of u.searchParams) {
    if (!(k in q)) q[k] = v;
    else if (Array.isArray(q[k])) q[k].push(v);
    else q[k] = [q[k], v];
  }
  return { url: u, query: q };
}

function hexInfoHash(raw) {
  // raw may be Uint8Array (20 bytes) or a latin-1 string of raw bytes
  if (raw instanceof Uint8Array) {
    let s = '';
    for (const b of raw) s += (b < 16 ? '0' : '') + b.toString(16);
    return s;
  }
  if (typeof raw === 'string') {
    // already-hex 40 chars (non-standard but convenient for curl/testing)
    if (/^[0-9a-fA-F]{40}$/.test(raw)) return raw.toLowerCase();
    /*
     * parseRawQuery() gives us one char per BYTE (latin-1), so charCodeAt is the
     * byte value. This is the standard path for real BitTorrent clients.
     */
    let s = '';
    for (let i = 0; i < raw.length; i++) {
      const b = raw.charCodeAt(i) & 0xff;
      s += (b < 16 ? '0' : '') + b.toString(16);
    }
    return s;
  }
  return '';
}

function hexToBytes(hex) {
  const clean = String(hex).replace(/[^0-9a-fA-F]/g, '');
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/* latin-1 string (one char per byte) -> raw bytes, for bencode output. */
function latin1ToBytes(latin1) {
  const out = new Uint8Array(latin1.length);
  for (let i = 0; i < latin1.length; i++) out[i] = latin1.charCodeAt(i) & 0xff;
  return out;
}

function ipToBytes(ip) {
  // IPv4 dotted -> 4 bytes; IPv6 -> 16 bytes; else null
  const parts = ip.split('.');
  if (parts.length === 4 && parts.every(p => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)) {
    return new Uint8Array(parts.map(Number));
  }
  // very light IPv6 support: accept colon-containing, return 16 zero bytes placeholder
  // (full inet_pton not implemented; callers should only compact IPv4 unless sure)
  if (ip.includes(':')) return null;
  return null;
}

/*
 * A peer address is only useful to a BitTorrent client when it is a routable
 * address with a real port. Placeholder / invalid addresses must never be
 * announced: a 0.0.0.0 entry makes clients log connection errors and some
 * clients reject the whole peer list.
 *
 * IPv6 matters in practice: many real clients (e.g. BitComet on a dual-stack
 * connection) announce over IPv6, and the tracker used to drop every one of
 * those peers because only IPv4 dotted-quad addresses were accepted.
 */
function isUsablePeerAddress(ip, port) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
  if (typeof ip !== 'string' || ip.length === 0) return false;

  /* IPv6 literal (may include a scope id; strip it) */
  if (ip.includes(':')) {
    const bare = ip.split('%')[0].toLowerCase();
    if (bare === '::' || bare === '::1') return false;          // unspecified / loopback
    if (bare.startsWith('fe80:')) return false;                  // link-local
    if (bare.startsWith('fc') || bare.startsWith('fd')) return false; // unique-local
    if (bare.startsWith('ff')) return false;                     // multicast
    /* Require at least two colons so a stray "a:b" string is not treated as v6. */
    if ((bare.match(/:/g) || []).length < 2) return false;
    return true;
  }

  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = nums;
  if (a === 0) return false;                              // 0.0.0.0/8 "this network"
  if (a === 127) return false;                            // loopback
  if (a === 10) return false;                             // private
  if (a === 172 && b >= 16 && b <= 31) return false;      // private
  if (a === 192 && b === 168) return false;               // private
  if (a === 169 && b === 254) return false;               // link-local
  if (a === 100 && b >= 64 && b <= 127) return false;     // CGNAT
  if (a >= 224) return false;                             // multicast / reserved / 255.x
  return true;
}

/* True when the address is an IPv6 literal that cannot be expressed in the
 * 6-byte compact IPv4 peer format. */
function isIpv6Address(ip) {
  return typeof ip === 'string' && ip.includes(':');
}

/* Expand an IPv6 literal into its 16 bytes (returns null when not parseable). */
function ipv6ToBytes(ip) {
  if (typeof ip !== 'string') return null;
  let s = ip.split('%')[0];
  if (!s.includes(':')) return null;
  /* Embedded IPv4 tail, e.g. ::ffff:1.2.3.4 */
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const b = ipToBytes(tail);
    if (!b) return null;
    s = s.slice(0, lastColon + 1) + '0:0';
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - rest.length;
  if (missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(groups[i])) return null;
    const v = parseInt(groups[i], 16);
    out[i * 2] = (v >> 8) & 0xff;
    out[i * 2 + 1] = v & 0xff;
  }
  return out;
}

function peersToCompact(peers) {
  // peers: array of {ip, port} -> compact IPv4 list (6 bytes per peer)
  const parts = [];
  for (const p of peers) {
    if (!isUsablePeerAddress(p.ip, p.port)) continue;
    if (isIpv6Address(p.ip)) continue; // IPv6 goes in peers6
    const b = ipToBytes(p.ip);
    if (!b) continue;
    const port = Number(p.port);
    const chunk = new Uint8Array(COMPACT_PEER);
    chunk.set(b, 0);
    chunk[4] = (port >> 8) & 0xff;
    chunk[5] = port & 0xff;
    parts.push(chunk);
  }
  if (parts.length === 0) return new Uint8Array(0);
  return parts.reduce((a, b) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  });
}

/*
 * Compact IPv6 peer list: 16 address bytes + 2 port bytes per peer.
 * Clients on dual-stack connections (and IPv6-only clients) only see IPv6
 * peers through this field, so dropping it would hide those peers entirely.
 */
function peersToCompact6(peers) {
  const parts = [];
  for (const p of peers) {
    if (!isUsablePeerAddress(p.ip, p.port)) continue;
    if (!isIpv6Address(p.ip)) continue;
    const b = ipv6ToBytes(p.ip);
    if (!b) continue;
    const port = Number(p.port);
    const chunk = new Uint8Array(COMPACT_PEER + 12);
    chunk.set(b, 0);
    chunk[16] = (port >> 8) & 0xff;
    chunk[17] = port & 0xff;
    parts.push(chunk);
  }
  if (parts.length === 0) return new Uint8Array(0);
  return parts.reduce((a, b) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  });
}

/*
 * Tracker class. One instance per runtime.
 * store: Store instance
 * adapter: { fetchPeersBatch(infoHash, peerParams, upstreamUrls, budgetMs) } (injected)
 *   Node: src/adapters/node.js, Cloudflare: src/adapters/cloudflare.js
 * options: { interval, minInterval, trackerId, budgetMs }
 */
export class Tracker {
  constructor({ store, adapter, interval = DEFAULT_INTERVAL,
               minInterval = DEFAULT_MIN_INTERVAL, trackerId = 'bt-tracker',
               budgetMs = DEFAULT_BUDGET_MS,
               dailyPruneTieMaxFactor = DAILY_PRUNE_TIE_MAX_FACTOR } = {}) {
    this._store = store;
    this._adapter = adapter || null;
    this._interval = interval;
    this._minInterval = minInterval;
    this._trackerId = trackerId;
    this._dailyPruneTieMaxFactor = Number.isFinite(Number(dailyPruneTieMaxFactor))
      ? Math.max(0, Number(dailyPruneTieMaxFactor))
      : DAILY_PRUNE_TIE_MAX_FACTOR;
    this._budgetMs = Math.min(Math.max(Number(budgetMs) || DEFAULT_BUDGET_MS, MIN_BUDGET_MS), MAX_BUDGET_MS);
    this._stats = { announces: 0, scrapes: 0, errors: 0, startedAt: Date.now() };
    /*
     * Upstream forwarding counters. These distinguish the two very different
     * failure modes people hit:
     *   queried === 0            -> no upstream configured / no adapter
     *   queried > 0, peers === 0 -> upstreams answered but returned no peers
     */
    this._upstreamStats = {
      announcesWithUpstreams: 0,
      queried: 0,
      succeeded: 0,
      failed: 0,
      peersReceived: 0,
      peersMerged: 0,
      lastError: null,
      lastAt: 0,
      lastUrls: []
    };
  }

  /* ----------------------- public API ----------------------- */

  async handleRequest(req, options = {}) {
    const url = new URL(req.url);
    const path = url.pathname;
    /*
     * Parse the query string ourselves instead of using url.searchParams:
     * info_hash/peer_id are 20 raw bytes, and searchParams' UTF-8 decoding
     * destroys any byte >= 0x80 (see src/http-query.js).
     */
    const query = parseRawQuery(req.url);

    /*
     * Daily priority checkpoint: runs on the first request of each day, before
     * the announce plan is built, so the new day starts from a clean slate.
     */
    try {
      await this.runDailyPriorityPrune();
    } catch (e) {
      console.error('[tracker] daily priority prune failed', e);
    }

    if (path === '/announce' || path === '/announce/') {
      return this.announce(query, options, req);
    }
    if (path === '/scrape' || path === '/scrape/') {
      return this.scrape(query);
    }
    if (path === '/stats' || path === '/stats/') {
      return this.stats();
    }
    return this._json({ error: 'not found' }, 404);
  }

  /* ----------------------- announce ----------------------- */

  /*
   * Announce.
   *
   * budgetMs is the wall-clock budget for upstream aggregation. The adapter is
   * expected to honour it; a defensive race here guarantees we still answer
   * with a valid bencoded response (possibly empty peers) if it does not.
   */
  async announce(query, options = {}, req = null) {
    this._stats.announces++;
    try {
      const budgetMs = Math.min(
        Math.max(Number(options.budgetMs) || this._budgetMs, MIN_BUDGET_MS),
        MAX_BUDGET_MS
      );
      const infoHashRaw = query.info_hash;
      const peerId = query.peer_id || '';
      /*
       * Prefer the real client IP supplied by the platform. The `ip` query
       * parameter is client-controlled and most clients omit it, so without a
       * platform-provided address every peer would be stored as 0.0.0.0 and
       * then filtered out of responses (no usable peers at all).
       */
      const clientIp = options.clientIp || query.ip || '';
      const ip = clientIp;
      const port = Number(query.port);
      const uploaded = Number(query.uploaded) || 0;
      const downloaded = Number(query.downloaded) || 0;
      const left = Number(query.left);
      const event = query.event || '';
      const compact = isCompact(query.compact);
      const numwant = Math.min(Math.max(Number(query.numwant) || DEFAULT_NUMWANT, 1), MAX_NUMWANT);

      if (!infoHashRaw) return this._bencodeError('missing info_hash');
      if (!peerId) return this._bencodeError('missing peer_id');
      if (!Number.isFinite(port) || port < 1 || port > 65535) return this._bencodeError('invalid port');

      const infoHash = hexInfoHash(infoHashRaw);
      if (infoHash.length !== 40) return this._bencodeError('invalid info_hash');

      // handle stop event: remove peer
      if (event === 'stopped') {
        await this._removePeer(infoHash, peerId);
        return this._bencodeOk({ complete: 0, incomplete: 0, interval: this._interval, minInterval: this._minInterval, peers: compact ? new Uint8Array(0) : [] });
      }

      const isCompleted = event === 'completed';

      // upsert peer + read aggregation state in one read (one putTorrent below)
      const peer = {
        peerId,
        ip: ip || '',
        port,
        uploaded,
        downloaded,
        left: left >= 0 ? left : 0,
        event,
        lastAnnounce: Date.now()
      };
      const now = Date.now();
      /*
       * Fast path: read only THIS torrent instead of scanning every torrent.
       * KvStore implements getTorrent() as a single key read, which keeps the
       * announce hot path at one read (+ one write) instead of a full scan.
       */
      const torrents = new Map();
      const existing = await this._store.getTorrent(infoHash);
      if (existing) torrents.set(infoHash, existing);
      const torrent = this._applyPeer(torrents, infoHash, peer, isCompleted);

      // gather local peers (exclude self, only interested peers with left > 0 unless completed)
      const peers = this._selectPeers(torrent, peerId, numwant, compact);

      /*
       * Budget-driven upstream aggregation (one adapter call per announce).
       * The adapter owns platform limits: Cloudflare caps this batch at 40
       * upstreams and returns the rest as pendingUrls; Node keeps a bounded
       * connection pool. Unqueried URLs are persisted and retried on the next
       * announce.
       */
      const upstreamLimit = this._adapter
        ? (Number(this._adapter.maxUpstreamsPerCall) > 0 ? Number(this._adapter.maxUpstreamsPerCall) : Number.POSITIVE_INFINITY)
        : 0;
      const planInfo = await this._collectUpstreamPlan(torrent, { limit: upstreamLimit });
      const plannedUrls = planInfo.plan;
      let batch = { results: [], pendingUrls: [] };
      if (this._adapter && plannedUrls.length > 0) {
        /*
         * info_hash/peer_id are forwarded as the original 20-byte latin-1
         * strings; the adapter percent-encodes them byte by byte (see
         * BINARY_PARAMS in adapters/common.js).
         */
        batch = await this._runAggregation(infoHash, {
          info_hash: infoHashRaw,
          peer_id: peerId,
          ip, port, uploaded, downloaded, left,
          event, compact: 1, numwant
        }, plannedUrls, budgetMs);
      }
      const nextCursor = planInfo.cursor;
      // collect settled upstream results + mark used trackers
      const extPeers = [];
      const usedUrls = [];
      let extComplete = 0;
      let extIncomplete = 0;
      for (const r of batch.results) {
        if (!r || r.ok !== true) continue;
        usedUrls.push(r.url);
        for (const p of r.peers || []) {
          if (p && p.ip) extPeers.push({ ip: p.ip, port: Number(p.port) || 0 });
        }
        extComplete += Number(r.complete) || 0;
        extIncomplete += Number(r.incomplete) || 0;
      }

      /*
       * Record upstream forwarding activity so /stats can prove whether this
       * instance is actually querying upstream trackers or only serving peers
       * it learned locally.
       */
      if (plannedUrls.length > 0) {
        const up = this._upstreamStats;
        up.announcesWithUpstreams++;
        up.queried += plannedUrls.length;
        up.succeeded += usedUrls.length;
        up.failed += Math.max(0, plannedUrls.length - usedUrls.length);
        up.peersReceived += extPeers.length;
        up.lastAt = now;
        up.lastUrls = plannedUrls.slice(0, 5);
        const firstError = batch.results.find((r) => r && r.ok !== true && r.error);
        if (firstError) up.lastError = `${firstError.url}: ${firstError.error}`;
      }
      if (usedUrls.length > 0) {
        try { await this._store.touchTrackers(usedUrls); } catch (e) { console.error('[tracker] touchTrackers failed', e); }
      }

      /*
       * Health bookkeeping for the upstreams we actually contacted. Runs on the
       * normal request path (no scheduler), exactly as specified: any client
       * request may update availability state.
       */
      if (batch.results.length > 0) {
        try {
          await this._recordUpstreamHealth(batch.results, now);
        } catch (e) {
          console.error('[tracker] upstream health update failed', e);
        }
      }

      // simple Set<ip:port> de-duplication (cheap for the Workers CPU budget)
      const merged = this._mergePeers(peers, extPeers, numwant);
      this._upstreamStats.peersMerged += Math.max(0, merged.length - peers.length);

      // compute counts
      let complete = 0, incomplete = 0;
      for (const [, p] of Object.entries(torrent.peers || {})) {
        if (p.left === 0) complete++; else incomplete++;
      }
      complete += extComplete;
      incomplete += extIncomplete;

      // bootstrap state machine: short interval only while results are incomplete
      const bootstrap = this._bootstrapState(torrent, batch.pendingUrls, now);
      torrent.pendingUpstreams = bootstrap.pendingUpstreams;
      torrent.bootstrapUntil = bootstrap.bootstrapUntil;
      torrent.upstreamCursor = nextCursor;
      torrent.updatedAt = now;
      await this._store.putTorrent(infoHash, torrent);

      const peersBody = compact ? peersToCompact(merged) : merged;
      /*
       * IPv6 peers cannot be expressed in the 6-byte compact format; the
       * standard field for them is `peers6` (18 bytes per peer). Emit it only
       * when there is something to send so IPv4-only clients see no change.
       */
      const peers6Body = compact ? peersToCompact6(merged) : undefined;
      // fire-and-forget alert evaluation (does not block the response)
      this.checkAlerts().catch(() => {});
      return this._bencodeOk({
        complete, incomplete,
        interval: bootstrap.interval, minInterval: bootstrap.minInterval,
        peers: peersBody,
        peers6: peers6Body
      });
    } catch (e) {
      this._stats.errors++;
      console.error('[tracker] announce error', e);
      return this._bencodeError('internal error');
    }
  }

  /* ----------------------- scrape ----------------------- */

  async scrape(query) {
    this._stats.scrapes++;
    try {
      const infoHashRaw = query.info_hash;
      let infos;
      if (infoHashRaw) {
        const ih = hexInfoHash(infoHashRaw);
        const t = await this._store.getTorrents();
        const tor = t.get(ih);
        /*
         * The scrape response must echo the info_hash as the original 20 RAW
         * BYTES, not as the latin-1 JS string: bencode encodes JS strings as
         * UTF-8, which would turn every byte >= 0x80 into 2 bytes.
         */
        const infoHashBytes = latin1ToBytes(infoHashRaw);
        infos = [{ info_hash: infoHashBytes, complete: 0, incomplete: 0, downloaded: 0 }];
        if (tor) {
          let c = 0, inc = 0;
          for (const [, p] of Object.entries(tor.peers || {})) {
            if (p.left === 0) c++; else inc++;
          }
          infos[0] = { info_hash: infoHashBytes, complete: c, incomplete: inc, downloaded: tor.completed };
        }
      } else {
        const t = await this._store.getTorrents();
        infos = [];
        for (const [ih, tor] of t) {
          let c = 0, inc = 0;
          for (const [, p] of Object.entries(tor.peers || {})) {
            if (p.left === 0) c++; else inc++;
          }
          infos.push({ info_hash: hexToBytes(ih), complete: c, incomplete: inc, downloaded: tor.completed });
        }
      }
      return this._bencodeOk({ files: infos });
    } catch (e) {
      this._stats.errors++;
      return this._bencodeError('internal error');
    } finally {
      this.checkAlerts().catch(() => {});
    }
  }

  /* ----------------------- stats ----------------------- */

  async stats() {
    const t = await this._store.getTorrents();
    const tr = await this._store.getTrackers();
    let peers = 0, complete = 0, incomplete = 0;
    for (const [, tor] of t) {
      for (const [, p] of Object.entries(tor.peers || {})) {
        peers++;
        if (p.left === 0) complete++; else incomplete++;
      }
    }
    return this._json({
      ok: true,
      trackerId: this._trackerId,
      interval: this._interval,
      stats: this._stats,
      upstream: this._upstreamStats,
      upstreamEnabled: !!this._adapter,
      torrents: t.size,
      peers, complete, incomplete,
      trackers: tr.size,
      uptime: Date.now() - this._stats.startedAt
    });
  }

  /* ----------------------- admin: trackers ----------------------- */

  async listTrackers() {
    const tr = await this._store.getTrackers();
    return { ok: true, trackers: [...tr.values()] };
  }
  async addTracker(url, enabled = true, note) {
    const reason = validateTrackerUrl(url);
    if (reason) return { ok: false, error: reason };
    await this._store.putTracker(url.trim(), {
      url: url.trim(),
      enabled,
      addedAt: Date.now(),
      note,
      priority: INITIAL_PRIORITY
    });
    return { ok: true };
  }

  /*
   * Batch import upstream trackers.
   *
   * input: array of strings or { url, enabled?, note? } objects.
   * merge: when false, existing URLs are skipped instead of updated.
   *
   * Returns { ok, imported, updated, skipped, invalid: [{url, reason}], total }.
   * - duplicate URLs inside the same batch are skipped
   * - udp:// URLs are rejected (adapters cannot fetch UDP)
   */
  async importTrackers(input, { merge = true } = {}) {
    if (!Array.isArray(input)) {
      return { ok: false, error: 'invalid format: trackers must be an array' };
    }
    const existing = await this._store.getTrackers({ writeEmptyMarker: false });
    const seen = new Set();
    const updates = new Map(); // collected and written in ONE batch (KV: 1 write)
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const invalid = [];
    const now = Date.now();

    for (const raw of input) {
      const item = typeof raw === 'string' ? { url: raw } : (raw || {});
      const url = typeof item.url === 'string' ? item.url.trim() : '';
      const reason = validateTrackerUrl(url);
      if (reason) {
        invalid.push({ url, reason });
        skipped++;
        continue;
      }
      if (seen.has(url)) {
        skipped++;
        continue;
      }
      seen.add(url);

      const current = existing.get(url);
      if (current) {
        if (!merge) {
          skipped++;
          continue;
        }
        const next = { ...current, url };
        if (item.enabled !== undefined) next.enabled = !!item.enabled;
        if (item.note !== undefined) next.note = String(item.note);
        if (!Number.isFinite(Number(next.priority))) next.priority = INITIAL_PRIORITY;
        updates.set(url, next);
        updated++;
      } else {
        updates.set(url, {
          url,
          enabled: item.enabled !== false,
          addedAt: now,
          note: item.note !== undefined ? String(item.note) : '',
          priority: INITIAL_PRIORITY
        });
        imported++;
      }
    }

    if (updates.size > 0) {
      await this._store.putTrackers(updates);
    }
    return { ok: true, imported, updated, skipped, invalid, total: input.length };
  }

  /*
   * Batch import from one or more plain-text "tracker list" URLs
   * (one announce URL per line, e.g. ngosang/trackerslist trackers_best.txt).
   *
   * Sources are fetched concurrently (bounded by MAX_TRACKER_LIST_SOURCES and
   * an 8s timeout each); parsed URLs then go through the same validation /
   * import path as manual batch import. Only http(s) trackers are usable by the
   * aggregation adapters, so udp:// lines are reported in `invalid`.
   *
   * options:
   *   merge    - update existing trackers (default true)
   *   fetchImpl - injectable fetch (tests)
   *
   * Returns { ok, imported, updated, skipped, invalid, total, fetched,
   *           sources: [{url, ok, parsed, added, bytes?, error?}], truncated }
   */
  async importTrackersFromUrls(sourceUrls, { merge = true, fetchImpl } = {}) {
    const sources = (Array.isArray(sourceUrls) ? sourceUrls : [sourceUrls])
      .filter((u) => typeof u === 'string' && u.trim())
      .map((u) => u.trim())
      .slice(0, MAX_TRACKER_LIST_SOURCES);
    if (sources.length === 0) {
      return { ok: false, error: 'no tracker-list source URLs provided' };
    }

    const settled = await fetchTrackerLists(sources, fetchImpl ? { fetchImpl } : {});
    const summaries = [];
    const candidates = [];
    const seen = new Set();
    let fetched = 0;

    for (let i = 0; i < sources.length; i++) {
      const outcome = settled[i];
      const source = sources[i];
      const result = outcome && outcome.status === 'fulfilled' ? outcome.value : null;
      if (!result || !result.ok) {
        summaries.push({ url: source, ok: false, error: (result && result.error) || 'fetch failed' });
        continue;
      }
      const parsed = parseTrackerListText(result.text);
      fetched += parsed.length;
      let added = 0;
      for (const url of parsed) {
        if (seen.has(url)) continue;
        seen.add(url);
        candidates.push(url);
        added++;
      }
      summaries.push({ url: source, ok: true, bytes: result.bytes, parsed: parsed.length, added });
    }

    if (summaries.every((s) => !s.ok)) {
      return { ok: false, error: 'failed to fetch tracker list', sources: summaries };
    }

    const truncated = candidates.length > MAX_TRACKER_LIST_URLS;
    const imported = await this.importTrackers(candidates.slice(0, MAX_TRACKER_LIST_URLS), { merge });
    return {
      ...imported,
      fetched,
      truncated,
      sourceCount: sources.length,
      sources: summaries
    };
  }

  /* Export all upstream trackers (JSON-friendly shape). */
  async exportTrackers() {
    const tr = await this._store.getTrackers();
    const trackers = [...tr.values()]
      .map((t) => ({
        url: t.url || '',
        enabled: !!t.enabled,
        note: t.note || '',
        priority: clampPriority(t.priority),
        addedAt: t.addedAt || 0,
        lastUsedAt: t.lastUsedAt || 0
      }))
      .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0));
    return { ok: true, version: 1, exportedAt: Date.now(), count: trackers.length, trackers };
  }

  /*
   * Plain tracker list (one URL per line), handy for clients / copy-paste.
   * includeDisabled defaults to false so only usable upstreams are listed.
   */
  async getTrackerList({ includeDisabled = false } = {}) {
    const exported = await this.exportTrackers();
    const urls = exported.trackers
      .filter((t) => t.enabled || includeDisabled)
      .map((t) => t.url)
      .filter(Boolean);
    return {
      ok: true,
      count: urls.length,
      urls,
      text: urls.length ? urls.join('\n') + '\n' : ''
    };
  }

  /* ----------------------- admin: auto-updating tracker list ----------------------- */

  /*
   * Subscription state for the auto-updating tracker list.
   * Returns the config plus the result of the last refresh.
   */
  async getSyncConfig() {
    const state = (await this._store.getSyncState()) || emptySyncState();
    return {
      ok: true,
      enabled: !!state.config.enabled,
      urls: state.config.urls || [],
      intervalHours: state.config.intervalHours,
      mode: state.config.mode || SYNC_MODE_MERGE,
      nextRefreshAt: state.nextRefreshAt || 0,
      lastRefreshAt: state.lastRefreshAt || 0,
      lastResult: state.lastResult || null,
      managedCount: Array.isArray(state.managedUrls) ? state.managedUrls.length : 0,
      due: isRefreshDue(state)
    };
  }

  /*
   * Update the subscription config.
   * body: { enabled?, urls? | url?, intervalHours?, mode? ("merge" | "replace") }
   * Setting enabled=true schedules an immediate refresh on the next request.
   */
  async setSyncConfig(input = {}) {
    const prev = (await this._store.getSyncState()) || emptySyncState();
    const merged = {
      enabled: input.enabled !== undefined ? !!input.enabled : prev.config.requested !== false,
      urls: input.urls !== undefined
        ? input.urls
        : (input.url !== undefined ? [input.url] : prev.config.urls),
      intervalHours: input.intervalHours !== undefined ? input.intervalHours : prev.config.intervalHours,
      mode: input.mode !== undefined ? input.mode : prev.config.mode
    };
    const config = normalizeSyncConfig(merged);
    if (config.requested && config.urls.length === 0) {
      return { ok: false, error: 'enabled subscription requires at least one http(s) tracker-list URL' };
    }
    const schedulesRefresh = input.enabled === true || input.urls !== undefined || input.url !== undefined;
    const next = {
      ...prev,
      config,
      // A config change should take effect on the next request instead of
      // waiting for the previous 24h window to elapse.
      nextRefreshAt: schedulesRefresh ? 0 : (prev.nextRefreshAt || 0)
    };
    await this._store.putSyncState(next);
    return { ok: true, ...(await this.getSyncConfig()) };
  }

  /* Force an immediate refresh (dashboard "立即更新" button). */
  async refreshSyncNow() {
    const state = (await this._store.getSyncState()) || emptySyncState();
    if (!state.config.enabled || state.config.urls.length === 0) {
      return { ok: false, error: 'subscription is not enabled' };
    }
    const result = await runSyncRefresh({ tracker: this, store: this._store });
    return { ok: true, result, config: await this.getSyncConfig() };
  }

  /*
   * Live upstream connectivity probe.
   *
   * Announces a synthetic (all-zero) info_hash to up to `limit` enabled
   * upstreams and reports what each one actually answered. This is the fastest
   * way to tell "upstreams are unreachable from this deployment" apart from
   * "upstreams answer but have no peers for this torrent".
   *
   * Uses the same adapter (budget, timeouts, udp skip) as real announce traffic.
   */
  async probeUpstreams({ limit = 5, infoHash = null } = {}) {
    if (!this._adapter) return { ok: false, error: 'no upstream adapter configured' };
    const trackers = await this._store.getTrackers();
    const enabled = [...trackers.entries()].filter(([, cfg]) => cfg && cfg.enabled).map(([url]) => url);
    if (enabled.length === 0) return { ok: true, configured: 0, probed: [], note: 'no enabled upstream trackers' };

    const max = Math.min(Math.max(Number(limit) || 5, 1), 20);
    const targets = enabled.slice(0, max);
    // 20 zero bytes: a valid-length info_hash that no real torrent uses.
    const zeroHash = infoHash || '\x00'.repeat(20);

    const batch = await this._runAggregation('probe', {
      info_hash: zeroHash,
      peer_id: '-BT0000-probe0000000'.slice(0, 20),
      port: 6881,
      uploaded: 0,
      downloaded: 0,
      left: 0,
      event: 'started',
      compact: 1,
      numwant: 20
    }, targets, this._budgetMs);

    const byUrl = new Map(batch.results.map((r) => [r.url, r]));
    const probed = targets.map((url) => {
      const r = byUrl.get(url);
      if (!r) return { url, ok: false, error: 'no response within budget' };
      return {
        url,
        ok: r.ok === true,
        error: r.ok === true ? undefined : r.error,
        peers: Array.isArray(r.peers) ? r.peers.length : 0,
        complete: r.complete,
        incomplete: r.incomplete,
        timeoutMs: r.timeoutMs
      };
    });

    return {
      ok: true,
      configured: enabled.length,
      probedCount: probed.length,
      reachable: probed.filter((p) => p.ok).length,
      withPeers: probed.filter((p) => p.ok && p.peers > 0).length,
      probed
    };
  }

  /*
   * Lazily refresh the subscription when due. Called on announce (cheap: one
   * state read unless a refresh is actually due). Cloudflare has no cron on the
   * free plan, so request-driven refresh is what makes "每天自动更新" work there.
   */
  async maybeSyncTrackers(options = {}) {
    return maybeRefreshSync({ store: this._store, tracker: this, ...options });
  }
  async removeTracker(url) {
    await this._store.deleteTracker(url);
    return { ok: true };
  }
  async setTracker(url, { enabled, note, priority, resetPriority } = {}) {
    const tr = await this._store.getTrackers();
    const cfg = tr.get(url);
    if (!cfg) return { ok: false, error: 'not found' };
    if (enabled !== undefined) {
      cfg.enabled = enabled;
      // A manual enable/disable overrides any automatic disabledBy marker.
      if (enabled) delete cfg.disabledBy;
    }
    if (note !== undefined) cfg.note = note;
    if (priority !== undefined) cfg.priority = clampPriority(priority);
    if (resetPriority) cfg.priority = INITIAL_PRIORITY;
    if (!Number.isFinite(Number(cfg.priority))) cfg.priority = INITIAL_PRIORITY;
    await this._store.putTracker(url, cfg);
    return { ok: true };
  }
  /*
   * Reset priorities in bulk (dashboard "重置优先级"): sets every tracker back
   * to INITIAL_PRIORITY (1). It does not change enabled/health state — the old
   * "disabledBy: priority" kill switch no longer exists, so legacy records that
   * were disabled by it are re-enabled here once.
   */
  async resetPriorities() {
    const tr = await this._store.getTrackers({ writeEmptyMarker: false });
    const updates = new Map();
    const now = Date.now();
    let reenabled = 0;
    for (const [url, cfg] of tr) {
      const next = { ...cfg, priority: INITIAL_PRIORITY };
      if (cfg.disabledBy === 'priority') {
        next.enabled = true;
        delete next.disabledBy;
        reenabled++;
      }
      updates.set(url, next);
    }
    if (updates.size > 0) await this._store.putTrackers(updates);
    return { ok: true, count: updates.size, reenabled, at: now };
  }

  /* ----------------------- daily priority pruning ----------------------- */

  /*
   * Local calendar day label used as the daily checkpoint ("YYYY-MM-DD").
   * The daily rule is "first request of a day", so the label follows the
   * runtime's local timezone (UTC on Cloudflare Workers, host timezone on Node).
   */
  _dayLabel(now) {
    const d = new Date(now);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /*
   * First request of a new day:
   *   1. rank yesterday's priorities; the largest 5% (ties at the boundary
   *      included) become LONG-TERM UNAVAILABLE
   *   2. reset EVERY tracker's priority to 1
   *   3. record the day label so this runs once per day
   *
   * Only trackers that actually produced a score (priority > 1) take part in
   * the ranking; a tracker never contacted stays at 1 and is not "worst".
   *
   * Called lazily from requests (handleRequest / announce) — no scheduler.
   */
  async runDailyPriorityPrune(now = Date.now()) {
    const day = this._dayLabel(now);
    const marker = await this._store.getMeta('priority-daily');
    if (marker && marker.day === day) return null;

    if (!marker) {
      /*
       * Very first request ever on this deployment: there is no "yesterday" to
       * rank yet. Legacy records may still carry priorities from an older
       * version (e.g. 50); resetting them here prevents the first real prune
       * from treating them all as "worst" (a giant tie would flag every
       * tracker). Only the counter reset happens — no tracker is penalised.
       */
      const trackers = await this._store.getTrackers({ writeEmptyMarker: false });
      const updates = new Map();
      for (const [url, cfg] of trackers) {
        if (clampPriority(cfg.priority) !== INITIAL_PRIORITY) {
          updates.set(url, { ...cfg, priority: INITIAL_PRIORITY });
        }
      }
      if (updates.size > 0) await this._store.putTrackers(updates);
      await this._store.setMeta('priority-daily', { day, at: now, firstRun: true, reset: updates.size });
      return null;
    }

    const trackers = await this._store.getTrackers({ writeEmptyMarker: false });
    const { selected, threshold, k, poolSize, tieCapped } = selectDailyWorst(trackers, {
      ratio: DAILY_PRUNE_RATIO,
      tieMaxFactor: this._dailyPruneTieMaxFactor
    });
    const selectedSet = new Set(selected.map((s) => s.url));

    const updates = new Map();
    const pruned = [];
    const stopped = [];
    for (const [url, cfg] of trackers) {
      let next = { ...cfg, priority: INITIAL_PRIORITY };
      if (selectedSet.has(url)) {
        const applied = markLongtermUnavailable(cfg.health, now, {
          reason: `daily priority prune: priority ${cfg.priority} in worst ${(DAILY_PRUNE_RATIO * 100).toFixed(0)}% (threshold ${threshold})`,
          kind: 'daily_prune',
          day
        });
        next = { ...next, health: applied.health };
        if (applied.health.state === HEALTH_STATE.STOPPED) {
          next.enabled = false;
          next.disabledBy = 'health';
          stopped.push(url);
        }
        pruned.push({ url, priority: clampPriority(cfg.priority) });
      }
      updates.set(url, next);
    }

    if (updates.size > 0) await this._store.putTrackers(updates);

    const summary = {
      day,
      at: now,
      ratio: DAILY_PRUNE_RATIO,
      poolSize,
      k,
      threshold,
      tieCapped: !!tieCapped,
      pruned: pruned.length,
      prunedUrls: pruned.map((p) => p.url),
      stopped,
      reset: updates.size
    };
    /*
     * Concurrency: if two isolates handle the first request of the day at the
     * same moment they both rank the same snapshot; markLongtermUnavailable()
     * deduplicates by day, and the second run sees every priority already at 1
     * (empty pool), so the outcome is identical.
     */
    await this._store.setMeta('priority-daily', summary);
    if (pruned.length > 0) {
      console.warn(`[tracker] daily prune ${day}: ${pruned.length}/${poolSize} tracker(s) -> long-term unavailable (threshold ${threshold}); all priorities reset to ${INITIAL_PRIORITY}`);
    }
    return summary;
  }

  async getDailyPruneState() {
    const marker = await this._store.getMeta('priority-daily');
    return marker || null;
  }
  /*
   * List external trackers with their usage status.
   *
   * options:
   *   includeDisabled - also return trackers with enabled === false
   *   date            - "YYYY-MM-DD" to evaluate usage on that day (default: today)
   *
   * The `usedToday` field means "was this tracker used on the evaluated day"
   * and stays named usedToday for dashboard backward compatibility.
   */
  async getTrackerLinks({ includeDisabled = false, date = null } = {}) {
    let dayStart;
    if (date) {
      if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { ok: false, error: 'invalid date, expected YYYY-MM-DD' };
      }
      const [y, m, d] = date.split('-').map(Number);
      const parsed = new Date(y, m - 1, d, 0, 0, 0, 0);
      if (parsed.getFullYear() !== y || parsed.getMonth() !== m - 1 || parsed.getDate() !== d) {
        return { ok: false, error: 'invalid date, expected YYYY-MM-DD' };
      }
      dayStart = parsed.getTime();
    } else {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      dayStart = d.getTime();
    }
    const dayEnd = dayStart + 24 * 60 * 60 * 1000;
    const day = new Date(dayStart);
    const dateLabel = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;

    const tr = await this._store.getTrackers();
    const links = [];
    for (const [url, cfg] of tr) {
      if (!cfg.enabled && !includeDisabled) continue;
      const lastUsedAt = cfg.lastUsedAt || 0;
      const usedToday = lastUsedAt >= dayStart && lastUsedAt < dayEnd;
      const usedDate = lastUsedAt ? new Date(lastUsedAt) : null;
      links.push({
        url,
        enabled: !!cfg.enabled,
        note: cfg.note || '',
        priority: clampPriority(cfg.priority),
        priorityBand: priorityBand(clampPriority(cfg.priority)),
        addedAt: cfg.addedAt || 0,
        lastUsedAt,
        usedToday,
        usedDate: usedDate ? usedDate.toISOString() : null
      });
    }
    return { ok: true, date: dateLabel, trackers: links };
  }

  /* ----------------------- admin: import / export ----------------------- */

  async exportTorrents() {
    const t = await this._store.getTorrents();
    const out = { version: 1, exportedAt: Date.now(), torrents: [...t.values()].map(serializeTorrent) };
    return { ok: true, data: out };
  }
  async importTorrents(data, { merge = true } = {}) {
    if (!data || !Array.isArray(data.torrents)) return { ok: false, error: 'invalid format' };
    let imported = 0, skipped = 0;
    const t = await this._store.getTorrents();
    for (const tor of data.torrents) {
      if (!tor || !tor.infoHash) { skipped++; continue; }
      const existing = t.get(tor.infoHash);
      if (existing && !merge) { skipped++; continue; }
      const merged = merge && existing ? { ...existing, ...tor, peers: { ...existing.peers, ...tor.peers } } : tor;
      await this._store.putTorrent(tor.infoHash, merged);
      imported++;
    }
    return { ok: true, imported, skipped };
  }

  /* ----------------------- admin: usage alerts ----------------------- */

  async listAlerts() {
    const a = await this._store.getAlerts();
    return { ok: true, alerts: [...a.values()] };
  }

  async addAlert(config) {
    if (!config || !config.id || !config.metric) {
      return { ok: false, error: 'id and metric required' };
    }
    const a = {
      id: config.id,
      metric: config.metric,            // 'torrents' | 'peers' | 'announces' | 'scrapes'
      threshold: Number(config.threshold) || 0,
      comparison: config.comparison || 'gt', // 'gt' | 'gte' | 'lt' | 'lte' | 'eq'
      enabled: config.enabled !== false,
      webhookUrl: config.webhookUrl || '',
      email: config.email || '',
      cooldownMs: Number(config.cooldownMs) || 3600000, // default 1h
      lastTriggered: 0,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    await this._store.putAlert(a.id, a);
    return { ok: true, alert: a };
  }

  async updateAlert(id, patch) {
    const a = await this._store.getAlerts();
    const cur = a.get(id);
    if (!cur) return { ok: false, error: 'not found' };
    const updated = { ...cur, ...patch, id, updatedAt: Date.now() };
    await this._store.putAlert(id, updated);
    return { ok: true, alert: updated };
  }

  async deleteAlert(id) {
    await this._store.deleteAlert(id);
    return { ok: true };
  }

  /* Evaluate all enabled alerts against current stats and send notifications */
  async checkAlerts() {
    const stats = await this._gatherStats();
    const a = await this._store.getAlerts();
    const results = [];
    const now = Date.now();
    for (const [, alert] of a) {
      if (!alert.enabled) continue;
      const value = stats[alert.metric];
      if (value === undefined) continue;
      let triggered = false;
      switch (alert.comparison) {
        case 'gte': triggered = value >= alert.threshold; break;
        case 'lt': triggered = value < alert.threshold; break;
        case 'lte': triggered = value <= alert.threshold; break;
        case 'eq': triggered = value === alert.threshold; break;
        case 'gt':
        default: triggered = value > alert.threshold; break;
      }
      if (!triggered) continue;
      // cooldown
      if (now - (alert.lastTriggered || 0) < alert.cooldownMs) continue;
      alert.lastTriggered = now;
      await this._store.putAlert(alert.id, alert);
      results.push({ alert: alert.id, metric: alert.metric, value, threshold: alert.threshold });
      await this._sendAlert(alert, { value, threshold, stats });
    }
    return { ok: true, triggered: results };
  }

  async _gatherStats() {
    const t = await this._store.getTorrents();
    let peers = 0, complete = 0, incomplete = 0;
    for (const [, tor] of t) {
      for (const [, p] of Object.entries(tor.peers || {})) {
        peers++;
        if (p.left === 0) complete++; else incomplete++;
      }
    }
    return {
      torrents: t.size,
      peers,
      complete,
      incomplete,
      announces: this._stats.announces,
      scrapes: this._stats.scrapes,
      errors: this._stats.errors,
      uptime: Date.now() - this._stats.startedAt
    };
  }

  async _sendAlert(alert, ctx) {
    const payload = {
      trackerId: this._trackerId,
      alert: alert.id,
      metric: alert.metric,
      value: ctx.value,
      threshold: alert.threshold,
      comparison: alert.comparison,
      stats: ctx.stats,
      triggeredAt: Date.now()
    };
    // Webhook notification
    if (alert.webhookUrl) {
      try {
        await fetch(alert.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
      } catch (e) {
        console.error('[tracker] alert webhook failed', alert.webhookUrl, e);
      }
    }
    // Email placeholder (mailto link or log)
    if (alert.email) {
      console.error(`[tracker] ALERT: ${alert.id} metric=${alert.metric} value=${ctx.value} threshold=${alert.threshold} -> notify ${alert.email}`);
    }
  }

  /* ----------------------- internals ----------------------- */

  /*
   * Apply the announcing peer to the in-memory torrent record.
   * The record is persisted once, after aggregation, together with the
   * pendingUpstreams/bootstrapUntil state (see announce()).
   */
  _applyPeer(torrents, infoHash, peer, isCompleted) {
    let tor = torrents.get(infoHash);
    if (!tor) {
      tor = { infoHash, createdAt: Date.now(), updatedAt: Date.now(), peers: {}, completed: 0 };
    }
    tor.peers = tor.peers || {};
    const existing = tor.peers[peer.peerId];
    tor.peers[peer.peerId] = { ...(existing || {}), ...peer, lastAnnounce: Date.now() };
    if (isCompleted && peer.left === 0) tor.completed = (tor.completed || 0) + 1;
    tor.updatedAt = Date.now();
    return tor;
  }

  /*
   * Build the ordered list of upstream URLs to try this round.
   *
   * Only trackers that are currently AVAILABLE are planned: trackers under a
   * health penalty (temporarily / long-term unavailable / stopped) are skipped
   * entirely so a large list cannot burn the per-announce budget on dead hosts.
   * See src/tracker-health.js for the rules.
   *
   * IMPORTANT (rotation): planning every enabled tracker on every announce
   * breaks the bootstrap state machine when the configured list is much larger
   * than the per-announce cap (e.g. 1242 trackers with Cloudflare's 40-cap):
   * the adapter always reports the remaining ~1200 URLs as pending, so the
   * pending list can never drain, `interval` stays stuck at 120s forever and
   * the same head of the list is re-queried on every announce.
   *
   * Instead we emit at most `limit` URLs per announce:
   *   1. previously-pending URLs first (finish what we started), then
   *   2. a rotating window over the enabled list, so every upstream is
   *      eventually contacted while each announce stays cheap.
   *
   * The cursor is persisted on the torrent record (`upstreamCursor`), so the
   * window keeps advancing across announces.
   */
  async _collectUpstreamPlan(torrent, { limit = Number.POSITIVE_INFINITY, now = Date.now(), trackers = null } = {}) {
    const all = trackers || await this._store.getTrackers();
    const enabled = [];
    for (const [url, cfg] of all) {
      if (!cfg || !cfg.enabled) continue;
      if (!isTrackerAvailable(cfg, now)) continue;
      enabled.push(url);
    }
    if (enabled.length === 0) return { plan: [], enabledCount: 0, cursor: 0 };

    /*
     * Fan-out order is PRIORITY FIRST (lower number = earlier), as specified:
     * "按照优先级从低到高扇出". Higher-priority (better performing) trackers
     * therefore get the budget before worse ones. Priority never applies to
     * non-tracker connections, which are fixed at priority 0 and not planned
     * here.
     */
    const prioritized = orderByPriority(enabled, (url) => all.get(url));

    const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : prioritized.length;
    const enabledSet = new Set(prioritized);
    const seen = new Set();
    const pendingOrder = [];

    // 1. pending URLs first (skip ones that were disabled/removed since)
    for (const url of torrent.pendingUpstreams || []) {
      if (pendingOrder.length >= max) break;
      if (typeof url !== 'string' || !enabledSet.has(url) || seen.has(url)) continue;
      seen.add(url);
      pendingOrder.push(url);
    }

    // 2. rotating window over the remaining enabled trackers, in priority order.
    // Only use the leftover slots so pending + window never exceed `max`.
    const cursor = Number.isFinite(Number(torrent.upstreamCursor)) && Number(torrent.upstreamCursor) >= 0
      ? Number(torrent.upstreamCursor) % prioritized.length
      : 0;
    let nextCursor = cursor;
    const windowBudget = Math.max(0, max - pendingOrder.length);
    const windowOrder = [];
    for (let i = 0; i < prioritized.length && windowOrder.length < windowBudget; i++) {
      const idx = (cursor + i) % prioritized.length;
      const url = prioritized[idx];
      if (seen.has(url)) continue;
      seen.add(url);
      windowOrder.push(url);
      nextCursor = (idx + 1) % prioritized.length;
    }

    /*
     * Pending items keep their existing place (finish what we started), but the
     * final batch is still ordered by priority so a high-priority tracker is
     * contacted before a low-priority one inside the same announce.
     */
    const plan = orderByPriority([...pendingOrder, ...windowOrder], (url) => all.get(url));

    return { plan, enabledCount: enabled.length, cursor: nextCursor };
  }

  /*
   * Run the injected adapter under a hard wall-clock budget.
   *
   * The adapter is expected to resolve within budgetMs; the race below is a
   * defensive guarantee so a buggy/hanging adapter still yields a valid
   * (possibly empty) announce response. Late adapter results are ignored, and
   * every unqueried URL is treated as pending for the next announce.
   */
  async _runAggregation(infoHash, peerParams, plannedUrls, budgetMs) {
    let timer;
    const hardStop = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ results: [], pendingUrls: plannedUrls.slice(), timedOut: true }), budgetMs);
    });
    const work = Promise.resolve()
      .then(() => this._adapter.fetchPeersBatch(infoHash, peerParams, plannedUrls, budgetMs))
      .catch((e) => {
        console.error('[tracker] upstream adapter error', e);
        return { results: [], pendingUrls: plannedUrls.slice() };
      });

    let batch;
    try {
      batch = await Promise.race([work, hardStop]);
    } finally {
      clearTimeout(timer);
    }

    const results = [];
    if (batch && Array.isArray(batch.results)) {
      for (const r of batch.results) {
        if (r && typeof r.url === 'string') results.push(r);
      }
    }
    const pendingUrls = batch && Array.isArray(batch.pendingUrls) ? batch.pendingUrls : [];
    return { results, pendingUrls };
  }

  /*
   * Persist one batch's outcomes into the tracker health records.
   *
   * One read + one batched write for the whole batch (KV-friendly). Failures
   * escalate through the rules in src/tracker-health.js:
   *   5 failures / 1h  -> temporarily unavailable (12h)
   *   3 temp marks /7d -> long-term unavailable (30d)
   *   3 long marks/180d-> stopped service (disabled, deleted after 180d)
   */
  async _recordUpstreamHealth(results, now = Date.now()) {
    const trackers = await this._store.getTrackers({ writeEmptyMarker: false });
    const updates = new Map();
    const transitions = [];

    for (const result of results) {
      const url = result && result.url;
      if (!url) continue;
      const cfg = trackers.get(url);
      if (!cfg) continue;

      /*
       * Health and priority are independent verdicts:
       *   - health cares about "is the host alive", so a protocol-level
       *     "retry later" answer is NEUTRAL and never punished;
       *   - priority cares about "how useful was this attempt", so that same
       *     answer is a VALID return and improves the tracker by 1.
       * Therefore a neutral health outcome must NOT skip the priority update.
       */
      const healthOutcome = classifyResult(result);
      const priorityOutcome = classifyPriorityOutcome(result);
      if (healthOutcome === 'neutral' && priorityOutcome === PRIORITY_OUTCOME.NEUTRAL) continue;

      let nextHealth = cfg.health;
      let healthChanged = false;
      let healthTransition = null;
      if (healthOutcome !== 'neutral') {
        const applied = recordOutcome(cfg.health, healthOutcome, now, {
          error: result.error,
          kind: result.kind
        });
        nextHealth = applied.health;
        healthChanged = applied.changed;
        healthTransition = applied.transition;
      }

      /*
       * Priority rules:
       *   returned peers            -> +1
       *   valid answer without peers-> +2 (includes protocol "retry later")
       *   no conforming result      -> +5
       * Priority never disables a tracker; the daily 5% prune handles removals.
       */
      const prio = applyPriority(cfg.priority, priorityOutcome);

      if (!healthChanged && !prio.changed) continue;

      const next = { ...cfg, health: nextHealth, priority: prio.priority };
      /* "Stopped service" (health rule 3) disables the tracker immediately. */
      if (nextHealth && nextHealth.state === HEALTH_STATE.STOPPED) {
        next.enabled = false;
        next.disabledBy = 'health';
      }
      updates.set(url, next);
      if (healthTransition) {
        transitions.push({ url, transition: healthTransition, state: nextHealth.state });
      }
    }

    if (updates.size > 0) {
      await this._store.putTrackers(updates);
    }
    if (transitions.length > 0) {
      this._upstreamStats.lastTransition = transitions[transitions.length - 1];
      this._upstreamStats.transitions = (this._upstreamStats.transitions || 0) + transitions.length;
      for (const t of transitions) {
        console.warn(`[tracker] upstream ${t.state || t.transition}: ${t.url}`);
      }
    }
    return transitions;
  }

  /*
   * Availability maintenance: expire cooldowns and delete stopped trackers
   * whose 180-day grace period is over. Called lazily from requests.
   */
  async maintainUpstreamHealth(now = Date.now()) {
    const trackers = await this._store.getTrackers({ writeEmptyMarker: false });
    const { updates, deleted, expired } = maintainHealth(trackers, now);

    if (updates.size > 0) await this._store.putTrackers(updates);
    if (deleted.length > 0) {
      if (typeof this._store.deleteTrackers === 'function') await this._store.deleteTrackers(deleted);
      else for (const url of deleted) await this._store.deleteTracker(url);
      console.warn(`[tracker] removed ${deleted.length} tracker(s) after 180-day grace period`);
    }
    return { updated: [...updates.keys()], deleted, expired };
  }

  /* Health summary for the dashboard. */
  async getUpstreamHealth({ includeStopped = true } = {}) {
    const trackers = await this._store.getTrackers({ writeEmptyMarker: false });
    const now = Date.now();
    const items = [];
    for (const [url, cfg] of trackers) {
      if (!includeStopped && cfg.health && cfg.health.state === HEALTH_STATE.STOPPED) continue;
      const info = describeHealth(cfg, now);
      const priority = clampPriority(cfg.priority);
      items.push({
        url,
        enabled: !!cfg.enabled,
        priority,
        priorityBand: priorityBand(priority),
        state: info.state,
        label: info.label,
        available: info.available,
        note: info.note || '',
        unavailableUntil: info.unavailableUntil || 0,
        deleteAfter: info.deleteAfter || 0,
        failureCount1h: (cfg.health && cfg.health.failureTimes ? cfg.health.failureTimes.length : 0),
        tempMarks7d: (cfg.health && cfg.health.tempMarks ? cfg.health.tempMarks.length : 0),
        longtermMarks180d: (cfg.health && cfg.health.longtermMarks ? cfg.health.longtermMarks.length : 0),
        lastError: (cfg.health && cfg.health.lastError) || null,
        lastErrorKind: (cfg.health && cfg.health.lastErrorKind) || null,
        lastFailureAt: (cfg.health && cfg.health.lastFailureAt) || 0,
        lastSuccessAt: (cfg.health && cfg.health.lastSuccessAt) || 0
      });
    }
    const byState = items.reduce((acc, it) => {
      acc[it.state] = (acc[it.state] || 0) + 1;
      return acc;
    }, {});
    /*
     * Fan-out order preview: available trackers sorted by priority (low first),
     * exactly the order _collectUpstreamPlan uses. Non-tracker connections are
     * fixed at priority 0 and intentionally absent from this list.
     */
    const fanOutOrder = items
      .filter((it) => it.enabled && it.available)
      .sort((a, b) => a.priority - b.priority)
      .map((it) => ({ url: it.url, priority: it.priority }));
    const byPriorityBand = items.reduce((acc, it) => {
      acc[it.priorityBand] = (acc[it.priorityBand] || 0) + 1;
      return acc;
    }, {});
    const dailyPrune = await this._store.getMeta('priority-daily');
    return { ok: true, count: items.length, byState, byPriorityBand, fanOutOrder, dailyPrune, trackers: items };
  }

  /* Simple Set<ip:port> de-duplication; local peers keep priority. */
  _mergePeers(localPeers, extPeers, numwant) {
    const seen = new Set();
    const out = [];
    const push = (p, peerId) => {
      if (!p || !p.ip) return true;
      const key = p.ip + ':' + p.port;
      if (seen.has(key)) return true;
      const port = Number(p.port) || 0;
      if (port < 1 || port > 65535) return true;
      seen.add(key);
      out.push({ ip: p.ip, port, peerId });
      return out.length < numwant;
    };
    for (const p of localPeers) {
      if (!push(p, p.peerId || '')) return out;
    }
    for (const p of extPeers) {
      if (!push(p, 'ext')) return out;
    }
    return out;
  }

  /*
   * Bootstrap state machine.
   *
   * While some upstreams could not be queried within the budget, advertise a
   * short interval (120 s) and keep the remaining URLs in pendingUpstreams.
   * The short interval is only used during this incomplete phase:
   *   - pending cleared          -> normal interval
   *   - bootstrap window expired -> normal interval, stale pending dropped
   * The advertised min interval is lowered to the bootstrap interval so the
   * short interval is compliant for clients (they accept interval >= min
   * interval). It never stays at 60-120 s long term.
   */
  _bootstrapState(torrent, pendingUrls, now) {
    // sanitize + dedupe persisted pending list
    const pending = [];
    const seen = new Set();
    for (const url of pendingUrls || []) {
      if (typeof url !== 'string' || url.length === 0 || seen.has(url)) continue;
      seen.add(url);
      pending.push(url);
      if (pending.length >= MAX_PENDING_UPSTREAMS) break;
    }

    if (pending.length === 0) {
      return { interval: this._interval, minInterval: this._minInterval, pendingUpstreams: [], bootstrapUntil: 0, bootstrap: false };
    }

    const prevUntil = Number(torrent.bootstrapUntil) || 0;
    if (prevUntil > 0 && prevUntil < now) {
      // bootstrap window expired before the pending list was cleared: give up
      return { interval: this._interval, minInterval: this._minInterval, pendingUpstreams: [], bootstrapUntil: 0, bootstrap: false };
    }

    const bootstrapUntil = prevUntil >= now
      ? prevUntil
      : now + BOOTSTRAP_WINDOW_FACTOR * BOOTSTRAP_INTERVAL * 1000;
    const minInterval = Math.min(this._minInterval, BOOTSTRAP_INTERVAL);
    return {
      interval: Math.max(BOOTSTRAP_INTERVAL, minInterval),
      minInterval,
      pendingUpstreams: pending,
      bootstrapUntil,
      bootstrap: true
    };
  }

  async _removePeer(infoHash, peerId) {
    const t = await this._store.getTorrents();
    const tor = t.get(infoHash);
    if (!tor || !tor.peers) return;
    delete tor.peers[peerId];
    tor.updatedAt = Date.now();
    await this._store.putTorrent(infoHash, tor);
  }

  _selectPeers(torrent, selfPeerId, numwant, compact) {
    const peers = [];
    const now = Date.now();
    const peersMap = torrent.peers || {};
    for (const [pid, p] of Object.entries(peersMap)) {
      if (pid === selfPeerId) continue;
      // expire stale peers
      if (now - p.lastAnnounce > PEER_TTL_MS) continue;
      // only peers still downloading (left > 0) unless completed (left === 0)
      // We include all active peers; clients filter as needed.
      peers.push({ ip: p.ip, port: p.port, peerId: pid });
    }
    // shuffle for randomness
    for (let i = peers.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [peers[i], peers[j]] = [peers[j], peers[i]];
    }
    return peers.slice(0, numwant);
  }

  _bencodeOk(extra = {}) {
    const body = {
      complete: extra.complete ?? 0,
      incomplete: extra.incomplete ?? 0,
      interval: extra.interval ?? this._interval,
      'min interval': extra.minInterval ?? this._minInterval
    };
    if (extra.peers !== undefined) body.peers = extra.peers;
    /* Only include peers6 when non-empty: IPv4-only clients need no change. */
    if (extra.peers6 !== undefined && extra.peers6.length > 0) body.peers6 = extra.peers6;
    if (this._trackerId) body['tracker id'] = this._trackerId;
    if (extra.files !== undefined) body.files = extra.files;
    return new Response(encode(body), {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=binary' }
    });
  }
  _bencodeError(reason) {
    return new Response(encode({ 'failure reason': reason }), {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=binary' }
    });
  }
  _json(obj, status = 200) {
    return new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
}
