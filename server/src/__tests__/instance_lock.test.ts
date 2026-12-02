import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireInstanceLock, instanceLockAddress } from '../instanceLock.js';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-lock-test-'));
const SERVER_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');

function makeDataDir(name: string): string {
  const dir = path.join(TEST_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Runs the real daemon entrypoint against isolated temp folders and returns its exit code and output. */
function runDaemon(dataDir: string, port: number, timeoutMs = 20_000): Promise<{ code: number | null; output: string }> {
  const media = path.join(dataDir, 'Media');
  const downloads = path.join(dataDir, 'Downloads');
  fs.mkdirSync(media, { recursive: true });
  fs.mkdirSync(downloads, { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: {
        ...process.env,
        MEDIAHUB_DATA_DIR: dataDir,
        MEDIAHUB_MEDIA_DIR: media,
        MEDIAHUB_DOWNLOADS_DIR: downloads,
        MEDIAHUB_ORGANIZER_INTERVAL_MIN: '0',
        MEDIAHUB_PEERS: '',
        HOST: '127.0.0.1',
        PORT: String(port),
        NODE_ENV: 'test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

describe('Daemon single-instance lock (ENG-2 / COR-V1 / COR-19)', () => {
  after(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('allows one holder per data directory and frees the lock on release', async () => {
    const dir = makeDataDir('a');
    const first = await acquireInstanceLock(dir);
    assert.ok(first, 'first acquire must succeed');
    assert.equal(await acquireInstanceLock(dir), null, 'second acquire must be refused while the first is held');

    const other = await acquireInstanceLock(makeDataDir('b'));
    assert.ok(other, 'a different data directory has its own lock');
    await other!.release();

    await first!.release();
    const again = await acquireInstanceLock(dir);
    assert.ok(again, 'lock is free again after release');
    await again!.release();
  });

  it('derives distinct, platform-appropriate addresses', () => {
    assert.match(instanceLockAddress('C:\\Data\\MediaHub', 'win32'), /^\\\\\.\\pipe\\mediahub-daemon-[0-9a-f]{24}$/);
    assert.equal(instanceLockAddress('C:\\Data\\MediaHub', 'win32'), instanceLockAddress('c:\\data\\mediahub', 'win32'));
    assert.notEqual(instanceLockAddress('/srv/a', 'linux'), instanceLockAddress('/srv/b', 'linux'));
    assert.ok(Buffer.byteLength(instanceLockAddress('/' + 'x'.repeat(200), 'linux')) < 200);
  });

  it('replaces a stale socket file left by a crashed daemon', { skip: process.platform === 'win32' }, async () => {
    const dir = makeDataDir('stale');
    const address = instanceLockAddress(dir);
    fs.writeFileSync(address, ''); // nothing accepts connections on it
    const lock = await acquireInstanceLock(dir);
    assert.ok(lock, 'stale lock file must not block startup');
    await lock!.release();
  });

  it('a second daemon exits before rotating bridge.key or starting background jobs', async () => {
    const dir = makeDataDir('dup');
    const keyFile = path.join(dir, 'bridge.key');
    fs.writeFileSync(keyFile, 'existing-placeholder-key');
    const held = await acquireInstanceLock(dir);
    assert.ok(held);
    try {
      const { code, output } = await runDaemon(dir, 0);
      assert.equal(code, 1, output);
      assert.match(output, /Another MediaHub daemon is already running/);
      assert.doesNotMatch(output, /server ready/);
      assert.equal(fs.readFileSync(keyFile, 'utf8'), 'existing-placeholder-key', 'bridge.key must not be rotated');
    } finally {
      await held!.release();
    }
  });

  it('exits with an error instead of starting jobs when the port is already taken', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const { code, output } = await runDaemon(makeDataDir('port'), port);
      assert.equal(code, 1, output);
      assert.match(output, /Main listener failed/);
      assert.doesNotMatch(output, /server ready/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
