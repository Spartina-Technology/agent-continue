# Agent Continue External Orchestrator & Forge Interface Contract (`v5.11.0`)

This specification defines the external machine and operator contract between **Agent Continue (`v5.11.0`)** and external orchestrators (such as **Forge** or external CLI/Agent runtimes). It covers correlation identifiers, non-blind receipt re-querying, reversible `create_only` file delivery, jump-aware three-state continuity diagnostics, budgeted GPU/Colab lifecycle receipts, and host capability boundaries.

> [!IMPORTANT]
> **Privacy & Sanitization Rule:** Never pass or persist raw chat text, prompts, OAuth secrets, API keys, private IP addresses, or private SSH aliases in `taskId`, `idempotencyKey`, audit summaries, or continuity receipts. Use generic synthetic identifiers (`bastion-node`, `gpu-node-1`, `workspace-root`) in documentation and tests.

---

## 1. Ownership Separation

| Responsibility | Owned by Agent Continue | Owned by External Orchestrator (e.g., Forge) |
| :--- | :--- | :--- |
| **Browser Scheduling & Host UI** | MV3 scheduler, `HOST_SUPPORT_MATRIX` / `getHostSupportScope(kind)`, `optional_host_permissions` fail-closed enforcement, Layer-2 `autoAllow`, Dot-only takeover delegation, Layer-3 `decisionPolicy` | Prompt authoring, high-level workflow plans, conversation selection |
| **Transport & Security Gate** | OpenAI Official Tunnel (`tunnel-client v0.0.22`), Public HTTPS OAuth 2.1 (`PKCE S256`) + Cloudflare DO Relay, `120s` backup failover cooldown, `mcp-security.mjs` HTTP/stdio parity, Kill Switch (`423 bridge_paused`) | External orchestrator deployment, internal worker scheduling, retry budget & policy triggers |
| **26-Tool Execution & Audit** | `windows-full-mcp.mjs` (`18` Core + `8` toggleable CU), `write_file(mode: 'create_only')`, multi-hop SSH transport fallback (`255`/timeout only), 4 MiB atomic `audit.jsonl` rotation | Correlating tool invocations with external job state and interpreting returned receipts |
| **Continuity & Receipts** | Read-only `review-install`, `ssh-preflight.mjs` (`resolveJumpRoutes`), `bridge/continuity-diagnostics.mjs` (`ready` / `expected-offline` / `unobserved` / `real-fault`), `taskId` log queries | Internal DAG state machines, business-level SLA accounting, multi-host compute scheduling |

Agent Continue and an external orchestrator exchange **only** explicit `taskId` / `idempotencyKey` correlation fields, bounded MCP / loopback HTTP payloads, and sanitized receipts. Agent Continue never reads external orchestrator internal databases or schedules, and external orchestrators must never mutate `%LOCALAPPDATA%\AgentContinueBridge` state files directly.

---

## 2. Universal `taskId` & `idempotencyKey` Correlation

### 2.1 Identifier Syntax & Cross-Boundary Length Rule

- **Bridge & 26-Tool MCP (`TASK_ID_RE` in `bridge/mcp-security.mjs`):**
  ```text
  ^[A-Za-z0-9._:-]{1,128}$
  ```
  Accepted as optional `taskId` on **all 26 MCP tools** and as optional `idempotencyKey` (`TASK_ID_RE`) on `write_file` (tool schemas advertise `additionalProperties: false`, while runtime stays backwards-compatible with benign extra keys and explicitly rejects malformed `taskId` and cross-tool `idempotencyKey`). Invalid values fail validation immediately before tool execution (`Invalid taskId (must match ^[A-Za-z0-9._:-]{1,128}$).`).
- **Browser Extension Scheduler (`config.js`, `background.js`, `activity-export.js`):**
  ```text
  ^[A-Za-z0-9._:-]{1,64}$
  ```
- **Interoperability Requirement:** External orchestrators that correlate a single job across **both** the MV3 browser scheduler (`config.taskId` / schema 7 `activity-export.js`) **and** Windows Bridge / MCP tools MUST restrict `taskId` to **1–64 characters** matching `^[A-Za-z0-9._:-]{1,64}$`.

