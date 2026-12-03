import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { Router, type Request, type Response } from 'express';
import type { StatementSync } from 'node:sqlite';
import {
  buildArchivedSnapshotFromItem,
  buildCanonicalKey,
  countPendingPeerRemovalRequests,
  ensureCanonicalKeys,
  findLocalIdByCanonicalKey,
  findPlayableLocalByCanonicalKey,
  getCanonicalKeyForLocalItem,
  getDb,
  getLibraryEpoch,
  getLibraryGenerationTag,
  getLocalTmdbMetaMap,
  getMediaById,
  getShowWatchStats,
  getStateTombstone,
  listArchivedMediaSnapshots,
  listChildren,
  listMediaByCategoriesPage,
  listPeerTombstones,
  listStateTombstones,
  listUserRatings,
  listWatchlist,
  markPeerTombstoneApplied,
  normalizeTitleKey,
  recordStateTombstone,
  setItemWatchedState,
  upsertArchivedMediaItem,
  upsertPeerTombstone,
  upsertPlaybackProgress,
  upsertUserRating,
  withTransaction,
  type ArchivedItemSnapshot,
  type PeerTombstoneRecord,
} from './db.js';
import {
  describeIdentity,
  identityHasScope,
  requiredPeerRemoteScope,
  resolveRequestIdentity,
  signOutboundRequest,
  type AccessIdentity,
} from './accessTokens.js';
import { readAuditTail } from './auditLog.js';
import { getPartCount, resolvePartProgress } from './audiobookParts.js';
import { exportCuratedPlaylistsForPeer, mergePeerCuratedPlaylists } from './curatedLists.js';
import { emitHubEvent } from './events.js';
import { isLocalRequest } from './locality.js';
import {
  canRemoveAcrossMeshByKey,
  forgetLocalArchivedItems,
  removeLocalMediaFiles,
  type LocalRemovalRequest,
  type LocalRemovalResult,
} from './mediaRemoval.js';
import { GAME_DOWNLOADS_ROOT, GAMES_ROOT, getDiskUsage, IS_WINDOWS, isPathInside, MEDIA_ROOT } from './platform.js';
import {
  approveRemovalRequest,
  describeRemovalRequests,
  normalizeDeletedAt,
  rejectRemovalRequest,
  submitIncomingRemoval,
  type RemovalMode,
} from './removalApprovals.js';
import { classifyGameFile, scanAllLibraries } from './scanner.js';
import { createIdleAbort, pipeToResponse, progressTap } from './streamUtil.js';
import { getTorrentClientsStatus, getUnifiedDownloads, queueTorrent } from './torrentClient.js';
import { exportTorrentIndexDelta, isAdultReleaseTitle, mergePeerTorrentIndexRows } from './torrentIndex.js';
import { getLocalLanIpv4s, getTvLanPort } from './tvPairing.js';
import { getPeerToken, getVault, THUMBS_DIR, type PeerNodeConfig } from './vault.js';
import { readZipEntryText } from './zip.js';

export { buildCanonicalKey };

export function getPeerTvLanUrl(peerName: string): string | null {
  return peerCache.get(peerName)?.tvLanUrl ?? null;
}

function getSelfTvLanUrl(): string | null {
  const ip = getLocalLanIpv4s()[0];
  return ip ? `http://${ip}:${getTvLanPort()}` : null;
}

export const STREAM_MIME_BY_EXT: Record<string, string> = {
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
  '.srt': 'application/x-subrip; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8',
  '.ssa': 'text/plain; charset=utf-8',
};

/** What a relayed peer response is expected to be: a library file, a subtitle track or a thumbnail. */
export type PeerRelayKind = 'file' | 'sub' | 'thumb';

const SUBTITLE_MIMES = new Set(['text/vtt', 'application/x-subrip', 'text/plain']);

/**
 * Content-Type for a byte stream relayed from a peer onto this hub's own origin, checked against the kind of
 * response the route expects. Files pass only media, image (not SVG), subtitle, PDF and EPUB types; subtitles
 * only subtitle types; thumbnails only raster images. Anything else (text/html, SVG, XML, script, or a type that
 * does not fit the route) becomes application/octet-stream, so a peer cannot get a page rendered on the hub
 * origin, where it could read the local session secret the SPA keeps in localStorage or have the desktop shell
 * attach it to its requests (SEC-10, SEC-8).
 */
export function safePeerContentType(raw: string | null | undefined, kind: PeerRelayKind = 'file'): string {
  const value = String(raw || '').trim();
  const mime = value.split(';')[0].trim().toLowerCase();
  if (!mime) return 'application/octet-stream';
  const rasterImage = /^image\/[\w.+-]+$/.test(mime) && !mime.includes('svg');
  if (kind === 'thumb') return rasterImage ? value : 'application/octet-stream';
  if (kind === 'sub') return SUBTITLE_MIMES.has(mime) ? value : 'application/octet-stream';
  if (/^(video|audio)\/[\w.+-]+$/.test(mime)) return value;
  if (rasterImage) return value;
  const known = new Set(Object.values(STREAM_MIME_BY_EXT).map((v) => v.split(';')[0].trim().toLowerCase()));
  if (known.has(mime) || mime === 'application/octet-stream') return value;
  return 'application/octet-stream';
}

/**
 * Headers for bytes relayed from a peer: the checked Content-Type, nosniff, and a CSP sandbox so that even a
 * response opened as a top-level page gets an opaque origin. PDFs are left without the sandbox because Chromium
 * (Chrome, Edge, WebView2) refuses to show a PDF under a CSP sandbox; the forced type already keeps them PDFs.
 */
export function setPeerRelayHeaders(
  res: { setHeader(name: string, value: string): unknown },
  upstreamContentType: string | null | undefined,
  kind: PeerRelayKind
): void {
  const contentType = safePeerContentType(upstreamContentType, kind);
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (contentType.split(';')[0].trim().toLowerCase() !== 'application/pdf') {
    res.setHeader('Content-Security-Policy', 'sandbox');
  }
}

export interface PeerRemoteItem {
  id: string;
  category: string;
  parentId: string | null;
  title: string;
  subtitle: string;
  year: string;
  overview: string;
  rating: number | null;
  genres: string[];
  cast: any[];
  seasonNum: number | null;
  episodeNum: number | null;
  tmdbId: number | null;
  parentTmdbId?: number | null;
  parentTitle?: string;
  parentYear?: string;
  poster: string | null;
  backdrop: string | null;
  sizeBytes: number;
  durationSec: number;
  videoCodec: string;
  videoRes: string;
  audioCodec: string;
  subtitles: Array<{ label: string; index: number; ext: string }>;
  fileName: string;
  relativePath: string;
  extra: Record<string, any>;
  addedAt: number;
  archivedAt?: number;
  filesRemoved?: boolean;
  positionSec: number;
  progressPct: number;
  completed: boolean;
  playCount: number;
  lastPlayedAt: number;
}

interface PeerCacheEntry {
  peer: PeerNodeConfig;
  online: boolean;
  lastCheckedAt: number;
  lastSuccessAt: number;
  lastSyncAt: number;
  error: string | null;
  nodeName: string;
  nodeLabel: string;
  os: string;
  version: string;
  tvLanUrl: string | null;
  diskAvailBytes: number;
  items: any[]; // hydrated with peer:<peerName>:<remoteId> ids
  rawByRemoteId: Map<string, PeerRemoteItem>;
  /** ETag of the catalog the items came from (PERF-3: sent back as If-None-Match). */
  etag: string;
  /** When the items were last downloaded in full (a 304 does not move it). */
  lastFullFetchAt: number;
}

export interface PullTransferJob {
  id: string;
  peerName: string;
  peerLabel: string;
  remoteId: string;
  title: string;
  destPath: string;
  status: 'queued' | 'downloading' | 'completed' | 'failed';
  bytesDone: number;
  totalBytes: number;
  pct: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

const peerCache = new Map<string, PeerCacheEntry>();
const pullJobs = new Map<string, PullTransferJob>();
let peerTableReady = false;
let lastRefreshKick = 0;

function ensurePeerTables(): void {
  if (peerTableReady) return;
  try {
    getDb().exec(`
      CREATE TABLE IF NOT EXISTS peer_progress (
        canonical_key TEXT PRIMARY KEY,
        position_sec INTEGER DEFAULT 0,
        duration_sec INTEGER DEFAULT 0,
        completed INTEGER DEFAULT 0,
        play_count INTEGER DEFAULT 0,
        last_played_at INTEGER NOT NULL,
        source_node TEXT DEFAULT ''
      );
    `);
    peerTableReady = true;
  } catch {
    // ignore if db not ready
  }
}

// PERF-3: hot-path statements are prepared once and reused instead of once per record or per item.
const statementCache = new Map<string, StatementSync>();
function cachedStmt(sql: string): StatementSync {
  let st = statementCache.get(sql);
  if (!st) {
    st = getDb().prepare(sql);
    statementCache.set(sql, st);
  }
  return st;
}

function getLocalPort(): number {
  return Number(process.env.PORT ?? 3100);
}

// ============================================================
// Auth & Route Guards
// ============================================================

export function isPeerRemoteRoutePath(reqPath: string): boolean {
  return reqPath === '/api/hub/peer/remote' || reqPath.startsWith('/api/hub/peer/remote/');
}

export function isTailscaleHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const hostOnly = hostHeader.trim().toLowerCase().replace(/:\d+$/, '');
  return hostOnly.endsWith('.ts.net');
}

/** True when the request carries a known per-device / per-peer token (or the legacy shared token). */
export function hasValidPeerBearerToken(req: Request): boolean {
  return resolveRequestIdentity(req) !== null;
}

/**
 * Guard for /api/hub/peer/remote/*: the bearer token must be known AND carry the scope this exact
 * method + route needs (see requiredPeerRemoteScope). Applies to local callers too.
 */
function requirePeerAuth(req: Request, res: Response, next: () => void): void {
  const identity = resolveRequestIdentity(req);
  if (!identity) {
    res.status(401).json({ error: 'Valid Peer-Mesh Bearer token required' });
    return;
  }
  const needed = requiredPeerRemoteScope(req.method, `${req.baseUrl}${req.path}`);
  if (!identityHasScope(identity, needed)) {
    res.status(403).json({ error: 'Token scope does not allow this route', requiredScope: needed });
    return;
  }
  next();
}

function requireLocalCaller(req: Request, res: Response, next: () => void): void {
  if (!isLocalRequest(req)) {
    res.status(403).json({ error: 'This route is only available on the hub itself' });
    return;
  }
  next();
}

/** How removal requests from this token are treated: applied, queued for approval, or not accepted. */
function removalModeForIdentity(identity: AccessIdentity): RemovalMode {
  if (identity.scopes.has('peer:remove:auto')) return 'auto';
  if (identity.scopes.has('peer:remove')) return 'queue';
  return 'ignore';
}

function numOrNull(val: unknown): number | null {
  if (val == null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function parsePeerItemId(id: string): { peerName: string; remoteId: string } | null {
  if (!id || !id.startsWith('peer:')) return null;
  const rest = id.slice(5);
  const idx = rest.indexOf(':');
  if (idx <= 0 || idx >= rest.length - 1) return null;
  return { peerName: rest.slice(0, idx), remoteId: rest.slice(idx + 1) };
}

function getPeerConfig(peerName: string): PeerNodeConfig | null {
  const target = peerName.trim().toLowerCase();
  return getVault().peers.find((p) => p.name.toLowerCase() === target) ?? null;
}

function getTokenForPeer(peer: PeerNodeConfig): string {
  return (peer.token || getPeerToken() || '').trim();
}

async function peerFetch(peer: PeerNodeConfig, reqPath: string, init: RequestInit = {}, timeoutMs = 10000): Promise<globalThis.Response> {
  const token = getTokenForPeer(peer);
  const headers = new Headers(init.headers ?? {});
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
    // State-changing calls carry a timestamp + nonce + HMAC over method, path and body: the receiving hub
    // rejects replays and tampered bodies. Hubs that predate signed requests ignore the extra headers.
    // Reads stay unsigned so a clock that is off by minutes cannot take streaming and catalogs down.
    const method = String(init.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      const body = typeof init.body === 'string' || Buffer.isBuffer(init.body) ? init.body : null;
      const signed = signOutboundRequest({ token, method, pathWithQuery: reqPath, body });
      for (const [name, value] of Object.entries(signed)) headers.set(name, value);
    }
  }
  const url = `${peer.url.replace(/\/+$/, '')}${reqPath}`;
  return fetch(url, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  });
}

// ============================================================
// Byte-Range File Streaming Helper (Shared by Local & Peer)
// ============================================================

export function streamLocalFileWithRange(req: Request, res: Response, targetPath: string): void {
  if (!targetPath || !fs.existsSync(targetPath)) {
    res.status(404).end();
    return;
  }
  const stat = fs.statSync(targetPath);
  if (!stat.isFile()) {
    res.status(404).end();
    return;
  }
  const ext = path.extname(targetPath).toLowerCase();
  const contentType = STREAM_MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const range = req.headers.range;

  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');

  // RFC 7233: a multi-range request (which we do not support) is ignored and the whole file is served with
  // 200; a last-byte-pos past the end is clamped to the last byte. A malformed single range still gets 416.
  const rangeSpec = range ? range.trim() : '';
  const m = rangeSpec ? /^bytes=(\d*)-(\d*)$/.exec(rangeSpec) : null;
  if ((rangeSpec && !m && !/^bytes=[^,]*,/i.test(rangeSpec)) || (m && m[1] === '' && m[2] === '')) {
    res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
    return;
  }
  if (m) {
    let start: number;
    let end: number;
    if (m[1] === '' && m[2] !== '') {
      const suffix = parseInt(m[2], 10);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
        return;
      }
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= stat.size || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    pipeToResponse(fs.createReadStream(targetPath, { start, end }), res);
  } else {
    res.setHeader('Content-Length', String(stat.size));
    pipeToResponse(fs.createReadStream(targetPath), res);
  }
}

// ============================================================
// Export Local Non-Adult Catalog & Sync State
// ============================================================

/** Largest catalog page a requester may ask for, and the page size this hub asks its peers for (COR-22). */
const MAX_CATALOG_PAGE_SIZE = 2000;
const CATALOG_PAGE_SIZE = 500;
/** Guards a requester against a peer whose cursor never ends. */
const MAX_CATALOG_PAGES = 1000;

/**
 * Exports the local non-adult catalog (COR-22). Without a limit it returns every item (what hubs that do not
 * page get); with one it returns that many items after the `afterId` cursor plus the cursor of the next page.
 * Parents (shows, albums) that sit on another page are still resolved for their children.
 */
function exportLocalCatalogForPeers(opts: { afterId?: string; limit?: number } = {}): {
  items: PeerRemoteItem[];
  nextCursor: string | null;
} {
  const allCats: Array<'movie' | 'tv_show' | 'tv_episode' | 'music_album' | 'music_track' | 'audiobook' | 'ebook' | 'game'> = [
    'movie', 'tv_show', 'tv_episode', 'music_album', 'music_track', 'audiobook', 'ebook', 'game',
  ];
  const limit = opts.limit && opts.limit > 0 ? Math.min(Math.floor(opts.limit), MAX_CATALOG_PAGE_SIZE) : 0;
  const rows = listMediaByCategoriesPage(allCats, opts.afterId || '', limit > 0 ? limit + 1 : 0).filter(
    (x): x is NonNullable<typeof x> => x != null
  );
  const hasMore = limit > 0 && rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  // Strictly SFW-only: adult release titles never leave this hub (the cursor still advances past them).
  const allItems = pageRows.filter((x) => !isAdultReleaseTitle(x.title) && !isAdultReleaseTitle(x.filePath || ''));
  const byId = new Map<string, any>();
  for (const it of allItems) byId.set(it.id, it);
  const parentOf = (parentId: string | null | undefined): any => {
    if (!parentId) return null;
    if (!byId.has(parentId)) {
      const p = getMediaById(parentId);
      byId.set(parentId, p && String(p.category) !== 'adult' ? p : null);
    }
    return byId.get(parentId) ?? null;
  };

  const rootNorm = path.resolve(MEDIA_ROOT);

  const items = allItems.map((it) => {
    const parent = parentOf(it.parentId);
    let relPath = '';
    if (it.filePath && !it.filesRemoved && !String(it.filePath).startsWith('virtual://') && !String(it.filePath).startsWith('archived://')) {
      const abs = path.resolve(it.filePath);
      if (
        (IS_WINDOWS ? abs.toLowerCase().startsWith(rootNorm.toLowerCase()) : abs.startsWith(rootNorm))
      ) {
        relPath = path.relative(rootNorm, abs).split(path.sep).join('/');
      } else {
        relPath = path.basename(abs);
      }
    }
    const subs =
      !it.filesRemoved && Array.isArray(it.subtitles)
        ? it.subtitles.map((s: any, idx: number) => ({
            label: String(s.label || `Sub ${idx + 1}`),
            index: idx,
            ext: path.extname(String(s.path || '.srt')).toLowerCase() || '.srt',
          }))
        : [];

    const safeExtra = { ...(it.extra || {}) };
    if (Array.isArray(safeExtra.files)) {
      safeExtra.fileCount = safeExtra.files.length;
      delete safeExtra.files;
    }

    return {
      id: it.id,
      category: it.category,
      parentId: it.parentId,
      title: it.title,
      subtitle: it.subtitle,
      year: it.year,
      overview: it.overview,
      rating: it.rating,
      genres: it.genres,
      cast: it.cast,
      seasonNum: it.seasonNum,
      episodeNum: it.episodeNum,
      tmdbId: it.tmdbId,
      parentTmdbId: parent?.tmdbId ?? null,
      parentTitle: parent?.title ?? '',
      parentYear: parent?.year ?? '',
      poster: it.poster,
      backdrop: it.backdrop,
      sizeBytes: it.filesRemoved ? 0 : it.sizeBytes,
      durationSec: it.durationSec,
      videoCodec: it.videoCodec,
      videoRes: it.videoRes,
      audioCodec: it.audioCodec,
      subtitles: subs,
      fileName: !it.filesRemoved && it.filePath && !String(it.filePath).startsWith('virtual://') ? path.basename(it.filePath) : '',
      relativePath: relPath,
      extra: safeExtra,
      addedAt: it.addedAt,
      archivedAt: Number(it.archivedAt ?? 0),
      filesRemoved: Boolean(it.filesRemoved),
      positionSec: it.positionSec,
      progressPct: it.progressPct,
      completed: it.completed,
      playCount: it.playCount,
      lastPlayedAt: it.lastPlayedAt,
    };
  });
  return { items, nextCursor: hasMore && pageRows.length > 0 ? String(pageRows[pageRows.length - 1].id) : null };
}

type PeerProgressRow = { position_sec: number; duration_sec: number; completed: number; play_count: number; last_played_at: number };

/** Every peer_progress row by canonical key, read with one query for a whole catalog (PERF-3). */
function loadPeerProgressMap(): Map<string, PeerProgressRow> {
  ensurePeerTables();
  const map = new Map<string, PeerProgressRow>();
  const rows = cachedStmt(
    `SELECT canonical_key, position_sec, duration_sec, completed, play_count, last_played_at FROM peer_progress`
  ).all() as any[];
  for (const r of rows) map.set(String(r.canonical_key), r);
  return map;
}

function hydratePeerRemoteItems(peer: PeerNodeConfig, raws: PeerRemoteItem[]): any[] {
  const progress = loadPeerProgressMap();
  return raws.map((r) => hydratePeerRemoteItem(peer, r, progress));
}

