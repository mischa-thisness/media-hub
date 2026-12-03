import { execFile, spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface TvSubtitleTrack {
  index: number;
  label: string;
  lang: string;
  kind: 'sidecar' | 'embedded';
  filePath?: string;
  streamIndex?: number;
}

export interface TvAudioTrack {
  index: number;
  lang: string;
  label: string;
  codec: string;
  channels: number;
}

export interface TvProbeInfo {
  filePath: string;
  mtimeMs: number;
  durationSec: number;
  containerExt: string;
  videoCodec: string;
  width: number;
  height: number;
  isHdr: boolean;
  isDolbyVision: boolean;
  audioCodec: string;
  audioChannels: number;
  audioStreamIndex: number;
  audioTracks?: TvAudioTrack[];
  embeddedSubs: Array<{ streamIndex: number; lang: string; label: string; codec: string }>;
}

interface ActiveHlsSession {
  key: string;
  itemId: string;
  dir: string;
  startSec: number;
  proc: ChildProcess | null;
  startedAt: number;
  lastAccessAt: number;
  exited: boolean;
  exitCode: number | null;
  errorLog: string;
  readyPromise: Promise<void>;
}

const HLS_ROOT = path.join(os.tmpdir(), 'mediahub-tv-hls');
const MAX_CONCURRENT_SESSIONS = 3;
const SESSION_IDLE_TTL_MS = 20 * 60_000;

const probeCache = new Map<string, TvProbeInfo>();
const sessions = new Map<string, ActiveHlsSession>();
let cachedFfmpegPath: string | null | undefined;
let cachedFfprobePath: string | null | undefined;
let reaperStarted = false;

function resolveToolBinary(name: 'ffmpeg' | 'ffprobe'): string | null {
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    candidates.push(`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`);
  } else if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    if (localApp) {
      candidates.push(path.join(localApp, 'Microsoft', 'WinGet', 'Links', `${name}.exe`));
    }
    candidates.push(`C:\\ffmpeg\\bin\\${name}.exe`);
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.platform === 'win32' ? `${name}.exe` : name;
}

export function getFfmpegBinary(): string {
  if (cachedFfmpegPath === undefined) {
    cachedFfmpegPath = resolveToolBinary('ffmpeg');
  }
  return cachedFfmpegPath || 'ffmpeg';
}

export function getFfprobeBinary(): string {
  if (cachedFfprobePath === undefined) {
    cachedFfprobePath = resolveToolBinary('ffprobe');
  }
  return cachedFfprobePath || 'ffprobe';
}

export async function isFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync(getFfmpegBinary(), ['-version'], { timeout: 4000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure-JS SRT to WebVTT converter with optional timestamp shift (for mid-file HLS resume).
 */
export function srtToWebVtt(srtRaw: string, offsetSec = 0): string {
  const clean = srtRaw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = clean.split(/\n{2,}/);
  const out: string[] = ['WEBVTT', ''];

  const parseTs = (h: string, m: string, s: string, ms: string) =>
    Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

  const fmtTs = (sec: number) => {
    const clamped = Math.max(0, sec);
    const totalMs = Math.round(clamped * 1000);
    const ms = totalMs % 1000;
    const totalS = Math.floor(totalMs / 1000);
    const s = totalS % 60;
    const totalM = Math.floor(totalS / 60);
    const m = totalM % 60;
    const h = Math.floor(totalM / 60);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  };

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;

    let timeIdx = 0;
    if (/^\d+$/.test(lines[0].trim()) && lines.length >= 2) {
      timeIdx = 1;
    }
    const m = lines[timeIdx]?.match(
      /^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})(.*)$/
    );
    if (!m) continue;

    const start = parseTs(m[1], m[2], m[3], m[4].padEnd(3, '0')) - offsetSec;
    const end = parseTs(m[5], m[6], m[7], m[8].padEnd(3, '0')) - offsetSec;
    if (end <= 0) continue;

    const textLines = lines.slice(timeIdx + 1);
    if (textLines.length === 0) continue;

    out.push(`${fmtTs(start)} --> ${fmtTs(end)}`);
    for (const tl of textLines) {
      out.push(tl.replace(/\{\\[^}]+\}/g, ''));
    }
    out.push('');
  }

  return out.join('\n');
}

