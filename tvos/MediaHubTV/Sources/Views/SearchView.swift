import SwiftUI

struct SearchView: View {
    @EnvironmentObject private var hub: HubClient
    @State private var query = ""
    @State private var result: OmniSearchResponse?
    @State private var searching = false
    @State private var selectedTarget: DetailTarget?

    var body: some View {
        NavigationStack {
            ZStack {
                CinemaCanvas()

                ScrollView {
                    VStack(alignment: .leading, spacing: 30) {
                        if searching {
                            HStack(spacing: 12) {
                                ProgressView()
                                Text("Searching Library, Movies & TV...").foregroundStyle(.white.opacity(0.68))
                            }
                            .padding(.horizontal, 54)
                        } else if let res = result {
                            if let local = res.local, !local.isEmpty {
                                VStack(alignment: .leading, spacing: 12) {
                                    Text("In Your Library (\(local.count))")
                                        .font(.title3.bold())
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 54)
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 32) {
                                            ForEach(local) { item in
                                                LocalPosterCard(item: item) { selectedTarget = .local(item) }
                                            }
                                        }
                                        .padding(.horizontal, 54)
                                        .padding(.vertical, 22)
                                    }
                                    .scrollClipDisabled()
                                }
                            }

                            if let movies = res.movies, !movies.isEmpty {
                                VStack(alignment: .leading, spacing: 12) {
                                    Text("Movies (\(movies.count))")
                                        .font(.title3.bold())
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 54)
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 32) {
                                            ForEach(movies) { item in
                                                DiscoverPosterCard(item: item) { selectedTarget = .discover(item) }
                                            }
                                        }
                                        .padding(.horizontal, 54)
                                        .padding(.vertical, 22)
                                    }
                                    .scrollClipDisabled()
                                }
                            }

                            if let tv = res.tv, !tv.isEmpty {
                                VStack(alignment: .leading, spacing: 12) {
                                    Text("TV Shows (\(tv.count))")
                                        .font(.title3.bold())
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 54)
                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 32) {
                                            ForEach(tv) { item in
                                                DiscoverPosterCard(item: item) { selectedTarget = .discover(item) }
                                            }
                                        }
                                        .padding(.horizontal, 54)
                                        .padding(.vertical, 22)
                                    }
                                    .scrollClipDisabled()
                                }
                            }
                        } else {
                            Text("Use Siri voice dictation or the remote keyboard to search your Library, Movies, and TV Shows.")
                                .font(.callout)
                                .foregroundStyle(.white.opacity(0.68))
                                .padding(.horizontal, 54)
                                .padding(.top, 24)
                        }
                    }
                    .padding(.vertical, 28)
                }
            }
            .searchable(text: $query, prompt: "Search movies, shows, or your library...")
            .onSubmit(of: .search) {
                Task { await runSearch() }
            }
            .onChange(of: query) { _, newVal in
                let trimmed = newVal.trimmingCharacters(in: .whitespaces)
                guard trimmed.count >= 2 else { return }
                Task {
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    if query.trimmingCharacters(in: .whitespaces) == trimmed {
                        await runSearch()
                    }
                }
            }
            .sheet(item: $selectedTarget) { target in
                DetailView(target: target)
                    .environmentObject(hub)
            }
        }
    }

    private func runSearch() async {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return }
        searching = true
        result = try? await hub.omniSearch(q)
        searching = false
    }
}
