import crypto from 'crypto';
import { getCustomSourceById, listCustomSources, type CustomSource } from './customSources.js';
import { getDb, normalizeTitleKey } from './db.js';
import { emitHubEvent } from './events.js';
import { GENERIC_USER_AGENT } from './privacy.js';
import { safeFetch } from './safeFetch.js';
import { redactSecretUrl } from './secretUrl.js';
import { isValidTorrentHash, validateDownloadUrl } from './torrentClient.js';
import { enrichMagnetWithTrackers, fetchJson, formatBytes, getVault } from './vault.js';

export type IndexedCategory = 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game' | 'other';
export type TorrentSyncSource = 'archive' | 'custom' | string;

export interface IndexedTorrentInput {
  infoHash?: string;
  guid?: string;
  title: string;
  category?: IndexedCategory | string;
  imdbId?: string | null;
  tmdbId?: number | null;
  year?: number | null;
  quality?: string;
  hdr?: string;
  codec?: string;
  sizeBytes?: number;
  seeders?: number;
  leechers?: number;
  source: string;
  magnetUrl?: string;
  torrentUrl?: string;
  posterUrl?: string;
  imdbRating?: number | null;
  imdbVotes?: number;
  seasonNum?: number | null;
  episodeNum?: number | null;
  publishedAt?: number;
  indexedAt?: number;
}

export interface IndexedTorrentRow {
  id: number;
  infoHash: string;
  title: string;
  cleanTitle: string;
  category: IndexedCategory;
  imdbId: string;
  tmdbId: number | null;
  year: number | null;
  quality: string;
  hdr: string;
  codec: string;
  sizeBytes: number;
  sizeHuman: string;
  seeders: number;
  leechers: number;
  source: string;
  magnetUrl: string;
  torrentUrl: string;
  posterUrl: string;
  imdbRating: number | null;
  imdbVotes: number;
  seasonNum: number | null;
  episodeNum: number | null;
  publishedAt: number;
  indexedAt: number;
}

export interface TorrentIndexSearchParams {
  q?: string;
  category?: string;
  quality?: string;
  minSeeders?: number;
  minImdb?: number;
  minYear?: number;
  maxYear?: number;
  source?: string;
  sort?: 'seeders' | 'imdb' | 'newest' | 'size_desc' | 'size_asc' | 'quality' | 'relevance';
  page?: number;
  pageSize?: number;
  live?: boolean;
  fetchFn?: typeof fetch;
}

export interface TorrentIndexStats {
  total: number;
  movies: number;
  tv: number;
  books: number;
  audiobooks: number;
  music: number;
  games: number;
  other: number;
  fourKCount: number;
  withImdbCount: number;
  lastSyncedAt: number;
  syncRunning: boolean;
  sources: Array<{ source: string; count: number; maxSeeders: number }>;
}

export interface ParsedReleaseMeta {
  cleanTitle: string;
  cleanTitleNorm: string;
  category: IndexedCategory;
  year: number | null;
  quality: string;
  hdr: string;
  codec: string;
  seasonNum: number | null;
  episodeNum: number | null;
}

// SEC-23: a generic User-Agent; torrent and catalog sites are not told which software or project is asking.
const UA = GENERIC_USER_AGENT;

const ADULT_TITLE_RE =
  /\b(xxx|porn\w*|pornhub|xvideos|brazzers|bangbros|naughty\s*america|reality\s*kings|blacked(?:raw)?|vixen|tushy|deeper|slayed|jav\s*uncensored|onlyfans|manyvids|chaturbate|myfreecams|cam4|hentai|faketaxi|mofos|teamskeet|evil\s*angel|jules\s*jordan|digital\s*playground|dorcel|marc\s*dorcel|private\.com|18\+|nsfw|erotic(?:a|s)?|monster\s+breeding)\b/i;

export function isAdultReleaseTitle(title: string): boolean {
  return ADULT_TITLE_RE.test(String(title || ''));
}

const LOW_QUALITY_CAM_RE =
  /\b(cam|camrip|hdcam|hd-?cam|hqcam|telesync|hdts|hd-?ts|tsrip|telecine|hdtc|dvdscr|screener|workprint|predvd|r5)\b|(?:^|[\s._(\[-])(?:ts|tc)[\s._-]+(?:x264|x265|h264|h265|hevc|avc|aac|ac3|mp3|line|clean|rip|eng|hindi|dual|dubbed|v\d|1080p|720p)|(?:720p|1080p|new|hq|clean|v2|v3|hindi|eng)[\s._-]+(?:ts|tc)(?:[\s._)\]-]|$)/i;

/**
 * Detects low-quality theater recordings (CAM, HDCAM, TS/HDTS/Telesync, Screener, Workprint).
 */
export function isLowQualityCamTitle(title: string): boolean {
  return LOW_QUALITY_CAM_RE.test(String(title || ''));
}

/**
 * Rejects classic DHT seeder-spoofed malware bait (e.g. 400 MB "PC Game Repack" claiming 45,000 seeders).
 */
export function isSuspiciousFakeTorrent(
  title: string,
  category: IndexedCategory,
  sizeBytes: number,
  seeders: number
): boolean {
  const low = String(title || '').toLowerCase();
  const isRepack = /\b(repack|crack|keygen|patch|pc[\s._-]game)\b/i.test(low);
  if (category === 'game' && sizeBytes > 0 && sizeBytes < 950_000_000 && seeders >= 5000) {
    return true;
  }
  if (isRepack && sizeBytes > 0 && sizeBytes < 950_000_000 && seeders >= 3000) {
    return true;
  }
  if (category === 'movie' && sizeBytes > 0 && sizeBytes < 120_000_000 && seeders >= 5000) {
    return true;
  }
  return false;
}

export function normalizeImdbId(raw: string | number | null | undefined): string {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (!s) return '';
  if (/^tt\d{5,10}$/i.test(s)) return s.toLowerCase();
  if (/^\d{5,10}$/.test(s)) return `tt${s.padStart(7, '0')}`;
  return '';
}

function normalizeCategoryHint(hint?: string): IndexedCategory | null {
  const h = String(hint || '').trim().toLowerCase();
  if (!h) return null;
  if (h === 'movie' || h === 'movies' || h === 'film') return 'movie';
  if (h === 'tv' || h === 'tv_show' || h === 'tv_episode' || h === 'show' || h === 'series' || h === 'anime') return 'tv';
  if (h === 'book' || h === 'books' || h === 'ebook' || h === 'ebooks') return 'book';
  if (h === 'audiobook' || h === 'audiobooks') return 'audiobook';
  if (h === 'music' || h === 'music_album' || h === 'audio') return 'music';
  if (h === 'game' || h === 'games') return 'game';
  return null;
}

