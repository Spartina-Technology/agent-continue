
## CI Runner 治理（2026-12-21 Owner 批准）

- GitHub Actions 计算任务默认且必须运行在公司 Self-hosted Runner（`runs-on: [self-hosted, linux, x64]`）。
- 不得引入 `ubuntu-latest` / `windows-latest` / `macos-latest` 等 GitHub-hosted Runner，除非获得 Owner 明确批准并记录于组织 `.github` 仓库 `CI-RUNNER-GOVERNANCE.md` 例外清单。
- 修改 `.github/workflows/` 前必须先阅读 `CI-RUNNER-GOVERNANCE.md`。
- Runner 离线/忙碌时作业排队等待并报告，严禁切换 hosted runner 逃避等待。
- 带生产密钥的作业不得在共享主机执行；使用隔离 Runner（jinhong-isolated）或 Owner 批准环境。
- 不得删除测试、关闭 CI 或伪造成功状态。
