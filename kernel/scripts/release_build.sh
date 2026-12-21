#!/usr/bin/env bash
# Nightly monolithic LinuxRelease build. Run as the unprivileged Chromium user.
set -euo pipefail

SRC=${MYBROWSER_CHROMIUM_SRC:-/mybrowser/checkout/src}
OUT_NAME=${MYBROWSER_OUT_DIR:-MyBrowserRelease}
OUT="$SRC/out/$OUT_NAME"
JOBS=${MYBROWSER_RELEASE_JOBS:-6}
KERNEL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
DEPOT=${MYBROWSER_DEPOT_TOOLS:-/mybrowser/depot_tools}

mkdir -p "$OUT"
cp "$KERNEL_DIR/gn/linux-release.args.gn" "$OUT/args.gn"
export PATH="$DEPOT:$SRC/buildtools/linux64:$PATH"
GN_BIN="$SRC/buildtools/linux64/gn"
[ -x "$GN_BIN" ] || GN_BIN="$DEPOT/gn"
"$GN_BIN" gen "$OUT" --fail-on-unused-args
"$DEPOT/autoninja" -C "$OUT" -j "$JOBS" chrome
printf 'Release binary: %s/chrome\n' "$OUT"
