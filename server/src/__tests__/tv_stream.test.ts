import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { sessionFetch } from './localSessionHeader.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-tv-test-'));
process.env.NODE_ENV = 'test';
process.env.MEDIAHUB_DATA_DIR = tmpDir;
process.env.MEDIAHUB_MEDIA_ROOT = path.join(tmpDir, 'Media');
process.env.MEDIAHUB_DOWNLOADS_ROOT = path.join(tmpDir, 'Downloads');
// The hub still has the legacy shared token: it must never be handed to a TV or accepted from ?token=.
const LEGACY_PEER_TOKEN = 'test-tv-peer-token-1234567890abcdef';
process.env.MEDIAHUB_PEER_TOKEN = LEGACY_PEER_TOKEN;
fs.mkdirSync(path.join(tmpDir, 'Media', 'Movies'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'Downloads'), { recursive: true });
const SECRETS_FILE = path.join(tmpDir, 'secrets.json');

// An Apple TV paired by an older build: raw 64-hex token, only its SHA-256 stored in tv_devices.
const OLD_TV_ID = 'tv_00aa11bb22cc';
const OLD_TV_TOKEN = 'ab'.repeat(32);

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

  /** Starts a PIN locally and claims it the way the Apple TV does on the LAN bridge. */
  async function pairTv(deviceName: string): Promise<any> {
    const startRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const { pin } = (await startRes.json()) as any;
    const claimRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '192.168.1.50:3101' },
      body: JSON.stringify({ pin, deviceName }),
    });
    assert.equal(claimRes.status, 200);
    return claimRes.json();
  }

  before(async () => {
    // Seed the pre-upgrade tv_devices row before the app starts (the move into the token store runs at startup).
    const preDb = await import('../db.js');
    preDb.getDb().exec(`
      CREATE TABLE IF NOT EXISTS tv_devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, model TEXT DEFAULT '', token_hash TEXT UNIQUE NOT NULL,
        paired_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, remote_ip TEXT DEFAULT ''
      );
    `);
    preDb
      .getDb()
      .prepare(`INSERT INTO tv_devices (id, name, model, token_hash, paired_at, last_seen_at, remote_ip) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(OLD_TV_ID, 'Den', 'AppleTV11,1', crypto.createHash('sha256').update(OLD_TV_TOKEN).digest('hex'), 1000, 1000, '');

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

  it('SEC-3: moves a TV paired by an older build into the token store without re-pairing', async () => {
    const lan = { Host: '192.168.1.50:3101' };
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    assert.equal(raw.includes(OLD_TV_TOKEN), false);
    const rec = JSON.parse(raw).accessTokens.find((r: any) => r.id === OLD_TV_ID.slice(3));
    assert.equal(rec.origin, 'tv-pairing');
    assert.equal(rec.format, 'raw');
    assert.deepEqual(rec.scopes, ['client:read', 'client:playback', 'client:download']);
    const row = dbMod.getDb().prepare(`SELECT token_hash FROM tv_devices WHERE id = ?`).get(OLD_TV_ID) as any;
    assert.equal(row.token_hash, `moved:${OLD_TV_ID.slice(3)}`);

    const listed = tvPairingMod.listPairedTvDevices();
    assert.deepEqual(listed.map((d) => [d.id, d.name, d.model]), [[OLD_TV_ID, 'Den', 'AppleTV11,1']]);

    // The old token keeps working with TV scopes, and is now refused for admin routes like any device token.
    const ok = await rawReq({ path: '/api/hub/tv/hubs', headers: { ...lan, Authorization: `Bearer ${OLD_TV_TOKEN}` } });
    assert.equal(ok.status, 200);
    const admin = await rawReq({ method: 'POST', path: '/api/hub/library/scan', headers: { ...lan, Authorization: `Bearer ${OLD_TV_TOKEN}` } });
    assert.equal(admin.status, 403);

    // Revoking it with the token CLI unpairs it (no restart, no TV-specific step).
    const { runTokenCli } = await import('../tokenCli.js');
    assert.equal(runTokenCli(['revoke', OLD_TV_ID.slice(3)]).code, 0);
    assert.equal(tvPairingMod.listPairedTvDevices().length, 0);
    const gone = await rawReq({ path: '/api/hub/tv/hubs', headers: { ...lan, Authorization: `Bearer ${OLD_TV_TOKEN}` } });
    assert.equal(gone.status, 403);
    assert.equal(tvPairingMod.revokeTvDevice(OLD_TV_ID), true); // drops the leftover metadata row
  });

  it('completes 6-digit PIN pairing, enforces single-use PIN, authenticates LAN requests, and revokes devices', async () => {
    // 1. Start pairing from local desktop
    const startRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const startData: any = await startRes.json();
    assert.match(startData.pin, /^\d{6}$/);

    // 2. Wrong PIN returns 403
    const badRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '192.168.1.50:3101' },
      body: JSON.stringify({ pin: '000000', deviceName: 'Wrong TV' }),
    });
    assert.equal(badRes.status, 403);

    // 3. Correct PIN succeeds and returns per-device token + hubs
    const okRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '192.168.1.50:3101' },
      body: JSON.stringify({ pin: startData.pin, deviceName: 'Living Room', model: 'AppleTV14,1' }),
    });
    assert.equal(okRes.status, 200);
    const claim: any = await okRes.json();
    assert.equal(claim.ok, true);
    assert.ok(Array.isArray(claim.hubs) && claim.hubs.length >= 1);

    // 3b. SEC-3: the TV gets its own scoped token from the access-token store, never the shared peerToken.
    assert.match(claim.token, /^mhd_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    assert.equal(claim.deviceId, `tv_${claim.tokenId}`);
    assert.equal('peerToken' in claim, false);
    assert.equal(JSON.stringify(claim).includes(LEGACY_PEER_TOKEN), false);
    const secretsRaw = fs.readFileSync(SECRETS_FILE, 'utf8');
    assert.equal(secretsRaw.includes(claim.token), false);
    const rec = JSON.parse(secretsRaw).accessTokens.find((r: any) => r.id === claim.tokenId);
    assert.match(rec.hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(rec.origin, 'tv-pairing');
    assert.deepEqual(rec.scopes, ['client:read', 'client:playback', 'client:download']);
    assert.deepEqual(
      tvPairingMod.listPairedTvDevices().map((d) => [d.id, d.name, d.tokenId]),
      [[claim.deviceId, 'Living Room', claim.tokenId]]
    );

    // 4. Replaying same PIN fails (single-use)
    const replayRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/claim`, {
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

    // 5c. ?token= is read only on GET media fetches, and only for a TV token.
    const lanOnly = { Host: '192.168.1.50:3101' };
    const q = (tok: string) => `token=${encodeURIComponent(tok)}`;
    const thumbTv = await rawReq({ path: `/api/hub/thumb/none.jpg?${q(claim.token)}`, headers: lanOnly });
    assert.notEqual(thumbTv.status, 403);
    assert.notEqual(thumbTv.status, 401);
    for (const [label, reqPath, method] of [
      ['TV token, JSON route', `/api/hub/library?tab=video&${q(claim.token)}`, 'GET'],
      ['TV token, stream info', `/api/hub/tv/stream/x/info?${q(claim.token)}`, 'GET'],
      ['TV token, write', `/api/hub/tv/hls/0123456789abcdef?${q(claim.token)}`, 'DELETE'],
      ['legacy token, media route', `/api/hub/thumb/none.jpg?${q(LEGACY_PEER_TOKEN)}`, 'GET'],
      ['legacy token, HLS', `/api/hub/tv/hls/x/master.m3u8?${q(LEGACY_PEER_TOKEN)}`, 'GET'],
    ] as const) {
      const res = await rawReq({ method, path: reqPath, headers: lanOnly });
      assert.equal(res.status, 403, label);
    }

    // 6. Revoke device immediately invalidates token
    const delRes = await sessionFetch(`${baseUrl}/api/hub/tv/devices/${encodeURIComponent(claim.deviceId)}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const afterRevoke = await rawReq({
      path: '/api/hub/tv/hubs',
      headers: { Host: '192.168.1.50:3101', Authorization: `Bearer ${claim.token}` },
    });
    assert.equal(afterRevoke.status, 403);
    assert.equal(tvPairingMod.listPairedTvDevices().length, 0);
    const stillThere = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8')).accessTokens.some((r: any) => r.id === claim.tokenId);
    assert.equal(stillThere, false);

    // Revoking only ever touches TV tokens: an id that is not a TV's is left alone.
    const { issueAccessToken, listAccessTokens } = await import('../accessTokens.js');
    const phone = issueAccessToken({ name: 'tv-test-phone', kind: 'device' });
    assert.equal(tvPairingMod.revokeTvDevice(`tv_${phone.record.id}`), false);
    assert.equal(listAccessTokens().some((t) => t.id === phone.record.id), true);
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

    const hlsTv = await pairTv('HLS Test TV');
    const tok = hlsTv.token as string;
    const infoRes = await sessionFetch(`${baseUrl}/api/hub/tv/stream/mov_tv_hls_test/info?token=${encodeURIComponent(tok)}`, {
      headers: { Host: '192.168.1.50:3101', Authorization: `Bearer ${tok}` },
    });
    assert.equal(infoRes.status, 200);
    const info: any = await infoRes.json();
    assert.equal(info.preferredMode, 'hls');
    assert.equal(info.videoAction, 'copy');
    assert.equal(info.subtitles.length, 1);

    const masterRes = await sessionFetch(`${baseUrl}${info.hlsPath}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(masterRes.status, 200);
    const masterText = await masterRes.text();
    assert.match(masterText, /#EXT-X-MEDIA:TYPE=SUBTITLES/);
    assert.match(masterText, /video\.m3u8/);

    const videoLine = masterText.split('\n').find((l) => l.includes('video.m3u8'))!.trim();
    const videoRes = await sessionFetch(`${baseUrl}${videoLine}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(videoRes.status, 200);
    const sessionKey = videoRes.headers.get('x-mediahub-hls-session')!;
    assert.match(sessionKey, /^[a-f0-9]{16}$/);
    const videoPl = await videoRes.text();
    assert.match(videoPl, /init\.mp4/);
    assert.match(videoPl, /seg_00000\.m4s/);

    const initMatch = videoPl.match(/URI="([^"]+init\.mp4[^"]*)"/);
    assert.ok(initMatch?.[1]);
    const initRes = await sessionFetch(`${baseUrl}${initMatch[1]}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(initRes.status, 200);
    const initBuf = Buffer.from(await initRes.arrayBuffer());
    assert.ok(initBuf.length > 100);

    const vttRes = await sessionFetch(`${baseUrl}${info.subtitles[0].vttPath}`, { headers: { Host: '192.168.1.50:3101' } });
    assert.equal(vttRes.status, 200);
    const vttTxt = await vttRes.text();
    assert.match(vttTxt, /MediaHub TV Ready/);

    const stopRes = await sessionFetch(`${baseUrl}/api/hub/tv/hls/${sessionKey}`, {
      method: 'DELETE',
      headers: { Host: '192.168.1.50:3101', Authorization: `Bearer ${tok}` },
    });
    assert.equal(stopRes.status, 200);
    assert.equal(tvPairingMod.revokeTvDevice(hlsTv.deviceId), true);
  });

  it('enforces Top Shelf paired-TV gate, validates trailer keys, and exposes audioTracks metadata', async () => {
    // No paired TV devices -> LAN Top Shelf request is rejected (403)
    const unauthShelf = await rawReq({
      path: '/api/hub/tv/topshelf',
      headers: { Host: '192.168.1.50:3101' },
    });
    assert.equal(unauthShelf.status, 403);

    // Pair a TV -> LAN Top Shelf request is allowed (200) with SFW arrays
    const startRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/start`, { method: 'POST' });
    const startData: any = await startRes.json();
    const claimRes = await sessionFetch(`${baseUrl}/api/hub/tv/pair/claim`, {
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
    await sessionFetch(`${baseUrl}/api/hub/tv/devices/${encodeURIComponent(claim.deviceId)}`, { method: 'DELETE' });
  });
});
