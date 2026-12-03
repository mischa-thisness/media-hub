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
