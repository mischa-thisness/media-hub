import Foundation
import SwiftUI
import UIKit

struct PlaybackLaunchRequest: Identifiable {
    let id = UUID()
    let itemId: String
    let owningItemId: String
    let title: String
    let subtitle: String
    let streamURL: URL
    let directURL: URL?
    let streamBaseURL: String
    let resumeSec: Int
    let durationSec: Int
    let isHLS: Bool
    let isTrailer: Bool
    let ownerLabel: String
    let audioTracks: [TvAudioTrack]
    let activeAudioIndex: Int
    let nextEpisode: TvNextEpisodeRef?
}

@MainActor
final class HubClient: ObservableObject {
    @Published var isPaired = false
    @Published var hubs: [TvHubDescriptor] = []
    @Published var activeHub: TvHubDescriptor?
    @Published var activeBaseURL: String = ""
    @Published var activeTransportLabel: String = ""
    @Published var toastMessage: String?
    @Published var activePlayback: PlaybackLaunchRequest?
    @Published var deepLinkDetailTarget: DetailTarget?
    @Published var preferredDownloadNodeName: String {
        didSet { UserDefaults.standard.set(preferredDownloadNodeName, forKey: "mediahub_pref_dl_node") }
    }
    @Published var preferInfuse: Bool {
        didSet { UserDefaults.standard.set(preferInfuse, forKey: "mediahub_prefer_infuse") }
    }

    /// This Apple TV's own scoped access token, issued by the hub at PIN pairing (stored in the Keychain).
    private var tvToken: String = ""
    private let session: URLSession
    private let decoder = JSONDecoder()

    private static let kTvToken = "tv_token"
    /// Builds before per-device TV tokens stored the hub's shared peer token here; it is deleted on launch.
    private static let kLegacyPeerToken = "peer_token"
    private static let kHubsJson = "hubs_json"

    init() {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 15
        cfg.timeoutIntervalForResource = 60
        self.session = URLSession(configuration: cfg)
        self.preferInfuse = UserDefaults.standard.bool(forKey: "mediahub_prefer_infuse")
        self.preferredDownloadNodeName = UserDefaults.standard.string(forKey: "mediahub_pref_dl_node") ?? ""
        restoreSavedCredentials()
    }

    /// The bearer token sent to every hub. A hub other than the one the TV paired with accepts it only after
    /// `npm run tokens -- export` / `import` (see tvos/MediaHubTV/README.md) or a separate PIN pairing.
    var effectiveToken: String {
        tvToken
    }

    func showToast(_ message: String) {
        toastMessage = message
        Task {
            try? await Task.sleep(nanoseconds: 3_600_000_000)
            if toastMessage == message {
                toastMessage = nil
            }
        }
    }

    // MARK: - Top Shelf Deep Link Handler (mediahubtv://play/<id> or mediahubtv://detail/<id>)

    func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "mediahubtv" else { return }
        let action = (url.host ?? "").lowercased()
        let rawId = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let itemId = rawId.removingPercentEncoding ?? rawId
        guard !itemId.isEmpty, isPaired else { return }

