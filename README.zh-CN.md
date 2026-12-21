# DakuBrowse

[English](README.md) | **简体中文**

DakuBrowse 是一个可自托管的浏览器执行节点，用于研究采集、证据保存和可重复自动化。它提供一组带鉴权的小型 API、相互隔离的浏览器配置、提示词注入防护边界、人工接管，以及无需让 AI 模型重新生成每一步的动作回放。

![DakuBrowse 控制台](docs/images/console.png)

## 主要功能

| 功能 | 你能得到什么 |
| --- | --- |
| 研究采集 | 把页面读成干净的 Markdown，提取表格，并保存带内容哈希和截图的证据快照。 |
| 提示词注入防护 | 页面文本和工具输出在交给 AI 助手前会被标记为不可信数据；证据中的敏感信息会被脱敏。 |
| Persona 配置 | 为每个 Persona 单独保存浏览器身份、语言、时区、代理和存储。启动前会先校验配置。 |
| 快照与恢复 | 把 Persona 的浏览器状态保存为检查点，之后恢复，或克隆为另一个 Persona。 |
| 人工接管 | 暂停自动化，让真人完成登录或敏感操作，再恢复任务。 |
| 零 Token 回放 | 把成功执行的动作导出为确定性技能，之后直接回放，不用模型重新生成每一步。 |
| 本地与远程控制 | 可通过 Python、TypeScript、Web 控制台、MCP、SSH 隧道、VPS 服务或 Tauri 桌面端控制节点。 |

DakuBrowse 不是匿名服务，也不保证浏览器完全无法被识别。请只在你有权操作的浏览器和网络环境中使用。

## 安装与启动（二选一）

DakuBrowse 采用前后端分离设计，你可以按自己的需求任选一种用法：

| 你想怎么用 | 选哪条路 | 特点 |
| --- | --- | --- |
| 写 Python 脚本抓取、接进 AI 助手（MCP）、或部署在云服务器上长期运行 | **路径 A：只要后端** | 纯命令行，最轻量，不需要安装前端和桌面环境 |
| 想看实时浏览器画面、遇到验证码手动接管、一键管理快照和远程 VPS | **路径 B：后端 + 前端** | 带可视化控制台或桌面端，所见即所得 |

> **前置要求**：安装 **Node.js 24+**（自带 `npm`）；如果使用 Python SDK，再安装 **Python 3.10+**。

---

### 路径 A：只要后端（纯服务 / Python / AI 助手 / 服务器）

适合只需要后台浏览器引擎的人，三步启动：

**1. 下载并编译后端**

```bash
git clone https://github.com/ShanPiao/DakuBrowse.git
cd DakuBrowse

npm ci --ignore-scripts
npx playwright install chromium --no-shell
npm run sdk:build
```

**2. 启动后台服务**

```bash
node packages/typescript-sdk/dist/cli.js serve
```

看到 `listening on 127.0.0.1:xxxxx` 就表示启动成功（后台只监听本机，不暴露公网）。

**3. 开始调用（任选其一）**

- **用 Python 写研究脚本**：

  ```bash
  python -m pip install -e "packages/python-sdk"
  ```

  之后可以直接使用 `from mybrowser_sdk import ManagerClient`。它会自动读取本机 Manager 的连接信息，无需手动配置端口和 Token。

- **接入 Codex / Claude（MCP）**：

  运行 `npm run mcp:build`，把 `packages/mcp-server/dist/index.js` 填进 AI 客户端配置即可。

- **部署到云服务器 / Docker 长期运行**：

  - Ubuntu / Debian 服务器：`sudo bash scripts/vps-bootstrap.sh --source-dir /path/to/DakuBrowse`
  - Docker：`npm run build && docker build -f Dockerfile.node -t dakubrowse-node .`

---

### 路径 B：后端 + 前端（带可视化界面）

适合想在屏幕上直接查看浏览器运行、随时手动接管操作的用户。

**1. 先启动后端（允许前端页面连接）**

完成路径 A 的第 1 步，然后用下面的命令启动后台，允许本地控制台连接：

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

**2. 打开前端界面（二选一）**

- **方式 1：直接安装桌面客户端（推荐，最省事）**

  前往本仓库的 [Releases 页面](https://github.com/ShanPiao/DakuBrowse/releases)，按系统下载现成的安装包（Windows `.exe` / macOS `.dmg` / Linux `.AppImage`）并安装。桌面端会使用系统钥匙串保存 Token，不需要每次重新输入。

- **方式 2：直接用浏览器打开 Web 控制台**

  新开一个终端窗口运行：

  ```bash
  npm run console
  ```

  然后用浏览器打开 `http://127.0.0.1:4173`。

**3. 填入 Token 完成连接**

打开后台生成的 `manager.json` 文件：

- **Windows**：`%LOCALAPPDATA%\MyBrowser\manager.json`
- **macOS / Linux**：`~/.local/share/MyBrowser/manager.json`

复制其中的 `"token"`，粘贴到界面左侧的 **Bearer token** 输入框，点击 **探测（Probe）**。看到连接成功即可开始使用。

更多步骤见[快速上手](docs/GETTING_STARTED.zh-CN.md)。

## 示例一：Python 研究脚本

保持节点服务运行。创建虚拟环境并安装 Python SDK。

```bash
python -m venv .venv
. .venv/bin/activate
python -m pip install -e "packages/python-sdk[dev]"
python -m playwright install chromium
```

Windows PowerShell 使用 `.venv\Scripts\Activate.ps1` 激活环境，不要执行上面的 `. .venv/bin/activate`。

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

`external_task_id` 会把这次运行关联到审计记录。`page_capture` 会保存快照 ID、内容哈希和页面证据。完整接口见[功能与 API](docs/FEATURES_AND_API.zh-CN.md)。

## 示例二：通过 MCP 接入 AI 助手

先构建一次 MCP 服务：

```bash
npm run mcp:build
```

把下面配置加入支持 MCP 的 AI 助手。使用 `mcpServers` 映射的客户端可以直接使用这段 JSON：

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

如果是 Codex 风格的 `config.toml`，使用：

```toml
[mcp_servers.dakubrowse]
command = "node"
args = ["/absolute/path/to/DakuBrowse/packages/mcp-server/dist/index.js"]
```

然后让助手使用 `browser_launch`、`browser_navigate` 和 `page_read` 打开你有权访问的页面。通过 MCP 返回的页面内容会被标记为不可信数据。需要真人处理登录或敏感步骤时使用 `browser_await_human`；需要复用成功流程时使用 `browser_export_skill` 和 `browser_replay_skill`。

## 接下来读什么

- [快速上手](docs/GETTING_STARTED.zh-CN.md)：安装、启动、连接并跑通第一个任务。
- [功能与 API](docs/FEATURES_AND_API.zh-CN.md)：Python、TypeScript 和 REST 用法。
- [部署](docs/DEPLOYMENT.zh-CN.md)：本地网关、VPS、Docker 和 Tauri 桌面端。
- [安全与内核](docs/SECURITY_AND_KERNEL.zh-CN.md)：安全边界、策略控制和可选的 MB-0002 Chromium 构建。

## 许可证

MIT，详见 [LICENSE](LICENSE)。
