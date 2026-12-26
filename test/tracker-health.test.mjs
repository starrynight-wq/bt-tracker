import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HEALTH_STATE,
  FAILURE_WINDOW_MS,
  FAILURE_THRESHOLD,
  TEMP_UNAVAILABLE_MS,
  TEMP_MARK_WINDOW_MS,
  TEMP_MARK_THRESHOLD,
  LONGTERM_UNAVAILABLE_MS,
  LONGTERM_MARK_WINDOW_MS,
  LONGTERM_MARK_THRESHOLD,
  DELETE_AFTER_MS,
  emptyHealth,
  classifyResult,
  isTrackerAvailable,
  recordOutcome,
  maintainHealth,
  describeHealth,
  markLongtermUnavailable
} from '../src/tracker-health.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = 1_700_000_000_000; // fixed clock

/* ---------------------------------------------------------------- */
/* Rule constants                                                    */
/* ---------------------------------------------------------------- */

test('rule constants match the requested specification', () => {
  assert.equal(FAILURE_WINDOW_MS, 1 * HOUR);
  assert.equal(FAILURE_THRESHOLD, 5);
  assert.equal(TEMP_UNAVAILABLE_MS, 12 * HOUR);
  assert.equal(TEMP_MARK_WINDOW_MS, 7 * DAY);
  assert.equal(TEMP_MARK_THRESHOLD, 3);
  assert.equal(LONGTERM_UNAVAILABLE_MS, 30 * DAY);
  assert.equal(LONGTERM_MARK_WINDOW_MS, 180 * DAY);
  assert.equal(LONGTERM_MARK_THRESHOLD, 3);
  assert.equal(DELETE_AFTER_MS, 180 * DAY);
});

/* ---------------------------------------------------------------- */
/* Classification: what counts as failure                            */
/* ---------------------------------------------------------------- */

test('classifyResult: web errors / timeouts / dns / bad bodies are failures', () => {
  assert.equal(classifyResult({ ok: false, kind: 'http', status: 404, error: 'http 404' }), 'failure');
  assert.equal(classifyResult({ ok: false, kind: 'http', status: 500, error: 'http 500' }), 'failure');
  assert.equal(classifyResult({ ok: false, kind: 'http', status: 403 }), 'failure');
  assert.equal(classifyResult({ ok: false, kind: 'network', error: 'timeout' }), 'failure');
  assert.equal(classifyResult({ ok: false, kind: 'network', error: 'fetch failed' }), 'failure');
  assert.equal(classifyResult({ ok: false, kind: 'invalid', error: 'invalid bencode' }), 'failure');
  assert.equal(classifyResult({ ok: false, kind: 'invalid', error: 'empty response body' }), 'failure');
});

test('classifyResult: valid zero-peer response is a SUCCESS, not a failure', () => {
  assert.equal(classifyResult({ ok: true, peers: [], complete: 0, incomplete: 0 }), 'success');
});

test('classifyResult: protocol-level "come back later" is NEUTRAL', () => {
  // A tracker that answers bencode with a failure reason is alive.
  assert.equal(classifyResult({ ok: false, kind: 'protocol', failureReason: 'retry after 1800 seconds' }), 'neutral');
  assert.equal(classifyResult({ ok: false, kind: 'protocol', failureReason: '请稍后再试' }), 'neutral');
  assert.equal(classifyResult({ ok: false, failureReason: 'torrent not authorized' }), 'neutral');
});

test('classifyResult: skipped/pending requests are NEUTRAL (not the tracker\'s fault)', () => {
  assert.equal(classifyResult({ ok: false, kind: 'skipped' }), 'neutral');
  assert.equal(classifyResult({ ok: false, kind: 'pending' }), 'neutral');
  assert.equal(classifyResult(null), 'neutral');
});

/* ---------------------------------------------------------------- */
/* Rule 1: 5 failures within 1 hour -> temporarily unavailable (12h) */
/* ---------------------------------------------------------------- */

