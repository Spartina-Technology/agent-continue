import { officialStartupReady, hasOrphanedStartupRegistration, confirmOrphanedStartup, startupChangeConfirmed } from './device-control.js';
import { createTranslator, initializeLanguage, subscribeLanguage, setLanguage, getLanguage } from './i18n.js';
import { createDeviceController, deviceScope, HOST, PENDING_KEY, PRIORITY_PAUSE_KEY, REVISION_KEY, readRuntimeStatus, readOfficialTunnelStatus, readOfficialTunnelDoctor, readOfficialMcpTools, readOfficialTunnelFleet, controlOfficialTunnelAlias, provisionOfficialTunnelAlias, recoverOfficialTunnelFleet, controlOfficialRuntime, upgradeOfficialRuntimeMcp, readOfficialStartupStatus, readOfficialStartupOperation, observeOfficialStartupBridge, controlOfficialStartup, canResolveOfficialStartupUnknown, hasOwnedStartupDuplicate, OFFICIAL_STARTUP_OPERATION_KEY, createOfficialStartupJournal, sameStartupReceipt, unresolvedOfficialStartup } from './device-control.js';
import { BROWSER_WAKE_HOST, controlPrepared, validPreparedReference } from './browser-wake.js';
import { ADMIN_BROWSER_MESSAGE, ADMIN_BROWSER_PAUSE, ADMIN_BROWSER_PAUSE_LAST, ADMIN_BROWSER_PAUSE_RECONCILE, ADMIN_BROWSER_PAUSE_STATUS, ADMIN_BROWSER_RESTORE, adminBrowserObservation, adminBrowserPauseRecord } from './admin-browser.js';
import { ADMIN_CONTROL_SUPPORT, ADMIN_CONTROL, ADMIN_CONTROL_STATUS, ADMIN_CONTROL_FENCE, ADMIN_CONTROL_RECONCILE, ADMIN_CONTROL_JOURNAL, administratorControlRecord, administratorControlJournal, administratorControlSupport, administratorControlStatus } from './admin-control.js';
import { renderRuntimePayloadState } from './setup-payload-audit.js';

