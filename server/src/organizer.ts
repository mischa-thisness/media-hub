import fs from 'fs';
import path from 'path';
import {
  forgetSeedClone,
  getDb,
  getSetting,
  listSeedClones,
  migrateMediaFilePath,
  recordOrganizerAction,
  recordSeedClone,
} from './db.js';
import {
  cloneOrMoveFile,
  DOWNLOADS_TOR,
  HOME,
  IS_MAC,
  IS_WINDOWS,
  MEDIA_ROOT,
  moveToTrash,
} from './platform.js';
import { scanAllLibraries } from './scanner.js';
import { parseEpisodeName, type EpisodeKind } from './episodeName.js';
import { getActiveTorrentFiles, type ActiveTorrentFiles } from './torrentClient.js';
import { isAdultReleaseTitle } from './torrentIndex.js';
import { fetchJson, hasTmdbCredentials } from './vault.js';

const MOVIES_DIR = path.join(MEDIA_ROOT, 'Movies');
const TV_DIR = path.join(MEDIA_ROOT, 'TV');
const BOOKS_DIR = path.join(MEDIA_ROOT, 'Books');
const AUDIOBOOKS_DIR = path.join(MEDIA_ROOT, 'Audiobooks');
const TRASH_NAME = IS_WINDOWS ? 'Recycle Bin' : IS_MAC ? 'macOS Trash' : 'Trash';
const CLONE_NOTE = IS_WINDOWS
  ? 'NTFS zero-copy hardlink (preserving seed)'
  : IS_MAC
  ? 'APFS zero-copy clone (preserving seed)'
  : 'Zero-copy clone (preserving seed)';

const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm']);
const SUB_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);
const EBOOK_EXTS = new Set(['.epub', '.pdf', '.cbz', '.cbr', '.mobi', '.azw3']);
const AUDIOBOOK_EXTS = new Set(['.m4b']);
const JUNK_EXTS = new Set(['.nfo', '.txt', '.url', '.m3u', '.exe', '.lnk']);

