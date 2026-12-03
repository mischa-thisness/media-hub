import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { withLocalSession } from './localSessionHeader.js';

// Set isolated temp directories BEFORE dynamically importing server modules
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Movies'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Books'), { recursive: true });
fs.mkdirSync(path.join(DOWNLOADS_DIR, 'tor', 'comp'), { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.NODE_ENV = 'test';

// Helper: build a real binary ZIP archive (supports Store method 0 & Deflate method 8)
function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files: Array<{ name: string; data: Buffer; compress?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const method = f.compress ? 8 : 0;
    const compData = f.compress ? zlib.deflateRawSync(f.data) : f.data;
    const crc = crc32(f.data);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compData.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    localParts.push(lh, nameBuf, compData);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compData.length, 20);
    ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);

    centralParts.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + compData.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function rawHttpRequest(opts: {
  port: number;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const hdrs: Record<string, string | number> = withLocalSession({ ...(opts.headers || {}) });
    if (opts.body !== undefined && !('Content-Length' in hdrs) && !('content-length' in hdrs)) {
      hdrs['Content-Length'] = Buffer.byteLength(opts.body, 'utf8');
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method || 'GET',
        path: opts.reqPath,
        headers: hdrs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('MediaHub Server Audit & Cross-Platform Test Suite', () => {
  let cacheMod: typeof import('../cache.js');
  let zipMod: typeof import('../zip.js');
  let platformMod: typeof import('../platform.js');
  let dbMod: typeof import('../db.js');
  let subtitlesMod: typeof import('../subtitles.js');
  let indexMod: typeof import('../index.js');

  let server: http.Server;
  let port = 0;

  before(async () => {
    cacheMod = await import('../cache.js');
    zipMod = await import('../zip.js');
    platformMod = await import('../platform.js');
    dbMod = await import('../db.js');
    subtitlesMod = await import('../subtitles.js');
    indexMod = await import('../index.js');

    const app = indexMod.createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        port = typeof addr === 'object' && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('TtlCache enforces memoization, TTL expiration, and bounded maxEntries LRU eviction', async () => {
    const cache = new cacheMod.TtlCache(16);
    let calls = 0;
    const v1 = await cache.getOrSet('k0', 5000, async () => ++calls);
    const v2 = await cache.getOrSet('k0', 5000, async () => ++calls);
    assert.equal(v1, 1);
    assert.equal(v2, 1);
    assert.equal(calls, 1);

    // Fill 16 more entries so 'k0' (oldest) is evicted while size stays bounded at 16
    for (let i = 1; i <= 16; i++) {
      cache.set(`k${i}`, i, 5000);
    }
    assert.equal(cache.size, 16);
    const reloaded = await cache.getOrSet('k0', 5000, async () => ++calls);
    assert.equal(reloaded, 2);

    // Verify TTL expiry
    cache.set('short', 'old', 25);
    await new Promise((r) => setTimeout(r, 40));
    const afterExp = await cache.getOrSet('short', 5000, async () => 'fresh');
    assert.equal(afterExp, 'fresh');

    // Verify stale-while-revalidate returns stale immediately and refreshes in background
    let swrCalls = 0;
    const swr1 = await cache.getOrSetStale('swr-k', 25, 5000, async () => `v${++swrCalls}`);
    assert.equal(swr1, 'v1');
    await new Promise((r) => setTimeout(r, 40));
    const swrStale = await cache.getOrSetStale('swr-k', 5000, 10000, async () => `v${++swrCalls}`);
    assert.equal(swrStale, 'v1');
    await new Promise((r) => setTimeout(r, 25));
    const swrFresh = await cache.getOrSetStale('swr-k', 5000, 10000, async () => `v${++swrCalls}`);
    assert.equal(swrFresh, 'v2');
    assert.equal(swrCalls, 2);
  });

  it('zip.ts reads Store and Deflate EPUB entries with zero external subprocesses', () => {
    const epubPath = path.join(MEDIA_DIR, 'Books', 'sample.epub');
    const containerXml = `<?xml version="1.0"?><container version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`;
    const opfXml = `<package><metadata><dc:title>Test Book</dc:title><dc:creator>Ada</dc:creator></metadata><manifest><item id="ch1" href="ch1.xhtml"/><item id="cov" href="cover.jpg" properties="cover-image"/></manifest><spine><itemref idref="ch1"/></spine></package>`;
    const ch1Html = `<html><head><title>Chapter One</title></head><body><h1>Chapter One</h1><p>Hello Cross-Platform MediaHub! Pure Node.js EPUB extraction works identically on macOS, Windows, and Linux.</p></body></html>`;
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

    const zipBuf = buildZip([
      { name: 'mimetype', data: Buffer.from('application/epub+zip'), compress: false },
      { name: 'META-INF/container.xml', data: Buffer.from(containerXml), compress: true },
      { name: 'OEBPS/content.opf', data: Buffer.from(opfXml), compress: true },
      { name: 'OEBPS/ch1.xhtml', data: Buffer.from(ch1Html), compress: true },
      { name: 'OEBPS/cover.jpg', data: fakeJpg, compress: false },
    ]);
    fs.writeFileSync(epubPath, zipBuf);

    const entries = zipMod.listZipEntries(epubPath);
    assert.equal(entries.length, 5);
    assert.equal(zipMod.readZipEntryText(epubPath, 'mimetype'), 'application/epub+zip');
    assert.match(zipMod.readZipEntryText(epubPath, 'OEBPS/ch1.xhtml'), /Hello Cross-Platform MediaHub!/);
    assert.deepEqual(zipMod.readZipEntryBuffer(epubPath, 'OEBPS/cover.jpg'), fakeJpg);
    assert.throws(() => zipMod.readZipEntryBuffer(epubPath, 'OEBPS/missing.txt'));
  });

  it('isPathInside blocks sibling prefix collisions, dot-dot traversal, and symlink escapes', () => {
    const base = path.join(MEDIA_DIR, 'Archive');
    const sibling = path.join(MEDIA_DIR, 'Archive2');
    const inside = path.join(base, 'clip.mp4');
    fs.mkdirSync(base, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(inside, 'ok');

    assert.equal(platformMod.isPathInside(inside, base), true);
    assert.equal(platformMod.isPathInside(base, base, false), false);
    assert.equal(platformMod.isPathInside(base, base, true), true);
    assert.equal(platformMod.isPathInside(sibling, base, true), false);
    assert.equal(platformMod.isPathInside(path.join(base, '..', 'Movies', 'x.mkv'), base), false);

    // Symlink inside base pointing outside base must be blocked
    const outsideFile = path.join(TEST_ROOT, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'secret');
    const linkPath = path.join(base, 'escape-link.txt');
    fs.symlinkSync(outsideFile, linkPath);
    assert.equal(platformMod.isPathInside(linkPath, base), false);
    fs.unlinkSync(linkPath);
  });

  it('deleteMediaByPathPrefix escapes SQL LIKE wildcards (_, %)', () => {
    const db = dbMod.getDb();
    const p1 = path.join(MEDIA_DIR, 'Movies', 'Movie_1', 'a.mkv');
    const p2 = path.join(MEDIA_DIR, 'Movies', 'MovieX1', 'b.mkv');
    const stmt = db.prepare(`
      INSERT INTO media_items (id, category, title, sort_title, file_path, added_at)
      VALUES (?, 'movie', ?, ?, ?, 1)
    `);
    stmt.run('m_underscore', 'Movie 1', 'movie 1', p1);
    stmt.run('m_letterx', 'Movie X1', 'movie x1', p2);

    dbMod.deleteMediaByPathPrefix(path.join(MEDIA_DIR, 'Movies', 'Movie_1'));
    assert.equal(dbMod.getMediaById('m_underscore'), null);
    assert.notEqual(dbMod.getMediaById('m_letterx'), null);
  });

  it('subtitles.ts blocks SSRF suffix tricks like evilstrem.io and loopback URLs', async () => {
    const db = dbMod.getDb();
    const subMoviePath = path.join(MEDIA_DIR, 'Movies', 'sub_test.mkv');
    fs.writeFileSync(subMoviePath, 'video');
    db.prepare(`
      INSERT INTO media_items (id, category, title, sort_title, file_path, added_at)
      VALUES ('sub_movie_1', 'movie', 'Sub Test', 'sub test', ?, 1)
    `).run(subMoviePath);

    await assert.rejects(
      () =>
        subtitlesMod.downloadSubtitleForItem({
          itemId: 'sub_movie_1',
          subtitleUrl: 'https://evilstrem.io/sub.srt',
        }),
      /Unsupported subtitle host/
    );
    await assert.rejects(
      () =>
        subtitlesMod.downloadSubtitleForItem({
          itemId: 'sub_movie_1',
          subtitleUrl: 'http://127.0.0.1:9696/api',
        }),
      /Unsupported subtitle host/
    );
    await assert.rejects(
      () =>
        subtitlesMod.downloadSubtitleForItem({
          itemId: 'sub_movie_1',
          subtitleUrl: 'file:///etc/passwd',
        }),
      /Unsupported subtitle/
    );
  });

  it('Express server enforces CSRF Host/Origin guard and exposes security headers + platform descriptor', async () => {
    const ok = await rawHttpRequest({
      port,
      reqPath: '/api/hub/health',
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://localhost:${port}` },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.equal(ok.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(JSON.parse(ok.body).version, '4.6.0');

    const badOrigin = await rawHttpRequest({
      port,
      reqPath: '/api/hub/health',
      headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);

    const badHost = await rawHttpRequest({
      port,
      reqPath: '/api/hub/health',
      headers: { Host: 'rebind.attacker.example:3100' },
    });
    assert.equal(badHost.status, 403);

    const statusResp = await rawHttpRequest({ port, reqPath: '/api/hub/status' });
    assert.equal(statusResp.status, 200);
    const parsed = JSON.parse(statusResp.body);
    assert.ok(parsed.platform?.playerName);
    assert.ok(parsed.platform?.fileManagerLabel);
    assert.ok(parsed.platform?.trashLabel);
  });

  it('Storage delete enforces media root boundary and removed adult/private routes return 404/400', async () => {
    // DELETE outside media root must always be blocked
    const dEscape = await rawHttpRequest({
      port,
      method: 'DELETE',
      reqPath: '/api/hub/storage/item',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: path.join(TEST_ROOT, 'outside-secret.txt') }),
    });
    assert.equal(dEscape.status, 403);

    // Unsupported adult endpoints must remain unavailable (404)
    const adultStatus = await rawHttpRequest({ port, reqPath: '/api/hub/adult/status' });
    assert.equal(adultStatus.status, 404);

    const adultUnlock = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/api/hub/adult/unlock',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nonce: 'a'.repeat(32), hmac: 'b'.repeat(64) }),
    });
    assert.equal(adultUnlock.status, 404);

    const adultDiscover = await rawHttpRequest({ port, reqPath: '/api/hub/discover/adult' });
    assert.equal(adultDiscover.status, 404);

    const adultLibTab = await rawHttpRequest({ port, reqPath: '/api/hub/library?tab=adult' });
    assert.equal(adultLibTab.status, 400);
  });

  it('GET /api/hub/file/:id handles normal, partial, suffix, and invalid Range requests cleanly', async () => {
    const db = dbMod.getDb();
    const moviePath = path.join(MEDIA_DIR, 'Movies', 'range_test.mp4');
    const content = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    fs.writeFileSync(moviePath, content);

    db.prepare(`
      INSERT INTO media_items (id, category, title, sort_title, file_path, added_at)
      VALUES ('vid_range', 'movie', 'Range Test', 'range test', ?, 1)
    `).run(moviePath);

    // Standard 206 range
    const r1 = await rawHttpRequest({
      port,
      reqPath: '/api/hub/file/vid_range',
      headers: { Range: 'bytes=0-9' },
    });
    assert.equal(r1.status, 206);
    assert.equal(r1.body, '0123456789');

    // Suffix range (-5)
    const r2 = await rawHttpRequest({
      port,
      reqPath: '/api/hub/file/vid_range',
      headers: { Range: 'bytes=-5' },
    });
    assert.equal(r2.status, 206);
    assert.equal(r2.body, 'VWXYZ');

    // Malformed NaN range -> 416 (no crash)
    const r3 = await rawHttpRequest({
      port,
      reqPath: '/api/hub/file/vid_range',
      headers: { Range: 'bytes=abc-def' },
    });
    assert.equal(r3.status, 416);

    // Out-of-bounds range -> 416
    const r4 = await rawHttpRequest({
      port,
      reqPath: '/api/hub/file/vid_range',
      headers: { Range: 'bytes=9999-10000' },
    });
    assert.equal(r4.status, 416);
  });

  it('GET /api/hub/library/ebook/:id extracts EPUB chapters purely in Node without /usr/bin/unzip', async () => {
    const db = dbMod.getDb();
    const epubPath = path.join(MEDIA_DIR, 'Books', 'sample.epub');
    db.prepare(`
      INSERT INTO media_items (id, category, title, sort_title, file_path, extra_json, added_at)
      VALUES ('bk_epub', 'ebook', 'Test Book', 'test book', ?, '{"format":"epub"}', 1)
    `).run(epubPath);

    const res = await rawHttpRequest({ port, reqPath: '/api/hub/library/ebook/bk_epub' });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.format, 'epub');
    assert.equal(parsed.chapters.length, 1);
    assert.equal(parsed.chapters[0].title, 'Chapter One');
    assert.match(parsed.chapters[0].text, /Hello Cross-Platform MediaHub!/);
  });

  it('scanner excludes Downloads/tor videos by default and blocks NSFW filenames in Movies', async () => {
    const scannerMod = await import('../scanner.js');
    const dlVideo = path.join(DOWNLOADS_DIR, 'tor', 'Random Downloaded Video (2025).mkv');
    const adultNamed = path.join(MEDIA_DIR, 'Movies', 'Sample Explicit Scene XXX.mp4');
    // Write > 25 MB sparse files so scanner's 25 MB sample filter doesn't skip them
    fs.writeFileSync(dlVideo, Buffer.alloc(1));
    fs.truncateSync(dlVideo, 26 * 1024 * 1024);
    fs.writeFileSync(adultNamed, Buffer.alloc(1));
    fs.truncateSync(adultNamed, 26 * 1024 * 1024);

    // Default setting import_downloads_videos is false
    const settingsRes = await rawHttpRequest({ port, reqPath: '/api/hub/settings' });
    assert.equal(JSON.parse(settingsRes.body).importDownloadsVideos, false);
    // COR-20: replacing upgraded copies is opt-in
    assert.equal(JSON.parse(settingsRes.body).replaceUpgrades, false);

    await scannerMod.scanAllLibraries();
    const allRows = dbMod.getDb().prepare(`SELECT title, file_path FROM media_items`).all() as any[];
    assert.equal(allRows.some((r) => r.file_path === dlVideo), false, 'Downloads/tor video must NOT be auto-added by default');
    assert.equal(allRows.some((r) => r.file_path === adultNamed), false, 'Adult/XXX filename must NEVER be indexed');
  });
});
