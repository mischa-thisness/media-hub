import crypto from 'crypto';
import { getSetting, setSetting } from './db.js';
import { maskSecretUrl, SECRET_MASK } from './secretUrl.js';
import { validateDownloadUrl } from './torrentClient.js';

export type CustomSourceAdapter =
  | 'torznab'
  | 'book-mirror-md5'
  | 'movie-json-api'
  | 'tv-json-api'
  | 'dht-csv-api'
  | 'dht-search-api'
  | 'audiobook-html'
  | 'rss-magnet';

export type CustomSourceCategory = 'all' | 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';

export interface CustomSource {
  id: string;
  name: string;
  adapter: CustomSourceAdapter;
  baseUrl: string;
  apiKey?: string;
  category: CustomSourceCategory;
  enabled: boolean;
  addedAt: number;
}

export interface AdapterDescriptor {
  id: CustomSourceAdapter;
  label: string;
  categoryDefault: CustomSourceCategory;
  description: string;
  placeholderUrl: string;
  supportsApiKey: boolean;
  supportsTorznabBridge: boolean;
}

export const CUSTOM_SOURCE_ADAPTERS: AdapterDescriptor[] = [
  {
    id: 'torznab',
    label: 'Torznab XML Feed',
    categoryDefault: 'all',
    description: 'Standard Torznab XML indexer endpoint (Jackett, custom bridge, or public Torznab feed).',
    placeholderUrl: 'https://indexer.example/api/v2.0/indexers/all/results/torznab',
    supportsApiKey: true,
    supportsTorznabBridge: true,
  },
  {
    id: 'book-mirror-md5',
    label: 'Direct Book Mirror (MD5/HTML)',
    categoryDefault: 'book',
    description: 'Direct eBook/PDF mirror exposing index.php search tables and ads.php/get.php MD5 downloads.',
    placeholderUrl: 'https://books-mirror.example',
    supportsApiKey: false,
    supportsTorznabBridge: false,
  },
  {
    id: 'movie-json-api',
    label: 'Movie Catalog JSON API (v2)',
    categoryDefault: 'movie',
    description: 'Public movie torrent JSON mirror exposing /api/v2/list_movies.json.',
    placeholderUrl: 'https://movies-mirror.example',
    supportsApiKey: false,
    supportsTorznabBridge: true,
  },
  {
    id: 'tv-json-api',
    label: 'TV Episode JSON API',
    categoryDefault: 'tv',
    description: 'Public TV episode torrent JSON mirror exposing /api/get-torrents.',
    placeholderUrl: 'https://tv-mirror.example',
    supportsApiKey: false,
    supportsTorznabBridge: true,
  },
  {
    id: 'dht-csv-api',
    label: 'DHT Search JSON API (/service/search)',
    categoryDefault: 'all',
    description: 'Multi-category DHT search index exposing /service/search?q=...',
    placeholderUrl: 'https://dht-index.example',
    supportsApiKey: false,
    supportsTorznabBridge: true,
  },
  {
    id: 'dht-search-api',
    label: 'DHT Search JSON API (/api/v1/search)',
    categoryDefault: 'all',
    description: 'Multi-category DHT search API exposing /api/v1/search?q=...',
    placeholderUrl: 'https://dht-api.example',
    supportsApiKey: false,
    supportsTorznabBridge: true,
  },
  {
    id: 'audiobook-html',
    label: 'Audiobook HTML Mirror',
    categoryDefault: 'audiobook',
    description: 'Public audiobook mirror with /?s= search pages and /abss/ detail infohash pages.',
    placeholderUrl: 'https://audiobooks-mirror.example',
    supportsApiKey: false,
    supportsTorznabBridge: true,
  },
  {
    id: 'rss-magnet',
    label: 'Generic Magnet / Torrent RSS Feed',
    categoryDefault: 'all',
    description: 'Any public RSS/Atom XML feed containing magnet: links or .torrent enclosures (supports {q} placeholder).',
    placeholderUrl: 'https://feeds.example/torrents.xml?q={q}',
    supportsApiKey: false,
    supportsTorznabBridge: true,
  },
];

const VALID_ADAPTERS = new Set<CustomSourceAdapter>(CUSTOM_SOURCE_ADAPTERS.map((a) => a.id));
const VALID_CATEGORIES = new Set<CustomSourceCategory>(['all', 'movie', 'tv', 'book', 'audiobook', 'music', 'game']);
const SETTINGS_KEY = 'custom_sources_json';
const MAX_CUSTOM_SOURCES = 64;

const ADULT_SOURCE_RX = /\b(xxx|porn|hentai|nsfw|jav|brazzers|xvideos|pornhub|onlyfans|chaturbate|erotica)\b/i;

