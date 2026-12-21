# 功能与 API

[English](FEATURES_AND_API.md) | **简体中文**

DakuBrowse 把所有核心能力同时提供给了 **Python、TypeScript、HTTP 接口和 MCP（AI 助手工具）**。下面按常见使用场景，直接看怎么调、返回什么。

---

## 1. 研究采集：读正文、抽表格、留证据

### 读取干净正文（`pageRead` / `page_read`）
自动去掉广告、导航栏、隐藏诱饵文字和常见敏感密钥，只留干净的 Markdown 正文，方便直接喂给大模型：

```ts
const article = await client.pageRead(instance.id, { maxChars: 32_000, includeLinks: true });
console.log(article.title, article.markdown, article.truncated, article.redactedCount);
```

```python
# Python 会把字典原样发给 HTTP 接口，所以选项名用驼峰写法（maxChars / includeLinks）
article = client.page_read(instance_id, {"maxChars": 32000, "includeLinks": True})
print(article["title"], article["markdown"], article["truncated"])
```

返回字段：`url`、`title`、`markdown`、`textLength`、`truncated`、`links`，以及可选的 `redactedCount`（被自动脱敏的密钥条数）。

### 提取网页表格（`pageExtractTable` / `page_extract_table`）
把页面里的 HTML 表格或 ARIA 表格直接转成结构化行列数据（可用 `selector` 指定只抽某一块区域）：

```ts
const result = await client.pageExtractTable(instance.id, { maxTables: 5, maxRows: 200 });
```

```python
result = client.page_extract_table(instance_id, {"maxTables": 5, "maxRows": 200})
```

每个表格包含 `headers`、`rows`、`rowCount` 和 `truncated`。

### 拍一张“带指纹的证据快照”（`pageCapture` / `page_capture`）
做学术或行业研究时，用它同时保存正文、网页截图和内容 SHA-256 哈希，以后随时能核对“当时网页长什么样”：

```ts
const snapshot = await client.pageCapture(instance.id, {
  includeScreenshot: true,
  externalTaskId: "research-task-1"
});
```

```python
snapshot = client.page_capture(
    instance_id,
    {"includeScreenshot": True},
    external_task_id="research-task-1"
)
```

返回字段：`snapshotId`、`url`、`title`、`capturedAt`、`contentHash`、`markdown`、`selection`，以及可选的 `screenshot`（base64 PNG）。

---

## 2. 策略防火墙：管住 AI，不让它乱跑或乱传数据

启动浏览器时加上 `policy`，相当于给这个浏览器套上“电子围栏”——就算网页里有恶意文字试图诱导 AI 跳去陌生网站或偷偷发 POST，浏览器底层也会直接拦下：

```ts
const instance = await client.launch({
  headless: true,
  policy: {
    allowedDomains: ["example.com", "*.example.org"],
    blockedDomains: ["ads.example.net"],
    blockCrossOriginPost: true,
    allowDownloads: false,
    requireHumanFor: ["password_input", "sensitive_submit"]
  }
});
```

| 规则 | 大白话作用 |
| --- | --- |
| `allowedDomains` | 域名白名单：只准打开这些网站，`*.example.com` 表示包含子域名。 |
| `blockedDomains` | 域名黑名单：永远拒绝访问（优先级高于白名单）。 |
| `blockCrossOriginPost` | 拦截往外部站点发送的 POST / PUT / PATCH / DELETE，防止数据外泄。 |
| `allowFileUpload` | 默认禁止上传本机文件，只有显式设为 `true` 才放行。 |
| `allowDownloads` | 默认禁止下载文件，只有显式设为 `true` 才放行。 |
| `requireHumanFor` | 碰到输密码（`password_input`）、传文件（`file_upload`）或敏感提交（`sensitive_submit`）时自动暂停，喊人来点。 |

触发拦截时接口会返回 `403 POLICY_BLOCKED`（或转入人工接管），绝不会糊里糊涂继续往下跑。

---

## 3. Persona 与“干净快照”（像虚拟机一样存档和克隆）

**Persona** 是一个完全独立的浏览器档案（自带独立的 Cookie、登录态、语言、时区和代理）。登录好账号后，可以给它拍一个**检查点（Checkpoint）**——以后玩坏了随时一键恢复，或者直接克隆出一个分身去并发干活：

```ts
const personas = await client.personas();
const persona = personas[0];

// 1. 拍快照（拍的时候该 Persona 不能正在运行）
const checkpoint = await client.createCheckpoint(persona.id, "after-login");

// 2. 以后随时恢复到这个干净状态
await client.restoreCheckpoint(persona.id, checkpoint.ckptId);

// 3. 或者从快照克隆一个新分身（preserveFingerprint: true 可保持设备指纹一致）
const clone = await client.cloneCheckpoint(persona.id, checkpoint.ckptId, {
  label: "research-clone",
  preserveFingerprint: true
});
```

```python
persona_id = client.personas()[0]["id"]
checkpoint = client.create_checkpoint(persona_id, "after-login")
client.restore_checkpoint(persona_id, checkpoint["ckptId"])
clone = client.clone_checkpoint(persona_id, checkpoint["ckptId"], label="research-clone")
```

| Python | TypeScript | 作用 |
| --- | --- | --- |
| `create_checkpoint(persona_id, label)` | `createCheckpoint(id, label)` | 打包创建快照，返回 `ckptId` 和 `sha256`。 |
| `list_checkpoints(persona_id)` | `listCheckpoints(id)` | 查看已有快照列表。 |
| `restore_checkpoint(persona_id, ckpt_id)` | `restoreCheckpoint(id, ckptId)` | 把 Persona 恢复到指定快照。 |
| `clone_checkpoint(...)` | `cloneCheckpoint(...)` | 从快照分叉出一个全新的 Persona。 |
| `delete_checkpoint(...)` | `deleteCheckpoint(...)` | 删除指定快照。 |

