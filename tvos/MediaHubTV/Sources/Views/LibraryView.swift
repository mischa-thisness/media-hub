import SwiftUI

struct LibraryView: View {
    @EnvironmentObject private var hub: HubClient
    @State private var items: [LocalMediaItem] = []
    @State private var filter: String = "all" // all | ready | watched
    @State private var loading = false
    @State private var selectedTarget: DetailTarget?

    private let columns = [GridItem(.adaptive(minimum: 240, maximum: 270), spacing: 34)]

    var body: some View {
        NavigationStack {
            ZStack {
                CinemaCanvas()

                ScrollView {
                    VStack(alignment: .leading, spacing: 26) {
                        let activeItems = items.filter { !$0.isFullyWatched && $0.filesRemoved != true }
                        let watchedItems = items.filter { $0.isFullyWatched || $0.filesRemoved == true }

                        HStack(spacing: 16) {
                            Text("Library")
                                .font(.title2.bold())
                                .foregroundStyle(.white)
                            Spacer()
                            ForEach([
                                ("all", "All (\(items.count))"),
                                ("ready", "To Watch (\(activeItems.count))"),
                                ("watched", "Watched (\(watchedItems.count))"),
                            ], id: \.0) { id, label in
                                Button {
                                    filter = id
                                } label: {
                                    Text(label)
                                        .font(.callout.bold())
                                }
                                .buttonStyle(TvPillButtonStyle(isSelected: filter == id))
                            }
                            Button {
                                Task { await refreshLibrary() }
                            } label: {
                                Label("Refresh", systemImage: "arrow.clockwise")
                                    .font(.callout.bold())
                            }
                            .buttonStyle(TvPillButtonStyle())
                        }
                        .padding(.horizontal, 54)
                        .padding(.vertical, 8)

                        if loading && items.isEmpty {
                            HStack(spacing: 14) {
                                ProgressView()
                                Text("Loading federated library...").foregroundStyle(.white.opacity(0.65))
                            }
                            .padding(.horizontal, 54)
                        } else if items.isEmpty {
                            Text("Nothing in your library yet — browse Discover to download movies or TV shows to Legion or MacBook.")
                                .foregroundStyle(.white.opacity(0.65))
                                .padding(.horizontal, 54)
                        } else if filter == "all" {
                            if !activeItems.isEmpty {
                                LazyVGrid(columns: columns, spacing: 40) {
                                    ForEach(activeItems) { item in
                                        LocalPosterCard(item: item) { selectedTarget = .local(item) }
                                    }
                                }
                                .padding(.horizontal, 54)
                                .padding(.top, 10)
                            }

                            if !watchedItems.isEmpty {
                                Rectangle()
                                    .fill(Color.white.opacity(0.10))
                                    .frame(height: 1)
                                    .padding(.horizontal, 54)
                                    .padding(.vertical, 8)
                                VStack(alignment: .leading, spacing: 18) {
                                    HStack(spacing: 10) {
                                        Image(systemName: "checkmark.circle.fill")
                                            .foregroundStyle(Color(red: 0.26, green: 0.92, blue: 0.62))
                                        Text("Watched (\(watchedItems.count))")
                                            .foregroundStyle(.white)
                                    }
                                    .font(.title3.bold())
                                    .padding(.horizontal, 54)
                                    LazyVGrid(columns: columns, spacing: 40) {
                                        ForEach(watchedItems) { item in
                                            LocalPosterCard(item: item) { selectedTarget = .local(item) }
                                        }
                                    }
                                    .padding(.horizontal, 54)
                                }
                            }
                        } else {
                            let shown = filter == "ready" ? activeItems : watchedItems
                            LazyVGrid(columns: columns, spacing: 40) {
                                ForEach(shown) { item in
                                    LocalPosterCard(item: item) { selectedTarget = .local(item) }
                                }
                            }
                            .padding(.horizontal, 54)
                            .padding(.top, 10)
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
            await refreshLibrary()
        }
    }

    private func refreshLibrary() async {
        loading = true
        items = (try? await hub.loadLibrary(tab: "video")) ?? []
        loading = false
    }
}
