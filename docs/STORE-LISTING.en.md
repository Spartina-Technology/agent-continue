# Chrome Web Store Listing - English

English listing source for Agent Continue (**5.12.1** — Chrome Web Store item `jgjoeiidbnpmgbbhhmphicehbcdgbhga`; candidate `5.12.1` adds `/ui` 9-browser fleet visibility, dynamic batch-pair guidance, `/ui` multi-account profile alias support, and 13-channel Chrome/Edge/Firefox `desktop_browser_open` on top of `5.12.0` Chromium MV3 `host_permissions` `POST /ext/*` loopback probing, gated local privileged-`GET` backwards compatibility, 32-token pairing capacity, bounded 1..16 browser batch pairing codes, `browser-fleet` CLI discovery, optional multi-account profile aliases, and atomic `desktop-gui.lock` serialization, `5.11.1` pre-5.11 18-file rollback verification & standalone Bridge `ssh-preflight.mjs` bundling, `5.11.0` universal `taskId` audit receipts, bounded audit rotation, reversible `create_only` scoped delivery, jump-aware SSH preflight, three-state continuity diagnostics, and `HOST_SUPPORT_MATRIX`, `5.10.0` fail-closed Layer-3 Auto-Unblock decision policy controls, Dual Scheduler/Agent runtime status, closed-loop recovery verification, and transport-only multi-hop SSH `fallbackJumpHosts`, `5.9.2` Windows setup and recovery, `5.9.1` WCAG AA Swiss UI polish and engineering SVG diagrams, `5.9.0` additive `L1–L6` health matrix, loopback-only bounded `/ext/self-test`, targeted post-reboot recovery ladder, `cloudflare-worker` permanent relay onboarding default, unknown `Mcp-Session-Id` `404` & OAuth DCR caps, `198.18.0.0/15` Fake-IP diagnostics, hardened Gemini confirmation card matching, and completed Simplified Chinese localization, `5.8.1` automatic-poll retries + light-locked Bridge UI + Bauhaus hero art, `5.8.0` boot SHA sync + benign popover guardrails, `5.7.0` Clear Paper theme unification, `5.6.0` OpenAI Tunnel stdio parity via `bridge/mcp-security.mjs` + `--cws-pure` loopback port fallback `127.0.0.1:39140..39150` + DPAPI persistence + Task Scheduler startup without `.vbs`, `5.5.0` smart auto-open, `5.4.0` unified Chrome/Edge/Firefox packaging, `5.1.0` design system, `5.0.2` 3-step `connect.html`, and `--cws-pure` zero `nativeMessaging`, zero GitHub host permissions, install-time `host_permissions` strictly `https://chatgpt.com/*`, `'self'` + optional `http://127.0.0.1:39140/*`..`39150/*` local connector scope, and opt-in runtime `optional_host_permissions` adapters for Google Gemini `https://gemini.google.com/*` and Anthropic Claude `https://claude.ai/*`). Item `jgjoeiidbnpmgbbhhmphicehbcdgbhga` was previously observed publicly listing `3.0.22` on 2026-11-20. Neither observation establishes publication of newer versions or `5.12.1`. The original item `jpioilmpbolfokedaefmbfbjeaahfdkl` was not modified by that submission; a new item is not an update for its existing users.

The copy uses plain-text URLs rather than relying on Markdown rendering. Do not withdraw an existing review merely to apply source copy. Detailed technical notes below are not consumer-facing Store description text and do not certify the current artifact.

Changing this file alone does not change a saved Store listing, submit a package, publish a release or establish approval. Actual availability and submission state require separate platform receipts. Historical v2.2.1 is a separate scheduler-only release and does not include Windows control.

## Name

Agent Continue - Background Prompt Scheduler

## Short Description

Schedule your own prompts in ChatGPT or Your dot, with local queues, pause controls, and English or Chinese settings.

## Description

