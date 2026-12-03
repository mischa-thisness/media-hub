import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { withLocalSession } from './localSessionHeader.js';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-fed-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
const TRASH_DIR = path.join(TEST_ROOT, 'trash');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Movies'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'TV'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Legacy'), { recursive: true });
fs.mkdirSync(path.join(DOWNLOADS_DIR, 'tor', 'comp'), { recursive: true });
fs.mkdirSync(TRASH_DIR, { recursive: true });

const PEER_TOKEN = 'test-peer-token-0123456789abcdef0123456789abcdef';

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_TRASH_DIR = TRASH_DIR;
process.env.MEDIAHUB_PEER_TOKEN = PEER_TOKEN;
process.env.MEDIAHUB_NODE_NAME = 'test-node';
process.env.MEDIAHUB_NODE_LABEL = 'Test Node';
process.env.NODE_ENV = 'test';

function rawReq(opts: {
  port: number;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const hdrs: Record<string, string | number> = withLocalSession({ ...(opts.headers || {}) });
    if (opts.body !== undefined && !('Content-Length' in hdrs)) {
      hdrs['Content-Length'] = Buffer.byteLength(opts.body, 'utf8');
    }
    const req = http.request(
      { host: '127.0.0.1', port: opts.port, method: opts.method || 'GET', path: opts.reqPath, headers: hdrs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('MediaHub Transmission-Only, Watched-Archive & Peer-Mesh Removal Suite', () => {
  let dbMod: typeof import('../db.js');
  let vaultMod: typeof import('../vault.js');
  let torrentMod: typeof import('../torrentClient.js');
  let peerMod: typeof import('../peerMesh.js');
  let scannerMod: typeof import('../scanner.js');
  let indexMod: typeof import('../index.js');

  let mainServer: http.Server;
  let mainPort = 0;

  let mockTransServer: http.Server;
  let mockTransPort = 0;
  let transAddedMagnets: string[] = [];
  let transActions: string[] = [];
  let mockTorrents: any[] = [];

  let mockPeerServer: http.Server;
  let mockPeerPort = 0;
  let mockPeerRemoveCalls: any[] = [];
  let mockPeerForgetCalls: any[] = [];
  let mockPeerCatalogItems: any[] = [];
  let mockPeerPlaybackCalls: Array<{ path: string; body: any }> = [];
  let mockPeerIsLegacy = false;
  let mockCatalogRequests: Array<{ ifNoneMatch: string; status: number }> = [];
  let mockSyncStatus = 200;

  before(async () => {
    mockTorrents = [
      {
        id: 7,
        name: 'Sample.Movie.TR.2026',
        status: 4,
        percentDone: 0.5,
        rateDownload: 1024,
        rateUpload: 128,
        eta: 60,
        totalSize: 5000000,
        leftUntilDone: 2500000,
        downloadDir: DOWNLOADS_DIR,
        uploadRatio: 0.1,
        peersConnected: 5,
        errorString: '',
        addedDate: 2000,
        files: [{ name: 'tr_dl.mkv', length: 5000000 }],
      },
    ];

    // 1. Spin up mock Transmission RPC server
    mockTransServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        if (parsed.method === 'session-stats') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: 'success', arguments: { downloadSpeed: 1024, uploadSpeed: 512, activeTorrentCount: mockTorrents.length } }));
          return;
        }
        if (parsed.method === 'session-get') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: 'success', arguments: { seedRatioLimited: true, seedRatioLimit: 1.5 } }));
          return;
        }
        if (parsed.method === 'torrent-get') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: 'success', arguments: { torrents: mockTorrents } }));
          return;
        }
        if (parsed.method === 'torrent-add') {
          transAddedMagnets.push(String(parsed.arguments?.filename || ''));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: 'success' }));
          return;
        }
        transActions.push(`${parsed.method}:${JSON.stringify(parsed.arguments?.ids)}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'success' }));
      });
    });
    await new Promise<void>((resolve) =>
      mockTransServer.listen(0, '127.0.0.1', () => {
        mockTransPort = (mockTransServer.address() as any).port;
        resolve();
      })
    );

    // 2. Spin up mock Peer Node server (simulating MacBook Pro peer for bidirectional removal tests)
    mockPeerServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        // Query strings (catalog paging) are ignored, like a hub that predates paging.
        const u = (req.url || '').split('?')[0];
        const auth = String(req.headers.authorization || '');
        if (auth !== `Bearer ${PEER_TOKEN}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        if (u === '/api/hub/peer/remote/catalog') {
          // Behaves like a current hub: ETag on the catalog, 304 when the requester already has it.
          const etag = `"mock-${crypto.createHash('sha1').update(JSON.stringify(mockPeerCatalogItems)).digest('hex')}"`;
          const ifNoneMatch = String(req.headers['if-none-match'] || '');
          if (ifNoneMatch === etag) {
            mockCatalogRequests.push({ ifNoneMatch, status: 304 });
            res.writeHead(304, { ETag: etag });
            res.end();
            return;
          }
          mockCatalogRequests.push({ ifNoneMatch, status: 200 });
          res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag });
          res.end(
            JSON.stringify({
              ok: true,
              nodeName: 'remote-mac',
              nodeLabel: 'MacBook Pro',
              os: 'darwin',
              version: '4.2.0',
              diskAvailBytes: 1234567890,
              items: mockPeerCatalogItems,
            })
          );
          return;
        }
        if (u === '/api/hub/peer/remote/forget-archived') {
          const parsed = body ? JSON.parse(body) : {};
          mockPeerForgetCalls.push(parsed);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, nodeName: 'remote-mac', nodeLabel: 'MacBook Pro', forgotten: 1, keptPlayable: 0 }));
          return;
        }
        if (u === '/api/hub/peer/remote/remove-files') {
          const parsed = body ? JSON.parse(body) : {};
          mockPeerRemoveCalls.push(parsed);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              found: true,
              nodeName: 'remote-mac',
              nodeLabel: 'MacBook Pro',
              trashedPaths: ['/Users/youruser/Media/Movies/RemoteFilm (2026)/RemoteFilm (2026).mkv'],
              trashedTorrents: [],
              freedBytes: 4200000000,
              archivedCount: parsed.keepWatched !== false ? 1 : 0,
              removedCount: parsed.keepWatched === false ? 1 : 0,
            })
          );
          return;
        }
        if (u === '/api/hub/peer/remote/sync' && mockSyncStatus !== 200) {
          res.writeHead(mockSyncStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'refused' }));
          return;
        }
        if (u === '/api/hub/peer/remote/playback' || u === '/api/hub/peer/remote/sync') {
          mockPeerPlaybackCalls.push({ path: u, body: body ? JSON.parse(body) : {} });
          if (u === '/api/hub/peer/remote/playback' && mockPeerIsLegacy) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Not found' }));
            return;
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) =>
      mockPeerServer.listen(0, '127.0.0.1', () => {
        mockPeerPort = (mockPeerServer.address() as any).port;
        resolve();
      })
    );

    process.env.TRANSMISSION_RPC_URL = `http://127.0.0.1:${mockTransPort}/transmission/rpc`;

    dbMod = await import('../db.js');
    vaultMod = await import('../vault.js');
    torrentMod = await import('../torrentClient.js');
    peerMod = await import('../peerMesh.js');
    scannerMod = await import('../scanner.js');
    indexMod = await import('../index.js');

    const app = indexMod.createApp();
    mainServer = http.createServer(app);
    await new Promise<void>((resolve) =>
      mainServer.listen(0, '127.0.0.1', () => {
        mainPort = (mainServer.address() as any).port;
        resolve();
      })
    );

    process.env.MEDIAHUB_PEERS = JSON.stringify([
      { name: 'self-peer', label: 'Self Loopback', url: `http://127.0.0.1:${mainPort}` },
      { name: 'remote-mac', label: 'MacBook Pro', url: `http://127.0.0.1:${mockPeerPort}` },
    ]);
    process.env.PORT = String(mainPort);
    vaultMod.resetVaultCache();
  });

  after(async () => {
    for (const s of [mainServer, mockTransServer, mockPeerServer]) {
      if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('uses Transmission exclusively (zero qBittorrent), routes controls, and tracks active torrent files', async () => {
    const statusRes = await rawReq({ port: mainPort, reqPath: '/api/hub/status' });
    assert.equal(statusRes.status, 200);
    const st = JSON.parse(statusRes.body);
    assert.equal(st.transmission.online, true);
    assert.equal('qbittorrent' in st, false);
    assert.equal(st.torrentClient.preferred, 'transmission');

    const dlRes = await rawReq({ port: mainPort, reqPath: '/api/hub/downloads' });
    assert.equal(dlRes.status, 200);
    const parsed = JSON.parse(dlRes.body);
    assert.equal(parsed.engines.transmission.online, true);
    assert.equal('qbittorrent' in parsed.engines, false);
    assert.equal(parsed.torrents.length, 1);
    assert.equal(parsed.downloadSpeed, 1024);

    // Pause Transmission torrent (tr:7)
    const p1 = await rawReq({ port: mainPort, method: 'POST', reqPath: '/api/hub/downloads/tr%3A7/pause' });
    assert.equal(p1.status, 200);
    assert.ok(transActions.some((a) => a.startsWith('torrent-stop:[7]')));

    // Queue a magnet in Transmission
    const tRes = await torrentMod.queueTorrent({
      magnetUrl: 'magnet:?xt=urn:btih:fedcba9876543210fedcba9876543210fedcba98&dn=TestMovie2',
      downloadDir: DOWNLOADS_DIR,
    });
    assert.equal(tRes.engine, 'transmission');
    assert.equal(transAddedMagnets.length, 1);

    // Active file protection tracks Transmission downloads
    const active = await torrentMod.getActiveTorrentFiles();
    assert.equal(active.downloading.has(path.resolve(path.join(DOWNLOADS_DIR, 'tr_dl.mkv'))), true);
  });

  it('enforces Peer-Mesh Bearer auth, isolates adult items, streams byte-ranges & subtitles via proxy, and CRDT-syncs progress', async () => {
    const db = dbMod.getDb();
    const moviePath = path.join(MEDIA_DIR, 'Movies', 'PeerFilm (2026).mkv');
    const subPath = path.join(MEDIA_DIR, 'Movies', 'PeerFilm (2026).en.srt');
    const adultPath = path.join(MEDIA_DIR, 'Legacy', 'BlockedClip.mp4');
    fs.writeFileSync(moviePath, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
    fs.writeFileSync(subPath, '1\n00:00:01,000 --> 00:00:03,000\nHello Peer Mesh!\n');
    fs.writeFileSync(adultPath, 'SECRET-ADULT-BYTES');

    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, subtitles_json, added_at)
       VALUES ('mov_peer_1', 'movie', 'Peer Film', 'peer film', '2026', 998877, ?, 36, 7200, ?, 1000)`
    ).run(moviePath, JSON.stringify([{ label: 'EN', path: subPath }]));

    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, file_path, added_at)
       VALUES ('adult_peer_1', 'adult', 'Private Clip', 'private clip', ?, 1001)`
    ).run(adultPath);

    // 1. Tailscale remote Host rejected without Bearer token on /api/hub/peer/remote/*
    const unauth = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/remote/catalog',
      headers: { Host: 'desk-pc.example.ts.net:8446' },
    });
    assert.equal(unauth.status, 403);

    // 1b. The Host header is not an authentication signal: a caller relayed by the tailnet front end
    // (loopback socket + X-Forwarded-For) claiming Host: localhost is still remote and needs the token.
    const spoofedLocal = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/remote/catalog',
      headers: { Host: `localhost:${mainPort}`, 'X-Forwarded-For': '100.64.0.9' },
    });
    assert.equal(spoofedLocal.status, 403);
    const spoofedLocalApi = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/downloads',
      headers: { Host: 'localhost', 'X-Forwarded-For': '100.64.0.9', 'Tailscale-User-Login': 'someone@example.com' },
    });
    assert.equal(spoofedLocalApi.status, 403);

    // 2. Tailscale Host ACCEPTED on /api/hub/peer/remote/catalog with valid Bearer token, and excludes adult!
    const authed = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/remote/catalog',
      headers: {
        Host: 'desk-pc.example.ts.net:8446',
        'X-Forwarded-For': '100.64.0.9',
        Authorization: `Bearer ${PEER_TOKEN}`,
      },
    });
    assert.equal(authed.status, 200);
    const cat = JSON.parse(authed.body);
    assert.equal(cat.items.some((x: any) => x.id === 'mov_peer_1'), true);
    assert.equal(cat.items.some((x: any) => x.id === 'adult_peer_1'), false);

    // 3. Legacy adult row is strictly hidden (404) even with valid peer token!
    const adultStream = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/remote/file/adult_peer_1',
      headers: { Authorization: `Bearer ${PEER_TOKEN}` },
    });
    assert.equal(adultStream.status, 404);

    // 4. Local zero-token stream proxy forwards 206 Byte-Ranges & MKV MIME cleanly
    const streamRes = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/stream/self-peer/mov_peer_1',
      headers: { Range: 'bytes=5-14' },
    });
    assert.equal(streamRes.status, 206);
    assert.equal(streamRes.headers['content-type'], 'video/x-matroska');
    assert.equal(streamRes.body, 'FGHIJKLMNO');

    // 5. Local subtitle proxy streams sidecar .srt cleanly
    const subRes = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/sub/self-peer/mov_peer_1/0',
    });
    assert.equal(subRes.status, 200);
    assert.match(subRes.body, /Hello Peer Mesh!/);

    // 6. CRDT two-way sync merges newer watch progress onto local movie by canonical tmdb_id
    const newerTs = Date.now() + 5000;
    const syncRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/sync',
      headers: {
        Authorization: `Bearer ${PEER_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        nodeName: 'remote-mac',
        playback: [
          {
            canonicalKey: 'tmdb:movie:998877',
            positionSec: 1845,
            durationSec: 7200,
            completed: false,
            playCount: 1,
            lastPlayedAt: newerTs,
          },
        ],
        watchlist: [
          { key: 'movie:555', mediaType: 'movie', title: 'Synced Watchlist Pick', year: '2026', addedAt: newerTs },
        ],
        ratings: [
          { key: 'movie:998877', mediaType: 'movie', title: 'Peer Film', stars: 5, note: 'Great', updatedAt: newerTs },
        ],
      }),
    });
    assert.equal(syncRes.status, 200);
    const updatedMovie = dbMod.getMediaById('mov_peer_1');
    assert.equal(updatedMovie?.positionSec, 1845);
    assert.equal(dbMod.listWatchlist().some((w) => w.key === 'movie:555'), true);
    assert.equal(dbMod.getUserRating('movie:998877')?.stars, 5);
  });

  it('removes local movie files, sidecar subs, empty folder & seeding torrent while keeping item as Watched in Library across rescans', async () => {
    const db = dbMod.getDb();
    const movDir = path.join(MEDIA_DIR, 'Movies', 'Finished Film (2026)');
    fs.mkdirSync(movDir, { recursive: true });
    const movPath = path.join(movDir, 'Finished Film (2026) [1080p].mkv');
    const subPath = path.join(movDir, 'Finished Film (2026) [1080p].en.srt');
    const seedPath = path.join(DOWNLOADS_DIR, 'tor', 'Finished.Film.2026.mkv');
    fs.writeFileSync(movPath, 'VIDEO-PAYLOAD-BYTES-1234567890');
    fs.writeFileSync(subPath, '1\n00:00:01,000 --> 00:00:02,000\nSub\n');
    // Link/copy seed so Transmission detachment detects exact path/inode
    fs.linkSync(movPath, seedPath);

    mockTorrents.push({
      id: 42,
      name: 'Finished.Film.2026',
      status: 6,
      percentDone: 1,
      downloadDir: path.join(DOWNLOADS_DIR, 'tor'),
      files: [{ name: 'Finished.Film.2026.mkv', length: 30 }],
    });

    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, subtitles_json, added_at, enriched)
       VALUES ('mov_fin_1', 'movie', 'Finished Film', 'finished film', '2026', 112233, ?, 30, 5400, ?, 1000, 1)`
    ).run(movPath, JSON.stringify([{ label: 'en', path: subPath }]));

    const remRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/library/remove-files',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: 'mov_fin_1', keepWatched: true, markWatched: true, scope: 'local' }),
    });
    assert.equal(remRes.status, 200);
    const body = JSON.parse(remRes.body);
    assert.equal(body.ok, true);
    assert.equal(body.keepWatched, true);

    // Media file, subtitle, empty movie folder, and seed file must all be moved to trash!
    assert.equal(fs.existsSync(movPath), false);
    assert.equal(fs.existsSync(subPath), false);
    assert.equal(fs.existsSync(movDir), false);
    assert.equal(fs.existsSync(seedPath), false);
    assert.ok(transActions.some((a) => a.startsWith('torrent-remove:[42]')));

    // Item MUST remain in Library DB as Watched & Archived (filesRemoved: true)
    const archived = dbMod.getMediaById('mov_fin_1');
    assert.ok(archived);
    assert.equal(archived.filesRemoved, true);
    assert.equal(archived.completed, true);
    assert.equal(archived.progressPct, 100);
    assert.equal(archived.sizeBytes, 0);
    assert.equal(archived.filePath, 'archived://tmdb:movie:112233');

    // Scanner MUST NOT prune archived watched items!
    await scannerMod.scanAllLibraries();
    const afterScan = dbMod.getMediaById('mov_fin_1');
    assert.ok(afterScan);
    assert.equal(afterScan.filesRemoved, true);
    assert.equal(afterScan.completed, true);

    // Streaming archived file returns 404
    const fileRes = await rawReq({ port: mainPort, reqPath: '/api/hub/file/mov_fin_1' });
    assert.equal(fileRes.status, 404);

    // Re-hydrating a newly re-downloaded file merges watched state seamlessly without duplicates!
    const newPath = path.join(MEDIA_DIR, 'Movies', 'Finished Film (2026) [4K].mkv');
    fs.writeFileSync(newPath, 'NEW-4K-BYTES');
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at, enriched)
       VALUES ('mov_fin_re', 'movie', 'Finished Film', 'finished film', '2026', 112233, ?, 12, 5400, ?, 1)`
    ).run(newPath, Date.now());
    const didRehydrate = dbMod.rehydrateArchivedItemIfPresent({
      newItemId: 'mov_fin_re',
      canonicalKey: 'tmdb:movie:112233',
      category: 'movie',
      fileMtimeMs: Date.now(),
    });
    assert.equal(didRehydrate, true);
    assert.equal(dbMod.getMediaById('mov_fin_1'), null);
    const rehydrated = dbMod.getMediaById('mov_fin_re');
    assert.ok(rehydrated);
    assert.equal(rehydrated.filesRemoved, false);
    assert.equal(rehydrated.completed, true);
  });

  it('also trashes the seed copy inside Media/Movies/<Release> when files are removed (COR-4)', async () => {
    const db = dbMod.getDb();
    const movDir = path.join(MEDIA_DIR, 'Movies', 'Linked Film (2026)');
    const releaseDir = path.join(MEDIA_DIR, 'Movies', 'Linked.Film.2026.1080p');
    fs.mkdirSync(movDir, { recursive: true });
    fs.mkdirSync(releaseDir, { recursive: true });
    const movPath = path.join(movDir, 'Linked Film (2026) [1080p].mkv');
    const seedPath = path.join(releaseDir, 'Linked.Film.2026.1080p.mkv');
    const seedNfo = path.join(releaseDir, 'Linked.Film.2026.1080p.nfo');
    fs.writeFileSync(movPath, 'LINKED-VIDEO-BYTES-0987654321');
    fs.linkSync(movPath, seedPath);
    fs.writeFileSync(seedNfo, 'release info');
    mockTorrents.push({
      id: 44,
      name: 'Linked.Film.2026.1080p',
      status: 6,
      percentDone: 1,
      downloadDir: path.join(MEDIA_DIR, 'Movies'),
      files: [
        { name: 'Linked.Film.2026.1080p/Linked.Film.2026.1080p.mkv', length: 29 },
        { name: 'Linked.Film.2026.1080p/Linked.Film.2026.1080p.nfo', length: 12 },
      ],
    });
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at, enriched)
       VALUES ('mov_linked_1', 'movie', 'Linked Film', 'linked film', '2026', 445566, ?, 29, 5400, 1000, 1)`
    ).run(movPath);
    transActions = [];
    try {
      const remRes = await rawReq({
        port: mainPort,
        method: 'POST',
        reqPath: '/api/hub/library/remove-files',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'mov_linked_1', keepWatched: false, scope: 'local' }),
      });
      const body = JSON.parse(remRes.body);
      assert.equal(body.ok, true, remRes.body);
      assert.ok(transActions.some((a) => a.startsWith('torrent-remove:[44]')));
      assert.equal(fs.existsSync(movPath), false);
      assert.equal(fs.existsSync(seedPath), false, 'seed copy in Media/Movies is trashed too');
      assert.equal(fs.existsSync(releaseDir), false, 'release folder is cleaned up');
      assert.equal(fs.existsSync(movDir), false);
    } finally {
      mockTorrents = mockTorrents.filter((t) => t.id !== 44);
    }
  });

  it('keeps the seeding torrent attached when the file cannot be moved to the trash (COR-33)', async () => {
    const db = dbMod.getDb();
    const movDir = path.join(MEDIA_DIR, 'Movies', 'Locked Film (2026)');
    fs.mkdirSync(movDir, { recursive: true });
    const movPath = path.join(movDir, 'Locked Film (2026).mkv');
    const seedPath = path.join(DOWNLOADS_DIR, 'tor', 'Locked.Film.2026.mkv');
    fs.writeFileSync(movPath, 'LOCKED-VIDEO-BYTES');
    fs.linkSync(movPath, seedPath);
    mockTorrents.push({
      id: 43,
      name: 'Locked.Film.2026',
      status: 6,
      percentDone: 1,
      downloadDir: path.join(DOWNLOADS_DIR, 'tor'),
      files: [{ name: 'Locked.Film.2026.mkv', length: 18 }],
    });
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at, enriched)
       VALUES ('mov_locked_1', 'movie', 'Locked Film', 'locked film', '2026', 778899, ?, 18, 5400, 1000, 1)`
    ).run(movPath);

    // Every trash move fails: the test trash folder sits below a regular file.
    const blocker = path.join(TEST_ROOT, 'trash-blocker');
    fs.writeFileSync(blocker, 'x');
    const savedTrash = process.env.MEDIAHUB_TRASH_DIR;
    process.env.MEDIAHUB_TRASH_DIR = path.join(blocker, 'trash');
    transActions = [];
    try {
      const remRes = await rawReq({
        port: mainPort,
        method: 'POST',
        reqPath: '/api/hub/library/remove-files',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'mov_locked_1', keepWatched: true, scope: 'local' }),
      });
      const body = JSON.parse(remRes.body);
      assert.equal(body.ok, false, remRes.body);
      assert.equal(fs.existsSync(movPath), true, 'file stays on disk');
      assert.equal(fs.existsSync(seedPath), true, 'seed copy stays on disk');
      assert.equal(transActions.some((a) => a.startsWith('torrent-remove')), false, 'torrent is not detached');
      const row = dbMod.getMediaById('mov_locked_1');
      assert.equal(row?.filesRemoved, false, 'row is not archived');
    } finally {
      process.env.MEDIAHUB_TRASH_DIR = savedTrash;
      mockTorrents = mockTorrents.filter((t) => t.id !== 43);
    }
  });

  it('keeps the real watched state when files are removed without "mark as watched" (COR-32)', async () => {
    const db = dbMod.getDb();
    const movDir = path.join(MEDIA_DIR, 'Movies', 'Wrong Download (2026)');
    fs.mkdirSync(movDir, { recursive: true });
    const movPath = path.join(movDir, 'Wrong Download (2026).mkv');
    fs.writeFileSync(movPath, 'BAD-RELEASE-BYTES');
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at, enriched)
       VALUES ('mov_wrong_1', 'movie', 'Wrong Download', 'wrong download', '2026', 665544, ?, 17, 5400, 1000, 1)`
    ).run(movPath);
    dbMod.upsertPlaybackProgress('mov_wrong_1', 300, 5400, undefined, 'test');

    const remRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/library/remove-files',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: 'mov_wrong_1', scope: 'local' }),
    });
    assert.equal(remRes.status, 200, remRes.body);
    const body = JSON.parse(remRes.body);
    assert.equal(body.keepWatched, true);
    assert.equal(body.markWatched, false);
    assert.equal(fs.existsSync(movPath), false);
    const row = dbMod.getMediaById('mov_wrong_1');
    assert.ok(row);
    assert.equal(row.filesRemoved, true, 'kept in the library as an archived entry');
    assert.equal(row.completed, false, 'not marked watched');
    assert.equal(row.positionSec, 300, 'resume position kept');
    const fake = db
      .prepare(`SELECT COUNT(*) AS n FROM playback_history WHERE item_id = 'mov_wrong_1' AND (completed = 1 OR progress_pct = 100)`)
      .get() as { n: number };
    assert.equal(fake.n, 0, 'no fake 100% history entry');
  });

  it('propagates file removal bidirectionally across Peer Mesh (Win <-> Mac), keeps watched locally, and blocks adult over mesh', async () => {
    mockPeerRemoveCalls = [];
    mockPeerCatalogItems = [
      {
        id: 'mac_mov_99',
        category: 'movie',
        parentId: null,
        title: 'Remote Mac Film',
        subtitle: '4K · HEVC',
        year: '2026',
        overview: 'Streamed from MacBook Pro',
        rating: 8.4,
        genres: ['Sci-Fi'],
        cast: [],
        seasonNum: null,
        episodeNum: null,
        tmdbId: 445566,
        poster: null,
        backdrop: null,
        sizeBytes: 4200000000,
        durationSec: 6000,
        videoCodec: 'HEVC',
        videoRes: '4K UHD',
        audioCodec: 'EAC3',
        subtitles: [],
        fileName: 'Remote Mac Film (2026).mkv',
        relativePath: 'Movies/Remote Mac Film (2026)/Remote Mac Film (2026).mkv',
        extra: {},
        addedAt: Date.now() - 10000,
        positionSec: 5900,
        progressPct: 98,
        completed: true,
        playCount: 1,
        lastPlayedAt: Date.now() - 1000,
      },
    ];

    // Refresh peer catalogs so peer:remote-mac:mac_mov_99 is cached locally
    await peerMod.refreshAllPeersCatalog();
    const fedBefore = peerMod.getFederatedItemAndChildren('peer:remote-mac:mac_mov_99');
    assert.ok(fedBefore);
    assert.equal(fedBefore.item.filesRemoved, false);

    // User on Windows removes files for the Mac-hosted movie via Mesh!
    const meshRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/library/remove-files',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ itemId: 'peer:remote-mac:mac_mov_99', keepWatched: true, scope: 'mesh' }),
    });
    assert.equal(meshRes.status, 200);
    const parsed = JSON.parse(meshRes.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.scope, 'mesh');
    assert.equal(mockPeerRemoveCalls.length, 1);
    assert.equal(mockPeerRemoveCalls[0].remoteId, 'mac_mov_99');
    assert.equal(mockPeerRemoveCalls[0].canonicalKey, 'tmdb:movie:445566');
    assert.equal(mockPeerRemoveCalls[0].keepWatched, true);
    assert.ok(parsed.peers.some((p: any) => p.name === 'remote-mac' && p.status === 'removed' && p.freedBytes === 4200000000));

    // Windows MUST now hold a local watched-archived library entry for Remote Mac Film!
    const localArchived = dbMod.findLocalByTmdb(445566, 'movie');
    assert.ok(localArchived);
    assert.equal(localArchived.filesRemoved, true);
    assert.equal(localArchived.completed, true);

    // Test the receiving end: /api/hub/peer/remote/remove-files strictly blocks adult items (403)
    const adultPath = path.join(MEDIA_DIR, 'Legacy', 'BlockedClip.mp4');
    if (!fs.existsSync(adultPath)) fs.writeFileSync(adultPath, 'SECRET-ADULT-BYTES');
    dbMod.getDb()
      .prepare(
        `INSERT OR IGNORE INTO media_items (id, category, title, sort_title, file_path, size_bytes, added_at)
         VALUES ('adult_peer_1', 'adult', 'Private Clip', 'private clip', ?, 18, 1000)`
      )
      .run(adultPath);
    const adultPeerDel = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/remove-files',
      headers: {
        Authorization: `Bearer ${PEER_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ remoteId: 'adult_peer_1', category: 'adult', keepWatched: true }),
    });
    assert.equal(adultPeerDel.status, 400);
    assert.ok(dbMod.getMediaById('adult_peer_1'));
  });

  it('COR-21: forgetting an archived peer item is metadata-only (no removal request, no tombstone, no file trashed)', async () => {
    mockPeerRemoveCalls = [];
    mockPeerForgetCalls = [];
    const now = Date.now();
    const db = dbMod.getDb();
    // This hub holds a real, playable copy of the same movie and an archived stub with the same key
    const keepFile = path.join(MEDIA_DIR, 'Movies', 'Forget Me Film (2025).mkv');
    fs.writeFileSync(keepFile, 'REAL-COPY-BYTES');
    db.prepare(
      `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, mtime_ms, added_at, enriched)
       VALUES ('mov_forget_real', 'movie', 'Forget Me Film', 'forget me film', '2025', 445577, ?, 15, ?, ?, 1)`
    ).run(keepFile, now - 600_000, now - 600_000);
    const archivedItem = (id: string, category: string, title: string, tmdbId: number | null) => ({
      id,
      category,
      parentId: null,
      title,
      subtitle: '',
      year: '2025',
      overview: '',
      rating: null,
      genres: [],
      cast: [],
      seasonNum: null,
      episodeNum: null,
      tmdbId,
      poster: null,
      backdrop: null,
      sizeBytes: 0,
      durationSec: 0,
      subtitles: [],
      extra: {},
      addedAt: now - 900_000,
      archivedAt: now - 300_000,
      filesRemoved: true,
      completed: true,
    });
    mockPeerCatalogItems = [
      archivedItem('mac_mov_arch', 'movie', 'Forget Me Film', 445577),
      archivedItem('mac_alb_arch', 'music_album', 'Greatest Hits', null),
    ];
    // The previous test left a background catalog refresh running; the second call fetches the new catalog
    await peerMod.refreshAllPeersCatalog();
    await peerMod.refreshAllPeersCatalog();
    assert.equal(peerMod.getFederatedItemAndChildren('peer:remote-mac:mac_mov_arch')?.item.filesRemoved, true);

    const del = await rawReq({ port: mainPort, method: 'DELETE', reqPath: '/api/hub/library/item/peer%3Aremote-mac%3Amac_mov_arch' });
    assert.equal(del.status, 200);
    const out = JSON.parse(del.body);
    assert.equal(out.ok, true);
    assert.equal(mockPeerRemoveCalls.length, 0);
    const ownerCall = mockPeerForgetCalls.find((c) => c.remoteId === 'mac_mov_arch');
    assert.ok(ownerCall);
    assert.equal(ownerCall.canonicalKey, 'tmdb:movie:445577');
    assert.ok(out.peers.some((p: any) => p.name === 'remote-mac' && p.status === 'forgotten'));
    // The playable local copy and its file are untouched, and nothing was queued for removal anywhere
    assert.equal(fs.existsSync(keepFile), true);
    assert.equal(dbMod.getMediaById('mov_forget_real')?.filesRemoved, false);
    assert.equal(dbMod.listPeerTombstones(0).some((t) => t.canonicalKey === 'tmdb:movie:445577'), false);
    assert.equal(peerMod.getFederatedItemAndChildren('peer:remote-mac:mac_mov_arch'), null);

    // A music album is forgotten by exact id on its own hub only: no key, no other peer
    mockPeerForgetCalls = [];
    const delAlbum = await rawReq({ port: mainPort, method: 'DELETE', reqPath: '/api/hub/library/item/peer%3Aremote-mac%3Amac_alb_arch' });
    assert.equal(delAlbum.status, 200);
    assert.equal(mockPeerForgetCalls.length, 1);
    assert.equal(mockPeerForgetCalls[0].remoteId, 'mac_alb_arch');
    assert.equal(mockPeerForgetCalls[0].canonicalKey, undefined);
    assert.equal(mockPeerRemoveCalls.length, 0);
    assert.equal(dbMod.listPeerTombstones(0).some((t) => t.category === 'music_album'), false);
  });

  it('queues delayed offline CRDT tombstones for local approval, then removes older files while protecting newer re-downloads', async () => {
    const db = dbMod.getDb();
    const oldFile = path.join(MEDIA_DIR, 'Movies', 'OldPeerCopy (2025).mkv');
    const newFile = path.join(MEDIA_DIR, 'Movies', 'Redownloaded (2026).mkv');
    fs.writeFileSync(oldFile, 'OLD-FILE-BYTES');
    fs.writeFileSync(newFile, 'NEW-REDOWNLOAD-BYTES');

    const pastTs = Date.now() - 60_000;
    const tombstoneTs = Date.now() - 30_000;
    const futureTs = Date.now() + 10_000;

    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, mtime_ms, added_at, enriched)
       VALUES ('mov_old_tomb', 'movie', 'Old Peer Copy', 'old peer copy', '2025', 771100, ?, 14, ?, ?, 1)`
    ).run(oldFile, pastTs, pastTs);

    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, mtime_ms, added_at, enriched)
       VALUES ('mov_new_redl', 'movie', 'Redownloaded', 'redownloaded', '2026', 772200, ?, 20, ?, ?, 1)`
    ).run(newFile, futureTs, futureTs);

    // Simulate waking up and receiving CRDT sync with two tombstones
    const syncRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/sync',
      headers: {
        Authorization: `Bearer ${PEER_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        nodeName: 'remote-mac',
        playback: [],
        watchlist: [],
        ratings: [],
        tombstones: [
          {
            canonicalKey: 'tmdb:movie:771100',
            category: 'movie',
            tmdbId: 771100,
            title: 'Old Peer Copy',
            year: '2025',
            keepWatched: true,
            deletedAt: tombstoneTs,
            requestedBy: 'remote-mac',
          },
          {
            canonicalKey: 'tmdb:movie:772200',
            category: 'movie',
            tmdbId: 772200,
            title: 'Redownloaded',
            year: '2026',
            keepWatched: true,
            deletedAt: tombstoneTs,
            requestedBy: 'remote-mac',
          },
        ],
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncJson = JSON.parse(syncRes.body);
    assert.equal(syncJson.merged.tombstonesApplied, 0);
    assert.equal(syncJson.merged.tombstonesQueued, 1);

    // SEC-3: a tombstone from another hub never trashes anything by itself. Both files are still on disk
    // and exactly one removal request (for the older copy) waits for local approval.
    assert.equal(fs.existsSync(oldFile), true);
    assert.equal(fs.existsSync(newFile), true);
    const pendingRes = await rawReq({ port: mainPort, reqPath: '/api/hub/peer/removals' });
    assert.equal(pendingRes.status, 200);
    const pending = JSON.parse(pendingRes.body);
    const mine = pending.requests.filter((r: any) => r.title === 'Old Peer Copy' || r.title === 'Redownloaded');
    assert.equal(mine.length, 1);
    assert.equal(mine[0].title, 'Old Peer Copy');
    assert.equal(mine[0].kind, 'tombstone');
    assert.equal(mine[0].requestedBy, 'legacy-shared');

    // Repeating the same sync (hubs resend tombstones every cycle) does not create a second prompt
    const again = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/sync',
      headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeName: 'remote-mac',
        tombstones: [
          { canonicalKey: 'tmdb:movie:771100', category: 'movie', tmdbId: 771100, title: 'Old Peer Copy', year: '2025', deletedAt: tombstoneTs },
        ],
      }),
    });
    assert.equal(again.status, 200);
    assert.equal(JSON.parse(again.body).merged.tombstonesQueued, 0);

    // The approval routes are for the hub itself only: a token holder on the tailnet cannot approve
    const remoteApprove = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: `/api/hub/peer/removals/${mine[0].id}/approve`,
      headers: { Host: 'desk-pc.example.ts.net:8446', Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(remoteApprove.status, 403);
    assert.equal(fs.existsSync(oldFile), true);

    // Local approval applies it
    const approveRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: `/api/hub/peer/removals/${mine[0].id}/approve`,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(approveRes.status, 200);
    assert.equal(JSON.parse(approveRes.body).trashedCount, 1);

    // Older local copy MUST be moved to Trash & archived, keeping its real (unwatched) state (COR-32)
    assert.equal(fs.existsSync(oldFile), false);
    const oldRow = dbMod.getMediaById('mov_old_tomb');
    assert.ok(oldRow);
    assert.equal(oldRow.filesRemoved, true);
    assert.equal(oldRow.completed, false);

    // Newer re-download MUST be protected and remain intact on disk!
    assert.equal(fs.existsSync(newFile), true);
    const newRow = dbMod.getMediaById('mov_new_redl');
    assert.ok(newRow);
    assert.equal(newRow.filesRemoved, false);
  });

  it('requires a two-step confirmation token on mediahub_remove_files and blocks legacy adult rows', async () => {
    const callTool = (name: string, args: Record<string, any>) =>
      rawReq({
        port: mainPort,
        method: 'POST',
        reqPath: `/api/v1/tool/${name}`,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
      });

    // The old library_ops action is gone; self-set booleans no longer remove anything.
    const moved = await callTool('mediahub_library_ops', { action: 'remove_files', item_id: 'mov_peer_1', confirm_remove_files: true });
    assert.equal(moved.status, 400);
    assert.equal(JSON.parse(moved.body).error, 'tool_moved');

    const adultAttempt = await callTool('mediahub_remove_files', { item_id: 'adult_peer_1' });
    assert.equal(adultAttempt.status, 400);
    assert.equal(JSON.parse(adultAttempt.body).error, 'unsupported_category');

    const movDir = path.join(MEDIA_DIR, 'Movies', 'Agent Removal Film (2026)');
    fs.mkdirSync(movDir, { recursive: true });
    const movPath = path.join(movDir, 'Agent Removal Film (2026).mkv');
    fs.writeFileSync(movPath, 'AGENT-REMOVAL-BYTES');
    dbMod
      .getDb()
      .prepare(
        `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at, enriched)
         VALUES ('mov_agent_rm', 'movie', 'Agent Removal Film', 'agent removal film', '2026', 445566, ?, 19, 5400, 1000, 1)`
      )
      .run(movPath);

    // Step 1: no token -> nothing removed, summary + token returned.
    const preview = await callTool('mediahub_remove_files', { item_id: 'mov_agent_rm' });
    assert.equal(preview.status, 400);
    const previewBody = JSON.parse(preview.body);
    assert.equal(previewBody.error, 'confirmation_required');
    assert.equal(previewBody.summary.title, 'Agent Removal Film');
    assert.equal(previewBody.summary.scope, 'local');
    assert.equal(typeof previewBody.confirmation_token, 'string');
    assert.equal(fs.existsSync(movPath), true);

    // A token is bound to its arguments and is single-use.
    const mismatch = await callTool('mediahub_remove_files', {
      item_id: 'mov_agent_rm',
      scope: 'mesh',
      confirmation_token: previewBody.confirmation_token,
    });
    assert.equal(mismatch.status, 400);
    assert.equal(JSON.parse(mismatch.body).reason, 'mismatch');
    assert.equal(fs.existsSync(movPath), true);

    const forged = await callTool('mediahub_remove_files', { item_id: 'mov_agent_rm', confirmation_token: 'confirm_made_up' });
    assert.equal(JSON.parse(forged.body).error, 'invalid_confirmation_token');
    assert.equal(fs.existsSync(movPath), true);

    // Step 2: fresh token echoed with identical arguments -> files go to the Trash.
    const preview2 = JSON.parse((await callTool('mediahub_remove_files', { item_id: 'mov_agent_rm' })).body);
    const done = await callTool('mediahub_remove_files', { item_id: 'mov_agent_rm', confirmation_token: preview2.confirmation_token });
    assert.equal(done.status, 200);
    assert.equal(JSON.parse(done.body).ok, true);
    assert.equal(fs.existsSync(movPath), false);

    const replay = await callTool('mediahub_remove_files', { item_id: 'mov_agent_rm', confirmation_token: preview2.confirmation_token });
    assert.equal(JSON.parse(replay.body).error, 'invalid_confirmation_token');
  });

  it('allows authenticated Tailscale native clients to stream local+peer media & subs while removed adult routes stay 404/400', async () => {
    const db = dbMod.getDb();
    const movieFile = path.join(MEDIA_DIR, 'Movies', 'PixelStreamTest (2026).mkv');
    const subFile = path.join(MEDIA_DIR, 'Movies', 'PixelStreamTest (2026).en.srt');
    fs.writeFileSync(movieFile, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    fs.writeFileSync(subFile, '1\n00:00:01,000 --> 00:00:04,000\nHello Pixel 10 Pro XL!\n');
    const subsJson = JSON.stringify([{ label: 'English', path: subFile }]);

    db.prepare(
      `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, file_path, size_bytes, subtitles_json, added_at, enriched)
       VALUES ('mov_pixel_1', 'movie', 'Pixel Stream Test', 'pixel stream test', '2026', ?, 36, ?, 1000, 1)`
    ).run(movieFile, subsJson);

    const tsHost = 'pixel-hub.example.ts.net:8446';

    // 1. Unauthenticated Tailnet access to library must remain 403
    const unauth = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/library?tab=video',
      headers: { Host: tsHost },
    });
    assert.equal(unauth.status, 403);

    // 1b. ...and so must the same proxied request when it claims Host: localhost instead
    const unauthLocalHost = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/library?tab=video',
      headers: { Host: `127.0.0.1:${mainPort}`, 'X-Forwarded-For': '100.64.0.9' },
    });
    assert.equal(unauthLocalHost.status, 403);

    // 2. Authenticated Tailnet client (Peer Bearer token) can access unified library
    const authedLib = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/library?tab=video',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}` },
    });
    assert.equal(authedLib.status, 200);
    const libJson = JSON.parse(authedLib.body);
    assert.ok(libJson.items.some((x: any) => x.id === 'mov_pixel_1'));

    // 3. Authenticated Tailnet client streams local video with byte-range 206 + sidecar subtitle
    const localStream = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/file/mov_pixel_1',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}`, Range: 'bytes=10-19' },
    });
    assert.equal(localStream.status, 206);
    assert.equal(localStream.body, 'ABCDEFGHIJ');

    const localSub = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/sub/mov_pixel_1/0',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}` },
    });
    assert.equal(localSub.status, 200);
    assert.match(localSub.body, /Hello Pixel 10 Pro XL!/);

    // 4. Unified /api/hub/file/:id and /api/hub/sub/:id/:idx also transparently proxy peer:<node>:<remoteId> items
    const peerStream = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/file/peer:self-peer:mov_pixel_1',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}`, Range: 'bytes=0-15' },
    });
    assert.equal(peerStream.status, 206);
    assert.equal(peerStream.body, '0123456789ABCDEF');

    const peerSub = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/sub/peer:self-peer:mov_pixel_1/0',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}` },
    });
    assert.equal(peerSub.status, 200);
    assert.match(peerSub.body, /Hello Pixel 10 Pro XL!/);

    // 5. Removed adult routes return 403/404/400 even with valid Peer Bearer token
    // (an unknown POST route needs `client:admin`, which the shared token no longer carries: 403 before routing)
    const adultUnlock = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/adult/unlock',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: 'a'.repeat(32), hmac: 'b'.repeat(64) }),
    });
    assert.equal(adultUnlock.status, 403);

    const adultDiscover = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/discover/adult',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}` },
    });
    assert.equal(adultDiscover.status, 404);

    const adultTab = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/library?tab=adult',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}` },
    });
    assert.equal(adultTab.status, 400);

    // 6. Cross-origin Origin header must still be rejected
    const badOrigin = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/library?tab=video',
      headers: { Host: tsHost, Authorization: `Bearer ${PEER_TOKEN}`, Origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);
  });

  it('coalesces playback progress pushes to peers and applies them through the lightweight /remote/playback', async () => {
    const db = dbMod.getDb();
    db.prepare(
      `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at)
       VALUES ('mov_push_1', 'movie', 'Push Film', 'push film', '2026', 990011, ?, 10, 6000, 1000)`
    ).run(path.join(MEDIA_DIR, 'Movies', 'Push Film (2026).mkv'));

    const waitFor = async (cond: () => boolean, ms = 3000) => {
      const start = Date.now();
      while (!cond() && Date.now() - start < ms) await new Promise((r) => setTimeout(r, 25));
      return cond();
    };
    const toMock = (p: string) => mockPeerPlaybackCalls.filter((c) => c.path === p);
    const postProgress = (body: Record<string, unknown>) =>
      rawReq({
        port: mainPort,
        method: 'POST',
        reqPath: '/api/hub/library/progress',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: 'mov_push_1', durationSec: 6000, source: 'mpv', ...body }),
      });

    peerMod.flushPendingPeerProgressPushes();
    await new Promise((r) => setTimeout(r, 100));
    mockPeerPlaybackCalls = [];
    const prevDelay = process.env.MEDIAHUB_PEER_PROGRESS_PUSH_MS;
    process.env.MEDIAHUB_PEER_PROGRESS_PUSH_MS = '400';
    try {
      // 1. Rapid ticks are coalesced into ONE trailing push carrying the latest position, via /remote/playback.
      for (const pos of [100, 103, 106]) assert.equal((await postProgress({ positionSec: pos })).status, 200);
      assert.equal(toMock('/api/hub/peer/remote/playback').length, 0);
      assert.ok(await waitFor(() => toMock('/api/hub/peer/remote/playback').length === 1));
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(toMock('/api/hub/peer/remote/playback').length, 1);
      assert.equal(toMock('/api/hub/peer/remote/sync').length, 0);
      const pushed = toMock('/api/hub/peer/remote/playback')[0].body;
      assert.equal(pushed.playback.length, 1);
      assert.equal(pushed.playback[0].canonicalKey, 'tmdb:movie:990011');
      assert.equal(pushed.playback[0].positionSec, 106);

      // 2. A stop event is pushed at once, without waiting for the window.
      process.env.MEDIAHUB_PEER_PROGRESS_PUSH_MS = '60000';
      assert.equal((await postProgress({ positionSec: 140, event: 'stop' })).status, 200);
      assert.ok(await waitFor(() => toMock('/api/hub/peer/remote/playback').length === 2, 1500));
      assert.equal(toMock('/api/hub/peer/remote/playback')[1].body.playback[0].positionSec, 140);

      // 3. Hubs without /remote/playback (404) get the legacy /remote/sync push instead.
      mockPeerIsLegacy = true;
      assert.equal((await postProgress({ positionSec: 150, event: 'pause' })).status, 200);
      assert.ok(await waitFor(() => toMock('/api/hub/peer/remote/sync').length === 1, 1500));
      assert.equal(toMock('/api/hub/peer/remote/sync')[0].body.playback[0].positionSec, 150);
    } finally {
      mockPeerIsLegacy = false;
      if (prevDelay === undefined) delete process.env.MEDIAHUB_PEER_PROGRESS_PUSH_MS;
      else process.env.MEDIAHUB_PEER_PROGRESS_PUSH_MS = prevDelay;
    }

    // 4. The receiving side: /remote/playback merges newer records onto the local item and answers {ok:true}
    // without the full state that /remote/sync returns.
    const newerTs = Date.now() + 60_000;
    const recv = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/playback',
      headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeName: 'remote-mac',
        playback: [
          { canonicalKey: 'tmdb:movie:990011', positionSec: 2222, durationSec: 6000, completed: false, playCount: 2, lastPlayedAt: newerTs },
        ],
      }),
    });
    assert.equal(recv.status, 200);
    const recvBody = JSON.parse(recv.body);
    assert.equal(recvBody.ok, true);
    assert.equal(recvBody.merged, 1);
    assert.equal('playback' in recvBody, false);
    assert.equal('archivedItems' in recvBody, false);
    const state = db.prepare(`SELECT position_sec, last_played_at FROM playback_state WHERE item_id = 'mov_push_1'`).get() as any;
    assert.equal(Number(state.position_sec), 2222);
    assert.equal(Number(state.last_played_at), newerTs);

    // An older record does not overwrite it (last write wins).
    const stale = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/playback',
      headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeName: 'remote-mac',
        playback: [{ canonicalKey: 'tmdb:movie:990011', positionSec: 5, durationSec: 6000, completed: false, playCount: 1, lastPlayedAt: newerTs - 1000 }],
      }),
    });
    assert.equal(JSON.parse(stale.body).merged, 0);
    const afterStale = db.prepare(`SELECT position_sec FROM playback_state WHERE item_id = 'mov_push_1'`).get() as any;
    assert.equal(Number(afterStale.position_sec), 2222);
  });

  it('PERF-3: serves the catalog with an ETag and revalidates cached peer catalogs with If-None-Match', async () => {
    const db = dbMod.getDb();
    const authHeaders = { Authorization: `Bearer ${PEER_TOKEN}` };
    const first = await rawReq({ port: mainPort, reqPath: '/api/hub/peer/remote/catalog', headers: authHeaders });
    assert.equal(first.status, 200);
    const etag = String(first.headers.etag || '');
    assert.match(etag, /^"catalog-v1-/);

    const unchanged = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/remote/catalog',
      headers: { ...authHeaders, 'If-None-Match': etag },
    });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.body, '');

    // Any playback write changes the tag, so the next request gets the full catalog again.
    db.prepare(
      `INSERT OR REPLACE INTO playback_state (item_id, position_sec, duration_sec, completed, play_count, last_played_at)
       VALUES ('mov_peer_1', 77, 7200, 0, 1, ?)`
    ).run(Date.now());
    const changed = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/peer/remote/catalog',
      headers: { ...authHeaders, 'If-None-Match': etag },
    });
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, etag);
    assert.ok(JSON.parse(changed.body).items.length > 0);

    // The requesting side sends If-None-Match and keeps its cached items on a 304.
    mockCatalogRequests = [];
    await peerMod.refreshAllPeersCatalog();
    await peerMod.refreshAllPeersCatalog();
    assert.equal(mockCatalogRequests.length, 2);
    assert.equal(mockCatalogRequests[1].status, 304);
    assert.ok(mockCatalogRequests[1].ifNoneMatch.startsWith('"mock-'));
    const summary = peerMod.getPeerMeshSummary() as any;
    const mac = (summary.peers || []).find((p: any) => p.name === 'remote-mac');
    assert.ok(mac?.online);
    assert.ok(peerMod.getAllCachedPeerItems().some((x) => String(x.id).startsWith('peer:remote-mac:')));

    // Concurrent refreshes of the same peer share one request.
    mockCatalogRequests = [];
    await Promise.all([peerMod.refreshAllPeersCatalog(), peerMod.refreshAllPeersCatalog(), peerMod.refreshAllPeersCatalog()]);
    assert.equal(mockCatalogRequests.length, 1);
  });

  it('PERF-3: /remote/sync answers syncVersion 2 requesters with deltas since the acked cursor', async () => {
    const db = dbMod.getDb();
    db.prepare(
      `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at)
       VALUES ('mov_delta_1', 'movie', 'Delta Film', 'delta film', '2026', 880011, ?, 10, 6000, 1000)`
    ).run(path.join(MEDIA_DIR, 'Movies', 'Delta Film (2026).mkv'));
    dbMod.upsertPlaybackProgress('mov_delta_1', 300, 6000, false, 'test');

    const post = async (body: Record<string, unknown>) => {
      const r = await rawReq({
        port: mainPort,
        method: 'POST',
        reqPath: '/api/hub/peer/remote/sync',
        headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeName: 'delta-peer', playback: [], watchlist: [], ratings: [], ...body }),
      });
      assert.equal(r.status, 200);
      return JSON.parse(r.body);
    };

    // Older hubs (no syncVersion) still get the full state and no cursor.
    const legacy = await post({});
    assert.equal(legacy.cursor, undefined);
    assert.ok(legacy.playback.some((p: any) => p.canonicalKey === 'tmdb:movie:880011'));

    // First v2 exchange: everything, plus a cursor.
    const full = await post({ syncVersion: 2, ack: '' });
    assert.equal(full.syncVersion, 2);
    assert.equal(full.delta, false);
    assert.ok(full.cursor);
    assert.ok(full.playback.some((p: any) => p.canonicalKey === 'tmdb:movie:880011'));

    // Acked and nothing changed: empty lists.
    const idle = await post({ syncVersion: 2, ack: full.cursor });
    assert.equal(idle.delta, true);
    for (const section of ['playback', 'watchlist', 'ratings', 'archivedItems', 'tombstones']) {
      assert.equal(idle[section].length, 0, section);
    }

    // One record changes: only that record is sent.
    dbMod.upsertPlaybackProgress('mov_delta_1', 900, 6000, false, 'test');
    const one = await post({ syncVersion: 2, ack: idle.cursor });
    assert.equal(one.delta, true);
    assert.equal(one.playback.length, 1);
    assert.equal(one.playback[0].canonicalKey, 'tmdb:movie:880011');
    assert.equal(one.playback[0].positionSec, 900);

    // An unknown ack (requester restarted or lost a response) gets everything again.
    const reset = await post({ syncVersion: 2, ack: 'not-a-cursor' });
    assert.equal(reset.delta, false);
    assert.ok(reset.playback.some((p: any) => p.canonicalKey === 'tmdb:movie:880011'));
  });

  it('PERF-3: outbound syncs send only changed records and coalesce concurrent rounds', async () => {
    mockPeerPlaybackCalls = [];
    // Three rounds: the first is a full send; the test hub also lists itself as "self-peer", so the first
    // round's merge of its own state rewrites a few records (requestedBy, max timestamps) that the second
    // round carries. After that the state is stable and a round carries nothing.
    await peerMod.syncStateWithPeers();
    await peerMod.syncStateWithPeers();
    await peerMod.syncStateWithPeers();
    const toMock = mockPeerPlaybackCalls.filter((c) => c.path === '/api/hub/peer/remote/sync');
    assert.equal(toMock.length, 3);
    assert.equal(toMock[0].body.syncVersion, 2);
    assert.ok(toMock[0].body.playback.length > 0);
    assert.ok(toMock[1].body.playback.length < toMock[0].body.playback.length);
    // The mock peer answered 2xx each time, so the last round only carries what changed in between: nothing.
    for (const section of ['playback', 'watchlist', 'ratings', 'archivedItems', 'tombstones']) {
      assert.equal(toMock[2].body[section].length, 0, section);
    }

    dbMod.upsertPlaybackProgress('mov_delta_1', 1200, 6000, false, 'test');
    mockPeerPlaybackCalls = [];
    // Three overlapping calls: one running round plus one shared follow-up.
    await Promise.all([peerMod.syncStateWithPeers(), peerMod.syncStateWithPeers(), peerMod.syncStateWithPeers()]);
    const rounds = mockPeerPlaybackCalls.filter((c) => c.path === '/api/hub/peer/remote/sync');
    assert.equal(rounds.length, 2);
    assert.deepEqual(
      rounds[0].body.playback.map((p: any) => p.canonicalKey),
      ['tmdb:movie:880011']
    );
    assert.equal(rounds[1].body.playback.length, 0);
  });

  it('COR-22: pages the peer catalog past 2,000 items and resolves parents that sit on another page', async () => {
    const db = dbMod.getDb();
    const EPISODES = 2100;
    dbMod.withTransaction(() => {
      // The show id sorts after every episode id, so its episodes reach the requester before it does.
      db.prepare(
        `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, added_at)
         VALUES ('zzz_cor22_show', 'tv_show', 'Paged Show', 'paged show', '2020', 770022, 'virtual://paged-show', 1)`
      ).run();
      const ins = db.prepare(
        `INSERT OR REPLACE INTO media_items (id, category, parent_id, title, sort_title, season_num, episode_num, file_path, added_at)
         VALUES (?, 'tv_episode', 'zzz_cor22_show', ?, ?, 1, ?, ?, 2)`
      );
      for (let i = 1; i <= EPISODES; i++) {
        const n = String(i).padStart(4, '0');
        ins.run(`cor22_ep_${n}`, `Episode ${n}`, `episode ${n}`, i, path.join(MEDIA_DIR, 'TV', `Paged.Show.E${n}.mkv`));
      }
    });

    const authHeaders = { Authorization: `Bearer ${PEER_TOKEN}` };
    const seen = new Map<string, any>();
    let after = '';
    let pages = 0;
    for (;;) {
      const r = await rawReq({
        port: mainPort,
        reqPath: `/api/hub/peer/remote/catalog?limit=500${after ? `&after=${encodeURIComponent(after)}` : ''}`,
        headers: authHeaders,
      });
      assert.equal(r.status, 200);
      const page = JSON.parse(r.body);
      assert.ok(page.items.length <= 500);
      for (const it of page.items) seen.set(it.id, it);
      pages++;
      if (!page.nextCursor) break;
      after = page.nextCursor;
    }
    assert.ok(pages >= 5, `expected several pages, got ${pages}`);
    const episodes = [...seen.values()].filter((x) => String(x.id).startsWith('cor22_ep_'));
    assert.equal(episodes.length, EPISODES);
    assert.ok(seen.has('zzz_cor22_show'));
    assert.ok(episodes.every((e) => e.parentTmdbId === 770022 && e.parentTitle === 'Paged Show'));

    // Without a limit (hubs that do not page) the whole catalog comes back in one response, no 2,000 cap.
    const all = JSON.parse((await rawReq({ port: mainPort, reqPath: '/api/hub/peer/remote/catalog', headers: authHeaders })).body);
    assert.equal(all.nextCursor, null);
    assert.equal(all.items.length, seen.size);

    // The requesting side follows the cursor: the loopback peer's cache holds every episode.
    await peerMod.refreshAllPeersCatalog();
    const cached = peerMod
      .getAllCachedPeerItems()
      .filter((x) => String(x.id).startsWith('peer:self-peer:cor22_ep_'));
    assert.equal(cached.length, EPISODES);
  });

  it('COR-24: splits sync bodies and pages sync responses under the batch size, and reports refused syncs', async () => {
    const db = dbMod.getDb();
    const keys: string[] = [];
    for (let i = 1; i <= 40; i++) {
      const id = `cor24_mov_${String(i).padStart(2, '0')}`;
      db.prepare(
        `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at)
         VALUES (?, 'movie', ?, ?, '2024', ?, ?, 10, 6000, 3)`
      ).run(id, `Batch Film ${i}`, `batch film ${i}`, 660000 + i, path.join(MEDIA_DIR, 'Movies', `Batch Film ${i}.mkv`));
      dbMod.upsertPlaybackProgress(id, 100 + i, 6000, false, 'test');
      keys.push(`tmdb:movie:${660000 + i}`);
    }

    const prevBatch = process.env.MEDIAHUB_PEER_SYNC_BATCH_BYTES;
    process.env.MEDIAHUB_PEER_SYNC_BATCH_BYTES = '2048';
    try {
      // Responses: a v2 requester gets pages with more: true and walks them by acking each cursor.
      const got = new Set<string>();
      let ack = '';
      let pages = 0;
      for (;;) {
        const r = await rawReq({
          port: mainPort,
          method: 'POST',
          reqPath: '/api/hub/peer/remote/sync',
          headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ nodeName: 'cor24-peer', playback: [], watchlist: [], ratings: [], syncVersion: 2, ack }),
        });
        assert.equal(r.status, 200);
        assert.ok(Buffer.byteLength(r.body) < 4096, `response page too large: ${Buffer.byteLength(r.body)}`);
        const page = JSON.parse(r.body);
        for (const p of page.playback) got.add(p.canonicalKey);
        pages++;
        ack = page.cursor;
        if (!page.more) break;
        assert.ok(pages < 500, 'response paging did not end');
      }
      assert.ok(pages > 1);
      for (const k of keys) assert.ok(got.has(k), k);

      // Requests: a full outbound round is split into bodies under the batch size, and nothing is lost.
      peerMod.resetPeerMeshStateForTests();
      mockPeerPlaybackCalls = [];
      await peerMod.syncStateWithPeers();
      const sent = mockPeerPlaybackCalls.filter((c) => c.path === '/api/hub/peer/remote/sync');
      assert.ok(sent.length > 1, `expected several batches, got ${sent.length}`);
      for (const c of sent) assert.ok(Buffer.byteLength(JSON.stringify(c.body)) <= 2048);
      const sentKeys = new Set(sent.flatMap((c) => c.body.playback.map((p: any) => p.canonicalKey)));
      for (const k of keys) assert.ok(sentKeys.has(k), k);
      const summary = peerMod.getPeerMeshSummary() as any;
      assert.equal(summary.peers.find((p: any) => p.name === 'remote-mac').syncError, null);

      // A refused sync (here: 413 from an over-full body) is reported instead of being dropped silently,
      // and the records are sent again once the peer accepts them.
      dbMod.upsertPlaybackProgress('cor24_mov_01', 4321, 6000, false, 'test');
      mockSyncStatus = 413;
      await peerMod.syncStateWithPeers();
      const failed = (peerMod.getPeerMeshSummary() as any).peers.find((p: any) => p.name === 'remote-mac');
      assert.match(String(failed.syncError), /413/);
      assert.ok(failed.lastSyncAttemptAt > 0);
      mockSyncStatus = 200;
      mockPeerPlaybackCalls = [];
      await peerMod.syncStateWithPeers();
      const retried = mockPeerPlaybackCalls.filter((c) => c.path === '/api/hub/peer/remote/sync');
      assert.ok(retried.some((c) => c.body.playback.some((p: any) => p.canonicalKey === keys[0] && p.positionSec === 4321)));
      assert.equal((peerMod.getPeerMeshSummary() as any).peers.find((p: any) => p.name === 'remote-mac').syncError, null);
    } finally {
      mockSyncStatus = 200;
      if (prevBatch === undefined) delete process.env.MEDIAHUB_PEER_SYNC_BATCH_BYTES;
      else process.env.MEDIAHUB_PEER_SYNC_BATCH_BYTES = prevBatch;
    }
  });

  it('COR-41: exchanges every tombstone and archived snapshot, not only the newest 400', async () => {
    const db = dbMod.getDb();
    const COUNT = 450;
    dbMod.withTransaction(() => {
      const ins = db.prepare(
        `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, duration_sec, added_at, archived_at)
         VALUES (?, 'movie', ?, ?, '2001', ?, ?, 0, 6000, 4, ?)`
      );
      for (let i = 1; i <= COUNT; i++) {
        dbMod.upsertPeerTombstone({
          canonicalKey: `tmdb:movie:${7400000 + i}`,
          category: 'movie',
          tmdbId: 7400000 + i,
          parentTmdbId: null,
          title: `Gone Film ${i}`,
          year: '2001',
          seasonNum: null,
          episodeNum: null,
          keepWatched: true,
          deletedAt: 1000 + i,
          requestedBy: 'test',
          appliedLocallyAt: 0,
        });
        ins.run(`cor41_arch_${i}`, `Archived Film ${i}`, `archived film ${i}`, 7500000 + i, `archived://cor41/${i}`, 1000 + i);
      }
    });

    const tombKeys = new Set<string>();
    const archKeys = new Set<string>();
    let ack = '';
    for (let pages = 0; ; pages++) {
      assert.ok(pages < 100, 'response paging did not end');
      const r = await rawReq({
        port: mainPort,
        method: 'POST',
        reqPath: '/api/hub/peer/remote/sync',
        headers: { Authorization: `Bearer ${PEER_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeName: 'cor41-peer', playback: [], watchlist: [], ratings: [], syncVersion: 2, ack }),
      });
      assert.equal(r.status, 200);
      const page = JSON.parse(r.body);
      for (const t of page.tombstones) if (/^tmdb:movie:74\d{5}$/.test(t.canonicalKey)) tombKeys.add(t.canonicalKey);
      for (const a of page.archivedItems) if (/^tmdb:movie:75\d{5}$/.test(a.canonicalKey)) archKeys.add(a.canonicalKey);
      ack = page.cursor;
      if (!page.more) break;
    }
    assert.equal(tombKeys.size, COUNT);
    assert.equal(archKeys.size, COUNT);
    // The oldest ones, which a newest-400 cap used to drop, are included.
    assert.ok(tombKeys.has('tmdb:movie:7400001'));
    assert.ok(archKeys.has('tmdb:movie:7500001'));
  });
});