function hydratePeerRemoteItem(peer: PeerNodeConfig, raw: PeerRemoteItem, progress: Map<string, PeerProgressRow>): any {
  const port = getLocalPort();
  const base = `http://127.0.0.1:${port}`;
  const encodedPeer = encodeURIComponent(peer.name);
  const encodedId = encodeURIComponent(raw.id);

  const canonicalKey = buildCanonicalKey(raw);
  const localPeerProg = progress.get(canonicalKey);

  let pos = Number(raw.positionSec ?? 0);
  let dur = Number(raw.durationSec ?? 0);
  let completed = Boolean(raw.completed);
  let playCount = Number(raw.playCount ?? 0);
  let lastPlayedAt = Number(raw.lastPlayedAt ?? 0);

  if (localPeerProg && Number(localPeerProg.last_played_at ?? 0) > lastPlayedAt) {
    pos = Number(localPeerProg.position_sec ?? 0);
    dur = Number(localPeerProg.duration_sec || dur || 0);
    completed = Boolean(localPeerProg.completed);
    playCount = Math.max(playCount, Number(localPeerProg.play_count ?? 0));
    lastPlayedAt = Number(localPeerProg.last_played_at ?? 0);
  }

  const pct = completed ? 100 : dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;

  const rewriteThumb = (url: string | null): string | null => {
    if (!url) return null;
    if (url.startsWith('/api/hub/thumb/')) {
      const name = path.basename(url.slice('/api/hub/thumb/'.length));
      return `/api/hub/peer/thumb/${encodedPeer}/${encodeURIComponent(name)}`;
    }
    return url;
  };

  const filesRemoved = Boolean(raw.filesRemoved || Number(raw.archivedAt ?? 0) > 0);
  const streamUrl = filesRemoved ? '' : `${base}/api/hub/peer/stream/${encodedPeer}/${encodedId}`;
  const subtitleUrls = filesRemoved
    ? []
    : (raw.subtitles || []).map((s) => `${base}/api/hub/peer/sub/${encodedPeer}/${encodedId}/${s.index}`);
  const subtitles = filesRemoved
    ? []
    : (raw.subtitles || []).map((s, i) => ({
        label: s.label,
        path: subtitleUrls[i],
      }));

  return {
    id: `peer:${peer.name}:${raw.id}`,
    category: raw.category,
    parentId: raw.parentId ? `peer:${peer.name}:${raw.parentId}` : null,
    title: raw.title,
    subtitle: raw.subtitle,
    year: raw.year,
    overview: raw.overview,
    rating: raw.rating,
    genres: raw.genres || [],
    cast: raw.cast || [],
    seasonNum: raw.seasonNum,
    episodeNum: raw.episodeNum,
    tmdbId: raw.tmdbId,
    poster: rewriteThumb(raw.poster),
    backdrop: rewriteThumb(raw.backdrop),
    filePath: streamUrl,
    streamUrl,
    subtitleUrls,
    sizeBytes: filesRemoved ? 0 : Number(raw.sizeBytes ?? 0),
    durationSec: dur,
    videoCodec: raw.videoCodec || '',
    videoRes: raw.videoRes || '',
    audioCodec: raw.audioCodec || '',
    subtitles,
    extra: {
      ...(raw.extra || {}),
      remoteFileName: raw.fileName,
      remoteRelativePath: raw.relativePath,
      parentTmdbId: raw.parentTmdbId ?? null,
      parentTitle: raw.parentTitle ?? '',
      parentYear: raw.parentYear ?? '',
      canonicalKey,
    },
    addedAt: Number(raw.addedAt ?? 0),
    archivedAt: Number(raw.archivedAt ?? 0),
    filesRemoved,
    positionSec: pos,
    progressPct: pct,
    completed,
    playCount,
    lastPlayedAt,
    isRemote: !filesRemoved,
    remoteId: raw.id,
    sourceNode: peer.name,
    sourceLabel: peer.label,
    availableOn: filesRemoved ? [] : [peer.label],
    availableOnNodes: filesRemoved
      ? []
      : [
          {
            nodeName: peer.name,
            label: peer.label,
            isLocal: false,
            sizeBytes: Number(raw.sizeBytes ?? 0),
            itemId: `peer:${peer.name}:${raw.id}`,
          },
        ],
  };
}

// ============================================================
// Background Peer Catalog Refresh & CRDT State Sync
// ============================================================

/** A cached catalog is re-validated with If-None-Match; it is downloaded in full at least this often. */
const CATALOG_FULL_REFRESH_MS = 30 * 60_000;
const catalogRefreshInFlight = new Map<string, Promise<PeerCacheEntry>>();

/** Refreshes one peer's cached catalog; concurrent calls for the same peer share one request (PERF-3). */
export function refreshPeerCatalog(peer: PeerNodeConfig): Promise<PeerCacheEntry> {
  const running = catalogRefreshInFlight.get(peer.name);
  if (running) return running;
  const p = fetchPeerCatalog(peer).finally(() => catalogRefreshInFlight.delete(peer.name));
  catalogRefreshInFlight.set(peer.name, p);
  return p;
}

