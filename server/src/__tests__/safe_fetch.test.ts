import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { after, before, describe, it } from 'node:test';

// Isolated data dir BEFORE importing anything that opens the database.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-safe-fetch-'));
process.env.MEDIAHUB_DATA_DIR = path.join(TEST_ROOT, 'data');
process.env.MEDIAHUB_MEDIA_DIR = path.join(TEST_ROOT, 'Media');
process.env.MEDIAHUB_DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
fs.mkdirSync(process.env.MEDIAHUB_DATA_DIR, { recursive: true });
process.env.NODE_ENV = 'test';

describe('SEC-14 safeFetch: resolved-address SSRF guard, per-hop redirects, byte caps, peer playlist sources', () => {
  let sf: typeof import('../safeFetch.js');
  let lists: typeof import('../curatedLists.js');
  let dbMod: typeof import('../db.js');
  let server: http.Server;
  let port = 0;

  before(async () => {
    dbMod = await import('../db.js');
    sf = await import('../safeFetch.js');
    lists = await import('../curatedLists.js');
    server = http.createServer((req, res) => {
      if (req.url === '/gzip') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
        res.end(zlib.gzipSync('hello from a vetted socket'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('plain');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as any).port;
  });

  after(async () => {
    sf?.setSafeFetchTransportForTests(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('vets every resolved address and hands the socket only the vetted ones', async () => {
    const fake = (addrs: Array<{ address: string; family: number }>) => (_h: string, cb: any) => cb(null, addrs);
    const run = (lookup: any, options: any) =>
      new Promise<{ err: any; args: any[] }>((resolve) => lookup('list.example', options, (err: any, ...args: any[]) => resolve({ err, args })));

    const pub = [{ address: '93.184.216.34', family: 4 }];
    let r = await run(sf.createVettedLookup(false, fake(pub)), { family: 0 });
    assert.equal(r.err, null);
    assert.deepEqual(r.args, ['93.184.216.34', 4]);
    r = await run(sf.createVettedLookup(false, fake(pub)), { all: true });
    assert.deepEqual(r.args[0], pub);

    for (const bad of ['127.0.0.1', '192.168.1.20', '10.0.0.5', '100.100.100.100', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) {
      r = await run(sf.createVettedLookup(false, fake([...pub, { address: bad, family: bad.includes(':') ? 6 : 4 }])), { all: true });
      assert.ok(r.err instanceof sf.BlockedAddressError, `${bad} must be refused`);
    }
    r = await run(sf.createVettedLookup(true, fake([{ address: '127.0.0.1', family: 4 }])), {});
    assert.equal(r.err, null, 'the local Prowlarr exception may resolve to loopback');
  });

  it('refuses a hostname that resolves to loopback on the real socket path, and decodes gzip when allowed', async () => {
    const { nodeTransport } = sf.__safeFetchTesting;
    await assert.rejects(
      () => nodeTransport(new URL(`http://localhost:${port}/gzip`), { method: 'GET', headers: new Headers(), allowPrivate: false }),
      (err: any) => err instanceof sf.BlockedAddressError
    );
    const ok = await nodeTransport(new URL(`http://localhost:${port}/gzip`), { method: 'GET', headers: new Headers(), allowPrivate: true });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'hello from a vetted socket');
  });

  it('re-validates every redirect hop, refuses non-http targets, caps bodies and strips credentials across origins', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const routes: Record<string, () => Response> = {
      'https://public.example/to-loopback': () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1400/status' } }),
      'https://public.example/to-file': () => new Response(null, { status: 302, headers: { location: 'file:///etc/hosts' } }),
      'https://public.example/to-other': () => new Response(null, { status: 302, headers: { location: 'https://other.example/list' } }),
      'https://other.example/list': () => new Response('Arrival (2016)', { status: 200 }),
      'https://public.example/loop': () => new Response(null, { status: 302, headers: { location: '/loop' } }),
      'https://public.example/big': () => new Response('x'.repeat(5000), { status: 200 }),
    };
    sf.setSafeFetchTransportForTests(async (url, init) => {
      seen.push({ url, auth: new Headers(init.headers).get('authorization') });
      const route = routes[url];
      if (!route) throw new Error(`unexpected ${url}`);
      return route();
    });
    try {
      await assert.rejects(() => sf.safeFetch('https://public.example/to-loopback'), /Forbidden download URL host/);
      await assert.rejects(() => sf.safeFetch('https://public.example/to-file'), /unsupported scheme/);
      await assert.rejects(() => sf.safeFetch('https://public.example/loop'), /Too many redirects/);
      await assert.rejects(() => sf.safeFetch('http://192.168.1.1/'), /Forbidden download URL host/);

      seen.length = 0;
      const followed = await sf.safeFetch('https://public.example/to-other', { headers: { Authorization: 'Bearer placeholder' } });
      assert.equal(await followed.text(), 'Arrival (2016)');
      assert.equal(followed.url, 'https://other.example/list');
      assert.deepEqual(seen.map((s) => s.auth), ['Bearer placeholder', null]);

      await assert.rejects(
        () => sf.safeFetch('https://public.example/to-other', { allowUrl: (u) => u.hostname === 'public.example' }),
        /host not allowed/
      );
      const manual = await sf.safeFetch('https://public.example/to-loopback', { redirect: 'manual' });
      assert.equal(manual.status, 302);
      assert.equal(manual.headers.get('location'), 'http://127.0.0.1:1400/status');

      const big = await sf.safeFetch('https://public.example/big', { maxBytes: 1000 });
      await assert.rejects(() => big.text());
    } finally {
      sf.setSafeFetchTransportForTests(null);
    }
  });

  it('queries user-configured custom sources through safeFetch, so a redirect to loopback is refused', async () => {
    const idx = await import('../torrentIndex.js');
    const seen: string[] = [];
    sf.setSafeFetchTransportForTests(async (url) => {
      seen.push(url);
      if (url.startsWith('https://indexer.example/')) {
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:1400/status' } });
      }
      throw new Error(`unexpected ${url}`);
    });
    try {
      const src = { id: 'custom-x', name: 'X', baseUrl: 'https://indexer.example/api', adapter: 'torznab', category: 'all' } as any;
      // The adapters swallow fetch errors and return no rows; what matters is that loopback was never fetched.
      assert.deepEqual(await idx.queryTorznabSource(src, 'arrival'), []);
      assert.deepEqual(await idx.queryRssMagnetSource({ ...src, adapter: 'rss-magnet' }, 'arrival'), []);
      assert.ok(seen.length >= 2);
      assert.ok(seen.every((u) => u.startsWith('https://indexer.example/')), seen.join(', '));
    } finally {
      sf.setSafeFetchTransportForTests(null);
    }
  });

  it('relays only media-like Content-Types from peers onto the hub origin', async () => {
    const { safePeerContentType } = await import('../peerMesh.js');
    assert.equal(safePeerContentType('video/x-matroska'), 'video/x-matroska');
    assert.equal(safePeerContentType('image/jpeg'), 'image/jpeg');
    assert.equal(safePeerContentType('text/vtt; charset=utf-8'), 'text/vtt; charset=utf-8');
    assert.equal(safePeerContentType('application/pdf'), 'application/pdf');
    assert.equal(safePeerContentType('text/html; charset=utf-8'), 'application/octet-stream');
    assert.equal(safePeerContentType('image/svg+xml'), 'application/octet-stream');
    assert.equal(safePeerContentType('application/xhtml+xml'), 'application/octet-stream');
    assert.equal(safePeerContentType(null), 'application/octet-stream');
  });

  it('matches list hosts by exact domain, checks stored sources on sync, and ignores peer-supplied source URLs', async () => {
    assert.equal(sf.hostMatchesDomain('mdblist.com', 'mdblist.com'), true);
    assert.equal(sf.hostMatchesDomain('www.mdblist.com', 'mdblist.com'), true);
    assert.equal(sf.hostMatchesDomain('mdblist.com.attacker.example', 'mdblist.com'), false);
    assert.equal(sf.hostMatchesDomain('evilmdblist.com', 'mdblist.com'), false);

    const requested: string[] = [];
    const fetchFn = (async (input: any) => {
      const url = String(input);
      requested.push(url);
      if (url.startsWith('https://mdblist.com.attacker.example/')) return new Response('Arrival (2016)\nDune (2021)', { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const imported = await lists.importExternalPlaylist({ url: 'https://mdblist.com.attacker.example/lists/x', fetchFn });
    assert.equal(requested[0], 'https://mdblist.com.attacker.example/lists/x', 'must not take the MDBList /json path');
    assert.notEqual(imported.playlist.badge, 'MDBList');

    const db = dbMod.getDb();
    db.prepare(
      `INSERT INTO curated_playlists (id, slug, name, description, source_type, source_url, media_type, badge, is_builtin, created_at)
       VALUES ('custom:spoofed', 'spoofed', 'Spoofed', '', 'mdblist', 'https://lists.attacker.example/json', 'movie', 'MDBList', 0, 1)`
    ).run();
    await assert.rejects(() => lists.syncCuratedPlaylist('custom:spoofed', { fetchFn }), /does not belong to mdblist\.com/);
    db.prepare(`UPDATE curated_playlists SET source_type = 'rss', source_url = 'http://192.168.1.1/feed' WHERE id = 'custom:spoofed'`).run();
    await assert.rejects(() => lists.syncCuratedPlaylist('custom:spoofed', { fetchFn }), /Forbidden download URL host/);

    lists.mergePeerCuratedPlaylists(
      {
        playlists: [
          {
            id: 'custom:from-peer',
            slug: 'from-peer',
            name: 'From Peer',
            description: '',
            sourceType: 'rss',
            sourceUrl: 'http://127.0.0.1:1400/status',
            mediaType: 'movie',
            badge: 'RSS Feed',
            isBuiltin: false,
            itemCount: 1,
            matchedCount: 0,
            lastSyncedAt: Date.now(),
            createdAt: Date.now(),
            items: [{ position: 0, itemKey: 'movie:arrival', mediaType: 'movie', title: 'Arrival', year: '2016' } as any],
          },
        ],
      },
      'test-peer'
    );
    const row = db.prepare(`SELECT source_type, source_url, item_count FROM curated_playlists WHERE id = 'custom:from-peer'`).get() as any;
    assert.equal(row.source_type, 'text');
    assert.equal(row.source_url, '');
    assert.equal(row.item_count, 1);
  });
});
