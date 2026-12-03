import fs from 'fs';
import path from 'path';
import { getDb, getMediaById } from './db.js';
import { hostMatchesDomain, safeFetch } from './safeFetch.js';
import { fetchJson } from './vault.js';

export interface SubtitleCandidate {
  id: string;
  lang: string;
  label: string;
  url: string;
  release: string;
  fps: number | null;
}

const LANG_MAP: Record<string, string> = {
  eng: 'English',
  en: 'English',
  spa: 'Spanish',
  es: 'Spanish',
  fre: 'French',
  fra: 'French',
  ger: 'German',
  deu: 'German',
  ita: 'Italian',
  por: 'Portuguese',
  jpn: 'Japanese',
  kor: 'Korean',
  chi: 'Chinese',
};

export async function searchOpenSubtitles(opts: {
  imdbId: string;
  mediaType: 'movie' | 'tv';
  season?: number;
  episode?: number;
  lang?: string;
}): Promise<SubtitleCandidate[]> {
  const cleanImdb = opts.imdbId.trim();
  if (!cleanImdb.startsWith('tt')) return [];

  const endpoint =
    opts.mediaType === 'tv' && opts.season && opts.episode
      ? `https://opensubtitles-v3.strem.io/subtitles/series/${encodeURIComponent(cleanImdb)}:${opts.season}:${opts.episode}.json`
      : `https://opensubtitles-v3.strem.io/subtitles/movie/${encodeURIComponent(cleanImdb)}.json`;

  const data = await fetchJson(endpoint, { headers: { 'User-Agent': 'MediaHub/4.0' } }, 12000).catch(() => ({ subtitles: [] }));
  const raw: any[] = Array.isArray(data?.subtitles) ? data.subtitles : [];
  const wantLang = (opts.lang || 'eng').toLowerCase();

  const mapped: SubtitleCandidate[] = raw
    .filter((s) => s?.url && (wantLang === 'all' || String(s.lang || '').toLowerCase().startsWith(wantLang.slice(0, 2))))
    .map((s) => {
      const code = String(s.lang || 'eng').toLowerCase();
      return {
        id: String(s.id || s.url),
        lang: code,
        label: LANG_MAP[code] || code.toUpperCase(),
        url: String(s.url),
        release: String(s.movieReleaseName || s.subtitleFileName || 'OpenSubtitles SRT'),
        fps: s.fpsMilli ? Number((Number(s.fpsMilli) / 1000).toFixed(3)) : null,
      };
    });

  return mapped.slice(0, 20);
}

export async function downloadSubtitleForItem(opts: {
  itemId: string;
  subtitleUrl: string;
  lang?: string;
}): Promise<{ filePath: string; sizeBytes: number; subtitles: Array<{ label: string; path: string }> }> {
  const item = getMediaById(opts.itemId);
  if (!item || !item.filePath || !fs.existsSync(item.filePath)) {
    throw new Error('Local media file not found on disk');
  }
  const parsedUrl = new URL(opts.subtitleUrl);
  const allowedSubtitleHosts = ['strem.io', 'opensubtitles.org'];
  const isAllowedSubtitleUrl = (u: URL) =>
    (u.protocol === 'https:' || u.protocol === 'http:') && allowedSubtitleHosts.some((h) => hostMatchesDomain(u.hostname, h));
  if (!isAllowedSubtitleUrl(parsedUrl)) {
    throw new Error('Unsupported subtitle host');
  }

  // The allowlist is re-checked on every redirect hop, and the resolved address must be public (SEC-14).
  const resp = await safeFetch(opts.subtitleUrl, {
    headers: { 'User-Agent': 'MediaHub/4.1' },
    signal: AbortSignal.timeout(15000),
    allowUrl: isAllowedSubtitleUrl,
    maxBytes: 4 * 1024 * 1024,
  });
  if (!resp.ok) throw new Error(`Subtitle download failed (HTTP ${resp.status})`);
  const contentLen = Number(resp.headers.get('content-length') ?? 0);
  if (contentLen > 4 * 1024 * 1024) throw new Error('Subtitle file exceeds maximum allowed size');
  const srtText = await resp.text();
  if (Buffer.byteLength(srtText, 'utf8') > 4 * 1024 * 1024) throw new Error('Subtitle file exceeds maximum allowed size');
  if (srtText.trim().length < 40) throw new Error('Downloaded subtitle file was empty');

  const dir = path.dirname(item.filePath);
  const stem = path.basename(item.filePath, path.extname(item.filePath));
  const langTag = (opts.lang || 'en').replace(/[^a-z]/gi, '').slice(0, 3).toLowerCase() || 'en';
  const outPath = path.join(dir, `${stem}.${langTag}.srt`);
  fs.writeFileSync(outPath, srtText, 'utf8');

  const updatedSubs = [
    ...item.subtitles.filter((s) => s.path !== outPath),
    { label: `${path.basename(outPath, '.srt')}`, path: outPath },
  ];
  getDb().prepare(`UPDATE media_items SET subtitles_json = ? WHERE id = ?`).run(JSON.stringify(updatedSubs), item.id);

  return { filePath: outPath, sizeBytes: Buffer.byteLength(srtText, 'utf8'), subtitles: updatedSubs };
}
