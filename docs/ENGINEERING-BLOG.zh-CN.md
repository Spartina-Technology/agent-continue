# Agent Continue v6.3.0 如何调度多个对话并验证本机访问

**语言版本：** [English](ENGINEERING-BLOG.md) · **简体中文** · [网页交互版](https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html) · [项目主页 README](../README.zh-CN.md) · [L1–L6 排障矩阵](TROUBLESHOOTING.md)

---

调度器显示“运行中”，某个对话却迟迟没有新消息。此时先看这个标签页是否轮到执行。如果消息已经送达，助手却读不到文件，再检查可选的 Windows Bridge。两种故障需要的证据不同。

## 为什么排在第二位的对话要等？

[调度测试](../tests/task-pool-tests.mjs)让五个对话同时处于到期状态。三个位置都空着。按到期顺序排在最前面的两个对话都在 `chatgpt.com`。[选择函数](../task-pool.js)选中第一个后，会为这个来源保留本批唯一的位置。接下来选中的是 Gemini 和 Claude。排在最后的 Your Dot 也在 `chatgpt.com`，因此要和第二个对话一起等。

![五个到期任务中，首批选中三个来源各异的对话](figures/agent-continue-scheduler.svg)

同一浏览器配置文件最多绑定八个标签页。[后台调度器](../background.js)对到期任务最多同时发起三次调度，同源间隔为 1.2 秒。假设 0.5 秒前刚调度过同源任务，即使有空位，也还得等至少 0.7 秒。测试验证了这段等待时间。实际启动时间还受浏览器唤醒影响，消息是否送达则要看原对话。

## 如何确认助手读到了文件？

