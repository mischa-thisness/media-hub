import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { getMediaById, listContinueWatching, listPlaybackHistory, upsertPlaybackProgress } from './db.js';
import { resolvePartProgress, splitBookPosition } from './audiobookParts.js';
import { emitHubEvent } from './events.js';
import { getFederatedItemAndChildren, parsePeerItemId, recordRemotePlaybackProgress } from './peerMesh.js';
import {
  detectNativePlayer,
  DOWNLOADS_ROOT,
  IS_MAC,
  IS_WINDOWS,
  isPathInside,
  MEDIA_ROOT,
  type DetectedPlayer,
} from './platform.js';

export interface ActivePlayerSession {
  ipcPath: string;
  itemId: string | null;
  title: string;
  filePath: string;
  playerName: string;
  startedAt: number;
  managed: boolean;
  child?: ChildProcess;
  pollTimer?: NodeJS.Timeout;
}

let currentSession: ActivePlayerSession | null = null;
let lastKnownExternalIpc: { ipcPath: string; itemId: string | null; updatedAt: number } | null = null;

const IPC_SOCKET_NAME = /^mediahub-(iina|mpv)-[a-zA-Z0-9._-]+\.sock$/;

/**
 * Unix: mpv / IINA IPC sockets live in a per-user 0700 directory, /tmp/mediahub-<uid>, never loose in /tmp
 * (SEC-19). MediaHubApp.swift builds the same path. A short fixed path keeps socket names under the 104-byte
 * sun_path limit, and the sticky bit on /tmp stops other accounts from replacing the directory once it is ours.
 * Returns null (playback then runs without IPC) when the path is not a real directory owned by this user,
 * for example when another account created it first. `base` exists for tests.
 */
export function ipcSocketDir(base = '/tmp'): string | null {
  if (IS_WINDOWS || typeof process.getuid !== 'function') return null;
  const uid = process.getuid();
  const dir = path.join(base, `mediahub-${uid}`);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err: any) {
    if (err?.code !== 'EEXIST') return null;
  }
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== uid) return null;
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return dir;
  } catch {
    return null;
  }
}

/** An existing Unix socket owned by this user: not a symlink, a plain file or another account's socket. */
export function isOwnedSocket(socketPath: string): boolean {
  if (typeof process.getuid !== 'function') return false;
  try {
    const st = fs.lstatSync(socketPath);
    return st.isSocket() && st.uid === process.getuid();
  } catch {
    return false;
  }
}

/** True for a player IPC endpoint this hub may talk to: a MediaHub pipe on Windows, a socket in our 0700 dir elsewhere. */
export function isSafeIpcPath(ipcPath: string, socketDir: string | null = IS_WINDOWS ? null : ipcSocketDir()): boolean {
  const trimmed = ipcPath.trim();
  if (!trimmed) return false;
  if (IS_WINDOWS) {
    return /^\\\\\.\\pipe\\mediahub-mpv-[a-zA-Z0-9._-]+$/.test(trimmed);
  }
  if (!socketDir) return false;
  const resolved = path.resolve(trimmed);
  return path.dirname(resolved) === path.resolve(socketDir) && IPC_SOCKET_NAME.test(path.basename(resolved));
}

