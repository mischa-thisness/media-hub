import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-tv-test-'));
process.env.NODE_ENV = 'test';
process.env.MEDIAHUB_DATA_DIR = tmpDir;
process.env.MEDIAHUB_MEDIA_ROOT = path.join(tmpDir, 'Media');
process.env.MEDIAHUB_DOWNLOADS_ROOT = path.join(tmpDir, 'Downloads');
process.env.MEDIAHUB_PEER_TOKEN = 'test-tv-peer-token-1234567890abcdef';
fs.mkdirSync(path.join(tmpDir, 'Media', 'Movies'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'Downloads'), { recursive: true });

describe('MediaHub Apple TV LAN Pairing, Security & Zero-Transcode fMP4 HLS Remux Suite', () => {
  let server: http.Server;
  let port = 0;
  let baseUrl = '';
  let tvPairingMod: typeof import('../tvPairing.js');
  let tvStreamMod: typeof import('../tvStream.js');
  let dbMod: typeof import('../db.js');

  function rawReq(opts: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; buf: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers: opts.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () => {
            const buf = Buffer.concat(chunks);
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text: buf.toString('utf8'), buf });
          });
        }
      );
      req.on('error', reject);
      if (opts.body) req.write(opts.body);
      req.end();
    });
  }

  before(async () => {
    const [{ createApp }, tp, ts, db] = await Promise.all([
      import('../index.js'),
      import('../tvPairing.js'),
      import('../tvStream.js'),
      import('../db.js'),
    ]);
    tvPairingMod = tp;
    tvStreamMod = ts;
    dbMod = db;

    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          port = addr.port;
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('enforces private RFC 1918 / Tailscale IP boundary and rejects public internet IPs', () => {
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('192.168.1.20'), true);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('::ffff:192.168.1.20'), true);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('10.0.0.5'), true);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('172.16.8.12'), true);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('100.64.0.10'), true);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('127.0.0.1'), true);

    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('8.8.8.8'), false);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('1.1.1.1'), false);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('172.32.0.1'), false);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('100.63.0.1'), false);
    assert.equal(tvPairingMod.isPrivateLanOrTailnetIp('203.0.113.5'), false);
  });

  it('completes 6-digit PIN pairing, enforces single-use PIN, authenticates LAN requests, and revokes devices', async () => {
    // 1. Start pairing from local desktop
    const startRes = await fetch(`${baseUrl}/api/hub/tv/pair/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const startData: any = await startRes.json();
    assert.match(startData.pin, /^\d{6}$/);

    // 2. Wrong PIN returns 403
    const badRes = await fetch(`${baseUrl}/api/hub/tv/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '192.168.1.50:3101' },
      body: JSON.stringify({ pin: '000000', deviceName: 'Wrong TV' }),
    });
    assert.equal(badRes.status, 403);

    // 3. Correct PIN succeeds and returns per-device token + hubs
    const okRes = await fetch(`${baseUrl}/api/hub/tv/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '192.168.1.50:3101' },
      body: JSON.stringify({ pin: startData.pin, deviceName: 'Living Room', model: 'AppleTV14,1' }),
    });
    assert.equal(okRes.status, 200);
    const claim: any = await okRes.json();
    assert.equal(claim.ok, true);
    assert.ok(claim.token && claim.token.length === 64);
    assert.ok(Array.isArray(claim.hubs) && claim.hubs.length >= 1);

    // 4. Replaying same PIN fails (single-use)
    const replayRes = await fetch(`${baseUrl}/api/hub/tv/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '192.168.1.50:3101' },
      body: JSON.stringify({ pin: startData.pin, deviceName: 'Replay TV' }),
    });
    assert.equal(replayRes.status, 400);

    // 5. Unauthenticated LAN Host header is blocked (403); paired Bearer token is allowed (200)
    const noAuth = await rawReq({
      path: '/api/hub/tv/hubs',
      headers: { Host: '192.168.1.50:3101' },
    });
    assert.equal(noAuth.status, 403);

    const withAuth = await rawReq({
      path: '/api/hub/tv/hubs',
      headers: { Host: '192.168.1.50:3101', Authorization: `Bearer ${claim.token}` },
    });
    assert.equal(withAuth.status, 200);

    // 5b. A paired TV token is scoped like any other device token (SEC-3): it reads, plays and queues
    // downloads, but storage deletion, the organizer and other admin routes are refused before routing.
    const tvLan = { Host: '192.168.1.50:3101', Authorization: `Bearer ${claim.token}` };
    const tvRead = await rawReq({ path: '/api/hub/library?tab=video', headers: tvLan });
    assert.equal(tvRead.status, 200);
    for (const [method, adminPath] of [
      ['DELETE', '/api/hub/storage/item?id=whatever'],
      ['POST', '/api/hub/library/organize'],
      ['POST', '/api/hub/library/scan'],
      ['GET', '/api/hub/peer/remote/catalog'],
      ['GET', '/api/v1/status'],
    ]) {
      const denied = await rawReq({ method, path: adminPath, headers: tvLan });
      assert.equal(denied.status, 403, `${method} ${adminPath}`);
    }
    // The same token relayed by a reverse proxy is not a private-LAN caller.
    const tvRelayed = await rawReq({ path: '/api/hub/library?tab=video', headers: { ...tvLan, 'X-Forwarded-For': '203.0.113.7' } });
    assert.equal(tvRelayed.status, 403);

    // 6. Revoke device immediately invalidates token
    const delRes = await fetch(`${baseUrl}/api/hub/tv/devices/${encodeURIComponent(claim.deviceId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const afterRevoke = await rawReq({
      path: '/api/hub/tv/hubs',
      headers: { Host: '192.168.1.50:3101', Authorization: `Bearer ${claim.token}` },
    });
    assert.equal(afterRevoke.status, 403);
  });

  it('converts SRT subtitles to shifted WebVTT and picks lossless HLS remux for MKV / direct for clean MP4', () => {
    const srt = `1\r\n00:00:05,250 --> 00:00:08,500\r\nHello {\\an8}Apple TV!\r\n\r\n2\r\n00:01:02,000 --> 00:01:05,000\r\nSecond line\r\n`;
    const vtt = tvStreamMod.srtToWebVtt(srt, 0);
    assert.match(vtt, /^WEBVTT/);
    assert.match(vtt, /00:00:05\.250 --> 00:00:08\.500/);
    assert.match(vtt, /Hello Apple TV!/);
    assert.doesNotMatch(vtt, /\{\\an8\}/);

    const shifted = tvStreamMod.srtToWebVtt(srt, 60);
    assert.doesNotMatch(shifted, /Hello Apple TV!/);
    assert.match(shifted, /00:00:02\.000 --> 00:00:05\.000/);

    const mkvPlan = tvStreamMod.decideTvPlaybackStrategy(
      {
        filePath: '/movies/Dune.mkv',
        mtimeMs: 1,
        durationSec: 9000,
        containerExt: '.mkv',
        videoCodec: 'hevc',
        width: 3840,
        height: 2160,
        isHdr: true,
        isDolbyVision: true,
        audioCodec: 'dts',
        audioChannels: 6,
        audioStreamIndex: 0,
        embeddedSubs: [],
      },
      false
    );
    assert.equal(mkvPlan.preferredMode, 'hls');
    assert.equal(mkvPlan.videoAction, 'copy');
    assert.equal(mkvPlan.audioAction, 'transcode_eac3');

    const mp4Plan = tvStreamMod.decideTvPlaybackStrategy(
      {
        filePath: '/movies/Clean.mp4',
        mtimeMs: 1,
        durationSec: 5400,
        containerExt: '.mp4',
        videoCodec: 'h264',
        width: 1920,
        height: 1080,
        isHdr: false,
        isDolbyVision: false,
        audioCodec: 'eac3',
        audioChannels: 6,
        audioStreamIndex: 0,
        embeddedSubs: [],
      },
      false
    );
    assert.equal(mp4Plan.preferredMode, 'direct');
    assert.equal(mp4Plan.videoAction, 'copy');
    assert.equal(mp4Plan.audioAction, 'copy');
  });

  it('remuxes a real MKV into Apple TV fMP4 HLS segments + WebVTT sidecar subtitles end-to-end', async () => {
    const hasFfmpeg = await tvStreamMod.isFfmpegAvailable();
    if (!hasFfmpeg) return;

    const mkvPath = path.join(tmpDir, 'Media', 'Movies', 'SampleTest.mkv');
    const srtPath = path.join(tmpDir, 'Media', 'Movies', 'SampleTest.en.srt');
    execFileSync(
      tvStreamMod.getFfmpegBinary(),
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=320x180:d=2:r=24',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        mkvPath,
      ],
      { stdio: 'ignore', windowsHide: true }
    );
    fs.writeFileSync(srtPath, '1\n00:00:00,200 --> 00:00:01,800\nMediaHub TV Ready\n', 'utf8');

    const db = dbMod.getDb();
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, file_path, duration_sec, subtitles_json, added_at)
       VALUES ('mov_tv_hls_test', 'movie', 'Sample Test', 'sample test', ?, 2, ?, ?)`
    ).run(mkvPath, JSON.stringify([{ label: 'English', path: srtPath }]), Date.now());

    const tok = process.env.MEDIAHUB_PEER_TOKEN!;
    const infoRes = await fetch(`${baseUrl}/api/hub/tv/stream/mov_tv_hls_test/info?token=${encodeURIComponent(tok)}`, {
      headers: { Host: '192.168.1.50:3101' },
    });
    assert.equal(infoRes.status, 200);
    const info: any = await infoRes.json();
    assert.equal(info.preferredMode, 'hls');
    assert.equal(info.videoAction, 'copy');
    assert.equal(info.subtitles.length, 1);

    const masterRes = await fetch(`${baseUrl}${info.hlsPath}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(masterRes.status, 200);
    const masterText = await masterRes.text();
    assert.match(masterText, /#EXT-X-MEDIA:TYPE=SUBTITLES/);
    assert.match(masterText, /video\.m3u8/);

    const videoLine = masterText.split('\n').find((l) => l.includes('video.m3u8'))!.trim();
    const videoRes = await fetch(`${baseUrl}${videoLine}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(videoRes.status, 200);
    const sessionKey = videoRes.headers.get('x-mediahub-hls-session')!;
    assert.match(sessionKey, /^[a-f0-9]{16}$/);
    const videoPl = await videoRes.text();
    assert.match(videoPl, /init\.mp4/);
    assert.match(videoPl, /seg_00000\.m4s/);

    const initMatch = videoPl.match(/URI="([^"]+init\.mp4[^"]*)"/);
    assert.ok(initMatch?.[1]);
    const initRes = await fetch(`${baseUrl}${initMatch[1]}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(initRes.status, 200);
    const initBuf = Buffer.from(await initRes.arrayBuffer());
    assert.ok(initBuf.length > 100);

    const vttRes = await fetch(`${baseUrl}${info.subtitles[0].vttPath}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(vttRes.status, 200);
    const vttTxt = await vttRes.text();
    assert.match(vttTxt, /MediaHub TV Ready/);

    const stopRes = await fetch(`${baseUrl}/api/hub/tv/hls/${sessionKey}`, {
      method: 'DELETE',
      headers: { Host: '192.168.1.50:3101', Authorization: `Bearer ${tok}` },
    });
    assert.equal(stopRes.status, 200);
  });

  it('enforces Top Shelf paired-TV gate, validates trailer keys, and exposes audioTracks metadata', async () => {
    // No paired TV devices -> LAN Top Shelf request is rejected (403)
    const unauthShelf = await rawReq({
      path: '/api/hub/tv/topshelf',
      headers: { Host: '192.168.1.50:3101' },
    });
    assert.equal(unauthShelf.status, 403);

    // Pair a TV -> LAN Top Shelf request is allowed (200) with SFW arrays
    const startRes = await fetch(`${baseUrl}/api/hub/tv/pair/start`, { method: 'POST' });
    const startData: any = await startRes.json();
    const claimRes = await fetch(`${baseUrl}/api/hub/tv/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '192.168.1.50:3101' },
      body: JSON.stringify({ pin: startData.pin, deviceName: 'Living Room' }),
    });
    assert.equal(claimRes.status, 200);
    const claim: any = await claimRes.json();

    const authedShelf = await rawReq({
      path: '/api/hub/tv/topshelf',
      headers: { Host: '192.168.1.50:3101' },
    });
    assert.equal(authedShelf.status, 200);
    const shelfJson = JSON.parse(authedShelf.text);
    assert.equal(shelfJson.ok, true);
    assert.ok(Array.isArray(shelfJson.upNext));
    assert.ok(Array.isArray(shelfJson.library));

    // Trailer key strictly rejects shell/path injection
    const badTrailer = await rawReq({
      path: '/api/hub/tv/trailer/bad..key;id',
      headers: { Host: '192.168.1.50:3101', Authorization: `Bearer ${claim.token}` },
    });
    assert.equal(badTrailer.status, 400);

    // Clean up paired TV
    await fetch(`${baseUrl}/api/hub/tv/devices/${encodeURIComponent(claim.deviceId)}`, { method: 'DELETE' });
  });
});
