/**
 * Secret-bearing URL helpers (SEC-6).
 *
 * Prowlarr's proxied release links look like `http://127.0.0.1:9696/<indexerId>/download?apikey=<KEY>&link=...`.
 * Those links must never be stored in the torrent index, synced to peers, or returned to MCP / REST agents,
 * so every outbound or persisted URL goes through `redactSecretUrl`. The key is re-attached server-side only,
 * at the moment the hub itself fetches the .torrent (`withProwlarrApiKey`, used by `queueTorrent`).
 *
 * This module has no imports so `db.ts` can use it for the one-time scrub of already-stored rows.
 */

/** Query parameter names (compared case-insensitively) that carry an API key and are stripped from URLs. */
const SECRET_QUERY_PARAMS = new Set(['apikey', 'api_key', 'api-key', 'x-api-key']);

function isSecretParam(rawName: string): boolean {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName.replace(/\+/g, ' '));
  } catch {
    // keep the raw name
  }
  return SECRET_QUERY_PARAMS.has(name.trim().toLowerCase());
}

/**
 * Removes API-key query parameters from a URL. Other parameters are kept byte-for-byte (no re-encoding),
 * so Prowlarr's opaque `link=` values still resolve. Non-URL strings are returned unchanged.
 */
export function redactSecretUrl(raw: string): string {
  const value = String(raw ?? '');
  const qIdx = value.indexOf('?');
  if (qIdx < 0) return value;
  const hashIdx = value.indexOf('#', qIdx);
  const base = value.slice(0, qIdx);
  const query = hashIdx >= 0 ? value.slice(qIdx + 1, hashIdx) : value.slice(qIdx + 1);
  const fragment = hashIdx >= 0 ? value.slice(hashIdx) : '';
  const parts = query.split('&');
  const kept = parts.filter((p) => {
    if (!p) return false;
    const eq = p.indexOf('=');
    return !isSecretParam(eq >= 0 ? p.slice(0, eq) : p);
  });
  if (kept.length === parts.filter(Boolean).length) return value;
  return kept.length > 0 ? `${base}?${kept.join('&')}${fragment}` : `${base}${fragment}`;
}

/** True when the URL still carries an API-key query parameter. */
export function hasSecretQueryParam(raw: string): boolean {
  return redactSecretUrl(raw) !== String(raw ?? '');
}

/**
 * Re-attaches the Prowlarr API key to a redacted Prowlarr proxied download link
 * (`<prowlarr base>/<indexerId>/download?...`). Any other URL, or a link that already has a key, is returned
 * unchanged. Only the download route is eligible, so an agent cannot make the hub send the key to arbitrary
 * Prowlarr endpoints or to other hosts.
 */
export function withProwlarrApiKey(rawUrl: string, prowlarrBaseUrl: string, apiKey: string): string {
  const value = String(rawUrl ?? '');
  if (!apiKey || !value || hasSecretQueryParam(value)) return value;
  let target: URL;
  let base: URL;
  try {
    target = new URL(value);
    base = new URL(prowlarrBaseUrl);
  } catch {
    return value;
  }
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  const sameOrigin = target.origin === base.origin;
  // Another spelling of a loopback Prowlarr (localhost vs 127.0.0.1) is accepted only when the configured
  // Prowlarr itself is on loopback at that port: a remote PROWLARR_URL never sends the key to a local listener.
  const loopbackAlias =
    loopbackHosts.has(base.hostname.toLowerCase()) &&
    loopbackHosts.has(target.hostname.toLowerCase()) &&
    target.protocol === base.protocol &&
    target.port === base.port;
  if (!sameOrigin && !loopbackAlias) return value;
  if (!/\/\d+\/download\/?$/.test(target.pathname)) return value;
  const hashIdx = value.indexOf('#');
  const head = hashIdx >= 0 ? value.slice(0, hashIdx) : value;
  const fragment = hashIdx >= 0 ? value.slice(hashIdx) : '';
  const sep = head.includes('?') ? (head.endsWith('?') || head.endsWith('&') ? '' : '&') : '?';
  return `${head}${sep}apikey=${encodeURIComponent(apiKey)}${fragment}`;
}
