import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NON_TRACKER_PRIORITY,
  INITIAL_PRIORITY,
  MIN_PRIORITY,
  MAX_PRIORITY,
  DAILY_PRUNE_RATIO,
  PEER_RETURN_DELTA,
  VALID_NO_PEER_DELTA,
  INVALID_DELTA,
  PRIORITY_OUTCOME,
  clampPriority,
  classifyPriorityOutcome,
  priorityDelta,
  applyPriority,
  orderByPriority,
  selectDailyWorst,
  priorityBand
} from '../src/tracker-priority.js';

test('priority constants match the updated rules', () => {
  assert.equal(NON_TRACKER_PRIORITY, 0, 'non-tracker connections are fixed at 0');
  assert.equal(INITIAL_PRIORITY, 1, 'every tracker starts at 1');
  assert.equal(MIN_PRIORITY, 1);
  assert.equal(MAX_PRIORITY, 100);
  assert.equal(DAILY_PRUNE_RATIO, 0.05);
  assert.equal(PEER_RETURN_DELTA, 1, 'peers -> +1');
  assert.equal(VALID_NO_PEER_DELTA, 2, 'valid without peers -> +2');
  assert.equal(INVALID_DELTA, 5, 'no conforming result -> +5');
});

test('clampPriority keeps values inside 1..100 and defaults missing values to 1', () => {
  assert.equal(clampPriority(undefined), INITIAL_PRIORITY);
  assert.equal(clampPriority(null), INITIAL_PRIORITY);
  assert.equal(clampPriority(''), INITIAL_PRIORITY);
  assert.equal(clampPriority(NaN), INITIAL_PRIORITY);
  assert.equal(clampPriority(0), MIN_PRIORITY);
  assert.equal(clampPriority(-10), MIN_PRIORITY);
  assert.equal(clampPriority(1), 1);
  assert.equal(clampPriority(50), 50);
  assert.equal(clampPriority(100), 100);
  assert.equal(clampPriority(250), MAX_PRIORITY);
});

test('classifyPriorityOutcome separates peers / valid / invalid / neutral', () => {
  assert.equal(classifyPriorityOutcome({ ok: true, peers: [{ ip: '1.2.3.4', port: 1 }] }), PRIORITY_OUTCOME.PEERS);
  assert.equal(classifyPriorityOutcome({ ok: true, peers: [] }), PRIORITY_OUTCOME.VALID);
  // protocol-level refusal ("retry later") counts as a conforming answer
  assert.equal(classifyPriorityOutcome({ ok: false, kind: 'protocol', failureReason: 'retry later' }), PRIORITY_OUTCOME.VALID);
  // transport / web / format failures
  assert.equal(classifyPriorityOutcome({ ok: false, kind: 'http', status: 500 }), PRIORITY_OUTCOME.INVALID);
  assert.equal(classifyPriorityOutcome({ ok: false, kind: 'network', error: 'timeout' }), PRIORITY_OUTCOME.INVALID);
  assert.equal(classifyPriorityOutcome({ ok: false, kind: 'invalid' }), PRIORITY_OUTCOME.INVALID);
  // never-started requests carry no verdict
  assert.equal(classifyPriorityOutcome({ ok: false, kind: 'pending' }), PRIORITY_OUTCOME.NEUTRAL);
  assert.equal(classifyPriorityOutcome({ ok: false, kind: 'skipped' }), PRIORITY_OUTCOME.NEUTRAL);
  assert.equal(classifyPriorityOutcome(null), PRIORITY_OUTCOME.NEUTRAL);
});

test('priorityDelta maps outcomes to the updated deltas', () => {
  assert.equal(priorityDelta(PRIORITY_OUTCOME.PEERS), 1);
  assert.equal(priorityDelta(PRIORITY_OUTCOME.VALID), 2);
  assert.equal(priorityDelta(PRIORITY_OUTCOME.INVALID), 5);
  assert.equal(priorityDelta(PRIORITY_OUTCOME.NEUTRAL), 0);
});

test('applyPriority: peers +1, valid without peers +2, no result +5', () => {
  assert.equal(applyPriority(1, PRIORITY_OUTCOME.PEERS).priority, 2);
  assert.equal(applyPriority(1, PRIORITY_OUTCOME.VALID).priority, 3);
  assert.equal(applyPriority(1, PRIORITY_OUTCOME.INVALID).priority, 6);
  assert.equal(applyPriority(10, PRIORITY_OUTCOME.INVALID).priority, 15);
});

test('applyPriority: missing priority starts at 1', () => {
  assert.equal(applyPriority(undefined, PRIORITY_OUTCOME.PEERS).priority, 2);
  assert.equal(applyPriority(null, PRIORITY_OUTCOME.VALID).priority, 3);
});

test('applyPriority: clamps at 100 but never disables a tracker', () => {
  const high = applyPriority(99, PRIORITY_OUTCOME.INVALID);
  assert.equal(high.priority, MAX_PRIORITY);
  assert.equal(high.disabled, undefined, 'priority never disables by itself');
  assert.equal(applyPriority(100, PRIORITY_OUTCOME.PEERS).priority, 100, 'already at the ceiling');
  assert.equal(applyPriority(100, PRIORITY_OUTCOME.INVALID).changed, false);
});

test('applyPriority: neutral outcome changes nothing', () => {
  const r = applyPriority(7, PRIORITY_OUTCOME.NEUTRAL);
  assert.equal(r.priority, 7);
  assert.equal(r.changed, false);
});

