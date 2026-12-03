import fs from 'fs';
import path from 'path';
import {
  archiveMediaItem,
  buildArchivedSnapshotFromItem,
  buildCanonicalKey,
  ensureCanonicalKeys,
  getCanonicalKeyForLocalItem,
  getDb,
  getMediaById,
  hydrateItem,
  listChildren,
  purgeMediaItemRecord,
  recordOrganizerAction,
  type ArchivedItemSnapshot,
} from './db.js';
import {
  DOWNLOADS_ROOT,
  DOWNLOADS_TOR,
  GAME_DOWNLOADS_ROOT,
  getDirSizeBytes,
  IS_MAC,
  IS_WINDOWS,
  isPathInside,
  MEDIA_ROOT,
  moveToTrash,
  trashPath,
} from './platform.js';
import { detachTransmissionTorrents, findMatchingTransmissionTorrents, type MatchedTransmissionTorrent } from './torrentClient.js';
import { formatBytes, getVault } from './vault.js';

const TRASH_NAME = IS_WINDOWS ? 'Recycle Bin' : IS_MAC ? 'macOS Trash' : 'Trash';

const REAL_MEDIA_EXTS = new Set([
  '.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm', '.ts', '.m2ts',
  '.flac', '.m4a', '.mp3', '.aac', '.opus', '.ogg', '.wav', '.alac', '.m4b',
  '.epub', '.pdf', '.cbz', '.cbr', '.mobi', '.azw3',
  '.nes', '.sfc', '.smc', '.gba', '.gbc', '.gb', '.n64', '.z64', '.v64', '.nds', '.md', '.gen', '.bin', '.cue', '.chd', '.iso',
  '.app', '.dmg', '.pkg', '.exe', '.msi',
]);
const SUB_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);

function getProtectedDirSet(): Set<string> {
  const dirs = [
    MEDIA_ROOT,
    DOWNLOADS_ROOT,
    DOWNLOADS_TOR,
    path.join(MEDIA_ROOT, 'Movies'),
    path.join(MEDIA_ROOT, 'TV'),
    path.join(MEDIA_ROOT, 'Music'),
    path.join(MEDIA_ROOT, 'Audiobooks'),
    path.join(MEDIA_ROOT, 'Books'),
    path.join(MEDIA_ROOT, 'Games'),
    GAME_DOWNLOADS_ROOT,
    path.join(DOWNLOADS_TOR, 'incom'),
    path.join(DOWNLOADS_TOR, 'comp'),
  ];
  const out = new Set<string>();
  for (const d of dirs) {
    const r = path.resolve(d);
    out.add(IS_WINDOWS ? r.toLowerCase() : r);
    try {
      if (fs.existsSync(r)) {
        const real = fs.realpathSync(r);
        out.add(IS_WINDOWS ? real.toLowerCase() : real);
      }
    } catch {
      // ignore
    }
  }
  return out;
}

function isProtectedDir(dirPath: string, protectedSet: Set<string>): boolean {
  const r = path.resolve(dirPath);
  const norm = IS_WINDOWS ? r.toLowerCase() : r;
  if (protectedSet.has(norm)) return true;
  try {
    if (fs.existsSync(r)) {
      const real = fs.realpathSync(r);
      if (protectedSet.has(IS_WINDOWS ? real.toLowerCase() : real)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function dirHasRemainingRealMedia(dirPath: string): boolean {
  if (!fs.existsSync(dirPath)) return false;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return true; // conservative: don't trash unreadable folder
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.toLowerCase().endsWith('.app')) return true;
        stack.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (REAL_MEDIA_EXTS.has(ext)) {
          // Ignore tiny video sample clips (< 25 MB)
          if (['.mkv', '.mp4', '.m4v', '.mov', '.avi', '.webm'].includes(ext)) {
            try {
              if (fs.statSync(full).size < 25 * 1024 * 1024) continue;
            } catch {
              continue;
            }
          }
          return true;
        }
      }
    }
  }
  return false;
}

function collectMatchingSidecarSubtitles(mediaFilePath: string): string[] {
  const subs: string[] = [];
  const dir = path.dirname(mediaFilePath);
  const stem = path.basename(mediaFilePath, path.extname(mediaFilePath));
  if (!fs.existsSync(dir)) return subs;
  try {
    for (const f of fs.readdirSync(dir)) {
      const ext = path.extname(f).toLowerCase();
      if (!SUB_EXTS.has(ext)) continue;
      const fStem = path.basename(f, ext);
      if (fStem === stem || fStem.startsWith(stem + '.')) {
        subs.push(path.join(dir, f));
      }
    }
  } catch {
    // ignore
  }
  return subs;
}

