# Agent Continue (`v6.8.7`)

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-light.svg">
  <img alt="Agent Continue: Multi-Tab Browser Scheduler and Windows MCP Bridge" src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg" width="100%">
</picture>

[![GitHub Release](https://img.shields.io/github/v/release/Spartina-Technology/agent-continue?style=flat-square&logo=github&color=002FA7)](https://github.com/Spartina-Technology/agent-continue/releases/latest)
[![Release version 6.8.7](https://img.shields.io/badge/Release_Version-v6.8.7-002FA7?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/manifest.json)
[![Extension CI](https://img.shields.io/github/actions/workflow/status/Spartina-Technology/agent-continue/test.yml?branch=main&style=flat-square&logo=githubactions&label=CI&color=0a0a0a)](https://github.com/Spartina-Technology/agent-continue/actions/workflows/test.yml)
[![Chrome · Edge · Firefox](https://img.shields.io/badge/Browsers-Chrome_%C2%B7_Edge_%C2%B7_Firefox-002FA7?style=flat-square&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga)
[![MCP 2025-11-25](https://img.shields.io/badge/MCP-2025--11--25_Streamable_HTTP-0a0a0a?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md)
[![OpenAI Tunnel](https://img.shields.io/badge/OpenAI_Tunnel-v0.0.22_Official-002FA7?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-525252?style=flat-square)](LICENSE)

<p>
  <strong>English</strong> · <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/README.zh-CN.md">简体中文</a> ·
  <a href="https://spartina-technology.github.io/agent-continue/">Public Guide</a> ·
  <a href="https://1235357.github.io/projects/agent-continue.html">Case Study</a> ·
  <a href="https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga">Chrome Web Store</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/releases/latest">Releases</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/TROUBLESHOOTING.md">L1–L6 Troubleshooting</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md">Privacy</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md">Security</a>
</p>
</div>

**Schedule prompts across several chats, or let a client read a file on your Windows PC.** The browser extension handles scheduling on its own. Pair the Windows Bridge when you need a local tool.

[Choose a setup](https://spartina-technology.github.io/agent-continue/) · [Follow a failed request](https://1235357.github.io/projects/agent-continue.html)

> [!NOTE]
> **v6.8.7 verification boundary:** Local health (`/readyz -> 200`) and `POST /ext/self-test` confirm the Bridge daemon is running on your PC, not that a remote chat client can read your files. On `connect.html`, use **Verify client read** to write a one-time marker inside one authorized directory and confirm ChatGPT and Your Dot read it separately. See [`bridge/README.md#workspace-read-check`](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md#workspace-read-check).

## 1. Five chats are due. Which three can start?

Run the [scheduler tests](https://github.com/Spartina-Technology/agent-continue/blob/main/tests/task-pool-tests.mjs) from the source checkout with Node.js 22.13 or newer. No browser session is needed.

```sh
node --test tests/task-pool-tests.mjs
```

The first batch picks ChatGPT A, Gemini and Claude. ChatGPT B and Your Dot share `chatgpt.com` with A, so each waits for a free slot and at least **1.2 seconds** between starts on that site. One profile can track **8 tabs** and dispatch up to **3** at once. [Quiet hours](https://github.com/Spartina-Technology/agent-continue/blob/main/background.js#L6391-L6405) can still stop a selected prompt before it reaches the chat.

![ChatGPT A, Gemini and Claude are selected. ChatGPT B and Your Dot wait because they share an origin with A.](https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/figures/agent-continue-scheduler.svg)

*Editable source: [`docs/figures/agent-continue-scheduler.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-scheduler.drawio) · Implementation: [`task-pool.js`](https://github.com/Spartina-Technology/agent-continue/blob/main/task-pool.js).*

## 2. Can the client read my file?

A local `/readyz` reply and `POST /ext/self-test` cover the Bridge on the PC. To check the path from the chat, choose **Verify client read**. Give the client the temporary file path, then compare its reply with the local marker. Repeat with a fresh file for each client. [Read-check steps](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md#workspace-read-check) · [L1–L6 diagnostics](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/TROUBLESHOOTING.md)

<p align="center">
  <img src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/figures/agent-continue-architecture.svg" alt="Agent Continue v6.8.7 End-to-End Architecture and Unified Security Gate" width="100%"/>
</p>

*Editable diagrams: [`agent-continue-architecture.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-architecture.drawio) · [`agent-continue-transport-recovery.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.drawio) ([`SVG`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.svg)) · [`agent-continue-l1-l6-selftest.svg`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-l1-l6-selftest.svg) · Notes: [`docs/ENGINEERING-BLOG.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md) · [`Web Edition`](https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html) · [`L1–L6 Recovery`](https://1235357.github.io/agent-delivery-handbook/notes/blog-ac-03-l1-l6-recovery.html).*

| Layer | Boundary | Live Probe & Fail-Closed Guarantee |
| :---: | :--- | :--- |
| **`L1`** | **Browser & Scheduler** | Checks optional loopback permission, pairing token, multi-tab pool state, and safety-qualified decision-card rules (`0` clicks on OAuth/2FA/CAPTCHA/payment). |
| **`L2`** | **Supervisor & Watchdog** | Separates launcher `supervisorPid` from pinned Bridge child `pid` across `bridge-port.json` (`127.0.0.1:39140..39150`). |
| **`L3`** | **Tunnel & HTTPS Relay** | Requires live `openai/tunnel-client v0.0.22` (`tunnelHealth.ready`) or active OAuth 2.1 HTTPS relay (Cloudflare Workers / Named Tunnel / Tailscale Funnel). |
| **`L4`** | **Identity & OAuth 2.1** | Verifies DPAPI key custody, paired browser tokens (`403` when stale), PKCE `S256` tokens, DCR cap (`<= 64`), and PIN lockout. |
| **`L5`** | **26-Tool MCP Round-Trip** | `POST /ext/self-test` verifies `initialize` → `echo` nonce + `windows_status`, unauthenticated `401`, and unknown `Mcp-Session-Id` `404`. |
| **`L6`** | **Kill Switch & Audit** | System Tray or `/ui` Pause returns `HTTP 423` (`bridge_paused`) and logs redacted security events to `bridge-events.jsonl` and `audit.jsonl`. |

<details>
<summary>Why did the Bridge report 404 when the server logged 400?</summary>

In v6.8.4, a second session rejection always appeared as 404. Since `9dde5ce` (shipped in `v6.8.5` and `v6.8.6`), the Bridge reports the final upstream status code after one session retry. If a tool call gets 404 and the fresh session gets 400 with "Session not found", look for **400** in the server log.

Run this local test from the repository root with Node 22.13+. It checks all four pairs of 400 and 404 against a simulated upstream, including the two that v6.8.4 misreported.

```sh
node --test --test-name-pattern="a second session rejection" bridge/upstream-mcp-federation.test.mjs
```

</details>

### Key `v6.6`–`v6.8.7` Runtime Changes ([`CHANGELOG.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/CHANGELOG.md))

| Version | Shipped Mechanism |
| :--- | :--- |
| **`v6.8.7`** | **Fix Swapped `install-bridge.ps1` Asset & Add Anti-Swap Guard**: restores the true `13,336 B` pure-ASCII `bridge/install-bridge.ps1` bootstrapper (fixing Win+R `iex` `Path` null error from `v6.8.3`–`v6.8.6`), adds `BRIDGE_DIRECT_IEX_UNSUPPORTED` guard to `Install-WindowsBridge.ps1`, adds `--check-dist` to `check_version_parity.py` and `release.yml`, and adds PS 5.1 `iex` regression tests. |
| **`v6.8.6`** | **No-Composer TDZ Fix, Zero-PII Pre-Write Telemetry & Live `/ui` Locale Sync (`adc2756`)**: hoists `tryBuildUnclickableRoutineFallback` above `if (!initial)`, adds closed-set `prewrite-stage:*`/`prewrite-err:*`/`summary.exceptionByKind`, sanitizes `incidentLogs`, guards `pingDialogObserver`, and re-renders cached `#browserPolicyCard` previews live across EN ↔ ZH. |
| **`v6.8.5`** | **Pre-Write `unknown` Guard, Log Hygiene & Auto-Update (`487e259` + `9dde5ce`)**: iterative `extractOptionText`, retryable `composer-unavailable` on zero-side-effect pre-write errors, blank-URL `recoverAdmission` skip with `2s→15s` backoff, persisted `lastMemWarnAt` cooldowns, seeded `bridge-launcher` auto-update generation, flapping SSH warn dedup (`4s/8s` floor), opt-in `/ui` `#browserPolicyCard`, and final upstream MCP rejection code after one session retry. |
| **`v6.8.4`** | **Gemini Approval Deadlock & `keepWarm` Persistence (`0300608`)**: clears stale `lastTakeoverToken` on confirmed normal sends, unmasks `approval-unclickable-sent`, persists `activeKeepWarmTabs` in `storage.session`, adds `verifyMcpToolsHandshakeAsync` (fixes `failed=mcp`), captures sanitized SSH `stderr` (`<= 256 B`), and recovers strict HTTP `400` expired MCP sessions. |
| **`v6.8.3`** | **Self-Healing SSH Tunnel Supervisor** (`bridge/upstream-mcp-federation.mjs`): manages loopback `-L 127.0.0.1:<port>:...` tunnels from `upstream-mcps.json` (`windowsHide: true`, argv-validated), adopts `external_listening` ports, reconnects with `2s → 60s` backoff, and resets circuit breakers on connect. |
| **`v6.6.0–6.8.2`** | **Gemini Agent ("Vega"), Resource Coordinator & Browser Governor**: fail-closed Quill `pre-html` batching with `50 ms` rollback, split-brain SW reload (`swVersion` vs `BUNDLE_VERSION`), `.grok.com`/`.x.ai` OAuth redirects, `normal`/`constrained`/`severe` host pressure hysteresis (`POST /ext/resource-lease`), SPA route promotion, read-only Chrome/Edge/Firefox `HKCU` & Process Lasso detection, `planToken` preview → confirm → 10-slot rollback, and `403 workspace_read_only` guard. |

## 3. Quick Start & Distribution Matrix

| Edition | Release Artifact | Best Fit |
| :--- | :--- | :--- |
| **Product A · CWS Pure / Firefox** | `agent-continue-6.8.7-cws-store.zip` / `agent-continue-6.8.7-firefox.zip` | Browser-only prompt scheduling (`0` `nativeMessaging`, install from [Chrome Web Store](https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga) or [`LOAD-UNPACKED.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/LOAD-UNPACKED.md)). |
| **Product B · Windows Bridge** | `agent-continue-windows-bridge.zip` / `install-bridge.ps1` | Reboot-persistent `26`-tool Windows + OpenSSH MCP daemon (`AtLogOn`/`AtStartup` Task Scheduler, System Tray Kill Switch). |
| **GitHub Full Edition** | `agent-continue-6.8.7.zip` | Unpacked extension + local Bridge lifecycle pairing. |

### One-Command Windows Bridge Install (No Git or Manual Node Setup Required)

```powershell
irm https://github.com/Spartina-Technology/agent-continue/releases/latest/download/install-bridge.ps1 | iex
```

The installer checks Node.js `>= 22.13.0` and `ssh.exe`, downloads and SHA-256 verifies `openai/tunnel-client v0.0.22`, registers the supervised Task Scheduler daemon (`bridge-launcher.mjs start --supervisor`), runs `tunnel-client doctor --json`, and opens `http://127.0.0.1:39140/ui`.

| Connection Scenario | Transport Flag / Path | Cloudflare Account? | OpenAI Admin Key? |
| :--- | :--- | :---: | :---: |
| **Single ChatGPT / Dot workspace** | Default Official OpenAI Tunnel (`v0.0.22`) | No | `sk-admin-...` |
| **Multi-account ChatGPT / Gemini / Claude** | `-Mode tailscale` ([Tailscale Funnel](https://tailscale.com/download/windows) `https://<pc>.ts.net/mcp`) | No | No |
| **1-minute ephemeral trial** | `-Mode cloudflare` (`*.trycloudflare.com` Quick Tunnel) | No | No |
| **Permanent `$0` edge URL (`workers.dev`)** | [`Spartina-Technology/agent-continue-relay`](https://github.com/Spartina-Technology/agent-continue-relay) (OAuth 2.1 + PKCE `S256`) | Free tier | No |

> [!CAUTION]
> **Manual full-access Bridge installs are not a sandbox.** Once authorized, a client can run PowerShell, manage files, and use `~/.ssh/config` hosts under your Windows user account. Guided read-only installs expose only `read_file` for one chosen folder. `bridge/mcp-security.mjs` blocks `.ssh` private keys, browser `Cookies`/`Login Data`, `.aws/credentials`, and Bridge secret files, and the System Tray Kill Switch (`423`) stays active at all times.

## 4. Built-In 26-Tool Surface (`18` Core + `8` Toggleable Desktop)

| Category | Scope | Tools | Runtime Boundary |
| :--- | :---: | :--- | :--- |
| **PowerShell & Status** | Core (`3`) | `echo`, `windows_status`, `windows_powershell` | UTF-8 multiline PowerShell (up to `3600s`), works while screen is locked. |
| **Interactive PTY / Processes** | Core (`5`) | `start_process`, `interact_with_process`, `read_process_output`, `list_processes`, `kill_process` | Persistent REPLs, builds, and long-running sessions across turns. |
| **Filesystem** | Core (`8`) | `read_file`, `write_file`, `edit_file`, `create_directory`, `list_directory`, `move_file`, `stat_file`, `search_files` | Workspace-scoped or full-account access with sensitive-path blocklist. |
| **OpenSSH Jump-Host** | Core (`2`) | `ssh_exec`, `research_ssh` | Uses `~/.ssh/config` + `fallbackJumpHosts` retry on connect error (`255`/timeout only). |
| **Desktop Computer Use (CUA v2)** | **Opt-In (`8`)** | `desktop_screenshot`, `desktop_list_windows`, `desktop_focus_window`, `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, `desktop_clipboard`, `desktop_browser_open` | Requires unlocked desktop + explicit toggle; `axtree` diffs, `s<ver>:e<idx>` `elementToken`, UIA password redaction, and `PostMessageW` background clicks (`hotkey`/`drag` fail closed in `background` mode). |

<details>
<summary><strong>Supervised 24-Hour Auto-Update, Rollback &amp; Opt-Out</strong></summary>

- **Default cadence:** Supervised installs check GitHub Releases `5` minutes after child readiness and every `24` hours thereafter (`AC_BRIDGE_AUTO_UPDATE=0` or `"disabled": true` in `auto-update-control.json` disables it). Existing `5.x` installs require one manual `v6` installer run to install the immutable `launcher/` shims.
- **Integrity &amp; idle handoff:** Downloads only `agent-continue-windows-bridge.zip` + `SHA256SUMS` from formal `vX.Y.Z` releases, verifies checksums and manifest versions, stages under `releases/`, and switches only when `upgradeBlockers` is empty. Pre-commit tunnel or startup failure rolls back to the previous release pointer via `upgrade-transaction.json`.
- **Extension channels:** Chrome Web Store installs update natively; unpacked local installs can register once via `POST /api/extension-dir` for Bridge-verified single-reload updates while idle.

</details>

<details>
<summary><strong>Scheduler Composer Rules, Decision Cards, Local File Import &amp; Schema 8 Privacy</strong></summary>

- **Deterministic composer &amp; non-replay policy:** Narrows to non-overlay editors, replaces unsent text on scheduled start, and during persistent delivery allows nonempty readable prepared composer text to be adopted after normalization rather than refilling repeatedly; confirmation requires a matching new user-message marker using approximate and partial text matching. Terminal unknown results are never replayed; in `queue-loop`, an item reaching the receipt stage advances once and logs `unconfirmed` without incrementing confirmed sends.
- **Decision cards &amp; ChatGPT connector refresh:** Auto-decision clicks the first safety-qualified option in top-to-bottom visual order (once per card fingerprint) while leaving login, 2FA, CAPTCHA, payment, and destructive prompts human-only. On authorized full-access installs, `toolApprovalMode: 'auto'` sets explicit read-only MCP annotations; pair with ChatGPT **Settings → Plugins / Connectors → Permissions → Allow all actions** (global + connector) where workspace policy permits. When tool schemas change, restart the local MCP host, open Plugins in ChatGPT, select **Refresh** on the existing connection, and verify the updated tools in a new conversation; do not add a duplicate custom MCP server.
- **Offline file import &amp; Schema 8 diagnostics:** Bundles PDF.js locally for `.txt`, `.md`, `.html`, `.docx` (`<= 5 MiB`), and text `.pdf` (`<= 100` pages, `20s` cap). Manual Schema 8 diagnostic exports (replacing historical v2.2.1 schema 3) use relative millisecond timings and omit prompts, chat text, file paths, and keys (`telemetryEnabled: false`); a `timing-probe` entry retains `kind`, `status`, numeric `durationMs` / `firstMs`, and boolean `hidden`, `ok`, and `allowed` flags. Details: [`PRIVACY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md), [`SECURITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md), [`docs/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/README.md), [`docs/ASSISTANTS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md).

</details>

<details>
<summary><strong>Read-only check prompt for a local coding assistant</strong></summary>

```text
Check the installed Agent Continue Windows Bridge without installing software or changing pause, configuration, sign-in or network state.
1. Run status with the installed launcher. If absent, report the version as unconfirmed. Do not substitute an installation command.
2. Check the running package, selected package, login registration, workspace restrictions and official tunnel separately. Omit secrets and private paths.
3. Report the actual tool scope. A restricted workspace does not require desktop permissions. Stop for account review when the profile changes.
4. Local health and self-test are not client reads. Do not read the marker on the client's behalf or repeat unconfirmed requests.
```

</details>

## Maintainer & License

Maintained by **Zhentong (Tony) Ye** ([Portfolio](https://1235357.github.io/) · [LinkedIn](https://www.linkedin.com/in/tony-zhentong-ye/) · [zhentongye2028@u.northwestern.edu](mailto:zhentongye2028@u.northwestern.edu)).  
Issues: [GitHub Issues](https://github.com/Spartina-Technology/agent-continue/issues/new/choose) · Contributing: [`CONTRIBUTING.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/CONTRIBUTING.md) · License: [MIT](LICENSE).
