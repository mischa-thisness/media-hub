export type NavSection = 'home' | 'discover' | 'library' | 'downloads';
export type DiscoverTab = 'movies' | 'tv' | 'audiobooks' | 'books' | 'music' | 'games' | 'lists' | 'index';
export type LibraryTab = 'video' | 'history' | 'music' | 'audiobooks' | 'books' | 'games';
export type DownloadsSubTab = 'queue' | 'storage' | 'trackers';
export type AiModelTier = 'neon-xhigh' | 'neon-high' | 'flash';

export interface CastMember {
  id: number;
  name: string;
  character: string;
  photo: string | null;
}

export interface ShowWatchStats {
  totalEpisodes: number;
  watchedEpisodes: number;
  inProgressEpisodes: number;
  onDiskEpisodes?: number;
  archivedEpisodes?: number;
  nextEpisode: LocalMediaItem | null;
}

export interface MediaNodeLocation {
  nodeName: string;
  label: string;
  isLocal: boolean;
  sizeBytes: number;
  itemId: string;
}

export interface MeshRemovalResult {
  ok: boolean;
  error?: string;
  title: string;
  category: string;
  keepWatched: boolean;
  /** Older hubs do not send it. */
  markWatched?: boolean;
  watchedOnly: boolean;
  scope: 'mesh' | 'local';
  /** True for music, books, games etc.: only the selected copy was targeted, never same-titled items (COR-10). */
  exactItemOnly?: boolean;
  totalFreedBytes: number;
  local: {
    ok: boolean;
    found: boolean;
    nodeName: string;
    nodeLabel: string;
    trashedPaths: string[];
    trashedTorrents: string[];
    freedBytes: number;
    archivedCount: number;
    removedCount: number;
  };
  peers: Array<{
    name: string;
    label: string;
    status: 'removed' | 'not_present' | 'queued_offline' | 'pending_approval' | 'error';
    freedBytes: number;
    trashedCount: number;
    trashedTorrents: string[];
    error?: string;
  }>;
  archivedItem: LocalMediaItem | null;
}

export interface LocalMediaItem {
  id: string;
  category: 'movie' | 'tv_show' | 'tv_episode' | 'music_album' | 'music_track' | 'audiobook' | 'ebook' | 'game';
  parentId: string | null;
  title: string;
  subtitle: string;
  year: string;
  overview: string;
  rating: number | null;
  genres: string[];
  cast: CastMember[];
  seasonNum: number | null;
  episodeNum: number | null;
  tmdbId: number | null;
  poster: string | null;
  backdrop: string | null;
  filePath: string;
  sizeBytes: number;
  durationSec: number;
  videoCodec: string;
  videoRes: string;
  audioCodec: string;
  subtitles: Array<{ label: string; path: string }>;
  extra: Record<string, any>;
  addedAt: number;
  archivedAt?: number;
  filesRemoved?: boolean;
  positionSec: number;
  progressPct: number;
  completed: boolean;
  playCount: number;
  lastPlayedAt: number;
  watchStats?: ShowWatchStats;
  isRemote?: boolean;
  remoteId?: string;
  sourceNode?: string;
  sourceLabel?: string;
  availableOn?: string[];
  availableOnNodes?: MediaNodeLocation[];
  streamUrl?: string;
  subtitleUrls?: string[];
}

export interface PlaybackHistoryItem {
  id: number;
  itemId: string;
  parentId: string | null;
  title: string;
  showTitle: string;
  category: string;
  seasonNum: number | null;
  episodeNum: number | null;
  poster: string | null;
  positionSec: number;
  durationSec: number;
  progressPct: number;
  completed: boolean;
  source: string;
  playedAt: number;
  filePath: string | null;
  filesRemoved?: boolean;
  tmdbId: number | null;
  videoRes: string;
}