const officialMaintenancePrompt = `You are maintaining an existing OpenAI Secure MCP Tunnel on this Windows device.
Use only the official tunnel-client CLI and the existing profile, alias, tunnel ID, MCP command, and device-side key reference.
Do not expose keys, credentials, local paths, or private audit contents.
1. Run tunnel-client doctor against the existing profile, tunnel-client health against the existing health URL file, and tunnel-client runtimes status for the existing alias. Read /health/mcp from the bound profile's loopback health URL: initialized, server_discovered or discovered means MCP discovery evidence is ready; not_observed means no discovery has been observed, and failed is a repair candidate. Health reads are historical evidence and never initialize MCP or probe dependencies; a successful tools/call does not by itself move not_observed. Never use /readyz alone as proof that MCP tools are callable.
2. If the managed runtime is stopped, reuse the existing alias and profile with tunnel-client runtimes connect, attaching the existing tunnel ID and passing the existing file: or env: key reference. Never print or paste the key itself.
3. Do not delete or replace the profile, stop unrelated processes, change EasyConnect routes, add a relay, or clear any pause or revocation marker.
4. After repair, rerun runtimes status, /readyz and /health/mcp. Report only bounded states: profile validity, client running/stopped, tunnel ready/stale/unreachable, MCP initialized/server_discovered/discovered/not_observed/failed, pause/revocation boundary, and remaining uncertainty.
5. Do not claim chat authorization or a successful remote call without a matching local receipt.
6. Separate hosted transport/session initialization, local MCP dispatch, remote tool execution, and downstream process failure. HTTP 429 from openai.org is a hosted gateway rejection. HTTP 409 with JSON-RPC -32002 mcp_initialization_required means tunnel-client rejected tools/call before initialize plus notifications/initialized completed. A local started receipt proves dispatch only; a remote tool receipt may still contain a nonzero exit or timeout. Never collapse these stages or treat any of them as proof of a later stage.
7. For the 409 initialization gate, first confirm exactly one tunnel-client and inspect the existing profile for mcp.stdio_send_initialized_notification: true. Use only an explicitly approved repair/reconnect, then rerun doctor, health and runtimes status. Use a fresh read-only call to verify; never replay a command with an uncertain outcome.
8. For reboot recovery, inspect existing current-user Task Scheduler and startup entries read-only before proposing changes. Do not enable disabled tasks, alter EasyConnect authentication or routes, or create administrator tasks without explicit approval. Keep device revocation separate from prompt scheduling. EasyConnect's vendor-supported unattended path is the client's Remember me and Auto login setting, not a public CLI/API. Those settings can already be active while the portal returns User not login. Reason: By User Action; treat that as an interactive/vendor session blocker, and do not claim unattended recovery without a natural-reboot receipt.
9. After any approved change, verify tunnel health after a natural reboot and require matching local receipts for real calls.
10. When the MCP server's tool names, descriptions, schemas, annotations or UI resources change, restart the local MCP host, then ask the user to open ChatGPT Plugins, select the existing connection, and select Refresh; confirm the advertised tool list changed and rerun the affected tests in a new conversation. Do not re-register the connector or add a duplicate custom MCP server for a metadata update, and do not treat a model reply as proof that the refreshed tool list is live.
11. When assisting on initial setup, PowerShell/OpenSSH access, or recurring tasks after tools respond: confirm current-user environment paths ($HOME, $env:USERPROFILE, ~/.ssh/config, and Windows ssh.exe), run read-only preflight checks (such as node .\\bin.mjs ssh-preflight --local-only --check-split-routing and optional target checks) to inspect EasyConnect VNIC status and split-routing without altering OS routes, confirm mcp.stdio_send_initialized_notification: true in the tunnel profile when diagnosing 409 initialization gates, and configure recurring scheduled tasks only after explicit user approval while keeping device revocation separate from prompt schedules.
12. Multi-account ChatGPT / Multi-Dot / Multi-Browser sharing on this Windows device: one current-user tunnel-client installation and profile (with current-account native wake hosts registered for Chrome, Edge, and Firefox, or administrator HKLM fallback) can serve multiple browser profiles and multiple ChatGPT/Dot accounts in the same OpenAI Organization when each account connects and authorizes its plugin against that Organization tunnel on chatgpt.com/plugins. Keep the same Extension ID installed across browser profiles, do NOT add duplicate connectors for the same organization tunnel, and remember that each --profile manages one active tunnel_id (for independent non-Organization accounts with separate tunnel_ids, use separate --profile <alias> entries in Parallel Multi-Account Tunnel Fleet).
13. When upgraded to Agent Continue's built-in current-user Windows control MCP (windows-full-mcp.mjs), the tunnel exposes full current-user capabilities without directory sandboxing: echo, windows_status, UTF-8 multiline-safe windows_powershell (up to 3600s), persistent interactive process sessions (start_process, interact_with_process, read_process_output, list_processes, kill_process), full filesystem access across all user-accessible drives (read_file, write_file, edit_file, create_directory, list_directory, move_file, stat_file, search_files), and OpenSSH jump-host execution to Linux/remote servers (ssh_exec and research_ssh). After upgrading, open chatgpt.com/plugins, select the existing connector, and click Refresh so ChatGPT/Dot discovers the available tools.`;
const catalog = {
  '使用已有 MCP 连接': 'Use an existing MCP connection',
  '打开 ChatGPT 插件': 'Open ChatGPT Plugins',
  '在当前工作区核对已安装的插件。找不到时先检查账号和工作区，无需重装本机组件。': 'Check installed plugins in this workspace. If missing, check the account and workspace before reinstalling anything.',
  '只读识别当前用户已有的官方 MCP 配置与隧道健康；不安装、不重连、不修改现有连接。':
    "Read-only detection of the current user's official MCP configuration and tunnel health. It does not install, reconnect or modify an existing connection.",
  'MCP 配置': 'MCP configuration',
  'MCP 初始化健康': 'MCP initialization health',
  '409 初始化开关': '409 init notification',
  'MCP 已发现工具': 'MCP tools ready',
  '检查 409 开关与 MCP 工具': 'Check 409 gate & MCP tools',
  '正在只读检查 409 初始化开关与 MCP 工具列表。': 'Checking 409 init notification and discovered MCP tools read-only.',
  '409 开关与 MCP 工具只读检查已完成；不代表对话授权或远端调用成功。': '409 gate and MCP tool list read-only check completed; this does not prove chat authorization or remote calls.',
  '无法检查 409 开关与 MCP 工具；请确认本机桥接与官方隧道正在运行。': 'Could not inspect 409 gate and MCP tools; verify the local bridge and official tunnel are running.',
  '已开启（409 已免疫）': 'Enabled (409-safe)',
  '未开启（Legacy 409 风险）': 'Disabled (409 risk)',
  '{0} 个工具：{1}': '{0} tools: {1}',
  '{0} 个工具': '{0} tools',
  '多独立账号并行隧道管理': 'Parallel Multi-Account Tunnel Fleet',
  '无 OpenAI Organization 的独立 ChatGPT / Dot 账号可为每个账号创建独立 tunnel_id 配置文件并行运行。仅接受 file: 或 env: 密钥路径引用，不向浏览器回传明文密钥。': 'Independent ChatGPT or Dot accounts without an OpenAI Organization can run parallel isolated tunnel profiles simultaneously on this Windows device. Only file: or env: key references are accepted; raw API keys are never returned.',
  '扫描全部独立账号隧道': 'Scan all independent account tunnels',
  '拉起全部未暂停隧道': 'Start or repair all active tunnels',
  '浏览器启动时同步拉起全部独立账号隧道': 'Start all active account tunnels automatically when browser opens',
  '新配置别名（英文小写字母/数字/连字符）': 'New alias (lowercase letters, digits, hyphens)',
  'OpenAI 隧道编号（tunnel_...）': 'OpenAI tunnel ID (tunnel_...)',
  '密钥引用（仅填 file: 路径或 env: 变量名）': 'Key reference (file: path or env: variable only)',
  'MCP 服务命令（留空复用现有主命令）': 'MCP server command (leave blank to reuse existing command)',
  'MCP 服务命令（留空默认内置完整 Windows 控制 MCP）': 'MCP server command (leave blank for built-in Windows MCP)',
  '快速打通：完整 Windows 控制与开机/浏览器自愈': 'Express setup: full Windows control & auto-recovery',
  '先完成本机配置。首次绑定：ChatGPT 插件 → 添加 → 添加自定义 MCP 服务器 → 隧道，选择已核对的隧道。已绑定时刷新原插件，不要重复添加。ChatGPT 和 Dot 分别验证。':
    'Step 1: Check consent and run express setup below (bridge access, built-in full MCP upgrade, and auto-recovery) → Step 2: Bind your tunnel or click Refresh in ChatGPT Plugins above → Step 3: Copy the maintenance prompt below for Dot.',
  '同时将当前隧道升级为内置完整当前用户 Windows 控制 MCP（含无限制 PowerShell、全盘文件读写编辑、长时交互进程与任意 OpenSSH 跳板，自动备份原配置）':
    'Also upgrade the active tunnel to the built-in current-user Windows control MCP (PowerShell, filesystem, background processes, and OpenSSH jump-host; backs up previous profile)',
  '我理解当前账户完整本机控制及恢复已暂停/已撤销官方运行时访问的风险，并同意授权本机桥接、升级所选 MCP 及开启登录与浏览器自动恢复。':
    'I understand the risks of current-account device control and restoring paused or revoked official runtime access, and consent to local bridge access, selected MCP upgrade, and sign-in plus browser auto-recovery.',
  '全自动打通完整 Windows 控制与自愈': 'Set up full Windows control & auto-recovery',
  '请先勾选上方风险同意后再运行快速配置。': 'Check consent above to run express setup.',
  '点击上方按钮可运行快速配置（桥接授权、内置完整 MCP 升级与自愈）。':
    'Ready to run express setup for bridge access, built-in full MCP upgrade, and auto-recovery.',
  '正在请求浏览器原生消息权限…': 'Requesting browser native messaging permission...',
  '正在检查本机桥接与官方隧道状态…': 'Checking local bridge and official tunnel status...',
  '正在绑定并恢复当前用户官方隧道访问…': 'Adopting current-user official tunnel profile...',
  '正在升级为内置完整 Windows 控制 MCP 并重连隧道…':
    'Upgrading to built-in Windows control MCP and reconnecting tunnel...',
  '正在配置 Windows 登录后自动恢复与浏览器启动自愈…':
    'Configuring Windows sign-in recovery and browser-open auto-repair...',
  '正在校验隧道就绪状态与 MCP 工具集…': 'Verifying tunnel readiness and discovered MCP tools...',
  '本机桥接组件载荷过旧或缺少内置完整 MCP 文件；请先通过安装指南同步最新本机载荷后再升级。':
    'Local bridge payload is outdated or missing built-in full MCP files; update the local component via Installation guide before upgrading.',
  '未检测到已配置的官方 tunnel-client profile；请在下方面板填写 tunnel_id 与密钥引用创建，或打开安装指南完成首次绑定。':
    'No configured official tunnel-client profile found; create one in the form below or follow the Installation guide.',
  '无法联系本机桥接；请先通过安装指南注册当前用户的 Windows 本机桥接。':
    'Could not contact the local bridge; register the current-user Windows bridge via the Installation guide first.',
  '本机快速配置已完成。ChatGPT 与 Dot 的实际调用需分别验证。':
    'Express setup complete on this PC. Verify calls separately in ChatGPT and Dot.',
  '本机配置已保存，当前隧道已暂停。': 'Local settings saved. Tunnel paused.',
  '已完成自愈与配置，但当前隧道尚未报告就绪；请检查网络或运行官方 doctor。':
    'Configuration and auto-recovery saved, but the tunnel is not reporting ready yet; check network connectivity or run official doctor.',
  '内置完整 Windows 控制 MCP 升级未完成；请查看下方官方运行时状态后重试。':
    'Built-in full Windows MCP upgrade did not complete; check official runtime status below before retrying.',
  '升级为内置完整 Windows 控制 MCP': 'Upgrade to built-in full Windows MCP',
  '正在升级为内置完整 Windows 控制 MCP。': 'Upgrading to built-in full Windows MCP.',
  '已升级为内置完整 Windows 控制 MCP 并开启 409 初始化开关；请在 ChatGPT 插件页对现有连接点击刷新。':
    'Upgraded to the built-in full Windows MCP with 409 init notification enabled; click Refresh on your existing connector in ChatGPT Plugins.',
  '升级会将当前已启用官方 profile 备份为 .yaml.bak，切换为内置完整当前用户 Windows 控制 MCP，开启 409 初始化开关并重连隧道；不会更改提示词调度或对话授权。升级后请在 ChatGPT 插件页对现有连接点击刷新。是否继续？':
    'Upgrade backs up the active official profile to .yaml.bak, switches to the built-in current-user Windows MCP, enables the 409 init notification flag, and reconnects the tunnel. It does not change prompt scheduling or chat grants. Click Refresh in ChatGPT Plugins afterward. Continue?',
  '首次安装：打开 Windows 安装指南': 'First-time setup: Open Installation guide',
  '复制交给 Dot 的自检与操控提示词': 'Copy prompt for Dot self-check & control',
  '自检与操控提示词已复制；可直接粘贴给 Dot 或 ChatGPT。': 'Maintenance & control prompt copied; paste it into Dot or ChatGPT.',
  '创建并启动独立账号隧道': 'Provision & start account tunnel',
  '尚未扫描多账号隧道列表。': 'Multi-account tunnel fleet has not been scanned yet.',
  '正在扫描全部独立账号隧道配置。': 'Scanning all independent account tunnel profiles.',
  '未发现任何官方 tunnel-client profile。': 'No official tunnel-client profile found.',
  '已扫描 {0} 个隧道配置（运行中进程：{1}）。': 'Scanned {0} tunnel profile(s) ({1} active client process(es)).',
  '无法读取多账号隧道列表；请确认本机桥接可用。': 'Could not read multi-account tunnel fleet; verify the local bridge.',
  '正在拉起全部未暂停独立账号隧道。': 'Starting or repairing all unpaused account tunnels.',
  '已拉起或修复全部待恢复隧道。': 'Active independent account tunnels started or repaired.',
  '没有需要启动或修复的已启用独立隧道。': 'No stopped or unhealthy adopted tunnel needed repair.',
  '批量拉起结果部分未知；请检查列表状态。': 'Fleet recovery outcome is partially unknown; check tunnel list.',
  '正在创建并启动独立账号隧道。': 'Provisioning and starting account tunnel.',
  '新独立账号隧道已创建并就绪。': 'New independent account tunnel provisioned and ready.',
  '未能创建独立账号隧道；请核对别名是否重复、tunnel_id 与 file:/env: 密钥引用是否有效。': 'Could not provision account tunnel; check alias uniqueness, tunnel_id, and file:/env: key reference.',
  '请填写合法的别名（小写字母/数字/连字符）、tunnel_id（tunnel_...）及 file:/env: 密钥引用。': 'Enter a valid lowercase alias, tunnel_id (tunnel_...), and file: or env: key reference.',
  '正在操作隧道 {0}。': 'Updating tunnel {0}.',
  '隧道 {0} 已更新。': 'Tunnel {0} updated.',
  '隧道 {0} 未执行变更。': 'Tunnel {0} was not changed.',
  '隧道 {0} 操作结果未知。': 'Tunnel {0} operation outcome is unknown.',
  '启动/修复': 'Start / repair',
  '暂停/停止': 'Pause / stop',
  '启用': 'Adopt',
  '状态：{0} · 客户端：{1} · 409：{2} · 工具：{3}': 'Tunnel: {0} · Client: {1} · 409: {2} · Tools: {3}',
  '未观测到发现流程': 'No discovery observed',
  '失败': 'Failed',
  '官方隧道配置': 'Official tunnel configuration',
  '隧道客户端': 'Tunnel client',
  '官方隧道健康': 'Official tunnel health',
  '官方 CLI 诊断': 'Official CLI diagnostics',
  '仅手动运行官方 tunnel-client doctor --json；只显示检查 ID 与 PASS/FAIL/SKIP，不显示原始描述、路径或隧道标识。':
    'Runs the official tunnel-client doctor --json only on demand. It shows only check IDs and PASS/FAIL/SKIP, never raw descriptions, paths or tunnel identifiers.',
  '运行官方 doctor': 'Run official doctor',
  '尚未运行官方 doctor。': 'Official doctor has not been run.',
  '正在运行官方 doctor；不会安装、修复或重连。': 'Running official doctor; it will not install, repair or reconnect.',
  '官方 doctor 已完成：{0} PASS、{1} FAIL、{2} SKIP；原始描述已丢弃。':
    'Official doctor completed: {0} PASS, {1} FAIL, {2} SKIP. Raw descriptions were discarded.',
  '官方 doctor 未返回有效的有界结果；未执行修复。': 'Official doctor returned no valid bounded result; nothing was repaired.',
  '设备访问': 'Device access',
  '未启用': 'Not adopted',
  '官方运行时操作仍在进行；结果未确认。': 'The official runtime operation is still in progress; the outcome is unconfirmed.',
  '官方运行时控制': 'Official runtime controls',
  '仅复用当前用户已有的官方 profile、隧道编号、MCP 命令和设备端密钥引用；不创建隧道、不要求管理员提权、不更改提示词调度。':
    "Reuses only the current user's existing official profile, tunnel ID, MCP command, and device-side key reference. It does not create a tunnel, request administrator elevation, or change prompt scheduling.",
  '自动修复官方运行时': 'Automatically repair official runtime',
  '默认关闭。仅在已启用、配置有效、未撤销且隧道未就绪或 MCP 初始化失败时尝试修复；结果未知时不会自动重试。':
    'Off by default. Repairs only an adopted, configured, unpaused runtime whose tunnel is not ready or whose MCP initialization failed. An unknown outcome is never retried automatically.',
  '默认关闭。设备页可见时每 15 秒只读检查；每分钟最多尝试一次，仅修复已启用、配置有效、未撤销且客户端已停止或单实例明确不可达/过期或 MCP 初始化失败的运行时。未知结果不会自动重试。':
    'Off by default. While Devices is visible, read-only checks run every 15 seconds; repair is attempted at most once per minute only for an adopted, configured, unpaused runtime whose client is stopped or a single clearly unreachable/stale instance or whose MCP initialization failed. Unknown outcomes are never retried automatically.',
  '启用现有官方运行时': 'Adopt existing official runtime',
  '修复官方运行时': 'Repair official runtime',
  '撤销官方运行时设备访问': 'Revoke official runtime device access',
  '尚未更改官方运行时。': 'The official runtime has not been changed.',
  '正在启用官方运行时。': 'Adopting the official runtime.',
  '正在修复官方运行时。': 'Repairing the official runtime.',
  '正在自动修复官方运行时。': 'Automatically repairing the official runtime.',
  '正在撤销官方运行时设备访问。': 'Revoking official runtime device access.',
  '已启用现有官方运行时；未创建隧道，也不代表对话授权或调用成功。':
    'The existing official runtime was adopted; no tunnel was created, and chat authorization or a successful call is not established.',
  '官方运行时修复已收尾；请以当前健康状态为准，不代表对话授权或调用成功。':
    'The official runtime repair settled; use the current health state. Chat authorization or a successful call is not established.',
  '官方运行时设备访问已撤销；提示词调度未更改。':
    'Official runtime device access was revoked; prompt scheduling was not changed.',
  '未执行；未建立就绪或对话访问。': 'Not executed; no readiness or chat access is established.',
  '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。':
    'The official runtime outcome is unknown; there is no automatic retry. Explicitly adopt or revoke to proceed.',
  '官方运行时请求被拒绝；结果未确认，不会自动重试。':
    'The official runtime request was rejected; the outcome is unconfirmed and will not be retried automatically.',
  '无法确认官方运行时操作结果；不会自动重试。':
    'The official runtime outcome could not be confirmed; there is no automatic retry.',
  '点击下方按钮将按步骤申请并保存本机自动恢复：若当前官方 profile 尚未绑定则先启用，未配置登录恢复时配置当前用户登录后恢复，开启浏览器打开时自动修复开关，并在隧道未就绪时执行一次修复。':
    'Use the button below to configure consent-gated local auto-recovery: adopt an unbound official profile if needed, set up current-user sign-in recovery, turn on browser-launch auto-repair, and run a repair if the tunnel is not ready.',
  '开启开机与浏览器自动恢复': 'Enable reboot & browser auto-recovery',
  '正在启用开机与浏览器自动恢复。': 'Enabling reboot and browser auto-recovery.',
  '将按需绑定当前用户的官方 profile，开启浏览器的重启/开机后自动修复开关，并在未启用时配置当前用户登录后恢复（优先 AtLogon 计划任务，若被拒则用精确 Startup 快捷方式），并在隧道未就绪时尝试修复；不会创建新隧道、请求管理员提权或修改提示词调度/对话授权。是否继续？':
    'This adopts your current user\'s existing official profile if unbound, turns on browser-launch auto-repair, configures current-user sign-in recovery (AtLogon Task Scheduler first, falling back to an exact Startup shortcut), and repairs if the tunnel is not ready. It will not unpause a revoked runtime, create a tunnel, request administrator elevation, or change prompt scheduling or chat grants. Continue?',
  '当前不满足开启自动恢复条件；请先检查桥接、profile 与登录恢复状态。':
    'Conditions for enabling auto-recovery are not met; check bridge, profile, and sign-in recovery status first.',
  '登录恢复操作结果未知；请先在登录恢复区核对后再试。':
    'Sign-in recovery operation outcome is unknown; verify it in Sign-in recovery before retrying.',
  '启用登录恢复前未能读取状态；自动修复保持关闭。':
    'Could not read sign-in recovery status before enabling; automatic repair remains off.',
  '启用登录恢复未完成；自动修复保持关闭。':
    'Sign-in recovery setup did not complete; automatic repair remains off.',
  '已完成配置，但刷新隧道状态失败；请手动检查官方隧道状态。':
    'Recovery settings saved, but refreshing tunnel status failed; check official tunnel status manually.',
  '已开启开机与浏览器自动恢复；当前官方隧道已就绪。':
    'Reboot and browser auto-recovery are enabled; the official tunnel is ready.',
  '已开启开机与浏览器自动恢复；当前官方隧道尚未就绪，请检查状态。':
    'Reboot and browser auto-recovery are enabled, but the official tunnel is not ready yet; check tunnel status.',
  '多账号与多浏览器共用说明：同一台 Windows 在同一个 OpenAI Organization 下只需运行一套当前用户官方隧道（安装时已同时注册 Chrome、Edge 与 Firefox 的 HKCU 唤醒宿主），多个浏览器配置文件及不同 ChatGPT／Dot 账号绑定该共享隧道即可共用；若使用无 Organization 的多个独立 ChatGPT／Dot 账号，可在下方“多独立账号并行隧道管理”中为每个账号配置独立的 --profile 别名与 tunnel_id 并行运行。':
    'Multi-account & multi-browser sharing: Within one OpenAI Organization, a single current-user official tunnel on this Windows device serves Chrome, Edge, and Firefox profiles (setup registers HKCU wake hosts for all three browsers). For independent ChatGPT or Dot accounts without a shared OpenAI Organization, use Parallel Multi-Account Tunnel Fleet below to run isolated per-alias --profile tunnel_ids concurrently.',
  '现有 MCP 与官方隧道只读检查已完成（已自动切换到可用本机桥接）；不代表对话授权或远端调用成功。':
    'Read-only check of existing MCP and official tunnel completed (automatically fell back to the working local bridge); this does not prove chat authorization or remote tool calls.',
  '官方运行时操作状态已更新；请查看当前状态。':
    'Official runtime operation status was updated; check the current state.',
  '无法读取官方运行时安全记录；修复保持禁用。': 'The official runtime safety record could not be read; repair remains disabled.',
  '无法保存官方运行时安全记录；修复保持禁用。': 'The official runtime safety record could not be saved; repair remains disabled.',
  '自动修复设置保存失败；已恢复原设置。': 'Could not save the automatic repair setting; the previous setting was restored.',
  '启用会绑定当前用户已有的官方 profile，并明确恢复设备访问；不会创建隧道或授予对话权限。是否继续？':
    'Adopt binds the current user\'s existing official profile and explicitly resumes device access. It does not create a tunnel or grant chat tools. Continue?',
  '修复只复用已绑定的 profile、隧道编号、MCP 命令和设备端密钥引用；不会解除撤销或授予对话权限。是否继续？':
    'Repair reuses only the adopted profile, tunnel ID, MCP command, and device-side key reference. It cannot undo revocation or grant chat tools. Continue?',
  '撤销会禁止此官方运行时的后续设备访问，并停止当前活动隧道、中断 Dot 的设备调用；不会暂停提示词调度或更改对话授权。是否继续？':
    'Revoke denies future device access for this official runtime, stops the active tunnel, and interrupts Dot device calls. It does not pause prompt scheduling or change chat grants. Continue?',
  '检查现有 MCP 与官方隧道': 'Check existing MCP and official tunnel',
  'OpenAI 隧道管理': 'OpenAI tunnel management',
  'OpenAI API 密钥': 'OpenAI API keys',
  '管理已安装的 ChatGPT 插件': 'Manage installed ChatGPT plugins',
  '交给 Dot 或 ChatGPT 维护': 'Hand off maintenance to Dot or ChatGPT',
  '复制内置提示词，让对话端使用官方 CLI 检查、修复并维护现有隧道；不要粘贴密钥或私人审计内容。':
    'Copy the built-in prompt so the chat can inspect, repair and maintain the existing tunnel with the official CLI. Do not paste keys or private audit contents.',
  '维护提示词': 'Maintenance prompt',
  '复制维护提示词': 'Copy maintenance prompt',
  '维护提示词已复制。': 'Maintenance prompt copied.',
  '无法自动复制；提示词已选中，请手动复制。': 'Could not copy automatically; the prompt is selected for manual copying.',
  '尚未检查现有 MCP 与官方隧道。': 'Existing MCP and official tunnel have not been checked.',
  '正在只读检查现有 MCP 与官方隧道。': 'Checking existing MCP and official tunnel read-only.',
  '现有 MCP 与官方隧道只读检查已完成；不代表对话授权或远端调用成功。':
    'Existing MCP and official tunnel read-only checks completed; this does not establish chat authorization or a successful remote call.',
  '运行中': 'Running', '多实例歧义': 'Multiple instances',
  '登录后自动恢复': 'Recover after sign-in',
  '仅当前用户、Interactive、Limited、AtLogon；复用已绑定 profile。未启用、暂停/撤销、profile 漂移、未知修复或任务冲突均不会启动。':
    'Current user only, Interactive, Limited, AtLogon, reusing the bound profile. It does not start when disabled, paused or revoked, the profile has drifted, a repair outcome is unknown, or the task conflicts.',
  '优先使用 AtLogon 计划任务；若 Windows 拒绝非提权用户创建任务，则回退到当前用户 Startup 文件夹中的精确快捷方式。两种方式都不会请求管理员提权。':
    'AtLogon Task Scheduler is preferred. If Windows denies task creation for the non-elevated user, recovery falls back to an exact shortcut in the current user\'s Startup folder. Neither method requests administrator elevation.',
  '恢复设置': 'Recovery setting',
  '计划任务': 'Scheduled task',
  '启动项': 'Startup entry',
  '恢复方式': 'Recovery mechanism',
  '计划任务方式': 'Task Scheduler', 'Startup 文件夹方式': 'Startup folder', '无': 'None',
  '登录助手': 'Sign-in helper',
  '绑定 profile': 'Bound profile',
  '当前用户': 'Current user',
  '检查登录恢复': 'Check sign-in recovery',
  '启用登录恢复': 'Enable sign-in recovery',
  '停用登录恢复': 'Disable sign-in recovery',
  '尚未检查登录恢复。': 'Sign-in recovery has not been checked.',
  '已启用': 'Enabled', '已停用': 'Disabled', '冲突': 'Conflict', '有效': 'Valid', '缺失': 'Missing',
  '已绑定': 'Bound', '未绑定': 'Not adopted', '已撤销': 'Revoked', '已漂移': 'Drift',
  '当前': 'Current', '不匹配': 'Mismatch',
  '正在只读检查登录恢复。': 'Checking sign-in recovery read-only.',
  '登录助手不可用，无法在下次登录时用它恢复连接。这不表示当前隧道已断开。请从可信的 Agent Continue 发布包核对登录助手，再点“检查登录恢复”。':
    'The sign-in helper is unavailable, so it cannot restore the connection at your next sign-in. This does not mean the current tunnel is disconnected. Have the helper checked against a trusted Agent Continue release, then select “Check sign-in recovery” again.',
  '登录恢复只读检查已完成；不代表隧道已启动或对话调用成功。':
    'Sign-in recovery checks completed; tunnel startup or a successful chat call is not established.',
  '登录恢复诊断不可用；未创建、启用或停用计划任务。':
    'Sign-in recovery diagnostics are unavailable; no scheduled task or Startup entry was created, enabled or disabled.',
  '已停用残留登记，未观测到计划任务或启动快捷方式。': 'Registration disabled. No scheduled task or Startup shortcut was observed.',
  '启动登记已变化或无法复查，未发送停用请求。': 'Registration changed or could not be checked. No disable request was sent.',
  '操作已返回，但登录恢复状态未核实，请重新检查。': 'The operation returned but sign-in recovery is unverified. Check again.',
  '已登记，恢复未就绪': 'Registered, recovery not ready',
  '正在启用登录恢复。': 'Enabling sign-in recovery.',
  '正在停用登录恢复。': 'Disabling sign-in recovery.',
  '登录恢复已启用；需在一次自然登录后验证，不代表隧道或调用已成功。':
    'Sign-in recovery was enabled; verify after a natural sign-in. Tunnel readiness or a successful call is not established.',
  '登录恢复已停用；已停用匹配的计划任务，仅移除本应用拥有的精确 Startup 快捷方式；未更改设备访问或提示词调度。':
    'Sign-in recovery was disabled; the matching scheduled task was disabled and only the app-owned exact Startup shortcut was removed. Device access or prompt scheduling was not changed.',
  '未执行登录恢复变更。': 'The sign-in recovery change was not executed.',
  '登录恢复操作结果未知；不会自动重试。': 'The sign-in recovery outcome is unknown; there is no automatic retry.',
  '登录恢复操作记录不可用或已变化；未发送新的操作。': 'The sign-in recovery operation record is unavailable or changed. No new operation was sent.',
  '已从原本机桥接读回上次操作的回执；未重新发送操作。': 'The original bridge returned the previous operation receipt. The operation was not sent again.',
  '只读复查已验证当前登录恢复配置；上次操作结果仍未确认，也没有重试。':
    'A read-only check verified the current configuration. The previous operation remains unconfirmed and was not retried.',
  '只读复查确认登录恢复未启用；上次操作结果仍未确认，也没有重试。':
    'A read-only check confirmed sign-in recovery is disabled. The previous operation remains unconfirmed and was not retried.',
  '登录恢复请求被拒绝；结果未确认，不会自动重试。':
    'The sign-in recovery request was rejected; the outcome is unconfirmed and will not be retried automatically.',
  '无法确认登录恢复操作结果；不会自动重试。':
    'The sign-in recovery outcome is unknown and could not be confirmed; there is no automatic retry.',
  '启用会优先为当前用户创建 AtLogon 计划任务，以 Interactive、Limited 权限运行登录助手；若 Windows 拒绝创建任务，则使用当前用户 Startup 文件夹中的精确快捷方式。复用已绑定 profile，不请求管理员提权、不更改设备访问或提示词调度。是否继续？':
    'Enable prefers a current user AtLogon task with Interactive and Limited rights. If Windows denies task creation, it uses an exact Startup folder shortcut instead. It reuses the bound profile, requests no administrator elevation, and does not change device access or prompt scheduling. Continue?',
  '停用会阻止登录助手下次自动运行，停用匹配的计划任务，并只移除精确拥有的 Startup 快捷方式；不会撤销设备访问或暂停提示词调度。是否继续？':
    'Disable prevents the sign-in helper from running at the next logon, disables the matching scheduled task, and removes only the app-owned exact Startup shortcut. It does not revoke device access or pause prompt scheduling. Continue?',
  '未观测': 'Not observed',
  'MCP 与隧道诊断': 'MCP and tunnel diagnostics',
  'Agent Continue 运行时诊断': 'Agent Continue runtime diagnostics',
  '只读检查此安装的配置与健康状态；不会启动、修复或更改暂停。':
    'Read-only checks for this installation\'s configuration and health. It does not start, repair or change pause.',
  '隧道配置': 'Tunnel configuration',
  '隧道健康': 'Tunnel health',
  '本机安装': 'Local installation',
  '对话授权': 'Chat authorization',
  '安装载荷': 'Install payload',
  '检查 MCP 与隧道': 'Check MCP and tunnel',
  '修复已保存连接': 'Repair saved connection',
  '自动修复已保存连接': 'Automatically repair saved connection',
  '仅在本机安装与配置有效、连接已停止且未暂停时尝试恢复；不会解除暂停或撤销。':
    'Only tries recovery when installation and configuration are valid, the connection is stopped, and pause is off. It cannot clear pause or revocation.',
  '托管网关 429 与 409 初始化门控都不同于本机桥接故障；本机就绪不代表对话传输、授权或远端执行成功。':
    'Hosted gateway 429 and the 409 initialization gate are both separate from local bridge failures; local readiness does not prove chat transport, authorization, or remote execution.',
  '正在自动修复已保存连接。': 'Automatically repairing the saved connection.',
  '自动修复设置保存失败；已恢复原设置。': 'Could not save the automatic repair setting; the previous setting was restored.',
  '修复只恢复已保存为运行且当前未暂停的连接，不会解除暂停或撤销，也不会授予对话权限。':
    'Repair only resumes a saved-running, currently unpaused connection. It cannot clear pause or revocation or grant chat access.',
  '尚未检查 MCP 与隧道。': 'MCP and tunnel have not been checked.',
  '未验证': 'Not verified',
  '正在只读检查 MCP 与隧道。': 'Checking MCP and tunnel read-only.',
  '本机诊断不可用；未启动或修复任何组件。': 'Local diagnostics are unavailable; no component was started or repaired.',
  '无法刷新现有 MCP 与官方隧道；显示上次成功状态。': 'Could not refresh existing MCP and official tunnel; showing the last successful state.',
  '无法刷新本机诊断；显示上次成功状态。': 'Could not refresh local diagnostics; showing the last successful state.',
  '无法刷新登录恢复；显示上次成功状态。': 'Could not refresh sign-in recovery; showing the last successful state.',
  '本机桥接可能版本过旧或响应无效；请更新 Agent Continue 本机组件。显示上次成功状态。':
    'The local bridge may be outdated or returned an invalid response; update the Agent Continue local component. Showing the last successful state.',
  '未获得本机桥接权限；未发起诊断。': 'Local bridge permission is not granted; diagnostics were not requested.',
  '此页面只检查本机 Windows。': 'This page checks only the local Windows device.',
  '已验证': 'Verified',
  '无效': 'Invalid',
  '已配置': 'Configured',
  '未配置': 'Not configured',
  '就绪': 'Ready',
  '过期': 'Stale',
  '不可达': 'Unreachable',
  '未观测': 'Not observed',
  '已停止': 'Stopped',
  '只读诊断已完成；不代表对话授权或远端调用成功。': 'Read-only diagnostics completed; this does not establish chat authorization or a successful remote call.',
  '重新核对浏览器权限': 'Check browser permission',
  '浏览器权限已授权': 'Browser permission granted',
  '正在读取浏览器权限。不会发起设备连接。': 'Checking browser permission. This does not connect a device.',
  '浏览器权限已授权；本次权限检查不会启动设备或连接隧道。': 'Browser permission granted; this permission check does not connect a device or start a tunnel.',
  '浏览器未批准权限。可重新点击允许；勾选风险确认不会自行授予权限。': 'The browser denied permission. You may request it again; the consent checkbox does not grant permission.',
  '浏览器权限请求不可用。请检查此浏览器是否支持可选的原生消息权限。': 'The browser permission request is unavailable. Check whether this browser supports optional native messaging.',
  '无法核实浏览器权限。尚未联系本机桥接；可只读重新核对权限。': 'Browser permission could not be verified. The native bridge was not contacted; you can check permission again without changing it.',
  '本机操作记录不可用，权限请求暂时禁用；可只读重新核对浏览器权限。': 'Local operation records are unavailable, so requesting permission is disabled. You can still check browser permission without changing it.',
  '现有设备操作结果未确认，权限请求暂时禁用；可只读重新核对权限和原操作回执。': 'An existing device operation is unresolved, so requesting permission is disabled. You can still check browser permission and the original receipt without replaying the operation.',
  '正在等待浏览器权限结果；尚未连接设备。': 'Waiting for the browser permission result; no device connection has been started.',
  '设备检查或操作尚未结束，权限请求暂时禁用。': 'A device check or operation is still pending, so requesting permission is disabled.',
  '浏览器权限尚未授予。请先勾选风险确认，再点击允许并完成浏览器弹窗。': 'Browser permission is not granted. Select the consent checkbox, then click Allow and complete the browser prompt.',
  '风险确认已勾选，但浏览器权限尚未授予。请点击允许并完成浏览器弹窗。': 'Consent is selected, but browser permission is not granted. Click Allow and complete the browser prompt.',
  'Agent Continue | 设备': 'Agent Continue | Devices',
  '跳至设备状态': 'Skip to device status',
  '设备': 'Devices',
  '界面语言': 'Interface language',
  '英语': 'English',
  '简体中文': 'Simplified Chinese',
  '本机': 'This device',
  '账户': 'Account',
  '当前账户': 'Current account',
  '管理员': 'Administrator',
  '正在核对撤销支持。尚未请求撤销。': 'Checking Revoke support. Revocation has not been requested.',
  '未能核实撤销支持。未发出撤销请求；可重试检查。': 'Revoke support could not be verified. No revocation was requested; you can retry the check.',
  '独立管理器': 'Standalone manager',
  '浏览器管理的 Windows': 'Browser-managed Windows',
  'Windows 管理员运行端': 'Windows administrator runtime',
  '核对管理员状态': 'Check administrator status',
  '暂停管理员连接': 'Pause administrator connection',
  '确认暂停': 'Confirm pause',
  '若发出新请求，确认后本机 Windows 会提示授权。此操作仅影响管理员 MCP，不会更改普通权限连接或提示词调度。': 'If a new request is sent, a local Windows authorization prompt follows confirmation. This affects only the administrator MCP and does not change the standard connection or prompt schedules.',
  '如果上次暂停仍未解决，则不会发出新请求。请查询上次操作的回执。': 'If a previous Pause is unresolved, no new request is sent. Check the receipt for the previous operation.',
  '正在请求管理员暂停。尚未核实结果。': 'Requesting administrator Pause. The outcome is not verified.',
  '上次暂停记录（非当前连接状态）：': 'Last Pause record (not current connection status):',
  '已存操作进度（非当前状态）：': 'Saved operation progress (not current status):',
  '已请求管理员暂停，但未核实是否停止。请查询操作回执。': 'Administrator Pause was requested, but shutdown is not verified. Check the operation receipt.',
  '管理员暂停请求已取消。仍可查询操作回执。': 'The administrator Pause request was cancelled. You can still check the operation receipt.',
  '管理员暂停请求的结果未确认。若有操作编号，请查询回执。': 'The administrator Pause request is unconfirmed. Check the receipt if an operation ID is available.',
  '核对上次暂停并防止重放': 'Reconcile last Pause',
  '请求防重放': 'Request fence',
  '此请求需要本机 Windows 授权。防重放仅阻止此编号再次被接收，不会重新连接或更改当前连接，也不能证明上次请求从未执行。': 'This request requires local Windows authorization. A fence only prevents this ID from being admitted again. It does not reconnect or change the current connection, and it does not prove the earlier request never ran.',
  '正在请求防重放。尚未核实结果。': 'Requesting a fence. The outcome is not verified.',
  '已请求在本机启动核对，但尚未核实防重放结果。请查询该操作的回执。': 'The local reconciliation launch was requested, but the fence is not verified. Check the receipt for that operation.',
  '已取消核对所需的 Windows 授权。请查询该操作的回执。': 'Local Windows authorization was cancelled. Check the receipt for that operation.',
  '核对是否在本机启动尚未确认。请查询该操作的回执。': 'The local reconciliation launch is unconfirmed. Check the receipt for that operation.',
  '未发出新请求。请查询现有操作的回执。': 'No new request was sent. Check the receipt for the existing operation.',
  '无法读取上次管理员暂停记录。': 'Could not read the last administrator Pause record.',
  '管理员暂停操作编号': 'Administrator pause operation ID',
  '查询暂停回执': 'Check pause receipt',
  '正在查询管理员暂停回执。': 'Checking the administrator pause receipt.',
  '该操作的暂停已记录，未证实已停止。': 'Pause was recorded for this operation. Shutdown was not verified.',
  '核实该操作时，受管管理员运行端未在运行；这不是当前连接状态。': 'The managed administrator runtime was not running when this operation was verified. This is not the current connection status.',
  '此暂停已被取代，未应用于原目标。这不是当前连接状态。': 'This Pause was superseded and was not applied to its original target. This is not the current connection status.',
  '此暂停编号不能再次被接收。其先前影响未知。这不是当前连接状态。': 'This Pause ID cannot be admitted again. Its prior effect is unknown. This is not the current connection status.',
  '该操作没有可核实的暂停回执。未重新发起暂停。': 'No verified pause receipt for this operation. Pause was not resent.',
  '管理员操作需要本机 Windows 授权及对应原生支持。普通权限连接的操作不会影响管理员连接。': 'Administrator actions require local Windows authorization and corresponding native support. Standard connection controls do not affect the administrator connection.',
  '核对管理员操作支持': 'Check administrator control support',
  '连接前自动检查': 'Connect Windows',
  '高级设置与诊断': 'Advanced setup and diagnostics',
  '正在自动核对本机连接条件。尚未请求启动。': 'Checking the Windows connection requirements. Startup has not been requested.',
  '未能核实连接条件。请检查安装或展开高级诊断；没有请求启动。': 'Connection requirements could not be verified. Check setup or open advanced diagnostics; startup was not requested.',
  '连接准备已取消，保留你的暂停选择。': 'Connection preparation was cancelled; your pause choice is preserved.',
  '连接准备已取消，保留你的撤销选择。': 'Connection preparation was cancelled; your Revoke choice is preserved.',
  '连接管理员运行端': 'Connect administrator runtime',
  '重连已保存的管理员连接': 'Reconnect saved administrator connection',
  '撤销此安装的管理员授权': 'Revoke administrator authorization for this installation',
  '连接支持': 'Connect support',
  '已保存连接的重连支持': 'Saved-connection reconnect support',
  '撤销支持': 'Revoke support',
  '管理员操作记录': 'Administrator operation record',
  '安装包 SHA-256': 'Bundle SHA-256',
  '管理员操作': 'Administrator action',
  '原始操作目标': 'Original operation target',
  '距请求记录的时间（最近更新时）': 'Elapsed since request record (at last update)',
  '已存请求结果': 'Stored submission outcome',
  '已存操作状态（非当前就绪状态）': 'Stored operation state (not current readiness)',
  '最近手动回执查询': 'Last manual receipt read',
  '原生验证进度': 'Native verification progress',
  '重读操作记录': 'Reload operation records',
  '查询此操作回执': 'Read this operation receipt',
  '恢复核对此操作': 'Recover this operation',
  '阻止此编号再次接收': 'Fence this operation ID',
  '确认管理员操作': 'Confirm administrator action',
  '连接可能解除本机暂停并请求管理员运行端启动。确认后需要本机 Windows 授权；启动请求不代表已就绪，也不授予对话工具权限。': 'Connect may clear a local pause and request administrator runtime startup. Local Windows authorization follows confirmation; a startup request is not readiness or a chat tool grant.',
  '重连仅恢复已保存为运行且仍获授权的安装，不会解除暂停或撤销，也不会自动改为连接。确认后需要本机 Windows 授权。': 'Reconnect resumes only a saved-running, still-authorized installation. It cannot unpause or undo revocation and never falls through to Connect. Local Windows authorization follows confirmation.',
  '撤销会禁止此安装后续管理员连接，与代次及当前就绪状态无关。确认后需要本机 Windows 授权。撤销标记不证明进程已停止，也不会更改普通连接、调度或对话授权。': 'Revoke denies future administrator connections for this entire installation, independently of generation or readiness. Local Windows authorization follows confirmation. A revocation marker is not proof of stopped processes and does not change standard connections, schedules, or chat grants.',
  '恢复核对需要本机 Windows 授权，仅核对此安装的同一操作编号；可能通过放弃或保留暂停来降低权限，绝不会重放启动或任务请求。结果仍需查询回执。': 'Recovery requires local Windows authorization and reconciles this same installation and operation ID only. It may reduce authority by abandoning the operation or preserving pause, but never replays startup or task requests. Read the receipt to verify the outcome.',
  '防重放需要本机 Windows 授权，仅阻止此编号再次接收，不会重试原操作、创建新目标或证明先前操作从未执行。结果仍需查询回执。': 'Fencing requires local Windows authorization and only prevents this ID from being admitted again. It never retries the original action, invents a target, or proves the original action never ran. Read the receipt to verify the outcome.',
  '整个安装，无代次目标': 'Entire installation; no generation target',
  '尚未核对原生操作支持。': 'Native control support has not been checked.',
  '操作支持已核对；不代表当前就绪或对话授权。': 'Control support was checked; this does not establish current readiness or chat grants.',
  '使用上次核实的撤销支持；当前状态未确认。': 'Using last verified Revoke support; current state is unconfirmed.',
  '输入另一操作的回执引用（只读）': 'Enter another operation receipt reference (read-only)',
  '正在核对原生操作支持。': 'Checking native control support.',
  '原生支持未确认；此操作已禁用。': 'Native support is unconfirmed; this action is disabled.',
  '原生支持已确认；可请求此操作。': 'Native support confirmed; this action is eligible.',
  '原生支持已确认；当前不可请求此操作。': 'Native support confirmed; this action is currently ineligible.',
  '已保存意图未知': 'Saved intent unobserved',
  '已保存暂停': 'Saved intent paused',
  '已保存运行（不代表就绪）': 'Saved intent running (not readiness)',
  '安装已撤销': 'Installation revoked',
  '没有已存管理员操作。': 'No stored administrator operations.',
  '管理员操作记录不可用或无效。新启动和恢复操作保持禁用。': 'Administrator operation records are unavailable or invalid. New startup and recovery actions remain disabled.',
  '管理员启动结果尚未确认。请读取同一操作回执，不要重新提交。': 'Administrator startup is unconfirmed. Read the same operation receipt; do not resubmit.',
  '正在等待 Windows 授权或本机接收。尚未核实结果。': 'Awaiting Windows authorization or local admission. The outcome is not verified.',
  '此操作已请求。尚未核实实际效果；请查询同一编号的回执。': 'This action was requested. Actual effects are not verified; read the receipt for this same ID.',
  'Windows 请求已取消。仍可查询同一编号的回执。': 'The Windows request was cancelled. The same ID remains available for receipt readback.',
  '请求结果未确认。已保留记录；不会重试或生成新编号。': 'The request outcome is unconfirmed. Records are retained; no retry or new operation ID is generated.',
  '无法核实管理员操作状态；新连接保持禁用。': 'Administrator operation status could not be verified; new connections stay disabled.',
  '管理员请求仍在等待处理；新连接保持禁用。': 'Administrator request pending; new connections stay disabled.',
  '管理员操作结果未确认；新连接保持禁用，不会自动重试。': 'Administrator outcome unknown; new connections stay disabled. No automatic retry.',
  '管理员操作结果未确认；不会自动重试。': 'Administrator outcome unknown. No automatic retry.',
  'Windows 授权已取消；操作结果仍未确认，不会自动重试。': 'Windows approval was cancelled; the outcome remains unknown. No automatic retry.',
  '管理员请求已发送；尚未核实结果。': 'Administrator request sent; the outcome is not verified.',
  '撤销已记录；尚未确认停止。': 'Revocation recorded; shutdown was not verified.',
  '上次请求保留暂停；尚未确认停止。': 'The last request preserved Pause; shutdown was not verified.',
  '上次请求已核实停止；不代表当前连接状态。': 'Shutdown was verified for the last request; this is not current connection status.',
  '上次启动请求已记录；尚未核实当前就绪。': 'The last startup request was recorded; current readiness is not verified.',
  '上次请求已被取代；不代表当前连接状态。': 'The last request was superseded; this is not current connection status.',
  '上次请求被拒绝；不代表当前连接状态。': 'The last request was rejected; this is not current connection status.',
  '上次请求已阻止再次接收；先前影响仍未确认。': 'The last request was fenced against future admission; earlier effects are not verified.',
  '上次请求已放弃；未重放启动。': 'The last request was abandoned; startup was not replayed.',
  '管理员操作仍未解决；新连接保持禁用。': 'An administrator operation remains unresolved; new connections stay disabled.',
  '原生支持或操作记录已变化。未发出请求；请重新核对。': 'Native support or operation records changed. No request was sent; check again.',
  '有未解决的管理员操作。新启动保持禁用；暂停和撤销不受此限制。': 'An administrator operation is unresolved. New startup remains disabled; Pause and Revoke are not blocked by startup.',
  '正在读取此编号的回执。': 'Reading the receipt for this ID.',
  '此编号的回执未确认。未重试原操作。': 'The receipt for this ID is unconfirmed. The original action was not retried.',
  '尚未手动读取回执。': 'No manual receipt read yet.',
  '等待原生操作回执。': 'Waiting for a native operation receipt.',
  '本机已保留操作编号；尚未记录意图或确认启动。': 'The operation ID is reserved locally; intent or startup is not yet confirmed.',
  '运行意图已记录；尚未确认已启动或就绪。': 'Running intent was saved; startup and readiness are not confirmed.',
  '启动已请求；等待运行端。此历史回执不代表当前就绪。': 'Restart requested; waiting for runtime. This historical receipt does not establish current readiness.',
  '启动结果未知；不得重放任务请求。': 'The startup outcome is unknown; do not replay the task request.',
  '此安装的撤销已记录；未证实进程已停止。': 'Revocation was recorded for this installation; stopped processes are not verified.',
  '核对此操作时已证实停止；不代表当前运行端状态。': 'Shutdown was verified when this operation was checked; this is not current runtime state.',
  '此操作已被取代；不代表当前运行端状态。': 'This operation was superseded; this is not current runtime state.',
  '此操作被拒绝；不代表当前运行端状态。': 'This operation was rejected; this is not current runtime state.',
  '此编号已被禁止再次接收；先前影响不由此证明。': 'This ID is fenced against future admission; its earlier effects are not established by this receipt.',
  '此操作已放弃；未重放启动。': 'This operation was abandoned; startup was not replayed.',
  '此操作已恢复为暂停；未重放启动，不代表进程已停止。': 'This operation recovered to paused; startup was not replayed and stopped processes are not implied.',
  '没有已核实的原生进度。': 'No verified native progress.',
  '正在完整校验运行端': 'Verifying the complete installed runtime',
  '正在校验受控操作': 'Verifying the protected control action',
  '正在等待运行端': 'Waiting for runtime',
  '正在等待停止证据': 'Waiting for shutdown evidence',
  '进度阶段已收尾（不代表成功）': 'Progress phase settled (not proof of success)',
  '已校验文件': 'Verified files',
  '秒': 'seconds',
  '普通权限桥接注册': 'Standard bridge registration',
  '普通权限 MCP 连接': 'Standard MCP connection',
  '普通权限连接暂停': 'Standard connection pause',
  '检查普通权限连接': 'Check standard connection',
  '断开并暂停普通权限连接': 'Disconnect and pause standard connection',
  '重连普通权限连接': 'Reconnect standard connection',
  '恢复普通权限 MCP 的远程访问？此操作不会重连管理员连接，也不会更改对话授权。': 'Restore remote access to the standard MCP connection? This does not reconnect the administrator runtime or change chat grants.',
  '断开普通权限 MCP 并保留暂停？管理员连接和提示词调度不会暂停。': 'Disconnect the standard MCP connection and keep it paused? This does not pause the administrator runtime or prompt scheduling.',
  '浏览器重开时恢复已授权的管理员连接': 'Restore the authorized administrator connection when Chrome reopens',
  '此选项不安装或授权运行端，不启动首次连接，也不解除本机暂停。关闭此选项不会取消已受理的启动或暂停现有连接；需要停止时请使用断开并暂停。': 'This does not install or authorize the runtime, start a first connection, or clear a local pause. Turning it off does not cancel an accepted startup or pause an existing connection; use Disconnect and pause to stop.',
  '最近检查时，本机运行端报告就绪。尚未验证网页工具授权。': 'The local runtime reported ready at the last check. Chat tool access is not verified.',
  '本机运行端未观测到就绪。': 'Local runtime readiness was not observed.',
  '未收到有效的管理员状态回执。': 'No valid administrator status response.',
  '尚未核对管理员状态。': 'Administrator status has not been checked.',
  '无法保存管理员恢复选项。': 'Could not save the administrator recovery preference.',
  '远程设备': 'Remote device',
  '当前设备': 'Selected device',
  '返回本机': 'Return to this device',
  '设备选择无效': 'Invalid device selection',
  '远程设备登记尚未发布。已在本机登记的目标可使用安装器提供的设备链接选择；此页面不接收主机、密钥或 SSH 命令。': 'Remote enrollment is not released. A locally enrolled target can be selected using an installer-provided device link; this page never accepts hosts, keys, or SSH commands.',
  '安装指南': 'Installation guide',
  '请从已校验并解压的 Windows 安装包中运行命令。不需要 Agent Continue EXE/MSI 安装器或管理员提权；只有浏览器管理模式注册本机控制桥。': 'Run the setup command from a verified, extracted Windows bundle. No Agent Continue EXE/MSI installer or administrator elevation is required. Only browser-managed mode registers the local bridge.',
  'Windows 命令安装与本机控制': 'Windows command setup and local controls',
  '使用 PowerShell 或 CMD 引导安装。安装后可按需使用临时本机地址和配对码打开控制面板。': 'Use the guided PowerShell or CMD setup. After setup, you can open controls with a temporary local address and pairing code.',
  '连接 ChatGPT 或 Dot': 'Connect ChatGPT or Dot',
  '按托管连接步骤单独配置工具并为选定的对话授权。本机安装或配对不会授予对话访问权限。': 'Follow the hosted connection steps to configure tools and authorize the chosen conversation separately. Local setup or pairing does not grant chat access.',
  '浏览器权限': 'Browser permission',
  '原生桥接注册': 'Native bridge registration',
  'MCP 连接': 'MCP connection',
  '手动暂停': 'Manual pause',
  '设备操作': 'Device operation',
  '操作编号': 'Operation ID',
  '最近有效观测': 'Last valid observation',
  '未知': 'Unknown',
  '尚未检查': 'Not checked',
  '尚无回执': 'No receipt',
  '无': 'None',
  '尚无观测': 'No observation',
  '尚未检查设备状态。': 'Device status has not been checked.',
  '检查状态': 'Check status',
  '断开并暂停': 'Disconnect and pause',
  '重新连接': 'Reconnect',
  '可选的原生桥接': 'Optional native bridge',
  '独立管理和临时本机配对不需要原生消息权限。使用浏览器管理模式时，请先注册本机控制桥，再授予此权限。': 'Standalone mode and temporary local pairing do not need native messaging. For browser-managed mode, register the local bridge before granting this permission.',
  '原生消息权限允许扩展联系单独安装的本机控制桥。重新连接会恢复 MCP 远程访问；断开并暂停会中断该访问。此权限不会安装控制桥，也不会授予任何对话工具权限。': 'Native messaging permission lets the extension contact a separately installed local bridge. Reconnecting restores MCP remote access; disconnecting and pausing interrupts that access. This permission neither installs the bridge nor grants tools to any chat.',
  '我理解本机控制及恢复远程访问的风险，并同意请求可选的原生消息权限。': 'I understand the risks of local control and restoring remote access, and consent to requesting optional native messaging permission.',
  '允许本机控制桥访问': 'Allow local bridge access',
  '原生主机标识': 'Native host identity',
  '扩展标识': 'Extension ID',
  '对话与设备边界': 'Chat and device boundaries',
  'Dot 与普通 ChatGPT 对话使用相同的设备控制边界。设备操作独立于提示词调度；不会开始、暂停或更改任何调度任务，也不会更改对话授权。': 'Dot and ordinary ChatGPT chats have the same device-control boundary. Device actions are separate from prompt scheduling: they do not start, pause, or change scheduled jobs or change chat grants.',
  '对话中的工具可用性与审批仍由对应平台管理。这里的回执只反映控制桥报告的有限状态，不证明远端访问或工具授权成功。远程管理接线是未发布源码候选，尚未进行真实 SSH 或登录恢复验收。': 'Tool availability and approval remain with each chat platform. Receipts here reflect only bounded state reported by the bridge, not successful remote access or tool authorization. Remote management wiring is an unreleased source candidate without real SSH or login-recovery acceptance.',
  '取消': 'Cancel',
  '确认操作': 'Confirm action',
  '已授权': 'Granted',
  '未授权': 'Not granted',
  '未注册': 'Not registered',
  '桥接可响应': 'Bridge reachable',
  '已就绪': 'Ready',
  '已断开': 'Disconnected',
  '已暂停': 'Paused',
  '未暂停': 'Not paused',
  '进行中，尚未完成': 'In progress, not complete',
  '仍在执行，结果未知': 'Still running, outcome unknown',
  '已收尾，不代表成功': 'Settled, not proof of success',
  '未执行': 'Not executed',
  '结果未确认': 'Outcome unconfirmed',
  '设备操作待完成或结果未确认。只可检查状态；普通状态回执不会解除锁定。': 'A device operation is pending or unconfirmed. Only status checks are available; a generic status receipt will not release the lock.',
  '连接操作待确认。暂停仍可使用；不会重试连接或清除原操作记录。': 'A connection operation is unconfirmed. Pause remains available; reconnect will not be retried and the original record is retained.',
  '本机操作记录不可用。控制保持锁定，请在本机核实。': 'The local operation record is unavailable. Controls remain locked; verify locally.',
  '安全的多页面锁定不可用。只可检查状态。': 'Safe multi-page locking is unavailable. Only status checks are available.',
  '已获得浏览器权限。尚未检查原生控制桥；权限不代表安装成功。': 'Browser permission granted. The native bridge has not been checked; permission is not proof of installation.',
  '浏览器权限未获批准。未联系原生控制桥。': 'Browser permission was not granted. The native bridge was not contacted.',
  '无法请求浏览器权限。此构建或浏览器可能不支持可选的原生访问。': 'Cannot request browser permission. This build or browser may not support optional native access.',
  '检查状态需要浏览器权限；未弹出权限申请，也未联系原生控制桥。': 'Checking status requires browser permission; no permission prompt or native bridge request was sent.',
  '正在检查状态；不会重试。': 'Checking status; no retries.',
  '正在发送设备操作；尚未确认完成。': 'Sending the device action; completion is not confirmed.',
  '收到本机桥接的有限状态回执；不代表对话授权或远端访问成功。': 'Received bounded state from the local bridge; this does not establish chat grants or successful remote access.',
  '原生桥接拒绝了请求；未确认设备操作结果。': 'The native bridge rejected the request; no device action outcome is confirmed.',
  '原生主机未注册。浏览器权限与本机安装是独立步骤。': 'The native host is not registered. Browser permission and local installation are separate steps.',
  '找不到桥接': 'Bridge not found',
  'Chrome/Edge 找不到当前账户的本机桥接。重新安装前，请打开安装指南核对现有设置。': 'Chrome or Edge could not find the local bridge for the current account. Open the Installation guide to check the existing setup before reinstalling.',
  '请求超时。结果未知；不会自动重试或重新连接。': 'The request timed out. The outcome is unknown; there is no automatic retry or reconnect.',
  '响应未通过协议或关联校验。状态和操作结果仍未知。': 'The response failed protocol or correlation checks. State and action outcome remain unknown.',
  '无法联系原生控制桥。原因未知，不能据此判断已安装或已断开。': 'Cannot contact the native bridge. The cause is unknown; this does not establish installation or disconnection.',
  '未收到与待处理操作匹配的完成回执。保持锁定，不会自动重试。': 'No matching completion receipt was received for the pending action. Controls stay locked; no automatic retry.',
  '本机协调或存储不可用。未发起新的设备操作；既有操作仍需核实。': 'Local coordination or storage is unavailable. No new device action was started; existing actions still need verification.',
  '语言设置保存失败。': 'The language preference could not be saved.',
  '重新连接会恢复选定设备 MCP 的远程访问。此操作不会更改 Dot 或普通对话的工具授权。是否继续？': 'Reconnecting restores remote access to the selected device\'s MCP. It does not change tool grants in Dot or ordinary chats. Continue?',
  '断开并暂停会中断选定设备 MCP 的远程访问并保留手动暂停。此操作不会暂停提示词调度或更改对话授权。是否继续？': 'Disconnecting and pausing interrupts remote MCP access for the selected device and preserves manual pause. It does not pause prompt scheduling or change chat grants. Continue?',
  '已准备的命令': 'Prepared command',
  '命令 SHA-256': 'Command SHA-256',
  '核对命令引用': 'Check command reference',
  '撤销待执行命令': 'Revoke pending command',
  '确认撤销': 'Confirm revocation',
  '撤销会阻止此引用的后续执行，但不会停止已被接收的命令，也不会更改任何对话权限。': 'Revocation blocks future execution of this reference. It does not stop a command that has already been admitted or change any chat grants.',
  '已准备，尚无接收回执。': 'Prepared; no admission receipt was found.',
  '引用已过期。': 'The reference has expired.',
  '此引用已由设备所有者撤销。': 'This reference has been revoked by the device owner.',
  '已接收，执行结果未确认。': 'Admitted; execution outcome unconfirmed.',
  '执行端报告了结果，未核对实际效果。': 'The provider reported a result; actual effects were not verified.',
  '执行端报告了错误，实际效果未知。': 'The provider reported an error; actual effects are unknown.',
  '本机回执不可用，无法判断执行状态。': 'The local receipt is unavailable; execution state is unknown.',
  '无法核实结果。未自动重试。': 'The outcome could not be verified. No automatic retry was attempted.',
  '等待本机回执。': 'Waiting for the local receipt.',
  '先核实当前设备状态。': 'Check the current device status first.',
};
const t = createTranslator(catalog);
const $ = id => document.getElementById(id);
const text = (id, value) => { $(id).textContent = value; };
const feedbackKeys = {
  'not-checked': '尚未检查设备状态。',
  'permission-granted': '已获得浏览器权限。尚未检查原生控制桥；权限不代表安装成功。',
  'permission-denied': '浏览器权限未获批准。未联系原生控制桥。',
  'permission-unavailable': '无法请求浏览器权限。此构建或浏览器可能不支持可选的原生访问。',
  'permission-required': '检查状态需要浏览器权限；未弹出权限申请，也未联系原生控制桥。',
  checking: '正在检查状态；不会重试。',
  'requesting-mutation': '正在发送设备操作；尚未确认完成。',
  observed: '收到本机桥接的有限状态回执；不代表对话授权或远端访问成功。',
  rejected: '原生桥接拒绝了请求；未确认设备操作结果。',
  'host-absent': '原生主机未注册。浏览器权限与本机安装是独立步骤。',
  timeout: '请求超时。结果未知；不会自动重试或重新连接。',
  'invalid-response': '响应未通过协议或关联校验。状态和操作结果仍未知。',
  transport: '无法联系原生控制桥。原因未知，不能据此判断已安装或已断开。',
  unconfirmed: '未收到与待处理操作匹配的完成回执。保持锁定，不会自动重试。',
  'local-unavailable': '本机协调或存储不可用。未发起新的设备操作；既有操作仍需核实。',
};
const operationKeys = { 'in-progress': '进行中，尚未完成', 'unknown-running': '仍在执行，结果未知', settled: '已收尾，不代表成功', 'not-executed': '未执行', unknown: '结果未确认' };
const browserManagedActionKeys = {
  status: '检查普通权限连接',
  'repair-saved-connection': '修复已保存连接',
  'disconnect-and-pause': '断开并暂停普通权限连接',
  reconnect: '重连普通权限连接',
};
const browserManagedRiskKeys = {
  'disconnect-and-pause': '断开普通权限 MCP 并保留暂停？管理员连接和提示词调度不会暂停。',
  'repair-saved-connection': '修复只恢复已保存为运行且当前未暂停的连接，不会解除暂停或撤销，也不会授予对话权限。',
  reconnect: '恢复普通权限 MCP 的远程访问？此操作不会重连管理员连接，也不会更改对话授权。',
};
let pendingAction = null, pendingOfficialAction = null, languageError = false;
let runtimeDiagnostic = null, runtimeDiagnosticBusy = false, runtimeDiagnosticSequence = 0, runtimeDiagnosticStale = false;
let runtimeDiagnosticPromise = null, runtimeDiagnosticPromiseAudited = false;
let runtimeDiagnosticFeedback = '尚未检查 MCP 与隧道。';
let turnkeyBusy = false, turnkeyFeedback = '请先勾选上方风险同意后再运行快速配置。', turnkeySummaryItems = [];
let turnkeyShowSetupGuide = false;
let officialTunnelDiagnostic = null, officialTunnelDiagnosticBusy = false, officialTunnelDiagnosticSequence = 0, officialTunnelDiagnosticStale = false;
let officialMcpToolsDiagnostic = null, officialMcpToolsBusy = false, officialMcpToolsSequence = 0;
let officialTunnelDiagnosticFeedback = '尚未检查现有 MCP 与官方隧道。';
let officialDoctorDiagnostic = null, officialDoctorBusy = false, officialDoctorSequence = 0;
let officialDoctorFeedback = '尚未运行官方 doctor。';
let officialMaintenanceFeedbackKey = '';
const OFFICIAL_AUTO_REPAIR_KEY = 'officialRuntimeAutoRepairV1';
const OFFICIAL_FLEET_AUTO_REPAIR_KEY = 'officialFleetAutoRepairV1';
const OFFICIAL_REPAIR_BLOCK_KEY = 'officialRuntimeRepairBlockedV1';
let officialFleetDiagnostic = null, officialFleetBusy = false, officialFleetSequence = 0;
let officialFleetAutoRepairEnabled = false;
let officialFleetFeedbackArgs = ['尚未扫描多账号隧道列表。'];
const OFFICIAL_RECOVERY_LOCK_NAME = 'agent-continue-official-recovery-v1';
const OFFICIAL_ACTION_BUTTON_IDS = {
  adopt: 'officialRuntimeAdopt',
  repair: 'officialRuntimeRepair',
  revoke: 'officialRuntimeRevoke',
  'enable-recovery': 'officialEnableAutoRecovery',
  'upgrade-mcp': 'officialUpgradeFullMcp',
};
const validOfficialRepairBlock = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === 3 && typeof value.id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value.id) &&
  value.action === 'repair' && value.status === 'unknown';
