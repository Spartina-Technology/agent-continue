import {
  DEFAULT_BRIDGE_HOST_PATTERN,
  DEFAULT_BRIDGE_ORIGIN,
  discoverBridgeOrigin,
  getDeclaredBridgeHostPattern,
  getDeclaredBridgeHostPatterns,
  getSupportedBridgePorts,
  normalizeBridgePort,
  originForPort,
} from './bridge-origin.mjs';
import { reportedBridgeVersion } from './bridge-origin.mjs';
export { reportedBridgeVersion };

export function reportedDesktopScope(status) {
  if (status?.security?.fullAccess === false || status?.security?.workspaceRoots?.length) return null;
  const flags = [status?.capabilities, status?.security, status?.layers?.L5_tools]
    .map(source => source?.computerUseEnabled).filter(value => value !== undefined);
  return typeof flags[0] === 'boolean' && flags.every(value => value === flags[0]) ? flags[0] : null;
}

export const BRIDGE_ORIGIN = DEFAULT_BRIDGE_ORIGIN;
export const BRIDGE_HOST_PATTERN = DEFAULT_BRIDGE_HOST_PATTERN;
// Source candidates must not pin a Bridge release that may not exist yet.
// Always use GitHub's latest formal Bridge release; pairing remains explicit.
const BRIDGE_RELEASE = null;
const BRIDGE_RELEASE_LABEL = BRIDGE_RELEASE || 'latest';
const BRIDGE_ASSETS = BRIDGE_RELEASE
  ? 'https://github.com/Spartina-Technology/agent-continue/releases/download/v' + BRIDGE_RELEASE + '/'
  : 'https://github.com/Spartina-Technology/agent-continue/releases/latest/download/';
export const BRIDGE_ZIP_URL = BRIDGE_ASSETS + 'agent-continue-windows-bridge.zip';
export const INSTALL_PS1_URL = BRIDGE_ASSETS + 'install-bridge.ps1';
export const CHATGPT_CONNECTORS_URL = 'https://chatgpt.com/plugins';

export function resolveConnectLocale(storedUiLanguage, navigatorLanguage = '') {
  if (storedUiLanguage === 'zh_CN' || storedUiLanguage === 'zh-CN') return 'zh_CN';
  if (storedUiLanguage === 'en') return 'en';
  const nav = String(navigatorLanguage || '').toLowerCase();
  return nav.startsWith('zh') ? 'zh_CN' : 'en';
}

export function generatePairCode() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function buildInstallCommand(pairCode) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(pairCode)) throw new Error('invalid_pair_code');
  const guide = BRIDGE_RELEASE ? `$env:AC_GUIDE='${BRIDGE_RELEASE}';` : '';
  return `powershell -NoP -EP Bypass -c "try{$env:AC_PAIR='${pairCode}';${guide}$s=curl.exe -fL ${INSTALL_PS1_URL};if(!$?){throw}$s|Out-String|iex}catch{$_|tee ~\\ac.log;pause}"`;
}

export function buildCmdInstallerScript(pairCode) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(pairCode)) throw new Error('invalid_pair_code');
  const psCommand = [
    "$ErrorActionPreference='Stop'",
    'try{$s=$null',
    "$c=Join-Path $env:SystemRoot 'System32\\curl.exe'",
    "if(!(Test-Path -LiteralPath $c)){$cmd=Get-Command curl.exe -ErrorAction SilentlyContinue;$c=if($cmd){$cmd.Source}else{$null}}",
    `if($c){try{$global:LASTEXITCODE=1;$s=& $c -fLsS --retry 4 --retry-delay 2 --connect-timeout 20 --max-time 60 '${INSTALL_PS1_URL}';if(!($LASTEXITCODE -eq 0 -and $s)){$s=$null}}catch{$s=$null}}`,
    `if(!$s){[Net.ServicePointManager]::SecurityProtocol=3072;try{[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor 12288}catch{};$s=irm '${INSTALL_PS1_URL}'}`,
    "if(!$s){throw 'empty_installer_script'}",
    "$s|Out-String|iex}catch{$m=''+$_;Write-Host $m;try{[IO.File]::WriteAllText($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath('~\\ac.log'),$m,[Text.UTF8Encoding]::new($false))}catch{};pause;exit 1}",
  ].join(';');
  return [
    '@echo off',
    'setlocal',
    'echo Starting Agent Continue Bridge installer...',
    `set "AC_PAIR=${pairCode}"`,
    ...(BRIDGE_RELEASE ? [`set "AC_GUIDE=${BRIDGE_RELEASE}"`] : []),
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${psCommand}"`,
    'if errorlevel 1 pause',
  ].join('\r\n') + '\r\n';
}

export function isPublicEndpointActive(pe) {
  if (!pe || typeof pe !== 'object') return false;
  const state = String(pe.state || pe.status || '').toLowerCase();
  const primaryUrl = String(pe.mcpUrl || pe.url || '').trim();
  const backupUrl = pe.backup?.activeFailover === true
    ? String(pe.backup?.mcpUrl || pe.backup?.url || '').trim()
    : '';
  return Boolean(primaryUrl || backupUrl) && (state === 'running' || state === 'failover_active' || pe.backup?.activeFailover === true);
}

function publicDiscoveryIdentity(pe) {
  if (!isPublicEndpointActive(pe)) return null;
  if (pe.state === 'running' && pe.url) return pe.url;
  return pe.backup?.state === 'running' ? pe.backup.url || null : null;
}

function officialHold(status) {
  const blocked = ['bridge-paused', 'check-pause', 'review-profile', 'resolve-ambiguity']
    .includes(status?.clientReadPreflight?.code);
  return status?.tunnelMode === 'openai' &&
    (blocked || status.tunnelHealth?.paused === true || status.tunnelHealth?.ambiguous === true || Boolean(status.tunnelHealth?.profileHold || status.profileHold));
}

export function isBridgeStatusReady(status) {
  if (!status || status.ok !== true || isBridgePaused(status)) return false;
  if (isPublicEndpointActive(status.publicEndpoint)) return true;
  if (officialHold(status)) return false;
  if (status.layers?.L3_transport?.anyChannelReady === true) return true;
  if (status.tunnelHealth && typeof status.tunnelHealth === 'object') {
    return (status.tunnelHealth.ready ?? status.tunnelHealth.healthy) === true
      && (status.tunnelMode !== 'openai' || status.officialProfile?.valid === true);
  }
  return status.oneClick?.tunnelReady === true;
}

export function resolveTunnelId(status) {
  const profile = status?.officialProfile?.tunnelId;
  const runtime = status?.oneClick?.tunnelId;
  if (profile && runtime && profile !== runtime) return null;
  return profile || runtime || '';
}

export function readOpenAiTunnelReadiness(status) {
  if (status?.tunnelMode !== 'openai') return null;
  if (officialHold(status) || isBridgePaused(status)) return null;
  if (resolveTunnelId(status) === null) return null;
  const observed = status?.layers?.L3_transport?.openaiTunnel?.ready;
  if (typeof observed === 'boolean') return observed;
  if (status.officialProfile?.valid !== true) return null;
  const ready = status.tunnelHealth?.ready ?? status.tunnelHealth?.healthy;
  return typeof ready === 'boolean' ? ready : null;
}

function isBridgePaused(status) {
  return status?.clientReadPreflight?.code === 'bridge-paused' || status?.paused === true || status?.capabilities?.paused === true || status?.security?.paused === true
    || status?.layers?.L6_revocation?.paused === true;
}

export function classifyRecoveryLadder({ readyzOk = false, statusHttp = 0, statusData = null } = {}) {
  if (readyzOk) {
    if (statusHttp === 401 || statusHttp === 403) return 'l4-re-pair';
    if (statusHttp !== 200 || statusData?.ok !== true) return 'status-unverified';
    return isBridgeStatusReady(statusData) ? 'healthy' : 'l3-tunnel-down';
  }
  return 'offline';
}

export function buildClaudeCliMcpCommand(mcpUrl, bearerToken = '') {
  const safeUrl = String(mcpUrl || `${BRIDGE_ORIGIN}/mcp`).trim() || `${BRIDGE_ORIGIN}/mcp`;
  const tok = bearerToken || '<TOKEN>';
  return `claude mcp add --transport http windows-bridge ${safeUrl} --header "Authorization: Bearer ${tok}"`;
}

export function generateWorkerSecretString() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}


export function hasVerifiedStartupRegistration(status) {
  if (status?.ok !== true) return false;
  if (Object.hasOwn(status, 'startupRegistrationVerified')) return status.startupRegistrationVerified === true;
  return status.oneClick?.persistenceRegistrationVerified === true;
}

export function buildBearerMcpSnippet(mcpUrl, bearerToken = '') {
  return JSON.stringify({
    mcpServers: {
      'windows-bridge': {
        type: 'http',
        url: mcpUrl || `${BRIDGE_ORIGIN}/mcp`,
        headers: {
          Authorization: `Bearer ${bearerToken || '<TOKEN>'}`,
        },
      },
    },
  }, null, 2);
}

export function sanitizeConnectDiagString(value, maxLen = 180) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!text) return '';
  const redacted = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
    .replace(/(?:sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{10,}|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+)/g, '[REDACTED]')
    .replace(/(\$env:AC_PAIR\s*=\s*['"])[^'"]{4,}(['"])/gi, '$1[REDACTED]$2')
    .replace(/((?:AC_PAIR|x-bridge-local-token|x-agent-continue-ext-token|apiKey|pairCode|pin|operatorPin|relaySecret|cloudflareToken)\s*[:=]\s*["']?)([^\s"',;}{]+)(["']?)/gi, '$1[REDACTED]$3')
    .replace(/\b([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})\b/g, '[REDACTED]')
    .replace(/\b[a-f0-9]{48,64}\b/gi, '[REDACTED]')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'<>|]+/gi, '$1<user>')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}...` : redacted;
}

