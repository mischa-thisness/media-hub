import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import {
  hasAnyAccessCredential,
  identityHasScope,
  isGameDownloadRequest,
  isLegacyPeerTokenActive,
  listAccessTokens,
  requiredClientScope,
  requiredPeerRemoteScope,
  resolveRequestIdentity,
  sha256Hex,
  verifyRequestSignature,
  type AccessIdentity,
  type AccessScope,
} from './accessTokens.js';
import { recordAudit } from './auditLog.js';
import { ensureBuiltinPlaylists, warmEmptyBuiltinPlaylists } from './curatedLists.js';
import { pruneLocalLogs } from './db.js';
import { acquireInstanceLock } from './instanceLock.js';
import {
  getPeerSurface,
  hasForwardingHeaders,
  isLocalHostHeader,
  isLocalRequest,
  markPeerSurface,
  resolveListenerPlan,
} from './locality.js';
import {
  getLocalSessionSecret,
  hasValidLocalSession,
  isLocalSessionEnforced,
  isSameListenerOrigin,
  LOCAL_SESSION_ERROR_CODE,
  localRequestNeedsSession,
} from './localSession.js';
import { createMcpRouter, hasValidAgentBearerToken, isAgentRoutePath } from './mcp.js';
import { getOrganizerIntervalMs, runMediaOrganizer } from './organizer.js';
import {
  createPeerRouter,
  isPeerRemoteRoutePath,
  isTailscaleHostHeader,
  pushSharedIndexesToPeers,
  startPeerMeshSyncLoop,
  syncSharedIndexesWithPeers,
} from './peerMesh.js';
import { getPlatformDescriptor } from './platform.js';
import {
  getOrganizerLogRetentionDays,
  getPlaybackHistoryRetentionDays,
  isBackgroundFetchEnabled,
  isTorrentIndexAutoSyncEnabled,
} from './privacy.js';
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
  ensureTvTables,
  getTvLanPort,
  isPrivateLanHostHeader,
  isPrivateLanOrTailnetIp,
  listPairedTvDevices,
  noteTvDeviceSeen,
  startTvDiscoveryBeacon,
} from './tvPairing.js';
import { getPeerListenerSettings, getVault, MEDIAHUB_DIR } from './vault.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST = path.resolve(__dirname, '../../web/dist');
export const MEDIAHUB_VERSION = '4.6.0';

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

const BODY_SHA256 = Symbol.for('mediahub.bodySha256');
const GATE_CALLER = Symbol.for('mediahub.gateCaller');

/**
 * A PIN-paired Apple TV holds its own access token (accessTokens.ts, origin `tv-pairing`, TV_TOKEN_SCOPES),
 * so it is resolved and scope-checked like every other device token. On the private-LAN TV bridge only
 * such a TV token, or the legacy shared token while it is still active (Apple TV builds from before
 * per-device TV tokens), is accepted.
 */
function isLanTvIdentity(identity: AccessIdentity | null): boolean {
  return Boolean(identity && (identity.origin === 'tv-pairing' || identity.legacy));
}

/**
 * Scope a token needs for this exact method + route; null means "no token may do this".
 * The Apple TV's own routes are mapped in requiredClientScope like every other client route, so a TV
 * credential never reaches pairing administration (pair/start, devices/:id, status) without client:admin.
 */
function requiredScopeFor(req: express.Request, peerRemoteRoute: boolean): AccessScope | null {
  if (peerRemoteRoute) return requiredPeerRemoteScope(req.method, req.path);
  return requiredClientScope(req.method, req.path);
}

/** Machine namespaces that must never be answered with the SPA shell (matched case-insensitively, like Express). */
export function isApiNamespacePath(reqPath: string): boolean {
  return /^\/(api|torznab|mcp)(\/|$)/i.test(reqPath);
}

function auditPath(req: express.Request): string {
  // Path only: query strings can carry search terms and are never logged.
  return req.path.slice(0, 300);
}

function denyScope(req: express.Request, res: express.Response, identity: AccessIdentity, needed: AccessScope | null): void {
  recordAudit({
    identity: identity.id,
    identityName: identity.name,
    identityKind: identity.kind,
    action: 'scope_denied',
    method: req.method,
    path: auditPath(req),
    status: 403,
    detail: { requiredScope: needed },
  });
  res.status(403).json({ error: 'Token scope does not allow this route', requiredScope: needed });
}

