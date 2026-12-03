import readline from 'readline';
import { pipeline, Readable } from 'stream';
import zlib from 'zlib';
import { getDb } from './db.js';
import { createIdleAbort, progressTap } from './streamUtil.js';
import { fetchJson, getMetacriticApiKey } from './vault.js';

export interface ExternalRatings {
  imdb: { rating: number; votes: number; url: string } | null;
  rottenTomatoes: { critics: number; audience?: number | null; url: string | null } | null;
  metacritic: { score: number; url: string | null } | null;
  awards: string | null;
}

export interface BookExternalRatings {
  openLibrary: { rating: number; count: number; url: string } | null;
  bookMarks: { verdict: string; url: string } | null;
  goodreadsUrl: string;
  bookMarksSearchUrl: string;
}

let imdbSyncRunning = false;

export async function ensureImdbRatingsDataset(): Promise<void> {
  if (imdbSyncRunning) return;
  const db = getDb();
  const row = db.prepare(`SELECT value FROM kv_meta WHERE key = 'imdb_ratings_synced_at'`).get() as { value?: string } | undefined;
  const lastSync = Number(row?.value ?? 0);
  const countRow = db.prepare(`SELECT count(*) AS c FROM imdb_ratings`).get() as { c: number };
  // Refresh if empty or older than 7 days
  if (countRow.c > 100_000 && Date.now() - lastSync < 7 * 24 * 3600_000) {
    return;
  }

  imdbSyncRunning = true;
  // Abort only when the download stalls: a total timeout cut slow links off mid-body (COR-7).
  const idle = createIdleAbort(60_000);
  try {
    console.log('[MediaHub] Syncing official IMDb ratings dataset (title.ratings.tsv.gz)...');
    const resp = await fetch('https://datasets.imdbws.com/title.ratings.tsv.gz', {
      headers: { 'User-Agent': 'MediaHub/4.1' },
      signal: idle.signal,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`IMDb dataset HTTP ${resp.status}`);
    }

    // pipeline() forwards a reset, aborted or corrupt download as an error instead of an unhandled
    // 'error' event, which used to take the whole daemon down at boot.
    let streamErr: Error | null = null;
    const gunzip = zlib.createGunzip();
    const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });
    rl.on('error', (err) => {
      streamErr = streamErr ?? err;
    });
    pipeline(Readable.fromWeb(resp.body as any), progressTap(() => idle.touch()), gunzip, (err) => {
      if (err) {
        streamErr = streamErr ?? err;
        rl.close();
      }
    });

    // COR-8: parse the whole download into memory first. The database is one shared DatabaseSync, so
    // a transaction left open across the `for await` below would make every other BEGIN in the daemon
    // throw and pull unrelated writes into this import (and its ROLLBACK). Rows are written afterwards
    // in short synchronous BEGIN…COMMIT batches with no await inside a transaction.
    const ids: string[] = [];
    const ratings: number[] = [];
    const voteCounts: number[] = [];
    let headerSkipped = false;
    for await (const line of rl) {
      if (!headerSkipped) {
        headerSkipped = true;
        continue;
      }
      const parts = line.split('	');
      if (parts.length < 3) continue;
      const votes = parseInt(parts[2], 10);
      if (!Number.isFinite(votes) || votes < 50) continue; // keeps ~450k real movies/shows, fast & compact!
      const rating = parseFloat(parts[1]);
      if (!Number.isFinite(rating)) continue;
      ids.push(parts[0]);
      ratings.push(rating);
      voteCounts.push(votes);
    }
    const failure = streamErr as Error | null;
    if (failure) throw failure;
    const n = await writeImdbRatings(ids, ratings, voteCounts);
    db.prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('imdb_ratings_synced_at', ?)`).run(String(Date.now()));
    console.log(`[MediaHub] IMDb ratings dataset loaded: ${n.toLocaleString()} titles indexed.`);
  } catch (err: any) {
    console.error('[MediaHub] IMDb dataset sync warning:', err?.message || err);
  } finally {
    idle.clear();
    imdbSyncRunning = false;
  }
}

const IMDB_WRITE_BATCH = 25_000;

/**
 * Writes parsed IMDb rows in synchronous batches. Each batch is a complete BEGIN…COMMIT with no await
 * inside, so other code sharing the connection never runs while the transaction is open; the loop only
 * yields to the event loop between batches. Exported for tests.
 */
export async function writeImdbRatings(ids: string[], ratings: number[], votes: number[]): Promise<number> {
  const db = getDb();
  const insert = db.prepare(`INSERT OR REPLACE INTO imdb_ratings (imdb_id, rating, votes) VALUES (?, ?, ?)`);
  let written = 0;
  for (let start = 0; start < ids.length; start += IMDB_WRITE_BATCH) {
    const end = Math.min(ids.length, start + IMDB_WRITE_BATCH);
    db.exec('BEGIN');
    try {
      for (let i = start; i < end; i++) insert.run(ids[i], ratings[i], votes[i]);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    written = end;
    if (end < ids.length) await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return written;
}

export function lookupLocalImdbRating(imdbId: string | null | undefined): { rating: number; votes: number; url: string } | null {
  if (!imdbId) return null;
  try {
    const row = getDb().prepare(`SELECT rating, votes FROM imdb_ratings WHERE imdb_id = ?`).get(imdbId) as
      | { rating: number; votes: number }
      | undefined;
    if (!row) return null;
    return { rating: Number(row.rating.toFixed(1)), votes: row.votes, url: `https://www.imdb.com/title/${imdbId}/` };
  } catch {
    return null;
  }
}

