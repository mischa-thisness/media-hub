#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_BUNDLE="/Applications/MediaHub.app"
PLIST="$HOME/Library/LaunchAgents/com.mediahub.daemon.plist"

echo "==> Building MediaHub server..."
(cd "$ROOT/server" && npm install --no-audit --no-fund && npm run build)

echo "==> Building MediaHub web UI..."
(cd "$ROOT/web" && npm install --no-audit --no-fund && npm run build)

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
codesign --force --deep --sign - "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"

echo "==> Restarting com.mediahub.daemon..."
UID_NUM="$(id -u)"
if [[ -f "$PLIST" ]]; then
  launchctl bootout "gui/$UID_NUM/com.mediahub.daemon" 2>/dev/null || true
  sleep 0.4
  launchctl bootstrap "gui/$UID_NUM" "$PLIST"
fi

echo "==> Done! Launch /Applications/MediaHub.app or press ⌘R."
