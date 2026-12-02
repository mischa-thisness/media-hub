import React from 'react';
import { CheckCircle2, Clock, Film, History, Play, RefreshCw, Tv } from 'lucide-react';
import { formatDuration, getPlatformInfo, playInExternalPlayer, resolveImgSrc } from '../lib/api';
import type { PlaybackHistoryItem } from '../lib/types';

interface Props {
  items: PlaybackHistoryItem[];
  stats: { totalSessions: number; completedCount: number; totalWatchedSec: number };
  loading: boolean;
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

function formatWhen(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const diffMin = Math.floor((Date.now() - ts) / 60_000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function formatSourceBadge(source: string): string {
  const s = (source || '').toLowerCase();
  if (s === 'manual') return 'Manual';
  if (s === 'web') return 'Web Audio';
  if (s === 'mpv' || s === 'mpv.net') return 'mpv Sync';
  return 'IINA Sync';
}

export const WatchHistoryView: React.FC<Props> = ({ items, stats, loading, onRefresh, onToast }) => {
  const playerName = getPlatformInfo().playerName;
  const totalHours = (stats.totalWatchedSec / 3600).toFixed(1);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="px-3.5 py-2 rounded-xl bg-[#101420] border border-white/10 text-xs">
            <span className="text-zinc-400">Logged Sessions: </span>
            <span className="font-bold text-white tabular-nums">{stats.totalSessions}</span>
          </div>
          <div className="px-3.5 py-2 rounded-xl bg-emerald-500/10 border border-emerald-400/25 text-xs">
            <span className="text-emerald-200">Completed: </span>
            <span className="font-bold text-emerald-300 tabular-nums">{stats.completedCount}</span>
          </div>
          <div className="px-3.5 py-2 rounded-xl bg-indigo-500/10 border border-indigo-400/25 text-xs">
            <span className="text-indigo-200">Tracked Watch Time: </span>
            <span className="font-bold text-indigo-300 tabular-nums">{totalHours} hrs</span>
          </div>
        </div>
        <button
          onClick={onRefresh}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-zinc-200 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Refresh Log
        </button>
      </div>

      {items.length === 0 ? (
        <div className="p-14 rounded-3xl border border-white/10 bg-white/[0.02] text-center space-y-2">
          <History className="w-8 h-8 text-zinc-500 mx-auto" />
          <div className="text-sm font-semibold text-zinc-200">No playback history recorded yet</div>
          <p className="text-xs text-zinc-400 max-w-md mx-auto">
            Play any movie or episode in {playerName} (or mark episodes watched inside a show) and every session will appear here with full timestamp traceability.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((h) => {
            const epCode =
              h.seasonNum != null && h.episodeNum != null
                ? `S${String(h.seasonNum).padStart(2, '0')}E${String(h.episodeNum).padStart(2, '0')}`
                : '';
            const img = resolveImgSrc(h.poster);
            return (
              <div
                key={h.id}
                className="flex items-center justify-between gap-4 p-3 rounded-2xl bg-[#101420] border border-white/[0.08] hover:border-indigo-400/35 transition"
              >
                <div className="flex items-center gap-3.5 min-w-0">
                  <div className="w-24 aspect-video rounded-xl overflow-hidden bg-white/5 shrink-0 relative">
                    {img ? (
                      <img src={img} alt={h.title} className="w-full h-full object-cover" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-zinc-600">
                        {h.category === 'tv_episode' ? <Tv className="w-5 h-5" /> : <Film className="w-5 h-5" />}
                      </div>
                    )}
                    <div className="absolute bottom-0 inset-x-0 h-1 bg-black/75">
                      <div
                        className={`h-full ${h.completed ? 'bg-emerald-400' : 'bg-indigo-400'}`}
                        style={{ width: `${h.completed ? 100 : h.progressPct}%` }}
                      />
                    </div>
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      {h.showTitle && <span className="text-xs font-bold text-indigo-300">{h.showTitle}</span>}
                      {epCode && (
                        <span className="px-1.5 py-0.2 rounded bg-white/10 text-[10px] font-mono font-bold text-zinc-200">{epCode}</span>
                      )}
                      <span className="text-xs font-semibold text-white truncate">{h.title}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2.5 text-[11px] text-zinc-400">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" /> {formatWhen(h.playedAt)}
                      </span>
                      {h.completed ? (
                        <span className="inline-flex items-center gap-1 text-emerald-300 font-semibold">
                          <CheckCircle2 className="w-3 h-3" /> Completed
                        </span>
                      ) : (
                        <span className="text-amber-300 font-medium">
                          {h.progressPct}% ({formatDuration(h.positionSec)} / {formatDuration(h.durationSec)})
                        </span>
                      )}
                      <span className="px-1.5 py-0.2 rounded bg-white/[0.06] text-[10px] uppercase tracking-wider text-zinc-400">
                        {formatSourceBadge(h.source)}
                      </span>
                      {h.videoRes && <span className="text-zinc-500">{h.videoRes}</span>}
                    </div>
                  </div>
                </div>

                {h.filePath && !h.filesRemoved ? (
                  <button
                    onClick={() => {
                      playInExternalPlayer({
                        itemId: h.itemId,
                        filePath: h.filePath!,
                        title: h.showTitle ? `${h.showTitle} ${epCode} · ${h.title}` : h.title,
                        resumeSec: h.completed ? 0 : h.positionSec,
                      });
                      onToast(`Playing "${h.showTitle ? `${h.showTitle} ${epCode}` : h.title}" in ${playerName}`);
                    }}
                    className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white text-zinc-200 hover:text-black text-xs font-bold transition cursor-pointer"
                  >
                    <Play className="w-3 h-3 fill-current" /> {h.completed ? 'Rewatch' : 'Resume'}
                  </button>
                ) : (
                  <span className="shrink-0 px-2.5 py-1 rounded-xl bg-white/[0.05] border border-white/10 text-[10px] font-semibold text-zinc-400">
                    Files Removed
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
