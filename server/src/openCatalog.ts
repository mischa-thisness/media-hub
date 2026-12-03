import fs from 'fs';
import path from 'path';
import { TtlCache } from './cache.js';
import { IS_WINDOWS, MEDIA_ROOT } from './platform.js';
import { GENERIC_USER_AGENT } from './privacy.js';
import { safeUpstreamText } from './routes/torznab.js';
import { hostMatchesDomain, safeFetch } from './safeFetch.js';
import { waitForDrain } from './streamUtil.js';
import { isValidTorrentHash, validateDownloadUrl } from './torrentClient.js';

// SEC-23: a generic User-Agent; torrent and catalog sites are not told which software or project is asking.
const UA = GENERIC_USER_AGENT;
const openCache = new TtlCache(350);

export interface OpenDiscoverItem {
  id: string;
  mediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';
  title: string;
  subtitle?: string;
  year?: string;
  genre?: string;
  overview?: string;
  rating?: number | null;
  poster?: string | null;
  backdrop?: string | null;
  platform?: string;
  query: string;
  magnetUrl?: string;
  downloadUrl?: string;
  directUrl?: string;
  directFormat?: string;
  sourceBadge?: string;
  license?: string;
  nasaCollectionUrl?: string;
  doabHandle?: string;
}

export interface OpenBookDirectRelease {
  id: string;
  title: string;
  author: string;
  year: string;
  format: string;
  source: string;
  license: string;
  directUrl?: string;
  doabHandle?: string;
  poster?: string | null;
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

function stripTags(s: string): string {
  return xmlUnesc(s).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function sanitizeSolr(raw: string): string {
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

async function fetchOpenJson<T = any>(url: string, timeoutMs = 14000): Promise<T> {
  const txt = await safeUpstreamText(url, {
    headers: { Accept: 'application/json' },
    timeoutMs,
    maxBytes: 4 * 1024 * 1024,
  });
  return (txt.trim() ? JSON.parse(txt) : {}) as T;
}

// ============================================================
// 1. OPEN EBOOKS: Gutendex (75k+ Project Gutenberg EPUBs),
//    Standard Ebooks (Public Atom CC0), DOAB & OAPEN (150k+ OA Books)
// ============================================================

export async function fetchGutendexBooks(q = '', page = 1): Promise<{ items: OpenDiscoverItem[]; page: number; totalPages: number }> {
  const cleanQ = q.trim();
  const key = `gutendex:${cleanQ.toLowerCase()}:${page}`;
  return openCache.getOrSet(key, 30 * 60_000, async () => {
    try {
      const qs = new URLSearchParams({
        mime_type: 'application/epub+zip',
        page: String(Math.max(1, page)),
      });
      if (cleanQ) qs.set('search', cleanQ);
      else qs.set('sort', 'popular');

      const data = await fetchOpenJson(`https://gutendex.com/books/?${qs.toString()}`, 12000);
      const results: any[] = Array.isArray(data?.results) ? data.results : [];
      const items: OpenDiscoverItem[] = [];

      for (const b of results) {
        const formats = b?.formats ?? {};
        const epubUrl = formats['application/epub+zip'] || '';
        if (!epubUrl) continue;
        const authors = Array.isArray(b.authors)
          ? b.authors
              .map((a: any) => {
                const name = String(a?.name || '').trim();
                if (name.includes(',')) {
                  const [last, first] = name.split(',').map((s) => s.trim());
                  return `${first} ${last}`.trim();
                }
                return name;
              })
              .filter(Boolean)
              .slice(0, 2)
              .join(', ')
          : '';
        const cover = formats['image/jpeg'] || null;
        const summary = Array.isArray(b.summaries) && b.summaries[0] ? String(b.summaries[0]) : '';
        const subject = Array.isArray(b.subjects) && b.subjects[0] ? String(b.subjects[0]).split(' -- ')[0] : 'Public Domain';
        items.push({
          id: `gutenberg-${b.id}`,
          mediaType: 'book',
          title: String(b.title || 'Untitled').trim(),
          subtitle: authors || 'Project Gutenberg',
          genre: subject,
          overview: summary,
          poster: cover,
          query: `${b.title || ''} ${authors}`.trim(),
          directUrl: String(epubUrl),
          directFormat: 'epub',
          sourceBadge: 'Project Gutenberg · EPUB',
          license: 'US Public Domain',
        });
      }

      if (items.length > 0) {
        const totalPages = Math.min(25, Math.max(1, Math.ceil((Number(data?.count ?? items.length) || items.length) / 32)));
        return { items, page, totalPages };
      }
    } catch {
      // Gutendex occasionally throttles/times out; fall back cleanly to Internet Archive's Project Gutenberg EPUB mirror
    }

    const cleanSolr = sanitizeSolr(cleanQ);
    const solr = `collection:gutenberg AND format:EPUB AND language:(eng OR English) AND NOT collection:(inlibrary OR printdisabled OR lending)${
      cleanSolr ? ` AND (${cleanSolr})` : ' AND NOT subject:(erotica OR pornography)'
    }`;
    const qs = new URLSearchParams();
    qs.set('q', solr);
    for (const f of ['identifier', 'title', 'creator', 'btih', 'description', 'date']) qs.append('fl[]', f);
    if (!cleanQ) qs.append('sort[]', 'downloads desc');
    qs.set('rows', '30');
    qs.set('page', String(Math.max(1, page)));
    qs.set('output', 'json');

    const ia = await fetchOpenJson(`https://archive.org/advancedsearch.php?${qs.toString()}`, 14000);
    const items: OpenDiscoverItem[] = [];
    for (const d of ia?.response?.docs ?? []) {
      const id = String(d.identifier || '').trim();
      if (!id) continue;
      const title = String(Array.isArray(d.title) ? d.title[0] : d.title || id).trim();
      const author = String(Array.isArray(d.creator) ? d.creator[0] : d.creator || 'Project Gutenberg').trim();
      const btih = String(Array.isArray(d.btih) ? d.btih[0] : d.btih || '').trim().toLowerCase();
      items.push({
        id: `gutenberg-ia-${id}`,
        mediaType: 'book',
        title,
        subtitle: author,
        year: String(d.date || '').slice(0, 4),
        genre: 'Public Domain Classic',
        overview: stripTags(String(Array.isArray(d.description) ? d.description[0] : d.description || '')).slice(0, 360),
        poster: `https://archive.org/services/img/${encodeURIComponent(id)}`,
        query: `${title} ${author}`.trim(),
        downloadUrl: `https://archive.org/download/${encodeURIComponent(id)}/${encodeURIComponent(id)}_archive.torrent`,
        magnetUrl: isValidTorrentHash(btih) ? `magnet:?xt=urn:btih:${btih}&dn=${encodeURIComponent(title)}` : undefined,
        sourceBadge: 'Project Gutenberg · Archive.org',
        license: 'US Public Domain',
      });
    }
    const total = Number(ia?.response?.numFound ?? items.length) || items.length;
    return { items, page, totalPages: Math.min(25, Math.max(1, Math.ceil(total / 30))) };
  });
}

export async function fetchStandardEbooksFeed(q = ''): Promise<OpenDiscoverItem[]> {
  const all = await openCache.getOrSet('se:atom:new', 60 * 60_000, async (): Promise<OpenDiscoverItem[]> => {
    const xml = await safeUpstreamText('https://standardebooks.org/feeds/atom/new-releases', {
      headers: { Accept: 'application/atom+xml, application/xml' },
      timeoutMs: 12000,
    });
    const out: OpenDiscoverItem[] = [];
    for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)) {
      const block = m[1];
      const id = xmlUnesc(block.match(/<id>([\s\S]*?)<\/id>/i)?.[1] ?? '');
      const title = xmlUnesc(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
      const author = xmlUnesc(block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/i)?.[1] ?? '');
      const summary = stripTags(block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)?.[1] ?? '');
      const published = xmlUnesc(block.match(/<published>([\s\S]*?)<\/published>/i)?.[1] ?? '').slice(0, 4);
      const thumb = xmlUnesc(block.match(/<media:thumbnail[^>]+url="([^"]+)"/i)?.[1] ?? '');
      const epubMatch =
        block.match(/<link[^>]+href="([^"]+\.epub(?:\?[^"]*)?)"[^>]+title="Recommended compatible epub"/i) ??
        block.match(/<link[^>]+href="([^"]+\.epub(?:\?[^"]*)?)"[^>]+type="application\/epub\+zip"/i);
      const epubUrl = epubMatch ? xmlUnesc(epubMatch[1]) : '';
      if (!title || !epubUrl) continue;
      out.push({
        id: `se-${id.split('/').slice(-2).join('-') || title.toLowerCase().replace(/\W+/g, '-')}`,
        mediaType: 'book',
        title,
        subtitle: author || 'Standard Ebooks',
        year: published,
        genre: 'Mastered Classic',
        overview: summary,
        poster: thumb || null,
        query: `${title} ${author}`.trim(),
        directUrl: epubUrl,
        directFormat: 'epub',
        sourceBadge: 'Standard Ebooks · CC0 EPUB',
        license: 'CC0 1.0 Public Domain',
      });
    }
    return out;
  });

  const cleanQ = q.trim().toLowerCase();
  if (!cleanQ) return all;
  const tokens = cleanQ.split(/\s+/).filter(Boolean);
  return all.filter((it) => {
    const hay = `${it.title} ${it.subtitle || ''} ${it.overview || ''}`.toLowerCase();
    return tokens.every((tk) => hay.includes(tk));
  });
}

function parseDspaceAtomFeed(xml: string, sourceName: 'DOAB' | 'OAPEN'): OpenDiscoverItem[] {
  const out: OpenDiscoverItem[] = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)) {
    const block = m[1];
    const title = xmlUnesc(block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
    if (!title || title.toLowerCase() === 'untitled') continue;
    const linkMatch = block.match(/<link[^>]+href="(https?:\/\/[^"]+)"/i);
    const handleUrl = linkMatch ? xmlUnesc(linkMatch[1]) : xmlUnesc(block.match(/<id>([\s\S]*?)<\/id>/i)?.[1] ?? '');
    if (!handleUrl.includes('/handle/')) continue;

    const rawSummary = xmlUnesc(block.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)?.[1] ?? '');
    const sumLines = rawSummary.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const authorFromSummary = sumLines.length >= 2 && sumLines[1].length < 90 ? sumLines[1] : '';
    const overview = sumLines.length >= 3 ? sumLines.slice(2).join(' ') : rawSummary.replace(/\s+/g, ' ').trim();
    const authorTag = xmlUnesc(block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/i)?.[1] ?? '');
    const author = authorTag || authorFromSummary || `${sourceName} Open Access`;
    const dateStr = xmlUnesc(
      block.match(/<dc:date>([\s\S]*?)<\/dc:date>/i)?.[1] ??
      block.match(/<published>([\s\S]*?)<\/published>/i)?.[1] ??
      ''
    );

    out.push({
      id: `${sourceName.toLowerCase()}-${handleUrl.split('/handle/')[1]?.replace(/[^\w.-]+/g, '_') || title.slice(0, 24)}`,
      mediaType: 'book',
      title,
      subtitle: author,
      year: dateStr.slice(0, 4),
      genre: 'Open Access Academic',
      overview: stripTags(overview).slice(0, 380),
      poster: null,
      query: `${title} ${author}`.trim(),
      directFormat: 'pdf',
      doabHandle: handleUrl,
      sourceBadge: `${sourceName} · Open Access PDF`,
      license: 'Open Access (Creative Commons)',
    });
  }
  return out;
}