Schedule your own prompts in a chosen ChatGPT or Your dot conversation. Repeat a prompt, work through a queue, set an interval and pause whenever needed. Type a prompt or import local document text. Scheduled sends replace unsent text and remove pending attachments before sending the configured prompt. The interface defaults to English, with Simplified Chinese available in Settings; your content is not translated.

Delivery prioritizes continuing submission when the composer changes. The prepared message may use changed or website-normalized composer text. Confirmed sends is a local heuristic based on new page-message markers and approximate text matching, including partial matches; it does not verify every original character or server acceptance.

The computer and browser must stay running, with the target conversation open and signed in. The scheduler checks readiness in the background and can continue preparation after page redraws or delayed send controls. By default, the extension does not answer tool approval requests or takeover prompts; separate off-by-default settings let users opt in to routine tool-execution confirmations (while pausing on sign-in or OAuth requests) or returning browser control / sending a user-configured authorization reply when Dot asks to take over (while pausing on CAPTCHA or verification prompts). Manual Pause overrides scheduled actions, but cannot retract an already dispatched message. Website changes, sleeping pages, account limits or connectivity can delay or prevent delivery. Delivery and server acceptance are not guaranteed. This extension does not increase ChatGPT quotas or guarantee task completion.

Optional Windows control

A separate local runtime must be installed before an authorized conversation can read and write files, run PowerShell commands and manage processes. Setup requires your configured OpenAI app and tunnel, a local runtime key and the relevant browser, Windows and conversation approvals. Current-account tools use that account's privileges; administrator access requires Windows elevation. This is account-wide access, not a sandbox. Installing the extension alone does not enable these tools.

Submitted prompts and authorized Windows tool arguments and results travel to OpenAI and may contain sensitive content. There is no developer-operated data collection backend. Local settings and diagnostic records remain on your device, but local storage is not encrypted. Review exported logs before sharing.

Scheduler Pause and Windows connection Pause are separate controls. Pause or Revoke cannot undo earlier actions and may not stop detached programs. Revoke OpenAI conversation access and runtime keys separately. Removing the extension does not remove a separately installed runtime, its credentials or history. Read the setup and privacy information before enabling Windows control:
https://github.com/Spartina-Technology/agent-continue
https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md

Free and open source under the MIT license.

Developer: Zhentong Ye
Email: zhentongye2028@u.northwestern.edu
GitHub profile: https://github.com/Spartina-Technology
Open-source project: https://github.com/Spartina-Technology/agent-continue
Bug reports and suggestions: https://github.com/Spartina-Technology/agent-continue/issues/new/choose
Author's LinkedIn: https://www.linkedin.com/in/tony-zhentong-ye/

Please include your extension version, reproduction steps, and expected versus actual behavior when reporting a bug. Sanitized diagnostic logs are optional. GitHub issues are public: never attach keys, private conversations or raw tool history. Support links do not upload data automatically.

Independent personal project; not an official OpenAI product. The university email does not imply university endorsement or support.

## Single Purpose

Support user-directed ChatGPT workflows through scheduled user-authored prompts and optional, explicitly authorized Windows file/shell/process tools. Local imports, queues, status checks, setup and device lifecycle controls support that workflow. Browser permission, OS elevation and conversation authorization remain separate requirements; this combined-purpose statement does not establish Store-policy approval.

## Detailed Review Reference (Not Store Copy)

The following implementation details support disclosure review and maintenance. They are not part of the Store Description. Keep technical enumerations here and in the canonical privacy policy rather than appending them to consumer-facing listing text.

Agent Continue supports user-directed workflows in ChatGPT and opt-in assistant tabs: schedule your own prompts in one chosen ChatGPT or Your dot conversation on chatgpt.com (and existing Google Gemini or Anthropic Claude conversations when runtime optional host access is granted), and optionally connect separately installed Windows file, shell and process tools. Scheduling and device connections have separate controls and authorization.

