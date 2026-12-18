/*
 * Tracker-list (plain text) import helpers.
 *
 * A "tracker list" is a plain text file with one tracker announce URL per line,
 * e.g. https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt
 * Blank lines and lines starting with '#' or ';' are ignored.
 *
 * The list is fetched server-side (admin action) and then fed into the same
 * importTrackers() validation path as pasted URLs. Only http:// and https://
 * trackers are usable by the aggregation adapters; udp:// lines are reported
 * as invalid instead of silently stored.
 *
 * This project is not a general-purpose proxy: the only URLs fetched here are
 * tracker-list text files explicitly provided by the dashboard admin.
 */

export const MAX_TRACKER_LIST_SOURCES = 5;
export const MAX_TRACKER_LIST_URLS = 1000;
export const MAX_TRACKER_LIST_BYTES = 1024 * 1024; // 1 MiB is plenty for a list
export const TRACKER_LIST_TIMEOUT_MS = 8000;

/**
 * Parse a plain-text tracker list into an array of unique URL strings.
 * Keeps every URL-looking token (scheme validation happens later in import).
 */
export function parseTrackerListText(text) {
  const urls = [];
  const seen = new Set();
  const lines = String(text == null ? '' : text)
    .replace(/^\uFEFF/, '') // strip UTF-8 BOM
    .split(/\r?\n/);
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    // allow trailing annotations/notes after whitespace: take the first token
    const space = line.search(/\s/);
    if (space > 0) line = line.slice(0, space);
    line = line.replace(/^["'`]+/, '').replace(/["'`]+$/, '');
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    urls.push(line);
  }
  return urls;
}

function isHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Fetch one tracker-list URL and return its text.
 * Returns { ok, url, text, bytes } or { ok: false, url, error }.
 */
export async function fetchTrackerList(url, {
  fetchImpl = fetch,
  timeoutMs = TRACKER_LIST_TIMEOUT_MS,
  maxBytes = MAX_TRACKER_LIST_BYTES,
  userAgent = 'bt-tracker/1.0'
} = {}) {
  if (!isHttpUrl(url)) {
    return { ok: false, url: String(url || ''), error: 'source must be an http(s) URL' };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer;
  const timeoutResult = new Promise((resolve) => {
    timer = setTimeout(() => {
      try { if (controller) controller.abort(); } catch { /* ignore */ }
      resolve({ ok: false, url: String(url), error: 'timeout' });
    }, Math.max(1, timeoutMs));
  });

  const work = (async () => {
    try {
      const res = await fetchImpl(String(url), {
        method: 'GET',
        headers: { 'User-Agent': userAgent, Accept: 'text/plain,*/*' },
        redirect: 'follow',
        ...(controller ? { signal: controller.signal } : {})
      });
      if (!res || !res.ok) return { ok: false, url: String(url), error: `http ${res && res.status}` };
      const declared = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0);
      if (declared && declared > maxBytes) {
        return { ok: false, url: String(url), error: `tracker list too large (${declared} bytes)` };
      }
      const buffer = new Uint8Array(await res.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        return { ok: false, url: String(url), error: `tracker list too large (${buffer.byteLength} bytes)` };
      }
      const text = new TextDecoder().decode(buffer);
      return { ok: true, url: String(url), text, bytes: buffer.byteLength };
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || e.name === 'TimeoutError');
      return { ok: false, url: String(url), error: aborted ? 'timeout' : 'fetch failed' };
    } finally {
      clearTimeout(timer);
    }
  })();

  return Promise.race([work, timeoutResult]).then((r) => {
    clearTimeout(timer);
    return r;
  });
}

/** Fetch several tracker-list URLs with bounded concurrency (allSettled, not all). */
export async function fetchTrackerLists(urls, options = {}) {
  const list = (Array.isArray(urls) ? urls : [urls])
    .filter((u) => typeof u === 'string' && u.trim())
    .map((u) => u.trim())
    .slice(0, MAX_TRACKER_LIST_SOURCES);
  return Promise.allSettled(list.map((url) => fetchTrackerList(url, options)));
}