export function parseReleaseMetadata(rawTitle: string, categoryHint?: string): ParsedReleaseMeta {
  const title = String(rawTitle || '').trim();
  const low = title.toLowerCase();

  // Quality / format detection
  let quality = '';
  if (/\bremux\b/i.test(title)) {
    quality = /\b(2160p|4k|uhd)\b/i.test(title) ? '4K REMUX' : 'REMUX';
  } else if (/\b(2160p|4k|uhd)\b/i.test(title)) {
    quality = '2160p';
  } else if (/\b1080[pi]\b/i.test(title)) {
    quality = '1080p';
  } else if (/\b720p\b/i.test(title)) {
    quality = '720p';
  } else if (/\b(480p|576p|dvdrip)\b/i.test(title)) {
    quality = '480p';
  } else if (/\bflac\b/i.test(title)) {
    quality = 'FLAC';
  } else if (/\bm4b\b/i.test(title)) {
    quality = 'M4B';
  } else if (/\bepub\b/i.test(title)) {
    quality = 'EPUB';
  } else if (/\b(azw3|mobi)\b/i.test(title)) {
    quality = 'EBOOK';
  } else if (/\b(cbz|cbr)\b/i.test(title)) {
    quality = 'COMIC';
  } else if (/\bpdf\b/i.test(title)) {
    quality = 'PDF';
  } else if (/\b(320\s*kbps|mp3)\b/i.test(title)) {
    quality = 'MP3';
  }

  // HDR / Dolby Vision
  let hdr = '';
  if (/\b(dovi|dolby[\s.]?vision|\bdv\b)\b/i.test(title)) {
    hdr = /\bhdr10\+?\b/i.test(title) ? 'DV HDR' : 'DV';
  } else if (/\bhdr10\+/i.test(title)) {
    hdr = 'HDR10+';
  } else if (/\bhdr10?\b/i.test(title)) {
    hdr = 'HDR';
  }

  // Video / audio codec
  let codec = '';
  if (/\bav1\b/i.test(title)) codec = 'AV1';
  else if (/\b(x265|h\.?265|hevc)\b/i.test(title)) codec = 'x265';
  else if (/\b(x264|h\.?264|avc)\b/i.test(title)) codec = 'x264';
  else if (/\bflac\b/i.test(title)) codec = 'FLAC';
  else if (/\batmos\b/i.test(title)) codec = 'Atmos';
  else if (/\btruehd\b/i.test(title)) codec = 'TrueHD';

  // Season / episode parsing
  let seasonNum: number | null = null;
  let episodeNum: number | null = null;
  const seMatch = title.match(/\bS(\d{1,2})E(\d{1,3})\b/i) ?? title.match(/\b(\d{1,2})x(\d{1,3})\b/);
  if (seMatch) {
    seasonNum = parseInt(seMatch[1], 10);
    episodeNum = parseInt(seMatch[2], 10);
  } else {
    const sOnly = title.match(/\b(?:S(\d{1,2})|Season[\s._-]+(\d{1,2}))\b/i);
    if (sOnly) {
      seasonNum = parseInt(sOnly[1] || sOnly[2], 10);
    }
  }

  // Year detection (ignore resolution numbers like 2160/1080)
  let year: number | null = null;
  const yearMatches = Array.from(title.matchAll(/(?:^|[\s.(\[_-])((?:19|20)\d{2})(?=$|[\s.)\]_-])/g));
  for (const ym of yearMatches) {
    const y = parseInt(ym[1], 10);
    if (y >= 1915 && y <= 2030) {
      year = y;
      break;
    }
  }

  // Infer category
  let category: IndexedCategory = normalizeCategoryHint(categoryHint) ?? 'other';
  if (category === 'other') {
    if (/\b(audiobook|m4b|unabridged|librivox|audible)\b/i.test(low)) {
      category = 'audiobook';
    } else if (/\b(epub|azw3|mobi|ebook|e-book|cbz|cbr|kindle)\b/i.test(low)) {
      category = 'book';
    } else if (/\b(repack|gog[\s._-]|switch[\s._-]nsp|xci|pc[\s._-]game|dos[\s._-]game|romset)\b/i.test(low)) {
      category = 'game';
    } else if (/\b(flac|alac|discography|320\s*kbps|24bit|vinyl\s*rip|soundtrack\s*ost)\b/i.test(low) && !/\b(2160p|1080p|720p|bluray|web-dl)\b/i.test(low)) {
      category = 'music';
    } else if (seasonNum !== null || /\b(complete\s+series|complete\s+season|hdtv|mini[\s.-]?series)\b/i.test(low)) {
      category = 'tv';
    } else if (/\b(2160p|1080p|720p|480p|bluray|bdrip|brrip|web-?dl|webrip|remux|x264|x265|hevc|hdrip|dvdrip)\b/i.test(low)) {
      category = 'movie';
    }
  }

  // Build clean display title by cutting at release tag boundary
  let cleaned = title
    .replace(/^\[[^\]]+\]\s*/g, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Cut after SxxExx / Season N / resolution / release codec / [bracketed tags]
  const cutPatterns = [
    /\s+\bS\d{1,2}(?:E\d{1,3})?\b.*$/i,
    /\s+\bSeason\s+\d+.*$/i,
    /\s+\b(?:2160p|1080[pi]|720p|480p|4k|uhd|bluray|blu-ray|bdrip|brrip|web-?dl|webrip|remux|hdtv|dvdrip|hdrip|x264|x265|h264|h265|hevc|av1|flac|m4b|epub|pdf|repack)\b.*$/i,
    /\s*\[[^\]]*(?:2160p|1080p|720p|web|bluray|flac|audiobook|epub|archive|librivox|cc-by)[^\]]*\].*$/i,
  ];
  for (const re of cutPatterns) {
    const next = cleaned.replace(re, '').trim();
    if (next.length >= 2) cleaned = next;
  }
  if (year) {
    const yrCut = cleaned.replace(new RegExp(`\\s*[(\\[]?${year}[)\\]]?\\s*$`), '').trim();
    if (yrCut.length >= 2) cleaned = yrCut;
  }
  cleaned = cleaned.replace(/[\s\-–—:|([{]+$/, '').trim() || title;

  return {
    cleanTitle: cleaned,
    cleanTitleNorm: normalizeTitleKey(cleaned),
    category,
    year,
    quality,
    hdr,
    codec,
    seasonNum,
    episodeNum,
  };
}

function extractHashFromMagnet(magnet: string): string {
  const m = String(magnet || '').match(/xt=urn:btih:([a-f0-9]{40}|[a-f0-9]{64})/i);
  return m ? m[1].toLowerCase() : '';
}

function buildCanonicalMagnet(infoHash: string, title: string): string {
  if (!isValidTorrentHash(infoHash)) return '';
  return `magnet:?xt=urn:btih:${infoHash.toLowerCase()}&dn=${encodeURIComponent(title)}`;
}

function qualityScore(quality: string, hdr: string): number {
  const q = String(quality || '').toUpperCase();
  let s = 10;
  if (q === '4K REMUX') s = 100;
  else if (q === '2160P') s = 90;
  else if (q === 'REMUX') s = 80;
  else if (q === '1080P') s = 70;
  else if (q === '720P') s = 50;
  else if (q === 'FLAC' || q === 'M4B' || q === 'EPUB') s = 75;
  else if (q === 'PDF' || q === 'EBOOK' || q === 'MP3') s = 55;
  else if (q === '480P') s = 30;
  if (hdr) s += 8;
  return s;
}

export function upsertIndexedTorrents(items: IndexedTorrentInput[]): { upserted: number; skippedAdult: number } {
  if (!Array.isArray(items) || items.length === 0) return { upserted: 0, skippedAdult: 0 };
  const db = getDb();
  const now = Date.now();
  let upserted = 0;
  let skippedAdult = 0;

  const lookupImdb = db.prepare(`SELECT rating, votes FROM imdb_ratings WHERE imdb_id = ?`);
  const stmt = db.prepare(`
    INSERT INTO torrent_index (
      info_hash, title, clean_title, clean_title_norm, category,
      imdb_id, tmdb_id, year, quality, hdr, codec,
      size_bytes, seeders, leechers, source,
      magnet_url, torrent_url, poster_url,
      imdb_rating, imdb_votes, season_num, episode_num,
      published_at, indexed_at
    ) VALUES (
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(info_hash) DO UPDATE SET
      title = CASE WHEN length(excluded.title) > length(torrent_index.title) THEN excluded.title ELSE torrent_index.title END,
      clean_title = CASE WHEN torrent_index.clean_title = '' THEN excluded.clean_title ELSE torrent_index.clean_title END,
      clean_title_norm = CASE WHEN torrent_index.clean_title_norm = '' THEN excluded.clean_title_norm ELSE torrent_index.clean_title_norm END,
      category = CASE WHEN torrent_index.category = 'other' AND excluded.category != 'other' THEN excluded.category ELSE torrent_index.category END,
      imdb_id = CASE WHEN excluded.imdb_id != '' THEN excluded.imdb_id ELSE torrent_index.imdb_id END,
      tmdb_id = COALESCE(excluded.tmdb_id, torrent_index.tmdb_id),
      year = COALESCE(excluded.year, torrent_index.year),
      quality = CASE WHEN excluded.quality != '' THEN excluded.quality ELSE torrent_index.quality END,
      hdr = CASE WHEN excluded.hdr != '' THEN excluded.hdr ELSE torrent_index.hdr END,
      codec = CASE WHEN excluded.codec != '' THEN excluded.codec ELSE torrent_index.codec END,
      size_bytes = CASE WHEN excluded.size_bytes > 0 THEN excluded.size_bytes ELSE torrent_index.size_bytes END,
      seeders = MAX(excluded.seeders, CASE WHEN excluded.indexed_at - torrent_index.indexed_at > 86400000 THEN 0 ELSE torrent_index.seeders END),
      leechers = excluded.leechers,
      magnet_url = CASE WHEN excluded.magnet_url != '' THEN excluded.magnet_url ELSE torrent_index.magnet_url END,
      torrent_url = CASE WHEN excluded.torrent_url != '' THEN excluded.torrent_url ELSE torrent_index.torrent_url END,
      poster_url = CASE WHEN excluded.poster_url != '' THEN excluded.poster_url ELSE torrent_index.poster_url END,
      imdb_rating = COALESCE(excluded.imdb_rating, torrent_index.imdb_rating),
      imdb_votes = MAX(excluded.imdb_votes, torrent_index.imdb_votes),
      season_num = COALESCE(excluded.season_num, torrent_index.season_num),
      episode_num = COALESCE(excluded.episode_num, torrent_index.episode_num),
      published_at = MAX(excluded.published_at, torrent_index.published_at),
      indexed_at = MAX(excluded.indexed_at, torrent_index.indexed_at)
  `);

  db.exec('BEGIN');
  try {
    for (const raw of items) {
      const title = String(raw.title || '').trim();
      if (!title || title.length < 2) continue;

      // Strict SFW-only boundary: never store adult/XXX torrents in local index
      if (String(raw.category || '').toLowerCase() === 'adult' || isAdultReleaseTitle(title)) {
        skippedAdult++;
        continue;
      }

      const parsed = parseReleaseMetadata(title, raw.category);
      const sizeBytes = Math.max(0, Math.floor(Number(raw.sizeBytes ?? 0) || 0));
      const seeders = Math.max(0, Math.min(500_000, Math.floor(Number(raw.seeders ?? 0) || 0)));
      const leechers = Math.max(0, Math.min(500_000, Math.floor(Number(raw.leechers ?? 0) || 0)));
      const sourceStr = String(raw.source || 'unknown').slice(0, 80);

      // Anti-spoof malware/bait filter (e.g. tiny 400 MB game repack claiming 45k seeders)
      if (isSuspiciousFakeTorrent(title, parsed.category, sizeBytes, seeders)) {
        continue;
      }

      const rawHash = String(raw.infoHash || '').trim().toLowerCase() || extractHashFromMagnet(raw.magnetUrl || '');
      let infoHash = isValidTorrentHash(rawHash) ? rawHash : '';
      if (!infoHash) {
        // Use stable non-URL GUID (e.g. archive:id) or deterministic (source|title|size) fingerprint
        // so rotating Prowlarr proxy downloadUrls NEVER create duplicate rows on re-sync!
        const rawGuid = String(raw.guid || '').trim();
        const hasStableGuid = Boolean(rawGuid) && !/^https?:\/\//i.test(rawGuid) && !rawGuid.includes('apikey=');
        const fallbackKey = hasStableGuid
          ? rawGuid
          : `${sourceStr.toLowerCase()}|${normalizeTitleKey(title)}|${sizeBytes}`;
        if (!fallbackKey) continue;
        infoHash = `ext:${crypto.createHash('sha1').update(fallbackKey).digest('hex')}`;
      }

      const imdbId = normalizeImdbId(raw.imdbId);
      const year = raw.year && Number.isFinite(Number(raw.year)) ? Number(raw.year) : parsed.year;
      const quality = String(raw.quality || parsed.quality || '').trim();
      const hdr = String(raw.hdr || parsed.hdr || '').trim();
      const codec = String(raw.codec || parsed.codec || '').trim();

      let imdbRating = raw.imdbRating != null && Number.isFinite(Number(raw.imdbRating)) && Number(raw.imdbRating) > 0
        ? Number(Number(raw.imdbRating).toFixed(1))
        : null;
      let imdbVotes = Math.max(0, Math.floor(Number(raw.imdbVotes ?? 0) || 0));

      if (imdbId) {
        const localImdb = lookupImdb.get(imdbId) as { rating: number; votes: number } | undefined;
        if (localImdb) {
          imdbRating = Number(localImdb.rating.toFixed(1));
          imdbVotes = Math.max(imdbVotes, localImdb.votes);
        }
      }

      const magnetUrl = isValidTorrentHash(infoHash)
        ? buildCanonicalMagnet(infoHash, title)
        : String(raw.magnetUrl || '').trim().startsWith('magnet:')
        ? String(raw.magnetUrl || '').trim().split('&tr=')[0]
        : '';
      // SEC-6: never persist API keys (e.g. Prowlarr's ?apikey=) — rows are synced to peers and returned to agents.
      const torrentUrl = /^https?:\/\//i.test(String(raw.torrentUrl || '').trim())
        ? redactSecretUrl(String(raw.torrentUrl || '').trim())
        : '';
      if (!magnetUrl && !torrentUrl) continue;

      stmt.run(
        infoHash,
        title,
        parsed.cleanTitle,
        parsed.cleanTitleNorm,
        parsed.category,
        imdbId,
        raw.tmdbId && Number.isFinite(Number(raw.tmdbId)) ? Number(raw.tmdbId) : null,
        year,
        quality,
        hdr,
        codec,
        sizeBytes,
        seeders,
        leechers,
        sourceStr,
        magnetUrl,
        torrentUrl,
        String(raw.posterUrl || ''),
        imdbRating,
        imdbVotes,
        raw.seasonNum ?? parsed.seasonNum,
        raw.episodeNum ?? parsed.episodeNum,
        Math.max(0, Math.floor(Number(raw.publishedAt ?? 0) || 0)),
        raw.indexedAt && Number.isFinite(Number(raw.indexedAt)) && Number(raw.indexedAt) > 0
          ? Math.floor(Number(raw.indexedAt))
          : now
      );
      upserted++;
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }

  return { upserted, skippedAdult };
}

export function harvestProwlarrReleases(releases: any[], categoryHint?: string): number {
  if (!Array.isArray(releases) || releases.length === 0) return 0;
  if (String(categoryHint || '').toLowerCase() === 'adult') return 0;
  try {
    const batch: IndexedTorrentInput[] = [];
    for (const r of releases) {
      const cats = Array.isArray(r?.categories) ? r.categories : [];
      const isAdultCat = cats.some((c: any) => {
        const id = typeof c === 'number' ? c : Number(c?.id ?? 0);
        return Number.isFinite(id) && id >= 6000 && id < 7000;
      });
      if (isAdultCat) continue;
      if (!r?.title || (!r.magnetUrl && !r.downloadUrl)) continue;
      batch.push({
        infoHash: r.infoHash || '',
        guid: r.guid || r.title,
        title: String(r.title),
        category: categoryHint,
        imdbId: r.imdbId ? normalizeImdbId(r.imdbId) : '',
        tmdbId: r.tmdbId ? Number(r.tmdbId) : null,
        sizeBytes: Number(r.size ?? 0) || 0,
        seeders: Number(r.seeders ?? 0) || 0,
        leechers: Number(r.leechers ?? 0) || 0,
        source: `prowlarr:${String(r.indexer || 'indexer').slice(0, 40)}`,
        magnetUrl: String(r.magnetUrl || ''),
        torrentUrl: redactSecretUrl(String(r.downloadUrl || '')),
        publishedAt: r.publishDate ? Date.parse(String(r.publishDate)) || 0 : 0,
      });
    }
    if (batch.length === 0) return 0;
    return upsertIndexedTorrents(batch).upserted;
  } catch {
    return 0;
  }
}

async function fetchJsonSimple(url: string, fetchFn: typeof fetch = fetch, timeoutMs = 12000): Promise<any> {
  const resp = await fetchFn(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} on ${url}`);
  return resp.json();
}

async function fetchTextSimple(url: string, fetchFn: typeof fetch = fetch, timeoutMs = 12000): Promise<string> {
  const resp = await fetchFn(url, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} on ${url}`);
  return resp.text();
}

function unescapeXmlSimple(s: string): string {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .trim();
}

function extractXmlTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? unescapeXmlSimple(m[1]) : '';
}

function extractTorznabAttr(block: string, name: string): string {
  const m = block.match(new RegExp(`<(?:torznab:)?attr[^>]+name=["']${name}["'][^>]+value=["']([^"']*)["']`, 'i'));
  return m ? unescapeXmlSimple(m[1]) : '';
}

function parseGenericRssItems(xml: string, sourceId: string, catHint?: IndexedCategory): IndexedTorrentInput[] {
  const out: IndexedTorrentInput[] = [];
  const itemMatches = Array.from(xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi));
  for (const m of itemMatches.slice(0, 100)) {
    const block = m[1];
    const title = extractXmlTag(block, 'title');
    if (!title || isAdultReleaseTitle(title)) continue;
    const link = extractXmlTag(block, 'link');
    const encMatch = block.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]*>/i);
    const encUrl = encMatch ? unescapeXmlSimple(encMatch[1]) : '';
    const magnetAttr = extractTorznabAttr(block, 'magneturl');
    const magnetInBlock = block.match(/(magnet:\?xt=urn:btih:[a-zA-Z0-9]{32,40}[^"'\s<]*)/i)?.[1] || '';
    const magnetUrl = magnetAttr || (link.startsWith('magnet:') ? link : '') || (encUrl.startsWith('magnet:') ? encUrl : '') || unescapeXmlSimple(magnetInBlock);
    const torrentUrl = !encUrl.startsWith('magnet:') && encUrl ? encUrl : !link.startsWith('magnet:') && link.endsWith('.torrent') ? link : '';
    const infoHash =
      extractTorznabAttr(block, 'infohash') ||
      magnetUrl.match(/btih:([0-9a-fA-F]{40})/i)?.[1] ||
      '';
    if (!magnetUrl && !torrentUrl && !infoHash) continue;
    const sizeBytes = Number(extractTorznabAttr(block, 'size') || extractXmlTag(block, 'size') || 0) || 0;
    const seeders = Number(extractTorznabAttr(block, 'seeders') || 0) || 0;
    const peers = Number(extractTorznabAttr(block, 'peers') || 0) || 0;
    const pubDate = extractXmlTag(block, 'pubDate');
    out.push({
      infoHash: infoHash.toLowerCase(),
      guid: extractXmlTag(block, 'guid') || `${sourceId}:${infoHash || title}`,
      title,
      category: catHint,
      sizeBytes,
      seeders,
      leechers: Math.max(0, peers - seeders),
      source: `custom:${sourceId}`,
      magnetUrl,
      torrentUrl,
      publishedAt: pubDate ? Date.parse(pubDate) || 0 : 0,
    });
  }
  return out;
}

// ============================================================
// USER-CONFIGURED CUSTOM SOURCE ADAPTERS (Zero Hardcoded Domains!)
// A source's baseUrl is only checked literally when it is saved, so every fetch goes through safeFetch
// (resolved-address check, redirects re-validated, byte cap) unless a test passes its own fetchFn (SEC-14).
// ============================================================

export async function syncMovieJsonSource(
  src: CustomSource,
  opts: { pages?: number; deep?: boolean; fetchFn?: typeof fetch } = {}
): Promise<{ source: string; upserted: number; pagesFetched: number }> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const pages = Math.max(1, Math.min(40, opts.pages ?? (opts.deep ? 24 : 8)));
  const sorts = opts.deep ? ['seeds', 'rating'] : ['seeds'];
  const batch: IndexedTorrentInput[] = [];
  let pagesFetched = 0;
  const base = src.baseUrl.replace(/\/+$/, '');

  for (const sortBy of sorts) {
    const perSort = opts.deep ? Math.ceil(pages / sorts.length) : pages;
    for (let start = 1; start <= perSort; start += 4) {
      const chunk = Array.from({ length: Math.min(4, perSort - start + 1) }, (_, i) => start + i);
      const results = await Promise.all(
        chunk.map((page) =>
          fetchJsonSimple(`${base}/api/v2/list_movies.json?limit=50&page=${page}&sort_by=${sortBy}`, fetchFn, 12000).catch(
            () => null
          )
        )
      );
      for (const data of results) {
        const movies: any[] = data?.data?.movies ?? [];
        if (movies.length > 0) pagesFetched++;
        for (const m of movies) {
          const imdbId = normalizeImdbId(m.imdb_code);
          const poster = String(m.medium_cover_image || m.large_cover_image || '');
          const year = Number(m.year) || null;
          const rating = Number(m.rating) > 0 ? Number(m.rating) : null;
          for (const tor of m.torrents ?? []) {
            if (!tor.hash) continue;
            const quality = String(tor.quality || '').trim();
            const typeTag = String(tor.type || 'WEB').toUpperCase();
            const title = `${m.title_long || m.title} [${quality}] [${typeTag}]`;
            batch.push({
              infoHash: String(tor.hash).toLowerCase(),
              title,
              category: 'movie',
              imdbId,
              year,
              quality: quality === '2160p' ? '2160p' : quality === '1080p' ? '1080p' : quality === '720p' ? '720p' : quality,
              codec: String(tor.video_codec || '').toLowerCase().includes('265') ? 'x265' : 'x264',
              sizeBytes: Number(tor.size_bytes ?? 0) || 0,
              seeders: Number(tor.seeds ?? 0) || 0,
              leechers: Number(tor.peers ?? 0) || 0,
              source: `custom:${src.id}`,
              posterUrl: poster,
              imdbRating: rating,
              publishedAt: tor.date_uploaded_unix ? Number(tor.date_uploaded_unix) * 1000 : 0,
            });
          }
        }
      }
    }
  }

  const { upserted } = upsertIndexedTorrents(batch);
  return { source: `custom:${src.id}`, upserted, pagesFetched };
}

