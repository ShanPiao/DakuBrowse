# Deployment

**English** | [Chinese](DEPLOYMENT.zh-CN.md)

Run DakuBrowse on your laptop, a small VPS, Docker, or as a lightweight Tauri desktop app. Across every option, the rule stays the same: **the browser node only listens on `127.0.0.1`**, and remote access always goes through an SSH tunnel managed by your local gateway.

---

## 1. Local Machine (Fastest)

Build once from the repository root:

```bash
npm ci --ignore-scripts
npx playwright install chromium --no-shell
npm run sdk:build
npm run build
```

Then start the node and console in two terminals:

```bash
# Terminal 1: browser node
node packages/typescript-sdk/dist/cli.js serve
```

```bash
# Terminal 2: web console & SSH gateway (default http://127.0.0.1:4173)
npm run console
```

The local gateway serves the web console and manages SSH tunnels without ever exposing the node to your network. Your SSH private keys never leave your workstation.

---

## 2. Remote VPS (Ubuntu / Debian)

For an always-on node, run the idempotent bootstrap script on your server. It sets up a dedicated unprivileged user, private data directory, protected env file, and hardened systemd service:

```bash
sudo bash scripts/vps-bootstrap.sh \
  --source-dir /opt/dakubrowse \
  --allowed-origins http://127.0.0.1:4173,http://localhost:4173
```

Default locations:

| Item | Path / Name |
| --- | --- |
| Application | `/opt/mybrowser` |
| Data & browser profiles | `/var/lib/mybrowser` |
| Environment & token | `/etc/mybrowser/env` |
| systemd service | `mybrowser-manager` |

> Tips: preview changes first with `--dry-run`; pass `--no-systemd --skip-deps` if another supervisor or container owns the process.

To install a signed custom kernel bundle, pass both the bundle URL and the **public key** path (never copy your private signing key to the server):

```bash
sudo bash scripts/vps-bootstrap.sh \
  --source-dir /opt/dakubrowse \
  --bundle-url https://downloads.example/dakubrowse-linux.tar.zst \
  --pubkey /etc/dakubrowse-release.pub
```

**Connecting from your workstation:**
1. Read the port and token from `/var/lib/mybrowser/manager.json` on the VPS (keep the token out of logs and chat).
2. Open your local console, click **Add SSH VPS**, and enter the VPS host, SSH user, local private key path, and remote port.
3. The gateway opens a host-pinned local tunnel so you can control the remote node just like a local one.

---

## 3. Docker

Build the project (`npm run build`), then build and run the runtime container:

```bash
docker build -f Dockerfile.node -t dakubrowse-node .

docker run --rm \
  -v dakubrowse-data:/data \
  --name dakubrowse-node \
  dakubrowse-node
```

`/data` persists `manager.json`, browser profiles, and audit logs. The service still binds to loopback inside the container—reach it via local exec or SSH rather than publishing raw control ports to the internet.

If you provide a signed custom bundle, skip downloading standard Chromium:

```bash
docker build --build-arg INSTALL_CHROMIUM=0 -f Dockerfile.node -t dakubrowse-node .
```

---

## 4. Tauri 2 Desktop App

The desktop shell wraps the existing web console and stores node tokens in your OS keychain (Windows Credential Manager, macOS Keychain, or Linux Secret Service).

Requires Tauri 2 prerequisites (Rust and platform WebView):

```bash
npm run web:build
npm install --prefix packages/desktop-tauri

# Development
npm run dev --prefix packages/desktop-tauri

# Production installer
npm run build --prefix packages/desktop-tauri
```

> `packages/desktop-tauri` stays outside the root npm workspaces so Node-only users never need Rust installed.

---

## Which Option Should You Pick?

| Scenario | Recommended Setup |
| --- | --- |
| Daily research & local scripting | **Local machine** |
| Always-on node or remote egress | **VPS bootstrap** + local SSH tunnel |
| Existing container stack | **Docker** with persistent `/data` volume |
| Native window + OS keychain tokens | **Tauri 2 desktop app** |

Next: [Security & Kernel](SECURITY_AND_KERNEL.md)
