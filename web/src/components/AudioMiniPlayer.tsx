import React, { useEffect, useRef, useState } from 'react';
import { Disc3, ExternalLink, Pause, Play, RotateCcw, RotateCw, SkipBack, SkipForward, Volume2, X } from 'lucide-react';
import { apiFetch, formatDuration, getPlatformInfo, playInExternalPlayer } from '../lib/api';
import type { AudioTrack } from '../lib/types';

interface Props {
  queue: AudioTrack[];
  index: number;
  onSelectIndex: (idx: number) => void;
  onClose: () => void;
}

const RATES = [1, 1.25, 1.5, 1.75, 2];
// Progress is reported at most this often while playing; pause and track end are reported at once.
const PROGRESS_SYNC_INTERVAL_MS = 15000;

export const AudioMiniPlayer: React.FC<Props> = ({ queue, index, onSelectIndex, onClose }) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lastSyncRef = useRef<number>(0);
  const resumedTracksRef = useRef<Set<string>>(new Set());
  const track = queue[index];
  const playerName = getPlatformInfo().playerName;
  const [playing, setPlaying] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(track?.duration || 0);
  const [rateIdx, setRateIdx] = useState(0);
  const [volume, setVolume] = useState(0.9);

  useEffect(() => {
    const a = audioRef.current;
    if (!a || !track) return;
    setCurrentTime(0);
    setDuration(track.duration || 0);
    a.playbackRate = RATES[rateIdx];
    a.volume = volume;
    a.play()
      .then(() => setPlaying(true))
      .catch(() => setPlaying(false));
  }, [track?.id]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = RATES[rateIdx];
  }, [rateIdx]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.volume = volume;
  }, [volume]);

  if (!track) return null;

  const syncProgress = (pos: number, dur: number, completed?: boolean, event?: 'pause' | 'stop') => {
    if (!track.itemId) return;
    apiFetch('/api/hub/library/progress', {
      method: 'POST',
      body: JSON.stringify({
        itemId: track.itemId,
        positionSec: Math.floor(pos),
        durationSec: Math.floor(dur),
        ...(typeof completed === 'boolean' ? { completed } : {}),
        ...(event ? { event } : {}),
        // COR-12: parts of a multi-file audiobook share one itemId; the hub turns (part, offset) into a book position.
        ...(typeof track.partIndex === 'number' ? { partIndex: track.partIndex } : {}),
        source: 'web',
      }),
    }).catch(() => {});
  };

  const toggle = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) {
      a.play().then(() => setPlaying(true)).catch(() => {});
    } else {
      a.pause();
      setPlaying(false);
    }
  };

  return (
    <div className="h-[70px] sm:h-[74px] shrink-0 border-t border-white/10 bg-[#0e111a]/95 backdrop-blur-xl px-3 sm:px-5 flex items-center gap-2.5 sm:gap-5 z-30">
      <audio
        ref={audioRef}
        src={track.streamUrl}
        onTimeUpdate={(e) => {
          const t = e.currentTarget.currentTime;
          const d = e.currentTarget.duration || duration;
          setCurrentTime(t);
          if (!e.currentTarget.paused && Date.now() - lastSyncRef.current > PROGRESS_SYNC_INTERVAL_MS && t > 5) {
            lastSyncRef.current = Date.now();
            syncProgress(t, d);
          }
        }}
        onLoadedMetadata={(e) => {
          setDuration(e.currentTarget.duration || track.duration || 0);
          // Resume a book part-way through this part (set by the queue builder, applied once per track).
          if (track.startSec && track.startSec > 5 && !resumedTracksRef.current.has(track.id)) {
            resumedTracksRef.current.add(track.id);
            e.currentTarget.currentTime = track.startSec;
            setCurrentTime(track.startSec);
          }
        }}
        onPlay={() => setPlaying(true)}
        onPause={(e) => {
          setPlaying(false);
          if (e.currentTarget.ended) return; // onEnded reports the finished track
          lastSyncRef.current = Date.now();
          syncProgress(e.currentTarget.currentTime, e.currentTarget.duration || duration, undefined, 'pause');
        }}
        onEnded={(e) => {
          const d = e.currentTarget.duration || duration;
          // The end of one part of an audiobook is not the end of the book: only the last part completes it.
          const endsBook = typeof track.partIndex !== 'number' || index >= queue.length - 1;
          syncProgress(d, d, endsBook ? true : undefined, 'stop');
          if (index < queue.length - 1) {
            onSelectIndex(index + 1);
          } else {
            setPlaying(false);
          }
        }}
      />

      <div className="flex items-center gap-2.5 sm:gap-3 w-32 sm:w-64 min-w-0">
        {track.poster ? (
          <img src={track.poster} alt={track.title} className="w-11 h-11 rounded-lg object-cover bg-white/5 shrink-0" />
        ) : (
          <div className="w-11 h-11 rounded-lg bg-indigo-500/20 flex items-center justify-center shrink-0">
            <Disc3 className="w-5 h-5 text-indigo-300" />
          </div>
        )}
        <div className="min-w-0">
          <div className="text-xs font-semibold text-white truncate">{track.title}</div>
          <div className="text-[11px] text-zinc-400 truncate">
            {track.artist} {track.kind === 'audiobook' ? '· Audiobook' : ''}
          </div>
        </div>
      </div>

      <div className="flex-1 flex flex-col items-center gap-1 max-w-xl mx-auto">
        <div className="flex items-center gap-3">
          <button
            onClick={() => index > 0 && onSelectIndex(index - 1)}
            disabled={index <= 0}
            className="text-zinc-400 hover:text-white disabled:opacity-30 cursor-pointer"
          >
            <SkipBack className="w-4 h-4" />
          </button>
          <button
            onClick={() => {
              if (audioRef.current) audioRef.current.currentTime = Math.max(0, audioRef.current.currentTime - 15);
            }}
            className="text-zinc-400 hover:text-white cursor-pointer"
            title="-15s"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={toggle}
            className="w-8 h-8 rounded-full bg-white text-black flex items-center justify-center hover:scale-105 transition cursor-pointer"
          >
            {playing ? <Pause className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current ml-0.5" />}
          </button>
          <button
            onClick={() => {
              if (audioRef.current) {
                const maxDur = Number.isFinite(audioRef.current.duration) ? audioRef.current.duration : duration;
                audioRef.current.currentTime = Math.min(maxDur || Infinity, audioRef.current.currentTime + 15);
              }
            }}
            className="text-zinc-400 hover:text-white cursor-pointer"
            title="+15s"
          >
            <RotateCw className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => index < queue.length - 1 && onSelectIndex(index + 1)}
            disabled={index >= queue.length - 1}
            className="text-zinc-400 hover:text-white disabled:opacity-30 cursor-pointer"
          >
            <SkipForward className="w-4 h-4" />
          </button>
        </div>

        <div className="w-full flex items-center gap-2.5 text-[10px] text-zinc-400">
          <span className="w-10 text-right tabular-nums">{formatDuration(currentTime)}</span>
          <input
            type="range"
            min={0}
            max={Math.max(1, duration)}
            value={Math.min(currentTime, duration || 1)}
            onChange={(e) => {
              const val = Number(e.target.value);
              setCurrentTime(val);
              if (audioRef.current) audioRef.current.currentTime = val;
            }}
            className="flex-1 accent-indigo-400 h-1 cursor-pointer"
          />
          <span className="w-10 tabular-nums">{formatDuration(duration)}</span>
        </div>
      </div>

      <div className="flex items-center gap-2.5 shrink-0">
        {track.filePath && (
          <button
            onClick={() => {
              audioRef.current?.pause();
              playInExternalPlayer({
                itemId: track.itemId,
                filePath: track.filePath,
                files: queue.map((q) => q.filePath).filter(Boolean),
                title: track.title,
                resumeSec: currentTime,
                ...(typeof track.partIndex === 'number' ? { resumePart: track.partIndex } : {}),
              });
              onClose();
            }}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/35 text-indigo-200 text-[11px] font-semibold cursor-pointer"
            title={`Hand off to ${playerName}`}
          >
            <ExternalLink className="w-3 h-3" /> {playerName}
          </button>
        )}
        <button
          onClick={() => setRateIdx((r) => (r + 1) % RATES.length)}
          className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-[11px] font-medium text-zinc-200 tabular-nums cursor-pointer"
          title="Playback Speed"
        >
          {RATES[rateIdx]}x
        </button>
        <div className="flex items-center gap-1.5 w-20">
          <Volume2 className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
            className="w-full accent-indigo-400 h-1 cursor-pointer"
          />
        </div>
        <button onClick={onClose} className="text-zinc-400 hover:text-white cursor-pointer" title="Close Player">
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
};
