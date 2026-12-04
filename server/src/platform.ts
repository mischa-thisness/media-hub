import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export const IS_WINDOWS = process.platform === 'win32';
export const IS_MAC = process.platform === 'darwin';
export const IS_LINUX = process.platform === 'linux';

export const HOME = os.homedir();

function resolveAppDataRoot(): string {
  if (IS_WINDOWS) {
    return process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  }
  if (IS_MAC) {
    return path.join(HOME, 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share');
}

export const APP_DATA_ROOT = resolveAppDataRoot();
export const MEDIAHUB_DIR = process.env.MEDIAHUB_DATA_DIR
  ? path.resolve(process.env.MEDIAHUB_DATA_DIR)
  : path.join(APP_DATA_ROOT, 'MediaHub');
export const MEDIA_ROOT = process.env.MEDIAHUB_MEDIA_DIR
  ? path.resolve(process.env.MEDIAHUB_MEDIA_DIR)
  : path.join(HOME, 'Media');
export const DOWNLOADS_ROOT = process.env.MEDIAHUB_DOWNLOADS_DIR
  ? path.resolve(process.env.MEDIAHUB_DOWNLOADS_DIR)
  : path.join(HOME, 'Downloads');
export const DOWNLOADS_TOR = path.join(DOWNLOADS_ROOT, 'tor');

export function getProwlarrConfigCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env.PROWLARR_CONFIG_PATH) {
    candidates.push(process.env.PROWLARR_CONFIG_PATH);
  }
  if (IS_WINDOWS) {
    const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    const roamingAppData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
    candidates.push(
      path.join(programData, 'Prowlarr', 'config.xml'),
      path.join(localAppData, 'Prowlarr', 'config.xml'),
      path.join(roamingAppData, 'Prowlarr', 'config.xml')
    );
  } else if (IS_MAC) {
    candidates.push(path.join(HOME, 'Library', 'Application Support', 'Prowlarr', 'config.xml'));
  } else {
    candidates.push(
      path.join(HOME, '.config', 'Prowlarr', 'config.xml'),
      '/var/lib/prowlarr/config.xml'
    );
  }
  return candidates;
}

export function getSonosConfigCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env.SONOS_CONFIG_PATH) {
    candidates.push(process.env.SONOS_CONFIG_PATH);
  }
  candidates.push(path.join(HOME, '.config', 'sonos-beam', 'config.json'));
  if (IS_WINDOWS) {
    const roaming = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
    const local = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    candidates.push(
      path.join(roaming, 'sonos-beam', 'config.json'),
      path.join(local, 'sonos-beam', 'config.json')
    );
  }
  return candidates;
}

const binCache = new Map<string, string | null>();

function isExecutable(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (IS_WINDOWS) return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-platform binary resolver searching env overrides, PATH, and standard
 * macOS (Homebrew) / Windows (WinGet, Scoop, Chocolatey, Program Files) locations.
 */
export function resolveBinary(name: string, extraCandidates: string[] = [], envVar?: string): string | null {
  const cacheKey = `${name}|${envVar ?? ''}|${extraCandidates.join(',')}`;
  if (binCache.has(cacheKey)) return binCache.get(cacheKey)!;

  const tried: string[] = [];
  if (envVar && process.env[envVar]) {
    tried.push(process.env[envVar]!);
  }
  tried.push(...extraCandidates);

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extensions = IS_WINDOWS ? ['.exe', '.cmd', '.bat', ''] : [''];

  for (const dir of pathDirs) {
    for (const ext of extensions) {
      tried.push(path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`));
    }
  }

  if (IS_MAC) {
    tried.push(`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`);
  } else if (IS_WINDOWS) {
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    const programData = process.env.PROGRAMDATA || 'C:\\ProgramData';
    const winDirs = [
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      path.join(HOME, 'scoop', 'shims'),
      path.join(programData, 'chocolatey', 'bin'),
      path.join(HOME, '.local', 'bin'),
    ];
    for (const dir of winDirs) {
      for (const ext of extensions) {
        tried.push(path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`));
      }
    }
  } else {
    tried.push(path.join(HOME, '.local', 'bin', name), `/usr/local/bin/${name}`, `/usr/bin/${name}`);
  }

  for (const cand of tried) {
    if (cand && isExecutable(cand)) {
      binCache.set(cacheKey, cand);
      return cand;
    }
  }
  binCache.set(cacheKey, null);
  return null;
}

export function resolveFfprobe(): string | null {
  const extras = IS_WINDOWS
    ? ['C:\\ffmpeg\\bin\\ffprobe.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffprobe.exe']
    : ['/opt/homebrew/bin/ffprobe', '/usr/local/bin/ffprobe'];
  return resolveBinary('ffprobe', extras, 'FFPROBE_BIN');
}