/** The newest MediaHub player socket in `socketDir` that this user owns, or null. */
export function findNewestOwnedSocket(socketDir: string): string | null {
  const candidates: Array<{ full: string; mtimeMs: number }> = [];
  try {
    for (const entry of fs.readdirSync(socketDir)) {
      if (!IPC_SOCKET_NAME.test(entry)) continue;
      const full = path.join(socketDir, entry);
      if (!isOwnedSocket(full)) continue;
      try {
        candidates.push({ full, mtimeMs: fs.lstatSync(full).mtimeMs });
      } catch {}
    }
  } catch {
    return null;
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.full ?? null;
}

/** Whether an IPC endpoint is (still) there; on Unix it must also be a socket this user owns. */
function ipcEndpointPresent(ipcPath: string): boolean {
  return IS_WINDOWS || isOwnedSocket(ipcPath);
}

export function registerExternalIpcPath(itemId: string | null, ipcPath: string): void {
  if (!isSafeIpcPath(ipcPath)) return;
  lastKnownExternalIpc = {
    ipcPath: ipcPath.trim(),
    itemId: itemId ? String(itemId) : null,
    updatedAt: Date.now(),
  };
}

function discoverActiveIpcPath(): string | null {
  if (currentSession?.ipcPath) {
    if (ipcEndpointPresent(currentSession.ipcPath)) {
      return currentSession.ipcPath;
    }
    // A polled session ends itself (COR-28); its socket may not exist yet while the player starts up.
    if (!currentSession.pollTimer) clearManagedSession();
  }

  if (lastKnownExternalIpc && Date.now() - lastKnownExternalIpc.updatedAt < 60 * 60_000) {
    if (ipcEndpointPresent(lastKnownExternalIpc.ipcPath)) {
      return lastKnownExternalIpc.ipcPath;
    }
  }

  // Only our own 0700 socket directory is scanned, and only sockets this user owns count (SEC-19).
  if (!IS_WINDOWS) {
    const dir = ipcSocketDir();
    if (dir) return findNewestOwnedSocket(dir);
  }

  return null;
}

export function sendMpvCommand(
  ipcPath: string,
  command: any[],
  timeoutMs = 1500
): Promise<{ ok: boolean; data?: any; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const requestId = Math.floor(Math.random() * 1_000_000) + 1;
    const finish = (result: { ok: boolean; data?: any; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {}
      resolve(result);
    };

    const socket = net.createConnection(ipcPath);
    const timer = setTimeout(() => finish({ ok: false, error: 'mpv_ipc_timeout' }), timeoutMs);
    timer.unref?.();

    socket.on('connect', () => {
      try {
        socket.write(`${JSON.stringify({ command, request_id: requestId })}\n`);
      } catch (err: any) {
        finish({ ok: false, error: err?.message || 'mpv_ipc_write_failed' });
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.request_id === requestId || ('error' in msg && !('event' in msg))) {
            if (msg.error === 'success') {
              finish({ ok: true, data: msg.data });
            } else {
              finish({ ok: false, error: String(msg.error || 'mpv_error') });
            }
            return;
          }
        } catch {
          // skip partial or non-JSON line
        }
      }
    });

    socket.on('error', (err: any) => {
      finish({ ok: false, error: err?.message || 'mpv_ipc_connection_failed' });
    });

    socket.on('end', () => {
      finish({ ok: false, error: 'mpv_ipc_closed' });
    });
  });
}

async function getMpvProp(ipcPath: string, prop: string): Promise<any> {
  const res = await sendMpvCommand(ipcPath, ['get_property', prop], 1200);
  return res.ok ? res.data : null;
}

/** COR-12: index of the playing file when mpv holds a multi-file playlist (an audiobook's parts), else undefined. */
async function getMpvPartIndex(ipcPath: string): Promise<{ partIndex: number; isLast: boolean } | undefined> {
  const count = await getMpvProp(ipcPath, 'playlist-count');
  if (typeof count !== 'number' || count < 2) return undefined;
  const pos = await getMpvProp(ipcPath, 'playlist-pos');
  if (typeof pos !== 'number' || !Number.isInteger(pos) || pos < 0) return undefined;
  return { partIndex: pos, isLast: pos >= count - 1 };
}

/**
 * Stores a player's progress for a local or peer item. Multi-file audiobooks are resolved from
 * (partIndex, offset in part) into a position in the whole book (COR-12).
 */
function recordPlayerProgress(
  itemId: string,
  positionSec: number,
  durationSec: number,
  completed: boolean | undefined,
  source: string,
  partIndex?: number
): void {
  if (parsePeerItemId(itemId)) {
    recordRemotePlaybackProgress({ peerItemId: itemId, positionSec, durationSec, completed, source, partIndex }).catch(() => {});
    return;
  }
  const item = getMediaById(itemId);
  const resolved = resolvePartProgress(item?.extra, { positionSec, durationSec, completed, partIndex });
  upsertPlaybackProgress(itemId, resolved.positionSec, resolved.durationSec, resolved.completed, source);
}

