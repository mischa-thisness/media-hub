# Contributing to MediaHub

Contributions, bug reports, and platform improvements are welcome!

## Development Setup

### Prerequisites
- **Node.js 22+** (uses built-in `node:sqlite` and `node:test`)
- **Python 3.9+** (stdlib only, for `mcp/media_hub_mcp.py`)
- **macOS (optional native shell):** Xcode Command Line Tools (`swiftc`) on macOS 14+
- **Windows (optional native shell):** [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0)

### Local Build & Test

```bash
# 1. Build & run server + embedded MCP tests
cd server
npm ci
npm test

# 2. Build React 19 + Vite frontend
cd ../web
npm ci
npm run build

# 3. Run Python universal MCP self-test (isolated temp DB, zero mutation)
cd ..
python3 mcp/media_hub_mcp.py --self-test
```

### Windows Native Shell Build
```powershell
dotnet build windows/MediaHubApp/MediaHubApp.csproj -c Release
```

## Contribution Guidelines

1. **Zero Secrets / Zero PII:** Never commit `secrets.json`, `mediahub.db`, personal hostnames, private LAN/Tailscale IPs, serial numbers, or personal file paths. All user-specific values belong in runtime config files outside Git. Third-party API keys are read from `secrets.json` or environment variables, never written into source or into stored URLs. CI scans every push and pull request with [gitleaks](https://github.com/gitleaks/gitleaks) (`.gitleaks.toml`) and runs `python3 scripts/secret_audit.py`, which you can run locally (`--self-test` checks its rules); test fixtures must use obviously fake values such as `placeholder-...` or `test-...`.
2. **Preserve Hard Security Boundaries:**
   - Never relax `Host` / `Origin` CSRF checks or loopback defaults, and never treat the `Host` header as proof that a caller is local: use `isLocalRequest()` from `server/src/locality.ts` (socket address + no proxy forwarding headers).
   - Never expose raw `secrets.json` keys or tokens over `/mcp`, `/api/v1/*`, or SSE, and preserve strict SFW filtering across indexers and APIs.
3. **Keep Parity Across MCP Transports:** When adding or updating an MCP tool in `server/src/mcp.ts`, update `mcp/media_hub_mcp.py`, `mcp/README.md`, `skills/media-hub/SKILL.md`, and `llms.txt` to match, and add tests in `server/src/__tests__/mcp.test.ts`.
4. **Keep the Web/Server Route Contract:** `server/src/__tests__/route_contract.test.ts` checks that every `/api/...` literal in `web/src` resolves to an Express route (method included when the call passes `{ method: ... }`). Rename a route on both sides in the same change. Unknown `/api`, `/torznab` and `/mcp` paths answer with a JSON 404, never with the SPA's `index.html`.
5. **Verify Before Submitting:** Ensure `cd server && npm test`, `cd web && npm run build`, `python3 mcp/media_hub_mcp.py --self-test`, and `python3 scripts/secret_audit.py` all exit `0`.