Repeat one prompt, loop a queue, or run a queue once. Set an interval from 1 to 10080 minutes, optionally time the next send after a reply ends, and configure quiet hours, stop markers, or a confirmed-send limit. The default repeats one prompt every 20 minutes and attempts to interrupt an active response when due; waiting for idle is an option.

Type your prompt or import text from a local document. Document parsing takes place locally with bundled resources. Text extraction does not preserve every layout, and scanned documents require OCR elsewhere. Prompt text is hidden until explicitly revealed. Local templates and up to 200 activity entries help manage repeated work.

The candidate removes application-set prompt and aggregate queue-text character caps, plain-text input byte limits, and config-import byte limits. Browser storage, memory, messaging and the destination service still impose capacity limits. Binary document parser resource safeguards remain; no text is silently truncated to make it fit. Fixed `send-not-ready` and `commit-not-dispatched` diagnostics distinguish a known unattempted submission from uncertain delivery without adding prompt, URL or exception content to exports.

The interface defaults to English and offers a Simplified Chinese language switch. Your language preference is stored locally; your prompts and custom content are not translated. The Developer & support page shows the developer contacts and installed extension version and offers the same language choices.

Scheduled sends and Send once now initially replace unsent text and remove pending attachments to prepare the configured prompt. Under persistent delivery, changed or website-normalized prepared composer text may be adopted and submitted instead of triggering another refill. This intentionally prioritizes continued submission over byte-for-byte fidelity; the saved prompt is not rewritten by that adoption. Detachment removes the pending website selection, not original local files or data already uploaded to the website; unsent drafts and pending attachment selections are not preserved. Preparation and readiness checks can continue in the same bound conversation after redraws or delayed controls, without a fixed overall readiness deadline. The scheduler never selects a substitute conversation; current identity and authorization checks and manual Pause remain required. Each attempt uses one submission mechanism. New page-message markers are matched approximately, including partial text matches, for a local confirmation count; an empty composer alone is not confirmation. That count does not prove the full original prompt or server acceptance. Every terminal unknown pauses the task; missing confirmation is not proof of rejection. Inspect the conversation before Resume, which may resend and cause duplicates. Delivery and exactly-once execution are not guaranteed. Send once now submits a real message, and Pause cannot retract an action already dispatched.

The computer and browser must remain running, with the target tab open and signed in. Background throttling, sleeping pages, and website changes may delay or prevent sending. Optional idle-sleep prevention does not override manual sleep. The extension does not increase account quotas, extend model context, or guarantee completion of an agent task.

Prompt scheduling and file import need no separate extension account or API key. ChatGPT sign-in is required on the target website. Submitted prompts go to ChatGPT under that service's policies. There is no developer-operated collection backend, cloud synchronization or online document converter. Local extension storage is not encrypted. The scheduler does not use the system clipboard; Setup can copy its command after your user gesture.

Optional Windows tools require a separate local runtime, your configured OpenAI workspace/app and official tunnel, a local runtime-key file, and the relevant browser, Windows and conversation approvals. Choose current-account or administrator scope before running the reviewed setup command. Current-account tools use that account's existing privileges. Administrator setup requests Windows elevation (UAC), stages a protected runtime under Program Files, and registers its browser host and administrator-owner task. One command does not mean one UAC approval. Installation is not conversation authorization. Browser-managed installers finish paused; with fresh installation-and-connection consent, the unchanged Setup page may separately request one connection after verifying the matching installation and authority. Current-account continuation uses its own one-time proof, not administrator transport; existing installations are not automatically adopted or unpaused. Withdrawal cancels unsent preparation, not already admitted operations. Standalone current-account setup can request one connection with tunnel inputs and connection consent (CONNECT in the guided prompt); browser-managed guided setup confirms REGISTER without starting the tunnel in that installer step. Node.js and the official client run outside the browser; no custom Agent Continue EXE/MSI installer is required. Setup may download verified dependencies from nodejs.org, npm and GitHub.

