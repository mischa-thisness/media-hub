import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

// Isolated temp tree: the organizer moves and trashes files, so it must never see a real library.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-organizer-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
const TOR_DIR = path.join(DOWNLOADS_DIR, 'tor');
const MOVIES_DIR = path.join(MEDIA_DIR, 'Movies');
const TV_DIR = path.join(MEDIA_DIR, 'TV');
const TRASH_DIR = path.join(TEST_ROOT, 'trash');

fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_TRASH_DIR = TRASH_DIR;
process.env.NODE_ENV = 'test';
// No TMDB lookups from this suite: names come from the file names alone.
process.env.TMDB_API_KEY = '';

type TransmissionMode = 'ok' | 'http500' | 'garbage';

const BIG = 26 * 1024 * 1024; // above the organizer's 25 MB sample-clip threshold

function writeFile(p: string, size = 16): string {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(Math.min(size, 16), 1));
  if (size > 16) fs.truncateSync(p, size);
  return p;
}

function resetTree() {
  for (const d of [MEDIA_DIR, DOWNLOADS_DIR, TRASH_DIR]) fs.rmSync(d, { recursive: true, force: true });
  for (const d of [MOVIES_DIR, TV_DIR, TOR_DIR, TRASH_DIR]) fs.mkdirSync(d, { recursive: true });
}

function trashCount(): number {
  return fs.existsSync(TRASH_DIR) ? fs.readdirSync(TRASH_DIR).length : 0;
}