/**
 * The retro player page runs third-party EmulatorJS code. However it is reached (framed by the SPA, opened
 * directly, or under another spelling of the path that the static handler resolves to the same file), the
 * browser must give it an opaque origin so it can never act with the hub origin's authority (SEC-5).
 */
export const EMULATOR_PAGE_CSP = 'sandbox allow-scripts allow-downloads';

export function setStaticSecurityHeaders(res: { setHeader(name: string, value: string): unknown }, filePath: string): void {
  if (path.basename(filePath).toLowerCase() === 'emulator.html') {
    res.setHeader('Content-Security-Policy', EMULATOR_PAGE_CSP);
  }
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  // Access gate, CSRF / DNS-rebinding protection & security headers.
  // Runs before body parsing so unauthenticated callers cannot make the daemon parse request bodies.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');

    // Locality comes from the socket (loopback, no proxy forwarding headers), never from the Host header.
    const peerSurface = getPeerSurface(req);
    const local = isLocalRequest(req);
    // Express routes case-insensitively, so route classes are decided on the lower-cased path
    // (otherwise /API/V1/... or /API/HUB/PEER/REMOTE/... would be routed normally but classified as client API).
    const routePath = req.path.toLowerCase();
    const agentRoute = isAgentRoutePath(routePath);
    const peerRemoteRoute = isPeerRemoteRoutePath(routePath);
    const clientRoute = !peerRemoteRoute && !agentRoute;
    // Per-device / per-peer token (a PIN-paired Apple TV's included) or the reduced-scope legacy shared
    // token; null when absent or unknown.
    const identity = resolveRequestIdentity(req);

    if (peerSurface) {
      // Dedicated peer listener: nothing is ever local, a bearer token is mandatory on every request,
      // and only /api/hub/peer/remote/* is served unless the native-client API was explicitly enabled.
      if (!identity) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="MediaHub Peer Mesh"');
        res.status(401).json({ error: 'Valid Peer-Mesh Bearer token required' });
        return;
      }
      const allowedPath = peerRemoteRoute || (peerSurface.clientApi && !agentRoute);
      if (!allowedPath) {
        res.status(403).json({ error: 'Route is not available on the MediaHub peer listener' });
        return;
      }
      // The token must also carry the scope for this exact method + route.
      const needed = requiredScopeFor(req, peerRemoteRoute);
      if (!identityHasScope(identity, needed)) {
        denyScope(req, res, identity, needed);
        return;
      }
    } else if (!local) {
      // Non-local request on the main listener (a reverse proxy such as `tailscale serve` pointed at it,
      // an explicit MEDIAHUB_ALLOW_REMOTE=1 bind, or the Apple TV LAN bridge on :3101).
      // Every route requires a bearer token, except the three Apple TV LAN bootstrap routes below.
      const authedRemoteAgent = agentRoute && hasValidAgentBearerToken(req);
      // Apple TV LAN bridge: the socket itself must be a private-LAN / Tailscale address that reached the
      // daemon directly (never relayed by a reverse proxy), and a Host naming loopback is never a LAN client.
      const fromPrivateLan =
        isPrivateLanOrTailnetIp(req.socket?.remoteAddress) &&
        !hasForwardingHeaders(req.headers) &&
        isPrivateLanHostHeader(req.headers.host) &&
        !isLocalHostHeader(req.headers.host);
      const tvPairClaimRoute = req.method === 'POST' && routePath === '/api/hub/tv/pair/claim' && fromPrivateLan;
      const tvTopShelfRoute =
        req.method === 'GET' &&
        routePath === '/api/hub/tv/topshelf' &&
        fromPrivateLan &&
        listPairedTvDevices().length > 0;
      // The unauthenticated health probe exists only for direct private-LAN callers (Apple TV discovery);
      // a tailnet Host header alone no longer grants it.
      const lanHealthProbe = req.method === 'GET' && routePath === '/api/hub/health' && fromPrivateLan;
      if (!authedRemoteAgent && !tvPairClaimRoute && !tvTopShelfRoute && !lanHealthProbe) {
        // Peer API with a peer-scoped token, or the non-agent client API with a client-scoped token:
        // over tailnet-only .ts.net HTTPS (the Android app's device token, a paired Apple TV), or on the
        // private-LAN TV bridge for a credential that bridge accepts.
        const tailnetClientRoute = clientRoute && isTailscaleHostHeader(req.headers.host);
        const lanTvClientRoute = clientRoute && fromPrivateLan && isLanTvIdentity(identity);
        if (!identity || (!peerRemoteRoute && !tailnetClientRoute && !lanTvClientRoute)) {
          res.status(403).json({ error: 'Forbidden: non-local request without valid credentials' });
          return;
        }
        const needed = requiredScopeFor(req, peerRemoteRoute);
        if (!identityHasScope(identity, needed)) {
          denyScope(req, res, identity, needed);
          return;
        }
      }
    } else if (peerRemoteRoute && identity) {
      // A local caller presenting a token on the peer API is held to that token's scopes as well
      // (a missing or unknown token is answered with 401 by the route itself).
      const needed = requiredPeerRemoteScope(req.method, req.path);
      if (!identityHasScope(identity, needed)) {
        denyScope(req, res, identity, needed);
        return;
      }
    }
    (req as any)[GATE_CALLER] = identity;
    if (identity?.origin === 'tv-pairing' && !local) noteTvDeviceSeen(identity.id, req.socket?.remoteAddress);

    // Audit trail: which identity made each state-changing token-authenticated request.
    if (identity && (!local || peerRemoteRoute) && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const caller = identity;
      const method = req.method;
      const pathOnly = auditPath(req);
      res.on('finish', () => {
        recordAudit({
          identity: caller.id,
          identityName: caller.name,
          identityKind: caller.kind,
          action: 'request',
          method,
          path: pathOnly,
          status: res.statusCode,
        });
      });
    }
    const origin = req.headers.origin;
    // Local browser requests must come from this listener's own origin (SEC-10): a web app on another
    // localhost port is a different site as far as the hub is concerned. Remote clients keep the loopback rule
    // (the Android loopback proxy passes its own http://127.0.0.1:<port> origin on).
    const originOk = local ? isSameListenerOrigin(origin ?? '', req.socket?.localPort) : isAllowedOrigin(origin);
    if (origin && !originOk) {
      res.status(403).json({ error: 'Cross-origin access to local MediaHub daemon is forbidden' });
      return;
    }

    // Local session secret (SEC-10): loopback alone does not prove the caller is the hub owner's UI, so
    // state-changing client-API requests (and side-effect GETs) need X-MediaHub-Session, unless they carry
    // a valid access token with the scope for the route.
    if (local && clientRoute && isLocalSessionEnforced()) {
      const qIdx = req.url.indexOf('?');
      const rawQuery = qIdx >= 0 ? req.url.slice(qIdx + 1) : '';
      if (localRequestNeedsSession(req.method, req.path, rawQuery)) {
        const tokenOk = identityHasScope(identity, requiredClientScope(req.method, req.path));
        if (!tokenOk && !hasValidLocalSession(req)) {
          res.status(401).json({
            error:
              'MediaHub local session required: this request must come from the MediaHub app or a browser opened ' +
              'with "npm run tokens -- session-url".',
            code: LOCAL_SESSION_ERROR_CODE,
          });
          return;
        }
      }
    }
    next();
  });

  app.use(
    express.json({
      limit: '2mb',
      // Hash of the body exactly as received, for request-signature verification below.
      verify: (req, _res, buf) => {
        (req as any)[BODY_SHA256] = sha256Hex(buf);
      },
    })
  );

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

  // Token-authenticated requests: replay protection and body-dependent scope checks (needs the parsed body).
  app.use((req, res, next) => {
    // The caller the access gate authenticated: a per-device / per-peer token, or a paired Apple TV token.
    const identity = ((req as any)[GATE_CALLER] as AccessIdentity | null | undefined) ?? resolveRequestIdentity(req);
    const peerRemoteRoute = isPeerRemoteRoutePath(req.path.toLowerCase());
    if (!identity || (isLocalRequest(req) && !peerRemoteRoute)) return next();

    // A signed request must verify (fresh timestamp, unused nonce, HMAC over method + path + body).
    // Tokens issued to upgraded hubs require a signature on every state-changing peer call.
    const mutating = req.method !== 'GET' && req.method !== 'HEAD';
    const sig = verifyRequestSignature({
      req,
      identity,
      pathWithQuery: req.originalUrl,
      bodySha256: (req as any)[BODY_SHA256],
      required: identity.requireSignature && mutating && peerRemoteRoute,
    });
    if (!sig.ok) {
      recordAudit({
        identity: identity.id,
        identityName: identity.name,
        identityKind: identity.kind,
        action: 'signature_rejected',
        method: req.method,
        path: auditPath(req),
        status: 401,
        detail: { reason: sig.error },
      });
      res.status(401).json({ error: sig.error });
      return;
    }

    // Remote clients may queue downloads, but never into the games library without the admin scope.
    if (!peerRemoteRoute && isGameDownloadRequest(req.method, req.path, req.body) && !identityHasScope(identity, 'client:admin')) {
      denyScope(req, res, identity, 'client:admin');
      return;
    }
    next();
  });

  // Boot vault secrets
  getVault();
  // Local session secret (<data dir>/session.key) that the shells hand to the SPA (SEC-10).
  getLocalSessionSecret();
  // Paired Apple TV table; moves TVs paired before per-device TV tokens into the access-token store.
  ensureTvTables();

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

  // Unknown API paths get a JSON 404 instead of falling through to the SPA's index.html, which would read
  // as a 200 success to apiFetch, agents and scripts and hide typos or removed endpoints.
  app.use(function apiNotFound(req, res, next) {
    if (!isApiNamespacePath(req.path)) return next();
    res.status(404).json({ error: 'Unknown API route', method: req.method, path: req.path.slice(0, 300) });
  });

  // Serve built MediaHub React SPA
  app.use(express.static(WEB_DIST, { setHeaders: setStaticSecurityHeaders }));
  app.get(/.*/, (_req, res) => {
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });

  return app;
}

