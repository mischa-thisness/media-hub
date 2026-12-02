import SwiftUI

enum DetailTarget: Identifiable, Hashable {
    case discover(DiscoverItem)
    case local(LocalMediaItem)

    var id: String {
        switch self {
        case .discover(let d): return "d-\(d.id)"
        case .local(let l): return "l-\(l.id)"
        }
    }
}

struct HomeView: View {
    @EnvironmentObject private var hub: HubClient
    @State private var home: HomePayload?
    @State private var loading = true
    @State private var errorText: String?
    @State private var selectedChannel = "netflix"
    @State private var channelItems: [DiscoverItem] = []
    @State private var selectedTarget: DetailTarget?
    @State private var focusedPreview: FocusedPreviewItem?

    private let channels = [
        ("netflix", "Netflix"),
        ("max", "HBO Max"),
        ("apple", "Apple TV+"),
        ("disney", "Disney+"),
        ("prime", "Prime Video"),
        ("hulu", "Hulu"),
        ("paramount", "Paramount+"),
        ("crunchyroll", "Crunchyroll"),
        ("mubi", "MUBI"),
        ("criterion", "Criterion"),
    ]

    var body: some View {
        NavigationStack {
            ZStack {
                AmbientCinemaBackdrop(imageURLString: focusedPreview?.backdrop)

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 32) {
                        // Top Header + Live Connection Pill
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Up Next & Continue Watching")
                                    .font(.title2.bold())
                                    .foregroundStyle(.white)
                                if let active = hub.activeHub {
                                    Text("Connected to \(active.label) · \(hub.activeTransportLabel)")
                                        .font(.caption)
                                        .foregroundStyle(.white.opacity(0.64))
                                }
                            }
                            Spacer()
                            Button {
                                Task { await refreshHome() }
                            } label: {
                                Label("Refresh", systemImage: "arrow.clockwise")
                                    .font(.callout.bold())
                            }
                            .buttonStyle(TvPillButtonStyle())
                        }
                        .padding(.horizontal, 54)

                        // Dynamic Liquid Glass Focus Preview Bar (Apple TV+ ambient feel!)
                        if let focusedPreview {
                            FocusedHeroStrip(item: focusedPreview)
                                .padding(.horizontal, 54)
                        }

                        if loading && home == nil {
                            HStack(spacing: 14) {
                                ProgressView()
                                Text("Loading MediaHub...").foregroundStyle(.white.opacity(0.68))
                            }
                            .padding(.horizontal, 54)
                        } else if let errorText, home == nil {
                            VStack(alignment: .leading, spacing: 14) {
                                Text("Could not connect to MediaHub: \(errorText)")
                                    .foregroundStyle(.red)
                                Button("Retry Connection") {
                                    Task {
                                        await hub.reconnectBestHub()
                                        await refreshHome()
                                    }
                                }
                                .buttonStyle(TvPillButtonStyle(prominent: true))
                            }
                            .padding(.horizontal, 54)
                        }

                        if let home {
                            // 1. Up Next & Continue Watching
                            if !home.continueWatching.isEmpty {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 34) {
                                        ForEach(home.continueWatching) { item in
                                            UpNextCard(
                                                item: item,
                                                onPlay: {
                                                    Task {
                                                        let title = item.extra?.showTitle.map { "\($0) — \(item.title)" } ?? item.title
                                                        await hub.startPlayback(
                                                            itemId: item.id,
                                                            title: title,
                                                            subtitle: item.displaySubtitle,
                                                            resumeSec: item.positionSec ?? 0
                                                        )
                                                    }
                                                },
                                                onMarkWatched: {
                                                    Task {
                                                        try? await hub.markWatched(itemId: item.id, watched: true)
                                                        hub.showToast("Marked \"\(item.title)\" watched")
                                                        await refreshHome()
                                                    }
                                                },
                                                onFocus: {
                                                    focusedPreview = .from(item)
                                                }
                                            )
                                        }
                                    }
                                    .padding(.horizontal, 54)
                                    .padding(.vertical, 20)
                                }
                                .scrollClipDisabled()
                            } else {
                                Text("You’re all caught up — pick a movie or show below or browse Discover.")
                                    .font(.callout)
                                    .foregroundStyle(.white.opacity(0.68))
                                    .padding(.horizontal, 54)
                            }