describe('Media organizer', () => {
  let organizer: typeof import('../organizer.js');
  let torrentMod: typeof import('../torrentClient.js');
  let dbMod: typeof import('../db.js');

  let mockServer: http.Server;
  let mode: TransmissionMode = 'ok';
  let mockTorrents: any[] = [];
  let requiredAuth = '';
  let seenAuth: string[] = [];

  before(async () => {
    mockServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seenAuth.push(String(req.headers.authorization || ''));
        if (requiredAuth && req.headers.authorization !== requiredAuth) {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          res.end('Unauthorized');
          return;
        }
        if (mode === 'http500') {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('boom');
          return;
        }
        if (mode === 'garbage') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: 'success', arguments: {} }));
          return;
        }
        const parsed = body ? JSON.parse(body) : {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (parsed.method === 'torrent-get') {
          res.end(JSON.stringify({ result: 'success', arguments: { torrents: mockTorrents } }));
        } else {
          res.end(JSON.stringify({ result: 'success', arguments: {} }));
        }
      });
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    process.env.TRANSMISSION_RPC_URL = `http://127.0.0.1:${(mockServer.address() as any).port}/transmission/rpc`;

    dbMod = await import('../db.js');
    torrentMod = await import('../torrentClient.js');
    organizer = await import('../organizer.js');
  });

  beforeEach(() => {
    mode = 'ok';
    mockTorrents = [];
    requiredAuth = '';
    seenAuth = [];
    delete process.env.TRANSMISSION_RPC_USERNAME;
    delete process.env.TRANSMISSION_RPC_PASSWORD;
    resetTree();
  });

  after(async () => {
    if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  describe('pure helpers', () => {
    it('parseMediaHint reads TV episodes, site prefixes, season folders and years', () => {
      const cases: Array<[string, Partial<ReturnType<typeof organizer.parseMediaHint>>]> = [
        [path.join(TOR_DIR, 'Show.Name.S01E02.1080p.WEB-DL.mkv'), { title: 'Show Name', season: 1, episode: 2, isTv: true, year: '' }],
        [path.join(TOR_DIR, 'www.UIndex.org    -    Show Name S02E10 720p.mkv'), { title: 'Show Name', season: 2, episode: 10, isTv: true }],
        [path.join(TV_DIR, 'The Show (2019)', 'Season 01', 'The.Show.S01E03.mkv'), { title: 'The Show', year: '2019', season: 1, episode: 3, isTv: true }],
        [path.join(TOR_DIR, 'Doctor.Who.2005.S01E01.720p.mkv'), { title: 'Doctor Who', year: '2005', season: 1, episode: 1, isTv: true }],
        [path.join(TOR_DIR, 'Long.Run.S03E104.mkv'), { title: 'Long Run', season: 3, episode: 104, isTv: true }],
        [
          path.join(TOR_DIR, 'Movie.Title.2021.2160p.UHD.BluRay.x265-GRP', 'Movie.Title.2021.2160p.UHD.BluRay.x265-GRP.mkv'),
          { title: 'Movie Title', year: '2021', season: null, episode: null, isTv: false },
        ],
        [path.join(TOR_DIR, 'Some.Film.1999.1080p.mkv'), { title: 'Some Film', year: '1999', isTv: false }],
        [path.join(TOR_DIR, 'www.site.net - Other Film (2010) [1080p]', 'other.mkv'), { title: 'Other Film', year: '2010', isTv: false }],
        [path.join(MOVIES_DIR, 'Untitled Home Video.mkv'), { title: 'Untitled Home Video', year: '', isTv: false }],
        // COR-5: other episode names
        [path.join(TOR_DIR, 'Show Name 1x05 HDTV.mkv'), { title: 'Show Name', season: 1, episode: 5, isTv: true, episodeKind: 'x' }],
        [path.join(TV_DIR, 'Bare Show (2020)', 'Season 02', 'S02E07.mkv'), { title: 'Bare Show', year: '2020', season: 2, episode: 7, episodeKind: 'sxe' }],
        [path.join(TV_DIR, 'Folder Show', 'Season 03', '04 - The Title.mkv'), { title: 'Folder Show', season: 3, episode: 4, episodeKind: 'season-folder' }],
        [path.join(TV_DIR, 'Anime Show', '[Group] Anime Show - 105 [1080p].mkv'), { title: 'Anime Show', season: 1, episode: 105, episodeKind: 'absolute' }],
        [path.join(TV_DIR, 'Daily Show', 'Daily.Show.2024.01.05.720p.mkv'), { title: 'Daily Show', season: 2024, episode: 105, episodeKind: 'date' }],
        // A resolution is not an episode, and loose patterns are not used outside TV.
        [path.join(MOVIES_DIR, 'Wide.Film.2015.1920x1080.mkv'), { title: 'Wide Film', year: '2015', isTv: false }],
        [path.join(MOVIES_DIR, 'Film Part - 2.mkv'), { isTv: false }],
      ];
      for (const [input, expected] of cases) {
        const got = organizer.parseMediaHint(input);
        for (const [k, v] of Object.entries(expected)) {
          assert.equal((got as any)[k], v, `${path.basename(input)} -> ${k}`);
        }
      }
    });

    it('extractQualityTag builds resolution, source, HDR and codec tags', () => {
      const cases: Array<[string, string | undefined, string | undefined, string]> = [
        ['Movie.2021.2160p.UHD.BluRay.REMUX.HDR.HEVC.mkv', undefined, undefined, ' [2160p REMUX HDR HEVC]'],
        ['Show.S01E01.1080p.WEB-DL.DV.x265.mkv', undefined, undefined, ' [1080p WEB-DL DV HEVC]'],
        ['Film.4K.WEBRip.x264.mkv', undefined, undefined, ' [2160p WEBRip H.264]'],
        ['Film.720p.BDRip.HDR10+.mkv', undefined, undefined, ' [720p BluRay HDR]'],
        ['plain.mkv', undefined, undefined, ''],
        ['x.mkv', '720p', 'AV1', ' [720p AV1]'],
      ];
      for (const [name, res, codec, expected] of cases) {
        assert.equal(organizer.extractQualityTag(name, res, codec), expected, name);
      }
    });

    it('sanitizeFilename removes characters that are illegal on Windows or macOS', () => {
      assert.equal(organizer.sanitizeFilename('Mission: Impossible'), 'Mission - Impossible');
      assert.equal(organizer.sanitizeFilename('AC/DC: Live'), 'AC - DC - Live');
      assert.equal(organizer.sanitizeFilename('..hidden name..'), 'hidden name');
      assert.equal(organizer.sanitizeFilename('A  *  B'), 'A - B');
    });

    it('getOrganizerIntervalMs defaults to 3 minutes, can be tuned and can be switched off', () => {
      assert.equal(organizer.getOrganizerIntervalMs(undefined), 3 * 60_000);
      assert.equal(organizer.getOrganizerIntervalMs(''), 3 * 60_000);
      assert.equal(organizer.getOrganizerIntervalMs('10'), 10 * 60_000);
      assert.equal(organizer.getOrganizerIntervalMs('0.25'), 60_000);
      assert.equal(organizer.getOrganizerIntervalMs('99999'), 1440 * 60_000);
      assert.equal(organizer.getOrganizerIntervalMs('nonsense'), 3 * 60_000);
      assert.equal(organizer.getOrganizerIntervalMs('0'), null);
      assert.equal(organizer.getOrganizerIntervalMs('off'), null);
    });
  });

  describe('Transmission state', () => {
    it('getActiveTorrentFiles reports ok:false instead of empty sets when the RPC fails', async () => {
      mode = 'http500';
      const failed = await torrentMod.getActiveTorrentFiles();
      assert.equal(failed.ok, false);
      assert.match(String(failed.error), /500/);

      mode = 'garbage';
      const malformed = await torrentMod.getActiveTorrentFiles();
      assert.equal(malformed.ok, false);
    });

    it('getActiveTorrentFiles keeps paused complete torrents as seeding and records torrent roots', async () => {
      mockTorrents = [
        { status: 0, percentDone: 1, downloadDir: MOVIES_DIR, files: [{ name: 'Paused.Movie.2020/Paused.Movie.2020.mkv' }] },
        { status: 4, percentDone: 0.4, downloadDir: TOR_DIR, files: [{ name: 'Single.File.mkv' }] },
      ];
      const state = await torrentMod.getActiveTorrentFiles();
      assert.equal(state.ok, true);
      assert.equal(state.seeding.has(path.resolve(MOVIES_DIR, 'Paused.Movie.2020', 'Paused.Movie.2020.mkv')), true);
      assert.equal(state.downloading.has(path.resolve(TOR_DIR, 'Single.File.mkv')), true);
      assert.equal(state.roots.has(path.resolve(MOVIES_DIR, 'Paused.Movie.2020')), true);
      assert.equal(state.roots.has(path.resolve(TOR_DIR, 'Single.File.mkv')), true);
    });

    it('sends Basic auth when an RPC login is configured and reports a 401 as unknown state', async () => {
      // Placeholder credentials for the mock server only.
      requiredAuth = `Basic ${Buffer.from('test-user:test-pass-placeholder').toString('base64')}`;

      const denied = await torrentMod.getActiveTorrentFiles();
      assert.equal(denied.ok, false);
      assert.match(String(denied.error), /401/);
      assert.equal(seenAuth.every((h) => h === ''), true);

      process.env.TRANSMISSION_RPC_USERNAME = 'test-user';
      process.env.TRANSMISSION_RPC_PASSWORD = 'test-pass-placeholder';
      const allowed = await torrentMod.getActiveTorrentFiles();
      assert.equal(allowed.ok, true);
      assert.equal(seenAuth[seenAuth.length - 1], requiredAuth);
    });
  });

  describe('runMediaOrganizer', () => {
    // Importing from Downloads/tor is an opt-in setting since v4.6.0; these tests exercise that path.
    beforeEach(() => {
      dbMod.setSetting('import_downloads_videos', 'true');
    });

    for (const failMode of ['http500', 'garbage'] as const) {
      it(`moves, clones and trashes nothing when Transmission answers ${failMode}`, async () => {
        mode = failMode;
        const release = writeFile(path.join(TOR_DIR, 'Movie.Name.2020.1080p.WEB-DL', 'Movie.Name.2020.1080p.WEB-DL.mkv'), BIG);
        const nfo = writeFile(path.join(TOR_DIR, 'Movie.Name.2020.1080p.WEB-DL', 'Movie.Name.nfo'));
        const leftover = writeFile(path.join(TOR_DIR, 'Old.Leftover', 'info.txt'));
        const inProgress = writeFile(path.join(MOVIES_DIR, 'Big.Pack.2019', 'Big.Pack.2019.mkv.part'), BIG);
        const loose = writeFile(path.join(TOR_DIR, 'Some Book.epub'));
        fs.mkdirSync(path.join(TV_DIR, 'Empty Show'), { recursive: true });

        const summary = await organizer.runMediaOrganizer();

        assert.equal(summary.skipped, 'transmission-unavailable');
        assert.equal(summary.moved + summary.renamed + summary.cloned + summary.duplicatesTrashed + summary.junkCleaned, 0);
        assert.deepEqual(summary.actions, []);
        for (const p of [release, nfo, leftover, inProgress, loose, path.join(TV_DIR, 'Empty Show')]) {
          assert.equal(fs.existsSync(p), true, `${p} must stay where it was`);
        }
        assert.equal(fs.existsSync(path.join(MEDIA_DIR, 'Books')), false);
        assert.equal(trashCount(), 0);
      });
    }

    it('cleanup never trashes torrent-owned, in-progress or non-junk folders, and only cleans orphaned leftovers', async () => {
      // In-progress multi-file grab straight into Movies: only *.part files exist, Transmission lists the final names.
      const inProgress = writeFile(path.join(MOVIES_DIR, 'Big.Pack.2019', 'Big.Pack.2019.Part1.mkv.part'), 1024);
      // Folder another tool is still writing (no torrent): partial files keep it.
      const otherPartial = writeFile(path.join(TOR_DIR, 'Browser.Download', 'file.iso.crdownload'));
      // Completed .ts release that is still seeding: folder and its .nfo/.txt must stay (seed completeness).
      const seedTs = writeFile(path.join(MOVIES_DIR, 'Recording.2018', 'Recording.2018.ts'), 2048);
      const seedNfo = writeFile(path.join(MOVIES_DIR, 'Recording.2018', 'Recording.2018.nfo'));
      const seedTxt = writeFile(path.join(TOR_DIR, 'Seeding.Release', 'Downloaded from site.txt'));
      writeFile(path.join(TOR_DIR, 'Seeding.Release', 'track01.opus'));
      // Paused, complete torrent with only junk left: still owned by Transmission.
      const pausedNfo = writeFile(path.join(TOR_DIR, 'Paused.Release', 'release.nfo'));
      mockTorrents = [
        {
          status: 4,
          percentDone: 0.3,
          downloadDir: MOVIES_DIR,
          files: [{ name: 'Big.Pack.2019/Big.Pack.2019.Part1.mkv' }, { name: 'Big.Pack.2019/Big.Pack.2019.Part2.mkv' }],
        },
        { status: 6, percentDone: 1, downloadDir: MOVIES_DIR, files: [{ name: 'Recording.2018/Recording.2018.ts' }, { name: 'Recording.2018/Recording.2018.nfo' }] },
        { status: 6, percentDone: 1, downloadDir: TOR_DIR, files: [{ name: 'Seeding.Release/track01.opus' }, { name: 'Seeding.Release/Downloaded from site.txt' }] },
        { status: 0, percentDone: 1, downloadDir: TOR_DIR, files: [{ name: 'Paused.Release/release.nfo' }] },
      ];

      // Orphans (Transmission no longer knows them).
      const isoDir = path.join(TOR_DIR, 'Disc.Image');
      const iso = writeFile(path.join(isoDir, 'disc.iso'));
      const isoNfo = writeFile(path.join(isoDir, 'info.nfo'));
      const leftoverDir = path.join(TOR_DIR, 'Old.Leftover');
      writeFile(path.join(leftoverDir, 'info.txt'));
      writeFile(path.join(leftoverDir, 'poster.jpg'));
      const staging = [path.join(TOR_DIR, 'incom'), path.join(TOR_DIR, 'comp')];
      for (const d of staging) fs.mkdirSync(d, { recursive: true });
      const userNotes = writeFile(path.join(MOVIES_DIR, 'User Notes', 'notes.txt'));
      const userShortcut = writeFile(path.join(MOVIES_DIR, 'Film (2001)', 'Trailer.url'));
      writeFile(path.join(MOVIES_DIR, 'Film (2001)', 'Film (2001).mkv'), 4096);
      const emptyTv = path.join(TV_DIR, 'Empty Show');
      fs.mkdirSync(emptyTv, { recursive: true });
      const oldMovieRelease = path.join(MOVIES_DIR, 'Old.Release.2010');
      writeFile(path.join(oldMovieRelease, 'Old.Release.2010.nfo'));
      writeFile(path.join(oldMovieRelease, 'poster.jpg'));
      const blurayDir = path.join(MOVIES_DIR, 'Blu.Ray.Remux', 'BDMV', 'STREAM');
      const m2ts = writeFile(path.join(blurayDir, '00001.m2ts'), 4096);

      const summary = await organizer.runMediaOrganizer();
      assert.equal(summary.skipped, undefined);

      for (const p of [inProgress, otherPartial, seedTs, seedNfo, seedTxt, pausedNfo, iso, userNotes, userShortcut, m2ts, ...staging]) {
        assert.equal(fs.existsSync(p), true, `${p} must not be trashed`);
      }
      for (const p of [isoNfo, leftoverDir, emptyTv, oldMovieRelease]) {
        assert.equal(fs.existsSync(p), false, `${p} should have been cleaned`);
      }
      assert.equal(summary.junkCleaned, 4);
      assert.equal(trashCount(), 4);
    });

    it('organizes an idle download once Transmission answers', async () => {
      const release = writeFile(path.join(TOR_DIR, 'Movie.Name.2020.1080p.WEB-DL', 'Movie.Name.2020.1080p.WEB-DL.mkv'), BIG);
      const summary = await organizer.runMediaOrganizer();
      assert.equal(summary.skipped, undefined);
      assert.equal(summary.moved, 1);
      const dst = path.join(MOVIES_DIR, 'Movie Name (2020)', 'Movie Name (2020) [1080p WEB-DL].mkv');
      assert.equal(fs.existsSync(dst), true);
      assert.equal(fs.existsSync(release), false);
    });

    it('lists a seeding download once and trashes its release copy after seeding stops (COR-4)', async () => {
      const releaseDir = path.join(MOVIES_DIR, 'Seed.Film.2022.1080p.WEB-DL');
      const release = writeFile(path.join(releaseDir, 'Seed.Film.2022.1080p.WEB-DL.mkv'), BIG);
      mockTorrents = [
        { status: 6, percentDone: 1, downloadDir: MOVIES_DIR, files: [{ name: 'Seed.Film.2022.1080p.WEB-DL/Seed.Film.2022.1080p.WEB-DL.mkv' }] },
      ];
      const dst = path.join(MOVIES_DIR, 'Seed Film (2022)', 'Seed Film (2022) [1080p WEB-DL].mkv');
      const activeSeedFilmRows = () =>
        (dbMod
          .getDb()
          .prepare(`SELECT file_path FROM media_items WHERE category = 'movie' AND COALESCE(archived_at, 0) = 0`)
          .all() as Array<{ file_path: string }>)
          .map((r) => r.file_path)
          .filter((p) => p.includes('Seed'));

      const first = await organizer.runMediaOrganizer();
      assert.equal(first.cloned, 1);
      assert.equal(fs.existsSync(release), true, 'seed copy stays while seeding');
      assert.equal(fs.existsSync(dst), true);
      assert.deepEqual(activeSeedFilmRows(), [dst], 'only the organized copy is a library item');

      const again = await organizer.runMediaOrganizer();
      assert.equal(again.cloned + again.duplicatesTrashed, 0);
      assert.equal(fs.existsSync(release), true);

      mockTorrents = [];
      const done = await organizer.runMediaOrganizer();
      assert.equal(done.duplicatesTrashed, 1);
      assert.equal(fs.existsSync(release), false, 'finished seed copy goes to the trash');
      assert.equal(fs.existsSync(releaseDir), false, 'empty release folder is cleaned up');
      assert.equal(fs.existsSync(dst), true, 'organized copy is kept');
    });

    it('does not trash an unrelated file that merely has the same target name (COR-4)', async () => {
      const dst = writeFile(path.join(MOVIES_DIR, 'Other Film (2019)', 'Other Film (2019) [720p].mkv'), BIG);
      const other = writeFile(path.join(MOVIES_DIR, 'Other.Film.2019.720p', 'Other.Film.2019.720p.mkv'), BIG + 1024);
      const summary = await organizer.runMediaOrganizer();
      assert.equal(summary.duplicatesTrashed, 0);
      assert.equal(fs.existsSync(dst), true);
      assert.equal(fs.existsSync(other), true);
    });

    it('renames 1x02 and season-folder episodes inside TV and never moves an episode into Movies (COR-5)', async () => {
      const nx = writeFile(path.join(TV_DIR, 'Cross Show', 'Cross.Show.1x05.720p.mkv'), BIG);
      const bare = writeFile(path.join(TV_DIR, 'Bare Show (2020)', 'Season 02', 'S02E07.mkv'), BIG);
      const anime = writeFile(path.join(TV_DIR, 'Anime Show', '[Group] Anime Show - 105 [1080p].mkv'), BIG);
      const daily = writeFile(path.join(TV_DIR, 'Daily Show', 'Daily.Show.2024.01.05.mkv'), BIG);
      const odd = writeFile(path.join(TV_DIR, 'Odd Show', 'Odd Show - Pilot.mkv'), BIG);

      await organizer.runMediaOrganizer();

      assert.equal(fs.existsSync(nx), false);
      assert.equal(fs.existsSync(path.join(TV_DIR, 'Cross Show', 'Season 01', 'Cross Show - S01E05 [720p].mkv')), true);
      assert.equal(fs.existsSync(path.join(TV_DIR, 'Bare Show (2020)', 'Season 02', 'Bare Show - S02E07.mkv')), true);
      assert.equal(fs.existsSync(bare), false);
      for (const p of [anime, daily, odd]) assert.equal(fs.existsSync(p), true, `${path.basename(p)} stays in place`);
      assert.deepEqual(fs.readdirSync(MOVIES_DIR), [], 'nothing from TV lands in Movies');
    });

    describe('quality-aware duplicates (COR-20)', () => {
      const season = path.join(TV_DIR, 'Show', 'Season 01');

      beforeEach(() => dbMod.setSetting('organizer_replace_upgrades', 'false'));

      it('qualityRank orders resolution first, then source, and reports unknown as 0', () => {
        const r = organizer.qualityRank;
        assert.ok(r('Film.2160p.WEB-DL.mkv') > r('Film.1080p.REMUX.mkv'));
        assert.ok(r('Film.1080p.BluRay.mkv') > r('Film.1080p.WEB-DL.mkv'));
        assert.ok(r('Show - S01E02 [1080p WEB-DL].mkv') > r('Show - S01E02 [720p].mkv'));
        assert.equal(r('Film.4K.mkv'), r('Film.2160p.mkv'));
        assert.equal(r('Show - S01E02.mkv'), 0);
        assert.equal(r('Show - S01E02.mkv', '4K UHD'), r('x.2160p.mkv'), 'ffprobe resolution is used when known');
      });

      it('organizes a better episode next to the old one instead of trashing it', async () => {
        const old = writeFile(path.join(season, 'Show - S01E02 [720p].mkv'), BIG);
        const better = writeFile(path.join(TOR_DIR, 'Show.S01E02.1080p.WEB-DL.mkv'), BIG);
        const summary = await organizer.runMediaOrganizer();
        assert.equal(summary.duplicatesTrashed, 0);
        assert.equal(fs.existsSync(better), false);
        assert.equal(fs.existsSync(path.join(season, 'Show - S01E02 [1080p WEB-DL].mkv')), true, 'better copy organized');
        assert.equal(fs.existsSync(old), true, 'old copy kept while replacing upgrades is off');
        assert.equal(trashCount(), 0);
      });

      it('trashes an equal or worse episode download and keeps both when quality is unknown', async () => {
        const kept = writeFile(path.join(season, 'Show - S01E02 [1080p].mkv'), BIG);
        const worse = writeFile(path.join(TOR_DIR, 'Show.S01E02.720p.mkv'), BIG);
        const untagged = writeFile(path.join(season, 'Show - S01E03.mkv'), BIG);
        const tagged = writeFile(path.join(TOR_DIR, 'Show.S01E03.1080p.mkv'), BIG);
        const summary = await organizer.runMediaOrganizer();
        assert.equal(summary.duplicatesTrashed, 1);
        assert.equal(fs.existsSync(worse), false);
        assert.equal(fs.existsSync(kept), true);
        assert.equal(fs.existsSync(untagged), true);
        assert.equal(fs.existsSync(tagged), false);
        assert.equal(fs.existsSync(path.join(season, 'Show - S01E03 [1080p].mkv')), true, 'unknown quality: both kept');
      });

      it('replaces a worse movie copy and its subtitles when organizer_replace_upgrades is on', async () => {
        dbMod.setSetting('organizer_replace_upgrades', 'true');
        const filmDir = path.join(MOVIES_DIR, 'Film (2020)');
        const old = writeFile(path.join(filmDir, 'Film (2020) [720p].mkv'), BIG);
        const oldSub = writeFile(path.join(filmDir, 'Film (2020) [720p].en.srt'));
        const better = writeFile(path.join(MOVIES_DIR, 'Film.2020.2160p.BluRay', 'Film.2020.2160p.BluRay.mkv'), BIG);
        const summary = await organizer.runMediaOrganizer();
        assert.equal(summary.upgradesReplaced, 1);
        assert.equal(fs.existsSync(better), false);
        assert.equal(fs.existsSync(path.join(filmDir, 'Film (2020) [2160p BluRay].mkv')), true);
        assert.equal(fs.existsSync(old), false, 'worse copy moved to the Trash');
        assert.equal(fs.existsSync(oldSub), false, 'its subtitle too');
      });

      it('never replaces the organized twin of a download that is still seeding', async () => {
        dbMod.setSetting('organizer_replace_upgrades', 'true');
        const filmDir = path.join(MOVIES_DIR, 'Seeded (2021)');
        const releaseDir = path.join(MOVIES_DIR, 'Seeded.2021.720p');
        writeFile(path.join(releaseDir, 'Seeded.2021.720p.mkv'), BIG);
        mockTorrents = [{ status: 6, percentDone: 1, downloadDir: MOVIES_DIR, files: [{ name: 'Seeded.2021.720p/Seeded.2021.720p.mkv' }] }];
        await organizer.runMediaOrganizer();
        const twin = path.join(filmDir, 'Seeded (2021) [720p].mkv');
        assert.equal(fs.existsSync(twin), true);

        writeFile(path.join(MOVIES_DIR, 'Seeded.2021.1080p', 'Seeded.2021.1080p.mkv'), BIG + 4096);
        const summary = await organizer.runMediaOrganizer();
        assert.equal(summary.upgradesReplaced ?? 0, 0);
        assert.equal(fs.existsSync(path.join(filmDir, 'Seeded (2021) [1080p].mkv')), true);
        assert.equal(fs.existsSync(twin), true, 'seeding twin is kept');
      });
    });

    it('leaves Downloads/tor alone (no import, no cleanup) while import_downloads_videos is off', async () => {
      dbMod.setSetting('import_downloads_videos', 'false');
      const release = writeFile(path.join(TOR_DIR, 'Movie.Name.2020.1080p.WEB-DL', 'Movie.Name.2020.1080p.WEB-DL.mkv'), BIG);
      const leftover = writeFile(path.join(TOR_DIR, 'Old.Leftover', 'info.txt'));
      const summary = await organizer.runMediaOrganizer();
      assert.equal(summary.skipped, undefined);
      assert.equal(summary.moved + summary.junkCleaned, 0);
      assert.equal(fs.existsSync(release), true);
      assert.equal(fs.existsSync(leftover), true);
      assert.equal(trashCount(), 0);
    });
  });
});
