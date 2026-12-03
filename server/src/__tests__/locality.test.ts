import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { withLocalSession } from './localSessionHeader.js';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-locality-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
const TRASH_DIR = path.join(TEST_ROOT, 'trash');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Movies'), { recursive: true });
fs.mkdirSync(path.join(MEDIA_DIR, 'Whisparr'), { recursive: true });
fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
fs.mkdirSync(TRASH_DIR, { recursive: true });

const PEER_TOKEN = 'test-peer-token-locality-0123456789abcdef';

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_TRASH_DIR = TRASH_DIR;
process.env.MEDIAHUB_PEER_TOKEN = PEER_TOKEN;
process.env.MEDIAHUB_NODE_NAME = 'locality-node';
process.env.MEDIAHUB_NODE_LABEL = 'Locality Node';
// No agent token: remote MCP access must be refused outright.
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

/** Sends a raw HTTP/1.0 request with no Host header at all and returns the status code. */
function http10NoHost(port: number, reqPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET ${reqPath} HTTP/1.0\r\n\r\n`);
    });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => (buf += d));
    sock.on('error', reject);
    sock.on('close', () => {
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(buf);
      if (m) resolve(Number(m[1]));
      else reject(new Error(`No HTTP status line in response: ${buf.slice(0, 80)}`));
    });
  });
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

function fakeReq(remoteAddress: string | undefined, headers: Record<string, string>): http.IncomingMessage {
  return { socket: { remoteAddress }, headers } as unknown as http.IncomingMessage;
}

describe('MediaHub socket-based locality & dedicated peer listener (SEC-1)', () => {
  let dbMod: typeof import('../db.js');
  let indexMod: typeof import('../index.js');
  let localityMod: typeof import('../locality.js');

  let mainServer: http.Server;
  let spoofedServer: http.Server;
  let peerServer: http.Server;
  let peerClientServer: http.Server;
  let mainPort = 0;
  let spoofedPort = 0;
  let peerPort = 0;
  let peerClientPort = 0;

  const bearer = { Authorization: `Bearer ${PEER_TOKEN}` };

  before(async () => {
    dbMod = await import('../db.js');
    localityMod = await import('../locality.js');
    indexMod = await import('../index.js');

    const db = dbMod.getDb();
    const moviePath = path.join(MEDIA_DIR, 'Movies', 'Locality Film (2026).mkv');
    const adultPath = path.join(MEDIA_DIR, 'Whisparr', 'LocalityPrivate.mp4');
    fs.writeFileSync(moviePath, 'LOCALITY-MOVIE-BYTES');
    fs.writeFileSync(adultPath, 'LOCALITY-PRIVATE-BYTES');
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, year, file_path, size_bytes, added_at, enriched)
       VALUES ('mov_loc_1', 'movie', 'Locality Film', 'locality film', '2026', ?, 20, 1000, 1)`
    ).run(moviePath);
    db.prepare(
      `INSERT INTO media_items (id, category, title, sort_title, file_path, added_at)
       VALUES ('adult_loc_1', 'adult', 'Locality Private', 'locality private', ?, 1001)`
    ).run(adultPath);

    const app = indexMod.createApp();

    // Main (local) listener exactly as the daemon runs it.
    mainServer = http.createServer(app);
    mainPort = await listen(mainServer);

    // Same app, but every connection reports a non-loopback peer address (a LAN / tailnet client
    // connecting directly to a daemon bound beyond loopback). 192.0.2.0/24 is TEST-NET-1.
    spoofedServer = http.createServer((req, res) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.44', configurable: true });
      app(req, res);
    });
    spoofedPort = await listen(spoofedServer);

    // Dedicated peer listener (default: peer API only) and with the native-client API opted in.
    peerServer = http.createServer(indexMod.createPeerListenerHandler(app));
    peerPort = await listen(peerServer);
    peerClientServer = http.createServer(indexMod.createPeerListenerHandler(app, { clientApi: true }));
    peerClientPort = await listen(peerClientServer);
  });

  after(async () => {
    for (const s of [mainServer, spoofedServer, peerServer, peerClientServer]) {
      if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('classifies loopback addresses, Host headers and forwarding headers', () => {
    const { isLoopbackAddress, isLocalHostHeader, hasForwardingHeaders, isLocalRequest, isTailscaleAddress } = localityMod;

    for (const a of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(a), true, a);
    for (const a of [undefined, '', '10.0.0.5', '192.168.1.20', '100.64.0.20', '::ffff:10.0.0.5', 'fe80::1', '1127.0.0.1', '127.0.0.1.evil']) {
      assert.equal(isLoopbackAddress(a), false, String(a));
    }

    assert.equal(isLocalHostHeader(undefined), false, 'a missing Host header is never local');
    assert.equal(isLocalHostHeader('localhost:3100'), true);
    assert.equal(isLocalHostHeader('127.0.0.1'), true);
    assert.equal(isLocalHostHeader('[::1]:3100'), true);
    assert.equal(isLocalHostHeader('localhost.attacker.example'), false);

    assert.equal(hasForwardingHeaders({ host: 'localhost' }), false);
    assert.equal(hasForwardingHeaders({ 'x-forwarded-for': '100.64.0.9' }), true);
    assert.equal(hasForwardingHeaders({ forwarded: 'for=100.64.0.9' }), true);
    assert.equal(hasForwardingHeaders({ 'tailscale-user-login': 'someone@example.com' }), true);

    // Host: localhost is not enough from a non-loopback socket.
    assert.equal(isLocalRequest(fakeReq('192.0.2.44', { host: 'localhost:3100' })), false);
    assert.equal(isLocalRequest(fakeReq('100.64.0.20', { host: '127.0.0.1:3100' })), false);
    assert.equal(isLocalRequest(fakeReq(undefined, { host: 'localhost' })), false);
    // Loopback socket relaying for someone else is remote.
    assert.equal(isLocalRequest(fakeReq('127.0.0.1', { host: 'localhost:3100', 'x-forwarded-for': '100.64.0.9' })), false);
    assert.equal(isLocalRequest(fakeReq('127.0.0.1', { host: 'localhost:3100', 'tailscale-user-login': 'a@example.com' })), false);
    // Missing or foreign Host on a loopback socket is remote (DNS rebinding / HTTP/1.0).
    assert.equal(isLocalRequest(fakeReq('127.0.0.1', {})), false);
    assert.equal(isLocalRequest(fakeReq('127.0.0.1', { host: 'rebind.attacker.example:3100' })), false);
    // The genuine local case.
    assert.equal(isLocalRequest(fakeReq('127.0.0.1', { host: '127.0.0.1:3100' })), true);
    assert.equal(isLocalRequest(fakeReq('::1', { host: '[::1]:3100' })), true);

    assert.equal(isTailscaleAddress('100.64.0.20'), true);
    assert.equal(isTailscaleAddress('100.127.255.254'), true);
    assert.equal(isTailscaleAddress('100.128.0.1'), false);
    assert.equal(isTailscaleAddress('192.168.1.20'), false);
    assert.equal(isTailscaleAddress('fd7a:115c:a1e0::1234'), true);
  });

  it('plans listeners: loopback main by default, refuses a non-loopback HOST without MEDIAHUB_ALLOW_REMOTE', () => {
    const { resolveListenerPlan } = localityMod;

    const def = resolveListenerPlan({});
    assert.equal(def.fatal, null);
    assert.deepEqual(def.main, { host: '127.0.0.1', port: 3100 });
    assert.deepEqual(def.peer, { host: '127.0.0.1', port: 3110, clientApi: false });

    for (const host of ['0.0.0.0', '::', '192.168.1.20', '100.64.0.20']) {
      const refused = resolveListenerPlan({ HOST: host });
      assert.match(String(refused.fatal), /Refusing to start/, host);
    }
    const allowed = resolveListenerPlan({ HOST: '0.0.0.0', MEDIAHUB_ALLOW_REMOTE: '1' });
    assert.equal(allowed.fatal, null);
    assert.equal(allowed.allowRemote, true);
    assert.equal(allowed.warnings.length > 0, true);
    assert.equal(resolveListenerPlan({ HOST: 'localhost' }).fatal, null);

    // Peer listener: Tailscale IP or loopback only, never the main port, can be switched off.
    assert.deepEqual(resolveListenerPlan({ MEDIAHUB_PEER_HOST: '100.64.0.20', MEDIAHUB_PEER_PORT: '8447' }).peer, {
      host: '100.64.0.20',
      port: 8447,
      clientApi: false,
    });
    assert.equal(resolveListenerPlan({ MEDIAHUB_PEER_HOST: '0.0.0.0' }).peer, null);
    assert.equal(resolveListenerPlan({ MEDIAHUB_PEER_HOST: '192.168.1.20' }).peer, null);
    assert.notEqual(resolveListenerPlan({ MEDIAHUB_PEER_HOST: '192.168.1.20', MEDIAHUB_ALLOW_REMOTE: '1' }).peer, null);
    assert.equal(resolveListenerPlan({ MEDIAHUB_PEER_PORT: '3100' }).peer, null);
    assert.equal(resolveListenerPlan({ MEDIAHUB_PEER_PORT: 'off' }).peer, null);
    assert.equal(resolveListenerPlan({ MEDIAHUB_PEER_PORT: '0' }).peer, null);
    assert.equal(resolveListenerPlan({ MEDIAHUB_PEER_PORT: 'banana' }).peer, null);
    assert.equal(resolveListenerPlan({ PORT: '4000' }).peer?.port, 4010);

    // secrets.json values apply, environment wins.
    const fromFile = resolveListenerPlan({}, { peerListenHost: '100.64.0.30', peerListenPort: 9000, peerClientApi: true });
    assert.deepEqual(fromFile.peer, { host: '100.64.0.30', port: 9000, clientApi: true });
    const envWins = resolveListenerPlan({ MEDIAHUB_PEER_PORT: '9001', MEDIAHUB_PEER_CLIENT_API: '0' }, { peerListenPort: 9000, peerClientApi: true });
    assert.equal(envWins.peer?.port, 9001);
    assert.equal(envWins.peer?.clientApi, false);
    assert.equal(resolveListenerPlan({}, { peerListenPort: false }).peer, null);
  });

  it('plans the Apple TV LAN bridge only on explicit opt-in and keeps it to private addresses', () => {
    const { resolveListenerPlan } = localityMod;

    // Off by default: nothing binds a LAN-facing port unless the owner asks for it.
    assert.equal(resolveListenerPlan({}).tv, null);
    assert.equal(resolveListenerPlan({ MEDIAHUB_TV_LAN: '0' }).tv, null);
    assert.equal(resolveListenerPlan({}, { tvLan: false }).tv, null);

    // Opt-in: every interface on :3101 by default (requests are still checked per socket), or a chosen host.
    assert.deepEqual(resolveListenerPlan({ MEDIAHUB_TV_LAN: '1' }).tv, { host: '0.0.0.0', port: 3101 });
    assert.deepEqual(resolveListenerPlan({}, { tvLan: true, tvLanHost: '192.168.1.20', tvLanPort: 3201 }).tv, {
      host: '192.168.1.20',
      port: 3201,
    });
    assert.deepEqual(resolveListenerPlan({ MEDIAHUB_TV_LAN: 'yes', MEDIAHUB_TV_HOST: '100.64.0.20' }).tv, { host: '100.64.0.20', port: 3101 });
    assert.deepEqual(resolveListenerPlan({ MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_HOST: 'fd00::20' }).tv, { host: 'fd00::20', port: 3101 });
    // Environment wins over secrets.json, including switching it off.
    assert.equal(resolveListenerPlan({ MEDIAHUB_TV_LAN: '0' }, { tvLan: true }).tv, null);
    assert.equal(resolveListenerPlan({ MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_PORT: '3301' }, { tvLanPort: 3201 }).tv?.port, 3301);

    // Public or named hosts, clashing or invalid ports are refused with a warning, not bound.
    for (const env of [
      { MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_HOST: '203.0.113.5' },
      { MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_HOST: 'hub.example.com' },
      { MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_HOST: '172.32.0.1' },
      { MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_PORT: '3100' },
      { MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_PORT: '3110' },
      { MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_PORT: '80' },
      { MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_PORT: 'banana' },
    ]) {
      const plan = resolveListenerPlan(env);
      assert.equal(plan.tv, null, JSON.stringify(env));
      assert.equal(plan.warnings.some((w) => /Apple TV LAN bridge disabled/.test(w)), true, JSON.stringify(env));
      assert.equal(plan.fatal, null);
    }
    assert.deepEqual(resolveListenerPlan({ MEDIAHUB_TV_LAN: '1', MEDIAHUB_TV_HOST: '203.0.113.5', MEDIAHUB_ALLOW_REMOTE: '1' }).tv, {
      host: '203.0.113.5',
      port: 3101,
    });
  });

  it('serves genuine loopback requests on the main listener without a token', async () => {
    const health = await rawReq({ port: mainPort, reqPath: '/api/hub/health' });
    assert.equal(health.status, 200);
    const lib = await rawReq({ port: mainPort, reqPath: '/api/hub/library?tab=video' });
    assert.equal(lib.status, 200);
    assert.ok(JSON.parse(lib.body).items.some((x: any) => x.id === 'mov_loc_1'));
    const ping = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/mcp',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(ping.status, 200);
  });

  it('rejects Host: localhost from a non-loopback socket (403) on REST and MCP', async () => {
    for (const host of [`localhost:${spoofedPort}`, `127.0.0.1:${spoofedPort}`, 'localhost']) {
      const res = await rawReq({ port: spoofedPort, reqPath: '/api/hub/library?tab=video', headers: { Host: host } });
      assert.equal(res.status, 403, host);
    }
    const health = await rawReq({ port: spoofedPort, reqPath: '/api/hub/health', headers: { Host: 'localhost' } });
    assert.equal(health.status, 403);
    const del = await rawReq({
      port: spoofedPort,
      method: 'DELETE',
      reqPath: '/api/hub/storage/item?id=mov_loc_1',
      headers: { Host: 'localhost' },
    });
    assert.equal(del.status, 403);
    const mcp = await rawReq({
      port: spoofedPort,
      method: 'POST',
      reqPath: '/mcp',
      headers: { Host: 'localhost', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    assert.equal(mcp.status, 403);
    // The spoofed-address listener is otherwise healthy: a valid peer token still reaches the peer API.
    const authed = await rawReq({ port: spoofedPort, reqPath: '/api/hub/peer/remote/catalog', headers: { Host: 'localhost', ...bearer } });
    assert.equal(authed.status, 200);
  });

  it('treats a loopback request carrying proxy forwarding headers as remote', async () => {
    const forwardingVariants: Record<string, string>[] = [
      { 'X-Forwarded-For': '100.64.0.9' },
      { Forwarded: 'for=100.64.0.9;proto=https' },
      { 'Tailscale-User-Login': 'someone@example.com' },
      { 'X-Real-IP': '100.64.0.9' },
    ];
    for (const extra of forwardingVariants) {
      const label = Object.keys(extra)[0];
      const res = await rawReq({
        port: mainPort,
        reqPath: '/api/hub/library?tab=video',
        headers: { Host: `localhost:${mainPort}`, ...extra },
      });
      assert.equal(res.status, 403, label);
    }

    // MCP: a proxied caller is remote; with no agent token configured remote access is refused outright.
    const mcp = await rawReq({
      port: mainPort,
      method: 'POST',
      reqPath: '/mcp',
      headers: { Host: `localhost:${mainPort}`, 'Content-Type': 'application/json', 'X-Forwarded-For': '100.64.0.9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    assert.equal(mcp.status, 403);

    // The Apple TV LAN bootstrap routes (health, pair claim, Top Shelf) are for direct private-LAN sockets only:
    // a caller relayed by a reverse proxy does not get them, whatever Host it presents.
    for (const host of ['192.168.1.50:3101', 'hub.example.ts.net', 'hub.local:3101']) {
      const relayed = { Host: host, 'X-Forwarded-For': '100.64.0.9' };
      const relayedHealth = await rawReq({ port: mainPort, reqPath: '/api/hub/health', headers: relayed });
      assert.equal(relayedHealth.status, 403, host);
      const relayedClaim = await rawReq({
        port: mainPort,
        method: 'POST',
        reqPath: '/api/hub/tv/pair/claim',
        headers: { ...relayed, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '000000' }),
      });
      assert.equal(relayedClaim.status, 403, host);
      const relayedTopShelf = await rawReq({ port: mainPort, reqPath: '/api/hub/tv/topshelf', headers: relayed });
      assert.equal(relayedTopShelf.status, 403, host);
    }
    // A tailnet Host header by itself is not a credential either (direct loopback socket, no token).
    const tailnetHostOnly = await rawReq({ port: mainPort, reqPath: '/api/hub/library?tab=video', headers: { Host: 'hub.example.ts.net' } });
    assert.equal(tailnetHostOnly.status, 403);

    // Upgrade path: an existing `tailscale serve` front end pointed at the main listener keeps working
    // for token-authenticated peers and native clients.
    const viaProxy = { Host: 'hub.example.ts.net', 'X-Forwarded-For': '100.64.0.9', 'Tailscale-User-Login': 'someone@example.com' };
    const peerCatalog = await rawReq({ port: mainPort, reqPath: '/api/hub/peer/remote/catalog', headers: { ...viaProxy, ...bearer } });
    assert.equal(peerCatalog.status, 200);
    const clientLib = await rawReq({ port: mainPort, reqPath: '/api/hub/library?tab=video', headers: { ...viaProxy, ...bearer } });
    assert.equal(clientLib.status, 200);
    const noToken = await rawReq({ port: mainPort, reqPath: '/api/hub/peer/remote/catalog', headers: viaProxy });
    assert.equal(noToken.status, 403);
    // No unauthenticated route is left for remote callers, health included.
    const proxiedHealth = await rawReq({ port: mainPort, reqPath: '/api/hub/health', headers: viaProxy });
    assert.equal(proxiedHealth.status, 403);
  });

  it('rejects a request with no Host header at all (HTTP/1.0)', async () => {
    assert.equal(await http10NoHost(mainPort, '/api/hub/health'), 403);
    assert.equal(await http10NoHost(mainPort, '/api/hub/library?tab=video'), 403);
    assert.equal(await http10NoHost(mainPort, '/api/v1/status'), 403);
  });

  it('peer listener: bearer token mandatory and only /api/hub/peer/remote/* is served', async () => {
    const localHost = { Host: `localhost:${peerPort}` };

    // Looks as local as it gets (loopback socket, Host: localhost) but nothing is local here.
    for (const reqPath of ['/api/hub/health', '/api/hub/library?tab=video', '/api/hub/peer/remote/catalog', '/mcp', '/']) {
      const res = await rawReq({ port: peerPort, reqPath, headers: localHost });
      assert.equal(res.status, 401, reqPath);
      assert.match(String(res.headers['www-authenticate']), /Bearer/);
    }
    const wrong = await rawReq({
      port: peerPort,
      reqPath: '/api/hub/peer/remote/catalog',
      headers: { ...localHost, Authorization: 'Bearer not-the-token' },
    });
    assert.equal(wrong.status, 401);
    assert.equal(await http10NoHost(peerPort, '/api/hub/health'), 401);

    const catalog = await rawReq({ port: peerPort, reqPath: '/api/hub/peer/remote/catalog', headers: { ...localHost, ...bearer } });
    assert.equal(catalog.status, 200);
    const cat = JSON.parse(catalog.body);
    assert.equal(cat.items.some((x: any) => x.id === 'mov_loc_1'), true);
    assert.equal(cat.items.some((x: any) => x.id === 'adult_loc_1'), false);

    // A valid peer token does not unlock anything outside the allowlist.
    for (const reqPath of [
      '/api/hub/health',
      '/api/hub/status',
      '/api/hub/library?tab=video',
      '/api/hub/file/mov_loc_1',
      '/api/hub/peer/status',
      '/api/hub/peer/stream/some-peer/mov_loc_1',
      '/api/hub/tv/hubs',
      '/api/v1/status',
      '/openapi.json',
      '/',
    ]) {
      const res = await rawReq({ port: peerPort, reqPath, headers: { ...localHost, ...bearer } });
      assert.equal(res.status, 403, reqPath);
    }
    const launch = await rawReq({
      port: peerPort,
      method: 'POST',
      reqPath: '/api/hub/library/launch-game',
      headers: { ...localHost, ...bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'mov_loc_1' }),
    });
    assert.equal(launch.status, 403);
    const mcp = await rawReq({
      port: peerPort,
      method: 'POST',
      reqPath: '/mcp',
      headers: { ...localHost, ...bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    });
    assert.equal(mcp.status, 403);
  });

  it('peer listener with the native-client API opted in still requires the token and blocks agent routes', async () => {
    const hdr = { Host: `localhost:${peerClientPort}` };

    const unauth = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: hdr });
    assert.equal(unauth.status, 401);

    const lib = await rawReq({ port: peerClientPort, reqPath: '/api/hub/library?tab=video', headers: { ...hdr, ...bearer } });
    assert.equal(lib.status, 200);
    assert.ok(JSON.parse(lib.body).items.some((x: any) => x.id === 'mov_loc_1'));

    const stream = await rawReq({
      port: peerClientPort,
      reqPath: '/api/hub/file/mov_loc_1',
      headers: { ...hdr, ...bearer, Range: 'bytes=0-7' },
    });
    assert.equal(stream.status, 206);
    assert.equal(stream.body, 'LOCALITY');

    const catalog = await rawReq({ port: peerClientPort, reqPath: '/api/hub/peer/remote/catalog', headers: { ...hdr, ...bearer } });
    assert.equal(catalog.status, 200);

    for (const reqPath of ['/api/v1/status', '/openapi.json', '/.well-known/agent.json']) {
      const res = await rawReq({ port: peerClientPort, reqPath, headers: { ...hdr, ...bearer } });
      assert.equal(res.status, 403, reqPath);
    }
    // Express routes case-insensitively, so the gate must classify mixed-case spellings the same way.
    for (const reqPath of ['/API/V1/status', '/Api/V1/Tool/mediahub_status', '/OpenAPI.json', '/MCP']) {
      const res = await rawReq({ port: peerClientPort, reqPath, headers: { ...hdr, ...bearer } });
      assert.equal(res.status, 403, reqPath);
      assert.match(res.body, /not available on the MediaHub peer listener/, reqPath);
    }
    const mcp = await rawReq({
      port: peerClientPort,
      method: 'POST',
      reqPath: '/mcp',
      headers: { ...hdr, ...bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    });
    assert.equal(mcp.status, 403);

    const badOrigin = await rawReq({
      port: peerClientPort,
      reqPath: '/api/hub/library?tab=video',
      headers: { ...hdr, ...bearer, Origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);

    // The Android app's loopback proxy forwards its WebView's own Origin (SEC-4); the hub must accept it.
    const proxyOrigin = await rawReq({
      port: peerClientPort,
      reqPath: '/api/hub/library?tab=video',
      headers: { ...hdr, ...bearer, Origin: 'http://127.0.0.1:45678' },
    });
    assert.equal(proxyOrigin.status, 200);
  });
});
