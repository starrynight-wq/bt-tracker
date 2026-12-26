/*
 * End-to-end verification of the daily 5% priority prune.
 *
 * Simulates "yesterday's priorities" by pre-seeding the daily checkpoint file,
 * then sends the first request of the day and checks:
 *   - the largest 5% (ties at the boundary included) become LONG-TERM UNAVAILABLE
 *   - every tracker's priority is reset to 1
 *   - the daily checkpoint is written and the next request does not re-run it
 *
 * Run: node scripts/verify-daily-prune.mjs
 */

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PORT = 32551;
const BASE = `http://127.0.0.1:${PORT}`;

const tmp = await mkdtemp(path.join(os.tmpdir(), 'bt-tracker-daily-'));
await mkdir(tmp, { recursive: true });

/* yesterday's checkpoint so the first request triggers the prune */
await writeFile(
  path.join(tmp, 'meta.json'),
  JSON.stringify({ 'priority-daily': JSON.stringify({ day: '2000-01-01', at: 1 }) }),
  'utf8'
);

process.env.PORT = String(PORT);
process.env.TORRENTS_PATH = path.join(tmp, 'torrents.json');
process.env.TRACKERS_PATH = path.join(tmp, 'trackers.json');
process.env.ALERTS_PATH = path.join(tmp, 'alerts.json');
process.env.DASHBOARD_PATH = path.resolve('public', 'dashboard.html');
process.env.TRACKER_ANNOUNCE_BUDGET_MS = '1000';

await import('../src/server.js');

async function waitReady(url) {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* wait */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server not ready');
}

const TOTAL = 100;         // ceil(100 * 5%) = 5 -> threshold = 5th largest value
const TOP = 6;             // six trackers share the maximum; the small tie group is fully included

try {
  /* Use an admin endpoint for readiness: /stats goes through handleRequest and
     would consume the "first request of the day" before the fixture is ready. */
  await waitReady(`${BASE}/admin/upstreams/health`);

  const urls = [];
  for (let i = 0; i < TOTAL; i++) urls.push(`http://tracker${String(i).padStart(2, '0')}.example/announce`);

  for (const url of urls) {
    const r = await fetch(`${BASE}/admin/trackers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, enabled: true })
    });
    assert.equal(r.status, 200);
  }

  /* set "yesterday" scores: 10 for the worst five, 2 for the rest */
  for (let i = 0; i < TOTAL; i++) {
    const r = await fetch(`${BASE}/admin/trackers/${encodeURIComponent(urls[i])}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ priority: i < TOP ? 10 : 2 })
    });
    assert.equal(r.status, 200);
  }

  let health = await (await fetch(`${BASE}/admin/upstreams/health`)).json();
  console.log('[1] before: priorities =', JSON.stringify(health.trackers.map((t) => t.priority).slice(0, 8)), '...');
  assert.equal(health.trackers.filter((t) => t.priority === 10).length, TOP);

  /* first request of the new day: /stats goes through handleRequest */
  const statsRes = await fetch(`${BASE}/stats`);
  assert.equal(statsRes.status, 200);

  health = await (await fetch(`${BASE}/admin/upstreams/health`)).json();
  console.log('[2] daily prune:', JSON.stringify(health.dailyPrune && {
    day: health.dailyPrune.day,
    poolSize: health.dailyPrune.poolSize,
    k: health.dailyPrune.k,
    threshold: health.dailyPrune.threshold,
    pruned: health.dailyPrune.pruned
  }));

  assert.ok(health.dailyPrune, 'daily checkpoint written');
  assert.notEqual(health.dailyPrune.day, '2000-01-01', 'checkpoint advanced to today');
  assert.equal(health.dailyPrune.poolSize, TOTAL, `all ${TOTAL} evaluated trackers are in the pool`);
  assert.equal(health.dailyPrune.k, 5, 'ceil(100 * 5%) = 5');
  assert.equal(health.dailyPrune.threshold, 10, 'threshold is the 5th largest value');
  assert.equal(health.dailyPrune.pruned, TOP, 'every tracker tied at the boundary is pruned');

  const byUrl = Object.fromEntries(health.trackers.map((t) => [t.url, t]));
  for (let i = 0; i < TOTAL; i++) {
    assert.equal(byUrl[urls[i]].priority, 1, `${urls[i]} priority reset to 1`);
  }
  for (let i = 0; i < TOP; i++) {
    assert.equal(byUrl[urls[i]].state, 'longterm_unavailable', `${urls[i]} -> long-term unavailable`);
  }
  for (let i = TOP; i < TOTAL; i++) {
    assert.equal(byUrl[urls[i]].state, 'ok', `${urls[i]} stays healthy`);
  }

  /* second request on the same day must not prune again */
  const before = health.dailyPrune.at;
  await new Promise((r) => setTimeout(r, 50));
  await fetch(`${BASE}/stats`);
  const health2 = await (await fetch(`${BASE}/admin/upstreams/health`)).json();
  console.log('[3] same-day second request keeps checkpoint at', new Date(health2.dailyPrune.at).toISOString());
  assert.equal(health2.dailyPrune.at, before, 'no second prune on the same day');

  /* persisted state survives a re-read from disk */
  const metaRaw = JSON.parse(await readFile(path.join(tmp, 'meta.json'), 'utf8'));
  assert.ok(metaRaw['priority-daily'], 'daily checkpoint persisted to disk');

  console.log('\n[verify] OK: daily 5% prune marks the worst trackers and resets all priorities to 1');
  process.exit(0);
} catch (e) {
  console.error('\n[verify] FAILED:', e.message);
  process.exit(1);
}