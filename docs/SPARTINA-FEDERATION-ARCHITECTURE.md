# Spartina Federation & Multi-Plane Architecture Blueprint (`v5.18.0`)

This engineering blueprint documents how **Agent Continue** (`Spartina-Technology/agent-continue`), its self-hosted **Cloudflare Relay** (`Spartina-Technology/agent-continue-relay`), and **Spartina's internal MCP ecosystem** interoperate cleanly across cloud, workstation, and LAN boundaries — while keeping blast radii isolated, tool counts bounded, secrets unreachable by LLM tools, and zero internal server ports exposed to the public internet.

This document complements the `v5.13.0` implementation reference in [`SPARTINA-MCP-FEDERATION.md`](SPARTINA-MCP-FEDERATION.md) and the orchestrator contract in [`FORGE-INTERFACE.md`](FORGE-INTERFACE.md) with the **`v5.18.0` federation hardening contract** (`bearer_file`, `allowTools` / `denyTools` / `maxTools`, `validateUpstreamConfigObject()`, `probeUpstreams()`, `buildSpartinaFederationTemplate()`, and the `windows-bridge-cli federation` runbook).

> [!IMPORTANT]
> **Public-Repository Safety Rule:** `Spartina-Technology/agent-continue` is a **public** GitHub repository. Never commit RFC 1918 private LAN addresses, internal server hostnames, personal emails, private SSH aliases, API keys, bearer/OAuth tokens, `RELAY_SECRET` values, or operator-local `upstream-mcps.json` manifests. This blueprint uses neutral placeholders (`<lan-host>`, `<ssh-user>`, `<worker-subdomain>`, and loopback `127.0.0.1` ports) throughout.

---

## 1. Why `AgentContinue Relay` Must Stay Decoupled from Vercel Serverless (`universal-email-mcp`)

Spartina intentionally runs two fundamentally different MCP control planes on two separate serverless platforms. Folding the stateful Windows/LAN control plane into the Vercel deployment used by `universal-email-mcp` (`https://email.spartina.tech`) would create severe reliability, timeout, and blast-radius failures.

| Dimension | Stateless SaaS MCP (`universal-email-mcp` on Vercel Pro) | Stateful Control-Plane Relay (`agent-continue-relay` on Cloudflare) |
| :--- | :--- | :--- |
| **Primary Workload** | Cloud-to-cloud IMAP/SMTP and public SaaS API calls (`email.spartina.tech`) | NAT'd Windows workstation + research SSH + opt-in LAN/loopback MCP federation |
| **Runtime & Packaging** | `@vercel/node` serverless handler (`api/handler.cjs`, `memory: 1024`, `maxDuration: 60s`) | Cloudflare Workers + SQLite Durable Objects (`new_sqlite_classes: ["RelayHub"]`) |
| **Transport & Session Model** | Stateless per-request HTTP across ephemeral serverless isolates | Long-lived outbound reverse WebSocket (`wss://<relay>/relay/connect`) with chunked multiplexing (`256 KiB` frames, `8 MiB` `/mcp` cap, `64 KiB` `/oauth/*` cap) |
| **Keepalive & Idle Cost** | No persistent reverse socket; billed per invocation / Active CPU | WebSocket Hibernation (`ctx.setWebSocketAutoResponse('ping', 'pong')`) keeps idle heartbeats from waking the DO isolate (`120s` per-call idle timeout, `128` max pending calls) |
| **Quota & Plan Economics** | Shared Vercel Pro billing / Active CPU pool across hosted web and SaaS projects | Dedicated **`$0` Cloudflare Workers Free Plan** (`100,000` Workers req/day, `100,000` DO req/day, `13,000` GB-s/day DO duration) |
| **Deployment Cadence** | Independent Vercel release pipeline for email MCP updates | Dedicated repo with GitHub-push auto-deploy (~30s via Cloudflare Workers Builds) or `wrangler deploy` |
| **Credential & Host Access** | Cloud email credentials only; zero access to Windows files, GUI, or LAN | Edge route isolation (`403 local_operator_only` on `/ui`, `/api/*`, `/ext/*`), constant-time SHA-256 `RELAY_SECRET`, OAuth 2.1 (`PKCE S256`) + HTTP `423` Kill Switch on Windows Bridge |
| **Failure / Failover Posture** | Scoped to email tool availability; never blocks workstation recovery | Independent automatic standby failover (`cloudflare-quick`, `tailscale-funnel`, `cloudflare-named`) with `120s` recovery cooldown |

