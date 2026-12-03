import { recordAudit } from './auditLog.js';
import {
  countPendingPeerRemovalRequests,
  decidePeerRemovalRequest,
  getPeerRemovalRequest,
  listPeerRemovalRequests,
  prunePeerRemovalRequests,
  upsertPendingPeerRemovalRequest,
  type PeerRemovalRequestRecord,
  type PeerRemovalRequestStatus,
} from './db.js';
import { emitHubEvent } from './events.js';
import {
  canRemoveAcrossMeshByKey,
  findLocalItemsMatchingRequest,
  removeLocalMediaFiles,
  type LocalRemovalRequest,
  type LocalRemovalResult,
} from './mediaRemoval.js';
import { getVault } from './vault.js';

// ============================================================
// Remote removal requests (SEC-3)
//
// Another hub can no longer move local files to the Trash by itself. A `remove-files` call or a sync
// tombstone is recorded here and waits for a decision in the local UI (Ops Center -> Peer Mesh).
// Only a token with the opt-in `peer:remove:auto` scope (or an outbound peer configured with
// `autoApplyRemovals`) skips the queue, and even then the timestamp guards below apply.
// ============================================================

/** A sender whose clock is more than this far ahead of ours is not believed at all. */
export const MAX_DELETED_AT_FUTURE_SKEW_MS = 24 * 3600_000;
export const MAX_PENDING_REMOVAL_REQUESTS = 200;

export type RemovalMode = 'queue' | 'auto' | 'ignore';

/**
 * Sender-supplied deletion time, made safe: `effective` is never later than our own clock (so it can be
 * used as the "do not touch files newer than this" guard) and `marker` is the raw value, kept only to
 * recognise the same tombstone again. Returns null for a missing, non-numeric or implausibly-future value.
 */
export function normalizeDeletedAt(raw: unknown, now = Date.now()): { effective: number; marker: number } | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n > now + MAX_DELETED_AT_FUTURE_SKEW_MS) return null;
  return { effective: Math.min(Math.floor(n), now), marker: Math.floor(n) };
}

function emptyResult(overrides: Partial<LocalRemovalResult> = {}): LocalRemovalResult {
  const vault = getVault();
  return {
    ok: true,
    found: false,
    nodeName: vault.nodeName,
    nodeLabel: vault.nodeLabel,
    trashedPaths: [],
    trashedTorrents: [],
    freedBytes: 0,
    archivedCount: 0,
    removedCount: 0,
    skippedNewerCount: 0,
    canonicalKeys: [],
    archivedSnapshots: [],
    primaryItem: null,
    errors: [],
    ...overrides,
  };
}

const CONTAINER_CATEGORIES = new Set(['tv_show', 'music_album']);

function hasRemovableMatch(matches: any[], guardTs: number): boolean {
  return matches.some((m) => {
    if (CONTAINER_CATEGORIES.has(m.category)) return true;
    if (m.filesRemoved) return false;
    const fileTs = Math.max(Number(m.addedAt || 0), Number(m.mtimeMs || 0));
    return fileTs < guardTs;
  });
}

export type IncomingRemovalOutcome =
  | 'applied'
  | 'queued'
  | 'not_found'
  | 'forbidden'
  | 'ignored'
  | 'queue_full'
  | 'ambiguous';

export interface IncomingRemoval {
  kind: 'remove-files' | 'tombstone';
  /** Token id (or "peer-pull:<name>" for tombstones in a response we pulled from a configured peer). */
  identity: string;
  /** Human-readable identity, e.g. "peer:desk-pc". */
  identityLabel: string;
  mode: RemovalMode;
  /** Candidate matchers, tried in order (exact id first, then canonical key / metadata). */
  candidates: LocalRemovalRequest[];
  /** Already normalised with normalizeDeletedAt().effective. */
  deletedAt: number;
  receivedAt?: number;
}

/**
 * Entry point for every removal that originates on another machine. Never trashes anything unless
 * `mode` is 'auto'; in 'queue' mode the request is stored for local approval.
 */
