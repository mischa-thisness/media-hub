# MediaHubTV for Apple TV 4K (`tvOS`) — v4.6.0

<p align="center">
  <img src="../../docs/assets/showcase-appletv.png" alt="MediaHubTV Native Apple TV 4K Liquid Glass Showcase" width="100%" />
</p>

100% native SwiftUI + `AVKit` Apple TV 4K client and Live Top Shelf Extension (`MediaHubTVTopShelf`) for MediaHub with zero third-party dependencies.

## Features
- **Liquid Glass Cinema UI & 3D Parallax Assets:** OLED-first ambient focus backdrop that adapts to the focused title, floating translucent hero bar, focus-safe filter pills, single-line emerald `Watched` & cyan Hub badges, custom 3D layered parallax App Icon (`.imagestack`), and wide Top Shelf banner (`scripts/make_tvos_assets.swift`).
- **Direct Home LAN + Tailscale Failover:** Auto-discovers MediaHub servers on your local Wi-Fi via UDP `:3102` + Bonjour `_mediahub._tcp` and pairs with a single-use **6-digit PIN** (auto-configuring both Primary and Failover hubs + Tailscale `:8446` fallback).
- **Zero-Transcode 4K HDR fMP4 HLS Remux:** Streams `.mkv` / `.mp4` HEVC, HDR10, Dolby Vision (`hvc1` tag), Dolby Digital Plus / EAC3 5.1, and sidecar/embedded WebVTT subtitles directly into Apple TV's native `AVPlayer` with 3-second two-way watch progress sync. Optional 1-click **Infuse** handoff supported.
- **Full Living-Room MediaHub:** Streamlined Home (`Up Next & Continue Watching` + `In Your Library`), Discover with infinite pagination (`Movies`, `TV Shows`, `Curated Lists` from Metacritic / RT / MDBList / IMDb / AniList), 1-click **Target Hub Switcher** (`PC Hub` / `Mac Hub`) with inline live download progress, native TMDB trailers, Cast row & Actor Filmography sheet, More Like This, in-player **Up Next** auto-play countdown + native `AVKit` Audio Track & 1-click OpenSubtitles bar, Siri voice Omni-Search, Library (`To Watch` + `Watched` split), and live `MediaHubTVTopShelf` deep links (`mediahubtv://`).

## Build & Wireless Deploy from macOS
1. Install **Xcode** from the Mac App Store and download the tvOS SDK (`xcodebuild -downloadPlatform tvOS`).
2. Pair your Apple TV wirelessly once in Xcode (`Window → Devices and Simulators`) while Apple TV is on **Settings → Remotes and Devices → Remote App and Devices**.
3. Run:
   ```bash
   DEVELOPMENT_TEAM=<YOUR_10_CHAR_TEAM_ID> bash scripts/build-tvos.sh
   ```
4. *(Free Apple ID 7-day auto-refresh)* Install the 5-day wireless Wi-Fi refresh LaunchAgent on your Mac:
   ```bash
   DEVELOPMENT_TEAM=<YOUR_10_CHAR_TEAM_ID> bash scripts/install-tvos-autorefresh.sh
   ```
