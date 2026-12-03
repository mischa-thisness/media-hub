import path from 'path';
import { Router } from 'express';
import { TtlCache } from '../cache.js';
import {
  findLocalByTmdb,
  getLocalTmdbMap,
  getSetting,
  getShowWatchStats,
  getUserRating,
  listChildren,
  listMediaByCategories,
  listUpNextItems,
  listWatchlist,
  searchLocalLibrary,
} from '../db.js';
import { emitHubEvent } from '../events.js';
import { downloadBookFromMirror, hasConfiguredBookMirrors, searchBookMirrors } from '../bookMirrors.js';
import {
  downloadOpenMediaFile,
  fetchArchiveLiveFlacShelf,
  fetchDoabOapenBooks,
  fetchFossGamesShelf,
  fetchGutendexBooks,
  fetchHomebrewHubShelf,
  fetchLibriVoxShelf,
  fetchNasaUhdShelf,
  fetchOpenCinemaShelf,
  fetchStandardEbooksFeed,
  searchOpenAccessBooks,
} from '../openCatalog.js';
import {
  findFederatedByTmdb,
  forwardDownloadToPeer,
  getFederatedTmdbMap,
  mergeFederatedLibraryByCategories,
  mergeFederatedUpNext,
  searchFederatedLibrary,
} from '../peerMesh.js';
import { DOWNLOADS_TOR, GAME_DOWNLOADS_ROOT, IS_WINDOWS, MEDIA_ROOT } from '../platform.js';
import { getBookExternalRatings, getExternalRatings } from '../ratings.js';
import { scanAllLibraries } from '../scanner.js';
import { fetchEditorialCollections } from '../scout.js';
import { redactSecretUrl } from '../secretUrl.js';
import { queueTorrent, type TorrentEngine } from '../torrentClient.js';
import {
  findBestIndexedTorrent,
  findLocalReleasesForQuery,
  harvestProwlarrReleases,
  isAdultReleaseTitle,
  isLowQualityCamTitle,
  isSuspiciousFakeTorrent,
  listSfwProwlarrIndexers,
  queryCustomSourcesLive,
} from '../torrentIndex.js';
import { fetchJson, formatBytes, getVault } from '../vault.js';

export const discoverRouter = Router();
export const hubActionRouter = Router();

const TMDB_POSTER = 'https://image.tmdb.org/t/p/w500';
const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/w1280';
const TMDB_STILL = 'https://image.tmdb.org/t/p/w780';

// Bounded TTL/LRU cache with Stale-While-Revalidate so Home & Discover stay <5ms even on TTL rollover
const cache = new TtlCache(500);
function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === 'test') {
    return cache.getOrSet(key, ttlMs, fn);
  }
  return cache.getOrSetStale(key, ttlMs, Math.max(ttlMs * 6, 30 * 60_000), fn);
}

