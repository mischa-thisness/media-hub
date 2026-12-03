import type { PlatformDescriptor } from './types';

export interface AndroidMeshHubStatus {
  name: string;
  label: string;
  url: string;
  online: boolean;
  latencyMs: number;
  diskAvailBytes: number;
  activeTorrentEngine?: string | null;
  error?: string | null;
}

export interface AndroidMeshState {
  activeRole: 'primary' | 'failover' | 'offline';
  activeLabel: string;
  activeNodeName: string;
  routingMode: string;
  failoverActive: boolean;
  primary: AndroidMeshHubStatus;
  failover: AndroidMeshHubStatus;
}

export function isAndroidNativeShell(): boolean {
  return typeof window !== 'undefined' && Boolean(window.MediaHubAndroid?.postMessage);
}

function detectInitialPlatform(): PlatformDescriptor {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isAndroid = isAndroidNativeShell() || /Android/i.test(ua);
  const isWindows = !isAndroid && /Windows/i.test(ua);
  const isMac = !isAndroid && /Macintosh|Mac OS X/i.test(ua);
  if (isAndroid) {
    return {
      os: 'android',
      isWindows: false,
      isMac: false,
      playerName: 'Pixel Player',
      playerInstalled: true,
      playerIpcCapable: true,
      shortcutMod: '',
      fileManagerLabel: 'Hub',
      trashLabel: 'Hub Trash',
      storageLabel: 'Peer Mesh Storage',
      cloneLabel: 'Zero-Copy Mesh',
      mediaRootDisplay: 'Peer Mesh',
    };
  }
  return {
    os: isWindows ? 'win32' : isMac ? 'darwin' : 'linux',
    isWindows,
    isMac,
    playerName: isMac ? 'IINA' : 'mpv',
    playerInstalled: false,
    playerIpcCapable: true,
    shortcutMod: isMac ? '⌘' : 'Ctrl+',
    fileManagerLabel: isWindows ? 'Explorer' : isMac ? 'Finder' : 'Files',
    trashLabel: isWindows ? 'Recycle Bin' : isMac ? 'macOS Trash' : 'Trash',
    storageLabel: isWindows ? 'C: Drive (NTFS)' : isMac ? 'Macintosh HD (APFS)' : 'Local Storage',
    cloneLabel: isWindows ? 'NTFS zero-copy hardlink' : isMac ? 'APFS zero-copy clone' : 'reflink clone',
    mediaRootDisplay: isWindows ? '%USERPROFILE%\\Media' : '~/Media',
  };
}

let currentPlatform: PlatformDescriptor = detectInitialPlatform();

export function setServerPlatform(platform: PlatformDescriptor | undefined): void {
  if (!platform) return;
  if (isAndroidNativeShell()) {
    currentPlatform = {
      ...platform,
      os: 'android',
      isWindows: false,
      isMac: false,
      playerName: 'Pixel Player',
      playerInstalled: true,
      playerIpcCapable: true,
      fileManagerLabel: 'Hub',
    };
    return;
  }
  currentPlatform = platform;
}

export function getPlatformInfo(): PlatformDescriptor {
  return currentPlatform;
}

export function formatShortcut(key: string): string {
  return `${currentPlatform.shortcutMod}${key}`;
}

export function shortenHomePath(filePath: string): string {
  return filePath
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^\/home\/[^/]+/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~');
}

export function resolveImgSrc(url: string | null | undefined): string | null {
  if (!url) return null;
  return url;
}

// --- Local session secret (SEC-10) ---
// The daemon refuses state-changing local requests that do not carry X-MediaHub-Session. The Windows shell adds
// the header to the page's requests itself; the macOS shell injects window.__mediahubLocalSession; a plain browser
// gets the value once from the link `npm run tokens -- session-url` prints (#mh-session=..., a URL fragment, so it
// never reaches the server or its logs) and keeps it in this origin's localStorage.
const LOCAL_SESSION_HEADER = 'X-MediaHub-Session';
const LOCAL_SESSION_STORAGE_KEY = 'mediahub.localSession';
const LOCAL_SESSION_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

function captureLocalSessionFromLocation(): void {
  if (typeof window === 'undefined') return;
  const m = /(?:^#|&)mh-session=([A-Za-z0-9_-]{32,256})(?:&|$)/.exec(window.location.hash || '');
  if (!m) return;
  try {
    window.localStorage.setItem(LOCAL_SESSION_STORAGE_KEY, m[1]);
  } catch {
    // storage disabled: the value is still used for this page load below
    window.__mediahubLocalSession = m[1];
  }
  // Drop the secret from the address bar and history.
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
}

captureLocalSessionFromLocation();

function getLocalSession(): string | null {
  if (typeof window === 'undefined') return null;
  const injected = window.__mediahubLocalSession;
  if (typeof injected === 'string' && LOCAL_SESSION_PATTERN.test(injected)) return injected;
  try {
    const stored = window.localStorage.getItem(LOCAL_SESSION_STORAGE_KEY);
    return stored && LOCAL_SESSION_PATTERN.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

/** Same-origin path such as /api/hub/..., never an absolute or protocol-relative URL. */
function isSameOriginPath(path: string): boolean {
  return path.startsWith('/') && !path.startsWith('//');
}

export async function apiFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const session = isSameOriginPath(path) ? getLocalSession() : null;
  if (session && !headers.has(LOCAL_SESSION_HEADER)) {
    headers.set(LOCAL_SESSION_HEADER, session);
  }
  const res = await fetch(path, { ...init, headers });
  const failoverNotice = res.headers.get('X-MediaHub-Failover-Notice');
  if (failoverNotice && typeof window !== 'undefined' && window.__mediahubToast) {
    window.__mediahubToast(failoverNotice);
  }
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data as T;
}

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        mediahub?: {
          postMessage: (msg: Record<string, any>) => void;
        };
      };
    };
    chrome?: {
      webview?: {
        postMessage: (msg: Record<string, any> | string) => void;
      };
    };
    MediaHubAndroid?: {
      postMessage: (msgJson: string) => void;
      getMeshState?: () => string;
    };
    __mediahubToast?: (message: string) => void;
    __mediahubProgressUpdated?: () => void;
    __mediahubMeshUpdated?: (state: AndroidMeshState) => void;
    __mediahubAndroidBack?: () => boolean;
    /** Local session secret injected by the macOS shell (SEC-10). */
    __mediahubLocalSession?: string;
  }
}