export function normalizeBaseUrl(rawUrl: string, adapter: CustomSourceAdapter): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Source URL is required');
  // Allow optional {q} template token for rss-magnet during URL validation
  const probeUrl = adapter === 'rss-magnet' ? trimmed.replace(/\{q\}/gi, 'test') : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(probeUrl);
  } catch {
    throw new Error('Invalid URL — include https:// (or http://)');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// source URLs are supported');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (isLoopback && adapter === 'torznab') {
    // Allow user-hosted local Torznab aggregators (e.g. Jackett/Prowlarr on loopback)
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    if (port === 3100 || port === 3101) {
      throw new Error('Cannot register MediaHub itself as an upstream custom source');
    }
  } else {
    // Strict SSRF check: blocks RFC 1918, Tailscale CGNAT, cloud metadata, link-local, IPv6 ULA
    validateDownloadUrl(probeUrl, { allowLocalProwlarr: false });
  }
  // Strip trailing slashes for base-origin adapters
  if (adapter === 'rss-magnet' || adapter === 'torznab') {
    return trimmed.replace(/\/+$/, '');
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
}

function makeSlug(name: string, fallbackUrl: string): string {
  const base = (name || fallbackUrl)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return base || `src-${crypto.randomBytes(3).toString('hex')}`;
}

