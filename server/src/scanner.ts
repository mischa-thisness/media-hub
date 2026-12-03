import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { SQLInputValue } from 'node:sqlite';
import { promisify } from 'util';
import {
  buildCanonicalKey,
  getDb,
  getSetting,
  listSeedClones,
  rehydrateArchivedItemIfPresent,
  retireMissingMediaItem,
} from './db.js';
import {
  DOWNLOADS_TOR,
  GAME_DOWNLOADS_ROOT,
  GAMES_ROOT,
  IS_WINDOWS,
  MEDIA_ROOT,
  MEDIA_ROOT_IS_CUSTOM,
  resolveFfmpeg,
  resolveFfprobe,
} from './platform.js';
import { parseEpisodeName, type EpisodeKind } from './episodeName.js';
import { isAdultReleaseTitle } from './torrentIndex.js';
import { fetchJson, hasTmdbCredentials, THUMBS_DIR } from './vault.js';
import { readZipEntryBuffer, readZipEntryText } from './zip.js';

const execFileAsync = promisify(execFile);

const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm', '.ts', '.m2ts']);
const AUDIO_EXTS = new Set(['.flac', '.m4a', '.mp3', '.aac', '.opus', '.ogg', '.wav', '.alac']);
const AUDIOBOOK_EXTS = new Set(['.m4b', '.mp3', '.m4a', '.flac', '.opus', '.ogg']);
const EBOOK_EXTS = new Set(['.epub', '.pdf', '.cbz', '.cbr', '.mobi', '.azw3']);
const SUB_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);

const ROM_EXT_CORE: Record<string, { core: string; system: string }> = {
  '.nes': { core: 'nes', system: 'NES' },
  '.sfc': { core: 'snes', system: 'SNES' },
  '.smc': { core: 'snes', system: 'SNES' },
  '.gba': { core: 'gba', system: 'Game Boy Advance' },
  '.gbc': { core: 'gb', system: 'Game Boy Color' },
  '.gb': { core: 'gb', system: 'Game Boy' },
  '.n64': { core: 'n64', system: 'Nintendo 64' },
  '.z64': { core: 'n64', system: 'Nintendo 64' },
  '.v64': { core: 'n64', system: 'Nintendo 64' },
  '.nds': { core: 'nds', system: 'Nintendo DS' },
  '.md': { core: 'segaMD', system: 'Sega Genesis' },
  '.gen': { core: 'segaMD', system: 'Sega Genesis' },
  '.bin': { core: 'psx', system: 'PlayStation' },
  '.cue': { core: 'psx', system: 'PlayStation' },
  '.chd': { core: 'psx', system: 'PlayStation' },
  '.iso': { core: 'psx', system: 'PlayStation' },
};

const TMDB_POSTER = 'https://image.tmdb.org/t/p/w500';
const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/w1280';
const TMDB_STILL = 'https://image.tmdb.org/t/p/w780';

function hashId(prefix: string, raw: string): string {
  return `${prefix}_${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}`;
}

function safeStat(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

export interface GameFileClass {
  kind: 'native' | 'rom' | 'installer';
  system: string;
  core: string | null;
  /** True for executables / installers that arrived through a download and were never approved by the user. */
  quarantined: boolean;
}

/**
 * Classify a file found under Media/Games (`staged` false) or under the game download staging folder
 * (`staged` true). Staged content came from a torrent somebody queued, possibly a peer or an agent, so it is
 * never 'native' (launchable): ROM images stay playable in the sandboxed in-browser emulator, executables and
 * installers are listed as quarantined so the user can review them, and shortcut / script files are ignored.
 */
export function classifyGameFile(ext: string, staged: boolean, isWindows: boolean = IS_WINDOWS): GameFileClass | null {
  const e = ext.toLowerCase();
  if (ROM_EXT_CORE[e]) {
    return { kind: 'rom', system: ROM_EXT_CORE[e].system, core: ROM_EXT_CORE[e].core, quarantined: false };
  }
  if (staged) {
    if (['.app', '.exe', '.msi', '.dmg', '.pkg'].includes(e)) {
      return { kind: 'installer', system: 'Downloaded - review before installing', core: null, quarantined: true };
    }
    return null;
  }
  if (e === '.app') return { kind: 'native', system: 'macOS App', core: null, quarantined: false };
  if (isWindows && ['.exe', '.lnk', '.url', '.bat'].includes(e)) {
    return { kind: 'native', system: e === '.url' ? 'Steam / PC Shortcut' : 'Windows PC', core: null, quarantined: false };
  }
  if (['.dmg', '.pkg', '.exe', '.msi'].includes(e)) {
    return {
      kind: 'installer',
      system: isWindows ? 'Windows Installer' : e === '.exe' ? 'PC (CrossOver)' : 'macOS Installer',
      core: null,
      quarantined: false,
    };
  }
  return null;
}

/**
 * Collect every indexable file under `dir`. A directory that is missing or cannot be read (an unmounted
 * drive, a NAS that is offline, EBUSY/EPERM on Windows) is added to `unreadable` when that set is given, so
 * the scan can tell "this folder is empty" apart from "this folder could not be listed" (COR-6).
 */
function walkFiles(dir: string, out: string[] = [], rootDir = dir, unreadable?: Set<string>): string[] {
  if (!fs.existsSync(dir)) {
    unreadable?.add(dir);
    return out;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    unreadable?.add(dir);
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    // Never index Transmission's incomplete staging folder!
    if (dir === DOWNLOADS_TOR && entry.name.toLowerCase() === 'incom') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase().endsWith('.app')) {
        out.push(full);
      } else {
        walkFiles(full, out, rootDir, unreadable);
      }
    } else if (entry.isFile()) {
      if (entry.name.toLowerCase().endsWith('.part')) continue;
      out.push(full);
    }
  }
  return out;
}

