/*
 * Prove that the tracker actually FORWARDS to upstream trackers instead of only
 * serving peers it learned locally.
 *
 * Two independent upstream servers return DIFFERENT peers. A client that has
 * never seen those peers must still receive both -> proof of forwarding.
 *
 * Run: node scripts/verify-upstream-forwarding.mjs
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { encode, decodeSync } from '../src/bencode.js';
import { percentEncodeBytes, parseRawQuery } from '../src/http-query.js';

const PORT = 32221;
const UP_A = 32222;
const UP_B = 32223;
const BASE = `http://127.0.0.1:${PORT}`;

const INFO_HASH = String.fromCharCode(...Array.from({ length: 20 }, (_, i) => (i * 37 + 11) & 0xff));
const PEER_ID = '-BC0100-testclient01';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'bt-tracker-fwd-'));

function makeUpstream(port, ipBytes) {
  const seen = { announces: 0, lastQuery: null };
  const server = createServer((req, res) => {
    seen.announces++;
    seen.lastQuery = parseRawQuery(req.url);
    const peers = new Uint8Array(ipBytes);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(Buffer.from(new Uint8Array(encode({ interval: 1800, complete: 1, incomplete: 0, peers }))));
  });
  return { server, seen, ready: new Promise((r) => server.listen(port, '127.0.0.1', r)) };
}

const upA = makeUpstream(UP_A, [11, 11, 11, 11, 0x1f, 0x90]); // 11.11.11.11:8080
const upB = makeUpstream(UP_B, [22, 22, 22, 22, 0x1f, 0x91]); // 22.22.22.22:8081
await Promise.all([upA.ready, upB.ready]);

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
  try { upA.server.close(); } catch {}
  try { upB.server.close(); } catch {}
  process.exit(code);
}

const announcePath = `/announce?info_hash=${percentEncodeBytes(INFO_HASH)}&peer_id=${percentEncodeBytes(PEER_ID)}&port=6881&uploaded=0&downloaded=0&left=0&event=started&compact=1&numwant=50`;

try {
  await waitReady(`${BASE}/stats`);

  /* 1. no upstream configured yet: tracker returns only local peers (none) */
  let res = await fetch(BASE + announcePath, { headers: { 'X-Forwarded-For': '198.51.100.40' } });
  let body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  console.log('[1] no upstreams -> peers:', JSON.stringify(peersOf(body)));
  assert.equal(peersOf(body).length, 0);

  let stats = await (await fetch(`${BASE}/stats`)).json();
  console.log('    upstream stats:', JSON.stringify(stats.upstream));

  /* 2. register both upstreams */
  for (const port of [UP_A, UP_B]) {
    const r = await fetch(`${BASE}/admin/trackers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${port}/announce`, enabled: true })
    });
    assert.equal(r.status, 200);
  }
  stats = await (await fetch(`${BASE}/stats`)).json();
  assert.equal(stats.trackers, 2);

  /* 3. probe: upstreams must be reachable from this process */
  const probe = await (await fetch(`${BASE}/admin/upstreams/probe`)).json();
  console.log('[2] upstream probe:', JSON.stringify({ configured: probe.configured, reachable: probe.reachable, withPeers: probe.withPeers }));
  assert.equal(probe.reachable, 2, 'both upstreams must answer the probe');

  /* 4. announce: response must contain BOTH upstream peers (forwarding proof) */
  res = await fetch(BASE + announcePath, { headers: { 'X-Forwarded-For': '198.51.100.41' } });
  body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  const peers = peersOf(body);
  console.log('[3] announce with 2 upstreams -> peers:', JSON.stringify(peers));

  assert.ok(upA.seen.announces >= 1, 'upstream A must have been queried');
  assert.ok(upB.seen.announces >= 1, 'upstream B must have been queried');
  assert.ok(peers.includes('11.11.11.11:8080'), `upstream A peer missing; got ${JSON.stringify(peers)}`);
  assert.ok(peers.includes('22.22.22.22:8081'), `upstream B peer missing; got ${JSON.stringify(peers)}`);

  /* 5. upstreams received an intact binary info_hash */
  console.log('[4] upstream A info_hash bytes:', upA.seen.lastQuery.info_hash.length);
  assert.equal(upA.seen.lastQuery.info_hash, INFO_HASH, 'info_hash must arrive byte-identical');

  /* 6. stats prove forwarding happened */
  stats = await (await fetch(`${BASE}/stats`)).json();
  console.log('[5] upstream stats:', JSON.stringify(stats.upstream));
  assert.ok(stats.upstream.succeeded >= 2, 'stats must record successful upstream queries');
  assert.ok(stats.upstream.peersReceived >= 2, 'stats must record received upstream peers');

  console.log('\n[verify] OK: tracker forwards to upstreams and merges their peers');
  cleanup(0);
} catch (e) {
  console.error('\n[verify] FAILED:', e.message);
  cleanup(1);
}
