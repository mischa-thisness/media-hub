import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { PassThrough, Readable, Transform, type TransformCallback } from 'stream';
import zlib from 'zlib';
import { isBlockedNetworkHost, validateDownloadUrl } from './torrentClient.js';

// ============================================================
// SSRF-safe outbound HTTP (SEC-14)
//
// validateDownloadUrl only looks at the literal hostname, so a public name that resolves to 127.0.0.1 or a LAN
// address passed, a redirect could point anywhere, and DNS rebinding could swap the address between the check
// and the connection. safeFetch closes all three:
//   * every hop (the first URL and each redirect target) goes through validateDownloadUrl,
//   * the hostname is resolved once with dns.lookup(all) and the request is refused when ANY resolved address is
//     private, loopback, CGNAT/Tailscale, link-local, multicast or metadata,
//   * the socket connects to exactly the addresses that were vetted (custom `lookup`, so no second resolution),
//   * redirects are followed manually (or returned to the caller with redirect:'manual'),
//   * the response body is capped (maxBytes) while streaming.
// It returns a standard WHATWG Response, so callers keep using resp.ok / resp.json() / resp.text() / resp.body.
// ============================================================

export const DEFAULT_SAFE_FETCH_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface SafeFetchInit extends RequestInit {
  /** Response body cap in bytes (default 32 MB). Exceeding it errors the body stream. */
  maxBytes?: number;
  /** Redirect hops to follow when redirect is 'follow' (default 5). */
  maxRedirects?: number;
  /** Allow the local Prowlarr exception (127.0.0.1/localhost/::1 on port 9696), as validateDownloadUrl does. */
  allowLocalProwlarr?: boolean;
  /** Extra per-hop check (e.g. a host allowlist). Return false to refuse the hop. */
  allowUrl?: (url: URL) => boolean;
}

export class BlockedAddressError extends Error {
  code = 'EBLOCKEDADDRESS';
  constructor(hostname: string, address: string) {
    super(`Refusing to connect to ${hostname}: it resolves to a private, loopback or metadata address (${address})`);
  }
}

/** Returns the first resolved address that is not a public unicast address, or null when all are public. */
export function findBlockedAddress(addresses: Array<{ address: string }>): string | null {
  for (const a of addresses) {
    if (!net.isIP(a.address) || isBlockedNetworkHost(a.address)) return a.address;
  }
  return null;
}