export async function probeMediaForTv(filePath: string): Promise<TvProbeInfo> {
  const st = fs.statSync(filePath);
  const cacheKey = `${filePath}|${st.mtimeMs}`;
  const hit = probeCache.get(cacheKey);
  if (hit) return hit;

  const ext = path.extname(filePath).toLowerCase();
  let durationSec = 0;
  let videoCodec = '';
  let width = 0;
  let height = 0;
  let isHdr = false;
  let isDolbyVision = false;
  let audioCodec = '';
  let audioChannels = 2;
  let audioStreamIndex = 0;
  const audioTracks: TvAudioTrack[] = [];
  const embeddedSubs: TvProbeInfo['embeddedSubs'] = [];

  try {
    const { stdout } = await execFileAsync(
      getFfprobeBinary(),
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
    );
    const parsed = JSON.parse(stdout || '{}');
    durationSec = Math.round(Number(parsed.format?.duration || 0)) || 0;
    const streams: any[] = Array.isArray(parsed.streams) ? parsed.streams : [];

    const vStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
    if (vStream) {
      videoCodec = String(vStream.codec_name || '').toLowerCase();
      width = Number(vStream.width || 0);
      height = Number(vStream.height || 0);
      const transfer = String(vStream.color_transfer || '').toLowerCase();
      const primaries = String(vStream.color_primaries || '').toLowerCase();
      const sideData: any[] = Array.isArray(vStream.side_data_list) ? vStream.side_data_list : [];
      isDolbyVision = sideData.some((sd) => /dovi|dolby\s*vision/i.test(String(sd.side_data_type || '')));
      isHdr = isDolbyVision || transfer === 'smpte2084' || transfer === 'arib-std-b67' || primaries === 'bt2020';
    }

    const aStreams = streams.filter((s) => s.codec_type === 'audio');
    if (aStreams.length > 0) {
      for (let i = 0; i < aStreams.length; i++) {
        const stAudio = aStreams[i];
        const lang = String(stAudio.tags?.language || 'und').toLowerCase().slice(0, 3);
        const rawTitle = String(stAudio.tags?.title || '').trim();
        const codec = String(stAudio.codec_name || '').toLowerCase();
        const ch = Number(stAudio.channels || 2);
        const chLabel = ch >= 8 ? '7.1' : ch >= 6 ? '5.1' : ch === 2 ? 'Stereo' : `${ch}ch`;
        const langPretty =
          lang === 'eng' || lang === 'en'
            ? 'English'
            : lang === 'jpn' || lang === 'ja'
            ? 'Japanese'
            : lang === 'spa' || lang === 'es'
            ? 'Spanish'
            : lang === 'fra' || lang === 'fre' || lang === 'fr'
            ? 'French'
            : lang === 'deu' || lang === 'ger' || lang === 'de'
            ? 'German'
            : lang === 'kor' || lang === 'ko'
            ? 'Korean'
            : lang === 'und'
            ? `Track ${i + 1}`
            : lang.toUpperCase();
        const label = rawTitle ? `${rawTitle} · ${codec.toUpperCase()} ${chLabel}` : `${langPretty} · ${codec.toUpperCase()} ${chLabel}`;
        audioTracks.push({ index: i, lang, label, codec, channels: ch });
      }
      // Prefer English audio track, otherwise default / first audio stream
      const engIdx = aStreams.findIndex((a) => /^(en|eng)$/i.test(String(a.tags?.language || '')));
      const chosenIdx = engIdx >= 0 ? engIdx : 0;
      const a = aStreams[chosenIdx];
      audioStreamIndex = chosenIdx;
      audioCodec = String(a.codec_name || '').toLowerCase();
      audioChannels = Number(a.channels || 2);
    }

    const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
    for (const s of streams) {
      if (s.codec_type !== 'subtitle') continue;
      const sc = String(s.codec_name || '').toLowerCase();
      if (!TEXT_SUB_CODECS.has(sc)) continue;
      const lang = String(s.tags?.language || 'und').toLowerCase();
      const title = String(s.tags?.title || '').trim();
      const label = title || (lang === 'eng' || lang === 'en' ? 'English' : lang.toUpperCase());
      embeddedSubs.push({
        streamIndex: Number(s.index),
        lang: lang.slice(0, 3),
        label,
        codec: sc,
      });
    }
  } catch {
    // Fallback to extension-based heuristic when ffprobe fails
  }

  const info: TvProbeInfo = {
    filePath,
    mtimeMs: st.mtimeMs,
    durationSec,
    containerExt: ext,
    videoCodec,
    width,
    height,
    isHdr,
    isDolbyVision,
    audioCodec,
    audioChannels,
    audioStreamIndex,
    audioTracks: audioTracks.slice(0, 12),
    embeddedSubs: embeddedSubs.slice(0, 8),
  };

  if (probeCache.size > 200) {
    const oldest = probeCache.keys().next().value;
    if (oldest) probeCache.delete(oldest);
  }
  probeCache.set(cacheKey, info);
  return info;
}

