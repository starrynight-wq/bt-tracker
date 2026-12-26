/*
 * Upstream tracker health state machine.
 *
 * Decides which upstream trackers are temporarily broken / long-term broken /
 * permanently gone, so a large tracker list does not keep burning the per-announce
 * budget on dead hosts.
 *
 * Rules requested by the product owner:
 *
 *   1. 5 failures within 1 hour                -> TEMPORARILY UNAVAILABLE
 *                                                 (do not contact for 12 hours)
 *   2. 3 temporary marks within 7 days         -> LONG-TERM UNAVAILABLE
 *                                                 (do not contact for 30 days)
 *   3. 3 long-term marks within 180 days       -> STOPPED SERVICE
 *                                                 (disable, delete after 180 days)
 *
 * What counts as a FAILURE (the tracker did not produce a conforming response):
 *   - HTTP 4xx / 5xx (web error pages)
 *   - connection timeout
 *   - DNS / unreachable / connection refused (fetch failed)
 *   - body is not valid bencode / not an announce dict
 *
 * What is NOT a failure (the tracker is alive and speaks the protocol):
 *   - a valid bencode announce with zero peers (nobody is downloading)
 *   - a valid bencode announce carrying a `failure reason` such as
 *     "请稍后再试" / "retry after 1800 seconds" — the tracker is explicitly
 *     alive and just wants to be called later. Those are treated as NEUTRAL.
 *   - a request that never ran because the announce budget was exhausted
 *     (adapter reports it as pending, not failed)
 *
 * Maintenance is NOT scheduled: any client request may trigger it (see
 * Tracker.maintainUpstreamHealth), matching the "任意一次客户端请求时检查" rule.
 */

/** Failure accounting window / threshold for rule 1. */
export const FAILURE_WINDOW_MS = 60 * 60 * 1000;            // 1 hour
export const FAILURE_THRESHOLD = 5;
/** Cooldown applied when rule 1 fires. */
export const TEMP_UNAVAILABLE_MS = 12 * 60 * 60 * 1000;     // 12 hours

/** Escalation window / threshold for rule 2 (temporary marks). */
export const TEMP_MARK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const TEMP_MARK_THRESHOLD = 3;
/** Cooldown applied when rule 2 fires. */
export const LONGTERM_UNAVAILABLE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/** Escalation window / threshold for rule 3 (long-term marks). */
export const LONGTERM_MARK_WINDOW_MS = 180 * 24 * 60 * 60 * 1000; // 180 days
export const LONGTERM_MARK_THRESHOLD = 3;
/** Grace period before a STOPPED tracker is deleted. */
export const DELETE_AFTER_MS = 180 * 24 * 60 * 60 * 1000;        // 180 days

/** Cap stored event timestamps so a tracker record cannot grow without bound. */
const MAX_STORED_EVENTS = 50;
/**
 * Two long-term marks closer together than this are treated as the same event.
 * Protects the daily 5% prune from double-counting when several isolates handle
 * the first request of the day concurrently (or an admin re-runs maintenance).
 */
const LONGTERM_MARK_DEDUPE_MS = 60 * 60 * 1000;

export const HEALTH_STATE = {
  OK: 'ok',
  TEMPORARILY_UNAVAILABLE: 'temporarily_unavailable',
  LONGTERM_UNAVAILABLE: 'longterm_unavailable',
  STOPPED: 'stopped'
};

export function emptyHealth() {
  return {
    state: HEALTH_STATE.OK,
    failureTimes: [],     // timestamps of failures inside the 1h window
    tempMarks: [],        // timestamps of "temporarily unavailable" transitions (7d)
    longtermMarks: [],    // timestamps of "long-term unavailable" transitions (180d)
    unavailableUntil: 0,  // no contact before this time
    deleteAfter: 0,       // set when state === stopped
    lastFailureAt: 0,
    lastSuccessAt: 0,
    lastError: null,
    lastErrorKind: null,
    totalFailures: 0,
    totalSuccesses: 0
  };
}

function prune(times, now, windowMs) {
  const cutoff = now - windowMs;
  return (Array.isArray(times) ? times : [])
    .filter((t) => typeof t === 'number' && t > cutoff)
    .slice(-MAX_STORED_EVENTS);
}

/**
 * Classify one upstream batch result.
 *
 * `result` is what the adapter returns per URL:
 *   { url, ok: true, peers, complete, incomplete }
 *   { url, ok: false, kind?, error?, status?, failureReason? }
 *
 * Returns 'success' | 'failure' | 'neutral'.
 */