export async function syncTvJsonSource(
  src: CustomSource,
  opts: { pages?: number; deep?: boolean; fetchFn?: typeof fetch } = {}
): Promise<{ source: string; upserted: number; pagesFetched: number }> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const pages = Math.max(1, Math.min(24, opts.pages ?? (opts.deep ? 16 : 6)));
  const batch: IndexedTorrentInput[] = [];
  let pagesFetched = 0;
  const base = src.baseUrl.replace(/\/+$/, '');

  for (let start = 1; start <= pages; start += 4) {
    const chunk = Array.from({ length: Math.min(4, pages - start + 1) }, (_, i) => start + i);
    const results = await Promise.all(
      chunk.map((page) => fetchJsonSimple(`${base}/api/get-torrents?limit=100&page=${page}`, fetchFn, 12000).catch(() => null))
    );
    for (const data of results) {
      const torrents: any[] = data?.torrents ?? [];
      if (torrents.length > 0) pagesFetched++;
      for (const x of torrents) {
        if (!x.hash) continue;
        const title = String(x.title || x.filename || '').trim();
        if (!title) continue;
        batch.push({
          infoHash: String(x.hash).toLowerCase(),
          title,
          category: 'tv',
          imdbId: normalizeImdbId(x.imdb_id),
          sizeBytes: Number(x.size_bytes ?? 0) || 0,
          seeders: Number(x.seeds ?? 0) || 0,
          leechers: Number(x.peers ?? 0) || 0,
          source: `custom:${src.id}`,
          magnetUrl: String(x.magnet_url || ''),
          seasonNum: Number(x.season) > 0 ? Number(x.season) : null,
          episodeNum: Number(x.episode) > 0 ? Number(x.episode) : null,
          publishedAt: x.date_released_unix ? Number(x.date_released_unix) * 1000 : 0,
        });
      }
    }
  }

  const { upserted } = upsertIndexedTorrents(batch);
  return { source: `custom:${src.id}`, upserted, pagesFetched };
}