let observedRuntimeHost = null;
let observedOfficialHost = null, officialFallbackUsed = false, officialTunnelDiagnosticPromise = null;
let officialRecoveryMutex = Promise.resolve();
const selfWrittenRepairIds = new Set(), selfClearedRepairIds = new Set();
let selfClearingMalformedCount = 0, lastKnownRepairBlockPresent = false;
let officialAutoRepairEnabled = false, officialAutoRepairLoaded = false, officialAutoRepairPreferenceFailed = false;
let officialControlBusy = false, officialControlSequence = 0, officialOperation = null, officialOperationStorageReady = false, officialOperationSaveFailed = false;
let officialLastRepairAt = 0, officialLastPollAt = 0, officialControlFeedback = '尚未更改官方运行时。';
const officialActionLabels = {
  adopt: '启用现有官方运行时',
  repair: '修复官方运行时',
  revoke: '撤销官方运行时设备访问',
  'enable-recovery': '开启开机与浏览器自动恢复',
  'upgrade-mcp': '升级为内置完整 Windows 控制 MCP',
};
const officialActionRisk = {
  adopt: '启用会绑定当前用户已有的官方 profile，并明确恢复设备访问；不会创建隧道或授予对话权限。是否继续？',
  repair: '修复只复用已绑定的 profile、隧道编号、MCP 命令和设备端密钥引用；不会解除撤销或授予对话权限。是否继续？',
  revoke: '撤销会禁止此官方运行时的后续设备访问，并停止当前活动隧道、中断 Dot 的设备调用；不会暂停提示词调度或更改对话授权。是否继续？',
  'enable-recovery': '将按需绑定当前用户的官方 profile，开启浏览器的重启/开机后自动修复开关，并在未启用时配置当前用户登录后恢复（优先 AtLogon 计划任务，若被拒则用精确 Startup 快捷方式），并在隧道未就绪时尝试修复；不会创建新隧道、请求管理员提权或修改提示词调度/对话授权。是否继续？',
  'upgrade-mcp': '升级会将当前已启用官方 profile 备份为 .yaml.bak，切换为内置完整当前用户 Windows 控制 MCP，开启 409 初始化开关并重连隧道；不会更改提示词调度或对话授权。升级后请在 ChatGPT 插件页对现有连接点击刷新。是否继续？',
};
let officialStartupDiagnostic = null, officialStartupDiagnosticBusy = false, officialStartupDiagnosticSequence = 0, officialStartupDiagnosticStale = false;
let officialStartupDiagnosticPromise = null;
let officialStartupControlBusy = false, officialStartupControlSequence = 0, officialStartupOperation = null;
let officialStartupJournalReady = false, officialStartupJournalSequence = 0;
let officialStartupControlFeedback = '尚未检查登录恢复。', pendingOfficialStartupAction = null;
const officialStartupActionLabels = { enable: '启用登录恢复', disable: '停用登录恢复' };
const officialStartupActionRisk = {
  enable: '启用会优先为当前用户创建 AtLogon 计划任务，以 Interactive、Limited 权限运行登录助手；若 Windows 拒绝创建任务，则使用当前用户 Startup 文件夹中的精确快捷方式。复用已绑定 profile，不请求管理员提权、不更改设备访问或提示词调度。是否继续？',
  disable: '停用会阻止登录助手下次自动运行，停用匹配的计划任务，并只移除精确拥有的 Startup 快捷方式；不会撤销设备访问或暂停提示词调度。是否继续？',
};
const officialStartupLabelKeys = {
  enabled: '已启用', disabled: '已停用', 'not-configured': '未配置', invalid: '无效',
  ready: '就绪', 'not-observed': '未观测', conflict: '冲突', unknown: '未知',
  'task-scheduler': '计划任务方式', 'startup-folder': 'Startup 文件夹方式', none: '无',
  valid: '有效', missing: '缺失', bound: '已绑定', 'not-adopted': '未绑定', revoked: '已撤销', drift: '已漂移',
  current: '当前', mismatch: '不匹配',
};
const RUNTIME_AUTO_REPAIR_KEY = 'deviceRuntimeAutoRepairV1';
let runtimeAutoRepairEnabled = false, runtimeAutoRepairLoaded = false, runtimeRepairBusy = false;
let runtimeLastRepairAt = 0, runtimeRepairPreferenceFailed = false;
const runtimeLabelKeys = {
  verified: '已验证', invalid: '无效', configured: '已配置', missing: '未配置',
  ready: '就绪', running: '运行中', stopped: '已停止', ambiguous: '多实例歧义', unknown: '未知', stale: '过期', unreachable: '不可达',
  idle: '未观测到发现流程', failed: '失败', 'not-observed': '未观测', 'not-configured': '未配置',
};
async function ensureFullTabView() {
  if (typeof globalThis.chrome?.tabs?.getCurrent !== 'function' ||
      typeof globalThis.chrome?.tabs?.create !== 'function' ||
      globalThis.top !== globalThis.window) return false;
  let currentTab = null;
  try { currentTab = await globalThis.chrome.tabs.getCurrent(); } catch { return false; }
  if (currentTab) return false;
  try {
    const created = await globalThis.chrome.tabs.create({ url: globalThis.location.href });
    if (Number.isInteger(created?.id)) {
      globalThis.close?.();
      return true;
    }
  } catch {}
  return false;
}