export interface DiscoverItem {
  id: string;
  tmdbId?: number;
  collectionId?: string;
  mediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';
  kind?: string;
  title: string;
  subtitle?: string;
  genre?: string;
  studio?: string;
  performers?: string[];
  runtime?: number;
  year?: string;
  overview?: string;
  rating?: number | null;
  poster?: string | null;
  backdrop?: string | null;
  localItemId?: string | null;
  isRemote?: boolean;
  sourceLabel?: string | null;
  availableOn?: string[];
  filesRemoved?: boolean;
  watched?: boolean;
  platform?: string;
  query?: string;
  foreignId?: string;
  seeders?: number;
  size?: number;
  indexer?: string;
  magnetUrl?: string;
  downloadUrl?: string;
  directUrl?: string;
  directFormat?: string;
  sourceBadge?: string;
  license?: string;
  nasaCollectionUrl?: string;
  doabHandle?: string;
}

export interface HeroItem {
  kind: 'local' | 'discover';
  id: string;
  tmdbId?: number | null;
  mediaType: 'movie' | 'tv';
  title: string;
  year: string;
  overview: string;
  rating: number | null;
  genres: string[];
  backdrop: string | null;
  poster: string | null;
  badge: string;
  techBadge?: string;
  filePath?: string;
  subtitleUrls?: string[];
  isRemote?: boolean;
  sourceLabel?: string | null;
  nextEpisodeId?: string | null;
  nextEpisodeTitle?: string | null;
  positionSec?: number;
  durationSec?: number;
  localItemId?: string | null;
}

export interface HomePayload {
  hero: HeroItem[];
  continueWatching: LocalMediaItem[];
  myLibrary: LocalMediaItem[];
  myMusic: LocalMediaItem[];
  myBooks: LocalMediaItem[];
  myGames: LocalMediaItem[];
  watchlist: any[];
  defaultChannel?: { provider: string; items: DiscoverItem[] };
  rows: Array<{
    id: string;
    title: string;
    mediaType: DiscoverItem['mediaType'];
    aspect: 'poster' | 'square';
    items: DiscoverItem[];
  }>;
}

export interface ExternalRatings {
  imdb: { rating: number; votes: number; url: string } | null;
  rottenTomatoes: { critics: number; audience?: number | null; url: string | null } | null;
  metacritic: { score: number; url: string | null } | null;
  awards: string | null;
}

export interface BookExternalRatings {
  openLibrary: { rating: number; count: number; url: string } | null;
  bookMarks: { verdict: string; url: string } | null;
  goodreadsUrl: string;
  bookMarksSearchUrl: string;
}

export interface IndexedTorrentRow {
  id: number;
  infoHash: string;
  title: string;
  cleanTitle: string;
  category: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game' | 'other';
  imdbId: string;
  tmdbId: number | null;
  year: number | null;
  quality: string;
  hdr: string;
  codec: string;
  sizeBytes: number;
  sizeHuman: string;
  seeders: number;
  leechers: number;
  source: string;
  magnetUrl: string;
  torrentUrl: string;
  posterUrl: string;
  imdbRating: number | null;
  imdbVotes: number;
  seasonNum: number | null;
  episodeNum: number | null;
  publishedAt: number;
  indexedAt: number;
}

export interface TorrentIndexStats {
  total: number;
  movies: number;
  tv: number;
  books: number;
  audiobooks: number;
  music: number;
  games: number;
  other: number;
  fourKCount: number;
  withImdbCount: number;
  lastSyncedAt: number;
  syncRunning: boolean;
  sources: Array<{ source: string; count: number; maxSeeders: number }>;
  prowlarrIndexers?: Array<{ id: number; name: string }>;
}

export interface CuratedPlaylistSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  sourceType: string;
  sourceUrl: string;
  mediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game' | 'mixed';
  badge: string;
  isBuiltin: boolean;
  itemCount: number;
  matchedCount: number;
  lastSyncedAt: number;
  createdAt: number;
}

