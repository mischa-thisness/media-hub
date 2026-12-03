import React, { useEffect, useRef } from 'react';
import { Gamepad2, X } from 'lucide-react';
import type { LocalMediaItem } from '../lib/types';

interface Props {
  game: LocalMediaItem;
  onClose: () => void;
}

// The emulator page runs third-party EmulatorJS code, so it is framed in an opaque-origin sandbox (SEC-5): no
// allow-same-origin, so it cannot call the hub API, read the local session secret or reach the native bridges.
// allow-downloads keeps EmulatorJS's save export working. The daemon sends the same sandbox as a CSP header.
const EMULATOR_SANDBOX = 'allow-scripts allow-downloads';

export const EmulatorModal: React.FC<Props> = ({ game, onClose }) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const core = game.extra?.core || 'snes';
  const system = game.extra?.system || game.subtitle || 'Retro';
  const romUrl = `/api/hub/file/${encodeURIComponent(game.id)}`;
  const fileName = (game.filePath || '').split(/[\\/]/).pop() || '';
  const iframeSrc = `/emulator.html?core=${encodeURIComponent(core)}&title=${encodeURIComponent(game.title)}`;

  // The sandboxed page cannot fetch the ROM itself (its requests carry Origin: null and are not same-origin),
  // so the SPA fetches it and hands the bytes over once the frame says it is ready.
  useEffect(() => {
    const ac = new AbortController();
    let frameReady = false;
    let sent = false;
    let payload: { rom?: ArrayBuffer; error?: string } | null = null;

    const deliver = () => {
      if (sent || !frameReady || !payload) return;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      sent = true;
      const message = { type: 'mediahub-emulator-rom', fileName, ...payload };
      // An opaque origin cannot be named as targetOrigin; the recipient is the frame this component created and
      // that just proved (origin "null", our contentWindow) it is the sandboxed player.
      win.postMessage(message, '*', payload.rom ? [payload.rom] : []);
    };

    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || event.origin !== 'null') return;
      if (event.data?.type !== 'mediahub-emulator-ready') return;
      frameReady = true;
      deliver();
    };
    window.addEventListener('message', onMessage);

    fetch(romUrl, { signal: ac.signal, credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Could not read the ROM (HTTP ${res.status}).`);
        payload = { rom: await res.arrayBuffer() };
      })
      .catch((err: unknown) => {
        if (ac.signal.aborted) return;
        payload = { error: err instanceof Error ? err.message : 'Could not read the ROM.' };
      })
      .finally(deliver);

    return () => {
      ac.abort();
      window.removeEventListener('message', onMessage);
    };
  }, [romUrl, fileName]);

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
        ref={iframeRef}
        src={iframeSrc}
        sandbox={EMULATOR_SANDBOX}
        className="flex-1 w-full border-0 bg-black"
        allow="autoplay; fullscreen; gamepad"
        title={game.title}
      />
    </div>
  );
};