function stripHtml(s: string | undefined): string {
  return (s ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function upscaleAppleImg(url: string | undefined): string | null {
  if (!url) return null;
  return url.replace(/\/\d+x\d+[^/]*\.(jpg|png|webp)$/i, '/600x600bb.jpg');
}

function tmdbUrl(route: string, params: Record<string, string | number> = {}): string {
  // Credentials are added by fetchJson (tmdbAuth), in a header when a read access token is set (SEC-21).
  const qs = new URLSearchParams({ language: 'en-US' });
  for (const [k, v] of Object.entries(params)) {
    if (v !== '' && v != null) qs.set(k, String(v));
  }
  return `https://api.themoviedb.org/3${route}?${qs.toString()}`;
}

function mapTmdbCard(
  it: any,
  forcedType?: 'movie' | 'tv',
  localMap?: Record<string, string>,
  sourceMap?: Record<
    string,
    { itemId: string; isRemote: boolean; sourceLabel: string; availableOn: string[]; filesRemoved?: boolean; completed?: boolean }
  >
) {
  const mediaType: 'movie' | 'tv' = forcedType ?? (it.media_type === 'tv' || it.first_air_date ? 'tv' : 'movie');
  const title = it.title || it.name || 'Untitled';
  const year = String(it.release_date || it.first_air_date || '').slice(0, 4);
  const mapKey = `${mediaType}:${it.id}`;
  const srcInfo = sourceMap?.[mapKey];
  const localItemId = srcInfo?.itemId ?? (localMap ? localMap[mapKey] ?? null : null);
  return {
    id: `${mediaType}-${it.id}`,
    tmdbId: Number(it.id),
    mediaType,
    title,
    subtitle: year ? `${mediaType === 'movie' ? 'Movie' : 'TV Series'} · ${year}` : mediaType === 'movie' ? 'Movie' : 'TV Series',
    year,
    overview: it.overview || '',
    rating: typeof it.vote_average === 'number' && it.vote_average > 0 ? Number(it.vote_average.toFixed(1)) : null,
    poster: it.poster_path ? `${TMDB_POSTER}${it.poster_path}` : null,
    backdrop: it.backdrop_path ? `${TMDB_BACKDROP}${it.backdrop_path}` : null,
    localItemId,
    isRemote: Boolean(srcInfo?.isRemote),
    sourceLabel: srcInfo?.sourceLabel ?? null,
    availableOn: srcInfo?.availableOn ?? [],
    filesRemoved: Boolean(srcInfo?.filesRemoved),
    watched: Boolean(srcInfo?.completed),
    query: `${title} ${year}`.trim(),
  };
}

// ============================================================
// 1. CINEMATIC HOME FEED (Jellyfin + Netflix + Apple TV+ Home + Peer Mesh)
// ============================================================
hubActionRouter.get('/home', async (_req, res) => {
  try {
    const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
    const localMap = fedMap.idMap;
    const sourceMap = fedMap.sourceMap;
    const showStats = getShowWatchStats();
    const continueWatching = mergeFederatedUpNext(listUpNextItems(14), 14);
    const localMoviesTvRaw = listMediaByCategories(['movie', 'tv_show'], 24).map((it: any) =>
      it && it.category === 'tv_show' && showStats[it.id] ? { ...it, watchStats: showStats[it.id] } : it
    );
    const localMoviesTv = mergeFederatedLibraryByCategories(localMoviesTvRaw, ['movie', 'tv_show']).slice(0, 36);
    const localBooksAudio = mergeFederatedLibraryByCategories(listMediaByCategories(['audiobook', 'ebook'], 12), ['audiobook', 'ebook']).slice(0, 18);
    const localMusic = mergeFederatedLibraryByCategories(listMediaByCategories(['music_album'], 12), ['music_album']).slice(0, 18);
    const localGames = mergeFederatedLibraryByCategories(listMediaByCategories(['game'], 12), ['game']).slice(0, 18);
    const watchlist = listWatchlist();

    const [tMovies, tTv, netflixMix, topAb, topEb, topMusic, topGames] = await Promise.all([
      cached('home:tmovies', 5 * 60_000, async () => {
        const d = await fetchJson(tmdbUrl('/trending/movie/week'));
        return (d.results ?? []).slice(0, 18);
      }).catch(() => []),
      cached('home:ttv', 5 * 60_000, async () => {
        const d = await fetchJson(tmdbUrl('/trending/tv/week'));
        return (d.results ?? []).slice(0, 18);
      }).catch(() => []),
      cached('home:chan:netflix', 10 * 60_000, () => fetchStreamingChannelMix('netflix')).catch(() => []),
      cached('ab:top', 5 * 60_000, () => fetchAppleRss('topaudiobooks', '', 'audiobook')).catch(() => []),
      cached('eb:paid', 5 * 60_000, () => fetchAppleRss('toppaidebooks', '', 'book')).catch(() => []),
      cached('music:top', 5 * 60_000, () => fetchMusicChart('')).catch(() => []),
      cached('games:featured', 5 * 60_000, () => fetchSteamShelf('featured')).catch(() => []),
    ]);

    const mappedMovies = tMovies.map((x: any) => mapTmdbCard(x, 'movie', localMap, sourceMap));
    const mappedTv = tTv.map((x: any) => mapTmdbCard(x, 'tv', localMap, sourceMap));

    // Hero Carousel: lead with up to 3 playable library movies/shows (local or peer-streamable!), followed by top trending cinema!
    const heroLocal = localMoviesTv
      .filter((x): x is NonNullable<typeof x> => Boolean(x && !x.filesRemoved && (x.backdrop || x.poster)))
      .slice(0, 3)
      .map((x: any) => {
        const st = x.watchStats;
        const whereTag = x.isRemote && x.sourceLabel ? `Stream from ${x.sourceLabel}` : 'Ready in Your Library';
        const badge =
          st && st.watchedEpisodes > 0 && st.nextEpisode
            ? `Up Next · S${String(st.nextEpisode.seasonNum ?? 1).padStart(2, '0')}E${String(st.nextEpisode.episodeNum ?? 1).padStart(2, '0')} (${st.watchedEpisodes}/${st.totalEpisodes} watched)`
            : x.positionSec > 15
            ? 'Continue Watching'
            : whereTag;
        const playEp = st?.nextEpisode;
        return {
          kind: 'local' as const,
          id: x.id,
          tmdbId: x.tmdbId,
          mediaType: x.category === 'movie' ? 'movie' : 'tv',
          title: x.title,
          year: x.year,
          overview: x.overview,
          rating: x.rating,
          genres: x.genres,
          backdrop: x.backdrop || x.poster,
          poster: x.poster,
          badge,
          techBadge: [x.videoRes, x.videoCodec, x.audioCodec].filter(Boolean).join(' · '),
          filePath: playEp?.filePath || x.filePath,
          subtitleUrls: playEp?.subtitleUrls || x.subtitleUrls || [],
          isRemote: Boolean(playEp ? playEp.isRemote : x.isRemote),
          sourceLabel: (playEp ? playEp.sourceLabel : x.sourceLabel) || null,
          nextEpisodeId: playEp?.id || null,
          nextEpisodeTitle: playEp ? `S${String(playEp.seasonNum ?? 1).padStart(2, '0')}E${String(playEp.episodeNum ?? 1).padStart(2, '0')} · ${playEp.title}` : null,
          positionSec: playEp?.positionSec ?? x.positionSec,
          durationSec: playEp?.durationSec ?? x.durationSec,
        };
      });

    const heroDiscover = [...mappedMovies.slice(0, 3), ...mappedTv.slice(0, 2)]
      .filter((x: any) => x.backdrop)
      .slice(0, Math.max(2, 6 - heroLocal.length))
      .map((x: any) => ({
        kind: 'discover' as const,
        id: x.id,
        tmdbId: x.tmdbId,
        mediaType: x.mediaType,
        title: x.title,
        year: x.year,
        overview: x.overview,
        rating: x.rating,
        genres: [],
        backdrop: x.backdrop,
        poster: x.poster,
        badge: x.mediaType === 'movie' ? 'Trending Movie' : 'Trending Series',
        localItemId: x.localItemId,
      }));

    res.json({
      hero: [...heroLocal, ...heroDiscover],
      continueWatching,
      myLibrary: localMoviesTv,
      myMusic: localMusic,
      myBooks: localBooksAudio,
      myGames: localGames,
      watchlist,
      defaultChannel: { provider: 'netflix', items: netflixMix },
      rows: [
        { id: 'trending-movies', title: 'Trending Movies', mediaType: 'movie', aspect: 'poster', items: mappedMovies },
        { id: 'trending-tv', title: 'Trending TV Series', mediaType: 'tv', aspect: 'poster', items: mappedTv },
        { id: 'top-audiobooks', title: 'Top Audiobooks', mediaType: 'audiobook', aspect: 'square', items: topAb.slice(0, 18) },
        { id: 'top-ebooks', title: 'Top eBooks', mediaType: 'book', aspect: 'poster', items: topEb.slice(0, 18) },
        { id: 'top-music', title: 'Top Albums', mediaType: 'music', aspect: 'square', items: topMusic.slice(0, 18) },
        { id: 'top-games', title: 'Featured Games', mediaType: 'game', aspect: 'poster', items: topGames.slice(0, 18) },
      ],
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// 2. MOVIES & TV DISCOVERY + RICH JELLYFIN/TMDB DETAIL VIEWS
// ============================================================
const STREAMING_PROVIDERS: Record<string, string> = {
  netflix: '8',
  max: '1899',
  apple: '350',
  disney: '337',
  prime: '9',
  hulu: '15',
  paramount: '2303|2616|582',
  peacock: '386',
  crunchyroll: '283',
  mubi: '11',
  criterion: '258',
  shudder: '99',
};

export async function fetchStreamingChannelMix(providerKey: string) {
  const pid = STREAMING_PROVIDERS[providerKey];
  if (!pid) return [];
  const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
  const localMap = fedMap.idMap;
  const sourceMap = fedMap.sourceMap;
  const [mRes, tRes] = await Promise.all([
    fetchJson(
      tmdbUrl('/discover/movie', {
        watch_region: 'US',
        with_watch_providers: pid,
        with_watch_monetization_types: 'flatrate',
        sort_by: 'popularity.desc',
      }),
      {},
      9000
    ).catch(() => ({ results: [] })),
    fetchJson(
      tmdbUrl('/discover/tv', {
        watch_region: 'US',
        with_watch_providers: pid,
        with_watch_monetization_types: 'flatrate',
        sort_by: 'popularity.desc',
      }),
      {},
      9000
    ).catch(() => ({ results: [] })),
  ]);
  const movies = (mRes.results ?? []).slice(0, 10).map((x: any) => mapTmdbCard(x, 'movie', localMap, sourceMap));
  const tv = (tRes.results ?? []).slice(0, 10).map((x: any) => mapTmdbCard(x, 'tv', localMap, sourceMap));
  // Interleave movies & shows like Apple TV / Google TV streaming channels!
  const mixed: any[] = [];
  for (let i = 0; i < Math.max(movies.length, tv.length); i++) {
    if (tv[i]) mixed.push(tv[i]);
    if (movies[i]) mixed.push(movies[i]);
  }
  return mixed.slice(0, 20);
}

// Apple TV / Google TV Streaming Channel Hub endpoint (Popular on Netflix / HBO Max / Apple TV+ / Disney+ / etc.)
discoverRouter.get('/channel/:provider', async (req, res) => {
  const key = String(req.params.provider || 'netflix').toLowerCase();
  if (!STREAMING_PROVIDERS[key]) return res.status(400).json({ error: 'Unknown streaming provider', items: [] });
  try {
    const items = await cached(`chan:${key}`, 10 * 60_000, () => fetchStreamingChannelMix(key));
    res.json({ provider: key, items });
  } catch (err: any) {
    res.status(502).json({ error: err.message, items: [] });
  }
});

// Editorial Mood & 4K Reference Collections (HBO Max / Criterion / Apple TV+ style!)
discoverRouter.get('/editorial', async (_req, res) => {
  try {
    const collections = await cached('editorial:all', 30 * 60_000, () => fetchEditorialCollections());
    res.json({ collections });
  } catch (err: any) {
    res.status(502).json({ error: err.message, collections: [] });
  }
});

// Fast 1-Click Inline YouTube Trailer Lookup (cached 24h)
discoverRouter.get('/trailer/:type/:id', async (req, res) => {
  const type = req.params.type === 'tv' ? 'tv' : 'movie';
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid TMDB id' });
  try {
    const trailerKey = await cached(`trailer:${type}:${id}`, 24 * 3600_000, async () => {
      const data = await fetchJson(tmdbUrl(`/${type}/${id}/videos`), {}, 7000);
      const videos: any[] = data.results ?? [];
      const pick =
        videos.find((v) => v.site === 'YouTube' && v.type === 'Trailer' && v.official) ??
        videos.find((v) => v.site === 'YouTube' && v.type === 'Trailer') ??
        videos.find((v) => v.site === 'YouTube' && v.type === 'Teaser') ??
        videos.find((v) => v.site === 'YouTube');
      return pick?.key ?? null;
    });
    res.json({ trailerKey });
  } catch (err: any) {
    res.status(502).json({ error: err.message, trailerKey: null });
  }
});

// External book / audiobook ratings (Open Library community stars + Book Marks critic verdict)
discoverRouter.get('/book-ratings', async (req, res) => {
  const title = String(req.query.title || '').trim();
  const author = String(req.query.author || '').trim();
  if (!title) return res.status(400).json({ error: 'Missing title' });
  try {
    res.json(await getBookExternalRatings({ title, author }));
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

function summarizeReleasesForAvailability(rels: Array<{ title: string; seeders: number; sizeHuman: string; indexer: string }>) {
  if (!rels.length) {
    return { available: false, count: 0, maxSeeders: 0, qualities: [] as string[], bestSizeHuman: '', bestIndexer: '' };
  }
  const qualities = new Set<string>();
  for (const r of rels) {
    const tl = r.title.toLowerCase();
    if (tl.includes('2160p') || tl.includes('4k')) qualities.add('4K');
    if (tl.includes('hdr') || tl.includes('dv')) qualities.add('HDR');
    if (tl.includes('1080p')) qualities.add('1080p');
    if (tl.includes('remux')) qualities.add('REMUX');
    if (tl.includes('flac')) qualities.add('FLAC');
    if (tl.includes('m4b')) qualities.add('M4B');
    if (tl.includes('epub')) qualities.add('EPUB');
  }
  const top = rels[0];
  return {
    available: true,
    count: rels.length,
    maxSeeders: top.seeders,
    qualities: Array.from(qualities).slice(0, 4),
    bestSizeHuman: top.sizeHuman,
    bestIndexer: top.indexer,
  };
}

// Fast Live Availability Probe: Instant (<5ms) Local SQLite FTS5 first + shared-cache Prowlarr warming!
discoverRouter.get('/availability', async (req, res) => {
  const cat = String(req.query.cat || 'movies').toLowerCase();
  const q = String(req.query.q || '').trim();
  const imdbId = typeof req.query.imdbId === 'string' ? req.query.imdbId.trim() : undefined;
  if (!q) return res.json({ available: false, count: 0 });
  if (cat === 'adult') return res.status(400).json({ error: 'Unsupported category' });
  try {
    const isVideoCat = cat === 'movie' || cat === 'movies' || cat === 'tv';
    const filterWatchable = <T extends { title: string }>(list: T[]) =>
      isVideoCat ? list.filter((r) => !isLowQualityCamTitle(r.title)) : list;

    // 1. Instant (<5ms) local SQLite FTS5 lookup! If we already have strong seeded local matches,
    // return immediately AND warm live Prowlarr into shared cache in the background so "Pick Release" is also instant!
    const localRels = filterWatchable(findLocalReleasesForQuery({ q, cat, imdbId, limit: 35 }));
    const seededLocal = localRels.filter((r) => r.seeders > 0);
    if (seededLocal.length >= 2) {
      // Warm shared Prowlarr cache quietly without blocking modal open
      if (process.env.NODE_ENV !== 'test') {
        searchProwlarrTorrents(q, cat).catch(() => {});
      }
      return res.json(summarizeReleasesForAvailability(seededLocal));
    }

    const summary = await cached(`avail:${cat}:${q.toLowerCase()}`, 10 * 60_000, async () => {
      const rels = filterWatchable(await searchProwlarrTorrents(q, cat));
      if (rels.length > 0) {
        return summarizeReleasesForAvailability(rels);
      }
      if (localRels.length > 0) {
        return summarizeReleasesForAvailability(localRels);
      }
      const localMatch = findBestIndexedTorrent({ title: q, mediaType: cat, imdbId });
      if (localMatch.matched && localMatch.best) {
        const b = localMatch.best;
        const quals = [b.quality, b.hdr].filter(Boolean);
        return {
          available: true,
          count: localMatch.count,
          maxSeeders: b.seeders,
          qualities: quals,
          bestSizeHuman: b.sizeHuman,
          bestIndexer: `${b.source} (Local Index)`,
        };
      }
      return { available: false, count: 0, maxSeeders: 0, qualities: [], bestSizeHuman: '', bestIndexer: '' };
    });
    res.json(summary);
  } catch {
    res.json({ available: false, count: 0 });
  }
});

const MOVIE_GENRES: Record<string, string> = {
  action: '28',
  scifi: '878',
  thriller: '53',
  comedy: '35',
  drama: '18',
  horror: '27',
  animation: '16',
  documentary: '99',
  crime: '80',
  fantasy: '14',
  adventure: '12',
};

const TV_GENRES: Record<string, string> = {
  scifi: '10765',
  drama: '18',
  crime: '80',
  comedy: '35',
  action: '10759',
  animation: '16',
  documentary: '99',
  mystery: '9648',
};

function computeDateWindow(recency: string): { gte?: string; lte?: string } {
  const now = new Date();
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  if (recency === '30d') {
    const start = new Date(now.getTime() - 30 * 86400_000);
    return { gte: fmt(start), lte: fmt(now) };
  }
  if (recency === '90d') {
    const start = new Date(now.getTime() - 90 * 86400_000);
    return { gte: fmt(start), lte: fmt(now) };
  }
  if (recency === '2026') return { gte: '2026-01-01', lte: '2026-12-31' };
  if (recency === '2025') return { gte: '2025-01-01', lte: '2025-12-31' };
  if (recency === '2020s') return { gte: '2020-01-01', lte: fmt(now) };
  if (recency === '2010s') return { gte: '2010-01-01', lte: '2019-12-31' };
  if (recency === '2000s') return { gte: '2000-01-01', lte: '2009-12-31' };
  if (recency === 'classic') return { lte: '1999-12-31' };
  return {};
}

function buildFilteredTmdbParams(opts: {
  kind: 'movie' | 'tv';
  shelf: string;
  provider: string;
  recency: string;
  sort: string;
  minRating: string;
  page: number;
}): { route: string; params: Record<string, string | number> } {
  const { kind, shelf, provider, recency, sort, minRating, page } = opts;
  const genres = kind === 'movie' ? MOVIE_GENRES : TV_GENRES;
  const hasFilters = Boolean(provider || recency || minRating || (sort && sort !== 'popular'));

  // Fast native curated list endpoints when no custom filters/sort are applied
  if (!hasFilters && !genres[shelf]) {
    if (shelf === 'trending') return { route: `/trending/${kind}/week`, params: { page } };
    if (shelf === 'popular') return { route: `/${kind}/popular`, params: { page } };
    if (shelf === 'top_rated') return { route: `/${kind}/top_rated`, params: { page } };
    if (kind === 'movie' && shelf === 'now_playing') return { route: '/movie/now_playing', params: { page } };
    if (kind === 'movie' && shelf === 'upcoming') return { route: '/movie/upcoming', params: { page } };
    if (kind === 'tv' && shelf === 'on_the_air') return { route: '/tv/on_the_air', params: { page } };
  }

  const dateKey = kind === 'movie' ? 'primary_release_date' : 'first_air_date';
  const sortMap: Record<string, string> = {
    popular: 'popularity.desc',
    newest: `${dateKey}.desc`,
    rating: 'vote_average.desc',
    votes: 'vote_count.desc',
    revenue: kind === 'movie' ? 'revenue.desc' : 'popularity.desc',
  };

  const params: Record<string, string | number> = {
    page,
    sort_by: sortMap[sort] ?? 'popularity.desc',
  };

  if (genres[shelf]) params.with_genres = genres[shelf];
  if (provider && STREAMING_PROVIDERS[provider]) {
    params.watch_region = 'US';
    params.with_watch_providers = STREAMING_PROVIDERS[provider];
    params.with_watch_monetization_types = 'flatrate';
  }

  const win = computeDateWindow(recency);
  if (win.gte) params[`${dateKey}.gte`] = win.gte;
  if (win.lte) params[`${dateKey}.lte`] = win.lte;
  if (sort === 'newest' && !win.lte) {
    params[`${dateKey}.lte`] = new Date().toISOString().slice(0, 10);
    params['vote_count.gte'] = 10;
  }
  if (sort === 'rating') {
    params['vote_count.gte'] = provider ? 80 : 250;
  }
  if (minRating && Number(minRating) > 0) {
    params['vote_average.gte'] = Number(minRating);
    params['vote_count.gte'] = Math.max(Number(params['vote_count.gte'] ?? 0), 40);
  }
  if (shelf === 'top_rated' && !sort) {
    params.sort_by = 'vote_average.desc';
    params['vote_count.gte'] = 250;
  }

  return { route: `/discover/${kind}`, params };
}

discoverRouter.get('/movies', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const shelf = String(req.query.shelf ?? 'trending');
    const provider = String(req.query.provider ?? '').trim();
    const recency = String(req.query.recency ?? '').trim();
    const sort = String(req.query.sort ?? 'popular').trim();
    const minRating = String(req.query.minRating ?? '').trim();
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);

    if (shelf === 'open_cinema') {
      return res.json(await fetchOpenCinemaShelf('movie', q, page));
    }
    if (shelf === 'nasa_uhd') {
      return res.json(await fetchNasaUhdShelf('movie', q, page));
    }

    const fedMap = getFederatedTmdbMap(getLocalTmdbMap());

    const data = q
      ? await fetchJson(tmdbUrl('/search/movie', { query: q, page }))
      : await cached(`mov:${shelf}:${provider}:${recency}:${sort}:${minRating}:${page}`, 5 * 60_000, () => {
          const reqSpec = buildFilteredTmdbParams({ kind: 'movie', shelf, provider, recency, sort, minRating, page });
          return fetchJson(tmdbUrl(reqSpec.route, reqSpec.params));
        });
    const items = (data.results ?? []).map((x: any) => mapTmdbCard(x, 'movie', fedMap.idMap, fedMap.sourceMap));
    res.json({ items, page: data.page ?? page, totalPages: Math.min(25, data.total_pages ?? 1) });
  } catch (err: any) {
    res.status(502).json({ error: err.message, items: [] });
  }
});

discoverRouter.get('/tv', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const shelf = String(req.query.shelf ?? 'trending');
    const provider = String(req.query.provider ?? '').trim();
    const recency = String(req.query.recency ?? '').trim();
    const sort = String(req.query.sort ?? 'popular').trim();
    const minRating = String(req.query.minRating ?? '').trim();
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);

    if (shelf === 'open_tv') {
      return res.json(await fetchOpenCinemaShelf('tv', q, page));
    }
    if (shelf === 'nasa_uhd') {
      return res.json(await fetchNasaUhdShelf('tv', q, page));
    }

    const fedMap = getFederatedTmdbMap(getLocalTmdbMap());

    const data = q
      ? await fetchJson(tmdbUrl('/search/tv', { query: q, page }))
      : await cached(`tv:${shelf}:${provider}:${recency}:${sort}:${minRating}:${page}`, 5 * 60_000, () => {
          const reqSpec = buildFilteredTmdbParams({ kind: 'tv', shelf, provider, recency, sort, minRating, page });
          return fetchJson(tmdbUrl(reqSpec.route, reqSpec.params));
        });
    const items = (data.results ?? []).map((x: any) => mapTmdbCard(x, 'tv', fedMap.idMap, fedMap.sourceMap));
    res.json({ items, page: data.page ?? page, totalPages: Math.min(25, data.total_pages ?? 1) });
  } catch (err: any) {
    res.status(502).json({ error: err.message, items: [] });
  }
});

// Rich Jellyfin-grade Cinema Detail View (Cast, Trailer, Similar, Seasons, & Local Library Match!)
discoverRouter.get('/detail/:type/:id', async (req, res) => {
  const type = req.params.type === 'tv' ? 'tv' : 'movie';
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid TMDB id' });

  try {
    const data = await cached(`detail:${type}:${id}`, 10 * 60_000, async () => {
      try {
        return await fetchJson(
          tmdbUrl(`/${type}/${id}`, { append_to_response: 'credits,videos,recommendations,external_ids,watch/providers' }),
          {},
          14000
        );
      } catch {
        return await fetchJson(tmdbUrl(`/${type}/${id}`, { append_to_response: 'credits,videos,external_ids' }), {}, 14000);
      }
    });
    const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
    const localMap = fedMap.idMap;
    const fedMatch = findFederatedByTmdb(id, type === 'movie' ? 'movie' : 'tv_show', findLocalByTmdb(id, type === 'movie' ? 'movie' : 'tv_show'));
    const localItem = fedMatch.item;
    const localEpisodes = fedMatch.episodes;

    const imdbId = data.external_ids?.imdb_id || data.imdb_id || null;
    const title = data.title || data.name || 'Untitled';
    const year = String(data.release_date || data.first_air_date || '').slice(0, 4);

    // Fetch live IMDb (0ms local SQLite + Cinemeta), Rotten Tomatoes, Metacritic & Awards in parallel
    const externalRatings = await getExternalRatings({ imdbId, title, year, type });

    const usProviders = data['watch/providers']?.results?.US ?? {};
    const watchProviders = (usProviders.flatrate ?? []).slice(0, 6).map((p: any) => ({
      id: p.provider_id,
      name: p.provider_name,
      logo: p.logo_path ? `https://image.tmdb.org/t/p/w92${p.logo_path}` : null,
    }));

    const videos: any[] = data.videos?.results ?? [];
    const trailer =
      videos.find((v) => v.site === 'YouTube' && v.type === 'Trailer' && v.official) ??
      videos.find((v) => v.site === 'YouTube' && v.type === 'Trailer') ??
      videos.find((v) => v.site === 'YouTube');

    const cast = (data.credits?.cast ?? []).slice(0, 14).map((c: any) => ({
      id: c.id,
      name: c.name,
      character: c.character || '',
      photo: c.profile_path ? `${TMDB_POSTER}${c.profile_path}` : null,
    }));

    const directors = (
      type === 'movie'
        ? (data.credits?.crew ?? []).filter((c: any) => c.job === 'Director')
        : data.created_by?.length
        ? data.created_by
        : (data.credits?.crew ?? []).filter((c: any) => c.job === 'Executive Producer')
    )
      .slice(0, 4)
      .map((d: any) => ({
        id: Number(d.id),
        name: String(d.name || ''),
        job: type === 'movie' ? 'Director' : 'Creator',
        photo: d.profile_path ? `${TMDB_POSTER}${d.profile_path}` : null,
      }))
      .filter((d: any) => d.id && d.name);

    // TMDB Franchise / Collection (e.g., Dune Collection, Spider-Man, Blade Runner)
    let collection: { id: number; name: string; parts: any[] } | null = null;
    if (type === 'movie' && data.belongs_to_collection?.id) {
      const colId = Number(data.belongs_to_collection.id);
      const colData = await cached(`col:${colId}`, 30 * 60_000, () =>
        fetchJson(tmdbUrl(`/collection/${colId}`), {}, 7000).catch(() => null)
      );
      if (colData?.parts?.length > 1) {
        collection = {
          id: colId,
          name: colData.name || data.belongs_to_collection.name,
          parts: colData.parts
            .sort((a: any, b: any) => String(a.release_date || '9999').localeCompare(String(b.release_date || '9999')))
            .map((p: any) => mapTmdbCard(p, 'movie', localMap, fedMap.sourceMap)),
        };
      }
    }

    const userRating = getUserRating(`${type}:${id}`);

    const recPool = (data.recommendations?.results?.length ? data.recommendations.results : data.similar?.results) ?? [];
    const similar = recPool.slice(0, 12).map((x: any) => mapTmdbCard(x, type, localMap, fedMap.sourceMap));

    const seasons =
      type === 'tv'
        ? (data.seasons ?? [])
            .filter((s: any) => s.season_number > 0)
            .map((s: any) => ({
              seasonNumber: s.season_number,
              name: s.name,
              episodeCount: s.episode_count,
              airDate: s.air_date || '',
              poster: s.poster_path ? `${TMDB_POSTER}${s.poster_path}` : null,
            }))
        : [];

    res.json({
      tmdbId: id,
      imdbId,
      mediaType: type,
      title,
      tagline: data.tagline || '',
      year,
      releaseDate: data.release_date || data.first_air_date || '',
      runtime: data.runtime || data.episode_run_time?.[0] || 0,
      status: data.status || '',
      rating: typeof data.vote_average === 'number' && data.vote_average > 0 ? Number(data.vote_average.toFixed(1)) : null,
      voteCount: data.vote_count ?? 0,
      externalRatings,
      watchProviders,
      genres: (data.genres ?? []).map((g: any) => g.name),
      overview: data.overview || '',
      poster: data.poster_path ? `${TMDB_POSTER}${data.poster_path}` : null,
      backdrop: data.backdrop_path ? `${TMDB_BACKDROP}${data.backdrop_path}` : null,
      trailerKey: trailer?.key ?? null,
      cast,
      directors,
      collection,
      userRating,
      seasons,
      similar,
      localItem,
      localEpisodes,
    });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

discoverRouter.get('/person/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Invalid person id' });
  try {
    const data = await cached(`person:${id}`, 30 * 60_000, () =>
      fetchJson(tmdbUrl(`/person/${id}`, { append_to_response: 'combined_credits' }))
    );
    const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
    const localMap = fedMap.idMap;
    const rawCredits: any[] = [
      ...(data.combined_credits?.cast ?? []),
      ...(data.combined_credits?.crew ?? []).filter((c: any) => c.job === 'Director'),
    ];
    const seenM = new Set<number>();
    const seenT = new Set<number>();
    const movies = rawCredits
      .filter((x) => x.media_type === 'movie' && x.id && !x.adult && !isAdultReleaseTitle(x.title || ''))
      .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
      .filter((x) => {
        if (seenM.has(x.id)) return false;
        seenM.add(x.id);
        return true;
      })
      .slice(0, 24)
      .map((x) => mapTmdbCard(x, 'movie', localMap, fedMap.sourceMap));

    const tv = rawCredits
      .filter((x) => x.media_type === 'tv' && x.id && !x.adult && !isAdultReleaseTitle(x.name || ''))
      .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
      .filter((x) => {
        if (seenT.has(x.id)) return false;
        seenT.add(x.id);
        return true;
      })
      .slice(0, 24)
      .map((x) => mapTmdbCard(x, 'tv', localMap, fedMap.sourceMap));

    res.json({
      id: data.id,
      name: data.name || '',
      biography: data.biography || '',
      knownFor: data.known_for_department || '',
      photo: data.profile_path ? `${TMDB_POSTER}${data.profile_path}` : null,
      movies,
      tv,
    });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

discoverRouter.get('/detail/tv/:id/season/:num', async (req, res) => {
  const id = Number(req.params.id);
  const num = Number(req.params.num);
  if (!Number.isFinite(id) || !Number.isFinite(num)) return res.status(400).json({ error: 'Invalid params' });
  try {
    const data = await cached(`season:${id}:${num}`, 10 * 60_000, () => fetchJson(tmdbUrl(`/tv/${id}/season/${num}`)));
    const fedShow = findFederatedByTmdb(id, 'tv_show', findLocalByTmdb(id, 'tv_show'));
    const localEps = fedShow.episodes;
    const epMap = new Map<string, any>();
    for (const ep of localEps) {
      if (ep) epMap.set(`${ep.seasonNum}:${ep.episodeNum}`, ep);
    }

    const episodes = (data.episodes ?? []).map((e: any) => {
      const localEp = epMap.get(`${e.season_number}:${e.episode_number}`) ?? null;
      return {
        seasonNumber: e.season_number,
        episodeNumber: e.episode_number,
        name: e.name || `Episode ${e.episode_number}`,
        overview: e.overview || '',
        airDate: e.air_date || '',
        runtime: e.runtime || 0,
        rating: typeof e.vote_average === 'number' && e.vote_average > 0 ? Number(e.vote_average.toFixed(1)) : null,
        still: e.still_path ? `${TMDB_STILL}${e.still_path}` : null,
        localItem: localEp,
      };
    });
    res.json({ seasonNumber: num, name: data.name || `Season ${num}`, episodes });
  } catch (err: any) {
    res.status(502).json({ error: err.message, episodes: [] });
  }
});

// Actor / Person Filmography (click any cast member in any Movie/TV detail view!)
discoverRouter.get('/person/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid person id' });
  try {
    const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
    const localMap = fedMap.idMap;
    const data = await cached(`person:${id}`, 10 * 60_000, () =>
      fetchJson(tmdbUrl(`/person/${id}`, { append_to_response: 'combined_credits' }))
    );
    const seen = new Set<string>();
    const credits = (data.combined_credits?.cast ?? [])
      .filter((c: any) => (c.media_type === 'movie' || c.media_type === 'tv') && c.poster_path)
      .sort((a: any, b: any) => (b.popularity ?? 0) - (a.popularity ?? 0))
      .filter((c: any) => {
        const k = `${c.media_type}:${c.id}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 36)
      .map((c: any) => mapTmdbCard(c, c.media_type, localMap, fedMap.sourceMap));

    res.json({
      id: data.id,
      name: data.name,
      biography: data.biography || '',
      birthday: data.birthday || '',
      placeOfBirth: data.place_of_birth || '',
      photo: data.profile_path ? `${TMDB_POSTER}${data.profile_path}` : null,
      credits,
    });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

// ============================================================
// 3. AUDIOBOOKS & EBOOKS (Apple Books Charts + OpenLibrary + User-Configured Book Mirrors)
// ============================================================
async function fetchAppleRss(feed: 'topaudiobooks' | 'toppaidebooks' | 'topfreeebooks', genreId: string, mode: 'book' | 'audiobook') {
  const url = `https://itunes.apple.com/us/rss/${feed}/limit=50${genreId ? `/genre=${genreId}` : ''}/json`;
  const data = await fetchJson(url, {}, 12000);
  const raw = data?.feed?.entry;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.map((e: any) => {
    const imgs = Array.isArray(e['im:image']) ? e['im:image'] : [];
    const bestImg = imgs[imgs.length - 1]?.label;
    const rawTitle = String(e['im:name']?.label ?? 'Untitled');
    const cleanTitle = rawTitle.replace(/\s*\(Unabridged\)\s*/gi, '').trim();
    const author = String(e['im:artist']?.label ?? '');
    const cat = String(e.category?.attributes?.label ?? '');
    const relDate = String(e['im:releaseDate']?.label ?? '').slice(0, 4);
    const idVal = String(e.id?.attributes?.['im:id'] ?? rawTitle);
    return {
      id: `apple-${mode}-${idVal}`,
      mediaType: mode,
      title: cleanTitle,
      subtitle: author,
      year: relDate,
      genre: cat,
      overview: stripHtml(e.summary?.label),
      poster: upscaleAppleImg(bestImg),
      query: `${cleanTitle} ${author}`.trim(),
    };
  });
}

const AUDIOBOOK_SHELVES: Record<string, { genreId?: string; prowlarr?: boolean }> = {
  top: {},
  scifi: { genreId: '50000055' },
  fiction: { genreId: '50000040' },
  mystery: { genreId: '50000051' },
  nonfiction: { genreId: '50000052' },
  business: { genreId: '50000043' },
  biography: { genreId: '50000042' },
  history: { genreId: '50000049' },
  science: { genreId: '50000054' },
  classics: { genreId: '50000045' },
  comedy: { genreId: '50000046' },
  prowlarr: { prowlarr: true },
};

const EBOOK_SHELVES: Record<
  string,
  { feed?: 'toppaidebooks' | 'topfreeebooks'; genreId?: string; olSubject?: string; olQuery?: string; olTrending?: boolean; prowlarr?: boolean }
> = {
  paid: { feed: 'toppaidebooks', olSubject: 'bestsellers' },
  free: { feed: 'topfreeebooks', olSubject: 'accessible_book' },
  trending: { olTrending: true },
  new_releases: { olQuery: 'first_publish_year:[2024 TO 2026]' },
  fiction: { olSubject: 'fiction' },
  scifi: { olSubject: 'science_fiction' },
  fantasy: { olSubject: 'fantasy' },
  mystery: { olSubject: 'mystery' },
  thriller: { olSubject: 'thriller' },
  horror: { olSubject: 'horror' },
  historical: { olSubject: 'historical_fiction' },
  history: { olSubject: 'history' },
  biography: { olSubject: 'biography' },
  science: { olSubject: 'science' },
  cs_ai: { olQuery: '"machine learning" OR "artificial intelligence" OR "computer science" OR "software engineering"' },
  physics: { olSubject: 'physics' },
  psychology: { olSubject: 'psychology' },
  philosophy: { olSubject: 'philosophy' },
  business: { olSubject: 'business' },
  selfhelp: { olSubject: 'self-help' },
  classics: { olSubject: 'classic_literature' },
  graphic: { olSubject: 'graphic_novels' },
  true_crime: { olSubject: 'true_crime' },
  prowlarr: { prowlarr: true },
};

async function fetchOpenLibraryCatalog(opts: {
  subject?: string;
  query?: string;
  sort: string;
  page: number;
  mode: 'book' | 'audiobook';
}) {
  const sortParam = opts.sort === 'rating' ? 'rating' : opts.sort === 'newest' ? 'new' : 'readinglog';
  const qs = new URLSearchParams({
    limit: '36',
    page: String(opts.page),
    sort: sortParam,
    language: 'eng',
    fields: 'key,title,author_name,first_publish_year,cover_i,ratings_average,ratings_count',
  });
  if (opts.subject) qs.set('subject', opts.subject);
  if (opts.query) qs.set('q', opts.query);
  const data = await fetchJson(`https://openlibrary.org/search.json?${qs.toString()}`, { headers: { 'User-Agent': 'MediaHub/2.0' } }, 14000);
  const items = (data.docs ?? [])
    .filter((d: any) => d.title && d.cover_i)
    .map((d: any) => ({
      id: `ol-${opts.mode}-${d.key ?? d.title}`,
      mediaType: opts.mode,
      title: d.title,
      subtitle: Array.isArray(d.author_name) ? d.author_name.slice(0, 2).join(', ') : '',
      year: d.first_publish_year ? String(d.first_publish_year) : '',
      rating: typeof d.ratings_average === 'number' && d.ratings_average > 0 ? Number((d.ratings_average * 2).toFixed(1)) : null,
      poster: `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg`,
      query: `${d.title} ${Array.isArray(d.author_name) ? d.author_name[0] ?? '' : ''}`.trim(),
    }));
  const totalPages = Math.min(25, Math.max(1, Math.ceil((data.numFound ?? items.length) / 36)));
  return { items, page: opts.page, totalPages };
}

discoverRouter.get('/books', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const mode: 'book' | 'audiobook' = req.query.mode === 'audiobook' ? 'audiobook' : 'book';
    const shelf = String(req.query.shelf ?? (mode === 'audiobook' ? 'top' : 'paid'));
    const sort = String(req.query.sort ?? 'popular').trim();
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const { prowlarrKey } = getVault();

    // Direct Open-Access / Public-Domain Shelves (support both browsing & search!)
    if (mode === 'audiobook' && shelf === 'librivox') {
      return res.json(await fetchLibriVoxShelf(q, page));
    }
    if (mode === 'book' && shelf === 'gutenberg') {
      return res.json(await fetchGutendexBooks(q, page));
    }
    if (mode === 'book' && shelf === 'standard_ebooks') {
      const items = await fetchStandardEbooksFeed(q);
      return res.json({ items, page: 1, totalPages: 1 });
    }
    if (mode === 'book' && shelf === 'open_academic') {
      return res.json(await fetchDoabOapenBooks(q, page));
    }

    if (q) {
      if (mode === 'audiobook') {
        const [itData, olData] = await Promise.all([
          page === 1
            ? fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=audiobook&limit=32`, {}, 10000).catch(() => ({ results: [] }))
            : Promise.resolve({ results: [] }),
          fetchJson(
            `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=28&page=${page}&fields=key,title,author_name,first_publish_year,cover_i,ratings_average`,
            { headers: { 'User-Agent': 'MediaHub/2.0' } },
            10000
          ).catch(() => ({ docs: [] })),
        ]);
        const seen = new Set<string>();
        const items: any[] = [];
        for (const a of itData.results ?? []) {
          const title = String(a.collectionName ?? 'Untitled').replace(/\s*\(Unabridged\)\s*/gi, '').trim();
          const author = String(a.artistName ?? '');
          const k = `${title.toLowerCase().slice(0, 35)}|${author.toLowerCase().slice(0, 20)}`;
          if (seen.has(k)) continue;
          seen.add(k);
          items.push({
            id: `itunes-ab-${a.collectionId}`,
            mediaType: 'audiobook',
            title,
            subtitle: author,
            year: String(a.releaseDate ?? '').slice(0, 4),
            genre: a.primaryGenreName ?? '',
            overview: stripHtml(a.description),
            poster: upscaleAppleImg(a.artworkUrl100),
            query: `${title} ${author}`.trim(),
          });
        }
        for (const d of olData.docs ?? []) {
          const title = String(d.title ?? 'Untitled');
          const author = Array.isArray(d.author_name) ? d.author_name.slice(0, 2).join(', ') : '';
          const k = `${title.toLowerCase().slice(0, 35)}|${author.toLowerCase().slice(0, 20)}`;
          if (seen.has(k)) continue;
          seen.add(k);
          items.push({
            id: `ol-ab-${d.key ?? title}`,
            mediaType: 'audiobook',
            title,
            subtitle: author,
            year: d.first_publish_year ? String(d.first_publish_year) : '',
            rating: typeof d.ratings_average === 'number' ? Number((d.ratings_average * 2).toFixed(1)) : null,
            poster: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : null,
            query: `${title} ${author}`.trim(),
          });
        }
        return res.json({ items: items.slice(0, 48), page, totalPages: Math.min(10, Math.max(1, Math.ceil((olData.numFound ?? 0) / 28))) });
      }

      const [itBooks, olBooks] = await Promise.all([
        page === 1
          ? fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=ebook&limit=24`, {}, 10000).catch(() => ({ results: [] }))
          : Promise.resolve({ results: [] }),
        fetchJson(
          `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&limit=36&page=${page}&fields=key,title,author_name,first_publish_year,cover_i,ratings_average`,
          { headers: { 'User-Agent': 'MediaHub/2.0' } },
          10000
        ).catch(() => ({ docs: [] })),
      ]);
      const seen = new Set<string>();
      const items: any[] = [];
      for (const b of itBooks.results ?? []) {
        const title = String(b.trackName ?? 'Untitled');
        const author = String(b.artistName ?? '');
        const k = `${title.toLowerCase().slice(0, 35)}|${author.toLowerCase().slice(0, 20)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        items.push({
          id: `itunes-bk-${b.trackId}`,
          mediaType: 'book',
          title,
          subtitle: author,
          year: String(b.releaseDate ?? '').slice(0, 4),
          rating: typeof b.averageUserRating === 'number' ? Number((b.averageUserRating * 2).toFixed(1)) : null,
          genre: Array.isArray(b.genres) ? b.genres[0] : '',
          overview: stripHtml(b.description),
          poster: upscaleAppleImg(b.artworkUrl100),
          query: `${title} ${author}`.trim(),
        });
      }
      for (const d of olBooks.docs ?? []) {
        const title = String(d.title ?? 'Untitled');
        const author = Array.isArray(d.author_name) ? d.author_name.slice(0, 2).join(', ') : '';
        const k = `${title.toLowerCase().slice(0, 35)}|${author.toLowerCase().slice(0, 20)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        items.push({
          id: String(d.key ?? title),
          mediaType: 'book',
          title,
          subtitle: author,
          year: d.first_publish_year ? String(d.first_publish_year) : '',
          rating: typeof d.ratings_average === 'number' ? Number((d.ratings_average * 2).toFixed(1)) : null,
          poster: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : null,
          query: `${title} ${author}`.trim(),
        });
      }
      return res.json({ items: items.slice(0, 54), page, totalPages: Math.min(20, Math.max(1, Math.ceil((olBooks.numFound ?? 0) / 36))) });
    }

    if (mode === 'audiobook') {
      const def = AUDIOBOOK_SHELVES[shelf] ?? AUDIOBOOK_SHELVES.top;
      if (def.prowlarr) {
        const raw = await fetchJson(
          `${getProwlarrBaseUrl()}/api/v1/search?query=audiobook&categories=3030&categories=3000&categories=8000&type=search`,
          { headers: { 'X-Api-Key': prowlarrKey } },
          16000,
          0
        );
        const items = (Array.isArray(raw) ? raw : [])
          .filter((r: any) => !isAdultProwlarrRelease(r))
          .sort((a: any, b: any) => (b.seeders ?? 0) - (a.seeders ?? 0))
          .slice(0, 60)
          .map((r: any) => ({
            id: r.guid || r.title,
            mediaType: 'audiobook',
            kind: 'torrent',
            title: r.title,
            subtitle: `${r.indexer ?? 'Indexer'} · ${r.seeders ?? 0} seeders · ${formatBytes(r.size ?? 0)}`,
            year: (r.publishDate ?? '').slice(0, 10),
            seeders: r.seeders ?? 0,
            size: r.size ?? 0,
            indexer: r.indexer ?? '',
            magnetUrl: redactSecretUrl(r.magnetUrl || ''),
            downloadUrl: redactSecretUrl(r.downloadUrl || ''),
            poster: null,
          }));
        return res.json({ items, page: 1, totalPages: 1 });
      }
      // Page 1 = Apple Books Top 50 Chart; Pages 2+ seamlessly paginate into OpenLibrary's matching genre!
      if (page === 1) {
        const items = await cached(`ab:${shelf}`, 5 * 60_000, () => fetchAppleRss('topaudiobooks', def.genreId ?? '', 'audiobook'));
        return res.json({ items, page: 1, totalPages: 15 });
      }
      const olMap: Record<string, string> = {
        top: 'fiction',
        scifi: 'science_fiction',
        fiction: 'fiction',
        mystery: 'mystery',
        nonfiction: 'nonfiction',
        business: 'business',
        biography: 'biography',
        history: 'history',
        science: 'science',
        classics: 'classic_literature',
        comedy: 'humor',
      };
      const resOl = await cached(`ab:ol:${shelf}:${sort}:${page}`, 5 * 60_000, () =>
        fetchOpenLibraryCatalog({ subject: olMap[shelf] ?? 'fiction', sort, page: page - 1, mode: 'audiobook' })
      );
      return res.json({ ...resOl, page });
    }

    // eBooks (Bottomless 24-Shelf Paginated Catalog!)
    const def = EBOOK_SHELVES[shelf] ?? EBOOK_SHELVES.paid;
    if (def.prowlarr) {
      const raw = await fetchJson(
        `${getProwlarrBaseUrl()}/api/v1/search?query=epub&categories=7000&categories=7020&categories=8000&type=search`,
        { headers: { 'X-Api-Key': prowlarrKey } },
        16000,
        0
      );
      const items = (Array.isArray(raw) ? raw : [])
        .filter((r: any) => !isAdultProwlarrRelease(r))
        .sort((a: any, b: any) => (b.seeders ?? 0) - (a.seeders ?? 0))
        .slice(0, 60)
        .map((r: any) => ({
          id: r.guid || r.title,
          mediaType: 'book',
          kind: 'torrent',
          title: r.title,
          subtitle: `${r.indexer ?? 'Indexer'} · ${r.seeders ?? 0} seeders · ${formatBytes(r.size ?? 0)}`,
          year: (r.publishDate ?? '').slice(0, 10),
          seeders: r.seeders ?? 0,
          size: r.size ?? 0,
          indexer: r.indexer ?? '',
          magnetUrl: redactSecretUrl(r.magnetUrl || ''),
          downloadUrl: redactSecretUrl(r.downloadUrl || ''),
          poster: null,
        }));
      return res.json({ items, page: 1, totalPages: 1 });
    }

    if (def.olTrending) {
      const period = page === 1 ? 'weekly' : page === 2 ? 'monthly' : page === 3 ? 'yearly' : 'forever';
      const items = await cached(`eb:trending:${period}`, 5 * 60_000, async () => {
        const data = await fetchJson(`https://openlibrary.org/trending/${period}.json?limit=48`, { headers: { 'User-Agent': 'MediaHub/2.0' } }, 12000);
        return (data.works ?? [])
          .filter((d: any) => d.cover_i)
          .map((d: any) => ({
            id: String(d.key ?? d.title),
            mediaType: 'book',
            title: d.title ?? 'Untitled',
            subtitle: Array.isArray(d.author_name) ? d.author_name.slice(0, 2).join(', ') : '',
            year: d.first_publish_year ? String(d.first_publish_year) : '',
            poster: `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg`,
            query: `${d.title ?? ''} ${Array.isArray(d.author_name) ? d.author_name[0] ?? '' : ''}`.trim(),
          }));
      });
      return res.json({ items, page, totalPages: 4 });
    }

    if (def.feed && page === 1 && sort === 'popular') {
      const items = await cached(`eb:${shelf}`, 5 * 60_000, () => fetchAppleRss(def.feed!, def.genreId ?? '', 'book'));
      return res.json({ items, page: 1, totalPages: 20 });
    }

    const resOl = await cached(`eb:ol:${shelf}:${sort}:${page}`, 5 * 60_000, () =>
      fetchOpenLibraryCatalog({
        subject: def.olSubject,
        query: def.olQuery,
        sort,
        page: def.feed && sort === 'popular' ? Math.max(1, page - 1) : page,
        mode: 'book',
      })
    );
    res.json({ ...resOl, page });
  } catch (err: any) {
    res.status(502).json({ error: err.message, items: [] });
  }
});

// Direct User-Configured Book Mirror Search (returns empty cleanly until user adds book mirrors in Settings)
discoverRouter.get('/book-mirrors', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const configured = hasConfiguredBookMirrors();
  const releases = configured ? await searchBookMirrors(q) : [];
  res.json({ releases, configured });
});

// Direct Open-Access eBook Search (Standard Ebooks + Project Gutenberg + DOAB + OAPEN)
discoverRouter.get('/open-books', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  try {
    const releases = await searchOpenAccessBooks(q);
    res.json({ releases });
  } catch (err: any) {
    res.status(502).json({ error: err.message, releases: [] });
  }
});

// ============================================================
// 4. MUSIC DISCOVERY (Apple Music / iTunes Genre Charts + Album Tracklist)
// ============================================================
const MUSIC_GENRES: Record<string, string> = {
  top: '',
  electronic: '7',
  hiphop: '18',
  rock: '21',
  alternative: '20',
  pop: '14',
  jazz: '11',
  classical: '5',
  soundtrack: '16',
  rnb: '15',
  metal: '1153',
  indie: '1004',
};

async function fetchMusicChart(genreId: string) {
  const url = `https://itunes.apple.com/us/rss/topalbums/limit=48${genreId ? `/genre=${genreId}` : ''}/json`;
  const data = await fetchJson(url, {}, 12000);
  const raw = data?.feed?.entry;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.map((e: any) => {
    const imgs = Array.isArray(e['im:image']) ? e['im:image'] : [];
    const bestImg = imgs[imgs.length - 1]?.label;
    const title = String(e['im:name']?.label ?? 'Untitled');
    const artist = String(e['im:artist']?.label ?? '');
    const idVal = String(e.id?.attributes?.['im:id'] ?? title);
    return {
      id: idVal,
      collectionId: idVal,
      mediaType: 'music',
      title,
      subtitle: artist,
      year: String(e['im:releaseDate']?.label ?? '').slice(0, 4),
      genre: String(e.category?.attributes?.label ?? ''),
      poster: upscaleAppleImg(bestImg),
      query: `${artist} ${title} FLAC`.trim(),
    };
  });
}

discoverRouter.get('/music', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const shelf = String(req.query.shelf ?? 'top');
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    if (shelf === 'live_flac') {
      return res.json(await fetchArchiveLiveFlacShelf(q, page));
    }
    if (q) {
      const data = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&limit=40`, {}, 10000);
      const items = (data.results ?? []).map((a: any) => ({
        id: String(a.collectionId),
        collectionId: String(a.collectionId),
        mediaType: 'music',
        title: a.collectionName ?? 'Untitled Album',
        subtitle: a.artistName ?? '',
        year: (a.releaseDate ?? '').slice(0, 4),
        genre: a.primaryGenreName ?? '',
        trackCount: a.trackCount ?? 0,
        poster: upscaleAppleImg(a.artworkUrl100),
        query: `${a.artistName ?? ''} ${a.collectionName ?? ''} FLAC`.trim(),
      }));
      return res.json({ items });
    }
    const gid = MUSIC_GENRES[shelf] ?? '';
    const items = await cached(`music:${shelf}`, 5 * 60_000, () => fetchMusicChart(gid));
    res.json({ items });
  } catch (err: any) {
    res.status(502).json({ error: err.message, items: [] });
  }
});

discoverRouter.get('/music/:collectionId', async (req, res) => {
  try {
    const data = await fetchJson(
      `https://itunes.apple.com/lookup?id=${encodeURIComponent(req.params.collectionId)}&entity=song`,
      {},
      8000
    );
    const tracks = (data.results ?? [])
      .filter((x: any) => x.wrapperType === 'track')
      .map((t: any) => ({
        trackNumber: t.trackNumber,
        title: t.trackName,
        artist: t.artistName,
        durationSec: Math.floor((t.trackTimeMillis ?? 0) / 1000),
        previewUrl: t.previewUrl || null,
      }));
    res.json({ tracks });
  } catch {
    res.json({ tracks: [] });
  }
});

// ============================================================
// 5. GAMES & RETRO ROMS (Steam Store + IStoreBrowseService 2x Portrait Covers + Verified Libretro Boxart)
// ============================================================
const RETRO_CATALOG = [
  {
    id: 'retro-smw',
    title: 'Super Mario World',
    subtitle: 'SNES · Nintendo',
    year: '1990',
    platform: 'snes',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Super_Nintendo_Entertainment_System/master/Named_Boxarts/Super%20Mario%20World%20%28USA%29.png',
    query: 'Super Mario World SNES ROM',
  },
  {
    id: 'retro-alttp',
    title: 'The Legend of Zelda: A Link to the Past',
    subtitle: 'SNES · Nintendo',
    year: '1991',
    platform: 'snes',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Super_Nintendo_Entertainment_System/master/Named_Boxarts/Legend%20of%20Zelda%2C%20The%20-%20A%20Link%20to%20the%20Past%20%28USA%29.png',
    query: 'Zelda Link to the Past SNES ROM',
  },
  {
    id: 'retro-chrono',
    title: 'Chrono Trigger',
    subtitle: 'SNES · Square',
    year: '1995',
    platform: 'snes',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Super_Nintendo_Entertainment_System/master/Named_Boxarts/Chrono%20Trigger%20%28USA%29.png',
    query: 'Chrono Trigger SNES ROM',
  },
  {
    id: 'retro-metroid',
    title: 'Super Metroid',
    subtitle: 'SNES · Nintendo',
    year: '1994',
    platform: 'snes',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Super_Nintendo_Entertainment_System/master/Named_Boxarts/Super%20Metroid%20%28Japan%2C%20USA%29%20%28En%2CJa%29.png',
    query: 'Super Metroid SNES ROM',
  },
  {
    id: 'retro-oot',
    title: 'The Legend of Zelda: Ocarina of Time',
    subtitle: 'N64 · Nintendo',
    year: '1998',
    platform: 'n64',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Nintendo_64/master/Named_Boxarts/Legend%20of%20Zelda%2C%20The%20-%20Ocarina%20of%20Time%20%28USA%29.png',
    query: 'Ocarina of Time N64 ROM',
  },
  {
    id: 'retro-sm64',
    title: 'Super Mario 64',
    subtitle: 'N64 · Nintendo',
    year: '1996',
    platform: 'n64',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Nintendo_64/master/Named_Boxarts/Super%20Mario%2064%20%28USA%29.png',
    query: 'Super Mario 64 N64 ROM',
  },
  {
    id: 'retro-emerald',
    title: 'Pokemon Emerald',
    subtitle: 'GBA · Game Freak',
    year: '2004',
    platform: 'gba',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Game_Boy_Advance/master/Named_Boxarts/Pokemon%20-%20Emerald%20Version%20%28USA%2C%20Europe%29.png',
    query: 'Pokemon Emerald GBA ROM',
  },
  {
    id: 'retro-metroidfusion',
    title: 'Metroid Fusion',
    subtitle: 'GBA · Nintendo',
    year: '2002',
    platform: 'gba',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Game_Boy_Advance/master/Named_Boxarts/Metroid%20Fusion%20%28USA%29.png',
    query: 'Metroid Fusion GBA ROM',
  },
  {
    id: 'retro-sotn',
    title: 'Castlevania: Symphony of the Night',
    subtitle: 'PS1 · Konami',
    year: '1997',
    platform: 'psx',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Sony_-_PlayStation/master/Named_Boxarts/Castlevania%20-%20Symphony%20of%20the%20Night%20%28USA%29.png',
    query: 'Castlevania Symphony of the Night PS1',
  },
  {
    id: 'retro-ff7',
    title: 'Final Fantasy VII',
    subtitle: 'PS1 · Square',
    year: '1997',
    platform: 'psx',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Sony_-_PlayStation/master/Named_Boxarts/Final%20Fantasy%20VII%20%28USA%29%20%28Disc%201%29.png',
    query: 'Final Fantasy VII PS1',
  },
  {
    id: 'retro-mgs',
    title: 'Metal Gear Solid',
    subtitle: 'PS1 · Konami',
    year: '1998',
    platform: 'psx',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Sony_-_PlayStation/master/Named_Boxarts/Metal%20Gear%20Solid%20%28USA%29%20%28Disc%201%29.png',
    query: 'Metal Gear Solid PS1',
  },
  {
    id: 'retro-smb3',
    title: 'Super Mario Bros. 3',
    subtitle: 'NES · Nintendo',
    year: '1988',
    platform: 'nes',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Nintendo_-_Nintendo_Entertainment_System/master/Named_Boxarts/Super%20Mario%20Bros.%203%20%28USA%29.png',
    query: 'Super Mario Bros 3 NES ROM',
  },
  {
    id: 'retro-sonic2',
    title: 'Sonic the Hedgehog 2',
    subtitle: 'Genesis · Sega',
    year: '1992',
    platform: 'segaMD',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Sega_-_Mega_Drive_-_Genesis/master/Named_Boxarts/Sonic%20The%20Hedgehog%202%20%28World%29.png',
    query: 'Sonic the Hedgehog 2 Genesis ROM',
  },
  {
    id: 'retro-sor2',
    title: 'Streets of Rage 2',
    subtitle: 'Genesis · Sega',
    year: '1992',
    platform: 'segaMD',
    poster: 'https://raw.githubusercontent.com/libretro-thumbnails/Sega_-_Mega_Drive_-_Genesis/master/Named_Boxarts/Streets%20of%20Rage%202%20%28USA%29.png',
    query: 'Streets of Rage 2 Genesis ROM',
  },
];

function resolveSteamAsset(assets: any, keys: string[]): string | null {
  const fmt = typeof assets?.asset_url_format === 'string' ? assets.asset_url_format : '';
  if (!fmt) return null;
  for (const k of keys) {
    const fn = assets?.[k];
    if (typeof fn === 'string' && fn.trim()) {
      return `https://shared.fastly.steamstatic.com/store_item_assets/${fmt.replace('${FILENAME}', fn)}`;
    }
  }
  return null;
}

async function enrichSteamApps(appIds: number[]): Promise<Map<number, any>> {
  const unique = Array.from(new Set(appIds.filter((n) => Number.isFinite(n) && n > 0))).slice(0, 60);
  const out = new Map<number, any>();
  if (unique.length === 0) return out;
  try {
    const input = JSON.stringify({
      ids: unique.map((appid) => ({ appid })),
      context: { country_code: 'US', language: 'english' },
      data_request: {
        include_assets: true,
        include_basic_info: true,
        include_reviews: true,
        include_release: true,
        include_platforms: true,
      },
    });
    const url = `https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(input)}`;
    const data = await fetchJson(url, {}, 10000);
    for (const it of data?.response?.store_items ?? []) {
      if (!it?.appid) continue;
      const assets = it.assets ?? {};
      const poster = resolveSteamAsset(assets, ['library_capsule_2x', 'library_capsule', 'main_capsule', 'header', 'small_capsule']);
      const backdrop = resolveSteamAsset(assets, ['library_hero_2x', 'library_hero', 'main_capsule', 'header']);
      const pct = it.reviews?.summary_filtered?.percent_positive ?? it.reviews?.summary_unfiltered?.percent_positive ?? 0;
      const relTs = it.release?.steam_release_date;
      const year = typeof relTs === 'number' && relTs > 0 ? String(new Date(relTs * 1000).getUTCFullYear()) : '';
      out.set(Number(it.appid), {
        appid: Number(it.appid),
        name: it.name,
        type: it.type ?? 0, // 0=game, 4=dlc, 10=hardware
        mac: Boolean(it.platforms?.mac),
        windows: Boolean(it.platforms?.windows ?? true),
        poster,
        backdrop,
        overview: it.basic_info?.short_description ?? '',
        year,
        rating: pct > 0 ? Number((pct / 10).toFixed(1)) : null,
      });
    }
  } catch {
    // Fallback to featuredcategories/storesearch metadata
  }
  return out;
}

async function fetchSteamShelf(shelf: string) {
  const [feat, charts] = await Promise.all([
    fetchJson('https://store.steampowered.com/api/featuredcategories/?cc=US&l=english', {}, 10000).catch(() => ({})),
    shelf === 'featured' || shelf === 'top_sellers' || shelf === 'macos' || shelf === 'windows'
      ? fetchJson('https://api.steampowered.com/ISteamChartsService/GetMostPlayedGames/v1/', {}, 8000).catch(() => null)
      : Promise.resolve(null),
  ]);

  const chartIds: number[] = (charts?.response?.ranks ?? []).slice(0, 36).map((r: any) => Number(r.appid)).filter(Boolean);
  const combinedAll = [
    ...(feat.top_sellers?.items ?? []),
    ...(feat.new_releases?.items ?? []),
    ...(feat.specials?.items ?? []),
    ...chartIds.map((id) => ({ id })),
  ];
  const pools: Record<string, any[]> = {
    featured: [
      ...(feat.top_sellers?.items ?? []),
      ...(feat.new_releases?.items ?? []),
      ...chartIds.map((id) => ({ id })),
    ],
    top_sellers: [...(feat.top_sellers?.items ?? []), ...chartIds.map((id) => ({ id }))],
    new_releases: [...(feat.new_releases?.items ?? []), ...(feat.coming_soon?.items ?? [])],
    specials: feat.specials?.items ?? [],
    macos: combinedAll,
    windows: combinedAll,
  };

  const pool = pools[shelf] ?? pools.featured;
  const seen = new Set<number>();
  const rawList: any[] = [];
  for (const g of pool) {
    const id = Number(g.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rawList.push(g);
    if (rawList.length >= 45) break;
  }

  const enriched = await enrichSteamApps(rawList.map((g) => Number(g.id)));
  const items: any[] = [];
  for (const g of rawList) {
    const id = Number(g.id);
    const meta = enriched.get(id);
    // Skip Valve hardware (type === 10: Steam Deck, Steam Machine, Steam Frame)
    if (meta && meta.type === 10) continue;
    const isMac = Boolean(meta?.mac || g.mac_available);
    const isWin = Boolean(meta?.windows ?? g.windows_available ?? true);
    if (shelf === 'macos' && !isMac) continue;
    if (shelf === 'windows' && !isWin) continue;
    const title = meta?.name || g.name;
    if (!title) continue;
    const poster = meta?.poster || g.large_capsule_image || g.header_image || null;
    if (!poster) continue;
    items.push({
      id: String(id),
      mediaType: 'game',
      title,
      subtitle: isMac && isWin ? 'Windows · macOS' : isMac ? 'macOS · PC' : 'Windows / Steam',
      year: meta?.year || '',
      rating: meta?.rating ?? null,
      overview: meta?.overview || '',
      platform: IS_WINDOWS ? 'PC' : isMac ? 'macOS' : 'PC',
      poster,
      backdrop: meta?.backdrop || g.large_capsule_image || g.header_image || null,
      query: title,
    });
    if (items.length >= 30) break;
  }
  return items;
}

discoverRouter.get('/games', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const shelf = String(req.query.shelf ?? req.query.platform ?? 'featured');
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);

    if (shelf === 'foss_games') {
      const items = await fetchFossGamesShelf(q);
      return res.json({ items, page: 1, totalPages: 1 });
    }
    if (['homebrew', 'homebrew_gb', 'homebrew_gbc', 'homebrew_gba', 'homebrew_nes'].includes(shelf)) {
      const plat = shelf === 'homebrew' ? '' : shelf.replace('homebrew_', '').toUpperCase();
      return res.json(await fetchHomebrewHubShelf(q, plat, page));
    }
    if (['retro', 'snes', 'n64', 'gba', 'psx', 'nes', 'segaMD'].includes(shelf) && !q) {
      const list = shelf === 'retro' ? RETRO_CATALOG : RETRO_CATALOG.filter((g) => g.platform === shelf);
      return res.json({ items: list.map((g) => ({ ...g, mediaType: 'game' })) });
    }
    if (q) {
      const steam = await fetchJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=US`, {}, 10000);
      const isRetro = ['retro', 'snes', 'n64', 'gba', 'psx', 'nes', 'segaMD'].includes(shelf);
      const rawItems = (steam.items ?? []).slice(0, 32);
      const enriched = await enrichSteamApps(rawItems.map((g: any) => Number(g.id)));
      const items = rawItems
        .filter((g: any) => enriched.get(Number(g.id))?.type !== 10)
        .map((g: any) => {
          const meta = enriched.get(Number(g.id));
          const isMac = Boolean(meta?.mac || g.platforms?.mac);
          return {
            id: String(g.id),
            mediaType: 'game',
            title: meta?.name || g.name,
            subtitle: isMac ? 'Windows · macOS' : IS_WINDOWS ? 'Windows / Steam' : 'PC / CrossOver',
            year: meta?.year || '',
            rating: meta?.rating ?? null,
            overview: meta?.overview || '',
            platform: isRetro ? 'ROMs' : IS_WINDOWS ? 'PC' : isMac ? 'macOS' : 'PC',
            poster: meta?.poster || g.tiny_image || null,
            backdrop: meta?.backdrop || g.tiny_image || null,
            query: isRetro ? `${g.name} ROM` : g.name,
          };
        });
      return res.json({ items });
    }
    const items = await cached(`games:${shelf}`, 5 * 60_000, () => fetchSteamShelf(shelf));
    res.json({ items });
  } catch (err: any) {
    res.status(502).json({ error: err.message, items: [] });
  }
});

// ============================================================
// 6. UNIFIED OMNI-SEARCH (Local Library + All Media Types Simultaneously)
// ============================================================
discoverRouter.get('/omni', async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.json({ local: [], movies: [], tv: [], audiobooks: [], books: [], music: [], games: [] });
  const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
  const localMap = fedMap.idMap;

  const [tmdbMulti, abRes, bkRes, musRes, gmRes] = await Promise.all([
    fetchJson(tmdbUrl('/search/multi', { query: q })).catch(() => ({ results: [] })),
    fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=audiobook&limit=8`, {}, 7000).catch(() => ({ results: [] })),
    fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=ebook&limit=8`, {}, 7000).catch(() => ({ results: [] })),
    fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&limit=8`, {}, 7000).catch(() => ({ results: [] })),
    fetchJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=US`, {}, 7000).catch(() => ({ items: [] })),
  ]);

  const movies = (tmdbMulti.results ?? [])
    .filter((x: any) => x.media_type === 'movie' && !x.adult && !isAdultReleaseTitle(x.title || x.name || ''))
    .slice(0, 8)
    .map((x: any) => mapTmdbCard(x, 'movie', localMap, fedMap.sourceMap));
  const tv = (tmdbMulti.results ?? [])
    .filter((x: any) => x.media_type === 'tv' && !x.adult && !isAdultReleaseTitle(x.name || x.title || ''))
    .slice(0, 8)
    .map((x: any) => mapTmdbCard(x, 'tv', localMap, fedMap.sourceMap));
  const audiobooks = (abRes.results ?? [])
    .filter((a: any) => !isAdultReleaseTitle(`${a.collectionName ?? ''} ${a.description ?? ''}`))
    .slice(0, 6)
    .map((a: any) => ({
    id: `itunes-ab-${a.collectionId}`,
    mediaType: 'audiobook',
    title: String(a.collectionName ?? 'Untitled').replace(/\s*\(Unabridged\)\s*/gi, '').trim(),
    subtitle: a.artistName ?? '',
    year: String(a.releaseDate ?? '').slice(0, 4),
    poster: upscaleAppleImg(a.artworkUrl100),
    query: `${a.collectionName ?? ''} ${a.artistName ?? ''}`.trim(),
  }));
  const books = (bkRes.results ?? [])
    .filter((b: any) => !isAdultReleaseTitle(`${b.trackName ?? ''} ${b.description ?? ''}`))
    .slice(0, 6)
    .map((b: any) => ({
    id: `itunes-bk-${b.trackId}`,
    mediaType: 'book',
    title: b.trackName ?? 'Untitled',
    subtitle: b.artistName ?? '',
    year: String(b.releaseDate ?? '').slice(0, 4),
    poster: upscaleAppleImg(b.artworkUrl100),
    query: `${b.trackName ?? ''} ${b.artistName ?? ''}`.trim(),
  }));
  const music = (musRes.results ?? []).slice(0, 6).map((m: any) => ({
    id: String(m.collectionId),
    collectionId: String(m.collectionId),
    mediaType: 'music',
    title: m.collectionName ?? 'Untitled',
    subtitle: m.artistName ?? '',
    year: String(m.releaseDate ?? '').slice(0, 4),
    poster: upscaleAppleImg(m.artworkUrl100),
    query: `${m.artistName ?? ''} ${m.collectionName ?? ''} FLAC`.trim(),
  }));
  const rawOmniGames = (gmRes.items ?? []).slice(0, 6);
  const omniGameMeta = await enrichSteamApps(rawOmniGames.map((g: any) => Number(g.id)));
  const games = rawOmniGames
    .filter((g: any) => omniGameMeta.get(Number(g.id))?.type !== 10)
    .map((g: any) => {
      const meta = omniGameMeta.get(Number(g.id));
      const isMac = Boolean(meta?.mac || g.platforms?.mac);
      return {
        id: String(g.id),
        mediaType: 'game',
        title: meta?.name || g.name,
        subtitle: isMac ? 'Windows · macOS' : 'Windows / PC',
        year: meta?.year || '',
        rating: meta?.rating ?? null,
        platform: IS_WINDOWS ? 'PC' : isMac ? 'macOS' : 'PC',
        poster: meta?.poster || g.tiny_image || null,
        backdrop: meta?.backdrop || g.tiny_image || null,
        query: g.name,
      };
    });

  res.json({
    local: searchFederatedLibrary(searchLocalLibrary(q), q),
    movies,
    tv,
    audiobooks,
    books,
    music,
    games,
  });
});

// ============================================================
// 7. UNIFIED PROWLARR + CUSTOM SOURCES SEARCH + 1-CLICK SMART TRANSMISSION DOWNLOAD + BOOK MIRRORS
// ============================================================
const CAT_MAP: Record<string, string> = {
  movies: '2000',
  movie: '2000',
  tv: '5000',
  books: '7000,7020,8000',
  book: '7000,7020,8000',
  audiobooks: '3030,3000,8000',
  audiobook: '3030,3000,8000',
  music: '3000,3010,3040',
  games: '1000,4000,4050',
  game: '1000,4000,4050',
};

function getProwlarrBaseUrl(): string {
  return (process.env.PROWLARR_URL || 'http://127.0.0.1:9696').replace(/\/+$/, '');
}

export function isAdultProwlarrRelease(r: any): boolean {
  const cats = Array.isArray(r?.categories) ? r.categories : [];
  for (const c of cats) {
    const id = typeof c === 'number' ? c : Number(c?.id ?? 0);
    if (Number.isFinite(id) && id >= 6000 && id < 7000) return true;
    const name = typeof c === 'object' && c ? String(c.name ?? '').toLowerCase() : '';
    if (name === 'xxx' || name.startsWith('xxx/')) return true;
  }
  if (r?.title && isAdultReleaseTitle(String(r.title))) return true;
  return false;
}

async function getHealthySfwProwlarrIds(): Promise<number[] | null> {
  if (process.env.NODE_ENV === 'test') return null;
  return cache.getOrSet('prowlarr:healthy_ids', 5 * 60_000, async () => {
    try {
      const pkHdr = { 'X-Api-Key': getVault().prowlarrKey };
      const baseUrl = getProwlarrBaseUrl();
      const [sfwIndexers, statuses] = await Promise.all([
        listSfwProwlarrIndexers(),
        fetchJson(`${baseUrl}/api/v1/indexerstatus`, { headers: pkHdr }, 2500, 0).catch(() => []),
      ]);
      if (!sfwIndexers.length) return null;
      const now = Date.now();
      const backoffIds = new Set<number>();
      if (Array.isArray(statuses)) {
        for (const st of statuses) {
          const till = st?.disabledTill ? Date.parse(String(st.disabledTill)) : 0;
          if (till > now && Number.isInteger(Number(st.indexerId))) {
            backoffIds.add(Number(st.indexerId));
          }
        }
      }
      const healthy = sfwIndexers.map((ix) => ix.id).filter((id) => !backoffIds.has(id));
      return healthy.length > 0 && backoffIds.size > 0 ? healthy : null;
    } catch {
      return null;
    }
  });
}

export async function searchProwlarrTorrents(
  q: string,
  cat: string,
  opts: { broadFallback?: boolean; indexerIds?: number[] } = {}
) {
  if (String(cat || '').trim().toLowerCase() === 'adult') return [];

  const runLive = async () => {
    const cats = CAT_MAP[cat] ?? '2000';
    const catParams = cats.split(',').map((c) => `categories=${c}`).join('&');
    const explicitIds = Array.isArray(opts.indexerIds) && opts.indexerIds.length > 0 ? opts.indexerIds : null;
    const effectiveIds = explicitIds ?? (await getHealthySfwProwlarrIds());
    const idxParams =
      effectiveIds && effectiveIds.length > 0
        ? '&' + effectiveIds.filter((n) => Number.isInteger(n) && n > 0).map((n) => `indexerIds=${n}`).join('&')
        : '';
    const pkHdr = { 'X-Api-Key': getVault().prowlarrKey };
    const baseUrl = getProwlarrBaseUrl();

    // retries=0 avoids 20s x 2 x 2 = 80s fan-out stalls across slow public indexers
    const raw = await fetchJson(
      `${baseUrl}/api/v1/search?query=${encodeURIComponent(q)}&${catParams}${idxParams}&type=search`,
      { headers: pkHdr },
      14000,
      0
    ).catch(() => []);
    let list = Array.isArray(raw) ? raw : [];

    // Broad uncategorized fallback is opt-in only (prevents surprise stalls & unintended fan-out)
    if (opts.broadFallback && list.length < 5) {
      const broad = await fetchJson(
        `${baseUrl}/api/v1/search?query=${encodeURIComponent(q)}${idxParams}&type=search`,
        { headers: pkHdr },
        10000,
        0
      ).catch(() => []);
      if (Array.isArray(broad)) list = [...list, ...broad];
    }

    const mappedCat =
      cat === 'tv'
        ? 'tv'
        : cat === 'music'
        ? 'music'
        : cat === 'audiobook' || cat === 'audiobooks'
        ? 'audiobook'
        : cat === 'book' || cat === 'books'
        ? 'book'
        : cat === 'game' || cat === 'games'
        ? 'game'
        : 'movie';

    // Also query any user-configured custom sources in parallel when not restricted to specific Prowlarr IDs
    if (!explicitIds && process.env.NODE_ENV !== 'test') {
      const customHits = await queryCustomSourcesLive(q, { categoryHint: mappedCat }).catch(() => []);
      for (const ch of customHits) {
        const magnetUrl =
          ch.magnetUrl || (ch.infoHash ? `magnet:?xt=urn:btih:${ch.infoHash}&dn=${encodeURIComponent(ch.title)}` : '');
        if (!magnetUrl && !ch.torrentUrl) continue;
        list.push({
          guid: ch.guid || `${ch.source}:${ch.infoHash || ch.title}`,
          title: ch.title,
          indexer: ch.source.replace(/^custom:/, 'Custom: '),
          infoHash: ch.infoHash || '',
          size: ch.sizeBytes ?? 0,
          seeders: ch.seeders ?? 0,
          leechers: ch.leechers ?? 0,
          publishDate: ch.publishedAt ? new Date(ch.publishedAt).toISOString() : '',
          magnetUrl,
          downloadUrl: ch.torrentUrl || '',
        });
      }
    }

    const dedup = new Map<string, any>();
    for (const r of list) {
      if (!r.magnetUrl && !r.downloadUrl) continue;
      // Always strip Torznab 6000-6999 (XXX), NSFW releases & fake-seeder malware bait
      if (isAdultProwlarrRelease(r)) continue;
      if (isSuspiciousFakeTorrent(String(r.title || ''), mappedCat, Number(r.size ?? 0), Number(r.seeders ?? 0))) continue;
      const key = String(r.infoHash || `${String(r.title || '').toLowerCase().trim()}|${Number(r.size ?? 0)}`).toLowerCase().trim();
      if (!key) continue;
      const prev = dedup.get(key);
      if (!prev || (r.seeders ?? 0) > (prev.seeders ?? 0)) {
        // SEC-6: never let Prowlarr's apikey leave this function (index, peers, REST, MCP); queueTorrent re-adds it.
        // Prowlarr proxies magnet links through the same /download?apikey= route, so magnetUrl is redacted too.
        dedup.set(key, {
          ...r,
          downloadUrl: redactSecretUrl(String(r.downloadUrl || '')),
          magnetUrl: redactSecretUrl(String(r.magnetUrl || '')),
        });
      }
    }

    // Auto-harvest Prowlarr releases into persistent local SQLite FTS5 torrent_index (0ms UI latency impact)
    if (dedup.size > 0) {
      harvestProwlarrReleases(Array.from(dedup.values()), cat);
    }

    return Array.from(dedup.values())
      .sort((a: any, b: any) => (b.seeders ?? 0) - (a.seeders ?? 0))
      .slice(0, 60)
      .map((r: any) => ({
        guid: r.guid || r.title,
        title: r.title,
        indexer: r.indexer,
        size: r.size ?? 0,
        sizeHuman: formatBytes(r.size ?? 0),
        seeders: r.seeders ?? 0,
        leechers: r.leechers ?? 0,
        publishDate: (r.publishDate ?? '').slice(0, 10),
        magnetUrl: r.magnetUrl || '',
        downloadUrl: r.downloadUrl || '',
      }));
  };

  // Share a 3-minute singleflight cache across /availability and /torrents so clicking "Pick Release" is <5ms!
  if (process.env.NODE_ENV === 'test') {
    return runLive();
  }
  const idPart = opts.indexerIds?.length ? opts.indexerIds.join(',') : 'healthy';
  const cacheKey = `prowlarr_search:${cat}:${opts.broadFallback ? 'broad' : 'strict'}:${idPart}:${q.toLowerCase().trim()}`;
  return cache.getOrSet(cacheKey, 3 * 60_000, runLive);
}

discoverRouter.get('/torrents', async (req, res) => {
  const cat = String(req.query.cat ?? 'movies').toLowerCase();
  const q = String(req.query.q ?? '').trim();
  const broadFallback = req.query.broad === '1' || req.query.broad === 'true';
  const imdbId = typeof req.query.imdbId === 'string' ? req.query.imdbId.trim() : undefined;
  if (!q) return res.json({ releases: [] });
  if (cat === 'adult') return res.status(400).json({ error: 'Unsupported category', releases: [] });
  try {
    const [liveReleases, localReleases] = await Promise.all([
      searchProwlarrTorrents(q, cat, { broadFallback }).catch(() => []),
      Promise.resolve(findLocalReleasesForQuery({ q, cat, imdbId, limit: 30 })),
    ]);
    // Merge live Prowlarr + local SQLite FTS5 matches cleanly (deduped by title+size / magnet)
    const merged = new Map<string, any>();
    for (const r of [...liveReleases, ...localReleases]) {
      const k = `${String(r.title || '').toLowerCase().replace(/[^a-z0-9]+/g, '')}|${Math.round(Number(r.size || 0) / 1_000_000)}`;
      const prev = merged.get(k);
      if (!prev || Number(r.seeders ?? 0) > Number(prev.seeders ?? 0)) {
        merged.set(k, r);
      }
    }
    const includeCam = req.query.includeCam === '1' || req.query.includeCam === 'true';
    const isVideoCat = cat === 'movie' || cat === 'movies' || cat === 'tv';
    const allMerged = Array.from(merged.values());
    const filteredMerged =
      isVideoCat && !includeCam ? allMerged.filter((r) => !isLowQualityCamTitle(String(r.title || ''))) : allMerged;
    const releases = filteredMerged
      .sort((a, b) => Number(b.seeders ?? 0) - Number(a.seeders ?? 0))
      .slice(0, 60);
    res.json({ releases });
  } catch (err: any) {
    res.status(502).json({ error: err.message, releases: [] });
  }
});

export function resolveDownloadDir(mediaType: string, platform?: string): string {
  const map: Record<string, string> = {
    movie: path.join(MEDIA_ROOT, 'Movies'),
    tv: path.join(MEDIA_ROOT, 'TV'),
    music: path.join(MEDIA_ROOT, 'Music'),
    audiobook: path.join(MEDIA_ROOT, 'Audiobooks'),
    book: path.join(MEDIA_ROOT, 'Books'),
    // Game torrents never land inside Media/Games (SEC-2): they are staged in Media/Game Downloads, where the
    // scanner lists executables as quarantined and the desktop shell refuses to launch anything.
    game: path.join(GAME_DOWNLOADS_ROOT, typeof platform === 'string' && ['macOS', 'PC', 'ROMs'].includes(platform) ? platform : 'PC'),
  };
  return map[mediaType] ?? DOWNLOADS_TOR;
}

export async function queueInTransmission(opts: {
  magnetUrl?: string;
  downloadUrl?: string;
  downloadDir: string;
  engine?: 'transmission';
}) {
  return queueTorrent(opts);
}

export function scoreRelease(r: any, mediaType: string): number {
  const title = String(r.title || '').toLowerCase();
  const gb = (r.size || 0) / 1024 ** 3;
  const profile = getSetting('quality_profile', 'balanced_1080p');
  let score = Math.min(500, r.seeders || 0) * 2;
  if (mediaType === 'movie' || mediaType === 'tv') {
    if (isLowQualityCamTitle(title)) score -= 1200;
    if (profile === 'uhd_4k_hdr') {
      if (title.includes('2160p') || title.includes('4k')) score += 260;
      else if (title.includes('1080p')) score += 110;
      if (/\b(dv|dovi|hdr10|hdr)\b/i.test(title)) score += 90;
      if (gb >= 4 && gb <= 22) score += 80;
      if (gb > 35) score -= 120;
    } else if (profile === 'compact_hevc') {
      if (title.includes('1080p')) score += 160;
      else if (title.includes('720p')) score += 100;
      if (/x265|hevc|av1/i.test(title)) score += 110;
      if (gb > 0.3 && gb <= 3.6) score += 120;
      if (gb > 8) score -= 180;
    } else {
      // balanced_1080p (default)
      if (title.includes('1080p')) score += 190;
      else if (title.includes('2160p') || title.includes('4k')) score += 100;
      else if (title.includes('720p')) score += 40;
      if (gb > 0.5 && gb < 9.5) score += 95;
      if (gb > 22) score -= 140;
    }
  } else if (mediaType === 'music') {
    if (title.includes('flac') || title.includes('alac')) score += 200;
    else if (title.includes('320')) score += 90;
  } else if (mediaType === 'audiobook') {
    if (title.includes('m4b')) score += 220;
    else if (title.includes('mp3') || title.includes('audiobook')) score += 120;
  } else if (mediaType === 'book') {
    if (title.includes('epub')) score += 220;
    else if (title.includes('pdf') || title.includes('azw3')) score += 100;
  }
  return score;
}

// Direct Manual Grab -> Transmission OR Remote Peer
hubActionRouter.post('/download/grab', async (req, res) => {
  const { mediaType, title, platform, magnetUrl, downloadUrl, targetPeer } = req.body ?? {};
  if (String(mediaType || '').toLowerCase() === 'adult') {
    return res.status(400).json({ error: 'Unsupported media type' });
  }
  try {
    if (typeof targetPeer === 'string' && targetPeer.trim()) {
      const fwd = await forwardDownloadToPeer({
        peerName: targetPeer.trim(),
        mediaType: String(mediaType || 'movie'),
        title: title || 'Release',
        platform,
        magnetUrl,
        downloadUrl,
      });
      emitHubEvent('downloads', { action: 'peer_grab', mediaType: String(mediaType || 'movie'), title: title || 'Release', targetPeer });
      return res.json(fwd);
    }
    const downloadDir = resolveDownloadDir(String(mediaType || 'movie'), platform);
    const queued = await queueTorrent({ magnetUrl, downloadUrl, downloadDir });
    emitHubEvent('downloads', { action: 'grab', mediaType: String(mediaType || 'movie'), title: title || 'Release', engine: queued.engine });
    res.json({
      ok: true,
      engine: queued.engine,
      downloadDir,
      message: `Queued "${title || 'Release'}" in ${queued.engineLabel}`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 1-Click Smart Download (Direct Open Media / User Book Mirrors for eBooks -> Best Healthy Torrent in Transmission or Peer)
hubActionRouter.post('/download/smart', async (req, res) => {
  const { mediaType, query, title, platform, targetPeer, directUrl, directFormat, nasaCollectionUrl, doabHandle } = req.body ?? {};
  if (String(mediaType || '').toLowerCase() === 'adult') {
    return res.status(400).json({ error: 'Unsupported media type' });
  }
  const searchQ = String(query || title || '').trim();
  if (!searchQ && !directUrl && !nasaCollectionUrl && !doabHandle) {
    return res.status(400).json({ error: 'Missing title/query' });
  }

  try {
    // 1. If item carries a verified open-media direct URL (Gutenberg/Standard Ebooks EPUB, Homebrew ROM, NASA UHD, DOAB/OAPEN), save directly!
    if (directUrl || nasaCollectionUrl || doabHandle) {
      const dl = await downloadOpenMediaFile({
        mediaType: String(mediaType || 'book'),
        title: String(title || searchQ || 'Media'),
        directUrl: directUrl ? String(directUrl) : undefined,
        format: directFormat ? String(directFormat) : undefined,
        nasaCollectionUrl: nasaCollectionUrl ? String(nasaCollectionUrl) : undefined,
        doabHandle: doabHandle ? String(doabHandle) : undefined,
      });
      await scanAllLibraries().catch(() => {});
      emitHubEvent('downloads', { action: 'direct_save', mediaType: String(mediaType || 'book'), title: String(title || searchQ) });
      return res.json({
        ok: true,
        via: 'Open Media Direct',
        filePath: dl.filePath,
        sizeBytes: dl.sizeBytes,
        message: `Saved "${title || searchQ}" (.${dl.format.toUpperCase()}) directly into Library!`,
      });
    }

    // 2. For eBooks, try instant direct Open-Access EPUB (Standard Ebooks / Gutenberg) then configured Book Mirrors!
    if (mediaType === 'book') {
      const [openBooks, mirrorBooks] = await Promise.all([
        searchOpenAccessBooks(String(title || searchQ)).catch(() => []),
        searchBookMirrors(String(title || searchQ)).catch(() => []),
      ]);
      const normTitle = String(title || searchQ).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const exactOpen = openBooks.find(
        (b) => b.directUrl && b.format === 'epub' && b.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').includes(normTitle.slice(0, 24))
      );
      if (exactOpen?.directUrl) {
        try {
          const dl = await downloadOpenMediaFile({
            mediaType: 'book',
            title: exactOpen.title,
            directUrl: exactOpen.directUrl,
            format: 'epub',
          });
          scanAllLibraries().catch(() => {});
          return res.json({
            ok: true,
            via: `${exactOpen.source} Direct`,
            filePath: dl.filePath,
            message: `Downloaded "${exactOpen.title}" (EPUB · ${exactOpen.source}) directly into Library!`,
          });
        } catch {
          // fall through to configured Book Mirrors / Prowlarr
        }
      }
      const bestBook = mirrorBooks.find((x) => x.format === 'epub') ?? mirrorBooks[0];
      if (bestBook) {
        const dl = await downloadBookFromMirror(bestBook.md5, bestBook.title, bestBook.format);
        scanAllLibraries().catch(() => {});
        return res.json({
          ok: true,
          via: 'Book Mirror Direct',
          filePath: dl.filePath,
          message: `Downloaded "${bestBook.title}" (${bestBook.format.toUpperCase()}) directly into Library!`,
        });
      }
    }

    const releases = await searchProwlarrTorrents(searchQ, String(mediaType || 'movie'));
    if (releases.length === 0) {
      return res.status(404).json({ error: 'No releases found automatically — try refining the search in Releases below.' });
    }
    const mt = String(mediaType || 'movie');
    const cleanReleases =
      mt === 'movie' || mt === 'tv' ? releases.filter((r) => !isLowQualityCamTitle(String(r.title || ''))) : releases;
    if (cleanReleases.length === 0) {
      return res.status(404).json({
        error: 'Only low-quality CAM/TS releases found — skipping automatic download until a clean WEB-DL or BluRay release arrives.',
      });
    }
    const ranked = [...cleanReleases].sort((a, b) => scoreRelease(b, mt) - scoreRelease(a, mt));
    const pick = ranked[0];
    if (typeof targetPeer === 'string' && targetPeer.trim()) {
      const fwd = await forwardDownloadToPeer({
        peerName: targetPeer.trim(),
        mediaType: String(mediaType || 'movie'),
        title: pick.title,
        platform,
        magnetUrl: pick.magnetUrl,
        downloadUrl: pick.downloadUrl,
      });
      emitHubEvent('downloads', { action: 'peer_smart_grab', mediaType: String(mediaType || 'movie'), title: pick.title, targetPeer });
      return res.json({ ok: true, via: targetPeer, picked: pick, message: fwd.message });
    }
    const downloadDir = resolveDownloadDir(String(mediaType || 'movie'), platform);
    const queued = await queueTorrent({ magnetUrl: pick.magnetUrl, downloadUrl: pick.downloadUrl, downloadDir });
    emitHubEvent('downloads', { action: 'smart_grab', mediaType: String(mediaType || 'movie'), title: pick.title, engine: queued.engine });
    res.json({
      ok: true,
      via: queued.engineLabel,
      engine: queued.engine,
      picked: pick,
      downloadDir,
      message: `Downloading "${pick.title}" (${pick.sizeHuman}, ${pick.seeders} seeders) in ${queued.engineLabel}`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Direct User-Configured Book Mirror Download -> Media/Books + Immediate Library Scan
hubActionRouter.post('/download/book-mirror', async (req, res) => {
  const { md5, title, format } = req.body ?? {};
  if (!md5) return res.status(400).json({ error: 'Missing md5' });
  try {
    const dl = await downloadBookFromMirror(String(md5), String(title || 'Book'), String(format || 'epub'));
    await scanAllLibraries();
    res.json({
      ok: true,
      filePath: dl.filePath,
      sizeBytes: dl.sizeBytes,
      message: `Saved "${title}" to Library/Books — ready to read!`,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Direct Open-Media Download (Gutenberg / Standard Ebooks / DOAB / OAPEN / Homebrew Hub ROMs / NASA UHD)
hubActionRouter.post('/download/direct', async (req, res) => {
  const { mediaType, title, directUrl, format, nasaCollectionUrl, doabHandle } = req.body ?? {};
  if (String(mediaType || '').toLowerCase() === 'adult') {
    return res.status(400).json({ error: 'Unsupported media type' });
  }
  if (!directUrl && !nasaCollectionUrl && !doabHandle) {
    return res.status(400).json({ error: 'Missing directUrl, nasaCollectionUrl, or doabHandle' });
  }
  try {
    const dl = await downloadOpenMediaFile({
      mediaType: String(mediaType || 'book'),
      title: String(title || 'Media'),
      directUrl: directUrl ? String(directUrl) : undefined,
      format: format ? String(format) : undefined,
      nasaCollectionUrl: nasaCollectionUrl ? String(nasaCollectionUrl) : undefined,
      doabHandle: doabHandle ? String(doabHandle) : undefined,
    });
    await scanAllLibraries();
    emitHubEvent('downloads', {
      action: 'direct_save',
      mediaType: String(mediaType || 'book'),
      title: String(title || 'Media'),
      format: dl.format,
    });
    const destLabel =
      mediaType === 'game' ? 'Library/Games/ROMs — ready in EmulatorJS!' : mediaType === 'book' ? 'Library/Books — ready to read!' : 'Library — ready to play!';
    res.json({
      ok: true,
      filePath: dl.filePath,
      sizeBytes: dl.sizeBytes,
      format: dl.format,
      subtitlePath: dl.subtitlePath ?? null,
      message: `Saved "${title || 'Media'}" (.${dl.format.toUpperCase()}) to ${destLabel}`,
    });
  } catch (err: any) {
    const msg = String(err?.message || 'Direct download failed');
    const isValidation = /forbidden|unsupported|disallowed|missing|not supported|invalid url|must belong/i.test(msg);
    res.status(isValidation ? 400 : 502).json({ error: msg });
  }
});

// ============================================================
// 8. REUSABLE SERVICE HELPERS FOR EMBEDDED MCP & REST API v1
// ============================================================

export async function fetchTmdbDiscoverList(opts: {
  kind: 'movie' | 'tv';
  query?: string;
  shelf?: string;
  provider?: string;
  recency?: string;
  sort?: string;
  minRating?: string;
  page?: number;
}) {
  const q = (opts.query ?? '').trim();
  const shelf = opts.shelf ?? 'trending';
  const provider = (opts.provider ?? '').trim();
  const recency = (opts.recency ?? '').trim();
  const sort = (opts.sort ?? 'popular').trim();
  const minRating = (opts.minRating ?? '').trim();
  const page = Math.max(1, Number(opts.page ?? 1) || 1);
  const fedMap = getFederatedTmdbMap(getLocalTmdbMap());

  const data = q
    ? await fetchJson(tmdbUrl(`/search/${opts.kind}`, { query: q, page }))
    : await cached(`${opts.kind}:${shelf}:${provider}:${recency}:${sort}:${minRating}:${page}`, 5 * 60_000, () => {
        const reqSpec = buildFilteredTmdbParams({ kind: opts.kind, shelf, provider, recency, sort, minRating, page });
        return fetchJson(tmdbUrl(reqSpec.route, reqSpec.params));
      });
  const items = (data.results ?? []).map((x: any) => mapTmdbCard(x, opts.kind, fedMap.idMap, fedMap.sourceMap));
  return { items, page: data.page ?? page, totalPages: Math.min(25, data.total_pages ?? 1) };
}

export async function fetchTmdbTitleDetails(type: 'movie' | 'tv', id: number) {
  const data = await cached(`detail:${type}:${id}`, 10 * 60_000, async () => {
    try {
      return await fetchJson(
        tmdbUrl(`/${type}/${id}`, { append_to_response: 'credits,videos,recommendations,external_ids,watch/providers' }),
        {},
        14000
      );
    } catch {
      return await fetchJson(tmdbUrl(`/${type}/${id}`, { append_to_response: 'credits,videos,external_ids' }), {}, 14000);
    }
  });
  const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
  const localMap = fedMap.idMap;
  const fedMatch = findFederatedByTmdb(id, type === 'movie' ? 'movie' : 'tv_show', findLocalByTmdb(id, type === 'movie' ? 'movie' : 'tv_show'));
  const localItem = fedMatch.item;
  const localEpisodes = fedMatch.episodes;
  const imdbId = data.external_ids?.imdb_id || data.imdb_id || null;
  const title = data.title || data.name || 'Untitled';
  const year = String(data.release_date || data.first_air_date || '').slice(0, 4);
  const externalRatings = await getExternalRatings({ imdbId, title, year, type });

  const usProviders = data['watch/providers']?.results?.US ?? {};
  const watchProviders = (usProviders.flatrate ?? []).slice(0, 6).map((p: any) => ({
    id: p.provider_id,
    name: p.provider_name,
    logo: p.logo_path ? `https://image.tmdb.org/t/p/w92${p.logo_path}` : null,
  }));

  const videos: any[] = data.videos?.results ?? [];
  const trailer =
    videos.find((v) => v.site === 'YouTube' && v.type === 'Trailer' && v.official) ??
    videos.find((v) => v.site === 'YouTube' && v.type === 'Trailer') ??
    videos.find((v) => v.site === 'YouTube');

  const cast = (data.credits?.cast ?? []).slice(0, 14).map((c: any) => ({
    id: c.id,
    name: c.name,
    character: c.character || '',
    photo: c.profile_path ? `${TMDB_POSTER}${c.profile_path}` : null,
  }));

  const directors = (
    type === 'movie'
      ? (data.credits?.crew ?? []).filter((c: any) => c.job === 'Director')
      : data.created_by?.length
      ? data.created_by
      : (data.credits?.crew ?? []).filter((c: any) => c.job === 'Executive Producer')
  )
    .slice(0, 4)
    .map((d: any) => ({
      id: Number(d.id),
      name: String(d.name || ''),
      job: type === 'movie' ? 'Director' : 'Creator',
      photo: d.profile_path ? `${TMDB_POSTER}${d.profile_path}` : null,
    }))
    .filter((d: any) => d.id && d.name);

  const userRating = getUserRating(`${type}:${id}`);
  const recPool = (data.recommendations?.results?.length ? data.recommendations.results : data.similar?.results) ?? [];
  const similar = recPool.slice(0, 10).map((x: any) => mapTmdbCard(x, type, localMap, fedMap.sourceMap));
  const seasons =
    type === 'tv'
      ? (data.seasons ?? [])
          .filter((s: any) => s.season_number > 0)
          .map((s: any) => ({
            seasonNumber: s.season_number,
            name: s.name,
            episodeCount: s.episode_count,
            airDate: s.air_date || '',
            poster: s.poster_path ? `${TMDB_POSTER}${s.poster_path}` : null,
          }))
      : [];

  return {
    tmdbId: id,
    imdbId,
    mediaType: type,
    title,
    tagline: data.tagline || '',
    year,
    releaseDate: data.release_date || data.first_air_date || '',
    runtime: data.runtime || data.episode_run_time?.[0] || 0,
    status: data.status || '',
    rating: typeof data.vote_average === 'number' && data.vote_average > 0 ? Number(data.vote_average.toFixed(1)) : null,
    voteCount: data.vote_count ?? 0,
    externalRatings,
    watchProviders,
    genres: (data.genres ?? []).map((g: any) => g.name),
    overview: data.overview || '',
    poster: data.poster_path ? `${TMDB_POSTER}${data.poster_path}` : null,
    backdrop: data.backdrop_path ? `${TMDB_BACKDROP}${data.backdrop_path}` : null,
    trailerKey: trailer?.key ?? null,
    cast,
    directors,
    userRating,
    seasons,
    similar,
    localItem,
    localEpisodes,
  };
}