export function resolveFfmpeg(): string | null {
  const extras = IS_WINDOWS
    ? ['C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe']
    : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
  return resolveBinary('ffmpeg', extras, 'FFMPEG_BIN');
}

export function resolveAdb(): string | null {
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const extras = IS_WINDOWS
    ? [
        path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
        'C:\\platform-tools\\adb.exe',
      ]
    : ['/opt/homebrew/bin/adb', '/usr/local/bin/adb'];
  return resolveBinary('adb', extras, 'ADB_BIN');
}

export function resolveAgy(): string | null {
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const extras = IS_WINDOWS
    ? [
        path.join(HOME, '.local', 'bin', 'agy.exe'),
        path.join(HOME, '.local', 'bin', 'agy.cmd'),
        path.join(localAppData, 'Programs', 'Antigravity', 'agy.exe'),
        path.join(localAppData, 'Antigravity', 'bin', 'agy.exe'),
      ]
    : [path.join(HOME, '.local', 'bin', 'agy')];
  return resolveBinary('agy', extras, 'AGY_BIN');
}

export interface DetectedPlayer {
  name: string;
  executable: string | null;
  ipcCapable: boolean;
  installed: boolean;
}

export function detectNativePlayer(): DetectedPlayer {
  if (IS_MAC) {
    const iina = '/Applications/IINA.app/Contents/MacOS/iina-cli';
    if (isExecutable(iina)) {
      return { name: 'IINA', executable: iina, ipcCapable: true, installed: true };
    }
    const mpv = resolveBinary('mpv');
    if (mpv) {
      return { name: 'mpv', executable: mpv, ipcCapable: true, installed: true };
    }
    return { name: 'IINA', executable: null, ipcCapable: false, installed: false };
  }

  if (IS_WINDOWS) {
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    if (process.env.MEDIAHUB_PLAYER_PATH && isExecutable(process.env.MEDIAHUB_PLAYER_PATH)) {
      const exe = process.env.MEDIAHUB_PLAYER_PATH;
      const lower = path.basename(exe).toLowerCase();
      const isMpvLike = lower.includes('mpv');
      return {
        name: lower.includes('mpvnet') ? 'mpv.net' : isMpvLike ? 'mpv' : path.basename(exe, path.extname(exe)),
        executable: exe,
        ipcCapable: isMpvLike,
        installed: true,
      };
    }

    const mpvnet = resolveBinary('mpvnet', [
      path.join(localAppData, 'Programs', 'mpv.net', 'mpvnet.exe'),
      path.join(progFiles, 'mpv.net', 'mpvnet.exe'),
      path.join(HOME, 'scoop', 'apps', 'mpv-net', 'current', 'mpvnet.exe'),
    ]);
    if (mpvnet) return { name: 'mpv.net', executable: mpvnet, ipcCapable: true, installed: true };

    const mpv = resolveBinary('mpv', [
      path.join(localAppData, 'Programs', 'mpv', 'mpv.exe'),
      path.join(progFiles, 'mpv', 'mpv.exe'),
      'C:\\mpv\\mpv.exe',
      path.join(HOME, 'scoop', 'apps', 'mpv', 'current', 'mpv.exe'),
    ]);
    if (mpv) return { name: 'mpv', executable: mpv, ipcCapable: true, installed: true };

    const vlc = resolveBinary('vlc', [
      path.join(progFiles, 'VideoLAN', 'VLC', 'vlc.exe'),
      path.join(progFilesX86, 'VideoLAN', 'VLC', 'vlc.exe'),
    ]);
    if (vlc) return { name: 'VLC', executable: vlc, ipcCapable: false, installed: true };

    return { name: 'mpv', executable: null, ipcCapable: false, installed: false };
  }

  const mpv = resolveBinary('mpv');
  if (mpv) return { name: 'mpv', executable: mpv, ipcCapable: true, installed: true };
  const vlc = resolveBinary('vlc');
  if (vlc) return { name: 'VLC', executable: vlc, ipcCapable: false, installed: true };
  return { name: 'mpv', executable: null, ipcCapable: false, installed: false };
}

/**
 * Symlink-aware, Windows-case-insensitive containment check.
 */
export function isPathInside(targetPath: string, rootDir: string, allowEqual = false): boolean {
  try {
    const resolvedRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
    const resolvedTarget = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : path.resolve(targetPath);

    const normRoot = IS_WINDOWS ? resolvedRoot.toLowerCase() : resolvedRoot;
    const normTarget = IS_WINDOWS ? resolvedTarget.toLowerCase() : resolvedTarget;
    if (allowEqual && normTarget === normRoot) return true;
    const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    return normTarget.startsWith(prefix);
  } catch {
    return false;
  }
}

/**
 * Cross-platform Recycle Bin / Trash move (100% recoverable; never rm -rf).
 */
