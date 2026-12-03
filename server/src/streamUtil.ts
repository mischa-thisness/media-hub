import type { ServerResponse } from 'http';
import { Transform, type Readable, type Writable } from 'stream';

/**
 * Abort signal that fires only when a transfer stalls: every call to `touch()` restarts the countdown.
 * Long downloads therefore run for as long as bytes keep arriving, unlike AbortSignal.timeout(), which
 * caps the whole request including the body.
 */
export interface IdleAbort {
  signal: AbortSignal;
  touch(): void;
  clear(): void;
}

export function createIdleAbort(idleMs: number, parent?: AbortSignal): IdleAbort {
  const ac = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  let cleared = false;
  const fire = () => {
    if (!ac.signal.aborted) ac.abort(new Error(`No data received for ${Math.round(idleMs / 1000)} s`));
  };
  const onParentAbort = () => {
    if (!ac.signal.aborted) ac.abort(parent?.reason);
  };
  const touch = () => {
    if (cleared || ac.signal.aborted) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(fire, idleMs);
    timer.unref?.();
  };
  const clear = () => {
    cleared = true;
    if (timer) clearTimeout(timer);
    timer = null;
    parent?.removeEventListener('abort', onParentAbort);
  };
  if (parent) {
    if (parent.aborted) onParentAbort();
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }
  touch();
  return { signal: ac.signal, touch, clear };
}

/** Pass-through Transform that reports each chunk (for progress counters and idle timers) without copying it. */
export function progressTap(onChunk: (chunk: Buffer) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      try {
        onChunk(chunk);
      } catch (err) {
        cb(err as Error);
        return;
      }
      cb(null, chunk);
    },
  });
}

/**
 * Resolves when the stream can take more data, rejects if it errors first. Use after write() returned false;
 * a bare once('drain') would wait forever when the disk fills up and the stream errors instead.
 */
export function waitForDrain(ws: Writable): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      ws.off('error', onError);
      resolve();
    };
    const onError = (err: Error) => {
      ws.off('drain', onDrain);
      reject(err);
    };
    ws.once('drain', onDrain);
    ws.once('error', onError);
  });
}

/**
 * Pipes a file or upstream body into an HTTP response without letting a source error crash the process:
 * Readable.pipe() does not forward source errors, and an 'error' event with no listener is fatal.
 * Before any byte is sent the client gets `failStatus`; after that the response is cut off, which players
 * treat as a dropped connection. The source is destroyed when the client goes away.
 */
export function pipeToResponse(src: Readable, res: ServerResponse, failStatus = 500): void {
  res.on('close', () => {
    if (!src.destroyed) src.destroy();
  });
  src.on('error', () => {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) {
      for (const h of ['Content-Length', 'Content-Range', 'Content-Type', 'Content-Disposition']) res.removeHeader(h);
      res.statusCode = failStatus;
      res.end();
    } else {
      res.destroy();
    }
  });
  src.pipe(res);
}
