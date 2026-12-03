/**
 * Privacy switches for what the daemon does on its own (SEC-23): automatic outbound fetches at boot and on
 * timers, the daily torrent-index download from public torrent sites, and how long local logs are kept.
 *
 * Each switch reads an environment variable first (it wins, so a service definition can pin it) and then a
 * setting in kv_meta that `POST /api/hub/settings` changes. Timers re-check on every tick, so a change takes
 * effect without a restart.
 */
import { getSetting } from './db.js';

/**
 * Generic User-Agent for requests to third-party catalogs and torrent indexes. It names no product, version
 * or project URL, so those sites cannot single out MediaHub users from it (SEC-23).
 */
export const GENERIC_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function envFlag(name: string): boolean | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return null;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

function envDays(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return null;
  if (['off', 'false', 'no'].includes(raw.trim().toLowerCase())) return 0;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 36500) : null;
}

/**
 * Automatic outbound fetches at boot and on timers: the IMDb ratings dataset, public tracker lists, warming of
 * empty curated playlists and the torrent-index download. On by default; `MEDIAHUB_BACKGROUND_FETCH=0` or the
 * `backgroundFetch` setting turns all of them off. Requests the user starts (search, details, a manual sync)
 * and Peer Mesh sync with the user's own hubs are not affected.
 */
export function isBackgroundFetchEnabled(): boolean {
  const env = envFlag('MEDIAHUB_BACKGROUND_FETCH');
  if (env !== null) return env;
  return getSetting('privacy_background_fetch', 'true') !== 'false';
}

/**
 * The automatic daily torrent-index download from public torrent sites (YTS, EZTV, torrents-csv, ...).
 * Off by default: those sites then see this hub only when the user syncs the index or searches.
 * `MEDIAHUB_TORRENT_INDEX_AUTOSYNC=1` or the `torrentIndexAutoSync` setting turns it on.
 */
export function isTorrentIndexAutoSyncEnabled(): boolean {
  if (!isBackgroundFetchEnabled()) return false;
  const env = envFlag('MEDIAHUB_TORRENT_INDEX_AUTOSYNC');
  if (env !== null) return env;
  return getSetting('privacy_torrent_index_autosync', 'false') === 'true';
}

/** Days to keep organizer_log rows (absolute file paths). Default 90; 0 keeps them forever. */
export function getOrganizerLogRetentionDays(): number {
  const env = envDays('MEDIAHUB_ORGANIZER_LOG_RETENTION_DAYS');
  if (env !== null) return env;
  const n = Math.floor(Number(getSetting('privacy_organizer_log_retention_days', '90')));
  return Number.isFinite(n) && n >= 0 ? n : 90;
}

/**
 * Days to keep playback_history rows (the Watch History list and stats). Default 0 = keep forever, because
 * the history is a feature; watched / progress state lives in playback_state and is not pruned.
 */
export function getPlaybackHistoryRetentionDays(): number {
  const env = envDays('MEDIAHUB_HISTORY_RETENTION_DAYS');
  if (env !== null) return env;
  const n = Math.floor(Number(getSetting('privacy_history_retention_days', '0')));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function getPrivacySettings() {
  return {
    backgroundFetch: isBackgroundFetchEnabled(),
    torrentIndexAutoSync: isTorrentIndexAutoSyncEnabled(),
    organizerLogRetentionDays: getOrganizerLogRetentionDays(),
    historyRetentionDays: getPlaybackHistoryRetentionDays(),
  };
}
