import crypto from 'crypto';
import fs from 'fs';
import type { IncomingMessage } from 'http';
import path from 'path';
import { MEDIAHUB_DIR } from './platform.js';

// ============================================================
// Per-device / per-peer access tokens (SEC-3)
//
// Every remote caller (another hub, the phone) presents its OWN bearer token. secrets.json stores only
// a SHA-256 hash of each token together with a name and a list of scopes, so one lost device can be
// revoked without touching the others and a leaked secrets.json does not hand out working tokens.
// Tokens are 256 bits of CSPRNG output, which is why a plain (unsalted, fast) hash is sufficient.
//
// The old single shared `peerToken` keeps working as a "legacy" identity with a reduced scope set so
// hubs can be upgraded one at a time; see LEGACY_TOKEN_SCOPES and SECURITY.md for the migration steps.
// ============================================================

export const ACCESS_SCOPES = [
  'peer:read',
  'peer:sync',
  'peer:remove',
  'peer:remove:auto',
  'peer:download',
  'client:read',
  'client:playback',
  'client:download',
  'client:admin',
] as const;

export type AccessScope = (typeof ACCESS_SCOPES)[number];

export const SCOPE_DESCRIPTIONS: Record<AccessScope, string> = {
  'peer:read': 'GET /api/hub/peer/remote/* (ping, catalog, streams, subtitles, thumbnails, index and playlist export)',
  'peer:sync': 'POST /api/hub/peer/remote/{progress,playback,sync,torrent-index,playlists} (watch state and shared index merges)',
  'peer:remove': 'May REQUEST file removal (remove-files and sync tombstones); every request waits for local approval',
  'peer:remove:auto': 'Removal requests from this token are applied without local approval (opt-in, trusted hubs only)',
  'peer:download': 'POST /api/hub/peer/remote/download (queue a torrent on this hub)',
  'client:read': 'Read-only client API: SPA, library, discover, streams (never agent routes)',
  'client:playback': 'Playback progress, watched flag, watchlist, ratings and adding to collections',
  'client:download': 'Queue, pause and resume downloads (never game downloads)',
  'client:admin': 'Everything else on the client API (storage delete, settings, organizer, scans)',
};

export type AccessTokenKind = 'peer' | 'device';

/** Scopes a newly issued token gets unless --scopes says otherwise. */
export const DEFAULT_SCOPES: Record<AccessTokenKind, AccessScope[]> = {
  peer: ['peer:read', 'peer:sync', 'peer:remove'],
  device: ['peer:read', 'client:read', 'client:playback'],
};

/**
 * Scopes of the legacy shared `peerToken`. It keeps mesh sync, streaming and the phone working during
 * an upgrade but loses `client:admin` (storage delete, clean-retired, settings, organize, scans) and
 * unattended removals. Override with `legacyPeerTokenScopes` in secrets.json ([] disables the token).
 */
export const LEGACY_TOKEN_SCOPES: AccessScope[] = [
  'peer:read',
  'peer:sync',
  'peer:remove',
  'peer:download',
  'client:read',
  'client:playback',
  'client:download',
];

export const LEGACY_IDENTITY_ID = 'legacy-shared';

/**
 * Scopes of a token issued to a PIN-paired Apple TV (tvPairing.ts): browse, play and queue downloads,
 * never `client:admin` or any peer scope. Each TV gets its own token in this store, so `npm run tokens`
 * lists, exports and revokes it like any other device token.
 */
export const TV_TOKEN_SCOPES: AccessScope[] = ['client:read', 'client:playback', 'client:download'];

/** Where a token came from. `tv-pairing`: issued by the Apple TV PIN flow (may also be read from ?token=). */
export type AccessTokenOrigin = 'tv-pairing';

export interface AccessTokenRecord {
  id: string;
  name: string;
  kind: AccessTokenKind;
  scopes: AccessScope[];
  /** "sha256:<hex>" of the full token string. */
  hash: string;
  createdAt: number;
  /** State-changing peer requests must carry a valid timestamp + nonce + HMAC signature. */
  requireSignature?: boolean;
  disabled?: boolean;
  origin?: AccessTokenOrigin;
  /**
   * `raw`: the token predates the `mh?_<id>_<secret>` format (an Apple TV paired before tokens moved into
   * this store, see tvPairing.ts) and is matched by its hash alone.
   */
  format?: 'raw';
}

