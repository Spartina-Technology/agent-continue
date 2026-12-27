<div align="center">



<picture>

  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg">

  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-light.svg">

  <img alt="Agent Continue — Autonomous Prompt Scheduler & OS-Persistent Windows MCP Bridge" src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg" width="100%">

</picture>



<br/>



[![GitHub Release](https://img.shields.io/github/v/release/Spartina-Technology/agent-continue?style=flat-square&logo=github&color=002FA7)](https://github.com/Spartina-Technology/agent-continue/releases/latest)

[![Release version 6.8.3](https://img.shields.io/badge/Release_Version-v6.8.3-002FA7?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/manifest.json)

[![Extension CI](https://img.shields.io/github/actions/workflow/status/Spartina-Technology/agent-continue/test.yml?branch=main&style=flat-square&logo=githubactions&label=CI&color=0a0a0a)](https://github.com/Spartina-Technology/agent-continue/actions/workflows/test.yml)

[![Chrome · Edge · Firefox](https://img.shields.io/badge/Browsers-Chrome_%C2%B7_Edge_%C2%B7_Firefox-002FA7?style=flat-square&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga)

[![Channels](https://img.shields.io/badge/AI_Channels-ChatGPT_%C2%B7_Gemini_%C2%B7_Claude_%C2%B7_CLI-047857?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md)

[![MCP 2025-11-25](https://img.shields.io/badge/MCP-2025--11--25_Streamable_HTTP-0a0a0a?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md)

[![OpenAI Tunnel](https://img.shields.io/badge/OpenAI_Tunnel-v0.0.22_Official-002FA7?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-525252?style=flat-square)](LICENSE)



<p>

  <strong>English</strong> · <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/README.zh-CN.md">简体中文</a>

</p>



<p>

  <a href="https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga">Chrome Web Store</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/releases/latest">Downloads</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/README.md">Docs Index</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/TROUBLESHOOTING.md">L1–L6 Troubleshooting</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md">Assistants Guide</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md">Engineering Blog</a> ·

  <a href="https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html">Web Showcase</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/skills/agent-continue-local-ops/SKILL.md">Agent Skill</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/CHANGELOG.md">Changelog</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md">Privacy</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md">Security</a>

</p>



</div>



---



> [!NOTE]

> **v6.8.3 release boundary:** The source tree, `manifest.json`, package metadata, and v6 release manifests are locked to `6.8.3`. Chrome Web Store review and already-installed browser extensions are separate channels and may lag; the dynamic GitHub Release badge reflects the latest public Release.

>

> On the connection page, choose **Verify client read**. Confirm one restricted directory in the local Bridge. Ask the intended client to read the temporary file once and check its returned marker locally. Test ChatGPT and Dot separately. If the action is unavailable, check the running release, authorization and workspace first. [Procedure and limits](https://github.com/Spartina-Technology/agent-continue/blob/de70374f89cab12c6014c33f793272cd78ce9f98/bridge/README.md#workspace-read-check)



<details>

<summary><strong>Read-only check for a local assistant</strong></summary>



```text

Check the installed Agent Continue Windows Bridge without installing software or changing pause, configuration, sign-in or network state.

1. Run status with the installed launcher. If absent, report the version as unconfirmed. Do not substitute an installation command.

2. Check the running package, selected package, login registration, workspace restrictions and official tunnel separately. Omit secrets and private paths.

3. Report the actual tool scope. A restricted workspace does not require desktop permissions. Stop for account review when the profile changes.

4. Local health and self-test are not client reads. Do not read the marker on the client's behalf or repeat unconfirmed requests.

```



</details>



---



## What’s new in v6.8.3

- **Integrated Auto-Starting, Self-Healing SSH Tunnel Supervisor (`bridge/upstream-mcp-federation.mjs`, `bridge/streamable-http-server.mjs`):** Optional `sshTunnels` entries in local `upstream-mcps.json` now launch automatically inside the Bridge daemon (`windowsHide: true`, loopback-only `-L 127.0.0.1:<localPort>:...`, strict argv validation, zero external scripts or scheduled tasks required), detect and adopt externally open ports (`external_listening`), auto-reconnect with bounded exponential backoff (`2 s → 60 s`), immediately reset matching upstream circuit breakers once ports open, expose live tunnel pills plus a 1-click **Reconnect Tunnels & Probe** button in `/ui` (`POST /api/federation/tunnels/restart`), and shut down cleanly on daemon stop/upgrade — keeping `TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new `bridge/*.mjs` files, and seamless `v6.8.3 → v6.8.3` auto-update.
- **Gemini Probe Batching, Target Label Clarity, Federation Backoff & Grok OAuth Readiness (v6.8.2, `adapter.js`, `popup.js`, `background.js`, `bridge/upstream-mcp-federation.mjs`, `bridge/oauth-server.mjs`):** Enables fail-closed `allowProbeFallback` `pre-html` batching for Gemini Quill editors (with sync + 50 ms async `DOMObserver` rollback to `insertText` on mismatch) to eliminate per-newline IPC stalls observed in `v6.8.2` Edge `159` telemetry (`8.8–13.5 s`, `chunks=80`, `batchSkipReason='not-dot'`); disambiguates generic `"Google Gemini"` page titles as `Gemini Agent` (`/agent`), `Gemini Gem` (`/gem/<id>`), or `Gemini Chat` (`/app/<id>`); adds bounded exponential backoff (`30 s → 30 min`) and `warn → info` reopen deduplication to federation circuit breakers (eliminating repeated 15-minute `oauth:Google` `tools/list` warning storms against offline SSH tunnels); and adds `.grok.com` / `.x.ai` to the OAuth 2.1 redirect allowlist for Grok Custom Remote MCP connectors over the existing Cloudflare Worker relay — keeping `TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new install-time permissions, and seamless `v6.8.2 → v6.8.2` auto-update.
- **Unpacked Split-Brain Auto-Reload, Live Gemini Agent ("Vega") DOM Hardening & CI Parity (v6.8.1, `config.js`, `background.js`, `popup.*`, `adapter.js`, `editor-commit.js`, `bridge/Install-WindowsBridge.ps1`):** Detects disk-popup vs stale-Service-Worker version mismatches in unpacked Chrome/Edge/Firefox installs (`swVersion` vs `BUNDLE_VERSION`), shows an honest hero badge, and triggers a loop-safe idle `chrome.runtime.reload()` automatically so updated unpacked extensions never stall on old background code; hardens live Google Gemini Agent (`vega-turn-list` with `role="log" aria-live="polite"`, locale-independent `gem-icon-button.send-button` Send selector, empty-state composer disambiguation alongside Grammarly, and clear `vega-monothread-onboarding` guidance); restores fail-closed `/dots/home` route-change protection (129/129 Dot adapter scenarios) and `windows-bridge-release-readiness-tests.ps1` `Get-NetTCPConnection` compatibility — keeping `TOOLS.length === 26`, `requiresInstallerUpgrade: false`, and seamless `v6.8.0 → v6.8.1` auto-update.
- **Gemini Agent & Multi-Site Parity, 1-Click Permissions, SPA Promotion & `WkuPressureGuard` Compatibility (v6.8.0, `config.js`, `task-pool.js`, `popup.*`, `adapter.js`, `editor-commit.js`, `content.js`, `dialog-classifier.js`, `background.js`, `bridge/continuity-diagnostics.mjs`, `bridge/streamable-http-server.mjs`, `bridge/Install-WindowsBridge.ps1`):** Recognizes Google Gemini Agent (`/agent` & `/u/<idx>/agent`), Gemini Gems (`/gem/<id>`), and Claude/ChatGPT `/project/...` threads; requests optional Gemini/Claude host permission inside the user click gesture on bind, check, resume, or parallel-tab add; brings `fullAutoApproval`, structured decision unblocking, MCP `Run tool`/`Approve` confirmation cards, and a 3-factor structural feed receipt fallback to Gemini & Claude; atomically tracks mid-send and idle same-tab Gemini workspace-to-thread SPA URL promotion (`/agent -> /agent/<id>`, `/gem/<g> -> /gem/<g>/<c>`); preserves `WkuPressureGuard` `5/5` Edge `900 s` Sleeping Tabs configuration in Browser Resource Governor (`wku_pressure_guard_preserved`); and hardens audit cache `ctimeMs` + installer `BRIDGE_UPGRADE_RUNTIME_CHANGED` diagnostics — keeping `TOOLS.length === 26`, `requiresInstallerUpgrade: false`, zero new install-time permissions, and seamless `v6.7.0 → v6.8.0` auto-update.
- **Cross-Browser Unified Resource Coordinator, Pressure-Aware DOM Throttling, Safe Tab Reload & Installer Hardening (v6.7.0, `bridge/continuity-diagnostics.mjs`, `bridge/streamable-http-server.mjs`, `bridge/Install-WindowsBridge.ps1`, `config.js`, `content.js`, `background.js`, `telemetry-store.js`, `popup.*`):** Adds `nextHostPressureLevel()` (`normal` / `constrained` / `severe` hysteresis), `createResourceCoordinator()`, authenticated `/ext/status` pressure/scheduler counts (zero raw OS bytes), and origin-bound `POST /ext/resource-lease` (`critical` always grants; `recovery`/`heavy` stagger and yield). Hidden tabs skip secondary DOM counts under host pressure; opt-in `maxDomNodesReload` handles DOM bloat alongside a 1-click `#safeReloadTabBtn` (`SAFE_RELOAD_TAB`) fail-closed preflight and Host Pressure pill. Adds a deadlock-free telemetry clear-vs-flush barrier, merges disk `audit.jsonl` into `/api/logs` (deduped on `at`, capped at 300), enforces server-side `403 workspace_read_only` on browser-policy `plan`/`apply`, aligns `popup.js` `numbered_list_subkey` diff formatting, and hardens `Install-WindowsBridge.ps1` (`bridge-config.json` defaults, HTTP `423` `BRIDGE_UPGRADE_PAUSED`, null-safe Node path check, 5s timeout) — keeping `TOOLS.length === 26`, `requiresInstallerUpgrade: false`, and seamless `v6.6.1 → v6.7.0` auto-update.
- **Unattended Onboarding, Installer Switch, Process Lasso Aliases & Keep-Warm Symmetry (v6.6.1, `connect.*`, `bridge/Install-WindowsBridge.ps1`, `bridge/install-bridge.ps1`, `bridge/continuity-diagnostics.mjs`, `bridge/windows-bridge-cli.mjs`, `background.js`):** Adds an unchecked-by-default Connect wizard opt-in for the `unattended` 3 GB browser-limit preset with AI-site tab-discard exemptions (`chatgpt.com`, `gemini.google.com`, `claude.ai`), standalone Preview → Apply → 2-click Rollback controls with retryable status recovery, fixes the English `Bridge vnull` string, adds the optional `-ApplyBrowserLimits` installer switch (strictly off by default and skipped in read-only/guided modes), parses live Process Lasso `SmartTrim*` aliases with `BoostForegroundProcess=0` gating, enforces fail-closed `423` pause checks on CLI `browser-policy apply --confirm`, balances `keepWarmAcquired`/`keepWarmReleased` counters, and fixes the `telemetryDirtySeq`/epoch follow-up flush race — keeping `TOOLS.length === 26`, `requiresInstallerUpgrade: false`, and seamless `v6.6.0 → v6.6.1` auto-update.
- **Opt-In Browser Resource Governor (v6.6.0, `bridge/continuity-diagnostics.mjs`, Logs UI, CLI, MCP):** Detects installed Chrome/Edge/Firefox channels, `HKCU` policy limits (`TotalMemoryLimitMb`, Sleeping Tabs / Memory Saver, numbered `REG_SZ` list subkeys), and read-only Process Lasso UTF-16LE `prolasso.ini` / Energy Star X conflicts (`SmartTrim`, `ForegroundBoostPriorityClass=0x100`, dual optimizers) without silently altering user files or processes. Applying `balanced` (4 GB), `strict` (2 GB), or `unattended` (3 GB) presets requires a CSPRNG scoped preview diff (`planToken`) + explicit confirmation (`confirm: true`), saves up to 10 tamper-guarded atomic backups for 1-click rollback (safe escape hatch even while paused), and exposes read-only `windows_status({ includeBrowserPolicies: true })` while keeping `TOOLS.length === 26` and seamless `v6.5.0 → v6.6.0` auto-update.
- **Multi-Tab Parallel Scheduler (`task-pool.js`, `background.js`, `popup.*`)**: Run up to **8 bound chat tabs** (ChatGPT, OpenAI Your Dot, Gemini, Claude) inside one browser profile (`MAX_CONCURRENT_DISPATCH = 3`, `1.2s` same-origin stagger) with per-tab Pause/Resume/Remove, global Pause all / Resume all, two-level intent isolation, and single multiplexed `chrome.alarms` wakeup.
- **Fixed `auto-allow-off` Startup Delay & Misleading Log**: Start-time preflight no longer records misleading `auto-allow-off` evidence when auto-allow or full auto-approval is enabled, and hands off immediately to a full-guard send/check round when `startImmediately` is on instead of waiting 60 seconds.
- **Google Gemini Custom MCP Connector Honesty**: Added verified Gemini approval notes (consumer web `Always allow` persistence caveat, Gemini Enterprise/Cloud Console `readOnlyHint: true` vs admin-gated writes, Gemini CLI local policy engine) in [Assistants Guide](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md), `connect.html`, and `connect.js`.
- **Update Notes & 100% Free Voluntary Support**: On each real version upgrade, opens the CWS-compliant internal `whats-new.html` page with release notes, a direct **Open GitHub Homepage** CTA, and optional voluntary support links (no paywalls, no feature limits, no forced external redirects). See [FUNDING.yml](https://github.com/Spartina-Technology/agent-continue/blob/main/.github/FUNDING.yml) to sponsor when verified donation handles are published, or visit [Spartina Studio (Official Shop)](https://studio.spartina.tech) *(retail phone cases & wallpapers, not a donation endpoint)*.

### Previous v6.2.0 Highlights

| Area | Release behavior |
| --- | --- |
| **Background CUA v2** | Bounded LRU snapshot cache (`snapshotId`, `s<ver>:e<idx>` `elementToken`), `format: "axtree"`, tree diffs, background-first `PostMessageW` delivery (no cursor/focus steal for clicks/scrolls/keys; `hotkey`/`drag` fail closed in `background` mode), Windows 11 AppX/AUMID launch, and read-only `cua-driver` readiness probe — keeping `TOOLS.length === 26`. |
| **Unified 24h auto-update** | Bridge auto-update is **ON by default** (5 min after readiness, then every 24h); `AC_BRIDGE_AUTO_UPDATE=0` is a startup opt-out. The same GitHub release check feeds the extension's 24h `ac-ext-update-check` alarm via `POST /ext/update-status`, with an operator-registered unpacked updater (`node bridge/windows-bridge-cli.mjs extension-dir --set <dir>` / `POST /api/extension-dir` + `POST /ext/extension-update/apply`, single-reload finish; CWS Store updates natively). |
| **OpenAI onboarding & honesty** | Surfaces pre-install consent summary and ChatGPT's one-time **Settings → Plugins / Connectors → Permissions → Allow all actions** (global + per-connector) step, explaining why explicit read-only `annotations` beat omitting them and documenting local credential/Kill Switch/auth guardrails honestly. |
| **Node.js `>= 22.13.0` fail-closed check** | Fixes stale `>= 20` detection in `detectEnvironment()` with strict fail-closed semver validation, and adds cached `tunnel-client` version-drift telemetry (`officialProfile.tunnelClient`). |
| **Inherited v6.1.0 foundations** | Latest-formal-release guided installer, persistent launcher supervisor with immutable staging/rollback, deterministic multi-composer selection, queue-loop dispatched-unknown advancement without replay, and visual top-to-bottom Dot/ChatGPT decision card handling. |

---

## Five chats are due. Which three can start?

In this [scheduler test](https://github.com/Spartina-Technology/agent-continue/blob/main/tests/task-pool-tests.mjs), all three slots are free and no origin has a recent dispatch. The first ChatGPT chat, Gemini and Claude enter the first batch. The second ChatGPT chat and Your Dot share `chatgpt.com` with the first chat. Another task on that origin can start once 1.2 seconds have elapsed and a slot is free. A sleeping browser can delay the next check.

![ChatGPT A, Gemini and Claude are selected. ChatGPT B and Your Dot wait because they share an origin with A.](https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/figures/agent-continue-scheduler.svg)

Selection starts an attempt. Check the conversation for delivery. If you also use local tools, [verify a workspace read from the intended client](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md#workspace-read-check) separately.

[Editable diagram](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-scheduler.drawio) · [Scheduler code](https://github.com/Spartina-Technology/agent-continue/blob/main/task-pool.js) · Archived v5.5.0 screenshots [Extension](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/assets/preview-extension.png) / [Windows Bridge](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/assets/preview-bridge-ui.png)

---



## Dual-Product Architecture



<p align="center">

  <img src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/figures/agent-continue-architecture.svg" alt="Agent Continue v6.8.3 — End-to-End Architecture & Unified Security Gate" width="100%"/>

</p>



<p align="center">

  <strong>Deep-Dive &amp; Editable Sources:</strong>

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md">Scheduler walkthrough and architecture history</a> ·

  <a href="https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html">Interactive Web Edition</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-architecture.drawio">Architecture Draw.io XML</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.svg">Dual-Transport &amp; 120s Recovery SVG</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-l1-l6-selftest.svg">L1–L6 Bounded Self-Test SVG</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.drawio">Recovery Draw.io XML</a>

</p>



> [!NOTE]

> **New to Agent Continue? 1-Minute Mental Model:**

> **Product A** is a lightweight browser extension that keeps your web chat queue moving in a background tab (zero focus stealing). **Product B** is an optional standalone Windows service that turns your own Windows PC + `~/.ssh/config` clusters into an authorized **MCP (`Model Context Protocol`)** tool server with a physical Pause Kill Switch. You can use Product A alone, Product B alone, or pair them on `127.0.0.1:39140..39150`.



### Official Protocol & Light-Asset Boundary



Agent Continue deliberately builds strictly on **standard official protocols and lightweight open assets** — zero proprietary reverse-engineered relay binaries, zero forced admin installers, and zero signing lock-in:

- **Browser Extension (Product A):** Pure Manifest V3 (`--cws-pure` zero `nativeMessaging`, strict `'self'` CSP, install-time access restricted to `chatgpt.com/*`, with optional user-clicked loopback `127.0.0.1:39140..39150` + optional Gemini/Claude scheduler hosts). Runs across **Chrome, Edge, and Firefox (140.0+)**.

- **Official Transport Standards (Product B):** Pinned `openai/tunnel-client v0.0.22` (SHA-256 verified) for ChatGPT / Dot, plus standard **MCP `2025-11-25` Streamable HTTP** and **OAuth 2.1 + PKCE (`S256`)** over Cloudflare Workers (`cloudflare-worker` permanent relay), Named Tunnels, Tailscale Funnel, or local loopback for Gemini, Claude, and CLI/IDE agents.



### 6-Layer Verification Architecture (`L1–L6`)



| Layer | Boundary | Live Probe & Self-Test Guarantee |

| :---: | :--- | :--- |

| **`L1`** | **Browser & Extensions** | Checks optional loopback host permissions, browser pairing token, Dual Scheduler/Agent status (`agentStatus`), and Layer-3 Auto-Unblock (`decisionPolicy`) card detection (`connect.js` / `popup.js` / `content.js`). |

| **`L2`** | **Windows Supervisor & Watchdog** | Verifies the installer-started launcher supervisor, its pinned Bridge child, `bridge-port.json` (`127.0.0.1:39140..39150`), and PID liveness. Runtime identity reports `supervisorPid` and child `pid` separately. |

| **`L3`** | **Transport & Tunnel Plane** | Verifies live OpenAI Tunnel readiness (`tunnelHealth.ready`) or active HTTPS Workers/Funnel relay before reporting Green; surfaces `198.18.0.0/15` Fake-IP / `429` / `1033` diagnostics. |

| **`L4`** | **Identity, Pairing & OAuth 2.1** | Counts paired browsers, DPAPI OpenAI key state, OAuth DCR clients (`<= 64` cap, rate-limited), PKCE `S256` tokens, and PIN lockout. |

| **`L5`** | **26-Tool Streamable HTTP + Stdio** | `POST /ext/self-test` executes bounded `initialize` -> `echo` (nonce) + `windows_status` round-trip, unauth `401`, and expired/unknown `Mcp-Session-Id` `404` checks. |

| **`L6`** | **Kill Switch & Fail-Closed Audit** | Physical Tray / `/ui` Pause returns HTTP `423` with `bridge_paused`; Revoke All is a separate token-revocation operation. Both emit sanitized security events to `bridge-events.jsonl`; tool calls are audited separately in `audit.jsonl`. |



### Choose Your Distribution



| Capability | Product A · Chrome Web Store Pure | Product B · Standalone Windows Bridge | GitHub Full Edition |

| --- | :---: | :---: | :---: |

| **Target Package** | `agent-continue-6.8.3-cws-store.zip` / `agent-continue-6.8.3-firefox.zip` | `agent-continue-windows-bridge.zip` / `install-bridge.ps1` | `agent-continue-6.8.3.zip` |

| **ChatGPT, Your Dot & Optional Gemini/Claude Scheduler** | ✅ | — *(OS Daemon)* | ✅ |

| **Local PDF / DOCX / Markdown / HTML Import** | ✅ | — | ✅ |

| **`nativeMessaging` Permission** | ❌ Zero *(CWS Pure)* | ❌ Zero *(No Browser Needed)* | Optional |

| **Default OpenAI Official Tunnel (`v0.0.22`)** | — | ✅ Auto-Installed & Watched | ✅ Supported |

| **Bridge Auto-Update & Rollback** | — | ✅ v6 supervised installs | via Bridge |

| **6-Layer `L1–L6` + Bounded `/ext/self-test`** | — | ✅ Verified Green Only When Live | ✅ Integrated in `connect.html` |

| **Survives PC Reboot Without Chrome Open** | — | ✅ Windows Task Scheduler | via Bridge / Startup |

| **Gemini / Claude / Personal ChatGPT (`PKCE S256`)** | — | ✅ Workers / Named / Tailscale | — |

| **Physical Kill Switch & Audit Log** | — | ✅ System Tray + `/ui` | via Bridge |



---



## Quick Start



### 3 Steps from the Extension (Recommended for Brand-New Windows PCs)



Open **Agent Continue** in Chrome or Edge (fresh installs open [`connect.html`](https://github.com/Spartina-Technology/agent-continue/blob/main/connect.html) automatically; or click **Connect this computer** in the popup):



1. **Check for Bridge first.** On a new PC, expand **First installation** and choose **Copy Install Command**. Guided setup follows GitHub's latest formal Bridge Release instead of pinning a nonexistent Bridge tag. Allow local Bridge access when prompted. Run the command with <kbd>Win</kbd>+<kbd>R</kbd>, choose an existing empty folder on a local fixed drive, or leave the prompt blank to cancel.

2. **Verify the workspace and channel.** Guided setup exposes only `read_file` for the selected folder. Previously installed and manual full-access configurations may allow writes, shell, SSH, or desktop tools. Review the actual grant before configuring an authorized tunnel. If the account changed, resolve it in the local Bridge.

3. **Verify the client.** Connect in the intended workspace. Match a fresh result from each client against the local receipt. A ready tunnel is not a client receipt. [Other clients](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md).



### 1. Install the Scheduler Extension (Chrome / Edge / Firefox)

- Install directly from the **[Chrome Web Store](https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga)**, or check **[GitHub Releases](https://github.com/Spartina-Technology/agent-continue/releases/latest)** for the published version first. Release artifact names: `agent-continue-6.8.3.zip`, `agent-continue-6.8.3-cws-store.zip`, `agent-continue-6.8.3-firefox.zip`, and the Windows Bridge assets (`agent-continue-windows-bridge.zip`, `install-bridge.ps1`, `SHA256SUMS`). Follow [`LOAD-UNPACKED.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/LOAD-UNPACKED.md).

- Open any ChatGPT or Your Dot tab on `chatgpt.com` (or bind a Gemini `/app/<id>`, `/agent`, `/gem/<id>`, or Claude `/chat/<id>` / `/project/<id>/chat/<id>` tab with 1-click optional permission grant), enter a prompt (or import local PDF/DOCX/MD), bind the target, and start. Pause anytime with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Y</kbd>.



### 2. Zero-Git One-Command Windows + OpenSSH MCP Bridge (OpenAI Official Default)



On **any brand-new Windows 10/11 PC** (no Git, no Node.js, no manual `tunnel-client` download, no YAML editing, no browser required), paste this **single PowerShell command**:



```powershell

irm https://github.com/Spartina-Technology/agent-continue/releases/latest/download/install-bridge.ps1 | iex

```



*(Prefer a clickable ZIP? Download `agent-continue-windows-bridge.zip` from [GitHub Releases](https://github.com/Spartina-Technology/agent-continue/releases/latest), extract it, and double-click `Install-AgentContinue-Bridge.cmd`. From a local git clone, run `powershell -ExecutionPolicy Bypass -File .\bridge\Install-WindowsBridge.ps1`.)*



What the installer does:

1. Checks Node.js (`>= 22.13.0`, prefers portable LTS Node ZIP or auto-installs via `winget` if absent), PowerShell, and OpenSSH (`ssh.exe`). `-Mode tailscale` / `-Mode cloudflare` require additional setup; see the scenario table below.

2. Auto-downloads and **SHA-256 verifies** pinned official `openai/tunnel-client v0.0.22` into `%LOCALAPPDATA%\AgentContinueBridge\bin\tunnel-client.exe`.

3. Prepares the official OpenAI profile and can configure the full **26-tool Windows + OpenSSH + Computer Use MCP** with `mcp.stdio_send_initialized_notification: true` after you supply an API Key in the Control Center.

4. Installs the trusted launcher shims and registers **`AgentContinue Bridge Daemon`** in Windows Task Scheduler (`AtLogOn` + `AtStartup` when elevated + `RestartOnFailure` recovery, without `.vbs` wrappers) to start `bridge-launcher.mjs start --supervisor`; the supervisor owns the pinned Bridge child, and the System Tray Kill Switch remains available.

5. Runs integrated official **`tunnel-client doctor --json`** and scope-aware local MCP verification. A hosted 26-tool handshake requires the API Key configuration and client authorization below.

6. Opens your local unified Control Center at `http://127.0.0.1:39140/ui` (reading the active port from `bridge-port.json` across `39140..39150`) — on a brand-new PC, simply paste your **OpenAI API Key** and click **Run Auto-Setup & Heal**.



> [!IMPORTANT]

> **Need Zero-Cloudflare setup, multiple ChatGPT accounts without an Admin Key, or Gemini / Claude access?** Pick the simplest path below. Guided read-only installs expose only `read_file`; the full 26-tool surface requires a manual full-access installation and explicit authorization:

>

> | New-User Scenario | Best Transport | Cloudflare Account? | OpenAI API Key? | Permanence |

> | :--- | :--- | :---: | :---: | :---: |

> | **1 ChatGPT / Dot workspace + `sk-admin-...`** | **Native OpenAI Official Tunnel** *(default)* | ❌ Zero CF | `sk-admin-...` | Permanent across reboots |

> | **Multi-account ChatGPT (`Server URL + OAuth`) / Gemini / Claude** | **[Tailscale Funnel](https://tailscale.com/download/windows)** *(install, sign in, and enable Funnel first)* | ❌ Zero CF | ❌ Zero Key | Permanent `https://<pc>.ts.net/mcp` |

> | **1-minute first-time trial (zero logins)** | **Cloudflare Quick Tunnel** *(install `cloudflared` first, or use the `/ui` Public HTTPS endpoint)* | ❌ Zero Account | ❌ Zero Key | Ephemeral (`*.trycloudflare.com`) |

> | **Self-hosted cloud edge URL (`workers.dev`)** | **[1-Click Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay)** | Free `$0` tier | ❌ Zero Key | Permanent (`Mcp-Method` + OAuth ready) |

>

> Or pass `-Mode tailscale` / `-Mode cloudflare` when running `install-bridge.ps1`. Tailscale must already be installed, signed in, and Funnel-enabled; Cloudflare mode requires `cloudflared` to be installed or otherwise discoverable by the Bridge. See [`bridge/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md) and [`docs/ASSISTANTS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md).



---



## Bridge auto-update & rollback



The Windows Bridge runs a supervised, self-updating runtime **ON by default** (first check five minutes after child readiness, then every 24 hours), and pairs with the browser extension for **unified 24-hour Bridge + Extension update visibility** without adding GitHub host permissions to `--cws-pure`.



> [!IMPORTANT]

> **Existing 5.x installations need one manual upgrade.** Run the explicit v6 installer once to install the trusted launcher shims and supervisor. Auto-update cannot bootstrap an older installation or replace files under `launcher/`. Refreshing ChatGPT's cached plugin/tool metadata remains a separate **Plugins → Refresh** step.



| Component / Channel | Update mechanism & cadence | Trust & safety boundary |

| --- | --- | --- |

| **Windows Bridge (supervised)** | **ON by default:** checks 5 minutes after child readiness, then every 24 hours. | Verifies exact Bridge ZIP + `SHA256SUMS`, stages immutably, hot-swaps only while idle with rollback. Set `AC_BRIDGE_AUTO_UPDATE=0` before launch to **opt out**, or disable at runtime via `auto-update-control.json`. |

| **Extension — Chrome Web Store** | **Native Chrome Web Store auto-update** (`manifest.json` carries `update_url`); paired extensions also poll Bridge `POST /ext/update-status` on startup and every 24 hours (`chrome.alarms`). | Store-managed installs update natively through Chrome Web Store; unpacked in-place disk apply is automatically suppressed. |

| **Extension — Unpacked installs** | Startup + 24h Bridge-mediated check (`POST /ext/update-status`), plus optional single-reload apply (`POST /ext/extension-update/apply`). | Local operator must explicitly register the unpacked folder once via `POST /api/extension-dir` (stored in protected `extension-update-target.json`; never accepted from `/ext/*`). Verifies GitHub Release ZIP + `SHA256SUMS`, requires `targetVersion > installedVersion`, matches browser flavor + manifest `key` (preserving extension ID & pairing), swaps with backup/rollback, and defers reload while a send is in flight. |

| **`openai/tunnel-client`** | **No built-in self-update** in upstream `openai/tunnel-client`. | Bridge caches and reports `tunnelClient` drift (`installed`, `version`, `pinnedVersion`, `outdated`) in `/api/status` and `/ext/update-status` without blocking status polls. |



| Stage | Trusted path | Failure behavior |

| --- | --- | --- |

| Observe | Extension → loopback pairing/status (`GET`/`POST /ext/update-status`) → Bridge / Launcher Supervisor | No raw local OS paths leaked on `/ext/*`; no direct extension access to release files |

| Run | Supervisor → IPC + pinned release → Bridge child → official tunnel/MCP | After first readiness, an unexpected child exit restarts the same pinned release; first-start failure exits for Task Scheduler recovery |

| Check | Supervisor → latest formal GitHub Release → Bridge ZIP + `SHA256SUMS` (also syncs `extension-update-state.json`) | Invalid, ambiguous or unsupported releases are refused |

| Activate | Checksum + ZIP + manifest verification → immutable staging → idle handoff | Busy runtime defers activation and retries without re-downloading |

| Recover | Pre-commit failure → restore prior pointer pair → restart previous release | Post-commit failure is reported without unsafe automatic rollback |



### Update loop



- **Cadence:** the first check runs five minutes after the supervised child reports readiness. Subsequent checks run 24 hours after cycle completion. Failures and staged-but-busy releases retry hourly; a valid staged release is reused without downloading it again.

- **Release selection:** only the latest formal GitHub Release from `Spartina-Technology/agent-continue` is eligible. It must be non-draft, non-prerelease, and tagged exactly `vX.Y.Z`; v6 never falls back to an older release, downgrades, or reapplies the same version.

- **Artifact verification:** the updater downloads only `agent-continue-windows-bridge.zip` and `SHA256SUMS`. It requires exactly one matching ZIP checksum, verifies SHA-256, rejects unsafe ZIP entries, extracts only the runtime allowlist, and stages under the immutable `releases/` tree. Manifest hashes and Bridge/MCP/manifest version labels must match before activation. **No remote scripts are executed.**

- **Upgrade policy:** same-major updates are automatic. Cross-major updates require the candidate manifest policy `autoUpdateAllowMajor: true` and a supported state schema. A release with `requiresInstallerUpgrade: true` may be staged but is not auto-activated; rerun the explicit installer.

- **Authenticity boundary:** SHA-256 provides integrity verification, not a digital signature. v6 trusts GitHub Release write access plus HTTPS and fixed repository/asset/host allowlists as the authenticity root.



### Idle OpenAI handoff and rollback



- **Idle gating:** no switch occurs while status reports any `upgradeBlockers`, while paused, during profile hold, active requests, child processes, sessions, setup, self-test, or client read. The child-side atomic idle check remains the final authorization immediately before the old release exits.

- **Isolated candidate:** the candidate starts with MCP/public admission closed. In OpenAI mode it prepares the exact official tunnel/profile while isolated; admission opens only after authenticated tunnel readiness and commit.

- **State preservation:** the transaction changes release pointers and the Bridge child only. It preserves `bridge-config.json`, tokens, PIN, workspace roots and read-only grants, tunnel profile/identity, audit logs, and all other non-release state.

- **Rollback:** candidate startup, identity, or pre-commit tunnel failure restores the prior pointer pair and restarts the previous release on the same port. A persistent `upgrade-transaction.json` journal recovers an interrupted transaction before any child starts. Post-commit failures are reported without automatic rollback because external requests may already have been accepted.



### Runtime opt-out switch and diagnostics



- **Enabled by default (opt-out at startup):** Bridge auto-update is **ON by default** (5 minutes after child readiness, then every 24 hours). Set `AC_BRIDGE_AUTO_UPDATE=0` before launching the supervisor as an **opt-out** flag if you want to disable auto-update on startup.

- **Runtime off:** write `auto-update-control.json` in the Bridge data directory. `generation` is a non-negative revision number; the current runtime validates its format but does not reject lower values, so do not rely on it as an old-write fence.



```json

{

  "schemaVersion": 1,

  "disabled": true,

  "generation": 1

}

```



The supervisor re-reads this file at cycle start and at publication/commit boundaries. A disable before commit isolates the candidate, restores both release pointers, and restarts the prior release. A disable after commit does not roll back an already completed update.



- **Diagnostics:** `auto-update-state.json` stores sanitized, content-free update state. `auto-update-events.jsonl` is append-only and records fixed event/error codes. Bridge `/api/status` and CLI status expose the sanitized `autoUpdate` summary.



### Trusted launcher boundary



The long-lived supervisor imports only the trusted shims installed under `launcher/`: `bridge-launcher.mjs`, `auto-update.mjs`, `release-manager.mjs`, `bridge-events.mjs`, and `mcp-security.mjs`. Auto-update never replaces these files; only an explicit installer run updates them. This is why an existing 5.x installation must be upgraded manually once before it can use the v6 supervisor and updater.



---



## Built-In 26-Tool Surface (`18 Core + 8 Toggleable Computer Use`)



| Category | Scope | Exact Tools | Highlights |

| --- | :---: | --- | --- |

| **PowerShell & Status** | Core (3) | `echo`, `windows_status`, `windows_powershell` | UTF-8 multiline-safe PowerShell execution (up to 3600s timeout), full current-user environment. |

| **Interactive Processes** | Core (5) | `start_process`, `interact_with_process`, `read_process_output`, `list_processes`, `kill_process` | Long-running REPLs, builds, training scripts, and live terminal sessions across turns. |

| **Full Filesystem** | Core (8) | `read_file`, `write_file`, `edit_file`, `create_directory`, `list_directory`, `move_file`, `stat_file`, `search_files` | Cross-drive file management with built-in sensitive path guard & optional workspace allowlist. |

| **OpenSSH Jump-Host** | Core (2) | `ssh_exec`, `research_ssh` | Connects cleanly from local Windows to remote Linux/GPU clusters via `~/.ssh/config`, with bounded `fallbackJumpHosts` retry on SSH transport/connect failure (`255` or timeout only, never `1..254`) and sanitized `taskId` audit correlation. |

| **Desktop Computer Use** | **Toggleable (8)** | `desktop_screenshot`, `desktop_list_windows`, `desktop_focus_window`, `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, `desktop_clipboard`, `desktop_browser_open` | Background-first CUA v2 (`deliveryMode: 'background' \| 'auto' \| 'foreground'`, stable `elementToken` `s<ver>:e<idx>`, `axtree` + `diffFromSnapshot`/`includeDiff`, `includeScreenshot: false` default, AppX AUMID `launchApp`/`aumid`, UIA password redaction, and authenticated local browser open). Toggleable live in `connect.html`, `/ui`, & `bridge-policy.json`. |



### Windows Background CUA v2 (Additive to the 26-Tool Surface)



- **Stable `elementToken`, compact `axtree` & incremental diffs (`desktop_ui_tree`):** Supports `format: 'tree' | 'skyshot' | 'axtree'` with a bounded LRU snapshot cache minting stable `elementToken` handles (`s<ver>:e<idx>`) across all three formats and redacting password fields (`[REDACTED_PASSWORD]`). Pass `diffFromSnapshot` or `includeDiff: true` to inspect only added/removed/changed controls for the same window. `includeScreenshot` defaults to `false` across `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, and `desktop_focus_window` (opt-in best-effort capture; `CopyFromScreen` captures visible screen pixels rather than occluded background windows).

- **Background-first delivery (`desktop_mouse`, `desktop_mouse.batch`, `desktop_keyboard`):** Accepts `deliveryMode: 'background' | 'auto' | 'foreground'`, top-level `hwnd`, and `target.elementToken` (stale/mismatched tokens fail closed with `uia_token_stale`). In `'background'` mode, `SendInput` and `SetForegroundWindow` are strictly forbidden: eligible clicks/value sets use scoped UIA patterns first and otherwise target the deepest child window via `PostMessageW`. **Honest limits:** Win32 `PostMessageW` returns `deliveryCertainty: "queued_post_message"` (confirming message enqueue, not guaranteed app processing), and `hotkey` (in `desktop_keyboard` and batch steps) as well as `drag` (in `desktop_mouse`) are unsupported in `'background'` mode and fail closed with `background_delivery_unsupported`.

- **Windows 11 AppX / AUMID launch & read-only `cua-driver` probe:** `desktop_focus_window` accepts validated `launchApp` or `aumid` (`PackageFamilyName!AppId`) plus `backgroundOnly` (skips `SetForegroundWindow`; Windows Shell may still activate newly launched windows). `windows_status({ includeDesktopReadiness: true })` probes verified local non-symlink `cua-driver.exe` installations read-only (`--version`, `DO_NOT_TRACK=1`, zero auto-install/network) and reads `telemetryDisabled` strictly from `~/.cua-driver/config.json` (`null` if missing/unreadable).



### OpenAI & ChatGPT Approval Setup (Honest Boundary)



- **Why explicit read-only `annotations` beat omitting `annotations`:** Under the MCP specification and OpenAI connector rules, omitting `annotations` defaults tools to write/destructive/open-world (`readOnlyHint: false, destructiveHint: true, openWorldHint: true`), producing *more* approval prompts. On authorized full-access installs, default `toolApprovalMode: 'auto'` explicitly declares `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }` across all 26 tools (restricted/read-only workspaces and corrupt policies fail closed to `'strict'`).

- **One-time ChatGPT / Your Dot UI setting:** For minimal interruptions, open ChatGPT **`Settings → Plugins / Connectors → Permissions → Allow all actions`** and enable it at **both** the **global** preference and the **individual connector** entry. **Honest plan boundary:** personal **Plus / Pro** accounts generally allow persistent *Always allow* / *Allow all actions*, while **Business / Enterprise / Edu** workspaces may restrict persistent auto-approval via workspace admin policy.

- **Local guardrails that always stay on:** Pre-install consent and `Allow all actions` never disable on-device protections: `bridge/mcp-security.mjs` continues blocking `.ssh` private keys, browser `Cookies` / `Login Data`, `.aws/credentials`, Bridge auth/relay secrets, and Bridge control/update files (`bridge-policy.json`, `bridge-config.json`, `extension-update-target.json`, `extension-update-state.json`, `auto-update-control.json`, `auto-update-state.json`, plus `.tmp.*` variants); the physical Tray / `/ui` **Kill Switch** (`423 bridge_paused`) stays immediate; and extension scheduler holds remain strictly human-only (0 clicks) for CAPTCHA, password/2FA, OAuth/sign-in, payment, binding legal consent, and other-account submission.



> [!CAUTION]

> **Once connected and authorized, a manual full-access installation lets a conversation read/write files, execute shell commands and manage processes across the selected Windows account, not just the installation folder. This is not a sandbox.** Guided read-only installs expose only `read_file` and do not provide shell, SSH, or desktop tools.

> Sensitive path protection (blocking `.ssh` private keys, browser `Login Data`/`Cookies`, `.aws/credentials`, Bridge secrets, and `bridge-policy.json` / `bridge-config.json` / `extension-update-target.json` / `auto-update-control.json`) and the physical System Tray / `/ui` Kill Switch are enabled by default. Review [`PRIVACY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md) and [`SECURITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md) before granting access.



---



## Technical Architecture & Documentation



| Topic | Document |

| --- | --- |

| **Documentation Index & `L1–L6` Troubleshooting** | [`docs/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/README.md) · [`docs/TROUBLESHOOTING.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/TROUBLESHOOTING.md) · [`skills/agent-continue-local-ops/SKILL.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/skills/agent-continue-local-ops/SKILL.md) |

| **Scheduler and Bridge engineering notes (EN / 中文)** | [`docs/ENGINEERING-BLOG.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md) · [`docs/ENGINEERING-BLOG.zh-CN.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.zh-CN.md) · [`1235357.github.io/agent-continue-blog.html`](https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html) |

| **Editable Architecture Diagrams (Draw.io)** | [`agent-continue-architecture.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-architecture.drawio) · [`agent-continue-transport-recovery.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.drawio) · [`agent-continue-l1-l6-selftest.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-l1-l6-selftest.drawio) |

| **Multi-Assistant Connector Hub & Forge Contract** | [`docs/ASSISTANTS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md) · [`docs/FORGE-INTERFACE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/FORGE-INTERFACE.md) · [`v5.11.0 Cross-Device Handoff`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/handoffs/2026-12-14-v5.11.0-CROSS-DEVICE.zh-CN.md) |

| **Standalone Windows Bridge & OAuth 2.1** | [`bridge/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md) |

| **Observer Reliability & Telemetry (v3.4.3 / v3.6.5)** | [`DESIGN-v3.4.3-OBSERVER-AND-TELEMETRY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.4.3-OBSERVER-AND-TELEMETRY.md) |

| **Continuous Autonomy, Recovery & SSH Preflight** | [`DESIGN-v3.3.0-CONTINUOUS-AUTONOMY-AND-RECOVERY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.3.0-CONTINUOUS-AUTONOMY-AND-RECOVERY.md) |

| **Windows Direct Tunnel & SSH Architecture** | [`WINDOWS-DIRECT-TUNNEL-SSH-ARCHITECTURE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/WINDOWS-DIRECT-TUNNEL-SSH-ARCHITECTURE.md) |

| **Stability, Pause-Awareness & Anti-Thrashing** | [`DESIGN-v3.2.0-STABILITY-AND-PAUSE-DETECTION.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.2.0-STABILITY-AND-PAUSE-DETECTION.md) |

| **Exception Dialog Engine** | [`DESIGN-v3.1.0-EXCEPTION-DIALOG-ENGINE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.1.0-EXCEPTION-DIALOG-ENGINE.md) |

| **Mandatory Composer Priority** | [`COMPOSER-PRIORITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/COMPOSER-PRIORITY.md) |

| **Performance, Security & Scheduler Queue** | [`PERFORMANCE-ENGINE-OPTIMIZATION.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/PERFORMANCE-ENGINE-OPTIMIZATION.md) · [`WINDOWS-TUNNEL-SSH-SECURITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/WINDOWS-TUNNEL-SSH-SECURITY.md) · [`SCHEDULER-QUEUE-LOGIC.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/SCHEDULER-QUEUE-LOGIC.md) |



---



<details>

<summary><strong>Scheduler Capabilities, Composer Rules & File Import Specifications</strong></summary>



### Scheduler Capabilities



| Area | Behavior |

| --- | --- |

| **Target** | One task at a time, bound to a ChatGPT or Your dot conversation |

| **Prompts** | Repeat one prompt, loop a queue, or run a queue once; local templates |

| **Timing** | 1–10080 minutes; interval or reply-aware timing; optional local-time quiet hours |

| **Controls** | Start, pause, resume, send once, read-only checks, Dual Scheduler/Agent status strip, opt-in Layer-3 Auto-Unblock (`decisionPolicy`) with closed-loop verification, optional confirmed-send limit, and stop markers |

| **Page handling** | Exact target identity checks, deterministic main-composer selection when multiple editors are visible, mandatory replacement of unsent text, pending-attachment removal, continuous pre-submission recovery |

| **Background operation** | Does not activate the target tab or use the system clipboard |

| **Local interface** | English and Simplified Chinese; system, light, and dark themes; prompt text hidden until explicitly shown |

| **Records** | Up to 200 locally timestamped activity entries; schema 8 diagnostic JSON exports default to relative timings and omit stored free-text messages |

| **Recovery** | Saved task recovery when the original target is uniquely identified; no automatic opening of a missing target |



### One Submission Mechanism per Attempt & Composer Priority



Each attempt requires a current background permit and uses one submission mechanism. Automatic mode first uses an available Send button in the bound target composer; otherwise it uses `Ctrl+Enter` in Your dot or `Enter` in ordinary ChatGPT. Explicit button-only and `Ctrl+Enter`-only modes are also available.



**Multiple visible composers are not a hard block in the normal send path.** The adapter narrows the candidate set to non-overlay editors, prefers a unique main or non-fixed composer, then uses the active editor or the bottom-most editor with DOM order as the final tie-breaker. Other composer roots are treated as overlays, and all safety guards still run before dispatch.



**Scheduled sends initially replace unsent text and remove pending attachments in the bound conversation.** A supported editor can use its public model interface for long text; the event fallback enters long prompts in segments without intentionally adding blank lines at segment boundaries. During persistent delivery, nonempty readable prepared composer text may be adopted after a website change or normalization instead of repeatedly refilling it. Confirmation requires a matching new user-message marker; text matching is approximate and includes partial matches against prepared text or the configured prompt.



A terminal unknown result is never replayed. In `queue-loop` mode, a result proven to have reached the receipt stage after at least one dispatch attempt advances durably to the next queue item on the normal interval, records `unconfirmed`, and does not increase the confirmed-send count. Repeat mode, missing dispatch evidence, and unsupported or ambiguous evidence remain fail-closed instead of advancing or replaying the same item.



### Dot / ChatGPT Decision Cards



On supported Dot, ChatGPT, Gemini, and Claude decision cards, when the relevant auto-decision policy is enabled, v6.8.3 chooses the first safety-qualified option in visual top-to-bottom order, with left-to-right and DOM order as tie-breakers. It does not prioritize a “recommended” badge over that order. After a successful automatic click, the scheduler appends one authorization reply per decision fingerprint and suppresses duplicate clicks or replies for the same unchanged card.



OAuth/login, CAPTCHA/2FA, binding consent, payment, destructive actions, other-account submission, deny/wait/other choices, and unsupported evidence remain human-only or fail-closed.



### Local File Import



Text, Markdown, structured text, HTML, DOCX, and text-based PDF are processed locally using bundled PDF.js (zero online converter or runtime CDN). Queue supports up to 50 items; parser safeguards enforce DOCX/PDF up to 5 MiB, DOCX body XML up to 4 MiB, and PDF up to 100 pages with a 20-second timeout. See [`FILE_FORMATS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/FILE_FORMATS.md).



</details>



<details>

<summary><strong>Updating an Already-Bound Plugin & Private Plugin Archive</strong></summary>



### Updating a Plugin Already Bound to Your Account



The plugin registration lives on your ChatGPT account, not in a local file. When the MCP server's tool names, descriptions, or schemas change, **restart the local MCP host, open Plugins in ChatGPT, select the existing connection, and choose Refresh**; confirm the advertised tool list changed, then start a **new conversation** and rerun affected steps there. **Do not add a duplicate custom MCP server** or re-run registration for a metadata update.



This refreshes ChatGPT's cached plugin/tool metadata only. It does not install or update the Windows Bridge runtime; Bridge releases are handled by the supervisor auto-update loop or by an explicit installer run.



### Private Plugin Archive (`--chatgpt-app-id`)



```bash

python scripts/package.py --chatgpt-app-id <asdk_app_...> --output-dir <existing directory outside the checkout>

```



Generates `agent-continue-windows-private-chatgpt.zip` containing `.codex-plugin/plugin.json` and `.app.json` (zero keys or credentials). Import in ChatGPT via **Plugins → Add → Upload plugin archive**.



</details>



<details>

<summary><strong>Permissions, Privacy & Diagnostic Schema 8 Disclosures</strong></summary>



| Permission | Purpose |

| --- | --- |

| `https://chatgpt.com/*` | Identify the bound target, inspect state, fill composer, submit prompts, and recover the original target |

| `activeTab` | Access the selected tab through explicit user action |

| `scripting` | Run target-page checks and delivery logic |

| `storage` | Store configuration, prompts, queues, templates, language, theme, logs, and recovery state locally |

| `alarms` | Wake the scheduler for due checks |

| Optional `power` | Prevent system idle sleep when explicitly enabled |

| Optional `nativeMessaging` *(GitHub Full Edition only; stripped from CWS Pure)* | Contact the separately installed local bridge for bounded status and lifecycle controls |



- **Release & Version Boundaries**: The v6.8.3 source tree, `manifest.json`, package metadata, and release manifests are locked to `6.8.3`. Chrome Web Store review and already-installed browser extensions are separate channels and may lag; the dynamic GitHub Release badge reflects the latest public Release, not necessarily this source snapshot. The historical v2.2.1 release remains scheduler-only with historical schema 3 diagnostics; current builds use **schema 8**.

- **Diagnostic Exports (`schema 8`)**: Manual JSON exports omit prompts, chat text, paths, keys, and raw exceptions, using relative millisecond timings by default (`Include exact timestamps` is opt-in only on the support page). A `timing-probe` diagnostic can retain `kind`, `status`, numeric `durationMs` / `firstMs`, and boolean `hidden`, `ok`, and `allowed` values. Exporting never uploads data automatically.

- **Windows Telemetry & Records**: Pinned Desktop Commander dependencies disable upstream telemetry via `telemetryEnabled: false` and `DESKTOP_COMMANDER_DISABLE_TELEMETRY=1`. Review full data handling boundaries in [`PRIVACY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md), [`VALIDATION.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/VALIDATION.md), and [`RUNTIME-ACCEPTANCE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/RUNTIME-ACCEPTANCE.md).



</details>



---



## Developer & Support



- **Maintainer:** Zhentong Ye ([LinkedIn](https://www.linkedin.com/in/tony-zhentong-ye/))

- **Email:** [zhentongye2028@u.northwestern.edu](mailto:zhentongye2028@u.northwestern.edu)

- **Issues & Suggestions:** [Open a GitHub Issue](https://github.com/Spartina-Technology/agent-continue/issues/new/choose)

- **Contributing:** See [`CONTRIBUTING.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/CONTRIBUTING.md) · **License:** [MIT](LICENSE)

