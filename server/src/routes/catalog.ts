import { Router } from 'express';
import {
  deleteCuratedPlaylist,
  getCuratedPlaylistDetail,
  importExternalPlaylist,
  listCuratedPlaylists,
  matchPlaylistTorrents,
  syncCuratedPlaylist,
  type PlaylistMediaType,
} from '../curatedLists.js';
import { pushSharedIndexesToPeers } from '../peerMesh.js';
import {
  getTorrentIndexStats,
  listSfwProwlarrIndexers,
  searchTorrentIndex,
  syncTorrentIndex,
  type TorrentSyncSource,
} from '../torrentIndex.js';
import { searchProwlarrTorrents } from './discover.js';

export const catalogRouter = Router();

// ============================================================
// 1. LOCAL SEARCHABLE TORRENT INDEX (SQLite FTS5)
// ============================================================

catalogRouter.get('/index/stats', async (_req, res) => {
  try {
    const stats = getTorrentIndexStats();
    const prowlarrIndexers = await listSfwProwlarrIndexers().catch(() => []);
    res.json({ ...stats, prowlarrIndexers });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

catalogRouter.get('/index/search', async (req, res) => {
  try {
    const q = String(req.query.q ?? '').trim();
    const category = String(req.query.category ?? '').trim();
    const quality = String(req.query.quality ?? '').trim();
    const source = String(req.query.source ?? '').trim();
    const sort = String(req.query.sort ?? 'seeders').trim() as any;
    const minSeeders = Number(req.query.minSeeders ?? 0) || 0;
    const minImdb = Number(req.query.minImdb ?? 0) || 0;
    const minYear = Number(req.query.minYear ?? 0) || 0;
    const maxYear = Number(req.query.maxYear ?? 0) || 0;
    const page = Number(req.query.page ?? 1) || 1;
    const pageSize = Number(req.query.pageSize ?? 40) || 40;
    const live = req.query.live === '1' || req.query.live === 'true';

    // When a specific Prowlarr indexer (e.g. "prowlarr:The Pirate Bay") is selected and live=1 (or empty locally on page 1), harvest SFW results from that indexer!
    let extraLive = 0;
    if (source.startsWith('prowlarr:') && page <= 1) {
      const targetName = source.slice('prowlarr:'.length);
      const localCheck = await searchTorrentIndex({ q, category, quality, source, minSeeders, minImdb, minYear, maxYear, page: 1, pageSize: 1 });
      if (live || localCheck.total === 0) {
        const allIdx = await listSfwProwlarrIndexers().catch(() => []);
        const hit = allIdx.find((i) => i.name.toLowerCase() === targetName.toLowerCase());
        if (hit) {
          const catKey =
            category === 'tv' ? 'tv' : category === 'book' ? 'books' : category === 'audiobook' ? 'audiobooks' : category === 'music' ? 'music' : category === 'game' ? 'games' : 'movies';
          const rels = await searchProwlarrTorrents(q || '2026', catKey, { indexerIds: [hit.id], broadFallback: false }).catch(() => []);
          extraLive = rels.length;
        }
      }
    }

    const result = await searchTorrentIndex({
      q,
      category,
      quality,
      source,
      sort,
      minSeeders,
      minImdb,
      minYear,
      maxYear,
      page,
      pageSize,
      live: live && !source.startsWith('prowlarr:'),
    });
    const stats = getTorrentIndexStats();
    const prowlarrIndexers = await listSfwProwlarrIndexers().catch(() => []);
    res.json({ ...result, liveAdded: result.liveAdded + extraLive, stats: { ...stats, prowlarrIndexers } });
  } catch (err: any) {
    res.status(500).json({ error: err.message, items: [], total: 0 });
  }
});

catalogRouter.post('/index/sync', async (req, res) => {
  try {
    const body = req.body ?? {};
    const sources: TorrentSyncSource[] | undefined = Array.isArray(body.sources)
      ? body.sources.map((s: any) => String(s || '').trim()).filter(Boolean)
      : undefined;
    const deep = Boolean(body.deep);
    const startedAt = Date.now();
    const out = await syncTorrentIndex({ sources, deep });
    if (!out.alreadyRunning) {
      pushSharedIndexesToPeers({ since: startedAt - 1000, includeTorrentIndex: true, includePlaylists: false }).catch(() => {});
    }
    res.json(out);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// 2. CURATED CRITIC PLAYLISTS, EXTERNAL IMPORTER & TORRENT MATCHER
// ============================================================

catalogRouter.get('/playlists', (_req, res) => {
  try {
    res.json({ playlists: listCuratedPlaylists() });
  } catch (err: any) {
    res.status(500).json({ error: err.message, playlists: [] });
  }
});

catalogRouter.post('/playlists/import', async (req, res) => {
  try {
    const body = req.body ?? {};
    const validTypes = new Set<PlaylistMediaType>(['movie', 'tv', 'book', 'audiobook', 'music', 'game', 'mixed']);
    const mediaType: PlaylistMediaType = validTypes.has(body.mediaType) ? body.mediaType : 'movie';
    const resImport = await importExternalPlaylist({
      name: typeof body.name === 'string' ? body.name : undefined,
      url: typeof body.url === 'string' ? body.url : undefined,
      rawText: typeof body.rawText === 'string' ? body.rawText : undefined,
      mediaType,
    });
    const detail = getCuratedPlaylistDetail(resImport.playlist.id);
    pushSharedIndexesToPeers({ includeTorrentIndex: false, includePlaylists: true }).catch(() => {});
    res.json({
      ok: true,
      ...resImport,
      items: detail?.items ?? [],
    });
  } catch (err: any) {
    const msg = String(err?.message || 'Import failed');
    const status = /forbidden|unsupported|provide either|no titles/i.test(msg) ? 400 : 502;
    res.status(status).json({ error: msg });
  }
});

catalogRouter.get('/playlists/:id', async (req, res) => {
  try {
    const id = decodeURIComponent(String(req.params.id || ''));
    const filter = String(req.query.filter ?? 'all') as 'all' | 'matched' | '4k' | 'unowned';
    const sort = String(req.query.sort ?? 'rank') as 'rank' | 'critic' | 'imdb' | 'seeders' | 'newest';
    const autoSync = req.query.autoSync !== '0';

    let detail = getCuratedPlaylistDetail(id, { filter, sort });
    if (!detail) return res.status(404).json({ error: 'Playlist not found' });

    // Auto-sync built-in or newly created external playlists on first view
    if (autoSync && detail.playlist.itemCount === 0 && detail.playlist.lastSyncedAt === 0) {
      await syncCuratedPlaylist(detail.playlist.id).catch(() => {});
      detail = getCuratedPlaylistDetail(detail.playlist.id, { filter, sort }) ?? detail;
      if (detail.playlist.itemCount > 0) {
        pushSharedIndexesToPeers({ includeTorrentIndex: false, includePlaylists: true }).catch(() => {});
      }
    }

    res.json(detail);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

catalogRouter.post('/playlists/:id/sync', async (req, res) => {
  try {
    const id = decodeURIComponent(String(req.params.id || ''));
    const filter = String(req.body?.filter ?? 'all') as 'all' | 'matched' | '4k' | 'unowned';
    const sort = String(req.body?.sort ?? 'rank') as 'rank' | 'critic' | 'imdb' | 'seeders' | 'newest';
    const synced = await syncCuratedPlaylist(id);
    const detail = getCuratedPlaylistDetail(synced.playlist.id, { filter, sort });
    pushSharedIndexesToPeers({ includeTorrentIndex: false, includePlaylists: true }).catch(() => {});
    res.json({ ok: true, ...synced, items: detail?.items ?? [] });
  } catch (err: any) {
    const msg = String(err?.message || 'Playlist sync failed');
    res.status(msg.includes('not found') ? 404 : 502).json({ error: msg });
  }
});

catalogRouter.post('/playlists/:id/match', async (req, res) => {
  try {
    const id = decodeURIComponent(String(req.params.id || ''));
    const live = Boolean(req.body?.live);
    const limit = Number(req.body?.limit ?? 12) || 12;
    const filter = String(req.body?.filter ?? 'all') as 'all' | 'matched' | '4k' | 'unowned';
    const sort = String(req.body?.sort ?? 'rank') as 'rank' | 'critic' | 'imdb' | 'seeders' | 'newest';

    const startedAt = Date.now();
    const matchRes = await matchPlaylistTorrents(id, {
      live,
      limit,
      searchProwlarrFn: live ? (q, cat) => searchProwlarrTorrents(q, cat, { broadFallback: false }) : undefined,
    });
    const detail = getCuratedPlaylistDetail(id, { filter, sort });
    pushSharedIndexesToPeers({ since: startedAt - 1000, includeTorrentIndex: live, includePlaylists: true }).catch(() => {});
    res.json({
      ok: true,
      ...matchRes,
      playlist: detail?.playlist ?? null,
      items: detail?.items ?? [],
    });
  } catch (err: any) {
    const msg = String(err?.message || 'Playlist match failed');
    res.status(msg.includes('not found') ? 404 : 500).json({ error: msg });
  }
});

catalogRouter.delete('/playlists/:id', (req, res) => {
  try {
    const id = decodeURIComponent(String(req.params.id || ''));
    const deleted = deleteCuratedPlaylist(id);
    if (!deleted) return res.status(404).json({ error: 'Playlist not found' });
    pushSharedIndexesToPeers({ includeTorrentIndex: false, includePlaylists: true }).catch(() => {});
    res.json({ ok: true });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});