export interface AccessIdentity {
  id: string;
  name: string;
  kind: AccessTokenKind | 'legacy';
  scopes: ReadonlySet<AccessScope>;
  legacy: boolean;
  requireSignature: boolean;
  origin?: AccessTokenOrigin;
}

const SECRETS_FILE = path.join(MEDIAHUB_DIR, 'secrets.json');
const TOKEN_RE = /^mh([pd])_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;
/** Pre-store Apple TV tokens: 32 random bytes as hex. */
const RAW_TOKEN_RE = /^[0-9a-f]{64}$/;

export function isAccessScope(val: unknown): val is AccessScope {
  return typeof val === 'string' && (ACCESS_SCOPES as readonly string[]).includes(val);
}

export function hashAccessToken(token: string): string {
  return `sha256:${crypto.createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

function timingSafeHashEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ------------------------------------------------------------
// secrets.json access (re-read when the file changes, so a revocation needs no restart)
// ------------------------------------------------------------

function readSecretsObject(): Record<string, any> {
  try {
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeSecretsObject(obj: Record<string, any>): void {
  fs.mkdirSync(MEDIAHUB_DIR, { recursive: true });
  const tmp = `${SECRETS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, SECRETS_FILE);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(SECRETS_FILE, 0o600);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
  storeCache = null;
}

function normalizeRecord(raw: any): AccessTokenRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? '').trim().toLowerCase();
  const hash = String(raw.hash ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(id) || !/^sha256:[0-9a-f]{64}$/.test(hash)) return null;
  const kind: AccessTokenKind = raw.kind === 'device' ? 'device' : 'peer';
  const scopes = Array.isArray(raw.scopes) ? raw.scopes.filter(isAccessScope) : [];
  return {
    id,
    name: String(raw.name ?? id).trim().slice(0, 80) || id,
    kind,
    scopes: Array.from(new Set<AccessScope>(scopes)),
    hash,
    createdAt: Number(raw.createdAt ?? 0) || 0,
    requireSignature: raw.requireSignature === true,
    disabled: raw.disabled === true,
    ...(raw.origin === 'tv-pairing' ? { origin: 'tv-pairing' as const } : {}),
    ...(raw.format === 'raw' ? { format: 'raw' as const } : {}),
  };
}

function identityFromRecord(rec: AccessTokenRecord): AccessIdentity {
  return {
    id: rec.id,
    name: rec.name,
    kind: rec.kind,
    scopes: new Set(rec.scopes),
    legacy: false,
    requireSignature: Boolean(rec.requireSignature),
    ...(rec.origin ? { origin: rec.origin } : {}),
  };
}

interface TokenStore {
  records: AccessTokenRecord[];
  legacyToken: string;
  legacyScopes: AccessScope[];
}

let storeCache: { stamp: string; envToken: string; store: TokenStore } | null = null;

function fileStamp(): string {
  try {
    const st = fs.statSync(SECRETS_FILE);
    // The inode changes on every atomic rewrite, which also covers filesystems with coarse mtimes.
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return 'missing';
  }
}

function loadStore(): TokenStore {
  const stamp = fileStamp();
  const envToken = (process.env.MEDIAHUB_PEER_TOKEN || '').trim();
  if (storeCache && storeCache.stamp === stamp && storeCache.envToken === envToken) return storeCache.store;

  const secrets = readSecretsObject();
  const records = (Array.isArray(secrets.accessTokens) ? secrets.accessTokens : [])
    .map(normalizeRecord)
    .filter((r: AccessTokenRecord | null): r is AccessTokenRecord => Boolean(r));
  const legacyToken = envToken || String(secrets.peerToken ?? '').trim();
  const legacyScopes = Array.isArray(secrets.legacyPeerTokenScopes)
    ? Array.from(new Set<AccessScope>(secrets.legacyPeerTokenScopes.filter(isAccessScope)))
    : [...LEGACY_TOKEN_SCOPES];
  const store: TokenStore = { records, legacyToken, legacyScopes };
  storeCache = { stamp, envToken, store };
  return store;
}

export function resetAccessTokenCache(): void {
  storeCache = null;
}

/** True when at least one credential (per-device token or the legacy shared token) can authenticate. */
export function hasAnyAccessCredential(): boolean {
  const store = loadStore();
  if (store.legacyToken && store.legacyScopes.length > 0) return true;
  return store.records.some((r) => !r.disabled && r.scopes.length > 0);
}

