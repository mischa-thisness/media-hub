import SwiftUI

struct PersonFilmographyView: View {
    @EnvironmentObject private var hub: HubClient
    let member: CastMember

    @State private var filmography: PersonFilmographyResponse?
    @State private var loading = true
    @State private var selectedTarget: DetailTarget?
    @State private var focusedPreview: FocusedPreviewItem?

    var body: some View {
        ZStack {
            AmbientCinemaBackdrop(imageURLString: focusedPreview?.backdrop ?? member.photo)

            ScrollView {
                VStack(alignment: .leading, spacing: 34) {
                    // Actor Header
                    HStack(alignment: .center, spacing: 36) {
                        PosterImageView(urlString: filmography?.photo ?? member.photo, fallbackTitle: member.name)
                            .frame(width: 190, height: 190)
                            .clipped()
                            .clipShape(Circle())
                            .overlay(
                                Circle()
                                    .strokeBorder(
                                        LinearGradient(
                                            colors: [Color.white.opacity(0.45), Color.cyan.opacity(0.35)],
                                            startPoint: .topLeading,
                                            endPoint: .bottomTrailing
                                        ),
                                        lineWidth: 2.5
                                    )
                            )
                            .shadow(color: .black.opacity(0.5), radius: 18, y: 8)

                        VStack(alignment: .leading, spacing: 10) {
                            Text(filmography?.name ?? member.name)
                                .font(.system(size: 44, weight: .heavy))
                                .foregroundStyle(.white)

                            HStack(spacing: 12) {
                                if let known = filmography?.knownFor, !known.isEmpty {
                                    PosterBadge(text: known, icon: "star.fill", style: .info)
                                }
                                if let ch = member.character, !ch.isEmpty {
                                    Text("as \(ch)")
                                        .font(.headline)
                                        .foregroundStyle(.white.opacity(0.72))
                                }
                            }

                            if let bio = filmography?.biography, !bio.isEmpty {
                                Text(bio)
                                    .font(.callout)
                                    .foregroundStyle(.white.opacity(0.80))
                                    .lineLimit(3)
                            }
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 54)

                    if loading {
                        HStack(spacing: 14) {
                            ProgressView()
                            Text("Loading filmography...").foregroundStyle(.white.opacity(0.68))
                        }
                        .padding(.horizontal, 54)
                    } else if let filmography {
                        if !filmography.movies.isEmpty {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("Movies (\(filmography.movies.count))")
                                    .font(.title3.bold())
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 54)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 32) {
                                        ForEach(filmography.movies) { item in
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

                        if !filmography.tv.isEmpty {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("TV Shows (\(filmography.tv.count))")
                                    .font(.title3.bold())
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 54)
                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 32) {
                                        ForEach(filmography.tv) { item in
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
                .padding(.vertical, 48)
            }
        }
        .sheet(item: $selectedTarget) { target in
            DetailView(target: target)
                .environmentObject(hub)
        }
        .task {
            loading = true
            filmography = try? await hub.loadPersonFilmography(personId: member.id)
            if let first = filmography?.movies.first ?? filmography?.tv.first {
                focusedPreview = .from(first)
            }
            loading = false
        }
    }
}
