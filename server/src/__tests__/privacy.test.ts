import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { sessionFetch } from './localSessionHeader.js';

// Isolated data dir BEFORE importing anything that opens the database.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mediahub-privacy-'));
process.env.MEDIAHUB_DATA_DIR = path.join(TEST_ROOT, 'data');
process.env.MEDIAHUB_MEDIA_DIR = path.join(TEST_ROOT, 'Media');
process.env.MEDIAHUB_DOWNLOADS_DIR = path.join(TEST_ROOT, 'Downloads');
process.env.TRANSMISSION_RPC_URL = 'http://127.0.0.1:1/transmission/rpc';
fs.mkdirSync(process.env.MEDIAHUB_DATA_DIR, { recursive: true });
process.env.NODE_ENV = 'test';
for (const k of [
  'MEDIAHUB_BACKGROUND_FETCH',
  'MEDIAHUB_TORRENT_INDEX_AUTOSYNC',
  'MEDIAHUB_ORGANIZER_LOG_RETENTION_DAYS',
  'MEDIAHUB_HISTORY_RETENTION_DAYS',
]) {
  delete process.env[k];
}

describe('SEC-23 privacy switches, generic User-Agent and log retention', () => {
  let privacy: typeof import('../privacy.js');
  let dbMod: typeof import('../db.js');
  let appMod: typeof import('../index.js');
  let server: http.Server;
  let port = 0;

  before(async () => {
    dbMod = await import('../db.js');
    privacy = await import('../privacy.js');
    appMod = await import('../index.js');
    server = http.createServer(appMod.createApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as any).port;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      dbMod?.getDb()?.close();
    } catch {}
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it('defaults: background fetches on, torrent-site auto sync off, organizer log kept 90 days, history kept', () => {
    assert.deepEqual(privacy.getPrivacySettings(), {
      backgroundFetch: true,
      torrentIndexAutoSync: false,
      organizerLogRetentionDays: 90,
      historyRetentionDays: 0,
    });
  });

  it('environment variables win, and turning background fetches off also stops the torrent auto sync', () => {
    process.env.MEDIAHUB_TORRENT_INDEX_AUTOSYNC = '1';
    try {
      assert.equal(privacy.isTorrentIndexAutoSyncEnabled(), true);
      process.env.MEDIAHUB_BACKGROUND_FETCH = 'off';
      assert.equal(privacy.isBackgroundFetchEnabled(), false);
      assert.equal(privacy.isTorrentIndexAutoSyncEnabled(), false);
    } finally {
      delete process.env.MEDIAHUB_TORRENT_INDEX_AUTOSYNC;
      delete process.env.MEDIAHUB_BACKGROUND_FETCH;
    }
    process.env.MEDIAHUB_HISTORY_RETENTION_DAYS = '30';
    try {
      assert.equal(privacy.getPlaybackHistoryRetentionDays(), 30);
    } finally {
      delete process.env.MEDIAHUB_HISTORY_RETENTION_DAYS;
    }
  });

  it('the settings API changes the switches and the AI profile opt-in', async () => {
    const resp = await sessionFetch(`http://127.0.0.1:${port}/api/hub/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        aiProfileContext: false,
        privacy: { backgroundFetch: false, torrentIndexAutoSync: true, organizerLogRetentionDays: 7, historyRetentionDays: -1 },
      }),
    });
    assert.equal(resp.status, 200);
    const body: any = await resp.json();
    assert.equal(body.aiProfileContext, false);
    assert.equal(body.privacy.backgroundFetch, false);
    assert.equal(body.privacy.torrentIndexAutoSync, false, 'needs background fetches on');
    assert.equal(body.privacy.organizerLogRetentionDays, 7);
    assert.equal(body.privacy.historyRetentionDays, 0, 'invalid values are ignored');
    dbMod.setSetting('privacy_background_fetch', 'true');
    assert.equal(privacy.isTorrentIndexAutoSyncEnabled(), true);
    dbMod.setSetting('privacy_torrent_index_autosync', 'false');
    dbMod.setSetting('privacy_organizer_log_retention_days', '90');
  });

  it('prunes organizer log and opted-in watch history rows older than the retention window', () => {
    const db = dbMod.getDb();
    const now = Date.now();
    const old = now - 200 * 86_400_000;
    db.prepare(`INSERT INTO organizer_log (action, from_path, to_path, note, created_at) VALUES ('move', 'a', 'b', '', ?)`).run(old);
    db.prepare(`INSERT INTO organizer_log (action, from_path, to_path, note, created_at) VALUES ('move', 'c', 'd', '', ?)`).run(now);
    const insHist = db.prepare(
      `INSERT INTO playback_history (item_id, title, category, position_sec, duration_sec, progress_pct, completed, source, played_at)
       VALUES (?, 'Arrival', 'movie', 10, 100, 10, 0, 'test', ?)`
    );
    insHist.run('mov_old', old);
    insHist.run('mov_new', now);

    let pruned = dbMod.pruneLocalLogs({ organizerLogDays: 90, historyDays: 0, now });
    assert.deepEqual(pruned, { organizerLog: 1, playbackHistory: 0 });
    assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM organizer_log`).get() as any).c, 1);
    assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM playback_history`).get() as any).c, 2, 'history is kept by default');

    pruned = dbMod.pruneLocalLogs({ organizerLogDays: 90, historyDays: 30, now });
    assert.deepEqual(pruned, { organizerLog: 0, playbackHistory: 1 });
    const left = db.prepare(`SELECT item_id FROM playback_history`).all() as any[];
    assert.deepEqual(left.map((r) => r.item_id), ['mov_new']);
  });

  it('sends a generic User-Agent to torrent and catalog sites', () => {
    assert.equal(/mediahub|github|mischa/i.test(privacy.GENERIC_USER_AGENT), false);
    // dist/__tests__ -> server/src
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
    for (const file of ['torrentIndex.ts', 'openCatalog.ts', path.join('routes', 'torznab.ts')]) {
      const text = fs.readFileSync(path.join(srcDir, file), 'utf8');
      assert.equal(/User-Agent['"]?\s*:\s*['"`]MediaHub/i.test(text), false, `${file} must not send an identifying User-Agent`);
      assert.equal(/const UA = ['"`]MediaHub/i.test(text), false, `${file} must not define an identifying UA`);
    }
  });
});