async function fetchPeerCatalog(peer: PeerNodeConfig): Promise<PeerCacheEntry> {
  const prev = peerCache.get(peer.name);
  try {
    const now = Date.now();
    const canRevalidate = Boolean(prev && prev.online && prev.etag && now - prev.lastFullFetchAt < CATALOG_FULL_REFRESH_MS);
    const headers: Record<string, string> = {};
    if (canRevalidate) headers['If-None-Match'] = prev!.etag;
    const catalogPath = `/api/hub/peer/remote/catalog?limit=${CATALOG_PAGE_SIZE}`;
    const resp = await peerFetch(peer, catalogPath, { method: 'GET', headers }, 8000);
    if (resp.status === 304 && prev && canRevalidate) {
      await discardBody(resp);
      // Unchanged on the peer: keep its items, but re-apply local peer_progress (it may have moved here).
      const entry: PeerCacheEntry = {
        ...prev,
        peer,
        online: true,
        lastCheckedAt: now,
        lastSuccessAt: now,
        error: null,
        items: hydratePeerRemoteItems(peer, Array.from(prev.rawByRemoteId.values())),
      };
      peerCache.set(peer.name, entry);
      markPeerCacheChanged();
      return entry;
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = (await resp.json()) as any;
    let etag = String(resp.headers.get('etag') || '');
    const rawItems: PeerRemoteItem[] = Array.isArray(data.items) ? [...data.items] : [];
    // COR-22: follow nextCursor until the whole catalog is here (a hub that does not page sends no cursor).
    let cursor: string | null = typeof data.nextCursor === 'string' && data.nextCursor ? data.nextCursor : null;
    for (let page = 1; cursor && page < MAX_CATALOG_PAGES; page++) {
      const next = await peerFetch(peer, `${catalogPath}&after=${encodeURIComponent(cursor)}`, { method: 'GET' }, 8000);
      if (!next.ok) {
        await discardBody(next);
        throw new Error(`HTTP ${next.status}`);
      }
      // The catalog changed while paging: keep what arrived, but do not revalidate against this tag next time.
      if (String(next.headers.get('etag') || '') !== etag) etag = '';
      const pageData = (await next.json()) as any;
      const pageItems: PeerRemoteItem[] = Array.isArray(pageData.items) ? pageData.items : [];
      rawItems.push(...pageItems);
      const nextCursor = typeof pageData.nextCursor === 'string' && pageData.nextCursor ? pageData.nextCursor : null;
      // A page may be empty when the sender filtered every row on it; only a repeated cursor ends the walk early.
      cursor = nextCursor && nextCursor !== cursor ? nextCursor : null;
    }
    const rawMap = new Map<string, PeerRemoteItem>();
    for (const r of rawItems) rawMap.set(r.id, r);
    const hydrated = hydratePeerRemoteItems(peer, Array.from(rawMap.values()));

    const entry: PeerCacheEntry = {
      peer,
      online: true,
      lastCheckedAt: now,
      lastSuccessAt: now,
      lastSyncAt: prev?.lastSyncAt ?? 0,
      error: null,
      nodeName: String(data.nodeName || peer.name),
      nodeLabel: String(data.nodeLabel || peer.label),
      os: String(data.os || ''),
      version: String(data.version || ''),
      tvLanUrl: typeof data.tvLanUrl === 'string' && data.tvLanUrl.trim() ? data.tvLanUrl.trim() : prev?.tvLanUrl ?? null,
      diskAvailBytes: Number(data.diskAvailBytes ?? 0),
      items: hydrated,
      rawByRemoteId: rawMap,
      etag,
      lastFullFetchAt: now,
    };
    peerCache.set(peer.name, entry);
    markPeerCacheChanged();
    return entry;
  } catch (err: any) {
    const entry: PeerCacheEntry = {
      peer,
      online: false,
      lastCheckedAt: Date.now(),
      lastSuccessAt: prev?.lastSuccessAt ?? 0,
      lastSyncAt: prev?.lastSyncAt ?? 0,
      error: String(err?.message || 'Peer unreachable'),
      nodeName: prev?.nodeName || peer.name,
      nodeLabel: prev?.nodeLabel || peer.label,
      os: prev?.os || '',
      version: prev?.version || '',
      tvLanUrl: prev?.tvLanUrl ?? null,
      diskAvailBytes: prev?.diskAvailBytes ?? 0,
      items: prev?.items ?? [],
      rawByRemoteId: prev?.rawByRemoteId ?? new Map(),
      etag: '',
      lastFullFetchAt: prev?.lastFullFetchAt ?? 0,
    };
    peerCache.set(peer.name, entry);
    markPeerCacheChanged();
    return entry;
  }
}

export async function refreshAllPeersCatalog(): Promise<void> {
  const peers = getVault().peers;
  if (peers.length === 0) return;
  await Promise.all(peers.map((p) => refreshPeerCatalog(p)));
}

function maybeKickBackgroundRefresh(): void {
  const now = Date.now();
  if (now - lastRefreshKick < 25_000) return;
  lastRefreshKick = now;
  refreshAllPeersCatalog().catch(() => {});
}

// --- CRDT-style Watch Progress, Watchlist & Ratings Sync ---

interface SyncPlaybackRecord {
  canonicalKey: string;
  positionSec: number;
  durationSec: number;
  completed: boolean;
  playCount: number;
  lastPlayedAt: number;
}

function buildLocalSyncPayload() {
  ensurePeerTables();
  const db = getDb();
  const playbackMap = new Map<string, SyncPlaybackRecord>();

  // 1. Local media items with playback_state (excluding adult), keyed by the stored canonical_key (PERF-17)
  ensureCanonicalKeys();
  const localRows = db
    .prepare(
      `SELECT m.canonical_key, p.position_sec, p.duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       INNER JOIN playback_state p ON p.item_id = m.id
       WHERE m.category != 'adult' AND m.canonical_key IS NOT NULL`
    )
    .all() as any[];

  for (const r of localRows) {
    const key = String(r.canonical_key);
    const rec: SyncPlaybackRecord = {
      canonicalKey: key,
      positionSec: Number(r.position_sec ?? 0),
      durationSec: Number(r.duration_sec ?? 0),
      completed: Boolean(r.completed),
      playCount: Number(r.play_count ?? 0),
      lastPlayedAt: Number(r.last_played_at ?? 0),
    };
    const existing = playbackMap.get(key);
    if (!existing || rec.lastPlayedAt > existing.lastPlayedAt) {
      playbackMap.set(key, rec);
    }
  }

  // 2. Canonical peer_progress entries (e.g., from watching remote items)
  const peerProgRows = db.prepare(`SELECT * FROM peer_progress`).all() as any[];
  for (const r of peerProgRows) {
    const key = String(r.canonical_key);
    const rec: SyncPlaybackRecord = {
      canonicalKey: key,
      positionSec: Number(r.position_sec ?? 0),
      durationSec: Number(r.duration_sec ?? 0),
      completed: Boolean(r.completed),
      playCount: Number(r.play_count ?? 0),
      lastPlayedAt: Number(r.last_played_at ?? 0),
    };
    const existing = playbackMap.get(key);
    if (!existing || rec.lastPlayedAt > existing.lastPlayedAt) {
      playbackMap.set(key, rec);
    }
  }

  // 3. Watchlist & User Ratings (non-adult), plus their deletions (COR-11) so a removed entry or cleared
  // rating is not brought back by a peer that still has it
  const watchlist = listWatchlist().filter((w) => w.mediaType !== 'adult');
  const ratings = listUserRatings(0).filter((r) => r.mediaType !== 'adult');
  const watchlistTombstones = listStateTombstones('watchlist');
  const ratingTombstones = listStateTombstones('rating');

  // 4. Watched-Archived Library Snapshots & Deletion Tombstones (strictly non-adult). COR-41: all of them, not
  // the newest 400, so a peer that was offline through many removals still converges. Delta sync sends only
  // what the other hub has not confirmed and batching keeps each request under the body limit.
  const archivedItems = listArchivedMediaSnapshots(0);
  const tombstones = listPeerTombstones(0).filter((t) => canRemoveAcrossMeshByKey(t.category));

  return {
    nodeName: getVault().nodeName,
    nodeLabel: getVault().nodeLabel,
    playback: Array.from(playbackMap.values()),
    watchlist,
    watchlistTombstones,
    ratings,
    ratingTombstones,
    archivedItems,
    tombstones,
  };
}

/** Who sent a sync payload and what their removal requests are allowed to do. */
interface SyncSenderContext {
  /** Token id, or "peer-pull:<name>" for a response pulled from a configured peer. */
  identity: string;
  identityLabel: string;
  removalMode: RemovalMode;
}

const MAX_TOMBSTONES_PER_SYNC = 1000;
/** Watchlist / rating deletion tombstones merged from one sync body at most (COR-11). */
const MAX_STATE_TOMBSTONES_PER_SYNC = 5000;

/** canonicalKey -> local (non-adult) media item id; an indexed lookup on media_items.canonical_key (PERF-17). */
type LocalCanonicalLookup = (canonicalKey: string) => string | null;

const lookupLocalByCanonicalKey: LocalCanonicalLookup = (key) => findLocalIdByCanonicalKey(key);

/** Last-Write-Wins merge of incoming playback records into peer_progress and matching local items. */
function mergePlaybackRecords(records: unknown, fromNode: string, localByCanonical: LocalCanonicalLookup): number {
  ensurePeerTables();
  const list = Array.isArray(records) ? (records as any[]) : [];
  if (list.length === 0) return 0;
  return withTransaction(() => mergePlaybackRecordsInTx(list, fromNode, localByCanonical));
}

function mergePlaybackRecordsInTx(list: any[], fromNode: string, localByCanonical: LocalCanonicalLookup): number {
  let merged = 0;
  for (const rec of list) {
    const key = String(rec?.canonicalKey || '').trim();
    const ts = Number(rec?.lastPlayedAt ?? 0);
    if (!key || ts <= 0) continue;

    const curPeer = cachedStmt(`SELECT last_played_at FROM peer_progress WHERE canonical_key = ?`).get(key) as
      | { last_played_at?: number }
      | undefined;

    if (!curPeer || ts > Number(curPeer.last_played_at ?? 0)) {
      cachedStmt(
        `INSERT INTO peer_progress (canonical_key, position_sec, duration_sec, completed, play_count, last_played_at, source_node)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(canonical_key) DO UPDATE SET
           position_sec = excluded.position_sec,
           duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE peer_progress.duration_sec END,
           completed = excluded.completed,
           play_count = MAX(peer_progress.play_count, excluded.play_count),
           last_played_at = excluded.last_played_at,
           source_node = excluded.source_node`
      ).run(
        key,
        Math.max(0, Math.floor(Number(rec.positionSec ?? 0))),
        Math.max(0, Math.floor(Number(rec.durationSec ?? 0))),
        rec.completed ? 1 : 0,
        Math.max(0, Math.floor(Number(rec.playCount ?? 1))),
        ts,
        fromNode
      );
      merged++;
    }

    const localId = localByCanonical(key);
    if (!localId) continue;
    const cur = cachedStmt(`SELECT last_played_at FROM playback_state WHERE item_id = ?`).get(localId) as
      | { last_played_at?: number }
      | undefined;
    if (ts > Number(cur?.last_played_at ?? 0)) {
      cachedStmt(
        `INSERT INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           position_sec = excluded.position_sec,
           duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE playback_state.duration_sec END,
           completed = excluded.completed,
           play_count = MAX(playback_state.play_count, excluded.play_count),
           last_played_at = excluded.last_played_at`
      ).run(
        localId,
        Math.max(0, Math.floor(Number(rec.positionSec ?? 0))),
        Math.max(0, Math.floor(Number(rec.durationSec ?? 0))),
        rec.completed ? 1 : 0,
        Math.max(1, Math.floor(Number(rec.playCount ?? 1))),
        ts
      );
    }
  }
  return merged;
}

async function applyIncomingSyncPayload(payload: any, fromNode: string, sender: SyncSenderContext): Promise<{
  playbackMerged: number;
  watchlistMerged: number;
  ratingsMerged: number;
  tombstonesApplied: number;
  tombstonesQueued: number;
  archivedMerged: number;
}> {
  ensurePeerTables();
  const db = getDb();
  let playbackMerged = 0;
  let watchlistMerged = 0;
  let ratingsMerged = 0;
  let tombstonesApplied = 0;
  let tombstonesQueued = 0;
  let archivedMerged = 0;

  // 1. Merge playback records (Last-Write-Wins on lastPlayedAt)
  playbackMerged = mergePlaybackRecords(payload?.playback, fromNode, lookupLocalByCanonicalKey);

  // 2. Merge watchlist and 3. user ratings, in one transaction (PERF-3). Deletions travel as tombstones
  // (COR-11): the newer of an entry's addedAt / updatedAt and its deletedAt wins, on both sides.
  withTransaction(() => {
    const stateTombstones = (raw: unknown): Array<{ key: string; deletedAt: number }> => {
      const out: Array<{ key: string; deletedAt: number }> = [];
      for (const t of Array.isArray(raw) ? raw.slice(0, MAX_STATE_TOMBSTONES_PER_SYNC) : []) {
        const key = String((t as any)?.key || '').trim();
        // Clamped to our clock; an implausibly future deletion is not believed at all
        const when = normalizeDeletedAt((t as any)?.deletedAt);
        if (key && when) out.push({ key, deletedAt: when.effective });
      }
      return out;
    };

    for (const t of stateTombstones(payload?.watchlistTombstones)) {
      recordStateTombstone('watchlist', t.key, t.deletedAt);
      const row = db.prepare(`SELECT added_at FROM watchlist WHERE key = ?`).get(t.key) as { added_at?: number } | undefined;
      if (row && Number(row.added_at ?? 0) <= t.deletedAt) {
        db.prepare(`DELETE FROM watchlist WHERE key = ?`).run(t.key);
        watchlistMerged++;
      }
    }

    for (const w of Array.isArray(payload?.watchlist) ? payload.watchlist : []) {
      const key = String(w?.key || '').trim();
      const title = String(w?.title || '').trim();
      if (!key || !title || w.mediaType === 'adult') continue;
      const deletedAt = getStateTombstone('watchlist', key);
      if (deletedAt > 0 && Number(w.addedAt || 0) <= deletedAt) continue;
      const exists = db.prepare(`SELECT 1 FROM watchlist WHERE key = ?`).get(key);
      if (!exists) {
        const { key: _k, mediaType, title: _t, subtitle, year, poster, backdrop, rating, addedAt, ...rest } = w;
        db.prepare(
          `INSERT OR IGNORE INTO watchlist (key, media_type, title, subtitle, year, poster_url, backdrop_url, rating, payload_json, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          key,
          String(mediaType || 'movie'),
          title,
          String(subtitle || ''),
          String(year || ''),
          poster ?? null,
          backdrop ?? null,
          rating ?? null,
          JSON.stringify(rest || {}),
          Number(addedAt || Date.now())
        );
        watchlistMerged++;
      }
    }

    // 3. Merge user ratings (Last-Write-Wins on updatedAt; a cleared rating is a tombstone)
    for (const t of stateTombstones(payload?.ratingTombstones)) {
      recordStateTombstone('rating', t.key, t.deletedAt);
      const row = db.prepare(`SELECT updated_at FROM user_ratings WHERE key = ?`).get(t.key) as { updated_at?: number } | undefined;
      if (row && Number(row.updated_at ?? 0) <= t.deletedAt) {
        db.prepare(`DELETE FROM user_ratings WHERE key = ?`).run(t.key);
        ratingsMerged++;
      }
    }

    for (const r of Array.isArray(payload?.ratings) ? payload.ratings : []) {
      const key = String(r?.key || '').trim();
      const title = String(r?.title || '').trim();
      const stars = Number(r?.stars ?? 0);
      const updatedAt = Number(r?.updatedAt ?? 0);
      if (!key || !title || stars <= 0 || r.mediaType === 'adult') continue;
      const clearedAt = getStateTombstone('rating', key);
      if (clearedAt > 0 && updatedAt <= clearedAt) continue;
      const cur = db.prepare(`SELECT updated_at FROM user_ratings WHERE key = ?`).get(key) as { updated_at?: number } | undefined;
      if (!cur || updatedAt > Number(cur.updated_at ?? 0)) {
        upsertUserRating({
          key,
          mediaType: String(r.mediaType || 'movie'),
          title,
          stars,
          note: typeof r.note === 'string' ? r.note : '',
        });
        db.prepare(`UPDATE user_ratings SET updated_at = ? WHERE key = ?`).run(updatedAt || Date.now(), key);
        ratingsMerged++;
      }
    }
  });

  // 4. File-removal tombstones. They never trash anything by themselves: each one becomes a removal request
  // that waits for local approval (unless the sender is explicitly trusted with unattended removals).
  // deletedAt is clamped to our own clock and doubles as the "leave newer files alone" guard.
  const incomingTombstones = sender.removalMode === 'ignore' || !Array.isArray(payload?.tombstones) ? [] : payload.tombstones;
  for (const t of incomingTombstones.slice(0, MAX_TOMBSTONES_PER_SYNC)) {
    const key = String(t?.canonicalKey || '').trim();
    const category = String(t?.category || '').trim();
    const when = normalizeDeletedAt(t?.deletedAt);
    if (!key || !category || category === 'adult' || !when) continue;
    // COR-10: a key tombstone for music, books, games etc. could name unrelated items here; older hubs still
    // send them, so they are dropped on arrival.
    if (!canRemoveAcrossMeshByKey(category)) continue;

    const existing = db
      .prepare(`SELECT deleted_at, applied_locally_at FROM peer_tombstones WHERE canonical_key = ?`)
      .get(key) as { deleted_at?: number; applied_locally_at?: number } | undefined;

    const tomb: PeerTombstoneRecord = {
      canonicalKey: key,
      category,
      tmdbId: numOrNull(t.tmdbId),
      parentTmdbId: numOrNull(t.parentTmdbId),
      title: String(t.title || ''),
      year: String(t.year || ''),
      seasonNum: numOrNull(t.seasonNum),
      episodeNum: numOrNull(t.episodeNum),
      keepWatched: t.keepWatched !== false,
      deletedAt: when.effective,
      requestedBy: sender.identityLabel,
      appliedLocallyAt: Number(existing?.applied_locally_at ?? 0),
    };
    upsertPeerTombstone(tomb);

    if (!existing || when.marker > Number(existing.applied_locally_at ?? 0)) {
      const sub = await submitIncomingRemoval({
        kind: 'tombstone',
        identity: sender.identity,
        identityLabel: sender.identityLabel,
        mode: sender.removalMode,
        candidates: [
          {
            canonicalKey: key,
            category,
            tmdbId: tomb.tmdbId,
            parentTmdbId: tomb.parentTmdbId,
            title: tomb.title,
            year: tomb.year,
            seasonNum: tomb.seasonNum,
            episodeNum: tomb.episodeNum,
            keepWatched: tomb.keepWatched,
          },
        ],
        deletedAt: when.effective,
      });
      // A full approval queue is retried on the next sync cycle; everything else is now handled.
      if (sub.outcome === 'queue_full') continue;
      markPeerTombstoneApplied(key, when.marker);
      const rem = sub.result;
      if (sub.outcome === 'queued') {
        tombstonesQueued++;
      } else if (rem.trashedPaths.length > 0 || rem.archivedCount > 0 || rem.removedCount > 0) {
        tombstonesApplied++;
        emitHubEvent('library', {
          action: 'peer_tombstone_applied',
          canonicalKey: key,
          title: tomb.title,
          freedBytes: rem.freedBytes,
          fromNode,
        });
      }
    }
  }

  // 5. Merge watched-archived library snapshots so both peers keep identical watched libraries
  withTransaction(() => {
    for (const snap of Array.isArray(payload?.archivedItems) ? payload.archivedItems : []) {
      if (!snap || !snap.canonicalKey || snap.category === 'adult') continue;
      const up = upsertArchivedMediaItem(snap as ArchivedItemSnapshot, `peer-sync:${fromNode}`);
      if (up) archivedMerged++;
    }
  });

  return { playbackMerged, watchlistMerged, ratingsMerged, tombstonesApplied, tombstonesQueued, archivedMerged };
}

export async function syncSharedIndexesWithPeers(): Promise<{
  syncedPeers: number;
  torrentRowsMerged: number;
  playlistsMerged: number;
  playlistsDeleted: number;
}> {
  const peers = getVault().peers;
  if (peers.length === 0) {
    return { syncedPeers: 0, torrentRowsMerged: 0, playlistsMerged: 0, playlistsDeleted: 0 };
  }
  const db = getDb();
  const getKv = (k: string): string | null => {
    try {
      const r = db.prepare(`SELECT value FROM kv_meta WHERE key = ?`).get(k) as { value?: string } | undefined;
      return r?.value ?? null;
    } catch {
      return null;
    }
  };
  const setKv = (k: string, v: string) => {
    try {
      db.prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)`).run(k, v);
    } catch {}
  };

  let syncedPeers = 0;
  let torrentRowsMerged = 0;
  let playlistsMerged = 0;
  let playlistsDeleted = 0;

  await Promise.all(
    peers.map(async (peer) => {
      let peerOk = false;
      try {
        // 1. Chunked delta pull of shared SFW torrent_index (prevents duplicate upstream syncs!)
        const cursorKey = `peer_torrent_index_cursor:${peer.name}`;
        let since = 0;
        let afterId = 0;
        try {
          const parsed = JSON.parse(getKv(cursorKey) || '{}');
          since = Math.max(0, Number(parsed.since ?? 0) || 0);
          afterId = Math.max(0, Number(parsed.afterId ?? 0) || 0);
        } catch {}

        // If our local index was cleared/empty, reset cursor to catch up completely from peer
        const localCount = Number((db.prepare(`SELECT COUNT(*) AS c FROM torrent_index`).get() as { c: number })?.c ?? 0);
        if (localCount === 0 && (since > 0 || afterId > 0)) {
          since = 0;
          afterId = 0;
        }

        for (let page = 0; page < 30; page++) {
          const resp = await peerFetch(
            peer,
            `/api/hub/peer/remote/torrent-index?since=${since}&afterId=${afterId}&limit=500`,
            { method: 'GET' },
            15000
          );
          if (!resp.ok) break;
          peerOk = true;
          const data = (await resp.json()) as any;
          const rows = Array.isArray(data.rows) ? data.rows : [];
          const peerLastSyncedAt = Number(data.lastSyncedAt ?? 0);
          if (rows.length > 0 || peerLastSyncedAt > 0) {
            const m = mergePeerTorrentIndexRows(rows, peerLastSyncedAt);
            torrentRowsMerged += m.upserted;
          }
          since = Number(data.nextSince ?? since);
          afterId = Number(data.nextAfterId ?? afterId);
          setKv(cursorKey, JSON.stringify({ since, afterId }));
          if (!data.hasMore || rows.length === 0) break;
        }
      } catch {
        // peer offline or older peer without /remote/torrent-index
      }

      try {
        // 2. Pull shared curated playlists & deletion tombstones (LWW by lastSyncedAt)
        const plCursorKey = `peer_playlists_cursor:${peer.name}`;
        const plSince = Math.max(0, Number(getKv(plCursorKey) ?? 0) || 0);
        const resp = await peerFetch(peer, `/api/hub/peer/remote/playlists?since=${plSince}`, { method: 'GET' }, 15000);
        if (resp.ok) {
          peerOk = true;
          const data = (await resp.json()) as any;
          const m = mergePeerCuratedPlaylists(data, peer.name);
          playlistsMerged += m.playlistsMerged;
          playlistsDeleted += m.playlistsDeleted;
          const maxTs = (Array.isArray(data.playlists) ? data.playlists : []).reduce(
            (acc: number, p: any) => Math.max(acc, Number(p.lastSyncedAt ?? 0), Number(p.createdAt ?? 0)),
            plSince
          );
          if (maxTs > plSince) setKv(plCursorKey, String(maxTs));
        }
      } catch {
        // peer offline or older peer without /remote/playlists
      }

      if (peerOk) syncedPeers++;
    })
  );

  return { syncedPeers, torrentRowsMerged, playlistsMerged, playlistsDeleted };
}

export async function pushSharedIndexesToPeers(opts: {
  since?: number;
  includeTorrentIndex?: boolean;
  includePlaylists?: boolean;
} = {}): Promise<{ pushedPeers: number; rowsPushed: number }> {
  const peers = getVault().peers;
  if (peers.length === 0) return { pushedPeers: 0, rowsPushed: 0 };

  const includeTorrentIndex = opts.includeTorrentIndex !== false;
  const includePlaylists = opts.includePlaylists !== false;
  const since = Math.max(0, Math.floor(Number(opts.since ?? 0) || 0));

  const chunks: Array<{ rows: any[]; lastSyncedAt: number }> = [];
  if (includeTorrentIndex) {
    let curSince = since;
    let curAfterId = 0;
    for (let p = 0; p < 15; p++) {
      const delta = exportTorrentIndexDelta({ since: curSince, afterId: curAfterId, limit: 500 });
      if (delta.rows.length > 0) {
        chunks.push({ rows: delta.rows, lastSyncedAt: delta.lastSyncedAt });
      }
      curSince = delta.nextSince;
      curAfterId = delta.nextAfterId;
      if (!delta.hasMore || delta.rows.length === 0) break;
    }
  }

  const playlistPayload = includePlaylists
    ? { nodeName: getVault().nodeName, ...exportCuratedPlaylistsForPeer(0) }
    : null;

  let pushedPeers = 0;
  let rowsPushed = 0;

  await Promise.all(
    peers.map(async (peer) => {
      let ok = false;
      try {
        for (const ch of chunks) {
          const r = await peerFetch(
            peer,
            '/api/hub/peer/remote/torrent-index',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(ch),
            },
            15000
          );
          if (r.ok) {
            ok = true;
            rowsPushed += ch.rows.length;
          } else {
            break;
          }
        }
        if (playlistPayload && (playlistPayload.playlists.length > 0 || playlistPayload.tombstones.length > 0)) {
          const r = await peerFetch(
            peer,
            '/api/hub/peer/remote/playlists',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(playlistPayload),
            },
            15000
          );
          if (r.ok) ok = true;
        }
      } catch {
        // peer offline
      }
      if (ok) pushedPeers++;
    })
  );

  return { pushedPeers, rowsPushed };
}

// --- Delta state sync (PERF-3) ---
// Hubs used to exchange their whole state (all playback, watchlist, ratings, archived snapshots, tombstones)
// on every sync in both directions. Now each side remembers, per record, a fingerprint of what the other side
// has confirmed and only sends records that are new or changed, so an idle mesh exchanges empty lists.
//  - Outbound (our POST body): fingerprints are committed once the peer answered 2xx (it merged the body).
//  - Inbound (the peer's response): the response carries a cursor; our next request acks it, and only then
//    does the serving hub treat that response as delivered. A missing/unknown ack means "send everything".
// Every merge is idempotent (last-write-wins or additive), so a hub that predates this (no syncVersion) still
// works both ways: it merges our delta and answers with its full state, which we merge as before.

const STATE_SYNC_VERSION = 2;
/** Both directions start over with a full exchange at least this often, as a safety net. */
const STATE_SYNC_FULL_RESEND_MS = 6 * 60 * 60_000;
const MAX_SERVED_SYNC_STATES = 64;

type SyncSection =
  | 'playback'
  | 'watchlist'
  | 'watchlistTombstones'
  | 'ratings'
  | 'ratingTombstones'
  | 'archivedItems'
  | 'tombstones';
const SYNC_SECTIONS: SyncSection[] = [
  'playback',
  'watchlist',
  'watchlistTombstones',
  'ratings',
  'ratingTombstones',
  'archivedItems',
  'tombstones',
];
/** Sections whose records are identified by `key` rather than `canonicalKey`. */
const KEYED_SYNC_SECTIONS = new Set<SyncSection>(['watchlist', 'watchlistTombstones', 'ratings', 'ratingTombstones']);
type SyncFingerprints = Record<SyncSection, Map<string, string>>;
type LocalSyncPayload = ReturnType<typeof buildLocalSyncPayload>;

function syncRecordId(section: SyncSection, rec: any): string {
  return KEYED_SYNC_SECTIONS.has(section) ? String(rec?.key ?? '') : String(rec?.canonicalKey ?? '');
}

function fingerprintSyncPayload(payload: LocalSyncPayload): SyncFingerprints {
  const out = {} as SyncFingerprints;
  for (const section of SYNC_SECTIONS) {
    const map = new Map<string, string>();
    for (const rec of (payload as any)[section] as any[]) {
      // A receiver ignores a tombstone's requestedBy / appliedLocallyAt (it records its own), so changes to
      // those local bookkeeping fields alone are not worth resending.
      const material = section === 'tombstones' ? { ...rec, requestedBy: undefined, appliedLocallyAt: undefined } : rec;
      map.set(syncRecordId(section, rec), crypto.createHash('sha1').update(JSON.stringify(material)).digest('base64'));
    }
    out[section] = map;
  }
  return out;
}

/** The payload minus every record whose fingerprint the other side already confirmed. */
function diffSyncPayload(payload: LocalSyncPayload, current: SyncFingerprints, confirmed: SyncFingerprints | null): LocalSyncPayload {
  if (!confirmed) return payload;
  const out: any = { ...payload };
  for (const section of SYNC_SECTIONS) {
    out[section] = ((payload as any)[section] as any[]).filter((rec) => {
      const id = syncRecordId(section, rec);
      return confirmed[section].get(id) !== current[section].get(id);
    });
  }
  return out as LocalSyncPayload;
}

// --- Sync batching (COR-24) ---
// Receivers parse /remote/sync bodies with express.json({ limit: '2mb' }), so a large state (first sync, the
// periodic full resend, a peer that was offline for long) is split into several exchanges instead of one body
// that would be answered with 413. Responses are paged the same way: a response with more: true is followed
// by another request that acks it. Only records that were actually delivered are marked as confirmed.

/** Upper bound for one sync body; leaves headroom under the receiver's 2 MB JSON limit. */
const SYNC_BATCH_MAX_BYTES = 1_500_000;
/** Also keeps a batch's tombstones under the receiver's MAX_TOMBSTONES_PER_SYNC. */
const SYNC_BATCH_MAX_RECORDS = 1000;
/** Requests one peer gets per sync round at most; whatever is left goes out in the next round. */
const MAX_SYNC_EXCHANGES_PER_ROUND = 200;
/** Batches follow the order applyIncomingSyncPayload merges sections in. */
const SYNC_BATCH_ORDER: SyncSection[] = [
  'playback',
  'watchlist',
  'watchlistTombstones',
  'ratings',
  'ratingTombstones',
  'tombstones',
  'archivedItems',
];

/** Batch size in bytes: SYNC_BATCH_MAX_BYTES, or lower via MEDIAHUB_PEER_SYNC_BATCH_BYTES (at least 1 KiB). */
function resolveSyncBatchBytes(): number {
  const n = Number(process.env.MEDIAHUB_PEER_SYNC_BATCH_BYTES);
  if (!Number.isFinite(n) || n <= 0) return SYNC_BATCH_MAX_BYTES;
  return Math.max(1024, Math.min(SYNC_BATCH_MAX_BYTES, Math.floor(n)));
}

function emptySyncSections(payload: LocalSyncPayload): LocalSyncPayload {
  const out: any = { ...payload };
  for (const section of SYNC_SECTIONS) out[section] = [];
  return out as LocalSyncPayload;
}

/** Splits a payload into batches whose JSON stays under maxBytes (a single larger record travels alone). */
function splitSyncPayload(payload: LocalSyncPayload, maxBytes: number): LocalSyncPayload[] {
  const overhead =
    Buffer.byteLength(JSON.stringify({ ...emptySyncSections(payload), syncVersion: STATE_SYNC_VERSION, ack: '' })) + 256;
  const batches: LocalSyncPayload[] = [];
  let cur = emptySyncSections(payload);
  let bytes = overhead;
  let count = 0;
  for (const section of SYNC_BATCH_ORDER) {
    for (const rec of (payload as any)[section] as any[]) {
      const size = Buffer.byteLength(JSON.stringify(rec)) + 1;
      if (count > 0 && (bytes + size > maxBytes || count >= SYNC_BATCH_MAX_RECORDS)) {
        batches.push(cur);
        cur = emptySyncSections(payload);
        bytes = overhead;
        count = 0;
      }
      ((cur as any)[section] as any[]).push(rec);
      bytes += size;
      count++;
    }
  }
  batches.push(cur);
  return batches;
}

/** A copy of `confirmed` (or empty maps) plus the current fingerprint of every record in `batch`. */
function confirmSyncBatch(
  confirmed: SyncFingerprints | null,
  current: SyncFingerprints,
  batch: LocalSyncPayload
): SyncFingerprints {
  const out = {} as SyncFingerprints;
  for (const section of SYNC_SECTIONS) {
    const map = new Map(confirmed?.[section] ?? []);
    for (const rec of (batch as any)[section] as any[]) {
      const id = syncRecordId(section, rec);
      const fp = current[section].get(id);
      if (fp !== undefined) map.set(id, fp);
    }
    out[section] = map;
  }
  return out;
}

/** Last state-sync outcome per configured peer, reported by getPeerMeshSummary (COR-24). */
const stateSyncStatus = new Map<string, { lastAttemptAt: number; lastError: string | null }>();

/** What we last delivered to each configured peer (our POST bodies). */
const outboundSyncState = new Map<string, { fingerprints: SyncFingerprints; peerEpoch: string; fullAt: number }>();
/** Cursor of each configured peer's last response we merged (acked in the next request). */
const inboundSyncAck = new Map<string, { cursor: string; fullAt: number }>();
/** Per requesting hub (token id + node name): what its acked responses gave it, and the unacked last one. */
const servedSyncState = new Map<
  string,
  { base: { cursor: string; fingerprints: SyncFingerprints } | null; pending: { cursor: string; fingerprints: SyncFingerprints } | null }
>();

/** Builds the /remote/sync response for a requester: the full state for old hubs, a delta for new ones. */
function buildSyncResponseFor(requesterKey: string, body: any): Record<string, any> {
  const localPayload = buildLocalSyncPayload();
  if (Number(body?.syncVersion ?? 0) < STATE_SYNC_VERSION) return localPayload;

  const ack = String(body?.ack || '');
  let state = servedSyncState.get(requesterKey);
  if (!state) {
    state = { base: null, pending: null };
  } else {
    servedSyncState.delete(requesterKey); // re-inserted below, which keeps the map in least-recently-used order
  }
  if (!ack) {
    state.base = null;
  } else if (state.pending && ack === state.pending.cursor) {
    state.base = state.pending;
  } else if (!state.base || ack !== state.base.cursor) {
    state.base = null;
  }
  const fingerprints = fingerprintSyncPayload(localPayload);
  const cursor = crypto.randomBytes(9).toString('base64url');
  // COR-24: a large delta is paged; the requester acks this page and asks again for the rest.
  const batches = splitSyncPayload(
    diffSyncPayload(localPayload, fingerprints, state.base?.fingerprints ?? null),
    resolveSyncBatchBytes()
  );
  const page = batches[0];
  const more = batches.length > 1;
  state.pending = {
    cursor,
    fingerprints: more ? confirmSyncBatch(state.base?.fingerprints ?? null, fingerprints, page) : fingerprints,
  };
  servedSyncState.set(requesterKey, state);
  while (servedSyncState.size > MAX_SERVED_SYNC_STATES) {
    const oldest = servedSyncState.keys().next().value;
    if (oldest === undefined) break;
    servedSyncState.delete(oldest);
  }
  return {
    ...page,
    syncVersion: STATE_SYNC_VERSION,
    cursor,
    epoch: getLibraryEpoch(),
    delta: Boolean(state.base),
    more,
  };
}

type StateSyncResult = {
  syncedPeers: number;
  playbackMerged: number;
  watchlistMerged: number;
  ratingsMerged: number;
  tombstonesApplied: number;
  archivedMerged: number;
  torrentRowsMerged: number;
  playlistsMerged: number;
  playlistsDeleted: number;
};

let stateSyncInFlight: Promise<StateSyncResult> | null = null;
let stateSyncQueued: Promise<StateSyncResult> | null = null;
let stateSyncTimer: NodeJS.Timeout | null = null;

/**
 * Full sync round with every peer. Calls made while one runs share a single follow-up round (so a burst of
 * changes costs at most one extra round), and the caller's changes are always included in what it awaits.
 */
export function syncStateWithPeers(): Promise<StateSyncResult> {
  if (!stateSyncInFlight) {
    stateSyncInFlight = runStateSyncWithPeers().finally(() => {
      stateSyncInFlight = null;
    });
    return stateSyncInFlight;
  }
  if (!stateSyncQueued) {
    stateSyncQueued = stateSyncInFlight
      .catch(() => undefined)
      .then(() => {
        stateSyncQueued = null;
        return syncStateWithPeers();
      });
  }
  return stateSyncQueued;
}

/** Trailing-debounced sync for fire-and-forget callers (watchlist and rating edits). */
export function schedulePeerStateSync(delayMs = 3000): void {
  if (getVault().peers.length === 0) return;
  if (stateSyncTimer) clearTimeout(stateSyncTimer);
  stateSyncTimer = setTimeout(() => {
    stateSyncTimer = null;
    syncStateWithPeers().catch(() => {});
  }, delayMs);
  stateSyncTimer.unref?.();
}

async function runStateSyncWithPeers(): Promise<StateSyncResult> {
  const peers = getVault().peers;
  if (peers.length === 0) {
    return {
      syncedPeers: 0,
      playbackMerged: 0,
      watchlistMerged: 0,
      ratingsMerged: 0,
      tombstonesApplied: 0,
      archivedMerged: 0,
      torrentRowsMerged: 0,
      playlistsMerged: 0,
      playlistsDeleted: 0,
    };
  }
  const localPayload = buildLocalSyncPayload();
  const localFingerprints = fingerprintSyncPayload(localPayload);
  let syncedPeers = 0;
  let playbackMerged = 0;
  let watchlistMerged = 0;
  let ratingsMerged = 0;
  let tombstonesApplied = 0;
  let archivedMerged = 0;

  const batchBytes = resolveSyncBatchBytes();

  await Promise.all(
    peers.map(async (peer) => {
      const status = { lastAttemptAt: Date.now(), lastError: null as string | null };
      try {
        const now = Date.now();
        let sent = outboundSyncState.get(peer.name);
        if (sent && now - sent.fullAt > STATE_SYNC_FULL_RESEND_MS) {
          outboundSyncState.delete(peer.name);
          sent = undefined;
        }
        let ack = inboundSyncAck.get(peer.name);
        if (ack && now - ack.fullAt > STATE_SYNC_FULL_RESEND_MS) {
          inboundSyncAck.delete(peer.name);
          ack = undefined;
        }
        // COR-24: the delta goes out in batches that fit the receiver's body limit, followed by empty requests
        // while the peer's responses say more: true.
        const batches = splitSyncPayload(diffSyncPayload(localPayload, localFingerprints, sent?.fingerprints ?? null), batchBytes);
        let confirmed: SyncFingerprints | null = sent?.fingerprints ?? null;
        let peerEpoch = sent?.peerEpoch ?? '';
        const fullAt = sent?.fullAt ?? now;
        let peerHasMore = false;
        let mergedLegacyState = false;
        for (let i = 0; i < MAX_SYNC_EXCHANGES_PER_ROUND && (i < batches.length || peerHasMore); i++) {
          const batch = i < batches.length ? batches[i] : emptySyncSections(localPayload);
          const body = { ...batch, syncVersion: STATE_SYNC_VERSION, ack: ack?.cursor ?? '' };
          const resp = await peerFetch(
            peer,
            '/api/hub/peer/remote/sync',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            },
            15000
          );
          if (!resp.ok) {
            await discardBody(resp);
            throw new Error(resp.status === 413 ? 'HTTP 413 (sync batch larger than the peer accepts)' : `HTTP ${resp.status}`);
          }
          const remoteState = (await resp.json()) as any;
          const isV2 = Number(remoteState?.syncVersion ?? 0) >= STATE_SYNC_VERSION;
          // The peer merged this batch. Remember what it now holds, unless its database changed identity.
          const epoch = String(remoteState?.epoch || '');
          const epochChanged = Boolean(peerEpoch && epoch && peerEpoch !== epoch);
          if (epochChanged) {
            outboundSyncState.delete(peer.name);
          } else if (i < batches.length) {
            if (epoch) peerEpoch = epoch;
            // After the last batch the peer holds everything we have; the exact map also drops deleted records.
            confirmed = i === batches.length - 1 ? localFingerprints : confirmSyncBatch(confirmed, localFingerprints, batch);
            outboundSyncState.set(peer.name, { fingerprints: confirmed, peerEpoch, fullAt });
          }
          // A hub without delta sync answers every request with its full state; merging it once is enough.
          if (isV2 || !mergedLegacyState) {
            // The response is data from another machine: its tombstones are queued for approval like any
            // other removal request unless this peer entry opts in with "autoApplyRemovals": true.
            const merged = await applyIncomingSyncPayload(remoteState, peer.name, {
              identity: `peer-pull:${peer.name}`,
              identityLabel: `peer:${peer.name}`,
              removalMode: peer.autoApplyRemovals ? 'auto' : 'queue',
            });
            mergedLegacyState = !isV2;
            playbackMerged += merged.playbackMerged;
            watchlistMerged += merged.watchlistMerged;
            ratingsMerged += merged.ratingsMerged;
            tombstonesApplied += merged.tombstonesApplied;
            archivedMerged += merged.archivedMerged;
          }
          if (isV2 && remoteState?.cursor) {
            ack = {
              cursor: String(remoteState.cursor),
              fullAt: remoteState.delta && ack ? ack.fullAt : now,
            };
            inboundSyncAck.set(peer.name, ack);
          } else {
            inboundSyncAck.delete(peer.name);
            ack = undefined;
          }
          peerHasMore = isV2 && remoteState?.more === true && Boolean(ack);
          // A replaced peer database gets a full send in the next round.
          if (epochChanged) break;
        }
        syncedPeers++;
        const cacheEntry = peerCache.get(peer.name);
        if (cacheEntry) cacheEntry.lastSyncAt = Date.now();
      } catch (err: any) {
        // Peer offline or refusing the sync: shown in the mesh summary instead of failing silently.
        status.lastError = String(err?.message || err || 'Sync failed');
      }
      stateSyncStatus.set(peer.name, status);
    })
  );

  // Also share SFW torrent_index deltas & curated playlists across Peer Mesh so neither machine downloads them twice!
  const shared = await syncSharedIndexesWithPeers().catch(() => ({
    syncedPeers: 0,
    torrentRowsMerged: 0,
    playlistsMerged: 0,
    playlistsDeleted: 0,
  }));

  // Refresh catalogs so hydrated progress & removals reflect newly synced state (a 304 when unchanged)
  await refreshAllPeersCatalog();
  return {
    syncedPeers,
    playbackMerged,
    watchlistMerged,
    ratingsMerged,
    tombstonesApplied,
    archivedMerged,
    torrentRowsMerged: shared.torrentRowsMerged,
    playlistsMerged: shared.playlistsMerged,
    playlistsDeleted: shared.playlistsDeleted,
  };
}