---

## 4. 人工接管（Human Handoff）：遇到验证码或登录，喊人点两下

AI 跑流程碰到 2FA、扫码登录或验证码时，可以主动发起接管。等待期间控制台顶部会弹出醒目横幅，你点进去操作完按“交还 AI”，脚本就无缝继续：

```ts
const handoff = await client.requestHandoff(instance.id, {
  reason: "请帮忙完成登录验证",
  timeoutMs: 300_000
});

// 真人在控制台操作完成后，恢复 AI 执行：
await client.resolveHandoff(instance.id, handoff.handoffId, "resume", "已登录");
```

```python
handoff = client.request_handoff(instance_id, "请帮忙完成登录验证")
client.resolve_handoff(instance_id, handoff["handoffId"], "resume", "已登录")
```

> 等待人工期间，AI 对这个实例的导航和点击都会被锁住（返回 `423 HUMAN_HANDOFF_ACTIVE`），但你在控制台里的实时画面操作完全畅通，且实例不会被空闲回收误杀。

---

## 5. 零 Token 回放：跑通一次，以后免费自动重放

把某次成功任务（按 `externalTaskId`）的操作步骤导出成“技能”，下次直接 0 Token 毫秒级回放：

```ts
const skill = await client.exportSkill("research-task-1", "example-search");
const result = await client.replaySkill(newInstance.id, {
  skill,
  variables: {},
  startFromStep: 0
});
```

```python
skill = client.export_skill("research-task-1", "example-search")
result = client.replay_skill(new_instance_id, {"skill": skill, "variables": {}})
```

- **安全脱敏**：导出时自动跳过密码输入，普通输入会变成 `{{input_1}}` 变量，URL 里的敏感参数变成 `{{token}}`，绝不把密码写进文件。
- **失败可自愈**：回放每一步都会继续受防火墙和人工接管约束；如果网页改版导致某一步点不到，会立刻停下并返回 `ok: false`、`failedAtStep`、净化后的页面状态和截图，方便你再唤醒 AI 局部修复。

---

## 6. 常用 HTTP 接口速查

所有接口只监听 `127.0.0.1`，请求头需带 `Authorization: Bearer <token>`。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /v1/health` | 健康检查与进程信息 |
| `GET /v1/node/metrics` | 查看槽位、可用内存和节点能力（`capabilities`） |
| `POST /v1/instances` | 启动浏览器实例 |
| `POST /v1/instances/:id/navigate` | 在当前激活标签页打开网址 |
| `GET /v1/instances/:id/tabs` | 列出标签页：`tabId`、网址、标题和激活状态 |
| `POST /v1/instances/:id/tabs` | 新建标签页（可选 `url`）并激活 |
| `POST /v1/instances/:id/tabs/:tabId/activate` | 激活标签页并重绑实时投屏 |
| `DELETE /v1/instances/:id/tabs/:tabId` | 关闭标签页；只剩一个时重置为 `about:blank` |
| `POST /v1/instances/:id/nav` | 对当前标签页执行 `back`、`forward` 或 `reload` |
| `POST /v1/instances/:id/act` | 点击、输入、滚动或按键 |
| `POST /v1/instances/:id/page/read` | 读取页面为干净 Markdown |
| `POST /v1/instances/:id/page/extract-table` | 提取网页表格 |
| `POST /v1/instances/:id/page/capture` | 保存带哈希和截图的证据快照 |
| `POST /v1/instances/:id/handoff` | 发起人工接管 |
| `GET /v1/instances/:id/handoff` | 查询当前接管状态 |
| `POST /v1/instances/:id/handoff/:handoffId/resolve` | 恢复或中止人工接管 |
| `POST /v1/flight/export-skill` | 从审计记录导出回放技能 |
| `POST /v1/instances/:id/replay` | 0 Token 回放技能 |
| `GET /v1/personas` | 列出所有 Persona |
| `POST /v1/personas/:id/checkpoints` | 给 Persona 拍快照 |
| `POST /v1/personas/:id/checkpoints/:ckptId/restore` | 恢复 Persona 快照 |

新建、激活和关闭标签页会通过现有 `/v1/events` SSE 流推送 `tabs_updated` 事件，包含 `instanceId`、`tabs` 和 `activeTabId`。

---

## 7. 接进 AI 助手（MCP 工具）

运行 `node packages/mcp-server/dist/index.js`（默认 stdio，加 `--sse` 启用 SSE）即可把浏览器能力直接暴露给 Codex、Claude 等支持 MCP 的助手。

常用工具名：`browser_launch`、`browser_navigate`、`browser_observe`、`browser_act`、`browser_await_human`、`browser_export_skill`、`browser_replay_skill`、`page_read`、`page_extract_table`、`page_capture`、`persona_list`、`persona_create`、`persona_launch`、`persona_observe`、`persona_audit`。

> 权限隔离：设置 `MYBROWSER_MCP_ROLE=readonly` 只开放网页读写、隐藏容器运维命令；设置 `MYBROWSER_MCP_ROLE=ops` 则只开放容器运维。所有返回给 AI 的网页正文都会包上防逃逸的不可信数据标记。

下一步：[部署指南](DEPLOYMENT.zh-CN.md) | [安全与内核](SECURITY_AND_KERNEL.zh-CN.md)
