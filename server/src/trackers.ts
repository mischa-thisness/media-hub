import fs from 'fs';
import path from 'path';
import { getDb } from './db.js';
import { syncTrackersToTorrentClients } from './torrentClient.js';
import { fetchJson, getVault, MEDIAHUB_DIR } from './vault.js';

const TRACKERS_FILE = path.join(MEDIAHUB_DIR, 'trackers.txt');
const TRACKERS_REFRESH_INTERVAL_MS = 12 * 3600_000; // Auto-refresh every 12 hours

export interface TrackerSourceSpec {
  id: string;
  label: string;
  url: string;
  ranked?: boolean;
  minCount?: number;
}

export interface TrackerSourceStatus {
  id: string;
  label: string;
  url: string;
  count: number;
  ok: boolean;
}

export const TRACKERS_SOURCES: TrackerSourceSpec[] = [
  {
    id: 'ngosang-best',
    label: 'ngosang/trackerslist (best)',
    url: 'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt',
    ranked: true,
  },
  {
    id: 'ngosang-all',
    label: 'ngosang/trackerslist (all)',
    url: 'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_all.txt',
    ranked: true,
  },
  {
    id: 'ngosang-all-https',
    label: 'ngosang/trackerslist (all HTTPS)',
    url: 'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_all_https.txt',
    ranked: false,
    minCount: 3,
  },
  {
    id: 'cf-trackerslist-best',
    label: 'cf.trackerslist.com (best)',
    url: 'https://cf.trackerslist.com/best.txt',
    ranked: false,
  },
];

export const DEFAULT_TRACKER_SOURCE_LABEL = TRACKERS_SOURCES.map((s) => s.label).join(' + ');

function protocolRank(url: string): number {
  const low = url.toLowerCase();
  if (low.startsWith('udp://')) return 0;
  if (low.startsWith('https://')) return 1;
  if (low.startsWith('http://')) return 2;
  return 3;
}

export function parseTrackerList(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!/^(udp|https?):\/\//i.test(line)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

export function mergeTrackerLists(entries: Array<{ lines: string[]; ranked?: boolean }>): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();

  // Preserve native priority order for ranked lists first (e.g. ngosang/trackerslist best)
  for (const entry of entries) {
    if (!entry.ranked) continue;
    for (const line of entry.lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(line);
    }
  }

  // Append unique additions from alphabetical/unranked lists ordered UDP -> HTTPS -> HTTP
  const remaining: string[] = [];
  for (const entry of entries) {
    if (entry.ranked) continue;
    for (const line of entry.lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      remaining.push(line);
    }
  }
  remaining.sort((a, b) => protocolRank(a) - protocolRank(b));
  merged.push(...remaining);

  return merged;
}

function getKv(key: string): string | null {
  try {
    const r = getDb().prepare(`SELECT value FROM kv_meta WHERE key = ?`).get(key) as { value?: string } | undefined;
    return r?.value ?? null;
  } catch {
    return null;
  }
}

function setKv(key: string, value: string) {
  try {
    getDb().prepare(`INSERT OR REPLACE INTO kv_meta (key, value) VALUES (?, ?)`).run(key, value);
  } catch {}
}

function getStoredSourceStatuses(): TrackerSourceStatus[] {
  const raw = getKv('trackers_sources_json');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((s: any) => ({
          id: String(s.id || ''),
          label: String(s.label || s.url || ''),
          url: String(s.url || ''),
          count: Number(s.count ?? 0),
          ok: Boolean(s.ok),
        }));
      }
    } catch {
      // fall through to configured defaults
    }
  }
  return TRACKERS_SOURCES.map((s) => ({
    id: s.id,
    label: s.label,
    url: s.url,
    count: 0,
    ok: false,
  }));
}

export async function refreshPublicTrackers(
  force = false,
  opts?: { sources?: TrackerSourceSpec[]; fetchFn?: typeof fetch }
): Promise<{
  updated: boolean;
  count: number;
  updatedAt: number;
  source: string;
  sources: TrackerSourceStatus[];
}> {
  const sources = opts?.sources ?? TRACKERS_SOURCES;
  const fetchFn = opts?.fetchFn ?? fetch;
  const sourcesSig = sources.map((s) => s.url).join('\n');
  const storedSig = getKv('trackers_sources_sig');
  const lastAt = Number(getKv('trackers_updated_at') ?? 0);
  const existingLines = fs.existsSync(TRACKERS_FILE)
    ? parseTrackerList(fs.readFileSync(TRACKERS_FILE, 'utf8'))
    : [];

  if (
    !force &&
    storedSig === sourcesSig &&
    existingLines.length >= 15 &&
    Date.now() - lastAt < TRACKERS_REFRESH_INTERVAL_MS
  ) {
    return {
      updated: false,
      count: existingLines.length,
      updatedAt: lastAt || (fs.existsSync(TRACKERS_FILE) ? Math.floor(fs.statSync(TRACKERS_FILE).mtimeMs) : Date.now()),
      source: getKv('trackers_source') || DEFAULT_TRACKER_SOURCE_LABEL,
      sources: getStoredSourceStatuses(),
    };
  }

  const fetched = await Promise.all(
    sources.map(async (src) => {
      try {
        const resp = await fetchFn(src.url, { signal: AbortSignal.timeout(12000) });
        if (!resp.ok) {
          return { src, lines: [] as string[], ok: false };
        }
        const text = await resp.text();
        const lines = parseTrackerList(text);
        const minRequired = src.minCount ?? 10;
        if (lines.length < minRequired) {
          return { src, lines: [] as string[], ok: false };
        }
        return { src, lines, ok: true };
      } catch {
        return { src, lines: [] as string[], ok: false };
      }
    })
  );

  const statuses: TrackerSourceStatus[] = fetched.map((r) => ({
    id: r.src.id,
    label: r.src.label,
    url: r.src.url,
    count: r.lines.length,
    ok: r.ok,
  }));

  const succeeded = fetched.filter((r) => r.ok);
  const merged = mergeTrackerLists(succeeded.map((r) => ({ lines: r.lines, ranked: r.src.ranked })));

  if (merged.length >= 10) {
    fs.mkdirSync(MEDIAHUB_DIR, { recursive: true });
    fs.writeFileSync(TRACKERS_FILE, merged.join('\n') + '\n', 'utf8');
    const now = Date.now();
    const sourceLabel = succeeded.map((r) => r.src.label).join(' + ');
    setKv('trackers_updated_at', String(now));
    setKv('trackers_count', String(merged.length));
    setKv('trackers_source', sourceLabel);
    setKv('trackers_sources_sig', sourcesSig);
    setKv('trackers_sources_json', JSON.stringify(statuses));

    // Also push fresh default-trackers into Transmission if running
    syncTrackersToTorrentClients(merged).catch(() => {});

    return {
      updated: true,
      count: merged.length,
      updatedAt: now,
      source: sourceLabel,
      sources: statuses,
    };
  }

  return {
    updated: false,
    count: existingLines.length,
    updatedAt: lastAt || (fs.existsSync(TRACKERS_FILE) ? Math.floor(fs.statSync(TRACKERS_FILE).mtimeMs) : 0),
    source: getKv('trackers_source') || 'Local cache',
    sources: statuses,
  };
}