export function sanitizeFilename(name: string): string {
  return name
    .replace(/[:/\\*?"<>|]/g, ' - ')
    .replace(/\s+-\s+-\s+/g, ' - ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim();
}

export function extractQualityTag(filename: string, videoRes?: string, videoCodec?: string): string {
  const lower = filename.toLowerCase();
  let res = videoRes || '';
  if (!res) {
    if (lower.includes('2160p') || lower.includes('4k')) res = '2160p';
    else if (lower.includes('1080p')) res = '1080p';
    else if (lower.includes('720p')) res = '720p';
  }
  let codec = videoCodec || '';
  if (!codec) {
    if (/x265|h\.?265|hevc/i.test(lower)) codec = 'HEVC';
    else if (/x264|h\.?264/i.test(lower)) codec = 'H.264';
    else if (/\bav1\b/i.test(lower)) codec = 'AV1';
  }
  const hdr = /\b(dv|dovi|dolby\.?vision)\b/i.test(lower)
    ? 'DV'
    : /\bhdr10\+?\b|\bhdr\b/i.test(lower)
    ? 'HDR'
    : '';
  const source = /remux/i.test(lower)
    ? 'REMUX'
    : /bluray|blu-ray|bdrip/i.test(lower)
    ? 'BluRay'
    : /web-dl|webdl/i.test(lower)
    ? 'WEB-DL'
    : /webrip/i.test(lower)
    ? 'WEBRip'
    : '';
  const parts = [res.replace('4K UHD', '2160p'), source, hdr, codec].filter(Boolean);
  return parts.length > 0 ? ` [${parts.join(' ')}]` : '';
}

export function parseMediaHint(filePath: string): {
  title: string;
  year: string;
  season: number | null;
  episode: number | null;
  isTv: boolean;
  /** How the episode number was found (see parseEpisodeName); only set for TV. */
  episodeKind?: EpisodeKind;
} {
  const base = path.basename(filePath, path.extname(filePath));
  const parentName = path.basename(path.dirname(filePath));

  // Strip release website prefixes like "www.Example.org - "
  const cleanBase = base.replace(/^www\.[a-z0-9.-]+\s*-\s*/i, '').trim();
  const cleanParent = parentName.replace(/^www\.[a-z0-9.-]+\s*-\s*/i, '').trim();

  const inTvFolder = path.resolve(filePath).startsWith(TV_DIR + path.sep);
  const ep = parseEpisodeName(filePath, { inTvFolder });
  if (ep) {
    return {
      title: ep.show || cleanBase,
      year: ep.year,
      season: ep.season,
      episode: ep.episode,
      isTv: true,
      episodeKind: ep.kind,
    };
  }

  const sourceStr = !['Movies', 'tor', 'TV', 'Downloads'].includes(cleanParent) ? cleanParent : cleanBase;
  const yrMatch = sourceStr.match(/(?:^|[.\s(_-])((?:19|20)\d{2})(?:$|[.\s)_\]-])/);
  const year = yrMatch ? yrMatch[1] : '';
  let titlePart = yrMatch && yrMatch.index != null ? sourceStr.slice(0, yrMatch.index) : sourceStr;
  titlePart = titlePart
    .replace(/\[.*?\]/g, ' ')
    .replace(/\b(2160p|1080p|720p|480p|4k|uhd|webrip|web-dl|web|bluray|bdrip|remux|hdr10?|dv|x264|x265|h264|h265|hevc|av1|aac\d*\.?\d*|ac3|eac3|truehd|atmos|dts|multi)\b/gi, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { title: titlePart || cleanBase, year, season: null, episode: null, isTv: false };
}

async function lookupCanonicalTmdb(kind: 'movie' | 'tv', title: string, year: string, season?: number | null, episode?: number | null) {
  if (!hasTmdbCredentials()) return null;
  try {
    const queries = [title];
    const splitCamel = title.replace(/([a-z])([A-Z])/g, '$1 $2');
    if (splitCamel !== title) queries.push(splitCamel);

    for (const q of queries) {
      const yrParam = year ? (kind === 'movie' ? `&year=${year}` : `&first_air_date_year=${year}`) : '';
      let res = await fetchJson(`https://api.themoviedb.org/3/search/${kind}?query=${encodeURIComponent(q)}${yrParam}`, {}, 7000);
      let pick = (res.results ?? [])[0];
      if (!pick && year) {
        res = await fetchJson(`https://api.themoviedb.org/3/search/${kind}?query=${encodeURIComponent(q)}`, {}, 7000);
        pick = (res.results ?? [])[0];
      }
      if (!pick?.id) continue;
      const canonTitle = String(pick.title || pick.name || title);
      const canonYear = String(pick.release_date || pick.first_air_date || year || '').slice(0, 4);
      let epTitle = '';
      if (kind === 'tv' && season != null && episode != null) {
        try {
          const ep = await fetchJson(
            `https://api.themoviedb.org/3/tv/${pick.id}/season/${season}/episode/${episode}`,
            {},
            7000
          );
          epTitle = String(ep.name || '');
        } catch {}
      }
      return { tmdbId: Number(pick.id), title: canonTitle, year: canonYear, epTitle };
    }
  } catch {}
  return null;
}

const DEFAULT_ORGANIZER_INTERVAL_MIN = 3;

/**
 * Interval of the unattended organizer timer. MEDIAHUB_ORGANIZER_INTERVAL_MIN sets it in minutes
 * (1-1440, default 3); 0, "off" or "false" disables the timer. Manual runs (Ops Center, MCP) still work.
 */
export function getOrganizerIntervalMs(raw = process.env.MEDIAHUB_ORGANIZER_INTERVAL_MIN): number | null {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return DEFAULT_ORGANIZER_INTERVAL_MIN * 60_000;
  if (['0', 'off', 'false', 'no', 'disabled'].includes(value)) return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_ORGANIZER_INTERVAL_MIN * 60_000;
  return Math.round(Math.min(Math.max(minutes, 1), 1440) * 60_000);
}

function walkAllFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    // Never touch Transmission's incomplete staging folder!
    if (dir === DOWNLOADS_TOR && entry.name.toLowerCase() === 'incom') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAllFiles(full, out);
    } else if (entry.isFile()) {
      if (full.endsWith('.part')) continue;
      out.push(full);
    }
  }
  return out;
}

/** Every file below dir, including hidden and partial files (the cleanup must see those to stay away). */
function listEveryFile(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listEveryFile(full, out);
    else out.push(full);
  }
  return out;
}

async function safeTrash(targetPath: string): Promise<boolean> {
  return moveToTrash(targetPath);
}

function moveOrCloneFile(src: string, dst: string, keepSeeding: boolean): 'cloned' | 'moved' {
  return cloneOrMoveFile(src, dst, keepSeeding);
}