### 2.2 Rotating Audit Ledger & `clientRead` Compatibility

- **4 MiB Atomic Rotation (`bridge/mcp-security.mjs`):** Before appending to `audit.jsonl`, `recordAudit()` checks regular non-symlink size against `maxAuditFileBytes` (default `4 * 1024 * 1024`, minimum `4096`). When reached, `audit.jsonl` atomically rotates to `audit.previous.jsonl` (overwriting any older backup). Both `audit.jsonl` and `audit.previous.jsonl` are blocked from MCP file/shell reads by `SENSITIVE_PATH_PATTERNS` / `SENSITIVE_SHELL_PATTERNS`.
- **Sparse Correlation Keys (`readReceipt` Parity):** `recordAudit()` emits `taskId`, `idempotencyKey`, `artifactSha256` (64 lowercase hex), and `routeUsed` (sanitized max 64 chars) onto a JSONL row **only when present and valid**. Calls without those fields retain the strict 6-key row shape (`at`, `tool`, `outcome`, `principal`, `summary`, `durationMs`) required by `bridge/bridge-events.mjs` `readReceipt()`.
- **Unified Query Reader (`readAuditReceipts`):** Reads both `audit.previous.jsonl` and `audit.jsonl` (bounded up to 8 MiB each, regular non-symlink files only), filters by exact `taskId`, `idempotencyKey`, or `toolName`, and returns newest-first records up to `limit` (`1..200`), unifying OpenAI Tunnel `stdio` and Streamable HTTP calls.

---

## 3. Reversible `create_only` Delivery Lifecycle

External orchestrators performing file delivery into an operator-approved read-write workspace follow a 5-stage verifiable loop:

```text
1. Claim & Scope Gate (read-only check; fail closed on workspaceReadOnly / paused)
   │
   ▼
2. Progress Execution (taskId attached; SSH retries ONLY on exitCode === 255 || timedOut)
   │
   ▼
3. write_file(mode: 'create_only', taskId, idempotencyKey)
   │   ├─ duplicate idempotencyKey with outcome 'ok' -> EEXIST_IDEMPOTENT (fail closed)
   │   └─ existing path / symlink -> wx EEXIST (fail closed, untouched)
   ▼
4. Independent SHA-256 Readback (verifyIndependentReadback / stat_file / external IDE)
   │   └─ verifies bytes, regular non-symlink nlink === 1, and exact SHA-256
   ▼
5. Hash-Guarded Revert (revertReversibleDelivery)
       ├─ current SHA-256 != artifactSha256 -> user_modified_artifact_preserved (refuses delete)
       └─ exact hash + non-symlink inode match -> unlink + zero-residue confirmation
```

### 3.1 `write_file` (`create_only`) Contract

- **Schema:**
  ```json
  {
    "path": "C:\\workspace-root\\deliverable.txt",
    "content": "...",
    "encoding": "utf8",
    "mode": "create_only",
    "createDirs": true,
    "taskId": "forge.job_2026:step-1",
    "idempotencyKey": "forge.job_2026:step-1:write-1"
  }
  ```
- **Scope Enforcement:** When Bridge runs with `workspaceReadOnly: true`, `write_file` is excluded/blocked before reaching `writeFileTool`. Scoped read-write deployments restrict writes strictly inside `workspaceRoots` via `realpathSync.native()`.
- **Idempotency & Exclusivity:**
  1. If `idempotencyKey` already has an `outcome: 'ok'` entry in `readAuditReceipts({ auditLogPath, idempotencyKey })`, `writeFileTool` fails closed (`EEXIST_IDEMPOTENT: create_only idempotencyKey already committed; inspect task receipts instead of rewriting.`).
  2. Otherwise, the file is opened atomically with `'wx'` (`O_CREAT | O_EXCL`), so any pre-existing file or symlink fails closed without modification.
  3. On success, returns `{ path, bytesWritten, mode: 'create_only', created: true, sha256, taskId?, idempotencyKey? }` and records `artifactSha256` into `audit.jsonl`.