/** Seeks once mpv has loaded the file: --start would apply to every later part of the playlist too. */
function seekWhenLoaded(ipcPath: string, offsetSec: number): void {
  void (async () => {
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (typeof (await getMpvProp(ipcPath, 'time-pos')) === 'number') {
        await sendMpvCommand(ipcPath, ['seek', offsetSec, 'absolute']).catch(() => {});
        return;
      }
    }
  })();
}

/** COR-28: how one poll of a managed player's IPC endpoint went. */
export type IpcProbe = 'value' | 'miss' | 'gone';

/**
 * 'value': the player answered with a position. 'miss': it is there but had no position this time (loading the
 * next file, a seek or buffering that blocks IPC past the timeout). 'gone': the socket or pipe is not there or
 * refuses connections, so the player has exited.
 */
export function classifyIpcProbe(res: { ok: boolean; data?: any; error?: string }, endpointPresent: boolean): IpcProbe {
  if (res.ok && typeof res.data === 'number' && Number.isFinite(res.data)) return 'value';
  if (!endpointPresent) return 'gone';
  if (res.ok || res.error === 'mpv_ipc_timeout') return 'miss';
  // mpv's own errors ("property unavailable") come from a live player; connection errors do not.
  const err = String(res.error || '');
  if (err && !err.startsWith('mpv_ipc_') && !/\b(ECONNREFUSED|ENOENT|EPIPE|ECONNRESET)\b/.test(err)) return 'miss';
  return 'gone';
}

/**
 * COR-28: decides from consecutive IPC polls when a managed session is over. A session is tracked by its IPC
 * endpoint rather than by the launched process (iina-cli may exit as soon as it has handed off to IINA), and a
 * few missed polls (seeking, buffering a peer stream) never end it. Returns true from record() once it is over.
 */
export function createIpcLiveness(limits: { startupPolls?: number; missPolls?: number; gonePolls?: number } = {}) {
  const startupPolls = limits.startupPolls ?? 20;
  const missPolls = limits.missPolls ?? 15;
  const gonePolls = limits.gonePolls ?? 2;
  let connected = false;
  let misses = 0;
  let gones = 0;
  return {
    record(probe: IpcProbe): boolean {
      if (probe === 'value') {
        connected = true;
        misses = 0;
        gones = 0;
        return false;
      }
      misses += 1;
      // Before the first answer the player may still be starting (IINA can take a while to open a window).
      if (!connected) return misses >= startupPolls;
      if (probe === 'gone') {
        gones += 1;
        return gones >= gonePolls;
      }
      gones = 0;
      return misses >= missPolls;
    },
  };
}

/** Command-line arguments for the native player; pure so the IINA flags can be tested on any OS. */
export function buildPlayerArgs(
  player: Pick<DetectedPlayer, 'name' | 'ipcCapable'>,
  o: {
    isMac: boolean;
    ipcPath: string;
    title: string;
    partFiles: string[];
    startPart: number;
    resumeSec: number;
    subtitles: string[];
    targetPath: string;
  }
): string[] {
  const args: string[] = [];
  if (o.isMac && player.name === 'IINA') {
    // --keep-running: without it iina-cli exits right after handing the file to IINA (COR-28).
    args.push('--no-stdin', '--keep-running');
    if (o.ipcPath) args.push(`--mpv-input-ipc-server=${o.ipcPath}`);
    args.push(`--mpv-force-media-title=${o.title}`);
    if (o.partFiles.length > 1) {
      // --start would apply to every later part as well; the offset is applied with one seek instead.
      if (o.startPart > 0) args.push(`--mpv-playlist-start=${o.startPart}`);
    } else if (o.resumeSec > 5) {
      args.push(`--mpv-start=${o.resumeSec}`);
    }
    for (const sub of o.subtitles) args.push(`--mpv-sub-file=${sub}`);
    if (o.partFiles.length > 1) args.push(...o.partFiles);
    else args.push(o.targetPath);
  } else if (player.ipcCapable) {
    if (!player.name.toLowerCase().includes('mpv.net')) {
      args.push('--no-terminal');
    }
    if (o.ipcPath) args.push(`--input-ipc-server=${o.ipcPath}`);
    args.push(`--force-media-title=${o.title}`);
    if (o.partFiles.length > 1) {
      if (o.startPart > 0) args.push(`--playlist-start=${o.startPart}`);
    } else if (o.resumeSec > 5) {
      args.push(`--start=${o.resumeSec}`);
    }
    for (const sub of o.subtitles) args.push(`--sub-file=${sub}`);
    args.push('--', ...(o.partFiles.length > 1 ? o.partFiles : [o.targetPath]));
  } else {
    if (player.name === 'VLC' && o.resumeSec > 5 && o.startPart === 0) {
      args.push(`--start-time=${o.resumeSec}`);
    }
    if (o.partFiles.length > 1) args.push(...o.partFiles);
    else args.push(o.targetPath);
  }
  return args;
}

