<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-light.svg">
  <img alt="Agent Continue — Autonomous Prompt Scheduler & OS-Persistent Windows MCP Bridge" src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg" width="100%">
</picture>

<br/>

[![GitHub Release](https://img.shields.io/github/v/release/Spartina-Technology/agent-continue?style=flat-square&logo=github&color=002FA7)](https://github.com/Spartina-Technology/agent-continue/releases/latest)
[![Source version 5.12.2](https://img.shields.io/badge/Source_Version-v5.12.2-002FA7?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/manifest.json)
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
  <a href="https://1235357.github.io/agent-continue-blog.html">Web Showcase</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/skills/agent-continue-local-ops/SKILL.md">Agent Skill</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md">Privacy</a> ·
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md">Security</a>
</p>

</div>

---

> [!TIP]
> **v5.12.2 is a source candidate.** The [latest public release](https://github.com/Spartina-Technology/agent-continue/releases/latest) may differ. Check an existing installation before reinstalling or resetting a connection.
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

## Visual Preview

<table>
  <tr>
    <td width="46%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/preview-extension.png" alt="Agent Continue Chrome Web Store Pure Scheduler" width="100%"/>
      <br/>
      <sub><strong>Product A · Chrome Web Store Pure Extension</strong><br/>Background prompt queues, local PDF/DOCX import, opt-in unlimited progression, zero focus stealing.</sub>
    </td>
    <td width="54%" align="center" valign="top">
      <img src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/preview-bridge-ui.png" alt="Agent Continue Windows Bridge One-Click Control Center" width="100%"/>
      <br/>
      <sub><strong>Product B · Standalone Windows Control Center (<code>/ui</code>)</strong><br/>Literal 1-click setup + SHA-256 <code>tunnel-client v0.0.22</code> + integrated official <code>doctor</code> + OS Task Scheduler watchdog.</sub>
    </td>
  </tr>
</table>

---

## Dual-Product Architecture

<p align="center">
  <img src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/figures/agent-continue-architecture.svg" alt="Agent Continue v5.12.2 — End-to-End Architecture & Unified Security Gate" width="100%"/>
</p>

<p align="center">
  <strong>Deep-Dive &amp; Editable Sources:</strong>
  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md">5-Stage Engineering Blog</a> ·
  <a href="https://1235357.github.io/agent-continue-blog.html">Interactive Web Edition</a> ·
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
| **`L2`** | **Windows Daemon & Watchdog** | Non-admin `AtLogOn` Scheduled Task + `bridge-port.json` (`127.0.0.1:39140..39150`) PID liveness check. |
| **`L3`** | **Transport & Tunnel Plane** | Verifies live OpenAI Tunnel readiness (`tunnelHealth.ready`) or active HTTPS Workers/Funnel relay before reporting Green; surfaces `198.18.0.0/15` Fake-IP / `429` / `1033` diagnostics. |
| **`L4`** | **Identity, Pairing & OAuth 2.1** | Counts paired browsers, DPAPI OpenAI key state, OAuth DCR clients (`<= 64` cap, rate-limited), PKCE `S256` tokens, and PIN lockout. |
| **`L5`** | **26-Tool Streamable HTTP + Stdio** | `POST /ext/self-test` executes bounded `initialize` -> `echo` (nonce) + `windows_status` round-trip, unauth `401`, and expired/unknown `Mcp-Session-Id` `404` checks. |
| **`L6`** | **Kill Switch & Fail-Closed Audit** | Physical Tray / `/ui` Pause verified against `423 BRIDGE_PAUSED` without bypassing an already-paused state; cascades `/api/revoke-all` & writes redacted `audit.jsonl`. |

### Choose Your Distribution

| Capability | Product A · Chrome Web Store Pure | Product B · Standalone Windows Bridge | GitHub Full Edition |
| --- | :---: | :---: | :---: |
| **Target Package** | `agent-continue-5.12.2-cws-store.zip` / `agent-continue-5.12.2-firefox.zip` | `agent-continue-windows-bridge.zip` / `install-bridge.ps1` | `agent-continue-5.12.2.zip` |
| **ChatGPT, Your Dot & Optional Gemini/Claude Scheduler** | ✅ | — *(OS Daemon)* | ✅ |
| **Local PDF / DOCX / Markdown / HTML Import** | ✅ | — | ✅ |
| **`nativeMessaging` Permission** | ❌ Zero *(CWS Pure)* | ❌ Zero *(No Browser Needed)* | Optional |
| **Default OpenAI Official Tunnel (`v0.0.22`)** | — | ✅ Auto-Installed & Watched | ✅ Supported |
| **6-Layer `L1–L6` + Bounded `/ext/self-test`** | — | ✅ Verified Green Only When Live | ✅ Integrated in `connect.html` |
| **Survives PC Reboot Without Chrome Open** | — | ✅ Windows Task Scheduler | via Bridge / Startup |
| **Gemini / Claude / Personal ChatGPT (`PKCE S256`)** | — | ✅ Workers / Named / Tailscale | — |
| **Physical Kill Switch & Audit Log** | — | ✅ System Tray + `/ui` | via Bridge |

---

## Quick Start

### 3 Steps from the Extension (Recommended for Brand-New Windows PCs)

Open **Agent Continue** in Chrome or Edge (fresh installs open [`connect.html`](https://github.com/Spartina-Technology/agent-continue/blob/main/connect.html) automatically; or click **Connect this computer** in the popup):

1. **Check for Bridge** first. On a new PC, expand **First installation** and choose **Copy Install Command** only after the matching release is available. Allow local Bridge access when prompted. Run the command with <kbd>Win</kbd>+<kbd>R</kbd>, choose an existing empty folder on a local fixed drive, or leave the prompt blank to cancel.
2. **Verify the workspace and channel.** Guided setup gives clients read-only access to that folder. Previously installed and manual configurations may allow writes or desktop tools. Review the actual grant before configuring an authorized tunnel. If the account changed, resolve it in the local Bridge.
3. **Verify the client.** Connect in the intended workspace. Match a fresh result from each client against the local receipt. A ready tunnel is not a client receipt. [Other clients](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md).

### 1. Install the Scheduler Extension (Chrome / Edge / Firefox)
- Install directly from the **[Chrome Web Store](https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga)**, or check **[GitHub Releases](https://github.com/Spartina-Technology/agent-continue/releases/latest)** for the matching version first. Candidate artifact names: `agent-continue-5.12.2.zip`, `agent-continue-5.12.2-cws-store.zip`, `agent-continue-5.12.2-firefox.zip`, and the Windows Bridge assets (`agent-continue-windows-bridge.zip`, `install-bridge.ps1`, `SHA256SUMS`). Follow [`LOAD-UNPACKED.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/LOAD-UNPACKED.md).
- Open any ChatGPT or Your Dot tab on `chatgpt.com` (or click **Grant Gemini / Claude access** in the extension to bind existing `/app/<id>` or `/chat/<id>` conversations), enter a prompt (or import local PDF/DOCX/MD), bind the target, and start. Pause anytime with <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Y</kbd>.

### 2. Zero-Git One-Command Windows + OpenSSH MCP Bridge (OpenAI Official Default)

On **any brand-new Windows 10/11 PC** (no Git, no Node.js, no manual `tunnel-client` download, no YAML editing, no browser required), paste this **single PowerShell command**:

```powershell
irm https://github.com/Spartina-Technology/agent-continue/releases/latest/download/install-bridge.ps1 | iex
```

*(Prefer a clickable ZIP? Download `agent-continue-windows-bridge.zip` from [GitHub Releases](https://github.com/Spartina-Technology/agent-continue/releases/latest), extract it, and double-click `Install-AgentContinue-Bridge.cmd`. From a local git clone, run `powershell -ExecutionPolicy Bypass -File .\bridge\Install-WindowsBridge.ps1`.)*

What happens automatically in **~4 seconds**:
1. Checks Node.js (`>= 22`, prefers portable LTS Node ZIP or auto-installs via `winget` if absent), PowerShell, and OpenSSH (`ssh.exe`).
2. Auto-downloads and **SHA-256 verifies** official `openai/tunnel-client v0.0.22` into `%LOCALAPPDATA%\AgentContinueBridge\bin\tunnel-client.exe`.
3. Upgrades or configures your OpenAI Official profile with the built-in **26-tool Windows + OpenSSH + Computer Use MCP** and `mcp.stdio_send_initialized_notification: true` (eliminating HTTP 409 init errors).
4. Registers **`AgentContinue Bridge Daemon`** in Windows Task Scheduler (`AtLogOn` + `AtStartup` when elevated + `RestartOnFailure` recovery, without `.vbs` wrappers) plus the System Tray Kill Switch.
5. Runs integrated official **`tunnel-client doctor --json`** and live 26-tool MCP handshake verification.
6. Opens your local unified Control Center at `http://127.0.0.1:39140/ui` (reading the active port from `bridge-port.json` across `39140..39150`) — on a brand-new PC, simply paste your **OpenAI API Key** and click **Run Auto-Setup & Heal**.

> [!IMPORTANT]
> **Need Zero-Cloudflare setup, multiple ChatGPT accounts without an Admin Key, or Gemini / Claude access?** Pick the simplest path below — every transport connects to the exact same 26-tool MCP Bridge:
>
> | New-User Scenario | Best Transport | Cloudflare Account? | OpenAI API Key? | Permanence |
> | :--- | :--- | :---: | :---: | :---: |
> | **1 ChatGPT / Dot workspace + `sk-admin-...`** | **Native OpenAI Official Tunnel** *(default)* | ❌ Zero CF | `sk-admin-...` | Permanent across reboots |
> | **Multi-account ChatGPT (`Server URL + OAuth`) / Gemini / Claude** | **[Tailscale Funnel](https://tailscale.com/download/windows)** *(Zero-CF Recommended)* | ❌ Zero CF | ❌ Zero Key | Permanent `https://<pc>.ts.net/mcp` |
> | **1-minute first-time trial (zero logins)** | **Cloudflare Quick Tunnel** | ❌ Zero Account | ❌ Zero Key | Ephemeral (`*.trycloudflare.com`) |
> | **Self-hosted cloud edge URL (`workers.dev`)** | **[1-Click Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay)** | Free `$0` tier | ❌ Zero Key | Permanent (`Mcp-Method` + OAuth ready) |
>
> Or pass `-Mode tailscale` / `-Mode cloudflare` when running `install-bridge.ps1`. See [`bridge/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md) and [`docs/ASSISTANTS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md).

---

## Built-In 26-Tool Surface (`18 Core + 8 Toggleable Computer Use`)

| Category | Scope | Exact Tools | Highlights |
| --- | :---: | --- | --- |
| **PowerShell & Status** | Core (3) | `echo`, `windows_status`, `windows_powershell` | UTF-8 multiline-safe PowerShell execution (up to 3600s timeout), full current-user environment. |
| **Interactive Processes** | Core (5) | `start_process`, `interact_with_process`, `read_process_output`, `list_processes`, `kill_process` | Long-running REPLs, builds, training scripts, and live terminal sessions across turns. |
| **Full Filesystem** | Core (8) | `read_file`, `write_file`, `edit_file`, `create_directory`, `list_directory`, `move_file`, `stat_file`, `search_files` | Cross-drive file management with built-in sensitive path guard & optional workspace allowlist. |
| **OpenSSH Jump-Host** | Core (2) | `ssh_exec`, `research_ssh` | Connects cleanly from local Windows to remote Linux/GPU clusters via `~/.ssh/config`, with bounded `fallbackJumpHosts` retry on SSH transport/connect failure (`255` or timeout only, never `1..254`) and sanitized `taskId` audit correlation. |
| **Desktop Computer Use** | **Toggleable (8)** | `desktop_screenshot`, `desktop_list_windows`, `desktop_focus_window`, `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, `desktop_clipboard`, `desktop_browser_open` | Current logged-in desktop screenshots (MCP `ImageContent`), UIA accessibility tree with password redaction, Win32 `SendInput`, clipboard, and authenticated local browser opening (`http`/`https` only). Toggleable live in `connect.html`, `/ui`, & `bridge-policy.json`. |

> [!CAUTION]
> **Once connected and authorized, a conversation can read/write files, execute shell commands and manage processes across the selected Windows account, not just the installation folder. This is not a sandbox.**
> Sensitive path protection (blocking `.ssh` private keys, browser `Login Data`/`Cookies`, `.aws/credentials`, and bridge secrets) and the physical System Tray / `/ui` Kill Switch are enabled by default. Review [`PRIVACY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md) and [`SECURITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md) before granting access.

---

## Technical Architecture & Documentation

| Topic | Document |
| --- | --- |
| **Documentation Index & `L1–L6` Troubleshooting** | [`docs/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/README.md) · [`docs/TROUBLESHOOTING.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/TROUBLESHOOTING.md) · [`skills/agent-continue-local-ops/SKILL.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/skills/agent-continue-local-ops/SKILL.md) |
| **5-Stage Engineering Deep-Dive (EN / 中文)** | [`docs/ENGINEERING-BLOG.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md) · [`docs/ENGINEERING-BLOG.zh-CN.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.zh-CN.md) · [`1235357.github.io/agent-continue-blog.html`](https://1235357.github.io/agent-continue-blog.html) |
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
| **Page handling** | Exact target identity checks, mandatory replacement of unsent text, pending-attachment removal, continuous pre-submission recovery |
| **Background operation** | Does not activate the target tab or use the system clipboard |
| **Local interface** | English and Simplified Chinese; system, light, and dark themes; prompt text hidden until explicitly shown |
| **Records** | Up to 200 locally timestamped activity entries; schema 7 diagnostic JSON exports default to relative timings and omit stored free-text messages |
| **Recovery** | Saved task recovery when the original target is uniquely identified; no automatic opening of a missing target |

### One Submission Mechanism per Attempt & Composer Priority

Each attempt requires a current background permit and uses one submission mechanism. Automatic mode first uses an available Send button in the bound target composer; otherwise it uses `Ctrl+Enter` in Your dot or `Enter` in ordinary ChatGPT. Explicit button-only and `Ctrl+Enter`-only modes are also available.

**Scheduled sends initially replace unsent text and remove pending attachments in the bound conversation.** A supported editor can use its public model interface for long text; the event fallback enters long prompts in segments without intentionally adding blank lines at segment boundaries. During persistent delivery, nonempty readable prepared composer text may be adopted after a website change or normalization instead of repeatedly refilling it. Confirmation requires a matching new user-message marker; text matching is approximate and includes partial matches against prepared text or the configured prompt. A terminal unknown send result pauses the task without increasing the confirmed-send count — inspect the conversation before resuming.

### Local File Import

Text, Markdown, structured text, HTML, DOCX, and text-based PDF are processed locally using bundled PDF.js (zero online converter or runtime CDN). Queue supports up to 50 items; parser safeguards enforce DOCX/PDF up to 5 MiB, DOCX body XML up to 4 MiB, and PDF up to 100 pages with a 20-second timeout. See [`FILE_FORMATS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/FILE_FORMATS.md).

</details>

<details>
<summary><strong>Updating an Already-Bound Plugin & Private Plugin Archive</strong></summary>

### Updating a Plugin Already Bound to Your Account

The plugin registration lives on your ChatGPT account, not in a local file. When the MCP server's tool names, descriptions, or schemas change, **restart the local MCP host, open Plugins in ChatGPT, select the existing connection, and choose Refresh**; confirm the advertised tool list changed, then start a **new conversation** and rerun affected steps there. **Do not add a duplicate custom MCP server** or re-run registration for a metadata update.

### Private Plugin Archive (`--chatgpt-app-id`)

```bash
python scripts/package.py --chatgpt-app-id <asdk_app_...> --output-dir <existing directory outside the checkout>
```

Generates `agent-continue-windows-private-chatgpt.zip` containing `.codex-plugin/plugin.json` and `.app.json` (zero keys or credentials). Import in ChatGPT via **Plugins → Add → Upload plugin archive**.

</details>

<details>
<summary><strong>Permissions, Privacy & Diagnostic Schema 7 Disclosures</strong></summary>

| Permission | Purpose |
| --- | --- |
| `https://chatgpt.com/*` | Identify the bound target, inspect state, fill composer, submit prompts, and recover the original target |
| `activeTab` | Access the selected tab through explicit user action |
| `scripting` | Run target-page checks and delivery logic |
| `storage` | Store configuration, prompts, queues, templates, language, theme, logs, and recovery state locally |
| `alarms` | Wake the scheduler for due checks |
| Optional `power` | Prevent system idle sleep when explicitly enabled |
| Optional `nativeMessaging` *(GitHub Full Edition only; stripped from CWS Pure)* | Contact the separately installed local bridge for bounded status and lifecycle controls |

- **Release & Version Boundaries**: Source version, GitHub Releases, package version (`5.12.2`), Chrome Web Store review, and installed browser extension versions are tracked separately. The historical v2.2.1 release remains scheduler-only with historical schema 3 diagnostics; current builds use **schema 7**.
- **Diagnostic Exports (`schema 7`)**: Manual JSON exports omit prompts, chat text, paths, keys, and raw exceptions, using relative millisecond timings by default (`Include exact timestamps` is opt-in only on the support page). A `timing-probe` diagnostic can retain `kind`, `status`, numeric `durationMs` / `firstMs`, and boolean `hidden`, `ok`, and `allowed` values. Exporting never uploads data automatically.
- **Windows Telemetry & Records**: Pinned Desktop Commander dependencies disable upstream telemetry via `telemetryEnabled: false` and `DESKTOP_COMMANDER_DISABLE_TELEMETRY=1`. Review full data handling boundaries in [`PRIVACY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md), [`VALIDATION.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/VALIDATION.md), and [`RUNTIME-ACCEPTANCE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/RUNTIME-ACCEPTANCE.md).

</details>

---

## Developer & Support

- **Maintainer:** Zhentong Ye ([LinkedIn](https://www.linkedin.com/in/tony-zhentong-ye/))
- **Email:** [zhentongye2028@u.northwestern.edu](mailto:zhentongye2028@u.northwestern.edu)
- **Issues & Suggestions:** [Open a GitHub Issue](https://github.com/Spartina-Technology/agent-continue/issues/new/choose)
- **Contributing:** See [`CONTRIBUTING.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/CONTRIBUTING.md) · **License:** [MIT](LICENSE)