function migrateSidecarSubtitles(srcVideoPath: string, dstVideoPath: string, keepSeeding: boolean) {
  const srcDir = path.dirname(srcVideoPath);
  const dstDir = path.dirname(dstVideoPath);
  const srcStem = path.basename(srcVideoPath, path.extname(srcVideoPath));
  const dstStem = path.basename(dstVideoPath, path.extname(dstVideoPath));

  // Direct matching .srt/.vtt beside video
  try {
    for (const f of fs.readdirSync(srcDir)) {
      const ext = path.extname(f).toLowerCase();
      if (!SUB_EXTS.has(ext)) continue;
      const stem = path.basename(f, ext);
      if (stem === srcStem || stem.startsWith(srcStem + '.')) {
        const suffix = stem.slice(srcStem.length); // e.g. ".en" or ""
        const dstSub = path.join(dstDir, `${dstStem}${suffix}${ext}`);
        const srcSub = path.join(srcDir, f);
        if (srcSub !== dstSub && !fs.existsSync(dstSub)) {
          moveOrCloneFile(srcSub, dstSub, keepSeeding);
        }
      }
    }
  } catch {}

  // Subs/ folder for single-movie torrent folders
  const subsFolder = path.join(srcDir, 'Subs');
  const dstSubs = path.join(dstDir, 'Subs');
  if (fs.existsSync(subsFolder) && fs.statSync(subsFolder).isDirectory() && srcDir !== dstDir && !fs.existsSync(dstSubs)) {
    try {
      if (keepSeeding) {
        fs.mkdirSync(dstSubs, { recursive: true });
        for (const sf of fs.readdirSync(subsFolder)) {
          const sp = path.join(subsFolder, sf);
          if (fs.statSync(sp).isFile()) {
            cloneOrMoveFile(sp, path.join(dstSubs, sf), true);
          }
        }
      } else {
        fs.renameSync(subsFolder, dstSubs);
      }
    } catch {}
  }
}

// Folders setup-windows.ps1 creates inside Downloads/tor for Transmission's incomplete/complete staging.
const PROTECTED_TOR_DIRS = new Set(['incom', 'comp']);
// Partial-download suffixes (Transmission, qBittorrent, browsers, MediaHub's own peer pulls).
const PARTIAL_SUFFIXES = ['.part', '.!qb', '.crdownload', '.incomplete', '.tmp'];
// Files that never make a release folder worth keeping on their own. Anything else (media of any kind,
// disc images, archives, ROMs, unknown types) keeps the folder, so the list of media types can never be too short.
const DISPOSABLE_EXTS = new Set([...JUNK_EXTS, '.jpg', '.jpeg', '.png', '.gif', '.webp', '.sfv', '.md5', '.sha1', '.sha256', '.torrent']);
const DISPOSABLE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

function isSpamName(base: string): boolean {
  return base.includes('downloaded from') || base.includes('tracked_by_') || base.includes('readme_first');
}

function isJunkFile(file: string): boolean {
  const base = path.basename(file).toLowerCase();
  return JUNK_EXTS.has(path.extname(base)) || isSpamName(base);
}

function isDisposableFile(file: string): boolean {
  const base = path.basename(file).toLowerCase();
  return DISPOSABLE_NAMES.has(base) || DISPOSABLE_EXTS.has(path.extname(base)) || isSpamName(base);
}

/** A scene/site .nfo or spam file: marks a folder as a torrent release leftover rather than a user folder. */
function isReleaseMarker(file: string): boolean {
  const base = path.basename(file).toLowerCase();
  return path.extname(base) === '.nfo' || isSpamName(base);
}

function isPartialFile(file: string): boolean {
  const base = path.basename(file).toLowerCase();
  return PARTIAL_SUFFIXES.some((s) => base.endsWith(s));
}

function pathKey(p: string): string {
  const resolved = path.resolve(p);
  return IS_WINDOWS ? resolved.toLowerCase() : resolved;
}

/** True when both paths are the same file on disk (one inode: the same path or an NTFS/APFS hardlink). */
function isSameInode(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.ino !== 0 && sa.ino === sb.ino && sa.dev === sb.dev;
  } catch {
    return false;
  }
}

/**
 * Rank of a video's quality for upgrade decisions (COR-20): resolution first, then source. The resolution comes
 * from ffprobe (`videoRes`, as stored by the scanner) when known, otherwise from the file name. 0 means unknown.
 */