export function isLegacyPeerTokenActive(): boolean {
  const store = loadStore();
  return Boolean(store.legacyToken) && store.legacyScopes.length > 0;
}

export function listAccessTokens(): Array<Omit<AccessTokenRecord, 'hash'>> {
  return loadStore().records.map(({ hash: _hash, ...rest }) => rest);
}

// ------------------------------------------------------------
// Authentication
// ------------------------------------------------------------

export function extractBearerToken(req: IncomingMessage): string {
  const auth = String(req.headers?.authorization || '').trim();
  if (!auth.toLowerCase().startsWith('bearer ')) return '';
  return auth.slice(7).trim();
}

export function authenticateAccessToken(token: string): AccessIdentity | null {
  if (!token || token.length > 512) return null;
  const store = loadStore();
  const presented = hashAccessToken(token);

  const m = TOKEN_RE.exec(token);
  if (m) {
    const rec = store.records.find((r) => r.id === m[2]);
    // Always run one comparison so a missing id costs the same as a wrong secret.
    const matches = timingSafeHashEqual(presented, rec?.hash ?? hashAccessToken(''));
    if (rec && matches && !rec.disabled && rec.scopes.length > 0 && rec.format !== 'raw') {
      return identityFromRecord(rec);
    }
    if (rec) return null;
  } else if (RAW_TOKEN_RE.test(token)) {
    // Apple TV tokens issued before they moved into this store: compare against every raw-format hash.
    let found: AccessTokenRecord | null = null;
    for (const rec of store.records) {
      if (rec.format !== 'raw') continue;
      if (timingSafeHashEqual(presented, rec.hash) && !found) found = rec;
    }
    if (found) return !found.disabled && found.scopes.length > 0 ? identityFromRecord(found) : null;
  }

  if (store.legacyToken && store.legacyScopes.length > 0) {
    if (timingSafeHashEqual(presented, hashAccessToken(store.legacyToken))) {
      return {
        id: LEGACY_IDENTITY_ID,
        name: 'legacy shared peerToken',
        kind: 'legacy',
        scopes: new Set(store.legacyScopes),
        legacy: true,
        requireSignature: false,
      };
    }
  }
  return null;
}

const IDENTITY = Symbol.for('mediahub.accessIdentity');

/**
 * GET/HEAD media fetches where tvOS AVPlayer (HLS variant playlists, segments, WebVTT) and AsyncImage
 * cannot attach an Authorization header. Only these paths read a `?token=` query parameter, and only an
 * Apple TV token (origin `tv-pairing`) is accepted from it; every other credential must use the header.
 */
const QUERY_TOKEN_PREFIXES = ['/api/hub/tv/hls/', '/api/hub/file/', '/api/hub/sub/', '/api/hub/thumb/'];

/** The `?token=` value of a GET/HEAD media fetch, or '' when this request may not carry one. */
export function extractMediaQueryToken(req: IncomingMessage): string {
  if (!isReadMethod(req.method)) return '';
  const rawUrl = String((req as any).originalUrl ?? req.url ?? '');
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, 'http://mediahub.invalid');
  } catch {
    return '';
  }
  const p = normalizePath(parsed.pathname);
  if (!p || !QUERY_TOKEN_PREFIXES.some((pre) => p.startsWith(pre))) return '';
  const values = parsed.searchParams.getAll('token');
  return values.length === 1 ? values[0].trim() : '';
}

/** Authenticates the request's bearer token once and caches the result on the request object. */
export function resolveRequestIdentity(req: IncomingMessage): AccessIdentity | null {
  const cached = (req as any)[IDENTITY] as AccessIdentity | null | undefined;
  if (cached !== undefined) return cached;
  let identity: AccessIdentity | null = null;
  const bearer = extractBearerToken(req);
  if (bearer) {
    identity = authenticateAccessToken(bearer);
  } else {
    const queryToken = extractMediaQueryToken(req);
    const candidate = queryToken ? authenticateAccessToken(queryToken) : null;
    identity = candidate && candidate.origin === 'tv-pairing' ? candidate : null;
  }
  (req as any)[IDENTITY] = identity;
  return identity;
}

