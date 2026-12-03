import fs from 'node:fs';
import path from 'node:path';

/**
 * Test helper: the X-MediaHub-Session header a desktop shell would send (SEC-10). Reads <data dir>/session.key,
 * which createApp() creates, at call time, so it can be imported before MEDIAHUB_DATA_DIR is set.
 * Returns {} until the file exists; requests to mock servers or the peer listener simply ignore the header.
 */
export function localSessionHeader(): Record<string, string> {
  const dir = process.env.MEDIAHUB_DATA_DIR;
  if (!dir) return {};
  try {
    const secret = fs.readFileSync(path.join(dir, 'session.key'), 'utf8').trim();
    return secret ? { 'X-MediaHub-Session': secret } : {};
  } catch {
    return {};
  }
}

/** Adds the session header unless the caller set one explicitly (any casing). */
export function withLocalSession<T extends Record<string, string | number>>(headers: T): T {
  const has = Object.keys(headers).some((k) => k.toLowerCase() === 'x-mediahub-session');
  return has ? headers : ({ ...localSessionHeader(), ...headers } as T);
}

/** fetch() with the desktop shell's session header added (requests to mocks or remote surfaces ignore it). */
export function sessionFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  for (const [k, v] of Object.entries(localSessionHeader())) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return fetch(input, { ...init, headers });
}
