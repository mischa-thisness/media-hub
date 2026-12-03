import crypto from 'crypto';
import { getDb, getLocalTmdbMap, normalizeTitleKey, upsertPeerTombstone } from './db.js';
import { emitHubEvent } from './events.js';
import { getFederatedTmdbMap } from './peerMesh.js';
import { lookupLocalImdbRating } from './ratings.js';
import { hasSecretQueryParam, redactSecretUrl } from './secretUrl.js';
import { hostMatchesDomain, safeFetch } from './safeFetch.js';
import { validateDownloadUrl } from './torrentClient.js';
import {
  findBestIndexedTorrent,
  isAdultReleaseTitle,
  normalizeImdbId,
  queryCustomSourcesLive,
  upsertIndexedTorrents,
  type IndexedCategory,
} from './torrentIndex.js';
import { enrichMagnetWithTrackers, formatBytes, getMetacriticApiKey, getVault, hasTmdbCredentials, tmdbAuth } from './vault.js';

export type PlaylistMediaType = 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game' | 'mixed';
export type PlaylistSourceType =
  | 'metacritic'
  | 'rottentomatoes'
  | 'mdblist'
  | 'tmdb'
  | 'imdb_local'
  | 'anilist'
  | 'bookmarks'
  | 'goodreads'
  | 'rss'
  | 'csv'
  | 'json'
  | 'text';

export interface CuratedPlaylistSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  sourceType: PlaylistSourceType;
  sourceUrl: string;
  mediaType: PlaylistMediaType;
  badge: string;
  isBuiltin: boolean;
  itemCount: number;
  matchedCount: number;
  lastSyncedAt: number;
  createdAt: number;
}

export interface ParsedPlaylistEntry {
  title: string;
  mediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';
  authorOrCreator?: string;
  year?: string;
  tmdbId?: number | null;
  imdbId?: string;
  posterUrl?: string | null;
  backdropUrl?: string | null;
  overview?: string;
  criticScore?: number | null;
  criticSource?: string;
  imdbRating?: number | null;
  imdbVotes?: number;
  audienceScore?: number | null;
  externalUrl?: string;
}

export interface CuratedPlaylistItemView {
  playlistId: string;
  position: number;
  itemKey: string;
  mediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';
  title: string;
  authorOrCreator: string;
  year: string;
  tmdbId: number | null;
  imdbId: string;
  poster: string | null;
  backdrop: string | null;
  overview: string;
  criticScore: number | null;
  criticSource: string;
  imdbRating: number | null;
  imdbVotes: number;
  audienceScore: number | null;
  externalUrl: string;
  torrentStatus: 'matched' | 'unavailable' | 'unchecked';
  bestSeeders: number;
  bestQuality: string;
  bestSizeBytes: number;
  bestSizeHuman: string;
  bestSource: string;
  bestMagnet: string;
  bestTorrentUrl: string;
  torrentCount: number;
  matchedAt: number;
  localItemId: string | null;
  isRemote: boolean;
  sourceLabel: string | null;
  watched: boolean;
}

