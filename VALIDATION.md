# Validation and Evidence Boundaries

## 6.2.0 release evidence, December 24, 2026

- **Version parity & diagrams**: `python scripts/check_version_parity.py --expected 6.2.0` PASS across extension, Bridge, flat MCP SHA-256 payload (`26` files), docs, and Draw.io diagrams; `python scripts/render_drawio_svg.py --check` 3/3 PASS.
- **Wave 1 (Node / Bridge / MCP / v6.2.0)**: **250/250 PASS** (`bridge/bridge.test.mjs` 46/46 after updating `desktop_ui_tree` `format.enum` assertion to include `'axtree'`, `bridge/auto-update.test.mjs` 56/56, `bridge/extension-pairing.test.mjs` 8/8, `native/desktop-commander/windows-full-mcp.test.mjs` 29/29 including live Win32 `ACInputWin32` C# compilation and bit-packing, `tests/v620-node-version-tests.mjs` 5/5, `tests/v620-autoupdate-and-ux-tests.mjs` 5/5, `tests/v610-zero-prompt-and-queue-tests.mjs` 4/4, `tests/public-documentation-tests.mjs` 20/20, plus `release-transaction`, `supervisor-launcher`, `immutable-upgrade`, `upstream-mcp-federation`, `mcp-version-contract`, `chrome-host-permission-origin`, `bridge-upgrade-pair`).
- **Wave 2 (Extension & Playwright E2E)**: `tests/background-v2-tests.mjs` 406/406, `tests/ui-v2-tests.mjs` 102/102, `tests/connect-page-tests.mjs` 66/66, `tests/dot-adapter-tests.mjs` 129/129, `tests/editor-commit-tests.mjs` 160/160, `tests/multi-site-adapters-tests.mjs` 9/9, `tests/auto-allow-optin-tests.mjs` 14/14, `tests/approval-boundary-tests.mjs` 4/4, `tests/dialog-classifier-tests.mjs` 23/23, `tests/cws-pure-tests.mjs` 1/1.
- **Wave 3 (Python & PowerShell & Archive)**: `python -m unittest discover -s tests -p "*.py"` 243 ran (OK, 45 skipped), `tests/bootstrap-workspace-tests.ps1` PASS, `tests/windows-bridge-release-readiness-tests.ps1` PASS, `tests/bridge-archive-smoke.mjs` on extracted `dist/agent-continue-windows-bridge.zip` PASS.
- **Independent Cold-Read Review (`v620-gf-code`)**: **GO** (0 BLOCKER, 0 MAJOR, 3 MINOR — all 3 MINORs resolved before release). SVG XML/bounds/text audit PASS (`raster pixels: UNINSPECTED`).
- **Honest live boundaries**: OpenAI server-side connector policy still determines whether remote approval cards appear unless the user enables **Allow all actions** in ChatGPT Settings (and workspace policy permits it); `PostMessageW` returns `queued_post_message` and cannot execute `hotkey`/`drag` in `background` mode; Firefox binary and Chrome Web Store submission remain separate gates.

## 6.1.0 release evidence, December 23, 2026

- **Version parity**: `python scripts/check_version_parity.py --expected 6.1.0` must pass across manifest, package/lock, Bridge, MCP, installer, and public-site identity.
- **Auto-update unit evidence**: `node --test bridge/auto-update.test.mjs bridge/release-transaction.test.mjs bridge/supervisor-launcher.test.mjs` covers formal Release selection, checksum/download/ZIP validation, state/control files, immutable staging, journal recovery, supervisor lifecycle, and local Bridge restart.
- **Handoff evidence**: `node --test bridge/immutable-upgrade.test.mjs` covers pointer CAS, held-fence publication, idle handoff, candidate failure, prior-release restart, and legacy rollback compatibility.
- **Packaging evidence**: Bridge ZIP must contain `bridge/auto-update.mjs` and `bridge/release-policy.json`; trusted launcher shims must include the supervisor, updater, release manager, event helper, and MCP security helper.
- **Observed local gates (2026-12-23)**: `npm run check` passed 449/449 Bridge/runtime tests plus syntax checks; Python packaging/workflow tests passed 84/84; version parity passed for `6.1.0`; Bridge upgrade-pair tests passed 5/5; Windows readiness fixtures passed, including Node `22.12.0` rejection and `22.13.0` acceptance; public documentation contracts passed 20/20; engineering diagram/public-site tests passed 16/16; CWS Pure and Chromium compatibility checks passed, with the Firefox binary check skipped because Firefox is not installed on this host; offline PDF vendor checks passed 5/5.
- **Known baseline limitations**: the broader Dot adapter suite remains 126/127 because the pre-existing ProseMirror decorative-node scenario fails outside the changed paths; the broader Connect MV3 suite remains 62/64 because two pre-existing browser-state scenarios fail outside the install-URL change. These are not reported as green.
- **Live acceptance**: real ChatGPT/Dot client reads, production Bridge upgrade, reboot recovery, and external tunnel behavior remain separate from synthetic tests and must be recorded independently. Status: **NOT VERIFIED**.

## 5.22.0 source candidate, December 22, 2026

Use the [v5.11.0 Cross-Device & Task Continuity maintainer handoff](docs/handoffs/2026-12-14-v5.11.0-CROSS-DEVICE.zh-CN.md)
(previous: [v5.10.0 Auto-Unblock handoff](docs/handoffs/2026-12-14-v5.10.0-AUTO-UNBLOCK.zh-CN.md))
and keep the six verification gates strictly separated:

1. **Source**: `5.22.0` parity (`python scripts/check_version_parity.py --expected 5.22.0`, including `MCP_CLIENT_INFO.version`), Draw.io SVG determinism (`python scripts/render_drawio_svg.py --check`), and flat MCP payload sync (`prepareCompatibilityPayload()`).
2. **Tests**: Local/CI unit and isolated Playwright/Chromium suites (`reversible-delivery-acceptance-tests.mjs`, `continuity-diagnostics-tests.mjs`, `ssh-preflight.test.mjs`, `multi-site-adapters-tests.mjs`, `decision-unblock-tests.mjs`, `windows-full-mcp.test.mjs`, `bridge.test.mjs`, `test_public_site.py`, `test_engineering_diagrams.py`, `npm run check`, `npm run test:safety`) exercise synthetic fixtures and mock SSH/HTTP wrappers, not live ChatGPT/Dot sessions or real remote hosts.
3. **Release**: Archive generation (`scripts/package.py`), checksums, and GitHub Release / Chrome Web Store publication remain independent of source commits.
4. **Installed**: Local installation state must be verified read-only (`node bridge/windows-bridge-cli.mjs review-install --summary en`, `node bridge/windows-bridge-cli.mjs continuity-status --json`, `node bridge/windows-bridge-cli.mjs prune-releases --dry-run`) without resetting bindings or overwriting existing scopes.
5. **Real E2E**: Live Layer-3 policy gating, universal `taskId` receipt correlation, scoped `create_only` reversible write + independent IDE readback + hash-guarded cleanup, and multi-hop SSH `fallbackJumpHosts` recovery require separate authorized end-to-end verification on real targets.
6. **Natural Recovery**: Reboot, browser reopen, sleep/wake, budgeted GPU task release, and natural network interruption recovery must be verified separately from synthetic mock tests, with zero private IP addresses, SSH aliases, paths, keys, or raw chat logs recorded in public files.

## 5.10.0 milestone (released 2026-12-14)

## Interrupted read checks, December 13, 2026 UTC

Run `node --test tests/bridge-runtime-snapshot-tests.mjs tests/packaged-mcp-read.test.mjs`.
One loopback test queries the result of a scoped stdio read by its original
ID. The read count and audit length must not increase. A separate panel
test drops the finish and lookup replies and reopens the check with only a
tab-local ID. It also exercises disabled storage, malformed replies, a
pause during submission and conflicting profiles. A stale response must
never restore a positive result. An edited marker must remain untouched.
These are isolated checks, not proof of ChatGPT or Dot identity, access to
a hosted workspace, or recovery after the Windows process restarts.

## Restart and single dispatch, December 13, 2026 UTC

Run `node --test tests/bridge-runtime-snapshot-tests.mjs tests/installation-review-tests.mjs`.
The restart fixtures start a local process with a custom port and profile,
pause it, and start a fresh process without connection or workspace flags.
Check the saved values **and** the live mode, workspace and pause. Corrupt
settings must leave the configuration and pairing input intact. A synthetic
loopback peer exercises busy, paused, rejected, failed and ambiguous replies:
one POST, no offline replay. The cold branch stays paused in these tests.
An explicit read check must not create or accept a marker on a known profile
conflict; ordinary status polling does not invoke this extra comparison.
None of these tests logs in to an account, restarts Windows or tests a real
client's network path.

## Windows connection attribution, December 13, 2026 UTC

Run `node --test tests/installation-review-tests.mjs` for the manual review.
Test an enabled sign-in snapshot that differs while the saved file, registry
and runtime agree, then vary only the runtime record. Both cases should ask
for a profile review. Neither establishes who owns the connection. An absent,
disabled or unreadable snapshot alone is not a mismatch. These checks do not
modify startup settings or perform a hosted read.

Run `tests/windows-tunnel-evidence-tests.ps1` with both Windows PowerShell
5.1 and PowerShell 7. The offline fixtures exercise the actual dispatcher
with synthetic process, listener and HTTP data. They distinguish an empty
snapshot, a failed query, an unrelated client and a single eligible child.
Only the last case can proceed to the existing listener and health checks.
No fixture connects to an account.

On Windows, run the [operator diagnostic](scripts/Get-WindowsBridgeTunnelEvidence.ps1)
with `-CompareDefaultInstall` for the local installation. `ClientObservation`
describes the process snapshot, not the account. `OtherSessionOnly` means
no eligible child of this Bridge was observed. Do not reuse the other
session, start a duplicate or reset trust. Check the intended profile first.
`Attribution` and individual health components remain separate. A configured
logon trigger does not establish successful recovery after reboot.

## MCP read contract, December 13, 2026 UTC

The [earlier installation review](https://github.com/Spartina-Technology/agent-continue/commit/5efcaf856bf4eafe15a7307cf0296e6d6569ebcc)
did not establish a modern discovery response. Reproduce the new local checks
on the candidate being handed off:

```sh
node --test tests/mcp-version-contract.test.mjs tests/packaged-mcp-read.test.mjs tests/stdio-activity.test.mjs
```

The [transport fixtures](tests/mcp-version-contract.test.mjs) alternate the
2025-11-25 handshake with [per-request discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover).
They check a scoped read, a denied write, pause, cancellation on stdio, and
[HTTP request headers](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
without attaching a real account. The [packaged fixture](tests/packaged-mcp-read.test.mjs)
compares separate short-lived markers and local audit records. These are not
client identities. Neither a receipt nor a canceled reply establishes whether an
external client observed the result. Do not replay an uncertain write.

Keep the [handoff checklist](docs/handoffs/2026-12-12-v5.9.2-HANDOFF.zh-CN.md)
open for real-client, installed-build and natural-recovery evidence.

## 5.9.2 source candidate, December 12, 2026

The [implementation checkpoint](https://github.com/Spartina-Technology/agent-continue/commit/5bc1e70e371295baaa78f7e82628783f84c50684)
is source evidence. Use the [maintainer handoff](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/handoffs/2026-12-12-v5.9.2-HANDOFF.zh-CN.md)
and the [checks on the exact main commit](https://github.com/Spartina-Technology/agent-continue/actions?query=branch%3Amain)
for the current integration state. Earlier entries below are historical.

The [merge of #50](https://github.com/Spartina-Technology/agent-continue/commit/0bae1c9b3056fbdfdeb4ab1a1fe068bae1784e39)
predates the three-row installation review. To check the follow-up, run
`node --test tests/installation-review-tests.mjs` and the browser suite in
`tests/connect-page-tests.mjs` on the same revision. The review uses synthetic
profiles and a loopback server. It provides no evidence of account ownership,
lasting startup recovery, or a successful call by an external client.

| Evidence | What it establishes | Not established |
| --- | --- | --- |
| [Extension checks](https://github.com/Spartina-Technology/agent-continue/actions/runs/49041416591) | Synthetic browser and package tests at the implementation checkpoint, including 29 passing connection-page tests and 57 package tests. | Real accounts, live site behavior, Store review or publication. |
| [Windows identity fixtures](https://github.com/Spartina-Technology/agent-continue/actions/runs/49041416599) | Release and tunnel evidence handling against test inputs. | Identity or health of any user's installed runtime. |
| [Native runtime checks](https://github.com/Spartina-Technology/agent-continue/actions/runs/49041416479) | See individual jobs and skipped steps. Windows loopback, packaged delivery and lost-receipt fixtures are distinct from hosted calls. | Physical reboot, real interactive browser handoff, production tunnel, ChatGPT or Dot acceptance. |

The read shortcut requires fresh evidence. It does not grant permission.
The local check matches one marker to one successful audited read and explicitly
does not attest the client identity. Record client-side evidence separately for
each host. Recheck the running build, startup scope and pause state after a
natural restart. Do not record real paths, credentials or chat content here.

## Version 3.2.1 Candidate, November 21, 2026

The source-only Windows preview can be tested in a disposable Chromium
profile with synthetic ChatGPT and Dot pages. The MV3 suite exercises
hidden-tab preparation and sending, one real Chromium alarm, recovery of
the original bound target, and preservation of scheduler Pause across a
full reopen. It cannot establish live message delivery or hosted device
authorization. The preview is not the Store ZIP and has no public Windows
installer descriptor. Use matching draft assets for the real Windows
setup, ordinary ChatGPT, Dot, and device lifecycle tests before publication.

## Current Continuation, November 17, 2026

The new Store item 3.0.22 is publicly published and its live listing is accessible.
This is the previously submitted package, not the current unversioned fixes.
Main `37edbb25` fixes late replacement receipts during accounting and prevents
an outer retry after admitted MAIN authority. Three added regressions fail on
the prior commit; current safety passed 102 state, 355 v2 and 217 Node cases
plus source guards. The document-pinned follow-up passed 104 state cases,
48 focused cancellation/restart cases and 23 authorization browser cases.
Final-source check and support passed. The latest unfiltered npm process was
interrupted without a final exit result; its earlier groups passed, but it must
not be reported as a complete npm command pass. The remaining default
ProseMirror suite passed in two same-source partitions, 66/66 and 135/135;
editor-commit browser passed 14/14. No installed acceptance is established.
See `docs/WINDOWS-RECOVERY-20261117.md` for exact logs and scope.

## Version 3.2.0 — Release Candidate, November 20, 2026

- Stability and Pause-Awareness Engine (`background.js`, `adapter.js`):
  - Fixes 1Hz script injection tight-loop on missing composer, bounding pre-submission retries to at most 3 and immediately yielding to the background alarm timer (`RETRY_MS = 60s`).
  - Implements Dot `⏸ Paused` state and active tool execution recognition in `adapter.js`, returning `status: 'busy'`, `diagnosticCode: 'agent-paused'` before composer failure to prevent tab thrashing.
  - Adds cyclic prompt queue and affirmative consent test suite (`tests/pause-detection-tests.mjs`).

## Version 3.1.0 — Release Candidate, November 20, 2026

Implements Exception Dialog Engine (`dialog-classifier.js`) to classify dialog contexts before auto-allow dispatch, detecting session expiration (`session-expired`), external OAuth popups (`oauth-popup`), and unrecognized blocking modals (`unknown-modal`) with optional Chrome notification support and fail-open guarantees. Passes all 9 acceptance tests in `tests/dialog-classifier-tests.mjs`.

## Version 3.0.25 — Release Candidate, November 18, 2026

Eliminates main-thread DOM scan lag on long Dot/ChatGPT conversations via turn-scoped scanning, $O(1)$ fast-rejection filters before layout/style checks, scroll-aware deferral, and `requestIdleCallback` scheduling.

## Version 3.0.24 — Release Candidate, November 18, 2026

Expands pre-send tool/permission/authorization/OAuth-login confirmation handling (`auto-allowed` / `auto-allowed-prompt`), spinner/re-render deduplication, and sequential cyclic queue UX for Your dot and ChatGPT conversations.

## Version 3.0.23 — Release Candidate, November 17, 2026

Adds pre-send tool/permission approval prompt detection and automatic allow confirmation (`auto-allowed` / `auto-allowed-prompt`) for Your dot and ChatGPT conversations.

## Version 3.0.22 — Release Candidate, November 16, 2026

Fresh continuation: GitHub v3.0.22 is public, a new Store item contains a 3.0.22
draft, and the owner's diagnostic export reports 3.0.22 with local sent events.
Complete-payload live delivery and current-build Windows lifecycle acceptance
are not established. Baseline `npm test` now reports 11 failures in its safety
test group; later stages do not execute. See the current working-tree record
`docs/CONTINUATION-20261116.md`. The following fixture results predate that rerun.

This candidate starts long text in segments of at most 1,000 UTF-16 units.
A selected 115-case isolated ProseMirror/MV3 batch passed, including
slow-write, pause and content-free unreadable-check diagnostics. Background tests
passed 261/261, check 128+8, support 69/69 and UI 65/65. A separate MV3
selection passed 28/28 after the later pause and unknown-result changes. The complete `npm test` stopped at five
finite adapter failures; Dot adapter passed 79/81, including a synthetic stale
model wrong submission. The 3.0.13 results below are historical; these fixtures
do not establish real-site acceptance. A synthetic fault-injection counterexample
still permits an already-issued MAIN operation to run before its deadline after
Pause persistence fails and cancellation is lost; no real-site occurrence is established.

## Version 3.0.13 — Unreleased Candidate, November 15, 2026

This source candidate has not been installed, released or accepted on a real
ChatGPT or Dot conversation. The latest whole-suite run stops at five scheduler
adapter failures. A selected 88-case isolated ProseMirror/MV3 batch passes,
including paragraph fidelity and stable transformed-text no-dispatch cases.
The synthetic stale external model still causes a wrong submission. The two
temporary-decoration recovery cases stop without dispatch and fail their
expectation of an exact automatic send. Dot adapter tests pass 79/81; one failure
actually sends a stale synthetic model. These are isolated fixtures, not real
site acceptance. Prior 3.0.12 results below are historical and do not validate
3.0.13.

## Version 3.0.12 — Historical Candidate, November 11, 2026

The then-current local `npm test` run exited successfully after the
held/repeated-Enter manual-takeover correction. It includes editor104/104,
background80/80, scheduler state60/60, release adapter72/72, integration14/14,
UI41/41, support59/59, official ProseMirror/MV3 57/57 and separate editor browser
11/11. The complete57-case MV3 suite also passed against a freshly extracted
runtime-only Store ZIP. No case-selection environment variable narrowed those
runs. Local page fixtures are not signed-in ChatGPT or Dot acceptance.

Additional current local runs: native285total/281pass/0fail/4platform skips;
bootstrap297total/281pass/0fail/16security/platform/cache skips; Python packaging
and release tests209total/164pass/0fail/45platform/runtime skips. The standalone
combined setup release tests passed17/17. Skipped checks are unverified, not
passed. The hosted Windows launcher passed12/12 with a freshly built preview
kit's read-only Plan; that is neither real installation nor a replacement for
fresh GitHub Actions evidence about the earlier cloud timeouts.

A targeted local Windows preview-kit run passes both isolated Chromium control
and browser-managed registration cases. Registration previously returned a
truncated receipt because the terminal driver treated foreground exit as stream
completion. It now drains registration to EOF within the unchanged deadline and
output limit. The terminal protocol tests pass18/18, including delayed-tail,
missing-tail and output-limit checks. This local correction does not prove the
cause or outcome of the failed native Actions run42925907434 on4698bc6, whose
Windows step19 failed after step18 passed; a fresh cloud run is still required.

Fresh candidate administrator, combined setup and extension package bytes have
been assembled and checked locally without installing or activating them. Final
setup-linked packaged-browser checks are tracked separately in the
[Runtime Acceptance record](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/RUNTIME-ACCEPTANCE.md).
Current-candidate signed-in sending, administrator file/shell/process tools,
Pause/Revoke, full browser-reopen recovery, GitHub publication and Chrome Web
Store submission all still require their own actual receipts. Historical r11 or
3.0.4 deployment evidence cannot establish those requirements for this candidate.

## Version 2.2.1 — Historical Scheduler-only Release

The scheduler patch has a fresh successful local `npm test` run covering ordinary
ChatGPT, Dot, document import, bilingual UI, real isolated MV3 loading, browser
restart recovery, and official ProseMirror fixtures. Dot adapter coverage is now
48 scenarios; MV3 integration has 10, ordinary composer coverage has 16, and UI
coverage has 15. The focused release-adapter suite passed 36 tests after the last
test-only addition. Packaging has six deterministic archive tests; canonical
release-source and create-only publication checks have seven tests.

Nine new browser-free cases cover historical key hydration and conservative
handling of recycled message nodes; the eight key-hydration reproductions failed
before the predicate fix and passed after it. Two real Chromium Dot scenarios
also cover assigning or changing the key of the same historical row.

These are synthetic-page and local build observations, not signed-in live ChatGPT
or Dot acceptance. Same-node hydration and same-key clones are rejected, but an
old message remounted with both a new node and an unseen key remains ambiguous
under DOM-only confirmation. Reusing a known node for a genuine new message also
remains unknown rather than advancing the queue. No exactly-once guarantee is made.

Stable release permissions are unchanged. Windows device/admin controls remain
excluded. GitHub Actions, Release assets, store submission and publication must
each be checked independently; a local pass does not establish any of them.

## Version 2.1.0

Validation date: November 2, 2026. The release adds English-default presentation
and optional Simplified Chinese without changing the single-submission contract.

| Suite | Scenarios |
| --- | ---: |
| Localization unit/metadata | 4 |
| Background state | 18 |
| Background concurrency/recovery | 32 |
| Release adapter safety | 13 |
| Basic browser adapter | 13 |
| Dot adapter | 38 |
| Dot keyboard | 12 |
| Local file import | 16 |
| UI, including bilingual switching | 15 |
| Real isolated MV3 extension | 9 |
| Official ProseMirror/MV3 | 5 |
| Total | 175 |

The first combined run exposed two test expectations tied to the previous
Chinese default. Those assertions were updated to the English strings, retaining
the underlying no-send/start checks; the affected MV3 group then passed. Existing
Chinese-copy fixtures explicitly select Chinese, with new coverage for English
default on a Chinese browser locale and English/Chinese/English switching.
Release-source guards, syntax checks and six deterministic archive tests are
additional checks, not included in the scenario total above.

All browser fixtures use synthetic content and separate throwaway profiles.
They do not open the user's signed-in Chrome profile or read real prompts.
The language-switch scenario checks popup, desktop and narrow layouts, preserves
user-owned Chinese prompts/queue labels/chat titles, and checks that switching
does not dispatch START or SEND requests. Screenshot assets use English synthetic
labels; the store console capture is 1280 by 800 RGB PNG without alpha.

Local tests and a generated archive do not prove GitHub publication, successful
cloud CI, store submission or store approval. Those states require their own
platform receipts. Store version 2.0.1 was observed as Published - public before
preparing this update; this does not establish publication of 2.1.0.

## Runtime Limits

Confirmation means a matching new user-message marker appeared in a supported
page fixture. It does not establish successful model inference, scientific work,
exactly-once delivery or permanent compatibility with the live website. The
current source candidate pauses an unknown result and asks the user to inspect
the conversation before resuming; this is not a live-site acceptance receipt.

The target must remain executable, signed in and reachable. Background timing,
tab freezing, network failures, browser policies and site updates can affect
operation. No universal no-focus-stealing, uptime or delivery guarantee is made.

The release contains no native host, administrator broker or Linux-control
installation. Those experimental components are a separate unfinished effort.
Historical test records remain available through Git history; earlier broad
delivery guarantees must not be treated as current evidence.
