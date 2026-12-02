import SwiftUI

// MARK: - True OLED Cinema Background & Dynamic Ambient Focus Backdrop

struct CinemaCanvas: View {
    var body: some View {
        ZStack {
            LinearGradient(
                colors: [
                    Color(red: 0.028, green: 0.036, blue: 0.072),
                    Color(red: 0.048, green: 0.064, blue: 0.120),
                    Color(red: 0.020, green: 0.026, blue: 0.050),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            RadialGradient(
                colors: [
                    Color(red: 0.34, green: 0.40, blue: 0.98).opacity(0.20),
                    Color(red: 0.14, green: 0.72, blue: 0.98).opacity(0.08),
                    .clear,
                ],
                center: .top,
                startRadius: 20,
                endRadius: 920
            )
        }
        .ignoresSafeArea()
    }
}

struct AmbientCinemaBackdrop: View {
    @EnvironmentObject private var hub: HubClient
    let imageURLString: String?

    var body: some View {
        ZStack {
            CinemaCanvas()

            if let url = hub.resolveImageURL(imageURLString) {
                AsyncImage(url: url) { phase in
                    if case .success(let img) = phase {
                        img
                            .resizable()
                            .scaledToFill()
                            .blur(radius: 34)
                            .saturation(1.25)
                            .opacity(0.38)
                            .transition(.opacity.animation(.easeInOut(duration: 0.45)))
                    }
                }
                .id(url.absoluteString)
                .ignoresSafeArea()
            }

            // Deep Apple TV+ cinema scrim so text & posters pop razor-sharp
            LinearGradient(
                colors: [
                    Color(red: 0.03, green: 0.04, blue: 0.08).opacity(0.42),
                    Color(red: 0.03, green: 0.04, blue: 0.08).opacity(0.76),
                    Color(red: 0.02, green: 0.026, blue: 0.052).opacity(0.96),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()
        }
        .animation(.easeInOut(duration: 0.45), value: imageURLString)
    }
}

// MARK: - Floating Liquid Glass Focus Preview Banner

struct FocusedHeroStrip: View {
    @EnvironmentObject private var hub: HubClient
    let item: FocusedPreviewItem?

    var body: some View {
        if let item {
            HStack(spacing: 24) {
                // Crisp mini poster/art preview inside glass bar
                PosterImageView(urlString: item.backdrop ?? item.poster, fallbackTitle: item.title)
                    .frame(width: 196, height: 112)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(Color.white.opacity(0.24), lineWidth: 1)
                    )
                    .shadow(color: .black.opacity(0.4), radius: 10, y: 4)

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 12) {
                        Text(item.title)
                            .font(.system(size: 30, weight: .heavy))
                            .foregroundStyle(.white)
                            .lineLimit(1)

                        if let year = item.year, !year.isEmpty {
                            Text(year)
                                .font(.system(size: 18, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.68))
                        }

                        if let rating = item.rating, rating > 0 {
                            PosterBadge(text: String(format: "%.1f", rating), icon: "star.fill", style: .rating)
                        }

                        if let badge = item.badgeText, !badge.isEmpty {
                            PosterBadge(
                                text: item.isWatched ? "Watched" : MediaHubFormatting.compactNodeLabel(badge),
                                icon: item.isWatched ? "checkmark.circle.fill" : (item.isRemote ? "laptopcomputer" : "sparkles"),
                                style: item.isWatched ? .watched : .hub(isRemote: item.isRemote)
                            )
                        }

                        Spacer(minLength: 0)
                    }

                    if let overview = item.overview, !overview.isEmpty {
                        Text(overview)
                            .font(.system(size: 19, weight: .regular))
                            .foregroundStyle(.white.opacity(0.78))
                            .lineLimit(2)
                    } else if let sub = item.subtitle, !sub.isEmpty {
                        Text(sub)
                            .font(.system(size: 19, weight: .medium))
                            .foregroundStyle(.white.opacity(0.74))
                            .lineLimit(2)
                    }
                }
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 16)
            .background(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .fill(.ultraThinMaterial)
                    .overlay(
                        RoundedRectangle(cornerRadius: 24, style: .continuous)
                            .fill(
                                LinearGradient(
                                    colors: [
                                        Color(red: 0.14, green: 0.18, blue: 0.34).opacity(0.50),
                                        Color(red: 0.05, green: 0.07, blue: 0.14).opacity(0.62),
                                    ],
                                    startPoint: .topLeading,
                                    endPoint: .bottomTrailing
                                )
                            )
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 24, style: .continuous)
                    .strokeBorder(
                        LinearGradient(
                            colors: [Color.white.opacity(0.34), Color.cyan.opacity(0.18), Color.white.opacity(0.06)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        ),
                        lineWidth: 1.2
                    )
            )
            .shadow(color: .black.opacity(0.42), radius: 22, y: 10)
            .animation(.easeOut(duration: 0.22), value: item.id)
        }
    }
}

// MARK: - Liquid Glass Focus-Safe tvOS Pill & Action Button Style (Zero White-on-White!)

struct TvPillButtonStyle: ButtonStyle {
    var isSelected: Bool = false
    var accent: Color = Color(red: 0.34, green: 0.38, blue: 0.96)
    var prominent: Bool = false
    var destructive: Bool = false
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        TvPillButtonBody(
            configuration: configuration,
            isSelected: isSelected,
            accent: destructive ? Color(red: 0.86, green: 0.22, blue: 0.28) : accent,
            prominent: prominent,
            compact: compact
        )
    }

    private struct TvPillButtonBody: View {
        @Environment(\.isFocused) private var isFocused
        @Environment(\.isEnabled) private var isEnabled
        let configuration: Configuration
        let isSelected: Bool
        let accent: Color
        let prominent: Bool
        let compact: Bool

        private var textColor: Color {
            if !isEnabled {
                return Color.white.opacity(0.35)
            }
            if isFocused {
                return Color(red: 0.04, green: 0.06, blue: 0.11)
            }
            return Color.white.opacity(isSelected || prominent ? 1.0 : 0.92)
        }

        var body: some View {
            configuration.label
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .foregroundStyle(textColor)
                .padding(.horizontal, compact ? 18 : 24)
                .padding(.vertical, compact ? 9 : 12)
                .background(pillBackground)
                .overlay(
                    Capsule()
                        .strokeBorder(borderGradient, lineWidth: isFocused ? 2.5 : 1.25)
                )
                .shadow(
                    color: isFocused
                        ? Color.white.opacity(0.38)
                        : ((isSelected || prominent) ? accent.opacity(0.42) : Color.black.opacity(0.22)),
                    radius: isFocused ? 18 : 10,
                    y: isFocused ? 7 : 4
                )
                .scaleEffect(configuration.isPressed ? 0.95 : (isFocused ? 1.075 : 1.0))
                .animation(.spring(response: 0.24, dampingFraction: 0.78), value: isFocused)
                .animation(.easeOut(duration: 0.10), value: configuration.isPressed)
        }

        @ViewBuilder
        private var pillBackground: some View {
            if !isEnabled {
                Capsule().fill(Color.white.opacity(0.06))
            } else if isFocused {
                Capsule().fill(Color.white)
            } else if isSelected || prominent {
                Capsule()
                    .fill(
                        LinearGradient(
                            colors: [accent, accent.opacity(0.76)],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                    )
            } else {
                Capsule()
                    .fill(.ultraThinMaterial)
                    .overlay(Capsule().fill(Color.white.opacity(0.07)))
            }
        }

        private var borderGradient: LinearGradient {
            if isFocused {
                return LinearGradient(colors: [.white, .white], startPoint: .top, endPoint: .bottom)
            }
            if isSelected || prominent {
                return LinearGradient(
                    colors: [Color.white.opacity(0.48), Color.cyan.opacity(0.28), Color.white.opacity(0.12)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
            }
            return LinearGradient(
                colors: [Color.white.opacity(0.30), Color.white.opacity(0.10)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        }
    }
}

// MARK: - Focus-Safe Liquid Glass Row Card Style (Releases, Episodes, Hub Picker)

struct TvRowCardStyle: ButtonStyle {
    var isSelected: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        TvRowCardBody(configuration: configuration, isSelected: isSelected)
    }

    private struct TvRowCardBody: View {
        @Environment(\.isFocused) private var isFocused
        let configuration: Configuration
        let isSelected: Bool

        var body: some View {
            configuration.label
                .foregroundStyle(isFocused ? Color(red: 0.04, green: 0.06, blue: 0.11) : Color.white)
                .background(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .fill(
                            isFocused
                                ? Color.white
                                : (isSelected ? Color(red: 0.24, green: 0.30, blue: 0.80).opacity(0.42) : Color.white.opacity(0.08))
                        )
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .strokeBorder(
                            isFocused
                                ? Color.white
                                : (isSelected ? Color.cyan.opacity(0.65) : Color.white.opacity(0.16)),
                            lineWidth: isFocused ? 2.5 : 1.2
                        )
                )
                .shadow(color: isFocused ? Color.white.opacity(0.28) : Color.black.opacity(0.25), radius: 16, y: 7)
                .scaleEffect(configuration.isPressed ? 0.985 : (isFocused ? 1.025 : 1.0))
                .animation(.spring(response: 0.24, dampingFraction: 0.80), value: isFocused)
        }
    }
}

// MARK: - Compact Node Name & Single-Line Glass Poster Badges

enum MediaHubFormatting {
    static func compactNodeLabel(_ raw: String?) -> String {
        guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return "Library"
        }
        let cleaned = raw
            .replacingOccurrences(of: " (Win)", with: "")
            .replacingOccurrences(of: " (Mac)", with: "")
            .replacingOccurrences(of: " Pro", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.count <= 10 { return cleaned }
        return String(cleaned.prefix(10))
    }
}

struct PosterBadge: View {
    enum Style {
        case watched
        case hub(isRemote: Bool)
        case rating
        case muted
        case info
    }

    let text: String
    let icon: String?
    let style: Style

    var body: some View {
        HStack(spacing: 5) {
            if let icon {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(iconColor)
            }
            Text(text)
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(textColor)
                .lineLimit(1)
        }
        .fixedSize(horizontal: true, vertical: false)
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(Capsule().fill(backgroundColor))
        .overlay(Capsule().strokeBorder(borderColor, lineWidth: 1))
    }

    private var backgroundColor: Color {
        switch style {
        case .watched:
            return Color(red: 0.05, green: 0.22, blue: 0.15).opacity(0.92)
        case .hub(let isRemote):
            return isRemote
                ? Color(red: 0.06, green: 0.18, blue: 0.32).opacity(0.92)
                : Color(red: 0.14, green: 0.16, blue: 0.38).opacity(0.92)
        case .rating:
            return Color.black.opacity(0.80)
        case .muted:
            return Color.black.opacity(0.78)
        case .info:
            return Color(red: 0.08, green: 0.10, blue: 0.18).opacity(0.88)
        }
    }

    private var borderColor: Color {
        switch style {
        case .watched:
            return Color(red: 0.22, green: 0.86, blue: 0.58).opacity(0.68)
        case .hub(let isRemote):
            return isRemote ? Color.cyan.opacity(0.58) : Color(red: 0.52, green: 0.60, blue: 1.0).opacity(0.65)
        case .rating:
            return Color(red: 1.0, green: 0.82, blue: 0.28).opacity(0.42)
        case .muted:
            return Color.white.opacity(0.18)
        case .info:
            return Color.white.opacity(0.24)
        }
    }

    private var iconColor: Color {
        switch style {
        case .watched:
            return Color(red: 0.26, green: 0.92, blue: 0.62)
        case .hub(let isRemote):
            return isRemote ? Color.cyan : Color(red: 0.62, green: 0.72, blue: 1.0)
        case .rating:
            return Color(red: 1.0, green: 0.82, blue: 0.28)
        case .muted:
            return Color.white.opacity(0.65)
        case .info:
            return Color(red: 0.26, green: 0.92, blue: 0.62)
        }
    }

    private var textColor: Color {
        switch style {
        case .muted:
            return Color.white.opacity(0.76)
        default:
            return Color.white
        }
    }
}

// MARK: - Poster Image View

struct PosterImageView: View {
    @EnvironmentObject private var hub: HubClient
    let urlString: String?
    let fallbackTitle: String

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [Color(red: 0.08, green: 0.10, blue: 0.18), Color(red: 0.04, green: 0.05, blue: 0.10)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            if let url = hub.resolveImageURL(urlString) {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let img):
                        img.resizable().scaledToFill()
                    default:
                        fallbackView
                    }
                }
            } else {
                fallbackView
            }
        }
    }

    private var fallbackView: some View {
        VStack(spacing: 10) {
            Image(systemName: "film")
                .font(.title2)
                .foregroundStyle(.white.opacity(0.45))
            Text(fallbackTitle)
                .font(.caption.bold())
                .multilineTextAlignment(.center)
                .lineLimit(3)
                .padding(.horizontal, 12)
                .foregroundStyle(.white.opacity(0.82))
        }
    }
}

// MARK: - Discover Poster Card

struct DiscoverPosterCard: View {
    let item: DiscoverItem
    let onSelect: () -> Void
    var onFocus: (() -> Void)? = nil
    @FocusState private var isFocused: Bool

