import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Bookmark,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Database,
  Disc3,
  Download,
  Film,
  Flame,
  FolderOpen,
  Gamepad2,
  HardDrive,
  Headphones,
  History,
  Home,
  Library,
  ListMusic,
  Loader2,
  Music,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Tv,
  Wifi,
  X,
} from 'lucide-react';
import { AudioMiniPlayer } from './components/AudioMiniPlayer';
import type { ModalTarget } from './components/CinemaModal';

const CinemaModal = lazy(() => import('./components/CinemaModal').then((m) => ({ default: m.CinemaModal })));
const CuratedPlaylistsView = lazy(() =>
  import('./components/CuratedPlaylistsView').then((m) => ({ default: m.CuratedPlaylistsView }))
);
const EbookReaderModal = lazy(() =>
  import('./components/EbookReaderModal').then((m) => ({ default: m.EbookReaderModal }))
);
const EmulatorModal = lazy(() => import('./components/EmulatorModal').then((m) => ({ default: m.EmulatorModal })));
const OmniSearchModal = lazy(() =>
  import('./components/OmniSearchModal').then((m) => ({ default: m.OmniSearchModal }))
);
const OpsCenter = lazy(() => import('./components/OpsCenter').then((m) => ({ default: m.OpsCenter })));
const TorrentIndexView = lazy(() =>
  import('./components/TorrentIndexView').then((m) => ({ default: m.TorrentIndexView }))
);
const TrailerModal = lazy(() => import('./components/TrailerModal').then((m) => ({ default: m.TrailerModal })));
const WatchHistoryView = lazy(() =>
  import('./components/WatchHistoryView').then((m) => ({ default: m.WatchHistoryView }))
);
import {
  apiFetch,
  formatBytes,
  formatDuration,
  formatShortcut,
  getInitialAndroidMeshState,
  getPlatformInfo,
  isAndroidNativeShell,
  openAndroidMeshSettings,
  playInExternalPlayer,
  resolveImgSrc,
  setServerPlatform,
  type AndroidMeshState,
} from './lib/api';
import type {
  AiModelTier,
  AudioTrack,
  CalendarEntry,
  ConciergeBrief,
  CuratedPlaylistSummary,
  DiscoverItem,
  DiscoverTab,
  DownloadsPayload,
  DownloadsSubTab,
  EditorialCollection,
  HomePayload,
  LibraryTab,
  LocalMediaItem,
  NavSection,
  OrganizerLogItem,
  PlaybackHistoryItem,
  ScoutAlert,
  StackStatus,
  StoragePayload,
  TrackerTelemetry,
} from './lib/types';

const MOVIE_SHELVES = [
  { id: 'trending', label: 'Trending' },
  { id: 'popular', label: 'Popular' },
  { id: 'top_rated', label: 'Top Rated' },
  { id: 'upcoming', label: 'Upcoming' },
  { id: 'action', label: 'Action' },
  { id: 'scifi', label: 'Sci-Fi' },
  { id: 'thriller', label: 'Thriller' },
  { id: 'comedy', label: 'Comedy' },
  { id: 'drama', label: 'Drama' },
  { id: 'horror', label: 'Horror' },
  { id: 'animation', label: 'Animation' },
  { id: 'documentary', label: 'Documentary' },
  { id: 'crime', label: 'Crime' },
  { id: 'fantasy', label: 'Fantasy' },
  { id: 'adventure', label: 'Adventure' },
];

const TV_SHELVES = [
  { id: 'trending', label: 'Trending' },
  { id: 'popular', label: 'Popular' },
  { id: 'on_the_air', label: 'On The Air' },
  { id: 'top_rated', label: 'Top Rated' },
  { id: 'scifi', label: 'Sci-Fi & Fantasy' },
  { id: 'drama', label: 'Drama' },
  { id: 'crime', label: 'Crime' },
  { id: 'comedy', label: 'Comedy' },
  { id: 'action', label: 'Action & Adventure' },
  { id: 'animation', label: 'Animation' },
  { id: 'documentary', label: 'Documentary' },
  { id: 'mystery', label: 'Mystery' },
];

const AUDIOBOOK_SHELVES = [
  { id: 'top', label: 'Top Charts' },
  { id: 'scifi', label: 'Sci-Fi & Fantasy' },
  { id: 'fiction', label: 'Fiction' },
  { id: 'mystery', label: 'Mysteries & Thrillers' },
  { id: 'nonfiction', label: 'Nonfiction' },
  { id: 'business', label: 'Business & Finance' },
  { id: 'biography', label: 'Biographies' },
  { id: 'history', label: 'History' },
  { id: 'science', label: 'Science & Nature' },
  { id: 'classics', label: 'Classics' },
  { id: 'comedy', label: 'Comedy' },
  { id: 'prowlarr', label: 'Live Seeded' },
];

const EBOOK_SHELVES = [
  { id: 'paid', label: 'Top Paid' },
  { id: 'free', label: 'Top Free' },
  { id: 'trending', label: 'Trending' },
  { id: 'new_releases', label: 'New 2025–2026' },
  { id: 'fiction', label: 'Fiction' },
  { id: 'scifi', label: 'Sci-Fi' },
  { id: 'fantasy', label: 'Fantasy' },
  { id: 'mystery', label: 'Mystery' },
  { id: 'thriller', label: 'Thriller' },
  { id: 'horror', label: 'Horror' },
  { id: 'historical', label: 'Historical Fiction' },
  { id: 'history', label: 'History' },
  { id: 'biography', label: 'Biographies' },
  { id: 'science', label: 'Science' },
  { id: 'cs_ai', label: 'CS & AI' },
  { id: 'physics', label: 'Physics' },
  { id: 'psychology', label: 'Psychology' },
  { id: 'philosophy', label: 'Philosophy' },
  { id: 'business', label: 'Business' },
  { id: 'selfhelp', label: 'Self-Help' },
  { id: 'classics', label: 'Classics' },
  { id: 'graphic', label: 'Graphic Novels' },
  { id: 'true_crime', label: 'True Crime' },
  { id: 'prowlarr', label: 'Live Seeded' },
];

const STREAMING_OPTIONS = [
  { id: '', label: 'All Streaming' },
  { id: 'netflix', label: 'Netflix' },
  { id: 'max', label: 'HBO Max' },
  { id: 'apple', label: 'Apple TV+' },
  { id: 'disney', label: 'Disney+' },
  { id: 'prime', label: 'Prime Video' },
  { id: 'hulu', label: 'Hulu' },
  { id: 'paramount', label: 'Paramount+' },
  { id: 'peacock', label: 'Peacock' },
  { id: 'crunchyroll', label: 'Crunchyroll' },
  { id: 'mubi', label: 'MUBI' },
  { id: 'criterion', label: 'Criterion' },
  { id: 'shudder', label: 'Shudder' },
];

const RECENCY_OPTIONS = [
  { id: '', label: 'Any Time' },
  { id: '30d', label: 'Last 30 Days' },
  { id: '90d', label: 'Last 90 Days' },
  { id: '2026', label: '2026' },
  { id: '2025', label: '2025' },
  { id: '2020s', label: '2020s' },
  { id: '2010s', label: '2010s' },
  { id: '2000s', label: '2000s' },
  { id: 'classic', label: 'Pre-2000 Classics' },
];

const SORT_OPTIONS = [
  { id: 'popular', label: 'Most Popular' },
  { id: 'newest', label: 'Newest Releases' },
  { id: 'rating', label: 'Highest Rated' },
  { id: 'votes', label: 'Most Voted' },
  { id: 'revenue', label: 'Top Box Office' },
];

const MIN_RATING_OPTIONS = [
  { id: '', label: 'Any Rating' },
  { id: '6', label: '6.0+ ★' },
  { id: '7', label: '7.0+ ★' },
  { id: '7.5', label: '7.5+ ★' },
  { id: '8', label: '8.0+ ★' },
];

const MUSIC_SHELVES = [
  { id: 'top', label: 'Top Albums' },
  { id: 'electronic', label: 'Electronic' },
  { id: 'hiphop', label: 'Hip-Hop / Rap' },
  { id: 'rock', label: 'Rock' },
  { id: 'alternative', label: 'Alternative' },
  { id: 'pop', label: 'Pop' },
  { id: 'jazz', label: 'Jazz' },
  { id: 'classical', label: 'Classical' },
  { id: 'soundtrack', label: 'Soundtracks' },
  { id: 'rnb', label: 'R&B / Soul' },
  { id: 'metal', label: 'Metal' },
  { id: 'indie', label: 'Indie' },
];

const GAME_SHELVES = [
  { id: 'featured', label: 'Featured' },
  { id: 'top_sellers', label: 'Top Sellers' },
  { id: 'new_releases', label: 'New Releases' },
  { id: 'specials', label: 'Deals & Specials' },
  { id: 'windows', label: 'Windows / PC' },
  { id: 'macos', label: 'macOS Native' },
  { id: 'retro', label: 'All Retro ROMs' },
  { id: 'snes', label: 'SNES' },
  { id: 'n64', label: 'N64' },
  { id: 'gba', label: 'GBA' },
  { id: 'psx', label: 'PlayStation' },
  { id: 'nes', label: 'NES' },
  { id: 'segaMD', label: 'Genesis' },
];

// Deprioritized Open-Source / Archive / Public-Domain shelves tucked cleanly into a secondary dropdown
const OPEN_SHELVES: Record<string, Array<{ id: string; label: string }>> = {
  movies: [
    { id: 'open_cinema', label: 'Open Cinema (Archive & Blender)' },
    { id: 'nasa_uhd', label: 'NASA UHD' },
  ],
  tv: [
    { id: 'open_tv', label: 'Classic TV & Docs (Archive)' },
    { id: 'nasa_uhd', label: 'NASA Space Docs' },
  ],
  audiobooks: [{ id: 'librivox', label: 'LibriVox Free (20k+)' }],
  books: [
    { id: 'gutenberg', label: 'Project Gutenberg (EPUB)' },
    { id: 'standard_ebooks', label: 'Standard Ebooks (CC0)' },
    { id: 'open_academic', label: 'Open Access (DOAB/OAPEN)' },
  ],
  music: [{ id: 'live_flac', label: 'Live Concerts FLAC (Archive)' }],
  games: [
    { id: 'foss_games', label: 'Open-Source Games (FOSS)' },
    { id: 'homebrew', label: 'Homebrew ROMs (Legal)' },
    { id: 'homebrew_gbc', label: 'Homebrew GBC' },
    { id: 'homebrew_gba', label: 'Homebrew GBA' },
  ],
};

function isLibraryItemWatched(item: LocalMediaItem): boolean {
  if (item.category === 'tv_show') {
    if (item.watchStats && item.watchStats.totalEpisodes > 0) {
      return item.watchStats.watchedEpisodes >= item.watchStats.totalEpisodes;
    }
    return Boolean(item.completed);
  }
  return Boolean(item.completed);
}

function matchesCuratedTab(pl: CuratedPlaylistSummary, tab: DiscoverTab): boolean {
  if (tab === 'movies') return pl.mediaType === 'movie' || pl.mediaType === 'mixed';
  if (tab === 'tv') return pl.mediaType === 'tv' || pl.mediaType === 'mixed';
  if (tab === 'audiobooks') return pl.mediaType === 'audiobook' || pl.mediaType === 'book' || pl.mediaType === 'mixed';
  if (tab === 'books') return pl.mediaType === 'book' || pl.mediaType === 'audiobook' || pl.mediaType === 'mixed';
  if (tab === 'music') return pl.mediaType === 'music' || pl.mediaType === 'mixed';
  if (tab === 'games') return pl.mediaType === 'game' || pl.mediaType === 'mixed';
  return true;
}

function tabToImportMediaType(tab: DiscoverTab): 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game' {
  if (tab === 'tv') return 'tv';
  if (tab === 'audiobooks') return 'audiobook';
  if (tab === 'books') return 'book';
  if (tab === 'music') return 'music';
  if (tab === 'games') return 'game';
  return 'movie';
}

