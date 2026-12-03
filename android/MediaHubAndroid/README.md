# MediaHub for Android (Pixel)

Native Kotlin + Jetpack Compose + Jetpack Media3 (ExoPlayer + Jellyfin FFmpeg Audio Decoder) client for MediaHub with full feature parity across macOS and Windows desktop hubs.

## Architecture
- **Unified Federated Library**: Connects over private Tailscale HTTPS (`:8446`) using this phone's own device token (stored encrypted via Android Keystore AES-256-GCM; never exposed to WebView JS).
- **Automatic Primary → Failover Download Routing**:
  - Prioritizes your Primary hub (e.g. desktop workstation) for all catalog downloads (`Smart Download`, `Grab`, `Direct Open Media`, `Book Mirrors`).
  - Automatically fails over to your Failover hub (e.g. laptop) whenever Primary is offline or returns a `5xx` download error.
  - A download that reached Primary but got no answer in time is not re-sent to Failover (it may already be queued); the app reports a `504` instead. Cancelled requests (scrolling, seeking, leaving a page) never mark a hub offline.
- **Direct Peer-to-Pixel Hardware Streaming**:
  - Streams MKV/MP4/HEVC/AV1/HDR10+ video and AC3/EAC3/DTS/TrueHD/FLAC/M4B audio directly from whichever hub owns the media file (zero double-hop proxying) with HTTP `206` byte-range seeking.
  - Auto-loads external sidecar `.srt` / `.vtt` / `.ass` subtitles, Picture-in-Picture (PiP), `MediaSession` lock-screen/Bluetooth controls, and real-time 3-second two-way watch progress sync across all hubs.
- **Full MediaHub Feature Parity**: Home + AI Concierge, Discover (Movies, TV, Music, Audiobooks, eBooks, Games, Curated Critic Lists, Local FTS5 Torrent Index & Open-Media Catalogs), Federated Library, Downloads / Storage / Trackers Ops Center, EPUB/PDF Reader, Inline Audio Mini-Player, and EmulatorJS Retro ROMs.
- **Strict Security Boundary**: Tailscale-only authenticated Peer Mesh with Keystore-encrypted Bearer token storage and strict SFW-only content filtering.
- **Private loopback proxy**: the in-app `127.0.0.1` proxy that adds the device token only answers the app's own WebView. Every request must carry a random per-launch secret (an `HttpOnly` cookie in the app-private WebView cookie store), the proxy's own `Host` and, if present, its own `Origin` (which is forwarded to the hub). Other apps and browsers on the phone get `403`, only `/`, static assets and `/api/hub/*` are forwarded, and the WebView refuses to talk to any other loopback port.
- **Hub-side requirement**: the app needs the hub's client API, not just the peer API. When the hub's Tailscale front end (`:8446`) points at the dedicated peer listener (`127.0.0.1:3110`, recommended), set `"peerClientApi": true` in the hub's `secrets.json` (or `MEDIAHUB_PEER_CLIENT_API=1`); otherwise the hub answers `403` to everything except `/api/hub/peer/remote/*`.

## Build & Install
```bash
bash scripts/build-android.sh
```
The script builds the **release** variant by default: signed, not debuggable, shrunk with R8 and limited to `arm64-v8a` (when running `./gradlew :app:assembleRelease` yourself, add `-Pmediahub.allAbis=true` to keep every ABI, for example for an x86_64 emulator). It signs with the key described in `~/.config/mediahub-android/keystore.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`; never commit the keystore) and stops if that file is missing. `BUILD_VARIANT=debug bash scripts/build-android.sh` builds a debuggable development APK instead. Do not keep a debug build on a phone that holds a real device token: anyone with USB or adb access can read the token from a debuggable app.

Upgrading from an earlier debug install: if that build was signed with the same keystore, the release APK installs over it and keeps your settings. If it was signed with the default Android debug key, `adb install` refuses the release APK; run `adb uninstall dev.mediahub.android` first, then provision the app again.

On first launch, enter your Primary Hub Tailscale URL, Failover Hub Tailscale URL, and the device token, or place a one-time `~/.config/mediahub-android/provision.json` before running `scripts/build-android.sh` (ingested into Keystore-encrypted preferences and automatically deleted on launch). Keep that file readable only by you (`chmod 600`). With `BUILD_VARIANT=debug` the script streams it into the app's internal storage with `run-as`. A release build is not debuggable, so the script pushes it to the app's own external files folder, which other apps cannot read, launches the app, waits up to 15 seconds for it to be ingested and then deletes any copy left on the phone.

### Device token
Issue a token for this phone on the primary hub and enter it in the app's Mesh settings (the `peerToken` field of `provision.json` takes the same value):

```bash
cd server && npm run build
npm run tokens -- issue --name my-phone --kind device --allow-downloads
```

A device token can browse, stream, sync playback and (with `--allow-downloads`) queue non-game downloads. It cannot delete files, change settings or run the organizer. The app presents one token to both hubs, so copy its record (a hash, not the token) to the failover hub: run `npm run tokens -- export my-phone` on the primary and `npm run tokens -- import '<that json>'` on the failover. If the phone is lost, `npm run tokens -- revoke my-phone` on each hub cuts it off without touching other devices. The old shared `peerToken` still works during an upgrade, with reduced rights; see the repository's `SECURITY.md`.