export async function fetchDoabOapenBooks(q = '', page = 1): Promise<{ items: OpenDiscoverItem[]; page: number; totalPages: number }> {
  const cleanQ = q.trim() || 'quantum physics artificial intelligence';
  const start = Math.max(0, (Math.max(1, page) - 1) * 16);
  const key = `doab_oapen:${cleanQ.toLowerCase()}:${page}`;
  return openCache.getOrSet(key, 20 * 60_000, async () => {
    const [doabXml, oapenXml] = await Promise.all([
      safeUpstreamText(
        `https://directory.doabooks.org/open-search/?query=${encodeURIComponent(cleanQ)}&rpp=16&start=${start}&format=atom`,
        { headers: { Accept: 'application/atom+xml, application/xml' }, timeoutMs: 12000 }
      ).catch(() => ''),
      safeUpstreamText(
        `https://library.oapen.org/open-search/?query=${encodeURIComponent(cleanQ)}&rpp=16&start=${start}&format=atom`,
        { headers: { Accept: 'application/atom+xml, application/xml' }, timeoutMs: 12000 }
      ).catch(() => ''),
    ]);

    const combined = [...parseDspaceAtomFeed(doabXml, 'DOAB'), ...parseDspaceAtomFeed(oapenXml, 'OAPEN')];
    const seen = new Set<string>();
    const deduped: OpenDiscoverItem[] = [];
    for (const it of combined) {
      const k = it.title.toLowerCase().slice(0, 50);
      if (seen.has(k)) continue;
      seen.add(k);
      deduped.push(it);
    }
    return { items: deduped.slice(0, 32), page, totalPages: deduped.length >= 16 ? Math.min(10, page + 2) : page };
  });
}