### 3.2 Independent Readback & Hash-Guarded Revert (`scripts/hosted-reversible-delivery-acceptance.mjs`)

- `prepareReversibleDelivery`: Prepares scoped path, `taskId`, `idempotencyKey`, and expected `sha256` digest (`OUTSIDE_WORKSPACE` / `TARGET_ALREADY_EXISTS` fail closed).
- `verifyIndependentReadback`: Independently reads the regular single-link non-symlink target (`nlink === 1`) and confirms byte-for-byte SHA-256 equality against the delivery receipt (plus optional `auditLogPath` / `previousAuditLogPath` receipt match).
- `revertReversibleDelivery`: Re-checks non-symlink single-link status, inode identity, and recomputes SHA-256 prior to deletion. If the operator or an IDE modified the file (`sha256` or inode mismatch), returns `user_modified_artifact_preserved` and leaves the file intact; otherwise unlinks cleanly and returns `reverted_cleanly` with `zeroResidue: true`.

---

## 4. Non-Blind Task Re-Query Interfaces (Unknown / Timeout Recovery)

When an orchestrator receives a transport timeout, dropped HTTP/SSE response, `one_click_result_unknown`, or lost stdio frame, it **MUST NOT** automatically replay a mutating call (`write_file`, `edit_file`, `move_file`, `windows_powershell`, `ssh_exec`, `research_ssh`). Re-query the original `taskId` first using one of four read-only endpoints:

| Interface | Transport & Auth | Request Form | Returned Fields |
| :--- | :--- | :--- | :--- |
| **MCP Tool (`fullAccess: true` only)** | Streamable HTTP (`/mcp`) or OpenAI Tunnel `stdio` (requires `fullAccess: true`; intentionally excluded in scoped `fullAccess: false` workspaces) | `windows_status({ taskId: "<id>", includeTaskReceipts: true, receiptLimit: 20 })` | `taskReceipts[]`, `taskReceiptCount`, `receiptQuery: { taskId, matched }` |
| **Extension Log API** | Loopback `127.0.0.1:39140..39150` + `X-Agent-Continue-Ext-Token` (`403` on proxy headers; works in both `fullAccess` and scoped workspaces) | `GET /ext/logs?taskId=<id>&limit=50` | Filtered unified HTTP + stdio `audit[]` receipts + `taskIdFilter` |
| **Operator Local API** | Loopback `127.0.0.1:39140..39150` + `X-Bridge-Local-Token` (`403` on proxy headers; works in both `fullAccess` and scoped workspaces) | `GET /api/logs?taskId=<id>&limit=50` | Filtered unified HTTP + stdio `audit[]` receipts + `taskIdFilter` |
| **Windows Bridge CLI** | Local Windows host shell | `node bridge/windows-bridge-cli.mjs task-status --task-id <id>` | Non-secret JSON summary matching `taskId` directly from local `audit.jsonl` / `audit.previous.jsonl` |

- **Decision after Re-Query:**
  - Receipt found with `outcome: 'ok'` (and matching `artifactSha256` for `create_only`): treat as committed; proceed directly to independent readback or next step without re-sending.
  - Receipt found with `outcome: 'blocked'` or `'error'`: inspect `reason` / Kill Switch / scope before deciding next action.
  - No receipt found after checking both active and rotated logs: verify bridge health (`L1–L6`) before issuing a fresh `idempotencyKey`.

---

## 5. Multi-Host Support Matrix (`config.js`)

External orchestrators targeting browser assistants must respect `HOST_SUPPORT_MATRIX` and `getHostSupportScope(kind)` exported from [`config.js`](../config.js):

