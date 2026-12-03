# MediaHubTV for Apple TV 4K (`tvOS`) — v4.6.0

<p align="center">
  <img src="../../docs/assets/showcase-appletv.png" alt="MediaHubTV Native Apple TV 4K Liquid Glass Showcase" width="100%" />
</p>

100% native SwiftUI + `AVKit` Apple TV 4K client and Live Top Shelf Extension (`MediaHubTVTopShelf`) for MediaHub with zero third-party dependencies.

## Features
- **Liquid Glass Cinema UI & 3D Parallax Assets:** OLED-first ambient focus backdrop that adapts to the focused title, floating translucent hero bar, focus-safe filter pills, single-line emerald `Watched` & cyan Hub badges, custom 3D layered parallax App Icon (`.imagestack`), and wide Top Shelf banner (`scripts/make_tvos_assets.swift`).
- **Direct Home LAN + Tailscale Failover:** Auto-discovers MediaHub servers on your local Wi-Fi via UDP `:3102` + Bonjour `_mediahub._tcp` and pairs with a single-use **6-digit PIN** (auto-configuring both Primary and Failover hubs + Tailscale `:8446` fallback).
- **Enable the hub's TV bridge first:** the LAN bridge (`:3101`) and UDP discovery (`:3102`) are off by default. Start the hub with `MEDIAHUB_TV_LAN=1` or add `"tvLan": true` to its `secrets.json`, then restart it.
- **Per-device token:** Pairing gives this Apple TV its own scoped token (browse, play, queue downloads), stored in the Keychain. The hub's shared peer token is never used. On a TV paired by the v4.6.0 app as released, this build deletes the shared token that build stored and keeps using the TV's own token, which the upgraded hub moves into its token store, so no re-pairing is needed. To let a second (failover) hub accept the same TV, run `cd server && npm run tokens -- list` on the hub the TV paired with, then `npm run tokens -- export <tv token id>` there and `npm run tokens -- import '<json>'` on the second hub. Without that, pair the TV with the second hub separately or it answers `401` / `403` there.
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
