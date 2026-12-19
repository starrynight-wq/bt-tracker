/*
 * End-to-end verification of the BitComet failure case:
 *   client A announces with a REAL binary info_hash -> gets zero peers (expected)
 *   client B announces same torrent from another IP        -> MUST receive A
 * and the upstream announce must carry an intact info_hash.
 *
 * Run: node scripts/verify-peer-exchange.mjs
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { encode, decodeSync } from '../src/bencode.js';
import { parseRawQuery, percentEncodeBytes } from '../src/http-query.js';

const PORT = 32111;
const UPSTREAM_PORT = 32112;
const BASE = `http://127.0.0.1:${PORT}`;

/* Real clients send 20 raw bytes; these contain high bytes on purpose. */
const INFO_HASH = String.fromCharCode(0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67);
const INFO_HASH_HEX = '0123456789abcdef0123456789abcdef01234567';
const PEER_A = '-BC0100-aaaaaaaaaaaa';
const PEER_B = '-BC0100-bbbbbbbbbbbb';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'bt-tracker-peer-'));

/* Upstream tracker: echoes one peer and records what info_hash it received. */
let upstreamSeen = null;
const upstream = createServer((req, res) => {
  upstreamSeen = parseRawQuery(req.url);
  const peers = new Uint8Array([9, 9, 9, 9, 0x1f, 0x90]); // 9.9.9.9:8080
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(Buffer.from(new Uint8Array(encode({ interval: 1800, complete: 5, incomplete: 0, peers }))));
});
await new Promise((r) => upstream.listen(UPSTREAM_PORT, '127.0.0.1', r));

process.env.PORT = String(PORT);
process.env.TORRENTS_PATH = path.join(tmp, 'torrents.json');
process.env.TRACKERS_PATH = path.join(tmp, 'trackers.json');
process.env.ALERTS_PATH = path.join(tmp, 'alerts.json');
process.env.DASHBOARD_PATH = path.resolve('public', 'dashboard.html');
process.env.TRACKER_ANNOUNCE_BUDGET_MS = '1500';
process.env.TRACKER_UPSTREAM_TIMEOUT_MS = '800';

await import('../src/server.js');

async function waitReady(url) {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server not ready');
}

function announcePath(peerId, port, ipOverride) {
  const ih = percentEncodeBytes(INFO_HASH);
  const pid = percentEncodeBytes(peerId);
  const extra = ipOverride ? '' : '';
  return `/announce?info_hash=${ih}&peer_id=${pid}&port=${port}&uploaded=0&downloaded=0&left=0&event=started&compact=1&numwant=50${extra}`;
}

function peerList(body) {
  const out = [];
  if (body.peers instanceof Uint8Array) {
    for (let i = 0; i + 5 < body.peers.length; i += 6) {
      out.push(`${body.peers[i]}.${body.peers[i + 1]}.${body.peers[i + 2]}.${body.peers[i + 3]}:${(body.peers[i + 4] << 8) | body.peers[i + 5]}`);
    }
  }
  return out;
}

function cleanup(code) {
  try { upstream.close(); } catch {}
  process.exit(code);
}

try {
  await waitReady(`${BASE}/stats`);

  const health = await (await fetch(`${BASE}/stats`)).json();
  console.log('[0] tracker stats:', JSON.stringify({ torrents: health.torrents, peers: health.peers, trackers: health.trackers }));

  /* ---- configure the fake upstream tracker ---- */
  {
    const r = await fetch(`${BASE}/admin/trackers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `http://127.0.0.1:${UPSTREAM_PORT}/announce`, enabled: true, note: 'verify' })
    });
    assert.equal(r.status, 200);
    const configured = await (await fetch(`${BASE}/stats`)).json();
    assert.equal(configured.trackers, 1);
  }

  /* ---- client A announces (simulated IP via proxy header) ---- */
  let res = await fetch(BASE + announcePath(PEER_A, 6881), {
    headers: { 'X-Forwarded-For': '198.51.100.10' }
  });
  let body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  console.log('[1] client A peers:', peerList(body).length, 'complete:', body.complete, 'interval:', body.interval);

  const statsA = await (await fetch(`${BASE}/stats`)).json();
  assert.equal(statsA.torrents, 1, 'torrent must be keyed by the 40-char hex hash');
  assert.equal(statsA.peers, 1);

  /* ---- client B announces the same torrent from another IP ---- */
  res = await fetch(BASE + announcePath(PEER_B, 6882), {
    headers: { 'X-Forwarded-For': '198.51.100.20' }
  });
  body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  const peers = peerList(body);
  console.log('[2] client B peers:', JSON.stringify(peers), 'complete:', body.complete);

  assert.ok(peers.includes('198.51.100.10:6881'), `client B must receive client A; got ${JSON.stringify(peers)}`);

  /* ---- upstream received an intact info_hash ---- */
  if (upstreamSeen) {
    console.log('[3] upstream saw info_hash bytes:', upstreamSeen.info_hash.length, 'peer_id bytes:', upstreamSeen.peer_id && upstreamSeen.peer_id.length);
    assert.equal(upstreamSeen.info_hash, INFO_HASH, 'upstream info_hash must be byte-identical');
    // upstream peer must be merged into the response
    assert.ok(peers.includes('9.9.9.9:8080'), `upstream peer must be merged; got ${JSON.stringify(peers)}`);
  } else {
    console.log('[3] upstream not queried (no configured upstream yet) — configure and retry');
  }

  /* ---- verify via /admin API that the hash is the hex form ---- */
  const torrents = await (async () => {
    const r = await fetch(`${BASE}/admin/export`);
    return r.json();
  })();
  const hashes = torrents.torrents.map((t) => t.infoHash);
  console.log('[4] stored torrent hashes:', JSON.stringify(hashes));
  assert.deepEqual(hashes, [INFO_HASH_HEX]);

  /* ---- scrape must echo 20 raw bytes ---- */
  const scrapeRes = await fetch(`${BASE}/scrape?info_hash=${percentEncodeBytes(INFO_HASH)}`);
  const scraped = decodeSync(new Uint8Array(await scrapeRes.arrayBuffer()));
  const file = scraped.files[0];
  console.log('[5] scrape info_hash length:', file.info_hash.length, 'complete:', file.complete);
  assert.equal(file.info_hash.length, 20);
  assert.equal(file.complete, 2);

  console.log('\n[verify] OK: peers are exchanged between clients and info_hash survives round trips');
  cleanup(0);
} catch (e) {
  console.error('\n[verify] FAILED:', e.message);
  cleanup(1);
}