type LookupAll = (hostname: string, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void;

const systemLookupAll: LookupAll = (hostname, cb) => dns.lookup(hostname, { all: true, verbatim: true }, cb);

/**
 * A `lookup` for http(s).request that resolves once, refuses private results, and hands the socket exactly the
 * vetted addresses (so the connection cannot be rebound to another address after the check).
 */
export function createVettedLookup(allowPrivate: boolean, resolveAll: LookupAll = systemLookupAll) {
  return (hostname: string, options: any, callback: (...args: any[]) => void) => {
    const opts = typeof options === 'object' && options ? options : { family: Number(options) || 0 };
    resolveAll(hostname, (err, addresses) => {
      if (err) return callback(err);
      const family = Number(opts.family) || 0;
      const list = (addresses || []).filter((a) => !family || a.family === family);
      if (list.length === 0) {
        const notFound: NodeJS.ErrnoException = new Error(`No address found for ${hostname}`);
        notFound.code = 'ENOTFOUND';
        return callback(notFound);
      }
      if (!allowPrivate) {
        const blocked = findBlockedAddress(list);
        if (blocked) return callback(new BlockedAddressError(hostname, blocked));
      }
      if (opts.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
}

/** Exact host-or-subdomain match: "mdblist.com" matches mdblist.com and www.mdblist.com, not mdblist.com.evil.tld. */
export function hostMatchesDomain(hostname: string, domain: string): boolean {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const d = domain.toLowerCase();
  return host === d || host.endsWith(`.${d}`);
}

function isLocalProwlarrUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (host === '127.0.0.1' || host === 'localhost' || host === '::1') && url.port === '9696';
}

class ByteLimit extends Transform {
  private seen = 0;
  constructor(private readonly limit: number) {
    super();
  }
  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    this.seen += chunk.length;
    if (this.seen > this.limit) {
      cb(new Error(`Response exceeds the ${Math.round(this.limit / (1024 * 1024))} MB limit`));
      return;
    }
    cb(null, chunk);
  }
}

function bodyToBuffer(body: RequestInit['body']): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error('safeFetch supports string, URLSearchParams and binary request bodies only');
}

type Transport = (url: URL, init: { method: string; headers: Headers; body?: Buffer; signal?: AbortSignal | null; allowPrivate: boolean }) => Promise<Response>;

let transportOverride: ((url: string, init: RequestInit) => Promise<Response>) | null = null;

/**
 * Test hook: replace the network transport. Per-hop URL validation, redirect handling and byte caps still run;
 * only the DNS-vetted socket is replaced. Pass null to restore the real transport.
 */
export function setSafeFetchTransportForTests(fn: ((url: string, init: RequestInit) => Promise<Response>) | null): void {
  transportOverride = fn;
}

const nodeTransport: Transport = (url, init) =>
  new Promise<Response>((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const headers: Record<string, string> = {};
    init.headers.forEach((value, key) => {
      headers[key] = value;
    });
    if (!headers['accept-encoding']) headers['accept-encoding'] = 'gzip, deflate, br';
    if (!headers['user-agent']) headers['user-agent'] = 'MediaHub';
    if (init.body) headers['content-length'] = String(init.body.length);

    const reqOpts: https.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: init.method,
      headers,
      agent: false,
      lookup: createVettedLookup(init.allowPrivate) as any,
      ...(isHttps ? { servername: net.isIP(url.hostname.replace(/^\[|\]$/g, '')) ? undefined : url.hostname } : {}),
    };
    const req = (isHttps ? https : http).request(reqOpts, (res) => {
      const status = res.statusCode || 0;
      const outHeaders = new Headers();
      const raw = res.rawHeaders;
      for (let i = 0; i + 1 < raw.length; i += 2) {
        try {
          outHeaders.append(raw[i], raw[i + 1]);
        } catch {
          // skip header values the WHATWG Headers class rejects
        }
      }
      let stream: Readable = res;
      const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
      const decoder =
        encoding === 'gzip' || encoding === 'x-gzip'
          ? zlib.createGunzip()
          : encoding === 'deflate'
          ? zlib.createInflate()
          : encoding === 'br'
          ? zlib.createBrotliDecompress()
          : null;
      if (decoder) {
        stream = res.pipe(decoder);
        res.on('error', (e) => decoder.destroy(e));
        outHeaders.delete('content-encoding');
        outHeaders.delete('content-length');
      }
      const noBody = init.method === 'HEAD' || NULL_BODY_STATUSES.has(status);
      if (noBody) res.resume();
      try {
        resolve(
          new Response(noBody ? null : (Readable.toWeb(stream) as any), {
            status: status >= 200 && status <= 599 ? status : 502,
            statusText: res.statusMessage || '',
            headers: outHeaders,
          })
        );
      } catch (err) {
        res.destroy();
        reject(err);
      }
    });
    req.on('error', reject);
    const signal = init.signal;
    if (signal) {
      if (signal.aborted) {
        req.destroy(signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
      } else {
        signal.addEventListener(
          'abort',
          () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted')),
          { once: true }
        );
      }
    }
    if (init.body) req.write(init.body);
    req.end();
  });

function capResponse(resp: Response, maxBytes: number, finalUrl: string): Response {
  const declared = Number(resp.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    resp.body?.cancel().catch(() => {});
    throw new Error(`Response exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }
  let out = resp;
  if (resp.body) {
    const source = Readable.fromWeb(resp.body as any);
    const limited = source.pipe(new ByteLimit(maxBytes));
    const passthrough = limited.pipe(new PassThrough());
    // pipe() does not forward errors: an aborted or reset upstream body must reach the reader, not crash the process.
    source.on('error', (e) => passthrough.destroy(e));
    limited.on('error', (e) => passthrough.destroy(e));
    out = new Response(Readable.toWeb(passthrough) as any, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
  }
  try {
    Object.defineProperty(out, 'url', { value: finalUrl, enumerable: true });
  } catch {}
  return out;
}

/**
 * fetch() replacement for any URL that came from a user, a peer, a feed or a third-party page.
 * Throws on a blocked host or address, a non-http(s) redirect target, too many redirects, or (via the body
 * stream) a response larger than maxBytes.
 */
export async function safeFetch(input: RequestInfo | URL, init: SafeFetchInit = {}): Promise<Response> {
  const maxBytes = init.maxBytes ?? DEFAULT_SAFE_FETCH_MAX_BYTES;
  const maxRedirects = init.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const redirectMode = init.redirect ?? 'follow';
  let method = String(init.method || 'GET').toUpperCase();
  let body = bodyToBuffer(init.body);
  const headers = new Headers(init.headers);
  let current = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String((input as any)?.url ?? input);

  for (let hop = 0; ; hop++) {
    const url = validateDownloadUrl(current, { allowLocalProwlarr: Boolean(init.allowLocalProwlarr) });
    if (init.allowUrl && !init.allowUrl(url)) throw new Error(`Refusing to fetch ${url.hostname}: host not allowed`);
    const allowPrivate = Boolean(init.allowLocalProwlarr) && isLocalProwlarrUrl(url);

    const resp = transportOverride
      ? await transportOverride(url.toString(), { method, headers, body: body as any, signal: init.signal, redirect: 'manual' })
      : await nodeTransport(url, { method, headers, body, signal: init.signal, allowPrivate });

    if (REDIRECT_STATUSES.has(resp.status) && resp.headers.get('location')) {
      if (redirectMode === 'manual') return capResponse(resp, maxBytes, url.toString());
      resp.body?.cancel().catch(() => {});
      if (redirectMode === 'error') throw new Error(`Unexpected redirect from ${url.hostname}`);
      if (hop >= maxRedirects) throw new Error('Too many redirects');
      const next = new URL(resp.headers.get('location')!, url);
      if (next.protocol !== 'http:' && next.protocol !== 'https:') {
        throw new Error(`Refusing redirect to unsupported scheme ${next.protocol}`);
      }
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === 'POST')) {
        method = method === 'HEAD' ? 'HEAD' : 'GET';
        body = undefined;
        headers.delete('content-type');
      }
      if (next.origin !== url.origin) {
        headers.delete('authorization');
        headers.delete('cookie');
      }
      current = next.toString();
      continue;
    }
    return capResponse(resp, maxBytes, url.toString());
  }
}

/** Internals exposed for the test suite only. */
export const __safeFetchTesting = { nodeTransport };
