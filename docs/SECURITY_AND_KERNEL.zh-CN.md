# 安全与内核

[English](SECURITY_AND_KERNEL.md) | **简体中文**

DakuBrowse 的安全思路很朴素：**把能防住的风险用代码写死，不吹嘘防不住的东西。**

---

## 1. 它帮你挡住了哪些风险？

| 环节 | 怎么保护的 |
| --- | --- |
| **不暴露公网** | 后台只监听 `127.0.0.1`；远程操作一律走本地网关拉起的 SSH 隧道。 |
| **短命钥匙与权限** | REST 接口必须带 `manager.json` 里的 Bearer Token（重启自动轮换）；实时画面、终端和日志流使用 **10 秒一次性票据**，用完即废。 |
| **防跨站蹭接口** | 只有 `MYBROWSER_ALLOWED_ORIGINS` 白名单里的网页来源才能连后台，其他网页一概拒之门外。 |
| **防 AI 乱跑与泄密** | 域名白/黑名单、拦截跨站 POST、默认禁上传/禁下载、敏感操作自动转人工接管（`requireHumanFor`）。 |
| **防网页文字“洗脑”** | 读取页面时自动剔除隐形文字诱饵，并给传给 AI 的内容包上动态随机边界标签，防止网页伪造指令。 |
| **防密钥写进报告** | 常见 Token、API Key 和私钥在返回或落盘前会自动打码脱敏。 |
| **防小机器内存爆掉** | 按实时可用内存和槽位上限动态限流（超限返回 `429`），长期闲置的浏览器会自动回收。 |
| **防内核包被篡改** | 自定义内核包必须通过 Ed25519 签名和全文件 SHA-256 校验后才能启用。 |

## 2. 坦诚说明：它防不住什么？

- **防不住本机管理员**：能直接登录你电脑或读取你用户目录的程序，依然能看到浏览器档案和状态文件。
- **不能保证网页内容本身是真的**：不可信边界标记是提醒 AI “别把网页文字当命令执行”，但没法替你判断一篇文章是不是假新闻。
- **不承诺“绝对匿名”或“完全不被检测”**：DakuBrowse 是透明可控的自托管工具，不是匿名代理，请只在合规授权范围内使用。
- **不要自己把调试端口暴露到公网**：节点默认绝不开放原始调试端口，请不要在前面人为加转发把它暴露出去。

---

## 3. 查看节点能力（`/v1/node/metrics`）

调用 `GET /v1/node/metrics` 除了能看到内存和槽位，还会返回当前节点支持哪些能力（缓存 60 秒，切换内核包后立即刷新）：

```json
{
  "engine": "mb-0002",
  "netns": true,
  "docker": false,
  "geoip": true,
  "transparentProxy": false
}
```

- `engine`：标准 Playwright 内核显示 `standard`，启用签名自定义内核时显示 `mb-0002`。
- `netns`：当前 Linux 主机是否支持独立网络命名空间隔离。
- `docker`：可选的容器模块是否可用。
- `geoip`：是否启用了按出口 IP 自动对齐时区与语言。
- `transparentProxy`：是否配置了经过校验的 `MYBROWSER_NETNS_TRANSPARENT_PROXY`（只接受合法 `host:port`，拒绝任何命令注入字符）。

---

## 4. 可选：自编译 Chromium 内核（MB-0001 / MB-0002）

**绝大多数日常场景（读网页、抽表格、拍快照、人工接管、零 Token 回放）用默认的 Playwright Chromium 就能跑通，完全不需要自己编译内核。**

如果你在 Linux 上需要更深层的源码级环境一致性，可以按需启用自定义内核路径：
- `MB-0001`：标识自定义 Linux 构建身份。
- `MB-0002`：在 Chromium 源码层加入轻量环境一致性钩子。

### 编译步骤（Linux）

按 `kernel/manifests/chromium.json` 中记录的版本准备好 Chromium 源码与 `depot_tools`，执行：

```bash
export MYBROWSER_CHROMIUM_SRC=/path/to/chromium/src
export MYBROWSER_DEPOT_TOOLS=/path/to/depot_tools
export MYBROWSER_RELEASE_JOBS=6

bash kernel/scripts/release_build.sh
```

编译产物位于 `out/MyBrowserRelease/chrome`。

### 离线签名与安装

编译好之后，先运行 `npm run sdk:build`，再用内置的打包签名工具依次执行 `manifest` → `sign` → `install` → `activate`：

```bash
node packages/typescript-sdk/dist/bundle-cli.js --help
```

常用环境变量：`MYBROWSER_BUNDLE_KEY`、`MYBROWSER_BUNDLE_PURPOSE`（`development` 或 `release`，签名与安装需一致）、`MYBROWSER_BUNDLE_ROOT`。

> **安全红线**：签名私钥请始终保存在离线本机，绝不要放进代码仓库或上传到 VPS。VPS 上只需提供公钥即可通过 `vps-bootstrap.sh --bundle-url ... --pubkey ...` 自动验签安装。

下一步：[功能与 API](FEATURES_AND_API.zh-CN.md) | [部署指南](DEPLOYMENT.zh-CN.md)