interface BuiltinPlaylistDef {
  id: string;
  slug: string;
  name: string;
  description: string;
  sourceType: PlaylistSourceType;
  sourceUrl: string;
  mediaType: PlaylistMediaType;
  badge: string;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TMDB_POSTER = 'https://image.tmdb.org/t/p/w500';

/** fetchFn for a key-free TMDB URL; tmdbAuth adds the credentials, in a header when a read access token is set (SEC-21). */
function fetchTmdb(fetchFn: typeof fetch, url: string, init: RequestInit = {}): Promise<Response> {
  const authed = tmdbAuth(url, init);
  return fetchFn(authed.url, authed.init);
}
const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/w1280';

export const BUILTIN_PLAYLISTS: BuiltinPlaylistDef[] = [
  {
    id: 'builtin:metacritic-movies',
    slug: 'metacritic-movies',
    name: 'Metacritic: Best Acclaimed Movies',
    description: 'Highest Metascore critic-consensus films (2020–2026) cross-matched to seeded 4K/1080p releases.',
    sourceType: 'metacritic',
    sourceUrl: `https://backend.metacritic.com/finder/metacritic/web?sortBy=-metaScore&productType=movies&releaseYearMin=2020&releaseYearMax=2026&limit=36&offset=0`,
    mediaType: 'movie',
    badge: 'Metacritic',
  },
  {
    id: 'builtin:metacritic-tv',
    slug: 'metacritic-tv',
    name: 'Metacritic: Best Acclaimed TV Shows',
    description: 'Highest-scoring prestige TV series ranked by Metacritic critics.',
    sourceType: 'metacritic',
    sourceUrl: `https://backend.metacritic.com/finder/metacritic/web?sortBy=-metaScore&productType=tv&releaseYearMin=2021&releaseYearMax=2026&limit=36&offset=0`,
    mediaType: 'tv',
    badge: 'Metacritic',
  },
  {
    id: 'builtin:rt-movies-home',
    slug: 'rt-movies-home',
    name: 'Rotten Tomatoes: Top Critic Movies at Home',
    description: 'Highest Tomatometer & Popcornmeter movies currently available on digital/home release.',
    sourceType: 'rottentomatoes',
    sourceUrl: 'https://www.rottentomatoes.com/browse/movies_at_home/sort:critic_highest',
    mediaType: 'movie',
    badge: 'Rotten Tomatoes',
  },
  {
    id: 'builtin:mdblist-top-week',
    slug: 'mdblist-top-week',
    name: 'MDBList: Top Watched Movies This Week',
    description: 'Live multi-aggregator weekly chart combining Trakt, IMDb, RT, and Metacritic momentum.',
    sourceType: 'mdblist',
    sourceUrl: 'https://mdblist.com/lists/linaspurinis/top-watched-movies-of-the-week/json',
    mediaType: 'movie',
    badge: 'MDBList',
  },
  {
    id: 'builtin:mdblist-latest-releases',
    slug: 'mdblist-latest-releases',
    name: 'MDBList: Latest Digital & 4K Releases',
    description: 'Newly released home-video & streaming movies ready for immediate download.',
    sourceType: 'mdblist',
    sourceUrl: 'https://mdblist.com/lists/garycrawfordgc/latest-releases/json',
    mediaType: 'movie',
    badge: 'MDBList',
  },
  {
    id: 'builtin:mdblist-latest-tv',
    slug: 'mdblist-latest-tv',
    name: 'MDBList: Latest Prestige TV Shows',
    description: 'Fresh and trending scripted series tracked by MDBList aggregators.',
    sourceType: 'mdblist',
    sourceUrl: 'https://mdblist.com/lists/garycrawfordgc/latest-tv-shows/json',
    mediaType: 'tv',
    badge: 'MDBList',
  },
  {
    id: 'builtin:imdb-top-cinema',
    slug: 'imdb-top-cinema',
    name: 'IMDb Top Rated Cinema (8.0+)',
    description: 'All-time highest-rated movies ranked via your local 450k-row IMDb ratings database & TMDB.',
    sourceType: 'imdb_local',
    sourceUrl: '',
    mediaType: 'movie',
    badge: 'IMDb',
  },
  {
    id: 'builtin:anilist-top',
    slug: 'anilist-top',
    name: 'AniList: Top Rated Anime',
    description: 'Highest community-scored anime series & films live from AniList GraphQL.',
    sourceType: 'anilist',
    sourceUrl: 'https://graphql.anilist.co',
    mediaType: 'tv',
    badge: 'AniList',
  },
  {
    id: 'builtin:bookmarks-critics',
    slug: 'bookmarks-critics',
    name: 'Book Marks (Lit Hub): Best Reviewed Books',
    description: 'The Rotten Tomatoes / Metacritic for Books — aggregated Rave & Positive verdicts from major literary critics.',
    sourceType: 'bookmarks',
    sourceUrl: 'https://bookmarks.reviews/feed/',
    mediaType: 'book',
    badge: 'Book Marks',
  },
  {
    id: 'builtin:goodreads-21st',
    slug: 'goodreads-21st',
    name: 'Goodreads: Best Books of the 21st Century',
    description: 'Reader-voted modern essential books with star ratings, vote counts, and eBook/Audiobook matching.',
    sourceType: 'goodreads',
    sourceUrl: 'https://www.goodreads.com/list/show/7.Best_Books_of_the_21st_Century',
    mediaType: 'book',
    badge: 'Goodreads',
  },
  {
    id: 'builtin:goodreads-scifi',
    slug: 'goodreads-scifi',
    name: 'Goodreads: Best Sci-Fi & Fantasy (Books & Audio)',
    description: 'Top-rated speculative fiction & audiobook favorites from Goodreads.',
    sourceType: 'goodreads',
    sourceUrl: 'https://www.goodreads.com/list/show/19341.Best_Sci_Fi_Fantasy_Books',
    mediaType: 'audiobook',
    badge: 'Goodreads',
  },
  {
    id: 'builtin:metacritic-music',
    slug: 'metacritic-music',
    name: 'Metacritic: Best Acclaimed Albums',
    description: 'Highest critic-consensus albums ranked by Metacritic for lossless FLAC discovery.',
    sourceType: 'metacritic',
    sourceUrl: `https://backend.metacritic.com/finder/metacritic/web?sortBy=-metaScore&productType=music&releaseYearMin=2023&releaseYearMax=2026&limit=36&offset=0`,
    mediaType: 'music',
    badge: 'Metacritic',
  },
  {
    id: 'builtin:metacritic-games',
    slug: 'metacritic-games',
    name: 'Metacritic: Best Acclaimed Games',
    description: 'Universal-acclaim PC & console releases ranked by Metacritic critics.',
    sourceType: 'metacritic',
    sourceUrl: `https://backend.metacritic.com/finder/metacritic/web?sortBy=-metaScore&productType=games&releaseYearMin=2023&releaseYearMax=2026&limit=36&offset=0`,
    mediaType: 'game',
    badge: 'Metacritic',
  },
];

function decodeHtmlEntities(s: string): string {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#8217;|&#x2019;|&rsquo;/gi, "'")
    .replace(/&#8216;|&#x2018;|&lsquo;/gi, "'")
    .replace(/&#8220;|&#x201c;|&ldquo;/gi, '"')
    .replace(/&#8221;|&#x201d;|&rdquo;/gi, '"')
    .replace(/&#8211;|&#x2013;|&ndash;/gi, '–')
    .replace(/&#8212;|&#x2014;|&mdash;/gi, '—')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = parseInt(n, 10);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(s: string): string {
  const unwrapped = String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return decodeHtmlEntities(unwrapped.replace(/<[^>]+>/g, ' '));
}

export function ensureBuiltinPlaylists(): void {
  const db = getDb();
  const now = Date.now();
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO curated_playlists (
      id, slug, name, description, source_type, source_url, media_type, badge, is_builtin, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `);
  // SEC-15: earlier builds stored the Metacritic API key inside the built-in source URLs. Built-in rows are
  // reset to the key-free definition; the key is added only at fetch time (metacriticFetchUrl).
  const scrub = db.prepare(`UPDATE curated_playlists SET source_url = ? WHERE id = ? AND is_builtin = 1 AND source_url <> ?`);
  for (const d of BUILTIN_PLAYLISTS) {
    stmt.run(d.id, d.slug, d.name, d.description, d.sourceType, d.sourceUrl, d.mediaType, d.badge, now);
    scrub.run(d.sourceUrl, d.id, d.sourceUrl);
  }
}

/** True when Metacritic lists can be synced: a key is configured (METACRITIC_API_KEY / metacriticApiKey). */
export function isMetacriticEnabled(): boolean {
  return Boolean(getMetacriticApiKey());
}

/**
 * The URL actually requested for a Metacritic source: the stored key-free URL plus the configured key.
 * Throws when no key is configured, so the feature is off rather than failing upstream (SEC-15).
 */
export function metacriticFetchUrl(storedUrl: string): string {
  const value = String(storedUrl || '');
  if (hasSecretQueryParam(value)) return value; // a user-imported URL that carries its own key
  const key = getMetacriticApiKey();
  if (!key) {
    throw new Error('Metacritic lists are off: set METACRITIC_API_KEY or metacriticApiKey in secrets.json');
  }
  const url = new URL(value);
  url.searchParams.set('apiKey', key);
  return url.toString();
}

// ============================================================
// PURE PARSERS FOR EXTERNAL REVIEWERS, AGGREGATORS & LISTS
// ============================================================

export function parseMdblistJson(data: any, fallbackMediaType: 'movie' | 'tv' = 'movie'): ParsedPlaylistEntry[] {
  const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  const out: ParsedPlaylistEntry[] = [];
  for (const it of list.slice(0, 100)) {
    if (!it || it.adult === 1 || it.adult === true) continue;
    const title = String(it.title || it.name || '').trim();
    if (!title || isAdultReleaseTitle(title)) continue;
    const mtRaw = String(it.mediatype || it.media_type || fallbackMediaType).toLowerCase();
    const mediaType: 'movie' | 'tv' = mtRaw === 'show' || mtRaw === 'tv' || mtRaw === 'series' ? 'tv' : 'movie';
    const year = it.release_year ? String(it.release_year).slice(0, 4) : '';
    const tmdbId = Number(it.id ?? it.tmdb_id) || null;
    const imdbId = normalizeImdbId(it.imdb_id);
    const localImdb = imdbId ? lookupLocalImdbRating(imdbId) : null;
    const score = typeof it.score === 'number' && it.score > 0 ? it.score : null;
    out.push({
      title,
      mediaType,
      year,
      tmdbId,
      imdbId,
      criticScore: score,
      criticSource: score ? `MDBList ${score}` : 'MDBList',
      imdbRating: localImdb?.rating ?? null,
      imdbVotes: localImdb?.votes ?? 0,
      externalUrl: imdbId ? `https://www.imdb.com/title/${imdbId}/` : '',
    });
  }
  return out;
}

export function parseMetacriticFinderJson(
  data: any,
  mediaType: 'movie' | 'tv' | 'music' | 'game'
): ParsedPlaylistEntry[] {
  const items: any[] = data?.data?.items ?? [];
  const out: ParsedPlaylistEntry[] = [];
  for (const it of items.slice(0, 60)) {
    const title = String(it.title || '').trim();
    if (!title || isAdultReleaseTitle(title)) continue;
    const score = Number(it.criticScoreSummary?.score ?? 0);
    if (!Number.isFinite(score) || score <= 0) continue;
    const year = String(it.premiereYear || String(it.releaseDate || '').slice(0, 4) || '');
    const bucket = String(it.image?.bucketPath || '').trim();
    const posterUrl = bucket ? `https://www.metacritic.com/a/img/catalog${bucket}` : null;
    const slugUrl = it.criticScoreSummary?.url ? `https://www.metacritic.com${it.criticScoreSummary.url}` : '';
    const userScore = typeof it.userScore === 'number' && it.userScore > 0 ? Number((it.userScore * 10).toFixed(0)) : null;
    const reviewCnt = Number(it.criticScoreSummary?.reviewCount ?? 0);
    const sentiment = String(it.criticScoreSummary?.sentiment || '').trim();
    const creator =
      mediaType === 'tv' && it.network
        ? String(it.network)
        : Array.isArray(it.genres) && it.genres[0]?.name
        ? String(it.genres[0].name)
        : '';
    out.push({
      title,
      mediaType,
      authorOrCreator: creator,
      year,
      posterUrl,
      overview: String(it.description || '').trim(),
      criticScore: score,
      criticSource: `MC ${score}${reviewCnt > 0 ? ` (${reviewCnt})` : sentiment ? ` · ${sentiment}` : ''}`,
      audienceScore: userScore,
      externalUrl: slugUrl,
    });
  }
  return out;
}

export function parseRottenTomatoesHtml(html: string, mediaType: 'movie' | 'tv' = 'movie'): ParsedPlaylistEntry[] {
  const out: ParsedPlaylistEntry[] = [];
  const seen = new Set<string>();
  const tileRe = /<a[^>]*data-qa="discovery-media-list-item-caption"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of html.matchAll(tileRe)) {
    const href = m[1];
    const block = m[2];
    const titleMatch = block.match(/data-qa="discovery-media-list-item-title"[^>]*>([\s\S]*?)<\/rt-text>/i);
    const title = titleMatch ? stripTags(titleMatch[1]) : '';
    if (!title || isAdultReleaseTitle(title)) continue;
    const key = normalizeTitleKey(title);
    if (seen.has(key)) continue;
    seen.add(key);

    const criticsMatch = block.match(/slot="criticsScore"[^>]*>[\s\S]*?(\d{1,3})%/i);
    const audMatch = block.match(/slot="audienceScore"[^>]*>[\s\S]*?(\d{1,3})%/i);
    const dateMatch = block.match(/data-qa="discovery-media-list-item-start-date"[^>]*>([\s\S]*?)<\/rt-text>/i);
    const yearMatch = dateMatch ? stripTags(dateMatch[1]).match(/(19|20)\d{2}/) : null;
    const critics = criticsMatch ? parseInt(criticsMatch[1], 10) : null;
    const audience = audMatch ? parseInt(audMatch[1], 10) : null;

    // Look slightly backwards in HTML for the tile's <rt-img src="..."> poster
    const idx = m.index ?? 0;
    const before = html.slice(Math.max(0, idx - 1400), idx);
    const imgMatches = Array.from(before.matchAll(/<rt-img[^>]+src="(https?:\/\/[^"]+)"/gi));
    const posterUrl = imgMatches.length > 0 ? imgMatches[imgMatches.length - 1][1] : null;

    const inferredType: 'movie' | 'tv' = href.startsWith('/tv/') ? 'tv' : mediaType;
    out.push({
      title,
      mediaType: inferredType,
      year: yearMatch ? yearMatch[0] : '',
      posterUrl,
      criticScore: critics,
      criticSource: critics != null ? `RT ${critics}%${audience != null ? ` · Aud ${audience}%` : ''}` : 'Rotten Tomatoes',
      audienceScore: audience,
      externalUrl: href.startsWith('http') ? href : `https://www.rottentomatoes.com${href}`,
    });
    if (out.length >= 40) break;
  }
  return out;
}

export function parseBookMarksRss(xml: string): ParsedPlaylistEntry[] {
  const out: ParsedPlaylistEntry[] = [];
  const seen = new Set<string>();
  const itemMatches = Array.from(xml.matchAll(/<item>([\s\S]*?)<\/item>/gi));

  for (const im of itemMatches.slice(0, 12)) {
    const block = im[1];
    const postLink = stripTags(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '');
    const contentRaw =
      block.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/i)?.[1] ||
      block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ||
      '';
    const text = stripTags(contentRaw);

    // Match numbered Book Marks roundup lines: "1. Title by Author (Publisher) 5 Rave • 1 Positive • 1 Mixed"
    const entryRe =
      /(?:^|\s)\d{1,2}\.\s+([^(\n]{2,110}?)\s+by\s+([A-Z][^(\n]{2,60}?)\s*\(([^)]{2,45})\)\s*((?:\d+\s+(?:Rave|Positive|Mixed|Pan)(?:\s*[•·,]\s*)?)+)/gi;
    for (const em of text.matchAll(entryRe)) {
      const title = em[1].replace(/^[\s*•–—-]+/, '').trim();
      const author = em[2].trim();
      const publisher = em[3].trim();
      const tallyStr = em[4].trim();
      if (!title || !author || isAdultReleaseTitle(title)) continue;
      const key = `${normalizeTitleKey(title)}::${normalizeTitleKey(author)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const countOf = (label: string) => {
        const mm = tallyStr.match(new RegExp(`(\\d+)\\s+${label}`, 'i'));
        return mm ? parseInt(mm[1], 10) : 0;
      };
      const raves = countOf('Rave');
      const pos = countOf('Positive');
      const mixed = countOf('Mixed');
      const pans = countOf('Pan');
      const total = raves + pos + mixed + pans;
      const score = total > 0 ? Math.round((raves * 100 + pos * 82 + mixed * 55 + pans * 20) / total) : 90;
      const badgeParts = [
        raves ? `${raves} Rave` : '',
        pos ? `${pos} Pos` : '',
        mixed ? `${mixed} Mix` : '',
        pans ? `${pans} Pan` : '',
      ].filter(Boolean);

      out.push({
        title,
        mediaType: 'book',
        authorOrCreator: author,
        year: new Date().getFullYear().toString(),
        overview: `${publisher} — Critic consensus: ${badgeParts.join(' · ')}`,
        criticScore: score,
        criticSource: `Book Marks: ${badgeParts.slice(0, 2).join(' · ') || 'Rave'}`,
        externalUrl: postLink || `https://bookmarks.reviews/?s=${encodeURIComponent(title)}`,
      });
      if (out.length >= 40) break;
    }
    if (out.length >= 40) break;
  }
  return out;
}

export function parseGoodreadsListHtml(
  html: string,
  mediaType: 'book' | 'audiobook' = 'book'
): ParsedPlaylistEntry[] {
  const out: ParsedPlaylistEntry[] = [];
  const seen = new Set<string>();
  const rowRe = /<tr\s+itemscope\s+itemtype="http:\/\/schema\.org\/Book">([\s\S]*?)<\/tr>/gi;
  for (const m of html.matchAll(rowRe)) {
    const row = m[1];
    const titleMatch = row.match(/class="bookTitle"[^>]*href="([^"]+)"[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i);
    if (!titleMatch) continue;
    const href = titleMatch[1];
    const rawTitle = stripTags(titleMatch[2]);
    // Strip series suffix like " (The Hunger Games, #1)" for clean torrent matching, keep original if tiny
    const cleanBookTitle = rawTitle.replace(/\s*\([^)]*#\d+[^)]*\)\s*$/i, '').trim() || rawTitle;
    if (!cleanBookTitle || isAdultReleaseTitle(cleanBookTitle)) continue;

    const authorMatch = row.match(/class="authorName"[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i);
    const author = authorMatch ? stripTags(authorMatch[1]) : '';
    const key = `${normalizeTitleKey(cleanBookTitle)}::${normalizeTitleKey(author)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const imgMatch = row.match(/class="bookCover"[^>]*src="([^"]+)"/i);
    const rawImg = imgMatch ? imgMatch[1] : null;
    const posterUrl = rawImg ? rawImg.replace(/\._S[XY]\d+_\./i, '._SY475_.') : null;

    const ratingMatch = row.match(/([\d.]+)\s+avg rating[\s\S]{0,40}?([\d,]+)\s+ratings/i);
    const stars = ratingMatch ? parseFloat(ratingMatch[1]) : null;
    const votes = ratingMatch ? parseInt(ratingMatch[2].replace(/,/g, ''), 10) : 0;
    const pctScore = stars && Number.isFinite(stars) ? Math.round((stars / 5) * 100) : null;

    out.push({
      title: cleanBookTitle,
      mediaType,
      authorOrCreator: author,
      posterUrl,
      overview: rawTitle !== cleanBookTitle ? `${rawTitle}${author ? ` by ${author}` : ''}` : author ? `By ${author}` : '',
      criticScore: pctScore,
      criticSource: stars ? `GR ${stars.toFixed(2)}★${votes > 0 ? ` (${(votes / 1000).toFixed(0)}k)` : ''}` : 'Goodreads',
      audienceScore: stars ? Number(stars.toFixed(2)) : null,
      imdbVotes: votes,
      externalUrl: href.startsWith('http') ? href : `https://www.goodreads.com${href}`,
    });
    if (out.length >= 60) break;
  }
  return out;
}

