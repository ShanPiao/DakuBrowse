#!/usr/bin/env bash
# Build a Microsoft 6.18.35.2 WSL2 kernel with Android binder and Docker ISO/bridge support.
set -euo pipefail
TAG="${MYBROWSER_KERNEL_TAG:-linux-msft-wsl-6.18.35.2}"
DIR="${1:-/mybrowser/kernel-6.18.35.2}"
if [ ! -d "$DIR/.git" ]; then
  git clone --depth 1 --branch "$TAG" https://github.com/microsoft/WSL2-Linux-Kernel.git "$DIR"
fi
cd "$DIR"
if [ ! -f .config ]; then
  zcat /proc/config.gz > .config
fi
for opt in \
  CONFIG_ANDROID_BINDER_IPC CONFIG_ANDROID_BINDERFS \
  CONFIG_ISO9660_FS CONFIG_JOLIET CONFIG_BRIDGE CONFIG_BRIDGE_NETFILTER \
  CONFIG_NF_NAT CONFIG_IP_NF_IPTABLES CONFIG_OVERLAY_FS; do
  scripts/config --enable "$opt"
done
scripts/config --set-str CONFIG_ANDROID_BINDER_DEVICES 'binder,hwbinder,vndbinder'
make olddefconfig
grep -E 'CONFIG_ANDROID_BINDER|CONFIG_ISO9660|CONFIG_BRIDGE=' .config || true
# An empty LOCALVERSION suppresses the "+" suffix so the uname matches
# Docker Desktop's /lib/modules directory.
make -j8 LOCALVERSION= bzImage
printf 'KERNEL=%s\n' "$PWD/arch/x86/boot/bzImage"
