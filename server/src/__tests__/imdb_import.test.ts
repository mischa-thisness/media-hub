import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Isolated data dir BEFORE dynamic imports: never touch a real MediaHub database.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-imdb-test-'));
process.env.MEDIAHUB_DATA_DIR = path.join(TEST_ROOT, 'data');
fs.mkdirSync(process.env.MEDIAHUB_DATA_DIR, { recursive: true });
process.env.NODE_ENV = 'test';

describe('IMDb dataset import (COR-8)', () => {
  let dbMod: typeof import('../db.js');
  let ratingsMod: typeof import('../ratings.js');

  before(async () => {
    dbMod = await import('../db.js');
    ratingsMod = await import('../ratings.js');
  });

  after(() => {
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('never leaves a transaction open while other code on the shared connection runs', async () => {
    const db = dbMod.getDb();
    const total = 60_000; // three write batches, so the writer yields twice
    const ids: string[] = [];
    const ratings: number[] = [];
    const votes: number[] = [];
    for (let i = 0; i < total; i++) {
      ids.push(`tt${String(i).padStart(7, '0')}`);
      ratings.push(7.5);
      votes.push(100 + i);
    }

    const otherWriterErrors: unknown[] = [];
    let otherWrites = 0;
    const timer = setInterval(() => {
      // What upsertIndexedTorrents and friends do: their own BEGIN…COMMIT on the same connection.
      try {
        db.exec('BEGIN');
        db.prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('cor8_probe', ?)`).run(String(otherWrites));
        db.exec('COMMIT');
        otherWrites++;
      } catch (err) {
        otherWriterErrors.push(err);
        try { db.exec('ROLLBACK'); } catch {}
      }
    }, 0);
    const written = await ratingsMod.writeImdbRatings(ids, ratings, votes);
    await new Promise((resolve) => setTimeout(resolve, 5));
    clearInterval(timer);

    assert.equal(written, total);
    assert.deepEqual(otherWriterErrors, []);
    const count = db.prepare(`SELECT count(*) AS c FROM imdb_ratings`).get() as { c: number };
    assert.equal(count.c, total);
    const probe = db.prepare(`SELECT value FROM kv_meta WHERE key = 'cor8_probe'`).get() as { value?: string } | undefined;
    assert.ok(probe?.value !== undefined, 'the concurrent writer committed its own row');
    assert.deepEqual(ratingsMod.lookupLocalImdbRating('tt0000042'), {
      rating: 7.5,
      votes: 142,
      url: 'https://www.imdb.com/title/tt0000042/',
    });
  });
});