| `kind` | `scheduledSend` | `autoAllow` | `takeoverDelegation` | `decisionPolicy` | `decisionPolicyDomUnblock` | `optionalHostPermission` | `mcpTransport` | `taskIdCorrelation` |
| :--- | :---: | :---: | :---: | :--- | :---: | :---: | :--- | :---: |
| `'chatgpt'` | `true` | `true` | `false` | `'supported'` | `false` | `false` | `openai-official-tunnel-or-public-https-oauth` | `true` |
| `'dot'` | `true` | `true` | `true` | `'supported'` | `true` | `false` | `openai-official-tunnel-or-public-https-oauth` | `true` |
| `'gemini'` | `true` | `true` | `false` | `'unverified-manual-only'` | `false` | `true` | `public-https-oauth21-pkce` | `true` |
| `'claude'` | `true` | `true` | `false` | `'unverified-manual-only'` | `false` | `true` | `public-https-oauth21-pkce` | `true` |
| `'cli-mcp'` | `false` | `false` | `false` | `'not-applicable'` | `false` | `false` | `loopback-or-public-https-bearer` | `true` |

- **Dot Takeover Isolation:** `takeoverDelegation` is strictly `true` **only** for `'dot'` (`https://chatgpt.com/dots/*`). `chatgpt` (`/c/...`), `gemini`, and `claude` fail closed on takeover / OAuth handover prompts (`oauth-required`).
- **Decision Policy Honesty:** Layer-3 structured decision card schema (`decisionPolicy`) is `'supported'` on `chatgpt`/`dot` while DOM auto-unblock (`decisionPolicyDomUnblock`) is `true` **only** for `'dot'`, `'unverified-manual-only'` on `gemini` and `claude` (human selection required), and `'not-applicable'` for `cli-mcp`.
- **Optional Host Gate:** `gemini` and `claude` require explicit user grant via `chrome.permissions.request`; revocation fails closed immediately across scheduling, discovery, and content scripts.

---

## 6. Three-State Continuity Schema & Jump-Aware Diagnostics

`bridge/continuity-diagnostics.mjs` exposes a zero-dependency read-only classifier (`classifySubsystemState(input)` and `explainSubsystemState(input)`) using four canonical states (`CONTINUITY_STATES`):

```text
['ready', 'expected-offline', 'unobserved', 'real-fault']
```

### 6.1 Subsystem State Semantics

| State | Meaning | Concrete Conditions |
| :--- | :--- | :--- |
| **`ready`** | Fresh verified healthy operation | Observation age `<= 35,000 ms`, active Bridge/tunnel or split-route verified, clean streaming completion (`[DONE]` or clean EOF), or Colab receipt within budget and released |
| **`expected-offline`** | Intentional pause, hold, or quiet hours (NOT a fault) | Operator Kill Switch (`paused: true`), `profile_changed` safety hold, scheduler quiet hours, or intentionally disconnected VPN (`Offline` reconcile state) with no route hijack or file corruption |
| **`unobserved`** | Missing, stale, or never-tested signal (NOT proven down or faulty) | Bridge/`installation` observation absent or `> 35,000 ms` old (or `reconcile` older than opt-in `reconcileMaxAgeMs`), optional endpoint / URL omitted, missing EasyConnect reconcile receipt file, or subsystem never exercised |
| **`real-fault`** | Verified failure or invariant violation | `bridge-port.json` points to live PID yet daemon unreachable; `defaultRouteUsesEasyConnect === true` (`0.0.0.0/0` hijack); corrupt policy/release pointer; tunnel/relay error; truncated stream; or Colab budget overrun / unreleased leak |

`collectContinuitySnapshot(options)` combines installation review, `sshPreflight` (including `splitRouting` and `jumpRoutes`), `reconcileReceipt`, optional `colabReceipt`, and optional `endpointProbe` into a sanitized JSON report with per-subsystem `continuityState` and `overallState` — never collapsing `expected-offline` or `unobserved` into `real-fault`.

### 6.2 Jump-Aware SSH Preflight (`native/bootstrap/ssh-preflight.mjs`)