export function isNativeShell(): boolean {
  return Boolean(
    window.webkit?.messageHandlers?.mediahub ||
      window.chrome?.webview?.postMessage ||
      window.MediaHubAndroid?.postMessage
  );
}

export function postNative(action: string, payload: Record<string, any> = {}): boolean {
  const msg = { action, ...payload };
  const wkHandler = window.webkit?.messageHandlers?.mediahub;
  if (wkHandler) {
    wkHandler.postMessage(msg);
    return true;
  }
  const wv2 = window.chrome?.webview;
  if (wv2 && typeof wv2.postMessage === 'function') {
    wv2.postMessage(msg);
    return true;
  }
  const androidBridge = window.MediaHubAndroid;
  if (androidBridge && typeof androidBridge.postMessage === 'function') {
    androidBridge.postMessage(JSON.stringify(msg));
    return true;
  }
  return false;
}

/** True inside the macOS (WKWebView) or Windows (WebView2) desktop shell, false in a plain browser or on Android. */
export function isDesktopNativeShell(): boolean {
  if (typeof window === 'undefined' || isAndroidNativeShell()) return false;
  return Boolean(window.webkit?.messageHandlers?.mediahub || window.chrome?.webview?.postMessage);
}

/**
 * Ask the desktop shell to launch a game from Media/Games. The daemon has no HTTP route for this any more:
 * the shell validates the path itself, asks the user to approve each new executable and reports the
 * outcome through a toast. Returns false when no desktop shell is present.
 */
export function launchGameNative(filePath: string, title: string): boolean {
  if (!isDesktopNativeShell() || !filePath) return false;
  return postNative('launchGame', { filePath, title });
}

export function openAndroidMeshSettings(): boolean {
  return postNative('openMeshSettings');
}

export function getInitialAndroidMeshState(): AndroidMeshState | null {
  try {
    const raw = window.MediaHubAndroid?.getMeshState?.();
    return raw ? (JSON.parse(raw) as AndroidMeshState) : null;
  } catch {
    return null;
  }
}

// Primary Universal Native Player Launcher — plays ANY local OR peer-streamed video/audio directly in IINA (macOS), mpv/mpv.net (Windows), or Jetpack Media3 ExoPlayer (Android Pixel) with two-way progress sync!
export function playInExternalPlayer(opts: {
  itemId?: string;
  filePath: string;
  files?: string[];
  subtitles?: string[];
  subtitleCount?: number;
  title: string;
  /** Seconds to start at; with resumePart, the offset inside that part. */
  resumeSec?: number;
  /** COR-12: 0-based entry of `files` to start at (a multi-file audiobook resumed part-way through). */
  resumePart?: number;
  sourceNode?: string;
  sourceLabel?: string;
}): void {
  const onAndroid = isAndroidNativeShell();

  if (!onAndroid) {
    // Optional Sonos Beam Gen 2 Cinema Mode auto-handoff (Night Sound + Speech Enhancement after 10 PM, pure local LAN UPnP!)
    apiFetch('/api/hub/hardware/sonos-cinema', {
      method: 'POST',
      body: JSON.stringify({ nightMode: true, speechEnhancement: true, auto: true }),
    }).catch(() => {});
  }

  let resolvedSubtitles = opts.subtitles ?? [];
  if (onAndroid && resolvedSubtitles.length === 0 && opts.itemId && (opts.subtitleCount ?? 0) > 0) {
    resolvedSubtitles = Array.from(
      { length: Math.min(opts.subtitleCount ?? 0, 20) },
      (_, idx) => `/api/hub/sub/${encodeURIComponent(opts.itemId!)}/${idx}`
    );
  }

  const sent = postNative('playInIINA', {
    itemId: opts.itemId ?? '',
    filePath: opts.filePath,
    files: opts.files ?? [opts.filePath],
    subtitles: resolvedSubtitles,
    title: opts.title,
    resumeSec: Math.max(0, Math.floor(opts.resumeSec ?? 0)),
    resumePart: Math.max(0, Math.floor(opts.resumePart ?? 0)),
    sourceNode: opts.sourceNode ?? '',
    sourceLabel: opts.sourceLabel ?? '',
  });
  if (!sent && currentPlatform.isMac) {
    const targetUrl = opts.filePath.startsWith('http://')
      ? opts.filePath
      : 'file://' + opts.filePath.split('/').map(encodeURIComponent).join('/');
    window.location.href = `iina://open?url=${encodeURIComponent(targetUrl)}`;
  }
}

export const playInIINA = playInExternalPlayer;

export function revealInFileManager(filePath: string): void {
  postNative('revealInFinder', { filePath });
}

export const revealInFinder = revealInFileManager;

export function openEnginePopout(url: string, title: string): void {
  const sent = postNative('openWindow', { url, title });
  if (!sent) {
    window.open(url, '_blank', 'noopener');
  }
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDuration(sec: number): string {
  if (!sec || sec <= 0) return '0:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}:${String(r).padStart(2, '0')}`;
}