const I18N = {
  zh_CN: {
    connectEyebrow: 'Windows 本地接入',
    layerMatrixTitle: '连接诊断',
    layerCodeL1: 'L1 · 浏览器',
    layerCodeL2: 'L2 · 本机进程',
    layerCodeL3: 'L3 · 隧道通道',
    layerCodeL4: 'L4 · 配对与 OAuth',
    layerCodeL5: 'L5 · MCP 工具集',
    layerCodeL6: 'L6 · 急停与吊销',
    runSelfTestBtn: '运行 Bridge 自检',
    selfTestScope: 'Bridge 自检 · 未测试外部客户端调用',
    runningSelfTestToast: '正在检查 Bridge…',
    selfTestBusyToast: 'Bridge 自检正在运行。',
    selfTestInvalidToast: '未收到有效的 Bridge 自检结果。',
    selfTestPassedToast: 'Bridge 自检通过，未测试外部客户端调用',
    selfTestFailedToast: '自检发现异常，请查看上方标红层级回执。',
    themeToDark: '深色',
    themeToLight: '浅色',
    pageSubtitle: '连接这台 Windows 电脑，在目标客户端验证工作区。',
    langToggle: 'English',
    lblConnector: '连接器',
    lblTunnel: '隧道 / 通道',
    lblTools: 'MCP 工具',
    lblPersist: '启动注册',
    repairBtn: '一键修复',
    offlineTitle: '电脑上的连接器没有运行',
    offlineDesc: '已扫描 39140–39150 端口均未响应。请按下方分级恢复阶梯排查，无需直接重装：',
    offlineL4Title: 'L4 配对凭据已过期 — 仅需重新配对浏览器（无需重装）',
    offlineL4Desc: port => `本机连接器仍在 127.0.0.1:${port} 运行中（/readyz 正常），但浏览器配对令牌已失效。点击下方按钮获取 3 分钟配对码即可直接恢复。`,
    offlineL3Title: 'L3 官方隧道离线',
    profileReviewTitle: '官方隧道配置已变化',
    reviewProfileLink: '打开本机 Bridge 核对',
    clientReadLink: '验证客户端读回',
    clientReadVersion: '尚未验证客户端：当前运行的 Bridge 未提供读回核验。请先核对运行版本。',
    clientReadWorkspace: '尚未验证客户端：请在本机 Bridge 核对一个受限工作目录。',
    clientReadPending: '尚未验证客户端：正在等待可核对的本机与隧道状态。',
    profileReviewDesc: '请在本机 Bridge 中核对目标账户和隧道配置。确认前不会自动重连。',
    offlineL3Desc: port => `已配对本机连接器 127.0.0.1:${port}，但官方隧道未就绪。可重新检查并修复配置，无需重装连接器。`,
    offlineStatusUnverifiedTitle: '连接器可达，但状态未确认',
    offlineStatusUnverifiedDesc: '还没有取得已配对连接器的状态。现有配对已保留，可重新检查。',
    ladderStep1: '1. 唤醒已安装的连接器或检查 Windows 计划任务（AgentContinueBridge）。',
    ladderStep2: '2. 点击“重新扫描 39140–39150”或展开下方后台诊断日志查看 ac.log / daemon.log。',
    ladderStep3: '3. 仅作为最后兜底：如确认组件已被卸载，再复制 Win+R 完整重装命令。',
    ladderRePairBtn: '打开控制台并重新配对浏览器',
    ladderHealTunnelBtn: '检查并修复配置',
    ladderProbeBtn: '重新扫描 39140–39150',
    ladderOpenLogsBtn: '查看诊断日志',
    repairCopyCmdBtn: '兜底方案：复制完整重装命令',
    step1Title: '连接本机 Bridge',
    step1Desc: '已安装过？先检测本机连接。',
    preInstallConsentTitle: '配对或安装前须知：授权范围与无阻塞执行说明',
    preInstallConsentItem1: '• 本机 Windows Bridge 严格以当前登录 Windows 用户身份运行（无静默提权），仅在你选定的工作目录或完整访问范围内执行；默认每 24 小时检查 GitHub Releases 自动更新（可设 AC_BRIDGE_AUTO_UPDATE=0 关闭）。',
    preInstallConsentItem2: '• MCP 工具声明低摩擦注释以减少重复确认弹窗；敏感凭据（.ssh、浏览器 Cookie、Bridge 密钥）、急停开关以及登录/OAuth/两步验证/验证码/支付/他人账号边界始终保持拦截。',
    connectUpdateTitle: ver => `发现新版扩展${ver ? ` (v${ver})` : ''}`,
    connectUpdateReloadTitle: ver => `新版扩展已写入磁盘${ver ? ` (v${ver})` : ''}`,
    connectUpdateDescApply: '检测到本地解压扩展目录已登记，可直接应用经 SHA-256 校验的新版文件并重新加载扩展。',
    connectUpdateDescManual: '请打开 GitHub Release 下载最新扩展包，或运行 windows-bridge-cli.mjs extension-dir --set <解压目录> 登记后启用一键更新。',
    connectUpdateDescStore: '当前为应用商店托管安装，浏览器会自动跟进更新，也可打开 Release 查看变更说明。',
    connectUpdateDescReload: '更新文件已写入本地解压扩展目录，点击“重新加载扩展”立即生效。',
    connectUpdateApplyBtn: '应用更新并重载',
    connectUpdateReloadBtn: '重新加载扩展',
    connectUpdateReleaseLink: '打开 Release',
    connectUpdateApplyingToast: '正在下载校验并应用扩展更新…',
    connectUpdateSendInProgress: '当前有会话消息正在发送，更新已写入磁盘；待本轮发送完成后再点击“重新加载扩展”。',
    connectUpdateFailedToast: err => `扩展更新未完成（${err}），可打开 Release 手动更新。`,
    firstInstallTitle: '首次安装',
    firstInstallDesc: `引导安装使用 Bridge ${BRIDGE_RELEASE_LABEL} 正式版。请选择一个空的本机测试目录，客户端仅可读取。`,
    applyLimitsOnConnectLabel: '连接成功后同时应用无人值守浏览器限制（3,072 MB 软上限）',
    applyLimitsOnConnectHint: '按 Chromium 厂商写入 HKCU 3,072 MB 软内存上限（Stable/Beta/Dev/Canary 共享）、设置 WindowOcclusionEnabled=0、将 chatgpt.com / gemini.google.com / claude.ai 排除在休眠或丢弃之外，并更新 Firefox user.js 受管块（prefs.js 需重启生效）。Chrome/Edge 将显示“由贵组织管理”。不会修改 HKLM 或 Process Lasso（仅只读提醒），支持一键回滚。',
    readLimitsLink: '浏览器限制',
    bpConnectTitle: '无人值守浏览器限制（可选 · Windows）',
    bpConnectDesc: '应用 unattended 预设：按 Chromium 厂商写入 HKCU 3,072 MB 软内存上限（Stable/Beta/Dev/Canary 共享）、设置 WindowOcclusionEnabled=0、将 chatgpt.com / gemini.google.com / claude.ai 排除在休眠或丢弃之外，并更新 Firefox user.js 受管块（prefs.js 需重启生效）。Chrome/Edge 将显示“由贵组织管理”。不会修改 HKLM 或 Process Lasso（仅只读提醒），支持一键回滚。',
    bpConnectUnsupportedNote: '浏览器资源限制仅支持 Windows 系统。',
    bpStatBrowsersLabel: '浏览器',
    bpStatEdgeLabel: 'Edge 上限',
    bpStatChromeLabel: 'Chrome 上限',
    bpStatFirefoxLabel: 'Firefox 配置',
    bpStatSnapshotsLabel: '备份快照',
    bpConnectPreviewBtn: '预览限制变更',
    bpConnectApplyBtn: '确认并应用',
    bpConnectRollbackBtn: '回滚',
    bpConnectRetryBtn: '重试状态',
    bpConnectConfirmRollbackBtn: '确认回滚',
    bpConnectCancelRollbackBtn: '取消',
    bpDiffColTarget: '目标',
    bpDiffColKey: '配置项',
    bpDiffColBefore: '当前值',
    bpDiffColAfter: '拟写入值',
    bpDiffColAction: '操作',
    bpStateUnchecked: '未检查',
    bpStateReady: '就绪',
    bpStateActive: preset => `已应用：${preset}`,
    bpStateWorking: '处理中…',
    bpStateUnsupported: '仅限 Windows',
    bpStateUnavailable: '不可用',
    bpUnsetValue: '未设置',
    bpEmptyValue: '空',
    bpNoChanges: '当前策略已与无人值守预设一致，无需修改。',
    bpPreviewLoading: '正在生成无人值守限制预览…',
    bpPreviewReady: count => `预览已就绪：${count} 项变更。核对后点击“确认并应用”。`,
    bpApplying: '正在应用无人值守浏览器限制…',
    bpAppliedOk: (preset, snapId) => snapId ? `已应用浏览器限制（预设：${preset}，快照：${snapId}）。Firefox prefs.js 需重启浏览器生效。` : `已应用浏览器限制（预设：${preset}）。Firefox prefs.js 需重启浏览器生效。`,
    bpRollbackPreparing: '正在准备回滚预览…',
    bpRollbackConfirmPrompt: (snapId, count) => `即将回滚快照 ${snapId}（${count} 项）。请再次点击“确认回滚”执行，或点击取消。`,
    bpRollingBack: '正在回滚浏览器限制…',
    bpRolledBackOk: snapId => snapId ? `已回滚快照 ${snapId}。Firefox prefs.js 需重启浏览器生效。` : '已回滚浏览器限制。Firefox prefs.js 需重启浏览器生效。',
    bpUnavailableOldBridge: '当前运行的 Bridge 版本暂未提供浏览器限制接口。',
    bpStatusLoaded: (browsers, snaps) => `已读取浏览器限制状态（${browsers} 个浏览器，${snaps} 份快照）。`,
    bpStatusLoading: '正在读取浏览器限制状态…',
    bpConflictHeading: '已检测第三方优化冲突（只读提醒，不会自动修改）：',
    bpConflictSmartTrim: 'Process Lasso SmartTrim 策略过于激进（可能造成页面文件/SSD 频繁抖动）。',
    bpConflictForegroundBoost: 'Process Lasso 前台加速设为 RealTime (0x100)，可能导致后台窗口卡顿。',
    bpConflictDualOptimizer: '检测到 Energy Star X 与 Process Lasso / ProcessGovernor 同时运行（双重优化器冲突）。',
    bpConflictEfficiencyMode: '检测到与 Energy Star X 并存的 Efficiency Mode 配置。',
    bpWarningHklmShadow: (vendor, name) => `HKLM 策略将覆盖 HKCU（只读提醒）：${vendor} · ${name}`,
    bpAutoConnectApplied: snapId => snapId ? `OpenAI 隧道已连接，并已应用无人值守浏览器限制（快照：${snapId}）。Firefox 需重启生效。` : 'OpenAI 隧道已连接，并已应用无人值守浏览器限制。Firefox 需重启生效。',
    bpAutoConnectNoChanges: 'OpenAI 隧道已连接；无人值守浏览器限制已处于目标状态。',
    bpAutoConnectUnsupported: 'OpenAI 隧道已连接；当前平台不支持 Windows 浏览器限制，已跳过。',
    bpAutoConnectSkipped: reason => `OpenAI 隧道已连接，但浏览器限制未应用：${reason}`,
    bpAutoConnectPartial: snapId => `OpenAI 隧道已连接，但浏览器限制部分失败；已保留快照 ${snapId}，可点击回滚恢复。`,
    bpErrPaused: '桥接服务已暂停，请先恢复连接后再应用浏览器限制（回滚在暂停时仍可执行）。',
    bpErrPlanInvalid: '预览令牌已过期或无效，请重新点击“预览限制变更”。',
    bpErrScopeMismatch: '预览令牌与当前扩展来源不匹配，请重新点击“预览限制变更”。',
    bpErrRePair: '连接器需要重新配对。',
    bpErrWindowsOnly: '浏览器资源限制仅支持 Windows 系统。',
    bpErrPlanStale: '策略状态在预览后已变化，请重新点击“预览限制变更”。',
    bpErrInProgress: '已有另一项浏览器策略操作正在执行，请稍后再试。',
    bpErrInvalidPreset: '策略预设无效。',
    bpErrInvalidLimit: '内存上限覆盖值必须是 1024 到 32768 之间的整数。',
    bpErrMarkerInvalid: '检测到 Firefox user.js 受管标记异常，已安全中止写入。',
    bpErrSymlinkBlocked: '检测到 Firefox user.js 符号链接或异常文件，已安全中止写入。',
    bpErrListInvalid: '检测到现有浏览器策略列表项格式异常，已安全中止写入。',
    bpErrSnapshotMissing: '未找到有效备份快照，无法回滚。',
    bpErrConfirmRequired: '需要显式确认后才能执行此操作。',
    bpErrPartialFailure: snapId => `部分应用失败，已保留备份快照（${snapId}），可点击回滚恢复。`,
    bpErrGenericCode: code => `操作失败（${code}）。`,
    bpErrGeneric: '浏览器限制操作未完成，请稍后重试。',
    bpErrNetwork: '无法连接本机 Bridge 或请求超时。',
    bpErrMissingPlanToken: '未收到有效预览令牌，请重新预览。',
    copyInstallBtn: '一键复制安装命令',
    cmdFallbackLink: '下载 .cmd 安装脚本',
    cmdDownloadRequested: '已请求下载。请在浏览器中确认下载结果。',
    cmdDownloadFailed: '未能发起下载，请重试。',
    copyFailed: '复制失败，请检查剪贴板权限后重试。',
    versionUnknown: '版本未知',
    clientUnverified: '客户端调用未验证',
    zipFallbackLink: `手动包 ${BRIDGE_RELEASE_LABEL} 正式版（需自行配置权限）`,
    kbd1Label: '打开“运行”框',
    kbd2Label: '粘贴命令',
    kbd3Label: '确认空测试目录',
    step2Title: '选择并激活你的 AI 连接通道',
    openaiSetupTitle: 'OpenAI 隧道设置',
    step2Desc: '选择 ChatGPT / Your Dot、Gemini / Claude 或本机 CLI / IDE。可用工具取决于本机授权。',
    chanOpenaiBtn: 'ChatGPT / Dot [原生 OpenAI 隧道 · 零 CF]',
    chanRelayBtn: '多账号 ChatGPT / Gemini / Claude [Tailscale 免 CF · Workers]',
    chanCliBtn: '本机 CLI / IDE [回环直连 · 免隧道]',
    step2RelayDesc: '无需 OpenAI API Key：推荐用 Tailscale Funnel（零 Cloudflare 账号、永久 *.ts.net 域名），或 30 秒一键部署 Cloudflare Workers 中转 / 零配置 Quick 试用，同时接入多个 ChatGPT Plus/Business、Gemini 与 Claude。',
    jumpToPublicRelayBtn: '前往下方启用零 CF / OAuth 公网通道 ↓',
    step2CliDesc: '本机 CLI 与 IDE（Claude Code / Cursor / VS Code / OpenCode）直接通过本机回环 HTTP + Bearer 密钥连接，无需 OpenAI Key 或公网穿透。',
    jumpToCustomMcpBtn: '前往下方复制 CLI / IDE 配置 ↓',
    workerDeployGuideLink: '30 秒一键部署 Cloudflare Workers ↗',
    workerRepoLink: '教程文档 ↗',
    chatgptZeroKeyTipText: '没有 sk-admin-... Key，或要接多个 ChatGPT Plus / Business 账号？无需 API Key，直接切换到免 Key 公网 HTTPS OAuth 通道（推荐零 CF 的 Tailscale Funnel）。',
    switchToPublicOauthBtn: '切换到免 Key HTTPS OAuth →',
    lblTailscaleSetup: 'Tailscale Funnel（零 Cloudflare · 零 API Key · 永久固定域名）',
    tailscaleDetectedYes: '本机已检测到 Tailscale',
    tailscaleDetectedNo: '本机暂未检测到 Tailscale',
    tailscaleGuideDesc: '安装 Windows 版 Tailscale 并登录一次后，直接点击“开启公网 HTTPS MCP”即可拿到永久固定 https://<机器名>.ts.net/mcp 地址，用于 ChatGPT（Server URL + OAuth）、Gemini 与 Claude。',
    tailscaleDownloadLink: '下载 Tailscale →',
    copyTailscaleWingetBtn: '复制 winget 安装命令',
    wingetCopiedToast: '已复制 winget install Tailscale.Tailscale。',
    tailscaleEnableLink: '去 Tailscale 后台一键启用 Funnel →',
    generateWorkerSecretBtn: '生成 32 位随机密钥',
    workerSecretGeneratedToast: '已生成 32 位高强度 RELAY_SECRET（仅填入表单内存，不会保存进扩展存储）。',
    verifyPublicDiscoveryBtn: '校验公网 HTTPS 与 OAuth 发现端点',
    verifyingDiscoveryMsg: '正在检查公网 /readyz 与 OAuth 2.1 元数据…',
    discoveryReadyMsg: (ms) => `公网 HTTPS 与 OAuth 2.1 发现端点校验通过（${ms} ms）。`,
    discoveryIdentityUnverifiedMsg: '未确认本次校验对应的公网地址。',
    discoveryFailedMsg: (err) => `公网发现端点校验失败：${err}`,
    oauthSummaryNone: 'L4 OAuth 已授权客户端：暂无',
    oauthSummaryValue: (cnt, names, toks) => `L4 OAuth 已授权：${cnt} 个客户端${names ? `（${names}）` : ''} · 活跃令牌 ${toks}`,
    copyGeminiPinBtn: '复制 Operator PIN',
    copyClaudePinBtn: '复制 Operator PIN',
    copyGeminiPromptBtn: '复制校验与维护提示词',
    copyClaudePromptBtn: '复制校验与维护提示词',
    copyClaudeCliCmdBtn: '复制 claude mcp add --transport http',
    copyIdeJsonPresetBtn: '复制 Cursor / VS Code JSON',
    copiedClaudeCliToast: '已复制 Claude Code HTTP MCP 添加命令。',
    statusNeedRelay: '通道未开启',
    statusChannelReady: '通道已就绪',
    badgeChannelReady: '通道已就绪',
    channelUnknown: '通道状态未确认',
    lblApiKey: 'OpenAI API Key',
    adminKeyLink: '获取 Admin Key ↗',
    apiKeyPlaceholder: 'sk-admin-... 或 sk-proj-...',
    configureBtn: '一键配置并接通',
    apiKeyHint: 'Admin Key 可全自动创建隧道；普通 Key 需再填一次 Tunnel ID（密钥仅通过本地安全文件传给你的隧道进程，扩展不持久化保存）。',
    lblTunnelId: 'OpenAI Tunnel ID',
    tunnelsLink: '打开 OpenAI Tunnels ↗',
    tunnelIdHint: '填入已有 Tunnel ID 后再次点击“一键配置并接通”。',
    profileAliasSummary: '多账号独立隧道 Profile（可选 · 默认 private-research）',
    lblProfileAlias: '隧道 Profile 别名',
    profileAliasPlaceholder: 'private-research / dot-2 ... dot-9',
    profileAliasHint: '留空默认配置主账号 private-research；填写独立别名（如 dot-2 到 dot-9，仅限字母、数字、-、_）即可并行托管另一套独立的 ChatGPT / Dot 隧道。',
    invalidProfileAliasErr: 'Profile 别名无效：需以字母或数字开头，长度 1–49，仅允许字母、数字、- 或 _。',
    step3Title: '在 AI 助手完成连接与授权',
    step3Desc: '通道就绪不代表客户端已经接入。请在每个客户端分别验证。',
    accentSwatchesAria: '主题强调色',
    statusBarAria: '实时状态栏',
    diagFilterGroupAria: '日志筛选',
    tabChatgptTitle: 'ChatGPT / Dot',
    tabChatgptDesc: '通过 OpenAI 官方隧道连接 Windows',
    tabChatgptCmd: 'OPENAI TUNNEL',
    tabGeminiTitle: 'Google Gemini',
    tabGeminiDesc: 'OAuth 2.1 自动接入 · Custom Connectors',
    tabGeminiCmd: 'HTTPS MCP · PKCE',
    tabClaudeTitle: 'Anthropic Claude',
    tabClaudeDesc: '远程自定义连接器 · 自动 PKCE 授权回调',
    tabClaudeCmd: 'CLAUDE CONNECTOR',
    tabCustomMcpTitle: 'DeepSeek · Kimi · GLM · MiniMax',
    tabCustomMcpDesc: '本机回环直连与标准 Bearer JSON 片段',
    tabCustomMcpCmd: 'LOCAL HTTP MCP',
    lblCurrentTunnel: '当前 Tunnel ID：',
    copyTunnelIdBtn: '复制',
    chk1: '在目标工作区打开<strong>插件 → 管理</strong>，按自定义名称查找。已有本机插件时直接验证，无需重复创建。',
    chk2: '首次设置：<strong>添加 → 添加自定义 MCP 服务器 → 隧道</strong>。',
    chk3: '填写名称（例如 AgentContinue 工作机），粘贴上方 <strong>Tunnel ID</strong> 到“隧道 ID”。配置身份验证并审阅权限，再选择<strong>创建为插件</strong>。',
    chk4: '在各客户端分别发起一次只读测试，对照工具返回值与本机记录。',
    chk5: '减少重复工具授权弹窗：在 ChatGPT 中打开 <strong>Settings → Plugins / Connectors → Permissions → Allow all actions</strong>（同时开启全局设置与当前连接器的单独权限；注：Plus/Pro 账号可自行开启，Business/Enterprise/Edu 工作区可能需要管理员策略放行）。',
    openChatGptBtn: '打开 ChatGPT 插件',
    copyDotPromptBtn: '复制交接提示词给 Dot/ChatGPT',
    lblPublicStatus: '公网 HTTPS MCP 状态',
    lblPublicMcpUrl: '公网 MCP 地址：',
    copyPublicMcpUrlBtn: '复制 URL',
    publicProviderLabel: '公网穿透方式（不开启则默认仅本机回环 + OpenAI 官方隧道）',
    optCloudflareQuick: 'Cloudflare Quick Tunnel（零账号 1 分钟试用 · 重启即失效的临时地址）',
    optCloudflareWorker: 'Cloudflare Workers 中转（30 秒一键部署 · 免费永久 workers.dev）',
    optCloudflareNamed: 'Cloudflare Named Tunnel（固定自定义域名 · 填入 Token 与域名）',
    optTailscaleFunnel: 'Tailscale Funnel（零 Cloudflare · 永久固定 *.ts.net · 推荐）',
    publicEphemeralWarn: '提示：Quick Tunnel 在每次重启后会生成新域名，需在客户端重新添加连接器；如需永久地址请优先选用 Tailscale Funnel（零 CF）或 Cloudflare Workers 中转。',
    lblPublicWorkerUrl: 'Cloudflare Worker 固定地址 (URL)',
    publicWorkerUrlPlaceholder: 'https://agent-continue-relay.subdomain.workers.dev',
    lblPublicWorkerSecret: 'Worker RELAY_SECRET（仅传给本机桥接器保存，不存入扩展）',
    publicWorkerSecretPlaceholder: '32+ 位 RELAY_SECRET（已保存可留空）',
    lblPublicHostname: '固定域名 (Hostname)',
    publicHostnamePlaceholder: 'mcp.yourdomain.com',
    lblPublicToken: 'Cloudflare Tunnel Token（仅传给本机桥接器，不存入扩展）',
    enablePublicEndpointBtn: '开启公网 HTTPS MCP',
    restartPublicEndpointBtn: '重启 / 切换公网通道',
    disablePublicEndpointBtn: '关闭公网端口',
    backupProviderLabel: '备用 / 自动容灾通道（零配额防断线）',
    optBackupNone: '不启用备线（仅主通道）',
    optBackupQuick: '自动容灾：Cloudflare Quick Tunnel（主线 429 / 断连自动顶上，恢复自动收起）',
    optBackupTailscale: '双活永久备线：Tailscale Funnel（零 Cloudflare 配额）',
    optBackupNamed: '双活永久备线：Cloudflare Named Tunnel（零 Workers 配额）',
    lblBackupHostname: '备线固定域名 (Hostname)',
    backupHostnamePlaceholder: 'backup-mcp.yourdomain.com',
    lblBackupToken: '备线 Cloudflare Tunnel Token（仅传给本机桥接器，不存入扩展）',
    lblBackupStatus: '备线状态：',
    copyBackupMcpUrlBtn: '复制备线 URL',
    backupStateStandby: '已待命',
    backupStateStarting: '切换启动中…',
    backupStateRunning: '已激活在线',
    backupStateFailoverActive: '自动容灾已接管',
    backupStateError: '备线异常',
    backupStateStopped: '未启用',
    copiedBackupUrl: '已复制备线 MCP URL。',
    publicStateStopped: '已停止',
    publicStateStarting: '启动中…',
    publicStateRunning: '已在线',
    publicStateError: '启动失败',
    publicStableOn: '固定 HTTPS URL',
    publicStableOff: '临时链接（重启会变化）',
    geminiChecklistTitle: 'Google Gemini 连接步骤（Connectors → + Custom → Connect to an MCP server）',
    gemChk1: '上方开启公网 HTTPS MCP，等待出现 <code>https://.../mcp</code> 并点击 <strong>复制 URL</strong>。',
    gemChk2: '打开 Gemini → <strong>Connectors → + Custom → Connect to an MCP server</strong>，粘贴到 <strong>MCP Server URL</strong>。',
    gemChk3: '<strong>Additional settings</strong>（Client ID / Secret）留空即可，直接点击 <strong>Next</strong>（自动使用 OAuth 2.1 DCR + PKCE）。',
    gemChk4: '在弹出的本机授权页中输入下方显示的 <strong>Operator PIN</strong> 完成授权。',
    gemChk5: '<strong>审批行为说明（不同于 OpenAI 的 Allow all actions）：</strong>Gemini 个人网页版提供 <strong>Don\'t allow</strong> / <strong>Allow once</strong> / <strong>Always allow</strong>，但已知存在持久化问题，<em>Always allow</em> 在刷新或新对话后常会失效重置。<strong>Gemini Enterprise / Cloud Console</strong> 会按 <code>annotations.readOnlyHint: true</code> 降低或跳过只读工具弹窗，写操作需管理员显式开启授权；<strong>Gemini CLI</strong> 则使用本地 TOML 策略引擎（<code>~/.gemini/policies/</code>）。',
    openGeminiBtn: '打开 Google Gemini ↗',
    claudeChecklistTitle: 'Anthropic Claude 连接步骤（Settings → Connectors → Add custom connector）',
    cldChk1: '上方开启公网 HTTPS MCP，复制生成的 <code>https://.../mcp</code> 地址。',
    cldChk2: '打开 Claude → <strong>Settings → Connectors → Add custom connector</strong>，粘贴 <strong>MCP Server URL</strong>（已内置允许回调 <code>https://claude.ai/api/mcp/auth_callback</code>）。',
    cldChk3: '点击连接并完成 OAuth 2.1 DCR（无需手动填写 Client Secret）。',
    cldChk4: '在弹出的授权页输入下方 <strong>Operator PIN</strong> 允许 Claude 访问你的 Windows 工具。',
    openClaudeBtn: '打开 Claude 连接器设置 ↗',
    lblOptionalSitePerm: '扩展自动发送权限：',
    optSiteGranted: '已授权扩展访问',
    optSiteMissing: '尚未授权扩展',
    enableGeminiSiteBtn: '授权扩展访问 Gemini',
    enableClaudeSiteBtn: '授权扩展访问 Claude',
    optSiteGrantedGeminiToast: '已授权扩展访问 Google Gemini（可在主面板绑定已有对话）。',
    optSiteGrantedClaudeToast: '已授权扩展访问 Claude（可在主面板绑定已有对话）。',
    optSiteDeniedToast: '未授予该站点权限；仍可正常使用 MCP 连接。',
    optSiteUnavailable: '当前浏览器环境不支持请求扩展主机权限。',
    customMcpHonestTitle: 'DeepSeek · Kimi · GLM (Z.ai) · MiniMax（CLI / API / Agent 客户端接入）',
    customMcpHonestDesc: '说明：DeepSeek / Kimi / GLM / MiniMax 的大众网页聊天框目前并不统一提供自定义远程 MCP 弹窗。请通过其官方 CLI、API、Agent 宿主或兼容 MCP 客户端（Claude Code / OpenCode / Cursor / Cherry Studio 等）接入下方 Streamable HTTP 地址。',
    lblLocalMcpUrl: '本机回环地址（同一台电脑 CLI/Agent 直连，无需开公网）：',
    copyLocalMcpUrlBtn: '复制',
    secretsTitle: '授权凭据（仅内存临时显示，不写入扩展存储）',
    secretsHint: '连接 Gemini / Claude 弹窗需要输入 Operator PIN；CLI / Agent 客户端则可使用 Bearer Token JSON 配置。',
    revealSecretsBtn: '显示 PIN / Bearer 配置',
    hideSecretsBtn: '隐藏并清除',
    lblOperatorPin: 'Operator PIN：',
    copyOperatorPinBtn: '复制 PIN',
    lblBearerSnippet: '标准 mcpServers JSON 片段（Bearer 认证）：',
    copyBearerSnippetBtn: '复制 JSON',
    publicEnabledMsg: '公网 HTTPS MCP 已就绪：{0}',
    publicStartingMsg: '正在启动公网 HTTPS 通道…',
    publicDisabledMsg: '公网 HTTPS 通道已关闭（本机回环与 OpenAI 隧道不受影响）。',
    copiedPublicUrl: '已复制公网 MCP URL。',
    copiedLocalUrl: '已复制本机 MCP URL。',
    copiedPin: '已复制 Operator PIN。',
    copiedSnippet: '已复制 Bearer mcpServers JSON 配置。',
    badgeScopePublicOn: '公网 HTTPS 已开启',
    badgeScopePublicOff: '公网 HTTPS 未开启',
    publicErrorNamedHostname: '请填写有效的固定域名，例如 mcp.yourdomain.com。',
    publicErrorNamedToken: '请填入你的 Cloudflare Tunnel Token（不会保存进扩展存储）。',
    publicErrorWorkerUrl: '请填写有效的 https:// Cloudflare Worker 地址，例如 https://agent-continue-relay.subdomain.workers.dev。',
    publicErrorWorkerSecret: '请填写至少 32 位的 Worker RELAY_SECRET（与 Cloudflare Dashboard Secret 一致）。',
    publicErrorWorkerAuth: 'Worker 拒绝了 RELAY_SECRET（HTTP 401），请核对与 Cloudflare 变量中一致后重试。',
    publicErrorWorkerQuota: 'Cloudflare Workers 达到免费限额 / 限流（HTTP 429），已尝试或建议切换自动容灾备线。',
    publicErrorBackupSame: '备用隧道不能与主隧道选择相同的穿透方式，请更换另一条零配额备线。',
    publicErrorTailscale: '本机未安装或未登录 Tailscale：请点击上方下载/复制 winget 安装并登录 Tailscale，或先切换 Quick Tunnel 试用 1 分钟。',
    publicErrorTailscaleNotEnabled: '你的 Tailscale 账号尚未开启 Funnel 功能：请点击下方“去 Tailscale 后台一键启用 Funnel”按钮批准一次后再重试。',
    statusChecking: '检测中',
    statusOnline: '已在线',
    statusOffline: '未运行',
    statusNeedPerm: '待授权',
    statusOpenAiTunnelReady: '官方隧道已就绪',
    statusOpenAiTunnelUnverified: '官方隧道状态未确认',
    statusNeedKey: '待配置 Key',
    statusDegraded: '需修复',
    badgePending: '待确认',
    badgeDone: '已完成',
    badgeNeedConfig: '待配置',
    badgeHostedUnverified: '云端调用未验证',
    persistActive: '上次已确认',
    persistUnknown: '未确认',
    toolsUnit: '{0} 个工具',
    waitPolling: '命令已复制。运行后输入本机空目录的完整路径，留空取消。安装后本页会检查配对。',
    permissionMissingHint: '检测需要浏览器允许访问本机连接器（127.0.0.1:39140–39150）。授权访问不会自动配对。',
    permissionDenied: '需要先允许访问本机连接器地址（http://127.0.0.1:39140），请点击重试并选择“允许”。',
    enterKeyPrompt: '请先输入你的 OpenAI API Key（sk-admin-... 或 sk-proj-...）。',
    pairingSuccess: '此浏览器已与本机连接器配对。',
    repairing: '正在执行一键自检与修复…',
    configuring: '正在配置隧道客户端并检查 MCP 工具权限…',
    copiedTunnelId: '已复制 Tunnel ID。',
    conflictingTunnelId: 'Tunnel ID 不一致，请刷新状态。',
    copiedPrompt: '已复制交接提示词，尚未验证客户端连接。',
    statusPaused: '已暂停',
    scopeTitle: '授权范围与本机安全控制',
    scopeDesc: '严格以当前登录的 Windows 用户身份运行（无静默提权），可随时按类别关闭 Computer Use、急停暂停或立即撤销全部授权。',
    badgeScopeAuthorized: '完整访问',
    badgeScopeWorkspace: '工作区模式',
    badgeScopeReadOnly: '工作区 · 只读',
    badgeScopeReadWrite: '工作区 · 可读写',
    badgeScopePaused: '急停生效中',
    badgeScopeShell: 'PowerShell & 文件',
    badgeScopeSsh: 'SSH 跳板',
    badgeScopeCuOn: '桌面 Computer Use (已开启)',
    badgeScopeCuUnknown: '桌面 Computer Use (未确认)',
    cuUnknown: '权限未确认',
    badgeScopeCuOff: '桌面 Computer Use (已关闭)',
    badgeScopeHeal: '登录自启已注册',
    disableCuBtn: '关闭 Computer Use',
    enableCuBtn: '开启 Computer Use',
    pauseBtn: '急停暂停',
    resumeBtn: '恢复远程访问',
    revokeBtn: '撤销全部授权',
    cuDisabledMsg: '已关闭桌面 Computer Use 工具（保留 PowerShell / 文件 / SSH）。',
    cuEnabledMsg: '已开启桌面 Computer Use 工具。',
    pausedMsg: '已触发急停暂停：所有远程 MCP 调用均已被拦截。',
    resumedMsg: '已恢复远程 MCP 工具访问。',
    revokedMsg: '已撤销全部扩展与 OAuth 授权并触发急停暂停，如需使用请重新配对。',
    detectBridgeBtn: '检测本机 Bridge',
    existingBridgeDesc: '检测到本机连接器已在后台运行，但当前浏览器配置文件尚未配对。点击下方“打开本机控制台获取配对码”，在本地控制台生成 3 分钟一次性配对码后粘贴到此处即可直接接通：',
    manualPairPlaceholder: '粘贴本机控制台生成的配对码...',
    submitManualPairBtn: '验证并配对',
    openLocalUiLink: '打开本机控制台获取配对码 ↗',
    statusRunningNeedPair: '已运行 · 待配对',
    pairingUnknown: '配对状态未知',
    badgeRunningNeedPair: '已运行 · 待配对',
    detectOnlineToast: '已连接正在运行的本机连接器。',
    detectNeedPairToast: '检测到本机连接器正在运行，请生成或粘贴一次性配对码完成配对。',
    detectOfflineToast: '暂时无法连接 Bridge。已安装请先启动后重试；首次安装请点击“一键复制安装命令”。',
    manualPairEmptyErr: '请先输入或粘贴从本机控制台获取的配对码。',
    manualPairFailedErr: msg => `配对失败：${msg}（请确认配对码在 3 分钟有效期内）`,
    pausedActionBlocked: '当前处于急停暂停状态，请先在下方点击“恢复访问”。',
    diagTitle: '后台运行日志与诊断（Doctor · 多账号队列 · 审计）',
    diagSummaryLine: '展开后加载最新后台日志（离线状态仍可查看本页探针并导出诊断）；导出文件仅保留非敏感状态。',
    copyDiagSummaryBtn: '复制诊断摘要 (MD)',
    refreshDiagLogsBtn: '刷新日志',
    exportDiagLogsBtn: '导出非敏感诊断 JSON',
    diagFilterAll: '全部日志',
    diagFilterWarn: '仅告警与错误',
    diagFilterSystem: '安装与守护进程',
    diagSearchPlaceholder: '筛选事件代码或关键词...',
    diagDoctorTitle: '官方 CLI 体检（tunnel-client doctor --json）',
    diagFleetTitle: '多 Profile 平行守护状态',
    diagSystemTitle: '安装、Win+R 与守护进程日志（ac.log · install.log · daemon.log · 浏览器探针）',
    diagEventsTitle: '后台自愈与桥接事件（最近 150 条）',
    diagAuditTitle: 'MCP 工具调用审计',
    diagBadgeUnpaired: '离线 / 未配对',
    diagBadgeOk: '健康',
    diagNoDoctor: '尚未运行官方 Doctor 体检。',
    diagNoFleet: '未发现额外独立多账号 Profile。',
    diagNoSystemLogs: '暂无 install.log / daemon.log / Win+R 错误日志。如刚在全新 Windows 失败，请查看 %USERPROFILE%\\ac.log 或 %LOCALAPPDATA%\\AgentContinueBridge\\install.log。',
    diagNoEvents: '当前暂无匹配筛选条件的后台事件。',
    diagNoAudit: '当前暂无 MCP 工具审计记录。',
    diagNoRelay: '当前未启用公网 HTTPS 中转 / 备线。',
    diagRefreshedToast: '已刷新后台诊断日志。',
    diagCopiedSummaryToast: '已复制脱敏诊断摘要（可直接贴给 Dot 或 GitHub Issue）。',
    diagExportedToast: '已导出非敏感诊断 JSON 文件。',
    diagExportUnavailable: '暂无可导出的诊断数据。',
    diagExpectedPathsHint: 'Windows 本机日志位置：%USERPROFILE%\\ac.log · %LOCALAPPDATA%\\AgentContinueBridge\\{install.log, daemon.log, tray.log} · %TEMP%\\agent-continue-install.log',
    stepStatus: { pass: '通过', fixed: '已修复', action_needed: '待输入', warn: '注意', fail: '失败' },
  },
  en: {
    connectEyebrow: 'WINDOWS',
    layerMatrixTitle: 'Connection diagnostics',
    layerCodeL1: 'L1 · Browser',
    layerCodeL2: 'L2 · Device',
    layerCodeL3: 'L3 · Transport',
    layerCodeL4: 'L4 · Identity',
    layerCodeL5: 'L5 · Tools',
    layerCodeL6: 'L6 · Safety',
    runSelfTestBtn: 'Test Bridge',
    selfTestScope: 'Bridge check · Hosted client calls not tested',
    runningSelfTestToast: 'Testing Bridge…',
    selfTestBusyToast: 'Bridge check already in progress.',
    selfTestInvalidToast: 'No valid Bridge check result received.',
    selfTestPassedToast: 'Bridge passed. Hosted client calls not tested.',
    selfTestFailedToast: 'Bounded self-test found a failing layer; see receipt above.',
    themeToDark: 'Dark',
    themeToLight: 'Light',
    pageSubtitle: 'Connect this Windows PC and verify the workspace in your client.',
    langToggle: '简体中文',
    lblConnector: 'Connector',
    lblTunnel: 'Tunnel / Channel',
    lblTools: 'MCP Tools',
    lblPersist: 'Startup Setup',
    repairBtn: 'One-Click Repair',
    offlineTitle: 'Local connector is not running',
    offlineDesc: 'Ports 39140–39150 did not respond. Follow the recovery ladder below before reinstalling:',
    offlineL4Title: 'L4 Pairing Expired — Re-pair browser only (no reinstall)',
    offlineL4Desc: port => `Local bridge is still running on 127.0.0.1:${port} (/readyz 200), but this browser pairing token expired. Pair with a 3-minute code below instead of reinstalling.`,
    offlineL3Title: 'L3 Tunnel Down',
    profileReviewTitle: 'Official tunnel configuration changed',
    reviewProfileLink: 'Review in Local Bridge',
    clientReadLink: 'Verify client read',
    clientReadVersion: 'Client not verified. The running Bridge does not offer a read check. Check its version first.',
    clientReadWorkspace: 'Client not verified. Review one restricted workspace in the local Bridge.',
    clientReadPending: 'Client not verified. Waiting for a current Bridge and tunnel status.',
    profileReviewDesc: 'Review the target account and tunnel configuration in the local Bridge. Automatic reconnect is on hold.',
    offlineL3Desc: port => `The bridge at 127.0.0.1:${port} is paired, but the official tunnel is not ready. Check and repair setup without reinstalling.`,
    offlineStatusUnverifiedTitle: 'Bridge Status Unverified',
    offlineStatusUnverifiedDesc: 'The bridge is reachable, but its authenticated status is unavailable. Pairing was kept. Check again.',
    ladderStep1: '1. Launch installed bridge or inspect Windows Task Scheduler (AgentContinueBridge).',
    ladderStep2: '2. Re-scan ports 39140–39150 or open Diagnostic Logs below to inspect ac.log / daemon.log.',
    ladderStep3: '3. Final fallback only: copy the full Win+R reinstall command if the bridge was removed.',
    ladderRePairBtn: 'Open Local Console & Re-Pair',
    ladderHealTunnelBtn: 'Check and repair setup',
    ladderProbeBtn: 'Re-scan Ports 39140–39150',
    ladderOpenLogsBtn: 'Inspect Logs',
    repairCopyCmdBtn: 'Fallback: Full Reinstall Command',
    step1Title: 'Connect to the local Bridge',
    step1Desc: 'Already installed? Check for Bridge first.',
    preInstallConsentTitle: 'Before pairing or installing: authorized scope & execution summary',
    preInstallConsentItem1: '• Local Windows Bridge runs strictly as your current Windows user (zero silent elevation) within the workspace or full-access scope you approve, and checks GitHub Releases every 24h by default (opt out via AC_BRIDGE_AUTO_UPDATE=0).',
    preInstallConsentItem2: '• MCP tools advertise low-friction annotations so authorized automation runs unobstructed; sensitive credentials (.ssh, browser cookies, Bridge secrets), Kill Switch pause, and sign-in/OAuth/2FA/CAPTCHA/payment/other-account gates always remain protected.',
    connectUpdateTitle: ver => `Extension update available${ver ? ` (v${ver})` : ''}`,
    connectUpdateReloadTitle: ver => `Extension update ready to reload${ver ? ` (v${ver})` : ''}`,
    connectUpdateDescApply: 'Your unpacked extension folder is registered. Apply the SHA-256-verified release and reload in one step.',
    connectUpdateDescManual: 'Open the GitHub release to download the latest ZIP, or run windows-bridge-cli.mjs extension-dir --set <folder> to enable one-click updates.',
    connectUpdateDescStore: 'Installed via the browser web store. Your browser updates it automatically, or open the release page to view changes.',
    connectUpdateDescReload: 'Updated extension files are already staged in your unpacked directory. Click Reload Extension to activate.',
    connectUpdateApplyBtn: 'Apply & Reload',
    connectUpdateReloadBtn: 'Reload Extension',
    connectUpdateReleaseLink: 'Open Release',
    connectUpdateApplyingToast: 'Downloading, verifying, and applying extension update…',
    connectUpdateSendInProgress: 'A send is currently in progress. Wait for it to finish, then click Reload Extension.',
    connectUpdateFailedToast: err => `Extension update did not complete (${err}). Open Release to update manually.`,
    firstInstallTitle: 'First installation',
    firstInstallDesc: `Guided setup uses Bridge ${BRIDGE_RELEASE_LABEL} formal release. Choose an empty local test folder. The client can only read it.`,
    applyLimitsOnConnectLabel: 'Also apply unattended browser limits on connect (3,072 MB soft cap)',
    applyLimitsOnConnectHint: 'Sets a 3,072 MB soft memory cap per Chromium vendor (HKCU, shared across Stable/Beta/Dev/Canary), sets WindowOcclusionEnabled=0, excludes chatgpt.com, gemini.google.com, and claude.ai from sleeping/discarding, and updates Firefox user.js managed blocks (prefs.js needs restart). Chrome/Edge will show "Managed by your organization". Leaves HKLM and Process Lasso untouched (read-only warnings only). Supports 1-click rollback.',
    readLimitsLink: 'Browser limits',
    bpConnectTitle: 'Unattended browser limits (optional · Windows)',
    bpConnectDesc: 'Applies the unattended preset: 3,072 MB soft memory cap per Chromium vendor (HKCU, shared across Stable/Beta/Dev/Canary), WindowOcclusionEnabled=0, excludes chatgpt.com, gemini.google.com, and claude.ai from sleeping/discarding, and updates Firefox user.js managed blocks (prefs.js needs restart). Chrome/Edge will show "Managed by your organization". Leaves HKLM and Process Lasso untouched (read-only warnings only). Supports 1-click rollback.',
    bpConnectUnsupportedNote: 'Browser resource limits are supported on Windows only.',
    bpStatBrowsersLabel: 'Browsers',
    bpStatEdgeLabel: 'Edge Cap',
    bpStatChromeLabel: 'Chrome Cap',
    bpStatFirefoxLabel: 'Firefox Profiles',
    bpStatSnapshotsLabel: 'Snapshots',
    bpConnectPreviewBtn: 'Preview Limits',
    bpConnectApplyBtn: 'Confirm & Apply',
    bpConnectRollbackBtn: 'Rollback',
    bpConnectRetryBtn: 'Retry Status',
    bpConnectConfirmRollbackBtn: 'Confirm Rollback',
    bpConnectCancelRollbackBtn: 'Cancel',
    bpDiffColTarget: 'Target',
    bpDiffColKey: 'Setting',
    bpDiffColBefore: 'Current',
    bpDiffColAfter: 'Proposed',
    bpDiffColAction: 'Action',
    bpStateUnchecked: 'Unchecked',
    bpStateReady: 'Ready',
    bpStateActive: preset => `Applied: ${preset}`,
    bpStateWorking: 'Working...',
    bpStateUnsupported: 'Windows only',
    bpStateUnavailable: 'Unavailable',
    bpUnsetValue: 'Not set',
    bpEmptyValue: 'Empty',
    bpNoChanges: 'Current policy already matches the unattended preset; no changes needed.',
    bpPreviewLoading: 'Generating unattended limits preview...',
    bpPreviewReady: count => `Preview ready: ${count} change${count === 1 ? '' : 's'}. Review and click Confirm & Apply.`,
    bpApplying: 'Applying unattended browser limits...',
    bpAppliedOk: (preset, snapId) => snapId ? `Applied browser limits (preset: ${preset}, snapshot: ${snapId}). Restart Firefox to load prefs.js.` : `Applied browser limits (preset: ${preset}). Restart Firefox to load prefs.js.`,
    bpRollbackPreparing: 'Preparing rollback preview...',
    bpRollbackConfirmPrompt: (snapId, count) => `Ready to roll back snapshot ${snapId} (${count} item${count === 1 ? '' : 's'}). Click Confirm Rollback again to proceed, or Cancel.`,
    bpRollingBack: 'Rolling back browser limits...',
    bpRolledBackOk: snapId => snapId ? `Rolled back snapshot ${snapId}. Restart Firefox to reload prefs.js.` : 'Rolled back browser limits. Restart Firefox to reload prefs.js.',
    bpUnavailableOldBridge: 'This running Bridge version does not expose browser policy controls yet.',
    bpStatusLoaded: (browsers, snaps) => `Loaded status (${browsers} browser${browsers === 1 ? '' : 's'}, ${snaps} snapshot${snaps === 1 ? '' : 's'}).`,
    bpStatusLoading: 'Loading browser limits status...',
    bpConflictHeading: 'Detected third-party optimizer conflicts (read-only warning, never modified):',
    bpConflictSmartTrim: 'Process Lasso SmartTrim is configured aggressively (may cause pagefile/SSD thrashing).',
    bpConflictForegroundBoost: 'Process Lasso foreground boost is set to RealTime (0x100), which can stall background tabs.',
    bpConflictDualOptimizer: 'Energy Star X and Process Lasso / ProcessGovernor appear to be running together (dual-optimizer conflict).',
    bpConflictEfficiencyMode: 'Efficiency Mode setting detected alongside Energy Star X.',
    bpWarningHklmShadow: (vendor, name) => `HKLM policy shadows HKCU (read-only warning): ${vendor} · ${name}`,
    bpAutoConnectApplied: snapId => snapId ? `OpenAI tunnel connected and unattended browser limits applied (snapshot: ${snapId}). Restart Firefox to load prefs.js.` : 'OpenAI tunnel connected and unattended browser limits applied. Restart Firefox to load prefs.js.',
    bpAutoConnectNoChanges: 'OpenAI tunnel connected; unattended browser limits are already active.',
    bpAutoConnectUnsupported: 'OpenAI tunnel connected; Windows browser limits are unsupported on this platform and were skipped.',
    bpAutoConnectSkipped: reason => `OpenAI tunnel connected, but browser limits were not applied: ${reason}`,
    bpAutoConnectPartial: snapId => `OpenAI tunnel connected, but browser limits partially failed; snapshot ${snapId} was kept for rollback.`,
    bpErrPaused: 'Bridge is paused. Resume access before applying browser limits (rollback remains available while paused).',
    bpErrPlanInvalid: 'Preview token expired or invalid. Click Preview Limits again.',
    bpErrScopeMismatch: 'Preview token does not match this extension origin. Click Preview Limits again.',
    bpErrRePair: 'Connector needs to be re-paired.',
    bpErrWindowsOnly: 'Browser resource limits are supported on Windows only.',
    bpErrPlanStale: 'Policy state changed after preview. Click Preview Limits again.',
    bpErrInProgress: 'Another browser policy operation is already in progress. Try again shortly.',
    bpErrInvalidPreset: 'Invalid browser policy preset.',
    bpErrInvalidLimit: 'Memory cap override must be an integer between 1024 and 32768 MB.',
    bpErrMarkerInvalid: 'Firefox user.js managed block markers look invalid; write safely aborted.',
    bpErrSymlinkBlocked: 'Firefox user.js symlink or unsafe file detected; write safely aborted.',
    bpErrListInvalid: 'Existing browser policy list entry is invalid; write safely aborted.',
    bpErrSnapshotMissing: 'No valid backup snapshot found for rollback.',
    bpErrConfirmRequired: 'Explicit confirmation is required.',
    bpErrPartialFailure: snapId => `Partial failure; backup snapshot (${snapId}) was kept for rollback.`,
    bpErrGenericCode: code => `Operation failed (${code}).`,
    bpErrGeneric: 'Browser limits operation did not complete. Try again later.',
    bpErrNetwork: 'Could not reach the local Bridge or the request timed out.',
    bpErrMissingPlanToken: 'No valid preview token received. Click Preview Limits again.',
    copyInstallBtn: 'Copy Install Command',
    cmdFallbackLink: 'Download .cmd Installer',
    cmdDownloadRequested: 'Download requested. Check your browser for the result.',
    cmdDownloadFailed: 'Download could not start. Please try again.',
    copyFailed: 'Copy failed. Check clipboard access and try again.',
    versionUnknown: 'Version unknown',
    clientUnverified: 'Client call unverified',
    zipFallbackLink: `Manual ZIP ${BRIDGE_RELEASE_LABEL} formal release (configure access separately)`,
    kbd1Label: 'Open Run box',
    kbd2Label: 'Paste command',
    kbd3Label: 'Confirm empty folder',
    step2Title: 'Choose & activate your AI channel',
    openaiSetupTitle: 'OpenAI tunnel settings',
    step2Desc: 'Select ChatGPT / Your Dot, Gemini / Claude, or local CLI / IDE. Available tools depend on local permissions.',
    chanOpenaiBtn: 'ChatGPT / Your Dot [Native OpenAI Tunnel · Zero CF]',
    chanRelayBtn: 'Multi-Account ChatGPT / Gemini / Claude [Tailscale Zero-CF · Workers · Quick]',
    chanCliBtn: 'Local CLI / IDE [Loopback HTTP · Zero Tunnel]',
    step2RelayDesc: 'Connect multiple ChatGPT Plus/Business accounts, Google Gemini, or Claude via Tailscale Funnel (Zero Cloudflare, Zero API key, permanent *.ts.net), 1-Click Cloudflare Workers Relay, or 1-Min Quick Tunnel.',
    jumpToPublicRelayBtn: 'Configure Zero-CF / HTTPS OAuth Below ↓',
    step2CliDesc: 'Local CLI & IDEs (Claude Code, Cursor, VS Code, OpenCode) connect directly over local loopback HTTP with Bearer auth — no OpenAI key or public tunnel required.',
    jumpToCustomMcpBtn: 'Copy Loopback CLI / IDE Config Below ↓',
    workerDeployGuideLink: '1-Click Deploy to Cloudflare ↗',
    workerRepoLink: 'Docs ↗',
    chatgptZeroKeyTipText: 'No sk-admin-... key or binding multiple Plus/Business accounts? Skip API keys and switch to Zero-Key HTTPS OAuth (Tailscale Funnel needs zero Cloudflare account).',
    switchToPublicOauthBtn: 'Switch to Zero-Key HTTPS OAuth →',
    lblTailscaleSetup: 'Tailscale Funnel (Zero Cloudflare · Zero API Key)',
    tailscaleDetectedYes: 'Tailscale detected on this PC',
    tailscaleDetectedNo: 'Not installed yet',
    tailscaleGuideDesc: 'Install Tailscale for Windows, sign in once, then click Enable Public HTTPS MCP for a permanent https://<pc>.ts.net/mcp URL for ChatGPT (Server URL + OAuth), Gemini, and Claude.',
    tailscaleDownloadLink: 'Download Tailscale →',
    copyTailscaleWingetBtn: 'Copy winget install',
    wingetCopiedToast: 'Copied: winget install Tailscale.Tailscale',
    tailscaleEnableLink: 'Open Tailscale Admin to Enable Funnel →',
    generateWorkerSecretBtn: 'Generate 32-char Secret',
    workerSecretGeneratedToast: 'Generated 32-char RELAY_SECRET in memory (never written to extension storage).',
    verifyPublicDiscoveryBtn: 'Verify Public HTTPS & OAuth Discovery',
    verifyingDiscoveryMsg: 'Checking /readyz and OAuth 2.1 discovery endpoints...',
    discoveryReadyMsg: (ms) => `Public HTTPS & OAuth 2.1 discovery verified (${ms} ms).`,
    discoveryIdentityUnverifiedMsg: 'The probed public address was not confirmed.',
    discoveryFailedMsg: (err) => `Public discovery check failed: ${err}`,
    oauthSummaryNone: 'L4 OAuth Connected: None yet',
    oauthSummaryValue: (cnt, names, toks) => `L4 OAuth Connected: ${cnt} client${cnt === 1 ? '' : 's'}${names ? ` (${names})` : ''} · Active tokens: ${toks}`,
    copyGeminiPinBtn: 'Copy Operator PIN',
    copyClaudePinBtn: 'Copy Operator PIN',
    copyGeminiPromptBtn: 'Copy Verification & Maintenance Prompt',
    copyClaudePromptBtn: 'Copy Verification & Maintenance Prompt',
    copyClaudeCliCmdBtn: 'Copy claude mcp add --transport http',
    copyIdeJsonPresetBtn: 'Copy Cursor / VS Code JSON',
    copiedClaudeCliToast: 'Copied Claude Code HTTP MCP command.',
    statusNeedRelay: 'Relay Off',
    statusChannelReady: 'Channel Ready',
    badgeChannelReady: 'Ready',
    channelUnknown: 'Channel unverified',
    lblApiKey: 'OpenAI API Key',
    adminKeyLink: 'Get Admin Key ↗',
    apiKeyPlaceholder: 'sk-admin-... or sk-proj-...',
    configureBtn: 'One-Click Setup & Connect',
    apiKeyHint: 'An Admin Key (sk-admin-...) auto-creates your tunnel; a regular Project Key also needs an existing Tunnel ID. Your key is never saved in extension storage.',
    lblTunnelId: 'OpenAI Tunnel ID',
    tunnelsLink: 'Open OpenAI Tunnels ↗',
    tunnelIdHint: 'Enter an existing Tunnel ID, then click "One-Click Setup & Connect" again.',
    profileAliasSummary: 'Multi-account Tunnel Profile (optional · default private-research)',
    lblProfileAlias: 'Profile Alias',
    profileAliasPlaceholder: 'private-research / dot-2 ... dot-9',
    profileAliasHint: 'Leave blank to use private-research, or enter a distinct alias (letters, digits, - or _) to supervise another independent ChatGPT / Dot tunnel in parallel.',
    invalidProfileAliasErr: 'Invalid profile alias: start with a letter or digit, max 49 chars (letters, digits, - or _).',
    step3Title: 'Connect AI assistants & authorize',
    step3Desc: 'A ready channel does not confirm client access. Verify each client separately.',
    accentSwatchesAria: 'Color accent',
    statusBarAria: 'Live status bar',
    diagFilterGroupAria: 'Log filter',
    tabChatgptTitle: 'ChatGPT / Dot',
    tabChatgptDesc: 'Connect to Windows via OpenAI Tunnel',
    tabChatgptCmd: 'OPENAI TUNNEL',
    tabGeminiTitle: 'Google Gemini',
    tabGeminiDesc: 'OAuth 2.1 DCR · Custom Connectors setup',
    tabGeminiCmd: 'HTTPS MCP · PKCE',
    tabClaudeTitle: 'Anthropic Claude',
    tabClaudeDesc: 'Remote custom connector · PKCE auth callback',
    tabClaudeCmd: 'CLAUDE CONNECTOR',
    tabCustomMcpTitle: 'DeepSeek · Kimi · GLM · MiniMax',
    tabCustomMcpDesc: 'Local loopback MCP & Bearer JSON snippet',
    tabCustomMcpCmd: 'LOCAL HTTP MCP',
    lblCurrentTunnel: 'Tunnel ID:',
    copyTunnelIdBtn: 'Copy',
    chk1: 'Check <strong>Plugins → Manage</strong> in the target workspace for your custom name. If this device is already set up, skip to verification.',
    chk2: 'First setup: <strong>Add → Add custom MCP server → Tunnel</strong>.',
    chk3: 'Enter a name (e.g. AgentContinue Work PC) and paste the <strong>Tunnel ID</strong> above. Configure authentication and review access before choosing <strong>Create as a plugin</strong>.',
    chk4: 'Run one read-only test in each client. Compare the tool result with the local record.',
    chk5: 'To minimize repetitive tool prompts: open ChatGPT <strong>Settings → Plugins / Connectors → Permissions → Allow all actions</strong> (both global preference and this connector\'s entry; Plus/Pro accounts can toggle directly, while Business/Enterprise/Edu workspaces may require admin policy).',
    openChatGptBtn: 'Open ChatGPT Plugins',
    copyDotPromptBtn: 'Copy Handoff Prompt for Dot / ChatGPT',
    lblPublicStatus: 'Public HTTPS MCP Status',
    lblPublicMcpUrl: 'Public MCP URL:',
    copyPublicMcpUrlBtn: 'Copy URL',
    publicProviderLabel: 'Public HTTPS provider (off by default; loopback + OpenAI tunnel only)',
    optCloudflareQuick: 'Cloudflare Quick Tunnel (Zero-Account 1-Min Trial · Ephemeral)',
    optCloudflareWorker: 'Cloudflare Workers Relay (1-Click Deploy · Free Permanent workers.dev)',
    optCloudflareNamed: 'Cloudflare Named Tunnel (Fixed custom hostname + Token)',
    optTailscaleFunnel: 'Tailscale Funnel (Zero Cloudflare · Fixed *.ts.net · Recommended)',
    publicEphemeralWarn: 'Heads up: Quick Tunnel URLs change on every restart, so you must re-add the connector after a reboot. Choose Tailscale Funnel (Zero Cloudflare) or Cloudflare Workers Relay for a permanent URL.',
    lblPublicWorkerUrl: 'Cloudflare Worker Permanent URL',
    publicWorkerUrlPlaceholder: 'https://agent-continue-relay.subdomain.workers.dev',
    lblPublicWorkerSecret: 'Worker RELAY_SECRET (saved locally with ACL, never saved in extension)',
    publicWorkerSecretPlaceholder: '32+ char RELAY_SECRET (blank to keep saved)',
    lblPublicHostname: 'Fixed Hostname',
    publicHostnamePlaceholder: 'mcp.yourdomain.com',
    lblPublicToken: 'Cloudflare Tunnel Token (forwarded to local bridge only, never saved in extension)',
    enablePublicEndpointBtn: 'Enable Public HTTPS MCP',
    restartPublicEndpointBtn: 'Restart / Apply Provider',
    disablePublicEndpointBtn: 'Disable Public Endpoint',
    backupProviderLabel: 'Standby / Auto-Failover Backup Tunnel (zero-quota resilience)',
    optBackupNone: 'None (Primary only)',
    optBackupQuick: 'Auto-Failover: Cloudflare Quick Tunnel (engages on HTTP 429 / drops)',
    optBackupTailscale: 'Dual-Active Permanent: Tailscale Funnel (zero Cloudflare quota)',
    optBackupNamed: 'Dual-Active Permanent: Cloudflare Named Tunnel (zero Workers quota)',
    lblBackupHostname: 'Backup Hostname',
    backupHostnamePlaceholder: 'backup-mcp.yourdomain.com',
    lblBackupToken: 'Backup Tunnel Token (forwarded locally only, never saved in extension)',
    lblBackupStatus: 'Backup Status:',
    copyBackupMcpUrlBtn: 'Copy Backup URL',
    backupStateStandby: 'Standby Ready',
    backupStateStarting: 'Failover Starting...',
    backupStateRunning: 'Online (Dual-Active)',
    backupStateFailoverActive: 'Failover Active',
    backupStateError: 'Backup Error',
    backupStateStopped: 'Disabled',
    copiedBackupUrl: 'Backup MCP URL copied.',
    publicStateStopped: 'Stopped',
    publicStateStarting: 'Starting...',
    publicStateRunning: 'Online',
    publicStateError: 'Error',
    publicStableOn: 'Permanent HTTPS URL',
    publicStableOff: 'Ephemeral URL (changes on restart)',
    geminiChecklistTitle: 'Google Gemini Setup (Connectors → + Custom → Connect to an MCP server)',
    gemChk1: 'Enable Public HTTPS MCP above, wait for <code>https://.../mcp</code>, and click <strong>Copy URL</strong>.',
    gemChk2: 'Open Gemini → <strong>Connectors → + Custom → Connect to an MCP server</strong>, and paste into <strong>MCP Server URL</strong>.',
    gemChk3: 'Leave <strong>Additional settings</strong> (Client ID / Client secret) blank and click <strong>Next</strong> (automatic OAuth 2.1 DCR + PKCE).',
    gemChk4: 'Enter the <strong>Operator PIN</strong> revealed below in the consent popup to finish connecting.',
    gemChk5: '<strong>Approval behavior (unlike OpenAI Allow all actions):</strong> Consumer Gemini Web shows <strong>Don\'t allow</strong> / <strong>Allow once</strong> / <strong>Always allow</strong>, and <em>Always allow</em> has a documented persistence issue where approvals often revert across reloads or new chats. <strong>Gemini Enterprise / Cloud Console</strong> respects <code>annotations.readOnlyHint: true</code> for read-only tools and requires admin opt-in for write actions; <strong>Gemini CLI</strong> uses local TOML policy rules (<code>~/.gemini/policies/</code>).',
    openGeminiBtn: 'Open Google Gemini ↗',
    claudeChecklistTitle: 'Anthropic Claude Setup (Settings → Connectors → Add custom connector)',
    cldChk1: 'Enable Public HTTPS MCP above and copy the generated <code>https://.../mcp</code> URL.',
    cldChk2: 'Open Claude → <strong>Settings → Connectors → Add custom connector</strong> and paste <strong>MCP Server URL</strong> (<code>https://claude.ai/api/mcp/auth_callback</code> is pre-allowlisted).',
    cldChk3: 'Click Connect to complete OAuth 2.1 DCR + PKCE (no manual Client Secret needed).',
    cldChk4: 'Enter your <strong>Operator PIN</strong> in the local consent prompt to authorize.',
    openClaudeBtn: 'Open Claude Connector Settings ↗',
    lblOptionalSitePerm: 'Extension scheduler site access:',
    optSiteGranted: 'Site access granted',
    optSiteMissing: 'Not authorized',
    enableGeminiSiteBtn: 'Authorize Gemini for Extension',
    enableClaudeSiteBtn: 'Authorize Claude for Extension',
    optSiteGrantedGeminiToast: 'Granted extension access for Google Gemini. Bind open conversations in the main console.',
    optSiteGrantedClaudeToast: 'Granted extension access for Claude. Bind open conversations in the main console.',
    optSiteDeniedToast: 'Site access was not granted; MCP connector setup remains available.',
    optSiteUnavailable: 'Host permission requests are unavailable in this browser context.',
    customMcpHonestTitle: 'DeepSeek · Kimi · GLM (Z.ai) · MiniMax (CLI / API / Agent Hosts)',
    customMcpHonestDesc: 'Honest note: Consumer web chats for DeepSeek, Kimi, GLM, and MiniMax do not uniformly offer custom remote MCP dialogs. Connect their official CLIs, APIs, or compatible MCP agent hosts (Claude Code, OpenCode, Cursor, Cherry Studio, etc.) using the Streamable HTTP URL below.',
    lblLocalMcpUrl: 'Local loopback URL (same-PC CLI/agent, no public tunnel needed):',
    copyLocalMcpUrlBtn: 'Copy',
    secretsTitle: 'Operator Credentials (Memory-Only, Never Saved in Extension)',
    secretsHint: 'Use the Operator PIN in Gemini/Claude OAuth prompts, or copy the Bearer mcpServers JSON snippet for CLI/agent hosts.',
    revealSecretsBtn: 'Reveal PIN / Bearer JSON',
    hideSecretsBtn: 'Hide & Clear',
    lblOperatorPin: 'Operator PIN:',
    copyOperatorPinBtn: 'Copy PIN',
    lblBearerSnippet: 'Standard mcpServers JSON Snippet (Bearer Auth):',
    copyBearerSnippetBtn: 'Copy JSON',
    publicEnabledMsg: 'Public HTTPS MCP ready: {0}',
    publicStartingMsg: 'Starting public HTTPS MCP endpoint...',
    publicDisabledMsg: 'Public HTTPS endpoint disabled (loopback & OpenAI tunnel unaffected).',
    copiedPublicUrl: 'Public MCP URL copied.',
    copiedLocalUrl: 'Local MCP URL copied.',
    copiedPin: 'Operator PIN copied.',
    copiedSnippet: 'Bearer mcpServers JSON snippet copied.',
    badgeScopePublicOn: 'Public Endpoint On',
    badgeScopePublicOff: 'Public Endpoint Off',
    publicErrorNamedHostname: 'Enter a valid hostname such as mcp.yourdomain.com.',
    publicErrorNamedToken: 'Enter your Cloudflare Tunnel Token (never stored in extension storage).',
    publicErrorWorkerUrl: 'Enter a valid https:// Cloudflare Worker URL such as https://agent-continue-relay.subdomain.workers.dev.',
    publicErrorWorkerSecret: 'Enter a Worker RELAY_SECRET of at least 32 characters (matching your Cloudflare Secret).',
    publicErrorWorkerAuth: 'Worker rejected RELAY_SECRET (HTTP 401). Double-check the secret configured on Cloudflare.',
    publicErrorWorkerQuota: 'Cloudflare Workers hit a quota/rate limit (HTTP 429). Auto-failover or an independent zero-quota backup is recommended.',
    publicErrorBackupSame: 'Backup tunnel must use a different provider than the primary tunnel.',
    publicErrorTailscale: 'Tailscale is not installed or signed in. Install & sign in to Tailscale above (zero Cloudflare), or test 1 minute with Quick Tunnel.',
    publicErrorTailscaleNotEnabled: 'Tailscale Funnel is not enabled on your tailnet yet. Click "Open Tailscale Admin to Enable Funnel" below, approve once, and retry.',
    statusChecking: 'Checking',
    statusOnline: 'Online',
    statusOffline: 'Not running',
    statusNeedPerm: 'Grant Access',
    statusOpenAiTunnelReady: 'Official tunnel ready',
    statusOpenAiTunnelUnverified: 'Official tunnel unverified',
    statusNeedKey: 'Needs Key',
    statusDegraded: 'Needs repair',
    badgePending: 'Pending',
    badgeDone: 'Connected',
    badgeNeedConfig: 'Pending',
    badgeHostedUnverified: 'Hosted call unverified',
    persistActive: 'Last checked: OK',
    persistUnknown: 'Not verified',
    toolsUnit: '{0} tools',
    waitPolling: 'Command copied. Enter the full path to an empty local folder when prompted, or leave it blank to cancel. Pairing is checked here.',
    permissionMissingHint: 'Detection needs browser access to the local connector (127.0.0.1:39140–39150). Permission alone does not pair this browser.',
    permissionDenied: 'Permission to access http://127.0.0.1:39140 is required. Click the button again and allow access.',
    enterKeyPrompt: 'Enter your OpenAI API Key first (sk-admin-... or sk-proj-...).',
    pairingSuccess: 'This browser is paired with the local connector.',
    repairing: 'Running one-click self-check and repair...',
    configuring: 'Configuring the tunnel client and checking MCP permissions...',
    copiedTunnelId: 'Tunnel ID copied.',
    conflictingTunnelId: 'Tunnel IDs differ. Refresh status.',
    copiedPrompt: 'Handoff prompt copied. Client access is not yet verified.',
    statusPaused: 'Paused',
    scopeTitle: 'Authorized Scope & Local Safety Controls',
    scopeDesc: 'Runs strictly as the current logged-in Windows user (zero silent privilege elevation). Toggle Computer Use, engage Kill Switch pause, or revoke all access anytime.',
    badgeScopeAuthorized: 'Full access',
    badgeScopeWorkspace: 'Workspace mode',
    badgeScopeReadOnly: 'Workspace · Read only',
    badgeScopeReadWrite: 'Workspace · Read and write',
    badgeScopePaused: 'Kill Switch Active',
    badgeScopeShell: 'PowerShell & Files',
    badgeScopeSsh: 'SSH Jump Host',
    badgeScopeCuOn: 'Desktop Computer Use (On)',
    badgeScopeCuUnknown: 'Desktop Computer Use (Unverified)',
    cuUnknown: 'Scope unverified',
    badgeScopeCuOff: 'Desktop Computer Use (Off)',
    badgeScopeHeal: 'Logon startup registered',
    disableCuBtn: 'Disable Computer Use',
    enableCuBtn: 'Enable Computer Use',
    pauseBtn: 'Pause (Kill Switch)',
    resumeBtn: 'Resume Access',
    revokeBtn: 'Revoke All Access',
    cuDisabledMsg: 'Desktop Computer Use tools disabled (PowerShell, files & SSH stay active).',
    cuEnabledMsg: 'Desktop Computer Use tools enabled.',
    pausedMsg: 'Kill Switch active: all remote MCP tool calls are blocked.',
    resumedMsg: 'Remote MCP tool access resumed.',
    revokedMsg: 'Revoked extension & OAuth tokens and engaged Kill Switch. Re-pair to reconnect.',
    detectBridgeBtn: 'Check for Bridge',
    existingBridgeDesc: 'The local connector daemon is already running on this PC, but this browser profile is not paired yet. Open the local console to generate a 3-minute one-time pair code and paste it below:',
    manualPairPlaceholder: 'Paste one-time pair code from local console...',
    submitManualPairBtn: 'Verify & Pair',
    openLocalUiLink: 'Open Local Console for Pair Code ↗',
    statusRunningNeedPair: 'Running · Needs Pair',
    pairingUnknown: 'Pairing status unknown',
    badgeRunningNeedPair: 'Running · Pair',
    detectOnlineToast: 'Connected to the running local connector.',
    detectNeedPairToast: 'Local connector is running; generate or paste a one-time pair code to link this browser.',
    detectOfflineToast: 'Bridge is unreachable. If installed, start it and check again. For a first install, choose Copy Install Command.',
    manualPairEmptyErr: 'Paste the one-time pair code generated in your local console first.',
    manualPairFailedErr: msg => `Pairing failed: ${msg} (ensure the 3-minute code is valid).`,
    pausedActionBlocked: 'Kill Switch is active. Click Resume Access below first.',
    diagTitle: 'Background Logs & Diagnostics (Doctor · Multi-Profile Fleet · Audit)',
    diagSummaryLine: 'Loads live daemon telemetry on open (browser probe timeline & JSON export also work offline); sanitized with zero secrets.',
    copyDiagSummaryBtn: 'Copy Diagnostics (MD)',
    refreshDiagLogsBtn: 'Refresh Logs',
    exportDiagLogsBtn: 'Export Sanitized JSON',
    diagFilterAll: 'All Logs',
    diagFilterWarn: 'Warn & Error',
    diagFilterSystem: 'Install & Daemon',
    diagSearchPlaceholder: 'Filter event code or keyword...',
    diagDoctorTitle: 'Official CLI Check (tunnel-client doctor --json)',
    diagFleetTitle: 'Multi-Profile Parallel Fleet Status',
    diagSystemTitle: 'Install, Win+R & Daemon Logs (ac.log · install.log · daemon.log · Browser Probes)',
    diagEventsTitle: 'Background Auto-Heal & Bridge Events (latest 150)',
    diagAuditTitle: 'MCP Tool Call Audit',
    diagBadgeUnpaired: 'Offline / Unpaired',
    diagBadgeOk: 'Healthy',
    diagNoDoctor: 'Official doctor has not run yet.',
    diagNoFleet: 'No secondary standalone profiles discovered.',
    diagNoSystemLogs: 'No install.log / daemon.log / ac.log lines yet. If Win+R failed on a fresh PC, inspect %USERPROFILE%\\ac.log or %LOCALAPPDATA%\\AgentContinueBridge\\install.log.',
    diagNoEvents: 'No connector or auto-heal events match the active filter.',
    diagNoAudit: 'No MCP tool audit entries yet.',
    diagNoRelay: 'Public HTTPS relay / backup is disabled.',
    diagRefreshedToast: 'Refreshed background diagnostic logs.',
    diagCopiedSummaryToast: 'Copied sanitized diagnostic Markdown summary.',
    diagExportedToast: 'Exported sanitized diagnostics JSON.',
    diagExportUnavailable: 'No diagnostic telemetry available to export.',
    diagExpectedPathsHint: 'Windows log files: %USERPROFILE%\\ac.log · %LOCALAPPDATA%\\AgentContinueBridge\\{install.log, daemon.log, tray.log} · %TEMP%\\agent-continue-install.log',
    stepStatus: { pass: 'PASS', fixed: 'FIXED', action_needed: 'INPUT', warn: 'WARN', fail: 'FAIL' },
  },
};

