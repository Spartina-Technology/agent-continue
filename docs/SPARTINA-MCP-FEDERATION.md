# Spartina MCP Federation & Control-Plane Blueprint (`v5.13.0`)

This blueprint defines the multi-plane deployment and federation architecture **shipped in Agent Continue `v5.13.0`**: keeping the stateful local Windows Bridge cleanly isolated from stateless serverless MCP adapters, mounting a branded git-push relay domain (`bridge.<your-domain>` / `bridge.spartina.tech`) with validated `PUBLIC_ORIGIN` forwarding, federating opt-in local/LAN upstream MCP nodes under one security boundary, and upgrading Windows Computer Use (`CUA`) ergonomics without relaxing fail-closed guarantees.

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

### 2.2 Wire Compatibility, `PUBLIC_ORIGIN` & Standby Continuity (Shipped in `v5.13.0`)

- **Origin Normalization & `PUBLIC_ORIGIN` Forwarding:** `normalizeWorkerRelayUrl()` in [`bridge/worker-relay-client.mjs`](../bridge/worker-relay-client.mjs) accepts any valid public `https://` origin (for example `https://bridge.spartina.tech` or `https://bridge.spartina.tech/mcp`), rejects loopback/private-IP relay targets, and establishes outbound WebSocket termination at `wss://bridge.<your-domain>/relay/connect` authenticated by `RELAY_SECRET` (>= 32 chars). In `Spartina-Technology/agent-continue-relay`, optional `PUBLIC_ORIGIN` is validated by `normalizePublicOrigin()` (`src/protocol.mjs`, allowing public `https://` origins only and rejecting loopback, RFC 1918, CGNAT, link-local, ULA, credentials, or paths) and injected via `filterRequestHeaders(..., { publicOrigin })` (`src/relay-core.mjs`) as `x-forwarded-host` / `x-forwarded-proto: https` so external DNS reverse-proxy CNAMEs resolve cleanly.
- **MCP `2026-07-28` & Edge Allowlisting:** The Worker edge only forwards `/mcp`, `/oauth/*`, `/.well-known/*`, `/healthz`, and `/readyz` (returning `403` before waking the Durable Object for any other route) while preserving `server/discover` and `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` validation headers enforced by [`bridge/streamable-http-server.mjs`](../bridge/streamable-http-server.mjs).
- **Control-Plane Isolation:** Both the Worker edge and `bridge/worker-relay-client.mjs` inject proxy/relay headers (`X-Agent-Continue-Relay: 1`) so `isStrictlyLocalRequest()` rejects any remote attempt to touch `/ui`, `/api/*`, or `/ext/*` with HTTP `403`.
- **OAuth 2.1 & Failover:** `resolvePublicOrigin(req)` derives OAuth 2.1 (`PKCE S256`, RFC 9207 `iss`, RFC 8414/9728 metadata) endpoints dynamically from the validated active origin (`bridge.<your-domain>` or failover endpoint), allowing automatic `cloudflare-quick` standby failover (`HTTP 429` or `>= 3` disconnects with `120s` recovery cooldown) or dual-active zero-quota `tailscale-funnel` / `cloudflare-named` backups.

---

## 3. Opt-In Local & LAN Upstream MCP Federation (Shipped in `v5.13.0`)

In `v5.13.0` ([`bridge/upstream-mcp-federation.mjs`](../bridge/upstream-mcp-federation.mjs), wired into [`bridge/streamable-http-server.mjs`](../bridge/streamable-http-server.mjs) with `GET /api/federation`, `/api/status`, and the read-only `/ui` federation card), Windows Bridge acts as an **optional, fail-closed federation gateway** so approved local processes and internal LAN services (such as an `internal LAN video/TTS MCP`, a `GPU workstation` job runner, or an internal orchestrator MCP) become reachable to ChatGPT/Your Dot, Gemini, Claude, and `cli-mcp` through **one** authenticated, audited `/mcp` control plane — with **zero** direct public internet exposure of internal nodes.

### 3.1 Operator-Local Configuration (`upstream-mcps.json`)

- **Path:** `%LOCALAPPDATA%\AgentContinueBridge\upstream-mcps.json` (`UPSTREAM_MCPS_FILENAME`, max `1 MB`, non-symlink regular file enforced via `lstatSync`)
- **Opt-In Default:** Absent on fresh installs; federation stays **100% disabled** (`0` federated tools advertised) unless the operator explicitly creates the file and sets `"enabled": true` on individual upstreams.
- **Git & MCP Read Protection:** `upstream-mcps.json` must never be committed to Git, packaged in release bundles, or readable by connected MCP tools. It is blocked by `SENSITIVE_PATH_PATTERNS` and `SENSITIVE_SHELL_PATTERNS` in [`bridge/mcp-security.mjs`](../bridge/mcp-security.mjs) alongside `oauth-state.json`, `audit.jsonl`, and `secrets/`.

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
      "requestTimeoutMs": 60000,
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