export async function moveToTrash(targetPath: string): Promise<boolean> {
  if (!fs.existsSync(targetPath)) return false;
  try {
    // Allow isolated test suites to redirect recoverable trash moves without polluting OS Recycle Bin / Trash
    const testTrashDir = (process.env.MEDIAHUB_TRASH_DIR || '').trim();
    if (testTrashDir && process.env.NODE_ENV === 'test') {
      fs.mkdirSync(testTrashDir, { recursive: true });
      const base = path.basename(targetPath);
      let dest = path.join(testTrashDir, `${Date.now()}_${Math.random().toString(16).slice(2, 8)}_${base}`);
      try {
        fs.renameSync(targetPath, dest);
      } catch {
        fs.cpSync(targetPath, dest, { recursive: true });
        fs.rmSync(targetPath, { recursive: true, force: true });
      }
      return !fs.existsSync(targetPath);
    }
    if (IS_MAC) {
      await execFileAsync('/usr/bin/trash', [targetPath], { timeout: 15000 });
      return !fs.existsSync(targetPath);
    }
    if (IS_WINDOWS) {
      const isDir = fs.statSync(targetPath).isDirectory();
      const psScript = isDir
        ? `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:MEDIAHUB_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')`
        : `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:MEDIAHUB_TRASH_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          timeout: 15000,
          windowsHide: true,
          env: { ...process.env, MEDIAHUB_TRASH_TARGET: targetPath },
        }
      );
      return !fs.existsSync(targetPath);
    }
    const gio = resolveBinary('gio');
    if (gio) {
      await execFileAsync(gio, ['trash', targetPath], { timeout: 15000 });
      return !fs.existsSync(targetPath);
    }
    const trashPut = resolveBinary('trash-put');
    if (trashPut) {
      await execFileAsync(trashPut, [targetPath], { timeout: 15000 });
      return !fs.existsSync(targetPath);
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Zero-copy file clone/hardlink for active torrent seeds, or atomic rename/move.
 * - macOS: APFS zero-copy clone (COPYFILE_FICLONE)
 * - Windows: NTFS zero-copy hardlink (linkSync) with cross-volume copy fallback
 */
export function cloneOrMoveFile(src: string, dst: string, keepSeeding: boolean): 'cloned' | 'moved' {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (keepSeeding) {
    if (IS_WINDOWS || !IS_MAC) {
      try {
        fs.linkSync(src, dst);
        return 'cloned';
      } catch {
        // Cross-device or unsupported filesystem — fall through to reflink/copy
      }
    }
    try {
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE);
    } catch {
      fs.copyFileSync(src, dst);
    }
    return 'cloned';
  }

  try {
    fs.renameSync(src, dst);
  } catch {
    try {
      fs.copyFileSync(src, dst, IS_WINDOWS ? 0 : fs.constants.COPYFILE_FICLONE);
    } catch {
      fs.copyFileSync(src, dst);
    }
    fs.unlinkSync(src);
  }
  return 'moved';
}

/**
 * Native Node 22 `fs.statfsSync` disk meter (works on Windows, macOS, Linux without `/bin/df`).
 */
export function getDiskUsage(targetPath: string): { totalBytes: number; availBytes: number; usedBytes: number } {
  let probe = targetPath;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (!probe || !fs.existsSync(probe)) {
    probe = IS_WINDOWS ? path.parse(HOME).root : '/';
  }
  const st = fs.statfsSync(probe);
  const blockSize = Number(st.bsize || 4096);
  const totalBytes = Number(st.blocks || 0) * blockSize;
  const availBytes = Number(st.bavail || st.bfree || 0) * blockSize;
  const usedBytes = Math.max(0, totalBytes - availBytes);
  return { totalBytes, availBytes, usedBytes };
}

/**
 * Pure async Node recursive directory size calculator (works on Windows/macOS/Linux without `/usr/bin/du`).
 */
export async function getDirSizeBytes(dirPath: string): Promise<number> {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          const st = await fs.promises.lstat(full);
          total += st.size;
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return total;
}

/**
 * Cross-platform silent Transmission background launcher.
 */
export async function startTransmissionBackground(): Promise<boolean> {
  if (IS_MAC) {
    try {
      await execFileAsync('/usr/bin/open', ['-gj', '-a', 'Transmission'], { timeout: 6000 });
      return true;
    } catch {
      return false;
    }
  }

  if (IS_WINDOWS) {
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

    const daemonBin = resolveBinary('transmission-daemon', [
      path.join(progFiles, 'Transmission', 'transmission-daemon.exe'),
      path.join(progFilesX86, 'Transmission', 'transmission-daemon.exe'),
      path.join(localAppData, 'Programs', 'Transmission', 'transmission-daemon.exe'),
    ]);
    if (daemonBin) {
      const child = spawn(daemonBin, [], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return true;
    }

    const qtBin = resolveBinary('transmission-qt', [
      path.join(progFiles, 'Transmission', 'transmission-qt.exe'),
      path.join(progFilesX86, 'Transmission', 'transmission-qt.exe'),
      path.join(localAppData, 'Programs', 'Transmission', 'transmission-qt.exe'),
    ]);
    if (qtBin) {
      const child = spawn(qtBin, ['--minimized'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return true;
    }

    // Try Windows Service if installed
    try {
      await execFileAsync('sc.exe', ['start', 'Transmission'], { timeout: 5000, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }

  const daemon = resolveBinary('transmission-daemon');
  if (daemon) {
    const child = spawn(daemon, [], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  }
  return false;
}

/**
 * Detect whether Transmission is installed locally.
 */
export function detectInstalledTorrentClients(): {
  transmission: { installed: boolean; executable: string | null };
} {
  let transExe: string | null = null;

  if (IS_MAC) {
    if (fs.existsSync('/Applications/Transmission.app')) {
      transExe = '/Applications/Transmission.app';
    } else {
      transExe = resolveBinary('transmission-daemon');
    }
  } else if (IS_WINDOWS) {
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const progFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

    transExe =
      resolveBinary('transmission-daemon', [
        path.join(progFiles, 'Transmission', 'transmission-daemon.exe'),
        path.join(progFilesX86, 'Transmission', 'transmission-daemon.exe'),
        path.join(localAppData, 'Programs', 'Transmission', 'transmission-daemon.exe'),
      ]) ||
      resolveBinary('transmission-qt', [
        path.join(progFiles, 'Transmission', 'transmission-qt.exe'),
        path.join(progFilesX86, 'Transmission', 'transmission-qt.exe'),
        path.join(localAppData, 'Programs', 'Transmission', 'transmission-qt.exe'),
      ]);
  } else {
    transExe = resolveBinary('transmission-daemon') || resolveBinary('transmission-qt');
  }

  return {
    transmission: { installed: Boolean(transExe), executable: transExe },
  };
}

export async function launchGamePath(resolvedPath: string): Promise<void> {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (IS_MAC) {
    if (ext === '.app') {
      await execFileAsync('/usr/bin/open', [resolvedPath]);
    } else {
      await execFileAsync('/usr/bin/open', ['-R', resolvedPath]);
    }
    return;
  }
  if (IS_WINDOWS) {
    if (['.exe', '.lnk', '.url', '.bat'].includes(ext)) {
      const child = spawn('cmd.exe', ['/c', 'start', '', resolvedPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else {
      const child = spawn('explorer.exe', [`/select,${resolvedPath}`], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    }
    return;
  }
  await execFileAsync('xdg-open', [path.dirname(resolvedPath)]);
}

export function getStorageDriveLabel(): string {
  if (process.env.MEDIAHUB_STORAGE_LABEL) return process.env.MEDIAHUB_STORAGE_LABEL;
  if (IS_MAC) return 'Macintosh HD (APFS)';
  if (IS_WINDOWS) {
    const drive = path.parse(MEDIA_ROOT).root.replace(/\\+$/, '') || 'C:';
    return `${drive} Drive (NTFS)`;
  }
  return 'Local Storage (ext4)';
}

export interface PlatformDescriptor {
  os: NodeJS.Platform;
  isWindows: boolean;
  isMac: boolean;
  playerName: string;
  playerInstalled: boolean;
  playerIpcCapable: boolean;
  shortcutMod: string;
  fileManagerLabel: string;
  trashLabel: string;
  storageLabel: string;
  cloneLabel: string;
  mediaRootDisplay: string;
}

export function getPlatformDescriptor(): PlatformDescriptor {
  const player = detectNativePlayer();
  return {
    os: process.platform,
    isWindows: IS_WINDOWS,
    isMac: IS_MAC,
    playerName: player.name,
    playerInstalled: player.installed,
    playerIpcCapable: player.ipcCapable,
    shortcutMod: IS_MAC ? '⌘' : 'Ctrl+',
    fileManagerLabel: IS_WINDOWS ? 'Explorer' : IS_MAC ? 'Finder' : 'Files',
    trashLabel: IS_WINDOWS ? 'Recycle Bin' : IS_MAC ? 'macOS Trash' : 'Trash',
    storageLabel: getStorageDriveLabel(),
    cloneLabel: IS_WINDOWS ? 'NTFS zero-copy hardlink' : IS_MAC ? 'APFS zero-copy clone' : 'Zero-copy hardlink',
    mediaRootDisplay: process.env.MEDIAHUB_MEDIA_DIR
      ? MEDIA_ROOT
      : IS_WINDOWS
      ? '%USERPROFILE%\\Media'
      : '~/Media',
  };
}
