import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderSync,
  Globe,
  HardDrive,
  Laptop,
  Loader2,
  Moon,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Sliders,
  Smartphone,
  Sparkles,
  Trash2,
  Tv,
  Upload,
  Volume2,
  Wifi,
  AlertTriangle,
} from 'lucide-react';
import { apiFetch, formatBytes, getPlatformInfo, openEnginePopout, playInExternalPlayer, shortenHomePath } from '../lib/api';
import type {
  AdapterDescriptor,
  CustomSource,
  CustomSourceAdapter,
  CustomSourceCategory,
  CustomSourcesPayload,
  DownloadsPayload,
  DownloadsSubTab,
  HardwareStatus,
  OrganizerLogItem,
  PeerMeshStatus,
  PeerRemovalRequest,
  StackStatus,
  StoragePayload,
  TrackerTelemetry,
  TvBridgeStatus,
} from '../lib/types';

interface Props {
  subTab: DownloadsSubTab;
  onSubTabChange: (t: DownloadsSubTab) => void;
  downloads: DownloadsPayload | null;
  storage: StoragePayload | null;
  stackStatus: StackStatus | null;
  trackers: TrackerTelemetry | null;
  organizerLog: OrganizerLogItem[];
  retiredLeftovers: Array<{ name: string; path: string }>;
  onRefreshAll: () => void;
  onTrashItem: (p: string, name: string) => void;
  onToast: (msg: string) => void;
}

