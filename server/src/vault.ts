import fs from 'fs';
import path from 'path';
import os from 'os';
import { getProwlarrConfigCandidates, MEDIAHUB_DIR } from './platform.js';

export { MEDIAHUB_DIR };
export const THUMBS_DIR = path.join(MEDIAHUB_DIR, 'thumbs');

fs.mkdirSync(THUMBS_DIR, { recursive: true });

function readProwlarrApiKey(): string {
  for (const cfgPath of getProwlarrConfigCandidates()) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const xml = fs.readFileSync(cfgPath, 'utf8');
      const key = xml.match(/<ApiKey>([^<]+)<\/ApiKey>/)?.[1]?.trim();
      if (key) return key;
    } catch {
      // try next candidate
    }
  }
  return '';
}

const reportedJsonErrors = new Set<string>();

/**
 * Reads a JSON config file. A leading UTF-8 BOM (written by Windows PowerShell 5.1 `Set-Content -Encoding UTF8`
 * and kept by many editors) is ignored. A missing file returns null quietly; a file that exists but does not
 * parse also returns null, with one warning per file and message so a broken secrets.json is not silent (COR-13).
 */
export function readJson<T = Record<string, any>>(filePath: string): T | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err: any) {
    if (err?.code !== 'ENOENT') warnJsonOnce(filePath, `could not be read (${err?.code || err?.message || err})`);
    return null;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as T;
  } catch (err: any) {
    warnJsonOnce(filePath, `is not valid JSON and is ignored (${err?.message || err})`);
    return null;
  }
}

function warnJsonOnce(filePath: string, what: string): void {
  const key = `${filePath}\n${what}`;
  if (reportedJsonErrors.has(key)) return;
  reportedJsonErrors.add(key);
  console.warn(`[MediaHub] ${filePath} ${what}`);
}

export interface PeerNodeConfig {
  name: string;
  label: string;
  url: string;
  /** Token THIS hub presents to that peer (issued by the peer; plain text because it must be sent). */
  token?: string;
  /**
   * Opt-in: apply removal tombstones pulled from this peer without asking. Default false, which queues
   * them for approval in the Ops Center (SEC-3).
   */
  autoApplyRemovals?: boolean;
}

export interface VaultSecrets {
  /** TMDB v3 API key (legacy). Only sent as ?api_key= when no read access token is configured. */
  tmdbApiKey: string;
  /** TMDB API Read Access Token (v4 bearer). Preferred: sent in the Authorization header, never in a URL (SEC-21). */
  tmdbReadAccessToken: string;
  prowlarrKey: string;
  agentRemoteToken: string;
  /**
   * SHA-256 (lowercase hex) of the agent bearer token, as an alternative to storing `agentRemoteToken` itself:
   * the token is only ever compared inbound, so secrets.json need not hold it (SEC-21).
   */
  agentRemoteTokenSha256: string;
  peerToken: string;
  nodeName: string;
  nodeLabel: string;
  peers: PeerNodeConfig[];
  transmissionRpcUrl: string;
  /** Transmission RPC auth (rpc-authentication-required). Empty username = no Authorization header. */
  transmissionRpcUsername: string;
  transmissionRpcPassword: string;
  /**
   * Metacritic backend API key (METACRITIC_API_KEY or `metacriticApiKey`). Empty = Metacritic lists and
   * Metascore lookups are off. Never stored in a URL: it is added to the request only at fetch time (SEC-15).
   */
  metacriticApiKey: string;
}

let cachedVault: VaultSecrets | null = null;

export function resetVaultCache(): void {
  cachedVault = null;
}

function parsePeersEnv(): PeerNodeConfig[] {
  const raw = (process.env.MEDIAHUB_PEERS || '').trim();
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) {
      return arr
        .filter((p) => p && typeof p.url === 'string' && p.url.trim())
        .map((p) => ({
          name: String(p.name || new URL(p.url).hostname.split('.')[0]),
          label: String(p.label || p.name || new URL(p.url).hostname.split('.')[0]),
          url: String(p.url).replace(/\/+$/, ''),
          token: typeof p.token === 'string' ? p.token.trim() : undefined,
        }));
    }
  } catch {
    // Support simple comma-separated URLs or name=url entries
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        try {
          const eq = entry.indexOf('=');
          const name = eq > 0 ? entry.slice(0, eq).trim() : '';
          const url = (eq > 0 ? entry.slice(eq + 1) : entry).trim().replace(/\/+$/, '');
          const parsed = new URL(url);
          const fallbackName = parsed.hostname.split('.')[0];
          return [{ name: name || fallbackName, label: name || fallbackName, url }];
        } catch {
          return [];
        }
      });
  }
  return [];
}