export interface CuratedPlaylistItemView {
  playlistId: string;
  position: number;
  itemKey: string;
  mediaType: 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';
  title: string;
  authorOrCreator: string;
  year: string;
  tmdbId: number | null;
  imdbId: string;
  poster: string | null;
  backdrop: string | null;
  overview: string;
  criticScore: number | null;
  criticSource: string;
  imdbRating: number | null;
  imdbVotes: number;
  audienceScore: number | null;
  externalUrl: string;
  torrentStatus: 'matched' | 'unavailable' | 'unchecked';
  bestSeeders: number;
  bestQuality: string;
  bestSizeBytes: number;
  bestSizeHuman: string;
  bestSource: string;
  bestMagnet: string;
  bestTorrentUrl: string;
  torrentCount: number;
  matchedAt: number;
  localItemId: string | null;
  isRemote: boolean;
  sourceLabel: string | null;
  watched: boolean;
}

export interface WatchProvider {
  id: number;
  name: string;
  logo: string | null;
}

export interface AvailabilityInfo {
  available: boolean;
  count: number;
  maxSeeders: number;
  qualities: string[];
  bestSizeHuman: string;
  bestIndexer: string;
}

export interface TitleSynthesis {
  model: string;
  generatedAt: number;
  verdict: string;
  headline: string;
  scoreSummary: string;
  pros: string[];
  caveats: string[];
  viewingAdvice: string;
  tasteFit: string;
  recommendations: Array<{
    title: string;
    year?: string;
    mediaType: 'movie' | 'tv';
    reason: string;
    tmdbId?: number;
    poster?: string | null;
  }>;
}

export interface ConciergeBrief {
  model: string;
  generatedAt: number;
  greeting: string;
  summary: string;
  tasteProfile: string[];
  picks: Array<{
    title: string;
    year?: string;
    mediaType: 'movie' | 'tv';
    provider?: string;
    reason: string;
    matchScore: number;
    tmdbId?: number;
    poster?: string | null;
    backdrop?: string | null;
    rating?: number | null;
  }>;
  actionNotes: string[];
}

export interface CinemaDetail {
  tmdbId: number;
  imdbId: string | null;
  mediaType: 'movie' | 'tv';
  title: string;
  tagline: string;
  year: string;
  releaseDate: string;
  runtime: number;
  status: string;
  rating: number | null;
  voteCount: number;
  externalRatings?: ExternalRatings;
  watchProviders?: WatchProvider[];
  genres: string[];
  overview: string;
  poster: string | null;
  backdrop: string | null;
  trailerKey: string | null;
  cast: CastMember[];
  directors?: Array<{ id: number; name: string; job: string; photo: string | null }>;
  collection?: { id: number; name: string; parts: DiscoverItem[] } | null;
  userRating?: { stars: number; note: string; updatedAt: number } | null;
  seasons: Array<{
    seasonNumber: number;
    name: string;
    episodeCount: number;
    airDate: string;
    poster: string | null;
  }>;
  similar: DiscoverItem[];
  localItem: LocalMediaItem | null;
  localEpisodes: LocalMediaItem[];
}

export interface SeasonEpisode {
  seasonNumber: number;
  episodeNumber: number;
  name: string;
  overview: string;
  airDate: string;
  runtime: number;
  rating: number | null;
  still: string | null;
  localItem: LocalMediaItem | null;
}

export interface PersonDetail {
  id: number;
  name: string;
  biography: string;
  birthday: string;
  placeOfBirth: string;
  photo: string | null;
  credits: DiscoverItem[];
}

export interface TorrentRelease {
  guid: string;
  title: string;
  indexer: string;
  size: number;
  sizeHuman: string;
  seeders: number;
  leechers: number;
  publishDate: string;
  magnetUrl: string;
  downloadUrl: string;
}

export interface BookMirrorRelease {
  md5: string;
  title: string;
  author: string;
  year: string;
  format: string;
  size: string;
  language: string;
  mirror?: string;
}

export type CustomSourceAdapter =
  | 'torznab'
  | 'book-mirror-md5'
  | 'movie-json-api'
  | 'tv-json-api'
  | 'dht-csv-api'
  | 'dht-search-api'
  | 'audiobook-html'
  | 'rss-magnet';

