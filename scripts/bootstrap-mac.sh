#!/usr/bin/env bash
set -euo pipefail

REPO="${RELAY_UPDATE_REPO:-mcdc4321/relay-bridge}"
BASE_URL="https://raw.githubusercontent.com/${REPO}/releases"
INSTALL_DIR="${HOME}/.relay-bridge/app"
UPDATES_DIR="${HOME}/.relay-bridge/updates"
TMP_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This installer is for macOS."
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js 22.5+ is required. Install via Homebrew: brew install node@22"
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "Number(process.versions.node.split('.')[0])")"
if (( NODE_MAJOR < 22 )); then
  echo "Error: Node.js 22.5+ is required (found $("$NODE_BIN" -v))."
  exit 1
fi

echo "==> Checking latest Relay release from github.com/${REPO}..."
MANIFEST_FILE="${TMP_DIR}/manifest.json"
curl -fsSL \
  -H "Cache-Control: no-cache" \
  "${BASE_URL}/manifest.json?cb=$(date +%s)" \
  -o "$MANIFEST_FILE"

eval "$("$NODE_BIN" -e '
  const fs = require("fs");
  const base = process.argv[1];
  const m = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const sq = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
  const tarName = m.bridgeTarballName || "relay-bridge.tar.gz";
  const apkName = m.apkFilename || "Relay.apk";
  const tarSha = (m.bridgeTarballSha256 || "").toLowerCase();
  const apkSha = (m.apkSha256 || "").toLowerCase();
  const bust = (u, sha) => (sha && !u.includes("?") ? `${u}?sha=${sha.slice(0, 12)}` : u);
  console.log("BRIDGE_VERSION=" + sq(m.bridgeVersion || "1.3.2"));
  console.log("TAR_URL=" + sq(bust(m.bridgeTarballUrl || (base + "/" + tarName), tarSha)));
  console.log("TAR_SHA256=" + sq(tarSha));
  console.log("APK_URL=" + sq(bust(m.apkUrl || (base + "/" + apkName), apkSha)));
  console.log("APK_SHA256=" + sq(apkSha));
' "$BASE_URL" "$MANIFEST_FILE")"

echo "==> Downloading Relay Bridge v${BRIDGE_VERSION}..."
TAR_FILE="${TMP_DIR}/relay-bridge.tar.gz"
curl -fsSL "$TAR_URL" -o "$TAR_FILE"

ACTUAL_TAR_SHA="$(shasum -a 256 "$TAR_FILE" | awk '{print $1}')"
if [[ -n "$TAR_SHA256" && "$ACTUAL_TAR_SHA" != "$TAR_SHA256" ]]; then
  echo "Error: SHA-256 mismatch for relay-bridge.tar.gz!"
  exit 1
fi

STAGE_DIR="${TMP_DIR}/stage"
mkdir -p "$STAGE_DIR" "$UPDATES_DIR"
tar -xzf "$TAR_FILE" -C "$STAGE_DIR"

EXTRACTED_ROOT="$STAGE_DIR"
if [[ ! -f "${EXTRACTED_ROOT}/package.json" ]]; then
  EXTRACTED_ROOT="$(find "$STAGE_DIR" -maxdepth 2 -name package.json -print -quit | xargs dirname)"
fi

mkdir -p "$INSTALL_DIR"
for item in dist client server scripts package.json package-lock.json tsconfig.json README.md; do
  if [[ -e "${EXTRACTED_ROOT}/${item}" ]]; then
    rm -rf "${INSTALL_DIR:?}/${item}"
    cp -R "${EXTRACTED_ROOT}/${item}" "${INSTALL_DIR}/${item}"
  fi
done
chmod +x "${INSTALL_DIR}"/scripts/*.sh

if [[ -n "$APK_URL" ]]; then
  echo "==> Caching Relay.apk for 1-tap Pixel updates..."
  APK_TMP="${TMP_DIR}/Relay.apk"
  curl -fsSL "$APK_URL" -o "$APK_TMP"
  ACTUAL_APK_SHA="$(shasum -a 256 "$APK_TMP" | awk '{print $1}')"
  if [[ -z "$APK_SHA256" || "$ACTUAL_APK_SHA" == "$APK_SHA256" ]]; then
    mv "$APK_TMP" "${UPDATES_DIR}/Relay.apk"
    cp "$MANIFEST_FILE" "${UPDATES_DIR}/latest-manifest.json"
  fi
fi

echo "==> Installing and starting background Mac service (auto-updates enabled)..."
cd "$INSTALL_DIR"
./scripts/install-mac.sh

echo ""
echo "All set! Relay Bridge v${BRIDGE_VERSION} is installed at ${INSTALL_DIR}."
echo "Future Mac updates will install automatically in the background, and your Pixel app will notify you for 1-tap updates."
