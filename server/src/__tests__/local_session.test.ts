import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-local-session-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
const TRASH_DIR = path.join(TEST_ROOT, 'trash');

for (const d of [DATA_DIR, MEDIA_DIR, DOWNLOADS_DIR, TRASH_DIR]) fs.mkdirSync(d, { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_TRASH_DIR = TRASH_DIR;
process.env.MEDIAHUB_PEER_TOKEN = '';
process.env.MEDIAHUB_NODE_NAME = 'local-session-node';
process.env.MEDIAHUB_MCP_TOKEN = '';
process.env.MEDIAHUB_MCP_ENABLED = '';
process.env.MEDIAHUB_LOCAL_SESSION = '';
// Never reach a real Transmission / Prowlarr from this suite.
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
process.env.NODE_ENV = 'test';

type Res = { status: number; body: string };

/** Plain request with exactly the headers given (no session header is added for the caller). */
function request(port: number, method: string, reqPath: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const hdrs: Record<string, string | number> = { Host: `localhost:${port}`, ...headers };
    if (body !== undefined) hdrs['Content-Length'] = Buffer.byteLength(body, 'utf8');
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: hdrs, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('Local API session secret (SEC-10)', () => {
  let dbMod: typeof import('../db.js');
  let sessionMod: typeof import('../localSession.js');
  let server: http.Server;
  let port = 0;
  let secret = '';

  before(async () => {
    dbMod = await import('../db.js');
    sessionMod = await import('../localSession.js');
    const indexMod = await import('../index.js');
    server = http.createServer(indexMod.createApp());
    port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
    secret = fs.readFileSync(path.join(DATA_DIR, 'session.key'), 'utf8').trim();
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('creates a random session.key in the data directory, readable only by the owner on POSIX', () => {
    assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(sessionMod.getLocalSessionSecret(), secret);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(DATA_DIR, 'session.key')).mode & 0o077, 0);
    }
    // Kept across restarts: a fresh read of the file gives the same value.
    sessionMod.resetLocalSessionCache();
    assert.equal(sessionMod.getLocalSessionSecret(), secret);
  });

  it('refuses state-changing local requests without the secret, including body-less simple POSTs', async () => {
    for (const [method, p, hdrs] of [
      ['POST', '/api/hub/storage/clean-retired', {}],
      ['POST', '/api/hub/storage/clean-retired', { 'Content-Type': 'text/plain' }],
      ['POST', '/api/hub/organize', {}],
      ['POST', '/api/hub/library/scan', {}],
      ['POST', '/API/HUB/ORGANIZE', {}],
      ['DELETE', '/api/hub/playlists/x', {}],
    ] as Array<[string, string, Record<string, string>]>) {
      const r = await request(port, method, p, hdrs);
      assert.equal(r.status, 401, `${method} ${p}`);
      assert.equal(JSON.parse(r.body).code, 'local_session_required');
    }
    const wrong = await request(port, 'POST', '/api/hub/organize', { 'X-MediaHub-Session': `${secret.slice(0, -1)}x` });
    assert.equal(wrong.status, 401);
  });

  it('lets the same request through with the secret', async () => {
    // Body-less clean-retired passes the gate and is then refused by the route itself (no selection).
    const r = await request(port, 'POST', '/api/hub/storage/clean-retired', { 'X-MediaHub-Session': secret });
    assert.equal(r.status, 400);
    assert.match(JSON.parse(r.body).error, /Select the retired folders/);
  });

  it('holds side-effect GETs to the session and keeps plain reads open', async () => {
    assert.equal((await request(port, 'GET', '/api/hub/peer/status?refresh=1')).status, 401);
    assert.equal((await request(port, 'GET', '/api/hub/ai/concierge?force=1')).status, 401);
    assert.equal((await request(port, 'GET', '/api/hub/scout?force=1')).status, 401);
    assert.equal((await request(port, 'GET', '/api/hub/peer/status')).status, 200);
    assert.equal((await request(port, 'GET', '/api/hub/health')).status, 200);

    // GET /ai/concierge only ever returns the cache, even with the secret and ?force=1.
    const c = await request(port, 'GET', '/api/hub/ai/concierge?force=1&generate=1', { 'X-MediaHub-Session': secret });
    assert.equal(c.status, 200);
    assert.deepEqual(JSON.parse(c.body), { cached: false, brief: null });
  });

  it('accepts only this listener\'s own origin from a local browser', async () => {
    const other = await request(port, 'POST', '/api/hub/storage/clean-retired', {
      'X-MediaHub-Session': secret,
      Origin: `http://localhost:${port === 65535 ? port - 1 : port + 1}`,
    });
    assert.equal(other.status, 403);
    for (const host of ['localhost', '127.0.0.1']) {
      const same = await request(port, 'POST', '/api/hub/storage/clean-retired', {
        'X-MediaHub-Session': secret,
        Origin: `http://${host}:${port}`,
      });
      assert.equal(same.status, 400, host);
    }
    assert.equal((await request(port, 'GET', '/api/hub/health', { Origin: 'https://localhost' })).status, 403);
    assert.equal((await request(port, 'GET', '/api/hub/health', { Origin: 'null' })).status, 403);
  });

  it('keeps the documented agent routes (loopback, no Origin) working without the secret', async () => {
    const r = await request(
      port,
      'POST',
      '/mcp',
      { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    );
    assert.equal(r.status, 200);
  });

  it('trashes only retired folders that are selected and currently listed', async () => {
    const victim = path.join(TEST_ROOT, 'NotRetired');
    fs.mkdirSync(victim, { recursive: true });
    const r = await request(
      port,
      'POST',
      '/api/hub/storage/clean-retired',
      { 'X-MediaHub-Session': secret, 'Content-Type': 'application/json' },
      JSON.stringify({ paths: [victim] })
    );
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.count, 0);
    assert.deepEqual(body.rejected, [victim]);
    assert.equal(fs.existsSync(victim), true);
  });

  it('pure helpers: origin match, method rules and the off switch', () => {
    const { isSameListenerOrigin, localRequestNeedsSession, isLocalSessionEnforced } = sessionMod;
    assert.equal(isSameListenerOrigin('http://localhost:3100', 3100), true);
    assert.equal(isSameListenerOrigin('http://[::1]:3100', 3100), true);
    assert.equal(isSameListenerOrigin('http://localhost:5173', 3100), false);
    assert.equal(isSameListenerOrigin('http://localhost', 3100), false);
    assert.equal(isSameListenerOrigin('http://evil.example:3100', 3100), false);
    assert.equal(isSameListenerOrigin('not a url', 3100), false);

    assert.equal(localRequestNeedsSession('GET', '/api/hub/library', ''), false);
    assert.equal(localRequestNeedsSession('HEAD', '/api/hub/library', ''), false);
    assert.equal(localRequestNeedsSession('OPTIONS', '/api/hub/organize', ''), false);
    assert.equal(localRequestNeedsSession('POST', '/api/hub/library/progress', ''), true);
    assert.equal(localRequestNeedsSession('PUT', '/api/hub/settings', ''), true);
    assert.equal(localRequestNeedsSession('GET', '/api/hub/scout/', 'force=0'), true);
    assert.equal(localRequestNeedsSession('GET', '/api/hub/%73cout', 'force=1'), true);

    assert.equal(isLocalSessionEnforced({}), true);
    assert.equal(isLocalSessionEnforced({ MEDIAHUB_LOCAL_SESSION: 'on' }), true);
    assert.equal(isLocalSessionEnforced({ MEDIAHUB_LOCAL_SESSION: 'off' }), false);
    assert.equal(isLocalSessionEnforced({ MEDIAHUB_LOCAL_SESSION: '0' }), false);
  });

  it('tokens session-url prints a fragment link carrying the secret', async () => {
    const cli = await import('../tokenCli.js');
    const out = cli.runTokenCli(['session-url', '--port', '3100']);
    assert.equal(out.code, 0);
    assert.equal(out.lines[0], `http://localhost:3100/#mh-session=${secret}`);
    assert.equal(cli.runTokenCli(['session-url', '--port', 'abc']).code, 2);
  });
});
