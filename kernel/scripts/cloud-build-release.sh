#!/usr/bin/env bash
# Ephemeral cloud build for the MB-0002 monolithic Chromium release.
#
# This script never handles a signing key. It leaves the unsigned archive and a
# SHA-256 file on the temporary host; sign them on the trusted workstation.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
WORK=${MYBROWSER_CLOUD_WORK:-"$HOME/dakubrowse-cloud"}
JOBS=${MYBROWSER_RELEASE_JOBS:-$(nproc)}
PIN="$ROOT/kernel/manifests/chromium.json"
SRC="$WORK/checkout/src"
OUT="$SRC/out/MyBrowserRelease"
STAGE="$WORK/unsigned-linux-x64"
ARCHIVE="$WORK/dakubrowse-linux-x64-unsigned.tar.zst"

readarray -t META < <(python3 - "$PIN" <<'PY'
import json, sys
value = json.load(open(sys.argv[1], encoding="utf-8"))
print(value["tag"])
print(value["revision"])
PY
)
TAG=${META[0]}
REV=${META[1]}

if [ "$(id -u)" = 0 ] && command -v apt-get >/dev/null 2>&1; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl git python3 sudo lsb-release file xz-utils zstd \
    pkg-config libglib2.0-dev libnss3-dev libatk1.0-dev libatk-bridge2.0-dev \
    libcups2-dev libdrm-dev libgbm-dev libgtk-3-dev libxcomposite-dev libxdamage-dev \
    libxrandr-dev libxkbcommon-dev libpango1.0-dev libasound2-dev libxshmfence-dev
fi

mkdir -p "$WORK"
if [ ! -d "$WORK/depot_tools/.git" ]; then
  git clone --depth=1 https://chromium.googlesource.com/chromium/tools/depot_tools.git "$WORK/depot_tools"
fi
export PATH="$WORK/depot_tools:$PATH"

if [ ! -d "$SRC/.git" ]; then
  mkdir -p "$WORK/checkout"
  (cd "$WORK/checkout" && fetch chromium --no-history)
fi
git -C "$SRC" fetch origin tag "$TAG"
git -C "$SRC" checkout --detach "$REV"
(cd "$WORK/checkout" && gclient sync)

python3 "$ROOT/kernel/scripts/patch.py" check --src "$SRC"
python3 "$ROOT/kernel/scripts/patch.py" apply --src "$SRC"

mkdir -p "$OUT"
cp "$ROOT/kernel/gn/linux-release.args.gn" "$OUT/args.gn"
export PATH="$WORK/depot_tools:$SRC/buildtools/linux64:$PATH"
"$SRC/buildtools/linux64/gn" gen "$OUT" --fail-on-unused-args
"$WORK/depot_tools/autoninja" -C "$OUT" -j "$JOBS" chrome

rm -rf "$STAGE"
mkdir -p "$STAGE/locales" "$STAGE/swiftshader"
find "$OUT" -maxdepth 1 -type f \
  \( -name 'chrome' -o -name 'chrome_crashpad_handler' -o -name 'chrome_sandbox' \
     -o -name 'chrome-sandbox' -o -name 'xdg-mime' -o -name 'xdg-settings' \
     -o -name 'vk_swiftshader_icd.json' -o -name '*.so*' -o -name '*.pak' \
     -o -name '*.dat' -o -name '*.bin' \) \
  -exec cp -p {} "$STAGE/" \;
find "$OUT/locales" -maxdepth 1 -type f -name '*.pak' -exec cp -p {} "$STAGE/locales/" \;
find "$OUT/swiftshader" -maxdepth 1 -type f -name '*.so*' -exec cp -p {} "$STAGE/swiftshader/" \;

python3 - "$OUT/chrome" "$STAGE/build-record.json" "$REV" "$TAG" <<'PY'
import hashlib, json, sys
from datetime import datetime, timezone
from pathlib import Path
chrome = Path(sys.argv[1])
record = {
    "schema": 1,
    "revision": sys.argv[3],
    "upstreamTag": sys.argv[4],
    "patchVersion": "MB-0002",
    "sha256": hashlib.sha256(chrome.read_bytes()).hexdigest(),
    "builtAt": datetime.now(timezone.utc).isoformat(),
}
Path(sys.argv[2]).write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
PY

tar --zstd -cf "$ARCHIVE" -C "$STAGE" .
sha256sum "$ARCHIVE" > "$ARCHIVE.sha256"
printf 'Unsigned archive: %s\nChecksum: %s.sha256\n' "$ARCHIVE" "$ARCHIVE"
printf 'Keep the Ed25519 private key off this host.\n'
