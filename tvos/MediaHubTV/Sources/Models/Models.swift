import Foundation

// MARK: - Hub Pairing & Discovery

struct TvHubDescriptor: Codable, Identifiable, Equatable, Hashable {
    var id: String { nodeName }
    let role: String
    let nodeName: String
    let label: String
    let os: String?
    let lanUrl: String?
    let tailscaleUrl: String?
}

struct DiscoveredLanHub: Codable, Identifiable, Equatable, Hashable {
    var id: String { lanUrl ?? nodeName }
    let service: String?
    let nodeName: String
    let nodeLabel: String
    let os: String?
    let tvPort: Int?
    let lanUrl: String?
    let tailscaleUrl: String?
    let pairingActive: Bool?
}

struct TvPairingResponse: Codable {
    let ok: Bool
    let deviceId: String?
    let token: String?
    let peerToken: String?
    let hubs: [TvHubDescriptor]?
    let nodeName: String?
    let nodeLabel: String?
    let error: String?
}

struct TvHubsResponse: Codable {
    let ok: Bool?
    let hubs: [TvHubDescriptor]
}

// MARK: - Home & Library Models

struct ShowWatchStats: Codable, Hashable {
    let totalEpisodes: Int
    let watchedEpisodes: Int
    let inProgressEpisodes: Int
    let onDiskEpisodes: Int?
    let archivedEpisodes: Int?
}

struct LocalMediaExtra: Codable, Hashable {
    let upNextBadge: String?
    let showTitle: String?
    let watchedCount: Int?
    let totalCount: Int?
}

struct LocalMediaItem: Codable, Identifiable, Hashable {
    let id: String
    let category: String
    let parentId: String?
    let title: String
    let subtitle: String?
    let year: String?
    let overview: String?
    let rating: Double?
    let genres: [String]?
    let seasonNum: Int?
    let episodeNum: Int?
    let tmdbId: Int?
    let poster: String?
    let backdrop: String?
    let filePath: String?
    let sizeBytes: Int64?
    let durationSec: Int?
    let videoCodec: String?
    let videoRes: String?
    let audioCodec: String?
    let filesRemoved: Bool?
    let positionSec: Int?
    let progressPct: Int?
    let completed: Bool?
    let watchStats: ShowWatchStats?
    let isRemote: Bool?
    let remoteId: String?
    let sourceNode: String?
    let sourceLabel: String?
    let extra: LocalMediaExtra?

    var isFullyWatched: Bool {
        if category == "tv_show", let st = watchStats, st.totalEpisodes > 0 {
            return st.watchedEpisodes >= st.totalEpisodes
        }
        return completed == true
    }

    var displaySubtitle: String {
        if let up = extra?.upNextBadge {
            return up
        }
        if let s = subtitle, !s.isEmpty {
            return s
        }
        return year ?? ""
    }
}

struct DiscoverItem: Codable, Identifiable, Hashable {
    let id: String
    let tmdbId: Int?
    let mediaType: String
    let title: String
    let subtitle: String?
    let year: String?
    let overview: String?
    let rating: Double?
    let poster: String?
    let backdrop: String?
    let localItemId: String?
    let isRemote: Bool?
    let sourceLabel: String?
    let filesRemoved: Bool?
    let watched: Bool?
    let query: String?
}

struct HomeRow: Codable, Identifiable {
    let id: String
    let title: String
    let mediaType: String
    let aspect: String?
    let items: [DiscoverItem]
}

struct HomeWatchlistItem: Codable, Identifiable {
    var id: String { key }
    let key: String
    let mediaType: String?
    let title: String
    let subtitle: String?
    let year: String?
    let poster: String?
    let backdrop: String?
    let rating: Double?
    let localItemId: String?
    let discoverItem: DiscoverItem?
}

struct HomeDefaultChannel: Codable {
    let provider: String
    let items: [DiscoverItem]
}

struct HomePayload: Codable {
    let continueWatching: [LocalMediaItem]
    let myLibrary: [LocalMediaItem]
    let watchlist: [HomeWatchlistItem]?
    let defaultChannel: HomeDefaultChannel?
    let rows: [HomeRow]
}

struct LibraryResponse: Codable {
    let items: [LocalMediaItem]
}

struct LibraryItemDetailResponse: Codable {
    let item: LocalMediaItem
    let children: [LocalMediaItem]?
}

struct DiscoverResponse: Codable {
    let items: [DiscoverItem]
    let page: Int?
    let totalPages: Int?
}

// MARK: - Rich Cinema Detail & Seasons

struct ExternalRatingScore: Codable {
    let rating: Double?
    let votes: Int?
    let critics: Int?
    let audience: Int?
    let score: Int?
}

struct ExternalRatings: Codable {
    let imdb: ExternalRatingScore?
    let rottenTomatoes: ExternalRatingScore?
    let metacritic: ExternalRatingScore?
    let awards: String?
}

struct CastMember: Codable, Identifiable, Hashable {
    let id: Int
    let name: String
    let character: String?
    let photo: String?
}