async function startDevicesPage() {
const initialParams = new URL(globalThis.location.href).searchParams;
const accounts = initialParams.getAll('account');
const accountHint = accounts.length === 1 && ['current', 'administrator'].includes(accounts[0]) &&
  initialParams.getAll('mode').length === 1 && initialParams.get('mode') === 'browser-managed' &&
  Array.from(initialParams.keys()).length === 2 ? accounts[0] : undefined;
// Consume only a valid presentation hint; privileged senders still require the exact canonical URL.
if (accountHint && location.pathname === '/devices.html') {
  try { globalThis.history?.replaceState(globalThis.history.state, '', location.pathname + '?mode=browser-managed' + location.hash); }
  catch { /* A noncanonical URL remains ineligible for control. */ }
}
const params = new URL(globalThis.location.href).searchParams;
const targets = params.getAll('target'), modes = params.getAll('mode');
const browserManaged = modes.length === 1 && modes[0] === 'browser-managed' && Array.from(params.keys()).length === 1;
const validSelection = browserManaged || modes.length === 0 &&
  (targets.length === 0 || targets.length === 1 && /^[a-f0-9]{64}$/.test(targets[0]));
const target = validSelection && targets.length ? targets[0] : null;
let selectedAccount = accountHint ?? 'current', accountSelectionMade = false;
function renderAccountSurface() {
  const administrator = browserManaged && selectedAccount === 'administrator';
  $('account-selector').hidden = !browserManaged;
  $('account-current').checked = !administrator;
  $('account-administrator').checked = administrator;
  $('standard-controls').hidden = administrator;
  $('device-diagnostics').hidden = administrator;
  $('prepared-account-scope').hidden = administrator;
  $('administrator-controls').hidden = !administrator;
  $('administrator-control-panel').hidden = !administrator || !adminPauseRoute();
}
const scope = deviceScope(target, browserManaged);
const controller = createDeviceController({ runtime: validSelection ? globalThis.chrome?.runtime : undefined,
  permissions: globalThis.chrome?.permissions, storage: validSelection ? globalThis.chrome?.storage?.local : undefined,
  locks: navigator.locks, target, browserManaged, onChange: () => render() });
const adminStorage = globalThis.chrome?.storage?.local;
const officialStartupJournal = createOfficialStartupJournal({ storage: adminStorage, locks: navigator.locks });
let adminStatus, adminReadBusy = false, adminRestore, adminSaveBusy = false, adminSaveFailed = false;
let adminRevision = 0, adminPermissionRefreshing = false, adminPermissionUnverified = false;
let adminStatusReadRevision = 0;
let adminGuidedBusy = false, adminGuidedEpoch = 0, adminGuidedNote;
let adminPauseRevision = 0, adminPauseBusy = false, adminPauseResult;
let adminPauseRecord, adminPauseStorageReady, adminPauseStorageRevision = 0;
let adminPauseSubmitting = false, adminPauseRequestNote;
let adminPauseReconciling = false, adminPauseReconcileNote, adminPauseHasReadback = false;
let adminPauseFollowup, adminPauseActionRevision = 0;
const adminPauseLabels = {
  unconfirmed: '该操作没有可核实的暂停回执。未重新发起暂停。',
  'pause-recorded': '该操作的暂停已记录，未证实已停止。',
  stopped: '核实该操作时，受管管理员运行端未在运行；这不是当前连接状态。',
  superseded: '此暂停已被取代，未应用于原目标。这不是当前连接状态。',
  fenced: '此暂停编号不能再次被接收。其先前影响未知。这不是当前连接状态。',
};
const adminPauseRequestLabels = {
  requested: '已请求管理员暂停，但未核实是否停止。请查询操作回执。',
  cancelled: '管理员暂停请求已取消。仍可查询操作回执。',
  unconfirmed: '管理员暂停请求的结果未确认。若有操作编号，请查询回执。',
};
const adminPauseReconcileLabels = {
  requested: '已请求在本机启动核对，但尚未核实防重放结果。请查询该操作的回执。',
  cancelled: '已取消核对所需的 Windows 授权。请查询该操作的回执。',
  unconfirmed: '核对是否在本机启动尚未确认。请查询该操作的回执。',
};
const adminPauseId = () => {
  const value = $('administrator-pause-id').value;
  return value.length === 32 && /^[0-9a-f]{32}$/.test(value) ? value : null;
};
const adminPauseRoute = () => browserManaged && location.pathname === '/devices.html' &&
  location.search === '?mode=browser-managed' && window.top === window && !globalThis.chrome?.extension?.inIncognitoContext;
const administratorPermitted = state => !adminPermissionRefreshing && !adminPermissionUnverified && state.permission === 'granted';
const canRequestAdminPause = state => adminPauseRoute() && administratorPermitted(state) &&
  adminPauseStorageReady && !adminPauseSubmitting && !adminPauseBusy && !adminPauseReconciling;
const adminPauseReconcileId = () => adminPauseStorageReady && !adminPauseHasReadback &&
  adminPauseRecord && adminPauseRecord.outcome !== 'cancelled' ? adminPauseRecord.operationId : undefined;

function cancelAdministratorPauseFollowup() {
  const followup = adminPauseFollowup;
  adminPauseFollowup = undefined;
  if (!followup) return;
  clearTimeout(followup.timer);
  followup.cancelRead?.();
}

function interruptAdministratorPauseFollowup(event) {
  if (event?.target?.closest?.('#account-selector') || ['account-current', 'account-administrator'].includes(event?.target?.id)) return;
  adminPauseActionRevision++;
  cancelAdministratorPauseFollowup();
}

function currentAdministratorPauseFollowup(followup) {
  return adminPauseFollowup === followup && Date.now() < followup.deadline &&
    followup.revision === adminRevision && followup.storageRevision === adminPauseStorageRevision &&
    followup.inputRevision === adminPauseRevision && followup.href === location.href &&
    adminPauseRoute() && administratorPermitted(controller.getState()) && adminPauseStorageReady &&
    followup.operationId === adminPauseRecord?.operationId && followup.operationId === adminPauseId();
}

function setAdministratorPauseRecord(record, selectLatest = false) {
  const input = $('administrator-pause-id');
  const previousId = adminPauseRecord?.operationId;
  const nextId = record?.operationId;
  if (nextId !== previousId) {
    if (adminGuidedBusy) {
      adminGuidedEpoch++;
      adminGuidedNote = '连接准备已取消，保留你的暂停选择。';
    }
    adminPauseRequestNote = adminPauseReconcileNote = undefined;
    adminPauseHasReadback = false;
    if ($('administrator-pause-dialog').open) $('administrator-pause-dialog').close();
    if ($('administrator-pause-reconcile-dialog').open) $('administrator-pause-reconcile-dialog').close();
  }
  adminPauseRecord = record;
  if ((selectLatest && nextId) || !input.value || input.value === previousId) {
    const nextValue = nextId ?? '';
    if (input.value !== nextValue) {
      input.value = nextValue;
      adminPauseRevision++;
      adminPauseResult = undefined;
    }
  }
}

function observeAdministratorPauseRecord(saved, selectLatest) {
  const record = adminBrowserPauseRecord(saved);
  adminPauseStorageReady = saved === undefined || record !== null;
  setAdministratorPauseRecord(record, selectLatest);
}

async function loadAdministratorPauseRecord(selectLatest = false) {
  const revision = ++adminPauseStorageRevision;
  try {
    const saved = (await adminStorage.get([ADMIN_BROWSER_PAUSE_LAST]))[ADMIN_BROWSER_PAUSE_LAST];
    if (revision !== adminPauseStorageRevision) return;
    observeAdministratorPauseRecord(saved, selectLatest);
  } catch {
    if (revision !== adminPauseStorageRevision) return;
    adminPauseStorageReady = false;
  }
  render();
}

async function adminPausePermitted(revision) {
  try {
    return await chrome.permissions.contains({ permissions: ['nativeMessaging'] }) &&
      revision === adminRevision && adminPauseRoute() && administratorPermitted(controller.getState());
  } catch { return false; }
}

function renderAdministrator(state) {
  if (!browserManaged) return;
  const granted = administratorPermitted(state);
  $('administrator-check').disabled = !granted || adminReadBusy;
  $('administrator-restore').checked = adminRestore === true;
  $('administrator-restore').disabled = adminSaveBusy || typeof adminRestore !== 'boolean' ||
    !(adminRestore || granted && adminStatus);
  const pauseAllowed = canRequestAdminPause(state);
  $('administrator-pause').disabled = !pauseAllowed;
  if (!pauseAllowed && $('administrator-pause-dialog').open) $('administrator-pause-dialog').close();
  const reconcileVisible = adminPauseRoute() && granted && Boolean(adminPauseReconcileId());
  const reconcileAllowed = reconcileVisible && pauseAllowed;
  $('administrator-pause-reconcile').hidden = !reconcileVisible;
  $('administrator-pause-reconcile').disabled = !reconcileAllowed;
  if (!reconcileAllowed && $('administrator-pause-reconcile-dialog').open) $('administrator-pause-reconcile-dialog').close();
  const reconcileFeedback = adminPauseReconciling ? '正在请求防重放。尚未核实结果。' : adminPauseReconcileNote;
  $('administrator-pause-reconcile-feedback').hidden = !reconcileVisible || !reconcileFeedback;
  text('administrator-pause-reconcile-feedback', reconcileFeedback ? t(reconcileFeedback) : '');
  const latestPauseFeedback = adminPauseStorageReady && !adminPauseBusy && !adminPauseReconciling && adminPauseRecord &&
    adminPauseId() === adminPauseRecord.operationId && adminPauseResult !== 'unconfirmed' ? adminPauseLabels[adminPauseResult] : undefined;
  const requestFeedback = adminPauseSubmitting ? '正在请求管理员暂停。尚未核实结果。' : latestPauseFeedback ?? adminPauseRequestNote ??
    (adminPauseStorageReady === false ? '无法读取上次管理员暂停记录。' : adminPauseRequestLabels[adminPauseRecord?.outcome]);
  $('administrator-pause-request-feedback').hidden = !granted || !requestFeedback;
  text('administrator-pause-request-feedback', requestFeedback ?
    (adminPauseSubmitting || latestPauseFeedback ? '' : t('上次暂停记录（非当前连接状态）：') + ' ') + t(requestFeedback) : '');
  $('administrator-pause-id').disabled = adminPauseSubmitting || adminPauseReconciling;
  $('administrator-pause-check').disabled = !adminPauseRoute() || !granted || !adminPauseId() ||
    adminPauseBusy || adminPauseSubmitting || adminPauseReconciling;
  $('administrator-pause-feedback').hidden = !granted || (!adminPauseBusy && !adminPauseResult);
  text('administrator-pause-feedback', adminPauseBusy ? t('正在查询管理员暂停回执。') : adminPauseResult ? t(adminPauseLabels[adminPauseResult]) : '');
  text('administrator-status', t(adminSaveFailed ? '无法保存管理员恢复选项。' :
    !granted || adminStatus === undefined ? '尚未核对管理员状态。' :
      adminStatus === null ? '未收到有效的管理员状态回执。' :
        adminStatus.state === 'ready' ? '最近检查时，本机运行端报告就绪。尚未验证网页工具授权。' :
          '本机运行端未观测到就绪。'));
  renderAdministratorControls(state);
}

async function loadAdministratorPreference() {
  try { adminRestore = (await adminStorage.get([ADMIN_BROWSER_RESTORE]))[ADMIN_BROWSER_RESTORE] === true; }
  catch { adminRestore = undefined; }
  render();
}

const adminControlActions = ['connect', 'resume-saved', 'revoke'];
const adminControlActionKeys = {
  connect: '连接管理员运行端', 'resume-saved': '重连已保存的管理员连接', revoke: '撤销此安装的管理员授权',
  reconcile: '恢复核对此操作', fence: '阻止此编号再次接收',
};
const adminControlElements = { connect: 'administrator-connect', 'resume-saved': 'administrator-reconnect', revoke: 'administrator-revoke' };
const adminControlTerminal = new Set(['launch-requested', 'revocation-recorded', 'stopped', 'superseded', 'rejected', 'fenced', 'abandoned', 'recovered-paused']);
const adminControlStateKeys = {
  unconfirmed: '等待原生操作回执。', reserved: '本机已保留操作编号；尚未记录意图或确认启动。',
  'intent-saved': '运行意图已记录；尚未确认已启动或就绪。',
  'launch-requested': '启动已请求；等待运行端。此历史回执不代表当前就绪。',
  'launch-unconfirmed': '启动结果未知；不得重放任务请求。',
  'revocation-recorded': '此安装的撤销已记录；未证实进程已停止。',
  stopped: '核对此操作时已证实停止；不代表当前运行端状态。',
  superseded: '此操作已被取代；不代表当前运行端状态。', rejected: '此操作被拒绝；不代表当前运行端状态。',
  fenced: '此编号已被禁止再次接收；先前影响不由此证明。', abandoned: '此操作已放弃；未重放启动。',
  'recovered-paused': '此操作已恢复为暂停；未重放启动，不代表进程已停止。',
};
const adminControlOutcomeKeys = {
  requested: '此操作已请求。尚未核实实际效果；请查询同一编号的回执。',
  cancelled: 'Windows 请求已取消。仍可查询同一编号的回执。',
  unconfirmed: '请求结果未确认。已保留记录；不会重试或生成新编号。',
};
const adminControlSummaryOutcomes = {
  requested: '管理员请求已发送；尚未核实结果。',
  cancelled: 'Windows 授权已取消；操作结果仍未确认，不会自动重试。',
  unconfirmed: '管理员操作结果未确认；不会自动重试。',
};
const adminControlSummaryStates = {
  'launch-requested': '上次启动请求已记录；尚未核实当前就绪。',
  'revocation-recorded': '撤销已记录；尚未确认停止。',
  'recovered-paused': '上次请求保留暂停；尚未确认停止。',
  stopped: '上次请求已核实停止；不代表当前连接状态。',
  superseded: '上次请求已被取代；不代表当前连接状态。',
  rejected: '上次请求被拒绝；不代表当前连接状态。',
  fenced: '上次请求已阻止再次接收；先前影响仍未确认。',
  abandoned: '上次请求已放弃；未重放启动。',
};
const adminControlRiskKeys = {
  connect: '连接可能解除本机暂停并请求管理员运行端启动。确认后需要本机 Windows 授权；启动请求不代表已就绪，也不授予对话工具权限。',
  'resume-saved': '重连仅恢复已保存为运行且仍获授权的安装，不会解除暂停或撤销，也不会自动改为连接。确认后需要本机 Windows 授权。',
  revoke: '撤销会禁止此安装后续管理员连接，与代次及当前就绪状态无关。确认后需要本机 Windows 授权。撤销标记不证明进程已停止，也不会更改普通连接、调度或对话授权。',
  reconcile: '恢复核对需要本机 Windows 授权，仅核对此安装的同一操作编号；可能通过放弃或保留暂停来降低权限，绝不会重放启动或任务请求。结果仍需查询回执。',
  fence: '防重放需要本机 Windows 授权，仅阻止此编号再次接收，不会重试原操作、创建新目标或证明先前操作从未执行。结果仍需查询回执。',
};
let adminControlSupports = {}, adminControlSupportBusy = false, adminControlJournalReady = false;
let adminControlKnownRevoke, adminControlRevokeCached = false;
let adminControlRecords = [], adminControlJournalRevision = 0, adminControlSelectionRevision = 0;
let adminControlSelected = '', adminControlReadBusy = false, adminControlReceipt;
let adminControlOptionsSignature;
let adminControlReview, adminControlNote, adminControlStartupUnknown = false;
let adminControlSummaryNote;
let adminStartupFollowup, adminStartupFollowupRevision = 0;
let adminRevokePreparing = false;
const adminControlWrites = new Set();
const adminControlKey = record => record ? record.bundleSha256 + ':' + record.operationId : '';
const selectedAdminControl = () => adminControlRecords.find(record => adminControlKey(record) === adminControlSelected);
// Progress polling does not supersede an attempt; changed operation identities or outcomes do.
const administratorControlSummarySnapshot = () => JSON.stringify([adminControlJournalReady, adminControlRecords.map(record =>
  [adminControlKey(record), record.control, record.target, record.createdAt, record.state, record.outcome])]);
function setAdministratorControlNote(note, snapshot = administratorControlSummarySnapshot()) {
  adminControlNote = note;
  adminControlSummaryNote = note && snapshot === administratorControlSummarySnapshot() ? { note, snapshot } : undefined;
}
function administratorControlReference() {
  if (adminControlSelected !== 'manual') return selectedAdminControl();
  const bundleSha256 = $('administrator-control-reference-bundle').value;
  const operationId = $('administrator-control-reference-id').value;
  const control = $('administrator-control-reference-action').value;
  return /^[0-9a-f]{64}$/.test(bundleSha256) && /^[0-9a-f]{32}$/.test(operationId) && adminControlActions.includes(control) ?
    { bundleSha256, operationId, control } : null;
}
const sameAdminControl = (a, b) => Boolean(a && b && a.bundleSha256 === b.bundleSha256 &&
  a.operationId === b.operationId && a.control === b.control);
const sameAdminSupport = (a, b) => Boolean(a && b && ['control', 'state', 'bundleSha256', 'target', 'ownerState', 'eligible'].every(key => a[key] === b[key]));
const unsettledAdminControl = record => !adminControlTerminal.has(record.state);
const recoverableAdminControl = (record, kind) => unsettledAdminControl(record) ||
  kind === 'reconcile' && record.control === 'revoke' && record.state === 'revocation-recorded';

function closeAdministratorControlReview() {
  adminControlReview = undefined;
  if ($('administrator-control-dialog').open) $('administrator-control-dialog').close();
}

function observeAdministratorControlJournal(saved, prefer) {
  const journal = administratorControlJournal(saved);
  const previousRevokes = new Set(adminControlRecords.filter(record => record.control === 'revoke')
    .map(record => adminControlKey(record) + ':' + record.state));
  adminControlJournalReady = Boolean(journal);
  adminControlRecords = journal?.operations ?? [];
  if (adminControlRecords.some(record => record.control === 'revoke' &&
      !previousRevokes.has(adminControlKey(record) + ':' + record.state))) {
    adminStatusReadRevision++;
    adminStatus = undefined;
  }
  if (adminControlSummaryNote?.snapshot !== administratorControlSummarySnapshot()) adminControlSummaryNote = undefined;
  const previous = adminControlSelected;
  if (prefer && adminControlRecords.some(record => adminControlKey(record) === prefer)) adminControlSelected = prefer;
  else if (adminControlSelected !== 'manual' && !selectedAdminControl()) adminControlSelected = adminControlKey(adminControlRecords.at(-1));
  if (previous !== adminControlSelected) {
    adminControlSelectionRevision++;
    adminControlReceipt = undefined;
    if (adminControlReview?.kind !== 'revoke') closeAdministratorControlReview();
  }
}

async function loadAdministratorControlJournal(prefer) {
  const revision = ++adminControlJournalRevision;
  try {
    const saved = (await adminStorage.get([ADMIN_CONTROL_JOURNAL]))[ADMIN_CONTROL_JOURNAL];
    if (revision !== adminControlJournalRevision) return;
    observeAdministratorControlJournal(saved, prefer);
  } catch {
    if (revision !== adminControlJournalRevision) return;
    adminControlJournalReady = false;
    closeAdministratorControlReview();
  }
  render();
}

// Timeouts stop only the page's wait. They never resend, cancel native work or erase its ID.
async function administratorControlRequest(message, timeout = message.type === ADMIN_CONTROL_SUPPORT ? 30000 : 5000) {
  let timer;
  try {
    return await Promise.race([chrome.runtime.sendMessage(message),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

function canRequestAdministratorControl(control, state = controller.getState()) {
  const support = adminControlSupports[control];
  if (!adminPauseRoute() || !administratorPermitted(state) || !adminControlJournalReady ||
      support?.state !== 'supported' || !support.eligible || adminControlWrites.has(control)) return false;
  if (control === 'revoke') return !adminControlRecords.some(record => record.control === 'revoke' &&
    record.bundleSha256 === support.bundleSha256 && unsettledAdminControl(record));
  return !adminControlStartupUnknown && !adminControlWrites.size && !adminPauseSubmitting && !adminPauseReconciling &&
    !adminControlRecords.some(unsettledAdminControl);
}

function canRecoverAdministratorControl(record = selectedAdminControl(), state = controller.getState(), kind = 'reconcile') {
  const support = adminControlSupports[record?.control];
  return Boolean(adminPauseRoute() && administratorPermitted(state) && adminControlJournalReady && record &&
    recoverableAdminControl(record, kind) && support?.state === 'supported' && support.bundleSha256 === record.bundleSha256 &&
    !adminControlWrites.has('recovery') && !adminControlWrites.has(record.control));
}

function administratorControlReviewCurrent(review) {
  if (!adminPauseRoute() || !administratorPermitted(controller.getState()) || !adminControlJournalReady ||
      !sameAdminSupport(review.support, adminControlSupports[review.support.control])) return false;
  if (review.kind !== 'revoke' && review.journalRevision !== adminControlJournalRevision) return false;
  if (review.record) {
    const selected = selectedAdminControl();
    return sameAdminControl(review.record, selected) && review.record.target === selected.target && recoverableAdminControl(selected, review.kind);
  }
  if (!review.support.eligible) return false;
  return review.kind === 'revoke' ? !adminControlRecords.some(record => record.control === 'revoke' &&
    record.bundleSha256 === review.support.bundleSha256 && unsettledAdminControl(record)) :
    !adminControlStartupUnknown && !adminPauseSubmitting && !adminPauseReconciling && !adminControlRecords.some(unsettledAdminControl);
}

function renderAdministratorControls(state) {
  const allowed = adminPauseRoute() && administratorPermitted(state);
  if (!adminPauseRoute()) return;
  $('administrator-guided-connect').disabled = !canPrepareAdministratorConnection(state);
  text('administrator-guided-connect', t('连接前自动检查'));
  text('administrator-guided-feedback', adminGuidedNote ? t(adminGuidedNote) : '');
  $('administrator-control-support-check').disabled = !allowed || adminControlSupportBusy || adminRevokePreparing;
  for (const control of adminControlActions) {
    $(adminControlElements[control]).disabled = !canRequestAdministratorControl(control, state);
    const support = adminControlSupports[control];
    const supportKey = !allowed || !support ? '尚未核对原生操作支持。' : support.state !== 'supported' ? '原生支持未确认；此操作已禁用。' :
      support.eligible ? '原生支持已确认；可请求此操作。' : '原生支持已确认；当前不可请求此操作。';
    const ownerKey = { unobserved: '已保存意图未知', paused: '已保存暂停', running: '已保存运行（不代表就绪）', revoked: '安装已撤销' }[support?.ownerState];
    const cached = control === 'revoke' && adminControlRevokeCached && allowed;
    text(adminControlElements[control] + '-support', t(cached ? '使用上次核实的撤销支持；当前状态未确认。' :
      adminControlSupportBusy ? '正在核对原生操作支持。' : supportKey) + (allowed && ownerKey && !cached ? ' ' + t(ownerKey) : ''));
  }
  $('administrator-revoke').disabled = adminRevokePreparing ||
    !canRequestAdministratorControl('revoke', state) && !canPrepareAdministratorRevoke(state);
  const select = $('administrator-control-operation');
  const signature = getLanguage() + '|' + adminControlRecords.map(record => adminControlKey(record) + ':' + record.control).join('|');
  if (signature !== adminControlOptionsSignature) {
    const options = adminControlRecords.map(record => {
      const option = document.createElement('option');
      option.value = adminControlKey(record);
      option.textContent = t(adminControlActionKeys[record.control]) + ' | ' + record.operationId + ' | ' + record.bundleSha256.slice(0, 8);
      return option;
    });
    if (!options.length) {
      const option = document.createElement('option');
      option.value = ''; option.textContent = t('没有已存管理员操作。'); options.push(option);
    }
    const manual = document.createElement('option');
    manual.value = 'manual'; manual.textContent = t('输入另一操作的回执引用（只读）'); options.push(manual);
    select.replaceChildren(...options);
    adminControlOptionsSignature = signature;
  }
  select.value = adminControlSelected;
  select.disabled = false;
  const record = selectedAdminControl();
  $('administrator-control-reference-fields').hidden = adminControlSelected !== 'manual';
  text('administrator-control-reference-feedback', t(adminControlReadBusy ? '正在读取此编号的回执。' :
    adminControlReceipt === undefined ? '尚未手动读取回执。' : adminControlReceipt ? adminControlStateKeys[adminControlReceipt.state] : '此编号的回执未确认。未重试原操作。'));
  $('administrator-control-details').hidden = !record;
  text('administrator-control-progress', '');
  if (record) {
    text('administrator-control-id', record.operationId);
    text('administrator-control-bundle', record.bundleSha256);
    text('administrator-control-action', t(adminControlActionKeys[record.control]));
    text('administrator-control-target', record.target ?? t('整个安装，无代次目标'));
    text('administrator-control-elapsed', Math.max(0, Math.floor((Date.now() - record.createdAt) / 1000)) + ' ' + t('秒'));
    text('administrator-control-outcome', t(adminControlOutcomeKeys[record.outcome]));
    text('administrator-control-state', t(adminControlStateKeys[record.state]));
    text('administrator-control-receipt', t(adminControlReadBusy ? '正在读取此编号的回执。' :
      adminControlReceipt === undefined ? '尚未手动读取回执。' : adminControlReceipt ? adminControlStateKeys[adminControlReceipt.state] : '此编号的回执未确认。未重试原操作。'));
    const progress = adminControlReceipt === undefined ? record.progress : adminControlReceipt?.progress;
    const phaseKey = { 'verifying-full': '正在完整校验运行端', 'verifying-control': '正在校验受控操作',
      'waiting-owner': '正在等待运行端', 'waiting-stop': '正在等待停止证据', settled: '进度阶段已收尾（不代表成功）' }[progress?.phase];
    text('administrator-control-progress', phaseKey ? t('已存操作进度（非当前状态）：') + ' ' + t(phaseKey) + (progress.verifiedFiles === null ? '' :
      ' | ' + t('已校验文件') + ': ' + progress.verifiedFiles + ' / ' + progress.totalFiles) : t('没有已核实的原生进度。'));
  }
  $('administrator-control-journal-check').disabled = !adminPauseRoute();
  $('administrator-control-receipt-check').disabled = !allowed || !administratorControlReference() || adminControlReadBusy;
  for (const [id, kind] of [['administrator-control-recover', 'reconcile'], ['administrator-control-fence', 'fence']]) {
    $(id).disabled = !canRecoverAdministratorControl(record, state, kind);
  }
  const note = !adminControlJournalReady ? '管理员操作记录不可用或无效。新启动和恢复操作保持禁用。' :
    adminControlWrites.size ? '正在等待 Windows 授权或本机接收。尚未核实结果。' : adminControlNote ??
      (adminControlStartupUnknown ? '管理员启动结果尚未确认。请读取同一操作回执，不要重新提交。' :
        adminControlRecords.some(unsettledAdminControl) ? '有未解决的管理员操作。新启动保持禁用；暂停和撤销不受此限制。' :
          Object.keys(adminControlSupports).length ? '操作支持已核对；不代表当前就绪或对话授权。' : '尚未核对原生操作支持。');
  text('administrator-control-feedback', t(note));
  const pending = adminControlRecords.find(unsettledAdminControl);
  const latest = adminControlRecords.at(-1);
  const attempt = adminControlSummaryNote?.snapshot === administratorControlSummarySnapshot() ? adminControlSummaryNote.note : undefined;
  const outcome = Object.keys(adminControlOutcomeKeys).find(key => adminControlOutcomeKeys[key] === attempt);
  const detail = attempt ? adminControlSummaryOutcomes[outcome] ?? attempt : adminControlSummaryStates[latest?.state] ??
    (latest?.outcome === 'cancelled' ? adminControlSummaryOutcomes.cancelled : undefined);
  const blocked = adminControlStartupUnknown || pending;
  const summary = !adminControlJournalReady ? '无法核实管理员操作状态；新连接保持禁用。' :
    adminControlWrites.size ? '正在等待 Windows 授权或本机接收。尚未核实结果。' :
      detail ?? (blocked ? pending?.outcome === 'requested' && pending.state !== 'launch-unconfirmed'
          ? '管理员请求仍在等待处理；新连接保持禁用。' : '管理员操作结果未确认；新连接保持禁用，不会自动重试。' :
        adminControlSummaryOutcomes[latest?.outcome]);
  const warning = adminControlJournalReady && !adminControlWrites.size && detail && blocked ? '管理员操作仍未解决；新连接保持禁用。' : undefined;
  text('administrator-control-summary', [summary, warning].filter(Boolean).map(key => t(key)).join(' '));
  if (adminControlReview && (!administratorControlReviewCurrent(adminControlReview) ||
      (adminControlReview.record ? !sameAdminControl(adminControlReview.record, record) || !canRecoverAdministratorControl(record, state, adminControlReview.kind) :
        !canRequestAdministratorControl(adminControlReview.kind, state)))) closeAdministratorControlReview();
  if (adminControlReview) {
    text('administrator-control-title', t(adminControlActionKeys[adminControlReview.kind]));
    text('administrator-control-risk', t(adminControlRiskKeys[adminControlReview.kind]));
  }
}

async function checkAdministratorControlSupport() {
  if (adminControlSupportBusy || adminRevokePreparing || !adminPauseRoute() || !administratorPermitted(controller.getState())) return;
  cancelAdministratorStartupFollowup();
  const revision = adminRevision;
  adminControlSupportBusy = true;
  adminControlSupports = { revoke: adminControlKnownRevoke ?? null };
  adminControlRevokeCached = Boolean(adminControlKnownRevoke);
  closeAdministratorControlReview();
  render();
  let timer, expired = false;
  try {
    // Bound permission readback as well as messaging; expired checks cannot dispatch or publish late support.
    const deadline = new Promise(resolve => { timer = setTimeout(() => { expired = true; resolve(); }, 30000); });
    await Promise.race([deadline, (async () => {
      if (!await adminPausePermitted(revision) || expired) return;
      const replies = await Promise.all(adminControlActions.map(async control => administratorControlSupport(
        await administratorControlRequest({ type: ADMIN_CONTROL_SUPPORT, control }), control)));
      if (expired || !await adminPausePermitted(revision) || expired) return;
      const digests = new Set(replies.filter(reply => reply?.state === 'supported').map(reply => reply.bundleSha256));
      const revoke = replies[2];
      if (digests.size > 1 || digests.size === 1 && adminControlKnownRevoke &&
          !digests.has(adminControlKnownRevoke.bundleSha256) && revoke?.state !== 'supported') adminControlKnownRevoke = undefined;
      else if (revoke?.state === 'supported') adminControlKnownRevoke = revoke;
      adminControlSupports = Object.fromEntries(adminControlActions.map((control, index) => [control, digests.size > 1 ? null : replies[index]]));
      adminControlRevokeCached = digests.size <= 1 && revoke?.state !== 'supported' && Boolean(adminControlKnownRevoke);
      if (adminControlRevokeCached) adminControlSupports.revoke = adminControlKnownRevoke;
    })()]);
  } finally { expired = true; clearTimeout(timer); adminControlSupportBusy = false; render(); }
}

function canPrepareAdministratorRevoke(state = controller.getState()) {
  return adminPauseRoute() && administratorPermitted(state) && adminControlJournalReady &&
    !adminRevokePreparing && !adminControlSupportBusy && !adminControlWrites.has('revoke') &&
    !Object.hasOwn(adminControlSupports, 'revoke') &&
    !adminControlRecords.some(record => record.control === 'revoke' && unsettledAdminControl(record));
}

async function prepareAdministratorRevoke() {
  if (adminRevokePreparing) return;
  if (canRequestAdministratorControl('revoke')) return reviewAdministratorControl('revoke');
  if (!canPrepareAdministratorRevoke()) return;
  const revision = adminRevision;
  const summarySnapshot = administratorControlSummarySnapshot();
  adminRevokePreparing = true;
  setAdministratorControlNote('正在核对撤销支持。尚未请求撤销。', summarySnapshot);
  render();
  let timer, expired = false;
  try {
    const deadline = new Promise(resolve => { timer = setTimeout(() => { expired = true; resolve(); }, 30000); });
    await Promise.race([deadline, (async () => {
      if (!await adminPausePermitted(revision) || expired) return;
      const support = administratorControlSupport(await administratorControlRequest({ type: ADMIN_CONTROL_SUPPORT, control: 'revoke' }), 'revoke');
      if (expired || !await adminPausePermitted(revision) || expired) return;
      if (support?.state !== 'supported') return;
      if (Object.values(adminControlSupports).some(value => value?.state === 'supported' && value.bundleSha256 !== support.bundleSha256)) {
        adminControlSupports = {};
      }
      adminControlSupports.revoke = adminControlKnownRevoke = support;
      adminControlRevokeCached = false;
      setAdministratorControlNote(support.eligible ? undefined : '原生支持已确认；当前不可请求此操作。', summarySnapshot);
      if (canRequestAdministratorControl('revoke') && !$('administrator-pause-dialog').open && !$('administrator-control-dialog').open) {
        reviewAdministratorControl('revoke');
      }
    })()]);
  } finally {
    expired = true;
    clearTimeout(timer);
    adminRevokePreparing = false;
    if (adminControlNote === '正在核对撤销支持。尚未请求撤销。') {
      setAdministratorControlNote(revision === adminRevision ? '未能核实撤销支持。未发出撤销请求；可重试检查。' : undefined, summarySnapshot);
    }
    render();
  }
}

function canPrepareAdministratorConnection(state = controller.getState()) {
  const permissionEligible = administratorPermitted(state) || state.initialized && !adminPermissionRefreshing && !adminPermissionUnverified &&
    state.permission === 'absent' && $('riskConsent').checked && state.journalHealthy && !state.pending &&
    !state.requestingPermission && !state.statusBusy && !state.mutationBusy;
  return adminPauseRoute() && permissionEligible && adminControlJournalReady &&
    !adminGuidedBusy && !adminRevokePreparing && !adminControlSupportBusy && !adminControlWrites.size &&
    !adminControlStartupUnknown && !adminPauseSubmitting && !adminPauseReconciling &&
    !$('administrator-pause-dialog').open && !$('administrator-control-dialog').open &&
    !adminControlRecords.some(unsettledAdminControl);
}

async function prepareAdministratorConnection() {
  if (!canPrepareAdministratorConnection()) return;
  const epoch = ++adminGuidedEpoch;
  adminGuidedBusy = true;
  adminGuidedNote = '正在自动核对本机连接条件。尚未请求启动。';
  render();
  let permissionTimer, expired = false;
  try {
    if (!administratorPermitted(controller.getState())) {
      // The consented click must reach requestPermission before any await.
      const requested = controller.requestPermission(true);
      await Promise.race([
        new Promise(resolve => { permissionTimer = setTimeout(() => { expired = true; resolve(); }, 30000); }),
        (async () => {
          await requested;
          if (!expired && epoch === adminGuidedEpoch) await refreshBrowserPermission(true);
        })(),
      ]);
      clearTimeout(permissionTimer);
      if (expired || epoch !== adminGuidedEpoch || !$('riskConsent').checked ||
          !administratorPermitted(controller.getState())) {
        if (epoch === adminGuidedEpoch) adminGuidedNote = '未能核实连接条件。请检查安装或展开高级诊断；没有请求启动。';
        return;
      }
    }
    const revision = adminRevision;
    await checkAdministratorControlSupport();
    if (epoch !== adminGuidedEpoch || revision !== adminRevision || !adminPauseRoute()) return;
    if (!canRequestAdministratorControl('connect') || $('administrator-pause-dialog').open ||
        $('administrator-control-dialog').open) {
      adminGuidedNote = '未能核实连接条件。请检查安装或展开高级诊断；没有请求启动。';
      return;
    }
    adminGuidedNote = undefined;
    reviewAdministratorControl('connect');
  } catch {
    if (epoch === adminGuidedEpoch) adminGuidedNote = '未能核实连接条件。请检查安装或展开高级诊断；没有请求启动。';
  } finally {
    expired = true;
    clearTimeout(permissionTimer);
    adminGuidedBusy = false;
    render();
  }
}

function reviewAdministratorControl(kind) {
  const recovery = kind === 'fence' || kind === 'reconcile';
  const record = recovery ? selectedAdminControl() : undefined;
  if (recovery ? !canRecoverAdministratorControl(record, controller.getState(), kind) : !canRequestAdministratorControl(kind)) return;
  cancelAdministratorStartupFollowup();
  if (kind === 'revoke' && adminGuidedBusy) {
    adminGuidedEpoch++;
    adminGuidedNote = '连接准备已取消，保留你的撤销选择。';
  }
  const support = adminControlSupports[record?.control ?? kind];
  adminControlReview = { kind, record, support, journalRevision: adminControlJournalRevision };
  text('administrator-control-review-reference', support.bundleSha256 + ' | ' + (record ?
    record.control + ' | ' + record.operationId : kind + ' | ' + (support.target ?? t('整个安装，无代次目标'))));
  render();
  $('administrator-control-dialog').showModal();
}

function administratorControlSubmission(value, expected) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 4 &&
    ['bundleSha256', 'operationId', 'control', 'outcome'].every(key => Object.hasOwn(value, key)) &&
    sameAdminControl(value, expected) && Object.hasOwn(adminControlOutcomeKeys, value.outcome) ? value : null;
}

function cancelAdministratorStartupFollowup() {
  adminStartupFollowupRevision++;
  const followup = adminStartupFollowup;
  adminStartupFollowup = undefined;
  if (!followup) return;
  clearTimeout(followup.timer);
  followup.cancelRead?.();
}

function currentAdministratorStartupFollowup(followup) {
  const record = adminControlRecords.find(record => adminControlKey(record) === followup.key);
  return adminStartupFollowup === followup && followup.revision === adminRevision &&
    followup.pauseRevision === adminPauseStorageRevision && followup.href === location.href &&
    adminPauseRoute() && administratorPermitted(controller.getState()) &&
    adminControlSelected === followup.key && record?.target === followup.target &&
    record.createdAt === followup.createdAt && record.control === followup.control &&
    !adminControlRecords.some(record => !followup.existing.has(adminControlKey(record))) &&
    (!adminControlTerminal.has(record.state) || record.state === 'launch-requested');
}

function followAdministratorStartupReadiness() {
  const followup = adminStartupFollowup;
  if (!followup) return;
  if (!currentAdministratorStartupFollowup(followup)) return cancelAdministratorStartupFollowup();
  const record = adminControlRecords.find(record => adminControlKey(record) === followup.key);
  if (record.state !== 'launch-requested' || followup.reading || followup.timer) return;
  followup.reading = true;
  followup.checks++;
  void readAdministratorStatus(followup).then(observation => {
    if (!currentAdministratorStartupFollowup(followup)) return;
    if (observation?.state === 'ready' || followup.checks >= 5) return cancelAdministratorStartupFollowup();
    followup.timer = setTimeout(() => {
      followup.timer = undefined;
      followAdministratorStartupReadiness();
    }, 3000);
  }).finally(() => { followup.reading = false; });
}

function beginAdministratorStartupFollowup(record) {
  cancelAdministratorStartupFollowup();
  adminStartupFollowup = { key: adminControlKey(record), target: record.target,
    control: record.control, createdAt: record.createdAt, revision: adminRevision,
    pauseRevision: adminPauseStorageRevision, href: location.href,
    existing: new Set(adminControlRecords.map(adminControlKey)), checks: 0, reading: false };
  followAdministratorStartupReadiness();
}

async function confirmAdministratorControl() {
  const review = adminControlReview;
  if (!$('administrator-control-dialog').open || !review) return;
  closeAdministratorControlReview();
  if (review.record ? !canRecoverAdministratorControl(review.record, controller.getState(), review.kind) : !canRequestAdministratorControl(review.kind)) return;
  cancelAdministratorStartupFollowup();
  const revision = ++adminRevision;
  const followupRevision = adminStartupFollowupRevision, followupPauseRevision = adminPauseStorageRevision;
  const busyKey = review.record ? 'recovery' : review.kind;
  const previous = new Set(adminControlRecords.map(adminControlKey));
  const summarySnapshot = administratorControlSummarySnapshot();
  adminControlWrites.add(busyKey);
  setAdministratorControlNote(undefined);
  render();
  try {
    if (!await adminPausePermitted(revision)) return;
    // An installation-wide deny must not depend on a fresh liveness/support RPC.
    // Cached feature evidence is not authorization; the high child verifies the exact binding.
    const support = review.kind === 'revoke' ? adminControlSupports.revoke : administratorControlSupport(
      await administratorControlRequest({ type: ADMIN_CONTROL_SUPPORT, control: review.support.control }), review.support.control);
    if (!await adminPausePermitted(revision)) return;
    if (!sameAdminSupport(support, review.support) || !administratorControlReviewCurrent(review)) {
      if (support?.state === 'supported' && adminControlKnownRevoke?.bundleSha256 !== support.bundleSha256) adminControlKnownRevoke = undefined;
      adminControlSupports = adminControlKnownRevoke ? { revoke: adminControlKnownRevoke } : {};
      adminControlRevokeCached = Boolean(adminControlKnownRevoke);
      setAdministratorControlNote('原生支持或操作记录已变化。未发出请求；请重新核对。', summarySnapshot);
      return;
    }
    // Persisted identity belongs to the worker; the page never manufactures or replays an ID.
    const request = review.record ? { type: review.kind === 'fence' ? ADMIN_CONTROL_FENCE : ADMIN_CONTROL_RECONCILE,
      bundleSha256: review.record.bundleSha256, operationId: review.record.operationId, control: review.record.control } :
      { type: ADMIN_CONTROL, control: review.kind, bundleSha256: support.bundleSha256,
        ...(review.kind === 'revoke' ? {} : { target: support.target }) };
    if (!review.record && review.kind !== 'revoke') adminControlStartupUnknown = true;
    adminStatus = undefined;
    render();
    const value = await administratorControlRequest(request, 30000);
    const reply = review.record ? administratorControlSubmission(value, review.record) : administratorControlRecord(value);
    const matching = reply && (review.record || reply.control === review.kind && reply.bundleSha256 === support.bundleSha256 &&
      reply.target === (review.kind === 'revoke' ? null : support.target));
    await loadAdministratorControlJournal(matching ? adminControlKey(reply) : undefined);
    if (revision !== adminRevision || !adminPauseRoute()) return;
    const persisted = adminControlRecords.find(record => record.control === review.support.control &&
      record.bundleSha256 === support.bundleSha256 && (matching ? sameAdminControl(record, reply) : !previous.has(adminControlKey(record))));
    if (persisted) {
      adminControlSelected = adminControlKey(persisted);
      adminControlReceipt = undefined;
      if (!review.record && review.kind !== 'revoke') adminControlStartupUnknown = false;
      if (!review.record && review.kind !== 'revoke' && persisted.outcome !== 'cancelled' &&
          (!matching || reply.outcome !== 'cancelled') && !previous.has(adminControlKey(persisted)) &&
          persisted.target === support.target && (!matching || persisted.createdAt === reply.createdAt) &&
          followupRevision === adminStartupFollowupRevision && followupPauseRevision === adminPauseStorageRevision &&
          !adminControlRecords.some(record => !previous.has(adminControlKey(record)) && !sameAdminControl(record, persisted))) {
        beginAdministratorStartupFollowup(persisted);
      }
    }
    setAdministratorControlNote(adminControlOutcomeKeys[matching ? reply.outcome : 'unconfirmed'], summarySnapshot);
    // A new startup needs a fresh explicit support check, but Revoke stays available during verification.
    if (!review.record) { delete adminControlSupports.connect; delete adminControlSupports['resume-saved']; }
  } finally { adminControlWrites.delete(busyKey); render(); }
}

async function readAdministratorControlReceipt() {
  cancelAdministratorStartupFollowup();
  const record = administratorControlReference();
  if (!adminPauseRoute() || !administratorPermitted(controller.getState()) || !record || adminControlReadBusy) return;
  const revision = adminRevision, selectionRevision = adminControlSelectionRevision;
  adminControlReadBusy = true;
  adminControlReceipt = undefined;
  render();
  try {
    if (!await adminPausePermitted(revision)) return;
    const value = await administratorControlRequest({ type: ADMIN_CONTROL_STATUS, bundleSha256: record.bundleSha256,
      operationId: record.operationId, control: record.control });
    if (await adminPausePermitted(revision) && selectionRevision === adminControlSelectionRevision && sameAdminControl(record, administratorControlReference())) {
      adminControlReceipt = administratorControlStatus(value, record);
    }
  } finally { adminControlReadBusy = false; render(); }
}

if (adminPauseRoute()) {
  $('administrator-guided-connect').addEventListener('click', prepareAdministratorConnection);
  $('administrator-control-support-check').addEventListener('click', checkAdministratorControlSupport);
  for (const control of adminControlActions) $(adminControlElements[control]).addEventListener('click',
    () => control === 'revoke' ? prepareAdministratorRevoke() : reviewAdministratorControl(control));
  $('administrator-control-recover').addEventListener('click', () => reviewAdministratorControl('reconcile'));
  $('administrator-control-fence').addEventListener('click', () => reviewAdministratorControl('fence'));
  $('administrator-control-confirm').addEventListener('click', confirmAdministratorControl);
  $('administrator-control-dialog').addEventListener('cancel', () => { adminControlReview = undefined; });
  $('administrator-control-dialog').addEventListener('close', () => {
    if (!$('administrator-control-dialog').open) adminControlReview = undefined;
  });
  $('administrator-control-operation').addEventListener('change', event => {
    cancelAdministratorStartupFollowup();
    adminControlSelected = event.target.value;
    adminControlSelectionRevision++;
    adminControlReceipt = undefined;
    closeAdministratorControlReview();
    render();
  });
  $('administrator-control-journal-check').addEventListener('click', () => {
    cancelAdministratorStartupFollowup();
    return loadAdministratorControlJournal();
  });
  $('administrator-control-receipt-check').addEventListener('click', readAdministratorControlReceipt);
  for (const id of ['administrator-control-reference-bundle', 'administrator-control-reference-id', 'administrator-control-reference-action']) {
    $(id).addEventListener(id.endsWith('action') ? 'change' : 'input', () => {
      cancelAdministratorStartupFollowup();
      adminControlSelectionRevision++;
      adminControlReceipt = undefined;
      render();
    });
  }
}
const preparedLabels = {
  staged: '已准备，尚无接收回执。', expired: '引用已过期。', 'owner-revoked': '此引用已由设备所有者撤销。',
  'admitted-outcome-unconfirmed': '已接收，执行结果未确认。', 'provider-reported-result': '执行端报告了结果，未核对实际效果。',
  'provider-reported-error': '执行端报告了错误，实际效果未知。', 'receipt-unavailable': '本机回执不可用，无法判断执行状态。',
};
let preparedReview = null, preparedBusy = false, preparedRevision = 0, preparedUnconfirmed = false;
function preparedInput(state = controller.getState()) {
  const operationId = $('prepared-id').value.trim(), sha256 = $('prepared-digest').value.trim();
  const ownerId = administratorPermitted(state) ? state.observation?.ownerId : null;
  return { operationId, sha256, ownerId };
}
const samePreparedInput = (a, b) => a?.operationId === b.operationId && a.sha256 === b.sha256 && a.ownerId === b.ownerId;
function renderPrepared(state) {
  $('prepared-controls').hidden = !browserManaged;
  if (!browserManaged) return;
  const input = preparedInput(state);
  if (preparedReview && !samePreparedInput(preparedReview.input, input)) preparedReview = null;
  const allowed = Boolean(input.ownerId) && validPreparedReference(input.operationId, input.sha256);
  const canRevoke = allowed && preparedReview?.status === 'staged' && preparedReview.expiresAt > Date.now();
  $('prepared-check').disabled = !allowed || preparedBusy;
  $('prepared-revoke').disabled = !canRevoke || preparedBusy;
  if (!canRevoke && $('prepared-dialog').open) $('prepared-dialog').close();
  text('prepared-feedback', t(preparedBusy ? '等待本机回执。' : preparedReview ? preparedLabels[preparedReview.status] :
    preparedUnconfirmed ? '无法核实结果。未自动重试。' : input.ownerId ? '' : '先核实当前设备状态。'));
}

async function runPrepared(action) {
  const input = preparedInput();
  if (preparedBusy || !input.ownerId || !validPreparedReference(input.operationId, input.sha256) ||
      (action === 'prepared-revoke' && (!samePreparedInput(preparedReview?.input, input) ||
        preparedReview.status !== 'staged' || preparedReview.expiresAt <= Date.now()))) return;
  const revision = preparedRevision;
  preparedBusy = true;
  preparedReview = null;
  preparedUnconfirmed = false;
  render();
  const result = await controlPrepared(globalThis.chrome.runtime, action, input.ownerId, input.operationId, input.sha256);
  preparedBusy = false;
  if (revision === preparedRevision && samePreparedInput(input, preparedInput())) {
    if (result) preparedReview = { ...result, input };
    else preparedUnconfirmed = true;
  }
  render();
}

function runtimeDiagnosticEligible(state = controller.getState()) {
  return validSelection && target === null && (!browserManaged || selectedAccount === 'current') &&
    state.initialized && state.permission === 'granted' && !state.requestingPermission;
}

function runtimeRepairEligible() {
  const state = runtimeDiagnostic?.state;
  return !runtimeDiagnosticStale && state?.installation === 'verified' && state.configuration === 'configured' &&
    state.manager === 'stopped' && state.paused === false && state.tunnel !== 'ready';
}

function needsOfficialRepair(value) {
  return Boolean(
    value &&
    value.mcp === 'configured' &&
    value.configuration === 'configured' &&
    value.paused === false &&
    (
      (value.client === 'stopped' && (value.tunnel !== 'ready' || value.mcpHealth === 'failed')) ||
      (value.client === 'running' && (['unreachable', 'stale'].includes(value.tunnel) || value.mcpHealth === 'failed'))
    )
  );
}

function upgradeMcpPayloadOutdated(payload) {
  if (!payload) return false;
  if (payload.status === 'invalid') return true;
  if (payload.status === 'upgrade-required') {
    const critical = ['windows-full-mcp.mjs', 'runtime-diagnostics.mjs', 'device-native-host.mjs'];
    return critical.some(name => payload.missing?.includes(name) || payload.drifted?.includes(name));
  }
  return false;
}

function officialActionPermitted(action, state = controller.getState(), { ignoreControlBusy = false } = {}) {
  const value = officialTunnelDiagnostic?.state;
  if (!runtimeDiagnosticEligible(state) || officialTunnelDiagnosticBusy || officialTunnelDiagnosticStale ||
      (!ignoreControlBusy && (officialControlBusy || turnkeyBusy)) || !value ||
      value.mcp !== 'configured' || value.configuration !== 'configured' ||
      officialOperation?.status === 'in-progress') return false;
  if (action === 'adopt') return ['running', 'stopped'].includes(value.client);
  if (action === 'repair') {
    return officialOperationStorageReady && needsOfficialRepair(value) && officialOperation?.status !== 'unknown';
  }
  if (action === 'upgrade-mcp') {
    return officialOperationStorageReady && !lastKnownRepairBlockPresent &&
      !['unknown', 'in-progress'].includes(officialOperation?.status) &&
      value.paused !== true && ['running', 'stopped'].includes(value.client) &&
      !upgradeMcpPayloadOutdated(runtimeDiagnostic?.payload);
  }
  if (action === 'enable-recovery') {
    if (!officialOperationStorageReady || officialOperation?.status === 'unknown' ||
        !officialStartupJournalReady || officialStartupDiagnosticBusy ||
        officialStartupControlBusy || officialStartupOutcomeUnresolved()) return false;
    const st = officialStartupDiagnostic?.state;
    if (value.paused === true || st?.profile === 'revoked' || st?.enabled === 'invalid') return false;
    if (!st || ['not-observed', 'not-adopted'].includes(st.profile)) {
      if (value.paused !== null && value.paused !== false) return false;
    } else if (value.paused !== false) {
      return false;
    }
    const needsAdopt = !st || st.profile !== 'bound' || !['enabled', 'disabled'].includes(st.enabled);
    if (needsAdopt) {
      if (!['running', 'stopped'].includes(value.client)) return false;
      if (st && st.profile === 'bound' && st.enabled === 'not-configured' && value.paused !== false) return false;
    } else if (st.enabled === 'disabled') {
      const helperOk = st.helper === 'valid' && st.user === 'current' &&
        (st.mechanism === 'startup-folder' ? st.entry === 'ready'
          : ['task-scheduler', 'none'].includes(st.mechanism) && ['disabled', 'ready', 'not-observed'].includes(st.task));
      if (!helperOk) return false;
    } else if (st.helper !== 'valid' || st.user !== 'current' ||
        !['task-scheduler', 'startup-folder'].includes(st.mechanism) ||
        st.task === 'conflict' || st.entry === 'conflict') {
      return false;
    }
    return needsAdopt || !officialAutoRepairEnabled || st.enabled !== 'enabled' || needsOfficialRepair(value);
  }
  return action === 'revoke' && value.paused !== null;
}

function renderOfficialDoctor(state = controller.getState()) {
  const value = officialDoctorDiagnostic?.state;
  const list = $('officialDoctorChecks');
  list.replaceChildren();
  if (value) {
    const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
    for (const check of value.checks) {
      counts[check.status]++;
      const item = document.createElement('li');
      item.textContent = `${check.id}: ${check.status}`;
      list.append(item);
    }
    officialDoctorFeedback = t`官方 doctor 已完成：${counts.PASS} PASS、${counts.FAIL} FAIL、${counts.SKIP} SKIP；原始描述已丢弃。`;
  }
  text('officialDoctorFeedback', t(officialDoctorFeedback));
  $('runOfficialDoctor').disabled = !runtimeDiagnosticEligible(state) || officialDoctorBusy || officialTunnelDiagnosticBusy;
}

function renderOfficialTunnelDiagnostics(state = controller.getState()) {
  const value = officialTunnelDiagnostic?.state;
  for (const [id, key] of [['officialMcp', 'mcp'], ['officialMcpHealth', 'mcpHealth'],
    ['officialConfiguration', 'configuration'], ['officialClient', 'client'], ['officialTunnel', 'tunnel']]) {
    text(id, t(value ? runtimeLabelKeys[value[key]] : '未验证'));
  }
  text('officialPause', t(value ? value.paused === null ? '未知' : value.paused ? '已暂停' : '未暂停' : '未验证'));
  text('officialChat', t(value ? '未观测' : '未验证'));
  const tools = officialMcpToolsDiagnostic?.state;
  text('officialInitGate', tools?.available
    ? (tools.profileInitNotification === true ? t('已开启（409 已免疫）') : tools.profileInitNotification === false ? t('未开启（Legacy 409 风险）') : t('未验证'))
    : t('未验证'));
  text('officialMcpTools', discoveredToolCount(tools) !== null
    ? (tools.toolNames?.length ? t`${tools.toolCount} 个工具：${tools.toolNames.join(', ')}` : t`${tools.toolCount} 个工具`)
    : t('未验证'));
  text('officialFeedback', t(officialTunnelDiagnosticFeedback));
  $('officialMaintenancePrompt').value = officialMaintenancePrompt;
  text('officialMaintenanceFeedback', t(officialMaintenanceFeedbackKey));
  $('checkOfficialTunnelStatus').disabled = !runtimeDiagnosticEligible(state) || officialTunnelDiagnosticBusy || officialControlBusy || turnkeyBusy;
  $('checkOfficialMcpTools').disabled = !runtimeDiagnosticEligible(state) || officialMcpToolsBusy || officialControlBusy || turnkeyBusy;
  $('officialRuntimeAutoRepair').checked = officialAutoRepairEnabled;
  $('officialRuntimeAutoRepair').disabled = !state.initialized || officialControlBusy || turnkeyBusy;
  text('officialRuntimeFeedback', t(officialOperationSaveFailed ? '无法保存官方运行时安全记录；修复保持禁用。' :
    !officialOperationStorageReady ? '无法读取官方运行时安全记录；修复保持禁用。' :
    officialAutoRepairPreferenceFailed ? '自动修复设置保存失败；已恢复原设置。' : officialControlFeedback));
  for (const [action, buttonId] of Object.entries(OFFICIAL_ACTION_BUTTON_IDS)) {
    $(buttonId).disabled = !officialActionPermitted(action, state);
  }
  renderOfficialFleet(state);
  if (pendingOfficialAction && !officialActionPermitted(pendingOfficialAction, state)) {
    pendingOfficialAction = null;
    $('operationDialog').close();
  }
}

function officialStartupOutcomeUnresolved() {
  return unresolvedOfficialStartup(officialStartupOperation);
}

async function refreshOfficialStartupJournal() {
  const revision = ++officialStartupJournalSequence;
  const snapshot = await officialStartupJournal.read();
  if (revision !== officialStartupJournalSequence) return null;
  officialStartupJournalReady = snapshot.ok;
  if (snapshot.ok) officialStartupOperation = snapshot.record;
  return snapshot;
}

function officialStartupActionPermitted(action, state = controller.getState(), { ignoreControlBusy = false } = {}) {
  const value = officialStartupDiagnostic?.state;
  if (!runtimeDiagnosticEligible(state) || officialStartupDiagnosticBusy || officialStartupDiagnosticStale || officialStartupControlBusy ||
      (!ignoreControlBusy && (officialControlBusy || turnkeyBusy)) || officialOperation?.status === 'in-progress' || !value ||
      !officialStartupJournal.supported || !officialStartupJournalReady ||
      !sameStartupReceipt(officialStartupDiagnostic.journalReceipt, officialStartupOperation) ||
      officialStartupOutcomeUnresolved() || pendingAction || pendingOfficialAction) return false;
  if (action === 'disable' && hasOrphanedStartupRegistration(value)) return true;
  if (action === 'disable') return ['enabled', 'disabled'].includes(value.enabled) &&
    (['ready', 'disabled'].includes(value.task) || value.entry === 'ready') &&
    (['task-scheduler', 'startup-folder', 'none'].includes(value.mechanism) ||
      value.enabled === 'disabled' && hasOwnedStartupDuplicate(value)) && value.user === 'current';
  if (action !== 'enable') return false;
  if (value.enabled === 'not-configured') {
    const official = officialStartupDiagnostic.tunnelForFirstEnable;
    return Boolean(official && official.mcp === 'configured' && official.configuration === 'configured' &&
      ['running', 'stopped'].includes(official.client) && official.paused === false);
  }
  if (value.enabled !== 'disabled' || value.helper !== 'valid' || value.profile !== 'bound' || value.user !== 'current') return false;
  if (value.mechanism === 'startup-folder') return value.entry === 'ready';
  return ['task-scheduler', 'none'].includes(value.mechanism) &&
    ['disabled', 'ready', 'not-observed'].includes(value.task);
}

function renderOfficialStartup(state = controller.getState()) {
  const value = officialStartupDiagnostic?.state;
  for (const [id, key] of [['startupEnabled', 'enabled'], ['startupTask', 'task'], ['startupEntry', 'entry'],
    ['startupMechanism', 'mechanism'], ['startupHelper', 'helper'], ['startupProfile', 'profile'], ['startupUser', 'user']]) {
    text(id, t(value ? officialStartupLabelKeys[value[key]] : '未验证'));
  }
  if (value?.enabled === 'enabled' && !officialStartupReady(value)) {
    text('startupEnabled', t('已登记，恢复未就绪'));
  }
  text('startupFeedback', t(officialStartupControlFeedback));
  $('checkOfficialStartup').disabled = !runtimeDiagnosticEligible(state) || officialStartupDiagnosticBusy || officialStartupControlBusy || officialControlBusy || turnkeyBusy;
  $('officialStartupEnable').disabled = !officialStartupActionPermitted('enable', state);
  $('officialStartupDisable').disabled = !officialStartupActionPermitted('disable', state);
  if (pendingOfficialStartupAction && !officialStartupActionPermitted(pendingOfficialStartupAction, state)) {
    pendingOfficialStartupAction = null;
    $('operationDialog').close();
  }
}

async function checkOfficialStartupStatus({ preferredFallbackHost = null, automatic = false, retryTransportOnce = automatic } = {}) {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state) || officialStartupControlBusy) return;
  if (officialStartupDiagnosticBusy && officialStartupDiagnosticPromise) return officialStartupDiagnosticPromise;
  const revision = ++officialStartupDiagnosticSequence;
  officialStartupDiagnosticBusy = true;
  officialStartupControlFeedback = '正在只读检查登录恢复。';
  render();
  let settled = false;
  let run;
  run = (async () => {
    try {
      const runtime = globalThis.chrome?.runtime;
      const stillEligible = () => revision === officialStartupDiagnosticSequence && runtimeDiagnosticEligible();
      const snapshot = await refreshOfficialStartupJournal();
      if (!stillEligible()) return;
      if (!snapshot?.ok) {
        officialStartupDiagnosticStale = true;
        officialStartupControlFeedback = '登录恢复操作记录不可用或已变化；未发送新的操作。';
        return;
      }
      let journalReceipt = snapshot.record;
      let pending = unresolvedOfficialStartup(journalReceipt) ? journalReceipt : null;
      const pinnedHost = pending?.host;
      let recoveredReceipt = false;
      if (pending && !pending.replyObserved) {
        const response = await readOfficialStartupOperation(runtime, pending);
        if (!stillEligible()) return;
        if (response.kind === 'observed' && response.operation && response.operation.status !== 'in-progress') {
          const saved = await officialStartupJournal.recordReply(pending, response.operation);
          if (saved) {
            recoveredReceipt = saved.status !== 'unknown';
            journalReceipt = saved;
            pending = unresolvedOfficialStartup(saved) ? saved : null;
            await refreshOfficialStartupJournal();
          }
          if (!stillEligible()) return;
        }
      }
      const readOpts = retryTransportOnce ? { retryTransportOnce: true } : {};
      let result = pinnedHost
        ? { ...await readOfficialStartupStatus(runtime, undefined, 5000, pinnedHost, readOpts), host: pinnedHost }
        : await observeOfficialStartupBridge(runtime, { allowWake: () => browserManaged && stillEligible(), retryTransportOnce });
      if (!stillEligible()) return;
      if (!pinnedHost && result.kind === 'unavailable' && ['host-absent', 'transport'].includes(result.reason) &&
          preferredFallbackHost && preferredFallbackHost !== result.host) {
        const fallback = await readOfficialStartupStatus(runtime, undefined, 5000, preferredFallbackHost, readOpts);
        if (!stillEligible()) return;
        if (fallback.kind === 'observed') {
          result = { ...fallback, host: preferredFallbackHost };
        }
      }
      if (result.kind === 'observed') {
        let tunnelForFirstEnable = null;
        if (result.state.enabled === 'not-configured' && !pending) {
          const official = await readOfficialTunnelStatus(runtime, undefined, 5000, result.host, { retryTransportOnce: true });
          if (!stillEligible()) return;
          if (official.kind === 'observed') tunnelForFirstEnable = official.state;
        }
        const readbackConfirmed = pending?.host === result.host && canResolveOfficialStartupUnknown(pending, result.state)
          ? await officialStartupJournal.confirmReadback(pending, result.host, result.state) : null;
        if (!stillEligible()) return;
        if (readbackConfirmed) {
          journalReceipt = readbackConfirmed;
          await refreshOfficialStartupJournal();
          if (!stillEligible()) return;
        }
        officialStartupDiagnostic = { ...result, tunnelForFirstEnable, journalReceipt };
        officialStartupDiagnosticStale = false;
        const { enabled, helper } = result.state;
        const helperUnavailable = ['enabled', 'disabled'].includes(enabled) && ['invalid', 'missing'].includes(helper);
        if (readbackConfirmed) {
          officialStartupControlFeedback = enabled === 'disabled' ?
            '只读复查确认登录恢复未启用；上次操作结果仍未确认，也没有重试。' :
            '只读复查已验证当前登录恢复配置；上次操作结果仍未确认，也没有重试。';
        } else if (recoveredReceipt) {
          officialStartupControlFeedback = '已从原本机桥接读回上次操作的回执；未重新发送操作。';
        } else {
          officialStartupControlFeedback = officialStartupOutcomeUnresolved() ?
            '登录恢复操作结果未知；不会自动重试。' : helperUnavailable ?
              '登录助手不可用，无法在下次登录时用它恢复连接。这不表示当前隧道已断开。请从可信的 Agent Continue 发布包核对登录助手，再点“检查登录恢复”。' :
              '登录恢复只读检查已完成；不代表隧道已启动或对话调用成功。';
        }
      } else {
        officialStartupDiagnosticStale = true;
        officialStartupControlFeedback = result.reason === 'invalid-response' && officialStartupDiagnostic ?
          '本机桥接可能版本过旧或响应无效；请更新 Agent Continue 本机组件。显示上次成功状态。' :
          officialStartupDiagnostic ? '无法刷新登录恢复；显示上次成功状态。' : '登录恢复诊断不可用；未创建、启用或停用计划任务。';
      }
    } catch {
      if (revision === officialStartupDiagnosticSequence) {
        officialStartupDiagnosticStale = true;
        officialStartupControlFeedback = officialStartupDiagnostic ?
          '无法刷新登录恢复；显示上次成功状态。' : '登录恢复诊断不可用；未创建、启用或停用计划任务。';
      }
    } finally {
      settled = true;
      if (!run || officialStartupDiagnosticPromise === run) {
        officialStartupDiagnosticBusy = false;
        officialStartupDiagnosticPromise = null;
      }
      if (revision === officialStartupDiagnosticSequence) render();
    }
  })();
  if (!settled) officialStartupDiagnosticPromise = run;
  return run;
}

async function executeOfficialStartupControl(action) {
  if (!officialStartupActionPermitted(action)) return;
  const original = officialStartupDiagnostic.state;
  const orphaned = action === 'disable' && hasOrphanedStartupRegistration(original);
  const revision = ++officialStartupControlSequence, id = crypto.randomUUID();
  const { host, journalReceipt } = officialStartupDiagnostic;
  officialStartupControlBusy = true;
  officialStartupControlFeedback = action === 'enable' ? '正在启用登录恢复。' : '正在停用登录恢复。';
  render();
  try {
    const stillEligible = () => revision === officialStartupControlSequence && runtimeDiagnosticEligible();
    const permit = async () => stillEligible() &&
      await globalThis.chrome?.permissions?.contains({ permissions: ['nativeMessaging'] }) === true && stillEligible();
    const pending = await officialStartupJournal.begin(journalReceipt, { id, action, host }, permit);
    if (!pending) {
      await refreshOfficialStartupJournal();
      if (stillEligible()) {
        officialStartupDiagnosticStale = true;
        officialStartupControlFeedback = officialStartupOutcomeUnresolved() ? '登录恢复操作结果未知；不会自动重试。' :
          '登录恢复操作记录不可用或已变化；未发送新的操作。';
      }
      return;
    }
    let permitted = false;
    try { permitted = await permit(); } catch {}
    if (!permitted || !stillEligible()) {
      await officialStartupJournal.cancelUnsent(pending);
      await refreshOfficialStartupJournal();
      return;
    }
    if (orphaned && (!await confirmOrphanedStartup(globalThis.chrome?.runtime, host, original) ||
        !stillEligible() || !await permit().catch(() => false))) {
      await officialStartupJournal.cancelUnsent(pending);
      await refreshOfficialStartupJournal();
      if (stillEligible()) {
        officialStartupDiagnosticStale = true;
        officialStartupControlFeedback = '启动登记已变化或无法复查，未发送停用请求。';
      }
      return;
    }
    const result = await controlOfficialStartup(globalThis.chrome?.runtime, action, id, 45000, host);
    const saved = result.kind === 'observed' ? await officialStartupJournal.recordReply(pending, result.operation) : null;
    await refreshOfficialStartupJournal();
    if (!stillEligible()) return;
    if (result.kind === 'observed' && saved) {
      officialStartupDiagnostic = { ...result, host, journalReceipt: saved };
      officialStartupControlFeedback = result.operation.status === 'unknown' ? '登录恢复操作结果未知；不会自动重试。' :
        result.operation.status === 'not-executed' ? '未执行登录恢复变更。' :
        !startupChangeConfirmed(action, result.state) ? '操作已返回，但登录恢复状态未核实，请重新检查。' :
        action === 'enable' ? '登录恢复已启用；需在一次自然登录后验证，不代表隧道或调用已成功。' :
        orphaned && result.state?.enabled === 'disabled' && result.state.mechanism === 'none' ?
          '已停用残留登记，未观测到计划任务或启动快捷方式。' :
        '登录恢复已停用；已停用匹配的计划任务，仅移除本应用拥有的精确 Startup 快捷方式；未更改设备访问或提示词调度。';
    } else {
      officialStartupDiagnostic = null;
      officialStartupControlFeedback = result.kind === 'rejected' ? '登录恢复请求被拒绝；结果未确认，不会自动重试。' :
        '无法确认登录恢复操作结果；不会自动重试。';
    }
  } finally {
    if (revision === officialStartupControlSequence) {
      officialStartupControlBusy = false;
      render();
    }
  }
}

async function withOfficialRecoveryLock(work) {
  if (typeof globalThis.navigator?.locks?.request === 'function') {
    return globalThis.navigator.locks.request(OFFICIAL_RECOVERY_LOCK_NAME, work);
  }
  const next = officialRecoveryMutex.then(work, work);
  officialRecoveryMutex = next.catch(() => undefined);
  return next;
}

async function writeOfficialRepairBlock(nextValue) {
  if (nextValue != null) {
    selfWrittenRepairIds.add(nextValue.id);
    try {
      await adminStorage.set({ [OFFICIAL_REPAIR_BLOCK_KEY]: nextValue });
      lastKnownRepairBlockPresent = true;
      officialOperationStorageReady = true;
      officialOperationSaveFailed = false;
    } catch (error) {
      selfWrittenRepairIds.delete(nextValue.id);
      throw error;
    }
    return;
  }
  const existing = (await adminStorage.get([OFFICIAL_REPAIR_BLOCK_KEY]))[OFFICIAL_REPAIR_BLOCK_KEY];
  if (existing == null) {
    lastKnownRepairBlockPresent = false;
    officialOperationStorageReady = true;
    officialOperationSaveFailed = false;
    return;
  }
  const existingId = typeof existing?.id === 'string' ? existing.id : null;
  if (existingId) selfClearedRepairIds.add(existingId);
  else selfClearingMalformedCount++;
  try {
    await adminStorage.set({ [OFFICIAL_REPAIR_BLOCK_KEY]: null });
    lastKnownRepairBlockPresent = false;
    officialOperationStorageReady = true;
    officialOperationSaveFailed = false;
  } catch (error) {
    if (existingId) selfClearedRepairIds.delete(existingId);
    else selfClearingMalformedCount = Math.max(0, selfClearingMalformedCount - 1);
    throw error;
  }
}

async function executeOfficialRepairUnderLock({ revision, activeHost, automatic = false, fromOnboarding = false }) {
  const stillCurrent = () => revision === officialControlSequence && runtimeDiagnosticEligible();
  const runtime = globalThis.chrome?.runtime;
  let existing;
  try {
    existing = (await adminStorage.get([OFFICIAL_REPAIR_BLOCK_KEY]))[OFFICIAL_REPAIR_BLOCK_KEY];
  } catch {
    if (stillCurrent()) {
      officialOperation = null;
      officialOperationStorageReady = false;
      officialOperationSaveFailed = true;
      officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
    }
    return { kind: 'storage-failed' };
  }
  if (!stillCurrent()) return { kind: 'cancelled' };
  if (existing != null) {
    if (validOfficialRepairBlock(existing)) {
      officialOperation = Object.freeze({ id: existing.id, action: 'repair', status: 'unknown' });
      lastKnownRepairBlockPresent = true;
      officialOperationStorageReady = true;
      officialOperationSaveFailed = false;
      officialControlFeedback = '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。';
    } else {
      officialOperation = null;
      lastKnownRepairBlockPresent = false;
      officialOperationStorageReady = false;
      officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
    }
    return { kind: 'blocked' };
  }

  let probeHost = activeHost;
  let probe = await readOfficialTunnelStatus(runtime, undefined, 5000, activeHost, { retryTransportOnce: true });
  if (probe.kind === 'unavailable' && ['host-absent', 'transport'].includes(probe.reason)) {
    const preferredHost = browserManaged ? BROWSER_WAKE_HOST : HOST;
    const alternateHost = activeHost === preferredHost ? (preferredHost === BROWSER_WAKE_HOST ? HOST : BROWSER_WAKE_HOST) : preferredHost;
    const fallback = await readOfficialTunnelStatus(runtime, undefined, 5000, alternateHost, { retryTransportOnce: true });
    if (fallback.kind === 'observed') {
      probe = fallback;
      probeHost = alternateHost;
      observedOfficialHost = alternateHost;
    }
  }
  if (!stillCurrent()) return { kind: 'cancelled' };
  if (probe.kind !== 'observed') {
    officialTunnelDiagnosticStale = true;
    if (stillCurrent()) {
      officialControlFeedback = fromOnboarding
        ? '已完成配置，但刷新隧道状态失败；请手动检查官方隧道状态。'
        : '无法刷新现有 MCP 与官方隧道；显示上次成功状态。';
    }
    return { kind: 'probe-unavailable' };
  }
  officialTunnelDiagnostic = probe;
  officialTunnelDiagnosticStale = false;
  if (!officialActionPermitted('repair', controller.getState(), { ignoreControlBusy: true })) {
    if (stillCurrent()) {
      const s = probe.state;
      officialControlFeedback = fromOnboarding
        ? (s.paused === false && s.mcp === 'configured' && s.configuration === 'configured' &&
            s.tunnel === 'ready' && s.mcpHealth !== 'failed'
          ? '已开启开机与浏览器自动恢复；当前官方隧道已就绪。'
          : '已开启开机与浏览器自动恢复；当前官方隧道尚未就绪，请检查状态。')
        : '尚未更改官方运行时。';
    }
    return { kind: 'not-permitted' };
  }

  const id = crypto.randomUUID();
  try {
    await writeOfficialRepairBlock({ id, action: 'repair', status: 'unknown' });
  } catch {
    if (stillCurrent()) {
      officialOperation = null;
      officialOperationStorageReady = false;
      officialOperationSaveFailed = true;
      officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
    }
    return { kind: 'storage-failed' };
  }

  officialControlFeedback = automatic ? '正在自动修复官方运行时。' : '正在修复官方运行时。';
  render();
  const result = await controlOfficialRuntime(runtime, 'repair', id, 45000, probeHost);
  officialLastRepairAt = Date.now();
  if (result.kind === 'observed' && ['settled', 'not-executed'].includes(result.operation.status)) {
    try {
      await writeOfficialRepairBlock(null);
    } catch {
      if (stillCurrent()) {
        officialOperation = { id, action: 'repair', status: 'unknown' };
        officialOperationStorageReady = false;
        officialOperationSaveFailed = true;
      }
      return result;
    }
  }
  if (!stillCurrent()) return { kind: 'cancelled' };
  if (result.kind === 'observed') {
    officialTunnelDiagnostic = { kind: 'observed', state: result.state };
    officialOperation = result.operation;
    officialControlFeedback = result.operation.status === 'unknown' ? '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。' :
      result.operation.status === 'not-executed' ? '未执行；未建立就绪或对话访问。' :
      result.operation.status === 'in-progress' ? '官方运行时操作仍在进行；结果未确认。' :
      '官方运行时修复已收尾；请以当前健康状态为准，不代表对话授权或调用成功。';
  } else {
    officialOperation = { id, action: 'repair', status: 'unknown' };
    officialControlFeedback = result.kind === 'rejected' ? '官方运行时请求被拒绝；结果未确认，不会自动重试。' :
      '无法确认官方运行时操作结果；不会自动重试。';
  }
  return result;
}

async function executeOfficialControl(action, automatic = false) {
  if (!officialActionPermitted(action)) return;
  const revision = officialControlSequence, id = crypto.randomUUID();
  officialControlBusy = true;
  officialOperationSaveFailed = false;
  officialAutoRepairPreferenceFailed = false;
  officialControlFeedback = automatic ? '正在自动修复官方运行时。' :
    action === 'adopt' ? '正在启用官方运行时。' :
    action === 'repair' ? '正在修复官方运行时。' :
    action === 'upgrade-mcp' ? '正在升级为内置完整 Windows 控制 MCP。' :
    action === 'enable-recovery' ? '正在启用开机与浏览器自动恢复。' :
    '正在撤销官方运行时设备访问。';
  render();
  try {
    await withOfficialRecoveryLock(async () => {
      const stillCurrent = () => revision === officialControlSequence && runtimeDiagnosticEligible();
      if (!stillCurrent()) return;
      const runtime = globalThis.chrome?.runtime;
      const activeHost = observedOfficialHost || (browserManaged ? BROWSER_WAKE_HOST : HOST);

      if (action === 'repair') {
        await executeOfficialRepairUnderLock({ revision, activeHost, automatic });
        return;
      }

      if (action === 'upgrade-mcp') {
        let existingBlock;
        try {
          existingBlock = (await adminStorage.get([OFFICIAL_REPAIR_BLOCK_KEY]))[OFFICIAL_REPAIR_BLOCK_KEY];
        } catch {
          if (stillCurrent()) {
            officialOperation = null;
            officialOperationStorageReady = false;
            officialOperationSaveFailed = true;
            officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
          }
          return;
        }
        if (!stillCurrent()) return;
        if (existingBlock != null) {
          if (validOfficialRepairBlock(existingBlock)) {
            officialOperation = Object.freeze({ id: existingBlock.id, action: 'repair', status: 'unknown' });
            lastKnownRepairBlockPresent = true;
            officialOperationStorageReady = true;
            officialControlFeedback = '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。';
          } else {
            officialOperation = null;
            lastKnownRepairBlockPresent = false;
            officialOperationStorageReady = false;
            officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
          }
          return;
        }
        try {
          await writeOfficialRepairBlock({ id, action: 'repair', status: 'unknown' });
        } catch {
          if (stillCurrent()) {
            officialOperation = null;
            officialOperationStorageReady = false;
            officialOperationSaveFailed = true;
            officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
          }
          return;
        }
        const upgradeResult = await upgradeOfficialRuntimeMcp(runtime, id, 45000, activeHost);
        if (upgradeResult.kind === 'observed' && ['settled', 'not-executed'].includes(upgradeResult.operation.status)) {
          try {
            await writeOfficialRepairBlock(null);
          } catch {
            if (stillCurrent()) {
              officialOperation = { id, action: 'repair', status: 'unknown' };
              officialOperationStorageReady = false;
              officialOperationSaveFailed = true;
            }
            return;
          }
        }
        if (!stillCurrent()) return;
        if (upgradeResult.kind === 'observed') {
          officialTunnelDiagnostic = { kind: 'observed', state: upgradeResult.state };
          officialOperation = upgradeResult.operation;
          officialControlFeedback = upgradeResult.operation.status === 'unknown'
            ? '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。'
            : upgradeResult.operation.status === 'not-executed'
              ? '未执行；未建立就绪或对话访问。'
              : upgradeResult.operation.status === 'in-progress'
                ? '官方运行时操作仍在进行；结果未确认。'
                : '已升级为内置完整 Windows 控制 MCP 并开启 409 初始化开关；请在 ChatGPT 插件页对现有连接点击刷新。';
          if (upgradeResult.operation.status === 'settled') {
            await checkOfficialStartupStatus({ preferredFallbackHost: activeHost });
            await inspectOfficialMcpTools({ fromTurnkey: true });
          }
        } else {
          officialOperation = { id, action: 'repair', status: 'unknown' };
          officialControlFeedback = upgradeResult.kind === 'rejected'
            ? '官方运行时请求被拒绝；结果未确认，不会自动重试。'
            : '无法确认官方运行时操作结果；不会自动重试。';
        }
        return;
      }

      if (action === 'enable-recovery') {
        let existingBlock;
        try {
          existingBlock = (await adminStorage.get([OFFICIAL_REPAIR_BLOCK_KEY]))[OFFICIAL_REPAIR_BLOCK_KEY];
        } catch {
          if (stillCurrent()) {
            officialOperationStorageReady = false;
            officialOperationSaveFailed = true;
            officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
          }
          return;
        }
        if (!stillCurrent()) return;
        if (existingBlock != null) {
          if (validOfficialRepairBlock(existingBlock)) {
            officialOperation = Object.freeze({ id: existingBlock.id, action: 'repair', status: 'unknown' });
            lastKnownRepairBlockPresent = true;
            officialOperationStorageReady = true;
            officialControlFeedback = '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。';
          } else {
            officialOperationStorageReady = false;
            lastKnownRepairBlockPresent = false;
            officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
          }
          return;
        }
        if (officialStartupOutcomeUnresolved()) {
          officialControlFeedback = '登录恢复操作结果未知；请先在登录恢复区核对后再试。';
          return;
        }

        const stBefore = officialStartupDiagnostic?.state;
        if (!stBefore || stBefore.profile !== 'bound' || !['enabled', 'disabled'].includes(stBefore.enabled)) {
          const adoptResult = await controlOfficialRuntime(runtime, 'adopt', crypto.randomUUID(), 45000, activeHost);
          if (adoptResult.kind === 'observed' && adoptResult.operation.status === 'settled') {
            try {
              await writeOfficialRepairBlock(null);
            } catch {
              officialOperationStorageReady = false;
              officialOperationSaveFailed = true;
              if (stillCurrent()) officialControlFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
              return;
            }
          }
          if (!stillCurrent()) return;
          if (adoptResult.kind === 'observed') {
            officialTunnelDiagnostic = { kind: 'observed', state: adoptResult.state };
            officialOperation = adoptResult.operation;
            officialControlFeedback = adoptResult.operation.status === 'unknown' ? '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。' :
              adoptResult.operation.status === 'not-executed' ? '未执行；未建立就绪或对话访问。' :
              adoptResult.operation.status === 'in-progress' ? '官方运行时操作仍在进行；结果未确认。' :
              '已启用现有官方运行时；未创建隧道，也不代表对话授权或调用成功。';
          } else {
            officialOperation = { id: crypto.randomUUID(), action: 'adopt', status: 'unknown' };
            officialControlFeedback = adoptResult.kind === 'rejected' ? '官方运行时请求被拒绝；结果未确认，不会自动重试。' :
              '无法确认官方运行时操作结果；不会自动重试。';
          }
          if (!(adoptResult.kind === 'observed' && adoptResult.operation.status === 'settled')) return;
        }

        await checkOfficialStartupStatus({ preferredFallbackHost: activeHost });
        if (!stillCurrent()) return;
        if (officialStartupDiagnosticStale || officialStartupDiagnostic?.kind !== 'observed') {
          officialControlFeedback = '启用登录恢复前未能读取状态；自动修复保持关闭。';
          return;
        }

        const st = officialStartupDiagnostic.state;
        const startupHost = officialStartupDiagnostic.host;
        if (['disabled', 'not-configured'].includes(st.enabled)) {
          if (!officialStartupActionPermitted('enable', controller.getState(), { ignoreControlBusy: true })) {
            officialControlFeedback = '启用登录恢复未完成；自动修复保持关闭。';
            return;
          }
          const pending = await officialStartupJournal.begin(
            officialStartupDiagnostic.journalReceipt,
            { id: crypto.randomUUID(), action: 'enable', host: startupHost },
            () => true,
          );
          if (!pending) {
            await refreshOfficialStartupJournal();
            if (stillCurrent()) officialControlFeedback = '启用登录恢复未完成；自动修复保持关闭。';
            return;
          }
          if (!stillCurrent()) {
            await officialStartupJournal.cancelUnsent(pending);
            return;
          }
          const enableResult = await controlOfficialStartup(runtime, 'enable', pending.id, 45000, startupHost);
          const saved = enableResult.kind === 'observed'
            ? await officialStartupJournal.recordReply(pending, enableResult.operation)
            : null;
          await refreshOfficialStartupJournal();
          await checkOfficialStartupStatus({ preferredFallbackHost: startupHost });
          if (!stillCurrent()) return;
          if (!saved || enableResult.kind !== 'observed' || enableResult.operation.status !== 'settled') {
            officialControlFeedback = '启用登录恢复未完成；自动修复保持关闭。';
            return;
          }
        }

        const verifiedSt = officialStartupDiagnostic?.state;
        const startupVerified = officialStartupReady(verifiedSt);
        if (!startupVerified) {
          officialControlFeedback = '启用登录恢复未完成；自动修复保持关闭。';
          return;
        }

        const previousAutoRepair = officialAutoRepairEnabled;
        try {
          await adminStorage.set({ [OFFICIAL_AUTO_REPAIR_KEY]: true });
          officialAutoRepairEnabled = true;
          officialAutoRepairPreferenceFailed = false;
          if (!stillCurrent()) return;
        } catch {
          officialAutoRepairEnabled = previousAutoRepair;
          officialAutoRepairPreferenceFailed = true;
          if (stillCurrent()) officialControlFeedback = '启用登录恢复未完成；自动修复保持关闭。';
          return;
        }

        if (officialTunnelDiagnosticBusy && officialTunnelDiagnosticPromise) await officialTunnelDiagnosticPromise;
        officialTunnelDiagnosticSequence++;
        officialTunnelDiagnosticBusy = false;
        officialTunnelDiagnosticPromise = null;
        await checkOfficialTunnelStatus();
        if (!stillCurrent()) return;
        if (officialTunnelDiagnosticStale || !officialTunnelDiagnostic?.state) {
          officialControlFeedback = '已完成配置，但刷新隧道状态失败；请手动检查官方隧道状态。';
          return;
        }
        const s = officialTunnelDiagnostic.state;
        if (needsOfficialRepair(s)) {
          await executeOfficialRepairUnderLock({ revision, activeHost: observedOfficialHost || activeHost, automatic: true, fromOnboarding: true });
        } else if (s.paused === false && s.mcp === 'configured' && s.configuration === 'configured' && s.tunnel === 'ready' && s.mcpHealth !== 'failed') {
          officialControlFeedback = '已开启开机与浏览器自动恢复；当前官方隧道已就绪。';
        } else {
          officialControlFeedback = '已开启开机与浏览器自动恢复；当前官方隧道尚未就绪，请检查状态。';
        }
        return;
      }

      const result = await controlOfficialRuntime(runtime, action, id, 45000, activeHost);
      if (result.kind === 'observed' && result.operation.status === 'settled') {
        try { await saveOfficialRepairBlock(result.operation); }
        catch {
          officialOperationStorageReady = false;
          officialOperationSaveFailed = true;
        }
      }
      if (!stillCurrent()) return;
      if (result.kind === 'observed') {
        officialTunnelDiagnostic = { kind: 'observed', state: result.state };
        officialOperation = result.operation;
        officialControlFeedback = result.operation.status === 'unknown' ? '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。' :
          result.operation.status === 'not-executed' ? '未执行；未建立就绪或对话访问。' :
          result.operation.status === 'in-progress' ? '官方运行时操作仍在进行；结果未确认。' :
          action === 'adopt' ? '已启用现有官方运行时；未创建隧道，也不代表对话授权或调用成功。' :
          '官方运行时设备访问已撤销；提示词调度未更改。';
      } else {
        officialOperation = { id, action, status: 'unknown' };
        officialControlFeedback = result.kind === 'rejected' ? '官方运行时请求被拒绝；结果未确认，不会自动重试。' :
          '无法确认官方运行时操作结果；不会自动重试。';
      }
    });
  } finally {
    if (action === 'repair' || action === 'enable-recovery' || action === 'upgrade-mcp') officialLastRepairAt = Date.now();
    officialLastPollAt = 0;
    officialControlBusy = false;
    render();
  }
}

async function saveOfficialRepairBlock(operation) {
  const blocked = operation?.action === 'repair' && operation.status === 'unknown';
  const cleared = operation && ['adopt', 'revoke'].includes(operation.action) && operation.status === 'settled';
  if (!blocked && !cleared) return;
  await writeOfficialRepairBlock(blocked ? { id: operation.id, action: 'repair', status: 'unknown' } : null);
}

async function loadOfficialRepairBlock({ fromStorageChange = false, hasNewValue = false, newValue = undefined } = {}) {
  const hadPriorBlock = lastKnownRepairBlockPresent;
  try {
    const saved = hasNewValue ? newValue : (await adminStorage.get([OFFICIAL_REPAIR_BLOCK_KEY]))[OFFICIAL_REPAIR_BLOCK_KEY];
    if (saved !== null && saved !== undefined && !validOfficialRepairBlock(saved)) throw new Error('invalid_official_repair_block');
    officialOperation = validOfficialRepairBlock(saved) ? Object.freeze({ id: saved.id, action: 'repair', status: 'unknown' }) : null;
    lastKnownRepairBlockPresent = Boolean(officialOperation);
    officialOperationStorageReady = true;
    officialOperationSaveFailed = false;
    if (officialOperation) officialControlFeedback = '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。';
    else if (fromStorageChange && hadPriorBlock) officialControlFeedback = '官方运行时操作状态已更新；请查看当前状态。';
  } catch {
    officialOperation = null;
    officialOperationStorageReady = false;
    lastKnownRepairBlockPresent = false;
  }
  render();
}

async function maybeAutoRepairOfficialRuntime() {
  if (!officialAutoRepairLoaded || !officialAutoRepairEnabled || !officialActionPermitted('repair') ||
      Date.now() - officialLastRepairAt < 60000) return;
  await executeOfficialControl('repair', true);
}

async function loadOfficialRepairPreference() {
  try {
    const values = await adminStorage.get([OFFICIAL_AUTO_REPAIR_KEY, OFFICIAL_FLEET_AUTO_REPAIR_KEY]);
    officialAutoRepairEnabled = values[OFFICIAL_AUTO_REPAIR_KEY] === true;
    officialFleetAutoRepairEnabled = values[OFFICIAL_FLEET_AUTO_REPAIR_KEY] === true;
  } catch { officialAutoRepairEnabled = false; officialFleetAutoRepairEnabled = false; }
  officialAutoRepairLoaded = true;
  render();
}

function setOfficialFleetFeedback(key, ...values) {
  officialFleetFeedbackArgs = [key, ...values];
}

function renderOfficialFleet(state = controller.getState()) {
  const eligible = runtimeDiagnosticEligible(state) && !officialControlBusy && !turnkeyBusy;
  $('refreshOfficialFleet').disabled = !eligible || officialFleetBusy;
  $('recoverOfficialFleet').disabled = !eligible || officialFleetBusy;
  $('officialFleetAutoRepair').checked = officialFleetAutoRepairEnabled;
  $('officialFleetAutoRepair').disabled = !state.initialized || officialControlBusy || turnkeyBusy;
  $('fleetAliasInput').disabled = !eligible || officialFleetBusy;
  $('fleetTunnelIdInput').disabled = !eligible || officialFleetBusy;
  $('fleetApiKeyRefInput').disabled = !eligible || officialFleetBusy;
  $('fleetMcpCommandInput').disabled = !eligible || officialFleetBusy;
  $('provisionOfficialAlias').disabled = !eligible || officialFleetBusy;
  const [fbKey, ...fbVals] = officialFleetFeedbackArgs;
  text('officialFleetFeedback', fbVals.length
    ? fbVals.reduce((acc, v, i) => acc.replace(`{${i}}`, String(v)), t(fbKey))
    : t(fbKey));
  const container = $('officialFleetList');
  container.replaceChildren();
  const aliases = officialFleetDiagnostic?.fleet?.aliases ?? [];
  for (const item of aliases) {
    const card = document.createElement('div');
    card.className = 'fleet-entry';
    const hdr = document.createElement('div');
    hdr.className = 'fleet-entry-header';
    const title = document.createElement('span');
    title.textContent = `${item.alias} (tunnel_...${item.tunnelIdSuffix})`;
    const pausedTag = document.createElement('span');
    pausedTag.textContent = item.paused === null ? t('未启用') : item.paused ? t('已暂停') : t('已启用');
    hdr.append(title, pausedTag);
    const meta = document.createElement('div');
    meta.className = 'fleet-entry-meta';
    const tunnelLabel = t(runtimeLabelKeys[item.tunnel] ?? '未知');
    const clientLabel = t(runtimeLabelKeys[item.client] ?? '未知');
    const initLabel = item.profileInitNotification === true ? t('已开启（409 已免疫）')
      : item.profileInitNotification === false ? t('未开启（Legacy 409 风险）') : t('未验证');
    meta.textContent = t('状态：{0} · 客户端：{1} · 409：{2} · 工具：{3}')
      .replace('{0}', tunnelLabel).replace('{1}', clientLabel).replace('{2}', initLabel).replace('{3}', String(item.toolCount));
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (item.paused === true) {
      const btnAdopt = document.createElement('button');
      btnAdopt.type = 'button';
      btnAdopt.dataset.fleetAlias = item.alias;
      btnAdopt.dataset.fleetAction = 'adopt';
      btnAdopt.textContent = t('启用');
      btnAdopt.disabled = !eligible || officialFleetBusy || item.configuration !== 'configured';
      actions.append(btnAdopt);
    }
    const btnRepair = document.createElement('button');
    btnRepair.type = 'button';
    btnRepair.dataset.fleetAlias = item.alias;
    btnRepair.dataset.fleetAction = 'repair';
    btnRepair.textContent = item.paused === null ? t('启用') + ' & ' + t('启动/修复') : t('启动/修复');
    btnRepair.disabled = !eligible || officialFleetBusy || item.paused === true || item.configuration !== 'configured';
    const btnRevoke = document.createElement('button');
    btnRevoke.type = 'button';
    btnRevoke.dataset.fleetAlias = item.alias;
    btnRevoke.dataset.fleetAction = 'revoke';
    btnRevoke.textContent = t('暂停/停止');
    btnRevoke.disabled = !eligible || officialFleetBusy || item.paused !== false;
    actions.append(btnRepair, btnRevoke);
    card.append(hdr, meta, actions);
    container.append(card);
  }
}

async function runOfficialFleetBridge(fn) {
  const preferredHost = browserManaged ? BROWSER_WAKE_HOST : HOST;
  const primaryHost = observedOfficialHost || preferredHost;
  let result = await fn(primaryHost);
  if (result.kind === 'unavailable' && ['host-absent', 'transport'].includes(result.reason)) {
    const altHost = primaryHost === BROWSER_WAKE_HOST ? HOST : BROWSER_WAKE_HOST;
    const fallback = await fn(altHost);
    if (fallback.kind === 'observed') {
      observedOfficialHost = altHost;
      return fallback;
    }
  }
  return result;
}

async function scanOfficialFleet({ fromTurnkey = false } = {}) {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state) || officialFleetBusy || officialControlBusy || (!fromTurnkey && turnkeyBusy)) return;
  const revision = ++officialFleetSequence;
  officialFleetBusy = true;
  officialFleetDiagnostic = null;
  setOfficialFleetFeedback('正在扫描全部独立账号隧道配置。');
  render();
  try {
    const result = await runOfficialFleetBridge(h => readOfficialTunnelFleet(globalThis.chrome?.runtime, undefined, 6000, h));
    if (revision !== officialFleetSequence || !runtimeDiagnosticEligible()) return;
    if (result.kind === 'observed') {
      officialFleetDiagnostic = result;
      if (!result.fleet.aliases.length) setOfficialFleetFeedback('未发现任何官方 tunnel-client profile。');
      else setOfficialFleetFeedback('已扫描 {0} 个隧道配置（运行中进程：{1}）。', result.fleet.aliases.length, result.fleet.clientCount);
      return result.fleet;
    } else {
      setOfficialFleetFeedback('无法读取多账号隧道列表；请确认本机桥接可用。');
    }
  } catch {
    if (revision === officialFleetSequence) setOfficialFleetFeedback('无法读取多账号隧道列表；请确认本机桥接可用。');
  } finally {
    if (revision === officialFleetSequence) { officialFleetBusy = false; render(); }
  }
}

