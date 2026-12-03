#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_BUNDLE="/Applications/MediaHub.app"
PLIST="$HOME/Library/LaunchAgents/com.mediahub.daemon.plist"

echo "==> Building MediaHub server..."
(cd "$ROOT/server" && npm ci --no-audit --no-fund && npm run build)

echo "==> Building MediaHub web UI..."
(cd "$ROOT/web" && npm ci --no-audit --no-fund && npm run build)

echo "==> Generating macOS app icon..."
if [[ ! -f "$ROOT/MediaHub.icns" ]]; then
  swift "$ROOT/make_icon.swift" "$ROOT/MediaHub.iconset"
  iconutil -c icns "$ROOT/MediaHub.iconset" -o "$ROOT/MediaHub.icns"
fi

echo "==> Compiling native Apple Silicon MediaHub.app..."
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp -f "$ROOT/MediaHub.icns" "$APP_BUNDLE/Contents/Resources/MediaHub.icns"

cat > "$APP_BUNDLE/Contents/Info.plist" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>MediaHub</string>
  <key>CFBundleExecutable</key>
  <string>MediaHubApp</string>
  <key>CFBundleIconFile</key>
  <string>MediaHub</string>
  <key>CFBundleIdentifier</key>
  <string>com.mediahub.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>MediaHub</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>4.1.0</string>
  <key>CFBundleVersion</key>
  <string>4.1.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

# Tell the app where this checkout's server and node live, so it can start the daemon itself when the
# LaunchAgent is missing or does not come up (see ensureDaemonsReady in MediaHubApp.swift).
plutil -replace MediaHubServerDir -string "$ROOT/server" "$APP_BUNDLE/Contents/Info.plist"
NODE_PATH_FOR_APP="$(command -v node || true)"
if [[ -n "$NODE_PATH_FOR_APP" ]]; then
  plutil -replace MediaHubNodePath -string "$NODE_PATH_FOR_APP" "$APP_BUNDLE/Contents/Info.plist"
fi
# A custom data dir or port set while building is recorded too: the app opened from Finder does not see the
# environment setup-macos.sh writes into the LaunchAgent, and would otherwise look for :3100 and the default dir.
if [[ -n "${MEDIAHUB_DATA_DIR:-}" ]]; then
  plutil -replace MediaHubDataDir -string "$(cd "$MEDIAHUB_DATA_DIR" 2>/dev/null && pwd || echo "$MEDIAHUB_DATA_DIR")" "$APP_BUNDLE/Contents/Info.plist"
fi
if [[ -n "${PORT:-}" ]]; then
  plutil -replace MediaHubPort -string "$PORT" "$APP_BUNDLE/Contents/Info.plist"
fi

TMP_BIN="$(mktemp "${TMPDIR:-/tmp}/MediaHubApp.XXXXXX")"
trap 'rm -f "$TMP_BIN"' EXIT
swiftc -O -target arm64-apple-macosx14.0 \
  "$ROOT/MediaHubApp.swift" \
  -framework AppKit -framework WebKit \
  -o "$TMP_BIN"

pkill -x MediaHubApp 2>/dev/null || true
sleep 0.4
mv "$TMP_BIN" "$APP_BUNDLE/Contents/MacOS/MediaHubApp"
chmod 755 "$APP_BUNDLE/Contents/MacOS/MediaHubApp"
# Hardened runtime (SEC-19) stops other processes from attaching to the app or injecting libraries into it; the
# app needs no runtime exceptions (WebKit's JIT runs in Apple's own WebContent process). The bundle is signed ad hoc
# for this Mac unless MEDIAHUB_CODESIGN_IDENTITY names a "Developer ID Application" identity from your keychain;
# notarize such a build with `xcrun notarytool submit` before handing it to anyone else.
SIGN_IDENTITY="${MEDIAHUB_CODESIGN_IDENTITY:--}"
SIGN_ARGS=(--force --deep --options runtime --sign "$SIGN_IDENTITY")
if [[ "$SIGN_IDENTITY" != "-" ]]; then
  SIGN_ARGS+=(--timestamp)
fi
codesign "${SIGN_ARGS[@]}" "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"

# Install (or refresh) the com.mediahub.daemon LaunchAgent from macos/com.mediahub.daemon.plist and restart it.
# Set MEDIAHUB_SKIP_LAUNCHAGENT=1 to manage the daemon yourself; the app then starts node on its own when
# nothing answers on its port (PORT, default 3100).
if [[ "${MEDIAHUB_SKIP_LAUNCHAGENT:-0}" == "1" ]]; then
  echo "==> MEDIAHUB_SKIP_LAUNCHAGENT=1: leaving $PLIST alone."
else
  echo "==> Installing and restarting com.mediahub.daemon..."
  bash "$ROOT/scripts/setup-macos.sh" --register-daemon --server-dir "$ROOT/server"
fi

echo "==> Done! Launch /Applications/MediaHub.app or press ⌘R."
