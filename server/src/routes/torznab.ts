import { Router } from 'express';
import { TtlCache } from '../cache.js';
import { getCustomSourceById } from '../customSources.js';
import { GENERIC_USER_AGENT } from '../privacy.js';
import { safeFetch } from '../safeFetch.js';
import { isValidTorrentHash, validateDownloadUrl } from '../torrentClient.js';
import { isAdultReleaseTitle, queryDhtCsvSource, queryRssMagnetSource, queryTorznabSource } from '../torrentIndex.js';
import { enrichMagnetWithTrackers } from '../vault.js';

export const torznabRouter = Router();

// SEC-23: a generic User-Agent; torrent and catalog sites are not told which software or project is asking.
const UA = GENERIC_USER_AGENT;
const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024; // 2 MB cap on upstream HTML/XML/JSON responses
const bridgeCache = new TtlCache(300);

export interface TorznabItem {
  title: string;
  guid: string;
  magnet?: string;
  torrentUrl?: string;
  infoHash?: string;
  size: number;
  seeders: number;
  leechers: number;
  pubDate: string;
  categories: number[];
  comments?: string;
}

function xmlEsc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnesc(s: string): string {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#0?39;/g, "'")
    .trim();
}

function clampCount(n: any): number {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v < 0 || v > 500_000) return 1; // guards uint32 underflow
  return Math.floor(v);
}

function parseSizeToBytes(numStr: string, unitStr: string): number {
  const num = parseFloat(numStr);
  if (!Number.isFinite(num)) return 0;
  const u = unitStr.toLowerCase();
  if (u.startsWith('t')) return Math.floor(num * 1024 ** 4);
  if (u.startsWith('g')) return Math.floor(num * 1024 ** 3);
  if (u.startsWith('m')) return Math.floor(num * 1024 ** 2);
  if (u.startsWith('k')) return Math.floor(num * 1024);
  return Math.floor(num);
}

function sanitizeSolrTerms(raw: string): string {
  const words = String(raw || '')
    .replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, ' ')
    .replace(/\b(AND|OR|NOT)\b/gi, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 10);
  if (words.length === 0) return '';
  if (words.length === 1) return words[0];
  return words.join(' AND ');
}

/**
 * Hardened upstream fetcher for Torznab bridges:
 * - Uses redirect: 'manual' and re-validates every hop against SSRF / private / Tailscale hosts
 * - Streams body with a strict byte-size cap to prevent memory exhaustion
 * - Retries once on transient TCP reset / 502-504 errors
 */
export async function safeUpstreamText(
  rawUrl: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number } = {}
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 12000;
  const maxBytes = opts.maxBytes ?? MAX_UPSTREAM_BYTES;
  let lastErr: Error | null = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let currentUrl = validateDownloadUrl(rawUrl, { allowLocalProwlarr: false }).toString();
      for (let hop = 0; hop <= 2; hop++) {
        const resp = await safeFetch(currentUrl, {
          headers: { 'User-Agent': UA, ...(opts.headers ?? {}) },
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          maxBytes,
        });
        const loc = resp.headers.get('location') ?? '';
        if (resp.status >= 300 && resp.status < 400 && loc) {
          if (hop === 2) throw new Error('Too many redirects from upstream bridge');
          const nextUrl = new URL(loc, currentUrl).toString();
          currentUrl = validateDownloadUrl(nextUrl, { allowLocalProwlarr: false }).toString();
          continue;
        }
        if (!resp.ok) {
          const err = new Error(`HTTP ${resp.status} on ${currentUrl.split('?')[0]}`);
          if (resp.status >= 502 && resp.status <= 504 && attempt === 0) throw err;
          throw Object.assign(err, { noRetry: true });
        }
        const contentLen = Number(resp.headers.get('content-length') || 0);
        if (Number.isFinite(contentLen) && contentLen > maxBytes) {
          throw Object.assign(new Error(`Upstream response exceeds ${maxBytes} byte cap`), { noRetry: true });
        }
        if (!resp.body) return '';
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
              throw Object.assign(new Error(`Upstream response exceeds ${maxBytes} byte cap`), { noRetry: true });
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          }
        }
        return Buffer.concat(chunks).toString('utf8');
      }
      throw Object.assign(new Error('Upstream redirect loop'), { noRetry: true });
    } catch (err: any) {
      lastErr = err;
      if (err?.noRetry || attempt === 1) throw err;
      if (!/502|503|504|reset|ECONNRESET|socket|fetch failed/i.test(String(err?.message ?? ''))) throw err;
    }
  }
  throw lastErr ?? new Error('Upstream fetch failed');
}

async function safeUpstreamJson<T = any>(
  rawUrl: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number } = {}
): Promise<T> {
  const text = await safeUpstreamText(rawUrl, {
    ...opts,
    headers: { Accept: 'application/json', ...(opts.headers ?? {}) },
  });
  return (text.trim() ? JSON.parse(text) : {}) as T;
}

