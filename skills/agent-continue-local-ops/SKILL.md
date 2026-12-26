---
name: agent-continue-local-ops
description: Operating over an authorized Agent Continue v6.7.0 Windows + OpenSSH MCP Bridge cleanly within user-approved workspace and security boundaries. Use when connected to agent-continue-windows-full-mcp (18 Core + 8 Toggleable Computer Use = 26 Tools) to run PowerShell, file edits, interactive build processes, SSH Jump clusters, or opt-in GUI checks safely.
---

# Agent Continue Local Ops (`v6.7.0`)

This skill defines the discipline for AI coding and research agents operating through an authorized **Agent Continue v6.7.0** Windows Bridge (`openai/tunnel-client v0.0.22` stdio or MCP `2025-11-25` Streamable HTTP).

## 1. Respect the Dual-Transport & Kill-Switch Contract

- **Check health without altering secrets:** Run `echo` and `windows_status` first to confirm bridge version (`6.7.0`), active port (`127.0.0.1:39140..39150`), and target workspace before heavy commands.
- **Honor `423 bridge_paused`:** If any call returns HTTP `423` with `bridge_paused`, STOP immediately. The user engaged the physical System Tray / `/ui` Kill Switch; never try alternate paths or retry around the block.
- **Honor hidden Computer Use:** When **Computer Use** is disabled in `bridge-policy.json`, the 8 GUI tools (`desktop_screenshot`, `desktop_list_windows`, `desktop_focus_window`, `desktop_ui_tree`, `desktop_mouse`, `desktop_keyboard`, `desktop_clipboard`, `desktop_browser_open`) are intentionally hidden (`18` tools remain). Ask the user to enable Computer Use rather than simulating GUI input through PowerShell.
- **Never read or expose bridge secrets:** `mcp-security.mjs` blocks `.ssh` private keys, browser `Login Data`/`Cookies`, `.aws/credentials`, `operator-pin.txt`, `worker-relay-secret.txt`, `cloudflared-token.txt`, `local-control-token.txt`, and `secrets/`. Never attempt to locate or print secrets.

## 2. Exact 26-Tool Selection Rules (`18 Core + 8 Toggleable CU`)

| Task | Preferred Tools | Discipline |
| :--- | :--- | :--- |
| **Diagnostics / Health** | `echo`, `windows_status`, `tunnel-client doctor --json` | Read-only verification first; check `/readyz` & non-secret status fields. |
| **PowerShell / Builds** | `windows_powershell` (short runs) · `start_process` + `read_process_output` (long runs) | Set tight `timeout_ms`; never leave orphaned background loops; clean up via `kill_process` when done. |
| **File Read & Edit** | `read_file`, `search_files`, `list_directory`, `edit_file`, `write_file` | Prefer targeted `edit_file` over blind rewrites; stay strictly inside the user-approved workspace/repository paths. |
| **Remote Linux / GPU** | `ssh_exec`, `research_ssh` (`~/.ssh/config` `BatchMode + -J`) | Treat SSH targets strictly as user-configured aliases; never expose remote ports or copy private SSH keys. |
| **Opt-In Desktop GUI** | `desktop_ui_tree`, `desktop_screenshot`, `desktop_mouse`, `desktop_keyboard`, `desktop_browser_open` | Inspect UI tree / screenshot before clicking; never paste secrets or click untrusted prompts. |

## 3. Maintenance & Verification Hygiene

1. **Tool metadata refresh:** If you edit an MCP server or script that changes tool schemas, remind the user to **restart the local MCP host, select the plugin/connector, click Refresh, and open a new conversation**.
2. **Scoped diagnostics:** Never touch user VPN adapters, SSH agent identities, Task Scheduler configs, or Kill Switch state unless explicitly asked by the user in the active session.
3. **Verify before reporting done:** Confirm actual `echo`, `windows_status`, file diff, or test exit codes directly from tool output.