/**
 * Record playback progress for a remote streamed item (peer:<peerName>:<remoteId>),
 * storing it canonically locally AND pushing immediately to the peer host.
 */
export async function recordRemotePlaybackProgress(opts: {
  peerItemId: string;
  positionSec: number;
  durationSec: number;
  completed?: boolean;
  source: string;
  /** COR-12: part of a multi-file audiobook the position is in; positionSec/durationSec are then for that part. */
  partIndex?: number;
}): Promise<boolean> {
  const parsed = parsePeerItemId(opts.peerItemId);
  if (!parsed) return false;
  const peer = getPeerConfig(parsed.peerName);
  const entry = peerCache.get(parsed.peerName);
  const raw = entry?.rawByRemoteId.get(parsed.remoteId);

  // Multi-part books are stored and pushed as a position in the whole book (see audiobookParts.ts).
  const multiPart = getPartCount(raw?.extra) > 1;
  const resolved = resolvePartProgress(raw?.extra, {
    positionSec: Number(opts.positionSec) || 0,
    durationSec: multiPart ? Number(opts.durationSec) || 0 : Number(opts.durationSec || raw?.durationSec || 0),
    completed: opts.completed,
    partIndex: opts.partIndex,
  });
  const pos = Math.max(0, Math.floor(resolved.positionSec));
  const dur = Math.max(0, Math.floor(resolved.durationSec));
  const completedFlag = resolved.completed;
  const isDone = completedFlag ?? (dur > 60 && (pos / dur >= 0.88 || (dur >= 1200 && dur - pos <= 180)));
  const now = Date.now();

  if (raw) {
    ensurePeerTables();
    const key = buildCanonicalKey(raw);
    getDb()
      .prepare(
        `INSERT INTO peer_progress (canonical_key, position_sec, duration_sec, completed, play_count, last_played_at, source_node)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(canonical_key) DO UPDATE SET
           position_sec = excluded.position_sec,
           duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE peer_progress.duration_sec END,
           completed = CASE WHEN ? IS NOT NULL THEN excluded.completed ELSE MAX(peer_progress.completed, excluded.completed) END,
           play_count = peer_progress.play_count + 1,
           last_played_at = excluded.last_played_at,
           source_node = excluded.source_node`
      )
      .run(key, pos, dur, isDone ? 1 : 0, now, getVault().nodeName, typeof completedFlag === 'boolean' ? 1 : null);

    // Update cached item & raw entry immediately for snappy UI refresh
    const knownDur = dur > 0 ? dur : Number(raw.durationSec) || 0;
    raw.positionSec = pos;
    raw.durationSec = knownDur;
    raw.completed = isDone;
    raw.lastPlayedAt = now;
    const cachedItem = entry?.items.find((x) => x.id === opts.peerItemId);
    if (cachedItem) {
      cachedItem.positionSec = pos;
      cachedItem.durationSec = knownDur;
      cachedItem.completed = isDone;
      cachedItem.progressPct = isDone ? 100 : knownDur > 0 ? Math.min(100, Math.round((pos / knownDur) * 100)) : 0;
      cachedItem.lastPlayedAt = now;
    }
  }

  if (peer) {
    peerFetch(
      peer,
      '/api/hub/peer/remote/progress',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          itemId: parsed.remoteId,
          positionSec: pos,
          durationSec: dur,
          completed: completedFlag,
          source: `${opts.source}@${getVault().nodeName}`,
        }),
      },
      5000
    )
      .then(discardBody)
      .catch(() => {});
  }

  return true;
}

/** Releases a fire-and-forget response so undici can reuse the connection instead of waiting for GC. */
async function discardBody(resp: globalThis.Response): Promise<void> {
  try {
    await resp.body?.cancel();
  } catch {}
}

// --- Coalesced playback pushes to peers ---
// Players report progress every few seconds. Peers only need the latest position per item, so ticks are
// coalesced per item and sent at most once per window (trailing edge); stops, pauses and completions are
// sent at once. Pushes go to the lightweight /remote/playback endpoint, which applies the records and
// answers {ok:true} instead of rebuilding and returning the full sync state like /remote/sync does.

function resolvePeerProgressPushDelayMs(): number {
  const n = Number(process.env.MEDIAHUB_PEER_PROGRESS_PUSH_MS);
  return Number.isFinite(n) && n >= 0 ? n : 30_000;
}

const pendingProgressPushes = new Map<string, { record: SyncPlaybackRecord; timer: NodeJS.Timeout | null }>();
/** Peers that answered 404 on /remote/playback (older hubs): name -> when; they get /remote/sync for a while. */
const legacyPlaybackPeers = new Map<string, number>();
const LEGACY_PLAYBACK_RECHECK_MS = 6 * 60 * 60_000;

export function pushLocalProgressToPeers(item: any, opts: { immediate?: boolean } = {}): void {
  const peers = getVault().peers;
  if (peers.length === 0 || !item || item.category === 'adult') return;
  const canonicalKey = getCanonicalKeyForLocalItem(item);
  const record: SyncPlaybackRecord = {
    canonicalKey,
    positionSec: item.positionSec,
    durationSec: item.durationSec,
    completed: item.completed,
    playCount: item.playCount,
    lastPlayedAt: item.lastPlayedAt || Date.now(),
  };
  const delayMs = resolvePeerProgressPushDelayMs();
  const pending = pendingProgressPushes.get(canonicalKey);
  if (opts.immediate || delayMs === 0) {
    if (pending?.timer) clearTimeout(pending.timer);
    pendingProgressPushes.delete(canonicalKey);
    sendPlaybackRecordsToPeers([record]);
    return;
  }
  if (pending) {
    pending.record = record;
    return;
  }
  const timer = setTimeout(() => flushPendingProgressPush(canonicalKey), delayMs);
  timer.unref?.();
  pendingProgressPushes.set(canonicalKey, { record, timer });
}

function flushPendingProgressPush(canonicalKey: string): void {
  const pending = pendingProgressPushes.get(canonicalKey);
  if (!pending) return;
  pendingProgressPushes.delete(canonicalKey);
  sendPlaybackRecordsToPeers([pending.record]);
}

/** Sends every coalesced playback push now (shutdown and tests). */
export function flushPendingPeerProgressPushes(): void {
  for (const [key, pending] of Array.from(pendingProgressPushes.entries())) {
    if (pending.timer) clearTimeout(pending.timer);
    flushPendingProgressPush(key);
  }
}

function sendPlaybackRecordsToPeers(playback: SyncPlaybackRecord[]): void {
  const payload = { nodeName: getVault().nodeName, playback, watchlist: [], ratings: [] };
  const body = JSON.stringify(payload);
  for (const peer of getVault().peers) {
    postPlaybackToPeer(peer, body).catch(() => {});
  }
}

async function postPlaybackToPeer(peer: PeerNodeConfig, body: string): Promise<void> {
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body };
  const legacySince = legacyPlaybackPeers.get(peer.name);
  if (legacySince === undefined || Date.now() - legacySince > LEGACY_PLAYBACK_RECHECK_MS) {
    const resp = await peerFetch(peer, '/api/hub/peer/remote/playback', init, 4500);
    if (resp.ok) {
      const json = (await resp.json().catch(() => null)) as any;
      if (json?.ok === true) {
        legacyPlaybackPeers.delete(peer.name);
        return;
      }
    } else {
      await discardBody(resp);
      // Only a missing route means "older hub"; auth or server errors would fail on /remote/sync too.
      if (resp.status !== 404 && resp.status !== 405) return;
    }
    legacyPlaybackPeers.set(peer.name, Date.now());
  }
  // Older hubs only understand /remote/sync, which answers with its full state: discard it unread.
  const legacy = await peerFetch(peer, '/api/hub/peer/remote/sync', init, 4500);
  await discardBody(legacy);
}

// ============================================================
// Federated Library Merging Helpers (Local + Peer Unified!)
// ============================================================

export function getAllCachedPeerItems(): any[] {
  maybeKickBackgroundRefresh();
  const out: any[] = [];
  for (const entry of peerCache.values()) {
    if (!entry.online && entry.items.length === 0) continue;
    for (const it of entry.items) out.push(it);
  }
  return out;
}

// PERF-17: lookups into the cached peer items (by canonical key, id, parent and show identity) are built once
// per change of peerCache instead of scanning every cached item per show / per request.
interface PeerItemIndex {
  byKey: Map<string, any[]>;
  byId: Map<string, any>;
  childrenByParent: Map<string, any[]>;
  showsByTmdb: Map<number, any[]>;
  showsByTitle: Map<string, any[]>;
}
let peerCacheVersion = 0;
let peerItemIndex: { version: number; index: PeerItemIndex } | null = null;

/** Call after replacing a peerCache entry or changing which items it holds. */
function markPeerCacheChanged(): void {
  peerCacheVersion++;
}

function pushToMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function getPeerItemIndex(): PeerItemIndex {
  if (peerItemIndex && peerItemIndex.version === peerCacheVersion) return peerItemIndex.index;
  const index: PeerItemIndex = {
    byKey: new Map(),
    byId: new Map(),
    childrenByParent: new Map(),
    showsByTmdb: new Map(),
    showsByTitle: new Map(),
  };
  for (const entry of peerCache.values()) {
    if (!entry.online && entry.items.length === 0) continue;
    for (const it of entry.items) {
      pushToMapList(index.byKey, buildCanonicalKey(it), it);
      if (!index.byId.has(it.id)) index.byId.set(it.id, it);
      if (it.parentId) pushToMapList(index.childrenByParent, String(it.parentId), it);
      if (it.category === 'tv_show') {
        if (it.tmdbId) pushToMapList(index.showsByTmdb, Number(it.tmdbId), it);
        const norm = normalizeTitleKey(it.title);
        if (norm) pushToMapList(index.showsByTitle, norm, it);
      }
    }
  }
  peerItemIndex = { version: peerCacheVersion, index };
  return index;
}

function getLocalLabel(): string {
  return getVault().nodeLabel || getVault().nodeName || 'This Device';
}

function buildRemoteShowWatchStats(index: PeerItemIndex, showItem: any) {
  const eps = (index.childrenByParent.get(String(showItem.id)) ?? [])
    .filter((x) => x.category === 'tv_episode')
    .sort((a, b) => (a.seasonNum ?? 0) - (b.seasonNum ?? 0) || (a.episodeNum ?? 0) - (b.episodeNum ?? 0));
  const playableEps = eps.filter((e) => !e.filesRemoved);
  const watched = eps.filter((e) => e.completed).length;
  const inProg = playableEps.filter((e) => !e.completed && e.positionSec > 15).length;
  const nextEp = playableEps.find((e) => !e.completed && e.positionSec > 15) ?? playableEps.find((e) => !e.completed) ?? null;
  return {
    totalEpisodes: eps.length,
    watchedEpisodes: watched,
    inProgressEpisodes: inProg,
    onDiskEpisodes: playableEps.length,
    archivedEpisodes: eps.length - playableEps.length,
    nextEpisode: nextEp,
  };
}

function summarizeNodesForEpisodes(episodes: any[]): {
  availableOn: string[];
  availableOnNodes: Array<{ nodeName: string; label: string; isLocal: boolean; sizeBytes: number; itemId: string }>;
  totalSizeBytes: number;
} {
  const byNode = new Map<string, { nodeName: string; label: string; isLocal: boolean; sizeBytes: number; itemId: string }>();
  let totalSizeBytes = 0;
  for (const ep of episodes) {
    if (ep.filesRemoved) continue;
    const nodes = Array.isArray(ep.availableOnNodes) ? ep.availableOnNodes : [];
    for (const n of nodes) {
      const cur = byNode.get(n.nodeName);
      if (cur) {
        cur.sizeBytes += Number(n.sizeBytes || 0);
      } else {
        byNode.set(n.nodeName, { ...n, sizeBytes: Number(n.sizeBytes || 0) });
      }
      totalSizeBytes += Number(n.sizeBytes || 0);
    }
  }
  const availableOnNodes = Array.from(byNode.values());
  return {
    availableOn: availableOnNodes.map((n) => n.label),
    availableOnNodes,
    totalSizeBytes,
  };
}