export function qualityRank(filename: string, videoRes = ''): number {
  const fromProbe = String(videoRes || '').toLowerCase();
  const lower = filename.toLowerCase();
  const resOf = (s: string): number => {
    if (/\b(2160p|4k|uhd)\b/.test(s)) return 2160;
    const m = s.match(/\b(\d{3,4})p\b/);
    return m ? parseInt(m[1], 10) : 0;
  };
  const res = resOf(fromProbe) || resOf(lower.replace(/[._]/g, ' '));
  if (!res) return 0;
  const source = /remux/.test(lower)
    ? 4
    : /bluray|blu-ray|bdrip/.test(lower)
    ? 3
    : /web-dl|webdl/.test(lower)
    ? 2
    : /webrip/.test(lower)
    ? 1
    : 0;
  return res * 10 + source;
}

/** Feature-length videos in dir other than exclude (only those whose name holds episodeCode, when given). */
function organizedCopies(dir: string, exclude: string, episodeCode: string | null): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isFile() || !VIDEO_EXTS.has(path.extname(e.name).toLowerCase())) continue;
    if (episodeCode != null && !e.name.includes(episodeCode)) continue;
    const full = path.resolve(dir, e.name);
    if (pathKey(full) === pathKey(exclude)) continue;
    if (fileSize(full) < 25 * 1024 * 1024) continue; // samples and trailers
    out.push(full);
  }
  return out;
}

/** Subtitle files named after a video (Video.srt, Video.en.srt) beside it. */
function sidecarSubtitles(videoPath: string): string[] {
  const dir = path.dirname(videoPath);
  const stem = path.basename(videoPath, path.extname(videoPath));
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => {
        const ext = path.extname(f).toLowerCase();
        const s = path.basename(f, ext);
        return SUB_EXTS.has(ext) && (s === stem || s.startsWith(stem + '.'));
      })
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

function fileSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return -1;
  }
}

/**
 * Trashes leftover release folders after the organizer has moved their media out.
 *
 * Never touches a folder that belongs to any torrent Transmission knows (downloading, seeding or paused,
 * whether the torrent's root is the folder, inside it or around it), or that still holds a partial file.
 * In Downloads/tor a folder goes to the Trash when it holds nothing but disposable files (.nfo, .txt,
 * images, checksums, site spam); otherwise only its junk files are trashed. In Movies and TV only empty
 * folders, or folders holding nothing but disposable files including a release .nfo or site-spam file, are trashed;
 * single files there are never removed, so user notes and shortcuts stay.
 */
async function cleanupEmptyAndJunkFolders(roots: string[], torrents: ActiveTorrentFiles): Promise<string[]> {
  const trashed: string[] = [];
  if (!torrents.ok) return trashed; // unknown torrent state: never guess what is idle
  // Every downloading/seeding file lies under its torrent's root, so the roots alone decide ownership.
  // Keys are computed once: a large seed list times many folders must not stall the event loop each run.
  const torrentRootKeys = [...torrents.roots].map(pathKey);
  const ownedByTorrent = (folder: string): boolean => {
    const f = pathKey(folder);
    const fPrefix = f.endsWith(path.sep) ? f : f + path.sep;
    return torrentRootKeys.some((t) => t === f || t.startsWith(fPrefix) || f.startsWith(t.endsWith(path.sep) ? t : t + path.sep));
  };

  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const isTorRoot = pathKey(root) === pathKey(DOWNLOADS_TOR);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      if (isTorRoot && PROTECTED_TOR_DIRS.has(entry.name.toLowerCase())) continue;
      if (!entry.isDirectory()) continue;
      const full = path.join(root, entry.name);

      // Folder is (part of) a torrent Transmission still knows: its files are not ours to clean.
      if (ownedByTorrent(full)) continue;

      const files = listEveryFile(full);
      if (files.some(isPartialFile)) continue; // still being written by something

      const allDisposable = files.every(isDisposableFile);
      if (isTorRoot) {
        if (allDisposable) {
          await safeTrash(full);
          trashed.push(full);
        } else {
          // Orphaned release folder that still holds media: trash obvious torrent-site spam only.
          for (const f of files) {
            if (!isJunkFile(f)) continue;
            await safeTrash(f);
            trashed.push(f);
          }
        }
      } else if (files.length === 0 || (allDisposable && files.some(isReleaseMarker))) {
        await safeTrash(full);
        trashed.push(full);
      }
    }
  }
  return trashed;
}

