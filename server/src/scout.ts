import { getShowWatchStats, listChildren, listMediaByCategories, listWatchlist } from './db.js';
import { fetchJson, formatBytes, getVault, hasTmdbCredentials } from './vault.js';

const TMDB_POSTER = 'https://image.tmdb.org/t/p/w500';
const TMDB_BACKDROP = 'https://image.tmdb.org/t/p/w1280';

export interface ScoutAlert {
  id: string;
  kind: 'new_episode' | 'quality_upgrade' | 'ssd_archive';
  title: string;
  subtitle: string;
  badge: string;
  actionLabel: string;
  itemId?: string;
  tmdbId?: number | null;
  mediaType?: 'movie' | 'tv';
  query?: string;
  filePath?: string;
  poster?: string | null;
  sizeBytes?: number;
}

export interface CalendarEntry {
  id: string;
  date: string;
  kind: 'episode' | 'movie';
  title: string;
  subtitle: string;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  poster: string | null;
  inLibrary: boolean;
}

let cachedScout: { exp: number; data: { alerts: ScoutAlert[]; calendar: CalendarEntry[]; scannedAt: number } } | null = null;

function tmdbUrl(route: string, params: Record<string, string | number | undefined> = {}) {
  // Credentials are added by fetchJson (tmdbAuth), in a header when a read access token is set (SEC-21).
  const qs = new URLSearchParams({ language: 'en-US' });
  for (const [k, v] of Object.entries(params)) {
    if (v !== '' && v != null) qs.set(k, String(v));
  }
  return `https://api.themoviedb.org/3${route}?${qs.toString()}`;
}

async function probeProwlarrBest(q: string, cat: string) {
  const { prowlarrKey } = getVault();
  const raw = await fetchJson(
    `http://127.0.0.1:9696/api/v1/search?query=${encodeURIComponent(q)}&categories=${cat}&type=search`,
    { headers: { 'X-Api-Key': prowlarrKey } },
    10000
  ).catch(() => []);
  const list = (Array.isArray(raw) ? raw : []).filter((r: any) => (r.seeders ?? 0) >= 3);
  list.sort((a: any, b: any) => (b.seeders ?? 0) - (a.seeders ?? 0));
  return list;
}