export type CustomSourceCategory = 'all' | 'movie' | 'tv' | 'book' | 'audiobook' | 'music' | 'game';

export interface CustomSource {
  id: string;
  name: string;
  adapter: CustomSourceAdapter;
  baseUrl: string;
  apiKey?: string;
  category: CustomSourceCategory;
  enabled: boolean;
  addedAt: number;
}

export interface AdapterDescriptor {
  id: CustomSourceAdapter;
  label: string;
  categoryDefault: CustomSourceCategory;
  description: string;
  placeholderUrl: string;
  supportsApiKey: boolean;
  supportsTorznabBridge: boolean;
}

export interface CustomSourcesPayload {
  sources: CustomSource[];
  adapters: AdapterDescriptor[];
  configuredCount: number;
  enabledCount: number;
  bookMirrorCount: number;
}

export interface OpenBookRelease {
  id: string;
  title: string;
  author: string;
  year: string;
  format: string;
  source: string;
  license: string;
  directUrl?: string;
  doabHandle?: string;
  poster?: string | null;
}

export interface AudioTrack {
  id: string;
  itemId: string;
  title: string;
  artist: string;
  album?: string;
  duration: number;
  streamUrl: string;
  filePath: string;
  poster: string | null;
  kind: 'music' | 'audiobook';
  /** COR-12: 0-based part of a multi-file audiobook; progress for it is posted with this partIndex. */
  partIndex?: number;
  /** Seconds into this track to start at (resuming a book part-way through). */
  startSec?: number;
}

export type TorrentEngine = 'transmission';
export type TorrentClientPref = 'transmission';

export interface DownloadTorrent {
  id: string | number;
  rawId?: string | number;
  engine?: TorrentEngine;
  stateLabel?: string;
  name: string;
  status: number;
  percentDone: number;
  rateDownload: number;
  rateUpload: number;
  eta: number;
  totalSize: number;
  leftUntilDone: number;
  downloadDir: string;
  uploadRatio: number;
  peersConnected: number;
  errorString: string;
  playablePath: string | null;
}

export interface DownloadsPayload {
  preferredClient?: TorrentClientPref;
  activeEngine?: TorrentEngine | null;
  engines?: {
    transmission: { online: boolean; installed: boolean; url: string };
  };
  torrents: DownloadTorrent[];
  downloadSpeed: number;
  uploadSpeed: number;
  activeCount: number;
  ratioLimit: number | null;
  idleLimitMin: number | null;
  error?: string;
}

export interface StoragePayload {
  totalBytes: number;
  availBytes: number;
  usedBytes: number;
  categories: Array<{ key: string; label: string; path: string; sizeBytes: number }>;
  items: Array<{ name: string; path: string; category: string; sizeBytes: number; mtimeMs: number }>;
}

export interface OrganizerLogItem {
  id: number;
  action: string;
  fromPath: string;
  toPath: string;
  note: string;
  createdAt: number;
}

export interface TrackerTelemetry {
  trackers: {
    count: number;
    updatedAt: number;
    refreshIntervalHours: number;
    nextRefreshAt: number;
    source: string;
    sources?: Array<{
      id: string;
      label: string;
      url: string;
      count: number;
      ok: boolean;
    }>;
    sample: string[];
  };
  prowlarr: {
    total: number;
    healthy: number;
    degraded: number;
    totalQueries: number;
    totalGrabs: number;
    avgLatencyMs: number;
    warnings: string[];
    indexers: Array<{
      id: number;
      name: string;
      enable: boolean;
      privacy: string;
      protocol: string;
      healthy: boolean;
      disabledTill: string | null;
      avgMs: number;
      queries: number;
      grabs: number;
      failedQueries: number;
      rssQueries: number;
    }>;
  };
}

export interface PlatformDescriptor {
  os: string;
  isWindows: boolean;
  isMac: boolean;
  playerName: string;
  playerInstalled: boolean;
  playerIpcCapable: boolean;
  shortcutMod: string;
  fileManagerLabel: string;
  trashLabel: string;
  storageLabel: string;
  cloneLabel: string;
  mediaRootDisplay: string;
}