async function mutateOfficialFleetAlias(action, alias) {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state) || officialFleetBusy || officialControlBusy || turnkeyBusy) return;
  const revision = ++officialFleetSequence;
  officialFleetBusy = true;
  setOfficialFleetFeedback('正在操作隧道 {0}。', alias);
  render();
  try {
    const result = await runOfficialFleetBridge(h => controlOfficialTunnelAlias(globalThis.chrome?.runtime, action, alias, undefined, 45000, h));
    if (revision !== officialFleetSequence || !runtimeDiagnosticEligible()) return;
    if (result.kind === 'observed') {
      officialFleetDiagnostic = { kind: 'observed', fleet: result.fleet };
      setOfficialFleetFeedback(
        result.operation.status === 'settled' ? '隧道 {0} 已更新。'
          : result.operation.status === 'not-executed' ? '隧道 {0} 未执行变更。' : '隧道 {0} 操作结果未知。',
        alias
      );
    } else {
      setOfficialFleetFeedback('无法读取多账号隧道列表；请确认本机桥接可用。');
    }
  } catch {
    if (revision === officialFleetSequence) setOfficialFleetFeedback('隧道 {0} 操作结果未知。', alias);
  } finally {
    if (revision === officialFleetSequence) { officialFleetBusy = false; render(); }
  }
}