export function parseAniListJson(data: any): ParsedPlaylistEntry[] {
  const list: any[] = data?.data?.Page?.media ?? [];
  const out: ParsedPlaylistEntry[] = [];
  for (const m of list) {
    if (m.isAdult) continue;
    const title = String(m.title?.english || m.title?.romaji || '').trim();
    if (!title || isAdultReleaseTitle(title)) continue;
    const score = Number(m.averageScore ?? 0);
    const fmt = String(m.format || '').toUpperCase();
    const mediaType: 'movie' | 'tv' = fmt === 'MOVIE' ? 'movie' : 'tv';
    out.push({
      title,
      mediaType,
      authorOrCreator: Array.isArray(m.genres) ? m.genres.slice(0, 3).join(' · ') : '',
      year: m.seasonYear ? String(m.seasonYear) : '',
      posterUrl: m.coverImage?.extraLarge || m.coverImage?.large || null,
      backdropUrl: m.bannerImage || null,
      overview: stripTags(m.description || '').slice(0, 400),
      criticScore: score > 0 ? score : null,
      criticSource: score > 0 ? `AniList ${score}%` : 'AniList',
      audienceScore: score > 0 ? score : null,
      externalUrl: m.siteUrl || '',
    });
  }
  return out;
}

export function parseTmdbListJson(data: any): { name: string; description: string; items: ParsedPlaylistEntry[] } {
  const rawItems: any[] = data?.items ?? data?.results ?? [];
  const items: ParsedPlaylistEntry[] = [];
  for (const it of rawItems.slice(0, 100)) {
    if (it.adult) continue;
    const title = String(it.title || it.name || '').trim();
    if (!title || isAdultReleaseTitle(title)) continue;
    const mediaType: 'movie' | 'tv' = it.media_type === 'tv' || (!it.title && it.name) ? 'tv' : 'movie';
    const year = String(it.release_date || it.first_air_date || '').slice(0, 4);
    const vote = typeof it.vote_average === 'number' && it.vote_average > 0 ? Number(it.vote_average.toFixed(1)) : null;
    items.push({
      title,
      mediaType,
      year,
      tmdbId: Number(it.id) || null,
      posterUrl: it.poster_path ? `${TMDB_POSTER}${it.poster_path}` : null,
      backdropUrl: it.backdrop_path ? `${TMDB_BACKDROP}${it.backdrop_path}` : null,
      overview: String(it.overview || '').trim(),
      criticScore: vote ? Math.round(vote * 10) : null,
      criticSource: vote ? `TMDB ${vote}` : 'TMDB List',
      audienceScore: vote,
      externalUrl: `https://www.themoviedb.org/${mediaType}/${it.id}`,
    });
  }
  return {
    name: String(data?.name || 'Imported TMDB List').trim(),
    description: String(data?.description || '').trim(),
    items,
  };
}

export function parseGenericRss(
  xml: string,
  defaultMediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game' = 'movie'
): { name: string; items: ParsedPlaylistEntry[] } {
  const channelTitle = stripTags(xml.match(/<channel>[\s\S]*?<title>([\s\S]*?)<\/title>/i)?.[1] ?? 'Imported RSS Feed');
  const items: ParsedPlaylistEntry[] = [];
  const seen = new Set<string>();
  const matches = Array.from(xml.matchAll(/<(?:item|entry)>([\s\S]*?)<\/(?:item|entry)>/gi));
  for (const m of matches.slice(0, 60)) {
    const block = m[1];
    const title = stripTags(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    if (!title || isAdultReleaseTitle(title)) continue;
    const key = normalizeTitleKey(title);
    if (seen.has(key)) continue;
    seen.add(key);
    const link = stripTags(
      block.match(/<link[^>]*href="([^"]+)"/i)?.[1] || block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || ''
    );
    const desc = stripTags(block.match(/<(?:description|summary)>([\s\S]*?)<\/(?:description|summary)>/i)?.[1] ?? '').slice(0, 320);
    const imgMatch =
      block.match(/<media:thumbnail[^>]+url="([^"]+)"/i) ||
      block.match(/<media:content[^>]+url="(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i) ||
      block.match(/<enclosure[^>]+url="(https?:\/\/[^"]+\.(?:jpg|jpeg|png|webp)[^"]*)"/i);
    const yrMatch = title.match(/\b((?:19|20)\d{2})\b/);
    items.push({
      title: title.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim(),
      mediaType: defaultMediaType,
      year: yrMatch ? yrMatch[1] : '',
      posterUrl: imgMatch ? imgMatch[1] : null,
      overview: desc,
      criticSource: channelTitle.slice(0, 28),
      externalUrl: link,
    });
  }
  return { name: channelTitle, items };
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parsePastedList(
  rawText: string,
  defaultMediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game' = 'movie'
): { detectedFormat: 'json' | 'csv' | 'text'; items: ParsedPlaylistEntry[] } {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return { detectedFormat: 'text', items: [] };

  // 1. JSON array / MDBList / TMDB JSON
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const items: ParsedPlaylistEntry[] = [];
        for (const it of parsed.slice(0, 150)) {
          if (typeof it === 'string') {
            if (!isAdultReleaseTitle(it)) items.push({ title: it.trim(), mediaType: defaultMediaType });
          } else if (it && typeof it === 'object') {
            if (it.adult === 1 || it.adult === true) continue;
            const title = String(it.title || it.name || it.Title || it.Name || '').trim();
            if (!title || isAdultReleaseTitle(title)) continue;
            const mtRaw = String(it.mediatype || it.mediaType || it.media_type || defaultMediaType).toLowerCase();
            const mt: ParsedPlaylistEntry['mediaType'] =
              mtRaw === 'tv' || mtRaw === 'show' || mtRaw === 'series'
                ? 'tv'
                : mtRaw === 'book' || mtRaw === 'ebook'
                ? 'book'
                : mtRaw === 'audiobook'
                ? 'audiobook'
                : mtRaw === 'music'
                ? 'music'
                : mtRaw === 'game'
                ? 'game'
                : mtRaw === 'movie'
                ? 'movie'
                : defaultMediaType;
            const imdbId = normalizeImdbId(it.imdb_id || it.imdbId || it.Const);
            const localImdb = imdbId ? lookupLocalImdbRating(imdbId) : null;
            items.push({
              title,
              mediaType: mt,
              authorOrCreator: String(it.author || it.authorOrCreator || it.director || ''),
              year: String(it.release_year || it.year || it.Year || '').slice(0, 4),
              tmdbId: Number(it.tmdb_id || it.tmdbId || (it.imdb_id && it.id ? it.id : 0)) || null,
              imdbId,
              posterUrl: it.poster || it.posterUrl || it.poster_url || null,
              criticScore: typeof it.score === 'number' ? it.score : null,
              criticSource: it.score ? `Score ${it.score}` : 'JSON Import',
              imdbRating: localImdb?.rating ?? (Number(it.imdbRating || it['IMDb Rating']) || null),
              imdbVotes: localImdb?.votes ?? 0,
              externalUrl: String(it.url || it.URL || ''),
            });
          }
        }
        return { detectedFormat: 'json', items };
      }
      if (parsed?.items && Array.isArray(parsed.items)) {
        return { detectedFormat: 'json', items: parseTmdbListJson(parsed).items };
      }
    } catch {
      // fall through to CSV / plain text
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 2. Letterboxd CSV or IMDb CSV or Goodreads CSV export
  if (lines.length >= 2 && lines[0].includes(',')) {
    const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
    const nameCol = headers.findIndex((h) => ['name', 'title', 'book title'].includes(h));
    const yearCol = headers.findIndex((h) => ['year', 'release year', 'original publication year'].includes(h));
    const imdbCol = headers.findIndex((h) => ['const', 'imdb', 'imdb_id', 'imdb id'].includes(h));
    const typeCol = headers.findIndex((h) => ['title type', 'type', 'media_type', 'mediatype'].includes(h));
    const authorCol = headers.findIndex((h) => ['author', 'director', 'directors', 'creator'].includes(h));
    const ratingCol = headers.findIndex((h) => ['imdb rating', 'average rating', 'rating'].includes(h));
    const urlCol = headers.findIndex((h) => ['letterboxd uri', 'url', 'link'].includes(h));

    if (nameCol >= 0) {
      const items: ParsedPlaylistEntry[] = [];
      for (const line of lines.slice(1, 151)) {
        const cols = splitCsvLine(line);
        const title = String(cols[nameCol] || '').trim();
        if (!title || isAdultReleaseTitle(title)) continue;
        const year = yearCol >= 0 ? String(cols[yearCol] || '').slice(0, 4) : '';
        const imdbId = imdbCol >= 0 ? normalizeImdbId(cols[imdbCol]) : '';
        const author = authorCol >= 0 ? String(cols[authorCol] || '').trim() : '';
        const rawType = typeCol >= 0 ? String(cols[typeCol] || '').toLowerCase() : '';
        const mt: ParsedPlaylistEntry['mediaType'] = rawType.includes('tv') || rawType.includes('series')
          ? 'tv'
          : rawType.includes('movie') || rawType.includes('film')
          ? 'movie'
          : defaultMediaType;
        const localImdb = imdbId ? lookupLocalImdbRating(imdbId) : null;
        const ratingNum = ratingCol >= 0 ? parseFloat(cols[ratingCol]) : NaN;
        const url = urlCol >= 0 ? String(cols[urlCol] || '').trim() : '';
        const sourceLabel = headers.includes('letterboxd uri')
          ? 'Letterboxd CSV'
          : headers.includes('const')
          ? 'IMDb CSV'
          : 'CSV Import';
        items.push({
          title,
          mediaType: mt,
          authorOrCreator: author,
          year: /^\d{4}$/.test(year) ? year : '',
          imdbId,
          imdbRating: localImdb?.rating ?? (Number.isFinite(ratingNum) && ratingNum <= 10 && ratingNum > 0 ? ratingNum : null),
          imdbVotes: localImdb?.votes ?? 0,
          criticScore: Number.isFinite(ratingNum) && ratingNum > 0 ? Math.round(ratingNum <= 5 ? ratingNum * 20 : ratingNum <= 10 ? ratingNum * 10 : ratingNum) : null,
          criticSource: sourceLabel,
          externalUrl: url,
        });
      }
      if (items.length > 0) return { detectedFormat: 'csv', items };
    }
  }

  // 3. Plain text list ("1. Dune: Part Two (2024)", "Project Hail Mary - Andy Weir", "tt0133093")
  const items: ParsedPlaylistEntry[] = [];
  const seen = new Set<string>();
  for (const raw of lines.slice(0, 150)) {
    const cleaned = raw.replace(/^\s*(?:\d+[.)]\s+|[-*•]\s+)/, '').trim();
    if (!cleaned || cleaned.startsWith('#') || isAdultReleaseTitle(cleaned)) continue;

    // Bare IMDb ID
    if (/^tt\d{5,10}$/i.test(cleaned)) {
      const imdbId = cleaned.toLowerCase();
      const localImdb = lookupLocalImdbRating(imdbId);
      items.push({
        title: imdbId,
        mediaType: defaultMediaType === 'tv' ? 'tv' : 'movie',
        imdbId,
        imdbRating: localImdb?.rating ?? null,
        imdbVotes: localImdb?.votes ?? 0,
        criticSource: 'Text Import',
      });
      continue;
    }

    const yrMatch = cleaned.match(/\(\s*((?:19|20)\d{2})\s*\)\s*$/) ?? cleaned.match(/\s+((?:19|20)\d{2})\s*$/);
    const year = yrMatch ? yrMatch[1] : '';
    let base = yrMatch ? cleaned.slice(0, yrMatch.index).trim() : cleaned;
    let author = '';
    if (defaultMediaType === 'book' || defaultMediaType === 'audiobook' || defaultMediaType === 'music') {
      const bySplit = base.match(/^(.+?)\s+(?:by|[-–—])\s+(.+)$/i);
      if (bySplit) {
        base = bySplit[1].trim();
        author = bySplit[2].trim();
      }
    }
    const key = `${normalizeTitleKey(base)}:${year}`;
    if (!base || seen.has(key)) continue;
    seen.add(key);
    items.push({
      title: base,
      mediaType: defaultMediaType,
      authorOrCreator: author,
      year,
      criticSource: 'Custom List',
    });
  }

  return { detectedFormat: 'text', items };
}