test('rule 1: 5 failures within 1h mark the tracker temporarily unavailable for 12h', () => {
  let health = emptyHealth();
  for (let i = 0; i < 4; i++) {
    const r = recordOutcome(health, 'failure', T0 + i * 1000, { kind: 'network', error: 'timeout' });
    health = r.health;
    assert.equal(health.state, HEALTH_STATE.OK, `still OK after ${i + 1} failures`);
    assert.equal(r.transition, null);
  }

  const fifth = recordOutcome(health, 'failure', T0 + 5000, { kind: 'http', error: 'http 500' });
  health = fifth.health;

  assert.equal(health.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE);
  assert.equal(fifth.transition, 'temp_unavailable');
  assert.equal(health.unavailableUntil, T0 + 5000 + 12 * HOUR);
  assert.equal(health.tempMarks.length, 1);
  assert.equal(health.failureTimes.length, 0, 'failure window resets after a mark');
  assert.equal(health.lastErrorKind, 'http');
});

test('rule 1: failures older than 1 hour do not accumulate', () => {
  let health = emptyHealth();
  // 4 failures 2 hours ago, then 1 failure now -> only 1 counts
  for (let i = 0; i < 4; i++) {
    health = recordOutcome(health, 'failure', T0 - 2 * HOUR + i * 1000, { kind: 'network' }).health;
  }
  assert.equal(health.state, HEALTH_STATE.OK);
  health = recordOutcome(health, 'failure', T0, { kind: 'network' }).health;
  assert.equal(health.state, HEALTH_STATE.OK, 'stale failures must be pruned');
  assert.equal(health.failureTimes.length, 1);
});

test('rule 1: a tracker is not contacted while under the 12h penalty', () => {
  let health = emptyHealth();
  for (let i = 0; i < 5; i++) health = recordOutcome(health, 'failure', T0 + i, { kind: 'network' }).health;

  const cfg = { url: 'http://x/announce', enabled: true, health };
  assert.equal(isTrackerAvailable(cfg, T0 + 6), false, 'blocked right after the mark');
  assert.equal(isTrackerAvailable(cfg, T0 + 11 * HOUR), false, 'still blocked at 11h');
  assert.equal(isTrackerAvailable(cfg, T0 + 12 * HOUR + 10), true, 'available again after 12h');
});

/* ---------------------------------------------------------------- */
/* Rule 2: 3 temporary marks within 7 days -> long-term (30 days)    */
/* ---------------------------------------------------------------- */

function markTemporarilyUnavailable(health, at) {
  let h = health;
  for (let i = 0; i < 5; i++) h = recordOutcome(h, 'failure', at + i, { kind: 'network' }).health;
  return h;
}

test('rule 2: 3 temporary marks within 7 days escalate to long-term unavailable (30d)', () => {
  let health = emptyHealth();

  // marks at day 0, day 2, day 4 (all within 7 days of each other)
  let r1 = markTemporarilyUnavailable(health, T0);
  health = r1;
  assert.equal(health.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE);
  assert.equal(health.tempMarks.length, 1);

  let r2 = markTemporarilyUnavailable(health, T0 + 2 * DAY);
  health = r2;
  assert.equal(health.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE);
  assert.equal(health.tempMarks.length, 2);

  const third = recordOutcome(health, 'failure', T0 + 4 * DAY + 10, { kind: 'network' });
  // need 5 failures inside the hour for the third mark
  let h3 = health;
  for (let i = 0; i < 5; i++) h3 = recordOutcome(h3, 'failure', T0 + 4 * DAY + i, { kind: 'network' }).health;

  assert.equal(h3.state, HEALTH_STATE.LONGTERM_UNAVAILABLE);
  assert.equal(h3.unavailableUntil, T0 + 4 * DAY + 4 + 30 * DAY);
  assert.equal(h3.longtermMarks.length, 1);
});