export function mergeFederatedLibraryByCategories(localItems: any[], categories: string[]): any[] {
  const catSet = new Set(categories);
  const localLabel = getLocalLabel();
  const localNode = getVault().nodeName;
  const allPeerItems = getAllCachedPeerItems().filter((it) => !isAdultReleaseTitle(it.title));
  const peerMatches = allPeerItems.filter((it) => catSet.has(it.category));

  const byCanonical = new Map<string, any>();
  const positionByKey = new Map<string, number>();
  const result: any[] = [];

  for (const loc of localItems) {
    if (!loc || isAdultReleaseTitle(loc.title)) continue;
    const filesRemoved = Boolean(loc.filesRemoved);
    const annotated = {
      ...loc,
      filesRemoved,
      isRemote: false,
      sourceNode: localNode,
      sourceLabel: localLabel,
      availableOn: filesRemoved ? [] : [localLabel],
      availableOnNodes: filesRemoved
        ? []
        : [{ nodeName: localNode, label: localLabel, isLocal: true, sizeBytes: Number(loc.sizeBytes ?? 0), itemId: loc.id }],
    };
    const key = buildCanonicalKey(loc);
    byCanonical.set(key, annotated);
    positionByKey.set(key, result.length);
    result.push(annotated);
  }

  for (const remote of peerMatches) {
    const key = buildCanonicalKey(remote);
    const existing = byCanonical.get(key);
    const remoteRemoved = Boolean(remote.filesRemoved);

    if (existing) {
      // Merge watched status monotonically
      if (remote.completed && !existing.completed) {
        existing.completed = true;
        existing.progressPct = 100;
      }
      existing.playCount = Math.max(Number(existing.playCount ?? 0), Number(remote.playCount ?? 0));

      // If local copy was archived (filesRemoved) but remote still has playable files, promote playable remote!
      if (existing.filesRemoved && !remoteRemoved && existing.category !== 'tv_show') {
        const promoted = {
          ...remote,
          completed: existing.completed || remote.completed,
          progressPct: existing.completed || remote.completed ? 100 : remote.progressPct,
          playCount: existing.playCount,
        };
        const idx = positionByKey.get(key);
        if (idx !== undefined) result[idx] = promoted;
        byCanonical.set(key, promoted);
        continue;
      }

      if (!remoteRemoved) {
        if (!existing.availableOn.includes(remote.sourceLabel)) {
          existing.availableOn.push(remote.sourceLabel);
        }
        if (Array.isArray(remote.availableOnNodes)) {
          for (const rn of remote.availableOnNodes) {
            if (!existing.availableOnNodes.some((x: any) => x.nodeName === rn.nodeName)) {
              existing.availableOnNodes.push(rn);
            }
          }
        }
      }

      // If both have the same TV show, merge episode count stats & node breakdown!
      if (existing.category === 'tv_show') {
        const mergedEps = getFederatedShowEpisodes(existing.id, existing.tmdbId, existing.title);
        const playableEps = mergedEps.filter((e) => !e.filesRemoved);
        const watched = mergedEps.filter((e) => e.completed).length;
        const inProg = playableEps.filter((e) => !e.completed && e.positionSec > 15).length;
        const nextEp = playableEps.find((e) => !e.completed && e.positionSec > 15) ?? playableEps.find((e) => !e.completed) ?? null;
        existing.watchStats = {
          totalEpisodes: mergedEps.length,
          watchedEpisodes: watched,
          inProgressEpisodes: inProg,
          onDiskEpisodes: playableEps.length,
          archivedEpisodes: mergedEps.length - playableEps.length,
          nextEpisode: nextEp,
        };
        const nodeInfo = summarizeNodesForEpisodes(mergedEps);
        existing.availableOn = nodeInfo.availableOn;
        existing.availableOnNodes = nodeInfo.availableOnNodes;
        existing.sizeBytes = nodeInfo.totalSizeBytes;
        existing.filesRemoved = mergedEps.length > 0 ? playableEps.length === 0 : existing.filesRemoved && remoteRemoved;
        existing.completed = mergedEps.length > 0 ? watched >= mergedEps.length : existing.completed;
        existing.isRemote = !existing.filesRemoved && !nodeInfo.availableOnNodes.some((n) => n.isLocal);
      }
    } else {
      const copy = { ...remote };
      if (copy.category === 'tv_show') {
        const mergedEps = getFederatedShowEpisodes(copy.id, copy.tmdbId, copy.title);
        const playableEps = mergedEps.filter((e) => !e.filesRemoved);
        const watched = mergedEps.filter((e) => e.completed).length;
        const inProg = playableEps.filter((e) => !e.completed && e.positionSec > 15).length;
        const nextEp = playableEps.find((e) => !e.completed && e.positionSec > 15) ?? playableEps.find((e) => !e.completed) ?? null;
        copy.watchStats = {
          totalEpisodes: mergedEps.length,
          watchedEpisodes: watched,
          inProgressEpisodes: inProg,
          onDiskEpisodes: playableEps.length,
          archivedEpisodes: mergedEps.length - playableEps.length,
          nextEpisode: nextEp,
        };
        const nodeInfo = summarizeNodesForEpisodes(mergedEps);
        copy.availableOn = nodeInfo.availableOn;
        copy.availableOnNodes = nodeInfo.availableOnNodes;
        copy.sizeBytes = nodeInfo.totalSizeBytes;
        copy.filesRemoved = mergedEps.length > 0 ? playableEps.length === 0 : Boolean(copy.filesRemoved);
        copy.completed = mergedEps.length > 0 ? watched >= mergedEps.length : Boolean(copy.completed);
        copy.isRemote = !copy.filesRemoved;
      }
      byCanonical.set(key, copy);
      positionByKey.set(key, result.length);
      result.push(copy);
    }
  }

  // Also recompute local-only tv_show node sizes and filesRemoved accurately
  for (const item of result) {
    if (item.category === 'tv_show' && !item.watchStats) {
      const mergedEps = getFederatedShowEpisodes(item.id, item.tmdbId, item.title);
      const playableEps = mergedEps.filter((e) => !e.filesRemoved);
      const watched = mergedEps.filter((e) => e.completed).length;
      const inProg = playableEps.filter((e) => !e.completed && e.positionSec > 15).length;
      const nextEp = playableEps.find((e) => !e.completed && e.positionSec > 15) ?? playableEps.find((e) => !e.completed) ?? null;
      item.watchStats = {
        totalEpisodes: mergedEps.length,
        watchedEpisodes: watched,
        inProgressEpisodes: inProg,
        onDiskEpisodes: playableEps.length,
        archivedEpisodes: mergedEps.length - playableEps.length,
        nextEpisode: nextEp,
      };
      const nodeInfo = summarizeNodesForEpisodes(mergedEps);
      item.availableOn = nodeInfo.availableOn;
      item.availableOnNodes = nodeInfo.availableOnNodes;
      item.sizeBytes = nodeInfo.totalSizeBytes;
      item.filesRemoved = mergedEps.length > 0 ? playableEps.length === 0 : Boolean(item.filesRemoved);
      item.completed = mergedEps.length > 0 ? watched >= mergedEps.length : Boolean(item.completed);
    }
  }

  result.sort((a, b) => Number(a.filesRemoved ? 1 : 0) - Number(b.filesRemoved ? 1 : 0) || Number(b.addedAt ?? 0) - Number(a.addedAt ?? 0));
  return result;
}

export function getFederatedShowEpisodes(showId: string, tmdbId?: number | null, showTitle?: string): any[] {
  const localLabel = getLocalLabel();
  const localNode = getVault().nodeName;
  const parsed = parsePeerItemId(showId);

  // Even when opened via a peer show ID, check if a matching local show exists!
  let localShowId: string | null = parsed ? null : showId;
  if (parsed && (tmdbId || showTitle)) {
    const db = getDb();
    const match = tmdbId
      ? (db.prepare(`SELECT id FROM media_items WHERE category = 'tv_show' AND tmdb_id = ? LIMIT 1`).get(tmdbId) as { id: string } | undefined)
      : undefined;
    if (match) localShowId = match.id;
  }
  const localEps = localShowId ? listChildren(localShowId).filter((x): x is NonNullable<typeof x> => Boolean(x)) : [];

  const epMap = new Map<string, any>();
  for (const ep of localEps) {
    const k = `s${ep.seasonNum ?? 0}e${ep.episodeNum ?? 0}:${ep.title.toLowerCase()}`;
    const seKey = ep.seasonNum != null && ep.episodeNum != null ? `s${ep.seasonNum}e${ep.episodeNum}` : k;
    const filesRemoved = Boolean(ep.filesRemoved);
    epMap.set(seKey, {
      ...ep,
      filesRemoved,
      isRemote: false,
      sourceNode: localNode,
      sourceLabel: localLabel,
      availableOn: filesRemoved ? [] : [localLabel],
      availableOnNodes: filesRemoved
        ? []
        : [{ nodeName: localNode, label: localLabel, isLocal: true, sizeBytes: Number(ep.sizeBytes ?? 0), itemId: ep.id }],
    });
  }

  getAllCachedPeerItems(); // kicks the background catalog refresh like every federated read
  const peerIndex = getPeerItemIndex();
  const normShow = normalizeTitleKey(showTitle || '');

  // Find matching remote show(s)
  const matchingPeerShowIds = new Set<string>();
  if (parsed) {
    matchingPeerShowIds.add(showId);
  }
  if (tmdbId) {
    for (const it of peerIndex.showsByTmdb.get(Number(tmdbId)) ?? []) matchingPeerShowIds.add(it.id);
  }
  if (normShow) {
    for (const it of peerIndex.showsByTitle.get(normShow) ?? []) matchingPeerShowIds.add(it.id);
  }

  const peerEpisodes: any[] = [];
  for (const sid of matchingPeerShowIds) {
    for (const ep of peerIndex.childrenByParent.get(sid) ?? []) peerEpisodes.push(ep);
  }
  for (const ep of peerEpisodes) {
    if (ep.category !== 'tv_episode') continue;
    const seKey =
      ep.seasonNum != null && ep.episodeNum != null
        ? `s${ep.seasonNum}e${ep.episodeNum}`
        : `s${ep.seasonNum ?? 0}e${ep.episodeNum ?? 0}:${ep.title.toLowerCase()}`;
    const existing = epMap.get(seKey);
    const epRemoved = Boolean(ep.filesRemoved);
    if (existing) {
      if (ep.completed && !existing.completed) {
        existing.completed = true;
        existing.progressPct = 100;
      }
      if (existing.filesRemoved && !epRemoved) {
        epMap.set(seKey, {
          ...ep,
          completed: existing.completed || ep.completed,
          progressPct: existing.completed || ep.completed ? 100 : ep.progressPct,
        });
      } else if (!epRemoved) {
        if (!existing.availableOn.includes(ep.sourceLabel)) {
          existing.availableOn.push(ep.sourceLabel);
        }
        if (Array.isArray(ep.availableOnNodes)) {
          for (const rn of ep.availableOnNodes) {
            if (!existing.availableOnNodes.some((x: any) => x.nodeName === rn.nodeName)) {
              existing.availableOnNodes.push(rn);
            }
          }
        }
      }
    } else {
      epMap.set(seKey, { ...ep });
    }
  }

  return Array.from(epMap.values()).sort(
    (a, b) => (a.seasonNum ?? 0) - (b.seasonNum ?? 0) || (a.episodeNum ?? 0) - (b.episodeNum ?? 0)
  );
}

export function getFederatedItemAndChildren(id: string): { item: any; children: any[] } | null {
  const parsed = parsePeerItemId(id);
  const localLabel = getLocalLabel();
  const localNode = getVault().nodeName;
  getAllCachedPeerItems(); // kicks the background catalog refresh like every federated read
  const peerIndex = getPeerItemIndex();

  if (!parsed) {
    const loc = getMediaById(id);
    if (!loc) return null;
    const filesRemoved = Boolean(loc.filesRemoved);
    const annotated: any = {
      ...loc,
      filesRemoved,
      isRemote: false,
      sourceNode: localNode,
      sourceLabel: localLabel,
      availableOn: filesRemoved ? [] : [localLabel],
      availableOnNodes: filesRemoved
        ? []
        : [{ nodeName: localNode, label: localLabel, isLocal: true, sizeBytes: Number(loc.sizeBytes ?? 0), itemId: loc.id }],
    };

    // Merge matching peer copies so UI shows full cross-mesh availability & size breakdown
    const locKey = getCanonicalKeyForLocalItem(loc);
    if (String(loc.category) !== 'adult') {
      for (const p of peerIndex.byKey.get(locKey) ?? []) {
        if (p.category !== loc.category || p.filesRemoved) continue;
        if (!annotated.availableOn.includes(p.sourceLabel)) annotated.availableOn.push(p.sourceLabel);
        if (Array.isArray(p.availableOnNodes)) {
          for (const rn of p.availableOnNodes) {
            if (!annotated.availableOnNodes.some((x: any) => x.nodeName === rn.nodeName)) {
              annotated.availableOnNodes.push(rn);
            }
          }
        }
        if (annotated.filesRemoved && loc.category !== 'tv_show') {
          annotated.filesRemoved = false;
          annotated.isRemote = true;
          annotated.filePath = p.filePath;
          annotated.streamUrl = p.streamUrl;
          annotated.subtitleUrls = p.subtitleUrls;
          annotated.sourceNode = p.sourceNode;
          annotated.sourceLabel = p.sourceLabel;
          annotated.sizeBytes = p.sizeBytes;
        }
      }
    }

    const children =
      loc.category === 'tv_show'
        ? getFederatedShowEpisodes(loc.id, loc.tmdbId, loc.title)
        : loc.category === 'music_album'
        ? listChildren(loc.id)
        : [];
    if (loc.category === 'tv_show') {
      const nodeInfo = summarizeNodesForEpisodes(children);
      annotated.availableOn = nodeInfo.availableOn;
      annotated.availableOnNodes = nodeInfo.availableOnNodes;
      annotated.sizeBytes = nodeInfo.totalSizeBytes;
      annotated.filesRemoved = children.length > 0 ? nodeInfo.availableOnNodes.length === 0 : annotated.filesRemoved;
    }
    return { item: annotated, children };
  }

  const rawItem = peerIndex.byId.get(id);
  if (!rawItem) return null;
  const item = {
    ...rawItem,
    availableOn: [...(rawItem.availableOn || [])],
    availableOnNodes: [...(rawItem.availableOnNodes || [])],
  };

  // Also check if we have a matching (playable) local copy of this peer item: an indexed canonical_key lookup
  const loc = item.category === 'adult' ? null : findPlayableLocalByCanonicalKey(buildCanonicalKey(item), String(item.category));
  if (loc) {
    if (!item.availableOn.includes(localLabel)) item.availableOn.unshift(localLabel);
    if (!item.availableOnNodes.some((x: any) => x.nodeName === localNode)) {
      item.availableOnNodes.unshift({
        nodeName: localNode,
        label: localLabel,
        isLocal: true,
        sizeBytes: Number(loc.sizeBytes ?? 0),
        itemId: loc.id,
      });
    }
  }

  const children =
    item.category === 'tv_show'
      ? getFederatedShowEpisodes(item.id, item.tmdbId, item.title)
      : item.category === 'music_album'
      ? [...(peerIndex.childrenByParent.get(String(item.id)) ?? [])]
      : [];
  if (item.category === 'tv_show') {
    const nodeInfo = summarizeNodesForEpisodes(children);
    item.availableOn = nodeInfo.availableOn;
    item.availableOnNodes = nodeInfo.availableOnNodes;
    item.sizeBytes = nodeInfo.totalSizeBytes;
    item.filesRemoved = children.length > 0 ? nodeInfo.availableOnNodes.length === 0 : Boolean(item.filesRemoved);
  }
  return { item, children };
}

export function getFederatedTmdbMap(localMap: Record<string, string>): {
  idMap: Record<string, string>;
  sourceMap: Record<
    string,
    { itemId: string; isRemote: boolean; sourceLabel: string; availableOn: string[]; filesRemoved: boolean; completed: boolean }
  >;
} {
  const localLabel = getLocalLabel();
  const localMeta = getLocalTmdbMetaMap();
  const idMap: Record<string, string> = { ...localMap };
  const sourceMap: Record<
    string,
    { itemId: string; isRemote: boolean; sourceLabel: string; availableOn: string[]; filesRemoved: boolean; completed: boolean }
  > = {};

  for (const [k, v] of Object.entries(localMap)) {
    const m = localMeta[k];
    const filesRemoved = Boolean(m?.filesRemoved);
    sourceMap[k] = {
      itemId: v,
      isRemote: false,
      sourceLabel: localLabel,
      availableOn: filesRemoved ? [] : [localLabel],
      filesRemoved,
      completed: Boolean(m?.completed),
    };
  }

  const allPeer = getAllCachedPeerItems();
  for (const it of allPeer) {
    if (!it.tmdbId || (it.category !== 'movie' && it.category !== 'tv_show')) continue;
    const k = `${it.category === 'movie' ? 'movie' : 'tv'}:${it.tmdbId}`;
    let itRemoved = Boolean(it.filesRemoved);
    let itCompleted = Boolean(it.completed);
    if (it.category === 'tv_show') {
      const st = buildRemoteShowWatchStats(getPeerItemIndex(), it);
      if (st.totalEpisodes > 0) {
        itRemoved = st.onDiskEpisodes === 0;
        itCompleted = st.watchedEpisodes >= st.totalEpisodes;
      }
    }

    const cur = sourceMap[k];
    if (cur) {
      cur.completed = cur.completed || itCompleted;
      if (!itRemoved) {
        if (cur.filesRemoved) {
          // Promote playable remote item over local archived stub
          idMap[k] = it.id;
          cur.itemId = it.id;
          cur.isRemote = true;
          cur.sourceLabel = it.sourceLabel;
          cur.filesRemoved = false;
        }
        if (!cur.availableOn.includes(it.sourceLabel)) {
          cur.availableOn.push(it.sourceLabel);
        }
      }
    } else {
      idMap[k] = it.id;
      sourceMap[k] = {
        itemId: it.id,
        isRemote: !itRemoved,
        sourceLabel: it.sourceLabel,
        availableOn: itRemoved ? [] : [it.sourceLabel],
        filesRemoved: itRemoved,
        completed: itCompleted,
      };
    }
  }
  return { idMap, sourceMap };
}

export function findFederatedByTmdb(
  tmdbId: number,
  category: 'movie' | 'tv_show',
  localItem: any | null
): { item: any | null; episodes: any[] } {
  const localLabel = getLocalLabel();
  const localNode = getVault().nodeName;
  const allPeer = getAllCachedPeerItems();
  const peerMatches = allPeer.filter((it) => it.tmdbId === tmdbId && it.category === category);
  const playablePeer = peerMatches.find((p) => !p.filesRemoved) ?? null;

  if (localItem) {
    const localRemoved = Boolean(localItem.filesRemoved);
    // If local is archived (movie) and peer has a playable copy, prefer the playable peer copy
    if (localRemoved && playablePeer && category === 'movie') {
      return {
        item: {
          ...playablePeer,
          completed: Boolean(localItem.completed || playablePeer.completed),
          progressPct: localItem.completed || playablePeer.completed ? 100 : playablePeer.progressPct,
        },
        episodes: [],
      };
    }

    const annotated: any = {
      ...localItem,
      filesRemoved: localRemoved,
      isRemote: false,
      sourceNode: localNode,
      sourceLabel: localLabel,
      availableOn: localRemoved ? [] : [localLabel],
      availableOnNodes: localRemoved
        ? []
        : [{ nodeName: localNode, label: localLabel, isLocal: true, sizeBytes: Number(localItem.sizeBytes ?? 0), itemId: localItem.id }],
    };
    for (const p of peerMatches) {
      if (p.completed) annotated.completed = true;
      if (!p.filesRemoved) {
        if (!annotated.availableOn.includes(p.sourceLabel)) annotated.availableOn.push(p.sourceLabel);
        if (Array.isArray(p.availableOnNodes)) {
          for (const rn of p.availableOnNodes) {
            if (!annotated.availableOnNodes.some((x: any) => x.nodeName === rn.nodeName)) {
              annotated.availableOnNodes.push(rn);
            }
          }
        }
      }
    }
    const episodes =
      category === 'tv_show' ? getFederatedShowEpisodes(localItem.id, tmdbId, localItem.title) : [];
    if (category === 'tv_show') {
      const nodeInfo = summarizeNodesForEpisodes(episodes);
      annotated.availableOn = nodeInfo.availableOn;
      annotated.availableOnNodes = nodeInfo.availableOnNodes;
      annotated.sizeBytes = nodeInfo.totalSizeBytes;
      annotated.filesRemoved = episodes.length > 0 ? nodeInfo.availableOnNodes.length === 0 : annotated.filesRemoved;
    }
    return { item: annotated, episodes };
  }

  const remote = playablePeer ?? peerMatches[0] ?? null;
  if (!remote) return { item: null, episodes: [] };
  const episodes = category === 'tv_show' ? getFederatedShowEpisodes(remote.id, tmdbId, remote.title) : [];
  if (category === 'tv_show') {
    const nodeInfo = summarizeNodesForEpisodes(episodes);
    return {
      item: {
        ...remote,
        availableOn: nodeInfo.availableOn,
        availableOnNodes: nodeInfo.availableOnNodes,
        sizeBytes: nodeInfo.totalSizeBytes,
        filesRemoved: episodes.length > 0 ? nodeInfo.availableOnNodes.length === 0 : Boolean(remote.filesRemoved),
      },
      episodes,
    };
  }
  return { item: remote, episodes };
}