function normTitle(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

async function fetchMetacriticScore(title: string, year: string, type: 'movie' | 'tv'): Promise<{ score: number; url: string | null } | null> {
  // SEC-15: the key comes from METACRITIC_API_KEY / secrets.json; without one the Metascore lookup is off.
  const apiKey = getMetacriticApiKey();
  if (!apiKey) return null;
  try {
    const url = `https://backend.metacritic.com/finder/metacritic/search/${encodeURIComponent(title)}/web?apiKey=${encodeURIComponent(apiKey)}&marc=1&offset=0&limit=6`;
    const data = await fetchJson(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' } }, 7000);
    const items: any[] = data?.data?.items ?? [];
    const wantType = type === 'tv' ? 'tv' : 'movie';
    const targetNorm = normTitle(title);

    let best: any = null;
    for (const it of items) {
      const itType = String(it.type || '').toLowerCase();
      if (wantType === 'tv' && !itType.includes('tv') && !itType.includes('show')) continue;
      if (wantType === 'movie' && itType !== 'movie') continue;
      const score = it.criticScoreSummary?.score;
      if (typeof score !== 'number' || score <= 0) continue;
      const itNorm = normTitle(String(it.title || ''));
      const itYear = String(it.releaseDate || '').slice(0, 4);
      const exactTitle = itNorm === targetNorm || itNorm.includes(targetNorm) || targetNorm.includes(itNorm);
      const yearOk = !year || !itYear || Math.abs(Number(year) - Number(itYear)) <= 1;
      if (exactTitle && yearOk) {
        best = it;
        break;
      }
      if (!best && exactTitle) best = it;
    }
    if (!best) return null;
    const slugUrl = best.criticScoreSummary?.url ? `https://www.metacritic.com${best.criticScoreSummary.url}` : null;
    return { score: Number(best.criticScoreSummary.score), url: slugUrl };
  } catch {
    return null;
  }
}

async function fetchRottenTomatoesScore(
  title: string,
  year: string,
  type: 'movie' | 'tv'
): Promise<{ critics: number; audience?: number | null; url: string | null } | null> {
  try {
    const res = await fetch(`https://www.rottentomatoes.com/search?search=${encodeURIComponent(title)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const targetNorm = normTitle(title);

    // Parse <search-page-media-row ...> blocks
    const rows = Array.from(html.matchAll(/<search-page-media-row\b([^>]*)>([\s\S]*?)<\/search-page-media-row>/gi));
    let fallback: { critics: number; audience?: number | null; url: string | null } | null = null;
    for (const m of rows) {
      const attrs = m[1];
      const inner = m[2];
      const scoreMatch = attrs.match(/tomatometer-?score="(\d+)"/i);
      if (!scoreMatch) continue;
      const score = parseInt(scoreMatch[1], 10);
      if (!Number.isFinite(score) || score <= 0) continue;
      const audMatch = attrs.match(/audience-?score="(\d+)"/i);
      const audience = audMatch && Number.isFinite(parseInt(audMatch[1], 10)) && parseInt(audMatch[1], 10) > 0
        ? parseInt(audMatch[1], 10)
        : null;
      const hrefMatch = inner.match(/href="(https?:\/\/www\.rottentomatoes\.com\/(m|tv)\/[^"]+)"/i);
      const href = hrefMatch ? hrefMatch[1] : null;
      const kind = hrefMatch ? hrefMatch[2].toLowerCase() : '';
      if (type === 'movie' && kind === 'tv') continue;
      if (type === 'tv' && kind === 'm') continue;

      const titleMatch = inner.match(/slot="title"[^>]*>([\s\S]*?)<\/a>/i);
      const rowTitle = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, '').trim() : '';
      const yrMatch = attrs.match(/(?:release|start)-?year="(\d{4})"/i);
      const rowYear = yrMatch ? yrMatch[1] : '';

      const exactTitle = normTitle(rowTitle) === targetNorm || normTitle(rowTitle).includes(targetNorm);
      const yearOk = !year || !rowYear || Math.abs(Number(year) - Number(rowYear)) <= 1;
      if (exactTitle && yearOk) return { critics: score, audience, url: href };
      if (!fallback && exactTitle) fallback = { critics: score, audience, url: href };
    }
    return fallback;
  } catch {
    return null;
  }
}

async function fetchCinemetaExtras(imdbId: string | null | undefined, type: 'movie' | 'tv'): Promise<{ imdbRating: number | null; awards: string | null }> {
  if (!imdbId) return { imdbRating: null, awards: null };
  try {
    const cmType = type === 'tv' ? 'series' : 'movie';
    const d = await fetchJson(`https://v3-cinemeta.strem.io/meta/${cmType}/${encodeURIComponent(imdbId)}.json`, {}, 6000);
    const meta = d?.meta ?? {};
    const rating = meta.imdbRating ? parseFloat(String(meta.imdbRating)) : null;
    return {
      imdbRating: rating && Number.isFinite(rating) ? Number(rating.toFixed(1)) : null,
      awards: typeof meta.awards === 'string' && meta.awards.trim() ? meta.awards.trim() : null,
    };
  } catch {
    return { imdbRating: null, awards: null };
  }
}

export async function getExternalRatings(opts: {
  imdbId: string | null | undefined;
  title: string;
  year: string;
  type: 'movie' | 'tv';
}): Promise<ExternalRatings> {
  const db = getDb();
  const cacheKey = `${opts.type}:${opts.imdbId || normTitle(opts.title)}:${opts.year}`;
  const cachedRow = db.prepare(`SELECT payload_json, updated_at FROM external_ratings_cache WHERE cache_key = ?`).get(cacheKey) as
    | { payload_json: string; updated_at: number }
    | undefined;
  // Cache external ratings for 24 hours
  if (cachedRow && Date.now() - cachedRow.updated_at < 24 * 3600_000) {
    try {
      return JSON.parse(cachedRow.payload_json) as ExternalRatings;
    } catch {}
  }

  const localImdb = lookupLocalImdbRating(opts.imdbId);
  const [mc, rt, cm] = await Promise.all([
    fetchMetacriticScore(opts.title, opts.year, opts.type),
    fetchRottenTomatoesScore(opts.title, opts.year, opts.type),
    fetchCinemetaExtras(opts.imdbId, opts.type),
  ]);

  const imdb =
    localImdb ??
    (cm.imdbRating && opts.imdbId ? { rating: cm.imdbRating, votes: 0, url: `https://www.imdb.com/title/${opts.imdbId}/` } : null);

  const result: ExternalRatings = {
    imdb,
    rottenTomatoes: rt,
    metacritic: mc,
    awards: cm.awards,
  };

  try {
    db.prepare(`INSERT OR REPLACE INTO external_ratings_cache (cache_key, payload_json, updated_at) VALUES (?, ?, ?)`)
      .run(cacheKey, JSON.stringify(result), Date.now());
  } catch {}

  return result;
}

export async function getBookExternalRatings(opts: {
  title: string;
  author?: string;
}): Promise<BookExternalRatings> {
  const title = String(opts.title || '').trim();
  const author = String(opts.author || '').trim();
  const qStr = [title, author].filter(Boolean).join(' ');
  const goodreadsUrl = `https://www.goodreads.com/search?q=${encodeURIComponent(qStr)}`;
  const bookMarksSearchUrl = `https://bookmarks.reviews/?s=${encodeURIComponent(title)}`;

  const db = getDb();
  const cacheKey = `book:${normTitle(title)}:${normTitle(author)}`;
  const cachedRow = db.prepare(`SELECT payload_json, updated_at FROM external_ratings_cache WHERE cache_key = ?`).get(cacheKey) as
    | { payload_json: string; updated_at: number }
    | undefined;
  if (cachedRow && Date.now() - cachedRow.updated_at < 24 * 3600_000) {
    try {
      return JSON.parse(cachedRow.payload_json) as BookExternalRatings;
    } catch {}
  }

  let openLibrary: BookExternalRatings['openLibrary'] = null;
  try {
    const qs = new URLSearchParams({ title, limit: '3', fields: 'key,title,author_name,ratings_average,ratings_count' });
    if (author) qs.set('author', author);
    const data = await fetchJson(`https://openlibrary.org/search.json?${qs.toString()}`, {}, 7000);
    const docs: any[] = data?.docs ?? [];
    const hit = docs.find((d) => d.ratings_average && Number(d.ratings_count) > 0) ?? docs[0];
    if (hit?.key) {
      let avg = Number(hit.ratings_average ?? 0);
      let cnt = Number(hit.ratings_count ?? 0);
      if ((!avg || !cnt) && String(hit.key).startsWith('/works/')) {
        const rd = await fetchJson(`https://openlibrary.org${hit.key}/ratings.json`, {}, 5000).catch(() => null);
        avg = Number(rd?.summary?.average ?? 0);
        cnt = Number(rd?.summary?.count ?? 0);
      }
      if (avg > 0 && cnt > 0) {
        openLibrary = {
          rating: Number(avg.toFixed(2)),
          count: Math.floor(cnt),
          url: `https://openlibrary.org${hit.key}`,
        };
      }
    }
  } catch {
    // non-fatal
  }

  let bookMarks: BookExternalRatings['bookMarks'] = null;
  try {
    const res = await fetch(bookMarksSearchUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const html = await res.text();
      const targetNorm = normTitle(title);
      const cardRe = /href="(https?:\/\/bookmarks\.reviews\/reviews\/[^"]+)"[^>]*>([\s\S]{0,600}?)<\/a>/gi;
      for (const m of html.matchAll(cardRe)) {
        const href = m[1];
        const txt = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (normTitle(txt).includes(targetNorm) || href.toLowerCase().includes(targetNorm.replace(/\s+/g, '-'))) {
          const verdictMatch = html.slice(m.index ?? 0, (m.index ?? 0) + 1200).match(/\b(Rave|Positive|Mixed|Pan)\b/i);
          bookMarks = {
            verdict: verdictMatch ? verdictMatch[1] : 'Reviewed',
            url: href,
          };
          break;
        }
      }
    }
  } catch {
    // non-fatal
  }

  const result: BookExternalRatings = {
    openLibrary,
    bookMarks,
    goodreadsUrl,
    bookMarksSearchUrl,
  };
  try {
    db.prepare(`INSERT OR REPLACE INTO external_ratings_cache (cache_key, payload_json, updated_at) VALUES (?, ?, ?)`)
      .run(cacheKey, JSON.stringify(result), Date.now());
  } catch {}
  return result;
}
