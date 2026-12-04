import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import dgram from 'dgram';
import type { Request } from 'express';
import net from 'net';
import os from 'os';
import { getDb } from './db.js';
import { getPeerTvLanUrl } from './peerMesh.js';
import { getPeerToken, getVault } from './vault.js';

export interface TvDeviceRecord {
  id: string;
  name: string;
  model: string;
  pairedAt: number;
  lastSeenAt: number;
  remoteIp: string;
}

export interface TvHubDescriptor {
  role: 'primary' | 'failover';
  nodeName: string;
  label: string;
  os: string;
  lanUrl: string | null;
  tailscaleUrl: string | null;
}

interface PendingPin {
  pin: string;
  createdAt: number;
  expiresAt: number;
  failedAttempts: number;
}

const PIN_TTL_MS = 5 * 60_000;
const MAX_PIN_ATTEMPTS = 5;

let tvTablesReady = false;
let pendingPin: PendingPin | null = null;
let discoverySocket: dgram.Socket | null = null;
let bonjourChild: ChildProcess | null = null;
let activeTvLanPort: number | null = null;

export function getTvLanPort(): number {
  const raw = Number(process.env.MEDIAHUB_TV_PORT ?? 3101);
  return Number.isInteger(raw) && raw >= 1024 && raw <= 65535 ? raw : 3101;
}

export function getTvDiscoveryPort(): number {
  const raw = Number(process.env.MEDIAHUB_TV_DISCOVERY_PORT ?? 3102);
  return Number.isInteger(raw) && raw >= 1024 && raw <= 65535 ? raw : 3102;
}

export function getActiveTvLanPort(): number | null {
  return activeTvLanPort;
}

export function ensureTvTables(): void {
  if (tvTablesReady) return;
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS tv_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      model TEXT DEFAULT '',
      token_hash TEXT UNIQUE NOT NULL,
      paired_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      remote_ip TEXT DEFAULT ''
    );
  `);
  tvTablesReady = true;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function normalizeRemoteIp(rawIp: string | undefined | null): string {
  let ip = String(rawIp || '').trim();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const pct = ip.indexOf('%');
  if (pct > 0) ip = ip.slice(0, pct);
  return ip;
}

/**
 * Strictly restricts LAN TV endpoints to private RFC 1918 LANs, Tailscale CGNAT (100.64/10),
 * or loopback — rejecting any public internet address.
 */
export function isPrivateLanOrTailnetIp(rawIp: string | undefined | null): boolean {
  const ip = normalizeRemoteIp(rawIp);
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1') return true;
  const kind = net.isIP(ip);
  if (kind === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    if (a === 127) return true; // Loopback
    if (a === 10) return true; // RFC 1918 10/8
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 172.16/12
    if (a === 192 && b === 168) return true; // RFC 1918 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64/10
    if (a === 169 && b === 254) return true; // Link-local
    return false;
  }
  if (kind === 6) {
    const low = ip.toLowerCase();
    return low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80:');
  }
  return false;
}

export function isPrivateLanHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end > 0) host = host.slice(1, end);
  } else {
    const colon = host.lastIndexOf(':');
    if (colon > 0) host = host.slice(0, colon);
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.home.arpa') || host.endsWith('.ts.net')) return true;
  return isPrivateLanOrTailnetIp(host);
}

/**
 * Returns local RFC 1918 IPv4 addresses sorted with primary home Wi-Fi/Ethernet LAN first
 * (excluding virtual/Tailscale/Docker/WSL/APIPA interfaces).
 */
export function getLocalLanIpv4s(): string[] {
  const ifaces = os.networkInterfaces();
  const scored: Array<{ ip: string; score: number }> = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    const lowName = name.toLowerCase();
    if (/tailscale|utun|docker|vethernet|wsl|loopback|vmware|virtualbox|hamachi|zerotier/i.test(lowName)) {
      continue;
    }
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      if (ip.startsWith('169.254.') || ip.startsWith('100.')) continue;
      if (!isPrivateLanOrTailnetIp(ip)) continue;
      let score = 10;
      if (ip.startsWith('192.168.')) score += 40;
      else if (ip.startsWith('10.')) score += 25;
      if (/wi-fi|wifi|wlan|en0|eth0|enp|eno|ethernet/i.test(lowName)) score += 30;
      scored.push({ ip, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return Array.from(new Set(scored.map((x) => x.ip)));
}

export function getSelfTailscaleUrl(): string | null {
  const vault = getVault();
  // Infer tailnet domain from configured peers if available (e.g. https://<nodeName>.<tailnet>.ts.net:8446)
  for (const p of vault.peers) {
    try {
      const u = new URL(p.url);
      const parts = u.hostname.split('.');
      if (parts.length >= 4 && u.hostname.endsWith('.ts.net')) {
        const suffix = parts.slice(1).join('.');
        const portPart = u.port ? `:${u.port}` : '';
        return `${u.protocol}//${vault.nodeName}.${suffix}${portPart}`;
      }
    } catch {
      // skip
    }
  }
  return null;
}

