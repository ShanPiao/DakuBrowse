# Getting Started

**English** | [Chinese](GETTING_STARTED.zh-CN.md)

Get a local DakuBrowse node running in about five minutes and capture your first clean webpage.

---

## 1. Prerequisites

- **Node.js 24 or newer** (includes `npm`)
- **Python 3.10 or newer** (optional, for the Python SDK)

## 2. Install and Build

Run these commands from the repository root:

```bash
npm ci --ignore-scripts
npx playwright install chromium --no-shell
npm run sdk:build
npm run build
```

> `npx playwright install chromium --no-shell` downloads standard Chromium. `npm run sdk:build` automatically builds the local orchestrator dependency before compiling the TypeScript SDK. On Linux, install any missing Chromium system libraries if Playwright prompts you.

## 3. Start the Node Service (Manager)

The Manager listens on loopback (`127.0.0.1`) only. Tell it which console origins are allowed to connect before starting it:

**Windows PowerShell**

```powershell
$env:MYBROWSER_ALLOWED_ORIGINS="http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:5173,http://tauri.localhost,tauri://localhost"
node packages/typescript-sdk/dist/cli.js serve
```

**macOS / Linux**

```bash
export MYBROWSER_ALLOWED_ORIGINS="http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:5173,http://tauri.localhost,tauri://localhost"
node packages/typescript-sdk/dist/cli.js serve
```

Once you see `listening on 127.0.0.1:xxxxx`, leave this terminal running.

On startup, the Manager writes its random port and Bearer token to `manager.json`:

| Platform | Default path |
| --- | --- |
| Windows | `%LOCALAPPDATA%\MyBrowser\manager.json` |
| macOS / Linux | `~/.local/share/MyBrowser/manager.json` |

Override the directory with `MYBROWSER_MANAGER_DIR`. On Unix systems, `manager.json` is readable only by your user (`0600`).

## 4. Open the Web Console

In a second terminal:

```bash
npm run console
```

Open `http://127.0.0.1:4173` (or pick another port with `node scripts/mybrowser-console.mjs --port 4173`).

Connect to your local node:
1. Open `manager.json` and copy the `token` string.
2. Paste it into **Connection** in the left sidebar and click **Probe**.
3. Once you see `ok · xx ms` and the node's slot/memory bar, you are connected.

## 5. Run Your First Task

### Option A: Launch an Isolated Browser in the Console

1. Click **Create Persona** in the middle panel (defaults work out of the box).
2. Click **Launch** on the new Persona card.
3. The live browser stream appears in **Live stage** on the right, ready for direct mouse/keyboard control, while events stream into **Flight timeline**.

### Option B: Read a Page from Python

Keep the Manager running and install the Python SDK:

```bash
python -m venv .venv
# macOS / Linux:
. .venv/bin/activate
# Windows PowerShell:
# .venv\Scripts\Activate.ps1

python -m pip install -e "packages/python-sdk[dev]"
python -m playwright install chromium
```

```python
from mybrowser_sdk import BrowserConfig, ManagerClient

# external_task_id tags this run so you can filter audit logs or export a replay skill later
client = ManagerClient(external_task_id="first-task")
instance = client.launch(BrowserConfig(headless=True))

try:
    client.navigate(instance["id"], "https://example.com")
    article = client.page_read(instance["id"])
    print("Title:", article["title"])
    print(article["markdown"][:500])
finally:
    # Always stop instances explicitly to free memory
    client.stop(instance["id"])
```

## 6. Shutting Down

- Press `Ctrl+C` in the console terminal to stop the web gateway and close any SSH tunnels.
- Press `Ctrl+C` in the Manager terminal to stop the node service.
- Detaching the live stream in the UI only saves bandwidth; stop an instance explicitly with `client.stop(instance_id)`.

## Common Environment Variables

| Variable | Purpose |
| --- | --- |
| `MYBROWSER_MANAGER_DIR` | Custom directory for `manager.json`, profiles, and runtime state. |
| `MYBROWSER_MANAGER_TOKEN` | Optional fixed 64-char hex Bearer token (otherwise rotated on every restart). |
| `MYBROWSER_ALLOWED_ORIGINS` | Comma-separated browser origins allowed to call the node. |
| `MYBROWSER_GATEWAY_PORT` | Local console gateway port (default `4173`). |
| `MYBROWSER_IDLE_TTL_MS` | Idle timeout before unused instances are reaped (`0` disables reaping). |
| `MYBROWSER_MAX_INSTANCES` | Hard cap on concurrent browser instances. |

## Quick Troubleshooting

- **Console cannot connect:** Make sure both terminals are running. If you restarted the Manager without a fixed token, copy the fresh token from `manager.json`.
- **Browser binary not found:** Re-run `npx playwright install chromium --no-shell` from the repo root.
- **Launch rejected with `429`:** The node hit its concurrency or free-memory limit. Stop unused instances or wait for `Retry-After`.
- **Action blocked with `403` or `423`:** Either your domain policy blocked the request (`403`) or a human takeover gate is waiting for you in the console (`423`).

Next: [Features & API](FEATURES_AND_API.md) | [Deployment](DEPLOYMENT.md) | [Security & Kernel](SECURITY_AND_KERNEL.md)