### Blast-Radius Isolation Lesson

- **Shared billing and CPU exhaustion must never sever machine control:** If a Vercel Pro account hits an Active CPU limit, quota spike, bad deployment, or billing interruption on a public web or email project, `email.spartina.tech` can degrade independently — while local Windows PowerShell, Desktop Computer Use (`CUA`), and research SSH recovery through `AgentContinue Relay` stay 100% online.
- **Protocol mismatch causes silent hangs:** Streamable HTTP/SSE `/mcp` traffic backed by long-running builds, GPU polling, or multi-hop SSH routinely outlives short-lived stateless isolates and breaks across non-sticky serverless routing. Terminating a single active bridge WebSocket inside `RelayHub` (`WS 4000` deterministic replacement) with SSE `cancel()` propagation (`499`) preserves exact request lifecycle semantics.
- **Zero security boundary drift:** Keeping `universal-email-mcp` cloud-only ensures a SaaS adapter vulnerability never gains access to local Windows files, Win32 UI automation, or internal LAN endpoints.

---

## 2. Mounting `bridge.spartina.tech` Without Touching HiChina MX or Vercel Root Records

### 2.1 Verified Public DNS Posture

Current public DNS separation keeps mail and existing Vercel services untouched:

- **Authoritative DNS:** `spartina.tech` authoritative nameservers are hosted on **Alibaba Cloud / HiChina**, preserving domain mail (`MX`) records.
- **Existing Apex & SaaS Records:** Apex `A` and `email` `CNAME` resolve to **Vercel** (serving the primary site and `https://email.spartina.tech`).
- **Relay Subdomain:** `bridge.spartina.tech` is currently **unassigned**, ready to attach without altering root `MX`, apex `A`, or `email` `CNAME` records.

### 2.2 Two Supported Mounting Options (`PUBLIC_ORIGIN` Ready at `agent-continue-relay@254cb50`)

Both options rely on the validated `PUBLIC_ORIGIN` override already shipped in `Spartina-Technology/agent-continue-relay` (commit `254cb50`, `src/protocol.mjs` + `src/relay-core.mjs`):

- `normalizePublicOrigin()` accepts **only** public `https://hostname[:port]` origins — rejecting `http://`, embedded credentials, paths, query strings, fragments, `localhost`, loopback, RFC 1918 private ranges, CGNAT, link-local, ULA, and reserved addresses.
- `filterRequestHeaders(..., { publicOrigin })` injects `x-forwarded-host` and `x-forwarded-proto: https` into proxied requests so Windows Bridge's `resolvePublicOrigin()` (`bridge/streamable-http-server.mjs`) advertises the exact branded origin in OAuth 2.1 metadata (`/.well-known/oauth-protected-resource`, `/.well-known/openid-configuration/*`) and authorization redirects.

| Option | When to Choose It | DNS & TLS Changes | Relay Configuration |
| :--- | :--- | :--- | :--- |
| **Option A — Subdomain Delegation / Cloudflare Workers Custom Domain** | You delegate a sub-zone NS to Cloudflare (keeping apex `MX` and Vercel records on HiChina) or later migrate authoritative DNS to Cloudflare | Delegate sub-zone NS (or use an existing Cloudflare-managed zone), then attach `bridge.spartina.tech` under **Workers & Pages → `agent-continue-relay` → Settings → Domains & Routes → Custom Domain**; Cloudflare provisions edge TLS with zero extra proxy hop | Set optional `PUBLIC_ORIGIN=https://bridge.spartina.tech` in Worker Variables and configure `https://bridge.spartina.tech` in Agent Continue Bridge |
| **Option B — Thin External HTTPS Reverse-Proxy `CNAME`** | You keep HiChina authoritative NS, root `MX`, apex `A`, and `email` `CNAME` 100% untouched | Add only a single subdomain `CNAME` for `bridge.spartina.tech` pointing to a thin external HTTPS reverse proxy; terminate TLS for `bridge.spartina.tech` and forward `/mcp`, `/oauth/*`, `/.well-known/*`, `/healthz`, and `/readyz` to `https://agent-continue-relay.<worker-subdomain>.workers.dev` | Pass `Host: agent-continue-relay.<worker-subdomain>.workers.dev` with matching TLS SNI, **disable proxy/SSE buffering** for `/mcp` streams, and set `PUBLIC_ORIGIN=https://bridge.spartina.tech` on the Worker |

