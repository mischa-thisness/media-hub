import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Isolated temporary MediaHub directories BEFORE dynamic imports (zero mutation to user's real data!)
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-trash-test-'));
const DATA_DIR = path.join(TEST_ROOT, 'data');
const TRASH_DIR = path.join(TEST_ROOT, 'trash');
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.MEDIAHUB_DATA_DIR = DATA_DIR;
process.env.MEDIAHUB_MEDIA_DIR = path.join(TEST_ROOT, 'Media');
process.env.MEDIAHUB_DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
process.env.MEDIAHUB_TRASH_DIR = TRASH_DIR;
process.env.NODE_ENV = 'test';

/** Runs the Windows Recycle Bin script in dry-run mode: every check runs, nothing is moved. */
function runRecycleDryRun(script: string, target: string, bytes: number): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      {
        timeout: 60_000,
        windowsHide: true,
        env: { ...process.env, MEDIAHUB_TRASH_TARGET: target, MEDIAHUB_TRASH_BYTES: String(bytes), MEDIAHUB_TRASH_DRYRUN: '1' },
      },
      (err: any, _stdout, stderr) => resolve({ code: err ? Number(err.code ?? 1) : 0, stderr: String(stderr) })
    );
  });
}

describe('trash moves never delete permanently (COR-17 / COR-18)', () => {
  let platform: typeof import('../platform.js');

  before(async () => {
    platform = await import('../platform.js');
  });

  after(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('sums the size of a folder tree', () => {
    const dir = path.join(TEST_ROOT, 'sized');
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(dir, 'sub', 'b.bin'), Buffer.alloc(234));
    assert.equal(platform.pathSizeBytes(dir), 1234);
    assert.equal(platform.pathSizeBytes(path.join(dir, 'a.bin')), 1000);
    assert.equal(platform.pathSizeBytes(path.join(dir, 'missing')), 0);
  });

  it('reports a reason instead of claiming success when there is nothing to move', async () => {
    const res = await platform.trashPath(path.join(TEST_ROOT, 'does-not-exist.mkv'));
    assert.equal(res.ok, false);
    assert.ok(res.reason);
    const file = path.join(TEST_ROOT, 'movie.mkv');
    fs.writeFileSync(file, 'x');
    assert.deepEqual(await platform.trashPath(file), { ok: true });
    assert.equal(fs.existsSync(file), false);
  });

  it('Windows script refuses items larger than the Recycle Bin limit and passes small ones', { skip: process.platform !== 'win32' }, async () => {
    const file = path.join(TEST_ROOT, 'keep-me.bin');
    fs.writeFileSync(file, 'x');
    const small = await runRecycleDryRun(platform.WINDOWS_RECYCLE_SCRIPT, file, 1);
    assert.equal(small.code, 0, small.stderr);
    const huge = await runRecycleDryRun(platform.WINDOWS_RECYCLE_SCRIPT, file, Number.MAX_SAFE_INTEGER);
    assert.equal(huge.code, 3, 'refused, not deleted');
    assert.match(huge.stderr, /NOT_RECYCLABLE: .*larger than the Recycle Bin limit/);
    const unc = await runRecycleDryRun(platform.WINDOWS_RECYCLE_SCRIPT, '\\\\server.invalid\\share\\movie.mkv', 1);
    assert.equal(unc.code, 3);
    assert.match(unc.stderr, /NOT_RECYCLABLE: network paths/);
    assert.equal(fs.existsSync(file), true, 'a dry run never touches the file');
  });
});