let organizing = false;
/** TV files the organizer could not rename (logged once per daemon run, not every pass). */
const unparsedTvLogged = new Set<string>();

export interface OrganizeSummary {
  moved: number;
  renamed: number;
  cloned: number;
  duplicatesTrashed: number;
  junkCleaned: number;
  skippedActive: number;
  actions: Array<{ action: string; from: string; to: string }>;
  /** Worse copies moved to the Trash because a better one was organized (organizer_replace_upgrades, COR-20). */
  upgradesReplaced?: number;
  /** Set when the whole run was skipped without touching any file, e.g. 'transmission-unavailable'. */
  skipped?: string;
  skippedDetail?: string;
}

export async function runMediaOrganizer(): Promise<OrganizeSummary> {
  if (organizing) {
    return { moved: 0, renamed: 0, cloned: 0, duplicatesTrashed: 0, junkCleaned: 0, skippedActive: 0, actions: [] };
  }
  organizing = true;
  const summary: OrganizeSummary = {
    moved: 0,
    renamed: 0,
    cloned: 0,
    duplicatesTrashed: 0,
    junkCleaned: 0,
    skippedActive: 0,
    actions: [],
  };

  try {
    const torrentState = await getActiveTorrentFiles();
    if (!torrentState.ok) {
      // Without Transmission's torrent list every file would look idle: seeds would be moved instead of
      // cloned and in-progress folders trashed. Do nothing until Transmission answers again.
      summary.skipped = 'transmission-unavailable';
      summary.skippedDetail = torrentState.error;
      console.warn(`[MediaHub] Organizer run skipped: Transmission state unknown (${torrentState.error ?? 'no reply'}); no files were touched.`);
      return summary;
    }
    const { downloading, seeding } = torrentState;
    const db = getDb();

    // Index existing DB rows by file_path for fast metadata reuse
    const dbByPath = new Map<string, any>();
    for (const r of db.prepare(`SELECT * FROM media_items`).all() as any[]) {
      dbByPath.set(path.resolve(r.file_path), r);
    }

    const importDownloads = getSetting('import_downloads_videos', 'false') === 'true';
    const replaceUpgrades = getSetting('organizer_replace_upgrades', 'false') === 'true';
    const candidates = [
      ...(importDownloads ? walkAllFiles(DOWNLOADS_TOR) : []),
      ...walkAllFiles(MOVIES_DIR),
      ...walkAllFiles(TV_DIR),
    ];

    // Seed copies the organizer hardlinked/cloned earlier (COR-4), keyed by source path. Records whose source is
    // gone are dropped here, so the table only lists release copies that still exist.
    const seedClones = new Map<string, string>();
    for (const c of listSeedClones()) {
      if (fs.existsSync(c.srcPath)) seedClones.set(pathKey(c.srcPath), c.dstPath);
      else forgetSeedClone(c.srcPath);
    }
    /** Organized files that are the hardlink/clone of a seed copy that still exists. */
    const seedCloneDsts = () => new Set([...seedClones.values()].map(pathKey));
    /** The release copy at src is a seed hardlink/clone of the organized file at dst (same file, or recorded with equal size). */
    const isSeedCopyOf = (src: string, dst: string): boolean => {
      if (pathKey(src) === pathKey(dst)) return false;
      if (isSameInode(src, dst)) return true;
      const recorded = seedClones.get(pathKey(src));
      return !!recorded && pathKey(recorded) === pathKey(dst) && fileSize(src) === fileSize(dst) && fileSize(src) > 0;
    };

    // Cache TMDB show/movie lookups during this run
    const tmdbMemo = new Map<string, any>();

    for (const rawFile of candidates) {
      if (!fs.existsSync(rawFile)) continue;
      const srcPath = path.resolve(rawFile);
      if (isAdultReleaseTitle(srcPath)) continue;
      const ext = path.extname(srcPath).toLowerCase();

      // Handle loose eBooks/Audiobooks sitting in ~/Downloads/tor
      if (srcPath.startsWith(DOWNLOADS_TOR + path.sep) && (EBOOK_EXTS.has(ext) || AUDIOBOOK_EXTS.has(ext))) {
        if (downloading.has(srcPath)) {
          summary.skippedActive++;
          continue;
        }
        const dstBase = EBOOK_EXTS.has(ext) ? BOOKS_DIR : AUDIOBOOKS_DIR;
        const dstPath = path.join(dstBase, sanitizeFilename(path.basename(srcPath, ext)) + ext);
        if (srcPath !== dstPath && !fs.existsSync(dstPath)) {
          const mode = moveOrCloneFile(srcPath, dstPath, seeding.has(srcPath));
          recordOrganizerAction(mode, srcPath, dstPath, 'Moved download to Media library');
          summary.actions.push({ action: mode, from: srcPath, to: dstPath });
          if (mode === 'cloned') summary.cloned++;
          else summary.moved++;
        }
        continue;
      }

      if (!VIDEO_EXTS.has(ext)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(srcPath);
      } catch {
        continue;
      }
      if (stat.size < 25 * 1024 * 1024) continue; // skip sample clips

      if (downloading.has(srcPath)) {
        summary.skippedActive++;
        continue;
      }

      const keepSeeding = seeding.has(srcPath);
      const dbRow = dbByPath.get(srcPath);
      const hint = parseMediaHint(srcPath);
      const inTvFolder = srcPath.startsWith(TV_DIR + path.sep);
      const isTv = inTvFolder || hint.isTv;
      // Only a name that says which season the episode is in can be renamed into a Season NN folder.
      const hasSeasonEpisode =
        hint.season != null && hint.episode != null && (hint.episodeKind === 'sxe' || hint.episodeKind === 'x' || hint.episodeKind === 'season-folder');

      if (isTv && !hasSeasonEpisode) {
        // Never move a file out of TV into Movies because its episode name is unusual (COR-5): an absolute
        // number, an air date or no number at all stays where it is.
        if (!unparsedTvLogged.has(srcPath)) {
          unparsedTvLogged.add(srcPath);
          console.log(`[MediaHub] Organizer left ${path.basename(srcPath)} in place: no season/episode number in its name.`);
        }
        continue;
      }

      let dstPath = srcPath;
      const qualTag = extractQualityTag(path.basename(srcPath), dbRow?.video_res, dbRow?.video_codec);

      if (isTv && hint.season != null && hint.episode != null) {
        const showMemoKey = `tv:${hint.title.toLowerCase()}:${hint.year}`;
        let showMeta = tmdbMemo.get(showMemoKey);
        if (!showMeta) {
          // Prefer parent show's already-enriched TMDB title if present in DB
          let dbShow: any = null;
          if (dbRow?.parent_id) {
            dbShow = db.prepare(`SELECT title, year, tmdb_id FROM media_items WHERE id = ?`).get(dbRow.parent_id);
          }
          if (dbShow?.title) {
            showMeta = { title: dbShow.title, year: dbShow.year || hint.year, tmdbId: dbShow.tmdb_id };
          } else {
            showMeta = (await lookupCanonicalTmdb('tv', hint.title, hint.year, hint.season, hint.episode)) ?? {
              title: hint.title,
              year: hint.year,
            };
          }
          tmdbMemo.set(showMemoKey, showMeta);
        }

        let epTitle = dbRow?.category === 'tv_episode' && dbRow?.title && !/^Episode \d+$/i.test(dbRow.title) ? dbRow.title : '';
        if (!epTitle && showMeta?.tmdbId) {
          const epLookup = await lookupCanonicalTmdb('tv', showMeta.title, showMeta.year, hint.season, hint.episode);
          if (epLookup?.epTitle) epTitle = epLookup.epTitle;
        }

        const cleanShow = sanitizeFilename(showMeta.title);
        const showFolder = showMeta.year ? `${cleanShow} (${showMeta.year})` : cleanShow;
        const sPad = String(hint.season).padStart(2, '0');
        const ePad = String(hint.episode).padStart(2, '0');
        const epPart = epTitle ? ` - ${sanitizeFilename(epTitle)}` : '';
        const targetFilename = `${cleanShow} - S${sPad}E${ePad}${epPart}${qualTag}${ext}`;
        dstPath = path.join(TV_DIR, showFolder, `Season ${sPad}`, targetFilename);
      } else {
        // Movie
        const movMemoKey = `movie:${hint.title.toLowerCase()}:${hint.year}`;
        let movMeta = tmdbMemo.get(movMemoKey);
        if (!movMeta) {
          if (dbRow?.category === 'movie' && dbRow?.enriched === 1 && dbRow?.title) {
            movMeta = { title: dbRow.title, year: dbRow.year || hint.year };
          } else {
            movMeta = (await lookupCanonicalTmdb('movie', hint.title, hint.year)) ?? { title: hint.title, year: hint.year };
          }
          tmdbMemo.set(movMemoKey, movMeta);
        }
        const cleanMovie = sanitizeFilename(movMeta.title);
        const movieFolder = movMeta.year ? `${cleanMovie} (${movMeta.year})` : cleanMovie;
        const targetFilename = `${movieFolder}${qualTag}${ext}`;
        dstPath = path.join(MOVIES_DIR, movieFolder, targetFilename);
      }

      if (path.resolve(dstPath) === srcPath) continue;

      // Copies of the same title already organized in the destination folder (COR-20): for TV the same episode
      // in its Season folder, for a movie any feature-length video in its folder (other quality tags give other
      // file names). A better copy is organized next to them, an equal or worse one counts as a duplicate.
      const dstDir = path.dirname(dstPath);
      let existingPath: string | null = null;
      let upgradeOf: string[] = [];
      if (fs.existsSync(dstPath)) {
        existingPath = dstPath;
      } else {
        const episodeCode =
          isTv && hint.season != null && hint.episode != null
            ? `S${String(hint.season).padStart(2, '0')}E${String(hint.episode).padStart(2, '0')}`
            : null;
        const others = organizedCopies(dstDir, srcPath, episodeCode);
        const seedOf = others.find((o) => isSeedCopyOf(srcPath, o));
        if (seedOf) {
          existingPath = seedOf;
        } else if (others.length > 0) {
          const newRank = qualityRank(path.basename(srcPath), dbRow?.video_res);
          const ranks = others.map((o) => qualityRank(path.basename(o), dbByPath.get(o)?.video_res));
          if (newRank > 0 && ranks.every((r) => r > 0)) {
            if (ranks.every((r) => newRank > r)) upgradeOf = others;
            else existingPath = others[ranks.indexOf(Math.max(...ranks))];
          }
          // Quality unknown on either side: keep both; the new copy is organized under its own file name.
        }
      }

      if (existingPath) {
        if (keepSeeding) {
          // Seed copy whose organized hardlink/clone already exists (e.g. made before clones were recorded):
          // remember the pair so the scanner lists this download once (COR-4).
          if (isSeedCopyOf(srcPath, existingPath) || fileSize(srcPath) === fileSize(existingPath)) {
            recordSeedClone(srcPath, existingPath);
            seedClones.set(pathKey(srcPath), existingPath);
          }
        } else if (srcPath.startsWith(DOWNLOADS_TOR + path.sep) || isSeedCopyOf(srcPath, existingPath)) {
          // A duplicate in Downloads/tor, or the release copy of a download that has stopped seeding and is
          // only a hardlink/clone of the organized file: it frees the release folder, the library keeps the file.
          const seedCopy = !srcPath.startsWith(DOWNLOADS_TOR + path.sep);
          if (await safeTrash(srcPath)) {
            forgetSeedClone(srcPath);
            recordOrganizerAction(
              'dedup_trash',
              srcPath,
              existingPath,
              seedCopy ? `Finished seed copy of an organized file moved to ${TRASH_NAME}` : `Duplicate episode/movie moved to ${TRASH_NAME}`
            );
            summary.duplicatesTrashed++;
            summary.actions.push({ action: 'dedup_trash', from: srcPath, to: existingPath });
          }
        }
        continue;
      }

      const mode = moveOrCloneFile(srcPath, dstPath, keepSeeding);
      migrateSidecarSubtitles(srcPath, dstPath, keepSeeding);
      if (mode === 'cloned') {
        recordSeedClone(srcPath, dstPath);
        seedClones.set(pathKey(srcPath), dstPath);
      }
      if (mode === 'moved') {
        migrateMediaFilePath(srcPath, dstPath);
        if (srcPath.startsWith(DOWNLOADS_TOR + path.sep)) summary.moved++;
        else summary.renamed++;
      } else {
        summary.cloned++;
      }
      recordOrganizerAction(mode, srcPath, dstPath, keepSeeding ? CLONE_NOTE : 'Moved & standardized filename');
      summary.actions.push({ action: mode, from: srcPath, to: dstPath });

      // The new file is a better copy of what was there (COR-20). With organizer_replace_upgrades on, the worse
      // copies go to the Trash (their watch progress moves to the new file on the next scan); otherwise both stay.
      // A copy that is a torrent's file or the organized twin of a seeding download is never replaced.
      for (const old of upgradeOf) {
        if (!replaceUpgrades) {
          recordOrganizerAction('upgrade_kept', old, dstPath, 'Better copy organized; previous copy kept (replacing upgrades is off)');
          continue;
        }
        if (seeding.has(old) || downloading.has(old) || seedCloneDsts().has(pathKey(old))) {
          recordOrganizerAction('upgrade_kept', old, dstPath, 'Better copy organized; previous copy kept (still used by a torrent)');
          continue;
        }
        const oldSubs = sidecarSubtitles(old);
        if (await safeTrash(old)) {
          for (const sub of oldSubs) await safeTrash(sub);
          recordOrganizerAction('upgrade_replace', old, dstPath, `Replaced by a better copy; previous copy moved to ${TRASH_NAME}`);
          summary.upgradesReplaced = (summary.upgradesReplaced ?? 0) + 1;
          summary.actions.push({ action: 'upgrade_replace', from: old, to: dstPath });
        }
      }
    }

    // Clean up release spam (.nfo, readme .txt) & empty leftover folders
    const cleanupRoots = importDownloads ? [DOWNLOADS_TOR, TV_DIR, MOVIES_DIR] : [TV_DIR, MOVIES_DIR];
    const trashedJunk = await cleanupEmptyAndJunkFolders(cleanupRoots, torrentState);
    summary.junkCleaned = trashedJunk.length;
    for (const j of trashedJunk) {
      recordOrganizerAction('trash_junk', j, TRASH_NAME, 'Cleaned torrent spam / empty folder');
    }

    if (summary.moved + summary.renamed + summary.cloned + summary.duplicatesTrashed > 0) {
      await scanAllLibraries();
    }
  } finally {
    organizing = false;
  }

  return summary;
}