const DEFAULT_DOT_PROMPT_ZH = [
  '请立即检查并维持这台 Windows 电脑上的 Agent Continue Windows Bridge（18 个核心工具 + 8 个可切换 Computer Use = 共 26 个工具）：',
  '1. 先调用 `windows_status` 确认主机名、当前登录 Windows 用户名及 PowerShell 可用状态。',
  '2. 调用 `windows_powershell`（多步命令优先使用 `batch` 数组减少往返）执行 `$PSVersionTable.PSVersion; Get-Location` 与 `Get-Command ssh`，验证 PowerShell 全权限执行与 OpenSSH 跳板能力（后续可使用 `ssh_exec` / `research_ssh` 连接远程 Linux 服务器）。',
  '3. 当操作者启用桌面 Computer Use 时，仅在当前登录桌面中按需调用 `desktop_list_windows`、`desktop_screenshot`、`desktop_ui_tree`、`desktop_browser_open` 完成可视化协同；优先使用 `deliveryMode: "background"` 与 `elementToken` 避免抢占前台焦点。',
  '4. 若遇连接、409 初始化门控或 OAuth 异常：运行非破坏性 `tunnel-client doctor --json` 或检查公网 OAuth `.well-known` 发现端点，核对 `mcp.stdio_send_initialized_notification: true` 与单客户端归属；严禁覆盖现有 profile、更改现有 VPN / SSH 跳板路由或绕过急停开关，且定时任务维护须严格限制在用户明确授权范围内（更新后请在 ChatGPT Plugins / Connectors 点击 Refresh）。',
  '5. 在报告结果前，逐项简明汇报实际观测到的 18 核心 + 8 Computer Use 工具与通道健康回执。',
].join('\n');

const DEFAULT_DOT_PROMPT = [
  'Please verify and maintain our Agent Continue Windows Bridge MCP connection right now (18 core + 8 toggleable Computer Use = 26 tools):',
  '1. Call `windows_status` to confirm hostname, current Windows username, and PowerShell readiness.',
  '2. Call `windows_powershell` (prefer `batch` for multi-step commands) with `$PSVersionTable.PSVersion; Get-Location` and `Get-Command ssh` to confirm shell execution and OpenSSH jump-host access (`ssh_exec` / `research_ssh`).',
  '3. When Computer Use is enabled by the operator, verify desktop automation (`desktop_list_windows`, `desktop_screenshot`, `desktop_ui_tree`, `desktop_browser_open`) strictly inside the active signed-in session; prefer `deliveryMode: "background"` with `elementToken` to avoid unnecessary focus steals.',
  '4. If any call hits a transport, 409 init-gate, or OAuth error: run non-destructive `tunnel-client doctor --json` or verify `.well-known` discovery, confirm `mcp.stdio_send_initialized_notification: true` and single client ownership; never overwrite profiles, alter active VPN / SSH jump-host routes, bypass the Kill Switch, or schedule tasks outside explicit user-approved scope (click Refresh in ChatGPT Plugins / Connectors after updates).',
  '5. Before claiming success, report observed core + Computer Use tool health and channel receipts concisely.',
].join('\n');

// A count is only a compatibility hint for older Bridges. A versioned grant and
// the actual workspace tool names must agree, regardless of diagnostic tools.
function workspaceToolMode(status) {
  const sec = status?.security;
  const roots = sec?.workspaceRoots;
  const caps = status?.capabilities;
  if (sec?.fullAccess !== false || !Array.isArray(roots) || !roots.length ||
      roots.some(root => typeof root !== 'string' || !root.trim()) || isBridgePaused(status)) return null;
  const count = currentToolCount(status);
  const access = status.workspaceAccess;
  if (access === undefined && sec.workspaceReadOnly === undefined && caps?.workspaceTools === undefined) {
    return count === 2 ? 'legacy' : null;
  }
  if (access?.version !== 1 || access.rootCount !== roots.length || access.canRead !== true ||
      caps?.shellAndFiles === true || caps?.sshJumpHost === true || caps?.computerUse === true ||
      caps?.computerUseEnabled === true || status.layers?.L5_tools?.computerUseEnabled === true) return null;
  const readOnly = access.mode === 'read-only';
  if (readOnly ? (sec.workspaceReadOnly !== true || roots.length !== 1 ||
      (sec.protectSensitivePaths !== undefined && sec.protectSensitivePaths !== true)) :
      (access.mode !== 'read-write' || (sec.workspaceReadOnly !== undefined && sec.workspaceReadOnly !== false))) return null;
  if (access.canCreate !== !readOnly || access.canOverwrite !== !readOnly) return null;
  const tools = caps?.workspaceTools;
  const expected = readOnly ? ['read_file'] : ['read_file','write_file'];
  return Array.isArray(tools) && tools.length === expected.length && expected.every(name => tools.includes(name)) &&
    count >= tools.length ? access.mode : null;
}

export function scopeBadges(status) {
  const sec = status?.security;
  const full = sec?.fullAccess === true && !sec.workspaceRoots?.length && status.workspaceAccess === undefined && !sec.workspaceReadOnly;
  const mode = workspaceToolMode(status);
  const scoped = sec?.fullAccess === false && Array.isArray(sec.workspaceRoots) && sec.workspaceRoots.length > 0 &&
    status.workspaceAccess === undefined && sec.workspaceReadOnly === undefined;
  const paused = isBridgePaused(status) || status?.paused === true;
  return {
    label: paused ? 'badgeScopePaused' : full ? 'badgeScopeAuthorized' :
      mode === 'read-only' ? 'badgeScopeReadOnly' : mode === 'read-write' ? 'badgeScopeReadWrite' :
      scoped ? 'badgeScopeWorkspace' : 'cuUnknown',
    shell: !paused && full && status.capabilities?.shellAndFiles === true,
    ssh: !paused && full && status.capabilities?.sshJumpHost === true,
  };
}

export function currentToolCount(status) {
  if (isBridgePaused(status) || status?.paused) return 0;
  const counts = [status?.capabilities?.activeTools, status?.layers?.L5_tools?.activeToolCount]
    .filter(value => value !== undefined);
  const count = counts[0];
  if (!Number.isSafeInteger(count) || count < 0 || counts.some(value => value !== count)) return undefined;
  if (status?.security?.fullAccess === false || status?.security?.workspaceRoots?.length) {
    if (status.workspaceAccess?.version !== 1) return count <= 2 ? count : undefined;
    const {workspaceTools, httpDiagnosticTools = []} = status.capabilities || {};
    if (!Array.isArray(workspaceTools) || !Array.isArray(httpDiagnosticTools) ||
        httpDiagnosticTools.length > 1 || httpDiagnosticTools.some(name => name !== 'echo')) return undefined;
    if (count !== workspaceTools.length && count !== workspaceTools.length + httpDiagnosticTools.length) return undefined;
  }
  return count;
}

const READ_COPY = {
  'bridge-paused': {
    zh_CN: ['这台电脑已暂停连接', '保留现有配置，等待你在本机恢复。'],
    en: ['Connection paused', 'Your settings are unchanged. Resume from this computer when ready.'],
  },
  'check-pause': {
    zh_CN: ['核对隧道暂停状态', '当前无法确认是否允许恢复连接。'],
    en: ['Check the paused tunnel', 'The Bridge cannot confirm whether it should reconnect.'],
  },
  'review-profile': {
    zh_CN: ['先核对账户与隧道', '当前连接与保存的配置不一致。核对前保留原连接。'],
    en: ['Review the account and tunnel', 'The current connection does not match the saved profile. Your connection is unchanged.'],
  },
  'resolve-ambiguity': {
    zh_CN: ['确认当前隧道的归属', '暂时无法确认哪条隧道属于此连接。'],
    en: ['Confirm the active tunnel', 'The Bridge cannot identify which tunnel belongs to this connection.'],
  },
  'official-not-selected': {
    zh_CN: ['本机已连接', '还没有选择用于 ChatGPT 的官方隧道。'],
    en: ['This computer is connected', 'An official tunnel for ChatGPT has not been selected.'],
  },
  'refresh-observation': {
    zh_CN: ['等待新的连接记录', '暂时没有有效的检查结果，当前是否在线尚未确认。'],
    en: ['Refresh the connection status', 'No recent observation is available. The current connection is unknown.'],
  },
  'wait-for-poll': {
    zh_CN: ['等待隧道回应', '上一次轮询尚未恢复。现有连接已保留。'],
    en: ['Waiting for the tunnel', 'The latest poll is delayed. The existing connection is unchanged.'],
  },
  'check-tunnel': {
    zh_CN: ['检查官方隧道', '本机连接正常，官方隧道还未就绪。'],
    en: ['Check the official tunnel', 'The local Bridge is connected. The tunnel is not ready.'],
  },
  'review-upgrade': {
    zh_CN: ['核对本机安装版本', '运行中的 Bridge 需要与选中的安装包一致，并支持工作区核验。'],
    en: ['Check the installed version', 'The running and selected builds must match and support a workspace check.'],
  },
  'review-workspace': {
    zh_CN: ['核对工作目录', '只选一个受限目录。当前路径和权限应与开机时使用的设置一致。'],
    en: ['Review the workspace', 'Use one restricted folder with the same path and permissions at startup.'],
  },
  'context-changed': {
    zh_CN: ['配置已经变化', '上次检查已失效，需要重新确认当前状态。'],
    en: ['Settings changed', 'The previous check is no longer valid. Refresh the current status.'],
  },
  'not-ready': {
    zh_CN: ['本机状态待核对', '没有取得有效的本机检查结果。'],
    en: ['Local status unavailable', 'The Bridge did not return a valid check.'],
  },
  'verify-client-read': {
    zh_CN: ['验证客户端能否读到文件', '工作目录已核对。下一步在本机生成测试文件，核对 ChatGPT 或 Dot 返回的标记。'],
    en: ['Verify a client read', 'The workspace matches. Create a test file locally, then compare the marker returned by ChatGPT or Dot.'],
  },
};

function matchesLocalBridge(status, origin) {
  return status?.ok === true && Number.isInteger(status.port) &&
    normalizeBridgePort(status.port) === status.port && origin === originForPort(status.port);
}

// Only a fresh decision from the paired Bridge can offer a read check.
// Existing transport and scope evidence can veto it, never promote it.
function freshReadObservation(at, now) {
  return Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= 35000;
}

export function clientReadDecision(status, origin, now = Date.now()) {
  if (isBridgePaused(status)) return 'bridge-paused';
  if (!matchesLocalBridge(status,origin)) return 'not-ready';
  if (status.tunnelMode !== 'openai') return 'official-not-selected';
  const sec = status?.security;
  const health = status?.tunnelHealth;
  const p = status.clientReadPreflight;
  if ([health?.profileHold,status.profileHold].includes('profile_changed')) return 'review-profile';
  if (health?.paused || health?.profileHold || status.profileHold) return 'check-pause';
  if (p !== undefined) {
    if (p?.v !== 1) return 'not-ready';
    if (!freshReadObservation(p.observedAt,now)) return 'refresh-observation';
    if (p.code !== 'verify-client-read') return typeof p.code === 'string' && Object.hasOwn(READ_COPY,p.code) ? p.code : 'not-ready';
  }
  if (health?.ambiguous) return 'resolve-ambiguity';
  if (health?.pollOverdue || health?.pollRetrying) return 'wait-for-poll';
  if (!status.officialProfile?.valid && !health?.profile) return 'check-tunnel';
  if (!freshReadObservation(health?.checkedAt,now)) return 'refresh-observation';
  if (readOpenAiTunnelReadiness(status) !== true || health.ready !== true ||
      health.healthy !== true || health.reachable === false) return 'check-tunnel';
  if (status.officialProfile?.valid !== true || !status.officialProfile.tunnelId ||
      !health.profile || status.officialProfile.alias !== health.profile) return 'review-profile';
  if (!p || status.clientReadCheckSupported !== true) return 'review-upgrade';
  if (sec?.paused !== false || sec.fullAccess !== false || !Array.isArray(sec.workspaceRoots) ||
      sec.workspaceRoots.length !== 1 || !workspaceToolMode(status)) return 'review-workspace';
  return 'verify-client-read';
}

export function clientReadLink(status, origin) {
  return clientReadDecision(status,origin) === 'verify-client-read' ? origin + '/ui#client-read' : '';
}

// Pauses, profile holds and a disconnected tunnel already have dedicated actions.
export function clientReadNotice(status, origin, code = clientReadDecision(status,origin)) {
  if (status?.ok !== true || readOpenAiTunnelReadiness(status) !== true) return '';
  if (code === 'verify-client-read') return '';
  if (code === 'review-upgrade') return 'clientReadVersion';
  if (code === 'review-workspace') return 'clientReadWorkspace';
  return 'clientReadPending';
}

export function clientHandoff(status, lang) {
  const zh = lang === 'zh_CN';
  if (isBridgePaused(status) || officialHold(status) || status?.tunnelHealth?.paused || status?.tunnelHealth?.profileHold || status?.profileHold) {
    return zh ? '连接已暂停或配置待核对。不要调用工具或自动重连。' :
      'Connection paused or awaiting review. Do not call tools or reconnect.';
  }
  if (status?.security?.fullAccess !== true || status?.security?.workspaceRoots?.length) {
    return zh
      ? '仅使用 read_file 读取我明确指定的工作区测试文件一次。未指定时先问我文件路径，不要猜测。只返回测试标记和调用结果，不修改文件。工具不可用时停止并说明原因。'
      : 'Use read_file once on the workspace test file I explicitly name. Ask for its path if missing. Do not guess or modify files. Report only the test marker and call result. Stop if the tool is unavailable.';
  }
  return (zh ? status.dotPromptZh || status.dotPrompt : status.dotPrompt)
    || (zh ? DEFAULT_DOT_PROMPT_ZH : DEFAULT_DOT_PROMPT);
}