async function recoverAllFleetTunnels({ fromTurnkey = false } = {}) {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state) || officialFleetBusy || officialControlBusy || (!fromTurnkey && turnkeyBusy)) return;
  const revision = ++officialFleetSequence;
  officialFleetBusy = true;
  setOfficialFleetFeedback('正在拉起全部未暂停独立账号隧道。');
  render();
  try {
    const result = await runOfficialFleetBridge(h => recoverOfficialTunnelFleet(globalThis.chrome?.runtime, undefined, 60000, h));
    if (revision !== officialFleetSequence || !runtimeDiagnosticEligible()) return;
    if (result.kind === 'observed') {
      officialFleetDiagnostic = { kind: 'observed', fleet: result.fleet };
      setOfficialFleetFeedback(result.operation.status === 'settled'
        ? '已拉起或修复全部待恢复隧道。'
        : result.operation.status === 'not-executed'
          ? '没有需要启动或修复的已启用独立隧道。' : '批量拉起结果部分未知；请检查列表状态。');
    } else {
      setOfficialFleetFeedback('无法读取多账号隧道列表；请确认本机桥接可用。');
    }
  } catch {
    if (revision === officialFleetSequence) setOfficialFleetFeedback('批量拉起结果部分未知；请检查列表状态。');
  } finally {
    if (revision === officialFleetSequence) { officialFleetBusy = false; render(); }
  }
}

async function provisionNewFleetAlias() {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state) || officialFleetBusy || officialControlBusy || turnkeyBusy) return;
  const alias = $('fleetAliasInput').value.trim();
  const tunnelId = $('fleetTunnelIdInput').value.trim();
  const apiKeyRef = $('fleetApiKeyRefInput').value.trim();
  const mcpCommand = $('fleetMcpCommandInput').value.trim() || null;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(alias) || !/^tunnel_(?:[a-z0-9]{4}_)?[a-z0-9]{32}$/.test(tunnelId) ||
      !/^(?:file|env):[^\x00-\x1f\x7f]{1,1024}$/.test(apiKeyRef)) {
    setOfficialFleetFeedback('请填写合法的别名（小写字母/数字/连字符）、tunnel_id（tunnel_...）及 file:/env: 密钥引用。');
    render();
    return;
  }
  const revision = ++officialFleetSequence;
  officialFleetBusy = true;
  setOfficialFleetFeedback('正在创建并启动独立账号隧道。');
  render();
  try {
    const result = await runOfficialFleetBridge(h => provisionOfficialTunnelAlias(
      globalThis.chrome?.runtime, { alias, tunnelId, apiKeyRef, mcpCommand }, undefined, 45000, h
    ));
    if (revision !== officialFleetSequence || !runtimeDiagnosticEligible()) return;
    if (result.kind === 'observed') {
      officialFleetDiagnostic = { kind: 'observed', fleet: result.fleet };
      if (result.operation.status === 'settled') {
        $('fleetAliasInput').value = '';
        $('fleetTunnelIdInput').value = '';
        $('fleetApiKeyRefInput').value = '';
        setOfficialFleetFeedback('新独立账号隧道已创建并就绪。');
      } else {
        setOfficialFleetFeedback('未能创建独立账号隧道；请核对别名是否重复、tunnel_id 与 file:/env: 密钥引用是否有效。');
      }
    } else {
      setOfficialFleetFeedback('未能创建独立账号隧道；请核对别名是否重复、tunnel_id 与 file:/env: 密钥引用是否有效。');
    }
  } catch {
    if (revision === officialFleetSequence) setOfficialFleetFeedback('未能创建独立账号隧道；请核对别名是否重复、tunnel_id 与 file:/env: 密钥引用是否有效。');
  } finally {
    if (revision === officialFleetSequence) { officialFleetBusy = false; render(); }
  }
}

function renderRuntimeDiagnostics(state = controller.getState()) {
  const value = runtimeDiagnostic?.state;
  for (const [id, key] of [['runtimeInstallation', 'installation'], ['runtimeConfiguration', 'configuration'],
    ['runtimeTunnel', 'tunnel']]) {
    text(id, t(value ? runtimeLabelKeys[value[key]] : '未验证'));
  }
  text('runtimeChat', t('未验证'));
  text('runtimePayload', renderRuntimePayloadState(runtimeDiagnostic?.payload, getLanguage()));
  text('runtimeFeedback', t(runtimeRepairPreferenceFailed ? '自动修复设置保存失败；已恢复原设置。' : runtimeDiagnosticFeedback));
  $('checkRuntimeStatus').disabled = !runtimeDiagnosticEligible(state) || runtimeDiagnosticBusy;
  $('autoRepairSavedConnection').checked = runtimeAutoRepairEnabled;
  $('autoRepairSavedConnection').disabled = !state.initialized || runtimeRepairBusy;
}

async function checkRuntimeStatus({ auditPayload = false, automatic = false, retryTransportOnce = automatic } = {}) {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state)) return;
  if (runtimeDiagnosticBusy && runtimeDiagnosticPromise) {
    const inflight = runtimeDiagnosticPromise;
    const inflightAudited = runtimeDiagnosticPromiseAudited;
    await inflight;
    if (auditPayload && !inflightAudited && runtimeDiagnosticEligible()) {
      return checkRuntimeStatus({ auditPayload: true, automatic, retryTransportOnce });
    }
    return;
  }
  const revision = ++runtimeDiagnosticSequence;
  runtimeDiagnosticBusy = true;
  runtimeDiagnosticPromiseAudited = Boolean(auditPayload);
  runtimeDiagnosticFeedback = '正在只读检查 MCP 与隧道。';
  render();
  let settled = false;
  let run;
  run = (async () => {
    try {
      const preferredHost = browserManaged ? BROWSER_WAKE_HOST : HOST;
      const primaryHost = observedRuntimeHost || preferredHost;
      let usedHost = primaryHost;
      const readOptions = retryTransportOnce ? { auditPayload, retryTransportOnce: true } : { auditPayload };
      let result = await readRuntimeStatus(globalThis.chrome?.runtime, undefined, 5000, primaryHost, readOptions);
      if (revision !== runtimeDiagnosticSequence || !runtimeDiagnosticEligible()) return;
      if (result.kind === 'unavailable' && ['host-absent', 'transport'].includes(result.reason)) {
        const alternateHost = primaryHost === BROWSER_WAKE_HOST ? HOST : BROWSER_WAKE_HOST;
        const fallback = await readRuntimeStatus(globalThis.chrome?.runtime, undefined, 5000, alternateHost, readOptions);
        if (revision !== runtimeDiagnosticSequence || !runtimeDiagnosticEligible()) return;
        if (fallback.kind === 'observed') {
          result = fallback;
          usedHost = alternateHost;
        }
      }
      if (result.kind === 'observed') {
        observedRuntimeHost = usedHost;
        const retainedPayload = runtimeDiagnostic?.payload;
        runtimeDiagnostic = !auditPayload && !result.payload && retainedPayload ? { ...result, payload: retainedPayload } : result;
        runtimeDiagnosticStale = false;
        runtimeDiagnosticFeedback = '只读诊断已完成；不代表对话授权或远端调用成功。';
      } else {
        runtimeDiagnosticStale = true;
        runtimeDiagnosticFeedback = result.reason === 'host-absent' ?
          '未获得本机桥接权限；未发起诊断。' : result.reason === 'invalid-response' && runtimeDiagnostic ?
            '本机桥接可能版本过旧或响应无效；请更新 Agent Continue 本机组件。显示上次成功状态。' :
            runtimeDiagnostic ? '无法刷新本机诊断；显示上次成功状态。' : '本机诊断不可用；未启动或修复任何组件。';
      }
    } catch {
      if (revision === runtimeDiagnosticSequence) {
        runtimeDiagnosticStale = true;
        runtimeDiagnosticFeedback = runtimeDiagnostic ?
          '无法刷新本机诊断；显示上次成功状态。' : '本机诊断不可用；未启动或修复任何组件。';
      }
    } finally {
      settled = true;
      if (!run || runtimeDiagnosticPromise === run) {
        runtimeDiagnosticBusy = false;
        runtimeDiagnosticPromise = null;
        runtimeDiagnosticPromiseAudited = false;
      }
      if (revision === runtimeDiagnosticSequence) render();
    }
  })();
  if (!settled) runtimeDiagnosticPromise = run;
  return run;
}

async function checkOfficialTunnelStatus({ automatic = false, retryTransportOnce = automatic } = {}) {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state)) return;
  if (officialTunnelDiagnosticBusy && officialTunnelDiagnosticPromise) return officialTunnelDiagnosticPromise;
  officialLastPollAt = Date.now();
  const revision = ++officialTunnelDiagnosticSequence;
  officialTunnelDiagnosticBusy = true;
  officialFallbackUsed = false;
  officialTunnelDiagnosticFeedback = '正在只读检查现有 MCP 与官方隧道。';
  render();
  let settled = false;
  let run;
  run = (async () => {
    try {
      const preferredHost = browserManaged ? BROWSER_WAKE_HOST : HOST;
      const primaryHost = observedOfficialHost || preferredHost;
      let usedHost = primaryHost;
      const readOptions = retryTransportOnce ? { retryTransportOnce: true } : {};
      let result = await readOfficialTunnelStatus(globalThis.chrome?.runtime, undefined, 5000, primaryHost, readOptions);
      if (revision !== officialTunnelDiagnosticSequence || !runtimeDiagnosticEligible()) return;
      if (result.kind === 'unavailable' && ['host-absent', 'transport'].includes(result.reason)) {
        const alternateHost = primaryHost === BROWSER_WAKE_HOST ? HOST : BROWSER_WAKE_HOST;
        const fallback = await readOfficialTunnelStatus(globalThis.chrome?.runtime, undefined, 5000, alternateHost, readOptions);
        if (revision !== officialTunnelDiagnosticSequence || !runtimeDiagnosticEligible()) return;
        if (fallback.kind === 'observed') {
          result = fallback;
          usedHost = alternateHost;
        }
      }
      if (result.kind === 'observed') {
        observedOfficialHost = usedHost;
        officialFallbackUsed = usedHost !== preferredHost;
        officialTunnelDiagnostic = result;
        officialTunnelDiagnosticStale = false;
        officialTunnelDiagnosticFeedback = officialFallbackUsed
          ? '现有 MCP 与官方隧道只读检查已完成（已自动切换到可用本机桥接）；不代表对话授权或远端调用成功。'
          : '现有 MCP 与官方隧道只读检查已完成；不代表对话授权或远端调用成功。';
      } else {
        officialTunnelDiagnosticStale = true;
        officialTunnelDiagnosticFeedback = result.reason === 'host-absent' ?
          '未获得本机桥接权限；未发起诊断。' : result.reason === 'invalid-response' && officialTunnelDiagnostic ?
            '本机桥接可能版本过旧或响应无效；请更新 Agent Continue 本机组件。显示上次成功状态。' :
            officialTunnelDiagnostic ? '无法刷新现有 MCP 与官方隧道；显示上次成功状态。' : '本机诊断不可用；未启动或修复任何组件。';
      }
    } catch {
      if (revision === officialTunnelDiagnosticSequence) {
        officialTunnelDiagnosticStale = true;
        officialTunnelDiagnosticFeedback = officialTunnelDiagnostic ?
          '无法刷新现有 MCP 与官方隧道；显示上次成功状态。' : '本机诊断不可用；未启动或修复任何组件。';
      }
    } finally {
      settled = true;
      if (!run || officialTunnelDiagnosticPromise === run) {
        officialTunnelDiagnosticBusy = false;
        officialTunnelDiagnosticPromise = null;
      }
      if (revision === officialTunnelDiagnosticSequence) render();
    }
  })();
  if (!settled) officialTunnelDiagnosticPromise = run;
  return run;
}

function discoveredToolCount(state) {
  return state?.available === true && state.serverDiscoverOk === true &&
    Number.isSafeInteger(state.toolCount) && state.toolCount >= 0 ? state.toolCount : null;
}

