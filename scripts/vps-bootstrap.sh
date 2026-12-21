#!/usr/bin/env bash
# Idempotent Ubuntu/Debian VPS bootstrap for a loopback-only DakuBrowse node.
# Run from a built checkout (or pass --source-dir), as root.
set -euo pipefail

APP_DIR=/opt/mybrowser
DATA_DIR=/var/lib/mybrowser
ENV_DIR=/etc/mybrowser
ENV_FILE=$ENV_DIR/env
SERVICE_NAME=mybrowser-manager
NODE_BIN=${MYBROWSER_NODE_BIN:-$(command -v node || true)}
SOURCE_DIR=${MYBROWSER_SOURCE_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
ALLOWED_ORIGINS=${MYBROWSER_ALLOWED_ORIGINS:-http://127.0.0.1:4173,http://localhost:4173,http://tauri.localhost,tauri://localhost}
BUNDLE_URL=
PUBKEY=
NO_SYSTEMD=0
DRY_RUN=0
SKIP_DEPS=0

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/vps-bootstrap.sh [options]

Options:
  --bundle-url URL      Signed DakuBrowse release archive (optional)
  --pubkey PATH         Ed25519 public key PEM for the bundle (required with --bundle-url)
  --allowed-origins CSV Exact console origins allowed by the Manager
  --source-dir DIR      Built checkout containing dist/manager.cjs
  --app-dir DIR         Install directory (default /opt/mybrowser)
  --no-systemd          Install files/env but do not create/start systemd unit
  --skip-deps           Skip apt/npm dependency installation
  --dry-run             Validate and print actions without changing the host
  -h, --help            Show this help

The Manager always listens on 127.0.0.1. The token is written to
/etc/mybrowser/env with mode 600 and is also accepted by the systemd unit.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --bundle-url) BUNDLE_URL=${2:?missing value}; shift 2 ;;
    --pubkey) PUBKEY=${2:?missing value}; shift 2 ;;
    --allowed-origins) ALLOWED_ORIGINS=${2:?missing value}; shift 2 ;;
    --source-dir) SOURCE_DIR=${2:?missing value}; shift 2 ;;
    --app-dir) APP_DIR=${2:?missing value}; shift 2 ;;
    --no-systemd) NO_SYSTEMD=1; shift ;;
    --skip-deps) SKIP_DEPS=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

run() {
  if [ "$DRY_RUN" = 1 ]; then printf 'DRY: '; printf '%q ' "$@"; printf '\n'; else "$@"; fi
}

if [ "$(id -u)" -ne 0 ] && [ "$DRY_RUN" != 1 ]; then
  echo "Run as root (sudo)." >&2
  exit 1
fi
if [ -n "$BUNDLE_URL" ] || [ -n "$PUBKEY" ]; then
  if [ -z "$BUNDLE_URL" ] || [ -z "$PUBKEY" ]; then
    echo "--bundle-url and --pubkey must be supplied together" >&2
    exit 2
  fi
  [ -f "$PUBKEY" ] || { echo "Public key not found: $PUBKEY" >&2; exit 2; }
fi
SOURCE_DIR=$(cd "$SOURCE_DIR" && pwd)
if [ ! -f "$SOURCE_DIR/dist/manager.cjs" ] || [ ! -f "$SOURCE_DIR/package.json" ] || [ ! -f "$SOURCE_DIR/package-lock.json" ]; then
  echo "Source directory must contain dist/manager.cjs, package.json and package-lock.json: $SOURCE_DIR" >&2
  exit 2
fi
if [ -z "$NODE_BIN" ]; then
  if [ "$SKIP_DEPS" = 1 ] || [ "$DRY_RUN" = 1 ]; then NODE_BIN=/usr/bin/node; else echo "node is required on PATH" >&2; exit 1; fi
fi

echo "[1/6] Host dependencies"
if [ "$SKIP_DEPS" = 0 ]; then
  run apt-get update -y
  run apt-get install -y --no-install-recommends ca-certificates curl tar gzip
fi

echo "[2/6] Service user and private data directory"
if ! id -u mybrowser >/dev/null 2>&1; then
  run useradd --system --create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin mybrowser
fi
run install -d -m 700 -o mybrowser -g mybrowser "$DATA_DIR"
run install -d -m 700 "$ENV_DIR"

echo "[3/6] Application files and runtime dependencies"
run install -d -m 755 -o root -g root "$APP_DIR"
if [ "$SOURCE_DIR" != "$APP_DIR" ]; then
  run cp -a "$SOURCE_DIR/dist" "$APP_DIR/"
  run cp -a "$SOURCE_DIR/packages" "$APP_DIR/"
  run cp -a "$SOURCE_DIR/package.json" "$SOURCE_DIR/package-lock.json" "$APP_DIR/"
fi
if [ "$SKIP_DEPS" = 0 ]; then
  if [ "$DRY_RUN" = 1 ]; then
    echo "DRY: (cd $APP_DIR && npm ci --omit=dev --ignore-scripts)"
  else
    (cd "$APP_DIR" && npm ci --omit=dev --ignore-scripts)
  fi
fi

