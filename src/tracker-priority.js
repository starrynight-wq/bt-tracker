/*
 * Upstream tracker fan-out priority.
 *
 * Product rules:
 *   - every tracker starts at priority 50; valid range 1..100
 *   - every OTHER connection type has a fixed priority of 0 and is not managed
 *     here (they are not part of the tracker fan-out order)
 *   - on any incoming client connection we fan out to trackers ordered by
 *     priority from LOW to HIGH (lower number = contacted earlier)
 *   - tracker returned peers on the previous attempt:   priority -3
 *   - tracker returned a conforming answer without peers: priority -1
 *   - tracker produced no conforming result (the health-failure set):
 *     priority +2, and when priority reaches 100 the tracker is disabled
 *
 * Priority is deliberately separate from the health state machine in
 * tracker-health.js: health decides *whether* a tracker may be contacted at all
 * (cooldowns / stop / delete), priority decides *in which order* the surviving
 * trackers are tried when a single announce cannot cover the whole list.
 */

/** Priority given to every non-tracker connection (fixed, not managed here). */
export const NON_TRACKER_PRIORITY = 0;
/** Initial priority for a newly added tracker. */
export const INITIAL_PRIORITY = 50;
export const MIN_PRIORITY = 1;
export const MAX_PRIORITY = 100;

/** Deltas applied after one attempt. */
export const PEER_RETURN_DELTA = -3;
export const VALID_NO_PEER_DELTA = -1;
export const INVALID_DELTA = 2;
export const NEUTRAL_DELTA = 0;

/** Priority at which a tracker is disabled automatically. */
export const DISABLE_PRIORITY = MAX_PRIORITY;

export const PRIORITY_OUTCOME = {
  PEERS: 'peers',       // conforming answer that carried peers
  VALID: 'valid',       // conforming answer, zero peers (or protocol "retry later")
  INVALID: 'invalid',   // no conforming result
  NEUTRAL: 'neutral'    // request never ran / no verdict
};

export function clampPriority(value) {
  // null/undefined/'' mean "not set yet" -> start at the default, not at 0.
  if (value === null || value === undefined || value === '') return INITIAL_PRIORITY;
  const n = Number(value);
  if (!Number.isFinite(n)) return INITIAL_PRIORITY;
  return Math.min(MAX_PRIORITY, Math.max(MIN_PRIORITY, Math.round(n)));
}

/**
 * Classify one upstream batch result for the priority rules.
 *
 * Note the distinction the product owner explicitly asked for:
 *   "returned a valid response without peers" -> -1 (not a failure)
 *   "returned a protocol-level retry/later answer" -> also valid (-1)
 *   only real transport/format failures get +2.
 */
export function classifyPriorityOutcome(result) {
  if (!result || typeof result !== 'object') return PRIORITY_OUTCOME.NEUTRAL;
  if (result.kind === 'skipped' || result.kind === 'pending') return PRIORITY_OUTCOME.NEUTRAL;

  if (result.ok === true) {
    const peers = Array.isArray(result.peers) ? result.peers.length : 0;
    return peers > 0 ? PRIORITY_OUTCOME.PEERS : PRIORITY_OUTCOME.VALID;
  }

  // A bencode `failure reason` response proves the tracker is alive.
  if (result.failureReason || result.kind === 'protocol') return PRIORITY_OUTCOME.VALID;

  if (result.kind === 'http' || result.kind === 'network' || result.kind === 'invalid') {
    return PRIORITY_OUTCOME.INVALID;
  }

  return result.ok === false ? PRIORITY_OUTCOME.INVALID : PRIORITY_OUTCOME.NEUTRAL;
}

export function priorityDelta(outcome) {
  switch (outcome) {
    case PRIORITY_OUTCOME.PEERS: return PEER_RETURN_DELTA;
    case PRIORITY_OUTCOME.VALID: return VALID_NO_PEER_DELTA;
    case PRIORITY_OUTCOME.INVALID: return INVALID_DELTA;
    default: return NEUTRAL_DELTA;
  }
}

/**
 * Apply one attempt to a tracker's priority.
 *
 * Returns { priority, changed, disabled } where `disabled` is true when the
 * tracker just reached DISABLE_PRIORITY and must be switched off.
 */
export function applyPriority(prevPriority, outcome) {
  const current = clampPriority(prevPriority === undefined || prevPriority === null ? INITIAL_PRIORITY : prevPriority);
  const delta = priorityDelta(outcome);
  if (delta === 0) return { priority: current, changed: false, disabled: false };

  // The ceiling is a kill switch, so do not clamp a would-be-overflow back down.
  const nextRaw = current + delta;
  if (nextRaw >= DISABLE_PRIORITY) {
    return { priority: DISABLE_PRIORITY, changed: nextRaw !== current, disabled: true };
  }
  const next = clampPriority(nextRaw);
  return { priority: next, changed: next !== current, disabled: false };
}

/** Lower number = earlier in the fan-out order. */
export function comparePriority(a, b) {
  return clampPriority(a) - clampPriority(b);
}

/** Sort URLs by priority (ascending), stable for equal priorities. */
export function orderByPriority(urls, getCfg) {
  return urls
    .map((url, index) => ({ url, index }))
    .sort((a, b) => {
      const pa = clampPriority(getCfg(a.url) && getCfg(a.url).priority);
      const pb = clampPriority(getCfg(b.url) && getCfg(b.url).priority);
      return pa === pb ? a.index - b.index : pa - pb;
    })
    .map((entry) => entry.url);
}

/** Bucket helper for the dashboard. */
export function priorityBand(priority) {
  const p = clampPriority(priority);
  if (p <= 20) return 'high';
  if (p <= 60) return 'normal';
  if (p < MAX_PRIORITY) return 'low';
  return 'disabled';
}