import AVFoundation
import AVKit
import SwiftUI

struct PlayerView: View {
    @EnvironmentObject private var hub: HubClient
    @Environment(\.dismiss) private var dismiss
    let request: PlaybackLaunchRequest

    @State private var player: AVPlayer?
    @State private var syncTask: Task<Void, Never>?
    @State private var lastReportedPos: Int = 0
    @State private var serverStartOffset: Int = 0
    @State private var currentAbsPos: Int = 0

    // In-Player "Up Next" Auto-Play Overlay
    @State private var showUpNextOverlay = false
    @State private var upNextCountdown = 10
    @State private var upNextDismissed = false
    @State private var upNextTimerTask: Task<Void, Never>?

    // In-Player Liquid Glass Status Pill (Audio switch / Subtitle download feedback)
    @State private var hudNotice: String?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            if let player {
                AVPlayerControllerRepresentable(
                    player: player,
                    audioTracks: request.audioTracks,
                    activeAudioIndex: request.activeAudioIndex,
                    hasNextEpisode: !request.isTrailer && request.nextEpisode != nil,
                    allowSubDownload: !request.isTrailer,
                    onSwitchAudio: { idx in
                        Task { await handleAudioSwitch(to: idx) }
                    },
                    onDownloadSubtitles: {
                        Task { await handleAutoSubtitles() }
                    },
                    onPlayNext: {
                        Task { await playNextEpisode() }
                    }
                )
                .ignoresSafeArea()
            } else {
                VStack(spacing: 18) {
                    ProgressView()
                    Text(request.isTrailer ? "Loading Official Trailer..." : "Preparing 4K Stream from \(request.ownerLabel)...")
                        .font(.headline)
                        .foregroundStyle(.white.opacity(0.85))
                }
            }

