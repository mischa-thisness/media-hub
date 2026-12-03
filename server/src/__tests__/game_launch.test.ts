import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { withLocalSession } from './localSessionHeader.js';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-game-launch-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const MEDIA_DIR = path.join(TEST_ROOT, 'Media');
const DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
const TRASH_DIR = path.join(TEST_ROOT, 'trash');

for (const d of [DATA_DIR, MEDIA_DIR, DOWNLOADS_DIR, TRASH_DIR]) fs.mkdirSync(d, { recursive: true });

process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = MEDIA_DIR;
process.env.MEDIAHUB_DOWNLOADS_DIR = DOWNLOADS_DIR;
process.env.MEDIAHUB_TRASH_DIR = TRASH_DIR;
process.env.MEDIAHUB_PEER_TOKEN = 'test-peer-token-game-launch-0123456789abcdef';
process.env.MEDIAHUB_NODE_NAME = 'game-launch-node';
process.env.MEDIAHUB_MCP_TOKEN = '';
process.env.MEDIAHUB_MCP_ENABLED = '';
// Never reach a real Transmission / Prowlarr from this suite.
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
process.env.NODE_ENV = 'test';

function request(port: number, method: string, reqPath: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = withLocalSession({ Host: `localhost:${port}` });
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body, 'utf8');
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('Game launch lock-down (SEC-2)', () => {
  let dbMod: typeof import('../db.js');
  let platformMod: typeof import('../platform.js');
  let scannerMod: typeof import('../scanner.js');
  let discoverMod: typeof import('../routes/discover.js');
  let server: http.Server;
  let port = 0;

  before(async () => {
    dbMod = await import('../db.js');
    platformMod = await import('../platform.js');
    scannerMod = await import('../scanner.js');
    discoverMod = await import('../routes/discover.js');
    const indexMod = await import('../index.js');
    server = http.createServer(indexMod.createApp());
    port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('the daemon no longer launches anything over HTTP, even for a genuinely local caller', async () => {
    const gamePath = path.join(MEDIA_DIR, 'Games', 'PC', 'Local Game.exe');
    fs.mkdirSync(path.dirname(gamePath), { recursive: true });
    fs.writeFileSync(gamePath, 'not a real executable');

    const post = await request(port, 'POST', '/api/hub/library/launch-game', JSON.stringify({ filePath: gamePath }));
    assert.equal(post.status, 410);
    assert.match(JSON.parse(post.body).error, /desktop app/);

    const get = await request(port, 'GET', '/api/hub/library/launch-game');
    assert.equal(get.status, 410);

    assert.equal('launchGamePath' in platformMod, false, 'the server-side launcher (cmd.exe /c start) must stay removed');
  });

  it('game downloads are staged outside Media/Games for every platform value', () => {
    const { GAMES_ROOT, GAME_DOWNLOADS_ROOT, isPathInside } = platformMod;
    assert.equal(isPathInside(GAME_DOWNLOADS_ROOT, GAMES_ROOT), false);
    assert.equal(isPathInside(GAMES_ROOT, GAME_DOWNLOADS_ROOT), false);

    const candidates: any[] = [undefined, 'PC', 'macOS', 'ROMs', 'bogus', '..', '../Games/PC', '..\\Games\\PC', ['PC'], { a: 1 }];
    for (const platform of candidates) {
      const dir = discoverMod.resolveDownloadDir('game', platform);
      assert.equal(isPathInside(dir, GAME_DOWNLOADS_ROOT), true, `staged: ${String(platform)}`);
      assert.equal(isPathInside(dir, GAMES_ROOT), false, `not in Games: ${String(platform)}`);
    }
    assert.equal(discoverMod.resolveDownloadDir('game', 'ROMs'), path.join(GAME_DOWNLOADS_ROOT, 'ROMs'));
    assert.equal(discoverMod.resolveDownloadDir('game', 'bogus'), path.join(GAME_DOWNLOADS_ROOT, 'PC'));
  });

  it('classifies staged downloads as quarantined and never as launchable', () => {
    const { classifyGameFile } = scannerMod;

    for (const isWindows of [true, false]) {
      for (const ext of ['.exe', '.msi', '.dmg', '.pkg', '.app', '.EXE']) {
        const cls = classifyGameFile(ext, true, isWindows);
        assert.equal(cls?.kind, 'installer', ext);
        assert.equal(cls?.quarantined, true, ext);
      }
      // Shortcuts and scripts that arrive through a download are not listed at all.
      for (const ext of ['.lnk', '.url', '.bat', '.cmd', '.ps1', '.txt', '']) {
        assert.equal(classifyGameFile(ext, true, isWindows), null, ext);
      }
      // ROM images are emulator data and stay playable from the staging folder.
      const rom = classifyGameFile('.gba', true, isWindows);
      assert.equal(rom?.kind, 'rom');
      assert.equal(rom?.quarantined, false);
    }

    // Files the user placed in Media/Games keep their previous classification.
    assert.equal(classifyGameFile('.exe', false, true)?.kind, 'native');
    assert.equal(classifyGameFile('.url', false, true)?.kind, 'native');
    assert.equal(classifyGameFile('.exe', false, false)?.kind, 'installer');
    assert.equal(classifyGameFile('.app', false, false)?.kind, 'native');
    assert.equal(classifyGameFile('.msi', false, true)?.quarantined, false);
  });

  it('the scanner lists a staged executable as quarantined and skips staged shortcuts', async () => {
    const { GAME_DOWNLOADS_ROOT } = platformMod;
    const stagedDir = path.join(GAME_DOWNLOADS_ROOT, 'PC', 'Some Release');
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.mkdirSync(path.join(GAME_DOWNLOADS_ROOT, 'ROMs'), { recursive: true });
    const stagedExe = path.join(stagedDir, 'setup&calc.exe');
    const stagedBat = path.join(stagedDir, 'run.bat');
    const stagedUrl = path.join(stagedDir, 'play.url');
    const stagedRom = path.join(GAME_DOWNLOADS_ROOT, 'ROMs', 'Homebrew.gba');
    fs.writeFileSync(stagedExe, 'x');
    fs.writeFileSync(stagedBat, 'x');
    fs.writeFileSync(stagedUrl, '[InternetShortcut]\nURL=file:///C:/Windows/System32/calc.exe\n');
    fs.writeFileSync(stagedRom, 'x');

    await scannerMod.scanAllLibraries();

    const rows = dbMod
      .getDb()
      .prepare(`SELECT file_path, extra_json FROM media_items WHERE category = 'game'`)
      .all() as Array<{ file_path: string; extra_json: string }>;
    const byPath = new Map(rows.map((r) => [r.file_path, JSON.parse(r.extra_json || '{}')]));

    assert.equal(byPath.get(stagedExe)?.kind, 'installer');
    assert.equal(byPath.get(stagedExe)?.quarantined, true);
    assert.equal(byPath.has(stagedBat), false);
    assert.equal(byPath.has(stagedUrl), false);
    assert.equal(byPath.get(stagedRom)?.kind, 'rom');

    const placed = byPath.get(path.join(MEDIA_DIR, 'Games', 'PC', 'Local Game.exe'));
    assert.ok(placed, 'a file the user placed in Media/Games is still listed');
    assert.notEqual(placed.quarantined, true);
  });
});
