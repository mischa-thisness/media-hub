import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-trackers-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.NODE_ENV = 'test';

describe('MediaHub Multi-Source Public Trackers (ngosang + cf.trackerslist.com)', () => {
  let dbMod: typeof import('../db.js');
  let trackersMod: typeof import('../trackers.js');
  let vaultMod: typeof import('../vault.js');

  let mockTransServer: http.Server;
  let mockTransPort = 0;
  let syncedDefaultTrackers: string[] = [];

  before(async () => {
    mockTransServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        if (parsed.method === 'session-set' && typeof parsed.arguments?.['default-trackers'] === 'string') {
          syncedDefaultTrackers = parsed.arguments['default-trackers']
            .split(/\n+/)
            .map((s: string) => s.trim())
            .filter(Boolean);
        }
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

    process.env.TRANSMISSION_RPC_URL = `http://127.0.0.1:${mockTransPort}/transmission/rpc`;

    dbMod = await import('../db.js');
    trackersMod = await import('../trackers.js');
    vaultMod = await import('../vault.js');
  });

  after(async () => {
    if (mockTransServer) {
      await new Promise<void>((resolve) => mockTransServer.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('includes ngosang best/all/all_https and cf.trackerslist.com/best.txt in configured TRACKERS_SOURCES', () => {
    const urls = new Set(trackersMod.TRACKERS_SOURCES.map((s) => s.url));
    assert.ok(
      urls.has('https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt'),
      'Expected ngosang trackers_best.txt in TRACKERS_SOURCES'
    );
    assert.ok(
      urls.has('https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_all.txt'),
      'Expected ngosang trackers_all.txt in TRACKERS_SOURCES'
    );
    assert.ok(
      urls.has('https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_all_https.txt'),
      'Expected ngosang trackers_all_https.txt in TRACKERS_SOURCES'
    );
    assert.ok(
      urls.has('https://cf.trackerslist.com/best.txt'),
      'Expected https://cf.trackerslist.com/best.txt in TRACKERS_SOURCES'
    );
  });

  it('parseTrackerList filters comments/wss and deduplicates case-insensitively', () => {
    const parsed = trackersMod.parseTrackerList([
      '# comment',
      'http://1337.abcvg.info:80/announce',
      'HTTP://1337.ABCVG.INFO:80/announce',
      'https://1.tracker.eu.org:443/announce',
      'udp://tracker.opentrackr.org:1337/announce',
      'wss://tracker.openwebtorrent.com:443/announce',
      'ftp://invalid.example/announce',
      '',
    ].join('\n'));

    assert.deepEqual(parsed, [
      'http://1337.abcvg.info:80/announce',
      'https://1.tracker.eu.org:443/announce',
      'udp://tracker.opentrackr.org:1337/announce',
    ]);
  });

  it('merges all 4 ngosang + cf.trackerslist sources concurrently, preserves ranked heads, prioritizes UDP->HTTPS->HTTP, and enriches >100 magnet trackers', async () => {
    const ngosangBest = Array.from({ length: 12 }, (_, i) => `udp://best-${i + 1}.example:1337/announce`);
    const ngosangAll = [
      // Overlap with ngosang-best
      'UDP://BEST-1.EXAMPLE:1337/announce',
      'udp://best-2.example:1337/announce',
      // 45 additional ranked trackers (mix of UDP/HTTP/HTTPS)
      ...Array.from({ length: 30 }, (_, i) => `udp://all-udp-${i + 1}.example:6969/announce`),
      ...Array.from({ length: 10 }, (_, i) => `http://all-http-${i + 1}.example:80/announce`),
      ...Array.from({ length: 5 }, (_, i) => `https://all-https-${i + 1}.example:443/announce`),
    ];
    // Smaller HTTPS-only list (7 entries, below default 10 threshold, valid via minCount: 3)
    const ngosangAllHttps = [
      'https://all-https-1.example:443/announce',
      'HTTPS://ALL-HTTPS-2.EXAMPLE:443/announce',
      ...Array.from({ length: 5 }, (_, i) => `https://extra-https-${i + 1}.example:443/announce`),
    ];
    const cfList = [
      // Overlap with ranked lists
      'UDP://BEST-1.EXAMPLE:1337/announce',
      'udp://all-udp-1.example:6969/announce',
      // 58 unique unranked additions + browser-only WSS
      ...Array.from({ length: 14 }, (_, i) => `http://cf-http-${i + 1}.example:80/announce`),
      ...Array.from({ length: 14 }, (_, i) => `https://cf-https-${i + 1}.example:443/announce`),
      ...Array.from({ length: 30 }, (_, i) => `udp://cf-udp-${i + 1}.example:6969/announce`),
      'wss://tracker.openwebtorrent.com:443/announce',
    ];

    const fakeFetch = (async (input: any) => {
      const url = String(input);
      if (url.endsWith('/trackers_best.txt')) {
        return new Response(ngosangBest.join('\n\n'), { status: 200 });
      }
      if (url.endsWith('/trackers_all.txt')) {
        return new Response(ngosangAll.join('\n\n'), { status: 200 });
      }
      if (url.endsWith('/trackers_all_https.txt')) {
        return new Response(ngosangAllHttps.join('\n\n'), { status: 200 });
      }
      if (url === 'https://cf.trackerslist.com/best.txt') {
        return new Response(cfList.join('\n\n'), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    syncedDefaultTrackers = [];
    const res = await trackersMod.refreshPublicTrackers(true, { fetchFn: fakeFetch });

    // 12 best + 45 all + 5 extra-https + 58 cf = 120 unique udp/http/https trackers
    assert.equal(res.updated, true);
    assert.equal(res.count, 120);
    assert.match(res.source, /ngosang\/trackerslist \(best\)/);
    assert.match(res.source, /ngosang\/trackerslist \(all\)/);
    assert.match(res.source, /ngosang\/trackerslist \(all HTTPS\)/);
    assert.match(res.source, /cf\.trackerslist\.com/);
    assert.equal(res.sources.length, 4);
    assert.equal(res.sources.every((s) => s.ok), true);

    const diskLines = fs
      .readFileSync(path.join(DATA_DIR, 'trackers.txt'), 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);
    assert.equal(diskLines.length, 120);
    // Ranked ngosang-best comes first (0..11)
    assert.equal(diskLines[0], 'udp://best-1.example:1337/announce');
    assert.equal(diskLines[11], 'udp://best-12.example:1337/announce');
    // Ranked ngosang-all unique remainder follows in native order (12..56)
    assert.equal(diskLines[12], 'udp://all-udp-1.example:6969/announce');
    assert.equal(diskLines[56], 'https://all-https-5.example:443/announce');
    // Unranked additions (ngosang-all-https + cf) ordered UDP -> HTTPS -> HTTP (57..119)
    assert.equal(diskLines[57], 'udp://cf-udp-1.example:6969/announce');
    assert.equal(diskLines[87], 'https://extra-https-1.example:443/announce');
    assert.equal(diskLines[92], 'https://cf-https-1.example:443/announce');
    assert.equal(diskLines[106], 'http://cf-http-1.example:80/announce');

    // Give background Transmission RPC sync a moment to finish
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(syncedDefaultTrackers.length, 120);

    // enrichMagnetWithTrackers must inject all 120 trackers (past the old 100 cap) without duplicating existing ones
    const baseMagnet = `magnet:?xt=urn:btih:${'a'.repeat(40)}&tr=${encodeURIComponent('udp://best-1.example:1337/announce')}`;
    const enriched = vaultMod.enrichMagnetWithTrackers(baseMagnet);
    const trMatches = enriched.match(/&tr=/g) ?? [];
    assert.equal(trMatches.length, 120);
  });

  it('bypasses 12h cache automatically when configured tracker sources change and survives single-source outage', async () => {
    // Simulate legacy installation that only had ngosang cached recently (no trackers_sources_sig)
    const db = dbMod.getDb();
    db.prepare(`DELETE FROM kv_meta WHERE key = 'trackers_sources_sig'`).run();
    db.prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('trackers_updated_at', ?)`).run(String(Date.now()));

    const cfOnly = Array.from({ length: 20 }, (_, i) =>
      i < 10 ? `http://alpha-${i}.example:80/announce` : `udp://beta-${i}.example:6969/announce`
    );

    // Simulate ngosang outage while cf.trackerslist.com/best.txt succeeds
    const outageFetch = (async (input: any) => {
      const url = String(input);
      if (url === 'https://cf.trackerslist.com/best.txt') {
        return new Response(cfOnly.join('\n'), { status: 200 });
      }
      return new Response('upstream error', { status: 503 });
    }) as typeof fetch;

    // Non-forced call MUST still refresh because trackers_sources_sig was missing
    const res = await trackersMod.refreshPublicTrackers(false, { fetchFn: outageFetch });
    assert.equal(res.updated, true);
    assert.equal(res.count, 20);
    assert.equal(res.source, 'cf.trackerslist.com (best)');

    // Even without ngosang, unranked cf list puts UDP ahead of HTTP
    const lines = vaultMod.readCachedTrackerLines();
    assert.equal(lines[0].startsWith('udp://'), true);
    assert.equal(lines[10].startsWith('http://'), true);

    // Second non-forced call with identical sources hits 12h cache cleanly
    let fetchCalls = 0;
    const countingFetch = (async () => {
      fetchCalls++;
      return new Response('', { status: 500 });
    }) as typeof fetch;
    const cached = await trackersMod.refreshPublicTrackers(false, { fetchFn: countingFetch });
    assert.equal(cached.updated, false);
    assert.equal(cached.count, 20);
    assert.equal(fetchCalls, 0);
  });
});