> [!NOTE]
> **Edge-to-Bridge Isolation:** Under both options, `agent-continue-relay` immediately rejects external requests to `/ui`, `/api/*`, and `/ext/*` with `403 local_operator_only` before waking the Durable Object. Forwarded requests also carry `X-Agent-Continue-Relay: 1`, reinforcing `isStrictlyLocalRequest()` inside Windows Bridge.

---

## 3. Connecting Ordinary Windows Laptops & External Agents via AgentContinue Federation

Instead of deploying public HTTPS endpoints, reverse proxies, and separate OAuth servers for every internal Spartina service, an operator runs **one** authenticated **Agent Continue Windows Bridge** on an ordinary Windows 10/11 laptop and opts individual upstreams into `upstream-mcps.json`.

### 3.1 End-to-End Architecture

```mermaid
flowchart LR
  Clients["External AI Clients (ChatGPT / Your Dot / Gemini / Claude)"]
  Ingress["OpenAI Secure Tunnel OR Cloudflare Relay (bridge.spartina.tech)"]
  Bridge["AgentContinue Windows Bridge (OAuth 2.1 + HTTP 423 Kill Switch + audit.jsonl)"]
  Manifest["upstream-mcps.json (Opt-in, default off)"]
  SSH["Local Loopback ssh -L Forwards (zero open server firewall ports)"]
  Forge["Forge MCP (127.0.0.1:18030)"]
  Video["Video MCP (127.0.0.1:18010)"]
  Publish["Publishing MCP (127.0.0.1:18420)"]
  Voice["Voice MCP (127.0.0.1:18892)"]
  Email["Optional Email MCP (https://email.spartina.tech/mcp)"]

  Clients --> Ingress
  Ingress --> Bridge
  Bridge --> Manifest
  Manifest --> SSH
  SSH --> Forge
  SSH --> Video
  SSH --> Publish
  SSH --> Voice
  Manifest -. "allowPublicHttps: true" .-> Email
```

Every federated invocation passes through the exact same fail-closed Bridge controls as native Windows tools:

- **OAuth 2.1 (`PKCE S256`) / Bearer authentication** on `/mcp`, plus host capability boundaries.
- **HTTP `423` Kill Switch (`bridge_paused`)**, which immediately blocks mutating and federated calls and strips federated tools from `tools/list` and `server/discover`.
- **Workspace / Read-Only Enforcement:** Under `fullAccess: false`, a federated tool is allowed only when **both** the upstream reports `annotations.readOnlyHint === true` and the operator lists it in `readOnlyTools`.
- **Correlation & Audit:** Optional `taskId` is validated (`TASK_ID_RE`), propagated downstream via `X-Agent-Continue-TaskId`, and recorded in the 4 MiB rotating `audit.jsonl` ledger with `routeUsed: "federated:<upstreamId>"`.
- **Resilience & SSRF Guards:** Per-upstream timeouts, concurrency semaphore (`maxConcurrent`), sliding-window circuit breaker (`closed` → `open` → `half_open`), `redirect: 'error'`, DNS re-verification against metadata/unspecified/multicast addresses, and `allowPublicHttps: true` required for any public `https://` target (such as `spartina_email`).

### 3.2 Solving the 300+ Tool Explosion & Reboot-Safe Secret Management (`v5.18.0` Contract)

Connecting Forge, Video, Publishing, Voice, and Email directly without curation would advertise **300+ raw tools**, bloating model context windows, triggering client tool-count limits, and increasing accidental tool-selection errors. Ordinary Windows laptops also suffer from stale or missing environment variables across Task Scheduler restarts and unattended reboots.

The **`v5.18.0` federation hardening contract** in [`bridge/upstream-mcp-federation.mjs`](../bridge/upstream-mcp-federation.mjs) solves all three problems cleanly:

