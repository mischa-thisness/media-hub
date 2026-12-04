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

export function isRemoteWebOrigin(): boolean {
  if (typeof window === 'undefined' || isAndroidNativeShell()) return false;
  const host = (window.location.hostname || '').toLowerCase();
  return Boolean(host && host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]');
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
  if (isRemoteWebOrigin()) {
    const client = detectInitialPlatform();
    currentPlatform = {
      ...platform,
      os: client.os,
      isWindows: client.isWindows,
      isMac: client.isMac,
      playerName: client.playerName,
      playerInstalled: true,
      playerIpcCapable: true,
      shortcutMod: client.shortcutMod,
      fileManagerLabel: client.fileManagerLabel,
      trashLabel: client.trashLabel,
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

export async function apiFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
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
  resumeSec?: number;
  sourceNode?: string;
  sourceLabel?: string;
}): void {
  const onAndroid = isAndroidNativeShell();
  const remoteWeb = isRemoteWebOrigin();
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  if (!onAndroid) {
    // Optional Sonos Beam Gen 2 Cinema Mode auto-handoff (Night Sound + Speech Enhancement after 10 PM, pure local LAN UPnP!)
    apiFetch('/api/hub/hardware/sonos-cinema', {
      method: 'POST',
      body: JSON.stringify({ nightMode: true, speechEnhancement: true, auto: true }),
    }).catch(() => {});
  }

  let resolvedFilePath = opts.filePath;
  let resolvedFiles = opts.files ?? [opts.filePath];
  if (remoteWeb && origin) {
    const toRemoteUrl = (p: string): string => {
      if (!p) return p;
      if (p.startsWith('http://') || p.startsWith('https://')) return p;
      if (p.startsWith('/api/hub/')) return `${origin}${p}`;
      if (opts.itemId) return `${origin}/api/hub/file/${encodeURIComponent(opts.itemId)}`;
      return p;
    };
    resolvedFilePath = toRemoteUrl(opts.filePath);
    resolvedFiles = resolvedFiles.map(toRemoteUrl);
  }

  let resolvedSubtitles = opts.subtitles ?? [];
  if ((onAndroid || remoteWeb) && resolvedSubtitles.length === 0 && opts.itemId && (opts.subtitleCount ?? 0) > 0) {
    const prefix = remoteWeb && origin ? origin : '';
    resolvedSubtitles = Array.from(
      { length: Math.min(opts.subtitleCount ?? 0, 20) },
      (_, idx) => `${prefix}/api/hub/sub/${encodeURIComponent(opts.itemId!)}/${idx}`
    );
  } else if (remoteWeb && origin) {
    resolvedSubtitles = resolvedSubtitles.map((s) => (s.startsWith('/api/hub/') ? `${origin}${s}` : s));
  }

  const sent = postNative('playInIINA', {
    itemId: opts.itemId ?? '',
    filePath: resolvedFilePath,
    files: resolvedFiles,
    subtitles: resolvedSubtitles,
    title: opts.title,
    resumeSec: Math.max(0, Math.floor(opts.resumeSec ?? 0)),
    sourceNode: opts.sourceNode ?? '',
    sourceLabel: opts.sourceLabel ?? '',
  });
  if (!sent && currentPlatform.isMac) {
    const targetUrl =
      resolvedFilePath.startsWith('http://') || resolvedFilePath.startsWith('https://')
        ? resolvedFilePath
        : 'file://' + resolvedFilePath.split('/').map(encodeURIComponent).join('/');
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