export async function submitIncomingRemoval(inc: IncomingRemoval): Promise<{
  outcome: IncomingRemovalOutcome;
  result: LocalRemovalResult;
  requestId?: string;
}> {
  const receivedAt = inc.receivedAt ?? Date.now();
  const guardTs = Math.min(inc.deletedAt, receivedAt);

  let chosen: LocalRemovalRequest | null = null;
  let matches: any[] = [];
  let ambiguous = false;
  for (const cand of inc.candidates) {
    const found = findLocalItemsMatchingRequest(cand);
    if (found.length === 0) continue;
    // COR-10: a match by canonical key / metadata only counts for categories whose key identifies one title.
    // For music, books, games and the like the key can name unrelated items, so only an exact id may match.
    if (!cand.itemId && found.some((m) => !canRemoveAcrossMeshByKey(m.category))) {
      ambiguous = true;
      continue;
    }
    chosen = cand;
    matches = found;
    break;
  }
  if (!chosen) {
    if (ambiguous) {
      return {
        outcome: 'ambiguous',
        result: emptyResult({
          ok: false,
          found: true,
          errors: ['Ambiguous: this item is not uniquely identified on this hub (music, books and games need the exact item id)'],
        }),
      };
    }
    return { outcome: 'not_found', result: emptyResult() };
  }

  // SFW-only boundary: an exact id that points at a legacy adult row is refused outright.
  if (matches.some((m) => m.category === 'adult')) {
    return {
      outcome: 'forbidden',
      result: emptyResult({ ok: false, errors: ['Unsupported media category'] }),
    };
  }

  if (inc.mode === 'ignore') {
    return { outcome: 'ignored', result: emptyResult({ found: true }) };
  }

  const request: LocalRemovalRequest = {
    itemId: chosen.itemId,
    canonicalKey: chosen.canonicalKey,
    category: chosen.category,
    tmdbId: chosen.tmdbId ?? null,
    parentTmdbId: chosen.parentTmdbId ?? null,
    title: chosen.title,
    year: chosen.year,
    seasonNum: chosen.seasonNum ?? null,
    episodeNum: chosen.episodeNum ?? null,
    keepWatched: chosen.keepWatched !== false,
    markWatched: chosen.keepWatched !== false && chosen.markWatched === true,
    watchedOnly: Boolean(chosen.watchedOnly),
  };

  if (inc.mode === 'auto') {
    const result = await removeLocalMediaFiles({
      ...request,
      source: `peer:${inc.identityLabel}`,
      deletedAt: inc.deletedAt,
      maxFileAgeBeforeTs: guardTs,
    });
    recordAudit({
      identity: inc.identity,
      identityName: inc.identityLabel,
      action: 'removal_auto_applied',
      detail: {
        kind: inc.kind,
        title: matches[0]?.title ?? '',
        trashedCount: result.trashedPaths.length,
        skippedNewerCount: result.skippedNewerCount,
      },
    });
    return { outcome: 'applied', result };
  }

  // Nothing here that the request could still remove (already archived, or only newer re-downloads).
  if (!hasRemovableMatch(matches, guardTs)) {
    return { outcome: 'not_found', result: emptyResult({ found: true, skippedNewerCount: matches.length }) };
  }

  prunePeerRemovalRequests(receivedAt);
  const dedupeKey = request.canonicalKey ? `key:${request.category || ''}|${request.canonicalKey}` : `id:${request.itemId || ''}`;
  const alreadyPending = listPeerRemovalRequests('pending', 500).some((r) => r.dedupeKey === dedupeKey);
  if (!alreadyPending && countPendingPeerRemovalRequests() >= MAX_PENDING_REMOVAL_REQUESTS) {
    recordAudit({
      identity: inc.identity,
      identityName: inc.identityLabel,
      action: 'removal_request_dropped',
      detail: { reason: 'approval queue is full', kind: inc.kind },
    });
    return {
      outcome: 'queue_full',
      result: emptyResult({ ok: false, found: true, errors: ['Removal approval queue is full on this hub'] }),
    };
  }

  const primary = matches[0];
  const record = upsertPendingPeerRemovalRequest({
    kind: inc.kind,
    dedupeKey,
    identity: inc.identity,
    identityLabel: inc.identityLabel,
    // Display fields come from the LOCAL library row, never from the sender.
    category: String(primary?.category || request.category || ''),
    title: String(primary?.title || ''),
    year: String(primary?.year || ''),
    matchCount: matches.length,
    request: { ...request, matchedTitles: matches.slice(0, 5).map((m) => String(m.title || '')) },
    deletedAt: inc.deletedAt,
    receivedAt,
  });

  if (!alreadyPending) {
    recordAudit({
      identity: inc.identity,
      identityName: inc.identityLabel,
      action: 'removal_request_queued',
      detail: { requestId: record.id, kind: inc.kind, title: record.title, category: record.category },
    });
    emitHubEvent('library', {
      action: 'peer_removal_requested',
      requestId: record.id,
      title: record.title,
      requestedBy: inc.identityLabel,
      pendingCount: countPendingPeerRemovalRequests(),
    });
  }

  return {
    outcome: 'queued',
    requestId: record.id,
    result: emptyResult({ found: true }),
  };
}