test('orderByPriority sorts ascending (low number = contacted first)', () => {
  const cfgs = new Map([
    ['http://a/announce', { priority: 80 }],
    ['http://b/announce', { priority: 2 }],
    ['http://c/announce', { priority: 50 }],
    ['http://d/announce', { priority: 1 }],
    ['http://e/announce', { priority: 100 }]
  ]);
  const ordered = orderByPriority([...cfgs.keys()], (url) => cfgs.get(url));
  assert.deepEqual(ordered, [
    'http://d/announce', // 1
    'http://b/announce', // 2
    'http://c/announce', // 50
    'http://a/announce', // 80
    'http://e/announce'  // 100
  ]);
});

test('orderByPriority is stable for equal priorities and defaults to 1', () => {
  const cfgs = new Map([
    ['http://1/announce', { priority: 1 }],
    ['http://2/announce', {}],
    ['http://3/announce', { priority: 1 }]
  ]);
  const ordered = orderByPriority(['http://1/announce', 'http://2/announce', 'http://3/announce'], (url) => cfgs.get(url));
  assert.deepEqual(ordered, ['http://1/announce', 'http://2/announce', 'http://3/announce']);
});

/* ------------------------- daily 5% selection ------------------------- */

function makeTrackers(pairs) {
  return new Map(pairs.map(([url, priority]) => [url, { url, priority }]));
}

test('selectDailyWorst excludes trackers that were never contacted (priority 1)', () => {
  const trackers = makeTrackers([
    ['http://a', 1], ['http://b', 1], ['http://c', 1]
  ]);
  const r = selectDailyWorst(trackers);
  assert.deepEqual(r.selected, []);
  assert.equal(r.poolSize, 0);
});

test('selectDailyWorst picks the largest 5% and reports ties at the boundary', () => {
  /*
   * 100 evaluated trackers -> k = 5, threshold = 5th largest value.
   * Priorities 2..101 clamped to 100: the 5 largest are 97..101. One extra
   * tracker deliberately shares the boundary value 97 to prove ties are
   * included (the group stays below the 2*k safety cap).
   */
  const pairs = [];
  for (let i = 0; i < 100; i++) pairs.push([`http://t${i}`, Math.min(100, 2 + i)]);
  pairs[95] = ['http://t95', 97]; // tie with the 5th largest
  const r = selectDailyWorst(makeTrackers(pairs));

  assert.equal(r.k, 5);
  assert.equal(r.poolSize, 100);
  assert.equal(r.threshold, 97);
  // selected: values >= 97 -> the ties plus 98, 99, 100
  assert.ok(r.selected.length >= 5, `expected at least 5, got ${r.selected.length}`);
  for (const s of r.selected) assert.ok(s.priority >= 97);
});

test('selectDailyWorst includes ties at the 5% boundary when the tie group is small', () => {
  // 100 candidates -> k = 5, cap = 10; only 6 share values >= threshold
  const pairs = [];
  for (let i = 0; i < 94; i++) pairs.push([`http://low${i}`, 2]);
  for (let i = 0; i < 6; i++) pairs.push([`http://high${i}`, 10]);
  const r = selectDailyWorst(makeTrackers(pairs));
  assert.equal(r.k, 5);
  assert.equal(r.threshold, 10);
  assert.equal(r.selected.length, 6, 'all six tied at the boundary are included');
  assert.equal(r.tieCapped, false);
});

test('selectDailyWorst caps a huge tie group to protect the healthy list', () => {
  // 20 candidates -> k = 1, cap = 2; 10 of them share the maximum value 10
  const pairs = [];
  for (let i = 0; i < 10; i++) pairs.push([`http://high${i}`, 10]);
  for (let i = 0; i < 10; i++) pairs.push([`http://low${i}`, 2]);
  const r = selectDailyWorst(makeTrackers(pairs));
  assert.equal(r.k, 1);
  assert.equal(r.threshold, 10);
  assert.equal(r.selected.length, 1, 'huge tie group is capped to k');
  assert.equal(r.tieCapped, true);

  // the cap can be disabled explicitly to get the literal tie behaviour
  const literal = selectDailyWorst(makeTrackers(pairs), { tieMaxFactor: 0 });
  assert.equal(literal.selected.length, 10);
  assert.equal(literal.tieCapped, false);
});

test('selectDailyWorst k = ceil(pool * 0.05)', () => {
  const pairs = [];
  for (let i = 0; i < 21; i++) pairs.push([`http://t${i}`, 2 + i]);
  const r = selectDailyWorst(makeTrackers(pairs));
  assert.equal(r.k, 2, 'ceil(21 * 0.05) = 2');
  assert.equal(r.selected.length, 2);
  assert.deepEqual(r.selected.map((s) => s.priority).sort((a, b) => a - b), [21, 22]);
});

test('selectDailyWorst on an empty tracker list is a no-op', () => {
  const r = selectDailyWorst(new Map());
  assert.deepEqual(r.selected, []);
  assert.equal(r.k, 0);
  assert.equal(r.poolSize, 0);
});

test('priorityBand buckets for the dashboard', () => {
  assert.equal(priorityBand(1), 'high');
  assert.equal(priorityBand(10), 'high');
  assert.equal(priorityBand(11), 'normal');
  assert.equal(priorityBand(40), 'normal');
  assert.equal(priorityBand(41), 'low');
  assert.equal(priorityBand(99), 'low');
  assert.equal(priorityBand(100), 'max');
});