export function getVault(): VaultSecrets {
  if (cachedVault) return cachedVault;
  const secrets =
    readJson<{
      tmdbApiKey?: string;
      tmdbReadAccessToken?: string;
      prowlarrApiKey?: string;
      agentRemoteToken?: string;
      agent_remote_token?: string;
      agentRemoteTokenSha256?: string;
      peerToken?: string;
      nodeName?: string;
      nodeLabel?: string;
      peers?: PeerNodeConfig[];
      transmissionRpcUrl?: string;
      transmissionRpcUsername?: string;
      transmissionRpcPassword?: string;
      metacriticApiKey?: string;
    }>(path.join(MEDIAHUB_DIR, 'secrets.json')) ?? {};

  const envPeers = parsePeersEnv();
  const rawPeers = envPeers.length > 0 ? envPeers : Array.isArray(secrets.peers) ? secrets.peers : [];
  const peers: PeerNodeConfig[] = rawPeers
    .filter((p) => p && typeof p.url === 'string' && p.url.trim())
    .map((p) => {
      const cleanUrl = p.url.trim().replace(/\/+$/, '');
      let fallbackName = 'peer';
      try {
        fallbackName = new URL(cleanUrl).hostname.split('.')[0];
      } catch {}
      return {
        name: String(p.name || fallbackName).trim(),
        label: String(p.label || p.name || fallbackName).trim(),
        url: cleanUrl,
        token: typeof p.token === 'string' && p.token.trim() ? p.token.trim() : undefined,
        autoApplyRemovals: p.autoApplyRemovals === true,
      };
    });

  const defaultHost = os.hostname().replace(/\.local$/i, '');
  cachedVault = {
    tmdbApiKey: String(process.env.TMDB_API_KEY || secrets.tmdbApiKey || '').trim(),
    tmdbReadAccessToken: String(process.env.TMDB_READ_ACCESS_TOKEN || secrets.tmdbReadAccessToken || '').trim(),
    prowlarrKey: process.env.PROWLARR_API_KEY || secrets.prowlarrApiKey || readProwlarrApiKey(),
    agentRemoteToken:
      process.env.MEDIAHUB_MCP_TOKEN ||
      secrets.agentRemoteToken ||
      secrets.agent_remote_token ||
      '',
    agentRemoteTokenSha256: /^[0-9a-f]{64}$/i.test(String(secrets.agentRemoteTokenSha256 || '').trim())
      ? String(secrets.agentRemoteTokenSha256).trim().toLowerCase()
      : '',
    peerToken: (process.env.MEDIAHUB_PEER_TOKEN || secrets.peerToken || '').trim(),
    nodeName: (process.env.MEDIAHUB_NODE_NAME || secrets.nodeName || defaultHost).trim(),
    nodeLabel: (process.env.MEDIAHUB_NODE_LABEL || secrets.nodeLabel || defaultHost).trim(),
    peers,
    transmissionRpcUrl: (
      process.env.TRANSMISSION_RPC_URL ||
      secrets.transmissionRpcUrl ||
      'http://127.0.0.1:9091/transmission/rpc'
    ).trim(),
    transmissionRpcUsername: String(process.env.TRANSMISSION_RPC_USERNAME || secrets.transmissionRpcUsername || ''),
    transmissionRpcPassword: String(process.env.TRANSMISSION_RPC_PASSWORD || secrets.transmissionRpcPassword || ''),
    metacriticApiKey: String(process.env.METACRITIC_API_KEY || secrets.metacriticApiKey || '').trim(),
  };
  return cachedVault;
}

/** Metacritic backend API key, or '' when the Metacritic features are off (SEC-15). */
export function getMetacriticApiKey(): string {
  const envKey = (process.env.METACRITIC_API_KEY || '').trim();
  if (envKey) return envKey;
  return (getVault().metacriticApiKey || '').trim();
}

