import { execFile } from 'child_process';
import fs from 'fs';
import { promisify } from 'util';
import { Router, type Request } from 'express';
import { identityHasScope, resolveRequestIdentity } from '../accessTokens.js';
import { getMediaById, getShowWatchStats, listMediaByCategories, listUpNextItems } from '../db.js';
import { emitHubEvent } from '../events.js';
import { isLocalRequest } from '../locality.js';
import {
  getFederatedItemAndChildren,
  mergeFederatedLibraryByCategories,
  mergeFederatedUpNext,
  parsePeerItemId,
} from '../peerMesh.js';
import { pipeToResponse } from '../streamUtil.js';
import { downloadSubtitleForItem, searchOpenSubtitles } from '../subtitles.js';
import { isAdultReleaseTitle } from '../torrentIndex.js';
import {
  buildTvHubDescriptors,
  claimTvPairing,
  getActivePairingPin,
  getActiveTvLanPort,
  getLocalLanIpv4s,
  getSelfTailscaleUrl,
  getTvLanPort,
  isPrivateLanOrTailnetIp,
  listPairedTvDevices,
  revokeTvDevice,
  startTvPairing,
} from '../tvPairing.js';
import {
  buildTvSubtitleList,
  decideTvPlaybackStrategy,
  ensureHlsRemuxSession,
  getHlsAssetPath,
  isFfmpegAvailable,
  listActiveHlsSessions,
  probeMediaForTv,
  renderSubtitleWebVtt,
  stopHlsSession,
} from '../tvStream.js';
import { fetchJson, getVault, hasTmdbCredentials } from '../vault.js';

const execFileAsync = promisify(execFile);
const trailerCache = new Map<string, { streamUrl: string | null; expiresAt: number }>();

export const tvRouter = Router();

/**
 * Pairing administration (issuing a PIN, revoking a TV) is for the hub's operator: a genuinely local
 * request as decided by locality.ts (loopback socket, no forwarding headers, not the peer listener), or a
 * token that carries `client:admin`. A Host header naming localhost never counts by itself (SEC-1).
 */
function isPairingOperator(req: Request): boolean {
  if (isLocalRequest(req)) return true;
  return identityHasScope(resolveRequestIdentity(req), 'client:admin');
}

function tokenQuerySuffix(req: Request): string {
  const tok = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  return tok ? `?token=${encodeURIComponent(tok)}` : '';
}

function appendTokenParam(urlPath: string, req: Request): string {
  const tok = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (!tok) return urlPath;
  return `${urlPath}${urlPath.includes('?') ? '&' : '?'}token=${encodeURIComponent(tok)}`;
}

function parseOptionalNonNegInt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > 32) return undefined;
  return n;
}

