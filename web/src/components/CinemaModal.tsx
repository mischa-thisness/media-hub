import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  BookDown,
  Bookmark,
  Check,
  CheckCheck,
  CheckCircle2,
  Circle,
  Compass,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  HardDrive,
  Loader2,
  Music,
  Play,
  Radio,
  Search,
  Smartphone,
  Sparkles,
  Star,
  Subtitles,
  Trash2,
  Volume2,
  Wifi,
  X,
} from 'lucide-react';
import { apiFetch, formatBytes, formatDuration, getPlatformInfo, isAndroidNativeShell, launchGameNative, playInExternalPlayer, resolveImgSrc, revealInFileManager } from '../lib/api';
import { getPartDurations, splitBookPosition } from '../lib/audiobookParts';
import type {
  AiModelTier,
  AudioTrack,
  AvailabilityInfo,
  BookExternalRatings,
  CinemaDetail,
  DiscoverItem,
  BookMirrorRelease,
  LocalMediaItem,
  MeshRemovalResult,
  OpenBookRelease,
  PersonDetail,
  SeasonEpisode,
  SubtitleCandidate,
  TitleSynthesis,
  TorrentRelease,
} from '../lib/types';

export type ModalTarget =
  | { kind: 'discover'; item: DiscoverItem }
  | { kind: 'local'; item: LocalMediaItem }
  | { kind: 'person'; personId: number; name: string };

interface Props {
  target: ModalTarget;
  watchlistKeys: Set<string>;
  onClose: () => void;
  onNavigate?: (next: ModalTarget) => void;
  onToast: (msg: string) => void;
  onWatchlistChanged: () => void;
  onLibraryChanged: () => void;
  onPlayTrailer?: (trailerKey: string, title: string) => void;
  onPlayAudioQueue?: (tracks: AudioTrack[], startIndex?: number) => void;
  onOpenReader?: (book: LocalMediaItem) => void;
  onOpenEmulator?: (game: LocalMediaItem) => void;
}

const CAT_BY_TYPE: Record<string, string> = {
  movie: 'movies',
  tv: 'tv',
  book: 'books',
  audiobook: 'audiobooks',
  music: 'music',
  game: 'games',
};

