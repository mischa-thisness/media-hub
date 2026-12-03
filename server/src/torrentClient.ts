import fs from 'fs';
import net from 'net';
import path from 'path';
import {
  detectInstalledTorrentClients,
  DOWNLOADS_TOR,
  IS_WINDOWS,
  isPathInside,
  MEDIA_ROOT,
  startTransmissionBackground,
} from './platform.js';
import { listCustomSources } from './customSources.js';
import { safeFetch } from './safeFetch.js';
import { withCustomSourceApiKey, withProwlarrApiKey } from './secretUrl.js';
import { enrichMagnetWithTrackers, getVault, readCachedTrackerLines, transmissionRpc } from './vault.js';

export type TorrentEngine = 'transmission';
export type TorrentClientPref = 'transmission';

export interface UnifiedTorrent {
  id: string;
  rawId: number;
  engine: TorrentEngine;
  name: string;
  status: number; // 0=stopped/paused, 2=checking, 4=downloading, 6=seeding
  stateLabel: string;
  percentDone: number;
  rateDownload: number;
  rateUpload: number;
  eta: number;
  totalSize: number;
  leftUntilDone: number;
  downloadDir: string;
  uploadRatio: number;
  peersConnected: number;
  errorString: string;
  playablePath: string | null;
  addedDate: number;
}

export interface UnifiedDownloadsSnapshot {
  preferredClient: TorrentClientPref;
  activeEngine: TorrentEngine | null;
  engines: {
    transmission: { online: boolean; installed: boolean; url: string };
  };
  torrents: UnifiedTorrent[];
  downloadSpeed: number;
  uploadSpeed: number;
  activeCount: number;
  ratioLimit: number | null;
  idleLimitMin: number | null;
  error?: string;
}

const PLAYABLE_EXTS = new Set(['.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm', '.flac', '.m4b', '.mp3', '.m4a']);
const MEDIA_TORRENT_EXTS = new Set([
  '.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm', '.ts', '.m2ts',
  '.flac', '.m4b', '.mp3', '.m4a', '.opus', '.ogg',
  '.epub', '.pdf', '.cbz', '.cbr', '.mobi', '.azw3',
]);

export function getTorrentClientPref(): TorrentClientPref {
  return 'transmission';
}

export function setTorrentClientPref(_pref: TorrentClientPref): TorrentClientPref {
  return 'transmission';
}

export async function isTransmissionOnline(): Promise<boolean> {
  try {
    await transmissionRpc('session-stats');
    return true;
  } catch {
    return false;
  }
}

function mapTransState(status: number): string {
  switch (status) {
    case 0:
      return 'Paused';
    case 1:
    case 2:
      return 'Checking';
    case 3:
    case 4:
      return 'Downloading';
    case 5:
    case 6:
      return 'Seeding';
    default:
      return 'Active';
  }
}

function pickPlayableFile(downloadDir: string, files: Array<{ name?: string; size?: number; length?: number }>): string | null {
  if (!downloadDir || !Array.isArray(files) || files.length === 0) return null;
  const candidates = files
    .filter((f) => PLAYABLE_EXTS.has(path.extname(String(f.name || '')).toLowerCase()))
    .sort((a, b) => Number(b.length ?? b.size ?? 0) - Number(a.length ?? a.size ?? 0));
  if (!candidates[0]) return null;
  const full = path.join(downloadDir, String(candidates[0].name));
  return fs.existsSync(full) ? full : null;
}