function parseVideoFilename(
  filePath: string,
  inTvFolder = false
): {
  cleanTitle: string;
  year: string;
  season: number | null;
  episode: number | null;
  isTv: boolean;
  /** How the episode number was found (COR-5); only set for TV. */
  episodeKind?: EpisodeKind;
  airDate?: string;
} {
  const base = path.basename(filePath, path.extname(filePath));
  const parentName = path.basename(path.dirname(filePath));

  // S01E02, 1x02, a bare S01E02, and inside TV also Season NN/02, absolute numbers and air dates.
  const ep = parseEpisodeName(filePath, { inTvFolder });
  if (ep) {
    return {
      cleanTitle: ep.show || base,
      year: ep.year,
      season: ep.season,
      episode: ep.episode,
      isTv: true,
      episodeKind: ep.kind,
      ...(ep.airDate ? { airDate: ep.airDate } : {}),
    };
  }

  // Movie parsing: prefer clean parent folder name like "The End of Oak Street (2026)" or "Spider-Man Brand New Day (2026) [1080p]..."
  const sourceStr = !['Movies', 'tor', 'TV', 'Downloads'].includes(parentName) ? parentName : base;
  const yrMatch = sourceStr.match(/(?:^|[.\s(_-])((?:19|20)\d{2})(?:$|[.\s)_\]-])/);
  const year = yrMatch ? yrMatch[1] : '';
  let titlePart = yrMatch && yrMatch.index != null ? sourceStr.slice(0, yrMatch.index) : sourceStr;
  titlePart = titlePart
    .replace(/\[.*?\]/g, ' ')
    .replace(/\b(2160p|1080p|720p|480p|4k|uhd|webrip|web-dl|web|bluray|bdrip|remux|hdr10?|dv|x264|x265|h264|h265|hevc|av1|aac\d*\.?\d*|ac3|eac3|truehd|atmos|dts|multi)\b/gi, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { cleanTitle: titlePart || base, year, season: null, episode: null, isTv: false };
}

function findSidecarSubtitles(videoPath: string): Array<{ label: string; path: string }> {
  const dir = path.dirname(videoPath);
  const subs: Array<{ label: string; path: string }> = [];
  const checkDirs = [dir, path.join(dir, 'Subs'), path.join(dir, 'Subtitles')];
  for (const d of checkDirs) {
    if (!fs.existsSync(d)) continue;
    try {
      for (const f of fs.readdirSync(d)) {
        const ext = path.extname(f).toLowerCase();
        if (SUB_EXTS.has(ext)) {
          subs.push({ label: path.basename(f, ext), path: path.join(d, f) });
        }
      }
    } catch {
      // ignore
    }
  }
  return subs.slice(0, 12);
}

async function ffprobeFile(filePath: string): Promise<{
  durationSec: number;
  videoCodec: string;
  videoRes: string;
  audioCodec: string;
  tags: Record<string, string>;
}> {
  const ffprobeBin = resolveFfprobe();
  if (!ffprobeBin) {
    return { durationSec: 0, videoCodec: '', videoRes: '', audioCodec: '', tags: {} };
  }
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 8000, windowsHide: true }
    );
    const data = JSON.parse(stdout || '{}');
    const streams: any[] = data.streams ?? [];
    const vStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
    const aStream = streams.find((s) => s.codec_type === 'audio');
    const dur = Math.floor(parseFloat(data.format?.duration ?? '0') || 0);

    let videoRes = '';
    if (vStream?.height) {
      const h = Number(vStream.height);
      const w = Number(vStream.width ?? 0);
      if (h >= 2000 || w >= 3800) videoRes = '4K UHD';
      else if (h >= 1000) videoRes = '1080p';
      else if (h >= 680) videoRes = '720p';
      else videoRes = `${h}p`;
    }

    const vMap: Record<string, string> = { h264: 'H.264', hevc: 'HEVC', h265: 'HEVC', av1: 'AV1', vp9: 'VP9' };
    const aMap: Record<string, string> = { truehd: 'TrueHD', eac3: 'EAC3', ac3: 'AC3', aac: 'AAC', dts: 'DTS', flac: 'FLAC', opus: 'Opus', mp3: 'MP3' };
    const videoCodec = vStream?.codec_name ? (vMap[vStream.codec_name.toLowerCase()] ?? vStream.codec_name.toUpperCase()) : '';
    const audioCodec = aStream?.codec_name ? (aMap[aStream.codec_name.toLowerCase()] ?? aStream.codec_name.toUpperCase()) : '';
    const rawTags = data.format?.tags ?? {};
    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawTags)) {
      tags[k.toLowerCase()] = String(v ?? '');
    }
    return { durationSec: dur, videoCodec, videoRes, audioCodec, tags };
  } catch {
    return { durationSec: 0, videoCodec: '', videoRes: '', audioCodec: '', tags: {} };
  }
}

async function generateVideoThumb(filePath: string, outPath: string, durationSec: number): Promise<boolean> {
  if (fs.existsSync(outPath)) return true;
  const ffmpegBin = resolveFfmpeg();
  if (!ffmpegBin) return false;
  const seekSec = durationSec > 30 ? Math.min(180, Math.floor(durationSec * 0.15)) : 5;
  try {
    await execFileAsync(
      ffmpegBin,
      ['-y', '-ss', String(seekSec), '-i', filePath, '-vframes', '1', '-vf', 'scale=640:-2', '-q:v', '4', outPath],
      { timeout: 15000, windowsHide: true }
    );
    return fs.existsSync(outPath);
  } catch {
    return false;
  }
}

async function extractAudioCover(filePath: string, outPath: string): Promise<boolean> {
  if (fs.existsSync(outPath)) return true;
  const ffmpegBin = resolveFfmpeg();
  if (!ffmpegBin) return false;
  try {
    await execFileAsync(
      ffmpegBin,
      ['-y', '-i', filePath, '-an', '-vcodec', 'mjpeg', '-vframes', '1', outPath],
      { timeout: 8000, windowsHide: true }
    );
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 500;
  } catch {
    return false;
  }
}

async function extractEpubInfo(filePath: string, itemId: string): Promise<{ title?: string; author?: string; poster?: string }> {
  try {
    const containerXml = readZipEntryText(filePath, 'META-INF/container.xml');
    const opfPath = containerXml.match(/full-path="([^"]+)"/i)?.[1];
    if (!opfPath) return {};
    const opfXml = readZipEntryText(filePath, opfPath);
    const title = opfXml.match(/<dc:title[^>]*>([^<]+)<\/dc:title>/i)?.[1]?.trim();
    const author = opfXml.match(/<dc:creator[^>]*>([^<]+)<\/dc:creator>/i)?.[1]?.trim();

    // Try extracting cover image
    const coverHref =
      opfXml.match(/<item[^>]+properties="[^"]*cover-image[^"]*"[^>]+href="([^"]+)"/i)?.[1] ??
      opfXml.match(/<item[^>]+id="[^"]*cover[^"]*"[^>]+media-type="image\/[^"]+"[^>]+href="([^"]+)"/i)?.[1];
    let poster: string | undefined;
    if (coverHref) {
      const opfDir = path.posix.dirname(opfPath);
      const entryPath = opfDir === '.' ? decodeURIComponent(coverHref) : path.posix.join(opfDir, decodeURIComponent(coverHref));
      const outPath = path.join(THUMBS_DIR, `${itemId}.jpg`);
      if (!fs.existsSync(outPath)) {
        const imgBuf = readZipEntryBuffer(filePath, entryPath);
        if (imgBuf && imgBuf.length > 500) {
          fs.writeFileSync(outPath, imgBuf);
        }
      }
      if (fs.existsSync(outPath)) poster = `/api/hub/thumb/${itemId}.jpg`;
    }
    return { title, author, poster };
  } catch {
    return {};
  }
}