/**
 * Request handler for the dedicated peer listener. Requests entering through it are never treated as
 * local: the access gate in createApp() demands a Peer-Mesh bearer token and serves only
 * /api/hub/peer/remote/* (plus the non-agent client API when `clientApi` is enabled).
 */
export function createPeerListenerHandler(
  app: http.RequestListener,
  opts: { clientApi?: boolean } = {}
): http.RequestListener {
  const info = { clientApi: Boolean(opts.clientApi) };
  return (req, res) => {
    markPeerSurface(req, info);
    app(req, res);
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

/**
 * Everything that changes shared state on a timer or at boot: the library watcher, Peer-Mesh sync,
 * index hygiene, IMDb import, tracker and torrent-index refresh, the initial scan and the media organizer.
 * Runs only once the main listener is bound, in the process that holds the single-instance lock.
 */
function startBackgroundJobs(): void {
  startLibraryWatcher();
  startPeerMeshSyncLoop();
  ensureBuiltinPlaylists();
  const hygiene = cleanupTorrentIndexQuality();
  if (hygiene.removedDuplicates + hygiene.removedSuspicious + hygiene.imdbEnriched > 0) {
    console.log(
      `[MediaHub v${MEDIAHUB_VERSION}] Index hygiene: -${hygiene.removedDuplicates} dups, -${hygiene.removedSuspicious} fake-seeder rows, +${hygiene.imdbEnriched} IMDb ratings linked.`
    );
  }
  // SEC-23: automatic third-party fetches honour the privacy switches (privacy.ts), re-checked on every tick.
  if (isBackgroundFetchEnabled()) {
    ensureImdbRatingsDataset().catch(() => {});
    refreshPublicTrackers(false).catch(() => {});
  } else {
    console.log(`[MediaHub v${MEDIAHUB_VERSION}] Background fetches disabled (MEDIAHUB_BACKGROUND_FETCH / backgroundFetch).`);
  }
  const pruneLogs = () => {
    const pruned = pruneLocalLogs({
      organizerLogDays: getOrganizerLogRetentionDays(),
      historyDays: getPlaybackHistoryRetentionDays(),
    });
    if (pruned.organizerLog + pruned.playbackHistory > 0) {
      console.log(
        `[MediaHub v${MEDIAHUB_VERSION}] Retention: pruned ${pruned.organizerLog} organizer log and ${pruned.playbackHistory} watch history rows.`
      );
    }
  };
  pruneLogs();
  setInterval(pruneLogs, 24 * 3600_000);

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
      // Public torrent sites are contacted automatically only when the user opted in (SEC-23).
      if (!isFresh && isTorrentIndexAutoSyncEnabled()) {
        const startedAt = Date.now();
        await syncTorrentIndex({ deep: false });
        pushSharedIndexesToPeers({ since: startedAt - 1000, includeTorrentIndex: true, includePlaylists: false }).catch(() => {});
      }
      if (isBoot && isBackgroundFetchEnabled()) {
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
    if (isBackgroundFetchEnabled()) refreshPublicTrackers(false).catch(() => {});
  }, 6 * 3600_000);

  // Refresh local searchable torrent index once per day (only if peer hasn't already synced within 24h)
  setInterval(() => {
    ensureSharedTorrentIndex(false).catch(() => {});
  }, 6 * 3600_000);

  // Auto-organize & standardize completed downloads every 3 minutes (zero-copy APFS clone / NTFS hardlink for active seeds).
  // MEDIAHUB_ORGANIZER_INTERVAL_MIN changes the interval; 0/off disables the timer.
  const organizerIntervalMs = getOrganizerIntervalMs();
  if (organizerIntervalMs) {
    setInterval(() => {
      runMediaOrganizer().catch((e) => console.warn(`[MediaHub] Organizer run failed: ${e?.message || e}`));
    }, organizerIntervalMs);
  } else {
    console.log(`[MediaHub v${MEDIAHUB_VERSION}] Automatic organizer disabled (MEDIAHUB_ORGANIZER_INTERVAL_MIN=0).`);
  }
}

async function startDaemon(): Promise<void> {
  // Decide the bind addresses before anything touches the vault: a non-loopback HOST is refused
  // unless MEDIAHUB_ALLOW_REMOTE=1 is set explicitly.
  const listenPlan = resolveListenerPlan(process.env, getPeerListenerSettings());
  for (const warning of listenPlan.warnings) {
    console.warn(`[MediaHub v${MEDIAHUB_VERSION}] ${warning}`);
  }
  if (listenPlan.fatal) {
    console.error(`[MediaHub v${MEDIAHUB_VERSION}] ${listenPlan.fatal}`);
    process.exit(1);
  }

  // Single-instance lock on the data directory, taken before createApp() opens the vault and before any
  // background job can touch the database or media folders. A second daemon (GUI fallback racing the
  // scheduled task, a manual `npm start` next to the LaunchAgent) exits here without changing anything.
  try {
    const lock = await acquireInstanceLock(MEDIAHUB_DIR);
    if (!lock) {
      console.error(
        `[MediaHub v${MEDIAHUB_VERSION}] Another MediaHub daemon is already running for data directory ${MEDIAHUB_DIR}; exiting.`
      );
      process.exit(1);
    }
  } catch (e: any) {
    // Never refuse to start over a lock-endpoint problem; the listen error handler below still stops a
    // duplicate on the same port.
    console.warn(`[MediaHub v${MEDIAHUB_VERSION}] Single-instance lock unavailable (${e?.code ?? e?.message ?? e}); continuing without it.`);
  }

  const app = createApp();
  const PORT = listenPlan.main.port;
  const HOST = listenPlan.main.host;

  // Dedicated peer listener: bearer token mandatory, /api/hub/peer/remote/* only (see createPeerListenerHandler).
  // Point the Tailscale front end (:8446) at this port instead of the main listener.
  const issuedTokens = listAccessTokens().filter((t) => !t.disabled);
  if (isLegacyPeerTokenActive()) {
    console.warn(
      `[MediaHub v${MEDIAHUB_VERSION}] The shared peerToken is deprecated: it is accepted with reduced scopes only ` +
        `(no storage delete, settings, organizer or unattended removals). Issue one token per peer and device with ` +
        `"npm run tokens -- issue" and then remove peerToken from secrets.json (${issuedTokens.length} per-device token(s) configured).`
    );
  }
  if (!isLocalSessionEnforced()) {
    console.warn(
      `[MediaHub v${MEDIAHUB_VERSION}] MEDIAHUB_LOCAL_SESSION=off: local state-changing requests are accepted without ` +
        'the X-MediaHub-Session secret. Any local process or OS user can then trigger downloads, removals and clean-ups.'
    );
  }
  if (listenPlan.peer && hasAnyAccessCredential()) {
    const peerPlan = listenPlan.peer;
    const peerServer = http.createServer(createPeerListenerHandler(app, { clientApi: peerPlan.clientApi }));
    peerServer.on('error', (err: NodeJS.ErrnoException) => {
      console.error(
        `[MediaHub v${MEDIAHUB_VERSION}] Peer listener failed on ${peerPlan.host}:${peerPlan.port} (${err.code ?? err.message}). ` +
          'Peer Mesh stays reachable only through the main listener until this is fixed (set MEDIAHUB_PEER_PORT to a free port).'
      );
    });
    peerServer.listen(peerPlan.port, peerPlan.host, () => {
      console.log(
        `[MediaHub v${MEDIAHUB_VERSION}] Peer listener ready on http://${peerPlan.host}:${peerPlan.port} ` +
          `(bearer token required; ${peerPlan.clientApi ? 'peer API + native-client API' : 'peer API only'})`
      );
    });
  }

  // Not app.listen(PORT, HOST, cb): Express 5 registers that callback as the 'error' handler too, so a
  // failed bind (EADDRINUSE) would still log "ready" and start every background job in a headless duplicate.
  const server = http.createServer(app);
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (server.listening) {
      console.error(`[MediaHub v${MEDIAHUB_VERSION}] Main listener error: ${err.code ?? err.message}`);
      return;
    }
    console.error(
      `[MediaHub v${MEDIAHUB_VERSION}] Main listener failed on ${HOST}:${PORT} (${err.code ?? err.message}); ` +
        'no background jobs were started. Is another MediaHub daemon or program using this port? Set PORT to change it.'
    );
    process.exit(1);
  });
  server.once('listening', () => {
    const plat = getPlatformDescriptor();
    console.log(`[MediaHub v${MEDIAHUB_VERSION}] Sovereign local server ready on http://${HOST}:${PORT} (${plat.os} · ${plat.playerName})`);

    // Secondary authenticated Private-LAN listener (:3101) + UDP/Bonjour discovery (:3102) for Apple TV (MediaHubTV).
    // Part of the listener plan (SEC-1): off unless MEDIAHUB_TV_LAN=1 or "tvLan": true. Same pattern as the
    // main listener (not app.listen with a callback): the discovery beacon starts only once the port is
    // really bound, and a busy port just skips the TV bridge.
    const tvPlan = listenPlan.tv;
    if (tvPlan && process.env.NODE_ENV !== 'test') {
      const tvServer = http.createServer(app);
      tvServer.on('error', (err: NodeJS.ErrnoException) => {
        console.warn(`[MediaHub v${MEDIAHUB_VERSION}] TV LAN listener on ${tvPlan.host}:${tvPlan.port} skipped:`, err?.message || err);
      });
      tvServer.once('listening', () => {
        startTvDiscoveryBeacon(tvPlan.port);
        console.log(
          `[MediaHub v${MEDIAHUB_VERSION}] Apple TV authenticated LAN bridge ready on ${tvPlan.host}:${tvPlan.port} ` +
            `(private-LAN sockets only; UDP discovery :${Number(process.env.MEDIAHUB_TV_DISCOVERY_PORT ?? 3102)})`
        );
      });
      tvServer.listen(tvPlan.port, tvPlan.host);
    } else if (!tvPlan) {
      console.log(
        `[MediaHub v${MEDIAHUB_VERSION}] Apple TV LAN bridge is off. Set MEDIAHUB_TV_LAN=1 (or "tvLan": true in secrets.json) ` +
          `to serve paired Apple TVs on the home LAN (:${getTvLanPort()}).`
      );
    }
    startBackgroundJobs();
  });
  server.listen(PORT, HOST);
}

if (isEntrypoint) {
  startDaemon().catch((e) => {
    console.error(`[MediaHub v${MEDIAHUB_VERSION}] Startup failed:`, e);
    process.exit(1);
  });
}