export const CinemaModal: React.FC<Props> = ({
  target,
  watchlistKeys,
  onClose,
  onToast,
  onWatchlistChanged,
  onLibraryChanged,
  onPlayTrailer,
  onPlayAudioQueue,
  onOpenReader,
  onOpenEmulator,
}) => {
  const plat = getPlatformInfo();
  const [history, setHistory] = useState<ModalTarget[]>([]);
  const [current, setCurrent] = useState<ModalTarget>(target);
  const torrentsReqIdRef = useRef(0);

  // Loaded states
  const [cinema, setCinema] = useState<CinemaDetail | null>(null);
  const [localDetail, setLocalDetail] = useState<{ item: LocalMediaItem; children: LocalMediaItem[] } | null>(null);
  const [person, setPerson] = useState<PersonDetail | null>(null);
  const [selectedSeason, setSelectedSeason] = useState<number>(1);
  const [seasonEpisodes, setSeasonEpisodes] = useState<SeasonEpisode[]>([]);
  const [loadingSeason, setLoadingSeason] = useState(false);
  const [musicTracks, setMusicTracks] = useState<Array<{ trackNumber: number; title: string; artist: string; durationSec: number; previewUrl: string | null }>>([]);
  const [previewAudio, setPreviewAudio] = useState<HTMLAudioElement | null>(null);

  // Availability probe & Antigravity Neon XHigh Synthesis states
  const [availability, setAvailability] = useState<AvailabilityInfo | null>(null);
  const aiTier: AiModelTier = 'neon-xhigh';
  const [aiDossier, setAiDossier] = useState<TitleSynthesis | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  // Personal 1-5 Star Rating, OpenSubtitles v3 Drawer, Pixel Push, Spoiler-Free Recap, AI Release Adjudicator
  const [userStars, setUserStars] = useState<number>(0);
  const [subTarget, setSubTarget] = useState<{ itemId: string; label: string; season?: number; episode?: number } | null>(null);
  const [subCandidates, setSubCandidates] = useState<SubtitleCandidate[]>([]);
  const [subLoading, setSubLoading] = useState(false);
  const [pixelPushing, setPixelPushing] = useState(false);
  const [pullingLocal, setPullingLocal] = useState(false);
  const [recap, setRecap] = useState<{ model: string; title: string; bullets: string[]; watchForNext: string } | null>(null);
  const [recapLoading, setRecapLoading] = useState(false);
  const [aiReleasePick, setAiReleasePick] = useState<{ model: string; bestIndex: number; reason: string; warnings: string } | null>(null);
  const [aiPickLoading, setAiPickLoading] = useState(false);

  // Downloads & releases states
  const [loadingMain, setLoadingMain] = useState(false);
  const [smartBusy, setSmartBusy] = useState(false);
  const [smartDone, setSmartDone] = useState<string | null>(null);
  const [showReleases, setShowReleases] = useState(false);
  const [releases, setReleases] = useState<TorrentRelease[]>([]);
  const [loadingRel, setLoadingRel] = useState(false);
  const [bookMirrorRels, setBookMirrorRels] = useState<BookMirrorRelease[]>([]);
  const [bookMirrorsConfigured, setBookMirrorsConfigured] = useState<boolean>(true);
  const [loadingLg, setLoadingLg] = useState(false);
  const [openBookRels, setOpenBookRels] = useState<OpenBookRelease[]>([]);
  const [loadingOpenBooks, setLoadingOpenBooks] = useState(false);
  const [bookRatings, setBookRatings] = useState<BookExternalRatings | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [customQuery, setCustomQuery] = useState('');

  // Remove Files (Keep as Watched + Peer-Mesh Bidirectional Cleanup) Confirmation State
  const [removePrompt, setRemovePrompt] = useState<{
    itemId: string;
    title: string;
    subtitle?: string;
    watchedOnly?: boolean;
    nodes: Array<{ nodeName: string; label: string; isLocal: boolean; sizeBytes: number }>;
    sizeBytes: number;
  } | null>(null);
  const [removeKeepWatched, setRemoveKeepWatched] = useState(true);
  const [removeMarkWatched, setRemoveMarkWatched] = useState(false);
  const [removeAcrossMesh, setRemoveAcrossMesh] = useState(false);
  const [removingFiles, setRemovingFiles] = useState(false);

  useEffect(() => {
    setCurrent(target);
    setHistory([]);
  }, [target]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previewAudio?.pause();
    };
  }, [onClose, previewAudio]);

  const pushNavigate = (next: ModalTarget) => {
    previewAudio?.pause();
    setHistory((h) => [...h, current]);
    setCurrent(next);
  };

  const popBack = () => {
    previewAudio?.pause();
    setHistory((h) => {
      if (h.length === 0) return h;
      const prev = h[h.length - 1];
      setCurrent(prev);
      return h.slice(0, -1);
    });
  };

  // Load detail data whenever `current` changes
  useEffect(() => {
    let cancelled = false;
    setCinema(null);
    setLocalDetail(null);
    setPerson(null);
    setSeasonEpisodes([]);
    setMusicTracks([]);
    setReleases([]);
    setBookMirrorRels([]);
    setOpenBookRels([]);
    setSmartDone(null);
    setShowReleases(false);
    setAvailability(null);
    setAiDossier(null);
    setAiError(null);
    setUserStars(0);
    setSubTarget(null);
    setSubCandidates([]);
    setRecap(null);
    setAiReleasePick(null);
    setRemovePrompt(null);

    if (current.kind === 'person') {
      setLoadingMain(true);
      apiFetch<PersonDetail>(`/api/hub/discover/person/${current.personId}`)
        .then((d) => !cancelled && setPerson(d))
        .catch(() => {})
        .finally(() => !cancelled && setLoadingMain(false));
      return () => {
        cancelled = true;
      };
    }

    if (current.kind === 'local') {
      const it = current.item;
      setCustomQuery(`${it.title} ${it.year}`.trim());
      setLoadingMain(true);
      const promises: Promise<any>[] = [
        apiFetch<{ item: LocalMediaItem; children: LocalMediaItem[] }>(`/api/hub/library/item/${encodeURIComponent(it.id)}`)
          .then((d) => !cancelled && setLocalDetail(d))
          .catch(() => {}),
      ];
      if ((it.category === 'movie' || it.category === 'tv_show') && it.tmdbId) {
        const tType = it.category === 'movie' ? 'movie' : 'tv';
        promises.push(
          apiFetch<CinemaDetail>(`/api/hub/discover/detail/${tType}/${it.tmdbId}`)
            .then((d) => {
              if (!cancelled) {
                setCinema(d);
                setUserStars(d.userRating?.stars ?? 0);
                if (d.seasons?.length) setSelectedSeason(d.seasons[0].seasonNumber);
              }
            })
            .catch(() => {})
        );
      }
      Promise.all(promises).finally(() => !cancelled && setLoadingMain(false));
      return () => {
        cancelled = true;
      };
    }

    // Discover item
    const item = current.item;
    const defaultQ = item.query || `${item.title} ${item.year || ''}`.trim();
    setCustomQuery(defaultQ);

    if ((item.mediaType === 'movie' || item.mediaType === 'tv') && item.tmdbId) {
      setLoadingMain(true);
      apiFetch<CinemaDetail>(`/api/hub/discover/detail/${item.mediaType}/${item.tmdbId}`)
        .then((d) => {
          if (!cancelled) {
            setCinema(d);
            setUserStars(d.userRating?.stars ?? 0);
            if (d.seasons?.length) setSelectedSeason(d.seasons[0].seasonNumber);
          }
        })
        .catch(() => {})
        .finally(() => !cancelled && setLoadingMain(false));
    } else if (item.mediaType === 'music' && item.collectionId) {
      apiFetch<{ tracks: any[] }>(`/api/hub/discover/music/${encodeURIComponent(item.collectionId)}`)
        .then((d) => !cancelled && setMusicTracks(d.tracks || []))
        .catch(() => {});
      setShowReleases(true);
      loadTorrents(defaultQ, 'music');
    } else if (item.mediaType === 'book') {
      setShowReleases(true);
      setLoadingLg(true);
      setLoadingOpenBooks(true);
      setBookRatings(null);
      apiFetch<BookExternalRatings>(
        `/api/hub/discover/book-ratings?title=${encodeURIComponent(item.title)}&author=${encodeURIComponent(item.subtitle || '')}`
      )
        .then((d) => !cancelled && setBookRatings(d))
        .catch(() => {});
      apiFetch<{ releases: BookMirrorRelease[]; configured?: boolean }>(
        `/api/hub/discover/book-mirrors?q=${encodeURIComponent(item.title)}`
      )
        .then((d) => {
          if (cancelled) return;
          setBookMirrorRels(d.releases || []);
          setBookMirrorsConfigured(d.configured !== false);
        })
        .catch(() => {})
        .finally(() => !cancelled && setLoadingLg(false));
      apiFetch<{ releases: OpenBookRelease[] }>(`/api/hub/discover/open-books?q=${encodeURIComponent(item.title)}`)
        .then((d) => !cancelled && setOpenBookRels(d.releases || []))
        .catch(() => {})
        .finally(() => !cancelled && setLoadingOpenBooks(false));
      loadTorrents(defaultQ, 'books');
    } else if (item.mediaType === 'audiobook' || item.mediaType === 'game') {
      setShowReleases(true);
      if (item.mediaType === 'audiobook') {
        setBookRatings(null);
        apiFetch<BookExternalRatings>(
          `/api/hub/discover/book-ratings?title=${encodeURIComponent(item.title)}&author=${encodeURIComponent(item.subtitle || '')}`
        )
          .then((d) => !cancelled && setBookRatings(d))
          .catch(() => {});
      }
      loadTorrents(defaultQ, item.mediaType);
    }

    return () => {
      cancelled = true;
    };
  }, [current]);

  // Load TV Season Episodes whenever cinema TV show or selectedSeason changes
  const reloadSeasonEpisodes = async (tmdbId: number, seasonNum: number) => {
    setLoadingSeason(true);
    try {
      const d = await apiFetch<{ episodes: SeasonEpisode[] }>(`/api/hub/discover/detail/tv/${tmdbId}/season/${seasonNum}`);
      setSeasonEpisodes(d.episodes || []);
    } catch {
      setSeasonEpisodes([]);
    } finally {
      setLoadingSeason(false);
    }
  };

  useEffect(() => {
    if (!cinema || cinema.mediaType !== 'tv' || !cinema.seasons.length) return;
    let cancelled = false;
    setLoadingSeason(true);
    apiFetch<{ episodes: SeasonEpisode[] }>(`/api/hub/discover/detail/tv/${cinema.tmdbId}/season/${selectedSeason}`)
      .then((d) => !cancelled && setSeasonEpisodes(d.episodes || []))
      .catch(() => !cancelled && setSeasonEpisodes([]))
      .finally(() => !cancelled && setLoadingSeason(false));
    return () => {
      cancelled = true;
    };
  }, [cinema?.tmdbId, selectedSeason]);

  // Fast background availability probe against Prowlarr indexers
  useEffect(() => {
    if (current.kind === 'person') return;
    const probeTitle = cinema?.title || (current.kind === 'discover' ? current.item.title : current.item.title);
    const probeYear = cinema?.year || (current.kind === 'discover' ? current.item.year || '' : current.item.year || '');
    const probeType =
      cinema?.mediaType ||
      (current.kind === 'discover'
        ? current.item.mediaType
        : current.item.category === 'tv_show'
        ? 'tv'
        : current.item.category === 'movie'
        ? 'movie'
        : 'movie');
    if (!probeTitle) return;
    const cat = CAT_BY_TYPE[probeType] || 'movies';
    const q = probeType === 'movie' ? `${probeTitle} ${probeYear}`.trim() : probeTitle;
    let cancelled = false;
    apiFetch<AvailabilityInfo>(`/api/hub/discover/availability?cat=${encodeURIComponent(cat)}&q=${encodeURIComponent(q)}`)
      .then((d) => !cancelled && setAvailability(d))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [current, cinema?.tmdbId]);

  const handleToggleWatched = async (itemId: string, watched: boolean, label?: string) => {
    try {
      await apiFetch('/api/hub/library/watched', {
        method: 'POST',
        body: JSON.stringify({ itemId, watched }),
      });
      // Immediately update in-modal episode & local detail states
      setSeasonEpisodes((prev) =>
        prev.map((ep) =>
          ep.localItem?.id === itemId
            ? {
                ...ep,
                localItem: {
                  ...ep.localItem,
                  completed: watched,
                  progressPct: watched ? 100 : 0,
                  positionSec: watched ? ep.localItem.durationSec : 0,
                },
              }
            : ep
        )
      );
      setLocalDetail((prev) => {
        if (!prev) return prev;
        return {
          item:
            prev.item.id === itemId
              ? { ...prev.item, completed: watched, progressPct: watched ? 100 : 0 }
              : prev.item,
          children: prev.children.map((c) =>
            c.id === itemId ? { ...c, completed: watched, progressPct: watched ? 100 : 0 } : c
          ),
        };
      });
      onLibraryChanged();
      onToast(watched ? `Marked ${label || 'item'} watched` : `Marked ${label || 'item'} unwatched`);
    } catch {
      onToast('Could not update watched state');
    }
  };

  const handleMarkUpTo = async (showId: string, seasonNum: number, upToEpisode: number) => {
    try {
      const r = await apiFetch<{ ok: boolean; updated: number }>('/api/hub/library/watched', {
        method: 'POST',
        body: JSON.stringify({ showId, seasonNum, upToEpisode, watched: true }),
      });
      if (cinema?.tmdbId) await reloadSeasonEpisodes(cinema.tmdbId, seasonNum);
      if (localDetail?.item.id === showId) {
        const refreshed = await apiFetch<{ item: LocalMediaItem; children: LocalMediaItem[] }>(
          `/api/hub/library/item/${encodeURIComponent(showId)}`
        ).catch(() => null);
        if (refreshed) setLocalDetail(refreshed);
      }
      onLibraryChanged();
      onToast(`Marked ${r.updated} episode${r.updated === 1 ? '' : 's'} (E1–E${upToEpisode}) as watched`);
    } catch {
      onToast('Could not batch-update watched state');
    }
  };

  const handleSynthesizeAi = async (force = false) => {
    setAiLoading(true);
    setAiError(null);
    try {
      const er = cinema?.externalRatings;
      const res = await apiFetch<{ ok: boolean; synthesis: TitleSynthesis }>('/api/hub/ai/synthesize', {
        method: 'POST',
        body: JSON.stringify({
          title,
          year,
          mediaType: mediaType === 'tv' ? 'tv' : 'movie',
          overview,
          genres,
          imdb: er?.imdb ? `${er.imdb.rating}/10 (${er.imdb.votes} votes)` : undefined,
          rt: er?.rottenTomatoes ? `${er.rottenTomatoes.critics}%` : undefined,
          metacritic: er?.metacritic ? `${er.metacritic.score}/100` : undefined,
          awards: er?.awards || undefined,
          tier: aiTier,
          force,
        }),
      });
      setAiDossier(res.synthesis);
    } catch (err: any) {
      setAiError(err.message || 'Antigravity synthesis failed');
    } finally {
      setAiLoading(false);
    }
  };

  const handleRate = async (stars: number) => {
    const nextStars = userStars === stars ? 0 : stars;
    setUserStars(nextStars);
    const key = `${mediaType}:${cinema?.tmdbId ?? dItem?.id ?? lItem?.id}`;
    try {
      await apiFetch('/api/hub/ratings', {
        method: 'POST',
        body: JSON.stringify({ key, mediaType, title, stars: nextStars }),
      });
      onToast(nextStars > 0 ? `Rated "${title}" ${nextStars}/5 ★ (feeds Neon XHigh taste profile)` : `Cleared rating for "${title}"`);
    } catch {}
  };

  const handleOpenSubtitles = async (itemId: string, label: string, season?: number, episode?: number) => {
    if (!cinema?.imdbId) {
      onToast('No IMDb ID available for subtitle lookup');
      return;
    }
    setSubTarget({ itemId, label, season, episode });
    setSubLoading(true);
    setSubCandidates([]);
    try {
      const qs = new URLSearchParams({
        imdbId: cinema.imdbId,
        mediaType: cinema.mediaType,
        lang: 'eng',
        ...(season ? { season: String(season) } : {}),
        ...(episode ? { episode: String(episode) } : {}),
      });
      const r = await apiFetch<{ subtitles: SubtitleCandidate[] }>(`/api/hub/subtitles/search?${qs.toString()}`);
      setSubCandidates(r.subtitles || []);
    } catch {
      onToast('Subtitle search failed');
    } finally {
      setSubLoading(false);
    }
  };

  const handleInstallSubtitle = async (cand: SubtitleCandidate) => {
    if (!subTarget) return;
    setBusyId(cand.id);
    try {
      await apiFetch('/api/hub/subtitles/download', {
        method: 'POST',
        body: JSON.stringify({ itemId: subTarget.itemId, subtitleUrl: cand.url, lang: cand.lang.slice(0, 2) || 'en' }),
      });
      onToast(`Saved ${cand.label} .srt beside "${subTarget.label}" — ${plat.playerName} will auto-load it!`);
      setSubTarget(null);
      onLibraryChanged();
    } catch (e: any) {
      onToast(e.message || 'Subtitle download failed');
    } finally {
      setBusyId(null);
    }
  };

  const handlePullLocalCopy = async (itemId: string, label: string, fromLabel?: string) => {
    setPullingLocal(true);
    try {
      await apiFetch('/api/hub/peer/pull', {
        method: 'POST',
        body: JSON.stringify({ itemId }),
      });
      onToast(`Copying "${label}" from ${fromLabel || 'peer'} to local SSD — track progress in Downloads → Storage`);
    } catch (e: any) {
      onToast(e.message || 'Could not start peer local copy');
    } finally {
      setPullingLocal(false);
    }
  };

  const openRemoveFilesPrompt = (opts: {
    itemId: string;
    title: string;
    subtitle?: string;
    watchedOnly?: boolean;
    nodes?: Array<{ nodeName: string; label: string; isLocal: boolean; sizeBytes: number }>;
    sizeBytes?: number;
  }) => {
    setRemoveKeepWatched(true);
    setRemoveMarkWatched(false);
    setRemoveAcrossMesh(false);
    setRemovePrompt({
      itemId: opts.itemId,
      title: opts.title,
      subtitle: opts.subtitle,
      watchedOnly: Boolean(opts.watchedOnly),
      nodes: opts.nodes ?? [],
      sizeBytes: Number(opts.sizeBytes ?? 0),
    });
  };

  const handleConfirmRemoveFiles = async () => {
    if (!removePrompt) return;
    setRemovingFiles(true);
    try {
      const res = await apiFetch<MeshRemovalResult>('/api/hub/library/remove-files', {
        method: 'POST',
        body: JSON.stringify({
          itemId: removePrompt.itemId,
          keepWatched: removeKeepWatched,
          markWatched: removeKeepWatched && removeMarkWatched,
          scope: removeAcrossMesh ? 'mesh' : 'local',
          watchedOnly: Boolean(removePrompt.watchedOnly),
        }),
      });
      if (!res.ok) {
        onToast(res.error || 'Could not remove files');
        return;
      }

      const whereParts: string[] = [];
      if (res.local.trashedPaths.length > 0) {
        whereParts.push(`${res.local.nodeLabel} (${formatBytes(res.local.freedBytes)})`);
      }
      const offlinePeers: string[] = [];
      const approvalPeers: string[] = [];
      for (const p of res.peers || []) {
        if (p.status === 'removed') {
          whereParts.push(`${p.label}${p.freedBytes > 0 ? ` (${formatBytes(p.freedBytes)})` : ''}`);
        } else if (p.status === 'queued_offline') {
          offlinePeers.push(p.label);
        } else if (p.status === 'pending_approval') {
          approvalPeers.push(p.label);
        }
      }
      const freedTxt = whereParts.length > 0 ? `Freed on ${whereParts.join(' + ')}` : 'Files cleared';
      const queuedTxt = offlinePeers.length > 0 ? ` · Queued ${offlinePeers.join(', ')} via Mesh sync` : '';
      const keptTxt = res.keepWatched
        ? res.markWatched
          ? ' · Kept as watched in library'
          : ' · Kept in library'
        : ' · Removed from library';
      const approvalTxt = approvalPeers.length > 0 ? ` · Waiting for approval on ${approvalPeers.join(', ')}` : '';
      const exactTxt = removeAcrossMesh && res.exactItemOnly ? ' · Only this copy (not matched by title on other hubs)' : '';
      onToast(`${freedTxt}${queuedTxt}${approvalTxt}${exactTxt}${keptTxt}`);

      const closedTitle = !res.keepWatched && removePrompt.itemId === lItem?.id && !removePrompt.watchedOnly;
      setRemovePrompt(null);
      onLibraryChanged();

      if (closedTitle && current.kind === 'local') {
        onClose();
        return;
      }

      // Refresh in-modal detail & season episodes immediately
      if (cinema?.tmdbId && cinema.mediaType === 'tv') {
        await reloadSeasonEpisodes(cinema.tmdbId, selectedSeason);
        const det = await apiFetch<CinemaDetail>(`/api/hub/discover/detail/tv/${cinema.tmdbId}`).catch(() => null);
        if (det) setCinema(det);
      } else if (cinema?.tmdbId && cinema.mediaType === 'movie') {
        const det = await apiFetch<CinemaDetail>(`/api/hub/discover/detail/movie/${cinema.tmdbId}`).catch(() => null);
        if (det) setCinema(det);
      }
      if (current.kind === 'local') {
        const targetId = res.archivedItem?.id || current.item.id;
        const refreshed = await apiFetch<{ item: LocalMediaItem; children: LocalMediaItem[] }>(
          `/api/hub/library/item/${encodeURIComponent(targetId)}`
        ).catch(() => null);
        if (refreshed) setLocalDetail(refreshed);
        else if (res.archivedItem) setLocalDetail({ item: res.archivedItem, children: [] });
      }
    } catch (e: any) {
      onToast(e.message || 'File removal failed');
    } finally {
      setRemovingFiles(false);
    }
  };

  const handleForgetArchived = async (itemId: string, itemTitle: string) => {
    try {
      await apiFetch(`/api/hub/library/item/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
      onToast(`Removed "${itemTitle}" from library`);
      onLibraryChanged();
      if (current.kind === 'local') {
        onClose();
      } else if (cinema?.tmdbId) {
        const det = await apiFetch<CinemaDetail>(`/api/hub/discover/detail/${cinema.mediaType}/${cinema.tmdbId}`).catch(() => null);
        if (det) setCinema(det);
      }
    } catch (e: any) {
      onToast(e.message || 'Could not remove library entry');
    }
  };

  const handlePushToPixel = async (itemId: string, label: string) => {
    setPixelPushing(true);
    onToast(`Syncing "${label}" to Android device via ADB...`);
    try {
      const r = await apiFetch<{ ok: boolean; message: string }>('/api/hub/hardware/pixel-push', {
        method: 'POST',
        body: JSON.stringify({ itemId }),
      });
      onToast(r.message || `Pushed "${label}" to Android device`);
    } catch (e: any) {
      onToast(e.message || 'ADB push failed — ensure Android device is connected via USB/Tailscale ADB');
    } finally {
      setPixelPushing(false);
    }
  };

  const handleAiPickBestRelease = async () => {
    if (releases.length === 0) return;
    setAiPickLoading(true);
    setAiReleasePick(null);
    try {
      const res = await apiFetch<{ model: string; bestIndex: number; reason: string; warnings: string }>('/api/hub/ai/pick-release', {
        method: 'POST',
        body: JSON.stringify({ title, mediaType, releases: releases.slice(0, 15), tier: aiTier }),
      });
      setAiReleasePick(res);
    } catch (e: any) {
      onToast(e.message || 'Neon XHigh release adjudicator failed');
    } finally {
      setAiPickLoading(false);
    }
  };

  const handleGenerateRecap = async (upToEp: number) => {
    if (!cinema) return;
    setRecapLoading(true);
    setRecap(null);
    try {
      const r = await apiFetch<{ recap: { model: string; title: string; bullets: string[]; watchForNext: string } }>('/api/hub/ai/recap', {
        method: 'POST',
        body: JSON.stringify({
          showTitle: cinema.title,
          seasonNum: selectedSeason,
          upToEpisode: upToEp,
          episodes: seasonEpisodes.map((e) => ({ episodeNumber: e.episodeNumber, name: e.name, overview: e.overview })),
          tier: aiTier,
        }),
      });
      setRecap(r.recap);
    } catch (e: any) {
      onToast(e.message || 'Spoiler-free recap failed');
    } finally {
      setRecapLoading(false);
    }
  };

  const loadTorrents = async (q: string, mediaType: string, broad = false) => {
    if (!q.trim()) return;
    const reqId = ++torrentsReqIdRef.current;
    setLoadingRel(true);
    try {
      const cat = CAT_BY_TYPE[mediaType] || 'movies';
      const broadParam = broad ? '&broad=1' : '';
      const data = await apiFetch<{ releases: TorrentRelease[] }>(
        `/api/hub/discover/torrents?cat=${encodeURIComponent(cat)}&q=${encodeURIComponent(q.trim())}${broadParam}`
      );
      if (torrentsReqIdRef.current !== reqId) return;
      setReleases(data.releases || []);
    } catch {
      if (torrentsReqIdRef.current !== reqId) return;
      setReleases([]);
    } finally {
      if (torrentsReqIdRef.current === reqId) setLoadingRel(false);
    }
  };

  const handleDirectOpenDownload = async (opts: {
    idKey: string;
    mediaType: string;
    title: string;
    directUrl?: string;
    format?: string;
    nasaCollectionUrl?: string;
    doabHandle?: string;
  }) => {
    setBusyId(opts.idKey);
    setSmartBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>('/api/hub/download/direct', {
        method: 'POST',
        body: JSON.stringify({
          mediaType: opts.mediaType,
          title: opts.title,
          directUrl: opts.directUrl,
          format: opts.format,
          nasaCollectionUrl: opts.nasaCollectionUrl,
          doabHandle: opts.doabHandle,
        }),
      });
      setSmartDone(res.message);
      onToast(res.message);
      onLibraryChanged();
    } catch (err: any) {
      onToast(err.message || 'Direct open-media download failed');
    } finally {
      setBusyId(null);
      setSmartBusy(false);
    }
  };

  const handleSmartDownload = async (opts: { mediaType: string; title: string; query: string; platform?: string }) => {
    setSmartBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>('/api/hub/download/smart', {
        method: 'POST',
        body: JSON.stringify(opts),
      });
      setSmartDone(res.message);
      onToast(res.message);
      if (opts.mediaType === 'book') onLibraryChanged();
    } catch (err: any) {
      onToast(err.message || 'Auto-download could not find a release — pick one manually below.');
      setShowReleases(true);
      loadTorrents(opts.query, opts.mediaType);
    } finally {
      setSmartBusy(false);
    }
  };

  const handleGrabTorrent = async (rel: TorrentRelease, mediaType: string, platform?: string) => {
    setBusyId(rel.guid);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>('/api/hub/download/grab', {
        method: 'POST',
        body: JSON.stringify({
          mediaType,
          title: rel.title,
          platform,
          magnetUrl: rel.magnetUrl,
          downloadUrl: rel.downloadUrl,
        }),
      });
      onToast(res.message);
    } catch (err: any) {
      onToast(err.message || 'Grab failed');
    } finally {
      setBusyId(null);
    }
  };

  const handleDownloadBookMirror = async (rel: BookMirrorRelease) => {
    setBusyId(rel.md5);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>('/api/hub/download/book-mirror', {
        method: 'POST',
        body: JSON.stringify({ md5: rel.md5, title: rel.title, format: rel.format }),
      });
      onToast(res.message);
      onLibraryChanged();
    } catch (err: any) {
      onToast(err.message || 'Book mirror download failed');
    } finally {
      setBusyId(null);
    }
  };

  // ==================== PERSON FILMOGRAPHY VIEW ====================
  if (current.kind === 'person') {
    return (
      <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-6" onClick={onClose}>
        <div
          className="w-full max-w-4xl max-h-[88vh] rounded-3xl bg-[#0e121c] border border-white/10 shadow-2xl overflow-hidden flex flex-col"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="p-5 border-b border-white/10 flex items-center justify-between bg-[#111624]">
            <div className="flex items-center gap-3">
              {history.length > 0 && (
                <button onClick={popBack} className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer">
                  <ArrowLeft className="w-4 h-4" />
                </button>
              )}
              <h2 className="text-lg font-bold text-white">{person?.name || current.name}</h2>
            </div>
            <button onClick={onClose} className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-zinc-200 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-6 space-y-6">
            {loadingMain || !person ? (
              <div className="py-20 flex items-center justify-center gap-2 text-sm text-zinc-400">
                <Loader2 className="w-5 h-5 animate-spin text-indigo-400" /> Loading filmography...
              </div>
            ) : (
              <>
                <div className="flex gap-5">
                  {person.photo && (
                    <img src={person.photo} alt={person.name} className="w-28 h-40 rounded-2xl object-cover shrink-0 shadow-lg" />
                  )}
                  <div className="space-y-2 min-w-0">
                    <div className="text-xs text-zinc-400">
                      {[person.birthday, person.placeOfBirth].filter(Boolean).join(' · ')}
                    </div>
                    <p className="text-xs text-zinc-300 leading-relaxed line-clamp-6">
                      {person.biography || 'No biography available.'}
                    </p>
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                    Known For ({person.credits.length})
                  </div>
                  <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-3.5">
                    {person.credits.map((c) => (
                      <div
                        key={c.id}
                        onClick={() => pushNavigate({ kind: 'discover', item: c })}
                        className="group rounded-xl overflow-hidden bg-white/[0.03] border border-white/10 hover:border-indigo-400/50 cursor-pointer transition"
                      >
                        <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                          {c.poster && <img src={c.poster} alt={c.title} className="w-full h-full object-cover group-hover:scale-105 transition" />}
                          {c.localItemId && !c.filesRemoved && (
                            <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-emerald-500 text-[9px] font-bold text-black">
                              IN LIBRARY
                            </span>
                          )}
                          {c.filesRemoved && c.watched && (
                            <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-emerald-500/90 text-[9px] font-bold text-black">
                              ✓ WATCHED
                            </span>
                          )}
                        </div>
                        <div className="p-2">
                          <div className="text-[11px] font-semibold text-white truncate">{c.title}</div>
                          <div className="text-[10px] text-zinc-400">{c.year}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ==================== UNIFIED MEDIA DETAIL VIEW ====================
  const dItem = current.kind === 'discover' ? current.item : null;
  const lItem = localDetail?.item ?? (current.kind === 'local' ? current.item : cinema?.localItem ?? null);
  const localChildren = localDetail?.children ?? cinema?.localEpisodes ?? [];

  const mediaType =
    dItem?.mediaType ??
    (lItem?.category === 'movie'
      ? 'movie'
      : lItem?.category === 'tv_show' || lItem?.category === 'tv_episode'
      ? 'tv'
      : lItem?.category === 'music_album'
      ? 'music'
      : lItem?.category === 'audiobook'
      ? 'audiobook'
      : lItem?.category === 'ebook'
      ? 'book'
      : 'game');

  const title = cinema?.title || lItem?.title || dItem?.title || 'Untitled';
  const year = cinema?.year || lItem?.year || dItem?.year || '';
  const overview = cinema?.overview || lItem?.overview || dItem?.overview || '';
  const rating = cinema?.rating ?? lItem?.rating ?? dItem?.rating ?? null;
  const genres = cinema?.genres?.length ? cinema.genres : lItem?.genres?.length ? lItem.genres : dItem?.genre ? [dItem.genre] : [];
  const backdrop = resolveImgSrc(cinema?.backdrop || lItem?.backdrop || dItem?.backdrop || null);
  const poster = resolveImgSrc(cinema?.poster || lItem?.poster || dItem?.poster || null);
  const isBookLike = mediaType === 'book' || mediaType === 'audiobook';
  const watchlistKey = `${mediaType}:${cinema?.tmdbId ?? dItem?.id ?? lItem?.id}`;
  const isBookmarked = watchlistKeys.has(watchlistKey);

  const toggleBookmark = async () => {
    try {
      const r = await apiFetch<{ saved: boolean }>('/api/hub/watchlist/toggle', {
        method: 'POST',
        body: JSON.stringify({
          key: watchlistKey,
          mediaType,
          title,
          subtitle: dItem?.subtitle || lItem?.subtitle || '',
          year,
          poster,
          backdrop,
          rating,
          payload: dItem ? { discoverItem: dItem } : { localItemId: lItem?.id },
        }),
      });
      onWatchlistChanged();
      onToast(r.saved ? `Added "${title}" to Watchlist` : `Removed "${title}" from Watchlist`);
    } catch {
      // ignore
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/82 backdrop-blur-md flex items-center justify-center p-5" onClick={onClose}>
      <div
        className="relative w-full max-w-5xl max-h-[90vh] rounded-3xl bg-[#0e121c] border border-white/12 shadow-2xl overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Always-Clickable Sticky Floating Top Controls (z-40 above all scroll content!) */}
        <div className="absolute top-4 inset-x-4 flex items-center justify-between z-40 pointer-events-none">
          <div className="pointer-events-auto">
            {history.length > 0 && (
              <button
                type="button"
                onClick={popBack}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-black/70 hover:bg-black/90 text-white text-xs font-medium backdrop-blur border border-white/10 shadow-lg cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> Back
              </button>
            )}
          </div>
          <div className="flex items-center gap-2 pointer-events-auto">
            <button
              type="button"
              onClick={toggleBookmark}
              className={`p-2 rounded-xl backdrop-blur border border-white/10 shadow-lg transition cursor-pointer ${
                isBookmarked ? 'bg-indigo-500 text-white' : 'bg-black/70 hover:bg-black/90 text-zinc-200'
              }`}
              title={isBookmarked ? 'Remove from Watchlist' : 'Add to Watchlist'}
            >
              <Bookmark className={`w-4 h-4 ${isBookmarked ? 'fill-current' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="p-2 rounded-xl bg-black/70 hover:bg-rose-500 text-zinc-100 backdrop-blur border border-white/10 shadow-lg transition cursor-pointer"
              title="Close (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto">
          {/* Full-Bleed Jellyfin-Style Backdrop Hero */}
          <div className="relative min-h-[290px] flex items-end overflow-hidden bg-[#101524]">
            {backdrop && (
              <img src={backdrop} alt={title} className="absolute inset-0 w-full h-full object-cover opacity-40 scale-105 blur-[1px]" />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-[#0e121c] via-[#0e121c]/75 to-[#0e121c]/30" />

            {/* Poster + Core Metadata */}
            <div className="relative z-10 w-full p-6 pt-16 flex flex-col sm:flex-row gap-6 items-start sm:items-end">
              {poster ? (
                <img
                  src={poster}
                  alt={title}
                  className={`${
                    mediaType === 'audiobook' || mediaType === 'music'
                      ? 'w-36 h-36 object-cover'
                      : 'w-36 h-52 object-cover'
                  } rounded-2xl shadow-2xl border border-white/15 bg-black/40 shrink-0`}
                />
              ) : (
                <div className="w-36 h-52 rounded-2xl bg-white/5 border border-white/10 flex items-center justify-center shrink-0">
                  <Film className="w-10 h-10 text-zinc-600" />
                </div>
              )}

              <div className="flex-1 min-w-0 space-y-2.5">
                <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
                  <span className="px-2 py-0.5 rounded-md bg-indigo-500/25 text-indigo-200 uppercase tracking-wider text-[10px] font-bold">
                    {mediaType}
                  </span>
                  {year && <span className="text-zinc-300">{year}</span>}
                  {(cinema?.runtime || lItem?.durationSec) ? (
                    <span className="text-zinc-400">
                      · {cinema?.runtime ? `${cinema.runtime}m` : formatDuration(lItem!.durationSec)}
                    </span>
                  ) : null}
                  {rating && (
                    <span className="inline-flex items-center gap-1 text-amber-300 font-semibold">
                      · <Star className="w-3.5 h-3.5 fill-amber-300" /> {rating}
                    </span>
                  )}
                  {lItem && !lItem.filesRemoved && lItem.videoRes && (
                    <span className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-400/25 text-[10px] font-bold">
                      {[lItem.videoRes, lItem.videoCodec, lItem.audioCodec].filter(Boolean).join(' · ')}
                    </span>
                  )}
                  {lItem && !lItem.filesRemoved && lItem.availableOn && lItem.availableOn.length > 0 && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-200 border border-cyan-400/25 text-[10px] font-semibold">
                      <HardDrive className="w-3 h-3" /> {lItem.availableOn.join(' + ')}
                    </span>
                  )}
                  {lItem?.filesRemoved && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/35 text-[10px] font-bold">
                      <Archive className="w-3 h-3" /> {lItem.completed ? 'Watched · Files Removed' : 'Files Removed'}
                    </span>
                  )}
                </div>

                <h1 className="text-2xl sm:text-3xl font-bold text-white leading-tight">{title}</h1>
                {cinema?.tagline && <p className="text-xs italic text-indigo-200/80">"{cinema.tagline}"</p>}
                {!cinema?.tagline && (dItem?.subtitle || lItem?.subtitle) && (
                  <p className="text-sm text-zinc-300">{dItem?.subtitle || lItem?.subtitle}</p>
                )}

                {/* Multi-Source Critic & Audience Ratings Strip (IMDb + Rotten Tomatoes + Metacritic + TMDB + Streaming Services) */}
                {(cinema?.externalRatings || (cinema?.watchProviders && cinema.watchProviders.length > 0)) && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {cinema.externalRatings?.imdb && (
                      <a
                        href={cinema.externalRatings.imdb.url}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#f5c518]/15 hover:bg-[#f5c518]/25 border border-[#f5c518]/40 text-xs transition"
                        title="Open on IMDb"
                      >
                        <span className="px-1 py-0.2 rounded bg-[#f5c518] text-black font-black text-[10px] leading-tight">IMDb</span>
                        <span className="font-bold text-white">{cinema.externalRatings.imdb.rating}</span>
                        {cinema.externalRatings.imdb.votes > 0 && (
                          <span className="text-[10px] text-zinc-400">
                            {cinema.externalRatings.imdb.votes >= 1000
                              ? `${Math.round(cinema.externalRatings.imdb.votes / 1000)}k`
                              : cinema.externalRatings.imdb.votes}
                          </span>
                        )}
                      </a>
                    )}

                    {cinema.externalRatings?.rottenTomatoes && (
                      <a
                        href={cinema.externalRatings.rottenTomatoes.url || `https://www.rottentomatoes.com/search?search=${encodeURIComponent(title)}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/35 text-xs transition"
                        title="Rotten Tomatoes Tomatometer & Popcornmeter"
                      >
                        <span>{cinema.externalRatings.rottenTomatoes.critics >= 60 ? '🍅' : '🤢'}</span>
                        <span className="font-bold text-white">{cinema.externalRatings.rottenTomatoes.critics}%</span>
                        {typeof cinema.externalRatings.rottenTomatoes.audience === 'number' && (
                          <span className="text-[11px] text-amber-200 font-semibold">
                            · 🍿 {cinema.externalRatings.rottenTomatoes.audience}%
                          </span>
                        )}
                        <span className="text-[10px] text-rose-200/80">RT</span>
                      </a>
                    )}

                    {cinema.externalRatings?.metacritic && (
                      <a
                        href={cinema.externalRatings.metacritic.url || `https://www.metacritic.com/search/${encodeURIComponent(title)}/`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-xs transition"
                        title="Metacritic Metascore"
                      >
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-black text-white ${
                            cinema.externalRatings.metacritic.score >= 61
                              ? 'bg-emerald-600'
                              : cinema.externalRatings.metacritic.score >= 40
                              ? 'bg-amber-500 text-black'
                              : 'bg-rose-600'
                          }`}
                        >
                          {cinema.externalRatings.metacritic.score}
                        </span>
                        <span className="text-[11px] text-zinc-300 font-medium">Metacritic</span>
                      </a>
                    )}

                    {cinema.watchProviders && cinema.watchProviders.length > 0 && (
                      <div className="inline-flex items-center gap-1.5 pl-2 border-l border-white/15">
                        {cinema.watchProviders.map((wp) => (
                          <span
                            key={wp.id}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/[0.08] border border-white/10 text-[10px] font-medium text-zinc-200"
                            title={`Streaming on ${wp.name}`}
                          >
                            {wp.logo && <img src={wp.logo} alt={wp.name} className="w-4 h-4 rounded" />}
                            {wp.name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {cinema?.externalRatings?.awards && (
                  <div className="text-[11px] text-amber-200/90 font-medium">🏆 {cinema.externalRatings.awards}</div>
                )}

                {/* Book & Audiobook Critic / Aggregator Ratings (Open Library · Book Marks · Goodreads) */}
                {isBookLike && bookRatings && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    {bookRatings.openLibrary && (
                      <a
                        href={bookRatings.openLibrary.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-xs transition"
                      >
                        <Star className="w-3 h-3 fill-amber-300 text-amber-300" />
                        <span className="font-bold text-white">{bookRatings.openLibrary.rating}/5</span>
                        <span className="text-[10px] text-amber-200/80">Open Library ({bookRatings.openLibrary.count})</span>
                      </a>
                    )}
                    {bookRatings.bookMarks ? (
                      <a
                        href={bookRatings.bookMarks.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/35 text-xs transition"
                        title="Book Marks (Lit Hub) Literary Critic Consensus"
                      >
                        <span className="px-1.5 py-0.2 rounded bg-emerald-500 text-black text-[10px] font-black">
                          {bookRatings.bookMarks.verdict}
                        </span>
                        <span className="text-zinc-200 font-medium">Book Marks Critics</span>
                      </a>
                    ) : (
                      <a
                        href={bookRatings.bookMarksSearchUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/15 border border-white/10 text-[11px] text-zinc-200"
                      >
                        <ExternalLink className="w-3 h-3" /> Book Marks Critics
                      </a>
                    )}
                    <a
                      href={bookRatings.goodreadsUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/[0.06] hover:bg-white/15 border border-white/10 text-[11px] text-zinc-200"
                    >
                      <ExternalLink className="w-3 h-3" /> Goodreads
                    </a>
                  </div>
                )}

                {/* Live Availability Telemetry Chip (59 Prowlarr Indexers) */}
                {availability && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    {availability.available ? (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/30 text-emerald-200 font-medium">
                        <Radio className="w-3 h-3 text-emerald-400" />
                        Available: {availability.count} releases · {availability.maxSeeders} seeders
                        {availability.qualities.length > 0 ? ` · ${availability.qualities.join(' / ')}` : ''}
                        {availability.bestSizeHuman ? ` · ${availability.bestSizeHuman}` : ''}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/[0.05] border border-white/10 text-zinc-400">
                        <Radio className="w-3 h-3 text-zinc-500" /> No indexed torrent matches yet
                      </span>
                    )}
                  </div>
                )}

                {genres.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {genres.slice(0, 6).map((g) => (
                      <span key={g} className="px-2.5 py-0.5 rounded-full bg-white/10 text-[11px] text-zinc-200">
                        {g}
                      </span>
                    ))}
                    {(cinema?.directors ?? []).map((dir) => (
                      <button
                        key={dir.id}
                        type="button"
                        onClick={() => pushNavigate({ kind: 'person', personId: dir.id, name: dir.name })}
                        className="px-2.5 py-0.5 rounded-full bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-400/30 text-[11px] font-semibold text-indigo-200 cursor-pointer"
                        title={`Explore ${dir.name}'s filmography`}
                      >
                        {dir.job}: {dir.name} →
                      </button>
                    ))}
                  </div>
                )}

                {/* Personal 1–5 Star Rating Widget (Feeds Antigravity Neon XHigh Taste Profile!) */}
                {(mediaType === 'movie' || mediaType === 'tv') && (
                  <div className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                    <span>Your Rating:</span>
                    <div className="flex items-center gap-0.5">
                      {[1, 2, 3, 4, 5].map((st) => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => handleRate(st)}
                          className="p-0.5 hover:scale-125 transition cursor-pointer"
                          title={`Rate ${st}/5 stars`}
                        >
                          <Star className={`w-3.5 h-3.5 ${st <= userStars ? 'text-amber-400 fill-amber-400' : 'text-zinc-600 hover:text-amber-300'}`} />
                        </button>
                      ))}
                    </div>
                    {userStars > 0 && <span className="text-amber-300 font-bold">{userStars}/5</span>}
                  </div>
                )}

                {overview && <p className="text-xs text-zinc-300/95 leading-relaxed line-clamp-4 max-w-3xl">{overview}</p>}

                {/* Primary Actions Row */}
                <div className="flex flex-wrap items-center gap-2.5 pt-2">
                  {/* LOCAL OR PEER-STREAMED PLAYBACK PRIMARY ACTIONS (NATIVE PLAYER FIRST!) */}
                  {lItem && lItem.category === 'movie' && (
                    <>
                      {!lItem.filesRemoved && (
                        <button
                          onClick={() => {
                            playInExternalPlayer({
                              itemId: lItem.id,
                              filePath: lItem.filePath,
                              subtitles: lItem.subtitleUrls,
                              subtitleCount: lItem.subtitles?.length ?? 0,
                              title: lItem.title,
                              resumeSec: lItem.positionSec,
                              sourceNode: lItem.sourceNode,
                              sourceLabel: lItem.sourceLabel,
                            });
                            onToast(
                              lItem.isRemote && lItem.sourceLabel
                                ? `Streaming "${lItem.title}" from ${lItem.sourceLabel} in ${plat.playerName} (Synced)`
                                : `Playing "${lItem.title}" in ${plat.playerName} (Synced)`
                            );
                          }}
                          className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold shadow-xl transition cursor-pointer ${
                            lItem.isRemote
                              ? 'bg-cyan-400 text-black hover:bg-cyan-300'
                              : 'bg-white text-black hover:bg-zinc-200'
                          }`}
                        >
                          {lItem.isRemote ? <Wifi className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                          {lItem.positionSec > 15
                            ? `${lItem.isRemote ? 'Stream Resume' : `Resume in ${plat.playerName}`} (${formatDuration(lItem.positionSec)})`
                            : lItem.isRemote && lItem.sourceLabel
                            ? `Stream from ${lItem.sourceLabel}`
                            : `Play in ${plat.playerName}`}
                        </button>
                      )}
                      <button
                        onClick={() => handleToggleWatched(lItem.id, !lItem.completed, lItem.title)}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                          lItem.completed
                            ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/30'
                            : 'bg-white/10 border-white/10 text-zinc-200 hover:bg-white/20'
                        }`}
                        title={lItem.completed ? 'Click to mark unwatched' : 'Click to mark watched'}
                      >
                        {lItem.completed ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> : <Circle className="w-3.5 h-3.5" />}
                        {lItem.completed ? 'Watched' : 'Mark Watched'}
                      </button>
                    </>
                  )}

                  {lItem && lItem.category === 'tv_show' && localChildren.some((e) => !e.filesRemoved) && (() => {
                    const playableEps = localChildren.filter((e) => !e.filesRemoved);
                    const nextEp = playableEps.find((e) => !e.completed) ?? playableEps[0];
                    if (!nextEp) return null;
                    const code = `S${String(nextEp.seasonNum ?? 1).padStart(2, '0')}E${String(nextEp.episodeNum ?? 1).padStart(2, '0')}`;
                    return (
                      <button
                        onClick={() => {
                          playInExternalPlayer({
                            itemId: nextEp.id,
                            filePath: nextEp.filePath,
                            subtitles: nextEp.subtitleUrls,
                            subtitleCount: nextEp.subtitles?.length ?? 0,
                            title: `${lItem.title} ${code} · ${nextEp.title}`,
                            resumeSec: nextEp.positionSec,
                            sourceNode: nextEp.sourceNode,
                            sourceLabel: nextEp.sourceLabel,
                          });
                          onToast(
                            nextEp.isRemote && nextEp.sourceLabel
                              ? `Streaming ${code} from ${nextEp.sourceLabel} in ${plat.playerName}`
                              : `Playing ${code} in ${plat.playerName}`
                          );
                        }}
                        className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-bold shadow-xl transition cursor-pointer ${
                          nextEp.isRemote
                            ? 'bg-cyan-400 text-black hover:bg-cyan-300'
                            : 'bg-white text-black hover:bg-zinc-200'
                        }`}
                      >
                        {nextEp.isRemote ? <Wifi className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
                        {nextEp.positionSec > 15
                          ? `${nextEp.isRemote ? 'Stream' : 'Resume'} ${code} (${formatDuration(nextEp.positionSec)})`
                          : nextEp.isRemote && nextEp.sourceLabel
                          ? `Stream ${code} from ${nextEp.sourceLabel}`
                          : `Play ${code} in ${plat.playerName}`}
                      </button>
                    );
                  })()}

                  {lItem && !lItem.filesRemoved && lItem.category === 'music_album' && localChildren.length > 0 && (
                    <>
                      <button
                        onClick={() => {
                          const onAndroid = isAndroidNativeShell();
                          const trackFiles = onAndroid
                            ? localChildren.map((t) => `/api/hub/file/${encodeURIComponent(t.id)}`)
                            : localChildren.map((t) => t.filePath);
                          playInExternalPlayer({
                            itemId: localChildren[0].id,
                            filePath: trackFiles[0],
                            files: trackFiles,
                            title: `${lItem.title} — ${lItem.subtitle}`,
                            sourceNode: lItem.sourceNode,
                            sourceLabel: lItem.sourceLabel,
                          });
                          onToast(`Playing "${lItem.title}" in ${plat.playerName}`);
                        }}
                        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-bold cursor-pointer"
                      >
                        <Play className="w-4 h-4 fill-current" /> Play Album in {plat.playerName}
                      </button>
                      {onPlayAudioQueue && (
                        <button
                          onClick={() => {
                            onPlayAudioQueue(
                              localChildren.map((t) => ({
                                id: t.id,
                                itemId: t.id,
                                title: t.title,
                                artist: t.subtitle || lItem.subtitle,
                                album: lItem.title,
                                duration: t.durationSec,
                                streamUrl: `/api/hub/file/${encodeURIComponent(t.id)}`,
                                filePath: t.filePath,
                                poster: lItem.poster,
                                kind: 'music',
                              }))
                            );
                          }}
                          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-semibold cursor-pointer"
                        >
                          <Music className="w-4 h-4" /> Inline Mini-Player
                        </button>
                      )}
                    </>
                  )}

                  {lItem && !lItem.filesRemoved && lItem.category === 'audiobook' && (
                    <>
                      <button
                        onClick={() => {
                          const onAndroid = isAndroidNativeShell();
                          const rawFiles: string[] = Array.isArray(lItem.extra?.files) ? lItem.extra.files : [lItem.filePath];
                          const partCount = Math.max(1, Number(lItem.extra?.fileCount || rawFiles.length || 1));
                          const playFiles = onAndroid
                            ? Array.from({ length: partCount }, (_, idx) => `/api/hub/file/${encodeURIComponent(lItem.id)}?part=${idx}`)
                            : rawFiles;
                          // COR-12: the stored position is in the whole book; start at the part that holds it.
                          const resume =
                            playFiles.length > 1
                              ? splitBookPosition(lItem.extra, lItem.positionSec)
                              : { partIndex: 0, offsetSec: lItem.positionSec };
                          playInExternalPlayer({
                            itemId: lItem.id,
                            filePath: playFiles[0],
                            files: playFiles,
                            title: lItem.title,
                            resumeSec: resume.offsetSec,
                            resumePart: resume.partIndex,
                            sourceNode: lItem.sourceNode,
                            sourceLabel: lItem.sourceLabel,
                          });
                          onToast(`Playing "${lItem.title}" in ${plat.playerName}`);
                        }}
                        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-white text-black hover:bg-zinc-200 text-xs font-bold cursor-pointer"
                      >
                        <Play className="w-4 h-4 fill-current" />
                        {lItem.positionSec > 15 ? `Resume in ${plat.playerName} (${formatDuration(lItem.positionSec)})` : `Listen in ${plat.playerName}`}
                      </button>
                      {onPlayAudioQueue && (
                        <button
                          onClick={() => {
                            const files: string[] = Array.isArray(lItem.extra?.files) ? lItem.extra.files : [lItem.filePath];
                            const multiPart = files.length > 1;
                            const partDurations = getPartDurations(lItem.extra);
                            const resume =
                              !lItem.completed && lItem.positionSec > 15
                                ? multiPart
                                  ? splitBookPosition(lItem.extra, lItem.positionSec)
                                  : { partIndex: 0, offsetSec: lItem.positionSec }
                                : { partIndex: 0, offsetSec: 0 };
                            onPlayAudioQueue(
                              files.map((fp, idx) => ({
                                id: `${lItem.id}-${idx}`,
                                itemId: lItem.id,
                                title: multiPart ? `${lItem.title} (Part ${idx + 1})` : lItem.title,
                                artist: lItem.subtitle || 'Audiobook',
                                duration: multiPart ? partDurations?.[idx] ?? 0 : lItem.durationSec,
                                streamUrl: `/api/hub/file/${encodeURIComponent(lItem.id)}?part=${idx}`,
                                filePath: fp,
                                poster: lItem.poster,
                                kind: 'audiobook',
                                ...(multiPart ? { partIndex: idx } : {}),
                                ...(idx === resume.partIndex && resume.offsetSec > 5 ? { startSec: resume.offsetSec } : {}),
                              })),
                              resume.partIndex
                            );
                          }}
                          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-semibold cursor-pointer"
                        >
                          <Volume2 className="w-4 h-4" /> Inline Player
                        </button>
                      )}
                    </>
                  )}

                  {lItem && !lItem.filesRemoved && lItem.category === 'ebook' && onOpenReader && (
                    <button
                      onClick={() => {
                        onOpenReader(lItem);
                        onClose();
                      }}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-400 text-black hover:bg-emerald-300 text-xs font-bold cursor-pointer"
                    >
                      Read Now
                    </button>
                  )}

                  {lItem && !lItem.filesRemoved && lItem.category === 'game' && (
                    <button
                      onClick={() => {
                        if (lItem.extra?.kind === 'rom' && onOpenEmulator) {
                          onOpenEmulator(lItem);
                          onClose();
                        } else if (lItem.isRemote) {
                          onToast('This game is stored on another hub. Launch it from the MediaHub desktop app on that machine.');
                        } else if (lItem.extra?.quarantined) {
                          if (!isAndroidNativeShell()) revealInFileManager(lItem.filePath);
                          onToast('Downloaded game files are never launched from MediaHub. Review the download, then install it or move it into Media/Games yourself.');
                        } else if (!launchGameNative(lItem.filePath, lItem.title)) {
                          onToast('Games can only be launched from the MediaHub desktop app.');
                        }
                      }}
                      className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-amber-400 text-black hover:bg-amber-300 text-xs font-bold cursor-pointer"
                    >
                      <Play className="w-4 h-4 fill-current" /> {lItem.extra?.kind === 'rom' ? 'Play Retro Inline' : lItem.extra?.quarantined ? 'Review Download' : 'Launch Game'}
                    </button>
                  )}

                  {/* 1-CLICK DIRECT OPEN-MEDIA / SMART TRANSMISSION DOWNLOAD */}
                  <button
                      onClick={() => {
                        if (dItem?.directUrl || dItem?.nasaCollectionUrl || dItem?.doabHandle) {
                          handleDirectOpenDownload({
                            idKey: dItem.id,
                            mediaType,
                            title: dItem.title,
                            directUrl: dItem.directUrl,
                            format: dItem.directFormat,
                            nasaCollectionUrl: dItem.nasaCollectionUrl,
                            doabHandle: dItem.doabHandle,
                          });
                        } else if (dItem?.magnetUrl || dItem?.downloadUrl) {
                          handleGrabTorrent(
                            {
                              guid: dItem.id,
                              title: dItem.title,
                              indexer: dItem.indexer || dItem.sourceBadge || '',
                              size: dItem.size || 0,
                              sizeHuman: '',
                              seeders: dItem.seeders || 0,
                              leechers: 0,
                              publishDate: '',
                              magnetUrl: dItem.magnetUrl || '',
                              downloadUrl: dItem.downloadUrl || '',
                            },
                            mediaType,
                            dItem.platform
                          );
                        } else {
                          handleSmartDownload({
                            mediaType,
                            title,
                            query: customQuery || title,
                            platform: dItem?.platform,
                          });
                        }
                      }}
                      disabled={smartBusy}
                      className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold shadow-lg transition cursor-pointer ${
                        smartDone
                          ? 'bg-emerald-600 text-white'
                          : dItem?.directUrl || dItem?.nasaCollectionUrl || dItem?.doabHandle
                          ? 'bg-emerald-500 hover:bg-emerald-400 text-black shadow-emerald-500/25'
                          : 'bg-indigo-500 hover:bg-indigo-400 text-white shadow-indigo-500/25'
                      }`}
                    >
                      {smartBusy ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : smartDone ? (
                        <Check className="w-4 h-4" />
                      ) : (
                        <Download className="w-4 h-4" />
                      )}
                      {smartDone
                        ? 'Saved!'
                        : dItem?.directUrl || dItem?.nasaCollectionUrl || dItem?.doabHandle
                        ? mediaType === 'game'
                          ? 'Direct Save ROM to EmulatorJS'
                          : mediaType === 'book'
                          ? `Direct Save ${(dItem.directFormat || 'EPUB').toUpperCase()}`
                          : 'Direct Save MP4 to Library'
                        : lItem?.filesRemoved
                        ? mediaType === 'book'
                          ? 'Re-Download eBook'
                          : 'Re-Download'
                        : mediaType === 'book'
                        ? '1-Click Download eBook'
                        : '1-Click Download'}
                    </button>

                  {/* RELEASES PICKER TOGGLE */}
                  <button
                    onClick={() => {
                      const next = !showReleases;
                      setShowReleases(next);
                      if (next && releases.length === 0) loadTorrents(customQuery || title, mediaType);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-zinc-100 text-xs font-semibold cursor-pointer"
                  >
                    <Search className="w-3.5 h-3.5" /> {showReleases ? 'Hide Releases' : 'Pick Release'}
                  </button>

                  {cinema?.trailerKey && (
                    <button
                      type="button"
                      onClick={() => {
                        if (onPlayTrailer) onPlayTrailer(cinema.trailerKey!, title);
                        else window.open(`https://www.youtube.com/watch?v=${cinema.trailerKey}`, '_blank');
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/35 border border-rose-400/35 text-rose-100 text-xs font-semibold transition cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" /> Watch Trailer
                    </button>
                  )}

                  {(mediaType === 'movie' || mediaType === 'tv') && (
                    <button
                      type="button"
                      onClick={() => handleSynthesizeAi(Boolean(aiDossier))}
                      disabled={aiLoading}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-gradient-to-r from-violet-500/25 to-cyan-500/25 hover:from-violet-500/40 hover:to-cyan-500/40 border border-violet-400/40 text-violet-100 text-xs font-semibold transition cursor-pointer"
                      title="Run live Antigravity Gemini 4 Neon XHigh Critic & AV Synthesis"
                    >
                      {aiLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-cyan-300" />}
                      {aiLoading ? 'Synthesizing...' : aiDossier ? 'Re-Synthesize AI' : 'Neon XHigh Brief'}
                    </button>
                  )}

                  {isBookLike && (
                    <a
                      href={`https://openlibrary.org/search?q=${encodeURIComponent(title)}`}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/25 text-amber-200 text-xs font-medium"
                    >
                      <ExternalLink className="w-3.5 h-3.5" /> OpenLibrary
                    </a>
                  )}

                  {lItem && !lItem.filesRemoved && lItem.filePath && !lItem.filePath.startsWith('virtual://') && !lItem.filePath.startsWith('archived://') && (
                    <>
                      {lItem.isRemote && ['movie', 'ebook', 'audiobook'].includes(lItem.category) && (
                        <button
                          onClick={() => handlePullLocalCopy(lItem.id, lItem.title, lItem.sourceLabel)}
                          disabled={pullingLocal}
                          className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/35 border border-cyan-400/35 text-cyan-100 text-xs font-semibold cursor-pointer disabled:opacity-50"
                          title={`Copy file & subtitles from ${lItem.sourceLabel || 'peer'} onto this computer's local SSD`}
                        >
                          {pullingLocal ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                          Copy to Local SSD
                        </button>
                      )}
                      {!lItem.isRemote && lItem.category === 'movie' && cinema?.imdbId && (
                        <button
                          onClick={() => handleOpenSubtitles(lItem.id, lItem.title)}
                          className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-zinc-200 text-xs font-semibold cursor-pointer"
                          title={`1-Click OpenSubtitles .srt download for ${plat.playerName}`}
                        >
                          <Subtitles className="w-3.5 h-3.5" /> Subtitles ({lItem.subtitles.length})
                        </button>
                      )}
                      {!lItem.isRemote && !isAndroidNativeShell() && ['movie', 'ebook', 'audiobook'].includes(lItem.category) && (
                        <button
                          onClick={() => handlePushToPixel(lItem.id, lItem.title)}
                          disabled={pixelPushing}
                          className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/30 border border-emerald-400/25 text-emerald-200 text-xs font-semibold cursor-pointer"
                          title="Push file to Android device over USB/Tailscale ADB"
                        >
                          {pixelPushing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Smartphone className="w-3.5 h-3.5" />}
                          Push via ADB
                        </button>
                      )}
                      {!lItem.isRemote && !isAndroidNativeShell() && (
                        <button
                          onClick={() => revealInFileManager(lItem.filePath)}
                          className="p-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-zinc-200 cursor-pointer"
                          title={`Reveal File in ${plat.fileManagerLabel}`}
                        >
                          <FolderOpen className="w-4 h-4" />
                        </button>
                      )}
                    </>
                  )}

                  {/* REMOVE FILES (KEEP WATCHED IN LIBRARY + PEER MESH CLEANUP!) */}
                  {lItem &&
                    !lItem.filesRemoved &&
                    (lItem.category !== 'tv_show' || localChildren.some((e) => !e.filesRemoved)) && (
                      <button
                        type="button"
                        onClick={() =>
                          openRemoveFilesPrompt({
                            itemId: lItem.id,
                            title: lItem.title,
                            subtitle:
                              lItem.category === 'tv_show'
                                ? `${localChildren.filter((e) => !e.filesRemoved).length} episode file(s) across your library`
                                : undefined,
                            nodes: lItem.availableOnNodes ?? [],
                            sizeBytes: lItem.sizeBytes,
                          })
                        }
                        className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/30 border border-rose-400/30 text-rose-200 text-xs font-semibold transition cursor-pointer"
                        title="Remove media files (sends to Trash / Recycle Bin across Peer Mesh) while keeping this title as watched in your library"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        {lItem.category === 'tv_show' ? 'Remove Show Files' : 'Remove Files'}
                      </button>
                    )}

                  {lItem?.filesRemoved && (
                    <button
                      type="button"
                      onClick={() => handleForgetArchived(lItem.id, lItem.title)}
                      className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-xl bg-white/[0.06] hover:bg-rose-500/20 border border-white/10 hover:border-rose-400/30 text-zinc-400 hover:text-rose-200 text-xs font-medium transition cursor-pointer"
                      title="Remove this watched record from your library"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Forget from Library
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Rich Content Body */}
          <div className="p-6 space-y-7">
            {loadingMain && (
              <div className="py-6 flex items-center justify-center gap-2 text-xs text-zinc-400">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading Jellyfin-grade details...
              </div>
            )}

            {/* 1-CLICK OPENSUBTITLES v3 DRAWER (ZERO BAZARR DAEMON!) */}
            {subTarget && (
              <section className="p-4 rounded-2xl bg-[#121728] border border-cyan-400/30 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-bold text-cyan-200 flex items-center gap-1.5">
                    <Subtitles className="w-4 h-4" /> OpenSubtitles v3 — {subTarget.label}
                  </div>
                  <button onClick={() => setSubTarget(null)} className="text-xs text-zinc-400 hover:text-white cursor-pointer">
                    Close
                  </button>
                </div>
                {subLoading ? (
                  <div className="py-4 flex items-center gap-2 text-xs text-zinc-400">
                    <Loader2 className="w-4 h-4 animate-spin text-cyan-400" /> Searching English .srt subtitles...
                  </div>
                ) : subCandidates.length === 0 ? (
                  <div className="text-xs text-zinc-400">No English subtitles found for this IMDb ID.</div>
                ) : (
                  <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                    {subCandidates.map((c) => (
                      <div key={c.id} className="flex items-center justify-between gap-3 p-2 rounded-xl bg-white/[0.04] border border-white/5">
                        <div className="min-w-0">
                          <div className="text-xs text-white truncate">{c.release}</div>
                          <div className="text-[10px] text-zinc-400">
                            {c.label} {c.fps ? `· ${c.fps} fps` : ''}
                          </div>
                        </div>
                        <button
                          onClick={() => handleInstallSubtitle(c)}
                          disabled={busyId === c.id}
                          className="shrink-0 px-3 py-1 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-black text-[11px] font-bold cursor-pointer"
                        >
                          {busyId === c.id ? '...' : 'Install .srt'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* ANTIGRAVITY GEMINI 4 NEON XHIGH DEEP CRITIC & AV SYNTHESIS PANEL */}
            {(mediaType === 'movie' || mediaType === 'tv') && (aiLoading || aiDossier || aiError) && (
              <section className="p-4 sm:p-5 rounded-2xl bg-gradient-to-br from-violet-950/35 via-[#111626] to-cyan-950/25 border border-violet-400/25 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-cyan-300" />
                    <span className="text-xs font-bold text-white">Antigravity Critic Synthesis</span>
                    <span className="px-2 py-0.5 rounded-full bg-violet-500/20 border border-violet-400/30 text-[10px] font-mono text-violet-200">
                      {aiDossier?.model || 'gemini-4-neon-xhigh'}
                    </span>
                  </div>
                </div>

                {aiLoading && (
                  <div className="py-4 flex items-center gap-2.5 text-xs text-violet-200">
                    <Loader2 className="w-4 h-4 animate-spin text-cyan-300" />
                    Running Gemini 4 Neon (XHigh) critic synthesis &amp; taste-fit analysis...
                  </div>
                )}

                {aiError && <div className="text-xs text-rose-300">{aiError}</div>}

                {aiDossier && !aiLoading && (
                  <div className="space-y-3.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <span className="px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-400/35 text-xs font-bold text-emerald-200">
                        {aiDossier.verdict}
                      </span>
                      <span className="text-xs font-semibold text-white">{aiDossier.headline}</span>
                    </div>

                    {aiDossier.scoreSummary && (
                      <p className="text-xs text-zinc-300 leading-relaxed">{aiDossier.scoreSummary}</p>
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {aiDossier.pros.length > 0 && (
                        <div className="p-3 rounded-xl bg-emerald-500/[0.05] border border-emerald-400/15 space-y-1">
                          <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">Why It Stands Out</div>
                          {aiDossier.pros.map((p, i) => (
                            <div key={i} className="text-[11px] text-zinc-200 leading-snug">
                              • {p}
                            </div>
                          ))}
                        </div>
                      )}
                      {aiDossier.caveats.length > 0 && (
                        <div className="p-3 rounded-xl bg-amber-500/[0.05] border border-amber-400/15 space-y-1">
                          <div className="text-[10px] font-bold uppercase tracking-wider text-amber-300">Caveats & Criticisms</div>
                          {aiDossier.caveats.map((c, i) => (
                            <div key={i} className="text-[11px] text-zinc-200 leading-snug">
                              • {c}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px]">
                      {aiDossier.viewingAdvice && (
                        <div className="p-3 rounded-xl bg-white/[0.03] border border-white/10">
                          <span className="text-cyan-300 font-bold">4K OLED / Sonos Advice: </span>
                          <span className="text-zinc-200">{aiDossier.viewingAdvice}</span>
                        </div>
                      )}
                      {aiDossier.tasteFit && (
                        <div className="p-3 rounded-xl bg-white/[0.03] border border-white/10">
                          <span className="text-violet-300 font-bold">Your Taste Fit: </span>
                          <span className="text-zinc-200">{aiDossier.tasteFit}</span>
                        </div>
                      )}
                    </div>

                    {aiDossier.recommendations.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">Neon XHigh Deep-Cut Picks</div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          {aiDossier.recommendations.map((rec, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => {
                                if (rec.tmdbId) {
                                  pushNavigate({
                                    kind: 'discover',
                                    item: {
                                      id: `${rec.mediaType}-${rec.tmdbId}`,
                                      tmdbId: rec.tmdbId,
                                      mediaType: rec.mediaType,
                                      title: rec.title,
                                      year: rec.year,
                                      poster: rec.poster,
                                    },
                                  });
                                }
                              }}
                              className="flex items-center gap-2.5 p-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.09] border border-white/10 text-left cursor-pointer transition"
                            >
                              {rec.poster && <img src={rec.poster} alt={rec.title} className="w-9 h-13 rounded-lg object-cover shrink-0" />}
                              <div className="min-w-0">
                                <div className="text-[11px] font-bold text-white truncate">{rec.title}</div>
                                <div className="text-[10px] text-zinc-400 line-clamp-2 mt-0.5">{rec.reason}</div>
                              </div>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* OPEN-ACCESS DIRECT BOOK RELEASES (GUTENBERG / STANDARD EBOOKS / DOAB / OAPEN) */}
            {mediaType === 'book' && (loadingOpenBooks || openBookRels.length > 0) && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-cyan-300">
                  <span className="flex items-center gap-1.5">
                    <BookDown className="w-4 h-4" /> Open-Access Direct Downloads (Gutenberg · Standard Ebooks · DOAB/OAPEN · {openBookRels.length})
                  </span>
                  {loadingOpenBooks && <Loader2 className="w-4 h-4 animate-spin" />}
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {openBookRels.slice(0, 8).map((rel) => (
                    <div
                      key={rel.id}
                      className="flex items-center justify-between gap-3 p-3 rounded-xl bg-cyan-500/[0.06] hover:bg-cyan-500/[0.12] border border-cyan-400/20"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate">{rel.title}</div>
                        <div className="text-[11px] text-zinc-400 truncate mt-0.5">
                          <span className="text-cyan-300 font-bold uppercase">{rel.format}</span> · {rel.source}
                          {rel.author ? ` · ${rel.author}` : ''}
                        </div>
                      </div>
                      <button
                        onClick={() =>
                          handleDirectOpenDownload({
                            idKey: rel.id,
                            mediaType: 'book',
                            title: rel.title,
                            directUrl: rel.directUrl,
                            format: rel.format,
                            doabHandle: rel.doabHandle,
                          })
                        }
                        disabled={busyId === rel.id}
                        className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-cyan-400 hover:bg-cyan-300 text-black text-xs font-bold cursor-pointer"
                      >
                        {busyId === rel.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                        Save
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* DIRECT USER-CONFIGURED BOOK MIRROR RELEASES */}
            {mediaType === 'book' && (loadingLg || bookMirrorRels.length > 0 || !bookMirrorsConfigured) && (
              <section className="space-y-2.5">
                {bookMirrorRels.length > 0 || loadingLg ? (
                  <>
                    <div className="flex items-center justify-between text-xs font-semibold uppercase tracking-wider text-emerald-300">
                      <span className="flex items-center gap-1.5">
                        <BookDown className="w-4 h-4" /> Instant Direct Downloads (Book Mirrors · {bookMirrorRels.length})
                      </span>
                      {loadingLg && <Loader2 className="w-4 h-4 animate-spin" />}
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      {bookMirrorRels.slice(0, 8).map((rel) => (
                        <div
                          key={rel.md5}
                          className="flex items-center justify-between gap-3 p-3 rounded-xl bg-emerald-500/[0.06] hover:bg-emerald-500/[0.12] border border-emerald-400/20"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-white truncate">{rel.title}</div>
                            <div className="text-[11px] text-zinc-400 truncate mt-0.5">
                              <span className="text-emerald-300 font-bold uppercase">{rel.format}</span> · {rel.size}
                              {rel.author ? ` · ${rel.author}` : ''}
                            </div>
                          </div>
                          <button
                            onClick={() => handleDownloadBookMirror(rel)}
                            disabled={busyId === rel.md5}
                            className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-400 hover:bg-emerald-300 text-black text-xs font-bold cursor-pointer"
                          >
                            {busyId === rel.md5 ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                            Get
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <div className="px-3.5 py-2.5 rounded-xl bg-white/[0.03] border border-white/[0.08] text-[11px] text-zinc-400">
                    Looking beyond open-access classics? Plug in your chosen public book mirrors under{' '}
                    <span className="text-indigo-300 font-semibold">Downloads → Trackers &amp; Sources</span> for instant 1-click EPUB/PDF grabs.
                  </div>
                )}
              </section>
            )}

            {/* EXPANDABLE LIVE PROWLARR TORRENT RELEASE PICKER */}
            {showReleases && (
              <section className="space-y-3 p-4 rounded-2xl bg-black/35 border border-white/10">
                <div className="flex items-center gap-2">
                  <input
                    value={customQuery}
                    onChange={(e) => setCustomQuery(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && loadTorrents(customQuery, mediaType)}
                    placeholder="Refine release query across live indexers (Archive.org, LibriVox, Blender, FOSS Torrents, Prowlarr & Custom Sources...)"
                    className="flex-1 px-3.5 py-2 rounded-xl bg-white/[0.05] border border-white/10 text-xs text-white placeholder:text-zinc-500 outline-none focus:border-indigo-400/60"
                  />
                  <button
                    onClick={() => loadTorrents(customQuery, mediaType, false)}
                    className="px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-xs font-semibold text-white cursor-pointer"
                  >
                    Search
                  </button>
                  <button
                    type="button"
                    onClick={() => loadTorrents(customQuery, mediaType, true)}
                    className="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-zinc-200 shrink-0 cursor-pointer"
                    title="Expand search across all SFW categories"
                  >
                    Broaden
                  </button>
                  {releases.length > 1 && (
                    <button
                      type="button"
                      onClick={handleAiPickBestRelease}
                      disabled={aiPickLoading}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-violet-500/25 hover:bg-violet-500/40 border border-violet-400/40 text-violet-100 text-xs font-bold shrink-0 cursor-pointer"
                      title="Ask Gemini 4 Neon XHigh to pick the cleanest encode for your OLED + quality profile"
                    >
                      {aiPickLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-cyan-300" />}
                      Neon Pick Best
                    </button>
                  )}
                </div>

                {aiReleasePick && releases[aiReleasePick.bestIndex] && (
                  <div className="p-3 rounded-xl bg-gradient-to-r from-violet-500/20 to-cyan-500/15 border border-violet-400/35 flex items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-200 flex items-center gap-1.5">
                        <Sparkles className="w-3 h-3" /> Antigravity Recommended Encode ({aiReleasePick.model})
                      </div>
                      <div className="text-xs font-bold text-white truncate">{releases[aiReleasePick.bestIndex].title}</div>
                      <div className="text-[11px] text-zinc-200">{aiReleasePick.reason}</div>
                      {aiReleasePick.warnings && <div className="text-[10px] text-amber-300">Note: {aiReleasePick.warnings}</div>}
                    </div>
                    <button
                      onClick={() => handleGrabTorrent(releases[aiReleasePick.bestIndex], mediaType, dItem?.platform)}
                      className="shrink-0 px-3.5 py-2 rounded-xl bg-emerald-400 hover:bg-emerald-300 text-black text-xs font-extrabold cursor-pointer"
                    >
                      Grab Pick
                    </button>
                  </div>
                )}

                {loadingRel ? (
                  <div className="py-8 flex items-center justify-center gap-2 text-xs text-zinc-400">
                    <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Searching live indexers...
                  </div>
                ) : releases.length === 0 ? (
                  <div className="py-5 text-center text-xs text-zinc-500">
                    No torrents matched that exact query — try shortening the title above.
                  </div>
                ) : (
                  <div className="space-y-1.5 max-h-80 overflow-y-auto pr-1">
                    {releases.map((rel) => (
                      <div
                        key={rel.guid + rel.title}
                        className="flex items-center justify-between gap-3 p-2.5 rounded-xl bg-white/[0.03] hover:bg-white/[0.07] border border-white/5"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-zinc-100 truncate" title={rel.title}>
                            {rel.title}
                          </div>
                          <div className="text-[11px] text-zinc-400 mt-0.5 flex items-center gap-2.5">
                            <span className="text-indigo-300 font-medium">{rel.indexer}</span>
                            <span>{rel.sizeHuman}</span>
                            <span className="text-emerald-400 font-semibold">{rel.seeders} seeders</span>
                            {rel.publishDate && <span>{rel.publishDate}</span>}
                          </div>
                        </div>
                        <button
                          onClick={() => handleGrabTorrent(rel, mediaType, dItem?.platform)}
                          disabled={busyId === rel.guid}
                          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/35 text-emerald-300 border border-emerald-400/25 text-xs font-semibold cursor-pointer"
                        >
                          {busyId === rel.guid ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                          Grab
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* SEASONS & EPISODES EXPLORER (TV Shows — TMDB + Per-Episode Watched Tracking + Native Play!) */}
            {cinema?.mediaType === 'tv' && cinema.seasons.length > 0 && (() => {
              const localSeasonEps = seasonEpisodes.filter((e) => e.localItem);
              const watchedSeasonCount = localSeasonEps.filter((e) => e.localItem?.completed).length;
              const watchedPlayableShowEps = localChildren.filter((e) => e.completed && !e.filesRemoved);
              const watchedEpNums = new Set(localSeasonEps.filter((e) => e.localItem?.completed).map((e) => e.episodeNumber));
              let contiguousWatchedUpTo = 0;
              for (const se of [...seasonEpisodes].sort((a, b) => a.episodeNumber - b.episodeNumber)) {
                if (se.episodeNumber === contiguousWatchedUpTo + 1 && watchedEpNums.has(se.episodeNumber)) {
                  contiguousWatchedUpTo = se.episodeNumber;
                }
              }
              const firstUnwatchedEpNum =
                localSeasonEps.find((e) => !e.localItem?.completed && !e.localItem?.filesRemoved)?.episodeNumber ?? null;
              return (
                <section className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                      {cinema.seasons.map((s) => (
                        <button
                          key={s.seasonNumber}
                          onClick={() => setSelectedSeason(s.seasonNumber)}
                          className={`shrink-0 px-3.5 py-1.5 rounded-xl text-xs font-semibold cursor-pointer transition ${
                            selectedSeason === s.seasonNumber
                              ? 'bg-indigo-500 text-white'
                              : 'bg-white/[0.05] hover:bg-white/10 text-zinc-300'
                          }`}
                        >
                          Season {s.seasonNumber}
                        </button>
                      ))}
                      {localSeasonEps.length > 0 && (
                        <span className="ml-1 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-400/30 text-[11px] font-bold text-emerald-200 shrink-0">
                          {watchedSeasonCount} / {localSeasonEps.length} watched
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {lItem && watchedPlayableShowEps.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            openRemoveFilesPrompt({
                              itemId: lItem.id,
                              title: `${lItem.title} (${watchedPlayableShowEps.length} Watched Episode${watchedPlayableShowEps.length === 1 ? '' : 's'})`,
                              subtitle: 'Removes files for watched episodes only — unwatched episodes stay ready to play.',
                              watchedOnly: true,
                              nodes: lItem.availableOnNodes ?? [],
                              sizeBytes: watchedPlayableShowEps.reduce((s, e) => s + Number(e.sizeBytes || 0), 0),
                            })
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/30 text-rose-200 border border-rose-400/30 text-xs font-semibold cursor-pointer"
                          title="Free disk space across Peer Mesh by removing files for watched episodes while keeping them marked watched"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> Clear Watched ({watchedPlayableShowEps.length})
                        </button>
                      )}
                      {contiguousWatchedUpTo > 0 && (
                        <button
                          onClick={() => handleGenerateRecap(contiguousWatchedUpTo)}
                          disabled={recapLoading}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-violet-500/20 hover:bg-violet-500/35 text-violet-100 border border-violet-400/35 text-xs font-semibold cursor-pointer"
                          title="Generate a strictly spoiler-free Neon XHigh recap of your contiguous watched episodes"
                        >
                          {recapLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5 text-cyan-300" />}
                          Recap E1–E{contiguousWatchedUpTo}
                        </button>
                      )}
                      {lItem && localSeasonEps.length > 0 && watchedSeasonCount < localSeasonEps.length && (
                        <button
                          onClick={() =>
                            handleMarkUpTo(
                              lItem.id,
                              selectedSeason,
                              Math.max(...localSeasonEps.map((e) => e.episodeNumber))
                            )
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 border border-emerald-400/25 text-xs font-semibold cursor-pointer"
                        >
                          <CheckCheck className="w-3.5 h-3.5" /> Mark Season Watched
                        </button>
                      )}
                      <button
                        onClick={() => {
                          const sq = `${cinema.title} S${String(selectedSeason).padStart(2, '0')}`;
                          handleSmartDownload({ mediaType: 'tv', title: sq, query: sq });
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-500/20 hover:bg-indigo-500/35 text-indigo-200 border border-indigo-400/25 text-xs font-semibold cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" /> Download Season {selectedSeason}
                      </button>
                    </div>
                  </div>

                  {recap && (
                    <div className="p-4 rounded-2xl bg-gradient-to-br from-violet-950/35 to-[#101420] border border-violet-400/30 space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-white flex items-center gap-1.5">
                          <Sparkles className="w-3.5 h-3.5 text-cyan-300" /> {recap.title} (Spoiler-Free)
                        </span>
                        <button onClick={() => setRecap(null)} className="text-[11px] text-zinc-400 hover:text-white cursor-pointer">
                          Hide
                        </button>
                      </div>
                      <ul className="space-y-1 text-xs text-zinc-200">
                        {recap.bullets.map((b, i) => (
                          <li key={i}>• {b}</li>
                        ))}
                      </ul>
                      {recap.watchForNext && (
                        <div className="text-[11px] text-cyan-200 font-medium pt-1">→ {recap.watchForNext}</div>
                      )}
                    </div>
                  )}

                  {loadingSeason ? (
                    <div className="py-8 flex items-center justify-center gap-2 text-xs text-zinc-400">
                      <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading Season {selectedSeason} episodes...
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {seasonEpisodes.map((ep) => {
                        const loc = ep.localItem;
                        const hasFile = Boolean(loc && !loc.filesRemoved);
                        const isArchivedEp = Boolean(loc && loc.filesRemoved);
                        const epCode = `S${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')}`;
                        const isWatched = Boolean(loc?.completed);
                        const isUpNext = Boolean(hasFile && !isWatched && ep.episodeNumber === firstUnwatchedEpNum);
                        const hasUnwatchedPrior = localSeasonEps.some(
                          (e) => e.episodeNumber < ep.episodeNumber && !e.localItem?.completed
                        );
                        return (
                          <div
                            key={epCode}
                            className={`flex items-center gap-4 p-3 rounded-2xl border transition ${
                              isUpNext
                                ? 'bg-indigo-500/[0.12] border-indigo-400/50 shadow-md shadow-indigo-500/10'
                                : isWatched
                                ? 'bg-emerald-500/[0.04] border-emerald-400/20 opacity-80 hover:opacity-100'
                                : hasFile
                                ? 'bg-emerald-500/[0.06] border-emerald-400/25 hover:bg-emerald-500/[0.11]'
                                : 'bg-white/[0.03] border-white/[0.06] hover:bg-white/[0.06]'
                            }`}
                          >
                            <div className="w-32 aspect-video rounded-xl overflow-hidden bg-black/50 relative shrink-0">
                              {ep.still ? (
                                <img src={ep.still} alt={ep.name} className={`w-full h-full object-cover ${isWatched ? 'opacity-65' : ''}`} />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center text-[11px] text-zinc-500">{epCode}</div>
                              )}
                              {isWatched && (
                                <div className="absolute inset-0 bg-emerald-950/35 flex items-center justify-center">
                                  <CheckCircle2 className="w-6 h-6 text-emerald-400 drop-shadow-lg" />
                                </div>
                              )}
                              {hasFile && loc && !isWatched && loc.progressPct > 0 && (
                                <div className="absolute bottom-0 inset-x-0 h-1.5 bg-black/75">
                                  <div className="h-full bg-emerald-400" style={{ width: `${loc.progressPct}%` }} />
                                </div>
                              )}
                            </div>
                            <div className="flex-1 min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className={`text-xs font-bold truncate ${isWatched ? 'text-zinc-300' : 'text-white'}`}>
                                  {epCode} · {ep.name}
                                </span>
                                {isUpNext && (
                                  <span className="px-2 py-0.5 rounded-full bg-indigo-500 text-white text-[9px] font-black uppercase tracking-wider shrink-0">
                                    UP NEXT
                                  </span>
                                )}
                                {loc && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-bold shrink-0 ${
                                      isArchivedEp
                                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-400/25'
                                        : isWatched
                                        ? 'bg-emerald-500/25 text-emerald-300'
                                        : loc.progressPct > 0
                                        ? 'bg-amber-500/20 text-amber-200'
                                        : 'bg-white/10 text-zinc-300'
                                    }`}
                                  >
                                    {isArchivedEp
                                      ? isWatched
                                        ? '✓ WATCHED · CLEARED'
                                        : 'FILES REMOVED'
                                      : isWatched
                                      ? '✓ WATCHED'
                                      : loc.progressPct > 0
                                      ? `${loc.progressPct}% · ${formatDuration(loc.positionSec)}`
                                      : loc.videoRes || 'READY'}
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-zinc-400 line-clamp-2 mt-0.5">{ep.overview || ep.airDate}</p>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {hasFile && loc ? (
                                <>
                                  {!isWatched && lItem && ep.episodeNumber > 1 && hasUnwatchedPrior && (
                                    <button
                                      onClick={() => handleMarkUpTo(lItem.id, ep.seasonNumber, ep.episodeNumber - 1)}
                                      className="px-2 py-1.5 rounded-lg bg-white/[0.06] hover:bg-emerald-500/25 text-[10px] font-semibold text-zinc-300 hover:text-emerald-200 border border-white/10 cursor-pointer"
                                      title={`Mark E1–E${ep.episodeNumber - 1} as watched`}
                                    >
                                      Mark E1–E{ep.episodeNumber - 1} ✓
                                    </button>
                                  )}
                                  {cinema.imdbId && !loc.isRemote && (
                                    <button
                                      onClick={() => handleOpenSubtitles(loc.id, `${cinema.title} ${epCode}`, ep.seasonNumber, ep.episodeNumber)}
                                      className="p-2 rounded-xl bg-white/[0.06] hover:bg-cyan-500/20 border border-white/10 text-zinc-400 hover:text-cyan-200 transition cursor-pointer"
                                      title="Download OpenSubtitles .srt for this episode"
                                    >
                                      <Subtitles className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {!loc.isRemote && (
                                    <button
                                      onClick={() => handlePushToPixel(loc.id, `${cinema.title} ${epCode}`)}
                                      disabled={pixelPushing}
                                      className="p-2 rounded-xl bg-white/[0.06] hover:bg-emerald-500/20 border border-white/10 text-zinc-400 hover:text-emerald-200 transition cursor-pointer"
                                      title="Push episode to Android device via ADB"
                                    >
                                      <Smartphone className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button
                                    onClick={() => handleToggleWatched(loc.id, !isWatched, epCode)}
                                    className={`p-2 rounded-xl border transition cursor-pointer ${
                                      isWatched
                                        ? 'bg-emerald-500/25 border-emerald-400/40 text-emerald-300 hover:bg-emerald-500/35'
                                        : 'bg-white/[0.06] border-white/10 text-zinc-400 hover:text-emerald-300 hover:bg-emerald-500/15'
                                    }`}
                                    title={isWatched ? 'Mark Unwatched' : 'Mark Watched'}
                                  >
                                    {isWatched ? <CheckCircle2 className="w-4 h-4" /> : <Circle className="w-4 h-4" />}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openRemoveFilesPrompt({
                                        itemId: loc.id,
                                        title: `${cinema.title} ${epCode}`,
                                        subtitle: ep.name,
                                        nodes: loc.availableOnNodes ?? [],
                                        sizeBytes: loc.sizeBytes,
                                      })
                                    }
                                    className="p-2 rounded-xl bg-white/[0.06] hover:bg-rose-500/25 border border-white/10 hover:border-rose-400/35 text-zinc-400 hover:text-rose-200 transition cursor-pointer"
                                    title={`Remove ${epCode} file (keep watched in library)`}
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                  {loc.isRemote && (
                                    <button
                                      onClick={() => handlePullLocalCopy(loc.id, `${cinema.title} ${epCode}`, loc.sourceLabel)}
                                      className="p-2 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/30 border border-cyan-400/30 text-cyan-200 transition cursor-pointer"
                                      title={`Copy ${epCode} from ${loc.sourceLabel || 'peer'} to local SSD`}
                                    >
                                      <Download className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button
                                    onClick={() => {
                                      playInExternalPlayer({
                                        itemId: loc.id,
                                        filePath: loc.filePath,
                                        subtitles: loc.subtitleUrls,
                                        subtitleCount: loc.subtitles?.length ?? 0,
                                        title: `${cinema.title} ${epCode} · ${ep.name}`,
                                        resumeSec: isWatched ? 0 : loc.positionSec,
                                        sourceNode: loc.sourceNode,
                                        sourceLabel: loc.sourceLabel,
                                      });
                                      onToast(
                                        loc.isRemote && loc.sourceLabel
                                          ? `Streaming ${epCode} from ${loc.sourceLabel} in ${plat.playerName}`
                                          : `Playing ${epCode} in ${plat.playerName}`
                                      );
                                    }}
                                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold cursor-pointer transition ${
                                      loc.isRemote
                                        ? 'bg-cyan-400 hover:bg-cyan-300 text-black'
                                        : isUpNext
                                        ? 'bg-indigo-500 hover:bg-indigo-400 text-white shadow-lg shadow-indigo-500/25'
                                        : 'bg-white text-black hover:bg-zinc-200'
                                    }`}
                                  >
                                    {loc.isRemote ? <Wifi className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                                    {!isWatched && loc.positionSec > 15
                                      ? 'Resume'
                                      : isWatched
                                      ? 'Rewatch'
                                      : loc.isRemote
                                      ? `Stream (${loc.sourceLabel || 'Peer'})`
                                      : 'Play'}
                                  </button>
                                </>
                              ) : (
                                <>
                                  {isArchivedEp && loc && (
                                    <button
                                      onClick={() => handleToggleWatched(loc.id, !isWatched, epCode)}
                                      className={`p-2 rounded-xl border transition cursor-pointer ${
                                        isWatched
                                          ? 'bg-emerald-500/25 border-emerald-400/40 text-emerald-300 hover:bg-emerald-500/35'
                                          : 'bg-white/[0.06] border-white/10 text-zinc-400 hover:text-emerald-300 hover:bg-emerald-500/15'
                                      }`}
                                      title={isWatched ? 'Mark Unwatched' : 'Mark Watched'}
                                    >
                                      {isWatched ? <CheckCircle2 className="w-4 h-4" /> : <Circle className="w-4 h-4" />}
                                    </button>
                                  )}
                                  <button
                                    onClick={() => {
                                      const q = `${cinema.title} ${epCode}`;
                                      setCustomQuery(q);
                                      setShowReleases(true);
                                      loadTorrents(q, 'tv');
                                    }}
                                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-indigo-500 text-zinc-200 hover:text-white text-xs font-semibold cursor-pointer"
                                  >
                                    <Download className="w-3.5 h-3.5" /> {isArchivedEp ? `Re-Download ${epCode}` : `Get ${epCode}`}
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })()}

            {/* LOCAL UNMATCHED TV EPISODES FALLBACK */}
            {!cinema && lItem?.category === 'tv_show' && localChildren.length > 0 && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Episodes ({localChildren.length})</h3>
                {localChildren.map((ep) => {
                  const epCode = `S${String(ep.seasonNum ?? 1).padStart(2, '0')}E${String(ep.episodeNum ?? 1).padStart(2, '0')}`;
                  return (
                    <div key={ep.id} className="flex items-center justify-between gap-3 p-3 rounded-xl bg-white/[0.04] border border-white/10">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate flex items-center gap-2">
                          <span>{epCode} · {ep.title}</span>
                          {ep.filesRemoved && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-bold">
                              {ep.completed ? '✓ WATCHED · CLEARED' : 'FILES REMOVED'}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-zinc-400">{[ep.videoRes, ep.videoCodec, formatDuration(ep.durationSec)].filter(Boolean).join(' · ')}</div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {!ep.filesRemoved && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                openRemoveFilesPrompt({
                                  itemId: ep.id,
                                  title: `${lItem.title} ${epCode}`,
                                  subtitle: ep.title,
                                  nodes: ep.availableOnNodes ?? [],
                                  sizeBytes: ep.sizeBytes,
                                })
                              }
                              className="p-2 rounded-lg bg-white/10 hover:bg-rose-500/25 text-zinc-300 hover:text-rose-200 cursor-pointer"
                              title={`Remove ${epCode} files & keep watched`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() =>
                                playInExternalPlayer({
                                  itemId: ep.id,
                                  filePath: ep.filePath,
                                  subtitles: ep.subtitleUrls,
                                  subtitleCount: ep.subtitles?.length ?? 0,
                                  title: ep.title,
                                  resumeSec: ep.positionSec,
                                  sourceNode: ep.sourceNode,
                                  sourceLabel: ep.sourceLabel,
                                })
                              }
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-white text-black text-xs font-bold cursor-pointer"
                            >
                              <Play className="w-3.5 h-3.5 fill-current" /> Play in {plat.playerName}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </section>
            )}

            {/* LOCAL OR DISCOVER MUSIC TRACKLIST */}
            {((lItem?.category === 'music_album' && localChildren.length > 0) || musicTracks.length > 0) && (
              <section className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Tracks</h3>
                <div className="space-y-1">
                  {lItem?.category === 'music_album'
                    ? localChildren.map((t, idx) => (
                        <div key={t.id} className="flex items-center justify-between px-3 py-2 rounded-xl hover:bg-white/[0.05] text-xs">
                          <div className="flex items-center gap-3 min-w-0">
                            <span className="w-5 text-zinc-500 tabular-nums">{t.episodeNum || idx + 1}</span>
                            <span className="text-white font-medium truncate">{t.title}</span>
                          </div>
                          <div className="flex items-center gap-3 shrink-0">
                            <span className="text-zinc-400 tabular-nums">{formatDuration(t.durationSec)}</span>
                            <button
                              onClick={() => playInExternalPlayer({ itemId: t.id, filePath: t.filePath, title: t.title })}
                              className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white text-white hover:text-black text-[11px] font-semibold cursor-pointer"
                            >
                              {plat.playerName}
                            </button>
                          </div>
                        </div>
                      ))
                    : musicTracks.map((t) => (
                        <div key={t.trackNumber + t.title} className="flex items-center justify-between px-3 py-2 rounded-xl hover:bg-white/[0.05] text-xs">
                          <div className="flex items-center gap-3 min-w-0">
                            <span className="w-5 text-zinc-500 tabular-nums">{t.trackNumber}</span>
                            <span className="text-white font-medium truncate">{t.title}</span>
                          </div>
                          <div className="flex items-center gap-3 shrink-0">
                            <span className="text-zinc-400 tabular-nums">{formatDuration(t.durationSec)}</span>
                            {t.previewUrl && (
                              <button
                                onClick={() => {
                                  previewAudio?.pause();
                                  const a = new Audio(t.previewUrl!);
                                  a.play().catch(() => {});
                                  setPreviewAudio(a);
                                }}
                                className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-indigo-500 text-zinc-200 hover:text-white text-[11px] cursor-pointer"
                              >
                                Preview
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                </div>
              </section>
            )}

            {/* CAST & CREW ROW (Clickable Actor Filmographies!) */}
            {cinema && cinema.cast.length > 0 && (
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Cast & Crew</h3>
                <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-1">
                  {cinema.cast.map((c) => (
                    <button
                      key={c.id}
                      onClick={() => pushNavigate({ kind: 'person', personId: c.id, name: c.name })}
                      className="w-24 shrink-0 text-left group cursor-pointer"
                    >
                      <div className="w-24 h-24 rounded-2xl overflow-hidden bg-white/5 border border-white/10 group-hover:border-indigo-400/60 transition">
                        {c.photo ? (
                          <img src={c.photo} alt={c.name} className="w-full h-full object-cover group-hover:scale-105 transition" />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-zinc-600 text-lg font-bold">
                            {c.name.slice(0, 1)}
                          </div>
                        )}
                      </div>
                      <div className="text-[11px] font-semibold text-white truncate mt-1.5">{c.name}</div>
                      <div className="text-[10px] text-zinc-400 truncate">{c.character}</div>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* TMDB COLLECTION / FRANCHISE STRIP (Apple TV+ / Infuse style!) */}
            {cinema?.collection && cinema.collection.parts.length > 1 && (
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-cyan-300 flex items-center gap-1.5">
                  <Film className="w-3.5 h-3.5" /> Part of {cinema.collection.name} ({cinema.collection.parts.length} films)
                </h3>
                <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-1">
                  {cinema.collection.parts.map((part) => (
                    <div
                      key={part.id}
                      onClick={() => pushNavigate({ kind: 'discover', item: part })}
                      className={`w-32 shrink-0 group rounded-xl overflow-hidden bg-white/[0.03] border cursor-pointer transition ${
                        part.tmdbId === cinema.tmdbId ? 'border-cyan-400/70 ring-1 ring-cyan-400/30' : 'border-white/10 hover:border-indigo-400/50'
                      }`}
                    >
                      <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                        {part.poster && <img src={part.poster} alt={part.title} className="w-full h-full object-cover group-hover:scale-105 transition" />}
                        {part.localItemId && !part.filesRemoved && (
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-emerald-400 text-[9px] font-bold text-black">
                            READY
                          </span>
                        )}
                        {part.filesRemoved && part.watched && (
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-emerald-500/90 text-[9px] font-bold text-black">
                            ✓ WATCHED
                          </span>
                        )}
                      </div>
                      <div className="p-2">
                        <div className="text-[11px] font-semibold text-white truncate">{part.title}</div>
                        <div className="text-[10px] text-zinc-400">{part.year}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* SIMILAR / RECOMMENDED TITLES CAROUSEL */}
            {cinema && cinema.similar.length > 0 && (
              <section className="space-y-3">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-indigo-400" /> More Like This
                </h3>
                <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-1">
                  {cinema.similar.map((sim) => (
                    <div
                      key={sim.id}
                      onClick={() => pushNavigate({ kind: 'discover', item: sim })}
                      className="w-32 shrink-0 group rounded-xl overflow-hidden bg-white/[0.03] border border-white/10 hover:border-indigo-400/50 cursor-pointer transition"
                    >
                      <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                        {sim.poster && (
                          <img src={sim.poster} alt={sim.title} className="w-full h-full object-cover group-hover:scale-105 transition" />
                        )}
                        {sim.localItemId && !sim.filesRemoved && (
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-emerald-400 text-[9px] font-bold text-black">
                            READY
                          </span>
                        )}
                        {sim.filesRemoved && sim.watched && (
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-emerald-500/90 text-[9px] font-bold text-black">
                            ✓ WATCHED
                          </span>
                        )}
                      </div>
                      <div className="p-2">
                        <div className="text-[11px] font-semibold text-white truncate">{sim.title}</div>
                        <div className="text-[10px] text-zinc-400">{sim.year}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>

        {/* Sleek Inline Remove Files Confirmation Overlay (Trash / Recycle Bin + Peer Mesh) */}
        {removePrompt && (
          <div
            className="absolute inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
            onClick={() => !removingFiles && setRemovePrompt(null)}
          >
            <div
              className="w-full max-w-md rounded-2xl bg-[#121625] border border-rose-400/35 shadow-2xl p-5 space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/35 flex items-center justify-center shrink-0 text-rose-300">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-white leading-snug">Remove Media Files</h3>
                  <p className="text-xs text-zinc-300 mt-0.5 truncate" title={removePrompt.title}>
                    {removePrompt.title}
                  </p>
                  {removePrompt.subtitle && <p className="text-[11px] text-zinc-400 mt-0.5">{removePrompt.subtitle}</p>}
                </div>
              </div>

              {/* Per-machine storage breakdown */}
              <div className="p-3 rounded-xl bg-black/35 border border-white/10 space-y-1.5 text-[11px]">
                <div className="text-zinc-400 font-semibold uppercase tracking-wider text-[10px]">
                  Files moved to Trash / Recycle Bin (recoverable)
                </div>
                {removePrompt.nodes.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {removePrompt.nodes.map((n) => (
                      <span
                        key={n.nodeName}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.06] border border-white/10 text-zinc-200 font-medium"
                      >
                        <HardDrive className="w-3 h-3 text-cyan-300" />
                        {n.label}
                        {n.sizeBytes > 0 ? ` · ${formatBytes(n.sizeBytes)}` : ''}
                      </span>
                    ))}
                  </div>
                ) : removePrompt.sizeBytes > 0 ? (
                  <div className="text-zinc-200 font-medium">Reclaims ~{formatBytes(removePrompt.sizeBytes)}</div>
                ) : (
                  <div className="text-zinc-300">Moves media files, sidecar subtitles &amp; completed Transmission seeds to Trash.</div>
                )}
              </div>

              {/* Clean Checkboxes */}
              <div className="space-y-2.5 text-xs">
                <label className="flex items-start gap-2.5 p-2.5 rounded-xl bg-emerald-500/[0.07] border border-emerald-400/25 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={removeKeepWatched}
                    onChange={(e) => setRemoveKeepWatched(e.target.checked)}
                    className="mt-0.5 accent-emerald-400"
                  />
                  <div>
                    <div className="font-semibold text-emerald-200">Keep in Library</div>
                    <div className="text-[11px] text-zinc-400">
                      Preserves the library entry, watch progress, history &amp; Discover badges. The watched state stays as it is.
                    </div>
                  </div>
                </label>

                {removeKeepWatched && (
                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl bg-white/[0.04] border border-white/10 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={removeMarkWatched}
                      onChange={(e) => setRemoveMarkWatched(e.target.checked)}
                      className="mt-0.5 accent-emerald-400"
                    />
                    <div>
                      <div className="font-semibold text-zinc-200">Mark as Watched</div>
                      <div className="text-[11px] text-zinc-400">
                        Also marks it watched (history, recommendations and peers). Leave off for a wrong or bad download.
                      </div>
                    </div>
                  </label>
                )}

                  <label className="flex items-start gap-2.5 p-2.5 rounded-xl bg-cyan-500/[0.07] border border-cyan-400/25 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={removeAcrossMesh}
                      onChange={(e) => setRemoveAcrossMesh(e.target.checked)}
                      className="mt-0.5 accent-cyan-400"
                    />
                    <div>
                      <div className="font-semibold text-cyan-200 flex items-center gap-1.5">
                        <Wifi className="w-3.5 h-3.5" /> Remove across Peer Mesh (Mac ↔ Windows)
                      </div>
                      <div className="text-[11px] text-zinc-400">
                        Off by default. Asks connected peers to remove their copy of this movie or show (each hub approves it;
                        asleep peers get it via sync). Music, books and games are only removed where this copy lives.
                      </div>
                    </div>
                  </label>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setRemovePrompt(null)}
                  disabled={removingFiles}
                  className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-zinc-200 cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmRemoveFiles}
                  disabled={removingFiles}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-rose-500 hover:bg-rose-400 text-white text-xs font-bold shadow-lg shadow-rose-500/25 cursor-pointer disabled:opacity-50"
                >
                  {removingFiles ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                  {removingFiles
                    ? 'Removing...'
                    : removeKeepWatched
                    ? removeMarkWatched
                      ? 'Remove Files & Keep Watched'
                      : 'Remove Files & Keep Entry'
                    : 'Remove Files & Delete Entry'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
