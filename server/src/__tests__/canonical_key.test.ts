import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-ckey-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');

for (const d of [DATA_DIR, MEDIA_DIR, DOWNLOADS_DIR]) fs.mkdirSync(d, { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.NODE_ENV = 'test';

describe('stored canonical_key (PERF-17)', () => {
  let dbMod: typeof import('../db.js');
  let removalMod: typeof import('../mediaRemoval.js');

  const storedKey = (id: string): string | null => {
    const r = dbMod.getDb().prepare(`SELECT canonical_key FROM media_items WHERE id = ?`).get(id) as { canonical_key: string | null } | undefined;
    return r ? r.canonical_key : null;
  };

  before(async () => {
    dbMod = await import('../db.js');
    removalMod = await import('../mediaRemoval.js');
    const db = dbMod.getDb();
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, added_at)
       VALUES ('mov_1', 'movie', 'Open Film', 'open film', '2001', 4242, '/media/open-film.mkv', 1000)`
    ).run();
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, file_path, added_at)
       VALUES ('show_1', 'tv_show', 'Sample Show', 'sample show', '2010', 'virtual://tv/sample show', 1000)`
    ).run();
    db.prepare(
      `INSERT INTO media_items (id, category, parent_id, title, sort_title, subtitle, season_num, episode_num, file_path, added_at)
       VALUES ('ep_1', 'tv_episode', 'show_1', 'Pilot', 'pilot', 'Sample Show', 1, 2, '/media/sample-s01e02.mkv', 1000)`
    ).run();
  });

  after(() => {
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('backfills keys that match getCanonicalKeyForLocalItem and finds rows by index', () => {
    assert.equal(storedKey('mov_1'), null);
    assert.ok(dbMod.ensureCanonicalKeys() >= 3);
    assert.equal(dbMod.ensureCanonicalKeys(), 0);
    for (const id of ['mov_1', 'show_1', 'ep_1']) {
      assert.equal(storedKey(id), dbMod.getCanonicalKeyForLocalItem(dbMod.getMediaById(id)));
    }
    assert.equal(storedKey('ep_1'), 'title:tv:sample show:s1e2');
    assert.equal(dbMod.findLocalIdByCanonicalKey('tmdb:movie:4242'), 'mov_1');
    assert.equal(dbMod.findPlayableLocalByCanonicalKey('tmdb:movie:4242', 'movie')?.id, 'mov_1');
  });

  it('recomputes a row and its children when a key input changes', () => {
    // Enriching the show with a TMDB id changes the show key and every episode key under it.
    dbMod.getDb().prepare(`UPDATE media_items SET tmdb_id = 777 WHERE id = 'show_1'`).run();
    assert.equal(storedKey('show_1'), null);
    assert.equal(storedKey('ep_1'), null);
    // Unrelated column changes keep the stored key.
    dbMod.getDb().prepare(`UPDATE media_items SET size_bytes = 99 WHERE id = 'mov_1'`).run();
    assert.equal(storedKey('mov_1'), 'tmdb:movie:4242');

    assert.equal(dbMod.findLocalIdByCanonicalKey('tmdb:tv:777:s1e2'), 'ep_1');
    assert.equal(storedKey('show_1'), 'tmdb:tv:777');
    assert.equal(dbMod.findLocalIdByCanonicalKey('title:tv:sample show:s1e2'), null);
  });

  it('matches removal requests and archived snapshots through the stored key', () => {
    const byKey = removalMod.findLocalItemsMatchingRequest({ canonicalKey: 'tmdb:tv:777:s1e2', category: 'tv_episode' });
    assert.deepEqual(byKey.map((x) => x.id), ['ep_1']);
    const byTmdb = removalMod.findLocalItemsMatchingRequest({ category: 'movie', tmdbId: 4242, title: 'Something Else' });
    assert.deepEqual(byTmdb.map((x) => x.id), ['mov_1']);
    assert.deepEqual(removalMod.findLocalItemsMatchingRequest({ category: 'movie' }), []);

    // A snapshot for a title that is playable locally only merges the watched flag; it never adds a stub.
    const before = (dbMod.getDb().prepare(`SELECT COUNT(*) AS c FROM media_items`).get() as { c: number }).c;
    const merged = dbMod.upsertArchivedMediaItem({
      canonicalKey: 'tmdb:movie:4242',
      category: 'movie',
      title: 'Open Film',
      completed: true,
      playCount: 1,
      lastPlayedAt: Date.now(),
      archivedAt: Date.now(),
    });
    assert.equal(merged?.id, 'mov_1');
    assert.equal(merged?.completed, true);
    assert.equal(merged?.filesRemoved, false);
    const afterCount = (dbMod.getDb().prepare(`SELECT COUNT(*) AS c FROM media_items`).get() as { c: number }).c;
    assert.equal(afterCount, before);

    // An unknown title becomes an archived stub, and the next snapshot for it reuses that stub.
    const stub = dbMod.upsertArchivedMediaItem({
      canonicalKey: 'tmdb:movie:5151',
      category: 'movie',
      title: 'Archived Elsewhere',
      tmdbId: 5151,
      completed: true,
      playCount: 1,
      lastPlayedAt: Date.now(),
      archivedAt: Date.now(),
    });
    assert.ok(stub?.filesRemoved);
    const again = dbMod.upsertArchivedMediaItem({
      canonicalKey: 'tmdb:movie:5151',
      category: 'movie',
      title: 'Archived Elsewhere',
      tmdbId: 5151,
      completed: true,
      playCount: 2,
      lastPlayedAt: Date.now(),
      archivedAt: Date.now(),
    });
    assert.equal(again?.id, stub?.id);
  });
});