1. **Curated Filtering & Caps (`allowTools`, `denyTools`, `maxTools`):**
   - **Deterministic Namespacing:** Each upstream tool is exposed as `<upstreamId>__<toolName>` (`UPSTREAM_ID_RE`: lowercase, single underscores only), preventing collisions with Agent Continue's 26 native tools or sibling upstreams.
   - **Exact & Prefix Allowlists (`allowTools`):** Up to `200` patterns per upstream (`exact_name` or trailing wildcard `prefix*`). When non-empty, only matching tools appear in `tools/list` **and** pass `callTool()`.
   - **Fail-Closed Denylists (`denyTools`):** Up to `200` patterns using the same syntax; `denyTools` **always takes precedence** over `allowTools` at both discovery and invocation time.
   - **Hard Tool Cap (`maxTools`):** Clamped integer `1..200`, **default `64` per upstream**. Editing `allowTools`, `denyTools`, or `maxTools` updates the upstream config signature for clean hot-reload, and `getStatus()` reports non-secret counts (`rawToolCount`, `filteredOutCount`, `toolCount`, `maxTools`).
2. **Reboot-Persistent Secret Files (`bearer_file`) Protected from LLM Tools:**
   - **No Inline Secrets, No Fragile Env Vars:** Inline secret fields (`token`, `secret`, `value`, `apiKey`, `api_key`, `password`, `bearer`) remain strictly forbidden. Operators store one trimmed single-line UTF-8 secret per file inside `%LOCALAPPDATA%\AgentContinueBridge\secrets\<secretFile>` (matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; no `/`, `\`, `..`, or control chars).
   - **Containment & Redaction:** At read time, the federation loader enforces `lstatSync` regular non-symlink file checks (`<= 4096` bytes), `realpathSync.native` containment inside `<dataDir>\secrets`, and single-line validation — rejecting missing, oversized, symlinked, or CR/LF-containing files fail-closed. Resolved secrets from both `bearer_env` and `bearer_file` are scrubbed (`[REDACTED]`) from every error message and `lastError`. Optional `headerName` supports default `Authorization` (`Bearer`) or allowlisted `X-*` custom headers (e.g., `X-API-Key`), while rejecting forbidden transport/correlation headers (`Host`, `Cookie`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Mcp-Session-Id`, `X-Agent-Continue-TaskId`).
   - **Already Blocked from LLM Read/Shell Tools:** [`bridge/mcp-security.mjs`](../bridge/mcp-security.mjs) already blocks `agentcontinuebridge/secrets/...`, `upstream-mcps.json`, `oauth-state.json`, and `audit.jsonl` in `SENSITIVE_PATH_PATTERNS`, `SENSITIVE_CONTAINER_DIR_PATTERNS`, and `SENSITIVE_SHELL_PATTERNS`, so no connected model can inspect or exfiltrate upstream credentials via `read_file`, `list_directory`, `search_files`, or `windows_powershell`.
3. **Zero Open Firewall Ports on the Linux Server:**
   - Internal Spartina MCP workers stay bound to loopback on `<lan-host>` (no inbound firewall ports exposed on the LAN or WAN). The Windows laptop opens outbound `ssh -L` port forwards into `127.0.0.1` ports (`18030`, `18010`, `18420`, `18892`), keeping traffic encrypted inside OpenSSH with zero public listener footprint.

### 3.3 Spartina Upstream Template Mapping

| Upstream ID | Local Forward / Endpoint | Auth Config (`v5.18.0`) | Default State | Notes |
| :--- | :--- | :--- | :--- | :--- |
| `spartina_forge` | `http://127.0.0.1:18030/mcp` | `bearer_file` (`spartina-forge-token.txt`) | `enabled: false` | Forge orchestration MCP via `ssh -L` |
| `spartina_video` | `http://127.0.0.1:18010/mcp` | `bearer_file` (`spartina-video-token.txt`) | `enabled: false` | Studio V1/V2 & MiniMax H3 video MCP via `ssh -L` |
| `spartina_publishing` | `http://127.0.0.1:18420/mcp` | `bearer_file` (`spartina-publishing-token.txt`) | `enabled: false` | TRAE-free publishing MCP via `ssh -L` |
| `spartina_voice` | `http://127.0.0.1:18892/mcp` | `none` | `enabled: false` | Internal voice/TTS MCP via `ssh -L` (loopback-only) |
| `spartina_email` | `https://email.spartina.tech/mcp` | `bearer_file` (`spartina-email-token.txt`) | `enabled: false` | Optional; sets `allowPublicHttps: true` (direct cloud connect also supported) |