struct SeasonSummary: Codable, Identifiable, Hashable {
    var id: Int { seasonNumber }
    let seasonNumber: Int
    let name: String
    let episodeCount: Int?
    let airDate: String?
    let poster: String?
}

struct SeasonEpisode: Codable, Identifiable, Hashable {
    var id: String { "s\(seasonNumber)e\(episodeNumber)" }
    let seasonNumber: Int
    let episodeNumber: Int
    let name: String
    let overview: String?
    let airDate: String?
    let runtime: Int?
    let rating: Double?
    let still: String?
    let localItem: LocalMediaItem?
}

struct SeasonDetailResponse: Codable {
    let seasonNumber: Int
    let name: String
    let episodes: [SeasonEpisode]
}

struct CinemaDetail: Codable {
    let tmdbId: Int
    let imdbId: String?
    let mediaType: String
    let title: String
    let tagline: String?
    let year: String?
    let runtime: Int?
    let status: String?
    let rating: Double?
    let externalRatings: ExternalRatings?
    let genres: [String]?
    let overview: String?
    let poster: String?
    let backdrop: String?
    let trailerKey: String?
    let cast: [CastMember]?
    let seasons: [SeasonSummary]?
    let similar: [DiscoverItem]?
    let localItem: LocalMediaItem?
    let localEpisodes: [LocalMediaItem]?
}

struct PersonFilmographyResponse: Codable {
    let id: Int
    let name: String
    let biography: String?
    let knownFor: String?
    let photo: String?
    let movies: [DiscoverItem]
    let tv: [DiscoverItem]
}

struct TrailerResolveResponse: Codable {
    let ok: Bool?
    let key: String?
    let streamUrl: String?
    let youtubeUrl: String?
}

struct SubtitleAutoResponse: Codable {
    let ok: Bool?
    let label: String?
    let error: String?
}

struct FocusedPreviewItem: Equatable {
    let id: String
    let title: String
    let year: String?
    let subtitle: String?
    let rating: Double?
    let overview: String?
    let backdrop: String?
    let poster: String?
    let badgeText: String?
    let isWatched: Bool
    let isRemote: Bool
    let mediaType: String

    static func from(_ item: DiscoverItem) -> FocusedPreviewItem {
        let hasLocal = (item.localItemId?.isEmpty == false) && item.filesRemoved != true
        let badge: String? = hasLocal
            ? (item.isRemote == true ? item.sourceLabel : "In Library")
            : (item.watched == true ? "Watched" : nil)
        return FocusedPreviewItem(
            id: item.id,
            title: item.title,
            year: item.year,
            subtitle: item.subtitle,
            rating: item.rating,
            overview: item.overview,
            backdrop: item.backdrop ?? item.poster,
            poster: item.poster,
            badgeText: badge,
            isWatched: item.watched == true && !hasLocal,
            isRemote: item.isRemote == true,
            mediaType: item.mediaType
        )
    }

    static func from(_ item: LocalMediaItem) -> FocusedPreviewItem {
        let title = item.extra?.showTitle.map { "\($0) — \(item.title)" } ?? item.title
        let badge: String? = item.extra?.upNextBadge ?? item.sourceLabel
        return FocusedPreviewItem(
            id: item.id,
            title: title,
            year: item.year,
            subtitle: item.displaySubtitle,
            rating: item.rating,
            overview: item.overview,
            backdrop: item.backdrop ?? item.poster,
            poster: item.poster,
            badgeText: badge,
            isWatched: item.isFullyWatched,
            isRemote: item.isRemote == true,
            mediaType: item.category == "movie" ? "movie" : "tv"
        )
    }
}

// MARK: - Curated Playlists & Releases

struct CuratedPlaylistSummary: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let description: String?
    let mediaType: String
    let badge: String?
    let itemCount: Int?
    let matchedCount: Int?
}

struct CuratedPlaylistsResponse: Codable {
    let playlists: [CuratedPlaylistSummary]
}

struct CuratedPlaylistItemView: Codable, Identifiable, Hashable {
    var id: String { itemKey }
    let itemKey: String
    let position: Int
    let title: String
    let year: String?
    let mediaType: String
    let tmdbId: Int?
    let poster: String?
    let backdrop: String?
    let overview: String?
    let criticSource: String?
    let imdbRating: Double?
    let localItemId: String?
    let isRemote: Bool?
    let sourceLabel: String?
    let watched: Bool?
    let torrentStatus: String?
    let bestQuality: String?
    let bestSeeders: Int?
    let bestSizeHuman: String?
    let bestMagnet: String?
    let bestTorrentUrl: String?