export function buildTvSubtitleList(
  sidecarSubtitles: Array<{ label: string; path: string }> | undefined,
  probe: TvProbeInfo
): TvSubtitleTrack[] {
  const out: TvSubtitleTrack[] = [];
  for (const s of sidecarSubtitles || []) {
    if (!s?.path || !fs.existsSync(s.path)) continue;
    const ext = path.extname(s.path).toLowerCase();
    if (ext !== '.srt' && ext !== '.vtt') continue;
    const label = s.label || path.basename(s.path, ext);
    const langMatch = label.match(/\b(en|eng|es|spa|fr|fre|de|ger|ja|jpn|ko|kor|zh|chi)\b/i);
    out.push({
      index: out.length,
      label,
      lang: (langMatch?.[1] || 'en').slice(0, 2).toLowerCase(),
      kind: 'sidecar',
      filePath: s.path,
    });
  }
  for (const es of probe.embeddedSubs) {
    out.push({
      index: out.length,
      label: es.label,
      lang: es.lang === 'eng' ? 'en' : es.lang.slice(0, 2) || 'en',
      kind: 'embedded',
      streamIndex: es.streamIndex,
    });
  }
  return out;
}

export function decideTvPlaybackStrategy(probe: TvProbeInfo, hasSubtitles: boolean): {
  preferredMode: 'direct' | 'hls';
  videoAction: 'copy' | 'transcode';
  audioAction: 'copy' | 'transcode_eac3' | 'transcode_aac';
} {
  const appleContainer = probe.containerExt === '.mp4' || probe.containerExt === '.m4v' || probe.containerExt === '.mov';
  const appleVideo = probe.videoCodec === 'h264' || probe.videoCodec === 'hevc';
  const appleAudio = ['aac', 'ac3', 'eac3', 'alac', 'mp3', ''].includes(probe.audioCodec);

  const videoAction: 'copy' | 'transcode' = appleVideo || !probe.videoCodec ? 'copy' : 'transcode';
  const audioAction: 'copy' | 'transcode_eac3' | 'transcode_aac' = appleAudio
    ? 'copy'
    : probe.audioChannels >= 6
    ? 'transcode_eac3'
    : 'transcode_aac';

  // Use HLS fMP4 remux whenever MKV/non-MP4, non-Apple audio, or subtitles exist (gives native Apple TV subtitle picker!)
  const preferredMode: 'direct' | 'hls' =
    appleContainer && appleVideo && appleAudio && !hasSubtitles ? 'direct' : 'hls';

  return { preferredMode, videoAction, audioAction };
}

function destroySession(session: ActiveHlsSession): void {
  sessions.delete(session.key);
  if (session.proc && !session.exited) {
    try {
      session.proc.kill('SIGTERM');
    } catch {}
  }
  try {
    fs.rmSync(session.dir, { recursive: true, force: true });
  } catch {}
}

