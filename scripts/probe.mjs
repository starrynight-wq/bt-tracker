/*
 * Live probe of a deployed bt-tracker instance.
 * Usage: node scripts/probe.mjs [baseUrl]
 */

import { decodeSync } from '../src/bencode.js';

const BASE = process.argv[2] || 'https://bt-tracker-pages.pages.dev';
const INFO_HASH_HEX = '0123456789abcdef0123456789abcdef01234567';
const PEER_ID = 'abcdefghijklmnopqrst';

function hexToRaw(hex) {
  let out = '';
  for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  return out;
}

function enc(raw) {
  let s = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    s += '%' + (c < 16 ? '0' : '') + c.toString(16).toUpperCase();
  }
  return s;
}

async function get(path) {
  const url = BASE + path;
  const res = await fetch(url, { headers: { 'User-Agent': 'BitComet/2.0' } });
  const buf = new Uint8Array(await res.arrayBuffer());
  return { res, buf };
}

function describeBencode(buf) {
  try {
    const d = decodeSync(buf);
    const peers = d.peers;
    const count = peers instanceof Uint8Array ? Math.floor(peers.length / 6) : (Array.isArray(peers) ? peers.length : '?');
    return {
      complete: d.complete,
      incomplete: d.incomplete,
      interval: d.interval,
      minInterval: d['min interval'],
      trackerId: d['tracker id'],
      failure: d['failure reason'],
      peersField: peers instanceof Uint8Array ? 'compact' : Array.isArray(peers) ? 'list' : 'missing',
      peerCount: count,
      rawLen: buf.length
    };
  } catch (e) {
    return { parseError: String(e && e.message), text: new TextDecoder().decode(buf).slice(0, 300) };
  }
}

console.log('=== BASE:', BASE);

/* 1. stats */
{
  const { res, buf } = await get('/stats');
  const text = new TextDecoder().decode(buf);
  console.log('\n[1] /stats', res.status, text.slice(0, 500));
}

/* 2. tracker-links (may be auth protected) */
{
  const { res, buf } = await get('/admin/tracker-links');
  const text = new TextDecoder().decode(buf);
  console.log('\n[2] /admin/tracker-links', res.status, text.slice(0, 300));
}

/* 3. announce exactly like a client: raw 20-byte info_hash + peer_id */
{
  const path = `/announce?info_hash=${enc(hexToRaw(INFO_HASH_HEX))}&peer_id=${enc(PEER_ID)}&port=6881&uploaded=0&downloaded=0&left=0&event=started&compact=1&numwant=50&key=ABCDEF01`;
  const { res, buf } = await get(path);
  console.log('\n[3] /announce (binary info_hash)', res.status, res.headers.get('content-type'));
  console.log(JSON.stringify(describeBencode(buf), null, 2));
  console.log('raw:', JSON.stringify(new TextDecoder('latin1').decode(buf)).slice(0, 400));
}

/* 4. announce with hex info_hash (easier form) */
{
  const path = `/announce?info_hash=${INFO_HASH_HEX}&peer_id=${PEER_ID}&port=6881&uploaded=0&downloaded=0&left=0&event=started&compact=1&numwant=50`;
  const { res, buf } = await get(path);
  console.log('\n[4] /announce (hex info_hash)', res.status);
  console.log(JSON.stringify(describeBencode(buf), null, 2));
}

/* 5. scrape */
{
  const { res, buf } = await get(`/scrape?info_hash=${enc(hexToRaw(INFO_HASH_HEX))}`);
  console.log('\n[5] /scrape', res.status);
  try { console.log(JSON.stringify(decodeSync(buf), (k, v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : v)).slice(0, 400)); }
  catch (e) { console.log('parse error', e.message, new TextDecoder().decode(buf).slice(0, 200)); }
}
