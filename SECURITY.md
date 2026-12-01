# Security Policy

## Reporting a Vulnerability

If you discover a security issue in MediaHub — including CSRF/DNS-rebinding bypasses, secret exposure, path traversal, or SSRF — please report it responsibly via GitHub Security Advisories (`https://github.com/mischa-thisness/media-hub/security/advisories/new`) rather than opening a public issue.

## Security Architecture & Guardrails

MediaHub is engineered as a **strictly local-first** daemon (`127.0.0.1:3100`) with defense-in-depth protections:

1. **Loopback-Only Binding, Socket-Based Locality & CSRF / DNS-Rebinding Defense**
   - The UI/REST/MCP listener binds to `127.0.0.1:3100`. The daemon refuses to start with a non-loopback `HOST` unless `MEDIAHUB_ALLOW_REMOTE=1` is set, and then every non-loopback request needs a bearer token.
   - A request is **local** only if its TCP socket address is loopback, it carries no reverse-proxy headers (`X-Forwarded-For`, `X-Forwarded-Host`, `Forwarded`, `X-Real-IP`, `Via`, `Tailscale-User-*`, ...) and its `Host` header names `localhost`, `127.0.0.1` or `[::1]`. The `Host` header never grants access by itself, and a missing `Host` is treated as remote.
   - Everything else is **remote** and must present a bearer token: the Peer-Mesh token for `/api/hub/peer/remote/*` and the native-client API, the agent token for `/mcp` and `/api/v1/*`. A tailnet `Host` header alone grants nothing, the health check included. The only unauthenticated non-local routes are the three Apple TV bootstrap routes of the private-LAN bridge (`:3101`): `GET /api/hub/health`, `POST /api/hub/tv/pair/claim` (6-digit PIN) and `GET /api/hub/tv/topshelf` (once a TV is paired). They require a socket address in RFC 1918 / Tailscale CGNAT space that reached the daemon directly (no reverse-proxy headers) and a private-LAN `Host`; everything else on that bridge needs a PIN-paired TV device token.
   - **Dedicated peer listener:** when a `peerToken` is configured, a second listener starts on `127.0.0.1:3110` (`MEDIAHUB_PEER_HOST` / `MEDIAHUB_PEER_PORT`, or `peerListenHost` / `peerListenPort` in `secrets.json`; set the port to `off` to disable it). Requests on it are never local, a Peer-Mesh bearer token is mandatory, and only `/api/hub/peer/remote/*` is served. Set `MEDIAHUB_PEER_CLIENT_API=1` (or `"peerClientApi": true`) to also serve the non-agent client API that the Android app needs (a PIN-paired Apple TV device token is accepted for that client API too, never for `/api/hub/peer/remote/*`). It may bind to loopback or to a Tailscale address (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`); other addresses need `MEDIAHUB_ALLOW_REMOTE=1`.
   - **Point your Tailscale front end at the peer listener**, e.g. `tailscale serve --bg --https=8446 http://127.0.0.1:3110`, not at port 3100. A front end that still targets 3100 keeps working for token-bearing callers as long as it is an HTTP reverse proxy that adds forwarding headers; a plain TCP forwarder in front of 3100 would make remote callers look local and must not be used.
   - Core routes reject cross-origin browser requests (`403`).
   - **Android loopback proxy:** the app's in-process `127.0.0.1` proxy attaches the Peer-Mesh token only to requests from its own WebView, proven by a random per-launch secret held in an `HttpOnly` cookie in the app-private cookie store. It checks `Host` and `Origin`, forwards `Origin` to the hub, proxies only `/`, static assets and `/api/hub/*`, and answers `403` to every other app or browser on the phone.
   - All AI agent routes (`/mcp`, `/api/v1/*`) strictly reject **any** browser `Origin:` header (`403 browser_origin_forbidden`) and return `Cache-Control: no-store`.
2. **Optional Remote Agent Auth & Master Kill Switch**
   - Remote MCP access is disabled by default (`403 loopback_only`), including for callers that arrive through a loopback reverse proxy.
   - Enabling remote access requires configuring `MEDIAHUB_MCP_TOKEN` (or `agentRemoteToken` in `secrets.json`), verified via constant-time `crypto.timingSafeEqual` (`Authorization: Bearer <token>`).
   - Set `MEDIAHUB_MCP_ENABLED=false` or toggle `agent_mcp_enabled` to `false` to immediately disable `/mcp` and `/api/v1/tool/*` (`503`).
3. **SFW-Only Enforcement & Secret Isolation**
   - MediaHub is strictly SFW-only: adult/XXX torrent categories (`6000–6999`), indexers, and titles are stripped unconditionally across discovery, local FTS5 indexing, Peer Mesh sync, and AI agent routes.
   - `mediahub://config`, `GET /api/v1/config`, and `mediahub_config` automatically redact `tmdbApiKey`, `prowlarrApiKey`, and `agentRemoteToken` — raw `secrets.json` values are never exposed.
4. **Filesystem & Network Safety**
   - Path containment (`isPathInside`) resolves symlinks (`fs.realpathSync`) and blocks traversal outside `MEDIA_ROOT` / `DOWNLOADS_ROOT`.
   - Subtitle downloads enforce a strict host allowlist (`strem.io`, `opensubtitles.org`) and 4 MB size cap.
   - **The daemon never starts programs for an HTTP caller.** `/api/hub/library/launch-game` is gone (`410`). Games are launched only by the desktop shell (WebView2 / WKWebView native bridge), which confines the path to `Media/Games`, shows the full path and asks for approval the first time a file is run or after it changes (approvals are kept in `game-launch-approvals.json` in the data directory), and hands the path to ShellExecute / `NSWorkspace` as a single file name, never to `cmd.exe`. A plain browser, the Android app, peers and AI agents cannot launch anything.
   - **Game downloads are quarantined.** Game torrents queued locally, by a peer or through MCP, and non-ROM game files pulled from a peer, land in `Media/Game Downloads`, outside `Media/Games`. Executables and installers there are listed as "review" items that can only be revealed in the file manager, shortcuts and scripts (`.lnk`, `.url`, `.bat`) are not listed, and ROM images stay playable in the in-browser emulator. Move or install a reviewed download into `Media/Games` yourself to make it launchable.
   - File deletion routes move items to OS Trash / Recycle Bin (never `rm -rf`), and Transmission torrent removal with `delete_data=true` requires explicit `confirm_delete_data=true`.