/**
 * Resolves a DOAB or OAPEN handle URL to its direct Open Access PDF/EPUB URL via OAI-PMH GetRecord.
 */
export async function resolveDoabOapenDirectUrl(handleUrl: string): Promise<{ url: string; format: 'epub' | 'pdf' } | null> {
  const parsed = validateDownloadUrl(handleUrl, { allowLocalProwlarr: false });
  const m = parsed.pathname.match(/\/handle\/([^/?#]+\/[^/?#]+)/);
  if (!m) return null;
  const handle = m[1];
  const host = parsed.hostname.toLowerCase();
  let oaiBase = '';
  let oaiId = '';
  if (host === 'directory.doabooks.org') {
    oaiBase = 'https://directory.doabooks.org/oai/request';
    oaiId = `oai:directory.doabooks.org:${handle}`;
  } else if (host === 'library.oapen.org') {
    oaiBase = 'https://library.oapen.org/oai/request';
    oaiId = `oai:library.oapen.org:${handle}`;
  } else {
    return null;
  }

  const xml = await safeUpstreamText(
    `${oaiBase}?verb=GetRecord&metadataPrefix=oai_dc&identifier=${encodeURIComponent(oaiId)}`,
    { headers: { Accept: 'application/xml' }, timeoutMs: 12000 }
  );
  const idUrls = Array.from(xml.matchAll(/<dc:identifier[^>]*>(https?:\/\/[^<]+)<\/dc:identifier>/gi)).map((x) =>
    xmlUnesc(x[1])
  );
  const epub = idUrls.find((u) => /\.epub(?:$|\?)/i.test(u));
  if (epub) return { url: epub, format: 'epub' };
  const pdf = idUrls.find((u) => /\.pdf(?:$|\?)/i.test(u) || /\/bitstream\//i.test(u));
  if (pdf) return { url: pdf, format: 'pdf' };
  return null;
}

export async function searchOpenAccessBooks(query: string): Promise<OpenBookDirectRelease[]> {
  const q = query.trim();
  if (!q) return [];
  const [guten, se, academic] = await Promise.all([
    fetchGutendexBooks(q, 1).catch(() => ({ items: [] })),
    fetchStandardEbooksFeed(q).catch(() => []),
    fetchDoabOapenBooks(q, 1).catch(() => ({ items: [] })),
  ]);

  const out: OpenBookDirectRelease[] = [];
  for (const it of se.slice(0, 4)) {
    out.push({
      id: it.id,
      title: it.title,
      author: it.subtitle || 'Standard Ebooks',
      year: it.year || '',
      format: 'epub',
      source: 'Standard Ebooks',
      license: it.license || 'CC0',
      directUrl: it.directUrl,
      poster: it.poster,
    });
  }
  for (const it of guten.items.slice(0, 6)) {
    out.push({
      id: it.id,
      title: it.title,
      author: it.subtitle || 'Project Gutenberg',
      year: it.year || '',
      format: 'epub',
      source: 'Project Gutenberg',
      license: it.license || 'Public Domain',
      directUrl: it.directUrl,
      poster: it.poster,
    });
  }
  for (const it of academic.items.slice(0, 6)) {
    out.push({
      id: it.id,
      title: it.title,
      author: it.subtitle || 'DOAB / OAPEN',
      year: it.year || '',
      format: 'pdf',
      source: it.sourceBadge?.split('·')[0]?.trim() || 'DOAB/OAPEN',
      license: it.license || 'Open Access',
      doabHandle: it.doabHandle,
      poster: it.poster,
    });
  }
  return out;
}

// ============================================================
// 2. LIBRIVOX PUBLIC-DOMAIN AUDIOBOOKS SHELF (20,000+ Titles)
// ============================================================
export async function fetchLibriVoxShelf(q = '', page = 1): Promise<{ items: OpenDiscoverItem[]; page: number; totalPages: number }> {
  const cleanQ = q.trim();
  const key = `lv_shelf:${cleanQ.toLowerCase()}:${page}`;
  return openCache.getOrSet(key, 15 * 60_000, async () => {
    const offset = (Math.max(1, page) - 1) * 24;
    const url = cleanQ
      ? `https://librivox.org/api/feed/audiobooks/?format=json&extended=1&limit=24&offset=${offset}&title=${encodeURIComponent('^' + cleanQ)}`
      : `https://librivox.org/api/feed/audiobooks/?format=json&extended=1&limit=24&offset=${offset}`;
    const data = await fetchOpenJson(url, 12000).catch(() => ({ books: [] }));
    const books: any[] = Array.isArray(data?.books) ? data.books : [];
    const items: OpenDiscoverItem[] = [];
    const seen = new Set<string>();

    for (const b of books) {
      const m = String(b.url_iarchive || '').match(/archive\.org\/details\/([^/?#]+)/i);
      const iaId = m ? decodeURIComponent(m[1]).trim() : '';
      if (!iaId || seen.has(iaId)) continue;
      seen.add(iaId);
      const author = Array.isArray(b.authors)
        ? b.authors.map((a: any) => `${a.first_name ?? ''} ${a.last_name ?? ''}`.trim()).filter(Boolean).slice(0, 2).join(', ')
        : 'LibriVox';
      const genre = Array.isArray(b.genres) && b.genres[0]?.name ? String(b.genres[0].name) : 'Public Domain';
      items.push({
        id: `librivox-${b.id || iaId}`,
        mediaType: 'audiobook',
        title: String(b.title || iaId).trim(),
        subtitle: author,
        year: String(b.copyright_year || '').replace(/^0$/, ''),
        genre,
        overview: stripTags(b.description || '').slice(0, 380),
        poster: `https://archive.org/services/img/${encodeURIComponent(iaId)}`,
        query: `${b.title || ''} ${author}`.trim(),
        downloadUrl: `https://archive.org/download/${encodeURIComponent(iaId)}/${encodeURIComponent(iaId)}_archive.torrent`,
        sourceBadge: 'LibriVox · Free Audiobook',
        license: 'Public Domain',
      });
    }

    // If prefix search came up short, supplement from Internet Archive librivoxaudio
    if (cleanQ && items.length < 6) {
      const cleanSolr = sanitizeSolr(cleanQ);
      if (cleanSolr) {
        const qs = new URLSearchParams();
        qs.set('q', `collection:librivoxaudio AND format:"Archive BitTorrent" AND (${cleanSolr})`);
        for (const f of ['identifier', 'title', 'creator', 'btih', 'description', 'date']) qs.append('fl[]', f);
        qs.append('sort[]', 'downloads desc');
        qs.set('rows', '20');
        qs.set('output', 'json');
        const ia = await fetchOpenJson(`https://archive.org/advancedsearch.php?${qs.toString()}`, 12000).catch(() => ({}));
        for (const d of ia?.response?.docs ?? []) {
          const iaId = String(d.identifier || '').trim();
          if (!iaId || seen.has(iaId)) continue;
          seen.add(iaId);
          const title = String(Array.isArray(d.title) ? d.title[0] : d.title || iaId).trim();
          const author = String(Array.isArray(d.creator) ? d.creator[0] : d.creator || 'LibriVox').trim();
          const btih = String(Array.isArray(d.btih) ? d.btih[0] : d.btih || '').trim().toLowerCase();
          items.push({
            id: `librivox-ia-${iaId}`,
            mediaType: 'audiobook',
            title,
            subtitle: author,
            year: String(d.date || '').slice(0, 4),
            genre: 'Public Domain',
            overview: stripTags(String(Array.isArray(d.description) ? d.description[0] : d.description || '')).slice(0, 360),
            poster: `https://archive.org/services/img/${encodeURIComponent(iaId)}`,
            query: `${title} ${author}`.trim(),
            downloadUrl: `https://archive.org/download/${encodeURIComponent(iaId)}/${encodeURIComponent(iaId)}_archive.torrent`,
            magnetUrl: isValidTorrentHash(btih) ? `magnet:?xt=urn:btih:${btih}&dn=${encodeURIComponent(title)}` : undefined,
            sourceBadge: 'LibriVox · Archive.org',
            license: 'Public Domain',
          });
        }
      }
    }

    return { items: items.slice(0, 32), page, totalPages: items.length >= 20 ? Math.min(20, page + 3) : page };
  });
}

// ============================================================
// 3. OPEN CINEMA (Internet Archive + Blender Studio) & NASA UHD
// ============================================================
export async function fetchOpenCinemaShelf(
  kind: 'movie' | 'tv',
  q = '',
  page = 1
): Promise<{ items: OpenDiscoverItem[]; page: number; totalPages: number }> {
  const cleanQ = q.trim();
  const key = `open_cinema:${kind}:${cleanQ.toLowerCase()}:${page}`;
  return openCache.getOrSet(key, 15 * 60_000, async () => {
    const items: OpenDiscoverItem[] = [];

    // Page 1 Movies: lead with Blender Studio Open Movies (CC BY)
    if (kind === 'movie' && page === 1) {
      try {
        const ptQs = new URLSearchParams({ count: '8', sort: '-views' });
        if (cleanQ) ptQs.set('search', cleanQ);
        const ptUrl = cleanQ
          ? `https://video.blender.org/api/v1/videos?${ptQs.toString()}`
          : `https://video.blender.org/api/v1/video-channels/blender_open_movies/videos?${ptQs.toString()}`;
        const pt = await fetchOpenJson(ptUrl, 10000);
        for (const v of pt?.data ?? []) {
          if (!v?.uuid || !v?.name) continue;
          const thumb = v.thumbnailPath ? `https://video.blender.org${v.thumbnailPath}` : null;
          items.push({
            id: `blender-${v.uuid}`,
            mediaType: 'movie',
            title: String(v.name).trim(),
            subtitle: `Blender Studio · ${Math.max(1, Math.round((Number(v.duration ?? 0) || 60) / 60))}m`,
            year: String(v.publishedAt || v.createdAt || '').slice(0, 4),
            genre: 'Open Movie (CC BY)',
            overview: stripTags(v.truncatedDescription || v.description || 'Blender Studio Open Movie (Creative Commons Attribution).'),
            poster: thumb,
            backdrop: v.previewPath ? `https://video.blender.org${v.previewPath}` : thumb,
            query: `${v.name} Blender`,
            sourceBadge: 'Blender Studio · CC BY',
            license: 'CC BY',
          });
        }
      } catch {
        // continue with Internet Archive
      }
    }

    const colScope = kind === 'movie' ? 'collection:(feature_films OR prelinger)' : 'collection:(classic_tv OR mit_ocw OR prelinger)';
    const cleanSolr = sanitizeSolr(cleanQ);
    const solr = `${colScope} AND format:"Archive BitTorrent"${cleanSolr ? ` AND (${cleanSolr})` : ''}`;
    const qs = new URLSearchParams();
    qs.set('q', solr);
    for (const f of ['identifier', 'title', 'creator', 'btih', 'description', 'date', 'publicdate', 'downloads']) {
      qs.append('fl[]', f);
    }
    if (!cleanQ) qs.append('sort[]', 'downloads desc');
    qs.set('rows', '24');
    qs.set('page', String(Math.max(1, page)));
    qs.set('output', 'json');

    const ia = await fetchOpenJson(`https://archive.org/advancedsearch.php?${qs.toString()}`, 14000).catch(() => ({}));
    for (const d of ia?.response?.docs ?? []) {
      const id = String(d.identifier || '').trim();
      if (!id) continue;
      const title = String(Array.isArray(d.title) ? d.title[0] : d.title || id).trim();
      const creator = String(Array.isArray(d.creator) ? d.creator[0] : d.creator || 'Internet Archive').trim();
      const btih = String(Array.isArray(d.btih) ? d.btih[0] : d.btih || '').trim().toLowerCase();
      const poster = `https://archive.org/services/img/${encodeURIComponent(id)}`;
      items.push({
        id: `archive-${kind}-${id}`,
        mediaType: kind,
        title,
        subtitle: creator,
        year: String(d.date || d.publicdate || '').slice(0, 4),
        genre: kind === 'movie' ? 'Public Domain Film' : 'Classic TV / Docs',
        overview: stripTags(String(Array.isArray(d.description) ? d.description[0] : d.description || '')).slice(0, 380),
        poster,
        backdrop: poster,
        query: title,
        downloadUrl: `https://archive.org/download/${encodeURIComponent(id)}/${encodeURIComponent(id)}_archive.torrent`,
        magnetUrl: isValidTorrentHash(btih) ? `magnet:?xt=urn:btih:${btih}&dn=${encodeURIComponent(title)}` : undefined,
        sourceBadge: 'Archive.org · WebSeed Torrent',
        license: 'Public Domain / Archival',
      });
    }

    const total = Number(ia?.response?.numFound ?? items.length) || items.length;
    return { items: items.slice(0, 32), page, totalPages: Math.min(20, Math.max(1, Math.ceil(total / 24))) };
  });
}

export async function fetchNasaUhdShelf(
  kind: 'movie' | 'tv' = 'movie',
  q = '',
  page = 1
): Promise<{ items: OpenDiscoverItem[]; page: number; totalPages: number }> {
  const cleanQ = q.trim() || (kind === 'tv' ? 'international space station' : 'earth');
  const key = `nasa:${kind}:${cleanQ.toLowerCase()}:${page}`;
  return openCache.getOrSet(key, 20 * 60_000, async () => {
    const qs = new URLSearchParams({
      q: cleanQ,
      media_type: 'video',
      page: String(Math.max(1, page)),
      page_size: '24',
    });
    const data = await fetchOpenJson(`https://images-api.nasa.gov/search?${qs.toString()}`, 12000);
    const rawItems: any[] = data?.collection?.items ?? [];
    const items: OpenDiscoverItem[] = [];
    for (const entry of rawItems) {
      const meta = Array.isArray(entry.data) ? entry.data[0] : null;
      if (!meta?.nasa_id || !meta?.title) continue;
      const thumb = Array.isArray(entry.links) ? entry.links.find((l: any) => l.render === 'image' || l.rel === 'preview')?.href : null;
      items.push({
        id: `nasa-${meta.nasa_id}`,
        mediaType: kind,
        title: String(meta.title).trim(),
        subtitle: `NASA ${meta.center || 'UHD Archive'}`,
        year: String(meta.date_created || '').slice(0, 4),
        genre: 'NASA Public Domain Video',
        overview: stripTags(meta.description || '').slice(0, 380),
        poster: thumb || null,
        backdrop: thumb || null,
        query: `${meta.title} NASA`,
        directFormat: 'mp4',
        nasaCollectionUrl: String(entry.href || ''),
        sourceBadge: 'NASA UHD · Direct MP4',
        license: 'US Gov Public Domain',
      });
    }
    const totalHits = Number(data?.collection?.metadata?.total_hits ?? items.length) || items.length;
    return { items, page, totalPages: Math.min(20, Math.max(1, Math.ceil(totalHits / 24))) };
  });
}

export async function resolveNasaVideoAssets(collectionUrl: string): Promise<{ videoUrl: string; subtitleUrl: string | null } | null> {
  const parsed = validateDownloadUrl(collectionUrl, { allowLocalProwlarr: false });
  if (!hostMatchesDomain(parsed.hostname, 'nasa.gov')) {
    throw new Error('NASA asset collection URL must belong to nasa.gov');
  }
  const urls = await fetchOpenJson<string[]>(parsed.toString(), 12000);
  if (!Array.isArray(urls)) return null;
  const normalized = urls
    .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u))
    .map((u) => u.replace(/^http:\/\//i, 'https://'));

  const videoUrl =
    normalized.find((u) => /~orig\.mp4$/i.test(u)) ??
    normalized.find((u) => /~large\.mp4$/i.test(u)) ??
    normalized.find((u) => /~medium\.mp4$/i.test(u)) ??
    normalized.find((u) => /\.mp4$/i.test(u));
  if (!videoUrl) return null;
  const subtitleUrl = normalized.find((u) => /\.vtt$/i.test(u) || /\.srt$/i.test(u)) ?? null;
  return { videoUrl, subtitleUrl };
}

// ============================================================
// 4. INTERNET ARCHIVE LIVE MUSIC ARCHIVE (300k+ Lossless FLAC Concerts)
// ============================================================
export async function fetchArchiveLiveFlacShelf(q = '', page = 1): Promise<{ items: OpenDiscoverItem[]; page: number; totalPages: number }> {
  const cleanQ = q.trim();
  const key = `ia_flac:${cleanQ.toLowerCase()}:${page}`;
  return openCache.getOrSet(key, 15 * 60_000, async () => {
    const cleanSolr = sanitizeSolr(cleanQ);
    const solr = `collection:etree AND (format:"24bit Flac" OR format:"Flac") AND format:"Archive BitTorrent"${cleanSolr ? ` AND (${cleanSolr})` : ''}`;
    const qs = new URLSearchParams();
    qs.set('q', solr);
    for (const f of ['identifier', 'title', 'creator', 'btih', 'date', 'publicdate', 'description', 'downloads']) {
      qs.append('fl[]', f);
    }
    if (!cleanQ) qs.append('sort[]', 'downloads desc');
    qs.set('rows', '30');
    qs.set('page', String(Math.max(1, page)));
    qs.set('output', 'json');

    const ia = await fetchOpenJson(`https://archive.org/advancedsearch.php?${qs.toString()}`, 14000);
    const items: OpenDiscoverItem[] = [];
    for (const d of ia?.response?.docs ?? []) {
      const id = String(d.identifier || '').trim();
      if (!id) continue;
      const title = String(Array.isArray(d.title) ? d.title[0] : d.title || id).trim();
      const artist = String(Array.isArray(d.creator) ? d.creator[0] : d.creator || 'Live Music Archive').trim();
      const btih = String(Array.isArray(d.btih) ? d.btih[0] : d.btih || '').trim().toLowerCase();
      items.push({
        id: `etree-${id}`,
        mediaType: 'music',
        title,
        subtitle: artist,
        year: String(d.date || d.publicdate || '').slice(0, 4),
        genre: 'Lossless Live FLAC',
        overview: stripTags(String(Array.isArray(d.description) ? d.description[0] : d.description || '')).slice(0, 360),
        poster: `https://archive.org/services/img/${encodeURIComponent(id)}`,
        query: `${artist} ${title} FLAC`.trim(),
        downloadUrl: `https://archive.org/download/${encodeURIComponent(id)}/${encodeURIComponent(id)}_archive.torrent`,
        magnetUrl: isValidTorrentHash(btih) ? `magnet:?xt=urn:btih:${btih}&dn=${encodeURIComponent(title)}` : undefined,
        sourceBadge: 'Archive.org · 24-bit/16-bit FLAC',
        license: 'Trade-Friendly Live Recording',
      });
    }
    const total = Number(ia?.response?.numFound ?? items.length) || items.length;
    return { items, page, totalPages: Math.min(20, Math.max(1, Math.ceil(total / 30))) };
  });
}

// ============================================================
// 5. LEGAL HOMEBREW RETRO ROMS (Homebrew Hub — GB / GBC / GBA / NES)
//    Plays directly in MediaHub's browser-sandboxed EmulatorJS!
// ============================================================
function buildHomebrewRawBase(baserepo: string): string {
  const clean = String(baserepo || '').trim().replace(/\/+$/, '');
  if (clean.startsWith('https://github.com/')) {
    return clean.replace('https://github.com/', 'https://raw.githubusercontent.com/');
  }
  return 'https://raw.githubusercontent.com/gbdev/database';
}

export async function fetchHomebrewHubShelf(
  q = '',
  platform = '',
  page = 1
): Promise<{ items: OpenDiscoverItem[]; page: number; totalPages: number }> {
  const cleanQ = q.trim();
  const platNorm = platform.trim().toUpperCase();
  const key = `hh:${platNorm}:${cleanQ.toLowerCase()}:${page}`;
  return openCache.getOrSet(key, 30 * 60_000, async () => {
    const qs = new URLSearchParams({
      results: '30',
      page: String(Math.max(1, page)),
    });
    if (cleanQ) qs.set('q', cleanQ);
    if (['GB', 'GBC', 'GBA'].includes(platNorm)) {
      qs.set('platform', platNorm);
    }

    const data = await fetchOpenJson(`https://hh3.gbdev.io/api/search?${qs.toString()}`, 14000);
    const entries: any[] = Array.isArray(data?.entries) ? data.entries : [];
    const items: OpenDiscoverItem[] = [];

    for (const e of entries) {
      if (!e?.slug || !e?.title) continue;
      if (platNorm === 'NES' && String(e.platform || '').toUpperCase() !== 'NES') continue;
      const files: any[] = Array.isArray(e.files) ? e.files : [];
      const romFile =
        files.find((f) => f.playable && f.default && f.filename) ??
        files.find((f) => f.playable && f.filename) ??
        files.find((f) => /\.(gb|gbc|gba|nes)$/i.test(String(f.filename || '')));
      if (!romFile?.filename) continue;

      const rawBase = buildHomebrewRawBase(e.baserepo);
      const romUrl = `${rawBase}/master/entries/${encodeURIComponent(e.slug)}/${encodeURIComponent(romFile.filename)}`;
      const shot = Array.isArray(e.screenshots) && e.screenshots[0] ? String(e.screenshots[0]) : '';
      const poster = shot ? `${rawBase}/master/entries/${encodeURIComponent(e.slug)}/${encodeURIComponent(shot)}` : null;
      const devName = typeof e.developer === 'string' ? e.developer : e.developer?.name || 'Homebrew Dev';
      const ext = path.extname(String(romFile.filename)).replace(/^\./, '').toLowerCase() || 'gb';

      items.push({
        id: `homebrew-${e.slug}`,
        mediaType: 'game',
        title: String(e.title).trim(),
        subtitle: `${String(e.platform || 'GB').toUpperCase()} Homebrew · ${devName}`,
        year: String(e.date || e.firstadded_date || '').slice(0, 4),
        genre: Array.isArray(e.tags) && e.tags[0] ? String(e.tags[0]) : 'Homebrew ROM',
        overview: String(e.description || '').slice(0, 420),
        poster,
        backdrop: poster,
        platform: 'ROMs',
        query: `${e.title} ${e.platform || ''} homebrew`,
        directUrl: romUrl,
        directFormat: ext,
        sourceBadge: `Homebrew Hub · .${ext.toUpperCase()}`,
        license: String(e.license || 'Free / Open-Source Homebrew'),
      });
    }

    return {
      items,
      page: Number(data?.page_current ?? page) || page,
      totalPages: Math.min(25, Number(data?.page_total ?? 1) || 1),
    };
  });
}

// ============================================================
// 6. CURATED OPEN-SOURCE PC / macOS GAMES (GitHub Releases + Official Torrents)
// ============================================================
interface CuratedFossGame {
  id: string;
  title: string;
  repo: string;
  subtitle: string;
  overview: string;
  poster: string;
  license: string;
  officialTorrentUrl?: string;
}

const CURATED_FOSS_GAMES: CuratedFossGame[] = [
  {
    id: 'foss-xonotic',
    title: 'Xonotic',
    repo: 'xonotic/xonotic',
    subtitle: 'Arena FPS · Windows · macOS · Linux',
    overview: 'Fast-paced open-source arena first-person shooter with 25+ maps, crisp movement physics, and an official verified BitTorrent release.',
    poster: 'https://xonotic.org/m/uploads/2012/07/xonotic_logo.png',
    license: 'GPLv2',
    officialTorrentUrl: 'https://dl.xonotic.org/xonotic-0.8.6.zip.torrent',
  },
  {
    id: 'foss-0ad',
    title: '0 A.D. Empires Ascendant',
    repo: '0ad/0ad',
    subtitle: 'Historical RTS · Windows · macOS · Linux',
    overview: 'Free, open-source historical real-time strategy game of ancient warfare with rich 3D graphics, 13 civilizations, and multiplayer.',
    poster: 'https://play0ad.com/wp-content/uploads/2014/04/0ad-logo.png',
    license: 'GPLv2 / CC BY-SA',
  },
  {
    id: 'foss-openttd',
    title: 'OpenTTD',
    repo: 'OpenTTD/OpenTTD',
    subtitle: 'Transport Tycoon Sim · Windows · macOS · Linux',
    overview: 'Beloved open-source business simulation game where players build rail, road, air, and sea transport empires.',
    poster: 'https://www.openttd.org/static/img/layout/openttd-128.gif',
    license: 'GPLv2',
  },
  {
    id: 'foss-veloren',
    title: 'Veloren',
    repo: 'veloren/veloren',
    subtitle: 'Voxel Action RPG · Windows · macOS · Linux',
    overview: 'Multiplayer voxel RPG written in Rust featuring procedural open worlds, gliders, dungeons, and community servers.',
    poster: 'https://veloren.net/images/logo.png',
    license: 'GPLv3',
  },
  {
    id: 'foss-mindustry',
    title: 'Mindustry',
    repo: 'Anuken/Mindustry',
    subtitle: 'Factory Tower Defense · Windows · macOS · Linux',
    overview: 'Open-source hybrid tower-defense and factory automation strategy game with intricate supply chains and cross-platform co-op.',
    poster: 'https://raw.githubusercontent.com/Anuken/Mindustry/master/core/assets/icons/icon_64.png',
    license: 'GPLv3',
  },
  {
    id: 'foss-supertuxkart',
    title: 'SuperTuxKart',
    repo: 'supertuxkart/stk-code',
    subtitle: '3D Arcade Kart Racer · Windows · macOS · Linux',
    overview: 'Free 3D open-source arcade kart racing game with story mode, battle arenas, split-screen, and online multiplayer.',
    poster: 'https://supertuxkart.net/assets/wiki/Stk-logo.png',
    license: 'GPLv3',
  },
  {
    id: 'foss-wesnoth',
    title: 'The Battle for Wesnoth',
    repo: 'wesnoth/wesnoth',
    subtitle: 'Turn-Based Fantasy Tactics · Windows · macOS · Linux',
    overview: 'Deep open-source hex-grid turn-based strategy game with 17+ story campaigns and hundreds of community add-ons.',
    poster: 'https://www.wesnoth.org/mw/images/2/22/Wesnoth-logo-2018.png',
    license: 'GPLv2',
  },
  {
    id: 'foss-supertux',
    title: 'SuperTux',
    repo: 'SuperTux/supertux',
    subtitle: '2D Jump-and-Run Platformer · Windows · macOS · Linux',
    overview: 'Classic 2D side-scrolling platformer inspired by 16-bit consoles with level editor and community worlds.',
    poster: 'https://www.supertux.org/images/logo.png',
    license: 'GPLv3',
  },
  {
    id: 'foss-bar',
    title: 'Beyond All Reason',
    repo: 'beyond-all-reason/Beyond-All-Reason',
    subtitle: 'Large-Scale Sci-Fi RTS · Windows · Linux',
    overview: 'Massive open-source Total Annihilation / Supreme Commander successor supporting 10,000+ simulated units.',
    poster: 'https://raw.githubusercontent.com/beyond-all-reason/Beyond-All-Reason/master/icons/bar-logo.png',
    license: 'GPLv2',
  },
  {
    id: 'foss-cdda',
    title: 'Cataclysm: Dark Days Ahead',
    repo: 'CleverRaven/Cataclysm-DDA',
    subtitle: 'Deep Survival Roguelike · Windows · macOS · Linux',
    overview: 'Open-source turn-based post-apocalyptic survival simulation with extraordinarily deep crafting and world systems.',
    poster: 'https://cataclysmdda.org/assets/cdda-logo.png',
    license: 'CC BY-SA 3.0',
  },
];

export async function fetchFossGamesShelf(q = ''): Promise<OpenDiscoverItem[]> {
  const enriched = await openCache.getOrSet('foss:games:all', 6 * 3600_000, async (): Promise<OpenDiscoverItem[]> => {
    return Promise.all(
      CURATED_FOSS_GAMES.map(async (g): Promise<OpenDiscoverItem> => {
        let year = '';
        let versionTag = '';
        try {
          const rel = await fetchOpenJson(`https://api.github.com/repos/${g.repo}/releases/latest`, 6000);
          if (rel?.tag_name) versionTag = String(rel.tag_name);
          if (rel?.published_at) year = String(rel.published_at).slice(0, 4);
        } catch {
          // GitHub anonymous rate limit or repo without latest release tag — use base metadata cleanly
        }
        return {
          id: g.id,
          mediaType: 'game',
          title: g.title,
          subtitle: versionTag ? `${versionTag} · ${g.subtitle}` : g.subtitle,
          year,
          genre: `Open-Source (${g.license})`,
          overview: g.overview,
          poster: g.poster,
          backdrop: g.poster,
          platform: IS_WINDOWS ? 'PC' : 'macOS',
          query: g.title,
          downloadUrl: g.officialTorrentUrl,
          sourceBadge: g.officialTorrentUrl ? 'Official FOSS Torrent' : 'Open-Source · GitHub',
          license: g.license,
        };
      })
    );
  });

  const cleanQ = q.trim().toLowerCase();
  if (!cleanQ) return enriched;
  return enriched.filter((g) => `${g.title} ${g.subtitle || ''} ${g.overview || ''}`.toLowerCase().includes(cleanQ));
}

// ============================================================
// 7. SAFE DIRECT OPEN-MEDIA DOWNLOADER (SSRF-Hardened + Magic-Byte Checked)
// ============================================================
const ALLOWED_EXTS_BY_TYPE: Record<string, Set<string>> = {
  book: new Set(['epub', 'pdf']),
  game: new Set(['gb', 'gbc', 'gba', 'nes', 'sfc', 'smc', 'md', 'gen', 'z64', 'n64']),
  movie: new Set(['mp4', 'webm', 'mkv']),
  tv: new Set(['mp4', 'webm', 'mkv']),
  audiobook: new Set(['m4b', 'mp3', 'flac', 'ogg', 'opus']),
  music: new Set(['flac', 'mp3', 'm4a', 'ogg', 'opus']),
};

const MAX_BYTES_BY_TYPE: Record<string, number> = {
  book: 150 * 1024 * 1024,
  game: 100 * 1024 * 1024,
  movie: 2 * 1024 * 1024 * 1024,
  tv: 2 * 1024 * 1024 * 1024,
  audiobook: 500 * 1024 * 1024,
  music: 500 * 1024 * 1024,
};

function sanitizeFilename(title: string): string {
  return (
    String(title || 'Media')
      .replace(/[\/\\:*?"<>|]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 110) || 'Media'
  );
}

async function fetchDirectWithSafeRedirects(rawUrl: string, timeoutMs: number, maxBytes: number): Promise<globalThis.Response> {
  // Every hop is re-validated against its resolved address and the socket is pinned to it (SEC-14).
  return safeFetch(rawUrl, {
    headers: { 'User-Agent': UA },
    redirect: 'follow',
    maxRedirects: 3,
    signal: AbortSignal.timeout(timeoutMs),
    maxBytes,
  });
}

export async function downloadOpenMediaFile(opts: {
  mediaType: string;
  title: string;
  directUrl?: string;
  format?: string;
  nasaCollectionUrl?: string;
  doabHandle?: string;
}): Promise<{ filePath: string; sizeBytes: number; format: string; subtitlePath?: string | null }> {
  const mType = String(opts.mediaType || 'book').toLowerCase();
  const allowedExts = ALLOWED_EXTS_BY_TYPE[mType];
  if (!allowedExts) {
    throw new Error(`Direct open-media download is not supported for category "${mType}"`);
  }

  let resolvedUrl = String(opts.directUrl || '').trim();
  let resolvedFormat = String(opts.format || '').replace(/^\./, '').toLowerCase();
  let subtitleUrl: string | null = null;

  if (!resolvedUrl && opts.nasaCollectionUrl) {
    const nasa = await resolveNasaVideoAssets(opts.nasaCollectionUrl);
    if (!nasa) throw new Error('Could not resolve an MP4 video from NASA asset collection');
    resolvedUrl = nasa.videoUrl;
    resolvedFormat = 'mp4';
    subtitleUrl = nasa.subtitleUrl;
  } else if (!resolvedUrl && opts.doabHandle) {
    const resolved = await resolveDoabOapenDirectUrl(opts.doabHandle);
    if (!resolved) throw new Error('Could not resolve a direct Open Access PDF/EPUB from DOAB/OAPEN OAI-PMH');
    resolvedUrl = resolved.url;
    resolvedFormat = resolved.format;
  }

  if (!resolvedUrl) {
    throw new Error('Missing directUrl, nasaCollectionUrl, or doabHandle');
  }

  const parsedUrl = validateDownloadUrl(resolvedUrl, { allowLocalProwlarr: false });
  if (!resolvedFormat) {
    const urlExt = path.extname(parsedUrl.pathname).replace(/^\./, '').toLowerCase();
    resolvedFormat = urlExt || (mType === 'book' ? 'epub' : mType === 'movie' || mType === 'tv' ? 'mp4' : '');
  }
  if (!allowedExts.has(resolvedFormat)) {
    throw new Error(`Disallowed file extension ".${resolvedFormat}" for ${mType} direct download`);
  }

  const destDir =
    mType === 'book'
      ? path.join(MEDIA_ROOT, 'Books')
      : mType === 'game'
      ? path.join(MEDIA_ROOT, 'Games', 'ROMs')
      : mType === 'tv'
      ? path.join(MEDIA_ROOT, 'TV')
      : mType === 'audiobook'
      ? path.join(MEDIA_ROOT, 'Audiobooks')
      : mType === 'music'
      ? path.join(MEDIA_ROOT, 'Music')
      : path.join(MEDIA_ROOT, 'Movies');
  fs.mkdirSync(destDir, { recursive: true });

  const safeName = sanitizeFilename(opts.title);
  const outPath = path.join(destDir, `${safeName}.${resolvedFormat}`);
  const tmpPath = `${outPath}.part`;
  const maxBytes = MAX_BYTES_BY_TYPE[mType] ?? 150 * 1024 * 1024;

  const resp = await fetchDirectWithSafeRedirects(resolvedUrl, mType === 'movie' || mType === 'tv' ? 300_000 : 90_000, maxBytes);
  if (!resp.ok || !resp.body) {
    throw new Error(`Direct download failed (HTTP ${resp.status})`);
  }
  const contentLen = Number(resp.headers.get('content-length') || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`File exceeds maximum direct download size (${Math.round(maxBytes / (1024 * 1024))} MB)`);
  }

  const ws = fs.createWriteStream(tmpPath);
  // Listen for write errors (disk full, permission) from the first byte: an 'error' event with no
  // listener crashes the daemon, and a bare once('drain') would wait forever once the stream has failed.
  let writeErr: Error | null = null;
  ws.on('error', (err) => {
    writeErr = writeErr ?? err;
  });
  const reader = resp.body.getReader();
  let total = 0;
  let headerSample = Buffer.alloc(0);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      if (headerSample.length < 16) {
        headerSample = Buffer.concat([headerSample, chunk]).subarray(0, 16);
      }
      total += chunk.byteLength;
      if (total > maxBytes) {
        throw new Error(`Direct download exceeded size cap (${Math.round(maxBytes / (1024 * 1024))} MB)`);
      }
      if (writeErr) throw writeErr;
      if (!ws.write(chunk)) await waitForDrain(ws);
    }
    await new Promise<void>((resolve, reject) => {
      if (writeErr) return reject(writeErr);
      ws.once('error', reject);
      ws.end(() => resolve());
    });

    if (total < 128) {
      throw new Error('Downloaded file was unexpectedly empty or truncated');
    }
    if (resolvedFormat === 'epub' && !(headerSample[0] === 0x50 && headerSample[1] === 0x4b)) {
      throw new Error('Upstream server did not return a valid EPUB archive');
    }
    if (resolvedFormat === 'pdf' && headerSample.subarray(0, 4).toString('ascii') !== '%PDF') {
      throw new Error('Upstream server did not return a valid PDF document');
    }

    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    reader.cancel().catch(() => {});
    ws.destroy();
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }

  // Optional sidecar subtitle download for NASA UHD videos
  let subtitlePath: string | null = null;
  if (subtitleUrl && (mType === 'movie' || mType === 'tv')) {
    try {
      const subResp = await fetchDirectWithSafeRedirects(subtitleUrl, 15_000, 2 * 1024 * 1024);
      if (subResp.ok) {
        const subText = await subResp.text();
        if (subText.length > 20 && subText.length < 2 * 1024 * 1024) {
          const subExt = subtitleUrl.toLowerCase().endsWith('.srt') ? 'srt' : 'vtt';
          subtitlePath = path.join(destDir, `${safeName}.en.${subExt}`);
          fs.writeFileSync(subtitlePath, subText, 'utf8');
        }
      }
    } catch {
      subtitlePath = null;
    }
  }

  return { filePath: outPath, sizeBytes: total, format: resolvedFormat, subtitlePath };
}
