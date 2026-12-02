#!/usr/bin/env bash
# First-time macOS setup for MediaHub (the counterpart of scripts/setup-windows.ps1).
#
#   scripts/setup-macos.sh                      create the data and library folders and a secrets.json template
#   scripts/setup-macos.sh --register-daemon    also install and (re)start the com.mediahub.daemon LaunchAgent
#   scripts/setup-macos.sh --render-plist FILE  only write the rendered LaunchAgent plist to FILE (no launchctl)
#
# Options: --server-dir DIR (default: <repo>/server), --node PATH (default: `command -v node`).
# The LaunchAgent runs `node <server-dir>/dist/index.js`, starts at login, restarts after a crash and logs to
# ~/Library/Logs/MediaHub/daemon.log. MEDIAHUB_DATA_DIR, MEDIAHUB_MEDIA_DIR and MEDIAHUB_DOWNLOADS_DIR, when set
# while this script runs, are written into the LaunchAgent so the daemon keeps using the same folders.
# Written for the bash 3.2 that ships with macOS.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="com.mediahub.daemon"
TEMPLATE="$ROOT/macos/$LABEL.plist"

usage() {
  sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

REGISTER_DAEMON=0
RENDER_TO=""
SERVER_DIR="$ROOT/server"
NODE_BIN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --register-daemon) REGISTER_DAEMON=1 ;;
    --render-plist) RENDER_TO="${2:?--render-plist needs an output file}"; shift ;;
    --server-dir) SERVER_DIR="${2:?--server-dir needs a directory}"; shift ;;
    --node) NODE_BIN="${2:?--node needs the path to node}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# Same defaults as server/src/platform.ts.
DATA_DIR="${MEDIAHUB_DATA_DIR:-$HOME/Library/Application Support/MediaHub}"
MEDIA_ROOT="${MEDIAHUB_MEDIA_DIR:-$HOME/Media}"
DOWNLOADS_ROOT="${MEDIAHUB_DOWNLOADS_DIR:-$HOME/Downloads}"
LOG_DIR="$HOME/Library/Logs/MediaHub"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

# Fills the template at $1 into the plist file $2. plutil does the XML escaping, so paths with
# spaces, ampersands or angle brackets are stored correctly.
render_plist() {
  local out="$1"
  local server_dir node_bin node_dir key
  server_dir="$(cd "$SERVER_DIR" && pwd)"
  node_bin="$NODE_BIN"
  if [[ -z "$node_bin" ]]; then
    node_bin="$(command -v node || true)"
  fi
  if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
    echo "ERROR: node was not found. Install Node.js 22+ (for example 'brew install node') or pass --node PATH." >&2
    return 1
  fi
  node_dir="$(cd "$(dirname "$node_bin")" && pwd)"
  node_bin="$node_dir/$(basename "$node_bin")"

  cp -f "$TEMPLATE" "$out"
  plutil -replace ProgramArguments.0 -string "$node_bin" "$out"
  plutil -replace ProgramArguments.1 -string "$server_dir/dist/index.js" "$out"
  plutil -replace WorkingDirectory -string "$server_dir" "$out"
  # launchd starts agents with a bare PATH; ffprobe, iina-cli helpers and adb usually live in Homebrew.
  plutil -replace EnvironmentVariables.PATH -string "$node_dir:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$out"
  for key in MEDIAHUB_DATA_DIR MEDIAHUB_MEDIA_DIR MEDIAHUB_DOWNLOADS_DIR; do
    if [[ -n "${!key:-}" ]]; then
      plutil -replace "EnvironmentVariables.$key" -string "${!key}" "$out"
    fi
  done
  plutil -replace StandardOutPath -string "$LOG_DIR/daemon.log" "$out"
  plutil -replace StandardErrorPath -string "$LOG_DIR/daemon.log" "$out"
  plutil -convert xml1 "$out"
  plutil -lint "$out" >/dev/null
}

if [[ -n "$RENDER_TO" ]]; then
  render_plist "$RENDER_TO"
  echo "Rendered $RENDER_TO"
  exit 0
fi

echo "==> Creating MediaHub data & library folders..."
for d in \
  "$DATA_DIR" \
  "$MEDIA_ROOT/Movies" "$MEDIA_ROOT/TV" "$MEDIA_ROOT/Music" "$MEDIA_ROOT/Audiobooks" \
  "$MEDIA_ROOT/Books" "$MEDIA_ROOT/Games" "$MEDIA_ROOT/Whisparr" \
  "$DOWNLOADS_ROOT/tor/incom" "$DOWNLOADS_ROOT/tor/comp"; do
  mkdir -p "$d"
done
chmod 700 "$DATA_DIR"
echo "    Data dir:  $DATA_DIR"
echo "    Media dir: $MEDIA_ROOT"

SECRETS_FILE="$DATA_DIR/secrets.json"
if [[ ! -f "$SECRETS_FILE" ]]; then
  (
    umask 077
    cat > "$SECRETS_FILE" << 'EOF'
{
  "tmdbApiKey": "",
  "prowlarrApiKey": "",
  "transmissionRpcUrl": "http://127.0.0.1:9091/transmission/rpc"
}
EOF
  )
  echo "==> Created $SECRETS_FILE (add your free TMDB API key)."
else
  echo "    Existing secrets.json preserved at $SECRETS_FILE"
fi

if [[ "$REGISTER_DAEMON" -eq 1 ]]; then
  if [[ ! -f "$SERVER_DIR/dist/index.js" ]]; then
    echo "ERROR: $SERVER_DIR/dist/index.js is missing. Build the server first (scripts/build-app.sh does)." >&2
    exit 1
  fi
  echo "==> Installing LaunchAgent $LABEL..."
  mkdir -p "$LOG_DIR" "$(dirname "$PLIST")"
  NEW_PLIST="$(mktemp "${TMPDIR:-/tmp}/$LABEL.XXXXXX")"
  render_plist "$NEW_PLIST"
  if [[ -f "$PLIST" ]] && ! cmp -s "$PLIST" "$NEW_PLIST"; then
    cp -f "$PLIST" "$PLIST.bak"
    echo "    Previous $PLIST saved as $PLIST.bak"
  fi
  mv -f "$NEW_PLIST" "$PLIST"
  chmod 644 "$PLIST"

  UID_NUM="$(id -u)"
  launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  launchctl enable "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  # bootout returns before the old job is fully gone; a bootstrap right after it can fail with error 5.
  bootstrapped=0
  for _ in 1 2 3 4 5; do
    if launchctl bootstrap "gui/$UID_NUM" "$PLIST" 2>/dev/null; then
      bootstrapped=1
      break
    fi
    sleep 1
  done
  if [[ "$bootstrapped" -ne 1 ]]; then
    echo "ERROR: launchctl bootstrap gui/$UID_NUM $PLIST failed. Check: launchctl print gui/$UID_NUM/$LABEL" >&2
    exit 1
  fi
  echo "    $LABEL is loaded; the daemon serves http://127.0.0.1:3100 once it has started (logs: $LOG_DIR/daemon.log)"
fi

echo ""
echo "==> macOS setup complete."
echo "    Add your TMDB API key to $SECRETS_FILE if you have not yet."
