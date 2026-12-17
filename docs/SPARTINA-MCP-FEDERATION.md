# Spartina MCP Federation & Control-Plane Blueprint (`v5.12.2` -> `v5.13.0`)

This blueprint defines the multi-plane deployment and federation architecture for **Agent Continue (`v5.12.2`)** and its **`v5.13.0`** roadmap: keeping the stateful local Windows Bridge cleanly isolated from stateless serverless MCP adapters, mounting a branded git-push relay domain (`bridge.<your-domain>` / `bridge.spartina.tech`), federating opt-in local/LAN upstream MCP nodes under one security boundary, and evolving Windows Computer Use (`CUA`) ergonomics without relaxing fail-closed guarantees.

> [!IMPORTANT]
> **Public-Safety & Sanitization Rule:** Never commit private RFC 1918 LAN addresses, private SSH host aliases, internal filesystem paths, API keys, bearer/OAuth tokens, `RELAY_SECRET` values, or operator-local `upstream-mcps.json` manifests to Git. Documentation and tests must use abstract role names (`internal LAN video/TTS MCP`, `GPU workstation`, `bastion-node`, `gpu-node-1`) and placeholder hostnames (`bridge.<your-domain>`, `bridge.spartina.tech`).

---

## 1. Control-Plane Separation (Local Windows Bridge vs. Stateless Serverless/Vercel MCPs)

Agent Continue deliberately separates **local/LAN execution control** from **cloud-to-cloud stateless SaaS MCP adapters** (such as hosted email, CRM, calendar, or web-API connectors running on Vercel Serverless Functions).

```text
+-----------------------------------------------------------------------+
| Cloud AI Hosts (ChatGPT / Your Dot, Google Gemini, Anthropic Claude)  |
+-------------------+-----------------------------------+---------------+
                    |                                   |
   [Stateless SaaS MCP Plane]             [Stateful Local / LAN Control Plane]
   e.g., Vercel Functions                 OpenAI Managed Tunnel / Tailscale Funnel
   (email, CRM, cloud APIs)               or Custom Worker Relay (bridge.spartina.tech)
                    |                                   |
                    v                                   v
      Public Cloud SaaS APIs            Windows Bridge (127.0.0.1:39140..39150)
      - ~30s serverless timeout         - Outbound WSS reverse tunnel (CF Durable Objects)
      - Ephemeral isolates              - OAuth 2.1 (PKCE S256) + HTTP 423 Kill Switch
      - Independent SaaS billing        - 26 native tools (18 Core + 8 CU) + taskId audit
                                          |
                                          +--> SSH (-J bastion-node -> gpu-node-1)
                                          +--> Opt-in LAN MCPs (v5.13.0: GPU / video/TTS)
```

### Architectural Comparison

| Dimension | Stateless Cloud/Vercel MCPs | Local Windows Bridge + Cloudflare DO Relay |
| :--- | :--- | :--- |
| **Execution Locality** | Cloud-to-cloud HTTP handlers against public SaaS APIs | NAT'd Windows workstation behind campus/corporate firewalls or split-tunnel VPNs |
| **Connection & Session Model** | Stateless per-request routing across ephemeral serverless isolates | Long-lived outbound reverse WebSocket (`wss://<relay>/relay/connect` via `bridge/worker-relay-client.mjs`) terminated by a Cloudflare Workers Durable Object |
| **Latency & Duration Limits** | Constrained by serverless request timeouts (~30s typical ceiling) and cold-start/bundle budgets | Supports >30s PowerShell builds, multi-hop SSH (`ssh_exec` / `research_ssh`), GPU job orchestration, and interactive GUI workflows |
| **Quota & Billing Isolation** | Isolated per SaaS adapter; immune to local bridge traffic spikes | Decoupled from serverless `402`/SaaS rate limits; keeps zero-CF `tailscale-funnel` and `cloudflare-quick` standby failover ready |
| **Security & Blast Radius** | Holds cloud API credentials only; zero access to local files, Win32 desktop, or LAN | Enforces `SENSITIVE_PATH_PATTERNS`, `SENSITIVE_SHELL_PATTERNS`, `desktop-gui.lock`, HTTP `423` Kill Switch, and `403` proxy-header blocking on `/ui`, `/api/*`, `/ext/*` |

**Why they stay separate:** Folding the local Windows Bridge into a Vercel-hosted web/email/studio deployment would introduce bundle-size bloat, break long-running Streamable HTTP/SSE MCP sessions on serverless request timeouts, and couple local machine control availability to unrelated SaaS billing or quota events. Keeping the bridge decoupled ensures a billing or rate-limit fault in a serverless adapter never strands local workstation recovery, and vice versa.

---