先查看 Bridge 的 L1–L6 自检，定位本机哪一步失败。再按[工作区读取流程](../bridge/README.md#workspace-read-check)，在一个已授权目录内生成临时标记，让目标客户端读取一次，在本机比对返回值。ChatGPT 和 Dot 要分别验证。匹配的标记只证明这次读取成功，写入权限和重启恢复仍需各自验证。

## 从 v5.13.0 回看系统设计

下文保留 v5.13.0 的五个历史设计阶段及当时的版本示例。配图反映 v6.3.0 的实现。安装包和升级流程请查阅[发布记录](../CHANGELOG.md)和[当前安装指南](../README.zh-CN.md)。

> **初学者速查词表（5 个核心概念）：**
> - **MCP (`Model Context Protocol`)**：AI 助手发现工具（`tools/list`）与调用本地能力（`tools/call`）的标准 JSON-RPC 2.0 协议。
> - **本机回环（`127.0.0.1:39140..39150`）**：完全留在本机内部的网络通信，绝不经过外部路由器或互联网。
> - **`L1–L6` 分层模型**：明确拆开浏览器权限（`L1`）、计划任务守护（`L2`）、隧道与中继（`L3`）、配对/OAuth（`L4`）、26 工具执行（`L5`）和急停门禁（`L6`），杜绝局部健康掩盖整体断链。
> - **DPAPI 静态加密**：利用 Windows 当前用户级加密接口保护本机 OpenAI Admin Key，避免明文落盘。
> - **Kill Switch 急停（`423 bridge_paused`）**：托盘、`/ui` 与扩展共享的物理级暂停开关，毫秒级切断远程调用。



![Agent Continue v6.3.0 全链路系统架构与统一安全决策树](figures/agent-continue-architecture.svg)

*图表源文件：[架构总览 SVG](figures/agent-continue-architecture.svg) · [可编辑 Draw.io XML](figures/agent-continue-architecture.drawio)*

### 先读懂架构图（`① → ② → ③ → ④`）

1. **`① /ext/* 回环端口 39140..39150`**：扩展端（`background.js` 与 `bridge-origin.mjs`）从不写死单一端口，而是通过 `discoverBridgeOrigin()` 探测 `127.0.0.1:39140..39150` 上的活跃监听并校验 `X-Agent-Continue-Ext-Token`，完成状态配对、急停开关与桌面操作（Computer Use）权限同步，且密钥绝不落盘到扩展存储。
2. **`② 统一策略 + mcp-stdio.env`**：所有 Windows 工具调用均汇聚到 26 工具的 `agent-continue-windows-full-mcp` 运行时（`native/desktop-commander/windows-full-mcp.mjs`）。安装引擎（`bridge/one-click-engine.mjs`）通过 `mcp-stdio.env`（`--env-file=...`）传入 `AC_BRIDGE_POLICY_FILE` 与 `AC_BRIDGE_AUDIT_LOG`，让 OpenAI Tunnel `stdio` 子进程与本地 HTTP 服务共享同一套 `bridge/mcp-security.mjs` 安全门禁。
3. **`③ Tunnel / OAuth / SSH -J`**：放行后的工具按最小权限执行 PowerShell、持久化交互进程、文件读写、Win32 UI 自动化（8 个 `COMPUTER_USE_TOOLS`），或通过 OpenSSH `-J` 跳板机（`ssh_exec` / `research_ssh` 读取 `~/.ssh/config`）连接内网 Linux/GPU 节点，远程科研服务器无需暴露公网。
4. **`④ 急停拦截 / 策略拒绝` + 右侧统一决策树**：一旦 `paused === true`、策略文件损坏无法读取（默认 Fail-Closed）、桌面控制未授权、或参数触及敏感凭据路径（`.ssh` 私钥、Chrome/Edge `Login Data`/`Cookies`、`.aws/credentials`、守护桥密钥日志）及工作区边界，核心校验会在拉起子进程前直接拦截，并向 `audit.jsonl` 写入脱敏 `blocked` 审计日志。

### 系统功能拆解（对应架构图节点 1–6）

| # | 子系统模块 | 源码位置与核心符号 | 输入输出 / 协议契约 | 阻断的失效模式 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **MV3 后台调度器** | `background.js`、`adapter.js`、`editor-commit.js`（`editorCommit`、`highRiskActionOptionPattern`） | Chrome `scripting` 主世界 `prepare -> observe -> commit` 事务，UUID `receiptBoundaryToken` 去重表（上限 64） | 异步重发、ProseMirror 覆盖及高危确认框误点击 |
| **2** | **动态回环端口发现** | `bridge-origin.mjs`（`discoverBridgeOrigin`）、`connect.js`、`bridge/windows-bridge-cli.mjs` | 探测 `http://127.0.0.1:39140..39150/ext/status`，校验 `bridge-port.json` 存活 PID 与配对令牌 | 39140 端口占用导致 `--cws-pure` 失联或扩展存储泄密 |
| **3** | **本机控制面与 OAuth 网关** | `bridge/streamable-http-server.mjs`、`bridge/oauth-server.mjs`、`bridge/extension-pairing.mjs` | 本机独占 `/ui`、`/api/*`、`/ext/*`（`isStrictlyLocalRequest`）；公网 `/mcp` + PKCE `S256`（10 次 PIN 锁定） | 隧道泄露本机控制台或恶意重定向回调劫持 |
| **4** | **统一 MCP 安全门禁** | `bridge/mcp-security.mjs`（`createSecurityGuard`、`evaluateToolCall`）、`windows-full-mcp.mjs`（`startStdioServer`） | 实时读取 `bridge-policy.json`；在 `tools/list` 过滤 8 个桌面工具；HTTP 与 `stdio` 同享敏感路径拦截 | OpenAI Tunnel `stdio` 子进程绕过急停或读取 `.ssh`/浏览器凭据 |
| **5** | **DPAPI 密钥与脱敏审计** | `bridge/one-click-engine.mjs`（`protectAdminKeyAtRest`）、`bridge/bridge-events.mjs` | 通过 Windows DPAPI `ProtectedData::Protect(..., CurrentUser)` 加密写入 `secrets/openai-admin-key.dpapi`；写入 `audit.jsonl` | 明文残留 OpenAI Admin Key 或日志泄露访问令牌 |
| **6** | **26 工具宿主与多跳 SSH 执行层** | `native/desktop-commander/windows-full-mcp.mjs`（`createWindowsFullMcpRuntime`、`SERVER_VERSION = '5.13.0'`） | **18 个核心**工具 + **8 个可切换**桌面 Computer Use 工具（`MAX_SESSIONS=32`、原子 `desktop-gui.lock`、`STRIPPED_ENV_PATTERN`、`fallbackJumpHosts`） | 失控子进程、并发桌面 GUI 抢占、环境密钥泄漏、非 255 误重放或内网主机暴露公网 |

```json
// HTTP 与 OpenAI Tunnel stdio 共享策略与审计契约（bridge-policy.json & mcp-stdio.env）
{
  "policy": { "paused": false, "computerUseEnabled": true },
  "stdioEnvFile": "AC_BRIDGE_POLICY_FILE=.../bridge-policy.json\nAC_BRIDGE_AUDIT_LOG=.../audit.jsonl",
  "auditEntry": { "toolName": "ssh_exec", "principal": "openai-tunnel-stdio", "status": "ok", "durationMs": 42 }
}
```

---

## 简单脚本和隧道各自有哪些故障模式

一套能在下午快速跑通的原型系统，放到多小时真实任务和跨重启场景中会迅速暴露五个断层：

1. **DOM 写入竞态导致重复发送或文本被改写**：后台页直接改写 `value` 并点击发送，容易被 React / ProseMirror 状态同步覆盖，或因异步回执延迟产生二次重发。
2. **粗暴“始终允许”误点高危操作**：未做负向语义防线时，自动点击器会把 *"Merge and deploy"*、*"Push to main"* 或 *“直接上线”* 当成普通授权点击。
3. **写死端口 `39140` + `.vbs` 启动脚本触发阻塞**：单端口被占用会导致 `--cws-pure` 商店扩展彻底失联；`wscript.exe` `.vbs` 或盲目请求管理员权限会被系统策略拦截。
4. **原生 `stdio` 绕过 HTTP 安全中间件**：仅在 Streamable HTTP 网关加锁远远不够，`tunnel-client` 以 `stdio` 直接拉起 MCP 进程时若不读 `bridge-policy.json`，桌面控制与路径护栏都会被绕过。
5. **故障转移无冷却期切断长任务**：主隧道恢复瞬间立刻强杀备用 Quick Tunnel，会把正在执行中的工具调用与尚未完成传播的连接硬生生掐断。

Agent Continue v5.13.0 在五个核心演进阶段之上进一步收束 `L1–L6` 分层诊断、有界 `/ext/self-test`、未知 `Mcp-Session-Id` `404` 拦截、`198.18.0.0/15` TUN Fake-IP 排障、Layer-3 自动解阻闭环、调度器/Agent 双态分离、仅限传输失败的多跳 SSH 跳板容错、Chromium `host_permissions` `POST /ext/*` 回环探测、多浏览器批量配对、OAuth `offline_access` 与 MCP `2026-07-28` 链路追踪、零 CF Tailscale Funnel 优先引导、原子级 `desktop-gui.lock` 桌面锁、可选本机/局域网 MCP 联邦以及 Per-Monitor DPIv2 Windows CUA 升级。

---

## 阶段一：原子级 Shadow DOM 写入与高危操作自动允许护栏

为避免剪贴板污染和窗口抢焦点，[`editor-commit.js`](../editor-commit.js) 将每次发送收束为受绝对截止时间（`deadline`）与目标会话锁（`pageGuard()`）保护的 `editorCommit()`，区分 `prepare`、`observe`、`commit` 三个明确阶段，并在全局限定容量的 `Symbol.for('agent-continue.editor-commit.v1')` 状态表中绑定 `receiptBoundaryToken`（上限 64 条），彻底消除延迟回执带来的重复提交。

在交互授权分类上，[`adapter.js`](../adapter.js) 强制执行严格优先级：

- 先匹配 `exactDenyTerms` 与 `sentenceDenyPattern`，确保如 *“暂不发布”* 一类明确拒绝句式严格归入 `deny`（优先级 0），绝不会被后续正向词覆盖；
- 再用 `highRiskActionOptionPattern` 显式拦截高危动作（如 `merge and...`、`deploy and...`、`push and...`、`publish and...`、`delete and...`、*“直接上线”*、*“先修复再上线”*），直接返回 `null` 交由人工确认；
- `findDotChoicePrompt()` 在单选兜底路径中同步校验 `!highRiskActionOptionPattern.test(...)`，杜绝任何绕过分类器的误点击。

---

## 阶段二：免 UAC 开机自愈计划任务与 `39140..39150` 端口回退

当用户重启电脑、注销登录或本地 `39140` 端口恰好被占用时，守护桥必须做到无感自恢复。

在 [`bridge/Install-WindowsBridge.ps1`](../bridge/Install-WindowsBridge.ps1) 中，持久化注册按当前会话权限自适应降级且不强弹 UAC：

- **管理员会话**同时注册 `AtStartup` 与 `AtLogOn` 系统级计划任务；
- **普通非管理员会话**注册当前用户态 `AtLogOn`（`LogonType Interactive`、`RunLevel Limited`），配置 `RestartInterval = 1 minute` 与 `RestartCount = 999`，通过隐藏 PowerShell/pwsh（`-WindowStyle Hidden`）直接守护 Node 进程——彻底取消旧式 `.vbs` 包装脚本；仅当策略禁用计划任务时静默回退至启动文件夹快捷方式（`.lnk`）。

在端口与更新感知方面：[`bridge/windows-bridge-cli.mjs`](../bridge/windows-bridge-cli.mjs) 将当前存活进程 ID 与实际监听端口写入 `%LOCALAPPDATA%\AgentContinueBridge\bridge-port.json`（`readLiveBridgePort()` 会同时校验证书端口范围与 `isProcessAlive(pid)`）。[`bridge/Install-AgentContinue-Bridge.cmd`](../bridge/Install-AgentContinue-Bridge.cmd) 与扩展侧 [`bridge-origin.mjs`](../bridge-origin.mjs) 会沿 `127.0.0.1:39140..39150` 顺延发现真实端点（连 `--cws-pure` 商店版 `manifest.json` 的 `optional_host_permissions` 与 `connect-src` 也完整覆盖该区间）。同时 [`background.js`](../background.js) 的 `onInstalled(update)` 会在非 Windows 平台、纯调度未配对用户及 `payload.security.paused === true` 时静默跳过弹窗，仅对全新安装或异常断连的活跃 Windows 守护桥保持自动恢复引导。

---

## 阶段三：双传输平面的高可用切换与 `120s` 冷却降级

![Agent Continue v6.3.0 双传输架构、DPAPI 密钥保护与故障转移决策树](figures/agent-continue-transport-recovery.svg)

*图表源文件：[传输与恢复 SVG](figures/agent-continue-transport-recovery.svg) · [可编辑 Draw.io XML](figures/agent-continue-transport-recovery.drawio)*

### 先读懂传输与恢复图（`① → ② → ③ → ④`）

1. **`① Tunnel stdio · OAuth 2.1`**：ChatGPT / Your Dot 通过固定版本的 OpenAI 官方隧道（`openai/tunnel-client v0.0.22`，SHA-256 校验）直连；Google Gemini、Anthropic Claude 及无组织个人 ChatGPT 账号则通过 Cloudflare Worker + SQLite Durable Object WebSocket 休眠中继（OAuth 2.1 PKCE `S256`）访问同一套 MCP `2025-11-25` Streamable HTTP 接口。
2. **`② DPAPI + mcp-stdio.env + 看门狗`**：系统登录或守护拉起阶段，由 Windows DPAPI `ProtectedData` 解密 `openai-admin-key.dpapi`，生成含环境变量路径的 `mcp-stdio.env`，并在官方配置写入 `mcp.stdio_send_initialized_notification: true` 以根除 MCP HTTP 409 初始化拒绝错误。
3. **`③ 39140..39150 绑定与冷备待命`**：守护桥完成本机端口绑定并更新 `bridge-port.json`，让备用 Quick Tunnel 维持同步 `standby`。
4. **`④ 主隧道中断 → 自动故障转移` + 右侧恢复决策树**：当 `paused == false` 且主 Named Tunnel 或 Relay 中断时，`triggerAutoFailoverIfReady()` 自动拉起备用 Quick Tunnel；主链路恢复后，[`bridge/public-endpoint.mjs`](../bridge/public-endpoint.mjs) 的 `standDownAutoFailoverIfActive()` 会等待 `failoverStandDownDelayMs`（默认 `120000` 毫秒即 **120 秒**冷却窗口），确认稳定后再调用 `performStandDownAutoFailover()` 退回 `standby`，保障在途请求平稳收尾。若期间用户触发急停（`paused === true`），`stopManagedOnlyForPause()` 会立即终止受管隧道并保持 Fail-Closed。

### 传输与自愈模块拆解（对应节点 1–6）

| # | 子系统模块 | 源码位置 | 状态 / 时间不变量 | 容灾保护边界 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **多客户端协议接入** | `bridge/streamable-http-server.mjs`、`bridge/oauth-server.mjs` | 协商 MCP `2024-11-05`..`2025-11-25` 与 OAuth 2.1 PKCE `S256`（访问 `24h` / 刷新 `30d`） | 拦截非法 `redirect_uri`，PIN 连续错误 10 次锁定 `10` 分钟 |
| **2** | **OpenAI 隧道看门狗** | `bridge/tunnel-supervisor.mjs`、`bridge/one-click-engine.mjs` | SHA-256 校验 `tunnel-client v0.0.22`；启用 `stdio_send_initialized_notification` | 登录解密 DPAPI 密钥并清退重复的僵尸隧道客户端 |
| **3** | **DO WebSocket 中继客户端** | `bridge/worker-relay-client.mjs` | 外连 WSS `/relay/connect`，`256 KiB` 分片（请求体上限 `8 MiB`） | 客户端断开同步发 `req_cancel`，强制携带 `403` 代理隔离头 |
| **4** | **备用隧道与 120s 冷却降级** | `bridge/public-endpoint.mjs`（`createPublicEndpointManager`） | 断网拉起 Quick Tunnel；恢复后保持 `failoverStandDownDelayMs = 120000` | 防止主链路刚恢复时瞬间销毁备用隧道而误杀在途调用 |
| **5** | **免 UAC 重启自愈任务** | `bridge/Install-WindowsBridge.ps1` | 非管理员 `AtLogOn Interactive`（`RestartInterval=1m`、`RestartCount=999`、隐藏 `pwsh`） | 取消旧 `.vbs` 包装脚本阻塞；仅策略禁用时静默回退 `.lnk` |
| **6** | **系统与暂停感知更新门控** | `background.js`（`probeLocalBridgeState`）、`bridge/windows-bridge-cli.mjs` | 读取 `39140..39150` live `bridge-port.json` 与 `paused` Fail-Closed 状态 | 避免在 macOS/Linux、纯调度用户或已暂停状态下误弹引导页 |

在 Cloudflare Workers 免费额度限制下，[`bridge/worker-relay-client.mjs`](../bridge/worker-relay-client.mjs) 结合 WebSocket Hibernation 与 `MAX_RELAY_CHUNK_BYTES = 256 * 1024` 分片（单响应上限 `MAX_RELAY_BODY_BYTES = 8 * 1024 * 1024`），在大体积文件或终端输出回传时稳定穿透休眠重启边界。

---

## 阶段四：`mcp-security.mjs` 安全对齐、DPAPI 与 `<5s` 有界自检闭环

自 v5.6.0 起统一了 HTTP 与 OpenAI Tunnel `stdio` 安全门禁，**v5.9.1** 在 [`bridge/mcp-security.mjs`](../bridge/mcp-security.mjs) 与 [`bridge/streamable-http-server.mjs`](../bridge/streamable-http-server.mjs) 上收束全链路可验证性：

![Agent Continue v6.3.0 L1-L6 分层模型与有界自检时序图](figures/agent-continue-l1-l6-selftest.svg)

*图表源文件：[L1–L6 自检闭环 SVG](figures/agent-continue-l1-l6-selftest.svg) · [可编辑 Draw.io XML](figures/agent-continue-l1-l6-selftest.drawio)*

- **默认启用 stdio 安全校验与会话卫生**：[`native/desktop-commander/windows-full-mcp.mjs`](../native/desktop-commander/windows-full-mcp.mjs)（`SERVER_VERSION = '5.13.0'`）引入 [`bridge/mcp-security.mjs`](../bridge/mcp-security.mjs) 的 `createSecurityGuard()` 与 `annotateToolDefinition()`。`createWindowsFullMcpRuntime()` 保持 `enforceSecurity` 默认 `false` 以免 `streamable-http-server.mjs` 双重审计；`startStdioServer()` 默认启用安全拦截；Streamable HTTP 新增 2 小时 TTL 与 256 会话上限、未知/过期 `Mcp-Session-Id` 严格返回 HTTP `404`、OAuth DCR 64 客户端上限与限流，以及 `< 5s` 端到端 `/ext/self-test`（实测 `401`、`echo`+`windows_status`、公网 discovery、吊销 `401` 及 `finally` 安全恢复的 `423` 急停拦截）。
- **子进程最小环境变量与实时 Fail-Closed**：所有子进程通过 `STRIPPED_ENV_PATTERN` 剥离敏感密钥（`OPENAI_ADMIN_KEY`、`CLOUDFLARED_TOKEN`、`RELAY_SECRET` 等）；每次 `tools/list` 按 `computerUseEnabled` 动态过滤 8 个桌面工具，每次 `tools/call` 通过 `syncPolicyFromDisk()` 实时重读策略（JSON 损坏直接 Fail-Closed），验证 `realpathSync.native()` 路径及命令字符串，最终向 `audit.jsonl` 写入带 `durationMs`、`status` 与 `sanitizeAuditString()` 脱敏摘要的记录。
- **DPAPI 静态加密**：[`bridge/one-click-engine.mjs`](../bridge/one-click-engine.mjs) 提供 `protectAdminKeyAtRest()` 与 `unprotectAdminKeyAtRest()`，在 Windows 上调用 `.NET` `ProtectedData::Protect(..., CurrentUser)` 将 OpenAI Admin Key 加密存储至 `secrets/openai-admin-key.dpapi`，并自动清理遗留明文文件与收紧文件 ACL。

---

## 阶段五：跨目标隔离打包与可信冷验证

每一处改动在合并发布前都必须经过自动化验证：

- **四路隔离打包**：[`scripts/package.py`](../scripts/package.py) 按严格白名单分别构建完整开发版（`agent-continue-5.13.0.zip`）、Chrome 应用商店纯净版（`agent-continue-5.13.0-cws-store.zip`，零 `nativeMessaging` + `127.0.0.1:39140..39150`）、Firefox 140.0+ MV3 版（`agent-continue-5.13.0-firefox.zip`），以及内含 `bridge/mcp-security.mjs`、`bridge/upstream-mcp-federation.mjs` 与 `native/bootstrap/ssh-preflight.mjs` 的独立守护桥归档（`agent-continue-windows-bridge.zip`），并由 `scripts/check_version_parity.py` 自动守门版本号与 SHA-256 同步。
- **有头浏览器 + 工作流闭环校验**：本地与 CI 联合执行有头 Chromium Playwright（`TEST_HEADED=1`）、`npm run check`、`test_package.py`、`test_release_source.py` 以及 `test_windows_release_workflow.py`（确保 `.github/workflows/release.yml` 在打标签构建前调用 `prepareCompatibilityPayload()` 并输出可复核 `SHA256SUMS`），确保 `main` 分支零测试产物残留。

---

## v5.13.0 演进：MCP 联邦网关、Windows CUA 升级与 `PUBLIC_ORIGIN` 域控转发

在 **v5.13.0** 中，Agent Continue 正式落地 [`docs/SPARTINA-MCP-FEDERATION.md`](SPARTINA-MCP-FEDERATION.md) 规划的三项核心升级：
- **可选本机/局域网外部 MCP 联邦（`bridge/upstream-mcp-federation.mjs`、`GET /api/federation`、`/ui` 联邦只读卡片）**：从 `%LOCALAPPDATA%\AgentContinueBridge\upstream-mcps.json`（默认关闭且被 `bridge/mcp-security.mjs` 纳入敏感路径拦截）读取静态白名单上游，强制执行 SSRF/DNS 重绑定与 `redirect: 'error'` 防护，按 `<upstreamId>__<toolName>` 隔离命名空间、提供并发信号量与熔断器，并完整继承 OAuth 2.1 / Bearer 鉴权、`423` 急停、工作区只读门禁、`taskId` 透传及 `audit.jsonl`（`routeUsed: federated:<upstreamId>`）审计。
- **Windows CUA 精准度与状态回执升级（`native/desktop-commander/windows-full-mcp.mjs`）**：Win32 助手升级至 `EnablePerMonitorDpiV2`（`desktop_screenshot` 返回 `dpiAwareness`、`virtualScreen` 与 `scaleToSource`），`desktop_mouse` 通过 `resolveDesktopMouseCoordinates()` 支持 `virtual_px` / `normalized_1000` / `screenshot_px` 三坐标系与基于 `ControlViewWalker` + `InvokePattern`/`TogglePattern`/`ScrollItemPattern` 的语义 UIA `target` 定位、分段拖拽（`steps`/`holdMs`）和横向滚轮（`scrollAxis: 'horizontal'`），并在 `desktop_focus_window` / `desktop_mouse` / `desktop_keyboard` 提供可选 `verifyState` 窗口标题哈希（`titleSha256`）前后核验回执。
- **Workers Relay 自定义域名 `PUBLIC_ORIGIN` 校验转发（`agent-continue-relay`）**：支持 `normalizePublicOrigin()` 校验并透传 `x-forwarded-host` / `x-forwarded-proto: https`，适配自定义子域与外部 DNS 反代 CNAME。

以下核心机制延续自 **v5.12.2**（OAuth `offline_access`、RFC 6750/8414 加固、MCP `2026-07-28` 追踪、零 CF Tailscale Funnel 优先引导与独立 Firefox MV3 解压包）、**v5.12.1** 与 **v5.12.0**：

在 **v5.12.1** 中，守护桥控制台 `/ui` 新增只读认证接口 `GET /api/browser-fleet`（剥离本机磁盘路径）与 **9 浏览器多账号扩展矩阵** 面板，动态切换 5 分钟/12 次批量配对提示（明确其余浏览器无需再执行 `Win+R` 安装），并在 `/ui` 配置面板补齐可选多账号隧道别名（`dot-2`..`dot-9`）；同时 `desktop_browser_open` 扩展至全部 13 个 Chrome / Edge / Firefox 通道（仍保持总工具数 26 个）。

在 **v5.12.0** 奠基中，扩展端回环探测（`/ext/hello`、`/ext/status`、`/ext/logs`）统一切换为 `POST`（遇到 `404`/`405` 时单次回退 `GET`），解决了 Chromium MV3 在授予 `host_permissions` 后 `GET` 请求剥离 `Origin` 请求头的问题；守护桥侧同时提供严格受限的本机 `isPrivilegedExtensionGet` 兼容分支（`sec-fetch-site: none` + `sec-fetch-mode: cors`，仅限只读端点），让已上传的 `v5.11.1` 包也能平滑连通。同时将已配对扩展令牌上限扩至 **32**、支持 `/api/open-pairing` 与 `/ui` **1..16 个浏览器批量配对码**（`30..600s` TTL）、新增 `browser-fleet` 多通道发现与 `desktop-gui.lock` 原子桌面交互锁；并完整继承 **v5.11.1** 对 18 文件不可变发布目录的回滚校验与 `ssh-preflight.mjs` 独立打包、以及 **v5.11.0** 的全 26 工具统一 `taskId` 关联、4 MiB `.previous.jsonl` 审计轮转、原子 `create_only` 投递、三态连续性诊断与 `HOST_SUPPORT_MATRIX`（[`docs/FORGE-INTERFACE.md`](FORGE-INTERFACE.md)）。

### 前期基础（v5.10.0 引入并持续保留）

在跨小时的复杂工程任务中，仅有工具级权限放行（Layer-2）往往还不够——模型常会弹出多选决策卡片（如本地降级方案、继续调研、等待外部账户或捆绑上线确认），而此时调度器表面仍显示“运行中”。该阶段机制同步在 **v5.13.0** 延续：

1. **默认 Fail-Closed 的 Layer-3 自动解阻与恢复闭环（`config.js`、`content.js`、`adapter.js`、`background.js`）**：
   - `DEFAULT_DECISION_POLICY` 默认关闭全部自动能力（`enabled: false`、`releasePolicy: 'ask'`、`blockOtherAccountSubmit: true`）。
   - 严格先执行硬护栏：验证码/2FA（`captcha-required`）、OAuth/登录（`oauth-required`）、绑定义务/高危操作（`decision-blocked-safety`）、`releasePolicy: 'ask'` 下的捆绑上线选项（`blocked-release-bundled`）以及向他人已登录账号提交（`blocked-other-account`）均保持 **零点击**。
   - 命中唯一安全选项后仅执行**单次点击**（以无原文内容的 32 位 FNV-1a `decisionFingerprint` 去重，schema 7 导出绝不记录聊天原文或选项文本），随后经有界 `RECOVERY_VERIFY_ALARM` 闭环核验（`decision-detected -> policy-matched -> action-executed -> decision-dismissed / agent-resumed / progress-observed`，若仍未解除则进入 `action-executed-but-still-blocked` 并标红提醒人工介入，绝不重复点击）。
2. **调度器 / Agent 双态隔离控制台（`popup.html`、`popup.js`、`i18n-*.js`）**：
   - 弹出面板将 **Scheduler 状态**（运行中 / 已暂停 / 未开始）与 **Agent 运行状态**（`agentStatus`：`working`、`waiting-decision`、`verifying-recovery`、`still-blocked`、`waiting-auth` 等）彻底拆开，在等待人工决策或仍阻塞时展示实时等待计时与策略拦截原因，避免绿色调度器掩盖已停滞的对话。
3. **仅限纯传输失败的多跳 SSH 容错与 `taskId` 关联（`native/desktop-commander/windows-full-mcp.mjs`）**：
   - `ssh_exec` 与 `research_ssh` 支持最多 4 个经校验的备选跳板 `fallbackJumpHosts`（去重且自动跳过主 `jumpHost`）以及可选 `taskId`（`^[A-Za-z0-9._:-]{1,128}$`）。
   - **安全不变量**：仅当主路由返回纯 SSH 传输/连接失败（`res.exitCode === 255 || res.timedOut === true`）时才按剩余超时预算切换备用跳板；远端命令退出码 `1..254` **绝不重试**，确保远端变更不会执行两次；返回体附加 `routeUsed`、`attemptedRoutes`、`fallbackUsed` 与 `taskId`，并将脱敏后的 `taskId` 写入 `audit.jsonl`。

---

*延伸阅读：[架构总览可编辑图源 (Draw.io)](figures/agent-continue-architecture.drawio) · [传输与恢复可编辑图源 (Draw.io)](figures/agent-continue-transport-recovery.drawio) · [L1–L6 自检闭环图源 (Draw.io)](figures/agent-continue-l1-l6-selftest.drawio) · [多助手接入矩阵](ASSISTANTS.md) · [Windows 守护桥参考](../bridge/README.md) · [网页交互版博客](https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html)*
