# Agent Continue Documentation Index (`v6.7.0`)

**Maintainers:** [5.11.0 Cross-Device & Task Continuity handoff (中文)](handoffs/2026-12-14-v5.11.0-CROSS-DEVICE.zh-CN.md) · [Forge Interface Contract](FORGE-INTERFACE.md) · [English overview](DEVELOPMENT-HANDOFF.md) · [Validation](../VALIDATION.md). See the [v6.7.0 release](https://github.com/Spartina-Technology/agent-continue/releases/tag/v6.7.0) for downloads. Check the installed extension and running Bridge separately.

This index separates **current user & operator guides** from **historical engineering design archives**. Start with `README.md` if you are brand new, `TROUBLESHOOTING.md` if a layer fails after a reboot, or `ENGINEERING-BLOG.md` to trace the architecture visually.

---

## 1. Active `v6.7.0` User & Operator Guides

| Guide | Purpose |
| :--- | :--- |
| [`../README.md`](../README.md) · [`../README.zh-CN.md`](../README.zh-CN.md) | Dual-product overview (Browser Scheduler + Windows MCP Bridge), `18 Core + 8 CU = 26 Tools`, quick start, and local agent install prompt |
| [`../LOAD-UNPACKED.md`](../LOAD-UNPACKED.md) | Installing unpacked Chrome / Edge builds and Firefox 140.0+ (`switch-manifest.mjs`) |
| [`ASSISTANTS.md`](ASSISTANTS.md) · [`FORGE-INTERFACE.md`](FORGE-INTERFACE.md) | Multi-tab scheduling and connections for **ChatGPT / Your Dot**, **Google Gemini**, **Anthropic Claude**, CLI/IDE hosts (`mcpServers`), universal `taskId` receipts, `create_only` reversible delivery, and continuity diagnostics. v6.7.0 Supervisor/auto-update behavior is documented in the root README. |
| [`TROUBLESHOOTING.md`](TROUBLESHOOTING.md) | 6-layer (`L1`–`L6`) fault isolation, `/ext/self-test`, `401/403/404/409/423/429/1033` repair matrix, Fake-IP & VPN split-tunnel guidance |
| [`../bridge/README.md`](../bridge/README.md) | Standalone Windows Bridge setup, Streamable HTTP + OAuth 2.1, and `windows-bridge-cli.mjs` commands |
| [`../skills/agent-continue-local-ops/SKILL.md`](../skills/agent-continue-local-ops/SKILL.md) | Reusable Agent Skill for operating cleanly inside user-approved Windows + SSH bridge boundaries |
| [`SPARTINA-MCP-FEDERATION.md`](SPARTINA-MCP-FEDERATION.md) | Control-plane separation, custom Workers relay subdomain (`bridge.<your-domain>` / `PUBLIC_ORIGIN`), `v5.13.0` opt-in local/LAN MCP federation & Windows CUA upgrades |
| [`ENGINEERING-BLOG.md`](ENGINEERING-BLOG.md) · [`ENGINEERING-BLOG.zh-CN.md`](ENGINEERING-BLOG.zh-CN.md) | [Five-chat scheduling example](figures/agent-continue-scheduler.svg), client read checks, v5.13.0 history and editable Draw.io [architecture](figures/agent-continue-architecture.drawio), [transport recovery](figures/agent-continue-transport-recovery.drawio), and [L1–L6 self-test](figures/agent-continue-l1-l6-selftest.drawio) diagrams |
| [`../PRIVACY.md`](../PRIVACY.md) · [`../SECURITY.md`](../SECURITY.md) | Data handling, `schema 8` disclosures, `mcp-security.mjs` path/shell guards, Kill Switch, and vulnerability reporting |
| [`STORE-LISTING.en.md`](STORE-LISTING.en.md) · [`CWS-PURE-LISTING.en.md`](CWS-PURE-LISTING.en.md) | Current v6.7.0 review source plus the historical v5.9.0 single-purpose listing copy |
| [`COMPOSER-PRIORITY.md`](COMPOSER-PRIORITY.md) · [`FILE_FORMATS.md`](FILE_FORMATS.md) · [`ROADMAP.md`](ROADMAP.md) | Prepared-text submission rules, offline PDF.js/DOCX limits, and the historical `v5.9.0` roadmap baseline |

---

## 2. Architecture, Acceptance & Historical Design Archive

These files document specific design milestones, incident postmortems, and Windows acceptance boundaries for contributors and reviewers:

- **Security & Runtime Specs:** `WINDOWS-DIRECT-TUNNEL-SSH-ARCHITECTURE.md`, `WINDOWS-TUNNEL-SSH-SECURITY.md`, `PERFORMANCE-ENGINE-OPTIMIZATION.md`, `SCHEDULER-QUEUE-LOGIC.md`
- **Acceptance & Packaging Verification:** `RUNTIME-ACCEPTANCE.md`, `WINDOWS-PREVIEW-START.md`, `WINDOWS-PREVIEW-PRIVACY.md`, `WINDOWS-ADMIN-CONTROL-COMPLETION-DESIGN.md`, `INSTALL-DESIGN.md`, `INSTALL-IMPLEMENTATION.md`, `DEVELOPMENT-SETUP.md`, `DEVELOPMENT-HANDOFF.md`
- **Historical Versioned Milestones (Retained for Audit Provenance):** `DESIGN-v3.1.0-*` through `DESIGN-v6.6.0-*`, `TUNNEL-BRINGUP-CASE-STUDY.md`, `WINDOWS-RECOVERY-20261117.md`, `CONTINUATION-20261116.md`, `incidents/`, `receipts/`, `reviews/`, `plans/`