export function identityHasScope(identity: AccessIdentity | null, scope: AccessScope | null): boolean {
  return Boolean(identity && scope && identity.scopes.has(scope));
}

/** Short, non-secret label for logs and `requestedBy` fields. */
export function describeIdentity(identity: AccessIdentity): string {
  return identity.legacy ? LEGACY_IDENTITY_ID : `${identity.kind}:${identity.name}`;
}

// ------------------------------------------------------------
// Route -> scope mapping
// ------------------------------------------------------------

const PEER_REMOTE_PREFIX = '/api/hub/peer/remote';

function normalizePath(reqPath: string): string | null {
  let p = reqPath;
  try {
    p = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p || '/';
}

function isReadMethod(method: string | undefined): boolean {
  const m = String(method || 'GET').toUpperCase();
  return m === 'GET' || m === 'HEAD';
}

const PEER_SYNC_WRITES = new Set(['/progress', '/playback', '/sync', '/torrent-index', '/playlists']);

/** Scope needed for a /api/hub/peer/remote/* request; null means "no token may do this". */
export function requiredPeerRemoteScope(method: string | undefined, reqPath: string): AccessScope | null {
  const p = normalizePath(reqPath);
  if (!p || (p !== PEER_REMOTE_PREFIX && !p.startsWith(`${PEER_REMOTE_PREFIX}/`))) return null;
  if (isReadMethod(method)) return 'peer:read';
  if (String(method).toUpperCase() !== 'POST') return null;
  const sub = p.slice(PEER_REMOTE_PREFIX.length);
  if (sub === '/remove-files' || sub === '/forget-archived') return 'peer:remove';
  if (sub === '/download') return 'peer:download';
  if (PEER_SYNC_WRITES.has(sub)) return 'peer:sync';
  return null;
}

const CLIENT_PLAYBACK_WRITES = new Set([
  '/api/hub/library/progress',
  '/api/hub/library/watched',
  '/api/hub/watchlist/toggle',
  '/api/hub/ratings',
]);

/**
 * GET routes that are not part of the read-only client surface. /api/hub/tv/status carries the active
 * Apple TV pairing PIN and the paired-device list, so it is operator-only like pairing itself.
 */
const CLIENT_ADMIN_READ_PREFIXES = ['/torznab', '/api/hub/peer/removals', '/api/hub/peer/audit', '/api/hub/tv/status'];

/**
 * Scope needed for a request to the native-client API (everything that is neither an agent route
 * nor /api/hub/peer/remote/*). Anything not explicitly listed needs `client:admin`.
 */
export function requiredClientScope(method: string | undefined, reqPath: string): AccessScope {
  const p = normalizePath(reqPath);
  if (!p) return 'client:admin';
  if (isReadMethod(method)) {
    if (CLIENT_ADMIN_READ_PREFIXES.some((pre) => p === pre || p.startsWith(`${pre}/`))) return 'client:admin';
    return 'client:read';
  }
  // The Apple TV closes its own HLS remux session when the player is dismissed.
  if (String(method).toUpperCase() === 'DELETE' && /^\/api\/hub\/tv\/hls\/[^/]+$/.test(p)) return 'client:playback';
  if (String(method).toUpperCase() !== 'POST') return 'client:admin';
  // In-player OpenSubtitles fetch for the item being watched. Pairing (/api/hub/tv/pair/start) and
  // revoking TVs (DELETE /api/hub/tv/devices/:id) fall through to client:admin.
  if (/^\/api\/hub\/tv\/stream\/[^/]+\/subtitles\/auto$/.test(p)) return 'client:playback';
  if (CLIENT_PLAYBACK_WRITES.has(p)) return 'client:playback';
  // Additive list edits only; renaming or deleting a collection needs the admin scope.
  if (p === '/api/hub/collections' || /^\/api\/hub\/collections\/[^/]+\/items$/.test(p)) return 'client:playback';
  if (p.startsWith('/api/hub/download/')) return 'client:download';
  if (/^\/api\/hub\/downloads\/[^/]+\/(pause|resume)$/.test(p)) return 'client:download';
  return 'client:admin';
}

/** Download requests whose body targets the games library need `client:admin` (checked after body parsing). */
export function isGameDownloadRequest(method: string | undefined, reqPath: string, body: any): boolean {
  if (String(method).toUpperCase() !== 'POST') return false;
  const p = normalizePath(reqPath);
  if (!p || !p.startsWith('/api/hub/download/')) return false;
  return String(body?.mediaType ?? '').trim().toLowerCase() === 'game';
}

// ------------------------------------------------------------
// Signed requests: timestamp + nonce + HMAC over method, path and body (replay protection)
// ------------------------------------------------------------

export const SIGNATURE_HEADERS = {
  timestamp: 'x-mediahub-timestamp',
  nonce: 'x-mediahub-nonce',
  signature: 'x-mediahub-signature',
} as const;

export const SIGNATURE_MAX_SKEW_MS = 5 * 60_000;
const NONCE_CACHE_MAX = 50_000;
const EMPTY_BODY_SHA256 = crypto.createHash('sha256').update('').digest('hex');

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function computeSignature(token: string, method: string, pathWithQuery: string, timestamp: string, nonce: string, bodySha256: string): string {
  const canonical = ['MH1', method.toUpperCase(), pathWithQuery, timestamp, nonce, bodySha256].join('\n');
  return crypto.createHmac('sha256', token).update(canonical, 'utf8').digest('hex');
}

/** Headers an upgraded hub adds to every outbound peer request. */
export function signOutboundRequest(opts: {
  token: string;
  method: string;
  pathWithQuery: string;
  body?: string | Buffer | null;
  now?: number;
}): Record<string, string> {
  const timestamp = String(opts.now ?? Date.now());
  const nonce = crypto.randomBytes(16).toString('hex');
  const bodyHash = opts.body ? sha256Hex(opts.body) : EMPTY_BODY_SHA256;
  return {
    [SIGNATURE_HEADERS.timestamp]: timestamp,
    [SIGNATURE_HEADERS.nonce]: nonce,
    [SIGNATURE_HEADERS.signature]: `v1=${computeSignature(opts.token, opts.method, opts.pathWithQuery, timestamp, nonce, bodyHash)}`,
  };
}

const seenNonces = new Map<string, number>();

function rememberNonce(key: string, now: number): boolean {
  const prior = seenNonces.get(key);
  if (prior !== undefined && prior > now) return false;
  if (seenNonces.size >= NONCE_CACHE_MAX) {
    for (const [k, exp] of seenNonces) {
      if (exp <= now) seenNonces.delete(k);
    }
    // Still full: drop the oldest entries (insertion order) rather than refusing service.
    while (seenNonces.size >= NONCE_CACHE_MAX) {
      const oldest = seenNonces.keys().next().value;
      if (oldest === undefined) break;
      seenNonces.delete(oldest);
    }
  }
  seenNonces.set(key, now + 2 * SIGNATURE_MAX_SKEW_MS);
  return true;
}

export function resetNonceCacheForTests(): void {
  seenNonces.clear();
}

export type SignatureCheck = { ok: true; signed: boolean } | { ok: false; error: string };

/**
 * Verifies the optional request signature. A request without signature headers passes unless the
 * token demands signatures for this call (`required`). A request WITH signature headers must verify:
 * fresh timestamp, unused nonce, and an HMAC (keyed by the presented token) over method, path+query
 * and the SHA-256 of the body exactly as received.
 */
export function verifyRequestSignature(opts: {
  req: IncomingMessage;
  identity: AccessIdentity;
  pathWithQuery: string;
  bodySha256?: string;
  required: boolean;
  now?: number;
}): SignatureCheck {
  const headers = opts.req.headers || {};
  const timestamp = String(headers[SIGNATURE_HEADERS.timestamp] ?? '').trim();
  const nonce = String(headers[SIGNATURE_HEADERS.nonce] ?? '').trim();
  const signature = String(headers[SIGNATURE_HEADERS.signature] ?? '').trim();
  if (!timestamp && !nonce && !signature) {
    return opts.required ? { ok: false, error: 'This token requires signed requests (timestamp, nonce and HMAC headers)' } : { ok: true, signed: false };
  }
  const now = opts.now ?? Date.now();
  if (!/^\d{10,16}$/.test(timestamp) || !/^[0-9a-f]{16,64}$/i.test(nonce) || !/^v1=[0-9a-f]{64}$/i.test(signature)) {
    return { ok: false, error: 'Malformed request signature headers' };
  }
  if (Math.abs(now - Number(timestamp)) > SIGNATURE_MAX_SKEW_MS) {
    return { ok: false, error: 'Request signature timestamp is outside the allowed window (check both clocks)' };
  }
  const token = extractBearerToken(opts.req);
  const expected = computeSignature(
    token,
    String(opts.req.method || 'GET'),
    opts.pathWithQuery,
    timestamp,
    nonce,
    opts.bodySha256 || EMPTY_BODY_SHA256
  );
  if (!timingSafeHashEqual(signature.slice(3).toLowerCase(), expected)) {
    return { ok: false, error: 'Request signature does not match' };
  }
  if (!rememberNonce(`${opts.identity.id}:${nonce.toLowerCase()}`, now)) {
    return { ok: false, error: 'Request nonce was already used (replay rejected)' };
  }
  return { ok: true, signed: true };
}

// ------------------------------------------------------------
// Issuing, rotating and revoking (used by tokenCli.ts; the daemon picks changes up on the next request)
// ------------------------------------------------------------

function generateToken(kind: AccessTokenKind, id: string): string {
  return `mh${kind === 'device' ? 'd' : 'p'}_${id}_${crypto.randomBytes(32).toString('base64url')}`;
}

function findRecordIndex(list: any[], idOrName: string): number {
  const needle = idOrName.trim().toLowerCase();
  const byId = list.findIndex((r) => String(r?.id ?? '').toLowerCase() === needle);
  if (byId >= 0) return byId;
  const byName = list
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => String(r?.name ?? '').trim().toLowerCase() === needle);
  if (byName.length > 1) throw new Error(`More than one token is named "${idOrName}"; use the token id instead.`);
  return byName.length === 1 ? byName[0].i : -1;
}