/** Basic auth header for Transmission's RPC, or null when no RPC username is configured. */
export function transmissionAuthHeader(): string | null {
  const envUser = process.env.TRANSMISSION_RPC_USERNAME;
  const vault = getVault();
  const user = envUser != null && envUser !== '' ? envUser : vault.transmissionRpcUsername;
  if (!user) return null;
  const envPass = process.env.TRANSMISSION_RPC_PASSWORD;
  const pass = envPass != null && envPass !== '' ? envPass : vault.transmissionRpcPassword;
  return `Basic ${Buffer.from(`${user}:${pass || ''}`, 'utf8').toString('base64')}`;
}

/**
 * Legacy shared token (`peerToken` / MEDIAHUB_PEER_TOKEN). Inbound it is only a reduced-scope fallback
 * identity (see accessTokens.ts); outbound it is the default credential for peers without their own `token`.
 */
export function getPeerToken(): string {
  const envTok = (process.env.MEDIAHUB_PEER_TOKEN || '').trim();
  if (envTok) return envTok;
  return (getVault().peerToken || '').trim();
}

/**
 * Non-secret listener settings from secrets.json: the peer listener (peerListenHost, peerListenPort,
 * peerClientApi) and the Apple TV LAN bridge (tvLan, tvLanHost, tvLanPort). Environment variables
 * (MEDIAHUB_PEER_HOST / MEDIAHUB_PEER_PORT / MEDIAHUB_PEER_CLIENT_API, MEDIAHUB_TV_LAN / MEDIAHUB_TV_HOST /
 * MEDIAHUB_TV_PORT) take precedence; see resolveListenerPlan() in locality.ts. Reads the file directly so
 * it can be called before the vault is initialised.
 */
export function getPeerListenerSettings(): {
  peerListenHost?: unknown;
  peerListenPort?: unknown;
  peerClientApi?: unknown;
  tvLan?: unknown;
  tvLanHost?: unknown;
  tvLanPort?: unknown;
} {
  const secrets = readJson<Record<string, unknown>>(path.join(MEDIAHUB_DIR, 'secrets.json')) ?? {};
  return {
    peerListenHost: secrets.peerListenHost,
    peerListenPort: secrets.peerListenPort,
    peerClientApi: secrets.peerClientApi,
    tvLan: secrets.tvLan,
    tvLanHost: secrets.tvLanHost,
    tvLanPort: secrets.tvLanPort,
  };
}

export function getAgentRemoteToken(): string {
  const envTok = (process.env.MEDIAHUB_MCP_TOKEN || '').trim();
  if (envTok) return envTok;
  return (getVault().agentRemoteToken || '').trim();
}

/** `agentRemoteTokenSha256` from secrets.json, or '' (only used when no plain agent token is configured). */
export function getAgentRemoteTokenSha256(): string {
  return getVault().agentRemoteTokenSha256 || '';
}

/** True when remote agent access has a credential: a plain token (env / secrets.json) or its SHA-256. */
export function isAgentRemoteTokenConfigured(): boolean {
  return Boolean(getAgentRemoteToken() || getAgentRemoteTokenSha256());
}

let cachedTransmissionSid = '';

export async function transmissionRpc(method: string, args: Record<string, any> = {}): Promise<any> {
  const url = process.env.TRANSMISSION_RPC_URL || getVault().transmissionRpcUrl || 'http://127.0.0.1:9091/transmission/rpc';
  const payload = JSON.stringify({ method, arguments: args });
  // Credentials go in a header: undici rejects user:pass@ URLs, and the RPC URL is shown to agents.
  const auth = transmissionAuthHeader();
  const callOnce = async (sid: string) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(auth ? { Authorization: auth } : {}),
        ...(sid ? { 'X-Transmission-Session-Id': sid } : {}),
      },
      body: payload,
      signal: AbortSignal.timeout(8000),
    });

  let resp = await callOnce(cachedTransmissionSid);
  if (resp.status === 409) {
    cachedTransmissionSid = resp.headers.get('x-transmission-session-id') ?? '';
    resp = await callOnce(cachedTransmissionSid);
  }
  if (resp.status === 401) {
    throw new Error(
      auth
        ? 'Transmission RPC 401: rejected transmissionRpcUsername/transmissionRpcPassword'
        : 'Transmission RPC 401: authentication required; set transmissionRpcUsername and transmissionRpcPassword in secrets.json'
    );
  }
  if (!resp.ok) throw new Error(`Transmission RPC ${resp.status}`);
  return resp.json();
}

