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

describe('COR-35 byte ranges: clamp an over-long end, ignore unsupported Range headers', () => {
  let peerMesh: typeof import('../peerMesh.js');
  let server: http.Server;
  let port = 0;
  const FILE = path.join(TEST_ROOT, 'range.mkv');
  const BODY = Buffer.from('0123456789abcdefghij'); // 20 bytes

  before(async () => {
    peerMesh = await import('../peerMesh.js');
    const express = (await import('express')).default;
    fs.writeFileSync(FILE, BODY);
    const app = express();
    app.get('/f', (req, res) => peerMesh.streamLocalFileWithRange(req, res, FILE));
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as any).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function get(range?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port, path: '/f', headers: range ? { Range: range } : {} },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
        }
      );
      req.on('error', reject);
    });
  }

  it('clamps last-byte-pos >= size to the last byte', async () => {
    const r = await get('bytes=10-999');
    assert.equal(r.status, 206);
    assert.equal(r.headers['content-range'], 'bytes 10-19/20');
    assert.equal(r.body.toString(), 'abcdefghij');
  });

  it('serves exact and suffix ranges as before', async () => {
    const a = await get('bytes=0-4');
    assert.equal(a.status, 206);
    assert.equal(a.body.toString(), '01234');
    const b = await get('bytes=-3');
    assert.equal(b.status, 206);
    assert.equal(b.body.toString(), 'hij');
  });

  it('still answers 416 when the start lies past the end', async () => {
    const r = await get('bytes=20-');
    assert.equal(r.status, 416);
    assert.equal(r.headers['content-range'], 'bytes */20');
  });

  it('serves the whole file with 200 for a multi-range request', async () => {
    const r = await get('bytes=0-1,5-6');
    assert.equal(r.status, 200);
    assert.equal(r.body.length, 20);
  });

  it('keeps 416 for a malformed single range', async () => {
    assert.equal((await get('bytes=abc-def')).status, 416);
    assert.equal((await get('bytes=-')).status, 416);
  });
});

describe('COR-7 stream errors never crash the daemon', () => {
  let su: typeof import('../streamUtil.js');
  let server: http.Server;
  let port = 0;

  before(async () => {
    su = await import('../streamUtil.js');
    const { Readable } = await import('node:stream');
    server = http.createServer((req, res) => {
      if (req.url === '/missing') {
        res.setHeader('Content-Length', '999');
        su.pipeToResponse(fs.createReadStream(path.join(TEST_ROOT, 'does-not-exist.bin')), res);
        return;
      }
      if (req.url === '/midway') {
        let sent = false;
        const src = new Readable({
          read() {
            if (!sent) {
              sent = true;
              this.push(Buffer.alloc(1024, 1));
            } else {
              setTimeout(() => this.destroy(new Error('peer went to sleep')), 20);
            }
          },
        });
        res.writeHead(200, { 'Content-Length': '1000000' });
        su.pipeToResponse(src, res, 502);
        return;
      }
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as any).port;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function fetchRaw(p: string): Promise<{ status: number; aborted: boolean; length: number }> {
    return new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
        let length = 0;
        res.on('data', (c) => (length += c.length));
        res.on('end', () => resolve({ status: res.statusCode || 0, aborted: false, length }));
        res.on('error', () => resolve({ status: res.statusCode || 0, aborted: true, length }));
        res.on('aborted', () => resolve({ status: res.statusCode || 0, aborted: true, length }));
      });
      req.on('error', () => resolve({ status: 0, aborted: true, length: 0 }));
    });
  }

  it('answers 500 when the file cannot be opened instead of throwing', async () => {
    const r = await fetchRaw('/missing');
    assert.equal(r.status, 500);
    assert.equal(r.length, 0);
  });

  it('cuts the response off when the source fails mid-body', async () => {
    const r = await fetchRaw('/midway');
    assert.equal(r.status, 200);
    assert.equal(r.aborted, true);
  });

  it('waitForDrain rejects when the stream errors instead of hanging', async () => {
    const { Writable } = await import('node:stream');
    const ws = new Writable({
      highWaterMark: 1,
      write(_c, _e, cb) {
        setTimeout(() => cb(Object.assign(new Error('disk full'), { code: 'ENOSPC' })), 5);
      },
    });
    assert.equal(ws.write(Buffer.alloc(16)), false);
    await assert.rejects(su.waitForDrain(ws), /disk full/);
  });

  it('createIdleAbort fires only after a quiet period and touch() postpones it', async () => {
    const idle = su.createIdleAbort(80);
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 40));
      idle.touch();
    }
    assert.equal(idle.signal.aborted, false);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(idle.signal.aborted, true);
    idle.clear();
  });
});

after(async () => {
  try {
    (await import('../db.js')).getDb()?.close();
  } catch {}
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {}
});