export function issueAccessToken(opts: {
  name: string;
  kind: AccessTokenKind;
  scopes?: AccessScope[];
  requireSignature?: boolean;
  origin?: AccessTokenOrigin;
}): { token: string; record: Omit<AccessTokenRecord, 'hash'> } {
  const name = String(opts.name || '').trim().slice(0, 80);
  if (!name) throw new Error('A token needs a name (the device or hub it is for).');
  const scopes = Array.from(new Set(opts.scopes && opts.scopes.length > 0 ? opts.scopes : DEFAULT_SCOPES[opts.kind]));
  for (const s of scopes) {
    if (!isAccessScope(s)) throw new Error(`Unknown scope "${String(s)}".`);
  }
  const secrets = readSecretsObject();
  const list: any[] = Array.isArray(secrets.accessTokens) ? secrets.accessTokens : [];
  if (list.some((r) => String(r?.name ?? '').trim().toLowerCase() === name.toLowerCase())) {
    throw new Error(`A token named "${name}" already exists; rotate or revoke it instead.`);
  }
  let id = crypto.randomBytes(6).toString('hex');
  while (list.some((r) => r?.id === id)) id = crypto.randomBytes(6).toString('hex');
  const token = generateToken(opts.kind, id);
  const record: AccessTokenRecord = {
    id,
    name,
    kind: opts.kind,
    scopes,
    hash: hashAccessToken(token),
    createdAt: Date.now(),
    // Hubs sign every request; the Android app does not, so device tokens never require it.
    requireSignature: opts.kind === 'peer' ? opts.requireSignature !== false : false,
    ...(opts.origin ? { origin: opts.origin } : {}),
  };
  secrets.accessTokens = [...list, record];
  writeSecretsObject(secrets);
  const { hash: _hash, ...publicRecord } = record;
  return { token, record: publicRecord };
}

