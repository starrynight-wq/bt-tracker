/*
 * Upstream tracker fan-out priority.
 *
 * Product rules (updated):
 *   - every tracker starts at priority 1; valid range 1..100
 *   - every OTHER connection type has a fixed priority of 0 and is not managed
 *     here (they are not part of the tracker fan-out order)
 *   - on any incoming client connection we fan out to trackers ordered by
 *     priority from LOW to HIGH (lower number = contacted earlier)
 *   - tracker returned peers on the previous attempt:        priority +1
 *   - tracker returned a conforming answer without peers:    priority +2
 *   - tracker produced no conforming result:                 priority +5
 *   - there is NO automatic disable at 100 any more.
 *
 * Daily pruning (replaces the old "disable at 100"):
 *   On the FIRST request of each day, the trackers whose priority is in the
 *   largest 5% of yesterday's values are marked LONG-TERM UNAVAILABLE (ties at
 *   the 5% boundary are included too). Afterwards EVERY tracker's priority is
 *   reset to 1. See selectDailyWorst().
 *
 * Priority is deliberately separate from the health state machine in
 * tracker-health.js: health decides *whether* a tracker may be contacted at all
 * (cooldowns / stop / delete), priority decides *in which order* the surviving
 * trackers are tried and which ones get pruned by the daily 5% rule.
 */

/** Priority given to every non-tracker connection (fixed, not managed here). */
export const NON_TRACKER_PRIORITY = 0;
/** Initial priority for a newly added tracker and the value after each daily reset. */
export const INITIAL_PRIORITY = 1;
export const MIN_PRIORITY = 1;
export const MAX_PRIORITY = 100;

/** Deltas applied after one attempt (higher = worse). */
export const PEER_RETURN_DELTA = 1;
export const VALID_NO_PEER_DELTA = 2;
export const INVALID_DELTA = 5;
export const NEUTRAL_DELTA = 0;

/** Share of the worst trackers pruned on the first request of a new day. */
export const DAILY_PRUNE_RATIO = 0.05;
/**
 * Safety valve for the "ties at the boundary are included" rule.
 *
 * Priorities are small integers, so on a large tracker list many trackers can
 * share the same score (e.g. every tracker contacted once has priority 2). A
 * literal tie-inclusive selection would then mark hundreds of healthy trackers
 * as long-term unavailable in one day. When the tie group is larger than
 * k * this factor, we fall back to selecting exactly k trackers (deterministic
 * tie-break) so a single day can never wipe out a large share of the list.
 *
 * Set to 0 to disable the protection and always include every tie.
 */
export const DAILY_PRUNE_TIE_MAX_FACTOR = 2;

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
 *   valid response without peers   -> VALID   (+2)
 *   protocol-level "retry later"   -> VALID   (+2) — the tracker answered
 *   transport/web/format failure   -> INVALID (+5)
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
 * Returns { priority, changed }. Priorities never disable a tracker any more;
 * the ceiling is only a clamp so the daily ranking stays bounded.
 */
export function applyPriority(prevPriority, outcome) {
  const current = clampPriority(prevPriority === undefined || prevPriority === null ? INITIAL_PRIORITY : prevPriority);
  const delta = priorityDelta(outcome);
  if (delta === 0) return { priority: current, changed: false };
  const next = clampPriority(current + delta);
  return { priority: next, changed: next !== current };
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

/**
 * Select the trackers the daily rule turns into LONG-TERM UNAVAILABLE.
 *
 * Pool: trackers that actually produced a score, i.e. priority > INITIAL.
 * Trackers that were never contacted stay at 1 and must never be pruned —
 * otherwise a day without announces would flag every tracker as worst.
 *
 * k = ceil(pool * ratio) — for 1242 evaluated trackers that is 63.
 * The threshold is the k-th largest priority; every tracker with a priority
 * >= threshold is selected, so ties at the 5% boundary are included.
 *
 * Safety valve: if the tie group would exceed k * DAILY_PRUNE_TIE_MAX_FACTOR,
 * only the top k are selected (deterministic fallback). Without this, a large
 * list where most trackers share the same integer score would flag most of the
 * list as worst on the very first day.
 *
 * Returns { selected: [{url, priority}], threshold, k, poolSize, tieCapped }.
 */
export function selectDailyWorst(trackers, {
  ratio = DAILY_PRUNE_RATIO,
  tieMaxFactor = DAILY_PRUNE_TIE_MAX_FACTOR
} = {}) {
  const pool = [];
  for (const [url, cfg] of trackers) {
    if (!cfg) continue;
    const priority = clampPriority(cfg.priority);
    if (priority <= INITIAL_PRIORITY) continue; // never contacted -> keep
    pool.push({ url, priority });
  }
  if (pool.length === 0) return { selected: [], threshold: 0, k: 0, poolSize: 0, tieCapped: false };

  pool.sort((a, b) => (b.priority - a.priority) || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const k = Math.max(1, Math.ceil(pool.length * ratio));
  const threshold = pool[Math.min(k, pool.length) - 1].priority;
  const tied = pool.filter((p) => p.priority >= threshold);

  const cap = tieMaxFactor > 0 ? Math.max(k, Math.ceil(k * tieMaxFactor)) : Number.POSITIVE_INFINITY;
  if (tied.length > cap) {
    /*
     * Huge tie group: keep the literal "worst k" (already sorted by priority
     * desc, then URL for determinism). Better to prune 5% than to prune 50% of
     * a healthy list just because every score is identical.
     */
    return { selected: pool.slice(0, k), threshold, k, poolSize: pool.length, tieCapped: true };
  }
  return { selected: tied, threshold, k, poolSize: pool.length, tieCapped: false };
}

/** Bucket helper for the dashboard (1 = best, 100 = worst). */
export function priorityBand(priority) {
  const p = clampPriority(priority);
  if (p <= 10) return 'high';
  if (p <= 40) return 'normal';
  if (p < MAX_PRIORITY) return 'low';
  return 'max';
}