    func toDiscoverItem() -> DiscoverItem {
        DiscoverItem(
            id: tmdbId.map { "\(mediaType)-\($0)" } ?? "pl-\(itemKey)",
            tmdbId: tmdbId,
            mediaType: mediaType,
            title: title,
            subtitle: criticSource ?? year,
            year: year,
            overview: overview,
            rating: imdbRating,
            poster: poster,
            backdrop: backdrop,
            localItemId: localItemId,
            isRemote: isRemote,
            sourceLabel: sourceLabel,
            filesRemoved: nil,
            watched: watched,
            query: "\(title) \(year ?? "")".trimmingCharacters(in: .whitespaces)
        )
    }
}

struct CuratedPlaylistDetailResponse: Codable {
    let playlist: CuratedPlaylistSummary
    let items: [CuratedPlaylistItemView]
}

struct TorrentRelease: Codable, Identifiable, Hashable {
    var id: String { guid + title }
    let guid: String
    let title: String
    let indexer: String?
    let size: Int64?
    let sizeHuman: String?
    let seeders: Int?
    let leechers: Int?
    let publishDate: String?
    let magnetUrl: String?
    let downloadUrl: String?
}

struct ReleasesResponse: Codable {
    let releases: [TorrentRelease]
}

struct DownloadActionResponse: Codable {
    let ok: Bool?
    let message: String?
    let error: String?
}

// MARK: - Downloads Queue

struct DownloadTorrent: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let percentDone: Double?
    let status: Int?
    let stateLabel: String?
    let totalSize: Int64?
    let rateDownload: Int64?
    let rateUpload: Int64?
    let peersConnected: Int?
    let uploadRatio: Double?
    let engine: String?

    enum CodingKeys: String, CodingKey {
        case id, name, percentDone, status, stateLabel, totalSize, rateDownload, rateUpload, peersConnected, uploadRatio, engine
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let s = try? c.decode(String.self, forKey: .id) {
            id = s
        } else if let n = try? c.decode(Int.self, forKey: .id) {
            id = String(n)
        } else {
            id = UUID().uuidString
        }
        name = (try? c.decode(String.self, forKey: .name)) ?? "Torrent"
        percentDone = try? c.decode(Double.self, forKey: .percentDone)
        status = try? c.decode(Int.self, forKey: .status)
        stateLabel = try? c.decode(String.self, forKey: .stateLabel)
        totalSize = try? c.decode(Int64.self, forKey: .totalSize)
        rateDownload = try? c.decode(Int64.self, forKey: .rateDownload)
        rateUpload = try? c.decode(Int64.self, forKey: .rateUpload)
        peersConnected = try? c.decode(Int.self, forKey: .peersConnected)
        uploadRatio = try? c.decode(Double.self, forKey: .uploadRatio)
        engine = try? c.decode(String.self, forKey: .engine)
    }
}

struct DownloadsPayload: Codable {
    let torrents: [DownloadTorrent]
    let downloadSpeed: Int64?
    let uploadSpeed: Int64?
    let activeCount: Int?
}

// MARK: - TV Streaming & Omni-Search

struct TvAudioTrack: Codable, Identifiable, Hashable {
    var id: Int { index }
    let index: Int
    let lang: String
    let label: String
    let codec: String
    let channels: Int
}

struct TvSubtitleRef: Codable, Identifiable, Hashable {
    var id: Int { index }
    let index: Int
    let label: String
    let lang: String
    let vttPath: String?
}

struct TvNextEpisodeRef: Codable, Hashable {
    let id: String
    let title: String
    let seasonNum: Int?
    let episodeNum: Int?
}

struct TvStreamInfo: Codable {
    let ok: Bool?
    let itemId: String
    let remoteId: String?
    let ownerNode: String?
    let ownerLabel: String?
    let ownerLanUrl: String?
    let ownerTailscaleUrl: String?
    let title: String
    let subtitle: String?
    let durationSec: Int?
    let positionSec: Int?
    let preferredMode: String?
    let videoCodec: String?
    let audioCodec: String?
    let isHdr: Bool?
    let isDolbyVision: Bool?
    let audioTracks: [TvAudioTrack]?
    let defaultAudioIndex: Int?
    let hlsPath: String
    let directPath: String
    let subtitles: [TvSubtitleRef]?
    let nextEpisode: TvNextEpisodeRef?
}

struct OmniSearchResponse: Codable {
    let local: [LocalMediaItem]?
    let movies: [DiscoverItem]?
    let tv: [DiscoverItem]?
}

// MARK: - Helpers

enum Formatters {
    static func duration(_ seconds: Int) -> String {
        guard seconds > 0 else { return "0m" }
        let h = seconds / 3600
        let m = (seconds % 3600) / 60
        let s = seconds % 60
        if h > 0 { return "\(h)h \(m)m" }
        return String(format: "%d:%02d", m, s)
    }

    static func bytes(_ value: Int64) -> String {
        let gb = Double(value) / 1_073_741_824.0
        if gb >= 1.0 { return String(format: "%.2f GB", gb) }
        let mb = Double(value) / 1_048_576.0
        if mb >= 1.0 { return String(format: "%.1f MB", mb) }
        let kb = Double(value) / 1024.0
        return String(format: "%.0f KB", kb)
    }
}
