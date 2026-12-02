import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

/**
 * Single-instance lock for the MediaHub daemon, keyed on the data directory.
 *
 * The lock is a local IPC endpoint rather than a PID file, so it can never go stale after a crash or a
 * reboot (PIDs are reused): on Windows it is a named pipe, which the kernel removes when the owning
 * process exits, and on macOS/Linux it is a Unix socket whose leftover file is detected (nothing
 * accepts connections on it) and replaced.
 *
 * Holding the lock is what allows a process to rotate bridge.key, run the organizer, the scanner,
 * the IMDb import and Peer-Mesh sync against the shared data directory and media folders.
 */
export interface InstanceLock {
  /** Pipe name (Windows) or socket path (macOS/Linux) that holds the lock. */
  readonly address: string;
  release(): Promise<void>;
}

/** The lock endpoint for a data directory. Different data directories never share a lock. */
export function instanceLockAddress(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(dataDir);
  const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
  if (platform === 'win32') return `\\\\.\\pipe\\mediahub-daemon-${hash}`;
  const inDir = path.join(resolved, 'daemon.lock.sock');
  // sun_path is limited to 104 bytes on macOS (108 on Linux); fall back to a per-directory name in tmpdir.
  return Buffer.byteLength(inDir) < 100 ? inDir : path.join(os.tmpdir(), `mediahub-daemon-${hash}.sock`);
}

function tryListen(address: string): Promise<net.Server | NodeJS.ErrnoException> {
  return new Promise((resolve) => {
    // Nobody talks to the lock endpoint; connections are only used to tell a live lock from a stale socket file.
    const server = net.createServer((socket) => socket.destroy());
    const onError = (err: NodeJS.ErrnoException) => {
      server.close();
      resolve(err);
    };
    server.once('error', onError);
    server.listen(address, () => {
      server.off('error', onError);
      server.on('error', () => {});
      // The lock must never keep an otherwise finished process alive.
      server.unref();
      resolve(server);
    });
  });
}

function isLockAlive(address: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    const done = (alive: boolean) => {
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(timeoutMs, () => done(true)); // a hung owner still counts as alive
    socket.once('connect', () => done(true));
    socket.once('error', (err: NodeJS.ErrnoException) => done(!(err.code === 'ECONNREFUSED' || err.code === 'ENOENT')));
  });
}

function wrap(server: net.Server, address: string): InstanceLock {
  let released = false;
  return {
    address,
    release: () =>
      new Promise<void>((resolve) => {
        if (released) return resolve();
        released = true;
        server.close(() => resolve());
      }),
  };
}

/**
 * Takes the single-instance lock for `dataDir`. Resolves to null when another live process holds it.
 * Throws for unexpected errors (for example a permission problem), so the caller can decide what to do.
 */
export async function acquireInstanceLock(
  dataDir: string,
  platform: NodeJS.Platform = process.platform
): Promise<InstanceLock | null> {
  const address = instanceLockAddress(dataDir, platform);
  if (platform !== 'win32') fs.mkdirSync(path.dirname(address), { recursive: true });

  let result = await tryListen(address);
  if (result instanceof net.Server) return wrap(result, address);
  if (result.code !== 'EADDRINUSE') throw result;
  // Windows named pipes disappear with their owner, so an existing pipe always means a live daemon.
  if (platform === 'win32') return null;
  if (await isLockAlive(address)) return null;

  // Stale socket file left by a crashed daemon: replace it once.
  try {
    fs.unlinkSync(address);
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }
  result = await tryListen(address);
  if (result instanceof net.Server) return wrap(result, address);
  if (result.code === 'EADDRINUSE') return null; // lost a race with another starting daemon
  throw result;
}