Once connected and authorized, a conversation can read/write files, execute shell commands and manage processes across the selected Windows account, not only inside the extension or setup folder. Administrator tools have elevated capability, subject to Windows protections. This is not a sandbox. Tool arguments and results travel through OpenAI using its official tunnel, not a developer relay. They can contain sensitive file contents, paths, command text/output and process details. Local processing does not mean that Windows data never leaves the device. Ordinary ChatGPT and Your dot each need their own available, authorized tool entry.

Keep the runtime key in a protected file on the device and enter only its path in the local setup terminal. Never paste the key into the extension, a chat, a copied command or an issue. Current-account configuration references that file; administrator binding copies the key into its protected local credential directory. The original remains your responsibility. Access controls do not mean that plaintext secrets never exist on disk or in memory.

The pinned Desktop Commander dependency includes upstream telemetry, enabled by default when used independently. Agent Continue disables it using both telemetryEnabled:false in isolated configuration and DESKTOP_COMMANDER_DISABLE_TELEMETRY=1 before loading the provider, and validates that policy on launch. Setup dependency acquisition disables npm lifecycle scripts. This does not disable OpenAI traffic, downloads or network use by authorized shell commands, and it is not an all-traffic audit.

Windows tool history is separate from the extension's activity log and can retain arguments, returned content, command text and paths. The provider's separate local argument audit log keeps unredacted tool arguments in plaintext but does not record results; rotated copies can remain. Telemetry opt-out does not disable these local records. Warning-level tunnel logs, prepared-command files when used, device-operation receipts and persistent administrator control records are also local. Bounded control journals do not store tool bodies/results; tool history and prepared-command files can. Durable control evidence can survive extension Clear Data so an uncertain operation is checked under its original ID, not silently replayed.

Use Pause for the relevant device connection; scheduler Pause and ordinary Disconnect and pause do not stop the separate administrator runtime. Administrator Pause requests a stop: verify its exact receipt and observed outcome. Revoke denies future starts for that installation; a marker alone is not proof every process stopped. Administrator browser-reopen restoration is off unless explicitly enabled, restores only still-authorized saved-running intent, and must not override manual Pause/Revoke. Revoke OpenAI conversation access or runtime keys separately. Pause/Revoke cannot undo earlier file changes, retract transmitted results or necessarily stop deliberately detached programs.

Clearing extension data or uninstalling the extension does not remove the Windows runtime, task/host registrations, protected credentials, original key, local runtime history or data already sent to OpenAI. The setup uninstall option currently produces a plan, not completed removal. Review and verify removal separately. Full privacy policy: https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md

Free and open source under the MIT license.

Developer and support

Developer: Zhentong Ye
Email: zhentongye2028@u.northwestern.edu
Open-source project: https://github.com/Spartina-Technology/agent-continue
Bug reports and suggestions: https://github.com/Spartina-Technology/agent-continue/issues/new/choose
Author's LinkedIn: https://www.linkedin.com/in/tony-zhentong-ye/

For a bug report, manually provide your extension version, browser version, operating system, steps to reproduce with synthetic prompts, and expected and actual behavior. Select ordinary ChatGPT, Your dot, or Not applicable / extension interface for an interface, settings, or import problem. Browser and OS details are not auto-detected or collected through fingerprinting. The separate Suggestion form does not require a conversation target or logs.

Activity and support-page exports share schema 7 JSON diagnostics. Reports identify format agent-continue-activity and version 7, and contain extensionVersion, timestampMode, excludedEntries, logs, deliveries, coverage and diagnosticsHealth. Retained entries include an allowlisted event, event timing and an optional diagnostic code and finite numeric durationMs rounded and bounded to 0–Number.MAX_SAFE_INTEGER ms. Native control diagnostics can also include random request/operation IDs, fixed operation status and failure-stage enums, enum-only device/tunnel/startup state summaries, bounded doctor check IDs/counts, and installed native-payload audit state (`payloadState`) with expected/installed file counts, canonical manifest hashes, manifest-match status, and bounded drifted/missing/extra filename lists; they do not include command text, local paths, keys, raw errors or tool results. Stored free-text messages and unknown fields are omitted, but locally collected activity metadata remains.

