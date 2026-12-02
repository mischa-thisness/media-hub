import SwiftUI

struct DiscoverView: View {
    @EnvironmentObject private var hub: HubClient
    @State private var category: String = "movies" // movies | tv | curated
    @State private var shelf: String = "trending"
    @State private var items: [DiscoverItem] = []
    @State private var currentPage: Int = 1
    @State private var totalPages: Int = 1
    @State private var loadingMore = false
    @State private var playlists: [CuratedPlaylistSummary] = []
    @State private var activePlaylistId: String = ""
    @State private var curatedItems: [CuratedPlaylistItemView] = []
    @State private var loading = false
    @State private var selectedTarget: DetailTarget?
    @State private var focusedPreview: FocusedPreviewItem?

    private let movieShelves: [(String, String)] = [
        ("trending", "Trending"),
        ("popular", "Popular"),
        ("top_rated", "Top Rated"),
        ("upcoming", "Upcoming"),
        ("action", "Action"),
        ("scifi", "Sci-Fi"),
        ("thriller", "Thriller"),
        ("comedy", "Comedy"),
        ("drama", "Drama"),
        ("horror", "Horror"),
        ("animation", "Animation"),
        ("documentary", "Documentary"),
        ("crime", "Crime"),
        ("fantasy", "Fantasy"),
    ]

    private let tvShelves: [(String, String)] = [
        ("trending", "Trending"),
        ("popular", "Popular"),
        ("on_the_air", "On The Air"),
        ("top_rated", "Top Rated"),
        ("scifi", "Sci-Fi & Fantasy"),
        ("drama", "Drama"),
        ("crime", "Crime"),
        ("comedy", "Comedy"),
        ("action", "Action"),
        ("animation", "Animation"),
        ("documentary", "Documentary"),
        ("mystery", "Mystery"),
    ]

    private let columns = [GridItem(.adaptive(minimum: 240, maximum: 270), spacing: 34)]

    var body: some View {
        NavigationStack {
            ZStack {
                AmbientCinemaBackdrop(imageURLString: focusedPreview?.backdrop)

                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        // Category Selector
                        HStack(spacing: 18) {
                            ForEach([("movies", "Movies", "film"), ("tv", "TV Shows", "tv"), ("curated", "Curated Lists", "list.star")], id: \.0) { id, label, icon in
                                Button {
                                    category = id
                                    shelf = "trending"
                                    Task { await loadCurrent() }
                                } label: {
                                    Label(label, systemImage: icon)
                                        .font(.headline.bold())
                                }
                                .buttonStyle(TvPillButtonStyle(isSelected: category == id))
                            }
                            Spacer()
                            if category != "curated" && !items.isEmpty {
                                Text("\(items.count) titles · Page \(currentPage)")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.white.opacity(0.55))
                            }
                        }
                        .padding(.horizontal, 54)
                        .padding(.vertical, 6)

                        // Shelf / Curated List Strip
                        if category == "curated" {
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 16) {
                                    ForEach(playlists.filter { $0.mediaType == "movie" || $0.mediaType == "tv" || $0.mediaType == "mixed" }) { pl in
                                        Button {
                                            activePlaylistId = pl.id
                                            Task { await loadCuratedDetail(pl.id) }
                                        } label: {
                                            Text(pl.name)
                                                .font(.callout.bold())
                                        }
                                        .buttonStyle(TvPillButtonStyle(isSelected: activePlaylistId == pl.id))
                                    }
                                }
                                .padding(.horizontal, 54)
                                .padding(.vertical, 12)
                            }
                            .scrollClipDisabled()
                        } else {
                            let shelves = category == "tv" ? tvShelves : movieShelves
                            ScrollView(.horizontal, showsIndicators: false) {
                                LazyHStack(spacing: 16) {
                                    ForEach(shelves, id: \.0) { id, label in
                                        Button {
                                            shelf = id
                                            Task { await loadCurrent() }
                                        } label: {
                                            Text(label)
                                                .font(.callout.bold())
                                        }
                                        .buttonStyle(TvPillButtonStyle(isSelected: shelf == id))
                                    }
                                }
                                .padding(.horizontal, 54)
                                .padding(.vertical, 12)
                            }
                            .scrollClipDisabled()
                        }

