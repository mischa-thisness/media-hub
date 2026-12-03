<!-- sovereign-studio:hero:start -->
<p align="center">
  <img src="docs/assets/hero-banner.png" alt="MediaHub — SOVEREIGN CINEMA HUB" width="100%" />
</p>
<!-- sovereign-studio:hero:end -->

# MediaHub (v4.6.0)

[![CI](https://img.shields.io/github/actions/workflow/status/mischa-thisness/media-hub/ci.yml?branch=main&style=flat-square)](https://github.com/mischa-thisness/media-hub/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Windows%2010%2F11%20%7C%20Apple%20TV%204K%20%7C%20Android%20%7C%20Linux-222222?style=flat-square)](#quick-start)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%26%20Stdio-6E56CF?style=flat-square)](#ai-agent--mcp-integration)
[![Local First](https://img.shields.io/badge/Cloud-Zero%20Cloud%20Local%20First-16A34A?style=flat-square)](#security-model)

A radically simplified, sovereign **native macOS (Apple Silicon), Windows 10/11 (x64 & ARM64), Apple TV 4K (`tvOS`), and Android** unified media discovery, download, organization, and playback hub — with **Peer Mesh federation, zero-transcode 4K HDR fMP4 HLS streaming, embedded Streamable HTTP MCP, universal Python stdio/HTTP MCP, OpenAPI 3.1, and real-time SSE** — running with only **2 background daemons** (`MediaHub` on `127.0.0.1:3100` + `Prowlarr` on `127.0.0.1:9696`) plus native **IINA** / **mpv.net** / **Apple TV AVPlayer** playback and **Transmission** downloads.

[Highlights](#highlights) · [Apple TV 4K](#apple-tv-4k-mediahubtv--living-room-cinema) · [AI Agent & MCP](#ai-agent--mcp-integration) · [Cross-Platform Parity](#cross-platform-native-feature-parity) · [Repository Layout](#repository-layout) · [Quick Start](#quick-start) · [Configuration](#configuration--runtime-data) · [Security Model](#security-model) · [Documentation](#documentation)

Licensed under the [MIT License](LICENSE).

---

<!-- sovereign-studio:showcase:start -->
## Visual Showcase

<p align="center">
  <img src="docs/assets/showcase-desktop.png" alt="MediaHub Desktop Visual Showcase — Streamlined Home, Peer Mesh & Streaming Channels" width="100%" />
</p>

<p align="center">
  <img src="docs/assets/showcase-appletv.png" alt="MediaHubTV Native Apple TV 4K Visual Showcase — Liquid Glass, 3D Parallax Icon, Top Shelf & Zero-Transcode 4K HDR HLS" width="100%" />
</p>
<!-- sovereign-studio:showcase:end -->

---

## Highlights

- **Apple TV 4K Living Room Cinema (`MediaHubTV` · Native `tvOS` SwiftUI):**
  - **Liquid Glass Cinema UI & 3D Parallax Assets:** OLED-first ambient focus backdrop that adapts to the focused poster, floating translucent hero metadata bar, focus-safe filter pills, single-line emerald `Watched` & cyan Hub badges, custom 3D layered parallax tvOS App Icon, and wide Top Shelf banner.
  - **Zero-Transcode 4K HDR / Dolby Vision HLS Remux:** Streams local `.mkv` / `.mp4` libraries directly from any paired Mac or Windows hub over LAN (`:3101`) or Tailscale (`:8446`) using on-the-fly FFmpeg fragmented MP4 (`-c:v copy -tag:v hvc1`) with Dolby Vision/HDR10 preservation, multi-track AC3/AAC surround audio, and WebVTT subtitles — zero CPU video transcoding.
  - **1-Click Target Hub Switcher, Trailers, Cast & Live Top Shelf:** Route downloads to either paired desktop hub with inline live download progress, watch native TMDB trailers, browse Cast & Actor Filmography sheets and More Like This rails, enjoy in-player **Up Next** auto-play countdowns plus native `AVKit` Audio Track & 1-click OpenSubtitles menus, and resume right from the Apple TV home screen via the `MediaHubTVTopShelf` extension (`mediahubtv://` deep links).

- **Peer Mesh Multi-Machine Federation (`:8446`):**
  - Pair macOS and Windows MediaHub nodes over LAN or Tailscale with **two-way CRDT watch progress & completion sync**, delete tombstones, shared local FTS5 torrent index replication, cross-hub stream handoff, and unified library badges (`Mac Hub` / `PC Hub`).

- **Streamlined Discovery, Curated Lists & Bring-Your-Own Custom Sources:**
  - **Focused Home & Unified Discover:** Home surfaces only **Up Next & Continue Watching**, **In Your Library**, and **Streaming Channels**; Discover integrates **Curated Lists** (Metacritic, Rotten Tomatoes, MDBList, Letterboxd, IMDb, Goodreads, AniList) cleanly alongside Movies, TV, Books, Audiobooks, Music, and Games — with automatic non-CAM release filtering and an isolated **Watched** section in Library.
  - **Squeaky-Clean Out of the Box + Pluggable Custom Sources & Mirrors:** Ships strictly with open-media catalogs (Internet Archive, Project Gutenberg, Standard Ebooks, DOAB/OAPEN, LibriVox, Blender PeerTube, FOSS Torrents, Homebrew Hub, NASA UHD) and Bring-Your-Own Prowlarr — with **zero** hardcoded third-party commercial torrent or shadow-library URLs. Looking for the rest of the *Library of Alexandria*? Plug in your own public Torznab feeds, movie/TV/DHT JSON APIs, magnet RSS feeds, or direct book mirrors in **Downloads → Trackers & Sources** (with 1-click JSON Pack import/export, live testing, and automatic local `/torznab/custom/:id` Prowlarr bridges).
  - **0 ms Multi-Source Ratings:** Local SQLite IMDb dataset (`title.ratings.tsv.gz`, 628k+ titles), Stremio Cinemeta awards, Rotten Tomatoes Tomatometer, and Metacritic Metascore.
  - **Zero-Copy File Organizer & Subtitles:** Automatic APFS clones (macOS) / NTFS hardlinks (Windows) for active torrent seeds, 1-click OpenSubtitles v3 `.srt` sidecar downloader, 12-hour public tracker auto-refresh, and On-Open Episode/Upgrade/Calendar Scout.

- **AI-Native / Full Embedded & Stdio MCP Controllability (Zero Extra Dependencies):**
  - **Embedded Streamable HTTP MCP (`http://127.0.0.1:3100/mcp`):** Built directly into MediaHub's Node 22 TypeScript server (`server/src/mcp.ts`) — connect Claude Code, Cursor, Antigravity, Codex, VS Code, Windsurf, or OpenAI Agents with zero extra processes.
  - **Universal Stdio & Standalone HTTP MCP (`mcp/media_hub_mcp.py`):** Pure Python 3.9+ stdlib bridge (zero `pip` packages) that proxies live `:3100/mcp` and falls back to strict read-only SQLite (`mediahub.db`) inspection when the daemon is stopped.
  - **13 Intent-Shaped Tools + 5 Live Resources + 4 Prompts:** Full read/write agent control over local library search, multi-catalog discovery, watchlists, star ratings, custom collections, live native IINA/mpv JSON IPC playback, Transmission downloads, zero-copy organizing, OpenSubtitles `.srt` fetching, AI critic dossiers & spoiler-free recaps, Sonos Cinema Mode, and Android ADB travel-sync.
  - **Local REST API v1 + OpenAPI 3.1.0 + Live SSE Events:** `/.well-known/agent.json`, `/openapi.json`, `/api/v1/*`, `POST /api/v1/tool/:name`, and real-time `/api/v1/events` SSE stream, plus repo-root [llms.txt](llms.txt) and portable [skills/media-hub/SKILL.md](skills/media-hub/SKILL.md).

---

## Apple TV 4K (`MediaHubTV`) & Living Room Cinema

MediaHub includes a dedicated native SwiftUI Apple TV app (`tvos/MediaHubTV/`) and Live Top Shelf Extension (`MediaHubTVTopShelf`) that pair wirelessly with your macOS and/or Windows MediaHub daemons over private LAN (RFC 1918) or Tailscale — no Plex, Jellyfin, or cloud account required.

- **Zero-Config Discovery & 6-Digit PIN Pairing:** Once enabled with `MEDIAHUB_TV_LAN=1` (or `"tvLan": true` in `secrets.json`), hubs advertise via UDP (`:3102`) & Bonjour and expose a gated private-LAN TV bridge (`:3101`). Confirm a short-lived 6-digit PIN once on your desktop to issue the TV its own scoped token (listed and revocable with `npm run tokens`; the hub's shared peer token is never handed out). For failover to a second hub, copy that token's record with `npm run tokens -- export <id>` on the first hub and `import` on the second (see [SECURITY.md](SECURITY.md)).
- **Zero-Transcode 4K HDR Direct Remux (`server/src/tvStream.ts`):** Remuxes HEVC/H.264 MKV containers on the fly into fragmented MP4 HLS (`-c:v copy -tag:v hvc1`) with Dolby Vision/HDR10 preserved, hardware-friendly surround audio (`eac3`/`ac3`/`aac`), and WebVTT subtitle tracks.
- **Full Living Room Controls:** Dynamic ambient focus hero strip, Discover infinite pagination, 1-click target-hub download switcher + inline speed/percentage tracking, native trailer player, Cast & Actor Filmography sheet, More Like This, in-player Up Next auto-play overlay, native `AVKit` Audio Track switcher & 1-click OpenSubtitles fetch, and live Top Shelf resume cards.
- **Free Personal-Team Auto-Refresh:** Build and wirelessly deploy from Xcode via `./scripts/build-tvos.sh`, and optionally install the background 5-day LaunchAgent (`./scripts/install-tvos-autorefresh.sh`) to keep free Personal-Team signings permanently refreshed over Wi-Fi.

See [tvos/MediaHubTV/README.md](tvos/MediaHubTV/README.md) for architecture and sideloading instructions.

---

## AI Agent & MCP Integration

Whenever MediaHub is running on `http://127.0.0.1:3100`, your entire media library, playback engine, downloads queue, collections, and hardware bridges are immediately controllable via **Streamable HTTP MCP**, **stdio MCP**, or **REST + SSE**.

### 1-Step MCP Connection

**Option A — Embedded Streamable HTTP MCP (Recommended · Zero Dependencies):**
Works with Antigravity, Cursor, Claude Code, Codex, Windsurf, and OpenAI Agents:
```json
{
  "mcpServers": {
    "media-hub": {
      "url": "http://127.0.0.1:3100/mcp"
    }
  }
}
```
For **VS Code** (`.vscode/mcp.json`), use `"servers": { "media-hub": { "type": "http", "url": "http://127.0.0.1:3100/mcp" } }`.

**Option B — Universal Stdio MCP (Claude Desktop / Offline SQLite Fallback):**
Pure Python 3.9+ stdlib (zero pip installs):
```json
{
  "mcpServers": {
    "media-hub": {
      "command": "python3",
      "args": ["/path/to/media-hub/mcp/media_hub_mcp.py"]
    }
  }
}
```
Generate client configs automatically via `python3 mcp/media_hub_mcp.py --print-config [http|stdio|claude|cursor|antigravity|codex|vscode]`.

### MCP Tools, Resources & Prompts

| Tool | Read-Only | Controls |
|---|---|---|
| `mediahub_status` | Yes | Daemon health, library counts, active playback, Transmission queue, Prowlarr, Sonos/ADB & AI status |
| `mediahub_library_search` | Yes | Search & filter local movies, TV, episodes, music, books, audiobooks, games with ratings & watch progress |
| `mediahub_discover` | Yes | Search TMDB, OpenLibrary, Apple Books/Audiobooks/Music, Steam/Retro, channels, Prowlarr, or local IMDb SQLite |
| `mediahub_item_details` | Yes | Full metadata, files, subtitles, episodes/tracks, watch progress, collections & ratings for local or TMDB titles |
| `mediahub_watchlist` | No | `list`, `add`, `remove`, `mark_watched`, `mark_unwatched`, `set_rating`, `list_ratings`, `history` |
| `mediahub_playback` | No | `status`, `play`, `pause`, `resume`, `toggle`, `seek`, `stop`, `volume`, `subtitles` via native IINA / mpv IPC |
| `mediahub_downloads` | No | `list`, `add` (magnet/URL/smart Prowlarr, Custom Sources, or Book Mirrors), `pause`, `resume`, `remove` (`delete_data` needs a two-step `confirmation_token`), `start_daemon` |
| `mediahub_library_ops` | No | `scan`, `organize`, `search_subtitles`, `fetch_subtitles`, `refresh_trackers`, `scout_episodes`, `organizer_log`, `storage_summary` |
| `mediahub_remove_files` | No (destructive) | Move an item's files to the Trash, locally (default) or on every Peer Mesh node; the first call returns a summary and a single-use `confirmation_token` to echo back after the user approves |
| `mediahub_ai_dossier` | Yes | `status`, `title_dossier` (critic/AV dossier), `episode_recap` (spoiler-free), `concierge`, `ask_discovery` |
| `mediahub_cinema_mode` | No | `status`, `sonos_cinema` (Sonos Beam Night Mode & Speech Enhancement), `pixel_push` (Android ADB travel-sync) |
| `mediahub_collections` | No | `list`, `get`, `create`, `rename`, `add_item`, `remove_item`, `delete` custom collections & playlists |
| `mediahub_config` | No | Read sanitized settings (secrets strictly redacted) or update `quality_profile`, `cinema_mode_sonos`, `display_profile`, `agent_mcp_enabled` |

- **5 Live Resources (`resources/read`):** `mediahub://status`, `mediahub://library`, `mediahub://playback`, `mediahub://downloads`, `mediahub://config` *(all API keys & tokens strictly redacted)*.
- **4 Built-In Prompts (`prompts/get`):** `recommend-tonight`, `organize-and-subtitle`, `build-weekend-watchlist`, `diagnose-media-stack`.

### Local REST API v1, OpenAPI 3.1 & Real-Time SSE

```bash
# Inspect Agent Discovery Manifest & OpenAPI 3.1.0 schema
curl -s http://127.0.0.1:3100/.well-known/agent.json
curl -s http://127.0.0.1:3100/openapi.json

# Read unified live status
curl -s http://127.0.0.1:3100/api/v1/status

# Invoke any MCP tool directly via REST
curl -s -X POST http://127.0.0.1:3100/api/v1/tool/mediahub_collections \
  -H "Content-Type: application/json" \
  -d '{"action":"list"}'

# Subscribe to real-time playback, library, download & status events (SSE)
curl -N http://127.0.0.1:3100/api/v1/events
```

See [mcp/README.md](mcp/README.md) for full client configs, remote Bearer auth, and self-test instructions (`python3 mcp/media_hub_mcp.py --self-test`).

---

## Cross-Platform Native Feature Parity

| Capability | macOS (Apple Silicon) | Windows 10/11 (x64 & ARM64) | Apple TV 4K (`tvOS`) |
| :--- | :--- | :--- | :--- |
| **Native Shell** | Swift `WKWebView` (`MediaHubApp.swift` → `/Applications/MediaHub.app`) | C# / .NET 8 WinForms + **Edge WebView2** (`windows/MediaHubApp/` → `MediaHub.exe`) with DWM dark titlebar & system tray | Native SwiftUI **Liquid Glass** app (`tvos/MediaHubTV/`) + Live Top Shelf Extension & 3D parallax icon |
| **Native Player + Live Sync** | `iina-cli` + Unix-socket mpv IPC two-way sync | `mpv.net` / `mpv` + **Windows Named Pipe** (`\.\pipe\mediahub-mpv-*`) two-way sync | Native `AVPlayer` over Zero-Transcode fMP4 HLS (`hvc1` / HDR / DV) + in-player Up Next & Audio/Sub bar |
| **Zero-Copy Organizer & Mesh** | APFS clone (`COPYFILE_FICLONE`) + macOS Trash + Peer Mesh (`:8446`) | NTFS hardlink (`fs.linkSync`) + Windows Recycle Bin + Peer Mesh (`:8446`) | Streams from & triggers downloads on either paired Mac or Windows Hub via 1-click switcher |
| **Discovery & Pairing** | Local daemon `:3100` + TV LAN bridge `:3101` + UDP `:3102` | Local daemon `:3100` + TV LAN bridge `:3101` + UDP `:3102` | Automatic UDP/Bonjour discovery + 6-digit PIN pairing + Tailscale fallback |
| **Daemon / App Lifecycle** | `launchd` (`com.mediahub.daemon`) | Windows Scheduled Task (`MediaHubDaemon`) or hidden `node.exe` | Wireless `devicectl` deploy + optional 5-day background auto-refresh LaunchAgent |
| **Local Games & Travel** | `.app` / `.dmg` + Retro ROMs + Android ADB sync | `.exe` / `.lnk` / `.msi` + Steam shelf + Retro ROMs + ADB sync | Living-room Movies, TV, Curated Lists, Trailers, Cast & Filmography |
| **Game Launching** | Desktop app only: opens `.app` bundles in `~/Media/Games` after a one-time approval per app | Desktop app only: runs `.exe` / `.lnk` / `.url` / `.bat` in `%USERPROFILE%\Media\Games` through ShellExecute after a one-time approval per file | Not available |
| **Game Downloads** | Staged in `~/Media/Game Downloads` (never launchable; move or install into `Games` yourself) | Staged in `%USERPROFILE%\Media\Game Downloads` (never launchable; move or install into `Games` yourself) | Staged on the target hub, as on desktop |

---

<!-- sovereign-studio:arch:start -->
## Architecture & Signal Flow

<p align="center">
  <img src="docs/assets/architecture.png" alt="MediaHub Architecture & Signal Flow" width="100%" />
</p>
<!-- sovereign-studio:arch:end -->

---

## Repository Layout

```text
media-hub/
├── server/
│   └── src/
│       ├── index.ts                # Express 5 local daemon (:3100) + TV LAN bridge (:3101) + CSRF guard + MCP mount
│       ├── mcp.ts                  # Embedded Streamable HTTP MCP, OpenAPI 3.1, Agent Manifest & REST v1
│       ├── tvPairing.ts            # 6-digit LAN PIN pairing, scoped Bearer tokens & UDP :3102 hub discovery
│       ├── tvStream.ts             # Zero-transcode FFmpeg fMP4 HLS remux (4K HDR / DV) + WebVTT sidecar engine
│       ├── peerMesh.ts             # Two-way Peer Mesh (:8446) CRDT watch sync, tombstones & shared FTS5 replication
│       ├── events.ts               # Real-time SSE event bus (/api/v1/events)
│       ├── player.ts               # Cross-platform native IINA / mpv JSON IPC controller
│       ├── db.ts                   # Node 22 built-in node:sqlite schema, library, watchlist & collections
│       ├── routes/                 # discover.ts, library.ts, catalog.ts, system.ts, torznab.ts, tv.ts
│       ├── scanner.ts              # Auto-scanner (ffprobe + TMDB + EPUB/audio covers; unchanged files are not re-probed, TMDB misses retried weekly)
│       ├── organizer.ts            # Zero-copy APFS clone / NTFS hardlink organizer & renamer
│       ├── customSources.ts        # Local Bring-Your-Own Custom Sources, Torznab/JSON/RSS adapters & SSRF validation
│       ├── bookMirrors.ts          # User-configured direct eBook/PDF mirror search & downloader
│       ├── curatedLists.ts         # Curated critic lists (Metacritic, RT, Letterboxd, MDBList, IMDb, AniList)
│       ├── torrentIndex.ts         # Local SQLite FTS5 searchable SFW torrent index
│       ├── subtitles.ts            # OpenSubtitles v3 sidecar .srt downloader
│       ├── scout.ts                # Episode, quality upgrade & release calendar scout
│       ├── hardware.ts             # Sonos Beam Gen 2 UPnP Cinema Mode + Android ADB travel-sync
│       ├── ai.ts                   # Headless AI concierge, critic dossiers & spoiler-free recaps
│       └── __tests__/              # server.test.ts + mcp.test.ts (node:test)
├── web/                            # React 19 + Vite + Tailwind CSS v4 frontend SPA
├── tvos/MediaHubTV/                # Native Apple TV 4K SwiftUI Liquid Glass app + MediaHubTVTopShelf extension
├── android/MediaHubAndroid/        # Native Android companion client
├── mcp/
│   ├── media_hub_mcp.py            # Universal zero-dependency Python 3.9+ stdio/HTTP MCP bridge
│   └── README.md                   # MCP setup, tools/resources/prompts & REST/SSE reference
├── skills/
│   └── media-hub/SKILL.md          # Portable cross-agent skill definition
├── windows/MediaHubApp/            # Native C# / .NET 8 WinForms + Edge WebView2 shell
├── MediaHubApp.swift               # Native macOS Swift WKWebView shell
├── macos/com.mediahub.daemon.plist # LaunchAgent template installed by scripts/setup-macos.sh
├── scripts/                        # build-app.sh, setup-macos.sh, build-windows.ps1, build-tvos.sh, install-tvos-autorefresh.sh, make_tvos_assets.swift, setup-windows.ps1
├── config/secrets.example.json     # Runtime secrets template (stored outside Git)
├── llms.txt                        # Machine-readable AI discovery index
├── AGENTS.md                       # Coding-agent quick workspace context
├── SECURITY.md                     # Security architecture & vulnerability disclosure
├── CONTRIBUTING.md                 # Local dev & contribution guide
└── LICENSE                         # MIT License
```

---

## Quick Start

### Prerequisites
- **Node.js 22+** (built-in `node:sqlite` and `node:test`)
- **Python 3.9+** (optional, for `mcp/media_hub_mcp.py` stdio/HTTP bridge — stdlib only)
- **Recommended media tools:** `IINA` (macOS) or `mpv.net` / `mpv` (Windows/Linux), `FFmpeg`/`ffprobe`, `Transmission`, `Prowlarr`
- **For Apple TV 4K (`MediaHubTV`):** macOS with Xcode + `tvOS` SDK + `xcodegen`

### macOS (Apple Silicon)
```bash
git clone https://github.com/mischa-thisness/media-hub.git
cd media-hub
chmod +x scripts/build-app.sh scripts/setup-macos.sh
./scripts/build-app.sh
# Then add your free TMDB API key to ~/Library/Application Support/MediaHub/secrets.json
```

`build-app.sh` builds the server, web UI and `/Applications/MediaHub.app`, then runs `scripts/setup-macos.sh --register-daemon`. That creates the data and `~/Media` folders and a `secrets.json` template (an existing one is kept). It also installs the `com.mediahub.daemon` LaunchAgent from [`macos/com.mediahub.daemon.plist`](macos/com.mediahub.daemon.plist) and starts it. The agent runs `node server/dist/index.js` from this checkout at login, restarts it after a crash and logs to `~/Library/Logs/MediaHub/daemon.log`. A LaunchAgent you installed earlier is replaced and kept as `com.mediahub.daemon.plist.bak`. Moving the checkout or switching Node versions means running `scripts/setup-macos.sh --register-daemon` again.

- Set `MEDIAHUB_SKIP_LAUNCHAGENT=1` when running `build-app.sh` to manage the daemon yourself.
- If nothing answers on `:3100` when MediaHub.app opens, the app restarts the LaunchAgent. If there is no LaunchAgent, or it does not come up, the app starts `node` from this checkout itself and stops it again when you quit.
- To remove the daemon: `launchctl bootout gui/$(id -u)/com.mediahub.daemon && rm ~/Library/LaunchAgents/com.mediahub.daemon.plist`.
- The app is signed with the hardened runtime, ad hoc by default. Set `MEDIAHUB_CODESIGN_IDENTITY` to a Developer ID Application identity to sign for distribution, then notarize it.
- IINA / mpv control sockets live in `/tmp/mediahub-<uid>/` (mode `0700`, owned by you); the daemon only talks to sockets there that you own. The app and the daemon must come from the same build, so rebuild both after upgrading. `ARR_VERIFY_DUMP_PATH` only works in builds compiled with `-D DEBUG`.

### Windows 10 / 11 (x64 & ARM64)
```powershell
git clone https://github.com/mischa-thisness/media-hub.git
cd media-hub

# 1. First-time setup (creates Media folders & secrets.json template; -InstallDeps installs the winget tools)
.\scripts\setup-windows.ps1 -InstallDeps

# 2. Add your free TMDB API key to %LOCALAPPDATA%\MediaHub\secrets.json, then build & install MediaHub.exe:
.\scripts\build-windows.ps1

# 3. Optional, after the build: register the MediaHubDaemon logon task that keeps the server running
.\scripts\setup-windows.ps1 -RegisterDaemon

# Optional: self-contained bundle or ARM64 target
.\scripts\build-windows.ps1 -SelfContained -Arch arm64
```

- `-InstallDeps` prints the winget packages first and lets winget show and ask about each license; add `-AcceptAgreements` to accept them unattended.
- `build-windows.ps1` installs dependencies with `npm ci` only and stops on any failure. It records the absolute `node.exe` it found on PATH in `node-path.txt` next to `MediaHub.exe`. The `MediaHubDaemon` logon task gets `--server-dir` and `--node` as absolute paths and never searches PATH, `MEDIAHUB_SERVER_DIR` or parent folders. After switching Node versions or installs, run `build-windows.ps1` or `setup-windows.ps1 -RegisterDaemon` again.
- The `MediaHubDaemon` supervisor restarts `node` after a crash (2 s, doubling to 60 s). After five failures in a row, each within 5 minutes of starting, it stops and leaves the rest to the task's own restart setting. Server output goes to `daemon.log` in `%MEDIAHUB_DATA_DIR%\logs` (default `%LOCALAPPDATA%\MediaHub\logs`), which rolls over to `daemon.log.1` at 5 MB. When the app itself has to start the server, its output goes to the same log with a `[gui]` prefix.
- Release builds of `MediaHub.exe` have WebView2 DevTools turned off and ignore `ARR_VERIFY_DUMP_PATH`; both remain in Debug builds.

### Apple TV 4K (`MediaHubTV` from macOS)
```bash
# Build, sign (Personal or Paid Apple Developer Team), and wirelessly deploy to your paired Apple TV 4K:
./scripts/build-tvos.sh --deploy

# Optional: install a 5-day background LaunchAgent to auto-refresh Personal Team signings wirelessly:
./scripts/install-tvos-autorefresh.sh
```

### Headless Server (macOS / Windows / Linux)
```bash
cd server && npm ci && npm run build
cd ../web && npm ci && npm run build
cd ../server && npm start
# Ready on http://127.0.0.1:3100 (UI & MCP); with MEDIAHUB_TV_LAN=1 also private LAN :3101 (Apple TV bridge)
```

### Running Tests
```bash
cd server && npm test
python3 mcp/media_hub_mcp.py --self-test
```

---

## Configuration & Runtime Data

No API keys, tokens, or personal data are stored in this repository. Runtime paths are resolved per OS (see [config/secrets.example.json](config/secrets.example.json)) and can be overridden via environment variables (`MEDIAHUB_DATA_DIR`, `MEDIAHUB_MEDIA_DIR`, `MEDIAHUB_DOWNLOADS_DIR`, `TMDB_API_KEY`, `TMDB_READ_ACCESS_TOKEN`, `PROWLARR_API_KEY`, `METACRITIC_API_KEY`, `TRANSMISSION_RPC_URL`, `TRANSMISSION_RPC_USERNAME`, `TRANSMISSION_RPC_PASSWORD`, `MEDIAHUB_PLAYER_PATH`, `MEDIAHUB_MCP_ENABLED`, `MEDIAHUB_MCP_TOKEN`, `MEDIAHUB_PEER_HOST`, `MEDIAHUB_PEER_PORT`, `MEDIAHUB_PEER_CLIENT_API`, `MEDIAHUB_ALLOW_REMOTE`, `MEDIAHUB_TV_LAN`, `MEDIAHUB_TV_HOST`, `MEDIAHUB_TV_PORT`, `MEDIAHUB_ORGANIZER_INTERVAL_MIN`, `MEDIAHUB_PEER_PROGRESS_PUSH_MS`, `MEDIAHUB_PEER_SYNC_INTERVAL_MS`, `MEDIAHUB_PEER_SYNC_BATCH_BYTES`, `MEDIAHUB_LOCAL_SESSION`, `MEDIAHUB_BACKGROUND_FETCH`, `MEDIAHUB_TORRENT_INDEX_AUTOSYNC`, `MEDIAHUB_ORGANIZER_LOG_RETENTION_DAYS`, `MEDIAHUB_HISTORY_RETENTION_DAYS`, `MEDIAHUB_AI_PROFILE_CONTEXT`):

> **Automatic organizer.** Every 3 minutes (`MEDIAHUB_ORGANIZER_INTERVAL_MIN`, 1-1440; `0` or `off` disables the timer) the organizer renames finished downloads into `Movies`/`TV`. It asks Transmission which files are still downloading or held by a torrent first; when Transmission is not reachable it skips the whole run and touches nothing, so start Transmission (or press *Organize & Rename Now* once it runs) to organize new downloads. Its leftover cleanup never touches a folder that belongs to any torrent Transmission knows (downloading, seeding or paused) or that still holds partial files; in `Downloads/tor` it trashes orphaned folders that contain only `.nfo`/`.txt`/images/checksums, and in `Movies`/`TV` only empty folders or orphaned release leftovers with an `.nfo`. A download that is still seeding is hardlinked/cloned into its organized place and the release copy stays for Transmission; the library lists it once (the organized copy). When the torrent is no longer in Transmission the organizer moves the release copy, now a redundant hardlink/clone, to the Trash, and *Remove files* trashes it together with the organized copy. Episodes are recognised as `S01E02`, `1x02`, a bare `S01E02.mkv`, or an episode number inside a `Season NN` folder, and renamed into `TV/Show (Year)/Season NN/`; inside `TV`, absolute numbers (`[Group] Show - 105`) and air dates (`Show.2024.01.05`) are listed as episodes but left where they are, and nothing under `TV` is ever moved into `Movies`. Movies and episodes follow the same upgrade rule: a copy with a higher resolution (then a better source: REMUX > BluRay > WEB-DL > WEBRip) than what is already organized is filed next to it, an equal or worse copy counts as a duplicate (trashed only when it sits in `Downloads/tor`), and when either side's quality is unknown both are kept. Turn on *Replace upgraded copies* in Ops Center (`"replaceUpgrades": true` in `POST /api/hub/settings`, off by default) to move the worse copy and its subtitles to the Trash instead; a copy that a torrent still seeds is always kept. If Transmission's RPC requires a login, put it in `transmissionRpcUsername` / `transmissionRpcPassword` in `secrets.json` (or the matching environment variables); MediaHub sends it as Basic auth.

> **Custom port or data folder.** The daemon listens on `PORT` (default `3100`) and keeps its data in `MEDIAHUB_DATA_DIR`. The desktop shells follow both: the Windows app reads them from its environment and passes them to the daemon it starts or supervises. On macOS an app opened from Finder does not see the LaunchAgent's environment, so set the same `PORT` / `MEDIAHUB_DATA_DIR` when you run `scripts/build-app.sh` (it records them in the app's `Info.plist` and writes them into the LaunchAgent); variables set when the app is launched still win.

> **Library on an external drive or NAS.** When a library folder under `MEDIAHUB_MEDIA_DIR` is missing, cannot be listed, or is suddenly completely empty while several of its items are indexed (the `Game Downloads` and `Downloads/tor` staging folders excepted, since emptying those is routine), the scanner treats it as offline and keeps those items and their watch progress unchanged until the folder is readable again. A file that really disappeared from a readable folder is dropped from the library; if it had watch progress or history, that progress moves to the same title elsewhere in the library or is kept on an archived card that comes back to life when the file returns. With a custom `MEDIAHUB_MEDIA_DIR` the daemon creates the `Movies`/`TV`/... sub-folders only when that folder exists and already has content, so it never writes stub folders onto an unmounted mount point.

> **Trash moves never delete permanently.** Removing files, the storage view and the organizer only ever move items to the Recycle Bin / Trash. On Windows MediaHub first checks that the item can really be recycled: it refuses (and reports why) for network shares, removable drives, a Recycle Bin set to delete immediately or turned off by policy, and items larger than the bin's size limit (5% of the drive when no limit is configured), because Windows would delete those for good. On macOS it uses `/usr/bin/trash` (macOS 15+) and falls back to the system Trash API on macOS 14. If an item cannot be recycled it stays where it is.

> **Metacritic (off by default).** The Metacritic curated lists and the Metascore in title details need a Metacritic backend API key in `metacriticApiKey` (`secrets.json`) or `METACRITIC_API_KEY`. No key ships with MediaHub; without one the Metacritic lists are not synced and the Metascore is left out. The key is added only to the outgoing request and is never stored in a list URL, shown in the UI or shared with peers.

> **Privacy & outbound connections.** MediaHub talks to third parties only for features you use: TMDB (metadata), the IMDb ratings dataset, Rotten Tomatoes / Metacritic / Cinemeta (ratings), Open Library, Apple and Steam catalogs (Discover), OpenSubtitles via Stremio (subtitles), the list sites you add as curated playlists, public tracker lists (GitHub, trackerslist.com), and the torrent sources the index uses (the built-in open-media sources such as archive.org, LibriVox and FOSS Torrents, plus any custom sources you add). Searches you type are sent to those services in their query strings. Requests to torrent and catalog sites use a generic browser User-Agent that names neither MediaHub nor this project. On its own, the daemon only refreshes the IMDb dataset and tracker lists and warms empty built-in playlists; `MEDIAHUB_BACKGROUND_FETCH=0` (or `"privacy": { "backgroundFetch": false }` in `POST /api/hub/settings`) turns all automatic fetches off. The daily download of the public torrent index is **off by default**; enable it with `MEDIAHUB_TORRENT_INDEX_AUTOSYNC=1` or `"torrentIndexAutoSync": true` (a manual *Sync* in the Torrent Index view always works, and peers still share their index). The organizer log, which holds absolute file paths, is pruned after 90 days (`MEDIAHUB_ORGANIZER_LOG_RETENTION_DAYS` / `organizerLogRetentionDays`, `0` keeps it); Watch History is kept unless you set `MEDIAHUB_HISTORY_RETENTION_DAYS` / `historyRetentionDays`. The AI concierge adds an excerpt of `~/.gemini/cortex/USER.md` to its prompt only after you opt in (`"aiProfileContext": true` or `MEDIAHUB_AI_PROFILE_CONTEXT=1`).

> **Watch progress across the Peer Mesh.** Players report progress to their hub on pause, seek, stop and completion, and at most every 15 s while playing. The hub forwards an item's latest position to each peer at most once per 30 s window (`MEDIAHUB_PEER_PROGRESS_PUSH_MS`, milliseconds; `0` sends every report), and at once on pause, stop, completion or a manual watched change, through the lightweight `POST /api/hub/peer/remote/playback`. Peers that predate that route get the same record through `/remote/sync`.

> **Background Peer Mesh sync.** Every 5 minutes (`MEDIAHUB_PEER_SYNC_INTERVAL_MS`, milliseconds, at least 30000) and a few seconds after a watchlist or rating change, each hub exchanges watch state, watchlist, ratings, watched-archive records and removal tombstones with its peers. A removed watchlist entry or cleared rating travels as a deletion record, and the newer of the change and the deletion wins on every hub, so a peer that still has the old entry no longer brings it back (hubs that predate this keep their own copy until they are updated). Only records that changed since the other hub last confirmed them are sent, so an idle mesh exchanges empty lists; both sides start over with a full exchange after a restart and at least every 6 hours. Peer catalogs are re-validated with an ETag (`304 Not Modified` when nothing changed) and downloaded in full at least every 30 minutes. Hubs that predate delta sync keep working: they receive the changed records and answer with their full state as before. Large exchanges (the first sync, the 6-hour full resend, a hub that was offline for long) are split into requests of at most 1.5 MB (`MEDIAHUB_PEER_SYNC_BATCH_BYTES` lowers it) so they stay under the 2 MB request limit, responses are paged the same way, and the catalog is fetched in pages of 500 items. A peer that refuses a sync shows the reason in the Peer Mesh panel (`syncError` in `/api/hub/peer/status`).

| File | macOS | Windows |
| :--- | :--- | :--- |
| **Database** | `~/Library/Application Support/MediaHub/mediahub.db` | `%LOCALAPPDATA%\MediaHub\mediahub.db` |
| **Secrets** | `~/Library/Application Support/MediaHub/secrets.json` | `%LOCALAPPDATA%\MediaHub\secrets.json` |
| **Prowlarr Config** | `~/Library/Application Support/Prowlarr/config.xml` | `C:\ProgramData\Prowlarr\config.xml` |
| **Sonos Config** | `~/.config/sonos-beam/config.json` | `%APPDATA%\sonos-beam\config.json` |
| **Media Library** | `~/Media/{Movies,TV,Music,Audiobooks,Books,Games}` | `%USERPROFILE%\Media\{Movies,TV,Music,Audiobooks,Books,Games}` |

**`secrets.json` keys.** Every key is optional; an environment variable, where one is listed, wins over the file. Keep the file readable only by your user: it is plain JSON (UTF-8; a leading byte-order mark, as Windows PowerShell 5.1 and some editors write, is fine). If the file does not parse, the server and the Python MCP bridge ignore it and log a warning naming the file, so check `daemon.log` when your keys seem to have no effect.

| Key | Env | Purpose |
| :--- | :--- | :--- |
| `tmdbReadAccessToken` | `TMDB_READ_ACCESS_TOKEN` | **Preferred TMDB credential**: the *API Read Access Token* from your TMDB account settings. Sent as `Authorization: Bearer`, never in a URL. A token pasted into `tmdbApiKey` is recognised too. |
| `tmdbApiKey` | `TMDB_API_KEY` | Legacy TMDB v3 API key. Still works, but TMDB only accepts it as `?api_key=` in the URL, where proxies and logs can see it, so it is used only when no read access token is set. |
| `prowlarrApiKey` | `PROWLARR_API_KEY` | Prowlarr API key (read from Prowlarr's `config.xml` when unset). Sent as `X-Api-Key`. |
| `metacriticApiKey` | `METACRITIC_API_KEY` | Enables the Metacritic lists and Metascore (off when unset). |
| `transmissionRpcUrl`, `transmissionRpcUsername`, `transmissionRpcPassword` | `TRANSMISSION_RPC_*` | Transmission RPC address and Basic-auth login. |
| `agentRemoteToken` | `MEDIAHUB_MCP_TOKEN` | Bearer token for remote MCP / `/api/v1` agents. |
| `agentRemoteTokenSha256` | | Instead of `agentRemoteToken`: the SHA-256 (hex) of that token, so the file does not hold the token itself (`node -e "console.log(require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" <token>`). Used only when no plain token is configured. |
| `accessTokens` | | Per-peer and per-device tokens, stored as hashes; manage them with `npm run tokens` (see [SECURITY.md](SECURITY.md)). |
| `peers` | `MEDIAHUB_PEERS` | Peer hubs: `name`, `label`, `url`, and `token` (the token *that* hub issued for this one; plain text because it is presented). |
| `peerToken` | `MEDIAHUB_PEER_TOKEN` | Legacy shared peer token, accepted with reduced scopes until you retire it. |
| `nodeName`, `nodeLabel` | `MEDIAHUB_NODE_NAME`, `MEDIAHUB_NODE_LABEL` | This hub's name in the Peer Mesh (default: the host name). |
| `peerListenHost`, `peerListenPort`, `peerClientApi` | `MEDIAHUB_PEER_HOST`, `MEDIAHUB_PEER_PORT`, `MEDIAHUB_PEER_CLIENT_API` | Dedicated peer listener (see [SECURITY.md](SECURITY.md)). |
| `tvLan`, `tvLanHost`, `tvLanPort` | `MEDIAHUB_TV_LAN`, `MEDIAHUB_TV_HOST`, `MEDIAHUB_TV_PORT` | Opt-in Apple TV LAN bridge. |

---

## Security Model

MediaHub is single-user and local-first, but the Peer Mesh, the phone and Apple TV apps, and remote agents are reachable from other machines by design. [SECURITY.md](SECURITY.md) lists who is trusted with what, how to expose a hub safely, and which test covers each guarantee.

- **Loopback-Only Default & CSRF / DNS-Rebinding Protection:** Core desktop & admin endpoints stay loopback-only (`127.0.0.1:3100`). A request is local only when its TCP socket is loopback and it carries no reverse-proxy headers; the `Host` header never grants access. The daemon refuses a non-loopback `HOST` unless `MEDIAHUB_ALLOW_REMOTE=1`, and Peer Mesh / Android traffic belongs on the dedicated token-only peer listener (`127.0.0.1:3110`, see [SECURITY.md](SECURITY.md)). Core endpoints also require the listener's own `Origin`, and every local state-changing request must carry the per-user session secret from `session.key` in `X-MediaHub-Session`: the Windows and macOS apps send it for you; to use the web UI in a plain browser on the same machine, open the link printed by `cd server && npm run tokens -- session-url` once (see [SECURITY.md](SECURITY.md)). All `/mcp` and `/api/v1/*` routes strictly reject **any** browser `Origin:` header (`403 browser_origin_forbidden`) and return `Cache-Control: no-store`.
- **Private-LAN PIN-Authenticated TV Bridge (`:3101`):** Off unless you opt in with `MEDIAHUB_TV_LAN=1` (or `"tvLan": true` in `secrets.json`; `MEDIAHUB_TV_HOST` / `tvLanHost` and `MEDIAHUB_TV_PORT` / `tvLanPort` pick the address, default `0.0.0.0:3101`, and a public address needs `MEDIAHUB_ALLOW_REMOTE=1`). The Apple TV LAN bridge accepts requests exclusively from RFC 1918 private LAN / Tailscale CGNAT (`100.64.0.0/10`) addresses, gates pairing behind an interactive 6-digit desktop PIN, and requires a scoped Bearer token for all library, streaming, download, and Top Shelf endpoints.
- **Per-Device Tokens, Scopes & Removal Approval:** Every peer hub and phone gets its own revocable, scoped access token (`cd server && npm run tokens -- issue --name <who> --kind peer|device`); `secrets.json` stores only hashes. Peers get read + sync, phones get read + playback, and nothing short of an explicit `client:admin` scope can delete storage, change settings or run the organizer. File removals requested by another hub wait for approval in Ops Center → Storage, state-changing peer calls are signed against replay, and `audit.log` records which token did what. The old shared `peerToken` keeps working with reduced scopes until you retire it (see [SECURITY.md](SECURITY.md) for the migration steps).
- **Optional Remote Bearer Auth & Kill Switch:** Remote agent access requires explicitly setting `MEDIAHUB_MCP_TOKEN` / `agentRemoteToken` (verified via constant-time `crypto.timingSafeEqual`). Toggle `agent_mcp_enabled` to `false` (or set `MEDIAHUB_MCP_ENABLED=false`) to immediately disable `/mcp` and `/api/v1/tool/*` (`503`).
- **Strictly SFW & Secret Isolation:** MediaHub strips adult/XXX categories and releases unconditionally across discovery, local FTS5 indexing, Peer Mesh sync, Apple TV feeds, and AI routes. `secrets.json` API keys and tokens are automatically redacted from all config outputs.
- **Recoverable Cleanup & Guarded Deletes:** File removals send items to OS Trash / Recycle Bin, path containment is symlink-aware (`isPathInside`), subtitle downloads enforce a strict domain allowlist, and agent-driven file removal (`mediahub_remove_files`, `mediahub_downloads` remove with `delete_data`) is two-step: the first call only returns a summary and a short-lived single-use `confirmation_token` that must be echoed back after the user approves.

---

## Documentation

- [tvos/MediaHubTV/README.md](tvos/MediaHubTV/README.md) — Native Apple TV 4K Liquid Glass app, Top Shelf Extension, PIN pairing, and wireless deploy guide.
- [mcp/README.md](mcp/README.md) — MCP client setup, 13 tools, 5 resources, 4 prompts, REST/SSE API, and guardrails.
- [skills/media-hub/SKILL.md](skills/media-hub/SKILL.md) — Drop-in portable AI agent skill.
- [llms.txt](llms.txt) — Concise machine-readable index for LLMs and autonomous coding agents.
- [AGENTS.md](AGENTS.md) — Developer & coding-agent workspace context.
- [SECURITY.md](SECURITY.md) — Threat model, security boundaries, and disclosure policy.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Local build, test, and contribution guidelines.