if [ -n "$BUNDLE_URL" ]; then
  echo "[4/6] Signed Chromium bundle"
  run install -d -m 755 "$DATA_DIR/bundles"
  run install -m 644 "$PUBKEY" "$ENV_DIR/bundle.pub"
  if [ "$DRY_RUN" = 1 ]; then
    echo "DRY: curl -fsSL $BUNDLE_URL -o /tmp/mybrowser-bundle.tgz; extract manifest/signature/payload; install and activate with mybrowser-bundle"
  else
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    curl -fsSL "$BUNDLE_URL" -o "$tmp/bundle.tgz"
    tar -xzf "$tmp/bundle.tgz" -C "$tmp"
    payload=$(find "$tmp" -type f -name chrome -printf '%h\n' | head -n1)
    manifest=$(find "$tmp" -type f -name 'manifest*.json' | head -n1)
    signature=$(find "$tmp" -type f \( -name '*.sig' -o -name 'signature*.b64' \) | head -n1)
    [ -n "$payload" ] && [ -n "$manifest" ] && [ -n "$signature" ] || {
      echo "Bundle archive must contain payload/chrome, manifest*.json and a .sig signature" >&2; exit 1;
    }
    MYBROWSER_BUNDLE_ROOT="$DATA_DIR/bundles" MYBROWSER_BUNDLE_KEY="$ENV_DIR/bundle.pub" MYBROWSER_BUNDLE_PURPOSE=release \
      "$NODE_BIN" "$APP_DIR/packages/typescript-sdk/dist/bundle-cli.js" install "$payload" "$manifest" "$signature"
    version=$(find "$DATA_DIR/bundles" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort | tail -n1)
    MYBROWSER_BUNDLE_ROOT="$DATA_DIR/bundles" MYBROWSER_BUNDLE_KEY="$ENV_DIR/bundle.pub" MYBROWSER_BUNDLE_PURPOSE=release \
      "$NODE_BIN" "$APP_DIR/packages/typescript-sdk/dist/bundle-cli.js" activate "$version"
    rm -rf "$tmp"
    trap - EXIT
  fi
else
  echo "[4/6] No signed bundle supplied; installing standard Playwright Chromium fallback"
  if [ "$SKIP_DEPS" = 0 ]; then
    if [ "$DRY_RUN" = 1 ]; then
      echo "DRY: (cd $APP_DIR && npx playwright install --with-deps chromium)"
    else
      (cd "$APP_DIR" && npx playwright install --with-deps chromium)
    fi
  fi
fi

echo "[5/6] Protected Manager environment"
TOKEN=''
if [ -f "$ENV_FILE" ]; then
  TOKEN=$(sed -n 's/^MYBROWSER_MANAGER_TOKEN=//p' "$ENV_FILE" | head -n1)
fi
if ! printf '%s' "$TOKEN" | grep -Eq '^[0-9a-f]{64}$'; then
  TOKEN=$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')
fi
if [ "$DRY_RUN" = 1 ]; then
  echo "DRY: write $ENV_FILE (mode 600) with MYBROWSER_MANAGER_TOKEN, MYBROWSER_MANAGER_DIR=$DATA_DIR, MYBROWSER_ALLOWED_ORIGINS=$ALLOWED_ORIGINS, HOST=127.0.0.1"
else
  cat > "$ENV_FILE" <<EOF
MYBROWSER_MANAGER_TOKEN=$TOKEN
MYBROWSER_MANAGER_DIR=$DATA_DIR
MYBROWSER_PROFILES_DIR=$DATA_DIR/profiles
MYBROWSER_ALLOWED_ORIGINS=$ALLOWED_ORIGINS
HOST=127.0.0.1
EOF
  if [ -n "$BUNDLE_URL" ]; then
    cat >> "$ENV_FILE" <<EOF
MYBROWSER_BUNDLE_ROOT=$DATA_DIR/bundles
MYBROWSER_BUNDLE_KEY=$ENV_DIR/bundle.pub
MYBROWSER_BUNDLE_PURPOSE=release
EOF
  fi
  chown root:root "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

if [ "$NO_SYSTEMD" = 0 ]; then
  echo "[6/6] systemd unit"
  unit="/etc/systemd/system/${SERVICE_NAME}.service"
  if [ "$DRY_RUN" = 1 ]; then
    echo "DRY: write $unit and run systemctl daemon-reload; systemctl enable --now $SERVICE_NAME"
  else
    cat > "$unit" <<EOF
[Unit]
Description=DakuBrowse loopback Manager node
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=mybrowser
Group=mybrowser
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $APP_DIR/dist/manager.cjs serve
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA_DIR
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable --now "${SERVICE_NAME}.service"
  fi
else
  echo "[6/6] --no-systemd: skipping unit installation"
  echo "Start manually:"
  echo "  set -a; . $ENV_FILE; set +a; cd $APP_DIR && $NODE_BIN dist/manager.cjs serve"
fi

MANAGER_PORT='(available after first start)'
if [ -f "$DATA_DIR/manager.json" ]; then
  MANAGER_PORT=$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' "$DATA_DIR/manager.json" | head -n1)
  [ -n "$MANAGER_PORT" ] || MANAGER_PORT='(read manager.json)'
fi

cat <<EOF

DakuBrowse node installed.
  Host:                127.0.0.1 (Manager is loopback-only)
  Remote Manager port: $MANAGER_PORT
  Token file:          $ENV_FILE (mode 600; value is not printed)
  Connection summary:  ssh mybrowser@<vps-host>; remotePort=$MANAGER_PORT
  Local gateway:       mybrowser-console
  Add SSH VPS:         use the VPS host, SSH port, username, remotePort and your
                       local private key. Copy this node's token into the console
                       after the gateway creates the local tunnel.
EOF
