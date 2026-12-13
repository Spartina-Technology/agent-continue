# 给接手同事的入口

先读 [5.9.2 候选交接与验收清单](./2026-12-12-v5.9.2-HANDOFF.zh-CN.md)，再看[测试边界](../../VALIDATION.md)。从最新的 `main` 接手，先检查运行、选中和开机配置。旧机有冲突时不要借验收重装、重绑或扩大授权。合并源码不代表客户端已实际连接、设备已升级或商店已发布。

先在可信源码根目录运行 `node bridge/windows-bridge-cli.mjs review-install --summary zh`。旧设备也能用；新版 Bridge 另有「核对本机安装」。遇到配置差异，保留已有绑定。下一项是匹配真实只读回执，不是重复实现核对页。

## 历史交接（2026-12-06 · v3.8.3）

请先读 [v3.8.3 开发与交接文档](./2026-12-06-v3.8.1-HANDOFF.zh-CN.md)。当前已同步推进 **`cd30c38`**（`v3.8.1`）、**`d050563`**（无限推进模式、隧道自愈/409 门禁、Edge/Firefox 三端原生宿主支持）与 **`v3.8.3`（多独立账号并行隧道集群 Multi-Tunnel Fleet + 自适应防坍缩注入加速 + Dot 复合底栏发送识别 + 零写入预提交防误锁 + 冻结标签无损保活）**。

历史背景与规范参考：

1. [v3.8.1+ 最新交接总结](./2026-12-06-v3.8.1-HANDOFF.zh-CN.md)（无限接管、嵌套 Portal 弹窗修复、Continue/Retry 恢复、隧道 `runtimes connect` 防覆盖与 Chrome/Edge/Firefox 三端桥接）
2. [v3.7.0 技术交接](./2026-12-03-v3.7.0-HANDOFF.md) 与 [v3.7.0 设计文档](../DESIGN-v3.7.0-ONE-CLICK-TUNNEL-SETUP.md)（实机 `autoAllow` 弹窗放行与一键 Windows MCP/SSH/Entra ID SID 修复）
3. [Windows 与定时续办交接清单](./2026-12-03-WINDOWS-AND-SCHEDULER-HANDOFF.zh-CN.md)
4. [v3.6.7 技术记录](./2026-12-02-v3.6.7-HANDOFF.md)、[v3.6.6 性能根因交接](./2026-12-02-v3.6.6-HANDOFF.md) 与 [v3.6.5 Observer/Telemetry 交接](./2026-12-02-v3.6.5-HANDOFF.md)
5. [docs/DEVELOPMENT-SETUP.md](../DEVELOPMENT-SETUP.md)、[实际验收口径](../RUNTIME-ACCEPTANCE.md)、[CONTRIBUTING.md](../../CONTRIBUTING.md) 与 [CHANGELOG.md](../../CHANGELOG.md)

## 本地开发与预览边界

按[开发环境说明](../DEVELOPMENT-SETUP.md)配置隔离环境。仓库根目录临时加载仅用于开发调试；正式验收与跨端校验须测试真实打包产物（Chrome/Edge/Firefox）并保留清晰的操作边界。更新 `%LOCALAPPDATA%\AgentContinue\app\` 时注意保护运行中的 `official-runtime*.json`、`state/` 与在途 `tunnel-client` 进程。

## 历史进展与兼容性约束（v3.8.1+）

1. **无限制 Agent Continue 推进引擎（`config.js` / `background.js` / `adapter.js` / `content.js` / `popup.*`）**：
   - 新增默认关闭的 `unlimitedTakeover` 与 `autoContinueGeneration`，以及一键启用按钮 `#enableUnlimitedMode`（同时开启无限发送、清空停止标记、自动授权常规权限、无限接管与继续生成/错误重试）。
   - `takeoverCapReached` 解除连续 3 次接管硬暂停上限，同时保留 `lastTakeoverToken` 同回复去重；`checkAndHandleGenerationRecovery` 在有真实错误上下文或 `Continue generating` 时自动续推（健康输出下的 `Regenerate` 绝不误触）。
   - `adapter.js` `leafDialogMatches` 与 `overlappingBackdropModal` 修复嵌套 Portal `[role="dialog"]` 误阻塞；`content.js` 支持 `250ms` `bypassMinGap` 重扫与 `background.js` `350ms` 跟进扫描；`verifiedTopDocuments` 解决 Edge/Chrome/Firefox SPA `pushState` `page-mismatch`。

2. **打通 Tunnel 与三端原生桥接（`runtime-diagnostics.mjs` / `device-native-host.mjs` / `browser-wake-registration.mjs` / `devices.*`）**：
   - `resolveOfficialClientCandidate` 自愈损坏/移动的 `clientPath`；`controlOfficialRuntime('repair')` 透传 `MCP_STDIO_SEND_INITIALIZED_NOTIFICATION=true`，并在 `tunnel-client runtimes connect` 剥离自定义 YAML 字段时原子恢复原已验证字节，防止 `profileSha256` 漂移。
   - 新增只读 `official-mcp-tools` 与 `#checkOfficialMcpTools` 按钮观测 `409` 初始化开关与已发现 MCP 工具列表（**绝不自动轮询调用**）。
   - 补齐 Chrome、Edge（`syncEdgeNativeHost`）与 Firefox（`syncFirefoxNativeHost` + `firefoxWakeLayout` + `isFirefoxWakeArgs`）原生桥接；修改 `native/desktop-commander/` 后务必重新运行 `prepareCompatibilityPayload()` 同步 `native/bootstrap/payload/` 与 `payload-manifest.json`。
   - **多独立账号并行隧道集群（`official-tunnels.json` / `readOfficialTunnelFleet` / `controlOfficialTunnelAlias`）**：按 `--profile <alias>` 隔离每个独立账号的 `tunnel-client` 进程检查与停启，支持 `adopt` / `repair` / `revoke` / `provision` / `recover-all`、系统登录与浏览器唤醒集群拉起（`OFFICIAL_FLEET_AUTO_REPAIR_KEY`），且严格拒绝非 `file:`/`env:` 密钥引用（`devices.*` 打开页面零自动探针）。

3. **安全与协议硬边界**：
   - `DEFAULT_CONFIG` 安全 Opt-in 项（`autoAllow`、`autoAuthorizeTakeover`、`unlimitedTakeover`、`autoContinueGeneration`）默认必须保持 `false`；真实 CAPTCHA 与未授权 OAuth 必须暂停。
   - 短期 `styleCache` / `overlayRoots` **严禁跨 `await` 复用**；`delivery-diagnostics.js` 与 `activity-export.js` 保持 Schema 7；`package.json` 版本保持 `0.3.0`。
   - 绝不提交 `native/dev/*.pem`、`private/` 或本机私有运行态目录。

4. **下一阶段优先事项**：
   - 在 Chrome、Edge、Firefox 实机环境下长周期实测无限推进与三端原生隧道协同。
   - 如需统一单目录安装，清理分立测试唤醒目录并在新安装下验证 `device_control` + `device_wake` + `official-startup` 状态一致性。
   - 按需启用本机 Windows `ssh-agent` 服务以完成 `research_ssh` 直连验收，确认无误后推进多端版本号提升与 GitHub Release 发版（CI 已内置 Chrome/Edge/Firefox 打包与无头加载校验）。