export async function fetchTmdbSeasonEpisodes(id: number, seasonNum: number) {
  const data = await cached(`season:${id}:${seasonNum}`, 10 * 60_000, () =>
    fetchJson(tmdbUrl(`/tv/${id}/season/${seasonNum}`))
  );
  const fedShow = findFederatedByTmdb(id, 'tv_show', findLocalByTmdb(id, 'tv_show'));
  const localEps = fedShow.episodes;
  const epMap = new Map<string, any>();
  for (const ep of localEps) {
    if (ep) epMap.set(`${ep.seasonNum}:${ep.episodeNum}`, ep);
  }
  const episodes = (data.episodes ?? []).map((e: any) => ({
    seasonNumber: e.season_number,
    episodeNumber: e.episode_number,
    name: e.name || `Episode ${e.episode_number}`,
    overview: e.overview || '',
    airDate: e.air_date || '',
    runtime: e.runtime || 0,
    rating: typeof e.vote_average === 'number' && e.vote_average > 0 ? Number(e.vote_average.toFixed(1)) : null,
    still: e.still_path ? `${TMDB_STILL}${e.still_path}` : null,
    localItem: epMap.get(`${e.season_number}:${e.episode_number}`) ?? null,
  }));
  return { seasonNumber: seasonNum, name: data.name || `Season ${seasonNum}`, episodes };
}

