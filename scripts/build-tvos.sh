#!/usr/bin/env bash
set -euo pipefail

# Build, sign, and wirelessly deploy MediaHubTV onto Apple TV 4K over Wi-Fi from macOS.
#
# Usage:
#   DEVELOPMENT_TEAM=XXXXXXXXXX bash scripts/build-tvos.sh
#   DEVELOPMENT_TEAM=XXXXXXXXXX APPLE_TV_NAME="Living Room" bash scripts/build-tvos.sh
#   bash scripts/build-tvos.sh --generate-only   # Generates MediaHubTV.xcodeproj without building

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TVOS_DIR="$ROOT/tvos/MediaHubTV"
PROJ="$TVOS_DIR/MediaHubTV.xcodeproj"
DERIVED="$TVOS_DIR/.build/DerivedData"
APPLE_TV_NAME="${APPLE_TV_NAME:-Apple TV}"
TEAM_ID="${DEVELOPMENT_TEAM:-}"
BUNDLE_ID="${TVOS_BUNDLE_ID:-com.mediahub.tv}"

if ! command -v xcodegen >/dev/null 2>&1; then
  echo "Installing xcodegen via Homebrew..."
  brew install xcodegen
fi

ASSETS_DIR="$TVOS_DIR/Resources/Assets.xcassets"
if [[ ! -d "$ASSETS_DIR/App Icon & Top Shelf Image.brandassets" ]]; then
  echo "==> Generating tvOS layered 3D App Icon & Top Shelf assets..."
  swift "$ROOT/scripts/make_tvos_assets.swift" "$ASSETS_DIR"
fi

echo "==> Generating $PROJ from project.yml..."
(cd "$TVOS_DIR" && xcodegen generate)

if [[ "${1:-}" == "--generate-only" ]]; then
  echo "==> Generated $PROJ"
  exit 0
fi

if [[ ! -d "/Applications/Xcode.app" ]]; then
  echo "ERROR: /Applications/Xcode.app is not installed yet."
  echo "Install Xcode from the Mac App Store (open 'macappstore://apps.apple.com/app/id497799835'),"
  echo "then run: sudo xcode-select -s /Applications/Xcode.app/Contents/Developer"
  echo "and install the tvOS platform SDK via: xcodebuild -downloadPlatform tvOS"
  exit 1
fi

export DEVELOPER_DIR="/Applications/Xcode.app/Contents/Developer"

# Verify tvOS SDK is installed
if ! xcodebuild -showsdks 2>/dev/null | grep -q "appletvos"; then
  echo "==> Downloading tvOS platform SDK via xcodebuild..."
  xcodebuild -downloadPlatform tvOS
fi

# Auto-detect Development Team ID from Xcode preferences or keychain if not passed
if [[ -z "$TEAM_ID" ]]; then
  TEAM_ID="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*(\([A-Z0-9]\{10\}\)).*/\1/p' | head -n1 || true)"
fi
if [[ -z "$TEAM_ID" ]]; then
  TEAM_ID="$(defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier 2>/dev/null | sed -n 's/.*teamID = \([A-Z0-9]\{10\}\);.*/\1/p' | head -n1 || true)"
fi

if [[ -z "$TEAM_ID" ]]; then
  echo "ERROR: No Apple Development Team ID detected."
  echo "Open $PROJ in Xcode once -> Settings -> Accounts -> Sign in with your Apple ID (free Personal Team works!),"
  echo "select Signing & Capabilities -> Team, or pass DEVELOPMENT_TEAM=<10-char-team-id>."
  exit 1
fi

echo "==> Looking for paired Apple TV ('$APPLE_TV_NAME') via xcrun devicectl..."
DEVICE_INFO="$(xcrun devicectl list devices --json-output /tmp/tvos_devices.json >/dev/null 2>&1 && python3 - <<PY
import json
data = json.load(open('/tmp/tvos_devices.json'))
devs = data.get('result', {}).get('devices', [])
target = '${APPLE_TV_NAME}'.lower()
for d in devs:
    name = (d.get('deviceProperties', {}).get('name') or '').lower()
    hw = (d.get('hardwareProperties', {}).get('platform') or '').lower()
    if 'tvos' in hw and (target in name or not target):
        cid = d.get('identifier') or ''
        udid = d.get('hardwareProperties', {}).get('udid') or cid
        print(f"{cid}|{udid}")
        break
PY
)"
DEVICE_ID="${DEVICE_INFO%%|*}"
DEVICE_UDID="${DEVICE_INFO#*|}"
if [[ "$DEVICE_UDID" == "$DEVICE_INFO" ]]; then DEVICE_UDID="$DEVICE_ID"; fi

DEST="generic/platform=tvOS"
if [[ -n "$DEVICE_UDID" ]]; then
  DEST="platform=tvOS,id=$DEVICE_UDID"
fi

echo "==> Building MediaHubTV for tvOS (Team: $TEAM_ID, Bundle: $BUNDLE_ID, Dest: $DEST)..."
# Try cached provisioning profile first (works headlessly in background LaunchAgents without Xcode GUI keychain ACL),
# falling back to -allowProvisioningUpdates -allowProvisioningDeviceRegistration on fresh setups.
if ! xcodebuild \
  -project "$PROJ" \
  -scheme MediaHubTV \
  -configuration Release \
  -destination "$DEST" \
  -derivedDataPath "$DERIVED" \
  DEVELOPMENT_TEAM="$TEAM_ID" \
  APP_BUNDLE_ID="$BUNDLE_ID" \
  CODE_SIGN_STYLE=Automatic \
  build; then
  echo "==> Retrying with -allowProvisioningUpdates -allowProvisioningDeviceRegistration..."
  xcodebuild \
    -project "$PROJ" \
    -scheme MediaHubTV \
    -configuration Release \
    -destination "$DEST" \
    -derivedDataPath "$DERIVED" \
    -allowProvisioningUpdates \
    -allowProvisioningDeviceRegistration \
    DEVELOPMENT_TEAM="$TEAM_ID" \
    APP_BUNDLE_ID="$BUNDLE_ID" \
    CODE_SIGN_STYLE=Automatic \
    build
fi

APP_PATH="$DERIVED/Build/Products/Release-appletvos/MediaHubTV.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "ERROR: Built app not found at $APP_PATH"
  exit 1
fi

if [[ -z "$DEVICE_ID" ]]; then
  echo "WARNING: Built $APP_PATH cleanly, but no paired Apple TV was found by devicectl."
  echo "Pair once in Xcode -> Product -> Destination -> Manage Devices while Apple TV is on:"
  echo "  Settings -> Remotes and Devices -> Remote App and Devices"
  echo "Then re-run: DEVELOPMENT_TEAM=$TEAM_ID bash scripts/build-tvos.sh"
  exit 0
fi

echo "==> Installing MediaHubTV wirelessly to Apple TV ($DEVICE_ID)..."
xcrun devicectl device install app --device "$DEVICE_ID" "$APP_PATH"
echo "==> Done! MediaHubTV installed on '$APPLE_TV_NAME'."
