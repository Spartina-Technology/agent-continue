# How Agent Continue v6.3.0 schedules chats and checks local access

**Language:** **English** · [简体中文](ENGINEERING-BLOG.zh-CN.md) · [Interactive Web Edition](https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html) · [Project README](../README.md) · [L1–L6 Troubleshooting](TROUBLESHOOTING.md)

---

The scheduler says “Running,” but a chat has no new message. First check whether the tab was due and selected. If the message arrived but the assistant cannot read a file, check the optional Windows Bridge. Those observations point to different parts of the system.

## Why does the second chat wait?

In a [scheduler test](../tests/task-pool-tests.mjs), five chats are due and all three dispatch slots are free. The first two chats in the queue both use `chatgpt.com`. Once the [selection function](../task-pool.js) picks the first chat, it reserves that origin for the batch. Gemini and Claude take the other two slots. Your Dot also runs on `chatgpt.com`, so it waits alongside the second chat.

![Five due tasks yield three selections from distinct origins](figures/agent-continue-scheduler.svg)

One browser profile can bind eight tabs. The [background scheduler](../background.js) limits concurrent scheduled dispatches to three and spaces attempts on the same origin by 1.2 seconds. If the last attempt started 0.5 seconds ago, the test expects another 0.7 seconds of waiting even with a free slot. Browser suspension can delay the next check. Confirm delivery in the conversation.

## How can you tell whether the assistant read a file?