/**
 * Categories whose canonical key is specific enough to find "the same title" on another hub (COR-10).
 * Movies and TV use a TMDB id or title + year / show + SxxEyy. Every other category falls back to
 * title:<category>:<title>:<year>, which has no artist or author (and ebooks have no year, games use the
 * file name), so two different albums, books or games can share a key. Removals for those categories
 * therefore only ever travel by the exact item id on the hub that holds the copy, never by key.
 */
const KEY_REMOVABLE_CATEGORIES = new Set(['movie', 'tv_show', 'tv_episode']);

export function canRemoveAcrossMeshByKey(category: unknown): boolean {
  return KEY_REMOVABLE_CATEGORIES.has(String(category || '').trim());
}

export interface LocalRemovalRequest {
  itemId?: string;
  canonicalKey?: string;
  category?: string;
  tmdbId?: number | null;
  parentTmdbId?: number | null;
  title?: string;
  year?: string;
  seasonNum?: number | null;
  episodeNum?: number | null;
  /** Keep an archived record of the item in the library (default true); false removes it from the library. */
  keepWatched?: boolean;
  /** Also mark the kept record as watched (default false: its real watched state and progress are kept, COR-32). */
  markWatched?: boolean;
  watchedOnly?: boolean;
  source?: string;
  deletedAt?: number;
  /**
   * Safety guard for delayed offline CRDT tombstones: skip trashing any local
   * file whose addedAt or mtimeMs is >= maxFileAgeBeforeTs (protects newer re-downloads).
   */
  maxFileAgeBeforeTs?: number;
}

export interface LocalRemovalResult {
  ok: boolean;
  found: boolean;
  nodeName: string;
  nodeLabel: string;
  trashedPaths: string[];
  trashedTorrents: string[];
  freedBytes: number;
  archivedCount: number;
  removedCount: number;
  skippedNewerCount: number;
  canonicalKeys: string[];
  archivedSnapshots: ArchivedItemSnapshot[];
  primaryItem: any | null;
  errors: string[];
}