function fmtAge(ts: number): string {
  if (!ts) return 'Never';
  const min = Math.floor((Date.now() - ts) / 60_000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export const OpsCenter: React.FC<Props> = ({
  subTab,
  onSubTabChange,
  downloads,
  storage,
  stackStatus,
  trackers,
  organizerLog,
  retiredLeftovers,
  onRefreshAll,
  onTrashItem,
  onToast,
}) => {
  const plat = stackStatus?.platform ?? getPlatformInfo();
  const [organizing, setOrganizing] = useState(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [cleaningRetired, setCleaningRetired] = useState(false);
  const [refreshingTrackers, setRefreshingTrackers] = useState(false);
  const [startingTransmission, setStartingTransmission] = useState(false);
  const [syncingPeers, setSyncingPeers] = useState(false);
  const [peerMesh, setPeerMesh] = useState<PeerMeshStatus | null>(stackStatus?.peerMesh ?? null);
  const [removalRequests, setRemovalRequests] = useState<PeerRemovalRequest[]>([]);
  const [decidingRemoval, setDecidingRemoval] = useState<string | null>(null);
  const [ixFilter, setIxFilter] = useState('');
  const [qualityProfile, setQualityProfile] = useState('balanced_1080p');
  const [cinemaModeSonos, setCinemaModeSonos] = useState(true);
  const [importDownloadsVideos, setImportDownloadsVideos] = useState(false);
  const [replaceUpgrades, setReplaceUpgrades] = useState(false);
  const [hardware, setHardware] = useState<HardwareStatus | null>(null);
  const [sonosBusy, setSonosBusy] = useState(false);
  const [tvStatus, setTvStatus] = useState<TvBridgeStatus | null>(null);
  const [tvPairingBusy, setTvPairingBusy] = useState(false);
  const [customSources, setCustomSources] = useState<CustomSource[]>([]);
  const [sourceAdapters, setSourceAdapters] = useState<AdapterDescriptor[]>([]);
  const [showAddSource, setShowAddSource] = useState(false);
  const [showImportSources, setShowImportSources] = useState(false);
  const [srcName, setSrcName] = useState('');
  const [srcAdapter, setSrcAdapter] = useState<CustomSourceAdapter>('torznab');
  const [srcUrl, setSrcUrl] = useState('');
  const [srcApiKey, setSrcApiKey] = useState('');
  const [srcCategory, setSrcCategory] = useState<CustomSourceCategory>('all');
  const [srcBusy, setSrcBusy] = useState(false);
  const [importJson, setImportJson] = useState('');
  const [testingSrcId, setTestingSrcId] = useState<string | null>(null);
  const [srcProbeResults, setSrcProbeResults] = useState<Record<string, { ok: boolean; latencyMs: number; message: string }>>({});
  const transmissionOnline = Boolean(downloads?.engines?.transmission?.online ?? stackStatus?.transmission.online);
  const transmissionUrl = downloads?.engines?.transmission?.url ?? stackStatus?.transmission.url ?? 'http://localhost:9091/transmission/web/';

  useEffect(() => {
    if (stackStatus?.peerMesh) setPeerMesh(stackStatus.peerMesh);
  }, [stackStatus]);

  useEffect(() => {
    if (subTab !== 'storage' && subTab !== 'queue') return;
    apiFetch<{ qualityProfile: string; cinemaModeSonos: boolean; importDownloadsVideos?: boolean; replaceUpgrades?: boolean }>(
      '/api/hub/settings'
    )
      .then((s) => {
        if (s.qualityProfile) setQualityProfile(s.qualityProfile);
        setCinemaModeSonos(Boolean(s.cinemaModeSonos));
        setImportDownloadsVideos(Boolean(s.importDownloadsVideos));
        setReplaceUpgrades(Boolean(s.replaceUpgrades));
      })
      .catch(() => {});
    if (subTab === 'storage') {
      apiFetch<HardwareStatus>('/api/hub/hardware/status')
        .then((h) => setHardware(h))
        .catch(() => {});
      apiFetch<PeerMeshStatus>('/api/hub/peer/status?refresh=1')
        .then((m) => setPeerMesh(m))
        .catch(() => {});
      apiFetch<TvBridgeStatus>('/api/hub/tv/status')
        .then((tv) => setTvStatus(tv))
        .catch(() => {});
    }
  }, [subTab]);

  const handleStartTvPairing = async () => {
    setTvPairingBusy(true);
    try {
      const r = await apiFetch<{ ok: boolean; pin: string; expiresAt: number }>('/api/hub/tv/pair/start', { method: 'POST' });
      if (r.ok) {
        onToast(`Apple TV pairing PIN generated: ${r.pin} (valid 5 min)`);
        const st = await apiFetch<TvBridgeStatus>('/api/hub/tv/status').catch(() => null);
        if (st) setTvStatus(st);
      }
    } catch (e: any) {
      onToast(e.message || 'Could not generate pairing PIN');
    } finally {
      setTvPairingBusy(false);
    }
  };

  const handleRevokeTvDevice = async (deviceId: string, name: string) => {
    try {
      await apiFetch(`/api/hub/tv/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' });
      onToast(`Unpaired "${name}"`);
      const st = await apiFetch<TvBridgeStatus>('/api/hub/tv/status').catch(() => null);
      if (st) setTvStatus(st);
    } catch (e: any) {
      onToast(e.message || 'Could not revoke TV device');
    }
  };

  const handleStartTransmission = async () => {
    setStartingTransmission(true);
    try {
      const r = await apiFetch<{ ok: boolean; online: boolean }>('/api/hub/transmission/start', {
        method: 'POST',
      });
      onToast(r.online ? 'Transmission started in background' : 'Launched Transmission — waiting for RPC');
      onRefreshAll();
    } catch (e: any) {
      onToast(e.message || 'Could not start Transmission');
    } finally {
      setStartingTransmission(false);
    }
  };

  // Removal requests from other hubs are only listed (and decided) on the hub itself; a remote client gets 403.
  const loadRemovalRequests = () => {
    apiFetch<{ requests: PeerRemovalRequest[] }>('/api/hub/peer/removals')
      .then((r) => setRemovalRequests(Array.isArray(r.requests) ? r.requests : []))
      .catch(() => setRemovalRequests([]));
  };

  const pendingRemovalCount = peerMesh?.pendingRemovalCount ?? 0;
  useEffect(() => {
    if (subTab === 'storage') loadRemovalRequests();
  }, [subTab, pendingRemovalCount]);

  const handleDecideRemoval = async (req: PeerRemovalRequest, decision: 'approve' | 'reject') => {
    setDecidingRemoval(req.id);
    try {
      const r = await apiFetch<{ ok: boolean; error?: string; freedBytes?: number; trashedCount?: number; skippedNewerCount?: number }>(
        `/api/hub/peer/removals/${encodeURIComponent(req.id)}/${decision}`,
        { method: 'POST' }
      );
      if (decision === 'reject') {
        onToast(`Kept "${req.title}" — request from ${req.requestedBy} rejected`);
      } else if ((r.trashedCount ?? 0) > 0) {
        onToast(`Moved "${req.title}" to the Trash (${formatBytes(r.freedBytes ?? 0)} freed)`);
      } else {
        onToast(
          (r.skippedNewerCount ?? 0) > 0
            ? `Nothing removed: "${req.title}" is newer than the request`
            : `Nothing left to remove for "${req.title}"`
        );
      }
      onRefreshAll();
    } catch (e: any) {
      onToast(e.message || 'Could not update the removal request');
    } finally {
      setDecidingRemoval(null);
      loadRemovalRequests();
    }
  };

  const handleSyncPeersNow = async () => {
    setSyncingPeers(true);
    try {
      const r = await apiFetch<{ ok: boolean; syncedPeers: number; playbackMerged: number; watchlistMerged: number; mesh?: PeerMeshStatus }>(
        '/api/hub/peer/sync',
        { method: 'POST' }
      );
      if (r.mesh) setPeerMesh(r.mesh);
      onToast(
        r.syncedPeers > 0
          ? `Peer Mesh synced (${r.syncedPeers} peer${r.syncedPeers > 1 ? 's' : ''}, ${r.playbackMerged} progress + ${r.watchlistMerged} watchlist merged)`
          : 'No online peers responded on Tailscale :8446'
      );
      onRefreshAll();
    } catch (e: any) {
      onToast(e.message || 'Peer sync failed');
    } finally {
      setSyncingPeers(false);
    }
  };

  const handleSaveProfile = async (p: string) => {
    setQualityProfile(p);
    await apiFetch('/api/hub/settings', { method: 'POST', body: JSON.stringify({ qualityProfile: p }) }).catch(() => {});
    onToast(`Smart Download profile set to ${p === 'uhd_4k_hdr' ? '4K HDR / DV' : p === 'compact_hevc' ? 'Compact HEVC' : '1080p Balanced'}`);
  };

  const handleToggleAutoSonos = async (val: boolean) => {
    setCinemaModeSonos(val);
    await apiFetch('/api/hub/settings', { method: 'POST', body: JSON.stringify({ cinemaModeSonos: val }) }).catch(() => {});
    onToast(val ? 'Auto Sonos Night Sound after 10 PM enabled' : 'Auto Sonos Cinema Mode disabled');
  };

  const handleToggleImportDownloads = async (val: boolean) => {
    setImportDownloadsVideos(val);
    await apiFetch('/api/hub/settings', { method: 'POST', body: JSON.stringify({ importDownloadsVideos: val }) }).catch(() => {});
    onToast(
      val
        ? 'Auto-importing videos from Downloads/tor into Library enabled'
        : 'Downloads/tor excluded from Library auto-import (Media folder only)'
    );
    onRefreshAll();
  };

  const handleToggleReplaceUpgrades = async (val: boolean) => {
    setReplaceUpgrades(val);
    await apiFetch('/api/hub/settings', { method: 'POST', body: JSON.stringify({ replaceUpgrades: val }) }).catch(() => {});
    onToast(val ? 'A better copy now replaces the old one (old copy goes to the Trash)' : 'Better copies are kept next to the old one');
  };

  const handleToggleSonosNightNow = async () => {
    if (!hardware) return;
    setSonosBusy(true);
    try {
      const next = !hardware.sonos.nightMode;
      const r = await apiFetch<any>('/api/hub/hardware/sonos-cinema', {
        method: 'POST',
        body: JSON.stringify({ nightMode: next, speechEnhancement: next, auto: false }),
      });
      if (r.ok) {
        onToast(next ? 'Sonos Beam: Night Sound + Speech Enhancement ON' : 'Sonos Beam: Standard Cinema EQ restored');
        const h = await apiFetch<HardwareStatus>('/api/hub/hardware/status').catch(() => null);
        if (h) setHardware(h);
      } else {
        onToast(r.reason || 'Sonos Beam unreachable on LAN');
      }
    } finally {
      setSonosBusy(false);
    }
  };

  const handleOrganizeNow = async () => {
    setOrganizing(true);
    try {
      const r = await apiFetch<any>('/api/hub/organize', { method: 'POST' });
      onToast(
        r.skipped === 'transmission-unavailable'
          ? 'Organizer skipped: Transmission is not reachable, so no files were touched'
          : `Organized: ${r.moved} moved, ${r.renamed} renamed, ${r.cloned} cloned, ${r.duplicatesTrashed} dupes & ${r.junkCleaned} junk cleaned`
      );
      onRefreshAll();
    } catch (e: any) {
      onToast(e.message || 'Organize failed');
    } finally {
      setOrganizing(false);
    }
  };

  const handleCleanRetired = async () => {
    // The daemon trashes only the folders named here, and only while they are still on its retired list.
    const paths = retiredLeftovers.map((r) => r.path);
    if (paths.length === 0) return;
    const listing = retiredLeftovers.map((r) => `• ${r.name}: ${shortenHomePath(r.path)}`).join('\n');
    if (!window.confirm(`Move these ${paths.length} folders to ${plat.trashLabel}?\n\n${listing}`)) return;
    setCleaningRetired(true);
    try {
      const r = await apiFetch<{ count: number }>('/api/hub/storage/clean-retired', {
        method: 'POST',
        body: JSON.stringify({ paths }),
      });
      onToast(`Moved ${r.count} retired daemon directories to ${plat.trashLabel}`);
      onRefreshAll();
    } catch (e: any) {
      onToast(e.message || 'Cleanup failed');
    } finally {
      setCleaningRetired(false);
    }
  };

  const handleRefreshTrackers = async () => {
    setRefreshingTrackers(true);
    try {
      const r = await apiFetch<any>('/api/hub/trackers/refresh', { method: 'POST' });
      onToast(`Trackers updated: ${r.refresh?.count ?? r.trackers?.count ?? 0} live public trackers synced`);
      onRefreshAll();
    } catch (e: any) {
      onToast(e.message || 'Tracker refresh failed');
    } finally {
      setRefreshingTrackers(false);
    }
  };

  const loadCustomSources = async () => {
    const d = await apiFetch<CustomSourcesPayload>('/api/hub/sources').catch(() => null);
    if (d) {
      setCustomSources(d.sources || []);
      setSourceAdapters(d.adapters || []);
    }
  };

  useEffect(() => {
    if (subTab === 'trackers') {
      loadCustomSources();
    }
  }, [subTab]);

  const handleAddCustomSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!srcName.trim() || !srcUrl.trim()) {
      onToast('Enter both a source name and URL');
      return;
    }
    setSrcBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; source: CustomSource; sources: CustomSource[] }>('/api/hub/sources', {
        method: 'POST',
        body: JSON.stringify({
          name: srcName.trim(),
          adapter: srcAdapter,
          baseUrl: srcUrl.trim(),
          apiKey: srcApiKey.trim() || undefined,
          category: srcCategory,
          enabled: true,
        }),
      });
      setCustomSources(res.sources || []);
      setSrcName('');
      setSrcUrl('');
      setSrcApiKey('');
      setShowAddSource(false);
      onToast(`Added custom source "${res.source.name}"`);
    } catch (err: any) {
      onToast(err?.message || 'Failed to save custom source');
    } finally {
      setSrcBusy(false);
    }
  };

  const handleToggleCustomSource = async (src: CustomSource) => {
    try {
      const res = await apiFetch<{ ok: boolean; sources: CustomSource[] }>(`/api/hub/sources/${encodeURIComponent(src.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !src.enabled }),
      });
      setCustomSources(res.sources || []);
      onToast(`${src.name} ${!src.enabled ? 'enabled' : 'disabled'}`);
    } catch (err: any) {
      onToast(err?.message || 'Toggle failed');
    }
  };

  const handleDeleteCustomSource = async (src: CustomSource) => {
    try {
      const res = await apiFetch<{ ok: boolean; sources: CustomSource[] }>(`/api/hub/sources/${encodeURIComponent(src.id)}`, {
        method: 'DELETE',
      });
      setCustomSources(res.sources || []);
      onToast(`Removed "${src.name}"`);
    } catch (err: any) {
      onToast(err?.message || 'Delete failed');
    }
  };

  const handleTestCustomSource = async (src: CustomSource) => {
    setTestingSrcId(src.id);
    try {
      const probe = await apiFetch<{ ok: boolean; latencyMs: number; sampleCount: number; message: string }>(
        `/api/hub/sources/${encodeURIComponent(src.id)}/test`,
        { method: 'POST' }
      );
      setSrcProbeResults((prev) => ({ ...prev, [src.id]: { ok: probe.ok, latencyMs: probe.latencyMs, message: probe.message } }));
      onToast(`${src.name}: ${probe.message} (${probe.latencyMs} ms)`);
    } catch (err: any) {
      setSrcProbeResults((prev) => ({ ...prev, [src.id]: { ok: false, latencyMs: 0, message: err?.message || 'Probe failed' } }));
      onToast(err?.message || 'Test failed');
    } finally {
      setTestingSrcId(null);
    }
  };

  const handleImportCustomSources = async () => {
    try {
      const parsed = JSON.parse(importJson);
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.sources) ? parsed.sources : null;
      if (!items) throw new Error('Paste a JSON array of source objects');
      setSrcBusy(true);
      const res = await apiFetch<{ ok: boolean; imported: number; skipped: number; sources: CustomSource[] }>('/api/hub/sources/import', {
        method: 'POST',
        body: JSON.stringify({ sources: items, mode: 'merge' }),
      });
      setCustomSources(res.sources || []);
      setImportJson('');
      setShowImportSources(false);
      onToast(`Imported ${res.imported} custom source${res.imported === 1 ? '' : 's'}${res.skipped ? ` (${res.skipped} skipped)` : ''}`);
    } catch (err: any) {
      onToast(err?.message || 'Invalid JSON pack');
    } finally {
      setSrcBusy(false);
    }
  };

  const handleExportCustomSources = async () => {
    const clean = customSources.map(({ id, name, adapter, baseUrl, category, enabled }) => ({
      id,
      name,
      adapter,
      baseUrl,
      category,
      enabled,
    }));
    try {
      await navigator.clipboard.writeText(JSON.stringify(clean, null, 2));
      onToast(`Copied ${clean.length} custom source${clean.length === 1 ? '' : 's'} as JSON`);
    } catch {
      onToast('Clipboard unavailable');
    }
  };

  const activeAdapterMeta = sourceAdapters.find((a) => a.id === srcAdapter);

  const filteredIndexers = (trackers?.prowlarr.indexers ?? []).filter(
    (ix) => !ixFilter.trim() || ix.name.toLowerCase().includes(ixFilter.toLowerCase())
  );

  return (
    <div className="space-y-5 max-w-[1440px] mx-auto pb-8">
      {/* Unified Sub-Tab Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 bg-white/[0.03] p-1 rounded-xl border border-white/[0.07]">
          {(
            [
              { id: 'queue', label: 'Active Queue', icon: Download, badge: downloads?.activeCount || 0 },
              { id: 'storage', label: 'Organizer & Storage', icon: HardDrive, badge: retiredLeftovers.length || 0 },
              { id: 'trackers', label: 'Trackers & Sources', icon: Radio, badge: (trackers?.prowlarr.healthy || 0) + customSources.filter((s) => s.enabled).length },
            ] as Array<{ id: DownloadsSubTab; label: string; icon: any; badge?: number }>
          ).map(({ id, label, icon: Icon, badge }) => (
            <button
              key={id}
              onClick={() => onSubTabChange(id)}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                subTab === id
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'text-zinc-400 hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {label}
              {badge ? (
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${subTab === id ? 'bg-white/20 text-white' : 'bg-white/10 text-zinc-300'}`}>
                  {badge}
                </span>
              ) : null}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={handleOrganizeNow}
            disabled={organizing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/35 text-emerald-200 text-xs font-semibold cursor-pointer"
          >
            {organizing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderSync className="w-3.5 h-3.5" />}
            {organizing ? 'Organizing...' : 'Organize & Rename Now'}
          </button>
          <button
            onClick={() => {
              setRefreshingAll(true);
              onRefreshAll();
              window.setTimeout(() => setRefreshingAll(false), 600);
            }}
            disabled={refreshingAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs text-zinc-200 cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshingAll ? 'animate-spin' : ''}`} /> Refresh
          </button>
        </div>
      </div>

      {/* ==================== SUB-TAB 1: ACTIVE DOWNLOAD QUEUE ==================== */}
      {subTab === 'queue' && (
        <div className="space-y-4">
          <div className="p-4 rounded-2xl bg-[#101420] border border-white/10 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-sm font-bold text-white flex flex-wrap items-center gap-2">
                  Transmission Download Queue
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      transmissionOnline
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-white/10 text-zinc-400'
                    }`}
                  >
                    Transmission: {transmissionOnline ? 'ONLINE' : 'STANDBY'}
                  </span>
                </div>
                <div className="text-[11px] text-zinc-400 mt-0.5">
                  Auto-organizes finished torrents into standardized <code className="text-zinc-300">{plat.mediaRootDisplay}/Movies</code> &amp; <code className="text-zinc-300">{plat.mediaRootDisplay}/TV</code> every 3m ({plat.cloneLabel} if seeding).
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {!transmissionOnline && (
                  <button
                    onClick={handleStartTransmission}
                    disabled={startingTransmission}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {startingTransmission ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                    Start Transmission
                  </button>
                )}
                {transmissionOnline && (
                  <button
                    onClick={() => openEnginePopout(transmissionUrl, 'Transmission')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs text-zinc-200 cursor-pointer"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> Transmission UI
                  </button>
                )}
              </div>
            </div>
          </div>

          {downloads === null ? (
            <div className="p-10 rounded-2xl border border-white/10 bg-white/[0.02] flex items-center justify-center gap-2 text-xs text-zinc-400">
              <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Checking Transmission queue...
            </div>
          ) : downloads.torrents.length === 0 ? (
            <div className="p-14 rounded-2xl border border-white/10 bg-white/[0.02] text-center text-sm text-zinc-400">
              {transmissionOnline
                ? 'Queue is clear — click Download on any title in Discover to queue it in Transmission.'
                : 'Transmission is in standby (saves RAM when idle). Clicking Download launches Transmission automatically, or start it above.'}
            </div>
          ) : (
            <div className="space-y-2.5">
              {downloads.torrents.map((t) => {
                const pct = Math.round((t.percentDone || 0) * 100);
                const isStopped = t.status === 0;
                const tid = encodeURIComponent(String(t.id));
                return (
                  <div key={String(t.id)} className="p-4 rounded-2xl bg-[#101420] border border-white/10 space-y-2.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate flex items-center gap-2">
                          <span className="truncate">{t.name}</span>
                        </div>
                        <div className="text-[11px] text-zinc-400 mt-0.5 flex flex-wrap gap-3">
                          <span className="text-white font-semibold">{pct}%</span>
                          {t.stateLabel && <span>{t.stateLabel}</span>}
                          <span>{formatBytes(t.totalSize)}</span>
                          <span className="text-cyan-300">↓ {formatBytes(t.rateDownload)}/s</span>
                          <span>↑ {formatBytes(t.rateUpload)}/s</span>
                          <span>Ratio {t.uploadRatio?.toFixed(2) ?? '0.00'}</span>
                          <span>{t.peersConnected} peers</span>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {pct >= 100 && t.playablePath && (
                          <button
                            onClick={() => {
                              playInExternalPlayer({ filePath: t.playablePath!, title: t.name });
                              onToast(`Playing "${t.name}" in ${plat.playerName}`);
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white text-black hover:bg-zinc-200 text-xs font-bold cursor-pointer"
                          >
                            <Play className="w-3.5 h-3.5 fill-current" /> Play in {plat.playerName}
                          </button>
                        )}
                        <button
                          onClick={async () => {
                            await apiFetch(`/api/hub/downloads/${tid}/${isStopped ? 'resume' : 'pause'}`, {
                              method: 'POST',
                              body: JSON.stringify({ engine: t.engine }),
                            });
                            onRefreshAll();
                          }}
                          className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-200 cursor-pointer"
                          title={isStopped ? 'Resume' : 'Pause'}
                        >
                          {isStopped ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                        </button>
                        <button
                          onClick={async () => {
                            await apiFetch(`/api/hub/downloads/${tid}/remove`, {
                              method: 'POST',
                              body: JSON.stringify({ deleteData: false, engine: t.engine }),
                            });
                            onRefreshAll();
                          }}
                          className="p-2 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 text-rose-300 cursor-pointer"
                          title="Remove from queue (keep files)"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                    <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
                      <div className="h-full bg-gradient-to-r from-indigo-500 to-cyan-400 transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ==================== SUB-TAB 2: ORGANIZER & STORAGE ==================== */}
      {subTab === 'storage' && (
        <div className="space-y-5">
          {/* Architecture Health Cards */}
          {stackStatus && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { name: 'MediaHub Core', sub: `Port :${stackStatus.mediahub.port} · SQLite`, ok: stackStatus.mediahub.online, url: null },
                { name: 'Prowlarr Search', sub: `${stackStatus.prowlarr.indexers} Live Indexers`, ok: stackStatus.prowlarr.online, url: stackStatus.prowlarr.url },
                {
                  name: 'Transmission',
                  sub: stackStatus.transmission.online ? `Port :${stackStatus.transmission.port} · Online` : 'Standby (Auto-Launch)',
                  ok: stackStatus.transmission.online,
                  url: stackStatus.transmission.url,
                },
                {
                  name: `Player (${plat.playerName})`,
                  sub: plat.playerInstalled ? (plat.playerIpcCapable ? 'IPC Sync Ready' : 'External Player Ready') : 'Install mpv / IINA',
                  ok: plat.playerInstalled,
                  url: null,
                },
              ].map((s) => (
                <div key={s.name} className="p-3.5 rounded-2xl bg-[#101420] border border-white/10 flex flex-col justify-between gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-white">{s.name}</span>
                    <span className={`w-2 h-2 rounded-full ${s.ok ? 'bg-emerald-400 shadow-[0_0_8px_#34d399]' : 'bg-amber-400'}`} />
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-zinc-400">
                    <span className="truncate">{s.sub}</span>
                    {s.url && (
                      <button
                        onClick={() => openEnginePopout(s.url!, s.name)}
                        className="text-indigo-400 hover:text-indigo-300 cursor-pointer shrink-0 ml-1"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Peer-Mesh Shared Library & Two-Way Streaming Card */}
          {peerMesh && (
            <div className="p-4 rounded-2xl bg-gradient-to-br from-cyan-950/30 via-[#101420] to-indigo-950/25 border border-cyan-400/25 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-bold text-white flex items-center gap-2">
                    <Wifi className="w-4 h-4 text-cyan-400" />
                    Peer-Mesh Shared Library &amp; Direct Streaming
                    <span className="px-2 py-0.5 rounded-full bg-white/10 text-[10px] font-mono text-zinc-300">
                      This node: {peerMesh.nodeLabel}
                    </span>
                  </div>
                  <div className="text-[11px] text-zinc-400 mt-0.5">
                    Streams movies, episodes &amp; sidecar subtitles directly over Tailscale (:8446) in {plat.playerName} with zero transcoding and live 2-way resume sync.
                  </div>
                </div>
                <button
                  onClick={handleSyncPeersNow}
                  disabled={syncingPeers}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/35 border border-cyan-400/35 text-cyan-100 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingPeers ? 'animate-spin' : ''}`} />
                  {syncingPeers ? 'Syncing Mesh...' : 'Sync Peers Now'}
                </button>
              </div>

              {peerMesh.peers.length === 0 ? (
                <div className="text-[11px] text-zinc-400 p-3 rounded-xl bg-black/25 border border-white/5">
                  No peer nodes configured in <code className="text-zinc-300">secrets.json</code> yet.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  {peerMesh.peers.map((p) => (
                    <div key={p.name} className="p-3 rounded-xl bg-black/30 border border-white/10 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-white flex items-center gap-2">
                          <Laptop className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                          <span className="truncate">{p.label}</span>
                          <span className={`px-1.5 py-0.2 rounded-full text-[9px] font-bold ${p.online ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'}`}>
                            {p.online ? 'ONLINE' : 'OFFLINE'}
                          </span>
                        </div>
                        <div className="text-[10px] text-zinc-400 mt-0.5 truncate">
                          {p.online
                            ? `${p.itemCount} titles · ${p.episodeCount} episodes · ${formatBytes(p.diskAvailBytes)} free · Synced ${fmtAge(p.lastSyncAt || p.lastSuccessAt)}`
                            : p.error || 'Peer sleeping or Tailscale :8446 unreachable'}
                        </div>
                        {p.online && p.syncError && (
                          <div className="text-[10px] text-amber-300 mt-0.5 truncate">State sync failing: {p.syncError}</div>
                        )}
                      </div>
                      <span className="text-[10px] font-mono text-zinc-500 shrink-0">{p.os || 'peer'}</span>
                    </div>
                  ))}
                </div>
              )}

              {removalRequests.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-300">
                    Removal requests waiting for your approval ({removalRequests.length})
                  </div>
                  <div className="text-[11px] text-zinc-400">
                    Another hub asked to remove these files here. Nothing is moved to the Trash until you approve it.
                  </div>
                  {removalRequests.map((req) => (
                    <div key={req.id} className="p-2.5 rounded-xl bg-black/35 border border-amber-400/25 flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[11px] text-white font-semibold truncate">
                          {req.title || 'Untitled item'}
                          {req.year ? ` (${req.year})` : ''}
                          {req.matchCount > 1 ? ` + ${req.matchCount - 1} more` : ''}
                        </div>
                        <div className="text-[10px] text-zinc-400 truncate">
                          Requested by {req.requestedBy} · {fmtAge(req.receivedAt)} ·{' '}
                          {req.keepWatched
                            ? req.markWatched
                              ? 'keeps it as watched in the library'
                              : 'keeps it in the library'
                            : 'removes it from the library'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          onClick={() => handleDecideRemoval(req, 'reject')}
                          disabled={decidingRemoval === req.id}
                          className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 border border-white/15 text-zinc-100 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                        >
                          Keep files
                        </button>
                        <button
                          onClick={() => handleDecideRemoval(req, 'approve')}
                          disabled={decidingRemoval === req.id}
                          className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/35 border border-rose-400/35 text-rose-100 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                        >
                          Move to Trash
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {peerMesh.pulls.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-cyan-300">
                    Local Copy Transfers ({peerMesh.pulls.length})
                  </div>
                  {peerMesh.pulls.slice(0, 5).map((job) => (
                    <div key={job.id} className="p-2.5 rounded-xl bg-black/35 border border-white/10 space-y-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-white font-semibold truncate">{job.title} ← {job.peerLabel}</span>
                        <span className={job.status === 'completed' ? 'text-emerald-300 font-bold' : job.status === 'failed' ? 'text-rose-300' : 'text-cyan-300 font-bold'}>
                          {job.status === 'completed' ? 'Saved Local' : job.status === 'failed' ? job.error || 'Failed' : `${job.pct}% (${formatBytes(job.bytesDone)})`}
                        </span>
                      </div>
                      <div className="h-1 rounded-full bg-white/10 overflow-hidden">
                        <div className="h-full bg-cyan-400 transition-all" style={{ width: `${job.pct}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Retired Daemon Leftovers Cleanup Banner */}
          {retiredLeftovers.length > 0 && (
            <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-400/30 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-xs font-bold text-amber-200 flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4" /> {retiredLeftovers.length} Retired Old-Stack Folders Found on SSD
                </div>
                <div className="text-[11px] text-amber-200/80">
                  Safely move retired Jellyfin/Jellyseerr/*arr leftovers to {plat.trashLabel} (100% recoverable).
                </div>
              </div>
              <button
                onClick={handleCleanRetired}
                disabled={cleaningRetired}
                className="px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-black text-xs font-bold cursor-pointer"
              >
                {cleaningRetired ? 'Cleaning...' : `Reclaim via ${plat.trashLabel}`}
              </button>
            </div>
          )}

          {/* Smart Download Quality Profile + Hardware Bridges (Sonos Beam Gen 2 & Pixel/Android ADB) */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="p-4 rounded-2xl bg-[#101420] border border-white/10 space-y-2.5">
              <div className="text-xs font-bold text-white flex items-center gap-2">
                <Sliders className="w-4 h-4 text-indigo-400" /> Global Smart Download Quality Profile
              </div>
              <p className="text-[11px] text-zinc-400">
                Used by 1-click Smart Download and Antigravity Neon XHigh Release Adjudicator.
              </p>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: 'uhd_4k_hdr', label: '4K HDR / DV', sub: 'OLED Showcase · 4–22 GB' },
                  { id: 'balanced_1080p', label: '1080p Balanced', sub: 'Sweet Spot · 1.5–9 GB' },
                  { id: 'compact_hevc', label: 'Compact HEVC', sub: 'SSD Saver · ≤ 3.5 GB' },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    onClick={() => handleSaveProfile(opt.id)}
                    className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                      qualityProfile === opt.id
                        ? 'bg-indigo-500/25 border-indigo-400/50 text-white'
                        : 'bg-white/[0.03] border-white/10 text-zinc-300 hover:bg-white/[0.07]'
                    }`}
                  >
                    <div className="text-xs font-bold">{opt.label}</div>
                    <div className="text-[10px] text-zinc-400 mt-0.5">{opt.sub}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-[#101420] border border-white/10 space-y-3">
              <div className="text-xs font-bold text-white flex items-center gap-2">
                <Volume2 className="w-4 h-4 text-cyan-400" /> Hardware Bridges (Local LAN &amp; Tailscale)
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white flex items-center gap-1.5">
                      <Moon className="w-3.5 h-3.5 text-amber-300" /> Sonos Beam Gen 2
                      <span className={`w-1.5 h-1.5 rounded-full ${hardware?.sonos.online ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
                    </div>
                    <div className="text-[10px] text-zinc-400">
                      {hardware?.sonos.ip ? `${hardware.sonos.ip}:1400 · ` : ''}
                      Night Sound: {hardware?.sonos.nightMode ? 'ON' : 'OFF'} · Speech: {hardware?.sonos.speechEnhancement ? 'ON' : 'OFF'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => handleToggleAutoSonos(!cinemaModeSonos)}
                      className={`px-2 py-1 rounded-lg text-[10px] font-semibold border cursor-pointer ${
                        cinemaModeSonos ? 'bg-indigo-500/20 border-indigo-400/35 text-indigo-200' : 'bg-white/5 border-white/10 text-zinc-400'
                      }`}
                    >
                      Auto ≥10PM: {cinemaModeSonos ? 'ON' : 'OFF'}
                    </button>
                    <button
                      onClick={handleToggleSonosNightNow}
                      disabled={sonosBusy || !hardware?.sonos.online}
                      className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[10px] font-bold text-white cursor-pointer disabled:opacity-40"
                    >
                      {sonosBusy ? '...' : hardware?.sonos.nightMode ? 'Disable' : 'Night Mode'}
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-white/[0.03] border border-white/5">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white flex items-center gap-1.5">
                      <Smartphone className="w-3.5 h-3.5 text-emerald-400" /> {hardware?.pixel.model || 'Android / Pixel ADB'}
                      <span className={`w-1.5 h-1.5 rounded-full ${hardware?.pixel.connected ? 'bg-emerald-400' : 'bg-zinc-500'}`} />
                    </div>
                    <div className="text-[10px] text-zinc-400 truncate">
                      {hardware?.pixel.connected
                        ? `ADB Connected (${hardware.pixel.serial}) — use "Push to Device" inside any local Movie, Episode, or eBook`
                        : 'Connect phone via USB or Tailscale ADB to enable 1-click travel sync'}
                    </div>
                  </div>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold shrink-0 ${hardware?.pixel.connected ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/5 text-zinc-500'}`}>
                    {hardware?.pixel.connected ? 'READY' : 'OFFLINE'}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Apple TV (MediaHubTV) Direct LAN Pairing & Zero-Transcode HLS Remux Card */}
          <div className="p-4 rounded-2xl bg-gradient-to-br from-indigo-950/35 via-[#101420] to-violet-950/20 border border-indigo-400/25 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-bold text-white flex flex-wrap items-center gap-2">
                  <Tv className="w-4 h-4 text-indigo-400" />
                  Apple TV (MediaHubTV) · Direct LAN &amp; Tailscale Bridge
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                      tvStatus?.tvLanEnabled ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/10 text-zinc-400'
                    }`}
                  >
                    {tvStatus?.tvLanEnabled ? `LAN :${tvStatus.tvPort} READY` : 'STANDBY'}
                  </span>
                  {tvStatus?.ffmpegAvailable && (
                    <span className="px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-400/30 text-[10px] font-semibold text-cyan-200">
                      Zero-Transcode fMP4 HLS
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-zinc-400 mt-0.5">
                  Browse, Discover, Download to Legion/MacBook, and stream 4K HDR MKVs natively on Apple TV.
                  {tvStatus?.lanUrls?.[0] ? (
                    <>
                      {' '}
                      LAN endpoint: <code className="text-zinc-200">{tvStatus.lanUrls[0]}</code>
                    </>
                  ) : null}
                </div>
                {tvStatus && !tvStatus.tvLanEnabled && (
                  <div className="text-[11px] text-amber-200/90 mt-1">
                    The LAN bridge is off. Start the hub with <code className="text-zinc-200">MEDIAHUB_TV_LAN=1</code> (or set{' '}
                    <code className="text-zinc-200">"tvLan": true</code> in secrets.json) and restart it so Apple TVs on your home
                    network can pair and stream.
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={handleStartTvPairing}
                disabled={tvPairingBusy}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold shadow-md shadow-indigo-500/20 cursor-pointer disabled:opacity-50"
              >
                {tvPairingBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Tv className="w-3.5 h-3.5" />}
                {tvStatus?.activePin ? 'Regenerate 6-Digit PIN' : 'Pair Apple TV (6-Digit PIN)'}
              </button>
            </div>

            {tvStatus?.activePin && (
              <div className="p-3.5 rounded-xl bg-indigo-500/15 border border-indigo-400/40 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[10px] font-bold uppercase tracking-wider text-indigo-200">
                    Enter this 6-digit PIN in MediaHubTV on Apple TV
                  </div>
                  <div className="text-2xl font-black tracking-[0.35em] text-white font-mono mt-1">
                    {tvStatus.activePin.pin}
                  </div>
                </div>
                <div className="text-[11px] text-indigo-200/80 text-right">
                  <div>Single-use · Auto-configures both Legion &amp; MacBook</div>
                  <div className="text-[10px] text-zinc-300 mt-0.5">
                    Expires at {new Date(tvStatus.activePin.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </div>
                </div>
              </div>
            )}

            {tvStatus && tvStatus.devices.length > 0 && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {tvStatus.devices.map((dev) => (
                  <div key={dev.id} className="p-2.5 rounded-xl bg-black/30 border border-white/10 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-white truncate flex items-center gap-1.5">
                        <Tv className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        {dev.name}
                        {dev.model && <span className="text-[10px] font-mono text-zinc-400">({dev.model})</span>}
                      </div>
                      <div className="text-[10px] text-zinc-400 truncate mt-0.5">
                        {dev.remoteIp || 'Paired'} · Active {fmtAge(dev.lastSeenAt)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleRevokeTvDevice(dev.id, dev.name)}
                      className="px-2 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 text-rose-300 text-[10px] font-semibold cursor-pointer shrink-0"
                    >
                      Unpair
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Standardized Naming Convention + Downloads Opt-In Card */}
          <div className="p-4 rounded-2xl bg-[#101420] border border-white/10 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="font-bold text-white flex items-center gap-2">
                <FolderSync className="w-4 h-4 text-emerald-400" /> Standardized Naming Format (Auto-Runs Every 3 Min)
              </div>
              <button
                type="button"
                onClick={() => handleToggleImportDownloads(!importDownloadsVideos)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                  importDownloadsVideos
                    ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                    : 'bg-white/[0.04] border-white/10 text-zinc-400 hover:text-zinc-200'
                }`}
                title="By default MediaHub only indexes and organizes ~/Media/* folders and leaves downloaded videos in Downloads/tor untouched"
              >
                Import from Downloads/tor: {importDownloadsVideos ? 'ON' : 'OFF (Default)'}
              </button>
              <button
                type="button"
                onClick={() => handleToggleReplaceUpgrades(!replaceUpgrades)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
                  replaceUpgrades
                    ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200'
                    : 'bg-white/[0.04] border-white/10 text-zinc-400 hover:text-zinc-200'
                }`}
                title="When the organizer files a higher-quality copy of a movie or episode, move the lower-quality copy to the Trash instead of keeping both"
              >
                Replace upgraded copies: {replaceUpgrades ? 'ON' : 'OFF (Default)'}
              </button>
            </div>
            {(() => {
              const sep = plat.isWindows ? '\\' : '/';
              return (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px] font-mono text-zinc-300">
                  <div className="p-2.5 rounded-xl bg-black/30 border border-white/5">
                    <span className="text-indigo-300 font-sans font-semibold block mb-0.5">Movies</span>
                    {`${plat.mediaRootDisplay}${sep}Movies${sep}Title (Year)${sep}Title (Year) [Res Source Codec].mkv`}
                  </div>
                  <div className="p-2.5 rounded-xl bg-black/30 border border-white/5">
                    <span className="text-emerald-300 font-sans font-semibold block mb-0.5">TV Shows</span>
                    {`${plat.mediaRootDisplay}${sep}TV${sep}Show (Year)${sep}Season 01${sep}Show - S01E01 - Ep Title [Res Codec].mkv`}
                  </div>
                </div>
              );
            })()}
          </div>

          {/* Local Storage Meter */}
          {storage && (
            <div className="p-5 rounded-2xl bg-[#101420] border border-white/10 space-y-3">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-white">{plat.storageLabel}</span>
                <span className="text-zinc-300 tabular-nums">
                  {formatBytes(storage.usedBytes)} used / {formatBytes(storage.totalBytes)} total ·{' '}
                  <strong className="text-emerald-300">{formatBytes(storage.availBytes)} free</strong>
                </span>
              </div>
              <div className="h-2.5 rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-indigo-500 via-violet-500 to-cyan-400"
                  style={{ width: `${Math.min(100, Math.round((storage.usedBytes / Math.max(1, storage.totalBytes)) * 100))}%` }}
                />
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-2">
                {storage.categories.map((cat) => (
                  <div key={cat.key} className="p-3 rounded-xl bg-white/[0.03] border border-white/5">
                    <div className="text-[11px] text-zinc-400">{cat.label}</div>
                    <div className="text-sm font-bold text-white mt-0.5 tabular-nums">{formatBytes(cat.sizeBytes)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Recent Organizer Traceability Log */}
          {organizerLog.length > 0 && (
            <div className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Recent File Organizer &amp; Rename Log ({organizerLog.length})
              </h2>
              <div className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
                {organizerLog.slice(0, 25).map((entry) => (
                  <div key={entry.id} className="p-2.5 rounded-xl bg-[#101420] border border-white/[0.06] text-[11px] flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <span className="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 font-mono text-[10px] uppercase mr-2">
                        {entry.action}
                      </span>
                      <span className="text-zinc-200 font-medium break-all">{shortenHomePath(entry.toPath)}</span>
                      <div className="text-[10px] text-zinc-500 truncate mt-0.5">
                        From: {shortenHomePath(entry.fromPath)} · {entry.note}
                      </div>
                    </div>
                    <span className="text-[10px] text-zinc-500 shrink-0">{fmtAge(entry.createdAt)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Largest Media Items */}
          {storage && (
            <div className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Largest Media Items on Disk ({storage.items.length})
              </h2>
              {storage.items.map((it) => (
                <div key={it.path} className="flex items-center justify-between gap-4 p-3 rounded-xl bg-[#101420] border border-white/[0.07]">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-white truncate">{it.name}</div>
                    <div className="text-[11px] text-zinc-400 mt-0.5">
                      {it.category} · <span className="text-zinc-200 font-medium">{formatBytes(it.sizeBytes)}</span>
                    </div>
                  </div>
                  <button
                    onClick={() => onTrashItem(it.path, it.name)}
                    className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 text-rose-300 border border-rose-400/20 text-xs font-medium cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Move to {plat.trashLabel}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ==================== SUB-TAB 3: CUSTOM SOURCES, TRACKERS & PROWLARR INDEXERS ==================== */}
      {subTab === 'trackers' && (
        <div className="space-y-5">
          {/* Custom Sources, Mirrors & Indexer Adapters */}
          <div className="p-5 rounded-2xl bg-[#101420] border border-white/10 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="text-sm font-bold text-white flex items-center gap-2">
                  <Globe className="w-4 h-4 text-cyan-400" />
                  Custom Sources, Indexers &amp; Book Mirrors ({customSources.filter((s) => s.enabled).length} Active)
                </div>
                <div className="text-xs text-zinc-400">
                  Bring your own public Torznab feeds, movie/TV/DHT JSON APIs, magnet RSS feeds, or direct book mirrors. Stored strictly locally — automatically wired into Search, Smart Download, Local FTS5 Index, and <code className="text-cyan-300">/torznab/custom/:id</code>.
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowAddSource((v) => !v);
                    setShowImportSources(false);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Source
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowImportSources((v) => !v);
                    setShowAddSource(false);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-zinc-200 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" /> Import JSON
                </button>
                {customSources.length > 0 && (
                  <button
                    type="button"
                    onClick={handleExportCustomSources}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/[0.06] hover:bg-white/12 text-xs text-zinc-300 cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" /> Copy JSON
                  </button>
                )}
              </div>
            </div>

            {showAddSource && (
              <form onSubmit={handleAddCustomSource} className="p-4 rounded-xl bg-black/35 border border-cyan-400/25 space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[10px] uppercase tracking-wider text-zinc-400 mb-1">Display Name</label>
                    <input
                      value={srcName}
                      onChange={(e) => setSrcName(e.target.value)}
                      placeholder="e.g. Public Movie Mirror"
                      className="w-full px-3 py-2 rounded-xl bg-white/[0.06] border border-white/10 text-xs text-white placeholder:text-zinc-500 outline-none focus:border-cyan-400/60"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] uppercase tracking-wider text-zinc-400 mb-1">Adapter Protocol</label>
                    <select
                      value={srcAdapter}
                      onChange={(e) => {
                        const next = e.target.value as CustomSourceAdapter;
                        setSrcAdapter(next);
                        const meta = sourceAdapters.find((a) => a.id === next);
                        if (meta) setSrcCategory(meta.categoryDefault);
                      }}
                      className="w-full px-3 py-2 rounded-xl bg-[#121624] border border-white/10 text-xs text-white outline-none focus:border-cyan-400/60"
                    >
                      {(sourceAdapters.length > 0
                        ? sourceAdapters
                        : [
                            { id: 'torznab', label: 'Torznab XML Feed' },
                            { id: 'book-mirror-md5', label: 'Direct Book Mirror (MD5/HTML)' },
                            { id: 'movie-json-api', label: 'Movie Catalog JSON API (v2)' },
                            { id: 'tv-json-api', label: 'TV Episode JSON API' },
                            { id: 'dht-csv-api', label: 'DHT Search JSON API (/service/search)' },
                            { id: 'dht-search-api', label: 'DHT Search JSON API (/api/v1/search)' },
                            { id: 'audiobook-html', label: 'Audiobook HTML Mirror' },
                            { id: 'rss-magnet', label: 'Generic Magnet / Torrent RSS Feed' },
                          ]
                      ).map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] uppercase tracking-wider text-zinc-400 mb-1">Category Scope</label>
                    <select
                      value={srcCategory}
                      onChange={(e) => setSrcCategory(e.target.value as CustomSourceCategory)}
                      className="w-full px-3 py-2 rounded-xl bg-[#121624] border border-white/10 text-xs text-white outline-none focus:border-cyan-400/60"
                    >
                      <option value="all">All Categories</option>
                      <option value="movie">Movies</option>
                      <option value="tv">TV Shows</option>
                      <option value="book">eBooks</option>
                      <option value="audiobook">Audiobooks</option>
                      <option value="music">Music</option>
                      <option value="game">Games</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <div className={activeAdapterMeta?.supportsApiKey ? 'md:col-span-2' : 'md:col-span-3'}>
                    <label className="block text-[10px] uppercase tracking-wider text-zinc-400 mb-1">Endpoint / Mirror Base URL</label>
                    <input
                      value={srcUrl}
                      onChange={(e) => setSrcUrl(e.target.value)}
                      placeholder={activeAdapterMeta?.placeholderUrl || 'https://mirror.example'}
                      className="w-full px-3 py-2 rounded-xl bg-white/[0.06] border border-white/10 text-xs text-white font-mono placeholder:text-zinc-500 outline-none focus:border-cyan-400/60"
                    />
                  </div>
                  {activeAdapterMeta?.supportsApiKey && (
                    <div>
                      <label className="block text-[10px] uppercase tracking-wider text-zinc-400 mb-1">API Key (Optional)</label>
                      <input
                        type="password"
                        value={srcApiKey}
                        onChange={(e) => setSrcApiKey(e.target.value)}
                        placeholder="Optional apikey"
                        className="w-full px-3 py-2 rounded-xl bg-white/[0.06] border border-white/10 text-xs text-white font-mono placeholder:text-zinc-500 outline-none focus:border-cyan-400/60"
                      />
                    </div>
                  )}
                </div>

                {activeAdapterMeta && (
                  <div className="text-[11px] text-zinc-400">{activeAdapterMeta.description}</div>
                )}

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddSource(false)}
                    className="px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/10 text-xs text-zinc-300 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={srcBusy}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-black text-xs font-bold cursor-pointer disabled:opacity-60"
                  >
                    {srcBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                    Save Source
                  </button>
                </div>
              </form>
            )}

            {showImportSources && (
              <div className="p-4 rounded-xl bg-black/35 border border-indigo-400/25 space-y-2.5">
                <div className="text-xs font-semibold text-zinc-200">
                  Bulk Import Custom Sources (JSON Array)
                </div>
                <textarea
                  value={importJson}
                  onChange={(e) => setImportJson(e.target.value)}
                  rows={5}
                  placeholder={`[\n  { "name": "My Movie Mirror", "adapter": "movie-json-api", "baseUrl": "https://movies.example" },\n  { "name": "My Book Mirror", "adapter": "book-mirror-md5", "baseUrl": "https://books.example" }\n]`}
                  className="w-full p-3 rounded-xl bg-white/[0.05] border border-white/10 text-[11px] font-mono text-zinc-200 placeholder:text-zinc-500 outline-none focus:border-indigo-400/60"
                />
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowImportSources(false)}
                    className="px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/10 text-xs text-zinc-300 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={srcBusy || !importJson.trim()}
                    onClick={handleImportCustomSources}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                  >
                    {srcBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                    Import Pack
                  </button>
                </div>
              </div>
            )}

            {customSources.length === 0 ? (
              <div className="p-4 rounded-xl bg-gradient-to-br from-indigo-500/[0.08] via-cyan-500/[0.04] to-transparent border border-white/10 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1 max-w-2xl">
                  <div className="text-xs font-bold text-white flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-cyan-300" />
                    Squeaky-clean out of the box.
                  </div>
                  <p className="text-[11px] text-zinc-300 leading-relaxed">
                    MediaHub ships strictly with open-media catalogs (Archive.org, Project Gutenberg, Standard Ebooks, LibriVox, FOSS Torrents) and Bring-Your-Own Prowlarr. Looking for the rest of the <em>Library of Alexandria</em>? Add your chosen public torrent APIs, Torznab feeds, RSS mirrors, or shadow-library book mirrors here — your endpoints stay strictly local on your machine.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAddSource(true)}
                  className="shrink-0 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-xs font-semibold text-white cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5 text-cyan-300" /> Add Your First Source
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {customSources.map((src) => {
                  const probe = srcProbeResults[src.id];
                  const adapterMeta = sourceAdapters.find((a) => a.id === src.adapter);
                  const torznabUrl = `${window.location.origin}/torznab/custom/${src.id}`;
                  return (
                    <div
                      key={src.id}
                      className={`p-3.5 rounded-xl border space-y-2 ${
                        src.enabled ? 'bg-black/30 border-white/10' : 'bg-black/15 border-white/[0.05] opacity-65'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-white flex items-center gap-1.5 flex-wrap">
                            <span className="truncate">{src.name}</span>
                            <span className="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-400/30 text-[9px] font-semibold text-cyan-200">
                              {adapterMeta?.label || src.adapter}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-white/10 text-[9px] uppercase text-zinc-300">
                              {src.category}
                            </span>
                          </div>
                          <div className="text-[11px] font-mono text-zinc-400 truncate mt-0.5" title={src.baseUrl}>
                            {src.baseUrl}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleToggleCustomSource(src)}
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold cursor-pointer shrink-0 ${
                            src.enabled
                              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/35'
                              : 'bg-white/10 text-zinc-400 border border-white/10'
                          }`}
                        >
                          {src.enabled ? 'Enabled' : 'Paused'}
                        </button>
                      </div>

                      {probe && (
                        <div className={`text-[10px] flex items-center gap-1.5 ${probe.ok ? 'text-emerald-300' : 'text-amber-300'}`}>
                          {probe.ok ? <CheckCircle2 className="w-3 h-3 shrink-0" /> : <AlertTriangle className="w-3 h-3 shrink-0" />}
                          <span>{probe.message}</span>
                          {probe.latencyMs > 0 && <span className="opacity-70">({probe.latencyMs} ms)</span>}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-white/[0.06]">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleTestCustomSource(src)}
                            disabled={testingSrcId === src.id}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.07] hover:bg-white/15 text-[10px] font-semibold text-zinc-200 cursor-pointer"
                          >
                            {testingSrcId === src.id ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                            Test
                          </button>
                          {src.adapter !== 'book-mirror-md5' && (
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard?.writeText(torznabUrl).catch(() => {});
                                onToast(`Copied Torznab bridge URL: ${torznabUrl}`);
                              }}
                              title={`Copy local Torznab bridge URL (${torznabUrl}) for Prowlarr`}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.07] hover:bg-white/15 text-[10px] text-zinc-300 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" /> Torznab URL
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleDeleteCustomSource(src)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-[10px] font-semibold text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" /> Remove
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Tracker Freshness + Auto-Refresh Summary */}
          <div className="p-5 rounded-2xl bg-[#101420] border border-white/10 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-bold text-white flex items-center gap-2">
                <Radio className="w-4 h-4 text-emerald-400" />
                Public Magnet Trackers ({trackers?.trackers.count ?? 0} Active)
              </div>
              <div className="text-xs text-zinc-400">
                Source: <span className="text-zinc-200">{trackers?.trackers.source ?? 'ngosang/trackerslist (best + all + all HTTPS) + cf.trackerslist.com (best)'}</span> · Last updated:{' '}
                <strong className="text-emerald-300">{fmtAge(trackers?.trackers.updatedAt ?? 0)}</strong> · Auto-refreshes every{' '}
                <strong className="text-white">{trackers?.trackers.refreshIntervalHours ?? 12}h</strong> (auto-injected into every magnet + synced to Transmission).
              </div>
              {trackers?.trackers.sources && trackers.trackers.sources.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1">
                  {trackers.trackers.sources.map((src) => (
                    <span
                      key={src.id || src.url}
                      title={src.url}
                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] border ${
                        src.ok
                          ? 'bg-emerald-500/10 border-emerald-400/25 text-emerald-300'
                          : 'bg-white/5 border-white/10 text-zinc-400'
                      }`}
                    >
                      <span>{src.label}</span>
                      {src.count > 0 && <span className="tabular-nums opacity-80">({src.count})</span>}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={handleRefreshTrackers}
                disabled={refreshingTrackers}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold cursor-pointer"
              >
                {refreshingTrackers ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                Update Trackers Now
              </button>
              <button
                onClick={() => openEnginePopout('http://localhost:9696/', 'Prowlarr Indexers')}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs text-zinc-200 cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" /> Prowlarr UI
              </button>
            </div>
          </div>

          {/* Prowlarr Telemetry Stats */}
          {trackers && (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                {[
                  { label: 'Total Indexers', val: String(trackers.prowlarr.total), cls: 'text-white' },
                  { label: 'Healthy Online', val: String(trackers.prowlarr.healthy), cls: 'text-emerald-400' },
                  { label: 'Temp Backoff', val: String(trackers.prowlarr.degraded), cls: trackers.prowlarr.degraded > 0 ? 'text-amber-300' : 'text-zinc-400' },
                  { label: 'Avg Query Latency', val: `${trackers.prowlarr.avgLatencyMs} ms`, cls: 'text-cyan-300' },
                  { label: 'Total Searches / Grabs', val: `${trackers.prowlarr.totalQueries} / ${trackers.prowlarr.totalGrabs}`, cls: 'text-indigo-300' },
                ].map((m) => (
                  <div key={m.label} className="p-3.5 rounded-2xl bg-[#101420] border border-white/10">
                    <div className="text-[11px] text-zinc-400">{m.label}</div>
                    <div className={`text-lg font-extrabold mt-0.5 tabular-nums ${m.cls}`}>{m.val}</div>
                  </div>
                ))}
              </div>

              {trackers.prowlarr.warnings.length > 0 && (
                <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-400/25 space-y-1">
                  {trackers.prowlarr.warnings.map((w, i) => (
                    <div key={i} className="text-[11px] text-amber-200 flex items-center gap-2">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> {w}
                    </div>
                  ))}
                </div>
              )}

              {/* Searchable Indexers Grid */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    Live Indexer Health &amp; Telemetry ({filteredIndexers.length})
                  </h2>
                  <div className="relative w-56">
                    <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      value={ixFilter}
                      onChange={(e) => setIxFilter(e.target.value)}
                      placeholder="Filter indexers..."
                      className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-white/[0.05] border border-white/10 text-xs text-white placeholder:text-zinc-500 outline-none focus:border-indigo-400/60"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                  {filteredIndexers.map((ix) => (
                    <div
                      key={ix.id}
                      className={`p-3 rounded-xl border flex items-center justify-between gap-2 ${
                        ix.healthy
                          ? 'bg-[#101420] border-white/[0.08]'
                          : 'bg-amber-500/[0.05] border-amber-400/25'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white flex items-center gap-1.5 truncate">
                          {ix.healthy ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          )}
                          <span className="truncate">{ix.name}</span>
                        </div>
                        <div className="text-[10px] text-zinc-400 mt-0.5 flex items-center gap-2">
                          <span>{ix.avgMs ? `${ix.avgMs} ms` : 'idle'}</span>
                          <span>· {ix.queries} queries</span>
                          {ix.grabs > 0 && <span className="text-emerald-300">· {ix.grabs} grabs</span>}
                          {ix.failedQueries > 0 && <span className="text-amber-300">· {ix.failedQueries} err</span>}
                        </div>
                      </div>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                          ix.healthy ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/20 text-amber-200'
                        }`}
                      >
                        {ix.healthy ? 'OK' : 'BACKOFF'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