export interface PeerNodeStatus {
  name: string;
  label: string;
  url: string;
  online: boolean;
  os: string;
  version: string;
  itemCount: number;
  episodeCount: number;
  diskAvailBytes: number;
  lastCheckedAt: number;
  lastSuccessAt: number;
  lastSyncAt: number;
  error: string | null;
  lastSyncAttemptAt?: number;
  syncError?: string | null;
}

export interface PullTransferJob {
  id: string;
  peerName: string;
  peerLabel: string;
  remoteId: string;
  title: string;
  destPath: string;
  status: 'queued' | 'downloading' | 'completed' | 'failed';
  bytesDone: number;
  totalBytes: number;
  pct: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface PeerMeshStatus {
  nodeName: string;
  nodeLabel: string;
  configured: boolean;
  peers: PeerNodeStatus[];
  pulls: PullTransferJob[];
  /** Removal requests from other hubs waiting for a decision on this hub. */
  pendingRemovalCount?: number;
}

/** A file-removal request another hub sent; nothing is trashed until it is approved here. */
export interface PeerRemovalRequest {
  id: string;
  kind: 'remove-files' | 'tombstone';
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  requestedBy: string;
  category: string;
  title: string;
  year: string;
  matchCount: number;
  matchedTitles: string[];
  keepWatched: boolean;
  markWatched?: boolean;
  watchedOnly: boolean;
  deletedAt: number;
  receivedAt: number;
}

export interface StackStatus {
  architecture: string;
  platform?: PlatformDescriptor;
  mediahub: { online: boolean; port: number };
  prowlarr: { online: boolean; indexers: number; port: number; url: string };
  transmission: { online: boolean; installed?: boolean; port: number; url: string };
  torrentClient?: { preferred: TorrentClientPref; activeEngine: TorrentEngine | null };
  peerMesh?: PeerMeshStatus;
  iina: { installed: boolean };
  player?: { name: string; installed: boolean; ipcCapable: boolean };
  ai?: { available: boolean; defaultModel: string; conciergeCached: boolean };
  retiredLeftoversCount?: number;
}

export interface SubtitleCandidate {
  id: string;
  lang: string;
  label: string;
  url: string;
  release: string;
  fps: number | null;
}

export interface ScoutAlert {
  id: string;
  kind: 'new_episode' | 'quality_upgrade' | 'ssd_archive';
  title: string;
  subtitle: string;
  badge: string;
  actionLabel: string;
  itemId?: string;
  tmdbId?: number | null;
  mediaType?: 'movie' | 'tv';
  query?: string;
  filePath?: string;
  poster?: string | null;
  sizeBytes?: number;
}

export interface CalendarEntry {
  id: string;
  date: string;
  kind: 'episode' | 'movie';
  title: string;
  subtitle: string;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  poster: string | null;
  inLibrary: boolean;
}

export interface EditorialCollection {
  id: string;
  title: string;
  subtitle: string;
  accent: string;
  items: DiscoverItem[];
}

export interface HardwareStatus {
  sonos: {
    configured: boolean;
    online: boolean;
    ip: string | null;
    model: string;
    nightMode: boolean;
    speechEnhancement: boolean;
    autoCinemaAfter10pm: boolean;
  };
  pixel: {
    connected: boolean;
    serial: string | null;
    model: string | null;
  };
}

export interface TvPairedDevice {
  id: string;
  name: string;
  model: string;
  pairedAt: number;
  lastSeenAt: number;
  remoteIp: string;
}

export interface TvBridgeStatus {
  ok: boolean;
  tvLanEnabled: boolean;
  tvPort: number;
  nodeName: string;
  nodeLabel: string;
  lanUrls: string[];
  tailscaleUrl: string | null;
  activePin: { pin: string; expiresAt: number } | null;
  devices: TvPairedDevice[];
  activeSessions: Array<{ key: string; itemId: string; startSec: number; ageSec: number; exited: boolean }>;
  ffmpegAvailable: boolean;
}
