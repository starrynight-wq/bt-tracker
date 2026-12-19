/*
 * End-to-end verification of the auto-updating tracker list (subscription).
 *
 * Scenario (mirrors BitComet's "每天自动更新 Tracker 服务器列表"):
 *   1. subscription configured with a remote plain-text tracker list
 *   2. NO manual import: the list is pulled automatically
 *   3. announcing to the tracker must forward to those list trackers
 *   4. a second announce must NOT re-fetch the list (interval not elapsed)
 *   5. POST /admin/trackers/sync/refresh forces an immediate update
 *
 * Run: node scripts/verify-auto-sync.mjs
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { encode, decodeSync } from '../src/bencode.js';
import { percentEncodeBytes } from '../src/http-query.js';

const PORT = 32331;
const LIST_PORT = 32332;
const UPSTREAM_PORT = 32333;
const BASE = `http://127.0.0.1:${PORT}`;

const INFO_HASH = String.fromCharCode(...Array.from({ length: 20 }, (_, i) => (i * 53 + 7) & 0xff));
const PEER_ID = '-BC0100-syncclient0';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'bt-tracker-sync-'));

/* ---- plain-text tracker list server (counts fetches) ---- */
let listFetches = 0;
let listBody = `# auto tracker list\nhttp://127.0.0.1:${UPSTREAM_PORT}/announce\nudp://skip.example:80/announce\n`;
const listServer = createServer((req, res) => {
  listFetches++;
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(listBody);
});
await new Promise((r) => listServer.listen(LIST_PORT, '127.0.0.1', r));

/* ---- upstream tracker returned by the list ---- */
let upstreamQueries = 0;
const upstream = createServer((req, res) => {
  upstreamQueries++;
  const peers = new Uint8Array([33, 33, 33, 33, 0x1f, 0x92]); // 33.33.33.33:8082
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(Buffer.from(new Uint8Array(encode({ interval: 1800, complete: 3, incomplete: 0, peers }))));
});
await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

process.env.PORT = String(PORT);
process.env.TORRENTS_PATH = path.join(tmp, 'torrents.json');
process.env.TRACKERS_PATH = path.join(tmp, 'trackers.json');
process.env.ALERTS_PATH = path.join(tmp, 'alerts.json');
process.env.DASHBOARD_PATH = path.resolve('public', 'dashboard.html');
process.env.TRACKER_ANNOUNCE_BUDGET_MS = '3000';
process.env.TRACKER_UPSTREAM_TIMEOUT_MS = '2000';

await import('../src/server.js');

async function waitReady(url) {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server not ready');
}

function peersOf(body) {
  const out = [];
  if (body.peers instanceof Uint8Array) {
    for (let i = 0; i + 5 < body.peers.length; i += 6) {
      out.push(`${body.peers[i]}.${body.peers[i + 1]}.${body.peers[i + 2]}.${body.peers[i + 3]}:${(body.peers[i + 4] << 8) | body.peers[i + 5]}`);
    }
  }
  return out;
}

function cleanup(code) {
  try { listServer.close(); } catch {}
  try { upstream.close(); } catch {}
  process.exit(code);
}

const announcePath = `/announce?info_hash=${percentEncodeBytes(INFO_HASH)}&peer_id=${percentEncodeBytes(PEER_ID)}&port=6881&uploaded=0&downloaded=0&left=0&event=started&compact=1&numwant=50`;

try {
  await waitReady(`${BASE}/stats`);

  /* 1. configure the subscription (no manual import) */
  let res = await fetch(`${BASE}/admin/trackers/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      urls: [`http://127.0.0.1:${LIST_PORT}/trackers_best.txt`],
      intervalHours: 24,
      mode: 'merge'
    })
  });
  assert.equal(res.status, 200);
  let cfg = await res.json();
  console.log('[1] subscription configured:', JSON.stringify({ enabled: cfg.enabled, urls: cfg.urls, intervalHours: cfg.intervalHours, due: cfg.due }));
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.due, true, 'new subscription refreshes on the next request');

  /* 2. first announce triggers the lazy refresh */
  res = await fetch(BASE + announcePath, { headers: { 'X-Forwarded-For': '198.51.100.60' } });
  let body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  // give the fire-and-forget refresh a moment to finish
  for (let i = 0; i < 40 && listFetches === 0; i++) await new Promise((r) => setTimeout(r, 50));
  console.log('[2] after first announce: listFetches=', listFetches, 'peers=', JSON.stringify(peersOf(body)));
  assert.equal(listFetches, 1, 'announce must lazily fetch the subscription list');
  assert.deepEqual(peersOf(body), [], 'first announce cannot use the list yet (refresh is async)');

  const stats = await (await fetch(`${BASE}/stats`)).json();
  console.log('[3] trackers after refresh:', stats.trackers, '(expect 1 http tracker; udp skipped)');
  assert.equal(stats.trackers, 1);

  /* 3. second announce now forwards to the list tracker */
  cfg = await (await fetch(`${BASE}/admin/trackers/sync`)).json();
  console.log('[4] subscription state:', JSON.stringify({ lastRefreshAt: cfg.lastRefreshAt, nextRefreshAt: cfg.nextRefreshAt, due: cfg.due, managedCount: cfg.managedCount }));
  assert.equal(cfg.due, false, 'interval has not elapsed');
  assert.ok(cfg.lastRefreshAt > 0);
  assert.ok(cfg.nextRefreshAt > cfg.lastRefreshAt, 'next refresh scheduled');

  res = await fetch(BASE + announcePath, { headers: { 'X-Forwarded-For': '198.51.100.61' } });
  body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  const peers = peersOf(body);
  console.log('[5] second announce peers:', JSON.stringify(peers));
  assert.ok(peers.includes('33.33.33.33:8082'), `must forward to list tracker; got ${JSON.stringify(peers)}`);
  assert.equal(upstreamQueries, 1, 'upstream from the auto-updated list was queried');

  const before = listFetches;
  await fetch(BASE + announcePath, { headers: { 'X-Forwarded-For': '198.51.100.62' } });
  console.log('[6] list fetch count after another announce:', listFetches, '(must not increase)');
  assert.equal(listFetches, before, 'no refetch while the interval has not elapsed');

  /* 4. force an immediate refresh */
  res = await fetch(`${BASE}/admin/trackers/sync/refresh`, { method: 'POST' });
  assert.equal(res.status, 200);
  const forced = await res.json();
  console.log('[7] forced refresh result:', JSON.stringify({ ok: forced.result.ok, added: forced.result.added, fetched: forced.result.fetched }));
  assert.equal(forced.result.ok, true);
  assert.equal(listFetches, before + 1, 'forced refresh refetches the list');

  /* 5. changing the list content is picked up by the next refresh */
  listBody = `http://127.0.0.1:${UPSTREAM_PORT}/announce\nhttp://extra.example/announce\n`;
  await fetch(`${BASE}/admin/trackers/sync/refresh`, { method: 'POST' });
  const stats2 = await (await fetch(`${BASE}/stats`)).json();
  console.log('[8] trackers after list change:', stats2.trackers, '(expect 2)');
  assert.equal(stats2.trackers, 2);

  console.log('\n[verify] OK: tracker list auto-updates from its subscription and is used for forwarding');
  cleanup(0);
} catch (e) {
  console.error('\n[verify] FAILED:', e.message);
  cleanup(1);
}