### 3.4 Operator CLI Runbook (`v5.18.0` Contract)

> [!NOTE]
> The commands below target the `v5.18.0` `windows-bridge-cli` (`node bridge/windows-bridge-cli.mjs`) federation subcommands built on top of `validateUpstreamConfigObject()`, `buildSpartinaFederationTemplate()`, `probeUpstreams()`, and `getStatus()` in [`bridge/upstream-mcp-federation.mjs`](../bridge/upstream-mcp-federation.mjs). `v5.17.0+` installs also expose read-only runtime status via `GET /api/federation`, `/api/status` (`.federation`), and the `/ui` federation card. `v5.20.0` adds unified `stdio` + HTTP `/mcp` federation parity (via `AC_BRIDGE_FEDERATION_DATA_DIR` and lazy dynamic import gated on `upstream-mcps.json`, avoiding double-federation on HTTP `/mcp`), local-only `POST /api/federation/probe`, and the `/ui` `#probeFederationBtn` control.

1. **Open encrypted loopback SSH forwards from the Windows laptop** (adjust remote bind ports if a worker uses a different internal port):

   ```powershell
   ssh -N `
     -L 127.0.0.1:18030:127.0.0.1:18030 `
     -L 127.0.0.1:18010:127.0.0.1:18010 `
     -L 127.0.0.1:18420:127.0.0.1:18420 `
     -L 127.0.0.1:18892:127.0.0.1:18892 `
     <ssh-user>@<lan-host>
   ```

2. **Generate the disabled-by-default Spartina template** (`enabled: false` for every upstream, zero secrets, zero private LAN IPs):

   ```powershell
   node bridge/windows-bridge-cli.mjs federation template --preset spartina
   ```

3. **Place operator-only secret files locally** (never paste tokens into chat or commit them to Git):

   ```powershell
   $secrets = Join-Path $env:LOCALAPPDATA 'AgentContinueBridge\secrets'
   New-Item -ItemType Directory -Force -Path $secrets | Out-Null
   Set-Content -LiteralPath (Join-Path $secrets 'spartina-forge-token.txt') -Value '<paste-token-locally>' -NoNewline
   Set-Content -LiteralPath (Join-Path $secrets 'spartina-video-token.txt') -Value '<paste-token-locally>' -NoNewline
   Set-Content -LiteralPath (Join-Path $secrets 'spartina-publishing-token.txt') -Value '<paste-token-locally>' -NoNewline
   # Optional only if federating spartina_email:
   Set-Content -LiteralPath (Join-Path $secrets 'spartina-email-token.txt') -Value '<paste-token-locally>' -NoNewline
   ```

4. **Validate config statically** (schema, duplicate IDs, SSRF policy, auth config, `allowTools` / `denyTools` syntax, `maxTools` — zero network calls):

   ```powershell
   node bridge/windows-bridge-cli.mjs federation validate
   ```

5. **Enable one upstream at a time** (`"enabled": true` inside `%LOCALAPPDATA%\AgentContinueBridge\upstream-mcps.json`), review its `allowTools` / `denyTools` / `readOnlyTools` / `maxTools`, then **probe live read-only discovery** (`initialize` + `tools/list`, returning latency, protocol version, `rawToolCount`, `exposedToolCount`, and secret-redacted errors):

   ```powershell
   node bridge/windows-bridge-cli.mjs federation probe
   ```

6. **Inspect live non-secret runtime health and tool-budget counts** (`authType`, breaker state, `toolCount`, `rawToolCount`, `filteredOutCount`, `maxTools`):

   ```powershell
   node bridge/windows-bridge-cli.mjs federation status
   ```

---

## 4. Cross-System Collaboration Boundary

Each Spartina subsystem owns a crisp, non-overlapping slice of execution, state, and credentials:

| System | Key Repositories / Runtime | Owns | Does NOT Own | Integration Surface |
| :--- | :--- | :--- | :--- | :--- |
| **`AgentContinue`** | `Spartina-Technology/agent-continue`, `Spartina-Technology/agent-continue-relay` | Windows PowerShell/files/processes, Desktop CUA (`desktop-gui.lock`), OpenSSH jump-host execution, MV3 browser scheduling, OAuth 2.1 (`PKCE S256`), HTTP `423` Kill Switch, 4 MiB rotating `audit.jsonl`, opt-in upstream MCP federation, Cloudflare DO reverse-WSS relay | Domain orchestration DAGs, video rendering pipelines, social platform publishing logic, cloud IMAP/SMTP storage | `/mcp` (Streamable HTTP + `stdio`), `GET /api/federation`, `taskId` / `idempotencyKey`, `X-Agent-Continue-TaskId` |
| **`Forge + Grass`** | `spartina-agent`, `Grass`, `creative-pattern-library` | Multi-agent DAG orchestration, prompt/workflow authoring, creative pattern library, business-level retry budgets & SLA accounting | Windows Bridge local files (`%LOCALAPPDATA%\AgentContinueBridge`), OAuth state, Kill Switch overrides, direct Win32 input locks | Calls Bridge `/mcp` or receives `spartina_forge__*` federated calls with `taskId` (`1..64` chars for MV3 parity) |
| **`Video Engine`** | `spartina-video-engine` (`Studio V1/V2`, MiniMax H3) | Video/media synthesis pipelines, render jobs, model/provider orchestration, artifact staging | Public HTTPS ingress, OAuth 2.1 broker, Windows desktop automation, social account publishing | Loopback MCP via `ssh -L` (`spartina_video`, `127.0.0.1:18010`, `bearer_file`) |
| **`Universal Publishing MCP`** | Independent TRAE-free publishing worker | Cross-platform social publishing workflows (YouTube, LinkedIn, WeChat, Douyin), platform payload formatting, publish state | Local IDE/TRAE runtime coupling, Windows GUI control, Cloudflare Relay hosting, email SaaS credentials | Loopback MCP via `ssh -L` (`spartina_publishing`, `127.0.0.1:18420`, `bearer_file`) |
| **`Universal Email MCP`** | `universal-email-mcp` on Vercel Pro (`https://email.spartina.tech/mcp`) | Stateless cloud-to-cloud IMAP/SMTP search, read, draft, and send; email credential isolation; independent Vercel billing/deployments | Local Windows/LAN access, persistent reverse WebSockets, Cloudflare Durable Objects, workstation SSH recovery | Direct HTTPS MCP connector for cloud AI hosts, or optional `spartina_email` federation (`allowPublicHttps: true`, `bearer_file`) |