function clearManagedSession(): void {
  if (!currentSession) return;
  if (currentSession.pollTimer) {
    clearInterval(currentSession.pollTimer);
  }
  const oldIpc = currentSession.ipcPath;
  currentSession = null;
  if (!IS_WINDOWS && oldIpc && fs.existsSync(oldIpc)) {
    try {
      fs.unlinkSync(oldIpc);
    } catch {}
  }
}

export async function getPlaybackStatus() {
  const player = detectNativePlayer();
  const ipcPath = discoverActiveIpcPath();

  if (ipcPath) {
    const [paused, timePos, duration, volume, muted, mediaTitle, mediaPath, subVis, sid, trackList] =
      await Promise.all([
        getMpvProp(ipcPath, 'pause'),
        getMpvProp(ipcPath, 'time-pos'),
        getMpvProp(ipcPath, 'duration'),
        getMpvProp(ipcPath, 'volume'),
        getMpvProp(ipcPath, 'mute'),
        getMpvProp(ipcPath, 'media-title'),
        getMpvProp(ipcPath, 'path'),
        getMpvProp(ipcPath, 'sub-visibility'),
        getMpvProp(ipcPath, 'sid'),
        getMpvProp(ipcPath, 'track-list'),
      ]);

    const connected =
      paused !== null || timePos !== null || duration !== null || mediaTitle !== null || volume !== null;

    if (connected) {
      const posSec = typeof timePos === 'number' && Number.isFinite(timePos) ? Math.floor(timePos) : 0;
      const durSec = typeof duration === 'number' && Number.isFinite(duration) ? Math.floor(duration) : 0;
      const subtitles = Array.isArray(trackList)
        ? trackList
            .filter((t: any) => t?.type === 'sub')
            .map((t: any) => ({
              id: t.id,
              title: t.title || t.lang || `Subtitle #${t.id}`,
              lang: t.lang || '',
              selected: Boolean(t.selected),
              external: Boolean(t.external),
            }))
        : [];
      return {
        ok: true,
        active: true,
        ipcConnected: true,
        state: paused ? 'paused' : 'playing',
        player: {
          name: currentSession?.playerName || player.name,
          installed: player.installed,
          ipcCapable: player.ipcCapable,
        },
        itemId: currentSession?.itemId ?? lastKnownExternalIpc?.itemId ?? null,
        title: String(mediaTitle || currentSession?.title || ''),
        filePath: String(mediaPath || currentSession?.filePath || ''),
        positionSec: posSec,
        durationSec: durSec,
        progressPct: durSec > 0 ? Math.min(100, Math.round((posSec / durSec) * 100)) : 0,
        volume: typeof volume === 'number' ? Math.round(volume) : null,
        muted: Boolean(muted),
        subtitlesVisible: subVis !== false,
        activeSubtitleId: sid ?? null,
        subtitles,
      };
    }

    if (currentSession?.ipcPath === ipcPath && !currentSession.pollTimer) {
      clearManagedSession();
    }
  }

  const continueWatching = listContinueWatching(5).filter((x): x is NonNullable<typeof x> => Boolean(x));
  const recentHistory = listPlaybackHistory(5);

  return {
    ok: true,
    active: false,
    ipcConnected: false,
    state: 'idle',
    player: {
      name: player.name,
      installed: player.installed,
      ipcCapable: player.ipcCapable,
    },
    continueWatching: continueWatching.map((c) => ({
      id: c.id,
      title: c.title,
      subtitle: c.subtitle,
      category: c.category,
      positionSec: c.positionSec,
      durationSec: c.durationSec,
      progressPct: c.progressPct,
    })),
    lastPlayed: recentHistory[0] ?? null,
  };
}