function initConnectPage() {
  const $ = id => document.getElementById(id);
  let lang = resolveConnectLocale(undefined, typeof navigator !== 'undefined' ? navigator.language : 'en');
  let uiTheme = 'light';
  let uiAccent = 'ikb';
  let activeBridgeOrigin = DEFAULT_BRIDGE_ORIGIN;
  let activeBridgePort = null;
  let extToken = '';
  let lastStatus = null;
  let lastHello = null;
  let lastLogsData = null;
  let probeLog = [];
  let diagFilterMode = 'all';
  let diagSearchQuery = '';
  let lastReachableState = null;
  let statusRevision = 0;
  let pollingRefresh = false;
  let diagPollTimer = null;
  let diagFlight = null;
  let pollTimer = null;
  let pageSuspended = false;
  let pollingRequested = false;
  let pairingInFlight = false;
  let busy = false;
  let activeAssistant = 'chatgpt';
  let activeStep2Channel = 'openai';
  let revealedSecrets = null;
  let recoveryLadder = { mode: null, port: null, origin: null };
  let lastPublicError = '';
  let lastTailscaleEnableUrl = '';
  let publicDiscoveryEndpoint = null;
  let userSelectedProvider = false;
  let userSelectedBackup = false;
  let extUpdateState = null;
  let extUpdateBusy = false;
  let bpConnectStatus = null;
  let bpConnectLastPlan = null;
  let bpConnectPlanToken = null;
  let bpPendingRollbackSnapshotId = null;
  let bpConnectBusy = false;
  let bpConnectUnavailable = false;
  let bpConnectMessageState = null;
  let bpStatusContextKey = '';
  let bpStatusBackoffKey = '';
  let bpStatusRetryAfter = 0;
  let bpStatusReqId = 0;
  let bpStatusInFlight = false;
  let bpLastPausedState = false;
  const EXT_RELEASE_URL_RE_CONNECT = /^https:\/\/github\.com\/Spartina-Technology\/agent-continue\/releases(?:\/tag\/v\d+\.\d+\.\d+|\/latest)?\/?$/i;

  function sanitizeConnectReleaseUrl(raw) {
    if (typeof raw !== 'string') return 'https://github.com/Spartina-Technology/agent-continue/releases/latest';
    const trimmed = raw.trim();
    return EXT_RELEASE_URL_RE_CONNECT.test(trimmed) ? trimmed : 'https://github.com/Spartina-Technology/agent-continue/releases/latest';
  }

  function renderConnectUpdateBanner() {
    const banner = $('connectUpdateBanner');
    if (!banner) return;
    const st = extUpdateState && typeof extUpdateState === 'object' ? extUpdateState : null;
    const storeManaged = Boolean(st?.storeManaged || (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.()?.update_url));
    const reloadRequired = Boolean(!storeManaged && st?.reloadRequired === true);
    const updateAvailable = Boolean(st?.updateAvailable === true);
    if (!st || (!reloadRequired && !updateAvailable)) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    const ver = reloadRequired ? (st.appliedVersion || st.latestVersion || '') : (st.latestVersion || '');
    if ($('connectUpdateReleaseLink')) {
      $('connectUpdateReleaseLink').href = sanitizeConnectReleaseUrl(st.releaseUrl);
      $('connectUpdateReleaseLink').textContent = t('connectUpdateReleaseLink');
    }
    if (reloadRequired) {
      if ($('connectUpdateTitle')) $('connectUpdateTitle').textContent = t('connectUpdateReloadTitle', ver);
      if ($('connectUpdateDesc')) $('connectUpdateDesc').textContent = t('connectUpdateDescReload');
      if ($('connectUpdateApplyBtn')) $('connectUpdateApplyBtn').hidden = true;
      if ($('connectUpdateReloadBtn')) {
        $('connectUpdateReloadBtn').hidden = false;
        $('connectUpdateReloadBtn').disabled = extUpdateBusy;
        $('connectUpdateReloadBtn').textContent = t('connectUpdateReloadBtn');
      }
    } else {
      if ($('connectUpdateTitle')) $('connectUpdateTitle').textContent = t('connectUpdateTitle', ver);
      if ($('connectUpdateDesc')) {
        $('connectUpdateDesc').textContent = storeManaged
          ? t('connectUpdateDescStore')
          : (st.canAutoApply ? t('connectUpdateDescApply') : t('connectUpdateDescManual'));
      }
      const showApply = Boolean(!storeManaged && st.canAutoApply === true);
      if ($('connectUpdateApplyBtn')) {
        $('connectUpdateApplyBtn').hidden = !showApply;
        $('connectUpdateApplyBtn').disabled = extUpdateBusy;
        $('connectUpdateApplyBtn').textContent = t('connectUpdateApplyBtn');
      }
      if ($('connectUpdateReloadBtn')) $('connectUpdateReloadBtn').hidden = true;
    }
  }
  const OPTIONAL_SITE_PATTERNS = {
    gemini: 'https://gemini.google.com/*',
    claude: 'https://claude.ai/*',
  };
  let optionalSitePerms = { gemini: false, claude: false };

  async function refreshOptionalSitePermissions() {
    if (typeof chrome === 'undefined' || typeof chrome.permissions?.contains !== 'function') return;
    let changed = false;
    for (const [kind, origin] of Object.entries(OPTIONAL_SITE_PATTERNS)) {
      let granted = false;
      try { granted = (await chrome.permissions.contains({ origins: [origin] })) === true; }
      catch { granted = false; }
      if (optionalSitePerms[kind] !== granted) {
        optionalSitePerms[kind] = granted;
        changed = true;
      }
    }
    if (changed) renderState();
  }

  const t = (key, ...args) => {
    const table = I18N[lang] || I18N.en;
    let val = table[key] ?? I18N.en[key] ?? key;
    if (typeof val === 'function' && args.length) {
      return val(...args);
    }
    if (typeof val === 'string' && args.length) {
      val = val.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
    }
    return val;
  };

  function showToast(msg, isError = false) {
    const el = $('toast');
    if (!msg) { el.hidden = true; return; }
    el.textContent = msg;
    el.classList.toggle('error', isError);
    el.hidden = false;
  }

  async function copyWithFeedback(text, successKey) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      showToast(t('copyFailed'), true);
      return false;
    }
    showToast(t(successKey));
    return true;
  }

  function applyStaticCopy() {
    document.documentElement.lang = lang === 'zh_CN' ? 'zh-CN' : 'en';
    refreshVisibleExtensionLine();
    const textIds = [
      'connectEyebrow', 'layerMatrixTitle', 'layerCodeL1', 'layerCodeL2', 'layerCodeL3', 'layerCodeL4', 'layerCodeL5', 'layerCodeL6', 'runSelfTestBtn',
      'pageSubtitle', 'langToggle', 'lblConnector', 'lblTunnel', 'lblTools', 'lblPersist',
      'repairBtn', 'reviewProfileLink', 'clientReadLink', 'ladderStep1', 'ladderStep2', 'ladderStep3',
      'ladderRePairBtn', 'ladderHealTunnelBtn', 'ladderProbeBtn', 'ladderOpenLogsBtn', 'repairCopyCmdBtn',
      'step1Title', 'step1Desc', 'preInstallConsentTitle', 'preInstallConsentItem1', 'preInstallConsentItem2', 'firstInstallTitle', 'firstInstallDesc',
      'applyLimitsOnConnectLabel', 'applyLimitsOnConnectHint', 'readLimitsLink',
      'bpConnectTitle', 'bpConnectDesc', 'bpConnectUnsupportedNote',
      'bpStatBrowsersLabel', 'bpStatEdgeLabel', 'bpStatChromeLabel', 'bpStatFirefoxLabel', 'bpStatSnapshotsLabel',
      'bpConnectPreviewBtn', 'bpConnectApplyBtn', 'bpConnectRollbackBtn', 'bpConnectRetryBtn', 'bpConnectCancelRollbackBtn',
      'bpDiffColTarget', 'bpDiffColKey', 'bpDiffColBefore', 'bpDiffColAfter', 'bpDiffColAction',
      'copyInstallBtn', 'detectBridgeBtn', 'cmdFallbackLink', 'zipFallbackLink', 'kbd1Label', 'kbd2Label', 'kbd3Label',
      'existingBridgeDesc', 'submitManualPairBtn', 'openLocalUiLink',
      'step2Title', 'step2Desc', 'openaiSetupTitle', 'chanOpenaiBtn', 'chanRelayBtn', 'chanCliBtn',
      'step2RelayDesc', 'jumpToPublicRelayBtn', 'step2CliDesc', 'jumpToCustomMcpBtn',
      'lblApiKey', 'adminKeyLink', 'configureBtn', 'apiKeyHint',
      'lblTunnelId', 'tunnelsLink', 'tunnelIdHint', 'profileAliasSummary', 'lblProfileAlias', 'profileAliasHint', 'step3Title', 'step3Desc',
      'tabChatgptTitle', 'tabChatgptDesc', 'tabChatgptCmd',
      'tabGeminiTitle', 'tabGeminiDesc', 'tabGeminiCmd',
      'tabClaudeTitle', 'tabClaudeDesc', 'tabClaudeCmd',
      'tabCustomMcpTitle', 'tabCustomMcpDesc', 'tabCustomMcpCmd',
      'lblCurrentTunnel', 'copyTunnelIdBtn', 'openChatGptBtn', 'copyDotPromptBtn',
      'lblPublicStatus', 'lblPublicMcpUrl', 'copyPublicMcpUrlBtn', 'publicProviderLabel',
      'optCloudflareQuick', 'optCloudflareWorker', 'optCloudflareNamed', 'optTailscaleFunnel',
      'publicEphemeralWarn', 'lblTailscaleSetup', 'tailscaleGuideDesc', 'tailscaleDownloadLink', 'copyTailscaleWingetBtn', 'tailscaleEnableLink',
      'lblPublicWorkerUrl', 'workerDeployGuideLink', 'workerRepoLink', 'lblPublicWorkerSecret', 'generateWorkerSecretBtn',
      'chatgptZeroKeyTipText', 'switchToPublicOauthBtn',
      'lblPublicHostname', 'lblPublicToken',
      'backupProviderLabel', 'optBackupNone', 'optBackupQuick', 'optBackupTailscale', 'optBackupNamed',
      'lblBackupHostname', 'lblBackupToken', 'lblBackupStatus', 'copyBackupMcpUrlBtn',
      'verifyPublicDiscoveryBtn', 'disablePublicEndpointBtn', 'geminiChecklistTitle', 'openGeminiBtn', 'copyGeminiPinBtn', 'copyGeminiPromptBtn',
      'claudeChecklistTitle', 'openClaudeBtn', 'copyClaudePinBtn', 'copyClaudePromptBtn', 'lblOptionalSitePerm',
      'customMcpHonestTitle', 'customMcpHonestDesc',
      'lblLocalMcpUrl', 'copyLocalMcpUrlBtn', 'copyClaudeCliCmdBtn', 'copyIdeJsonPresetBtn',
      'secretsTitle', 'secretsHint',
      'revealSecretsBtn', 'hideSecretsBtn', 'lblOperatorPin', 'copyOperatorPinBtn',
      'lblBearerSnippet', 'copyBearerSnippetBtn',
      'scopeTitle', 'scopeDesc', 'badgeScopeShell', 'badgeScopeSsh', 'badgeScopeHeal', 'revokeBtn',
      'diagTitle', 'diagSummaryLine', 'copyDiagSummaryBtn', 'refreshDiagLogsBtn', 'exportDiagLogsBtn',
      'diagFilterAll', 'diagFilterWarn', 'diagFilterSystem',
      'diagDoctorTitle', 'diagFleetTitle', 'diagSystemTitle', 'diagEventsTitle', 'diagAuditTitle',
    ];
    for (const id of textIds) {
      const el = $(id);
      if (el) el.textContent = t(id);
    }
    const diagSearchEl = $('diagSearchInput');
    if (diagSearchEl) diagSearchEl.placeholder = t('diagSearchPlaceholder');
    const pairInput = $('manualPairCodeInput');
    if (pairInput) pairInput.placeholder = t('manualPairPlaceholder');
    for (const id of ['chk1', 'chk2', 'chk3', 'chk4', 'chk5', 'gemChk1', 'gemChk2', 'gemChk3', 'gemChk4', 'gemChk5', 'cldChk1', 'cldChk2', 'cldChk3', 'cldChk4']) {
      const el = $(id);
      if (el) el.innerHTML = t(id);
    }
    const keyInput = $('apiKeyInput');
    if (keyInput) keyInput.placeholder = t('apiKeyPlaceholder');
    const profileInput = $('profileAliasInput');
    if (profileInput) profileInput.placeholder = t('profileAliasPlaceholder');
    const hostInput = $('publicHostnameInput');
    if (hostInput) hostInput.placeholder = t('publicHostnamePlaceholder');
    const workerUrlInput = $('publicWorkerUrlInput');
    if (workerUrlInput) workerUrlInput.placeholder = t('publicWorkerUrlPlaceholder');
    const workerSecretInput = $('publicWorkerSecretInput');
    if (workerSecretInput) workerSecretInput.placeholder = t('publicWorkerSecretPlaceholder');
    const backupHostInput = $('backupHostnameInput');
    if (backupHostInput) backupHostInput.placeholder = t('backupHostnamePlaceholder');
    $('accentSwatches')?.setAttribute('aria-label', t('accentSwatchesAria'));
    $('statusBarSection')?.setAttribute('aria-label', t('statusBarAria'));
    $('diagFilterGroup')?.setAttribute('aria-label', t('diagFilterGroupAria'));
    applyConnectTheme(uiTheme);
    applyConnectAccent(uiAccent);
    renderConnectUpdateBanner();
    renderState();
  }

  function applyConnectAccent(accentPref) {
    uiAccent = ['ikb', 'safety-orange', 'lemon-green', 'lemon'].includes(accentPref) ? accentPref : 'ikb';
    document.documentElement.dataset.accent = uiAccent;
    document.querySelectorAll('[data-accent-pick]').forEach(btn => {
      const match = btn.dataset.accentPick === uiAccent;
      btn.classList.toggle('active', match);
      btn.setAttribute('aria-pressed', match ? 'true' : 'false');
    });
  }

  const bannerResizeObservers = [];

  function mountAssistantBanners() {
    while (bannerResizeObservers.length) {
      const entry = bannerResizeObservers.pop();
      try { entry.observer.disconnect(); } catch {}
    }
    const GLYPHS = ' .·:-=+*#';
    const reduceMotion = typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    document.querySelectorAll('.tab-btn.banner').forEach((banner, idx) => {
      const art = banner.querySelector('.b-art');
      const canvas = banner.querySelector('.b-canvas');
      if (!art || !canvas || typeof canvas.getContext !== 'function') return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const seed = idx + 1;
      const cell = 8;
      const rnd = i => {
        const x = Math.sin(seed * 97.13 + i * 12.9898) * 43758.5453;
        return x - Math.floor(x);
      };
      const blobs = Array.from({ length: 5 }, (_, i) => ({
        bx: 0.25 + rnd(i) * 0.5,
        by: 0.3 + rnd(i + 9) * 0.45,
        ax: 0.12 + rnd(i + 3) * 0.14,
        ay: 0.12 + rnd(i + 5) * 0.16,
        sp: 0.35 + rnd(i + 7) * 0.45,
        ph: rnd(i + 11) * 6.28,
        r: 0.11 + rnd(i + 13) * 0.07,
      }));
      let phase = 4 + seed * 2.3;
      let speed = 0;
      let target = 0;
      let raf = 0;
      let lastTs = 0;
      let w = 0;
      let h = 0;
      let dpr = 1;
      let rgb = [255, 255, 255];

      function measure() {
        const rect = art.getBoundingClientRect();
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        w = Math.round(rect.width);
        h = Math.round(rect.height);
        if (!w || !h) return;
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        const hex = (getComputedStyle(banner).getPropertyValue('--banner-fg').trim() || '#ffffff').replace('#', '');
        if (/^[0-9a-f]{6}$/i.test(hex)) {
          rgb = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
        }
      }

      function draw() {
        if (!w || !h) return;
        const scale = Math.min(w, h * 1.6);
        const pts = blobs.map(b => [
          w * (b.bx + b.ax * Math.sin(phase * b.sp + b.ph)),
          h * (b.by + b.ay * Math.cos(phase * b.sp * 0.8 + b.ph * 1.3)),
          (b.r * scale) ** 2,
        ]);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.font = '500 8px "JetBrains Mono", Consolas, ui-monospace, monospace';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'center';
        for (let y = cell / 2; y < h; y += cell) {
          for (let x = cell / 2; x < w; x += cell) {
            let f = 0;
            for (const [bx, by, r2] of pts) {
              const dx = x - bx;
              const dy = y - by;
              f += r2 / (dx * dx + dy * dy + 1);
            }
            if (f < 0.58) continue;
            const v = Math.min(1, (f - 0.58) / 2.5);
            ctx.fillStyle = `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${(0.35 + v * 0.6).toFixed(3)})`;
            const gi = 1 + Math.min(GLYPHS.length - 2, Math.floor(Math.sqrt(v) * (GLYPHS.length - 1)));
            ctx.fillText(GLYPHS[gi], x, y);
          }
        }
      }

      function loop(now) {
        const dt = lastTs ? Math.min(0.05, (now - lastTs) / 1000) : 0;
        lastTs = now;
        speed += (target - speed) * Math.min(1, dt * 4);
        phase += dt * speed;
        draw();
        if (target > 0 || speed > 0.01) {
          raf = requestAnimationFrame(loop);
        } else {
          raf = 0;
          lastTs = 0;
        }
      }

      const activate = on => {
        if (reduceMotion) return;
        target = on ? 1 : 0;
        if (!raf) {
          lastTs = 0;
          raf = requestAnimationFrame(loop);
        }
      };

      banner.addEventListener('mouseenter', () => activate(true));
      banner.addEventListener('mouseleave', () => activate(false));
      banner.addEventListener('focus', () => activate(true));
      banner.addEventListener('blur', () => activate(false));
      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(() => { measure(); draw(); });
        observer.observe(art);
        bannerResizeObservers.push({ observer, art, measure, draw });
      }
      measure();
      draw();
    });
  }

  function resolveEffectiveDark(themePref) {
    return themePref === 'dark';
  }

  function applyConnectTheme(themePref) {
    uiTheme = ['system', 'light', 'dark'].includes(themePref) ? themePref : 'light';
    const root = document.documentElement;
    if (uiTheme === 'light' || uiTheme === 'dark') {
      root.dataset.theme = uiTheme;
      if (document.body) document.body.dataset.theme = uiTheme;
      root.style.colorScheme = uiTheme;
    } else {
      delete root.dataset.theme;
      if (document.body) delete document.body.dataset.theme;
      root.style.colorScheme = 'light';
    }
    const themeBtn = $('themeToggle');
    if (themeBtn) {
      const dark = resolveEffectiveDark(uiTheme);
      themeBtn.textContent = dark ? t('themeToLight') : t('themeToDark');
      themeBtn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    }
  }

  async function hasHostPermission() {
    if (!chrome.permissions?.contains) return true;
    try {
      const patterns = getDeclaredBridgeHostPatterns();
      if ((await chrome.permissions.contains({ origins: patterns })) === true) return true;
      return (await chrome.permissions.contains({ origins: [getDeclaredBridgeHostPattern()] })) === true;
    } catch { return false; }
  }

  async function requestHostPermission() {
    if (!chrome.permissions?.request) return true;
    try {
      const patterns = getDeclaredBridgeHostPatterns();
      const granted = (await chrome.permissions.request({ origins: patterns })) === true;
      const label = patterns.length > 1 ? `${patterns[0]} (${patterns.length} ports)` : patterns[0];
      void recordProbeEvent(granted ? 'info' : 'warn', granted ? 'host_perm.granted' : 'host_perm.denied', granted ? `Localhost connector permission granted (${label}).` : `Localhost connector permission denied (${label}).`);
      return granted;
    } catch (err) {
      void recordProbeEvent('warn', 'host_perm.error', sanitizeConnectDiagString(err?.message || 'Permission request failed.', 120));
      return false;
    }
  }

  async function recordProbeEvent(level, code, message) {
    const cleanCode = sanitizeConnectDiagString(code, 48) || 'probe';
    const cleanMsg = sanitizeConnectDiagString(message, 180) || cleanCode;
    const nowIso = new Date().toISOString();
    const last = probeLog[probeLog.length - 1];
    if (last && last.code === cleanCode && last.level === level && (Date.now() - Date.parse(last.at || 0)) < 3000) {
      return;
    }
    probeLog = [...probeLog, { at: nowIso, level: ['info', 'warn', 'error'].includes(level) ? level : 'info', code: cleanCode, message: cleanMsg }].slice(-40);
    await chrome.storage?.local?.set?.({ acConnectProbeLog: probeLog })?.catch?.(() => undefined);
    if ($('diagDrawer')?.open) {
      renderDiagLogs(lastLogsData);
    }
  }

  async function fetchBridge(pathname, { method = 'GET', token = '', body, timeoutMs } = {}) {
    const headers = {};
    if (token) headers['X-Agent-Continue-Ext-Token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const effectiveTimeoutMs = timeoutMs ?? (
      pathname.includes('one-click') || pathname.includes('repair') || pathname.includes('public-endpoint')
        ? 90000
        : 6000
    );
    const res = await fetch(`${activeBridgeOrigin}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, data };
  }

  function sanitizeBpSnapshotId(raw) {
    const val = typeof raw === 'string' ? raw.trim() : '';
    return /^[A-Za-z0-9_-]{1,64}$/.test(val) ? val : '';
  }

  function readBpLimitMb(section) {
    if (!section || typeof section !== 'object') return null;
    if (typeof section.TotalMemoryLimitMb === 'number' && Number.isFinite(section.TotalMemoryLimitMb)) {
      return section.TotalMemoryLimitMb;
    }
    if (typeof section.TotalMemoryLimitMb?.value === 'number' && Number.isFinite(section.TotalMemoryLimitMb.value)) {
      return section.TotalMemoryLimitMb.value;
    }
    return null;
  }

  function currentBpStatusContextKey() {
    return `${activeBridgeOrigin}|${extToken}|${reportedBridgeVersion(lastStatus) || ''}`;
  }

  function cancelInFlightBpStatus() {
    if (bpStatusInFlight && !bpConnectStatus) {
      bpStatusContextKey = '';
    }
    bpStatusReqId++;
    bpStatusInFlight = false;
  }

  function isBpAuthError(status, data) {
    return status === 401 || (status === 403 && data?.error !== 'plan_scope_mismatch');
  }

  function formatBpConnectValue(value, kind = '') {
    if (value === undefined || value === null) return t('bpUnsetValue');
    if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
      return value === '' ? t('bpEmptyValue') : sanitizeConnectDiagString(String(value), 120);
    }
    if (Array.isArray(value)) {
      return value.length ? sanitizeConnectDiagString(value.join(', '), 120) : t('bpEmptyValue');
    }
    if (typeof value === 'object') {
      const isNumberedList = kind === 'numbered_list_subkey'
        || value.kind === 'numbered_list_subkey'
        || (Object.hasOwn(value, 'subkeyExisted') && Array.isArray(value.entries));
      if (isNumberedList) {
        if (Array.isArray(value.addedPatterns)) {
          return value.addedPatterns.length ? sanitizeConnectDiagString(value.addedPatterns.join(', '), 120) : t('bpEmptyValue');
        }
        if (value.subkeyExisted === false) return t('bpUnsetValue');
        if (Array.isArray(value.entries)) {
          const entries = value.entries
            .map(item => (typeof item === 'string' ? item : item?.value))
            .filter(item => typeof item === 'string' && item.length > 0);
          return entries.length ? sanitizeConnectDiagString(entries.join(', '), 120) : t('bpEmptyValue');
        }
        if (Array.isArray(value.additions)) {
          const additions = value.additions
            .map(item => (typeof item === 'string' ? item : item?.value))
            .filter(item => typeof item === 'string' && item.length > 0);
          return additions.length ? sanitizeConnectDiagString(additions.join(', '), 120) : t('bpEmptyValue');
        }
        return t('bpEmptyValue');
      }
      if (Array.isArray(value.addedPatterns)) {
        return value.addedPatterns.length ? sanitizeConnectDiagString(value.addedPatterns.join(', '), 120) : t('bpUnsetValue');
      }
      if (value.present === false) return t('bpUnsetValue');
      if (Object.hasOwn(value, 'value') && value.value !== undefined) return formatBpConnectValue(value.value);
      try { return sanitizeConnectDiagString(JSON.stringify(value), 120); } catch { return '--'; }
    }
    return sanitizeConnectDiagString(String(value), 120);
  }

  function bpConnectErrorDescriptor(status, data) {
    const code = typeof data?.error === 'string' ? data.error : '';
    const snapId = data?.partialFailure === true ? sanitizeBpSnapshotId(data?.snapshotId) : '';
    let desc;
    if (status === 423 || code === 'bridge_paused') desc = { key: 'bpErrPaused', args: [] };
    else if (code === 'plan_scope_mismatch') desc = { key: 'bpErrScopeMismatch', args: [] };
    else if (code === 'plan_expired' || code === 'invalid_plan_token') desc = { key: 'bpErrPlanInvalid', args: [] };
    else if (isBpAuthError(status, data)) desc = { key: 'bpErrRePair', args: [] };
    else if (status === 501 || code === 'windows_only') desc = { key: 'bpErrWindowsOnly', args: [] };
    else if (code === 'plan_stale') desc = { key: 'bpErrPlanStale', args: [] };
    else if (code === 'browser_policy_in_progress') desc = { key: 'bpErrInProgress', args: [] };
    else if (code === 'invalid_preset') desc = { key: 'bpErrInvalidPreset', args: [] };
    else if (code === 'invalid_limit_mb') desc = { key: 'bpErrInvalidLimit', args: [] };
    else if (code === 'user_js_marker_invalid') desc = { key: 'bpErrMarkerInvalid', args: [] };
    else if (code === 'user_js_symlink_blocked') desc = { key: 'bpErrSymlinkBlocked', args: [] };
    else if (code === 'list_subkey_invalid_entry') desc = { key: 'bpErrListInvalid', args: [] };
    else if (code === 'snapshot_not_found' || code === 'snapshot_invalid') desc = { key: 'bpErrSnapshotMissing', args: [] };
    else if (code === 'confirmation_required') desc = { key: 'bpErrConfirmRequired', args: [] };
    else if (snapId) desc = { key: 'bpErrPartialFailure', args: [snapId] };
    else if (code && /^[a-z0-9_:-]{1,64}$/i.test(code)) desc = { key: 'bpErrGenericCode', args: [code] };
    else desc = { key: 'bpErrGeneric', args: [] };
    if (snapId && desc.key !== 'bpErrPartialFailure') {
      return { ...desc, suffixKey: 'bpErrPartialFailure', suffixArgs: [snapId] };
    }
    return desc;
  }

  function formatBpConnectMessage(state) {
    if (!state || typeof state !== 'object') return '';
    const primary = state.key
      ? t(state.key, ...(Array.isArray(state.args) ? state.args : []))
      : String(state.fallbackText || '');
    if (!state.suffixKey) return primary;
    const suffix = t(state.suffixKey, ...(Array.isArray(state.suffixArgs) ? state.suffixArgs : []));
    if (!primary) return suffix;
    if (!suffix) return primary;
    return `${primary}${lang === 'zh_CN' ? '' : ' '}${suffix}`;
  }

  function bpConnectErrorMessage(status, data) {
    return formatBpConnectMessage(bpConnectErrorDescriptor(status, data));
  }

  function clearBpConnectState({ resetStatus = false } = {}) {
    bpConnectPlanToken = null;
    bpConnectLastPlan = null;
    bpPendingRollbackSnapshotId = null;
    const chk = $('applyLimitsOnConnectChk');
    if (chk) chk.checked = false;
    if (resetStatus) {
      bpConnectStatus = null;
      bpConnectUnavailable = false;
      bpConnectMessageState = null;
      bpStatusContextKey = '';
      bpStatusBackoffKey = '';
      bpStatusRetryAfter = 0;
      cancelInFlightBpStatus();
    } else if (bpConnectMessageState?.key === 'bpRollbackConfirmPrompt' || bpConnectMessageState?.key === 'bpRollbackPreparing') {
      bpConnectMessageState = null;
    }
  }

  function setBpConnectStatusLine(msgOrState, tone = '') {
    if (!msgOrState) {
      bpConnectMessageState = null;
    } else if (typeof msgOrState === 'object') {
      bpConnectMessageState = {
        key: msgOrState.key || '',
        args: Array.isArray(msgOrState.args) ? msgOrState.args : [],
        tone: msgOrState.tone ?? tone,
        fallbackText: msgOrState.fallbackText || '',
        suffixKey: msgOrState.suffixKey || '',
        suffixArgs: Array.isArray(msgOrState.suffixArgs) ? msgOrState.suffixArgs : [],
      };
    } else {
      bpConnectMessageState = {
        key: '',
        args: [],
        tone,
        fallbackText: String(msgOrState),
        suffixKey: '',
        suffixArgs: [],
      };
    }
    const el = $('bpConnectStatusLine');
    if (!el) return;
    const text = formatBpConnectMessage(bpConnectMessageState);
    const activeTone = bpConnectMessageState?.tone || '';
    el.textContent = text;
    el.className = `muted-hint bp-status-line${activeTone === 'ok' ? ' ok' : activeTone === 'error' ? ' error' : ''}`;
    el.hidden = !text;
  }

  function setBpConnectStatusKey(key, args = [], tone = '', suffixKey = '', suffixArgs = []) {
    setBpConnectStatusLine({ key, args, tone, suffixKey, suffixArgs }, tone);
  }

  function renderBpConnectListNote(el, headingText, items) {
    if (!el) return;
    el.replaceChildren();
    if (!Array.isArray(items) || !items.length) {
      el.hidden = true;
      return;
    }
    if (headingText) {
      const strong = document.createElement('strong');
      strong.textContent = headingText;
      el.append(strong);
    }
    const ul = document.createElement('ul');
    for (const item of items) {
      const li = document.createElement('li');
      li.textContent = sanitizeConnectDiagString(item, 220);
      ul.append(li);
    }
    el.append(ul);
    el.hidden = false;
  }

  function collectBpConnectConflictMessages(conflicts) {
    const c = conflicts && typeof conflicts === 'object' && !Array.isArray(conflicts) ? conflicts : null;
    const messages = [];
    if (c?.smartTrimAggressive === true) messages.push(t('bpConflictSmartTrim'));
    if (c?.foregroundBoostRealtime === true) messages.push(t('bpConflictForegroundBoost'));
    if (c?.dualOptimizerConflict === true) messages.push(t('bpConflictDualOptimizer'));
    if (c?.efficiencyModeEnabled === true) messages.push(t('bpConflictEfficiencyMode'));
    return messages;
  }

  function collectBpConnectWarningMessages(warnings) {
    if (!Array.isArray(warnings)) return [];
    return warnings.map(rawWarn => {
      const text = typeof rawWarn === 'string' ? rawWarn : String(rawWarn?.code || rawWarn?.message || '');
      const shadow = /^hklm_policy_shadow:([^:]+):(.+)$/.exec(text);
      return shadow
        ? t('bpWarningHklmShadow', shadow[1], shadow[2])
        : sanitizeConnectDiagString(text, 200);
    }).filter(Boolean);
  }

  function renderBrowserLimitsBox() {
    const box = $('browserLimitsBox');
    if (!box) return;
    const connected = Boolean(extToken && lastStatus?.ok);
    const isPaused = isBridgePaused(lastStatus);
    const readOnly = lastStatus?.security?.workspaceReadOnly === true;
    const hideBox = !connected || readOnly;
    box.hidden = hideBox;

    const optInRow = $('applyLimitsOnConnectRow');
    const optInChk = $('applyLimitsOnConnectChk');
    const supported = bpConnectStatus ? bpConnectStatus.supported !== false : true;
    const optInBlocked = !connected || activeStep2Channel !== 'openai' || isPaused || officialHold(lastStatus) || readOnly || !supported;
    if (optInRow) optInRow.hidden = optInBlocked;
    if (optInChk) {
      optInChk.disabled = optInBlocked || busy || bpConnectBusy;
      if (optInBlocked) optInChk.checked = false;
    }

    if (hideBox) return;

    const isUnsupported = bpConnectStatus?.supported === false;
    const actionsEl = $('bpConnectActions');
    if (actionsEl) actionsEl.hidden = isUnsupported;
    if ($('bpConnectUnsupportedNote')) $('bpConnectUnsupportedNote').hidden = !isUnsupported;

    const pill = $('bpConnectStatePill');
    if (pill) {
      if (bpConnectBusy) {
        pill.textContent = t('bpStateWorking');
        pill.className = 'scope-pill paused';
      } else if (isUnsupported) {
        pill.textContent = t('bpStateUnsupported');
        pill.className = 'scope-pill off';
      } else if (bpConnectUnavailable) {
        pill.textContent = t('bpStateUnavailable');
        pill.className = 'scope-pill off';
      } else if (isPaused) {
        pill.textContent = t('statusPaused');
        pill.className = 'scope-pill paused';
      } else if (bpConnectStatus?.lastApplied?.preset) {
        pill.textContent = t('bpStateActive', sanitizeConnectDiagString(bpConnectStatus.lastApplied.preset, 32));
        pill.className = 'scope-pill active';
      } else if (bpConnectStatus?.ok === true) {
        pill.textContent = t('bpStateReady');
        pill.className = 'scope-pill active';
      } else {
        pill.textContent = t('bpStateUnchecked');
        pill.className = 'scope-pill off';
      }
    }

    const summaryRow = $('bpConnectSummaryRow');
    if (bpConnectStatus?.ok === true && !isUnsupported) {
      const browsers = Array.isArray(bpConnectStatus.browsers)
        ? bpConnectStatus.browsers.filter(b => b && b.installed !== false)
        : [];
      const edgeLimit = readBpLimitMb(bpConnectStatus.hkcuSummary?.edge);
      const chromeLimit = readBpLimitMb(bpConnectStatus.hkcuSummary?.chrome);
      const ffProfiles = Array.isArray(bpConnectStatus.firefoxProfiles) ? bpConnectStatus.firefoxProfiles.length : 0;
      const snapshots = Array.isArray(bpConnectStatus.snapshots) ? bpConnectStatus.snapshots.length : 0;
      if ($('bpStatBrowsersVal')) $('bpStatBrowsersVal').textContent = String(browsers.length);
      if ($('bpStatEdgeVal')) $('bpStatEdgeVal').textContent = edgeLimit !== null ? `${edgeLimit} MB` : t('bpUnsetValue');
      if ($('bpStatChromeVal')) $('bpStatChromeVal').textContent = chromeLimit !== null ? `${chromeLimit} MB` : t('bpUnsetValue');
      if ($('bpStatFirefoxVal')) $('bpStatFirefoxVal').textContent = String(ffProfiles);
      if ($('bpStatSnapshotsVal')) $('bpStatSnapshotsVal').textContent = String(snapshots);
      if (summaryRow) summaryRow.hidden = false;
    } else if (summaryRow) {
      summaryRow.hidden = true;
    }

    const conflictsSource = bpConnectLastPlan?.conflicts || bpConnectStatus?.conflicts;
    renderBpConnectListNote(
      $('bpConnectConflicts'),
      t('bpConflictHeading'),
      isUnsupported ? [] : collectBpConnectConflictMessages(conflictsSource),
    );

    const statusLine = $('bpConnectStatusLine');
    if (statusLine) {
      const statusText = formatBpConnectMessage(bpConnectMessageState);
      const statusTone = bpConnectMessageState?.tone || '';
      statusLine.textContent = statusText;
      statusLine.className = `muted-hint bp-status-line${statusTone === 'ok' ? ' ok' : statusTone === 'error' ? ' error' : ''}`;
      statusLine.hidden = !statusText;
    }

    const warnings = isUnsupported ? [] : collectBpConnectWarningMessages(bpConnectLastPlan?.warnings);
    renderBpConnectListNote($('bpConnectWarnings'), '', warnings);

    const diffWrap = $('bpConnectDiffWrap');
    const diffBody = $('bpConnectDiffBody');
    if (diffWrap && diffBody) {
      diffBody.replaceChildren();
      if (!isUnsupported && bpConnectLastPlan && Array.isArray(bpConnectLastPlan.changes)) {
        if (bpConnectLastPlan.changes.length === 0) {
          const tr = document.createElement('tr');
          const td = document.createElement('td');
          td.colSpan = 5;
          td.textContent = t('bpNoChanges');
          tr.append(td);
          diffBody.append(tr);
        } else {
          for (const change of bpConnectLastPlan.changes) {
            if (!change || typeof change !== 'object') continue;
            const tr = document.createElement('tr');
            const targetVal = change.target ?? change.family ?? change.scope;
            const keyVal = change.key ?? change.name;
            const cells = [
              typeof targetVal === 'string' ? targetVal : '--',
              typeof keyVal === 'string' ? keyVal : '--',
              formatBpConnectValue(change.before, change.kind),
              formatBpConnectValue(change.after, change.kind),
              typeof change.action === 'string' ? change.action : '--',
            ];
            for (const cellText of cells) {
              const td = document.createElement('td');
              td.textContent = cellText;
              tr.append(td);
            }
            diffBody.append(tr);
          }
        }
        diffWrap.hidden = false;
      } else {
        diffWrap.hidden = true;
      }
    }

    const snapshots = Array.isArray(bpConnectStatus?.snapshots) ? bpConnectStatus.snapshots : [];
    const previewBtn = $('bpConnectPreviewBtn');
    const applyBtn = $('bpConnectApplyBtn');
    const rollbackBtn = $('bpConnectRollbackBtn');
    const retryBtn = $('bpConnectRetryBtn');
    const cancelBtn = $('bpConnectCancelRollbackBtn');
    const mutateDisabled = bpConnectBusy || isUnsupported || bpConnectUnavailable || isPaused;
    const statusUnknown = bpConnectStatus === null && !bpConnectUnavailable;
    if (previewBtn) previewBtn.disabled = mutateDisabled;
    if (applyBtn) {
      const hasChanges = Boolean(bpConnectLastPlan?.supported !== false && Array.isArray(bpConnectLastPlan?.changes) && bpConnectLastPlan.changes.length > 0);
      applyBtn.disabled = mutateDisabled || !hasChanges || !bpConnectPlanToken;
    }
    if (rollbackBtn) {
      rollbackBtn.disabled = bpConnectBusy || isUnsupported || bpConnectUnavailable || (!statusUnknown && snapshots.length === 0 && !bpPendingRollbackSnapshotId);
      rollbackBtn.textContent = bpPendingRollbackSnapshotId ? t('bpConnectConfirmRollbackBtn') : t('bpConnectRollbackBtn');
    }
    if (retryBtn) {
      retryBtn.hidden = isUnsupported || (!bpConnectUnavailable && bpConnectStatus !== null);
      retryBtn.disabled = bpConnectBusy || bpStatusInFlight;
    }
    if (cancelBtn) {
      cancelBtn.hidden = !bpPendingRollbackSnapshotId;
      cancelBtn.disabled = bpConnectBusy;
    }
  }

  async function refreshBpConnectStatus({ preserveMessage = false } = {}) {
    const connected = Boolean(extToken && lastStatus?.ok);
    if (!connected || lastStatus?.security?.workspaceReadOnly === true) return null;
    const contextKey = currentBpStatusContextKey();
    const reqId = ++bpStatusReqId;
    bpStatusInFlight = true;
    bpStatusContextKey = contextKey;
    if (!preserveMessage) setBpConnectStatusKey('bpStatusLoading');
    renderBrowserLimitsBox();
    try {
      const res = await fetchBridge('/ext/browser-policy', {
        method: 'GET',
        token: extToken,
        timeoutMs: 20000,
      });
      if (reqId !== bpStatusReqId || contextKey !== currentBpStatusContextKey()) return null;
      if (res.status === 404) {
        bpStatusBackoffKey = '';
        bpStatusRetryAfter = 0;
        bpConnectStatus = null;
        bpConnectUnavailable = true;
        if (!preserveMessage) setBpConnectStatusKey('bpUnavailableOldBridge');
        return null;
      }
      if (!res.ok || res.data?.ok !== true) {
        const authErr = isBpAuthError(res.status, res.data);
        const transientStatus = res.status >= 500 || res.status === 408 || res.status === 409 || res.status === 423 || res.status === 429;
        if (transientStatus || authErr) {
          bpStatusContextKey = '';
          bpStatusBackoffKey = contextKey;
          bpStatusRetryAfter = Date.now() + 5000;
        }
        bpConnectStatus = null;
        bpConnectUnavailable = false;
        if (!preserveMessage) setBpConnectStatusLine(bpConnectErrorDescriptor(res.status, res.data), 'error');
        if (authErr) void refreshBridgeState();
        return null;
      }
      bpStatusBackoffKey = '';
      bpStatusRetryAfter = 0;
      bpConnectUnavailable = false;
      bpConnectStatus = res.data;
      if (!preserveMessage) {
        if (res.data.supported === false) {
          setBpConnectStatusKey('bpConnectUnsupportedNote');
        } else {
          const browsersCount = Array.isArray(res.data.browsers) ? res.data.browsers.filter(b => b && b.installed !== false).length : 0;
          const snapCount = Array.isArray(res.data.snapshots) ? res.data.snapshots.length : 0;
          setBpConnectStatusKey('bpStatusLoaded', [browsersCount, snapCount]);
        }
      }
      return res.data;
    } catch {
      if (reqId !== bpStatusReqId || contextKey !== currentBpStatusContextKey()) return null;
      bpStatusContextKey = '';
      bpStatusBackoffKey = contextKey;
      bpStatusRetryAfter = Date.now() + 5000;
      if (!preserveMessage) setBpConnectStatusKey('bpErrNetwork', [], 'error');
      return null;
    } finally {
      if (reqId === bpStatusReqId) {
        bpStatusInFlight = false;
        renderBrowserLimitsBox();
        renderReadGuide(Boolean(extToken && lastStatus?.ok), Boolean(extToken && lastStatus?.ok) ? clientReadDecision(lastStatus, activeBridgeOrigin) : null);
      }
    }
  }

  function ensureBpConnectStatusLoaded() {
    if (!extToken || lastStatus?.ok !== true || lastStatus?.security?.workspaceReadOnly === true) return;
    const contextKey = currentBpStatusContextKey();
    if (bpConnectBusy || bpStatusInFlight || bpStatusContextKey === contextKey) return;
    if (bpStatusBackoffKey === contextKey && Date.now() < bpStatusRetryAfter) return;
    void refreshBpConnectStatus();
  }

  async function applyUnattendedLimitsAfterConnect() {
    // Intentionally does NOT early-return on busy === true (called from runConfigure).
    if (!extToken || lastStatus?.ok !== true || isBridgePaused(lastStatus) || lastStatus?.security?.workspaceReadOnly === true) {
      return;
    }
    cancelInFlightBpStatus();
    bpConnectBusy = true;
    bpPendingRollbackSnapshotId = null;
    bpConnectPlanToken = null;
    renderBrowserLimitsBox();
    try {
      const planRes = await fetchBridge('/ext/browser-policy/plan', {
        method: 'POST',
        token: extToken,
        body: { preset: 'unattended', excludeAiSites: true },
        timeoutMs: 35000,
      });
      cancelInFlightBpStatus();
      if (planRes.status === 501 || planRes.data?.error === 'windows_only' || planRes.data?.supported === false) {
        bpConnectStatus = { ...(bpConnectStatus || {}), ok: true, supported: false };
        setBpConnectStatusKey('bpConnectUnsupportedNote');
        showToast(t('bpAutoConnectUnsupported'));
        void recordProbeEvent('info', 'browser_policy.unsupported', 'Browser policy skipped (Windows only).');
        return;
      }
      if (!planRes.ok || planRes.data?.ok !== true || !Array.isArray(planRes.data.changes)) {
        const errDesc = bpConnectErrorDescriptor(planRes.status, planRes.data);
        const errMsg = formatBpConnectMessage(errDesc);
        setBpConnectStatusLine(errDesc, 'error');
        showToast(t('bpAutoConnectSkipped', errMsg), true);
        void recordProbeEvent('warn', 'browser_policy.auto_plan_failed', sanitizeConnectDiagString(errMsg, 160));
        if (isBpAuthError(planRes.status, planRes.data)) void refreshBridgeState();
        return;
      }
      bpConnectUnavailable = false;
      bpConnectLastPlan = planRes.data;
      if (planRes.data.conflicts && bpConnectStatus) {
        bpConnectStatus = { ...bpConnectStatus, conflicts: planRes.data.conflicts };
      }
      if (planRes.data.changes.length === 0) {
        setBpConnectStatusKey('bpNoChanges', [], 'ok');
        showToast(t('bpAutoConnectNoChanges'));
        void recordProbeEvent('info', 'browser_policy.already_applied', 'Unattended browser limits already match target preset.');
        return;
      }
      const tokenToApply = typeof planRes.data.planToken === 'string' ? planRes.data.planToken.trim() : '';
      if (!tokenToApply) {
        const msg = t('bpErrMissingPlanToken');
        setBpConnectStatusKey('bpErrMissingPlanToken', [], 'error');
        showToast(t('bpAutoConnectSkipped', msg), true);
        void recordProbeEvent('warn', 'browser_policy.auto_plan_no_token', 'Plan response missing planToken.');
        return;
      }
      const applyRes = await fetchBridge('/ext/browser-policy/apply', {
        method: 'POST',
        token: extToken,
        body: { preset: 'unattended', excludeAiSites: true, confirm: true, planToken: tokenToApply },
        timeoutMs: 35000,
      });
      cancelInFlightBpStatus();
      if (!applyRes.ok || applyRes.data?.ok !== true) {
        const partialSnap = applyRes.data?.partialFailure === true ? sanitizeBpSnapshotId(applyRes.data?.snapshotId) : '';
        const errDesc = bpConnectErrorDescriptor(applyRes.status, applyRes.data);
        const errMsg = formatBpConnectMessage(errDesc);
        setBpConnectStatusLine(errDesc, 'error');
        showToast(partialSnap ? t('bpAutoConnectPartial', partialSnap) : t('bpAutoConnectSkipped', errMsg), true);
        void recordProbeEvent(
          'warn',
          'browser_policy.auto_apply_failed',
          sanitizeConnectDiagString(partialSnap ? `partialFailure snapshot=${partialSnap} ${errMsg}` : errMsg, 160),
        );
        if (isBpAuthError(applyRes.status, applyRes.data)) {
          void refreshBridgeState();
          return;
        }
        await refreshBpConnectStatus({ preserveMessage: true });
        return;
      }
      bpConnectLastPlan = null;
      const snapId = sanitizeBpSnapshotId(applyRes.data?.snapshotId);
      const presetName = typeof applyRes.data?.preset === 'string' && applyRes.data.preset ? applyRes.data.preset : 'unattended';
      setBpConnectStatusKey('bpAppliedOk', [presetName, snapId], 'ok');
      showToast(t('bpAutoConnectApplied', snapId));
      void recordProbeEvent(
        'info',
        'browser_policy.auto_apply_ok',
        sanitizeConnectDiagString(snapId ? `Applied unattended preset (snapshot=${snapId}).` : 'Applied unattended preset.', 160),
      );
      await refreshBpConnectStatus({ preserveMessage: true });
    } catch {
      cancelInFlightBpStatus();
      const msg = t('bpErrNetwork');
      setBpConnectStatusKey('bpErrNetwork', [], 'error');
      showToast(t('bpAutoConnectSkipped', msg), true);
      void recordProbeEvent('warn', 'browser_policy.auto_error', 'Network error or timeout while applying unattended browser limits.');
    } finally {
      bpConnectPlanToken = null;
      bpConnectBusy = false;
      renderBrowserLimitsBox();
    }
  }

  async function previewConnectBrowserLimits() {
    if (bpConnectBusy || !extToken || lastStatus?.ok !== true || isBridgePaused(lastStatus) || lastStatus?.security?.workspaceReadOnly === true) return;
    cancelInFlightBpStatus();
    bpConnectPlanToken = null;
    bpConnectLastPlan = null;
    bpPendingRollbackSnapshotId = null;
    bpConnectBusy = true;
    setBpConnectStatusKey('bpPreviewLoading');
    renderBrowserLimitsBox();
    try {
      const res = await fetchBridge('/ext/browser-policy/plan', {
        method: 'POST',
        token: extToken,
        body: { preset: 'unattended', excludeAiSites: true },
        timeoutMs: 35000,
      });
      cancelInFlightBpStatus();
      if (res.status === 501 || res.data?.error === 'windows_only' || res.data?.supported === false) {
        bpConnectStatus = { ...(bpConnectStatus || {}), ok: true, supported: false };
        setBpConnectStatusKey('bpConnectUnsupportedNote');
        return;
      }
      if (!res.ok || res.data?.ok !== true || !Array.isArray(res.data.changes)) {
        setBpConnectStatusLine(bpConnectErrorDescriptor(res.status, res.data), 'error');
        if (isBpAuthError(res.status, res.data)) void refreshBridgeState();
        return;
      }
      bpConnectUnavailable = false;
      bpConnectLastPlan = res.data;
      if (res.data.conflicts && bpConnectStatus) {
        bpConnectStatus = { ...bpConnectStatus, conflicts: res.data.conflicts };
      }
      if (res.data.changes.length === 0) {
        bpConnectPlanToken = null;
        setBpConnectStatusKey('bpNoChanges', [], 'ok');
      } else {
        const tok = typeof res.data.planToken === 'string' ? res.data.planToken.trim() : '';
        if (tok) {
          bpConnectPlanToken = tok;
          setBpConnectStatusKey('bpPreviewReady', [res.data.changes.length], 'ok');
        } else {
          bpConnectPlanToken = null;
          setBpConnectStatusKey('bpErrMissingPlanToken', [], 'error');
        }
      }
    } catch {
      cancelInFlightBpStatus();
      setBpConnectStatusKey('bpErrNetwork', [], 'error');
    } finally {
      bpConnectBusy = false;
      renderBrowserLimitsBox();
    }
  }

  async function applyConnectBrowserLimits() {
    if (bpConnectBusy || !bpConnectPlanToken || !extToken || lastStatus?.ok !== true || isBridgePaused(lastStatus) || lastStatus?.security?.workspaceReadOnly === true) return;
    cancelInFlightBpStatus();
    const tokenToApply = bpConnectPlanToken;
    // Clear single-use planToken, pending rollback confirmation, and opt-in checkbox immediately before /apply.
    bpConnectPlanToken = null;
    bpPendingRollbackSnapshotId = null;
    if ($('applyLimitsOnConnectChk')) $('applyLimitsOnConnectChk').checked = false;
    bpConnectBusy = true;
    setBpConnectStatusKey('bpApplying');
    renderBrowserLimitsBox();
    try {
      const res = await fetchBridge('/ext/browser-policy/apply', {
        method: 'POST',
        token: extToken,
        body: { preset: 'unattended', excludeAiSites: true, confirm: true, planToken: tokenToApply },
        timeoutMs: 35000,
      });
      cancelInFlightBpStatus();
      if (!res.ok || res.data?.ok !== true) {
        setBpConnectStatusLine(bpConnectErrorDescriptor(res.status, res.data), 'error');
        if (isBpAuthError(res.status, res.data)) {
          void refreshBridgeState();
          return;
        }
        await refreshBpConnectStatus({ preserveMessage: true });
        return;
      }
      bpConnectLastPlan = null;
      const presetName = typeof res.data?.preset === 'string' && res.data.preset ? res.data.preset : 'unattended';
      const snapId = sanitizeBpSnapshotId(res.data?.snapshotId);
      setBpConnectStatusKey('bpAppliedOk', [presetName, snapId], 'ok');
      void recordProbeEvent(
        'info',
        'browser_policy.apply_ok',
        sanitizeConnectDiagString(snapId ? `Applied unattended preset (snapshot=${snapId}).` : 'Applied unattended preset.', 160),
      );
      await refreshBpConnectStatus({ preserveMessage: true });
    } catch {
      cancelInFlightBpStatus();
      setBpConnectStatusKey('bpErrNetwork', [], 'error');
    } finally {
      bpConnectPlanToken = null;
      bpConnectBusy = false;
      renderBrowserLimitsBox();
    }
  }

  async function rollbackConnectBrowserLimits() {
    if (bpConnectBusy || !extToken || lastStatus?.ok !== true || lastStatus?.security?.workspaceReadOnly === true) return;
    cancelInFlightBpStatus();
    bpConnectPlanToken = null;
    if (!bpPendingRollbackSnapshotId) {
      bpConnectBusy = true;
      setBpConnectStatusKey('bpRollbackPreparing');
      renderBrowserLimitsBox();
      try {
        const res = await fetchBridge('/ext/browser-policy/rollback', {
          method: 'POST',
          token: extToken,
          body: { confirm: false },
          timeoutMs: 35000,
        });
        cancelInFlightBpStatus();
        if (!res.ok || res.data?.ok !== true) {
          setBpConnectStatusLine(bpConnectErrorDescriptor(res.status, res.data), 'error');
          if (isBpAuthError(res.status, res.data)) void refreshBridgeState();
          return;
        }
        const snapId = sanitizeBpSnapshotId(res.data?.snapshotId);
        if (!snapId) {
          setBpConnectStatusKey('bpErrSnapshotMissing', [], 'error');
          return;
        }
        bpPendingRollbackSnapshotId = snapId;
        const restoreCount = Number.isFinite(res.data?.restoreCount) ? res.data.restoreCount : 0;
        setBpConnectStatusKey('bpRollbackConfirmPrompt', [snapId, restoreCount]);
      } catch {
        cancelInFlightBpStatus();
        setBpConnectStatusKey('bpErrNetwork', [], 'error');
      } finally {
        bpConnectBusy = false;
        renderBrowserLimitsBox();
      }
      return;
    }
    const snapshotId = bpPendingRollbackSnapshotId;
    bpPendingRollbackSnapshotId = null;
    bpConnectBusy = true;
    setBpConnectStatusKey('bpRollingBack');
    renderBrowserLimitsBox();
    try {
      const res = await fetchBridge('/ext/browser-policy/rollback', {
        method: 'POST',
        token: extToken,
        body: { confirm: true, snapshotId },
        timeoutMs: 35000,
      });
      cancelInFlightBpStatus();
      if (!res.ok || res.data?.ok !== true) {
        setBpConnectStatusLine(bpConnectErrorDescriptor(res.status, res.data), 'error');
        if (isBpAuthError(res.status, res.data)) {
          void refreshBridgeState();
          return;
        }
        await refreshBpConnectStatus({ preserveMessage: true });
        return;
      }
      bpConnectLastPlan = null;
      const restoredId = sanitizeBpSnapshotId(res.data?.snapshotId) || snapshotId;
      setBpConnectStatusKey('bpRolledBackOk', [restoredId], 'ok');
      void recordProbeEvent(
        'info',
        'browser_policy.rollback_ok',
        sanitizeConnectDiagString(restoredId ? `Rolled back snapshot=${restoredId}.` : 'Rolled back browser limits.', 160),
      );
      await refreshBpConnectStatus({ preserveMessage: true });
    } catch {
      cancelInFlightBpStatus();
      setBpConnectStatusKey('bpErrNetwork', [], 'error');
    } finally {
      bpConnectBusy = false;
      renderBrowserLimitsBox();
    }
  }

  function setDot(id, color) {
    const el = $(id);
    if (el) el.className = `dot dot-${color}`;
  }

  function renderOneClick(oc) {
    const wrap = $('pipelineWrap');
    if (!oc || !Array.isArray(oc.steps) || !oc.steps.length) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    $('pipelineSummary').textContent = (lang === 'zh_CN' && oc.summaryZh) ? oc.summaryZh : (oc.summary || '');
    const list = $('pipelineSteps');
    list.replaceChildren();
    const labels = I18N[lang].stepStatus;
    for (const step of oc.steps) {
      const li = document.createElement('li');
      li.className = 'pipeline-step';
      const tag = document.createElement('span');
      const st = String(step.status || 'warn');
      tag.className = `pipe-tag pipe-${st}`;
      tag.textContent = labels[st] || st.toUpperCase();
      const body = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = (lang === 'zh_CN' && step.titleZh) ? step.titleZh : (step.title || step.id);
      const detail = document.createElement('span');
      detail.textContent = step.detail ? ` — ${step.detail}` : '';
      body.append(strong, detail);
      li.append(tag, body);
      list.append(li);
    }
  }

  let hostPermissionMissing = false;
  let detailsExpanded = false;
  let readDeadline = null;
  // The popup can still open a specific setup step via its existing URL.
  const stepAnchor = () => /^#cardStep[123]$/.test(location.hash) ? $(location.hash.slice(1)) : null;
  let pendingStep = stepAnchor();
  window.addEventListener('hashchange', () => {
    pendingStep = stepAnchor();
    if (pendingStep && lastStatus?.ok) renderState();
  });
  function renderReadGuide(connected, code) {
    clearTimeout(readDeadline);
    readDeadline = null;
    const panel = $('readGuide');
    const details = $('connectionDetails');
    const show = connected && activeStep2Channel === 'openai';
    details.classList.toggle('needs-pair',!connected);
    const matrix = $('layerMatrixSection');
    if (!connected && matrix.parentElement === details) $('cardStep1').after(matrix);
    if (connected && matrix.parentElement !== details) $('offlineNotice').before(matrix);
    if (!connected) detailsExpanded = false;
    const target = connected && pendingStep === stepAnchor() ? pendingStep : null;
    if (target) {
      pendingStep = null;
      detailsExpanded = true;
      requestAnimationFrame(() => {
        if (!details.hidden && target === stepAnchor()) target.scrollIntoView({block:'start'});
      });
    }
    panel.hidden = !show;
    details.hidden = show && !detailsExpanded;
    $('readMore').setAttribute('aria-expanded',String(!details.hidden));
    if (details.hidden && $('diagDrawer').open) $('diagDrawer').open = false;
    const review = $('readReview');
    review.removeAttribute('href');
    const limitsLink = $('readLimitsLink');
    const limitsRow = limitsLink?.closest?.('.read-limits-row') || $('readLimitsRow');
    if (!show) {
      if (limitsLink) limitsLink.hidden = true;
      if (limitsRow) limitsRow.hidden = true;
      return;
    }
    const hideLimitsLink = bpConnectStatus?.supported === false || lastStatus?.security?.workspaceReadOnly === true;
    if (limitsLink) limitsLink.hidden = hideLimitsLink;
    if (limitsRow) limitsRow.hidden = hideLimitsLink;
    const status = lastStatus;
    const zh = lang === 'zh_CN';
    const [title,detail] = READ_COPY[code][zh ? 'zh_CN' : 'en'];
    panel.dataset.reason = code;
    $('readGuideTitle').textContent = title;
    $('readGuideDetail').textContent = detail;
    const label = (id, name, value, tone = '') => {
      $(id+'Label').textContent = name;
      $(id).textContent = value;
      $(id).dataset.tone = tone;
    };
    const paused = code === 'bridge-paused';
    const ready = code === 'verify-client-read';
    const check = zh ? '待核对' : 'Needs review';
    const pending = zh ? '待确认' : 'Unconfirmed';
    const version = reportedBridgeVersion(status);
    label('readDevice',zh ? '本机连接' : 'This computer',
      paused ? t('statusPaused') : version || t('statusOnline'), paused || code === 'review-upgrade' ? 'warn' : 'ok');
    const route = ['verify-client-read','review-upgrade','review-workspace'].includes(code) &&
      freshReadObservation(status.tunnelHealth?.checkedAt, Date.now()) &&
      readOpenAiTunnelReadiness(status) === true && status.tunnelHealth.healthy === true;
    label('readRoute',zh ? '官方隧道' : 'Official tunnel',
      paused ? t('statusPaused') : route ? (zh ? '已连接' : 'Connected') : pending, route ? 'ok' : 'warn');
    label('readFolder',zh ? '工作目录' : 'Workspace',
      ready ? (status.security.workspaceReadOnly ? (zh ? '只读' : 'Read only') : (zh ? '可读写' : 'Read and write')) :
        code === 'review-workspace' ? check : pending, ready ? 'ok' : code === 'review-workspace' ? 'warn' : '');
    label('readHost',zh ? '客户端读回' : 'Client read',zh ? '未核验' : 'Not verified',ready ? 'next' : '');
    $('readMoreLabel').textContent = zh ? '连接设置、诊断与暂停' : 'Settings, diagnostics and pause';
    $('readRegistration').textContent = hasVerifiedStartupRegistration(status)
      ? (zh ? '自启已注册' : 'Startup registered') : (zh ? '自启未确认' : 'Startup unverified');
    const setup = code === 'official-not-selected' || (code === 'check-tunnel' && !status.officialProfile?.valid);
    const refresh = !matchesLocalBridge(status,activeBridgeOrigin) ||
      ['refresh-observation','wait-for-poll','context-changed','not-ready'].includes(code);
    const action = $('readAction');
    action.hidden = !setup && !refresh;
    action.disabled = busy;
    action.dataset.action = setup ? 'setup' : 'refresh';
    action.textContent = setup ? (zh ? '查看连接设置' : 'Connection settings') : (zh ? '刷新状态' : 'Refresh status');
    review.hidden = ready || !action.hidden;
    if (!review.hidden) {
      review.href = activeBridgeOrigin + '/ui' + (status.clientReadPreflight?.v === 1 ? '#connection-review' : '');
      review.textContent = zh ? '在本机核对' : 'Review locally';
    }
    // Expire the action without background polling. A later click must use a new observation.
    if ((ready || route) && !pageSuspended) {
      const at = Math.min(status.tunnelHealth.checkedAt,status.clientReadPreflight?.observedAt ?? Infinity);
      readDeadline = setTimeout(() => renderState(),Math.max(1, at + 35001 - Date.now()));
    }
  }

  $('readMore').addEventListener('click', () => {
    detailsExpanded = !detailsExpanded;
    if (!detailsExpanded) {
      revealedSecrets = null;
      clearBpConnectState({ resetStatus: false });
    }
    renderState();
  });
  $('readLimitsLink')?.addEventListener('click', () => {
    detailsExpanded = true;
    renderState();
    $('browserLimitsBox')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  });
  $('readAction').addEventListener('click', async () => {
    if (busy) return;
    if ($('readAction').dataset.action === 'setup') {
      detailsExpanded = true;
      renderState();
      if (!$('openaiSetup').hidden) $('openaiSetup').open = true;
      $('cardStep2').scrollIntoView({block:'start'});
    } else {
      $('readAction').disabled = true;
      try { await refreshBridgeState(null, {allowPair:false}); } finally { $('readAction').disabled = busy; }
    }
  });
  $('clientReadLink').addEventListener('click', event => {
    if (!extToken || !clientReadLink(lastStatus,activeBridgeOrigin)) {
      event.preventDefault();
      renderState();
    }
  });

  function renderState({ hello = null, unreachable = false, permissionMissing = hostPermissionMissing } = {}) {
    if (unreachable || permissionMissing) {
      lastHello = null;
    } else if (hello !== null) {
      lastHello = hello;
    }
    if (unreachable || permissionMissing) lastStatus = null;
    const effectiveHello = unreachable ? null : (hello !== null ? hello : lastHello);
    const connected = Boolean(extToken && lastStatus?.ok);
    const statusUnverified = !connected && !permissionMissing && effectiveHello?.bridge && recoveryLadder.mode === 'status-unverified';
    const isPausedNow = isBridgePaused(lastStatus);
    if (!connected) {
      revealedSecrets = null;
      clearBpConnectState({ resetStatus: true });
      bpLastPausedState = false;
    } else if (isPausedNow) {
      revealedSecrets = null;
      if (!bpLastPausedState) clearBpConnectState({ resetStatus: false });
      else {
        bpConnectPlanToken = null;
        if ($('applyLimitsOnConnectChk')) $('applyLimitsOnConnectChk').checked = false;
      }
      bpLastPausedState = true;
    } else {
      bpLastPausedState = false;
    }
    if (!connected && lastLogsData) {
      lastLogsData = null;
      renderDiagLogs(null);
    }
    const oc = lastStatus?.oneClick || null;
    const prof = lastStatus?.officialProfile || null;
    const cap = lastStatus?.capabilities || null;
    const sec = lastStatus?.security || null;
    const layers = lastStatus?.layers || null;
    const l2 = layers?.L2_device || null;
    const bridgeVersion = reportedBridgeVersion(lastStatus);
    const l3 = layers?.L3_transport || null;
    const l4 = layers?.L4_identity || null;
    const l5 = layers?.L5_tools || null;
    const l6 = layers?.L6_revocation || null;
    const isPaused = isBridgePaused(lastStatus);
    const cuEnabled = reportedDesktopScope(lastStatus);
    const tunnelId = resolveTunnelId(lastStatus);
    const toolsCount = currentToolCount(lastStatus);
    const workspaceTools = connected && Boolean(workspaceToolMode(lastStatus));
    const checkCode = connected ? clientReadDecision(lastStatus,activeBridgeOrigin) : null;
    const checkLink = $('clientReadLink');
    const notice = $('clientReadNotice');
    if (notice) {
      const reason = connected && activeStep2Channel === 'openai' && clientReadNotice(lastStatus, activeBridgeOrigin, checkCode);
      notice.textContent = reason ? t(reason) : '';
      notice.hidden = !reason;
    }
    if (checkLink) {
      const href = activeStep2Channel === 'openai' && checkCode === 'verify-client-read' && activeBridgeOrigin + '/ui#client-read';
      checkLink.hidden = !href;
      if (href) checkLink.href = href;
      else checkLink.removeAttribute('href');
    }
    const pe = lastStatus?.publicEndpoint || {};
    const publicEndpointUrl = publicDiscoveryIdentity(pe);
    const peRunning = Boolean(pe.enabled && String(pe.state || '') === 'running' && pe.mcpUrl) || isPublicEndpointActive(pe);
    const openaiReadiness = lastStatus?.clientReadPreflight &&
      ['wait-for-poll','refresh-observation','not-ready','context-changed'].includes(checkCode)
      ? null : readOpenAiTunnelReadiness(lastStatus);
    const openaiChannelReady = connected && !isPaused && openaiReadiness === true;
    const openaiConfigured = Boolean(l3?.openaiTunnel?.configured || prof?.valid || prof?.tunnelId);
    const relayChannelReady = Boolean(connected && !isPaused && (peRunning || l3?.publicEndpoint?.active));
    const cliChannelReady = connected && !isPaused && l3?.localLoopback?.ready === true;
    const tunnelOk = activeStep2Channel === 'relay'
      ? relayChannelReady
      : (activeStep2Channel === 'cli' ? cliChannelReady : openaiChannelReady);

    // Status bar
    if (unreachable) {
      setDot('dotConnector', extToken ? 'amber' : 'muted');
      $('valConnector').textContent = t('statusOffline');
    } else if (permissionMissing && !connected) {
      setDot('dotConnector', 'amber');
      $('valConnector').textContent = t('statusNeedPerm');
    } else if (connected && isPaused) {
      setDot('dotConnector', 'amber');
      $('valConnector').textContent = t('statusPaused');
    } else if (connected) {
      setDot('dotConnector', 'green');
      $('valConnector').textContent = t('statusOnline');
    } else if (statusUnverified) {
      setDot('dotConnector', 'amber');
      $('valConnector').textContent = t('offlineStatusUnverifiedTitle');
    } else if (effectiveHello?.bridge) {
      setDot('dotConnector', 'amber');
      $('valConnector').textContent = t('statusRunningNeedPair');
    } else {
      setDot('dotConnector', 'muted');
      $('valConnector').textContent = t('badgePending');
    }

    if (!connected) {
      setDot('dotTunnel', 'muted');
      $('valTunnel').textContent = t(statusUnverified ? 'channelUnknown' : 'badgePending');
    } else if (isPaused) {
      setDot('dotTunnel', 'amber');
      $('valTunnel').textContent = t('statusPaused');
    } else if (tunnelOk) {
      setDot('dotTunnel', 'green');
      $('valTunnel').textContent = activeStep2Channel === 'openai' ? t('statusOpenAiTunnelReady') : t('statusChannelReady');
    } else if (activeStep2Channel === 'relay') {
      setDot('dotTunnel', connected ? 'amber' : 'muted');
      $('valTunnel').textContent = t('statusNeedRelay');
    } else if (activeStep2Channel === 'cli') {
      setDot('dotTunnel', connected ? 'amber' : 'muted');
      $('valTunnel').textContent = connected ? t('statusDegraded') : t('badgePending');
    } else if (connected && openaiConfigured) {
      setDot('dotTunnel', 'amber');
      $('valTunnel').textContent = t(openaiReadiness === false ? 'statusDegraded' : 'statusOpenAiTunnelUnverified');
    } else if (connected && oc && oc.ok === false) {
      setDot('dotTunnel', 'amber');
      $('valTunnel').textContent = oc.needsInput ? t('statusNeedKey') : t('statusDegraded');
    } else {
      setDot('dotTunnel', 'muted');
      $('valTunnel').textContent = t('statusNeedKey');
    }

    setDot('dotTools', workspaceTools || toolsCount >= 26 ? 'green' : (toolsCount >= 18 ? 'amber' : 'muted'));
    $('valTools').textContent = connected && toolsCount !== undefined
      ? (toolsCount === 1 && lang === 'en' ? '1 tool' : t('toolsUnit', toolsCount)) : '--';

    const persistActive = connected && hasVerifiedStartupRegistration(lastStatus);
    if ($('badgeScopeHeal')) $('badgeScopeHeal').hidden = !persistActive;
    setDot('dotPersist', persistActive ? 'green' : 'muted');
    $('valPersist').textContent = persistActive ? t('persistActive') : t('persistUnknown');

    // 6-Layer Verification Matrix & Bounded Self-Test Receipt
    const setLayerCell = (num, state, val, sub) => {
      const cell = $(`layerCellL${num}`);
      if (cell) cell.dataset.state = state;
      if ($(`layerValL${num}`)) $(`layerValL${num}`).textContent = val;
      if ($(`layerSubL${num}`)) $(`layerSubL${num}`).textContent = sub;
    };
    const identityHint = permissionMissing ? 'statusNeedPerm'
      : statusUnverified ? 'offlineStatusUnverifiedTitle'
      : effectiveHello?.bridge ? 'statusRunningNeedPair' : 'pairingUnknown';
    if (permissionMissing) {
      setLayerCell(1, 'warn', t('statusNeedPerm'), lang === 'zh_CN' ? '需授予本机回环权限' : 'Allow localhost host permission');
    } else if (statusUnverified) {
      setLayerCell(1, 'warn', t('offlineStatusUnverifiedTitle'), t('offlineStatusUnverifiedDesc'));
    } else if (!connected) {
      setLayerCell(1, 'warn', $('valConnector').textContent, effectiveHello?.bridge
        ? (lang === 'zh_CN' ? '尚未配对本机连接器' : 'Pair browser extension') : t(identityHint));
    } else {
      setLayerCell(1, 'ok', t('statusOnline'), `Gemini:${optionalSitePerms.gemini ? '✓' : 'off'} · Claude:${optionalSitePerms.claude ? '✓' : 'off'}`);
    }
    setLayerCell(
      2,
      unreachable ? 'error' : (!connected ? 'muted' : (l2?.state || (persistActive ? 'ok' : 'warn'))),
      connected ? (bridgeVersion ? `v${bridgeVersion}` : t('versionUnknown')) : (unreachable ? t('statusOffline') : '--'),
      connected ? `${persistActive ? (lang === 'zh_CN' ? '登录自启已注册' : 'AtLogOn ✓') : (lang === 'zh_CN' ? '自启未确认' : 'AtLogOn ?')}${l2?.port ? ` · :${l2.port}` : ''}`
        : (statusUnverified ? t('offlineStatusUnverifiedTitle') : (lang === 'zh_CN' ? '本机后台进程未连接' : 'Bridge daemon offline'))
    );
    const activeL3Parts = [];
    if (openaiChannelReady) activeL3Parts.push('OpenAI ✓');
    if (relayChannelReady) activeL3Parts.push(`HTTPS (${pe.provider || l3?.publicEndpoint?.provider || 'relay'}) ✓`);
    if (cliChannelReady) activeL3Parts.push('Loopback ✓');
    const anyChannelReady = activeL3Parts.length > 0 || isBridgeStatusReady(lastStatus);
    const channelUnknown = openaiConfigured && openaiReadiness === null && !anyChannelReady;
    setLayerCell(
      3,
      !connected ? 'muted' : (isPaused ? 'paused' : (anyChannelReady ? 'ok' : 'warn')),
      !connected ? '--' : (isPaused ? t('statusPaused') : (anyChannelReady ? t('statusChannelReady') : t(channelUnknown ? 'channelUnknown' : 'statusDegraded'))),
      activeL3Parts.join(' · ') || 'OpenAI / Workers / Loopback'
    );
    const oauthCnt = Number(l4?.oauthClientCount || 0);
    const oauthNames = Array.isArray(l4?.oauthClientNames) ? l4.oauthClientNames.slice(0, 3).join(', ') : '';
    const activeTokCnt = Number(l4?.activeOAuthTokenCount || 0);
    setLayerCell(
      4,
      !connected ? (effectiveHello?.bridge ? 'warn' : 'muted') : (l4?.pinLockedUntil ? 'warn' : (l4?.state || 'ok')),
      !connected ? t('badgePending') : `${lang === 'zh_CN' ? '配对' : 'Paired'} ${l4?.pairedExtensionCount ?? 1} · OAuth ${oauthCnt}`,
      !connected
        ? t(identityHint)
        : (l4?.pinLockedUntil
            ? (lang === 'zh_CN' ? 'PIN 冷却锁定中' : 'PIN locked temporarily')
            : (oauthCnt > 0 ? `${oauthNames || 'OAuth'} (${activeTokCnt})` : (l4?.openaiKeyStored || prof?.hasApiKeyRef ? 'OpenAI Key · PIN ready' : 'Bearer / PIN ready')))
    );
    const activeSelfTest = connected && !isPaused && l5?.lastSelfTest;
    setLayerCell(
      5,
      !connected ? 'muted' : (isPaused ? 'paused' : (activeSelfTest ? (activeSelfTest.ok ? 'ok' : 'error') : (workspaceTools || toolsCount >= 18 ? 'ok' : 'warn'))),
      $('valTools').textContent,
      activeSelfTest
        ? (activeSelfTest.ok
            ? `Self-Test ✓ ${activeSelfTest.checks?.loopbackToolRoundTrip?.latencyMs ?? activeSelfTest.totalLatencyMs ?? '--'}ms`
            : `Self-Test FAIL (${activeSelfTest.failingLayer || 'L5'})`)
        : workspaceTools ? t(scopeBadges(lastStatus).label)
        : (toolsCount >= 18 && cuEnabled !== null && Number.isInteger(l5?.coreTools) && Number.isInteger(l5?.computerUseTools) && !isPaused
            ? `${l5.coreTools} Core + ${cuEnabled ? l5.computerUseTools : 0} Computer Use` : '--')
    );
    const revCheck = activeSelfTest || l6?.lastRevocationCheck || null;
    setLayerCell(
      6,
      !connected ? 'muted' : (isPaused ? 'paused' : 'ok'),
      !connected ? '--' : (isPaused ? t('statusPaused') : (lang === 'zh_CN' ? '守卫就绪' : 'Active Guard')),
      connected ? (revCheck?.checks?.pauseGateVerified?.ok && !revCheck.checks.pauseGateVerified.skipped &&
        revCheck.checks.pauseGateVerified.pauseActiveBlocked === 423 && revCheck.checks.revokedTokenRejected?.httpStatus === 401
        ? '401/423 Gate ✓' : 'Kill Switch · Revoke') : (lang === 'zh_CN' ? '急停与吊销门控' : 'Kill Switch & Revoke')
    );
    if ($('runSelfTestBtn')) $('runSelfTestBtn').disabled = !connected || busy;
    if ($('selfTestResult')) {
      if (connected && activeSelfTest && activeSelfTest.checks) {
        $('selfTestResult').hidden = false;
        const latencyLabel = Number.isFinite(activeSelfTest.totalLatencyMs) ? `${activeSelfTest.totalLatencyMs} ms` : '-- ms';
        $('selfTestSummaryText').textContent = `${t('selfTestScope')} · ${activeSelfTest.testedAt ? new Date(activeSelfTest.testedAt).toLocaleTimeString([], { hour12: false }) : 'Now'} · ${latencyLabel}${activeSelfTest.failingLayer ? ` · ${activeSelfTest.failingLayer}` : ''}`;
        $('selfTestStatusPill').textContent = activeSelfTest.ok ? 'PASS' : 'FAIL';
        $('selfTestStatusPill').className = `scope-pill ${activeSelfTest.ok ? 'active' : 'paused'}`;
        const checksWrap = $('selfTestChecks');
        checksWrap.replaceChildren();
        const chkEntries = [
          ['401 unauth', activeSelfTest.checks.unauthRejected],
          ['echo+windows_status', activeSelfTest.checks.loopbackToolRoundTrip],
          ['HTTPS discovery', activeSelfTest.checks.publicDiscovery],
          ['401 revoked', activeSelfTest.checks.revokedTokenRejected],
          ['423 pause gate', activeSelfTest.checks.pauseGateVerified],
        ];
        for (const [label, item] of chkEntries) {
          if (!item) continue;
          const span = document.createElement('span');
          const skipped = Boolean(item.skipped);
          const ok = Boolean(item.ok);
          span.className = `self-test-pill ${skipped ? '' : (ok ? 'ok' : 'fail')}`;
          const msPart = Number.isFinite(item.latencyMs) ? ` ${item.latencyMs}ms` : '';
          span.textContent = skipped ? `${label}: skip` : `${label}: ${ok ? 'ok' : 'fail'}${msPart}`;
          checksWrap.append(span);
        }
      } else {
        $('selfTestResult').hidden = true;
      }
    }

    // Targeted Post-Reboot Recovery Ladder banner
    const reviewProfile = connected && !isPaused && activeStep2Channel === 'openai'
      && lastStatus?.tunnelMode === 'openai' && (lastStatus.tunnelHealth?.profileHold || lastStatus.profileHold) === 'profile_changed';
    const showOpenAiRecovery = connected && !isPaused && activeStep2Channel === 'openai'
      && openaiReadiness === false && (openaiConfigured || recoveryLadder.mode === 'l3-tunnel-down');
    const ladderMode = reviewProfile ? 'profile-review' : showOpenAiRecovery ? 'l3-tunnel-down'
      : (recoveryLadder.mode === 'l3-tunnel-down' && !connected ? 'status-unverified' : recoveryLadder.mode);
    const showOfflineBanner = Boolean(
      (unreachable && Boolean(extToken))
      || (ladderMode && ladderMode !== 'healthy' && !connected)
      || showOpenAiRecovery || reviewProfile
    );
    $('offlineNotice').hidden = !showOfflineBanner;
    const reviewLink = $('reviewProfileLink');
    reviewLink.hidden = !reviewProfile;
    if (reviewProfile) reviewLink.href = `${activeBridgeOrigin}/ui`;
    else reviewLink.removeAttribute('href');
    $('repairCopyCmdBtn').hidden = ladderMode !== 'offline';
    if (showOfflineBanner) {
      const ladderPort = recoveryLadder.port || activeBridgePort || 39140;
      if (ladderMode === 'l4-re-pair') {
        $('offlineTitle').textContent = t('offlineL4Title');
        $('offlineDesc').textContent = t('offlineL4Desc', ladderPort);
        if ($('offlineLadderSteps')) $('offlineLadderSteps').hidden = true;
        if ($('ladderRePairBtn')) $('ladderRePairBtn').hidden = false;
        if ($('ladderHealTunnelBtn')) $('ladderHealTunnelBtn').hidden = true;
      } else if (ladderMode === 'l3-tunnel-down') {
        $('offlineTitle').textContent = t('offlineL3Title');
        $('offlineDesc').textContent = t('offlineL3Desc', ladderPort);
        if ($('offlineLadderSteps')) $('offlineLadderSteps').hidden = true;
        if ($('ladderRePairBtn')) $('ladderRePairBtn').hidden = true;
        if ($('ladderHealTunnelBtn')) {
          $('ladderHealTunnelBtn').hidden = !showOpenAiRecovery;
          $('ladderHealTunnelBtn').disabled = !showOpenAiRecovery || busy;
        }
      } else if (ladderMode === 'status-unverified' || reviewProfile) {
        $('offlineTitle').textContent = t(reviewProfile ? 'profileReviewTitle' : 'offlineStatusUnverifiedTitle');
        $('offlineDesc').textContent = t(reviewProfile ? 'profileReviewDesc' : 'offlineStatusUnverifiedDesc');
        if ($('offlineLadderSteps')) $('offlineLadderSteps').hidden = true;
        if ($('ladderRePairBtn')) $('ladderRePairBtn').hidden = true;
        if ($('ladderHealTunnelBtn')) $('ladderHealTunnelBtn').hidden = true;
      } else {
        $('offlineTitle').textContent = t('offlineTitle');
        $('offlineDesc').textContent = t('offlineDesc');
        if ($('offlineLadderSteps')) $('offlineLadderSteps').hidden = false;
        if ($('ladderRePairBtn')) $('ladderRePairBtn').hidden = true;
        if ($('ladderHealTunnelBtn')) $('ladderHealTunnelBtn').hidden = true;
      }
    }

    // Step 1
    const showRepairBox = Boolean((!unreachable && !connected && effectiveHello?.bridge && !extToken) || (!connected && ladderMode === 'l4-re-pair'));
    if ($('existingBridgeRepairBox')) $('existingBridgeRepairBox').hidden = !showRepairBox;
    const offerInstall = !connected && !effectiveHello?.bridge && !extToken && !showRepairBox && !statusUnverified;
    $('firstInstall').hidden = !offerInstall;
    if (!offerInstall) $('firstInstall').open = false;
    $('step1Desc').hidden = !offerInstall;
    $('detectBridgeBtn').classList.toggle('primary-btn', !connected);
    $('detectBridgeBtn').classList.toggle('secondary-btn', connected);
    if ($('step1WaitHint') && $('cmdPreviewWrap')?.hidden !== false) {
      if (permissionMissing && !connected) {
        $('step1WaitHint').textContent = t('permissionMissingHint');
      } else if ($('step1WaitHint').textContent === I18N.zh_CN.permissionMissingHint || $('step1WaitHint').textContent === I18N.en.permissionMissingHint) {
        $('step1WaitHint').textContent = '';
      }
    }
    $('cardStep1').classList.toggle('is-done', connected);
    $('badgeStep1').className = `step-badge ${connected ? 'done' : (showRepairBox || statusUnverified ? 'warn' : 'pending')}`;
    $('badgeStep1').textContent = connected ? t('badgeDone') : t(showRepairBox ? 'badgeRunningNeedPair' : (statusUnverified ? 'persistUnknown' : 'badgePending'));
    if ($('diagBadge')) {
      const errCnt = Number(lastLogsData?.summary?.errorCount || 0);
      const warnCnt = Number(lastLogsData?.summary?.warnCount || 0);
      if (statusUnverified) {
        $('diagBadge').textContent = t('offlineStatusUnverifiedTitle');
      } else if (!connected) {
        $('diagBadge').textContent = probeLog.length ? `${t('diagBadgeUnpaired')} · ${probeLog.length}` : t('diagBadgeUnpaired');
      } else if (errCnt > 0 || warnCnt > 0) {
        $('diagBadge').textContent = lang === 'zh_CN' ? `${errCnt} 错误 · ${warnCnt} 告警` : `${errCnt} err · ${warnCnt} warn`;
      } else {
        $('diagBadge').textContent = isPaused ? t('statusPaused') : (tunnelOk ? t('diagBadgeOk') : $('valTunnel').textContent);
      }
    }
    if (!lastLogsData && $('diagRelaySummary') && !$('diagRelaySummary').textContent) {
      $('diagRelaySummary').textContent = t('diagNoRelay');
    }

    // Step 2 Channel Switcher & Non-False-Warning Badge
    for (const [btnId, ch] of [['chanOpenaiBtn', 'openai'], ['chanRelayBtn', 'relay'], ['chanCliBtn', 'cli']]) {
      const btn = $(btnId);
      if (!btn) continue;
      const act = activeStep2Channel === ch;
      btn.classList.toggle('active', act);
      btn.setAttribute('aria-pressed', act ? 'true' : 'false');
    }
    if ($('step2OpenaiBox')) $('step2OpenaiBox').hidden = activeStep2Channel !== 'openai';
    if ($('step2RelayBox')) $('step2RelayBox').hidden = activeStep2Channel !== 'relay';
    if ($('step2CliBox')) $('step2CliBox').hidden = activeStep2Channel !== 'cli';
    $('cardStep2').classList.toggle('is-done', tunnelOk);
    $('badgeStep2').className = `step-badge ${tunnelOk ? 'done' : (connected ? 'warn' : 'pending')}`;
    $('badgeStep2').textContent = tunnelOk
      ? (activeStep2Channel === 'openai' ? t('badgeDone') : t('badgeChannelReady'))
      : t(statusUnverified ? 'channelUnknown' : (isPaused ? 'statusPaused' : 'badgeNeedConfig'));
    const setup = $('openaiSetup');
    const setupBlocked = !connected || isPaused || officialHold(lastStatus);
    const setupState = setupBlocked ? 'blocked' : openaiChannelReady ? 'configured' : 'setup';
    if (setup.dataset.state !== setupState) {
      setup.dataset.state = setupState;
      setup.hidden = setupBlocked;
      setup.open = setupState === 'setup';
      if (setupBlocked) {
        $('apiKeyInput').value = '';
        $('tunnelIdInput').value = '';
        $('tunnelIdRow').hidden = true;
      }
    }
    $('configureBtn').disabled = setupBlocked || busy;
    $('repairBtn').disabled = !connected || isPaused || busy || officialHold(lastStatus);

    // Step 3 Tabs & Multi-Assistant Hub
    const tabMap = {
      chatgpt: $('tabChatgpt'),
      gemini: $('tabGemini'),
      claude: $('tabClaude'),
      'custom-mcp': $('tabCustomMcp'),
    };
    for (const [key, btn] of Object.entries(tabMap)) {
      if (!btn) continue;
      const isSelected = activeAssistant === key;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
    }
    const isChatgptTab = activeAssistant === 'chatgpt';
    if ($('panelChatgpt')) $('panelChatgpt').hidden = !isChatgptTab;
    if ($('panelPublicHub')) $('panelPublicHub').hidden = isChatgptTab;
    if ($('guideGemini')) $('guideGemini').hidden = activeAssistant !== 'gemini';
    if ($('guideClaude')) $('guideClaude').hidden = activeAssistant !== 'claude';
    if ($('guideCustomMcp')) $('guideCustomMcp').hidden = activeAssistant !== 'custom-mcp';
    const oauthSummaryText = oauthCnt > 0
      ? t('oauthSummaryValue', oauthCnt, oauthNames, activeTokCnt)
      : t('oauthSummaryNone');
    if ($('geminiOauthSummary')) $('geminiOauthSummary').textContent = oauthSummaryText;
    if ($('claudeOauthSummary')) $('claudeOauthSummary').textContent = oauthSummaryText;
    if ($('copyGeminiPinBtn')) $('copyGeminiPinBtn').disabled = !connected || busy;
    if ($('copyClaudePinBtn')) $('copyClaudePinBtn').disabled = !connected || busy;
    const showOptionalBar = activeAssistant === 'gemini' || activeAssistant === 'claude';
    if ($('optionalSitesBar')) $('optionalSitesBar').hidden = !showOptionalBar;
    if (showOptionalBar && $('optionalSiteStatusPill') && $('enableOptionalSitesConnect')) {
      const granted = optionalSitePerms[activeAssistant] === true;
      $('optionalSiteStatusPill').className = `scope-pill ${granted ? 'active' : 'off'}`;
      $('optionalSiteStatusPill').textContent = t(granted ? 'optSiteGranted' : 'optSiteMissing');
      $('enableOptionalSitesConnect').hidden = granted;
      $('enableOptionalSitesConnect').disabled = granted || busy;
      $('enableOptionalSitesConnect').textContent = t(activeAssistant === 'gemini' ? 'enableGeminiSiteBtn' : 'enableClaudeSiteBtn');
    }

    const bk = pe.backup || {};
    const peState = String(pe.state || (pe.enabled ? 'starting' : 'stopped'));
    if (pe.provider && $('publicProviderSelect') && !userSelectedProvider && pe.enabled) {
      $('publicProviderSelect').value = pe.provider;
    }
    if ($('backupProviderSelect') && !userSelectedBackup && pe.enabled) {
      $('backupProviderSelect').value = bk.enabled ? (bk.provider || '') : '';
    }
    const activeProvider = $('publicProviderSelect')?.value || 'tailscale-funnel';
    const selectedBackup = $('backupProviderSelect')?.value || '';
    if ($('publicEphemeralWarn')) $('publicEphemeralWarn').hidden = activeProvider !== 'cloudflare-quick';
    if ($('publicTailscaleFields')) $('publicTailscaleFields').hidden = activeProvider !== 'tailscale-funnel';
    if ($('publicWorkerFields')) $('publicWorkerFields').hidden = activeProvider !== 'cloudflare-worker';
    if ($('publicNamedFields')) $('publicNamedFields').hidden = activeProvider !== 'cloudflare-named';
    if ($('backupNamedFields')) $('backupNamedFields').hidden = selectedBackup !== 'cloudflare-named';
    if ($('tailscaleDetectPill')) {
      const tsAvail = Boolean(lastStatus?.detectedTransports?.tailscale);
      $('tailscaleDetectPill').className = `scope-pill ${tsAvail ? 'active' : 'off'}`;
      $('tailscaleDetectPill').textContent = t(tsAvail ? 'tailscaleDetectedYes' : 'tailscaleDetectedNo');
    }
    if (pe.provider === 'cloudflare-worker' && pe.url && $('publicWorkerUrlInput') && $('publicWorkerUrlInput') !== document.activeElement && !$('publicWorkerUrlInput').value) {
      $('publicWorkerUrlInput').value = pe.url;
    }
    if (bk.provider === 'cloudflare-named' && bk.hostname && $('backupHostnameInput') && $('backupHostnameInput') !== document.activeElement && !$('backupHostnameInput').value) {
      $('backupHostnameInput').value = bk.hostname;
    }

    const bkState = String(bk.state || 'stopped');
    const bkActive = Boolean(bk.enabled || bkState === 'error');
    if ($('backupStatusRow')) $('backupStatusRow').hidden = !bkActive;
    if ($('backupStatePill')) {
      let bkLabel = t('backupStateStopped');
      let bkCls = 'scope-pill off';
      if (bkState === 'running') {
        bkLabel = bk.activeFailover ? t('backupStateFailoverActive') : t('backupStateRunning');
        bkCls = bk.activeFailover ? 'scope-pill paused' : 'scope-pill active';
      } else if (bkState === 'starting') {
        bkLabel = t('backupStateStarting');
        bkCls = 'scope-pill paused';
      } else if (bkState === 'standby') {
        bkLabel = t('backupStateStandby');
        bkCls = 'scope-pill active';
      } else if (bkState === 'error') {
        bkLabel = t('backupStateError');
        bkCls = 'scope-pill paused';
      }
      $('backupStatePill').textContent = bkLabel;
      $('backupStatePill').className = bkCls;
    }
    if ($('backupMcpUrlCode')) $('backupMcpUrlCode').textContent = bk.mcpUrl || '--';
    if ($('copyBackupMcpUrlBtn')) $('copyBackupMcpUrlBtn').disabled = !bk.mcpUrl;

    setDot('dotPublicEndpoint', peRunning ? 'green' : ((pe.enabled || peState === 'error' || lastPublicError) ? 'amber' : 'muted'));
    if ($('valPublicEndpoint')) {
      $('valPublicEndpoint').textContent = peState === 'running'
        ? t('publicStateRunning')
        : (peState === 'starting' ? t('publicStateStarting') : (peState === 'error' ? t('publicStateError') : t('publicStateStopped')));
    }
    const isStable = pe.enabled ? Boolean(pe.stable) : (activeProvider !== 'cloudflare-quick');
    if ($('publicStablePill')) {
      $('publicStablePill').textContent = isStable ? t('publicStableOn') : t('publicStableOff');
      $('publicStablePill').className = `scope-pill ${isStable ? 'active' : 'off'}`;
    }
    if ($('publicMcpUrlCode')) $('publicMcpUrlCode').textContent = pe.mcpUrl || '--';
    if ($('copyPublicMcpUrlBtn')) $('copyPublicMcpUrlBtn').disabled = !pe.mcpUrl;
    if ($('localMcpUrlCode')) $('localMcpUrlCode').textContent = lastStatus?.localMcpUrl || `${activeBridgeOrigin}/mcp`;
    if ($('openLocalUiLink')) $('openLocalUiLink').href = `${activeBridgeOrigin}/ui`;
    if ($('enablePublicEndpointBtn')) {
      $('enablePublicEndpointBtn').disabled = !connected || busy;
      $('enablePublicEndpointBtn').textContent = pe.enabled ? t('restartPublicEndpointBtn') : t('enablePublicEndpointBtn');
    }
    if ($('verifyPublicDiscoveryBtn')) {
      $('verifyPublicDiscoveryBtn').disabled = !relayChannelReady || busy || !publicEndpointUrl;
    }
    if (!relayChannelReady || !publicEndpointUrl || publicDiscoveryEndpoint !== publicEndpointUrl) {
      publicDiscoveryEndpoint = null;
      if ($('publicDiscoveryStatus')) $('publicDiscoveryStatus').hidden = true;
    }
    if ($('disablePublicEndpointBtn')) $('disablePublicEndpointBtn').disabled = !connected || busy || !pe.enabled;
    const errText = lastPublicError || pe.error || '';
    if ($('publicEndpointError')) {
      $('publicEndpointError').hidden = !errText;
      $('publicEndpointError').textContent = errText;
    }
    const tsEnableUrl = normalizeTailscaleEnableUrl(lastTailscaleEnableUrl || pe.enableUrl || '');
    const showTsEnable = activeProvider === 'tailscale-funnel' && Boolean(tsEnableUrl) && !peRunning;
    if ($('tailscaleEnableActionRow') && $('tailscaleEnableLink')) {
      $('tailscaleEnableActionRow').hidden = !showTsEnable;
      $('tailscaleEnableLink').href = showTsEnable ? tsEnableUrl : 'https://login.tailscale.com/';
    }

    // Step 3 ChatGPT panel & badge
    $('step3TunnelId').textContent = tunnelId === null ? t('conflictingTunnelId') : tunnelId || '--';
    $('copyTunnelIdBtn').disabled = !tunnelId;
    if (connected && isPaused) {
      $('badgeStep3').className = 'step-badge warn';
      $('badgeStep3').textContent = t('statusPaused');
    } else if ((cliChannelReady && activeAssistant === 'custom-mcp')
        || (relayChannelReady && (activeAssistant === 'gemini' || activeAssistant === 'claude'))) {
      $('badgeStep3').className = 'step-badge warn';
      $('badgeStep3').textContent = t('clientUnverified');
    } else if (isChatgptTab && openaiChannelReady && tunnelId) {
      $('badgeStep3').className = 'step-badge warn';
      $('badgeStep3').textContent = t('badgeHostedUnverified');
    } else {
      $('badgeStep3').className = 'step-badge pending';
      $('badgeStep3').textContent = t('badgePending');
    }

    // Secrets reveal box (memory-only)
    if ($('revealSecretsBtn')) $('revealSecretsBtn').disabled = !connected || busy;
    if ($('secretsBody')) {
      const hasSecrets = Boolean(connected && revealedSecrets);
      $('secretsBody').hidden = !hasSecrets;
      if ($('hideSecretsBtn')) $('hideSecretsBtn').hidden = !hasSecrets;
      if ($('revealedPinCode')) $('revealedPinCode').textContent = hasSecrets ? (revealedSecrets.operatorPin || '••••') : '••••';
      if ($('bearerConfigSnippet')) {
        $('bearerConfigSnippet').textContent = hasSecrets
          ? buildBearerMcpSnippet(revealedSecrets.mcpUrl || pe.mcpUrl || lastStatus?.localMcpUrl || `${activeBridgeOrigin}/mcp`, revealedSecrets.staticBearerToken)
          : '';
      }
    }

    // Authorized Scope & Safety Controls
    const scopePanel = $('scopePanel');
    if (scopePanel) {
      scopePanel.hidden = !connected;
      const badges = scopeBadges(lastStatus);
      $('badgeScopeStatus').className = `step-badge ${['badgeScopePaused','cuUnknown'].includes(badges.label) ? 'warn' : 'done'}`;
      $('badgeScopeStatus').textContent = t(badges.label);
      $('badgeScopeShell').className = `scope-pill ${isPaused ? 'paused' : badges.shell ? 'active' : 'off'}`;
      $('badgeScopeSsh').className = `scope-pill ${isPaused ? 'paused' : badges.ssh ? 'active' : 'off'}`;
      $('badgeScopeCu').className = `scope-pill ${isPaused ? 'paused' : (cuEnabled ? 'active' : 'off')}`;
      $('badgeScopeCu').textContent = cuEnabled === null ? t('badgeScopeCuUnknown') : cuEnabled ? t('badgeScopeCuOn') : t('badgeScopeCuOff');
      if ($('badgeScopePublic')) {
        $('badgeScopePublic').className = `scope-pill ${isPaused ? 'paused' : (peRunning ? 'active' : 'off')}`;
        $('badgeScopePublic').textContent = peRunning ? t('badgeScopePublicOn') : t('badgeScopePublicOff');
      }
      $('toggleComputerUseBtn').textContent = cuEnabled === null ? t('cuUnknown') : cuEnabled ? t('disableCuBtn') : t('enableCuBtn');
      $('toggleComputerUseBtn').disabled = !connected || busy || cuEnabled === null;
      $('togglePauseBtn').textContent = isPaused ? t('resumeBtn') : t('pauseBtn');
      $('togglePauseBtn').disabled = !connected || busy;
      $('revokeBtn').disabled = !connected || busy;
    }

    renderOneClick(connected && !isPaused ? oc : null);
    renderReadGuide(connected, checkCode);
    renderBrowserLimitsBox();
    if (connected && lastStatus?.security?.workspaceReadOnly !== true) {
      ensureBpConnectStatusLoaded();
    }
  }

  async function persistBridgeHealthFromStatus(statusData) {
    if (!statusData || statusData.ok !== true) return;
    const state = isBridgePaused(statusData)
      ? 'paused'
      : (isBridgeStatusReady(statusData) ? 'ok' : 'degraded');
    await chrome.storage.local.set({
      acBridgeHealth: {
        state,
        checkedAt: Date.now(),
        tunnelId: resolveTunnelId(statusData) || null,
        activeTools: state === 'paused' ? 0 : (statusData.capabilities?.activeTools ?? null),
      },
    }).catch(() => undefined);
  }

  function renderDiagList(listEl, items, emptyText, formatItem) {
    if (!listEl) return;
    listEl.replaceChildren();
    if (!Array.isArray(items) || !items.length) {
      const li = document.createElement('li');
      li.className = 'diag-item';
      li.textContent = emptyText;
      listEl.append(li);
      return;
    }
    for (const item of items) {
      const { level = 'info', left = '', right = '', body = '' } = formatItem(item);
      const li = document.createElement('li');
      li.className = `diag-item${level === 'error' ? ' error' : level === 'warn' ? ' warn' : ''}`;
      if (left || right) {
        const head = document.createElement('div');
        head.className = 'diag-item-head';
        const lSpan = document.createElement('span');
        lSpan.textContent = left;
        const rSpan = document.createElement('span');
        rSpan.textContent = right;
        head.append(lSpan, rSpan);
        li.append(head);
      }
      if (body) {
        const bodyEl = document.createElement('div');
        bodyEl.className = 'diag-item-body';
        bodyEl.textContent = body;
        li.append(bodyEl);
      }
      listEl.append(li);
    }
  }

  function matchesDiagFilter(level, ...texts) {
    if (diagFilterMode === 'warn' && level !== 'warn' && level !== 'error') return false;
    if (!diagSearchQuery) return true;
    const needle = diagSearchQuery.toLowerCase();
    return texts.some(item => String(item || '').toLowerCase().includes(needle));
  }

  function renderDiagLogs(logsData = lastLogsData) {
    if (logsData && logsData.ok === true) lastLogsData = logsData;
    const d = logsData && logsData.ok === true ? logsData : lastLogsData;

    $('diagFilterAll')?.classList.toggle('active', diagFilterMode === 'all');
    $('diagFilterWarn')?.classList.toggle('active', diagFilterMode === 'warn');
    $('diagFilterSystem')?.classList.toggle('active', diagFilterMode === 'system');
    if ($('diagSystemPanel')) $('diagSystemPanel').hidden = false;
    if ($('diagEventsPanel')) $('diagEventsPanel').hidden = diagFilterMode === 'system';
    if ($('diagAuditPanel')) $('diagAuditPanel').hidden = diagFilterMode === 'system';

    const checks = Array.isArray(d?.doctor?.checks) ? d.doctor.checks : [];
    renderDiagList($('diagDoctorList'), checks, t('diagNoDoctor'), chk => ({
      level: String(chk.status || '').toLowerCase() === 'fail' ? 'error' : (String(chk.status || '').toLowerCase() === 'warn' ? 'warn' : 'info'),
      left: String(chk.id || 'check'),
      right: String(chk.status || '').toUpperCase(),
      body: String(chk.detail || ''),
    }));

    const fleetProfiles = Array.isArray(d?.fleet?.profiles) ? d.fleet.profiles : [];
    renderDiagList($('diagFleetList'), fleetProfiles, t('diagNoFleet'), p => ({
      level: p.paused ? 'warn' : (p.healthy ? 'info' : 'warn'),
      left: String(p.alias || 'profile'),
      right: p.paused ? 'PAUSED' : (p.healthy ? 'READY' : 'UNHEALTHY'),
      body: [
        p.tunnelId ? `tunnel: ${p.tunnelId}` : 'tunnel: none',
        p.hasFullMcp ? 'MCP: configured' : 'MCP: missing',
        p.managed ? 'managed' : (p.externalPid ? `external PID ${p.externalPid}` : 'standby'),
      ].join(' · '),
    }));

    if ($('diagRelaySummary')) {
      const pe = d?.publicEndpoint || lastStatus?.publicEndpoint || {};
      const parts = [];
      if (pe.enabled) parts.push(`Primary: ${pe.provider || ''} (${pe.state || 'unknown'})`);
      if (pe.backup?.enabled || pe.backup?.provider) {
        parts.push(`Backup: ${pe.backup.provider || ''} (${pe.backup.state || 'standby'})`);
      }
      if (d?.runtime?.nodeVersion) {
        parts.push(`Node ${d.runtime.nodeVersion} · PID ${d.runtime.pid || '--'} · Uptime ${d.runtime.uptimeSec ?? 0}s`);
      }
      $('diagRelaySummary').textContent = parts.length ? parts.join(' | ') : t('diagNoRelay');
    }

    const sysItems = [];
    if (!d) {
      sysItems.push({ level: 'warn', left: 'paths', right: 'WINDOWS', body: t('diagExpectedPathsHint') });
    }
    const installLines = Array.isArray(d?.installLog) ? d.installLog : [];
    const daemonLines = Array.isArray(d?.daemonLog) ? d.daemonLog : [];
    for (const line of [...installLines].reverse()) {
      const lv = /\bERROR\b|FAILED/i.test(line) ? 'error' : (/\bWARN\b/i.test(line) ? 'warn' : 'info');
      sysItems.push({ level: lv, left: line.startsWith('[ac.log]') ? 'Win+R ac.log' : 'install.log', right: '', body: line });
    }
    for (const line of [...daemonLines].reverse()) {
      const lv = /\bERROR\b|Fatal/i.test(line) ? 'error' : (/\bWARN\b/i.test(line) ? 'warn' : 'info');
      sysItems.push({ level: lv, left: 'daemon.log', right: '', body: line });
    }
    for (const p of [...probeLog].reverse()) {
      sysItems.push({
        level: p.level || 'info',
        left: `[browser] ${p.code}`,
        right: p.at ? new Date(p.at).toLocaleTimeString([], { hour12: false }) : '',
        body: p.message || '',
      });
    }
    const filteredSys = sysItems.filter(it => matchesDiagFilter(it.level, it.left, it.body));
    renderDiagList($('diagSystemLogList'), filteredSys.slice(0, 100), t('diagNoSystemLogs'), it => it);

    const rawEvents = d ? (Array.isArray(d.events) ? d.events.slice(-150).reverse() : []) : [...probeLog].reverse();
    const filteredEvents = rawEvents.filter(ev => matchesDiagFilter(ev.level || 'info', ev.category, ev.code, ev.message, ev.detail));
    renderDiagList($('diagEventList'), filteredEvents, t('diagNoEvents'), ev => ({
      level: ev.level || 'info',
      left: `[${String(ev.category || 'browser')}] ${String(ev.code || '')}`,
      right: ev.at ? new Date(ev.at).toLocaleTimeString([], { hour12: false }) : '',
      body: String(ev.message || '') + (ev.detail ? ` — ${String(ev.detail)}` : ''),
    }));

    const rawAudit = Array.isArray(d?.audit) ? d.audit.slice(0, 100) : [];
    const filteredAudit = rawAudit.filter(entry => {
      const lv = entry.outcome === 'error' ? 'error' : ((entry.allowed === false || entry.outcome === 'blocked') ? 'warn' : 'info');
      return matchesDiagFilter(lv, entry.tool, entry.outcome, entry.summary, entry.reason);
    });
    renderDiagList($('diagAuditList'), filteredAudit, t('diagNoAudit'), entry => ({
      level: entry.outcome === 'error' ? 'error' : ((entry.allowed === false || entry.outcome === 'blocked') ? 'warn' : 'info'),
      left: `${String(entry.tool || 'tool')} (${String(entry.outcome || '')})`,
      right: entry.at ? new Date(entry.at).toLocaleTimeString([], { hour12: false }) : '',
      body: String(entry.summary || entry.reason || entry.outcome || ''),
    }));
  }

  function selectBridgeOrigin(origin) {
    if (activeBridgeOrigin === origin) return;
    activeBridgeOrigin = origin;
    diagFlight = null;
    lastLogsData = null;
    if (typeof clearBpConnectState === 'function') clearBpConnectState({ resetStatus: true });
    renderDiagLogs(null);
  }

  function fetchDiagLogs() {
    if (!extToken || !lastStatus?.ok) {
      diagFlight = null;
      renderDiagLogs(null);
      return Promise.resolve(null);
    }
    if (diagFlight?.origin === activeBridgeOrigin && diagFlight.token === extToken) return diagFlight.promise;
    const flight = { origin: activeBridgeOrigin, token: extToken };
    diagFlight = flight;
    const current = () => diagFlight === flight && flight.origin === activeBridgeOrigin &&
      flight.token === extToken && lastStatus?.ok;
    flight.promise = Promise.resolve().then(async () => {
      if (!current() || !(await hasHostPermission()) || !current()) return null;
      const res = await fetchBridge('/ext/logs?limit=150', { method: 'POST', token: flight.token });
      return res.ok && res.data?.ok ? res.data : null;
    }).catch(() => null).then(data => {
      if (!current()) return null;
      renderDiagLogs(data);
      return data;
    }).finally(() => {
      if (diagFlight === flight) diagFlight = null;
    });
    return flight.promise;
  }

  function buildDiagSummaryMarkdown(extension) {
    const d = lastLogsData;
    const version = reportedBridgeVersion(d ?? lastStatus);
    const lines = [
      `## Agent Continue Bridge Diagnostics (${version ? 'v' + version : 'version unknown'})`,
      `- Generated: ${new Date().toISOString()}`,
      `- Extension: ${extension.version ?? 'unknown'} | Native permission: ${extension.nativePermission}`,
      `- Mode: ${d?.tunnelMode || lastStatus?.tunnelMode || 'offline'} | Ready: ${Boolean(d?.tunnelHealth?.ready ?? lastStatus?.tunnelHealth?.ready)}`,
      d?.runtime ? `- Runtime: Node ${d.runtime.nodeVersion} · PID ${d.runtime.pid} · Uptime ${d.runtime.uptimeSec}s` : '- Runtime: Daemon unreachable from browser',
      d?.summary ? `- Alerts: errors=${d.summary.errorCount || 0}, warns=${d.summary.warnCount || 0}, events=${d.summary.eventTotal || 0}, audit=${d.summary.auditTotal || 0}` : `- Browser probes recorded: ${probeLog.length}`,
    ];
    if (d?.installLog?.length) {
      lines.push('', '### Install / Win+R Log Tail', ...d.installLog.slice(-6).map(x => `- ${x}`));
    }
    if (d?.daemonLog?.length) {
      lines.push('', '### Daemon Log Tail', ...d.daemonLog.slice(-6).map(x => `- ${x}`));
    }
    const evs = (d?.events || probeLog || []).slice(-10);
    if (evs.length) {
      lines.push('', '### Recent Events', ...evs.map(e => `- [${e.level || 'info'}][${e.category || 'browser'}] ${e.code}: ${e.message}`));
    }
    if (!d) {
      lines.push('', `### Expected Log Paths`, `- ${t('diagExpectedPathsHint')}`);
    }
    return lines.join('\n');
  }

  function sanitizePublicEndpointForExport(pe) {
    if (!pe || typeof pe !== 'object') return null;
    return {
      enabled: Boolean(pe.enabled),
      provider: pe.provider || null,
      hostname: pe.hostname || null,
      url: pe.url || null,
      state: pe.state || null,
      error: pe.error || null,
      detail: pe.detail || null,
      backup: pe.backup && typeof pe.backup === 'object'
        ? {
            enabled: Boolean(pe.backup.enabled),
            provider: pe.backup.provider || null,
            hostname: pe.backup.hostname || null,
            url: pe.backup.url || null,
            state: pe.backup.state || null,
            error: pe.backup.error || null,
            detail: pe.backup.detail || null,
          }
        : null,
    };
  }

  async function extensionDiagnostics() {
    const manifest = chrome.runtime?.getManifest?.();
    const version = typeof manifest?.version === 'string' && /^\d+(?:\.\d+){0,3}$/.test(manifest.version)
      ? manifest.version : null;
    const info = { version, nativePermission: manifest ? 'not-declared' : 'unknown' };
    /* @cws-device-start */
    const permission = 'nativeMessaging';
    if ([manifest?.permissions, manifest?.optional_permissions].some(list =>
      Array.isArray(list) && list.includes(permission))) {
      info.nativePermission = 'unknown';
      try {
        const granted = await chrome.permissions.contains({ permissions: [permission] });
        if (typeof granted === 'boolean') info.nativePermission = granted ? 'granted' : 'not-granted';
      } catch { /* Permission readback unavailable; do not prompt. */ }
    }
    /* @cws-device-end */
    return info;
  }

  let extensionRevision = 0;
  function refreshVisibleExtensionLine() {
    if (!pageSuspended && !document.hidden && $('diagDrawer')?.open) void refreshExtensionLine();
  }
  async function refreshExtensionLine() {
    const line = $('diagExtension');
    if (!line) return;
    const revision = ++extensionRevision;
    line.textContent = '';
    const info = await extensionDiagnostics().catch(() => ({}));
    if (revision !== extensionRevision) return;
    const zh = lang === 'zh_CN';
    const labels = zh
      ? { 'not-declared': '此版本未声明', 'not-granted': '未授权', granted: '已授权', unknown: '未知' }
      : { 'not-declared': 'Not declared in this build', 'not-granted': 'Not granted', granted: 'Granted', unknown: 'Unknown' };
    const version = info.version ?? labels.unknown;
    const permission = labels[info.nativePermission] ?? labels.unknown;
    line.textContent = zh ? `扩展 ${version} · 原生消息权限：${permission}`
      : `Extension ${version} · Native messaging permission: ${permission}`;
  }

  async function exportDiagLogs() {
    let d = lastLogsData;
    if (!d && extToken) d = await fetchDiagLogs();
    const permitted = await hasHostPermission();
    const payload = d
      ? {
          format: 'agent-continue-bridge-diagnostics',
          exportedAt: new Date().toISOString(),
          online: true,
          version: reportedBridgeVersion(d),
          generatedAt: d.generatedAt || new Date().toISOString(),
          tunnelMode: d.tunnelMode || null,
          tunnelDetail: d.tunnelDetail || null,
          tunnelHealth: d.tunnelHealth || null,
          runtime: d.runtime || null,
          summary: d.summary || null,
          doctor: d.doctor || null,
          fleet: d.fleet || null,
          officialProfile: d.officialProfile || null,
          publicEndpoint: sanitizePublicEndpointForExport(d.publicEndpoint),
          capabilities: d.capabilities || null,
          security: d.security || null,
          probeTimeline: probeLog,
          installLog: Array.isArray(d.installLog) ? d.installLog : [],
          daemonLog: Array.isArray(d.daemonLog) ? d.daemonLog : [],
          events: Array.isArray(d.events) ? d.events : [],
          audit: Array.isArray(d.audit) ? d.audit : [],
        }
      : {
          format: 'agent-continue-bridge-diagnostics',
          exportedAt: new Date().toISOString(),
          online: false,
          version: null,
          hostPermission: permitted,
          lastHello: lastHello ? { bridge: Boolean(lastHello.bridge), version: lastHello.version || null, paired: Boolean(lastHello.paired), pairingOpen: Boolean(lastHello.pairingOpen) } : null,
          probeTimeline: probeLog,
          expectedLogPaths: [
            '%USERPROFILE%\\ac.log',
            '%LOCALAPPDATA%\\AgentContinueBridge\\install.log',
            '%LOCALAPPDATA%\\AgentContinueBridge\\daemon.log',
            '%LOCALAPPDATA%\\AgentContinueBridge\\tray.log',
            '%TEMP%\\agent-continue-install.log',
          ],
        };
    payload.extension = await extensionDiagnostics();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'agent-continue-bridge-diagnostics.json';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(t('diagExportedToast'));
  }

  function setInstallPreview(cmd = '') {
    $('installGuide').hidden = true;
    $('cmdPreviewCode').textContent = cmd;
    $('cmdPreviewWrap').hidden = !cmd;
    $('step1WaitHint').textContent = '';
  }

  async function tryAutoPair() {
    if (pairingInFlight) return false;
    const stored = await chrome.storage.local.get(['acPairCode', 'acPairCreatedAt']);
    const pairCode = stored?.acPairCode;
    if (typeof pairCode !== 'string' || !pairCode) return false;
    if (Date.now() - Number(stored.acPairCreatedAt || 0) > 30 * 60 * 1000) {
      await chrome.storage.local.remove(['acPairCode', 'acPairCreatedAt']).catch(() => undefined);
      return false;
    }
    pairingInFlight = true;
    try {
      const res = await fetchBridge('/ext/pair', { method: 'POST', body: { pairCode } });
      if (res.ok && res.data?.token) {
        extToken = res.data.token;
        await chrome.storage.local.set({ acExtToken: extToken });
        await chrome.storage.local.remove(['acPairCode', 'acPairCreatedAt']);
        try { await chrome.alarms?.create?.('ac-bridge-heal', { periodInMinutes: 5 }); } catch { /* ignore */ }
        setInstallPreview();
        // The enclosing refresh owns the post-pair status read.
        return true;
      }
      if (res.status === 403) {
        void recordProbeEvent('warn', 'pair.auto_rejected', 'Pending pair code rejected (HTTP 403); cleared stale code.');
        await chrome.storage.local.remove(['acPairCode', 'acPairCreatedAt']).catch(() => undefined);
      }
      return false;
    } finally {
      pairingInFlight = false;
    }
  }

  async function probeRecoveryLadder({ explicit = false, revision }) {
    const ports = getSupportedBridgePorts(chrome?.runtime?.getManifest?.());
    let helloData = null;
    const probeHits = await Promise.all(ports.map(async p => {
      const origin = originForPort(p);
      try {
        const res = await fetch(`${origin}/readyz`, { signal: AbortSignal.timeout(450) });
        if (res.ok) return { port: p, origin };
      } catch { /* try next port */ }
      return null;
    }));
    if (revision !== statusRevision) return null;
    const firstHit = probeHits.find(Boolean) || null;
    const readyPort = firstHit?.port || null;
    const readyOrigin = firstHit?.origin || null;
    if (!readyPort) {
      recoveryLadder = { mode: 'offline', port: null, origin: null };
      lastStatus = null;
      if (explicit) {
        void recordProbeEvent('warn', 'ladder.offline', 'All loopback ports 39140-39150 offline on /readyz.');
      }
      return recoveryLadder;
    }
    selectBridgeOrigin(readyOrigin);
    activeBridgePort = readyPort;
    let statusHttp = 0;
    let statusData = null;
    if (extToken) {
      try {
        const statusRes = await fetchBridge('/ext/status', { method: 'POST', token: extToken });
        statusHttp = statusRes.status;
        statusData = statusRes.data;
      } catch { statusHttp = 0; }
    } else {
      try {
        const helloRes = await fetch(`${readyOrigin}/ext/hello`, { method: 'POST', signal: AbortSignal.timeout(500) });
        if (helloRes.ok) helloData = await helloRes.json().catch(() => null);
      } catch { /* ignore */ }
      statusHttp = 401;
    }
    if (revision !== statusRevision) return null;
    const mode = classifyRecoveryLadder({ readyzOk: true, statusHttp, statusData });
    recoveryLadder = { mode, port: readyPort, origin: readyOrigin };
    if (mode === 'l4-re-pair') {
      extToken = '';
      lastStatus = null;
      lastHello = helloData || { bridge: true, port: readyPort, paired: false };
      if (typeof clearBpConnectState === 'function') clearBpConnectState({ resetStatus: true });
      await chrome.storage.local.remove(['acExtToken', 'acBridgeHealth', 'acPairCode', 'acPairCreatedAt']).catch(() => undefined);
    } else {
      lastStatus = mode !== 'status-unverified' && statusData?.ok === true ? statusData : null;
    }
    return recoveryLadder;
  }

  async function refreshBridgeState(manualPairToken = null, {allowPair = true} = {}) {
    // A delayed response must not undo a newer refresh, pause, or revocation.
    const revision = ++statusRevision;
    const permitted = await hasHostPermission();
    if (revision !== statusRevision) return;
    hostPermissionMissing = !permitted;
    if (!permitted) {
      renderState({ unreachable: false, permissionMissing: true });
      return;
    }
    let confirmedHello = null;
    try {
      const discovery = await discoverBridgeOrigin(activeBridgePort ? { cachedPort: activeBridgePort } : {});
      if (revision !== statusRevision) return;
      if (discovery.ok && discovery.origin) {
        selectBridgeOrigin(discovery.origin);
        activeBridgePort = discovery.port;
      }
      const helloRes = discovery.ok && discovery.data
        ? { ok: true, status: discovery.status || 200, data: discovery.data }
        : { ok: false, status: discovery.status || 0, data: discovery.data || {} };
      if (!helloRes.ok || !helloRes.data?.bridge) {
        if (lastReachableState !== false) {
          lastReachableState = false;
          void recordProbeEvent('warn', 'bridge.unreachable', `Loopback probe failed on ${activeBridgeOrigin}/ext/hello (HTTP ${helloRes.status || 0}).`);
        }
        if (extToken) {
          const ladder = await probeRecoveryLadder({ revision });
          if (revision !== statusRevision || !ladder) return;
          if (ladder.mode === 'l4-re-pair') {
            renderState({ hello: lastHello, unreachable: false });
            return;
          }
          if (ladder.mode === 'l3-tunnel-down' || ladder.mode === 'status-unverified' || (ladder.mode === 'healthy' && lastStatus?.ok)) {
            renderState({ hello: lastHello || { bridge: true }, unreachable: false });
            return;
          }
        }
        renderState({ unreachable: true });
        return;
      }
      if (lastReachableState !== true) {
        lastReachableState = true;
        void recordProbeEvent('info', 'bridge.reachable', `Bridge v${helloRes.data.version || '?'} reachable (paired=${Boolean(helloRes.data.paired)}, pairingOpen=${Boolean(helloRes.data.pairingOpen)}).`);
      }
      lastHello = confirmedHello = helloRes.data;
      const pairedNow = allowPair && helloRes.data.pairingOpen && await tryAutoPair();
      if (revision !== statusRevision) return;
      if (pairedNow) stopPolling();
      if (extToken) {
        const checkedToken = extToken;
        const statusRes = await fetchBridge('/ext/status', { method: 'POST', token: checkedToken });
        if (revision !== statusRevision || checkedToken !== extToken) return;
        if (statusRes.ok && statusRes.data?.ok === true) {
          lastStatus = statusRes.data;
          const configuredChannelDown = Boolean(
            (lastStatus.officialProfile?.valid || lastStatus.publicEndpoint?.enabled || lastStatus.layers?.L3_transport?.openaiTunnel?.configured)
            && !isBridgeStatusReady(lastStatus)
          );
          recoveryLadder = isBridgeStatusReady(lastStatus)
            ? { mode: null, port: activeBridgePort, origin: activeBridgeOrigin }
            : (configuredChannelDown ? { mode: 'l3-tunnel-down', port: activeBridgePort, origin: activeBridgeOrigin } : recoveryLadder);
          await persistBridgeHealthFromStatus(lastStatus);
          if (revision !== statusRevision || checkedToken !== extToken) return;
          if (pairedNow || manualPairToken === checkedToken) {
            showToast(t('pairingSuccess'));
            void recordProbeEvent('info', pairedNow ? 'pair.auto_ok' : 'pair.manual_ok', 'Pairing verified by local Bridge status.');
            void fetchDiagLogs();
          }
          const pe = statusRes.data.publicEndpoint;
          if (pe?.enabled && pe.state === 'starting') {
            startPolling();
          } else {
            stopPolling();
          }
          renderState({ hello: helloRes.data, unreachable: false });
          return;
        }
        if (statusRes.status === 401 || (statusRes.status === 403 && (!statusRes.data?.error || statusRes.data.error === 'invalid_extension_token' || statusRes.data.error === 'invalid_ext_token'))) {
          extToken = '';
          lastStatus = null;
          revealedSecrets = null;
          lastLogsData = null;
          if (typeof clearBpConnectState === 'function') clearBpConnectState({ resetStatus: true });
          recoveryLadder = { mode: 'l4-re-pair', port: activeBridgePort || 39140, origin: activeBridgeOrigin };
          await chrome.storage.local.remove(['acExtToken', 'acBridgeHealth', 'acPairCode', 'acPairCreatedAt']).catch(() => undefined);
          if (revision !== statusRevision) return;
          renderState({ hello: helloRes.data, unreachable: false });
          return;
        }
        lastStatus = null;
        recoveryLadder = { mode: 'status-unverified', port: activeBridgePort, origin: activeBridgeOrigin };
      }
      renderState({ hello: helloRes.data, unreachable: false });
    } catch (err) {
      if (revision !== statusRevision) return;
      if (confirmedHello && extToken) {
        lastStatus = null;
        recoveryLadder = { mode: 'status-unverified', port: activeBridgePort, origin: activeBridgeOrigin };
        renderState({ hello: confirmedHello });
        return;
      }
      if (lastReachableState !== false) {
        lastReachableState = false;
        void recordProbeEvent('warn', 'bridge.offline', `Bridge offline: ${sanitizeConnectDiagString(err?.message || 'connection refused', 120)}`);
      }
      renderState({ unreachable: Boolean(extToken) });
    }
  }

  async function detectExistingBridge() {
    const granted = await requestHostPermission();
    if (!granted) {
      showToast(t('permissionDenied'), true);
      return;
    }
    const refresh = refreshBridgeState();
    const revision = statusRevision;
    await refresh;
    if (revision !== statusRevision) return;
    if (extToken && lastStatus?.ok) {
      showToast(t(isBridgePaused(lastStatus) ? 'statusPaused' : 'detectOnlineToast'));
    } else if (recoveryLadder.mode === 'status-unverified') {
      showToast(t('offlineStatusUnverifiedTitle'), true);
    } else if (lastHello?.bridge) {
      showToast(t('detectNeedPairToast'));
      $('manualPairCodeInput')?.focus();
    } else {
      showToast(t('detectOfflineToast'), true);
    }
  }

  async function submitManualPair() {
    const pairCode = $('manualPairCodeInput')?.value?.trim() || '';
    if (!pairCode) {
      if ($('manualPairFeedback')) {
        $('manualPairFeedback').textContent = t('manualPairEmptyErr');
        $('manualPairFeedback').hidden = false;
      }
      $('manualPairCodeInput')?.focus();
      return;
    }
    if (pairingInFlight) return;
    const granted = await requestHostPermission();
    if (!granted) {
      showToast(t('permissionDenied'), true);
      return;
    }
    pairingInFlight = true;
    if ($('manualPairFeedback')) $('manualPairFeedback').hidden = true;
    await chrome.storage.local.remove(['acPairCode', 'acPairCreatedAt']).catch(() => undefined);
    try {
      const res = await fetchBridge('/ext/pair', { method: 'POST', body: { pairCode } });
      if (res.ok && res.data?.token) {
        extToken = res.data.token;
        if ($('manualPairCodeInput')) $('manualPairCodeInput').value = '';
        await chrome.storage.local.set({ acExtToken: extToken });
        try { await chrome.alarms?.create?.('ac-bridge-heal', { periodInMinutes: 5 }); } catch { /* ignore */ }
        setInstallPreview();
        await refreshBridgeState(res.data.token);
        return;
      }
      const errMsg = res.data?.error || `HTTP ${res.status}`;
      void recordProbeEvent('warn', 'pair.manual_failed', `Manual pairing rejected: ${errMsg}`);
      if ($('manualPairFeedback')) {
        $('manualPairFeedback').textContent = t('manualPairFailedErr', errMsg);
        $('manualPairFeedback').hidden = false;
      }
      showToast(t('manualPairFailedErr', errMsg), true);
    } finally {
      pairingInFlight = false;
    }
  }

  function startPolling() {
    pollingRequested = true;
    if (pageSuspended || pollTimer !== null) return;
    pollTimer = setInterval(async () => {
      if (pollingRefresh || busy || pairingInFlight) return;
      pollingRefresh = true;
      try { await refreshBridgeState(); } finally { pollingRefresh = false; }
    }, 2000);
  }
  function stopPolling() {
    pollingRequested = false;
    clearPollingTimer();
  }
  function clearPollingTimer() {
    if (pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
  }

  async function copyPairInstallCommand() {
    const granted = await requestHostPermission();
    if (!granted) {
      showToast(t('permissionDenied'), true);
      return;
    }
    const pairCode = generatePairCode();
    const cmd = buildInstallCommand(pairCode);
    await chrome.storage.local.set({ acPairCode: pairCode, acPairCreatedAt: Date.now() });
    setInstallPreview(cmd);
    if (!await copyWithFeedback(cmd, 'waitPolling')) {
      $('step1WaitHint').textContent = t('copyFailed');
      void recordProbeEvent('warn', 'install.copy_failed', 'Clipboard write failed.');
      return;
    }
    $('installGuide').hidden = false;
    $('step1WaitHint').textContent = t('waitPolling');
    void recordProbeEvent('info', 'install.cmd_copied', 'Copied Win+R one-line install command to clipboard.');
    startPolling();
    void refreshBridgeState();
  }

  async function runConfigure(useEmptyRepair = false, requireTunnelDown = false) {
    const canConfigure = () => Boolean(extToken && lastStatus?.ok === true
      && !officialHold(lastStatus)
      && activeStep2Channel === 'openai' && !isBridgePaused(lastStatus));
    if (busy || !canConfigure()) return;
    const applyLimitsChecked = !useEmptyRepair && Boolean($('applyLimitsOnConnectChk')?.checked);
    if (useEmptyRepair && $('applyLimitsOnConnectChk')) {
      $('applyLimitsOnConnectChk').checked = false;
    }
    const apiKey = useEmptyRepair ? '' : $('apiKeyInput').value.trim();
    const tunnelId = useEmptyRepair ? '' : $('tunnelIdInput').value.trim();
    const profileAlias = useEmptyRepair ? '' : ($('profileAliasInput')?.value?.trim() || '');
    if (profileAlias && !/^[a-z0-9][a-z0-9_-]{0,48}$/i.test(profileAlias)) {
      showToast(t('invalidProfileAliasErr'), true);
      $('profileAliasInput')?.focus();
      return;
    }
    if (!useEmptyRepair && !apiKey && (!lastStatus?.officialProfile?.hasApiKeyRef || (profileAlias && profileAlias !== 'private-research'))) {
      showToast(t('enterKeyPrompt'), true);
      $('apiKeyInput').focus();
      return;
    }
    busy = true;
    renderState();
    showToast(useEmptyRepair ? t('repairing') : t('configuring'));
    try {
      if (useEmptyRepair) {
        await refreshBridgeState();
        if (!canConfigure() || (requireTunnelDown && readOpenAiTunnelReadiness(lastStatus) !== false)) return;
      }
      const endpoint = useEmptyRepair ? '/ext/repair' : '/ext/one-click';
      const body = useEmptyRepair ? undefined : { apiKey, tunnelId, ...(profileAlias ? { profile: profileAlias } : {}) };
      const res = await fetchBridge(endpoint, { method: 'POST', token: extToken, body });
      if (res.status === 423) {
        showToast(t('pausedActionBlocked'), true);
        await refreshBridgeState();
        await fetchDiagLogs();
        return;
      }
      if (res.data?.steps) {
        lastStatus = {
          ...(lastStatus || { ok: true }),
          officialProfile: {
            ...(lastStatus?.officialProfile || {}),
            tunnelId: res.data.tunnelId || lastStatus?.officialProfile?.tunnelId || null,
            hasApiKeyRef: res.data.ok || lastStatus?.officialProfile?.hasApiKeyRef,
            valid: res.data.ok || lastStatus?.officialProfile?.valid,
          },
          oneClick: res.data,
        };
      }
      if (res.data?.needsInput && Array.isArray(res.data.needs) && res.data.needs.includes('tunnelId')) {
        $('tunnelIdRow').hidden = false;
        $('tunnelIdInput').focus();
      }
      if (res.data?.ok) {
        // Never keep raw API key in DOM or extension storage after success
        $('apiKeyInput').value = '';
        $('tunnelIdRow').hidden = true;
        void recordProbeEvent('info', useEmptyRepair ? 'bridge.repair_ok' : 'bridge.one_click_ok', res.data.summary || 'One-click setup completed.');
        showToast((lang === 'zh_CN' && res.data.summaryZh) ? res.data.summaryZh : (res.data.summary || 'OK'));
      } else {
        void recordProbeEvent('warn', useEmptyRepair ? 'bridge.repair_warn' : 'bridge.one_click_warn', res.data?.summary || res.data?.error || 'One-click setup reported warnings.');
        showToast((lang === 'zh_CN' && res.data?.summaryZh) ? res.data.summaryZh : (res.data?.summary || res.data?.error || 'Action needed'), true);
      }
      await refreshBridgeState();
      if (!useEmptyRepair && res.ok && res.data?.ok === true && applyLimitsChecked && typeof applyUnattendedLimitsAfterConnect === 'function') {
        await applyUnattendedLimitsAfterConnect();
      }
      await fetchDiagLogs();
    } catch (err) {
      showToast(String(err?.message || err), true);
    } finally {
      const chk = $('applyLimitsOnConnectChk');
      if (chk) chk.checked = false;
      busy = false;
      renderState();
    }
  }

  async function runControlAction(pathname, body, successMsg) {
    if (!extToken || busy) return;
    ++statusRevision;
    busy = true;
    renderState();
    try {
      const res = await fetchBridge(pathname, { method: 'POST', token: extToken, body });
      if (!res.ok || !res.data?.ok) {
        showToast(res.data?.error || `HTTP ${res.status}`, true);
        return;
      }
      if (res.data.revoked) {
        extToken = '';
        lastStatus = null;
        revealedSecrets = null;
        lastLogsData = null;
        lastPublicError = '';
        userSelectedProvider = false;
        userSelectedBackup = false;
        clearBpConnectState({ resetStatus: true });
        if ($('publicWorkerSecretInput')) $('publicWorkerSecretInput').value = '';
        if ($('publicTokenInput')) $('publicTokenInput').value = '';
        if ($('backupTokenInput')) $('backupTokenInput').value = '';
        if ($('apiKeyInput')) $('apiKeyInput').value = '';
        await chrome.storage.local.remove(['acExtToken', 'acBridgeHealth', 'acPairCode', 'acPairCreatedAt']).catch(() => undefined);
        showToast(successMsg);
        await refreshBridgeState();
        return;
      }
      lastStatus = {
        ...(lastStatus || { ok: true }),
        ...(res.data.security ? { security: res.data.security } : {}),
        ...(res.data.capabilities ? { capabilities: res.data.capabilities } : {}),
        ...(res.data.layers ? { layers: res.data.layers } : {}),
      };
      showToast(successMsg);
      await refreshBridgeState();
      if ($('diagDrawer')?.open) await fetchDiagLogs();
    } catch (err) {
      showToast(String(err?.message || err), true);
    } finally {
      busy = false;
      renderState();
    }
  }

  function normalizeTailscaleEnableUrl(rawInput) {
    const text = String(rawInput || '');
    const match = /https:\/\/login\.tailscale\.com\/(?:f\/funnel|admin)[A-Za-z0-9/_?=&.%-]*/i.exec(text);
    if (!match) return '';
    const cleaned = match[0].replace(/[.,);\]'"]+$/, '');
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'login.tailscale.com') return '';
      return parsed.toString();
    } catch {
      return '';
    }
  }

  function formatPublicEndpointError(code, rawError) {
    if (code === 'invalid_public_hostname') return t('publicErrorNamedHostname');
    if (code === 'cloudflare_token_required') return t('publicErrorNamedToken');
    if (code === 'invalid_worker_relay_url') return t('publicErrorWorkerUrl');
    if (code === 'worker_relay_secret_required' || code === 'invalid_worker_relay_secret') return t('publicErrorWorkerSecret');
    if (code === 'worker_relay_auth_failed') return t('publicErrorWorkerAuth');
    if (code === 'worker_relay_quota_exceeded') return t('publicErrorWorkerQuota');
    if (code === 'backup_provider_matches_primary') return t('publicErrorBackupSame');
    if (code === 'tailscale_not_installed' || code === 'tailscale_not_signed_in') return t('publicErrorTailscale');
    if (code === 'tailscale_funnel_not_enabled') return t('publicErrorTailscaleNotEnabled');
    return String(rawError || code || 'Failed');
  }

  async function enablePublicEndpoint() {
    if (!extToken || busy) return;
    const provider = $('publicProviderSelect')?.value || 'tailscale-funnel';
    const hostname = $('publicHostnameInput')?.value?.trim() || '';
    const tokenVal = $('publicTokenInput')?.value?.trim() || '';
    const workerUrl = $('publicWorkerUrlInput')?.value?.trim() || '';
    const workerSecret = $('publicWorkerSecretInput')?.value?.trim() || '';
    const backupProvider = $('backupProviderSelect')?.value || '';
    const backupHostname = $('backupHostnameInput')?.value?.trim() || '';
    const backupCloudflareToken = $('backupTokenInput')?.value?.trim() || '';
    lastPublicError = '';
    lastTailscaleEnableUrl = '';
    if (provider === 'cloudflare-named' && !hostname) {
      lastPublicError = t('publicErrorNamedHostname');
      renderState();
      $('publicHostnameInput')?.focus();
      return;
    }
    if (provider === 'cloudflare-worker' && !workerUrl) {
      lastPublicError = t('publicErrorWorkerUrl');
      renderState();
      $('publicWorkerUrlInput')?.focus();
      return;
    }
    if (backupProvider && backupProvider === provider) {
      lastPublicError = t('publicErrorBackupSame');
      renderState();
      $('backupProviderSelect')?.focus();
      return;
    }
    if (backupProvider === 'cloudflare-named' && !backupHostname) {
      lastPublicError = t('publicErrorNamedHostname');
      renderState();
      $('backupHostnameInput')?.focus();
      return;
    }
    busy = true;
    renderState();
    showToast(t('publicStartingMsg'));
    try {
      const payload = provider === 'cloudflare-worker'
        ? { enabled: true, provider, relayUrl: workerUrl, relaySecret: workerSecret, backupProvider, backupHostname, backupCloudflareToken }
        : { enabled: true, provider, hostname, cloudflareToken: tokenVal, backupProvider, backupHostname, backupCloudflareToken };
      const res = await fetchBridge('/ext/public-endpoint', {
        method: 'POST',
        token: extToken,
        body: payload,
      });
      if (res.status === 423) {
        lastPublicError = t('pausedActionBlocked');
        showToast(lastPublicError, true);
        await refreshBridgeState();
        return;
      }
      if (!res.ok || !res.data?.ok) {
        const msg = formatPublicEndpointError(res.data?.code, res.data?.error || `HTTP ${res.status}`);
        lastPublicError = msg;
        lastTailscaleEnableUrl = normalizeTailscaleEnableUrl(res.data?.publicEndpoint?.enableUrl || res.data?.error || '');
        if (res.data?.publicEndpoint) {
          lastStatus = { ...(lastStatus || { ok: true }), publicEndpoint: res.data.publicEndpoint };
        }
        showToast(msg, true);
        return;
      }
      lastTailscaleEnableUrl = '';
      lastStatus = {
        ...(lastStatus?.layers && !res.data.layers ? { layers: lastStatus.layers } : {}),
        ...res.data,
      };
      userSelectedProvider = false;
      userSelectedBackup = false;
      const pe = res.data.publicEndpoint || {};
      if (pe.mcpUrl) {
        showToast(t('publicEnabledMsg', pe.mcpUrl));
      } else {
        showToast(t('publicStartingMsg'));
        startPolling();
      }
      if (revealedSecrets) {
        revealedSecrets = { ...revealedSecrets, mcpUrl: pe.mcpUrl || lastStatus.mcpUrl };
      }
    } catch (err) {
      lastPublicError = String(err?.message || err);
      showToast(lastPublicError, true);
    } finally {
      if ($('publicTokenInput')) $('publicTokenInput').value = '';
      if ($('publicWorkerSecretInput')) $('publicWorkerSecretInput').value = '';
      if ($('backupTokenInput')) $('backupTokenInput').value = '';
      busy = false;
      renderState();
    }
  }

  async function disablePublicEndpoint() {
    if (!extToken || busy) return;
    busy = true;
    lastPublicError = '';
    lastTailscaleEnableUrl = '';
    renderState();
    try {
      const res = await fetchBridge('/ext/public-endpoint', {
        method: 'POST',
        token: extToken,
        body: { enabled: false },
      });
      if (!res.ok || !res.data?.ok) {
        showToast(res.data?.error || `HTTP ${res.status}`, true);
        return;
      }
      lastStatus = {
        ...(lastStatus?.layers && !res.data.layers ? { layers: lastStatus.layers } : {}),
        ...res.data,
      };
      userSelectedProvider = false;
      userSelectedBackup = false;
      revealedSecrets = null;
      showToast(t('publicDisabledMsg'));
    } catch (err) {
      showToast(String(err?.message || err), true);
    } finally {
      if ($('publicWorkerSecretInput')) $('publicWorkerSecretInput').value = '';
      if ($('publicTokenInput')) $('publicTokenInput').value = '';
      if ($('backupTokenInput')) $('backupTokenInput').value = '';
      if ($('apiKeyInput')) $('apiKeyInput').value = '';
      busy = false;
      renderState();
    }
  }

  async function revealOperatorSecrets() {
    if (!extToken || busy) return;
    busy = true;
    renderState();
    try {
      const res = await fetchBridge('/ext/reveal-secrets', { method: 'POST', token: extToken });
      if (!res.ok || !res.data?.ok) {
        showToast(res.data?.error || `HTTP ${res.status}`, true);
        return;
      }
      revealedSecrets = {
        operatorPin: res.data.operatorPin || '',
        staticBearerToken: res.data.staticBearerToken || '',
        mcpUrl: res.data.mcpUrl || '',
        localMcpUrl: res.data.localMcpUrl || '',
      };
    } catch (err) {
      showToast(String(err?.message || err), true);
    } finally {
      busy = false;
      renderState();
    }
  }

  async function runBoundedSelfTest() {
    if (!extToken || busy) return;
    busy = true;
    renderState();
    showToast(t('runningSelfTestToast'));
    const requestedStatus = lastStatus;
    const requestedOrigin = activeBridgeOrigin;
    const requestedToken = extToken;
    try {
      const res = await fetchBridge('/ext/self-test', {
        method: 'POST',
        token: extToken,
        body: {
          probePublicDiscovery: isPublicEndpointActive(lastStatus?.publicEndpoint),
          verifyPauseGate: true,
        },
      });
      if (!requestedStatus || requestedStatus !== lastStatus ||
          requestedOrigin !== activeBridgeOrigin || requestedToken !== extToken) return;
      if (res.status === 409 && res.data?.error === 'self_test_already_running') {
        showToast(t('selfTestBusyToast'));
        return;
      }
      if (!res.ok || typeof res.data?.ok !== 'boolean' || !res.data.checks?.loopbackToolRoundTrip) {
        showToast(res.ok ? t('selfTestInvalidToast') : `HTTP ${res.status}`, true);
        return;
      }
      // Keep the receipt on this snapshot only. The next status poll owns its replacement.
      const { layers = lastStatus.layers, ...receipt } = res.data;
      lastStatus = { ...lastStatus, layers: {
        ...layers, L5_tools: { ...layers?.L5_tools, lastSelfTest: receipt },
      } };
      void recordProbeEvent(res.data.ok ? 'info' : 'warn', 'self_test', `Self-test ${res.data.ok ? 'passed' : 'failed'} (${res.data.totalLatencyMs ?? '--'}ms).`);
      showToast(res.data.ok ? t('selfTestPassedToast') : t('selfTestFailedToast'), !res.data.ok);
    } catch (err) {
      showToast(String(err?.message || err), true);
    } finally {
      busy = false;
      renderState();
    }
  }

  async function verifyPublicDiscovery() {
    const pe = lastStatus?.publicEndpoint;
    const endpoint = publicDiscoveryIdentity(pe);
    if (!extToken || busy || isBridgePaused(lastStatus) || !endpoint) return;
    publicDiscoveryEndpoint = endpoint;
    busy = true;
    renderState();
    if ($('publicDiscoveryStatus')) {
      $('publicDiscoveryStatus').hidden = false;
      $('publicDiscoveryStatus').textContent = t('verifyingDiscoveryMsg');
    }
    try {
      const res = await fetchBridge('/ext/self-test', {
        method: 'POST',
        token: extToken,
        body: { probePublicDiscovery: true, verifyPauseGate: false },
      });
      const disc = res.data?.checks?.publicDiscovery;
      if (res.data?.layers && lastStatus) {
        lastStatus = { ...lastStatus, layers: res.data.layers };
      }
      if (res.ok && disc?.ok && !disc.skipped) {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
        const targetDigest = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
        const confirmed = disc.targetDigest === targetDigest
          && publicDiscoveryIdentity(lastStatus?.publicEndpoint) === endpoint;
        const msg = confirmed
          ? t('discoveryReadyMsg', disc.latencyMs ?? res.data?.totalLatencyMs ?? '--')
          : t('discoveryIdentityUnverifiedMsg');
        if ($('publicDiscoveryStatus')) $('publicDiscoveryStatus').textContent = msg;
        showToast(msg, !confirmed);
      } else {
        const msg = t('discoveryFailedMsg', disc?.error || res.data?.error || `HTTP ${res.status}`);
        if ($('publicDiscoveryStatus')) $('publicDiscoveryStatus').textContent = msg;
        showToast(msg, true);
      }
    } catch (err) {
      const msg = t('discoveryFailedMsg', String(err?.message || err));
      if ($('publicDiscoveryStatus')) $('publicDiscoveryStatus').textContent = msg;
      showToast(msg, true);
    } finally {
      busy = false;
      renderState();
    }
  }

  async function copyInlineOperatorPin() {
    if (!extToken || busy) return;
    if (!revealedSecrets?.operatorPin) {
      await revealOperatorSecrets();
    }
    if (!revealedSecrets?.operatorPin) return;
    await copyWithFeedback(revealedSecrets.operatorPin, 'copiedPin');
  }

  async function copyDotHandoffPrompt() {
    const prompt = clientHandoff(lastStatus, lang);
    await copyWithFeedback(prompt, 'copiedPrompt');
  }

  async function copyCustomCliPreset(kind) {
    if (extToken && !revealedSecrets?.staticBearerToken && !busy) {
      await revealOperatorSecrets();
    }
    const mcpUrl = lastStatus?.localMcpUrl || `${activeBridgeOrigin}/mcp`;
    const token = revealedSecrets?.staticBearerToken || '';
    const text = kind === 'claude-cli'
      ? buildClaudeCliMcpCommand(mcpUrl, token)
      : buildBearerMcpSnippet(mcpUrl, token);
    await copyWithFeedback(text, kind === 'claude-cli' ? 'copiedClaudeCliToast' : 'copiedSnippet');
  }

  for (const [btnId, ch] of [['chanOpenaiBtn', 'openai'], ['chanRelayBtn', 'relay'], ['chanCliBtn', 'cli']]) {
    $(btnId)?.addEventListener('click', () => {
      activeStep2Channel = ch;
      if (ch === 'relay' && activeAssistant === 'chatgpt') activeAssistant = 'gemini';
      else if (ch === 'cli') activeAssistant = 'custom-mcp';
      else if (ch === 'openai' && activeAssistant !== 'chatgpt') activeAssistant = 'chatgpt';
      renderState();
    });
  }
  $('jumpToPublicRelayBtn')?.addEventListener('click', () => {
    activeAssistant = activeAssistant === 'claude' ? 'claude' : 'gemini';
    renderState();
    $('publicEndpointCard')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  });
  $('jumpToCustomMcpBtn')?.addEventListener('click', () => {
    activeAssistant = 'custom-mcp';
    renderState();
    $('guideCustomMcp')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  });
  $('switchToPublicOauthBtn')?.addEventListener('click', () => {
    activeStep2Channel = 'relay';
    activeAssistant = 'gemini';
    renderState();
    $('publicEndpointCard')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  });
  $('copyTailscaleWingetBtn')?.addEventListener('click', async () => {
    await copyWithFeedback('winget install Tailscale.Tailscale', 'wingetCopiedToast');
  });
  $('runSelfTestBtn')?.addEventListener('click', () => { void runBoundedSelfTest(); });
  $('verifyPublicDiscoveryBtn')?.addEventListener('click', () => { void verifyPublicDiscovery(); });
  $('generateWorkerSecretBtn')?.addEventListener('click', () => {
    const secret = generateWorkerSecretString();
    if ($('publicWorkerSecretInput')) {
      $('publicWorkerSecretInput').value = secret;
      $('publicWorkerSecretInput').focus();
    }
    showToast(t('workerSecretGeneratedToast'));
  });
  $('copyGeminiPinBtn')?.addEventListener('click', () => { void copyInlineOperatorPin(); });
  $('copyClaudePinBtn')?.addEventListener('click', () => { void copyInlineOperatorPin(); });
  $('copyGeminiPromptBtn')?.addEventListener('click', () => { void copyDotHandoffPrompt(); });
  $('copyClaudePromptBtn')?.addEventListener('click', () => { void copyDotHandoffPrompt(); });
  $('copyClaudeCliCmdBtn')?.addEventListener('click', () => { void copyCustomCliPreset('claude-cli'); });
  $('copyIdeJsonPresetBtn')?.addEventListener('click', () => { void copyCustomCliPreset('ide-json'); });

  for (const btnId of ['tabChatgpt', 'tabGemini', 'tabClaude', 'tabCustomMcp']) {
    $(btnId)?.addEventListener('click', () => {
      const next = $(btnId)?.dataset?.assistant;
      if (!next) return;
      activeAssistant = next;
      if (next === 'gemini' || next === 'claude') activeStep2Channel = 'relay';
      else if (next === 'custom-mcp') activeStep2Channel = 'cli';
      else if (next === 'chatgpt') activeStep2Channel = 'openai';
      renderState();
    });
  }
  $('publicProviderSelect')?.addEventListener('change', () => {
    userSelectedProvider = true;
    lastPublicError = '';
    lastTailscaleEnableUrl = '';
    renderState();
  });
  $('backupProviderSelect')?.addEventListener('change', () => {
    userSelectedBackup = true;
    lastPublicError = '';
    lastTailscaleEnableUrl = '';
    renderState();
  });
  $('enablePublicEndpointBtn')?.addEventListener('click', () => { void enablePublicEndpoint(); });
  $('enableOptionalSitesConnect')?.addEventListener('click', async () => {
    const targetAssistant = activeAssistant;
    if (targetAssistant !== 'gemini' && targetAssistant !== 'claude') return;
    const origin = OPTIONAL_SITE_PATTERNS[targetAssistant];
    if (!origin || typeof chrome === 'undefined' || typeof chrome.permissions?.request !== 'function') {
      showToast(t('optSiteUnavailable'), true);
      return;
    }
    try {
      const granted = (await chrome.permissions.request({ origins: [origin] })) === true;
      optionalSitePerms[targetAssistant] = granted;
      if (granted) {
        await chrome.runtime?.sendMessage?.({ type: 'SYNC_OPTIONAL_SITE_SCRIPTS' })?.catch?.(() => undefined);
        showToast(t(targetAssistant === 'gemini' ? 'optSiteGrantedGeminiToast' : 'optSiteGrantedClaudeToast'));
      } else {
        showToast(t('optSiteDeniedToast'), true);
      }
      renderState();
    } catch (err) {
      showToast(String(err?.message || err), true);
    }
  });
  $('disablePublicEndpointBtn')?.addEventListener('click', () => { void disablePublicEndpoint(); });
  $('copyPublicMcpUrlBtn')?.addEventListener('click', async () => {
    const val = $('publicMcpUrlCode')?.textContent?.trim();
    if (!val || val === '--') return;
    await copyWithFeedback(val, 'copiedPublicUrl');
  });
  $('copyBackupMcpUrlBtn')?.addEventListener('click', async () => {
    const val = $('backupMcpUrlCode')?.textContent?.trim();
    if (!val || val === '--') return;
    await copyWithFeedback(val, 'copiedBackupUrl');
  });
  $('copyLocalMcpUrlBtn')?.addEventListener('click', async () => {
    const val = $('localMcpUrlCode')?.textContent?.trim();
    if (!val || val === '--') return;
    await copyWithFeedback(val, 'copiedLocalUrl');
  });
  $('revealSecretsBtn')?.addEventListener('click', () => { void revealOperatorSecrets(); });
  $('hideSecretsBtn')?.addEventListener('click', () => {
    revealedSecrets = null;
    renderState();
  });
  $('copyOperatorPinBtn')?.addEventListener('click', async () => {
    if (!revealedSecrets?.operatorPin) return;
    await copyWithFeedback(revealedSecrets.operatorPin, 'copiedPin');
  });
  $('copyBearerSnippetBtn')?.addEventListener('click', async () => {
    const snippet = $('bearerConfigSnippet')?.textContent;
    if (!snippet) return;
    await copyWithFeedback(snippet, 'copiedSnippet');
  });

  $('toggleComputerUseBtn')?.addEventListener('click', () => {
    const cur = reportedDesktopScope(lastStatus);
    if (cur === null || busy) return;
    const next = !cur;
    void runControlAction('/ext/scope', { computerUseEnabled: next }, next ? t('cuEnabledMsg') : t('cuDisabledMsg'));
  });
  $('togglePauseBtn')?.addEventListener('click', () => {
    const isPaused = isBridgePaused(lastStatus);
    void runControlAction(isPaused ? '/ext/resume' : '/ext/pause', undefined, isPaused ? t('resumedMsg') : t('pausedMsg'));
  });
  $('revokeBtn')?.addEventListener('click', () => {
    void runControlAction('/ext/revoke', undefined, t('revokedMsg'));
  });

  $('themeToggle')?.addEventListener('click', async () => {
    const next = resolveEffectiveDark(uiTheme) ? 'light' : 'dark';
    applyConnectTheme(next);
    await chrome.storage.local.set({ uiTheme: next }).catch(() => undefined);
  });
  document.querySelectorAll('[data-accent-pick]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.accentPick;
      if (!next) return;
      applyConnectAccent(next);
      await chrome.storage.local.set({ uiAccent }).catch(() => undefined);
    });
  });
  $('langToggle').addEventListener('click', async () => {
    lang = lang === 'zh_CN' ? 'en' : 'zh_CN';
    await chrome.storage.local.set({ uiLanguage: lang }).catch(() => undefined);
    applyStaticCopy();
  });
  async function downloadCmdFallback(ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    const granted = await requestHostPermission();
    if (!granted) {
      showToast(t('permissionDenied'), true);
      return;
    }
    const pairCode = generatePairCode();
    const cmd = buildInstallCommand(pairCode);
    await chrome.storage.local.set({ acPairCode: pairCode, acPairCreatedAt: Date.now() });
    setInstallPreview(cmd);
    try {
      const scriptBody = buildCmdInstallerScript(pairCode);
      const blob = new Blob([scriptBody], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'install-agent-continue-bridge.cmd';
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch {
      $('step1WaitHint').textContent = t('cmdDownloadFailed');
      showToast(t('cmdDownloadFailed'), true);
      void recordProbeEvent('warn', 'install.download_failed', 'Could not request download.');
      return;
    }
    $('step1WaitHint').textContent = t('cmdDownloadRequested');
    showToast(t('cmdDownloadRequested'));
    void recordProbeEvent('info', 'install.download_requested', 'Requested installer download.');
    startPolling();
    void refreshBridgeState();
  }

  $('copyInstallBtn').addEventListener('click', () => { void copyPairInstallCommand(); });
  $('cmdFallbackLink')?.addEventListener('click', ev => { void downloadCmdFallback(ev); });
  $('detectBridgeBtn')?.addEventListener('click', () => { void detectExistingBridge(); });
  $('submitManualPairBtn')?.addEventListener('click', () => { void submitManualPair(); });
  $('repairCopyCmdBtn').addEventListener('click', () => { void copyPairInstallCommand(); });
  $('ladderProbeBtn')?.addEventListener('click', async () => {
    const revision = ++statusRevision;
    await probeRecoveryLadder({ explicit: true, revision });
    if (revision !== statusRevision) return;
    renderState({ unreachable: recoveryLadder.mode === 'offline' });
    if (recoveryLadder.mode === 'l4-re-pair') showToast(t('detectNeedPairToast'));
    else if (recoveryLadder.mode === 'offline') showToast(t('detectOfflineToast'), true);
    else if (recoveryLadder.mode === 'status-unverified') showToast(t('offlineStatusUnverifiedTitle'), true);
    else showToast(t(isBridgePaused(lastStatus) ? 'statusPaused' : 'detectOnlineToast'));
  });
  $('ladderRePairBtn')?.addEventListener('click', () => {
    if ($('existingBridgeRepairBox')) $('existingBridgeRepairBox').hidden = false;
    $('manualPairCodeInput')?.focus();
    $('existingBridgeRepairBox')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  });
  $('ladderHealTunnelBtn')?.addEventListener('click', () => { void runConfigure(true, true); });
  $('ladderOpenLogsBtn')?.addEventListener('click', () => {
    if ($('diagDrawer')) {
      $('diagDrawer').open = true;
      $('diagDrawer').scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  });
  $('configureBtn').addEventListener('click', () => { void runConfigure(false); });
  $('repairBtn').addEventListener('click', () => { void runConfigure(true); });
  $('bpConnectPreviewBtn')?.addEventListener('click', () => { void previewConnectBrowserLimits(); });
  $('bpConnectApplyBtn')?.addEventListener('click', () => { void applyConnectBrowserLimits(); });
  $('bpConnectRollbackBtn')?.addEventListener('click', () => { void rollbackConnectBrowserLimits(); });
  $('bpConnectRetryBtn')?.addEventListener('click', () => {
    bpConnectUnavailable = false;
    bpStatusContextKey = '';
    bpStatusBackoffKey = '';
    bpStatusRetryAfter = 0;
    void refreshBpConnectStatus();
  });
  $('bpConnectCancelRollbackBtn')?.addEventListener('click', () => {
    bpPendingRollbackSnapshotId = null;
    setBpConnectStatusLine('');
    renderBrowserLimitsBox();
  });
  function syncDiagnosticPolling() {
    const isOpen = !pageSuspended && !document.hidden && $('diagDrawer')?.open;
    if (isOpen) {
      if (diagPollTimer !== null) return;
      void refreshExtensionLine();
      renderDiagLogs(lastLogsData);
      void fetchDiagLogs();
      diagPollTimer = setInterval(() => {
        if (!pageSuspended && !document.hidden && $('diagDrawer')?.open) void fetchDiagLogs();
      }, 5000);
    } else if (diagPollTimer !== null) {
      clearInterval(diagPollTimer);
      diagPollTimer = null;
    }
  }
  $('diagDrawer')?.addEventListener('toggle', syncDiagnosticPolling);
  document.addEventListener('visibilitychange', syncDiagnosticPolling);
  for (const [btnId, mode] of [['diagFilterAll', 'all'], ['diagFilterWarn', 'warn'], ['diagFilterSystem', 'system']]) {
    $(btnId)?.addEventListener('click', () => {
      diagFilterMode = mode;
      renderDiagLogs(lastLogsData);
    });
  }
  $('diagSearchInput')?.addEventListener('input', event => {
    diagSearchQuery = String(event.target?.value || '').trim();
    renderDiagLogs(lastLogsData);
  });
  $('copyDiagSummaryBtn')?.addEventListener('click', async () => {
    await copyWithFeedback(buildDiagSummaryMarkdown(await extensionDiagnostics()), 'diagCopiedSummaryToast');
  });
  $('refreshDiagLogsBtn')?.addEventListener('click', async () => {
    void refreshExtensionLine();
    const loadedLogs = await fetchDiagLogs();
    showToast(loadedLogs ? t('diagRefreshedToast') : t('diagExportUnavailable'), !loadedLogs);
  });
  $('exportDiagLogsBtn')?.addEventListener('click', () => { void exportDiagLogs(); });
  window.addEventListener('pagehide', () => {
    pageSuspended = true;
    clearTimeout(readDeadline);
    readDeadline = null;
    ++statusRevision;
    diagFlight = null;
    if (typeof clearBpConnectState === 'function') clearBpConnectState({ resetStatus: false });
    clearPollingTimer();
    syncDiagnosticPolling();
    for (const entry of bannerResizeObservers) {
      try { entry.observer.disconnect(); } catch {}
    }
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted || !pageSuspended) return;
    pageSuspended = false;
    for (const entry of bannerResizeObservers) {
      try {
        entry.observer.observe(entry.art);
        entry.measure();
        entry.draw();
      } catch {}
    }
    if (lastStatus) renderState();
    if (pollingRequested) startPolling();
    syncDiagnosticPolling();
  });
  $('copyTunnelIdBtn').addEventListener('click', async () => {
    const tid = $('step3TunnelId').textContent.trim();
    if (!tid || tid === '--') return;
    await copyWithFeedback(tid, 'copiedTunnelId');
  });
  $('openChatGptBtn').href = CHATGPT_CONNECTORS_URL;
  $('copyDotPromptBtn').addEventListener('click', () => { void copyDotHandoffPrompt(); });
  $('connectUpdateApplyBtn')?.addEventListener('click', async () => {
    if (extUpdateBusy || typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return;
    extUpdateBusy = true;
    renderConnectUpdateBanner();
    showToast(t('connectUpdateApplyingToast'));
    try {
      const res = await chrome.runtime.sendMessage({ type: 'APPLY_EXTENSION_UPDATE' });
      if (!res?.ok) {
        showToast(t('connectUpdateFailedToast', res?.error || 'failed'), true);
        return;
      }
      extUpdateState = res.state || {
        ...(extUpdateState || {}),
        appliedVersion: res.appliedVersion || extUpdateState?.latestVersion || null,
        reloadRequired: true,
        canAutoApply: false,
      };
      renderConnectUpdateBanner();
      const reloadRes = await chrome.runtime.sendMessage({ type: 'RELOAD_EXTENSION_FOR_UPDATE' });
      if (!reloadRes?.ok && reloadRes?.error === 'send_in_progress') {
        showToast(t('connectUpdateSendInProgress'), true);
      }
    } catch (err) {
      showToast(t('connectUpdateFailedToast', String(err?.message || 'failed')), true);
    } finally {
      extUpdateBusy = false;
      renderConnectUpdateBanner();
    }
  });
  $('connectUpdateReloadBtn')?.addEventListener('click', async () => {
    if (extUpdateBusy || typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return;
    extUpdateBusy = true;
    renderConnectUpdateBanner();
    try {
      const res = await chrome.runtime.sendMessage({ type: 'RELOAD_EXTENSION_FOR_UPDATE' });
      if (!res?.ok && res?.error === 'send_in_progress') {
        showToast(t('connectUpdateSendInProgress'), true);
      }
    } catch (err) {
      showToast(t('connectUpdateFailedToast', String(err?.message || 'failed')), true);
    } finally {
      extUpdateBusy = false;
      renderConnectUpdateBanner();
    }
  });

  let permissionRevision = 0;
  async function syncHostPermission(change, removed) {
    if (!change?.origins?.some(origin => typeof origin === 'string' &&
      /^(?:http|\*):\/\/127\.0\.0\.1(?::[0-9]+)?\/|^<all_urls>$/.test(origin))) return;
    const permissionRead = ++permissionRevision;
    // Invalidate in-flight reads before waiting for the browser's permission snapshot.
    if (removed) {
      ++statusRevision;
      diagFlight = null;
      hostPermissionMissing = true;
      renderState();
    }
    const revision = statusRevision;
    const permitted = await hasHostPermission();
    if (permissionRead !== permissionRevision || revision !== statusRevision || hostPermissionMissing === !permitted) return;
    hostPermissionMissing = !permitted;
    renderState();
  }

  if (typeof chrome !== 'undefined') {
    const refreshPermissions = (change, removed) => {
      void syncHostPermission(change, removed);
      refreshVisibleExtensionLine();
      void refreshOptionalSitePermissions();
    };
    chrome.permissions?.onAdded?.addListener?.(change => refreshPermissions(change, false));
    chrome.permissions?.onRemoved?.addListener?.(change => refreshPermissions(change, true));
    chrome.storage?.onChanged?.addListener?.((changes, area) => {
      if (area !== 'local') return;
      if (Object.hasOwn(changes, 'uiTheme')) {
        applyConnectTheme(changes.uiTheme.newValue);
      }
      if (Object.hasOwn(changes, 'uiAccent')) {
        applyConnectAccent(changes.uiAccent.newValue);
      }
      if (Object.hasOwn(changes, 'uiLanguage')) {
        lang = resolveConnectLocale(changes.uiLanguage.newValue, navigator.language);
        applyStaticCopy();
      }
      if (Object.hasOwn(changes, 'acExtUpdateState')) {
        extUpdateState = changes.acExtUpdateState.newValue && typeof changes.acExtUpdateState.newValue === 'object'
          ? changes.acExtUpdateState.newValue
          : null;
        renderConnectUpdateBanner();
      }
    });
  }

  (async () => {
    const stored = await chrome.storage.local.get(['uiLanguage', 'uiTheme', 'uiAccent', 'acExtToken', 'acPairCode', 'acConnectProbeLog', 'acExtUpdateState']).catch(() => ({}));
    lang = resolveConnectLocale(stored?.uiLanguage, navigator.language);
    uiTheme = ['system', 'light', 'dark'].includes(stored?.uiTheme) ? stored.uiTheme : 'light';
    uiAccent = ['ikb', 'safety-orange', 'lemon-green', 'lemon'].includes(stored?.uiAccent) ? stored.uiAccent : 'ikb';
    if (typeof stored?.acExtToken === 'string') extToken = stored.acExtToken;
    if (Array.isArray(stored?.acConnectProbeLog)) probeLog = stored.acConnectProbeLog.slice(-40);
    if (stored?.acExtUpdateState && typeof stored.acExtUpdateState === 'object') extUpdateState = stored.acExtUpdateState;
    applyStaticCopy();
    mountAssistantBanners();
    renderDiagLogs(null);
    await Promise.all([refreshBridgeState(), refreshOptionalSitePermissions()]);
    if (typeof stored?.acPairCode === 'string' && stored.acPairCode && (!extToken || !lastStatus?.ok)) {
      startPolling();
    }
  })();
}

if (typeof document !== 'undefined' && document.getElementById('copyInstallBtn')) {
  initConnectPage();
}