    private let cardWidth: CGFloat = 236
    private let cardHeight: CGFloat = 354

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: onSelect) {
                ZStack(alignment: .topLeading) {
                    PosterImageView(urlString: item.poster, fallbackTitle: item.title)
                        .frame(width: cardWidth, height: cardHeight)
                        .clipped()

                    LinearGradient(
                        colors: [Color.black.opacity(0.55), Color.clear],
                        startPoint: .top,
                        endPoint: .center
                    )
                    .frame(width: cardWidth, height: 112)

                    HStack(spacing: 6) {
                        if let localId = item.localItemId, !localId.isEmpty, item.filesRemoved != true {
                            let label = item.isRemote == true
                                ? MediaHubFormatting.compactNodeLabel(item.sourceLabel)
                                : "Library"
                            PosterBadge(
                                text: label,
                                icon: item.isRemote == true ? "laptopcomputer" : "checkmark.circle.fill",
                                style: .hub(isRemote: item.isRemote == true)
                            )
                        } else if item.watched == true {
                            PosterBadge(text: "Watched", icon: "checkmark.circle.fill", style: .watched)
                        }
                        Spacer(minLength: 4)
                        if let rating = item.rating, rating > 0 {
                            PosterBadge(text: String(format: "%.1f", rating), icon: "star.fill", style: .rating)
                        }
                    }
                    .padding(10)
                    .frame(width: cardWidth, alignment: .leading)
                }
                .frame(width: cardWidth, height: cardHeight)
            }
            .buttonStyle(.card)
            .focused($isFocused)
            .onChange(of: isFocused) { _, focused in
                if focused { onFocus?() }
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(item.title)
                    .font(.system(size: 20, weight: isFocused ? .bold : .semibold))
                    .foregroundStyle(isFocused ? .white : .white.opacity(0.86))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                Text(item.year ?? item.subtitle ?? "")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(isFocused ? .white.opacity(0.84) : .white.opacity(0.54))
                    .lineLimit(1)
            }
            .frame(width: cardWidth, alignment: .leading)
        }
        .animation(.easeOut(duration: 0.16), value: isFocused)
    }
}