export async function queryDhtCsvSource(
  src: CustomSource,
  q: string,
  opts: { size?: number; categoryHint?: IndexedCategory; fetchFn?: typeof fetch } = {}
): Promise<IndexedTorrentInput[]> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const size = Math.max(5, Math.min(100, opts.size ?? 40));
  const base = src.baseUrl.replace(/\/+$/, '');
  const data = await fetchJsonSimple(`${base}/service/search?q=${encodeURIComponent(q)}&size=${size}`, fetchFn, 10000).catch(
    () => null
  );
  const rows: any[] = data?.torrents ?? [];
  const out: IndexedTorrentInput[] = [];
  for (const r of rows) {
    if (!r.infohash || !r.name) continue;
    const title = String(r.name).trim();
    if (isAdultReleaseTitle(title)) continue;
    out.push({
      infoHash: String(r.infohash).toLowerCase(),
      title,
      category: opts.categoryHint,
      sizeBytes: Number(r.size_bytes ?? 0) || 0,
      seeders: Number(r.seeders ?? 0) || 0,
      leechers: Number(r.leechers ?? 0) || 0,
      source: `custom:${src.id}`,
      publishedAt: r.created_unix ? Number(r.created_unix) * 1000 : 0,
    });
  }
  return out;
}

export async function queryDhtSearchSource(
  src: CustomSource,
  q: string,
  opts: { categoryHint?: IndexedCategory; fetchFn?: typeof fetch } = {}
): Promise<IndexedTorrentInput[]> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const base = src.baseUrl.replace(/\/+$/, '');
  const data = await fetchJsonSimple(
    `${base}/api/v1/search?q=${encodeURIComponent(q)}&sort=seeders`,
    fetchFn,
    10000
  ).catch(() => null);
  const rows: any[] = data?.results ?? [];
  const out: IndexedTorrentInput[] = [];
  for (const r of rows.slice(0, 50)) {
    if (!r.infohash || !r.title) continue;
    if (Number(r.category ?? r.cat ?? 0) === 10) continue;
    const title = String(r.title).trim();
    if (isAdultReleaseTitle(title)) continue;
    out.push({
      infoHash: String(r.infohash).toLowerCase(),
      title,
      category: opts.categoryHint,
      sizeBytes: Number(r.size ?? 0) || 0,
      seeders: Number(r.seeders ?? 0) || 0,
      leechers: Number(r.leechers ?? 0) || 0,
      source: `custom:${src.id}`,
      publishedAt: r.createdAt ? Date.parse(String(r.createdAt)) || 0 : 0,
    });
  }
  return out;
}

export async function queryTorznabSource(
  src: CustomSource,
  q: string,
  opts: { categoryHint?: IndexedCategory; fetchFn?: typeof fetch } = {}
): Promise<IndexedTorrentInput[]> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const sep = src.baseUrl.includes('?') ? '&' : '?';
  const qs = new URLSearchParams({ t: 'search', q });
  if (src.apiKey) qs.set('apikey', src.apiKey);
  const xml = await fetchTextSimple(`${src.baseUrl}${sep}${qs.toString()}`, fetchFn, 12000).catch(() => '');
  if (!xml) return [];
  return parseGenericRssItems(xml, src.id, opts.categoryHint);
}

export async function queryRssMagnetSource(
  src: CustomSource,
  q: string,
  opts: { categoryHint?: IndexedCategory; fetchFn?: typeof fetch } = {}
): Promise<IndexedTorrentInput[]> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const url = src.baseUrl.includes('{q}')
    ? src.baseUrl.replace(/\{q\}/gi, encodeURIComponent(q))
    : src.baseUrl;
  const xml = await fetchTextSimple(url, fetchFn, 12000).catch(() => '');
  if (!xml) return [];
  const all = parseGenericRssItems(xml, src.id, opts.categoryHint);
  if (!q || src.baseUrl.includes('{q}')) return all;
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((item) => tokens.every((t) => item.title.toLowerCase().includes(t)));
}

export async function queryMovieJsonSource(
  src: CustomSource,
  q: string,
  opts: { fetchFn?: typeof fetch } = {}
): Promise<IndexedTorrentInput[]> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const base = src.baseUrl.replace(/\/+$/, '');
  const data = await fetchJsonSimple(
    `${base}/api/v2/list_movies.json?limit=25&sort_by=seeds&query_term=${encodeURIComponent(q)}`,
    fetchFn,
    10000
  ).catch(() => null);
  const out: IndexedTorrentInput[] = [];
  for (const m of data?.data?.movies ?? []) {
    const imdbId = normalizeImdbId(m.imdb_code);
    for (const tor of m.torrents ?? []) {
      if (!tor.hash) continue;
      const quality = String(tor.quality || '').trim();
      const title = `${m.title_long || m.title} [${quality}] [${String(tor.type || 'WEB').toUpperCase()}]`;
      out.push({
        infoHash: String(tor.hash).toLowerCase(),
        title,
        category: 'movie',
        imdbId,
        year: Number(m.year) || null,
        sizeBytes: Number(tor.size_bytes ?? 0) || 0,
        seeders: Number(tor.seeds ?? 0) || 0,
        leechers: Number(tor.peers ?? 0) || 0,
        source: `custom:${src.id}`,
        publishedAt: tor.date_uploaded_unix ? Number(tor.date_uploaded_unix) * 1000 : 0,
      });
    }
  }
  return out;
}

export async function queryCustomSourcesLive(
  q: string,
  opts: { size?: number; categoryHint?: IndexedCategory; fetchFn?: typeof fetch } = {}
): Promise<IndexedTorrentInput[]> {
  const enabled = listCustomSources({ includeSecrets: true, enabledOnly: true }).filter((s) => s.adapter !== 'book-mirror-md5');
  if (enabled.length === 0) return [];
  const cat = opts.categoryHint;
  const matching = enabled.filter((s) => !cat || s.category === 'all' || s.category === cat);
  const targets = matching.length > 0 ? matching : enabled;

  const nested = await Promise.all(
    targets.slice(0, 8).map(async (src) => {
      try {
        if (src.adapter === 'dht-csv-api') return await queryDhtCsvSource(src, q, opts);
        if (src.adapter === 'dht-search-api') return await queryDhtSearchSource(src, q, opts);
        if (src.adapter === 'torznab') return await queryTorznabSource(src, q, opts);
        if (src.adapter === 'rss-magnet') return await queryRssMagnetSource(src, q, opts);
        if (src.adapter === 'movie-json-api' && (!cat || cat === 'movie')) return await queryMovieJsonSource(src, q, opts);
        return [];
      } catch {
        return [];
      }
    })
  );
  return nested.flat();
}

export async function syncDhtCsvSource(
  src: CustomSource,
  opts: { deep?: boolean; fetchFn?: typeof fetch } = {}
): Promise<{ source: string; upserted: number; queriesRun: number }> {
  const fetchFn = opts.fetchFn ?? safeFetch;
  const seedQueries: Array<{ q: string; cat?: IndexedCategory }> = [
    { q: '2160p HDR', cat: 'movie' },
    { q: '2160p REMUX', cat: 'movie' },
    { q: '1080p BluRay 2025', cat: 'movie' },
    { q: '1080p WEB-DL 2026', cat: 'movie' },
    { q: 'Complete Season 1080p', cat: 'tv' },
    { q: 'Audiobook M4B', cat: 'audiobook' },
    { q: 'EPUB collection', cat: 'book' },
    { q: 'FLAC album 24bit', cat: 'music' },
    { q: 'GOG PC game', cat: 'game' },
    ...(opts.deep
      ? [
          { q: '2160p DV', cat: 'movie' as IndexedCategory },
          { q: 'Complete Series 1080p', cat: 'tv' as IndexedCategory },
          { q: 'Audiobook Sci-Fi', cat: 'audiobook' as IndexedCategory },
          { q: 'EPUB 2025', cat: 'book' as IndexedCategory },
          { q: 'FLAC 2025', cat: 'music' as IndexedCategory },
        ]
      : []),
  ];

  const batch: IndexedTorrentInput[] = [];
  for (let i = 0; i < seedQueries.length; i += 4) {
    const slice = seedQueries.slice(i, i + 4);
    const res = await Promise.all(
      slice.map((sq) => queryDhtCsvSource(src, sq.q, { size: opts.deep ? 75 : 50, categoryHint: sq.cat, fetchFn }))
    );
    for (const rows of res) batch.push(...rows);
  }

  const { upserted } = upsertIndexedTorrents(batch);
  return { source: `custom:${src.id}`, upserted, queriesRun: seedQueries.length };
}

export async function testCustomSourceConnection(
  id: string
): Promise<{ ok: boolean; latencyMs: number; sampleCount: number; message: string }> {
  const src = getCustomSourceById(id);
  if (!src) throw new Error('Custom source not found');
  const t0 = Date.now();
  try {
    if (src.adapter === 'book-mirror-md5') {
      const url = `${src.baseUrl.replace(/\/+$/, '')}/index.php?req=dune&res=25&columns%5B%5D=t`;
      validateDownloadUrl(url, { allowLocalProwlarr: false });
      const html = await fetchTextSimple(url, fetch, 10000);
      const hits = (html.match(/ads\.php\?md5=[0-9a-fA-F]{32}/gi) || []).length;
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: hits, message: `Reachable (${hits} sample book hits)` };
    }
    if (src.adapter === 'movie-json-api') {
      const rows = await queryMovieJsonSource(src, 'matrix');
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: rows.length, message: `Reachable (${rows.length} sample releases)` };
    }
    if (src.adapter === 'tv-json-api') {
      const data = await fetchJsonSimple(`${src.baseUrl.replace(/\/+$/, '')}/api/get-torrents?limit=10&page=1`, fetch, 10000);
      const count = Array.isArray(data?.torrents) ? data.torrents.length : 0;
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: count, message: `Reachable (${count} recent TV items)` };
    }
    if (src.adapter === 'dht-csv-api') {
      const rows = await queryDhtCsvSource(src, '1080p', { size: 10 });
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: rows.length, message: `Reachable (${rows.length} sample hits)` };
    }
    if (src.adapter === 'dht-search-api') {
      const rows = await queryDhtSearchSource(src, '1080p');
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: rows.length, message: `Reachable (${rows.length} sample hits)` };
    }
    if (src.adapter === 'torznab') {
      const rows = await queryTorznabSource(src, '2026');
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: rows.length, message: `Torznab OK (${rows.length} sample items)` };
    }
    if (src.adapter === 'rss-magnet') {
      const rows = await queryRssMagnetSource(src, '');
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: rows.length, message: `RSS OK (${rows.length} feed items)` };
    }
    if (src.adapter === 'audiobook-html') {
      const html = await fetchTextSimple(`${src.baseUrl.replace(/\/+$/, '')}/`, fetch, 10000);
      const hits = (html.match(/\/abss\//gi) || []).length;
      return { ok: true, latencyMs: Date.now() - t0, sampleCount: hits, message: `Reachable (${hits} audiobook listings)` };
    }
    return { ok: false, latencyMs: Date.now() - t0, sampleCount: 0, message: 'Unsupported adapter' };
  } catch (err: any) {
    return { ok: false, latencyMs: Date.now() - t0, sampleCount: 0, message: String(err?.message || err) };
  }
}