async function inspectOfficialMcpTools({ fromTurnkey = false } = {}) {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state) || officialMcpToolsBusy || (!fromTurnkey && (officialControlBusy || turnkeyBusy))) return;
  const revision = ++officialMcpToolsSequence;
  officialMcpToolsDiagnostic = null;
  officialMcpToolsBusy = true;
  officialTunnelDiagnosticFeedback = '正在只读检查 409 初始化开关与 MCP 工具列表。';
  render();
  try {
    const preferredHost = browserManaged ? BROWSER_WAKE_HOST : HOST;
    const primaryHost = observedOfficialHost || preferredHost;
    let result = await readOfficialMcpTools(globalThis.chrome?.runtime, undefined, 4000, primaryHost, { retryTransportOnce: true });
    if (revision !== officialMcpToolsSequence || !runtimeDiagnosticEligible()) return;
    if (result.kind === 'unavailable' && ['host-absent', 'transport'].includes(result.reason)) {
      const alternateHost = primaryHost === BROWSER_WAKE_HOST ? HOST : BROWSER_WAKE_HOST;
      const fallback = await readOfficialMcpTools(globalThis.chrome?.runtime, undefined, 4000, alternateHost, { retryTransportOnce: true });
      if (revision !== officialMcpToolsSequence || !runtimeDiagnosticEligible()) return;
      if (fallback.kind === 'observed') {
        result = fallback;
        observedOfficialHost = alternateHost;
      }
    }
    if (result.kind === 'observed') {
      officialMcpToolsDiagnostic = result;
      officialTunnelDiagnosticFeedback = '409 开关与 MCP 工具只读检查已完成；不代表对话授权或远端调用成功。';
      return result.state;
    } else {
      officialTunnelDiagnosticFeedback = '无法检查 409 开关与 MCP 工具；请确认本机桥接与官方隧道正在运行。';
    }
  } catch {
    if (revision === officialMcpToolsSequence) {
      officialTunnelDiagnosticFeedback = '无法检查 409 开关与 MCP 工具；请确认本机桥接与官方隧道正在运行。';
    }
  } finally {
    if (revision === officialMcpToolsSequence) { officialMcpToolsBusy = false; render(); }
  }
}

async function runOfficialDoctor() {
  const state = controller.getState();
  if (!runtimeDiagnosticEligible(state) || officialDoctorBusy || officialTunnelDiagnosticBusy) return;
  const revision = ++officialDoctorSequence;
  officialDoctorBusy = true;
  officialDoctorDiagnostic = null;
  officialDoctorFeedback = '正在运行官方 doctor；不会安装、修复或重连。';
  render();
  try {
    const preferredHost = browserManaged ? BROWSER_WAKE_HOST : HOST;
    const primaryHost = observedOfficialHost || preferredHost;
    let usedHost = primaryHost;
    let result = await readOfficialTunnelDoctor(globalThis.chrome?.runtime, undefined, 10000, primaryHost, { retryTransportOnce: true });
    if (revision !== officialDoctorSequence || !runtimeDiagnosticEligible()) return;
    if (result.kind === 'unavailable' && ['host-absent', 'transport'].includes(result.reason)) {
      const alternateHost = primaryHost === BROWSER_WAKE_HOST ? HOST : BROWSER_WAKE_HOST;
      const fallback = await readOfficialTunnelDoctor(globalThis.chrome?.runtime, undefined, 10000, alternateHost, { retryTransportOnce: true });
      if (revision !== officialDoctorSequence || !runtimeDiagnosticEligible()) return;
      if (fallback.kind === 'observed') {
        result = fallback;
        usedHost = alternateHost;
      }
    }
    if (result.kind === 'observed') {
      observedOfficialHost = usedHost;
      officialDoctorDiagnostic = result;
    } else {
      officialDoctorFeedback = '官方 doctor 未返回有效的有界结果；未执行修复。';
    }
  } catch {
    if (revision === officialDoctorSequence) officialDoctorFeedback = '官方 doctor 未返回有效的有界结果；未执行修复。';
  } finally {
    if (revision === officialDoctorSequence) { officialDoctorBusy = false; render(); }
  }
}

async function refreshRuntimeDiagnostics({ auditPayload = false, official = true } = {}) {
  if (runtimeDiagnosticEligible()) {
    await Promise.all([
      checkRuntimeStatus({ auditPayload, automatic: true }),
      ...(official && !officialControlBusy && !turnkeyBusy ? [checkOfficialTunnelStatus({ automatic: true })] : []),
    ]);
    await maybeAutoRepair();
    if (!officialControlBusy && !turnkeyBusy) await maybeAutoRepairOfficialRuntime();
  }
}

async function maybeAutoRepair() {
  if (!runtimeAutoRepairLoaded || !runtimeAutoRepairEnabled || runtimeRepairBusy || runtimeDiagnosticBusy ||
      !runtimeDiagnosticEligible() || !runtimeRepairEligible() || Date.now() - runtimeLastRepairAt < 60000) return;
  runtimeRepairBusy = true;
  runtimeDiagnosticFeedback = '正在自动修复已保存连接。';
  render();
  try {
    if (!controller.getState().canRepair) await controller.run('status');
    if (runtimeDiagnosticEligible() && runtimeRepairEligible() && controller.getState().canRepair) {
      await controller.run('repair-saved-connection');
    }
  } finally {
    runtimeLastRepairAt = Date.now();
    runtimeRepairBusy = false;
    await refreshRuntimeDiagnostics({ auditPayload: true });
  }
}

async function loadRuntimeRepairPreference() {
  try {
    const values = await adminStorage.get([RUNTIME_AUTO_REPAIR_KEY]);
    runtimeAutoRepairEnabled = values[RUNTIME_AUTO_REPAIR_KEY] === true;
  } catch { runtimeAutoRepairEnabled = false; }
  runtimeAutoRepairLoaded = true;
  render();
}

function invalidateRuntimeDiagnostics(feedback = '尚未检查 MCP 与隧道。') {
  officialLastPollAt = 0;
  observedRuntimeHost = null;
  observedOfficialHost = null;
  officialFallbackUsed = false;
  officialTunnelDiagnosticPromise = null;
  runtimeDiagnosticPromise = null;
  runtimeDiagnosticPromiseAudited = false;
  officialStartupDiagnosticPromise = null;
  runtimeDiagnosticSequence++;
  runtimeDiagnostic = null;
  runtimeDiagnosticBusy = false;
  runtimeDiagnosticStale = false;
  runtimeDiagnosticFeedback = feedback;
  officialTunnelDiagnosticSequence++;
  officialControlSequence++;
  officialTunnelDiagnostic = null;
  officialMcpToolsDiagnostic = null;
  officialMcpToolsSequence++;
  officialMcpToolsBusy = false;
  officialFleetDiagnostic = null;
  officialFleetSequence++;
  officialFleetBusy = false;
  setOfficialFleetFeedback(feedback === '未获得本机桥接权限；未发起诊断。' ? feedback : '尚未扫描多账号隧道列表。');
  officialTunnelDiagnosticBusy = false;
  officialTunnelDiagnosticStale = false;
  officialTunnelDiagnosticFeedback = feedback === '未获得本机桥接权限；未发起诊断。' ? feedback : '尚未检查现有 MCP 与官方隧道。';
  officialDoctorSequence++;
  officialDoctorDiagnostic = null;
  officialDoctorBusy = false;
  officialDoctorFeedback = feedback === '未获得本机桥接权限；未发起诊断。' ? feedback : '尚未运行官方 doctor。';
  officialControlFeedback = officialOperation?.status === 'unknown' ? '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。' :
    feedback === '未获得本机桥接权限；未发起诊断。' ? feedback : '尚未更改官方运行时。';
  officialStartupDiagnosticSequence++;
  officialStartupControlSequence++;
  officialStartupDiagnostic = null;
  officialStartupDiagnosticBusy = false;
  officialStartupDiagnosticStale = false;
  officialStartupControlBusy = false;
  officialStartupControlFeedback = officialStartupOutcomeUnresolved() ? '登录恢复操作结果未知；不会自动重试。' :
    feedback === '未获得本机桥接权限；未发起诊断。' ? feedback : '尚未检查登录恢复。';
  pendingOfficialAction = null;
  pendingOfficialStartupAction = null;
  if ($('operationDialog').open && !pendingAction) $('operationDialog').close();
  render();
}

function turnkeyTunnelReady(diagnostic, stale) {
  const state = diagnostic?.state;
  return diagnostic?.kind === 'observed' && !stale && state?.paused === false &&
    state.configuration === 'configured' && state.mcp === 'configured' &&
    state.tunnel === 'ready' && state.mcpHealth !== 'failed';
}

function renderTurnkeyHero(state = controller.getState()) {
  const busy = turnkeyBusy || officialControlBusy || officialStartupControlBusy ||
    state.requestingPermission || adminPermissionRefreshing;
  const tunnelReady = turnkeyTunnelReady(officialTunnelDiagnostic, officialTunnelDiagnosticStale);
  const bridgeMissing = Boolean(
    state.permission === 'granted' &&
    ((officialTunnelDiagnostic && officialTunnelDiagnostic.kind !== 'observed') ||
     officialTunnelDiagnostic?.state?.configuration === 'missing' ||
     upgradeMcpPayloadOutdated(runtimeDiagnostic?.payload))
  );
  $('turnkeyUpgradeFullMcp').disabled = !state.initialized || !validSelection || target !== null || busy;
  $('turnkeyConsent').disabled = !state.initialized || !validSelection || target !== null || busy;
  $('turnkeyFullSetup').disabled = !state.initialized || !validSelection || target !== null ||
    !$('turnkeyConsent').checked || busy;
  $('turnkeyOpenSetup').hidden = !(turnkeyShowSetupGuide || bridgeMissing);
  $('turnkeyOpenSetup').disabled = !state.initialized || busy;
  $('turnkeyCopyPrompt').hidden = !tunnelReady;
  $('turnkeyCopyPrompt').disabled = !state.initialized || busy;
  const pausedAfterSetup = !busy && turnkeySummaryItems.length > 0 &&
    officialTunnelDiagnostic?.kind === 'observed' && !officialTunnelDiagnosticStale &&
    officialTunnelDiagnostic.state?.paused === true;
  text('turnkeyFeedback', t(pausedAfterSetup ? '本机配置已保存，当前隧道已暂停。' : turnkeyFeedback));
  const summaryEl = $('turnkeyStepSummary');
  if (summaryEl) {
    if (Array.isArray(turnkeySummaryItems) && turnkeySummaryItems.length) {
      summaryEl.hidden = false;
      summaryEl.replaceChildren(...turnkeySummaryItems.map(item => {
        const li = document.createElement('li');
        li.textContent = item;
        return li;
      }));
    } else {
      summaryEl.hidden = true;
      summaryEl.replaceChildren();
    }
  }
}

async function runTurnkeyFullSetup() {
  const initialState = controller.getState();
  if (!initialState.initialized || !validSelection || target !== null || !$('turnkeyConsent').checked ||
      turnkeyBusy || officialControlBusy || officialStartupControlBusy ||
      initialState.requestingPermission || adminPermissionRefreshing) return;
  turnkeySummaryItems = [];

  if (initialState.permission !== 'granted') {
    if (!initialState.journalHealthy || Boolean(initialState.priorityPause || initialState.pending) ||
        initialState.statusBusy || initialState.mutationBusy || initialState.pauseBusy) {
      turnkeyFeedback = '当前不满足开启自动恢复条件；请先检查桥接、profile 与登录恢复状态。';
      render();
      return;
    }
    const permRequest = controller.requestPermission(true);
    turnkeyBusy = true;
    turnkeyFeedback = '正在请求浏览器原生消息权限…';
    render();
    try {
      await permRequest;
      if (adminPermissionUnverified || adminPermissionRefreshing) await refreshBrowserPermission();
    } catch { }
    if (controller.getState().permission !== 'granted') {
      turnkeyBusy = false;
      turnkeyFeedback = '浏览器权限未获批准。未联系原生控制桥。';
      render();
      return;
    }
  } else {
    turnkeyBusy = true;
    render();
  }

  if (browserManaged && selectedAccount !== 'current') {
    cancelAdministratorStartupFollowup();
    selectedAccount = 'current';
    accountSelectionMade = true;
    renderAccountSurface();
    invalidateRuntimeDiagnostics();
  }

  const revision = officialControlSequence;
  const wantFullMcpUpgrade = Boolean($('turnkeyUpgradeFullMcp').checked);
  try {
    await withOfficialRecoveryLock(async () => {
      const stillCurrent = () => revision === officialControlSequence && runtimeDiagnosticEligible();
      if (!stillCurrent()) return;

      let existingBlock;
      try {
        existingBlock = (await adminStorage.get([OFFICIAL_REPAIR_BLOCK_KEY]))[OFFICIAL_REPAIR_BLOCK_KEY];
      } catch {
        officialOperationStorageReady = false;
        officialOperationSaveFailed = true;
        turnkeyFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
        return;
      }
      if (!stillCurrent()) return;
      if (existingBlock != null) {
        if (validOfficialRepairBlock(existingBlock)) {
          officialOperation = Object.freeze({ id: existingBlock.id, action: 'repair', status: 'unknown' });
          lastKnownRepairBlockPresent = true;
          officialOperationStorageReady = true;
          officialControlFeedback = '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。';
          turnkeyFeedback = '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。';
        } else {
          officialOperationStorageReady = false;
          lastKnownRepairBlockPresent = false;
          turnkeyFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
        }
        return;
      }

      await refreshOfficialStartupJournal();
      if (!stillCurrent()) return;
      if (officialStartupOutcomeUnresolved()) {
        turnkeyFeedback = '登录恢复操作结果未知；请先在登录恢复区核对后再试。';
        return;
      }

      turnkeyFeedback = '正在检查本机桥接与官方隧道状态…';
      render();
      await Promise.all([
        checkRuntimeStatus({ auditPayload: true, automatic: true }),
        checkOfficialTunnelStatus({ automatic: true }),
      ]);
      if (!stillCurrent()) return;

      if (wantFullMcpUpgrade && upgradeMcpPayloadOutdated(runtimeDiagnostic?.payload)) {
        turnkeyShowSetupGuide = true;
        turnkeyFeedback = '本机桥接组件载荷过旧或缺少内置完整 MCP 文件；请先通过安装指南同步最新本机载荷后再升级。';
        return;
      }

      if (officialTunnelDiagnostic?.kind !== 'observed' || officialTunnelDiagnosticStale) {
        turnkeyShowSetupGuide = true;
        turnkeyFeedback = '无法联系本机桥接；请先通过安装指南注册当前用户的 Windows 本机桥接。';
        return;
      }

      const runtime = globalThis.chrome?.runtime;
      const activeHost = observedOfficialHost || observedRuntimeHost || (browserManaged ? BROWSER_WAKE_HOST : HOST);
      let tunnelState = officialTunnelDiagnostic.state;
      if (tunnelState.configuration === 'missing') {
        turnkeyShowSetupGuide = true;
        await scanOfficialFleet({ fromTurnkey: true });
        turnkeyFeedback = '未检测到已配置的官方 tunnel-client profile；请在下方面板填写 tunnel_id 与密钥引用创建，或打开安装指南完成首次绑定。';
        return;
      }
      if (tunnelState.configuration !== 'configured' || !['running', 'stopped'].includes(tunnelState.client)) {
        turnkeyFeedback = '当前不满足开启自动恢复条件；请先检查桥接、profile 与登录恢复状态。';
        return;
      }

      if (tunnelState.paused !== false) {
        turnkeyFeedback = '正在绑定并恢复当前用户官方隧道访问…';
        render();
        const adoptResult = await controlOfficialRuntime(runtime, 'adopt', crypto.randomUUID(), 45000, activeHost);
        if (adoptResult.kind === 'observed' && adoptResult.operation.status === 'settled') {
          try { await writeOfficialRepairBlock(null); }
          catch {
            officialOperationStorageReady = false;
            officialOperationSaveFailed = true;
            turnkeyFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
            return;
          }
        }
        if (!stillCurrent()) return;
        if (adoptResult.kind === 'observed') {
          officialTunnelDiagnostic = { kind: 'observed', state: adoptResult.state };
          officialOperation = adoptResult.operation;
          tunnelState = adoptResult.state;
        }
        if (!(adoptResult.kind === 'observed' && adoptResult.operation.status === 'settled')) {
          turnkeyFeedback = '当前不满足开启自动恢复条件；请先检查桥接、profile 与登录恢复状态。';
          return;
        }
      }

      if (wantFullMcpUpgrade) {
        const upgradeId = crypto.randomUUID();
        try {
          await writeOfficialRepairBlock({ id: upgradeId, action: 'repair', status: 'unknown' });
        } catch {
          officialOperationStorageReady = false;
          officialOperationSaveFailed = true;
          turnkeyFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
          return;
        }
        turnkeyFeedback = '正在升级为内置完整 Windows 控制 MCP 并重连隧道…';
        render();
        const upgradeResult = await upgradeOfficialRuntimeMcp(runtime, upgradeId, 45000, activeHost);
        officialLastRepairAt = Date.now();
        if (upgradeResult.kind === 'observed' && ['settled', 'not-executed'].includes(upgradeResult.operation.status)) {
          try {
            await writeOfficialRepairBlock(null);
          } catch {
            officialOperation = { id: upgradeId, action: 'repair', status: 'unknown' };
            officialOperationStorageReady = false;
            officialOperationSaveFailed = true;
            turnkeyFeedback = '无法保存官方运行时安全记录；修复保持禁用。';
            return;
          }
        }
        if (!stillCurrent()) return;
        if (upgradeResult.kind === 'observed') {
          officialTunnelDiagnostic = { kind: 'observed', state: upgradeResult.state };
          officialOperation = upgradeResult.operation;
          tunnelState = upgradeResult.state;
          if (upgradeResult.operation.status === 'settled') {
            officialControlFeedback = '已升级为内置完整 Windows 控制 MCP 并开启 409 初始化开关；请在 ChatGPT 插件页对现有连接点击刷新。';
          }
        } else {
          officialOperation = { id: upgradeId, action: 'repair', status: 'unknown' };
        }
        if (!(upgradeResult.kind === 'observed' && upgradeResult.operation.status === 'settled')) {
          turnkeyFeedback = upgradeResult.kind === 'observed' && upgradeResult.operation.status === 'not-executed'
            ? '内置完整 Windows 控制 MCP 升级未完成；请查看下方官方运行时状态后重试。'
            : '官方运行时操作结果未知；不会自动重试。请明确重新启用或撤销。';
          return;
        }
      }

      turnkeyFeedback = '正在配置 Windows 登录后自动恢复与浏览器启动自愈…';
      render();
      await checkOfficialStartupStatus({ preferredFallbackHost: activeHost });
      if (!stillCurrent()) return;
      if (officialStartupDiagnosticStale || officialStartupDiagnostic?.kind !== 'observed') {
        turnkeyFeedback = '启用登录恢复前未能读取状态；自动修复保持关闭。';
        return;
      }
      const st = officialStartupDiagnostic.state;
      const startupHost = officialStartupDiagnostic.host;
      if (['disabled', 'not-configured'].includes(st.enabled)) {
        if (!officialStartupActionPermitted('enable', controller.getState(), { ignoreControlBusy: true })) {
          turnkeyFeedback = '启用登录恢复未完成；自动修复保持关闭。';
          return;
        }
        const pending = await officialStartupJournal.begin(
          officialStartupDiagnostic.journalReceipt,
          { id: crypto.randomUUID(), action: 'enable', host: startupHost },
          () => true,
        );
        if (!pending) {
          await refreshOfficialStartupJournal();
          turnkeyFeedback = '启用登录恢复未完成；自动修复保持关闭。';
          return;
        }
        if (!stillCurrent()) {
          await officialStartupJournal.cancelUnsent(pending);
          return;
        }
        const enableResult = await controlOfficialStartup(runtime, 'enable', pending.id, 45000, startupHost);
        const saved = enableResult.kind === 'observed'
          ? await officialStartupJournal.recordReply(pending, enableResult.operation)
          : null;
        await refreshOfficialStartupJournal();
        await checkOfficialStartupStatus({ preferredFallbackHost: startupHost });
        if (!stillCurrent()) return;
        if (!saved || enableResult.kind !== 'observed' || enableResult.operation.status !== 'settled') {
          turnkeyFeedback = '启用登录恢复未完成；自动修复保持关闭。';
          return;
        }
      }

      const verifiedSt = officialStartupDiagnostic?.state;
      const startupVerified = officialStartupReady(verifiedSt);
      if (!startupVerified) {
        turnkeyFeedback = '启用登录恢复未完成；自动修复保持关闭。';
        return;
      }

      const scannedFleet = await scanOfficialFleet({ fromTurnkey: true });
      if (!stillCurrent()) return;
      const multiAliasFleet = (scannedFleet?.aliases?.length ?? 0) > 1;
      const storageUpdates = {
        [OFFICIAL_AUTO_REPAIR_KEY]: true,
        ...(multiAliasFleet ? { [OFFICIAL_FLEET_AUTO_REPAIR_KEY]: true } : {}),
      };
      try {
        await adminStorage.set(storageUpdates);
        officialAutoRepairEnabled = true;
        if (multiAliasFleet) officialFleetAutoRepairEnabled = true;
        officialAutoRepairPreferenceFailed = false;
      } catch {
        officialAutoRepairPreferenceFailed = true;
        turnkeyFeedback = '自动修复设置保存失败；已恢复原设置。';
        return;
      }

      turnkeyFeedback = '正在校验隧道就绪状态与 MCP 工具集…';
      render();
      if (multiAliasFleet) {
        await recoverAllFleetTunnels({ fromTurnkey: true });
      }
      if (officialTunnelDiagnosticBusy && officialTunnelDiagnosticPromise) await officialTunnelDiagnosticPromise;
      officialTunnelDiagnosticSequence++;
      officialTunnelDiagnosticBusy = false;
      officialTunnelDiagnosticPromise = null;
      await checkOfficialTunnelStatus();
      if (!stillCurrent()) return;
      if (officialTunnelDiagnostic?.state && needsOfficialRepair(officialTunnelDiagnostic.state)) {
        await executeOfficialRepairUnderLock({
          revision,
          activeHost: observedOfficialHost || activeHost,
          automatic: true,
          fromOnboarding: true,
        });
      }
      const discovery = await inspectOfficialMcpTools({ fromTurnkey: true });
      if (!stillCurrent()) return;
      try { await runOfficialDoctor(); } catch { /* non-fatal */ }
      if (!stillCurrent()) return;
      const isReady = turnkeyTunnelReady(officialTunnelDiagnostic, officialTunnelDiagnosticStale);
      const isZh = getLanguage() === 'zh_CN';
      const doctorChecks = officialDoctorDiagnostic?.doctor?.checks;
      const docPass = Array.isArray(doctorChecks) ? doctorChecks.filter(c => c.status === 'PASS').length : 0;
      const docFail = Array.isArray(doctorChecks) ? doctorChecks.filter(c => c.status === 'FAIL').length : 0;
      const toolCount = discoveredToolCount(discovery);
      turnkeySummaryItems = [
        isReady ? (isZh ? '✓ 配置时本机隧道就绪' : '✓ Local tunnel ready at setup')
          : (isZh ? '• 本机隧道待复查' : '• Local tunnel needs review'),
        toolCount === null ? (isZh ? '• MCP 工具数量未验证' : '• MCP tool count unverified')
          : (isZh ? `MCP：配置时发现 ${toolCount} 个工具` : `MCP: ${toolCount} tools discovered at setup`),
        isZh ? '✓ 开机登录自动恢复与浏览器自愈：已启用' : '✓ Sign-in auto-recovery & browser auto-repair: enabled',
        Array.isArray(doctorChecks) && doctorChecks.length
          ? `${docFail ? '•' : '✓'} Doctor: ${docPass} PASS / ${docFail} FAIL`
          : (isZh ? '• 官方 Doctor：本机桥接未返回结构化诊断' : '• Official Doctor: no structured checks returned'),
      ];
      turnkeyShowSetupGuide = false;
      turnkeyFeedback = isReady
        ? '本机快速配置已完成。ChatGPT 与 Dot 的实际调用需分别验证。'
        : '已完成自愈与配置，但当前隧道尚未报告就绪；请检查网络或运行官方 doctor。';
    });
  } finally {
    officialLastPollAt = 0;
    turnkeyBusy = false;
    render();
  }
}

function render() {
  // Translate only authored interface keys, never bridge IDs or user-owned content.
  for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = t(element.dataset.i18n);
  document.documentElement.lang = getLanguage() === 'zh_CN' ? 'zh-CN' : 'en';
  $('language').value = getLanguage();
  const extensionID = globalThis.chrome?.runtime?.id;
  text('extension-id', typeof extensionID === 'string' && /^[a-p]{32}$/.test(extensionID) ? extensionID : t('未知'));
  const s = controller.getState();
  text('selected-target', !validSelection ? t('设备选择无效') : target || t(browserManaged ? '浏览器管理的 Windows' : '本机'));
  if (target || browserManaged) text('local-title', t(browserManaged ? '浏览器管理的 Windows' : '远程设备'));
  if (browserManaged) {
    text('registration-label', t('普通权限桥接注册'));
    text('connection-label', t('普通权限 MCP 连接'));
    text('pause-label', t('普通权限连接暂停'));
  }
  text('native-host', browserManaged ? BROWSER_WAKE_HOST : HOST);
  if (validSelection && !target) $(browserManaged ? 'browser-mode' : 'standard-mode').setAttribute('aria-current', 'page');
  $('language').disabled = !s.initialized;
  text('permission', t({ granted: '已授权', absent: '未授权', unknown: '未知' }[adminPermissionUnverified ? 'unknown' : s.permission]));
  const browserBridgeAbsent = browserManaged && s.registration === 'absent';
  text('registration', t(browserBridgeAbsent ? '找不到桥接' :
    { unchecked: '尚未检查', absent: '未注册', reachable: '桥接可响应', unknown: '未知' }[s.registration]));
  text('connection', t(s.observation ? { ready: '已就绪', disconnected: '已断开', unknown: '未知' }[s.observation.connection] :
    s.registration === 'unchecked' ? '尚未检查' : '未知'));
  text('pause', t(s.observation?.paused == null ? '未知' : s.observation.paused ? '已暂停' : '未暂停'));
  const op = s.observation?.operation, pending = s.priorityPause || s.pending;
  text('operation', t(pending ? (op?.id === pending.id && op.action === pending.action ? operationKeys[op.status] : '结果未确认') :
    op ? operationKeys[op.status] : '尚无回执'));
  text('operation-id', pending?.id || op?.id || t('无'));
  text('observed', s.observedAt ? new Intl.DateTimeFormat(getLanguage() === 'zh_CN' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'medium' }).format(s.observedAt) : t('尚无观测'));
  const deviceFeedback = browserBridgeAbsent && s.feedback === 'host-absent'
    ? 'Chrome/Edge 找不到当前账户的本机桥接。重新安装前，请打开安装指南核对现有设置。'
    : feedbackKeys[s.feedback];
  text('feedback', t(languageError ? '语言设置保存失败。' : deviceFeedback));
  const lockKey = !s.journalHealthy ? '本机操作记录不可用。控制保持锁定，请在本机核实。' :
    pending ? (browserManaged && s.canPause ? '连接操作待确认。暂停仍可使用；不会重试连接或清除原操作记录。' :
      '设备操作待完成或结果未确认。只可检查状态；普通状态回执不会解除锁定。') :
      !navigator.locks?.request ? '安全的多页面锁定不可用。只可检查状态。' : null;
  $('lockNotice').hidden = !lockKey;
  text('lockNotice', lockKey ? t(lockKey) : '');
  for (const button of document.querySelectorAll('[data-action]')) {
    if (browserManaged) button.textContent = t(browserManagedActionKeys[button.dataset.action]);
    button.disabled = !validSelection || (button.dataset.action === 'status' ? !s.initialized || s.statusBusy || s.requestingPermission :
      !actionPermitted(s, button.dataset.action) || adminPermissionUnverified);
  }
  $('grantPermission').disabled = !s.initialized || !s.journalHealthy || Boolean(pending) ||
    s.permission === 'granted' || !$('riskConsent').checked || s.requestingPermission || s.statusBusy || s.mutationBusy || s.pauseBusy || adminPermissionRefreshing;
  text('grantPermission', t(s.permission === 'granted' ? '浏览器权限已授权' : '允许本机控制桥访问'));
  $('permission-check').disabled = !s.initialized || s.requestingPermission || s.statusBusy || s.mutationBusy || s.pauseBusy || adminPermissionRefreshing;
  const permissionFeedback = !s.initialized || adminPermissionRefreshing ? '正在读取浏览器权限。不会发起设备连接。' :
    s.requestingPermission ? '正在等待浏览器权限结果；尚未连接设备。' :
      adminPermissionUnverified ? '无法核实浏览器权限。尚未联系本机桥接；可只读重新核对权限。' :
      s.permission === 'granted' ? '浏览器权限已授权；本次权限检查不会启动设备或连接隧道。' :
        s.permission === 'unknown' ? (s.feedback === 'permission-unavailable' ?
          '浏览器权限请求不可用。请检查此浏览器是否支持可选的原生消息权限。' :
          '无法核实浏览器权限。尚未联系本机桥接；可只读重新核对权限。') :
        !s.journalHealthy ? '本机操作记录不可用，权限请求暂时禁用；可只读重新核对浏览器权限。' :
          pending ? '现有设备操作结果未确认，权限请求暂时禁用；可只读重新核对权限和原操作回执。' :
            s.statusBusy || s.mutationBusy || s.pauseBusy ? '设备检查或操作尚未结束，权限请求暂时禁用。' :
              s.feedback === 'permission-unavailable' ? '浏览器权限请求不可用。请检查此浏览器是否支持可选的原生消息权限。' :
                s.feedback === 'permission-denied' ? '浏览器未批准权限。可重新点击允许；勾选风险确认不会自行授予权限。' :
                  $('riskConsent').checked ? '风险确认已勾选，但浏览器权限尚未授予。请点击允许并完成浏览器弹窗。' :
                    '浏览器权限尚未授予。请先勾选风险确认，再点击允许并完成浏览器弹窗。';
  text('permission-feedback', t(permissionFeedback));
  renderOfficialDoctor(s);
  renderOfficialTunnelDiagnostics(s);
  renderOfficialStartup(s);
  renderRuntimeDiagnostics(s);
  renderTurnkeyHero(s);
  renderAdministrator(s);
  renderPrepared(s);
  renderAccountSurface();
  if (pendingAction || pendingOfficialAction || pendingOfficialStartupAction) {
    const startup = Boolean(pendingOfficialStartupAction);
    const action = pendingOfficialStartupAction || pendingOfficialAction || pendingAction;
    text('dialog-title', t(startup ? officialStartupActionLabels[action] : pendingOfficialAction ? officialActionLabels[action] : browserManaged ? browserManagedActionKeys[action] : action === 'reconnect' ? '重新连接' :
      action === 'repair-saved-connection' ? '修复已保存连接' : '断开并暂停'));
    const risk = startup ? officialStartupActionRisk[action] : pendingOfficialAction ? officialActionRisk[action] : browserManaged ? browserManagedRiskKeys[action] :
      action === 'reconnect' ? '重新连接会恢复选定设备 MCP 的远程访问。此操作不会更改 Dot 或普通对话的工具授权。是否继续？' :
      action === 'repair-saved-connection' ? '修复只恢复已保存为运行且当前未暂停的连接，不会解除暂停或撤销，也不会授予对话权限。是否继续？' :
      '断开并暂停会中断选定设备 MCP 的远程访问并保留手动暂停。此操作不会暂停提示词调度或更改对话授权。是否继续？';
    text('dialog-risk', t(risk));
    if (startup ? !officialStartupActionPermitted(action, s) : pendingOfficialAction ? !officialActionPermitted(action, s) : !actionPermitted(s, action) || adminPermissionUnverified) $('operationDialog').close();
  }
}

