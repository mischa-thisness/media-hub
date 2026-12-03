#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="$ROOT/android/MediaHubAndroid"
SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
ADB_BIN="${ADB:-$(command -v adb || echo /opt/homebrew/bin/adb)}"
DEVICE_ARG=()
if [[ -n "${ANDROID_SERIAL:-}" ]]; then
  DEVICE_ARG=(-s "$ANDROID_SERIAL")
fi

if [[ -z "${JAVA_HOME:-}" ]]; then
  for candidate in \
    "/opt/homebrew/opt/openjdk@21" \
    "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home" \
    "/Applications/Android Studio.app/Contents/jbr/Contents/Home" \
    "/usr/lib/jvm/java-21-openjdk-amd64"; do
    if [[ -x "$candidate/bin/java" ]]; then
      export JAVA_HOME="$candidate"
      export PATH="$JAVA_HOME/bin:$PATH"
      break
    fi
  done
fi

if [[ ! -d "$SDK_DIR" ]]; then
  echo "ERROR: Android SDK not found at $SDK_DIR (set ANDROID_HOME)." >&2
  exit 1
fi

# release (default): signed, not debuggable, R8-shrunk. debug: debuggable development build only.
BUILD_VARIANT="${BUILD_VARIANT:-release}"
KEYSTORE_PROPS="$HOME/.config/mediahub-android/keystore.properties"
case "$BUILD_VARIANT" in
  release)
    GRADLE_TASK=":app:assembleRelease"
    APK_PATH="$ANDROID_DIR/app/build/outputs/apk/release/app-release.apk"
    if [[ ! -f "$KEYSTORE_PROPS" ]]; then
      echo "ERROR: release builds are signed with the key described in $KEYSTORE_PROPS" >&2
      echo "       (storeFile, storePassword, keyAlias, keyPassword). Create it, or run" >&2
      echo "       BUILD_VARIANT=debug bash scripts/build-android.sh for a debuggable development build." >&2
      exit 1
    fi
    ;;
  debug)
    GRADLE_TASK=":app:assembleDebug"
    APK_PATH="$ANDROID_DIR/app/build/outputs/apk/debug/app-debug.apk"
    echo "WARNING: BUILD_VARIANT=debug builds a debuggable APK; anyone with USB/adb access can read the device token from it." >&2
    ;;
  *)
    echo "ERROR: BUILD_VARIANT must be 'release' or 'debug' (got '$BUILD_VARIANT')." >&2
    exit 1
    ;;
esac

printf 'sdk.dir=%s\n' "$SDK_DIR" > "$ANDROID_DIR/local.properties"

echo "==> Building MediaHub native Android APK ($BUILD_VARIANT, compileSdk 36, Media3 ExoPlayer + FFmpeg)..."
(cd "$ANDROID_DIR" && ./gradlew "$GRADLE_TASK" --no-daemon)

if [[ ! -f "$APK_PATH" ]]; then
  echo "ERROR: Expected APK not found at $APK_PATH" >&2
  exit 1
fi

echo "==> Built APK: $APK_PATH"

if [[ "${SKIP_INSTALL:-0}" != "1" ]] && [[ -x "$ADB_BIN" ]]; then
  if "$ADB_BIN" "${DEVICE_ARG[@]}" get-state >/dev/null 2>&1; then
    echo "==> Installing MediaHub onto connected Android device..."
    if ! "$ADB_BIN" "${DEVICE_ARG[@]}" install -r "$APK_PATH"; then
      echo "ERROR: install failed. If the phone has a build signed with a different key (for example an" >&2
      echo "       older debug build), remove it with 'adb uninstall dev.mediahub.android' and run this again." >&2
      echo "       Uninstalling clears the app's saved Mesh settings; re-enter them or use provision.json." >&2
      exit 1
    fi
    PROVISION_FILE="$HOME/.config/mediahub-android/provision.json"
    if [[ -f "$PROVISION_FILE" ]]; then
      echo "==> Pushing one-time Mesh provisioning file (auto-encrypted & wiped on launch)..."
      "$ADB_BIN" "${DEVICE_ARG[@]}" shell "mkdir -p /sdcard/Android/data/dev.mediahub.android/files"
      "$ADB_BIN" "${DEVICE_ARG[@]}" push "$PROVISION_FILE" /sdcard/Android/data/dev.mediahub.android/files/provision.json >/dev/null
    fi
    "$ADB_BIN" "${DEVICE_ARG[@]}" shell am start -n dev.mediahub.android/.MainActivity >/dev/null
    echo "==> MediaHub installed and launched on Android!"
  else
    echo "==> No ADB device online; skipping install."
  fi
fi
