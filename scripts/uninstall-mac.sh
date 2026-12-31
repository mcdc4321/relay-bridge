#!/usr/bin/env bash
set -euo pipefail

PLIST_PATH="$HOME/Library/LaunchAgents/com.relay.bridge.plist"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}/com.relay.bridge" 2>/dev/null || true
rm -f "$PLIST_PATH"
echo "Relay Bridge LaunchAgent removed."
echo "Config and keys remain in ~/.relay-bridge (delete manually if desired)."