export function mergeFederatedUpNext(localUpNext: any[], limit = 14): any[] {
  const seenKeys = new Set<string>();
  const out: any[] = [];
  const localLabel = getLocalLabel();

  for (const loc of localUpNext) {
    if (!loc || loc.filesRemoved) continue;
    const k = buildCanonicalKey(loc);
    seenKeys.add(k);
    out.push({
      ...loc,
      isRemote: false,
      sourceNode: getVault().nodeName,
      sourceLabel: localLabel,
      availableOn: [localLabel],
    });
  }

  const allPeer = getAllCachedPeerItems();
  const remoteInProg = allPeer
    .filter((it) => !it.filesRemoved && ['movie', 'tv_episode', 'audiobook'].includes(it.category) && it.positionSec > 15 && !it.completed)
    .sort((a, b) => Number(b.lastPlayedAt ?? 0) - Number(a.lastPlayedAt ?? 0));

  for (const r of remoteInProg) {
    const k = buildCanonicalKey(r);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    out.push(r);
  }

  // Also include next unwatched playable episode on peer shows where >= 1 episode is watched
  const peerIndex = getPeerItemIndex();
  for (const show of allPeer.filter((x) => x.category === 'tv_show')) {
    const st = buildRemoteShowWatchStats(peerIndex, show);
    if (st.watchedEpisodes === 0 || !st.nextEpisode || st.nextEpisode.filesRemoved) continue;
    const k = buildCanonicalKey(st.nextEpisode);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    out.push({
      ...st.nextEpisode,
      subtitle: `${show.title} · ${st.watchedEpisodes}/${st.totalEpisodes} watched · ${show.sourceLabel}`,
      backdrop: st.nextEpisode.backdrop || show.backdrop || show.poster,
      poster: st.nextEpisode.poster || show.poster,
      extra: {
        ...(st.nextEpisode.extra || {}),
        upNextBadge: `Up Next · S${String(st.nextEpisode.seasonNum ?? 1).padStart(2, '0')}E${String(st.nextEpisode.episodeNum ?? 1).padStart(2, '0')}`,
        showTitle: show.title,
        watchedCount: st.watchedEpisodes,
        totalCount: st.totalEpisodes,
      },
    });
  }

  return out.slice(0, limit);
}

export function searchFederatedLibrary(localResults: any[], query: string): any[] {
  const q = query.trim().toLowerCase();
  if (!q) return localResults;
  const seen = new Set<string>(localResults.map((x) => buildCanonicalKey(x)));
  const extras = getAllCachedPeerItems()
    .filter(
      (it) =>
        it.category !== 'music_track' &&
        !isAdultReleaseTitle(it.title) &&
        (String(it.title || '').toLowerCase().includes(q) ||
          (it.category !== 'tv_episode' && String(it.subtitle || '').toLowerCase().includes(q)))
    )
    .filter((it) => {
      const k = buildCanonicalKey(it);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 16);
  return [...localResults, ...extras].slice(0, 28);
}

// ============================================================
// On-Demand "Pull Local Copy" Transfer (Peer -> Local Media SSD)
// ============================================================

function sanitizeRelSubpath(rel: string, fallbackName: string): string {
  const clean = (rel || fallbackName || 'media.bin')
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => seg.replace(/[<>:"|?*]/g, '_'))
    .join(path.sep);
  return clean || 'media.bin';
}

/** A pull is aborted only when the peer sends nothing for this long, never for simply taking a while. */
export const PULL_IDLE_TIMEOUT_MS = 60_000;
const PULL_MAX_ATTEMPTS = 5;
const PULL_FATAL_FS_CODES = new Set(['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS']);

class PullFatalError extends Error {}

function updatePullPct(job: PullTransferJob): void {
  if (job.totalBytes > 0) job.pct = Math.min(99, Math.round((job.bytesDone / job.totalBytes) * 100));
}

/**
 * Streams a peer's file into `tmpPath` with write backpressure (stream.pipeline) and an inactivity timeout
 * instead of a cap on the whole transfer. A dropped or stalled connection resumes from the bytes already
 * on disk with a Range request; a peer that ignores Range (HTTP 200) restarts the file from zero. Disk
 * errors (disk full, permission) and HTTP 4xx answers are not retried.
 */
export async function downloadPeerFileResumable(
  peer: PeerNodeConfig,
  remoteId: string,
  tmpPath: string,
  job: PullTransferJob,
  opts: { idleTimeoutMs?: number; maxAttempts?: number; retryDelayMs?: number } = {}
): Promise<void> {
  const idleMs = opts.idleTimeoutMs ?? PULL_IDLE_TIMEOUT_MS;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? PULL_MAX_ATTEMPTS);
  const baseDelay = opts.retryDelayMs ?? 2000;
  const reqPath = `/api/hub/peer/remote/file/${encodeURIComponent(remoteId)}`;
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, Math.min(30_000, baseDelay * 2 ** (attempt - 1))));
    // Resume from what actually reached the disk, not from what passed through the progress counter.
    let resumeFrom = 0;
    try {
      resumeFrom = fs.statSync(tmpPath).size;
    } catch {}
    job.bytesDone = resumeFrom;
    updatePullPct(job);

    const idle = createIdleAbort(idleMs);
    try {
      const headers: Record<string, string> = {};
      if (resumeFrom > 0) headers['Range'] = `bytes=${resumeFrom}-`;
      const resp = await peerFetch(peer, reqPath, { method: 'GET', headers, signal: idle.signal });

      if (resumeFrom > 0 && resp.status === 416 && job.totalBytes > 0 && resumeFrom >= job.totalBytes) {
        await resp.body?.cancel().catch(() => {});
        return; // everything already arrived before the connection dropped
      }
      if (!resp.ok || !resp.body) {
        await resp.body?.cancel().catch(() => {});
        const msg = `Peer stream returned HTTP ${resp.status}`;
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          throw new PullFatalError(msg);
        }
        throw new Error(msg);
      }

      let append = false;
      if (resumeFrom > 0 && resp.status === 206) {
        const m = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(resp.headers.get('content-range') || '');
        if (!m || Number(m[1]) !== resumeFrom) {
          await resp.body.cancel().catch(() => {});
          try {
            fs.unlinkSync(tmpPath);
          } catch {}
          throw new Error('Peer answered the resume request with an unexpected range');
        }
        if (m[2] !== '*') job.totalBytes = Number(m[2]);
        append = true;
      } else {
        job.bytesDone = 0;
        const lenHdr = Number(resp.headers.get('content-length') || 0);
        if (lenHdr > 0) job.totalBytes = lenHdr;
      }

      await pipeline(
        Readable.fromWeb(resp.body as any),
        progressTap((chunk) => {
          idle.touch();
          job.bytesDone += chunk.length;
          updatePullPct(job);
        }),
        fs.createWriteStream(tmpPath, { flags: append ? 'a' : 'w' })
      );
      if (job.totalBytes > 0 && job.bytesDone < job.totalBytes) {
        throw new Error(`Peer stream ended early (${job.bytesDone} of ${job.totalBytes} bytes)`);
      }
      return;
    } catch (err: any) {
      lastErr = err;
      if (err instanceof PullFatalError || PULL_FATAL_FS_CODES.has(String(err?.code || ''))) throw err;
    } finally {
      idle.clear();
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Pull transfer failed');
}