            // Top-center Liquid Glass HUD Notification
            if let hudNotice {
                VStack {
                    HStack(spacing: 12) {
                        Image(systemName: "sparkles")
                            .foregroundStyle(.cyan)
                        Text(hudNotice)
                            .font(.callout.bold())
                            .foregroundStyle(.white)
                    }
                    .padding(.horizontal, 28)
                    .padding(.vertical, 14)
                    .background(Capsule().fill(.ultraThinMaterial))
                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.28), lineWidth: 1.2))
                    .shadow(color: .black.opacity(0.55), radius: 18, y: 8)
                    .padding(.top, 44)
                    Spacer()
                }
                .transition(.move(edge: .top).combined(with: .opacity))
            }

            // Bottom-Right Apple TV+ "Up Next" Auto-Play Countdown Card
            if showUpNextOverlay, let nextEp = request.nextEpisode {
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        VStack(alignment: .leading, spacing: 14) {
                            HStack(spacing: 10) {
                                PosterBadge(text: "Up Next", icon: "sparkles", style: .hub(isRemote: false))
                                Text("Playing in \(upNextCountdown)s")
                                    .font(.caption.bold())
                                    .foregroundStyle(.white.opacity(0.75))
                            }

                            Text(formatNextEpisodeTitle(nextEp))
                                .font(.title3.bold())
                                .foregroundStyle(.white)
                                .lineLimit(2)

                            HStack(spacing: 14) {
                                Button {
                                    Task { await playNextEpisode() }
                                } label: {
                                    Label("Play Next Now", systemImage: "play.fill")
                                        .font(.callout.bold())
                                }
                                .buttonStyle(TvPillButtonStyle(accent: Color(red: 0.14, green: 0.72, blue: 0.46), prominent: true))

                                Button {
                                    upNextDismissed = true
                                    showUpNextOverlay = false
                                    upNextTimerTask?.cancel()
                                } label: {
                                    Text("Dismiss")
                                        .font(.callout.bold())
                                }
                                .buttonStyle(TvPillButtonStyle())
                            }
                        }
                        .padding(28)
                        .frame(maxWidth: 520, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 26, style: .continuous)
                                .fill(.ultraThinMaterial)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 26, style: .continuous)
                                        .fill(Color(red: 0.06, green: 0.08, blue: 0.16).opacity(0.72))
                                )
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 26, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.32), lineWidth: 1.5)
                        )
                        .shadow(color: .black.opacity(0.65), radius: 28, y: 12)
                        .padding(54)
                    }
                }
                .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .animation(.spring(response: 0.35, dampingFraction: 0.82), value: showUpNextOverlay)
        .animation(.easeOut(duration: 0.25), value: hudNotice)
        .onAppear {
            startPlayer()
        }
        .onDisappear {
            teardownPlayer()
        }
    }

    private func flashHud(_ msg: String) {
        hudNotice = msg
        Task {
            try? await Task.sleep(nanoseconds: 3_200_000_000)
            if hudNotice == msg { hudNotice = nil }
        }
    }

    private func formatNextEpisodeTitle(_ ep: TvNextEpisodeRef) -> String {
        if let s = ep.seasonNum, let e = ep.episodeNum {
            return String(format: "S%02dE%02d · %@", s, e, ep.title)
        }
        return ep.title
    }

    private func startPlayer() {
        if let comps = URLComponents(url: request.streamURL, resolvingAgainstBaseURL: false),
           let s = comps.queryItems?.first(where: { $0.name == "start" })?.value,
           let offset = Int(s) {
            serverStartOffset = offset
        }

        let headers = request.isTrailer ? [:] : ["Authorization": "Bearer \(hub.effectiveToken)"]
        let asset = AVURLAsset(url: request.streamURL, options: headers.isEmpty ? nil : ["AVURLAssetHTTPHeaderFieldsKey": headers])
        let item = AVPlayerItem(asset: asset)

        let titleMeta = AVMutableMetadataItem()
        titleMeta.identifier = .commonIdentifierTitle
        titleMeta.value = request.title as NSString
        item.externalMetadata = [titleMeta]

        let av = AVPlayer(playerItem: item)
        av.allowsExternalPlayback = true
        if !request.isHLS && request.resumeSec > 10 {
            av.seek(to: CMTime(seconds: Double(request.resumeSec), preferredTimescale: 600))
        }
        player = av
        av.play()

        guard !request.isTrailer else { return }

        // Two-way watch progress sync + In-Player "Up Next" Auto-Play detector every 2.5 seconds
        syncTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                guard !Task.isCancelled else { break }
                let curRel = Int(av.currentTime().seconds.isFinite ? av.currentTime().seconds : 0)
                let absPos = max(0, serverStartOffset + curRel)
                currentAbsPos = absPos
                let itemDur = av.currentItem?.duration.seconds ?? 0
                let totalDur = request.durationSec > 0 ? request.durationSec : (itemDur.isFinite ? Int(itemDur) + serverStartOffset : 0)

                if absPos > 5 && abs(absPos - lastReportedPos) >= 2 {
                    lastReportedPos = absPos
                    let nearEnd = totalDur > 60 && (Double(absPos) / Double(totalDur) >= 0.88 || (totalDur >= 1200 && totalDur - absPos <= 180))
                    await hub.reportProgress(
                        itemId: request.itemId,
                        positionSec: nearEnd ? max(absPos, totalDur) : absPos,
                        durationSec: totalDur,
                        completed: nearEnd ? true : nil
                    )
                }

                // Trigger sleek Up Next auto-play overlay inside last 35 seconds of an episode!
                if let _ = request.nextEpisode, !upNextDismissed, !showUpNextOverlay,
                   totalDur > 90, absPos > 30, (totalDur - absPos) <= 35 {
                    triggerUpNextCountdown()
                }
            }
        }
    }

    private func triggerUpNextCountdown() {
        showUpNextOverlay = true
        upNextCountdown = 10
        upNextTimerTask?.cancel()
        upNextTimerTask = Task {
            while upNextCountdown > 0 && !Task.isCancelled && !upNextDismissed {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled && !upNextDismissed else { return }
                upNextCountdown -= 1
            }
            if !Task.isCancelled && !upNextDismissed {
                await playNextEpisode()
            }
        }
    }

    private func handleAudioSwitch(to audioIndex: Int) async {
        let trackLabel = request.audioTracks.first(where: { $0.index == audioIndex })?.label ?? "Track \(audioIndex + 1)"
        flashHud("Switching Audio → \(trackLabel)...")
        let curRel = Int(player?.currentTime().seconds.isFinite == true ? (player?.currentTime().seconds ?? 0) : 0)
        let absPos = max(0, serverStartOffset + curRel)
        player?.pause()
        await hub.reloadStreamAt(request: request, absPositionSec: absPos, audioIndex: audioIndex)
    }

    private func handleAutoSubtitles() async {
        flashHud("Fetching English subtitles via OpenSubtitles...")
        let res = await hub.autoDownloadSubtitles(owningItemId: request.owningItemId, streamBaseURL: request.streamBaseURL)
        if res?.ok == true {
            flashHud("Subtitles ready (\(res?.label ?? "English")) · Reloading...")
            let curRel = Int(player?.currentTime().seconds.isFinite == true ? (player?.currentTime().seconds ?? 0) : 0)
            let absPos = max(0, serverStartOffset + curRel)
            player?.pause()
            await hub.reloadStreamAt(request: request, absPositionSec: absPos, audioIndex: request.activeAudioIndex)
        } else {
            flashHud(res?.error ?? "No matching subtitles found on OpenSubtitles")
        }
    }

    private func playNextEpisode() async {
        guard let nextEp = request.nextEpisode else { return }
        upNextTimerTask?.cancel()
        showUpNextOverlay = false
        player?.pause()
        let nextTitle = formatNextEpisodeTitle(nextEp)
        await hub.startPlayback(itemId: nextEp.id, title: nextTitle, subtitle: "Up Next", resumeSec: 0)
    }

    private func teardownPlayer() {
        syncTask?.cancel()
        syncTask = nil
        upNextTimerTask?.cancel()
        upNextTimerTask = nil
        if let av = player {
            let curRel = Int(av.currentTime().seconds.isFinite ? av.currentTime().seconds : 0)
            let absPos = max(0, serverStartOffset + curRel)
            let totalDur = request.durationSec
            av.pause()
            if !request.isTrailer && absPos > 5 {
                let nearEnd = totalDur > 60 && (Double(absPos) / Double(totalDur) >= 0.88 || (totalDur >= 1200 && totalDur - absPos <= 180))
                Task {
                    await hub.reportProgress(
                        itemId: request.itemId,
                        positionSec: nearEnd ? max(absPos, totalDur) : absPos,
                        durationSec: totalDur,
                        completed: nearEnd ? true : nil
                    )
                }
            }
        }
        player = nil
    }
}

