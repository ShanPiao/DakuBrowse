# 部署指南

[English](DEPLOYMENT.md) | **简体中文**

你可以把 DakuBrowse 跑在自己笔记本上、一台便宜的云服务器上、Docker 容器里，或者直接打包成桌面应用。无论哪种方式，核心原则都一样：**浏览器后台只监听本机（`127.0.0.1`），绝不直接暴露到公网**，远程管理一律走 SSH 隧道。

---

## 1. 本机运行（最常用）

先在仓库根目录构建一次：

```bash
npm ci --ignore-scripts
npx playwright install chromium --no-shell
npm run sdk:build
npm run build
```

然后开两个终端，一个跑后台、一个跑控制台：

```bash
# 终端 1：启动浏览器后台
node packages/typescript-sdk/dist/cli.js serve
```

```bash
# 终端 2：启动 Web 控制台（默认 http://127.0.0.1:4173）
npm run console
```

控制台网关只在本机运行，除了提供网页界面，还负责帮你在本地拉起和管理 SSH 隧道（私钥永远留在你自己电脑上）。

---

## 2. 部署到远程云服务器（VPS）

如果你希望浏览器 24 小时在线，可以在一台 Ubuntu/Debian 云服务器上跑一键初始化脚本。它会自动建好低权限用户、数据目录、受保护的配置文件和 systemd 后台服务：

```bash
sudo bash scripts/vps-bootstrap.sh \
  --source-dir /opt/dakubrowse \
  --allowed-origins http://127.0.0.1:4173,http://localhost:4173
```

默认安装位置：

| 项目 | 路径 / 名称 |
| --- | --- |
| 程序目录 | `/opt/mybrowser` |
| 数据与浏览器档案 | `/var/lib/mybrowser` |
| 环境变量与 Token | `/etc/mybrowser/env` |
| 系统服务名 | `mybrowser-manager` |

> 实用参数：正式执行前可以加 `--dry-run` 预览会改哪些文件；如果在容器或其他进程管理器里跑，可以加 `--no-systemd --skip-deps`。

如果你要安装自己签名的自定义内核包，同时传入下载地址和**公钥**路径（**私钥绝不能放服务器上**）：

```bash
sudo bash scripts/vps-bootstrap.sh \
  --source-dir /opt/dakubrowse \
  --bundle-url https://downloads.example/dakubrowse-linux.tar.zst \
  --pubkey /etc/dakubrowse-release.pub
```

**怎么从自己电脑连上这台 VPS？**
1. 在 VPS 上查看 `/var/lib/mybrowser/manager.json`，记下端口号和 Token（注意保密，别贴进公开日志或群聊）。
2. 在自己电脑上打开本地控制台，点侧栏底部的 **添加 SSH VPS**，填好 VPS 地址、SSH 用户名、本机私钥路径和远程端口。
3. 控制台会自动建立加密 SSH 隧道并记住服务器指纹，接下来操作远程浏览器就像操作本机一样。

---

## 3. 用 Docker 运行

先在仓库根目录执行 `npm run build`，再构建并启动容器：

```bash
docker build -f Dockerfile.node -t dakubrowse-node .

docker run --rm \
  -v dakubrowse-data:/data \
  --name dakubrowse-node \
  dakubrowse-node
```

数据会持久化在 `/data` 卷里（包含 `manager.json`、Persona 档案和审计日志）。容器内同样只监听 `127.0.0.1`，请通过本机 exec 或 SSH 隧道访问，不要直接把端口映射到公网。

如果你打算挂载自己的签名内核包，可以跳过下载标准 Chromium 以减小镜像体积：

```bash
docker build --build-arg INSTALL_CHROMIUM=0 -f Dockerfile.node -t dakubrowse-node .
```

---

## 4. 打包成桌面客户端（Tauri 2）

桌面端直接复用轻量的 Web 控制台，并把各节点的 Token 安全存进操作系统自带的钥匙串（Windows 凭据管理器 / macOS Keychain / Linux Secret Service），不用每次重启重新粘贴。

需要提前安装本机平台的 Tauri 2 构建环境（Rust 与系统 WebView）：

```bash
npm run web:build
npm install --prefix packages/desktop-tauri

# 开发模式启动
npm run dev --prefix packages/desktop-tauri

# 打包正式安装包
npm run build --prefix packages/desktop-tauri
```

> 桌面端包刻意没有放进根 npm 工作区，这样只用 Node 的用户不需要安装 Rust 也能正常开发和运行。

---

## 怎么选最适合自己的方式？

| 你的场景 | 推荐方案 |
| --- | --- |
| 日常在自己电脑上写脚本、做研究 | **本机运行**（最简单，5 分钟搞定） |
| 需要 24 小时挂机或使用海外独立出口 | **VPS 一键部署** + 本地控制台 SSH 隧道 |
| 已有成熟的容器运维环境 | **Docker** + 持久化数据卷 |
| 不想每次开浏览器标签页贴 Token | **Tauri 桌面端**（自动托管系统钥匙串） |

想了解这套部署背后的安全边界与可选内核，继续看：[安全与内核](SECURITY_AND_KERNEL.zh-CN.md)。
