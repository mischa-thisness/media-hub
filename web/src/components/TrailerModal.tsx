import React, { useEffect } from 'react';
import { ExternalLink, Film, X } from 'lucide-react';

interface Props {
  trailerKey: string;
  title: string;
  onClose: () => void;
}

export const TrailerModal: React.FC<Props> = ({ trailerKey, title, onClose }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/88 backdrop-blur-md flex items-center justify-center p-4 sm:p-8"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl rounded-2xl overflow-hidden bg-[#0b0e16] border border-white/15 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 bg-[#0e121d]">
          <div className="flex items-center gap-2 min-w-0">
            <Film className="w-4 h-4 text-indigo-400 shrink-0" />
            <span className="text-xs font-bold text-white truncate">{title} — Official Trailer</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href={`https://www.youtube.com/watch?v=${trailerKey}`}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] text-zinc-200 transition"
            >
              <ExternalLink className="w-3 h-3" /> YouTube
            </a>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close trailer"
              className="p-1.5 rounded-lg bg-white/10 hover:bg-rose-500 text-zinc-200 hover:text-white transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="aspect-video w-full bg-black">
          <iframe
            src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(trailerKey)}?autoplay=1&rel=0&modestbranding=1`}
            title={`${title} Trailer`}
            className="w-full h-full border-0"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen"
            allowFullScreen
          />
        </div>
      </div>
    </div>
  );
};