New delivery snapshots include a count of scheduled pre-send transport waits (`preSubmitTransportBackoffs`) and the longest requested interval in milliseconds (`maxPreSubmitTransportBackoffMs`), even if the last wait was cancelled. The fields do not measure actual wait duration, identify content, or confirm a send.

When a diagnostic code is timing-probe, the report can additionally include kind (authorization or page-timers), status (result, invalid-result, api-rejected or watchdog-expired), finite numeric firstMs rounded and bounded to 0–Number.MAX_SAFE_INTEGER ms, and actual boolean hidden, ok and allowed values, including false. These fields describe page visibility and probe/authorization outcomes; they are not a claim of no data collection or anonymity.

Execution diagnostics can additionally contain stage (page, prepare, readiness, authorization, dispatch or receipt), resultChannel (none, execute-script, extension-message or page-readback), and integer leaseRenewals bounded to 0–1000000. Lifecycle and interruption logs can also carry allowlisted category fields: pause/start/recovery/exception code values (manual-pause, command-pause, user-clear-data, limit-reached, queue-complete, marker-reached, target-replaced, session-expired, activation-interrupted, pause-restored, alarm-unavailable, pause-unconfirmed, target-closed, target-changed, task-started, task-resumed, browser-session-restored, rebound-tab, worker-interrupted, reply-check-complete, unknown-modal, oauth-popup, plus background bridge event bridge-heal with fixed codes bridge-healthy, bridge-degraded, bridge-unreachable, bridge-repaired, bridge-repair-failed, and bridge-paused), targetKind, runKind, trigger, surface, optionKind, fixed classifier evidence flags, linked sequence, bounded integer send/write/suppression counters, bounded maxDomWriteMs, and boolean state flags (enabled, autoAllow, autoAuthorizeTakeover, tabBound, composerPresent). Exports can also include bounded incidents (up to 200 non-routine activity rows and up to 20 non-routine/slow/takeover delivery snapshots) and aggregated summary counters, while connect.html optionally exports sanitized bridge diagnostics (`agent-continue-bridge-diagnostics.json`) without secrets. These are local progress facts, not proof of service acceptance. Run tokens, document identifiers and cancellation messages are omitted.

Delivery snapshots keep the latest 20 deliveries and up to 64 stage/reason transitions per delivery. They include a local sequence number, fixed state/reason categories, dispatch method (none, button, enter or ctrl-enter), result channel (none, execute-script, extension-message or page-readback), aggregate model/DOM writes and fill calls, readiness/authorization/grant/readback counters, actual extension dispatch attempts, manual-intent/receipt counters, transport errors, attachment-removal and document-change counts, between-chunk settling mismatch, unserializable draft and matching recovery counts, elapsed, synchronous-write and content-serialization timing totals/maxima, boolean control/visibility observations, and droppedHistory. Coverage reports retained/omitted input records and active snapshots; diagnosticsHealth reports observed persistence failures. These bounded, coalesced snapshots are not an unlimited archive, a CPU profile, or proof of server acceptance. Matching manual submission is recorded as manual-sent, never as an extension click. It stops refilling the current delivery and consumes that queued item/limit once. Prompts, chat text, URLs, paths, keys and raw exceptions are excluded. This paragraph describes the unreleased source candidate, not the currently public Store package.

Logs are timestamped locally; exports default to relative millisecond timings without exact timestamps or the export time. Include exact timestamps is off by default and available only on the support page, not in the Activity export. Review the complete JSON before optionally attaching a sanitized copy to the issue; exporting does not upload it, create an issue, or contact support automatically. Do not attach configuration backups.

