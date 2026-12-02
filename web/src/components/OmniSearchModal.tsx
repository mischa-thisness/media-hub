import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Film, Gamepad2, Headphones, Loader2, Music, Play, Search, Tv, X } from 'lucide-react';
import { apiFetch, getPlatformInfo, resolveImgSrc } from '../lib/api';
import type { DiscoverItem, LocalMediaItem } from '../lib/types';

interface Props {
  onClose: () => void;
  onSelectLocal: (item: LocalMediaItem) => void;
  onSelectDiscover: (item: DiscoverItem) => void;
}

export const OmniSearchModal: React.FC<Props> = ({ onClose, onSelectLocal, onSelectDiscover }) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const playerName = getPlatformInfo().playerName;
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [results, setResults] = useState<{
    local: LocalMediaItem[];
    movies: DiscoverItem[];
    tv: DiscoverItem[];
    audiobooks: DiscoverItem[];
    books: DiscoverItem[];
    music: DiscoverItem[];
    games: DiscoverItem[];
  } | null>(null);

  const flatEntries = React.useMemo(() => {
    if (!results) return [] as Array<{ kind: 'local'; item: LocalMediaItem } | { kind: 'discover'; item: DiscoverItem }>;
    return [
      ...results.local.map((item) => ({ kind: 'local' as const, item })),
      ...results.movies.map((item) => ({ kind: 'discover' as const, item })),
      ...results.tv.map((item) => ({ kind: 'discover' as const, item })),
      ...results.audiobooks.map((item) => ({ kind: 'discover' as const, item })),
      ...results.books.map((item) => ({ kind: 'discover' as const, item })),
      ...results.music.map((item) => ({ kind: 'discover' as const, item })),
      ...results.games.map((item) => ({ kind: 'discover' as const, item })),
    ];
  }, [results]);

  useEffect(() => {
    setActiveIdx(0);
  }, [results]);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowDown' && flatEntries.length > 0) {
        e.preventDefault();
        setActiveIdx((i) => (i + 1) % flatEntries.length);
      } else if (e.key === 'ArrowUp' && flatEntries.length > 0) {
        e.preventDefault();
        setActiveIdx((i) => (i - 1 + flatEntries.length) % flatEntries.length);
      } else if (e.key === 'Enter' && flatEntries.length > 0) {
        const pick = flatEntries[activeIdx];
        if (pick) {
          e.preventDefault();
          if (pick.kind === 'local') onSelectLocal(pick.item);
          else onSelectDiscover(pick.item);
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, flatEntries, activeIdx, onSelectLocal, onSelectDiscover]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      apiFetch(`/api/hub/discover/omni?q=${encodeURIComponent(q)}`, { signal: ctrl.signal })
        .then((d) => {
          if (!ctrl.signal.aborted) setResults(d);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setResults(null);
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setLoading(false);
        });
    }, 260);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [query]);

  const groups = results
    ? [
        { key: 'movies', label: 'Movies', icon: Film, items: results.movies },
        { key: 'tv', label: 'TV Shows', icon: Tv, items: results.tv },
        { key: 'audiobooks', label: 'Audiobooks', icon: Headphones, items: results.audiobooks },
        { key: 'books', label: 'eBooks', icon: BookOpen, items: results.books },
        { key: 'music', label: 'Music', icon: Music, items: results.music },
        { key: 'games', label: 'Games', icon: Gamepad2, items: results.games },
      ].filter((g) => g.items?.length > 0)
    : [];

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-start justify-center pt-16 px-4" onClick={onClose}>
      <div
        className="w-full max-w-3xl max-h-[78vh] rounded-2xl bg-[#101420] border border-white/15 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b border-white/10">
          <Search className="w-5 h-5 text-indigo-400 shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search everything: movies, shows, audiobooks, books, music, games, or your library..."
            className="flex-1 bg-transparent text-sm text-white placeholder:text-zinc-500 outline-none"
          />
          {loading && <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />}
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/10 text-zinc-400 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-5">
          {!results && !loading && (
            <div className="py-12 text-center text-xs text-zinc-500">
              Type at least 2 characters to search across your Local Library + all discovery catalogs simultaneously.
            </div>
          )}

          {results && results.local.length > 0 && (
            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400 px-1">
                In Your Library (Play in {playerName})
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {results.local.map((it, idx) => {
                  const isActive = flatEntries[activeIdx]?.kind === 'local' && flatEntries[activeIdx]?.item.id === it.id;
                  return (
                  <button
                    key={it.id}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => {
                      onSelectLocal(it);
                      onClose();
                    }}
                    className={`flex items-center gap-3 p-2.5 rounded-xl text-left transition cursor-pointer border ${
                      isActive
                        ? 'bg-emerald-500/[0.2] border-emerald-400/60 ring-1 ring-emerald-400/40'
                        : 'bg-emerald-500/[0.08] hover:bg-emerald-500/[0.15] border-emerald-400/20'
                    }`}
                  >
                    {it.poster ? (
                      <img
                        src={resolveImgSrc(it.poster) || ''}
                        alt={it.title}
                        loading="eager"
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                        className="w-10 h-14 rounded-lg object-cover shrink-0 bg-white/10"
                      />
                    ) : (
                      <div className="w-10 h-14 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
                        <Play className="w-4 h-4 text-emerald-300" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white truncate">{it.title}</div>
                      <div className="text-[11px] text-emerald-200/80 truncate">{it.year || it.category} · {it.videoRes || it.subtitle}</div>
                    </div>
                  </button>
                  );
                })}
              </div>
            </div>
          )}

          {groups.map((grp) => (
            <div key={grp.key} className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400 px-1 flex items-center gap-1.5">
                <grp.icon className="w-3.5 h-3.5 text-indigo-400" /> {grp.label}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {grp.items.map((it) => {
                  const img = resolveImgSrc(it.poster);
                  const flatPos = flatEntries.findIndex(
                    (e) => e.kind === 'discover' && e.item.id === it.id && e.item.title === it.title
                  );
                  const isActive = flatPos >= 0 && flatPos === activeIdx;
                  return (
                    <button
                      key={it.id + it.title}
                      onMouseEnter={() => {
                        if (flatPos >= 0) setActiveIdx(flatPos);
                      }}
                      onClick={() => {
                        onSelectDiscover(it);
                        onClose();
                      }}
                      className={`flex items-center gap-3 p-2 rounded-xl text-left transition cursor-pointer border ${
                        isActive
                          ? 'bg-indigo-500/20 border-indigo-400/60 ring-1 ring-indigo-400/40'
                          : 'bg-white/[0.03] hover:bg-white/[0.08] border-white/5'
                      }`}
                    >
                      {img ? (
                        <img
                          src={img}
                          alt={it.title}
                          loading="eager"
                          referrerPolicy="no-referrer"
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                          className="w-10 h-14 rounded-lg object-cover shrink-0 bg-white/10"
                        />
                      ) : (
                        <div className="w-10 h-14 rounded-lg bg-white/5 flex items-center justify-center shrink-0">
                          <grp.icon className="w-4 h-4 text-zinc-500" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-white truncate">{it.title}</div>
                        <div className="text-[11px] text-zinc-400 truncate">
                          {it.subtitle || it.year}
                          {it.localItemId ? ' · In Library' : ''}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          {results && results.local.length === 0 && groups.length === 0 && !loading && (
            <div className="py-12 text-center text-xs text-zinc-500">No matches found for "{query}".</div>
          )}
        </div>
      </div>
    </div>
  );
};