export async function getTrackerAndIndexerTelemetry() {
  const { prowlarrKey } = getVault();
  const hdr = { 'X-Api-Key': prowlarrKey };

  const lines = fs.existsSync(TRACKERS_FILE)
    ? parseTrackerList(fs.readFileSync(TRACKERS_FILE, 'utf8'))
    : [];
  const fileMtime = fs.existsSync(TRACKERS_FILE) ? Math.floor(fs.statSync(TRACKERS_FILE).mtimeMs) : 0;
  const updatedAt = Number(getKv('trackers_updated_at') ?? 0) || fileMtime;

  const [indexersRaw, statsRaw, statusRaw, healthRaw] = await Promise.all([
    fetchJson('http://127.0.0.1:9696/api/v1/indexer', { headers: hdr }, 6000).catch(() => []),
    fetchJson('http://127.0.0.1:9696/api/v1/indexerstats', { headers: hdr }, 6000).catch(() => ({ indexers: [] })),
    fetchJson('http://127.0.0.1:9696/api/v1/indexerstatus', { headers: hdr }, 6000).catch(() => []),
    fetchJson('http://127.0.0.1:9696/api/v1/health', { headers: hdr }, 6000).catch(() => []),
  ]);

  const statsMap = new Map<number, any>();
  for (const s of statsRaw?.indexers ?? []) {
    statsMap.set(Number(s.indexerId), s);
  }
  const failMap = new Map<number, any>();
  for (const st of Array.isArray(statusRaw) ? statusRaw : []) {
    failMap.set(Number(st.indexerId), st);
  }

  const indexers = (Array.isArray(indexersRaw) ? indexersRaw : [])
    .map((ix: any) => {
      const st = statsMap.get(Number(ix.id));
      const fail = failMap.get(Number(ix.id));
      const disabledTill = fail?.disabledTill ? Date.parse(fail.disabledTill) : 0;
      const isDegraded = disabledTill > Date.now();
      return {
        id: Number(ix.id),
        name: String(ix.name || 'Unknown'),
        enable: Boolean(ix.enable),
        privacy: String(ix.privacy || 'public'),
        protocol: String(ix.protocol || 'torrent'),
        healthy: Boolean(ix.enable) && !isDegraded,
        disabledTill: fail?.disabledTill ?? null,
        avgMs: Math.round(Number(st?.averageResponseTime ?? 0)),
        queries: Number(st?.numberOfQueries ?? 0),
        grabs: Number(st?.numberOfGrabs ?? 0),
        failedQueries: Number(st?.numberOfFailedQueries ?? 0),
        rssQueries: Number(st?.numberOfRssQueries ?? 0),
      };
    })
    .sort((a: any, b: any) => Number(b.healthy) - Number(a.healthy) || b.queries - a.queries || a.name.localeCompare(b.name));

  const healthyCount = indexers.filter((i: any) => i.healthy).length;
  const degradedCount = indexers.filter((i: any) => i.enable && !i.healthy).length;
  const totalQueries = indexers.reduce((s: number, i: any) => s + i.queries, 0);
  const totalGrabs = indexers.reduce((s: number, i: any) => s + i.grabs, 0);
  const latencyItems = indexers.filter((i: any) => i.avgMs > 0);
  const avgLatencyMs = latencyItems.length
    ? Math.round(latencyItems.reduce((s: number, i: any) => s + i.avgMs, 0) / latencyItems.length)
    : 0;

  return {
    trackers: {
      count: lines.length,
      updatedAt,
      refreshIntervalHours: 12,
      nextRefreshAt: updatedAt ? updatedAt + TRACKERS_REFRESH_INTERVAL_MS : Date.now(),
      source: getKv('trackers_source') || DEFAULT_TRACKER_SOURCE_LABEL,
      sources: getStoredSourceStatuses(),
      sample: lines.slice(0, 8),
    },
    prowlarr: {
      total: indexers.length,
      healthy: healthyCount,
      degraded: degradedCount,
      totalQueries,
      totalGrabs,
      avgLatencyMs,
      warnings: (Array.isArray(healthRaw) ? healthRaw : []).map((h: any) => String(h.message || '')).filter(Boolean),
      indexers,
    },
  };
}
