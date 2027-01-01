<div align="center">



<picture>

  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg">

  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-light.svg">

  <img alt="Agent Continue — ChatGPT / Your Dot 后台定时续发与系统级 Windows + OpenSSH MCP 守护桥" src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/assets/hero-dark.svg" width="100%">

</picture>



<br/>



[![GitHub Release](https://img.shields.io/github/v/release/Spartina-Technology/agent-continue?style=flat-square&logo=github&color=002FA7)](https://github.com/Spartina-Technology/agent-continue/releases/latest)

[![Release version 6.8.7](https://img.shields.io/badge/Release_Version-v6.8.7-002FA7?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/manifest.json)

[![Extension CI](https://img.shields.io/github/actions/workflow/status/Spartina-Technology/agent-continue/test.yml?branch=main&style=flat-square&logo=githubactions&label=CI&color=0a0a0a)](https://github.com/Spartina-Technology/agent-continue/actions/workflows/test.yml)

[![Chrome_Edge_Firefox](https://img.shields.io/badge/浏览器-Chrome_%C2%B7_Edge_%C2%B7_Firefox-002FA7?style=flat-square&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga)

[![Channels](https://img.shields.io/badge/支持平台-ChatGPT_%C2%B7_Gemini_%C2%B7_Claude_%C2%B7_CLI-047857?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md)

[![MCP 2025-11-25](https://img.shields.io/badge/MCP-2025--11--25_Streamable_HTTP-0a0a0a?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md)

[![OpenAI 官方隧道](https://img.shields.io/badge/OpenAI_官方隧道-v0.0.22_官方托管-002FA7?style=flat-square)](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-525252?style=flat-square)](LICENSE)



<p>

  <a href="README.md">English</a> · <strong>简体中文</strong>

</p>



<p>

  <a href="https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga">Chrome 应用商店</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/releases/latest">版本下载</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/README.md">文档导航</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/TROUBLESHOOTING.md">L1–L6 故障排查</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md">多助手接入指南</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.zh-CN.md">工程技术长文</a> ·

  <a href="https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html">网页交互博客</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/skills/agent-continue-local-ops/SKILL.md">Agent Skill</a> ·

  <a href="CHANGELOG.md">更新日志</a> ·

  <a href="PRIVACY.md">隐私政策</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md">安全策略</a>

</p>



</div>



---



> [!NOTE]

> **v6.8.7 发布边界：** 源码树、`manifest.json`、包元数据与 v6 发布清单统一锁定为 `6.8.7`。Chrome 应用商店审核与浏览器已安装版本属于独立通道，可能滞后；动态 GitHub Release 徽章展示的是最新公开 Release。

>

> 在连接页选择“验证客户端读回”，在本机 Bridge 中确认一个受限目录。用目标客户端读取一次临时文件，将返回的标记交给本机核对。ChatGPT 与 Dot 分别验证。没有该入口时，先检查当前运行版本、授权状态和工作目录。[核对步骤与限制](https://github.com/Spartina-Technology/agent-continue/blob/de70374f89cab12c6014c33f793272cd78ce9f98/bridge/README.md#workspace-read-check)



<details>

<summary><strong>交给本地助手的只读检查</strong></summary>



```text

请仅检查已安装的 Agent Continue Windows Bridge，不安装、不改变暂停、配置、登录或网络状态。

1. 用已安装的启动器执行 status；如果没有启动器，报告版本未确认，不改用远程安装命令。

2. 分别核对当前运行包、选中包、登录自启动注册、工作区限制和官方隧道。不要输出密钥或私人路径。

3. 只报告实际可用工具范围。受限工作区不需要启用桌面权限。配置变化时停在核对账号这一步。

4. 本机在线或自检通过不代表客户端已读到文件。不要代替客户端读取测试标记，也不要重复提交未确认的请求。

```



</details>



---



<details>
<summary>服务器最后回了 400，为什么桥接程序却报 404？</summary>

一次工具调用收到 404。桥接程序重新建立会话，再试一次，服务器这次回了 400，注明“Session not found”。要找第二次失败的原因，应该在日志里查 **400**。v6.8.4 在两次会话都被拒绝后固定报告 404。当前源码改为报告最后一次响应，仍然只重试一次。

在仓库根目录用 Node 22.13+ 运行下面的测试。它在本地模拟上游，把 400 和 404 的四种先后组合都跑一遍，其中两种在 v6.8.4 会报错号码。

```sh
node --test --test-name-pattern="a second session rejection" bridge/upstream-mcp-federation.test.mjs
```

</details>

## v6.8.7 更新要点

- **修复 GitHub Release 误传 `install-bridge.ps1` 资产（`v6.8.3`–`v6.8.7`）：** 此前发布误将 `bridge/Install-WindowsBridge.ps1`（`100,805 B`，解压包内完整安装器）作为 `install-bridge.ps1` 发布，导致 Win+R 通过 `iex` 执行时因 `$MyInvocation.MyCommand.Path` 为空而触发 `ParameterBindingValidationException`；`v6.8.7` 恢复发布真正的纯 ASCII 引导脚本 `bridge/install-bridge.ps1`（`13,336 B`）。
- **`Install-WindowsBridge.ps1` 直连 `iex` 快速失败保护：** 当 `$MyInvocation.MyCommand.Path` 为空时直接抛出 `BRIDGE_DIRECT_IEX_UNSUPPORTED`，避免误导性参数绑定报错。
- **防错位发布门禁与 PS 5.1 回归测试（`scripts/check_version_parity.py`、`.github/workflows/release.yml`、`bridge/bridge.test.mjs`）：** 新增 `--check-dist` 与 CI `cmp -s` 字节一致性校验，并补充真实 PowerShell 5.1 `iex` 回归测试（保持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false`、`25` 个 `bridge/*.mjs` 文件与 `host_permissions` 严格为 `["https://chatgpt.com/*"]`）。

## v6.8.6 更新要点

- **无输入框 TDZ `ReferenceError` 修复（`adapter.js`）：** 将 `findApprovalPrompt`、`approvalCount`、`approvalWait`、`detectLang` 与 `tryBuildUnclickableRoutineFallback` 全部前置到 `pausedResult` 与 `if (!initial)` 之前，根治全自动标签页在无可见输入框时调用未初始化 `const` 引发的反复 `prewrite-exception` 重试，并恢复无输入框场景下的常规不可点击卡片兜底。
- **零 PII 写前异常遥测与 `incidentLogs` 脱敏（`adapter.js`、`background.js`、`activity-export.js`）：** 新增严格闭合集合的 `preWriteStage` 与错误类型白名单遥测（`prewrite-stage:*`、`prewrite-err:*`、`exceptionKind`、`summary.exceptionByKind`，绝不读取 `error.message`、`error.stack` 或页面原文），并将 `persistIncidentLogAndStatsBatch` 经由 `normalizeActivityLogEntry` 写入，杜绝原始诊断对象进入 `incidentLogs`；保持全部 7 项 `isZeroSideEffectPreWrite` 守卫及人工专属拦截 fail-closed。
- **`pingDialogObserver` 注入守卫与 `/ui` `#browserPolicyCard` 实时双语切换（`background.js`、`bridge/streamable-http-server.mjs`）：** 跳过已丢弃/冻结/非 `https://` 标签页的兜底注入；在 `/ui` 缓存 `lastBpPlan` 与结构化 `lastBpFeedback` 并本地化 `#bpLimitMbInput` 占位符，切换中英文时零额外 `/plan` 请求即可实时更新预览标题、数量徽章、警告与反馈。维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false`、`25` 个 `bridge/*.mjs` 文件、`host_permissions` 严格为 `["https://chatgpt.com/*"]` 与 `v6.8.5 → v6.8.6` 无缝自动更新。

## v6.8.5 更新要点

- **写前 `unknown` 风暴修复、深层 DOM 防爆栈与导出标记对齐（`adapter.js`、`background.js`、`activity-export.js`）：** `extractOptionText()` 改为迭代栈（免疫 5,000+ 层嵌套栈溢出）；在全部写操作/点击/派发与 `removeAttachments`、`beforeInput()` 入口前标记 `sideEffectOccurred = true`，仅在零副作用且 `attachmentsRemoved === 0` 时返回可重试的 `blocked/composer-unavailable/prewrite-exception`（1 分钟重试），任何副作用后的异常仍严格 fail-closed 为 `status: 'unknown'`；并在 `activity-export.js` 补齐 `prewrite-exception` 及 3 个 v6.8.4 遗漏标记。
- **`recoverAdmission` 空 URL 退避、内存告警持久化与租约镜像减负（`background.js`）：** 对 `neverEnteredPage && tab.url === ''` 跳过注定失败的 `executeScript` 探测并对连续错误执行 `2s → 15s` 退避；将 `lastMemWarnAt`/`lastReloadSkippedAt`（上限 `64`）持久化进 `acTelemetryState`，消除 SW 重启后的 `memory-threshold-warn` 刷屏；为 `sending` 期间仅续期 `runDeadline` 的租约写入增加 `skipLocalMirror: true`。
- **自动更新代际持久化、SSH 抖动去重与 `/ui` 浏览器资源治理卡片（`bridge/bridge-launcher.mjs`、`bridge/upstream-mcp-federation.mjs`、`bridge/streamable-http-server.mjs`）：** 启动及每轮前从 `auto-update-state.json` 播种 `currentGeneration`（根治重启后 `generation-stale`）；SSH 隧道新增 5 分钟滚动抖动去重（仅首次 `warn`，后续降为 `info` 并附 `4s/8s` 退避下限）；在 `/ui` 新增紧凑中英双语、严格显式确认（零 `innerHTML`、默认不勾选、暂停态仍允许回滚、380px 零溢出）的 **Browser Resource Governor** 卡片；同时实测确认全部 `110/110` 工具（`26` 原生 + `84` 联邦）在 `auto` 模式下均输出无恐吓标注（`destructiveHint: false, openWorldHint: false`）。维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false`、零新增 `bridge/*.mjs` 文件与 `v6.8.4 → v6.8.5` 无缝自动更新。

## v6.8.4 更新要点

- **Gemini 审批死锁与诊断标记修复（`adapter.js`、`background.js`）：** 在 `evidenceFlags` 白名单补齐 `'approval-unclickable-sent'` / `'approval-handback'` / `'approval-wait-unspecified'`；普通发送确认成功后清除遗留 `job.lastTakeoverToken`（防止后续常规不可点击卡片与旧接管令牌永久碰撞）；对 `isGemini || isClaude` 的 `recentAssistantTurns` 先按 `lastUserTurn` 过滤；同时严格保持人工专属拦截（`CAPTCHA`、`2FA`、密码、`OAuth`、支付、绑定同意、他账号）fail-closed。
- **MV3 冷启动 `keepWarm` 会话持久化与 Gemini 体验加固（`background.js`、`popup.js`、`adapter.js`）：** 将 `activeKeepWarmTabs` 持久化到 `chrome.storage.session`（带防竞态水合与删除墓碑），修复 SW 重启导致 `keepWarmReleased=0`；过滤零宽/双向/NBSP 字符归一化通用 Gemini 标题；并为 Gemini 回退 `insertText` 路径增加有界倍增块长（最高 `16000`）。
- **异步联邦 MCP 握手、SSH 脱敏 `stderr` 与严格 HTTP `400` 会话恢复（`bridge/one-click-engine.mjs`、`bridge/upstream-mcp-federation.mjs`）：** 以 `verifyMcpToolsHandshakeAsync` 保持 `stdin` 开启直至收到 `id=2`，消除 4 上游 SSH 联邦 `tools/list` 下的 `watchdog.heal_incomplete`（`failed=mcp`）；SSH 守护器改为采集并脱敏 `stderr`（`<= 256` UTF-8 字节）写入 `lastError`；并对携带 `Mcp-Session-Id` 的 `HTTP 400` 会话过期响应执行严格单次重连（非会话/无状态 400 继续 fail-closed）。维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false`、零新增 `bridge/*.mjs` 文件与 `v6.8.3 → v6.8.4` 无缝自动更新。
- **内置全自动启动与自愈 SSH 隧道守护器（v6.8.3，`bridge/upstream-mcp-federation.mjs`、`bridge/streamable-http-server.mjs`）：** 在本机 `upstream-mcps.json` 中可选配置 `sshTunnels` 后，Bridge 守护进程将自动隐藏拉起并维护 SSH 端口转发（强制仅绑定 `127.0.0.1`、严格参数校验、无需独立定时任务或手动脚本）；自动识别已监听端口（`external_listening`）避免冲突；掉线后按 `2 s → 60 s` 指数退避自动重连，端口恢复瞬间立即重置对应上游熔断器；并在 `/ui` 展示实时隧道状态徽章与一键 **重连 SSH 隧道并探测** 按钮（`POST /api/federation/tunnels/restart`），退出或热升级时干净回收子进程——维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false`、零新增 `bridge/*.mjs` 文件与 `v6.8.2 → v6.8.3` 无缝自动更新。
- **Gemini 探测式批量输入、会话标签消歧、联邦熔断退避与 Grok OAuth 就绪（v6.8.2，`adapter.js`、`popup.js`、`background.js`、`bridge/upstream-mcp-federation.mjs`、`bridge/oauth-server.mjs`）：** 为 Gemini Quill 编辑器开放现有 fail-closed `allowProbeFallback` `pre-html` 批量注入路径（保留首块同步 + 50 ms 异步 `DOMObserver` 校验，不匹配即自动回退 `insertText`），消除实机 `v6.8.2` Edge `159` 中 `batchSkipReason='not-dot'` 导致的逐行 IPC 延迟（此前 `8.8–13.5 s`、`chunks=80`）；在下拉框、绑定卡片标题与并行列表中将通用 `"Google Gemini"` 标题按路径明确显示为 `Gemini Agent`（`/agent`）、`Gemini Gem`（`/gem/<id>`）或 `Gemini Chat`（`/app/<id>`）；为上游 MCP 联邦熔断器增加有界指数退避（`30 s → 30 min`）并将连续半开失败告警从 `warn` 降级为 `info`（消除离线 SSH 隧道引发的每 15 分钟 `oauth:Google` 告警风暴）；并在 OAuth 2.1 回调白名单中加入 `.grok.com` / `.x.ai`，直接适配 xAI Grok Custom Remote MCP——维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false`、零新增安装期权限与 `v6.8.1 → v6.8.2` 无缝自动更新。
- **未打包扩展后台自动同步、实机 Gemini Agent（Vega）DOM 加固与 CI 回归修复（v6.8.1，`config.js`、`background.js`、`popup.*`、`adapter.js`、`editor-commit.js`、`bridge/Install-WindowsBridge.ps1`）：** 自动检测磁盘前端与内存中旧版 Service Worker 的版本不一致（`swVersion` 对比 `BUNDLE_VERSION`），如实展示徽标并在无发送任务时安全触发单次 `chrome.runtime.reload()`，彻底消除多浏览器未打包更新后的陈旧后台错配；针对真实 Google Gemini Agent（`vega-turn-list` `role="log" aria-live="polite"`、跨语言 `gem-icon-button.send-button` 发送按钮、存在 Grammarly 等第三方插件时的空输入框消歧、首次 `vega-monothread-onboarding` 明确提示）完成实机 DOM 加固；恢复 Dot `/dots/home` 切页 fail-closed 保护（`dot-adapter-tests.mjs` 129/129 全通过）并修复 `Get-NetTCPConnection` 管道过滤兼容性——保持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false` 与 `v6.8.0 → v6.8.1` 无缝自动更新。
- **Gemini Agent 与多站点能力对齐、一键手势授权、SPA 路由晋升与 `WkuPressureGuard` 兼容（v6.8.0，`config.js`、`task-pool.js`、`popup.*`、`adapter.js`、`editor-commit.js`、`content.js`、`dialog-classifier.js`、`background.js`、`bridge/continuity-diagnostics.mjs`、`bridge/streamable-http-server.mjs`、`bridge/Install-WindowsBridge.ps1`）：** 完整识别 Google Gemini Agent（`/agent` 与 `/u/<idx>/agent`）、Gemini Gems（`/gem/<id>`）及 Claude / ChatGPT `/project/...` 项目会话；在点击绑定、检查、恢复或添加并行标签页的手势内一键请求可选 Gemini / Claude 站点权限；将全自动审批、结构化决策卡解阻、MCP `Run tool`/`Approve` 确认卡与三要素结构化 Feed 回执兜底扩展至 Gemini 与 Claude；原子跟踪发送中与空闲期的同标签 Gemini 工作区到会话 SPA 晋升（`/agent -> /agent/<id>`、`/gem/<g> -> /gem/<g>/<c>`）；浏览器资源治理器自动识别 `WkuPressureGuard` 并无损保留 5/5 Edge 900 秒休眠配置（`wku_pressure_guard_preserved`），同时补齐审计缓存 `ctimeMs` 与安装器 `BRIDGE_UPGRADE_RUNTIME_CHANGED` 脱敏诊断——维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false`、零新增安装期权限与 `v6.7.0 → v6.8.0` 无缝自动更新。
- **跨浏览器统一资源协调器、压力感知 DOM 限流、安全重载与安装预检加固（v6.7.0，`bridge/continuity-diagnostics.mjs`、`bridge/streamable-http-server.mjs`、`bridge/Install-WindowsBridge.ps1`、`config.js`、`content.js`、`background.js`、`telemetry-store.js`、`popup.*`）：** 新增 `nextHostPressureLevel()`（`normal` / `constrained` / `severe` 滞回分级）、`createResourceCoordinator()`、鉴权 `/ext/status` 压力与调度计数（零原始 OS 字节）及绑定来源的 `POST /ext/resource-lease`（`critical` 始终放行，`recovery`/`heavy` 错峰避让）。主机内存紧张时后台隐藏页跳过次要 DOM 统计；新增可选 `maxDomNodesReload`、一键 `#safeReloadTabBtn`（`SAFE_RELOAD_TAB`）fail-closed 预检及主机压力徽章。新增无死锁遥测清理屏障，将磁盘 `audit.jsonl` 合并进 `/api/logs`（按 `at` 去重，上限 300），在 `browser-policy plan/apply` 强制返回 `403 workspace_read_only`，统一 `popup.js` `numbered_list_subkey` 差异展示，并加固 `Install-WindowsBridge.ps1`（保留 `bridge-config.json` 配置、识别 HTTP `423` `BRIDGE_UPGRADE_PAUSED`、空值安全 Node 路径校验与 5s 超时）——维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false` 与 `v6.6.1 → v6.7.0` 无缝自动更新。
- **无人值守引导、安装开关、Process Lasso 别名与 Keep-Warm 计数对称（v6.6.1，`connect.*`、`bridge/Install-WindowsBridge.ps1`、`bridge/install-bridge.ps1`、`bridge/continuity-diagnostics.mjs`、`bridge/windows-bridge-cli.mjs`、`background.js`）：** 连接向导新增默认不勾选的 `unattended` 3 GB 浏览器限额选项（保留 AI 站点免休眠白名单 `chatgpt.com`/`gemini.google.com`/`claude.ai`）、独立预览 → 应用 → 2 步内联回滚及状态重试恢复，修复英文 `Bridge vnull` 显示；安装脚本新增可选开关 `-ApplyBrowserLimits`（默认关闭，只读与引导模式强制跳过）；补全 Process Lasso `SmartTrim*` 键名别名解析并结合 `BoostForegroundProcess=0` 判定；CLI `browser-policy apply --confirm` 接入 fail-closed `423` 急停守卫；补齐 `keepWarmAcquired`/`keepWarmReleased` 对称计数并修复 `telemetryDirtySeq`/跨 epoch 尾部刷新竞态——维持 `TOOLS.length === 26`、`requiresInstallerUpgrade: false` 与 `v6.6.0 → v6.6.1` 无缝自动更新。
- **可选浏览器资源治理器（v6.6.0，`bridge/continuity-diagnostics.mjs`、日志页 UI、CLI、MCP）：** 只读检测已安装的 Chrome/Edge/Firefox 通道、`HKCU` 策略限额（`TotalMemoryLimitMb`、休眠/省内存、编号 `REG_SZ` 列表子键）以及 Process Lasso UTF-16LE `prolasso.ini` / Energy Star X 冲突（`SmartTrim`、`0x100` 实时优先级、双优化器冲突），绝不静默修改注册表或第三方工具。应用 `balanced`（4 GB）、`strict`（2 GB）或 `unattended`（3 GB）预设须先预览差异（CSPRNG `planToken`）并显式确认（`confirm: true`），自动保留最多 10 份受篡改保护的快照支持一键回滚（暂停状态下仍可回滚），并通过只读 `windows_status({ includeBrowserPolicies: true })` 暴露摘要（维持 26 工具与 `v6.5.0 → v6.6.0` 无缝自动更新）。
- **同浏览器多标签并行调度（`task-pool.js`、`background.js`、`popup.*`）**：在同一浏览器配置文件中同时绑定最多 **8 个对话标签页**（ChatGPT、OpenAI Your Dot、Gemini、Claude），并发执行上限 `MAX_CONCURRENT_DISPATCH = 3`，同源间隔 `1.2s`，支持单标签暂停/继续/移除、全部暂停/全部继续、双层意图隔离与单路复用 `chrome.alarms` 唤醒。
- **修复 `auto-allow-off` 启动误报与 60 秒空等**：已开启自动允许或全自动接管时，启动预检不再错误写入 `auto-allow-off` 日志；开启立即发送且非交回控制权阻断时直接移交完整安全守卫回合处理，不再白等 60 秒。
- **Google Gemini 自定义 MCP 审批真实说明**：在 [多助手指南](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md)、`connect.html` 与 `connect.js` 中补全官方行为说明（网页端 `Always allow` 持久化已知重置问题、Enterprise/Cloud Console `readOnlyHint: true` 与管理员写操作授权、Gemini CLI 本地策略引擎）。
- **版本更新说明与完全免费自愿支持**：真实版本升级时打开符合 Chrome 应用商店规范的内置 `whats-new.html` 页面，展示更新摘要、`打开 GitHub 主页` 按钮与自愿支持入口（永久免费、MIT 开源、零功能限制、无强行跳转外链）。赞助配置见 [FUNDING.yml](https://github.com/Spartina-Technology/agent-continue/blob/main/.github/FUNDING.yml)（未填写实名链接前不展示虚假捐赠按钮），也可浏览官方零售商店 [Spartina Studio（官方商店）](https://studio.spartina.tech)（手机壳与壁纸零售，非捐赠入口）。

### v6.2.0 历史要点

| 模块 | 本次发布行为 |
| --- | --- |
| **后台不抢鼠标 CUA v2** | 新增按 `snapshotId` 索引的有界 LRU 快照缓存与 `elementToken`（`s<ver>:e<idx>`）、`format: "axtree"` 与树差异对比、`deliveryMode` 后台优先 `PostMessageW` 投递（点击/滚动/单键字符不抢焦点与鼠标；`background` 模式下 `hotkey`/`drag` 失败关闭）、Windows 11 AppX/AUMID 启动及只读 `cua-driver` 探测（保持 `TOOLS.length === 26`）。 |
| **Bridge + 扩展统一 24h 自动更新** | Bridge 自动更新**默认开启**（就绪后 5 分钟首次检查，之后每 24 小时检查）；`AC_BRIDGE_AUTO_UPDATE=0` 为启动主动关闭开关（opt-out）。复用同一次 GitHub Release 请求为浏览器扩展 `ac-ext-update-check` 闹钟提供 `POST /ext/update-status`，支持经本地 CLI 登记目录后的受保护未打包更新（`node bridge/windows-bridge-cli.mjs extension-dir --set <dir>` / `POST /api/extension-dir` + `POST /ext/extension-update/apply`，单次 Reload 完成；商店版由 Chrome 应用商店原生更新）。 |
| **OpenAI 授权引导与诚实边界** | 新增安装前授权摘要与 ChatGPT 一次性设置引导：**Settings → Plugins / Connectors → Permissions → Allow all actions**（全局 + 单连接器），并诚实说明为何显式只读 `annotations` 优于省略注解，以及本地凭据/急停/验证护栏依然保留。 |
| **Node.js `>= 22.13.0` fail-closed 校验** | 修复 `detectEnvironment()` 遗留的 `>= 20` 检查，引入严格 fail-closed semver 校验，并缓存汇报 `tunnel-client` 版本漂移（`officialProfile.tunnelClient`）。 |
| **沿用 v6.1.0 核心底座** | 引导安装器拉取最新正式 Release、持久化监督器与不可变暂存/回滚、多可见输入框确定性选择、队列循环已派发未知不重放推进，以及 Dot / ChatGPT 决策卡从上到下视觉首项选择。 |

---

## 五个对话同时到期，哪些会先运行？

在源码根目录用 Node.js 22.13 或更新版本运行下面的命令。这个例子按原测试里的时间安排任务，无需登录聊天账号。

```sh
node --test tests/task-pool-tests.mjs
```

第一批选中 ChatGPT A、Gemini 和 Claude。即使拿到了名额，任务也可能因为[还在静默时段](https://github.com/Spartina-Technology/agent-continue/blob/main/background.js#L6391-L6405)而延后。要判断能否重发，先看原对话里有没有这条消息。

下图复现[调度器单元测试](https://github.com/Spartina-Technology/agent-continue/blob/main/tests/task-pool-tests.mjs)的一组输入。三个并发位置都空着，各站点近期也没有调度记录。第一个 ChatGPT 对话、Gemini 和 Claude 进入首批。第二个 ChatGPT 对话和 Your Dot 同属 `chatgpt.com`，需要等待。距上一次同源调度至少 1.2 秒且有空位时，调度器才能再选一个。浏览器休眠可能延长等待时间。

![首批选中 ChatGPT A、Gemini 和 Claude，同源的 ChatGPT B 和 Your Dot 等待](https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/figures/agent-continue-scheduler.svg)

被选中只代表开始尝试。请在对应对话中核对消息。需要本机工具时，再单独[验证客户端能否读取工作区](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md#workspace-read-check)。

[可编辑图源](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-scheduler.drawio) · [调度代码](https://github.com/Spartina-Technology/agent-continue/blob/main/task-pool.js) · v5.5.0 历史截图 [扩展](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/assets/preview-extension.png) / [Windows Bridge](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/assets/preview-bridge-ui.png)

---



## 双产品系统架构



<p align="center">

  <img src="https://raw.githubusercontent.com/Spartina-Technology/agent-continue/main/docs/figures/agent-continue-architecture.svg" alt="Agent Continue v6.8.7 — 全链路系统架构与统一安全决策树" width="100%"/>

</p>



<p align="center">

  <strong>深度技术解析与可编辑图源：</strong>

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.zh-CN.md">多标签调度与架构演进</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md">English Blog</a> ·

  <a href="https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html">网页交互版</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-architecture.drawio">架构 Draw.io XML</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.svg">双传输与 120s 冷却恢复图</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-l1-l6-selftest.svg">L1–L6 自检闭环图</a> ·

  <a href="https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.drawio">恢复 Draw.io XML</a>

</p>



> [!NOTE]

> **一分钟快速理解系统分工：**

> **Product A（浏览器扩展）**负责在后台标签页里安全续发提示词与导入文档，不抢窗口焦点；**Product B（独立 Windows 守护桥）**在用户明确授权后把本机与 `~/.ssh/config` 算力节点暴露为受控 **MCP（Model Context Protocol）** 工具服务，并提供物理急停开关。两者可独立使用，也可经本机 `127.0.0.1:39140..39150` 自动协同。



### 官方协议与轻量资产边界



Agent Continue 坚持基于**官方标准协议与轻量开源资产**构建——不打包私有黑盒隧道二进制，不强迫管理员提权：

- **浏览器扩展端（Product A）：** 纯净 Manifest V3（`--cws-pure` 零 `nativeMessaging`、`script-src 'self'` 严格 CSP、默认仅申请 `chatgpt.com/*`，按需点击授权 `127.0.0.1:39140..39150` 与 Gemini/Claude 调度权限），原生支持 **Chrome / Edge / Firefox (140.0+)**。

- **官方协议传输层（Product B）：** ChatGPT / Your Dot 复用 SHA-256 校验的官方 `openai/tunnel-client v0.0.22`；Gemini、Claude 与 CLI/IDE 助手基于标准 **MCP `2025-11-25` Streamable HTTP + OAuth 2.1 PKCE (`S256`)**，支持永久地址 `cloudflare-worker`、Named Tunnel、Tailscale Funnel 与本地回环直连。



### 六层可验证架构（`L1–L6`）



| 层级 | 边界 | 验证方式与运行承诺 |

| :---: | :--- | :--- |

| **`L1`** | **浏览器扩展权限与页面注入** | 检查本机回环宿主权限、浏览器配对令牌、双态展示（调度器与 Agent 状态）及 Layer-3 自动解阻（`decisionPolicy`）决策卡片识别就绪状态。 |

| **`L2`** | **Windows 监督器与看门狗** | 验证安装器启动的启动器监督器、其固定版本 Bridge 子进程、`bridge-port.json`（`127.0.0.1:39140..39150`）与活动 PID。运行身份分别报告 `supervisorPid` 与子进程 `pid`。 |

| **`L3`** | **双传输隧道与公网中继** | 强制确认 `tunnelHealth.ready` 或 `publicEndpoint` 真正运行后再展示绿灯；识别 `198.18.0.0/15` TUN Fake-IP 与 `429`/`1033` 异常。 |

| **`L4`** | **配对密钥、DPAPI 与 OAuth 2.1** | 实时汇报已配对浏览器数、DPAPI Key 状态、OAuth DCR 已连接客户端数（`<= 64` 上限及限流）与 PIN 锁状态。 |

| **`L5`** | **26 工具执行（18 核心 + 8 CU）** | 点击 `POST /ext/self-test` 在 5 秒内实测 `initialize` -> `echo` 随机数 + `windows_status`、未授权 `401` 与无效会话 `404`。 |

| **`L6`** | **物理急停（`423`）与审计闭环** | 托盘 / `/ui` Pause 返回 HTTP `423` 与 `bridge_paused`；Revoke All 是独立的令牌吊销操作。两者都会向 `bridge-events.jsonl` 写入脱敏安全事件；工具调用另记入 `audit.jsonl`。 |



### 版本能力对比



| 核心能力 | Product A · 商店纯净版 | Product B · 独立 Windows 守护桥 | GitHub 完整扩展版 |

| --- | :---: | :---: | :---: |

| **交付产物** | `agent-continue-6.8.7-cws-store.zip` / `agent-continue-6.8.7-firefox.zip` | `agent-continue-windows-bridge.zip` / `install-bridge.ps1` | `agent-continue-6.8.7.zip` |

| **ChatGPT / Your Dot / 按需 Gemini & Claude 定时续发** | ✅ | — *(系统后台服务)* | ✅ |

| **本地 PDF / DOCX / Markdown / HTML 导入** | ✅ | — | ✅ |

| **`nativeMessaging` 权限** | ❌ 无 *(商店纯净合规)* | ❌ 无 *(不依赖浏览器)* | 可选 |

| **默认 OpenAI 官方托管隧道（`v0.0.22`）** | — | ✅ 自动下载校验与看门狗守护 | ✅ 支持 |

| **Bridge 自动更新与回滚** | — | ✅ v6 监督器安装 | 配合守护桥 |

| **六层健康矩阵 + 有界 `/ext/self-test` 自检** | — | ✅ 拒绝断线假绿显示 | ✅ 集成在 `connect.html` |

| **电脑重启不开 Chrome 仍自动恢复连接** | — | ✅ Windows 计划任务常驻 | 配合守护桥 / 登录恢复 |

| **Gemini / Claude / 无组织个人 ChatGPT（OAuth 2.1）** | — | ✅ Workers / Named / Tailscale | — |

| **物理急停开关（Kill Switch）与脱敏审计** | — | ✅ 系统托盘 + `/ui` | 配合守护桥 |



---



## 快速上手



### 在浏览器扩展内 3 步直连本机（推荐全新 Windows 电脑）



打开 Chrome / Edge 中的 **Agent Continue**（首次安装会自动弹出完整页面 [`connect.html`](https://github.com/Spartina-Technology/agent-continue/blob/main/connect.html)；或点击插件顶部**「连接这台电脑」**）：



1. **先检测本机 Bridge**。全新安装时，展开「首次安装」，复制安装命令并按提示允许扩展访问本机 Bridge。引导安装使用 GitHub 最新正式 Bridge Release，不再固定到可能尚不存在的 Bridge 标签。按 <kbd>Win</kbd>+<kbd>R</kbd> 运行命令，填写本机固定磁盘上一个已有空目录的完整路径，留空取消。

2. **核对目录和通道**。引导安装只向客户端暴露所选目录的 `read_file`。旧版或手动完整权限配置可能允许写入、Shell、SSH 或桌面操作，先查看实际权限，再配置获准使用的隧道。账户有变更时，先在本机 Bridge 核对。

3. **在对应客户端验证**。在目标工作区接入后，分别用 ChatGPT 和 Dot 读取新的测试文件，与本机回执逐一核对。隧道已就绪不能替代这一步。[其他客户端](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md)。



### 1. 安装定时续发扩展（Chrome / Edge / Firefox）

- 直接前往 **[Chrome 应用商店](https://chromewebstore.google.com/detail/agent-continue-background/jgjoeiidbnpmgbbhhmphicehbcdgbhga)** 一键安装，或在 **[GitHub Releases](https://github.com/Spartina-Technology/agent-continue/releases/latest)** 核对已发布的版本。发布产物包括 `agent-continue-6.8.7.zip`、`agent-continue-6.8.7-firefox.zip`（Firefox 140.0+，见 [`LOAD-UNPACKED.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/LOAD-UNPACKED.md)），以及 Windows 守护桥文件（`agent-continue-windows-bridge.zip`、`install-bridge.ps1`、`SHA256SUMS`）；安装前需核对版本一致。

- 打开任意 `chatgpt.com` 对话或 Your Dot 标签页（或绑定 Google Gemini `/app/<id>`、`/agent`、`/gem/<id>` 及 Claude `/chat/<id>` / `/project/<id>/chat/<id>` 标签页并在点击手势内一键授权），输入提示词或导入本地文档，绑定目标即可后台运行；随时按 <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Y</kbd> 暂停。



### 2. 全新 Windows 电脑免 Git 一行直装（默认 OpenAI 官方托管）



在**任意一台全新 Windows 10/11 电脑**（无需预装 Git、无需预装 Node.js、无需手动下载 `tunnel-client`、无需手写 YAML），打开 PowerShell 粘贴运行这一行命令即可全自动安装并弹出控制台：



```powershell

irm https://github.com/Spartina-Technology/agent-continue/releases/latest/download/install-bridge.ps1 | iex

```



*（更喜欢图形化压缩包？前往 [GitHub Releases](https://github.com/Spartina-Technology/agent-continue/releases/latest) 下载 `agent-continue-windows-bridge.zip`，解压后直接双击 `Install-AgentContinue-Bridge.cmd`；若已克隆仓库，直接运行 `powershell -ExecutionPolicy Bypass -File .\bridge\Install-WindowsBridge.ps1`。）*



安装过程自动完成以下配置：

1. 自动检查本机 Node.js（`>= 22.13.0`，缺失时自动下载便携 LTS ZIP 或通过 `winget` 安装）、PowerShell 与 OpenSSH（`ssh.exe`）。`-Mode tailscale` / `-Mode cloudflare` 还有额外前置条件，见下方场景表。

2. 自动下载并通过 **SHA-256 校验**固定版本官方 `openai/tunnel-client v0.0.22` 至 `%LOCALAPPDATA%\AgentContinueBridge\bin\tunnel-client.exe`。

3. 准备官方 OpenAI 配置；你在控制台填入 API Key 后，可配置完整 **26 工具 Windows + OpenSSH + Computer Use MCP** 并开启 `mcp.stdio_send_initialized_notification: true`。

4. 安装受信任的启动器组件，并注册 **`AgentContinue Bridge Daemon`** Windows 计划任务（`AtLogOn` + 管理员模式附带 `AtStartup` + 失败重启，无需 `.vbs` 包装脚本），以 `bridge-launcher.mjs start --supervisor` 启动；监督器持有固定版本的 Bridge 子进程，系统托盘急停图标继续可用。

5. 自动执行集成版官方 **`tunnel-client doctor --json`** 与按权限范围进行的本地 MCP 校验。托管 26 工具握手需要先完成 API Key 配置并获得客户端授权。

6. 打开本机统一控制台 `http://127.0.0.1:39140/ui`（`39140..39150` 自动顺延并由 `bridge-port.json` 记录）—— 全新电脑只需填入 **OpenAI API Key**，点击**「自动配置与自愈」**即可完成配置。



> [!IMPORTANT]

> **没有 `sk-admin-...` 组织 Admin Key、不想用 Cloudflare，或需要同时接入多个 ChatGPT + Gemini + Claude？** 按场景选择最短路径。引导只读安装仅暴露 `read_file`；完整 26 工具需要手动完整权限安装并明确授权：

>

> | 新用户场景 | 推荐传输通道 | 需要 Cloudflare 账号？ | 需要 OpenAI Key？ | 重启后地址是否固定？ |

> | :--- | :--- | :---: | :---: | :---: |

> | **单主力 ChatGPT / Dot + 拥有 `sk-admin-...`** | **原生 Windows OpenAI 官方隧道** *(默认)* | ❌ 零 CF | 需 `sk-admin-...` | ✅ 固定、重启自动恢复 |

> | **多账号 ChatGPT（`Server URL + OAuth`）/ Gemini / Claude** | **[Tailscale Funnel](https://tailscale.com/download/windows)** *（需先安装、登录并启用 Funnel）* | ❌ 零 CF | ❌ 免 API Key | ✅ 永久 `https://<机器名>.ts.net/mcp` |

> | **首次 1 分钟零账号快速体验** | **Cloudflare Quick Tunnel** *（需先安装 `cloudflared`，或改用 `/ui` Public HTTPS 端点）* | ❌ 免账号 | ❌ 免 API Key | 临时地址（重启会变） |

> | **自托管云端边缘中转（`workers.dev`）** | **[30 秒一键部署 Cloudflare Workers](https://deploy.workers.cloudflare.com/?url=https://github.com/Spartina-Technology/agent-continue-relay)** | 免费 `$0` 额度 | ❌ 免 API Key | ✅ 永久固定（原生兼容 MCP `2026-07-28`） |

>

> 安装时也可直接加 `-Mode tailscale` 或 `-Mode cloudflare`。Tailscale 需预先安装、登录并启用 Funnel；Cloudflare 模式要求已安装 `cloudflared`，且 Bridge 能够发现它。详见 [`bridge/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md) 与 [`docs/ASSISTANTS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md)。



---



## Bridge 自动更新与回滚



Windows Bridge 运行受监督的自动更新运行时，且**默认开启**（子进程就绪后 5 分钟首次检查，此后每 24 小时检查），并与浏览器扩展协同提供**统一的 24 小时扩展 + Bridge 自动更新能力**，同时保持 `--cws-pure` 零 GitHub 宿主权限不变。



> [!IMPORTANT]

> **已有 5.x 安装需要先手动升级一次。** 请显式运行 v6 安装器以安装受信任的启动器组件与监督器。自动更新无法为旧安装引导这些组件，也不会替换 `launcher/` 下的文件。刷新 ChatGPT 账户中缓存的插件/工具元数据仍需在 ChatGPT 中单独执行 **Plugins → 刷新**。



| 组件 / 渠道 | 更新机制与周期 | 信任与安全边界 |

| --- | --- | --- |

| **Windows Bridge（监督器安装）** | **默认开启：** 子进程就绪后 5 分钟首次检查，之后每 24 小时检查。 | 校验精确 Bridge ZIP 与 `SHA256SUMS`，不可变暂存，仅在空闲时热切换并支持回滚。启动前设置 `AC_BRIDGE_AUTO_UPDATE=0` 为**主动关闭（opt-out）**开关，或使用 `auto-update-control.json` 运行时关闭。 |

| **浏览器扩展 — Chrome 应用商店版** | **Chrome 应用商店原生自动更新**（`manifest.json` 含 `update_url`）；已配对扩展同时在启动时及每 24 小时通过 `POST /ext/update-status` 查询状态。 | 商店安装由 Chrome 应用商店原生更新；扩展会自动屏蔽解包版“应用并重载”磁盘写入。 |

| **浏览器扩展 — 解包加载（Unpacked）** | 启动时 + 每 24 小时经由 Bridge 查询 `POST /ext/update-status`，并支持单次重载更新（`POST /ext/extension-update/apply`）。 | 本机操作者需先通过 `POST /api/extension-dir` 显式登记解包目录（保存在受保护的 `extension-update-target.json` 中，绝不接受 `/ext/*` 传入路径）。校验 GitHub Release 扩展 ZIP + `SHA256SUMS`，强制严格升级（`targetVersion > installedVersion`）与浏览器风味/清单 `key` 一致（保留扩展 ID 与配对状态），备份回滚并在有消息正在发送时延后重载。 |

| **`openai/tunnel-client`** | 上游 `openai/tunnel-client` **有意不内置自更新**。 | Bridge 缓存并在 `/api/status` 与 `/ext/update-status` 中上报 `tunnelClient` 版本漂移（`installed`、`version`、`pinnedVersion`、`outdated`），且不阻塞状态轮询。 |



| 阶段 | 受信任路径 | 失败行为 |

| --- | --- | --- |

| 观察 | 扩展 → 回环配对/状态（`GET`/`POST /ext/update-status`）→ Bridge / Launcher Supervisor | `/ext/*` 不泄露本机原始目录路径；扩展不能直接访问 Release 文件 |

| 运行 | Supervisor → IPC + 固定 Release → Bridge 子进程 → 官方隧道/MCP | 首次就绪后，子进程异常退出会重启同一固定 Release；首次启动失败则退出并交给计划任务恢复 |

| 检查 | Supervisor → 最新正式 GitHub Release → Bridge ZIP + `SHA256SUMS`（同步写入 `extension-update-state.json`） | 无效、歧义或不受支持的 Release 会被拒绝 |

| 激活 | 校验和 + ZIP + 清单验证 → 不可变暂存 → 空闲交接 | 忙碌时延迟激活并重试，不重复下载 |

| 恢复 | 提交前失败 → 恢复之前的指针对 → 重启上一个 Release | 提交后失败会明确报告，不进行不安全的自动回滚 |



### 更新循环



- **检查节奏：** 受监督的子进程报告就绪后 5 分钟执行首次检查；后续检查在本轮周期完成后 24 小时进行。失败或已暂存但忙碌时每小时重试；有效的暂存 Release 会直接复用，不重复下载。

- **Release 选择：** 仅使用 `Spartina-Technology/agent-continue` 的最新正式 GitHub Release。它必须不是草稿、不是预发布，且标签严格为 `vX.Y.Z`；v6 不会回退到旧 Release、降级或重复应用同一版本。

- **产物校验：** 更新器只下载 `agent-continue-windows-bridge.zip` 与 `SHA256SUMS`。它要求 ZIP 校验项唯一，校验 SHA-256，拒绝不安全的 ZIP 条目，仅提取运行时白名单文件，并在不可变 `releases/` 树中暂存。激活前，清单哈希与 Bridge/MCP/清单版本标签必须一致。**不会执行任何远程脚本。**

- **升级策略：** 同主版本自动更新。跨主版本更新要求候选清单设置 `autoUpdateAllowMajor: true` 且状态架构受支持。标记 `requiresInstallerUpgrade: true` 的 Release 可以暂存，但不会自动激活；需显式重新运行安装器。

- **真实性边界：** SHA-256 提供完整性校验，不是数字签名。v6 以 GitHub Release 写入权限、HTTPS 及固定的仓库、资产和主机白名单作为真实性信任根。



### 空闲 OpenAI 交接与回滚



- **空闲门控：** 只要状态报告存在任意 `upgradeBlockers`，或处于暂停、配置档保持/锁定、活动请求、子进程、会话、安装或配置流程、自检或客户端读回期间，都不会切换版本。旧 Release 退出前，子进程侧的原子空闲检查仍是最终授权。

- **候选隔离：** 候选进程启动时关闭 MCP/公网接入。OpenAI 模式下会在隔离状态下准备精确的官方隧道与配置档；只有通过经过身份验证的就绪检查并提交后，才开放接入。

- **状态保留：** 事务只变更 Release 指针与 Bridge 子进程，保留 `bridge-config.json`、令牌、PIN、工作区根目录与只读授权、隧道配置档与身份、审计日志及其他所有非 Release 状态。

- **回滚：** 候选启动、身份或提交前隧道校验失败时，会恢复之前的指针对，并在同一端口重启上一个 Release。持久化事务日志 `upgrade-transaction.json` 会在任何子进程启动前恢复被中断的事务。提交后的失败会明确报告，但不会自动回滚，因为外部请求可能已经被接收。



### 运行时关闭开关（opt-out）与诊断



- **默认开启与启动前关闭（opt-out）：** Bridge 自动更新**默认开启**（子进程就绪后 5 分钟首次检查，此后每 24 小时检查）。仅当你希望禁用自动更新时，在启动监督器前设置 `AC_BRIDGE_AUTO_UPDATE=0` 作为**主动关闭（opt-out）**开关。

- **运行时关闭：** 在 Bridge 数据目录写入 `auto-update-control.json`。`generation` 是非负修订号；当前运行时只校验格式，不拒绝较低值，因此不要把它当作旧写入防护。



```json

{

  "schemaVersion": 1,

  "disabled": true,

  "generation": 1

}

```



监督器会在周期开始以及指针发布/提交边界重新读取该文件。提交前关闭会隔离候选进程、恢复两个 Release 指针并重启上一个 Release；提交后关闭不会回滚已经完成的更新。



- **诊断：** `auto-update-state.json` 保存脱敏且不含内容的更新状态。`auto-update-events.jsonl` 为仅追加日志，记录固定的事件/错误码。Bridge `/api/status` 与 CLI status 会暴露脱敏后的 `autoUpdate` 摘要。



### 受信任启动器边界



常驻监督器只导入 `launcher/` 下安装的受信任组件：`bridge-launcher.mjs`、`auto-update.mjs`、`release-manager.mjs`、`bridge-events.mjs` 与 `mcp-security.mjs`。自动更新绝不会替换这些文件；只有显式运行安装器才会更新它们。因此，已有 5.x 安装必须先手动升级一次，才能使用 v6 监督器与更新器。



---



## 内置 26 工具清单（`18 核心 + 8 可切换桌面 Computer Use`）



| 分类 | 归属 | 精确工具清单 | 核心能力 |

| --- | :---: | --- | --- |

| **PowerShell 与状态** | 核心 (3) | `echo`、`windows_status`、`windows_powershell` | UTF-8 多行安全 PowerShell 执行（最长 3600 秒超时），原生当前用户环境。 |

| **持久化交互进程** | 核心 (5) | `start_process`、`interact_with_process`、`read_process_output`、`list_processes`、`kill_process` | 支持长时编译、科研训练、交互式终端跨轮次保活。 |

| **全盘文件操作** | 核心 (8) | `read_file`、`write_file`、`edit_file`、`create_directory`、`list_directory`、`move_file`、`stat_file`、`search_files` | 跨盘符精准读写编辑，内置敏感凭证路径护栏与可选工作区白名单。 |

| **OpenSSH 跳板机** | 核心 (2) | `ssh_exec`、`research_ssh` | 以本地 Windows 为跳板通过 `~/.ssh/config` 操控远程 Linux/GPU 节点；支持 `fallbackJumpHosts` 仅在纯传输失败（`255` 或超时）时自动切换跳板重试（绝不重放 `1..254`），并记录脱敏 `taskId` 审计关联。 |

| **桌面 Computer Use** | **可切换 (8)** | `desktop_screenshot`、`desktop_list_windows`、`desktop_focus_window`、`desktop_ui_tree`、`desktop_mouse`、`desktop_keyboard`、`desktop_clipboard`、`desktop_browser_open` | 后台优先 CUA v2（`deliveryMode: 'background' \| 'auto' \| 'foreground'`、稳定控件令牌 `elementToken` `s<ver>:e<idx>`、`axtree` 与 `diffFromSnapshot`/`includeDiff` 增量差异、`includeScreenshot: false` 默认值、AppX AUMID `launchApp`/`aumid`、UIA 密码脱敏及已登录本地浏览器打开）。可在 `connect.html`、`/ui` 与 `bridge-policy.json` 实时开关。 |



### Windows 后台优先 CUA v2（向 26 工具清单纯增量扩展）



- **稳定 `elementToken`、紧凑 `axtree` 与增量差异（`desktop_ui_tree`）：** 支持 `format: 'tree' | 'skyshot' | 'axtree'`，内置有界 LRU 快照缓存，在三种格式下均签发稳定控件令牌 `elementToken`（`s<ver>:e<idx>`）并对密码框值严格脱敏（`[REDACTED_PASSWORD]`）。传入 `diffFromSnapshot` 或 `includeDiff: true` 仅返回同一窗口的新增/移除/变化控件。`includeScreenshot` 在 `desktop_ui_tree`、`desktop_mouse`、`desktop_keyboard` 与 `desktop_focus_window` 中默认为 `false`（按需最佳努力附带截图；注意 `CopyFromScreen` 仅截取可见屏幕像素，不读取被遮挡窗口的离屏缓冲）。

- **后台优先输入派发（`desktop_mouse`、`desktop_mouse.batch`、`desktop_keyboard`）：** 支持 `deliveryMode: 'background' | 'auto' | 'foreground'`、顶层 `hwnd` 与 `target.elementToken`（过期或窗口不匹配的令牌会以 `uia_token_stale` 失败关闭）。在 `'background'` 模式下**严禁调用 `SendInput` 与 `SetForegroundWindow`**：符合条件的点击/赋值优先走 UIA 语义模式，否则定位最深子窗口并通过 `PostMessageW` 投递。**诚实边界说明：** Win32 `PostMessageW` 返回 `deliveryCertainty: "queued_post_message"`（仅代表消息已入队，不保证目标程序消费），且 `hotkey`（含 `desktop_keyboard` 与批处理步骤）及 `drag`（`desktop_mouse`）在 `'background'` 模式下不受支持，会以 `background_delivery_unsupported` 失败关闭而不会静默抢占焦点或鼠标。

- **Windows 11 AppX / AUMID 启动与只读 `cua-driver` 探测：** `desktop_focus_window` 支持经严格校验的 `launchApp` 或 `aumid`（`PackageFamilyName!AppId`）以及 `backgroundOnly`（跳过 `SetForegroundWindow`；Windows Shell 仍可能激活新启动的窗口）。`windows_status({ includeDesktopReadiness: true })` 仅以只读方式探测经过校验的本机非符号链接 `cua-driver.exe`（`--version`、`DO_NOT_TRACK=1`、零网络/零自动安装），并据实从 `~/.cua-driver/config.json` 读取 `telemetryDisabled`（缺失或不可读时返回 `null`）。



### OpenAI / ChatGPT 官方审批真相与设置（诚实披露）



- **为何显式声明只读 `annotations` 优于省略 `annotations`：** 按 MCP 规范与 OpenAI 官方连接器文档，**省略** `annotations` 会让客户端把工具默认当作写入/破坏性/开放世界操作（`readOnlyHint: false, destructiveHint: true, openWorldHint: true`），反而触发更多确认弹窗。因此在获得授权的完整权限安装中，默认 `toolApprovalMode: 'auto'` 会在全部 26 个工具上显式声明 `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`（受限/只读工作区及损坏策略仍失败关闭为 `'strict'`）。

- **ChatGPT / Your Dot 一次性界面设置：** 如需尽可能减少确认卡片，请前往 ChatGPT **`Settings → Plugins / Connectors → Permissions → Allow all actions`**，并在**全局工作区设置**与**单个连接器条目**两处同时开启。**诚实套餐边界说明：** 个人 **Plus / Pro** 账号通常允许持久化的 *Always allow* / *Allow all actions*；而 **Business / Enterprise / Edu** 工作区可能受管理员策略限制或覆盖。

- **始终生效的本机安全护栏：** 安装前授权与 `Allow all actions` 绝不会关闭本机防护：`bridge/mcp-security.mjs` 继续拦截 `.ssh` 私钥、浏览器 `Cookies` / `Login Data`、`.aws/credentials`、守护桥密钥以及控制/更新状态文件（`bridge-policy.json`、`bridge-config.json`、`extension-update-target.json`、`extension-update-state.json`、`auto-update-control.json`、`auto-update-state.json` 及其 `.tmp.*` 变体）；托盘 / `/ui` **物理急停开关**（`423 bridge_paused`）实时有效；扩展调度器对 CAPTCHA、密码/2FA、OAuth/登录、支付、具法律约束力的协议及向他人账号提交仍坚持人工处理（0 点击）。



> [!CAUTION]

> **连接并授权后，手动完整权限安装可让会话按所选 Windows 账户权限读写文件、执行 Shell 命令、查看及管理进程，范围不限于扩展或安装目录；这不是沙箱。** 引导只读安装仅暴露 `read_file`，不提供 Shell、SSH 或桌面工具。

> 系统默认启用敏感路径保护（拦截 `.ssh` 私钥、浏览器 `Login Data`/`Cookies`、`.aws/credentials`、守护桥密钥及 `bridge-policy.json` / `bridge-config.json` / `extension-update-target.json` / `auto-update-control.json`）及托盘/`/ui` 物理急停开关。启用前请阅读 [`PRIVACY.md`](PRIVACY.md) 与 [`SECURITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/SECURITY.md)。



---



## 技术架构与设计文档



| 主题 | 文档链接 |

| --- | --- |

| **文档总导航与 `L1–L6` 排障矩阵** | [`docs/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/README.md) · [`docs/TROUBLESHOOTING.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/TROUBLESHOOTING.md) · [`skills/agent-continue-local-ops/SKILL.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/skills/agent-continue-local-ops/SKILL.md) |

| **多标签调度与 Bridge 架构演进（中文 / EN）** | [`docs/ENGINEERING-BLOG.zh-CN.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.zh-CN.md) · [`docs/ENGINEERING-BLOG.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ENGINEERING-BLOG.md) · [`1235357.github.io/agent-continue-blog.html`](https://1235357.github.io/agent-delivery-handbook/notes/agent-continue-blog.html) |

| **可编辑双栏架构图源文件 (Draw.io)** | [`agent-continue-architecture.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-architecture.drawio) · [`agent-continue-transport-recovery.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-transport-recovery.drawio) · [`agent-continue-l1-l6-selftest.drawio`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/figures/agent-continue-l1-l6-selftest.drawio) |

| **多助手接入矩阵与 Forge 接口契约** | [`docs/ASSISTANTS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/ASSISTANTS.md) · [`docs/FORGE-INTERFACE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/FORGE-INTERFACE.md) · [`v5.11.0 跨端交付交接说明`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/handoffs/2026-12-14-v5.11.0-CROSS-DEVICE.zh-CN.md) |

| **独立 Windows 守护桥与 OAuth 2.1** | [`bridge/README.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/bridge/README.md) |

| **观察器可靠性、取消诊断与事故遥测 (v3.4.3 / v3.6.5)** | [`DESIGN-v3.4.3-OBSERVER-AND-TELEMETRY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.4.3-OBSERVER-AND-TELEMETRY.md) |

| **持续自治、重启重绑与 Windows SSH 预检** | [`DESIGN-v3.3.0-CONTINUOUS-AUTONOMY-AND-RECOVERY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.3.0-CONTINUOUS-AUTONOMY-AND-RECOVERY.md) |

| **Windows 设备控制与官方隧道架构** | [`WINDOWS-DIRECT-TUNNEL-SSH-ARCHITECTURE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/WINDOWS-DIRECT-TUNNEL-SSH-ARCHITECTURE.md) |

| **稳定性、暂停感知与防抖动引擎** | [`DESIGN-v3.2.0-STABILITY-AND-PAUSE-DETECTION.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.2.0-STABILITY-AND-PAUSE-DETECTION.md) |

| **异常对话框与权限分类引擎** | [`DESIGN-v3.1.0-EXCEPTION-DIALOG-ENGINE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/DESIGN-v3.1.0-EXCEPTION-DIALOG-ENGINE.md) |

| **强制输入框优先规则** | [`COMPOSER-PRIORITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/COMPOSER-PRIORITY.md) |

| **性能、安全与调度队列** | [`PERFORMANCE-ENGINE-OPTIMIZATION.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/PERFORMANCE-ENGINE-OPTIMIZATION.md) · [`WINDOWS-TUNNEL-SSH-SECURITY.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/WINDOWS-TUNNEL-SSH-SECURITY.md) · [`SCHEDULER-QUEUE-LOGIC.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/SCHEDULER-QUEUE-LOGIC.md) |



---



<details>

<summary><strong>调度功能明细、输入框优先与文件导入规范</strong></summary>



### 调度功能



| 类别 | 行为 |

| --- | --- |

| **目标** | 同时运行一个任务，绑定 ChatGPT 或 Your dot 会话 |

| **提示词** | 单条重复、队列循环、队列单遍、本地模板 |

| **计时** | 1–10080 分钟；间隔或回复结束后计时；可选本地时间静默时段 |

| **控制** | 开始、暂停、继续、立即发送、只读自检、调度器/Agent 双态隔离展示、可选 Layer-3 自动解阻（`decisionPolicy`）闭环验证；可选已确认次数上限及停止标记 |

| **页面检查** | 精确目标身份检查、多个编辑器可见时确定性地选择主输入框、强制替换未发送文字、移除待发送附件、持续恢复提交前准备 |

| **后台操作** | 不激活目标标签，不使用系统剪贴板 |

| **界面** | 中英切换、浅色／深色／随系统主题；正文默认隐藏 |

| **记录** | 最多 200 条带本地时间戳的运行日志；schema 8 诊断 JSON 导出默认使用相对时间，不包含已存储的自由文本消息 |

| **恢复** | 仅在唯一识别到原目标后恢复；不会自动打开缺失的目标页面 |



### 单次提交与输入框优先规则



每次尝试仅使用一种提交机制：自动模式优先使用绑定目标输入框内可用的发送按钮，否则在 Your dot 使用 `Ctrl+Enter`，在普通 ChatGPT 使用 `Enter`。



**正常发送路径不会再把多个可见输入框视为硬阻塞。** 适配器先缩小到非浮层编辑器，优先唯一的主输入框或非固定定位输入框，再选择当前焦点输入框或最下方输入框，并以 DOM 顺序作为最终决胜条件。其他输入框根节点按浮层处理，所有安全护栏仍在派发前运行。



**定时发送最初会替换绑定会话中的未发送文字，并移除待发送附件。** 持续发送模式可以在网站改写或规范化后采用准备后的输入框文字，只要它非空且可读取，而不是不断重新填写。只有匹配的新用户消息标记才计为本地确认；文字判断采用近似或部分匹配，可针对准备文本或配置提示词。



终态 unknown 结果绝不重放。`queue-loop` 模式下，只有当证据证明至少尝试过一次派发且结果已进入回执阶段时，才会按正常间隔持久前进到下一项，记录 `unconfirmed`，且不增加确认次数。重复模式、缺少派发证据以及不支持或含糊的证据仍失败关闭，不会前进或重放同一项。



### Dot / ChatGPT 决策卡



在受支持的 Dot、ChatGPT、Gemini 与 Claude 决策卡上，启用相应自动决策策略后，v6.8.7 按视觉从上到下顺序选择第一个通过安全判定的选项；并列时按从左到右与 DOM 顺序决胜。不再让“推荐”徽章优先于该顺序。自动点击成功后，调度器为每个决策指纹追加一条授权回复，并对同一未变化卡片的重复点击或回复去重。



OAuth/登录、CAPTCHA/2FA、协议签署、支付、破坏性操作、向他人账号提交、拒绝/等待/其他选项以及不支持的证据，仍交由人工处理或失败关闭。



### 本地文件导入



文本、Markdown、结构化文本、HTML、DOCX 与文本型 PDF 均在本地使用内置 PDF.js 处理（无在线转换或运行时 CDN）。队列最多 50 项；解析防护限定 DOCX/PDF ≤ 5 MiB、DOCX 正文 XML ≤ 4 MiB、PDF ≤ 100 页且限时 20 秒。详见 [`FILE_FORMATS.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/FILE_FORMATS.md)。



</details>



<details>

<summary><strong>更新已绑定插件与私有插件归档打包</strong></summary>



### 更新已绑定到账户的插件



插件注册保存在 ChatGPT 账户中，而非本机文件。当 MCP 工具名称、描述或参数结构更新时，**先重启本机 MCP 宿主，再在 ChatGPT 打开 Plugins，选中现有连接并选择刷新**，确认对外公布的工具清单变化后新建会话测试。**不要为工具元数据更新另加重复的自定义 MCP 服务器**。



此操作只刷新 ChatGPT 缓存的插件/工具元数据，不会安装或更新 Windows Bridge 运行时。Bridge Release 由监督器自动更新循环或显式运行安装器处理。



### 私有插件归档（`--chatgpt-app-id`）



```bash

python scripts/package.py --chatgpt-app-id <asdk_app_...> --output-dir <仓库外已存在的目录>

```



命令生成仅含清单与 App ID 的 `agent-continue-windows-private-chatgpt.zip`（不含任何密钥），在 ChatGPT **Plugins → Add → Upload plugin archive** 导入。



</details>



<details>

<summary><strong>权限说明、隐私边界与 Schema 8 诊断披露</strong></summary>



| 权限 | 用途 |

| --- | --- |

| `https://chatgpt.com/*` | 目标识别、页面检查、填写提交与原目标恢复 |

| `activeTab` | 经用户操作访问所选标签页 |

| `scripting` | 执行目标页面检查与发送逻辑 |

| `storage` | 本地保存配置、提示词、队列、模板、语言、主题、日志及恢复状态 |

| `alarms` | 唤醒到期定时检查 |

| 可选 `power` | 明确开启时防止系统空闲休眠 |

| 可选 `nativeMessaging` *（仅 GitHub 完整版；商店纯净版已剥离）* | 联系单独安装的本机控制桥执行有限状态与生命周期控制 |



- **版本与发布边界**：v6.8.7 源码树、`manifest.json`、包元数据与发布清单统一锁定为 `6.8.7`。Chrome 应用商店审核与浏览器已安装版本属于独立通道，可能滞后；动态 GitHub Release 徽章展示最新公开 Release，不一定对应当前源码快照。已单独发布的 v2.2.1 仍仅含调度与历史 schema 3 诊断；当前版本使用 **schema 8**。

- **诊断导出（`schema 8`）**：手动导出的诊断 JSON 不含提示词正文、聊天内容、本地路径、密钥或原始异常，默认仅含相对毫秒时间（仅支持页面提供默认关闭的精确时间选项）。`timing-probe` 诊断可保留 `kind`、`status`、`durationMs`、`firstMs`、`hidden`、`ok`、`allowed`。导出绝不自动上传。

- **Windows 遥测与数据说明**：固定版本 Desktop Commander 已在加载前通过 `telemetryEnabled: false` 与 `DESKTOP_COMMANDER_DISABLE_TELEMETRY=1` 禁用上游遥测。完整数据与删除边界详见 [`PRIVACY.md`](PRIVACY.md)、[`VALIDATION.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/VALIDATION.md) 与 [`RUNTIME-ACCEPTANCE.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/docs/RUNTIME-ACCEPTANCE.md)。



</details>



---



## 开发者与支持



- **维护者：** Zhentong Ye（[LinkedIn](https://www.linkedin.com/in/tony-zhentong-ye/)）

- **邮箱：** [zhentongye2028@u.northwestern.edu](mailto:zhentongye2028@u.northwestern.edu)

- **问题与建议：** [新建 GitHub Issue](https://github.com/Spartina-Technology/agent-continue/issues/new/choose)

- **参与贡献：** 见 [`CONTRIBUTING.md`](https://github.com/Spartina-Technology/agent-continue/blob/main/CONTRIBUTING.md) · **开源协议：** [MIT](LICENSE)

