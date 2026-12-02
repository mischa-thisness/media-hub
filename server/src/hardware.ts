import { execFile } from 'child_process';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { promisify } from 'util';
import { getMediaById, getSetting } from './db.js';
import { getSonosConfigCandidates, resolveAdb } from './platform.js';

const execFileAsync = promisify(execFile);

function getSonosConfig(): { ip: string; fallbackIps: string[]; room: string; model: string } | null {
  for (const cfgPath of getSonosConfigCandidates()) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (!raw?.beam_ip) continue;
      const primary = String(raw.beam_ip).trim();
      const extraIps: string[] = Array.isArray(raw.fallback_ips)
        ? raw.fallback_ips.map((x: unknown) => String(x).trim()).filter((ip: string) => Boolean(ip) && ip !== primary)
        : [];
      return {
        ip: primary,
        fallbackIps: [primary, ...extraIps],
        room: String(raw.beam_room || 'Sonos Beam'),
        model: String(raw.beam_model || 'Sonos Beam Gen 2'),
      };
    } catch {
      // try next candidate
    }
  }
  return null;
}

function sonosSoapRequest(ip: string, action: string, body: string, timeoutMs = 2500): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: ip,
        port: 1400,
        path: '/MediaRenderer/RenderingControl/Control',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPACTION: `"urn:schemas-upnp-org:service:RenderingControl:1#${action}"`,
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
      },
      (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve(out);
          else reject(new Error(`Sonos HTTP ${res.statusCode}`));
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Sonos timeout'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function sonosSetEq(ip: string, eqType: 'NightMode' | 'DialogLevel', enabled: boolean): Promise<boolean> {
  const val = enabled ? 1 : 0;
  const soap = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:SetEQ xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><EQType>${eqType}</EQType><DesiredValue>${val}</DesiredValue></u:SetEQ></s:Body></s:Envelope>`;
  try {
    await sonosSoapRequest(ip, 'SetEQ', soap, 3500);
    return true;
  } catch {
    return false;
  }
}

async function sonosGetEq(ip: string, eqType: 'NightMode' | 'DialogLevel'): Promise<boolean | null> {
  try {
    const soap = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:GetEQ xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><EQType>${eqType}</EQType></u:GetEQ></s:Body></s:Envelope>`;
    const xml = await sonosSoapRequest(ip, 'GetEQ', soap, 2000);
    const m = xml.match(/<CurrentValue>(\d)<\/CurrentValue>/i);
    return m ? m[1] === '1' : null;
  } catch {
    return null;
  }
}

async function resolveActiveSonosIp(ips: string[]): Promise<string | null> {
  for (const ip of ips) {
    const v = await sonosGetEq(ip, 'NightMode');
    if (v !== null) return ip;
  }
  return null;
}

export async function applySonosCinemaMode(opts: { nightMode: boolean; speechEnhancement: boolean; onlyIfAfter10pm?: boolean }) {
  const cfg = getSonosConfig();
  if (!cfg) return { ok: false, reason: 'Sonos Beam config not found' };
  if (opts.onlyIfAfter10pm) {
    if (getSetting('cinema_mode_sonos', 'true') !== 'true') {
      return { ok: true, skipped: true, reason: 'Auto Sonos Cinema Mode disabled' };
    }
    const hr = new Date().getHours();
    if (hr >= 6 && hr < 22) {
      return { ok: true, skipped: true, reason: 'Daytime (auto Night Mode activates 10 PM – 6 AM)' };
    }
  }
  try {
    const activeIp = (await resolveActiveSonosIp(cfg.fallbackIps)) ?? cfg.ip;
    const [nm, dl] = await Promise.all([
      sonosSetEq(activeIp, 'NightMode', opts.nightMode),
      sonosSetEq(activeIp, 'DialogLevel', opts.speechEnhancement),
    ]);
    return { ok: nm || dl, ip: activeIp, room: cfg.room, nightMode: opts.nightMode, speechEnhancement: opts.speechEnhancement };
  } catch (err: any) {
    return { ok: false, reason: err?.message || 'Sonos Beam unreachable on LAN' };
  }
}