export function classifyResult(result) {
  if (!result || typeof result !== 'object') return 'neutral';

  if (result.ok === true) return 'success';

  /*
   * A bencode response that only carries a `failure reason` (rate limiting,
   * "come back later", private tracker refusal, ...) proves the host is alive
   * and speaking the tracker protocol. Never punish it.
   */
  if (result.failureReason || result.kind === 'protocol') return 'neutral';

  // Requests that never ran (budget/pending) are not the tracker's fault.
  if (result.kind === 'skipped' || result.kind === 'pending') return 'neutral';

  if (result.kind === 'http') return 'failure';
  if (result.kind === 'network') return 'failure';
  if (result.kind === 'invalid') return 'failure';

  /*
   * Fallback for results without an explicit kind (older call sites / tests):
   * anything that is not ok and is not a protocol-level refusal is a failure.
   */
  return result.ok === false ? 'failure' : 'neutral';
}

/** True when the tracker may be contacted at `now`. */
export function isTrackerAvailable(cfg, now = Date.now()) {
  if (!cfg) return false;
  if (cfg.enabled === false) return false;
  const health = cfg.health;
  if (!health) return true;
  if (health.state === HEALTH_STATE.STOPPED) return false;
  const until = Number(health.unavailableUntil) || 0;
  return until <= now;
}

/** Short human-readable reason for the dashboard. */
export function describeHealth(cfg, now = Date.now()) {
  const health = cfg && cfg.health;
  if (!health || health.state === HEALTH_STATE.OK) {
    return { state: HEALTH_STATE.OK, available: true, label: '正常' };
  }
  const until = Number(health.unavailableUntil) || 0;
  const available = until <= now;
  if (health.state === HEALTH_STATE.STOPPED) {
    const deleteAfter = Number(health.deleteAfter) || 0;
    return {
      state: health.state,
      available: false,
      label: '已停止服务',
      unavailableUntil: until,
      deleteAfter,
      note: deleteAfter ? `将于 ${new Date(deleteAfter).toLocaleString()} 后删除` : '等待删除'
    };
  }
  const label = health.state === HEALTH_STATE.LONGTERM_UNAVAILABLE ? '长期不可用' : '暂时不可用';
  return {
    state: health.state,
    available,
    label,
    unavailableUntil: until,
    note: available ? '可再次尝试' : `暂停请求至 ${new Date(until).toLocaleString()}`
  };
}

/**
 * Apply one outcome to a tracker's health record.
 *
 * Returns { health, changed, transition } where transition is
 * 'temp_unavailable' | 'longterm_unavailable' | 'stopped' | null.
 */
export function recordOutcome(prevHealth, outcome, now = Date.now(), detail = {}) {
  const health = { ...emptyHealth(), ...(prevHealth || {}) };
  health.failureTimes = prune(health.failureTimes, now, FAILURE_WINDOW_MS);
  health.tempMarks = prune(health.tempMarks, now, TEMP_MARK_WINDOW_MS);
  health.longtermMarks = prune(health.longtermMarks, now, LONGTERM_MARK_WINDOW_MS);

  if (outcome === 'neutral') {
    return { health, changed: false, transition: null };
  }

  if (outcome === 'success') {
    const wasBroken = health.state !== HEALTH_STATE.OK || health.unavailableUntil > now;
    health.lastSuccessAt = now;
    health.totalSuccesses = (health.totalSuccesses || 0) + 1;
    health.failureTimes = [];
    health.lastError = null;
    health.lastErrorKind = null;
    /*
     * A success only clears a TEMPORARY cooldown that already expired. Long-term
     * and stopped states need the escalation counters to age out, otherwise a
     * single lucky response would erase a 30-day penalty.
     */
    if (health.state === HEALTH_STATE.TEMPORARILY_UNAVAILABLE && health.unavailableUntil <= now) {
      health.state = HEALTH_STATE.OK;
      health.unavailableUntil = 0;
      return { health, changed: true, transition: null };
    }
    return { health, changed: wasBroken || health.totalSuccesses === 1, transition: null };
  }

  /* outcome === 'failure' */
  health.lastFailureAt = now;
  health.totalFailures = (health.totalFailures || 0) + 1;
  if (detail.error) health.lastError = String(detail.error).slice(0, 200);
  if (detail.kind) health.lastErrorKind = String(detail.kind);

  /*
   * Already stopped: keep counting nothing, the record is only waiting for
   * deletion.
   */
  if (health.state === HEALTH_STATE.STOPPED) {
    return { health, changed: true, transition: null };
  }

  health.failureTimes = prune([...health.failureTimes, now], now, FAILURE_WINDOW_MS);

  /* Rule 1: 5 failures within 1 hour -> temporarily unavailable (12h). */
  if (health.failureTimes.length >= FAILURE_THRESHOLD
      && health.state !== HEALTH_STATE.LONGTERM_UNAVAILABLE) {
    health.failureTimes = [];
    health.state = HEALTH_STATE.TEMPORARILY_UNAVAILABLE;
    health.unavailableUntil = now + TEMP_UNAVAILABLE_MS;
    health.tempMarks = prune([...health.tempMarks, now], now, TEMP_MARK_WINDOW_MS);

    /* Rule 2: 3 temporary marks within 7 days -> long-term unavailable (30d). */
    if (health.tempMarks.length >= TEMP_MARK_THRESHOLD) {
      health.state = HEALTH_STATE.LONGTERM_UNAVAILABLE;
      health.unavailableUntil = now + LONGTERM_UNAVAILABLE_MS;
      health.longtermMarks = prune([...health.longtermMarks, now], now, LONGTERM_MARK_WINDOW_MS);

      /* Rule 3: 3 long-term marks within 180 days -> stopped service. */
      if (health.longtermMarks.length >= LONGTERM_MARK_THRESHOLD) {
        health.state = HEALTH_STATE.STOPPED;
        health.unavailableUntil = now + DELETE_AFTER_MS;
        health.deleteAfter = now + DELETE_AFTER_MS;
        return { health, changed: true, transition: 'stopped' };
      }
      return { health, changed: true, transition: 'longterm_unavailable' };
    }
    return { health, changed: true, transition: 'temp_unavailable' };
  }

  /* Still inside a long-term penalty: keep the state, refresh nothing. */
  if (health.state === HEALTH_STATE.LONGTERM_UNAVAILABLE) {
    return { health, changed: true, transition: null };
  }

  return { health, changed: true, transition: null };
}

