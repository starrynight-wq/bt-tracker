/*
 * Simulate the deployed scenario: 1242 enabled upstreams + Cloudflare 40-cap.
 * Shows how many announces a full sweep needs and how the interval behaves.
 */

import { MemoryStore } from '../src/store.js';
import { Tracker } from '../src/tracker.js';
import { createCloudflareAdapter } from '../src/adapters/cloudflare.js';

const store = new MemoryStore();
const TOTAL = 1242;

for (let i = 0; i < TOTAL; i++) {
  const url = `http://tracker${i}.example/announce`;
  await store.putTracker(url, { url, enabled: true, addedAt: Date.now() });
}

let queriedTotal = 0;
const adapter = createCloudflareAdapter({
  fetchImpl: async () => {
    queriedTotal++;
    // Simulate a healthy upstream returning nothing (common for dead trackers).
    return new Response(new Uint8Array([0x64, 0x65, 0x65, 0x31, 0x3a, 0x70, 0x36, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), { status: 200 });
  }
});

const tracker = new Tracker({
  store,
  interval: 1800,
  minInterval: 900,
  trackerId: 'sim',
  budgetMs: 8000,
  adapter
});

const IH = '0123456789abcdef0123456789abcdef01234567';
let round = 0;
const intervals = [];
let firstNormal = null;

while (round < 40) {
  round++;
  const res = await tracker.handleRequest({
    url: `http://t/announce?info_hash=${IH}&peer_id=abcdefghijklmnopqrst&port=6881&left=0&compact=1`
  }, { clientIp: '203.0.113.5' });
  const buf = new Uint8Array(await res.arrayBuffer());
  const m = /8:intervali(\d+)e/.exec(new TextDecoder('latin1').decode(buf));
  const interval = m ? Number(m[1]) : -1;
  intervals.push(interval);
  const tor = (await store.getTorrents()).get(IH);
  const pending = (tor.pendingUpstreams || []).length;
  if (round <= 5 || pending === 0) {
    console.log(`round ${round}: interval=${interval}s pending=${pending} queriedSoFar=${queriedTotal}`);
  }
  if (pending === 0 && firstNormal === null) firstNormal = round;
  if (firstNormal !== null && round > firstNormal + 2) break;
}

console.log('\n--- summary ---');
console.log('total enabled upstreams :', TOTAL);
console.log('rounds to full sweep    :', firstNormal);
console.log('time to full sweep      :', firstNormal ? (firstNormal * 120 / 60).toFixed(0) + ' min (at 120s bootstrap)' : 'n/a');
console.log('intervals (first 8)     :', intervals.slice(0, 8).join(', '));
console.log('queries per announce    :', Math.round(queriedTotal / round));