export function rotateAccessToken(idOrName: string): { token: string; record: Omit<AccessTokenRecord, 'hash'> } {
  const secrets = readSecretsObject();
  const list: any[] = Array.isArray(secrets.accessTokens) ? secrets.accessTokens : [];
  const idx = findRecordIndex(list, idOrName);
  const existing = idx >= 0 ? normalizeRecord(list[idx]) : null;
  if (!existing) throw new Error(`No token with id or name "${idOrName}".`);
  const token = generateToken(existing.kind, existing.id);
  // A rotated raw-format (pre-store Apple TV) token becomes a normal `mhd_` token.
  const { format: _format, ...rest } = existing;
  const record: AccessTokenRecord = { ...rest, hash: hashAccessToken(token), createdAt: Date.now(), disabled: false };
  list[idx] = record;
  secrets.accessTokens = list;
  writeSecretsObject(secrets);
  const { hash: _hash, ...publicRecord } = record;
  return { token, record: publicRecord };
}

export function revokeAccessToken(idOrName: string): Omit<AccessTokenRecord, 'hash'> {
  const secrets = readSecretsObject();
  const list: any[] = Array.isArray(secrets.accessTokens) ? secrets.accessTokens : [];
  const idx = findRecordIndex(list, idOrName);
  const existing = idx >= 0 ? normalizeRecord(list[idx]) : null;
  if (!existing) throw new Error(`No token with id or name "${idOrName}".`);
  list.splice(idx, 1);
  secrets.accessTokens = list;
  writeSecretsObject(secrets);
  const { hash: _hash, ...publicRecord } = existing;
  return publicRecord;
}