export function getRetiredLeftovers(): Array<{ name: string; path: string; exists: boolean }> {
  const targets: Array<{ name: string; path: string }> = [];
  if (IS_WINDOWS) {
    const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    const appNames = ['Jellyfin', 'Jellyseerr', 'Radarr', 'Sonarr', 'Bazarr', 'Lidarr'];
    for (const n of appNames) {
      targets.push({ name: `ProgramData\\${n}`, path: path.join(programData, n) });
      targets.push({ name: `AppData\\Local\\${n}`, path: path.join(localAppData, n) });
    }
  } else {
    const share = path.join(HOME, '.local', 'share');
    const appSup = path.join(HOME, 'Library', 'Application Support');
    targets.push(
      ...['jellyfin', 'jellyseerr', 'radarr', 'sonarr', 'bazarr', 'lidarr', 'navidrome', 'chaptarr', 'shelfmark', 'audiobookshelf', 'bitmagnet'].map(
        (n) => ({ name: `~/.local/share/${n}`, path: path.join(share, n) })
      ),
      ...['Jellyfin', 'Jellyseerr', 'Radarr', 'Sonarr', 'Bazarr', 'Lidarr'].map((n) => ({
        name: `Application Support/${n}`,
        path: path.join(appSup, n),
      }))
    );
  }
  return targets.map((t) => ({ ...t, exists: fs.existsSync(t.path) })).filter((t) => t.exists);
}

/**
 * Trash only the retired folders the user selected (SEC-10). Each requested path must exactly match an
 * entry of getRetiredLeftovers() as it is now; anything else is reported back in `rejected` and left alone.
 */
export async function trashRetiredLeftovers(
  selectedPaths: string[]
): Promise<{ trashed: string[]; count: number; rejected: string[] }> {
  const existing = getRetiredLeftovers();
  const norm = (p: string) => (IS_WINDOWS ? path.resolve(p).toLowerCase() : path.resolve(p));
  const wanted = new Set(selectedPaths.map((p) => norm(String(p))));
  const selected = existing.filter((item) => wanted.has(norm(item.path)));
  const known = new Set(selected.map((item) => norm(item.path)));
  const rejected = selectedPaths.map(String).filter((p) => !known.has(norm(p)));
  const trashed: string[] = [];
  for (const item of selected) {
    await safeTrash(item.path);
    if (!fs.existsSync(item.path)) {
      trashed.push(item.name);
      recordOrganizerAction('trash_retired', item.path, TRASH_NAME, 'Reclaimed retired daemon leftover');
    }
  }
  return { trashed, count: trashed.length, rejected };
}