/**
 * Force a tracker into LONG-TERM UNAVAILABLE (used by the daily 5% pruning).
 *
 * This is a first-class "long-term mark": it lands in `longtermMarks`, so the
 * rule "3 long-term marks within 180 days -> stopped service" still applies.
 *
 * Returns { health, changed, transition }.
 */
export function markLongtermUnavailable(prevHealth, now = Date.now(), detail = {}) {
  const health = { ...emptyHealth(), ...(prevHealth || {}) };
  health.failureTimes = prune(health.failureTimes, now, FAILURE_WINDOW_MS);
  health.tempMarks = prune(health.tempMarks, now, TEMP_MARK_WINDOW_MS);
  health.longtermMarks = prune(health.longtermMarks, now, LONGTERM_MARK_WINDOW_MS);

  if (health.state === HEALTH_STATE.STOPPED) {
    return { health, changed: false, transition: null };
  }

  const recentMark = health.longtermMarks.reduce((max, t) => (t > max ? t : max), 0);
  /*
   * Deduplicate so a daily prune cannot count twice (e.g. several isolates
   * handling the first request of the day concurrently):
   *   - when the caller identifies the day, the same day is always a duplicate
   *     (even if it is just after midnight, shortly after yesterday's prune);
   *   - otherwise fall back to a one-hour proximity window.
   */
  const duplicate = detail.day
    ? health.lastMarkDay === detail.day
    : (recentMark > 0 && now - recentMark < LONGTERM_MARK_DEDUPE_MS);
  if (!duplicate) {
    health.longtermMarks = prune([...health.longtermMarks, now], now, LONGTERM_MARK_WINDOW_MS);
    if (detail.day) health.lastMarkDay = detail.day;
  }
  health.state = HEALTH_STATE.LONGTERM_UNAVAILABLE;
  health.unavailableUntil = now + LONGTERM_UNAVAILABLE_MS;
  if (detail.reason) health.lastError = String(detail.reason).slice(0, 200);
  health.lastErrorKind = detail.kind || 'daily_prune';

  if (health.longtermMarks.length >= LONGTERM_MARK_THRESHOLD) {
    health.state = HEALTH_STATE.STOPPED;
    health.unavailableUntil = now + DELETE_AFTER_MS;
    health.deleteAfter = now + DELETE_AFTER_MS;
    return { health, changed: true, transition: 'stopped' };
  }
  return { health, changed: true, transition: 'longterm_unavailable' };
}

/**
 * Maintenance pass over all trackers.
 *
 * - expires cooldowns whose window has passed (state returns to OK so it gets
 *   probed again on the next announce)
 * - deletes STOPPED trackers whose 180-day grace period is over
 *
 * Returns { updates: Map<url, cfg>, deleted: string[], expired: string[] }.
 * `updates` only contains records that actually changed.
 */
export function maintainHealth(trackers, now = Date.now()) {
  const updates = new Map();
  const deleted = [];
  const expired = [];

  for (const [url, cfg] of trackers) {
    if (!cfg) continue;
    const health = cfg.health;
    if (!health) continue;

    if (health.state === HEALTH_STATE.STOPPED) {
      const deleteAfter = Number(health.deleteAfter) || 0;
      if (deleteAfter > 0 && deleteAfter <= now) {
        deleted.push(url);
      }
      continue;
    }

    const until = Number(health.unavailableUntil) || 0;
    if (until > 0 && until <= now) {
      /*
       * Cooldown elapsed: clear the penalty so the tracker is retried. Keep the
       * escalation counters (tempMarks / longtermMarks) — they are windowed, so
       * they age out on their own.
       */
      expired.push(url);
      updates.set(url, {
        ...cfg,
        health: {
          ...health,
          state: HEALTH_STATE.OK,
          unavailableUntil: 0,
          failureTimes: []
        }
      });
    }
  }

  return { updates, deleted, expired };
}