// MARK: - Local Library Poster Card

struct LocalPosterCard: View {
    let item: LocalMediaItem
    let onSelect: () -> Void
    var onFocus: (() -> Void)? = nil
    @FocusState private var isFocused: Bool

    private let cardWidth: CGFloat = 236
    private let cardHeight: CGFloat = 354

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Button(action: onSelect) {
                ZStack(alignment: .bottom) {
                    PosterImageView(urlString: item.poster, fallbackTitle: item.title)
                        .frame(width: cardWidth, height: cardHeight)
                        .clipped()
                        .opacity(item.filesRemoved == true ? 0.72 : 1.0)

                    VStack(spacing: 0) {
                        ZStack(alignment: .top) {
                            LinearGradient(
                                colors: [Color.black.opacity(0.56), Color.clear],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                            .frame(height: 88)

                            HStack(spacing: 6) {
                                topLeftBadgeView
                                Spacer(minLength: 4)
                                if item.filesRemoved == true {
                                    PosterBadge(text: "Cleared", icon: nil, style: .muted)
                                } else if item.isRemote == true, let src = item.sourceLabel {
                                    PosterBadge(
                                        text: MediaHubFormatting.compactNodeLabel(src),
                                        icon: "laptopcomputer",
                                        style: .hub(isRemote: true)
                                    )
                                }
                            }
                            .padding(10)
                        }
                        Spacer()
                    }

                    if let pct = progressRatio, pct > 0 {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Rectangle().fill(Color.black.opacity(0.75))
                                Rectangle()
                                    .fill(Color(red: 0.24, green: 0.90, blue: 0.60))
                                    .frame(width: geo.size.width * pct)
                            }
                        }
                        .frame(height: 6)
                    }
                }
                .frame(width: cardWidth, height: cardHeight)
            }
            .buttonStyle(.card)
            .focused($isFocused)
            .onChange(of: isFocused) { _, focused in
                if focused { onFocus?() }
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(item.title)
                    .font(.system(size: 20, weight: isFocused ? .bold : .semibold))
                    .foregroundStyle(isFocused ? .white : .white.opacity(0.86))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                Text(item.year ?? item.displaySubtitle)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(isFocused ? .white.opacity(0.84) : .white.opacity(0.54))
                    .lineLimit(1)
            }
            .frame(width: cardWidth, alignment: .leading)
        }
        .animation(.easeOut(duration: 0.16), value: isFocused)
    }

    @ViewBuilder
    private var topLeftBadgeView: some View {
        if let st = item.watchStats, st.watchedEpisodes > 0 {
            let allDone = st.totalEpisodes > 0 && st.watchedEpisodes >= st.totalEpisodes
            PosterBadge(
                text: allDone ? "Watched" : "\(st.watchedEpisodes)/\(st.totalEpisodes)",
                icon: allDone ? "checkmark.circle.fill" : "play.circle.fill",
                style: allDone ? .watched : .info
            )
        } else if item.completed == true {
            PosterBadge(text: "Watched", icon: "checkmark.circle.fill", style: .watched)
        } else if item.filesRemoved == true {
            PosterBadge(text: "Cleared", icon: nil, style: .muted)
        } else {
            let tag = (item.videoRes?.isEmpty == false) ? (item.videoRes ?? "HD") : (item.category == "tv_show" ? "Series" : "HD")
            PosterBadge(text: tag, icon: nil, style: .info)
        }
    }

    private var progressRatio: CGFloat? {
        if let st = item.watchStats, st.watchedEpisodes > 0, st.totalEpisodes > 0 {
            return CGFloat(st.watchedEpisodes) / CGFloat(st.totalEpisodes)
        }
        if let pct = item.progressPct, pct > 0, item.completed != true {
            return min(1.0, CGFloat(pct) / 100.0)
        }
        return nil
    }
}

