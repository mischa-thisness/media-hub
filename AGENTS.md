# MediaHub — Workspace & Coding Agent Context

Read [README.md](README.md), [tvos/MediaHubTV/README.md](tvos/MediaHubTV/README.md), [mcp/README.md](mcp/README.md), and [SECURITY.md](SECURITY.md) for full architecture, MCP specs, and security invariants.

## Quick Orientation
- **Public Repo (MIT):** `https://github.com/mischa-thisness/media-hub`
- **Current Version:** `v4.7.1` (Liquid Glass Cinema Edition)
- **Components:**
  - **Unified Server (`server/src/`):** Node 22 + TypeScript + Express 5 + built-in `node:sqlite` (`db.ts`), zero-dependency ZIP/EPUB reader (`zip.ts`), scanner (`scanner.ts`), zero-copy organizer (`organizer.ts`), OpenSubtitles v3 (`subtitles.ts`), trackers (`trackers.ts`), user-configured Custom Sources & Book Mirrors (`customSources.ts`, `bookMirrors.ts`), local FTS5 torrent index (`torrentIndex.ts`), curated playlists & critic aggregators (`curatedLists.ts`), release/upgrade scout (`scout.ts`), local IMDb + external ratings (`ratings.ts`), native IINA/mpv JSON IPC controller (`player.ts`), real-time SSE hub (`events.ts`), Peer Mesh CRDT & shared index federation (`peerMesh.ts`), private-LAN Apple TV 6-digit PIN bridge & UDP discovery (`tvPairing.ts`, `routes/tv.ts`), zero-transcode FFmpeg fMP4 HLS remuxer (`tvStream.ts`), Sonos/ADB bridge (`hardware.ts`), AI concierge/dossier (`ai.ts`), and embedded Streamable HTTP MCP + OpenAPI 3.1 + REST v1 (`mcp.ts`).
  - **Frontend (`web/`):** React 19 + Vite + Tailwind CSS v4 SPA served from `server/src/index.ts`.
  - **macOS Native Shell (`MediaHubApp.swift`, `scripts/build-app.sh`):** Swift `WKWebView` + IINA mpv Unix-socket IPC sync + remote-hub client mode (`~/.config/media-hub/mode.json` respected during rebuilds; signs with `CODESIGN_IDENTITY` / `Apple Development:` when available).
  - **Windows Native Shell (`windows/MediaHubApp/`, `scripts/build-windows.ps1`):** C# / .NET 8 WinForms + Edge WebView2 + mpv Named Pipe IPC sync (`MpvPlayerBridge`) + remote-hub client mode (`~/.config/media-hub/mode.json` respected during rebuilds).
  - **Linux Headless NAS / LXC & Remote Hub Mode:** Supports headless Linux server deployments (`MEDIAHUB_ALLOW_PRIVATE_LAN_UI`, `MEDIAHUB_URL`, `MEDIAHUB_STORAGE_LABEL`) paired with desktop thin-client mode via `~/.config/media-hub/mode.json`.
  - **Apple TV 4K Native App (`tvos/MediaHubTV/`, `scripts/build-tvos.sh`, `scripts/make_tvos_assets.swift`, `scripts/install-tvos-autorefresh.sh`):** Native `tvOS` SwiftUI Liquid Glass app + `MediaHubTVTopShelf` live extension, 3D parallax layered App Icon & Top Shelf, zero-transcode 4K HDR HLS playback, target-hub download switching, trailers/cast/filmography, and in-player Up Next + `AVKit` Audio/OpenSubtitles menus.
  - **Android Companion (`android/MediaHubAndroid/`, `scripts/build-android.sh`):** Native Android client.
  - **AI / MCP (`mcp/`, `skills/`, `llms.txt`):** Universal zero-dependency Python 3.9+ stdlib MCP bridge (`mcp/media_hub_mcp.py`, `v4.7.1`, stdio + `--http` + offline read-only SQLite fallback + `--self-test`), portable skill (`skills/media-hub/SKILL.md`), and embedded `:3100/mcp` + `/openapi.json` + `/.well-known/agent.json` + `/api/v1/events`.

## Hard Security & Privacy Invariants
- **Never commit runtime secrets or PII:** `secrets.json`, `mediahub.db`, personal hostnames, private LAN/Tailscale IPs, Apple Team IDs, and device serials/UDIDs live strictly outside the repo (see `config/secrets.example.json`).
- **Strictly SFW & Secret Isolation:** MediaHub is strictly SFW-only across all UI, indexers, curated playlists, Peer Mesh sync, Apple TV endpoints, and AI routes (`/mcp`, `/api/v1/*`, `/api/v1/events`, `mcp/media_hub_mcp.py`); adult/XXX categories and releases are stripped unconditionally, and raw `secrets.json` values are never returned.
- **CSRF / DNS-Rebinding Protection:** Reject any `Origin:` header (`403`) on `/mcp` and `/api/v1/*`, set `Cache-Control: no-store`, verify true loopback via TCP socket `remoteAddress` (never trusting `Host` headers alone), and keep loopback-only by default unless `MEDIAHUB_MCP_TOKEN` / `agentRemoteToken` is configured (verified with constant-time comparison). Keep the `:3101` TV LAN bridge restricted to RFC 1918 / Tailscale CGNAT addresses and Bearer-authenticated via 6-digit PIN pairing.

## UX & Content Quality Invariants
- **Clean Home Focus:** Keep the Home view focused immediately on **Up Next / Continue Watching** and **In Your Library** (no rotating hero carousel clutter and no **In Theaters** shelf).
- **Release Quality Gate:** Filter low-quality `CAM` / `HDCAM` / `TS` / `Telesync` / `Screener` releases out of default movie matching and Smart Download pipelines.
- **Frontier AI Concierge Only:** Pin MediaHub's AI concierge to top-tier reasoning without exposing downgraded Flash-tier model selector toggles in the UI.

## Verification Commands
```bash
cd server && npm test
cd web && npm run build
python3 mcp/media_hub_mcp.py --self-test
```
