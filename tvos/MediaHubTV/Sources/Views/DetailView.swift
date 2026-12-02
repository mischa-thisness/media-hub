import SwiftUI

struct DetailView: View {
    @EnvironmentObject private var hub: HubClient
    @Environment(\.dismiss) private var dismiss
    let target: DetailTarget

    @State private var detail: CinemaDetail?
    @State private var localItem: LocalMediaItem?
    @State private var localChildren: [LocalMediaItem] = []
    @State private var selectedSeason: Int = 1
    @State private var seasonEpisodes: [SeasonEpisode] = []
    @State private var releases: [TorrentRelease] = []
    @State private var showReleases = false
    @State private var loadingReleases = false
    @State private var downloading = false
    @State private var loading = true

    // Target Hub Switcher + Live Inline Download Progress
    @State private var targetHubNode: String = ""
    @State private var activeDownload: DownloadTorrent?
    @State private var activeDownloadHubLabel: String = ""
    @State private var downloadPollTask: Task<Void, Never>?

    // Trailers, Cast & Similar Drill-down
    @State private var loadingTrailer = false
    @State private var selectedCastMember: CastMember?
    @State private var nestedTarget: DetailTarget?

    private var titleText: String {
        if let d = detail { return d.title }
        switch target {
        case .discover(let item): return item.title
        case .local(let item): return item.title
        }
    }

    private var mediaType: String {
        if let d = detail { return d.mediaType }
        switch target {
        case .discover(let item): return item.mediaType
        case .local(let item): return item.category == "movie" ? "movie" : "tv"
        }
    }

    private var yearText: String {
        if let d = detail, let y = d.year { return y }
        switch target {
        case .discover(let item): return item.year ?? ""
        case .local(let item): return item.year ?? ""
        }
    }

    private var backdropUrl: String? {
        detail?.backdrop ?? {
            switch target {
            case .discover(let i): return i.backdrop ?? i.poster
            case .local(let i): return i.backdrop ?? i.poster
            }
        }()
    }

    private var posterUrl: String? {
        detail?.poster ?? {
            switch target {
            case .discover(let i): return i.poster
            case .local(let i): return i.poster
            }
        }()
    }

    private var selectedHubDescriptor: TvHubDescriptor? {
        if !targetHubNode.isEmpty, let match = hub.hubs.first(where: { $0.nodeName == targetHubNode }) {
            return match
        }
        return hub.hubs.first(where: { $0.role == "primary" }) ?? hub.hubs.first
    }

    private var playableLocal: LocalMediaItem? {
        let loc = localItem ?? detail?.localItem
        if let loc, loc.filesRemoved != true {
            if loc.category == "tv_show" {
                let eps = !localChildren.isEmpty ? localChildren : (detail?.localEpisodes ?? [])
                return eps.first(where: { $0.filesRemoved != true && $0.completed != true }) ?? eps.first(where: { $0.filesRemoved != true })
            }
            return loc
        }
        return nil
    }

