import React from 'react';
import { Gamepad2, X } from 'lucide-react';
import type { LocalMediaItem } from '../lib/types';

interface Props {
  game: LocalMediaItem;
  onClose: () => void;
}

export const EmulatorModal: React.FC<Props> = ({ game, onClose }) => {
  const core = game.extra?.core || 'snes';
  const system = game.extra?.system || game.subtitle || 'Retro';
  const romUrl = `/api/hub/file/${encodeURIComponent(game.id)}`;
  const iframeSrc = `/emulator.html?core=${encodeURIComponent(core)}&rom=${encodeURIComponent(romUrl)}&title=${encodeURIComponent(game.title)}`;

  return (
    <div className="fixed inset-0 z-50 bg-black/92 backdrop-blur-lg flex flex-col">
      <div className="flex items-center justify-between px-6 py-3.5 border-b border-white/10 bg-[#0d1018]">
        <div className="flex items-center gap-2.5">
          <Gamepad2 className="w-4 h-4 text-indigo-400" />
          <span className="text-sm font-semibold text-white">{game.title}</span>
          <span className="px-2 py-0.5 text-[10px] font-medium rounded bg-indigo-500/20 text-indigo-300">
            {system} · Inline EmulatorJS
          </span>
        </div>
        <button
          onClick={onClose}
          className="p-1.5 rounded-lg bg-white/10 hover:bg-rose-500/80 text-zinc-200 transition cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <iframe
        src={iframeSrc}
        className="flex-1 w-full border-0 bg-black"
        allow="autoplay; fullscreen; gamepad"
        title={game.title}
      />
    </div>
  );
};