1. **Static Allowlisted Destinations Only:** Target URLs are loaded solely from operator-authored `upstream-mcps.json` (rejecting inline credentials in `auth` via `bearer_env`-only policy). MCP tool callers can **never** pass arbitrary URLs or override target endpoints dynamically.
2. **Loopback, RFC 1918 LAN & CGNAT Scope (`validateUpstreamEndpoint`):** Outbound federation permits `http://` or `https://` Streamable HTTP MCP endpoints resolving to loopback (`127.0.0.0/8`, `localhost`, `::1`), operator-approved **RFC 1918 private LAN** hosts, or CGNAT (`100.64.0.0/10`) — and rejects public hosts unless `allowPublicHttps: true` with `https:`. Cloud metadata hostnames/ranges (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `metadata.google.internal`), unspecified/multicast/reserved ranges, non-allowlisted IPv6 ULA/NAT64 ranges, embedded credentials (`user:pass@`), and non-HTTP schemes are rejected fail-closed at config parse and prior to every dispatch.
3. **Zero Redirect Pivoting (`redirect: 'error'`):** Upstream HTTP calls forbid automatic HTTP redirects (`redirect: 'error'`) and re-verify DNS resolution via `validateUpstreamEndpoint()` against DNS-rebinding before every request (`8 MB` response cap).
4. **Zero Public Node Exposure:** Only Windows Bridge connects to internal LAN nodes over the workstation's local interface or split-tunnel VPN; internal `GPU workstation` and `internal LAN video/TTS MCP` ports remain unroutable from the public internet.

### 3.3 Deterministic Namespacing, Schema Pass-Through & Resilience

- **Collision-Free Namespacing (`<upstreamId>__<toolName>`):**
  - `upstreamId` must match `UPSTREAM_ID_RE` (`^[a-z][a-z0-9_]{1,23}$`; single underscores only, `__` reserved as the namespace separator via `parseFederatedToolName()`).
  - Federated tools appear in `tools/list` and `server/discover` as `<upstreamId>__<toolName>`, guaranteeing zero collisions with Agent Continue's 26 native tools (`18 Core + 8 CU`) or across multiple upstreams.
- **JSON Schema Pass-Through & Conservative Annotations:** Upstream `inputSchema` objects pass through sanitized (`sanitizePlainJson()`), injecting optional `taskId` when absent. `copyToolDefinition()` enforces `readOnlyHint: true` / `idempotentHint: true` **only** when both the upstream tool's `annotations.readOnlyHint === true` AND the operator's `readOnlyTools` allowlist match; otherwise tools default to mutating/destructive.
- **Per-Upstream Timeouts & Circuit Breakers:**
  - Bounded `connectTimeoutMs` (`200..15000 ms`, default `3000 ms`) and configurable `requestTimeoutMs` (`1000..300000 ms`, default `60000 ms`).
  - Per-upstream concurrency semaphore (`maxConcurrent: 1..16`, default `2`, max `64` waiters) and sliding-window circuit breaker (`closed` -> `open` -> `half_open` probe after `cooldownMs`) so a sleeping or offline `GPU workstation` fails cleanly without degrading Bridge's native 26-tool loop.

### 3.4 Unified Security Gate, `/api/federation` & `audit.jsonl` Inheritance

Every federated `tools/call` executes inside the exact same fail-closed pipeline in [`bridge/streamable-http-server.mjs`](../bridge/streamable-http-server.mjs) as native tools, with read-only visibility on local `GET /api/federation`, `/api/status` (`.federation`), and the `/ui` `#federationCard`:

| Control-Plane Gate | Behavior for `<upstreamId>__<toolName>` |
| :--- | :--- |
| **OAuth 2.1 / Bearer Gate** | Requires valid OAuth 2.1 (`PKCE S256`, scope `mcp:tools`) or static Bearer authentication on `/mcp`, subject to `HOST_SUPPORT_MATRIX` host boundaries. |
| **HTTP `423` Kill Switch** | When `security.isPaused()` is true (`bridge_paused`), `/mcp` immediately returns HTTP `423` on mutating/federated calls and strips federated tools from `tools/list` / `server/discover`. |
| **Workspace / Read-Only Scope** | Blocked (`outside_workspace`) under `fullAccess: false` unless `isReadOnlyTool()` confirms both upstream `readOnlyHint: true` and operator `readOnlyTools` membership. |
| **Universal `taskId` Correlation** | Validates `taskId` against `TASK_ID_RE` (`^[A-Za-z0-9._:-]{1,128}$`, `1..64` for browser scheduler parity; see [`FORGE-INTERFACE.md`](FORGE-INTERFACE.md)) and propagates it downstream via `X-Agent-Continue-TaskId`. |
| **4 MiB Rotating `audit.jsonl` Ledger** | Records every federated invocation into `audit.jsonl` / `audit.previous.jsonl` (`recordAudit()`) with `tool` (`<upstreamId>__<toolName>`), `routeUsed` (`federated:<upstreamId>`), `outcome`, `durationMs`, and `taskId` — queryable non-blindly via `windows_status({ taskId, includeTaskReceipts: true })`, `GET /api/logs`, `GET /ext/logs`, and `bridge/windows-bridge-cli.mjs`. |

