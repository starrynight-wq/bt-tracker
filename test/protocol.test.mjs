import test from 'node:test';
import assert from 'node:assert/strict';

import { parseRawQuery, decodeQueryComponent, percentEncodeBytes } from '../src/http-query.js';
import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { buildAnnounceUrl } from '../src/adapters/common.js';
import { decodeSync } from '../src/bencode.js';

/* 20-byte info_hash containing high bytes (the BitComet failure case). */
const RAW_IH = '\x01\x23\x45\x67\x89\xab\xcd\xef\x01\x23\x45\x67\x89\xab\xcd\xef\x01\x23\x45\x67';
const RAW_IH_HEX = '0123456789abcdef0123456789abcdef01234567';
/* Percent-encoded per byte, as real BitTorrent clients send it. */
const RAW_IH_PCT = '%01%23%45%67%89%AB%CD%EF%01%23%45%67%89%AB%CD%EF%01%23%45%67';
const RAW_PEER = '\x2d\x42\x43\x30\x31\x30\x30\x2d\x61\x62\x63\x64\x65\x66\x67\x68\x69\x6a\x6b\x6c';
const RAW_PEER_PCT = '%2D%42%43%30%31%30%30%2D%61%62%63%64%65%66%67%68%69%6A%6B%6C';

function announceUrl(extra = '') {
  return `http://t/announce?info_hash=${RAW_IH_PCT}&peer_id=${RAW_PEER_PCT}&port=6881&uploaded=0&downloaded=0&left=0&event=started&compact=1${extra}`;
}

test('parseRawQuery preserves binary info_hash as exactly 20 bytes', () => {
  const q = parseRawQuery(announceUrl());
  assert.equal(q.info_hash.length, 20, 'info_hash must stay 20 bytes, not UTF-8 expanded');
  assert.equal(q.peer_id.length, 20);
  // every char is a single byte value
  for (const ch of q.info_hash) assert.ok(ch.charCodeAt(0) <= 0xff);
  assert.equal(q.info_hash, RAW_IH);
});

test('searchParams comparison: UTF-8 decoding is what corrupted info_hash', () => {
  const viaUrl = new URL(announceUrl()).searchParams.get('info_hash');
  const viaRaw = parseRawQuery(announceUrl()).info_hash;
  // The length can look fine (20 chars) but every byte >= 0x80 became U+FFFD,
  // so the hash silently changed identity.
  assert.notEqual(viaUrl, RAW_IH, 'searchParams corrupts high bytes');
  assert.equal(viaRaw, RAW_IH, 'new parser keeps the original bytes');
  assert.equal(new TextEncoder().encode(viaUrl).length, 36, 'searchParams turns 20 bytes into 36 UTF-8 bytes');
  const badBytes = [...viaUrl].filter((ch) => ch.charCodeAt(0) === 0xfffd).length;
  assert.equal(badBytes, 8, 'eight high bytes became replacement characters');
});

test('decodeQueryComponent keeps plus signs and decodes %XX per byte', () => {
  assert.equal(decodeQueryComponent('a+b'), 'a+b');
  assert.equal(decodeQueryComponent('%00%ff'), '\x00\xff');
  assert.equal(decodeQueryComponent('100%'), '100%');
  // percent-encoding is canonicalised, so assert the round trip instead of a
  // literal string: safe bytes may stay unescaped (e.g. %45 -> E, %67 -> g).
  const encoded = percentEncodeBytes(RAW_IH);
  assert.equal(decodeQueryComponent(encoded), RAW_IH);
  assert.match(encoded, /^[\x20-\x7e]+$/, 'encoded output is pure ASCII');
  assert.ok(encoded.length >= 40, 'every high/control byte is escaped');
});

test('announce stores the correct infoHash key derived from raw bytes', async () => {
  const store = new MemoryStore();
  const tracker = new Tracker({ store, interval: 1800, minInterval: 900, adapter: null });

  const res = await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.7' });
  assert.equal(res.status, 200);

  const torrents = await store.getTorrents();
  const keys = [...torrents.keys()];
  assert.deepEqual(keys, [RAW_IH_HEX], 'torrent key must be the 40-char hex hash');
  const torrent = torrents.get(RAW_IH_HEX);
  const peer = Object.values(torrent.peers)[0];
  assert.equal(peer.ip, '203.0.113.7', 'real client IP must be stored');
  assert.equal(peer.port, 6881);
});

