import fs from 'fs';
import path from 'path';
import { Router } from 'express';
import {
  getMediaById,
  getShowWatchStats,
  listChildren,
  listMediaByCategories,
  listPlaybackHistory,
  markShowEpisodesUpTo,
  purgeMediaItemRecord,
  setItemWatchedState,
  upsertPlaybackProgress,
} from '../db.js';
import { emitHubEvent } from '../events.js';
import { resolvePartProgress } from '../audiobookParts.js';
import {
  fetchRemoteEbookChapters,
  forgetArchivedAcrossMesh,
  getFederatedItemAndChildren,
  getFederatedShowEpisodes,
  mergeFederatedLibraryByCategories,
  parsePeerItemId,
  proxyPeerFileStream,
  proxyPeerSubStream,
  pushLocalProgressToPeers,
  recordRemotePlaybackProgress,
  removeFilesAcrossMesh,
  STREAM_MIME_BY_EXT,
  streamLocalFileWithRange,
} from '../peerMesh.js';
import { registerExternalIpcPath } from '../player.js';
import { getScannerStatus, scanAllLibraries } from '../scanner.js';
import { pipeToResponse } from '../streamUtil.js';
import { THUMBS_DIR } from '../vault.js';
import { readZipEntryText } from '../zip.js';


export const libraryRouter = Router();

// --- Unified Local + Peer-Mesh Federated Library ---
libraryRouter.get('/', (req, res) => {
  const tab = String(req.query.tab ?? 'all');
  if (tab === 'adult') {
    return res.status(400).json({ error: 'Unsupported library tab' });
  }

  if (tab === 'video') {
    const stats = getShowWatchStats();
    const localVideo = listMediaByCategories(['movie', 'tv_show'], 200).map((it: any) =>
      it && it.category === 'tv_show' && stats[it.id] ? { ...it, watchStats: stats[it.id] } : it
    );
    return res.json({ items: mergeFederatedLibraryByCategories(localVideo, ['movie', 'tv_show']), scanner: getScannerStatus() });
  }
  if (tab === 'music') {
    const localMusic = listMediaByCategories(['music_album'], 200);
    return res.json({ items: mergeFederatedLibraryByCategories(localMusic, ['music_album']), scanner: getScannerStatus() });
  }
  if (tab === 'audiobooks') {
    const localAb = listMediaByCategories(['audiobook'], 200);
    return res.json({ items: mergeFederatedLibraryByCategories(localAb, ['audiobook']), scanner: getScannerStatus() });
  }
  if (tab === 'books') {
    const localBooks = listMediaByCategories(['ebook'], 200);
    return res.json({ items: mergeFederatedLibraryByCategories(localBooks, ['ebook']), scanner: getScannerStatus() });
  }
  if (tab === 'games') {
    const localGames = listMediaByCategories(['game'], 200);
    return res.json({ items: mergeFederatedLibraryByCategories(localGames, ['game']), scanner: getScannerStatus() });
  }
  res.json({
    video: mergeFederatedLibraryByCategories(listMediaByCategories(['movie', 'tv_show'], 120), ['movie', 'tv_show']),
    music: mergeFederatedLibraryByCategories(listMediaByCategories(['music_album'], 120), ['music_album']),
    audiobooks: mergeFederatedLibraryByCategories(listMediaByCategories(['audiobook'], 120), ['audiobook']),
    books: mergeFederatedLibraryByCategories(listMediaByCategories(['ebook'], 120), ['ebook']),
    games: mergeFederatedLibraryByCategories(listMediaByCategories(['game'], 120), ['game']),
    scanner: getScannerStatus(),
  });
});

libraryRouter.get('/item/:id', (req, res) => {
  const fed = getFederatedItemAndChildren(String(req.params.id));
  if (!fed) return res.status(404).json({ error: 'Item not found' });
  res.json(fed);
});