GitHub issues and their attachments are public. Remove identifying data, private prompts, conversation URLs, credentials, cookies, and documents from report text and attachments. Do not attach runtime keys, raw tool history, prepared commands or native state directories. Task timing and status may remain identifying, so exported logs are not guaranteed to be anonymous. Support sharing is optional; links do not automatically upload diagnostics or grant developer access.

This is an independent personal project, not an official OpenAI product. A university email address does not imply university endorsement or technical support.

## Permission Justifications

| Permission | Justification |
| --- | --- |
| Host access: `https://chatgpt.com/*` | Identify eligible target tabs, inspect the selected conversation and composer, fill and submit user-authorized prompts, confirm new-message markers, and reidentify the original target after restart. No all-site access is requested. |
| `activeTab` | Access the selected tab when the user invokes the extension to select or inspect a task target. |
| `scripting` | Execute page checks and authorized composer interactions in the target tab. |
| `storage` | Keep prompts, queues, templates, configuration, theme, language preference, logs, task recovery state, and device/control evidence and preferences in browser-local/session storage. No Chrome Sync is used. |
| `alarms` | Wake the service worker for scheduled due checks and task timing. |
| Optional `power` | Prevent system idle sleep only when the user explicitly enables that setting; ordinary use does not require it. |
| Optional `nativeMessaging` | Reach the separately installed, extension-bound Windows bridge for bounded status, connection, Pause, Revoke, recovery and prepared-process reference checks. It does not install/elevate software or grant chat access. Hosted file/shell/process requests use the official tunnel, not arbitrary commands in Native Messaging. |
| Optional host permissions: `http://127.0.0.1:39140/*` .. `39150/*` | Optional access to local ports `127.0.0.1:39140..39150`, requested only after an explicit click in **Connect this computer** (`connect.html`), solely to pair with and talk to the user's own local Windows Bridge connector and run periodic background health checks. |
| Optional host permissions: `https://gemini.google.com/*`, `https://claude.ai/*` | Optional runtime access requested only on explicit user click in the Popup or Connect Hub to bind, check readiness, schedule user-authored prompts, or run opt-in routine tool confirmations inside existing Google Gemini or Anthropic Claude conversations. Install-time host access remains strictly `https://chatgpt.com/*`. |
| Optional host permissions: `https://github.com/*`, `https://release-assets.githubusercontent.com/*`, `https://objects.githubusercontent.com/*` | Request the three reviewed release-download origins only after an explicit trusted click on **Download and verify installer**. The extension checks a fixed-version, architecture-matched installer's declared length and SHA-256. It does not run the installer, request elevation, or complete Windows confirmation or ChatGPT / Dot authorization. |

Existing-MCP reuse does not request these installer host permissions or download anything. When a verified graphical installer is available, the user must run the downloaded file manually and complete Windows confirmation and OpenAI workspace/plugin authorization. Download and SHA-256 verification are not installation, connection, or authorization evidence.

## Data Handling and Remote Code

Prompt and imported-document text is processed locally and stored for the user's task. Target URLs, titles, and conversation identity markers are used locally for binding and recovery. Page state is inspected for interaction and confirmation. Authorized prompts and optional Windows tool arguments/results are transmitted through OpenAI. Agent Continue does not automatically transmit them to a developer collection/advertising service. Upstream telemetry is disabled by the wrapper configuration described above; this does not make hosted tool traffic local-only. The scheduler activity logger excludes prompt bodies, imported filenames, conversation bodies, full target URLs and raw exceptions; those exclusions do not cover Windows tool history or prepared commands.

Local activity logs retain exact event timestamps and status messages, with up to 200 entries. Schema 5 diagnostic exports omit stored free-text messages, validate event/timestamp/duration fields and timing-probe metadata as described above, and include the installed extension version as extensionVersion (unknown if unavailable or invalid). The builder processes the latest 200 stored rows; excludedEntries counts all input rows not retained, including older and invalid rows. By default, timestampMode is relative-ms, event elapsedMs values are relative to the earliest retained event or delivery start, and logs[].at and exportedAt are absent. Only explicit support-page opt-in through Include exact timestamps changes timestampMode to unix-ms, includes absolute Unix-millisecond logs[].at values, and adds the ISO 8601 UTC exportedAt value. Relative timings, page visibility and authorization results can still identify activity patterns; exports are not guaranteed to be anonymous.