export function renderCaps(
  name: string,
  cats: Array<{ id: number; name: string }>,
  tvSearch = false,
  movieSearch = false,
  bookSearch = false,
  audioSearch = true
): string {
  const catXml = cats.map((c) => `    <category id="${c.id}" name="${xmlEsc(c.name)}" />`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <server title="${xmlEsc(name)}" />
  <limits default="50" max="100" />
  <searching>
    <search available="yes" supportedParams="q" />
    <tv-search available="${tvSearch ? 'yes' : 'no'}" supportedParams="${tvSearch ? 'q,imdbid,season,ep' : ''}" />
    <movie-search available="${movieSearch ? 'yes' : 'no'}" supportedParams="${movieSearch ? 'q,imdbid' : ''}" />
    <audio-search available="${audioSearch ? 'yes' : 'no'}" supportedParams="${audioSearch ? 'q' : ''}" />
    <book-search available="${bookSearch ? 'yes' : 'no'}" supportedParams="${bookSearch ? 'q,title,author' : ''}" />
  </searching>
  <categories>
${catXml}
  </categories>
</caps>`;
}

/**
 * Renders Torznab 1.3 RSS XML supporting:
 * - Direct HTTPS .torrent URL enclosures (preserves HTTP WebSeeds & BEP 52 metadata)
 * - Magnet-only enclosures (auto-enriched with verified public trackers)
 * - Dual .torrent enclosure + torznab:attr magneturl + optional 40/64-char hex infohash
 */
export function renderRss(title: string, items: TorznabItem[]): string {
  const itemsXml = items
    .map((it) => {
      const rawTorrent = String(it.torrentUrl || '').trim();
      const hasTorrent = /^https?:\/\//i.test(rawTorrent);
      const rawMagnet = String(it.magnet || '').trim();
      const enrichedMagnet = rawMagnet.toLowerCase().startsWith('magnet:') ? enrichMagnetWithTrackers(rawMagnet) : '';
      const enclosureUrl = hasTorrent ? rawTorrent : enrichedMagnet;
      if (!enclosureUrl) return '';

      const catTags = it.categories.map((c) => `      <torznab:attr name="category" value="${c}" />`).join('\n');
      const sizeBytes = Math.max(0, Math.floor(Number(it.size) || 0));
      const cleanHash = String(it.infoHash || '').trim().toLowerCase();
      const hashTag = isValidTorrentHash(cleanHash)
        ? `\n      <torznab:attr name="infohash" value="${xmlEsc(cleanHash)}" />`
        : '';
      const magnetAttr = enrichedMagnet
        ? `\n      <torznab:attr name="magneturl" value="${xmlEsc(enrichedMagnet)}" />`
        : '';
      const commentsTag = it.comments ? `\n      <comments>${xmlEsc(it.comments)}</comments>` : '';

      return `    <item>
      <title>${xmlEsc(it.title)}</title>
      <guid isPermaLink="false">${xmlEsc(it.guid)}</guid>
      <pubDate>${xmlEsc(it.pubDate)}</pubDate>${commentsTag}
      <size>${sizeBytes}</size>
      <link>${xmlEsc(enclosureUrl)}</link>
      <enclosure url="${xmlEsc(enclosureUrl)}" length="${sizeBytes}" type="application/x-bittorrent" />
${catTags}
      <torznab:attr name="seeders" value="${clampCount(it.seeders)}" />
      <torznab:attr name="peers" value="${clampCount(it.seeders) + clampCount(it.leechers)}" />${hashTag}${magnetAttr}
      <torznab:attr name="downloadvolumefactor" value="0" />
      <torznab:attr name="uploadvolumefactor" value="1" />
    </item>`;
    })
    .filter(Boolean)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>${xmlEsc(title)}</title>
${itemsXml}
  </channel>
</rss>`;
}

function mapSolidCategory(cat: number, title: string): number[] {
  const low = title.toLowerCase();
  if (cat === 9) return [7000, 7020];
  if (low.includes('audiobook') || low.includes('.m4b') || low.includes('unabridged')) return [3030, 3000];
  if (cat === 3) return [3000, 3040];
  if (cat === 5 || cat === 6) return [4000, 4050];
  if (cat === 2) {
    if (/s\d{2}e\d{2}|season\s*\d+/i.test(title)) return [5000];
    return [2000];
  }
  if (cat === 1) return [3000, 3030, 4050, 8000];
  return [2000, 5000, 8000];
}

// ============================================================
// Dynamic Torznab Bridge for User-Configured Custom Sources (/torznab/custom/:id)
// Supports dht-search-api, tv-json-api, movie-json-api, audiobook-html, dht-csv-api, torznab, and rss-magnet
// ============================================================
torznabRouter.get('/custom/:id', async (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  const src = getCustomSourceById(String(req.params.id || ''));
  if (!src || !src.enabled) {
    return res.status(404).send(renderRss('Custom Source Not Found', []));
  }
  const t = String(req.query.t ?? 'search');
  const base = src.baseUrl.replace(/\/+$/, '');
  const titleLabel = src.name;

  if (t === 'caps') {
    if (src.adapter === 'movie-json-api') {
      return res.send(
        renderCaps(titleLabel, [{ id: 2000, name: 'Movies' }, { id: 2040, name: 'Movies/HD' }, { id: 2045, name: 'Movies/UHD' }], false, true, false)
      );
    }
    if (src.adapter === 'tv-json-api') {
      return res.send(renderCaps(titleLabel, [{ id: 5000, name: 'TV' }, { id: 5040, name: 'TV/HD' }], true, false, false));
    }
    if (src.adapter === 'audiobook-html') {
      return res.send(renderCaps(titleLabel, [{ id: 3000, name: 'Audio' }, { id: 3030, name: 'Audio/Audiobook' }], false, false, true));
    }
    return res.send(
      renderCaps(
        titleLabel,
        [
          { id: 1000, name: 'Console' },
          { id: 2000, name: 'Movies' },
          { id: 3000, name: 'Audio' },
          { id: 3030, name: 'Audio/Audiobook' },
          { id: 4000, name: 'PC' },
          { id: 4050, name: 'PC/Games' },
          { id: 5000, name: 'TV' },
          { id: 7000, name: 'Books' },
          { id: 8000, name: 'Other' },
        ],
        true,
        true,
        true
      )
    );
  }

  try {
    const qParts = [req.query.q, req.query.title, req.query.author].map((x) => String(x ?? '').trim()).filter(Boolean);
    const q = qParts.join(' ');

    if (src.adapter === 'dht-search-api') {
      const data = await safeUpstreamJson(`${base}/api/v1/search?q=${encodeURIComponent(q || '2026')}&sort=seeders`);
      const items: TorznabItem[] = (data.results ?? [])
        .filter((r: any) => r.infohash && r.title && Number(r.category ?? r.cat ?? 0) !== 10 && !isAdultReleaseTitle(String(r.title)))
        .slice(0, 50)
        .map((r: any) => {
          const hash = String(r.infohash).toLowerCase();
          const title = String(r.title);
          return {
            title,
            guid: `${src.id}:${hash}`,
            magnet: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(title)}`,
            infoHash: hash,
            size: Number(r.size ?? 0) || 0,
            seeders: clampCount(r.seeders),
            leechers: clampCount(r.leechers),
            pubDate: new Date(r.createdAt || Date.now()).toUTCString(),
            categories: mapSolidCategory(Number(r.category ?? 0), title),
          };
        });
      return res.send(renderRss(titleLabel, items));
    }

    if (src.adapter === 'tv-json-api') {
      const imdbRaw = String(req.query.imdbid ?? '').replace(/^tt/i, '').trim();
      const url = imdbRaw
        ? `${base}/api/get-torrents?limit=100&imdb_id=${encodeURIComponent(imdbRaw)}`
        : `${base}/api/get-torrents?limit=100&page=1`;
      const data = await safeUpstreamJson(url);
      let list: any[] = data.torrents ?? [];
      if (q && !imdbRaw) {
        const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
        list = list.filter((x) => {
          const hay = `${x.title ?? ''} ${x.filename ?? ''}`.toLowerCase();
          return tokens.every((tk) => hay.includes(tk));
        });
      }
      const items: TorznabItem[] = list
        .filter((x) => x.hash && !isAdultReleaseTitle(String(x.title || x.filename || '')))
        .slice(0, 60)
        .map((x) => {
          const title = String(x.title || x.filename || 'Episode');
          const hash = String(x.hash).toLowerCase();
          return {
            title,
            guid: `${src.id}:${x.id ?? hash}`,
            magnet: x.magnet_url || `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(title)}`,
            infoHash: hash,
            size: Number(x.size_bytes ?? 0) || 0,
            seeders: clampCount(x.seeds),
            leechers: clampCount(x.peers),
            pubDate: new Date((Number(x.date_released_unix ?? 0) || Math.floor(Date.now() / 1000)) * 1000).toUTCString(),
            categories: [5000, 5040],
          };
        });
      return res.send(renderRss(titleLabel, items));
    }

    if (src.adapter === 'movie-json-api') {
      const imdb = String(req.query.imdbid ?? '').trim();
      const term = imdb ? (imdb.startsWith('tt') ? imdb : `tt${imdb}`) : q;
      const qs = new URLSearchParams({ limit: '30', sort_by: 'seeds' });
      if (term) qs.set('query_term', term);
      const data = await safeUpstreamJson(`${base}/api/v2/list_movies.json?${qs.toString()}`);
      const items: TorznabItem[] = [];
      for (const m of data?.data?.movies ?? []) {
        for (const tor of m.torrents ?? []) {
          if (!tor.hash) continue;
          const hash = String(tor.hash).toLowerCase();
          const title = `${m.title_long || m.title} [${tor.quality}] [${tor.type || 'WEB'}]`;
          if (isAdultReleaseTitle(title)) continue;
          items.push({
            title,
            guid: `${src.id}:${m.id}:${hash}`,
            magnet: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(title)}`,
            infoHash: hash,
            size: Number(tor.size_bytes ?? 0) || 0,
            seeders: clampCount(tor.seeds),
            leechers: clampCount(tor.peers),
            pubDate: new Date(tor.date_uploaded_unix ? Number(tor.date_uploaded_unix) * 1000 : Date.now()).toUTCString(),
            categories: tor.quality === '2160p' ? [2000, 2045] : [2000, 2040],
          });
        }
      }
      return res.send(renderRss(titleLabel, items.slice(0, 60)));
    }

    if (src.adapter === 'audiobook-html') {
      const searchUrl = q ? `${base}/?s=${encodeURIComponent(q)}` : `${base}/`;
      const html = await safeUpstreamText(searchUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
        timeoutMs: 12000,
      });
      const hostEsc = new URL(base).host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const linkRx = new RegExp(`<a[^>]+href="(https?:\\/\\/${hostEsc}\\/abss\\/[^"]+)"[^>]*>([^<]+)<\\/a>`, 'gi');
      const seenUrls = new Set<string>();
      const posts: Array<{ url: string; title: string }> = [];
      for (const m of html.matchAll(linkRx)) {
        const u = m[1];
        const title = m[2].trim();
        if (!title || title.length < 3 || seenUrls.has(u) || isAdultReleaseTitle(title)) continue;
        seenUrls.add(u);
        posts.push({ url: u, title });
        if (posts.length >= 10) break;
      }
      const items = (
        await Promise.all(
          posts.map(async (p): Promise<TorznabItem | null> => {
            try {
              const page = await safeUpstreamText(p.url, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
                timeoutMs: 10000,
              });
              const ihMatch = page.match(/Info Hash:?[\s\S]{0,120}?([0-9a-fA-F]{40})/i);
              if (!ihMatch) return null;
              const hash = ihMatch[1].toLowerCase();
              const szMatch = page.match(/Combined File Size:[\s\S]{0,120}?<span[^>]*>([\d.]+)<\/span>\s*([KMGTP]?Bytes|[KMGTP]B)/i);
              const size = szMatch ? parseSizeToBytes(szMatch[1], szMatch[2]) : 250 * 1024 * 1024;
              return {
                title: p.title,
                guid: `${src.id}:${hash}`,
                magnet: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(p.title)}`,
                infoHash: hash,
                size,
                seeders: 10,
                leechers: 2,
                pubDate: new Date().toUTCString(),
                categories: [3030, 3000],
              };
            } catch {
              return null;
            }
          })
        )
      ).filter((x): x is TorznabItem => x !== null);
      return res.send(renderRss(titleLabel, items));
    }

    if (src.adapter === 'dht-csv-api' || src.adapter === 'torznab' || src.adapter === 'rss-magnet') {
      const rows =
        src.adapter === 'dht-csv-api'
          ? await queryDhtCsvSource(src, q || '2026', { size: 50 })
          : src.adapter === 'torznab'
          ? await queryTorznabSource(src, q || '2026')
          : await queryRssMagnetSource(src, q);
      const items: TorznabItem[] = rows.slice(0, 60).map((r) => ({
        title: r.title,
        guid: r.guid || `${src.id}:${r.infoHash || r.title}`,
        magnet: r.magnetUrl || (r.infoHash ? `magnet:?xt=urn:btih:${r.infoHash}&dn=${encodeURIComponent(r.title)}` : undefined),
        torrentUrl: r.torrentUrl || undefined,
        infoHash: r.infoHash || undefined,
        size: r.sizeBytes || 0,
        seeders: clampCount(r.seeders),
        leechers: clampCount(r.leechers),
        pubDate: new Date(r.publishedAt || Date.now()).toUTCString(),
        categories: [2000, 5000, 8000],
      }));
      return res.send(renderRss(titleLabel, items));
    }

    return res.send(renderRss(titleLabel, []));
  } catch {
    return res.send(renderRss(titleLabel, []));
  }
});

// ============================================================
// 5. Internet Archive Collection-Scoped Open-Media Torznab Bridge (/torznab/archive)
//    Covers Movies (2000), TV/Docs (5000), Lossless etree FLAC (3040), Netlabels (3000),
//    Audiobooks/OTR (3030), Open Texts/EPUBs (7000/7020, excluding borrow-only CDL),
//    and Software Library (4000/4050) — emits _archive.torrent (HTTP WebSeeds) + btih magnet!
// ============================================================
export function buildArchiveSolrQuery(rawCats: string, rawQuery: string): { solrQuery: string; fallbackCats: number[] } {
  const catIds = String(rawCats || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);

  const clauses: string[] = [];
  const defaultCats = new Set<number>();

  const hasCat = (target: number) => catIds.some((c) => c === target || Math.floor(c / 1000) * 1000 === target);
  const hasExact = (target: number) => catIds.includes(target);

  if (catIds.length === 0 || hasCat(8000)) {
    clauses.push('collection:(feature_films OR classic_tv OR prelinger OR etree OR librivoxaudio OR netlabels)');
    defaultCats.add(8000);
  } else {
    if (hasCat(2000)) {
      clauses.push('collection:(feature_films OR prelinger)');
      defaultCats.add(2000);
    }
    if (hasCat(5000)) {
      clauses.push('collection:(classic_tv OR prelinger OR mit_ocw)');
      defaultCats.add(5000);
    }
    if (hasExact(3030)) {
      clauses.push('collection:(librivoxaudio OR oldtimeradio OR audio_bookspoetry)');
      defaultCats.add(3030);
      defaultCats.add(3000);
    } else if (hasExact(3040)) {
      clauses.push('(collection:(etree OR netlabels) AND (format:"24bit Flac" OR format:"Flac"))');
      defaultCats.add(3040);
      defaultCats.add(3000);
    } else if (hasCat(3000)) {
      clauses.push('collection:(etree OR netlabels OR librivoxaudio)');
      defaultCats.add(3000);
    }
    if (hasCat(7000)) {
      // Strictly exclude Controlled Digital Lending (borrow-only) items
      clauses.push('(mediatype:texts AND (format:"EPUB" OR format:"Text PDF") AND NOT collection:(inlibrary OR printdisabled OR lending))');
      defaultCats.add(7000);
      defaultCats.add(7020);
    }
    if (hasCat(4000) || hasCat(1000)) {
      clauses.push('collection:(softwarelibrary_msdos OR softwarelibrary_mac OR softwarelibrary)');
      defaultCats.add(4000);
      defaultCats.add(4050);
    }
  }

  if (clauses.length === 0) {
    clauses.push('collection:(feature_films OR classic_tv OR etree OR librivoxaudio)');
    defaultCats.add(8000);
  }

  const scopeClause = clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`;
  const cleanQ = sanitizeSolrTerms(rawQuery);
  const textClause = cleanQ ? ` AND (${cleanQ})` : '';
  return {
    solrQuery: `${scopeClause} AND format:"Archive BitTorrent"${textClause}`,
    fallbackCats: Array.from(defaultCats),
  };
}

function inferArchiveCategories(doc: any, fallback: number[]): number[] {
  const cols: string[] = Array.isArray(doc.collection)
    ? doc.collection.map((x: any) => String(x).toLowerCase())
    : doc.collection
    ? [String(doc.collection).toLowerCase()]
    : [];
  const mt = String(doc.mediatype || '').toLowerCase();
  const out = new Set<number>();

  if (cols.some((c) => c === 'etree')) {
    out.add(3000);
    out.add(3040);
  }
  if (cols.some((c) => c === 'netlabels')) {
    out.add(3000);
    out.add(3040);
  }
  if (cols.some((c) => c === 'librivoxaudio' || c === 'oldtimeradio' || c === 'audio_bookspoetry')) {
    out.add(3000);
    out.add(3030);
  }
  if (cols.some((c) => c === 'feature_films' || c === 'prelinger')) {
    out.add(2000);
  }
  if (cols.some((c) => c === 'classic_tv' || c === 'mit_ocw')) {
    out.add(5000);
  }
  if (mt === 'texts') {
    out.add(7000);
    out.add(7020);
  }
  if (mt === 'software' || cols.some((c) => c.startsWith('softwarelibrary'))) {
    out.add(4000);
    out.add(4050);
  }
  if (out.size === 0) {
    for (const f of fallback) out.add(f);
  }
  return Array.from(out);
}

function estimateArchiveSeeders(downloads: any): number {
  const d = Number(downloads ?? 0);
  if (!Number.isFinite(d) || d <= 0) return 10; // IA HTTP WebSeeds guarantee steady availability
  return Math.max(8, Math.min(250, Math.round(Math.log10(d + 10) * 28)));
}

torznabRouter.get('/archive', async (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  const t = String(req.query.t ?? 'search');
  if (t === 'caps') {
    return res.send(
      renderCaps(
        'Internet Archive (Open Media)',
        [
          { id: 2000, name: 'Movies' },
          { id: 3000, name: 'Audio' },
          { id: 3030, name: 'Audio/Audiobook' },
          { id: 3040, name: 'Audio/Lossless' },
          { id: 4000, name: 'PC' },
          { id: 4050, name: 'PC/Games' },
          { id: 5000, name: 'TV' },
          { id: 7000, name: 'Books' },
          { id: 7020, name: 'Books/EBook' },
          { id: 8000, name: 'Other' },
        ],
        true,
        true,
        true,
        true
      )
    );
  }

  try {
    const qParts = [req.query.q, req.query.title, req.query.author].map((x) => String(x ?? '').trim()).filter(Boolean);
    const q = qParts.join(' ');
    const catStr = String(req.query.cat ?? '');
    const { solrQuery, fallbackCats } = buildArchiveSolrQuery(catStr, q);
    const cacheKey = `ia:${catStr}:${q.toLowerCase()}`;

    const items = await bridgeCache.getOrSet(cacheKey, 5 * 60_000, async (): Promise<TorznabItem[]> => {
      const qs = new URLSearchParams();
      qs.set('q', solrQuery);
      for (const field of ['identifier', 'title', 'btih', 'item_size', 'publicdate', 'mediatype', 'collection', 'downloads', 'creator']) {
        qs.append('fl[]', field);
      }
      if (!q) qs.append('sort[]', 'downloads desc');
      qs.set('rows', '40');
      qs.set('output', 'json');

      const data = await safeUpstreamJson(`https://archive.org/advancedsearch.php?${qs.toString()}`, { timeoutMs: 14000 });
      const docs: any[] = data?.response?.docs ?? [];
      const out: TorznabItem[] = [];

      for (const doc of docs) {
        const id = String(doc.identifier || '').trim();
        if (!id) continue;
        const rawTitle = Array.isArray(doc.title) ? doc.title[0] : doc.title;
        const rawCreator = Array.isArray(doc.creator) ? doc.creator[0] : doc.creator;
        const baseTitle = String(rawTitle || id).trim();
        const cats = inferArchiveCategories(doc, fallbackCats);
        const tag = cats.includes(3040)
          ? '[FLAC · Archive.org]'
          : cats.includes(3030)
          ? '[Audiobook · Archive.org]'
          : cats.includes(7020)
          ? '[Open eBook · Archive.org]'
          : '[Archive.org]';
        const fullTitle =
          rawCreator && !baseTitle.toLowerCase().includes(String(rawCreator).toLowerCase().slice(0, 14))
            ? `${baseTitle} - ${String(rawCreator).trim()} ${tag}`
            : `${baseTitle} ${tag}`;

        const rawBtih = Array.isArray(doc.btih) ? doc.btih[0] : doc.btih;
        const btih = String(rawBtih || '').trim().toLowerCase();
        const validHash = isValidTorrentHash(btih) ? btih : '';
        const torrentUrl = `https://archive.org/download/${encodeURIComponent(id)}/${encodeURIComponent(id)}_archive.torrent`;
        const magnet = validHash ? `magnet:?xt=urn:btih:${validHash}&dn=${encodeURIComponent(baseTitle)}` : undefined;

        out.push({
          title: fullTitle,
          guid: `archive:${id}`,
          torrentUrl,
          magnet,
          infoHash: validHash || undefined,
          size: Number(doc.item_size ?? 0) || 0,
          seeders: estimateArchiveSeeders(doc.downloads),
          leechers: 2,
          pubDate: new Date(doc.publicdate || Date.now()).toUTCString(),
          categories: cats,
          comments: `https://archive.org/details/${encodeURIComponent(id)}`,
        });
      }
      return out;
    });

    res.send(renderRss('Internet Archive (Open Media)', items));
  } catch {
    res.send(renderRss('Internet Archive (Open Media)', []));
  }
});

// ============================================================
// 6. LibriVox Public-Domain Audiobooks Torznab Bridge (/torznab/librivox)
//    20,000+ completed PD audiobooks -> IA batch btih + _archive.torrent WebSeeds (Cat 3030)
// ============================================================
function extractArchiveIdFromUrl(rawUrl: string): string {
  const m = String(rawUrl || '').match(/archive\.org\/details\/([^/?#]+)/i);
  return m ? decodeURIComponent(m[1]).trim() : '';
}

async function batchLookupArchiveTorrentMeta(iaIds: string[]): Promise<Map<string, { btih: string; size: number; downloads: number; pubDate: string }>> {
  const out = new Map<string, { btih: string; size: number; downloads: number; pubDate: string }>();
  const cleanIds = Array.from(new Set(iaIds.filter((id) => /^[a-zA-Z0-9._-]+$/.test(id)))).slice(0, 30);
  if (cleanIds.length === 0) return out;
  try {
    const qs = new URLSearchParams();
    qs.set('q', `identifier:(${cleanIds.join(' OR ')})`);
    for (const f of ['identifier', 'btih', 'item_size', 'downloads', 'publicdate']) qs.append('fl[]', f);
    qs.set('rows', String(cleanIds.length));
    qs.set('output', 'json');
    const data = await safeUpstreamJson(`https://archive.org/advancedsearch.php?${qs.toString()}`, { timeoutMs: 10000 });
    for (const d of data?.response?.docs ?? []) {
      const id = String(d.identifier || '');
      if (!id) continue;
      const rawBtih = Array.isArray(d.btih) ? d.btih[0] : d.btih;
      out.set(id, {
        btih: String(rawBtih || '').trim().toLowerCase(),
        size: Number(d.item_size ?? 0) || 0,
        downloads: Number(d.downloads ?? 0) || 0,
        pubDate: String(d.publicdate || ''),
      });
    }
  } catch {
    // Deterministic _archive.torrent URL still works even without btih enrichment
  }
  return out;
}

torznabRouter.get('/librivox', async (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  const t = String(req.query.t ?? 'search');
  if (t === 'caps') {
    return res.send(
      renderCaps('LibriVox (Public Domain Audiobooks)', [{ id: 3000, name: 'Audio' }, { id: 3030, name: 'Audio/Audiobook' }], false, false, true, true)
    );
  }

  try {
    const qParts = [req.query.q, req.query.title, req.query.author].map((x) => String(x ?? '').trim()).filter(Boolean);
    const q = qParts.join(' ');
    const cacheKey = `lv:${q.toLowerCase()}`;

    const items = await bridgeCache.getOrSet(cacheKey, 10 * 60_000, async (): Promise<TorznabItem[]> => {
      const lvUrl = q
        ? `https://librivox.org/api/feed/audiobooks/?format=json&extended=1&limit=25&title=${encodeURIComponent('^' + q)}`
        : `https://librivox.org/api/feed/audiobooks/?format=json&extended=1&limit=25`;
      let books: any[] = [];
      try {
        const data = await safeUpstreamJson(lvUrl, { timeoutMs: 12000 });
        books = Array.isArray(data?.books) ? data.books : [];
      } catch {
        books = [];
      }

      const candidates: Array<{ iaId: string; title: string; author: string; comments: string; approxSize: number }> = [];
      const seenIa = new Set<string>();
      for (const b of books) {
        const iaId = extractArchiveIdFromUrl(b.url_iarchive);
        if (!iaId || seenIa.has(iaId)) continue;
        seenIa.add(iaId);
        const author = Array.isArray(b.authors)
          ? b.authors.map((a: any) => `${a.first_name ?? ''} ${a.last_name ?? ''}`.trim()).filter(Boolean).slice(0, 2).join(', ')
          : '';
        const secs = Number(b.totaltimesecs ?? 0) || 18000;
        candidates.push({
          iaId,
          title: String(b.title || iaId).trim(),
          author,
          comments: String(b.url_librivox || `https://archive.org/details/${encodeURIComponent(iaId)}`),
          approxSize: Math.floor(secs * 16_000), // ~128 kbps estimate until IA item_size populates
        });
      }

      // LibriVox title=^ is prefix-only; if user searched an author or middle word and got <3 hits, augment with IA librivoxaudio!
      if (q && candidates.length < 3) {
        const cleanQ = sanitizeSolrTerms(q);
        if (cleanQ) {
          const qs = new URLSearchParams();
          qs.set('q', `collection:librivoxaudio AND format:"Archive BitTorrent" AND (${cleanQ})`);
          for (const f of ['identifier', 'title', 'creator', 'btih', 'item_size', 'downloads', 'publicdate']) qs.append('fl[]', f);
          qs.append('sort[]', 'downloads desc');
          qs.set('rows', '20');
          qs.set('output', 'json');
          try {
            const iaFallback = await safeUpstreamJson(`https://archive.org/advancedsearch.php?${qs.toString()}`, { timeoutMs: 10000 });
            for (const d of iaFallback?.response?.docs ?? []) {
              const iaId = String(d.identifier || '').trim();
              if (!iaId || seenIa.has(iaId)) continue;
              seenIa.add(iaId);
              const title = String(Array.isArray(d.title) ? d.title[0] : d.title || iaId).trim();
              const author = String(Array.isArray(d.creator) ? d.creator[0] : d.creator || '').trim();
              candidates.push({
                iaId,
                title,
                author,
                comments: `https://archive.org/details/${encodeURIComponent(iaId)}`,
                approxSize: Number(d.item_size ?? 0) || 200 * 1024 * 1024,
              });
            }
          } catch {
            // ignore IA fallback failure
          }
        }
      }

      const iaMeta = await batchLookupArchiveTorrentMeta(candidates.map((c) => c.iaId));
      return candidates.slice(0, 30).map((c) => {
        const m = iaMeta.get(c.iaId);
        const validHash = m?.btih && isValidTorrentHash(m.btih) ? m.btih : '';
        const fullTitle = c.author ? `${c.title} - ${c.author} [LibriVox] [Audiobook]` : `${c.title} [LibriVox] [Audiobook]`;
        return {
          title: fullTitle,
          guid: `librivox:${c.iaId}`,
          torrentUrl: `https://archive.org/download/${encodeURIComponent(c.iaId)}/${encodeURIComponent(c.iaId)}_archive.torrent`,
          magnet: validHash ? `magnet:?xt=urn:btih:${validHash}&dn=${encodeURIComponent(c.title)}` : undefined,
          infoHash: validHash || undefined,
          size: m?.size || c.approxSize,
          seeders: estimateArchiveSeeders(m?.downloads ?? 1000),
          leechers: 2,
          pubDate: new Date(m?.pubDate || Date.now()).toUTCString(),
          categories: [3030, 3000],
          comments: c.comments,
        };
      });
    });

    res.send(renderRss('LibriVox (Public Domain Audiobooks)', items));
  } catch {
    res.send(renderRss('LibriVox (Public Domain Audiobooks)', []));
  }
});

// ============================================================
// 7. Blender Studio PeerTube Torznab Bridge (/torznab/peertube)
//    Official CC BY Open Movies & 4K/1080p MP4 .torrent releases (Cat 2000/2040/2045)
// ============================================================
torznabRouter.get('/peertube', async (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  const t = String(req.query.t ?? 'movie');
  if (t === 'caps') {
    return res.send(
      renderCaps(
        'Blender Studio PeerTube (Open Movies)',
        [
          { id: 2000, name: 'Movies' },
          { id: 2040, name: 'Movies/HD' },
          { id: 2045, name: 'Movies/UHD' },
        ],
        false,
        true,
        false,
        false
      )
    );
  }

  try {
    const q = String(req.query.q ?? '').trim();
    const cacheKey = `peertube:blender:${q.toLowerCase()}`;
    const items = await bridgeCache.getOrSet(cacheKey, 20 * 60_000, async (): Promise<TorznabItem[]> => {
      const qs = new URLSearchParams({ count: '12', sort: '-views' });
      if (q) qs.set('search', q);
      const listEndpoint = q
        ? `https://video.blender.org/api/v1/videos?${qs.toString()}`
        : `https://video.blender.org/api/v1/video-channels/blender_open_movies/videos?${qs.toString()}`;
      const listData = await safeUpstreamJson(listEndpoint, { timeoutMs: 12000 });
      const videos: any[] = Array.isArray(listData?.data) ? listData.data.slice(0, 8) : [];

      const detailed = await Promise.all(
        videos.map((v) =>
          bridgeCache
            .getOrSet(`pt:vid:${v.uuid}`, 30 * 60_000, () =>
              safeUpstreamJson(`https://video.blender.org/api/v1/videos/${encodeURIComponent(String(v.uuid))}`, { timeoutMs: 10000 })
            )
            .catch(() => null)
        )
      );

      const out: TorznabItem[] = [];
      for (const det of detailed) {
        if (!det || !det.uuid) continue;
        // Prefer progressive MP4 files[] (clean single video files; skip HLS segment playlists)
        const progFiles: any[] = Array.isArray(det.files) ? det.files : [];
        const sortedFiles = [...progFiles]
          .filter((f) => (f.torrentDownloadUrl || f.torrentUrl) && !String(f.torrentUrl || '').includes('-hls.torrent'))
          .sort((a, b) => Number(b.resolution?.id ?? 0) - Number(a.resolution?.id ?? 0));

        // Emit up to 2 highest resolutions per title (e.g. 2160p + 1080p)
        for (const f of sortedFiles.slice(0, 2)) {
          const resLabel = String(f.resolution?.label || `${f.height || 1080}p`);
          const resNum = Number(f.resolution?.id ?? f.height ?? 1080);
          const torrentUrl = String(f.torrentDownloadUrl || f.torrentUrl || '').trim();
          const magnet = typeof f.magnetUri === 'string' && f.magnetUri.startsWith('magnet:') ? f.magnetUri : undefined;
          const hashMatch = magnet?.match(/btih:([a-f0-9]{40,64})/i);
          out.push({
            title: `${det.name} [${resLabel}] [CC-BY · Blender Studio]`,
            guid: `peertube:blender:${det.uuid}:${resLabel}`,
            torrentUrl,
            magnet,
            infoHash: hashMatch ? hashMatch[1].toLowerCase() : undefined,
            size: Number(f.size ?? 0) || 0,
            seeders: Math.max(8, Math.min(200, Math.round(Math.log10((Number(det.views ?? 100) || 100) + 10) * 20))),
            leechers: 2,
            pubDate: new Date(det.publishedAt || det.createdAt || Date.now()).toUTCString(),
            categories: resNum >= 2160 ? [2000, 2045] : [2000, 2040],
            comments: String(det.url || `https://video.blender.org/w/${det.shortUUID || det.uuid}`),
          });
        }
      }
      return out;
    });

    res.send(renderRss('Blender Studio PeerTube (Open Movies)', items));
  } catch {
    res.send(renderRss('Blender Studio PeerTube (Open Movies)', []));
  }
});

// ============================================================
// 8. FOSS Torrents Torznab Bridge (/torznab/fosstorrents)
//    Verified Open-Source Games & Linux/FOSS ISOs (Cat 4000/4030/4050)
// ============================================================
interface FossFeedItem {
  title: string;
  link: string;
  guid: string;
  pubDate: string;
  isGame: boolean;
}

function parseSimpleRssItems(xml: string, isGameFeed: boolean): FossFeedItem[] {
  const out: FossFeedItem[] = [];
  const matches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
  for (const m of matches) {
    const block = m[1];
    const title = xmlUnesc(block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    const rawLink = xmlUnesc(block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '');
    const link = rawLink.split('?')[0];
    const guid = xmlUnesc(block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/i)?.[1] ?? link);
    const pubDate = xmlUnesc(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] ?? new Date().toUTCString());
    if (!title || !link.startsWith('https://fosstorrents.com/')) continue;
    out.push({
      title,
      link,
      guid,
      pubDate,
      isGame: isGameFeed || link.includes('/games/') || title.toLowerCase().includes('[game]'),
    });
  }
  return out;
}

async function resolveFossTorrentUrl(projectUrl: string): Promise<{ torrentUrl: string; label: string } | null> {
  return bridgeCache.getOrSet(`ft:proj:${projectUrl}`, 60 * 60_000, async () => {
    try {
      const html = await safeUpstreamText(projectUrl, { timeoutMs: 10000 });
      const tyMatches = Array.from(html.matchAll(/href="(\/thankyou\/\?[^"]+)"/gi)).map((m) => xmlUnesc(m[1]));
      if (tyMatches.length === 0) return null;

      // Prefer desktop builds (Windows / macOS / Linux / 64-bit / Desktop) over mobile/source
      const scoreLink = (u: string): number => {
        const low = u.toLowerCase();
        let s = 0;
        if (low.includes('hybrid=0')) s += 30;
        if (low.includes('windows') || low.includes('win64')) s += 25;
        if (low.includes('mac') || low.includes('osx')) s += 20;
        if (low.includes('linux') || low.includes('desktop') || low.includes('x86_64') || low.includes('amd64')) s += 18;
        if (low.includes('android') || low.includes('arm') || low.includes('source')) s -= 10;
        return s;
      };
      const bestRel = [...tyMatches].sort((a, b) => scoreLink(b) - scoreLink(a))[0];
      const tyHtml = await safeUpstreamText(`https://fosstorrents.com${bestRel}`, { timeoutMs: 10000 });
      const fileMatch =
        tyHtml.match(/href="(https:\/\/fosstorrents\.com\/files\/download\.php\?file=[^"]+\.torrent)"/i) ??
        tyHtml.match(/window\.location\s*=\s*"(\/files\/download\.php\?file=[^"]+\.torrent)"/i);
      if (!fileMatch) return null;
      const raw = xmlUnesc(fileMatch[1]);
      const torrentUrl = raw.startsWith('http') ? raw : `https://fosstorrents.com${raw}`;
      const catParam = new URL(`https://fosstorrents.com${bestRel}`).searchParams.get('cat') || '';
      return { torrentUrl, label: catParam };
    } catch {
      return null;
    }
  });
}

torznabRouter.get('/fosstorrents', async (req, res) => {
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  const t = String(req.query.t ?? 'search');
  if (t === 'caps') {
    return res.send(
      renderCaps(
        'FOSS Torrents (Open-Source Games & ISOs)',
        [
          { id: 4000, name: 'PC' },
          { id: 4030, name: 'PC/OS' },
          { id: 4050, name: 'PC/Games' },
        ],
        false,
        false,
        false,
        false
      )
    );
  }

  try {
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const catStr = String(req.query.cat ?? '');
    const wantGamesOnly = catStr.includes('4050') && !catStr.includes('4030');

    const [gameFeed, allFeed] = await Promise.all([
      bridgeCache.getOrSet('ft:feed:game', 20 * 60_000, async () =>
        parseSimpleRssItems(await safeUpstreamText('https://fosstorrents.com/feed/game.xml', { timeoutMs: 12000 }), true)
      ).catch(() => []),
      wantGamesOnly
        ? Promise.resolve([])
        : bridgeCache
            .getOrSet('ft:feed:all', 20 * 60_000, async () =>
              parseSimpleRssItems(await safeUpstreamText('https://fosstorrents.com/feed/torrents.xml', { timeoutMs: 12000 }), false)
            )
            .catch(() => []),
    ]);

    const merged: FossFeedItem[] = [];
    const seen = new Set<string>();
    for (const item of [...gameFeed, ...allFeed]) {
      if (seen.has(item.link)) continue;
      seen.add(item.link);
      merged.push(item);
    }

    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const filtered = tokens.length
      ? merged.filter((it) => {
          const hay = `${it.title} ${it.link}`.toLowerCase();
          return tokens.every((tk) => hay.includes(tk));
        })
      : merged;

    const resolved = (
      await Promise.all(
        filtered.slice(0, 8).map(async (it): Promise<TorznabItem | null> => {
          const dl = await resolveFossTorrentUrl(it.link);
          if (!dl) return null;
          const suffix = dl.label ? ` [${dl.label}]` : '';
          return {
            title: `${it.title.replace(/^\[(?:Game|Distro|Software)\]\s*-\s*/i, '').trim()}${suffix} [FOSS Torrents]`,
            guid: `fosstorrents:${it.guid}`,
            torrentUrl: dl.torrentUrl,
            size: 0,
            seeders: 25,
            leechers: 2,
            pubDate: new Date(it.pubDate || Date.now()).toUTCString(),
            categories: it.isGame ? [4050, 4000] : [4030, 4000],
            comments: it.link,
          };
        })
      )
    ).filter((x): x is TorznabItem => x !== null);

    res.send(renderRss('FOSS Torrents (Open-Source Games & ISOs)', resolved));
  } catch {
    res.send(renderRss('FOSS Torrents (Open-Source Games & ISOs)', []));
  }
});
