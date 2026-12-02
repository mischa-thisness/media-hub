import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Download,
  ExternalLink,
  ListMusic,
  Loader2,
  Plus,
  Radio,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch, resolveImgSrc } from '../lib/api';
import type { CuratedPlaylistItemView, CuratedPlaylistSummary, DiscoverItem } from '../lib/types';

interface Props {
  scrollRootRef?: React.RefObject<HTMLElement | null>;
  onOpenDiscover: (item: DiscoverItem) => void;
  onToast: (msg: string) => void;
  onRefreshDownloads: () => void;
  embeddedPlaylistId?: string | null;
  initialShowImport?: boolean;
  defaultImportMediaType?: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';
  onPlaylistsChanged?: (playlists: CuratedPlaylistSummary[]) => void;
  onSelectPlaylistId?: (id: string) => void;
  onImportModalClosed?: () => void;
  onExitEmbedded?: () => void;
}

const CAT_FILTERS = [
  { id: 'all', label: 'All Lists' },
  { id: 'movie', label: 'Movies' },
  { id: 'tv', label: 'TV & Anime' },
  { id: 'books', label: 'Books & Audio' },
  { id: 'other', label: 'Music & Games' },
  { id: 'custom', label: 'Imported' },
] as const;

export const CuratedPlaylistsView: React.FC<Props> = ({
  scrollRootRef,
  onOpenDiscover,
  onToast,
  onRefreshDownloads,
  embeddedPlaylistId,
  initialShowImport = false,
  defaultImportMediaType = 'movie',
  onPlaylistsChanged,
  onSelectPlaylistId,
  onImportModalClosed,
  onExitEmbedded,
}) => {
  const isEmbedded = Boolean(embeddedPlaylistId);
  const [playlists, setPlaylists] = useState<CuratedPlaylistSummary[]>([]);
  const [catFilter, setCatFilter] = useState<(typeof CAT_FILTERS)[number]['id']>('all');
  const [selectedId, setSelectedId] = useState<string>(embeddedPlaylistId || '');
  const [activePlaylist, setActivePlaylist] = useState<CuratedPlaylistSummary | null>(null);
  const [items, setItems] = useState<CuratedPlaylistItemView[]>([]);
  const [visibleCount, setVisibleCount] = useState(24);
  const [loadingList, setLoadingList] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [matching, setMatching] = useState<'local' | 'live' | null>(null);

  const [itemFilter, setItemFilter] = useState<'all' | 'matched' | '4k' | 'unowned'>('all');
  const [itemSort, setItemSort] = useState<'rank' | 'critic' | 'imdb' | 'seeders' | 'newest'>('rank');
  const [grabbingKey, setGrabbingKey] = useState<string | null>(null);
  const [grabbedKeys, setGrabbedKeys] = useState<Set<string>>(new Set());

  // Import Modal State
  const [showImport, setShowImport] = useState(initialShowImport);
  const [importMode, setImportMode] = useState<'url' | 'paste'>('url');
  const [importName, setImportName] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [importText, setImportText] = useState('');
  const [importMediaType, setImportMediaType] = useState<'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game'>(defaultImportMediaType);
  const [importing, setImporting] = useState(false);

  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (embeddedPlaylistId) {
      setSelectedId(embeddedPlaylistId);
    }
  }, [embeddedPlaylistId]);

  useEffect(() => {
    setImportMediaType(defaultImportMediaType);
  }, [defaultImportMediaType]);

  useEffect(() => {
    if (initialShowImport) setShowImport(true);
  }, [initialShowImport]);

  const loadPlaylists = useCallback(async () => {
    const d = await apiFetch<{ playlists: CuratedPlaylistSummary[] }>('/api/hub/playlists').catch(() => null);
    if (d?.playlists) {
      setPlaylists(d.playlists);
      onPlaylistsChanged?.(d.playlists);
      if (!embeddedPlaylistId) {
        setSelectedId((cur) => cur || d.playlists[0]?.id || '');
      }
    }
  }, [embeddedPlaylistId, onPlaylistsChanged]);

  const loadPlaylistDetail = useCallback(
    async (id: string) => {
      if (!id) return;
      setLoadingList(true);
      setVisibleCount(20);
      try {
        const d = await apiFetch<{ playlist: CuratedPlaylistSummary; items: CuratedPlaylistItemView[] }>(
          `/api/hub/playlists/${encodeURIComponent(id)}?filter=${itemFilter}&sort=${itemSort}`
        );
        setActivePlaylist(d.playlist);
        setItems(d.items || []);
        setPlaylists((prev) => prev.map((p) => (p.id === d.playlist.id ? d.playlist : p)));
      } catch (err: any) {
        onToast(err.message || 'Could not load playlist');
      } finally {
        setLoadingList(false);
      }
    },
    [itemFilter, itemSort, onToast]
  );

  useEffect(() => {
    loadPlaylists();
  }, [loadPlaylists]);

  useEffect(() => {
    if (selectedId) loadPlaylistDetail(selectedId);
  }, [selectedId, loadPlaylistDetail]);

  // Automatic Infinite Scroll Progressive Loader
  useEffect(() => {
    if (visibleCount >= items.length) return;
    const node = sentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisibleCount((cur) => Math.min(items.length, cur + 20));
        }
      },
      { root: scrollRootRef?.current ?? null, rootMargin: '420px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visibleCount, items.length, scrollRootRef]);

  const handleSyncPlaylist = async () => {
    if (!selectedId) return;
    setSyncing(true);
    try {
      const res = await apiFetch<{
        playlist: CuratedPlaylistSummary;
        items: CuratedPlaylistItemView[];
        itemCount: number;
        matchedCount: number;
      }>(`/api/hub/playlists/${encodeURIComponent(selectedId)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ filter: itemFilter, sort: itemSort }),
      });
      setActivePlaylist(res.playlist);
      setItems(res.items || []);
      setPlaylists((prev) => prev.map((p) => (p.id === res.playlist.id ? res.playlist : p)));
      onToast(`Refreshed ${res.itemCount} titles (${res.matchedCount} matched in local index)`);
    } catch (err: any) {
      onToast(err.message || 'Playlist refresh failed');
    } finally {
      setSyncing(false);
    }
  };

  const handleMatchTorrents = async (live: boolean) => {
    if (!selectedId) return;
    setMatching(live ? 'live' : 'local');
    try {
      const res = await apiFetch<{
        total: number;
        matchedCount: number;
        newlyMatched: number;
        liveProbed: number;
        playlist: CuratedPlaylistSummary | null;
        items: CuratedPlaylistItemView[];
      }>(`/api/hub/playlists/${encodeURIComponent(selectedId)}/match`, {
        method: 'POST',
        body: JSON.stringify({ live, limit: 12, filter: itemFilter, sort: itemSort }),
      });
      if (res.playlist) {
        setActivePlaylist(res.playlist);
        setPlaylists((prev) => prev.map((p) => (p.id === res.playlist!.id ? res.playlist! : p)));
      }
      setItems(res.items || []);
      onToast(
        live
          ? `Live-matched ${res.matchedCount}/${res.total} titles (+${res.newlyMatched} new across ${res.liveProbed} probes)`
          : `Instant local match: ${res.matchedCount}/${res.total} titles ready to download`
      );
    } catch (err: any) {
      onToast(err.message || 'Torrent matching failed');
    } finally {
      setMatching(null);
    }
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setImporting(true);
    try {
      const payload =
        importMode === 'url'
          ? { name: importName.trim() || undefined, url: importUrl.trim(), mediaType: importMediaType }
          : { name: importName.trim() || undefined, rawText: importText.trim(), mediaType: importMediaType };
      const res = await apiFetch<{
        playlist: CuratedPlaylistSummary;
        items: CuratedPlaylistItemView[];
        itemCount: number;
        matchedCount: number;
      }>('/api/hub/playlists/import', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setPlaylists((prev) => {
        const next = [res.playlist, ...prev.filter((p) => p.id !== res.playlist.id)];
        onPlaylistsChanged?.(next);
        return next;
      });
      setSelectedId(res.playlist.id);
      onSelectPlaylistId?.(res.playlist.id);
      setActivePlaylist(res.playlist);
      setItems(res.items || []);
      setShowImport(false);
      onImportModalClosed?.();
      setImportName('');
      setImportUrl('');
      setImportText('');
      onToast(`Imported "${res.playlist.name}" (${res.itemCount} titles, ${res.matchedCount} instantly matched)`);
    } catch (err: any) {
      onToast(err.message || 'Import failed');
    } finally {
      setImporting(false);
    }
  };

  const handleDeletePlaylist = async (id: string) => {
    try {
      await apiFetch(`/api/hub/playlists/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const next = playlists.filter((p) => p.id !== id);
      setPlaylists(next);
      onPlaylistsChanged?.(next);
      if (isEmbedded) {
        onExitEmbedded?.();
      } else {
        setSelectedId(next[0]?.id || '');
      }
      onToast('Deleted imported playlist');
    } catch (err: any) {
      onToast(err.message || 'Could not delete playlist');
    }
  };

  const handleGrabItem = async (e: React.MouseEvent, it: CuratedPlaylistItemView) => {
    e.stopPropagation();
    if (!it.bestMagnet && !it.bestTorrentUrl) return;
    setGrabbingKey(it.itemKey);
    try {
      await apiFetch('/api/hub/download/torrent', {
        method: 'POST',
        body: JSON.stringify({
          magnetUrl: it.bestMagnet || undefined,
          downloadUrl: it.bestTorrentUrl || undefined,
          mediaType: it.mediaType,
          title: it.title,
        }),
      });
      setGrabbedKeys((prev) => new Set(prev).add(it.itemKey));
      onToast(`Queued "${it.title}" (${it.bestQuality || 'Best'}) in Transmission`);
      onRefreshDownloads();
    } catch (err: any) {
      onToast(err.message || 'Download failed');
    } finally {
      setGrabbingKey(null);
    }
  };

  const openItemModal = (it: CuratedPlaylistItemView) => {
    onOpenDiscover({
      id: it.tmdbId ? `${it.mediaType}-${it.tmdbId}` : `pl-${it.itemKey}`,
      tmdbId: it.tmdbId ?? undefined,
      mediaType: it.mediaType,
      title: it.title,
      subtitle: it.authorOrCreator || it.criticSource || it.year,
      year: it.year,
      overview: it.overview,
      rating: it.imdbRating ?? (it.criticScore ? Number((it.criticScore / 10).toFixed(1)) : null),
      poster: it.poster,
      backdrop: it.backdrop,
      localItemId: it.localItemId,
      isRemote: it.isRemote,
      sourceLabel: it.sourceLabel,
      watched: it.watched,
      seeders: it.bestSeeders || undefined,
      size: it.bestSizeBytes || undefined,
      indexer: it.bestSource || undefined,
      magnetUrl: it.bestMagnet || undefined,
      downloadUrl: it.bestTorrentUrl || undefined,
      query:
        it.mediaType === 'book' || it.mediaType === 'audiobook'
          ? `${it.title} ${it.authorOrCreator}`.trim()
          : `${it.title} ${it.year}`.trim(),
    });
  };

  const visiblePlaylists = playlists.filter((p) => {
    if (catFilter === 'all') return true;
    if (catFilter === 'custom') return !p.isBuiltin;
    if (catFilter === 'movie') return p.mediaType === 'movie' || p.mediaType === 'mixed';
    if (catFilter === 'tv') return p.mediaType === 'tv';
    if (catFilter === 'books') return p.mediaType === 'book' || p.mediaType === 'audiobook';
    return p.mediaType === 'music' || p.mediaType === 'game';
  });

  const shownItems = items.slice(0, visibleCount);

  return (
    <div className="space-y-4">
      {/* Top Category Strip + Import CTA (shown only in standalone mode) */}
      {!isEmbedded && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {CAT_FILTERS.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setCatFilter(c.id)}
                className={`shrink-0 px-3 py-1.5 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                  catFilter === c.id
                    ? 'bg-indigo-500/25 border-indigo-400/50 text-indigo-100'
                    : 'bg-white/[0.03] hover:bg-white/[0.07] border-white/10 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setShowImport(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-gradient-to-r from-indigo-500 to-cyan-500 hover:from-indigo-400 hover:to-cyan-400 text-white text-xs font-bold shadow-md shadow-indigo-500/20 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> Import External List
          </button>
        </div>
      )}

      {/* Main Split (or Full-Width Embedded Pane) */}
      <div className={isEmbedded ? 'space-y-4' : 'grid grid-cols-1 lg:grid-cols-12 gap-4 items-start'}>
        {/* Playlist Rail (standalone mode only) */}
        {!isEmbedded && (
          <div className="lg:col-span-3 space-y-1.5 max-h-[72vh] overflow-y-auto pr-1">
            {visiblePlaylists.map((pl) => {
              const active = pl.id === selectedId;
              return (
                <button
                  key={pl.id}
                  type="button"
                  onClick={() => setSelectedId(pl.id)}
                  className={`w-full text-left p-3 rounded-xl border transition cursor-pointer ${
                    active
                      ? 'bg-indigo-500/15 border-indigo-400/45 shadow-md'
                      : 'bg-[#101420] hover:bg-[#141a29] border-white/[0.07]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="px-1.5 py-0.2 rounded bg-white/[0.08] text-[9px] font-bold uppercase tracking-wide text-cyan-200">
                      {pl.badge || pl.sourceType}
                    </span>
                    {pl.itemCount > 0 && (
                      <span
                        className={`text-[10px] font-semibold tabular-nums ${
                          pl.matchedCount > 0 ? 'text-emerald-400' : 'text-zinc-400'
                        }`}
                      >
                        {pl.matchedCount}/{pl.itemCount} seeded
                      </span>
                    )}
                  </div>
                  <div className="text-xs font-bold text-white mt-1 line-clamp-1">{pl.name}</div>
                  <div className="text-[10px] text-zinc-400 mt-0.5 line-clamp-2">{pl.description}</div>
                </button>
              );
            })}
          </div>
        )}

        {/* Active Playlist Pane */}
        <div className={`${isEmbedded ? '' : 'lg:col-span-9'} space-y-4 min-w-0`}>
          {activePlaylist && (
            <div className="p-4 rounded-2xl bg-[#101420] border border-white/10 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <ListMusic className="w-4 h-4 text-indigo-400 shrink-0" />
                    <h2 className="text-base font-extrabold text-white">{activePlaylist.name}</h2>
                    <span className="px-2 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-400/30 text-[10px] font-bold text-indigo-200">
                      {activePlaylist.badge}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/30 text-[10px] font-bold text-emerald-300 tabular-nums">
                      {activePlaylist.matchedCount} / {activePlaylist.itemCount} Torrent-Matched
                    </span>
                  </div>
                  <p className="text-xs text-zinc-400">{activePlaylist.description}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleSyncPlaylist}
                    disabled={syncing}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/[0.08] hover:bg-white/15 text-xs font-semibold text-zinc-100 cursor-pointer disabled:opacity-50"
                  >
                    {syncing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                    Refresh List
                  </button>
                  <button
                    type="button"
                    onClick={() => handleMatchTorrents(false)}
                    disabled={matching !== null}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/35 text-xs font-bold text-cyan-200 cursor-pointer disabled:opacity-50"
                    title="Instant 0ms match against your local SQLite FTS5 torrent index"
                  >
                    {matching === 'local' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                    Match Local
                  </button>
                  <button
                    type="button"
                    onClick={() => handleMatchTorrents(true)}
                    disabled={matching !== null}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
                    title="Probe Prowlarr + your configured Custom Sources for unmatched titles and save hits to local index"
                  >
                    {matching === 'live' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Radio className="w-3.5 h-3.5" />}
                    Live Match
                  </button>
                  {isEmbedded && (
                    <button
                      type="button"
                      onClick={() => setShowImport(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-400/35 text-xs font-semibold text-indigo-100 cursor-pointer"
                      title="Import custom external list"
                    >
                      <Plus className="w-3.5 h-3.5" /> Import
                    </button>
                  )}
                  {!activePlaylist.isBuiltin && (
                    <button
                      type="button"
                      onClick={() => handleDeletePlaylist(activePlaylist.id)}
                      className="p-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/30 border border-rose-400/25 text-rose-300 cursor-pointer"
                      title="Delete imported list"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {isEmbedded && onExitEmbedded && (
                    <button
                      type="button"
                      onClick={onExitEmbedded}
                      className="p-1.5 rounded-xl bg-white/[0.06] hover:bg-white/15 border border-white/10 text-zinc-300 hover:text-white cursor-pointer"
                      title="Close curated list"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Filter & Sort Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/[0.07]">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      { id: 'all', label: 'All' },
                      { id: 'matched', label: 'Ready to Download' },
                      { id: '4k', label: '4K / HDR' },
                      { id: 'unowned', label: 'Not In Library' },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setItemFilter(f.id)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                        itemFilter === f.id
                          ? 'bg-indigo-500/25 border border-indigo-400/40 text-indigo-100'
                          : 'bg-white/[0.04] text-zinc-400 hover:text-zinc-200 border border-transparent'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                <select
                  value={itemSort}
                  onChange={(e) => setItemSort(e.target.value as any)}
                  className="px-3 py-1 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none cursor-pointer"
                >
                  <option value="rank">Sort: Playlist Rank</option>
                  <option value="critic">Sort: Highest Critic Score</option>
                  <option value="imdb">Sort: Highest IMDb ★</option>
                  <option value="seeders">Sort: Most Seeders</option>
                  <option value="newest">Sort: Newest Year</option>
                </select>
              </div>
            </div>
          )}

          {loadingList ? (
            <div className="py-20 flex items-center justify-center gap-2 text-xs text-zinc-400">
              <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading &amp; enriching critic playlist...
            </div>
          ) : items.length === 0 ? (
            <div className="py-16 text-center rounded-2xl bg-[#101420] border border-white/[0.07] space-y-2">
              <div className="text-xs font-semibold text-zinc-300">No items match the current filter.</div>
              <div className="text-[11px] text-zinc-500">
                Try switching filter to &ldquo;All&rdquo; or click &ldquo;Live Match&rdquo; to scan Prowlarr &amp; Custom Sources.
              </div>
            </div>
          ) : (
            <>
              <div className={isEmbedded ? 'grid gap-4 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8' : 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-3.5'}>
                {shownItems.map((it) => {
                  const imgSrc = resolveImgSrc(it.poster);
                  const isGrabbed = grabbedKeys.has(it.itemKey);
                  const isGrabbing = grabbingKey === it.itemKey;
                  return (
                    <div
                      key={it.itemKey}
                      onClick={() => openItemModal(it)}
                      className="group rounded-2xl overflow-hidden bg-[#101420] border border-white/[0.08] hover:border-indigo-400/50 transition flex flex-col cursor-pointer"
                    >
                      <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                        <div className="w-full h-full flex flex-col items-center justify-center p-3 text-center bg-gradient-to-br from-indigo-950/40 to-transparent">
                          <Sparkles className="w-5 h-5 text-indigo-400/70 mb-1.5" />
                          <span className="text-[11px] font-semibold text-zinc-200 line-clamp-3">{it.title}</span>
                          {it.authorOrCreator && (
                            <span className="text-[10px] text-zinc-400 mt-1 line-clamp-1">{it.authorOrCreator}</span>
                          )}
                        </div>
                        {imgSrc && (
                          <img
                            src={imgSrc}
                            alt={it.title}
                            loading="lazy"
                            referrerPolicy="no-referrer"
                            onError={(e) => {
                              e.currentTarget.style.display = 'none';
                            }}
                            className="absolute inset-0 w-full h-full object-cover group-hover:scale-105 transition duration-300"
                          />
                        )}

                        <div className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/80 text-[10px] font-extrabold text-zinc-200 tabular-nums">
                          #{it.position}
                        </div>

                        {it.criticSource && (
                          <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-emerald-600/90 text-[10px] font-extrabold text-white shadow max-w-[115px] truncate">
                            {it.criticSource}
                          </div>
                        )}

                        {it.localItemId && (
                          <div className="absolute bottom-2 left-2 px-1.5 py-0.5 rounded bg-emerald-400 text-[9px] font-black text-black shadow">
                            {it.watched ? '✓ WATCHED' : it.isRemote && it.sourceLabel ? `ON ${it.sourceLabel.toUpperCase()}` : 'IN LIBRARY'}
                          </div>
                        )}

                        {it.imdbRating && (
                          <div className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/80 text-[10px] font-bold text-amber-300 flex items-center gap-0.5">
                            <Star className="w-2.5 h-2.5 fill-amber-300" /> {it.imdbRating}
                          </div>
                        )}
                      </div>

                      <div className="p-2.5 flex-1 flex flex-col justify-between gap-2">
                        <div>
                          <div className="text-xs font-bold text-white line-clamp-1" title={it.title}>
                            {it.title}
                          </div>
                          <div className="text-[10px] text-zinc-400 line-clamp-1 mt-0.5">
                            {[it.year, it.authorOrCreator].filter(Boolean).join(' · ') || it.mediaType}
                          </div>
                        </div>

                        {it.torrentStatus === 'matched' ? (
                          <div className="space-y-1.5 pt-1 border-t border-white/[0.06]">
                            <div className="flex items-center justify-between gap-1 text-[10px]">
                              <span className="text-emerald-300 font-bold truncate">
                                {it.bestQuality || 'Seeded'} · ▲ {it.bestSeeders}
                              </span>
                              <span className="text-zinc-400 shrink-0">{it.bestSizeHuman}</span>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => handleGrabItem(e, it)}
                              disabled={isGrabbing}
                              className={`w-full inline-flex items-center justify-center gap-1 py-1.5 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                                isGrabbed
                                  ? 'bg-emerald-500/25 border border-emerald-400/40 text-emerald-200'
                                  : 'bg-indigo-500 hover:bg-indigo-400 text-white'
                              }`}
                            >
                              {isGrabbing ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : isGrabbed ? (
                                <Check className="w-3 h-3" />
                              ) : (
                                <Download className="w-3 h-3" />
                              )}
                              {isGrabbed ? 'Queued' : 'Grab Best'}
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-1 pt-1 border-t border-white/[0.06] text-[10px] text-zinc-500">
                            <span>{it.torrentStatus === 'unavailable' ? 'No torrent hit' : 'Click to search'}</span>
                            {it.externalUrl && (
                              <a
                                href={it.externalUrl}
                                target="_blank"
                                rel="noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="text-zinc-400 hover:text-white"
                                title="Open source review/list page"
                              >
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {visibleCount < items.length && (
                <div ref={sentinelRef} className="flex justify-center items-center gap-2 py-4 text-xs text-zinc-400">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                  Showing {shownItems.length} of {items.length} — auto-loading more as you scroll...
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Import External List Modal */}
      {showImport && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => {
            setShowImport(false);
            onImportModalClosed?.();
          }}
        >
          <div
            className="w-full max-w-lg rounded-2xl bg-[#101420] border border-white/15 p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="text-sm font-extrabold text-white flex items-center gap-2">
                <Plus className="w-4 h-4 text-cyan-400" /> Import External Playlist or Critic List
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowImport(false);
                  onImportModalClosed?.();
                }}
                className="text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center gap-1.5 bg-white/[0.04] p-1 rounded-xl border border-white/10">
              <button
                type="button"
                onClick={() => setImportMode('url')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                  importMode === 'url' ? 'bg-indigo-500 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                Import by URL
              </button>
              <button
                type="button"
                onClick={() => setImportMode('paste')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                  importMode === 'paste' ? 'bg-indigo-500 text-white' : 'text-zinc-400 hover:text-white'
                }`}
              >
                Paste CSV / JSON / Titles
              </button>
            </div>

            <form onSubmit={handleImportSubmit} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Playlist Name (optional)</label>
                  <input
                    value={importName}
                    onChange={(e) => setImportName(e.target.value)}
                    placeholder="e.g. Sight & Sound 2022"
                    className="w-full px-3 py-2 rounded-xl bg-white/[0.05] border border-white/10 text-xs text-white outline-none focus:border-indigo-400"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Default Media Type</label>
                  <select
                    value={importMediaType}
                    onChange={(e) => setImportMediaType(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-xl bg-[#141928] border border-white/10 text-xs text-white outline-none cursor-pointer"
                  >
                    <option value="movie">Movies</option>
                    <option value="tv">TV Shows</option>
                    <option value="book">eBooks</option>
                    <option value="audiobook">Audiobooks</option>
                    <option value="music">Music</option>
                    <option value="game">Games</option>
                  </select>
                </div>
              </div>

              {importMode === 'url' ? (
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">External List URL</label>
                  <input
                    required
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                    placeholder="https://mdblist.com/lists/... or themoviedb.org/list/... or goodreads.com/list/show/..."
                    className="w-full px-3 py-2 rounded-xl bg-white/[0.05] border border-white/10 text-xs text-white outline-none focus:border-indigo-400"
                  />
                  <p className="text-[10px] text-zinc-500 mt-1.5 leading-relaxed">
                    Supports <strong>MDBList</strong> (mirrors Letterboxd, Trakt, IMDb, RT, Criterion), <strong>TMDB Public Lists</strong>, <strong>Goodreads Lists</strong>, <strong>Rotten Tomatoes Browse</strong>, <strong>Book Marks</strong>, and any <strong>RSS/JSON</strong> feed.
                  </p>
                </div>
              ) : (
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Letterboxd CSV, IMDb CSV, JSON, or Plain Titles</label>
                  <textarea
                    required
                    rows={6}
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                    placeholder={"Dune: Part Two (2024)\nSeverance (2022)\nProject Hail Mary - Andy Weir\n— or paste exported Letterboxd / IMDb CSV directly"}
                    className="w-full px-3 py-2 rounded-xl bg-white/[0.05] border border-white/10 text-xs text-white font-mono outline-none focus:border-indigo-400"
                  />
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setShowImport(false);
                    onImportModalClosed?.();
                  }}
                  className="px-3.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/10 text-xs text-zinc-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={importing}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {importing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                  {importing ? 'Importing & Matching...' : 'Import & Match Torrents'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
