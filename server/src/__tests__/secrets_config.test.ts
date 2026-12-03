import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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

describe('SEC-21 TMDB credentials stay out of URLs; the agent token can be stored as a digest', () => {
  let vault: typeof import('../vault.js');
  let mcp: typeof import('../mcp.js');
  const SECRETS_FILE = path.join(process.env.MEDIAHUB_DATA_DIR!, 'secrets.json');
  // Shaped like a v4 read access token (three base64url parts) but made up; joined at run time so secret
  // scanners do not report a fixture as a leaked JWT.
  const FAKE_READ_TOKEN = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ0ZXN0LXBsYWNlaG9sZGVyIn0', 'dGVzdC1wbGFjZWhvbGRlci1zaWc'].join('.');
  const FAKE_V3_KEY = 'test-tmdb-v3-placeholder';

  before(async () => {
    vault = await import('../vault.js');
    mcp = await import('../mcp.js');
  });

  after(() => {
    delete process.env.TMDB_API_KEY;
    delete process.env.TMDB_READ_ACCESS_TOKEN;
    try {
      fs.rmSync(SECRETS_FILE, { force: true });
    } catch {}
    vault?.resetVaultCache();
  });

  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void> | void) => {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vault.resetVaultCache();
    try {
      await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      vault.resetVaultCache();
    }
  };

  it('sends a read access token as a Bearer header and strips api_key from the URL', async () => {
    await withEnv({ TMDB_READ_ACCESS_TOKEN: FAKE_READ_TOKEN, TMDB_API_KEY: FAKE_V3_KEY }, () => {
      const out = vault.tmdbAuth('https://api.themoviedb.org/3/search/movie?api_key=leftover&query=Arrival');
      assert.equal(/api_key/i.test(out.url), false);
      assert.equal(new URL(out.url).searchParams.get('query'), 'Arrival');
      assert.equal(new Headers(out.init.headers).get('authorization'), `Bearer ${FAKE_READ_TOKEN}`);
    });
    // A v4 token pasted into tmdbApiKey is recognised by its shape.
    await withEnv({ TMDB_READ_ACCESS_TOKEN: undefined, TMDB_API_KEY: FAKE_READ_TOKEN }, () => {
      const out = vault.tmdbAuth('https://api.themoviedb.org/3/movie/603');
      assert.equal(out.url.includes(FAKE_READ_TOKEN), false);
      assert.equal(new Headers(out.init.headers).get('authorization'), `Bearer ${FAKE_READ_TOKEN}`);
    });
  });

  it('keeps a legacy v3 key working, and leaves other hosts untouched', async () => {
    await withEnv({ TMDB_READ_ACCESS_TOKEN: undefined, TMDB_API_KEY: FAKE_V3_KEY }, () => {
      assert.equal(vault.hasTmdbCredentials(), true);
      const out = vault.tmdbAuth('https://api.themoviedb.org/3/movie/603?language=en-US');
      assert.equal(new URL(out.url).searchParams.get('api_key'), FAKE_V3_KEY);
      assert.equal(new Headers(out.init.headers).get('authorization'), null);
      const other = vault.tmdbAuth('https://api.themoviedb.org.attacker.example/3/movie/603');
      assert.equal(other.url, 'https://api.themoviedb.org.attacker.example/3/movie/603');
    });
    await withEnv({ TMDB_READ_ACCESS_TOKEN: undefined, TMDB_API_KEY: undefined }, () => {
      assert.equal(vault.hasTmdbCredentials(), false);
    });
  });

  it('fetchJson adds the TMDB credentials itself', async () => {
    const realFetch = globalThis.fetch;
    const seen: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      seen.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
      return new Response('{"results":[]}', { status: 200 });
    }) as typeof fetch;
    try {
      await withEnv({ TMDB_READ_ACCESS_TOKEN: FAKE_READ_TOKEN, TMDB_API_KEY: undefined }, async () => {
        await vault.fetchJson('https://api.themoviedb.org/3/trending/movie/week?language=en-US');
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url.includes(FAKE_READ_TOKEN), false);
    assert.equal(seen[0].auth, `Bearer ${FAKE_READ_TOKEN}`);
  });

  it('accepts agentRemoteTokenSha256 in place of the plain agent token', async () => {
    const token = 'test-agent-token-placeholder-0123456789';
    const digest = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
    fs.writeFileSync(SECRETS_FILE, JSON.stringify({ agentRemoteTokenSha256: digest }));
    await withEnv({ MEDIAHUB_MCP_TOKEN: undefined }, () => {
      assert.equal(vault.getAgentRemoteToken(), '');
      assert.equal(vault.isAgentRemoteTokenConfigured(), true);
      const req = (auth: string) => ({ headers: { authorization: auth } }) as any;
      assert.equal(mcp.hasValidAgentBearerToken(req(`Bearer ${token}`)), true);
      assert.equal(mcp.hasValidAgentBearerToken(req('Bearer test-wrong-token')), false);
      assert.equal(mcp.hasValidAgentBearerToken(req('')), false);
      assert.equal(mcp.getSanitizedConfig().agent_remote_auth_configured, true);
    });
    fs.rmSync(SECRETS_FILE, { force: true });
  });

  it('COR-13: reads a secrets.json that starts with a UTF-8 BOM and warns about one that does not parse', async () => {
    fs.writeFileSync(SECRETS_FILE, `\uFEFF${JSON.stringify({ tmdbApiKey: FAKE_V3_KEY, nodeName: 'bom-node' }, null, 2)}\r\n`);
    await withEnv({ TMDB_API_KEY: undefined, TMDB_READ_ACCESS_TOKEN: undefined }, () => {
      const v = vault.getVault();
      assert.equal(v.tmdbApiKey, FAKE_V3_KEY);
      assert.equal(v.nodeName, 'bom-node');
    });

    fs.writeFileSync(SECRETS_FILE, '{ "tmdbApiKey": ');
    const warnings: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      assert.equal(vault.readJson(SECRETS_FILE), null);
      assert.equal(vault.readJson(path.join(process.env.MEDIAHUB_DATA_DIR!, 'missing.json')), null);
    } finally {
      console.warn = realWarn;
    }
    assert.equal(warnings.length, 1, 'one warning for the broken file, none for a missing one');
    assert.match(warnings[0], /secrets\.json is not valid JSON/);
    fs.rmSync(SECRETS_FILE, { force: true });
  });
});

after(async () => {
  try {
    (await import('../db.js')).getDb()?.close();
  } catch {}
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});
