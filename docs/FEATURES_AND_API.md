# Features & API

**English** | [Chinese](FEATURES_AND_API.zh-CN.md)

DakuBrowse exposes the same capabilities across **Python, TypeScript, HTTP, and MCP**. Below is a practical guide to each feature and what it returns.

---

## 1. Research Capture: Clean Text, Tables, and Evidence

### Read a Clean Page (`pageRead` / `page_read`)
Strips ads, navigation clutter, hidden prompt-injection decoys, and common secrets, returning clean Markdown ready for an LLM:

```ts
const article = await client.pageRead(instance.id, { maxChars: 32_000, includeLinks: true });
console.log(article.title, article.markdown, article.truncated, article.redactedCount);
```

```python
# Python forwards option keys directly to the HTTP API, so use camelCase (maxChars, includeLinks)
article = client.page_read(instance_id, {"maxChars": 32000, "includeLinks": True})
print(article["title"], article["markdown"], article["truncated"])
```

Returns `url`, `title`, `markdown`, `textLength`, `truncated`, `links`, and an optional `redactedCount`.

### Extract Tables (`pageExtractTable` / `page_extract_table`)
Turns HTML `<table>` and ARIA grid elements into structured JSON rows (pass `selector` to target a specific section):

```ts
const result = await client.pageExtractTable(instance.id, { maxTables: 5, maxRows: 200 });
```

```python
result = client.page_extract_table(instance_id, {"maxTables": 5, "maxRows": 200})
```

Each table contains `headers`, `rows`, `rowCount`, and `truncated`.

### Save an Evidence Snapshot (`pageCapture` / `page_capture`)
Captures clean Markdown, a PNG screenshot, and a deterministic SHA-256 `contentHash` so every research claim stays traceable:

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

Returns `snapshotId`, `url`, `title`, `capturedAt`, `contentHash`, `markdown`, `selection`, and optional `screenshot` (base64 PNG).

---

## 2. Policy Firewall: Keep Agents Inside Guardrails

Attach a `policy` when launching an instance. Even if a malicious webpage tries to trick an AI agent into navigating off-site or exfiltrating data, the browser context enforces your rules directly:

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

| Field | What it does |
| --- | --- |
| `allowedDomains` | Domain allowlist (`*.example.com` matches subdomains). |
| `blockedDomains` | Domain denylist (always takes precedence over allowlist). |
| `blockCrossOriginPost` | Blocks cross-origin POST, PUT, PATCH, and DELETE requests. |
| `allowFileUpload` | Blocks file uploads unless explicitly set to `true`. |
| `allowDownloads` | Blocks file downloads unless explicitly set to `true`. |
| `requireHumanFor` | Pauses and requests human takeover on `password_input`, `file_upload`, or `sensitive_submit`. |

Blocked navigations fail closed with `403 POLICY_BLOCKED` (or trigger a human handoff).

---

## 3. Personas & Checkpoints (VM-Style Snapshots)

A **Persona** is an isolated browser identity with its own cookies, storage, locale, timezone, and proxy. Once signed in, you can snapshot its clean state, restore it anytime, or clone it for parallel runs:

```ts
const personas = await client.personas();
const persona = personas[0];

// 1. Create a checkpoint (Persona must be stopped)
const checkpoint = await client.createCheckpoint(persona.id, "after-login");

// 2. Roll back to that clean state later
await client.restoreCheckpoint(persona.id, checkpoint.ckptId);

// 3. Clone into a fresh Persona (preserveFingerprint keeps device identity consistent)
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

| Python | TypeScript | Action |
| --- | --- | --- |
| `create_checkpoint(persona_id, label)` | `createCheckpoint(id, label)` | Creates a compressed snapshot (`ckptId`, `sha256`). |
| `list_checkpoints(persona_id)` | `listCheckpoints(id)` | Lists saved checkpoints. |
| `restore_checkpoint(persona_id, ckpt_id)` | `restoreCheckpoint(id, ckptId)` | Atomically restores the Persona state. |
| `clone_checkpoint(...)` | `cloneCheckpoint(...)` | Forks a new Persona from a checkpoint. |
| `delete_checkpoint(...)` | `deleteCheckpoint(...)` | Deletes a checkpoint. |

---

## 4. Human Takeover (Handoff): Pause for 2FA or Captchas

When automation hits a login wall, 2FA prompt, or captcha, request a handoff. A banner pops up in the Web Console so you can step in, complete the action on the live canvas, and hand control back:

```ts
const handoff = await client.requestHandoff(instance.id, {
  reason: "Please complete the sign-in form",
  timeoutMs: 300_000
});

