// COR-12: a multi-file audiobook keeps one position for the whole book (see server/src/audiobookParts.ts).
// Players work on one file at a time, so they resume at (part, offset) and report partIndex with progress.

/** Stored per-part lengths in seconds, or null when the item is not a multi-part book with known lengths. */
export function getPartDurations(extra: unknown): number[] | null {
  const raw = (extra as { partDurations?: unknown } | null | undefined)?.partDurations;
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const parts = raw.map((v) => Number(v));
  return parts.some((v) => !Number.isFinite(v) || v < 0) ? null : parts;
}

/** The part that holds a whole-book position, and the offset inside that part. */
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