// MARK: - Up Next Widescreen Card

struct UpNextCard: View {
    let item: LocalMediaItem
    let onPlay: () -> Void
    let onMarkWatched: () -> Void
    var onFocus: (() -> Void)? = nil
    @FocusState private var isFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button(action: onPlay) {
                ZStack(alignment: .bottomLeading) {
                    PosterImageView(urlString: item.backdrop ?? item.poster, fallbackTitle: item.title)
                        .frame(width: 472, height: 266)
                        .clipped()

                    LinearGradient(
                        colors: [.black.opacity(0.32), .clear, .black.opacity(0.86)],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(width: 472, height: 266)

                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            if let badge = item.extra?.upNextBadge {
                                PosterBadge(text: badge, icon: "sparkles", style: .hub(isRemote: false))
                            }
                            Spacer()
                            if let src = item.sourceLabel, !src.isEmpty {
                                PosterBadge(
                                    text: MediaHubFormatting.compactNodeLabel(src),
                                    icon: item.isRemote == true ? "laptopcomputer" : "desktopcomputer",
                                    style: .hub(isRemote: item.isRemote == true)
                                )
                            }
                        }
                        Spacer()
                        HStack(alignment: .bottom) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(item.extra?.showTitle.map { "\($0) — \(item.title)" } ?? item.title)
                                    .font(.headline.bold())
                                    .foregroundStyle(.white)
                                    .lineLimit(1)
                                Text(progressSubtitle)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(.white.opacity(0.84))
                                    .lineLimit(1)
                            }
                            Spacer()
                            Image(systemName: "play.circle.fill")
                                .font(.system(size: 44))
                                .foregroundStyle(.white)
                                .shadow(color: .black.opacity(0.5), radius: 8)
                        }
                    }
                    .padding(18)
                    .frame(width: 472, height: 266)

                    // Bottom progress bar
                    let pct = CGFloat(item.progressPct ?? 0) / 100.0
                    if pct > 0 {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Rectangle().fill(Color.black.opacity(0.65))
                                Rectangle()
                                    .fill(
                                        LinearGradient(
                                            colors: [Color(red: 0.24, green: 0.90, blue: 0.62), Color.cyan],
                                            startPoint: .leading,
                                            endPoint: .trailing
                                        )
                                    )
                                    .frame(width: geo.size.width * min(1, pct))
                            }
                        }
                        .frame(width: 472, height: 6)
                    }
                }
                .frame(width: 472, height: 266)
            }
            .buttonStyle(.card)
            .focused($isFocused)
            .onChange(of: isFocused) { _, focused in
                if focused { onFocus?() }
            }
            .contextMenu {
                Button(action: onPlay) {
                    Label("Play / Resume", systemImage: "play.fill")
                }
                Button(action: onMarkWatched) {
                    Label("Mark Watched", systemImage: "checkmark.circle.fill")
                }
            }
        }
    }

    private var progressSubtitle: String {
        if let badge = item.extra?.upNextBadge {
            return "\(badge) · Play now"
        }
        let pos = Formatters.duration(item.positionSec ?? 0)
        let dur = Formatters.duration(item.durationSec ?? 0)
        return "\(pos) / \(dur) · Resume"
    }
}