/**
 * Result of one TMDB lookup. `answered` is true when TMDB replied (with or without a match), so a miss can be
 * remembered; it is false when no key is set or the request failed, and `failed` marks a network/HTTP error.
 */
interface TmdbAnswer<T> {
  meta: T | null;
  answered: boolean;
  failed: boolean;
}

const TMDB_NO_KEY = { meta: null, answered: false, failed: false } as const;

async function enrichTmdb(kind: 'movie' | 'tv', title: string, year: string) {
  if (!hasTmdbCredentials()) return TMDB_NO_KEY;
  try {
    // Also try splitting CamelCase like VisionQuest -> Vision Quest if direct query returns 0 hits
    const queries = [title];
    const splitCamel = title.replace(/([a-z])([A-Z])/g, '$1 $2');
    if (splitCamel !== title) queries.push(splitCamel);

    for (const q of queries) {
      const yrParam = year ? (kind === 'movie' ? `&year=${year}` : `&first_air_date_year=${year}`) : '';
      const url = `https://api.themoviedb.org/3/search/${kind}?query=${encodeURIComponent(q)}${yrParam}`;
      const res = await fetchJson(url, {}, 8000);
      let pick = (res.results ?? [])[0];
      if (!pick && year) {
        const resNoYr = await fetchJson(
          `https://api.themoviedb.org/3/search/${kind}?query=${encodeURIComponent(q)}`,
          {},
          8000
        );
        pick = (resNoYr.results ?? [])[0];
      }
      if (!pick?.id) continue;

      const detail = await fetchJson(
        `https://api.themoviedb.org/3/${kind}/${pick.id}?append_to_response=credits`,
        {},
        8000
      );
      const meta = {
        tmdbId: Number(detail.id),
        title: detail.title || detail.name || title,
        year: String(detail.release_date || detail.first_air_date || year).slice(0, 4),
        overview: detail.overview || '',
        rating: typeof detail.vote_average === 'number' && detail.vote_average > 0 ? Number(detail.vote_average.toFixed(1)) : null,
        genres: (detail.genres ?? []).map((g: any) => g.name).filter(Boolean),
        cast: (detail.credits?.cast ?? []).slice(0, 10).map((c: any) => ({
          id: c.id,
          name: c.name,
          character: c.character || '',
          photo: c.profile_path ? `${TMDB_POSTER}${c.profile_path}` : null,
        })),
        poster: detail.poster_path ? `${TMDB_POSTER}${detail.poster_path}` : null,
        backdrop: detail.backdrop_path ? `${TMDB_BACKDROP}${detail.backdrop_path}` : null,
      };
      return { meta, answered: true, failed: false };
    }
    return { meta: null, answered: true, failed: false };
  } catch {
    // TMDB network errors during a scan are not a "no match": the item is asked again on a later scan.
    return { meta: null, answered: false, failed: true };
  }
}

async function fetchTmdbEpisodeInfo(tmdbShowId: number, season: number, episode: number) {
  if (!hasTmdbCredentials() || !tmdbShowId) return TMDB_NO_KEY;
  try {
    const ep = await fetchJson(
      `https://api.themoviedb.org/3/tv/${tmdbShowId}/season/${season}/episode/${episode}`,
      {},
      8000
    );
    const meta = {
      title: ep.name || `Episode ${episode}`,
      overview: ep.overview || '',
      still: ep.still_path ? `${TMDB_STILL}${ep.still_path}` : null,
      rating: typeof ep.vote_average === 'number' && ep.vote_average > 0 ? Number(ep.vote_average.toFixed(1)) : null,
      airDate: ep.air_date || '',
    };
    return { meta, answered: true, failed: false };
  } catch (err: any) {
    // TMDB answers 404 for an episode it does not know: that is a definitive miss, anything else is a failure.
    const notFound = /HTTP 404\b/.test(String(err?.message ?? ''));
    return { meta: null, answered: notFound, failed: !notFound };
  }
}

/**
 * A library root that exists but is completely empty while the DB still lists at least this many active files
 * under it is treated as unavailable (an unmounted mount point) and not pruned.
 */
const EMPTY_ROOT_GUARD_MIN_ROWS = 3;

/** An unmatched movie, show or episode is asked again at most this often (PERF-1). */
export const TMDB_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

type ScanResult = { scanned: number; addedOrUpdated: number };

let scanning = false;
let lastScanAt = 0;
/** Work done by the last finished scan: ffprobe runs and TMDB requests. Exposed for status and tests. */
let lastScanStats = { probed: 0, tmdbLookups: 0 };
let currentScan: Promise<ScanResult> | null = null;
let queuedScan: Promise<ScanResult> | null = null;

export function getScannerStatus() {
  return { scanning, lastScanAt, rescanQueued: queuedScan !== null, lastScan: { ...lastScanStats } };
}

function startScan(): Promise<ScanResult> {
  scanning = true;
  currentScan = runScan().finally(() => {
    scanning = false;
    currentScan = null;
  });
  return currentScan;
}

/**
 * Scan every library folder. A request made while a scan runs is not dropped: one follow-up scan is queued
 * and every caller that asked during the running scan gets that follow-up's result, so files that landed
 * mid-scan are indexed before the promise resolves.
 */
export function scanAllLibraries(): Promise<ScanResult> {
  if (!currentScan) return startScan();
  if (!queuedScan) {
    queuedScan = currentScan
      .catch(() => undefined)
      .then(() => {
        queuedScan = null;
        return currentScan ?? startScan();
      });
  }
  return queuedScan;
}