async function fetchTransmissionDownloads(): Promise<{
  torrents: UnifiedTorrent[];
  downloadSpeed: number;
  uploadSpeed: number;
  activeCount: number;
  ratioLimit: number | null;
  idleLimitMin: number | null;
}> {
  const [torrentsRes, statsRes, sessRes] = await Promise.all([
    transmissionRpc('torrent-get', {
      fields: [
        'id', 'name', 'status', 'percentDone', 'rateDownload', 'rateUpload',
        'eta', 'totalSize', 'leftUntilDone', 'downloadDir', 'uploadRatio',
        'peersConnected', 'errorString', 'addedDate', 'files',
      ],
    }),
    transmissionRpc('session-stats'),
    transmissionRpc('session-get'),
  ]);
  const torrents: UnifiedTorrent[] = (torrentsRes?.arguments?.torrents ?? []).map((t: any) => ({
    id: `tr:${t.id}`,
    rawId: Number(t.id),
    engine: 'transmission' as const,
    name: String(t.name || 'Torrent'),
    status: Number(t.status ?? 0),
    stateLabel: mapTransState(Number(t.status ?? 0)),
    percentDone: Number(t.percentDone ?? 0),
    rateDownload: Number(t.rateDownload ?? 0),
    rateUpload: Number(t.rateUpload ?? 0),
    eta: Number(t.eta ?? -1),
    totalSize: Number(t.totalSize ?? 0),
    leftUntilDone: Number(t.leftUntilDone ?? 0),
    downloadDir: String(t.downloadDir || ''),
    uploadRatio: Number(t.uploadRatio ?? 0),
    peersConnected: Number(t.peersConnected ?? 0),
    errorString: String(t.errorString || ''),
    playablePath: pickPlayableFile(String(t.downloadDir || ''), t.files || []),
    addedDate: Number(t.addedDate ?? 0),
  }));
  const stats = statsRes?.arguments ?? {};
  const sess = sessRes?.arguments ?? {};
  return {
    torrents,
    downloadSpeed: Number(stats.downloadSpeed ?? 0),
    uploadSpeed: Number(stats.uploadSpeed ?? 0),
    activeCount: Number(stats.activeTorrentCount ?? 0),
    ratioLimit: sess.seedRatioLimited ? Number(sess.seedRatioLimit) : null,
    idleLimitMin: sess['idle-seeding-limit-enabled'] ? Number(sess['idle-seeding-limit']) : null,
  };
}

export async function getTorrentClientsStatus() {
  const installed = detectInstalledTorrentClients();
  const transOnline = await isTransmissionOnline();
  const transPort = (() => {
    try {
      return Number(new URL(getVault().transmissionRpcUrl).port || 9091);
    } catch {
      return 9091;
    }
  })();

  return {
    preferred: 'transmission' as TorrentClientPref,
    activeEngine: transOnline ? ('transmission' as TorrentEngine) : null,
    transmission: {
      online: transOnline,
      installed: installed.transmission.installed,
      port: transPort,
      url: `http://localhost:${transPort}/transmission/web/`,
    },
  };
}

export async function getUnifiedDownloads(): Promise<UnifiedDownloadsSnapshot> {
  const status = await getTorrentClientsStatus();
  const trRes = status.transmission.online ? await fetchTransmissionDownloads().catch(() => null) : null;
  const torrents: UnifiedTorrent[] = [...(trRes?.torrents ?? [])].sort(
    (a, b) => (b.addedDate ?? 0) - (a.addedDate ?? 0)
  );

  return {
    preferredClient: 'transmission',
    activeEngine: status.activeEngine,
    engines: {
      transmission: {
        online: status.transmission.online,
        installed: status.transmission.installed,
        url: status.transmission.url,
      },
    },
    torrents,
    downloadSpeed: trRes?.downloadSpeed ?? 0,
    uploadSpeed: trRes?.uploadSpeed ?? 0,
    activeCount: trRes?.activeCount ?? 0,
    ratioLimit: trRes?.ratioLimit ?? null,
    idleLimitMin: trRes?.idleLimitMin ?? null,
  };
}

export async function startTorrentEngine(_engine?: TorrentEngine): Promise<{ engine: TorrentEngine; online: boolean }> {
  if (!(await isTransmissionOnline())) {
    await startTransmissionBackground().catch(() => {});
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 450));
      if (await isTransmissionOnline()) {
        syncTrackersToTorrentClients(readCachedTrackerLines()).catch(() => {});
        return { engine: 'transmission', online: true };
      }
    }
  }
  const online = await isTransmissionOnline();
  if (online) {
    syncTrackersToTorrentClients(readCachedTrackerLines()).catch(() => {});
  }
  return { engine: 'transmission', online };
}

