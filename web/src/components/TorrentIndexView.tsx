import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Database,
  Download,
  Globe,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Star,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { DiscoverItem, IndexedTorrentRow, TorrentIndexStats } from '../lib/types';

interface Props {
  scrollRootRef?: React.RefObject<HTMLElement | null>;
  onOpenDiscover: (item: DiscoverItem) => void;
  onToast: (msg: string) => void;
  onRefreshDownloads: () => void;
}

const CATEGORY_OPTIONS = [
  { id: '', label: 'All Categories' },
  { id: 'movie', label: 'Movies' },
  { id: 'tv', label: 'TV Shows' },
  { id: 'audiobook', label: 'Audiobooks' },
  { id: 'book', label: 'eBooks' },
  { id: 'music', label: 'Music' },
  { id: 'game', label: 'Games' },
];

const QUALITY_OPTIONS = [
  { id: '', label: 'Any Quality' },
  { id: '4k', label: '4K / 2160p' },
  { id: 'hdr', label: 'HDR / Dolby Vision' },
  { id: 'remux', label: 'REMUX' },
  { id: '1080p', label: '1080p' },
  { id: '720p', label: '720p' },
  { id: 'flac', label: 'FLAC Lossless' },
  { id: 'm4b', label: 'M4B Audiobook' },
  { id: 'epub', label: 'EPUB / eBook' },
];

const SORT_OPTIONS = [
  { id: 'seeders', label: 'Most Seeders' },
  { id: 'imdb', label: 'Highest IMDb ★' },
  { id: 'quality', label: 'Best Quality (4K/HDR)' },
  { id: 'newest', label: 'Newest Year' },
  { id: 'size_desc', label: 'Largest Size' },
  { id: 'size_asc', label: 'Smallest Size' },
];