- `resolveJumpRoutes(hosts, probes)` parses the initial hop from comma-separated `ProxyJump` lists (stripping `user@` and `:port`), walks alias `ProxyJump` chains cycle-safely (`visited` Set, max depth `8`), and classifies each jump-configured host as `'jump-hop-reachable' | 'jump-hop-unreachable' | 'jump-hop-unconfigured'`.
- On non-`localOnly` `runSshPreflight()`, reports attach `jumpRoutes` plus additive summary fields (`reachableDirectCount`, `reachableJumpCount`, `jumpFallbackAvailable`). Direct TCP unreachability to a private node (e.g., `gpu-node-1`) is paired with an actionable jump-route note whenever `bastion-node` is `'jump-hop-reachable'`.
- `ssh_exec` / `research_ssh` accept up to `4` validated `fallbackJumpHosts` and switch hops **only** on SSH transport failures (`exitCode === 255 || timedOut === true`), never on remote command exit codes `1..254`.

### 6.3 Streaming Completion & EasyConnect Reconcile Probes

- **`verifyStreamingEndpointCompletion({ url, method, headers, body, timeoutMs = 15000, fetchImpl })`:** Zero hardcoded endpoints; returns `continuityState: 'unobserved'` when `url` is omitted, `'ready'` only when an SSE/chunked response drains cleanly to `[DONE]` or clean EOF, and `'real-fault'` on HTTP errors, timeouts, or premature stream truncation.
- **`readEasyConnectReconcileReceipt({ filePath, maxAgeMs })`:** Safely reads the last valid JSONL record (`State`, `CampusDnsVerified`, `RolledBack`, `Timestamp`) without leaking private IPs. Missing/stale file -> `'unobserved'`; `State === 'VerifiedSplit' && CampusDnsVerified === true && RolledBack === false` -> `'ready'`; `State === 'Offline'` -> `'expected-offline'`; otherwise -> `'real-fault'`.

---

## 7. Budgeted GPU / Colab Task Receipt Contract

External orchestrators launching bounded GPU or Colab workloads correlate receipts via `validateColabTaskReceipt(receipt)`:

### 7.1 Expected Input Schema

```json
{
  "taskId": "forge.gpu_run_01",
  "budgetUnitsMax": 100,
  "budgetUnitsUsed": 42.5,
  "idleTimeoutMinutes": 15,
  "startedAt": "2026-12-14T08:00:00.000Z",
  "endedAt": "2026-12-14T08:31:12.000Z",
  "releaseConfirmed": true,
  "overrunDetected": false
}
```

### 7.2 Validation Outcomes

| Receipt `state` | `continuityState` | `ok` | Trigger Condition |
| :--- | :--- | :---: | :--- |
| `'completed-within-budget'` | `'ready'` | `true` | Valid `taskId`, `budgetUnitsMax > 0`, `idleTimeoutMinutes > 0`, `endedAt` present & valid, `releaseConfirmed === true`, `budgetUnitsUsed <= budgetUnitsMax`, `!overrunDetected` |
| `'running-within-budget'` | `'ready'` | `true` | Valid running receipt (`endedAt` null/absent), `budgetUnitsUsed <= budgetUnitsMax`, `!overrunDetected` |
| `'budget-exceeded'` | `'real-fault'` | `false` | `overrunDetected === true` or `budgetUnitsUsed > budgetUnitsMax` |
| `'unreleased-leak'` | `'real-fault'` | `false` | `endedAt` present while `releaseConfirmed !== true`, OR active session sets `idleTimeoutExceeded` / `unreleasedLeak` / `leakDetected` / `nowMs - lastActivityAt > idleTimeoutMinutes * 60000` |
| `'unobserved'` | `'unobserved'` | `false` | Missing receipt, invalid `taskId`, invalid timestamps, or non-positive limits (`budgetUnitsMax <= 0` or `idleTimeoutMinutes <= 0`) |

---

*See also: [Multi-Assistant Compatibility Matrix (`ASSISTANTS.md`)](ASSISTANTS.md) · [Windows Bridge Reference](../bridge/README.md) · [v5.11.0 Cross-Device Handoff (zh-CN)](handoffs/2026-12-14-v5.11.0-CROSS-DEVICE.zh-CN.md)*
