import React, { useEffect, useState } from 'react';
import { BookOpen, ChevronLeft, ChevronRight, FolderOpen, List, Loader2, Minus, Plus, X } from 'lucide-react';
import { apiFetch, getPlatformInfo, isAndroidNativeShell, revealInFileManager } from '../lib/api';
import type { LocalMediaItem } from '../lib/types';

interface Props {
  book: LocalMediaItem;
  onClose: () => void;
}

export const EbookReaderModal: React.FC<Props> = ({ book, onClose }) => {
  const fileManager = getPlatformInfo().fileManagerLabel;
  const onAndroid = isAndroidNativeShell();
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<any>(null);
  const [chapterIdx, setChapterIdx] = useState(0);
  const [fontSize, setFontSize] = useState(17);
  const [sepia, setSepia] = useState(false);
  const [showChapters, setShowChapters] = useState(false);

  useEffect(() => {
    setLoading(true);
    apiFetch(`/api/hub/library/ebook/${encodeURIComponent(book.id)}`)
      .then((d) => setData(d))
      .catch(() => setData(null))
      .finally(() => setLoading(false));
  }, [book.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const chapters: Array<{ index: number; title: string; text: string }> = data?.chapters ?? [];
  const current = chapters[chapterIdx];

  return (
    <div className="fixed inset-0 z-50 bg-black/95 backdrop-blur-xl flex flex-col">
      {/* Reader Header */}
      <div className="flex items-center justify-between px-6 py-3.5 border-b border-white/10 bg-[#0d1018]">
        <div className="flex items-center gap-2.5 min-w-0">
          <BookOpen className="w-4 h-4 text-emerald-400 shrink-0" />
          <span className="text-sm font-semibold text-white truncate">{book.title}</span>
          {book.subtitle && <span className="text-xs text-zinc-400 truncate">· {book.subtitle}</span>}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {data?.format === 'epub' && (
            <>
              <button
                onClick={() => setShowChapters((v) => !v)}
                className="md:hidden p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-200 cursor-pointer"
                title="Chapters"
              >
                <List className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setSepia((s) => !s)}
                className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200 cursor-pointer"
              >
                {sepia ? 'Dark' : 'Sepia'}
              </button>
              <button
                onClick={() => setFontSize((f) => Math.max(13, f - 1))}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-200 cursor-pointer"
                title="Smaller Text"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setFontSize((f) => Math.min(26, f + 1))}
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-200 cursor-pointer"
                title="Larger Text"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </>
          )}
          {!onAndroid && (
            <button
              onClick={() => revealInFileManager(book.filePath)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-zinc-200 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" /> {fileManager}
            </button>
          )}
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg bg-white/10 hover:bg-rose-500/80 text-zinc-200 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Reader Surface */}
      {loading ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-sm text-zinc-400">
          <Loader2 className="w-5 h-5 animate-spin text-emerald-400" /> Opening book...
        </div>
      ) : data?.format === 'pdf' ? (
        <iframe src={data.pdfUrl} className="flex-1 w-full border-0 bg-[#14161e]" title={book.title} />
      ) : data?.format === 'epub' && chapters.length > 0 ? (
        <div className="flex-1 flex min-h-0 overflow-hidden relative">
          {/* Chapter Sidebar (always visible md+, toggleable drawer on mobile) */}
          <aside
            className={`${
              showChapters ? 'fixed inset-y-14 left-0 z-20 w-72 shadow-2xl' : 'hidden'
            } md:static md:block md:w-64 shrink-0 border-r border-white/10 bg-[#0c0f16] overflow-y-auto p-3 space-y-1`}
          >
            <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 px-2 pb-1">
              Chapters ({chapters.length})
            </div>
            {chapters.map((ch, idx) => (
              <button
                key={idx}
                onClick={() => {
                  setChapterIdx(idx);
                  setShowChapters(false);
                }}
                className={`w-full text-left px-3 py-2 rounded-lg text-xs truncate cursor-pointer transition ${
                  idx === chapterIdx ? 'bg-indigo-500/25 text-white font-semibold' : 'text-zinc-400 hover:bg-white/5 hover:text-zinc-200'
                }`}
              >
                {ch.title}
              </button>
            ))}
          </aside>

          {/* Page Body */}
          <div
            className={`flex-1 overflow-y-auto px-5 sm:px-10 py-6 sm:py-10 transition-colors ${
              sepia ? 'bg-[#f4ecd8] text-[#2c241b]' : 'bg-[#0e1118] text-zinc-200'
            }`}
          >
            <article className="max-w-2xl mx-auto space-y-5 leading-relaxed select-text" style={{ fontSize: `${fontSize}px`, fontFamily: 'Georgia, "New York", serif' }}>
              <h2 className="text-2xl font-bold mb-6">{current?.title}</h2>
              {(current?.text || '').split(/\n\n+/).map((para, i) => (
                <p key={i}>{para}</p>
              ))}
            </article>
            <div className="max-w-2xl mx-auto mt-12 pt-6 border-t border-current/15 flex items-center justify-between text-xs">
              <button
                disabled={chapterIdx <= 0}
                onClick={() => setChapterIdx((i) => Math.max(0, i - 1))}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-current/10 disabled:opacity-30 cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" /> Previous
              </button>
              <span className="opacity-60">
                Section {chapterIdx + 1} of {chapters.length}
              </span>
              <button
                disabled={chapterIdx >= chapters.length - 1}
                onClick={() => setChapterIdx((i) => Math.min(chapters.length - 1, i + 1))}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-lg bg-current/10 disabled:opacity-30 cursor-pointer"
              >
                Next <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center p-8">
          <p className="text-sm text-zinc-200">This format ({data?.format || 'book'}) opens best in Calibre or your system eBook reader.</p>
          <button
            onClick={() => revealInFileManager(book.filePath)}
            className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-semibold cursor-pointer"
          >
            Reveal in {fileManager}
          </button>
        </div>
      )}
    </div>
  );
};