        Task {
            if activeBaseURL.isEmpty {
                await reconnectBestHub()
            }
            if action == "play" {
                let detail = try? await loadLocalItemDetail(id: itemId)
                let title = detail?.item.title ?? "MediaHub"
                let resume = detail?.item.positionSec ?? 0
                await startPlayback(itemId: itemId, title: title, subtitle: detail?.item.displaySubtitle ?? "", resumeSec: resume)
            } else if action == "detail" {
                if let detail = try? await loadLocalItemDetail(id: itemId) {
                    deepLinkDetailTarget = .local(detail.item)
                }
            }
        }
    }

    // MARK: - Persistence & Pairing

    private func restoreSavedCredentials() {
        tvToken = KeychainStore.load(forKey: Self.kTvToken) ?? ""
        // Never keep the hub's shared peer token that older builds received at pairing.
        KeychainStore.delete(forKey: Self.kLegacyPeerToken)
        if let raw = UserDefaults.standard.data(forKey: Self.kHubsJson),
           let saved = try? decoder.decode([TvHubDescriptor].self, from: raw),
           !saved.isEmpty,
           !tvToken.isEmpty {
            hubs = saved
            isPaired = true
            Task { await reconnectBestHub() }
        }
    }

    func unpair() {
        KeychainStore.delete(forKey: Self.kTvToken)
        KeychainStore.delete(forKey: Self.kLegacyPeerToken)
        UserDefaults.standard.removeObject(forKey: Self.kHubsJson)
        tvToken = ""
        hubs = []
        activeHub = nil
        activeBaseURL = ""
        activeTransportLabel = ""
        isPaired = false
    }

    func claimPin(hubURL: String, pin: String) async throws {
        let cleanBase = hubURL.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(cleanBase)/api/hub/tv/pair/claim") else {
            throw URLError(.badURL)
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = [
            "pin": pin.filter(\.isNumber),
            "deviceName": UIDevice.current.name,
            "model": UIDevice.current.model,
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, resp) = try await session.data(for: req)
        let http = resp as? HTTPURLResponse
        let parsed = try decoder.decode(TvPairingResponse.self, from: data)
        guard parsed.ok, let token = parsed.token, !token.isEmpty else {
            throw NSError(
                domain: "MediaHubTV",
                code: http?.statusCode ?? 400,
                userInfo: [NSLocalizedDescriptionKey: parsed.error ?? "Pairing failed (HTTP \(http?.statusCode ?? 0))"]
            )
        }

        tvToken = token
        KeychainStore.save(token, forKey: Self.kTvToken)

        var pairedHubs = parsed.hubs ?? []
        if pairedHubs.isEmpty {
            pairedHubs = [
                TvHubDescriptor(
                    role: "primary",
                    nodeName: parsed.nodeName ?? "primary",
                    label: parsed.nodeLabel ?? "MediaHub",
                    os: nil,
                    lanUrl: cleanBase.hasPrefix("http://") ? cleanBase : nil,
                    tailscaleUrl: cleanBase.hasPrefix("https://") ? cleanBase : nil
                ),
            ]
        }
        if let first = pairedHubs.first {
            let updatedFirst = TvHubDescriptor(
                role: first.role,
                nodeName: first.nodeName,
                label: first.label,
                os: first.os,
                lanUrl: first.lanUrl ?? (cleanBase.hasPrefix("http://") ? cleanBase : nil),
                tailscaleUrl: first.tailscaleUrl ?? (cleanBase.hasPrefix("https://") ? cleanBase : nil)
            )
            pairedHubs[0] = updatedFirst
        }

        hubs = pairedHubs
        if let encoded = try? JSONEncoder().encode(pairedHubs) {
            UserDefaults.standard.set(encoded, forKey: Self.kHubsJson)
        }
        activeHub = pairedHubs.first
        activeBaseURL = cleanBase
        activeTransportLabel = cleanBase.hasPrefix("https://") ? "Tailscale" : "Home LAN"
        isPaired = true
        showToast("Paired with \(pairedHubs.first?.label ?? "MediaHub") (\(pairedHubs.count) hub\(pairedHubs.count == 1 ? "" : "s") synced)")
    }

    // MARK: - Smart Dual-Hub Failover Probing (LAN -> Tailscale -> Failover Hub)

    func candidateEndpoints(for hub: TvHubDescriptor) -> [(url: String, transport: String)] {
        var out: [(String, String)] = []
        if let lan = hub.lanUrl, !lan.isEmpty {
            out.append((lan.trimmingCharacters(in: CharacterSet(charactersIn: "/")), "Home LAN"))
        }
        if let ts = hub.tailscaleUrl, !ts.isEmpty {
            out.append((ts.trimmingCharacters(in: CharacterSet(charactersIn: "/")), "Tailscale"))
        }
        return out
    }

    private func probeHealth(baseURL: String) async -> Bool {
        guard let url = URL(string: "\(baseURL)/api/hub/health") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = baseURL.hasPrefix("http://") ? 2.2 : 3.5
        if !effectiveToken.isEmpty {
            req.setValue("Bearer \(effectiveToken)", forHTTPHeaderField: "Authorization")
        }
        do {
            let (_, resp) = try await session.data(for: req)
            return (resp as? HTTPURLResponse)?.statusCode == 200
        } catch {
            return false
        }
    }

    func reconnectBestHub() async {
        for hub in hubs {
            for cand in candidateEndpoints(for: hub) {
                if await probeHealth(baseURL: cand.url) {
                    activeHub = hub
                    activeBaseURL = cand.url
                    activeTransportLabel = cand.transport
                    if let refreshed: TvHubsResponse = try? await requestJSON("/api/hub/tv/hubs") {
                        if !refreshed.hubs.isEmpty {
                            hubs = refreshed.hubs
                            if let enc = try? JSONEncoder().encode(refreshed.hubs) {
                                UserDefaults.standard.set(enc, forKey: Self.kHubsJson)
                            }
                        }
                    }
                    return
                }
            }
        }
    }

    func resolveImageURL(_ raw: String?) -> URL? {
        guard let raw, !raw.isEmpty else { return nil }
        if raw.hasPrefix("http://") || raw.hasPrefix("https://") {
            return URL(string: raw)
        }
        guard !activeBaseURL.isEmpty else { return nil }
        let path = raw.hasPrefix("/") ? raw : "/\(raw)"
        let sep = path.contains("?") ? "&" : "?"
        let full = effectiveToken.isEmpty ? "\(activeBaseURL)\(path)" : "\(activeBaseURL)\(path)\(sep)token=\(effectiveToken)"
        return URL(string: full)
    }

    // MARK: - Authenticated JSON Requests with Automatic Failover

    func requestJSON<T: Decodable>(
        _ path: String,
        method: String = "GET",
        body: [String: Any]? = nil,
        baseOverride: String? = nil
    ) async throws -> T {
        if activeBaseURL.isEmpty && baseOverride == nil {
            await reconnectBestHub()
        }
        let targetBase = baseOverride ?? activeBaseURL
        guard !targetBase.isEmpty else {
            throw NSError(domain: "MediaHubTV", code: -1, userInfo: [NSLocalizedDescriptionKey: "No MediaHub server reachable on LAN or Tailscale."])
        }

        do {
            return try await performRequest(baseURL: targetBase, path: path, method: method, body: body)
        } catch {
            if baseOverride == nil {
                for hub in hubs {
                    for cand in candidateEndpoints(for: hub) where cand.url != targetBase {
                        if let res: T = try? await performRequest(baseURL: cand.url, path: path, method: method, body: body) {
                            activeHub = hub
                            activeBaseURL = cand.url
                            activeTransportLabel = cand.transport
                            return res
                        }
                    }
                }
            }
            throw error
        }
    }

    private func performRequest<T: Decodable>(
        baseURL: String,
        path: String,
        method: String,
        body: [String: Any]?
    ) async throws -> T {
        guard let url = URL(string: "\(baseURL)\(path)") else {
            throw URLError(.badURL)
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.setValue("Bearer \(effectiveToken)", forHTTPHeaderField: "Authorization")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await session.data(for: req)
        let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(code) else {
            let msg = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            throw NSError(domain: "MediaHubTV", code: code, userInfo: [NSLocalizedDescriptionKey: msg ?? "HTTP \(code)"])
        }
        return try decoder.decode(T.self, from: data)
    }

    // MARK: - High-Level MediaHub API Calls

    func loadHome() async throws -> HomePayload {
        try await requestJSON("/api/hub/home")
    }

    func loadLibrary(tab: String = "video") async throws -> [LocalMediaItem] {
        let res: LibraryResponse = try await requestJSON("/api/hub/library?tab=\(tab)")
        return res.items
    }

    func loadLocalItemDetail(id: String) async throws -> LibraryItemDetailResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await requestJSON("/api/hub/library/item/\(enc)")
    }

    func loadDiscover(category: String, shelf: String, page: Int = 1, query: String = "") async throws -> DiscoverResponse {
        var qs = "shelf=\(shelf)&page=\(page)"
        if !query.isEmpty, let eq = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            qs += "&q=\(eq)"
        }
        return try await requestJSON("/api/hub/discover/\(category)?\(qs)")
    }

    func loadChannel(_ provider: String) async throws -> [DiscoverItem] {
        let res: DiscoverResponse = try await requestJSON("/api/hub/discover/channel/\(provider)")
        return res.items
    }

    func loadCuratedPlaylists() async throws -> [CuratedPlaylistSummary] {
        let res: CuratedPlaylistsResponse = try await requestJSON("/api/hub/playlists")
        return res.playlists
    }

    func loadCuratedPlaylistItems(id: String) async throws -> CuratedPlaylistDetailResponse {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await requestJSON("/api/hub/playlists/\(enc)?filter=all&sort=rank")
    }

    func loadDetail(mediaType: String, tmdbId: Int) async throws -> CinemaDetail {
        let t = mediaType == "tv" ? "tv" : "movie"
        return try await requestJSON("/api/hub/discover/detail/\(t)/\(tmdbId)")
    }

    func loadSeason(tmdbId: Int, seasonNumber: Int) async throws -> [SeasonEpisode] {
        let res: SeasonDetailResponse = try await requestJSON("/api/hub/discover/detail/tv/\(tmdbId)/season/\(seasonNumber)")
        return res.episodes
    }

    func loadPersonFilmography(personId: Int) async throws -> PersonFilmographyResponse {
        try await requestJSON("/api/hub/discover/person/\(personId)")
    }

    func loadReleases(query: String, mediaType: String, imdbId: String? = nil) async throws -> [TorrentRelease] {
        let cat = mediaType == "tv" ? "tv" : "movies"
        let eq = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? query
        var path = "/api/hub/discover/torrents?cat=\(cat)&q=\(eq)"
        if let imdbId, !imdbId.isEmpty {
            path += "&imdbId=\(imdbId)"
        }
        let res: ReleasesResponse = try await requestJSON(path)
        return res.releases
    }

    /// Target-Hub-Aware Download Dispatch (honors selected hub on Detail screen, with automatic failover!)
    func smartDownload(mediaType: String, title: String, query: String, preferredNodeName: String? = nil) async throws -> (message: String, targetNode: String) {
        let body: [String: Any] = ["mediaType": mediaType, "title": title, "query": query]
        return try await dispatchDownloadWithFailover(path: "/api/hub/download/smart", body: body, preferredNodeName: preferredNodeName)
    }

    func grabRelease(mediaType: String, title: String, magnetUrl: String?, downloadUrl: String?, preferredNodeName: String? = nil) async throws -> (message: String, targetNode: String) {
        var body: [String: Any] = ["mediaType": mediaType, "title": title]
        if let m = magnetUrl, !m.isEmpty { body["magnetUrl"] = m }
        if let d = downloadUrl, !d.isEmpty { body["downloadUrl"] = d }
        return try await dispatchDownloadWithFailover(path: "/api/hub/download/grab", body: body, preferredNodeName: preferredNodeName)
    }

    private func dispatchDownloadWithFailover(path: String, body: [String: Any], preferredNodeName: String?) async throws -> (message: String, targetNode: String) {
        var lastError: Error?
        let targetPref = (preferredNodeName?.isEmpty == false) ? preferredNodeName! : preferredDownloadNodeName
        let ordered = hubs.sorted { a, b in
            if !targetPref.isEmpty {
                if a.nodeName == targetPref { return true }
                if b.nodeName == targetPref { return false }
            }
            return a.role == "primary" && b.role != "primary"
        }
        for hub in ordered {
            for cand in candidateEndpoints(for: hub) {
                do {
                    let res: DownloadActionResponse = try await performRequest(baseURL: cand.url, path: path, method: "POST", body: body)
                    let msg = res.message ?? "Queued download on \(hub.label)"
                    return ("\(msg) (\(hub.label))", hub.nodeName)
                } catch let err as NSError {
                    lastError = err
                    if (400..<500).contains(err.code) {
                        throw err
                    }
                }
            }
        }
        throw lastError ?? NSError(domain: "MediaHubTV", code: 503, userInfo: [NSLocalizedDescriptionKey: "All MediaHub download hubs are offline."])
    }

    func loadDownloads(onNodeName: String? = nil) async throws -> DownloadsPayload {
        if let onNodeName, !onNodeName.isEmpty,
           let node = hubs.first(where: { $0.nodeName == onNodeName }) {
            for cand in candidateEndpoints(for: node) {
                if let res: DownloadsPayload = try? await performRequest(baseURL: cand.url, path: "/api/hub/downloads", method: "GET", body: nil) {
                    return res
                }
            }
        }
        return try await requestJSON("/api/hub/downloads")
    }

    func controlDownload(id: String, action: String) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let _: DownloadActionResponse = try await requestJSON("/api/hub/downloads/\(enc)/\(action)", method: "POST", body: [:])
    }

    func omniSearch(_ query: String) async throws -> OmniSearchResponse {
        let eq = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? query
        return try await requestJSON("/api/hub/discover/omni?q=\(eq)")
    }

    func markWatched(itemId: String, watched: Bool = true) async throws {
        let _: DownloadActionResponse = try await requestJSON(
            "/api/hub/library/watched",
            method: "POST",
            body: ["itemId": itemId, "watched": watched]
        )
    }

    func toggleWatchlist(item: DiscoverItem) async throws -> Bool {
        let key = item.tmdbId.map { "\(item.mediaType):\($0)" } ?? item.id
        let payload: [String: Any] = [
            "key": key,
            "mediaType": item.mediaType,
            "title": item.title,
            "subtitle": item.subtitle ?? "",
            "year": item.year ?? "",
            "poster": item.poster ?? "",
            "backdrop": item.backdrop ?? "",
        ]
        struct Resp: Codable { let ok: Bool?; let saved: Bool? }
        let r: Resp = try await requestJSON("/api/hub/watchlist/toggle", method: "POST", body: payload)
        return r.saved ?? true
    }

    func reportProgress(itemId: String, positionSec: Int, durationSec: Int, completed: Bool? = nil) async {
        var body: [String: Any] = [
            "itemId": itemId,
            "positionSec": positionSec,
            "durationSec": durationSec,
            "source": "appletv",
        ]
        if let completed { body["completed"] = completed }
        let _: DownloadActionResponse? = try? await requestJSON("/api/hub/library/progress", method: "POST", body: body)
    }

    func stopHlsSession(sessionKey: String, baseURL: String) async {
        let _: DownloadActionResponse? = try? await requestJSON("/api/hub/tv/hls/\(sessionKey)", method: "DELETE", baseOverride: baseURL)
    }

    // MARK: - Native Trailer Player (Direct AVPlayer via yt-dlp -> YouTube App Fallback)

    func playTrailer(key: String, title: String) async {
        let enc = key.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? key
        if let res: TrailerResolveResponse = try? await requestJSON("/api/hub/tv/trailer/\(enc)"),
           let streamStr = res.streamUrl,
           let streamURL = URL(string: streamStr) {
            activePlayback = PlaybackLaunchRequest(
                itemId: "trailer:\(key)",
                owningItemId: "trailer:\(key)",
                title: "\(title) · Official Trailer",
                subtitle: "HD Trailer",
                streamURL: streamURL,
                directURL: streamURL,
                streamBaseURL: activeBaseURL,
                resumeSec: 0,
                durationSec: 0,
                isHLS: streamStr.contains(".m3u8"),
                isTrailer: true,
                ownerLabel: "Trailer",
                audioTracks: [],
                activeAudioIndex: 0,
                nextEpisode: nil
            )
            return
        }

        // Fallback to native YouTube app on Apple TV if installed
        if let ytApp = URL(string: "youtube://watch?v=\(key)"), UIApplication.shared.canOpenURL(ytApp) {
            UIApplication.shared.open(ytApp)
            return
        }
        showToast("Install yt-dlp on your hub or YouTube on Apple TV to watch trailers.")
    }

    // MARK: - In-Player Subtitle Auto-Download & Audio Track Switching

    func autoDownloadSubtitles(owningItemId: String, streamBaseURL: String) async -> SubtitleAutoResponse? {
        let enc = owningItemId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? owningItemId
        return try? await requestJSON(
            "/api/hub/tv/stream/\(enc)/subtitles/auto",
            method: "POST",
            body: ["lang": "eng"],
            baseOverride: streamBaseURL
        )
    }

    func reloadStreamAt(request: PlaybackLaunchRequest, absPositionSec: Int, audioIndex: Int? = nil) async {
        await startPlayback(
            itemId: request.itemId,
            title: request.title,
            subtitle: request.subtitle,
            resumeSec: max(0, absPositionSec),
            useInfuse: false,
            audioIndex: audioIndex ?? request.activeAudioIndex,
            forceHls: true
        )
    }

    // MARK: - Direct Owning-Hub Native 4K HDR Playback Launcher

    func startPlayback(
        itemId: String,
        title: String,
        subtitle: String = "",
        resumeSec: Int = 0,
        useInfuse: Bool = false,
        audioIndex: Int? = nil,
        forceHls: Bool = false
    ) async {
        do {
            let enc = itemId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? itemId
            // JSON requests carry the token in the Authorization header only; it is added to the
            // query string just for the media URLs AVPlayer fetches (buildFullURL).
            var infoPath = "/api/hub/tv/stream/\(enc)/info"
            if let audioIndex {
                infoPath += "?audio=\(audioIndex)"
            }
            let info: TvStreamInfo = try await requestJSON(infoPath)

            // If item lives on a peer hub (e.g. MacBook while connected to Legion), resolve direct owning hub URL!
            var streamBase = activeBaseURL
            var targetStreamInfo = info
            var owningId = info.itemId
            if let remoteId = info.remoteId, !remoteId.isEmpty {
                owningId = remoteId
                let ownerCandidates = [info.ownerLanUrl, info.ownerTailscaleUrl].compactMap { $0 }.filter { !$0.isEmpty }
                for ownerBase in ownerCandidates {
                    if await probeHealth(baseURL: ownerBase) {
                        let encRemote = remoteId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? remoteId
                        var remoteInfoPath = "/api/hub/tv/stream/\(encRemote)/info"
                        if let audioIndex {
                            remoteInfoPath += "?audio=\(audioIndex)"
                        }
                        if let directInfo: TvStreamInfo = try? await performRequest(
                            baseURL: ownerBase,
                            path: remoteInfoPath,
                            method: "GET",
                            body: nil
                        ) {
                            streamBase = ownerBase
                            targetStreamInfo = directInfo
                            break
                        }
                    }
                }
            }

            let startOffset = resumeSec > 10 ? resumeSec : (targetStreamInfo.positionSec ?? 0) > 15 ? (targetStreamInfo.positionSec ?? 0) : 0
            let directFull = buildFullURL(base: streamBase, path: targetStreamInfo.directPath)
            var hlsPathWithParams = appendQuery(targetStreamInfo.hlsPath, key: "start", value: startOffset > 0 ? String(startOffset) : nil)
            if let audioIndex, !hlsPathWithParams.contains("audio=") {
                hlsPathWithParams = appendQuery(hlsPathWithParams, key: "audio", value: String(audioIndex))
            }
            let hlsFull = buildFullURL(base: streamBase, path: hlsPathWithParams)

            if (useInfuse || preferInfuse), let directFull, openInInfuse(mediaURL: directFull) {
                showToast("Opening \"\(title)\" in Infuse")
                return
            }

            let isDirect = !forceHls && audioIndex == nil && targetStreamInfo.preferredMode == "direct"
            guard let playURL = (isDirect ? directFull : hlsFull) ?? hlsFull ?? directFull else {
                showToast("Could not build stream URL for \(title)")
                return
            }

            activePlayback = PlaybackLaunchRequest(
                itemId: itemId,
                owningItemId: owningId,
                title: title,
                subtitle: subtitle.isEmpty ? (targetStreamInfo.subtitle ?? "") : subtitle,
                streamURL: playURL,
                directURL: directFull,
                streamBaseURL: streamBase,
                resumeSec: isDirect ? startOffset : 0,
                durationSec: targetStreamInfo.durationSec ?? 0,
                isHLS: !isDirect,
                isTrailer: false,
                ownerLabel: targetStreamInfo.ownerLabel ?? activeHub?.label ?? "MediaHub",
                audioTracks: targetStreamInfo.audioTracks ?? [],
                activeAudioIndex: audioIndex ?? targetStreamInfo.defaultAudioIndex ?? 0,
                nextEpisode: targetStreamInfo.nextEpisode
            )
        } catch {
            showToast("Playback failed: \(error.localizedDescription)")
        }
    }

    private func appendQuery(_ path: String, key: String, value: String?) -> String {
        guard let value, !value.isEmpty else { return path }
        let sep = path.contains("?") ? "&" : "?"
        return "\(path)\(sep)\(key)=\(value)"
    }

    private func buildFullURL(base: String, path: String) -> URL? {
        var p = path.hasPrefix("/") ? path : "/\(path)"
        if !p.contains("token=") && !effectiveToken.isEmpty {
            p = appendQuery(p, key: "token", value: effectiveToken)
        }
        return URL(string: "\(base)\(p)")
    }

    @discardableResult
    func openInInfuse(mediaURL: URL) -> Bool {
        guard let enc = mediaURL.absoluteString.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
              let url = URL(string: "infuse://x-callback-url/play?url=\(enc)"),
              UIApplication.shared.canOpenURL(url) else {
            return false
        }
        UIApplication.shared.open(url)
        return true
    }
}