Language choice is saved as `uiLanguage` in local storage. Clear Data removes scheduler tasks/configuration/templates/theme/activity logs and the administrator browser-restore preference. It retains language and durable device/administrator operation evidence, and may retain an unconfirmed submission-permit deadline; expiry stops blocking new tasks but does not automatically erase that timestamp. Clear Data does not issue Windows Pause/Revoke and does not remove Windows-side records, imported originals, exported files or website messages. Missing browser records do not prove that a native operation failed or was cancelled.

Privileged browser-extension scripts and PDF parsing resources are bundled, with no parsing CDN. Optional standalone pairing embeds a cross-origin sandboxed page served by the separately installed runtime at a validated IPv4 loopback address. That page includes a local JavaScript relay, has no extension API access, and passes bounded authenticated requests and results. It is not code bundled in the extension ZIP and must be disclosed separately in the Store's remote-code review. The separate Windows setup/runtime also downloads and executes verified native dependencies after consent. Browser-extension packaging, the loopback sandbox, native setup and source development dependencies are distinct scopes.

Before submission, reconcile actual privacy-form categories with the finalized package and canonical policy. Locally stored scheduler metadata, sensitive hosted tool arguments/results, Windows history and credential references must not be omitted by a scheduler-only or no-key declaration. This source does not certify legal compliance or saved Store-form answers.

## Links

- Store (current listing): https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga
- Source and support: https://github.com/Spartina-Technology/agent-continue
- Release downloads: https://github.com/Spartina-Technology/agent-continue/releases
- Privacy policy source: https://github.com/Spartina-Technology/agent-continue/blob/main/PRIVACY.md

Use the current listing for release verification. Users who installed the
original item have a separate extension ID and do not receive updates from
this item. A listing link is not evidence of a new upload, approval,
publication or installation.

## Reviewer Test Instructions (500-Character Form)

Use your own ChatGPT test account; no developer credentials. Open a test chat, enter a benign prompt, click Send once now, verify one matching message, and click Pause. Switch EN/ZH; prompt text remains unchanged. For `--cws-pure` local Bridge pairing (optional, Windows 10/11 + Node.js >= 22), open Connect this computer (`connect.html`) and pair via https://github.com/Spartina-Technology/agent-continue . No credentials supplied here.

## Release Scope and Remaining Gates (Not Store Copy)

The 5.12.1 candidate includes the background scheduler, local TXT/Markdown/HTML/DOCX/PDF import, opt-in routine approval / takeover / Layer-3 decision-policy controls (with strict high-risk, bundled-release, and other-account safeguards), dual scheduler/agent status reporting, universal `taskId` correlation & non-blind receipt lookup, and optional local Windows Bridge integration via `connect.html` (`127.0.0.1:39140..39150`, `--cws-pure` excludes privileged host messaging and GitHub origins) with Chromium `host_permissions` `POST /ext/*` loopback compatibility, multi-browser batch pairing & `/ui` fleet dashboard, 13-channel browser launch support, and atomic desktop GUI locking (`desktop-gui.lock`). Historical v2.2.0 support/schema 3 changes and v2.2.1 scheduler fixes remain scheduler-only historical releases.

Local tests are not proof of publication; actual Chrome Web Store submission receipts and live public installations require separate platform confirmation. See the repository's [Runtime Acceptance](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/RUNTIME-ACCEPTANCE.md).

GitHub release availability is independent of Chrome Web Store review. Publishing a GitHub release does not establish store approval, a saved store-listing update, or the version installed in a user's browser. Existing single-submit behavior and scheduling limits remain in effect; this documentation makes no defect-free or live-site compatibility guarantee.