export interface RemovalDecision {
  ok: boolean;
  statusCode: number;
  error?: string;
  request?: PeerRemovalRequestRecord;
  result?: LocalRemovalResult;
}

/** Local user approved: trash the matching files now (still protecting anything newer than the request). */
export async function approveRemovalRequest(id: string): Promise<RemovalDecision> {
  const rec = getPeerRemovalRequest(id);
  if (!rec) return { ok: false, statusCode: 404, error: 'Removal request not found' };
  if (rec.status !== 'pending') return { ok: false, statusCode: 409, error: `Removal request was already ${rec.status}`, request: rec };

  const r = rec.request;
  const result = await removeLocalMediaFiles({
    itemId: typeof r.itemId === 'string' ? r.itemId : undefined,
    canonicalKey: typeof r.canonicalKey === 'string' ? r.canonicalKey : undefined,
    category: typeof r.category === 'string' ? r.category : undefined,
    tmdbId: r.tmdbId != null ? Number(r.tmdbId) : null,
    parentTmdbId: r.parentTmdbId != null ? Number(r.parentTmdbId) : null,
    title: typeof r.title === 'string' ? r.title : undefined,
    year: typeof r.year === 'string' ? r.year : undefined,
    seasonNum: r.seasonNum != null ? Number(r.seasonNum) : null,
    episodeNum: r.episodeNum != null ? Number(r.episodeNum) : null,
    keepWatched: r.keepWatched !== false,
    markWatched: r.keepWatched !== false && r.markWatched === true,
    watchedOnly: Boolean(r.watchedOnly),
    source: `peer:${rec.identityLabel}`,
    deletedAt: rec.deletedAt,
    maxFileAgeBeforeTs: Math.min(rec.deletedAt, rec.receivedAt),
  });

  const summary = {
    ok: result.ok,
    trashedCount: result.trashedPaths.length,
    freedBytes: result.freedBytes,
    archivedCount: result.archivedCount,
    skippedNewerCount: result.skippedNewerCount,
    errors: result.errors,
  };
  if (!decidePeerRemovalRequest(id, 'approved', summary)) {
    return { ok: false, statusCode: 409, error: 'Removal request was decided concurrently', request: getPeerRemovalRequest(id) ?? rec };
  }
  recordAudit({
    identity: 'local',
    action: 'removal_request_approved',
    detail: { requestId: id, requestedBy: rec.identityLabel, title: rec.title, ...summary },
  });
  emitHubEvent('library', {
    action: 'peer_files_removed',
    title: rec.title,
    freedBytes: result.freedBytes,
    trashedCount: result.trashedPaths.length,
    requestedBy: rec.identityLabel,
    pendingCount: countPendingPeerRemovalRequests(),
  });
  return { ok: true, statusCode: 200, request: getPeerRemovalRequest(id) ?? rec, result };
}

export function rejectRemovalRequest(id: string): RemovalDecision {
  const rec = getPeerRemovalRequest(id);
  if (!rec) return { ok: false, statusCode: 404, error: 'Removal request not found' };
  if (rec.status !== 'pending' || !decidePeerRemovalRequest(id, 'rejected')) {
    return { ok: false, statusCode: 409, error: `Removal request was already ${rec.status}`, request: rec };
  }
  recordAudit({
    identity: 'local',
    action: 'removal_request_rejected',
    detail: { requestId: id, requestedBy: rec.identityLabel, title: rec.title },
  });
  emitHubEvent('library', {
    action: 'peer_removal_rejected',
    requestId: id,
    title: rec.title,
    pendingCount: countPendingPeerRemovalRequests(),
  });
  return { ok: true, statusCode: 200, request: getPeerRemovalRequest(id) ?? rec };
}

/** View model for the local UI: never includes sender-supplied free text beyond the identity label. */
export function describeRemovalRequests(status: PeerRemovalRequestStatus | 'all' = 'pending', limit = 100) {
  prunePeerRemovalRequests();
  return listPeerRemovalRequests(status, limit).map((r) => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    requestedBy: r.identityLabel || r.identity,
    category: r.category,
    title: r.title,
    year: r.year,
    matchCount: r.matchCount,
    matchedTitles: Array.isArray(r.request.matchedTitles) ? r.request.matchedTitles.map(String) : [],
    keepWatched: r.request.keepWatched !== false,
    markWatched: r.request.keepWatched !== false && r.request.markWatched === true,
    watchedOnly: Boolean(r.request.watchedOnly),
    deletedAt: r.deletedAt,
    receivedAt: r.receivedAt,
    decidedAt: r.decidedAt,
    result: r.result,
  }));
}
