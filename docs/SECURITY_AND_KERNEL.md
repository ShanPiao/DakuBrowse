# Security & Kernel

**English** | [Chinese](SECURITY_AND_KERNEL.zh-CN.md)

DakuBrowse follows a simple security philosophy: **enforce hard boundaries in code, and be honest about what it cannot protect against.**

---

## 1. What DakuBrowse Protects

| Layer | Protection |
| --- | --- |
| **No public listener** | The node binds to `127.0.0.1` only. Remote access goes through an SSH tunnel opened by your local gateway. |
| **Short-lived credentials** | REST calls require the user-private Bearer token in `manager.json` (rotated on restart). SSE, Screencast, and PTY streams use **10-second single-use tickets**. |
| **Strict origin check** | Only origins listed in `MYBROWSER_ALLOWED_ORIGINS` may call the node from a browser. |
| **Agent guardrails** | Domain allowlists/denylists, cross-origin POST blocking, upload/download gates, and automatic human handoff (`requireHumanFor`). |
| **Prompt-injection defense** | Hidden DOM decoys are stripped before reading, and page text is wrapped in dynamic untrusted-data markers that page content cannot close. |
| **Secret redaction** | Common tokens, API keys, and private keys are redacted before evidence is returned or logged. |
| **OOM & slot protection** | Concurrent instances and free memory are enforced before launch (`429` + `Retry-After`), with idle reaping as a safety net. |
| **Signed custom bundles** | Custom Chromium runtimes require valid Ed25519 signatures and full SHA-256 file verification before activation. |

## 2. What It Does Not Protect Against

- **Local host compromise:** A local administrator or any process running under your user account can still read profiles and node state.
- **Misleading page content:** Untrusted-data framing tells an AI assistant to treat webpage text as data rather than instructions—it does not verify whether a webpage is truthful.
- **Anonymity guarantees:** DakuBrowse is a transparent, self-hosted execution node, not an anonymity service. Use it only where you have permission.
- **Manual port exposure:** The node never exposes raw remote debugging ports. Do not place a reverse proxy in front of it to expose them.

---

## 3. Node Capabilities (`/v1/node/metrics`)

`GET /v1/node/metrics` includes a cached `capabilities` object (refreshed every 60 seconds and immediately after bundle activation):

```json
{
  "engine": "mb-0002",
  "netns": true,
  "docker": false,
  "geoip": true,
  "transparentProxy": false
}
```

- `engine`: `standard` for Playwright Chromium, or `mb-0002` when a signed custom runtime is active.
- `netns`: Linux network namespace isolation is available.
- `docker`: Optional container registry initialized.
- `geoip`: GeoIP timezone/locale alignment is enabled.
- `transparentProxy`: A validated `MYBROWSER_NETNS_TRANSPARENT_PROXY` (`host:port` only; shell syntax is rejected) is configured.

---

## 4. Optional Custom Chromium Kernel (MB-0001 / MB-0002)

**You do not need a custom kernel for everyday use.** Page reading, table extraction, evidence snapshots, Persona checkpoints, human handoff, and zero-token replay all work out of the box with standard Playwright Chromium.

For self-hosted Linux deployments that need source-level environment consistency:
- `MB-0001` tags the custom Linux build identity.
- `MB-0002` adds minimal source-level consistency hooks.

### Building on Linux

Check out Chromium and `depot_tools` at the revision pinned in `kernel/manifests/chromium.json`, then run:

```bash
export MYBROWSER_CHROMIUM_SRC=/path/to/chromium/src
export MYBROWSER_DEPOT_TOOLS=/path/to/depot_tools
export MYBROWSER_RELEASE_JOBS=6

bash kernel/scripts/release_build.sh
```

The build outputs `out/MyBrowserRelease/chrome`.

### Offline Signing & Installation

After `npm run sdk:build`, use the bundle CLI (`manifest` → `sign` → `install` → `activate`):

```bash
node packages/typescript-sdk/dist/bundle-cli.js --help
```

Environment variables: `MYBROWSER_BUNDLE_KEY`, `MYBROWSER_BUNDLE_PURPOSE` (`development` or `release`, must match across signing and installation), and `MYBROWSER_BUNDLE_ROOT`.

> **Key hygiene:** Always keep your signing private key offline and outside Git. Only the public key goes on your VPS for `vps-bootstrap.sh --bundle-url ... --pubkey ...`.

Next: [Features & API](FEATURES_AND_API.md) | [Deployment](DEPLOYMENT.md)