// ============================================================
// TMDB & OPEN LIBRARY ENRICHMENT HELPERS
// ============================================================

async function enrichMediaEntry(entry: ParsedPlaylistEntry, fetchFn: typeof fetch = fetch): Promise<ParsedPlaylistEntry> {
  const out = { ...entry };

  // Attach 0ms local IMDb rating if we already have imdbId
  if (out.imdbId && !out.imdbRating) {
    const localImdb = lookupLocalImdbRating(out.imdbId);
    if (localImdb) {
      out.imdbRating = localImdb.rating;
      out.imdbVotes = Math.max(out.imdbVotes ?? 0, localImdb.votes);
    }
  }

  if ((out.mediaType === 'movie' || out.mediaType === 'tv') && hasTmdbCredentials()) {
    const tmdbFetch = (url: string, init: RequestInit) => fetchTmdb(fetchFn, url, init);
    try {
      // Find by IMDb ID if missing tmdbId or poster
      if (out.imdbId && (!out.tmdbId || !out.posterUrl)) {
        const res = await tmdbFetch(
          `https://api.themoviedb.org/3/find/${encodeURIComponent(out.imdbId)}?external_source=imdb_id`,
          { signal: AbortSignal.timeout(6000) }
        );
        if (res.ok) {
          const d: any = await res.json();
          const hit = out.mediaType === 'tv' ? d.tv_results?.[0] ?? d.movie_results?.[0] : d.movie_results?.[0] ?? d.tv_results?.[0];
          if (hit) {
            out.tmdbId = Number(hit.id) || out.tmdbId;
            if (!out.title || /^tt\d+$/.test(out.title)) out.title = String(hit.title || hit.name || out.title);
            if (!out.year) out.year = String(hit.release_date || hit.first_air_date || '').slice(0, 4);
            if (!out.posterUrl && hit.poster_path) out.posterUrl = `${TMDB_POSTER}${hit.poster_path}`;
            if (!out.backdropUrl && hit.backdrop_path) out.backdropUrl = `${TMDB_BACKDROP}${hit.backdrop_path}`;
            if (!out.overview && hit.overview) out.overview = String(hit.overview);
          }
        }
      } else if (out.tmdbId && !out.posterUrl) {
        const res = await tmdbFetch(
          `https://api.themoviedb.org/3/${out.mediaType}/${out.tmdbId}?append_to_response=external_ids`,
          { signal: AbortSignal.timeout(6000) }
        );
        if (res.ok) {
          const hit: any = await res.json();
          if (hit.poster_path) out.posterUrl = `${TMDB_POSTER}${hit.poster_path}`;
          if (hit.backdrop_path) out.backdropUrl = `${TMDB_BACKDROP}${hit.backdrop_path}`;
          if (!out.overview && hit.overview) out.overview = String(hit.overview);
          if (!out.year) out.year = String(hit.release_date || hit.first_air_date || '').slice(0, 4);
          const foundImdb = normalizeImdbId(hit.external_ids?.imdb_id || hit.imdb_id);
          if (foundImdb) {
            out.imdbId = foundImdb;
            const localImdb = lookupLocalImdbRating(foundImdb);
            if (localImdb) {
              out.imdbRating = localImdb.rating;
              out.imdbVotes = Math.max(out.imdbVotes ?? 0, localImdb.votes);
            }
          }
        }
      } else if (!out.tmdbId) {
        const qs = new URLSearchParams({ query: out.title, language: 'en-US' });
        if (out.year && /^\d{4}$/.test(out.year)) {
          qs.set(out.mediaType === 'tv' ? 'first_air_date_year' : 'year', out.year);
        }
        const res = await tmdbFetch(`https://api.themoviedb.org/3/search/${out.mediaType}?${qs.toString()}`, {
          signal: AbortSignal.timeout(6000),
        });
        if (res.ok) {
          const d: any = await res.json();
          const list = Array.isArray(d.results) ? d.results : [];
          const wantNorm = normalizeTitleKey(out.title);
          const hit = list.find((r: any) => normalizeTitleKey(String(r.title || r.name || '')) === wantNorm) ?? list[0];
          if (hit) {
            out.tmdbId = Number(hit.id);
            if (!out.year) out.year = String(hit.release_date || hit.first_air_date || '').slice(0, 4);
            if (hit.poster_path) out.posterUrl = `${TMDB_POSTER}${hit.poster_path}`;
            if (hit.backdrop_path) out.backdropUrl = `${TMDB_BACKDROP}${hit.backdrop_path}`;
            if (!out.overview && hit.overview) out.overview = String(hit.overview);
          }
        }
      }
    } catch {
      // keep raw entry
    }
  } else if ((out.mediaType === 'book' || out.mediaType === 'audiobook') && !out.posterUrl) {
    try {
      const qs = new URLSearchParams({ title: out.title, limit: '2', fields: 'key,cover_i,first_publish_year,ratings_average,ratings_count' });
      if (out.authorOrCreator) qs.set('author', out.authorOrCreator);
      const res = await fetchFn(`https://openlibrary.org/search.json?${qs.toString()}`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const d: any = await res.json();
        const hit = d.docs?.[0];
        if (hit) {
          if (hit.cover_i) out.posterUrl = `https://covers.openlibrary.org/b/id/${hit.cover_i}-L.jpg`;
          if (!out.year && hit.first_publish_year) out.year = String(hit.first_publish_year);
          if (!out.audienceScore && hit.ratings_average) out.audienceScore = Number(Number(hit.ratings_average).toFixed(2));
        }
      }
    } catch {
      // fallback below
    }
    // iTunes/Apple Books cover backfill when OpenLibrary has no cover_i (fixes Book Marks RSS missing covers)
    if (!out.posterUrl) {
      try {
        const term = [out.title, out.authorOrCreator].filter(Boolean).join(' ').slice(0, 100);
        const mediaParam = out.mediaType === 'audiobook' ? 'audiobook' : 'ebook';
        const r2 = await fetchFn(
          `https://itunes.apple.com/search?media=${mediaParam}&term=${encodeURIComponent(term)}&limit=1`,
          { signal: AbortSignal.timeout(4500) }
        );
        if (r2.ok) {
          const j2: any = await r2.json();
          const art = j2?.results?.[0]?.artworkUrl100;
          if (art) out.posterUrl = String(art).replace(/\/\d+x\d+[^/]*\.(jpg|png|webp)$/i, '/600x600bb.jpg');
        }
      } catch {
        // ignore
      }
    }
  } else if (out.mediaType === 'game' && (!out.posterUrl || out.posterUrl.includes('metacritic.com'))) {
    // Steam Store crisp artwork fallback so Metacritic hotlink/blank tiles always render crisp covers
    try {
      const rSteam = await fetchFn(
        `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(out.title)}&l=english&cc=US`,
        { signal: AbortSignal.timeout(4500) }
      );
      if (rSteam.ok) {
        const ds: any = await rSteam.json();
        const items = Array.isArray(ds.items) ? ds.items : [];
        const wantNorm = normalizeTitleKey(out.title);
        const pick = items.find((x: any) => normalizeTitleKey(String(x.name || '')) === wantNorm) ?? items[0];
        if (pick?.id) {
          out.posterUrl = `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${pick.id}/header.jpg`;
        } else if (pick?.tiny_image) {
          out.posterUrl = String(pick.tiny_image);
        }
      }
    } catch {
      // keep existing poster
    }
  }

  return out;
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur]);
    }
  });
  await Promise.all(workers);
  return results;
}

// ============================================================
// PERSISTENCE, SYNC & LIVE TORRENT MATCHING
// ============================================================

