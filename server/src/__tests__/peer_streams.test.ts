import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

// Isolated data dir BEFORE importing anything that opens the database.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-peer-streams-'));
process.env.MEDIAHUB_DATA_DIR = path.join(TEST_ROOT, 'data');
process.env.MEDIAHUB_MEDIA_DIR = path.join(TEST_ROOT, 'Media');
process.env.MEDIAHUB_DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
fs.mkdirSync(process.env.MEDIAHUB_DATA_DIR, { recursive: true });
process.env.NODE_ENV = 'test';

const PAYLOAD = crypto.randomBytes(256 * 1024);

type Mode = 'drop-then-resume' | 'stall-then-resume' | 'not-found' | 'ignore-range';

describe('COR-23/PERF-14 peer pull: backpressure, idle timeout and Range resume', () => {
  let peerMesh: typeof import('../peerMesh.js');
  let server: http.Server;
  let port = 0;
  let mode: Mode = 'drop-then-resume';
  let requests: Array<string | undefined> = [];
  const openSockets = new Set<import('node:net').Socket>();

  before(async () => {
    peerMesh = await import('../peerMesh.js');
    server = http.createServer((req, res) => {
      const range = req.headers.range;
      requests.push(range);
      const first = requests.length === 1;
      if (mode === 'not-found') {
        res.writeHead(404).end();
        return;
      }
      const m = range && mode !== 'ignore-range' ? /^bytes=(\d+)-$/.exec(range) : null;
      if (m) {
        const start = Number(m[1]);
        res.writeHead(206, {
          'Content-Length': String(PAYLOAD.length - start),
          'Content-Range': `bytes ${start}-${PAYLOAD.length - 1}/${PAYLOAD.length}`,
        });
        res.end(PAYLOAD.subarray(start));
        return;
      }
      res.writeHead(200, { 'Content-Length': String(PAYLOAD.length) });
      if (first && mode !== 'ignore-range') {
        // Send part of the body, then drop or stall the connection.
        res.write(PAYLOAD.subarray(0, 100_000), () => {
          if (mode === 'drop-then-resume') setTimeout(() => req.socket.destroy(), 50);
        });
        return;
      }
      if (first && mode === 'ignore-range') {
        res.write(PAYLOAD.subarray(0, 50_000), () => setTimeout(() => req.socket.destroy(), 50));
        return;
      }
      res.end(PAYLOAD);
    });
    server.on('connection', (s) => {
      openSockets.add(s);
      s.on('close', () => openSockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as any).port;
  });

  after(async () => {
    for (const s of openSockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      (await import('../db.js')).getDb()?.close();
    } catch {}
    try {
      fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    } catch {}
  });

  function makeJob(): import('../peerMesh.js').PullTransferJob {
    return {
      id: 'pull_test',
      peerName: 'fake',
      peerLabel: 'Fake',
      remoteId: 'r1',
      title: 'Test',
      destPath: '',
      status: 'downloading',
      bytesDone: 0,
      totalBytes: 0,
      pct: 0,
      startedAt: Date.now(),
    };
  }

  const peer = () => ({ name: 'fake', label: 'Fake', url: `http://127.0.0.1:${port}`, token: 'placeholder-token' });

  it('resumes with a Range request after the connection drops mid-body', async () => {
    mode = 'drop-then-resume';
    requests = [];
    const tmp = path.join(TEST_ROOT, 'drop.part');
    const job = makeJob();
    await peerMesh.downloadPeerFileResumable(peer(), 'r1', tmp, job, { retryDelayMs: 10, idleTimeoutMs: 2000 });
    assert.ok(fs.readFileSync(tmp).equals(PAYLOAD));
    assert.equal(requests.length, 2);
    assert.equal(requests[0], undefined);
    assert.match(String(requests[1]), /^bytes=\d+-$/);
    assert.ok(Number(/\d+/.exec(String(requests[1]))![0]) > 0, 'second request resumes from the bytes on disk');
    assert.equal(job.bytesDone, PAYLOAD.length);
  });

  it('aborts a stalled transfer after the idle timeout and resumes, with no cap on total duration', async () => {
    mode = 'stall-then-resume';
    requests = [];
    const tmp = path.join(TEST_ROOT, 'stall.part');
    const job = makeJob();
    await peerMesh.downloadPeerFileResumable(peer(), 'r1', tmp, job, { retryDelayMs: 10, idleTimeoutMs: 300 });
    assert.ok(fs.readFileSync(tmp).equals(PAYLOAD));
    assert.equal(requests.length, 2);
    assert.match(String(requests[1]), /^bytes=\d+-$/);
  });

  it('restarts from zero when the peer ignores Range', async () => {
    mode = 'ignore-range';
    requests = [];
    const tmp = path.join(TEST_ROOT, 'norange.part');
    const job = makeJob();
    await peerMesh.downloadPeerFileResumable(peer(), 'r1', tmp, job, { retryDelayMs: 10, idleTimeoutMs: 2000 });
    assert.ok(fs.readFileSync(tmp).equals(PAYLOAD));
    assert.equal(requests.length, 2);
  });

  it('does not retry a 4xx answer', async () => {
    mode = 'not-found';
    requests = [];
    const tmp = path.join(TEST_ROOT, 'missing.part');
    await assert.rejects(
      peerMesh.downloadPeerFileResumable(peer(), 'r1', tmp, makeJob(), { retryDelayMs: 10 }),
      /HTTP 404/
    );
    assert.equal(requests.length, 1);
  });
});