export async function discoverOpenLibrary(opts: { query?: string; subject?: string; sort?: string; page?: number; mode?: 'book' | 'audiobook' }) {
  return fetchOpenLibraryCatalog({
    query: opts.query,
    subject: opts.subject,
    sort: opts.sort ?? 'popular',
    page: Math.max(1, Number(opts.page ?? 1) || 1),
    mode: opts.mode ?? 'book',
  });
}

export async function discoverAppleBooks(opts: { query?: string; mode?: 'book' | 'audiobook'; shelf?: string }) {
  const mode = opts.mode ?? 'book';
  const q = (opts.query ?? '').trim();
  if (q) {
    const media = mode === 'audiobook' ? 'audiobook' : 'ebook';
    const data = await fetchJson(
      `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=${media}&limit=24`,
      {},
      10000
    ).catch(() => ({ results: [] }));
    const items = (data.results ?? []).map((b: any) => ({
      id: `itunes-${mode === 'audiobook' ? 'ab' : 'bk'}-${b.collectionId || b.trackId}`,
      mediaType: mode,
      title: String(b.trackName || b.collectionName || 'Untitled').replace(/\s*\(Unabridged\)\s*/gi, '').trim(),
      subtitle: String(b.artistName ?? ''),
      year: String(b.releaseDate ?? '').slice(0, 4),
      rating: typeof b.averageUserRating === 'number' ? Number((b.averageUserRating * 2).toFixed(1)) : null,
      poster: upscaleAppleImg(b.artworkUrl100),
      query: `${b.trackName || b.collectionName || ''} ${b.artistName ?? ''}`.trim(),
    }));
    return { items };
  }
  const feed = mode === 'audiobook' ? 'topaudiobooks' : opts.shelf === 'free' ? 'topfreeebooks' : 'toppaidebooks';
  const items = await fetchAppleRss(feed, '', mode);
  return { items };
}