async function readAdministratorStatus(followup) {
  if (adminReadBusy || !adminPauseRoute() || !administratorPermitted(controller.getState())) return;
  if (!followup) cancelAdministratorStartupFollowup();
  const readRevision = adminStatusReadRevision, pauseRevision = adminPauseStorageRevision;
  const current = () => readRevision === adminStatusReadRevision && pauseRevision === adminPauseStorageRevision &&
    (!followup || currentAdministratorStartupFollowup(followup));
  if (!current()) return;
  if (!followup) { adminReadBusy = true; adminStatus = undefined; render(); }
  const revision = adminRevision;
  let observed = null, timer, expired = false;
  try {
    // Cancel/expiry only ends this read; it never cancels or replays the native startup.
    const deadline = new Promise(resolve => {
      const stop = () => { expired = true; resolve(); };
      if (followup) followup.cancelRead = stop;
      timer = setTimeout(stop, 5000);
    });
    await Promise.race([deadline, (async () => {
      if (!current() || !await adminPausePermitted(revision) || expired || !current()) return;
      const value = await chrome.runtime.sendMessage({ type: ADMIN_BROWSER_MESSAGE });
      if (expired || !current() || !await adminPausePermitted(revision) || expired || !current()) return;
      observed = adminBrowserObservation(value);
    })()]);
  } catch { /* No raw transport error in Devices. */ }
  finally {
    expired = true;
    clearTimeout(timer);
    if (followup) followup.cancelRead = undefined;
    if (revision === adminRevision && adminPauseRoute() && administratorPermitted(controller.getState()) && current()) {
      adminStatus = observed;
    }
    if (!followup) adminReadBusy = false;
    render();
  }
  return observed;
}

if (browserManaged) {
  $('administrator-pause').addEventListener('click', () => {
    if (!canRequestAdminPause(controller.getState()) || $('administrator-pause-dialog').open) return;
    cancelAdministratorStartupFollowup();
    adminGuidedEpoch++;
    adminGuidedNote = '连接准备已取消，保留你的暂停选择。';
    closeAdministratorControlReview();
    $('administrator-pause-dialog').showModal();
    render();
  });
  $('administrator-pause-confirm').addEventListener('click', async () => {
    const dialog = $('administrator-pause-dialog');
    if (!dialog.open || !canRequestAdminPause(controller.getState())) return;
    const revision = ++adminRevision, storageRevision = adminPauseStorageRevision, actionRevision = adminPauseActionRevision;
    const previousId = adminPauseRecord?.operationId;
    adminStatus = undefined;
    adminPauseSubmitting = true;
    adminPauseRequestNote = undefined;
    dialog.close();
    render();
    try {
      if (!await adminPausePermitted(revision) || storageRevision !== adminPauseStorageRevision) return;
      let record;
      try { record = adminBrowserPauseRecord(await chrome.runtime.sendMessage({ type: ADMIN_BROWSER_PAUSE })); }
      catch { /* Recover the operation ID from storage, never resend. */ }
      if (!adminPauseRoute()) return;
      // Only storage supplies the latest operation ID, even when the launch reply is lost.
      await loadAdministratorPauseRecord(true);
      if (revision !== adminRevision || !adminPauseRoute()) return;
      if (!record || !adminPauseRecord) adminPauseRequestNote = adminPauseRequestLabels.unconfirmed;
      else if (record.operationId === previousId && adminPauseRecord?.operationId === previousId) {
        adminPauseRequestNote = '未发出新请求。请查询现有操作的回执。';
      }
      if (actionRevision === adminPauseActionRevision && adminPauseStorageReady && adminPauseRecord) {
        cancelAdministratorPauseFollowup();
        const followup = adminPauseFollowup = { operationId: adminPauseRecord.operationId,
          revision, storageRevision: adminPauseStorageRevision, inputRevision: adminPauseRevision,
          href: location.href, deadline: Date.now() + 15000, checks: 0 };
        void readAdministratorPauseReceipt(true, followup).then(receipt => continueAdministratorPauseFollowup(followup, receipt));
      }
    } finally {
      adminPauseSubmitting = false;
      render();
    }
  });
  $('administrator-pause-reconcile').addEventListener('click', () => {
    const dialog = $('administrator-pause-reconcile-dialog');
    const operationId = adminPauseReconcileId();
    if (!operationId || !canRequestAdminPause(controller.getState()) || dialog.open) return;
    text('administrator-pause-reconcile-target', operationId);
    dialog.showModal();
  });
  $('administrator-pause-reconcile-confirm').addEventListener('click', async () => {
    const dialog = $('administrator-pause-reconcile-dialog');
    const operationId = adminPauseReconcileId();
    if (!dialog.open || !operationId || !canRequestAdminPause(controller.getState())) return;
    const revision = adminRevision, storageRevision = adminPauseStorageRevision;
    const stillCurrent = () => revision === adminRevision && storageRevision === adminPauseStorageRevision &&
      adminPauseRoute() && administratorPermitted(controller.getState()) && operationId === adminPauseReconcileId();
    adminPauseReconciling = true;
    adminPauseReconcileNote = undefined;
    dialog.close();
    render();
    try {
      if (!await adminPausePermitted(revision) || !stillCurrent()) return;
      let saved;
      try { saved = (await adminStorage.get([ADMIN_BROWSER_PAUSE_LAST]))[ADMIN_BROWSER_PAUSE_LAST]; }
      catch {
        if (stillCurrent()) adminPauseReconcileNote = '无法读取上次管理员暂停记录。';
        return;
      }
      if (!stillCurrent()) return;
      const persisted = adminBrowserPauseRecord(saved);
      if (persisted?.operationId !== operationId || persisted.outcome === 'cancelled') {
        observeAdministratorPauseRecord(saved, false);
        return;
      }
      let acknowledgement;
      try {
        acknowledgement = adminBrowserPauseRecord(await chrome.runtime.sendMessage({ type: ADMIN_BROWSER_PAUSE_RECONCILE, operationId }));
      } catch { /* The launch is unconfirmed; do not retry or infer a receipt. */ }
      if (stillCurrent()) {
        adminPauseReconcileNote = adminPauseReconcileLabels[
          acknowledgement?.operationId === operationId ? acknowledgement.outcome : 'unconfirmed'];
      }
    } finally {
      adminPauseReconciling = false;
      render();
    }
  });
  $('administrator-pause-id').addEventListener('input', () => {
    adminPauseRevision++;
    adminPauseResult = undefined;
    render();
  });
  function continueAdministratorPauseFollowup(followup, receipt) {
    if (!currentAdministratorPauseFollowup(followup) || followup.checks >= 4 ||
        !['unconfirmed', 'pause-recorded'].includes(receipt)) {
      if (adminPauseFollowup === followup) cancelAdministratorPauseFollowup();
      return;
    }
    // This exact-ID readback exists only after an explicit Pause, never on page load.
    followup.timer = setTimeout(async () => {
      if (!currentAdministratorPauseFollowup(followup)) {
        if (adminPauseFollowup === followup) cancelAdministratorPauseFollowup();
        return;
      }
      followup.checks++;
      const next = await readAdministratorPauseReceipt(true, followup);
      continueAdministratorPauseFollowup(followup, next);
    }, Math.min(3000, followup.deadline - Date.now()));
  }
  async function readAdministratorPauseReceipt(afterPause = false, followup) {
    const operationId = adminPauseId();
    if (!operationId || !adminPauseRoute() || adminPauseSubmitting && !afterPause || adminPauseBusy || adminPauseReconciling ||
        !administratorPermitted(controller.getState())) return;
    const revision = adminRevision, inputRevision = adminPauseRevision, storageRevision = adminPauseStorageRevision;
    const stillCurrent = () => (!followup || currentAdministratorPauseFollowup(followup)) &&
      (!afterPause || adminPauseStorageReady && storageRevision === adminPauseStorageRevision && operationId === adminPauseRecord?.operationId);
    // Followup reads do not lock manual controls or replace the last feedback with a spinner.
    if (!followup) adminPauseBusy = true;
    if (!followup || adminPauseSubmitting) adminPauseResult = undefined;
    render();
    let timer, expired = false;
    const read = async () => {
      let result;
      try {
        if (await adminPausePermitted(revision) && !expired && stillCurrent() && inputRevision === adminPauseRevision && operationId === adminPauseId()) {
          result = await chrome.runtime.sendMessage({ type: ADMIN_BROWSER_PAUSE_STATUS, operationId });
        } else return;
      }
      catch { /* Unknown receipt; do not send a mutating request. */ }
      if (expired || !stillCurrent() || !await adminPausePermitted(revision) || expired || !stillCurrent()) return;
      const receipt = result?.operationId === operationId && Object.keys(result).length === 2 &&
        Object.hasOwn(result, 'operationId') && Object.hasOwn(result, 'state') && typeof result.state === 'string' &&
        Object.hasOwn(adminPauseLabels, result.state) ? result.state : 'unconfirmed';
      if (inputRevision === adminPauseRevision && operationId === adminPauseId()) adminPauseResult = receipt;
      // Once the latest ID has verified readback, an input edit or an unknown reply cannot undo it.
      if (operationId === adminPauseRecord?.operationId && receipt !== 'unconfirmed') {
        adminPauseHasReadback = true;
        adminPauseReconcileNote = undefined;
      }
      return receipt;
    };
    try {
      if (!followup) return await read();
      const deadline = new Promise(resolve => {
        followup.cancelRead = () => { expired = true; resolve(); };
        timer = setTimeout(followup.cancelRead, Math.min(5000, Math.max(0, followup.deadline - Date.now())));
      });
      return await Promise.race([deadline, read()]);
    }
    finally {
      expired = true;
      clearTimeout(timer);
      if (followup) followup.cancelRead = undefined;
      else adminPauseBusy = false;
      render();
    }
  }
  $('administrator-pause-receipt').addEventListener('submit', event => {
    event.preventDefault();
    return readAdministratorPauseReceipt();
  });
  $('administrator-check').addEventListener('click', () => readAdministratorStatus());
  $('administrator-restore').addEventListener('change', async event => {
    const enabled = event.target.checked;
    if (adminSaveBusy || enabled && (!adminStatus || controller.getState().permission !== 'granted')) return render();
    adminSaveBusy = true;
    adminSaveFailed = false;
    render();
    try { await adminStorage.set({ [ADMIN_BROWSER_RESTORE]: enabled }); }
    catch { adminSaveFailed = true; }
    finally { adminSaveBusy = false; await loadAdministratorPreference(); }
  });
  for (const id of ['prepared-id', 'prepared-digest']) $(id).addEventListener('input', () => {
    preparedRevision++;
    preparedReview = null;
    preparedUnconfirmed = false;
    render();
  });
  $('prepared-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!$('prepared-check').disabled) void runPrepared('prepared-review');
  });
  $('prepared-revoke').addEventListener('click', () => {
    renderPrepared(controller.getState());
    if ($('prepared-revoke').disabled || $('prepared-dialog').open) return;
    const { operationId, sha256 } = preparedReview.input;
    text('prepared-reference', operationId + ' / ' + sha256);
    $('prepared-dialog').showModal();
  });
  $('prepared-confirm').addEventListener('click', () => {
    if (!$('prepared-dialog').open) return;
    $('prepared-dialog').close();
    void runPrepared('prepared-revoke');
  });
}

function actionPermitted(state, action) {
  if (action === 'repair-saved-connection') return state.canRepair && runtimeRepairEligible();
  return browserManaged && action === 'disconnect-and-pause' ? state.canPause : state.canMutate;
}
for (const button of document.querySelectorAll('[data-action]')) button.addEventListener('click', () => {
  const action = button.dataset.action;
  if (action === 'status') { void controller.run('status'); return; }
  if (!actionPermitted(controller.getState(), action) || adminPermissionUnverified) return;
  pendingAction = action;
  render();
  $('operationDialog').showModal();
});
$('cancelOperation').addEventListener('click', () => {
  pendingAction = null;
  pendingOfficialAction = null;
  pendingOfficialStartupAction = null;
  $('operationDialog').close();
});
$('operationDialog').addEventListener('cancel', () => {
  pendingAction = null;
  pendingOfficialAction = null;
  pendingOfficialStartupAction = null;
});
$('operationDialog').addEventListener('close', () => {
  // A queued close from an older review must not consume a newly opened one.
  if (!$('operationDialog').open) {
    pendingAction = null;
    pendingOfficialAction = null;
    pendingOfficialStartupAction = null;
  }
});
$('confirmOperation').addEventListener('click', () => {
  if (!$('operationDialog').open || !pendingAction && !pendingOfficialAction && !pendingOfficialStartupAction) return;
  const startup = Boolean(pendingOfficialStartupAction);
  const official = Boolean(pendingOfficialAction);
  const action = pendingOfficialStartupAction || pendingOfficialAction || pendingAction;
  pendingAction = null;
  pendingOfficialAction = null;
  pendingOfficialStartupAction = null;
  $('operationDialog').close();
  if (startup ? officialStartupActionPermitted(action) && !adminPermissionUnverified : official ? officialActionPermitted(action) && !adminPermissionUnverified : actionPermitted(controller.getState(), action) && !adminPermissionUnverified) {
    if (startup) void executeOfficialStartupControl(action);
    else if (official) void executeOfficialControl(action);
    else if (action === 'repair-saved-connection') {
      runtimeLastRepairAt = Date.now();
      void controller.run(action).finally(() => refreshRuntimeDiagnostics({ auditPayload: true }));
    } else void controller.run(action);
  }
});
$('riskConsent').addEventListener('change', () => {
  if (!$('riskConsent').checked && adminGuidedBusy) {
    adminGuidedEpoch++;
    adminGuidedNote = '未能核实连接条件。请检查安装或展开高级诊断；没有请求启动。';
  }
  render();
});
$('grantPermission').addEventListener('click', () => { void controller.requestPermission($('riskConsent').checked); });
$('turnkeyConsent').addEventListener('change', () => {
  if (!turnkeyBusy) {
    turnkeyFeedback = $('turnkeyConsent').checked
      ? '点击上方按钮可运行快速配置（桥接授权、内置完整 MCP 升级与自愈）。'
      : '请先勾选上方风险同意后再运行快速配置。';
  }
  render();
});
$('turnkeyFullSetup').addEventListener('click', () => { void runTurnkeyFullSetup(); });
$('turnkeyOpenSetup').addEventListener('click', () => {
  if (typeof globalThis.location?.assign === 'function') globalThis.location.assign('setup.html');
});
$('turnkeyCopyPrompt').addEventListener('click', async () => {
  if ($('turnkeyCopyPrompt').disabled || !turnkeyTunnelReady(officialTunnelDiagnostic, officialTunnelDiagnosticStale)) return;
  try {
    if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') throw new Error('clipboard_unavailable');
    await globalThis.navigator.clipboard.writeText(officialMaintenancePrompt);
    officialMaintenanceFeedbackKey = '维护提示词已复制。';
    turnkeyFeedback = '自检与操控提示词已复制；可直接粘贴给 Dot 或 ChatGPT。';
  } catch {
    officialMaintenanceFeedbackKey = '无法自动复制；提示词已选中，请手动复制。';
    turnkeyFeedback = '无法自动复制；提示词已选中，请手动复制。';
    $('officialMaintenancePrompt').focus?.();
    $('officialMaintenancePrompt').select?.();
  }
  render();
});
$('checkRuntimeStatus').addEventListener('click', () => { void checkRuntimeStatus({ auditPayload: true }); });
$('checkOfficialTunnelStatus').addEventListener('click', () => { void checkOfficialTunnelStatus(); });
$('checkOfficialMcpTools').addEventListener('click', () => { void inspectOfficialMcpTools(); });
$('refreshOfficialFleet').addEventListener('click', () => { void scanOfficialFleet(); });
$('recoverOfficialFleet').addEventListener('click', () => { void recoverAllFleetTunnels(); });
$('provisionOfficialAlias').addEventListener('click', () => { void provisionNewFleetAlias(); });
$('officialFleetList').addEventListener('click', event => {
  const btn = event.target.closest('button[data-fleet-alias][data-fleet-action]');
  if (!btn || btn.disabled) return;
  void mutateOfficialFleetAlias(btn.dataset.fleetAction, btn.dataset.fleetAlias);
});
$('officialFleetAutoRepair').addEventListener('change', async event => {
  const previous = officialFleetAutoRepairEnabled, enabled = event.target.checked;
  officialFleetAutoRepairEnabled = enabled;
  render();
  try { await adminStorage.set({ [OFFICIAL_FLEET_AUTO_REPAIR_KEY]: enabled }); }
  catch {
    officialFleetAutoRepairEnabled = previous;
    officialAutoRepairPreferenceFailed = true;
    render();
  }
});
$('runOfficialDoctor').addEventListener('click', () => { void runOfficialDoctor(); });
$('checkOfficialStartup').addEventListener('click', () => {
  void checkOfficialStartupStatus({ preferredFallbackHost: observedOfficialHost });
});
for (const [action, buttonId] of Object.entries(OFFICIAL_ACTION_BUTTON_IDS)) $(buttonId).addEventListener('click', async () => {
  if (!officialActionPermitted(action) || officialControlBusy || $('operationDialog').open) return;
  if (action === 'enable-recovery') {
    if (officialStartupControlBusy) return;
    if (!officialStartupDiagnostic || officialStartupDiagnosticStale || officialStartupDiagnostic.kind !== 'observed') {
      await checkOfficialStartupStatus({ preferredFallbackHost: observedOfficialHost });
    }
    if (officialStartupDiagnostic?.kind !== 'observed' || officialStartupDiagnosticStale || officialStartupOutcomeUnresolved() ||
        !officialActionPermitted('enable-recovery') || $('operationDialog').open ||
        Boolean(pendingAction) || Boolean(pendingOfficialAction) || Boolean(pendingOfficialStartupAction)) {
      officialControlFeedback = officialStartupOutcomeUnresolved()
        ? '登录恢复操作结果未知；请先在登录恢复区核对后再试。'
        : '当前不满足开启自动恢复条件；请先检查桥接、profile 与登录恢复状态。';
      render();
      return;
    }
  }
  pendingOfficialAction = action;
  render();
  $('operationDialog').showModal();
});
for (const action of ['enable', 'disable']) $('officialStartup' + action[0].toUpperCase() + action.slice(1)).addEventListener('click', () => {
  if (!officialStartupActionPermitted(action) || $('operationDialog').open) return;
  pendingOfficialStartupAction = action;
  render();
  $('operationDialog').showModal();
});
$('officialRuntimeAutoRepair').addEventListener('change', async event => {
  const previous = officialAutoRepairEnabled, enabled = event.target.checked;
  officialAutoRepairEnabled = enabled;
  officialAutoRepairPreferenceFailed = false;
  render();
  try { await adminStorage.set({ [OFFICIAL_AUTO_REPAIR_KEY]: enabled }); }
  catch {
    officialAutoRepairEnabled = previous;
    officialAutoRepairPreferenceFailed = true;
    render();
    return;
  }
  if (enabled) void refreshRuntimeDiagnostics();
});
$('copyOfficialMaintenancePrompt').addEventListener('click', async () => {
  try {
    if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') throw new Error('clipboard_unavailable');
    await globalThis.navigator.clipboard.writeText(officialMaintenancePrompt);
    officialMaintenanceFeedbackKey = '维护提示词已复制。';
  } catch {
    officialMaintenanceFeedbackKey = '无法自动复制；提示词已选中，请手动复制。';
    $('officialMaintenancePrompt').focus();
    $('officialMaintenancePrompt').select();
  }
  render();
});
$('autoRepairSavedConnection').addEventListener('change', async event => {
  const previous = runtimeAutoRepairEnabled, enabled = event.target.checked;
  runtimeAutoRepairEnabled = enabled;
  runtimeRepairPreferenceFailed = false;
  render();
  try { await adminStorage.set({ [RUNTIME_AUTO_REPAIR_KEY]: enabled }); }
  catch {
    runtimeAutoRepairEnabled = previous;
    runtimeRepairPreferenceFailed = true;
    render();
    return;
  }
  if (enabled) void refreshRuntimeDiagnostics();
});
$('permission-check').addEventListener('click', () => {
  const state = controller.getState();
  if (!state.initialized || adminPermissionRefreshing || state.requestingPermission || state.statusBusy || state.mutationBusy || state.pauseBusy) return;
  void refreshBrowserPermission(true);
});
$('language').addEventListener('change', async event => {
  languageError = false;
  try { await setLanguage(event.target.value); }
  catch { languageError = true; }
  render();
});
for (const account of ['current', 'administrator']) $('account-' + account).addEventListener('change', event => {
  if (!browserManaged || !event.target.checked) return;
  cancelAdministratorStartupFollowup();
  selectedAccount = account;
  accountSelectionMade = true;
  renderAccountSurface();
  invalidateRuntimeDiagnostics();
  if (account === 'current') void refreshRuntimeDiagnostics({ auditPayload: true });
});
globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
  if (browserManaged && area === 'local' && Object.hasOwn(changes, ADMIN_BROWSER_RESTORE)) {
    void loadAdministratorPreference();
  }
  if (area === 'local' && Object.hasOwn(changes, RUNTIME_AUTO_REPAIR_KEY)) {
    void loadRuntimeRepairPreference();
  }
  if (area === 'local' && (Object.hasOwn(changes, OFFICIAL_AUTO_REPAIR_KEY) || Object.hasOwn(changes, OFFICIAL_FLEET_AUTO_REPAIR_KEY))) {
    void loadOfficialRepairPreference();
  }
  if (area === 'local' && Object.hasOwn(changes, OFFICIAL_REPAIR_BLOCK_KEY)) {
    const { oldValue, newValue } = changes[OFFICIAL_REPAIR_BLOCK_KEY];
    if (newValue && typeof newValue.id === 'string' && selfWrittenRepairIds.delete(newValue.id)) {
      lastKnownRepairBlockPresent = validOfficialRepairBlock(newValue);
      return;
    }
    if (newValue == null && (
      (oldValue && typeof oldValue.id === 'string' && selfClearedRepairIds.delete(oldValue.id)) ||
      (oldValue != null && !validOfficialRepairBlock(oldValue) && selfClearingMalformedCount > 0 && (selfClearingMalformedCount--, true))
    )) {
      lastKnownRepairBlockPresent = false;
      return;
    }
    void loadOfficialRepairBlock({ fromStorageChange: true, hasNewValue: true, newValue });
  }
  if (area === 'local' && Object.hasOwn(changes, OFFICIAL_STARTUP_OPERATION_KEY) && validSelection && !target) {
    void refreshOfficialStartupJournal().then(() => render());
  }
  if (adminPauseRoute() && area === 'local' && Object.hasOwn(changes, ADMIN_BROWSER_PAUSE_LAST)) {
    cancelAdministratorStartupFollowup();
    cancelAdministratorPauseFollowup();
    adminPauseStorageRevision++;
    adminStatus = undefined;
    observeAdministratorPauseRecord(changes[ADMIN_BROWSER_PAUSE_LAST].newValue, adminPauseSubmitting);
    render();
  }
  if (adminPauseRoute() && area === 'local' && Object.hasOwn(changes, ADMIN_CONTROL_JOURNAL)) {
    cancelAdministratorPauseFollowup();
    adminControlJournalRevision++;
    observeAdministratorControlJournal(changes[ADMIN_CONTROL_JOURNAL].newValue);
    followAdministratorStartupReadiness();
    render();
  }
  if (area === 'local' && [PENDING_KEY, PRIORITY_PAUSE_KEY, REVISION_KEY].some(key => Object.hasOwn(changes, key + scope))) {
    cancelAdministratorPauseFollowup();
    void controller.refreshPending();
  }
});
async function refreshBrowserPermission(preserveRevoke = false) {
  cancelAdministratorStartupFollowup();
  cancelAdministratorPauseFollowup();
  const retainedRevoke = preserveRevoke && administratorPermitted(controller.getState()) ? adminControlKnownRevoke : undefined;
  const revision = ++adminRevision;
  adminPermissionRefreshing = true;
  adminPermissionUnverified = true;
  adminStatus = adminPauseResult = adminPauseReconcileNote = undefined;
  adminControlSupports = {};
  adminControlKnownRevoke = undefined;
  adminControlRevokeCached = false;
  adminControlReceipt = undefined;
  closeAdministratorControlReview();
  render();
  let timer, completed = false, expired = false;
  try {
    await Promise.race([
      new Promise(resolve => { timer = setTimeout(() => { expired = true; resolve(); }, 5000); }),
      (async () => { await controller.initialize(); if (!expired) completed = true; })(),
    ]);
  } catch { /* Unverified permission remains retryable without authorizing native work. */ }
  finally {
    expired = true;
    clearTimeout(timer);
    if (revision === adminRevision) {
      adminPermissionRefreshing = false;
      adminPermissionUnverified = !completed;
      if (retainedRevoke && administratorPermitted(controller.getState())) {
        adminControlKnownRevoke = retainedRevoke;
        adminControlSupports = { revoke: retainedRevoke };
        adminControlRevokeCached = true;
      }
      render();
    }
  }
}
globalThis.chrome?.permissions?.onAdded?.addListener(change => {
  if (!change?.permissions?.includes('nativeMessaging')) return;
  void refreshBrowserPermission().then(() => refreshRuntimeDiagnostics({ auditPayload: true }));
});
globalThis.chrome?.permissions?.onRemoved?.addListener(change => {
  if (!change?.permissions?.includes('nativeMessaging')) return;
  invalidateRuntimeDiagnostics('未获得本机桥接权限；未发起诊断。');
  void refreshBrowserPermission();
});
for (const event of ['pagehide', 'beforeunload', 'popstate', 'hashchange']) {
  globalThis.addEventListener?.(event, () => { invalidateRuntimeDiagnostics(); stopRuntimePolling(); });
}
const RUNTIME_POLL_INTERVAL_MS = 15000;
const OFFICIAL_POLL_INTERVAL_MS = 60000;
const RUNTIME_MAINTENANCE_INTERVAL_MS = 60000;
const RUNTIME_MAINTENANCE_INITIAL_DELAY_MS = 65000;
let runtimePollTimer = null, runtimeMaintenanceTimer = null;
function officialPollDue() {
  return Date.now() - officialLastPollAt >= OFFICIAL_POLL_INTERVAL_MS;
}
function pollVisibleRuntimeDiagnostics() {
  if (document.visibilityState !== 'visible' || !runtimeDiagnosticEligible()) return;
  void checkRuntimeStatus({ automatic: true });
  if (!officialControlBusy && !turnkeyBusy && officialPollDue()) void checkOfficialTunnelStatus({ automatic: true });
}
async function maintainVisibleRuntimeDiagnostics() {
  if (document.visibilityState !== 'visible' || !runtimeDiagnosticEligible() ||
      !officialAutoRepairLoaded || !officialAutoRepairEnabled || officialControlBusy || turnkeyBusy || officialTunnelDiagnosticBusy) return;
  await maybeAutoRepairOfficialRuntime();
}
function scheduleRuntimeMaintenance(delay = RUNTIME_MAINTENANCE_INTERVAL_MS) {
  if (runtimeMaintenanceTimer !== null) clearTimeout(runtimeMaintenanceTimer);
  runtimeMaintenanceTimer = null;
  if (document.visibilityState !== 'visible' || !runtimeDiagnosticEligible()) return;
  runtimeMaintenanceTimer = setTimeout(() => {
    runtimeMaintenanceTimer = null;
    void maintainVisibleRuntimeDiagnostics().finally(() => scheduleRuntimeMaintenance());
  }, delay);
}
function stopRuntimePolling() {
  if (runtimePollTimer !== null) clearInterval(runtimePollTimer);
  if (runtimeMaintenanceTimer !== null) clearTimeout(runtimeMaintenanceTimer);
  runtimePollTimer = null;
  runtimeMaintenanceTimer = null;
}
function updateRuntimePolling() {
  stopRuntimePolling();
  if (document.visibilityState === 'visible') {
    runtimePollTimer = setInterval(pollVisibleRuntimeDiagnostics, RUNTIME_POLL_INTERVAL_MS);
    scheduleRuntimeMaintenance(RUNTIME_MAINTENANCE_INITIAL_DELAY_MS);
  }
}
function refreshVisibleRuntimeDiagnostics() {
  if (document.visibilityState === 'visible') {
    void refreshRuntimeDiagnostics({ official: !officialControlBusy && !turnkeyBusy && (officialTunnelDiagnostic === null || officialPollDue()) });
    updateRuntimePolling();
  } else {
    officialLastPollAt = 0;
    stopRuntimePolling();
  }
}
globalThis.addEventListener?.('focus', refreshVisibleRuntimeDiagnostics);
document.addEventListener?.('visibilitychange', refreshVisibleRuntimeDiagnostics);
if (browserManaged) {
  for (const event of ['click', 'input', 'change', 'submit']) {
    document.addEventListener?.(event, interruptAdministratorPauseFollowup, true);
  }
  for (const event of ['pagehide', 'beforeunload', 'popstate', 'hashchange']) {
    globalThis.addEventListener?.(event, interruptAdministratorPauseFollowup);
    globalThis.addEventListener?.(event, cancelAdministratorStartupFollowup);
  }
}
await initializeLanguage();
subscribeLanguage(render);
await controller.initialize();
await loadRuntimeRepairPreference();
await loadOfficialRepairPreference();
await loadOfficialRepairBlock();
if (validSelection && !target) await refreshOfficialStartupJournal();
if (browserManaged) await loadAdministratorPreference();
if (browserManaged && !accountHint && !accountSelectionMade && (adminRestore === true || adminStatus?.state === 'ready')) {
  selectedAccount = 'administrator';
  renderAccountSurface();
}
if (adminPauseRoute()) await loadAdministratorPauseRecord();
if (adminPauseRoute()) await loadAdministratorControlJournal();
void refreshRuntimeDiagnostics({ auditPayload: true });
updateRuntimePolling();
}
if (!(await ensureFullTabView())) await startDevicesPage();