## 2. Branded Subdomain Relay With Git-Push Hot Deploy (`bridge.<your-domain>` / `bridge.spartina.tech`)

For operators connecting multi-account ChatGPT (`Server URL + OAuth`), Google Gemini, or Anthropic Claude over public HTTPS without exposing their personal `*.workers.dev` namespace, [`Spartina-Technology/agent-continue-relay`](https://github.com/Spartina-Technology/agent-continue-relay) supports mounting a dedicated custom subdomain via **Cloudflare Workers Custom Domains** (for example, `bridge.<your-domain>` or `bridge.spartina.tech`).

### 2.1 Deployment & Decoupling Topology

1. **Dedicated Repository & Worker Binding:** Keep `agent-continue-relay` in its own Cloudflare Worker service rather than co-locating it inside your primary web app, email MCP, or studio frontend repository (`app.<your-domain>` remains cleanly decoupled).
2. **Cloudflare Workers Custom Domains:** Attach `bridge.<your-domain>` (e.g., `bridge.spartina.tech`) directly under the Worker's **Settings -> Domains & Routes -> Custom Domain** in Cloudflare DNS. Cloudflare provisions edge TLS and routes traffic straight to the Worker without extra proxy hops.
3. **Git-Push Hot Deploy (`~30s`) at `$0` Free Tier:** Connecting the repository to Cloudflare Workers Builds provides Vercel-like `git push` hot deployments (~30 seconds end-to-end) within Cloudflare's Free plan budget (`100k` Worker requests/day, `100k` Durable Object requests/day, `13k` GB-s/day).

### 2.2 Wire Compatibility & Standby Continuity (`v5.12.2`)

- **Origin Normalization:** `normalizeWorkerRelayUrl()` in [`bridge/worker-relay-client.mjs`](../bridge/worker-relay-client.mjs) accepts any valid public `https://` origin (for example `https://bridge.spartina.tech` or `https://bridge.spartina.tech/mcp`), rejects loopback/private-IP relay targets, and establishes outbound WebSocket termination at `wss://bridge.<your-domain>/relay/connect` authenticated by `RELAY_SECRET` (>= 32 chars).
- **MCP `2026-07-28` & Edge Allowlisting:** The Worker edge only forwards `/mcp`, `/oauth/*`, `/.well-known/*`, `/healthz`, and `/readyz` (returning `403` before waking the Durable Object for any other route) while preserving `server/discover` and `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` validation headers enforced by [`bridge/streamable-http-server.mjs`](../bridge/streamable-http-server.mjs).
- **Control-Plane Isolation:** Both the Worker edge and `bridge/worker-relay-client.mjs` inject proxy/relay headers (`X-Agent-Continue-Relay: 1`) so `isStrictlyLocalRequest()` rejects any remote attempt to touch `/ui`, `/api/*`, or `/ext/*` with HTTP `403`.
- **OAuth 2.1 & Failover:** `resolvePublicOrigin(req)` derives OAuth 2.1 (`PKCE S256`, RFC 9207 `iss`, RFC 8414/9728 metadata) endpoints dynamically from the validated active origin (`bridge.<your-domain>` or failover endpoint), allowing automatic `cloudflare-quick` standby failover (`HTTP 429` or `>= 3` disconnects with `120s` recovery cooldown) or dual-active zero-quota `tailscale-funnel` / `cloudflare-named` backups.

---

## 3. Opt-In Local & LAN Upstream MCP Federation (`v5.13.0` Design Contract)

In `v5.13.0`, Windows Bridge acts as an **optional, fail-closed federation gateway** so approved local processes and internal LAN services (such as an `internal LAN video/TTS MCP`, a `GPU workstation` job runner, or an internal orchestrator MCP) become reachable to ChatGPT/Your Dot, Gemini, Claude, and `cli-mcp` through **one** authenticated, audited `/mcp` control plane — with **zero** direct public internet exposure of internal nodes.

### 3.1 Operator-Local Configuration (`upstream-mcps.json`)

- **Path:** `%LOCALAPPDATA%\AgentContinueBridge\upstream-mcps.json`
- **Opt-In Default:** Absent on fresh installs; federation stays **100% disabled** (`0` federated tools advertised) unless the operator explicitly creates the file and sets `"enabled": true` on individual upstreams.
- **Git & MCP Read Protection:** `upstream-mcps.json` must never be committed to Git, packaged in release bundles, or readable by connected MCP tools. It will be added to `SENSITIVE_PATH_PATTERNS` and `SENSITIVE_SHELL_PATTERNS` in [`bridge/mcp-security.mjs`](../bridge/mcp-security.mjs) alongside `oauth-state.json`, `audit.jsonl`, and `secrets/`.

```json
{
  "version": 1,
  "upstreams": [
    {
      "id": "lan_media",
      "enabled": false,
      "description": "Internal LAN video/TTS MCP",
      "transport": "streamable-http",
      "endpoint": "http://<approved-lan-host>:8080/mcp",
      "auth": {
        "type": "bearer_env",
        "envVar": "AC_UPSTREAM_LAN_MEDIA_TOKEN"
      },
      "readOnlyTools": ["render_status", "list_voices"],
      "connectTimeoutMs": 3000,
      "requestTimeoutMs": 120000,
      "maxConcurrent": 2,
      "circuitBreaker": {
        "failureThreshold": 3,
        "cooldownMs": 30000
      }
    }
  ]
}
```

### 3.2 Strict Target URL Policy & SSRF / Redirect Blocking

1. **Static Allowlisted Destinations Only:** Target URLs are loaded solely from operator-authored `upstream-mcps.json`. MCP tool callers can **never** pass arbitrary URLs or override target endpoints dynamically.
2. **Loopback & RFC 1918 Private LAN Scope:** Outbound federation permits only explicit `http://` or `https://` Streamable HTTP MCP endpoints resolving to loopback (`127.0.0.1`, `localhost`, `[::1]`) or operator-approved **RFC 1918 private LAN** hosts. Cloud link-local metadata addresses, unspecified/multicast ranges, embedded credentials (`user:pass@`), and non-HTTP schemes are rejected fail-closed at startup and prior to socket open.
3. **Zero Redirect Pivoting (`redirect: 'error'`):** Upstream HTTP calls forbid automatic HTTP redirects (`301`/`302`/`307`/`308`) and verify resolved socket addresses against DNS-rebinding before dispatch.
4. **Zero Public Node Exposure:** Only Windows Bridge connects to internal LAN nodes over the workstation's local interface or split-tunnel VPN; internal `GPU workstation` and `internal LAN video/TTS MCP` ports remain unroutable from the public internet.

### 3.3 Deterministic Namespacing, Schema Pass-Through & Resilience

- **Collision-Free Namespacing (`<upstreamId>__<toolName>`):**
  - `upstreamId` must match `^[a-z][a-z0-9_]{1,23}$` (single underscores only; `__` reserved as the namespace separator).
  - Federated tools appear in `tools/list` and `server/discover` as `<upstreamId>__<toolName>`, guaranteeing zero collisions with Agent Continue's 26 native tools (`18 Core + 8 CU`) or across multiple upstreams.
- **JSON Schema Pass-Through & Conservative Annotations:** Upstream `inputSchema` objects pass through intact (with optional `taskId` correlation accepted and stripped or forwarded per upstream capability). Tool annotations pass through via `annotateToolDefinition()`, defaulting to mutating/non-idempotent unless both the upstream schema and operator `readOnlyTools` policy explicitly classify the tool as read-only.
- **Per-Upstream Timeouts & Circuit Breakers:**
  - Bounded `connectTimeoutMs` (fast fail on unreachable LAN nodes) and configurable `requestTimeoutMs` (supporting >30s LAN inference/render operations up to a hard bridge cap).
  - Per-upstream concurrency semaphore (`maxConcurrent`) and sliding-window circuit breaker (`closed` -> `open` -> `half-open` probe) so a sleeping or offline `GPU workstation` fails cleanly without blocking Bridge's native 26-tool loop or tripping global health checks.

### 3.4 Unified Security Gate & `audit.jsonl` Inheritance

Every federated `tools/call` executes inside the exact same fail-closed pipeline as native tools:

| Control-Plane Gate | Behavior for `<upstreamId>__<toolName>` |
| :--- | :--- |
| **OAuth 2.1 / Bearer Gate** | Requires valid OAuth 2.1 (`PKCE S256`, scope `mcp:tools`) or static Bearer authentication on `/mcp`, subject to `HOST_SUPPORT_MATRIX` host boundaries. |
| **HTTP `423` Kill Switch** | When `security.isPaused()` is true (`bridge_paused`), `/mcp` immediately returns HTTP `423` on mutating/federated calls and strips federated tools from `tools/list` / `server/discover`. |
| **Workspace / Read-Only Scope** | Disabled by default under `workspaceReadOnly: true` or diagnostic-only modes unless explicitly included in the upstream's `readOnlyTools` allowlist. |
| **Universal `taskId` Correlation** | Validates `taskId` against `TASK_ID_RE` (`^[A-Za-z0-9._:-]{1,128}$`, `1..64` for browser scheduler parity; see [`FORGE-INTERFACE.md`](FORGE-INTERFACE.md)) and propagates it downstream via `X-Agent-Continue-TaskId`. |
| **4 MiB Rotating `audit.jsonl` Ledger** | Records every federated invocation into `audit.jsonl` / `audit.previous.jsonl` (`recordAudit()`) with `tool` (`<upstreamId>__<toolName>`), `routeUsed` (`federated:<upstreamId>`), `outcome`, `durationMs`, and `taskId` — queryable non-blindly via `windows_status({ taskId, includeTaskReceipts: true })`, `GET /api/logs`, `GET /ext/logs`, and `bridge/windows-bridge-cli.mjs`. |

---

## 4. Desktop Computer Use Evolution (`v5.13.0` Roadmap — Windows CUA Alignment)

Agent Continue (`v5.12.2`) already ships 8 toggleable Computer Use (`CU`) tools in [`native/desktop-commander/windows-full-mcp.mjs`](../native/desktop-commander/windows-full-mcp.mjs) (`desktop_screenshot`, `desktop_list_windows`, `desktop_focus_window`, `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, `desktop_clipboard`, `desktop_browser_open`), serialized by an atomic exclusive `desktop-gui.lock` (`wx`, `8000 ms` acquire wait, `15000 ms` stale-PID reclaim) and gated by `COMPUTER_USE_TOOLS` opt-in policy.

To close the ergonomics and precision gap with dedicated Windows CUA runtimes (such as `@deepseek-ai/dsh-cua-windows` / `dsh-cua-mcp`), `v5.13.0` defines four concrete upgrades layered **strictly inside** the existing security envelope:

| Capability Area | `v5.12.2` Baseline (`windows-full-mcp.mjs`) | `v5.13.0` Windows CUA Upgrade |
| :--- | :--- | :--- |
| **DPI & Coordinate Space** | System-DPI `SetProcessDPIAware()` + virtual-screen `GetSystemMetrics(76..79)` pixels; no transform metadata returned on screenshots | **Per-Monitor DPIv2 (`DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`)**: return `monitorRect`, `scaleFactor`, and image-vs-virtual mapping in `desktop_screenshot`; accept `coordSpace: 'virtual_px' \| 'screenshot_px' \| 'normalized_1000'` in `desktop_mouse` |
| **UIA Element Targeting** | Read-only `desktop_ui_tree` (`ControlViewWalker`, `maxDepth <= 8`, `maxNodes <= 300`, `[REDACTED_PASSWORD]`); clicks require manual pixel math | **Semantic UIA Selectors**: allow `desktop_mouse` / semantic invoke actions to target `{ hwnd?, automationId?, name?, controlType?, index? }` via `InvokePattern` / `ValuePattern` / `TogglePattern` / `ScrollItemPattern`, falling back cleanly to center-point `SendInput` for custom/Chromium UIs |
| **Drag, Scroll & Hotkey Ergonomics** | Single-shot `SendInput` `drag(x, y, endX, endY)` with no intermediate steps; per-call STA PowerShell startup | **Stepped Input & Pooled STA Worker**: configurable `steps` and `holdMs` on `drag`, dual-axis `scrollAxis` (`vertical` / `horizontal`), deterministic modifier hold/release sequencing, and optional session-scoped STA helper reuse to cut multi-step GUI latency |
| **Before/After State Receipts** | Returns `{ ok: true, cursor }` or `{ ok: true, focused }` without post-action state delta | **State Verification Receipts**: optional `verifyState` summary returning before/after foreground `hwnd`, active title hash, focused UIA `controlType`/`automationId`, and post-action crop digest — logged with `taskId` into `audit.jsonl` |

### Non-Negotiable `v5.13.0` Safety Guardrails

1. **`desktop-gui.lock` Remains Mandatory:** Every mutating CU or semantic UIA action continues to execute inside `withDesktopGuiLock()` (`%LOCALAPPDATA%\AgentContinueBridge\desktop-gui.lock`) so concurrent MCP sessions or subagents cannot interleave pointer/keyboard input.
2. **Opt-In & Fail-Closed Parity:** All CU tools remain excluded unless `computerUseEnabled: true`, blocked immediately by HTTP `423` (`bridge_paused`), and denied on password controls (`IsPassword` -> `[REDACTED_PASSWORD]`) or protected Bridge/credential paths (`SENSITIVE_PATH_PATTERNS`).
3. **Zero Silent Elevation:** Both native 26-tool CU execution and `v5.13.0` pooled STA helpers run strictly within the logged-in interactive user's session integrity level — never silently bypassing UAC or elevation boundaries.

---

*See also: [Multi-Assistant Compatibility Matrix (`ASSISTANTS.md`)](ASSISTANTS.md) · [Forge Interface Contract (`FORGE-INTERFACE.md`)](FORGE-INTERFACE.md) · [Windows Bridge Reference](../bridge/README.md)*