export const TORRENT_HASH_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const MAX_TORRENT_BYTES = 10 * 1024 * 1024; // 10 MB ceiling for fetched .torrent payloads

export function isValidTorrentHash(value: string): boolean {
  return TORRENT_HASH_RE.test(String(value || '').trim());
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC 1918 10.0.0.0/8
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC 1918 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (ip === '::' || ip === '::1') return true;

  // IPv4-mapped IPv6 dotted form: ::ffff:127.0.0.1
  const mappedDot = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mappedDot) return isBlockedIpv4(mappedDot[1]);

  // IPv4-mapped IPv6 hex form (URL parser normalizes ::ffff:127.0.0.1 -> ::ffff:7f00:1)
  const mappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isBlockedIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }

  const firstGroup = ip.startsWith('::') ? 0 : parseInt(ip.split(':')[0] || '0', 16);
  if (!Number.isFinite(firstGroup)) return true;
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local Address (ULA)
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  return false;
}

export function isBlockedNetworkHost(rawHostname: string): boolean {
  const host = String(rawHostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.ts.net')
  ) {
    return true;
  }
  const ipKind = net.isIP(host);
  if (ipKind === 4) return isBlockedIpv4(host);
  if (ipKind === 6) return isBlockedIpv6(host);
  return false;
}

export function validateDownloadUrl(rawUrl: string, opts: { allowLocalProwlarr?: boolean } = {}): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Unsupported download URL scheme');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const allowLocalProwlarr = opts.allowLocalProwlarr !== false;
  if (
    allowLocalProwlarr &&
    (host === '127.0.0.1' || host === 'localhost' || host === '::1') &&
    parsed.port === '9696'
  ) {
    return parsed;
  }
  if (isBlockedNetworkHost(host)) {
    throw new Error('Forbidden download URL host (private, loopback, Tailscale, or metadata address)');
  }
  return parsed;
}