test('rule 2: temporary marks older than 7 days do not escalate', () => {
  let health = emptyHealth();
  health = markTemporarilyUnavailable(health, T0);
  health = markTemporarilyUnavailable(health, T0 + 1 * DAY);
  assert.equal(health.tempMarks.length, 2);

  // third event happens 9 days later: the first two marks are outside the window
  health = markTemporarilyUnavailable(health, T0 + 10 * DAY);
  assert.equal(health.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE, 'must not escalate');
  assert.ok(health.tempMarks.length <= 2);
});

/* ---------------------------------------------------------------- */
/* Rule 3: 3 long-term marks within 180 days -> stopped service      */
/* ---------------------------------------------------------------- */

function forceLongterm(health, at) {
  let h = health;
  for (let m = 0; m < 3; m++) {
    h = markTemporarilyUnavailable(h, at + m * 10 * 1000);
  }
  return h;
}

test('rule 3: 3 long-term marks within 180 days mark the tracker as stopped', () => {
  let health = emptyHealth();

  // obtain long-term mark #1
  health = forceLongterm(health, T0);
  assert.equal(health.state, HEALTH_STATE.LONGTERM_UNAVAILABLE);
  assert.equal(health.longtermMarks.length, 1);

  // #2 after a long cooldown
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 40 * DAY);
  assert.equal(health.state, HEALTH_STATE.LONGTERM_UNAVAILABLE);
  assert.equal(health.longtermMarks.length, 2);

  // #3
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 80 * DAY);

  assert.equal(health.state, HEALTH_STATE.STOPPED);
  assert.equal(health.longtermMarks.length, 3);
  /*
   * deleteAfter is measured from the failure that triggered the stop, which is
   * within the batched failure window of the last forceLongterm() call.
   */
  assert.ok(health.deleteAfter >= T0 + 80 * DAY + DELETE_AFTER_MS, 'must schedule deletion 180d ahead');
  assert.ok(health.deleteAfter <= T0 + 80 * DAY + 30 * 1000 + DELETE_AFTER_MS, 'must not overshoot the batch window');
});

test('stopped trackers are never contacted, even after their cooldown', () => {
  let health = emptyHealth();
  health = forceLongterm(health, T0);
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 40 * DAY);
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 80 * DAY);
  assert.equal(health.state, HEALTH_STATE.STOPPED);

  const cfg = { url: 'http://x/announce', enabled: true, health };
  assert.equal(isTrackerAvailable(cfg, T0 + 80 * DAY + HOUR), false);
  assert.equal(isTrackerAvailable(cfg, T0 + 400 * DAY), false, 'stopped is permanent until deleted');
});

test('rule 3: long-term marks older than 180 days do not escalate', () => {
  let health = emptyHealth();
  health = forceLongterm(health, T0);
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 100 * DAY);
  assert.equal(health.longtermMarks.length, 2);

  // third long-term mark 200 days later: the first one is outside the 180d window
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 300 * DAY);
  assert.notEqual(health.state, HEALTH_STATE.STOPPED, 'must not stop on stale marks');
});

/* ---------------------------------------------------------------- */
/* Success handling                                                  */
/* ---------------------------------------------------------------- */

test('success resets the failure counter and clears an expired temporary penalty', () => {
  let health = emptyHealth();
  health = recordOutcome(health, 'failure', T0, { kind: 'network' }).health;
  health = recordOutcome(health, 'failure', T0 + 1000, { kind: 'network' }).health;
  assert.equal(health.failureTimes.length, 2);

  health = recordOutcome(health, 'success', T0 + 2000).health;
  assert.equal(health.failureTimes.length, 0);
  assert.equal(health.totalSuccesses, 1);
  assert.equal(health.state, HEALTH_STATE.OK);
});

