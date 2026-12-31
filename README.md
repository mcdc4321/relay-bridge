# Relay — Private Mac-to-Pixel Messaging Bridge

Read and reply to your iPhone's **iMessage**, **SMS**, and **RCS** conversations from your Google Pixel while keeping your iPhone as your primary phone.

Relay runs privately on your always-on Mac and serves an installable **Pixel-first Progressive Web App (PWA)** with real-time WebSocket sync, lock-screen Web Push notifications, inline photo/video/audio viewing, automatic iPhone HEIC-to-JPEG conversion, tapback reactions, and macOS Contacts name resolution.

## Architecture

```text
iPhone (Main SIM / Apple ID)
   │  iMessage via iCloud + SMS/RCS via Text Message Forwarding
   ▼
Always-On Mac (Messages.app + ~/Library/Messages/chat.db)
   │  Read-only SQLite watcher + AppleScript sender + Contacts resolver
   ▼
Relay Bridge Server (Node.js 22+ TypeScript, zero native C++ addons)
   │  HTTPS + WebSockets + VAPID Web Push (over Tailscale Serve or LAN)
   ▼
Google Pixel (Installed Relay PWA on Home Screen)
```

## Features

- **Full Two-Way Sync:** Read incoming iMessages, SMS, and RCS texts and send replies (including group chats, new recipients, and photos/files) right from your Pixel.
- **Modern macOS `chat.db` Support:** Decodes both `message.text` and Apple's binary `message.attributedBody` typedstream format (including long >128-byte UTF-8 messages with `0x81`/`0x82` length prefixes).
- **Tapback Reactions & Attachments:** Renders inline ❤️/👍/😂/custom emoji reactions, streams videos/voice notes with HTTP `Range` support, and auto-converts iPhone `.heic` photos to JPEG via macOS `sips`.
- **Automatic Contact Names:** Reads macOS AddressBook SQLite databases (read-only) to turn phone numbers into real contact names.
- **Private & Locked Down:** Auto-generates a 256-bit pairing token (`~/.relay-bridge/config.json`, `0600`), authenticates via HttpOnly `SameSite=Strict` sessions, and never stores your messages on a third-party cloud.
- **Pixel Home-Screen App + Push Alerts:** Install directly from Chrome on Pixel and turn on VAPID Web Push notifications so alerts appear even when the app is closed.

---

## Quick Start (Interactive Demo Mode)

Test the entire app immediately without touching your live `chat.db`:

```bash
npm install
npm run dev
```

Open `http://localhost:8787`, click **Open Interactive Demo** (or scan the terminal QR code), send messages, and click **+ Sim Incoming** to watch live incoming messages arrive over WebSockets.

---

## Setting Up on Your Always-On Mac

### 1. Prerequisites on iPhone & Mac

1. **Same Apple ID:** Sign into **Messages** on your Mac with the same Apple ID as your iPhone, and enable **Messages in iCloud** on both devices.
2. **Forward SMS/RCS from iPhone:** On your iPhone, open **Settings → Apps → Messages → Text Message Forwarding** and toggle **ON** for your Mac.
3. **Keep Mac Awake:** In macOS **System Settings → Energy / Battery**, prevent automatic sleep when plugged in (or run `caffeinate -s` if using a MacBook).
4. **Node.js 22.5+:** Verify with `node -v` (install via `brew install node@22` if needed).

### 2. Grant macOS Permissions

1. **Full Disk Access** (required so the bridge can read `~/Library/Messages/chat.db` and Contacts read-only):
   - Open **System Settings → Privacy & Security → Full Disk Access**.
   - Click `+` and add **Terminal** (for manual runs) and your `node` binary path (find it via `which node`, e.g. `/opt/homebrew/bin/node`, needed for background LaunchAgent runs).
2. **Automation** (required to send replies):
   - When you send your first message from Pixel, macOS will prompt to allow Terminal/`node` to control **Messages**. Click **Allow**.

### 3. Run the Bridge (Manual or 24/7 LaunchAgent)

**Manual run (good for first-time testing):**

```bash
npm install
npm run build
npm start
```

**Always-on background service (auto-starts on boot, auto-restarts on crash):**

```bash
chmod +x scripts/install-mac.sh scripts/uninstall-mac.sh
./scripts/install-mac.sh
```

View logs & your pairing QR code anytime:

```bash
cat ~/Library/Logs/relay-bridge.log
```

### 4. Remote Access + Pixel Push Notifications (Tailscale — Recommended)

To reach your Mac from cellular/anywhere AND get valid HTTPS for Pixel PWA installation & lock-screen Web Push notifications:

1. Install [Tailscale](https://tailscale.com/) on both your Mac and your Pixel (free personal plan).
2. On your Mac, expose the local Relay server privately to your tailnet with automatic HTTPS:
   ```bash
   tailscale serve --bg 8787
   ```
3. Tailscale prints your private HTTPS URL (e.g. `https://your-mac.tailXXXX.ts.net`).

### 5. Install on Your Pixel

1. Open your Tailscale HTTPS URL in **Chrome** on your Pixel (or scan the pairing QR code from your Mac).
2. Enter your pairing token once (or open via the `/?pair=...` QR link).
3. In Chrome's menu (`⋮`), tap **Add to Home screen → Install app**.
4. Open the installed **Relay** icon on your Pixel, tap **Settings (⚙️)**, and click **Enable Push** (then **Send Test**) to confirm Pixel lock-screen notifications!

---

## Quick Install on Mac (with Automatic Updates)

Run this one command in your Mac Terminal to install Relay into `~/.relay-bridge/app` with automatic background updates enabled:

```bash
curl -fsSL https://raw.githubusercontent.com/mcdc4321/relay-bridge/main/scripts/bootstrap-mac.sh | bash
```

Once installed:
- Your Mac bridge checks GitHub Releases automatically every 15 minutes, verifies SHA-256 checksums, updates itself, and restarts cleanly via `launchd`.
- Your Pixel app downloads verified updates straight from your Mac over Tailscale with 1 tap inside the app.

## Scripts & Configuration

| Command | Description |
| --- | --- |
| `npm run build` | Compile TypeScript server into `dist/` |
| `npm start` | Start bridge connected to live `~/Library/Messages/chat.db` |
| `npm run demo` | Start bridge with realistic simulated `chat.db` |
| `npm test` | Run automated unit & end-to-end HTTP/WebSocket tests |

Environment variables:

- `RELAY_PORT` — Port to listen on (default `8787`)
- `RELAY_HOST` — Bind address (default `0.0.0.0`)
- `RELAY_CHAT_DB` — Custom path to `chat.db`
- `RELAY_CONFIG_DIR` — Custom config directory (default `~/.relay-bridge`)
- `RELAY_AUTH_TOKEN` — Optional custom pairing token override
- `RELAY_UPDATE_REPO` — GitHub `owner/repo` for automatic updates (default `mcdc4321/relay-bridge`)

## Running Tests

```bash
npm test
```
