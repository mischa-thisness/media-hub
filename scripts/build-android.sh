#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="$ROOT/android/MediaHubAndroid"
SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
ADB_BIN="${ADB:-$(command -v adb || echo /opt/homebrew/bin/adb)}"
# adb, aimed at $ANDROID_SERIAL when it is set. A function rather than an optional-args array: with set -u,
# bash before 4.4 (macOS /bin/bash 3.2) treats "${EMPTY_ARRAY[@]}" as an unbound variable (COR-27).
adb_cmd() {
  if [[ -n "${ANDROID_SERIAL:-}" ]]; then
    "$ADB_BIN" -s "$ANDROID_SERIAL" "$@"
  else
    "$ADB_BIN" "$@"
  fi
}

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
  if adb_cmd get-state >/dev/null 2>&1; then
    echo "==> Installing MediaHub onto connected Android device..."
    if ! adb_cmd install -r "$APK_PATH"; then
      echo "ERROR: install failed. If the phone has a build signed with a different key (for example an" >&2
      echo "       older debug build), remove it with 'adb uninstall dev.mediahub.android' and run this again." >&2
      echo "       Uninstalling clears the app's saved Mesh settings; re-enter them or use provision.json." >&2
      exit 1
    fi
    PROVISION_FILE="$HOME/.config/mediahub-android/provision.json"
    EXTERNAL_PROVISION="/sdcard/Android/data/dev.mediahub.android/files/provision.json"
    PROVISION_EXTERNAL=0
    if [[ -f "$PROVISION_FILE" ]]; then
      PROVISION_INTERNAL=0
      if [[ "$BUILD_VARIANT" == "debug" ]]; then
        # Debuggable builds allow run-as: stream the file straight into app-internal storage (mode 600),
        # so the token never touches shared storage.
        echo "==> Writing one-time Mesh provisioning file into app-internal storage..."
        if adb_cmd shell "run-as dev.mediahub.android sh -c 'umask 077; mkdir -p files && cat > files/provision.json'" < "$PROVISION_FILE"; then
          PROVISION_INTERNAL=1
        fi
      fi
      if [[ "$PROVISION_INTERNAL" != "1" ]]; then
        # Release builds are not debuggable, so run-as is unavailable. App-scoped external storage is not
        # readable by other apps (Android 11+, minSdk 33); the app ingests and deletes the file at launch,
        # and this script removes it afterwards in any case.
        echo "==> Pushing one-time Mesh provisioning file (ingested and deleted at launch)..."
        adb_cmd shell "mkdir -p /sdcard/Android/data/dev.mediahub.android/files"
        adb_cmd push "$PROVISION_FILE" "$EXTERNAL_PROVISION" >/dev/null
        PROVISION_EXTERNAL=1
      fi
    fi
    adb_cmd shell am start -n dev.mediahub.android/.MainActivity >/dev/null
    if [[ "$PROVISION_EXTERNAL" == "1" ]]; then
      # Wait up to 15 s for the app to ingest the file, then delete any leftover copy.
      for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
        if [[ -z "$(adb_cmd shell "[ -e $EXTERNAL_PROVISION ] && echo present" 2>/dev/null | tr -d '\r')" ]]; then
          break
        fi
        sleep 1
      done
      if [[ -n "$(adb_cmd shell "[ -e $EXTERNAL_PROVISION ] && echo present" 2>/dev/null | tr -d '\r')" ]]; then
        adb_cmd shell "rm -f $EXTERNAL_PROVISION"
        echo "WARNING: the app did not ingest provision.json within 15 s; removed it from the phone. Enter the settings in the app instead." >&2
      else
        echo "==> Provisioning file ingested and removed from the phone."
      fi
    fi
    echo "==> MediaHub installed and launched on Android!"
  else
    echo "==> No ADB device online; skipping install."
  fi
fi