// Two-way playback progress sync (called by native mpv IPC watcher on macOS/Windows AND inline audio player — local + streamed peer items!)
libraryRouter.post('/progress', async (req, res) => {
  const { itemId, positionSec, durationSec, completed, source, ipcPath, event, partIndex } = req.body ?? {};
  if (!itemId) return res.status(400).json({ error: 'Missing itemId' });
  // COR-12: multi-file audiobook players add partIndex (0-based); positionSec/durationSec are then for that part.
  const partIdx = typeof partIndex === 'number' && Number.isInteger(partIndex) && partIndex >= 0 ? partIndex : undefined;
  // Players add event: 'pause' | 'stop' | 'seek' to ticks that matter; plain ticks are coalesced for peers.
  const playerEvent = typeof event === 'string' ? event : '';
  const idStr = String(itemId);
  const srcStr = String(source || (process.platform === 'win32' ? 'mpv' : 'iina'));

  if (parsePeerItemId(idStr)) {
    const ok = await recordRemotePlaybackProgress({
      peerItemId: idStr,
      positionSec: Number(positionSec ?? 0),
      durationSec: Number(durationSec ?? 0),
      completed: typeof completed === 'boolean' ? completed : undefined,
      source: srcStr,
      partIndex: partIdx,
    });
    if (!ok) return res.status(404).json({ error: 'Unknown remote itemId' });
    if (typeof ipcPath === 'string' && ipcPath.trim()) {
      registerExternalIpcPath(idStr, ipcPath);
    }
    emitHubEvent('playback', {
      action: 'progress',
      itemId: idStr,
      positionSec: Number(positionSec ?? 0),
      durationSec: Number(durationSec ?? 0),
      completed: typeof completed === 'boolean' ? completed : undefined,
    });
    return res.json({ ok: true, remoteSynced: true });
  }

  const item = getMediaById(idStr);
  if (!item) return res.status(404).json({ error: 'Unknown itemId' });
  const resolved = resolvePartProgress(item.extra, {
    positionSec: Number(positionSec ?? 0),
    durationSec: Number(durationSec ?? item.durationSec ?? 0),
    completed: typeof completed === 'boolean' ? completed : undefined,
    partIndex: partIdx,
  });
  upsertPlaybackProgress(idStr, resolved.positionSec, resolved.durationSec, resolved.completed, srcStr);
  if (typeof ipcPath === 'string' && ipcPath.trim()) {
    registerExternalIpcPath(idStr, ipcPath);
  }
  const updated = getMediaById(idStr);
  if (updated) {
    const pushNow =
      resolved.completed === true || playerEvent === 'stop' || playerEvent === 'pause' || (updated.completed && !item.completed);
    pushLocalProgressToPeers(updated, { immediate: pushNow });
  }
  emitHubEvent('playback', {
    action: 'progress',
    itemId: idStr,
    title: item.title,
    positionSec: resolved.positionSec,
    durationSec: resolved.durationSec || Number(item.durationSec ?? 0),
    completed: resolved.completed,
  });
  res.json({ ok: true });
});

// Manual Mark Watched / Unwatched (single item OR batch "Mark Episodes 1..N Watched" — works across local & peer!)
libraryRouter.post('/watched', async (req, res) => {
  const { itemId, showId, seasonNum, upToEpisode, watched } = req.body ?? {};
  const flag = watched !== false;
  if (showId && Number.isFinite(Number(seasonNum)) && Number.isFinite(Number(upToEpisode))) {
    const showIdStr = String(showId);
    const fedShow = getFederatedItemAndChildren(showIdStr);
    if (!fedShow) return res.status(404).json({ error: 'Show not found' });
    let count = 0;
    if (!parsePeerItemId(showIdStr)) {
      count += markShowEpisodesUpTo(showIdStr, Number(seasonNum), Number(upToEpisode), flag);
    }
    // Also mark any remote peer episodes up to upToEpisode
    const allEps = getFederatedShowEpisodes(showIdStr, fedShow.item.tmdbId, fedShow.item.title).filter(
      (e) => e.seasonNum === Number(seasonNum) && (e.episodeNum ?? 0) <= Number(upToEpisode)
    );
    for (const ep of allEps) {
      if (parsePeerItemId(ep.id)) {
        await recordRemotePlaybackProgress({
          peerItemId: ep.id,
          positionSec: flag ? ep.durationSec || 0 : 0,
          durationSec: ep.durationSec || 0,
          completed: flag,
          source: 'manual',
        });
        count++;
      } else if (!parsePeerItemId(showIdStr)) {
        const refreshed = getMediaById(ep.id);
        if (refreshed) pushLocalProgressToPeers(refreshed, { immediate: true });
      }
    }
    emitHubEvent('library', { action: 'watched_batch', showId: showIdStr, seasonNum: Number(seasonNum), upToEpisode: Number(upToEpisode), watched: flag, updated: count });
    return res.json({ ok: true, updated: count });
  }
  if (!itemId) return res.status(400).json({ error: 'Missing itemId or showId' });
  const idStr = String(itemId);
  if (parsePeerItemId(idStr)) {
    const fed = getFederatedItemAndChildren(idStr);
    if (!fed) return res.status(404).json({ error: 'Item not found' });
    await recordRemotePlaybackProgress({
      peerItemId: idStr,
      positionSec: flag ? fed.item.durationSec || 0 : 0,
      durationSec: fed.item.durationSec || 0,
      completed: flag,
      source: 'manual',
    });
    emitHubEvent('library', { action: 'watched', itemId: idStr, title: fed.item.title, watched: flag });
    return res.json({ ok: true, itemId: idStr, watched: flag });
  }
  const item = getMediaById(idStr);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  setItemWatchedState(idStr, flag, 'manual');
  const refreshed = getMediaById(idStr);
  if (refreshed) pushLocalProgressToPeers(refreshed, { immediate: true });
  emitHubEvent('library', { action: 'watched', itemId: idStr, title: item.title, watched: flag });
  res.json({ ok: true, itemId: idStr, watched: flag });
});

