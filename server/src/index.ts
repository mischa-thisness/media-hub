import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import { ensureBuiltinPlaylists, warmEmptyBuiltinPlaylists } from './curatedLists.js';
import { createMcpRouter, hasValidAgentBearerToken, isAgentRoutePath } from './mcp.js';
import { runMediaOrganizer } from './organizer.js';
import {
  createPeerRouter,
  hasValidPeerBearerToken,
  isPeerRemoteRoutePath,
  isTailscaleHostHeader,
  pushSharedIndexesToPeers,
  startPeerMeshSyncLoop,
  syncSharedIndexesWithPeers,
} from './peerMesh.js';
import { getPlatformDescriptor } from './platform.js';
import { ensureImdbRatingsDataset } from './ratings.js';
import { catalogRouter } from './routes/catalog.js';
import { discoverRouter, hubActionRouter, resolveDownloadDir } from './routes/discover.js';
import { libraryRouter, mediaAssetRouter } from './routes/library.js';
import { systemRouter } from './routes/system.js';
import { torznabRouter } from './routes/torznab.js';
import { tvRouter } from './routes/tv.js';
import { scanAllLibraries, startLibraryWatcher } from './scanner.js';
import { cleanupTorrentIndexQuality, getTorrentIndexStats, syncTorrentIndex } from './torrentIndex.js';
import { refreshPublicTrackers } from './trackers.js';
import {
  getTvLanPort,
  hasValidTvBearerToken,
  isPrivateLanHostHeader,
  isPrivateLanOrTailnetIp,
  listPairedTvDevices,
  startTvDiscoveryBeacon,
} from './tvPairing.js';
import { getVault } from './vault.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(__dirname, '../../web/dist');
export const MEDIAHUB_VERSION = '4.6.0';

function isLocalHostname(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const normalized = hostHeader.trim().toLowerCase();
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(normalized);
}