const FALLBACK_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://open.tracker.cl:1337/announce',
];

export const MAX_ENRICHED_TRACKERS = 200;

export function readCachedTrackerLines(): string[] {
  try {
    const trFile = path.join(MEDIAHUB_DIR, 'trackers.txt');
    if (fs.existsSync(trFile)) {
      const parsed = fs
        .readFileSync(trFile, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^(udp|https?):\/\//i.test(l));
      if (parsed.length > 0) return parsed;
    }
  } catch {
    // use fallback trackers
  }
  return [...FALLBACK_TRACKERS];
}

export function enrichMagnetWithTrackers(rawMagnet: string): string {
  const trimmed = rawMagnet.trim();
  if (!trimmed.toLowerCase().startsWith('magnet:')) return trimmed;
  const lines = readCachedTrackerLines();
  const lower = trimmed.toLowerCase();
  const seen = new Set<string>();
  let extra = '';
  let added = 0;
  for (const tr of lines) {
    if (added >= MAX_ENRICHED_TRACKERS) break;
    const key = tr.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const enc = encodeURIComponent(tr);
    if (!lower.includes(enc.toLowerCase()) && !lower.includes(key)) {
      extra += `&tr=${enc}`;
      added++;
    }
  }
  return trimmed + extra;
}

const TMDB_API_PREFIX = 'https://api.themoviedb.org/';

function looksLikeJwt(value: string): boolean {
  return /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value);
}

/**
 * TMDB read access token for the Authorization header: `tmdbReadAccessToken` / TMDB_READ_ACCESS_TOKEN, or a
 * v4 token (a JWT) that was pasted into `tmdbApiKey`. Empty when only a v3 key is configured.
 */
export function getTmdbReadAccessToken(): string {
  const vault = getVault();
  if (vault.tmdbReadAccessToken) return vault.tmdbReadAccessToken;
  return looksLikeJwt(vault.tmdbApiKey) ? vault.tmdbApiKey : '';
}

/** True when TMDB lookups can run (a read access token or a v3 API key is configured). */
export function hasTmdbCredentials(): boolean {
  const vault = getVault();
  return Boolean(vault.tmdbReadAccessToken || vault.tmdbApiKey);
}

/**
 * Adds TMDB credentials to a request for https://api.themoviedb.org/. Callers build URLs without any key.
 * With a read access token the credential goes in `Authorization: Bearer` and any api_key= is removed, so it
 * never reaches proxies, logs or error messages; only a legacy v3 key (which TMDB accepts nowhere else) is
 * still sent as ?api_key=. Other URLs are returned unchanged (SEC-21).
 */
export function tmdbAuth(url: string, init: RequestInit = {}): { url: string; init: RequestInit } {
  if (!String(url).startsWith(TMDB_API_PREFIX)) return { url, init };
  const target = new URL(url);
  target.searchParams.delete('api_key');
  const token = getTmdbReadAccessToken();
  if (token) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return { url: target.toString(), init: { ...init, headers } };
  }
  const key = getVault().tmdbApiKey;
  if (key) target.searchParams.set('api_key', key);
  return { url: target.toString(), init };
}

export async function fetchJson(
  rawUrl: string,
  rawInit: RequestInit = {},
  timeoutMs = 12000,
  retries = 1
): Promise<any> {
  // TMDB requests get their credentials here, so callers never put a key in a URL (SEC-21).
  const { url, init } = tmdbAuth(rawUrl, rawInit);
  const safeUrl = url.split('?')[0];
  const maxAttempts = Math.max(1, Math.floor(retries) + 1);
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) {
        if (res.status >= 502 && res.status <= 504 && attempt + 1 < maxAttempts) continue;
        throw new Error(`HTTP ${res.status} on ${safeUrl}: ${text.slice(0, 180)}`);
      }
      return text.trim() ? JSON.parse(text) : {};
    } catch (err: any) {
      lastErr = err;
      if (attempt + 1 < maxAttempts && /timeout|503|502|504|reset/i.test(String(err?.message ?? ''))) continue;
      throw err;
    }
  }
  throw lastErr ?? new Error(`Failed to fetch ${safeUrl}`);
}

export function formatBytes(b: number): string {
  if (!b || b <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let v = b;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[idx]}`;
}