Use the L1–L6 diagnostics to locate a failing layer. Then follow the [workspace read procedure](../bridge/README.md#workspace-read-check). Create a temporary marker in one authorized directory, ask the intended client to read it once and compare the returned value locally. Test ChatGPT and Dot separately. A match confirms that read. Write access and recovery after a restart need separate checks.

## Architecture history from v5.13.0

The five stages below retain the implementation examples and package names from v5.13.0. The diagrams reflect v6.3.0. For installation and updates, use the [release history](../CHANGELOG.md) and [current guide](../README.md).

> **Newcomer Quick Key (5 Terms):**
> - **MCP (`Model Context Protocol`)**: Standard JSON-RPC 2.0 protocol letting AI assistants discover (`tools/list`) and invoke (`tools/call`) authorized local tools.
> - **Loopback (`127.0.0.1:39140..39150`)**: Traffic that stays strictly on your own PC and never traverses Wi-Fi/internet routers.
> - **`L1–L6` Layer Model**: Separates Browser (`L1`), Windows Task (`L2`), Tunnel/Relay (`L3`), Identity/PIN (`L4`), 26-Tool Runtime (`L5`), and Kill Switch (`L6`) so one healthy layer never masks another broken layer.
> - **DPAPI**: Windows per-user OS encryption (`ProtectedData::Protect`) keeping your OpenAI Admin Key encrypted at rest on disk.
> - **Kill Switch (`423 bridge_paused`)**: Physical pause toggle in `/ui`, popup, and System Tray that blocks remote tool calls instantaneously.



![Agent Continue v6.3.0 End-to-End Architecture & Unified Security Gate](figures/agent-continue-architecture.svg)

*Download or edit source: [Architecture SVG](figures/agent-continue-architecture.svg) · [Editable Draw.io XML](figures/agent-continue-architecture.drawio)*

### Read the Architecture Diagram First (`① → ② → ③ → ④`)

1. **`① /ext/* loopback 39140..39150`**: The browser extension (`background.js` + `bridge-origin.mjs`) never hardcodes a single localhost port. Instead, `discoverBridgeOrigin()` probes `127.0.0.1:39140..39150`, validates the local pairing token (`X-Agent-Continue-Ext-Token`), and syncs the live Pause/Kill Switch and Computer Use policy state without leaking keys into extension storage.
2. **`② policy + mcp-stdio.env`**: Every Windows host operation flows through the 26-tool `agent-continue-windows-full-mcp` runtime (`native/desktop-commander/windows-full-mcp.mjs`). Bridge setup (`bridge/one-click-engine.mjs`) writes `AC_BRIDGE_POLICY_FILE` and `AC_BRIDGE_AUDIT_LOG` into `mcp-stdio.env` (`--env-file=...`), so OpenAI Tunnel stdio inherits the exact same `bridge/mcp-security.mjs` gate as Streamable HTTP.
3. **`③ Tunnel / OAuth / SSH -J`**: Allowed calls execute Windows PowerShell, bounded process sessions, filesystem mutations, Win32 UI Automation (`COMPUTER_USE_TOOLS`), or OpenSSH jump-host commands (`ssh_exec`, `research_ssh` reading `~/.ssh/config`) to reach private Linux/GPU clusters without exposing remote SSH ports to the public internet.
4. **`④ Kill Switch / Policy Reject` + Right Security Panel**: Whenever `paused === true`, the policy file is corrupt/unreadable (fail-closed), Computer Use is toggled off, or a tool targets blocked secrets (`.ssh` private keys, Chrome/Edge `Login Data`/`Cookies`, `.aws/credentials`, bridge secrets) or out-of-workspace paths, the shared decision tree in `mcp-security.mjs` stops execution before spawn and appends a redacted `blocked` record to `audit.jsonl`.

### System Functional Decomposition (Diagram Nodes 1–6)

| # | Component | Code Boundary (File & Symbol) | I/O & Wire Contract | Failure Mode Prevented |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **MV3 Background Scheduler** | `background.js`, `adapter.js`, `editor-commit.js` (`editorCommit`, `highRiskActionOptionPattern`) | Chrome `scripting` MAIN-world 3-phase `prepare -> observe -> commit` keyed by UUID `receiptBoundaryToken` (`Map <= 64`) | Duplicate submissions, React/ProseMirror composer overwrites, and destructive auto-clicks |
| **2** | **Dynamic Loopback Discovery** | `bridge-origin.mjs` (`discoverBridgeOrigin`), `connect.js`, `bridge/windows-bridge-cli.mjs` (`readLiveBridgePort`) | Probes `http://127.0.0.1:39140..39150/ext/status` with `X-Agent-Continue-Ext-Token`; validates live PID in `bridge-port.json` | Port-39140 collision lockout in `--cws-pure` and token exposure in `chrome.storage` |
| **3** | **HTTP / OAuth Control Plane** | `bridge/streamable-http-server.mjs`, `bridge/oauth-server.mjs`, `bridge/extension-pairing.mjs` | Local-only `/ui`, `/api/*`, `/ext/*` (`isStrictlyLocalRequest`); `/mcp` + `/oauth/*` PKCE `S256` with 10-try PIN lockout | Exposed operator UI through reverse proxies or unauthenticated redirect hijacks |
| **4** | **Unified MCP Security Gate** | `bridge/mcp-security.mjs` (`createSecurityGuard`, `evaluateToolCall`), `windows-full-mcp.mjs` (`startStdioServer`) | Hot-reloads `bridge-policy.json`; filters 8 `COMPUTER_USE_TOOLS` in `tools/list`; enforces `SENSITIVE_PATH_PATTERNS` on HTTP & `stdio` | Standalone OpenAI Tunnel `stdio` bypassing Kill Switch, CU toggle, or secret-path guards |
| **5** | **DPAPI Secret & Audit Store** | `bridge/one-click-engine.mjs` (`protectAdminKeyAtRest`), `bridge/bridge-events.mjs` | Encrypts key via DPAPI `ProtectedData::Protect(..., CurrentUser)` -> `secrets/openai-admin-key.dpapi`; writes redacted `audit.jsonl` | Plaintext OpenAI Admin Key persistence and bearer/pair secrets leaking into logs |
| **6** | **26-Tool Host & SSH Runtime** | `native/desktop-commander/windows-full-mcp.mjs` (`createWindowsFullMcpRuntime`, `SERVER_VERSION = '5.13.0'`) | **18 core** (shell/process/filesystem/multi-hop OpenSSH) + **8 toggleable** Win32 UIA Computer Use tools (`MAX_SESSIONS=32`, atomic `desktop-gui.lock`) | Unbounded child shells, leaked bridge tokens, concurrent GUI races, duplicate non-255 SSH retries, or public SSH exposure |

```json
// Shared HTTP + OpenAI Tunnel stdio policy contract (bridge-policy.json & mcp-stdio.env)
{
  "policy": { "paused": false, "computerUseEnabled": true },
  "stdioEnvFile": "AC_BRIDGE_POLICY_FILE=.../bridge-policy.json\nAC_BRIDGE_AUDIT_LOG=.../audit.jsonl",
  "auditEntry": { "toolName": "ssh_exec", "principal": "openai-tunnel-stdio", "status": "ok", "durationMs": 42 }
}
```

---

## Why Naive Browser Automation & Raw Tunnels Fail

A prototype of an autonomous assistant harness is easy to wire up in an afternoon—and surprisingly fast to fail in real multi-hour sessions:

1. **DOM click races duplicate or corrupt prompts**: Dispatching `element.value = ...` and `click()` in a background tab lets React/ProseMirror reconciliation overwrite prepared text, lose track of whether a prompt actually dispatched, or re-send after a delayed retry.
2. **Permissive "always allow" scripts click destructive actions**: Clicking the first affirmative button without semantic negative guards treats *"Merge and deploy"*, *"Push to main"*, or *"直接上线"* the same as *"Allow read_file"*.
3. **Hardcoded port `39140` + brittle `.vbs` startup wrappers lock users out**: A single conflicting local listener orphans Chrome Web Store `--cws-pure` clients, while UAC prompts or `wscript.exe` `.vbs` helpers get blocked by enterprise policies.
4. **Raw stdio servers skip HTTP middleware**: Guarding `/mcp` HTTP requests means nothing if `tunnel-client` spawns `windows-full-mcp.mjs` directly over stdin/stdout without reading `bridge-policy.json` or honoring Computer Use consent toggles.
5. **Unbuffered tunnel failover drops active sessions**: Immediately killing a working backup Quick Tunnel the instant a named tunnel emits a startup event severs in-flight tool calls during route propagation.

Each stage of Agent Continue v5.13.0 closes one of these failure modes cleanly (adding `L1–L6` layer isolation, `< 5s` live `/ext/self-test`, unknown `Mcp-Session-Id` `404` & OAuth DCR caps, `198.18.0.0/15` TUN Fake-IP diagnostics, Layer-3 Auto-Unblock policy gating, Dual Scheduler/Agent status separation, transport-only multi-hop SSH fallback, Chromium `host_permissions` `POST /ext/*` loopback compatibility, `/ui` 9-browser fleet & batch pairing, 13-channel browser launch support, OAuth `offline_access` + MCP `2026-07-28` tracing, Zero-CF Tailscale Funnel priority, atomic `desktop-gui.lock` GUI serialization, opt-in local/LAN MCP federation, and Per-Monitor DPIv2 Windows CUA upgrades).

---

## Stage 1: Atomic Shadow DOM Commit & Safe Auto-Allow Guardrails

Instead of simulating clipboard paste or stealing OS tab focus, [`editor-commit.js`](../editor-commit.js) executes `editorCommit()` in three explicit phases (`prepare`, `observe`, `commit`) bounded by an absolute deadline and page-identity lock (`pageGuard()`). Each candidate delivery binds a UUID `receiptBoundaryToken` in a bounded `Map` (`Symbol.for('agent-continue.editor-commit.v1')`, capped at 64 entries) so delayed replies cannot double-fill a composer or submit twice after manual user intervention.

On the confirmation side, [`adapter.js`](../adapter.js) runs strict precedence before synthetic choice clicking:

- `exactDenyTerms` and `sentenceDenyPattern` are classified **before** `highRiskActionOptionPattern` so explicit denials like *"暂不发布"* cleanly register as `kind: 'deny'` (`priority: 0`).
- `highRiskActionOptionPattern` explicitly rejects multi-word high-risk phrases (`merge and...`, `deploy and...`, `push and...`, `publish and...`, `delete and...`, `直接上线`, `先修复再上线`) from auto-click candidates.
- `findDotChoicePrompt()` re-applies `!highRiskActionOptionPattern.test(...)` when evaluating single-option cards so fallback UI buttons cannot bypass `classifyOptionText()` filters.

```text
Candidate button text
  ├─ matches exactDenyTerms / sentenceDenyPattern? ──▶ classify as deny (never auto-allow)
  ├─ matches highRiskActionOptionPattern?            ──▶ return null (require human click)
  └─ safe tool-approval option                       ──▶ bounded priority selection
```

---

## Stage 2: Zero-UAC Reboot Watchdog & `39140..39150` Port Fallback

Long-running local bridges die when a developer restarts Windows, logs off, or runs a conflicting daemon on port `39140`.

In [`bridge/Install-WindowsBridge.ps1`](../bridge/Install-WindowsBridge.ps1), installation adapts cleanly to privilege level without triggering UAC elevation dialogs:

- **Elevated sessions** register an OS-level Scheduled Task triggered at both `AtLogOn` and `AtStartup`.
- **Standard non-admin sessions** register a user-scoped Scheduled Task (`New-ScheduledTaskPrincipal -LogonType Interactive -RunLevel Limited`) with `RestartInterval = 1 minute` and `RestartCount = 999`, launching the Node daemon directly via hidden PowerShell/pwsh (`-WindowStyle Hidden`)—eliminating legacy `wscript.exe` `.vbs` wrappers—and falling back silently to a user Startup `.lnk` shortcut only when Task Scheduler policy forbids registration.

At runtime, [`bridge/windows-bridge-cli.mjs`](../bridge/windows-bridge-cli.mjs) records the bound port and PID in `%LOCALAPPDATA%\AgentContinueBridge\bridge-port.json` (`readLiveBridgePort()` validates both port bounds `1024..65535` and `isProcessAlive(pid)`). Both [`bridge/Install-AgentContinue-Bridge.cmd`](../bridge/Install-AgentContinue-Bridge.cmd) and the extension's [`bridge-origin.mjs`](../bridge-origin.mjs) resolve the active port across `127.0.0.1:39140..39150`, including inside `--cws-pure` Chrome Web Store builds via segment-safe origin helpers allowed in `optional_host_permissions` and `connect-src`.

Meanwhile, `onInstalled` (`reason === 'update'`) in [`background.js`](../background.js) avoids nagging users after silent extension updates: auto-opening `connect.html` is skipped on non-Windows platforms, for pure scheduler users who never paired a local bridge, and whenever `payload?.security?.paused === true`, reserving automatic tab surfacing for fresh installs or unexpectedly disconnected active Windows Bridges.

---

## Stage 3: Dual Transport & `120s` Failover Stand-Down Cooldown

![Agent Continue v6.3.0 Dual Transport, DPAPI Secrets & Failover Recovery](figures/agent-continue-transport-recovery.svg)

*Download or edit source: [Transport & Recovery SVG](figures/agent-continue-transport-recovery.svg) · [Editable Draw.io XML](figures/agent-continue-transport-recovery.drawio)*

### Read the Transport & Recovery Diagram First (`① → ② → ③ → ④`)

1. **`① Tunnel stdio · OAuth 2.1`**: ChatGPT / Your Dot connects over the pinned OpenAI Official Tunnel (`openai/tunnel-client` `v0.0.22`, SHA-256 verified), while Google Gemini, Anthropic Claude, and personal ChatGPT accounts connect over MCP `2025-11-25` Streamable HTTP backed by a Cloudflare Worker + SQLite Durable Object WebSocket Hibernation relay (`bridge/worker-relay-client.mjs`, OAuth 2.1 PKCE `S256`).
2. **`② DPAPI + mcp-stdio.env + Watchdog`**: On boot or restart, the host watchdog decrypts the stored OpenAI Admin Key with Windows DPAPI (`ProtectedData`), populates `mcp-stdio.env`, sets `mcp.stdio_send_initialized_notification: true` (preventing MCP HTTP `409` initialization failures), and monitors tunnel health.
3. **`③ 39140..39150 Bind & Standby`**: The Bridge binds cleanly within `39140..39150`, publishes `bridge-port.json`, and keeps the backup Quick Tunnel in synchronized `standby` ready for instant promotion.
4. **`④ Primary Outage -> Failover` + Right Recovery Panel**: When the primary Named Tunnel or Worker Relay drops while `paused == false`, `triggerAutoFailoverIfReady()` promotes the backup `cloudflared` Quick Tunnel. When the primary recovers, `standDownAutoFailoverIfActive()` in [`bridge/public-endpoint.mjs`](../bridge/public-endpoint.mjs) waits `failoverStandDownDelayMs` (`120000` ms / **120 seconds**) before calling `performStandDownAutoFailover()`—giving in-flight MCP calls and DNS caches time to drain smoothly instead of severing active clients. If `paused === true`, `stopManagedOnlyForPause()` tears down managed tunnels immediately and stays fail-closed.

### Transport & Self-Heal Decomposition (Diagram Nodes 1–6)

| # | Subsystem | Implementation Module | State / Timing Invariant | Recovery Boundary |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Multi-Client AI Ingress** | `bridge/streamable-http-server.mjs`, `bridge/oauth-server.mjs` | Negotiates MCP `2024-11-05`..`2025-11-25` & OAuth 2.1 PKCE `S256` (`24h` access / `30d` refresh) | Rejects unallowlisted `redirect_uri` hosts and locks PIN auth after 10 failures (`10m`) |
| **2** | **OpenAI Tunnel Supervisor** | `bridge/tunnel-supervisor.mjs`, `bridge/one-click-engine.mjs` | SHA-256 verifies `tunnel-client v0.0.22`; forces `stdio_send_initialized_notification: true` | Unprotects `openai-admin-key.dpapi` on Windows; kills orphan duplicate tunnel processes |
| **3** | **DO WebSocket Relay Client** | `bridge/worker-relay-client.mjs` | Outbound WSS `/relay/connect` with `256 KiB` chunks (`MAX_RELAY_BODY_BYTES = 8 MiB`) | Propagates `req_cancel` on client abort and enforces `403` proxy isolation headers |
| **4** | **Backup Quick Tunnel & Cooldown** | `bridge/public-endpoint.mjs` (`createPublicEndpointManager`) | Promotes backup Quick Tunnel on outage; enforces `failoverStandDownDelayMs = 120000` | Prevents active MCP tool-call teardown during primary tunnel recovery propagation |
| **5** | **Zero-UAC Reboot Watchdog** | `bridge/Install-WindowsBridge.ps1` | Non-admin `AtLogOn Interactive` task (`RestartInterval=1m`, `RestartCount=999`, hidden `pwsh`) | Eliminates `.vbs` wrapper blocks; silent `.lnk` fallback only on Task Scheduler denial |
| **6** | **OS & Bridge-Aware Update Gate** | `background.js` (`probeLocalBridgeState`), `bridge/windows-bridge-cli.mjs` | Reads `bridge-port.json` across `39140..39150`; checks `paused` fail-closed before UI open | Stops opening `connect.html` on macOS/Linux, pure-scheduler installs, or paused bridges |

On the Cloudflare Workers Free-Plan transport path, [`bridge/worker-relay-client.mjs`](../bridge/worker-relay-client.mjs) pairs WebSocket hibernation with deterministic chunked framing (`MAX_RELAY_CHUNK_BYTES = 256 * 1024`, `MAX_RELAY_BODY_BYTES = 8 * 1024 * 1024`) so large MCP responses traverse edge hibernation safely without hitting frame size limits.

---

## Stage 4: Stdio Security Parity (`mcp-security.mjs`), Windows DPAPI & `<5s` Bounded Self-Test

By v5.6.0+, unifying HTTP and OpenAI Tunnel stdio eliminated standalone subprocess policy drift; **v5.9.1** completes protocol hardening across [`bridge/mcp-security.mjs`](../bridge/mcp-security.mjs) and [`bridge/streamable-http-server.mjs`](../bridge/streamable-http-server.mjs) with canonical `L1–L6` observability and bounded live probing:

![Agent Continue v6.3.0 L1-L6 Health Model & Bounded /ext/self-test Sequence](figures/agent-continue-l1-l6-selftest.svg)

*Download or edit source: [L1–L6 Self-Test SVG](figures/agent-continue-l1-l6-selftest.svg) · [Editable Draw.io XML](figures/agent-continue-l1-l6-selftest.drawio)*

- **Default Stdio Enforcement & `404` Session Hygiene**: [`native/desktop-commander/windows-full-mcp.mjs`](../native/desktop-commander/windows-full-mcp.mjs) (`SERVER_VERSION = '5.13.0'`) imports `createSecurityGuard` and `annotateToolDefinition` from `../../bridge/mcp-security.mjs`. `createWindowsFullMcpRuntime()` keeps `enforceSecurity` opt-in (`false` by default) so `streamable-http-server.mjs` never double-audits HTTP calls, while `startStdioServer()` enables `enforceSecurity: runtimeOptions.enforceSecurity !== false` automatically. Meanwhile Streamable HTTP enforces a 2h idle TTL, 256-session cap, HTTP `404` on unknown/expired `Mcp-Session-Id`, max 64 OAuth DCR clients + per-minute DCR rate limits, and `< 5s` `POST /ext/self-test` & `POST /api/self-test` verification across `L1–L6` (`unauth: 401`, live `echo` + `windows_status`, optional `publicDiscovery`, revoked Bearer `401`, and transient `423` Kill Switch verification restored safely in `finally`).
- **Zero-Secret Env Handoff**: `resolveStdioSecurityPaths()` reads `AC_BRIDGE_POLICY_FILE` and `AC_BRIDGE_AUDIT_LOG` (written by `bridge/one-click-engine.mjs` into `mcp-stdio.env`, or resolved relative to `[\\/]app[\\/]native[\\/]desktop-commander$` / `POLICY_IMMUTABLE_RELEASE_DIR_RE` `/[\\/]releases[\\/][^\\/]+[\\/]native[\\/]desktop-commander$/i` if invoked standalone). Sensitive installer secrets (`OPENAI_ADMIN_KEY`, `CLOUDFLARED_TOKEN`, `RELAY_SECRET`, etc.) are stripped from child environments via `STRIPPED_ENV_PATTERN`.
- **Unified Decision Gate**:
  1. `syncPolicyFromDisk()` hot-reloads `bridge-policy.json`; parse or lstat failures fail closed (`paused = true`, `computerUseEnabled = false`).
  2. When `!computerUseEnabled`, all 8 `COMPUTER_USE_TOOLS` are hidden from `tools/list` and blocked with `computer_use_disabled`.
  3. Filesystem and shell calls validate normalized `realpathSync.native()` paths and commands against `SENSITIVE_PATH_PATTERNS` / `SENSITIVE_SHELL_PATTERNS` (blocking `.ssh` keys, `.aws/credentials`, `.azure/accessTokens.json`, `.npmrc`, `.git-credentials`, browser `Login Data`/`Cookies`, and `AgentContinueBridge` secrets/logs) plus workspace boundaries when `fullAccess` is false.
  4. Allowed calls run and log `{ status: 'ok' | 'error', durationMs }` into `audit.jsonl`; blocked calls log `'blocked'` with `sanitizeAuditString()` redaction and return a sanitized error.

For OpenAI Admin Key storage during one-click setup, `protectAdminKeyAtRest()` and `unprotectAdminKeyAtRest()` in [`bridge/one-click-engine.mjs`](../bridge/one-click-engine.mjs) encrypt credentials with Windows DPAPI `[Security.Cryptography.ProtectedData]::Protect(..., CurrentUser)` into `secrets/openai-admin-key.dpapi` (removing any legacy `openai-admin-key.txt` plaintext file and applying restrictive ACLs).

---

## Stage 5: Cold Verification & Clean Multi-Target Packaging

Release correctness is enforced mechanically before any archive or tag ships:

- **Isolated Distribution Builds**: [`scripts/package.py`](../scripts/package.py) emits four distinct, allowlist-audited ZIP bundles—`agent-continue-5.13.0.zip` (full unpacked, excluding legacy bloat), `agent-continue-5.13.0-cws-store.zip` (zero `nativeMessaging`, strict `self` CSP + `127.0.0.1:39140..39150` fallback), `agent-continue-5.13.0-firefox.zip` (Firefox 140.0+ MV3 manifest), and `agent-continue-windows-bridge.zip` (bundling `bridge/mcp-security.mjs`, `bridge/upstream-mcp-federation.mjs`, and `native/bootstrap/ssh-preflight.mjs`), guarded by automated `scripts/check_version_parity.py` parity checks.
- **Headed Chromium + Workflow Verification**: CI and local verification combine headed Playwright suites (`TEST_HEADED=1`), `npm run check`, `test_package.py`, `test_release_source.py`, and `test_windows_release_workflow.py` (which verifies `.github/workflows/release.yml` calls `prepareCompatibilityPayload()` before `npm run check` and `scripts/package.py` so tagged releases generate `SHA256SUMS` cleanly without `dist/` workspace pollution).

---

## Opt-In MCP Federation, Windows CUA Upgrades, Multi-Browser Pairing & Layer-3 Auto-Unblock (`v5.13.0`)

In **v5.13.0**, Agent Continue delivers the **Spartina MCP Federation & Windows CUA** milestones ([`docs/SPARTINA-MCP-FEDERATION.md`](SPARTINA-MCP-FEDERATION.md)): opt-in local/LAN upstream MCP federation (`bridge/upstream-mcp-federation.mjs`, `%LOCALAPPDATA%\AgentContinueBridge\upstream-mcps.json`, SSRF/DNS/redirect guards, `<upstreamId>__<toolName>` namespacing, circuit breaker, OAuth/Kill Switch `423`/workspace read-only/`taskId`/`audit.jsonl` inheritance, `GET /api/federation`, and the read-only `/ui` card), Windows CUA upgrades (`EnablePerMonitorDpiV2`, `scaleToSource`, `resolveDesktopMouseCoordinates` across `virtual_px`/`normalized_1000`/`screenshot_px`, semantic `target` UIA selection with `ControlViewWalker` + `InvokePattern`/`TogglePattern`/`ScrollItemPattern`, stepped `drag`, `scrollAxis: 'horizontal'`, and `verifyState` `titleSha256` receipts), and validated `PUBLIC_ORIGIN` forwarding in `agent-continue-relay` for custom domains. This builds directly on **v5.12.2** (OAuth `offline_access`, RFC 6750/8414 hardening, MCP `2026-07-28` tracing, Zero-CF Tailscale Funnel onboarding priority, dedicated Firefox MV3 unpacked kit), **v5.12.1** (`/ui` 9-browser fleet visibility, dynamic batch-pairing banner, `/ui` `dot-2`..`dot-9` profile aliases, 13-channel `desktop_browser_open`), **v5.12.0** (loopback `POST /ext/*` for Chromium MV3 `host_permissions`, gated local `isPrivilegedExtensionGet` backwards compatibility for `v5.11.1`, **32** retained extension tokens, **1..16** browser batch pairing codes, `browser-fleet` CLI discovery, and atomic `desktop-gui.lock`), **v5.11.1** (`CORE_RELEASE_ENTRYPOINT_FILES` and standalone `ssh-preflight.mjs` bundling), and **v5.11.0** (universal `taskId`, 4 MiB `audit.jsonl` rotation, atomic `write_file(mode: 'create_only')`, jump-aware `resolveJumpRoutes()`, three-state continuity diagnostics, `HOST_SUPPORT_MATRIX`, and `docs/FORGE-INTERFACE.md`).

Beyond Layer-2 tool approvals, long autonomous coding sessions often stall on multi-option structured decision cards (for example, choosing between a local fallback tool, continuing investigation, waiting for an external credential, or bundling a production release) while the scheduler itself still shows `Running`. Carried forward from v5.10.0 into **v5.13.0**, both the browser-side decision loop and the Windows SSH transport loop stay unified:

1. **Fail-Closed Layer-3 Auto-Unblock & Closed-Loop Verification (`config.js`, `content.js`, `adapter.js`, `background.js`)**:
   - `DEFAULT_DECISION_POLICY` defaults every capability to off (`enabled: false`, `releasePolicy: 'ask'`, `blockOtherAccountSubmit: true`).
   - Hard guards run first: CAPTCHA/2FA (`captcha-required`), OAuth/login (`oauth-required`), binding consent/TOS or destructive/payment prompts (`decision-blocked-safety`), bundled release choices under `releasePolicy: 'ask'` (`blocked-release-bundled`), and submitting to another user's signed-in account (`blocked-other-account`) execute **zero clicks**.
   - Matched choices receive a **one-shot click** keyed by a content-free 32-bit FNV-1a `decisionFingerprint` (no raw chat text or option strings stored in state or schema 7 exports), followed by bounded verification (`decision-detected -> policy-matched -> action-executed -> decision-dismissed / agent-resumed / progress-observed`, or `action-executed-but-still-blocked` raising attention instead of double-clicking).
2. **Dual Scheduler & Agent Status Console (`popup.html`, `popup.js`, `i18n-*.js`)**:
   - The popup renders **Scheduler state** (`Running` / `Paused` / `Idle`) separately from **Agent runtime state** (`agentStatus` across `working`, `waiting-decision`, `verifying-recovery`, `still-blocked`, `waiting-auth`), surfacing a live wait timer and localized `policyOutcome` banner whenever attention is needed.
3. **Transport-Only Multi-Hop SSH Fallback & `taskId` Correlation (`native/desktop-commander/windows-full-mcp.mjs`)**:
   - `ssh_exec` and `research_ssh` accept up to 4 validated `fallbackJumpHosts` (deduplicated, skipping `jumpHost`, validated pre-spawn against option injection) and an optional `taskId` (`^[A-Za-z0-9._:-]{1,128}$`).
   - Fallback hops trigger **only** on pure SSH transport/connect failure (`res.exitCode === 255 || res.timedOut === true`) within the remaining timeout budget, **never** on non-255 remote command exits (`1..254`) so remote mutations cannot execute twice. Calls return `routeUsed`, `attemptedRoutes`, `fallbackUsed`, and `taskId`, while writing sanitized `taskId` into `audit.jsonl`.

---

*Explore next: [Architecture Diagram Source (Draw.io)](figures/agent-continue-architecture.drawio) · [Transport & Recovery Diagram Source (Draw.io)](figures/agent-continue-transport-recovery.drawio) · [L1–L6 Self-Test Source (Draw.io)](figures/agent-continue-l1-l6-selftest.drawio) · [Multi-Assistant Guide](ASSISTANTS.md) · [Windows Bridge Reference](../bridge/README.md) · [Interactive Web Edition](https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html)*