function buildQueryParams(params: Record<string, string | number | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function resolveYtDlpBinary(): string {
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp');
  } else if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    if (localApp) {
      candidates.push(`${localApp}\\Microsoft\\WinGet\\Links\\yt-dlp.exe`);
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
}

// 1. TV Status & Paired Devices Overview (used by Desktop OpsCenter + MediaHubTV Settings)
tvRouter.get('/status', async (_req, res) => {
  const tvPort = getActiveTvLanPort() ?? getTvLanPort();
  const lanUrls = getLocalLanIpv4s().map((ip) => `http://${ip}:${tvPort}`);
  const vault = getVault();
  const activePin = getActivePairingPin();
  res.json({
    ok: true,
    tvLanEnabled: getActiveTvLanPort() !== null,
    tvPort,
    nodeName: vault.nodeName,
    nodeLabel: vault.nodeLabel,
    lanUrls,
    tailscaleUrl: getSelfTailscaleUrl(),
    hubs: buildTvHubDescriptors(),
    activePin: activePin ? { pin: activePin.pin, expiresAt: activePin.expiresAt } : null,
    devices: listPairedTvDevices(),
    activeSessions: listActiveHlsSessions(),
    ffmpegAvailable: await isFfmpegAvailable(),
  });
});

// 2. Hub Discovery List (for paired Apple TV clients to auto-refresh Primary/Failover endpoints)
tvRouter.get('/hubs', (_req, res) => {
  res.json({ ok: true, hubs: buildTvHubDescriptors() });
});

// 2b. Live Dynamic Apple TV Top Shelf Feed (strictly private LAN + paired-TV-gated, SFW-only read-only posters/titles)
tvRouter.get('/topshelf', (req, res) => {
  if (!isLocalRequest(req)) {
    if (!isPrivateLanOrTailnetIp(req.socket?.remoteAddress)) {
      return res.status(403).json({ ok: false, error: 'Top Shelf feed is restricted to private home LAN.' });
    }
    if (listPairedTvDevices().length === 0) {
      return res.status(403).json({ ok: false, error: 'Pair an Apple TV first to enable Dynamic Top Shelf.' });
    }
  }

  const showStats = getShowWatchStats();
  const upNext = mergeFederatedUpNext(listUpNextItems(8), 8)
    .filter((it: any) => it && !it.filesRemoved && !isAdultReleaseTitle(it.title || ''))
    .map((it: any) => ({
      id: String(it.id),
      title: it.extra?.showTitle ? `${it.extra.showTitle} — ${it.title}` : String(it.title || 'Untitled'),
      subtitle: it.extra?.upNextBadge || (it.progressPct ? `${it.progressPct}% watched` : it.sourceLabel || 'Up Next'),
      poster: it.poster || null,
      backdrop: it.backdrop || it.poster || null,
      progressPct: Number(it.progressPct || 0),
      sourceLabel: it.sourceLabel || getVault().nodeLabel,
      isUpNext: true,
      canDirectPlay: true,
    }));

  const rawLib = listMediaByCategories(['movie', 'tv_show'], 18).map((it: any) =>
    it && it.category === 'tv_show' && showStats[it.id] ? { ...it, watchStats: showStats[it.id] } : it
  );
  const readyLibrary = mergeFederatedLibraryByCategories(rawLib, ['movie', 'tv_show'])
    .filter((it: any) => it && !it.filesRemoved && !isAdultReleaseTitle(it.title || ''))
    .slice(0, 12)
    .map((it: any) => ({
      id: String(it.id),
      title: String(it.title || 'Untitled'),
      subtitle: it.year || it.subtitle || it.sourceLabel || 'Library',
      poster: it.poster || null,
      backdrop: it.backdrop || it.poster || null,
      progressPct: Number(it.progressPct || 0),
      sourceLabel: it.sourceLabel || getVault().nodeLabel,
      isUpNext: false,
      canDirectPlay: it.category === 'movie',
    }));

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    nodeLabel: getVault().nodeLabel,
    upNext,
    library: readyLibrary,
  });
});

// 2c. Native Trailer Stream Resolver (validates YouTube key strictly; uses yt-dlp if installed, else returns YouTube fallback URL)
tvRouter.get('/trailer/:key', async (req, res) => {
  const key = String(req.params.key || '').trim();
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(key)) {
    return res.status(400).json({ ok: false, error: 'Invalid trailer key' });
  }
  const youtubeUrl = `https://www.youtube.com/watch?v=${key}`;
  const hit = trailerCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return res.json({ ok: true, key, streamUrl: hit.streamUrl, youtubeUrl });
  }

  let streamUrl: string | null = null;
  try {
    const { stdout } = await execFileAsync(
      resolveYtDlpBinary(),
      ['-f', 'best[ext=mp4][height<=1080][vcodec^=avc]/best[ext=mp4][height<=1080]/best', '-g', '--no-playlist', '--no-warnings', youtubeUrl],
      { timeout: 12_000, maxBuffer: 256 * 1024, windowsHide: true }
    );
    const firstUrl = String(stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('https://'));
    if (firstUrl) {
      streamUrl = firstUrl;
    }
  } catch {
    // yt-dlp not installed or YouTube rejected headless fetch — Apple TV will open youtube://watch?v=<key>
  }

  if (trailerCache.size > 100) {
    const oldest = trailerCache.keys().next().value;
    if (oldest) trailerCache.delete(oldest);
  }
  trailerCache.set(key, { streamUrl, expiresAt: Date.now() + 15 * 60_000 });
  res.json({ ok: true, key, streamUrl, youtubeUrl });
});

