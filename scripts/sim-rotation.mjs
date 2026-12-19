/*
 * Verify the rotating window covers every configured upstream over time and
 * that the boot function converges (no permanent 120s interval).
 */

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { createCloudflareAdapter } from '../src/adapters/cloudflare.js';

const store = new MemoryStore();
const TOTAL = 137; // deliberately not a multiple of the 40-cap
const queried = [];
for (let i = 0; i < TOTAL; i++) {
  const url = `http://tracker${String(i).padStart(4, '0')}.example/announce`;
  await store.putTracker(url, { url, enabled: true, addedAt: Date.now() });
}

const adapter = createCloudflareAdapter({
  fetchImpl: async (url) => {
    queried.push(new URL(url).hostname);
    // Compact bencode with a single peer 9.9.9.9:8080
    const body = new Uint8Array([0x64,0x38,0x3a,0x63,0x6f,0x6d,0x70,0x6c,0x65,0x74,0x65,0x69,0x31,0x65,0x35,0x3a,0x70,0x65,0x65,0x72,0x73,0x36,0x3a,0x09,0x09,0x09,0x09,0x1f,0x90,0x65]);
    return new Response(body, { status: 200 });
  }
});

const tracker = new Tracker({ store, interval: 1800, minInterval: 900, trackerId: 'rot', budgetMs: 8000, adapter });
const IH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const seen = new Set();
const intervals = [];

for (let round = 0; round < 10; round++) {
  const res = await tracker.handleRequest({
    url: `http://t/announce?info_hash=${IH}&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1`
  }, { clientIp: '203.0.113.7' });
  const text = new TextDecoder('latin1').decode(new Uint8Array(await res.arrayBuffer()));
  const m = /8:intervali(\d+)e/.exec(text);
  intervals.push(m ? Number(m[1]) : -1);
  const tor = (await store.getTorrents()).get(IH);
  console.log(`round ${round + 1}: interval=${intervals[round]} cursor=${tor.upstreamCursor} pending=${(tor.pendingUpstreams||[]).length}`);
}

for (const host of queried) seen.add(host);
console.log('\nunique upstreams contacted:', seen.size, '/', TOTAL, 'after', queried.length, 'queries');
console.log('intervals:', intervals.join(', '));

const allNormal = intervals.every((v) => v === 1800);
console.log('\nRESULT:', allNormal ? 'PASS - interval stays 1800s' : 'FAIL - interval degraded');
console.log('COVERAGE:', seen.size === TOTAL ? 'PASS - all upstreams rotated in' : `PARTIAL - ${seen.size}/${TOTAL}`);
process.exit(allNormal && seen.size === TOTAL ? 0 : 1);