test('two clients with the same raw info_hash share one torrent entry (peer discovery works)', async () => {
  const store = new MemoryStore();
  const tracker = new Tracker({ store, interval: 1800, minInterval: 900, adapter: null });

  const peerA = '\x2d\x42\x43\x30\x31\x30\x30\x2d\x61\x62\x63\x64\x65\x66\x67\x68\x69\x6a\x6b\x6c';
  const peerB = '\x2d\x42\x43\x30\x31\x30\x30\x2d\x4d\x4e\x4f\x50\x51\x52\x53\x54\x55\x56\x57\x58';
  const pctA = percentEncodeBytes(peerA);
  const pctB = percentEncodeBytes(peerB);

  await tracker.handleRequest({
    url: `http://t/announce?info_hash=${RAW_IH_PCT}&peer_id=${pctA}&port=6881&left=0&compact=1&event=started`
  }, { clientIp: '198.51.100.10' });

  const res = await tracker.handleRequest({
    url: `http://t/announce?info_hash=${RAW_IH_PCT}&peer_id=${pctB}&port=6882&left=0&compact=1&event=started`
  }, { clientIp: '198.51.100.20' });

  const body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  assert.equal(body['failure reason'], undefined);
  assert.equal(body.peers.length, 6, 'second client must receive the first client as a peer');
  const ip = [body.peers[0], body.peers[1], body.peers[2], body.peers[3]].join('.');
  assert.equal(ip, '198.51.100.10');
});

test('bogus peer addresses are never announced', async () => {
  const store = new MemoryStore();
  await store.putTorrent(RAW_IH_HEX, {
    infoHash: RAW_IH_HEX,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completed: 0,
    peers: {
      zero: { peerId: 'zero', ip: '0.0.0.0', port: 6881, left: 0, lastAnnounce: Date.now() },
      bcast: { peerId: 'bcast', ip: '255.255.255.255', port: 6881, left: 0, lastAnnounce: Date.now() },
      priv: { peerId: 'priv', ip: '192.168.1.5', port: 6881, left: 0, lastAnnounce: Date.now() },
      loop: { peerId: 'loop', ip: '127.0.0.1', port: 6881, left: 0, lastAnnounce: Date.now() },
      good: { peerId: 'good', ip: '203.0.113.9', port: 51413, left: 0, lastAnnounce: Date.now() }
    }
  });
  const tracker = new Tracker({ store, interval: 1800, minInterval: 900, adapter: null });
  const res = await tracker.handleRequest({ url: announceUrl() }, { clientIp: '198.51.100.30' });
  const body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  assert.equal(body.peers.length, 6, 'only the routable peer should be returned');
  const ip = [body.peers[0], body.peers[1], body.peers[2], body.peers[3]].join('.');
  assert.equal(ip, '203.0.113.9');
});

test('scrape echoes the info_hash as 20 raw bytes', async () => {
  const store = new MemoryStore();
  const tracker = new Tracker({ store, interval: 1800, minInterval: 900, adapter: null });
  await tracker.handleRequest({ url: announceUrl() }, { clientIp: '203.0.113.7' });

  const res = await tracker.handleRequest({ url: `http://t/scrape?info_hash=${RAW_IH_PCT}` });
  const body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  const file = body.files[0];
  assert.ok(file.info_hash instanceof Uint8Array);
  assert.equal(file.info_hash.length, 20, 'bencoded info_hash must be 20 bytes');
  assert.equal([...file.info_hash].map((b) => (b < 16 ? '0' : '') + b.toString(16)).join(''), RAW_IH_HEX);
  assert.equal(file.complete, 1);
});

test('buildAnnounceUrl keeps binary params percent-encoded per byte', () => {
  const url = buildAnnounceUrl('http://up.example/announce', {
    info_hash: RAW_IH,
    peer_id: RAW_PEER,
    port: 6881,
    compact: 1
  });
  assert.ok(url.includes('port=6881'), url);
  assert.ok(url.includes('compact=1'), url);
  assert.ok(!url.includes('41313'), 'no UTF-8 double encoding');
  // the upstream must receive exactly the same 20 bytes the client sent
  const parsed = parseRawQuery(url);
  assert.equal(parsed.info_hash, RAW_IH);
  assert.equal(parsed.peer_id, RAW_PEER);
});

test('buildAnnounceUrl drops a baked-in placeholder query', () => {
  const url = buildAnnounceUrl('http://up.example/announce?info_hash=OLD', {
    info_hash: RAW_IH,
    port: 6881
  });
  assert.equal((url.match(/info_hash=/g) || []).length, 1, url);
  assert.equal(parseRawQuery(url).info_hash, RAW_IH);
});

test('invalid info_hash length is rejected instead of creating a junk torrent', async () => {
  const store = new MemoryStore();
  const tracker = new Tracker({ store, interval: 1800, minInterval: 900, adapter: null });
  const res = await tracker.handleRequest({ url: 'http://t/announce?info_hash=short&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1' });
  const body = decodeSync(new Uint8Array(await res.arrayBuffer()));
  const reason = body['failure reason'];
  const reasonText = reason instanceof Uint8Array ? new TextDecoder().decode(reason) : String(reason);
  assert.match(reasonText, /invalid info_hash/);
  assert.equal((await store.getTorrents()).size, 0);
});