### Non-Negotiable Boundary Rules

1. **No direct cross-database or state-file mutation:** External orchestrators never write into `%LOCALAPPDATA%\AgentContinueBridge`; Agent Continue never reaches into Forge, Grass, Video, Publishing, or Email internal databases.
2. **No co-located relay/SaaS failure domain:** `agent-continue-relay` stays on Cloudflare Workers + SQLite Durable Objects; `universal-email-mcp` stays on Vercel Pro.
3. **No uncurated bulk federation or secret leakage:** Every federated upstream stays `enabled: false` until explicitly opted in, validated with `federation validate`, bounded by `allowTools` / `denyTools` / `maxTools`, and authenticated with non-inline `bearer_file` or `bearer_env` credentials.
4. **No public firewall openings on internal Linux workers:** Internal Spartina MCPs stay loopback-bound behind OpenSSH `ssh -L` forwards from the operator's Windows Bridge.

---

*Related documentation: [Spartina MCP Federation Implementation (`v5.13.0`)](SPARTINA-MCP-FEDERATION.md) · [Forge Interface Contract](FORGE-INTERFACE.md) · [Multi-Assistant Compatibility Matrix](ASSISTANTS.md) · [Windows Direct Tunnel & SSH Architecture](WINDOWS-DIRECT-TUNNEL-SSH-ARCHITECTURE.md) · [Windows Bridge Reference](../bridge/README.md)*