export async function discoverAppleMusic(opts: { query?: string; shelf?: string }) {
  const q = (opts.query ?? '').trim();
  if (q) {
    const data = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=album&limit=30`, {}, 10000);
    const items = (data.results ?? []).map((a: any) => ({
      id: String(a.collectionId),
      collectionId: String(a.collectionId),
      mediaType: 'music',
      title: a.collectionName ?? 'Untitled Album',
      subtitle: a.artistName ?? '',
      year: (a.releaseDate ?? '').slice(0, 4),
      genre: a.primaryGenreName ?? '',
      trackCount: a.trackCount ?? 0,
      poster: upscaleAppleImg(a.artworkUrl100),
      query: `${a.artistName ?? ''} ${a.collectionName ?? ''} FLAC`.trim(),
    }));
    return { items };
  }
  const gid = MUSIC_GENRES[opts.shelf ?? 'top'] ?? '';
  const items = await cached(`music:${opts.shelf ?? 'top'}`, 5 * 60_000, () => fetchMusicChart(gid));
  return { items };
}

export async function discoverSteamGames(opts: { query?: string; shelf?: string }) {
  const q = (opts.query ?? '').trim();
  const shelf = opts.shelf ?? 'featured';
  if (['retro', 'snes', 'n64', 'gba', 'psx', 'nes', 'segaMD'].includes(shelf) && !q) {
    const list = shelf === 'retro' ? RETRO_CATALOG : RETRO_CATALOG.filter((g) => g.platform === shelf);
    return { items: list.map((g) => ({ ...g, mediaType: 'game' })) };
  }
  if (q) {
    const steam = await fetchJson(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=US`, {}, 10000);
    const rawItems = (steam.items ?? []).slice(0, 24);
    const enriched = await enrichSteamApps(rawItems.map((g: any) => Number(g.id)));
    const items = rawItems
      .filter((g: any) => enriched.get(Number(g.id))?.type !== 10)
      .map((g: any) => {
        const meta = enriched.get(Number(g.id));
        const isMac = Boolean(meta?.mac || g.platforms?.mac);
        return {
          id: String(g.id),
          mediaType: 'game',
          title: meta?.name || g.name,
          subtitle: isMac ? 'Windows · macOS' : 'Windows / Steam',
          year: meta?.year || '',
          rating: meta?.rating ?? null,
          overview: meta?.overview || '',
          poster: meta?.poster || g.tiny_image || null,
          query: g.name,
        };
      });
    return { items };
  }
  const items = await cached(`games:${shelf}`, 5 * 60_000, () => fetchSteamShelf(shelf));
  return { items };
}

