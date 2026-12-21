# DakuBrowse

**English** | [Chinese](README.zh-CN.md)

DakuBrowse is a self-hosted browser execution node for research, evidence capture, and repeatable automation. It gives you a small authenticated API, isolated browser profiles, a prompt-injection boundary, human takeover, and a way to replay actions without sending every step to an AI model again.

![DakuBrowse console](docs/images/console.png)

## What it does

| Capability | What you get |
| --- | --- |
| Research capture | Read a page as clean Markdown, extract tables, and save a verifiable evidence snapshot with a content hash and screenshot. |
| Prompt-injection firewall | Page text and tool output are marked as untrusted data before they reach an AI assistant. Secrets are redacted from evidence. |
| Persona profiles | Keep browser identity, locale, timezone, proxy, and storage separate per Persona. Validate the profile before launch. |
| Snapshot and restore | Save a Persona's browser state as a checkpoint, restore it, or clone it into another Persona. |
| Human takeover | Pause an automation, let a person finish a login or sensitive step, then resume the task. |
| Zero-token replay | Export successful actions as a deterministic skill and replay them later without asking a model to regenerate each step. |
| Local and remote control | Drive the node with Python, TypeScript, the web console, MCP, an SSH tunnel, a VPS service, or the Tauri desktop shell. |

DakuBrowse is not an anonymity service and does not guarantee complete fingerprint invisibility. Use it with browser and network permissions you are allowed to exercise.

## Installation (Choose Your Setup)

DakuBrowse separates its browser backend from the visual console, so you only install what you actually need:

| Your Goal | Recommended Path | Highlights |
| --- | --- | --- |
| Python research scripts, AI assistants (MCP), or headless VPS/Docker hosting | **Path A: Backend Only** | Lightweight CLI service; no UI or desktop toolchain required |
| Live browser view, manual takeover for captchas/2FA, and one-click snapshots | **Path B: Backend + Frontend** | Adds the Web Console or native Tauri desktop app |

> **Prerequisites:** **Node.js 24+** (includes `npm`). Install **Python 3.10+** if you plan to use the Python SDK.

---

### Path A: Backend Only (Scripts / MCP / Server)

Get the headless browser node running in three steps:

**1. Clone and build the backend**

```bash
git clone https://github.com/ShanPiao/DakuBrowse.git
cd DakuBrowse

npm ci --ignore-scripts
npx playwright install chromium --no-shell
npm run sdk:build
```

**2. Start the node service**

```bash
node packages/typescript-sdk/dist/cli.js serve
```

Once you see `listening on 127.0.0.1:xxxxx`, the backend is ready. It binds to loopback only.

**3. Connect your tools**

- **Python SDK:** Run `python -m pip install -e "packages/python-sdk"`, then instantiate `ManagerClient()`. It automatically reads the local connection details from the Manager record.
- **AI assistants (MCP):** Run `npm run mcp:build` and point your MCP client to `packages/mcp-server/dist/index.js`.
- **VPS / Docker:**
  - Ubuntu / Debian VPS: `sudo bash scripts/vps-bootstrap.sh --source-dir /path/to/DakuBrowse`
  - Docker: `npm run build && docker build -f Dockerfile.node -t dakubrowse-node .`

---

### Path B: Backend + Frontend (Visual Console / Desktop App)

Use this path when you want a live browser canvas, human-takeover banners, and point-and-click snapshot management.

**1. Start the backend with console origins enabled**

Complete Step 1 from Path A, then start the service with the console origins allowed:

- **Windows PowerShell**

  ```powershell
  $env:MYBROWSER_ALLOWED_ORIGINS="http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:5173,http://tauri.localhost,tauri://localhost"
  node packages/typescript-sdk/dist/cli.js serve
  ```

- **macOS / Linux**

  ```bash
  export MYBROWSER_ALLOWED_ORIGINS="http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:5173,http://tauri.localhost,tauri://localhost"
  node packages/typescript-sdk/dist/cli.js serve
  ```

**2. Launch the frontend (pick one)**

- **Option 1: Native Desktop App (Recommended)**

  Download the prebuilt installer for your system (Windows `.exe`, macOS `.dmg`, or Linux `.AppImage`) from the [GitHub Releases](https://github.com/ShanPiao/DakuBrowse/releases) page. The desktop app stores tokens in your OS keychain.

- **Option 2: Local Web Console**

  In a second terminal, run:

  ```bash
  npm run console
  ```

  Then open `http://127.0.0.1:4173` in your browser.

**3. Connect with your token**

Open `manager.json` to copy the generated `token`:

- **Windows:** `%LOCALAPPDATA%\MyBrowser\manager.json`
- **macOS / Linux:** `~/.local/share/MyBrowser/manager.json`

Paste it into the **Bearer token** field in the left sidebar and click **Probe** to connect.

More detail: [Getting started](docs/GETTING_STARTED.md).

## Example 1: a Python research script

Keep the node service running. Install the Python SDK in a virtual environment.

```bash
python -m venv .venv
. .venv/bin/activate
python -m pip install -e "packages/python-sdk[dev]"
python -m playwright install chromium
```

On Windows PowerShell, activate with `.venv\Scripts\Activate.ps1` instead of `. .venv/bin/activate`.

```python
from mybrowser_sdk import BrowserConfig, ManagerClient

client = ManagerClient(external_task_id="research-demo")
instance = client.launch(BrowserConfig(headless=True))

try:
    client.navigate(instance["id"], "https://example.com")

    article = client.page_read(instance["id"])
    print(article["title"])
    print(article["markdown"][:500])

    tables = client.page_extract_table(instance["id"])
    print("tables:", len(tables["tables"]))

    snapshot = client.page_capture(instance["id"], {"includeScreenshot": True})
    print("snapshot:", snapshot["snapshotId"])
    print("content hash:", snapshot["contentHash"])
finally:
    client.stop(instance["id"])
```

The `external_task_id` links this run to the audit trail. `page_capture` records a snapshot ID, a content hash, and the page evidence. The Python API is in [Features and API](docs/FEATURES_AND_API.md).

## Example 2: connect an AI assistant through MCP

Build the MCP server once:

```bash
npm run mcp:build
```

Add it to an MCP-compatible assistant. This JSON form works for clients that use an `mcpServers` map:

```json
{
  "mcpServers": {
    "dakubrowse": {
      "command": "node",
      "args": ["/absolute/path/to/DakuBrowse/packages/mcp-server/dist/index.js"]
    }
  }
}
```

For Codex-style `config.toml`, use:

```toml
[mcp_servers.dakubrowse]
command = "node"
args = ["/absolute/path/to/DakuBrowse/packages/mcp-server/dist/index.js"]
```

Ask the assistant to use `browser_launch`, `browser_navigate`, and `page_read` on a page you control. Page content returned through MCP is wrapped as untrusted data. To pause for a person, use `browser_await_human`; to reuse a successful flow, use `browser_export_skill` and `browser_replay_skill`.

## Next steps

- [Getting started](docs/GETTING_STARTED.md): install, start, connect, and run the first task.
- [Features and API](docs/FEATURES_AND_API.md): Python, TypeScript, and REST examples.
- [Deployment](docs/DEPLOYMENT.md): local gateway, VPS, Docker, and the Tauri desktop app.
- [Security and kernel](docs/SECURITY_AND_KERNEL.md): trust boundaries, policy controls, and the optional MB-0002 Chromium build.

## License

MIT. See [LICENSE](LICENSE).