export async function syncArchiveCatalog(opts: { deep?: boolean; fetchFn?: typeof fetch } = {}): Promise<{
  source: 'archive';
  upserted: number;
}> {
  const fetchFn = opts.fetchFn ?? fetch;
  const rowsPerBucket = opts.deep ? 90 : 45;
  const buckets: Array<{ q: string; cat: IndexedCategory; tag: string }> = [
    { q: 'collection:(feature_films OR prelinger) AND format:"Archive BitTorrent"', cat: 'movie', tag: '[Archive.org]' },
    { q: 'collection:librivoxaudio AND format:"Archive BitTorrent"', cat: 'audiobook', tag: '[LibriVox · Archive.org]' },
    { q: 'collection:etree AND format:"Flac" AND format:"Archive BitTorrent"', cat: 'music', tag: '[FLAC · Archive.org]' },
    { q: 'collection:netlabels AND format:"Archive BitTorrent"', cat: 'music', tag: '[Netlabel · Archive.org]' },
    {
      q: 'mediatype:texts AND format:"EPUB" AND format:"Archive BitTorrent" AND NOT collection:(inlibrary OR printdisabled OR lending)',
      cat: 'book',
      tag: '[EPUB · Archive.org]',
    },
    {
      q: 'collection:(softwarelibrary_msdos_games OR classicpcgames) AND format:"Archive BitTorrent"',
      cat: 'game',
      tag: '[Classic PC · Archive.org]',
    },
  ];

  const batch: IndexedTorrentInput[] = [];
  await Promise.all(
    buckets.map(async (b) => {
      const qs = new URLSearchParams();
      qs.set('q', b.q);
      for (const f of ['identifier', 'title', 'btih', 'item_size', 'publicdate', 'downloads', 'creator']) qs.append('fl[]', f);
      qs.append('sort[]', 'downloads desc');
      qs.set('rows', String(rowsPerBucket));
      qs.set('output', 'json');
      const data = await fetchJsonSimple(`https://archive.org/advancedsearch.php?${qs.toString()}`, fetchFn, 14000).catch(
        () => null
      );
      for (const d of data?.response?.docs ?? []) {
        const id = String(d.identifier || '').trim();
        if (!id) continue;
        const rawTitle = Array.isArray(d.title) ? d.title[0] : d.title;
        const rawCreator = Array.isArray(d.creator) ? d.creator[0] : d.creator;
        const rawBtih = Array.isArray(d.btih) ? d.btih[0] : d.btih;
        const titleStr = String(rawTitle || id).trim();
        const fullTitle =
          rawCreator && !titleStr.toLowerCase().includes(String(rawCreator).toLowerCase().slice(0, 12))
            ? `${titleStr} - ${String(rawCreator).trim()} ${b.tag}`
            : `${titleStr} ${b.tag}`;
        const downloads = Number(d.downloads ?? 0) || 0;
        const estSeeds = Math.max(8, Math.min(250, Math.round(Math.log10(downloads + 10) * 28)));
        batch.push({
          infoHash: String(rawBtih || '').toLowerCase(),
          guid: `archive:${id}`,
          title: fullTitle,
          category: b.cat,
          sizeBytes: Number(d.item_size ?? 0) || 0,
          seeders: estSeeds,
          leechers: 2,
          source: 'archive',
          torrentUrl: `https://archive.org/download/${encodeURIComponent(id)}/${encodeURIComponent(id)}_archive.torrent`,
          posterUrl: `https://archive.org/services/img/${encodeURIComponent(id)}`,
          publishedAt: d.publicdate ? Date.parse(String(d.publicdate)) || 0 : 0,
        });
      }
    })
  );

  const { upserted } = upsertIndexedTorrents(batch);
  return { source: 'archive', upserted };
}

let indexSyncRunning = false;

