import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-origin-isolation-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
for (const d of [DATA_DIR, MEDIA_DIR, DOWNLOADS_DIR]) fs.mkdirSync(d, { recursive: true });
process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_NODE_NAME = 'origin-isolation-node';
process.env.MEDIAHUB_MCP_TOKEN = '';
process.env.MEDIAHUB_MCP_ENABLED = '';
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
process.env.NODE_ENV = 'test';

// dist/__tests__ -> repository root
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

function get(port: number, reqPath: string): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: reqPath, headers: { Host: `localhost:${port}` }, agent: false },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('Retro player origin isolation (SEC-5)', () => {
  let indexMod: typeof import('../index.js');
  let server: http.Server | null = null;
  let port = 0;

  before(async () => {
    indexMod = await import('../index.js');
    server = http.createServer(indexMod.createApp());
    port = await new Promise<number>((resolve) => server!.listen(0, '127.0.0.1', () => resolve((server!.address() as net.AddressInfo).port)));
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    try {
      (await import('../db.js')).getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('the static handler gives emulator.html an opaque-origin sandbox under any spelling of its name', () => {
    const set = (file: string) => {
      const headers: Record<string, string> = {};
      indexMod.setStaticSecurityHeaders({ setHeader: (k: string, v: string) => (headers[k] = v) }, file);
      return headers['Content-Security-Policy'];
    };
    assert.equal(set(path.join('web', 'dist', 'emulator.html')), 'sandbox allow-scripts allow-downloads');
    assert.equal(set(path.join('web', 'dist', 'EMULATOR.HTML')), 'sandbox allow-scripts allow-downloads');
    assert.equal(set(path.join('web', 'dist', 'index.html')), undefined);
    assert.equal(indexMod.EMULATOR_PAGE_CSP.includes('allow-same-origin'), false);
  });

  it('a built emulator.html is served with the sandbox CSP', async (t) => {
    if (!fs.existsSync(path.join(REPO_ROOT, 'web', 'dist', 'emulator.html'))) {
      t.skip('web/dist is not built');
      return;
    }
    for (const p of ['/emulator.html', '/%65mulator.html']) {
      const res = await get(port, p);
      assert.equal(res.status, 200, p);
      assert.equal(res.headers['content-security-policy'], 'sandbox allow-scripts allow-downloads', p);
    }
  });

  it('the SPA frames the player without allow-same-origin and passes the ROM by postMessage', () => {
    const modal = read('web/src/components/EmulatorModal.tsx');
    assert.match(modal, /sandbox=\{EMULATOR_SANDBOX\}/);
    assert.match(modal, /EMULATOR_SANDBOX = 'allow-scripts allow-downloads'/);
    assert.equal(/allow-same-origin/.test(modal.replace(/\/\/.*$/gm, '')), false);
    assert.equal(/[?&]rom=/.test(modal), false, 'the ROM URL is no longer handed to the frame');

    const page = read('web/public/emulator.html');
    assert.match(page, /window\.origin !== 'null'/, 'the page refuses to load the runtime on a real origin');
    assert.match(page, /event\.source !== window\.parent \|\| event\.origin !== hubOrigin/);
    assert.equal(/params\.get\('rom'\)/.test(page), false);
  });
});

describe('Peer-relayed bytes cannot become a page on the hub origin (SEC-8)', () => {
  it('checks the relayed Content-Type against what the route expects', async () => {
    const { safePeerContentType } = await import('../peerMesh.js');
    assert.equal(safePeerContentType('image/webp', 'thumb'), 'image/webp');
    assert.equal(safePeerContentType('video/mp4', 'thumb'), 'application/octet-stream');
    assert.equal(safePeerContentType('application/pdf', 'thumb'), 'application/octet-stream');
    assert.equal(safePeerContentType('image/svg+xml', 'thumb'), 'application/octet-stream');
    assert.equal(safePeerContentType('text/vtt; charset=utf-8', 'sub'), 'text/vtt; charset=utf-8');
    assert.equal(safePeerContentType('application/x-subrip; charset=utf-8', 'sub'), 'application/x-subrip; charset=utf-8');
    assert.equal(safePeerContentType('text/html', 'sub'), 'application/octet-stream');
    assert.equal(safePeerContentType('application/pdf', 'sub'), 'application/octet-stream');
    assert.equal(safePeerContentType('application/pdf', 'file'), 'application/pdf');
    assert.equal(safePeerContentType('text/html', 'file'), 'application/octet-stream');
    assert.equal(safePeerContentType('image/png, text/html', 'thumb'), 'application/octet-stream');
  });

  it('sends nosniff and a CSP sandbox on relayed responses (not on PDFs, which Chromium will not show sandboxed)', async () => {
    const { setPeerRelayHeaders } = await import('../peerMesh.js');
    const relay = (ct: string | null, kind: 'file' | 'sub' | 'thumb') => {
      const headers: Record<string, string> = {};
      setPeerRelayHeaders({ setHeader: (k: string, v: string) => (headers[k] = v) }, ct, kind);
      return headers;
    };
    const html = relay('text/html; charset=utf-8', 'file');
    assert.equal(html['Content-Type'], 'application/octet-stream');
    assert.equal(html['X-Content-Type-Options'], 'nosniff');
    assert.equal(html['Content-Security-Policy'], 'sandbox');
    assert.equal(relay('video/mp4', 'file')['Content-Security-Policy'], 'sandbox');
    assert.equal(relay('image/jpeg', 'thumb')['Content-Security-Policy'], 'sandbox');
    const pdf = relay('application/pdf', 'file');
    assert.equal(pdf['Content-Type'], 'application/pdf');
    assert.equal(pdf['X-Content-Type-Options'], 'nosniff');
    assert.equal(pdf['Content-Security-Policy'], undefined);
  });

  it('every peer proxy route uses the relay headers instead of copying the upstream type', () => {
    const src = read('server/src/peerMesh.ts');
    for (const kind of ['file', 'sub', 'thumb']) {
      assert.ok(src.includes(`setPeerRelayHeaders(res, upstream.headers.get('content-type'), '${kind}')`), kind);
    }
    assert.equal(/setHeader\('Content-Type', upstream\.headers/.test(src), false);
    assert.equal(/setHeader\('Content-Type', safePeerContentType\(upstream/.test(src), false);
  });
});

// The desktop shells cannot be compiled or run by this suite, so it pins the checks in their source (SEC-9).
describe('Native shell bridges answer only the hub page and validate every path (SEC-9)', () => {
  it('Windows: e.Source must be the hub origin, every play entry is checked, UNC paths are refused', () => {
    const form = read('windows/MediaHubApp/MainForm.cs');
    const player = read('windows/MediaHubApp/MpvPlayerBridge.cs');
    const policy = read('windows/MediaHubApp/LocalPathPolicy.cs');
    assert.ok(form.includes('if (!LocalPathPolicy.IsHubDocument(e.Source)) return;'));
    assert.ok(form.includes('if (!LocalPathPolicy.IsAllowedPath(fp)) return;'), 'reveal refuses UNC paths');
    assert.ok(form.includes('if (!LocalPathPolicy.IsHubDocument(uri.ToString()))'), 'main frame stays on the hub origin');
    assert.ok(player.includes('!req.Files.All(IsValidTarget)'));
    assert.ok(player.includes('LocalPathPolicy.IsExistingLocalFile(target)'));
    assert.equal(/File\.Exists\((target|sub)\)/.test(player), false, 'no File.Exists on an unchecked path');
    assert.ok(policy.includes('uri.Port == HubConfig.Port'));
  });

  it('macOS: messages need the main frame on the hub origin, every IINA entry is checked', () => {
    const swift = read('MediaHubApp.swift');
    assert.ok(swift.includes('guard isHubMainFrame(message.frameInfo),'));
    assert.ok(swift.includes('files.allSatisfy({ isAllowedStreamURL($0) || isExistingAbsoluteFile($0) })'));
    assert.ok(swift.includes('if isHubURL(url) {'));
    assert.equal(swift.includes('if host == "localhost" || host == "127.0.0.1" {'), false);
  });
});

// COR-39: the shells follow the daemon's PORT and data dir instead of hard-coding :3100 and the default folder.
describe('Native shells use the configured port and data dir (COR-39)', () => {
  it('Windows: one HubConfig reads PORT; no shell file hard-codes the hub URL', () => {
    const config = read('windows/MediaHubApp/HubConfig.cs');
    assert.ok(config.includes('Environment.GetEnvironmentVariable("PORT")'));
    for (const file of ['DaemonManager.cs', 'LocalPathPolicy.cs', 'MainForm.cs', 'MpvPlayerBridge.cs']) {
      const src = read(`windows/MediaHubApp/${file}`);
      assert.equal(/(localhost|127\.0\.0\.1):3100/.test(src), false, file);
    }
    assert.ok(read('windows/MediaHubApp/LocalSession.cs').includes('"MEDIAHUB_DATA_DIR"'));
  });

  it('macOS: the app reads PORT / MEDIAHUB_DATA_DIR or the values build-app.sh records, and passes them on', () => {
    const swift = read('MediaHubApp.swift');
    assert.equal(/(localhost|127\.0\.0\.1):3100/.test(swift), false);
    assert.ok(swift.includes('environment["PORT"]'));
    assert.ok(swift.includes('forInfoDictionaryKey: "MediaHubPort"'));
    assert.ok(swift.includes('forInfoDictionaryKey: "MediaHubDataDir"'));
    assert.ok(swift.includes('env["PORT"] = String(hubPort)'));
    const build = read('scripts/build-app.sh');
    assert.ok(build.includes('MediaHubPort') && build.includes('MediaHubDataDir'));
    assert.ok(/for key in MEDIAHUB_DATA_DIR [^\n]*\bPORT; do/.test(read('scripts/setup-macos.sh')));
  });
});
