import fs from 'fs';
import path from 'path';
import { Router } from 'express';
import {
  adjudicateBestRelease,
  askAiDiscovery,
  generateHomeConcierge,
  generateSpoilerFreeRecap,
  getAiCapabilitiesStatus,
  getCachedConcierge,
  synthesizeTitleResearch,
  type AiModelTier,
} from '../ai.js';
import {
  addCollectionItem,
  createCollection,
  deleteCollection,
  deleteMediaByPathPrefix,
  getCollection,
  getMediaById,
  getSetting,
  listCollections,
  listOrganizerLog,
  listUserRatings,
  listWatchlist,
  removeCollectionItem,
  renameCollection,
  setSetting,
  toggleWatchlistItem,
  upsertUserRating,
} from '../db.js';
import { emitHubEvent } from '../events.js';
import { applySonosCinemaMode, getHardwareStatus, pushItemToPixel } from '../hardware.js';
import { getRetiredLeftovers, runMediaOrganizer, trashRetiredLeftovers } from '../organizer.js';
import { getPeerMeshSummary, schedulePeerStateSync } from '../peerMesh.js';
import { getPrivacySettings } from '../privacy.js';
import {
  DOWNLOADS_ROOT,
  GAME_DOWNLOADS_ROOT,
  getDirSizeBytes,
  getDiskUsage,
  getPlatformDescriptor,
  isPathInside,
  MEDIA_ROOT,
  trashPath,
} from '../platform.js';
import { scanAllLibraries } from '../scanner.js';
import { runOnOpenScout } from '../scout.js';
import { downloadSubtitleForItem, searchOpenSubtitles } from '../subtitles.js';
import {
  controlUnifiedTorrent,
  getTorrentClientPref,
  getTorrentClientsStatus,
  getUnifiedDownloads,
  startTorrentEngine,
} from '../torrentClient.js';
import {
  CUSTOM_SOURCE_ADAPTERS,
  deleteCustomSource,
  importCustomSources,
  listCustomSources,
  updateCustomSource,
  upsertCustomSource,
} from '../customSources.js';
import { testCustomSourceConnection } from '../torrentIndex.js';
import { getTrackerAndIndexerTelemetry, refreshPublicTrackers } from '../trackers.js';
import { fetchJson, getVault } from '../vault.js';

export const systemRouter = Router();

// --- Live Transmission Downloads (with 1-click Play resolution!) ---
systemRouter.get('/downloads', async (_req, res) => {
  try {
    res.json(await getUnifiedDownloads());
  } catch (err: any) {
    res.status(502).json({ error: err.message, torrents: [], downloadSpeed: 0, uploadSpeed: 0, activeCount: 0 });
  }
});