// 3. Start 6-Digit Pairing PIN (Local Desktop/Web UI ONLY)
tvRouter.post('/pair/start', (req, res) => {
  if (!isPairingOperator(req)) {
    return res.status(403).json({ ok: false, error: 'Pairing PINs can only be generated from local MediaHub Desktop.' });
  }
  const result = startTvPairing();
  emitHubEvent('hardware', { action: 'tv_pair_started', expiresAt: result.expiresAt });
  res.json({ ok: true, ...result });
});

// 4. Claim 6-Digit Pairing PIN from Apple TV on private LAN / Tailscale
tvRouter.post('/pair/claim', (req, res) => {
  if (!isPrivateLanOrTailnetIp(req.socket?.remoteAddress)) {
    return res.status(403).json({ ok: false, error: 'TV pairing is restricted to private LAN or Tailscale addresses.' });
  }
  const { pin, deviceName, model } = req.body ?? {};
  const result = claimTvPairing({
    pin: String(pin ?? ''),
    deviceName: typeof deviceName === 'string' ? deviceName : undefined,
    model: typeof model === 'string' ? model : undefined,
    remoteIp: req.socket?.remoteAddress,
  });
  if (!result.ok) {
    return res.status(result.status).json({ ok: false, error: result.error });
  }
  emitHubEvent('hardware', { action: 'tv_paired', deviceId: result.deviceId, deviceName: deviceName || 'Apple TV' });
  res.json(result);
});

// 5. Revoke a paired TV device (Local Desktop/Web UI ONLY)
tvRouter.delete('/devices/:id', (req, res) => {
  if (!isPairingOperator(req)) {
    return res.status(403).json({ ok: false, error: 'Revoking TV devices requires local MediaHub Desktop access.' });
  }
  const removed = revokeTvDevice(String(req.params.id || '').trim());
  res.json({ ok: removed });
});

