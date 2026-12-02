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
});
