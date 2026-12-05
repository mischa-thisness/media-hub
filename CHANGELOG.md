# Changelog

All notable changes to **MediaHub** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Zima Remote-Mode Safe Desktop Rebuilds (`scripts/build-windows.ps1`, `scripts/build-app.sh`):** Respects `~/.config/media-hub/mode.json` (`"mode": "zima"`) and disabled/unloaded daemon state so automated desktop wrapper updates never re-enable local `MediaHubDaemon` / `com.mediahub.daemon`; `build-app.sh` now also signs with `CODESIGN_IDENTITY` / `Apple Development:` when available.

## [v4.7.0] — 2026-12-04

### Highlights
- **CI & Repo Hygiene:** Upgraded CI to Node 24-compatible Actions (`@v7`/`@v6`) with concurrency/timeouts, normalized `.gitattributes`, and added Dependabot & Issue/PR templates.

### Added
- **Linux Headless NAS/LXC Support & Desktop Remote Hub Mode (`68a5b1c`):** Added Linux headless NAS/LXC server support and desktop remote-hub client mode across `MediaHubApp.swift` (macOS), `MediaHubApp` (Windows 11 + `MpvPlayerBridge`), TypeScript server (`server/src/`), and web UI (`web/src/lib/api.ts`).

### Security
- **Loopback Socket `remoteAddress` Verification (`400dbcc`):** Hardened `localHost` authorization checks to verify the underlying TCP socket's `remoteAddress` is true loopback rather than trusting HTTP `Host` headers alone, and updated the `README.md` Security Model.

## [v4.6.0] — 2026-12-01

### Added
- **Initial MIT Public Release (`cbd5450`):**
  - Sovereign multi-screen cinema hub spanning macOS (`MediaHub.app` + IINA), Windows 11 (`MediaHubApp` + `mpv.net`), native Apple TV 4K (`MediaHubTV` Liquid Glass + Top Shelf + PIN pairing), Android companion, and Peer Mesh streaming.
  - BYO Custom Sources, local Prowlarr/torrent integration, embedded Streamable HTTP & stdio MCP/REST/OpenAPI/SSE server (12 tools, 5 resources, 4 prompts), portable AI agent skill (`skills/media-hub/SKILL.md`), `llms.txt`, `AGENTS.md`, `SECURITY.md`, and `CONTRIBUTING.md`.