function readRawSources(): CustomSource[] {
  const raw = getSetting(SETTINGS_KEY, '[]');
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: CustomSource[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const adapter = String(item.adapter || '') as CustomSourceAdapter;
      if (!VALID_ADAPTERS.has(adapter)) continue;
      const id = String(item.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
      const name = String(item.name || '').trim().slice(0, 80);
      const baseUrl = String(item.baseUrl || '').trim();
      if (!id || !name || !baseUrl || seen.has(id)) continue;
      if (ADULT_SOURCE_RX.test(name) || ADULT_SOURCE_RX.test(baseUrl)) continue;
      seen.add(id);
      const cat = String(item.category || 'all') as CustomSourceCategory;
      out.push({
        id,
        name,
        adapter,
        baseUrl,
        apiKey: typeof item.apiKey === 'string' && item.apiKey.trim() ? item.apiKey.trim() : undefined,
        category: VALID_CATEGORIES.has(cat) ? cat : 'all',
        enabled: item.enabled !== false,
        addedAt: Number(item.addedAt || 0) || Date.now(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function writeRawSources(sources: CustomSource[]): void {
  setSetting(SETTINGS_KEY, JSON.stringify(sources.slice(0, MAX_CUSTOM_SOURCES)));
}

export function listCustomSources(opts: {
  includeSecrets?: boolean;
  adapter?: CustomSourceAdapter;
  enabledOnly?: boolean;
} = {}): CustomSource[] {
  let list = readRawSources();
  if (opts.adapter) list = list.filter((s) => s.adapter === opts.adapter);
  if (opts.enabledOnly) list = list.filter((s) => s.enabled);
  if (!opts.includeSecrets) {
    // A key typed into the URL itself (?apikey=..., user:pass@) is masked like the apiKey field (SEC-6).
    return list.map((s) => ({
      ...s,
      baseUrl: maskSecretUrl(s.baseUrl),
      apiKey: s.apiKey ? SECRET_MASK : undefined,
    }));
  }
  return list;
}

export function getCustomSourceById(id: string): CustomSource | null {
  const clean = String(id || '').trim().toLowerCase();
  if (!clean) return null;
  return readRawSources().find((s) => s.id === clean) ?? null;
}

export function upsertCustomSource(input: {
  id?: string;
  name: string;
  adapter: CustomSourceAdapter;
  baseUrl: string;
  apiKey?: string;
  category?: CustomSourceCategory;
  enabled?: boolean;
}): CustomSource {
  const adapter = String(input.adapter || '') as CustomSourceAdapter;
  if (!VALID_ADAPTERS.has(adapter)) {
    throw new Error(`Unsupported adapter "${input.adapter}"`);
  }
  const name = String(input.name || '').trim().slice(0, 80);
  if (!name) throw new Error('Source name is required');
  if (ADULT_SOURCE_RX.test(name) || ADULT_SOURCE_RX.test(String(input.baseUrl || ''))) {
    throw new Error('MediaHub is strictly SFW-only; adult sources are not supported');
  }
  const existingForUrl = input.id ? readRawSources().find((s) => s.id === String(input.id).trim().toLowerCase()) : undefined;
  let rawBaseUrl = String(input.baseUrl || '').trim();
  // The list API shows a URL-embedded key masked; sending that masked URL back unchanged keeps the stored one.
  if (existingForUrl && rawBaseUrl.replace(/\/+$/, '') === maskSecretUrl(existingForUrl.baseUrl).replace(/\/+$/, '')) {
    rawBaseUrl = existingForUrl.baseUrl;
  }
  if (rawBaseUrl.includes(SECRET_MASK)) {
    throw new Error('The source URL contains a masked key; enter the full key again (or use the API key field).');
  }
  const baseUrl = normalizeBaseUrl(rawBaseUrl, adapter);
  const adapterMeta = CUSTOM_SOURCE_ADAPTERS.find((a) => a.id === adapter)!;
  const category: CustomSourceCategory =
    input.category && VALID_CATEGORIES.has(input.category) ? input.category : adapterMeta.categoryDefault;

  const existing = readRawSources();
  let id = input.id
    ? String(input.id).trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40)
    : makeSlug(name, baseUrl);

  const idx = existing.findIndex((s) => s.id === id);
  if (idx === -1) {
    if (existing.length >= MAX_CUSTOM_SOURCES) {
      throw new Error(`Maximum of ${MAX_CUSTOM_SOURCES} custom sources reached`);
    }
    // Avoid accidental duplicate ID collision when auto-generated
    if (!input.id && existing.some((s) => s.id === id)) {
      id = `${id.slice(0, 32)}-${crypto.randomBytes(2).toString('hex')}`;
    }
    const created: CustomSource = {
      id,
      name,
      adapter,
      baseUrl,
      apiKey: typeof input.apiKey === 'string' && input.apiKey.trim() && input.apiKey !== '••••••••' ? input.apiKey.trim() : undefined,
      category,
      enabled: input.enabled !== false,
      addedAt: Date.now(),
    };
    existing.push(created);
    writeRawSources(existing);
    return created;
  }

  const prev = existing[idx];
  const nextApiKey =
    input.apiKey === undefined || input.apiKey === '••••••••'
      ? prev.apiKey
      : input.apiKey.trim() || undefined;
  const updated: CustomSource = {
    ...prev,
    name,
    adapter,
    baseUrl,
    apiKey: nextApiKey,
    category,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled,
  };
  existing[idx] = updated;
  writeRawSources(existing);
  return updated;
}

export function updateCustomSource(
  id: string,
  patch: Partial<Pick<CustomSource, 'name' | 'baseUrl' | 'apiKey' | 'category' | 'enabled' | 'adapter'>>
): CustomSource | null {
  const existing = readRawSources();
  const clean = String(id || '').trim().toLowerCase();
  const idx = existing.findIndex((s) => s.id === clean);
  if (idx === -1) return null;
  const prev = existing[idx];
  return upsertCustomSource({
    id: prev.id,
    name: patch.name !== undefined ? patch.name : prev.name,
    adapter: patch.adapter !== undefined ? patch.adapter : prev.adapter,
    baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : prev.baseUrl,
    apiKey: patch.apiKey !== undefined ? patch.apiKey : prev.apiKey,
    category: patch.category !== undefined ? patch.category : prev.category,
    enabled: patch.enabled !== undefined ? patch.enabled : prev.enabled,
  });
}

export function deleteCustomSource(id: string): boolean {
  const clean = String(id || '').trim().toLowerCase();
  const existing = readRawSources();
  const next = existing.filter((s) => s.id !== clean);
  if (next.length === existing.length) return false;
  writeRawSources(next);
  return true;
}

export function importCustomSources(
  items: unknown[],
  mode: 'merge' | 'replace' = 'merge'
): { imported: number; skipped: number; errors: string[]; sources: CustomSource[] } {
  if (!Array.isArray(items)) throw new Error('Expected a JSON array of sources');
  if (mode === 'replace') {
    writeRawSources([]);
  }
  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const raw of items.slice(0, MAX_CUSTOM_SOURCES)) {
    if (!raw || typeof raw !== 'object') {
      skipped++;
      continue;
    }
    const r = raw as Record<string, any>;
    try {
      upsertCustomSource({
        id: typeof r.id === 'string' ? r.id : undefined,
        name: String(r.name || ''),
        adapter: String(r.adapter || 'torznab') as CustomSourceAdapter,
        baseUrl: String(r.baseUrl || r.url || ''),
        apiKey: typeof r.apiKey === 'string' ? r.apiKey : undefined,
        category: typeof r.category === 'string' ? (r.category as CustomSourceCategory) : undefined,
        enabled: r.enabled !== false,
      });
      imported++;
    } catch (err: any) {
      skipped++;
      errors.push(`${String(r.name || r.baseUrl || 'entry')}: ${err?.message || err}`);
    }
  }
  return { imported, skipped, errors: errors.slice(0, 10), sources: listCustomSources({ includeSecrets: false }) };
}

export function getBookMirrorUrls(): string[] {
  return listCustomSources({ includeSecrets: true, adapter: 'book-mirror-md5', enabledOnly: true }).map((s) => s.baseUrl);
}
