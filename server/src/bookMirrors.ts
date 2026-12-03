import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { getBookMirrorUrls } from './customSources.js';
import { MEDIA_ROOT } from './platform.js';
import { safeFetch } from './safeFetch.js';
import { validateDownloadUrl } from './torrentClient.js';

const BOOKS_DIR = path.join(MEDIA_ROOT, 'Books');
/** Ceiling for one book file from a mirror (SEC-14: a mirror or redirect target can no longer fill the disk). */
const MAX_BOOK_BYTES = 512 * 1024 * 1024;
const MAX_MIRROR_HTML_BYTES = 4 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface BookMirrorRelease {
  md5: string;
  title: string;
  author: string;
  year: string;
  format: string;
  size: string;
  language: string;
  mirror?: string;
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchHtml(url: string, timeoutMs = 15000): Promise<string> {
  validateDownloadUrl(url, { allowLocalProwlarr: false });
  const resp = await safeFetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    maxBytes: MAX_MIRROR_HTML_BYTES,
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.text();
}

export function hasConfiguredBookMirrors(): boolean {
  return getBookMirrorUrls().length > 0;
}

export async function searchBookMirrors(query: string): Promise<BookMirrorRelease[]> {
  const q = query.trim();
  if (!q) return [];
  const mirrors = getBookMirrorUrls();
  if (mirrors.length === 0) return [];

  for (const base of mirrors) {
    try {
      const url = `${base}/index.php?req=${encodeURIComponent(q)}&res=25&columns%5B%5D=t&columns%5B%5D=a`;
      const html = await fetchHtml(url, 14000);

      const tableMatch = html.match(/<table[^>]*id="table[^"]*"[^>]*>([\s\S]*?)<\/table>/i);
      if (!tableMatch) continue;
      const rows = Array.from(tableMatch[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi));
      const seen = new Set<string>();
      const results: BookMirrorRelease[] = [];
      let hostLabel = '';
      try {
        hostLabel = new URL(base).hostname;
      } catch {}

      for (const row of rows) {
        const cells = Array.from(row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map((m) => m[1]);
        if (cells.length < 8) continue;
        const md5Match = row[1].match(/ads\.php\?md5=([0-9a-fA-F]{32})/i);
        if (!md5Match) continue;
        const md5 = md5Match[1].toLowerCase();
        if (seen.has(md5)) continue;
        seen.add(md5);

        const titleLink = cells[0].match(/<a[^>]+href="edition\.php[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
        const rawTitle = stripTags(titleLink ? titleLink[1] : cells[0]);
        const author = stripTags(cells[1]);
        const year = stripTags(cells[3]).slice(0, 4);
        const language = stripTags(cells[4]);
        const size = stripTags(cells[6]);
        const format = stripTags(cells[7]).toLowerCase();

        if (!rawTitle) continue;
        if (!['epub', 'pdf', 'azw3', 'mobi', 'cbz', 'cbr', 'fb2', 'djvu'].includes(format)) continue;
        results.push({ md5, title: rawTitle, author, year, format, size, language, mirror: hostLabel });
      }

      const rank = (fmt: string) => (fmt === 'epub' ? 0 : fmt === 'pdf' ? 1 : fmt === 'azw3' ? 2 : 3);
      results.sort((a, b) => rank(a.format) - rank(b.format));
      return results.slice(0, 20);
    } catch {
      // try next configured mirror
    }
  }
  return [];
}

export async function downloadBookFromMirror(
  md5: string,
  title: string,
  format: string
): Promise<{ filePath: string; sizeBytes: number }> {
  const safeMd5 = md5.replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  if (safeMd5.length !== 32) throw new Error('Invalid book mirror MD5 hash');

  const mirrors = getBookMirrorUrls();
  if (mirrors.length === 0) {
    throw new Error('No custom book mirrors configured — add a book mirror in Downloads → Trackers & Sources.');
  }

  let dlUrl: string | null = null;
  for (const base of mirrors) {
    try {
      const adsHtml = await fetchHtml(`${base}/ads.php?md5=${safeMd5}`, 15000);
      const linkMatch = adsHtml.match(/href="(get\.php\?md5=[^"]+)"/i);
      if (linkMatch) {
        dlUrl = `${base}/${linkMatch[1].replace(/&amp;/g, '&')}`;
        break;
      }
    } catch {
      // try next configured mirror
    }
  }
  if (!dlUrl) throw new Error('Could not resolve download link from configured book mirrors');
  validateDownloadUrl(dlUrl, { allowLocalProwlarr: false });

  fs.mkdirSync(BOOKS_DIR, { recursive: true });
  const ext = (format || 'epub').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'epub';
  const safeName = title.replace(/[\/\\:*?"<>|]/g, '').trim().slice(0, 110) || safeMd5;
  const outPath = path.join(BOOKS_DIR, `${safeName}.${ext}`);
  const tmpPath = `${outPath}.part`;

  try {
    const resp = await safeFetch(dlUrl, {
      headers: { 'User-Agent': UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(90_000),
      maxBytes: MAX_BOOK_BYTES,
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Book mirror returned HTTP ${resp.status}`);
    }
    await pipeline(Readable.fromWeb(resp.body as any), fs.createWriteStream(tmpPath));
    const st = fs.statSync(tmpPath);
    if (st.size < 2048) {
      fs.unlinkSync(tmpPath);
      throw new Error('Book mirror returned an invalid file');
    }
    fs.renameSync(tmpPath, outPath);
    return { filePath: outPath, sizeBytes: st.size };
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}