export async function syncTorrentIndex(opts: {
  sources?: TorrentSyncSource[];
  deep?: boolean;
  fetchFn?: typeof fetch;
} = {}): Promise<{
  ok: boolean;
  alreadyRunning?: boolean;
  results: Array<{ source: string; upserted: number; error?: string }>;
  stats: TorrentIndexStats;
}> {
  if (indexSyncRunning) {
    return { ok: true, alreadyRunning: true, results: [], stats: getTorrentIndexStats() };
  }
  indexSyncRunning = true;
  const customSources = listCustomSources({ includeSecrets: true, enabledOnly: true }).filter(
    (s) => s.adapter !== 'book-mirror-md5' && s.adapter !== 'audiobook-html'
  );
  const wanted: string[] =
    opts.sources && opts.sources.length > 0
      ? opts.sources
      : ['archive', ...customSources.map((s) => `custom:${s.id}`)];
  const results: Array<{ source: string; upserted: number; error?: string }> = [];

  try {
    const tasks = wanted.map(async (srcKey) => {
      try {
        if (srcKey === 'archive') {
          const r = await syncArchiveCatalog({ deep: opts.deep, fetchFn: opts.fetchFn });
          return { source: 'archive', upserted: r.upserted };
        }
        const customId = srcKey.startsWith('custom:') ? srcKey.slice('custom:'.length) : srcKey;
        const cs = customSources.find((x) => x.id === customId);
        if (!cs) return { source: srcKey, upserted: 0 };
        if (cs.adapter === 'movie-json-api') {
          const r = await syncMovieJsonSource(cs, { deep: opts.deep, fetchFn: opts.fetchFn });
          return { source: r.source, upserted: r.upserted };
        }
        if (cs.adapter === 'tv-json-api') {
          const r = await syncTvJsonSource(cs, { deep: opts.deep, fetchFn: opts.fetchFn });
          return { source: r.source, upserted: r.upserted };
        }
        if (cs.adapter === 'dht-csv-api') {
          const r = await syncDhtCsvSource(cs, { deep: opts.deep, fetchFn: opts.fetchFn });
          return { source: r.source, upserted: r.upserted };
        }
        if (cs.adapter === 'dht-search-api') {
          const rows = await queryDhtSearchSource(cs, '2026', { fetchFn: opts.fetchFn });
          const { upserted } = upsertIndexedTorrents(rows);
          return { source: `custom:${cs.id}`, upserted };
        }
        if (cs.adapter === 'torznab') {
          const rows = await queryTorznabSource(cs, '2026', { fetchFn: opts.fetchFn });
          const { upserted } = upsertIndexedTorrents(rows);
          return { source: `custom:${cs.id}`, upserted };
        }
        if (cs.adapter === 'rss-magnet') {
          const rows = await queryRssMagnetSource(cs, '', { fetchFn: opts.fetchFn });
          const { upserted } = upsertIndexedTorrents(rows);
          return { source: `custom:${cs.id}`, upserted };
        }
        return { source: srcKey, upserted: 0 };
      } catch (err: any) {
        return { source: srcKey, upserted: 0, error: String(err?.message || err) };
      }
    });
    results.push(...(await Promise.all(tasks)));

    // Clean any legacy duplicates, fake-seeder malware rows, and propagate IMDb ratings across matching titles
    cleanupTorrentIndexQuality();

    try {
      getDb()
        .prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('torrent_index_last_sync_at', ?)`)
        .run(String(Date.now()));
    } catch {}

    const stats = getTorrentIndexStats();
    emitHubEvent('status', { action: 'torrent_index_sync', total: stats.total });
    return { ok: true, results, stats };
  } finally {
    indexSyncRunning = false;
  }
}

export function getTorrentIndexStats(): TorrentIndexStats {
  const db = getDb();
  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN category = 'movie' THEN 1 ELSE 0 END) AS movies,
         SUM(CASE WHEN category = 'tv' THEN 1 ELSE 0 END) AS tv,
         SUM(CASE WHEN category = 'book' THEN 1 ELSE 0 END) AS books,
         SUM(CASE WHEN category = 'audiobook' THEN 1 ELSE 0 END) AS audiobooks,
         SUM(CASE WHEN category = 'music' THEN 1 ELSE 0 END) AS music,
         SUM(CASE WHEN category = 'game' THEN 1 ELSE 0 END) AS games,
         SUM(CASE WHEN category = 'other' THEN 1 ELSE 0 END) AS other,
         SUM(CASE WHEN quality IN ('2160p', '4K REMUX') THEN 1 ELSE 0 END) AS fourKCount,
         SUM(CASE WHEN imdb_id != '' THEN 1 ELSE 0 END) AS withImdbCount
       FROM torrent_index`
    )
    .get() as any;

  const sources = db
    .prepare(
      `SELECT source, COUNT(*) AS count, MAX(seeders) AS maxSeeders
       FROM torrent_index
       GROUP BY source
       ORDER BY count DESC
       LIMIT 25`
    )
    .all() as Array<{ source: string; count: number; maxSeeders: number }>;

  const kvRow = db.prepare(`SELECT value FROM kv_meta WHERE key = 'torrent_index_last_sync_at'`).get() as
    | { value?: string }
    | undefined;

  return {
    total: Number(totals?.total ?? 0),
    movies: Number(totals?.movies ?? 0),
    tv: Number(totals?.tv ?? 0),
    books: Number(totals?.books ?? 0),
    audiobooks: Number(totals?.audiobooks ?? 0),
    music: Number(totals?.music ?? 0),
    games: Number(totals?.games ?? 0),
    other: Number(totals?.other ?? 0),
    fourKCount: Number(totals?.fourKCount ?? 0),
    withImdbCount: Number(totals?.withImdbCount ?? 0),
    lastSyncedAt: Number(kvRow?.value ?? 0),
    syncRunning: indexSyncRunning,
    sources: sources.map((s) => ({
      source: String(s.source),
      count: Number(s.count ?? 0),
      maxSeeders: Number(s.maxSeeders ?? 0),
    })),
  };
}

function buildFtsQuery(raw: string): string {
  const tokens = String(raw || '')
    .replace(/[^a-zA-Z0-9\u00C0-\u024F]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 10);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}

function hydrateIndexRow(r: any, enrichMagnet = true): IndexedTorrentRow {
  const rawMagnet = String(r.magnet_url || '');
  const magnetUrl = enrichMagnet && rawMagnet.startsWith('magnet:') ? enrichMagnetWithTrackers(rawMagnet) : rawMagnet;
  return {
    id: Number(r.id),
    infoHash: String(r.info_hash),
    title: String(r.title),
    cleanTitle: String(r.clean_title),
    category: (r.category || 'other') as IndexedCategory,
    imdbId: String(r.imdb_id || ''),
    tmdbId: r.tmdb_id != null ? Number(r.tmdb_id) : null,
    year: r.year != null ? Number(r.year) : null,
    quality: String(r.quality || ''),
    hdr: String(r.hdr || ''),
    codec: String(r.codec || ''),
    sizeBytes: Number(r.size_bytes ?? 0),
    sizeHuman: formatBytes(Number(r.size_bytes ?? 0)),
    seeders: Number(r.seeders ?? 0),
    leechers: Number(r.leechers ?? 0),
    source: String(r.source || ''),
    magnetUrl,
    torrentUrl: redactSecretUrl(String(r.torrent_url || '')),
    posterUrl: String(r.poster_url || ''),
    imdbRating: r.imdb_rating != null ? Number(r.imdb_rating) : null,
    imdbVotes: Number(r.imdb_votes ?? 0),
    seasonNum: r.season_num != null ? Number(r.season_num) : null,
    episodeNum: r.episode_num != null ? Number(r.episode_num) : null,
    publishedAt: Number(r.published_at ?? 0),
    indexedAt: Number(r.indexed_at ?? 0),
  };
}

export async function searchTorrentIndex(params: TorrentIndexSearchParams = {}): Promise<{
  items: IndexedTorrentRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  liveAdded: number;
}> {
  const q = String(params.q || '').trim();
  let liveAdded = 0;

  // Optional live hybrid query against enabled user-configured custom sources -> immediately persists into local SQLite index!
  if (params.live && q.length >= 2) {
    const catHint = normalizeCategoryHint(params.category) ?? undefined;
    const liveRows = await queryCustomSourcesLive(q, { size: 40, categoryHint: catHint, fetchFn: params.fetchFn }).catch(
      () => []
    );
    if (liveRows.length > 0) {
      liveAdded = upsertIndexedTorrents(liveRows).upserted;
    }
  }

  const db = getDb();
  const page = Math.max(1, Math.floor(Number(params.page ?? 1) || 1));
  const pageSize = Math.max(10, Math.min(100, Math.floor(Number(params.pageSize ?? 40) || 40)));
  const offset = (page - 1) * pageSize;

  const where: string[] = [];
  const binds: any[] = [];
  const ftsQuery = buildFtsQuery(q);
  const useFts = Boolean(ftsQuery);

  if (useFts) {
    where.push(`t.id IN (SELECT rowid FROM torrent_index_fts WHERE torrent_index_fts MATCH ?)`);
    binds.push(ftsQuery);
  }

  const cat = normalizeCategoryHint(params.category);
  if (cat) {
    where.push(`t.category = ?`);
    binds.push(cat);
  }

  const qual = String(params.quality || '').trim().toLowerCase();
  if (qual === '4k' || qual === '2160p') {
    where.push(`t.quality IN ('2160p', '4K REMUX')`);
  } else if (qual === 'hdr') {
    where.push(`t.hdr != ''`);
  } else if (qual === 'remux') {
    where.push(`t.quality IN ('REMUX', '4K REMUX')`);
  } else if (qual === '1080p') {
    where.push(`t.quality = '1080p'`);
  } else if (qual === '720p') {
    where.push(`t.quality = '720p'`);
  } else if (qual === 'flac') {
    where.push(`t.quality = 'FLAC'`);
  } else if (qual === 'epub') {
    where.push(`t.quality IN ('EPUB', 'EBOOK')`);
  } else if (qual === 'm4b') {
    where.push(`t.quality = 'M4B'`);
  }

  if (params.minSeeders && Number(params.minSeeders) > 0) {
    where.push(`t.seeders >= ?`);
    binds.push(Math.floor(Number(params.minSeeders)));
  }

  if (params.minImdb && Number(params.minImdb) > 0) {
    where.push(`COALESCE(t.imdb_rating, ir.rating, 0) >= ?`);
    binds.push(Number(params.minImdb));
  }

  if (params.minYear && Number(params.minYear) > 1900) {
    where.push(`t.year >= ?`);
    binds.push(Math.floor(Number(params.minYear)));
  }

  if (params.maxYear && Number(params.maxYear) > 1900) {
    where.push(`t.year <= ?`);
    binds.push(Math.floor(Number(params.maxYear)));
  }

  const src = String(params.source || '').trim();
  if (src && src !== 'all') {
    if (src === 'prowlarr') {
      where.push(`t.source LIKE 'prowlarr:%'`);
    } else {
      where.push(`t.source = ?`);
      binds.push(src);
    }
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const sort = params.sort || (useFts ? 'seeders' : 'seeders');

  const orderBy =
    sort === 'imdb'
      ? `COALESCE(t.imdb_rating, ir.rating, 0) DESC, t.seeders DESC, t.year DESC`
      : sort === 'newest'
      ? `COALESCE(t.year, 0) DESC, t.published_at DESC, t.seeders DESC`
      : sort === 'size_desc'
      ? `t.size_bytes DESC, t.seeders DESC`
      : sort === 'size_asc'
      ? `CASE WHEN t.size_bytes > 0 THEN 0 ELSE 1 END ASC, t.size_bytes ASC, t.seeders DESC`
      : sort === 'quality'
      ? `CASE t.quality WHEN '4K REMUX' THEN 6 WHEN '2160p' THEN 5 WHEN 'REMUX' THEN 4 WHEN '1080p' THEN 3 WHEN 'FLAC' THEN 3 WHEN 'M4B' THEN 3 WHEN 'EPUB' THEN 3 WHEN '720p' THEN 2 ELSE 1 END DESC, (t.hdr != '') DESC, t.seeders DESC`
      : `t.seeders DESC, COALESCE(t.imdb_rating, ir.rating, 0) DESC, t.indexed_at DESC`;

  const countRow = db
    .prepare(
      `SELECT COUNT(*) AS c
       FROM torrent_index t
       LEFT JOIN imdb_ratings ir ON ir.imdb_id = t.imdb_id
       ${whereSql}`
    )
    .get(...binds) as { c: number };
  const total = Number(countRow?.c ?? 0);

  const rows = db
    .prepare(
      `SELECT t.*, COALESCE(t.imdb_rating, ir.rating) AS eff_imdb_rating, MAX(t.imdb_votes, COALESCE(ir.votes, 0)) AS eff_imdb_votes
       FROM torrent_index t
       LEFT JOIN imdb_ratings ir ON ir.imdb_id = t.imdb_id
       ${whereSql}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`
    )
    .all(...binds, pageSize, offset) as any[];

  const items = rows.map((r) =>
    hydrateIndexRow(
      {
        ...r,
        imdb_rating: r.eff_imdb_rating ?? r.imdb_rating,
        imdb_votes: r.eff_imdb_votes ?? r.imdb_votes,
      },
      true
    )
  );

  return {
    items,
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    liveAdded,
  };
}

export interface LocalTorrentMatch {
  matched: boolean;
  count: number;
  best: IndexedTorrentRow | null;
}

export function findBestIndexedTorrent(query: {
  title: string;
  year?: string | number | null;
  imdbId?: string | null;
  tmdbId?: number | null;
  mediaType?: string;
  author?: string;
}): LocalTorrentMatch {
  const db = getDb();
  const imdbId = normalizeImdbId(query.imdbId);
  const tmdbId = query.tmdbId && Number.isFinite(Number(query.tmdbId)) ? Number(query.tmdbId) : null;
  const cat = normalizeCategoryHint(query.mediaType);
  const yearNum = query.year ? parseInt(String(query.year).slice(0, 4), 10) : NaN;
  const hasYear = Number.isFinite(yearNum) && yearNum >= 1915 && yearNum <= 2030;
  const titleNorm = normalizeTitleKey(query.title);
  const authorTokens = normalizeTitleKey(query.author || '')
    .split(' ')
    .filter((w) => w.length >= 3);

  let rows: any[] = [];

  // 1. Exact IMDb ID match (highest confidence, 0ms index lookup)
  if (imdbId) {
    rows = db
      .prepare(`SELECT * FROM torrent_index WHERE imdb_id = ? ORDER BY seeders DESC LIMIT 40`)
      .all(imdbId) as any[];
  }

  // 2. Exact TMDB ID match
  if (rows.length === 0 && tmdbId) {
    rows = db
      .prepare(`SELECT * FROM torrent_index WHERE tmdb_id = ? ORDER BY seeders DESC LIMIT 40`)
      .all(tmdbId) as any[];
  }

  // 3. Exact normalized clean_title match (with category & year guard)
  if (rows.length === 0 && titleNorm.length >= 2) {
    const catSql =
      cat === 'book' || cat === 'audiobook'
        ? `AND category IN ('book', 'audiobook', 'other')`
        : cat
        ? `AND category IN (?, 'other')`
        : '';
    const catBinds = cat && cat !== 'book' && cat !== 'audiobook' ? [cat] : [];
    const exact = db
      .prepare(
        `SELECT * FROM torrent_index
         WHERE clean_title_norm = ? ${catSql}
         ORDER BY seeders DESC
         LIMIT 40`
      )
      .all(titleNorm, ...catBinds) as any[];

    rows = exact.filter((r) => {
      if (hasYear && r.year && Math.abs(Number(r.year) - yearNum) > 1) return false;
      return true;
    });
  }

  // 4. FTS5 token fallback (verified so every significant title token is present)
  if (rows.length === 0 && titleNorm.length >= 3) {
    const tokens = titleNorm
      .split(' ')
      .filter((t) => t.length >= 2 && !['the', 'and', 'for', 'with', 'from', 'into'].includes(t))
      .slice(0, 6);
    if (tokens.length > 0) {
      const ftsQ = tokens.map((t) => `"${t}"*`).join(' AND ');
      const cand = db
        .prepare(
          `SELECT t.* FROM torrent_index t
           WHERE t.id IN (SELECT rowid FROM torrent_index_fts WHERE torrent_index_fts MATCH ?)
           ORDER BY t.seeders DESC
           LIMIT 30`
        )
        .all(ftsQ) as any[];

      rows = cand.filter((r) => {
        if (cat === 'movie' && r.category !== 'movie' && r.category !== 'other') return false;
        if (cat === 'tv' && r.category !== 'tv' && r.category !== 'other') return false;
        if ((cat === 'book' || cat === 'audiobook') && !['book', 'audiobook', 'other'].includes(r.category)) return false;
        if (cat === 'music' && r.category !== 'music' && r.category !== 'other') return false;
        if (cat === 'game' && r.category !== 'game' && r.category !== 'other') return false;
        if (hasYear && r.year && Math.abs(Number(r.year) - yearNum) > 1) return false;
        const hay = `${r.clean_title_norm} ${normalizeTitleKey(r.title)}`;
        if (!tokens.every((tk) => hay.includes(tk))) return false;
        if ((cat === 'book' || cat === 'audiobook') && authorTokens.length > 0) {
          const lastAuthor = authorTokens[authorTokens.length - 1];
          if (lastAuthor.length >= 4 && !hay.includes(lastAuthor) && r.clean_title_norm !== titleNorm) {
            return false;
          }
        }
        return true;
      });
    }
  }

  if (rows.length === 0) {
    return { matched: false, count: 0, best: null };
  }

  // Exclude blurry theater CAM/TS/Screener rips for movies/TV so curated lists & availability only surface watchable releases
  const cleanPool =
    cat === 'movie' || cat === 'tv'
      ? rows.filter((r) => !isLowQualityCamTitle(String(r.title || '')))
      : rows;
  if (cleanPool.length === 0) {
    return { matched: false, count: 0, best: null };
  }

  // Pick best release balancing seeder health + quality (4K/HDR/1080p/FLAC/EPUB/M4B)
  const ranked = [...cleanPool].sort((a, b) => {
    const scoreOf = (r: any) => {
      const seeds = Number(r.seeders ?? 0);
      const q = qualityScore(r.quality, r.hdr);
      const seedScore = seeds > 0 ? Math.min(80, Math.log10(seeds + 1) * 32) : -30;
      const camPenalty = isLowQualityCamTitle(String(r.title || '')) ? -200 : 0;
      return q + seedScore + camPenalty;
    };
    return scoreOf(b) - scoreOf(a);
  });

  return {
    matched: true,
    count: cleanPool.length,
    best: hydrateIndexRow(ranked[0], true),
  };
}

/**
 * Returns up to `limit` instant (<5ms) matching releases from the local SQLite FTS5 torrent_index,
 * formatted to merge seamlessly with live Prowlarr releases in CinemaModal & /availability.
 */
export function findLocalReleasesForQuery(opts: {
  q: string;
  cat: string;
  imdbId?: string | null;
  tmdbId?: number | null;
  limit?: number;
}): Array<{
  guid: string;
  title: string;
  indexer: string;
  size: number;
  sizeHuman: string;
  seeders: number;
  leechers: number;
  publishDate: string;
  magnetUrl: string;
  downloadUrl: string;
  fromLocalIndex: true;
}> {
  const db = getDb();
  const limit = Math.max(1, Math.min(60, opts.limit ?? 35));
  const rawQ = String(opts.q || '').trim();
  const parsed = parseReleaseMetadata(rawQ, opts.cat);
  const titleNorm = parsed.cleanTitleNorm || normalizeTitleKey(rawQ);
  const yearNum = parsed.year;
  const cat = normalizeCategoryHint(opts.cat);
  const imdbId = normalizeImdbId(opts.imdbId);
  const tmdbId = opts.tmdbId && Number.isFinite(Number(opts.tmdbId)) ? Number(opts.tmdbId) : null;

  let rows: any[] = [];
  if (imdbId) {
    rows = db.prepare(`SELECT * FROM torrent_index WHERE imdb_id = ? ORDER BY seeders DESC LIMIT 60`).all(imdbId) as any[];
  }
  if (rows.length < 10 && tmdbId) {
    const more = db.prepare(`SELECT * FROM torrent_index WHERE tmdb_id = ? ORDER BY seeders DESC LIMIT 60`).all(tmdbId) as any[];
    rows = [...rows, ...more];
  }
  if (rows.length < 15 && titleNorm.length >= 2) {
    const catSql =
      cat === 'book' || cat === 'audiobook'
        ? `AND category IN ('book', 'audiobook', 'other')`
        : cat
        ? `AND category IN (?, 'other')`
        : '';
    const catBinds = cat && cat !== 'book' && cat !== 'audiobook' ? [cat] : [];
    const exact = db
      .prepare(`SELECT * FROM torrent_index WHERE clean_title_norm = ? ${catSql} ORDER BY seeders DESC LIMIT 60`)
      .all(titleNorm, ...catBinds) as any[];
    rows = [
      ...rows,
      ...exact.filter((r) => !yearNum || !r.year || Math.abs(Number(r.year) - yearNum) <= 1),
    ];
  }
  if (rows.length < 15 && titleNorm.length >= 3) {
    const tokens = titleNorm
      .split(' ')
      .filter((t) => t.length >= 2 && !['the', 'and', 'for', 'with', 'from', 'into'].includes(t))
      .slice(0, 6);
    if (tokens.length > 0) {
      const ftsQ = tokens.map((t) => `"${t}"*`).join(' AND ');
      const cand = db
        .prepare(
          `SELECT t.* FROM torrent_index t
           WHERE t.id IN (SELECT rowid FROM torrent_index_fts WHERE torrent_index_fts MATCH ?)
           ORDER BY t.seeders DESC
           LIMIT 50`
        )
        .all(ftsQ) as any[];
      const filtered = cand.filter((r) => {
        if (cat === 'movie' && r.category !== 'movie' && r.category !== 'other') return false;
        if (cat === 'tv' && r.category !== 'tv' && r.category !== 'other') return false;
        if ((cat === 'book' || cat === 'audiobook') && !['book', 'audiobook', 'other'].includes(r.category)) return false;
        if (cat === 'music' && r.category !== 'music' && r.category !== 'other') return false;
        if (cat === 'game' && r.category !== 'game' && r.category !== 'other') return false;
        if (yearNum && r.year && Math.abs(Number(r.year) - yearNum) > 1) return false;
        const hay = `${r.clean_title_norm} ${normalizeTitleKey(r.title)}`;
        return tokens.every((tk) => hay.includes(tk));
      });
      rows = [...rows, ...filtered];
    }
  }

  // Dedup by infoHash or (title|size) and strip suspicious/adult entries
  const seen = new Set<string>();
  const clean: any[] = [];
  for (const r of rows) {
    const title = String(r.title || '');
    const rCat = (r.category || 'other') as IndexedCategory;
    if (isAdultReleaseTitle(title)) continue;
    if (isSuspiciousFakeTorrent(title, rCat, Number(r.size_bytes ?? 0), Number(r.seeders ?? 0))) continue;
    const key = isValidTorrentHash(String(r.info_hash || ''))
      ? String(r.info_hash).toLowerCase()
      : `${normalizeTitleKey(title)}|${Number(r.size_bytes ?? 0)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(r);
  }

  return clean
    .sort((a, b) => Number(b.seeders ?? 0) - Number(a.seeders ?? 0))
    .slice(0, limit)
    .map((r) => ({
      guid: String(r.info_hash || r.title),
      title: String(r.title),
      indexer: String(r.source || 'local').replace(/^prowlarr:/, ''),
      size: Number(r.size_bytes ?? 0),
      sizeHuman: formatBytes(Number(r.size_bytes ?? 0)),
      seeders: Number(r.seeders ?? 0),
      leechers: Number(r.leechers ?? 0),
      publishDate: r.published_at ? new Date(Number(r.published_at)).toISOString().slice(0, 10) : '',
      magnetUrl: String(r.magnet_url || ''),
      // Rows are redacted on write and scrubbed at start; redact again like every other reader (SEC-6).
      downloadUrl: redactSecretUrl(String(r.torrent_url || '')),
      fromLocalIndex: true as const,
    }));
}

/**
 * Idempotent index hygiene pass:
 * 1. Collapses duplicate (source, LOWER(TRIM(title)), size_bytes) rows (keeping highest seeders / newest)
 * 2. Purges suspicious fake-seeder malware repacks and any adult titles
 * 3. Propagates IMDb IDs & ratings from matched index rows + curated playlists to unmatched rows with same (clean_title_norm, year, category)
 */
export function cleanupTorrentIndexQuality(): {
  removedDuplicates: number;
  removedSuspicious: number;
  imdbEnriched: number;
} {
  const db = getDb();
  let removedDuplicates = 0;
  let removedSuspicious = 0;
  let imdbEnriched = 0;

  try {
    db.exec('BEGIN');
    // 1. Delete exact (source, lower(trim(title)), size_bytes) duplicates keeping best seeders / newest row
    const dupDel = db
      .prepare(
        `DELETE FROM torrent_index
         WHERE id NOT IN (
           SELECT id FROM (
             SELECT id,
                    ROW_NUMBER() OVER (
                      PARTITION BY lower(source), lower(trim(title)), size_bytes
                      ORDER BY seeders DESC, indexed_at DESC, id DESC
                    ) AS rn
             FROM torrent_index
           ) WHERE rn = 1
         )`
      )
      .run();
    removedDuplicates = Number(dupDel.changes ?? 0);

    // 2. Purge existing suspicious fake-seeder malware repacks & adult rows
    const cand = db
      .prepare(
        `SELECT id, title, category, size_bytes, seeders
         FROM torrent_index
         WHERE seeders >= 3000 OR lower(title) LIKE '%xxx%' OR lower(title) LIKE '%erotic%' OR lower(title) LIKE '%porn%'`
      )
      .all() as any[];
    const delById = db.prepare(`DELETE FROM torrent_index WHERE id = ?`);
    for (const r of cand) {
      if (
        isAdultReleaseTitle(r.title) ||
        isSuspiciousFakeTorrent(r.title, (r.category || 'other') as IndexedCategory, Number(r.size_bytes ?? 0), Number(r.seeders ?? 0))
      ) {
        delById.run(r.id);
        removedSuspicious++;
      }
    }

    // 3. Propagate imdb_id + imdb_rating across same (clean_title_norm, year, category) rows across sources
    const prop1 = db
      .prepare(
        `UPDATE torrent_index
         SET imdb_id = (
               SELECT src.imdb_id FROM torrent_index src
               WHERE src.clean_title_norm = torrent_index.clean_title_norm
                 AND src.category = torrent_index.category
                 AND src.imdb_id != ''
                 AND (src.year = torrent_index.year OR src.year IS NULL OR torrent_index.year IS NULL)
               ORDER BY src.imdb_votes DESC, src.seeders DESC
               LIMIT 1
             ),
             imdb_rating = (
               SELECT COALESCE(src.imdb_rating, ir.rating)
               FROM torrent_index src
               LEFT JOIN imdb_ratings ir ON ir.imdb_id = src.imdb_id
               WHERE src.clean_title_norm = torrent_index.clean_title_norm
                 AND src.category = torrent_index.category
                 AND src.imdb_id != ''
                 AND (src.year = torrent_index.year OR src.year IS NULL OR torrent_index.year IS NULL)
               ORDER BY src.imdb_votes DESC, src.seeders DESC
               LIMIT 1
             ),
             imdb_votes = COALESCE((
               SELECT MAX(src.imdb_votes, COALESCE(ir.votes, 0))
               FROM torrent_index src
               LEFT JOIN imdb_ratings ir ON ir.imdb_id = src.imdb_id
               WHERE src.clean_title_norm = torrent_index.clean_title_norm
                 AND src.category = torrent_index.category
                 AND src.imdb_id != ''
                 AND (src.year = torrent_index.year OR src.year IS NULL OR torrent_index.year IS NULL)
               ORDER BY src.imdb_votes DESC, src.seeders DESC
               LIMIT 1
             ), torrent_index.imdb_votes)
         WHERE torrent_index.imdb_id = ''
           AND torrent_index.category IN ('movie', 'tv')
           AND torrent_index.clean_title_norm != ''
           AND EXISTS (
             SELECT 1 FROM torrent_index src
             WHERE src.clean_title_norm = torrent_index.clean_title_norm
               AND src.category = torrent_index.category
               AND src.imdb_id != ''
               AND (src.year = torrent_index.year OR src.year IS NULL OR torrent_index.year IS NULL)
           )`
      )
      .run();
    imdbEnriched += Number(prop1.changes ?? 0);

    // 4. Also enrich missing ratings from curated_playlist_items (which hold verified TMDB/IMDb IDs!)
    const prop2 = db
      .prepare(
        `UPDATE torrent_index
         SET imdb_id = (
               SELECT ci.imdb_id FROM curated_playlist_items ci
               WHERE lower(trim(ci.title)) = torrent_index.clean_title_norm
                 AND ci.imdb_id IS NOT NULL AND ci.imdb_id != ''
                 AND (ci.year = CAST(torrent_index.year AS TEXT) OR ci.year = '' OR torrent_index.year IS NULL)
               LIMIT 1
             ),
             imdb_rating = COALESCE(torrent_index.imdb_rating, (
               SELECT COALESCE(ir.rating, ci.imdb_rating)
               FROM curated_playlist_items ci
               LEFT JOIN imdb_ratings ir ON ir.imdb_id = ci.imdb_id
               WHERE lower(trim(ci.title)) = torrent_index.clean_title_norm
                 AND ci.imdb_id IS NOT NULL AND ci.imdb_id != ''
               LIMIT 1
             ))
         WHERE torrent_index.imdb_id = ''
           AND torrent_index.category IN ('movie', 'tv')
           AND EXISTS (
             SELECT 1 FROM curated_playlist_items ci
             WHERE lower(trim(ci.title)) = torrent_index.clean_title_norm
               AND ci.imdb_id IS NOT NULL AND ci.imdb_id != ''
               AND (ci.year = CAST(torrent_index.year AS TEXT) OR ci.year = '' OR torrent_index.year IS NULL)
           )`
      )
      .run();
    imdbEnriched += Number(prop2.changes ?? 0);

    db.exec('COMMIT');
  } catch {
    try {
      db.exec('ROLLBACK');
    } catch {}
  }
  return { removedDuplicates, removedSuspicious, imdbEnriched };
}

// ============================================================
// PEER-MESH SHARED INDEX DELTA EXPORT & MERGE
// ============================================================

export interface PeerTorrentIndexDeltaRow {
  infoHash: string;
  title: string;
  category: IndexedCategory;
  imdbId: string;
  tmdbId: number | null;
  year: number | null;
  quality: string;
  hdr: string;
  codec: string;
  sizeBytes: number;
  seeders: number;
  leechers: number;
  source: string;
  magnetUrl: string;
  torrentUrl: string;
  posterUrl: string;
  imdbRating: number | null;
  imdbVotes: number;
  seasonNum: number | null;
  episodeNum: number | null;
  publishedAt: number;
  indexedAt: number;
}

export function exportTorrentIndexDelta(opts: {
  since?: number;
  afterId?: number;
  limit?: number;
} = {}): {
  rows: PeerTorrentIndexDeltaRow[];
  hasMore: boolean;
  nextSince: number;
  nextAfterId: number;
  total: number;
  lastSyncedAt: number;
} {
  const db = getDb();
  const since = Math.max(0, Math.floor(Number(opts.since ?? 0) || 0));
  const afterId = Math.max(0, Math.floor(Number(opts.afterId ?? 0) || 0));
  const limit = Math.max(10, Math.min(800, Math.floor(Number(opts.limit ?? 500) || 500)));

  const rawRows = db
    .prepare(
      `SELECT * FROM torrent_index
       WHERE (indexed_at > ? OR (indexed_at = ? AND id > ?))
       ORDER BY indexed_at ASC, id ASC
       LIMIT ?`
    )
    .all(since, since, afterId, limit + 1) as any[];

  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = pageRows[pageRows.length - 1];

  const countRow = db.prepare(`SELECT COUNT(*) AS c FROM torrent_index`).get() as { c: number };
  const kvRow = db.prepare(`SELECT value FROM kv_meta WHERE key = 'torrent_index_last_sync_at'`).get() as
    | { value?: string }
    | undefined;

  return {
    rows: pageRows.map((r) => ({
      infoHash: String(r.info_hash),
      title: String(r.title),
      category: (r.category || 'other') as IndexedCategory,
      imdbId: String(r.imdb_id || ''),
      tmdbId: r.tmdb_id != null ? Number(r.tmdb_id) : null,
      year: r.year != null ? Number(r.year) : null,
      quality: String(r.quality || ''),
      hdr: String(r.hdr || ''),
      codec: String(r.codec || ''),
      sizeBytes: Number(r.size_bytes ?? 0),
      seeders: Number(r.seeders ?? 0),
      leechers: Number(r.leechers ?? 0),
      source: String(r.source || ''),
      magnetUrl: String(r.magnet_url || '').split('&tr=')[0],
      torrentUrl: redactSecretUrl(String(r.torrent_url || '')),
      posterUrl: String(r.poster_url || ''),
      imdbRating: r.imdb_rating != null ? Number(r.imdb_rating) : null,
      imdbVotes: Number(r.imdb_votes ?? 0),
      seasonNum: r.season_num != null ? Number(r.season_num) : null,
      episodeNum: r.episode_num != null ? Number(r.episode_num) : null,
      publishedAt: Number(r.published_at ?? 0),
      indexedAt: Number(r.indexed_at ?? 0),
    })),
    hasMore,
    nextSince: lastRow ? Number(lastRow.indexed_at) : since,
    nextAfterId: lastRow ? Number(lastRow.id) : afterId,
    total: Number(countRow?.c ?? 0),
    lastSyncedAt: Number(kvRow?.value ?? 0),
  };
}

export function mergePeerTorrentIndexRows(
  rows: PeerTorrentIndexDeltaRow[],
  peerLastSyncedAt = 0
): { upserted: number; skippedAdult: number } {
  const inputs: IndexedTorrentInput[] = (Array.isArray(rows) ? rows : []).map((r) => ({
    infoHash: r.infoHash,
    title: r.title,
    category: r.category,
    imdbId: r.imdbId,
    tmdbId: r.tmdbId,
    year: r.year,
    quality: r.quality,
    hdr: r.hdr,
    codec: r.codec,
    sizeBytes: r.sizeBytes,
    seeders: r.seeders,
    leechers: r.leechers,
    source: r.source,
    magnetUrl: r.magnetUrl,
    torrentUrl: r.torrentUrl,
    posterUrl: r.posterUrl,
    imdbRating: r.imdbRating,
    imdbVotes: r.imdbVotes,
    seasonNum: r.seasonNum,
    episodeNum: r.episodeNum,
    publishedAt: r.publishedAt,
    indexedAt: r.indexedAt,
  }));

  const res = upsertIndexedTorrents(inputs);

  if (peerLastSyncedAt > 0) {
    try {
      const db = getDb();
      const cur = db.prepare(`SELECT value FROM kv_meta WHERE key = 'torrent_index_last_sync_at'`).get() as
        | { value?: string }
        | undefined;
      const localTs = Number(cur?.value ?? 0);
      if (peerLastSyncedAt > localTs) {
        db.prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('torrent_index_last_sync_at', ?)`).run(
          String(Math.floor(peerLastSyncedAt))
        );
      }
    } catch {}
  }

  return res;
}