export function App() {
  const [nav, setNav] = useState<NavSection>('home');
  const [discoverTab, setDiscoverTab] = useState<DiscoverTab>('movies');
  const [libraryTab, setLibraryTab] = useState<LibraryTab>('video');
  const [downloadsSubTab, setDownloadsSubTab] = useState<DownloadsSubTab>('queue');

  // Curated shelf selections per category
  const [shelves, setShelves] = useState<Record<string, string>>({
    movies: 'trending',
    tv: 'trending',
    audiobooks: 'top',
    books: 'paid',
    music: 'top',
    games: 'featured',
  });
  const [discoverPage, setDiscoverPage] = useState(1);
  const [discoverTotalPages, setDiscoverTotalPages] = useState(1);
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const infiniteSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadingMoreRef = useRef(false);
  const discoverReqIdRef = useRef(0);

  // Rich Movies/TV & Books Filters & Sort
  const [providerFilter, setProviderFilter] = useState('');
  const [recencyFilter, setRecencyFilter] = useState('');
  const [sortFilter, setSortFilter] = useState('popular');
  const [minRatingFilter, setMinRatingFilter] = useState('');
  const [bookSort, setBookSort] = useState('popular');

  // Home Streaming Channel Hub (Apple TV / Google TV Channels Strip + Top 10 Mode!)
  const [activeChannel, setActiveChannel] = useState('netflix');
  const [channelItems, setChannelItems] = useState<DiscoverItem[]>([]);
  const [channelLoading, setChannelLoading] = useState(false);
  const [channelTop10Mode, setChannelTop10Mode] = useState(true);

  // On-Open Autonomous Scout (New Episodes, 720p->1080p/4K Upgrades, Release Calendar) + Editorial Collections
  const [scoutAlerts, setScoutAlerts] = useState<ScoutAlert[]>([]);
  const [calendarItems, setCalendarItems] = useState<CalendarEntry[]>([]);
  const [editorialRows, setEditorialRows] = useState<EditorialCollection[]>([]);
  const [activeEditorialId, setActiveEditorialId] = useState('oled-hdr-showcase');
  const [scoutBusyId, setScoutBusyId] = useState<string | null>(null);

  // Antigravity Gemini 4 Neon XHigh Active Concierge + Natural-Language Ask
  const aiTier: AiModelTier = 'neon-xhigh';
  const [concierge, setConcierge] = useState<ConciergeBrief | null>(null);
  const [conciergeLoading, setConciergeLoading] = useState(false);
  const [conciergeOpen, setConciergeOpen] = useState(false);
  const [aiAskInput, setAiAskInput] = useState('');
  const [aiAskLoading, setAiAskLoading] = useState(false);
  const [aiAskResult, setAiAskResult] = useState<{ model: string; answer: string; items: DiscoverItem[] } | null>(null);

  // Curated Lists Dropdown + Open/Free Dropdown + Scrollable Discover Subsection Bar
  const [curatedPlaylists, setCuratedPlaylists] = useState<CuratedPlaylistSummary[]>([]);
  const [activeCuratedByTab, setActiveCuratedByTab] = useState<Record<string, string | null>>({});
  const [showCuratedMenu, setShowCuratedMenu] = useState(false);
  const [showOpenMenu, setShowOpenMenu] = useState(false);
  const [curatedImportTrigger, setCuratedImportTrigger] = useState(false);
  const [markingWatchedId, setMarkingWatchedId] = useState<string | null>(null);
  const shelfScrollRef = useRef<HTMLDivElement | null>(null);
  const [shelfScroll, setShelfScroll] = useState({ left: false, right: false });
  const curatedMenuRef = useRef<HTMLDivElement | null>(null);
  const openMenuRef = useRef<HTMLDivElement | null>(null);

  // Watch History, Trackers & Organizer Telemetry
  const [historyItems, setHistoryItems] = useState<PlaybackHistoryItem[]>([]);
  const [historyStats, setHistoryStats] = useState({ totalSessions: 0, completedCount: 0, totalWatchedSec: 0 });
  const [historyLoading, setHistoryLoading] = useState(false);
  const [trackers, setTrackers] = useState<TrackerTelemetry | null>(null);
  const [organizerLog, setOrganizerLog] = useState<OrganizerLogItem[]>([]);
  const [retiredLeftovers, setRetiredLeftovers] = useState<Array<{ name: string; path: string }>>([]);

  // Inline Quick Trailer Modal
  const [activeTrailer, setActiveTrailer] = useState<{ key: string; title: string } | null>(null);

  // Android Native Mesh Failover State (Primary -> Failover Hub)
  const onAndroidShell = isAndroidNativeShell();
  const [androidMesh, setAndroidMesh] = useState<AndroidMeshState | null>(() => getInitialAndroidMeshState());

  // Search state
  const [discoverSearch, setDiscoverSearch] = useState('');
  const [discoverQuery, setDiscoverQuery] = useState('');
  const [showOmni, setShowOmni] = useState(false);

  // Data States
  const [home, setHome] = useState<HomePayload | null>(null);
  const [discoverItems, setDiscoverItems] = useState<DiscoverItem[]>([]);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [libraryItems, setLibraryItems] = useState<LocalMediaItem[]>([]);
  const [libraryFilter, setLibraryFilter] = useState<'all' | 'ready' | 'archived'>('all');
  const [libraryScanning, setLibraryScanning] = useState(false);
  const [downloads, setDownloads] = useState<DownloadsPayload | null>(null);
  const [storage, setStorage] = useState<StoragePayload | null>(null);
  const [stackStatus, setStackStatus] = useState<StackStatus | null>(null);
  const [watchlistKeys, setWatchlistKeys] = useState<Set<string>>(new Set());

  // Modals & Players
  const [modalTarget, setModalTarget] = useState<ModalTarget | null>(null);
  const [audioQueue, setAudioQueue] = useState<AudioTrack[]>([]);
  const [audioIndex, setAudioIndex] = useState(0);
  const [activeReader, setActiveReader] = useState<LocalMediaItem | null>(null);
  const [activeRom, setActiveRom] = useState<LocalMediaItem | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3800);
  }, []);

  const loadHome = useCallback(async () => {
    const d = await apiFetch<HomePayload>('/api/hub/home').catch(() => null);
    if (d) {
      setHome(d);
      setWatchlistKeys(new Set((d.watchlist || []).map((w: any) => w.key)));
      if (d.defaultChannel?.items?.length && activeChannel === 'netflix') {
        setChannelItems(d.defaultChannel.items);
      }
    }
  }, [activeChannel]);

  const loadChannel = useCallback(async (provider: string) => {
    setActiveChannel(provider);
    setChannelLoading(true);
    try {
      const d = await apiFetch<{ items: DiscoverItem[] }>(`/api/hub/discover/channel/${encodeURIComponent(provider)}`);
      setChannelItems(d.items || []);
    } catch {
      setChannelItems([]);
    } finally {
      setChannelLoading(false);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const d = await apiFetch<{ items: PlaybackHistoryItem[]; stats: { totalSessions: number; completedCount: number; totalWatchedSec: number } }>(
        '/api/hub/library/history'
      );
      setHistoryItems(d.items || []);
      if (d.stats) setHistoryStats(d.stats);
    } catch {
      // ignore
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const loadLibrary = useCallback(
    async (tab: LibraryTab) => {
      if (tab === 'history') {
        loadHistory();
        return;
      }
      const d = await apiFetch<{ items: LocalMediaItem[] }>(`/api/hub/library?tab=${tab}`).catch(() => null);
      if (d) setLibraryItems(d.items || []);
    },
    [loadHistory]
  );

  const loadDownloads = useCallback(async () => {
    const d = await apiFetch<DownloadsPayload>('/api/hub/downloads').catch(() => null);
    if (d) setDownloads(d);
  }, []);

  const loadStorage = useCallback(async () => {
    const [s, org] = await Promise.all([
      apiFetch<StoragePayload>('/api/hub/storage').catch(() => null),
      apiFetch<{ log: OrganizerLogItem[]; retiredLeftovers: Array<{ name: string; path: string }> }>('/api/hub/organizer/log').catch(() => null),
    ]);
    if (s) setStorage(s);
    if (org) {
      setOrganizerLog(org.log || []);
      setRetiredLeftovers(org.retiredLeftovers || []);
    }
  }, []);

  const loadTrackers = useCallback(async () => {
    const d = await apiFetch<TrackerTelemetry>('/api/hub/trackers').catch(() => null);
    if (d) setTrackers(d);
  }, []);

  const loadStatus = useCallback(async () => {
    const d = await apiFetch<StackStatus>('/api/hub/status').catch(() => null);
    if (d) {
      if (d.platform) setServerPlatform(d.platform);
      setStackStatus(d);
    }
  }, []);

  const loadConcierge = useCallback(async (opts: { generate?: boolean; force?: boolean; tier?: AiModelTier } = {}) => {
    if (opts.generate || opts.force) setConciergeLoading(true);
    try {
      const tierParam = opts.tier || aiTier;
      // GET only reads the cached brief; generating one (runs the AI CLI) is a POST.
      const d =
        opts.force || opts.generate
          ? await apiFetch<{ brief: ConciergeBrief | null }>('/api/hub/ai/concierge', {
              method: 'POST',
              body: JSON.stringify({ tier: tierParam, force: Boolean(opts.force) }),
            })
          : await apiFetch<{ brief: ConciergeBrief | null }>('/api/hub/ai/concierge');
      if (d.brief) setConcierge(d.brief);
    } catch (e: any) {
      if (opts.generate || opts.force) showToast(e.message || 'Antigravity concierge unavailable');
    } finally {
      setConciergeLoading(false);
    }
  }, [aiTier, showToast]);

  const handleAiAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = aiAskInput.trim();
    if (!q) return;
    setAiAskLoading(true);
    try {
      const d = await apiFetch<{ model: string; answer: string; items: DiscoverItem[] }>('/api/hub/ai/ask', {
        method: 'POST',
        body: JSON.stringify({ query: q, tier: aiTier }),
      });
      setAiAskResult({ model: d.model, answer: d.answer, items: d.items || [] });
    } catch (err: any) {
      showToast(err.message || 'Antigravity search failed');
    } finally {
      setAiAskLoading(false);
    }
  };

  const openQuickTrailer = useCallback(
    async (mediaType: 'movie' | 'tv', tmdbId: number | undefined | null, title: string) => {
      if (!tmdbId) {
        showToast('No TMDB trailer linked for this title');
        return;
      }
      try {
        const d = await apiFetch<{ trailerKey: string | null }>(`/api/hub/discover/trailer/${mediaType}/${tmdbId}`);
        if (d.trailerKey) {
          setActiveTrailer({ key: d.trailerKey, title });
        } else {
          showToast(`No official YouTube trailer found for "${title}"`);
        }
      } catch {
        showToast('Could not fetch trailer');
      }
    },
    [showToast]
  );

  // Native Desktop Bridge (macOS WKWebView / Windows WebView2) + Keyboard Shortcuts
  useEffect(() => {
    window.__mediahubToast = (message: string) => showToast(message);
    window.__mediahubProgressUpdated = () => {
      loadHome();
      if (nav === 'library') loadLibrary(libraryTab);
    };
    window.__mediahubMeshUpdated = (state: AndroidMeshState) => {
      setAndroidMesh(state);
    };

    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowOmni(true);
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && ['1', '2', '3', '4'].includes(e.key)) {
        e.preventDefault();
        const order: NavSection[] = ['home', 'discover', 'library', 'downloads'];
        const target = order[Number(e.key) - 1];
        if (target) {
          setNav(target);
          if (target === 'home') loadHome();
          if (target === 'downloads') {
            loadDownloads();
            loadStorage();
            loadTrackers();
            loadStatus();
          }
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nav, libraryTab]);

  const loadScoutAndEditorial = useCallback(async () => {
    const [sc, ed] = await Promise.all([
      apiFetch<{ alerts: ScoutAlert[]; calendar: CalendarEntry[] }>('/api/hub/scout').catch(() => null),
      apiFetch<{ collections: EditorialCollection[] }>('/api/hub/discover/editorial').catch(() => null),
    ]);
    if (sc) {
      setScoutAlerts(sc.alerts || []);
      setCalendarItems(sc.calendar || []);
    }
    if (ed?.collections?.length) {
      setEditorialRows(ed.collections);
    }
  }, []);

  const loadCuratedPlaylists = useCallback(async () => {
    const d = await apiFetch<{ playlists: CuratedPlaylistSummary[] }>('/api/hub/playlists').catch(() => null);
    if (d?.playlists) setCuratedPlaylists(d.playlists);
  }, []);

  // Boot loads
  useEffect(() => {
    loadHome();
    loadDownloads();
    loadStorage();
    loadTrackers();
    loadStatus();
    loadConcierge({ generate: false });
    loadScoutAndEditorial();
    loadCuratedPlaylists();
  }, []);

  // Dismiss Curated Lists / Open-Free dropdowns on outside click or Escape
  useEffect(() => {
    if (!showCuratedMenu && !showOpenMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (showCuratedMenu && curatedMenuRef.current && !curatedMenuRef.current.contains(e.target as Node)) {
        setShowCuratedMenu(false);
      }
      if (showOpenMenu && openMenuRef.current && !openMenuRef.current.contains(e.target as Node)) {
        setShowOpenMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowCuratedMenu(false);
        setShowOpenMenu(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [showCuratedMenu, showOpenMenu]);

  // Adaptive visibility-aware downloads polling (5s when active or on Downloads tab, 25s when idle, paused when hidden)
  const activeDownloadCount = downloads?.activeCount ?? 0;
  useEffect(() => {
    const intervalMs = nav === 'downloads' || activeDownloadCount > 0 ? 5000 : 25000;
    const tick = () => {
      if (document.visibilityState === 'visible') {
        loadDownloads();
      }
    };
    const timer = window.setInterval(tick, intervalMs);
    const onVis = () => {
      if (document.visibilityState === 'visible') loadDownloads();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [nav, activeDownloadCount, loadDownloads]);

  const activeCuratedId = activeCuratedByTab[discoverTab] || null;

  const updateShelfScrollState = useCallback(() => {
    const el = shelfScrollRef.current;
    if (!el) {
      setShelfScroll({ left: false, right: false });
      return;
    }
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setShelfScroll((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    if (nav !== 'discover') return;
    const el = shelfScrollRef.current;
    if (el) el.scrollLeft = 0;
    const raf = window.requestAnimationFrame(updateShelfScrollState);
    const onResize = () => updateShelfScrollState();
    window.addEventListener('resize', onResize);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
    };
  }, [nav, discoverTab, activeCuratedId, updateShelfScrollState]);

  const scrollShelfBy = (delta: number) => {
    const el = shelfScrollRef.current;
    if (!el) return;
    el.scrollBy({ left: delta, behavior: 'smooth' });
  };

  // Load Discover Feed (sequence-guarded against tab/shelf race conditions)
  const fetchDiscover = useCallback(
    async (pageNum: number, append: boolean) => {
      if (discoverTab === 'lists' || discoverTab === 'index' || activeCuratedId) {
        return;
      }
      const reqId = ++discoverReqIdRef.current;
      setDiscoverLoading(true);
      const qParam = discoverQuery ? `&q=${encodeURIComponent(discoverQuery)}` : '';
      const fParams =
        (providerFilter ? `&provider=${encodeURIComponent(providerFilter)}` : '') +
        (recencyFilter ? `&recency=${encodeURIComponent(recencyFilter)}` : '') +
        (sortFilter ? `&sort=${encodeURIComponent(sortFilter)}` : '') +
        (minRatingFilter ? `&minRating=${encodeURIComponent(minRatingFilter)}` : '');
      let url = '';
      if (discoverTab === 'movies') url = `/api/hub/discover/movies?shelf=${shelves.movies}&page=${pageNum}${fParams}${qParam}`;
      else if (discoverTab === 'tv') url = `/api/hub/discover/tv?shelf=${shelves.tv}&page=${pageNum}${fParams}${qParam}`;
      else if (discoverTab === 'audiobooks') url = `/api/hub/discover/books?mode=audiobook&shelf=${shelves.audiobooks}&sort=${bookSort}&page=${pageNum}${qParam}`;
      else if (discoverTab === 'books') url = `/api/hub/discover/books?mode=book&shelf=${shelves.books}&sort=${bookSort}&page=${pageNum}${qParam}`;
      else if (discoverTab === 'music') url = `/api/hub/discover/music?shelf=${shelves.music}&page=${pageNum}${qParam}`;
      else if (discoverTab === 'games') url = `/api/hub/discover/games?shelf=${shelves.games}&page=${pageNum}${qParam}`;
      try {
        const d = await apiFetch<{ items: DiscoverItem[]; page?: number; totalPages?: number }>(url);
        if (discoverReqIdRef.current !== reqId) return;
        setDiscoverItems((prev) => {
          if (!append) return d.items || [];
          const seen = new Set(prev.map((x) => `${x.id}|${x.title}`));
          const extra = (d.items || []).filter((x) => !seen.has(`${x.id}|${x.title}`));
          return [...prev, ...extra];
        });
        setDiscoverPage(d.page ?? pageNum);
        setDiscoverTotalPages(d.totalPages ?? 1);
      } catch {
        if (discoverReqIdRef.current !== reqId) return;
        if (!append) setDiscoverItems([]);
      } finally {
        if (discoverReqIdRef.current === reqId) {
          setDiscoverLoading(false);
          loadingMoreRef.current = false;
        }
      }
    },
    [discoverTab, shelves, discoverQuery, providerFilter, recencyFilter, sortFilter, minRatingFilter, bookSort, activeCuratedId]
  );

  useEffect(() => {
    if (nav === 'discover') fetchDiscover(1, false);
  }, [nav, fetchDiscover]);

  // True Infinite Scroll in Discover via IntersectionObserver!
  useEffect(() => {
    if (nav !== 'discover' || discoverPage >= discoverTotalPages) return;
    const node = infiniteSentinelRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !discoverLoading && !loadingMoreRef.current && discoverPage < discoverTotalPages) {
          loadingMoreRef.current = true;
          fetchDiscover(discoverPage + 1, true);
        }
      },
      { root: mainScrollRef.current, rootMargin: '480px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [nav, discoverPage, discoverTotalPages, discoverLoading, fetchDiscover]);

  useEffect(() => {
    window.__mediahubAndroidBack = () => {
      if (activeTrailer) {
        setActiveTrailer(null);
        return true;
      }
      if (activeRom) {
        setActiveRom(null);
        return true;
      }
      if (activeReader) {
        setActiveReader(null);
        return true;
      }
      if (showOmni) {
        setShowOmni(false);
        return true;
      }
      if (modalTarget) {
        setModalTarget(null);
        return true;
      }
      if (nav !== 'home') {
        setNav('home');
        return true;
      }
      return false;
    };
    return () => {
      delete window.__mediahubAndroidBack;
    };
  }, [activeTrailer, activeRom, activeReader, showOmni, modalTarget, nav]);

  useEffect(() => {
    if (nav === 'library') loadLibrary(libraryTab);
  }, [nav, libraryTab, loadLibrary]);

  const handleRescan = async () => {
    setLibraryScanning(true);
    try {
      const r = await apiFetch<{ scanned: number; addedOrUpdated: number }>('/api/hub/library/scan', { method: 'POST' });
      showToast(`Library synced: ${r.scanned} items indexed`);
      loadHome();
      loadLibrary(libraryTab);
    } finally {
      setLibraryScanning(false);
    }
  };

  const handleTrashItem = async (itemPath: string, name: string) => {
    try {
      await apiFetch('/api/hub/storage/item', { method: 'DELETE', body: JSON.stringify({ path: itemPath }) });
      showToast(`Moved "${name}" to ${getPlatformInfo().trashLabel}`);
      loadStorage();
      loadHome();
      if (nav === 'library') loadLibrary(libraryTab);
    } catch (err: any) {
      showToast(err.message || 'Trash action failed');
    }
  };

  const handleMarkWatchedQuick = async (e: React.MouseEvent, item: LocalMediaItem) => {
    e.stopPropagation();
    if (markingWatchedId) return;
    setMarkingWatchedId(item.id);
    try {
      await apiFetch('/api/hub/library/watched', {
        method: 'POST',
        body: JSON.stringify({ itemId: item.id, watched: true }),
      });
      showToast(`Marked "${item.title}" watched`);
      await loadHome();
      if (nav === 'library') loadLibrary(libraryTab);
    } catch (err: any) {
      showToast(err.message || 'Could not update watched state');
    } finally {
      setMarkingWatchedId(null);
    }
  };

  const plat = getPlatformInfo();
  const freeGb = storage ? storage.availBytes / 1024 ** 3 : null;
  const freeBadgeColor =
    freeGb == null
      ? 'text-zinc-300 bg-white/5 border-white/10'
      : freeGb < 12
      ? 'text-rose-300 bg-rose-500/15 border-rose-500/30'
      : freeGb < 25
      ? 'text-amber-300 bg-amber-500/15 border-amber-500/30'
      : 'text-emerald-300 bg-emerald-500/10 border-emerald-500/20';

  const activeShelfList =
    discoverTab === 'movies'
      ? { key: 'movies', list: MOVIE_SHELVES, leadCount: 2, accent: 'indigo' }
      : discoverTab === 'tv'
      ? { key: 'tv', list: TV_SHELVES, leadCount: 2, accent: 'indigo' }
      : discoverTab === 'audiobooks'
      ? { key: 'audiobooks', list: AUDIOBOOK_SHELVES, leadCount: 1, accent: 'emerald' }
      : discoverTab === 'books'
      ? { key: 'books', list: EBOOK_SHELVES, leadCount: 2, accent: 'indigo' }
      : discoverTab === 'music'
      ? { key: 'music', list: MUSIC_SHELVES, leadCount: 1, accent: 'fuchsia' }
      : discoverTab === 'games'
      ? { key: 'games', list: GAME_SHELVES, leadCount: 2, accent: 'amber' }
      : null;

  const tabCuratedLists = curatedPlaylists.filter((pl) => matchesCuratedTab(pl, discoverTab));
  const activeCuratedSummary = activeCuratedId
    ? curatedPlaylists.find((p) => p.id === activeCuratedId) ?? null
    : null;
  const activeOpenShelves = activeShelfList ? OPEN_SHELVES[activeShelfList.key] ?? [] : [];
  const activeOpenShelfObj = activeShelfList
    ? activeOpenShelves.find((o) => !activeCuratedId && !discoverQuery && shelves[activeShelfList.key] === o.id) ?? null
    : null;

  const STREAMING_CHANNELS = [
    { id: 'netflix', label: 'Netflix', accent: 'from-red-600/35 to-red-900/20 border-red-500/45 text-red-100' },
    { id: 'max', label: 'HBO Max', accent: 'from-indigo-600/35 to-violet-900/20 border-indigo-400/45 text-indigo-100' },
    { id: 'apple', label: 'Apple TV+', accent: 'from-zinc-500/35 to-zinc-800/25 border-zinc-300/45 text-white' },
    { id: 'disney', label: 'Disney+', accent: 'from-sky-500/35 to-blue-900/20 border-sky-400/45 text-sky-100' },
    { id: 'prime', label: 'Prime Video', accent: 'from-cyan-500/35 to-blue-900/20 border-cyan-400/45 text-cyan-100' },
    { id: 'hulu', label: 'Hulu', accent: 'from-emerald-500/35 to-emerald-900/20 border-emerald-400/45 text-emerald-100' },
    { id: 'paramount', label: 'Paramount+', accent: 'from-blue-600/35 to-blue-950/25 border-blue-400/45 text-blue-100' },
    { id: 'crunchyroll', label: 'Crunchyroll', accent: 'from-orange-500/35 to-amber-900/20 border-orange-400/45 text-orange-100' },
    { id: 'mubi', label: 'MUBI', accent: 'from-fuchsia-600/30 to-slate-900/20 border-fuchsia-400/45 text-fuchsia-100' },
    { id: 'criterion', label: 'Criterion', accent: 'from-amber-500/30 to-stone-900/20 border-amber-400/45 text-amber-100' },
  ];

  return (
    <div className="h-screen w-screen flex flex-col bg-[#080a0f] text-zinc-100 select-none overflow-hidden">
      {/* Sleek Compact 48px Top Header with Tight 4-Tab Unified Navigation */}
      <header className="h-12 shrink-0 border-b border-white/[0.08] bg-[#0b0e16]/95 backdrop-blur-xl px-4 lg:px-6 flex items-center justify-between gap-3 z-30">
        {/* Left: Compact Brand + 4-Tab Navigation (Home · Discover · Library · Downloads) */}
        <div className="flex items-center gap-3.5 min-w-0">
          <button
            onClick={() => {
              setNav('home');
              loadHome();
            }}
            className="flex items-center gap-2 shrink-0 cursor-pointer group"
            title={`MediaHub · Direct ${plat.playerName} · Transmission · Antigravity Neon XHigh`}
          >
            <div className="w-7 h-7 rounded-lg bg-gradient-to-br from-indigo-500 via-violet-500 to-cyan-400 flex items-center justify-center shadow-md shadow-indigo-500/25 group-hover:scale-105 transition">
              <Play className="w-3.5 h-3.5 text-white fill-white ml-0.5" />
            </div>
            <span className="text-sm font-extrabold tracking-tight text-white">MediaHub</span>
          </button>

          <nav className="hidden md:flex items-center gap-0.5 bg-white/[0.035] p-0.5 rounded-xl border border-white/[0.06]">
            {(
              [
                { id: 'home', label: 'Home', icon: Home },
                { id: 'discover', label: 'Discover', icon: Compass },
                { id: 'library', label: 'Library', icon: Library },
                { id: 'downloads', label: 'Downloads', icon: Download, badge: downloads?.activeCount || 0 },
              ] as Array<{ id: NavSection; label: string; icon: any; badge?: number }>
            ).map(({ id, label, icon: Icon, badge }, idx) => {
              const active = nav === id;
              return (
                <button
                  key={id}
                  onClick={() => {
                    setNav(id);
                    if (id === 'home') loadHome();
                    if (id === 'downloads') {
                      loadDownloads();
                      loadStorage();
                      loadTrackers();
                      loadStatus();
                    }
                  }}
                  title={`${label} (${formatShortcut(String(idx + 1))})`}
                  className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    active
                      ? 'bg-indigo-500/25 text-white border border-indigo-400/35 shadow-sm'
                      : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.05] border border-transparent'
                  }`}
                >
                  <Icon className={`w-3.5 h-3.5 ${active ? 'text-indigo-300' : 'text-zinc-400'}`} />
                  <span>{label}</span>
                  {badge ? (
                    <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-indigo-500 text-white">{badge}</span>
                  ) : null}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Right: Android Mesh Pill + Omni-Search + Clickable Telemetry Pills (Queue · Trackers · SSD) */}
        <div className="flex items-center gap-1.5 shrink-0">
          {onAndroidShell && (
            <button
              onClick={() => openAndroidMeshSettings()}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[10px] font-semibold transition cursor-pointer ${
                androidMesh?.activeRole === 'primary'
                  ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-200'
                  : androidMesh?.activeRole === 'failover'
                  ? 'bg-amber-500/15 border-amber-400/35 text-amber-200'
                  : 'bg-rose-500/15 border-rose-400/35 text-rose-200'
              }`}
              title="MediaHub Mesh Routing (Primary Hub -> Failover)"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  androidMesh?.activeRole === 'primary'
                    ? 'bg-emerald-400'
                    : androidMesh?.activeRole === 'failover'
                    ? 'bg-amber-400'
                    : 'bg-rose-400'
                }`}
              />
              <span className="max-w-28 truncate">
                {androidMesh
                  ? androidMesh.failoverActive
                    ? `${androidMesh.activeLabel} (Failover)`
                    : androidMesh.activeLabel
                  : 'Mesh'}
              </span>
            </button>
          )}

          <button
            onClick={() => setShowOmni(true)}
            className="w-9 sm:w-44 lg:w-60 xl:w-72 flex items-center justify-center sm:justify-between px-2 sm:px-2.5 py-1.5 sm:py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 text-[11px] text-zinc-400 transition cursor-pointer"
          >
            <span className="flex items-center gap-1.5 truncate">
              <Search className="w-3.5 h-3.5 text-zinc-300 sm:text-zinc-400 shrink-0" />
              <span className="hidden sm:inline truncate">Search all media...</span>
            </span>
            {!onAndroidShell && (
              <kbd className="hidden sm:inline px-1 py-0.2 rounded bg-white/10 text-[9px] text-zinc-300 font-mono shrink-0">{formatShortcut('K')}</kbd>
            )}
          </button>

          <button
            onClick={() => {
              setNav('downloads');
              setDownloadsSubTab('queue');
              loadDownloads();
            }}
            className="hidden md:flex items-center gap-1 px-2 py-1 rounded-full bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 text-[10px] text-zinc-300 transition cursor-pointer"
            title="Active Transmission Downloads"
          >
            <Activity className="w-3 h-3 text-cyan-400" />
            <span className="tabular-nums">↓ {formatBytes(downloads?.downloadSpeed || 0)}/s</span>
          </button>

          <button
            onClick={() => {
              setNav('downloads');
              setDownloadsSubTab('trackers');
              loadTrackers();
            }}
            className="hidden lg:flex items-center gap-1 px-2 py-1 rounded-full bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 text-[10px] text-emerald-300 transition cursor-pointer"
            title="Live Indexers & Tracker Freshness"
          >
            <Radio className="w-3 h-3 text-emerald-400" />
            <span className="tabular-nums">{trackers?.prowlarr.healthy ?? stackStatus?.prowlarr.indexers ?? 59} src</span>
          </button>

          {stackStatus?.peerMesh && stackStatus.peerMesh.peers.length > 0 && (() => {
            const onlinePeers = stackStatus.peerMesh.peers.filter((p) => p.online);
            const primaryPeer = onlinePeers[0] ?? stackStatus.peerMesh.peers[0];
            return (
              <button
                onClick={() => {
                  setNav('downloads');
                  setDownloadsSubTab('storage');
                  loadStorage();
                }}
                className={`hidden xl:flex items-center gap-1 px-2 py-1 rounded-full border text-[10px] font-medium transition cursor-pointer ${
                  onlinePeers.length > 0
                    ? 'bg-cyan-500/15 hover:bg-cyan-500/25 border-cyan-400/35 text-cyan-200'
                    : 'bg-white/[0.04] hover:bg-white/[0.08] border-white/10 text-zinc-400'
                }`}
                title={
                  onlinePeers.length > 0
                    ? `Peer Mesh Online: ${primaryPeer.label} (${primaryPeer.itemCount} titles ready to stream)`
                    : `Peer Mesh: ${primaryPeer.label} offline`
                }
              >
                <Wifi className="w-3 h-3" />
                <span className="truncate max-w-24">
                  {onlinePeers.length > 0 ? primaryPeer.label : 'Mesh Standby'}
                </span>
              </button>
            );
          })()}

          <button
            onClick={() => {
              setNav('downloads');
              setDownloadsSubTab('storage');
              loadStorage();
            }}
            className={`hidden md:flex items-center gap-1 px-2 py-1 rounded-full border text-[10px] font-medium transition cursor-pointer ${freeBadgeColor}`}
            title="Organizer & Internal SSD Free Space"
          >
            <HardDrive className="w-3 h-3" />
            <span className="tabular-nums">{storage ? `${formatBytes(storage.availBytes)}` : '...'}</span>
          </button>
        </div>
      </header>

      {/* Full-Width Main Scroll Area */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden">
        <main ref={mainScrollRef} className="flex-1 overflow-y-auto px-5 lg:px-8 py-5">
          {/* ==================== HOME (UP NEXT FIRST · STREAMLINED) ==================== */}
          {nav === 'home' && (
            <div className="space-y-7 max-w-[1680px] mx-auto pb-8">
              {/* Up Next & Continue Watching Row (Always First on Home!) */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <Play className="w-4 h-4 text-emerald-400 fill-emerald-400" /> Up Next &amp; Continue Watching
                  </h2>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        if (conciergeOpen && concierge) {
                          setConciergeOpen(false);
                        } else {
                          setConciergeOpen(true);
                          if (!concierge && !conciergeLoading) {
                            loadConcierge({ generate: true, force: false });
                          }
                        }
                      }}
                      disabled={conciergeLoading}
                      className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                        conciergeOpen
                          ? 'bg-violet-500/25 border-violet-400/45 text-violet-100'
                          : 'bg-violet-500/15 hover:bg-violet-500/25 border-violet-400/35 text-violet-200'
                      }`}
                    >
                      {conciergeLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                      {conciergeLoading
                        ? 'Curating...'
                        : conciergeOpen && concierge
                        ? 'Hide Neon XHigh Picks'
                        : 'Curate with Neon XHigh'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setNav('library');
                        setLibraryTab('history');
                        loadHistory();
                      }}
                      className="text-xs text-indigo-400 hover:text-indigo-300 font-medium cursor-pointer"
                    >
                      Watch History →
                    </button>
                  </div>
                </div>

                {home && home.continueWatching.length > 0 ? (
                  <div className="flex gap-4 overflow-x-auto no-scrollbar pb-1">
                    {home.continueWatching.map((it) => {
                      const upNextBadge = it.extra?.upNextBadge;
                      const pct =
                        it.extra?.watchedCount && it.extra?.totalCount
                          ? Math.round((it.extra.watchedCount / it.extra.totalCount) * 100)
                          : it.progressPct;
                      const isMarking = markingWatchedId === it.id;
                      return (
                        <div
                          key={it.id}
                          onClick={() => {
                            playInExternalPlayer({
                              itemId: it.id,
                              filePath: it.filePath,
                              subtitles: it.subtitleUrls,
                              title: it.extra?.showTitle
                                ? `${it.extra.showTitle} ${upNextBadge?.replace('Up Next · ', '') || ''} · ${it.title}`
                                : it.title,
                              resumeSec: it.positionSec,
                            });
                            showToast(
                              it.isRemote && it.sourceLabel
                                ? `Streaming "${it.title}" from ${it.sourceLabel} in ${plat.playerName}`
                                : `Playing "${it.title}" in ${plat.playerName}`
                            );
                          }}
                          className="w-72 shrink-0 group rounded-2xl overflow-hidden bg-[#101420] border border-white/10 hover:border-emerald-400/50 cursor-pointer transition"
                        >
                          <div className="aspect-video relative bg-black/50 overflow-hidden">
                            {(it.backdrop || it.poster) && (
                              <img
                                src={resolveImgSrc(it.backdrop || it.poster) || ''}
                                alt={it.title}
                                className="w-full h-full object-cover group-hover:scale-105 transition"
                              />
                            )}
                            {upNextBadge && (
                              <span className="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-indigo-500/90 text-white text-[10px] font-bold shadow">
                                {upNextBadge}
                              </span>
                            )}
                            <button
                              type="button"
                              disabled={isMarking}
                              onClick={(e) => handleMarkWatchedQuick(e, it)}
                              title="Mark Watched"
                              className="absolute top-2 right-2 z-10 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-black/75 hover:bg-emerald-500 text-zinc-100 hover:text-black border border-white/15 text-[10px] font-bold opacity-85 sm:opacity-0 group-hover:opacity-100 focus:opacity-100 transition cursor-pointer backdrop-blur-sm"
                            >
                              {isMarking ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                              Watched
                            </button>
                            <div className="absolute inset-0 bg-black/25 group-hover:bg-black/10 flex items-center justify-center transition pointer-events-none">
                              <div className="w-10 h-10 rounded-full bg-white/95 text-black flex items-center justify-center shadow-lg">
                                <Play className="w-4 h-4 fill-current ml-0.5" />
                              </div>
                            </div>
                            <div className="absolute bottom-0 inset-x-0 h-1.5 bg-black/70">
                              <div className="h-full bg-emerald-400" style={{ width: `${pct}%` }} />
                            </div>
                          </div>
                          <div className="p-3">
                            <div className="text-xs font-bold text-white truncate">
                              {it.extra?.showTitle ? `${it.extra.showTitle} — ${it.title}` : it.title}
                            </div>
                            <div className="text-[11px] text-zinc-400 mt-0.5 truncate">
                              {upNextBadge
                                ? `${it.subtitle} · Play in ${plat.playerName}`
                                : `${formatDuration(it.positionSec)} / ${formatDuration(it.durationSec)} · Resume in ${plat.playerName}`}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="px-4 py-5 rounded-2xl bg-[#101420] border border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
                    <div className="text-xs text-zinc-400">
                      You’re all caught up — start any title from your library or Discover and it will track right here.
                    </div>
                    <button
                      type="button"
                      onClick={() => setNav('library')}
                      className="text-xs text-indigo-400 hover:text-indigo-300 font-semibold cursor-pointer"
                    >
                      Open Library →
                    </button>
                  </div>
                )}
              </section>

              {/* Collapsible Antigravity Neon XHigh Curated Picks Drawer (only shown when requested) */}
              {conciergeOpen && (conciergeLoading || concierge) && (
                <section className="rounded-2xl p-4 bg-gradient-to-br from-violet-950/30 via-[#0f1320] to-cyan-950/20 border border-violet-400/25 space-y-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Sparkles className="w-4 h-4 text-violet-300 shrink-0" />
                      <span className="text-xs font-bold text-white truncate">
                        {concierge ? concierge.greeting : 'Neon XHigh Curated Picks'}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-violet-500/20 border border-violet-400/35 text-[10px] font-mono text-violet-200 shrink-0">
                        {concierge?.model || 'gemini-4-neon-xhigh'}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => loadConcierge({ generate: true, force: true })}
                        disabled={conciergeLoading}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-violet-500/20 hover:bg-violet-500/35 border border-violet-400/35 text-[11px] font-semibold text-violet-100 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${conciergeLoading ? 'animate-spin' : ''}`} />
                        Refresh
                      </button>
                      <button
                        type="button"
                        onClick={() => setConciergeOpen(false)}
                        className="p-1 rounded-lg bg-white/[0.06] hover:bg-white/15 text-zinc-400 hover:text-white cursor-pointer"
                        title="Collapse picks"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {conciergeLoading && !concierge && (
                    <div className="py-6 flex items-center justify-center gap-2 text-xs text-violet-200">
                      <Loader2 className="w-4 h-4 animate-spin text-cyan-300" />
                      Curating tonight’s picks with Gemini 4 Neon (XHigh)...
                    </div>
                  )}

                  {concierge && (
                    <>
                      {concierge.summary && <p className="text-[11px] text-zinc-300">{concierge.summary}</p>}
                      {concierge.tasteProfile.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {concierge.tasteProfile.map((tag, idx) => (
                            <span key={idx} className="px-2.5 py-0.5 rounded-full bg-white/[0.06] border border-white/10 text-[10px] font-medium text-cyan-200">
                              {tag}
                            </span>
                          ))}
                          {concierge.actionNotes.map((n, idx) => (
                            <span key={`n-${idx}`} className="px-2.5 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-400/25 text-[10px] text-emerald-200">
                              • {n}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                        {concierge.picks.map((pick, idx) => (
                          <div
                            key={idx}
                            onClick={() =>
                              setModalTarget({
                                kind: 'discover',
                                item: {
                                  id: `${pick.mediaType}-${pick.tmdbId}`,
                                  tmdbId: pick.tmdbId,
                                  mediaType: pick.mediaType,
                                  title: pick.title,
                                  year: pick.year,
                                  poster: pick.poster,
                                  backdrop: pick.backdrop,
                                  rating: pick.rating,
                                  overview: pick.reason,
                                },
                              })
                            }
                            className="flex gap-3 p-2.5 rounded-2xl bg-black/30 hover:bg-white/[0.07] border border-white/10 hover:border-violet-400/45 transition cursor-pointer group"
                          >
                            {pick.poster && (
                              <img src={pick.poster} alt={pick.title} className="w-14 h-21 rounded-xl object-cover shrink-0 shadow" />
                            )}
                            <div className="min-w-0 flex-1 flex flex-col justify-between">
                              <div>
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-xs font-bold text-white truncate">{pick.title}</span>
                                  <span className="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold shrink-0">
                                    {pick.matchScore}% match
                                  </span>
                                </div>
                                <div className="text-[10px] text-violet-300 mt-0.5">
                                  {[pick.provider, pick.year, pick.mediaType === 'tv' ? 'Series' : 'Film'].filter(Boolean).join(' · ')}
                                </div>
                                <p className="text-[11px] text-zinc-300 line-clamp-2 mt-1 leading-snug">{pick.reason}</p>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </section>
              )}

              {/* On-Open Autonomous Scout Strip (New Episodes, 720p->1080p/4K Upgrades & SSD Steward!) */}
              {scoutAlerts.length > 0 && (
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                      <Radio className="w-3.5 h-3.5 text-cyan-400" /> Antigravity On-Open Scout ({scoutAlerts.length})
                    </h2>
                    <button
                      onClick={async () => {
                        const sc = await apiFetch<{ alerts: ScoutAlert[]; calendar: CalendarEntry[] }>('/api/hub/scout', { method: 'POST' }).catch(() => null);
                        if (sc) {
                          setScoutAlerts(sc.alerts || []);
                          setCalendarItems(sc.calendar || []);
                          showToast('Scout refreshed against TMDB & Prowlarr indexers');
                        }
                      }}
                      className="text-[11px] text-zinc-400 hover:text-white cursor-pointer"
                    >
                      Re-scan →
                    </button>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {scoutAlerts.slice(0, 6).map((al) => (
                      <div
                        key={al.id}
                        className="flex items-center justify-between gap-3 p-3 rounded-2xl bg-[#101420] border border-white/10 hover:border-cyan-400/40 transition"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          {al.poster && (
                            <img src={resolveImgSrc(al.poster) || al.poster} alt={al.title} className="w-10 h-14 rounded-lg object-cover shrink-0" />
                          )}
                          <div className="min-w-0">
                            <span
                              className={`inline-block px-1.5 py-0.2 rounded text-[9px] font-black uppercase tracking-wider mb-0.5 ${
                                al.kind === 'new_episode'
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : al.kind === 'quality_upgrade'
                                  ? 'bg-cyan-500/20 text-cyan-200'
                                  : 'bg-amber-500/20 text-amber-200'
                              }`}
                            >
                              {al.badge}
                            </span>
                            <div className="text-xs font-bold text-white truncate">{al.title}</div>
                            <div className="text-[10px] text-zinc-400 truncate">{al.subtitle}</div>
                          </div>
                        </div>
                        <button
                          disabled={scoutBusyId === al.id}
                          onClick={async () => {
                            if (al.kind === 'ssd_archive') {
                              if (al.itemId) {
                                const d = await apiFetch<{ item: LocalMediaItem }>(`/api/hub/library/item/${encodeURIComponent(al.itemId)}`).catch(() => null);
                                if (d?.item) {
                                  setModalTarget({ kind: 'local', item: d.item });
                                  return;
                                }
                              }
                              setNav('downloads');
                              setDownloadsSubTab('storage');
                              loadStorage();
                              return;
                            }
                            if (al.query) {
                              setScoutBusyId(al.id);
                              try {
                                const r = await apiFetch<{ message: string }>('/api/hub/download/smart', {
                                  method: 'POST',
                                  body: JSON.stringify({ mediaType: al.mediaType || 'movie', title: al.title, query: al.query }),
                                });
                                showToast(r.message);
                                loadDownloads();
                              } catch (e: any) {
                                showToast(e.message || 'Could not queue download');
                              } finally {
                                setScoutBusyId(null);
                              }
                            }
                          }}
                          className="shrink-0 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-indigo-500 text-white text-[11px] font-bold transition cursor-pointer"
                        >
                          {scoutBusyId === al.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : al.actionLabel}
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* My Local Library Row (Movies & TV immediately playable right below Up Next!) */}
              {home && home.myLibrary.length > 0 && (() => {
                const homeReadyLib = home.myLibrary.filter((v) => !isLibraryItemWatched(v) && !v.filesRemoved);
                const homeShownLib = homeReadyLib.length > 0 ? homeReadyLib : home.myLibrary;
                return (
                  <section className="space-y-3">
                    <div className="flex items-center justify-between">
                      <h2 className="text-sm font-bold text-white flex items-center gap-2">
                        <Film className="w-4 h-4 text-emerald-400" /> In Your Library ({homeShownLib.length})
                      </h2>
                      <button
                        onClick={() => {
                          setNav('library');
                          setLibraryTab('video');
                        }}
                        className="text-xs text-indigo-400 hover:text-indigo-300 font-medium cursor-pointer"
                      >
                        Open Library →
                      </button>
                    </div>
                    <div className="flex gap-4 overflow-x-auto no-scrollbar pb-1">
                      {homeShownLib.map((v) => (
                        <div
                          key={v.id}
                          onClick={() => setModalTarget({ kind: 'local', item: v })}
                          className="w-40 shrink-0 group rounded-2xl overflow-hidden bg-[#101420] border border-white/[0.08] hover:border-emerald-400/50 cursor-pointer transition"
                        >
                          <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                            {v.poster ? (
                              <img src={resolveImgSrc(v.poster) || ''} alt={v.title} className="w-full h-full object-cover group-hover:scale-105 transition duration-300" />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center text-xs text-zinc-500 p-3 text-center">{v.title}</div>
                            )}
                            <div className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-bold text-emerald-300">
                              {v.watchStats && v.watchStats.watchedEpisodes > 0
                                ? `${v.watchStats.watchedEpisodes}/${v.watchStats.totalEpisodes} watched`
                                : v.filesRemoved
                                ? v.completed
                                  ? '✓ WATCHED'
                                  : 'CLEARED'
                                : v.videoRes || (v.category === 'tv_show' ? 'TV' : 'HD')}
                            </div>
                            {v.filesRemoved ? (
                              <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/80 border border-white/15 text-[9px] font-bold text-zinc-300">
                                CLEARED
                              </span>
                            ) : v.isRemote && v.sourceLabel ? (
                              <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-cyan-400/90 text-[9px] font-bold text-black shadow inline-flex items-center gap-0.5">
                                <Wifi className="w-2.5 h-2.5" /> {v.sourceLabel}
                              </span>
                            ) : v.completed ? (
                              <CheckCircle2 className="w-4 h-4 text-emerald-400 absolute top-2 right-2 drop-shadow" />
                            ) : null}
                            {((v.watchStats && v.watchStats.watchedEpisodes > 0 && v.watchStats.totalEpisodes > 0) || (v.progressPct > 0 && !v.completed)) && (
                              <div className="absolute bottom-0 inset-x-0 h-1.5 bg-black/75">
                                <div
                                  className="h-full bg-emerald-400"
                                  style={{
                                    width: `${
                                      v.watchStats && v.watchStats.totalEpisodes > 0
                                        ? Math.round((v.watchStats.watchedEpisodes / v.watchStats.totalEpisodes) * 100)
                                        : v.progressPct
                                    }%`,
                                  }}
                                />
                              </div>
                            )}
                          </div>
                          <div className="p-2.5">
                            <div className="text-xs font-semibold text-white truncate">{v.title}</div>
                            <div className="text-[11px] text-zinc-400 flex items-center justify-between mt-0.5">
                              <span>{v.year || 'Local'}</span>
                              {v.rating && (
                                <span className="inline-flex items-center gap-0.5 text-amber-300">
                                  <Star className="w-2.5 h-2.5 fill-amber-300" /> {v.rating}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                );
              })()}

              {/* Watchlist Row */}
              {home && home.watchlist.length > 0 && (
                <section className="space-y-3">
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <Bookmark className="w-4 h-4 text-indigo-400 fill-indigo-400" /> Your Watchlist
                  </h2>
                  <div className="flex gap-4 overflow-x-auto no-scrollbar pb-1">
                    {home.watchlist.map((w: any) => (
                      <div
                        key={w.key}
                        onClick={async () => {
                          if (w.discoverItem) {
                            setModalTarget({ kind: 'discover', item: w.discoverItem });
                          } else if (w.localItemId) {
                            const found = home.myLibrary.find((x) => x.id === w.localItemId);
                            if (found) {
                              setModalTarget({ kind: 'local', item: found });
                            } else {
                              const d = await apiFetch<{ item: LocalMediaItem }>(`/api/hub/library/item/${encodeURIComponent(w.localItemId)}`).catch(() => null);
                              if (d?.item) setModalTarget({ kind: 'local', item: d.item });
                            }
                          }
                        }}
                        className="w-36 shrink-0 group rounded-2xl overflow-hidden bg-[#101420] border border-white/[0.08] hover:border-indigo-400/50 cursor-pointer transition"
                      >
                        <div className="aspect-[2/3] bg-white/5 overflow-hidden">
                          {w.poster && <img src={resolveImgSrc(w.poster) || w.poster} alt={w.title} className="w-full h-full object-cover group-hover:scale-105 transition" />}
                        </div>
                        <div className="p-2">
                          <div className="text-xs font-semibold text-white truncate">{w.title}</div>
                          <div className="text-[10px] text-zinc-400">{w.year}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Apple TV+ / Google TV Streaming Channels Hub (Popular on Netflix / HBO Max / Apple TV+ / Disney+ ...) */}
                <section className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
                      {STREAMING_CHANNELS.map((ch) => {
                        const active = activeChannel === ch.id;
                        return (
                          <button
                            key={ch.id}
                            onClick={() => loadChannel(ch.id)}
                            className={`shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold border bg-gradient-to-r transition cursor-pointer ${
                              active
                                ? `${ch.accent} shadow-md`
                                : 'from-white/[0.04] to-white/[0.02] border-white/10 text-zinc-400 hover:text-white hover:border-white/20'
                            }`}
                          >
                            {ch.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() => setChannelTop10Mode((v) => !v)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                          channelTop10Mode
                            ? 'bg-rose-500/20 border-rose-400/40 text-rose-200'
                            : 'bg-white/[0.04] border-white/10 text-zinc-400 hover:text-white'
                        }`}
                        title="Toggle Netflix-style Numbered Top 10 Rail"
                      >
                        <Flame className="w-3 h-3" /> Top 10
                      </button>
                      <button
                        onClick={() => {
                          setDiscoverTab('movies');
                          setProviderFilter(activeChannel);
                          setNav('discover');
                        }}
                        className="text-xs text-indigo-400 hover:text-indigo-300 font-medium cursor-pointer"
                      >
                        All on {STREAMING_CHANNELS.find((c) => c.id === activeChannel)?.label} →
                      </button>
                    </div>
                  </div>

                  {channelLoading ? (
                    <div className="py-10 flex items-center justify-center gap-2 text-xs text-zinc-400">
                      <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading channel...
                    </div>
                  ) : (
                    <div className="flex gap-4 overflow-x-auto no-scrollbar pb-1">
                      {(channelTop10Mode ? channelItems.slice(0, 10) : channelItems).map((item, idx) => (
                        <div
                          key={`ch-${activeChannel}-${item.id}`}
                          onClick={() => setModalTarget({ kind: 'discover', item })}
                          className={`${channelTop10Mode ? 'w-44 pl-6 relative' : 'w-38'} shrink-0 group cursor-pointer transition`}
                        >
                          {channelTop10Mode && (
                            <span
                              className="absolute left-0 bottom-8 text-[68px] font-black leading-none select-none pointer-events-none text-white/[0.14] group-hover:text-indigo-400/40 transition z-0"
                              style={{ WebkitTextStroke: '1.5px rgba(255,255,255,0.28)' }}
                            >
                              {idx + 1}
                            </span>
                          )}
                          <div className="relative z-10 rounded-2xl overflow-hidden bg-[#101420] border border-white/[0.08] group-hover:border-indigo-400/50 transition">
                            <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                              {item.poster && (
                                <img src={item.poster} alt={item.title} loading="lazy" className="w-full h-full object-cover group-hover:scale-105 transition duration-300" />
                              )}
                              {item.localItemId && !item.filesRemoved && (
                                <span
                                  className={`absolute top-2 left-2 px-1.5 py-0.5 rounded text-[9px] font-bold text-black shadow ${
                                    item.isRemote ? 'bg-cyan-400' : 'bg-emerald-400'
                                  }`}
                                >
                                  {item.isRemote && item.sourceLabel ? `ON ${item.sourceLabel.toUpperCase()}` : 'IN LIBRARY'}
                                </span>
                              )}
                              {item.filesRemoved && item.watched && (
                                <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-emerald-500/90 text-[9px] font-bold text-black shadow">
                                  ✓ WATCHED
                                </span>
                              )}
                              {item.rating && (
                                <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-semibold text-amber-300 flex items-center gap-0.5">
                                  <Star className="w-2.5 h-2.5 fill-amber-300" /> {item.rating}
                                </div>
                              )}
                              {item.tmdbId && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openQuickTrailer(item.mediaType === 'tv' ? 'tv' : 'movie', item.tmdbId, item.title);
                                  }}
                                  className="absolute bottom-2 right-2 opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-black/80 hover:bg-rose-500 text-white text-[10px] font-bold backdrop-blur transition cursor-pointer"
                                  title="Quick Trailer"
                                >
                                  <Play className="w-2.5 h-2.5 fill-current" /> Trailer
                                </button>
                              )}
                            </div>
                            <div className="p-2.5">
                              <div className="text-xs font-semibold text-white truncate">{item.title}</div>
                              <div className="text-[11px] text-zinc-400 truncate mt-0.5">{item.subtitle || item.year}</div>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Editorial Curated Collections (4K OLED HDR Reference · A24 Prestige · Cyberpunk · 8.0+ Modern Classics) */}
                {editorialRows.length > 0 && (() => {
                  const curEd = editorialRows.find((e) => e.id === activeEditorialId) ?? editorialRows[0];
                  return (
                    <section className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
                          {editorialRows.map((ed) => (
                            <button
                              key={ed.id}
                              onClick={() => setActiveEditorialId(ed.id)}
                              className={`shrink-0 px-3 py-1.5 rounded-xl text-xs font-bold border bg-gradient-to-r transition cursor-pointer ${
                                curEd.id === ed.id
                                  ? `${ed.accent} text-white shadow`
                                  : 'from-white/[0.03] to-transparent border-white/10 text-zinc-400 hover:text-white'
                              }`}
                            >
                              {ed.title}
                            </button>
                          ))}
                        </div>
                        <span className="text-[11px] text-zinc-400 hidden lg:inline">{curEd.subtitle}</span>
                      </div>
                      <div className="flex gap-4 overflow-x-auto no-scrollbar pb-1">
                        {curEd.items.map((item) => (
                          <div
                            key={`ed-${curEd.id}-${item.id}`}
                            onClick={() => setModalTarget({ kind: 'discover', item })}
                            className="w-38 shrink-0 group rounded-2xl overflow-hidden bg-[#101420] border border-white/[0.07] hover:border-cyan-400/50 cursor-pointer transition"
                          >
                            <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                              {item.poster && <img src={item.poster} alt={item.title} loading="lazy" className="w-full h-full object-cover group-hover:scale-105 transition duration-300" />}
                              {item.rating && (
                                <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-semibold text-amber-300 flex items-center gap-0.5">
                                  <Star className="w-2.5 h-2.5 fill-amber-300" /> {item.rating}
                                </div>
                              )}
                            </div>
                            <div className="p-2.5">
                              <div className="text-xs font-semibold text-white truncate">{item.title}</div>
                              <div className="text-[11px] text-zinc-400 truncate mt-0.5">{item.year}</div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  );
                })()}

                {/* Upcoming Release & Episode Calendar Strip */}
                {calendarItems.length > 0 && (
                  <section className="space-y-3">
                    <h2 className="text-sm font-bold text-white flex items-center gap-2">
                      <Calendar className="w-4 h-4 text-indigo-400" /> Upcoming Releases &amp; Episode Calendar
                    </h2>
                    <div className="flex gap-3 overflow-x-auto no-scrollbar pb-1">
                      {calendarItems.slice(0, 14).map((cal) => (
                        <div
                          key={cal.id}
                          onClick={() =>
                            setModalTarget({
                              kind: 'discover',
                              item: {
                                id: `${cal.mediaType}-${cal.tmdbId}`,
                                tmdbId: cal.tmdbId,
                                mediaType: cal.mediaType,
                                title: cal.title,
                                year: cal.date.slice(0, 4),
                                poster: cal.poster,
                              },
                            })
                          }
                          className="w-60 shrink-0 flex items-center gap-3 p-2.5 rounded-2xl bg-[#101420] border border-white/[0.08] hover:border-indigo-400/45 cursor-pointer transition"
                        >
                          {cal.poster && (
                            <img src={resolveImgSrc(cal.poster) || cal.poster} alt={cal.title} className="w-12 h-16 rounded-xl object-cover shrink-0" />
                          )}
                          <div className="min-w-0">
                            <span
                              className={`inline-block px-1.5 py-0.2 rounded text-[10px] font-bold mb-0.5 ${
                                cal.inLibrary ? 'bg-emerald-500/20 text-emerald-300' : 'bg-indigo-500/20 text-indigo-200'
                              }`}
                            >
                              {cal.date}
                            </span>
                            <div className="text-xs font-bold text-white truncate">{cal.title}</div>
                            <div className="text-[10px] text-zinc-400 truncate">{cal.subtitle}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* 6 Horizontal Jellyfin/Netflix Discovery Carousels Across ALL Media Types */}
                {(home?.rows ?? []).map((row) => (
                  <section key={row.id} className="space-y-3">
                    <div className="flex items-center justify-between">
                      <h2 className="text-sm font-bold text-white">{row.title}</h2>
                      <button
                        onClick={() => {
                          const tabMap: Record<string, DiscoverTab> = {
                            movie: 'movies',
                            tv: 'tv',
                            audiobook: 'audiobooks',
                            book: 'books',
                            music: 'music',
                            game: 'games',
                          };
                          setDiscoverTab(tabMap[row.mediaType] || 'movies');
                          setNav('discover');
                        }}
                        className="text-xs text-indigo-400 hover:text-indigo-300 font-medium cursor-pointer"
                      >
                        Explore All →
                      </button>
                    </div>
                    <div className="flex gap-4 overflow-x-auto no-scrollbar pb-1">
                      {row.items.map((item) => (
                        <div
                          key={item.id + item.title}
                          onClick={() => setModalTarget({ kind: 'discover', item })}
                          className={`${
                            row.aspect === 'square' ? 'w-40' : 'w-38'
                          } shrink-0 group rounded-2xl overflow-hidden bg-[#101420] border border-white/[0.07] hover:border-indigo-400/50 cursor-pointer transition`}
                        >
                          <div className={`${row.aspect === 'square' ? 'aspect-square' : 'aspect-[2/3]'} relative bg-white/5 overflow-hidden`}>
                            {item.poster ? (
                              <img
                                src={item.poster}
                                alt={item.title}
                                loading="lazy"
                                onError={(e) => {
                                  const el = e.currentTarget;
                                  if (item.backdrop && el.src !== item.backdrop) {
                                    el.src = item.backdrop;
                                  } else {
                                    el.style.display = 'none';
                                  }
                                }}
                                className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center p-3 text-center text-[11px] text-zinc-400">{item.title}</div>
                            )}
                            {item.localItemId && !item.filesRemoved && (
                              <span
                                className={`absolute top-2 left-2 px-1.5 py-0.5 rounded text-[9px] font-bold text-black shadow ${
                                  item.isRemote ? 'bg-cyan-400' : 'bg-emerald-400'
                                }`}
                              >
                                {item.isRemote && item.sourceLabel ? `ON ${item.sourceLabel.toUpperCase()}` : 'IN LIBRARY'}
                              </span>
                            )}
                            {item.filesRemoved && item.watched && (
                              <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-emerald-500/90 text-[9px] font-bold text-black shadow">
                                ✓ WATCHED
                              </span>
                            )}
                            {item.rating && (
                              <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-semibold text-amber-300 flex items-center gap-0.5">
                                <Star className="w-2.5 h-2.5 fill-amber-300" /> {item.rating}
                              </div>
                            )}
                            {(item.mediaType === 'movie' || item.mediaType === 'tv') && item.tmdbId && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openQuickTrailer(item.mediaType === 'tv' ? 'tv' : 'movie', item.tmdbId, item.title);
                                }}
                                className="absolute bottom-2 right-2 opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-black/80 hover:bg-rose-500 text-white text-[10px] font-bold backdrop-blur transition cursor-pointer"
                                title="Watch Trailer"
                              >
                                <Play className="w-2.5 h-2.5 fill-current" /> Trailer
                              </button>
                            )}
                          </div>
                          <div className="p-2.5">
                            <div className="text-xs font-semibold text-white truncate">{item.title}</div>
                            <div className="text-[11px] text-zinc-400 truncate mt-0.5">{item.subtitle || item.year}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}

            {/* ==================== DISCOVER ==================== */}
            {nav === 'discover' && (
              <div className="space-y-5 max-w-[1680px] mx-auto pb-8">
                {/* Category Tabs + Inline Category Search */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'movies', label: 'Movies', icon: Film },
                        { id: 'tv', label: 'TV Shows', icon: Tv },
                        { id: 'audiobooks', label: 'Audiobooks', icon: Headphones },
                        { id: 'books', label: 'eBooks', icon: BookOpen },
                        { id: 'music', label: 'Music', icon: Music },
                        { id: 'games', label: 'Games', icon: Gamepad2 },
                        { id: 'index', label: 'Torrent Index', icon: Database },
                      ] as Array<{ id: DiscoverTab; label: string; icon: any }>
                    ).map(({ id, label, icon: Icon }) => (
                      <button
                        key={id}
                        onClick={() => {
                          if (id !== discoverTab) {
                            setDiscoverItems([]);
                            setDiscoverPage(1);
                            setDiscoverTotalPages(1);
                          }
                          setShowCuratedMenu(false);
                          setShowOpenMenu(false);
                          setDiscoverTab(id);
                          setDiscoverSearch('');
                          setDiscoverQuery('');
                        }}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold transition cursor-pointer ${
                          discoverTab === id
                            ? 'bg-indigo-500 text-white shadow-md shadow-indigo-500/20'
                            : 'bg-white/[0.04] hover:bg-white/[0.08] text-zinc-300 border border-white/5'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {discoverTab !== 'lists' && discoverTab !== 'index' && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          setActiveCuratedByTab((prev) => ({ ...prev, [discoverTab]: null }));
                          setDiscoverQuery(discoverSearch.trim());
                        }}
                        className="relative w-56"
                      >
                        <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          value={discoverSearch}
                          onChange={(e) => setDiscoverSearch(e.target.value)}
                          placeholder={`Filter ${discoverTab}...`}
                          className="w-full pl-8 pr-12 py-1.5 rounded-xl bg-white/[0.05] border border-white/10 text-xs text-white placeholder:text-zinc-500 outline-none focus:border-indigo-400/60"
                        />
                        {discoverQuery && (
                          <button
                            type="button"
                            onClick={() => {
                              setDiscoverSearch('');
                              setDiscoverQuery('');
                            }}
                            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] text-zinc-400 hover:text-white cursor-pointer"
                          >
                            Clear
                          </button>
                        )}
                      </form>
                    )}
                  </div>
                </div>

                {/* Subsection Bar: Lead Pills + Integrated Curated Lists Dropdown + Scrollable Genres (< >) + Deprioritized Open/Free Dropdown */}
                {activeShelfList && (() => {
                  const leadPills = activeShelfList.list.slice(0, activeShelfList.leadCount);
                  const scrollPills = activeShelfList.list.slice(activeShelfList.leadCount);
                  const activePillCls =
                    activeShelfList.accent === 'emerald'
                      ? 'bg-emerald-500/20 border-emerald-400/45 text-emerald-200'
                      : activeShelfList.accent === 'amber'
                      ? 'bg-amber-500/20 border-amber-400/45 text-amber-200'
                      : activeShelfList.accent === 'fuchsia'
                      ? 'bg-fuchsia-500/20 border-fuchsia-400/45 text-fuchsia-200'
                      : 'bg-indigo-500/25 border-indigo-400/50 text-indigo-100';

                  const selectStandardShelf = (shelfId: string) => {
                    setDiscoverSearch('');
                    setDiscoverQuery('');
                    setShowCuratedMenu(false);
                    setShowOpenMenu(false);
                    setActiveCuratedByTab((prev) => ({ ...prev, [discoverTab]: null }));
                    setShelves((prev) => ({ ...prev, [activeShelfList.key]: shelfId }));
                  };

                  return (
                    <div className="flex items-center gap-1.5">
                      {/* Left Pinned Lead Pills (Trending | Popular, etc.) */}
                      <div className="flex items-center gap-1.5 shrink-0">
                        {leadPills.map((s) => {
                          const active = !activeCuratedId && !discoverQuery && shelves[activeShelfList.key] === s.id;
                          return (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() => selectStandardShelf(s.id)}
                              className={`shrink-0 px-3 py-1.5 rounded-full text-[11px] font-medium border transition cursor-pointer ${
                                active
                                  ? activePillCls
                                  : 'bg-white/[0.03] hover:bg-white/[0.07] border-white/10 text-zinc-400 hover:text-zinc-200'
                              }`}
                            >
                              {s.label}
                            </button>
                          );
                        })}

                        {/* Integrated Curated Lists Dropdown (Right Next to Trending & Popular!) */}
                        <div ref={curatedMenuRef} className="relative shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setShowOpenMenu(false);
                              setShowCuratedMenu((v) => !v);
                              if (curatedPlaylists.length === 0) loadCuratedPlaylists();
                            }}
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                              activeCuratedId
                                ? 'bg-indigo-500/25 border-indigo-400/55 text-indigo-100 shadow-sm'
                                : 'bg-white/[0.04] hover:bg-white/[0.09] border-white/12 text-zinc-300 hover:text-white'
                            }`}
                          >
                            <ListMusic className="w-3 h-3 text-indigo-300 shrink-0" />
                            <span className="max-w-40 truncate">
                              {activeCuratedSummary
                                ? activeCuratedSummary.name.replace(/^[^:]+:\s*/, '')
                                : 'Curated Lists'}
                            </span>
                            <ChevronDown className={`w-3 h-3 transition-transform ${showCuratedMenu ? 'rotate-180' : ''}`} />
                          </button>

                          {showCuratedMenu && (
                            <div className="absolute left-0 top-full mt-2 w-80 max-w-[88vw] rounded-2xl bg-[#101524] border border-white/15 shadow-2xl shadow-black/70 z-40 overflow-hidden">
                              <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
                                <span className="text-[11px] font-bold text-white flex items-center gap-1.5">
                                  <ListMusic className="w-3.5 h-3.5 text-indigo-400" /> Curated Lists
                                </span>
                                {activeCuratedId && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setActiveCuratedByTab((prev) => ({ ...prev, [discoverTab]: null }));
                                      setShowCuratedMenu(false);
                                    }}
                                    className="text-[10px] text-zinc-400 hover:text-white cursor-pointer"
                                  >
                                    Back to shelf
                                  </button>
                                )}
                              </div>
                              <div className="max-h-80 overflow-y-auto p-1.5 space-y-1">
                                {tabCuratedLists.length === 0 ? (
                                  <div className="px-3 py-4 text-center text-[11px] text-zinc-400">
                                    No curated lists cached yet.
                                  </div>
                                ) : (
                                  tabCuratedLists.map((pl) => {
                                    const selected = pl.id === activeCuratedId;
                                    return (
                                      <button
                                        key={pl.id}
                                        type="button"
                                        onClick={() => {
                                          setDiscoverSearch('');
                                          setDiscoverQuery('');
                                          setActiveCuratedByTab((prev) => ({ ...prev, [discoverTab]: pl.id }));
                                          setShowCuratedMenu(false);
                                        }}
                                        className={`w-full text-left px-2.5 py-2 rounded-xl transition cursor-pointer flex items-start justify-between gap-2 ${
                                          selected
                                            ? 'bg-indigo-500/20 border border-indigo-400/40'
                                            : 'hover:bg-white/[0.06] border border-transparent'
                                        }`}
                                      >
                                        <div className="min-w-0">
                                          <div className="flex items-center gap-1.5">
                                            <span className="px-1.5 py-0.2 rounded bg-white/[0.08] text-[9px] font-bold uppercase text-cyan-200">
                                              {pl.badge || pl.sourceType}
                                            </span>
                                            {pl.itemCount > 0 && (
                                              <span className="text-[10px] text-zinc-400 tabular-nums">
                                                {pl.itemCount} titles{pl.matchedCount > 0 ? ` · ${pl.matchedCount} ready` : ''}
                                              </span>
                                            )}
                                          </div>
                                          <div className="text-xs font-semibold text-white mt-0.5 line-clamp-1">{pl.name}</div>
                                        </div>
                                        {selected && <Check className="w-3.5 h-3.5 text-indigo-300 shrink-0 mt-1" />}
                                      </button>
                                    );
                                  })
                                )}
                              </div>
                              <div className="p-2 border-t border-white/[0.08] flex items-center justify-between gap-2 bg-black/20">
                                <button
                                  type="button"
                                  onClick={() => {
                                    const fallbackId = activeCuratedId || tabCuratedLists[0]?.id || curatedPlaylists[0]?.id || null;
                                    if (fallbackId) {
                                      setActiveCuratedByTab((prev) => ({ ...prev, [discoverTab]: fallbackId }));
                                    }
                                    setCuratedImportTrigger(true);
                                    setShowCuratedMenu(false);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white text-[11px] font-bold cursor-pointer"
                                >
                                  <Plus className="w-3 h-3" /> Import External List...
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setShowCuratedMenu(false);
                                    setDiscoverTab('lists');
                                  }}
                                  className="text-[11px] text-zinc-400 hover:text-white font-medium cursor-pointer px-2 py-1"
                                >
                                  Manage All →
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="h-5 w-px bg-white/10 shrink-0 mx-0.5" />

                      {/* Scrollable Genre Pills with Left/Right Chevrons + Mouse-Wheel Horizontal Scroll */}
                      <div className="relative flex-1 min-w-0 flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => scrollShelfBy(-300)}
                          disabled={!shelfScroll.left}
                          aria-label="Scroll subsections left"
                          className={`shrink-0 p-1 rounded-full border transition ${
                            shelfScroll.left
                              ? 'bg-[#121726] hover:bg-white/15 border-white/15 text-zinc-200 cursor-pointer'
                              : 'bg-transparent border-transparent text-zinc-700 cursor-default opacity-35'
                          }`}
                        >
                          <ChevronLeft className="w-3.5 h-3.5" />
                        </button>

                        <div
                          ref={shelfScrollRef}
                          onScroll={updateShelfScrollState}
                          onWheel={(e) => {
                            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                              e.currentTarget.scrollLeft += e.deltaY;
                            }
                          }}
                          className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar scroll-smooth py-0.5"
                        >
                          {scrollPills.map((s) => {
                            const active = !activeCuratedId && !discoverQuery && shelves[activeShelfList.key] === s.id;
                            return (
                              <button
                                key={s.id}
                                type="button"
                                onClick={() => selectStandardShelf(s.id)}
                                className={`shrink-0 px-3 py-1.5 rounded-full text-[11px] font-medium border transition cursor-pointer ${
                                  active
                                    ? activePillCls
                                    : 'bg-white/[0.03] hover:bg-white/[0.07] border-white/10 text-zinc-400 hover:text-zinc-200'
                                }`}
                              >
                                {s.label}
                              </button>
                            );
                          })}
                        </div>

                        <button
                          type="button"
                          onClick={() => scrollShelfBy(300)}
                          disabled={!shelfScroll.right}
                          aria-label="Scroll subsections right"
                          className={`shrink-0 p-1 rounded-full border transition ${
                            shelfScroll.right
                              ? 'bg-[#121726] hover:bg-white/15 border-white/15 text-zinc-200 cursor-pointer'
                              : 'bg-transparent border-transparent text-zinc-700 cursor-default opacity-35'
                          }`}
                        >
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {/* Deprioritized Open-Source / Archive Sources Dropdown (tucked cleanly at far right) */}
                      {activeOpenShelves.length > 0 && (
                        <div ref={openMenuRef} className="relative shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setShowCuratedMenu(false);
                              setShowOpenMenu((v) => !v);
                            }}
                            title="Open-source, public-domain & Archive.org shelves"
                            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full text-[11px] font-medium border transition cursor-pointer ${
                              activeOpenShelfObj
                                ? 'bg-cyan-500/20 border-cyan-400/45 text-cyan-200'
                                : 'bg-white/[0.025] hover:bg-white/[0.07] border-white/10 text-zinc-400 hover:text-zinc-200'
                            }`}
                          >
                            <FolderOpen className="w-3 h-3 shrink-0" />
                            <span className="max-w-32 truncate">
                              {activeOpenShelfObj ? activeOpenShelfObj.label : 'Open / Free'}
                            </span>
                            <ChevronDown className={`w-3 h-3 transition-transform ${showOpenMenu ? 'rotate-180' : ''}`} />
                          </button>

                          {showOpenMenu && (
                            <div className="absolute right-0 top-full mt-2 w-64 rounded-2xl bg-[#101524] border border-white/15 shadow-2xl shadow-black/70 z-40 overflow-hidden p-1.5 space-y-1">
                              <div className="px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                                Open-Source &amp; Public Domain
                              </div>
                              {activeOpenShelves.map((os) => {
                                const selected = activeOpenShelfObj?.id === os.id;
                                return (
                                  <button
                                    key={os.id}
                                    type="button"
                                    onClick={() => selectStandardShelf(os.id)}
                                    className={`w-full text-left px-2.5 py-2 rounded-xl text-xs transition cursor-pointer flex items-center justify-between gap-2 ${
                                      selected
                                        ? 'bg-cyan-500/20 text-cyan-100 border border-cyan-400/35 font-semibold'
                                        : 'text-zinc-300 hover:bg-white/[0.06] hover:text-white border border-transparent'
                                    }`}
                                  >
                                    <span className="truncate">{os.label}</span>
                                    {selected && <Check className="w-3.5 h-3.5 text-cyan-300 shrink-0" />}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Movies & TV Filter + Sort Bar + Ask Antigravity Neon XHigh Bar */}
                {!activeCuratedId && !discoverQuery && (discoverTab === 'movies' || discoverTab === 'tv') && (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <select
                        value={providerFilter}
                        onChange={(e) => setProviderFilter(e.target.value)}
                        className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none focus:border-indigo-400/60 cursor-pointer"
                      >
                        {STREAMING_OPTIONS.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.label}
                          </option>
                        ))}
                      </select>

                      <select
                        value={recencyFilter}
                        onChange={(e) => setRecencyFilter(e.target.value)}
                        className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none focus:border-indigo-400/60 cursor-pointer"
                      >
                        {RECENCY_OPTIONS.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.label}
                          </option>
                        ))}
                      </select>

                      <select
                        value={sortFilter}
                        onChange={(e) => setSortFilter(e.target.value)}
                        className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none focus:border-indigo-400/60 cursor-pointer"
                      >
                        {SORT_OPTIONS.filter((o) => discoverTab === 'movies' || o.id !== 'revenue').map((o) => (
                          <option key={o.id} value={o.id}>
                            Sort: {o.label}
                          </option>
                        ))}
                      </select>

                      <select
                        value={minRatingFilter}
                        onChange={(e) => setMinRatingFilter(e.target.value)}
                        className="px-3 py-1.5 rounded-xl bg-[#121624] border border-white/10 text-xs text-zinc-200 outline-none focus:border-indigo-400/60 cursor-pointer"
                      >
                        {MIN_RATING_OPTIONS.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.label}
                          </option>
                        ))}
                      </select>

                      {(providerFilter || recencyFilter || minRatingFilter || sortFilter !== 'popular') && (
                        <button
                          onClick={() => {
                            setProviderFilter('');
                            setRecencyFilter('');
                            setSortFilter('popular');
                            setMinRatingFilter('');
                          }}
                          className="px-3 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/30 text-xs font-medium text-rose-200 cursor-pointer"
                        >
                          Reset Filters
                        </button>
                      )}

                      {/* Inline Antigravity Neon XHigh Natural-Language Concierge Bar */}
                      <form onSubmit={handleAiAsk} className="flex-1 min-w-[260px] flex items-center gap-1.5 ml-auto">
                        <div className="relative flex-1">
                          <Sparkles className="w-3.5 h-3.5 text-violet-300 absolute left-3 top-1/2 -translate-y-1/2" />
                          <input
                            value={aiAskInput}
                            onChange={(e) => setAiAskInput(e.target.value)}
                            placeholder="Ask Neon XHigh: e.g. cerebral sci-fi on Apple TV+ or HBO Max rated 8+..."
                            className="w-full pl-8 pr-3 py-1.5 rounded-xl bg-violet-950/25 border border-violet-400/30 text-xs text-white placeholder:text-zinc-400 outline-none focus:border-violet-400"
                          />
                        </div>
                        <button
                          type="submit"
                          disabled={aiAskLoading}
                          className="px-3 py-1.5 rounded-xl bg-violet-500 hover:bg-violet-400 text-white text-xs font-bold shrink-0 cursor-pointer"
                        >
                          {aiAskLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Ask AI'}
                        </button>
                      </form>
                    </div>

                    {aiAskResult && (
                      <div className="p-4 rounded-2xl bg-gradient-to-br from-violet-950/35 to-[#101420] border border-violet-400/30 space-y-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="space-y-0.5">
                            <div className="text-xs font-bold text-violet-200 flex items-center gap-1.5">
                              <Sparkles className="w-3.5 h-3.5 text-cyan-300" /> Antigravity Picks ({aiAskResult.model})
                            </div>
                            <p className="text-xs text-zinc-200">{aiAskResult.answer}</p>
                          </div>
                          <button
                            onClick={() => setAiAskResult(null)}
                            className="text-[11px] text-zinc-400 hover:text-white cursor-pointer shrink-0"
                          >
                            Dismiss
                          </button>
                        </div>
                        <div className="flex gap-3 overflow-x-auto no-scrollbar pb-1">
                          {aiAskResult.items.map((item) => (
                            <div
                              key={`ai-${item.id}`}
                              onClick={() => setModalTarget({ kind: 'discover', item })}
                              className="w-34 shrink-0 group rounded-xl overflow-hidden bg-black/40 border border-white/10 hover:border-violet-400/50 cursor-pointer transition"
                            >
                              <div className="aspect-[2/3] relative bg-white/5 overflow-hidden">
                                {item.poster && <img src={item.poster} alt={item.title} className="w-full h-full object-cover group-hover:scale-105 transition" />}
                                {item.rating && (
                                  <div className="absolute top-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-semibold text-amber-300 flex items-center gap-0.5">
                                    <Star className="w-2.5 h-2.5 fill-amber-300" /> {item.rating}
                                  </div>
                                )}
                              </div>
                              <div className="p-2">
                                <div className="text-[11px] font-bold text-white truncate">{item.title}</div>
                                <div className="text-[10px] text-zinc-400 truncate">{item.subtitle}</div>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* eBooks & Audiobooks Sort Bar */}
                {!activeCuratedId && !discoverQuery && (discoverTab === 'books' || discoverTab === 'audiobooks') && (
                  <div className="flex items-center gap-2 pt-0.5">
                    <span className="text-[11px] text-zinc-500">Sort catalog:</span>
                    {(
                      [
                        { id: 'popular', label: 'Most Popular' },
                        { id: 'rating', label: 'Highest Rated' },
                        { id: 'newest', label: 'Newest' },
                      ] as const
                    ).map((s) => (
                      <button
                        key={s.id}
                        onClick={() => setBookSort(s.id)}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer transition ${
                          bookSort === s.id ? 'bg-indigo-500/25 text-indigo-100 border border-indigo-400/40' : 'bg-white/[0.04] text-zinc-400 hover:text-zinc-200 border border-white/5'
                        }`}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                )}

                {/* Inline Embedded Curated List View (when selected via Curated Lists dropdown) */}
                {discoverTab !== 'lists' && discoverTab !== 'index' && activeCuratedId && (
                  <Suspense
                    fallback={
                      <div className="py-20 flex items-center justify-center gap-2 text-xs text-zinc-400">
                        <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading Curated List...
                      </div>
                    }
                  >
                    <CuratedPlaylistsView
                      scrollRootRef={mainScrollRef}
                      embeddedPlaylistId={activeCuratedId}
                      initialShowImport={curatedImportTrigger}
                      defaultImportMediaType={tabToImportMediaType(discoverTab)}
                      onPlaylistsChanged={setCuratedPlaylists}
                      onSelectPlaylistId={(id) => setActiveCuratedByTab((prev) => ({ ...prev, [discoverTab]: id }))}
                      onImportModalClosed={() => setCuratedImportTrigger(false)}
                      onExitEmbedded={() => {
                        setCuratedImportTrigger(false);
                        setActiveCuratedByTab((prev) => ({ ...prev, [discoverTab]: null }));
                      }}
                      onOpenDiscover={(item) => setModalTarget({ kind: 'discover', item })}
                      onToast={showToast}
                      onRefreshDownloads={loadDownloads}
                    />
                  </Suspense>
                )}

                {/* Full Curated Lists Manager (opened via "Manage All →" inside dropdown) */}
                {discoverTab === 'lists' && (
                  <Suspense
                    fallback={
                      <div className="py-20 flex items-center justify-center gap-2 text-xs text-zinc-400">
                        <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading Curated Lists...
                      </div>
                    }
                  >
                    <CuratedPlaylistsView
                      scrollRootRef={mainScrollRef}
                      initialShowImport={curatedImportTrigger}
                      onPlaylistsChanged={setCuratedPlaylists}
                      onImportModalClosed={() => setCuratedImportTrigger(false)}
                      onOpenDiscover={(item) => setModalTarget({ kind: 'discover', item })}
                      onToast={showToast}
                      onRefreshDownloads={loadDownloads}
                    />
                  </Suspense>
                )}

                {/* Dedicated Local SQLite FTS5 Searchable Torrent Index View */}
                {discoverTab === 'index' && (
                  <Suspense
                    fallback={
                      <div className="py-20 flex items-center justify-center gap-2 text-xs text-zinc-400">
                        <Loader2 className="w-4 h-4 animate-spin text-cyan-400" /> Loading Torrent Index...
                      </div>
                    }
                  >
                    <TorrentIndexView
                      scrollRootRef={mainScrollRef}
                      onOpenDiscover={(item) => setModalTarget({ kind: 'discover', item })}
                      onToast={showToast}
                      onRefreshDownloads={loadDownloads}
                    />
                  </Suspense>
                )}

                {/* Discover Grid */}
                {discoverTab !== 'lists' && discoverTab !== 'index' && !activeCuratedId && (discoverLoading && discoverItems.length === 0 ? (
                  <div className="py-24 flex items-center justify-center gap-2.5 text-sm text-zinc-400">
                    <Loader2 className="w-5 h-5 animate-spin text-indigo-400" /> Loading {discoverTab}...
                  </div>
                ) : discoverItems.length === 0 ? (
                  <div className="py-24 text-center text-sm text-zinc-500">No items found. Try another shelf or press {formatShortcut('K')}.</div>
                ) : (
                  <>
                    <div className="grid gap-4 grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7 2xl:grid-cols-8">
                      {discoverItems.map((item) => {
                        const imgSrc = resolveImgSrc(item.poster);
                        const fallbackSrc = resolveImgSrc(item.backdrop);
                        const aspectCls =
                          discoverTab === 'music' || discoverTab === 'audiobooks'
                            ? 'aspect-square'
                            : 'aspect-[2/3]';
                        return (
                          <div
                            key={item.id + item.title}
                            onClick={() => setModalTarget({ kind: 'discover', item })}
                            className="group rounded-2xl overflow-hidden bg-[#101420] border border-white/[0.07] hover:border-indigo-400/50 transition flex flex-col cursor-pointer"
                          >
                            <div className={`${aspectCls} relative bg-white/5 overflow-hidden`}>
                              {imgSrc ? (
                                <img
                                  src={imgSrc}
                                  alt={item.title}
                                  loading="lazy"
                                  onError={(e) => {
                                    const el = e.currentTarget;
                                    if (fallbackSrc && el.src !== fallbackSrc) {
                                      el.src = fallbackSrc;
                                    } else {
                                      el.style.display = 'none';
                                    }
                                  }}
                                  className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
                                />
                              ) : (
                                <div className="w-full h-full flex flex-col items-center justify-center p-4 text-center bg-gradient-to-br from-white/[0.04] to-transparent">
                                  <Sparkles className="w-6 h-6 text-zinc-500 mb-2" />
                                  <span className="text-[11px] font-medium text-zinc-300 line-clamp-3">{item.title}</span>
                                </div>
                              )}
                              {item.localItemId && !item.filesRemoved && (
                                <div
                                  className={`absolute top-2 left-2 px-1.5 py-0.5 rounded text-[9px] font-bold text-black shadow ${
                                    item.isRemote ? 'bg-cyan-400' : 'bg-emerald-400'
                                  }`}
                                >
                                  {item.isRemote && item.sourceLabel ? `ON ${item.sourceLabel.toUpperCase()}` : 'IN LIBRARY'}
                                </div>
                              )}
                              {item.filesRemoved && item.watched && (
                                <div className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-emerald-500/90 text-[9px] font-bold text-black shadow">
                                  ✓ WATCHED
                                </div>
                              )}
                              {!item.localItemId && item.studio && (
                                <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/75 text-[10px] font-semibold text-rose-200">
                                  {item.studio}
                                </div>
                              )}
                              {item.rating && (
                                <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-semibold text-amber-300 flex items-center gap-0.5">
                                  <Star className="w-2.5 h-2.5 fill-amber-300" /> {item.rating}
                                </div>
                              )}
                              {(item.mediaType === 'movie' || item.mediaType === 'tv') && item.tmdbId && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openQuickTrailer(item.mediaType === 'tv' ? 'tv' : 'movie', item.tmdbId, item.title);
                                  }}
                                  className="absolute bottom-2 right-2 opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-black/85 hover:bg-rose-500 text-white text-[10px] font-bold backdrop-blur transition cursor-pointer"
                                  title="Watch Trailer"
                                >
                                  <Play className="w-2.5 h-2.5 fill-current" /> Trailer
                                </button>
                              )}
                            </div>
                            <div className="p-2.5 flex-1 flex flex-col justify-between">
                              <div className="text-xs font-semibold text-white line-clamp-2 leading-snug">{item.title}</div>
                              <div className="text-[11px] text-zinc-400 truncate mt-1">
                                {item.subtitle || item.genre || item.year || item.platform}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* True Auto-Loading Infinite Scroll Sentinel */}
                    {discoverPage < discoverTotalPages && (
                      <div ref={infiniteSentinelRef} className="flex justify-center items-center gap-2 py-6 text-xs text-zinc-400">
                        {discoverLoading ? (
                          <>
                            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading more titles (Page {discoverPage + 1} of {discoverTotalPages})...
                          </>
                        ) : (
                          <button
                            onClick={() => fetchDiscover(discoverPage + 1, true)}
                            className="px-5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/15 text-xs font-semibold text-zinc-300 cursor-pointer"
                          >
                            Load Page {discoverPage + 1} of {discoverTotalPages}
                          </button>
                        )}
                      </div>
                    )}
                  </>
                ))}
              </div>
            )}

            {/* ==================== UNIFIED LOCAL LIBRARY ==================== */}
            {nav === 'library' && (
              <div className="space-y-5 max-w-[1680px] mx-auto pb-8">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'video', label: 'Movies & TV', icon: Film },
                        { id: 'history', label: 'Watch History', icon: History },
                        { id: 'music', label: 'Music', icon: Music },
                        { id: 'audiobooks', label: 'Audiobooks', icon: Headphones },
                        { id: 'books', label: 'eBooks', icon: BookOpen },
                        { id: 'games', label: 'Games & ROMs', icon: Gamepad2 },
                      ] as Array<{ id: LibraryTab; label: string; icon: any }>
                    ).map(({ id, label, icon: Icon }) => (
                      <button
                        key={id}
                        onClick={() => setLibraryTab(id)}
                        className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold transition cursor-pointer ${
                          libraryTab === id
                            ? 'bg-indigo-500 text-white'
                            : 'bg-white/[0.04] hover:bg-white/[0.08] text-zinc-300 border border-white/5'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-2">
                    {libraryTab !== 'history' && libraryItems.some((it) => it.filesRemoved || isLibraryItemWatched(it)) && (
                      <div className="flex items-center gap-0.5 bg-white/[0.04] p-0.5 rounded-xl border border-white/10 text-[11px]">
                        {(
                          [
                            { id: 'all', label: `All (${libraryItems.length})` },
                            { id: 'ready', label: `To Watch (${libraryItems.filter((x) => !isLibraryItemWatched(x) && !x.filesRemoved).length})` },
                            { id: 'archived', label: `Watched (${libraryItems.filter((x) => isLibraryItemWatched(x) || Boolean(x.filesRemoved)).length})` },
                          ] as const
                        ).map((f) => (
                          <button
                            key={f.id}
                            onClick={() => setLibraryFilter(f.id)}
                            className={`px-2.5 py-1 rounded-lg font-semibold transition cursor-pointer ${
                              libraryFilter === f.id
                                ? 'bg-indigo-500 text-white'
                                : 'text-zinc-400 hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>
                    )}
                    <button
                      onClick={handleRescan}
                      disabled={libraryScanning}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-zinc-200 cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${libraryScanning ? 'animate-spin' : ''}`} />
                      {libraryScanning ? 'Scanning...' : 'Rescan Library'}
                    </button>
                  </div>
                </div>

                {libraryTab === 'history' ? (
                  <Suspense
                    fallback={
                      <div className="py-16 flex items-center justify-center gap-2 text-xs text-zinc-400">
                        <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading Watch History...
                      </div>
                    }
                  >
                    <WatchHistoryView
                      items={historyItems}
                      stats={historyStats}
                      loading={historyLoading}
                      onRefresh={loadHistory}
                      onToast={showToast}
                    />
                  </Suspense>
                ) : (() => {
                  const filteredLib = libraryItems.filter((it) =>
                    libraryFilter === 'ready'
                      ? !isLibraryItemWatched(it) && !it.filesRemoved
                      : libraryFilter === 'archived'
                      ? isLibraryItemWatched(it) || Boolean(it.filesRemoved)
                      : true
                  );
                  if (filteredLib.length === 0) {
                    const emptyMeta: Record<string, { desc: string; targetTab: DiscoverTab; cta: string }> = {
                      video: {
                        desc: `Download any Movie or TV Show from Discover via Transmission and MediaHub will organize and index it for 1-click ${plat.playerName} playback.`,
                        targetTab: 'movies',
                        cta: 'Browse Movies & TV',
                      },
                      music: {
                        desc: 'Download FLAC albums or Live Archive concerts from Discover to play seamlessly in MediaHub’s inline lossless Audio Mini-Player.',
                        targetTab: 'music',
                        cta: 'Browse Music',
                      },
                      audiobooks: {
                        desc: 'Download M4B/MP3 audiobooks or free LibriVox classics from Discover for chapter-tracked playback in MediaHub.',
                        targetTab: 'audiobooks',
                        cta: 'Browse Audiobooks',
                      },
                      books: {
                        desc: 'Download EPUB/PDF eBooks via Project Gutenberg, Standard Ebooks, or your configured Book Mirrors to read directly inside MediaHub’s built-in eBook Reader.',
                        targetTab: 'books',
                        cta: 'Browse eBooks',
                      },
                      games: {
                        desc: 'Download FOSS games or legal retro ROMs (SNES, GBA, N64, PSX, Genesis) to launch natively or play directly inside MediaHub’s built-in EmulatorJS.',
                        targetTab: 'games',
                        cta: 'Browse Games & ROMs',
                      },
                    };
                    const em = emptyMeta[libraryTab] ?? emptyMeta.video;
                    return (
                      <div className="p-16 rounded-3xl border border-white/10 bg-white/[0.02] text-center space-y-3">
                        <Disc3 className="w-9 h-9 text-zinc-500 mx-auto" />
                        <div className="text-sm font-semibold text-zinc-200">
                          {libraryItems.length > 0 ? 'No items match this filter' : 'Nothing in this library shelf yet'}
                        </div>
                        <p className="text-xs text-zinc-400 max-w-md mx-auto">
                          {libraryItems.length > 0
                            ? 'Switch the filter above to view all titles in your library.'
                            : em.desc}
                        </p>
                        {libraryItems.length === 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setNav('discover');
                              setDiscoverTab(em.targetTab);
                            }}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold transition cursor-pointer"
                          >
                            <Compass className="w-3.5 h-3.5" /> {em.cta}
                          </button>
                        )}
                      </div>
                    );
                  }

                  const renderLibraryCard = (item: LocalMediaItem) => {
                    const img = resolveImgSrc(item.poster);
                    const aspect =
                      libraryTab === 'music' || libraryTab === 'audiobooks'
                        ? 'aspect-square'
                        : 'aspect-[2/3]';
                    const watchedDone = isLibraryItemWatched(item);
                    return (
                      <div
                        key={item.id}
                        onClick={() => setModalTarget({ kind: 'local', item })}
                        className={`group rounded-2xl overflow-hidden bg-[#101420] border transition cursor-pointer flex flex-col ${
                          item.filesRemoved || watchedDone
                            ? 'border-emerald-400/20 opacity-90 hover:opacity-100 hover:border-emerald-400/50'
                            : 'border-white/[0.08] hover:border-emerald-400/50'
                        }`}
                      >
                        <div className={`${aspect} relative bg-white/5 overflow-hidden`}>
                          {img ? (
                            <img src={img} alt={item.title} className={`w-full h-full object-cover group-hover:scale-105 transition duration-300 ${item.filesRemoved ? 'opacity-80' : ''}`} />
                          ) : (
                            <div className="w-full h-full flex flex-col items-center justify-center p-4 text-center">
                              <Film className="w-7 h-7 text-zinc-600 mb-2" />
                              <span className="text-xs text-zinc-300 line-clamp-3">{item.title}</span>
                            </div>
                          )}
                          <div className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-bold text-emerald-300">
                            {item.watchStats && item.watchStats.watchedEpisodes > 0
                              ? `${item.watchStats.watchedEpisodes}/${item.watchStats.totalEpisodes} watched`
                              : item.filesRemoved
                              ? item.completed
                                ? '✓ WATCHED'
                                : 'CLEARED'
                              : item.videoRes || (item.category === 'tv_show' ? 'TV' : item.extra?.format?.toUpperCase() || item.extra?.system || 'LOCAL')}
                          </div>
                          {item.filesRemoved ? (
                            <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/80 border border-white/15 text-[9px] font-bold text-zinc-300">
                              CLEARED
                            </div>
                          ) : item.isRemote && item.sourceLabel ? (
                            <div className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-cyan-400/90 text-[9px] font-bold text-black shadow inline-flex items-center gap-0.5">
                              <Wifi className="w-2.5 h-2.5" /> {item.sourceLabel}
                            </div>
                          ) : watchedDone ? (
                            <CheckCircle2 className="w-4 h-4 text-emerald-400 absolute top-2 right-2 drop-shadow" />
                          ) : null}
                          {((item.watchStats && item.watchStats.watchedEpisodes > 0 && item.watchStats.totalEpisodes > 0) || (item.progressPct > 0 && !item.completed)) && (
                            <div className="absolute bottom-0 inset-x-0 h-1.5 bg-black/75">
                              <div
                                className="h-full bg-emerald-400"
                                style={{
                                  width: `${
                                    item.watchStats && item.watchStats.totalEpisodes > 0
                                      ? Math.round((item.watchStats.watchedEpisodes / item.watchStats.totalEpisodes) * 100)
                                      : item.progressPct
                                  }%`,
                                }}
                              />
                            </div>
                          )}
                        </div>
                        <div className="p-2.5 flex-1 flex flex-col justify-between">
                          <div className="text-xs font-semibold text-white line-clamp-2">{item.title}</div>
                          <div className="text-[11px] text-zinc-400 truncate mt-0.5 flex items-center justify-between">
                            <span className="truncate">{item.subtitle || item.year}</span>
                            {item.rating && (
                              <span className="inline-flex items-center gap-0.5 text-amber-300 shrink-0 ml-1">
                                <Star className="w-2.5 h-2.5 fill-amber-300" /> {item.rating}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  };

                  if (libraryFilter === 'all') {
                    const activeItems = filteredLib.filter((it) => !isLibraryItemWatched(it) && !it.filesRemoved);
                    const watchedItems = filteredLib.filter((it) => isLibraryItemWatched(it) || Boolean(it.filesRemoved));
                    return (
                      <div className="space-y-6">
                        {activeItems.length > 0 && (
                          <div className="grid gap-4 grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6">
                            {activeItems.map(renderLibraryCard)}
                          </div>
                        )}

                        {watchedItems.length > 0 && (
                          <section className={activeItems.length > 0 ? 'pt-5 border-t border-white/10 space-y-3.5' : 'space-y-3.5'}>
                            <div className="flex items-center justify-between gap-2">
                              <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400 flex items-center gap-1.5">
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                                Watched ({watchedItems.length})
                              </h3>
                            </div>
                            <div className="grid gap-4 grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6">
                              {watchedItems.map(renderLibraryCard)}
                            </div>
                          </section>
                        )}
                      </div>
                    );
                  }

                  return (
                    <div className="grid gap-4 grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6">
                      {filteredLib.map(renderLibraryCard)}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* ==================== UNIFIED DOWNLOADS, ORGANIZER, STORAGE & TRACKERS HUB ==================== */}
            {nav === 'downloads' && (
              <Suspense
                fallback={
                  <div className="py-20 flex items-center justify-center gap-2 text-xs text-zinc-400">
                    <Loader2 className="w-4 h-4 animate-spin text-indigo-400" /> Loading Ops Center...
                  </div>
                }
              >
                <OpsCenter
                  subTab={downloadsSubTab}
                  onSubTabChange={(t) => {
                    setDownloadsSubTab(t);
                    if (t === 'queue') loadDownloads();
                    if (t === 'storage') {
                      loadStorage();
                      loadStatus();
                    }
                    if (t === 'trackers') loadTrackers();
                  }}
                  downloads={downloads}
                  storage={storage}
                  stackStatus={stackStatus}
                  trackers={trackers}
                  organizerLog={organizerLog}
                  retiredLeftovers={retiredLeftovers}
                  onRefreshAll={() => {
                    loadDownloads();
                    loadStorage();
                    loadTrackers();
                    loadStatus();
                    loadHome();
                  }}
                  onTrashItem={handleTrashItem}
                  onToast={showToast}
                />
              </Suspense>
            )}
          </main>
        </div>

      {/* Persistent Audio Mini-Player */}
      {audioQueue.length > 0 && (
        <AudioMiniPlayer
          queue={audioQueue}
          index={audioIndex}
          onSelectIndex={setAudioIndex}
          onClose={() => setAudioQueue([])}
        />
      )}

      {/* Sleek Mobile / Pixel Bottom Navigation Bar (hidden on desktop md+) */}
      <nav className="md:hidden shrink-0 border-t border-white/[0.08] bg-[#0b0e16]/95 backdrop-blur-xl px-2 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] grid grid-cols-4 gap-1 z-30">
        {(
          [
            { id: 'home', label: 'Home', icon: Home },
            { id: 'discover', label: 'Discover', icon: Compass },
            { id: 'library', label: 'Library', icon: Library },
            { id: 'downloads', label: 'Downloads', icon: Download, badge: downloads?.activeCount || 0 },
          ] as Array<{ id: NavSection; label: string; icon: any; badge?: number }>
        ).map(({ id, label, icon: Icon, badge }) => {
          const active = nav === id;
          return (
            <button
              key={id}
              onClick={() => {
                setNav(id);
                if (id === 'home') loadHome();
                if (id === 'downloads') {
                  loadDownloads();
                  loadStorage();
                  loadTrackers();
                  loadStatus();
                }
              }}
              className={`relative flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl text-[10px] font-semibold transition cursor-pointer ${
                active ? 'text-white bg-indigo-500/20 border border-indigo-400/30' : 'text-zinc-400 border border-transparent'
              }`}
            >
              <Icon className={`w-4 h-4 ${active ? 'text-indigo-300' : 'text-zinc-400'}`} />
              <span>{label}</span>
              {badge ? (
                <span className="absolute top-1 right-4 px-1.5 py-0.2 rounded-full text-[9px] font-bold bg-indigo-500 text-white">{badge}</span>
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Modals (lazy-loaded on demand) */}
      <Suspense fallback={null}>
        {showOmni && (
          <OmniSearchModal
            onClose={() => setShowOmni(false)}
            onSelectLocal={(item) => setModalTarget({ kind: 'local', item })}
            onSelectDiscover={(item) => setModalTarget({ kind: 'discover', item })}
          />
        )}

        {modalTarget && (
          <CinemaModal
            target={modalTarget}
            watchlistKeys={watchlistKeys}
            onClose={() => setModalTarget(null)}
            onToast={showToast}
            onWatchlistChanged={loadHome}
            onLibraryChanged={() => {
              loadHome();
              loadStorage();
              loadStatus();
              if (nav === 'library') loadLibrary(libraryTab);
            }}
            onPlayTrailer={(key, title) => setActiveTrailer({ key, title })}
            onPlayAudioQueue={(tracks, startIndex) => {
              setAudioQueue(tracks);
              setAudioIndex(startIndex && startIndex > 0 && startIndex < tracks.length ? startIndex : 0);
            }}
            onOpenReader={(bk) => setActiveReader(bk)}
            onOpenEmulator={(gm) => setActiveRom(gm)}
          />
        )}

        {activeReader && <EbookReaderModal book={activeReader} onClose={() => setActiveReader(null)} />}
        {activeRom && <EmulatorModal game={activeRom} onClose={() => setActiveRom(null)} />}
        {activeTrailer && (
          <TrailerModal trailerKey={activeTrailer.key} title={activeTrailer.title} onClose={() => setActiveTrailer(null)} />
        )}
      </Suspense>

      {/* Floating Toast */}
      {toast && (
        <div className="fixed bottom-20 md:bottom-6 right-4 md:right-6 left-4 md:left-auto z-50 px-4 py-2.5 rounded-xl bg-[#181d2c] border border-indigo-400/35 text-xs font-medium text-white shadow-2xl">
          {toast}
        </div>
      )}
    </div>
  );
}
export default App;