export const TorrentIndexView: React.FC<Props> = ({
  scrollRootRef,
  onOpenDiscover,
  onToast,
  onRefreshDownloads,
}) => {
  const [stats, setStats] = useState<TorrentIndexStats | null>(null);
  const [items, setItems] = useState<IndexedTorrentRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [quality, setQuality] = useState('');
  const [source, setSource] = useState('all');
  const [minSeeders, setMinSeeders] = useState('');
  const [minImdb, setMinImdb] = useState('');
  const [sort, setSort] = useState('seeders');
  const [liveHybrid, setLiveHybrid] = useState(false);

  const [grabbingId, setGrabbingId] = useState<string | null>(null);
  const [grabbedIds, setGrabbedIds] = useState<Set<string>>(new Set());

  const reqIdRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const runSearch = useCallback(
    async (pageNum: number, append: boolean) => {
      const reqId = ++reqIdRef.current;
      setLoading(true);
      try {
        const qs = new URLSearchParams();
        if (query) qs.set('q', query);
        if (category) qs.set('category', category);
        if (quality) qs.set('quality', quality);
        if (source && source !== 'all') qs.set('source', source);
        if (minSeeders) qs.set('minSeeders', minSeeders);
        if (minImdb) qs.set('minImdb', minImdb);
        qs.set('sort', sort);
        qs.set('page', String(pageNum));
        qs.set('pageSize', '40');
        if (liveHybrid && (query.length >= 2 || source.startsWith('prowlarr:'))) qs.set('live', '1');

        const data = await apiFetch<{
          items: IndexedTorrentRow[];
          total: number;
          page: number;
          totalPages: number;
          liveAdded: number;
          stats: TorrentIndexStats;
        }>(`/api/hub/index/search?${qs.toString()}`);

        if (reqIdRef.current !== reqId) return;
        setItems((prev) => {
          if (!append) return data.items || [];
          const seen = new Set(prev.map((x) => x.infoHash));
          return [...prev, ...(data.items || []).filter((x) => !seen.has(x.infoHash))];
        });
        setTotal(data.total || 0);
        setPage(data.page || pageNum);
        setTotalPages(data.totalPages || 1);
        if (data.stats) setStats(data.stats);
        if (data.liveAdded > 0 && !append) {
          onToast(`Harvested ${data.liveAdded} live releases into local index`);
        }
      } catch (err: any) {
        if (reqIdRef.current !== reqId) return;
        onToast(err.message || 'Torrent index query failed');
      } finally {
        if (reqIdRef.current === reqId) {
          setLoading(false);
          loadingMoreRef.current = false;
        }
      }
    },
    [query, category, quality, source, minSeeders, minImdb, sort, liveHybrid, onToast]
  );

  useEffect(() => {
    runSearch(1, false);
  }, [runSearch]);

  // Automatic Infinite Scroll on scroll-down
  useEffect(() => {
    if (page >= totalPages) return;
    const node = sentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !loading && !loadingMoreRef.current && page < totalPages) {
          loadingMoreRef.current = true;
          runSearch(page + 1, true);
        }
      },
      { root: scrollRootRef?.current ?? null, rootMargin: '420px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [page, totalPages, loading, runSearch, scrollRootRef]);

  const handleSync = async (deep: boolean) => {
    setSyncing(true);
    try {
      const res = await apiFetch<{
        ok: boolean;
        alreadyRunning?: boolean;
        results: Array<{ source: string; upserted: number; error?: string }>;
        stats: TorrentIndexStats;
      }>('/api/hub/index/sync', {
        method: 'POST',
        body: JSON.stringify({ deep }),
      });
      if (res.stats) setStats(res.stats);
      const added = (res.results || []).reduce((sum, r) => sum + (r.upserted || 0), 0);
      onToast(
        res.alreadyRunning
          ? 'Index sync is already running in background'
          : `Synced ${added.toLocaleString()} releases (${res.stats?.total.toLocaleString() ?? 0} total indexed)`
      );
      runSearch(1, false);
    } catch (err: any) {
      onToast(err.message || 'Index sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const handleGrab = async (row: IndexedTorrentRow) => {
    setGrabbingId(row.infoHash);
    try {
      const mediaType = row.category === 'other' ? 'movie' : row.category;
      await apiFetch('/api/hub/download/torrent', {
        method: 'POST',
        body: JSON.stringify({
          magnetUrl: row.magnetUrl || undefined,
          downloadUrl: row.torrentUrl || undefined,
          mediaType,
          title: row.cleanTitle || row.title,
        }),
      });
      setGrabbedIds((prev) => new Set(prev).add(row.infoHash));
      onToast(`Queued "${row.cleanTitle}" in Transmission (all active trackers injected)`);
      onRefreshDownloads();
    } catch (err: any) {
      onToast(err.message || 'Failed to queue torrent');
    } finally {
      setGrabbingId(null);
    }
  };

  const openModalForRow = (row: IndexedTorrentRow) => {
    const mt = row.category === 'other' ? 'movie' : row.category;
    onOpenDiscover({
      id: row.tmdbId ? `${mt}-${row.tmdbId}` : `idx-${row.infoHash}`,
      tmdbId: row.tmdbId ?? undefined,
      mediaType: mt,
      title: row.cleanTitle || row.title,
      year: row.year ? String(row.year) : '',
      poster: row.posterUrl || null,
      rating: row.imdbRating,
      seeders: row.seeders,
      size: row.sizeBytes,
      indexer: row.source,
      magnetUrl: row.magnetUrl || undefined,
      downloadUrl: row.torrentUrl || undefined,
      query: `${row.cleanTitle} ${row.year || ''}`.trim(),
    });
  };

  return (
    <div className="space-y-4">
      {/* Index Telemetry & Sync Header */}
      <div className="p-4 rounded-2xl bg-[#101420] border border-white/10 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-sm font-bold text-white">
            <Database className="w-4 h-4 text-cyan-400" />
            <span>Local Searchable Torrent Index</span>
            <span className="px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/30 text-[11px] font-bold text-cyan-200 tabular-nums">
              {(stats?.total ?? 0).toLocaleString()} indexed
            </span>
            {(stats?.fourKCount ?? 0) > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-indigo-500/15 border border-indigo-400/30 text-[10px] font-bold text-indigo-200 tabular-nums">
                {stats!.fourKCount.toLocaleString()} 4K
              </span>
            )}
            {(stats?.withImdbCount ?? 0) > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/30 text-[10px] font-bold text-amber-200 tabular-nums">
                {stats!.withImdbCount.toLocaleString()} IMDb-linked
              </span>
            )}
          </div>
          <div className="text-[11px] text-zinc-400">
            Instant SQLite FTS5 catalog shared over Peer Mesh (Archive.org Open Media, your Custom Sources, and Prowlarr indexers) — auto-loads more releases as you scroll.
          </div>
          {stats && stats.sources.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {stats.sources.slice(0, 8).map((s) => (
                <button
                  key={s.source}
                  type="button"
                  onClick={() => setSource((cur) => (cur === s.source ? 'all' : s.source))}
                  className={`px-2 py-0.5 rounded-full text-[10px] border transition cursor-pointer ${
                    source === s.source
                      ? 'bg-cyan-500/25 border-cyan-400/50 text-cyan-100'
                      : 'bg-white/[0.04] border-white/10 text-zinc-300 hover:bg-white/[0.08]'
                  }`}
                >
                  {s.source} <span className="opacity-70 tabular-nums">({s.count.toLocaleString()})</span>
                </button>
              ))}
              {source !== 'all' && (
                <button
                  type="button"
                  onClick={() => setSource('all')}
                  className="text-[10px] text-rose-300 hover:text-rose-200 px-1.5 cursor-pointer"
                >
                  Clear source
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleSync(false)}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold transition cursor-pointer disabled:opacity-60"
          >
            {syncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            Quick Sync
          </button>
          <button
            type="button"
            onClick={() => handleSync(true)}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/10 text-xs font-semibold text-zinc-100 transition cursor-pointer disabled:opacity-60"
            title="Pull deeper catalogs from Archive.org and your configured Custom Sources"
          >
            <Sparkles className="w-3.5 h-3.5 text-indigo-300" />
            Deep Sync
          </button>
        </div>
      </div>

      {/* Search + Indexer + Multi-Filter + Sort Bar */}
      <div className="p-3.5 rounded-2xl bg-[#0e121d] border border-white/[0.08] space-y-2.5">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(queryInput.trim());
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Search local torrent index (title, IMDb tt..., 2160p, author, FLAC, EPUB)..."
              className="w-full pl-9 pr-3 py-2 rounded-xl bg-white/[0.05] border border-white/10 text-xs text-white placeholder:text-zinc-500 outline-none focus:border-cyan-400/60"
            />
          </div>
          <button
            type="submit"
            className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold cursor-pointer"
          >
            Search
          </button>
          <button
            type="button"
            onClick={() => setLiveHybrid((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-semibold transition cursor-pointer ${
              liveHybrid
                ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                : 'bg-white/[0.04] border-white/10 text-zinc-400 hover:text-zinc-200'
            }`}
            title="Also query your configured Custom Sources / selected Prowlarr indexer live on search and harvest hits into your local index"
          >
            <Globe className="w-3.5 h-3.5" />
            Live Hybrid {liveHybrid ? 'ON' : 'OFF'}
          </button>
          {query && (
            <button
              type="button"
              onClick={() => {
                setQueryInput('');
                setQuery('');
              }}
              className="px-2.5 py-2 rounded-xl bg-white/[0.05] hover:bg-white/10 text-xs text-zinc-300 cursor-pointer"
            >
              Clear
            </button>
          )}
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={source}
            onChange={(e) => setSource(e.target.value)}
            className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none cursor-pointer max-w-[220px]"
          >
            <option value="all">All Indexers &amp; Sources</option>
            <optgroup label="Built-in Open Media">
              <option value="archive">Internet Archive (Open Media)</option>
            </optgroup>
            {(stats?.sources ?? []).filter((s) => s.source.startsWith('custom:')).length > 0 && (
              <optgroup label="Custom Sources">
                {(stats?.sources ?? [])
                  .filter((s) => s.source.startsWith('custom:'))
                  .map((s) => (
                    <option key={s.source} value={s.source}>
                      {s.source.replace(/^custom:/, '')} ({s.count.toLocaleString()})
                    </option>
                  ))}
              </optgroup>
            )}
            {(stats?.prowlarrIndexers ?? []).length > 0 && (
              <optgroup label="Prowlarr Indexers">
                {(stats?.prowlarrIndexers ?? []).map((ix) => (
                  <option key={ix.id} value={`prowlarr:${ix.name}`}>
                    {ix.name}
                  </option>
                ))}
              </optgroup>
            )}
            {source !== 'all' &&
              source !== 'archive' &&
              !(stats?.sources ?? []).some((s) => s.source === source) &&
              !(stats?.prowlarrIndexers ?? []).some((ix) => `prowlarr:${ix.name}` === source) && (
                <option value={source}>{source.replace(/^(?:prowlarr|custom):/, '')}</option>
              )}
          </select>

          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none cursor-pointer"
          >
            {CATEGORY_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>

          <select
            value={quality}
            onChange={(e) => setQuality(e.target.value)}
            className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none cursor-pointer"
          >
            {QUALITY_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>

          <select
            value={minSeeders}
            onChange={(e) => setMinSeeders(e.target.value)}
            className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none cursor-pointer"
          >
            <option value="">Any Seeders</option>
            <option value="5">5+ Seeders</option>
            <option value="20">20+ Seeders</option>
            <option value="50">50+ Seeders</option>
            <option value="100">100+ Seeders</option>
          </select>

          <select
            value={minImdb}
            onChange={(e) => setMinImdb(e.target.value)}
            className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none cursor-pointer"
          >
            <option value="">Any IMDb</option>
            <option value="6.5">IMDb 6.5+</option>
            <option value="7">IMDb 7.0+</option>
            <option value="7.5">IMDb 7.5+</option>
            <option value="8">IMDb 8.0+</option>
          </select>

          <select
            value={sort}
            onChange={(e) => setSort(e.target.value)}
            className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none cursor-pointer"
          >
            {SORT_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                Sort: {o.label}
              </option>
            ))}
          </select>

          <span className="ml-auto text-[11px] text-zinc-400 tabular-nums">
            Showing {items.length.toLocaleString()} of {total.toLocaleString()} releases
          </span>
        </div>
      </div>

      {/* Results List */}
      {loading && items.length === 0 ? (
        <div className="py-16 flex items-center justify-center gap-2 text-xs text-zinc-400">
          <Loader2 className="w-4 h-4 animate-spin text-cyan-400" /> Searching local FTS5 index...
        </div>
      ) : items.length === 0 ? (
        <div className="py-16 text-center space-y-3 rounded-2xl bg-[#101420] border border-white/[0.07]">
          <div className="text-sm font-semibold text-zinc-200">
            {(stats?.total ?? 0) === 0 ? 'Your local torrent index is empty' : 'No indexed releases matched those filters'}
          </div>
          <div className="text-xs text-zinc-400 max-w-md mx-auto">
            {(stats?.total ?? 0) === 0
              ? 'Click Quick Sync above to index thousands of verified seeded movies, TV shows, audiobooks, eBooks, and FLAC albums into local SQLite.'
              : 'Try toggling Live Hybrid ON to pull fresh releases into your index, or loosen quality/IMDb filters.'}
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          {items.map((row) => {
            const isGrabbed = grabbedIds.has(row.infoHash);
            const isGrabbing = grabbingId === row.infoHash;
            return (
              <div
                key={row.infoHash}
                className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-[#101420] hover:bg-[#141a29] border border-white/[0.07] hover:border-cyan-400/35 transition"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  {row.posterUrl ? (
                    <img
                      src={row.posterUrl}
                      alt={row.cleanTitle}
                      loading="lazy"
                      onClick={() => openModalForRow(row)}
                      className="w-9 h-13 rounded-lg object-cover shrink-0 bg-white/5 cursor-pointer"
                    />
                  ) : (
                    <div
                      onClick={() => openModalForRow(row)}
                      className="w-9 h-13 rounded-lg bg-white/[0.04] border border-white/10 flex items-center justify-center text-[10px] font-bold uppercase text-zinc-500 shrink-0 cursor-pointer"
                    >
                      {row.category.slice(0, 3)}
                    </div>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openModalForRow(row)}
                        className="text-xs font-bold text-white hover:text-cyan-300 truncate text-left cursor-pointer max-w-full"
                      >
                        {row.cleanTitle}
                        {row.year ? ` (${row.year})` : ''}
                      </button>
                      <span className="px-1.5 py-0.2 rounded bg-white/[0.07] text-[9px] uppercase font-bold text-zinc-300">
                        {row.category}
                      </span>
                      {row.quality && (
                        <span
                          className={`px-1.5 py-0.2 rounded text-[9px] font-bold ${
                            /2160p|4K|REMUX/i.test(row.quality)
                              ? 'bg-indigo-500/25 text-indigo-200 border border-indigo-400/35'
                              : 'bg-cyan-500/15 text-cyan-200'
                          }`}
                        >
                          {row.quality}
                        </span>
                      )}
                      {row.hdr && (
                        <span className="px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-200 border border-amber-400/30 text-[9px] font-bold">
                          {row.hdr}
                        </span>
                      )}
                      {row.codec && (
                        <span className="px-1.5 py-0.2 rounded bg-white/[0.05] text-zinc-400 text-[9px] font-medium">
                          {row.codec}
                        </span>
                      )}
                      {row.imdbRating && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded bg-amber-400/15 text-amber-300 text-[10px] font-bold tabular-nums">
                          <Star className="w-2.5 h-2.5 fill-amber-300" /> {row.imdbRating}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-zinc-400 truncate mt-0.5" title={row.title}>
                      {row.title}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0">
                  <div className="hidden sm:flex flex-col items-end text-[11px] tabular-nums">
                    <span className={row.seeders >= 20 ? 'text-emerald-400 font-bold' : row.seeders > 0 ? 'text-amber-300 font-semibold' : 'text-zinc-500'}>
                      ▲ {row.seeders.toLocaleString()} seeds
                    </span>
                    <span className="text-[10px] text-zinc-400">
                      {row.sizeHuman} · {row.source}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleGrab(row)}
                    disabled={isGrabbing}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer ${
                      isGrabbed
                        ? 'bg-emerald-500/25 border border-emerald-400/40 text-emerald-200'
                        : 'bg-indigo-500 hover:bg-indigo-400 text-white'
                    }`}
                  >
                    {isGrabbing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : isGrabbed ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {isGrabbed ? 'Queued' : 'Grab'}
                  </button>
                </div>
              </div>
            );
          })}

          {page < totalPages && (
            <div ref={sentinelRef} className="flex justify-center items-center gap-2 py-5 text-xs text-zinc-400">
              {loading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin text-cyan-400" /> Auto-loading page {page + 1} of {totalPages}...
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => runSearch(page + 1, true)}
                  className="px-4 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/15 text-xs font-semibold text-zinc-300 cursor-pointer"
                >
                  Load more (Page {page + 1} of {totalPages})
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