const ADULT_INDEXER_BLOCK_RE = /\b(porn|xxx|3x|jav|hentai|e-?hentai|sukebei|sosulki|rintor|opensharing|u3c3|torrent-?pirat|erotic|adult|nsfw)\b/i;

export async function listSfwProwlarrIndexers(): Promise<Array<{ id: number; name: string }>> {
  const { prowlarrKey } = getVault();
  if (!prowlarrKey) return [];
  const base = (process.env.PROWLARR_URL || 'http://127.0.0.1:9696').replace(/\/+$/, '');
  const raw = await fetchJson(
    `${base}/api/v1/indexer`,
    { headers: { 'X-Api-Key': prowlarrKey } },
    6000,
    0
  ).catch(() => []);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((i: any) => {
      if (!i?.enable) return false;
      const cats = Array.isArray(i.capabilities?.categories) ? i.capabilities.categories : [];
      const hasSfwCat = cats.some((c: any) => {
        const id = Number(c?.id ?? 0);
        return id >= 1000 && (id < 6000 || id >= 7000);
      });
      const text = `${String(i.name || '')} ${String(i.definitionName || '')} ${String(i.description || '')}`;
      return hasSfwCat && !ADULT_INDEXER_BLOCK_RE.test(text);
    })
    .map((i: any) => ({
      id: Number(i.id),
      name: String(i.name || `Indexer ${i.id}`),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