export function buildTvHubDescriptors(): TvHubDescriptor[] {
  const vault = getVault();
  const tvPort = getActiveTvLanPort() ?? getTvLanPort();
  const lanIps = getLocalLanIpv4s();
  const selfLanUrl = lanIps[0] ? `http://${lanIps[0]}:${tvPort}` : null;
  const selfTsUrl = getSelfTailscaleUrl();

  const selfHub: TvHubDescriptor = {
    role: 'primary',
    nodeName: vault.nodeName,
    label: vault.nodeLabel,
    os: process.platform,
    lanUrl: selfLanUrl,
    tailscaleUrl: selfTsUrl,
  };

  const peerHubs: TvHubDescriptor[] = vault.peers.map((p) => ({
    role: 'failover',
    nodeName: p.name,
    label: p.label,
    os: 'peer',
    lanUrl: getPeerTvLanUrl(p.name),
    tailscaleUrl: p.url,
  }));

  return [selfHub, ...peerHubs];
}

export function extractTvRequestToken(req: Request): string {
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  // Allow query token ONLY on GET/HEAD media/HLS/thumb/subtitle fetches where AVPlayer/AsyncImage cannot always attach headers
  if (req.method === 'GET' || req.method === 'HEAD') {
    const qTok = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    if (qTok && /^\/api\/hub\/(tv\/hls\/|tv\/stream\/|file\/|sub\/|thumb\/)/.test(req.path)) {
      return qTok;
    }
  }
  return '';
}

export function hasValidTvBearerToken(req: Request): boolean {
  const tok = extractTvRequestToken(req);
  if (!tok || tok.length < 16) return false;

  // 1. Accept shared Peer-Mesh Bearer token (enables seamless dual-hub Primary <-> Failover routing!)
  const peerTok = getPeerToken();
  if (peerTok && timingSafeEqualStr(tok, peerTok)) {
    return true;
  }

  // 2. Accept any paired TV device token stored (hashed) in SQLite tv_devices
  ensureTvTables();
  const h = hashToken(tok);
  const db = getDb();
  const row = db.prepare(`SELECT id FROM tv_devices WHERE token_hash = ?`).get(h) as { id: string } | undefined;
  if (row) {
    try {
      db.prepare(`UPDATE tv_devices SET last_seen_at = ?, remote_ip = ? WHERE id = ?`).run(
        Date.now(),
        normalizeRemoteIp(req.socket?.remoteAddress),
        row.id
      );
    } catch {
      // non-fatal
    }
    return true;
  }
  return false;
}

export function listPairedTvDevices(): TvDeviceRecord[] {
  ensureTvTables();
  const rows = getDb()
    .prepare(`SELECT id, name, model, paired_at, last_seen_at, remote_ip FROM tv_devices ORDER BY last_seen_at DESC`)
    .all() as Array<{
    id: string;
    name: string;
    model: string;
    paired_at: number;
    last_seen_at: number;
    remote_ip: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    model: r.model || '',
    pairedAt: r.paired_at,
    lastSeenAt: r.last_seen_at,
    remoteIp: r.remote_ip || '',
  }));
}

export function revokeTvDevice(id: string): boolean {
  ensureTvTables();
  const info = getDb().prepare(`DELETE FROM tv_devices WHERE id = ?`).run(id);
  return Number(info.changes ?? 0) > 0;
}

export function getActivePairingPin(): { pin: string; expiresAt: number } | null {
  if (!pendingPin) return null;
  if (Date.now() > pendingPin.expiresAt || pendingPin.failedAttempts >= MAX_PIN_ATTEMPTS) {
    pendingPin = null;
    return null;
  }
  return { pin: pendingPin.pin, expiresAt: pendingPin.expiresAt };
}

export function startTvPairing(): {
  pin: string;
  expiresAt: number;
  tvPort: number;
  lanUrls: string[];
  tailscaleUrl: string | null;
  nodeName: string;
  nodeLabel: string;
} {
  ensureTvTables();
  const pin = String(crypto.randomInt(100000, 1000000));
  const now = Date.now();
  pendingPin = {
    pin,
    createdAt: now,
    expiresAt: now + PIN_TTL_MS,
    failedAttempts: 0,
  };
  const tvPort = getActiveTvLanPort() ?? getTvLanPort();
  const lanUrls = getLocalLanIpv4s().map((ip) => `http://${ip}:${tvPort}`);
  const vault = getVault();
  return {
    pin,
    expiresAt: pendingPin.expiresAt,
    tvPort,
    lanUrls,
    tailscaleUrl: getSelfTailscaleUrl(),
    nodeName: vault.nodeName,
    nodeLabel: vault.nodeLabel,
  };
}

