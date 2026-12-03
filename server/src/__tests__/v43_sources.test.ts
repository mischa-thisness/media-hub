import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { withLocalSession } from './localSessionHeader.js';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-v43-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Books'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Games', 'ROMs'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Movies'), { recursive: true });
fs.mkdirSync(path.join(DOWNLOADS_DIR, 'tor', 'comp'), { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.NODE_ENV = 'test';
// Obvious placeholder, never a real key: used to prove the key never leaves the hub (SEC-6).
const TEST_PROWLARR_KEY = 'placeholder-prowlarr-key';
process.env.PROWLARR_API_KEY = TEST_PROWLARR_KEY;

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
        res.on('end', () =>
          resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('MediaHub v4.3 P0 Hardening & Open-Media Torznab/Direct Suite', () => {
  let dbMod: typeof import('../db.js');
  let torrentMod: typeof import('../torrentClient.js');
  let torznabMod: typeof import('../routes/torznab.js');
  let discoverMod: typeof import('../routes/discover.js');
  let indexMod: typeof import('../index.js');

  let mainServer: http.Server;
  let mainPort = 0;

  let mockProwlarrServer: http.Server;
  let mockProwlarrPort = 0;
  let prowlarrRequests: string[] = [];

  let mockTransServer: http.Server;
  let mockTransPort = 0;
  let transRpcCalls: Array<{ method: string; args: any }> = [];

  before(async () => {
    // 1. Mock Prowlarr API returning mixed normal + cat 6000 XXX items
    mockProwlarrServer = http.createServer((req, res) => {
      const reqUrl = req.url || '';
      prowlarrRequests.push(reqUrl);
      const isUncat = !reqUrl.includes('categories=');
      const isAdult = reqUrl.includes('categories=6000');
      if (reqUrl.includes('query=keyed')) {
        // Prowlarr's real proxied link format embeds the API key (SEC-6)
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              guid: 'keyed-1',
              title: 'Keyed Open Movie 2019 1080p',
              indexer: 'Internet Archive',
              size: 700_000_000,
              seeders: 12,
              leechers: 1,
              downloadUrl: `http://127.0.0.1:${mockProwlarrPort}/7/download?apikey=${TEST_PROWLARR_KEY}&link=b64link&file=Keyed+Open+Movie`,
              // Prowlarr proxies magnet links through the same keyed route
              magnetUrl: `http://127.0.0.1:${mockProwlarrPort}/7/download?apikey=${TEST_PROWLARR_KEY}&link=b64magnet&file=Keyed+Open+Movie`,
              categories: [{ id: 2000, name: 'Movies' }],
            },
          ])
        );
        return;
      }
      const payload = isAdult
        ? [
            {
              guid: 'xxx-1',
              title: 'Adult Scene 1080p',
              indexer: 'BlockedAdultIdx',
              size: 1_500_000_000,
              seeders: 40,
              leechers: 5,
              magnetUrl: 'magnet:?xt=urn:btih:1111111111111111111111111111111111111111',
              categories: [{ id: 6000, name: 'XXX' }],
            },
          ]
        : isUncat
        ? [
            {
              guid: 'broad-sfw-1',
              title: 'Broad Match Documentary 1080p',
              indexer: 'ArchiveOrg',
              size: 900_000_000,
              seeders: 30,
              leechers: 2,
              magnetUrl: 'magnet:?xt=urn:btih:2222222222222222222222222222222222222222',
              categories: [{ id: 5000, name: 'TV' }],
            },
            {
              guid: 'broad-xxx-leak',
              title: 'Leaked Adult Item In Uncat Search',
              indexer: 'MixedIndex',
              size: 1_200_000_000,
              seeders: 999,
              leechers: 10,
              magnetUrl: 'magnet:?xt=urn:btih:3333333333333333333333333333333333333333',
              categories: [{ id: 6040, name: 'XXX/x264' }],
            },
          ]
        : [
            {
              guid: 'sfw-1',
              title: 'Night of the Living Dead 1968 1080p',
              indexer: 'Internet Archive',
              size: 1_800_000_000,
              seeders: 85,
              leechers: 4,
              downloadUrl: 'https://archive.org/download/night_of_the_living_dead/night_of_the_living_dead_archive.torrent',
              categories: [{ id: 2000, name: 'Movies' }],
            },
            {
              guid: 'xxx-in-cat',
              title: 'Misfiled XXX Item',
              indexer: 'NoisyIndexer',
              size: 1_000_000_000,
              seeders: 500,
              leechers: 20,
              magnetUrl: 'magnet:?xt=urn:btih:4444444444444444444444444444444444444444',
              categories: [{ id: 6000, name: 'XXX' }],
            },
          ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>((resolve) =>
      mockProwlarrServer.listen(0, '127.0.0.1', () => {
        mockProwlarrPort = (mockProwlarrServer.address() as any).port;
        resolve();
      })
    );

    // 2. Mock Transmission RPC to verify numeric + 40/64-char BEP 52 hash controls
    mockTransServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        transRpcCalls.push({ method: parsed.method, args: parsed.arguments });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: 'success', arguments: {} }));
      });
    });
    await new Promise<void>((resolve) =>
      mockTransServer.listen(0, '127.0.0.1', () => {
        mockTransPort = (mockTransServer.address() as any).port;
        resolve();
      })
    );

    process.env.PROWLARR_URL = `http://127.0.0.1:${mockProwlarrPort}`;
    process.env.TRANSMISSION_RPC_URL = `http://127.0.0.1:${mockTransPort}/transmission/rpc`;

    dbMod = await import('../db.js');
    torrentMod = await import('../torrentClient.js');
    torznabMod = await import('../routes/torznab.js');
    discoverMod = await import('../routes/discover.js');
    indexMod = await import('../index.js');

    const app = indexMod.createApp();
    mainServer = http.createServer(app);
    await new Promise<void>((resolve) =>
      mainServer.listen(0, '127.0.0.1', () => {
        mainPort = (mainServer.address() as any).port;
        resolve();
      })
    );
  });

  after(async () => {
    for (const s of [mainServer, mockProwlarrServer, mockTransServer]) {
      if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('validateDownloadUrl blocks RFC 1918, Tailscale CGNAT, metadata, IPv6 ULA/link-local, and non-9696 loopback', () => {
    const blockedUrls = [
      'http://10.0.0.1/secret.torrent',
      'http://172.16.5.20/internal.torrent',
      'http://192.168.1.50/lan.torrent',
      'http://100.64.0.1/cgnat.torrent',
      'http://100.100.100.100:8443/tailscale.torrent',
      'https://peer.example.ts.net:8446/api/hub/health',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://127.0.0.1:8080/api/v2/app/shutdown',
      'http://127.0.0.2:9696/fake.torrent',
      'http://localhost:3100/api/hub/health',
      'http://[::1]:8080/x.torrent',
      'http://[fe80::1]/x.torrent',
      'http://[fd12:3456::1]/x.torrent',
      'http://[::ffff:127.0.0.1]:9091/transmission/rpc',
      'http://[::ffff:10.0.0.1]/x.torrent',
      'file:///etc/passwd',
      'ftp://example.com/a.torrent',
    ];
    for (const u of blockedUrls) {
      assert.throws(() => torrentMod.validateDownloadUrl(u), `Expected SSRF guard to block: ${u}`);
    }

    // Permitted: local Prowlarr on :9696 (when enabled) + public HTTPS hosts
    assert.equal(torrentMod.validateDownloadUrl('http://127.0.0.1:9696/1/download?apikey=abc').port, '9696');
    assert.throws(() => torrentMod.validateDownloadUrl('http://127.0.0.1:9696/1/download', { allowLocalProwlarr: false }));
    assert.equal(
      torrentMod.validateDownloadUrl('https://archive.org/download/test/test_archive.torrent').hostname,
      'archive.org'
    );
  });

  it('supports both 40-char SHA-1 v1 and 64-char SHA-256 BEP 52 v2 infohashes in hash validation and torrent control', async () => {
    const v1Hash = 'a'.repeat(40);
    const v2Hash = 'b'.repeat(64);
    assert.equal(torrentMod.isValidTorrentHash(v1Hash), true);
    assert.equal(torrentMod.isValidTorrentHash(v2Hash), true);
    assert.equal(torrentMod.isValidTorrentHash('c'.repeat(39)), false);
    assert.equal(torrentMod.isValidTorrentHash('z'.repeat(40)), false);
    assert.equal(torrentMod.isValidTorrentHash('d'.repeat(50)), false);

    transRpcCalls = [];
    await torrentMod.controlUnifiedTorrent(`tr:${v2Hash}`, 'pause');
    await torrentMod.controlUnifiedTorrent(v1Hash, 'resume');
    await torrentMod.controlUnifiedTorrent('42', 'remove', false);

    assert.equal(transRpcCalls.length, 3);
    assert.deepEqual(transRpcCalls[0], { method: 'torrent-stop', args: { ids: [v2Hash] } });
    assert.deepEqual(transRpcCalls[1], { method: 'torrent-start', args: { ids: [v1Hash] } });
    assert.deepEqual(transRpcCalls[2], { method: 'torrent-remove', args: { ids: [42], 'delete-local-data': false } });
  });

  it('searchProwlarrTorrents always strips cat 6000 XXX, blocks adult searches, and keeps broad fallback opt-in', async () => {
    prowlarrRequests = [];
    const strictResults = await discoverMod.searchProwlarrTorrents('night of the living dead', 'movies');
    // Default search must NOT fire a second uncategorized fallback even with <5 hits
    assert.equal(prowlarrRequests.length, 1);
    assert.equal(strictResults.length, 1);
    assert.equal(strictResults[0].title, 'Night of the Living Dead 1968 1080p');

    // Explicit broadFallback=true fires second query AND still strips cat 6040 XXX leak!
    prowlarrRequests = [];
    const broadResults = await discoverMod.searchProwlarrTorrents('night of the living dead', 'movies', {
      broadFallback: true,
    });
    assert.equal(prowlarrRequests.length, 2);
    assert.equal(broadResults.length, 2);
    assert.equal(
      broadResults.some((r) => /adult|xxx/i.test(r.title)),
      false,
      'Cat 6000/6040 items must never leak into results'
    );

    // Adult category search is strictly blocked with zero upstream calls
    prowlarrRequests = [];
    const adultResults = await discoverMod.searchProwlarrTorrents('scene', 'adult');
    assert.equal(prowlarrRequests.length, 0);
    assert.equal(adultResults.length, 0);
  });

  it('SEC-6: Prowlarr apikey never reaches search results, the torrent index, peer deltas, or MCP output', async () => {
    const secretMod = await import('../secretUrl.js');
    const indexTorrentMod = await import('../torrentIndex.js');
    const mcpMod = await import('../mcp.js');

    // Pure helpers
    assert.equal(
      secretMod.redactSecretUrl('http://127.0.0.1:9696/1/download?apikey=k&link=a%2Bb==&file=x'),
      'http://127.0.0.1:9696/1/download?link=a%2Bb==&file=x'
    );
    assert.equal(secretMod.redactSecretUrl('http://h/x?API_KEY=k'), 'http://h/x');
    assert.equal(secretMod.redactSecretUrl('http://h/x?a=1&X-Api-Key=k#f'), 'http://h/x?a=1#f');
    assert.equal(secretMod.redactSecretUrl('https://archive.org/download/a/a.torrent'), 'https://archive.org/download/a/a.torrent');
    assert.equal(
      secretMod.withProwlarrApiKey('http://127.0.0.1:9696/1/download?link=a', 'http://127.0.0.1:9696', 'k'),
      'http://127.0.0.1:9696/1/download?link=a&apikey=k'
    );
    // Only Prowlarr's download route on the Prowlarr origin may get the key
    assert.equal(
      secretMod.withProwlarrApiKey('http://127.0.0.1:9696/api/v1/system/status', 'http://127.0.0.1:9696', 'k'),
      'http://127.0.0.1:9696/api/v1/system/status'
    );
    assert.equal(
      secretMod.withProwlarrApiKey('https://evil.example/1/download?link=a', 'http://127.0.0.1:9696', 'k'),
      'https://evil.example/1/download?link=a'
    );
    // A loopback alias gets the key only when Prowlarr itself is configured on loopback at that port
    assert.equal(
      secretMod.withProwlarrApiKey('http://localhost:9696/1/download?link=a', 'http://127.0.0.1:9696', 'k'),
      'http://localhost:9696/1/download?link=a&apikey=k'
    );
    assert.equal(
      secretMod.withProwlarrApiKey('http://127.0.0.1:9696/1/download?link=a', 'http://prowlarr.example:9696', 'k'),
      'http://127.0.0.1:9696/1/download?link=a'
    );
    // Prowlarr-proxied magnet links carry the same apikey parameter
    assert.equal(
      secretMod.redactSecretUrl('http://127.0.0.1:9696/7/download?apikey=k&link=m&file=x'),
      'http://127.0.0.1:9696/7/download?link=m&file=x'
    );
    assert.equal(secretMod.redactSecretUrl('magnet:?xt=urn:btih:abc&dn=x'), 'magnet:?xt=urn:btih:abc&dn=x');

    // Live search output (REST /api/hub/discover/torrents + MCP share this function)
    const rels = await discoverMod.searchProwlarrTorrents('keyed', 'movies');
    assert.equal(rels.length, 1);
    assert.match(rels[0].downloadUrl, /\/7\/download\?link=b64link&file=Keyed\+Open\+Movie$/);
    assert.equal(JSON.stringify(rels).includes(TEST_PROWLARR_KEY), false);

    // Harvested torrent_index rows and the peer delta export
    const stored = dbMod
      .getDb()
      .prepare(`SELECT torrent_url FROM torrent_index WHERE title = ?`)
      .all('Keyed Open Movie 2019 1080p') as Array<{ torrent_url: string }>;
    assert.equal(stored.length, 1);
    assert.equal(/apikey=/i.test(stored[0].torrent_url), false);
    const delta = indexTorrentMod.exportTorrentIndexDelta({ since: 0, limit: 800 });
    assert.equal(JSON.stringify(delta).includes(TEST_PROWLARR_KEY), false);
    assert.equal(/apikey=/i.test(JSON.stringify(delta)), false);

    // Rows from older peers / older builds that still carry a key are scrubbed on merge
    indexTorrentMod.mergePeerTorrentIndexRows([
      {
        ...delta.rows[0],
        infoHash: `ext:${'e'.repeat(40)}`,
        title: 'Legacy Keyed Row 2001 720p',
        torrentUrl: `http://127.0.0.1:9696/3/download?apikey=${TEST_PROWLARR_KEY}&link=zz`,
      },
    ]);
    const legacy = dbMod
      .getDb()
      .prepare(`SELECT torrent_url FROM torrent_index WHERE title = ?`)
      .get('Legacy Keyed Row 2001 720p') as { torrent_url: string } | undefined;
    assert.equal(legacy?.torrent_url, 'http://127.0.0.1:9696/3/download?link=zz');

    // MCP tool output
    const mcpOut = await mcpMod.executeMcpTool('mediahub_discover', { source: 'torrents', query: 'keyed', limit: 5 });
    assert.equal(mcpOut.ok, true);
    assert.equal(JSON.stringify(mcpOut.payload).includes(TEST_PROWLARR_KEY), false);
    assert.equal(/apikey=/i.test(JSON.stringify(mcpOut.payload)), false);
  });

  it('torznab renderRss supports HTTPS .torrent enclosures, dual magneturl attrs, and BEP 52 64-hex infohashes', () => {
    const v2Hash = '0123456789abcdef'.repeat(4);
    const xml = torznabMod.renderRss('Test Open Bridge', [
      {
        title: 'Blender Open Movie [2160p]',
        guid: 'pt:1',
        torrentUrl: 'https://video.blender.org/download/torrents/sample-2160.torrent',
        size: 1_234_567,
        seeders: 42,
        leechers: 3,
        pubDate: 'Sun, 29 Nov 2026 00:00:00 GMT',
        categories: [2000, 2045],
        comments: 'https://video.blender.org/w/sample',
      },
      {
        title: 'Archive WebSeed + BEP52 Item',
        guid: 'ia:2',
        torrentUrl: 'https://archive.org/download/sample/sample_archive.torrent',
        magnet: `magnet:?xt=urn:btmh:1220${v2Hash}&dn=Sample`,
        infoHash: v2Hash,
        size: 9_876_543,
        seeders: 50,
        leechers: 1,
        pubDate: 'Sun, 29 Nov 2026 00:00:00 GMT',
        categories: [3000, 3040],
      },
    ]);

    assert.match(xml, /enclosure url="https:\/\/video\.blender\.org\/download\/torrents\/sample-2160\.torrent"/);
    assert.match(xml, /<comments>https:\/\/video\.blender\.org\/w\/sample<\/comments>/);
    assert.match(xml, /enclosure url="https:\/\/archive\.org\/download\/sample\/sample_archive\.torrent"/);
    assert.match(xml, new RegExp(`name="infohash" value="${v2Hash}"`));
    assert.match(xml, /name="magneturl" value="magnet:\?/);
  });

  it('buildArchiveSolrQuery excludes CDL borrow-only texts and sanitizes Solr operators', () => {
    const booksQ = torznabMod.buildArchiveSolrQuery('7020', 'C++ (2025): "Frankenstein" OR *');
    assert.match(booksQ.solrQuery, /NOT collection:\(inlibrary OR printdisabled OR lending\)/);
    assert.match(booksQ.solrQuery, /format:"Archive BitTorrent"/);
    assert.equal(booksQ.solrQuery.includes('*'), false);

    const flacQ = torznabMod.buildArchiveSolrQuery('3040', 'Grateful Dead');
    assert.match(flacQ.solrQuery, /collection:\(etree OR netlabels\)/);
    assert.match(flacQ.solrQuery, /format:"24bit Flac"/);
    assert.match(flacQ.solrQuery, /Grateful AND Dead/);
  });

  it('all four new open-media Torznab bridges advertise valid ?t=caps XML', async () => {
    const checks = [
      { path: '/torznab/archive?t=caps', expectTitle: 'Internet Archive (Open Media)', expectCat: 'id="3040"' },
      { path: '/torznab/librivox?t=caps', expectTitle: 'LibriVox (Public Domain Audiobooks)', expectCat: 'id="3030"' },
      { path: '/torznab/peertube?t=caps', expectTitle: 'Blender Studio PeerTube (Open Movies)', expectCat: 'id="2045"' },
      { path: '/torznab/fosstorrents?t=caps', expectTitle: 'FOSS Torrents (Open-Source Games &amp; ISOs)', expectCat: 'id="4050"' },
    ];
    for (const c of checks) {
      const r = await rawReq({ port: mainPort, reqPath: c.path });
      assert.equal(r.status, 200, `Expected 200 on ${c.path}`);
      assert.match(String(r.headers['content-type'] || ''), /application\/xml/i);
      assert.match(r.body, new RegExp(c.expectTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(r.body, new RegExp(c.expectCat));
    }
  });

  it('POST /api/hub/download/direct enforces SFW-only, SSRF, and executable extension guardrails', async () => {
    const adultRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/download/direct',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaType: 'adult', title: 'Test', directUrl: 'https://example.com/a.mp4' }),
    });
    assert.equal(adultRes.status, 400);

    const ssrfRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/download/direct',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaType: 'book', title: 'Test', directUrl: 'http://100.100.100.100:8443/secret.epub' }),
    });
    assert.equal(ssrfRes.status, 400);

    const exeRes = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/download/direct',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaType: 'game', title: 'BadGame', directUrl: 'https://example.com/installer.exe', format: 'exe' }),
    });
    assert.equal(exeRes.status, 400);
  });

  it('FEAT-1: the Torrent Index / Curated Playlists Grab body queues through POST /api/hub/download/grab', async () => {
    transRpcCalls = [];
    const hash = 'c'.repeat(40);
    // Exactly the body TorrentIndexView and CuratedPlaylistsView send.
    const res = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/download/grab',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnetUrl: `magnet:?xt=urn:btih:${hash}&dn=Grab+Test`, mediaType: 'movie', title: 'Grab Test 2001' }),
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(JSON.parse(res.body).ok, true);
    const add = transRpcCalls.find((c) => c.method === 'torrent-add');
    assert.ok(add, 'Grab must reach Transmission torrent-add');
    assert.match(String(add!.args.filename), new RegExp(`btih:${hash}`));
  });

  it('SEC-6: keyed custom Torznab sources keep their key server-side; local index results and the source list never show it', async () => {
    const secretMod = await import('../secretUrl.js');
    const customMod = await import('../customSources.js');
    const indexTorrentMod = await import('../torrentIndex.js');
    // Obvious placeholders, never real keys.
    const SOURCE_KEY = 'placeholder-custom-source-key';
    const URL_KEY = 'placeholder-url-embedded-key';

    // Pure helper: only the source's exact origin gets its key back, and never a second one.
    const srcs = [{ baseUrl: 'https://indexer.example/api/torznab', apiKey: SOURCE_KEY }];
    assert.equal(
      secretMod.withCustomSourceApiKey('https://indexer.example/dl/7?file=x', srcs),
      `https://indexer.example/dl/7?file=x&apikey=${SOURCE_KEY}`
    );
    assert.equal(secretMod.withCustomSourceApiKey('https://indexer.example/t.torrent', srcs), `https://indexer.example/t.torrent?apikey=${SOURCE_KEY}`);
    for (const other of [
      'https://evil.example/dl/7?file=x',
      'http://indexer.example/dl/7',
      'https://indexer.example:8443/dl/7',
      'https://indexer.example.evil.example/dl/7',
      'https://indexer.example/dl/7?apikey=already',
      'magnet:?xt=urn:btih:abc',
    ]) {
      assert.equal(secretMod.withCustomSourceApiKey(other, srcs), other, other);
    }
    assert.equal(secretMod.withCustomSourceApiKey('https://indexer.example/dl/7', [{ baseUrl: 'https://indexer.example' }]), 'https://indexer.example/dl/7');
    assert.equal(
      secretMod.maskSecretUrl(`https://u:p@feeds.example/t?q=1&apikey=${URL_KEY}#f`),
      `https://${secretMod.SECRET_MASK}@feeds.example/t?q=1&apikey=${secretMod.SECRET_MASK}#f`
    );

    // Grab from a keyed custom source: the hub fetches the .torrent with the key re-attached.
    customMod.upsertCustomSource({ name: 'Keyed Indexer', adapter: 'torznab', baseUrl: 'https://indexer.example/api/torznab', apiKey: SOURCE_KEY });
    const fetched: string[] = [];
    // queueTorrent fetches through safeFetch (SEC-14); swap its transport, URL checks and redirects still run.
    const safeFetchMod = await import('../safeFetch.js');
    safeFetchMod.setSafeFetchTransportForTests(async (url: string) => {
      if (/^https:\/\/(indexer|other)\.example\//.test(url)) {
        fetched.push(url);
        return new Response(Buffer.concat([Buffer.from('d8:announce'), Buffer.alloc(40, 0x61), Buffer.from('e')]), { status: 200 });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    try {
      // What a client sends back after a search: the stored, redacted link.
      await torrentMod.queueTorrent({ downloadUrl: 'https://indexer.example/dl/7?file=Keyed+Release', downloadDir: DOWNLOADS_DIR });
      await torrentMod.queueTorrent({ downloadUrl: 'https://other.example/dl/7?file=Other', downloadDir: DOWNLOADS_DIR });
    } finally {
      safeFetchMod.setSafeFetchTransportForTests(null);
    }
    assert.deepEqual(fetched, [
      `https://indexer.example/dl/7?file=Keyed+Release&apikey=${SOURCE_KEY}`,
      'https://other.example/dl/7?file=Other',
    ]);

    // A key typed into the source URL is masked for API readers; saving the masked URL back keeps it.
    const urlKeyed = customMod.upsertCustomSource({
      name: 'Url Keyed',
      adapter: 'torznab',
      baseUrl: `https://feeds.example/torznab?t=search&apikey=${URL_KEY}`,
    });
    const listed = customMod.listCustomSources();
    assert.equal(JSON.stringify(listed).includes(URL_KEY), false);
    assert.equal(JSON.stringify(listed).includes(SOURCE_KEY), false);
    const shown = listed.find((x) => x.id === urlKeyed.id)!;
    assert.equal(shown.baseUrl, `https://feeds.example/torznab?t=search&apikey=${secretMod.SECRET_MASK}`);
    customMod.updateCustomSource(urlKeyed.id, { baseUrl: shown.baseUrl, name: 'Url Keyed (renamed)' });
    const stored = customMod.getCustomSourceById(urlKeyed.id)!;
    assert.equal(stored.name, 'Url Keyed (renamed)');
    assert.equal(stored.baseUrl, `https://feeds.example/torznab?t=search&apikey=${URL_KEY}`);
    assert.throws(
      () => customMod.updateCustomSource(urlKeyed.id, { baseUrl: `https://feeds.example/other?apikey=${secretMod.SECRET_MASK}` }),
      /masked key/
    );
    const sourcesRes = await rawReq({ port: mainPort, reqPath: '/api/hub/sources' });
    assert.equal(sourcesRes.status, 200);
    assert.equal(sourcesRes.body.includes(URL_KEY), false);
    assert.equal(sourcesRes.body.includes(SOURCE_KEY), false);

    // Local index search output is redacted even for a row that somehow still carries a key.
    dbMod
      .getDb()
      .prepare(
        `INSERT INTO torrent_index (info_hash, title, clean_title, clean_title_norm, category, imdb_id, size_bytes, seeders, source, torrent_url, indexed_at)
         VALUES (?, ?, ?, ?, 'movie', 'tt7654321', ?, 25, 'custom:keyed-indexer', ?, ?)`
      )
      .run('d'.repeat(40), 'Raw Keyed Row 2003 1080p', 'Raw Keyed Row', 'raw keyed row', 2_000_000_000, `https://indexer.example/dl/9?apikey=${SOURCE_KEY}&file=r`, Date.now());
    const local = indexTorrentMod.findLocalReleasesForQuery({ q: 'Raw Keyed Row', cat: 'movie', imdbId: 'tt7654321' });
    const hit = local.find((r) => r.title === 'Raw Keyed Row 2003 1080p');
    assert.ok(hit);
    assert.equal(hit!.downloadUrl, 'https://indexer.example/dl/9?file=r');
    assert.equal(JSON.stringify(local).includes(SOURCE_KEY), false);
  });
});
