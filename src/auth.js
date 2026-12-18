/*
 * Minimal dashboard authentication (HTTP Basic Auth).
 *
 * The dashboard and every /admin/* endpoint can be protected with a single
 * password. Authentication is enabled only when a password binding exists:
 *
 *   Cloudflare Workers / Pages:  BT_DASHBOARD_PASSWORD (optional BT_DASHBOARD_USER)
 *   Node / Replit:               DASHBOARD_PASSWORD      (optional DASHBOARD_USER)
 *
 * Public tracker endpoints (/announce, /scrape, /stats) are intentionally NOT
 * protected so BitTorrent clients can keep using the tracker.
 *
 * HTTP Basic Auth is chosen deliberately: it works identically in Workers,
 * Pages Functions and Node without session storage, cookies or extra KV keys.
 * Always serve the dashboard over HTTPS (workers.dev / pages.dev do this by
 * default) so the password is not sent in clear text.
 */

export function getDashboardAuth(env = {}) {
  const password = env.BT_DASHBOARD_PASSWORD || env.DASHBOARD_PASSWORD;
  if (!password) return null;
  return {
    user: String(env.BT_DASHBOARD_USER || env.DASHBOARD_USER || 'admin'),
    password: String(password)
  };
}

/* Constant-time-ish string comparison (avoids early exit on first mismatch). */
function safeEqual(a, b) {
  const left = String(a);
  const right = String(b);
  let diff = left.length ^ right.length;
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

/**
 * Validate an `Authorization: Basic ...` header value against a config
 * returned by getDashboardAuth(). Returns true when auth is disabled.
 */
export function authenticateHeader(headerValue, config) {
  if (!config) return true;
  if (typeof headerValue !== 'string' || headerValue.length === 0) return false;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(headerValue);
  if (!match) return false;
  let decoded;
  try {
    decoded = atob(match[1]);
  } catch {
    return false;
  }
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  return safeEqual(user, config.user) && safeEqual(pass, config.password);
}

/** Request-object wrapper (Workers/Pages use the Web Request API). */
export function checkDashboardAuth(request, config) {
  if (!config) return true;
  return authenticateHeader(request.headers && request.headers.get ? request.headers.get('authorization') : null, config);
}

export function dashboardUnauthorized() {
  return new Response('Authentication required', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="bt-tracker dashboard", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}
