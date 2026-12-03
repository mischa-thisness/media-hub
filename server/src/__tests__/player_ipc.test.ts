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

// COR-28: IINA sessions are followed through their IPC socket, and missed polls do not end them.
describe('Player session lifecycle (COR-28)', () => {
  let player: typeof import('../player.js');

  before(async () => {
    player = await import('../player.js');
  });

  const baseOpts = {
    isMac: true,
    ipcPath: '/tmp/mediahub-501/mediahub-mpv-x.sock',
    title: 'Film',
    partFiles: [] as string[],
    startPart: 0,
    resumeSec: 0,
    subtitles: [] as string[],
    targetPath: '/Media/Movies/Film.mkv',
  };

  it('keeps iina-cli running so its exit means IINA quit, not "handed off"', () => {
    const args = player.buildPlayerArgs({ name: 'IINA', ipcCapable: true }, baseOpts);
    assert.ok(args.includes('--keep-running'));
    assert.ok(args.includes('--mpv-input-ipc-server=/tmp/mediahub-501/mediahub-mpv-x.sock'));
    assert.equal(args[args.length - 1], '/Media/Movies/Film.mkv');
    const mpvArgs = player.buildPlayerArgs({ name: 'mpv', ipcCapable: true }, { ...baseOpts, isMac: false });
    assert.ok(!mpvArgs.includes('--keep-running'));
    assert.deepEqual(mpvArgs.slice(-2), ['--', '/Media/Movies/Film.mkv']);
  });

  it('classifies IPC answers as value, miss or gone', () => {
    assert.equal(player.classifyIpcProbe({ ok: true, data: 12.5 }, true), 'value');
    assert.equal(player.classifyIpcProbe({ ok: false, error: 'property unavailable' }, true), 'miss');
    assert.equal(player.classifyIpcProbe({ ok: false, error: 'mpv_ipc_timeout' }, true), 'miss');
    assert.equal(player.classifyIpcProbe({ ok: true, data: null }, true), 'miss');
    assert.equal(player.classifyIpcProbe({ ok: false, error: 'connect ECONNREFUSED /tmp/x.sock' }, true), 'gone');
    assert.equal(player.classifyIpcProbe({ ok: false, error: 'mpv_ipc_closed' }, true), 'gone');
    assert.equal(player.classifyIpcProbe({ ok: false, error: 'property unavailable' }, false), 'gone');
  });

  it('survives startup and missed polls, ends once the socket is gone', () => {
    const live = player.createIpcLiveness({ startupPolls: 5, missPolls: 4, gonePolls: 2 });
    // The socket does not exist yet while IINA starts.
    for (let i = 0; i < 4; i++) assert.equal(live.record('gone'), false);
    assert.equal(live.record('value'), false);
    // A seek or a buffering peer stream: a few misses and one refused connect do not end the session.
    assert.equal(live.record('miss'), false);
    assert.equal(live.record('gone'), false);
    assert.equal(live.record('miss'), false);
    assert.equal(live.record('value'), false);
    // Two refused connects in a row: the player has exited.
    assert.equal(live.record('gone'), false);
    assert.equal(live.record('gone'), true);
  });

  it('gives up on a player that never answers or stays idle', () => {
    const neverUp = player.createIpcLiveness({ startupPolls: 3 });
    assert.equal(neverUp.record('gone'), false);
    assert.equal(neverUp.record('miss'), false);
    assert.equal(neverUp.record('gone'), true);

    const idle = player.createIpcLiveness({ missPolls: 3 });
    idle.record('value');
    assert.equal(idle.record('miss'), false);
    assert.equal(idle.record('miss'), false);
    assert.equal(idle.record('miss'), true);
  });
});