export function findLocalItemsMatchingRequest(req: LocalRemovalRequest): any[] {
  if (req.itemId) {
    const it = getMediaById(req.itemId);
    return it ? [it] : [];
  }

  const targetKey = (req.canonicalKey || '').trim();
  const cat = (req.category || '').trim();

  // Precompute fallback key if caller sent fields without canonicalKey
  const computedKey =
    targetKey ||
    (req.category && req.title
      ? buildCanonicalKey({
          category: req.category,
          tmdbId: req.tmdbId,
          parentTmdbId: req.parentTmdbId,
          title: req.title,
          parentTitle: req.title,
          year: req.year,
          seasonNum: req.seasonNum,
          episodeNum: req.episodeNum,
        })
      : '');
  const tmdbId = req.tmdbId ? Number(req.tmdbId) : null;
  if (!computedKey && !tmdbId) return [];

  // PERF-17: only the rows that can match (stored canonical_key or tmdb_id, both indexed) are read and hydrated,
  // instead of the whole category with a parent lookup per row.
  ensureCanonicalKeys();
  const rows = getDb()
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE (m.canonical_key = ? OR m.tmdb_id = ?)${cat ? ' AND m.category = ?' : ''}
       ORDER BY m.rowid ASC`
    )
    .all(...(cat ? [computedKey, tmdbId, cat] : [computedKey, tmdbId])) as any[];

  const matches: any[] = [];
  for (const r of rows) {
    const item = hydrateItem(r);
    if (!item) continue;
    if (computedKey && String(r.canonical_key ?? '') === computedKey) {
      matches.push(item);
      continue;
    }
    if (tmdbId && item.tmdbId === req.tmdbId && (!cat || item.category === cat)) {
      if (item.category === 'tv_episode') {
        if (item.seasonNum === req.seasonNum && item.episodeNum === req.episodeNum) {
          matches.push(item);
        }
      } else {
        matches.push(item);
      }
    }
  }

  return matches;
}

export async function removeLocalMediaFiles(req: LocalRemovalRequest): Promise<LocalRemovalResult> {
  const vault = getVault();
  const keepWatched = req.keepWatched !== false;
  const markWatched = keepWatched && req.markWatched === true;
  const watchedOnly = Boolean(req.watchedOnly);
  const source = req.source || 'manual';
  const now = req.deletedAt || Date.now();

  const result: LocalRemovalResult = {
    ok: true,
    found: false,
    nodeName: vault.nodeName,
    nodeLabel: vault.nodeLabel,
    trashedPaths: [],
    trashedTorrents: [],
    freedBytes: 0,
    archivedCount: 0,
    removedCount: 0,
    skippedNewerCount: 0,
    canonicalKeys: [],
    archivedSnapshots: [],
    primaryItem: null,
    errors: [],
  };

  const matchedTop = findLocalItemsMatchingRequest(req);
  if (matchedTop.length === 0) {
    return result;
  }

  result.found = true;

  // Expand containers (tv_show, music_album) into leaf file items
  const leafItems: any[] = [];
  const containers: any[] = [];
  const seenLeafIds = new Set<string>();

  for (const m of matchedTop) {
    if (m.category === 'tv_show' || m.category === 'music_album') {
      containers.push(m);
      const children = listChildren(m.id).filter((c): c is NonNullable<typeof c> => Boolean(c));
      for (const ch of children) {
        if (watchedOnly && !ch.completed) continue;
        if (!seenLeafIds.has(ch.id)) {
          seenLeafIds.add(ch.id);
          leafItems.push(ch);
        }
      }
    } else if (!seenLeafIds.has(m.id)) {
      seenLeafIds.add(m.id);
      leafItems.push(m);
    }
  }

  const protectedDirs = getProtectedDirSet();
  const primaryRealFiles: string[] = [];
  const allFilePathsToTrash: string[] = [];
  const candidateParentDirs = new Set<string>();
  const leafToProcess: any[] = [];

  for (const item of leafItems) {
    // Timestamp safety guard for offline CRDT tombstones
    if (req.maxFileAgeBeforeTs && !item.filesRemoved) {
      const fileTs = Math.max(Number(item.addedAt || 0), Number(item.mtimeMs || 0));
      if (fileTs >= req.maxFileAgeBeforeTs) {
        result.skippedNewerCount++;
        continue;
      }
    }

    leafToProcess.push(item);
    if (item.filesRemoved) continue;

    const itemPaths: string[] = [];
    if (item.filePath && !item.filePath.startsWith('virtual://') && !item.filePath.startsWith('archived://')) {
      itemPaths.push(item.filePath);
    }
    if (Array.isArray(item.extra?.files)) {
      for (const f of item.extra.files) {
        if (typeof f === 'string' && f.trim()) itemPaths.push(f);
      }
    }

    for (const rawP of itemPaths) {
      const resolved = path.resolve(rawP);
      const allowed = isPathInside(resolved, MEDIA_ROOT) || isPathInside(resolved, DOWNLOADS_ROOT);
      if (!allowed) continue;
      primaryRealFiles.push(resolved);
      allFilePathsToTrash.push(resolved);
      candidateParentDirs.add(path.dirname(resolved));

      // Collect sidecar subtitles matching this media file
      for (const sp of collectMatchingSidecarSubtitles(resolved)) {
        const sr = path.resolve(sp);
        if (isPathInside(sr, MEDIA_ROOT) || isPathInside(sr, DOWNLOADS_ROOT)) {
          allFilePathsToTrash.push(sr);
        }
      }
    }

    if (Array.isArray(item.subtitles)) {
      for (const sub of item.subtitles) {
        const sp = String(sub?.path || '').trim();
        if (!sp || sp.startsWith('http://') || sp.startsWith('https://')) continue;
        const sr = path.resolve(sp);
        if (isPathInside(sr, MEDIA_ROOT) || isPathInside(sr, DOWNLOADS_ROOT)) {
          allFilePathsToTrash.push(sr);
        }
      }
    }
  }

  // 1. Find the Transmission torrents that seed exactly these files (read-only; files must still be on disk).
  //    They are detached only after their files were trashed (COR-33), so a failed trash leaves them managed.
  let seedTorrents: MatchedTransmissionTorrent[] = [];
  if (primaryRealFiles.length > 0) {
    try {
      seedTorrents = await findMatchingTransmissionTorrents(primaryRealFiles);
    } catch {
      // Transmission offline or unreachable — proceed safely with file removal
    }
  }

  // 2. Move collected files safely to OS Trash / Recycle Bin
  const seenTrash = new Set<string>();
  const successfullyTrashedPrimary = new Set<string>();
  const failedPrimary = new Set<string>();
  const normKey = (p: string) => (IS_WINDOWS ? path.resolve(p).toLowerCase() : path.resolve(p));

  const trashOne = async (rawTarget: string, countBytes = true) => {
    const resolved = path.resolve(rawTarget);
    const nk = normKey(resolved);
    if (seenTrash.has(nk)) return;
    seenTrash.add(nk);

    if (isProtectedDir(resolved, protectedDirs)) return;
    if (!fs.existsSync(resolved)) {
      successfullyTrashedPrimary.add(nk);
      return;
    }

    let targetBytes = 0;
    try {
      const st = fs.statSync(resolved);
      if (countBytes) targetBytes = st.isDirectory() ? await getDirSizeBytes(resolved) : st.size;
    } catch {
      targetBytes = 0;
    }

    const trashed = await trashPath(resolved);
    if (trashed.ok) {
      result.trashedPaths.push(resolved);
      result.freedBytes += targetBytes;
      successfullyTrashedPrimary.add(nk);
    } else {
      failedPrimary.add(nk);
      result.errors.push(
        `Could not move "${path.basename(resolved)}" to ${TRASH_NAME}${trashed.reason ? ` (${trashed.reason})` : ''}; it was not deleted`
      );
    }
  };

  for (const rawTarget of allFilePathsToTrash) {
    await trashOne(rawTarget);
  }

  // 2b. Detach only the torrents whose files all left the library, then trash their Downloads/tor seed copies
  const detachable = seedTorrents.filter(
    (t) => t.matchedFiles.length > 0 && t.matchedFiles.every((f) => successfullyTrashedPrimary.has(normKey(f)))
  );
  if (detachable.length > 0) {
    let detached: MatchedTransmissionTorrent[] = [];
    try {
      detached = await detachTransmissionTorrents(detachable);
    } catch {
      detached = [];
    }
    for (const t of detached) {
      result.trashedTorrents.push(t.name);
      if (t.seedPath && isPathInside(t.seedPath, DOWNLOADS_ROOT) && !isProtectedDir(t.seedPath, protectedDirs)) {
        await trashOne(t.seedPath);
      }
      // Release copies inside Media (e.g. Media/Movies/<Release>/) that the organizer hardlinked/cloned into
      // place while seeding (COR-4). They share their data with the file just trashed, so they add no bytes
      // to the freed total, and their folder is cleaned up below like the organized one.
      for (const copy of t.seedFiles ?? []) {
        const resolved = path.resolve(copy);
        if (!isPathInside(resolved, MEDIA_ROOT) || isProtectedDir(resolved, protectedDirs)) continue;
        await trashOne(resolved, false);
        for (const sp of collectMatchingSidecarSubtitles(resolved)) {
          if (isPathInside(path.resolve(sp), MEDIA_ROOT)) await trashOne(sp, false);
        }
        candidateParentDirs.add(path.dirname(resolved));
      }
    }
  }

  // 3. Clean up empty or junk-only parent folders (e.g. Movie folder, Season folder -> Show folder)
  const dirsToCheck = Array.from(candidateParentDirs).sort((a, b) => b.length - a.length);
  for (const dir of dirsToCheck) {
    let cur = path.resolve(dir);
    for (let depth = 0; depth < 2; depth++) {
      if (!fs.existsSync(cur)) break;
      if (isProtectedDir(cur, protectedDirs)) break;
      const insideAllowed = isPathInside(cur, MEDIA_ROOT) || isPathInside(cur, DOWNLOADS_ROOT);
      if (!insideAllowed) break;
      if (dirHasRemainingRealMedia(cur)) break;

      const parent = path.dirname(cur);
      const ok = await moveToTrash(cur);
      if (ok) {
        result.trashedPaths.push(cur);
      }
      cur = parent;
    }
  }

  // 4. Update SQLite rows: archive (keep as watched) OR purge
  const canonicalSet = new Set<string>();

  for (const item of leafToProcess) {
    // If primary file still exists on disk and failed to move to trash, do NOT lie in DB
    const fp = item.filePath ? path.resolve(item.filePath) : '';
    if (fp && !item.filesRemoved && failedPrimary.has(normKey(fp)) && fs.existsSync(fp)) {
      continue;
    }

    const cKey = getCanonicalKeyForLocalItem(item);
    if (cKey) canonicalSet.add(cKey);

    if (keepWatched) {
      const archived = archiveMediaItem(item.id, markWatched, source, now);
      if (archived?.item) {
        result.archivedCount++;
        const snap = buildArchivedSnapshotFromItem(archived.item, now);
        if (snap) result.archivedSnapshots.push(snap);
        if (!result.primaryItem) result.primaryItem = archived.item;
      }
    } else {
      if (purgeMediaItemRecord(item.id)) {
        result.removedCount++;
      }
    }
  }

  // Update containers (tv_show / music_album)
  for (const cont of containers) {
    const cKey = getCanonicalKeyForLocalItem(cont);
    if (cKey && !watchedOnly) canonicalSet.add(cKey);
    const remainingChildren = listChildren(cont.id).filter((c): c is NonNullable<typeof c> => Boolean(c));
    const playableLeft = remainingChildren.filter((c) => !c.filesRemoved);

    if (keepWatched) {
      if (!watchedOnly && playableLeft.length === 0) {
        const archived = archiveMediaItem(cont.id, markWatched && remainingChildren.length === 0, source, now);
        if (archived?.item) {
          const snap = buildArchivedSnapshotFromItem(archived.item, now);
          if (snap) result.archivedSnapshots.push(snap);
          result.primaryItem = archived.item;
        }
      } else {
        result.primaryItem = getMediaById(cont.id);
      }
    } else if (remainingChildren.length === 0) {
      purgeMediaItemRecord(cont.id);
    }
  }

  result.canonicalKeys = Array.from(canonicalSet);

  if (result.trashedPaths.length > 0) {
    const label = matchedTop[0]?.title || 'Media Item';
    recordOrganizerAction(
      'remove_files',
      result.trashedPaths[0],
      TRASH_NAME,
      `Removed ${result.trashedPaths.length} item(s) (${formatBytes(result.freedBytes)}) for "${label}" · ${
        keepWatched ? (markWatched ? 'kept as watched in library' : 'kept in library') : 'removed from library'
      }`
    );
  }

  if (result.errors.length > 0 && result.trashedPaths.length === 0 && result.archivedCount === 0 && result.removedCount === 0) {
    result.ok = false;
  }

  return result;
}

export interface ForgetArchivedResult {
  /** Archived rows deleted (containers count once). */
  forgotten: number;
  /** Matches left alone because they (or one of their tracks / episodes) still have files on disk. */
  keptPlayable: number;
  /** A key-only request for a category whose key can collide (COR-10): nothing was matched. */
  ambiguous: boolean;
  titles: string[];
}

function isFullyArchived(item: any): boolean {
  if (!item || !item.filesRemoved) return false;
  if (item.category === 'tv_show' || item.category === 'music_album') {
    return listChildren(item.id).every((c) => !c || Boolean(c.filesRemoved));
  }
  return true;
}

/**
 * "Forget" an archived item (COR-21): a metadata-only purge. It deletes library rows that have no files left
 * and never trashes anything, never creates a removal tombstone and never touches a row that is playable
 * (one whose files came back, or a container with a playable child). Matching is by exact id, or by canonical
 * key only for movies and TV, whose key identifies one title (COR-10).
 */
export function forgetLocalArchivedItems(req: { itemId?: string; canonicalKey?: string; category?: string }): ForgetArchivedResult {
  const out: ForgetArchivedResult = { forgotten: 0, keptPlayable: 0, ambiguous: false, titles: [] };
  let matches: any[];
  if (req.itemId) {
    matches = findLocalItemsMatchingRequest({ itemId: req.itemId });
  } else {
    const key = String(req.canonicalKey || '').trim();
    const category = String(req.category || '').trim();
    if (!key || !category) return out;
    if (!canRemoveAcrossMeshByKey(category)) {
      out.ambiguous = true;
      return out;
    }
    matches = findLocalItemsMatchingRequest({ canonicalKey: key, category }).filter((m) => m.category === category);
  }
  for (const m of matches) {
    if (!m || m.category === 'adult') continue;
    if (!isFullyArchived(m)) {
      out.keptPlayable++;
      continue;
    }
    if (purgeMediaItemRecord(m.id)) {
      out.forgotten++;
      out.titles.push(String(m.title || ''));
    }
  }
  return out;
}