async function readResponseBytesWithLimit(resp: globalThis.Response, maxBytes: number): Promise<Buffer> {
  const contentLen = Number(resp.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`Torrent payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }
  if (!resp.body) return Buffer.alloc(0);
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Torrent payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  }
  return Buffer.concat(chunks);
}

export async function controlUnifiedTorrent(
  rawIdOrPrefixed: string,
  action: 'pause' | 'resume' | 'remove',
  deleteData = false,
  _engineHint?: TorrentEngine
): Promise<{ ok: boolean; engine: TorrentEngine }> {
  let idPart = String(rawIdOrPrefixed || '').trim();
  if (idPart.startsWith('tr:') || idPart.startsWith('qb:')) {
    idPart = idPart.slice(3);
  }
  const rpcId: number | string = isValidTorrentHash(idPart) ? idPart.toLowerCase() : Number(idPart);
  if (typeof rpcId === 'number' && !Number.isFinite(rpcId)) {
    throw new Error('Invalid Transmission torrent id (expected numeric id or 40/64-char hex infohash)');
  }
  if (action === 'pause') {
    await transmissionRpc('torrent-stop', { ids: [rpcId] });
  } else if (action === 'resume') {
    await transmissionRpc('torrent-start', { ids: [rpcId] });
  } else {
    await transmissionRpc('torrent-remove', { ids: [rpcId], 'delete-local-data': deleteData });
  }
  return { ok: true, engine: 'transmission' };
}

async function ensureTransmissionOnlineForQueue(): Promise<void> {
  if (await isTransmissionOnline()) return;
  const started = await startTorrentEngine('transmission');
  if (!started.online) {
    throw new Error('Transmission RPC (port 9091) is offline — start Transmission and retry');
  }
}

export async function queueTorrent(opts: {
  magnetUrl?: string;
  downloadUrl?: string;
  downloadDir: string;
  engine?: TorrentEngine;
}): Promise<{ engine: TorrentEngine; engineLabel: string }> {
  await ensureTransmissionOnlineForQueue();
  const engine: TorrentEngine = 'transmission';
  const engineLabel = 'Transmission';

  if (opts.magnetUrl) {
    if (!opts.magnetUrl.trim().toLowerCase().startsWith('magnet:')) {
      throw new Error('Invalid magnet URL');
    }
    const enriched = enrichMagnetWithTrackers(opts.magnetUrl);
    await transmissionRpc('torrent-add', { filename: enriched, 'download-dir': opts.downloadDir });
    return { engine, engineLabel };
  }

  if (!opts.downloadUrl) throw new Error('Release has no magnet or torrent link');

  // SEC-6: Prowlarr links are stored and shared without their apikey; re-attach it only for this server-side fetch.
  const prowlarrBase = (process.env.PROWLARR_URL || 'http://127.0.0.1:9696').replace(/\/+$/, '');
  // Same for a keyed user-configured Torznab source: its key goes back only to that source's own origin.
  const keyedUrl = withCustomSourceApiKey(
    withProwlarrApiKey(opts.downloadUrl, prowlarrBase, getVault().prowlarrKey),
    listCustomSources({ includeSecrets: true, adapter: 'torznab', enabledOnly: true })
  );
  let currentUrl = validateDownloadUrl(keyedUrl).toString();
  let dlResp: globalThis.Response | null = null;
  for (let hop = 0; hop <= 2; hop++) {
    // safeFetch re-checks the resolved address of every hop and pins the socket to it (SEC-14).
    dlResp = await safeFetch(currentUrl, {
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
      allowLocalProwlarr: true,
      maxBytes: MAX_TORRENT_BYTES,
    });
    const loc = dlResp.headers.get('location') ?? '';
    if (loc.toLowerCase().startsWith('magnet:')) {
      const enriched = enrichMagnetWithTrackers(loc);
      await transmissionRpc('torrent-add', { filename: enriched, 'download-dir': opts.downloadDir });
      return { engine, engineLabel };
    }
    if (dlResp.status >= 300 && dlResp.status < 400 && loc) {
      if (hop === 2) throw new Error('Too many redirects while fetching .torrent file');
      const nextUrl = new URL(loc, currentUrl).toString();
      currentUrl = validateDownloadUrl(nextUrl).toString();
      continue;
    }
    break;
  }

  if (!dlResp || !dlResp.ok) {
    throw new Error(`Torrent download failed (HTTP ${dlResp?.status ?? 0})`);
  }
  const buf = await readResponseBytesWithLimit(dlResp, MAX_TORRENT_BYTES);
  if (buf.length < 32 || buf[0] !== 0x64) {
    throw new Error('Indexer returned an invalid .torrent file');
  }
  await transmissionRpc('torrent-add', { metainfo: buf.toString('base64'), 'download-dir': opts.downloadDir });
  return { engine, engineLabel };
}

export interface ActiveTorrentFiles {
  /**
   * false when Transmission could not be asked (offline, restarting, RPC error, auth failure,
   * malformed reply). The sets are then empty and MUST NOT be read as "nothing is in use".
   */
  ok: boolean;
  error?: string;
  /** Files of torrents that are not complete yet (any status, including paused). */
  downloading: Set<string>;
  /** Files of complete torrents Transmission still holds (seeding, queued or paused). */
  seeding: Set<string>;
  /** Top-level file or folder of every torrent Transmission knows, whatever its status. */
  roots: Set<string>;
}

/**
 * Collects the files Transmission holds so the auto-organizer never moves incomplete
 * files, uses zero-copy clones/hardlinks for anything a torrent still references, and
 * never cleans up a torrent's folder. Returns ok:false (instead of empty sets) when
 * Transmission's state is unknown, so callers can skip destructive work.
 */
export async function getActiveTorrentFiles(): Promise<ActiveTorrentFiles> {
  const downloading = new Set<string>();
  const seeding = new Set<string>();
  const roots = new Set<string>();

  let torrents: any[];
  try {
    const res = await transmissionRpc('torrent-get', { fields: ['status', 'percentDone', 'downloadDir', 'files'] });
    if (!Array.isArray(res?.arguments?.torrents)) {
      throw new Error('Transmission returned no torrent list');
    }
    torrents = res.arguments.torrents;
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err || 'Transmission unreachable'), downloading, seeding, roots };
  }

  for (const t of torrents) {
    const dir = String(t?.downloadDir || '');
    if (!dir || !Array.isArray(t.files)) continue;
    const isDone = (t.percentDone ?? 0) >= 1;
    for (const f of t.files) {
      const rel = String(f?.name || '');
      if (!rel) continue;
      const full = path.resolve(path.join(dir, rel));
      // A complete torrent that is paused (status 0) still owns its data: resuming it must not find "No data found".
      if (!isDone) downloading.add(full);
      else seeding.add(full);
      const top = rel.replace(/\\/g, '/').split('/').filter(Boolean)[0];
      if (top) roots.add(path.resolve(path.join(dir, top)));
    }
  }

  return { ok: true, downloading, seeding, roots };
}

export async function syncTrackersToTorrentClients(lines: string[]): Promise<void> {
  if (lines.length === 0) return;
  const joinedBlank = lines.join('\n\n');
  await transmissionRpc('session-set', { 'default-trackers': joinedBlank }).catch(() => {});
}

/** A Transmission torrent whose real media files all belong to a set of library files about to be removed. */
export interface MatchedTransmissionTorrent {
  id: number;
  name: string;
  /** The given removal files (as passed in) this torrent's media files matched; it depends on all of them. */
  matchedFiles: string[];
  /** Top-level file or folder of the torrent inside Downloads/tor (its seed copy), if any. */
  seedPath: string | null;
  /**
   * The torrent's own media files inside the Media library that are not themselves among the removal files:
   * release copies the organizer hardlinked/cloned into place while seeding (COR-4). Empty when seedPath is set.
   */
  seedFiles: string[];
}

/**
 * Read-only: find the Transmission torrents whose primary media files ALL belong to `removedFiles` (by exact
 * path, NTFS/APFS inode/hardlink, or identical size for APFS zero-copy clones). Must run while the files are
 * still on disk. Nothing is changed in Transmission; see detachTransmissionTorrents.
 */
export async function findMatchingTransmissionTorrents(removedFiles: string[]): Promise<MatchedTransmissionTorrent[]> {
  if (removedFiles.length === 0) return [];

  const normPath = (p: string) => (IS_WINDOWS ? path.resolve(p).toLowerCase() : path.resolve(p));
  const targetPaths = new Map<string, string>();
  const targetInodes = new Map<string, string>();
  const targetSizes = new Map<number, string[]>();

  for (const fp of removedFiles) {
    if (!fp) continue;
    const resolved = path.resolve(fp);
    targetPaths.set(normPath(resolved), fp);
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        if (st.ino) targetInodes.set(`${st.dev}:${st.ino}`, fp);
        if (st.size >= 25 * 1024 * 1024) targetSizes.set(st.size, [...(targetSizes.get(st.size) ?? []), fp]);
      }
    } catch {
      // ignore missing file
    }
  }

  let torrents: any[] = [];
  try {
    const res = await transmissionRpc('torrent-get', {
      fields: ['id', 'name', 'downloadDir', 'files', 'percentDone'],
    });
    torrents = Array.isArray(res?.arguments?.torrents) ? res.arguments.torrents : [];
  } catch {
    return [];
  }

  const matches: MatchedTransmissionTorrent[] = [];

  for (const t of torrents) {
    const dir = String(t.downloadDir || '');
    const files: Array<{ name?: string; length?: number }> = Array.isArray(t.files) ? t.files : [];
    if (!dir || files.length === 0) continue;

    // Identify substantive media files in this torrent (ignore tiny samples/.nfo/.txt when a full video exists)
    const allMediaEntries = files.filter((f) => MEDIA_TORRENT_EXTS.has(path.extname(String(f.name || '')).toLowerCase()));
    const hasLargeVideo = allMediaEntries.some((f) => {
      const ext = path.extname(String(f.name || '')).toLowerCase();
      return ['.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm', '.ts', '.m2ts'].includes(ext) && Number(f.length ?? 0) >= 25 * 1024 * 1024;
    });
    const mediaEntries = allMediaEntries.filter((f) => {
      const ext = path.extname(String(f.name || '')).toLowerCase();
      const len = Number(f.length ?? 0);
      if (hasLargeVideo && ['.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm', '.ts', '.m2ts'].includes(ext) && len > 0 && len < 25 * 1024 * 1024) {
        return false;
      }
      return true;
    });
    if (mediaEntries.length === 0) continue;

    let matchedCount = 0;
    const matchedFiles = new Set<string>();
    const copiesInLibrary: string[] = [];
    for (const mf of mediaEntries) {
      const full = path.resolve(path.join(dir, String(mf.name || '')));
      const byPath = targetPaths.get(normPath(full));
      if (byPath) {
        matchedCount++;
        matchedFiles.add(byPath);
        continue;
      }
      try {
        const st = fs.statSync(full);
        const byInode = st.ino ? targetInodes.get(`${st.dev}:${st.ino}`) : undefined;
        if (byInode) {
          matchedCount++;
          matchedFiles.add(byInode);
          if (isPathInside(full, MEDIA_ROOT)) copiesInLibrary.push(full);
          continue;
        }
        // APFS copy-on-write clones have distinct inodes but identical exact byte length (>25MB)
        if (st.isFile() && st.size >= 25 * 1024 * 1024 && targetSizes.has(st.size)) {
          matchedCount++;
          for (const f of targetSizes.get(st.size) ?? []) matchedFiles.add(f);
          if (isPathInside(full, MEDIA_ROOT)) copiesInLibrary.push(full);
          continue;
        }
      } catch {
        // file already gone
      }
    }

    // Only detach torrent if ALL of its real media files are being removed (protects partial season packs!)
    if (matchedCount === mediaEntries.length) {
      const tid = Number(t.id);
      if (!Number.isFinite(tid)) continue;
      // The top-level torrent file or folder inside DOWNLOADS_TOR goes to the recoverable OS Trash after detaching
      let seedPath: string | null = null;
      const firstRel = String(files[0].name || '').replace(/\\/g, '/').split('/')[0];
      if (firstRel) {
        const topTarget = path.resolve(path.join(dir, firstRel));
        if (fs.existsSync(topTarget) && isPathInside(topTarget, DOWNLOADS_TOR)) seedPath = topTarget;
      }
      matches.push({
        id: tid,
        name: String(t.name || `Torrent ${tid}`),
        matchedFiles: Array.from(matchedFiles),
        seedPath,
        seedFiles: seedPath ? [] : copiesInLibrary,
      });
    }
  }

  return matches;
}

/** Remove these torrents from Transmission (never their data); returns the ones that were removed. */
export async function detachTransmissionTorrents(matches: MatchedTransmissionTorrent[]): Promise<MatchedTransmissionTorrent[]> {
  const removed: MatchedTransmissionTorrent[] = [];
  for (const m of matches) {
    try {
      await transmissionRpc('torrent-remove', { ids: [m.id], 'delete-local-data': false });
      removed.push(m);
    } catch {
      // ignore RPC failure: the torrent stays managed and its seed copy is not trashed
    }
  }
  return removed;
}

/**
 * Find and detach in one step (see findMatchingTransmissionTorrents). Callers that trash files should find
 * first, trash, and detach only the torrents whose files were all trashed (COR-33), as mediaRemoval does.
 */
export async function detachMatchingTransmissionTorrents(removedFiles: string[]): Promise<{
  removedTorrents: Array<{ id: number; name: string }>;
  seedPathsToTrash: string[];
}> {
  const removed = await detachTransmissionTorrents(await findMatchingTransmissionTorrents(removedFiles));
  return {
    removedTorrents: removed.map((m) => ({ id: m.id, name: m.name })),
    seedPathsToTrash: removed.flatMap((m) => (m.seedPath ? [m.seedPath] : [])),
  };
}