---

## 4. Desktop Computer Use Evolution (Shipped in `v5.13.0` — Windows CUA Alignment)

Agent Continue (`v5.13.0`) upgrades its 8 toggleable Computer Use (`CU`) tools in [`native/desktop-commander/windows-full-mcp.mjs`](../native/desktop-commander/windows-full-mcp.mjs) (`desktop_screenshot`, `desktop_list_windows`, `desktop_focus_window`, `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, `desktop_clipboard`, `desktop_browser_open`), serialized by the atomic exclusive `desktop-gui.lock` (`wx`, `8000 ms` acquire wait, `15000 ms` stale-PID reclaim) and gated by `COMPUTER_USE_TOOLS` opt-in policy.

All four Windows CUA alignment upgrades are **shipped in `v5.13.0`** strictly inside the existing security envelope:

| Capability Area | `v5.12.2` Baseline (`windows-full-mcp.mjs`) | `v5.13.0` Windows CUA Upgrade (Shipped) |
| :--- | :--- | :--- |
| **DPI & Coordinate Space** | System-DPI `SetProcessDPIAware()` + virtual-screen `GetSystemMetrics(76..79)` pixels; no transform metadata returned on screenshots | **Per-Monitor DPIv2 (`EnablePerMonitorDpiV2` / `SetProcessDpiAwarenessContext`)**: returns `dpiAwareness`, `bounds`, `virtualScreen`, and `scaleToSource` on `desktop_screenshot`; `resolveDesktopMouseCoordinates()` supports `coordSpace: 'virtual_px' \| 'normalized_1000' \| 'screenshot_px'` with `screenshotBounds` on `desktop_mouse` |
| **UIA Element Targeting** | Read-only `desktop_ui_tree` (`ControlViewWalker`, `maxDepth <= 8`, `maxNodes <= 300`, `[REDACTED_PASSWORD]`); clicks require manual pixel math | **Semantic UIA Selectors (`validateDesktopTargetSelector`)**: `desktop_mouse` accepts `target: { hwnd?, automationId?, name?, controlType?, index?, invokePattern? }`, traverses `ControlViewWalker` (`maxVisit = 1500`, `maxDepth = 12`, `[REDACTED_PASSWORD]`), and optionally triggers `InvokePattern` / `TogglePattern` / `ScrollItemPattern` before falling back to center-point `SendInput` |
| **Drag & Scroll Ergonomics** | Single-shot `SendInput` `drag(x, y, endX, endY)` with no intermediate steps or horizontal wheel | **Stepped Input & Horizontal Wheel**: configurable `steps` (`1..40`) and `holdMs` (`0..1000`) on `drag`, `holdMs` press duration on mouse clicks, and `scrollAxis: 'vertical' \| 'horizontal'` (`0x0800` / `0x1000`) on `desktop_mouse` |
| **Before/After State Receipts** | Returns `{ ok: true, cursor }` or `{ ok: true, focused }` without post-action state delta | **State Verification Receipts (`verifyState`)**: optional `verifyState: true` on `desktop_focus_window`, `desktop_mouse`, and `desktop_keyboard` returns `stateVerification: { before, after, foregroundChanged }` with `{ hwnd, processName, titleSha256 }` (SHA-256 title hash) |

### Non-Negotiable `v5.13.0` Safety Guardrails

1. **`desktop-gui.lock` Remains Mandatory:** Every mutating CU or semantic UIA action continues to execute inside `withDesktopGuiLock()` (`%LOCALAPPDATA%\AgentContinueBridge\desktop-gui.lock`) so concurrent MCP sessions or subagents cannot interleave pointer/keyboard input.
2. **Opt-In & Fail-Closed Parity:** All CU tools remain excluded unless `computerUseEnabled: true`, blocked immediately by HTTP `423` (`bridge_paused`), and denied on password controls (`IsPassword` -> `[REDACTED_PASSWORD]`) or protected Bridge/credential paths (`SENSITIVE_PATH_PATTERNS`).
3. **Zero Silent Elevation:** All native 26-tool CU execution and Win32/UIA PowerShell helpers run strictly within the logged-in interactive user's session integrity level — never silently bypassing UAC or elevation boundaries.

---

*See also: [Multi-Assistant Compatibility Matrix (`ASSISTANTS.md`)](ASSISTANTS.md) · [Forge Interface Contract (`FORGE-INTERFACE.md`)](FORGE-INTERFACE.md) · [Windows Bridge Reference](../bridge/README.md)*
