# 快速上手

[English](GETTING_STARTED.md) | **简体中文**

这份指南带你花 5 分钟在自己电脑上把 DakuBrowse 跑起来，并用它完成第一次网页正文读取。

---

## 1. 准备环境

在开始之前，先确认电脑上装好了这两样东西：

- **Node.js 24 或更高版本**（自带 `npm`）
- **Python 3.10 或更高版本**（如果你打算用 Python 写研究脚本）

## 2. 下载并安装

打开终端，在仓库根目录依次执行：

```bash
npm ci --ignore-scripts
npx playwright install chromium --no-shell
npm run sdk:build
npm run build
```

> 说明：`npx playwright install chromium --no-shell` 会下载标准版 Chromium 内核；`npm run sdk:build` 会自动先编好容器依赖再编译 SDK，不需要手动分步。如果 Linux 提示缺少系统库，按终端提示补装即可。

## 3. 启动后台服务（Manager）

DakuBrowse 的后台只在本机（`127.0.0.1`）运行，不对外网开放。启动前需要告诉它“允许哪个网页控制台来连接”，否则浏览器会被安全策略拦住。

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

看到终端打印 `listening on 127.0.0.1:xxxxx` 就说明启动成功了。**别关这个窗口**，让它在后台待着。

后台启动后，会自动生成一个叫 `manager.json` 的小文件，里面记录着本次的随机端口和访问钥匙（Token）：

| 系统 | 默认路径 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\MyBrowser\manager.json` |
| macOS / Linux | `~/.local/share/MyBrowser/manager.json` |

如果你想把数据存到别的目录，设置环境变量 `MYBROWSER_MANAGER_DIR` 即可。

## 4. 打开 Web 控制台

**新开一个终端窗口**，运行：

```bash
npm run console
```

用浏览器打开 `http://127.0.0.1:4173`（想换端口可以运行 `node scripts/mybrowser-console.mjs --port 4173`）。

接着连上刚刚启动的后台：
1. 用记事本打开上一步里的 `manager.json`，复制 `"token"` 后面那一长串字符。
2. 回到控制台网页，在左侧 **连接（Connection）** 输入框粘贴 Token，点击 **探测（Probe）**。
3. 看到绿色的 `ok · xx ms`，侧栏也会显示当前可用槽位和内存条，说明连接成功。

## 5. 跑通你的第一个任务

### 方式一：在控制台里直接开一个隔离浏览器

1. 在中栏点击 **创建 Persona**（默认参数就能直接用，也可以自己改语言、时区和代理）。
2. 在刚建好的卡片上点击 **启动（Launch）**。
3. 右侧 **实时舞台（Live stage）** 会立刻出现受控浏览器的实时画面，你可以直接用鼠标点击和键盘输入，左下方时间线也会实时滚出操作记录。

### 方式二：用 Python 自动读网页正文

保持后台终端开着，安装 Python SDK：

```bash
python -m venv .venv
# macOS / Linux 激活虚拟环境：
. .venv/bin/activate
# Windows PowerShell 激活虚拟环境：
# .venv\Scripts\Activate.ps1

python -m pip install -e "packages/python-sdk[dev]"
python -m playwright install chromium
```

新建一个脚本运行：

```python
from mybrowser_sdk import BrowserConfig, ManagerClient

# external_task_id 用来给这次任务贴标签，方便后续在日志里筛选或导出回放
client = ManagerClient(external_task_id="first-task")
instance = client.launch(BrowserConfig(headless=True))

try:
    client.navigate(instance["id"], "https://example.com")
    article = client.page_read(instance["id"])
    print("标题：", article["title"])
    print("正文预览：
", article["markdown"][:500])
finally:
    # 用完记得关掉，释放内存
    client.stop(instance["id"])
```

## 6. 怎么关闭

- 在控制台终端按 `Ctrl+C`：关闭控制台，并自动断开所有 SSH 隧道。
- 在后台终端按 `Ctrl+C`：关闭节点服务并清理它启动的浏览器。
- 平时想关掉某一个浏览器实例，在代码里调用 `client.stop(instance_id)` 即可（只关控制台网页画面不会杀掉后台浏览器）。

## 常用配置项（按需使用）

| 环境变量 | 用途 |
| --- | --- |
| `MYBROWSER_MANAGER_DIR` | 修改 `manager.json`、浏览器档案和日志的存放目录。 |
| `MYBROWSER_MANAGER_TOKEN` | 固定一把 64 位十六进制 Token；不填则每次重启随机换新钥匙。 |
| `MYBROWSER_ALLOWED_ORIGINS` | 允许连接后台的网页地址列表，多个用逗号隔开。 |
| `MYBROWSER_GATEWAY_PORT` | 控制台网关端口，默认 `4173`。 |
| `MYBROWSER_IDLE_TTL_MS` | 浏览器闲置多久后自动回收（毫秒）；设为 `0` 关闭自动回收。 |
| `MYBROWSER_MAX_INSTANCES` | 同时最多允许开几个浏览器，防止把机器内存撑爆。 |

## 遇到问题先查这几条

- **控制台连不上或报错**：检查后台终端是不是还开着；如果重启过后台，Token 会变，需要重新从 `manager.json` 复制。
- **提示找不到浏览器**：回仓库根目录再跑一次 `npx playwright install chromium --no-shell`。
- **启动浏览器被拒（返回 `429`）**：说明机器内存不够或同时开的浏览器达到上限了，关掉几个旧实例，或按响应里的 `Retry-After` 等几秒再试。
- **网页打不开或操作被拒（返回 `403` 或 `423`）**：这是安全机制在起作用——要么撞上了你设定的域名防火墙，要么正处于“等待人工接管”状态，去控制台处理即可。

下一步：[功能与 API](FEATURES_AND_API.zh-CN.md) | [部署指南](DEPLOYMENT.zh-CN.md) | [安全与内核](SECURITY_AND_KERNEL.zh-CN.md)
