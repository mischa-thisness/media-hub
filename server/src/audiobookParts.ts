/**
 * Part-aware playback progress for multi-file audiobooks (COR-12).
 *
 * A chapter-per-file audiobook is one library item with `extra.files` (and, since COR-12, the length
 * of every part in `extra.partDurations`). playback_state keeps ONE position for the whole book:
 * `position_sec` is the offset into the book (all earlier parts plus the offset in the current part)
 * and `duration_sec` is the length of the whole book. That keeps Continue Listening, Up Next, peer
 * sync and the 88 % completion rule working unchanged.
 *
 * Players only know the current file, so they post `partIndex` (0-based) with the position and
 * duration of that part; resolvePartProgress() turns that into the book position. Players resume
 * with splitBookPosition(), which maps a book position back to (part, offset).
 */

export interface PartProgressInput {
  positionSec: number;
  durationSec: number;
  completed?: boolean;
  partIndex?: number | null;
}

export interface PartProgress {
  positionSec: number;
  durationSec: number;
  completed?: boolean;
}

/** Stored per-part lengths, or null when the item is not a multi-part book with known part lengths. */
export function getPartDurations(extra: unknown): number[] | null {
  const raw = (extra as { partDurations?: unknown } | null | undefined)?.partDurations;
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const parts = raw.map((v) => Number(v));
  if (parts.some((v) => !Number.isFinite(v) || v < 0)) return null;
  return parts;
}

/** Number of files in the book: the stored file list, a peer's fileCount, or the part lengths. */
export function getPartCount(extra: unknown): number {
  const e = (extra ?? {}) as { files?: unknown; fileCount?: unknown; partDurations?: unknown };
  if (Array.isArray(e.files) && e.files.length > 0) return e.files.length;
  const fileCount = Number(e.fileCount);
  if (Number.isInteger(fileCount) && fileCount > 0) return fileCount;
  if (Array.isArray(e.partDurations) && e.partDurations.length > 0) return e.partDurations.length;
  return 1;
}

/** Maps a position in the whole book back to the part that holds it and the offset inside that part. */
export function splitBookPosition(extra: unknown, positionSec: number): { partIndex: number; offsetSec: number } {
  const pos = Math.max(0, Number(positionSec) || 0);
  const parts = getPartDurations(extra);
  if (!parts) return { partIndex: 0, offsetSec: pos };
  let start = 0;
  for (let i = 0; i < parts.length; i++) {
    const len = parts[i];
    if (pos < start + len || i === parts.length - 1) {
      return { partIndex: i, offsetSec: Math.max(0, Math.min(pos - start, len || pos - start)) };
    }
    start += len;
  }
  return { partIndex: 0, offsetSec: pos };
}

/**
 * Turns a player's progress post into the book-level progress to store. Single-file items pass
 * through unchanged. For a multi-part book:
 *  - with partIndex and known part lengths: position = earlier parts + offset, duration = whole book;
 *  - completed=true counts only from the last part (finishing chapter 1 does not finish the book);
 *  - without known part lengths (the book was scanned before COR-12 and not rescanned yet) the
 *    duration is withheld so the hub cannot judge the book complete from one part's length;
 *  - an old player that sends no partIndex reports a position inside an unknown part: its
 *    completed flag is ignored and completion is judged on the whole book's length only.
 */
export function resolvePartProgress(extra: unknown, input: PartProgressInput): PartProgress {
  const pos = Math.max(0, Number(input.positionSec) || 0);
  const dur = Math.max(0, Number(input.durationSec) || 0);
  const partCount = getPartCount(extra);
  if (partCount < 2) return { positionSec: pos, durationSec: dur, completed: input.completed };

  const parts = getPartDurations(extra);
  const partsKnown = parts !== null && parts.length === partCount;
  const total = partsKnown ? parts!.reduce((a, b) => a + b, 0) : 0;
  const idx = Number(input.partIndex);
  const hasPart = input.partIndex !== undefined && input.partIndex !== null && Number.isInteger(idx) && idx >= 0 && idx < partCount;

  if (!hasPart) {
    return { positionSec: pos, durationSec: total, completed: input.completed === false ? false : undefined };
  }

  const isLast = idx === partCount - 1;
  const completed = input.completed === true && !isLast ? undefined : input.completed;
  if (!partsKnown) {
    // Only the last part's own length says anything about the end of the book.
    return { positionSec: pos, durationSec: isLast ? dur : 0, completed };
  }
  const start = parts!.slice(0, idx).reduce((a, b) => a + b, 0);
  const partLen = parts![idx] > 0 ? parts![idx] : dur;
  const offset = partLen > 0 ? Math.min(pos, partLen) : pos;
  const bookPos = completed === true && isLast ? total : start + offset;
  return { positionSec: bookPos, durationSec: total, completed };
}