private struct AVPlayerControllerRepresentable: UIViewControllerRepresentable {
    let player: AVPlayer
    let audioTracks: [TvAudioTrack]
    let activeAudioIndex: Int
    let hasNextEpisode: Bool
    let allowSubDownload: Bool
    let onSwitchAudio: (Int) -> Void
    let onDownloadSubtitles: () -> Void
    let onPlayNext: () -> Void

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let vc = AVPlayerViewController()
        vc.player = player
        vc.showsPlaybackControls = true
        vc.transportBarCustomMenuItems = buildCustomMenuItems()
        return vc
    }

    func updateUIViewController(_ uiViewController: AVPlayerViewController, context: Context) {
        if uiViewController.player !== player {
            uiViewController.player = player
        }
        uiViewController.transportBarCustomMenuItems = buildCustomMenuItems()
    }

    private func buildCustomMenuItems() -> [UIMenuElement] {
        var items: [UIMenuElement] = []

        if audioTracks.count > 1 {
            let actions = audioTracks.map { track in
                UIAction(
                    title: track.label,
                    state: track.index == activeAudioIndex ? .on : .off
                ) { _ in
                    onSwitchAudio(track.index)
                }
            }
            let audioMenu = UIMenu(
                title: "Audio Track",
                image: UIImage(systemName: "waveform"),
                children: actions
            )
            items.append(audioMenu)
        }

        if allowSubDownload {
            let subAction = UIAction(
                title: "Download Subtitles",
                image: UIImage(systemName: "captions.bubble.fill")
            ) { _ in
                onDownloadSubtitles()
            }
            items.append(subAction)
        }

        if hasNextEpisode {
            let nextAction = UIAction(
                title: "Next Episode",
                image: UIImage(systemName: "forward.end.fill")
            ) { _ in
                onPlayNext()
            }
            items.append(nextAction)
        }

        return items
    }
}