export async function discoverOmniNonAdult(query: string) {
  const q = query.trim();
  if (!q) return { local: [], movies: [], tv: [], audiobooks: [], books: [], music: [], games: [] };
  const fedMap = getFederatedTmdbMap(getLocalTmdbMap());
  const [tmdbMulti, abRes, bkRes, musRes, gmRes] = await Promise.all([
    fetchJson(tmdbUrl('/search/multi', { query: q })).catch(() => ({ results: [] })),
    discoverAppleBooks({ query: q, mode: 'audiobook' }).catch(() => ({ items: [] })),
    discoverAppleBooks({ query: q, mode: 'book' }).catch(() => ({ items: [] })),
    discoverAppleMusic({ query: q }).catch(() => ({ items: [] })),
    discoverSteamGames({ query: q }).catch(() => ({ items: [] })),
  ]);
  const movies = (tmdbMulti.results ?? []).filter((x: any) => x.media_type === 'movie').slice(0, 8).map((x: any) => mapTmdbCard(x, 'movie', fedMap.idMap, fedMap.sourceMap));
  const tv = (tmdbMulti.results ?? []).filter((x: any) => x.media_type === 'tv').slice(0, 8).map((x: any) => mapTmdbCard(x, 'tv', fedMap.idMap, fedMap.sourceMap));
  return {
    local: searchFederatedLibrary(searchLocalLibrary(q), q),
    movies,
    tv,
    audiobooks: abRes.items.slice(0, 6),
    books: bkRes.items.slice(0, 6),
    music: musRes.items.slice(0, 6),
    games: gmRes.items.slice(0, 6),
  };
}
