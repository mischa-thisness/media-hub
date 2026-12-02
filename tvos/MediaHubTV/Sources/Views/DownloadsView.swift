import SwiftUI

struct DownloadsView: View {
    @EnvironmentObject private var hub: HubClient
    @State private var downloads: DownloadsPayload?
    @State private var loading = false

    var body: some View {
        NavigationStack {
            ZStack {
                CinemaCanvas()

                ScrollView {
                    VStack(alignment: .leading, spacing: 26) {
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Transmission Download Queue")
                                    .font(.title2.bold())
                                    .foregroundStyle(.white)
                                Text("Hub: \(hub.activeHub?.label ?? "MediaHub") · ↓ \(Formatters.bytes(downloads?.downloadSpeed ?? 0))/s")
                                    .font(.callout)
                                    .foregroundStyle(.white.opacity(0.65))
                            }
                            Spacer()
                            Button {
                                Task { await refresh() }
                            } label: {
                                Label("Refresh", systemImage: "arrow.clockwise")
                                    .font(.callout.bold())
                            }
                            .buttonStyle(TvPillButtonStyle())
                        }
                        .padding(.horizontal, 54)

                        if loading && downloads == nil {
                            ProgressView().padding(.horizontal, 54)
                        } else if let list = downloads?.torrents, !list.isEmpty {
                            VStack(spacing: 18) {
                                ForEach(list) { t in
                                    let pct = Int(round((t.percentDone ?? 0) * 100))
                                    let isPaused = (t.status ?? 0) == 0
                                    HStack(spacing: 24) {
                                        VStack(alignment: .leading, spacing: 8) {
                                            Text(t.name)
                                                .font(.headline.bold())
                                                .foregroundStyle(.white)
                                                .lineLimit(1)
                                            Text("\(pct)% · \(t.stateLabel ?? "") · \(Formatters.bytes(t.totalSize ?? 0)) · ↓ \(Formatters.bytes(t.rateDownload ?? 0))/s · \(t.peersConnected ?? 0) peers")
                                                .font(.caption)
                                                .foregroundStyle(.white.opacity(0.68))
                                            ProgressView(value: Double(pct), total: 100)
                                                .tint(.cyan)
                                        }
                                        Spacer()
                                        Button {
                                            Task {
                                                try? await hub.controlDownload(id: t.id, action: isPaused ? "resume" : "pause")
                                                await refresh()
                                            }
                                        } label: {
                                            Label(isPaused ? "Resume" : "Pause", systemImage: isPaused ? "play.fill" : "pause.fill")
                                                .font(.callout.bold())
                                        }
                                        .buttonStyle(TvPillButtonStyle(isSelected: isPaused))
                                    }
                                    .padding(24)
                                    .background(Color.white.opacity(0.06))
                                    .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.white.opacity(0.10), lineWidth: 1))
                                    .cornerRadius(18)
                                }
                            }
                            .padding(.horizontal, 54)
                        } else {
                            Text("Queue is clear — select any movie or TV show in Discover and click Download to queue it on Legion or MacBook.")
                                .font(.callout)
                                .foregroundStyle(.white.opacity(0.68))
                                .padding(36)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color.white.opacity(0.05))
                                .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.white.opacity(0.10), lineWidth: 1))
                                .cornerRadius(18)
                                .padding(.horizontal, 54)
                        }
                    }
                    .padding(.vertical, 32)
                }
            }
        }
        .task {
            await refresh()
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                if !Task.isCancelled {
                    await refresh()
                }
            }
        }
    }

    private func refresh() async {
        loading = true
        downloads = try? await hub.loadDownloads()
        loading = false
    }
}