function isAllowedOrigin(originHeader: string | undefined, hostHeader?: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]') {
      return true;
    }
    if (
      process.env.MEDIAHUB_ALLOW_PRIVATE_LAN_UI === '1' &&
      hostHeader &&
      parsed.host.toLowerCase() === hostHeader.trim().toLowerCase() &&
      (isPrivateLanHostHeader(hostHeader) || isTailscaleHostHeader(hostHeader))
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // Zero-dependency Gzip compression for JSON API payloads > 1 KB (cuts Home/Index payloads 6x–10x over LAN/Tailscale; skips SSE & media streams)
  app.use((req, res, next) => {
    const ae = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(ae) || req.path === '/api/v1/events') {
      return next();
    }
    const origJson = res.json.bind(res);
    res.json = ((body: any) => {
      if (res.headersSent || res.getHeader('Content-Encoding')) {
        return origJson(body);
      }
      const str = JSON.stringify(body);
      if (str.length < 1024) {
        return origJson(body);
      }
      const gz = zlib.gzipSync(Buffer.from(str, 'utf8'), { level: 6 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(gz.length));
      return res.send(gz);
    }) as typeof res.json;
    next();
  });

  // Clean JSON parse error handler (returns JSON-RPC -32700 on /mcp)
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && err.type === 'entity.parse.failed') {
      if (req.path === '/mcp') {
        res.setHeader('Cache-Control', 'no-store');
        res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } });
        return;
      }
      res.status(400).json({ error: 'Invalid JSON request body' });
      return;
    }
    next(err);
  });

  // Local-only CSRF / DNS-rebinding protection & security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');

    const _ra = String(req.socket?.remoteAddress || "").trim();
    const fromLoopbackSocket = _ra === "127.0.0.1" || _ra === "::1" || _ra === "::ffff:127.0.0.1";
    const localHost = fromLoopbackSocket && isLocalHostname(req.headers.host);
    const agentRoute = isAgentRoutePath(req.path);
    const authedRemoteAgent = agentRoute && hasValidAgentBearerToken(req);
    const authedPeerRoute = isPeerRemoteRoutePath(req.path) && hasValidPeerBearerToken(req);
    // Authenticated Tailscale or Private-LAN native clients (Android Pixel & Apple TV MediaHubTV)
    // using either the shared Peer-Mesh Bearer token or a PIN-paired TV device token.
    const fromPrivateNet = isPrivateLanOrTailnetIp(req.socket?.remoteAddress);
    const authedTailnetClient =
      !agentRoute &&
      isTailscaleHostHeader(req.headers.host) &&
      (hasValidPeerBearerToken(req) || hasValidTvBearerToken(req));
    const authedLanTvClient =
      !agentRoute &&
      fromPrivateNet &&
      isPrivateLanHostHeader(req.headers.host) &&
      hasValidTvBearerToken(req);
    const tvPairClaimRoute =
      req.method === 'POST' &&
      req.path === '/api/hub/tv/pair/claim' &&
      fromPrivateNet &&
      isPrivateLanHostHeader(req.headers.host);
    const tvTopShelfRoute =
      req.method === 'GET' &&
      req.path === '/api/hub/tv/topshelf' &&
      fromPrivateNet &&
      isPrivateLanHostHeader(req.headers.host) &&
      listPairedTvDevices().length > 0;
    const lanHealthProbe =
      req.method === 'GET' &&
      req.path === '/api/hub/health' &&
      (isTailscaleHostHeader(req.headers.host) || (fromPrivateNet && isPrivateLanHostHeader(req.headers.host)));
    // Opt-in dedicated headless NAS/LXC UI mode: strictly private RFC 1918 LAN / Tailnet + same-origin CSRF
    const allowPrivateLanUi =
      process.env.MEDIAHUB_ALLOW_PRIVATE_LAN_UI === '1' &&
      !agentRoute &&
      !isPeerRemoteRoutePath(req.path) &&
      fromPrivateNet &&
      (isPrivateLanHostHeader(req.headers.host) || isTailscaleHostHeader(req.headers.host));

    if (
      !localHost &&
      !authedRemoteAgent &&
      !authedPeerRoute &&
      !authedTailnetClient &&
      !authedLanTvClient &&
      !tvPairClaimRoute &&
      !tvTopShelfRoute &&
      !lanHealthProbe &&
      !allowPrivateLanUi
    ) {
      res.status(403).json({ error: 'Forbidden host header' });
      return;
    }
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, req.headers.host)) {
      res.status(403).json({ error: 'Cross-origin access to local MediaHub daemon is forbidden' });
      return;
    }
    next();
  });

  // Boot vault secrets
  getVault();

  // Health check
  app.get('/api/hub/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'mediahub',
      version: MEDIAHUB_VERSION,
      platform: getPlatformDescriptor(),
    });
  });

  // Local Torznab Bridges for Prowlarr (Open Media + User-Configured Custom Sources /torznab/custom/:id)
  app.use('/torznab', torznabRouter);

  // Peer-Mesh Library Federation, Byte-Range Stream Proxy & Two-Way CRDT Sync
  app.use('/api/hub/peer', createPeerRouter(resolveDownloadDir));

  // Apple TV / Living Room LAN Pairing & Zero-Transcode fMP4 HLS Remux Engine
  app.use('/api/hub/tv', tvRouter);

  // Unified MediaHub REST APIs (cleanly separated without duplicate mounts)
  app.use('/api/hub/discover', discoverRouter);
  app.use('/api/hub', hubActionRouter); // mounts /api/hub/home & /api/hub/download/*
  app.use('/api/hub/library', libraryRouter);
  app.use('/api/hub', mediaAssetRouter); // mounts /api/hub/file/* and /thumb/*
  app.use('/api/hub', catalogRouter); // mounts /api/hub/index/* & /api/hub/playlists/*
  app.use('/api/hub', systemRouter); // mounts /api/hub/downloads, /storage, /watchlist, /status

  // Embedded AI-Native Streamable HTTP MCP, OpenAPI 3.1, Agent Manifest & Live SSE (/mcp, /.well-known/agent.json, /openapi.json, /api/v1/*)
  app.use(createMcpRouter());

  // Explicit 404 JSON for unknown /api/* routes so they never fall through to index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Serve built MediaHub React SPA
  app.use(express.static(WEB_DIST));
  app.get(/.*/, (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });

  return app;
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const app = createApp();
  const PORT = Number(process.env.PORT ?? 3100);
  const HOST = process.env.HOST ?? '127.0.0.1';

  app.listen(PORT, HOST, () => {
    const plat = getPlatformDescriptor();
    console.log(`[MediaHub v${MEDIAHUB_VERSION}] Sovereign local server ready on http://${HOST}:${PORT} (${plat.os} · ${plat.playerName})`);

    // Secondary authenticated Private-LAN listener (:3101) + UDP/Bonjour discovery (:3102) for Apple TV (MediaHubTV)
    if (process.env.MEDIAHUB_TV_LAN !== '0' && process.env.NODE_ENV !== 'test') {
      const tvPort = getTvLanPort();
      const tvServer = app.listen(tvPort, '0.0.0.0', () => {
        startTvDiscoveryBeacon(tvPort);
        console.log(`[MediaHub v${MEDIAHUB_VERSION}] Apple TV authenticated LAN bridge ready on :${tvPort} (UDP discovery :${Number(process.env.MEDIAHUB_TV_DISCOVERY_PORT ?? 3102)})`);
      });
      tvServer.on('error', (err: any) => {
        console.warn(`[MediaHub v${MEDIAHUB_VERSION}] TV LAN listener on :${tvPort} skipped:`, err?.message || err);
      });
    }
    startLibraryWatcher();
    startPeerMeshSyncLoop();
    ensureBuiltinPlaylists();
    const hygiene = cleanupTorrentIndexQuality();
    if (hygiene.removedDuplicates + hygiene.removedSuspicious + hygiene.imdbEnriched > 0) {
      console.log(
        `[MediaHub v${MEDIAHUB_VERSION}] Index hygiene: -${hygiene.removedDuplicates} dups, -${hygiene.removedSuspicious} fake-seeder rows, +${hygiene.imdbEnriched} IMDb ratings linked.`
      );
    }
    ensureImdbRatingsDataset().catch(() => {});
    refreshPublicTrackers(false).catch(() => {});

    // Peer-Mesh-first shared index & playlist warm-up: pull from online peer before hitting upstream catalogs!
    const INDEX_REFRESH_MS = 24 * 3600_000;
    const ensureSharedTorrentIndex = async (isBoot: boolean) => {
      try {
        if (getVault().peers.length > 0) {
          const peerRes = await syncSharedIndexesWithPeers();
          if (peerRes.torrentRowsMerged > 0) {
            cleanupTorrentIndexQuality();
          }
          if (isBoot && peerRes.torrentRowsMerged > 0) {
            console.log(
              `[MediaHub v${MEDIAHUB_VERSION}] Shared torrent index hydrated from Peer Mesh (${peerRes.torrentRowsMerged} releases, ${peerRes.playlistsMerged} playlists) — skipping duplicate upstream download.`
            );
          }
        }
        const st = getTorrentIndexStats();
        const isFresh = st.total > 0 && Date.now() - st.lastSyncedAt < INDEX_REFRESH_MS;
        if (!isFresh) {
          const startedAt = Date.now();
          await syncTorrentIndex({ deep: false });
          pushSharedIndexesToPeers({ since: startedAt - 1000, includeTorrentIndex: true, includePlaylists: false }).catch(() => {});
        }
        if (isBoot) {
          const warmed = await warmEmptyBuiltinPlaylists();
          if (warmed > 0) {
            console.log(`[MediaHub v${MEDIAHUB_VERSION}] Warmed ${warmed} empty built-in curated playlists & syncing to peers.`);
            pushSharedIndexesToPeers({ includeTorrentIndex: false, includePlaylists: true }).catch(() => {});
          }
        }
      } catch {
        // non-fatal
      }
    };
    setTimeout(() => {
      ensureSharedTorrentIndex(true).catch(() => {});
    }, 1500);

    scanAllLibraries()
      .then((r) => console.log(`[MediaHub v${MEDIAHUB_VERSION}] Initial scan complete: ${r.scanned} items (${r.addedOrUpdated} enriched)`))
      .catch((e) => console.error(`[MediaHub v${MEDIAHUB_VERSION}] Scan warning:`, e.message));

    // Auto-refresh public trackers every 12 hours (checked every 6h)
    setInterval(() => {
      refreshPublicTrackers(false).catch(() => {});
    }, 6 * 3600_000);

    // Refresh local searchable torrent index once per day (only if peer hasn't already synced within 24h)
    setInterval(() => {
      ensureSharedTorrentIndex(false).catch(() => {});
    }, 6 * 3600_000);

    // Auto-organize & standardize completed downloads every 3 minutes (zero-copy APFS clone / NTFS hardlink for active seeds)
    setInterval(() => {
      runMediaOrganizer().catch(() => {});
    }, 3 * 60_000);
  });
}
