import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NON_TRACKER_PRIORITY,
  INITIAL_PRIORITY,
  MIN_PRIORITY,
  MAX_PRIORITY,
  DISABLE_PRIORITY,
  PEER_RETURN_DELTA,
  VALID_NO_PEER_DELTA,
  INVALID_DELTA,
  PRIORITY_OUTCOME,
  clampPriority,
  classifyPriorityOutcome,
  priorityDelta,
  applyPriority,
  orderByPriority,
  priorityBand
} from '../src/tracker-priority.js';

test('priority constants match the requested rules', () => {
  assert.equal(NON_TRACKER_PRIORITY, 0, 'non-tracker connections are fixed at 0');
  assert.equal(INITIAL_PRIORITY, 50);
  assert.equal(MIN_PRIORITY, 1);
  assert.equal(MAX_PRIORITY, 100);
  assert.equal(DISABLE_PRIORITY, 100);
  assert.equal(PEER_RETURN_DELTA, -3);
  assert.equal(VALID_NO_PEER_DELTA, -1);
  assert.equal(INVALID_DELTA, 2);
});

test('clampPriority keeps values inside 1..100 and defaults missing values to 50', () => {
  assert.equal(clampPriority(undefined), INITIAL_PRIORITY);
  assert.equal(clampPriority(null), INITIAL_PRIORITY);
  assert.equal(clampPriority(NaN), INITIAL_PRIORITY);
  assert.equal(clampPriority(0), MIN_PRIORITY);
  assert.equal(clampPriority(-10), MIN_PRIORITY);
  assert.equal(clampPriority(1), 1);
  assert.equal(clampPriority(50), 50);
  assert.equal(clampPriority(100), 100);
  assert.equal(clampPriority(250), MAX_PRIORITY);
  assert.equal(clampPriority(49.6), 50);
});

test('classifyPriorityOutcome separates peers / valid / invalid / neutral', () => {
  assert.equal(classifyPriorityOutcome({ ok: true, peers: [{ ip: '1.2.3.4', port: 1 }] }), PRIORITY_OUTCOME.PEERS);
  assert.equal(classifyPriorityOutcome({ ok: true, peers: [] }), PRIORITY_OUTCOME.VALID);
  // protocol-level refusal ("retry later") is a conforming answer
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

test('priorityDelta maps outcomes to the requested deltas', () => {
  assert.equal(priorityDelta(PRIORITY_OUTCOME.PEERS), -3);
  assert.equal(priorityDelta(PRIORITY_OUTCOME.VALID), -1);
  assert.equal(priorityDelta(PRIORITY_OUTCOME.INVALID), 2);
  assert.equal(priorityDelta(PRIORITY_OUTCOME.NEUTRAL), 0);
});

test('applyPriority: peers improve priority by 3, clamped at 1', () => {
  assert.equal(applyPriority(50, PRIORITY_OUTCOME.PEERS).priority, 47);
  assert.equal(applyPriority(10, PRIORITY_OUTCOME.PEERS).priority, 7);
  assert.equal(applyPriority(3, PRIORITY_OUTCOME.PEERS).priority, MIN_PRIORITY, 'clamped at 1');
  assert.equal(applyPriority(1, PRIORITY_OUTCOME.PEERS).priority, MIN_PRIORITY);
  assert.equal(applyPriority(undefined, PRIORITY_OUTCOME.PEERS).priority, 47, 'missing priority starts at 50');
});

test('applyPriority: valid answer without peers improves by 1', () => {
  assert.equal(applyPriority(50, PRIORITY_OUTCOME.VALID).priority, 49);
  assert.equal(applyPriority(1, PRIORITY_OUTCOME.VALID).priority, MIN_PRIORITY);
});

test('applyPriority: no conforming result worsens by 2', () => {
  const r = applyPriority(50, PRIORITY_OUTCOME.INVALID);
  assert.equal(r.priority, 52);
  assert.equal(r.disabled, false);
  assert.equal(applyPriority(96, PRIORITY_OUTCOME.INVALID).priority, 98);
});

test('applyPriority: reaching 100 disables the tracker', () => {
  const r = applyPriority(98, PRIORITY_OUTCOME.INVALID);
  assert.equal(r.priority, DISABLE_PRIORITY);
  assert.equal(r.disabled, true, 'priority 100 is the kill switch');

  // 99 + 2 would overflow; the ceiling is authoritative, not clamped back down
  const overflow = applyPriority(99, PRIORITY_OUTCOME.INVALID);
  assert.equal(overflow.priority, DISABLE_PRIORITY);
  assert.equal(overflow.disabled, true);

  const already = applyPriority(100, PRIORITY_OUTCOME.INVALID);
  assert.equal(already.disabled, true);

  // a good result at 98 does NOT disable
  assert.equal(applyPriority(98, PRIORITY_OUTCOME.PEERS).disabled, false);
});

test('applyPriority: neutral outcome changes nothing', () => {
  const r = applyPriority(50, PRIORITY_OUTCOME.NEUTRAL);
  assert.equal(r.priority, 50);
  assert.equal(r.changed, false);
  assert.equal(r.disabled, false);
});

test('orderByPriority sorts ascending (low number = contacted first)', () => {
  const cfgs = new Map([
    ['http://a/announce', { priority: 80 }],
    ['http://b/announce', { priority: 20 }],
    ['http://c/announce', { priority: 50 }],
    ['http://d/announce', { priority: 1 }],
    ['http://e/announce', { priority: 100 }]
  ]);
  const ordered = orderByPriority([...cfgs.keys()], (url) => cfgs.get(url));
  assert.deepEqual(ordered, [
    'http://d/announce', // 1
    'http://b/announce', // 20
    'http://c/announce', // 50
    'http://a/announce', // 80
    'http://e/announce'  // 100
  ]);
});

test('orderByPriority is stable for equal priorities and defaults to 50', () => {
  const cfgs = new Map([
    ['http://1/announce', { priority: 50 }],
    ['http://2/announce', {}],              // missing -> 50
    ['http://3/announce', { priority: 50 }]
  ]);
  const ordered = orderByPriority(['http://1/announce', 'http://2/announce', 'http://3/announce'], (url) => cfgs.get(url));
  assert.deepEqual(ordered, ['http://1/announce', 'http://2/announce', 'http://3/announce']);
});

test('priorityBand buckets for the dashboard', () => {
  assert.equal(priorityBand(1), 'high');
  assert.equal(priorityBand(20), 'high');
  assert.equal(priorityBand(21), 'normal');
  assert.equal(priorityBand(50), 'normal');
  assert.equal(priorityBand(60), 'normal');
  assert.equal(priorityBand(61), 'low');
  assert.equal(priorityBand(99), 'low');
  assert.equal(priorityBand(100), 'disabled');
});