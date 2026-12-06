# Security Policy

## Reporting a Vulnerability

If you discover a security issue in MediaHub — including CSRF/DNS-rebinding bypasses, secret exposure, path traversal, or SSRF — please report it responsibly via GitHub Security Advisories (`https://github.com/mischa-thisness/media-hub/security/advisories/new`) rather than opening a public issue.

## Security Architecture & Guardrails

MediaHub binds strictly to loopback (`127.0.0.1:3100`) by default with explicit LAN/Tailscale authentication boundaries and defense-in-depth protections:

1. **Loopback-Only Binding & CSRF / DNS-Rebinding Defense**
   - Core routes validate local `Host` headers (`localhost`, `127.0.0.1`, `[::1]`) and reject cross-origin browser requests (`403`).
   - All AI agent routes (`/mcp`, `/api/v1/*`) strictly reject **any** browser `Origin:` header (`403 browser_origin_forbidden`) and return `Cache-Control: no-store`.
2. **Optional Remote Agent Auth & Master Kill Switch**
   - Remote LAN/Tailscale MCP access is disabled by default (`403 loopback_only`).
   - Enabling remote access requires configuring `MEDIAHUB_MCP_TOKEN` (or `agentRemoteToken` in `secrets.json`), verified via constant-time `crypto.timingSafeEqual` (`Authorization: Bearer <token>`).
   - Set `MEDIAHUB_MCP_ENABLED=false` or toggle `agent_mcp_enabled` to `false` to immediately disable `/mcp` and `/api/v1/tool/*` (`503`).
3. **SFW-Only Enforcement & Secret Isolation**
   - MediaHub is strictly SFW-only: adult/XXX torrent categories (`6000–6999`), indexers, and titles are stripped unconditionally across discovery, local FTS5 indexing, Peer Mesh sync, and AI agent routes.
   - `mediahub://config`, `GET /api/v1/config`, and `mediahub_config` automatically redact `tmdbApiKey`, `prowlarrApiKey`, and `agentRemoteToken` — raw `secrets.json` values are never exposed.
4. **Filesystem & Network Safety**
   - Path containment (`isPathInside`) resolves symlinks (`fs.realpathSync`) and blocks traversal outside `MEDIA_ROOT` / `DOWNLOADS_ROOT`.
   - Subtitle downloads enforce a strict host allowlist (`strem.io`, `opensubtitles.org`) and 4 MB size cap.
   - File deletion routes move items to OS Trash / Recycle Bin (never `rm -rf`), and Transmission torrent removal with `delete_data=true` requires explicit `confirm_delete_data=true`.