async function runScan(): Promise<ScanResult> {
  const db = getDb();
  const now = Date.now();
  const stats = { probed: 0, tmdbLookups: 0 };
  // TMDB is only asked when a key is set, and not again in this scan once a request has failed (offline).
  const tmdb = { keySet: hasTmdbCredentials(), offline: false };
  const canAskTmdb = () => tmdb.keySet && !tmdb.offline;
  const tmdbRetryDue = (attemptedAt: number) => canAskTmdb() && now - (Number(attemptedAt) || 0) >= TMDB_RETRY_MS;
  async function askTmdb<T>(lookup: () => Promise<TmdbAnswer<T>>): Promise<TmdbAnswer<T>> {
    if (!canAskTmdb()) return TMDB_NO_KEY;
    stats.tmdbLookups++;
    const answer = await lookup();
    if (answer.failed) tmdb.offline = true;
    return answer;
  }
  async function runProbe(filePath: string) {
    stats.probed++;
    return ffprobeFile(filePath);
  }
  const markEnrichAttempt = db.prepare(`UPDATE media_items SET enrich_attempted_at = ? WHERE file_path = ? AND enriched = 0`);
  /** Remember a definitive TMDB miss so the item is not asked again until TMDB_RETRY_MS has passed. */
  function rememberTmdbMiss(filePath: string, answer: TmdbAnswer<unknown>) {
    if (answer.answered && !answer.meta) markEnrichAttempt.run(Date.now(), filePath);
  }
  const seenPaths = new Set<string>();
  let touched = 0;

  const upsertStmt = db.prepare(`
    INSERT INTO media_items (
      id, category, parent_id, title, sort_title, subtitle, year, overview, rating,
      genres_json, cast_json, season_num, episode_num, tmdb_id, poster_url, backdrop_url,
      file_path, size_bytes, duration_sec, video_codec, video_res, audio_codec,
      subtitles_json, extra_json, mtime_ms, added_at, enriched
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?
    )
    ON CONFLICT(file_path) DO UPDATE SET
      category = excluded.category,
      parent_id = excluded.parent_id,
      title = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.title ELSE excluded.title END,
      sort_title = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.sort_title ELSE excluded.sort_title END,
      subtitle = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.subtitle ELSE excluded.subtitle END,
      year = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.year ELSE excluded.year END,
      overview = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.overview ELSE excluded.overview END,
      rating = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.rating ELSE excluded.rating END,
      genres_json = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.genres_json ELSE excluded.genres_json END,
      cast_json = CASE WHEN media_items.enriched = 1 AND excluded.enriched = 0 THEN media_items.cast_json ELSE excluded.cast_json END,
      season_num = excluded.season_num,
      episode_num = excluded.episode_num,
      tmdb_id = COALESCE(excluded.tmdb_id, media_items.tmdb_id),
      poster_url = COALESCE(excluded.poster_url, media_items.poster_url),
      backdrop_url = COALESCE(excluded.backdrop_url, media_items.backdrop_url),
      size_bytes = excluded.size_bytes,
      duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE media_items.duration_sec END,
      video_codec = CASE WHEN excluded.video_codec != '' THEN excluded.video_codec ELSE media_items.video_codec END,
      video_res = CASE WHEN excluded.video_res != '' THEN excluded.video_res ELSE media_items.video_res END,
      audio_codec = CASE WHEN excluded.audio_codec != '' THEN excluded.audio_codec ELSE media_items.audio_codec END,
      subtitles_json = excluded.subtitles_json,
      extra_json = excluded.extra_json,
      mtime_ms = excluded.mtime_ms,
      enriched = MAX(media_items.enriched, excluded.enriched)
  `);

  // A row archived by removal or by the prune below keeps its id, which is derived from the file path. When the
  // file comes back at the same path, hand that row its path back first so the insert below updates it (and its
  // watch progress stays attached) instead of failing on the duplicate id.
  const reclaimArchivedStmt = db.prepare(
    `UPDATE media_items SET file_path = ?, archived_at = 0
     WHERE id = ? AND file_path != ? AND (file_path LIKE 'archived://%' OR COALESCE(archived_at, 0) > 0)
       AND NOT EXISTS (SELECT 1 FROM media_items WHERE file_path = ?)`
  );
  // Archiving the last playable track or episode also archived its album or show; a reclaimed child revives it.
  const reviveParentStmt = db.prepare(`UPDATE media_items SET archived_at = 0 WHERE id = ? AND COALESCE(archived_at, 0) > 0`);
  const rowAtPathStmt = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`);
  const idTakenStmt = db.prepare(`SELECT 1 FROM media_items WHERE id = ?`);
  /**
   * Insert or update one row and return the id it has, or null when the write failed (logged; the scan goes on
   * with the next file instead of aborting before the prune, COR-34). Ids hash the path a file was first seen
   * at, and the organizer keeps that id when it renames the file, so a file that later reappears at the old
   * path would collide with the renamed row: it then gets an id derived from its path and a counter.
   */
  const upsertItem = (...args: SQLInputValue[]): string | null => {
    const filePath = args[16];
    try {
      if (typeof args[0] === 'string' && typeof filePath === 'string' && !filePath.startsWith('virtual://')) {
        const baseId = args[0];
        const reclaimed = reclaimArchivedStmt.run(filePath, baseId, filePath, filePath);
        if (Number(reclaimed.changes) > 0 && typeof args[2] === 'string' && args[2]) reviveParentStmt.run(args[2]);
        const atPath = rowAtPathStmt.get(filePath) as { id: string } | undefined;
        if (atPath) {
          args[0] = atPath.id; // the row for this path keeps its id (and its watch progress)
        } else if (idTakenStmt.get(baseId)) {
          const prefix = baseId.slice(0, baseId.indexOf('_'));
          let n = 1;
          let alt = hashId(prefix, `${filePath}#${n}`);
          while (idTakenStmt.get(alt) && n < 1000) alt = hashId(prefix, `${filePath}#${++n}`);
          args[0] = alt;
        }
      }
      upsertStmt.run(...args);
      return typeof args[0] === 'string' ? args[0] : null;
    } catch (err) {
      console.warn(`[scanner] Could not index ${String(filePath)}: ${(err as Error)?.message ?? err}`);
      return null;
    }
  };

  const existingByPath = new Map<
    string,
    {
      id: string;
      mtime_ms: number;
      size_bytes: number;
      enriched: number;
      enrich_attempted_at: number;
      tmdb_id: number | null;
      archived_at: number;
      duration_sec: number;
      video_codec: string;
      video_res: string;
      audio_codec: string;
    }
  >();
  for (const row of db
    .prepare(
      `SELECT id, file_path, mtime_ms, COALESCE(size_bytes, 0) AS size_bytes, enriched,
              COALESCE(enrich_attempted_at, 0) AS enrich_attempted_at, tmdb_id, COALESCE(archived_at, 0) AS archived_at,
              COALESCE(duration_sec, 0) AS duration_sec, COALESCE(video_codec, '') AS video_codec,
              COALESCE(video_res, '') AS video_res, COALESCE(audio_codec, '') AS audio_codec
       FROM media_items`
    )
    .all() as any[]) {
    existingByPath.set(row.file_path, row);
  }
  /** True when the row describes this exact file version (same mtime and size), so its ffprobe data is current. */
  const isUnchanged = (row: { mtime_ms: number; size_bytes: number } | undefined, st: fs.Stats): row is NonNullable<typeof row> =>
    !!row && row.mtime_ms === Math.floor(st.mtimeMs) && Number(row.size_bytes) === st.size;
  /** ffprobe data for a video: reused from the row when the file has not changed and was probed successfully. */
  const probeVideo = async (filePath: string, row: ReturnType<typeof existingByPath.get>, st: fs.Stats) =>
    isUnchanged(row, st) && row.duration_sec > 0
      ? { durationSec: row.duration_sec, videoCodec: row.video_codec, videoRes: row.video_res, audioCodec: row.audio_codec, tags: {} }
      : runProbe(filePath);

  /**
   * Library folders (or sub-folders) that could not be listed in this scan. Rows under them are kept as they
   * are: a missing or unreadable root means "drive offline", not "files deleted" (COR-6 / ENG-V3).
   */
  const unavailableDirs = new Set<string>();
  const isUnderUnavailableDir = (fp: string) => {
    for (const dir of unavailableDirs) {
      if (fp === dir || fp.startsWith(dir + path.sep)) return true;
    }
    return false;
  };
  /**
   * walkFiles for one library root, with the unavailable-root bookkeeping and the empty-mount-point guard. The
   * guard is off for staging folders (Downloads/tor, Game Downloads): emptying those is routine, and their rows
   * must go when the files do.
   */
  const walkRoot = (root: string, staging = false): string[] => {
    const files = walkFiles(root, [], root, unavailableDirs);
    if (!staging && files.length === 0 && !unavailableDirs.has(root)) {
      // An existing but completely empty root while the DB still lists several active files under it looks
      // like an unmounted mount point (the bare directory is still there), not like a deliberate wipe.
      let indexed = 0;
      for (const [fp, row] of existingByPath) {
        if (row.archived_at > 0 || !fp.startsWith(root + path.sep)) continue;
        if (++indexed >= EMPTY_ROOT_GUARD_MIN_ROWS) break;
      }
      if (indexed >= EMPTY_ROOT_GUARD_MIN_ROWS) unavailableDirs.add(root);
    }
    return files;
  };

  try {
    // --- 1. MOVIES & TV (~/Media/Movies & ~/Media/TV; ~/Downloads/tor is opt-in only!) ---
    const includeDownloadsVideos = getSetting('import_downloads_videos', 'false') === 'true';
    const videoSources = [
      { dir: path.join(MEDIA_ROOT, 'Movies'), hint: 'movie' as const },
      { dir: path.join(MEDIA_ROOT, 'TV'), hint: 'tv' as const },
      ...(includeDownloadsVideos ? [{ dir: DOWNLOADS_TOR, hint: 'auto' as const }] : []),
    ];

    const tvShowsMap = new Map<string, { id: string; title: string; year: string; folderPath: string; tmdbId: number | null }>();

    // Release copies of seeding downloads that the organizer hardlinked/cloned into place (COR-4). While the
    // organized copy exists the seed copy is not indexed, so one download is one library item; if the
    // organized copy is gone the seed copy is the only one and is indexed as usual.
    const seedKey = (p: string) => (IS_WINDOWS ? path.resolve(p).toLowerCase() : path.resolve(p));
    const seedCopies = new Set<string>();
    for (const c of listSeedClones()) {
      if (fs.existsSync(c.dstPath)) seedCopies.add(seedKey(c.srcPath));
    }

    for (const src of videoSources) {
      for (const filePath of walkRoot(src.dir, src.dir === DOWNLOADS_TOR)) {
        const ext = path.extname(filePath).toLowerCase();
        if (!VIDEO_EXTS.has(ext)) continue;
        // Skip tiny sample clips (< 25 MB)
        const st = safeStat(filePath);
        if (!st || st.size < 25 * 1024 * 1024) continue;
        if (seedCopies.has(seedKey(filePath))) continue;
        const parsed = parseVideoFilename(filePath, src.hint === 'tv');
        // Strictly SFW-only: never index adult/NSFW release filenames into Movies/TV
        if (isAdultReleaseTitle(filePath) || isAdultReleaseTitle(parsed.cleanTitle)) continue;
        seenPaths.add(filePath);
        const isTv = src.hint === 'tv' || (src.hint === 'auto' && parsed.isTv);
        const existing = existingByPath.get(filePath);

        if (isTv) {
          const showKey = parsed.cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
          const showVirtualPath = `virtual://tv/${showKey}`;
          seenPaths.add(showVirtualPath);
          let showEntry = tvShowsMap.get(showKey);

          if (!showEntry) {
            const showId = hashId('tv', showVirtualPath);
            const exShow = existingByPath.get(showVirtualPath);
            let tmdbId = exShow?.tmdb_id ?? null;
            // An unmatched show is asked again only after TMDB_RETRY_MS, and never without a TMDB key.
            if (!exShow || (!exShow.enriched && tmdbRetryDue(exShow.enrich_attempted_at))) {
              const showAnswer = await askTmdb(() => enrichTmdb('tv', parsed.cleanTitle.replace(/\s+-\s+/g, ': '), parsed.year));
              const meta = showAnswer.meta;
              tmdbId = meta?.tmdbId ?? null;
              upsertItem(
                showId,
                'tv_show',
                null,
                meta?.title ?? parsed.cleanTitle,
                (meta?.title ?? parsed.cleanTitle).toLowerCase(),
                'TV Series',
                meta?.year ?? parsed.year,
                meta?.overview ?? '',
                meta?.rating ?? null,
                JSON.stringify(meta?.genres ?? []),
                JSON.stringify(meta?.cast ?? []),
                null,
                null,
                tmdbId,
                meta?.poster ?? null,
                meta?.backdrop ?? null,
                showVirtualPath,
                0,
                0,
                '',
                '',
                '',
                '[]',
                '{}',
                Math.floor(st.mtimeMs),
                Math.floor(st.birthtimeMs || st.mtimeMs),
                meta ? 1 : 0
              );
              rememberTmdbMiss(showVirtualPath, showAnswer);
              touched++;
            }
            showEntry = { id: showId, title: parsed.cleanTitle, year: parsed.year, folderPath: showVirtualPath, tmdbId };
            tvShowsMap.set(showKey, showEntry);
            // If this show had previously been archived, mark it active again now that an episode is on disk
            if (exShow && exShow.archived_at > 0) {
              db.prepare(`UPDATE media_items SET archived_at = 0 WHERE id = ?`).run(showId);
            }
          }

          // Re-process only a new or changed file, or an unmatched episode whose TMDB retry is due. An
          // unchanged file keeps its stored ffprobe data, so a retry costs TMDB requests only.
          const epShowTmdbId = showEntry.tmdbId;
          // Absolute numbers and air dates do not name a TMDB season, so they are not looked up as SxxEyy.
          const epCanLookup =
            !!epShowTmdbId && parsed.season != null && parsed.episode != null && parsed.episodeKind !== 'absolute' && parsed.episodeKind !== 'date';
          const epUnchanged = isUnchanged(existing, st);
          const epLookupDue = !existing || existing.enriched ? epCanLookup : epCanLookup && tmdbRetryDue(existing.enrich_attempted_at);
          if (!epUnchanged || (!existing.enriched && epLookupDue)) {
            const epId = hashId('ep', filePath);
            const probe = await probeVideo(filePath, existing, st);
            const subs = findSidecarSubtitles(filePath);
            const epAnswer = epLookupDue
              ? await askTmdb(() => fetchTmdbEpisodeInfo(epShowTmdbId!, parsed.season!, parsed.episode!))
              : TMDB_NO_KEY;
            const epMeta = epAnswer.meta;
            const epTitle = epMeta?.title || parsed.airDate || `Episode ${parsed.episode ?? 1}`;
            const epRowId = upsertItem(
              epId,
              'tv_episode',
              showEntry.id,
              epTitle,
              epTitle.toLowerCase(),
              showEntry.title,
              epMeta?.airDate?.slice(0, 4) || parsed.year,
              epMeta?.overview ?? '',
              epMeta?.rating ?? null,
              '[]',
              '[]',
              parsed.season ?? 1,
              parsed.episode ?? 1,
              showEntry.tmdbId,
              epMeta?.still ?? null,
              epMeta?.still ?? null,
              filePath,
              st.size,
              probe.durationSec,
              probe.videoCodec,
              probe.videoRes,
              probe.audioCodec,
              JSON.stringify(subs),
              '{}',
              Math.floor(st.mtimeMs),
              Math.floor(st.birthtimeMs || st.mtimeMs),
              epMeta ? 1 : 0
            );
            rememberTmdbMiss(filePath, epAnswer);
            if (epRowId) rehydrateArchivedItemIfPresent({
              newItemId: epRowId,
              canonicalKey: buildCanonicalKey({
                category: 'tv_episode',
                tmdbId: showEntry.tmdbId,
                parentTmdbId: showEntry.tmdbId,
                title: epTitle,
                parentTitle: showEntry.title,
                year: parsed.year,
                seasonNum: parsed.season ?? 1,
                episodeNum: parsed.episode ?? 1,
              }),
              category: 'tv_episode',
              parentId: showEntry.id,
              fileMtimeMs: Math.floor(st.mtimeMs),
            });
            touched++;
          } else {
            // Ensure episode stays linked to canonical show parent_id after any folder rename/organize
            db.prepare(`UPDATE media_items SET parent_id = ? WHERE id = ? AND parent_id IS NOT ?`).run(
              showEntry.id,
              existing.id,
              showEntry.id
            );
          }
        } else {
          // Movie
          // Same rule as episodes: an unchanged, unmatched movie is revisited only when its TMDB retry is due.
          const movieUnchanged = isUnchanged(existing, st);
          const movieLookupDue = !existing || existing.enriched ? canAskTmdb() : tmdbRetryDue(existing.enrich_attempted_at);
          if (!movieUnchanged || (!existing.enriched && movieLookupDue)) {
            const movieId = hashId('mov', filePath);
            const probe = await probeVideo(filePath, existing, st);
            const subs = findSidecarSubtitles(filePath);
            const movieAnswer = movieLookupDue ? await askTmdb(() => enrichTmdb('movie', parsed.cleanTitle, parsed.year)) : TMDB_NO_KEY;
            const meta = movieAnswer.meta;
            const finalTitle = meta?.title ?? parsed.cleanTitle;
            let poster = meta?.poster ?? null;
            if (!poster) {
              const thumbFile = path.join(THUMBS_DIR, `${movieId}.jpg`);
              if (await generateVideoThumb(filePath, thumbFile, probe.durationSec)) {
                poster = `/api/hub/thumb/${movieId}.jpg`;
              }
            }
            const movieRowId = upsertItem(
              movieId,
              'movie',
              null,
              finalTitle,
              finalTitle.toLowerCase(),
              [probe.videoRes, probe.videoCodec, probe.audioCodec].filter(Boolean).join(' · '),
              meta?.year ?? parsed.year,
              meta?.overview ?? '',
              meta?.rating ?? null,
              JSON.stringify(meta?.genres ?? []),
              JSON.stringify(meta?.cast ?? []),
              null,
              null,
              meta?.tmdbId ?? null,
              poster,
              meta?.backdrop ?? poster,
              filePath,
              st.size,
              probe.durationSec,
              probe.videoCodec,
              probe.videoRes,
              probe.audioCodec,
              JSON.stringify(subs),
              '{}',
              Math.floor(st.mtimeMs),
              Math.floor(st.birthtimeMs || st.mtimeMs),
              meta ? 1 : 0
            );
            rememberTmdbMiss(filePath, movieAnswer);
            if (movieRowId) rehydrateArchivedItemIfPresent({
              newItemId: movieRowId,
              canonicalKey: buildCanonicalKey({
                category: 'movie',
                tmdbId: meta?.tmdbId ?? null,
                title: finalTitle,
                year: meta?.year ?? parsed.year,
              }),
              category: 'movie',
              fileMtimeMs: Math.floor(st.mtimeMs),
            });
            touched++;
          }
        }
      }
    }

    // --- 2. MUSIC (Media/Music -> grouped by Album folder) ---
    const musicDir = path.join(MEDIA_ROOT, 'Music');
    const albumsSeen = new Set<string>();
    for (const filePath of walkRoot(musicDir)) {
      const ext = path.extname(filePath).toLowerCase();
      if (!AUDIO_EXTS.has(ext)) continue;
      const st = safeStat(filePath);
      if (!st) continue;
      seenPaths.add(filePath);
      const albumDir = path.dirname(filePath);
      const albumVirtualPath = `virtual://album/${albumDir}`;
      seenPaths.add(albumVirtualPath);
      const albumId = hashId('alb', albumVirtualPath);
      const existing = existingByPath.get(filePath);

      if (!existing || existing.mtime_ms !== Math.floor(st.mtimeMs)) {
        const probe = await runProbe(filePath);
        const artist = probe.tags.album_artist || probe.tags.artist || path.basename(path.dirname(albumDir)) || 'Unknown Artist';
        const albumTitle = probe.tags.album || path.basename(albumDir) || 'Unknown Album';
        const trackTitle = probe.tags.title || path.basename(filePath, ext);
        const trackNum = parseInt(String(probe.tags.track || '0').split('/')[0], 10) || 0;
        const year = (probe.tags.date || probe.tags.year || '').slice(0, 4);

        let coverUrl: string | null = null;
        if (!albumsSeen.has(albumId)) {
          albumsSeen.add(albumId);
          const thumbFile = path.join(THUMBS_DIR, `${albumId}.jpg`);
          if (await extractAudioCover(filePath, thumbFile)) {
            coverUrl = `/api/hub/thumb/${albumId}.jpg`;
          }
          upsertItem(
            albumId,
            'music_album',
            null,
            albumTitle,
            albumTitle.toLowerCase(),
            artist,
            year,
            '',
            null,
            '[]',
            '[]',
            null,
            null,
            null,
            coverUrl,
            coverUrl,
            albumVirtualPath,
            0,
            0,
            '',
            '',
            probe.audioCodec,
            '[]',
            '{}',
            Math.floor(st.mtimeMs),
            Math.floor(st.birthtimeMs || st.mtimeMs),
            1
          );
        }
        const trackId = hashId('trk', filePath);
        upsertItem(
          trackId,
          'music_track',
          albumId,
          trackTitle,
          trackTitle.toLowerCase(),
          artist,
          year,
          '',
          null,
          '[]',
          '[]',
          1,
          trackNum,
          null,
          coverUrl,
          null,
          filePath,
          st.size,
          probe.durationSec,
          '',
          '',
          probe.audioCodec,
          '[]',
          JSON.stringify({ album: albumTitle }),
          Math.floor(st.mtimeMs),
          Math.floor(st.birthtimeMs || st.mtimeMs),
          1
        );
        touched++;
      }
    }

    // --- 3. AUDIOBOOKS (Media/Audiobooks) ---
    const abDir = path.join(MEDIA_ROOT, 'Audiobooks');
    const abExtraStmt = db.prepare(`SELECT extra_json FROM media_items WHERE file_path = ?`);
    /** A multi-part book whose stored part list or per-part durations no longer match the files on disk. */
    const audiobookPartsStale = (primary: string, files: string[]): boolean => {
      if (files.length < 2) return false;
      let extra: any = {};
      try {
        extra = JSON.parse((abExtraStmt.get(primary) as { extra_json?: string } | undefined)?.extra_json || '{}');
      } catch {}
      const stored: unknown = extra?.files;
      if (!Array.isArray(stored) || stored.length !== files.length || stored.some((f, i) => f !== files[i])) return true;
      return !Array.isArray(extra?.partDurations) || extra.partDurations.length !== files.length;
    };
    {
      const abGroups = new Map<string, string[]>();
      for (const filePath of walkRoot(abDir)) {
        const ext = path.extname(filePath).toLowerCase();
        if (!AUDIOBOOK_EXTS.has(ext)) continue;
        const rel = path.relative(abDir, filePath);
        const topKey = rel.includes(path.sep) ? path.join(abDir, rel.split(path.sep)[0]) : filePath;
        const arr = abGroups.get(topKey) ?? [];
        arr.push(filePath);
        abGroups.set(topKey, arr);
      }
      for (const [groupPath, files] of abGroups.entries()) {
        files.sort();
        const primary = files[0];
        const st = safeStat(primary);
        if (!st) continue;
        seenPaths.add(primary);
        const existing = existingByPath.get(primary);
        if (!existing || existing.mtime_ms !== Math.floor(st.mtimeMs) || audiobookPartsStale(primary, files)) {
          const id = hashId('ab', primary);
          const probe = await runProbe(primary);
          // COR-12: players report progress per part, so the hub needs every part's length to turn
          // (part, offset) into a position in the whole book and to judge completion on the total.
          const partDurations: number[] = [Math.max(0, Math.round(probe.durationSec || 0))];
          for (const part of files.slice(1)) {
            partDurations.push(Math.max(0, Math.round((await runProbe(part)).durationSec || 0)));
          }
          const bookDurationSec = files.length > 1 ? partDurations.reduce((a, b) => a + b, 0) : probe.durationSec;
          const title = probe.tags.album || probe.tags.title || path.basename(groupPath, path.extname(groupPath));
          const author = probe.tags.artist || probe.tags.album_artist || 'Audiobook';
          let coverUrl: string | null = null;
          const thumbFile = path.join(THUMBS_DIR, `${id}.jpg`);
          if (await extractAudioCover(primary, thumbFile)) {
            coverUrl = `/api/hub/thumb/${id}.jpg`;
          }
          const totalSize = files.reduce((acc, f) => acc + (safeStat(f)?.size ?? 0), 0);
          const rowId = upsertItem(
            id,
            'audiobook',
            null,
            title,
            title.toLowerCase(),
            author,
            (probe.tags.date || '').slice(0, 4),
            '',
            null,
            '[]',
            '[]',
            null,
            null,
            null,
            coverUrl,
            coverUrl,
            primary,
            totalSize,
            bookDurationSec,
            '',
            '',
            probe.audioCodec || 'M4B',
            '[]',
            JSON.stringify(files.length > 1 ? { files, partDurations } : { files }),
            Math.floor(st.mtimeMs),
            Math.floor(st.birthtimeMs || st.mtimeMs),
            1
          );
          if (rowId) rehydrateArchivedItemIfPresent({
            newItemId: rowId,
            canonicalKey: buildCanonicalKey({
              category: 'audiobook',
              title,
              year: (probe.tags.date || '').slice(0, 4),
            }),
            category: 'audiobook',
            fileMtimeMs: Math.floor(st.mtimeMs),
          });
          touched++;
        }
      }
    }

    // --- 4. EBOOKS (Media/Books) ---
    for (const filePath of walkRoot(path.join(MEDIA_ROOT, 'Books'))) {
      const ext = path.extname(filePath).toLowerCase();
      if (!EBOOK_EXTS.has(ext)) continue;
      const st = safeStat(filePath);
      if (!st) continue;
      seenPaths.add(filePath);
      const existing = existingByPath.get(filePath);
      if (!existing || existing.mtime_ms !== Math.floor(st.mtimeMs)) {
        const id = hashId('eb', filePath);
        let title = path.basename(filePath, ext);
        let author = ext.slice(1).toUpperCase();
        let poster: string | null = null;
        if (ext === '.epub') {
          const info = await extractEpubInfo(filePath, id);
          if (info.title) title = info.title;
          if (info.author) author = info.author;
          if (info.poster) poster = info.poster;
        }
        const rowId = upsertItem(
          id,
          'ebook',
          null,
          title,
          title.toLowerCase(),
          author,
          '',
          '',
          null,
          '[]',
          '[]',
          null,
          null,
          null,
          poster,
          poster,
          filePath,
          st.size,
          0,
          '',
          ext.slice(1).toUpperCase(),
          '',
          '[]',
          JSON.stringify({ format: ext.slice(1).toLowerCase() }),
          Math.floor(st.mtimeMs),
          Math.floor(st.birthtimeMs || st.mtimeMs),
          1
        );
        if (rowId) rehydrateArchivedItemIfPresent({
          newItemId: rowId,
          canonicalKey: buildCanonicalKey({
            category: 'ebook',
            title,
          }),
          category: 'ebook',
          fileMtimeMs: Math.floor(st.mtimeMs),
        });
        touched++;
      }
    }

    // --- 5. GAMES & RETRO ROMS (Media/Games) + game download staging (Media/Game Downloads) ---
    const gameFiles: Array<{ filePath: string; staged: boolean }> = [
      ...walkRoot(GAMES_ROOT).map((filePath) => ({ filePath, staged: false })),
      ...walkRoot(GAME_DOWNLOADS_ROOT, true).map((filePath) => ({ filePath, staged: true })),
    ];
    for (const { filePath, staged } of gameFiles) {
      const ext = path.extname(filePath).toLowerCase();
      const cls = classifyGameFile(ext, staged);
      if (!cls) continue;
      const { kind, system, core } = cls;
      const st = safeStat(filePath);
      if (!st) continue;
      seenPaths.add(filePath);
      const existing = existingByPath.get(filePath);
      if (!existing || existing.mtime_ms !== Math.floor(st.mtimeMs)) {
        const id = hashId('gm', filePath);
        const title = path.basename(filePath, ext);
        upsertItem(
          id,
          'game',
          null,
          title,
          title.toLowerCase(),
          system,
          '',
          '',
          null,
          '[]',
          '[]',
          null,
          null,
          null,
          null,
          null,
          filePath,
          st.size,
          0,
          '',
          system,
          '',
          '[]',
          JSON.stringify(cls.quarantined ? { kind, system, core, quarantined: true } : { kind, system, core }),
          Math.floor(st.mtimeMs),
          Math.floor(st.birthtimeMs || st.mtimeMs),
          1
        );
        touched++;
      }
    }

    // Prune DB entries whose files no longer exist on disk (NEVER prune archived watched library records!).
    // Rows under a root that could not be listed are left alone, and a missing file that has watch progress
    // or history becomes an archived stub (or moves its progress to the same title found elsewhere) instead
    // of losing that state (COR-6 / ENG-V3). Containers (virtual://) are handled by the orphan query below.
    let keptOffline = 0;
    for (const [fp, row] of existingByPath) {
      if (row.archived_at > 0 || fp.startsWith('archived://') || fp.startsWith('virtual://')) continue;
      if (seenPaths.has(fp)) continue;
      if (isUnderUnavailableDir(fp)) {
        keptOffline++;
        continue;
      }
      retireMissingMediaItem(row.id);
    }
    if (keptOffline > 0) {
      console.warn(
        `[scanner] ${keptOffline} item(s) are in library folders that are missing, unreadable or unexpectedly empty; kept them unchanged.`
      );
    }
    // Remove orphaned non-archived parent containers & orphaned playback state
    db.prepare(
      `DELETE FROM media_items WHERE category IN ('tv_show', 'music_album')
       AND COALESCE(archived_at, 0) = 0
       AND id NOT IN (SELECT DISTINCT parent_id FROM media_items WHERE parent_id IS NOT NULL)`
    ).run();
    db.prepare(`DELETE FROM playback_state WHERE item_id NOT IN (SELECT id FROM media_items)`).run();

    lastScanAt = Date.now();
    return { scanned: seenPaths.size, addedOrUpdated: touched };
  } finally {
    lastScanStats = stats;
  }
}

