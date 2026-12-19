/*
 * Raw HTTP query-string parsing for BitTorrent tracker requests.
 *
 * WHY THIS EXISTS (bug found on the live BitComet test):
 *   `new URL(req.url).searchParams` decodes percent-escapes as UTF-8. BitTorrent
 *   `info_hash` and `peer_id` are 20 RAW BYTES and are percent-encoded byte by
 *   byte. Any byte >= 0x80 therefore becomes U+FFFD (the replacement character):
 *
 *     info_hash=%01%23%45%67%89%AB%CD%EF...   (20 bytes)
 *       -> searchParams.get('info_hash') = 56 JS chars, 36 UTF-8 bytes
 *
 *   That corrupted hash was then (a) stored as the torrent key, so every peer
 *   from the same client landed under a different key, and (b) forwarded to the
 *   upstream trackers, which rejected or ignored it. The client got zero peers
 *   from the tracker (only DHT worked).
 *
 * This module decodes each percent-escape to a SINGLE byte and keeps bytes as
 * latin-1 characters (charCode 0..255), so a 20-byte info_hash stays 20 bytes
 * and can be converted to hex/forwarded losslessly.
 */

/**
 * Decode one component of a query string to a latin-1 (byte-preserving) string.
 * '+' is treated literally: in tracker URLs it can be a real data byte, and
 * BitTorrent clients percent-encode spaces as %20.
 */
export function decodeQueryComponent(raw) {
  if (!raw) return '';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '%' && i + 2 < raw.length) {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Parse the query string of a URL string into { key: latin1String }.
 * Repeated keys become arrays (same shape the old parser produced).
 */
export function parseRawQuery(urlString) {
  const query = Object.create(null);
  const qIndex = String(urlString).indexOf('?');
  if (qIndex < 0) return query;
  let rawQuery = String(urlString).slice(qIndex + 1);
  const hashIndex = rawQuery.indexOf('#');
  if (hashIndex >= 0) rawQuery = rawQuery.slice(0, hashIndex);

  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    const rawValue = eq < 0 ? '' : part.slice(eq + 1);
    const key = decodeQueryComponent(rawKey);
    const value = decodeQueryComponent(rawValue);
    if (!(key in query)) query[key] = value;
    else if (Array.isArray(query[key])) query[key].push(value);
    else query[key] = [query[key], value];
  }
  return query;
}

/**
 * Percent-encode a latin-1 string (bytes as charCodes) for use in a URL query.
 * Every byte outside the unreserved set is escaped, which is exactly what
 * BitTorrent clients expect for info_hash/peer_id.
 */
export function percentEncodeBytes(latin1) {
  let out = '';
  for (let i = 0; i < latin1.length; i++) {
    const code = latin1.charCodeAt(i) & 0xff;
    const unreserved =
      (code >= 0x30 && code <= 0x39) || // 0-9
      (code >= 0x41 && code <= 0x5a) || // A-Z
      (code >= 0x61 && code <= 0x7a) || // a-z
      code === 0x2d || code === 0x2e || code === 0x5f || code === 0x7e; // - . _ ~
    out += unreserved ? String.fromCharCode(code) : '%' + (code < 16 ? '0' : '') + code.toString(16).toUpperCase();
  }
  return out;
}

/** True when the latin-1 string looks like a 20-byte info_hash. */
export function isRawInfoHash20(value) {
  return typeof value === 'string' && value.length === 20;
}
