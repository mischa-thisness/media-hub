import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

// COR-42: the scout's "today" is the local calendar day, not the UTC one. Pin a zone west of UTC
// and isolate the data dir before importing anything that opens the database.
process.env.TZ = 'America/Los_Angeles';
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-scout-test-'));
process.env.MEDIAHUB_DATA_DIR = path.join(TEST_ROOT, 'data');
fs.mkdirSync(process.env.MEDIAHUB_DATA_DIR, { recursive: true });
process.env.NODE_ENV = 'test';

describe('scout calendar dates (COR-42)', () => {
  after(() => {
    try {
      fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    } catch {}
  });

  it('uses the local calendar day near midnight UTC', async () => {
    const { localDateString } = await import('../scout.js');
    // 03:30 UTC on Jan 2 is still the evening of Jan 1 in Los Angeles.
    const d = new Date(Date.UTC(2026, 0, 2, 3, 30));
    assert.equal(d.toISOString().slice(0, 10), '2026-01-02');
    assert.equal(localDateString(d), '2026-01-01');
    assert.equal(localDateString(new Date(2026, 11, 31, 23, 59)), '2026-12-31');
  });
});