    var body: some View {
        ZStack {
            // Full-bleed darkened cinema backdrop with Liquid Glass depth
            CinemaCanvas()
            PosterImageView(urlString: backdropUrl, fallbackTitle: titleText)
                .ignoresSafeArea()
                .opacity(0.32)
            LinearGradient(
                colors: [Color.black.opacity(0.92), Color.black.opacity(0.66), Color.black.opacity(0.96)],
                startPoint: .leading,
                endPoint: .trailing
            )
            .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 38) {
                    // Header Hero Block
                    HStack(alignment: .top, spacing: 46) {
                        PosterImageView(urlString: posterUrl, fallbackTitle: titleText)
                            .frame(width: 288, height: 432)
                            .clipped()
                            .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 22, style: .continuous)
                                    .strokeBorder(Color.white.opacity(0.22), lineWidth: 1.2)
                            )
                            .shadow(color: .black.opacity(0.65), radius: 28, y: 12)

                        VStack(alignment: .leading, spacing: 18) {
                            Text(titleText)
                                .font(.system(size: 48, weight: .heavy))
                                .foregroundStyle(.white)
                                .lineLimit(2)

                            if let tagline = detail?.tagline, !tagline.isEmpty {
                                Text("“\(tagline)”")
                                    .font(.callout.italic())
                                    .foregroundStyle(.white.opacity(0.68))
                                    .lineLimit(1)
                            }

                            // Metadata, Genres & Critic Badges
                            HStack(spacing: 12) {
                                if !yearText.isEmpty {
                                    Text(yearText).font(.headline).foregroundStyle(.white.opacity(0.75))
                                }
                                if let rt = detail?.runtime, rt > 0 {
                                    Text("\(rt) min").font(.headline).foregroundStyle(.white.opacity(0.75))
                                }
                                if let imdb = detail?.externalRatings?.imdb?.rating ?? detail?.rating, imdb > 0 {
                                    PosterBadge(text: String(format: "IMDb %.1f", imdb), icon: "star.fill", style: .rating)
                                }
                                if let rtScore = detail?.externalRatings?.rottenTomatoes?.critics {
                                    Text("RT \(rtScore)%")
                                        .font(.system(size: 14, weight: .bold))
                                        .lineLimit(1)
                                        .fixedSize(horizontal: true, vertical: false)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .background(Color.red.opacity(0.28))
                                        .foregroundStyle(Color(red: 1.0, green: 0.50, blue: 0.50))
                                        .clipShape(Capsule())
                                }
                                if let mc = detail?.externalRatings?.metacritic?.score {
                                    Text("MC \(mc)")
                                        .font(.system(size: 14, weight: .bold))
                                        .lineLimit(1)
                                        .fixedSize(horizontal: true, vertical: false)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .background(Color(red: 0.08, green: 0.30, blue: 0.18).opacity(0.88))
                                        .foregroundStyle(Color(red: 0.30, green: 0.92, blue: 0.60))
                                        .clipShape(Capsule())
                                }
                                if let genres = detail?.genres, !genres.isEmpty {
                                    Text(genres.prefix(3).joined(separator: " · "))
                                        .font(.callout.weight(.medium))
                                        .foregroundStyle(.white.opacity(0.62))
                                        .lineLimit(1)
                                }
                            }

                            if let overview = detail?.overview ?? localItem?.overview, !overview.isEmpty {
                                Text(overview)
                                    .font(.callout)
                                    .foregroundStyle(.white.opacity(0.88))
                                    .lineLimit(4)
                            }

                            // Primary Action Row (Play + Trailer + Smart Download + Pick Release + Mark Watched)
                            HStack(spacing: 16) {
                                if let playTarget = playableLocal {
                                    Button {
                                        Task {
                                            let label = playTarget.category == "tv_episode"
                                                ? "\(titleText) S\(playTarget.seasonNum ?? 1)E\(playTarget.episodeNum ?? 1) · \(playTarget.title)"
                                                : titleText
                                            await hub.startPlayback(
                                                itemId: playTarget.id,
                                                title: label,
                                                subtitle: playTarget.displaySubtitle,
                                                resumeSec: playTarget.positionSec ?? 0
                                            )
                                        }
                                    } label: {
                                        Label(
                                            (playTarget.positionSec ?? 0) > 15
                                                ? "Resume (\(Formatters.duration(playTarget.positionSec ?? 0)))"
                                                : "Play",
                                            systemImage: "play.fill"
                                        )
                                        .font(.headline.bold())
                                    }
                                    .buttonStyle(TvPillButtonStyle(accent: Color(red: 0.12, green: 0.72, blue: 0.45), prominent: true))
                                }

                                Button {
                                    Task { await runSmartDownload() }
                                } label: {
                                    HStack(spacing: 10) {
                                        if downloading { ProgressView() } else { Image(systemName: "arrow.down.circle.fill") }
                                        Text(downloading ? "Queueing..." : "Download to \(MediaHubFormatting.compactNodeLabel(selectedHubDescriptor?.label))")
                                    }
                                    .font(.headline.bold())
                                }
                                .buttonStyle(TvPillButtonStyle(prominent: true))
                                .disabled(downloading)

                                if let tKey = detail?.trailerKey, !tKey.isEmpty {
                                    Button {
                                        Task {
                                            loadingTrailer = true
                                            await hub.playTrailer(key: tKey, title: titleText)
                                            loadingTrailer = false
                                        }
                                    } label: {
                                        HStack(spacing: 8) {
                                            if loadingTrailer { ProgressView() } else { Image(systemName: "play.tv.fill") }
                                            Text("Trailer")
                                        }
                                        .font(.callout.bold())
                                    }
                                    .buttonStyle(TvPillButtonStyle())
                                    .disabled(loadingTrailer)
                                }

                                Button {
                                    showReleases.toggle()
                                    if showReleases && releases.isEmpty {
                                        Task { await fetchReleases() }
                                    }
                                } label: {
                                    Label("Releases", systemImage: "list.bullet")
                                        .font(.callout.bold())
                                }
                                .buttonStyle(TvPillButtonStyle(isSelected: showReleases))

                                if let playTarget = playableLocal {
                                    Button {
                                        Task {
                                            try? await hub.markWatched(itemId: playTarget.id, watched: true)
                                            hub.showToast("Marked \"\(playTarget.title)\" watched")
                                            await loadAll()
                                        }
                                    } label: {
                                        Label("Watched", systemImage: "checkmark.circle.fill")
                                            .font(.callout.bold())
                                    }
                                    .buttonStyle(TvPillButtonStyle())
                                }
                            }
                            .padding(.top, 6)

                            // 1-Click Target Hub Switcher (Legion vs MacBook) + Live Download Progress Pill!
                            HStack(spacing: 18) {
                                if hub.hubs.count > 1 {
                                    HStack(spacing: 10) {
                                        Text("Download Target:")
                                            .font(.caption.bold())
                                            .foregroundStyle(.white.opacity(0.60))
                                        ForEach(hub.hubs) { node in
                                            let isChosen = selectedHubDescriptor?.nodeName == node.nodeName
                                            Button {
                                                targetHubNode = node.nodeName
                                                hub.preferredDownloadNodeName = node.nodeName
                                                Task { await pollActiveDownloadOnce() }
                                            } label: {
                                                Label(
                                                    MediaHubFormatting.compactNodeLabel(node.label),
                                                    systemImage: node.os == "win32" ? "desktopcomputer" : "laptopcomputer"
                                                )
                                                .font(.caption.bold())
                                            }
                                            .buttonStyle(TvPillButtonStyle(isSelected: isChosen, accent: Color(red: 0.14, green: 0.56, blue: 0.90), compact: true))
                                        }
                                    }
                                }

                                if let dl = activeDownload {
                                    let pct = Int(round((dl.percentDone ?? 0) * 100))
                                    HStack(spacing: 12) {
                                        ProgressView(value: Double(pct), total: 100)
                                            .tint(Color(red: 0.24, green: 0.92, blue: 0.62))
                                            .frame(width: 96)
                                        Text("\(pct)% · ↓ \(Formatters.bytes(dl.rateDownload ?? 0))/s · \(MediaHubFormatting.compactNodeLabel(activeDownloadHubLabel))")
                                            .font(.caption.bold())
                                            .foregroundStyle(.white)
                                            .lineLimit(1)
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 9)
                                    .background(
                                        Capsule()
                                            .fill(Color(red: 0.06, green: 0.20, blue: 0.28).opacity(0.92))
                                    )
                                    .overlay(
                                        Capsule()
                                            .strokeBorder(Color.cyan.opacity(0.55), lineWidth: 1.2)
                                    )
                                }
                            }
                            .padding(.top, 2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    // Release Picker (Filtered clean non-CAM releases from Prowlarr + Local FTS5 Index!)
                    if showReleases {
                        VStack(alignment: .leading, spacing: 16) {
                            Text("Available Releases → \(MediaHubFormatting.compactNodeLabel(selectedHubDescriptor?.label))")
                                .font(.title3.bold())
                                .foregroundStyle(.white)
                            if loadingReleases {
                                HStack(spacing: 12) {
                                    ProgressView()
                                    Text("Searching indexers & local FTS5 cache...").foregroundStyle(.white.opacity(0.68))
                                }
                            } else if releases.isEmpty {
                                Text("No clean non-CAM releases found yet.")
                                    .foregroundStyle(.white.opacity(0.68))
                            } else {
                                ForEach(releases.prefix(12)) { rel in
                                    Button {
                                        Task { await grabExplicit(rel) }
                                    } label: {
                                        HStack {
                                            VStack(alignment: .leading, spacing: 4) {
                                                Text(rel.title)
                                                    .font(.callout.bold())
                                                    .lineLimit(1)
                                                Text("\(rel.indexer ?? "Indexer") · \(rel.sizeHuman ?? "") · ▲ \(rel.seeders ?? 0) seeders")
                                                    .font(.caption)
                                                    .opacity(0.76)
                                            }
                                            Spacer()
                                            Label("Download", systemImage: "arrow.down.to.line")
                                                .font(.callout.bold())
                                        }
                                        .padding(18)
                                        .frame(maxWidth: .infinity)
                                    }
                                    .buttonStyle(TvRowCardStyle())
                                }
                            }
                        }
                        .padding(28)
                        .background(
                            RoundedRectangle(cornerRadius: 22, style: .continuous)
                                .fill(.ultraThinMaterial)
                                .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).fill(Color.white.opacity(0.04)))
                        )
                        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(Color.white.opacity(0.14), lineWidth: 1))
                    }

