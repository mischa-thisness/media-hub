import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import dgram from 'dgram';
import net from 'net';
import os from 'os';
import {
  adoptRawTokenHash,
  issueAccessToken,
  listAccessTokens,
  revokeAccessToken,
  TV_TOKEN_SCOPES,
} from './accessTokens.js';
import { getDb } from './db.js';
import { getPeerTvLanUrl } from './peerMesh.js';
import { getVault } from './vault.js';

// ============================================================
// Apple TV pairing (SEC-3)
//
// A successful PIN claim issues the TV its OWN scoped access token in the same store as every other
// device token (accessTokens.ts, secrets.json `accessTokens`, hash only): TV_TOKEN_SCOPES, origin
// `tv-pairing`. The hub's shared legacy peerToken is never handed out. The `tv_devices` table keeps only
// display metadata (name, model, last seen); device id `tv_<token id>`. TVs paired before this change
// (raw 64-hex tokens hashed in tv_devices) are moved into the token store once at startup, so they keep
// working without re-pairing and can then be listed, exported and revoked with `npm run tokens`.
// ============================================================

export interface TvDeviceRecord {
  id: string;
  /** Id of the device's access token (`npm run tokens -- revoke <tokenId>` also unpairs it). */
  tokenId: string;
  name: string;
  model: string;
  pairedAt: number;
  lastSeenAt: number;
  remoteIp: string;
}

/** tv_devices.token_hash value once the credential lives in the access-token store. */
const MOVED_PREFIX = 'moved:';
const LAST_SEEN_WRITE_MS = 60_000;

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
let legacyTvTokensMigrated = false;
const lastSeenWrites = new Map<string, number>();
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
  migrateLegacyTvTokens();
}

/**
 * Upgrade path for TVs paired before tokens moved into the access-token store: their 64-hex token's SHA-256
 * is copied into secrets.json `accessTokens` (format `raw`, TV scopes) under the device's own id, and the
 * table keeps only a marker. Runs once per process; a failed write is retried on the next start.
 */