test('success does NOT erase a long-term penalty', () => {
  let health = emptyHealth();
  health = forceLongterm(health, T0);
  assert.equal(health.state, HEALTH_STATE.LONGTERM_UNAVAILABLE);

  const after = recordOutcome(health, 'success', T0 + HOUR).health;
  assert.equal(after.state, HEALTH_STATE.LONGTERM_UNAVAILABLE, '30-day penalty must survive a lucky success');
  assert.ok(after.totalSuccesses >= 1);
});

/* ---------------------------------------------------------------- */
/* Maintenance: cooldown expiry + deletion                           */
/* ---------------------------------------------------------------- */

test('maintainHealth expires cooldowns and deletes stopped trackers after 180 days', () => {
  const trackers = new Map();

  // temporarily unavailable, cooldown already elapsed
  let tempHealth = emptyHealth();
  for (let i = 0; i < 5; i++) tempHealth = recordOutcome(tempHealth, 'failure', T0 + i, { kind: 'network' }).health;
  trackers.set('http://temp/announce', { url: 'http://temp/announce', enabled: true, health: tempHealth });

  // stopped, grace period over
  let stoppedHealth = emptyHealth();
  stoppedHealth = forceLongterm(stoppedHealth, T0);
  stoppedHealth = { ...stoppedHealth, unavailableUntil: 0, state: HEALTH_STATE.OK };
  stoppedHealth = forceLongterm(stoppedHealth, T0 + 40 * DAY);
  stoppedHealth = { ...stoppedHealth, unavailableUntil: 0, state: HEALTH_STATE.OK };
  stoppedHealth = forceLongterm(stoppedHealth, T0 + 80 * DAY);
  trackers.set('http://dead/announce', { url: 'http://dead/announce', enabled: false, health: stoppedHealth });

  // healthy tracker must be untouched
  trackers.set('http://ok/announce', { url: 'http://ok/announce', enabled: true, health: emptyHealth() });

  /*
   * forceLongterm() spreads its three temporary marks 10s apart, so the stop is
   * recorded around +20s into the third batch. Move past that plus the full
   * 180-day grace period.
   */
  const now = T0 + 80 * DAY + 60 * 1000 + DELETE_AFTER_MS + 10;
  const result = maintainHealth(trackers, now);

  assert.ok(result.expired.includes('http://temp/announce'), 'elapsed temporary penalty must be cleared');
  const tempCfg = result.updates.get('http://temp/announce');
  assert.equal(tempCfg.health.state, HEALTH_STATE.OK);
  assert.equal(tempCfg.health.unavailableUntil, 0);
  assert.deepEqual(tempCfg.health.failureTimes, []);
  assert.equal(tempCfg.enabled, true, 'expired penalty re-enables contact but does not touch enabled flag');

  assert.deepEqual(result.deleted, ['http://dead/announce'], 'stopped tracker deleted after 180 days');
  assert.equal(result.updates.has('http://ok/announce'), false);
});

test('maintainHealth keeps a stopped tracker during its 180-day grace period', () => {
  let health = emptyHealth();
  health = forceLongterm(health, T0);
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 40 * DAY);
  health = { ...health, unavailableUntil: 0, state: HEALTH_STATE.OK };
  health = forceLongterm(health, T0 + 80 * DAY);

  const trackers = new Map([['http://dead/announce', { url: 'http://dead/announce', enabled: false, health }]]);
  const early = maintainHealth(trackers, T0 + 81 * DAY);
  assert.deepEqual(early.deleted, [], 'must not delete before the grace period ends');
});

/* ---------------------------------------------------------------- */
/* describeHealth (dashboard labels)                                 */
/* ---------------------------------------------------------------- */

/* ---------------------------------------------------------------- */
/* markLongtermUnavailable (daily 5% prune)                          */
/* ---------------------------------------------------------------- */

