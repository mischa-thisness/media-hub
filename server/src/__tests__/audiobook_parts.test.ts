import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getPartCount, getPartDurations, resolvePartProgress, splitBookPosition } from '../audiobookParts.js';

// COR-12: a chapter-per-file audiobook is one item; its progress is a position in the whole book.
const book = { files: ['/m/a/01.mp3', '/m/a/02.mp3', '/m/a/03.mp3'], partDurations: [600, 900, 300] };

describe('multi-file audiobook progress (COR-12)', () => {
  it('reads part lengths and counts', () => {
    assert.deepEqual(getPartDurations(book), [600, 900, 300]);
    assert.equal(getPartCount(book), 3);
    assert.equal(getPartCount({ fileCount: 4 }), 4);
    assert.equal(getPartCount({}), 1);
    assert.equal(getPartDurations({ partDurations: [600] }), null);
    assert.equal(getPartDurations({ partDurations: [600, 'x'] }), null);
  });

  it('turns (part, offset) into a position in the whole book', () => {
    assert.deepEqual(resolvePartProgress(book, { positionSec: 120, durationSec: 900, partIndex: 1 }), {
      positionSec: 720,
      durationSec: 1800,
      completed: undefined,
    });
  });

  it('does not complete the book when part 1 ends', () => {
    const r = resolvePartProgress(book, { positionSec: 600, durationSec: 600, completed: true, partIndex: 0 });
    assert.equal(r.completed, undefined);
    assert.equal(r.positionSec, 600);
    assert.equal(r.durationSec, 1800);
    // 600 / 1800 is far below the 88 % completion threshold the hub applies.
    assert.ok(r.positionSec / r.durationSec < 0.88);
  });

  it('completes the book at the end of the last part', () => {
    assert.deepEqual(resolvePartProgress(book, { positionSec: 300, durationSec: 300, completed: true, partIndex: 2 }), {
      positionSec: 1800,
      durationSec: 1800,
      completed: true,
    });
  });

  it('ignores an old player\'s per-part completion when no partIndex is sent', () => {
    const r = resolvePartProgress(book, { positionSec: 590, durationSec: 600, completed: true });
    assert.equal(r.completed, undefined);
    assert.equal(r.durationSec, 1800);
  });

  it('withholds the duration until the book has been rescanned with part lengths', () => {
    const legacy = { files: book.files };
    assert.equal(resolvePartProgress(legacy, { positionSec: 590, durationSec: 600, partIndex: 0 }).durationSec, 0);
    assert.equal(resolvePartProgress(legacy, { positionSec: 290, durationSec: 300, partIndex: 2 }).durationSec, 300);
  });

  it('passes single-file items through unchanged', () => {
    assert.deepEqual(resolvePartProgress({ files: ['/m/b.m4b'] }, { positionSec: 50, durationSec: 100, completed: true }), {
      positionSec: 50,
      durationSec: 100,
      completed: true,
    });
  });

  it('maps a book position back to the part and offset to resume at', () => {
    assert.deepEqual(splitBookPosition(book, 0), { partIndex: 0, offsetSec: 0 });
    assert.deepEqual(splitBookPosition(book, 720), { partIndex: 1, offsetSec: 120 });
    assert.deepEqual(splitBookPosition(book, 1500), { partIndex: 2, offsetSec: 0 });
    assert.deepEqual(splitBookPosition(book, 5000), { partIndex: 2, offsetSec: 300 });
    assert.deepEqual(splitBookPosition({ files: book.files }, 42), { partIndex: 0, offsetSec: 42 });
  });
});
