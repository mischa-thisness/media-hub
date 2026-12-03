import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { withLocalSession } from './localSessionHeader.js';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-tokens-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
const TRASH_DIR = path.join(TEST_ROOT, 'trash');
const SECRETS_FILE = path.join(DATA_DIR, 'secrets.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Movies'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Whisparr'), { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
fs.mkdirSync(TRASH_DIR, { recursive: true });

// A hub that is being upgraded: it still has the old shared token plus unrelated settings.
const LEGACY_TOKEN = 'legacy-shared-test-token-0123456789abcdef';
fs.writeFileSync(SECRETS_FILE, JSON.stringify({ tmdbApiKey: 'keep-me', peerToken: LEGACY_TOKEN, peerListenPort: 3110 }, null, 2));

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_TRASH_DIR = TRASH_DIR;
process.env.MEDIAHUB_PEER_TOKEN = '';
process.env.MEDIAHUB_NODE_NAME = 'tokens-node';
process.env.MEDIAHUB_NODE_LABEL = 'Tokens Node';
process.env.MEDIAHUB_MCP_TOKEN = '';
process.env.MEDIAHUB_MCP_ENABLED = '';
// Never reach a real Transmission / Prowlarr from this suite.
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
process.env.NODE_ENV = 'test';

type RawResponse = { status: number; headers: http.IncomingHttpHeaders; body: string };

function rawReq(opts: {
  port: number;
  method?: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const hdrs: Record<string, string | number> = withLocalSession({ ...(opts.headers || {}) });
    if (opts.body !== undefined && !('Content-Length' in hdrs)) {
      hdrs['Content-Length'] = Buffer.byteLength(opts.body, 'utf8');
    }
    const req = http.request(
      { host: '127.0.0.1', port: opts.port, method: opts.method || 'GET', path: opts.reqPath, headers: hdrs, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/** The secret part of an `mh?_<id>_<secret>` token. The base64url secret may itself contain '_'. */
function secretPart(token: string): string {
  return token.split('_').slice(2).join('_');
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

describe('MediaHub per-device access tokens, scopes, signed requests & removal approval (SEC-3)', () => {
  let dbMod: typeof import('../db.js');
  let indexMod: typeof import('../index.js');
  let tokensMod: typeof import('../accessTokens.js');
  let auditMod: typeof import('../auditLog.js');
  let cliMod: typeof import('../tokenCli.js');

  let mainServer: http.Server;
  let peerServer: http.Server;
  let peerClientServer: http.Server;
  let mainPort = 0;
  let peerPort = 0;
  let peerClientPort = 0;

  let peerToken = '';
  let peerId = '';
  let unsignedPeerToken = '';
  let autoPeerToken = '';
  let syncOnlyPeerToken = '';
  let deviceToken = '';
  let deviceId = '';
  let downloadDeviceToken = '';

  const json = { 'Content-Type': 'application/json' };
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  /** POST to the peer listener the way an upgraded hub does: bearer + timestamp/nonce/HMAC headers. */
  function signedPost(token: string, reqPath: string, payload: unknown, port = peerPort, overrides: Record<string, string> = {}) {
    const body = JSON.stringify(payload);
    const sig = tokensMod.signOutboundRequest({ token, method: 'POST', pathWithQuery: reqPath, body });
    return rawReq({ port, method: 'POST', reqPath, headers: { ...json, ...bearer(token), ...sig, ...overrides }, body });
  }

  function insertMovie(id: string, title: string, tmdbId: number, ts: number): string {
    const file = path.join(MEDIA_DIR, 'Movies', `${title} (2026).mkv`);
    fs.writeFileSync(file, `${id}-BYTES`);
    dbMod
      .getDb()
      .prepare(
        `INSERT OR REPLACE INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, size_bytes, mtime_ms, added_at, enriched)
         VALUES (?, 'movie', ?, ?, '2026', ?, ?, 20, ?, ?, 1)`
      )
      .run(id, title, title.toLowerCase(), tmdbId, file, ts, ts);
    return file;
  }

  async function pendingRequests(): Promise<any[]> {
    const res = await rawReq({ port: mainPort, reqPath: '/api/hub/peer/removals' });
    assert.equal(res.status, 200);
    return JSON.parse(res.body).requests;
  }

  before(async () => {
    tokensMod = await import('../accessTokens.js');
    auditMod = await import('../auditLog.js');
    cliMod = await import('../tokenCli.js');
    dbMod = await import('../db.js');
    indexMod = await import('../index.js');

    const peer = tokensMod.issueAccessToken({ name: 'desk-pc', kind: 'peer' });
    peerToken = peer.token;
    peerId = peer.record.id;
    unsignedPeerToken = tokensMod.issueAccessToken({ name: 'old-laptop', kind: 'peer', requireSignature: false }).token;
    autoPeerToken = tokensMod.issueAccessToken({
      name: 'trusted-hub',
      kind: 'peer',
      scopes: ['peer:read', 'peer:sync', 'peer:remove', 'peer:remove:auto'],
    }).token;
    syncOnlyPeerToken = tokensMod.issueAccessToken({ name: 'sync-only', kind: 'peer', scopes: ['peer:read', 'peer:sync'] }).token;
    const device = tokensMod.issueAccessToken({ name: 'phone', kind: 'device' });
    deviceToken = device.token;
    deviceId = device.record.id;
    downloadDeviceToken = tokensMod.issueAccessToken({
      name: 'tablet',
      kind: 'device',
      scopes: ['client:read', 'client:playback', 'client:download'],
    }).token;

    const db = dbMod.getDb();
    const adultPath = path.join(MEDIA_DIR, 'Whisparr', 'TokensPrivate.mp4');
    fs.writeFileSync(adultPath, 'PRIVATE-BYTES');
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, file_path, added_at)
       VALUES ('adult_tok_1', 'adult', 'Tokens Private', 'tokens private', ?, 1001)`
    ).run(adultPath);
    insertMovie('mov_tok_1', 'Token Film', 880001, 1000);

    const app = indexMod.createApp();
    mainServer = http.createServer(app);
    mainPort = await listen(mainServer);
    peerServer = http.createServer(indexMod.createPeerListenerHandler(app));
    peerPort = await listen(peerServer);
    peerClientServer = http.createServer(indexMod.createPeerListenerHandler(app, { clientApi: true }));
    peerClientPort = await listen(peerClientServer);
  });

  after(async () => {
    for (const s of [mainServer, peerServer, peerClientServer]) {
      if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('stores only token hashes, keeps the rest of secrets.json and never lists a hash', () => {
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    for (const tok of [peerToken, unsignedPeerToken, autoPeerToken, deviceToken, downloadDeviceToken]) {
      assert.match(tok, /^mh[pd]_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
      assert.equal(raw.includes(tok), false);
      assert.equal(raw.includes(secretPart(tok)), false);
    }
    const parsed = JSON.parse(raw);
    assert.equal(parsed.tmdbApiKey, 'keep-me');
    assert.equal(parsed.peerToken, LEGACY_TOKEN);
    assert.equal(parsed.peerListenPort, 3110);
    assert.equal(parsed.accessTokens.length, 6);
    for (const rec of parsed.accessTokens) assert.match(rec.hash, /^sha256:[0-9a-f]{64}$/);

    const listed = tokensMod.listAccessTokens();
    assert.equal(listed.length, 6);
    assert.equal(listed.some((r) => 'hash' in r), false);
    const desk = listed.find((r) => r.name === 'desk-pc');
    assert.deepEqual(desk?.scopes, ['peer:read', 'peer:sync', 'peer:remove']);
    assert.equal(desk?.requireSignature, true);
    const phone = listed.find((r) => r.name === 'phone');
    assert.deepEqual(phone?.scopes, ['peer:read', 'client:read', 'client:playback']);
    assert.equal(phone?.requireSignature, false);

    assert.throws(() => tokensMod.issueAccessToken({ name: 'Desk-PC', kind: 'peer' }), /already exists/);
    assert.throws(() => tokensMod.issueAccessToken({ name: 'x', kind: 'peer', scopes: ['root' as any] }), /Unknown scope/);
  });

  it('maps every route to a scope and fails closed on anything it does not recognise', () => {
    const { requiredPeerRemoteScope: peerScope, requiredClientScope: clientScope, isGameDownloadRequest } = tokensMod;
    assert.equal(peerScope('GET', '/api/hub/peer/remote/catalog'), 'peer:read');
    assert.equal(peerScope('HEAD', '/api/hub/peer/remote/file/abc'), 'peer:read');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/sync'), 'peer:sync');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/progress'), 'peer:sync');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/torrent-index'), 'peer:sync');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/playlists'), 'peer:sync');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/remove-files'), 'peer:remove');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/forget-archived'), 'peer:remove');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/Remove-Files/'), 'peer:remove');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/remove%2Dfiles'), 'peer:remove');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/download'), 'peer:download');
    assert.equal(peerScope('POST', '/api/hub/peer/remote/something-new'), null);
    assert.equal(peerScope('DELETE', '/api/hub/peer/remote/catalog'), null);
    assert.equal(peerScope('POST', '/api/hub/peer/remote/%E0%A4%A'), null);
    assert.equal(peerScope('GET', '/api/hub/library'), null);

    assert.equal(clientScope('GET', '/api/hub/library'), 'client:read');
    assert.equal(clientScope('GET', '/api/hub/file/mov_1'), 'client:read');
    assert.equal(clientScope('GET', '/'), 'client:read');
    assert.equal(clientScope('POST', '/api/hub/library/progress'), 'client:playback');
    assert.equal(clientScope('POST', '/api/hub/library/watched'), 'client:playback');
    assert.equal(clientScope('POST', '/api/hub/watchlist/toggle'), 'client:playback');
    assert.equal(clientScope('POST', '/api/hub/ratings'), 'client:playback');
    assert.equal(clientScope('POST', '/api/hub/collections'), 'client:playback');
    assert.equal(clientScope('POST', '/api/hub/collections/col_1/items'), 'client:playback');
    assert.equal(clientScope('DELETE', '/api/hub/collections/col_1'), 'client:admin');
    assert.equal(clientScope('DELETE', '/api/hub/collections/col_1/items/k'), 'client:admin');
    assert.equal(clientScope('POST', '/api/hub/download/grab'), 'client:download');
    assert.equal(clientScope('POST', '/api/hub/downloads/12/pause'), 'client:download');
    for (const [method, p] of [
      ['POST', '/api/hub/downloads/12/remove'],
      ['DELETE', '/api/hub/storage/item'],
      ['POST', '/api/hub/storage/clean-retired'],
      ['POST', '/api/hub/settings'],
      ['POST', '/api/hub/Settings/'],
      ['POST', '/api/hub/%73ettings'],
      ['POST', '/api/hub/organize'],
      ['POST', '/api/hub/library/scan'],
      ['POST', '/api/hub/library/remove-files'],
      ['DELETE', '/api/hub/library/item/abc'],
      ['POST', '/api/hub/library/launch-game'],
      ['POST', '/api/hub/peer/pull'],
      ['POST', '/api/hub/peer/removals/rr_1/approve'],
      ['GET', '/api/hub/peer/removals'],
      ['GET', '/api/hub/peer/audit'],
      ['GET', '/torznab/yts'],
      ['PATCH', '/api/hub/collections/1'],
      ['POST', '/api/hub/ai/ask'],
      ['POST', '/api/hub/%E0%A4%A'],
    ] as const) {
      assert.equal(clientScope(method, p), 'client:admin', `${method} ${p}`);
    }

    assert.equal(isGameDownloadRequest('POST', '/api/hub/download/grab', { mediaType: 'game' }), true);
    assert.equal(isGameDownloadRequest('POST', '/api/hub/download/Smart/', { mediaType: ' Game ' }), true);
    assert.equal(isGameDownloadRequest('POST', '/api/hub/download/grab', { mediaType: 'movie' }), false);
  });

  it('peer token: peer API read + sync only, no client API, no downloads', async () => {
    const auth = bearer(peerToken);
    const catalog = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/catalog', headers: auth });
    assert.equal(catalog.status, 200);
    assert.ok(JSON.parse(catalog.body).items.some((x: any) => x.id === 'mov_tok_1'));

    const progress = await signedPost(peerToken, '/api/hub/peer/remote/progress', { itemId: 'mov_tok_1', positionSec: 30, durationSec: 100 });
    assert.equal(progress.status, 200);

    const download = await signedPost(peerToken, '/api/hub/peer/remote/download', { mediaType: 'movie', magnetUrl: 'magnet:?xt=urn:btih:' + 'a'.repeat(40) });
    assert.equal(download.status, 403);
    assert.equal(JSON.parse(download.body).requiredScope, 'peer:download');

    // Not a client token: the SPA / library API is refused even where the client API is enabled
    const lib = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: auth });
    assert.equal(lib.status, 403);
    assert.equal(JSON.parse(lib.body).requiredScope, 'client:read');
    const libMain = await rawReq({
      port: mainPort,
      reqPath: '/api/hub/library?tab=video',
      headers: { ...auth, Host: 'hub.example.ts.net:8446' },
    });
    assert.equal(libMain.status, 403);

    // The main listener applies the same scopes to a proxied (non-local) peer call
    const mainDownload = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/download',
      headers: { ...json, ...auth, Host: 'hub.example.ts.net:8446' },
      body: JSON.stringify({ mediaType: 'movie' }),
    });
    assert.equal(mainDownload.status, 403);

    // A genuinely local caller still needs a token with the right scope for /remote/*
    const localNoScope = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/download',
      headers: { ...json, ...auth },
      body: JSON.stringify({ mediaType: 'movie' }),
    });
    assert.equal(localNoScope.status, 403);
  });

  it('device token: read, stream and playback only; destructive and admin routes are refused', async () => {
    const auth = bearer(deviceToken);
    const lib = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: auth });
    assert.equal(lib.status, 200);
    const stream = await rawReq({ port: peerClientPort, reqPath: '/api/hub/file/mov_tok_1', headers: { ...auth, Range: 'bytes=0-3' } });
    assert.equal(stream.status, 206);
    const remoteFile = await rawReq({ port: peerClientPort, reqPath: '/api/hub/peer/remote/file/mov_tok_1', headers: auth });
    assert.equal(remoteFile.status, 200);
    const progress = await rawReq({
      port: peerClientPort,
      method: 'POST',
      reqPath: '/api/hub/library/progress',
      headers: { ...json, ...auth },
      body: JSON.stringify({ itemId: 'mov_tok_1', positionSec: 42, durationSec: 100 }),
    });
    assert.equal(progress.status, 200);

    const denied: Array<[string, string, unknown]> = [
      ['DELETE', '/api/hub/storage/item', { path: path.join(MEDIA_DIR, 'Movies') }],
      ['POST', '/api/hub/storage/clean-retired', {}],
      ['POST', '/api/hub/settings', { qualityProfile: 'compact_hevc' }],
      ['POST', '/api/hub/Settings/', { qualityProfile: 'compact_hevc' }],
      ['POST', '/api/hub/organize', {}],
      ['POST', '/api/hub/library/scan', {}],
      ['POST', '/api/hub/library/remove-files', { itemId: 'mov_tok_1' }],
      ['DELETE', '/api/hub/library/item/mov_tok_1', {}],
      ['POST', '/api/hub/library/launch-game', { itemId: 'x' }],
      ['POST', '/api/hub/download/grab', { mediaType: 'movie', magnetUrl: 'magnet:?xt=urn:btih:' + 'b'.repeat(40) }],
      ['POST', '/api/hub/downloads/1/remove', { deleteData: true }],
      ['POST', '/api/hub/peer/pull', { itemId: 'peer:x:y' }],
      ['POST', '/api/hub/peer/remote/sync', { nodeName: 'phone' }],
      ['POST', '/api/hub/peer/remote/remove-files', { remoteId: 'mov_tok_1' }],
      ['POST', '/api/hub/peer/remote/download', { mediaType: 'movie' }],
    ];
    for (const [method, reqPath, payload] of denied) {
      const res = await rawReq({ port: peerClientPort, method, reqPath, headers: { ...json, ...auth }, body: JSON.stringify(payload) });
      assert.equal(res.status, 403, `${method} ${reqPath}`);
    }
    const torznab = await rawReq({ port: peerClientPort, reqPath: '/torznab/yts?t=caps', headers: auth });
    assert.equal(torznab.status, 403);
    const removals = await rawReq({ port: peerClientPort, reqPath: '/api/hub/peer/removals', headers: auth });
    assert.equal(removals.status, 403);

    // Nothing was touched
    assert.ok(dbMod.getMediaById('mov_tok_1'));
    assert.equal(fs.existsSync(path.join(MEDIA_DIR, 'Movies', 'Token Film (2026).mkv')), true);

    // Agent routes stay closed for every token
    const mcp = await rawReq({ port: peerClientPort, method: 'POST', reqPath: '/mcp', headers: { ...json, ...auth }, body: '{}' });
    assert.equal(mcp.status, 403);
  });

  it('a download-scoped device may queue media but never a game download', async () => {
    const auth = bearer(downloadDeviceToken);
    const game = await rawReq({
      port: peerClientPort,
      method: 'POST',
      reqPath: '/api/hub/download/grab',
      headers: { ...json, ...auth },
      body: JSON.stringify({ mediaType: 'game', platform: 'PC', magnetUrl: 'magnet:?xt=urn:btih:' + 'c'.repeat(40) }),
    });
    assert.equal(game.status, 403);
    assert.equal(JSON.parse(game.body).requiredScope, 'client:admin');

    // A movie grab passes the access gate (it then fails only because no torrent client is reachable in tests)
    const movie = await rawReq({
      port: peerClientPort,
      method: 'POST',
      reqPath: '/api/hub/download/grab',
      headers: { ...json, ...auth },
      body: JSON.stringify({ mediaType: 'movie', magnetUrl: 'magnet:?xt=urn:btih:' + 'd'.repeat(40) }),
    });
    assert.notEqual(movie.status, 401);
    assert.notEqual(movie.status, 403);
  });

  it('legacy shared peerToken keeps sync and the phone working but loses admin routes', async () => {
    const auth = bearer(LEGACY_TOKEN);
    assert.equal(tokensMod.isLegacyPeerTokenActive(), true);
    const catalog = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/catalog', headers: auth });
    assert.equal(catalog.status, 200);
    // An un-upgraded hub does not sign its requests
    const sync = await rawReq({
      port: peerPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/sync',
      headers: { ...json, ...auth },
      body: JSON.stringify({ nodeName: 'old-hub', playback: [], watchlist: [], ratings: [] }),
    });
    assert.equal(sync.status, 200);
    const lib = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: auth });
    assert.equal(lib.status, 200);

    for (const [method, reqPath] of [
      ['DELETE', '/api/hub/storage/item'],
      ['POST', '/api/hub/storage/clean-retired'],
      ['POST', '/api/hub/settings'],
      ['POST', '/api/hub/organize'],
      ['POST', '/api/hub/library/remove-files'],
    ] as const) {
      const res = await rawReq({ port: peerClientPort, method, reqPath, headers: { ...json, ...auth }, body: '{}' });
      assert.equal(res.status, 403, `${method} ${reqPath}`);
      assert.equal(JSON.parse(res.body).requiredScope, 'client:admin');
    }

    const wrong = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/catalog', headers: bearer(`${LEGACY_TOKEN}x`) });
    assert.equal(wrong.status, 401);
    const forged = await rawReq({
      port: peerPort,
      reqPath: '/api/hub/peer/remote/catalog',
      headers: bearer(`mhp_${peerId}_${'A'.repeat(43)}`),
    });
    assert.equal(forged.status, 401);
  });

  it('requires signed state-changing peer requests and rejects replays, tampering and stale timestamps', async () => {
    const reqPath = '/api/hub/peer/remote/sync';
    const payload = { nodeName: 'desk-pc', playback: [], watchlist: [], ratings: [] };
    const body = JSON.stringify(payload);

    const unsigned = await rawReq({ port: peerPort, method: 'POST', reqPath, headers: { ...json, ...bearer(peerToken) }, body });
    assert.equal(unsigned.status, 401);
    assert.match(JSON.parse(unsigned.body).error, /signed requests/);

    const sig = tokensMod.signOutboundRequest({ token: peerToken, method: 'POST', pathWithQuery: reqPath, body });
    const first = await rawReq({ port: peerPort, method: 'POST', reqPath, headers: { ...json, ...bearer(peerToken), ...sig }, body });
    assert.equal(first.status, 200);

    // Same request captured and sent again: the nonce was used
    const replay = await rawReq({ port: peerPort, method: 'POST', reqPath, headers: { ...json, ...bearer(peerToken), ...sig }, body });
    assert.equal(replay.status, 401);
    assert.match(JSON.parse(replay.body).error, /replay/);

    // A valid signature does not cover a different body, path or method
    const sig2 = tokensMod.signOutboundRequest({ token: peerToken, method: 'POST', pathWithQuery: reqPath, body });
    const tampered = await rawReq({
      port: peerPort,
      method: 'POST',
      reqPath,
      headers: { ...json, ...bearer(peerToken), ...sig2 },
      body: JSON.stringify({ ...payload, tombstones: [{ canonicalKey: 'tmdb:movie:880001', category: 'movie', deletedAt: Date.now() }] }),
    });
    assert.equal(tampered.status, 401);
    const sig3 = tokensMod.signOutboundRequest({ token: peerToken, method: 'POST', pathWithQuery: reqPath, body });
    const otherPath = await rawReq({
      port: peerPort,
      method: 'POST',
      reqPath: '/api/hub/peer/remote/playlists',
      headers: { ...json, ...bearer(peerToken), ...sig3 },
      body,
    });
    assert.equal(otherPath.status, 401);

    // Signed long ago (captured and replayed after the nonce cache forgot it)
    const stale = tokensMod.signOutboundRequest({ token: peerToken, method: 'POST', pathWithQuery: reqPath, body, now: Date.now() - 6 * 60_000 });
    const staleRes = await rawReq({ port: peerPort, method: 'POST', reqPath, headers: { ...json, ...bearer(peerToken), ...stale }, body });
    assert.equal(staleRes.status, 401);
    assert.match(JSON.parse(staleRes.body).error, /timestamp/);

    // Signed with a different key
    const wrongKey = tokensMod.signOutboundRequest({ token: unsignedPeerToken, method: 'POST', pathWithQuery: reqPath, body });
    const wrongKeyRes = await rawReq({ port: peerPort, method: 'POST', reqPath, headers: { ...json, ...bearer(peerToken), ...wrongKey }, body });
    assert.equal(wrongKeyRes.status, 401);

    // A token issued with --unsigned (for a hub that is not upgraded yet) works without, but a bad signature is still refused
    const plain = await rawReq({ port: peerPort, method: 'POST', reqPath, headers: { ...json, ...bearer(unsignedPeerToken) }, body });
    assert.equal(plain.status, 200);
    const badSig = await rawReq({
      port: peerPort,
      method: 'POST',
      reqPath,
      headers: { ...json, ...bearer(unsignedPeerToken), ...wrongKey, 'x-mediahub-signature': `v1=${'0'.repeat(64)}` },
      body,
    });
    assert.equal(badSig.status, 401);

    // Reads do not need a signature
    const read = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/playlists?since=0', headers: bearer(peerToken) });
    assert.equal(read.status, 200);
  });

  it('queues remove-files from a peer for local approval; rejecting keeps the file, approving trashes it', async () => {
    const file = insertMovie('mov_tok_rm', 'Queue Film', 880002, Date.now() - 120_000);
    const removeBody = {
      remoteId: 'mov_tok_rm',
      canonicalKey: 'tmdb:movie:880002',
      category: 'movie',
      tmdbId: 880002,
      title: 'Totally Different Title <script>',
      keepWatched: true,
      requestedBy: 'someone-else',
      deletedAt: Date.now() - 1000,
    };

    const res = await signedPost(peerToken, '/api/hub/peer/remote/remove-files', removeBody);
    assert.equal(res.status, 202);
    const queued = JSON.parse(res.body);
    assert.equal(queued.queued, true);
    assert.equal(queued.trashedPaths.length, 0);
    assert.equal(fs.existsSync(file), true);

    let pending = (await pendingRequests()).filter((r) => r.title === 'Queue Film');
    assert.equal(pending.length, 1);
    // Identity comes from the token, display fields from the local library row
    assert.equal(pending[0].requestedBy, 'peer:desk-pc');
    assert.equal(pending[0].kind, 'remove-files');
    assert.equal(pending[0].id, queued.requestId);

    // Sending it again does not stack prompts
    const dup = await signedPost(peerToken, '/api/hub/peer/remote/remove-files', removeBody);
    assert.equal(dup.status, 202);
    assert.equal((await pendingRequests()).filter((r) => r.title === 'Queue Film').length, 1);

    // The same deletion arriving through sync as a tombstone is already accounted for
    const sync = await signedPost(peerToken, '/api/hub/peer/remote/sync', {
      nodeName: 'desk-pc',
      tombstones: [{ canonicalKey: 'tmdb:movie:880002', category: 'movie', tmdbId: 880002, deletedAt: removeBody.deletedAt }],
    });
    assert.equal(sync.status, 200);
    assert.equal(JSON.parse(sync.body).merged.tombstonesQueued, 0);

    // Approval is not reachable with any token on the peer listener
    for (const tok of [peerToken, deviceToken, LEGACY_TOKEN]) {
      const remote = await rawReq({
        port: peerClientPort,
        method: 'POST',
        reqPath: `/api/hub/peer/removals/${queued.requestId}/approve`,
        headers: { ...json, ...bearer(tok) },
        body: '{}',
      });
      assert.equal(remote.status, 403);
    }
    assert.equal(fs.existsSync(file), true);

    const reject = await rawReq({ port: mainPort, method: 'POST', reqPath: `/api/hub/peer/removals/${queued.requestId}/reject`, headers: json, body: '{}' });
    assert.equal(reject.status, 200);
    assert.equal(fs.existsSync(file), true);
    assert.equal((await pendingRequests()).filter((r) => r.title === 'Queue Film').length, 0);
    const twice = await rawReq({ port: mainPort, method: 'POST', reqPath: `/api/hub/peer/removals/${queued.requestId}/approve`, headers: json, body: '{}' });
    assert.equal(twice.status, 409);
    assert.equal(fs.existsSync(file), true);

    // A fresh request, approved this time
    const res2 = await signedPost(peerToken, '/api/hub/peer/remote/remove-files', { ...removeBody, deletedAt: Date.now() });
    assert.equal(res2.status, 202);
    const id2 = JSON.parse(res2.body).requestId;
    assert.notEqual(id2, queued.requestId);
    const approve = await rawReq({ port: mainPort, method: 'POST', reqPath: `/api/hub/peer/removals/${id2}/approve`, headers: json, body: '{}' });
    assert.equal(approve.status, 200);
    assert.equal(JSON.parse(approve.body).trashedCount, 1);
    assert.equal(fs.existsSync(file), false);
    assert.equal(dbMod.getMediaById('mov_tok_rm')?.filesRemoved, true);

    // Legacy adult rows are refused outright, and an implausible deletedAt is not believed
    const adult = await signedPost(peerToken, '/api/hub/peer/remote/remove-files', { remoteId: 'adult_tok_1' });
    assert.equal(adult.status, 403);
    const farFuture = await signedPost(peerToken, '/api/hub/peer/remote/remove-files', {
      remoteId: 'mov_tok_1',
      deletedAt: Date.now() + 365 * 86_400_000,
    });
    assert.equal(farFuture.status, 400);
    assert.equal((await pendingRequests()).some((r) => r.title === 'Token Film'), false);
  });

  it('clamps a future deletedAt to now, protects newer files and ignores tombstones from tokens without peer:remove', async () => {
    const now = Date.now();
    const olderFile = insertMovie('mov_tok_old', 'Clamp Older', 880010, now - 60_000);
    const newerFile = insertMovie('mov_tok_new', 'Clamp Newer', 880011, now + 60_000);
    const untouchedFile = insertMovie('mov_tok_keep', 'Sync Only Target', 880012, now - 60_000);
    const future = now + 2 * 3600_000;

    // The audit's bypass: a deletedAt in the future used to defeat the "newer re-download" guard.
    // Even a token trusted with unattended removals cannot do that any more.
    const auto = await signedPost(autoPeerToken, '/api/hub/peer/remote/sync', {
      nodeName: 'trusted-hub',
      tombstones: [
        { canonicalKey: 'tmdb:movie:880010', category: 'movie', tmdbId: 880010, deletedAt: future },
        { canonicalKey: 'tmdb:movie:880011', category: 'movie', tmdbId: 880011, deletedAt: future },
        { canonicalKey: 'tmdb:movie:880001', category: 'movie', tmdbId: 880001, deletedAt: now + 400 * 86_400_000 },
      ],
    });
    assert.equal(auto.status, 200);
    assert.equal(JSON.parse(auto.body).merged.tombstonesApplied, 1);
    assert.equal(fs.existsSync(olderFile), false);
    assert.equal(fs.existsSync(newerFile), true);
    assert.equal(dbMod.getMediaById('mov_tok_new')?.filesRemoved, false);
    assert.equal(fs.existsSync(path.join(MEDIA_DIR, 'Movies', 'Token Film (2026).mkv')), true);
    const stored = dbMod.listPeerTombstones(400).find((t) => t.canonicalKey === 'tmdb:movie:880010');
    assert.ok(stored);
    assert.ok(stored.deletedAt <= Date.now());
    assert.equal(stored.requestedBy, 'peer:trusted-hub');
    assert.equal(dbMod.listPeerTombstones(400).some((t) => t.canonicalKey === 'tmdb:movie:880001'), false);

    // A sync-only token cannot plant tombstones at all
    const syncOnly = await signedPost(syncOnlyPeerToken, '/api/hub/peer/remote/sync', {
      nodeName: 'sync-only',
      tombstones: [{ canonicalKey: 'tmdb:movie:880012', category: 'movie', tmdbId: 880012, deletedAt: now - 1000 }],
    });
    assert.equal(syncOnly.status, 200);
    const merged = JSON.parse(syncOnly.body).merged;
    assert.equal(merged.tombstonesApplied, 0);
    assert.equal(merged.tombstonesQueued, 0);
    assert.equal(fs.existsSync(untouchedFile), true);
    assert.equal((await pendingRequests()).some((r) => r.title === 'Sync Only Target'), false);
    assert.equal(dbMod.listPeerTombstones(400).some((t) => t.canonicalKey === 'tmdb:movie:880012'), false);
    const rm = await signedPost(syncOnlyPeerToken, '/api/hub/peer/remote/remove-files', { remoteId: 'mov_tok_keep' });
    assert.equal(rm.status, 403);
  });

  it('COR-10: never removes music, books or games by colliding canonical key, only by exact item id', async () => {
    const now = Date.now();
    const db = dbMod.getDb();
    const musicDir = path.join(MEDIA_DIR, 'Music');
    const albumFiles: Record<string, string> = {};
    for (const [albumId, artist] of [
      ['alb_cor10_a', 'Artist One'],
      ['alb_cor10_b', 'Artist Two'],
    ] as const) {
      const dir = path.join(musicDir, artist, 'Greatest Hits (2004)');
      fs.mkdirSync(dir, { recursive: true });
      const track = path.join(dir, '01 Opening.flac');
      fs.writeFileSync(track, `${albumId}-BYTES`);
      albumFiles[albumId] = track;
      db.prepare(
        `INSERT INTO media_items (id, category, title, sort_title, subtitle, year, file_path, added_at, mtime_ms)
         VALUES (?, 'music_album', 'Greatest Hits', 'greatest hits', ?, '2004', ?, ?, ?)`
      ).run(albumId, artist, `virtual://music/${albumId}`, now - 60_000, now - 60_000);
      db.prepare(
        `INSERT INTO media_items (id, category, parent_id, title, sort_title, subtitle, year, file_path, size_bytes, added_at, mtime_ms)
         VALUES (?, 'music_track', ?, 'Opening', 'opening', ?, '2004', ?, 20, ?, ?)`
      ).run(`${albumId}_t1`, albumId, artist, track, now - 60_000, now - 60_000);
    }
    const collidingKey = dbMod.buildCanonicalKey({ category: 'music_album', title: 'Greatest Hits', year: '2004' });
    assert.equal(collidingKey, 'title:music_album:greatest hits:2004');

    // By key (what an older hub sends): refused as ambiguous, even for a token trusted with unattended removals
    const byKey = await signedPost(autoPeerToken, '/api/hub/peer/remote/remove-files', {
      canonicalKey: collidingKey,
      category: 'music_album',
      title: 'Greatest Hits',
      year: '2004',
      deletedAt: now,
      tombstones: [{ canonicalKey: collidingKey, category: 'music_album', deletedAt: now }],
    });
    assert.equal(byKey.status, 409);
    assert.equal(JSON.parse(byKey.body).ambiguous, true);
    assert.equal(fs.existsSync(albumFiles.alb_cor10_a), true);
    assert.equal(fs.existsSync(albumFiles.alb_cor10_b), true);
    assert.equal(dbMod.listPeerTombstones(0).some((t) => t.canonicalKey === collidingKey), false);

    // The same key as a sync tombstone is dropped on arrival
    const sync = await signedPost(autoPeerToken, '/api/hub/peer/remote/sync', {
      nodeName: 'trusted-hub',
      tombstones: [{ canonicalKey: collidingKey, category: 'music_album', title: 'Greatest Hits', year: '2004', deletedAt: now }],
    });
    assert.equal(sync.status, 200);
    assert.equal(JSON.parse(sync.body).merged.tombstonesApplied, 0);
    assert.equal(fs.existsSync(albumFiles.alb_cor10_a), true);
    assert.equal(fs.existsSync(albumFiles.alb_cor10_b), true);
    assert.equal(dbMod.listPeerTombstones(0).some((t) => t.canonicalKey === collidingKey), false);

    // By exact id: only that album goes
    const byId = await signedPost(autoPeerToken, '/api/hub/peer/remote/remove-files', {
      remoteId: 'alb_cor10_a',
      category: 'music_album',
      deletedAt: now,
      tombstones: [],
    });
    assert.equal(byId.status, 200);
    assert.equal(fs.existsSync(albumFiles.alb_cor10_a), false);
    assert.equal(fs.existsSync(albumFiles.alb_cor10_b), true);
    assert.equal(dbMod.getMediaById('alb_cor10_b_t1')?.filesRemoved, false);
  });

  it('COR-21: /remote/forget-archived only deletes archived rows, never files, and queues nothing', async () => {
    const now = Date.now();
    const db = dbMod.getDb();
    const realFile = insertMovie('mov_cor21_real', 'Forget Real', 880021, now - 60_000);
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, tmdb_id, file_path, added_at, archived_at)
       VALUES ('mov_cor21_arch', 'movie', 'Forget Real', 'forget real', '2026', 880021, 'archived://tmdb:movie:880021', ?, ?)`
    ).run(now - 120_000, now - 30_000);
    // archived stubs have no stored key yet; ensureCanonicalKeys fills it like the scanner does
    dbMod.ensureCanonicalKeys();
    const pendingBefore = (await pendingRequests()).length;

    // By key: the archived stub goes, the playable copy (and its file) stays
    const byKey = await signedPost(peerToken, '/api/hub/peer/remote/forget-archived', {
      canonicalKey: 'tmdb:movie:880021',
      category: 'movie',
    });
    assert.equal(byKey.status, 200);
    const out = JSON.parse(byKey.body);
    assert.equal(out.forgotten, 1);
    assert.equal(out.keptPlayable, 1);
    assert.equal(dbMod.getMediaById('mov_cor21_arch'), null);
    assert.ok(dbMod.getMediaById('mov_cor21_real'));
    assert.equal(fs.existsSync(realFile), true);

    // By exact id on a playable row: refused (kept), file untouched
    const byId = await signedPost(peerToken, '/api/hub/peer/remote/forget-archived', { remoteId: 'mov_cor21_real' });
    assert.equal(byId.status, 200);
    assert.equal(JSON.parse(byId.body).forgotten, 0);
    assert.equal(fs.existsSync(realFile), true);

    // A key for a category whose key can collide is refused
    const album = await signedPost(peerToken, '/api/hub/peer/remote/forget-archived', {
      canonicalKey: 'title:music_album:greatest hits:2004',
      category: 'music_album',
    });
    assert.equal(album.status, 409);
    assert.ok(dbMod.getMediaById('alb_cor10_b'));

    assert.equal((await pendingRequests()).length, pendingBefore);
    assert.equal(dbMod.listPeerTombstones(0).some((t) => t.canonicalKey === 'tmdb:movie:880021'), false);
    // A token without peer:remove cannot use it
    const denied = await signedPost(syncOnlyPeerToken, '/api/hub/peer/remote/forget-archived', { remoteId: 'mov_cor21_real' });
    assert.equal(denied.status, 403);
  });

  it('COR-11: removed watchlist entries and cleared ratings stay gone when a peer still has them', async () => {
    const db = dbMod.getDb();
    const wl = (key: string) => db.prepare(`SELECT added_at FROM watchlist WHERE key = ?`).get(key) as { added_at: number } | undefined;
    const rating = (key: string) => db.prepare(`SELECT stars FROM user_ratings WHERE key = ?`).get(key) as { stars: number } | undefined;
    const entry = { mediaType: 'movie', title: 'Tomb Film', subtitle: '', year: '2026' };

    // Local add then remove leaves a tombstone; the peer's older copy must not bring it back
    assert.equal(dbMod.toggleWatchlistItem({ key: 'movie:cor11', ...entry }), true);
    const addedAt = wl('movie:cor11')!.added_at;
    assert.equal(dbMod.toggleWatchlistItem({ key: 'movie:cor11', ...entry }), false);
    assert.ok(dbMod.getStateTombstone('watchlist', 'movie:cor11') >= addedAt);
    dbMod.upsertUserRating({ key: 'movie:cor11', mediaType: 'movie', title: 'Tomb Film', stars: 4 });
    const ratedAt = dbMod.getUserRating('movie:cor11')!.updatedAt;
    dbMod.upsertUserRating({ key: 'movie:cor11', mediaType: 'movie', title: 'Tomb Film', stars: 0 });
    assert.equal(rating('movie:cor11'), undefined);

    const stale = await signedPost(peerToken, '/api/hub/peer/remote/sync', {
      nodeName: 'desk-pc',
      watchlist: [{ key: 'movie:cor11', ...entry, addedAt }],
      ratings: [{ key: 'movie:cor11', mediaType: 'movie', title: 'Tomb Film', stars: 4, updatedAt: ratedAt }],
    });
    assert.equal(stale.status, 200);
    assert.equal(wl('movie:cor11'), undefined);
    assert.equal(rating('movie:cor11'), undefined);
    // ...and our answer tells the peer about both deletions
    const answer = JSON.parse(stale.body);
    assert.ok(answer.watchlistTombstones.some((t: any) => t.key === 'movie:cor11'));
    assert.ok(answer.ratingTombstones.some((t: any) => t.key === 'movie:cor11'));

    // A re-add on the peer after the removal wins (last write wins)
    const later = Date.now() + 1000;
    const readd = await signedPost(peerToken, '/api/hub/peer/remote/sync', {
      nodeName: 'desk-pc',
      watchlist: [{ key: 'movie:cor11', ...entry, addedAt: later }],
      ratings: [{ key: 'movie:cor11', mediaType: 'movie', title: 'Tomb Film', stars: 5, updatedAt: later }],
    });
    assert.equal(readd.status, 200);
    assert.ok(wl('movie:cor11'));
    assert.equal(rating('movie:cor11')?.stars, 5);

    // A deletion made on the peer removes our older copy; a far-future deletion is not believed
    dbMod.toggleWatchlistItem({ key: 'movie:cor11b', ...entry });
    dbMod.upsertUserRating({ key: 'movie:cor11b', mediaType: 'movie', title: 'Tomb Film', stars: 3 });
    const removedOnPeer = await signedPost(peerToken, '/api/hub/peer/remote/sync', {
      nodeName: 'desk-pc',
      watchlistTombstones: [
        { key: 'movie:cor11b', deletedAt: Date.now() + 500 },
        { key: 'movie:cor11', deletedAt: Date.now() + 400 * 86_400_000 },
      ],
      ratingTombstones: [{ key: 'movie:cor11b', deletedAt: Date.now() + 500 }],
    });
    assert.equal(removedOnPeer.status, 200);
    assert.equal(wl('movie:cor11b'), undefined);
    assert.equal(rating('movie:cor11b'), undefined);
    assert.ok(wl('movie:cor11'));
  });

  it('records the acting identity for every state-changing request without logging token values', async () => {
    const raw = fs.readFileSync(auditMod.getAuditLogPath(), 'utf8');
    for (const tok of [peerToken, deviceToken, autoPeerToken, LEGACY_TOKEN]) assert.equal(raw.includes(tok), false);

    const entries = auditMod.readAuditTail(1000);
    const byPeer = entries.filter((e) => e.identity === peerId);
    assert.ok(byPeer.some((e) => e.action === 'request' && e.method === 'POST' && e.path === '/api/hub/peer/remote/remove-files' && e.status === 202));
    assert.ok(byPeer.some((e) => e.action === 'removal_request_queued' && e.identityName === 'peer:desk-pc'));
    assert.ok(byPeer.some((e) => e.action === 'signature_rejected'));
    assert.ok(byPeer.some((e) => e.action === 'scope_denied' && e.path === '/api/hub/peer/remote/download'));
    assert.ok(entries.some((e) => e.identity === deviceId && e.action === 'scope_denied' && e.path === '/api/hub/storage/item'));
    assert.ok(entries.some((e) => e.identity === deviceId && e.action === 'request' && e.path === '/api/hub/library/progress' && e.status === 200));
    assert.ok(entries.some((e) => e.identity === 'legacy-shared' && e.action === 'request' && e.path === '/api/hub/peer/remote/sync'));
    assert.ok(entries.some((e) => e.identity === 'local' && e.action === 'removal_request_approved'));
    assert.ok(entries.some((e) => e.identity === 'local' && e.action === 'removal_request_rejected'));
    assert.ok(entries.some((e) => e.action === 'removal_auto_applied' && e.identityName === 'peer:trusted-hub'));

    // The trail is readable on the hub itself only
    const local = await rawReq({ port: mainPort, reqPath: '/api/hub/peer/audit?limit=5' });
    assert.equal(local.status, 200);
    assert.equal(JSON.parse(local.body).entries.length, 5);
    const remote = await rawReq({ port: peerClientPort, reqPath: '/api/hub/peer/audit', headers: bearer(deviceToken) });
    assert.equal(remote.status, 403);
  });

  it('SEC-1: Apple TV pairing administration needs a local operator or client:admin, never a Host header', async () => {
    const clientScope = tokensMod.requiredClientScope;
    assert.equal(clientScope('POST', '/api/hub/tv/pair/start'), 'client:admin');
    assert.equal(clientScope('DELETE', '/api/hub/tv/devices/tv_0123456789ab'), 'client:admin');
    assert.equal(clientScope('GET', '/api/hub/tv/status'), 'client:admin');
    assert.equal(clientScope('GET', '/api/hub/tv/hubs'), 'client:read');
    assert.equal(clientScope('GET', '/api/hub/tv/hls/mov_1/master.m3u8'), 'client:read');
    assert.equal(clientScope('DELETE', '/api/hub/tv/hls/0123456789abcdef'), 'client:playback');
    assert.equal(clientScope('POST', '/api/hub/tv/stream/mov_1/subtitles/auto'), 'client:playback');
    assert.equal(clientScope('DELETE', '/api/hub/tv/hls/a/b'), 'client:admin');

    // The genuinely local desktop UI may start pairing.
    const local = await rawReq({ port: mainPort, method: 'POST', reqPath: '/api/hub/tv/pair/start' });
    assert.equal(local.status, 200);
    const pin = JSON.parse(local.body).pin;
    assert.match(pin, /^\d{6}$/);

    // Peer listener with the native-client API on: the legacy shared token and a client device token,
    // each with a spoofed "Host: localhost", get neither a PIN nor the device list, and cannot revoke TVs.
    for (const [label, tok] of [
      ['legacy shared token', LEGACY_TOKEN],
      ['client device token', deviceToken],
    ] as const) {
      const hdr = { Host: 'localhost', ...bearer(tok) };
      const start = await rawReq({ port: peerClientPort, method: 'POST', reqPath: '/api/hub/tv/pair/start', headers: hdr });
      assert.equal(start.status, 403, `${label}: pair/start`);
      assert.equal(start.body.includes(pin), false, label);
      const status = await rawReq({ port: peerClientPort, reqPath: '/api/hub/tv/status', headers: hdr });
      assert.equal(status.status, 403, `${label}: status`);
      assert.equal(status.body.includes(pin), false, label);
      const revoke = await rawReq({ port: peerClientPort, method: 'DELETE', reqPath: '/api/hub/tv/devices/tv_0123456789ab', headers: hdr });
      assert.equal(revoke.status, 403, `${label}: revoke`);
      // ...while the TV-facing routes stay usable with the same credential.
      const hubs = await rawReq({ port: peerClientPort, reqPath: '/api/hub/tv/hubs', headers: hdr });
      assert.equal(hubs.status, 200, `${label}: hubs`);
    }

    // Main listener behind a loopback reverse proxy: loopback socket + Host: localhost is still remote.
    const proxied = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/api/hub/tv/pair/start',
      headers: { Host: 'localhost', 'X-Forwarded-For': '100.64.0.9', ...bearer(LEGACY_TOKEN) },
    });
    assert.equal(proxied.status, 403);
    assert.equal(proxied.body.includes(pin), false);

    // An operator token that explicitly carries client:admin may pair remotely.
    const ops = tokensMod.issueAccessToken({ name: 'ops-console', kind: 'device', scopes: ['client:read', 'client:admin'] });
    const opsStart = await rawReq({ port: peerClientPort, method: 'POST', reqPath: '/api/hub/tv/pair/start', headers: bearer(ops.token) });
    assert.equal(opsStart.status, 200);
    assert.match(JSON.parse(opsStart.body).pin, /^\d{6}$/);
    tokensMod.revokeAccessToken(ops.record.id);
  });

  it('revokes and rotates one token without affecting the others, and retires the legacy token', async () => {
    const before = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: bearer(deviceToken) });
    assert.equal(before.status, 200);

    // Lost phone: revoke it. No restart, other tokens keep working.
    const cli = cliMod.runTokenCli(['revoke', 'phone']);
    assert.equal(cli.code, 0);
    const afterRevoke = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: bearer(deviceToken) });
    assert.equal(afterRevoke.status, 401);
    const other = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: bearer(downloadDeviceToken) });
    assert.equal(other.status, 200);

    const rotated = tokensMod.rotateAccessToken('desk-pc');
    assert.notEqual(rotated.token, peerToken);
    assert.equal(rotated.record.id, peerId);
    const oldTok = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/catalog', headers: bearer(peerToken) });
    assert.equal(oldTok.status, 401);
    const newTok = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/catalog', headers: bearer(rotated.token) });
    assert.equal(newTok.status, 200);

    // CLI: issue prints the token once, list never does
    const issued = cliMod.runTokenCli(['issue', '--name', 'kitchen-tablet', '--kind', 'device', '--allow-downloads']);
    assert.equal(issued.code, 0);
    const printed = issued.lines.find((l) => /^mhd_/.test(l));
    assert.ok(printed);
    const listed = cliMod.runTokenCli(['list']);
    assert.ok(listed.lines.some((l) => l.includes('kitchen-tablet') && l.includes('client:download')));
    assert.equal(listed.lines.some((l) => l.includes(secretPart(printed))), false);
    assert.equal(cliMod.runTokenCli(['issue', '--name', 'x', '--kind', 'root']).code, 2);
    assert.equal(cliMod.runTokenCli(['issue', '--name', 'x', '--kind', 'peer', '--scopes', 'peer:read,everything']).code, 2);
    assert.equal(cliMod.runTokenCli(['revoke', 'no-such-token']).code, 1);

    // One device token on two hubs: export the record (hash only) and import it elsewhere
    const exported = cliMod.runTokenCli(['export', 'tablet']);
    assert.equal(exported.code, 0);
    assert.equal(exported.lines[0].includes(secretPart(downloadDeviceToken)), false);
    assert.equal(cliMod.runTokenCli(['import', exported.lines[0]]).code, 1); // already present on this hub
    assert.equal(cliMod.runTokenCli(['revoke', 'tablet']).code, 0);
    const gone = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: bearer(downloadDeviceToken) });
    assert.equal(gone.status, 401);
    assert.equal(cliMod.runTokenCli(['import', exported.lines[0]]).code, 0);
    const back = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: bearer(downloadDeviceToken) });
    assert.equal(back.status, 200);
    assert.equal(cliMod.runTokenCli(['import', '{"id":"zz","hash":"nope"}']).code, 1);

    // Finishing the migration: drop the shared token, everything else in secrets.json stays
    assert.equal(cliMod.runTokenCli(['retire-legacy']).code, 0);
    assert.equal(tokensMod.isLegacyPeerTokenActive(), false);
    const legacy = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/catalog', headers: bearer(LEGACY_TOKEN) });
    assert.equal(legacy.status, 401);
    const parsed = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
    assert.equal('peerToken' in parsed, false);
    assert.equal(parsed.tmdbApiKey, 'keep-me');
    assert.equal(tokensMod.hasAnyAccessCredential(), true);
  });
});