async function startPullTransfer(peerName: string, remoteId: string): Promise<PullTransferJob> {
  const peer = getPeerConfig(peerName);
  if (!peer) throw new Error(`Unknown peer "${peerName}"`);
  let entry = peerCache.get(peer.name);
  if (!entry || !entry.rawByRemoteId.has(remoteId)) {
    entry = await refreshPeerCatalog(peer);
  }
  const raw = entry.rawByRemoteId.get(remoteId);
  if (!raw) throw new Error(`Remote item "${remoteId}" not found on ${peer.label}`);

  // Determine clean destination inside MEDIA_ROOT
  const categoryFolder: Record<string, string> = {
    movie: 'Movies',
    tv_episode: 'TV',
    tv_show: 'TV',
    music_track: 'Music',
    audiobook: 'Audiobooks',
    ebook: 'Books',
    game: 'Games',
  };
  let destPath: string;
  if (raw.relativePath && /^(Movies|TV|Music|Audiobooks|Books|Games)\//i.test(raw.relativePath)) {
    destPath = path.join(MEDIA_ROOT, sanitizeRelSubpath(raw.relativePath, raw.fileName));
  } else {
    const folder = categoryFolder[raw.category] || 'Movies';
    destPath = path.join(MEDIA_ROOT, folder, sanitizeRelSubpath(raw.fileName, `${raw.title}.mkv`));
  }

  // A file fetched from a peer is a download: unless it is a ROM image (emulator data), it must not land
  // inside Media/Games where the desktop shell offers files for launching (SEC-2). Stage it for review instead.
  if (isPathInside(destPath, GAMES_ROOT) && classifyGameFile(path.extname(destPath), true)?.kind !== 'rom') {
    destPath = path.join(GAME_DOWNLOADS_ROOT, path.relative(GAMES_ROOT, destPath));
  }

  const jobId = `pull_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const job: PullTransferJob = {
    id: jobId,
    peerName: peer.name,
    peerLabel: peer.label,
    remoteId,
    title: raw.title,
    destPath,
    status: 'downloading',
    bytesDone: 0,
    totalBytes: Number(raw.sizeBytes ?? 0),
    pct: 0,
    startedAt: Date.now(),
  };
  pullJobs.set(jobId, job);

  // Run stream transfer in background
  (async () => {
    const tmpPath = `${destPath}.mediahub-pull.part`;
    try {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      await downloadPeerFileResumable(peer, remoteId, tmpPath, job);
      fs.renameSync(tmpPath, destPath);

      // Also pull external sidecar subtitles so local playback has identical subtitles!
      const destStem = path.basename(destPath, path.extname(destPath));
      const destDir = path.dirname(destPath);
      for (const sub of raw.subtitles || []) {
        try {
          const sResp = await peerFetch(
            peer,
            `/api/hub/peer/remote/sub/${encodeURIComponent(remoteId)}/${sub.index}`,
            { method: 'GET' },
            15000
          );
          if (sResp.ok) {
            const subBuf = Buffer.from(await sResp.arrayBuffer());
            const subExt = sub.ext && sub.ext.startsWith('.') ? sub.ext : '.srt';
            const langClean = (sub.label || 'en').replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 12) || 'en';
            const subDest = path.join(destDir, `${destStem}.${langClean}${subExt}`);
            if (!fs.existsSync(subDest)) {
              fs.writeFileSync(subDest, subBuf);
            }
          }
        } catch {}
      }

      job.status = 'completed';
      job.pct = 100;
      job.finishedAt = Date.now();
      emitHubEvent('library', { action: 'peer_pull_complete', title: job.title, destPath, peer: peer.name });
      await scanAllLibraries().catch(() => {});
    } catch (err: any) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      job.status = 'failed';
      job.error = String(err?.message || 'Pull transfer failed');
      job.finishedAt = Date.now();
    }
  })();

  return job;
}

export function getPeerMeshSummary() {
  const vault = getVault();
  const peers = vault.peers.map((p) => {
    const entry = peerCache.get(p.name);
    return {
      name: p.name,
      label: entry?.nodeLabel || p.label,
      url: p.url,
      online: Boolean(entry?.online),
      os: entry?.os || '',
      version: entry?.version || '',
      itemCount: entry?.items.filter((x) => !x.filesRemoved && !['tv_episode', 'music_track'].includes(x.category)).length ?? 0,
      episodeCount: entry?.items.filter((x) => !x.filesRemoved && x.category === 'tv_episode').length ?? 0,
      diskAvailBytes: entry?.diskAvailBytes ?? 0,
      lastCheckedAt: entry?.lastCheckedAt ?? 0,
      lastSuccessAt: entry?.lastSuccessAt ?? 0,
      lastSyncAt: entry?.lastSyncAt ?? 0,
      error: entry?.error ?? null,
      // COR-24: why the last state sync with this peer failed (null when it went through).
      lastSyncAttemptAt: stateSyncStatus.get(p.name)?.lastAttemptAt ?? 0,
      syncError: stateSyncStatus.get(p.name)?.lastError ?? null,
    };
  });

  return {
    nodeName: vault.nodeName,
    nodeLabel: vault.nodeLabel,
    configured: peers.length > 0 && vault.peers.some((p) => Boolean(getTokenForPeer(p))),
    peers,
    pendingRemovalCount: countPendingPeerRemovalRequests(),
    pulls: Array.from(pullJobs.values()).sort((a, b) => b.startedAt - a.startedAt).slice(0, 20),
  };
}

export interface PeerRemovalNodeReport {
  name: string;
  label: string;
  status: 'removed' | 'not_present' | 'queued_offline' | 'pending_approval' | 'error';
  freedBytes: number;
  trashedCount: number;
  trashedTorrents: string[];
  error?: string;
}

export interface MeshRemovalResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  title: string;
  category: string;
  keepWatched: boolean;
  markWatched: boolean;
  watchedOnly: boolean;
  scope: 'mesh' | 'local';
  /**
   * COR-10: true for categories (music, books, games, ...) whose canonical key can collide. Their removal goes
   * only to the hub holding the selected copy, by exact item id, and leaves no mesh tombstone.
   */
  exactItemOnly: boolean;
  totalFreedBytes: number;
  local: LocalRemovalResult;
  peers: PeerRemovalNodeReport[];
  archivedItem: any | null;
}

function emptyLocalRemovalResult(nodeName: string, nodeLabel: string, errors: string[] = []): LocalRemovalResult {
  return {
    ok: errors.length === 0,
    found: false,
    nodeName,
    nodeLabel,
    trashedPaths: [],
    trashedTorrents: [],
    freedBytes: 0,
    archivedCount: 0,
    removedCount: 0,
    skippedNewerCount: 0,
    canonicalKeys: [],
    archivedSnapshots: [],
    primaryItem: null,
    errors,
  };
}

function buildSnapshotFromFederatedItem(
  item: any,
  parentShow: any | null,
  archivedAt: number,
  markWatched = false
): ArchivedItemSnapshot | null {
  if (!item || item.category === 'adult') return null;
  const canonicalKey = buildCanonicalKey({
    category: item.category,
    tmdbId: item.tmdbId,
    parentTmdbId: parentShow?.tmdbId ?? item.extra?.parentTmdbId ?? null,
    title: item.title,
    parentTitle: parentShow?.title ?? item.extra?.parentTitle ?? (item.category === 'tv_episode' ? item.subtitle || '' : ''),
    year: item.year,
    parentYear: parentShow?.year ?? item.extra?.parentYear ?? '',
    seasonNum: item.seasonNum,
    episodeNum: item.episodeNum,
  });
  if (!canonicalKey) return null;
  const safeExtra = { ...(item.extra || {}) };
  delete safeExtra.files;
  delete safeExtra.remoteFileName;
  delete safeExtra.remoteRelativePath;
  return {
    canonicalKey,
    category: item.category,
    title: String(item.title || 'Untitled'),
    subtitle: String(item.subtitle || ''),
    year: String(item.year || ''),
    overview: String(item.overview || ''),
    rating: item.rating ?? null,
    genres: Array.isArray(item.genres) ? item.genres : [],
    cast: Array.isArray(item.cast) ? item.cast.slice(0, 10) : [],
    seasonNum: item.seasonNum ?? null,
    episodeNum: item.episodeNum ?? null,
    tmdbId: item.tmdbId ?? null,
    parentTmdbId: parentShow?.tmdbId ?? item.extra?.parentTmdbId ?? null,
    parentTitle: parentShow?.title ?? item.extra?.parentTitle ?? (item.category === 'tv_episode' ? item.subtitle || '' : ''),
    parentYear: parentShow?.year ?? item.extra?.parentYear ?? '',
    parentPoster: parentShow?.poster ?? null,
    parentBackdrop: parentShow?.backdrop ?? null,
    parentOverview: parentShow?.overview ?? '',
    parentRating: parentShow?.rating ?? null,
    parentGenres: Array.isArray(parentShow?.genres) ? parentShow.genres : [],
    poster: item.poster ?? null,
    backdrop: item.backdrop ?? null,
    durationSec: Number(item.durationSec ?? 0),
    videoCodec: String(item.videoCodec || ''),
    videoRes: String(item.videoRes || ''),
    audioCodec: String(item.audioCodec || ''),
    extra: safeExtra,
    // COR-32: the snapshot carries the real watched state unless the user explicitly marked it watched
    completed: markWatched || Boolean(item.completed),
    playCount: Math.max(1, Number(item.playCount ?? 1)),
    lastPlayedAt: Number(item.lastPlayedAt || archivedAt),
    archivedAt,
  };
}

/**
 * Remove media files safely (to OS Trash / Recycle Bin + Transmission seed detachment)
 * while optionally keeping the item marked as Watched in Library. Scope defaults to 'local' (COR-10): only
 * this hub, plus the owning peer when the item is a peer item. With scope 'mesh' removal requests go to every
 * Peer-Mesh node and CRDT tombstones are queued for offline peers, but only for movies and TV, whose canonical
 * key identifies one title; every other category is removed by exact item id on the owning hub only.
 */
export async function removeFilesAcrossMesh(opts: {
  itemId: string;
  keepWatched?: boolean;
  /** Mark the kept records watched (default false: the real watched state is kept, COR-32). */
  markWatched?: boolean;
  scope?: 'mesh' | 'local';
  watchedOnly?: boolean;
  source?: string;
}): Promise<MeshRemovalResult> {
  const vault = getVault();
  const keepWatched = opts.keepWatched !== false;
  const markWatched = keepWatched && opts.markWatched === true;
  const watchedOnly = Boolean(opts.watchedOnly);
  const source = opts.source || 'manual';
  const now = Date.now();

  const fed = getFederatedItemAndChildren(opts.itemId);
  if (!fed) {
    return {
      ok: false,
      statusCode: 404,
      error: 'Item not found',
      title: '',
      category: '',
      keepWatched,
      markWatched,
      watchedOnly,
      scope: opts.scope === 'mesh' ? 'mesh' : 'local',
      exactItemOnly: false,
      totalFreedBytes: 0,
      local: emptyLocalRemovalResult(vault.nodeName, vault.nodeLabel, ['Item not found']),
      peers: [],
      archivedItem: null,
    };
  }

  const { item, children } = fed;
  // COR-10: mesh-wide removal is opt-in, and only for categories whose canonical key cannot collide.
  const byKey = canRemoveAcrossMeshByKey(item.category);
  const effectiveScope: 'mesh' | 'local' = opts.scope === 'mesh' && byKey ? 'mesh' : 'local';
  const parsedPeer = parsePeerItemId(opts.itemId);

  // Resolve parent show if this is a single episode
  let parentShow: any | null = null;
  if (item.category === 'tv_episode' && item.parentId) {
    parentShow = getFederatedItemAndChildren(item.parentId)?.item ?? null;
  }

  const primaryCanonicalKey = buildCanonicalKey({
    category: item.category,
    tmdbId: item.tmdbId,
    parentTmdbId: parentShow?.tmdbId ?? item.extra?.parentTmdbId ?? null,
    title: item.title,
    parentTitle: parentShow?.title ?? item.extra?.parentTitle ?? (item.category === 'tv_episode' ? item.subtitle || '' : ''),
    year: item.year,
    parentYear: parentShow?.year ?? item.extra?.parentYear ?? '',
    seasonNum: item.seasonNum,
    episodeNum: item.episodeNum,
  });

  // Collect metadata snapshots + tombstone descriptors BEFORE trashing
  const targetSnapshots: ArchivedItemSnapshot[] = [];
  const tombstoneSpecs: PeerTombstoneRecord[] = [];

  if (item.category === 'tv_show') {
    const targetEps = children.filter((e) => (watchedOnly ? e.completed : true));
    if (!watchedOnly) {
      const showSnap = buildSnapshotFromFederatedItem(item, null, now, markWatched);
      if (showSnap) targetSnapshots.push(showSnap);
      if (primaryCanonicalKey) {
        tombstoneSpecs.push({
          canonicalKey: primaryCanonicalKey,
          category: 'tv_show',
          tmdbId: item.tmdbId ?? null,
          title: item.title,
          year: item.year,
          keepWatched,
          deletedAt: now,
          requestedBy: vault.nodeName,
          appliedLocallyAt: now,
        });
      }
    }
    for (const ep of targetEps) {
      const epSnap = buildSnapshotFromFederatedItem(ep, item, now, markWatched);
      if (epSnap) {
        targetSnapshots.push(epSnap);
        tombstoneSpecs.push({
          canonicalKey: epSnap.canonicalKey,
          category: 'tv_episode',
          tmdbId: ep.tmdbId ?? item.tmdbId ?? null,
          parentTmdbId: item.tmdbId ?? null,
          title: ep.title,
          year: ep.year || item.year,
          seasonNum: ep.seasonNum,
          episodeNum: ep.episodeNum,
          keepWatched,
          deletedAt: now,
          requestedBy: vault.nodeName,
          appliedLocallyAt: now,
        });
      }
    }
  } else {
    const snap = buildSnapshotFromFederatedItem(item, parentShow, now, markWatched);
    if (snap) targetSnapshots.push(snap);
    if (primaryCanonicalKey && item.category !== 'adult') {
      tombstoneSpecs.push({
        canonicalKey: primaryCanonicalKey,
        category: item.category,
        tmdbId: item.tmdbId ?? null,
        parentTmdbId: parentShow?.tmdbId ?? item.extra?.parentTmdbId ?? null,
        title: item.title,
        year: item.year,
        seasonNum: item.seasonNum ?? null,
        episodeNum: item.episodeNum ?? null,
        keepWatched,
        deletedAt: now,
        requestedBy: vault.nodeName,
        appliedLocallyAt: now,
      });
    }
  }

  // 1. Remove any matching local copy on this machine. For a peer item that copy is found by canonical key,
  // which only identifies one title for movies and TV (COR-10); a local album, book or game is its own card.
  let localResult: LocalRemovalResult;
  if (!parsedPeer) {
    localResult = await removeLocalMediaFiles({
      itemId: opts.itemId,
      keepWatched,
      markWatched,
      watchedOnly,
      source,
      deletedAt: now,
    });
  } else if (byKey) {
    localResult = await removeLocalMediaFiles({
      canonicalKey: primaryCanonicalKey,
      category: item.category,
      tmdbId: item.tmdbId ?? null,
      parentTmdbId: parentShow?.tmdbId ?? item.extra?.parentTmdbId ?? null,
      title: item.title,
      year: item.year,
      seasonNum: item.seasonNum ?? null,
      episodeNum: item.episodeNum ?? null,
      keepWatched,
      markWatched,
      watchedOnly,
      source,
      deletedAt: now,
    });
  } else {
    localResult = emptyLocalRemovalResult(vault.nodeName, vault.nodeLabel);
  }

  // 2. Persist local archived watched stub(s) + CRDT tombstones (non-adult)
  let archivedItem: any | null = localResult.primaryItem;
  if (item.category !== 'adult') {
    ensurePeerTables();
    if (effectiveScope === 'mesh') {
      for (const tomb of tombstoneSpecs) {
        upsertPeerTombstone(tomb);
      }
    }
    if (keepWatched) {
      for (const snap of targetSnapshots) {
        const up = upsertArchivedMediaItem(snap, source);
        if (!archivedItem && up && up.category === item.category) archivedItem = up;
        // Also record completed in peer_progress for CRDT progress convergence (only for watched items)
        if (!snap.completed) continue;
        getDb()
          .prepare(
            `INSERT INTO peer_progress (canonical_key, position_sec, duration_sec, completed, play_count, last_played_at, source_node)
             VALUES (?, ?, ?, 1, ?, ?, ?)
             ON CONFLICT(canonical_key) DO UPDATE SET
               completed = 1,
               play_count = MAX(peer_progress.play_count, excluded.play_count),
               last_played_at = MAX(peer_progress.last_played_at, excluded.last_played_at),
               source_node = excluded.source_node`
          )
          .run(snap.canonicalKey, snap.durationSec || 0, snap.durationSec || 0, Math.max(1, snap.playCount || 1), now, vault.nodeName);
      }
    }
  }

  // 3. Propagate file removal across Peer Mesh immediately (or queue via tombstone if a peer is offline!)
  const peerReports: PeerRemovalNodeReport[] = [];
  const targetPeers =
    effectiveScope === 'mesh'
      ? vault.peers
      : parsedPeer
      ? vault.peers.filter((p) => p.name.toLowerCase() === parsedPeer.peerName.toLowerCase())
      : [];

  const buildRemoveBody = (remoteId: string | undefined) =>
    byKey
      ? {
          remoteId,
          canonicalKey: primaryCanonicalKey,
          category: item.category,
          tmdbId: item.tmdbId ?? null,
          parentTmdbId: parentShow?.tmdbId ?? item.extra?.parentTmdbId ?? null,
          title: item.title,
          year: item.year,
          seasonNum: item.seasonNum ?? null,
          episodeNum: item.episodeNum ?? null,
          keepWatched,
          markWatched,
          watchedOnly,
          requestedBy: vault.nodeName,
          deletedAt: now,
          tombstones: tombstoneSpecs,
          snapshots: keepWatched ? targetSnapshots : [],
        }
      : {
          // COR-10: exact id only. Without a key or title an older hub has nothing to fall back on.
          remoteId,
          category: item.category,
          keepWatched,
          markWatched,
          watchedOnly,
          requestedBy: vault.nodeName,
          deletedAt: now,
          tombstones: [],
          snapshots: [],
        };

  if (targetPeers.length > 0 && item.category !== 'adult') {
    await Promise.all(
      targetPeers.map(async (peer) => {
        const remoteIdForPeer =
          parsedPeer && parsedPeer.peerName.toLowerCase() === peer.name.toLowerCase() ? parsedPeer.remoteId : undefined;
        try {
          const resp = await peerFetch(
            peer,
            '/api/hub/peer/remote/remove-files',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(buildRemoveBody(remoteIdForPeer)),
            },
            20000
          );
          const data = (await resp.json().catch(() => ({}))) as any;
          if (!resp.ok) {
            peerReports.push({
              name: peer.name,
              label: peer.label,
              status: 'error',
              freedBytes: 0,
              trashedCount: 0,
              trashedTorrents: [],
              error: data.error || `HTTP ${resp.status}`,
            });
            return;
          }
          if (data.queued === true) {
            // The other hub does not delete on request: it asks its own user first.
            peerReports.push({
              name: peer.name,
              label: data.nodeLabel || peer.label,
              status: 'pending_approval',
              freedBytes: 0,
              trashedCount: 0,
              trashedTorrents: [],
              error: 'Waiting for approval on that hub (Ops Center → Peer Mesh)',
            });
            return;
          }
          const trashedCount = Array.isArray(data.trashedPaths) ? data.trashedPaths.length : 0;
          const freedBytes = Number(data.freedBytes ?? 0);
          peerReports.push({
            name: peer.name,
            label: data.nodeLabel || peer.label,
            status: trashedCount > 0 || Number(data.archivedCount ?? 0) > 0 || Number(data.removedCount ?? 0) > 0 ? 'removed' : 'not_present',
            freedBytes,
            trashedCount,
            trashedTorrents: Array.isArray(data.trashedTorrents) ? data.trashedTorrents : [],
          });
        } catch {
          peerReports.push({
            name: peer.name,
            label: peer.label,
            status: 'queued_offline',
            freedBytes: 0,
            trashedCount: 0,
            trashedTorrents: [],
            error: 'Peer offline — queued via Mesh CRDT sync',
          });
        }
      })
    );
  }

  // 4. Immediately update local in-memory peerCache so UI updates instantaneously
  const affectedKeys = new Set<string>(tombstoneSpecs.map((t) => t.canonicalKey));
  if (primaryCanonicalKey) affectedKeys.add(primaryCanonicalKey);
  // For key-colliding categories only the selected peer item itself is affected (COR-10).
  const isAffected = (it: any): boolean => (byKey ? affectedKeys.has(buildCanonicalKey(it)) : it?.id === opts.itemId);
  for (const entry of peerCache.values()) {
    // Local scope touches no peer except the owner of a selected peer item; other peers keep their copies.
    if (effectiveScope !== 'mesh' && (!parsedPeer || entry.peer.name.toLowerCase() !== parsedPeer.peerName.toLowerCase())) {
      continue;
    }
    if (keepWatched) {
      for (const it of entry.items) {
        if (isAffected(it)) {
          it.filesRemoved = true;
          it.archivedAt = now;
          if (markWatched) {
            it.completed = true;
            it.progressPct = 100;
          }
          it.sizeBytes = 0;
          it.filePath = '';
          it.streamUrl = '';
          it.availableOn = [];
          it.availableOnNodes = [];
          it.isRemote = false;
        }
      }
    } else {
      entry.items = entry.items.filter((it) => !isAffected(it));
    }
  }
  markPeerCacheChanged();
  refreshAllPeersCatalog().catch(() => {});

  const totalFreedBytes =
    localResult.freedBytes + peerReports.reduce((sum, p) => sum + Number(p.freedBytes || 0), 0);

  emitHubEvent('library', {
    action: 'remove_files',
    itemId: opts.itemId,
    title: item.title,
    category: item.category,
    keepWatched,
    markWatched,
    watchedOnly,
    scope: effectiveScope,
    totalFreedBytes,
  });

  return {
    ok: localResult.ok || peerReports.some((p) => p.status === 'removed' || p.status === 'queued_offline'),
    title: item.title,
    category: item.category,
    keepWatched,
    markWatched,
    watchedOnly,
    scope: effectiveScope,
    exactItemOnly: !byKey,
    totalFreedBytes,
    local: localResult,
    peers: peerReports,
    archivedItem,
  };
}

export interface ForgetArchivedNodeReport {
  name: string;
  label: string;
  status: 'forgotten' | 'not_present' | 'kept_playable' | 'error' | 'offline';
  forgotten: number;
  error?: string;
}

export interface ForgetArchivedMeshResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  itemId: string;
  title: string;
  category: string;
  localForgotten: number;
  peers: ForgetArchivedNodeReport[];
}

/**
 * "Forget" a file-less (archived) peer item (COR-21). Metadata only: the owning peer deletes that exact
 * archived row, and for movies and TV this hub and the other peers delete their archived rows with the same
 * canonical key. No file is trashed, no removal request is queued and no tombstone is written, so a peer that
 * was offline, or holds a real copy that was never merged into the card, keeps its files.
 */
export async function forgetArchivedAcrossMesh(itemId: string): Promise<ForgetArchivedMeshResult> {
  const parsedPeer = parsePeerItemId(itemId);
  const fed = getFederatedItemAndChildren(itemId);
  const base = { itemId, title: '', category: '', localForgotten: 0, peers: [] as ForgetArchivedNodeReport[] };
  if (!fed || !parsedPeer) return { ...base, ok: false, statusCode: 404, error: 'Item not found' };
  const { item } = fed;
  if (item.category === 'adult') return { ...base, ok: false, statusCode: 400, error: 'Unsupported media category' };
  if (!item.filesRemoved) {
    return { ...base, ok: false, statusCode: 400, error: 'Use /api/hub/library/remove-files to remove on-disk files first.' };
  }

  let parentShow: any | null = null;
  if (item.category === 'tv_episode' && item.parentId) {
    parentShow = getFederatedItemAndChildren(item.parentId)?.item ?? null;
  }
  const byKey = canRemoveAcrossMeshByKey(item.category);
  const canonicalKey = byKey
    ? buildCanonicalKey({
        category: item.category,
        tmdbId: item.tmdbId,
        parentTmdbId: parentShow?.tmdbId ?? item.extra?.parentTmdbId ?? null,
        title: item.title,
        parentTitle: parentShow?.title ?? item.extra?.parentTitle ?? (item.category === 'tv_episode' ? item.subtitle || '' : ''),
        year: item.year,
        parentYear: parentShow?.year ?? item.extra?.parentYear ?? '',
        seasonNum: item.seasonNum,
        episodeNum: item.episodeNum,
      })
    : '';

  const localForgotten = canonicalKey ? forgetLocalArchivedItems({ canonicalKey, category: item.category }).forgotten : 0;

  const vault = getVault();
  const owner = parsedPeer.peerName.toLowerCase();
  const targetPeers = vault.peers.filter((p) => canonicalKey || p.name.toLowerCase() === owner);
  const peers: ForgetArchivedNodeReport[] = await Promise.all(
    targetPeers.map(async (peer): Promise<ForgetArchivedNodeReport> => {
      const isOwner = peer.name.toLowerCase() === owner;
      try {
        const resp = await peerFetch(
          peer,
          '/api/hub/peer/remote/forget-archived',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              remoteId: isOwner ? parsedPeer.remoteId : undefined,
              canonicalKey: canonicalKey || undefined,
              category: item.category,
            }),
          },
          20000
        );
        const data = (await resp.json().catch(() => ({}))) as any;
        if (!resp.ok) {
          const error =
            resp.status === 404 || resp.status === 403
              ? 'That hub does not support forgetting archived items yet (update it); nothing was removed there'
              : data.error || `HTTP ${resp.status}`;
          return { name: peer.name, label: peer.label, status: 'error', forgotten: 0, error };
        }
        const forgotten = Number(data.forgotten ?? 0);
        const status = forgotten > 0 ? 'forgotten' : Number(data.keptPlayable ?? 0) > 0 ? 'kept_playable' : 'not_present';
        return { name: peer.name, label: data.nodeLabel || peer.label, status, forgotten };
      } catch {
        return { name: peer.name, label: peer.label, status: 'offline', forgotten: 0, error: 'Peer offline' };
      }
    })
  );

  // Drop the forgotten archived cards from the cached peer catalogs right away
  for (const entry of peerCache.values()) {
    const isOwner = entry.peer.name.toLowerCase() === owner;
    entry.items = entry.items.filter((it) => {
      if (isOwner && it.id === itemId) return false;
      return !(canonicalKey && it.filesRemoved && it.category === item.category && buildCanonicalKey(it) === canonicalKey);
    });
  }
  markPeerCacheChanged();
  refreshAllPeersCatalog().catch(() => {});

  emitHubEvent('library', { action: 'forget_archived', itemId, title: item.title });
  return {
    ok: true,
    itemId,
    title: item.title,
    category: item.category,
    localForgotten,
    peers,
  };
}

export async function forwardDownloadToPeer(opts: {
  peerName: string;
  mediaType: string;
  title?: string;
  platform?: string;
  magnetUrl?: string;
  downloadUrl?: string;
}): Promise<{ ok: boolean; message: string }> {
  const peer = getPeerConfig(opts.peerName);
  if (!peer) throw new Error(`Unknown peer "${opts.peerName}"`);
  const resp = await peerFetch(
    peer,
    '/api/hub/peer/remote/download',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
    },
    15000
  );
  const data = (await resp.json().catch(() => ({}))) as any;
  if (!resp.ok) {
    throw new Error(data.error || `Peer download failed (HTTP ${resp.status})`);
  }
  return { ok: true, message: data.message || `Queued on ${peer.label}` };
}

export async function fetchRemoteEbookChapters(peerName: string, remoteId: string): Promise<any> {
  const peer = getPeerConfig(peerName);
  if (!peer) throw new Error(`Unknown peer "${peerName}"`);
  const resp = await peerFetch(
    peer,
    `/api/hub/peer/remote/ebook/${encodeURIComponent(remoteId)}`,
    { method: 'GET' },
    15000
  );
  if (!resp.ok) throw new Error(`Remote ebook lookup failed (HTTP ${resp.status})`);
  const data = (await resp.json()) as any;
  if (data.format === 'pdf') {
    data.pdfUrl = `/api/hub/peer/stream/${encodeURIComponent(peer.name)}/${encodeURIComponent(remoteId)}`;
  }
  return data;
}

export async function proxyPeerFileStream(req: Request, res: Response, peerName: string, remoteId: string): Promise<void> {
  const peer = getPeerConfig(peerName);
  if (!peer) {
    res.status(404).end();
    return;
  }
  const partQs = req.query.part != null ? `?part=${encodeURIComponent(String(req.query.part))}` : '';
  const ac = new AbortController();
  req.on('close', () => ac.abort());

  try {
    const fwdHeaders: Record<string, string> = {};
    if (req.headers.range) fwdHeaders['Range'] = String(req.headers.range);

    const upstream = await peerFetch(
      peer,
      `/api/hub/peer/remote/file/${encodeURIComponent(remoteId)}${partQs}`,
      { method: 'GET', headers: fwdHeaders, signal: ac.signal },
      60 * 60_000
    );

    res.status(upstream.status);
    for (const h of ['content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    setPeerRelayHeaders(res, upstream.headers.get('content-type'), 'file');
    if (upstream.body) {
      pipeToResponse(Readable.fromWeb(upstream.body as any), res, 502);
    } else {
      res.end();
    }
  } catch {
    if (!res.headersSent) res.status(502).end();
  }
}

export async function proxyPeerSubStream(
  _req: Request,
  res: Response,
  peerName: string,
  remoteId: string,
  idx: string
): Promise<void> {
  const peer = getPeerConfig(peerName);
  if (!peer) {
    res.status(404).end();
    return;
  }
  try {
    const upstream = await peerFetch(
      peer,
      `/api/hub/peer/remote/sub/${encodeURIComponent(remoteId)}/${encodeURIComponent(idx)}`,
      { method: 'GET' },
      10000
    );
    res.status(upstream.status);
    setPeerRelayHeaders(res, upstream.headers.get('content-type'), 'sub');
    if (upstream.body) {
      pipeToResponse(Readable.fromWeb(upstream.body as any), res, 502);
    } else {
      res.end();
    }
  } catch {
    if (!res.headersSent) res.status(502).end();
  }
}

// ============================================================
// Express Router: Local Proxy Routes + Authenticated Remote Peer API
// ============================================================

export function createPeerRouter(resolveDownloadDir: (mediaType: string, platform?: string) => string): Router {
  const router = Router();

  // ---- LOCAL UI ROUTES (localhost only via index.ts host guard) ----

  router.get('/status', async (req, res) => {
    if (req.query.refresh === '1') {
      await refreshAllPeersCatalog();
    }
    res.json(getPeerMeshSummary());
  });

  router.post('/sync', async (_req, res) => {
    try {
      const result = await syncStateWithPeers();
      emitHubEvent('library', { action: 'peer_sync', ...result });
      res.json({ ok: true, ...result, mesh: getPeerMeshSummary() });
    } catch (err: any) {
      res.status(502).json({ ok: false, error: err.message });
    }
  });

  router.get('/pulls', (_req, res) => {
    res.json({ pulls: Array.from(pullJobs.values()).sort((a, b) => b.startedAt - a.startedAt).slice(0, 20) });
  });

  router.post('/pull', async (req, res) => {
    const { itemId, peerName, remoteId } = req.body ?? {};
    let pName = String(peerName || '').trim();
    let rId = String(remoteId || '').trim();
    if ((!pName || !rId) && typeof itemId === 'string') {
      const parsed = parsePeerItemId(itemId);
      if (parsed) {
        pName = parsed.peerName;
        rId = parsed.remoteId;
      }
    }
    if (!pName || !rId) return res.status(400).json({ error: 'Missing peerName/remoteId or peer itemId' });
    try {
      const job = await startPullTransfer(pName, rId);
      res.json({ ok: true, job });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Zero-token Local HTTP Byte-Range Stream Proxy -> Peer Tailscale :8446
  router.get('/stream/:peerName/:remoteId', async (req, res) => {
    await proxyPeerFileStream(req, res, String(req.params.peerName), String(req.params.remoteId));
  });

  // Local Proxy for Remote External Sidecar Subtitles (.srt / .vtt / .ass)
  router.get('/sub/:peerName/:remoteId/:idx', async (req, res) => {
    await proxyPeerSubStream(req, res, String(req.params.peerName), String(req.params.remoteId), String(req.params.idx));
  });

  // Local Proxy for Remote Cached Thumbnails
  router.get('/thumb/:peerName/:name', async (req, res) => {
    const peer = getPeerConfig(String(req.params.peerName));
    if (!peer) return res.status(404).end();
    const safeName = path.basename(String(req.params.name));
    try {
      const upstream = await peerFetch(
        peer,
        `/api/hub/peer/remote/thumb/${encodeURIComponent(safeName)}`,
        { method: 'GET' },
        8000
      );
      res.status(upstream.status);
      for (const h of ['content-length', 'cache-control']) {
        const v = upstream.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      setPeerRelayHeaders(res, upstream.headers.get('content-type'), 'thumb');
      if (upstream.body) pipeToResponse(Readable.fromWeb(upstream.body as any), res, 502);
      else res.end();
    } catch {
      if (!res.headersSent) res.status(404).end();
    }
  });

  // ---- REMOVAL APPROVALS & AUDIT TRAIL (only from the hub itself, never with a token) ----

  router.get('/removals', requireLocalCaller, (req, res) => {
    const raw = String(req.query.status || 'pending');
    const status = (['pending', 'approved', 'rejected', 'expired', 'all'] as const).find((s) => s === raw) ?? 'pending';
    res.json({ requests: describeRemovalRequests(status), pendingCount: countPendingPeerRemovalRequests() });
  });

  router.post('/removals/:id/approve', requireLocalCaller, async (req, res) => {
    try {
      const decision = await approveRemovalRequest(String(req.params.id));
      res.status(decision.statusCode).json({
        ok: decision.ok,
        error: decision.error,
        freedBytes: decision.result?.freedBytes ?? 0,
        trashedCount: decision.result?.trashedPaths.length ?? 0,
        skippedNewerCount: decision.result?.skippedNewerCount ?? 0,
        errors: decision.result?.errors ?? [],
        pendingCount: countPendingPeerRemovalRequests(),
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/removals/:id/reject', requireLocalCaller, (req, res) => {
    const decision = rejectRemovalRequest(String(req.params.id));
    res.status(decision.statusCode).json({ ok: decision.ok, error: decision.error, pendingCount: countPendingPeerRemovalRequests() });
  });

  router.get('/audit', requireLocalCaller, (req, res) => {
    res.json({ entries: readAuditTail(Number(req.query.limit ?? 100) || 100) });
  });

  // ---- AUTHENTICATED REMOTE PEER API (called over Tailscale :8446 with a per-peer / per-device Bearer token) ----

  router.get('/remote/ping', requirePeerAuth, async (_req, res) => {
    const vault = getVault();
    const disk = getDiskUsage(MEDIA_ROOT);
    const torrents = await getTorrentClientsStatus().catch(() => null);
    res.json({
      ok: true,
      nodeName: vault.nodeName,
      nodeLabel: vault.nodeLabel,
      os: process.platform,
      version: '4.5.0',
      tvLanUrl: getSelfTvLanUrl(),
      diskAvailBytes: disk.availBytes,
      diskTotalBytes: disk.totalBytes,
      activeTorrentEngine: torrents?.activeEngine ?? null,
    });
  });

  router.get('/remote/downloads', requirePeerAuth, async (_req, res) => {
    try {
      const vault = getVault();
      const dl = await getUnifiedDownloads();
      res.json({ ok: true, nodeName: vault.nodeName, nodeLabel: vault.nodeLabel, ...dl });
    } catch (err: any) {
      res.status(502).json({ ok: false, error: err.message, torrents: [], downloadSpeed: 0, uploadSpeed: 0, activeCount: 0 });
    }
  });

  router.get('/remote/catalog', requirePeerAuth, (req, res) => {
    // PERF-3: the tag moves with every library or playback write, so an unchanged catalog costs a 304.
    // (Disk space in the body may then be up to CATALOG_FULL_REFRESH_MS old on the requesting hub.)
    const etag = `"catalog-v1-${getLibraryGenerationTag()}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-cache');
    const inm = String(req.headers['if-none-match'] || '');
    if (inm && inm.split(',').some((t) => t.trim() === etag)) {
      return res.status(304).end();
    }
    const vault = getVault();
    const disk = getDiskUsage(MEDIA_ROOT);
    // COR-22: ?limit=N&after=<cursor> pages through the whole catalog; without a limit every item is sent.
    const limit = Number(req.query.limit ?? 0);
    const { items, nextCursor } = exportLocalCatalogForPeers({
      afterId: typeof req.query.after === 'string' ? req.query.after : '',
      limit: Number.isFinite(limit) && limit > 0 ? limit : 0,
    });
    res.json({
      ok: true,
      nodeName: vault.nodeName,
      nodeLabel: vault.nodeLabel,
      os: process.platform,
      version: '4.5.0',
      tvLanUrl: getSelfTvLanUrl(),
      diskAvailBytes: disk.availBytes,
      generatedAt: Date.now(),
      items,
      nextCursor,
    });
  });

  router.get('/remote/file/:id', requirePeerAuth, (req, res) => {
    const item = getMediaById(String(req.params.id));
    if (!item || String(item.category) === 'adult') return res.status(404).end();

    const fileIdx = req.query.part != null ? Number(req.query.part) : null;
    const targetPath =
      fileIdx != null && Number.isInteger(fileIdx) && fileIdx >= 0 && Array.isArray(item.extra?.files) && item.extra.files[fileIdx]
        ? String(item.extra.files[fileIdx])
        : item.filePath;

    streamLocalFileWithRange(req, res, targetPath);
  });

  router.get('/remote/sub/:id/:idx', requirePeerAuth, (req, res) => {
    const item = getMediaById(String(req.params.id));
    if (!item || String(item.category) === 'adult') return res.status(404).end();
    const idx = Number(req.params.idx);
    if (!Number.isInteger(idx) || idx < 0 || !Array.isArray(item.subtitles) || !item.subtitles[idx]) {
      return res.status(404).end();
    }
    const subPath = String(item.subtitles[idx].path || '');
    if (!subPath || !fs.existsSync(subPath)) return res.status(404).end();
    const ext = path.extname(subPath).toLowerCase();
    res.setHeader('Content-Type', STREAM_MIME_BY_EXT[ext] ?? 'text/plain; charset=utf-8');
    pipeToResponse(fs.createReadStream(subPath), res);
  });

  router.get('/remote/thumb/:name', requirePeerAuth, (req, res) => {
    const safe = path.basename(String(req.params.name));
    const full = path.join(THUMBS_DIR, safe);
    if (!fs.existsSync(full)) return res.status(404).end();
    res.sendFile(full);
  });

  router.get('/remote/ebook/:id', requirePeerAuth, (req, res) => {
    const item = getMediaById(String(req.params.id));
    if (!item || item.category !== 'ebook' || !fs.existsSync(item.filePath)) {
      return res.status(404).json({ error: 'Book not found' });
    }
    const ext = path.extname(item.filePath).toLowerCase();
    if (ext === '.pdf') {
      return res.json({ format: 'pdf', title: item.title, author: item.subtitle });
    }
    if (ext !== '.epub') {
      return res.json({ format: ext.slice(1), title: item.title, author: item.subtitle });
    }
    try {
      const containerXml = readZipEntryText(item.filePath, 'META-INF/container.xml');
      const opfPath = containerXml.match(/full-path="([^"]+)"/i)?.[1];
      if (!opfPath) return res.status(500).json({ error: 'Invalid EPUB container' });
      const opfXml = readZipEntryText(item.filePath, opfPath);
      const opfDir = path.posix.dirname(opfPath);

      const manifest = new Map<string, string>();
      for (const m of opfXml.matchAll(/<item\b[^>]*>/gi)) {
        const tag = m[0];
        const id = tag.match(/\bid="([^"]+)"/i)?.[1];
        const href = tag.match(/\bhref="([^"]+)"/i)?.[1];
        if (id && href) manifest.set(id, href);
      }
      const spineIds = Array.from(opfXml.matchAll(/<itemref\b[^>]*idref="([^"]+)"/gi)).map((m) => m[1]);
      const chapters: Array<{ index: number; title: string; text: string }> = [];
      for (let i = 0; i < Math.min(spineIds.length, 60); i++) {
        const href = manifest.get(spineIds[i]);
        if (!href) continue;
        const decodedHref = decodeURIComponent(href);
        const entryPath = opfDir === '.' ? decodedHref : path.posix.join(opfDir, decodedHref);
        try {
          const xhtml = readZipEntryText(item.filePath, entryPath, 4 * 1024 * 1024);
          const bodyMatch = xhtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
          const bodyRaw = bodyMatch ? bodyMatch[1] : xhtml;
          const heading = bodyRaw.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1]?.replace(/<[^>]+>/g, '').trim();
          const plain = bodyRaw
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<\/(p|div|h[1-6]|li|br)>/gi, '\n\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/&#0?39;/gi, "'")
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          if (plain.length > 40) {
            chapters.push({ index: chapters.length, title: heading || `Section ${chapters.length + 1}`, text: plain });
          }
        } catch {}
      }
      res.json({ format: 'epub', title: item.title, author: item.subtitle, chapters });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/remote/progress', requirePeerAuth, (req, res) => {
    const { itemId, positionSec, durationSec, completed, source } = req.body ?? {};
    if (!itemId) return res.status(400).json({ error: 'Missing itemId' });
    const item = getMediaById(String(itemId));
    if (!item || String(item.category) === 'adult') return res.status(404).json({ error: 'Item not found' });
    if (typeof completed === 'boolean' && positionSec == null) {
      setItemWatchedState(String(itemId), completed, String(source || 'peer'));
    } else {
      // COR-12: for a multi-part audiobook a peer sends a position in the whole book. An older peer sends
      // the current part's position and length instead; resolving without a partIndex judges completion on
      // this hub's whole-book length, so finishing part 1 there no longer completes the book here.
      const resolved = resolvePartProgress(item.extra, {
        positionSec: Number(positionSec ?? 0),
        durationSec: Number(durationSec ?? item.durationSec ?? 0),
        completed: typeof completed === 'boolean' ? completed : undefined,
      });
      upsertPlaybackProgress(String(itemId), resolved.positionSec, resolved.durationSec, resolved.completed, String(source || 'peer'));
    }
    emitHubEvent('playback', {
      action: 'peer_progress',
      itemId: String(itemId),
      title: item.title,
      positionSec: Number(positionSec ?? 0),
      completed: typeof completed === 'boolean' ? completed : undefined,
    });
    res.json({ ok: true });
  });

  // Lightweight playback push (coalesced progress from a peer's players): merges the records by canonical key
  // and answers {ok:true}. Unlike /remote/sync it never rebuilds or returns this hub's full state.
  router.post('/remote/playback', requirePeerAuth, (req, res) => {
    try {
      ensurePeerTables();
      const playback = Array.isArray(req.body?.playback) ? req.body.playback.slice(0, 200) : [];
      const fromNode = String(req.body?.nodeName || 'peer');
      const merged = playback.length ? mergePlaybackRecords(playback, fromNode, lookupLocalByCanonicalKey) : 0;
      if (merged > 0) emitHubEvent('playback', { action: 'peer_sync', fromNode, merged });
      res.json({ ok: true, merged });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/remote/sync', requirePeerAuth, async (req, res) => {
    try {
      const identity = resolveRequestIdentity(req)!;
      const fromNode = String(req.body?.nodeName || 'peer');
      const merged = await applyIncomingSyncPayload(req.body, fromNode, {
        identity: identity.id,
        identityLabel: describeIdentity(identity),
        removalMode: removalModeForIdentity(identity),
      });
      // Hubs that send syncVersion >= 2 get only what changed since the response they acked (PERF-3).
      const localSnapshot = buildSyncResponseFor(`${identity.id}|${fromNode}`, req.body);
      res.json({ ok: true, merged, ...localSnapshot });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Shared SFW Torrent Index delta export & push (avoids redundant upstream scrapes across peers)
  router.get('/remote/torrent-index', requirePeerAuth, (req, res) => {
    try {
      const since = Number(req.query.since ?? 0) || 0;
      const afterId = Number(req.query.afterId ?? 0) || 0;
      const limit = Number(req.query.limit ?? 500) || 500;
      res.json({ ok: true, ...exportTorrentIndexDelta({ since, afterId, limit }) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/remote/torrent-index', requirePeerAuth, (req, res) => {
    try {
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const lastSyncedAt = Number(req.body?.lastSyncedAt ?? 0) || 0;
      const merged = mergePeerTorrentIndexRows(rows, lastSyncedAt);
      res.json({ ok: true, ...merged });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Shared Curated Playlists & Deletion Tombstones export & LWW push
  router.get('/remote/playlists', requirePeerAuth, (req, res) => {
    try {
      const since = Number(req.query.since ?? 0) || 0;
      res.json({ ok: true, ...exportCuratedPlaylistsForPeer(since) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/remote/playlists', requirePeerAuth, (req, res) => {
    try {
      const fromNode = String(req.body?.nodeName || 'peer');
      const merged = mergePeerCuratedPlaylists(req.body, fromNode);
      res.json({ ok: true, ...merged });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/remote/remove-files', requirePeerAuth, async (req, res) => {
    const identity = resolveRequestIdentity(req)!;
    const b = req.body ?? {};
    if (String(b.category || '').toLowerCase() === 'adult') {
      return res.status(400).json({ ok: false, error: 'Unsupported media category' });
    }
    // The acting identity comes from the token, never from the request body.
    const requestedBy = describeIdentity(identity);
    const keepWatched = b.keepWatched !== false;
    // Older hubs never send markWatched; their removals then keep the real watched state here (COR-32).
    const markWatched = keepWatched && b.markWatched === true;
    const watchedOnly = Boolean(b.watchedOnly);
    const when = normalizeDeletedAt(b.deletedAt ?? Date.now());
    if (!when) {
      return res.status(400).json({ ok: false, error: 'deletedAt is missing or too far in the future (check the clocks on both hubs)' });
    }
    const deletedAt = when.effective;

    try {
      // Try exact remoteId first, then fallback to canonicalKey/metadata match
      const candidates: LocalRemovalRequest[] = [];
      if (b.remoteId) candidates.push({ itemId: String(b.remoteId), keepWatched, markWatched, watchedOnly });
      candidates.push({
        canonicalKey: typeof b.canonicalKey === 'string' ? b.canonicalKey : undefined,
        category: typeof b.category === 'string' ? b.category : undefined,
        tmdbId: numOrNull(b.tmdbId),
        parentTmdbId: numOrNull(b.parentTmdbId),
        title: typeof b.title === 'string' ? b.title : undefined,
        year: typeof b.year === 'string' ? b.year : undefined,
        seasonNum: numOrNull(b.seasonNum),
        episodeNum: numOrNull(b.episodeNum),
        keepWatched,
        markWatched,
        watchedOnly,
      });

      // Never trashes anything unless this token was explicitly given `peer:remove:auto`: the request is
      // stored and the local user approves or rejects it in the Ops Center.
      const sub = await submitIncomingRemoval({
        kind: 'remove-files',
        identity: identity.id,
        identityLabel: requestedBy,
        mode: removalModeForIdentity(identity),
        candidates,
        deletedAt,
      });
      const rem = sub.result;

      if (sub.outcome === 'forbidden') {
        return res.status(403).json({ ok: false, error: rem.errors[0] });
      }
      if (sub.outcome === 'queue_full') {
        return res.status(429).json({ ok: false, error: rem.errors[0] });
      }
      if (sub.outcome === 'ambiguous') {
        return res.status(409).json({ ...rem, ambiguous: true, error: rem.errors[0] });
      }

      // Record tombstones locally as handled so the same deletion arriving again through sync is not queued twice.
      // Categories that are only removable by exact id never get a key tombstone (COR-10).
      if (Array.isArray(b.tombstones)) {
        for (const t of b.tombstones.slice(0, MAX_TOMBSTONES_PER_SYNC)) {
          if (!t?.canonicalKey || t.category === 'adult') continue;
          if (!canRemoveAcrossMeshByKey(t.category || b.category)) continue;
          upsertPeerTombstone({
            canonicalKey: String(t.canonicalKey),
            category: String(t.category || b.category || 'movie'),
            tmdbId: numOrNull(t.tmdbId),
            parentTmdbId: numOrNull(t.parentTmdbId),
            title: String(t.title || ''),
            year: String(t.year || ''),
            seasonNum: numOrNull(t.seasonNum),
            episodeNum: numOrNull(t.episodeNum),
            keepWatched,
            deletedAt,
            requestedBy,
            appliedLocallyAt: when.marker,
          });
        }
      } else if (typeof b.canonicalKey === 'string' && b.canonicalKey.trim() && canRemoveAcrossMeshByKey(b.category)) {
        upsertPeerTombstone({
          canonicalKey: b.canonicalKey.trim(),
          category: String(b.category || 'movie'),
          tmdbId: numOrNull(b.tmdbId),
          parentTmdbId: numOrNull(b.parentTmdbId),
          title: String(b.title || ''),
          year: String(b.year || ''),
          seasonNum: numOrNull(b.seasonNum),
          episodeNum: numOrNull(b.episodeNum),
          keepWatched,
          deletedAt,
          requestedBy,
          appliedLocallyAt: when.marker,
        });
      }

      // Ensure watched-archived library record is synced even if this peer didn't hold a local copy
      // (a snapshot never removes a playable local file; it only merges the watched flag).
      if (keepWatched && Array.isArray(b.snapshots)) {
        for (const snap of b.snapshots.slice(0, MAX_TOMBSTONES_PER_SYNC)) {
          if (!snap || !snap.canonicalKey || snap.category === 'adult') continue;
          upsertArchivedMediaItem(snap as ArchivedItemSnapshot, `peer:${requestedBy}`);
        }
      }

      if (sub.outcome === 'queued') {
        return res.status(202).json({
          ...rem,
          queued: true,
          requestId: sub.requestId,
          message: `Removal request is waiting for approval on ${rem.nodeLabel}`,
        });
      }

      if (sub.outcome === 'applied') {
        emitHubEvent('library', {
          action: 'peer_files_removed',
          canonicalKey: typeof b.canonicalKey === 'string' ? b.canonicalKey : '',
          title: rem.primaryItem?.title || '',
          freedBytes: rem.freedBytes,
          trashedCount: rem.trashedPaths.length,
          requestedBy,
        });
      }

      res.json(rem);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // COR-21: metadata-only purge of archived (file-less) rows. Never trashes a file, never queues a removal,
  // never writes a tombstone, and leaves any row that still has files alone.
  router.post('/remote/forget-archived', requirePeerAuth, (req, res) => {
    const b = req.body ?? {};
    const category = typeof b.category === 'string' ? b.category.trim() : '';
    if (category.toLowerCase() === 'adult') {
      return res.status(400).json({ ok: false, error: 'Unsupported media category' });
    }
    try {
      const remoteId = typeof b.remoteId === 'string' && b.remoteId.trim() ? b.remoteId.trim() : '';
      const result = remoteId
        ? forgetLocalArchivedItems({ itemId: remoteId })
        : forgetLocalArchivedItems({ canonicalKey: typeof b.canonicalKey === 'string' ? b.canonicalKey : '', category });
      if (result.ambiguous) {
        return res.status(409).json({ ok: false, ambiguous: true, error: 'Not uniquely identified on this hub' });
      }
      if (result.forgotten > 0) {
        emitHubEvent('library', { action: 'forget_archived', title: result.titles[0] || '' });
      }
      res.json({
        ok: true,
        nodeName: getVault().nodeName,
        nodeLabel: getVault().nodeLabel,
        forgotten: result.forgotten,
        keptPlayable: result.keptPlayable,
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/remote/download', requirePeerAuth, async (req, res) => {
    const { mediaType, title, platform, magnetUrl, downloadUrl } = req.body ?? {};
    if (mediaType === 'adult') return res.status(400).json({ error: 'Unsupported media type' });
    try {
      const downloadDir = resolveDownloadDir(String(mediaType || 'movie'), platform);
      const q = await queueTorrent({ magnetUrl, downloadUrl, downloadDir });
      emitHubEvent('downloads', { action: 'peer_grab', mediaType: String(mediaType || 'movie'), title: title || 'Release' });
      res.json({
        ok: true,
        engine: q.engine,
        downloadDir,
        message: `Queued "${title || 'Release'}" on ${getVault().nodeLabel} (${q.engineLabel})`,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return router;
}

/**
 * Background sync period (PERF-3). Interactive changes are pushed as they happen (playback pushes, debounced
 * watchlist/rating syncs, removal requests), so this loop is only a safety net: 5 minutes by default,
 * MEDIAHUB_PEER_SYNC_INTERVAL_MS (milliseconds, at least 30 s) to change it.
 */
export function resolvePeerSyncIntervalMs(): number {
  const n = Number(process.env.MEDIAHUB_PEER_SYNC_INTERVAL_MS);
  if (!Number.isFinite(n) || n <= 0) return 5 * 60_000;
  return Math.max(30_000, Math.floor(n));
}

export function startPeerMeshSyncLoop(): void {
  if (getVault().peers.length === 0) return;
  // Initial catalog + state sync shortly after startup
  setTimeout(() => {
    syncStateWithPeers().catch(() => {});
  }, 2500);

  const timer = setInterval(() => {
    syncStateWithPeers().catch(() => {});
  }, resolvePeerSyncIntervalMs());
  timer.unref?.();
}

export function resetPeerMeshStateForTests(): void {
  peerCache.clear();
  markPeerCacheChanged();
  catalogRefreshInFlight.clear();
  outboundSyncState.clear();
  inboundSyncAck.clear();
  servedSyncState.clear();
  stateSyncStatus.clear();
  if (stateSyncTimer) clearTimeout(stateSyncTimer);
  stateSyncTimer = null;
  pullJobs.clear();
  peerTableReady = false;
  lastRefreshKick = 0;
}