/** YYYY-MM-DD of `d` in the daemon's local time zone. Exported for tests. */
export function localDateString(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export async function runOnOpenScout(force = false): Promise<{ alerts: ScoutAlert[]; calendar: CalendarEntry[]; scannedAt: number }> {
  if (!force && cachedScout && cachedScout.exp > Date.now()) {
    return cachedScout.data;
  }

  const alerts: ScoutAlert[] = [];
  const calendar: CalendarEntry[] = [];
  // COR-42: TMDB air/release dates are calendar dates, so compare against the local calendar day;
  // the UTC day was off by one near midnight for anyone not on UTC.
  const today = localDateString(new Date());

  const localShows = listMediaByCategories(['tv_show'], 40).filter(
    (x): x is NonNullable<typeof x> => Boolean(x && !x.filesRemoved)
  );
  const localMovies = listMediaByCategories(['movie'], 60).filter(
    (x): x is NonNullable<typeof x> => Boolean(x && !x.filesRemoved)
  );
  const watchlist = listWatchlist();
  const showStats = getShowWatchStats();

  // 1. Check ongoing Library TV shows for newly aired missing episodes + upcoming air dates!
  await Promise.all(
    localShows.slice(0, 12).map(async (show) => {
      if (!show.tmdbId) return;
      try {
        const detail = await fetchJson(tmdbUrl(`/tv/${show.tmdbId}`), {}, 8000);
        const localEps = listChildren(show.id).filter((e): e is NonNullable<typeof e> => Boolean(e));
        const ownedSet = new Set(localEps.map((e) => `${e.seasonNum}:${e.episodeNum}`));

        // Next upcoming episode -> Release Calendar
        const nextAir = detail.next_episode_to_air;
        if (nextAir?.air_date && nextAir.air_date >= today) {
          const code = `S${String(nextAir.season_number).padStart(2, '0')}E${String(nextAir.episode_number).padStart(2, '0')}`;
          calendar.push({
            id: `cal-tv-${show.tmdbId}-${code}`,
            date: nextAir.air_date,
            kind: 'episode',
            title: `${show.title} ${code}`,
            subtitle: nextAir.name || 'New Episode Airing',
            tmdbId: show.tmdbId,
            mediaType: 'tv',
            poster: show.poster || (detail.poster_path ? `${TMDB_POSTER}${detail.poster_path}` : null),
            inLibrary: true,
          });
        }

        // Latest aired episode missing on disk -> New Episode Alert!
        const lastAir = detail.last_episode_to_air;
        if (lastAir?.season_number > 0 && lastAir?.episode_number > 0) {
          const k = `${lastAir.season_number}:${lastAir.episode_number}`;
          if (!ownedSet.has(k)) {
            const code = `S${String(lastAir.season_number).padStart(2, '0')}E${String(lastAir.episode_number).padStart(2, '0')}`;
            const q = `${show.title} ${code}`;
            const rels = await probeProwlarrBest(q, '5000');
            if (rels.length > 0) {
              alerts.push({
                id: `ep-${show.tmdbId}-${code}`,
                kind: 'new_episode',
                title: `${show.title} ${code} Dropped`,
                subtitle: `${lastAir.name || 'New Episode'} · ${rels[0].seeders} seeders · ${formatBytes(rels[0].size ?? 0)}`,
                badge: 'NEW EPISODE',
                actionLabel: `Grab ${code}`,
                tmdbId: show.tmdbId,
                mediaType: 'tv',
                query: q,
                poster: show.poster,
              });
            }
          }
        }

        // SSD Archive Steward: 100% watched show > 1.5 GB (still has files on disk)
        const st = showStats[show.id];
        if (st && st.totalEpisodes > 0 && st.onDiskEpisodes > 0 && st.watchedEpisodes >= st.totalEpisodes) {
          const totalSize = localEps.filter((e) => !e.filesRemoved).reduce((s, e) => s + (e.sizeBytes || 0), 0);
          if (totalSize > 1.5 * 1024 ** 3) {
            alerts.push({
              id: `arch-tv-${show.id}`,
              kind: 'ssd_archive',
              title: `Finished ${show.title} (${formatBytes(totalSize)})`,
              subtitle: `All ${st.totalEpisodes} episodes watched — remove files & keep watched in library.`,
              badge: 'SSD STEWARD',
              actionLabel: 'Remove Files',
              itemId: show.id,
              tmdbId: show.tmdbId,
              mediaType: 'tv',
              poster: show.poster,
              sizeBytes: totalSize,
            });
          }
        }
      } catch {
        // ignore single-show TMDB failure
      }
    })
  );

  // 2. Quality Upgrade Scout: spot 720p local movies & check if 1080p/4K is available!
  await Promise.all(
    localMovies
      .filter((m) => m.videoRes === '720p')
      .slice(0, 4)
      .map(async (mov) => {
        const q = `${mov.title} ${mov.year} 1080p`.trim();
        const rels = await probeProwlarrBest(q, '2000');
        const hiRes = rels.find((r: any) => /2160p|4k|1080p/i.test(String(r.title || '')));
        if (hiRes) {
          const tier = /2160p|4k/i.test(hiRes.title) ? '4K UHD' : '1080p';
          alerts.push({
            id: `upg-${mov.id}`,
            kind: 'quality_upgrade',
            title: `${mov.title}: ${tier} Upgrade Available`,
            subtitle: `Currently 720p on disk · Found ${tier} (${hiRes.seeders} seeders · ${formatBytes(hiRes.size ?? 0)})`,
            badge: 'QUALITY UPGRADE',
            actionLabel: `Upgrade to ${tier}`,
            tmdbId: mov.tmdbId,
            mediaType: 'movie',
            query: `${mov.title} ${mov.year} ${tier === '4K UHD' ? '2160p' : '1080p'}`.trim(),
            poster: mov.poster,
          });
        }
      })
  );

  // 3. SSD Archive Steward for completed movies > 2 GB
  for (const mov of localMovies) {
    if (mov.completed && !mov.filesRemoved && mov.sizeBytes > 2 * 1024 ** 3) {
      alerts.push({
        id: `arch-mov-${mov.id}`,
        kind: 'ssd_archive',
        title: `Watched: ${mov.title} (${formatBytes(mov.sizeBytes)})`,
        subtitle: `Already marked watched — remove files & keep watched in library.`,
        badge: 'SSD STEWARD',
        actionLabel: 'Remove Files',
        itemId: mov.id,
        tmdbId: mov.tmdbId,
        mediaType: 'movie',
        filePath: mov.filePath,
        poster: mov.poster,
        sizeBytes: mov.sizeBytes,
      });
    }
  }

  // 4. Upcoming Theatrical/Digital Movies + Watchlist TV air dates for Release Calendar
  try {
    const endDate = localDateString(new Date(Date.now() + 60 * 86400_000));
    const upRes = await fetchJson(
      tmdbUrl('/discover/movie', {
        region: 'US',
        with_original_language: 'en',
        'primary_release_date.gte': today,
        'primary_release_date.lte': endDate,
        sort_by: 'popularity.desc',
      }),
      {},
      8000
    );
    for (const m of (upRes.results ?? []).slice(0, 14)) {
      if (!m.release_date || String(m.release_date) < today) continue;
      calendar.push({
        id: `cal-mov-${m.id}`,
        date: m.release_date,
        kind: 'movie',
        title: m.title,
        subtitle: 'Theatrical / Digital Release',
        tmdbId: Number(m.id),
        mediaType: 'movie',
        poster: m.poster_path ? `${TMDB_POSTER}${m.poster_path}` : null,
        inLibrary: false,
      });
    }
  } catch {}

  // Also check Watchlist TV shows for upcoming episodes
  await Promise.all(
    watchlist
      .filter((w: any) => w.mediaType === 'tv' && w.discoverItem?.tmdbId)
      .slice(0, 6)
      .map(async (w: any) => {
        const tid = Number(w.discoverItem.tmdbId);
        if (localShows.some((s) => s.tmdbId === tid)) return;
        try {
          const detail = await fetchJson(tmdbUrl(`/tv/${tid}`), {}, 6000);
          const nextAir = detail.next_episode_to_air;
          if (nextAir?.air_date && nextAir.air_date >= today) {
            const code = `S${String(nextAir.season_number).padStart(2, '0')}E${String(nextAir.episode_number).padStart(2, '0')}`;
            calendar.push({
              id: `cal-wl-${tid}-${code}`,
              date: nextAir.air_date,
              kind: 'episode',
              title: `${w.title} ${code}`,
              subtitle: `Watchlist · ${nextAir.name || 'New Episode'}`,
              tmdbId: tid,
              mediaType: 'tv',
              poster: w.poster || (detail.poster_path ? `${TMDB_POSTER}${detail.poster_path}` : null),
              inLibrary: false,
            });
          }
        } catch {}
      })
  );

  calendar.sort((a, b) => a.date.localeCompare(b.date));

  const data = { alerts: alerts.slice(0, 10), calendar: calendar.slice(0, 20), scannedAt: Date.now() };
  cachedScout = { exp: Date.now() + 6 * 3600_000, data };
  return data;
}

export async function fetchEditorialCollections() {
  if (!hasTmdbCredentials()) return [];
  const defs = [
    {
      id: 'oled-hdr-showcase',
      title: '4K OLED HDR Reference Showcase',
      subtitle: 'Visual & Atmos masterpieces built for your 4K 240Hz OLED',
      accent: 'from-cyan-500/25 to-indigo-600/20 border-cyan-400/35',
      route: '/discover/movie',
      params: { with_genres: '878,12', 'vote_average.gte': 7.5, 'vote_count.gte': 1500, 'primary_release_date.gte': '2017-01-01', sort_by: 'popularity.desc' },
      mediaType: 'movie' as const,
    },
    {
      id: 'prestige-cinema',
      title: 'A24 & Prestige Cinema',
      subtitle: 'Bold auteur films & festival standouts (A24, NEON, Searchlight, Focus)',
      accent: 'from-amber-500/25 to-rose-600/20 border-amber-400/35',
      route: '/discover/movie',
      params: { with_companies: '41077|90733|43|10146', 'vote_average.gte': 7.1, 'vote_count.gte': 350, sort_by: 'popularity.desc' },
      mediaType: 'movie' as const,
    },
    {
      id: 'cyberpunk-mindbend',
      title: 'Cyberpunk & Mind-Bending Sci-Fi',
      subtitle: 'Dystopian noir, AI futures & cerebral thrillers',
      accent: 'from-fuchsia-500/25 to-violet-600/20 border-fuchsia-400/35',
      route: '/discover/tv',
      params: {
        with_genres: '10765,9648',
        without_genres: '16,10749,10751,10762',
        with_original_language: 'en',
        'vote_average.gte': 7.4,
        'vote_count.gte': 250,
        sort_by: 'popularity.desc',
      },
      mediaType: 'tv' as const,
    },
    {
      id: 'award-winners',
      title: 'Acclaimed Modern Classics (8.0+)',
      subtitle: 'Highest-rated critically acclaimed films of the last decade',
      accent: 'from-emerald-500/25 to-teal-600/20 border-emerald-400/35',
      route: '/discover/movie',
      params: { 'primary_release_date.gte': '2016-01-01', 'vote_average.gte': 7.9, 'vote_count.gte': 1200, sort_by: 'vote_average.desc' },
      mediaType: 'movie' as const,
    },
  ];

  return Promise.all(
    defs.map(async (d) => {
      const res = await fetchJson(tmdbUrl(d.route, d.params), {}, 8000).catch(() => ({ results: [] }));
      const items = (res.results ?? []).slice(0, 14).map((x: any) => ({
        id: `${d.mediaType}-${x.id}`,
        tmdbId: Number(x.id),
        mediaType: d.mediaType,
        title: x.title || x.name || 'Untitled',
        subtitle: String(x.release_date || x.first_air_date || '').slice(0, 4),
        year: String(x.release_date || x.first_air_date || '').slice(0, 4),
        overview: x.overview || '',
        rating: typeof x.vote_average === 'number' && x.vote_average > 0 ? Number(x.vote_average.toFixed(1)) : null,
        poster: x.poster_path ? `${TMDB_POSTER}${x.poster_path}` : null,
        backdrop: x.backdrop_path ? `${TMDB_BACKDROP}${x.backdrop_path}` : null,
        query: `${x.title || x.name} ${String(x.release_date || x.first_air_date || '').slice(0, 4)}`.trim(),
      }));
      return { id: d.id, title: d.title, subtitle: d.subtitle, accent: d.accent, items };
    })
  );
}