// Partial-download suffixes (Transmission, qBittorrent, browsers, MediaHub's own peer pulls).
const PARTIAL_SUFFIXES = ['.part', '.!qb', '.crdownload', '.incomplete', '.tmp'];

/**
 * True for a watcher event that can never change what a scan indexes: a file inside Transmission's `incom`
 * staging folder, a partial download, or a hidden entry (walkFiles skips all three). Ignoring them keeps
 * the piece writes of an active download from starting scans. `filename` is relative to `watchedDir`; an
 * event without a name is never ignored.
 */
export function isIgnoredWatchEvent(watchedDir: string, filename: string | null | undefined, torDir: string = DOWNLOADS_TOR): boolean {
  if (!filename) return false;
  const parts = String(filename).split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return false;
  if (parts.some((p) => p.startsWith('.'))) return true;
  if (path.resolve(watchedDir) === path.resolve(torDir) && parts[0].toLowerCase() === 'incom') return true;
  const leaf = parts[parts.length - 1].toLowerCase();
  return PARTIAL_SUFFIXES.some((suffix) => leaf.endsWith(suffix));
}

/** A watcher scan starts after this much quiet... */
const WATCH_QUIET_MS = 2500;
/** ...but never later than this after the first pending event, so continuous writes cannot starve it... */
const WATCH_MAX_WAIT_MS = 30_000;
/** ...and never sooner than this after the previous watcher scan started, so slow writes cannot repeat it. */
const WATCH_MIN_INTERVAL_MS = 15_000;

