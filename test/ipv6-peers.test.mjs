import test from 'node:test';
import assert from 'node:assert/strict';

import { decodeSync } from '../src/bencode.js';
import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';

const INFO_HASH = '0123456789abcdef0123456789abcdef01234567';

function hexToRaw(hex) {
  let out = '';
  for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return out;
}
function pct(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    out += '%' + (c < 16 ? '0' : '') + c.toString(16).toUpperCase();
  }
  return out;
}
function announceUrl(peerId, { ip, port, event = '' }) {
  const parts = [
    `info_hash=${pct(hexToRaw(INFO_HASH))}`,
    `peer_id=${pct(peerId)}`,
    `port=${port}`,
    'left=0',
    'compact=1',
    `ip=${encodeURIComponent(ip)}`
  ];
  if (event) parts.push(`event=${event}`);
  return `http://tracker.local/announce?${parts.join('&')}`;
}

function makeTracker(store = new MemoryStore()) {
  return new Tracker({ store, interval: 1800, minInterval: 900, trackerId: 'v6-test' });
}

async function announce(tracker, peerId, opts) {
  const res = await tracker.handleRequest({ url: announceUrl(peerId, opts) });
  return decodeSync(new Uint8Array(await res.arrayBuffer()));
}

const IPV6 = '2408:8256:328e:a8e:5180:cdbd:1c43:33cb';

test('an IPv6 client peer is stored and returned in peers6 (18 bytes)', async () => {
  const tracker = makeTracker();
  await announce(tracker, '-BC0100-aaaaaaaaaaaa', { ip: IPV6, port: 25019 });

  const body = await announce(tracker, '-BC0100-bbbbbbbbbbbb', { ip: '203.0.113.50', port: 6881 });
  assert.ok(body.peers6 instanceof Uint8Array, 'IPv6 peer must be announced via peers6');
  assert.equal(body.peers6.length, 18, '16 address bytes + 2 port bytes');

  /* Address bytes: groups are zero-padded, so compare against the padded hex. */
  const expected = IPV6.split(':').map((g) => g.padStart(4, '0')).join('');
  const actual = [...body.peers6.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
  assert.equal(actual, expected);
  assert.equal((body.peers6[16] << 8) | body.peers6[17], 25019);
});

test('IPv4 peers still go to the compact peers field', async () => {
  const tracker = makeTracker();
  await announce(tracker, '-BC0100-aaaaaaaaaaaa', { ip: '198.51.100.7', port: 6881 });

  const body = await announce(tracker, '-BC0100-bbbbbbbbbbbb', { ip: '203.0.113.51', port: 6882 });
  assert.equal(body.peers.length, 6);
  assert.deepEqual([...body.peers], [198, 51, 100, 7, (6881 >> 8) & 0xff, 6881 & 0xff]);
  assert.equal(body.peers6, undefined, 'no peers6 field when there are no IPv6 peers');
});

test('IPv4 and IPv6 peers are returned together in one response', async () => {
  const tracker = makeTracker();
  await announce(tracker, '-BC0100-v4aaaaaaaaaa', { ip: '198.51.100.9', port: 7001 });
  await announce(tracker, '-BC0100-v6aaaaaaaaaa', { ip: IPV6, port: 7002 });

  const body = await announce(tracker, '-BC0100-selfaaaaaaaa', { ip: '203.0.113.52', port: 7003 });
  assert.equal(body.peers.length, 6);
  assert.equal(body.peers6.length, 18);
});

test('private / loopback / link-local / ULA addresses are never announced', async () => {
  const tracker = makeTracker();
  const bogus = ['10.0.0.5', '192.168.1.4', '172.16.0.1', '127.0.0.1', '169.254.1.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', 'fc00::1'];
  for (let i = 0; i < bogus.length; i++) {
    await announce(tracker, `-BC0100-bogus${String(i).padStart(7, '0')}`, { ip: bogus[i], port: 6000 + i });
  }

  const body = await announce(tracker, '-BC0100-selfaaaaaaaa', { ip: '203.0.113.53', port: 7004 });
  assert.equal(body.peers.length, 0);
  assert.equal(body.peers6, undefined);
});