test('markLongtermUnavailable sets a 30-day long-term penalty and records a mark', () => {
  const { health, transition } = markLongtermUnavailable(emptyHealth(), T0, { reason: 'daily prune' });
  assert.equal(health.state, HEALTH_STATE.LONGTERM_UNAVAILABLE);
  assert.equal(transition, 'longterm_unavailable');
  assert.equal(health.unavailableUntil, T0 + 30 * DAY);
  assert.equal(health.longtermMarks.length, 1);
  assert.equal(health.lastErrorKind, 'daily_prune');

  assert.equal(isTrackerAvailable({ url: 'u', enabled: true, health }, T0 + 29 * DAY), false);
  assert.equal(isTrackerAvailable({ url: 'u', enabled: true, health }, T0 + 31 * DAY), true);
});

test('markLongtermUnavailable escalates to stopped service after 3 marks in 180 days', () => {
  let health = markLongtermUnavailable(emptyHealth(), T0).health;
  health = markLongtermUnavailable(health, T0 + 10 * DAY).health;
  assert.equal(health.state, HEALTH_STATE.LONGTERM_UNAVAILABLE);
  const third = markLongtermUnavailable(health, T0 + 20 * DAY);
  assert.equal(third.health.state, HEALTH_STATE.STOPPED);
  assert.equal(third.health.longtermMarks.length, 3);
  assert.equal(third.health.deleteAfter, T0 + 20 * DAY + 180 * DAY);
});

test('markLongtermUnavailable deduplicates marks within one hour', () => {
  const first = markLongtermUnavailable(emptyHealth(), T0).health;
  assert.equal(first.longtermMarks.length, 1);
  // concurrent "first request of the day" in another isolate
  const second = markLongtermUnavailable(first, T0 + 5 * 60 * 1000).health;
  assert.equal(second.longtermMarks.length, 1, 'same-day duplicates must not count twice');
  assert.equal(second.unavailableUntil, T0 + 5 * 60 * 1000 + 30 * DAY, 'cooldown is refreshed');

  // a genuinely new mark a day later counts
  const third = markLongtermUnavailable({ ...second, state: HEALTH_STATE.OK }, T0 + 2 * DAY).health;
  assert.equal(third.longtermMarks.length, 2);
});

test('markLongtermUnavailable deduplicates by explicit day label across midnight', () => {
  const first = markLongtermUnavailable(emptyHealth(), T0, { day: '2026-12-25' }).health;
  assert.equal(first.longtermMarks.length, 1);
  // same calendar day (even ~10 minutes later, crossing no midnight here)
  const dup = markLongtermUnavailable(first, T0 + 10 * 60 * 1000, { day: '2026-12-25' }).health;
  assert.equal(dup.longtermMarks.length, 1);
  // next day, only 15 minutes later in wall-clock terms -> a new mark
  const nextDay = markLongtermUnavailable({ ...dup, state: HEALTH_STATE.OK }, T0 + 15 * 60 * 1000, { day: '2026-12-26' }).health;
  assert.equal(nextDay.longtermMarks.length, 2);
});

test('describeHealth reports state, label and availability', () => {
  const ok = describeHealth({ url: 'u', enabled: true, health: emptyHealth() }, T0);
  assert.equal(ok.state, HEALTH_STATE.OK);
  assert.equal(ok.available, true);
  assert.equal(ok.label, '正常');

  let health = emptyHealth();
  for (let i = 0; i < 5; i++) health = recordOutcome(health, 'failure', T0 + i, { kind: 'network' }).health;
  const temp = describeHealth({ url: 'u', enabled: true, health }, T0 + 100);
  assert.equal(temp.state, HEALTH_STATE.TEMPORARILY_UNAVAILABLE);
  assert.equal(temp.available, false);
  assert.equal(temp.label, '暂时不可用');

  const tempExpired = describeHealth({ url: 'u', enabled: true, health }, T0 + 13 * HOUR);
  assert.equal(tempExpired.available, true, 'available again after the cooldown');
});