function ensureReaper(): void {
  if (reaperStarted) return;
  reaperStarted = true;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const s of Array.from(sessions.values())) {
      if (now - s.lastAccessAt > SESSION_IDLE_TTL_MS) {
        destroySession(s);
      }
    }
  }, 60_000);
  timer.unref?.();

  process.once('exit', () => {
    for (const s of Array.from(sessions.values())) {
      destroySession(s);
    }
  });
}

export function stopHlsSession(sessionKey: string): boolean {
  const s = sessions.get(sessionKey);
  if (!s) return false;
  destroySession(s);
  return true;
}

export function listActiveHlsSessions(): Array<{ key: string; itemId: string; startSec: number; ageSec: number; exited: boolean }> {
  const now = Date.now();
  return Array.from(sessions.values()).map((s) => ({
    key: s.key,
    itemId: s.itemId,
    startSec: s.startSec,
    ageSec: Math.round((now - s.startedAt) / 1000),
    exited: s.exited,
  }));
}

export async function ensureHlsRemuxSession(opts: {
  itemId: string;
  filePath: string;
  startSec?: number;
  audioStreamIndex?: number;
}): Promise<ActiveHlsSession> {
  ensureReaper();
  const probe = await probeMediaForTv(opts.filePath);
  const startSec = Math.max(0, Math.floor(opts.startSec ?? 0));
  const requestedAudio =
    typeof opts.audioStreamIndex === 'number' && Number.isInteger(opts.audioStreamIndex) && opts.audioStreamIndex >= 0
      ? opts.audioStreamIndex
      : probe.audioStreamIndex;
  const chosenTrack = probe.audioTracks?.find((t) => t.index === requestedAudio);
  const effectiveAudioIdx = chosenTrack ? chosenTrack.index : probe.audioStreamIndex;
  const effectiveProbe: TvProbeInfo = chosenTrack
    ? {
        ...probe,
        audioStreamIndex: effectiveAudioIdx,
        audioCodec: chosenTrack.codec || probe.audioCodec,
        audioChannels: chosenTrack.channels || probe.audioChannels,
      }
    : probe;

  const key = crypto
    .createHash('sha1')
    .update(`${opts.itemId}|${probe.mtimeMs}|${startSec}|${effectiveAudioIdx}`)
    .digest('hex')
    .slice(0, 16);

  const existing = sessions.get(key);
  if (existing && fs.existsSync(existing.dir)) {
    existing.lastAccessAt = Date.now();
    await existing.readyPromise;
    return existing;
  }

  // Cap concurrent remuxes to keep CPU/disk lean
  if (sessions.size >= MAX_CONCURRENT_SESSIONS) {
    const oldest = Array.from(sessions.values()).sort((a, b) => a.lastAccessAt - b.lastAccessAt)[0];
    if (oldest) destroySession(oldest);
  }

  const dir = path.join(HLS_ROOT, key);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const strat = decideTvPlaybackStrategy(effectiveProbe, true);
  const args: string[] = ['-hide_banner', '-loglevel', 'warning'];

  if (startSec > 0) {
    args.push('-ss', String(startSec));
  }
  args.push('-i', opts.filePath);
  args.push('-map', '0:v:0');
  args.push('-map', `0:a:${effectiveAudioIdx}?`);
  args.push('-sn');

  if (strat.videoAction === 'copy') {
    args.push('-c:v', 'copy');
    if (probe.videoCodec === 'hevc') {
      // Required so Apple TV AVPlayer decodes HEVC / HDR10 / Dolby Vision fMP4 segments natively!
      args.push('-tag:v', 'hvc1');
    }
  } else {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p', '-profile:v', 'high');
  }

  if (strat.audioAction === 'copy') {
    args.push('-c:a', 'copy');
  } else if (strat.audioAction === 'transcode_eac3') {
    args.push('-c:a', 'eac3', '-b:a', '640k', '-ac', '6');
  } else {
    args.push('-c:a', 'aac', '-b:a', '256k', '-ac', '2');
  }

  const playlistPath = path.join(dir, 'video.m3u8');

  args.push(
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_list_size',
    '0',
    '-hls_playlist_type',
    'event',
    '-hls_segment_type',
    'fmp4',
    '-hls_fmp4_init_filename',
    'init.mp4',
    '-hls_flags',
    'independent_segments+temp_file',
    '-hls_segment_filename',
    'seg_%05d.m4s',
    'video.m3u8'
  );

  const proc = spawn(getFfmpegBinary(), args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const now = Date.now();
  const session: ActiveHlsSession = {
    key,
    itemId: opts.itemId,
    dir,
    startSec,
    proc,
    startedAt: now,
    lastAccessAt: now,
    exited: false,
    exitCode: null,
    errorLog: '',
    readyPromise: Promise.resolve(),
  };

  proc.stderr?.on('data', (chunk) => {
    if (session.errorLog.length < 4000) {
      session.errorLog += chunk.toString('utf8');
    }
  });
  proc.on('exit', (code) => {
    session.exited = true;
    session.exitCode = code;
  });
  // ENOENT/EACCES on the ffmpeg binary arrives as 'error' (no 'exit'); without a listener it would crash the daemon.
  proc.on('error', (err) => {
    session.exited = true;
    session.exitCode = session.exitCode ?? -1;
    if (session.errorLog.length < 4000) session.errorLog += `spawn failed: ${err?.message || err}
`;
  });

  session.readyPromise = new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 14_000;
    const poll = () => {
      if (fs.existsSync(playlistPath) && fs.existsSync(path.join(dir, 'init.mp4'))) {
        try {
          const txt = fs.readFileSync(playlistPath, 'utf8');
          if (txt.includes('#EXTINF:')) {
            resolve();
            return;
          }
        } catch {}
      }
      if (session.exited && session.exitCode !== 0) {
        reject(new Error(`FFmpeg HLS remux failed (code ${session.exitCode}): ${session.errorLog.slice(0, 300)}`));
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error('Timed out waiting for FFmpeg HLS remux to produce initial segment'));
        return;
      }
      setTimeout(poll, 160);
    };
    poll();
  });

  sessions.set(key, session);
  try {
    await session.readyPromise;
    return session;
  } catch (err) {
    destroySession(session);
    throw err;
  }
}