systemRouter.post('/downloads/:id/:action', async (req, res) => {
  const rawId = String(req.params.id || '').trim();
  const action = req.params.action;
  if (!rawId) return res.status(400).json({ error: 'Invalid torrent id' });
  if (action !== 'pause' && action !== 'resume' && action !== 'remove') {
    return res.status(400).json({ error: 'Unknown action' });
  }
  try {
    const deleteData = Boolean(req.body?.deleteData);
    const result = await controlUnifiedTorrent(rawId, action, deleteData);
    if (action === 'remove' && deleteData) scanAllLibraries().catch(() => {});
    emitHubEvent('downloads', { action, id: rawId, engine: result.engine });
    res.json({ ok: true, engine: result.engine });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Watchlist / Bookmarks ---
systemRouter.get('/watchlist', (_req, res) => {
  res.json({ items: listWatchlist() });
});

systemRouter.post('/watchlist/toggle', (req, res) => {
  const { key, mediaType, title, subtitle, year, poster, backdrop, rating, payload } = req.body ?? {};
  if (!key || !title) return res.status(400).json({ error: 'Missing key/title' });
  const saved = toggleWatchlistItem({
    key: String(key),
    mediaType: String(mediaType || 'movie'),
    title: String(title),
    subtitle: String(subtitle || ''),
    year: String(year || ''),
    poster: poster ?? null,
    backdrop: backdrop ?? null,
    rating: rating ?? null,
    payload: payload ?? {},
  });
  emitHubEvent('watchlist', { action: saved ? 'added' : 'removed', key: String(key), title: String(title) });
  schedulePeerStateSync();
  res.json({ ok: true, saved });
});

// --- Cross-Platform Storage Meter (fs.statfsSync) & Safe Trash / Recycle Bin Cleanup ---
function listTopItems(dirPath: string, category: string) {
  if (!fs.existsSync(dirPath)) return [];
  const results: Array<{ name: string; path: string; category: string; sizeBytes: number; mtimeMs: number; isDir: boolean }> = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    // Skip Transmission's incomplete staging folder in Largest Media Items
    if (category === 'Downloads / tor' && entry.name.toLowerCase() === 'incom') continue;
    const full = path.join(dirPath, entry.name);
    try {
      const st = fs.statSync(full);
      results.push({ name: entry.name, path: full, category, sizeBytes: st.size, mtimeMs: st.mtimeMs, isDir: st.isDirectory() });
    } catch {
      // ignore transient files
    }
  }
  return results;
}

systemRouter.get('/storage', async (_req, res) => {
  try {
    const { totalBytes, availBytes, usedBytes } = getDiskUsage(MEDIA_ROOT);

    const folders = [
      { key: 'movies', label: 'Movies', path: path.join(MEDIA_ROOT, 'Movies') },
      { key: 'tv', label: 'TV Shows', path: path.join(MEDIA_ROOT, 'TV') },
      { key: 'music', label: 'Music', path: path.join(MEDIA_ROOT, 'Music') },
      { key: 'audiobooks', label: 'Audiobooks', path: path.join(MEDIA_ROOT, 'Audiobooks') },
      { key: 'books', label: 'eBooks', path: path.join(MEDIA_ROOT, 'Books') },
      { key: 'games', label: 'Games', path: path.join(MEDIA_ROOT, 'Games') },
    { key: 'game_downloads', label: 'Game Downloads (review)', path: GAME_DOWNLOADS_ROOT },
      { key: 'tor', label: 'Downloads / tor', path: path.join(DOWNLOADS_ROOT, 'tor') },
    ];

    const categories = await Promise.all(
      folders.map(async (f) => ({
        ...f,
        sizeBytes: await getDirSizeBytes(f.path),
      }))
    );

    const rawItems = folders.flatMap((f) => listTopItems(f.path, f.label));
    const items = (
      await Promise.all(
        rawItems.map(async ({ isDir, ...it }) => ({
          ...it,
          sizeBytes: isDir ? await getDirSizeBytes(it.path) : it.sizeBytes,
        }))
      )
    ).filter((it) => it.sizeBytes > 0);
    items.sort((a, b) => b.sizeBytes - a.sizeBytes);

    res.json({ totalBytes, availBytes, usedBytes, categories, items: items.slice(0, 80) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

systemRouter.delete('/storage/item', async (req, res) => {
  const target = String(req.body?.path ?? '').trim();
  if (!target) return res.status(400).json({ error: 'Missing path' });

  const resolved = path.resolve(target);
  const allowedRoots = [MEDIA_ROOT, DOWNLOADS_ROOT];
  if (!allowedRoots.some((r) => isPathInside(resolved, r))) {
    return res.status(403).json({ error: 'Only items inside Media or Downloads may be trashed.' });
  }
  if (!fs.existsSync(resolved)) return res.status(404).json({ error: 'Path does not exist' });

  try {
    const trashed = await trashPath(resolved);
    if (!trashed.ok) {
      return res.status(500).json({
        error: `Could not move item to Trash / Recycle Bin${trashed.reason ? ` (${trashed.reason})` : ''}; nothing was deleted`,
      });
    }
    deleteMediaByPathPrefix(resolved);
    res.json({ ok: true, trashed: resolved });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Silent Transmission Launcher ---
systemRouter.post('/transmission/start', async (_req, res) => {
  try {
    const r = await startTorrentEngine('transmission');
    res.json({ ok: true, ...r });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

systemRouter.post('/torrent/start', async (_req, res) => {
  try {
    const r = await startTorrentEngine('transmission');
    res.json({ ok: true, ...r });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Automated File Organizer & Standardized Renamer ---
systemRouter.post('/organize', async (_req, res) => {
  try {
    const summary = await runMediaOrganizer();
    emitHubEvent('library', { action: 'organize', moved: summary.moved, renamed: summary.renamed, cloned: summary.cloned });
    res.json({ ok: true, ...summary });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

systemRouter.get('/organizer/log', (_req, res) => {
  res.json({ log: listOrganizerLog(80), retiredLeftovers: getRetiredLeftovers() });
});

// Trashes only the retired folders the user ticked: body { paths: [...] } with paths taken from
// GET /organizer/log -> retiredLeftovers. A body-less request (the old "trash everything" call) is refused.
systemRouter.post('/storage/clean-retired', async (req, res) => {
  const paths = req.body?.paths;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 64 || !paths.every((p) => typeof p === 'string' && p.trim())) {
    return res.status(400).json({ error: 'Select the retired folders to move to the trash: body { "paths": [ ... ] }.' });
  }
  try {
    const result = await trashRetiredLeftovers(paths.map((p: string) => p.trim()));
    res.json({ ok: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Live Trackers & Prowlarr Indexers Telemetry ---
systemRouter.get('/trackers', async (_req, res) => {
  try {
    res.json(await getTrackerAndIndexerTelemetry());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

systemRouter.post('/trackers/refresh', async (_req, res) => {
  try {
    const refresh = await refreshPublicTrackers(true);
    const telemetry = await getTrackerAndIndexerTelemetry();
    res.json({ ok: true, refresh, ...telemetry });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- Antigravity (Gemini 4 Neon XHigh) Active Intelligence Endpoints ---
systemRouter.get('/ai/status', (_req, res) => {
  res.json(getAiCapabilitiesStatus());
});

// Read-only: returns the cached brief, never runs the AI CLI. Generating one is POST /ai/concierge (SEC-10),
// so a plain <img src=".../ai/concierge?force=1"> on some web page can no longer spawn it.
systemRouter.get('/ai/concierge', (_req, res) => {
  const cachedBrief = getCachedConcierge();
  res.json({ cached: Boolean(cachedBrief), brief: cachedBrief });
});

systemRouter.post('/ai/concierge', async (req, res) => {
  try {
    const tier = (String(req.body?.tier || 'neon-xhigh') as AiModelTier);
    const brief = await generateHomeConcierge({ tier, force: Boolean(req.body?.force) });
    res.json({ ok: true, brief });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

systemRouter.post('/ai/synthesize', async (req, res) => {
  const b = req.body ?? {};
  if (!b.title) return res.status(400).json({ error: 'Missing title' });
  try {
    const synthesis = await synthesizeTitleResearch({
      title: String(b.title),
      year: String(b.year || ''),
      mediaType: b.mediaType === 'tv' ? 'tv' : 'movie',
      overview: String(b.overview || ''),
      genres: Array.isArray(b.genres) ? b.genres.map(String) : [],
      imdb: b.imdb ? String(b.imdb) : undefined,
      rt: b.rt ? String(b.rt) : undefined,
      metacritic: b.metacritic ? String(b.metacritic) : undefined,
      awards: b.awards ? String(b.awards) : undefined,
      tier: (String(b.tier || 'neon-xhigh') as AiModelTier),
      force: Boolean(b.force),
    });
    res.json({ ok: true, synthesis });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

systemRouter.post('/ai/ask', async (req, res) => {
  const q = String(req.body?.query || '').trim();
  if (!q) return res.status(400).json({ error: 'Missing query' });
  try {
    const tier = (String(req.body?.tier || 'neon-xhigh') as AiModelTier);
    const result = await askAiDiscovery(q, tier);
    res.json({ ok: true, ...result });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

// Neon XHigh Smart Release Adjudicator
systemRouter.post('/ai/pick-release', async (req, res) => {
  const { title, mediaType, releases, tier } = req.body ?? {};
  if (!title || !Array.isArray(releases) || releases.length === 0) {
    return res.status(400).json({ error: 'Missing title or releases' });
  }
  try {
    const profile = getSetting('quality_profile', 'balanced_1080p');
    const result = await adjudicateBestRelease({
      title: String(title),
      mediaType: String(mediaType || 'movie'),
      profile,
      releases,
      tier: (String(tier || 'neon-xhigh') as AiModelTier),
    });
    res.json({ ok: true, ...result });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

// Neon XHigh Spoiler-Free "Previously On..." Recap
systemRouter.post('/ai/recap', async (req, res) => {
  const { showTitle, seasonNum, upToEpisode, episodes, tier, force } = req.body ?? {};
  if (!showTitle || !Number.isFinite(Number(upToEpisode))) {
    return res.status(400).json({ error: 'Missing showTitle or upToEpisode' });
  }
  try {
    const recap = await generateSpoilerFreeRecap({
      showTitle: String(showTitle),
      seasonNum: Number(seasonNum || 1),
      upToEpisode: Number(upToEpisode),
      episodes: Array.isArray(episodes) ? episodes : [],
      tier: (String(tier || 'neon-xhigh') as AiModelTier),
      force: Boolean(force),
    });
    res.json({ ok: true, recap });
  } catch (err: any) {
    res.status(502).json({ error: err.message });
  }
});

// --- 1-Click OpenSubtitles v3 Search & Download (Zero Bazarr Daemon!) ---
systemRouter.get('/subtitles/search', async (req, res) => {
  const imdbId = String(req.query.imdbId || '').trim();
  const mediaType = req.query.mediaType === 'tv' ? 'tv' : 'movie';
  const season = req.query.season ? Number(req.query.season) : undefined;
  const episode = req.query.episode ? Number(req.query.episode) : undefined;
  const lang = String(req.query.lang || 'eng');
  if (!imdbId) return res.json({ subtitles: [] });
  try {
    const subtitles = await searchOpenSubtitles({ imdbId, mediaType, season, episode, lang });
    res.json({ subtitles });
  } catch (err: any) {
    res.status(502).json({ error: err.message, subtitles: [] });
  }
});

systemRouter.post('/subtitles/download', async (req, res) => {
  const { itemId, subtitleUrl, lang } = req.body ?? {};
  if (!itemId || !subtitleUrl) return res.status(400).json({ error: 'Missing itemId or subtitleUrl' });
  try {
    const result = await downloadSubtitleForItem({ itemId: String(itemId), subtitleUrl: String(subtitleUrl), lang: String(lang || 'en') });
    res.json({ ok: true, ...result });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// --- On-Open Autonomous Episode, Quality Upgrade & Release Calendar Scout ---
// GET honours the scout's own freshness window only; ?force=1 is ignored (SEC-10).
systemRouter.get('/scout', async (_req, res) => {
  try {
    res.json(await runOnOpenScout(false));
  } catch (err: any) {
    res.status(502).json({ error: err.message, alerts: [], calendar: [] });
  }
});

// Forced re-scout (queries TMDB and every Prowlarr indexer). POST, so it needs the local session secret
// (or a client:admin token) and cannot be triggered by an <img> tag on some web page.
systemRouter.post('/scout', async (_req, res) => {
  try {
    res.json(await runOnOpenScout(true));
  } catch (err: any) {
    res.status(502).json({ error: err.message, alerts: [], calendar: [] });
  }
});

// --- Global Preferences (Quality Profile, Torrent Client, Cinema Mode Sonos & AI Agent MCP Toggle) ---
systemRouter.get('/settings', (_req, res) => {
  const envFlag = process.env.MEDIAHUB_MCP_ENABLED;
  const agentMcpEnabled =
    envFlag !== undefined
      ? !['0', 'false', 'off', 'no'].includes(envFlag.trim().toLowerCase())
      : getSetting('agent_mcp_enabled', 'true') !== 'false';
  res.json({
    qualityProfile: getSetting('quality_profile', 'balanced_1080p'),
    torrentClient: getTorrentClientPref(),
    cinemaModeSonos: getSetting('cinema_mode_sonos', 'true') === 'true',
    displayProfile: getSetting('display_profile', ''),
    agentMcpEnabled,
    importDownloadsVideos: getSetting('import_downloads_videos', 'false') === 'true',
    replaceUpgrades: getSetting('organizer_replace_upgrades', 'false') === 'true',
    aiProfileContext: getSetting('ai_profile_context', 'false') === 'true',
    privacy: getPrivacySettings(),
  });
});

systemRouter.post('/settings', (req, res) => {
  const {
    qualityProfile,
    cinemaModeSonos,
    displayProfile,
    agentMcpEnabled,
    importDownloadsVideos,
    replaceUpgrades,
    aiProfileContext,
    privacy,
  } = req.body ?? {};
  if (typeof qualityProfile === 'string' && ['uhd_4k_hdr', 'balanced_1080p', 'compact_hevc'].includes(qualityProfile)) {
    setSetting('quality_profile', qualityProfile);
  }
  if (typeof cinemaModeSonos === 'boolean') {
    setSetting('cinema_mode_sonos', cinemaModeSonos ? 'true' : 'false');
  }
  if (typeof displayProfile === 'string' && displayProfile.trim().length <= 120) {
    setSetting('display_profile', displayProfile.trim());
  }
  if (typeof agentMcpEnabled === 'boolean') {
    setSetting('agent_mcp_enabled', agentMcpEnabled ? 'true' : 'false');
  }
  if (typeof importDownloadsVideos === 'boolean') {
    setSetting('import_downloads_videos', importDownloadsVideos ? 'true' : 'false');
    scanAllLibraries().catch(() => {});
  }
  // COR-20: opt-in for the organizer to move a worse copy to the Trash when it organizes a better one.
  if (typeof replaceUpgrades === 'boolean') {
    setSetting('organizer_replace_upgrades', replaceUpgrades ? 'true' : 'false');
  }
  // SEC-23: opt-in for the AI profile excerpt and the privacy switches (environment variables still win).
  if (typeof aiProfileContext === 'boolean') {
    setSetting('ai_profile_context', aiProfileContext ? 'true' : 'false');
  }
  if (privacy && typeof privacy === 'object') {
    if (typeof privacy.backgroundFetch === 'boolean') {
      setSetting('privacy_background_fetch', privacy.backgroundFetch ? 'true' : 'false');
    }
    if (typeof privacy.torrentIndexAutoSync === 'boolean') {
      setSetting('privacy_torrent_index_autosync', privacy.torrentIndexAutoSync ? 'true' : 'false');
    }
    for (const [field, key] of [
      ['organizerLogRetentionDays', 'privacy_organizer_log_retention_days'],
      ['historyRetentionDays', 'privacy_history_retention_days'],
    ] as const) {
      const days = privacy[field];
      if (typeof days === 'number' && Number.isInteger(days) && days >= 0 && days <= 36500) {
        setSetting(key, String(days));
      }
    }
  }
  const envFlag = process.env.MEDIAHUB_MCP_ENABLED;
  const effMcp =
    envFlag !== undefined
      ? !['0', 'false', 'off', 'no'].includes(envFlag.trim().toLowerCase())
      : getSetting('agent_mcp_enabled', 'true') !== 'false';
  const payload = {
    ok: true,
    qualityProfile: getSetting('quality_profile', 'balanced_1080p'),
    torrentClient: getTorrentClientPref(),
    cinemaModeSonos: getSetting('cinema_mode_sonos', 'true') === 'true',
    displayProfile: getSetting('display_profile', ''),
    agentMcpEnabled: effMcp,
    importDownloadsVideos: getSetting('import_downloads_videos', 'false') === 'true',
    replaceUpgrades: getSetting('organizer_replace_upgrades', 'false') === 'true',
    aiProfileContext: getSetting('ai_profile_context', 'false') === 'true',
    privacy: getPrivacySettings(),
  };
  emitHubEvent('config', payload);
  res.json(payload);
});

// --- User-Configured Custom Sources, Indexers & Book Mirrors (Zero Hardcoded Third-Party Domains) ---
systemRouter.get('/sources', (_req, res) => {
  const sources = listCustomSources({ includeSecrets: false });
  res.json({
    sources,
    adapters: CUSTOM_SOURCE_ADAPTERS,
    configuredCount: sources.length,
    enabledCount: sources.filter((s) => s.enabled).length,
    bookMirrorCount: sources.filter((s) => s.enabled && s.adapter === 'book-mirror-md5').length,
  });
});

systemRouter.post('/sources', (req, res) => {
  try {
    const b = req.body ?? {};
    const saved = upsertCustomSource({
      id: typeof b.id === 'string' ? b.id : undefined,
      name: String(b.name ?? ''),
      adapter: b.adapter,
      baseUrl: String(b.baseUrl ?? b.url ?? ''),
      apiKey: typeof b.apiKey === 'string' ? b.apiKey : undefined,
      category: b.category,
      enabled: b.enabled !== false,
    });
    emitHubEvent('config', { action: 'custom_source_upsert', id: saved.id });
    res.status(201).json({
      ok: true,
      source: { ...saved, apiKey: saved.apiKey ? '••••••••' : undefined },
      sources: listCustomSources({ includeSecrets: false }),
    });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err?.message || 'Invalid custom source' });
  }
});

systemRouter.patch('/sources/:id', (req, res) => {
  try {
    const b = req.body ?? {};
    const updated = updateCustomSource(String(req.params.id), {
      name: typeof b.name === 'string' ? b.name : undefined,
      adapter: b.adapter,
      baseUrl: typeof b.baseUrl === 'string' ? b.baseUrl : undefined,
      apiKey: typeof b.apiKey === 'string' ? b.apiKey : undefined,
      category: b.category,
      enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Custom source not found' });
    emitHubEvent('config', { action: 'custom_source_update', id: updated.id, enabled: updated.enabled });
    res.json({
      ok: true,
      source: { ...updated, apiKey: updated.apiKey ? '••••••••' : undefined },
      sources: listCustomSources({ includeSecrets: false }),
    });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err?.message || 'Update failed' });
  }
});

systemRouter.delete('/sources/:id', (req, res) => {
  const deleted = deleteCustomSource(String(req.params.id));
  if (!deleted) return res.status(404).json({ ok: false, error: 'Custom source not found' });
  emitHubEvent('config', { action: 'custom_source_delete', id: String(req.params.id) });
  res.json({ ok: true, sources: listCustomSources({ includeSecrets: false }) });
});

systemRouter.post('/sources/import', (req, res) => {
  try {
    const b = req.body ?? {};
    const rawItems = Array.isArray(b) ? b : Array.isArray(b.sources) ? b.sources : null;
    if (!rawItems) return res.status(400).json({ ok: false, error: 'Expected a JSON array of sources' });
    const mode = b.mode === 'replace' ? 'replace' : 'merge';
    const result = importCustomSources(rawItems, mode);
    emitHubEvent('config', { action: 'custom_sources_import', imported: result.imported });
    res.json({ ok: true, ...result });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err?.message || 'Import failed' });
  }
});

systemRouter.post('/sources/:id/test', async (req, res) => {
  try {
    const probe = await testCustomSourceConnection(String(req.params.id));
    res.json(probe);
  } catch (err: any) {
    res.status(404).json({ ok: false, latencyMs: 0, sampleCount: 0, message: err?.message || 'Source not found' });
  }
});

// --- Custom Collections & Playlists ---
systemRouter.get('/collections', (_req, res) => {
  res.json({ collections: listCollections() });
});

systemRouter.get('/collections/:id', (req, res) => {
  const col = getCollection(String(req.params.id));
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  res.json({ collection: col });
});

systemRouter.post('/collections', (req, res) => {
  const { name, description } = req.body ?? {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Missing collection name' });
  try {
    const col = createCollection(String(name), String(description || ''));
    emitHubEvent('collections', { action: 'create', id: col.id, name: col.name });
    res.status(201).json({ ok: true, collection: col });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

systemRouter.patch('/collections/:id', (req, res) => {
  const col = renameCollection(String(req.params.id), req.body?.name, req.body?.description);
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  emitHubEvent('collections', { action: 'rename', id: col.id, name: col.name });
  res.json({ ok: true, collection: col });
});

systemRouter.post('/collections/:id/items', (req, res) => {
  const { itemKey, itemId, mediaType, title, year, poster } = req.body ?? {};
  if (!title && !itemId) return res.status(400).json({ error: 'Missing item title or itemId' });
  let resolvedItem = itemId ? getMediaById(String(itemId)) : null;
  const key = String(itemKey || resolvedItem?.id || `${mediaType || 'movie'}:${title}`);
  const col = addCollectionItem(String(req.params.id), {
    itemKey: key,
    itemId: resolvedItem?.id ?? (itemId ? String(itemId) : null),
    mediaType: String(mediaType || resolvedItem?.category || 'movie'),
    title: String(title || resolvedItem?.title || 'Untitled'),
    year: String(year || resolvedItem?.year || ''),
    poster: poster ?? resolvedItem?.poster ?? null,
  });
  if (!col) return res.status(404).json({ error: 'Collection not found' });
  emitHubEvent('collections', { action: 'add_item', id: col.id, itemKey: key });
  res.json({ ok: true, collection: col });
});

systemRouter.delete('/collections/:id/items/:itemKey', (req, res) => {
  const removed = removeCollectionItem(String(req.params.id), String(req.params.itemKey));
  if (!removed) return res.status(404).json({ error: 'Item not in collection' });
  emitHubEvent('collections', { action: 'remove_item', id: String(req.params.id), itemKey: String(req.params.itemKey) });
  res.json({ ok: true });
});

systemRouter.delete('/collections/:id', (req, res) => {
  const deleted = deleteCollection(String(req.params.id));
  if (!deleted) return res.status(404).json({ error: 'Collection not found' });
  emitHubEvent('collections', { action: 'delete', id: String(req.params.id) });
  res.json({ ok: true });
});

// --- Personal 1–5 Star Ratings ---
systemRouter.get('/ratings', (_req, res) => {
  res.json({ ratings: listUserRatings(100) });
});

systemRouter.post('/ratings', (req, res) => {
  const { key, mediaType, title, stars, note } = req.body ?? {};
  if (!key || !title) return res.status(400).json({ error: 'Missing key/title' });
  const saved = upsertUserRating({
    key: String(key),
    mediaType: String(mediaType || 'movie'),
    title: String(title),
    stars: Number(stars ?? 0),
    note: typeof note === 'string' ? note : '',
  });
  schedulePeerStateSync();
  res.json({ ok: true, rating: saved });
});

// --- Local Hardware Bridges (Sonos Beam Gen 2 Cinema Mode + Pixel 10 Pro XL Travel Sync) ---
systemRouter.get('/hardware/status', async (_req, res) => {
  try {
    res.json(await getHardwareStatus());
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

systemRouter.post('/hardware/sonos-cinema', async (req, res) => {
  const { nightMode, speechEnhancement, auto } = req.body ?? {};
  try {
    const result = await applySonosCinemaMode({
      nightMode: nightMode !== false,
      speechEnhancement: speechEnhancement !== false,
      onlyIfAfter10pm: Boolean(auto),
    });
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

systemRouter.post('/hardware/pixel-push', async (req, res) => {
  const { itemId } = req.body ?? {};
  if (!itemId) return res.status(400).json({ error: 'Missing itemId' });
  const item = getMediaById(String(itemId));
  if (!item) return res.status(404).json({ ok: false, error: 'Item not found' });
  try {
    res.json(await pushItemToPixel(String(itemId)));
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- Clean Simplified Stack Health (Transmission + Peer Mesh) ---
systemRouter.get('/status', async (_req, res) => {
  const [prowlarrInfo, torrentStatus] = await Promise.all([
    fetchJson('http://127.0.0.1:9696/api/v1/indexer', { headers: { 'X-Api-Key': getVault().prowlarrKey } }, 3000)
      .then((arr) => ({ online: true, indexers: Array.isArray(arr) ? arr.length : 0 }))
      .catch(() => ({ online: false, indexers: 0 })),
    getTorrentClientsStatus(),
  ]);
  const platform = getPlatformDescriptor();

  res.json({
    architecture: `Radically Simplified Native Stack (2 Daemons + Transmission + ${platform.playerName} + Peer Mesh + Antigravity Neon XHigh)`,
    platform,
    mediahub: { online: true, port: Number(process.env.PORT ?? 3100) },
    prowlarr: { ...prowlarrInfo, port: 9696, url: 'http://localhost:9696/' },
    transmission: torrentStatus.transmission,
    torrentClient: {
      preferred: torrentStatus.preferred,
      activeEngine: torrentStatus.activeEngine,
    },
    peerMesh: getPeerMeshSummary(),
    iina: { installed: platform.playerInstalled },
    player: {
      name: platform.playerName,
      installed: platform.playerInstalled,
      ipcCapable: platform.playerIpcCapable,
    },
    ai: getAiCapabilitiesStatus(),
    retiredLeftoversCount: getRetiredLeftovers().length,
  });
});
