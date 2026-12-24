# Browser scheduling and assistant connections in v6.3.0

To schedule browser prompts, bind an existing chat in the extension. A profile can bind up to eight tabs. Up to three scheduled dispatches can run at once. ChatGPT and Your Dot share an origin, so the scheduler spaces their attempts by 1.2 seconds. [See the five-chat example](ENGINEERING-BLOG.md) or [inspect the selection logic](../task-pool.js).

For local tools, install the Windows Bridge separately and [verify a read from each client](../bridge/README.md#workspace-read-check). Browser site access alone grants no desktop access.

## Connection options

Agent Continue keeps **OpenAI Official Managed Tunnel** as the zero-CF, zero-URL default for **single-org ChatGPT / Your Dot** (`sk-admin-...`) while requiring **Node.js >= 22.13.0** on Windows Bridge and combining:
1. An opt-in **Public HTTPS MCP + OAuth 2.1 (`PKCE S256`) Hub** in `connect.html` & `/ui` defaulting to **`tailscale-funnel`** (Zero Cloudflare, Zero API Key, permanent `https://<pc>.ts.net/mcp` across multi-account ChatGPT `Server URL + OAuth`, Gemini, and Claude), plus **[1-Click Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay)** (`cloudflare-worker`, supporting MCP `2026-07-28` `server/discover` + `Mcp-Method`/`Mcp-Name` headers), **Zero-Account Quick Tunnel**, and **Standby Auto-Failover**.
2. **Runtime Optional-Host Browser Scheduler & Hardened Consent Adapters** in the extension for existing **Google Gemini** (`https://gemini.google.com/app/...`, paired Deny+Allow controls inside `<remy-confirmation-card*>` & `.gem-banner-container`) and **Anthropic Claude** (`https://claude.ai/chat/...`) alongside `https://chatgpt.com/*` — while keeping install-time `host_permissions` strictly `["https://chatgpt.com/*"]` and Dot takeover delegation strictly isolated to `chatgpt.com/dots/*`.
3. **Programmatic Host Scope Matrix (`HOST_SUPPORT_MATRIX`), Universal `taskId` Re-Queryability & Reversible `create_only` Delivery** (`config.js`, `bridge/mcp-security.mjs`, `native/desktop-commander/windows-full-mcp.mjs`, `bridge/streamable-http-server.mjs`, [`FORGE-INTERFACE.md`](FORGE-INTERFACE.md)).

---

## Compatibility Matrix (`HOST_SUPPORT_MATRIX`)

The table below reflects the exact runtime boundaries exported by `HOST_SUPPORT_MATRIX` and `getHostSupportScope(kind)` in [`config.js`](../config.js):

| Host Kind (`kind`) | `scheduledSend` | `autoAllow` | `takeoverDelegation` | `decisionPolicy` | `decisionPolicyDomUnblock` | `optionalHostPermission` | `mcpTransport` | `taskIdCorrelation` | Where to Connect & Honest Scope |
| :--- | :---: | :---: | :---: | :--- | :---: | :---: | :--- | :---: | :--- |
| **ChatGPT (`chatgpt`)** | `true` | `true` | `false` | `'supported'` | `false` | `false` (`https://chatgpt.com/*` install-time) | `openai-official-tunnel-or-public-https-oauth` | `true` | `connect.html` -> Step 2 (API Key) -> Step 3 **ChatGPT / Dot** tab (or Developer Mode OAuth HTTPS for personal accounts). Ordinary `/c/...` conversations never auto-delegate takeover (`oauth-popup` pauses safely); `decisionPolicy` schema is supported while `decisionPolicyDomUnblock` targets `/dots/*` only. |
| **Your Dot (`dot`)** | `true` | `true` | `true` | `'supported'` | `true` | `false` (`https://chatgpt.com/*` install-time) | `openai-official-tunnel-or-public-https-oauth` | `true` | `connect.html` -> Step 2 -> Step 3 **ChatGPT / Dot** tab. Zero public URL needed with OpenAI Official Tunnel. **Only** host with `takeoverDelegation: true` (strictly scoped to `/dots/*`) and full live Layer-3 Auto-Unblock (`decisionPolicy` + `decisionPolicyDomUnblock: true` + 1-shot guard + closed-loop recovery verification). |
| **Google Gemini (`gemini`)** | `true` | `true` | `false` | `'unverified-manual-only'` | `false` | `true` (`https://gemini.google.com/*`) | `public-https-oauth21-pkce` | `true` | Gemini -> **Connectors -> + Custom -> Connect to an MCP server** & Popup / Connect Hub **Grant Gemini access**. Enables scheduling on open `/app/<id>` chats and Layer-2 `<remy-confirmation-card-v2>` MCP tool confirmations (pauses on Account Linking / OAuth). Layer-3 structured `decisionPolicy` cards remain **unverified-manual-only**. |
| **Anthropic Claude (`claude`)** | `true` | `true` | `false` | `'unverified-manual-only'` | `false` | `true` (`https://claude.ai/*`) | `public-https-oauth21-pkce` | `true` | Claude -> **Settings -> Connectors -> Add custom connector** (pre-allowlists `https://claude.ai/api/mcp/auth_callback`) & Popup / Connect Hub **Grant Claude access**. Schedules open `/chat/<id>` conversations and auto-allows routine Layer-2 tool confirmations (`Allow for this chat` / `Allow once` / `Always allow`; pauses on OAuth / SSO). Layer-3 `decisionPolicy` remains **unverified-manual-only**. |
| **CLI / API / External Orchestrators (`cli-mcp`)** | `false` | `false` | `false` | `'not-applicable'` | `false` | `false` | `loopback-or-public-https-bearer` | `true` | Official CLIs, API clients, Forge, or `mcpServers` HTTP configs (`http://127.0.0.1:39140/mcp`..`39150/mcp` or `https://.../mcp` + `Authorization: Bearer <token>` revealed in memory via `connect.html`). **Honest disclosure:** Consumer web chats for **DeepSeek · Kimi · GLM (Z.ai) · MiniMax** do not uniformly expose custom remote MCP dialogs or verified custom DOM hooks in this release; connect them via CLI/API/MCP hosts instead. |
| **Linux / GPU Nodes (via Windows Bridge)** | — | — | — | — | — | `ssh_exec` / `research_ssh` (`-J` jump fallback) | `true` | Agents on ChatGPT, Gemini, Claude, or `cli-mcp` reach private Linux/GPU hosts (`bastion-node` -> `gpu-node-1`) over local `~/.ssh/config` without exposing SSH to the internet. Retries `fallbackJumpHosts` only on SSH transport failure (`exitCode === 255 \|\| timedOut`). |

> [!NOTE]
> **Runtime Optional-Host Scheduler Scope (`v5.13.0` baseline + v6 updates):** Install-time `host_permissions` remains strictly `["https://chatgpt.com/*"]` across all builds (`manifest.json`, `--windows-release`, `--windows-preview`, `--firefox`, `--cws-pure`). `https://gemini.google.com/*`, `https://claude.ai/*`, and loopback `http://127.0.0.1:39140/*`..`39150/*` live strictly in `optional_host_permissions`, granted only upon explicit user click and enforced fail-closed across scheduler probing, tab discovery, and content-script registration (`ac-optional-sites`). Loopback Bridge probes use Chromium `host_permissions`-compatible `POST /ext/*` (with gated privileged-`GET` backwards compatibility for `v5.11.1`), while bounded batch pairing (up to 16 browsers, 32 retained extension tokens), `/ui` 9-browser fleet visibility, 13-channel `desktop_browser_open`, opt-in local/LAN MCP federation (`upstream-mcps.json` via `bridge/upstream-mcp-federation.mjs`), and Windows Background CUA v2 unify Chrome, Edge, and Firefox workflows. Windows Bridge requires **Node.js >= 22.13.0** (enforced fail-closed). For full v6 Supervisor, unified 24h auto-update, and rollback behavior, see the root [`README.md`](../README.md) and [`bridge/README.md`](../bridge/README.md).

---

## Universal `taskId` Re-Queryability & Reversible `create_only` Delivery (`v5.13.0`)

Long-running multi-host workflows and external orchestrators (see [`docs/FORGE-INTERFACE.md`](FORGE-INTERFACE.md)) require two guarantees when a client or tunnel disconnects mid-flight:

1. **Non-Blind `taskId` Correlation & Re-Queryability:**
   - All **26 Windows Bridge MCP tools** accept an optional `taskId` matching `^[A-Za-z0-9._:-]{1,128}$` (extension scheduler `config.taskId` & schema 7 `activity-export.js` use the compatible 1–64 subset `^[A-Za-z0-9._:-]{1,64}$`).
   - Both OpenAI Tunnel `stdio` (`windows-full-mcp.mjs`) and Streamable HTTP (`streamable-http-server.mjs`) append `taskId`, optional `idempotencyKey`, `artifactSha256`, and `routeUsed` to the 4 MiB atomic rotating `audit.jsonl` / `audit.previous.jsonl` ledger **only when provided** (preserving strict 6-key `readReceipt()` compatibility for unpaired `read_file` checks).
   - On any unknown or timed-out outcome, **never blind-replay mutating commands or writes**. Query the original `taskId` first via:
     - MCP tool (`fullAccess: true` only): `windows_status({ taskId: "<id>", includeTaskReceipts: true })`
     - Extension loopback API (also works in `fullAccess: false` scoped mode): `GET /ext/logs?taskId=<id>`
     - Local Operator API (also works in `fullAccess: false` scoped mode): `GET /api/logs?taskId=<id>`
     - Bridge CLI: `node bridge/windows-bridge-cli.mjs task-status --task-id <id>`
2. **Reversible `write_file(mode: 'create_only')` Delivery:**
   - Scoped `workspaceReadOnly: true` installations block `write_file` completely before reaching disk.
   - In scoped read-write workspaces, `write_file({ path, content, mode: 'create_only', idempotencyKey, taskId })` rejects duplicate `idempotencyKey` receipts (`EEXIST_IDEMPOTENT`) and opens the target atomically with exclusive `wx` (`EEXIST` fails closed if any file or symlink exists), returning `sha256`.
   - `scripts/hosted-reversible-delivery-acceptance.mjs` pairs `create_only` with independent SHA-256 readback (`verifyIndependentReadback`) and hash-guarded cleanup (`revertReversibleDelivery`), refusing deletion (`user_modified_artifact_preserved`) whenever an operator or IDE edited the file.

---

## Public HTTPS Providers Compared (Zero-Cloudflare Options First)

Public exposure is **disabled by default** — fresh installs stay on loopback (`127.0.0.1:39140`) + OpenAI's official private tunnel until you explicitly turn Public HTTPS MCP on.

| Provider | URL Stability | Cloudflare Account? | Setup Requirements | Honest Tradeoff |
| :--- | --- | :---: | --- | --- |
| **`tailscale-funnel`** *(Zero-CF Permanent Default)* | **Permanent** (`https://<node>.ts.net/mcp`) | **❌ Zero CF** | Tailscale installed & signed in once | Zero Cloudflare quota or API key; native Tailscale Windows Service Ingress for ChatGPT OAuth, Gemini & Claude. If your tailnet hasn't enabled Funnel yet, `connect.html` extracts the official `https://login.tailscale.com/f/funnel...` approval link directly. |
| **`cloudflare-worker`** *(1-Click Self-Hosted Cloud URL)* | **Permanent** (`https://<worker>.workers.dev/mcp`, [1-Click Deploy](https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay)) | Free `$0` tier | Worker URL + `RELAY_SECRET` (>= 32 chars) | Zero domain purchase; forwards MCP `2026-07-28` (`Mcp-Method`/`Mcp-Name`) and OAuth paths; isolates `/ui`, `/api/*`, `/ext/*` with `403`. Subject to CF Free daily caps (`100k` Workers req / `100k` DO req / `13k` GB-s/day). |
| **`cloudflare-quick`** *(Zero-Account 1-Min Trial)* | Ephemeral (`*.trycloudflare.com`) | **❌ Zero Account** | Zero account, zero token (`cloudflared v2026.12.0` auto-verified) | **URL changes on every restart.** Great for 1-minute testing or automatic failover; not permanent across reboots. |
| **`cloudflare-named`** | **Permanent** custom HTTPS domain | Required + Domain | Cloudflare Tunnel token + DNS hostname (`mcp.yourdomain.com`) | Token protected via `0o600` + Windows `icacls` ACL and passed via `TUNNEL_TOKEN` env only. |

### Standby Auto-Failover & Why Vercel Is Not Used

- **Standby Auto-Failover (`backupProvider: "cloudflare-quick"`):** When `cloudflare-worker` hits a Cloudflare Free quota/rate limit (`HTTP 429`) or `>= 3` consecutive disconnects (or `cloudflare-named` crash-loops), the bridge automatically spins up an ephemeral `trycloudflare.com` tunnel (`state: "running"`, `activeFailover: true`) and stands it back down cleanly once the primary recovers.
- **Dual-Active Zero-Quota Permanent Backups (`tailscale-funnel` / `cloudflare-named`):** Run a zero-Workers-quota permanent HTTPS backup alongside `cloudflare-worker`. `resolvePublicOrigin(req)` validates incoming `Host` / `X-Forwarded-Host` against active primary & backup origins (while rejecting forged hosts) so OAuth 2.1 metadata (`issuer`, `resource`) works on whichever active endpoint receives the request.
- **Why Vercel Is Not Used as a Relay Tunnel:** Vercel Serverless Functions enforce strict execution-duration timeouts and route incoming HTTP requests statelessly across ephemeral isolates rather than pinning a persistent inbound outbound-reverse WebSocket bridge (`bridge <-> edge`) with Stateful Hibernation — making Vercel unsuitable for stateful Streamable HTTP MCP sessions and long-running SSE/PowerShell/SSH calls. Zero-quota `tailscale-funnel`, `cloudflare-named`, and built-in `cloudflare-quick` auto-failover bypass Cloudflare Workers request/DO duration limits cleanly.

---

## Custom OAuth Redirect Allowlist (`allowed-redirect-hosts.json`)

By default, `POST /oauth/register` only accepts:
- Loopback HTTP (`http://127.0.0.1`, `http://localhost`, `http://[::1]`)
- HTTPS redirects for **ChatGPT** (`chatgpt.com`, `chat.openai.com`, `*.openai.com`, `*.chatgpt.com`), **Google Gemini** (`gemini.google.com`, `vertexaisearch.cloud.google.com`, `oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com`, `oauth-redirect-test.googleusercontent.com`), and **Anthropic Claude** (`claude.ai`, `claude.com`, `*.anthropic.com`, `*.claude.ai`, `*.claude.com`).

Wildcard domains for third-party web chats are intentionally **not** enabled globally. If an enterprise gateway or self-hosted MCP host needs OAuth DCR with its own redirect hostname, add it locally to:

```text
%LOCALAPPDATA%\AgentContinueBridge\allowed-redirect-hosts.json
```

Example:

```json
[
  "mcp-gateway.internal.example.com"
]
```

Rejected redirect registration attempts record a sanitized `oauth_redirect` audit entry.

---

## OpenAI Official Approval Truth, Unified 24h Auto-Update & Background CUA v2

### OpenAI / ChatGPT Official Approval Truth

- **Explicit read-only `annotations` beat omitting `annotations`:** Under both the MCP specification and OpenAI's official connector documentation, omitting `annotations` defaults every tool to write/destructive/open-world (`readOnlyHint: false, destructiveHint: true, openWorldHint: true`), increasing approval cards. Authorized full-access installations therefore keep default `toolApprovalMode: 'auto'`, emitting explicit `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }` on all 26 tools (restricted/read-only workspaces and corrupt policies fail closed to `'strict'`).
- **One-time ChatGPT / Your Dot UI setting:** Open ChatGPT **`Settings → Plugins / Connectors → Permissions → Allow all actions`** and enable it at **both** the **global** workspace setting and the **individual connector** entry. **Honest account disclosure:** personal **Plus / Pro** accounts generally allow persistent *Always allow* / *Allow all actions*, whereas **Business / Enterprise / Edu** workspaces may restrict persistent auto-approval via admin policy.
- **On-device guardrails remain enforced:** Pre-install consent and `Allow all actions` never disable local `bridge/mcp-security.mjs` protections (blocking `.ssh` private keys, browser `Cookies`/`Login Data`, `.aws/credentials`, Bridge secrets, and `bridge-policy.json` / `bridge-config.json` / `extension-update-target.json` / `extension-update-state.json` / `auto-update-control.json` / `auto-update-state.json`), the physical System Tray / `/ui` **Kill Switch** (`423 bridge_paused`), or extension scheduler human-only holds (CAPTCHA, password/2FA, OAuth/sign-in, payment, binding legal consent, and other-account submission).

### Google Gemini Custom MCP Approval Behavior

Unlike OpenAI's persistent **`Allow all actions`** toggle, Google Gemini handles custom MCP tool approvals differently depending on surface:

- **Consumer Web UI (`gemini.google.com`):** Tool confirmation dialogs present **`Don't allow`**, **`Allow once`**, and **`Always allow`**. **Honest caveat:** there is a widely reported persistence issue where selecting *Always allow* behaves like *Allow once* or reverts across page reloads and new chat sessions (and clicking *Always allow* on a prompt can reset the global connector setting back to asking). Unlinking and re-adding the connector may temporarily help, while write actions may still prompt by design.
- **Gemini Enterprise / Google Cloud Console:** Explicit `annotations.readOnlyHint: true` lets read-only tools run with reduced/bypassed approval friction. Write or mutating actions (`readOnlyHint: false` or omitted) require confirmation by default and must be explicitly enabled/governed by administrators under **Cloud Console → Gemini Enterprise → Data stores**.
- **Gemini CLI (`~/.gemini/policies/*.toml`):** Uses a local TOML policy engine returning `allow`, `deny`, or `ask_user` ordered by `priority`, matching `mcpName` or `toolName` FQNs (`mcp_{serverName}_{toolName}`). Avoid underscores (`_`) in custom MCP server names so policy wildcards match reliably.

### Unified 24h Auto-Update & `openai/tunnel-client` Drift

- **Bridge auto-update is ON by default:** The v6 supervisor checks GitHub Releases 5 minutes after readiness and every 24 hours thereafter. Set `AC_BRIDGE_AUTO_UPDATE=0` before launching the supervisor as an **opt-out** flag, or write `auto-update-control.json` (`disabled: true`) to disable updates at runtime.
- **Extension 24h checks & single-reload unpacked apply:** Paired extensions query `POST /ext/update-status` on startup and every 24 hours (`chrome.alarms`) without adding GitHub host permissions to `--cws-pure`. **Chrome Web Store** installs (`manifest.json` includes `update_url`) update natively through the Store (unpacked disk apply is suppressed). **Unpacked installs** can register their permanent folder once via local-operator `POST /api/extension-dir` (persisted in protected `extension-update-target.json`), then apply verified GitHub Release updates via `POST /ext/extension-update/apply` (strict upgrade `targetVersion > installedVersion`, exact flavor + manifest `key` match, backup/rollback, single reload deferred if a send is active).
- **`openai/tunnel-client` version drift:** `openai/tunnel-client` intentionally has **no built-in self-update**; the Bridge caches and reports `officialProfile.tunnelClient` (`installed`, `version`, `pinnedVersion`, `outdated`) via `/api/status` and `/ext/update-status`.

### Windows Background CUA v2 (Additive to the 26-Tool Surface)

- **`desktop_ui_tree`:** Adds `format: 'axtree'` (compact Markdown-like tree alongside `'tree'` and `'skyshot'`), bounded LRU snapshot cache minting stable `elementToken` handles (`s<ver>:e<idx>`) across all three formats (with `[REDACTED_PASSWORD]` redaction), `diffFromSnapshot` / `includeDiff` incremental diffs, and `includeScreenshot: false` default (`CopyFromScreen` captures visible screen pixels, not occluded background buffers).
- **`desktop_mouse`, `desktop_mouse.batch` & `desktop_keyboard`:** Support `deliveryMode: 'background' | 'auto' | 'foreground'`, top-level `hwnd`, and `target.elementToken` (`uia_token_stale` on stale/mismatched tokens). `'background'` strictly forbids `SendInput` and `SetForegroundWindow`, attempting scoped UIA patterns first and falling back to child-window `PostMessageW`. **Honest limits:** `PostMessageW` returns `deliveryCertainty: "queued_post_message"` (enqueued, not guaranteed processed by the target app), and `hotkey` (keyboard & batch) and `drag` (mouse) are unsupported in `'background'` mode (`errorCode: "background_delivery_unsupported"`).
- **`desktop_focus_window` & `windows_status`:** `desktop_focus_window` adds validated Windows 11 AppX / AUMID launch (`launchApp` / `aumid` + `backgroundOnly`, noting Windows Shell may still activate newly launched windows). `windows_status({ includeDesktopReadiness: true })` probes verified local non-symlink `cua-driver.exe` read-only (`--version`, `DO_NOT_TRACK=1`, zero network/auto-install) and reads `telemetryDisabled` strictly from `~/.cua-driver/config.json` (`null` when missing/unreadable).

---

## Security & Privacy Guardrails

- **Strict Control-Plane Isolation:** Any request carrying proxy headers (`Cf-Connecting-Ip`, `Cf-Ray`, `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `Forwarded`, `X-Real-Ip`, `True-Client-Ip`, `Tailscale-User-Login`, `X-Agent-Continue-Relay`) or a non-loopback `Host` header receives **HTTP `403`** on `/ui`, `/api/*`, and `/ext/*` (including preflight `OPTIONS`). `bridge/worker-relay-client.mjs` also strips incoming local tokens and forces proxy/`Host`/`X-Agent-Continue-Relay: 1` headers on every forwarded request, and the Cloudflare Worker edge rejects non-allowlisted paths with `403` before waking the Durable Object. Only `/mcp`, `/oauth/*`, `/.well-known/*`, `/healthz`, and `/readyz` are reachable over a public tunnel.
- **RFC 9207 `iss` + OAuth 2.1 `PKCE S256`:** Metadata advertises `authorization_response_iss_parameter_supported: true` and `client_secret_basic` + `client_secret_post`; token lookup tables use null-prototype maps with `Object.hasOwn` checks; invalid Operator PIN submissions lock out (`429`) after 10 failures in 10 minutes.
- **Memory-Only Secret Reveal:** `POST /ext/reveal-secrets` returns `Cache-Control: no-store`, logs an audit entry, and keeps Operator PIN, `RELAY_SECRET`, and Bearer snippets solely in extension memory (never written to `chrome.storage`).
- **Protected Bridge Artifacts:** `worker-relay-secret.txt`, `cloudflared-token.txt`, `local-control-token.txt`, `extension-tokens.json`, `extension-pairing.json`, `bridge-policy.json`, `bridge-config.json`, `extension-update-target.json`, `extension-update-state.json`, `auto-update-control.json`, `auto-update-state.json` (plus `.tmp.*` variants), `audit.jsonl`, `audit.previous.jsonl`, and `secrets/` are blocked from MCP file/shell reads by `bridge/mcp-security.mjs`, and `RELAY_SECRET` / `AC_RELAY_SECRET` / `CLOUDFLARED_TOKEN` are stripped from spawned child shells.
- **Fail-Closed Revoke:** Clicking **Revoke All Access** (or calling `/ext/revoke` / `/api/revoke-all`) revokes all extension/OAuth tokens, rotates the static Bearer token, pauses remote tool calls, disables the public HTTPS endpoint, and deletes both `cloudflared-token.txt` and `worker-relay-secret.txt`.
