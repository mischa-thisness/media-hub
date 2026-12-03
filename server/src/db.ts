import crypto from 'crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { redactSecretUrl } from './secretUrl.js';
import { MEDIAHUB_DIR } from './vault.js';

export type MediaCategory =
  | 'movie'
  | 'tv_show'
  | 'tv_episode'
  | 'music_album'
  | 'music_track'
  | 'audiobook'
  | 'ebook'
  | 'game';

export interface MediaRow {
  id: string;
  category: MediaCategory;
  parent_id: string | null;
  title: string;
  sort_title: string;
  subtitle: string;
  year: string;
  overview: string;
  rating: number | null;
  genres_json: string;
  cast_json: string;
  season_num: number | null;
  episode_num: number | null;
  tmdb_id: number | null;
  poster_url: string | null;
  backdrop_url: string | null;
  file_path: string;
  size_bytes: number;
  duration_sec: number;
  video_codec: string;
  video_res: string;
  audio_codec: string;
  subtitles_json: string;
  extra_json: string;
  mtime_ms: number;
  added_at: number;
  enriched: number;
}

const DB_PATH = path.join(MEDIAHUB_DIR, 'mediahub.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS media_items (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    parent_id TEXT,
    title TEXT NOT NULL,
    sort_title TEXT NOT NULL,
    subtitle TEXT DEFAULT '',
    year TEXT DEFAULT '',
    overview TEXT DEFAULT '',
    rating REAL,
    genres_json TEXT DEFAULT '[]',
    cast_json TEXT DEFAULT '[]',
    season_num INTEGER,
    episode_num INTEGER,
    tmdb_id INTEGER,
    poster_url TEXT,
    backdrop_url TEXT,
    file_path TEXT UNIQUE NOT NULL,
    size_bytes INTEGER DEFAULT 0,
    duration_sec INTEGER DEFAULT 0,
    video_codec TEXT DEFAULT '',
    video_res TEXT DEFAULT '',
    audio_codec TEXT DEFAULT '',
    subtitles_json TEXT DEFAULT '[]',
    extra_json TEXT DEFAULT '{}',
    mtime_ms INTEGER DEFAULT 0,
    added_at INTEGER NOT NULL,
    enriched INTEGER DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_media_category ON media_items(category);
  CREATE INDEX IF NOT EXISTS idx_media_parent ON media_items(parent_id);
  CREATE INDEX IF NOT EXISTS idx_media_tmdb ON media_items(tmdb_id);

  CREATE TABLE IF NOT EXISTS playback_state (
    item_id TEXT PRIMARY KEY,
    position_sec INTEGER DEFAULT 0,
    duration_sec INTEGER DEFAULT 0,
    completed INTEGER DEFAULT 0,
    play_count INTEGER DEFAULT 0,
    last_played_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS watchlist (
    key TEXT PRIMARY KEY,
    media_type TEXT NOT NULL,
    title TEXT NOT NULL,
    subtitle TEXT DEFAULT '',
    year TEXT DEFAULT '',
    poster_url TEXT,
    backdrop_url TEXT,
    rating REAL,
    payload_json TEXT NOT NULL,
    added_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS imdb_ratings (
    imdb_id TEXT PRIMARY KEY,
    rating REAL NOT NULL,
    votes INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS kv_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS external_ratings_cache (
    cache_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS playback_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL,
    title TEXT NOT NULL,
    show_title TEXT DEFAULT '',
    category TEXT NOT NULL,
    season_num INTEGER,
    episode_num INTEGER,
    poster_url TEXT,
    position_sec INTEGER DEFAULT 0,
    duration_sec INTEGER DEFAULT 0,
    progress_pct INTEGER DEFAULT 0,
    completed INTEGER DEFAULT 0,
    source TEXT DEFAULT 'iina',
    played_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_pb_hist_played ON playback_history(played_at DESC);
  CREATE INDEX IF NOT EXISTS idx_pb_hist_item ON playback_history(item_id);

  CREATE TABLE IF NOT EXISTS organizer_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    from_path TEXT NOT NULL,
    to_path TEXT NOT NULL,
    note TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );

  -- COR-4: a seeding file the organizer hardlinked/cloned into its organized place. The scanner skips the
  -- seed copy while the organized copy exists, so one download is one library item.
  CREATE TABLE IF NOT EXISTS organizer_clones (
    src_path TEXT PRIMARY KEY,
    dst_path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ai_cache (
    cache_key TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_ratings (
    key TEXT PRIMARY KEY,
    media_type TEXT NOT NULL,
    title TEXT NOT NULL,
    stars INTEGER NOT NULL,
    note TEXT DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS collections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS collection_items (
    collection_id TEXT NOT NULL,
    item_key TEXT NOT NULL,
    item_id TEXT,
    media_type TEXT NOT NULL,
    title TEXT NOT NULL,
    year TEXT DEFAULT '',
    poster_url TEXT,
    position INTEGER DEFAULT 0,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (collection_id, item_key)
  );

  CREATE INDEX IF NOT EXISTS idx_collection_items_col ON collection_items(collection_id, position, added_at);

  CREATE TABLE IF NOT EXISTS peer_tombstones (
    canonical_key TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    tmdb_id INTEGER,
    parent_tmdb_id INTEGER,
    title TEXT DEFAULT '',
    year TEXT DEFAULT '',
    season_num INTEGER,
    episode_num INTEGER,
    keep_watched INTEGER DEFAULT 1,
    deleted_at INTEGER NOT NULL,
    requested_by TEXT DEFAULT '',
    applied_locally_at INTEGER DEFAULT 0
  );

  -- Deleted watchlist entries and cleared ratings (COR-11), exchanged with peers so a removal is not undone by
  -- a peer that still has the entry. kind is 'watchlist' or 'rating'; the newer of row time and deleted_at wins.
  CREATE TABLE IF NOT EXISTS state_tombstones (
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    PRIMARY KEY (kind, key)
  );

  -- Removal requests from other hubs (remove-files calls and sync tombstones) wait here for local approval (SEC-3)
  CREATE TABLE IF NOT EXISTS peer_removal_requests (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    dedupe_key TEXT NOT NULL,
    identity TEXT NOT NULL,
    identity_label TEXT DEFAULT '',
    category TEXT DEFAULT '',
    title TEXT DEFAULT '',
    year TEXT DEFAULT '',
    match_count INTEGER DEFAULT 0,
    request_json TEXT NOT NULL,
    deleted_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    decided_at INTEGER DEFAULT 0,
    result_json TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_peer_removal_requests_status ON peer_removal_requests(status, received_at);

  -- Local SFW Searchable Torrent Catalog Index (Archive.org Open Media, User Custom Sources, Prowlarr Harvest)
  CREATE TABLE IF NOT EXISTS torrent_index (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    info_hash TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    clean_title TEXT NOT NULL,
    clean_title_norm TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL,
    imdb_id TEXT DEFAULT '',
    tmdb_id INTEGER,
    year INTEGER,
    quality TEXT DEFAULT '',
    hdr TEXT DEFAULT '',
    codec TEXT DEFAULT '',
    size_bytes INTEGER DEFAULT 0,
    seeders INTEGER DEFAULT 0,
    leechers INTEGER DEFAULT 0,
    source TEXT NOT NULL,
    magnet_url TEXT DEFAULT '',
    torrent_url TEXT DEFAULT '',
    poster_url TEXT DEFAULT '',
    imdb_rating REAL,
    imdb_votes INTEGER DEFAULT 0,
    season_num INTEGER,
    episode_num INTEGER,
    published_at INTEGER DEFAULT 0,
    indexed_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tor_idx_cat_seeds ON torrent_index(category, seeders DESC);
  CREATE INDEX IF NOT EXISTS idx_tor_idx_imdb ON torrent_index(imdb_id);
  CREATE INDEX IF NOT EXISTS idx_tor_idx_tmdb ON torrent_index(tmdb_id);
  CREATE INDEX IF NOT EXISTS idx_tor_idx_norm ON torrent_index(clean_title_norm, year);
  CREATE INDEX IF NOT EXISTS idx_tor_idx_rating ON torrent_index(imdb_rating DESC, seeders DESC);
  CREATE INDEX IF NOT EXISTS idx_tor_idx_source ON torrent_index(source);
  CREATE INDEX IF NOT EXISTS idx_tor_idx_quality ON torrent_index(quality, seeders DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS torrent_index_fts USING fts5(
    title,
    clean_title,
    imdb_id,
    source,
    quality,
    category,
    content='torrent_index',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );

  CREATE TRIGGER IF NOT EXISTS trg_torrent_index_ai AFTER INSERT ON torrent_index BEGIN
    INSERT INTO torrent_index_fts(rowid, title, clean_title, imdb_id, source, quality, category)
    VALUES (new.id, new.title, new.clean_title, new.imdb_id, new.source, new.quality, new.category);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_torrent_index_ad AFTER DELETE ON torrent_index BEGIN
    INSERT INTO torrent_index_fts(torrent_index_fts, rowid, title, clean_title, imdb_id, source, quality, category)
    VALUES ('delete', old.id, old.title, old.clean_title, old.imdb_id, old.source, old.quality, old.category);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_torrent_index_au AFTER UPDATE ON torrent_index BEGIN
    INSERT INTO torrent_index_fts(torrent_index_fts, rowid, title, clean_title, imdb_id, source, quality, category)
    VALUES ('delete', old.id, old.title, old.clean_title, old.imdb_id, old.source, old.quality, old.category);
    INSERT INTO torrent_index_fts(rowid, title, clean_title, imdb_id, source, quality, category)
    VALUES (new.id, new.title, new.clean_title, new.imdb_id, new.source, new.quality, new.category);
  END;

  -- External Critic Charts, Aggregator Lists & User-Imported Curated Playlists
  CREATE TABLE IF NOT EXISTS curated_playlists (
    id TEXT PRIMARY KEY,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    description TEXT DEFAULT '',
    source_type TEXT NOT NULL,
    source_url TEXT DEFAULT '',
    media_type TEXT NOT NULL,
    badge TEXT DEFAULT '',
    is_builtin INTEGER DEFAULT 0,
    item_count INTEGER DEFAULT 0,
    matched_count INTEGER DEFAULT 0,
    last_synced_at INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS curated_playlist_items (
    playlist_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    item_key TEXT NOT NULL,
    media_type TEXT NOT NULL,
    title TEXT NOT NULL,
    author_or_creator TEXT DEFAULT '',
    year TEXT DEFAULT '',
    tmdb_id INTEGER,
    imdb_id TEXT DEFAULT '',
    poster_url TEXT,
    backdrop_url TEXT,
    overview TEXT DEFAULT '',
    critic_score REAL,
    critic_source TEXT DEFAULT '',
    imdb_rating REAL,
    imdb_votes INTEGER DEFAULT 0,
    audience_score REAL,
    external_url TEXT DEFAULT '',
    torrent_status TEXT DEFAULT 'unchecked',
    best_seeders INTEGER DEFAULT 0,
    best_quality TEXT DEFAULT '',
    best_size_bytes INTEGER DEFAULT 0,
    best_source TEXT DEFAULT '',
    best_magnet TEXT DEFAULT '',
    best_torrent_url TEXT DEFAULT '',
    torrent_count INTEGER DEFAULT 0,
    matched_at INTEGER DEFAULT 0,
    PRIMARY KEY (playlist_id, item_key)
  );

  CREATE INDEX IF NOT EXISTS idx_curated_items_pl ON curated_playlist_items(playlist_id, position ASC);
  CREATE INDEX IF NOT EXISTS idx_curated_items_match ON curated_playlist_items(playlist_id, torrent_status, best_seeders DESC);

  -- Clean up any legacy adult/private tables or items so MediaHub stays strictly 100% SFW
  DROP TRIGGER IF EXISTS trg_adult_tor_ai;
  DROP TRIGGER IF EXISTS trg_adult_tor_ad;
  DROP TRIGGER IF EXISTS trg_adult_tor_au;
  DROP TABLE IF EXISTS adult_torrent_index_fts;
  DROP TABLE IF EXISTS adult_torrent_index;
  DROP TABLE IF EXISTS adult_curated_playlist_items;
  DROP TABLE IF EXISTS adult_curated_playlists;
  DELETE FROM media_items WHERE category = 'adult';
  DELETE FROM playback_history WHERE category = 'adult';
  DELETE FROM watchlist WHERE media_type = 'adult';
  DELETE FROM user_ratings WHERE media_type = 'adult';
`);

// Safe idempotent column migration for watched-archive support (files removed, kept as watched in library)
{
  const cols = db.prepare(`PRAGMA table_info(media_items)`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'archived_at')) {
    db.exec(`ALTER TABLE media_items ADD COLUMN archived_at INTEGER DEFAULT 0`);
  }
  // PERF-1: when the scanner last asked TMDB about an unmatched item, so it retries with a backoff instead of every scan.
  if (!cols.some((c) => c.name === 'enrich_attempted_at')) {
    db.exec(`ALTER TABLE media_items ADD COLUMN enrich_attempted_at INTEGER DEFAULT 0`);
  }
  // PERF-17: the peer-mesh identity of a row (see buildCanonicalKey), stored and indexed so matching a key is a
  // lookup instead of hydrating a whole category and recomputing keys in JS. NULL means "not computed yet":
  // ensureCanonicalKeys() fills those in, and the triggers below reset a row (and its children, whose key
  // depends on the parent's tmdb id / title / year) whenever an input of the key changes.
  if (!cols.some((c) => c.name === 'canonical_key')) {
    db.exec(`ALTER TABLE media_items ADD COLUMN canonical_key TEXT`);
  }
}

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_media_canonical ON media_items(canonical_key);

  CREATE TRIGGER IF NOT EXISTS trg_media_ckey_ai AFTER INSERT ON media_items BEGIN
    UPDATE media_items SET canonical_key = NULL WHERE parent_id = NEW.id AND canonical_key IS NOT NULL;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_media_ckey_ad AFTER DELETE ON media_items BEGIN
    UPDATE media_items SET canonical_key = NULL WHERE parent_id = OLD.id AND canonical_key IS NOT NULL;
  END;
  CREATE TRIGGER IF NOT EXISTS trg_media_ckey_au AFTER UPDATE ON media_items
  WHEN OLD.id IS NOT NEW.id OR OLD.category IS NOT NEW.category OR OLD.parent_id IS NOT NEW.parent_id
    OR OLD.title IS NOT NEW.title OR OLD.subtitle IS NOT NEW.subtitle OR OLD.year IS NOT NEW.year
    OR OLD.tmdb_id IS NOT NEW.tmdb_id OR OLD.season_num IS NOT NEW.season_num OR OLD.episode_num IS NOT NEW.episode_num
  BEGIN
    UPDATE media_items SET canonical_key = NULL WHERE id = NEW.id OR parent_id = NEW.id OR parent_id = OLD.id;
  END;
`);

// PERF-3: a counter that moves whenever anything the peer catalog exports changes (library rows or playback
// state), so /remote/catalog can answer 304 Not Modified instead of re-sending the whole catalog. The epoch is
// random per database, so a replaced or reset database never reuses an old tag.
db.exec(`
  INSERT OR IGNORE INTO kv_meta (key, value) VALUES ('library_generation', '0');
  CREATE TRIGGER IF NOT EXISTS trg_media_gen_ai AFTER INSERT ON media_items BEGIN
    UPDATE kv_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'library_generation';
  END;
  CREATE TRIGGER IF NOT EXISTS trg_media_gen_ad AFTER DELETE ON media_items BEGIN
    UPDATE kv_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'library_generation';
  END;
  CREATE TRIGGER IF NOT EXISTS trg_media_gen_au AFTER UPDATE OF
    id, category, parent_id, title, sort_title, subtitle, year, overview, rating, genres_json, cast_json,
    season_num, episode_num, tmdb_id, poster_url, backdrop_url, file_path, size_bytes, duration_sec,
    video_codec, video_res, audio_codec, subtitles_json, extra_json, mtime_ms, added_at, enriched, archived_at
  ON media_items BEGIN
    UPDATE kv_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'library_generation';
  END;
  CREATE TRIGGER IF NOT EXISTS trg_playback_gen_ai AFTER INSERT ON playback_state BEGIN
    UPDATE kv_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'library_generation';
  END;
  CREATE TRIGGER IF NOT EXISTS trg_playback_gen_ad AFTER DELETE ON playback_state BEGIN
    UPDATE kv_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'library_generation';
  END;
  CREATE TRIGGER IF NOT EXISTS trg_playback_gen_au AFTER UPDATE ON playback_state BEGIN
    UPDATE kv_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'library_generation';
  END;
`);
{
  const epoch = db.prepare(`SELECT value FROM kv_meta WHERE key = 'library_epoch'`).get() as { value?: string } | undefined;
  if (!epoch?.value) {
    db.prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('library_epoch', ?)`).run(crypto.randomBytes(6).toString('hex'));
  }
}
const libraryGenerationStmt = db.prepare(
  `SELECT (SELECT value FROM kv_meta WHERE key = 'library_epoch') AS epoch,
          (SELECT value FROM kv_meta WHERE key = 'library_generation') AS gen`
);

/** "<epoch>-<generation>": changes whenever media_items or playback_state change (PERF-3). */
export function getLibraryGenerationTag(): string {
  const r = libraryGenerationStmt.get() as { epoch?: string; gen?: string } | undefined;
  return `${r?.epoch || '0'}-${r?.gen || '0'}`;
}

/** Random id of this database, stable across restarts (PERF-3: lets peers notice a replaced database). */
export function getLibraryEpoch(): string {
  return getLibraryGenerationTag().split('-')[0];
}

/**
 * Runs fn inside one SQLite transaction (one fsync instead of one per statement). When a transaction is
 * already open, fn simply joins it.
 */
export function withTransaction<T>(fn: () => T): T {
  let began = false;
  try {
    db.exec('BEGIN');
    began = true;
  } catch {
    // already inside a transaction
  }
  try {
    const out = fn();
    if (began) db.exec('COMMIT');
    return out;
  } catch (err) {
    if (began) {
      try {
        db.exec('ROLLBACK');
      } catch {}
    }
    throw err;
  }
}

// SEC-6: earlier builds stored Prowlarr's proxied links with `?apikey=<key>` and synced them to peers.
// Strip API keys from already-stored torrent links once per start (cheap: only rows that still match are touched).
{
  const targets: Array<[string, string]> = [
    ['torrent_index', 'torrent_url'],
    ['curated_playlist_items', 'best_torrent_url'],
  ];
  for (const [table, col] of targets) {
    try {
      const rows = db
        .prepare(`SELECT rowid AS rid, ${col} AS url FROM ${table} WHERE ${col} LIKE '%api%key%'`)
        .all() as Array<{ rid: number; url: string }>;
      if (rows.length === 0) continue;
      const upd = db.prepare(`UPDATE ${table} SET ${col} = ? WHERE rowid = ?`);
      for (const r of rows) {
        const clean = redactSecretUrl(String(r.url || ''));
        if (clean !== r.url) upd.run(clean, r.rid);
      }
    } catch {
      // never block startup on the scrub
    }
  }
}

export function normalizeTitleKey(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function buildCanonicalKey(item: {
  category: string;
  tmdbId?: number | null;
  parentTmdbId?: number | null;
  title: string;
  parentTitle?: string;
  year?: string;
  parentYear?: string;
  seasonNum?: number | null;
  episodeNum?: number | null;
}): string {
  if (item.category === 'movie') {
    if (item.tmdbId) return `tmdb:movie:${item.tmdbId}`;
    return `title:movie:${normalizeTitleKey(item.title)}:${item.year || ''}`;
  }
  if (item.category === 'tv_show') {
    if (item.tmdbId) return `tmdb:tv:${item.tmdbId}`;
    return `title:tv:${normalizeTitleKey(item.title)}:${item.year || ''}`;
  }
  if (item.category === 'tv_episode') {
    const s = Number(item.seasonNum ?? 0);
    const e = Number(item.episodeNum ?? 0);
    const showTmdb = item.parentTmdbId || item.tmdbId || null;
    if (showTmdb) return `tmdb:tv:${showTmdb}:s${s}e${e}`;
    const showKey = normalizeTitleKey(item.parentTitle || item.title);
    return `title:tv:${showKey}:s${s}e${e}`;
  }
  return `title:${item.category}:${normalizeTitleKey(item.title)}:${item.year || ''}`;
}

const pendingCanonicalKeysStmt = db.prepare(
  `SELECT m.id, m.category, m.title, m.subtitle, m.year, m.tmdb_id, m.season_num, m.episode_num,
          par.id AS par_id, par.tmdb_id AS par_tmdb_id, par.title AS par_title, par.year AS par_year
   FROM media_items m
   LEFT JOIN media_items par ON par.id = m.parent_id
   WHERE m.canonical_key IS NULL`
);
const setCanonicalKeyStmt = db.prepare(`UPDATE media_items SET canonical_key = ? WHERE id = ?`);

/**
 * Computes the stored canonical_key for every row that does not have one yet (new rows, rows whose key inputs
 * changed, and every row once after the column was added). Same rules as getCanonicalKeyForLocalItem. When
 * nothing is pending this is a single indexed query that returns no rows, so lookups call it first.
 */
export function ensureCanonicalKeys(): number {
  const rows = pendingCanonicalKeysStmt.all() as any[];
  if (rows.length === 0) return 0;
  withTransaction(() => {
    for (const r of rows) {
      const hasParent = r.par_id != null;
      const key = buildCanonicalKey({
        category: String(r.category),
        tmdbId: r.tmdb_id ?? null,
        parentTmdbId: hasParent ? r.par_tmdb_id ?? null : null,
        title: String(r.title ?? ''),
        parentTitle: hasParent ? String(r.par_title ?? '') : String(r.subtitle ?? ''),
        year: String(r.year ?? ''),
        parentYear: hasParent ? String(r.par_year ?? '') : '',
        seasonNum: r.season_num ?? null,
        episodeNum: r.episode_num ?? null,
      });
      setCanonicalKeyStmt.run(key, r.id);
    }
  });
  return rows.length;
}

const localIdByCanonicalKeyStmt = db.prepare(
  `SELECT id FROM media_items
   WHERE canonical_key = ? AND category != 'adult'
   ORDER BY CASE WHEN COALESCE(archived_at, 0) > 0 OR file_path LIKE 'archived://%' THEN 1 ELSE 0 END ASC, added_at DESC
   LIMIT 1`
);

/** The (non-adult) local item with this canonical key, preferring a playable row over an archived stub. */
export function findLocalIdByCanonicalKey(canonicalKey: string): string | null {
  if (!canonicalKey) return null;
  ensureCanonicalKeys();
  const row = localIdByCanonicalKeyStmt.get(canonicalKey) as { id: string } | undefined;
  return row ? String(row.id) : null;
}

const playableLocalByCanonicalKeyStmt = db.prepare(
  `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
   FROM media_items m
   LEFT JOIN playback_state p ON p.item_id = m.id
   WHERE m.canonical_key = ? AND m.category = ?
     AND COALESCE(m.archived_at, 0) = 0 AND m.file_path NOT LIKE 'archived://%'
   ORDER BY m.added_at DESC
   LIMIT 1`
);

/** A playable (files on disk) local item of this category and canonical key, hydrated, or null. */
export function findPlayableLocalByCanonicalKey(canonicalKey: string, category: string) {
  if (!canonicalKey || !category) return null;
  ensureCanonicalKeys();
  return hydrateItem(playableLocalByCanonicalKeyStmt.get(canonicalKey, category));
}

export function getDb(): DatabaseSync {
  return db;
}

export function hydrateItem(row: any) {
  if (!row) return null;
  const pos = Number(row.position_sec ?? 0);
  const dur = Number(row.pb_duration_sec || row.duration_sec || 0);
  const completed = Boolean(row.completed);
  const pct = completed ? 100 : dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;
  const archivedAt = Number(row.archived_at ?? 0);
  const rawFilePath = String(row.file_path ?? '');
  const filesRemoved = archivedAt > 0 || rawFilePath.startsWith('archived://');
  let genres: string[] = [];
  let cast: any[] = [];
  let subtitles: Array<{ label: string; path: string }> = [];
  let extra: Record<string, any> = {};
  try { genres = JSON.parse(row.genres_json || '[]'); } catch {}
  try { cast = JSON.parse(row.cast_json || '[]'); } catch {}
  try { subtitles = JSON.parse(row.subtitles_json || '[]'); } catch {}
  try { extra = JSON.parse(row.extra_json || '{}'); } catch {}

  return {
    id: row.id,
    category: row.category as MediaCategory,
    parentId: row.parent_id ?? null,
    title: row.title,
    subtitle: row.subtitle ?? '',
    year: row.year ?? '',
    overview: row.overview ?? '',
    rating: row.rating != null ? Number(row.rating) : null,
    genres,
    cast,
    seasonNum: row.season_num ?? null,
    episodeNum: row.episode_num ?? null,
    tmdbId: row.tmdb_id ?? null,
    poster: row.poster_url ?? null,
    backdrop: row.backdrop_url ?? null,
    filePath: rawFilePath,
    sizeBytes: filesRemoved ? 0 : Number(row.size_bytes ?? 0),
    durationSec: dur,
    videoCodec: row.video_codec ?? '',
    videoRes: row.video_res ?? '',
    audioCodec: row.audio_codec ?? '',
    subtitles: filesRemoved ? [] : subtitles,
    extra,
    addedAt: Number(row.added_at ?? 0),
    mtimeMs: Number(row.mtime_ms ?? 0),
    archivedAt,
    filesRemoved,
    positionSec: pos,
    progressPct: pct,
    completed,
    playCount: Number(row.play_count ?? 0),
    lastPlayedAt: Number(row.last_played_at ?? 0),
  };
}

export function getMediaById(id: string) {
  const row = db
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.id = ?`
    )
    .get(id);
  return hydrateItem(row);
}

export function listMediaByCategories(categories: MediaCategory[], limit = 200) {
  const ph = categories.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.category IN (${ph})
       ORDER BY m.added_at DESC, m.sort_title ASC
       LIMIT ?`
    )
    .all(...categories, limit);
  return rows.map(hydrateItem);
}

/**
 * One page of every item in the given categories, in stable id order after the `afterId` cursor (COR-22: the
 * peer catalog export pages through the whole library instead of stopping at the newest N). limit <= 0 = all.
 */
export function listMediaByCategoriesPage(categories: MediaCategory[], afterId: string, limit: number) {
  const ph = categories.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.category IN (${ph}) AND m.id > ?
       ORDER BY m.id ASC
       LIMIT ?`
    )
    .all(...categories, afterId, limit > 0 ? Math.floor(limit) : -1);
  return rows.map(hydrateItem);
}

export function listChildren(parentId: string) {
  const rows = db
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.parent_id = ?
       ORDER BY COALESCE(m.season_num, 0) ASC, COALESCE(m.episode_num, 0) ASC, m.sort_title ASC`
    )
    .all(parentId);
  return rows.map(hydrateItem);
}

export function listContinueWatching(limit = 16) {
  const rows = db
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       INNER JOIN playback_state p ON p.item_id = m.id
       WHERE m.category IN ('movie', 'tv_episode', 'audiobook')
         AND COALESCE(m.archived_at, 0) = 0
         AND m.file_path NOT LIKE 'archived://%'
         AND p.position_sec > 15
         AND p.completed = 0
       ORDER BY p.last_played_at DESC
       LIMIT ?`
    )
    .all(limit);
  return rows.map(hydrateItem);
}

export function findLocalByTmdb(tmdbId: number, category: 'movie' | 'tv_show') {
  const row = db
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.tmdb_id = ? AND m.category = ?
       ORDER BY COALESCE(m.archived_at, 0) ASC, m.added_at DESC
       LIMIT 1`
    )
    .get(tmdbId, category);
  return hydrateItem(row);
}

export function getLocalTmdbMap(): Record<string, string> {
  const rows = db
    .prepare(
      `SELECT id, category, tmdb_id, archived_at, file_path
       FROM media_items
       WHERE tmdb_id IS NOT NULL AND category IN ('movie', 'tv_show')
       ORDER BY COALESCE(archived_at, 0) ASC, added_at DESC`
    )
    .all() as Array<{ id: string; category: string; tmdb_id: number; archived_at?: number; file_path?: string }>;
  const map: Record<string, string> = {};
  for (const r of rows) {
    const k = `${r.category === 'movie' ? 'movie' : 'tv'}:${r.tmdb_id}`;
    if (!map[k]) map[k] = r.id;
  }
  return map;
}

export function getLocalTmdbMetaMap(): Record<string, { itemId: string; filesRemoved: boolean; completed: boolean }> {
  const rows = db
    .prepare(
      `SELECT m.id, m.category, m.tmdb_id, COALESCE(m.archived_at, 0) AS archived_at, m.file_path, COALESCE(p.completed, 0) AS completed
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.tmdb_id IS NOT NULL AND m.category IN ('movie', 'tv_show')
       ORDER BY COALESCE(m.archived_at, 0) ASC, m.added_at DESC`
    )
    .all() as Array<{ id: string; category: string; tmdb_id: number; archived_at: number; file_path: string; completed: number }>;
  const showStats = getShowWatchStats();
  const map: Record<string, { itemId: string; filesRemoved: boolean; completed: boolean }> = {};
  for (const r of rows) {
    const k = `${r.category === 'movie' ? 'movie' : 'tv'}:${r.tmdb_id}`;
    if (map[k]) continue;
    const st = r.category === 'tv_show' ? showStats[r.id] : null;
    const filesRemoved =
      r.archived_at > 0 ||
      String(r.file_path || '').startsWith('archived://') ||
      Boolean(st && st.totalEpisodes > 0 && st.onDiskEpisodes === 0);
    const completed =
      Boolean(r.completed) ||
      Boolean(st && st.totalEpisodes > 0 && st.watchedEpisodes >= st.totalEpisodes);
    map[k] = { itemId: r.id, filesRemoved, completed };
  }
  return map;
}

export function upsertPlaybackProgress(
  itemId: string,
  positionSec: number,
  durationSec: number,
  completed?: boolean,
  source = 'iina'
) {
  const pos = Math.max(0, Math.floor(positionSec));
  const dur = Math.max(0, Math.floor(durationSec));
  const isDone = completed ?? (dur > 60 && (pos / dur >= 0.88 || (dur >= 1200 && dur - pos <= 180)));
  const now = Date.now();
  db.prepare(
    `INSERT INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(item_id) DO UPDATE SET
       position_sec = excluded.position_sec,
       duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE playback_state.duration_sec END,
       completed = CASE WHEN ? IS NOT NULL THEN excluded.completed ELSE MAX(playback_state.completed, excluded.completed) END,
       play_count = playback_state.play_count + CASE WHEN (? - playback_state.last_played_at) > 120000 THEN 1 ELSE 0 END,
       last_played_at = excluded.last_played_at`
  ).run(itemId, pos, dur, isDone ? 1 : 0, now, typeof completed === 'boolean' ? 1 : null, now);

  // Record / update traceable playback_history session (debounce within 20 minutes per item+source)
  const item = getMediaById(itemId);
  if (item) {
    const effDur = dur > 0 ? dur : item.durationSec;
    const pct = isDone ? 100 : effDur > 0 ? Math.min(100, Math.round((pos / effDur) * 100)) : 0;
    const showTitle = item.category === 'tv_episode' ? item.subtitle || '' : '';
    const recent = db
      .prepare(`SELECT id, played_at FROM playback_history WHERE item_id = ? AND source = ? ORDER BY played_at DESC LIMIT 1`)
      .get(itemId, source) as { id: number; played_at: number } | undefined;

    if (recent && now - recent.played_at < 20 * 60_000) {
      db.prepare(
        `UPDATE playback_history SET position_sec = ?, duration_sec = ?, progress_pct = ?, completed = ?, played_at = ? WHERE id = ?`
      ).run(pos, effDur, pct, isDone ? 1 : 0, now, recent.id);
    } else {
      db.prepare(
        `INSERT INTO playback_history (item_id, title, show_title, category, season_num, episode_num, poster_url, position_sec, duration_sec, progress_pct, completed, source, played_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        itemId,
        item.title,
        showTitle,
        item.category,
        item.seasonNum,
        item.episodeNum,
        item.poster,
        pos,
        effDur,
        pct,
        isDone ? 1 : 0,
        source,
        now
      );
    }
  }
}

export function setItemWatchedState(itemId: string, watched: boolean, source = 'manual') {
  const item = getMediaById(itemId);
  if (!item) return false;
  const dur = item.durationSec || 0;
  const pos = watched ? dur : 0;
  const now = Date.now();
  if (watched) {
    upsertPlaybackProgress(itemId, pos, dur, true, source);
  } else {
    db.prepare(
      `INSERT INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
       VALUES (?, 0, ?, 0, 0, ?)
       ON CONFLICT(item_id) DO UPDATE SET position_sec = 0, completed = 0, last_played_at = excluded.last_played_at`
    ).run(itemId, dur, now);
  }
  return true;
}

export function markShowEpisodesUpTo(showId: string, seasonNum: number, upToEpisode: number, watched = true) {
  const eps = listChildren(showId).filter(
    (e): e is NonNullable<typeof e> => Boolean(e && e.seasonNum === seasonNum && (e.episodeNum ?? 0) <= upToEpisode)
  );
  for (const ep of eps) {
    setItemWatchedState(ep.id, watched, 'manual');
  }
  return eps.length;
}

export function getShowWatchStats(): Record<
  string,
  {
    totalEpisodes: number;
    watchedEpisodes: number;
    inProgressEpisodes: number;
    onDiskEpisodes: number;
    archivedEpisodes: number;
    nextEpisode: any | null;
  }
> {
  const shows = db.prepare(`SELECT id FROM media_items WHERE category = 'tv_show'`).all() as Array<{ id: string }>;
  const out: Record<string, any> = {};
  for (const s of shows) {
    const eps = listChildren(s.id).filter((e): e is NonNullable<typeof e> => Boolean(e));
    const playableEps = eps.filter((e) => !e.filesRemoved);
    const watched = eps.filter((e) => e.completed).length;
    const inProg = playableEps.filter((e) => !e.completed && e.positionSec > 15).length;
    const nextEp = playableEps.find((e) => !e.completed && e.positionSec > 15) ?? playableEps.find((e) => !e.completed) ?? null;
    out[s.id] = {
      totalEpisodes: eps.length,
      watchedEpisodes: watched,
      inProgressEpisodes: inProg,
      onDiskEpisodes: playableEps.length,
      archivedEpisodes: eps.length - playableEps.length,
      nextEpisode: nextEp,
    };
  }
  return out;
}

export function listUpNextItems(limit = 14) {
  const inProgress = listContinueWatching(limit).filter((x): x is NonNullable<typeof x> => Boolean(x));
  const seenIds = new Set<string>(inProgress.map((x) => x.id));
  const seenShowIds = new Set<string>(inProgress.filter((x) => x.parentId).map((x) => x.parentId!));

  // Also include the next unwatched episode for any show where >= 1 episode has already been watched!
  const stats = getShowWatchStats();
  const shows = listMediaByCategories(['tv_show'], 60).filter((x): x is NonNullable<typeof x> => Boolean(x));
  const nextUpEps: any[] = [];
  for (const show of shows) {
    const st = stats[show.id];
    if (!st || st.watchedEpisodes === 0 || !st.nextEpisode) continue;
    if (seenShowIds.has(show.id) || seenIds.has(st.nextEpisode.id)) continue;
    seenIds.add(st.nextEpisode.id);
    nextUpEps.push({
      ...st.nextEpisode,
      subtitle: `${show.title} · ${st.watchedEpisodes}/${st.totalEpisodes} watched`,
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

  return [...inProgress, ...nextUpEps].slice(0, limit);
}

export function listPlaybackHistory(limit = 100) {
  const rows = db
    .prepare(
      `SELECT h.*, m.file_path, m.archived_at, m.tmdb_id, m.video_res, m.video_codec, m.parent_id
       FROM playback_history h
       LEFT JOIN media_items m ON m.id = h.item_id
       ORDER BY h.played_at DESC
       LIMIT ?`
    )
    .all(limit) as any[];
  return rows.map((r) => {
    const fp = r.file_path ? String(r.file_path) : null;
    const isArchived = Boolean(Number(r.archived_at ?? 0) > 0 || (fp && fp.startsWith('archived://')) || !fp);
    return {
      id: r.id,
      itemId: r.item_id,
      parentId: r.parent_id ?? null,
      title: r.title,
      showTitle: r.show_title || '',
      category: r.category,
      seasonNum: r.season_num ?? null,
      episodeNum: r.episode_num ?? null,
      poster: r.poster_url ?? null,
      positionSec: Number(r.position_sec ?? 0),
      durationSec: Number(r.duration_sec ?? 0),
      progressPct: Number(r.progress_pct ?? 0),
      completed: Boolean(r.completed),
      source: r.source || 'iina',
      playedAt: Number(r.played_at ?? 0),
      filePath: isArchived ? null : fp,
      filesRemoved: isArchived,
      tmdbId: r.tmdb_id ?? null,
      videoRes: r.video_res ?? '',
    };
  });
}

export function migrateMediaFilePath(oldPath: string, newPath: string) {
  const oldResolved = path.resolve(oldPath);
  const newResolved = path.resolve(newPath);
  try {
    db.prepare(`UPDATE media_items SET file_path = ? WHERE file_path = ?`).run(newResolved, oldResolved);
  } catch {
    // If target path already existed in DB, transfer playback_state from old to new id before removing old
    const oldRow = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(oldResolved) as { id: string } | undefined;
    const newRow = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(newResolved) as { id: string } | undefined;
    if (oldRow && newRow && oldRow.id !== newRow.id) {
      db.prepare(`UPDATE OR IGNORE playback_state SET item_id = ? WHERE item_id = ?`).run(newRow.id, oldRow.id);
      db.prepare(`UPDATE playback_history SET item_id = ? WHERE item_id = ?`).run(newRow.id, oldRow.id);
      db.prepare(`DELETE FROM media_items WHERE id = ?`).run(oldRow.id);
    }
  }
}

export function recordOrganizerAction(action: string, fromPath: string, toPath: string, note = '') {
  try {
    db.prepare(`INSERT INTO organizer_log (action, from_path, to_path, note, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(action, fromPath, toPath, note, Date.now());
  } catch {}
}

/** Remember that `srcPath` (a seeding file) has an organized hardlink/clone at `dstPath` (COR-4). */
export function recordSeedClone(srcPath: string, dstPath: string) {
  try {
    db.prepare(
      `INSERT INTO organizer_clones (src_path, dst_path, created_at) VALUES (?, ?, ?)
       ON CONFLICT(src_path) DO UPDATE SET dst_path = excluded.dst_path`
    ).run(path.resolve(srcPath), path.resolve(dstPath), Date.now());
  } catch {}
}

export function forgetSeedClone(srcPath: string) {
  try {
    db.prepare(`DELETE FROM organizer_clones WHERE src_path = ?`).run(path.resolve(srcPath));
  } catch {}
}

export function listSeedClones(): Array<{ srcPath: string; dstPath: string }> {
  try {
    return (db.prepare(`SELECT src_path, dst_path FROM organizer_clones`).all() as any[]).map((r) => ({
      srcPath: String(r.src_path),
      dstPath: String(r.dst_path),
    }));
  } catch {
    return [];
  }
}

export function listOrganizerLog(limit = 60) {
  const rows = db.prepare(`SELECT * FROM organizer_log ORDER BY created_at DESC LIMIT ?`).all(limit) as any[];
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    fromPath: r.from_path,
    toPath: r.to_path,
    note: r.note,
    createdAt: Number(r.created_at),
  }));
}

/**
 * Retention for local logs (SEC-23): deletes organizer_log rows (absolute file paths) and playback_history rows
 * older than the given number of days. 0 keeps that log. playback_state (progress, watched) is never touched.
 */
export function pruneLocalLogs(opts: { organizerLogDays: number; historyDays: number; now?: number }): {
  organizerLog: number;
  playbackHistory: number;
} {
  const now = opts.now ?? Date.now();
  const out = { organizerLog: 0, playbackHistory: 0 };
  try {
    if (opts.organizerLogDays > 0) {
      out.organizerLog = Number(
        db.prepare(`DELETE FROM organizer_log WHERE created_at < ?`).run(now - opts.organizerLogDays * 86_400_000).changes ?? 0
      );
    }
    if (opts.historyDays > 0) {
      out.playbackHistory = Number(
        db.prepare(`DELETE FROM playback_history WHERE played_at < ?`).run(now - opts.historyDays * 86_400_000).changes ?? 0
      );
    }
  } catch {}
  return out;
}

export function getSetting(key: string, fallback: string): string {
  try {
    const r = db.prepare(`SELECT value FROM kv_meta WHERE key = ?`).get(key) as { value?: string } | undefined;
    return r?.value ?? fallback;
  } catch {
    return fallback;
  }
}

export function setSetting(key: string, value: string) {
  db.prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)`).run(key, value);
}

export function getUserRating(key: string): { stars: number; note: string; updatedAt: number } | null {
  try {
    const r = db.prepare(`SELECT stars, note, updated_at FROM user_ratings WHERE key = ?`).get(key) as any;
    if (!r) return null;
    return { stars: Number(r.stars), note: String(r.note || ''), updatedAt: Number(r.updated_at) };
  } catch {
    return null;
  }
}

// --- Watchlist / rating deletion tombstones (COR-11) ---

export type StateTombstoneKind = 'watchlist' | 'rating';

/** Records (or moves forward) the deletion time of a watchlist entry or rating. */
export function recordStateTombstone(kind: StateTombstoneKind, key: string, deletedAt = Date.now()): void {
  if (!key) return;
  db.prepare(
    `INSERT INTO state_tombstones (kind, key, deleted_at) VALUES (?, ?, ?)
     ON CONFLICT(kind, key) DO UPDATE SET deleted_at = MAX(state_tombstones.deleted_at, excluded.deleted_at)`
  ).run(kind, key, Math.floor(deletedAt));
}

/** Deletion time of a watchlist entry or rating, or 0 when it was never deleted. */
export function getStateTombstone(kind: StateTombstoneKind, key: string): number {
  const r = db.prepare(`SELECT deleted_at FROM state_tombstones WHERE kind = ? AND key = ?`).get(kind, key) as
    | { deleted_at?: number }
    | undefined;
  return Number(r?.deleted_at ?? 0);
}

export function clearStateTombstone(kind: StateTombstoneKind, key: string): void {
  db.prepare(`DELETE FROM state_tombstones WHERE kind = ? AND key = ?`).run(kind, key);
}

export function listStateTombstones(kind: StateTombstoneKind): Array<{ key: string; deletedAt: number }> {
  const rows = db.prepare(`SELECT key, deleted_at FROM state_tombstones WHERE kind = ? ORDER BY deleted_at DESC`).all(kind) as any[];
  return rows.map((r) => ({ key: String(r.key), deletedAt: Number(r.deleted_at) }));
}

export function upsertUserRating(opts: { key: string; mediaType: string; title: string; stars: number; note?: string }) {
  const stars = Math.min(5, Math.max(0, Math.round(opts.stars)));
  const now = Date.now();
  if (stars === 0) {
    db.prepare(`DELETE FROM user_ratings WHERE key = ?`).run(opts.key);
    // A cleared rating is a deletion peers must learn about, or their copy would bring it back (COR-11)
    recordStateTombstone('rating', opts.key, now);
    return null;
  }
  db.prepare(
    `INSERT OR REPLACE INTO user_ratings (key, media_type, title, stars, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(opts.key, opts.mediaType, opts.title, stars, opts.note ?? '', now);
  clearStateTombstone('rating', opts.key);
  return { stars, note: opts.note ?? '', updatedAt: now };
}

/** Newest-first ratings; limit <= 0 returns all of them (peer sync sends every one). */
export function listUserRatings(limit = 100) {
  const rows = db.prepare(`SELECT * FROM user_ratings ORDER BY updated_at DESC LIMIT ?`).all(limit > 0 ? limit : -1) as any[];
  return rows.map((r) => ({
    key: r.key,
    mediaType: r.media_type,
    title: r.title,
    stars: Number(r.stars),
    note: String(r.note || ''),
    updatedAt: Number(r.updated_at),
  }));
}

export function searchLocalLibrary(query: string) {
  const q = `%${query.trim().toLowerCase()}%`;
  const sql = `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.category != 'music_track'
         AND (lower(m.title) LIKE ? OR (m.category != 'tv_episode' AND lower(m.subtitle) LIKE ?))
       ORDER BY m.added_at DESC LIMIT 24`;
  return db.prepare(sql).all(q, q).map(hydrateItem);
}

export function listWatchlist() {
  const rows = db.prepare(`SELECT * FROM watchlist ORDER BY added_at DESC LIMIT 100`).all() as any[];
  return rows.map((r) => {
    let payload: any = {};
    try { payload = JSON.parse(r.payload_json || '{}'); } catch {}
    return {
      key: r.key,
      mediaType: r.media_type,
      title: r.title,
      subtitle: r.subtitle,
      year: r.year,
      poster: r.poster_url,
      backdrop: r.backdrop_url,
      rating: r.rating,
      addedAt: r.added_at,
      ...payload,
    };
  });
}

export function toggleWatchlistItem(item: {
  key: string;
  mediaType: string;
  title: string;
  subtitle?: string;
  year?: string;
  poster?: string | null;
  backdrop?: string | null;
  rating?: number | null;
  payload?: Record<string, any>;
}): boolean {
  const exists = db.prepare(`SELECT 1 FROM watchlist WHERE key = ?`).get(item.key);
  if (exists) {
    db.prepare(`DELETE FROM watchlist WHERE key = ?`).run(item.key);
    recordStateTombstone('watchlist', item.key);
    return false;
  }
  clearStateTombstone('watchlist', item.key);
  db.prepare(
    `INSERT INTO watchlist (key, media_type, title, subtitle, year, poster_url, backdrop_url, rating, payload_json, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    item.key,
    item.mediaType,
    item.title,
    item.subtitle ?? '',
    item.year ?? '',
    item.poster ?? null,
    item.backdrop ?? null,
    item.rating ?? null,
    JSON.stringify(item.payload ?? {}),
    Date.now()
  );
  return true;
}

export function upsertWatchlistItem(item: {
  key: string;
  mediaType: string;
  title: string;
  subtitle?: string;
  year?: string;
  poster?: string | null;
  backdrop?: string | null;
  rating?: number | null;
  payload?: Record<string, any>;
}) {
  const now = Date.now();
  clearStateTombstone('watchlist', item.key);
  db.prepare(
    `INSERT INTO watchlist (key, media_type, title, subtitle, year, poster_url, backdrop_url, rating, payload_json, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       media_type = excluded.media_type,
       title = excluded.title,
       subtitle = CASE WHEN excluded.subtitle != '' THEN excluded.subtitle ELSE watchlist.subtitle END,
       year = CASE WHEN excluded.year != '' THEN excluded.year ELSE watchlist.year END,
       poster_url = COALESCE(excluded.poster_url, watchlist.poster_url),
       backdrop_url = COALESCE(excluded.backdrop_url, watchlist.backdrop_url),
       rating = COALESCE(excluded.rating, watchlist.rating),
       payload_json = excluded.payload_json`
  ).run(
    item.key,
    item.mediaType,
    item.title,
    item.subtitle ?? '',
    item.year ?? '',
    item.poster ?? null,
    item.backdrop ?? null,
    item.rating ?? null,
    JSON.stringify(item.payload ?? {}),
    now
  );
  return { key: item.key, mediaType: item.mediaType, title: item.title, addedAt: now };
}

export function removeWatchlistItem(key: string): boolean {
  const res = db.prepare(`DELETE FROM watchlist WHERE key = ?`).run(key) as { changes?: number };
  const removed = Number(res?.changes ?? 0) > 0;
  if (removed) recordStateTombstone('watchlist', key);
  return removed;
}

export function getLibraryCounts(): Record<string, number> {
  const rows = db
    .prepare(
      `SELECT category, COUNT(*) AS c
       FROM media_items
       WHERE category != 'adult'
       GROUP BY category`
    )
    .all() as Array<{ category: string; c: number }>;
  const counts: Record<string, number> = {
    movie: 0,
    tv_show: 0,
    tv_episode: 0,
    music_album: 0,
    music_track: 0,
    audiobook: 0,
    ebook: 0,
    game: 0,
    total: 0,
  };
  for (const r of rows) {
    counts[r.category] = Number(r.c || 0);
    counts.total += Number(r.c || 0);
  }
  return counts;
}

export function searchLocalLibraryFiltered(opts: {
  query?: string;
  category?: string;
  watched?: 'all' | 'watched' | 'unwatched' | 'in_progress';
  availability?: 'all' | 'on_disk' | 'archived';
  minRating?: number;
  year?: string;
  sort?: 'added' | 'title' | 'rating' | 'year' | 'recent';
  limit?: number;
}) {
  const allowedCategories: MediaCategory[] = [
    'movie',
    'tv_show',
    'tv_episode',
    'music_album',
    'music_track',
    'audiobook',
    'ebook',
    'game',
  ];
  const where: string[] = [`m.category != 'adult'`];
  const params: Array<string | number> = [];

  const cat = (opts.category || 'all').trim().toLowerCase();
  if (cat && cat !== 'all') {
    if (cat === 'video') {
      where.push(`m.category IN ('movie', 'tv_show')`);
    } else if (cat === 'tv') {
      where.push(`m.category = 'tv_show'`);
    } else if (cat === 'music') {
      where.push(`m.category = 'music_album'`);
    } else if (cat === 'books' || cat === 'book') {
      where.push(`m.category = 'ebook'`);
    } else if (cat === 'movies') {
      where.push(`m.category = 'movie'`);
    } else if (cat === 'games') {
      where.push(`m.category = 'game'`);
    } else if (cat === 'audiobooks') {
      where.push(`m.category = 'audiobook'`);
    } else if (allowedCategories.includes(cat as MediaCategory)) {
      where.push(`m.category = ?`);
      params.push(cat);
    }
  } else {
    where.push(`m.category != 'music_track'`);
  }

  const q = (opts.query || '').trim().toLowerCase();
  if (q) {
    const like = `%${q}%`;
    where.push(
      `(lower(m.title) LIKE ? OR lower(m.subtitle) LIKE ? OR lower(m.overview) LIKE ? OR lower(m.genres_json) LIKE ? OR lower(m.cast_json) LIKE ?)`
    );
    params.push(like, like, like, like, like);
  }

  if (opts.year && opts.year.trim()) {
    where.push(`m.year = ?`);
    params.push(opts.year.trim());
  }

  if (typeof opts.minRating === 'number' && Number.isFinite(opts.minRating) && opts.minRating > 0) {
    where.push(`COALESCE(m.rating, 0) >= ?`);
    params.push(opts.minRating);
  }

  if (opts.watched === 'watched') {
    where.push(`COALESCE(p.completed, 0) = 1`);
  } else if (opts.watched === 'unwatched') {
    where.push(`COALESCE(p.completed, 0) = 0`);
  } else if (opts.watched === 'in_progress') {
    where.push(`COALESCE(p.completed, 0) = 0 AND COALESCE(p.position_sec, 0) > 15`);
  }

  if (opts.availability === 'on_disk') {
    where.push(`COALESCE(m.archived_at, 0) = 0 AND m.file_path NOT LIKE 'archived://%'`);
  } else if (opts.availability === 'archived') {
    where.push(`(COALESCE(m.archived_at, 0) > 0 OR m.file_path LIKE 'archived://%')`);
  }

  let orderBy = `m.added_at DESC, m.sort_title ASC`;
  if (opts.sort === 'title') orderBy = `m.sort_title ASC`;
  else if (opts.sort === 'rating') orderBy = `COALESCE(m.rating, 0) DESC, m.sort_title ASC`;
  else if (opts.sort === 'year') orderBy = `m.year DESC, m.sort_title ASC`;
  else if (opts.sort === 'recent') orderBy = `COALESCE(p.last_played_at, 0) DESC, m.added_at DESC`;

  const limit = Math.max(1, Math.min(100, Number(opts.limit ?? 25) || 25));
  params.push(limit);

  const sql = `
    SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
    FROM media_items m
    LEFT JOIN playback_state p ON p.item_id = m.id
    WHERE ${where.join(' AND ')}
    ORDER BY ${orderBy}
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...params);
  const showStats = getShowWatchStats();
  const ratingsMap = new Map<string, { stars: number; note: string }>();
  for (const r of listUserRatings(500)) {
    ratingsMap.set(r.key, { stars: r.stars, note: r.note });
  }

  return rows.map((row: any) => {
    const item = hydrateItem(row);
    if (!item) return null;
    const tmdbKey = item.tmdbId ? `${item.category === 'movie' ? 'movie' : 'tv'}:${item.tmdbId}` : '';
    const userRating = ratingsMap.get(item.id) ?? (tmdbKey ? ratingsMap.get(tmdbKey) : undefined) ?? null;
    return {
      ...item,
      userRating,
      ...(item.category === 'tv_show' && showStats[item.id] ? { watchStats: showStats[item.id] } : {}),
    };
  }).filter(Boolean);
}

export function queryLocalImdbRatings(opts: {
  imdbId?: string;
  minRating?: number;
  minVotes?: number;
  limit?: number;
}) {
  const countRow = db.prepare(`SELECT COUNT(*) AS c FROM imdb_ratings`).get() as { c: number };
  const totalIndexed = Number(countRow?.c ?? 0);
  if (opts.imdbId && opts.imdbId.trim()) {
    const clean = opts.imdbId.trim();
    const row = db
      .prepare(`SELECT imdb_id, rating, votes FROM imdb_ratings WHERE imdb_id = ?`)
      .get(clean) as { imdb_id: string; rating: number; votes: number } | undefined;
    return {
      totalIndexed,
      items: row
        ? [{ imdbId: row.imdb_id, rating: Number(row.rating.toFixed(1)), votes: row.votes, url: `https://www.imdb.com/title/${row.imdb_id}/` }]
        : [],
    };
  }
  const minRating = Number.isFinite(Number(opts.minRating)) ? Number(opts.minRating) : 7.5;
  const minVotes = Number.isFinite(Number(opts.minVotes)) ? Number(opts.minVotes) : 10000;
  const limit = Math.max(1, Math.min(100, Number(opts.limit ?? 25) || 25));
  const rows = db
    .prepare(
      `SELECT imdb_id, rating, votes
       FROM imdb_ratings
       WHERE rating >= ? AND votes >= ?
       ORDER BY rating DESC, votes DESC
       LIMIT ?`
    )
    .all(minRating, minVotes, limit) as Array<{ imdb_id: string; rating: number; votes: number }>;
  return {
    totalIndexed,
    items: rows.map((r) => ({
      imdbId: r.imdb_id,
      rating: Number(r.rating.toFixed(1)),
      votes: r.votes,
      url: `https://www.imdb.com/title/${r.imdb_id}/`,
    })),
  };
}

// --- Custom Collections & Playlists ---

export interface MediaCollection {
  id: string;
  name: string;
  description: string;
  itemCount: number;
  createdAt: number;
  updatedAt: number;
  items?: MediaCollectionItem[];
}

export interface MediaCollectionItem {
  collectionId: string;
  itemKey: string;
  itemId: string | null;
  mediaType: string;
  title: string;
  year: string;
  poster: string | null;
  position: number;
  addedAt: number;
}

export function listCollections(): MediaCollection[] {
  const rows = db
    .prepare(
      `SELECT c.*, COUNT(ci.item_key) AS item_count
       FROM collections c
       LEFT JOIN collection_items ci ON ci.collection_id = c.id
       GROUP BY c.id
       ORDER BY c.updated_at DESC, c.name ASC`
    )
    .all() as any[];
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description || '',
    itemCount: Number(r.item_count ?? 0),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  }));
}

export function getCollection(id: string): MediaCollection | null {
  const row = db.prepare(`SELECT * FROM collections WHERE id = ?`).get(id) as any;
  if (!row) return null;
  const items = (
    db
      .prepare(
        `SELECT * FROM collection_items
         WHERE collection_id = ?
         ORDER BY position ASC, added_at DESC`
      )
      .all(id) as any[]
  ).map((it) => ({
    collectionId: it.collection_id,
    itemKey: it.item_key,
    itemId: it.item_id ?? null,
    mediaType: it.media_type,
    title: it.title,
    year: it.year || '',
    poster: it.poster_url ?? null,
    position: Number(it.position ?? 0),
    addedAt: Number(it.added_at),
  }));
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    itemCount: items.length,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    items,
  };
}

export function createCollection(name: string, description = ''): MediaCollection {
  const cleanName = name.trim();
  if (!cleanName) throw new Error('Collection name is required');
  const now = Date.now();
  const id = `col_${crypto.randomBytes(6).toString('hex')}`;
  db.prepare(
    `INSERT INTO collections (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`
  ).run(id, cleanName, description.trim(), now, now);
  return { id, name: cleanName, description: description.trim(), itemCount: 0, createdAt: now, updatedAt: now, items: [] };
}

export function renameCollection(id: string, name?: string, description?: string): MediaCollection | null {
  const existing = getCollection(id);
  if (!existing) return null;
  const nextName = typeof name === 'string' && name.trim() ? name.trim() : existing.name;
  const nextDesc = typeof description === 'string' ? description.trim() : existing.description;
  const now = Date.now();
  db.prepare(`UPDATE collections SET name = ?, description = ?, updated_at = ? WHERE id = ?`).run(
    nextName,
    nextDesc,
    now,
    id
  );
  return getCollection(id);
}

export function addCollectionItem(
  collectionId: string,
  item: {
    itemKey: string;
    itemId?: string | null;
    mediaType: string;
    title: string;
    year?: string;
    poster?: string | null;
  }
): MediaCollection | null {
  const existing = db.prepare(`SELECT id FROM collections WHERE id = ?`).get(collectionId);
  if (!existing) return null;
  const now = Date.now();
  const posRow = db
    .prepare(`SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM collection_items WHERE collection_id = ?`)
    .get(collectionId) as { next_pos: number };
  db.prepare(
    `INSERT INTO collection_items (collection_id, item_key, item_id, media_type, title, year, poster_url, position, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(collection_id, item_key) DO UPDATE SET
       item_id = COALESCE(excluded.item_id, collection_items.item_id),
       title = excluded.title,
       year = CASE WHEN excluded.year != '' THEN excluded.year ELSE collection_items.year END,
       poster_url = COALESCE(excluded.poster_url, collection_items.poster_url)`
  ).run(
    collectionId,
    item.itemKey,
    item.itemId ?? null,
    item.mediaType,
    item.title,
    item.year ?? '',
    item.poster ?? null,
    Number(posRow?.next_pos ?? 0),
    now
  );
  db.prepare(`UPDATE collections SET updated_at = ? WHERE id = ?`).run(now, collectionId);
  return getCollection(collectionId);
}

export function removeCollectionItem(collectionId: string, itemKey: string): boolean {
  const res = db
    .prepare(`DELETE FROM collection_items WHERE collection_id = ? AND (item_key = ? OR item_id = ?)`)
    .run(collectionId, itemKey, itemKey) as { changes?: number };
  if (Number(res?.changes ?? 0) > 0) {
    db.prepare(`UPDATE collections SET updated_at = ? WHERE id = ?`).run(Date.now(), collectionId);
    return true;
  }
  return false;
}

export function deleteCollection(id: string): boolean {
  db.prepare(`DELETE FROM collection_items WHERE collection_id = ?`).run(id);
  const res = db.prepare(`DELETE FROM collections WHERE id = ?`).run(id) as { changes?: number };
  return Number(res?.changes ?? 0) > 0;
}

export function getCollectionsForItem(itemKey: string): Array<{ id: string; name: string }> {
  return db
    .prepare(
      `SELECT c.id, c.name
       FROM collections c
       INNER JOIN collection_items ci ON ci.collection_id = c.id
       WHERE ci.item_key = ? OR ci.item_id = ?
       ORDER BY c.name ASC`
    )
    .all(itemKey, itemKey) as Array<{ id: string; name: string }>;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function deleteMediaByPathPrefix(targetPath: string) {
  const resolved = path.resolve(targetPath);
  const likePrefix = `${escapeSqlLike(resolved + path.sep)}%`;
  db.prepare(`DELETE FROM media_items WHERE file_path = ? OR file_path LIKE ? ESCAPE '\\'`).run(resolved, likePrefix);
  // Clean up orphaned non-archived tv_show / music_album parents with zero children
  db.prepare(
    `DELETE FROM media_items WHERE category IN ('tv_show', 'music_album')
     AND COALESCE(archived_at, 0) = 0
     AND id NOT IN (SELECT DISTINCT parent_id FROM media_items WHERE parent_id IS NOT NULL)`
  ).run();
  // Clean up orphaned playback_state entries
  db.prepare(`DELETE FROM playback_state WHERE item_id NOT IN (SELECT id FROM media_items)`).run();
}

// --- Watched-Archive Lifecycle & Peer-Mesh CRDT Tombstones ---

export interface ArchivedItemSnapshot {
  canonicalKey: string;
  category: MediaCategory;
  title: string;
  subtitle?: string;
  year?: string;
  overview?: string;
  rating?: number | null;
  genres?: string[];
  cast?: any[];
  seasonNum?: number | null;
  episodeNum?: number | null;
  tmdbId?: number | null;
  parentTmdbId?: number | null;
  parentTitle?: string;
  parentYear?: string;
  parentPoster?: string | null;
  parentBackdrop?: string | null;
  parentOverview?: string;
  parentRating?: number | null;
  parentGenres?: string[];
  poster?: string | null;
  backdrop?: string | null;
  durationSec?: number;
  videoCodec?: string;
  videoRes?: string;
  audioCodec?: string;
  extra?: Record<string, any>;
  completed: boolean;
  playCount: number;
  lastPlayedAt: number;
  archivedAt: number;
}

export interface PeerTombstoneRecord {
  canonicalKey: string;
  category: string;
  tmdbId?: number | null;
  parentTmdbId?: number | null;
  title?: string;
  year?: string;
  seasonNum?: number | null;
  episodeNum?: number | null;
  keepWatched: boolean;
  deletedAt: number;
  requestedBy?: string;
  appliedLocallyAt?: number;
}

function hashDbId(prefix: string, raw: string): string {
  return `${prefix}_${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}`;
}

export function getCanonicalKeyForLocalItem(item: any): string {
  if (!item) return '';
  const parent = item.parentId ? getMediaById(item.parentId) : null;
  return buildCanonicalKey({
    category: item.category,
    tmdbId: item.tmdbId,
    parentTmdbId: parent?.tmdbId ?? null,
    title: item.title,
    parentTitle: parent?.title ?? item.subtitle ?? '',
    year: item.year,
    parentYear: parent?.year ?? '',
    seasonNum: item.seasonNum,
    episodeNum: item.episodeNum,
  });
}

export function buildArchivedSnapshotFromItem(item: any, archivedAt = Date.now()): ArchivedItemSnapshot | null {
  if (!item || item.category === 'adult') return null;
  const parent = item.parentId ? getMediaById(item.parentId) : null;
  const canonicalKey = getCanonicalKeyForLocalItem(item);
  if (!canonicalKey) return null;
  const safeExtra = { ...(item.extra || {}) };
  delete safeExtra.files;
  delete safeExtra.remoteFileName;
  delete safeExtra.remoteRelativePath;
  return {
    canonicalKey,
    category: item.category as MediaCategory,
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
    parentTmdbId: parent?.tmdbId ?? item.extra?.parentTmdbId ?? null,
    parentTitle: parent?.title ?? item.extra?.parentTitle ?? (item.category === 'tv_episode' ? item.subtitle || '' : ''),
    parentYear: parent?.year ?? item.extra?.parentYear ?? '',
    parentPoster: parent?.poster ?? null,
    parentBackdrop: parent?.backdrop ?? null,
    parentOverview: parent?.overview ?? '',
    parentRating: parent?.rating ?? null,
    parentGenres: Array.isArray(parent?.genres) ? parent.genres : [],
    poster: item.poster ?? null,
    backdrop: item.backdrop ?? null,
    durationSec: Number(item.durationSec ?? 0),
    videoCodec: String(item.videoCodec || ''),
    videoRes: String(item.videoRes || ''),
    audioCodec: String(item.audioCodec || ''),
    extra: safeExtra,
    completed: Boolean(item.completed),
    playCount: Math.max(1, Number(item.playCount ?? 1)),
    lastPlayedAt: Number(item.lastPlayedAt || archivedAt),
    archivedAt,
  };
}

/**
 * Transitions an existing local media_items row to an archived (files removed) state
 * while preserving all metadata, ratings, watch history, and watched status.
 * The item is marked watched only when `markWatched` is true (an explicit user choice, COR-32);
 * otherwise its existing progress and watched flag are kept exactly as they are.
 */
export function archiveMediaItem(
  itemId: string,
  markWatched = false,
  source = 'manual',
  archivedAt = Date.now()
): { item: ReturnType<typeof hydrateItem>; canonicalKey: string } | null {
  const item = getMediaById(itemId);
  if (!item) return null;

  const canonicalKey = getCanonicalKeyForLocalItem(item);
  if (markWatched) {
    if (!item.completed) {
      setItemWatchedState(itemId, true, source);
    } else {
      db.prepare(
        `INSERT INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
         VALUES (?, ?, ?, 1, 1, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           completed = 1,
           position_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE playback_state.position_sec END,
           play_count = MAX(1, playback_state.play_count),
           last_played_at = MAX(playback_state.last_played_at, excluded.last_played_at)`
      ).run(itemId, item.durationSec || 0, item.durationSec || 0, archivedAt);
    }
  }

  // Container rows (tv_show, music_album) keep their virtual:// file_path and just set archived_at
  if (item.category === 'tv_show' || item.category === 'music_album') {
    db.prepare(`UPDATE media_items SET archived_at = ?, size_bytes = 0 WHERE id = ?`).run(archivedAt, itemId);
    return { item: getMediaById(itemId), canonicalKey };
  }

  const archivedPath = `archived://${canonicalKey}`;
  const conflict = db
    .prepare(`SELECT id FROM media_items WHERE file_path = ? AND id != ?`)
    .get(archivedPath, itemId) as { id: string } | undefined;

  if (conflict) {
    // Merge playback & history into the existing archived row and drop the duplicate
    db.prepare(`UPDATE OR IGNORE playback_state SET item_id = ? WHERE item_id = ?`).run(conflict.id, itemId);
    db.prepare(`UPDATE playback_history SET item_id = ? WHERE item_id = ?`).run(conflict.id, itemId);
    if (markWatched) {
      db.prepare(
        `INSERT INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
         VALUES (?, ?, ?, 1, 1, ?)
         ON CONFLICT(item_id) DO UPDATE SET completed = 1, last_played_at = MAX(playback_state.last_played_at, excluded.last_played_at)`
      ).run(conflict.id, item.durationSec || 0, item.durationSec || 0, archivedAt);
    }
    db.prepare(`DELETE FROM media_items WHERE id = ?`).run(itemId);
    db.prepare(`UPDATE media_items SET archived_at = ?, size_bytes = 0, subtitles_json = '[]' WHERE id = ?`).run(archivedAt, conflict.id);
    return { item: getMediaById(conflict.id), canonicalKey };
  }

  const cleanedExtra = { ...(item.extra || {}) };
  delete cleanedExtra.files;
  db.prepare(
    `UPDATE media_items
     SET file_path = ?, size_bytes = 0, subtitles_json = '[]', extra_json = ?, archived_at = ?
     WHERE id = ?`
  ).run(archivedPath, JSON.stringify(cleanedExtra), archivedAt, itemId);

  // If this was a tv_episode or music_track and parent has zero remaining playable children, mark parent archived too
  if (item.parentId) {
    const parent = getMediaById(item.parentId);
    if (parent && (parent.category === 'tv_show' || parent.category === 'music_album')) {
      const children = listChildren(parent.id).filter((c): c is NonNullable<typeof c> => Boolean(c));
      const anyPlayable = children.some((c) => !c.filesRemoved);
      if (children.length > 0 && !anyPlayable) {
        db.prepare(`UPDATE media_items SET archived_at = ? WHERE id = ?`).run(archivedAt, parent.id);
      }
    }
  }

  return { item: getMediaById(itemId), canonicalKey };
}

const upsertArchivedMatchStmt = db.prepare(
  `SELECT id, category, file_path, archived_at FROM media_items
   WHERE canonical_key = ? AND category = ?
   ORDER BY CASE WHEN COALESCE(archived_at, 0) > 0 OR file_path LIKE 'archived://%' THEN 1 ELSE 0 END ASC, rowid ASC
   LIMIT 1`
);

/**
 * Ensures an archived watched library record exists locally from a metadata snapshot
 * (e.g. after deleting a remote peer's files or receiving CRDT archive sync).
 * NEVER overwrites an active playable on-disk file!
 */
export function upsertArchivedMediaItem(snapshot: ArchivedItemSnapshot, source = 'peer'): ReturnType<typeof hydrateItem> {
  if (!snapshot || !snapshot.canonicalKey || String(snapshot.category) === 'adult') return null;
  const now = snapshot.archivedAt || Date.now();

  // Check if an active playable local row already matches this item; if so, only sync watched state, do NOT archive it!
  // (PERF-17: an indexed lookup on the stored canonical_key; a playable row wins over an archived stub.)
  ensureCanonicalKeys();
  const match = upsertArchivedMatchStmt.get(snapshot.canonicalKey, snapshot.category) as { id: string } | undefined;
  if (match) {
    // A playable local file only gets the watched flag merged (never archived); an existing archived stub
    // gets the same watched-state merge.
    if (snapshot.completed) {
      db.prepare(
        `INSERT INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           completed = 1,
           play_count = MAX(playback_state.play_count, excluded.play_count),
           last_played_at = MAX(playback_state.last_played_at, excluded.last_played_at)`
      ).run(match.id, snapshot.durationSec || 0, snapshot.durationSec || 0, Math.max(1, snapshot.playCount || 1), snapshot.lastPlayedAt || now);
    }
    return getMediaById(match.id);
  }

  let parentId: string | null = null;
  if (snapshot.category === 'tv_episode') {
    const showTitle = snapshot.parentTitle || snapshot.subtitle || snapshot.title;
    const showKey = normalizeTitleKey(showTitle);
    const showVirtualPath = `virtual://tv/${showKey || snapshot.parentTmdbId || 'show'}`;
    const showTmdbId = snapshot.parentTmdbId ?? snapshot.tmdbId ?? null;
    let showRow = showTmdbId != null
      ? (db
          .prepare(`SELECT id FROM media_items WHERE category = 'tv_show' AND tmdb_id = ? LIMIT 1`)
          .get(showTmdbId) as { id: string } | undefined)
      : undefined;
    if (!showRow) {
      showRow = db.prepare(`SELECT id FROM media_items WHERE file_path = ? LIMIT 1`).get(showVirtualPath) as { id: string } | undefined;
    }
    if (showRow) {
      parentId = showRow.id;
    } else {
      parentId = hashDbId('tv', showVirtualPath);
      db.prepare(
        `INSERT OR IGNORE INTO media_items (
          id, category, parent_id, title, sort_title, subtitle, year, overview, rating,
          genres_json, cast_json, tmdb_id, poster_url, backdrop_url, file_path,
          size_bytes, duration_sec, added_at, enriched, archived_at
        ) VALUES (?, 'tv_show', NULL, ?, ?, 'TV Series', ?, ?, ?, ?, '[]', ?, ?, ?, ?, 0, 0, ?, 1, ?)`
      ).run(
        parentId,
        showTitle,
        showTitle.toLowerCase(),
        snapshot.parentYear || snapshot.year || '',
        snapshot.parentOverview || '',
        snapshot.parentRating ?? null,
        JSON.stringify(snapshot.parentGenres ?? []),
        snapshot.parentTmdbId ?? snapshot.tmdbId ?? null,
        snapshot.parentPoster ?? snapshot.poster ?? null,
        snapshot.parentBackdrop ?? snapshot.backdrop ?? null,
        showVirtualPath,
        now,
        now
      );
    }
  }

  const filePath =
    snapshot.category === 'tv_show'
      ? `virtual://tv/${normalizeTitleKey(snapshot.title) || snapshot.tmdbId || 'show'}`
      : snapshot.category === 'music_album'
      ? `archived://${snapshot.canonicalKey}`
      : `archived://${snapshot.canonicalKey}`;

  const idPrefix =
    snapshot.category === 'movie'
      ? 'mov'
      : snapshot.category === 'tv_show'
      ? 'tv'
      : snapshot.category === 'tv_episode'
      ? 'ep'
      : snapshot.category === 'ebook'
      ? 'eb'
      : snapshot.category === 'audiobook'
      ? 'ab'
      : snapshot.category === 'music_album'
      ? 'alb'
      : 'gm';
  const itemId = hashDbId(idPrefix, filePath);

  const existingByFile = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(filePath) as { id: string } | undefined;
  const finalId = existingByFile?.id ?? itemId;

  if (!existingByFile) {
    db.prepare(
      `INSERT INTO media_items (
        id, category, parent_id, title, sort_title, subtitle, year, overview, rating,
        genres_json, cast_json, season_num, episode_num, tmdb_id, poster_url, backdrop_url,
        file_path, size_bytes, duration_sec, video_codec, video_res, audio_codec,
        subtitles_json, extra_json, mtime_ms, added_at, enriched, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, '[]', ?, ?, ?, 1, ?)`
    ).run(
      finalId,
      snapshot.category,
      parentId,
      snapshot.title,
      snapshot.title.toLowerCase(),
      snapshot.subtitle || '',
      snapshot.year || '',
      snapshot.overview || '',
      snapshot.rating ?? null,
      JSON.stringify(snapshot.genres ?? []),
      JSON.stringify(snapshot.cast ?? []),
      snapshot.seasonNum ?? null,
      snapshot.episodeNum ?? null,
      snapshot.tmdbId ?? snapshot.parentTmdbId ?? null,
      snapshot.poster ?? null,
      snapshot.backdrop ?? null,
      filePath,
      snapshot.durationSec ?? 0,
      snapshot.videoCodec || '',
      snapshot.videoRes || '',
      snapshot.audioCodec || '',
      JSON.stringify(snapshot.extra ?? {}),
      now,
      now,
      now
    );
  }

  if (snapshot.completed) {
    const playedTs = snapshot.lastPlayedAt || now;
    db.prepare(
      `INSERT INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
       VALUES (?, ?, ?, 1, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         completed = 1,
         play_count = MAX(playback_state.play_count, excluded.play_count),
         last_played_at = MAX(playback_state.last_played_at, excluded.last_played_at)`
    ).run(finalId, snapshot.durationSec || 0, snapshot.durationSec || 0, Math.max(1, snapshot.playCount || 1), playedTs);

    // Ensure Watch History also reflects completed archived movies/episodes if not already logged
    if (snapshot.category === 'movie' || snapshot.category === 'tv_episode' || snapshot.category === 'audiobook') {
      const hasHist = db
        .prepare(`SELECT 1 FROM playback_history WHERE item_id = ? AND completed = 1 LIMIT 1`)
        .get(finalId);
      if (!hasHist) {
        db.prepare(
          `INSERT INTO playback_history (item_id, title, show_title, category, season_num, episode_num, poster_url, position_sec, duration_sec, progress_pct, completed, source, played_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 100, 1, ?, ?)`
        ).run(
          finalId,
          snapshot.title,
          snapshot.category === 'tv_episode' ? snapshot.parentTitle || snapshot.subtitle || '' : '',
          snapshot.category,
          snapshot.seasonNum ?? null,
          snapshot.episodeNum ?? null,
          snapshot.poster ?? null,
          snapshot.durationSec || 0,
          snapshot.durationSec || 0,
          source,
          playedTs
        );
      }
    }
  }

  return getMediaById(finalId);
}

/**
 * Called by scanner.ts when a real file is scanned on disk: if an archived watched stub
 * exists for the same title/episode, transfer its watched state & history to the live row
 * and remove the archived stub seamlessly (so re-downloads never duplicate cards!).
 */
export function rehydrateArchivedItemIfPresent(opts: {
  newItemId: string;
  canonicalKey: string;
  category: MediaCategory;
  parentId?: string | null;
  fileMtimeMs?: number;
}): boolean {
  if (!opts.canonicalKey || String(opts.category) === 'adult') return false;
  const archivedPath = `archived://${opts.canonicalKey}`;
  const stub = db
    .prepare(`SELECT id FROM media_items WHERE id != ? AND (file_path = ? OR (COALESCE(archived_at, 0) > 0 AND file_path = ?))`)
    .get(opts.newItemId, archivedPath, archivedPath) as { id: string } | undefined;

  if (stub) {
    db.prepare(`UPDATE OR IGNORE playback_state SET item_id = ? WHERE item_id = ?`).run(opts.newItemId, stub.id);
    db.prepare(`UPDATE playback_history SET item_id = ? WHERE item_id = ?`).run(opts.newItemId, stub.id);
    db.prepare(`DELETE FROM media_items WHERE id = ?`).run(stub.id);
  }

  // Ensure live item and its parent container are marked active (not archived)
  db.prepare(`UPDATE media_items SET archived_at = 0 WHERE id = ? AND COALESCE(archived_at, 0) > 0`).run(opts.newItemId);
  if (opts.parentId) {
    db.prepare(`UPDATE media_items SET archived_at = 0 WHERE id = ? AND COALESCE(archived_at, 0) > 0`).run(opts.parentId);
  }

  // If the newly scanned file is strictly newer than an older tombstone, clear that local tombstone
  const tomb = db
    .prepare(`SELECT deleted_at FROM peer_tombstones WHERE canonical_key = ?`)
    .get(opts.canonicalKey) as { deleted_at?: number } | undefined;
  if (tomb && Number(opts.fileMtimeMs ?? 0) > Number(tomb.deleted_at ?? 0)) {
    db.prepare(`DELETE FROM peer_tombstones WHERE canonical_key = ?`).run(opts.canonicalKey);
  }

  return Boolean(stub);
}

export function purgeMediaItemRecord(itemId: string): boolean {
  const item = getMediaById(itemId);
  if (!item) return false;
  if (item.category === 'tv_show' || item.category === 'music_album') {
    const children = listChildren(item.id).filter((c): c is NonNullable<typeof c> => Boolean(c));
    for (const c of children) {
      db.prepare(`DELETE FROM playback_state WHERE item_id = ?`).run(c.id);
      db.prepare(`DELETE FROM media_items WHERE id = ?`).run(c.id);
    }
  }
  db.prepare(`DELETE FROM playback_state WHERE item_id = ?`).run(itemId);
  const res = db.prepare(`DELETE FROM media_items WHERE id = ?`).run(itemId) as { changes?: number };
  if (item.parentId) {
    db.prepare(
      `DELETE FROM media_items WHERE id = ? AND category IN ('tv_show', 'music_album')
       AND id NOT IN (SELECT DISTINCT parent_id FROM media_items WHERE parent_id IS NOT NULL)`
    ).run(item.parentId);
  }
  return Number(res?.changes ?? 0) > 0;
}

/**
 * The scanner no longer finds this item's file in a library folder that was readable (COR-6 / ENG-V3).
 * An item without any watch progress or history is deleted as before. One that has progress keeps it: when
 * the same title is playable elsewhere in the library (a moved or renamed file) its progress and history move
 * to that row, otherwise the row becomes an archived stub that rehydrateArchivedItemIfPresent revives when the
 * file comes back. Watched state is never changed here.
 */
export function retireMissingMediaItem(itemId: string): 'deleted' | 'merged' | 'archived' | 'none' {
  const row = db.prepare(`SELECT id, category FROM media_items WHERE id = ?`).get(itemId) as
    | { id: string; category: string }
    | undefined;
  if (!row) return 'none';
  const state = db
    .prepare(`SELECT position_sec, completed, play_count FROM playback_state WHERE item_id = ?`)
    .get(itemId) as { position_sec: number; completed: number; play_count: number } | undefined;
  const hasHistory = Boolean(db.prepare(`SELECT 1 FROM playback_history WHERE item_id = ? LIMIT 1`).get(itemId));
  const hasProgress =
    hasHistory || Boolean(state && (Number(state.position_sec) > 0 || Number(state.completed) > 0 || Number(state.play_count) > 0));
  if (!hasProgress || row.category === 'adult' || row.category === 'tv_show' || row.category === 'music_album') {
    db.prepare(`DELETE FROM media_items WHERE id = ?`).run(itemId);
    return 'deleted';
  }
  const item = getMediaById(itemId);
  const canonicalKey = item ? getCanonicalKeyForLocalItem(item) : '';
  if (canonicalKey) ensureCanonicalKeys();
  const live = canonicalKey
    ? (db
        .prepare(
          `SELECT id FROM media_items
           WHERE canonical_key = ? AND category = ? AND id != ?
             AND COALESCE(archived_at, 0) = 0 AND file_path NOT LIKE 'archived://%'
           ORDER BY added_at DESC LIMIT 1`
        )
        .get(canonicalKey, row.category, itemId) as { id: string } | undefined)
    : undefined;
  if (live) {
    withTransaction(() => {
      db.prepare(`UPDATE OR IGNORE playback_state SET item_id = ? WHERE item_id = ?`).run(live.id, itemId);
      db.prepare(`UPDATE playback_history SET item_id = ? WHERE item_id = ?`).run(live.id, itemId);
      db.prepare(`DELETE FROM media_items WHERE id = ?`).run(itemId);
    });
    return 'merged';
  }
  return archiveMediaItem(itemId, false, 'scan') ? 'archived' : 'none';
}

/** Newest-first archived snapshots; limit <= 0 returns all of them (COR-41: peer sync sends every one). */
export function listArchivedMediaSnapshots(limit = 500): ArchivedItemSnapshot[] {
  const rows = db
    .prepare(
      `SELECT m.*, p.position_sec, p.duration_sec AS pb_duration_sec, p.completed, p.play_count, p.last_played_at
       FROM media_items m
       LEFT JOIN playback_state p ON p.item_id = m.id
       WHERE m.category != 'adult'
         AND (COALESCE(m.archived_at, 0) > 0 OR m.file_path LIKE 'archived://%')
       ORDER BY COALESCE(m.archived_at, m.added_at) DESC
       LIMIT ?`
    )
    .all(limit > 0 ? limit : -1) as any[];

  const out: ArchivedItemSnapshot[] = [];
  for (const r of rows) {
    const item = hydrateItem(r);
    if (!item) continue;
    const snap = buildArchivedSnapshotFromItem(item, item.archivedAt || Date.now());
    if (snap) out.push(snap);
  }
  return out;
}

export function upsertPeerTombstone(t: PeerTombstoneRecord): void {
  if (!t.canonicalKey || t.category === 'adult') return;
  db.prepare(
    `INSERT INTO peer_tombstones (
      canonical_key, category, tmdb_id, parent_tmdb_id, title, year, season_num, episode_num,
      keep_watched, deleted_at, requested_by, applied_locally_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(canonical_key) DO UPDATE SET
      category = CASE WHEN excluded.deleted_at >= peer_tombstones.deleted_at THEN excluded.category ELSE peer_tombstones.category END,
      tmdb_id = COALESCE(excluded.tmdb_id, peer_tombstones.tmdb_id),
      parent_tmdb_id = COALESCE(excluded.parent_tmdb_id, peer_tombstones.parent_tmdb_id),
      title = CASE WHEN excluded.title != '' THEN excluded.title ELSE peer_tombstones.title END,
      year = CASE WHEN excluded.year != '' THEN excluded.year ELSE peer_tombstones.year END,
      season_num = COALESCE(excluded.season_num, peer_tombstones.season_num),
      episode_num = COALESCE(excluded.episode_num, peer_tombstones.episode_num),
      keep_watched = CASE WHEN excluded.deleted_at >= peer_tombstones.deleted_at THEN excluded.keep_watched ELSE peer_tombstones.keep_watched END,
      deleted_at = MAX(peer_tombstones.deleted_at, excluded.deleted_at),
      requested_by = CASE WHEN excluded.deleted_at >= peer_tombstones.deleted_at THEN excluded.requested_by ELSE peer_tombstones.requested_by END,
      applied_locally_at = MAX(peer_tombstones.applied_locally_at, excluded.applied_locally_at)`
  ).run(
    t.canonicalKey,
    t.category,
    t.tmdbId ?? null,
    t.parentTmdbId ?? null,
    t.title || '',
    t.year || '',
    t.seasonNum ?? null,
    t.episodeNum ?? null,
    t.keepWatched ? 1 : 0,
    t.deletedAt || Date.now(),
    t.requestedBy || '',
    t.appliedLocallyAt ?? 0
  );
}

/** Newest-first tombstones; limit <= 0 returns all of them (COR-41: peer sync sends every one). */
export function listPeerTombstones(limit = 400): PeerTombstoneRecord[] {
  const rows = db
    .prepare(`SELECT * FROM peer_tombstones ORDER BY deleted_at DESC LIMIT ?`)
    .all(limit > 0 ? limit : -1) as any[];
  return rows.map((r) => ({
    canonicalKey: String(r.canonical_key),
    category: String(r.category),
    tmdbId: r.tmdb_id ?? null,
    parentTmdbId: r.parent_tmdb_id ?? null,
    title: String(r.title || ''),
    year: String(r.year || ''),
    seasonNum: r.season_num ?? null,
    episodeNum: r.episode_num ?? null,
    keepWatched: Boolean(r.keep_watched),
    deletedAt: Number(r.deleted_at ?? 0),
    requestedBy: String(r.requested_by || ''),
    appliedLocallyAt: Number(r.applied_locally_at ?? 0),
  }));
}

export function markPeerTombstoneApplied(canonicalKey: string, ts = Date.now()): void {
  db.prepare(`UPDATE peer_tombstones SET applied_locally_at = MAX(applied_locally_at, ?) WHERE canonical_key = ?`).run(
    ts,
    canonicalKey
  );
}

// --- Peer removal requests awaiting local approval (SEC-3) ---

export type PeerRemovalRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface PeerRemovalRequestRecord {
  id: string;
  kind: 'remove-files' | 'tombstone';
  status: PeerRemovalRequestStatus;
  dedupeKey: string;
  identity: string;
  identityLabel: string;
  category: string;
  title: string;
  year: string;
  matchCount: number;
  request: Record<string, any>;
  deletedAt: number;
  receivedAt: number;
  decidedAt: number;
  result: Record<string, any> | null;
}

function hydrateRemovalRequest(r: any): PeerRemovalRequestRecord {
  const parse = (raw: unknown): Record<string, any> | null => {
    try {
      const v = JSON.parse(String(raw ?? ''));
      return v && typeof v === 'object' ? v : null;
    } catch {
      return null;
    }
  };
  return {
    id: String(r.id),
    kind: r.kind === 'tombstone' ? 'tombstone' : 'remove-files',
    status: (['pending', 'approved', 'rejected', 'expired'].includes(r.status) ? r.status : 'pending') as PeerRemovalRequestStatus,
    dedupeKey: String(r.dedupe_key || ''),
    identity: String(r.identity || ''),
    identityLabel: String(r.identity_label || ''),
    category: String(r.category || ''),
    title: String(r.title || ''),
    year: String(r.year || ''),
    matchCount: Number(r.match_count ?? 0),
    request: parse(r.request_json) ?? {},
    deletedAt: Number(r.deleted_at ?? 0),
    receivedAt: Number(r.received_at ?? 0),
    decidedAt: Number(r.decided_at ?? 0),
    result: parse(r.result_json),
  };
}

export function countPendingPeerRemovalRequests(): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM peer_removal_requests WHERE status = 'pending'`).get() as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * Queues a removal request, or refreshes the pending one for the same target so a hub that repeats
 * its tombstones every sync cycle produces exactly one prompt. Returns the pending record.
 */
export function upsertPendingPeerRemovalRequest(rec: {
  kind: 'remove-files' | 'tombstone';
  dedupeKey: string;
  identity: string;
  identityLabel: string;
  category: string;
  title: string;
  year: string;
  matchCount: number;
  request: Record<string, any>;
  deletedAt: number;
  receivedAt: number;
}): PeerRemovalRequestRecord {
  const existing = db
    .prepare(`SELECT id FROM peer_removal_requests WHERE status = 'pending' AND dedupe_key = ? LIMIT 1`)
    .get(rec.dedupeKey) as { id?: string } | undefined;
  if (existing?.id) {
    db.prepare(
      `UPDATE peer_removal_requests
       SET identity = ?, identity_label = ?, match_count = ?, request_json = ?, deleted_at = MAX(deleted_at, ?)
       WHERE id = ?`
    ).run(rec.identity, rec.identityLabel, rec.matchCount, JSON.stringify(rec.request), rec.deletedAt, existing.id);
    return getPeerRemovalRequest(existing.id)!;
  }
  const id = `rr_${crypto.randomBytes(8).toString('hex')}`;
  db.prepare(
    `INSERT INTO peer_removal_requests (
      id, kind, status, dedupe_key, identity, identity_label, category, title, year, match_count,
      request_json, deleted_at, received_at
    ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    rec.kind,
    rec.dedupeKey,
    rec.identity,
    rec.identityLabel,
    rec.category,
    rec.title,
    rec.year,
    rec.matchCount,
    JSON.stringify(rec.request),
    rec.deletedAt,
    rec.receivedAt
  );
  return getPeerRemovalRequest(id)!;
}

export function getPeerRemovalRequest(id: string): PeerRemovalRequestRecord | null {
  const row = db.prepare(`SELECT * FROM peer_removal_requests WHERE id = ?`).get(id);
  return row ? hydrateRemovalRequest(row) : null;
}

export function listPeerRemovalRequests(status: PeerRemovalRequestStatus | 'all' = 'pending', limit = 100): PeerRemovalRequestRecord[] {
  const lim = Math.max(1, Math.min(500, Math.floor(limit) || 100));
  const rows =
    status === 'all'
      ? db.prepare(`SELECT * FROM peer_removal_requests ORDER BY received_at DESC LIMIT ?`).all(lim)
      : db.prepare(`SELECT * FROM peer_removal_requests WHERE status = ? ORDER BY received_at DESC LIMIT ?`).all(status, lim);
  return (rows as any[]).map(hydrateRemovalRequest);
}

/** Moves a pending request to its final state. Returns false when it was not pending any more. */
export function decidePeerRemovalRequest(
  id: string,
  status: Exclude<PeerRemovalRequestStatus, 'pending'>,
  result: Record<string, any> | null = null,
  ts = Date.now()
): boolean {
  const res = db
    .prepare(`UPDATE peer_removal_requests SET status = ?, decided_at = ?, result_json = ? WHERE id = ? AND status = 'pending'`)
    .run(status, ts, result ? JSON.stringify(result) : null, id);
  return Number(res.changes ?? 0) > 0;
}

/** Expires pending requests nobody decided and trims old decided rows. */
export function prunePeerRemovalRequests(now = Date.now()): void {
  db.prepare(`UPDATE peer_removal_requests SET status = 'expired', decided_at = ? WHERE status = 'pending' AND received_at < ?`).run(
    now,
    now - 30 * 86_400_000
  );
  db.prepare(`DELETE FROM peer_removal_requests WHERE status != 'pending' AND decided_at < ?`).run(now - 90 * 86_400_000);
}