export function getHlsAssetPath(sessionKey: string, fileName: string): string | null {
  if (!/^[a-f0-9]{16}$/.test(sessionKey)) return null;
  if (!/^(init\.mp4|seg_\d{5}\.m4s|video\.m3u8)$/.test(fileName)) return null;
  const session = sessions.get(sessionKey);
  if (!session) return null;
  session.lastAccessAt = Date.now();
  const full = path.join(session.dir, fileName);
  if (!fs.existsSync(full)) return null;
  return full;
}

export async function renderSubtitleWebVtt(track: TvSubtitleTrack, filePath: string, offsetSec = 0): Promise<string> {
  if (track.kind === 'sidecar' && track.filePath && fs.existsSync(track.filePath)) {
    const raw = fs.readFileSync(track.filePath, 'utf8');
    if (path.extname(track.filePath).toLowerCase() === '.vtt' && offsetSec <= 0) {
      return raw.startsWith('WEBVTT') ? raw : `WEBVTT\n\n${raw}`;
    }
    return srtToWebVtt(raw, offsetSec);
  }
  if (track.kind === 'embedded' && typeof track.streamIndex === 'number') {
    const args: string[] = ['-hide_banner', '-loglevel', 'error'];
    if (offsetSec > 0) args.push('-ss', String(Math.floor(offsetSec)));
    args.push('-i', filePath, '-map', `0:${track.streamIndex}`, '-f', 'webvtt', 'pipe:1');
    const { stdout } = await execFileAsync(getFfmpegBinary(), args, {
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout.startsWith('WEBVTT') ? stdout : `WEBVTT\n\n${stdout}`;
  }
  return 'WEBVTT\n\n';
}