// 6. TV Playback Stream Info (Zero-Transcode HLS vs Direct Play + Audio Tracks + Subtitles + Next Episode)
tvRouter.get('/stream/:id/info', async (req, res) => {
  const idStr = String(req.params.id || '').trim();
  if (!idStr) return res.status(400).json({ error: 'Missing item id' });

  const peerRef = parsePeerItemId(idStr);
  if (peerRef) {
    // Peer-owned item: return owning peer metadata so MediaHubTV can stream directly from the owning hub (zero double-hop!)
    const fed = getFederatedItemAndChildren(idStr);
    if (!fed?.item) return res.status(404).json({ error: 'Remote item not found' });
    const item = fed.item;
    if (item.filesRemoved) return res.status(404).json({ error: 'Media files have been cleared' });
    const peerHub = buildTvHubDescriptors().find((h) => h.nodeName === peerRef.peerName) ?? null;
    return res.json({
      ok: true,
      itemId: idStr,
      remoteId: peerRef.remoteId,
      ownerNode: peerRef.peerName,
      ownerLabel: item.sourceLabel || peerRef.peerName,
      ownerLanUrl: peerHub?.lanUrl ?? null,
      ownerTailscaleUrl: peerHub?.tailscaleUrl ?? null,
      title: item.title,
      subtitle: item.subtitle,
      durationSec: item.durationSec,
      positionSec: item.positionSec,
      preferredMode: 'hls',
      hlsPath: `/api/hub/tv/hls/${encodeURIComponent(peerRef.remoteId)}/master.m3u8`,
      directPath: `/api/hub/file/${encodeURIComponent(idStr)}`,
      audioTracks: [],
      defaultAudioIndex: 0,
      subtitles: Array.isArray(item.subtitleUrls)
        ? item.subtitleUrls.map((u: string, i: number) => ({ index: i, label: `Subtitle ${i + 1}`, lang: 'en', url: u }))
        : [],
    });
  }

  const item = getMediaById(idStr);
  if (!item || item.filesRemoved || !item.filePath || !fs.existsSync(item.filePath)) {
    return res.status(404).json({ error: 'Playable local media item not found' });
  }

  try {
    const probe = await probeMediaForTv(item.filePath);
    const subtitles = buildTvSubtitleList(item.subtitles, probe);
    const strat = decideTvPlaybackStrategy(probe, subtitles.length > 0);
    const startSec = Math.max(0, Math.floor(Number(req.query.start ?? 0) || 0));
    const audioIdx = parseOptionalNonNegInt(req.query.audio);

    let nextEpisode: { id: string; title: string; seasonNum: number | null; episodeNum: number | null } | null = null;
    if (item.category === 'tv_episode' && item.parentId) {
      const stats = getShowWatchStats()[item.parentId];
      if (stats?.nextEpisode && stats.nextEpisode.id !== item.id) {
        nextEpisode = {
          id: stats.nextEpisode.id,
          title: stats.nextEpisode.title,
          seasonNum: stats.nextEpisode.seasonNum,
          episodeNum: stats.nextEpisode.episodeNum,
        };
      }
    }

    const qs = buildQueryParams({
      start: startSec > 0 ? startSec : undefined,
      audio: audioIdx,
    });
    const hlsBase = `/api/hub/tv/hls/${encodeURIComponent(item.id)}/master.m3u8${qs}`;
    const directBase = `/api/hub/file/${encodeURIComponent(item.id)}`;

    res.json({
      ok: true,
      itemId: item.id,
      ownerNode: getVault().nodeName,
      ownerLabel: getVault().nodeLabel,
      title: item.title,
      subtitle: item.subtitle,
      durationSec: probe.durationSec || item.durationSec,
      positionSec: item.positionSec,
      preferredMode: audioIdx !== undefined ? 'hls' : strat.preferredMode,
      videoAction: strat.videoAction,
      audioAction: strat.audioAction,
      videoCodec: probe.videoCodec || item.videoCodec,
      audioCodec: probe.audioCodec || item.audioCodec,
      width: probe.width,
      height: probe.height,
      isHdr: probe.isHdr,
      isDolbyVision: probe.isDolbyVision,
      audioTracks: probe.audioTracks || [],
      defaultAudioIndex: audioIdx ?? probe.audioStreamIndex,
      hlsPath: appendTokenParam(hlsBase, req),
      directPath: appendTokenParam(directBase, req),
      subtitles: subtitles.map((s) => ({
        index: s.index,
        label: s.label,
        lang: s.lang,
        kind: s.kind,
        vttPath: appendTokenParam(`/api/hub/tv/hls/${encodeURIComponent(item.id)}/sub/${s.index}.vtt`, req),
      })),
      nextEpisode,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Could not inspect media stream' });
  }
});

// 6b. 1-Click In-Player OpenSubtitles Auto-Fetch for Apple TV (resolves IMDb ID via TMDB if needed, saves .srt sidecar)
tvRouter.post('/stream/:id/subtitles/auto', async (req, res) => {
  const idStr = String(req.params.id || '').trim();
  const lang = String(req.body?.lang || 'eng').trim().slice(0, 6) || 'eng';
  const item = getMediaById(idStr);
  if (!item || item.filesRemoved || !item.filePath || !fs.existsSync(item.filePath)) {
    return res.status(404).json({ ok: false, error: 'Local media item not found on this hub' });
  }

  try {
    const isEp = item.category === 'tv_episode';
    const parent = isEp && item.parentId ? getMediaById(item.parentId) : null;
    const tmdbId = isEp ? (parent?.tmdbId ?? item.extra?.parentTmdbId ?? item.tmdbId) : item.tmdbId;
    let imdbId = String(item.extra?.imdbId || parent?.extra?.imdbId || '').trim();

    if (!imdbId && tmdbId && hasTmdbCredentials()) {
      const kind = isEp ? 'tv' : 'movie';
      const extIds = await fetchJson(`https://api.themoviedb.org/3/${kind}/${tmdbId}/external_ids`).catch(() => null);
      if (extIds?.imdb_id) {
        imdbId = String(extIds.imdb_id);
      }
    }

    if (!imdbId) {
      return res.status(404).json({ ok: false, error: 'No IMDb ID found to search OpenSubtitles for this title' });
    }

    const candidates = await searchOpenSubtitles({
      imdbId,
      mediaType: isEp ? 'tv' : 'movie',
      season: isEp ? (item.seasonNum ?? undefined) : undefined,
      episode: isEp ? (item.episodeNum ?? undefined) : undefined,
      lang,
    });
    const best = candidates[0];
    if (!best?.url) {
      return res.status(404).json({ ok: false, error: 'No matching English subtitles found on OpenSubtitles' });
    }

    const dl = await downloadSubtitleForItem({
      itemId: item.id,
      subtitleUrl: best.url,
      lang: lang.slice(0, 2),
    });
    res.json({ ok: true, label: best.label || 'English', ...dl });
  } catch (err: any) {
    res.status(502).json({ ok: false, error: err.message || 'Subtitle auto-download failed' });
  }
});

// 7. Master HLS Playlist (links fMP4 zero-transcode video + native WebVTT subtitle tracks for Apple TV AVPlayer)
tvRouter.get('/hls/:id/master.m3u8', async (req, res) => {
  const idStr = String(req.params.id || '').trim();
  const item = getMediaById(idStr);
  if (!item || item.filesRemoved || !item.filePath || !fs.existsSync(item.filePath)) {
    return res.status(404).send('Not found');
  }

  try {
    const startSec = Math.max(0, Math.floor(Number(req.query.start ?? 0) || 0));
    const audioIdx = parseOptionalNonNegInt(req.query.audio);
    const probe = await probeMediaForTv(item.filePath);
    const subtitles = buildTvSubtitleList(item.subtitles, probe);
    const encId = encodeURIComponent(item.id);
    const startParam = startSec > 0 ? `?start=${startSec}` : '';
    const videoQuery = buildQueryParams({
      start: startSec > 0 ? startSec : undefined,
      audio: audioIdx,
    });

    const lines: string[] = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];

    for (let i = 0; i < subtitles.length; i++) {
      const sub = subtitles[i];
      const safeName = sub.label.replace(/"/g, "'");
      const subUri = appendTokenParam(`/api/hub/tv/hls/${encId}/sub/${sub.index}.m3u8${startParam}`, req);
      const isDefault = i === 0 ? 'YES' : 'NO';
      lines.push(
        `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${safeName}",LANGUAGE="${sub.lang}",DEFAULT=${isDefault},AUTOSELECT=${isDefault},URI="${subUri}"`
      );
    }

    const bw = probe.height >= 2160 ? 22_000_000 : probe.height >= 1080 ? 10_000_000 : 5_000_000;
    const resAttr = probe.width > 0 && probe.height > 0 ? `,RESOLUTION=${probe.width}x${probe.height}` : '';
    const subAttr = subtitles.length > 0 ? ',SUBTITLES="subs"' : '';
    const videoUri = appendTokenParam(`/api/hub/tv/hls/${encId}/video.m3u8${videoQuery}`, req);

    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw}${resAttr}${subAttr}`);
    lines.push(videoUri);

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(lines.join('\n') + '\n');
  } catch (err: any) {
    res.status(500).send(err.message || 'Master playlist error');
  }
});

// 8. Media Playlist (starts or attaches to live FFmpeg fMP4 HLS remux session)
tvRouter.get('/hls/:id/video.m3u8', async (req, res) => {
  const idStr = String(req.params.id || '').trim();
  const item = getMediaById(idStr);
  if (!item || item.filesRemoved || !item.filePath || !fs.existsSync(item.filePath)) {
    return res.status(404).send('Not found');
  }

  try {
    const startSec = Math.max(0, Math.floor(Number(req.query.start ?? 0) || 0));
    const audioIdx = parseOptionalNonNegInt(req.query.audio);
    const session = await ensureHlsRemuxSession({
      itemId: item.id,
      filePath: item.filePath,
      startSec,
      audioStreamIndex: audioIdx,
    });
    const plPath = getHlsAssetPath(session.key, 'video.m3u8');
    if (!plPath) return res.status(503).send('Playlist not ready');

    const rawPl = fs.readFileSync(plPath, 'utf8');
    const encId = encodeURIComponent(item.id);
    const suffix = tokenQuerySuffix(req);
    const assetBase = `/api/hub/tv/hls/${encId}/asset/${session.key}`;

    // Rewrite init.mp4 and seg_NNNNN.m4s references to absolute tokenized asset paths
    const rewritten = rawPl
      .replace(/URI="init\.mp4"/g, `URI="${assetBase}/init.mp4${suffix}"`)
      .replace(/^(seg_\d{5}\.m4s)$/gm, `${assetBase}/$1${suffix}`);

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-MediaHub-HLS-Session', session.key);
    res.send(rewritten);
  } catch (err: any) {
    res.status(500).send(err.message || 'HLS remux error');
  }
});

// 9. Serve fMP4 Init & Media Segments
tvRouter.get('/hls/:id/asset/:sessionKey/:file', (req, res) => {
  const sessionKey = String(req.params.sessionKey || '').trim();
  const fileName = String(req.params.file || '').trim();
  const fullPath = getHlsAssetPath(sessionKey, fileName);
  if (!fullPath) return res.status(404).end();

  res.setHeader('Content-Type', fileName.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment');
  res.setHeader('Cache-Control', 'private, max-age=300');
  pipeToResponse(fs.createReadStream(fullPath), res);
});

// 10. HLS Subtitle Track Playlist & WebVTT Payload
tvRouter.get('/hls/:id/sub/:idx.m3u8', async (req, res) => {
  const idStr = String(req.params.id || '').trim();
  const idx = Number(req.params.idx);
  const item = getMediaById(idStr);
  if (!item || !Number.isInteger(idx) || idx < 0 || !item.filePath || !fs.existsSync(item.filePath)) {
    return res.status(404).send('Not found');
  }
  const startSec = Math.max(0, Math.floor(Number(req.query.start ?? 0) || 0));
  const dur = Math.max(10, (item.durationSec || 7200) - startSec);
  const encId = encodeURIComponent(item.id);
  const startParam = startSec > 0 ? `?start=${startSec}` : '';
  const vttUri = appendTokenParam(`/api/hub/tv/hls/${encId}/sub/${idx}.vtt${startParam}`, req);

  const pl = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${Math.ceil(dur)}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXTINF:${dur.toFixed(3)},`,
    vttUri,
    '#EXT-X-ENDLIST',
  ].join('\n');

  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(pl + '\n');
});

tvRouter.get('/hls/:id/sub/:idx.vtt', async (req, res) => {
  const idStr = String(req.params.id || '').trim();
  const idx = Number(req.params.idx);
  const item = getMediaById(idStr);
  if (!item || !Number.isInteger(idx) || idx < 0 || !item.filePath || !fs.existsSync(item.filePath)) {
    return res.status(404).send('Not found');
  }
  try {
    const startSec = Math.max(0, Math.floor(Number(req.query.start ?? 0) || 0));
    const probe = await probeMediaForTv(item.filePath);
    const subs = buildTvSubtitleList(item.subtitles, probe);
    const track = subs[idx];
    if (!track) return res.status(404).send('Subtitle track not found');
    const vtt = await renderSubtitleWebVtt(track, item.filePath, startSec);
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(vtt);
  } catch (err: any) {
    res.status(500).send(err.message || 'Subtitle error');
  }
});

// 11. Stop an active HLS remux session when Apple TV closes the player
tvRouter.delete('/hls/:sessionKey', (req, res) => {
  const ok = stopHlsSession(String(req.params.sessionKey || '').trim());
  res.json({ ok });
});