                    // TV Seasons & Episodes Section
                    if mediaType == "tv", let seasons = detail?.seasons, !seasons.isEmpty {
                        VStack(alignment: .leading, spacing: 18) {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 14) {
                                    Text("Episodes")
                                        .font(.title3.bold())
                                        .foregroundStyle(.white)
                                        .padding(.trailing, 8)
                                    ForEach(seasons) { s in
                                        Button {
                                            selectedSeason = s.seasonNumber
                                            if let tid = detail?.tmdbId {
                                                Task {
                                                    seasonEpisodes = (try? await hub.loadSeason(tmdbId: tid, seasonNumber: s.seasonNumber)) ?? []
                                                }
                                            }
                                        } label: {
                                            Text("Season \(s.seasonNumber)")
                                                .font(.callout.bold())
                                        }
                                        .buttonStyle(TvPillButtonStyle(isSelected: selectedSeason == s.seasonNumber))
                                    }
                                }
                                .padding(.vertical, 12)
                            }
                            .scrollClipDisabled()

                            ForEach(seasonEpisodes) { ep in
                                HStack(spacing: 24) {
                                    PosterImageView(urlString: ep.still ?? backdropUrl, fallbackTitle: ep.name)
                                        .frame(width: 240, height: 135)
                                        .clipped()
                                        .cornerRadius(14)

                                    VStack(alignment: .leading, spacing: 6) {
                                        HStack(spacing: 10) {
                                            Text("E\(ep.episodeNumber) · \(ep.name)")
                                                .font(.headline.bold())
                                                .foregroundStyle(.white)
                                            if ep.localItem?.completed == true {
                                                PosterBadge(text: "Watched", icon: "checkmark.circle.fill", style: .watched)
                                            }
                                        }
                                        if let ov = ep.overview, !ov.isEmpty {
                                            Text(ov)
                                                .font(.caption)
                                                .foregroundStyle(.white.opacity(0.72))
                                                .lineLimit(2)
                                        }
                                    }
                                    Spacer()

                                    if let locEp = ep.localItem, locEp.filesRemoved != true {
                                        Button {
                                            Task {
                                                await hub.startPlayback(
                                                    itemId: locEp.id,
                                                    title: "\(titleText) S\(ep.seasonNumber)E\(ep.episodeNumber) · \(ep.name)",
                                                    resumeSec: locEp.positionSec ?? 0
                                                )
                                            }
                                        } label: {
                                            Label(locEp.completed == true ? "Rewatch" : "Play", systemImage: "play.fill")
                                                .font(.callout.bold())
                                        }
                                        .buttonStyle(TvPillButtonStyle(accent: Color(red: 0.12, green: 0.72, blue: 0.45), prominent: true))
                                    } else {
                                        Button {
                                            Task {
                                                let sStr = String(format: "S%02dE%02d", ep.seasonNumber, ep.episodeNumber)
                                                await runSmartDownload(overrideQuery: "\(titleText) \(sStr)", overrideTitle: "\(titleText) \(sStr)")
                                            }
                                        } label: {
                                            Label("Download", systemImage: "arrow.down.circle")
                                                .font(.callout.bold())
                                        }
                                        .buttonStyle(TvPillButtonStyle())
                                    }
                                }
                                .padding(18)
                                .background(Color.white.opacity(0.06))
                                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.white.opacity(0.12), lineWidth: 1))
                                .cornerRadius(18)
                            }
                        }
                    } else if !localChildren.isEmpty {
                        VStack(alignment: .leading, spacing: 14) {
                            Text("Episodes in Library (\(localChildren.count))")
                                .font(.title3.bold())
                                .foregroundStyle(.white)
                            ForEach(localChildren) { ep in
                                Button {
                                    Task {
                                        await hub.startPlayback(
                                            itemId: ep.id,
                                            title: "\(titleText) · \(ep.title)",
                                            resumeSec: ep.positionSec ?? 0
                                        )
                                    }
                                } label: {
                                    HStack {
                                        Text("S\(ep.seasonNum ?? 1)E\(ep.episodeNum ?? 0) · \(ep.title)")
                                            .font(.headline)
                                        Spacer()
                                        Label(ep.completed == true ? "Watched" : "Play", systemImage: ep.completed == true ? "checkmark.circle.fill" : "play.fill")
                                            .font(.callout.bold())
                                    }
                                    .padding(18)
                                    .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(TvRowCardStyle())
                            }
                        }
                    }

                    // Cast Row (Tap any actor for instant filmography!)
                    if let cast = detail?.cast, !cast.isEmpty {
                        VStack(alignment: .leading, spacing: 14) {
                            Text("Cast & Crew")
                                .font(.title3.bold())
                                .foregroundStyle(.white)
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 28) {
                                    ForEach(cast.prefix(16)) { member in
                                        CastAvatarCard(member: member) {
                                            selectedCastMember = member
                                        }
                                    }
                                }
                                .padding(.vertical, 18)
                            }
                            .scrollClipDisabled()
                        }
                    }

                    // More Like This (Similar Titles)
                    if let similar = detail?.similar, !similar.isEmpty {
                        VStack(alignment: .leading, spacing: 14) {
                            Text("More Like This")
                                .font(.title3.bold())
                                .foregroundStyle(.white)
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 30) {
                                    ForEach(similar.prefix(14)) { sim in
                                        DiscoverPosterCard(item: sim) {
                                            nestedTarget = .discover(sim)
                                        }
                                    }
                                }
                                .padding(.vertical, 22)
                            }
                            .scrollClipDisabled()
                        }
                    }
                }
                .padding(54)
            }
        }
        .sheet(item: $selectedCastMember) { member in
            PersonFilmographyView(member: member)
                .environmentObject(hub)
        }
        .sheet(item: $nestedTarget) { next in
            DetailView(target: next)
                .environmentObject(hub)
        }
        .task {
            if targetHubNode.isEmpty {
                targetHubNode = hub.preferredDownloadNodeName.isEmpty
                    ? (hub.hubs.first?.nodeName ?? "")
                    : hub.preferredDownloadNodeName
            }
            await loadAll()
            await pollActiveDownloadOnce()
        }
        .onDisappear {
            downloadPollTask?.cancel()
            downloadPollTask = nil
        }
    }

    private func loadAll() async {
        loading = true
        switch target {
        case .local(let item):
            localItem = item
            if let fetched = try? await hub.loadLocalItemDetail(id: item.id) {
                localItem = fetched.item
                localChildren = fetched.children ?? []
            }
            if let tid = item.tmdbId {
                let mt = item.category == "movie" ? "movie" : "tv"
                detail = try? await hub.loadDetail(mediaType: mt, tmdbId: tid)
            }
        case .discover(let item):
            if let tid = item.tmdbId {
                detail = try? await hub.loadDetail(mediaType: item.mediaType, tmdbId: tid)
                if let loc = detail?.localItem {
                    localItem = loc
                    localChildren = detail?.localEpisodes ?? []
                }
            }
        }

        if let d = detail, d.mediaType == "tv", let firstSeason = d.seasons?.first {
            selectedSeason = firstSeason.seasonNumber
            seasonEpisodes = (try? await hub.loadSeason(tmdbId: d.tmdbId, seasonNumber: firstSeason.seasonNumber)) ?? []
        }
        loading = false
    }

    private func runSmartDownload(overrideQuery: String? = nil, overrideTitle: String? = nil) async {
        downloading = true
        let q = overrideQuery ?? "\(titleText) \(yearText)".trimmingCharacters(in: .whitespaces)
        let t = overrideTitle ?? titleText
        do {
            let res = try await hub.smartDownload(
                mediaType: mediaType,
                title: t,
                query: q,
                preferredNodeName: selectedHubDescriptor?.nodeName
            )
            hub.showToast(res.message)
            startDownloadMonitor(nodeName: res.targetNode)
        } catch {
            hub.showToast(error.localizedDescription)
        }
        downloading = false
    }

    private func fetchReleases() async {
        loadingReleases = true
        let q = "\(titleText) \(yearText)".trimmingCharacters(in: .whitespaces)
        releases = (try? await hub.loadReleases(query: q, mediaType: mediaType, imdbId: detail?.imdbId)) ?? []
        loadingReleases = false
    }

    private func grabExplicit(_ rel: TorrentRelease) async {
        downloading = true
        do {
            let res = try await hub.grabRelease(
                mediaType: mediaType,
                title: rel.title,
                magnetUrl: rel.magnetUrl,
                downloadUrl: rel.downloadUrl,
                preferredNodeName: selectedHubDescriptor?.nodeName
            )
            hub.showToast(res.message)
            startDownloadMonitor(nodeName: res.targetNode)
        } catch {
            hub.showToast(error.localizedDescription)
        }
        downloading = false
    }

    private func startDownloadMonitor(nodeName: String) {
        downloadPollTask?.cancel()
        downloadPollTask = Task {
            for _ in 0..<80 {
                guard !Task.isCancelled else { break }
                await pollActiveDownloadOnce(nodeOverride: nodeName)
                if let dl = activeDownload, (dl.percentDone ?? 0) >= 0.999 {
                    await loadAll()
                    break
                }
                try? await Task.sleep(nanoseconds: 3_000_000_000)
            }
        }
    }

    private func pollActiveDownloadOnce(nodeOverride: String? = nil) async {
        let node = nodeOverride ?? selectedHubDescriptor?.nodeName
        guard let dlPayload = try? await hub.loadDownloads(onNodeName: node) else { return }
        let needles = titleText
            .lowercased()
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { $0.count >= 3 }
        guard !needles.isEmpty else { return }
        if let match = dlPayload.torrents.first(where: { t in
            let lower = t.name.lowercased()
            let hits = needles.filter { lower.contains($0) }.count
            return hits >= min(2, needles.count)
        }) {
            activeDownload = match
            activeDownloadHubLabel = hub.hubs.first(where: { $0.nodeName == node })?.label ?? (hub.activeHub?.label ?? "Hub")
        }
    }
}

