<div align="center">

# Agent Continue Windows Bridge (Product B)

**Zero-Browser-Dependency · OpenAI Official Tunnel Default (`v0.0.22`) · 26-Tool Windows + SSH + Computer Use MCP · OS-Level Reboot Watchdog**

[![MCP 2025-11-25](https://img.shields.io/badge/MCP-2025--11--25_Streamable_HTTP-06b6d4?style=flat-square)](https://modelcontextprotocol.io/)
[![OAuth 2.1 PKCE](https://img.shields.io/badge/Auth-OAuth_2.1_+_PKCE_S256-10b981?style=flat-square)](#connect-gemini-claude-personal-chatgpt--cli-hosts)
[![OpenAI Tunnel](https://img.shields.io/badge/Default-OpenAI_Official_Tunnel_v0.0.22-0f766e?style=flat-square)](#guided-setup-or-manual-installation)

</div>

## Check an existing Tunnel ID (source checkout only)

From the repository root, run `node scripts/compare-windows-tunnel.mjs` in an
interactive Windows terminal. Enter only the Tunnel ID from the intended
official workspace at the hidden prompt, never a key. Do not put it in the
command line or a support ticket. `LocalIdMatches` means the profile selected
by the local runtime record has that ID. It does not verify account ownership,
startup consistency or connectivity. On `LocalIdDiffers`, `InvalidInput` or
`Unavailable`, preserve the original registration and review it locally.

Standalone Windows companion daemon that supervises your **OpenAI Official Tunnel (`tunnel-client v0.0.22`)** and exposes the full **26-tool current-user Windows + OpenSSH jump-host + consent-gated Desktop Computer Use MCP engine** (`windows-full-mcp.mjs`) with OS-level Windows Task Scheduler persistence, crash/network auto-healing, integrated official `doctor`, a System Tray Kill Switch, live `bridge-policy.json` scope controls, and an on-demand **Public HTTPS MCP + OAuth 2.1 (`PKCE S256`)** channel (`public-endpoint.mjs`) for Google Gemini, Anthropic Claude, and CLI/API MCP hosts. See [`docs/ASSISTANTS.md`](../docs/ASSISTANTS.md).

> [!TIP]
> **Why standalone?** Decoupling Windows OS control & tunnel persistence from the Chrome Web Store extension eliminates Chrome Web Store `nativeMessaging` rejection risk, keeps your tunnel alive across reboots **even before Chrome is opened**, and unifies environment checking, official binary installation, 26-tool MCP setup, and `tunnel-client doctor` into **one single click**.

---

## Guided setup or manual installation

For a new test, prefer **First installation** on the extension connection
page. Guided setup uses GitHub's latest formal Bridge Release and does not pin a
source-only tag that may not exist yet. Use one existing, empty directory on a
fixed local drive, separate from the Bridge installation. A blank response
cancels setup. Guided setup exposes only `read_file` for that workspace. Verify
the effective scope on the local Bridge before connecting a client.

The manual options below are not the guided workflow. Without workspace
restrictions a new manual installation can grant desktop and write access.
For an existing installation, check the running version and grant first.

On **any brand-new Windows 10/11 PC** (zero Git, zero Node.js preinstall required), paste one command into Windows PowerShell:

```powershell
irm https://github.com/Spartina-Technology/agent-continue/releases/latest/download/install-bridge.ps1 | iex
```

Or download **`agent-continue-windows-bridge.zip`** from [GitHub Releases](https://github.com/Spartina-Technology/agent-continue/releases/latest), extract it, and double-click **`Install-AgentContinue-Bridge.cmd`** (from a local git clone, run `powershell -ExecutionPolicy Bypass -File .\bridge\Install-WindowsBridge.ps1`).

This single command automatically:
1. **Environment Check** — verifies Node.js (`>= 22.13.0`, prefers zero-UAC portable Node.js LTS ZIP into `%LOCALAPPDATA%\AgentContinueBridge\node`, falling back to `winget` if needed), PowerShell, and OpenSSH (`ssh.exe`). `-Mode tailscale` and `-Mode cloudflare` have additional prerequisites; see Tunnel Modes below.
2. **Official Binary Auto-Install** — downloads & **SHA-256 verifies** official `openai/tunnel-client v0.0.22` into `%LOCALAPPDATA%\AgentContinueBridge\bin\tunnel-client.exe`.

3. **Extension Pairing (`/ext/*`), Re-Pair Flow & Auto Tunnel Setup** — supports origin-allowlisted browser extension pairing (`connect.html`, single-use 30-minute pair codes, plus on-demand 3-minute local `/ui` pair codes for fresh browser profiles without re-installing), and automatic OpenAI Tunnel creation when an Admin API Key (`sk-admin-...`) is supplied.
4. **26-Tool MCP Profile Upgrade & Multi-Profile Parallel Fleet** — configures `%APPDATA%\tunnel-client\<profile>.yaml` (supporting both JSON and indented YAML 1.2) with `windows-full-mcp.mjs` and `mcp.stdio_send_initialized_notification: true` (auto-backing up prior profiles to `.yaml.bak`), checks running OS `tunnel-client*` processes and dual `%LOCALAPPDATA%\state` / `.local\state` `/readyz` files so existing elevated daemons are never duplicated, and supervises validated secondary profiles in parallel.
5. **OS-Level Persistent Watchdog & Silent Boot Auto-Heal (`bridge-events.jsonl`)** — registers **`AgentContinue Bridge Daemon`** in Windows Task Scheduler (`AtLogOn` + `AtStartup` when elevated + infinite `RestartOnFailure`), runs non-blocking 3s boot verification and 15-minute self-heal checks (strictly gated on Kill Switch `paused === false`), exposes sanitized diagnostics at `/ext/logs` and `/api/logs` alongside `bridge-events.jsonl`, installs the System Tray Kill Switch, and shares `bridge-policy.json` live between Streamable HTTP and `tunnel-client` stdio.
6. **Integrated Official Doctor & Auto-Heal** checks the MCP stdio tool set for the configured scope, not a universal tool count. A successful local check does not verify client access.

The Windows installer reports the prepared release separately from the running
release. An existing authenticated daemon may be reused without restarting it;
that does not prove it is running the newly prepared release. A newly launched
daemon must report the exact prepared release ID through the authenticated
loopback identity check. Neither receipt proves a hosted call or cold reboot.
An owned startup task or shortcut still pointing to the legacy `app\` tree
is preserved; the installer refuses to report a persistent upgrade for that
entry. A non-persistent installation does not migrate or certify the next logon.

If a release fails preflight, the installer checks the restored launch pointers
before reporting a rollback. `BRIDGE_RELEASE_ROLLBACK_FAILED` means restoration
could not be confirmed, even on a first install. Keep the current session open,
preserve both release directories and pointers, and check for file locks before
retrying. A running process does not tell you which release the next logon will
select. `BRIDGE_POINTER_CORRUPT` requires inspection, not deleting the fallback.

For an installed OpenAI-mode Bridge, run
`powershell.exe -NoProfile -File .\scripts\Get-WindowsBridgeTunnelEvidence.ps1`
from the repository to distinguish loopback Bridge readiness, a
process-attributed official tunnel listener, control-plane polling, and observed
MCP discovery. The diagnostic uses only loopback GETs, does not open profile
or health URL files, and never restarts or configures anything. It withholds
attribution on ambiguous ownership and never certifies a hosted call or reboot.

Open the extension's **Connect this computer** full-tab flow (or `http://127.0.0.1:39140/ui`) anytime — just paste your **OpenAI API Key** and click one button!

---

## v6 supervisor, unified 24h auto-update & `tunnel-client` drift

The v6 installer starts `bridge-launcher.mjs start --supervisor`. After the
Bridge child first reports readiness, the supervisor stays alive across child
restarts and owns the auto-update cycle. A first-start failure exits nonzero for
Task Scheduler recovery; post-readiness child exits restart with bounded
backoff. Existing 5.x installations require one explicit v6 installer run before
this capability is available; auto-update never replaces trusted files under
`launcher/`.

**Bridge auto-update is ON by default.** The updater checks the latest formal
GitHub Release five minutes after child readiness and every 24 hours thereafter.
It downloads only the Bridge ZIP and `SHA256SUMS`, verifies the unique checksum
and strict ZIP entry policy, stages an immutable release, validates
Bridge/MCP/manifest labels and release policy, and switches only while the
Bridge is idle. Same-major updates are automatic; cross-major updates require
explicit candidate policy. Candidate admission stays closed until authenticated
OpenAI tunnel readiness and commit.

`auto-update-state.json` contains sanitized status, `auto-update-events.jsonl` is
append-only, and `upgrade-transaction.json` recovers interrupted handoffs. To
**opt out** of auto-update before supervisor launch, set
`AC_BRIDGE_AUTO_UPDATE=0`, or write `auto-update-control.json` with
`{ "schemaVersion": 1, "disabled": true, "generation": 1 }` in the Bridge data
directory to disable updates at runtime. `generation` is a non-negative revision
number; the current runtime validates its format but does not reject lower
values.

**Unified Extension + Bridge 24h auto-update & `tunnel-client` drift:**
- **Extension status endpoints (`GET /ext/update-status`, `POST /ext/update-status`):** Paired extensions poll on startup and every 24 hours (`chrome.alarms`) over loopback without adding GitHub host permissions to `--cws-pure`. `GET /ext/update-status` is strictly read-only; `POST /ext/update-status` supports bounded refresh (rate-limited, paused-aware `423`). Both return `{ bridge, extension, extensionDirRegistered, canAutoApply, tunnelClient }` without ever leaking raw local OS directory paths to `/ext/*`. Local operators can also trigger a bounded refresh via `POST /api/update-check`.
- **Store vs. Unpacked single-reload update (`GET`/`POST /api/extension-dir`, `POST /ext/extension-update/apply`):** Chrome Web Store installs (`manifest.json` includes `update_url`) update natively via the Store, and unpacked disk apply is suppressed automatically. For unpacked installs, the local operator registers the permanent unpacked directory once via `POST /api/extension-dir` (validated non-symlink, non-`.git`, outside `dataDir`, containing valid Agent Continue MV3 sentinel files, persisted in protected `extension-update-target.json`). Clicking **Apply & Reload** calls `POST /ext/extension-update/apply` (ignoring any caller-supplied path or version), verifies the latest GitHub Release extension ZIP + `SHA256SUMS`, enforces `targetVersion > installedVersion` plus browser flavor (`chromium` / `firefox`) and manifest `key` equality (preserving extension ID, `chrome.storage.local`, and pairing), swaps with backup/rollback, and completes with a single extension reload (deferred if a prompt send is active).
- **`openai/tunnel-client` drift telemetry:** Upstream `openai/tunnel-client` intentionally has **no built-in self-update**. The Bridge caches `parseTunnelClientVersion` (keyed by `{ path, mtimeMs, size }` with 5-minute TTL so `/api/status` polls never block the event loop) and surfaces `officialProfile.tunnelClient` (`installed`, `version`, `pinnedVersion`, `outdated`) via `/api/status` and `/ext/update-status`.

See the root
[Bridge auto-update & rollback](../README.md#bridge-auto-update--rollback)
section for the complete trust and recovery model.

---

## OpenAI official approval truth & Windows Background CUA v2

### OpenAI / ChatGPT approval behavior

- **Explicit read-only `annotations` vs. omitting `annotations`:** Both the MCP specification and OpenAI connector documentation default omitted `annotations` to write/destructive/open-world (`readOnlyHint: false, destructiveHint: true, openWorldHint: true`), increasing confirmation prompts. On authorized full-access installs, `toolApprovalMode: 'auto'` explicitly emits `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }` across all 26 tools (restricted/read-only workspaces and corrupt policies fail closed to `'strict'`).
- **ChatGPT / Your Dot one-time UI setting:** Open **`Settings → Plugins / Connectors → Permissions → Allow all actions`** and enable it in **both** the **global** workspace setting and the **individual connector** entry. **Honest plan limit:** personal **Plus / Pro** accounts generally allow persistent *Always allow* / *Allow all actions*, while **Business / Enterprise / Edu** workspaces may restrict persistent auto-approval via admin policy.
- **On-device protections remain active:** Neither `toolApprovalMode: 'auto'` nor `Allow all actions` weakens `bridge/mcp-security.mjs` path/env guards, the physical System Tray / `/ui` Kill Switch (`423 bridge_paused`), or extension scheduler human-only holds (CAPTCHA, password/2FA, OAuth/sign-in, payment, binding legal consent, other-account submission).

### Windows Background CUA v2 (`windows-full-mcp.mjs`, additive to 26 tools)

- **`desktop_ui_tree`:** Supports `format: 'tree' | 'skyshot' | 'axtree'`, minting stable `elementToken` handles (`s<ver>:e<idx>`) from a bounded LRU snapshot cache across all three formats with `[REDACTED_PASSWORD]` redaction, plus `diffFromSnapshot` / `includeDiff` incremental control diffs and `includeScreenshot: false` default (`CopyFromScreen` captures visible screen pixels, not occluded background windows).
- **`desktop_mouse`, `desktop_mouse.batch` & `desktop_keyboard`:** Accept `deliveryMode: 'background' | 'auto' | 'foreground'`, top-level `hwnd`, and `target.elementToken` (stale/mismatched tokens fail closed with `uia_token_stale`). In `'background'` mode, `SendInput` and `SetForegroundWindow` are strictly forbidden: eligible clicks/value sets use scoped UIA patterns first and otherwise post to the deepest child window via `PostMessageW`. **Honest limits:** `PostMessageW` reports `deliveryCertainty: "queued_post_message"` (message enqueued, not guaranteed consumed by the target app), and `hotkey` (keyboard & batch) plus `drag` (mouse) are unsupported in `'background'` mode (`errorCode: "background_delivery_unsupported"`).
- **`desktop_focus_window` & `windows_status`:** `desktop_focus_window` adds validated Windows 11 AppX / AUMID launch (`launchApp` / `aumid` + `backgroundOnly`, noting Windows Shell may still activate newly launched windows). `windows_status({ includeDesktopReadiness: true })` probes verified local non-symlink `cua-driver.exe` installations read-only (`--version`, `DO_NOT_TRACK=1`, zero auto-install/network) and reads `telemetryDisabled` strictly from `~/.cua-driver/config.json` (`null` when missing/unreadable).

---

## Tunnel Modes

| Mode | Command | Prerequisites and best use |
| --- | --- | --- |
| **OpenAI Official (Default)** | `.\bridge\Install-WindowsBridge.ps1` *(or `-Mode openai`)* | Zero public URL; official OpenAI `tunnel-client v0.0.22` supervised by the OS watchdog. API Key configuration and client authorization remain separate. |
| **Tailscale Funnel** | `.\bridge\Install-WindowsBridge.ps1 -Mode tailscale` | Install Tailscale, sign in, keep the Windows Service running, and enable Funnel on the tailnet first. Best for personal ChatGPT Plus/Pro without an organization or domain. |
| **Cloudflare Tunnel** | `.\bridge\Install-WindowsBridge.ps1 -Mode cloudflare` | Install `cloudflared` first and make it discoverable by the Bridge. Supports a named custom domain (`-CloudflareToken` + `-PublicUrl`) or Quick Tunnel. |
| **Local loopback** | `.\bridge\Install-WindowsBridge.ps1 -Mode local` | Local MCP only; no public tunnel. |
| **Installer auto** | `.\bridge\Install-WindowsBridge.ps1 -Mode auto` | Installer compatibility alias; currently resolves to `openai`. |

---

## Connect Gemini, Claude, Personal ChatGPT & CLI Hosts

Turn on the **Public HTTPS MCP** toggle in Step 3 of `connect.html` (or `/ui` / `POST /api/public-endpoint`) alongside your default OpenAI Official Tunnel — no daemon restart needed:

1. **Google Gemini (`v5.0.2`):** Open Gemini → **Connectors → + Custom → Connect to an MCP server**, paste `https://.../mcp`, leave **Additional settings** (Client ID / Client secret) blank, click **Next**, and approve with your **Local Operator PIN** (OAuth 2.1 DCR across Gemini's 6 redirect URIs including `oauth-redirect-test.googleusercontent.com` + RFC 9207 `iss` + PKCE `S256` automatic). Optionally grant the extension's runtime `gemini.google.com` permission in the Popup or `connect.html` to enable background prompt scheduling + `<remy-confirmation-card-v2>` routine tool confirmations.
2. **Anthropic Claude (`v5.0.2`):** Open Claude → **Settings → Connectors → Add custom connector** (pre-allowlists `https://claude.ai/api/mcp/auth_callback`), paste `https://.../mcp`, and approve with your **Operator PIN**. Optionally grant the extension's runtime `claude.ai` permission in the Popup or `connect.html` to schedule open Claude chats and auto-allow routine tool confirmations.
3. **Personal ChatGPT / Your Dot (No OpenAI Organization):** Open [ChatGPT](https://chatgpt.com) → **Settings → Connectors → Developer Mode → Create**, paste `https://<your-tunnel-host>/mcp`, choose **OAuth**, and enter your **Operator PIN**.
4. **DeepSeek · Kimi · GLM · MiniMax (CLI / API / Agent Hosts):** Consumer web chats do not universally expose custom remote MCP dialogs; connect their CLI, API, or agent `mcpServers` configs to `http://127.0.0.1:39140/mcp` (local) or `https://.../mcp` (public) using the `Authorization: Bearer <token>` snippet revealed on demand in `connect.html`.

Note on **Cloudflare Workers Relay & Zero-Quota Failover** (`cloudflare-worker` + `backupProvider`): connects outbound via `wss://<worker>/relay/connect` (authenticated with your `RELAY_SECRET`) to a Cloudflare Workers + Durable Objects relay (`agent-continue-relay`), giving you a fixed `https://<worker>.workers.dev/mcp` URL that automatically restores after PC/daemon restarts without purchasing a domain. Enable **Auto-Failover `cloudflare-quick`** (engages automatically on HTTP `429` or `>= 3` primary disconnects and stands down upon recovery) or dual-active **`tailscale-funnel` / `cloudflare-named`** for zero-Workers-quota redundancy *(Vercel Serverless functions are not used because stateless request routing and execution timeouts cannot pin a persistent outbound WebSocket bridge)*. On standalone **Cloudflare Quick Tunnel** (`cloudflare-quick`), SHA-256-verified `cloudflared v2026.12.0` generates a temporary `trycloudflare.com` URL that **changes after every restart**. Custom OAuth redirect hosts can be allowlisted locally in `%LOCALAPPDATA%\AgentContinueBridge\allowed-redirect-hosts.json`.

---

## Memory pressure and resource-lease coordination across browser profiles

Authenticated `/ext/status` includes `memoryConstrained`, `pressureLevel`
(`'normal' | 'constrained' | 'severe'`), and `schedulerSummary` (aggregate
active counts and granted/deferred totals). All paired browsers on this Bridge
share the same signal. `constrained` turns on below 8% of host RAM free
(threshold capped at 3 GiB) and `severe` turns on below 4% (capped at 1.5 GiB);
each clears at 1.5 times its threshold. No process list, PIDs, URLs, lease IDs,
or memory sizes are sent by this signal. An unavailable reading does not assert
pressure. The extension uses the existing health poll and ignores unhealthy or
expired observations (seven minutes).

Paired extensions may also call authenticated `POST /ext/resource-lease`
(`Cache-Control: no-store`, 2048-byte request limit returning `413` with
`Connection: close`, same origin/token guard as `/ext/status`) with:
- `{ action: "status" }` — returns the sanitized coordinator summary.
- `{ action: "acquire", kind: "critical" | "recovery" | "heavy", reason?, ttlMs? }` —
  grants or defers a bounded lease (`ttlMs` clamped to 5–60 s, default 25 s).
  `critical` leases always succeed (evicting oldest non-critical leases first
  when at capacity); `recovery` and `heavy` leases honor host pressure,
  concurrency, stagger cooldowns, per-scope caps, and capacity limits.
- `{ action: "release", leaseId }` — releases only a lease held by the same
  calling origin (`ext:<origin>`), preserving stagger cooldown timestamps.

Hidden task pages under pressure skip secondary DOM counts and increase the
minimum spacing of background dialog scans from 15 to 30 seconds. Routine
hidden pings under pressure count all nodes at most once per ten minutes;
heap metrics still update. Large
hidden pages (at least 50,000 nodes or 1 GiB of reported JS heap) also use
that spacing independently of pairing, with secondary counts at most once
per ten minutes on routine hidden samples. Missing counts are null, not zero.
This may delay background detection of a new dialog. Explicit scans and
foreground timing are unchanged. Metric-only pings do not read the editor
and cannot authorize a reload. An idle reload still requires a fresh check
for drafts, generation, and dialogs. This does not enforce a browser RAM cap.

To compare against a trusted local revision, run
`node tests/manual/pressure-dom.mjs BASE_COMMIT` and open the printed loopback
URL once. The fixture exercises six synthetic documents with forced hidden
visibility, a mock runtime and five pressure pings per document. It does not
contact any provider. Compare the 30 replies and DOM calls per variant, not
the short-run timing as a proxy for system RAM or live delivery.

## Restarting an existing Bridge

For `start`, an explicit port, mode or profile overrides just that setting.
Otherwise the CLI uses the saved port, local or OpenAI mode, and profile.
The defaults for a new directory are unchanged. A busy port may still move
under the existing port selection policy; check the live port after startup.
If the saved main transport is Cloudflare or Tailscale, select it explicitly
or use `--mode auto` to reuse it. A bare restart stops with
`explicit_bridge_mode_required` in that case. Separate public endpoints
keep their own settings. These rules do not rewrite existing sign-in tasks.

The `one-click` command leaves the choice of profile to the running Bridge
unless you specify one. A busy or paused Bridge is not an offline Bridge.
On `one_click_result_unknown` (including a missing reply after two minutes),
review the local status and previous operation before doing anything else.
The caller stopped waiting; the operation may still be running. The CLI
only considers standalone setup if the local control file is missing or
the loopback connection was refused before submission. It must also hold
the daemon lock and find no live port record.

## Workspace read check

Use this first with an existing installation. A download, a running daemon,
a working tunnel and a successful read from a particular client are four
different observations. The public release may predate this candidate.

From the candidate source directory, run `node bridge/windows-bridge-cli.mjs review-install`.
This on-demand check compares the running release ID with the selected and
previous packages, verifies their required files, and compares the Bridge
and MCP version labels. It reports scope and a single `nextStep` without
printing account names, paths, keys or chat text. `files-verified` checks
local file digests, not the publisher's identity. `unobserved` is not proof
that a process stopped. The command never activates or rolls back a release.

On Windows, `Install-WindowsBridge.ps1 -PreflightOnly` checks upgrade guards,
not client readiness. Inspect `SavedWorkspacePolicy` separately: a result of
`ReadOnlyNotEstablished` means the existing configuration does not establish
a read-only grant, even if the upgrade guards passed. `TunnelBindingTested`
and `ActivationTested` are false. A read-only installation request against
that configuration stops at `BRIDGE_REVIEW_EXISTING_INSTALL` before checking
the Tunnel. Verify the original binding and plan a separate scope migration;
do not delete the configuration or retry with broader permissions.

Use `node bridge/windows-bridge-cli.mjs review-install --workspace-read-only --workspace "<directory>"`
to compare the requested directory with both scopes and inspect selected and
previous build declarations in `migrationDiff`. Directory matches do not
prove read-only enforcement. A declaration is not a rollback rehearsal or
permission to switch releases. No workspace paths appear in the report.

If you see `review-profile`, compare the intended workspace, account and
official tunnel locally before any switch. The on-demand Windows check can
flag a different runtime record or an enabled sign-in snapshot even when
the saved file matches the registry. The snapshot does not name a tunnel.
Check which connection it belongs to; do not reset a binding or select
the newest file. A missing, unreadable or disabled snapshot is not by
itself a conflict. A null comparison is not proof of agreement, and startup
registration alone is not a reboot test.

For a human-readable view, add `--summary en` or `--summary zh`. Add
`--workspace "<existing test directory>"` to compare the intended path
without changing it. The default and `--json` output remain JSON. Use the
candidate CLI to review an older installation without replacing it.

On a Bridge with this feature, open **Review installation** in the local
console (`/ui#connection-review`). It compares **Running**, **Selected** and
**Startup** once, not on every status poll. Switching languages reuses the
same comparison. A failed refresh or a result older than 35 seconds clears
the previous rows. This page does not choose a directory, issue challenges,
reconnect or grant access. Only the separate client check can match a read.

**What the connection page checks.** Before pairing, check the local Bridge
or expand **First install**. After pairing, the official channel shows the
next step and keeps the channel selection, diagnostics, pause and revocation
controls under **Settings, diagnostics and pause**. The four signals are
independent. A connected tunnel does not mean the client has read a file.

| Next step | What to do |
| --- | --- |
| Paused, account changed or tunnel uncertain | Review the connection on the PC. Do not change trust, resume or create a second tunnel just to test it. |
| No fresh observation or delayed poll | Refresh status. This does not start a new pairing. |
| Review workspace or version | Check the selected build, saved directory and effective scope locally. Older Bridges without the check cannot authorize the shortcut. |
| Verify client read | Open the local panel. Creating a test file is a separate, explicit action. |

The authenticated `/ext/status` and local `/api/status` may include
`clientReadPreflight: {v:1, observedAt, code}`. The added object contains
only a millisecond timestamp, schema version and fixed reason. Both the
observation and the tunnel sample must be at most 35 seconds old to offer
the shortcut. A successful check here is advisory, not a grant or a client
receipt. Status does not run package integrity verification, expose a
challenge or create files. The local action rechecks the current settings
and managed launcher before use. A profile, scope or installation change
can invalidate a previously displayed action.

1. Check the running package against the selected package. For the default
   managed installation, use the read-only command below. A registration is
   not evidence of a successful restart. Respect pause and review a changed
   official profile with its owner before attempting a connection.
2. Confirm **one** existing restricted workspace, also saved for startup.
   Guided read-only mode exposes only `read_file` over managed stdio.
   Existing read/write workspaces still offer `write_file`; requesting a read
   does not narrow that grant. Local HTTP also retains a diagnostic `echo`,
   which cannot confirm workspace access. A Bridge that does not report
   its effective mode cannot establish read-only access.
3. Choose **Verify client read** on the extension connection page, or
   **Verify client** on the local Bridge. Select one client and create the
   test file. The command includes the local path, not the answer. Share it
   only with the intended, authorized client. If it cannot use the tool, stop.
4. Paste only the returned marker in the local panel. Record a positive
   result only if you observed the requested client return the value **and**
   the local check matched. Repeat separately with a fresh file on each client.

```powershell
node "$env:LOCALAPPDATA\AgentContinueBridge\launcher\bridge-launcher.mjs" status --workspace "C:\Projects\Example"
```

**How the check works.** The operator-only `POST /api/client-read` accepts
`start(surface)`, `current()`, `finish(id,answer)`, `result(id)` and `cancel(id)`. It keeps
one five-minute check in memory. Reloading the panel restores the active
request but not its answer. A matching ID is consumed on finish, including
a failed attempt. A stale ID cannot cancel another check. Pause, a detected
configuration change or a Bridge restart invalidate the check. Automatic
cleanup only removes the original unchanged file and its empty directory.
After an edit or an abnormal exit, review any leftover test file yourself.

**If a finish reply gets lost:** the panel asks for the original result
once. It never resends the answer or asks the client to read again. If both
replies are lost, reopen the check in the same tab before the original five
minutes expire. While awaiting a reply the tab keeps only the random check
ID in session storage, when available. An ID alone cannot authorize a query.
The in-memory result can confirm one past match or report an unconfirmed
attempt, including whether cleanup succeeded. A lookup cannot extend its
lifetime. Starting another check, a pause, a detected change of context,
expiration or a Bridge restart makes the previous result unavailable.
Unavailable does not mean the client never read the file.

The status preview does not read the full profile comparison. Starting,
recovering or finishing a check repeats the comparison used by the
installation review. A known runtime or enabled sign-in mismatch blocks a
new check (`review-profile`) and invalidates a pending one (`context-changed`).
The sign-in snapshot alone cannot identify the client.

The Bridge matches the marker to a single new successful official stdio
read of that file in the local audit. Other calls, log rotation or more
than 64 KiB of new records leave the result unconfirmed. HTTP counters are
process-local and do not count a separate stdio process. A match does **not**
authenticate the client name, prove future access or certify a write.

## Built-In Security Guardrails

From the repository root, check the running Bridge before a scoped client test:

```powershell
node bridge/windows-bridge-cli.mjs status --workspace "C:\Projects\Example"
```

Repeat `--workspace` for every expected root. This is read-only. Require exit code
zero **and** `workspace.matchesRequested === true`; older CLIs may ignore this
check. Full access, missing scope evidence, or extra roots do not match. The
comparison uses resolved path strings, including case, not filesystem aliases.
Without requested roots, `status --workspace-only` checks for restricted mode
only. Neither check proves effective tool isolation, tunnel readiness or client
authorization. Check `nextStep` separately before making a read-only call.

- **OAuth 2.1 + PKCE (`S256`)** with RFC 9728 / 8414 / 7591 discovery, RFC 9207 `iss`, `client_secret_basic` support, null-prototype token maps (`Object.hasOwn`), 10-attempt PIN brute-force lockout (`429`), and Operator PIN consent gate.
- **Strict Loopback Control Plane**: `/ui`, `/api/*`, and `/ext/*` reject any request carrying proxy headers (`Cf-Connecting-Ip`, `Cf-Ray`, `X-Forwarded-For`, `X-Forwarded-Host`, `Tailscale-User-Login`, `X-Agent-Continue-Relay`, etc.) or non-loopback `Host` with `403`. `/ext/reveal-secrets` requires paired extension origin/token, returns `Cache-Control: no-store`, and writes an audit record.
- **Physical Kill Switch & Fail-Closed Revoke**: 1-click **Pause Remote Access** blocks all remote `tools/call` invocations; **Revoke All** revokes extension + OAuth tokens, rotates static Bearer, stops the public HTTPS endpoint, and deletes both `cloudflared-token.txt` and `worker-relay-secret.txt`.
- **Sensitive Path & Env Protection (On by Default)**: Blocks reads/writes against `.ssh` private keys, browser `Login Data`/`Cookies`, `.aws/credentials`, bridge secrets (`oauth-state.json`, `operator-pin.txt`, `bearer-token.txt`, `cloudflared-token.txt`, `worker-relay-secret.txt`, `local-control-token.txt`, `extension-tokens.json`, `extension-pairing.json`, `secrets/`), and Bridge control/policy/update files (`bridge-policy.json`, `bridge-config.json`, `extension-update-target.json`, `extension-update-state.json`, `auto-update-control.json`, `auto-update-state.json`, plus `.tmp.*` variants), and strips `TUNNEL_*` / `CLOUDFLARED_TOKEN` / `RELAY_SECRET` / `AC_RELAY_SECRET` from child shells (`-WorkspaceOnly -Workspace "D:\MyProject"` optional).
- **Sanitized Audit Log**: Every call is recorded to `%LOCALAPPDATA%\AgentContinueBridge\audit.jsonl` with secrets redacted.