                            // 2. In Your Library (Ready to Watch across Legion + MacBook Pro!)
                            let readyLib = home.myLibrary.filter { !$0.isFullyWatched && $0.filesRemoved != true }
                            let shownLib = readyLib.isEmpty ? home.myLibrary : readyLib
                            if !shownLib.isEmpty {
                                VStack(alignment: .leading, spacing: 10) {
                                    Text("In Your Library (\(shownLib.count))")
                                        .font(.title3.bold())
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 54)
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 32) {
                                            ForEach(shownLib) { item in
                                                LocalPosterCard(
                                                    item: item,
                                                    onSelect: { selectedTarget = .local(item) },
                                                    onFocus: { focusedPreview = .from(item) }
                                                )
                                            }
                                        }
                                        .padding(.horizontal, 54)
                                        .padding(.vertical, 22)
                                    }
                                    .scrollClipDisabled()
                                }
                            }

                            // 3. Streaming Channels Strip
                            VStack(alignment: .leading, spacing: 10) {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 16) {
                                        ForEach(channels, id: \.0) { id, label in
                                            Button {
                                                selectedChannel = id
                                                Task {
                                                    channelItems = (try? await hub.loadChannel(id)) ?? []
                                                }
                                            } label: {
                                                Text(label)
                                                    .font(.callout.bold())
                                            }
                                            .buttonStyle(TvPillButtonStyle(isSelected: selectedChannel == id))
                                        }
                                    }
                                    .padding(.horizontal, 54)
                                    .padding(.vertical, 14)
                                }
                                .scrollClipDisabled()

                                if !channelItems.isEmpty {
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 32) {
                                            ForEach(channelItems) { item in
                                                DiscoverPosterCard(
                                                    item: item,
                                                    onSelect: { selectedTarget = .discover(item) },
                                                    onFocus: { focusedPreview = .from(item) }
                                                )
                                            }
                                        }
                                        .padding(.horizontal, 54)
                                        .padding(.vertical, 22)
                                    }
                                    .scrollClipDisabled()
                                }
                            }

                            // 4. Trending Movies & Trending TV
                            ForEach(home.rows.filter { $0.mediaType == "movie" || $0.mediaType == "tv" }) { row in
                                VStack(alignment: .leading, spacing: 10) {
                                    Text(row.title)
                                        .font(.title3.bold())
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 54)
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 32) {
                                            ForEach(row.items) { item in
                                                DiscoverPosterCard(
                                                    item: item,
                                                    onSelect: { selectedTarget = .discover(item) },
                                                    onFocus: { focusedPreview = .from(item) }
                                                )
                                            }
                                        }
                                        .padding(.horizontal, 54)
                                        .padding(.vertical, 22)
                                    }
                                    .scrollClipDisabled()
                                }
                            }
                        }
                    }
                    .padding(.vertical, 32)
                }
            }
            .sheet(item: $selectedTarget) { target in
                DetailView(target: target)
                    .environmentObject(hub)
            }
        }
        .task {
            await refreshHome()
        }
    }

    private func refreshHome() async {
        loading = true
        errorText = nil
        do {
            let payload = try await hub.loadHome()
            home = payload
            if channelItems.isEmpty, let def = payload.defaultChannel?.items {
                channelItems = def
            }
            if focusedPreview == nil {
                if let firstUp = payload.continueWatching.first {
                    focusedPreview = .from(firstUp)
                } else if let firstLib = payload.myLibrary.first {
                    focusedPreview = .from(firstLib)
                } else if let firstTrend = payload.rows.first?.items.first {
                    focusedPreview = .from(firstTrend)
                }
            }
        } catch {
            errorText = error.localizedDescription
        }
        loading = false
    }
}