let watchTimer: NodeJS.Timeout | null = null;
let watchPendingSince = 0;
let lastWatchScanAt = 0;

function scheduleWatchScan() {
  const now = Date.now();
  if (!watchPendingSince) watchPendingSince = now;
  const due = Math.max(Math.min(now + WATCH_QUIET_MS, watchPendingSince + WATCH_MAX_WAIT_MS), lastWatchScanAt + WATCH_MIN_INTERVAL_MS);
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(() => {
    watchTimer = null;
    watchPendingSince = 0;
    lastWatchScanAt = Date.now();
    // Queued behind a running scan rather than dropped (see scanAllLibraries).
    scanAllLibraries().catch(() => {});
  }, Math.max(0, due - now));
}

export function startLibraryWatcher() {
  const dirs = [
    path.join(MEDIA_ROOT, 'Movies'),
    path.join(MEDIA_ROOT, 'TV'),
    path.join(MEDIA_ROOT, 'Music'),
    path.join(MEDIA_ROOT, 'Audiobooks'),
    path.join(MEDIA_ROOT, 'Books'),
    GAMES_ROOT,
    GAME_DOWNLOADS_ROOT,
  ];
  const create = mayCreateLibraryFolders();
  for (const d of dirs) {
    try {
      if (create) fs.mkdirSync(d, { recursive: true });
      if (!fs.existsSync(d)) {
        console.warn(`[scanner] Not watching a library folder that does not exist (drive offline or not created yet): ${path.basename(d)}`);
        continue;
      }
      fs.watch(d, { recursive: true }, (_event, filename) => {
        if (isIgnoredWatchEvent(d, filename == null ? null : String(filename))) return;
        scheduleWatchScan();
      });
    } catch (e: any) {
      // One folder that cannot be created or watched (read-only mount point, EPERM) must not stop the daemon.
      console.warn(`[scanner] Could not watch library folder ${path.basename(d)}: ${e?.code || e?.message || e}`);
    }
  }
}

/**
 * Whether the watcher may create missing library folders. The default ~/Media layout is created as before.
 * A custom MEDIAHUB_MEDIA_DIR is only filled in when it exists and already has content, so stub folders are
 * never written onto a bare mount point while the drive or share is offline (COR-6 / ENG-V3).
 */
export function mayCreateLibraryFolders(root: string = MEDIA_ROOT, isCustom: boolean = MEDIA_ROOT_IS_CUSTOM): boolean {
  if (!isCustom) return true;
  try {
    return fs.readdirSync(root).some((name) => !name.startsWith('.'));
  } catch {
    return false;
  }
}