export async function getPixelAdbDevice(): Promise<{ connected: boolean; serial: string | null; model: string | null }> {
  const adbBin = resolveAdb();
  if (!adbBin) return { connected: false, serial: null, model: null };
  try {
    const { stdout } = await execFileAsync(adbBin, ['devices', '-l'], { timeout: 3500, windowsHide: true });
    const lines = stdout.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean);
    const dev = lines.find((l) => /\bdevice\b/.test(l) && !l.includes('offline'));
    if (!dev) return { connected: false, serial: null, model: null };
    const serial = dev.split(/\s+/)[0];
    const model = dev.match(/model:([^\s]+)/)?.[1]?.replace(/_/g, ' ') || 'Android Device';
    return { connected: true, serial, model };
  } catch {
    return { connected: false, serial: null, model: null };
  }
}

export async function getHardwareStatus() {
  const sonosCfg = getSonosConfig();
  const activeIp = sonosCfg ? await resolveActiveSonosIp(sonosCfg.fallbackIps) : null;
  const [nightMode, speechEnhancement, pixel] = await Promise.all([
    activeIp ? sonosGetEq(activeIp, 'NightMode') : Promise.resolve(null),
    activeIp ? sonosGetEq(activeIp, 'DialogLevel') : Promise.resolve(null),
    getPixelAdbDevice(),
  ]);
  return {
    sonos: {
      configured: Boolean(sonosCfg),
      online: Boolean(activeIp),
      ip: activeIp ?? sonosCfg?.ip ?? null,
      model: sonosCfg?.model ?? 'Sonos Beam Gen 2',
      nightMode: Boolean(nightMode),
      speechEnhancement: Boolean(speechEnhancement),
      autoCinemaAfter10pm: getSetting('cinema_mode_sonos', 'true') === 'true',
    },
    pixel,
  };
}

export async function pushItemToPixel(itemId: string): Promise<{ ok: boolean; remotePath: string; device: string; message: string }> {
  const item = getMediaById(itemId);
  if (!item || !item.filePath || !fs.existsSync(item.filePath)) {
    throw new Error('Local media file not found on disk');
  }
  const adbBin = resolveAdb();
  const pixel = await getPixelAdbDevice();
  if (!adbBin || !pixel.connected || !pixel.serial) {
    throw new Error('Android/Pixel device is not connected over USB or Tailscale ADB');
  }

  const remoteDir =
    item.category === 'ebook'
      ? '/sdcard/Books/MediaHub'
      : item.category === 'audiobook'
      ? '/sdcard/Audiobooks/MediaHub'
      : item.category === 'music_track'
      ? '/sdcard/Music/MediaHub'
      : '/sdcard/Movies/MediaHub';

  const fileName = path.basename(item.filePath);
  const remotePath = `${remoteDir}/${fileName}`;
  await execFileAsync(adbBin, ['-s', pixel.serial, 'shell', 'mkdir', '-p', remoteDir], { timeout: 10000, windowsHide: true });
  await execFileAsync(adbBin, ['-s', pixel.serial, 'push', item.filePath, remotePath], { timeout: 600_000, windowsHide: true });

  // Also push any matching English sidecar .srt if present!
  const sub = item.subtitles?.[0]?.path;
  if (sub && fs.existsSync(sub)) {
    await execFileAsync(adbBin, ['-s', pixel.serial, 'push', sub, `${remoteDir}/${path.basename(sub)}`], {
      timeout: 30_000,
      windowsHide: true,
    }).catch(() => {});
  }

  return {
    ok: true,
    remotePath,
    device: pixel.model || 'Android Device',
    message: `Synced "${item.title}" to ${pixel.model} (${remoteDir})`,
  };
}