function savePlaylistItemsAndLocalMatch(playlistId: string, entries: ParsedPlaylistEntry[]): { itemCount: number; matchedCount: number } {
  const db = getDb();
  const now = Date.now();
  let matchedCount = 0;

  db.exec('BEGIN');
  try {
    db.prepare(`DELETE FROM curated_playlist_items WHERE playlist_id = ?`).run(playlistId);
    const ins = db.prepare(`
      INSERT OR REPLACE INTO curated_playlist_items (
        playlist_id, position, item_key, media_type, title, author_or_creator, year,
        tmdb_id, imdb_id, poster_url, backdrop_url, overview,
        critic_score, critic_source, imdb_rating, imdb_votes, audience_score, external_url,
        torrent_status, best_seeders, best_quality, best_size_bytes, best_source,
        best_magnet, best_torrent_url, torrent_count, matched_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `);

    const seenKeys = new Set<string>();
    let pos = 1;
    for (const e of entries) {
      const key = e.tmdbId
        ? `${e.mediaType}:tmdb:${e.tmdbId}`
        : e.imdbId
        ? `${e.mediaType}:imdb:${e.imdbId}`
        : `${e.mediaType}:${normalizeTitleKey(e.title)}:${e.year || ''}`;
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);

      // Instant 0ms Stage 1 match against local SQLite torrent_index!
      const match = findBestIndexedTorrent({
        title: e.title,
        year: e.year,
        imdbId: e.imdbId,
        tmdbId: e.tmdbId,
        mediaType: e.mediaType,
        author: e.authorOrCreator,
      });
      if (match.matched) matchedCount++;

      const best = match.best;
      const bestQuality = best ? [best.quality, best.hdr].filter(Boolean).join(' ') : '';
      const rawBestMagnet = best?.magnetUrl ? best.magnetUrl.split('&tr=')[0] : '';

      ins.run(
        playlistId,
        pos++,
        key,
        e.mediaType,
        e.title,
        e.authorOrCreator || '',
        e.year || '',
        e.tmdbId ?? null,
        e.imdbId || '',
        e.posterUrl ?? null,
        e.backdropUrl ?? null,
        e.overview || '',
        e.criticScore ?? null,
        e.criticSource || '',
        e.imdbRating ?? null,
        e.imdbVotes ?? 0,
        e.audienceScore ?? null,
        e.externalUrl || '',
        match.matched ? 'matched' : 'unchecked',
        best?.seeders ?? 0,
        bestQuality,
        best?.sizeBytes ?? 0,
        best?.source ?? '',
        rawBestMagnet,
        best?.torrentUrl ?? '',
        match.count,
        match.matched ? now : 0
      );
    }

    const itemCount = pos - 1;
    db.prepare(`UPDATE curated_playlists SET item_count = ?, matched_count = ?, last_synced_at = ? WHERE id = ?`).run(
      itemCount,
      matchedCount,
      now,
      playlistId
    );
    db.exec('COMMIT');
    return { itemCount, matchedCount };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw err;
  }
}

export function listCuratedPlaylists(): CuratedPlaylistSummary[] {
  ensureBuiltinPlaylists();
  const rows = getDb()
    .prepare(
      `SELECT * FROM curated_playlists
       ORDER BY is_builtin ASC, created_at DESC, name ASC`
    )
    .all() as any[];

  // Put user-imported custom playlists first, then built-ins in curated display order
  const builtinOrder = new Map(BUILTIN_PLAYLISTS.map((b, i) => [b.id, i]));
  return rows
    .map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: String(r.description || ''),
      sourceType: String(r.source_type) as PlaylistSourceType,
      // A user-imported URL may carry its own key; it is never shown (the sync reads the stored row).
      sourceUrl: redactSecretUrl(String(r.source_url || '')),
      mediaType: String(r.media_type) as PlaylistMediaType,
      badge: String(r.badge || ''),
      isBuiltin: Boolean(r.is_builtin),
      itemCount: Number(r.item_count ?? 0),
      matchedCount: Number(r.matched_count ?? 0),
      lastSyncedAt: Number(r.last_synced_at ?? 0),
      createdAt: Number(r.created_at ?? 0),
    }))
    .sort((a, b) => {
      if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? 1 : -1;
      if (a.isBuiltin && b.isBuiltin) {
        return (builtinOrder.get(a.id) ?? 999) - (builtinOrder.get(b.id) ?? 999);
      }
      return b.createdAt - a.createdAt;
    });
}

/** Typed list sources and the only site each may be fetched from. */
const SOURCE_TYPE_DOMAINS: Partial<Record<PlaylistSourceType, string>> = {
  metacritic: 'metacritic.com',
  rottentomatoes: 'rottentomatoes.com',
  mdblist: 'mdblist.com',
  goodreads: 'goodreads.com',
  bookmarks: 'bookmarks.reviews',
};