                        // Dynamic Liquid Glass Focus Preview Bar
                        if let focusedPreview {
                            FocusedHeroStrip(item: focusedPreview)
                                .padding(.horizontal, 54)
                                .padding(.bottom, 4)
                        }

                        // Poster Grid with Infinite Scroll Auto-Load
                        if loading {
                            HStack(spacing: 14) {
                                ProgressView()
                                Text("Loading catalog...").foregroundStyle(.white.opacity(0.68))
                            }
                            .padding(.horizontal, 54)
                            .padding(.top, 40)
                        } else if category == "curated" {
                            LazyVGrid(columns: columns, spacing: 40) {
                                ForEach(curatedItems) { it in
                                    let disc = it.toDiscoverItem()
                                    DiscoverPosterCard(
                                        item: disc,
                                        onSelect: { selectedTarget = .discover(disc) },
                                        onFocus: { focusedPreview = .from(disc) }
                                    )
                                }
                            }
                            .padding(.horizontal, 54)
                            .padding(.top, 12)
                        } else {
                            LazyVGrid(columns: columns, spacing: 40) {
                                ForEach(Array(items.enumerated()), id: \.element.id) { idx, it in
                                    DiscoverPosterCard(
                                        item: it,
                                        onSelect: { selectedTarget = .discover(it) },
                                        onFocus: {
                                            focusedPreview = .from(it)
                                            if idx >= max(0, items.count - 8) {
                                                Task { await loadNextPageIfNeeded() }
                                            }
                                        }
                                    )
                                    .onAppear {
                                        if idx >= max(0, items.count - 6) {
                                            Task { await loadNextPageIfNeeded() }
                                        }
                                    }
                                }
                            }
                            .padding(.horizontal, 54)
                            .padding(.top, 12)

                            if loadingMore {
                                HStack(spacing: 12) {
                                    ProgressView()
                                    Text("Loading more titles...")
                                        .font(.callout.bold())
                                        .foregroundStyle(.white.opacity(0.76))
                                }
                                .padding(.horizontal, 24)
                                .padding(.vertical, 12)
                                .background(Capsule().fill(.ultraThinMaterial))
                                .frame(maxWidth: .infinity)
                                .padding(.top, 16)
                            }
                        }
                    }
                    .padding(.vertical, 30)
                }
            }
            .sheet(item: $selectedTarget) { target in
                DetailView(target: target)
                    .environmentObject(hub)
            }
        }
        .task {
            await loadCurrent()
        }
    }

    private func loadCurrent() async {
        loading = true
        currentPage = 1
        totalPages = 1
        loadingMore = false
        if category == "curated" {
            if playlists.isEmpty {
                playlists = (try? await hub.loadCuratedPlaylists()) ?? []
            }
            let valid = playlists.filter { $0.mediaType == "movie" || $0.mediaType == "tv" || $0.mediaType == "mixed" }
            if activePlaylistId.isEmpty, let first = valid.first {
                activePlaylistId = first.id
            }
            if !activePlaylistId.isEmpty {
                await loadCuratedDetail(activePlaylistId)
            }
        } else {
            let res = try? await hub.loadDiscover(category: category, shelf: shelf, page: 1)
            items = res?.items ?? []
            currentPage = res?.page ?? 1
            totalPages = max(res?.totalPages ?? 1, items.count >= 18 ? 10 : 1)
            if let first = items.first {
                focusedPreview = .from(first)
            }
        }
        loading = false
    }

    private func loadNextPageIfNeeded() async {
        guard category != "curated", !loading, !loadingMore, currentPage < min(totalPages, 12) else { return }
        loadingMore = true
        let nextPage = currentPage + 1
        if let res = try? await hub.loadDiscover(category: category, shelf: shelf, page: nextPage), !res.items.isEmpty {
            let seen = Set(items.map(\.id))
            let fresh = res.items.filter { !seen.contains($0.id) }
            items.append(contentsOf: fresh)
            currentPage = nextPage
            if let tp = res.totalPages { totalPages = tp }
        } else {
            totalPages = currentPage
        }
        loadingMore = false
    }

    private func loadCuratedDetail(_ id: String) async {
        loading = true
        let res = try? await hub.loadCuratedPlaylistItems(id: id)
        curatedItems = res?.items ?? []
        if let first = curatedItems.first {
            focusedPreview = .from(first.toDiscoverItem())
        }
        loading = false
    }
}