export function claimTvPairing(opts: {
  pin: string;
  deviceName?: string;
  model?: string;
  remoteIp?: string;
}):
  | {
      ok: true;
      deviceId: string;
      token: string;
      peerToken: string | null;
      hubs: TvHubDescriptor[];
      nodeName: string;
      nodeLabel: string;
    }
  | { ok: false; status: number; error: string } {
  ensureTvTables();
  if (!pendingPin || Date.now() > pendingPin.expiresAt) {
    pendingPin = null;
    return { ok: false, status: 400, error: 'No active pairing PIN — generate a new 6-digit PIN in MediaHub on your Mac or PC.' };
  }
  if (pendingPin.failedAttempts >= MAX_PIN_ATTEMPTS) {
    pendingPin = null;
    return { ok: false, status: 429, error: 'Too many invalid PIN attempts — generate a fresh PIN in MediaHub.' };
  }
  const submitted = String(opts.pin || '').replace(/\D+/g, '');
  if (submitted.length !== 6 || !timingSafeEqualStr(submitted, pendingPin.pin)) {
    pendingPin.failedAttempts += 1;
    if (pendingPin.failedAttempts >= MAX_PIN_ATTEMPTS) {
      pendingPin = null;
    }
    return { ok: false, status: 403, error: 'Incorrect 6-digit pairing PIN.' };
  }

  // Consume PIN immediately on success (single-use)
  pendingPin = null;

  const deviceId = `tv_${crypto.randomBytes(6).toString('hex')}`;
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const cleanName = String(opts.deviceName || 'Apple TV').trim().slice(0, 80) || 'Apple TV';
  const cleanModel = String(opts.model || 'AppleTV').trim().slice(0, 60);
  const cleanIp = normalizeRemoteIp(opts.remoteIp);

  getDb()
    .prepare(
      `INSERT INTO tv_devices (id, name, model, token_hash, paired_at, last_seen_at, remote_ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(deviceId, cleanName, cleanModel, hashToken(token), now, now, cleanIp);

  const vault = getVault();
  const peerTok = getPeerToken();
  return {
    ok: true,
    deviceId,
    token,
    peerToken: peerTok || null,
    hubs: buildTvHubDescriptors(),
    nodeName: vault.nodeName,
    nodeLabel: vault.nodeLabel,
  };
}

/**
 * Starts the zero-dependency LAN UDP auto-discovery responder (:3102) + macOS Bonjour (_mediahub._tcp)
 * advertisement so Apple TV finds Legion & MacBook automatically on the home Wi-Fi with zero IP typing.
 */
export function startTvDiscoveryBeacon(tvPort: number): void {
  activeTvLanPort = tvPort;
  const discPort = getTvDiscoveryPort();

  if (!discoverySocket) {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', () => {
        // Non-fatal if port busy
      });
      sock.on('message', (msg, rinfo) => {
        if (!isPrivateLanOrTailnetIp(rinfo.address)) return;
        const txt = msg.toString('utf8').trim();
        if (!txt.startsWith('MEDIAHUB_DISCOVER')) return;
        const vault = getVault();
        const lanIps = getLocalLanIpv4s();
        const lanUrl = lanIps[0] ? `http://${lanIps[0]}:${tvPort}` : null;
        const payload = JSON.stringify({
          service: 'mediahub-tv',
          nodeName: vault.nodeName,
          nodeLabel: vault.nodeLabel,
          os: process.platform,
          tvPort,
          lanUrl,
          tailscaleUrl: getSelfTailscaleUrl(),
          pairingActive: Boolean(getActivePairingPin()),
        });
        const buf = Buffer.from(payload, 'utf8');
        sock.send(buf, 0, buf.length, rinfo.port, rinfo.address, () => {});
      });
      sock.bind(discPort, '0.0.0.0', () => {
        try {
          sock.setBroadcast(true);
        } catch {}
      });
      sock.unref?.();
      discoverySocket = sock;
    } catch {
      // non-fatal
    }
  }

  // On macOS, also advertise _mediahub._tcp via native dns-sd for Apple TV Bonjour NWBrowser
  if (process.platform === 'darwin' && !bonjourChild) {
    try {
      const vault = getVault();
      const child = spawn(
        'dns-sd',
        [
          '-R',
          `MediaHub (${vault.nodeLabel})`,
          '_mediahub._tcp',
          'local',
          String(tvPort),
          `node=${vault.nodeName}`,
          `label=${vault.nodeLabel}`,
          'path=/api/hub/tv',
        ],
        { stdio: 'ignore', detached: false }
      );
      child.on('error', () => {});
      child.unref?.();
      bonjourChild = child;
    } catch {
      // non-fatal
    }
  }
}

export function stopTvDiscoveryBeacon(): void {
  if (discoverySocket) {
    try {
      discoverySocket.close();
    } catch {}
    discoverySocket = null;
  }
  if (bonjourChild) {
    try {
      bonjourChild.kill();
    } catch {}
    bonjourChild = null;
  }
}