export async function syncCuratedPlaylist(
  playlistId: string,
  opts: { fetchFn?: typeof fetch } = {}
): Promise<{ playlist: CuratedPlaylistSummary; itemCount: number; matchedCount: number }> {
  ensureBuiltinPlaylists();
  // safeFetch: every hop must resolve to a public address, with redirects re-checked and a byte cap (SEC-14).
  const fetchFn: typeof fetch = opts.fetchFn ?? safeFetch;
  const db = getDb();
  const row = db.prepare(`SELECT * FROM curated_playlists WHERE id = ? OR slug = ?`).get(playlistId, playlistId) as any;
  if (!row) throw new Error('Playlist not found');

  const sourceType = String(row.source_type) as PlaylistSourceType;
  const sourceUrl = String(row.source_url || '');
  const mediaType = String(row.media_type || 'movie') as PlaylistMediaType;
  let entries: ParsedPlaylistEntry[] = [];

  // A stored source URL is re-validated on every sync, and typed sources must still point at their own site.
  const expectedDomain = SOURCE_TYPE_DOMAINS[sourceType];
  if (sourceUrl && (sourceType in SOURCE_TYPE_DOMAINS || ['rss', 'json', 'csv', 'text'].includes(sourceType))) {
    const parsed = validateDownloadUrl(sourceUrl, { allowLocalProwlarr: false });
    if (expectedDomain && !hostMatchesDomain(parsed.hostname, expectedDomain)) {
      throw new Error(`Playlist source URL does not belong to ${expectedDomain}`);
    }
  }

  if (sourceType === 'metacritic') {
    const resp = await fetchFn(metacriticFetchUrl(sourceUrl), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    if (!resp.ok) throw new Error(`Metacritic HTTP ${resp.status}`);
    const data = await resp.json();
    const mcType = mediaType === 'tv' || mediaType === 'music' || mediaType === 'game' ? mediaType : 'movie';
    entries = parseMetacriticFinderJson(data, mcType);
  } else if (sourceType === 'rottentomatoes') {
    const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    if (!resp.ok) throw new Error(`Rotten Tomatoes HTTP ${resp.status}`);
    const html = await resp.text();
    entries = parseRottenTomatoesHtml(html, mediaType === 'tv' ? 'tv' : 'movie');
  } else if (sourceType === 'mdblist') {
    const jsonUrl = sourceUrl.endsWith('/json') ? sourceUrl : `${sourceUrl.replace(/\/+$/, '')}/json`;
    const resp = await fetchFn(jsonUrl, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
    if (!resp.ok) throw new Error(`MDBList HTTP ${resp.status}`);
    const data = await resp.json();
    entries = parseMdblistJson(data, mediaType === 'tv' ? 'tv' : 'movie');
  } else if (sourceType === 'tmdb') {
    const listIdMatch = sourceUrl.match(/\/list\/(\d+)/);
    const listId = listIdMatch ? listIdMatch[1] : sourceUrl.trim();
    if (!hasTmdbCredentials()) throw new Error('TMDB API key is required for TMDB list sync');
    const resp = await fetchTmdb(
      fetchFn,
      `https://api.themoviedb.org/3/list/${encodeURIComponent(listId)}?language=en-US`,
      { signal: AbortSignal.timeout(12000) }
    );
    if (!resp.ok) throw new Error(`TMDB list HTTP ${resp.status}`);
    const parsed = parseTmdbListJson(await resp.json());
    entries = parsed.items;
  } else if (sourceType === 'imdb_local') {
    // Combine TMDB top_rated (pages 1..2) with local SQLite imdb_ratings for true IMDb 8.0+ cinema!
    if (hasTmdbCredentials()) {
      const pages = await Promise.all(
        [1, 2].map((p) =>
          fetchTmdb(fetchFn, `https://api.themoviedb.org/3/movie/top_rated?language=en-US&page=${p}`, {
            signal: AbortSignal.timeout(10000),
          })
            .then((r) => (r.ok ? r.json() : { results: [] }))
            .catch(() => ({ results: [] }))
        )
      );
      const rawMovies: any[] = pages.flatMap((d: any) => d.results ?? []);
      // Pull external_ids for top 32 so we join real local IMDb rating + vote count
      const detailed = await runPool(rawMovies.slice(0, 32), 6, async (m: any): Promise<ParsedPlaylistEntry> => {
        let imdbId = '';
        try {
          const er = await fetchTmdb(
            fetchFn,
            `https://api.themoviedb.org/3/movie/${m.id}/external_ids`,
            { signal: AbortSignal.timeout(5000) }
          );
          if (er.ok) {
            const ej: any = await er.json();
            imdbId = normalizeImdbId(ej.imdb_id);
          }
        } catch {}
        const localImdb = imdbId ? lookupLocalImdbRating(imdbId) : null;
        const rating = localImdb?.rating ?? (typeof m.vote_average === 'number' ? Number(m.vote_average.toFixed(1)) : null);
        return {
          title: String(m.title || 'Untitled'),
          mediaType: 'movie',
          year: String(m.release_date || '').slice(0, 4),
          tmdbId: Number(m.id),
          imdbId,
          posterUrl: m.poster_path ? `${TMDB_POSTER}${m.poster_path}` : null,
          backdropUrl: m.backdrop_path ? `${TMDB_BACKDROP}${m.backdrop_path}` : null,
          overview: String(m.overview || ''),
          criticScore: rating ? Math.round(rating * 10) : null,
          criticSource: localImdb ? `IMDb ${localImdb.rating} (${Math.round(localImdb.votes / 1000)}k)` : `TMDB ${rating ?? ''}`,
          imdbRating: localImdb?.rating ?? rating,
          imdbVotes: localImdb?.votes ?? Number(m.vote_count ?? 0),
          externalUrl: imdbId ? `https://www.imdb.com/title/${imdbId}/` : `https://www.themoviedb.org/movie/${m.id}`,
        };
      });
      entries = detailed.sort((a, b) => (b.imdbRating ?? 0) - (a.imdbRating ?? 0) || (b.imdbVotes ?? 0) - (a.imdbVotes ?? 0));
    }
  } else if (sourceType === 'anilist') {
    const resp = await fetchFn('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        query: `{
          Page(page: 1, perPage: 36) {
            media(sort: SCORE_DESC, type: ANIME, isAdult: false) {
              id format seasonYear averageScore genres description(asHtml: false) siteUrl bannerImage
              title { english romaji }
              coverImage { large extraLarge }
            }
          }
        }`,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) throw new Error(`AniList HTTP ${resp.status}`);
    entries = parseAniListJson(await resp.json());
  } else if (sourceType === 'bookmarks') {
    const resp = await fetchFn(sourceUrl || 'https://bookmarks.reviews/feed/', {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(12000),
    });
    if (!resp.ok) throw new Error(`Book Marks HTTP ${resp.status}`);
    entries = parseBookMarksRss(await resp.text());
  } else if (sourceType === 'goodreads') {
    const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(14000) });
    if (!resp.ok) throw new Error(`Goodreads HTTP ${resp.status}`);
    entries = parseGoodreadsListHtml(await resp.text(), mediaType === 'audiobook' ? 'audiobook' : 'book');
  } else if (sourceType === 'rss') {
    const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    if (!resp.ok) throw new Error(`RSS HTTP ${resp.status}`);
    const defMt = mediaType === 'mixed' ? 'movie' : mediaType;
    entries = parseGenericRss(await resp.text(), defMt).items;
  } else if (sourceUrl && (sourceType === 'json' || sourceType === 'csv' || sourceType === 'text')) {
    const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    if (!resp.ok) throw new Error(`Source HTTP ${resp.status}`);
    const defMt = mediaType === 'mixed' ? 'movie' : mediaType;
    entries = parsePastedList(await resp.text(), defMt).items;
  } else {
    // Static user-pasted playlist without external URL: re-run instant local matching on existing items
    const matched = await matchPlaylistTorrents(String(row.id), { live: false, fetchFn });
    const updated = listCuratedPlaylists().find((p) => p.id === String(row.id))!;
    return { playlist: updated, itemCount: updated.itemCount, matchedCount: matched.matchedCount };
  }

  // Enrich top 36 items with TMDB/OpenLibrary posters & IDs (only where missing)
  const capped = entries.slice(0, 60);
  const enriched = await runPool(capped, 5, (e) => enrichMediaEntry(e, fetchFn));
  const { itemCount, matchedCount } = savePlaylistItemsAndLocalMatch(String(row.id), enriched);

  emitHubEvent('status', { action: 'playlist_sync', playlistId: String(row.id), itemCount, matchedCount });
  const updated = listCuratedPlaylists().find((p) => p.id === String(row.id))!;
  return { playlist: updated, itemCount, matchedCount };
}

/**
 * Background-warms any built-in playlists with 0 items (only after Peer Mesh pull so we never duplicate work).
 */
export async function warmEmptyBuiltinPlaylists(): Promise<number> {
  if (process.env.NODE_ENV === 'test') return 0;
  ensureBuiltinPlaylists();
  const metacriticOn = isMetacriticEnabled();
  const emptyBuiltins = listCuratedPlaylists().filter(
    (p) => p.isBuiltin && p.itemCount === 0 && (p.sourceType !== 'metacritic' || metacriticOn)
  );
  let warmed = 0;
  for (const pl of emptyBuiltins) {
    try {
      const res = await syncCuratedPlaylist(pl.id);
      if (res.itemCount > 0) warmed++;
    } catch {
      // non-fatal; upstream source may be rate-limited
    }
  }
  return warmed;
}

export async function importExternalPlaylist(opts: {
  name?: string;
  url?: string;
  rawText?: string;
  mediaType?: PlaylistMediaType;
  fetchFn?: typeof fetch;
}): Promise<{ playlist: CuratedPlaylistSummary; itemCount: number; matchedCount: number }> {
  ensureBuiltinPlaylists();
  // safeFetch: every hop must resolve to a public address, with redirects re-checked and a byte cap (SEC-14).
  const fetchFn: typeof fetch = opts.fetchFn ?? safeFetch;
  const rawUrl = String(opts.url || '').trim();
  const rawText = String(opts.rawText || '').trim();
  if (!rawUrl && !rawText) {
    throw new Error('Provide either an external list URL or pasted CSV/JSON/text titles');
  }

  let sourceType: PlaylistSourceType = 'text';
  let sourceUrl = '';
  let name = String(opts.name || '').trim();
  let description = '';
  let badge = 'Custom';
  let mediaType: PlaylistMediaType = opts.mediaType || 'movie';
  let entries: ParsedPlaylistEntry[] = [];

  if (rawUrl) {
    // Hard SSRF protection: reject private, loopback, Tailscale, and cloud metadata addresses
    const parsedUrl = validateDownloadUrl(rawUrl, { allowLocalProwlarr: false });
    const host = parsedUrl.hostname.toLowerCase();
    sourceUrl = parsedUrl.toString();

    if (hostMatchesDomain(host, 'mdblist.com')) {
      sourceType = 'mdblist';
      badge = 'MDBList';
      const jsonUrl = sourceUrl.endsWith('/json') ? sourceUrl : `${sourceUrl.replace(/\/+$/, '')}/json`;
      sourceUrl = jsonUrl;
      const resp = await fetchFn(jsonUrl, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
      if (!resp.ok) throw new Error(`MDBList returned HTTP ${resp.status}`);
      entries = parseMdblistJson(await resp.json(), mediaType === 'tv' ? 'tv' : 'movie');
      if (!name) {
        const slugPart = parsedUrl.pathname.split('/').filter(Boolean).slice(-2).join(' / ');
        name = `MDBList: ${slugPart.replace(/[-_]+/g, ' ')}`;
      }
      if (entries.length > 0 && entries.every((e) => e.mediaType === 'tv')) mediaType = 'tv';
    } else if (hostMatchesDomain(host, 'themoviedb.org') && /\/list\/(\d+)/.test(parsedUrl.pathname)) {
      sourceType = 'tmdb';
      badge = 'TMDB List';
      const listId = parsedUrl.pathname.match(/\/list\/(\d+)/)![1];
      if (!hasTmdbCredentials()) throw new Error('TMDB API key is required to import TMDB lists');
      const resp = await fetchTmdb(
        fetchFn,
        `https://api.themoviedb.org/3/list/${encodeURIComponent(listId)}?language=en-US`,
        { signal: AbortSignal.timeout(12000) }
      );
      if (!resp.ok) throw new Error(`TMDB list returned HTTP ${resp.status}`);
      const parsed = parseTmdbListJson(await resp.json());
      entries = parsed.items;
      if (!name) name = parsed.name;
      description = parsed.description;
    } else if (hostMatchesDomain(host, 'goodreads.com')) {
      sourceType = 'goodreads';
      badge = 'Goodreads';
      mediaType = opts.mediaType === 'audiobook' ? 'audiobook' : 'book';
      const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(14000) });
      if (!resp.ok) throw new Error(`Goodreads returned HTTP ${resp.status}`);
      const html = await resp.text();
      entries = parseGoodreadsListHtml(html, mediaType === 'audiobook' ? 'audiobook' : 'book');
      if (!name) {
        const titleTag = html.match(/<title>([^<]+)<\/title>/i)?.[1]?.trim() || 'Goodreads List';
        name = titleTag.replace(/\s*\(\d+\s+books\)\s*$/i, '').trim();
      }
    } else if (hostMatchesDomain(host, 'rottentomatoes.com')) {
      sourceType = 'rottentomatoes';
      badge = 'Rotten Tomatoes';
      const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      if (!resp.ok) throw new Error(`Rotten Tomatoes returned HTTP ${resp.status}`);
      const html = await resp.text();
      entries = parseRottenTomatoesHtml(html, mediaType === 'tv' ? 'tv' : 'movie');
      if (!name) name = stripTags(html.match(/<title>([^<]+)<\/title>/i)?.[1] || 'Rotten Tomatoes List');
    } else if (hostMatchesDomain(host, 'bookmarks.reviews')) {
      sourceType = 'bookmarks';
      badge = 'Book Marks';
      mediaType = 'book';
      const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      if (!resp.ok) throw new Error(`Book Marks returned HTTP ${resp.status}`);
      entries = parseBookMarksRss(await resp.text());
      if (!name) name = 'Book Marks Critics Roundup';
    } else {
      const resp = await fetchFn(sourceUrl, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
      if (!resp.ok) throw new Error(`Upstream list returned HTTP ${resp.status}`);
      const body = await resp.text();
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      const defMt = mediaType === 'mixed' ? 'movie' : mediaType;
      if (ct.includes('xml') || body.trimStart().startsWith('<?xml') || body.includes('<rss')) {
        sourceType = 'rss';
        badge = 'RSS Feed';
        const parsed = parseGenericRss(body, defMt);
        entries = parsed.items;
        if (!name) name = parsed.name;
      } else {
        const parsed = parsePastedList(body, defMt);
        sourceType = parsed.detectedFormat;
        badge = parsed.detectedFormat.toUpperCase();
        entries = parsed.items;
        if (!name) name = `Imported (${host})`;
      }
    }
  } else {
    const defMt = mediaType === 'mixed' ? 'movie' : mediaType;
    const parsed = parsePastedList(rawText, defMt);
    sourceType = parsed.detectedFormat;
    badge =
      parsed.items[0]?.criticSource && ['Letterboxd CSV', 'IMDb CSV'].includes(parsed.items[0].criticSource)
        ? parsed.items[0].criticSource
        : parsed.detectedFormat === 'csv'
        ? 'CSV List'
        : parsed.detectedFormat === 'json'
        ? 'JSON List'
        : 'Custom List';
    entries = parsed.items;
    if (!name) name = `${badge} (${new Date().toISOString().slice(0, 10)})`;
  }

  if (entries.length === 0) {
    throw new Error('No titles could be parsed from the provided source');
  }

  const id = `custom:${crypto.randomBytes(6).toString('hex')}`;
  const slug = `${normalizeTitleKey(name).replace(/\s+/g, '-').slice(0, 40) || 'list'}-${crypto.randomBytes(3).toString('hex')}`;
  const now = Date.now();

  getDb()
    .prepare(
      `INSERT INTO curated_playlists (
         id, slug, name, description, source_type, source_url, media_type, badge, is_builtin, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    )
    .run(id, slug, name, description || `Imported ${entries.length} titles via ${badge}`, sourceType, sourceUrl, mediaType, badge, now);

  const enriched = await runPool(entries.slice(0, 80), 5, (e) => enrichMediaEntry(e, fetchFn));
  const { itemCount, matchedCount } = savePlaylistItemsAndLocalMatch(id, enriched);
  const playlist = listCuratedPlaylists().find((p) => p.id === id)!;
  return { playlist, itemCount, matchedCount };
}

export async function matchPlaylistTorrents(
  playlistId: string,
  opts: {
    live?: boolean;
    limit?: number;
    fetchFn?: typeof fetch;
    searchProwlarrFn?: (q: string, cat: string) => Promise<any[]>;
  } = {}
): Promise<{ total: number; matchedCount: number; newlyMatched: number; liveProbed: number }> {
  ensureBuiltinPlaylists();
  const db = getDb();
  const pl = db.prepare(`SELECT * FROM curated_playlists WHERE id = ? OR slug = ?`).get(playlistId, playlistId) as any;
  if (!pl) throw new Error('Playlist not found');
  const pid = String(pl.id);

  const rows = db
    .prepare(`SELECT * FROM curated_playlist_items WHERE playlist_id = ? ORDER BY position ASC`)
    .all(pid) as any[];

  const upd = db.prepare(`
    UPDATE curated_playlist_items
    SET torrent_status = ?, best_seeders = ?, best_quality = ?, best_size_bytes = ?,
        best_source = ?, best_magnet = ?, best_torrent_url = ?, torrent_count = ?, matched_at = ?
    WHERE playlist_id = ? AND item_key = ?
  `);

  const now = Date.now();
  let matchedCount = 0;
  let newlyMatched = 0;
  const unmatched: any[] = [];

  // Stage 1: Instant 0ms local SQLite torrent_index matching for ALL items
  for (const r of rows) {
    const match = findBestIndexedTorrent({
      title: String(r.title),
      year: r.year,
      imdbId: r.imdb_id,
      tmdbId: r.tmdb_id,
      mediaType: String(r.media_type),
      author: r.author_or_creator,
    });
    if (match.matched && match.best) {
      if (r.torrent_status !== 'matched') newlyMatched++;
      matchedCount++;
      const b = match.best;
      const qual = [b.quality, b.hdr].filter(Boolean).join(' ');
      upd.run(
        'matched',
        b.seeders,
        qual,
        b.sizeBytes,
        b.source,
        b.magnetUrl.split('&tr=')[0],
        b.torrentUrl,
        match.count,
        now,
        pid,
        r.item_key
      );
    } else {
      unmatched.push(r);
    }
  }

  // Stage 2: Optional live sweep against configured custom sources + Prowlarr for unmatched items
  let liveProbed = 0;
  if (opts.live && unmatched.length > 0) {
    const maxLive = Math.max(1, Math.min(25, opts.limit ?? 12));
    const slice = unmatched.slice(0, maxLive);
    await runPool(slice, 3, async (r: any) => {
      liveProbed++;
      const mt = String(r.media_type || 'movie');
      const query =
        mt === 'book' || mt === 'audiobook'
          ? `${r.title} ${r.author_or_creator || ''}`.trim()
          : `${r.title} ${r.year || ''}`.trim();
      const catHint: IndexedCategory =
        mt === 'tv' ? 'tv' : mt === 'book' ? 'book' : mt === 'audiobook' ? 'audiobook' : mt === 'music' ? 'music' : mt === 'game' ? 'game' : 'movie';

      const [csvRows, prowRows] = await Promise.all([
        queryCustomSourcesLive(query, { size: 20, categoryHint: catHint, fetchFn: opts.fetchFn }).catch(() => []),
        opts.searchProwlarrFn
          ? opts.searchProwlarrFn(query, mt === 'book' ? 'books' : mt === 'audiobook' ? 'audiobooks' : mt === 'movie' ? 'movies' : mt).catch(() => [])
          : Promise.resolve([]),
      ]);

      const harvested = [
        ...csvRows.map((x) => ({ ...x, imdbId: r.imdb_id || x.imdbId, tmdbId: r.tmdb_id ?? x.tmdbId })),
        ...prowRows.map((p: any) => ({
          guid: p.guid || p.title,
          title: String(p.title || ''),
          category: catHint,
          imdbId: r.imdb_id || '',
          tmdbId: r.tmdb_id ?? null,
          sizeBytes: Number(p.size ?? 0) || 0,
          seeders: Number(p.seeders ?? 0) || 0,
          leechers: Number(p.leechers ?? 0) || 0,
          source: `prowlarr:${String(p.indexer || 'indexer').slice(0, 40)}`,
          magnetUrl: String(p.magnetUrl || ''),
          torrentUrl: redactSecretUrl(String(p.downloadUrl || '')),
        })),
      ];

      if (harvested.length > 0) {
        upsertIndexedTorrents(harvested);
      }

      const rematch = findBestIndexedTorrent({
        title: String(r.title),
        year: r.year,
        imdbId: r.imdb_id,
        tmdbId: r.tmdb_id,
        mediaType: mt,
        author: r.author_or_creator,
      });
      if (rematch.matched && rematch.best) {
        newlyMatched++;
        matchedCount++;
        const b = rematch.best;
        const qual = [b.quality, b.hdr].filter(Boolean).join(' ');
        upd.run(
          'matched',
          b.seeders,
          qual,
          b.sizeBytes,
          b.source,
          b.magnetUrl.split('&tr=')[0],
          b.torrentUrl,
          rematch.count,
          Date.now(),
          pid,
          r.item_key
        );
      } else {
        upd.run('unavailable', 0, '', 0, '', '', '', 0, Date.now(), pid, r.item_key);
      }
    });
  }

  db.prepare(`UPDATE curated_playlists SET matched_count = ? WHERE id = ?`).run(matchedCount, pid);
  return { total: rows.length, matchedCount, newlyMatched, liveProbed };
}

export function getCuratedPlaylistDetail(
  playlistId: string,
  opts: { filter?: 'all' | 'matched' | '4k' | 'unowned'; sort?: 'rank' | 'critic' | 'imdb' | 'seeders' | 'newest' } = {}
): { playlist: CuratedPlaylistSummary; items: CuratedPlaylistItemView[] } | null {
  ensureBuiltinPlaylists();
  const db = getDb();
  const pl = listCuratedPlaylists().find((p) => p.id === playlistId || p.slug === playlistId);
  if (!pl) return null;

  const rows = db
    .prepare(`SELECT * FROM curated_playlist_items WHERE playlist_id = ? ORDER BY position ASC`)
    .all(pl.id) as any[];

  const fedMap = getFederatedTmdbMap(getLocalTmdbMap());

  let items: CuratedPlaylistItemView[] = rows.map((r) => {
    const tmdbId = r.tmdb_id != null ? Number(r.tmdb_id) : null;
    const mapKey = tmdbId && (r.media_type === 'movie' || r.media_type === 'tv') ? `${r.media_type}:${tmdbId}` : '';
    const srcInfo = mapKey ? fedMap.sourceMap[mapKey] : undefined;
    const localItemId = srcInfo?.itemId ?? (mapKey ? fedMap.idMap[mapKey] ?? null : null);
    const rawMagnet = String(r.best_magnet || '');
    return {
      playlistId: pl.id,
      position: Number(r.position ?? 0),
      itemKey: String(r.item_key),
      mediaType: String(r.media_type) as CuratedPlaylistItemView['mediaType'],
      title: String(r.title),
      authorOrCreator: String(r.author_or_creator || ''),
      year: String(r.year || ''),
      tmdbId,
      imdbId: String(r.imdb_id || ''),
      poster: r.poster_url || null,
      backdrop: r.backdrop_url || null,
      overview: String(r.overview || ''),
      criticScore: r.critic_score != null ? Number(r.critic_score) : null,
      criticSource: String(r.critic_source || ''),
      imdbRating: r.imdb_rating != null ? Number(r.imdb_rating) : null,
      imdbVotes: Number(r.imdb_votes ?? 0),
      audienceScore: r.audience_score != null ? Number(r.audience_score) : null,
      externalUrl: String(r.external_url || ''),
      torrentStatus: (r.torrent_status || 'unchecked') as CuratedPlaylistItemView['torrentStatus'],
      bestSeeders: Number(r.best_seeders ?? 0),
      bestQuality: String(r.best_quality || ''),
      bestSizeBytes: Number(r.best_size_bytes ?? 0),
      bestSizeHuman: formatBytes(Number(r.best_size_bytes ?? 0)),
      bestSource: String(r.best_source || ''),
      bestMagnet: rawMagnet.startsWith('magnet:') ? enrichMagnetWithTrackers(rawMagnet) : '',
      bestTorrentUrl: redactSecretUrl(String(r.best_torrent_url || '')),
      torrentCount: Number(r.torrent_count ?? 0),
      matchedAt: Number(r.matched_at ?? 0),
      localItemId,
      isRemote: Boolean(srcInfo?.isRemote),
      sourceLabel: srcInfo?.sourceLabel ?? null,
      watched: Boolean(srcInfo?.completed),
    };
  });

  if (opts.filter === 'matched') {
    items = items.filter((i) => i.torrentStatus === 'matched');
  } else if (opts.filter === '4k') {
    items = items.filter((i) => i.torrentStatus === 'matched' && /2160p|4k|hdr|dv|remux/i.test(i.bestQuality));
  } else if (opts.filter === 'unowned') {
    items = items.filter((i) => !i.localItemId);
  }

  const sort = opts.sort || 'rank';
  if (sort === 'critic') {
    items.sort((a, b) => (b.criticScore ?? -1) - (a.criticScore ?? -1) || (b.imdbRating ?? 0) - (a.imdbRating ?? 0));
  } else if (sort === 'imdb') {
    items.sort((a, b) => (b.imdbRating ?? -1) - (a.imdbRating ?? -1) || b.imdbVotes - a.imdbVotes);
  } else if (sort === 'seeders') {
    items.sort((a, b) => b.bestSeeders - a.bestSeeders || (b.criticScore ?? 0) - (a.criticScore ?? 0));
  } else if (sort === 'newest') {
    items.sort((a, b) => Number(b.year || 0) - Number(a.year || 0) || (b.criticScore ?? 0) - (a.criticScore ?? 0));
  } else {
    items.sort((a, b) => a.position - b.position);
  }

  return { playlist: pl, items };
}

export function deleteCuratedPlaylist(playlistId: string): boolean {
  const db = getDb();
  const row = db
    .prepare(`SELECT id, name, is_builtin, created_at, last_synced_at FROM curated_playlists WHERE id = ? OR slug = ?`)
    .get(playlistId, playlistId) as
    | { id: string; name?: string; is_builtin: number; created_at?: number; last_synced_at?: number }
    | undefined;
  if (!row) return false;
  if (row.is_builtin) {
    throw new Error('Built-in aggregator playlists cannot be deleted (you can refresh them anytime)');
  }
  const deletedAt = Math.max(Date.now(), Number(row.last_synced_at ?? 0) + 1, Number(row.created_at ?? 0) + 1);
  db.prepare(`DELETE FROM curated_playlist_items WHERE playlist_id = ?`).run(row.id);
  db.prepare(`DELETE FROM curated_playlists WHERE id = ?`).run(row.id);
  // Record clock-skew-safe deletion tombstone so custom playlist deletions propagate cleanly across Peer Mesh
  upsertPeerTombstone({
    canonicalKey: `playlist:${row.id}`,
    category: 'curated_playlist',
    tmdbId: null,
    parentTmdbId: null,
    title: String(row.name || row.id),
    year: '',
    seasonNum: null,
    episodeNum: null,
    keepWatched: false,
    deletedAt,
    requestedBy: getVault().nodeName,
    appliedLocallyAt: deletedAt,
  });
  return true;
}

// ============================================================
// PEER-MESH SHARED PLAYLISTS EXPORT & LWW MERGE
// ============================================================

export interface PeerCuratedPlaylistSnapshot {
  id: string;
  slug: string;
  name: string;
  description: string;
  sourceType: string;
  sourceUrl: string;
  mediaType: string;
  badge: string;
  isBuiltin: boolean;
  itemCount: number;
  matchedCount: number;
  lastSyncedAt: number;
  createdAt: number;
  items: Array<{
    position: number;
    itemKey: string;
    mediaType: string;
    title: string;
    authorOrCreator: string;
    year: string;
    tmdbId: number | null;
    imdbId: string;
    posterUrl: string | null;
    backdropUrl: string | null;
    overview: string;
    criticScore: number | null;
    criticSource: string;
    imdbRating: number | null;
    imdbVotes: number;
    audienceScore: number | null;
    externalUrl: string;
    torrentStatus: string;
    bestSeeders: number;
    bestQuality: string;
    bestSizeBytes: number;
    bestSource: string;
    bestMagnet: string;
    bestTorrentUrl: string;
    torrentCount: number;
    matchedAt: number;
  }>;
}

export function exportCuratedPlaylistsForPeer(since = 0): {
  playlists: PeerCuratedPlaylistSnapshot[];
  tombstones: Array<{ playlistId: string; deletedAt: number }>;
} {
  ensureBuiltinPlaylists();
  const db = getDb();
  const minTs = Math.max(0, Math.floor(Number(since || 0)));

  const plRows = db
    .prepare(
      `SELECT * FROM curated_playlists
       WHERE (last_synced_at > ? OR (is_builtin = 0 AND created_at > ?))
         AND (item_count > 0 OR is_builtin = 0)
       ORDER BY last_synced_at DESC`
    )
    .all(minTs, minTs) as any[];

  const itemStmt = db.prepare(`SELECT * FROM curated_playlist_items WHERE playlist_id = ? ORDER BY position ASC`);
  const playlists: PeerCuratedPlaylistSnapshot[] = plRows.map((p) => {
    const items = (itemStmt.all(p.id) as any[]).map((r) => ({
      position: Number(r.position ?? 0),
      itemKey: String(r.item_key),
      mediaType: String(r.media_type),
      title: String(r.title),
      authorOrCreator: String(r.author_or_creator || ''),
      year: String(r.year || ''),
      tmdbId: r.tmdb_id != null ? Number(r.tmdb_id) : null,
      imdbId: String(r.imdb_id || ''),
      posterUrl: r.poster_url ?? null,
      backdropUrl: r.backdrop_url ?? null,
      overview: String(r.overview || ''),
      criticScore: r.critic_score != null ? Number(r.critic_score) : null,
      criticSource: String(r.critic_source || ''),
      imdbRating: r.imdb_rating != null ? Number(r.imdb_rating) : null,
      imdbVotes: Number(r.imdb_votes ?? 0),
      audienceScore: r.audience_score != null ? Number(r.audience_score) : null,
      externalUrl: String(r.external_url || ''),
      torrentStatus: String(r.torrent_status || 'unchecked'),
      bestSeeders: Number(r.best_seeders ?? 0),
      bestQuality: String(r.best_quality || ''),
      bestSizeBytes: Number(r.best_size_bytes ?? 0),
      bestSource: String(r.best_source || ''),
      bestMagnet: String(r.best_magnet || '').split('&tr=')[0],
      bestTorrentUrl: redactSecretUrl(String(r.best_torrent_url || '')),
      torrentCount: Number(r.torrent_count ?? 0),
      matchedAt: Number(r.matched_at ?? 0),
    }));
    return {
      id: String(p.id),
      slug: String(p.slug),
      name: String(p.name),
      description: String(p.description || ''),
      sourceType: String(p.source_type),
      sourceUrl: redactSecretUrl(String(p.source_url || '')),
      mediaType: String(p.media_type),
      badge: String(p.badge || ''),
      isBuiltin: Boolean(p.is_builtin),
      itemCount: Number(p.item_count ?? items.length),
      matchedCount: Number(p.matched_count ?? 0),
      lastSyncedAt: Number(p.last_synced_at ?? 0),
      createdAt: Number(p.created_at ?? 0),
      items,
    };
  });

  const tombRows = db
    .prepare(`SELECT canonical_key, deleted_at FROM peer_tombstones WHERE category = 'curated_playlist'`)
    .all() as Array<{ canonical_key: string; deleted_at: number }>;

  const tombstones = tombRows
    .filter((t) => t.canonical_key.startsWith('playlist:'))
    .map((t) => ({
      playlistId: t.canonical_key.slice('playlist:'.length),
      deletedAt: Number(t.deleted_at ?? 0),
    }));

  return { playlists, tombstones };
}

export function mergePeerCuratedPlaylists(
  payload: {
    playlists?: PeerCuratedPlaylistSnapshot[];
    tombstones?: Array<{ playlistId: string; deletedAt: number }>;
  },
  fromNode = 'peer'
): { playlistsMerged: number; playlistsDeleted: number } {
  ensureBuiltinPlaylists();
  const db = getDb();
  let playlistsMerged = 0;
  let playlistsDeleted = 0;

  // 1. Apply custom playlist deletion tombstones first
  for (const t of Array.isArray(payload?.tombstones) ? payload.tombstones : []) {
    const pid = String(t?.playlistId || '').trim();
    const deletedAt = Number(t?.deletedAt ?? 0);
    if (!pid || deletedAt <= 0 || pid.startsWith('builtin:')) continue;

    upsertPeerTombstone({
      canonicalKey: `playlist:${pid}`,
      category: 'curated_playlist',
      tmdbId: null,
      parentTmdbId: null,
      title: pid,
      year: '',
      seasonNum: null,
      episodeNum: null,
      keepWatched: false,
      deletedAt,
      requestedBy: fromNode,
      appliedLocallyAt: deletedAt,
    });

    const cur = db
      .prepare(`SELECT id, is_builtin, created_at FROM curated_playlists WHERE id = ?`)
      .get(pid) as { id: string; is_builtin: number; created_at: number } | undefined;
    if (cur && !cur.is_builtin && deletedAt >= Number(cur.created_at ?? 0)) {
      db.prepare(`DELETE FROM curated_playlist_items WHERE playlist_id = ?`).run(pid);
      db.prepare(`DELETE FROM curated_playlists WHERE id = ?`).run(pid);
      playlistsDeleted++;
    }
  }

  // 2. Merge playlists via Last-Write-Wins on lastSyncedAt (and matchedCount tie-breaker)
  const insItem = db.prepare(`
    INSERT OR REPLACE INTO curated_playlist_items (
      playlist_id, position, item_key, media_type, title, author_or_creator, year,
      tmdb_id, imdb_id, poster_url, backdrop_url, overview,
      critic_score, critic_source, imdb_rating, imdb_votes, audience_score, external_url,
      torrent_status, best_seeders, best_quality, best_size_bytes, best_source,
      best_magnet, best_torrent_url, torrent_count, matched_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?
    )
  `);

  for (const pl of Array.isArray(payload?.playlists) ? payload.playlists : []) {
    const pid = String(pl?.id || '').trim();
    if (!pid || pl.mediaType === 'adult') continue;

    // Skip tombstoned custom playlists
    if (!pl.isBuiltin) {
      const tomb = db
        .prepare(`SELECT deleted_at FROM peer_tombstones WHERE canonical_key = ?`)
        .get(`playlist:${pid}`) as { deleted_at?: number } | undefined;
      if (tomb && Number(tomb.deleted_at ?? 0) >= Math.max(Number(pl.createdAt ?? 0), Number(pl.lastSyncedAt ?? 0))) {
        continue;
      }
    }

    const cur = db
      .prepare(`SELECT last_synced_at, item_count, matched_count FROM curated_playlists WHERE id = ?`)
      .get(pid) as { last_synced_at: number; item_count: number; matched_count: number } | undefined;

    const incomingSynced = Number(pl.lastSyncedAt ?? 0);
    const incomingMatched = Number(pl.matchedCount ?? 0);
    const shouldMerge =
      !cur ||
      incomingSynced > Number(cur.last_synced_at ?? 0) ||
      (incomingSynced === Number(cur.last_synced_at ?? 0) && incomingMatched > Number(cur.matched_count ?? 0)) ||
      (Number(cur.item_count ?? 0) === 0 && Array.isArray(pl.items) && pl.items.length > 0);

    if (!shouldMerge) continue;

    const safeItems = (Array.isArray(pl.items) ? pl.items : []).filter(
      (it) => it && it.mediaType !== 'adult' && !isAdultReleaseTitle(String(it.title || ''))
    );

    db.exec('BEGIN');
    try {
      db.prepare(
        `INSERT INTO curated_playlists (
           id, slug, name, description, source_type, source_url, media_type, badge,
           is_builtin, item_count, matched_count, last_synced_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           item_count = excluded.item_count,
           matched_count = excluded.matched_count,
           last_synced_at = excluded.last_synced_at`
      ).run(
        pid,
        String(pl.slug || pid),
        String(pl.name || 'Shared Playlist'),
        String(pl.description || ''),
        // SEC-14: a peer shares items only. Its source type and URL are never stored, so a peer cannot make this
        // hub fetch an address of its choosing on the next sync; such a list keeps the items the peer sent.
        'text',
        '',
        String(pl.mediaType || 'movie'),
        String(pl.badge || ''),
        pl.isBuiltin ? 1 : 0,
        safeItems.length,
        safeItems.filter((i) => i.torrentStatus === 'matched').length,
        incomingSynced,
        Number(pl.createdAt || Date.now())
      );

      db.prepare(`DELETE FROM curated_playlist_items WHERE playlist_id = ?`).run(pid);
      for (const it of safeItems) {
        insItem.run(
          pid,
          Number(it.position ?? 0),
          String(it.itemKey),
          String(it.mediaType || 'movie'),
          String(it.title || ''),
          String(it.authorOrCreator || ''),
          String(it.year || ''),
          it.tmdbId ?? null,
          String(it.imdbId || ''),
          it.posterUrl ?? null,
          it.backdropUrl ?? null,
          String(it.overview || ''),
          it.criticScore ?? null,
          String(it.criticSource || ''),
          it.imdbRating ?? null,
          Number(it.imdbVotes ?? 0),
          it.audienceScore ?? null,
          String(it.externalUrl || ''),
          String(it.torrentStatus || 'unchecked'),
          Number(it.bestSeeders ?? 0),
          String(it.bestQuality || ''),
          Number(it.bestSizeBytes ?? 0),
          String(it.bestSource || ''),
          String(it.bestMagnet || '').split('&tr=')[0],
          redactSecretUrl(String(it.bestTorrentUrl || '')),
          Number(it.torrentCount ?? 0),
          Number(it.matchedAt ?? 0)
        );
      }
      db.exec('COMMIT');
      playlistsMerged++;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  return { playlistsMerged, playlistsDeleted };
}
