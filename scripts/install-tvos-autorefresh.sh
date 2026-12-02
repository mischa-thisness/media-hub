#!/usr/bin/env bash
set -euo pipefail

# Installs a macOS LaunchAgent that silently re-signs & wirelessly pushes MediaHubTV
# to your Apple TV every 5 days so free Apple ID 7-day provisioning never expires.
#
# Usage:
#   DEVELOPMENT_TEAM=XXXXXXXXXX bash scripts/install-tvos-autorefresh.sh

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEAM_ID="${DEVELOPMENT_TEAM:-}"
APPLE_TV_NAME="${APPLE_TV_NAME:-Apple TV}"
BUNDLE_ID="${TVOS_BUNDLE_ID:-com.mediahub.tv}"
PLIST="$HOME/Library/LaunchAgents/com.mediahub.tvos-refresh.plist"
LOG="$HOME/Library/Logs/mediahub-tvos-refresh.log"

if [[ -z "$TEAM_ID" ]]; then
  echo "Pass DEVELOPMENT_TEAM=<your-10-char-team-id> (from Xcode -> Signing & Capabilities)."
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.mediahub.tvos-refresh</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$ROOT/scripts/build-tvos.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>DEVELOPMENT_TEAM</key>
    <string>$TEAM_ID</string>
    <key>APPLE_TV_NAME</key>
    <string>$APPLE_TV_NAME</string>
    <key>TVOS_BUNDLE_ID</key>
    <string>$BUNDLE_ID</string>
  </dict>
  <key>StartInterval</key>
  <integer>432000</integer>
  <key>StandardOutPath</key>
  <string>$LOG</string>
  <key>StandardErrorPath</key>
  <string>$LOG</string>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/$UID_NUM/com.mediahub.tvos-refresh" 2>/dev/null || true
launchctl bootstrap "gui/$UID_NUM" "$PLIST"
echo "Installed 5-day wireless tvOS auto-refresh LaunchAgent: $PLIST"
echo "Logs: $LOG"
