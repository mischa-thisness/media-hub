import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// SEC-19: player IPC sockets live in a per-user 0700 directory and only sockets this user owns are trusted.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhipc-'));
process.env.NODE_ENV = 'test';
process.env.MEDIAHUB_DATA_DIR = path.join(tmpDir, 'data');
process.env.MEDIAHUB_MEDIA_ROOT = path.join(tmpDir, 'Media');
process.env.MEDIAHUB_DOWNLOADS_ROOT = path.join(tmpDir, 'Downloads');
fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });

const IS_WIN = process.platform === 'win32';

describe('Player IPC socket hardening (SEC-19)', () => {
  let player: typeof import('../player.js');
  const servers: net.Server[] = [];

  before(async () => {
    player = await import('../player.js');
  });

  after(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    try {
      // Windows keeps the SQLite file that importing player.js opened locked until exit.
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it('on Windows accepts only MediaHub mpv pipes and has no Unix socket directory', { skip: !IS_WIN }, () => {
    assert.equal(player.ipcSocketDir(tmpDir), null);
    assert.equal(player.isSafeIpcPath('\\\\.\\pipe\\mediahub-mpv-item1-1700000000-42'), true);
    assert.equal(player.isSafeIpcPath('\\\\.\\pipe\\other-pipe'), false);
    assert.equal(player.isSafeIpcPath('C:\\Temp\\mediahub-mpv-x.sock'), false);
  });

  it('creates /tmp/mediahub-<uid> style directories with mode 0700 and tightens a loose one', { skip: IS_WIN }, () => {
    const base = fs.mkdtempSync(path.join(tmpDir, 'b'));
    const dir = player.ipcSocketDir(base);
    assert.equal(dir, path.join(base, `mediahub-${process.getuid!()}`));
    assert.equal(fs.statSync(dir!).mode & 0o777, 0o700);

    fs.chmodSync(dir!, 0o777);
    assert.equal(player.ipcSocketDir(base), dir);
    assert.equal(fs.statSync(dir!).mode & 0o777, 0o700);
  });

  it('refuses a symlink or a plain file in place of the socket directory', { skip: IS_WIN }, () => {
    const linkBase = fs.mkdtempSync(path.join(tmpDir, 'l'));
    const elsewhere = fs.mkdtempSync(path.join(tmpDir, 'e'));
    fs.symlinkSync(elsewhere, path.join(linkBase, `mediahub-${process.getuid!()}`));
    assert.equal(player.ipcSocketDir(linkBase), null);

    const fileBase = fs.mkdtempSync(path.join(tmpDir, 'f'));
    fs.writeFileSync(path.join(fileBase, `mediahub-${process.getuid!()}`), 'x');
    assert.equal(player.ipcSocketDir(fileBase), null);
  });

  it('only accepts registered socket paths inside the private directory', { skip: IS_WIN }, () => {
    const dir = player.ipcSocketDir(fs.mkdtempSync(path.join(tmpDir, 'r')))!;
    assert.equal(player.isSafeIpcPath(path.join(dir, 'mediahub-iina-item1-1700000000.sock'), dir), true);
    assert.equal(player.isSafeIpcPath(path.join(dir, 'mediahub-mpv-item1-1700000000-42.sock'), dir), true);
    // The old shared-/tmp names, traversal out of the directory and foreign names are all refused.
    assert.equal(player.isSafeIpcPath('/tmp/mediahub-iina-item1-1700000000.sock', dir), false);
    assert.equal(player.isSafeIpcPath(path.join(dir, '..', 'mediahub-mpv-x.sock'), dir), false);
    assert.equal(player.isSafeIpcPath(path.join(dir, 'sub', 'mediahub-mpv-x.sock'), dir), false);
    assert.equal(player.isSafeIpcPath(path.join(dir, 'evil.sock'), dir), false);
    assert.equal(player.isSafeIpcPath(path.join(dir, 'mediahub-mpv-x.sock'), null), false);
  });

  it('discovers only real sockets owned by this user, never plain files or symlinks', { skip: IS_WIN }, async () => {
    const dir = player.ipcSocketDir(fs.mkdtempSync(path.join(tmpDir, 'd')))!;
    assert.equal(player.findNewestOwnedSocket(dir), null);

    fs.writeFileSync(path.join(dir, 'mediahub-mpv-plain.sock'), 'not a socket');
    assert.equal(player.findNewestOwnedSocket(dir), null);

    const sockPath = path.join(dir, 'mediahub-mpv-real.sock');
    const server = net.createServer();
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
    fs.symlinkSync(sockPath, path.join(dir, 'mediahub-mpv-zlink.sock'));

    assert.equal(player.isOwnedSocket(sockPath), true);
    assert.equal(player.isOwnedSocket(path.join(dir, 'mediahub-mpv-zlink.sock')), false);
    assert.equal(player.isOwnedSocket(path.join(dir, 'mediahub-mpv-plain.sock')), false);
    assert.equal(player.findNewestOwnedSocket(dir), sockPath);
  });
});