function migrateLegacyTvTokens(): void {
  if (legacyTvTokensMigrated) return;
  legacyTvTokensMigrated = true;
  const db = getDb();
  const rows = db
    .prepare(`SELECT id, name, token_hash, paired_at FROM tv_devices WHERE token_hash NOT LIKE '${MOVED_PREFIX}%'`)
    .all() as Array<{ id: string; name: string; token_hash: string; paired_at: number }>;
  for (const row of rows) {
    const m = /^tv_([0-9a-f]{12})$/.exec(String(row.id));
    const hash = String(row.token_hash || '').toLowerCase();
    if (!m || !/^[0-9a-f]{64}$/.test(hash)) continue;
    try {
      adoptRawTokenHash({
        id: m[1],
        name: `Apple TV: ${String(row.name || 'Apple TV').slice(0, 50)}`,
        sha256Hex: hash,
        scopes: TV_TOKEN_SCOPES,
        origin: 'tv-pairing',
        createdAt: Number(row.paired_at) || Date.now(),
      });
      db.prepare(`UPDATE tv_devices SET token_hash = ? WHERE id = ?`).run(`${MOVED_PREFIX}${m[1]}`, row.id);
    } catch (e: any) {
      legacyTvTokensMigrated = false;
      console.warn(`[MediaHub] Could not move paired Apple TV ${row.id} into the access-token store: ${e?.message || e}`);
    }
  }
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
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.ts.net')) return true;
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
      if (/wi-fi|wifi|wlan|en0|ethernet/i.test(lowName)) score += 30;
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

/**
 * Records that a paired TV's token was used (shown in the desktop TV panel). Throttled to one write per
 * device per minute so HLS segment fetches do not turn into database writes.
 */
export function noteTvDeviceSeen(tokenId: string, rawIp: string | undefined | null): void {
  const now = Date.now();
  const prev = lastSeenWrites.get(tokenId) ?? 0;
  if (now - prev < LAST_SEEN_WRITE_MS) return;
  lastSeenWrites.set(tokenId, now);
  try {
    ensureTvTables();
    getDb()
      .prepare(`UPDATE tv_devices SET last_seen_at = ?, remote_ip = ? WHERE id = ?`)
      .run(now, normalizeRemoteIp(rawIp), `tv_${tokenId}`);
  } catch {
    // non-fatal
  }
}

/**
 * Paired Apple TVs: every enabled access token issued by the PIN flow (including one imported from another
 * hub with `npm run tokens -- import`), with name / model / last-seen metadata where this hub has it.
 */
export function listPairedTvDevices(): TvDeviceRecord[] {
  ensureTvTables();
  const rows = getDb()
    .prepare(`SELECT id, name, model, paired_at, last_seen_at, remote_ip FROM tv_devices`)
    .all() as Array<{
    id: string;
    name: string;
    model: string;
    paired_at: number;
    last_seen_at: number;
    remote_ip: string;
  }>;
  const meta = new Map(rows.map((r) => [r.id, r]));
  return listAccessTokens()
    .filter((t) => t.origin === 'tv-pairing' && !t.disabled && t.scopes.length > 0)
    .map((t) => {
      const r = meta.get(`tv_${t.id}`);
      return {
        id: `tv_${t.id}`,
        tokenId: t.id,
        name: r?.name || t.name,
        model: r?.model || '',
        pairedAt: r?.paired_at ?? t.createdAt,
        lastSeenAt: r?.last_seen_at ?? t.createdAt,
        remoteIp: r?.remote_ip || '',
      };
    })
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

/** Unpairs a TV: revokes its access token and drops its metadata. Never touches tokens not issued to a TV. */
export function revokeTvDevice(id: string): boolean {
  ensureTvTables();
  const clean = String(id || '').trim().toLowerCase();
  const tokenId = clean.startsWith('tv_') ? clean.slice(3) : clean;
  if (!/^[0-9a-f]{12}$/.test(tokenId)) return false;
  let removed = false;
  const tok = listAccessTokens().find((t) => t.id === tokenId);
  if (tok && tok.origin === 'tv-pairing') {
    revokeAccessToken(tokenId);
    removed = true;
  }
  const info = getDb().prepare(`DELETE FROM tv_devices WHERE id = ?`).run(`tv_${tokenId}`);
  lastSeenWrites.delete(tokenId);
  return removed || Number(info.changes ?? 0) > 0;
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
      tokenId: string;
      token: string;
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

  const now = Date.now();
  const cleanName = String(opts.deviceName || 'Apple TV').trim().slice(0, 80) || 'Apple TV';
  const cleanModel = String(opts.model || 'AppleTV').trim().slice(0, 60);
  const cleanIp = normalizeRemoteIp(opts.remoteIp);

  // The TV's own scoped token (never the hub's shared peerToken). Names must be unique in the store.
  let issued: ReturnType<typeof issueAccessToken> | null = null;
  for (let attempt = 0; attempt < 5 && !issued; attempt++) {
    try {
      issued = issueAccessToken({
        name: `Apple TV: ${cleanName.slice(0, 50)} (${crypto.randomBytes(3).toString('hex')})`,
        kind: 'device',
        scopes: TV_TOKEN_SCOPES,
        origin: 'tv-pairing',
      });
    } catch (e: any) {
      if (!/already exists/.test(String(e?.message))) {
        return { ok: false, status: 500, error: `Could not issue a token for this Apple TV: ${e?.message || e}` };
      }
    }
  }
  if (!issued) return { ok: false, status: 500, error: 'Could not issue a token for this Apple TV.' };
  const tokenId = issued.record.id;
  const deviceId = `tv_${tokenId}`;

  getDb()
    .prepare(
      `INSERT OR REPLACE INTO tv_devices (id, name, model, token_hash, paired_at, last_seen_at, remote_ip)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(deviceId, cleanName, cleanModel, `${MOVED_PREFIX}${tokenId}`, now, now, cleanIp);

  const vault = getVault();
  return {
    ok: true,
    deviceId,
    tokenId,
    token: issued.token,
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