// After finishing in the console, resume automation:
await client.resolveHandoff(instance.id, handoff.handoffId, "resume", "signed in");
```

```python
handoff = client.request_handoff(instance_id, "Please complete the sign-in form")
client.resolve_handoff(instance_id, handoff["handoffId"], "resume", "signed in")
```

> While a handoff is pending, agent writes (`navigate`, `act`, `cdp-endpoint`) return `423 HUMAN_HANDOFF_ACTIVE`, while your live Screencast stays open and the idle reaper will not terminate the instance.

---

## 5. Zero-Token Skill Replay

Export a successful task's actions (by `externalTaskId`) into a reusable skill and replay it deterministically without spending LLM tokens:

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

- **Safe by default:** Passwords are skipped; ordinary inputs become `{{input_1}}` variables; sensitive URL query parameters become `{{token}}`.
- **Graceful recovery:** Every step still respects `BrowserPolicy` and handoffs. If a selector breaks, replay stops cleanly and returns `ok: false`, `failedAtStep`, sanitized `distilledState`, and a PNG screenshot so an AI agent can repair it.

---

## 6. REST Endpoint Reference

All endpoints listen on `127.0.0.1` only and require `Authorization: Bearer <token>`.

| Method & Path | Purpose |
| --- | --- |
| `GET /v1/health` | Health check and PID |
| `GET /v1/node/metrics` | Slot capacity, free memory, and cached `capabilities` |
| `POST /v1/instances` | Launch a browser instance |
| `POST /v1/instances/:id/navigate` | Navigate the active tab to a URL |
| `GET /v1/instances/:id/tabs` | List tabs with `tabId`, URL, title and active flag |
| `POST /v1/instances/:id/tabs` | Open a new tab (optional `url`) and activate it |
| `POST /v1/instances/:id/tabs/:tabId/activate` | Activate a tab and rebind live screencast |
| `DELETE /v1/instances/:id/tabs/:tabId` | Close a tab; reset the last tab to `about:blank` |
| `POST /v1/instances/:id/nav` | `back`, `forward` or `reload` the active tab |
| `POST /v1/instances/:id/act` | Click, type, scroll, or press a key |
| `POST /v1/instances/:id/page/read` | Read page as clean Markdown |
| `POST /v1/instances/:id/page/extract-table` | Extract tables |
| `POST /v1/instances/:id/page/capture` | Save evidence snapshot (hash + screenshot) |
| `POST /v1/instances/:id/handoff` | Request human takeover |
| `GET /v1/instances/:id/handoff` | Check current handoff status |
| `POST /v1/instances/:id/handoff/:handoffId/resolve` | Resume or abort handoff |
| `POST /v1/flight/export-skill` | Export a replay skill from Flight Recorder |
| `POST /v1/instances/:id/replay` | Replay a skill with zero LLM tokens |
| `GET /v1/personas` | List Personas |
| `POST /v1/personas/:id/checkpoints` | Create a Persona checkpoint |
| `POST /v1/personas/:id/checkpoints/:ckptId/restore` | Restore a Persona checkpoint |

Tab create, activate and close actions are pushed on the existing `/v1/events` SSE stream as `tabs_updated` events containing `instanceId`, `tabs` and `activeTabId`.

---

## 7. AI Assistant Integration (MCP)

Run `node packages/mcp-server/dist/index.js` (stdio by default, or `--sse` for SSE) to expose DakuBrowse to Codex, Claude, or any MCP client.

Common tools: `browser_launch`, `browser_navigate`, `browser_observe`, `browser_act`, `browser_await_human`, `browser_export_skill`, `browser_replay_skill`, `page_read`, `page_extract_table`, `page_capture`, `persona_list`, `persona_create`, `persona_launch`, `persona_observe`, `persona_audit`.

> Role separation: set `MYBROWSER_MCP_ROLE=readonly` to hide container ops, or `MYBROWSER_MCP_ROLE=ops` to expose only container ops. All returned page text is wrapped in dynamic untrusted-data framing.

Next: [Deployment](DEPLOYMENT.md) | [Security & Kernel](SECURITY_AND_KERNEL.md)
