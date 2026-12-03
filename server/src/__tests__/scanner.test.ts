import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-scanner-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');

for (const d of [DATA_DIR, MEDIA_DIR, DOWNLOADS_DIR]) fs.mkdirSync(d, { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
// No TMDB key: the scanner must never ask TMDB, and must not re-probe unmatched videos on every scan.
process.env.TMDB_API_KEY = '';
process.env.NODE_ENV = 'test';

describe('library scanner (PERF-1 / COR-30)', () => {
  let dbMod: typeof import('../db.js');
  let scannerMod: typeof import('../scanner.js');
  const movieDir = path.join(MEDIA_DIR, 'Movies', 'Open Cinema Short (2001)');
  const moviePath = path.join(movieDir, 'Open.Cinema.Short.2001.mkv');

  before(async () => {
    dbMod = await import('../db.js');
    scannerMod = await import('../scanner.js');
    fs.mkdirSync(movieDir, { recursive: true });
    // Above the 25 MB sample-clip cut-off; truncate keeps it cheap to create.
    fs.writeFileSync(moviePath, '');
    fs.truncateSync(moviePath, 26 * 1024 * 1024);
  });

  after(() => {
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('probes an unmatched video once and skips it while it is unchanged', async () => {
    const first = await scannerMod.scanAllLibraries();
    assert.ok(first.addedOrUpdated >= 1);
    assert.equal(scannerMod.getScannerStatus().lastScan.probed, 1);
    assert.equal(scannerMod.getScannerStatus().lastScan.tmdbLookups, 0, 'no TMDB request without a key');

    const row = dbMod.getDb().prepare(`SELECT enriched FROM media_items WHERE file_path = ?`).get(moviePath) as { enriched: number };
    assert.equal(row.enriched, 0, 'stays unmatched without a TMDB key');

    const second = await scannerMod.scanAllLibraries();
    assert.equal(second.addedOrUpdated, 0, 'an unchanged unmatched movie is not re-processed');
    assert.equal(scannerMod.getScannerStatus().lastScan.probed, 0, 'and not re-probed');

    // A changed file is probed again.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(moviePath, later, later);
    const third = await scannerMod.scanAllLibraries();
    assert.equal(third.addedOrUpdated, 1);
    assert.equal(scannerMod.getScannerStatus().lastScan.probed, 1);
  });

  it('queues one follow-up scan for requests made during a scan instead of dropping them', async () => {
    const running = scannerMod.scanAllLibraries();
    const queuedA = scannerMod.scanAllLibraries();
    const queuedB = scannerMod.scanAllLibraries();
    assert.notEqual(running, queuedA);
    assert.equal(queuedA, queuedB, 'requests during a scan share one follow-up scan');
    assert.equal(scannerMod.getScannerStatus().rescanQueued, true);

    // A file that lands after the running scan started is indexed by the follow-up scan.
    const booksDir = path.join(MEDIA_DIR, 'Books');
    fs.mkdirSync(booksDir, { recursive: true });
    const bookPath = path.join(booksDir, 'Late Arrival.pdf');
    fs.writeFileSync(bookPath, '%PDF-1.4\n');

    await running;
    const result = await queuedA;
    assert.ok(result.scanned > 0, 'the follow-up scan really ran');
    const book = dbMod.getDb().prepare(`SELECT category FROM media_items WHERE file_path = ?`).get(bookPath) as { category: string } | undefined;
    assert.equal(book?.category, 'ebook');
    assert.equal(scannerMod.getScannerStatus().rescanQueued, false);
    assert.equal(scannerMod.getScannerStatus().scanning, false);
  });

  it('ignores watcher events from partial downloads and the incom staging folder', () => {
    const tor = path.join(DOWNLOADS_DIR, 'tor');
    const movies = path.join(MEDIA_DIR, 'Movies');
    const ignored = scannerMod.isIgnoredWatchEvent;
    assert.equal(ignored(tor, path.join('incom', 'Some.Release', 'file.mkv'), tor), true);
    assert.equal(ignored(tor, 'INCOM', tor), true);
    assert.equal(ignored(tor, path.join('Some.Release', 'file.mkv.part'), tor), true);
    assert.equal(ignored(tor, 'file.mkv.crdownload', tor), true);
    assert.equal(ignored(movies, path.join('.hidden', 'x.mkv'), tor), true);
    // Finished files, the complete-staging folder and nameless events still trigger a scan.
    assert.equal(ignored(tor, path.join('Some.Release', 'file.mkv'), tor), false);
    assert.equal(ignored(tor, path.join('comp', 'file.mkv'), tor), false);
    assert.equal(ignored(movies, path.join('incom', 'file.mkv'), tor), false, 'incom is only special inside Downloads/tor');
    assert.equal(ignored(tor, null, tor), false);
  });

  it('keeps rows and watch progress while a library root is missing, unreadable or a bare mount point (COR-6)', async () => {
    const db = dbMod.getDb();
    const booksDir = path.join(MEDIA_DIR, 'Books');
    const offlineDir = path.join(MEDIA_DIR, 'Books.offline');
    fs.mkdirSync(booksDir, { recursive: true });
    const names = ['Alpha Guide.pdf', 'Beta Notes.pdf', 'Gamma Atlas.pdf', 'Delta Primer.pdf'];
    const books = names.map((n) => path.join(booksDir, n));
    for (const b of books) fs.writeFileSync(b, '%PDF-1.4\n');
    await scannerMod.scanAllLibraries();
    const idOf = (fp: string) =>
      (db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(fp) as { id: string } | undefined)?.id;
    const watchedId = idOf(books[0])!;
    assert.ok(watchedId, 'book indexed');
    dbMod.upsertPlaybackProgress(watchedId, 120, 1000, undefined, 'test');
    const progressOf = (id: string) =>
      db.prepare(`SELECT position_sec FROM playback_state WHERE item_id = ?`).get(id) as { position_sec: number } | undefined;
    const countBooks = () =>
      (db.prepare(`SELECT COUNT(*) AS n FROM media_items WHERE category = 'ebook' AND COALESCE(archived_at, 0) = 0`).get() as { n: number }).n;
    const before = countBooks();
    assert.ok(before >= 4);

    // Root missing (drive unplugged): nothing is pruned.
    fs.renameSync(booksDir, offlineDir);
    await scannerMod.scanAllLibraries();
    assert.equal(countBooks(), before, 'rows under a missing root are kept');
    assert.equal(progressOf(watchedId)?.position_sec, 120, 'and so is their resume position');

    // Root present but completely empty while many items are indexed (bare mount point): nothing is pruned.
    fs.mkdirSync(booksDir);
    await scannerMod.scanAllLibraries();
    assert.equal(countBooks(), before, 'an unexpectedly empty root is treated as offline');
    assert.equal(progressOf(watchedId)?.position_sec, 120);

    // Drive back: everything is still there.
    fs.rmdirSync(booksDir);
    fs.renameSync(offlineDir, booksDir);
    await scannerMod.scanAllLibraries();
    assert.equal(countBooks(), before);

    // A file deleted from a readable root: no progress -> row dropped; progress -> archived stub keeps it.
    fs.rmSync(books[1]);
    fs.rmSync(books[0]);
    await scannerMod.scanAllLibraries();
    assert.equal(idOf(books[1]), undefined, 'a missing file without progress is pruned');
    const stub = db.prepare(`SELECT file_path, archived_at FROM media_items WHERE id = ?`).get(watchedId) as
      | { file_path: string; archived_at: number }
      | undefined;
    assert.ok(stub && stub.file_path.startsWith('archived://') && stub.archived_at > 0, 'a missing file with progress is archived');
    assert.equal(progressOf(watchedId)?.position_sec, 120, 'its progress is kept');
    const completed = db.prepare(`SELECT completed FROM playback_state WHERE item_id = ?`).get(watchedId) as { completed: number };
    assert.equal(completed.completed, 0, 'pruning never marks the item watched');

    // The same file comes back at the same path: the row is revived with its progress, and the scan does not fail.
    fs.writeFileSync(books[0], '%PDF-1.4\n');
    await scannerMod.scanAllLibraries();
    assert.equal(idOf(books[0]), watchedId);
    assert.equal(progressOf(watchedId)?.position_sec, 120);
    const revived = db.prepare(`SELECT archived_at FROM media_items WHERE id = ?`).get(watchedId) as { archived_at: number };
    assert.equal(Number(revived.archived_at || 0), 0);
  });

  it('drops rows when a staging folder is emptied; the empty-root guard is for library roots only (COR-6)', async () => {
    const db = dbMod.getDb();
    const staging = path.join(MEDIA_DIR, 'Game Downloads');
    fs.mkdirSync(staging, { recursive: true });
    const staged = ['One Setup.msi', 'Two Setup.msi', 'Three Setup.msi'].map((n) => path.join(staging, n));
    for (const f of staged) fs.writeFileSync(f, 'x');
    await scannerMod.scanAllLibraries();
    const count = () =>
      staged.filter((f) => db.prepare(`SELECT 1 FROM media_items WHERE file_path = ?`).get(f)).length;
    assert.equal(count(), 3, 'staged installers indexed');
    for (const f of staged) fs.rmSync(f);
    await scannerMod.scanAllLibraries();
    assert.equal(count(), 0, 'an emptied staging folder is not mistaken for an offline drive');
  });

  it('does not create library folders on an empty or missing custom media root (COR-6 / ENG-V3)', () => {
    const custom = path.join(TEST_ROOT, 'mount-point');
    assert.equal(scannerMod.mayCreateLibraryFolders(custom, true), false, 'missing custom root');
    fs.mkdirSync(custom);
    assert.equal(scannerMod.mayCreateLibraryFolders(custom, true), false, 'bare, empty mount point');
    fs.mkdirSync(path.join(custom, 'Movies'));
    assert.equal(scannerMod.mayCreateLibraryFolders(custom, true), true, 'custom root with content');
    assert.equal(scannerMod.mayCreateLibraryFolders(path.join(TEST_ROOT, 'nope'), false), true, 'default layout is created as before');
  });

  it('indexes a file that reappears at a path whose id a renamed row still carries (COR-34)', async () => {
    const db = dbMod.getDb();
    const dir = path.join(MEDIA_DIR, 'Movies', 'Return Film (2003)');
    const original = path.join(dir, 'Return.Film.2003.mkv');
    const renamed = path.join(dir, 'Return Film (2003).mkv');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(original, '');
    fs.truncateSync(original, 26 * 1024 * 1024);
    await scannerMod.scanAllLibraries();
    const first = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(original) as { id: string };
    assert.ok(first?.id);

    // The organizer renames the file and keeps the row (and its id); then the file shows up again at the old path.
    fs.renameSync(original, renamed);
    dbMod.migrateMediaFilePath(original, renamed);
    fs.writeFileSync(original, '');
    fs.truncateSync(original, 26 * 1024 * 1024 + 512);
    const lateBook = path.join(MEDIA_DIR, 'Books', 'After The Conflict.pdf');
    fs.mkdirSync(path.dirname(lateBook), { recursive: true });
    fs.writeFileSync(lateBook, '%PDF-1.4\n');

    await scannerMod.scanAllLibraries();
    const atRenamed = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(renamed) as { id: string };
    const atOriginal = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(original) as { id: string } | undefined;
    assert.equal(atRenamed.id, first.id, 'the renamed row keeps its id');
    assert.ok(atOriginal, 'the returning file is indexed');
    assert.notEqual(atOriginal.id, first.id);
    assert.ok(db.prepare(`SELECT 1 FROM media_items WHERE file_path = ?`).get(lateBook), 'later files are still indexed');

    // A second scan keeps the derived id stable.
    await scannerMod.scanAllLibraries();
    const again = db.prepare(`SELECT id FROM media_items WHERE file_path = ?`).get(original) as { id: string };
    assert.equal(again.id, atOriginal.id);
  });

  it('reads 1x02, season-folder, absolute and dated episode names instead of collapsing them to S01E01 (COR-5)', async () => {
    const tv = path.join(MEDIA_DIR, 'TV');
    const files: Array<[string, number, number]> = [
      [path.join(tv, 'Cross Show', 'Cross.Show.2x05.mkv'), 2, 5],
      [path.join(tv, 'Cross Show', 'Season 03', 'E07.mkv'), 3, 7],
      [path.join(tv, 'Cross Show', 'Season 03', 'S03E08.mkv'), 3, 8],
      [path.join(tv, 'Anime Show', '[Group] Anime Show - 12 [1080p].mkv'), 1, 12],
      [path.join(tv, 'Daily Show', 'Daily.Show.2024.03.09.mkv'), 2024, 309],
    ];
    for (const [p] of files) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, '');
      fs.truncateSync(p, 26 * 1024 * 1024);
    }
    await scannerMod.scanAllLibraries();
    const db = dbMod.getDb();
    for (const [p, season, episode] of files) {
      const row = db.prepare(`SELECT season_num, episode_num FROM media_items WHERE file_path = ?`).get(p) as
        | { season_num: number; episode_num: number }
        | undefined;
      assert.deepEqual(row && [row.season_num, row.episode_num], [season, episode], path.basename(p));
    }
    const shows = db
      .prepare(`SELECT title FROM media_items WHERE category = 'tv_show' ORDER BY title`)
      .all()
      .map((r: any) => r.title);
    assert.deepEqual(shows, ['Anime Show', 'Cross Show', 'Daily Show']);
    const daily = db.prepare(`SELECT title FROM media_items WHERE file_path = ?`).get(files[4][0]) as { title: string };
    assert.equal(daily.title, '2024-03-09');
  });
});
