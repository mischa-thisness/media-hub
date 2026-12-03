import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { sessionFetch } from './localSessionHeader.js';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-catalog-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const TEST_PEER_TOKEN = 'test_peer_shared_index_token_99887766';
fs.writeFileSync(
  path.join(DATA_DIR, 'secrets.json'),
  JSON.stringify({ peerToken: TEST_PEER_TOKEN, nodeName: 'node-a', nodeLabel: 'Node A', peers: [] }),
  'utf8'
);

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.NODE_ENV = 'test';

describe('MediaHub Local FTS5 Torrent Index, Critic Aggregators & Curated Playlists', () => {
  let dbMod: typeof import('../db.js');
  let indexMod: typeof import('../torrentIndex.js');
  let listsMod: typeof import('../curatedLists.js');
  let appMod: typeof import('../index.js');

  let mainServer: http.Server;
  let mainPort = 0;

  before(async () => {
    dbMod = await import('../db.js');
    indexMod = await import('../torrentIndex.js');
    listsMod = await import('../curatedLists.js');
    appMod = await import('../index.js');

    // Seed local IMDb ratings for join verification
    const db = dbMod.getDb();
    db.prepare(`INSERT OR REPLACE INTO imdb_ratings (imdb_id, rating, votes) VALUES (?, ?, ?)`).run('tt15239678', 8.5, 580000);
    db.prepare(`INSERT OR REPLACE INTO imdb_ratings (imdb_id, rating, votes) VALUES (?, ?, ?)`).run('tt11280740', 8.7, 290000);

    const app = appMod.createApp();
    mainServer = http.createServer(app);
    await new Promise<void>((resolve) =>
      mainServer.listen(0, '127.0.0.1', () => {
        mainPort = (mainServer.address() as any).port;
        resolve();
      })
    );
  });

  after(async () => {
    if (mainServer) {
      await new Promise<void>((resolve) => mainServer.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('parseReleaseMetadata accurately parses 4K HDR REMUX, TV episodes, books, audiobooks, music, and games', () => {
    const mov = indexMod.parseReleaseMetadata('Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10+.HEVC-GROUP');
    assert.equal(mov.category, 'movie');
    assert.equal(mov.cleanTitle, 'Dune Part Two');
    assert.equal(mov.year, 2024);
    assert.equal(mov.quality, '4K REMUX');
    assert.equal(mov.hdr, 'DV HDR');
    assert.equal(mov.codec, 'x265');

    const tv = indexMod.parseReleaseMetadata('Severance.S02E03.1080p.WEB-DL.x265-NTb');
    assert.equal(tv.category, 'tv');
    assert.equal(tv.cleanTitle, 'Severance');
    assert.equal(tv.seasonNum, 2);
    assert.equal(tv.episodeNum, 3);
    assert.equal(tv.quality, '1080p');

    const ab = indexMod.parseReleaseMetadata('Project Hail Mary - Andy Weir Unabridged Audiobook M4B');
    assert.equal(ab.category, 'audiobook');
    assert.equal(ab.quality, 'M4B');

    const eb = indexMod.parseReleaseMetadata('The Three-Body Problem - Cixin Liu [EPUB]');
    assert.equal(eb.category, 'book');
    assert.equal(eb.quality, 'EPUB');

    const mus = indexMod.parseReleaseMetadata('Radiohead - OK Computer (1997) [FLAC 24bit]');
    assert.equal(mus.category, 'music');
    assert.equal(mus.quality, 'FLAC');

    const gm = indexMod.parseReleaseMetadata('Baldur Gate 3 v4.1 PC Game Repack');
    assert.equal(gm.category, 'game');
  });

  it('indexes torrents into SQLite FTS5, auto-joins IMDb ratings, strips adult/XXX, and supports search/filter/sort', async () => {
    const res = indexMod.upsertIndexedTorrents([
      {
        infoHash: 'a'.repeat(40),
        title: 'Dune Part Two 2024 2160p WEB-DL DV HDR x265',
        category: 'movie',
        imdbId: 'tt15239678',
        year: 2024,
        sizeBytes: 12_500_000_000,
        seeders: 420,
        leechers: 45,
        source: 'custom:movies',
      },
      {
        infoHash: 'b'.repeat(40),
        title: 'Dune Part Two 2024 1080p BluRay x264',
        category: 'movie',
        imdbId: 'tt15239678',
        year: 2024,
        sizeBytes: 3_200_000_000,
        seeders: 600,
        leechers: 90,
        source: 'custom:dht',
      },
      {
        infoHash: 'c'.repeat(40),
        title: 'Severance S01E01 1080p WEB-DL x265',
        category: 'tv',
        imdbId: '11280740',
        year: 2022,
        sizeBytes: 1_800_000_000,
        seeders: 185,
        source: 'custom:tv',
      },
      {
        infoHash: 'd'.repeat(40),
        title: 'Project Hail Mary - Andy Weir Unabridged Audiobook M4B',
        category: 'audiobook',
        sizeBytes: 620_000_000,
        seeders: 95,
        source: 'custom:dht',
      },
      // Must be rejected by strict SFW-only boundary!
      {
        infoHash: 'e'.repeat(40),
        title: 'Blocked XXX Adult Sample 1080p',
        category: 'movie',
        seeders: 999,
        source: 'prowlarr:test',
      },
      {
        infoHash: 'f'.repeat(40),
        title: 'Explicit Adult Title',
        category: 'adult',
        seeders: 999,
        source: 'prowlarr:test',
      },
    ]);

    assert.equal(res.upserted, 4);
    assert.equal(res.skippedAdult, 2);

    // Prowlarr harvester also enforces Cat 6000 XXX boundary
    const harvested = indexMod.harvestProwlarrReleases(
      [
        {
          title: 'Adult Scene Cat 6000',
          categories: [{ id: 6000, name: 'XXX' }],
          magnetUrl: `magnet:?xt=urn:btih:${'9'.repeat(40)}`,
          seeders: 500,
          indexer: 'TestIdx',
        },
        {
          title: 'Arrival 2016 2160p HDR10+ REMUX',
          categories: [{ id: 2000, name: 'Movies' }],
          magnetUrl: `magnet:?xt=urn:btih:${'1'.repeat(40)}`,
          seeders: 140,
          size: 48_000_000_000,
          indexer: 'Knaben',
        },
      ],
      'movies'
    );
    assert.equal(harvested, 1);

    // FTS5 search + quality filter + IMDb auto-join
    const fourK = await indexMod.searchTorrentIndex({ q: 'dune', quality: '4k', minImdb: 8.0 });
    assert.equal(fourK.total, 1);
    assert.equal(fourK.items[0].imdbRating, 8.5);
    assert.equal(fourK.items[0].imdbVotes, 580000);
    assert.equal(fourK.items[0].hdr, 'DV');
    assert.ok(fourK.items[0].magnetUrl.includes('&tr='), 'Returned magnets should be enriched with public trackers');

    // Sort by IMDb rating puts Severance (8.7) ahead of Dune (8.5)
    const byImdb = await indexMod.searchTorrentIndex({ sort: 'imdb', minImdb: 8.0 });
    assert.equal(byImdb.items[0].cleanTitle, 'Severance');
    assert.equal(byImdb.items[0].imdbRating, 8.7);

    // Instant local matching prefers 2160p DV HDR over 1080p when both are well-seeded
    const match = indexMod.findBestIndexedTorrent({ title: 'Dune: Part Two', year: '2024', imdbId: 'tt15239678', mediaType: 'movie' });
    assert.equal(match.matched, true);
    assert.equal(match.count, 2);
    assert.equal(match.best?.quality, '2160p');

    // Book/audiobook author-aware local match
    const bookMatch = indexMod.findBestIndexedTorrent({ title: 'Project Hail Mary', author: 'Andy Weir', mediaType: 'audiobook' });
    assert.equal(bookMatch.matched, true);
    assert.equal(bookMatch.best?.quality, 'M4B');
  });

  it('parses Metacritic, Rotten Tomatoes, MDBList, Book Marks RSS, Goodreads HTML, AniList, and Letterboxd/IMDb CSVs', () => {
    const mc = listsMod.parseMetacriticFinderJson(
      {
        data: {
          items: [
            {
              title: 'Anora',
              premiereYear: 2024,
              criticScoreSummary: { score: 91, reviewCount: 54, url: '/movie/anora/critic-reviews/' },
              image: { bucketPath: '/provider/1/anora.jpg' },
              description: 'Palme d Or winner',
            },
          ],
        },
      },
      'movie'
    );
    assert.equal(mc.length, 1);
    assert.equal(mc[0].criticScore, 91);
    assert.match(mc[0].posterUrl || '', /metacritic\.com\/a\/img\/catalog/);

    const rt = listsMod.parseRottenTomatoesHtml(
      `<rt-img src="https://resizing.flixster.com/poster.jpg"></rt-img>
       <a data-qa="discovery-media-list-item-caption" href="/m/past_lives">
         <rt-text slot="criticsScore"> 95%</rt-text>
         <rt-text slot="audienceScore"> 84%</rt-text>
         <rt-text data-qa="discovery-media-list-item-title">Past Lives</rt-text>
         <rt-text data-qa="discovery-media-list-item-start-date">Streaming 2023</rt-text>
       </a>`,
      'movie'
    );
    assert.equal(rt.length, 1);
    assert.equal(rt[0].title, 'Past Lives');
    assert.equal(rt[0].criticScore, 95);
    assert.equal(rt[0].audienceScore, 84);

    const bm = listsMod.parseBookMarksRss(
      `<rss><channel><item><link>https://bookmarks.reviews/best/</link><description><![CDATA[
        Fiction 1. Stations by Louise Kennedy (Riverhead) 13 Rave • 2 Positive
        2. The Taper Man by Nick Harkaway (Viking) 5 Rave • 1 Positive • 1 Mixed
      ]]></description></item></channel></rss>`
    );
    assert.equal(bm.length, 2);
    assert.equal(bm[0].title, 'Stations');
    assert.equal(bm[0].authorOrCreator, 'Louise Kennedy');
    assert.ok((bm[0].criticScore ?? 0) >= 95);

    const gr = listsMod.parseGoodreadsListHtml(
      `<tr itemscope itemtype="http://schema.org/Book">
         <td><img class="bookCover" src="https://i.gr-assets.com/books/123._SY75_.jpg" /></td>
         <td>
           <a class="bookTitle" href="/book/show/123"><span>Dune (Dune, #1)</span></a>
           <a class="authorName"><span>Frank Herbert</span></a>
           <span>4.27 avg rating &mdash; 1,450,000 ratings</span>
         </td>
       </tr>`,
      'book'
    );
    assert.equal(gr.length, 1);
    assert.equal(gr[0].title, 'Dune');
    assert.equal(gr[0].authorOrCreator, 'Frank Herbert');
    assert.ok(gr[0].posterUrl?.includes('_SY475_'));
    assert.equal(gr[0].audienceScore, 4.27);

    const lbCsv = listsMod.parsePastedList(
      `Date,Name,Year,Letterboxd URI\n2026-01-01,"Dune: Part Two",2024,https://boxd.it/x1\n2026-01-02,Arrival,2016,https://boxd.it/x2`,
      'movie'
    );
    assert.equal(lbCsv.detectedFormat, 'csv');
    assert.equal(lbCsv.items.length, 2);
    assert.equal(lbCsv.items[0].title, 'Dune: Part Two');
    assert.equal(lbCsv.items[0].criticSource, 'Letterboxd CSV');
  });

  it('imports external lists with SSRF protection, matches local + live torrents, and exposes catalog REST endpoints', async () => {
    // 1. SSRF guard must reject private/loopback/Tailscale URLs
    await assert.rejects(
      () => listsMod.importExternalPlaylist({ url: 'http://127.0.0.1:9696/api/v1/indexer' }),
      /Forbidden download URL host/i
    );
    await assert.rejects(
      () => listsMod.importExternalPlaylist({ url: 'http://100.64.0.42:8443/health' }),
      /Forbidden download URL host/i
    );

    // 2. Import pasted list via HTTP API -> Dune Part Two + Arrival should immediately match local SQLite index!
    const impResp = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/playlists/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Sci-Fi Masterpieces',
        mediaType: 'movie',
        rawText: 'Dune Part Two (2024)\nArrival (2016)\nUnmatched Film XYZ (2025)',
      }),
    });
    assert.equal(impResp.status, 200);
    const impData: any = await impResp.json();
    assert.equal(impData.ok, true);
    assert.equal(impData.itemCount, 3);
    assert.equal(impData.matchedCount, 2);

    // 3. Filter matched-only & sort by seeders via GET /api/hub/playlists/:id
    const detailResp = await sessionFetch(
      `http://127.0.0.1:${mainPort}/api/hub/playlists/${encodeURIComponent(impData.playlist.id)}?filter=matched&sort=seeders`
    );
    assert.equal(detailResp.status, 200);
    const detail: any = await detailResp.json();
    assert.equal(detail.items.length, 2);
    assert.equal(detail.items[0].title, 'Dune Part Two');
    assert.ok(detail.items[0].bestSeeders >= 420);

    // 4. Live match Stage 2 harvests a new release via mocked Prowlarr fn and marks the 3rd item matched!
    const liveMatch = await listsMod.matchPlaylistTorrents(impData.playlist.id, {
      live: true,
      limit: 5,
      fetchFn: (async () => new Response(JSON.stringify({ torrents: [] }), { status: 200 })) as typeof fetch,
      searchProwlarrFn: async (q) =>
        q.includes('Unmatched Film XYZ')
          ? [
              {
                guid: 'prow:xyz',
                title: 'Unmatched Film XYZ 2025 1080p WEB-DL x265',
                indexer: 'MockIdx',
                size: 2_400_000_000,
                seeders: 77,
                leechers: 5,
                magnetUrl: `magnet:?xt=urn:btih:${'7'.repeat(40)}`,
              },
            ]
          : [],
    });
    assert.equal(liveMatch.matchedCount, 3);
    assert.equal(liveMatch.newlyMatched, 1);

    // 5. Index REST stats & search work end-to-end
    const statsResp = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/index/stats`);
    const stats: any = await statsResp.json();
    assert.ok(stats.total >= 6);

    const searchResp = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/index/search?q=unmatched&category=movie`);
    const searchData: any = await searchResp.json();
    assert.equal(searchData.total, 1);
    assert.equal(searchData.items[0].seeders, 77);

    // 6. Built-in playlists exist and cannot be deleted; custom playlist deletes cleanly
    const plResp = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/playlists`);
    const plData: any = await plResp.json();
    assert.ok(plData.playlists.length >= 13);

    const delBuiltin = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/playlists/builtin:metacritic-movies`, { method: 'DELETE' });
    assert.equal(delBuiltin.status, 400);

    const delCustom = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/playlists/${encodeURIComponent(impData.playlist.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delCustom.status, 200);
  });

  it('shares torrent_index deltas and curated playlists across Peer Mesh with Bearer auth, zero ping-pong, and tombstone sync', async () => {
    const peerMod = await import('../peerMesh.js');
    const vaultMod = await import('../vault.js');

    // 1. Peer endpoints reject unauthenticated requests (401)
    const unauthIdx = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/peer/remote/torrent-index`);
    assert.equal(unauthIdx.status, 401);
    const unauthPl = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/peer/remote/playlists`);
    assert.equal(unauthPl.status, 401);

    // 2. Authenticated delta export paginates cleanly and reaches 0 remaining rows
    const authHdr = { Authorization: `Bearer ${TEST_PEER_TOKEN}` };
    const delta1: any = await sessionFetch(`http://127.0.0.1:${mainPort}/api/hub/peer/remote/torrent-index?since=0&limit=100`, {
      headers: authHdr,
    }).then((r) => r.json());
    assert.equal(delta1.ok, true);
    assert.ok(delta1.rows.length >= 6);
    assert.equal(delta1.hasMore, false);

    const delta2: any = await sessionFetch(
      `http://127.0.0.1:${mainPort}/api/hub/peer/remote/torrent-index?since=${delta1.nextSince}&afterId=${delta1.nextAfterId}&limit=100`,
      { headers: authHdr }
    ).then((r) => r.json());
    assert.equal(delta2.rows.length, 0);

    // 3. Mock remote peer serving shared torrent_index + curated playlist + adult filter check
    const peerSyncTs = Date.now() + 5000;
    let peerIndexRequests = 0;
    const mockPeer = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${TEST_PEER_TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/api/hub/peer/remote/torrent-index') {
        peerIndexRequests++;
        const since = Number(u.searchParams.get('since') || 0);
        const rows =
          since < peerSyncTs
            ? [
                {
                  infoHash: '2'.repeat(40),
                  title: 'Blade Runner 2049 2017 2160p UHD HDR x265',
                  category: 'movie',
                  imdbId: 'tt1856101',
                  tmdbId: 335984,
                  year: 2017,
                  quality: '2160p',
                  hdr: 'HDR',
                  codec: 'x265',
                  sizeBytes: 9_800_000_000,
                  seeders: 310,
                  leechers: 22,
                  source: 'custom:movies',
                  magnetUrl: `magnet:?xt=urn:btih:${'2'.repeat(40)}`,
                  torrentUrl: '',
                  posterUrl: '',
                  imdbRating: 8.0,
                  imdbVotes: 650000,
                  seasonNum: null,
                  episodeNum: null,
                  publishedAt: peerSyncTs - 1000,
                  indexedAt: peerSyncTs,
                },
                {
                  infoHash: '3'.repeat(40),
                  title: 'Blocked XXX Adult Scene',
                  category: 'adult',
                  imdbId: '',
                  tmdbId: null,
                  year: 2026,
                  quality: '1080p',
                  hdr: '',
                  codec: '',
                  sizeBytes: 1_000_000_000,
                  seeders: 500,
                  leechers: 10,
                  source: 'prowlarr:bad',
                  magnetUrl: `magnet:?xt=urn:btih:${'3'.repeat(40)}`,
                  torrentUrl: '',
                  posterUrl: '',
                  imdbRating: null,
                  imdbVotes: 0,
                  seasonNum: null,
                  episodeNum: null,
                  publishedAt: peerSyncTs,
                  indexedAt: peerSyncTs,
                },
              ]
            : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            rows,
            hasMore: false,
            nextSince: peerSyncTs,
            nextAfterId: 2,
            total: 1,
            lastSyncedAt: peerSyncTs,
          })
        );
        return;
      }
      if (u.pathname === '/api/hub/peer/remote/playlists') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            playlists: [
              {
                id: 'custom:peer-shared-1',
                slug: 'peer-shared-1',
                name: 'Peer Shared Criterion List',
                description: 'Synced from peer without re-scraping',
                sourceType: 'mdblist',
                sourceUrl: 'https://mdblist.com/lists/example/criterion/json',
                mediaType: 'movie',
                badge: 'MDBList',
                isBuiltin: false,
                itemCount: 1,
                matchedCount: 1,
                lastSyncedAt: peerSyncTs,
                createdAt: peerSyncTs - 500,
                items: [
                  {
                    position: 1,
                    itemKey: 'movie:tmdb:335984',
                    mediaType: 'movie',
                    title: 'Blade Runner 2049',
                    authorOrCreator: '',
                    year: '2017',
                    tmdbId: 335984,
                    imdbId: 'tt1856101',
                    posterUrl: null,
                    backdropUrl: null,
                    overview: '',
                    criticScore: 81,
                    criticSource: 'MC 81',
                    imdbRating: 8.0,
                    imdbVotes: 650000,
                    audienceScore: null,
                    externalUrl: '',
                    torrentStatus: 'matched',
                    bestSeeders: 310,
                    bestQuality: '2160p HDR',
                    bestSizeBytes: 9_800_000_000,
                    bestSource: 'custom:movies',
                    bestMagnet: `magnet:?xt=urn:btih:${'2'.repeat(40)}`,
                    bestTorrentUrl: '',
                    torrentCount: 1,
                    matchedAt: peerSyncTs,
                  },
                ],
              },
            ],
            tombstones: [],
          })
        );
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mockPeer.listen(0, '127.0.0.1', () => resolve()));
    const mockPeerPort = (mockPeer.address() as any).port;

    // Configure mock peer in vault
    const v = vaultMod.getVault();
    const prevPeers = [...v.peers];
    v.peers = [{ name: 'peer-b', label: 'Peer B', url: `http://127.0.0.1:${mockPeerPort}`, token: TEST_PEER_TOKEN }];

    try {
      const firstPull = await peerMod.syncSharedIndexesWithPeers();
      assert.equal(firstPull.syncedPeers, 1);
      assert.equal(firstPull.torrentRowsMerged, 1); // SFW Blade Runner merged, adult row stripped!
      assert.equal(firstPull.playlistsMerged, 1);

      // Verify local index inherited Blade Runner 2049 + peer lastSyncedAt (preventing duplicate upstream download!)
      const st = indexMod.getTorrentIndexStats();
      assert.ok(st.lastSyncedAt >= peerSyncTs);
      const found = await indexMod.searchTorrentIndex({ q: 'Blade Runner 2049', quality: '4k' });
      assert.equal(found.total, 1);
      assert.equal(found.items[0].seeders, 310);

      // Verify shared playlist arrived with matched torrent intact
      const sharedPl = listsMod.getCuratedPlaylistDetail('custom:peer-shared-1');
      assert.ok(sharedPl);
      assert.equal(sharedPl!.items.length, 1);
      assert.equal(sharedPl!.items[0].bestQuality, '2160p HDR');

      // Second pull transfers 0 duplicate rows (cursor advanced!)
      const secondPull = await peerMod.syncSharedIndexesWithPeers();
      assert.equal(secondPull.torrentRowsMerged, 0);
      assert.equal(secondPull.playlistsMerged, 0);
      assert.ok(peerIndexRequests >= 2);

      // Deleting the custom playlist locally creates a tombstone that prevents resurrection on next peer sync!
      assert.equal(listsMod.deleteCuratedPlaylist('custom:peer-shared-1'), true);
      const thirdPull = await peerMod.syncSharedIndexesWithPeers();
      assert.equal(thirdPull.playlistsMerged, 0);
      assert.equal(listsMod.getCuratedPlaylistDetail('custom:peer-shared-1'), null);
    } finally {
      v.peers = prevPeers;
      await new Promise<void>((resolve) => mockPeer.close(() => resolve()));
    }
  });

  it('prevents rotating-URL ext: duplicates, blocks fake-seeder malware repacks, and collapses legacy duplicates', async () => {
    // 1. Fake 480 MB game repack claiming 45,000 seeders must be rejected
    assert.equal(indexMod.isSuspiciousFakeTorrent('Forza Horizon 6 [PC Game Repack]', 'game', 480_000_000, 45000), true);
    assert.equal(indexMod.isSuspiciousFakeTorrent('Forza Horizon 6 [PC Game Repack]', 'game', 65_000_000_000, 4500), false);

    // 2. Two Prowlarr releases with DIFFERENT rotating proxy downloadUrls for the same title+size must deduplicate to 1 row
    const r1 = indexMod.upsertIndexedTorrents([
      {
        title: 'Project Hail Mary (2026) 1080p WEB-DL',
        category: 'movie',
        sizeBytes: 6_800_000_000,
        seeders: 2500,
        source: 'prowlarr:BigFANGroup',
        guid: 'http://127.0.0.1:9696/5/download?apikey=aaa&link=nonce1',
        torrentUrl: 'http://127.0.0.1:9696/5/download?apikey=aaa&link=nonce1',
      },
      {
        title: 'Project Hail Mary (2026) 1080p WEB-DL',
        category: 'movie',
        sizeBytes: 6_800_000_000,
        seeders: 2622,
        source: 'prowlarr:BigFANGroup',
        guid: 'http://127.0.0.1:9696/5/download?apikey=aaa&link=nonce2',
        torrentUrl: 'http://127.0.0.1:9696/5/download?apikey=aaa&link=nonce2',
      },
      {
        title: 'Forza Horizon 6 (v354.221) [PC Game Repack]',
        category: 'game',
        sizeBytes: 492_000_000,
        seeders: 49151,
        source: 'custom:dht',
        infoHash: '9'.repeat(40),
        magnetUrl: `magnet:?xt=urn:btih:${'9'.repeat(40)}`,
      },
    ]);
    assert.equal(r1.upserted, 2); // Upserted twice into SAME single row; fake repack skipped!
    const found = await indexMod.searchTorrentIndex({ q: 'Project Hail Mary', source: 'prowlarr:BigFANGroup' });
    assert.equal(found.total, 1);
    assert.equal(found.items[0].seeders, 2622);
    const fakeCheck = await indexMod.searchTorrentIndex({ q: 'Forza Horizon 6' });
    assert.equal(fakeCheck.total, 0);

    // 3. Verify cleanupTorrentIndexQuality() collapses legacy duplicate ext:* rows
    const db = dbMod.getDb();
    db.prepare(
      `INSERT INTO torrent_index (info_hash, title, clean_title, clean_title_norm, category, size_bytes, seeders, source, torrent_url, indexed_at)
       VALUES ('ext:legacydup1', 'Legacy Dup Film (2025) 1080p', 'Legacy Dup Film', 'legacy dup film', 'movie', 2000000000, 100, 'prowlarr:Test', 'https://example.com/1', 1000),
              ('ext:legacydup2', 'Legacy Dup Film (2025) 1080p', 'Legacy Dup Film', 'legacy dup film', 'movie', 2000000000, 500, 'prowlarr:Test', 'https://example.com/2', 2000)`
    ).run();
    const cleaned = indexMod.cleanupTorrentIndexQuality();
    assert.ok(cleaned.removedDuplicates >= 1);
    const afterDup = await indexMod.searchTorrentIndex({ q: 'Legacy Dup Film' });
    assert.equal(afterDup.total, 1);
    assert.equal(afterDup.items[0].seeders, 500);
  });

  it('excludes low-quality CAM/TS releases from movie matching and honors near-end playback completion', () => {
    // CAM / HDCAM / TS / Telesync / Screener must be detected without false positives
    assert.equal(indexMod.isLowQualityCamTitle('New Theater Movie 2026 HDCAM x264'), true);
    assert.equal(indexMod.isLowQualityCamTitle('Big Blockbuster 2026 1080p HDTS Clean Audio'), true);
    assert.equal(indexMod.isLowQualityCamTitle('Action Film 2026 720p TS x264-LINE'), true);
    assert.equal(indexMod.isLowQualityCamTitle('Drama Film 2026 TELESYNC x264'), true);
    assert.equal(indexMod.isLowQualityCamTitle('Oscar Film 2026 DVDSCR x264'), true);

    assert.equal(indexMod.isLowQualityCamTitle('The Camera Man 2024 1080p WEB-DL DTS-HD'), false);
    assert.equal(indexMod.isLowQualityCamTitle('James Cameron Abyss 1989 2160p Remux'), false);
    assert.equal(indexMod.isLowQualityCamTitle('Blade Runner 2099 S01E01 1080p WEB-DL DDP5.1'), false);

    // CAM-only movie in local index should NOT report as matched for curated lists / availability
    indexMod.upsertIndexedTorrents([
      {
        title: 'CamOnly Movie 2026 1080p HDCAM x264',
        category: 'movie',
        sizeBytes: 1_500_000_000,
        seeders: 900,
        source: 'custom:dht',
        infoHash: '7'.repeat(40),
        magnetUrl: `magnet:?xt=urn:btih:${'7'.repeat(40)}`,
      },
    ]);
    const camOnlyMatch = indexMod.findBestIndexedTorrent({ title: 'CamOnly Movie', year: '2026', mediaType: 'movie' });
    assert.equal(camOnlyMatch.matched, false);

    // Once a clean WEB-DL exists alongside the CAM, findBestIndexedTorrent selects the clean WEB-DL
    indexMod.upsertIndexedTorrents([
      {
        title: 'CamOnly Movie 2026 1080p WEB-DL x265',
        category: 'movie',
        sizeBytes: 3_400_000_000,
        seeders: 120,
        source: 'custom:movies',
        infoHash: '8'.repeat(40),
        magnetUrl: `magnet:?xt=urn:btih:${'8'.repeat(40)}`,
      },
    ]);
    const cleanMatch = indexMod.findBestIndexedTorrent({ title: 'CamOnly Movie', year: '2026', mediaType: 'movie' });
    assert.equal(cleanMatch.matched, true);
    assert.match(cleanMatch.best?.title || '', /WEB-DL/);

    // Finishing within the final 3 minutes of a 62-minute episode marks it completed automatically
    const db = dbMod.getDb();
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, file_path, duration_sec, added_at)
       VALUES ('ep_test_credits', 'tv_episode', 'Test Credits Ep', 'test credits ep', '/tmp/test.mkv', 3750, 1000)`
    ).run();
    dbMod.upsertPlaybackProgress('ep_test_credits', 3600, 3750, undefined, 'iina');
    const updated = dbMod.getMediaById('ep_test_credits');
    assert.equal(updated?.completed, true);
  });

  it('manages user-configured custom sources with SSRF/SFW guards, bulk JSON import, and dynamic /torznab/custom/:id caps', async () => {
    const customMod = await import('../customSources.js');

    // Starts completely clean out of the box (zero hardcoded third-party commercial mirrors)
    assert.equal(customMod.listCustomSources().length, 0);
    assert.equal(customMod.getBookMirrorUrls().length, 0);

    // Blocks SSRF private/metadata URLs and adult source labels
    assert.throws(() =>
      customMod.upsertCustomSource({
        name: 'Bad SSRF',
        adapter: 'movie-json-api',
        baseUrl: 'http://169.254.169.254/latest',
      })
    );
    assert.throws(() =>
      customMod.upsertCustomSource({
        name: 'Bad NSFW Index',
        adapter: 'torznab',
        baseUrl: 'https://example.org/torznab',
      })
    );

    const base = `http://127.0.0.1:${mainPort}`;
    const createRes = await sessionFetch(`${base}/api/hub/sources`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Community Movie Mirror',
        adapter: 'movie-json-api',
        baseUrl: 'https://movies-mirror.example',
        category: 'movie',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    assert.equal(created.ok, true);
    assert.equal(created.source.id, 'community-movie-mirror');

    // Dynamic Torznab bridge advertises valid capabilities XML for the custom source
    const capsRes = await sessionFetch(`${base}/torznab/custom/community-movie-mirror?t=caps`);
    assert.equal(capsRes.status, 200);
    const capsXml = await capsRes.text();
    assert.match(capsXml, /<caps>/);
    assert.match(capsXml, /Community Movie Mirror/);

    // Bulk JSON import adds book mirror + redacts API keys on GET
    const impRes = await sessionFetch(`${base}/api/hub/sources/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sources: [
          { name: 'My Book Mirror', adapter: 'book-mirror-md5', baseUrl: 'https://books-mirror.example' },
          { name: 'My Torznab', adapter: 'torznab', baseUrl: 'https://indexer.example/torznab', apiKey: 'secret-demo-key' },
        ],
      }),
    });
    assert.equal(impRes.status, 200);
    const imp = (await impRes.json()) as any;
    assert.equal(imp.imported, 2);

    const listRes = await sessionFetch(`${base}/api/hub/sources`);
    const listed = (await listRes.json()) as any;
    assert.equal(listed.configuredCount, 3);
    assert.equal(listed.bookMirrorCount, 1);
    const tz = listed.sources.find((s: any) => s.id === 'my-torznab');
    assert.equal(tz?.apiKey, '••••••••');

    // Delete cleanly
    const delRes = await sessionFetch(`${base}/api/hub/sources/community-movie-mirror`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const capsAfter = await sessionFetch(`${base}/torznab/custom/community-movie-mirror?t=caps`);
    assert.equal(capsAfter.status, 404);
  });
});
