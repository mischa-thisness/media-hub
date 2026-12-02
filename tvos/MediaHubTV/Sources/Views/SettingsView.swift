import SwiftUI

struct SettingsView: View {
    @EnvironmentObject private var hub: HubClient
    @State private var checking = false

    var body: some View {
        NavigationStack {
            ZStack {
                CinemaCanvas()

                ScrollView {
                    VStack(alignment: .leading, spacing: 28) {
                        Text("MediaHub TV Settings")
                            .font(.title2.bold())
                            .foregroundStyle(.white)

                        // Active Hub & Failover Nodes
                        VStack(alignment: .leading, spacing: 14) {
                            Text("Paired MediaHub Nodes (Primary → Failover)")
                                .font(.headline)
                                .foregroundStyle(.white.opacity(0.85))

                            ForEach(hub.hubs) { node in
                                let isActive = hub.activeHub?.nodeName == node.nodeName
                                HStack {
                                    VStack(alignment: .leading, spacing: 6) {
                                        HStack(spacing: 10) {
                                            Text(node.label)
                                                .font(.headline.bold())
                                                .foregroundStyle(.white)
                                            PosterBadge(
                                                text: node.role.capitalized,
                                                icon: nil,
                                                style: node.role == "primary" ? .hub(isRemote: false) : .muted
                                            )
                                            if isActive {
                                                PosterBadge(
                                                    text: "Active · \(hub.activeTransportLabel)",
                                                    icon: "checkmark.circle.fill",
                                                    style: .watched
                                                )
                                            }
                                        }
                                        if let lan = node.lanUrl {
                                            Text("Home LAN: \(lan)").font(.caption).foregroundStyle(.white.opacity(0.65))
                                        }
                                        if let ts = node.tailscaleUrl {
                                            Text("Tailscale: \(ts)").font(.caption).foregroundStyle(.white.opacity(0.65))
                                        }
                                    }
                                    Spacer()
                                }
                                .padding(22)
                                .background(Color.white.opacity(0.06))
                                .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color.white.opacity(0.10), lineWidth: 1))
                                .cornerRadius(16)
                            }
                        }

                        // Playback Preference
                        Toggle(isOn: $hub.preferInfuse) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Prefer Infuse External Player (if installed)")
                                    .font(.headline)
                                    .foregroundStyle(.white)
                                Text("Default OFF uses MediaHub’s built-in native 4K HDR AVPlayer + Zero-Transcode HLS Remux with automatic watch-progress sync.")
                                    .font(.caption)
                                    .foregroundStyle(.white.opacity(0.68))
                            }
                        }
                        .padding(22)
                        .background(Color.white.opacity(0.06))
                        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color.white.opacity(0.10), lineWidth: 1))
                        .cornerRadius(16)

                        // Actions
                        HStack(spacing: 20) {
                            Button {
                                checking = true
                                Task {
                                    await hub.reconnectBestHub()
                                    checking = false
                                    hub.showToast("Connected to \(hub.activeHub?.label ?? "MediaHub") (\(hub.activeTransportLabel))")
                                }
                            } label: {
                                HStack(spacing: 10) {
                                    if checking { ProgressView() }
                                    Label("Reconnect Fastest Hub", systemImage: "wifi")
                                        .font(.callout.bold())
                                }
                            }
                            .buttonStyle(TvPillButtonStyle(prominent: true))

                            Button {
                                hub.unpair()
                            } label: {
                                Label("Unpair Apple TV", systemImage: "trash")
                                    .font(.callout.bold())
                            }
                            .buttonStyle(TvPillButtonStyle(prominent: true, destructive: true))
                        }
                    }
                    .padding(54)
                }
            }
        }
    }
}