// Remove media files (to OS Trash / Recycle Bin + Transmission seed cleanup) while optionally
// keeping the item as Watched in Library. Only this hub (and the owning peer of a peer item) unless the
// caller sends scope: 'mesh' (COR-10); mesh-wide removal applies to movies and TV only.
libraryRouter.post('/remove-files', async (req, res) => {
  const { itemId, keepWatched, markWatched, scope, watchedOnly } = req.body ?? {};
  if (!itemId || !String(itemId).trim()) {
    return res.status(400).json({ ok: false, error: 'Missing itemId' });
  }
  try {
    const result = await removeFilesAcrossMesh({
      itemId: String(itemId).trim(),
      keepWatched: keepWatched !== false,
      markWatched: markWatched === true,
      scope: scope === 'mesh' ? 'mesh' : 'local',
      watchedOnly: Boolean(watchedOnly),
      source: 'manual',
    });
    if (!result.ok && result.statusCode) {
      return res.status(result.statusCode).json(result);
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Forget an already-archived (file-less) item from Library catalog completely (also its archived rows on peers)
libraryRouter.delete('/item/:id', async (req, res) => {
  const idStr = String(req.params.id || '').trim();
  if (!idStr) return res.status(400).json({ ok: false, error: 'Missing item id' });
  const fed = getFederatedItemAndChildren(idStr);
  if (!fed) return res.status(404).json({ ok: false, error: 'Item not found' });
  if (!fed.item.filesRemoved) {
    return res.status(400).json({ ok: false, error: 'Use /api/hub/library/remove-files to remove on-disk files first.' });
  }
  try {
    if (parsePeerItemId(idStr)) {
      // COR-21: metadata only. Never a file removal or a tombstone, so no peer copy can be trashed by a forget.
      const r = await forgetArchivedAcrossMesh(idStr);
      if (!r.ok) return res.status(r.statusCode || 400).json(r);
      return res.json(r);
    }
    const purged = purgeMediaItemRecord(idStr);
    emitHubEvent('library', { action: 'forget_archived', itemId: idStr, title: fed.item.title });
    res.json({ ok: purged, itemId: idStr });
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Complete Traceable Playback History & Stats
libraryRouter.get('/history', (req, res) => {
  const limit = Math.min(200, Math.max(10, Number(req.query.limit ?? 80) || 80));
  const items = listPlaybackHistory(limit);
  const completedCount = items.filter((i) => i.completed).length;
  const totalWatchedSec = items.reduce((sum, i) => sum + (i.completed ? i.durationSec || i.positionSec : i.positionSec), 0);
  res.json({ items, stats: { totalSessions: items.length, completedCount, totalWatchedSec } });
});

libraryRouter.post('/scan', async (_req, res) => {
  const result = await scanAllLibraries();
  emitHubEvent('library', { action: 'scan', ...result });
  res.json({ ok: true, ...result });
});

// Launching a game is no longer an HTTP capability (SEC-2). The daemon never starts executables on behalf of
// an HTTP caller, whatever its credentials; the desktop shell launches games itself through its native bridge
// after validating the path and asking the user to approve each new executable.
libraryRouter.all('/launch-game', (_req, res) => {
  res.status(410).json({
    error: 'Launching games over HTTP has been removed. Use the Launch Game button in the MediaHub desktop app.',
  });
});

// Built-in Zero-Dependency Pure-Node EPUB Chapter Extractor (cross-platform macOS + Windows + Linux + Peer Mesh)
libraryRouter.get('/ebook/:id', async (req, res) => {
  const idStr = String(req.params.id);
  const peerRef = parsePeerItemId(idStr);
  if (peerRef) {
    try {
      const data = await fetchRemoteEbookChapters(peerRef.peerName, peerRef.remoteId);
      return res.json(data);
    } catch (err: any) {
      return res.status(502).json({ error: err.message });
    }
  }
  const item = getMediaById(idStr);
  if (!item || item.category !== 'ebook' || item.filesRemoved || !fs.existsSync(item.filePath)) {
    return res.status(404).json({ error: 'Book not found' });
  }
  const ext = path.extname(item.filePath).toLowerCase();
  if (ext === '.pdf') {
    return res.json({ format: 'pdf', title: item.title, author: item.subtitle, pdfUrl: `/api/hub/file/${item.id}` });
  }
  if (ext !== '.epub') {
    return res.json({ format: ext.slice(1), title: item.title, author: item.subtitle, filePath: item.filePath });
  }
  try {
    const containerXml = readZipEntryText(item.filePath, 'META-INF/container.xml');
    const opfPath = containerXml.match(/full-path="([^"]+)"/i)?.[1];
    if (!opfPath) return res.status(500).json({ error: 'Invalid EPUB container' });
    const opfXml = readZipEntryText(item.filePath, opfPath);
    const opfDir = path.posix.dirname(opfPath);

    const manifest = new Map<string, string>();
    for (const m of opfXml.matchAll(/<item\b[^>]*>/gi)) {
      const tag = m[0];
      const id = tag.match(/\bid="([^"]+)"/i)?.[1];
      const href = tag.match(/\bhref="([^"]+)"/i)?.[1];
      if (id && href) manifest.set(id, href);
    }

    const spineIds = Array.from(opfXml.matchAll(/<itemref\b[^>]*idref="([^"]+)"/gi)).map((m) => m[1]);
    const chapters: Array<{ index: number; title: string; text: string }> = [];

    for (let i = 0; i < Math.min(spineIds.length, 60); i++) {
      const href = manifest.get(spineIds[i]);
      if (!href) continue;
      const decodedHref = decodeURIComponent(href);
      const entryPath = opfDir === '.' ? decodedHref : path.posix.join(opfDir, decodedHref);
      try {
        const xhtml = readZipEntryText(item.filePath, entryPath, 4 * 1024 * 1024);
        const bodyMatch = xhtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
        const bodyRaw = bodyMatch ? bodyMatch[1] : xhtml;
        const heading = bodyRaw.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1]?.replace(/<[^>]+>/g, '').trim();
        const plain = bodyRaw
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<\/(p|div|h[1-6]|li|br)>/gi, '\n\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&amp;/gi, '&')
          .replace(/&lt;/gi, '<')
          .replace(/&gt;/gi, '>')
          .replace(/&quot;/gi, '"')
          .replace(/&#0?39;/gi, "'")
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        if (plain.length > 40) {
          chapters.push({ index: chapters.length, title: heading || `Section ${chapters.length + 1}`, text: plain });
        }
      } catch {
        // skip unreadable spine item
      }
    }
    res.json({ format: 'epub', title: item.title, author: item.subtitle, chapters });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export const mediaAssetRouter = Router();

mediaAssetRouter.get('/file/:id', async (req, res) => {
  const idStr = String(req.params.id);
  const peerRef = parsePeerItemId(idStr);
  if (peerRef) {
    await proxyPeerFileStream(req, res, peerRef.peerName, peerRef.remoteId);
    return;
  }
  const item = getMediaById(idStr);
  if (!item || item.filesRemoved) return res.status(404).end();
  const fileIdx = req.query.part != null ? Number(req.query.part) : null;
  const targetPath =
    fileIdx != null && Number.isInteger(fileIdx) && fileIdx >= 0 && Array.isArray(item.extra?.files) && item.extra.files[fileIdx]
      ? String(item.extra.files[fileIdx])
      : item.filePath;
  streamLocalFileWithRange(req, res, targetPath);
});

mediaAssetRouter.get('/sub/:id/:idx', async (req, res) => {
  const idStr = String(req.params.id);
  const idxStr = String(req.params.idx);
  const peerRef = parsePeerItemId(idStr);
  if (peerRef) {
    await proxyPeerSubStream(req, res, peerRef.peerName, peerRef.remoteId, idxStr);
    return;
  }
  const item = getMediaById(idStr);
  if (!item || item.filesRemoved) return res.status(404).end();
  const idx = Number(idxStr);
  if (!Number.isInteger(idx) || idx < 0 || !Array.isArray(item.subtitles) || !item.subtitles[idx]) {
    return res.status(404).end();
  }
  const subPath = String(item.subtitles[idx].path || '');
  if (!subPath || !fs.existsSync(subPath)) return res.status(404).end();
  const ext = path.extname(subPath).toLowerCase();
  res.setHeader('Content-Type', STREAM_MIME_BY_EXT[ext] ?? 'text/plain; charset=utf-8');
  pipeToResponse(fs.createReadStream(subPath), res);
});

mediaAssetRouter.get('/thumb/:name', (req, res) => {
  const safe = path.basename(String(req.params.name));
  const full = path.join(THUMBS_DIR, safe);
  if (!fs.existsSync(full)) return res.status(404).end();
  res.sendFile(full);
});