export async function startPlayback(opts: {
  itemId?: string;
  filePath?: string;
  resumeSec?: number;
  fromStart?: boolean;
}) {
  let targetItem: any = null;
  let targetPath = '';
  let targetSubtitles: string[] = [];
  let title = 'MediaHub';
  let partFiles: string[] = [];
  let startPart = 0;
  let resumeSec = typeof opts.resumeSec === 'number' && Number.isFinite(opts.resumeSec) ? Math.max(0, Math.floor(opts.resumeSec)) : 0;

  if (opts.itemId) {
    const fed = getFederatedItemAndChildren(String(opts.itemId));
    targetItem = fed?.item ?? getMediaById(String(opts.itemId));
    if (!targetItem) {
      return { ok: false, error: 'item_not_found', message: `Library item ${opts.itemId} was not found.` };
    }
    if (targetItem.filesRemoved || !targetItem.filePath || String(targetItem.filePath).startsWith('archived://')) {
      return {
        ok: false,
        error: 'files_removed',
        message: `"${targetItem.title}" is marked watched in your library, but its media files have been removed.`,
      };
    }
    targetPath = targetItem.filePath;
    targetSubtitles = Array.isArray(targetItem.subtitleUrls) ? targetItem.subtitleUrls : [];
    title = targetItem.title;
    if (!opts.fromStart && opts.resumeSec === undefined && !targetItem.completed && targetItem.positionSec > 15) {
      resumeSec = targetItem.positionSec;
    }
    // COR-12: a multi-file audiobook plays as a playlist of its parts; the stored position is in the whole
    // book, so resume picks the part that holds it and the offset inside that part.
    const bookFiles: unknown = targetItem.extra?.files;
    if (!parsePeerItemId(String(targetItem.id)) && Array.isArray(bookFiles) && bookFiles.length > 1) {
      const files = bookFiles.map((f) => String(f));
      if (files.every((f) => path.isAbsolute(f) && isPathInside(path.resolve(f), MEDIA_ROOT) && fs.existsSync(f))) {
        partFiles = files;
        const split = splitBookPosition(targetItem.extra, resumeSec);
        startPart = split.partIndex;
        resumeSec = Math.floor(split.offsetSec);
      }
    }
  } else if (opts.filePath) {
    const resolved = path.resolve(opts.filePath);
    if (!isPathInside(resolved, MEDIA_ROOT) && !isPathInside(resolved, DOWNLOADS_ROOT)) {
      return { ok: false, error: 'forbidden_path', message: 'Only files inside MediaHub Media or Downloads roots can be played.' };
    }
    targetPath = resolved;
    title = path.basename(resolved, path.extname(resolved));
  } else {
    return { ok: false, error: 'missing_target', message: 'Provide item_id or file_path to start playback.' };
  }

  const isLocalStreamUrl = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/api\/hub\/(peer\/stream|file)\//i.test(targetPath);
  if (!targetPath || targetPath.startsWith('virtual://') || (!isLocalStreamUrl && !fs.existsSync(targetPath))) {
    return { ok: false, error: 'file_not_found', message: 'Target media file does not exist on disk.' };
  }

  const player = detectNativePlayer();
  if (!player.installed || !player.executable) {
    return {
      ok: false,
      error: 'player_not_installed',
      message: `Native player (${player.name}) is not installed or not in PATH.`,
    };
  }

  // Stop previous server-managed session cleanly if running
  if (currentSession?.ipcPath) {
    await sendMpvCommand(currentSession.ipcPath, ['quit'], 600).catch(() => {});
    clearManagedSession();
  }

  const safeId = (targetItem?.id || 'media').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'media';
  const ts = Math.floor(Date.now() / 1000);
  // Unix sockets go in the per-user 0700 directory; without one (squatted /tmp path) the player runs without IPC.
  const unixIpcDir = IS_WINDOWS ? null : ipcSocketDir();
  const ipcPath = IS_WINDOWS
    ? `\\\\.\\pipe\\mediahub-mpv-${safeId}-${ts}-${process.pid}`
    : unixIpcDir
      ? path.join(unixIpcDir, `mediahub-mpv-${safeId}-${ts}-${process.pid}.sock`)
      : '';
  const useIpc = player.ipcCapable && Boolean(ipcPath);

  const args = buildPlayerArgs(player, {
    isMac: IS_MAC,
    ipcPath,
    title,
    partFiles,
    startPart,
    resumeSec,
    subtitles: targetSubtitles,
    targetPath,
  });

  const child = spawn(player.executable, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  // A missing or unlaunchable executable surfaces as an async 'error' event; with no listener it crashes the daemon.
  child.on('error', (err) => {
    console.error(`[MediaHub] Could not start ${player.name}:`, err?.message || err);
    if (currentSession?.child === child) {
      clearManagedSession();
      emitHubEvent('playback', { action: 'stopped', itemId: targetItem?.id ?? null, title });
    }
  });

  const session: ActivePlayerSession = {
    ipcPath: useIpc ? ipcPath : '',
    itemId: targetItem?.id ?? null,
    title,
    filePath: targetPath,
    playerName: player.name,
    startedAt: Date.now(),
    managed: true,
    child,
  };
  currentSession = session;
  if (useIpc && partFiles.length > 1 && resumeSec > 5) seekWhenLoaded(ipcPath, resumeSec);

  // COR-28: an IPC session ends when its socket / pipe goes away, not when the launched process exits.
  const socketTracked = useIpc && IS_MAC && player.name === 'IINA';
  const endSession = () => {
    if (currentSession !== session) return;
    clearManagedSession();
    emitHubEvent('playback', { action: 'stopped', itemId: session.itemId, title: session.title });
  };

  if (useIpc) {
    const itemId: string | null = targetItem?.id ?? null;
    const liveness = createIpcLiveness();
    let polling = false;
    const pollTimer = setInterval(async () => {
      if (currentSession !== session) {
        clearInterval(pollTimer);
        return;
      }
      if (polling) return;
      polling = true;
      try {
        const probe = await sendMpvCommand(ipcPath, ['get_property', 'time-pos'], 1200);
        if (currentSession !== session) return;
        if (liveness.record(classifyIpcProbe(probe, ipcEndpointPresent(ipcPath)))) {
          endSession();
          return;
        }
        if (!itemId || !probe.ok || typeof probe.data !== 'number') return;
        await recordPollProgress(itemId, probe.data);
      } catch (err: any) {
        console.error('[MediaHub] Player progress poll failed:', err?.message || err);
      } finally {
        polling = false;
      }
    }, 4000);
    pollTimer.unref?.();
    session.pollTimer = pollTimer;
  }

  async function recordPollProgress(itemId: string, pos: number): Promise<void> {
    const part = await getMpvPartIndex(ipcPath);
    // Reaching the end of one part of a multi-file book is not the end of the book (COR-12).
    const eofReached = (await getMpvProp(ipcPath, 'eof-reached')) === true && (!part || part.isLast);
    if (Number.isFinite(pos)) {
      const dur = await getMpvProp(ipcPath, 'duration');
      const durSec = typeof dur === 'number' && Number.isFinite(dur) ? dur : part ? 0 : targetItem?.durationSec ?? 0;
      const doneFlag = eofReached ? true : undefined;
      recordPlayerProgress(
        itemId,
        eofReached && durSec > 0 ? Math.max(pos, durSec) : pos,
        durSec,
        doneFlag,
        IS_WINDOWS ? 'mpv' : 'iina',
        part?.partIndex
      );
      emitHubEvent('playback', {
        action: 'progress',
        itemId,
        title,
        positionSec: Math.floor(pos),
        durationSec: Math.floor(durSec),
      });
    }
  }

  child.on('exit', () => {
    // iina-cli is only a launcher: the IINA session it started is followed through its socket by the poll above.
    if (!socketTracked) endSession();
  });

  emitHubEvent('playback', {
    action: 'play',
    itemId: targetItem?.id ?? null,
    title,
    player: player.name,
    resumeSec,
  });

  return {
    ok: true,
    started: true,
    player: player.name,
    ipcCapable: player.ipcCapable,
    itemId: targetItem?.id ?? null,
    title,
    filePath: targetPath,
    resumeSec,
  };
}

async function requireActiveIpc(): Promise<{ ipcPath: string } | { error: Record<string, any> }> {
  const ipcPath = discoverActiveIpcPath();
  if (!ipcPath) {
    return {
      error: {
        ok: false,
        error: 'no_active_player',
        message: 'No active IINA / mpv IPC session was found. Call mediahub_playback(action="play", item_id=...) first.',
      },
    };
  }
  return { ipcPath };
}

export async function controlPlaybackAction(opts: {
  action: 'pause' | 'resume' | 'toggle' | 'seek' | 'stop' | 'volume' | 'subtitles';
  positionSec?: number;
  deltaSec?: number;
  volume?: number;
  mute?: boolean;
  subtitleAction?: 'list' | 'toggle' | 'select' | 'off' | 'load';
  sid?: number | string;
  subtitlePath?: string;
}) {
  const found = await requireActiveIpc();
  if ('error' in found) return found.error;
  const { ipcPath } = found;

  if (opts.action === 'pause') {
    const r = await sendMpvCommand(ipcPath, ['set_property', 'pause', true]);
    if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
    emitHubEvent('playback', { action: 'pause' });
    return { ok: true, state: 'paused' };
  }

  if (opts.action === 'resume') {
    const r = await sendMpvCommand(ipcPath, ['set_property', 'pause', false]);
    if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
    emitHubEvent('playback', { action: 'resume' });
    return { ok: true, state: 'playing' };
  }

  if (opts.action === 'toggle') {
    const r = await sendMpvCommand(ipcPath, ['cycle', 'pause']);
    if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
    const paused = await getMpvProp(ipcPath, 'pause');
    const state = paused ? 'paused' : 'playing';
    emitHubEvent('playback', { action: 'toggle', state });
    return { ok: true, state };
  }

  if (opts.action === 'seek') {
    if (typeof opts.positionSec === 'number' && Number.isFinite(opts.positionSec)) {
      const target = Math.max(0, opts.positionSec);
      const r = await sendMpvCommand(ipcPath, ['seek', target, 'absolute']);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      emitHubEvent('playback', { action: 'seek', positionSec: Math.floor(target) });
      return { ok: true, positionSec: Math.floor(target), mode: 'absolute' };
    }
    if (typeof opts.deltaSec === 'number' && Number.isFinite(opts.deltaSec)) {
      const r = await sendMpvCommand(ipcPath, ['seek', opts.deltaSec, 'relative']);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      const pos = await getMpvProp(ipcPath, 'time-pos');
      emitHubEvent('playback', { action: 'seek', deltaSec: opts.deltaSec, positionSec: typeof pos === 'number' ? Math.floor(pos) : null });
      return { ok: true, deltaSec: opts.deltaSec, positionSec: typeof pos === 'number' ? Math.floor(pos) : null, mode: 'relative' };
    }
    return { ok: false, error: 'missing_seek_target', message: 'Provide position_sec (absolute) or delta_sec (relative).' };
  }

  if (opts.action === 'stop') {
    const pos = await getMpvProp(ipcPath, 'time-pos');
    const dur = await getMpvProp(ipcPath, 'duration');
    const itemId = currentSession?.itemId ?? lastKnownExternalIpc?.itemId;
    if (itemId && typeof pos === 'number' && pos > 2) {
      const durSec = typeof dur === 'number' && Number.isFinite(dur) ? dur : 0;
      // COR-42: a peer stream's progress belongs to the peer item (as in the poll loop above); writing a
      // peer: id into playback_state left an orphan row the scanner pruned, losing the stop position.
      // COR-12: a multi-file audiobook also reports which part is playing.
      const part = await getMpvPartIndex(ipcPath);
      recordPlayerProgress(itemId, pos, durSec, undefined, IS_WINDOWS ? 'mpv' : 'iina', part?.partIndex);
    }
    const r = await sendMpvCommand(ipcPath, ['quit']);
    clearManagedSession();
    emitHubEvent('playback', { action: 'stop', itemId: itemId ?? null });
    return { ok: r.ok, state: 'stopped', savedPositionSec: typeof pos === 'number' ? Math.floor(pos) : null };
  }

  if (opts.action === 'volume') {
    const applied: Record<string, any> = {};
    if (typeof opts.volume === 'number' && Number.isFinite(opts.volume)) {
      const clamped = Math.max(0, Math.min(100, Math.round(opts.volume)));
      const r = await sendMpvCommand(ipcPath, ['set_property', 'volume', clamped]);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      applied.volume = clamped;
    }
    if (typeof opts.mute === 'boolean') {
      const r = await sendMpvCommand(ipcPath, ['set_property', 'mute', opts.mute]);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      applied.mute = opts.mute;
    }
    if (Object.keys(applied).length === 0) {
      const [vol, muted] = await Promise.all([getMpvProp(ipcPath, 'volume'), getMpvProp(ipcPath, 'mute')]);
      return { ok: true, volume: typeof vol === 'number' ? Math.round(vol) : null, mute: Boolean(muted) };
    }
    emitHubEvent('playback', { action: 'volume', ...applied });
    return { ok: true, ...applied };
  }

  if (opts.action === 'subtitles') {
    const subAct = opts.subtitleAction || (opts.subtitlePath ? 'load' : opts.sid !== undefined ? 'select' : 'list');
    if (subAct === 'toggle') {
      const r = await sendMpvCommand(ipcPath, ['cycle', 'sub-visibility']);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      const vis = await getMpvProp(ipcPath, 'sub-visibility');
      return { ok: true, subtitlesVisible: Boolean(vis) };
    }
    if (subAct === 'off') {
      const r = await sendMpvCommand(ipcPath, ['set_property', 'sid', 'no']);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      return { ok: true, activeSubtitleId: 'no', subtitlesVisible: false };
    }
    if (subAct === 'select' && opts.sid !== undefined) {
      const r = await sendMpvCommand(ipcPath, ['set_property', 'sid', opts.sid]);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      await sendMpvCommand(ipcPath, ['set_property', 'sub-visibility', true]);
      return { ok: true, activeSubtitleId: opts.sid, subtitlesVisible: true };
    }
    if (subAct === 'load' && opts.subtitlePath) {
      const resolved = path.resolve(opts.subtitlePath);
      if (!isPathInside(resolved, MEDIA_ROOT) && !isPathInside(resolved, DOWNLOADS_ROOT)) {
        return { ok: false, error: 'forbidden_path', message: 'Subtitle file must reside inside Media or Downloads directories.' };
      }
      if (!fs.existsSync(resolved)) {
        return { ok: false, error: 'file_not_found', message: 'Subtitle file does not exist.' };
      }
      const r = await sendMpvCommand(ipcPath, ['sub-add', resolved, 'select']);
      if (!r.ok) return { ok: false, error: r.error || 'ipc_failed' };
      return { ok: true, loadedSubtitle: resolved };
    }
    const [trackList, sid, vis] = await Promise.all([
      getMpvProp(ipcPath, 'track-list'),
      getMpvProp(ipcPath, 'sid'),
      getMpvProp(ipcPath, 'sub-visibility'),
    ]);
    const subtitles = Array.isArray(trackList)
      ? trackList
          .filter((t: any) => t?.type === 'sub')
          .map((t: any) => ({
            id: t.id,
            title: t.title || t.lang || `Subtitle #${t.id}`,
            lang: t.lang || '',
            selected: Boolean(t.selected),
            external: Boolean(t.external),
          }))
      : [];
    return { ok: true, activeSubtitleId: sid, subtitlesVisible: vis !== false, subtitles };
  }

  return { ok: false, error: 'unknown_playback_action' };
}
