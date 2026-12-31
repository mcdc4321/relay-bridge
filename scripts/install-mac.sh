#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="$(command -v node || true)"
PLIST_PATH="$HOME/Library/LaunchAgents/com.relay.bridge.plist"
LOG_DIR="$HOME/Library/Logs"
PORT="${RELAY_PORT:-8787}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This installer is for macOS. To test locally on Linux, run: npm run dev"
  exit 1
fi

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js 22.5+ is required. Install via Homebrew: brew install node@22"
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "Number(process.versions.node.split('.')[0])")"
if (( NODE_MAJOR < 22 )); then
  echo "Error: Node.js 22.5+ is required (found $("$NODE_BIN" -v))."
  exit 1
fi

echo "==> Installing dependencies and preparing Relay Bridge..."
cd "$PROJECT_DIR"
if [[ -f "${PROJECT_DIR}/dist/src/index.js" ]]; then
  npm install --omit=dev --no-audit --no-fund
else
  npm install --no-audit --no-fund
  npm run build
fi

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.relay.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>--no-warnings=ExperimentalWarning</string>
    <string>${PROJECT_DIR}/dist/src/index.js</string>
    <string>--port</string>
    <string>${PORT}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${PROJECT_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/relay-bridge.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/relay-bridge.error.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
EOF

UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/com.relay.bridge" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
launchctl kickstart -k "gui/${UID_NUM}/com.relay.bridge"

TS_BIN=""
for candidate in \
  "$(command -v tailscale 2>/dev/null || true)" \
  "/opt/homebrew/bin/tailscale" \
  "/usr/local/bin/tailscale" \
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    TS_BIN="$candidate"
    break
  fi
done

TS_HTTPS_URL=""
if [[ -n "$TS_BIN" ]]; then
  echo "==> Configuring Tailscale Serve for anywhere access (Wi-Fi & 5G)..."
  if "$TS_BIN" serve --bg "${PORT}" >/dev/null 2>&1; then
    TS_HTTPS_URL="$("$TS_BIN" serve status 2>/dev/null | grep -Eo 'https://[^[:space:]]+\.ts\.net' | head -n 1 || true)"
  fi
fi

echo ""
echo "Relay Bridge LaunchAgent installed and started!"
if [[ -n "$TS_HTTPS_URL" ]]; then
  echo "  Anywhere URL: ${TS_HTTPS_URL}  (use this on your Pixel so it works on 5G & any Wi-Fi!)"
fi
echo "  Logs:   tail -f ${LOG_DIR}/relay-bridge.log"
echo "  Errors: tail -f ${LOG_DIR}/relay-bridge.error.log"
echo ""
echo "One-time macOS permissions checklist:"
echo "  1. System Settings -> Privacy & Security -> Full Disk Access:"
echo "     Add: ${NODE_BIN}"
echo "     (Press Cmd+Shift+G in the file picker to paste the path above)"
echo "  2. System Settings -> Privacy & Security -> Automation:"
echo "     Allow node / Terminal to control Messages when prompted on your first reply."
echo "  3. On your iPhone -> Settings -> Apps -> Messages -> Text Message Forwarding:"
echo "     Enable your Mac so SMS/RCS messages also forward."
if [[ -z "$TS_HTTPS_URL" ]]; then
  echo "  4. For anywhere access over 5G & any Wi-Fi, sign into Tailscale on Mac + Pixel, then run:"
  echo "     tailscale serve --bg ${PORT}"
fi
echo ""
echo "Your pairing token and QR code are printed in: ${LOG_DIR}/relay-bridge.log"
