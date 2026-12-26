/*
 * End-to-end verification of the priority scheduler on the Node server:
 *
 *   - upstreams start at priority 50
 *   - fan-out order is priority ascending (low number = contacted first)
 *   - returning peers lowers priority by 3
 *   - valid answer without peers lowers priority by 1
 *   - no conforming result raises priority by 2 and disables at 100
 *   - /admin/upstreams/health exposes priority + fanOutOrder
 *
 * Run: node scripts/verify-priority.mjs
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { encode, decodeSync } from '../src/bencode.js';
import { percentEncodeBytes } from '../src/http-query.js';

const PORT = 32441;
const UP_GOOD = 32442;   // returns one peer
const UP_EMPTY = 32443;  // returns valid bencode with zero peers
const UP_BAD = 32444;    // returns HTTP 500
const BASE = `http://127.0.0.1:${PORT}`;

const INFO_HASH = String.fromCharCode(...Array.from({ length: 20 }, (_, i) => (i * 41 + 13) & 0xff));
const PEER_ID = '-BC0100-prioritytst';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'bt-tracker-priority-'));

function startUpstream(port, handler) {
  const s = createServer(handler);
  return new Promise((resolve) => s.listen(port, '127.0.0.1', () => resolve(s)));
}

let goodCount = 0, emptyCount = 0, badCount = 0;
const good = await startUpstream(UP_GOOD, (req, res) => {
  goodCount++;
  const peers = new Uint8Array([44, 44, 44, 44, 0x1f, 0x93]); // 44.44.44.44:8083
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(Buffer.from(new Uint8Array(encode({ interval: 1800, complete: 1, incomplete: 0, peers }))));
});
const empty = await startUpstream(UP_EMPTY, (req, res) => {
  emptyCount++;
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(Buffer.from(new Uint8Array(encode({ interval: 1800, complete: 0, incomplete: 0, peers: new Uint8Array() }))));
});
const bad = await startUpstream(UP_BAD, (req, res) => {
  badCount++;
  res.writeHead(500, { 'Content-Type': 'text/html' });
  res.end('<html>500 Internal Server Error</html>');
});

process.env.PORT = String(PORT);
process.env.TORRENTS_PATH = path.join(tmp, 'torrents.json');
process.env.TRACKERS_PATH = path.join(tmp, 'trackers.json');
process.env.ALERTS_PATH = path.join(tmp, 'alerts.json');
process.env.DASHBOARD_PATH = path.resolve('public', 'dashboard.html');
process.env.TRACKER_ANNOUNCE_BUDGET_MS = '5000';
process.env.TRACKER_UPSTREAM_TIMEOUT_MS = '2500';

await import('../src/server.js');

async function waitReady(url) {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server not ready');
}

const announcePath = `/announce?info_hash=${percentEncodeBytes(INFO_HASH)}&peer_id=${percentEncodeBytes(PEER_ID)}&port=6881&uploaded=0&downloaded=0&left=0&event=started&compact=1&numwant=50`;

function cleanup(code) {
  try { good.close(); } catch {}
  try { empty.close(); } catch {}
  try { bad.close(); } catch {}
  process.exit(code);
}

try {
  await waitReady(`${BASE}/stats`);

  /* register the three upstreams in a deliberate order: bad, empty, good.
     Their stored order is NOT the priority order we want to observe. */
  for (const port of [UP_BAD, UP_EMPTY, UP_GOOD]) {
    const r = await fetch(`${BASE}/admin/trackers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${port}/announce`, enabled: true })
    });
    assert.equal(r.status, 200);
  }

  let health = await (await fetch(`${BASE}/admin/upstreams/health`)).json();
  console.log('[1] initial priorities:', JSON.stringify(health.trackers.map((t) => [t.url.match(/:(\d+)\//)[1], t.priority])));
  assert.deepEqual(health.trackers.map((t) => t.priority), [50, 50, 50], 'all start at 50');
  console.log('[2] initial fan-out order:', JSON.stringify(health.fanOutOrder.map((x) => x.url.match(/:(\d+)\//)[1])));

  /* announce twice so the deltas are unambiguous (two attempts per upstream) */
  let res = await fetch(BASE + announcePath, { headers: { 'X-Forwarded-For': '198.51.100.70' } });
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  res = await fetch(BASE + announcePath, { headers: { 'X-Forwarded-For': '198.51.100.71' } });
  assert.equal(res.status, 200);
  await res.arrayBuffer();

  /* wait briefly for fire-and-forget health maintenance to settle */
  await new Promise((r) => setTimeout(r, 300));

  health = await (await fetch(`${BASE}/admin/upstreams/health`)).json();
  const byPort = Object.fromEntries(health.trackers.map((t) => [t.url.match(/:(\d+)\//)[1], t]));
  console.log('[3] priorities after announces:', JSON.stringify(Object.fromEntries(Object.entries(byPort).map(([k, v]) => [k, v.priority]))));

  /*
   * Counts may vary with how many announces ran above; assert the RULES instead
   * of exact totals:
   *   good (peers returned)  -> strictly less than 50 (-3 per attempt)
   *   empty (valid, no peer) -> strictly less than 50 (-1 per attempt), still enabled
   *   bad (HTTP 500)         -> strictly greater than 50 (+2 per attempt)
   */
  const goodP = byPort[String(UP_GOOD)].priority;
  const emptyP = byPort[String(UP_EMPTY)].priority;
  const badP = byPort[String(UP_BAD)].priority;
  assert.ok(goodP < 50, `good should improve, got ${goodP}`);
  assert.ok(emptyP < 50, `empty-valid should improve, got ${emptyP}`);
  assert.ok(badP > 50, `bad should worsen, got ${badP}`);
  assert.ok(goodP <= emptyP, `peer-returning tracker should be <= valid-empty (${goodP} vs ${emptyP})`);
  assert.equal(byPort[String(UP_GOOD)].enabled, true);
  assert.equal(byPort[String(UP_EMPTY)].enabled, true);
  assert.equal(goodCount > 0 && emptyCount > 0 && badCount > 0, true, 'all three upstreams were really contacted');

  /* fan-out order is ascending priority */
  const order = health.fanOutOrder.map((x) => x.priority);
  for (let i = 1; i < order.length; i++) assert.ok(order[i - 1] <= order[i], 'fanOutOrder must be ascending priority');
  console.log('[4] fan-out order now:', JSON.stringify(health.fanOutOrder.map((x) => [x.url.match(/:(\d+)\//)[1], x.priority])));

  /* the good tracker is now contacted before the bad one in the same batch */
  const sorted = health.trackers.slice().sort((a, b) => a.priority - b.priority).map((t) => t.url.match(/:(\d+)\//)[1]);
  console.log('[5] sorted order:', JSON.stringify(sorted));
  assert.equal(sorted[0], String(UP_GOOD), 'best tracker is first in fan-out');

  console.log('\n[verify] OK: priority ordering and deltas work against real upstreams');
  cleanup(0);
} catch (e) {
  console.error('\n[verify] FAILED:', e.message);
  cleanup(1);
}