// MARK: - Circular Liquid Glass Cast Avatar Card

private struct CastAvatarCard: View {
    let member: CastMember
    let onSelect: () -> Void
    @FocusState private var isFocused: Bool

    var body: some View {
        VStack(spacing: 12) {
            Button(action: onSelect) {
                PosterImageView(urlString: member.photo, fallbackTitle: member.name)
                    .frame(width: 152, height: 152)
                    .clipped()
                    .clipShape(Circle())
                    .overlay(
                        Circle()
                            .strokeBorder(
                                isFocused ? Color.white : Color.white.opacity(0.22),
                                lineWidth: isFocused ? 4 : 1.5
                            )
                    )
                    .shadow(color: isFocused ? Color.white.opacity(0.35) : Color.black.opacity(0.45), radius: isFocused ? 18 : 10, y: 6)
            }
            .buttonStyle(.plain)
            .scaleEffect(isFocused ? 1.09 : 1.0)
            .focused($isFocused)

            VStack(spacing: 3) {
                Text(member.name)
                    .font(.system(size: 18, weight: isFocused ? .bold : .semibold))
                    .foregroundStyle(isFocused ? .white : .white.opacity(0.88))
                    .lineLimit(1)
                if let ch = member.character, !ch.isEmpty {
                    Text(ch)
                        .font(.system(size: 15))
                        .foregroundStyle(.white.opacity(0.58))
                        .lineLimit(1)
                }
            }
            .frame(width: 170)
        }
        .animation(.spring(response: 0.24, dampingFraction: 0.78), value: isFocused)
    }
}