/**
 * The stored record (name, scopes, hash; never the token) so the SAME device token can be accepted by a
 * second hub: the Android app presents one token to both its primary and its failover hub.
 */
export function exportAccessTokenRecord(idOrName: string): AccessTokenRecord {
  const secrets = readSecretsObject();
  const list: any[] = Array.isArray(secrets.accessTokens) ? secrets.accessTokens : [];
  const idx = findRecordIndex(list, idOrName);
  const existing = idx >= 0 ? normalizeRecord(list[idx]) : null;
  if (!existing) throw new Error(`No token with id or name "${idOrName}".`);
  return existing;
}

export function importAccessTokenRecord(raw: unknown): Omit<AccessTokenRecord, 'hash'> {
  const record = normalizeRecord(raw);
  if (!record || record.scopes.length === 0) {
    throw new Error('Not a valid exported token record (needs id, hash and at least one known scope).');
  }
  const secrets = readSecretsObject();
  const list: any[] = Array.isArray(secrets.accessTokens) ? secrets.accessTokens : [];
  if (list.some((r) => String(r?.id ?? '').toLowerCase() === record.id)) {
    throw new Error(`A token with id ${record.id} already exists here; revoke it first to replace it.`);
  }
  if (list.some((r) => String(r?.name ?? '').trim().toLowerCase() === record.name.toLowerCase())) {
    throw new Error(`A token named "${record.name}" already exists here.`);
  }
  secrets.accessTokens = [...list, { ...record, createdAt: record.createdAt || Date.now() }];
  writeSecretsObject(secrets);
  const { hash: _hash, ...publicRecord } = record;
  return publicRecord;
}

/**
 * Moves an already-hashed token that predates the `mh?_` format into this store (used once per paired
 * Apple TV by tvPairing.ts). Only the SHA-256 hash is ever known here. Returns false when the id exists.
 */
export function adoptRawTokenHash(opts: {
  id: string;
  name: string;
  sha256Hex: string;
  scopes: AccessScope[];
  origin?: AccessTokenOrigin;
  createdAt?: number;
}): boolean {
  const id = String(opts.id || '').trim().toLowerCase();
  const hex = String(opts.sha256Hex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(id) || !/^[0-9a-f]{64}$/.test(hex)) throw new Error('Invalid raw token record.');
  const secrets = readSecretsObject();
  const list: any[] = Array.isArray(secrets.accessTokens) ? secrets.accessTokens : [];
  if (list.some((r) => String(r?.id ?? '').toLowerCase() === id)) return false;
  let name = String(opts.name || id).trim().slice(0, 80) || id;
  if (list.some((r) => String(r?.name ?? '').trim().toLowerCase() === name.toLowerCase())) name = `${name.slice(0, 66)} (${id})`;
  const record: AccessTokenRecord = {
    id,
    name,
    kind: 'device',
    scopes: Array.from(new Set(opts.scopes.filter(isAccessScope))),
    hash: `sha256:${hex}`,
    createdAt: Number(opts.createdAt) || Date.now(),
    requireSignature: false,
    format: 'raw',
    ...(opts.origin ? { origin: opts.origin } : {}),
  };
  secrets.accessTokens = [...list, record];
  writeSecretsObject(secrets);
  return true;
}

/** Removes the legacy shared `peerToken` from secrets.json. Returns false when there was none. */
export function retireLegacyPeerToken(): boolean {
  const secrets = readSecretsObject();
  if (!('peerToken' in secrets) || !String(secrets.peerToken ?? '').trim()) return false;
  delete secrets.peerToken;
  writeSecretsObject(secrets);
  return true;
}
