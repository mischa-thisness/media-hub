import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Isolated data dir BEFORE importing anything that opens the database.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-secrets-config-'));
process.env.MEDIAHUB_DATA_DIR = path.join(TEST_ROOT, 'data');
process.env.MEDIAHUB_MEDIA_DIR = path.join(TEST_ROOT, 'Media');
process.env.MEDIAHUB_DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
fs.mkdirSync(process.env.MEDIAHUB_DATA_DIR, { recursive: true });
process.env.NODE_ENV = 'test';
delete process.env.METACRITIC_API_KEY;
delete process.env.TMDB_API_KEY;

const PLACEHOLDER_MC_KEY = 'test-metacritic-placeholder';

describe('SEC-15 Metacritic key comes from config, never from source or stored URLs', () => {
  let lists: typeof import('../curatedLists.js');
  let vault: typeof import('../vault.js');
  let dbMod: typeof import('../db.js');

  before(async () => {
    dbMod = await import('../db.js');
    vault = await import('../vault.js');
    lists = await import('../curatedLists.js');
  });

  after(() => {
    delete process.env.METACRITIC_API_KEY;
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('ships built-in source URLs without a key and scrubs a key stored by an earlier build', () => {
    for (const def of lists.BUILTIN_PLAYLISTS) {
      assert.equal(/[?&]api[-_]?key=/i.test(def.sourceUrl), false, `${def.id} must not embed an API key`);
    }
    lists.ensureBuiltinPlaylists();
    const db = dbMod.getDb();
    const legacy = `${lists.BUILTIN_PLAYLISTS.find((d) => d.id === 'builtin:metacritic-movies')!.sourceUrl}&apiKey=legacy-placeholder`;
    db.prepare(`UPDATE curated_playlists SET source_url = ? WHERE id = 'builtin:metacritic-movies'`).run(legacy);
    lists.ensureBuiltinPlaylists();
    const row = db.prepare(`SELECT source_url FROM curated_playlists WHERE id = 'builtin:metacritic-movies'`).get() as any;
    assert.equal(/apiKey=/i.test(row.source_url), false);
  });

  it('leaves Metacritic lists off when no key is configured', async () => {
    vault.resetVaultCache();
    assert.equal(lists.isMetacriticEnabled(), false);
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    await assert.rejects(() => lists.syncCuratedPlaylist('builtin:metacritic-movies', { fetchFn }), /Metacritic lists are off/);
    assert.equal(calls, 0, 'no request is made without a key');
  });

  it('adds the configured key only to the outgoing request, never to listed or peer-exported URLs', async () => {
    process.env.METACRITIC_API_KEY = PLACEHOLDER_MC_KEY;
    vault.resetVaultCache();
    try {
      assert.equal(lists.isMetacriticEnabled(), true);
      const requested: string[] = [];
      const fetchFn = (async (input: any) => {
        const url = String(input);
        requested.push(url);
        if (url.startsWith('https://backend.metacritic.com/')) {
          return new Response(JSON.stringify({ data: { items: [] } }), { status: 200 });
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch;
      await lists.syncCuratedPlaylist('builtin:metacritic-movies', { fetchFn });
      const mcUrl = new URL(requested.find((u) => u.startsWith('https://backend.metacritic.com/'))!);
      assert.equal(mcUrl.searchParams.get('apiKey'), PLACEHOLDER_MC_KEY);

      const listed = lists.listCuratedPlaylists();
      assert.equal(JSON.stringify(listed).includes(PLACEHOLDER_MC_KEY), false);
      const exported = lists.exportCuratedPlaylistsForPeer(0);
      assert.equal(JSON.stringify(exported).includes(PLACEHOLDER_MC_KEY), false);
      const stored = dbMod.getDb().prepare(`SELECT source_url FROM curated_playlists`).all() as any[];
      assert.equal(JSON.stringify(stored).includes(PLACEHOLDER_MC_KEY), false);
    } finally {
      delete process.env.METACRITIC_API_KEY;
      vault.resetVaultCache();
    }
  });
});
