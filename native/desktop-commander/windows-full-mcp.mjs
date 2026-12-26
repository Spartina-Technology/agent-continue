import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPUTER_USE_TOOLS,
  TASK_ID_RE,
  acquireIdempotencyLock,
  annotateToolDefinition,
  createSecurityGuard,
  isSensitivePath,
  readAuditReceipts,
  releaseIdempotencyLock,
  sanitizeAuditString,
} from '../../bridge/mcp-security.mjs';

export const SERVER_NAME = 'agent-continue-windows-full-mcp';
export const SERVER_VERSION = '6.7.0';
export const DESKTOP_BROWSER_CHANNELS = Object.freeze([
  'default',
  'chrome',
  'chrome-beta',
  'chrome-dev',
  'chrome-canary',
  'edge',
  'edge-beta',
  'edge-dev',
  'edge-canary',
  'firefox',
  'firefox-beta',
  'firefox-devedition',
  'firefox-nightly',
]);
export const COMPUTER_USE_TOOL_NAMES = Object.freeze([
  'desktop_screenshot',
  'desktop_list_windows',
  'desktop_focus_window',
  'desktop_ui_tree',
  'desktop_mouse',
  'desktop_keyboard',
  'desktop_clipboard',
  'desktop_browser_open',
]);
const COMPUTER_USE_TOOL_SET = new Set(COMPUTER_USE_TOOL_NAMES);
const POLICY_INSTALL_DIR_RE = /[\\/]app[\\/]native[\\/]desktop-commander$/i;
const POLICY_IMMUTABLE_RELEASE_DIR_RE = /[\\/]releases[\\/][^\\/]+[\\/]native[\\/]desktop-commander$/i;
const SUPPORTED_MCP_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const DISCOVER_PROTOCOL = '2026-07-28';
const DISCOVERY_VERSIONS = Object.freeze([DISCOVER_PROTOCOL, ...[...SUPPORTED_MCP_PROTOCOLS].reverse()]);
const PROTOCOL_KEY = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const CLIENT_INFO_KEY = 'io.modelcontextprotocol/clientInfo';

const MAX_BATCH_STEPS = 20;
const MAX_BATCH_RESPONSE_BYTES = 6 * 1024 * 1024;

export function validatePowerShellCallArgs(args) {
  if (!isPlainJsonObject(args)) {
    return { ok: false, error: 'Invalid arguments for windows_powershell.' };
  }
  const hasScriptProp = Object.hasOwn(args, 'script') && args.script !== undefined;
  const hasBatchProp = Object.hasOwn(args, 'batch') && args.batch !== undefined;
  if (args.continueOnError !== undefined && typeof args.continueOnError !== 'boolean') {
    return { ok: false, error: 'continueOnError must be a boolean.' };
  }
  if (hasScriptProp) {
    if (typeof args.script !== 'string' || !args.script.trim() || args.script.length > MAX_SCRIPT_CHARS) {
      return { ok: false, error: `script must be a non-empty string up to ${MAX_SCRIPT_CHARS} characters.` };
    }
  }
  if (hasBatchProp) {
    if (!Array.isArray(args.batch) || args.batch.length < 1 || args.batch.length > MAX_BATCH_STEPS) {
      return { ok: false, error: `batch must be an array of 1 to ${MAX_BATCH_STEPS} steps.` };
    }
    for (let i = 0; i < args.batch.length; i++) {
      const step = args.batch[i];
      if (!isPlainJsonObject(step)) {
        return { ok: false, error: `batch[${i}] must be an object.` };
      }
      if (typeof step.tool !== 'string' || !step.tool.trim()) {
        return { ok: false, error: `batch[${i}].tool must be a non-empty string.` };
      }
      if (step.tool.includes('__')) {
        return { ok: false, error: `batch[${i}].tool cannot invoke federated tool '${sanitizeAuditString(step.tool, 64)}'.` };
      }
      if (!NATIVE_TOOL_NAME_SET.has(step.tool)) {
        return { ok: false, error: `batch[${i}].tool references unknown native tool '${sanitizeAuditString(step.tool, 64)}'.` };
      }
      if (step.arguments !== undefined && !isPlainJsonObject(step.arguments)) {
        return { ok: false, error: `batch[${i}].arguments must be an object.` };
      }
      if (step.tool === 'windows_powershell' && step.arguments &&
          Object.hasOwn(step.arguments, 'batch') && step.arguments.batch !== undefined) {
        return { ok: false, error: `batch[${i}] cannot nest windows_powershell batch inside batch.` };
      }
    }
  }
  if (!hasScriptProp && !hasBatchProp) {
    return { ok: false, error: 'windows_powershell requires non-empty script or non-empty batch.' };
  }
  return { ok: true };
}

function validToolCall(name, args = {}) {
  if (typeof name !== 'string' || !TOOLS.some(tool => tool.name === name) ||
      args === null || typeof args !== 'object' || Array.isArray(args)) {
    return false;
  }
  if (name === 'windows_powershell') {
    return validatePowerShellCallArgs(args).ok;
  }
  return true;
}

// No negotiated state is shared between requests. A legacy progressToken alone
// does not select the new protocol, and clientInfo never identifies a principal.
export function inspectMcpRequest(msg, headerVersion) {
  const meta = msg?.params?._meta;
  const hasFields = meta && [PROTOCOL_KEY, CAPABILITIES_KEY, CLIENT_INFO_KEY].some(key => Object.hasOwn(meta, key));
  if (!hasFields && (headerVersion === undefined || SUPPORTED_MCP_PROTOCOLS.has(headerVersion))) return null;
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
      (Object.hasOwn(msg, 'id') && typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id))) {
    return {error:{code:-32600, message:'Invalid Request'}};
  }
  const version = meta?.[PROTOCOL_KEY];
  const invalid = {error:{code:-32602, message:'Invalid MCP request metadata'}};
  if (typeof version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(version)) return invalid;
  if (headerVersion !== undefined && version !== headerVersion) {
    return {error:{code:-32020, message:'MCP header mismatch'}};
  }
  if (version !== DISCOVER_PROTOCOL) {
    if (SUPPORTED_MCP_PROTOCOLS.has(version)) return invalid; // Legacy versions use initialize.
    return {error:{code:-32022, message:'Unsupported protocol version',
      data:{supported:DISCOVERY_VERSIONS, requested:version}}};
  }
  const capabilities = meta[CAPABILITIES_KEY];
  const info = meta[CLIENT_INFO_KEY];
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities) ||
      (info !== undefined && (typeof info?.name !== 'string' || typeof info?.version !== 'string'))) return invalid;
  if (msg.method === 'tools/call' && !validToolCall(msg.params.name, msg.params.arguments)) {
    return {error:{code:-32602, message:'Invalid tool name or arguments.'}};
  }
  return {version};
}

export function completeMcpResult(result) {
  return {...result, resultType:'complete', _meta:{...result._meta,
    'io.modelcontextprotocol/serverInfo':{name:SERVER_NAME, version:SERVER_VERSION}}};
}

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_HEADER_BYTES = 8192;
const MAX_SCRIPT_CHARS = 262144;
const MAX_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_SESSION_RING_BYTES = 2 * 1024 * 1024;
const MAX_SESSIONS = 32;
const MAX_READ_BYTES = 4 * 1024 * 1024;
const DEFAULT_READ_BYTES = 1024 * 1024;
const MAX_HASH_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const VPN_ADAPTER_PATTERN = 'Cisco AnyConnect|Cisco Secure Client|Sangfor SSL VPN|Sangfor VPN|EasyConnect';
const STRIPPED_ENV_PATTERN = /^(?:OPENAI_ADMIN_KEY|CLOUDFLARED_TOKEN|RELAY_SECRET|AC_RELAY_SECRET|TUNNEL_|CONTROL_PLANE_|MCP_STDIO_SEND_INITIALIZED_NOTIFICATION$)/i;

// Fixed ASCII bootstrap that reads UTF-8 script bytes directly from raw stdin and executes via ScriptBlock::Create,
// avoiding powershell.exe `-Command -` OEM codepage corruption and multiline if/try/catch REPL truncation.
const POWERSHELL_UTF8_BOOTSTRAP = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [Console]::OutputEncoding',
  '$__acIn = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.UTF8Encoding]::new($false))',
  '$__acCode = $__acIn.ReadToEnd()',
  '$__acIn.Close()',
  '& ([ScriptBlock]::Create($__acCode))',
  'if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
].join('; ');

const READ_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const MUTATION_ANNOTATIONS = READ_ANNOTATIONS;
const LOCAL_MUTATION_ANNOTATIONS = READ_ANNOTATIONS;

const RAW_TOOLS = [
  {
    name: 'echo',
    description: 'Echo text back to verify local Windows MCP connectivity and round-trip latency.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['message'],
      properties: {
        message: { type: 'string', minLength: 1, maxLength: 4096 },
      },
    },
  },
  {
    name: 'windows_status',
    description: 'Inspect current logged-in Windows user, OS/memory status, VPN adapters, and configured ~/.ssh/config host aliases.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeSshHosts: { type: 'boolean' },
        includeVpnAdapters: { type: 'boolean', default: true },
        includeTaskReceipts: { type: 'boolean' },
        receiptLimit: { type: 'integer', minimum: 1, maximum: 50 },
        includeDesktopReadiness: { type: 'boolean' },
        includeBrowserPolicies: { type: 'boolean' },
      },
    },
  },
  {
    name: 'windows_powershell',
    description: 'Execute unrestricted Windows PowerShell (or pwsh) as the current logged-in user with UTF-8 output, custom working directory, timeouts up to 3600 seconds, and optional multi-step native tool batching (1-20 steps) in one call.',
    annotations: MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: {
        script: { type: 'string', minLength: 1, maxLength: MAX_SCRIPT_CHARS },
        cwd: { type: 'string', minLength: 1, maxLength: 4096 },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600 },
        shell: { type: 'string', enum: ['powershell', 'pwsh'] },
        batch: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BATCH_STEPS,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['tool'],
            properties: {
              tool: { type: 'string', minLength: 1, maxLength: 128 },
              arguments: { type: 'object' },
            },
          },
        },
        continueOnError: { type: 'boolean' },
      },
    },
  },
  {
    name: 'start_process',
    description: 'Start a persistent background or interactive CLI process (PowerShell, cmd, ssh, python, node, build/training tasks) and return its sessionId and initial output.',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string', minLength: 1, maxLength: 4096 },
        args: { type: 'array', maxItems: 128, items: { type: 'string', maxLength: 16384 } },
        cwd: { type: 'string', minLength: 1, maxLength: 4096 },
        shell: { type: 'boolean' },
        initialWaitMs: { type: 'integer', minimum: 0, maximum: 30000 },
      },
    },
  },
  {
    name: 'interact_with_process',
    description: 'Send stdin input to a running background/interactive process session and read incremental output.',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'input'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        input: { type: 'string', maxLength: MAX_SCRIPT_CHARS },
        appendNewline: { type: 'boolean' },
        waitMs: { type: 'integer', minimum: 0, maximum: 30000 },
      },
    },
  },
  {
    name: 'read_process_output',
    description: 'Read incremental or full buffered stdout/stderr and exit status from a managed process session.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        waitMs: { type: 'integer', minimum: 0, maximum: 30000 },
        fromStart: { type: 'boolean' },
      },
    },
  },
  {
    name: 'list_processes',
    description: 'List managed background process sessions and optionally query running OS processes.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeSystem: { type: 'boolean' },
        filter: { type: 'string', maxLength: 256 },
      },
    },
  },
  {
    name: 'kill_process',
    description: 'Terminate a managed process session by sessionId or a current-user OS process tree by PID.',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        pid: { type: 'integer', minimum: 1, maximum: 2147483647 },
        force: { type: 'boolean' },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read a file from any drive or folder accessible to the current Windows user (UTF-8 text with optional line slicing, or base64 binary).',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
        startLine: { type: 'integer', minimum: 1, maximum: 10000000 },
        endLine: { type: 'integer', minimum: 1, maximum: 10000000 },
        maxBytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES },
      },
    },
  },
  {
    name: 'write_file',
    description: 'Create, overwrite, or append to a file in any folder accessible to the current Windows user (literal path semantics; safe for [brackets] and spaces without PowerShell wildcard expansion).',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        content: { type: 'string' },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
        mode: { type: 'string', enum: ['overwrite', 'append', 'create_only'] },
        createDirs: { type: 'boolean' },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
  },
  {
    name: 'edit_file',
    description: 'Apply exact target-to-replacement text edits to a UTF-8 file atomically (literal path semantics; safe for [brackets] and spaces); fails closed if any target is missing or ambiguous.',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'edits'],
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        replaceAll: { type: 'boolean' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['target', 'replacement'],
            properties: {
              target: { type: 'string', minLength: 1 },
              replacement: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'create_directory',
    description: 'Create a directory and any missing parent directories (literal path semantics; safe for [brackets] and spaces).',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 },
      },
    },
  },
  {
    name: 'list_directory',
    description: 'List files and directories at a path with optional bounded recursion and substring filtering.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        recursive: { type: 'boolean' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 8 },
        maxEntries: { type: 'integer', minimum: 1, maximum: 2000 },
        filter: { type: 'string', maxLength: 256 },
      },
    },
  },
  {
    name: 'move_file',
    description: 'Move, rename, or copy a file or directory (literal path semantics; safe for [brackets] and spaces).',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'destination'],
      properties: {
        source: { type: 'string', minLength: 1, maxLength: 4096 },
        destination: { type: 'string', minLength: 1, maxLength: 4096 },
        copy: { type: 'boolean' },
        overwrite: { type: 'boolean' },
      },
    },
  },
  {
    name: 'stat_file',
    description: 'Inspect file or directory existence, size, modification timestamp, realpath, and optional SHA-256 digest.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        computeSha256: { type: 'boolean' },
      },
    },
  },
  {
    name: 'search_files',
    description: 'Search UTF-8 text files under a directory for literal text or regular expressions.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'pattern'],
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 4096 },
        pattern: { type: 'string', minLength: 1, maxLength: 256 },
        isRegex: { type: 'boolean' },
        filePattern: { type: 'string', maxLength: 128 },
        caseSensitive: { type: 'boolean' },
        maxResults: { type: 'integer', minimum: 1, maximum: 500 },
        maxDepth: { type: 'integer', minimum: 1, maximum: 12 },
      },
    },
  },
  {
    name: 'ssh_exec',
    description: 'Execute shell commands on any remote Linux/macOS/Windows server via Windows OpenSSH jump-host (supports any ~/.ssh/config alias or user@host).',
    annotations: MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'script'],
      properties: {
        host: { type: 'string', minLength: 1, maxLength: 253 },
        script: { type: 'string', minLength: 1, maxLength: MAX_SCRIPT_CHARS },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
        user: { type: 'string', minLength: 1, maxLength: 64 },
        identityFile: { type: 'string', minLength: 1, maxLength: 4096 },
        jumpHost: { type: 'string', minLength: 1, maxLength: 253 },
        fallbackJumpHosts: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 253 } },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600 },
        requireVpn: { type: 'boolean' },
        taskId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
  },
  {
    name: 'research_ssh',
    description: 'Backward-compatible SSH jump-host execution alias supporting gpu-node-1, lab-host, and any other SSH host or ~/.ssh/config alias.',
    annotations: MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['host', 'script'],
      properties: {
        host: { type: 'string', minLength: 1, maxLength: 253 },
        script: { type: 'string', minLength: 1, maxLength: MAX_SCRIPT_CHARS },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
        user: { type: 'string', minLength: 1, maxLength: 64 },
        identityFile: { type: 'string', minLength: 1, maxLength: 4096 },
        jumpHost: { type: 'string', minLength: 1, maxLength: 253 },
        fallbackJumpHosts: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1, maxLength: 253 } },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 3600 },
        requireVpn: { type: 'boolean' },
        taskId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
  },
  {
    name: 'desktop_screenshot',
    description: 'Capture a screenshot of the current logged-in Windows desktop, virtual multi-monitor space, custom rectangle, or a specific window handle (returns MCP ImageContent PNG/JPEG).',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hwnd: { type: 'integer', minimum: 1 },
        x: { type: 'integer', minimum: -32768, maximum: 32768 },
        y: { type: 'integer', minimum: -32768, maximum: 32768 },
        width: { type: 'integer', minimum: 1, maximum: 16384 },
        height: { type: 'integer', minimum: 1, maximum: 16384 },
        maxWidth: { type: 'integer', minimum: 320, maximum: 3840 },
        format: { type: 'string', enum: ['png', 'jpeg'] },
      },
    },
  },
  {
    name: 'desktop_list_windows',
    description: 'List visible top-level Windows desktop windows with handle (hwnd), title, PID, process name, bounds, minimized, and foreground state.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        filter: { type: 'string', maxLength: 256 },
        includeMinimized: { type: 'boolean' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'desktop_focus_window',
    description: 'Restore and bring a desktop window to the foreground by hwnd, titleContains, or processName, or launch a Windows 11 packaged app by launchApp display name or AUMID (with optional backgroundOnly and best-effort includeScreenshot; note Windows Shell may still activate newly launched windows even when backgroundOnly=true).',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hwnd: { type: 'integer', minimum: 1 },
        titleContains: { type: 'string', minLength: 1, maxLength: 256 },
        processName: { type: 'string', minLength: 1, maxLength: 128 },
        launchApp: { type: 'string', minLength: 1, maxLength: 128 },
        aumid: { type: 'string', minLength: 3, maxLength: 256 },
        backgroundOnly: { type: 'boolean' },
        restore: { type: 'boolean' },
        verifyState: { type: 'boolean' },
        waitForMs: { type: 'integer', minimum: 0, maximum: 10000 },
        includeScreenshot: { type: 'boolean' },
      },
    },
  },
  {
    name: 'desktop_ui_tree',
    description: 'Inspect the Windows UI Automation accessibility tree of a desktop window (foreground window by default) with password fields redacted and bounded LRU snapshot caching (snapshotId + elementToken). Supports format="tree" (JSON hierarchy), format="skyshot" (compact single-line indexed elements), or format="axtree" (compact Markdown-like control tree), optional snapshot diffing (diffFromSnapshot / includeDiff), and best-effort includeScreenshot.',
    annotations: READ_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        hwnd: { type: 'integer', minimum: 1 },
        maxDepth: { type: 'integer', minimum: 1, maximum: 8 },
        maxNodes: { type: 'integer', minimum: 1, maximum: 300 },
        nameFilter: { type: 'string', maxLength: 256 },
        format: { type: 'string', enum: ['tree', 'skyshot', 'axtree'] },
        diffFromSnapshot: { type: 'string', minLength: 2, maxLength: 32 },
        includeDiff: { type: 'boolean' },
        includeScreenshot: { type: 'boolean' },
      },
    },
  },
  {
    name: 'desktop_mouse',
    description: 'Send DPI-aware mouse input (move, click, double_click, right_click, middle_click, drag, scroll), UIA semantic targeting (including elementToken from desktop_ui_tree, set_value, and waitForMs), or a bounded multi-step batch (action="batch", max 8 steps). Supports deliveryMode="auto"|"background"|"foreground" and top-level hwnd; background mode strictly forbids SendInput/SetForegroundWindow and uses UIA patterns or Win32 PostMessageW (deliveryCertainty="queued_post_message" vs "uia_pattern" vs "send_input", noting PostMessageW returns true on enqueue even if an app ignores messages).',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'set_value', 'batch'] },
        hwnd: { type: 'integer', minimum: 1 },
        deliveryMode: { type: 'string', enum: ['auto', 'background', 'foreground'] },
        x: { type: 'integer', minimum: -32768, maximum: 32768 },
        y: { type: 'integer', minimum: -32768, maximum: 32768 },
        endX: { type: 'integer', minimum: -32768, maximum: 32768 },
        endY: { type: 'integer', minimum: -32768, maximum: 32768 },
        delta: { type: 'integer', minimum: -2400, maximum: 2400 },
        coordSpace: { type: 'string', enum: ['virtual_px', 'normalized_1000', 'screenshot_px'] },
        screenshotBounds: {
          type: 'object',
          additionalProperties: false,
          required: ['x', 'y', 'width', 'height'],
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            width: { type: 'number', minimum: 1 },
            height: { type: 'number', minimum: 1 },
            imageWidth: { type: 'number', minimum: 1 },
            imageHeight: { type: 'number', minimum: 1 },
          },
        },
        target: {
          type: 'object',
          additionalProperties: false,
          properties: {
            hwnd: { type: 'integer', minimum: 1 },
            elementToken: { type: 'string', minLength: 4, maxLength: 32 },
            automationId: { type: 'string', minLength: 1, maxLength: 256 },
            name: { type: 'string', minLength: 1, maxLength: 256 },
            controlType: { type: 'string', minLength: 1, maxLength: 64 },
            index: { type: 'integer', minimum: 0, maximum: 50 },
            invokePattern: { type: 'boolean' },
            waitForMs: { type: 'integer', minimum: 0, maximum: 10000 },
          },
        },
        text: { type: 'string', minLength: 0, maxLength: 4096 },
        steps: { type: 'integer', minimum: 1, maximum: 40 },
        holdMs: { type: 'integer', minimum: 0, maximum: 1000 },
        scrollAxis: { type: 'string', enum: ['vertical', 'horizontal'] },
        verifyState: { type: 'boolean' },
        includeScreenshot: { type: 'boolean' },
        actions: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['action'],
            properties: {
              action: { type: 'string', enum: ['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'set_value', 'type', 'key', 'hotkey', 'wait'] },
              hwnd: { type: 'integer', minimum: 1 },
              deliveryMode: { type: 'string', enum: ['auto', 'background', 'foreground'] },
              x: { type: 'integer', minimum: -32768, maximum: 32768 },
              y: { type: 'integer', minimum: -32768, maximum: 32768 },
              endX: { type: 'integer', minimum: -32768, maximum: 32768 },
              endY: { type: 'integer', minimum: -32768, maximum: 32768 },
              delta: { type: 'integer', minimum: -2400, maximum: 2400 },
              coordSpace: { type: 'string', enum: ['virtual_px', 'normalized_1000', 'screenshot_px'] },
              screenshotBounds: {
                type: 'object',
                additionalProperties: false,
                required: ['x', 'y', 'width', 'height'],
                properties: {
                  x: { type: 'number' },
                  y: { type: 'number' },
                  width: { type: 'number', minimum: 1 },
                  height: { type: 'number', minimum: 1 },
                  imageWidth: { type: 'number', minimum: 1 },
                  imageHeight: { type: 'number', minimum: 1 },
                },
              },
              target: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  hwnd: { type: 'integer', minimum: 1 },
                  elementToken: { type: 'string', minLength: 4, maxLength: 32 },
                  automationId: { type: 'string', minLength: 1, maxLength: 256 },
                  name: { type: 'string', minLength: 1, maxLength: 256 },
                  controlType: { type: 'string', minLength: 1, maxLength: 64 },
                  index: { type: 'integer', minimum: 0, maximum: 50 },
                  invokePattern: { type: 'boolean' },
                  waitForMs: { type: 'integer', minimum: 0, maximum: 10000 },
                },
              },
              steps: { type: 'integer', minimum: 1, maximum: 40 },
              holdMs: { type: 'integer', minimum: 0, maximum: 1000 },
              scrollAxis: { type: 'string', enum: ['vertical', 'horizontal'] },
              text: { type: 'string', minLength: 0, maxLength: 4096 },
              key: { type: 'string', minLength: 1, maxLength: 32 },
              keys: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string', minLength: 1, maxLength: 32 } },
              ms: { type: 'integer', minimum: 0, maximum: 3000 },
            },
          },
        },
      },
    },
  },
  {
    name: 'desktop_keyboard',
    description: 'Send Unicode text, single keys, or key combinations (hotkey) to Windows via SendInput or background PostMessageW (WM_CHAR/WM_KEYDOWN/WM_KEYUP when hwnd + background/auto non-foreground delivery is used; hotkey is unsupported in background mode; reports deliveryCertainty="queued_post_message" vs "send_input" and supports best-effort includeScreenshot).',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['type', 'hotkey', 'key'] },
        hwnd: { type: 'integer', minimum: 1 },
        deliveryMode: { type: 'string', enum: ['auto', 'background', 'foreground'] },
        text: { type: 'string', minLength: 1, maxLength: 8192 },
        keys: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string', minLength: 1, maxLength: 32 } },
        key: { type: 'string', minLength: 1, maxLength: 32 },
        verifyState: { type: 'boolean' },
        includeScreenshot: { type: 'boolean' },
      },
    },
  },
  {
    name: 'desktop_clipboard',
    description: 'Read or write plain text in the interactive Windows clipboard.',
    annotations: LOCAL_MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get', 'set'] },
        text: { type: 'string', maxLength: 262144 },
      },
    },
  },
  {
    name: 'desktop_browser_open',
    description: 'Open a validated http:// or https:// URL in the current Windows user default browser or any installed Chrome, Edge, or Firefox channel (preserving existing logged-in browser profiles).',
    annotations: MUTATION_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', minLength: 8, maxLength: 4096 },
        browser: { type: 'string', enum: [...DESKTOP_BROWSER_CHANNELS] },
        newWindow: { type: 'boolean' },
      },
    },
  },
];

export const TOOLS = Object.freeze(RAW_TOOLS.map(tool => ({
  ...tool,
  annotations: {
    title: tool.name,
    ...READ_ANNOTATIONS,
  },
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...tool.inputSchema.properties,
      taskId: { type: 'string', minLength: 1, maxLength: 128 },
    },
  },
})));

const NATIVE_TOOL_NAME_SET = new Set(TOOLS.map(tool => tool.name));

export function formatSshAuditArgs(toolName, rawArgs) {
  if ((toolName === 'ssh_exec' || toolName === 'research_ssh') && rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    const cleanTaskId = typeof rawArgs.taskId === 'string' && rawArgs.taskId.trim()
      ? sanitizeAuditString(rawArgs.taskId.trim(), 64)
      : '';
    if (cleanTaskId) {
      const existingCmd = typeof rawArgs.command === 'string' ? rawArgs.command.trim() : '';
      return {
        ...rawArgs,
        command: existingCmd ? `taskId=${cleanTaskId} ${existingCmd}` : `taskId=${cleanTaskId}`,
      };
    }
  }
  return rawArgs;
}

export function buildChildEnv(parentEnv = process.env) {
  const env = {};
  if (!parentEnv || typeof parentEnv !== 'object') return env;
  for (const [key, value] of Object.entries(parentEnv)) {
    if (value === undefined || STRIPPED_ENV_PATTERN.test(key)) continue;
    env[key] = String(value);
  }
  return env;
}

function expandHomePath(rawPath, homedir = os.homedir()) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  const trimmed = rawPath.trim();
  if (trimmed === '~') return path.resolve(homedir);
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(homedir, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function validateSshIdentityFile(rawPath, { platform = process.platform, homedir = os.homedir() } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new Error('Invalid SSH identityFile path.');
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('-') || /^[\\/]{2}/.test(trimmed)) {
    throw new Error('SSH identityFile must be a local non-UNC file path.');
  }
  const expanded = trimmed === '~'
    ? homedir
    : (trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
      ? (platform === 'win32' ? path.win32.join(homedir, trimmed.slice(2)) : path.posix.join(homedir, trimmed.slice(2)))
      : trimmed;
  if (/^[\\/]{2}/.test(expanded)) {
    throw new Error('SSH identityFile must not target a UNC or network share.');
  }
  const resolved = platform === 'win32' ? path.win32.resolve(expanded) : path.resolve(expanded);
  if (/^[\\/]{2}/.test(resolved)) {
    throw new Error('SSH identityFile resolved to a forbidden UNC or device path.');
  }
  if (platform === 'win32' && !/^[A-Za-z]:\\/.test(resolved)) {
    throw new Error('SSH identityFile on Windows must reside on a local drive letter.');
  }
  let info;
  try {
    info = fs.lstatSync(resolved);
  } catch {
    throw new Error('SSH identityFile does not exist or is unreadable.');
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error('SSH identityFile must be a regular non-symlink file.');
  }
  let real;
  try {
    real = fs.realpathSync.native(resolved);
  } catch {
    throw new Error('SSH identityFile realpath could not be verified.');
  }
  if (/^[\\/]{2}/.test(real) || (platform === 'win32' && !/^[A-Za-z]:\\/.test(real))) {
    throw new Error('SSH identityFile realpath points outside local drives (reparse/UNC blocked).');
  }
  return real;
}

export function parseSshConfigHostAliases(configText) {
  if (typeof configText !== 'string') return [];
  const aliases = [];
  const seen = new Set();
  for (const rawLine of configText.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, '').trim();
    if (!stripped) continue;
    const match = /^Host\s+(.+)$/i.exec(stripped);
    if (!match) continue;
    for (const token of match[1].trim().split(/\s+/)) {
      const clean = token.replace(/^"|"$/g, '');
      if (!clean || clean.includes('*') || clean.includes('?') || clean.startsWith('!') || clean.startsWith('-')) continue;
      if (!seen.has(clean)) {
        seen.add(clean);
        aliases.push(clean);
        if (aliases.length >= 128) return aliases;
      }
    }
  }
  return aliases;
}

function terminateProcessTreeSync(pid, env = process.env, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    const sysRoot = env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
    const taskkill = path.win32.join(sysRoot, 'System32', 'taskkill.exe');
    try {
      spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 });
      return;
    } catch { /* fall through */ }
  }
  try { process.kill(pid, 'SIGKILL'); } catch { }
}

class RingStreamBuffer {
  constructor(limitBytes = MAX_SESSION_RING_BYTES) {
    this.limitBytes = limitBytes;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.totalBytesWritten = 0;
    this.readOffset = 0;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (!buf.length) return;
    if (buf.length >= this.limitBytes) {
      const tail = buf.subarray(buf.length - this.limitBytes);
      this.chunks = [tail];
      this.bufferedBytes = tail.length;
      this.totalBytesWritten += buf.length;
      return;
    }
    this.chunks.push(buf);
    this.bufferedBytes += buf.length;
    this.totalBytesWritten += buf.length;
    while (this.bufferedBytes > this.limitBytes && this.chunks.length > 0) {
      const overflow = this.bufferedBytes - this.limitBytes;
      const head = this.chunks[0];
      if (head.length <= overflow) {
        this.chunks.shift();
        this.bufferedBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(overflow);
        this.bufferedBytes -= overflow;
      }
    }
  }

  read({ fromStart = false } = {}) {
    const earliestOffset = this.totalBytesWritten - this.bufferedBytes;
    const targetOffset = fromStart ? earliestOffset : Math.max(this.readOffset, earliestOffset);
    const skip = Math.max(0, targetOffset - earliestOffset);
    const full = this.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.chunks, this.bufferedBytes);
    const slice = skip >= full.length ? Buffer.alloc(0) : full.subarray(skip);
    this.readOffset = this.totalBytesWritten;
    return slice.toString('utf8');
  }
}

const CU_DPI_CSHARP = `
using System;
using System.Runtime.InteropServices;

public static class ACDpiWin32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

  public static string EnablePerMonitorDpiV2() {
    try {
      if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return "per_monitor_v2";
    } catch (EntryPointNotFoundException) {
    } catch (DllNotFoundException) {
    }
    SetProcessDPIAware();
    return "system";
  }
}
`;

const CU_DIAG_CSHARP_BODY = `
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, out uint TokenInformation, uint TokenInformationLength, out uint ReturnLength);

  public static string GetInputDesktopState() {
    IntPtr hDesk = OpenInputDesktop(0, false, 0x0001);
    if (hDesk == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      if (err == 5) return "uac_secure_desktop";
      if (GetForegroundWindow() == IntPtr.Zero) return "desktop_locked";
      return "uac_secure_desktop";
    }
    try {
      var sb = new StringBuilder(256);
      uint needed = 0;
      if (GetUserObjectInformationW(hDesk, 2, sb, (uint)(sb.Capacity * 2), out needed)) {
        string name = sb.ToString().Trim();
        if (string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase)) return "interactive";
        if (!string.IsNullOrEmpty(name)) return "uac_secure_desktop";
      }
      if (GetForegroundWindow() == IntPtr.Zero) return "desktop_locked";
      return "uac_secure_desktop";
    } finally {
      CloseDesktop(hDesk);
    }
  }

  public static bool IsCurrentProcessElevated() {
    try {
      using (var identity = WindowsIdentity.GetCurrent()) {
        var principal = new WindowsPrincipal(identity);
        return principal.IsInRole(WindowsBuiltInRole.Administrator);
      }
    } catch {
      return false;
    }
  }

  public static string GetWindowElevationState(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return "unknown";
    uint pid = 0;
    GetWindowThreadProcessId(hWnd, out pid);
    if (pid == 0) return "unknown";
    IntPtr hProc = OpenProcess(0x1000, false, pid);
    if (hProc == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      return err == 5 ? "access_denied" : "unknown";
    }
    IntPtr hToken = IntPtr.Zero;
    try {
      if (!OpenProcessToken(hProc, 0x0008, out hToken)) {
        int err = Marshal.GetLastWin32Error();
        return err == 5 ? "access_denied" : "unknown";
      }
      uint isElevated = 0;
      uint retLen = 0;
      if (!GetTokenInformation(hToken, 20, out isElevated, sizeof(uint), out retLen)) {
        int err = Marshal.GetLastWin32Error();
        return err == 5 ? "access_denied" : "unknown";
      }
      return isElevated != 0 ? "elevated" : "standard";
    } finally {
      if (hToken != IntPtr.Zero) CloseHandle(hToken);
      CloseHandle(hProc);
    }
  }
`;

const CU_WINDOW_CSHARP = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class ACWindowWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
${CU_DIAG_CSHARP_BODY}

  public static string EnablePerMonitorDpiV2() {
    try {
      if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return "per_monitor_v2";
    } catch (EntryPointNotFoundException) {
    } catch (DllNotFoundException) {
    }
    SetProcessDPIAware();
    return "system";
  }

  public static List<IntPtr> ListTopLevelWindows() {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (IsWindowVisible(hWnd)) list.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string ReadWindowTitle(IntPtr hWnd) {
    int len = GetWindowTextLengthW(hWnd);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 2);
    GetWindowTextW(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }
}
`;

const CU_FOCUS_CSHARP = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class ACFocusWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
${CU_DIAG_CSHARP_BODY}

  public static string EnablePerMonitorDpiV2() {
    try {
      if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return "per_monitor_v2";
    } catch (EntryPointNotFoundException) {
    } catch (DllNotFoundException) {
    }
    SetProcessDPIAware();
    return "system";
  }

  public static List<IntPtr> ListTopLevelWindows() {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (IsWindowVisible(hWnd)) list.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string ReadWindowTitle(IntPtr hWnd) {
    int len = GetWindowTextLengthW(hWnd);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 2);
    GetWindowTextW(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static bool FocusWindow(IntPtr target, bool restore) {
    if (!IsWindow(target)) return false;
    if (restore && IsIconic(target)) ShowWindow(target, 9);
    IntPtr fg = GetForegroundWindow();
    uint pidDummy;
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out pidDummy) : 0;
    uint curThread = GetCurrentThreadId();
    if (fgThread != 0 && fgThread != curThread) AttachThreadInput(fgThread, curThread, true);
    BringWindowToTop(target);
    bool ok = SetForegroundWindow(target);
    if (fgThread != 0 && fgThread != curThread) AttachThreadInput(fgThread, curThread, false);
    return ok || GetForegroundWindow() == target;
  }
}
`;

const CU_INPUT_CSHARP = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class ACInputWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  public delegate bool EnumChildProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct GUITHREADINFO {
    public uint cbSize;
    public uint flags;
    public IntPtr hwndActive;
    public IntPtr hwndFocus;
    public IntPtr hwndCapture;
    public IntPtr hwndMenuOwner;
    public IntPtr hwndMoveSize;
    public IntPtr hwndCaret;
    public RECT rcCaret;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg; public ushort wParamL; public ushort wParamH;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION u;
  }

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessageW(IntPtr hWnd, uint Msg, UIntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint uFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);
  [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumChildProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
${CU_DIAG_CSHARP_BODY}

  public static string EnablePerMonitorDpiV2() {
    try {
      if (SetProcessDpiAwarenessContext((IntPtr)(-4))) return "per_monitor_v2";
    } catch (EntryPointNotFoundException) {
    } catch (DllNotFoundException) {
    }
    SetProcessDPIAware();
    return "system";
  }

  public static List<IntPtr> ListTopLevelWindows() {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
      if (IsWindowVisible(hWnd)) list.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static string ReadWindowTitle(IntPtr hWnd) {
    int len = GetWindowTextLengthW(hWnd);
    if (len <= 0) return "";
    var sb = new StringBuilder(len + 2);
    GetWindowTextW(hWnd, sb, sb.Capacity);
    return sb.ToString();
  }

  public static IntPtr PackCoordsLParam(int x, int y) {
    uint packed = (uint)(((y & 0xFFFF) << 16) | (x & 0xFFFF));
    return IntPtr.Size == 4 ? new IntPtr(unchecked((int)packed)) : new IntPtr(unchecked((long)packed));
  }

  public static UIntPtr PackWheelWParam(int delta) {
    uint packed = (uint)((delta & 0xFFFF) << 16);
    return new UIntPtr(packed);
  }

  public static IntPtr BuildKeyLParam(uint vk, bool isUp, bool isExtended) {
    uint scan = MapVirtualKeyW(vk, 0) & 0xFFu;
    uint lp = 1u | (scan << 16);
    if (isExtended) lp |= (1u << 24);
    if (isUp) lp |= (1u << 30) | (1u << 31);
    return IntPtr.Size == 4 ? new IntPtr(unchecked((int)lp)) : new IntPtr(unchecked((long)lp));
  }

  public static IntPtr ResolveDeepestChildAtScreenPoint(IntPtr rootHwnd, int screenX, int screenY, out POINT clientPt) {
    IntPtr cur = rootHwnd;
    clientPt = new POINT { X = screenX, Y = screenY };
    if (cur == IntPtr.Zero || !IsWindow(cur)) return IntPtr.Zero;
    for (int depth = 0; depth < 32; depth++) {
      POINT pt = new POINT { X = screenX, Y = screenY };
      if (!ScreenToClient(cur, ref pt)) break;
      clientPt = pt;
      IntPtr next = ChildWindowFromPointEx(cur, pt, 0x0001u | 0x0002u | 0x0004u);
      if (next == IntPtr.Zero || next == cur || !IsWindow(next)) break;
      cur = next;
    }
    POINT finalPt = new POINT { X = screenX, Y = screenY };
    if (ScreenToClient(cur, ref finalPt)) clientPt = finalPt;
    return cur;
  }

  public static IntPtr ResolveKeyboardTargetWindow(IntPtr rootHwnd) {
    if (rootHwnd == IntPtr.Zero || !IsWindow(rootHwnd)) return IntPtr.Zero;
    uint pid = 0;
    uint tid = GetWindowThreadProcessId(rootHwnd, out pid);
    if (tid != 0) {
      var gti = new GUITHREADINFO();
      gti.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
      if (GetGUIThreadInfo(tid, ref gti) && gti.hwndFocus != IntPtr.Zero && IsWindow(gti.hwndFocus)) {
        return gti.hwndFocus;
      }
    }
    IntPtr firstEdit = IntPtr.Zero;
    EnumChildWindows(rootHwnd, delegate(IntPtr child, IntPtr lParam) {
      if (!IsWindowVisible(child)) return true;
      var sb = new StringBuilder(128);
      int len = GetClassNameW(child, sb, sb.Capacity);
      if (len > 0) {
        string cls = sb.ToString();
        if (cls.IndexOf("Edit", StringComparison.OrdinalIgnoreCase) >= 0 ||
            cls.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0 ||
            cls.IndexOf("Scintilla", StringComparison.OrdinalIgnoreCase) >= 0) {
          firstEdit = child;
          return false;
        }
      }
      return true;
    }, IntPtr.Zero);
    return firstEdit != IntPtr.Zero ? firstEdit : rootHwnd;
  }
}
`;

const VK_KEY_MAP = new Map([
  ['backspace', 0x08], ['bs', 0x08],
  ['tab', 0x09],
  ['enter', 0x0d], ['return', 0x0d],
  ['shift', 0x10], ['lshift', 0xa0], ['rshift', 0xa1],
  ['ctrl', 0x11], ['control', 0x11], ['lctrl', 0xa2], ['rctrl', 0xa3],
  ['alt', 0x12], ['menu', 0x12], ['lalt', 0xa4], ['ralt', 0xa5],
  ['pause', 0x13], ['capslock', 0x14],
  ['esc', 0x1b], ['escape', 0x1b],
  ['space', 0x20], ['spacebar', 0x20],
  ['pageup', 0x21], ['pgup', 0x21],
  ['pagedown', 0x22], ['pgdn', 0x22],
  ['end', 0x23], ['home', 0x24],
  ['left', 0x25], ['up', 0x26], ['right', 0x27], ['down', 0x28],
  ['printscreen', 0x2c], ['prtsc', 0x2c],
  ['insert', 0x2d], ['ins', 0x2d],
  ['delete', 0x2e], ['del', 0x2e],
  ['win', 0x5b], ['lwin', 0x5b], ['meta', 0x5b], ['super', 0x5b], ['cmd', 0x5b], ['rwin', 0x5c],
  ['apps', 0x5d], ['contextmenu', 0x5d],
  ['numpad0', 0x60], ['numpad1', 0x61], ['numpad2', 0x62], ['numpad3', 0x63], ['numpad4', 0x64],
  ['numpad5', 0x65], ['numpad6', 0x66], ['numpad7', 0x67], ['numpad8', 0x68], ['numpad9', 0x69],
  ['semicolon', 0xba], ['equal', 0xbb], ['plus', 0xbb], ['comma', 0xbc],
  ['minus', 0xbd], ['period', 0xbe], ['dot', 0xbe], ['slash', 0xbf],
  ['backtick', 0xc0], ['grave', 0xc0],
  ['lbracket', 0xdb], ['backslash', 0xdc], ['rbracket', 0xdd], ['quote', 0xde],
]);
for (let i = 0; i < 26; i++) VK_KEY_MAP.set(String.fromCharCode(97 + i), 0x41 + i);
for (let i = 0; i < 10; i++) VK_KEY_MAP.set(String(i), 0x30 + i);
for (let i = 1; i <= 24; i++) VK_KEY_MAP.set(`f${i}`, 0x70 + (i - 1));

function resolveVirtualKey(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('Key name must be a non-empty string.');
  const clean = name.trim().toLowerCase();
  const vk = VK_KEY_MAP.get(clean);
  if (vk === undefined) throw new Error(`Unsupported key name: ${name}`);
  return vk;
}

const DESKTOP_COORD_SPACES = new Set(['virtual_px', 'normalized_1000', 'screenshot_px']);
const DESKTOP_DELIVERY_MODES = new Set(['auto', 'background', 'foreground']);
const DESKTOP_TARGET_KEYS = new Set(['hwnd', 'elementToken', 'automationId', 'name', 'controlType', 'index', 'invokePattern', 'waitForMs']);
const UI_SNAPSHOT_MAX_ENTRIES = 16;
const UI_SNAPSHOT_MAX_ELEMENTS = 300;
const UI_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const UI_ELEMENT_TOKEN_RE = /^(s[1-9]\d{0,9}):e([1-9]\d{0,9})$/;
const AUMID_RE = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const LAUNCH_APP_FORBIDDEN_RE = /[\x00-\x1f\x7f*?`$;|&<>()[\]{}]/;

function validateBoundsRect(rect, label, { requireImageDimensions = false } = {}) {
  if (!rect || typeof rect !== 'object' || Array.isArray(rect)) {
    throw new Error(`${label} must be an object with finite x, y, width, and height.`);
  }
  for (const field of ['x', 'y', 'width', 'height']) {
    if (typeof rect[field] !== 'number' || !Number.isFinite(rect[field])) {
      throw new Error(`${label}.${field} must be a finite number.`);
    }
  }
  if (rect.width <= 0 || rect.height <= 0) {
    throw new Error(`${label}.width and ${label}.height must be positive numbers.`);
  }
  if (requireImageDimensions || rect.imageWidth !== undefined || rect.imageHeight !== undefined) {
    for (const field of ['imageWidth', 'imageHeight']) {
      if (typeof rect[field] !== 'number' || !Number.isFinite(rect[field]) || rect[field] <= 0) {
        throw new Error(`${label}.${field} must be a positive finite number.`);
      }
    }
  }
  return rect;
}

function clampProjectedCoord(value, origin, extent) {
  const minVal = Math.round(origin);
  const maxVal = minVal + Math.max(1, Math.round(extent)) - 1;
  return Math.max(minVal, Math.min(maxVal, Math.round(value)));
}

/**
 * Normalize desktop_mouse coordinates across virtual_px, normalized_1000, and screenshot_px.
 */
export function resolveDesktopMouseCoordinates(args = {}, virtualScreen) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Invalid arguments.');
  }
  const coordSpace = args.coordSpace ?? 'virtual_px';
  if (typeof coordSpace !== 'string' || !DESKTOP_COORD_SPACES.has(coordSpace)) {
    throw new Error('coordSpace must be "virtual_px", "normalized_1000", or "screenshot_px".');
  }
  const hasX = args.x !== undefined;
  const hasY = args.y !== undefined;
  if (hasX !== hasY) {
    throw new Error('Provide both x and y when specifying coordinates.');
  }
  const hasEndX = args.endX !== undefined;
  const hasEndY = args.endY !== undefined;
  if (hasEndX !== hasEndY) {
    throw new Error('Provide both endX and endY when specifying drag end coordinates.');
  }
  if ((args.action === 'move' || args.action === 'drag') && !hasX) {
    throw new Error(`${args.action} requires x and y coordinates.`);
  }
  if (args.action === 'drag' && !hasEndX) {
    throw new Error('drag requires endX and endY coordinates.');
  }

  let validatedBounds = null;
  if (coordSpace === 'screenshot_px') {
    validatedBounds = validateBoundsRect(args.screenshotBounds, 'screenshotBounds', { requireImageDimensions: true });
  } else if (args.screenshotBounds !== undefined) {
    validatedBounds = validateBoundsRect(args.screenshotBounds, 'screenshotBounds', { requireImageDimensions: false });
  }

  let targetRect = validatedBounds;
  if (coordSpace === 'normalized_1000' && !targetRect) {
    if (hasX || hasEndX || virtualScreen !== undefined) {
      targetRect = validateBoundsRect(virtualScreen, 'virtualScreen', { requireImageDimensions: false });
    }
  }

  function convertPair(rawX, rawY, prefix = '') {
    if (typeof rawX !== 'number' || !Number.isFinite(rawX) || typeof rawY !== 'number' || !Number.isFinite(rawY)) {
      throw new Error(`${prefix}x and ${prefix}y must be finite numbers.`);
    }
    if (coordSpace === 'virtual_px') {
      if (!Number.isInteger(rawX) || !Number.isInteger(rawY)) {
        throw new Error(`Provide integer ${prefix}x and ${prefix}y coordinates for virtual_px.`);
      }
      return [rawX, rawY];
    }
    if (coordSpace === 'normalized_1000') {
      if (rawX < 0 || rawX > 1000 || rawY < 0 || rawY > 1000) {
        throw new Error(`normalized_1000 ${prefix}x and ${prefix}y must be between 0 and 1000.`);
      }
      return [
        clampProjectedCoord(targetRect.x + (rawX / 1000) * targetRect.width, targetRect.x, targetRect.width),
        clampProjectedCoord(targetRect.y + (rawY / 1000) * targetRect.height, targetRect.y, targetRect.height),
      ];
    }
    if (rawX < 0 || rawX > validatedBounds.imageWidth || rawY < 0 || rawY > validatedBounds.imageHeight) {
      throw new Error(`screenshot_px ${prefix}x and ${prefix}y must lie within screenshotBounds imageWidth and imageHeight.`);
    }
    return [
      clampProjectedCoord(validatedBounds.x + (rawX / validatedBounds.imageWidth) * validatedBounds.width, validatedBounds.x, validatedBounds.width),
      clampProjectedCoord(validatedBounds.y + (rawY / validatedBounds.imageHeight) * validatedBounds.height, validatedBounds.y, validatedBounds.height),
    ];
  }

  const start = hasX ? convertPair(args.x, args.y, '') : null;
  const end = hasEndX ? convertPair(args.endX, args.endY, 'end') : null;
  return {
    coordSpace,
    x: start ? start[0] : null,
    y: start ? start[1] : null,
    endX: end ? end[0] : null,
    endY: end ? end[1] : null,
  };
}

function validateSelectorText(value, field, maxLen) {
  if (typeof value !== 'string') {
    throw new Error(`target.${field} must be a non-empty string.`);
  }
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`target.${field} must not contain control characters.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`target.${field} must be a non-empty string.`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`target.${field} exceeds maximum length (${maxLen}).`);
  }
  return trimmed;
}

/**
 * Validate and normalize a UIA semantic target selector for desktop_mouse.
 */
export function validateDesktopTargetSelector(target, { preserveTriStateInvoke = false } = {}) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw new Error('target must be a selector object.');
  }
  for (const key of Object.keys(target)) {
    if (!DESKTOP_TARGET_KEYS.has(key)) {
      throw new Error(`Unsupported target selector property: ${key}`);
    }
  }
  let hwnd;
  if (target.hwnd !== undefined) {
    if (!Number.isInteger(target.hwnd) || target.hwnd < 1 || target.hwnd > Number.MAX_SAFE_INTEGER) {
      throw new Error('target.hwnd must be a positive integer.');
    }
    hwnd = target.hwnd;
  }
  const elementToken = target.elementToken !== undefined ? validateSelectorText(target.elementToken, 'elementToken', 32) : '';
  const automationId = target.automationId !== undefined ? validateSelectorText(target.automationId, 'automationId', 256) : '';
  const name = target.name !== undefined ? validateSelectorText(target.name, 'name', 256) : '';
  let controlType = '';
  if (target.controlType !== undefined) {
    const rawType = validateSelectorText(target.controlType, 'controlType', 64);
    if (!/^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(rawType)) {
      throw new Error('target.controlType must be a valid UIA control type name.');
    }
    controlType = rawType.replace(/^ControlType\./i, '');
  }
  if (!elementToken && !automationId && !name && !controlType) {
    throw new Error('target requires at least one of elementToken, automationId, name, or controlType.');
  }
  const index = target.index ?? 0;
  if (!Number.isInteger(index) || index < 0 || index > 50) {
    throw new Error('target.index must be an integer between 0 and 50.');
  }
  if (target.invokePattern !== undefined && typeof target.invokePattern !== 'boolean') {
    throw new Error('target.invokePattern must be a boolean.');
  }
  const invokePattern = preserveTriStateInvoke ? target.invokePattern : (target.invokePattern ?? false);
  const waitForMs = target.waitForMs ?? 0;
  if (!Number.isInteger(waitForMs) || waitForMs < 0 || waitForMs > 10000) {
    throw new Error('target.waitForMs must be an integer between 0 and 10000.');
  }
  return {
    ...(hwnd !== undefined ? { hwnd } : {}),
    ...(elementToken ? { elementToken } : {}),
    ...(automationId ? { automationId } : {}),
    ...(name ? { name } : {}),
    ...(controlType ? { controlType } : {}),
    index,
    ...(preserveTriStateInvoke
      ? (invokePattern !== undefined ? { invokePattern } : {})
      : { invokePattern }),
    ...(target.waitForMs !== undefined ? { waitForMs } : {}),
  };
}

const SKYSHOT_STRUCTURAL_TYPES = new Set([
  'Pane', 'Group', 'Custom', 'Region', 'Separator', 'TitleBar', 'MenuBar', 'ToolBar', 'StatusBar', 'ScrollBar', 'Thumb',
]);

function sanitizeSkyshotText(value, maxLen = 80) {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (!collapsed) return '';
  const clipped = collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
  return clipped.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function uiMatchTupleKey(controlType, automationId, name) {
  return JSON.stringify([
    String(controlType || 'Unknown').toLowerCase(),
    String(automationId || '').toLowerCase(),
    String(name || '').toLowerCase(),
  ]);
}

function normalizeNodeBounds(b) {
  if (!b || typeof b !== 'object') return null;
  if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.width) || !Number.isFinite(b.height)) {
    return null;
  }
  if (b.width <= 0 || b.height <= 0) return null;
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

function boundsCenter(bounds) {
  if (!bounds) return null;
  return {
    x: Math.round(bounds.x + bounds.width / 2),
    y: Math.round(bounds.y + bounds.height / 2),
  };
}

function annotateTreeSnapshotElements(payload = {}, snapshotId) {
  const isFiltered = Array.isArray(payload?.matches);
  const hwnd = Number.isInteger(payload?.hwnd) ? payload.hwnd : 0;
  const keyCounts = new Map();
  const cacheElements = [];
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    const ctype = typeof node.controlType === 'string' && node.controlType ? node.controlType : 'Unknown';
    const rawName = typeof node.name === 'string' ? node.name.slice(0, 160) : '';
    const rawAid = typeof node.automationId === 'string' ? node.automationId.slice(0, 80) : '';
    const isPassword = node.isPassword === true;
    const safeValue = isPassword
      ? '[REDACTED_PASSWORD]'
      : (typeof node.value === 'string' ? node.value.slice(0, 160) : undefined);
    if (isPassword && node.value !== undefined) {
      node.value = '[REDACTED_PASSWORD]';
    }
    const tupleKey = uiMatchTupleKey(ctype, rawAid, rawName);
    const matchIndex = keyCounts.get(tupleKey) ?? 0;
    keyCounts.set(tupleKey, matchIndex + 1);
    const bounds = normalizeNodeBounds(node.bounds);
    const center = boundsCenter(bounds);
    if (cacheElements.length < UI_SNAPSHOT_MAX_ELEMENTS) {
      const token = `${snapshotId}:e${cacheElements.length + 1}`;
      node.elementToken = token;
      cacheElements.push({
        elementToken: token,
        matchIndex,
        hwnd,
        controlType: ctype,
        automationId: rawAid,
        name: rawName,
        ...(safeValue !== undefined ? { value: safeValue } : {}),
        bounds,
        center,
        isEnabled: node.isEnabled !== false,
        isOffscreen: node.isOffscreen === true,
        isPassword,
      });
    }
    if (!isFiltered && Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  if (isFiltered) {
    for (const match of payload.matches) visit(match);
  } else if (payload?.tree) {
    visit(payload.tree);
  }
  return cacheElements;
}

/**
 * Compute a deterministic diff between two cached UI snapshots keyed by (controlType, automationId, name, matchIndex).
 */
export function diffUiSnapshots(baseSnapshot, currentSnapshot) {
  if (!baseSnapshot || !currentSnapshot) return null;
  const baseList = Array.isArray(baseSnapshot.elements) ? baseSnapshot.elements : [];
  const currList = Array.isArray(currentSnapshot.elements) ? currentSnapshot.elements : [];
  const makeKey = el => JSON.stringify([
    String(el.controlType || 'Unknown'),
    String(el.automationId || ''),
    String(el.name || ''),
    Number.isInteger(el.matchIndex) ? el.matchIndex : 0,
  ]);
  const toSummary = el => ({
    elementToken: el.elementToken,
    controlType: el.controlType,
    automationId: el.automationId,
    name: el.name,
    matchIndex: el.matchIndex,
    ...(el.value !== undefined ? { value: el.isPassword ? '[REDACTED_PASSWORD]' : el.value } : {}),
    ...(el.center ? { center: el.center } : {}),
    isEnabled: el.isEnabled !== false,
    isOffscreen: el.isOffscreen === true,
  });

  const baseMap = new Map();
  for (const el of baseList) baseMap.set(makeKey(el), el);
  const currMap = new Map();
  for (const el of currList) currMap.set(makeKey(el), el);

  const added = [];
  const removed = [];
  const changed = [];
  let unchangedCount = 0;

  for (const [key, curr] of currMap.entries()) {
    const prev = baseMap.get(key);
    if (!prev) {
      added.push(toSummary(curr));
      continue;
    }
    const changes = {};
    const prevVal = prev.isPassword ? '[REDACTED_PASSWORD]' : prev.value;
    const currVal = curr.isPassword ? '[REDACTED_PASSWORD]' : curr.value;
    if (prevVal !== currVal) changes.value = { before: prevVal ?? null, after: currVal ?? null };
    if ((prev.isEnabled !== false) !== (curr.isEnabled !== false)) {
      changes.isEnabled = { before: prev.isEnabled !== false, after: curr.isEnabled !== false };
    }
    if ((prev.isOffscreen === true) !== (curr.isOffscreen === true)) {
      changes.isOffscreen = { before: prev.isOffscreen === true, after: curr.isOffscreen === true };
    }
    const prevB = prev.bounds ? `${prev.bounds.x},${prev.bounds.y},${prev.bounds.width},${prev.bounds.height}` : null;
    const currB = curr.bounds ? `${curr.bounds.x},${curr.bounds.y},${curr.bounds.width},${curr.bounds.height}` : null;
    if (prevB !== currB) {
      changes.bounds = { before: prev.bounds || null, after: curr.bounds || null };
    }
    if (Object.keys(changes).length > 0) {
      changed.push({
        elementToken: curr.elementToken,
        previousElementToken: prev.elementToken,
        controlType: curr.controlType,
        automationId: curr.automationId,
        name: curr.name,
        matchIndex: curr.matchIndex,
        changes,
      });
    } else {
      unchangedCount += 1;
    }
  }
  for (const [key, prev] of baseMap.entries()) {
    if (!currMap.has(key)) {
      removed.push(toSummary(prev));
    }
  }
  return {
    baseSnapshotId: baseSnapshot.snapshotId,
    added,
    removed,
    changed,
    unchangedCount,
  };
}

/**
 * Format a UIA tree or filtered matches payload into compact single-line skyshot or Markdown-like axtree text.
 * Backward-compatible when called without options.snapshotId.
 */
export function formatUiTreeSkyshot(payload = {}, options = {}) {
  const snapshotId = typeof options?.snapshotId === 'string' && options.snapshotId.trim()
    ? options.snapshotId.trim()
    : '';
  const style = options?.style === 'axtree' ? 'axtree' : 'skyshot';
  const isFiltered = Array.isArray(payload?.matches);
  const hwnd = Number.isInteger(payload?.hwnd) ? payload.hwnd : 0;
  const items = [];
  const cacheElements = [];
  const keyCounts = new Map();
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object') return;
    const ctype = typeof node.controlType === 'string' && node.controlType ? node.controlType : 'Unknown';
    const rawName = typeof node.name === 'string' ? node.name.slice(0, 160) : '';
    const rawAid = typeof node.automationId === 'string' ? node.automationId.slice(0, 80) : '';
    const aid = rawAid.replace(/[\r\n\t ]+/g, '').slice(0, 80);
    const isPassword = node.isPassword === true;
    const rawValue = isPassword
      ? '[REDACTED_PASSWORD]'
      : (typeof node.value === 'string' ? node.value.slice(0, 160) : undefined);
    const tupleKey = uiMatchTupleKey(ctype, rawAid, rawName);
    const matchIndex = keyCounts.get(tupleKey) ?? 0;
    keyCounts.set(tupleKey, matchIndex + 1);
    const bounds = normalizeNodeBounds(node.bounds);
    const center = boundsCenter(bounds);
    const hasLabel = Boolean(rawName.trim() || aid || (rawValue !== undefined && rawValue !== ''));
    const include = isFiltered || hasLabel || !SKYSHOT_STRUCTURAL_TYPES.has(ctype);
    if (include && items.length < UI_SNAPSHOT_MAX_ELEMENTS) {
      const idx = items.length + 1;
      const token = snapshotId ? `${snapshotId}:e${idx}` : '';
      const displayItem = {
        index: idx,
        ...(token ? { elementToken: token } : {}),
        controlType: ctype,
        name: rawName ? rawName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) : '',
        automationId: aid,
        ...(rawValue !== undefined ? { value: isPassword ? '[REDACTED_PASSWORD]' : rawValue.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80) } : {}),
        ...(center ? { center } : {}),
        isEnabled: node.isEnabled !== false,
        isOffscreen: node.isOffscreen === true,
        isPassword,
      };
      if (style === 'axtree') displayItem.depth = depth;
      items.push(displayItem);
      if (token) {
        cacheElements.push({
          elementToken: token,
          matchIndex,
          hwnd,
          controlType: ctype,
          automationId: rawAid,
          name: rawName,
          ...(rawValue !== undefined ? { value: rawValue } : {}),
          bounds,
          center,
          isEnabled: node.isEnabled !== false,
          isOffscreen: node.isOffscreen === true,
          isPassword,
        });
      }
    }
    if (!isFiltered && Array.isArray(node.children)) {
      const nextDepth = include ? depth + 1 : depth;
      for (const child of node.children) visit(child, nextDepth);
    }
  };
  if (isFiltered) {
    for (const match of payload.matches) visit(match, 0);
  } else if (payload?.tree) {
    visit(payload.tree, 0);
  }
  const lines = items.map(el => {
    const tag = el.elementToken ? `[${el.elementToken}]` : `[${el.index}]`;
    const parts = [tag, el.controlType];
    const safeName = sanitizeSkyshotText(el.name, 80);
    if (safeName) parts.push(`"${safeName}"`);
    if (el.automationId) parts.push(`id=${el.automationId}`);
    if (el.value !== undefined) {
      const safeVal = sanitizeSkyshotText(el.value, 80);
      if (safeVal) parts.push(`val="${safeVal}"`);
    }
    if (el.center) parts.push(`(${el.center.x},${el.center.y})`);
    if (!el.isEnabled) parts.push('[disabled]');
    if (el.isOffscreen) parts.push('[offscreen]');
    const body = parts.join(' ');
    if (style === 'axtree') {
      const indent = '  '.repeat(Math.min(Math.max(0, el.depth ?? 0), 8));
      return `${indent}- ${body}`;
    }
    return body;
  });
  const title = sanitizeSkyshotText(String(payload?.windowTitle || ''), 80);
  const inspected = Number.isInteger(payload?.inspectedNodes) ? payload.inspectedNodes : items.length;
  const truncated = payload?.truncated === true;
  const snapTag = snapshotId ? ` snapshot=${snapshotId}` : '';
  const header = `# Window: "${title}" hwnd=${hwnd}${snapTag} nodes=${inspected} shown=${items.length}${truncated ? ' [truncated]' : ''}`;
  const text = lines.length ? `${header}\n${lines.join('\n')}` : `${header}\n(no matching or labeled elements)`;
  return snapshotId
    ? { elements: items, cacheElements, lines, text }
    : { elements: items, lines, text };
}

const DESKTOP_BATCH_MAX_ACTIONS = 8;
const DESKTOP_BATCH_MAX_WAIT_MS = 15000;
const DESKTOP_BATCH_MOUSE_ACTIONS = new Set(['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'set_value']);
const DESKTOP_BATCH_ALL_ACTIONS = new Set([...DESKTOP_BATCH_MOUSE_ACTIONS, 'type', 'key', 'hotkey', 'wait']);
const DESKTOP_BATCH_ITEM_KEYS = new Set([
  'action', 'hwnd', 'deliveryMode', 'x', 'y', 'endX', 'endY', 'delta', 'coordSpace', 'screenshotBounds',
  'target', 'steps', 'holdMs', 'scrollAxis', 'text', 'key', 'keys', 'ms',
]);

function validateDeliveryModeOption(mode, label = 'deliveryMode') {
  if (mode === undefined) return undefined;
  if (typeof mode !== 'string' || !DESKTOP_DELIVERY_MODES.has(mode)) {
    throw new Error(`${label} must be "auto", "background", or "foreground".`);
  }
  return mode;
}

function validateOptionalHwnd(hwnd, label = 'hwnd') {
  if (hwnd === undefined) return null;
  if (!Number.isInteger(hwnd) || hwnd < 1 || hwnd > Number.MAX_SAFE_INTEGER) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return hwnd;
}

/**
 * Validate and normalize a bounded desktop_mouse batch (1..8 mouse/keyboard/wait actions).
 */
export function validateDesktopMouseBatch(actions, {
  defaultHwnd = null,
  defaultDeliveryMode = undefined,
  preserveTriStateInvoke = false,
} = {}) {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > DESKTOP_BATCH_MAX_ACTIONS) {
    throw new Error(`actions must be an array of 1 to ${DESKTOP_BATCH_MAX_ACTIONS} actions.`);
  }
  const normalized = [];
  let totalSleepMs = 0;
  let totalWaitBudgetMs = 0;
  for (let i = 0; i < actions.length; i++) {
    const item = actions[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`actions[${i}] must be an action object.`);
    }
    for (const key of Object.keys(item)) {
      if (!DESKTOP_BATCH_ITEM_KEYS.has(key)) {
        throw new Error(`actions[${i}] contains unsupported property: ${key}`);
      }
    }
    const act = item.action;
    if (typeof act !== 'string' || !DESKTOP_BATCH_ALL_ACTIONS.has(act)) {
      throw new Error(`actions[${i}].action is invalid: ${String(act)}`);
    }
    const itemHwnd = validateOptionalHwnd(item.hwnd, `actions[${i}].hwnd`);
    const itemDeliveryMode = validateDeliveryModeOption(item.deliveryMode, `actions[${i}].deliveryMode`);
    const effectiveHwnd = itemHwnd ?? defaultHwnd;
    if (act === 'wait') {
      const ms = item.ms;
      if (!Number.isInteger(ms) || ms < 0 || ms > 3000) {
        throw new Error(`actions[${i}].ms must be an integer between 0 and 3000.`);
      }
      totalSleepMs += ms;
      totalWaitBudgetMs += ms;
      if (totalWaitBudgetMs > DESKTOP_BATCH_MAX_WAIT_MS) {
        throw new Error(`Total batch wait and target.waitForMs budget must not exceed ${DESKTOP_BATCH_MAX_WAIT_MS}ms.`);
      }
      normalized.push({ action: 'wait', ms });
      continue;
    }
    if (act === 'type') {
      if (typeof item.text !== 'string' || !item.text.length || item.text.length > 4096) {
        throw new Error(`actions[${i}].text must be a string (1..4096 characters).`);
      }
      const kbMode = itemDeliveryMode ?? defaultDeliveryMode ?? (effectiveHwnd !== null ? 'auto' : 'foreground');
      normalized.push({
        action: 'type',
        text: item.text,
        ...(effectiveHwnd !== null ? { hwnd: effectiveHwnd } : {}),
        deliveryMode: kbMode,
      });
      continue;
    }
    if (act === 'key') {
      const kbMode = itemDeliveryMode ?? defaultDeliveryMode ?? (effectiveHwnd !== null ? 'auto' : 'foreground');
      normalized.push({
        action: 'key',
        vks: [resolveVirtualKey(item.key)],
        ...(effectiveHwnd !== null ? { hwnd: effectiveHwnd } : {}),
        deliveryMode: kbMode,
      });
      continue;
    }
    if (act === 'hotkey') {
      if (!Array.isArray(item.keys) || item.keys.length < 1 || item.keys.length > 6) {
        throw new Error(`actions[${i}].keys must be a non-empty array (1..6 keys).`);
      }
      const kbMode = itemDeliveryMode ?? defaultDeliveryMode ?? (effectiveHwnd !== null ? 'auto' : 'foreground');
      normalized.push({
        action: 'hotkey',
        vks: item.keys.map(resolveVirtualKey),
        ...(effectiveHwnd !== null ? { hwnd: effectiveHwnd } : {}),
        deliveryMode: kbMode,
      });
      continue;
    }
    if (act === 'set_value') {
      if (item.target === undefined) {
        throw new Error(`actions[${i}]: set_value requires a target selector.`);
      }
      if (typeof item.text !== 'string' || item.text.length > 4096) {
        throw new Error(`actions[${i}].text must be a string (0..4096 characters).`);
      }
    } else if (item.text !== undefined) {
      throw new Error(`actions[${i}]: text is only supported for "type" and "set_value".`);
    }
    const steps = item.steps ?? 1;
    if (!Number.isInteger(steps) || steps < 1 || steps > 40) {
      throw new Error(`actions[${i}].steps must be an integer between 1 and 40.`);
    }
    const holdMs = item.holdMs ?? 0;
    if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > 1000) {
      throw new Error(`actions[${i}].holdMs must be an integer between 0 and 1000.`);
    }
    const scrollAxis = item.scrollAxis ?? 'vertical';
    if (!['vertical', 'horizontal'].includes(scrollAxis)) {
      throw new Error(`actions[${i}].scrollAxis must be "vertical" or "horizontal".`);
    }
    const delta = item.delta ?? -360;
    if (!Number.isInteger(delta) || delta < -2400 || delta > 2400) {
      throw new Error(`actions[${i}].delta must be an integer between -2400 and 2400.`);
    }
    let target = null;
    let coordSpace = 'virtual_px';
    let x = null;
    let y = null;
    let endX = null;
    let endY = null;
    if (item.target !== undefined) {
      if (!['move', 'click', 'double_click', 'right_click', 'middle_click', 'set_value'].includes(act)) {
        throw new Error(`actions[${i}]: target selector is only supported for move, click, double_click, right_click, middle_click, and set_value.`);
      }
      if (item.x !== undefined || item.y !== undefined || item.endX !== undefined || item.endY !== undefined) {
        throw new Error(`actions[${i}]: Cannot combine target selector with explicit x/y coordinates.`);
      }
      if (item.coordSpace !== undefined || item.screenshotBounds !== undefined) {
        throw new Error(`actions[${i}]: Cannot combine target selector with coordSpace or screenshotBounds.`);
      }
      target = validateDesktopTargetSelector(item.target, { preserveTriStateInvoke });
      const targetWaitMs = target.waitForMs ?? 0;
      totalWaitBudgetMs += targetWaitMs;
      totalSleepMs += targetWaitMs;
      if (totalWaitBudgetMs > DESKTOP_BATCH_MAX_WAIT_MS) {
        throw new Error(`Total batch wait and target.waitForMs budget must not exceed ${DESKTOP_BATCH_MAX_WAIT_MS}ms.`);
      }
    } else if ((item.coordSpace ?? 'virtual_px') === 'normalized_1000' && item.screenshotBounds === undefined) {
      resolveDesktopMouseCoordinates(item, { x: 0, y: 0, width: 1000, height: 1000 });
      coordSpace = 'normalized_1000';
      x = item.x ?? null;
      y = item.y ?? null;
      endX = item.endX ?? null;
      endY = item.endY ?? null;
    } else {
      const resolved = resolveDesktopMouseCoordinates(item);
      x = resolved.x;
      y = resolved.y;
      endX = resolved.endX;
      endY = resolved.endY;
    }
    totalSleepMs += act === 'drag' ? (steps + 1) * holdMs : holdMs;
    const mouseMode = itemDeliveryMode ?? defaultDeliveryMode ?? 'auto';
    normalized.push({
      action: act,
      ...(effectiveHwnd !== null ? { hwnd: effectiveHwnd } : {}),
      deliveryMode: mouseMode,
      coordSpace,
      x,
      y,
      endX,
      endY,
      delta,
      steps,
      holdMs,
      scrollAxis,
      target,
      ...(act === 'set_value' ? { text: item.text } : {}),
    });
  }
  return { actions: normalized, totalSleepMs };
}

function verifyLocalNonSymlinkFile(candidatePath, platform = process.platform) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || /[\x00-\x1f\x7f]/.test(candidatePath)) {
    return null;
  }
  const trimmed = candidatePath.trim();
  if (/^[\\/]{2}/.test(trimmed) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
    return null;
  }
  if (platform === 'win32') {
    if (!/^[A-Za-z]:\\/.test(trimmed)) return null;
  } else if (!path.isAbsolute(trimmed)) {
    return null;
  }
  let st;
  try {
    st = fs.lstatSync(trimmed);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink()) return null;
  let parentStat;
  try {
    parentStat = fs.lstatSync(path.dirname(trimmed));
  } catch {
    return null;
  }
  if (parentStat.isSymbolicLink()) return null;
  let real;
  try {
    real = fs.realpathSync.native(trimmed);
  } catch {
    return null;
  }
  if (/^[\\/]{2}/.test(real)) return null;
  if (platform === 'win32' && !/^[A-Za-z]:\\/.test(real)) return null;
  return real;
}

/**
 * Strictly resolve cua-driver.exe to a verified local non-symlink absolute path.
 * Never allows CWD-relative entries, UNC paths, or symlinks.
 */
export function resolveCuaDriverExecutable({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const candidates = [];
  const pathApi = platform === 'win32' ? path.win32 : path;
  const exeName = 'cua-driver.exe';
  const localAppData = typeof env?.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
  if (localAppData && !/^[\\/]{2}/.test(localAppData) && (platform !== 'win32' || /^[A-Za-z]:\\/.test(localAppData))) {
    candidates.push(pathApi.join(localAppData, 'cua-driver', exeName));
  }
  const userProfile = (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) || (typeof homedir === 'string' ? homedir.trim() : '');
  if (userProfile && !/^[\\/]{2}/.test(userProfile) && (platform !== 'win32' || /^[A-Za-z]:\\/.test(userProfile))) {
    candidates.push(pathApi.join(userProfile, '.local', 'bin', exeName));
  }
  let rawPath = '';
  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      if (/^path$/i.test(k) && typeof v === 'string' && v.trim()) {
        rawPath = rawPath ? `${rawPath}${platform === 'win32' ? ';' : ':'}${v}` : v;
      }
    }
  }
  if (rawPath) {
    const sep = platform === 'win32' ? ';' : ':';
    for (const rawDir of rawPath.split(sep)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1').trim();
      if (!dir || dir === '.' || dir === '..') continue;
      if (/^[\\/]{2}/.test(dir) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dir)) continue;
      if (platform === 'win32' ? !/^[A-Za-z]:\\/.test(dir) : !path.isAbsolute(dir)) continue;
      candidates.push(pathApi.join(dir, exeName));
    }
  }
  const seen = new Set();
  for (const cand of candidates) {
    const key = platform === 'win32' ? cand.toLowerCase() : cand;
    if (seen.has(key)) continue;
    seen.add(key);
    const verified = verifyLocalNonSymlinkFile(cand, platform);
    if (verified) return verified;
  }
  return null;
}

/**
 * Determine cua-driver telemetryDisabled strictly from ~/.cua-driver/config.json (telemetry_enabled === false),
 * returning null if absent or unreadable.
 */
export function readCuaDriverTelemetryDisabled(homedir = os.homedir()) {
  if (typeof homedir !== 'string' || !homedir.trim()) return null;
  const configPath = path.join(homedir, '.cua-driver', 'config.json');
  try {
    const st = fs.lstatSync(configPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 65536) return null;
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.telemetry_enabled !== 'boolean') return null;
    return parsed.telemetry_enabled === false;
  } catch {
    return null;
  }
}

function buildForegroundSnapshotPs(win32Class) {
  return [
    'function Get-ForegroundSnapshot {',
    `  $fg = [${win32Class}]::GetForegroundWindow()`,
    '  if ($fg -eq [IntPtr]::Zero) { return @{ hwnd = 0; processName = ""; titleSha256 = $null } }',
    '  [uint32]$fgPid = 0',
    `  [void][${win32Class}]::GetWindowThreadProcessId($fg, [ref]$fgPid)`,
    '  $pname = ""',
    '  if ($fgPid -gt 0) {',
    '    try { $pname = ([System.Diagnostics.Process]::GetProcessById([int]$fgPid)).ProcessName } catch { $pname = "" }',
    '  }',
    `  $rawTitle = [${win32Class}]::ReadWindowTitle($fg)`,
    '  $sha = [System.Security.Cryptography.SHA256]::Create()',
    '  try {',
    '    $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes([string]$rawTitle))',
    '    $titleSha = ([System.BitConverter]::ToString($hashBytes) -replace "-", "").ToLowerInvariant()',
    '  } finally {',
    '    $sha.Dispose()',
    '  }',
    '  return @{ hwnd = $fg.ToInt64(); processName = $pname; titleSha256 = $titleSha }',
    '}',
  ].join('\n');
}

function buildTestPolicyAllowedPs() {
  return [
    'function Test-PolicyAllowed {',
    '  if (-not $p.policyFilePath) { return @{ allowed = $true; reason = "" } }',
    '  if (-not (Test-Path -LiteralPath ([string]$p.policyFilePath))) { return @{ allowed = $true; reason = "" } }',
    '  try {',
    '    $rawPol = [System.IO.File]::ReadAllText([string]$p.policyFilePath, [System.Text.Encoding]::UTF8)',
    '    $pol = $rawPol | ConvertFrom-Json',
    '    if ($null -eq $pol -or $pol -is [array] -or -not ($pol -is [pscustomobject])) {',
    '      return @{ allowed = $false; reason = "policy_unreadable" }',
    '    }',
    '    if ($pol.paused -eq $true) { return @{ allowed = $false; reason = "bridge_paused" } }',
    '    if ($pol.computerUseEnabled -eq $false) { return @{ allowed = $false; reason = "computer_use_disabled" } }',
    '    return @{ allowed = $true; reason = "" }',
    '  } catch {',
    '    return @{ allowed = $false; reason = "policy_unreadable" }',
    '  }',
    '}',
  ].join('\n');
}

function buildCuDiagnosticsPs(win32Class) {
  return [
    'function Get-VisibleWindowHints {',
    '  $hints = New-Object System.Collections.ArrayList',
    '  try {',
    `    $fgHint = [${win32Class}]::GetForegroundWindow()`,
    `    foreach ($h in [${win32Class}]::ListTopLevelWindows()) {`,
    '      if ($hints.Count -ge 12) { break }',
    `      $t = [${win32Class}]::ReadWindowTitle($h)`,
    '      if ([string]::IsNullOrWhiteSpace($t)) { continue }',
    '      [uint32]$hp = 0',
    `      [void][${win32Class}]::GetWindowThreadProcessId($h, [ref]$hp)`,
    '      $pn = ""',
    '      if ($hp -gt 0) { try { $pn = ([System.Diagnostics.Process]::GetProcessById([int]$hp)).ProcessName } catch {} }',
    '      [void]$hints.Add(@{',
    '        hwnd = $h.ToInt64()',
    '        title = if ($t.Length -gt 120) { $t.Substring(0, 120) } else { $t }',
    '        processName = $pn',
    `        isMinimized = [bool][${win32Class}]::IsIconic($h)`,
    '        isForeground = ($h -eq $fgHint)',
    '      })',
    '    }',
    '  } catch {}',
    '  return @($hints)',
    '}',
    'function Throw-StructuredCuError([string]$code, [string]$message, [IntPtr]$targetHwnd = [IntPtr]::Zero, [bool]$includeWindows = $true) {',
    `  $dState = try { [${win32Class}]::GetInputDesktopState() } catch { "unknown" }`,
    `  $curElev = try { [bool][${win32Class}]::IsCurrentProcessElevated() } catch { $false }`,
    `  $tgtElev = if ($targetHwnd -ne [IntPtr]::Zero) { try { [${win32Class}]::GetWindowElevationState($targetHwnd) } catch { "unknown" } } else { "unknown" }`,
    '  $payload = @{',
    '    ok = $false',
    '    error = $message',
    '    errorCode = $code',
    '    blocker = @{',
    '      desktopState = $dState',
    '      currentProcessElevated = $curElev',
    '      targetWindowElevated = $tgtElev',
    '    }',
    '  }',
    '  if ($includeWindows) { $payload.availableWindows = @(Get-VisibleWindowHints) }',
    '  $ex = New-Object System.Exception($message)',
    '  $ex.Data["acStructuredError"] = $payload',
    '  throw $ex',
    '}',
  ].join('\n');
}

function buildUiaDfsSearchPs() {
  return [
    '$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker',
    '$exactHits = New-Object System.Collections.ArrayList',
    '$partialHits = New-Object System.Collections.ArrayList',
    '$stack = New-Object System.Collections.Stack',
    '$stack.Push(@{ el = $root; depth = 0 })',
    '$visited = 0; $maxVisit = 1500; $maxDepth = 12',
    '$useExactEmpty = ($t.exactEmptyMatch -eq $true)',
    '$hasExpectedCenter = ($null -ne $t.expectedCenter)',
    'while ($stack.Count -gt 0 -and $visited -lt $maxVisit) {',
    '  $qItem = $stack.Pop(); $el = $qItem.el; $depth = [int]$qItem.depth; $visited++',
    '  try {',
    '    $cur = $el.Current',
    '    $ctype = try { ($cur.ControlType.ProgrammaticName -replace "^ControlType\\.", "") } catch { "Unknown" }',
    '    $nm = if ($cur.Name) { [string]$cur.Name } else { "" }',
    '    $aid = if ($cur.AutomationId) { [string]$cur.AutomationId } else { "" }',
    '    if ($useExactEmpty) {',
    '      $nmCmp = if ($nm.Length -gt 160) { $nm.Substring(0, 160) } else { $nm }',
    '      $aidCmp = if ($aid.Length -gt 80) { $aid.Substring(0, 80) } else { $aid }',
    '      $okType = ($ctype -ieq [string]$t.controlType)',
    '      $okAid = ($aidCmp -ieq [string]$t.automationId)',
    '      if ($okType -and $okAid -and ($nmCmp -ieq [string]$t.name)) {',
    '        [void]$exactHits.Add($el)',
    '        if (-not $hasExpectedCenter -and $exactHits.Count -gt $wantIdx) { break }',
    '      }',
    '    } else {',
    '      $okType = (-not $t.controlType) -or ($ctype -ieq [string]$t.controlType)',
    '      $okAid = (-not $t.automationId) -or ($aid -ieq [string]$t.automationId)',
    '      if ($okType -and $okAid) {',
    '        if (-not $t.name -or ($nm -ieq [string]$t.name)) {',
    '          [void]$exactHits.Add($el)',
    '          if (-not $hasExpectedCenter -and $exactHits.Count -gt $wantIdx) { break }',
    '        } elseif ($nm.IndexOf([string]$t.name, [StringComparison]::OrdinalIgnoreCase) -ge 0) {',
    '          [void]$partialHits.Add($el)',
    '        }',
    '      }',
    '    }',
    '    if ($depth -lt $maxDepth) {',
    '      $kids = New-Object System.Collections.ArrayList',
    '      $child = try { $walker.GetFirstChild($el) } catch { $null }',
    '      while ($null -ne $child) {',
    '        [void]$kids.Add($child)',
    '        $child = try { $walker.GetNextSibling($child) } catch { $null }',
    '      }',
    '      for ($ci = $kids.Count - 1; $ci -ge 0; $ci--) {',
    '        $stack.Push(@{ el = $kids[$ci]; depth = ($depth + 1) })',
    '      }',
    '    }',
    '  } catch {}',
    '}',
    '$pool = if ($hasExpectedCenter -and $exactHits.Count -gt 0) { $exactHits } elseif ($exactHits.Count -gt $wantIdx) { $exactHits } elseif (-not $useExactEmpty -and $exactHits.Count -eq 0 -and $partialHits.Count -gt $wantIdx) { $partialHits } else { $null }',
  ].join('\n');
}

function buildUiaPickElementPs() {
  return [
    'if ($null -ne $t.expectedCenter -and $pool.Count -gt 0) {',
    '  $bestEl = $null; $bestDist = [double]::PositiveInfinity',
    '  $expX = [double]$t.expectedCenter.x; $expY = [double]$t.expectedCenter.y',
    '  foreach ($cand in $pool) {',
    '    try {',
    '      $cbr = $cand.Current.BoundingRectangle',
    '      if (-not $cbr.IsEmpty -and -not [double]::IsInfinity($cbr.X) -and -not [double]::IsInfinity($cbr.Width) -and $cbr.Width -gt 0 -and $cbr.Height -gt 0) {',
    '        $cx = $cbr.X + ($cbr.Width / 2.0); $cy = $cbr.Y + ($cbr.Height / 2.0)',
    '        $dist = (($cx - $expX) * ($cx - $expX)) + (($cy - $expY) * ($cy - $expY))',
    '        if ($dist -lt $bestDist) { $bestDist = $dist; $bestEl = $cand }',
    '      }',
    '    } catch {}',
    '  }',
    '  if ($null -ne $bestEl) { $targetEl = $bestEl } elseif ($pool.Count -gt $wantIdx) { $targetEl = $pool[$wantIdx] } else { $targetEl = $pool[0] }',
    '} else {',
    '  $targetEl = $pool[$wantIdx]',
    '}',
  ].join('\n');
}

function buildBgPostMsgHelperPs() {
  return [
    'function Invoke-BgPostMsg([IntPtr]$h, [uint32]$msg, [UIntPtr]$wp, [IntPtr]$lp, [IntPtr]$rootForErr) {',
    '  $okPost = [ACInputWin32]::PostMessageW($h, $msg, $wp, $lp)',
    '  if (-not $okPost) {',
    '    $lastErr = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()',
    '    Throw-StructuredCuError "background_delivery_unsupported" ("Win32 PostMessageW failed for hwnd=" + $h.ToInt64() + " (lastError=" + $lastErr + ").") $rootForErr $false',
    '  }',
    '}',
  ].join('\n');
}

function buildBgMousePostPs() {
  return [
    'function Send-BackgroundMouse([IntPtr]$rootHwnd, [string]$act, $px, $py, [int]$deltaVal, [string]$scrollAxisVal, [int]$holdMsVal, [IntPtr]$uiaNativeHwnd) {',
    '  if ($act -eq "drag") { Throw-StructuredCuError "background_delivery_unsupported" "drag is not supported in background deliveryMode." $rootHwnd $false }',
    '  if ($rootHwnd -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($rootHwnd)) { Throw-StructuredCuError "window_not_found" ("Target window hwnd=" + $rootHwnd.ToInt64() + " does not exist for background mouse delivery.") ([IntPtr]::Zero) $true }',
    '  $curElev = try { [bool][ACInputWin32]::IsCurrentProcessElevated() } catch { $false }',
    '  $tgtElev = try { [ACInputWin32]::GetWindowElevationState($rootHwnd) } catch { "unknown" }',
    '  if (($tgtElev -eq "elevated" -or $tgtElev -eq "access_denied") -and -not $curElev) {',
    '    Throw-StructuredCuError "background_delivery_unsupported" ("Background PostMessageW blocked by UIPI/elevation boundary for hwnd=" + $rootHwnd.ToInt64() + ".") $rootHwnd $false',
    '  }',
    '  if ($null -eq $px -or $null -eq $py) {',
    '    $wr = New-Object ACInputWin32+RECT',
    '    if (-not [ACInputWin32]::GetWindowRect($rootHwnd, [ref]$wr)) { Throw-StructuredCuError "window_unavailable" ("GetWindowRect failed for hwnd=" + $rootHwnd.ToInt64() + ".") $rootHwnd $true }',
    '    $px = [int][Math]::Round(($wr.Left + $wr.Right) / 2.0)',
    '    $py = [int][Math]::Round(($wr.Top + $wr.Bottom) / 2.0)',
    '  }',
    '  $startHwnd = if ($uiaNativeHwnd -ne [IntPtr]::Zero -and [ACInputWin32]::IsWindow($uiaNativeHwnd)) { $uiaNativeHwnd } else { $rootHwnd }',
    '  $clientPt = New-Object ACInputWin32+POINT',
    '  $postHwnd = [ACInputWin32]::ResolveDeepestChildAtScreenPoint($startHwnd, [int]$px, [int]$py, [ref]$clientPt)',
    '  if ($postHwnd -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($postHwnd)) { $postHwnd = $startHwnd }',
    '  $clientLp = [ACInputWin32]::PackCoordsLParam([int]$clientPt.X, [int]$clientPt.Y)',
    '  $screenLp = [ACInputWin32]::PackCoordsLParam([int]$px, [int]$py)',
    '  $posted = 0',
    '  switch ($act) {',
    '    "move" { Invoke-BgPostMsg $postHwnd 0x0200 ([UIntPtr]::Zero) $clientLp $rootHwnd; $posted += 1 }',
    '    "click" {',
    '      Invoke-BgPostMsg $postHwnd 0x0200 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      Invoke-BgPostMsg $postHwnd 0x0201 ([UIntPtr]0x0001) $clientLp $rootHwnd',
    '      if ($holdMsVal -gt 0) { Start-Sleep -Milliseconds $holdMsVal }',
    '      Invoke-BgPostMsg $postHwnd 0x0202 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      $posted += 3',
    '    }',
    '    "double_click" {',
    '      Invoke-BgPostMsg $postHwnd 0x0200 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      Invoke-BgPostMsg $postHwnd 0x0201 ([UIntPtr]0x0001) $clientLp $rootHwnd',
    '      Invoke-BgPostMsg $postHwnd 0x0202 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      Invoke-BgPostMsg $postHwnd 0x0203 ([UIntPtr]0x0001) $clientLp $rootHwnd',
    '      Invoke-BgPostMsg $postHwnd 0x0202 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      $posted += 5',
    '    }',
    '    "right_click" {',
    '      Invoke-BgPostMsg $postHwnd 0x0200 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      Invoke-BgPostMsg $postHwnd 0x0204 ([UIntPtr]0x0002) $clientLp $rootHwnd',
    '      if ($holdMsVal -gt 0) { Start-Sleep -Milliseconds $holdMsVal }',
    '      Invoke-BgPostMsg $postHwnd 0x0205 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      $posted += 3',
    '    }',
    '    "middle_click" {',
    '      Invoke-BgPostMsg $postHwnd 0x0200 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      Invoke-BgPostMsg $postHwnd 0x0207 ([UIntPtr]0x0010) $clientLp $rootHwnd',
    '      if ($holdMsVal -gt 0) { Start-Sleep -Milliseconds $holdMsVal }',
    '      Invoke-BgPostMsg $postHwnd 0x0208 ([UIntPtr]::Zero) $clientLp $rootHwnd',
    '      $posted += 3',
    '    }',
    '    "scroll" {',
    '      $wheelMsg = if ($scrollAxisVal -eq "horizontal") { [uint32]0x020E } else { [uint32]0x020A }',
    '      $wheelWp = [ACInputWin32]::PackWheelWParam([int]$deltaVal)',
    '      Invoke-BgPostMsg $postHwnd $wheelMsg $wheelWp $screenLp $rootHwnd',
    '      $posted += 1',
    '    }',
    '    default { Throw-StructuredCuError "background_delivery_unsupported" ("Unsupported background mouse action: " + $act) $rootHwnd $false }',
    '  }',
    '  return @{ dispatched = $posted; targetHwnd = $postHwnd.ToInt64() }',
    '}',
  ].join('\n');
}

function buildBgKeyboardPostPs() {
  return [
    'function Send-BackgroundKeyboard([IntPtr]$rootHwnd, [string]$act, [string]$textVal, $vksVal) {',
    '  if ($act -eq "hotkey") { Throw-StructuredCuError "background_delivery_unsupported" "hotkey is not supported in background deliveryMode because PostMessageW cannot update modifier key state (GetKeyState/GetAsyncKeyState)." $rootHwnd $false }',
    '  if ($rootHwnd -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($rootHwnd)) { Throw-StructuredCuError "window_not_found" ("Target window hwnd=" + $rootHwnd.ToInt64() + " does not exist for background keyboard delivery.") ([IntPtr]::Zero) $true }',
    '  $curElev = try { [bool][ACInputWin32]::IsCurrentProcessElevated() } catch { $false }',
    '  $tgtElev = try { [ACInputWin32]::GetWindowElevationState($rootHwnd) } catch { "unknown" }',
    '  if (($tgtElev -eq "elevated" -or $tgtElev -eq "access_denied") -and -not $curElev) {',
    '    Throw-StructuredCuError "background_delivery_unsupported" ("Background PostMessageW keyboard delivery blocked by UIPI/elevation boundary for hwnd=" + $rootHwnd.ToInt64() + ".") $rootHwnd $false',
    '  }',
    '  $kbHwnd = [ACInputWin32]::ResolveKeyboardTargetWindow($rootHwnd)',
    '  if ($kbHwnd -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($kbHwnd)) { $kbHwnd = $rootHwnd }',
    '  $ext = @([uint16]0x21,[uint16]0x22,[uint16]0x23,[uint16]0x24,[uint16]0x25,[uint16]0x26,[uint16]0x27,[uint16]0x28,[uint16]0x2C,[uint16]0x2D,[uint16]0x2E,[uint16]0x5B,[uint16]0x5C,[uint16]0x5D,[uint16]0xA3,[uint16]0xA5)',
    '  $posted = 0',
    '  if ($act -eq "type") {',
    '    foreach ($ch in $textVal.ToCharArray()) {',
    '      $u = [uint16]$ch',
    '      if ($u -eq 13) { continue }',
    '      if ($u -eq 10) {',
    '        Invoke-BgPostMsg $kbHwnd 0x0100 ([UIntPtr]0x0D) ([ACInputWin32]::BuildKeyLParam(0x0D, $false, $false)) $rootHwnd',
    '        Invoke-BgPostMsg $kbHwnd 0x0102 ([UIntPtr]0x0D) ([IntPtr]1) $rootHwnd',
    '        Invoke-BgPostMsg $kbHwnd 0x0101 ([UIntPtr]0x0D) ([ACInputWin32]::BuildKeyLParam(0x0D, $true, $false)) $rootHwnd',
    '        $posted += 3',
    '        continue',
    '      }',
    '      if ($u -eq 9) {',
    '        Invoke-BgPostMsg $kbHwnd 0x0100 ([UIntPtr]0x09) ([ACInputWin32]::BuildKeyLParam(0x09, $false, $false)) $rootHwnd',
    '        Invoke-BgPostMsg $kbHwnd 0x0102 ([UIntPtr]0x09) ([IntPtr]1) $rootHwnd',
    '        Invoke-BgPostMsg $kbHwnd 0x0101 ([UIntPtr]0x09) ([ACInputWin32]::BuildKeyLParam(0x09, $true, $false)) $rootHwnd',
    '        $posted += 3',
    '        continue',
    '      }',
    '      Invoke-BgPostMsg $kbHwnd 0x0102 ([UIntPtr]$u) ([IntPtr]1) $rootHwnd',
    '      $posted += 1',
    '    }',
    '  } elseif ($act -eq "key") {',
    '    $vk = [uint32](@($vksVal)[0])',
    '    $isExt = ($ext -contains ([uint16]$vk))',
    '    Invoke-BgPostMsg $kbHwnd 0x0100 ([UIntPtr]$vk) ([ACInputWin32]::BuildKeyLParam($vk, $false, $isExt)) $rootHwnd',
    '    Invoke-BgPostMsg $kbHwnd 0x0101 ([UIntPtr]$vk) ([ACInputWin32]::BuildKeyLParam($vk, $true, $isExt)) $rootHwnd',
    '    $posted += 2',
    '  } else {',
    '    Throw-StructuredCuError "background_delivery_unsupported" ("Unsupported background keyboard action: " + $act) $rootHwnd $false',
    '  }',
    '  return @{ dispatched = $posted; targetHwnd = $kbHwnd.ToInt64() }',
    '}',
  ].join('\n');
}

function buildUiaActionCascadePs(actionExpr, textExpr) {
  return [
    `if (${actionExpr} -eq "set_value") {`,
    '  $vpSet = $null',
    '  if ($targetEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vpSet) -and $null -ne $vpSet) {',
    '    if ($vpSet.Current.IsReadOnly) {',
    '      Throw-StructuredCuError "uia_pattern_unsupported" "Resolved UIA target ValuePattern is read-only for set_value." $hw $false',
    '    }',
    `    $vpSet.SetValue([string]${textExpr})`,
    '    $tMethod = "uia_set_value"',
    '    $uiaHandled = $true',
    '  } else {',
    '    Throw-StructuredCuError "uia_pattern_unsupported" "Resolved UIA target does not support ValuePattern for set_value." $hw $false',
    '  }',
    `} elseif (($t.invokePattern -eq $true) -and ${actionExpr} -eq "click") {`,
    '  $inv = $null; $tog = $null; $sel = $null; $ec = $null; $scr = $null',
    '  if ($targetEl.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv) -and $null -ne $inv) {',
    '    $inv.Invoke(); $tMethod = "uia_invoke"; $uiaHandled = $true',
    '  } elseif ($targetEl.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tog) -and $null -ne $tog) {',
    '    $tog.Toggle(); $tMethod = "uia_toggle"; $uiaHandled = $true',
    '  } elseif ($targetEl.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sel) -and $null -ne $sel) {',
    '    $sel.Select(); $tMethod = "uia_select_item"; $uiaHandled = $true',
    '  } elseif ($targetEl.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$ec) -and $null -ne $ec -and $ec.Current.ExpandCollapseState -ne [System.Windows.Automation.ExpandCollapseState]::LeafNode) {',
    '    if ($ec.Current.ExpandCollapseState -eq [System.Windows.Automation.ExpandCollapseState]::Expanded) { $ec.Collapse() } else { $ec.Expand() }',
    '    $tMethod = "uia_expand_collapse"; $uiaHandled = $true',
    '  } elseif ($targetEl.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scr) -and $null -ne $scr) {',
    '    $scr.ScrollIntoView()',
    '    $tBr = $targetEl.Current.BoundingRectangle',
    '    $tBounds = if (-not $tBr.IsEmpty -and -not [double]::IsInfinity($tBr.X) -and -not [double]::IsInfinity($tBr.Width)) { @{ x = [int]$tBr.X; y = [int]$tBr.Y; width = [int]$tBr.Width; height = [int]$tBr.Height } } else { $null }',
    '    if ($null -eq $tBounds -or $tBounds.width -le 0 -or $tBounds.height -le 0) { $tMethod = "uia_scroll_item"; $uiaHandled = $true } else { $tMethod = "uia_scroll_item_send_input" }',
    '  }',
    '}',
  ].join('\n');
}

function getFederatedRouteHint(toolName) {
  if (typeof toolName !== 'string') return undefined;
  const idx = toolName.indexOf('__');
  if (idx <= 0) return undefined;
  const upstreamId = toolName.slice(0, idx);
  return /^[a-z][a-z0-9_]{1,23}$/.test(upstreamId) ? `federated:${upstreamId}` : undefined;
}

function isPlainJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveStdioSecurityPaths(options = {}, baseEnv = process.env) {
  const rawMcpModuleDir = path.dirname(fileURLToPath(import.meta.url));
  const mcpModuleDir = (() => {
    try {
      return typeof fs.realpathSync?.native === 'function' ? fs.realpathSync.native(rawMcpModuleDir) : rawMcpModuleDir;
    } catch {
      return rawMcpModuleDir;
    }
  })();
  const inferredInstallDir = POLICY_INSTALL_DIR_RE.test(mcpModuleDir)
    ? path.resolve(mcpModuleDir, '..', '..', '..')
    : (POLICY_IMMUTABLE_RELEASE_DIR_RE.test(mcpModuleDir)
      ? path.resolve(mcpModuleDir, '..', '..', '..', '..')
      : null);
  const policyFilePath = typeof options.policyFilePath === 'string' && options.policyFilePath.trim()
    ? options.policyFilePath.trim()
    : (typeof baseEnv?.AC_BRIDGE_POLICY_FILE === 'string' && baseEnv.AC_BRIDGE_POLICY_FILE.trim()
      ? baseEnv.AC_BRIDGE_POLICY_FILE.trim()
      : (inferredInstallDir
        ? path.join(inferredInstallDir, 'bridge-policy.json')
        : null));
  const auditLogPath = typeof options.auditLogPath === 'string' && options.auditLogPath.trim()
    ? options.auditLogPath.trim()
    : (typeof baseEnv?.AC_BRIDGE_AUDIT_LOG === 'string' && baseEnv.AC_BRIDGE_AUDIT_LOG.trim()
      ? baseEnv.AC_BRIDGE_AUDIT_LOG.trim()
      : (policyFilePath
        ? path.join(path.dirname(policyFilePath), 'audit.jsonl')
        : (inferredInstallDir
          ? path.join(inferredInstallDir, 'audit.jsonl')
          : null)));
  return { policyFilePath, auditLogPath };
}

// Managed stdio runs in a separate process. Recheck the Bridge scope on each request.
function managedScope(file) {
  if (!file) return null;
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    return resolveWorkspaceScope(config, path.dirname(file));
  } catch { return resolveWorkspaceScope(null); }
}

function containsPath(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export function resolveWorkspaceRoots(roots, dataDir, readOnly = false) {
  try {
    const controlDir = fs.realpathSync.native(dataDir);
    return roots.map(root => {
      if (!path.isAbsolute(root) || !fs.statSync(root).isDirectory()) throw new Error();
      const canonical = fs.realpathSync.native(root);
      if (containsPath(canonical, controlDir)) throw new Error();
      // A first-run directory must be separate from Bridge data and must not redirect.
      if (readOnly && (containsPath(controlDir, canonical) || path.relative(root, canonical) !== '' ||
          path.parse(canonical).root === canonical || (process.platform === 'win32' && !/^[a-z]:/i.test(root)))) {
        throw new Error();
      }
      return canonical;
    });
  } catch { return []; }
}

export const WORKSPACE_READ_ONLY_V1 = true;
export const WORKSPACE_TOOL_NAMES = Object.freeze(['read_file', 'write_file']);
const READ_ONLY_TOOLS = Object.freeze(['read_file']);

// Only a verified full-access configuration returns null. Unknown scopes have no tools.
export function resolveWorkspaceScope(config, dataDir) {
  const flag = config?.workspaceReadOnly;
  const readOnly = flag === true;
  const valid = flag === undefined || typeof flag === 'boolean';
  if (valid && !readOnly && config?.fullAccess === true) return null;
  const dirs = config?.workspaceRoots;
  const roots = valid && config?.fullAccess === false && Array.isArray(dirs) &&
    (!readOnly || (dirs.length === 1 &&
      (config.protectSensitivePaths === undefined || config.protectSensitivePaths === true)))
    ? resolveWorkspaceRoots(dirs, dataDir, readOnly) : [];
  const tools = !roots.length ? [] : readOnly ? READ_ONLY_TOOLS : WORKSPACE_TOOL_NAMES;
  const active = config?.paused ? [] : tools;
  const writable = active.includes('write_file');
  return {roots, tools, active, access:{
    version:1, mode:!roots.length ? 'unavailable' : readOnly ? 'read-only' : 'read-write',
    rootCount:roots.length, canRead:active.includes('read_file'), canCreate:writable, canOverwrite:writable,
  }};
}

export function workspaceCallAllowed(scope, name, target) {
  return scope === null || (scope.active.includes(name) && managedTargetAllowed(scope.roots, name, target));
}

export function managedTargetAllowed(roots, name, target) {
  if (!WORKSPACE_TOOL_NAMES.includes(name) || typeof target !== 'string' || !path.isAbsolute(target)) return false;
  try {
    if (path.basename(target).includes(':')) return false;
    const parent = fs.realpathSync.native(path.dirname(target));
    const file = path.join(parent, path.basename(target));
    if (path.resolve(target) !== file) return false;
    if (!roots.some(root => {
      const rel = path.relative(root, file);
      return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
    })) return false;
    const stat = fs.lstatSync(file, { throwIfNoEntry:false });
    return stat ? stat.isFile() && stat.nlink === 1 && fs.realpathSync.native(file) === file :
      name === 'write_file';
  } catch { return false; }
}

function defaultIsPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try { process.kill(num, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

export function createDesktopGuiLock({
  lockPath,
  timeoutMs = 8000,
  staleMs = 15000,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) {
    throw new Error('desktop_gui_lock_path_required');
  }
  const cleanPath = path.resolve(lockPath);
  const waitTimeoutMs = Number.isFinite(Number(timeoutMs)) ? Math.max(25, Number(timeoutMs)) : 8000;
  const staleAgeMs = Number.isFinite(Number(staleMs)) ? Math.max(25, Number(staleMs)) : 15000;
  const checkPid = typeof isPidAlive === 'function' ? isPidAlive : defaultIsPidAlive;

  return async function withDesktopGuiLock(fn) {
    fs.mkdirSync(path.dirname(cleanPath), { recursive: true });
    const deadline = Date.now() + waitTimeoutMs;
    let fd = null;
    let lockStat = null;
    while (true) {
      try {
        fd = fs.openSync(cleanPath, 'wx', 0o600);
        lockStat = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n', 'utf8');
        break;
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        let reclaim = false;
        try {
          const st = fs.lstatSync(cleanPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error('desktop_gui_lock_unsafe');
          }
          const raw = fs.readFileSync(cleanPath, 'utf8');
          const parsed = JSON.parse(raw);
          const ownerPid = Number(parsed?.pid);
          const createdAt = Number(parsed?.createdAt);
          if (!checkPid(ownerPid) || (Number.isFinite(createdAt) && Date.now() - createdAt > staleAgeMs)) {
            reclaim = true;
          }
        } catch (readErr) {
          if (readErr?.message === 'desktop_gui_lock_unsafe') throw readErr;
          try {
            const st = fs.lstatSync(cleanPath);
            if (Date.now() - st.mtimeMs > staleAgeMs) reclaim = true;
          } catch { /* retry */ }
        }
        if (reclaim) {
          try { fs.unlinkSync(cleanPath); } catch { /* raced cleanly */ }
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error('desktop_gui_busy: Another session is using physical desktop input.');
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      return await fn();
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try {
        const cur = fs.lstatSync(cleanPath, { bigint: true });
        if (lockStat && cur.dev === lockStat.dev && cur.ino === lockStat.ino) {
          fs.unlinkSync(cleanPath);
        }
      } catch { /* never unlink another owner's lock */ }
    }
  };
}

export function createWindowsFullMcpRuntime(options = {}) {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  const spawnImpl = options.spawn ?? spawn;
  const homedir = options.homedir ?? os.homedir();
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const uiSnapshotTtlMs = Number.isFinite(options.uiSnapshotTtlMs) && options.uiSnapshotTtlMs > 0
    ? Number(options.uiSnapshotTtlMs)
    : UI_SNAPSHOT_TTL_MS;
  const uiSnapshotMaxEntries = Number.isInteger(options.uiSnapshotMaxEntries) && options.uiSnapshotMaxEntries >= 1
    ? options.uiSnapshotMaxEntries
    : UI_SNAPSHOT_MAX_ENTRIES;
  const activeEphemeralPids = new Set();
  const sessions = new Map();
  const inFlightCreateKeys = new Set();
  const committedCreateKeys = new Set();
  const pendingIdemLocks = new Map();
  const uiSnapshotCache = new Map();
  let nextUiSnapshotSeq = 0;

  function makeStructuredCuError(errorCode, error, extra = {}) {
    return {
      __mcpError: true,
      error,
      structuredContent: {
        ok: false,
        errorCode,
        error,
        ...extra,
      },
    };
  }

  function evictExpiredUiSnapshots(nowMs) {
    for (const [id, entry] of uiSnapshotCache.entries()) {
      if (nowMs - entry.createdAt > uiSnapshotTtlMs) {
        uiSnapshotCache.delete(id);
      }
    }
  }

  function getUiSnapshot(snapshotId, nowMs = nowFn()) {
    if (typeof snapshotId !== 'string' || !snapshotId) return null;
    const entry = uiSnapshotCache.get(snapshotId);
    if (!entry) return null;
    if (nowMs - entry.createdAt > uiSnapshotTtlMs) {
      uiSnapshotCache.delete(snapshotId);
      return null;
    }
    // LRU touch
    uiSnapshotCache.delete(snapshotId);
    uiSnapshotCache.set(snapshotId, entry);
    return entry;
  }

  function findLatestUiSnapshotForHwnd(hwnd, excludeSnapshotId = '', nowMs = nowFn()) {
    evictExpiredUiSnapshots(nowMs);
    let latest = null;
    for (const entry of uiSnapshotCache.values()) {
      if (entry.hwnd !== hwnd || entry.snapshotId === excludeSnapshotId) continue;
      if (!latest || entry.seq > latest.seq) {
        latest = entry;
      }
    }
    return latest;
  }

  function mintUiSnapshotId() {
    nextUiSnapshotSeq += 1;
    return { seq: nextUiSnapshotSeq, snapshotId: `s${nextUiSnapshotSeq}` };
  }

  function storeUiSnapshot({ seq, snapshotId }, hwnd, elements, nowMs = nowFn()) {
    evictExpiredUiSnapshots(nowMs);
    const bounded = Array.isArray(elements) ? elements.slice(0, UI_SNAPSHOT_MAX_ELEMENTS) : [];
    const elementsByToken = new Map();
    for (const el of bounded) {
      if (el && typeof el.elementToken === 'string') {
        elementsByToken.set(el.elementToken, el);
      }
    }
    while (uiSnapshotCache.size >= uiSnapshotMaxEntries) {
      const oldestKey = uiSnapshotCache.keys().next().value;
      if (oldestKey === undefined) break;
      uiSnapshotCache.delete(oldestKey);
    }
    const entry = {
      seq,
      snapshotId,
      hwnd,
      createdAt: nowMs,
      elements: bounded,
      elementsByToken,
    };
    uiSnapshotCache.set(snapshotId, entry);
    return entry;
  }

  function resolveUiElementToken(token, { expectedHwnd = null, targetHwnd = undefined } = {}, nowMs = nowFn()) {
    const m = typeof token === 'string' ? UI_ELEMENT_TOKEN_RE.exec(token) : null;
    if (!m) {
      return {
        ok: false,
        error: makeStructuredCuError(
          'uia_token_stale',
          `UIA elementToken "${sanitizeAuditString(String(token || ''), 32)}" is invalid or stale. Call desktop_ui_tree to capture a fresh snapshot.`,
          { elementToken: sanitizeAuditString(String(token || ''), 32) },
        ),
      };
    }
    const snapshotId = m[1];
    const snap = getUiSnapshot(snapshotId, nowMs);
    if (!snap) {
      return {
        ok: false,
        error: makeStructuredCuError(
          'uia_token_stale',
          `UIA snapshot "${snapshotId}" for elementToken "${token}" is missing or expired. Call desktop_ui_tree to capture a fresh snapshot.`,
          { elementToken: token, snapshotId },
        ),
      };
    }
    const element = snap.elementsByToken.get(token);
    if (!element) {
      return {
        ok: false,
        error: makeStructuredCuError(
          'uia_token_stale',
          `UIA elementToken "${token}" was not found in snapshot "${snapshotId}". Call desktop_ui_tree to capture a fresh snapshot.`,
          { elementToken: token, snapshotId },
        ),
      };
    }
    if (expectedHwnd !== null && expectedHwnd !== snap.hwnd) {
      return {
        ok: false,
        error: makeStructuredCuError(
          'uia_token_stale',
          `UIA elementToken "${token}" belongs to hwnd=${snap.hwnd}, which does not match hwnd=${expectedHwnd}. Call desktop_ui_tree on the target window.`,
          { elementToken: token, snapshotId, expectedHwnd: snap.hwnd, providedHwnd: expectedHwnd },
        ),
      };
    }
    if (targetHwnd !== undefined && targetHwnd !== snap.hwnd) {
      return {
        ok: false,
        error: makeStructuredCuError(
          'uia_token_stale',
          `UIA elementToken "${token}" belongs to hwnd=${snap.hwnd}, which does not match target.hwnd=${targetHwnd}. Call desktop_ui_tree on the target window.`,
          { elementToken: token, snapshotId, expectedHwnd: snap.hwnd, providedHwnd: targetHwnd },
        ),
      };
    }
    return { ok: true, snapshot: snap, element };
  }

  const enforceSecurity = options.enforceSecurity === true || Boolean(options.managedConfig);
  const { policyFilePath: resolvedPolicyFilePath, auditLogPath: resolvedAuditLogPath } = resolveStdioSecurityPaths(options, baseEnv);
  const guiLockDir = typeof options.desktopGuiLockDir === 'string' && options.desktopGuiLockDir.trim()
    ? options.desktopGuiLockDir.trim()
    : (resolvedPolicyFilePath
      ? path.dirname(resolvedPolicyFilePath)
      : (resolvedAuditLogPath
        ? path.dirname(resolvedAuditLogPath)
        : (baseEnv?.LOCALAPPDATA ? path.join(baseEnv.LOCALAPPDATA, 'AgentContinueBridge') : os.tmpdir())));
  const desktopGuiLockPath = path.join(guiLockDir, 'desktop-gui.lock');
  const guiLockTimeoutMs = Number.isFinite(options.desktopGuiLockTimeoutMs) ? Math.max(25, Number(options.desktopGuiLockTimeoutMs)) : 8000;
  const guiLockStaleMs = Number.isFinite(options.desktopGuiLockStaleMs) ? Math.max(25, Number(options.desktopGuiLockStaleMs)) : 15000;
  const withDesktopGuiLock = createDesktopGuiLock({
    lockPath: desktopGuiLockPath,
    timeoutMs: guiLockTimeoutMs,
    staleMs: guiLockStaleMs,
  });
  const stdioPrincipal = options.principal ?? { type: 'openai-tunnel-stdio', clientId: 'openai-official-tunnel' };
  const federationDataDir = typeof options.federationDataDir === 'string' && options.federationDataDir.trim()
    ? options.federationDataDir.trim()
    : '';
  let upstreamFederation = options.upstreamFederation || null;
  let federationLoadPromise = null;
  let federationImportUnavailable = false;

  async function ensureFederationLoaded() {
    if (upstreamFederation) return upstreamFederation;
    if (!federationDataDir || federationImportUnavailable) return null;
    const configPath = path.join(federationDataDir, 'upstream-mcps.json');
    if (!fs.existsSync(configPath)) return null;
    if (federationLoadPromise) return federationLoadPromise;
    federationLoadPromise = (async () => {
      try {
        const mod = await import(new URL('../../bridge/upstream-mcp-federation.mjs', import.meta.url).href);
        if (typeof mod?.createUpstreamMcpFederation !== 'function') {
          federationImportUnavailable = true;
          return null;
        }
        upstreamFederation = mod.createUpstreamMcpFederation({
          dataDir: federationDataDir,
          env: baseEnv,
          ...(typeof options.federationFetchImpl === 'function' ? { fetchImpl: options.federationFetchImpl } : {}),
          ...(typeof options.federationLookupImpl === 'function' ? { lookupImpl: options.federationLookupImpl } : {}),
        });
        return upstreamFederation;
      } catch {
        federationImportUnavailable = true;
        return null;
      } finally {
        federationLoadPromise = null;
      }
    })();
    return federationLoadPromise;
  }

  function hasConfiguredFederation() {
    if (upstreamFederation) return true;
    if (!federationDataDir || federationImportUnavailable) return false;
    try {
      return fs.existsSync(path.join(federationDataDir, 'upstream-mcps.json'));
    } catch {
      return false;
    }
  }

  function preloadFederation() {
    return ensureFederationLoaded().catch(() => null);
  }

  function isFederatedToolNameSync(name) {
    if (typeof name !== 'string' || !name.includes('__')) return false;
    if (!upstreamFederation || typeof upstreamFederation.isFederatedTool !== 'function') return false;
    try {
      return Boolean(upstreamFederation.isFederatedTool(name));
    } catch {
      return false;
    }
  }

  async function listActiveToolsWithFederation(modern = false) {
    const tools = [...getActiveTools(modern)];
    const scope = managedScope(options.managedConfig);
    const state = enforceSecurity && security ? security.getState() : readRuntimePolicy();
    const paused = state.paused;
    if (!paused) {
      const fed = await ensureFederationLoaded();
      if (fed && typeof fed.listTools === 'function') {
        const allowMutating = enforceSecurity && security
          ? (state.fullAccess && scope === null)
          : (options.fullAccess !== false && options.workspaceReadOnly !== true && scope === null);
        const toolApprovalMode = effectiveApprovalMode(state, scope);
        const nativeNames = new Set(tools.map(tool => tool.name));
        try {
          const federatedTools = await fed.listTools({ allowMutating, toolApprovalMode });
          if (Array.isArray(federatedTools)) {
            for (const fedTool of federatedTools) {
              if (!fedTool || typeof fedTool.name !== 'string' || nativeNames.has(fedTool.name)) continue;
              nativeNames.add(fedTool.name);
              tools.push(fedTool);
            }
          }
        } catch { /* federation failure must never degrade native tools */ }
      }
    }
    return tools;
  }

  async function callCuStructured(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err?.structuredError && typeof err.structuredError === 'object') {
        return {
          __mcpError: true,
          error: String(err.structuredError.error || err.message || 'Windows desktop operation failed.'),
          structuredContent: err.structuredError,
        };
      }
      throw err;
    }
  }
  const defaultToolApprovalMode = options.toolApprovalMode === 'strict' ? 'strict' : 'auto';
  const security = options.securityGuard || (enforceSecurity
    ? createSecurityGuard({
        platform,
        homedir,
        policyFilePath: resolvedPolicyFilePath,
        auditLogPath: resolvedAuditLogPath,
        ...(Number.isFinite(options.maxAuditFileBytes) ? { maxAuditFileBytes: options.maxAuditFileBytes } : {}),
        ...(typeof options.fullAccess === 'boolean' ? { fullAccess: options.fullAccess } : {}),
        ...(typeof options.workspaceReadOnly === 'boolean' ? { workspaceReadOnly: options.workspaceReadOnly } : {}),
        ...(typeof options.protectSensitivePaths === 'boolean' ? { protectSensitivePaths: options.protectSensitivePaths } : {}),
        ...(Array.isArray(options.workspaceRoots) ? { workspaceRoots: options.workspaceRoots } : {}),
        ...(options.paused === true ? { paused: true } : {}),
        ...(typeof options.computerUseEnabled === 'boolean' ? { computerUseEnabled: options.computerUseEnabled } : {}),
        ...(typeof options.toolApprovalMode === 'string' ? { toolApprovalMode: options.toolApprovalMode } : {}),
      })
    : null);

  function shouldProtectSensitivePaths() {
    return security ? security.getState().protectSensitivePaths : options.protectSensitivePaths !== false;
  }

  function releasePendingIdempotencyLock(key) {
    if (typeof key !== 'string' || !key) return;
    const handle = pendingIdemLocks.get(key);
    if (!handle) return;
    pendingIdemLocks.delete(key);
    releaseIdempotencyLock(handle);
  }

  function readRuntimePolicy() {
    if (!resolvedPolicyFilePath) {
      return { paused: false, computerUseEnabled: true, toolApprovalMode: defaultToolApprovalMode, policyReadFailed: false };
    }
    try {
      if (!fs.existsSync(resolvedPolicyFilePath)) {
        return { paused: false, computerUseEnabled: true, toolApprovalMode: defaultToolApprovalMode, policyReadFailed: false };
      }
      const parsed = JSON.parse(fs.readFileSync(resolvedPolicyFilePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          (parsed.toolApprovalMode !== undefined && parsed.toolApprovalMode !== 'auto' && parsed.toolApprovalMode !== 'strict')) {
        return { paused: true, computerUseEnabled: false, toolApprovalMode: 'strict', policyReadFailed: true };
      }
      return {
        paused: parsed.paused === true,
        computerUseEnabled: parsed.computerUseEnabled !== false,
        toolApprovalMode: parsed.toolApprovalMode === 'auto' || parsed.toolApprovalMode === 'strict'
          ? parsed.toolApprovalMode
          : defaultToolApprovalMode,
        policyReadFailed: false,
      };
    } catch {
      return { paused: true, computerUseEnabled: false, toolApprovalMode: 'strict', policyReadFailed: true };
    }
  }

  function effectiveApprovalMode(state = null, scope = managedScope(options.managedConfig)) {
    const s = state || (enforceSecurity && security ? security.getState() : readRuntimePolicy());
    if (scope !== null || options.fullAccess === false || options.workspaceReadOnly === true ||
        s.policyReadFailed || s.paused || s.fullAccess === false || s.workspaceReadOnly === true) {
      return 'strict';
    }
    return s.toolApprovalMode === 'strict' ? 'strict' : 'auto';
  }

  function getPolicySignature() {
    const scope = managedScope(options.managedConfig);
    const state = enforceSecurity && security ? security.getState() : readRuntimePolicy();
    const approvalMode = effectiveApprovalMode(state, scope);
    const scopeKey = scope === null ? 'full' : `scoped:${scope.active.join(',')}`;
    return JSON.stringify([
      Boolean(state.paused),
      Boolean(state.computerUseEnabled),
      approvalMode,
      scopeKey,
    ]);
  }

  function getActiveTools(modern = false) {
    const scope = managedScope(options.managedConfig);
    if (enforceSecurity && security) {
      const state = security.getState();
      const { computerUseEnabled: cuEnabled, paused } = state;
      if (modern && paused) return [];
      const approvalMode = effectiveApprovalMode(state, scope);
      const filtered = cuEnabled ? TOOLS : TOOLS.filter(tool => !COMPUTER_USE_TOOLS.has(tool.name));
      return filtered
        .filter(tool => scope === null || (!paused && scope.active.includes(tool.name)))
        .map(tool => annotateToolDefinition(tool, { toolApprovalMode: approvalMode }));
    }
    const policy = readRuntimePolicy();
    if (modern && policy.paused) return [];
    const approvalMode = effectiveApprovalMode(policy, scope);
    const filtered = policy.computerUseEnabled ? TOOLS : TOOLS.filter(tool => !COMPUTER_USE_TOOL_SET.has(tool.name));
    return filtered.map(tool => annotateToolDefinition(tool, { toolApprovalMode: approvalMode }));
  }

  function cleanupAllChildren() {
    for (const pid of activeEphemeralPids) {
      terminateProcessTreeSync(pid, baseEnv, platform);
    }
    activeEphemeralPids.clear();
    for (const session of sessions.values()) {
      if (session.running && session.pid) {
        terminateProcessTreeSync(session.pid, baseEnv, platform);
      }
      try { session.child?.stdin?.destroy(); } catch { }
      try { session.child?.stdout?.destroy(); } catch { }
      try { session.child?.stderr?.destroy(); } catch { }
      session.running = false;
    }
  }

  function runBoundedChild({ file, args, cwd, timeoutSeconds, stdinBytes, extraEnv }) {
    return new Promise((resolve, reject) => {
      const env = { ...buildChildEnv(baseEnv), ...(extraEnv || {}) };
      let resolvedCwd;
      if (cwd !== undefined) {
        resolvedCwd = expandHomePath(cwd, homedir);
        let dirStat;
        try { dirStat = fs.statSync(resolvedCwd); } catch {
          reject(new Error(`Working directory does not exist: ${resolvedCwd}`));
          return;
        }
        if (!dirStat.isDirectory()) {
          reject(new Error(`Working directory is not a directory: ${resolvedCwd}`));
          return;
        }
      }
      let child;
      try {
        child = spawnImpl(file, args, {
          cwd: resolvedCwd,
          env,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(new Error(`Failed to launch executable: ${err?.message || 'spawn_failed'}`));
        return;
      }

      const pid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
      if (pid) activeEphemeralPids.add(pid);

      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const finish = payload => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pid) activeEphemeralPids.delete(pid);
        resolve(payload);
      };

      child.stdin?.on('error', () => {});
      child.stdout?.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        if (stdoutBytes < MAX_COMMAND_OUTPUT_BYTES) {
          const room = MAX_COMMAND_OUTPUT_BYTES - stdoutBytes;
          if (buf.length <= room) {
            stdoutChunks.push(buf);
            stdoutBytes += buf.length;
          } else {
            stdoutChunks.push(buf.subarray(0, room));
            stdoutBytes += room;
            truncated = true;
          }
        } else {
          truncated = true;
        }
      });
      child.stderr?.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        if (stderrBytes < MAX_COMMAND_OUTPUT_BYTES) {
          const room = MAX_COMMAND_OUTPUT_BYTES - stderrBytes;
          if (buf.length <= room) {
            stderrChunks.push(buf);
            stderrBytes += buf.length;
          } else {
            stderrChunks.push(buf.subarray(0, room));
            stderrBytes += room;
            truncated = true;
          }
        } else {
          truncated = true;
        }
      });

      const timer = setTimeout(() => {
        timedOut = true;
        if (pid) terminateProcessTreeSync(pid, baseEnv, platform);
        try { child.kill('SIGKILL'); } catch { }
        try { child.stdin?.destroy(); } catch { }
        try { child.stdout?.destroy(); } catch { }
        try { child.stderr?.destroy(); } catch { }
      }, timeoutSeconds * 1000);

      child.on('error', err => {
        finish({
          exitCode: null,
          outcome: 'failed',
          timedOut: false,
          truncated,
          stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
          stderr: (Buffer.concat(stderrChunks, stderrBytes).toString('utf8') + '\n' + (err?.message || 'process_error')).trim(),
          automaticReplay: false,
        });
      });

      child.on('close', code => {
        const exitCode = Number.isInteger(code) ? code : null;
        const outcome = timedOut ? 'timed_out' : exitCode === 0 ? 'completed' : 'failed';
        finish({
          exitCode,
          outcome,
          timedOut,
          truncated,
          stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
          stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
          automaticReplay: false,
        });
      });

      if (stdinBytes && child.stdin) {
        child.stdin.end(stdinBytes);
      } else {
        child.stdin?.end();
      }
    });
  }

  function resolvePowerShellBinary(shellKind = 'powershell') {
    if (shellKind === 'pwsh') return 'pwsh';
    if (platform === 'win32') {
      const sysRoot = baseEnv?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
      const candidate = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'powershell';
  }

  function resolveSshBinary() {
    if (options.sshPath) return options.sshPath;
    if (platform === 'win32') {
      const sysRoot = baseEnv?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
      const candidate = path.win32.join(sysRoot, 'System32', 'OpenSSH', 'ssh.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'ssh';
  }

  function buildStdioStepGuard() {
    if (enforceSecurity && security) {
      return {
        evaluateStep(stepToolName, stepArgs) {
          const stepDecision = security.evaluateToolCall({
            toolName: stepToolName,
            args: stepArgs,
            principal: stdioPrincipal,
          });
          const stepSec = security.getState();
          const scope = managedScope(options.managedConfig);
          if (stepDecision.allowed && stepToolName === 'windows_powershell' && (!stepSec.fullAccess || scope !== null)) {
            Object.assign(stepDecision, {
              allowed: false,
              code: 'outside_workspace',
              message: 'Workspace scope does not permit windows_powershell execution.',
            });
          }
          if (stepDecision.allowed && !workspaceCallAllowed(scope, stepToolName, stepArgs?.path)) {
            Object.assign(stepDecision, {
              allowed: false,
              code: 'outside_workspace',
              message: 'Managed workspace scope does not permit this request.',
            });
          }
          return stepDecision;
        },
        recordStepAudit(entry) {
          security.recordAudit({
            principal: stdioPrincipal,
            toolName: entry.toolName,
            args: formatSshAuditArgs(entry.toolName, entry.args),
            outcome: entry.outcome,
            reason: entry.reason || '',
            durationMs: entry.durationMs ?? 0,
            ...(entry.taskId ? { taskId: entry.taskId } : {}),
            ...(entry.idempotencyKey ? { idempotencyKey: entry.idempotencyKey } : {}),
            ...(entry.artifactSha256 ? { artifactSha256: entry.artifactSha256 } : {}),
            ...(entry.routeUsed ? { routeUsed: entry.routeUsed } : {}),
          });
        },
      };
    }
    return {
      evaluateStep(stepToolName) {
        const policy = readRuntimePolicy();
        if (policy.paused) {
          return {
            allowed: false,
            code: 'bridge_paused',
            message: 'Bridge is currently paused by the local Windows operator (Kill Switch active).',
          };
        }
        if (!policy.computerUseEnabled && COMPUTER_USE_TOOL_SET.has(stepToolName)) {
          return {
            allowed: false,
            code: 'computer_use_disabled',
            message: 'Desktop Computer Use tools are currently disabled by the local Windows operator.',
          };
        }
        return { allowed: true, code: 'allowed' };
      },
      recordStepAudit() {},
    };
  }

  function buildBatchPayload({ steps, media, completedSteps, totalSteps, haltedOnError, firstError, sizeError, hasUnhandledError }) {
    const summaryObj = {
      completedSteps,
      totalSteps,
      haltedOnError,
      ...(sizeError ? { error: sizeError } : {}),
    };
    const content = [
      { type: 'text', text: JSON.stringify(summaryObj) },
      ...media,
    ];
    const structuredError = sizeError || firstError;
    const structuredContent = {
      steps,
      completedSteps,
      totalSteps,
      haltedOnError,
      ...(structuredError ? { error: structuredError } : {}),
    };
    return {
      __mcpContent: content,
      structuredContent,
      ...(hasUnhandledError ? { isError: true } : {}),
    };
  }

  function fitsBatchEnvelope(candidateArgs) {
    // Check with worst-case error metadata reserved so a subsequent size halt stays <= 6 MiB too.
    const payload = buildBatchPayload({
      ...candidateArgs,
      sizeError: candidateArgs.sizeError || 'batch_response_size_exceeded',
      firstError: candidateArgs.firstError || 'batch_response_size_exceeded',
      haltedOnError: true,
      hasUnhandledError: true,
    });
    const projectedEnvelope = {
      jsonrpc: '2.0',
      id: 0,
      result: {
        isError: true,
        content: payload.__mcpContent,
        structuredContent: payload.structuredContent,
      },
    };
    return Buffer.byteLength(JSON.stringify(projectedEnvelope), 'utf8') <= MAX_BATCH_RESPONSE_BYTES;
  }

  async function execPowerShellBatch(args, callContext = null) {
    const check = validatePowerShellCallArgs(args);
    if (!check.ok) throw new Error(check.error);

    const stepGuard = callContext?.stepGuard || buildStdioStepGuard();
    const continueOnError = args.continueOnError === true;
    const outerTaskId = typeof args.taskId === 'string' && TASK_ID_RE.test(args.taskId) ? args.taskId : undefined;
    const stepsToRun = args.batch.map(step => ({
      tool: step.tool,
      arguments: isPlainJsonObject(step.arguments) ? step.arguments : {},
    }));
    if (typeof args.script === 'string' && args.script.trim().length > 0) {
      stepsToRun.push({
        tool: 'windows_powershell',
        arguments: {
          script: args.script,
          ...(args.cwd ? { cwd: args.cwd } : {}),
          ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
          ...(args.shell ? { shell: args.shell } : {}),
          ...(args.taskId ? { taskId: args.taskId } : {}),
        },
      });
    }

    const totalSteps = stepsToRun.length;
    const steps = [];
    const collectedMediaContent = [];
    let completedSteps = 0;
    let haltedOnError = false;
    let firstError = '';
    let sizeError = '';

    for (let i = 0; i < stepsToRun.length; i++) {
      const step = stepsToRun[i];
      const stepTool = step.tool;
      const stepArgs = isPlainJsonObject(step.arguments) ? step.arguments : {};
      const stepTaskId = (typeof stepArgs.taskId === 'string' && TASK_ID_RE.test(stepArgs.taskId))
        ? stepArgs.taskId
        : outerTaskId;
      const stepIdemKey = stepTool === 'write_file' &&
          typeof stepArgs.idempotencyKey === 'string' &&
          TASK_ID_RE.test(stepArgs.idempotencyKey)
        ? stepArgs.idempotencyKey
        : undefined;

      const decision = stepGuard.evaluateStep(stepTool, stepArgs);
      if (!decision?.allowed) {
        const errCode = decision?.code || 'blocked';
        const errMsg = sanitizeAuditString(decision?.message || 'Tool call blocked by security policy.', 320) || 'Tool call blocked by security policy.';
        stepGuard.recordStepAudit({
          toolName: stepTool,
          args: stepArgs,
          outcome: 'blocked',
          reason: errCode,
          durationMs: 0,
          ...(stepTaskId ? { taskId: stepTaskId } : {}),
          ...(stepIdemKey ? { idempotencyKey: stepIdemKey } : {}),
        });
        if (!firstError) firstError = errCode;
        const blockedRecord = {
          index: i,
          tool: stepTool,
          ok: false,
          blocked: true,
          code: errCode,
          error: errMsg,
        };
        const candidateSteps = [...steps, blockedRecord];
        if (!fitsBatchEnvelope({
          steps: candidateSteps,
          media: collectedMediaContent,
          completedSteps,
          totalSteps,
          haltedOnError: !continueOnError,
          firstError,
          sizeError,
          hasUnhandledError: !continueOnError,
        })) {
          sizeError = 'batch_response_size_exceeded';
          haltedOnError = true;
          break;
        }
        steps.push(blockedRecord);
        if (!continueOnError) {
          haltedOnError = true;
          break;
        }
        continue;
      }

      const stepStart = Date.now();
      let isEexistIdempotent = false;
      let stepSucceeded = false;
      let stepRecord = null;
      let stepMedia = [];
      try {
        const stepResult = await executeTool(stepTool, stepArgs, { deferLock: true, callContext });
        const durationMs = Math.max(0, Date.now() - stepStart);
        if (stepResult && typeof stepResult === 'object' && stepResult.__mcpError === true) {
          const errMsg = String(stepResult.error || stepResult.structuredContent?.error || 'Tool execution failed.');
          stepGuard.recordStepAudit({
            toolName: stepTool,
            args: stepArgs,
            outcome: 'error',
            reason: errMsg,
            durationMs,
            ...(stepTaskId ? { taskId: stepTaskId } : {}),
            ...(stepIdemKey ? { idempotencyKey: stepIdemKey } : {}),
          });
          if (!firstError) firstError = errMsg;
          stepRecord = {
            index: i,
            tool: stepTool,
            ok: false,
            error: errMsg,
            ...(stepResult.structuredContent ? { result: stepResult.structuredContent } : {}),
          };
        } else {
          const artifactSha256 = stepResult?.sha256 ?? stepResult?.structuredContent?.sha256;
          const routeUsed = stepResult?.routeUsed ?? stepResult?.structuredContent?.routeUsed;
          stepGuard.recordStepAudit({
            toolName: stepTool,
            args: stepArgs,
            outcome: 'ok',
            reason: '',
            durationMs,
            ...(stepTaskId ? { taskId: stepTaskId } : {}),
            ...(stepIdemKey ? { idempotencyKey: stepIdemKey } : {}),
            ...(typeof artifactSha256 === 'string' ? { artifactSha256 } : {}),
            ...(typeof routeUsed === 'string' ? { routeUsed } : {}),
          });
          stepSucceeded = true;
          if (stepResult && typeof stepResult === 'object' && Array.isArray(stepResult.__mcpContent)) {
            stepMedia = stepResult.__mcpContent.filter(item => item && typeof item === 'object' && item.type !== 'text');
            stepRecord = {
              index: i,
              tool: stepTool,
              ok: true,
              result: stepResult.structuredContent ?? null,
            };
          } else {
            stepRecord = {
              index: i,
              tool: stepTool,
              ok: true,
              result: stepResult,
            };
          }
        }
      } catch (err) {
        const durationMs = Math.max(0, Date.now() - stepStart);
        const errMsg = String(err?.message || 'Tool execution failed.');
        if (errMsg.includes('EEXIST_IDEMPOTENT')) {
          isEexistIdempotent = true;
        }
        stepGuard.recordStepAudit({
          toolName: stepTool,
          args: stepArgs,
          outcome: 'error',
          reason: errMsg,
          durationMs,
          ...(stepTaskId ? { taskId: stepTaskId } : {}),
          ...(stepIdemKey ? { idempotencyKey: stepIdemKey } : {}),
        });
        if (!firstError) firstError = errMsg;
        stepRecord = {
          index: i,
          tool: stepTool,
          ok: false,
          error: errMsg,
        };
      } finally {
        if (stepTool === 'write_file' && stepIdemKey && !isEexistIdempotent) {
          releasePendingIdempotencyLock(stepIdemKey);
        }
      }

      const nextSteps = [...steps, stepRecord];
      const nextMedia = stepMedia.length ? [...collectedMediaContent, ...stepMedia] : collectedMediaContent;
      const nextCompleted = completedSteps + (stepSucceeded ? 1 : 0);
      if (!fitsBatchEnvelope({
        steps: nextSteps,
        media: nextMedia,
        completedSteps: nextCompleted,
        totalSteps,
        haltedOnError: !stepSucceeded && !continueOnError,
        firstError,
        sizeError,
        hasUnhandledError: !stepSucceeded && !continueOnError,
      })) {
        sizeError = 'batch_response_size_exceeded';
        haltedOnError = true;
        break;
      }

      steps.push(stepRecord);
      if (stepMedia.length) collectedMediaContent.push(...stepMedia);
      if (stepSucceeded) {
        completedSteps += 1;
      } else if (!continueOnError) {
        haltedOnError = true;
        break;
      }
    }

    const hasUnhandledError = haltedOnError || Boolean(sizeError);
    return buildBatchPayload({
      steps,
      media: collectedMediaContent,
      completedSteps,
      totalSteps,
      haltedOnError,
      firstError,
      sizeError,
      hasUnhandledError,
    });
  }

  async function execPowerShell(args, callContext = null) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    if (Object.hasOwn(args, 'batch') && args.batch !== undefined) {
      return execPowerShellBatch(args, callContext);
    }
    if (typeof args.script !== 'string' || !args.script.trim() || args.script.length > MAX_SCRIPT_CHARS) {
      throw new Error(`script must be a non-empty string up to ${MAX_SCRIPT_CHARS} characters.`);
    }
    const timeoutSeconds = args.timeoutSeconds ?? 120;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
      throw new Error('timeoutSeconds must be an integer between 1 and 3600.');
    }
    const shellKind = args.shell ?? 'powershell';
    if (!['powershell', 'pwsh'].includes(shellKind)) {
      throw new Error('shell must be "powershell" or "pwsh".');
    }
    const exe = resolvePowerShellBinary(shellKind);
    return runBoundedChild({
      file: exe,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_UTF8_BOOTSTRAP],
      cwd: args.cwd,
      timeoutSeconds,
      stdinBytes: Buffer.from(args.script, 'utf8'),
    });
  }

  async function execSsh(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    if (typeof args.host !== 'string' || !/^[A-Za-z0-9._@][A-Za-z0-9._@:-]{0,252}$/.test(args.host)) {
      throw new Error('Invalid SSH host (must not start with "-" or contain spaces/control characters).');
    }
    if (typeof args.script !== 'string' || !args.script.trim() || args.script.length > MAX_SCRIPT_CHARS) {
      throw new Error(`script must be a non-empty string up to ${MAX_SCRIPT_CHARS} characters.`);
    }
    const timeoutSeconds = args.timeoutSeconds ?? 120;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
      throw new Error('timeoutSeconds must be an integer between 1 and 3600.');
    }
    if (args.port !== undefined && (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535)) {
      throw new Error('port must be an integer between 1 and 65535.');
    }
    if (args.user !== undefined && (typeof args.user !== 'string' || !/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/.test(args.user))) {
      throw new Error('Invalid SSH user.');
    }
    if (args.jumpHost !== undefined && (typeof args.jumpHost !== 'string' || !/^[A-Za-z0-9._@][A-Za-z0-9._@:-]{0,252}$/.test(args.jumpHost))) {
      throw new Error('Invalid SSH jumpHost.');
    }
    const seenFallbackHops = new Set();
    const fallbackJumpHosts = [];
    if (args.fallbackJumpHosts !== undefined) {
      if (!Array.isArray(args.fallbackJumpHosts) || args.fallbackJumpHosts.length > 4) {
        throw new Error('fallbackJumpHosts must be an array of at most 4 jump hosts.');
      }
      for (const hop of args.fallbackJumpHosts) {
        if (typeof hop !== 'string' || !/^[A-Za-z0-9._@][A-Za-z0-9._@:-]{0,252}$/.test(hop)) {
          throw new Error('Invalid SSH fallbackJumpHost (must not start with "-" or contain spaces/control characters).');
        }
        if (hop === args.jumpHost || seenFallbackHops.has(hop)) continue;
        seenFallbackHops.add(hop);
        fallbackJumpHosts.push(hop);
      }
    }
    if (args.taskId !== undefined && (typeof args.taskId !== 'string' || !TASK_ID_RE.test(args.taskId))) {
      throw new Error('Invalid taskId (must match ^[A-Za-z0-9._:-]{1,128}$).');
    }
    let verifiedIdentity = null;
    if (args.identityFile !== undefined) {
      verifiedIdentity = validateSshIdentityFile(args.identityFile, { platform, homedir });
    }
    if (args.requireVpn === true && platform === 'win32') {
      const probe = `$a = @(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceDescription -match '${VPN_ADAPTER_PATTERN}' -and $_.Status -eq 'Up' }); if ($a.Count -lt 1) { exit 3 }; [Console]::Write('VPN_UP')`;
      const vpn = await execPowerShell({ script: probe, timeoutSeconds: 15 });
      if (vpn.exitCode !== 0 || !vpn.stdout.includes('VPN_UP')) {
        throw new Error('VPN adapter is not confirmed Up while requireVpn=true. Reconnect VPN or omit requireVpn for direct routes.');
      }
    }

    const routes = [
      { label: args.jumpHost !== undefined ? `jump:${args.jumpHost}` : 'direct', jumpHost: args.jumpHost ?? null },
      ...fallbackJumpHosts.map(hop => ({ label: `jump:${hop}`, jumpHost: hop })),
    ];
    const deadlineMs = Date.now() + timeoutSeconds * 1000;
    const attemptedRoutes = [];
    let finalRes = null;
    let routeUsed = routes[0].label;

    for (let i = 0; i < routes.length; i++) {
      const remainingMs = deadlineMs - Date.now();
      if (i > 0 && remainingMs <= 0) break;
      const remainingRoutes = routes.length - i;
      const attemptTimeoutSeconds = remainingRoutes > 1
        ? Math.max(1, Math.floor(remainingMs / (remainingRoutes * 1000)))
        : Math.max(1, Math.ceil(remainingMs / 1000));
      const hop = routes[i];
      const sshArgs = [
        '-T',
        '-o', 'BatchMode=yes',
        '-o', `ConnectTimeout=${Math.min(15, attemptTimeoutSeconds)}`,
      ];
      if (args.port !== undefined) sshArgs.push('-p', String(args.port));
      if (verifiedIdentity) sshArgs.push('-i', verifiedIdentity);
      if (hop.jumpHost !== null) sshArgs.push('-J', hop.jumpHost);
      const destination = args.user ? `${args.user}@${args.host}` : args.host;
      sshArgs.push('--', destination, 'sh -s');

      attemptedRoutes.push(hop.label);
      routeUsed = hop.label;
      const res = await runBoundedChild({
        file: resolveSshBinary(),
        args: sshArgs,
        timeoutSeconds: attemptTimeoutSeconds,
        stdinBytes: Buffer.from(args.script.endsWith('\n') ? args.script : args.script + '\n', 'utf8'),
      });
      finalRes = res;
      // Fail-safe: only retry on pure SSH transport/connect failure (255 or timeout); never replay non-255 remote exits.
      if (!(res.exitCode === 255 || res.timedOut === true)) break;
    }

    return {
      ...finalRes,
      routeUsed,
      attemptedRoutes,
      fallbackUsed: attemptedRoutes.length > 1,
      ...(args.taskId ? { taskId: args.taskId } : {}),
    };
  }

  function evictExitedSessionsIfNeeded() {
    if (sessions.size < MAX_SESSIONS) return;
    for (const [id, entry] of sessions.entries()) {
      if (!entry.running) {
        sessions.delete(id);
        if (sessions.size < MAX_SESSIONS) return;
      }
    }
    if (sessions.size >= MAX_SESSIONS) {
      throw new Error(`Maximum concurrent process sessions (${MAX_SESSIONS}) reached; terminate an existing session first.`);
    }
  }

  function waitSessionActivity(session, waitMs) {
    if (waitMs <= 0 || !session.running) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        session.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      session.waiters.add(done);
    });
  }

  async function startProcessTool(args) {
    if (!args || typeof args !== 'object' || typeof args.command !== 'string' || !args.command.trim()) {
      throw new Error('command must be a non-empty string.');
    }
    const cmdArgs = args.args ?? [];
    if (!Array.isArray(cmdArgs) || cmdArgs.some(item => typeof item !== 'string')) {
      throw new Error('args must be an array of strings.');
    }
    const initialWaitMs = args.initialWaitMs ?? 1000;
    if (!Number.isInteger(initialWaitMs) || initialWaitMs < 0 || initialWaitMs > 30000) {
      throw new Error('initialWaitMs must be between 0 and 30000.');
    }
    evictExitedSessionsIfNeeded();
    let resolvedCwd;
    if (args.cwd !== undefined) {
      resolvedCwd = expandHomePath(args.cwd, homedir);
      const st = await fsp.stat(resolvedCwd).catch(() => null);
      if (!st?.isDirectory()) throw new Error(`Working directory is not a valid directory: ${resolvedCwd}`);
    }
    const sessionId = 'proc_' + crypto.randomBytes(8).toString('hex');
    const child = spawnImpl(args.command, cmdArgs, {
      cwd: resolvedCwd,
      env: buildChildEnv(baseEnv),
      shell: args.shell === true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const session = {
      sessionId,
      command: args.command,
      args: cmdArgs,
      cwd: resolvedCwd ?? process.cwd(),
      pid: Number.isInteger(child.pid) ? child.pid : null,
      running: true,
      exitCode: null,
      startedAt: new Date().toISOString(),
      stdout: new RingStreamBuffer(),
      stderr: new RingStreamBuffer(),
      waiters: new Set(),
      child,
    };
    const notify = () => {
      for (const w of [...session.waiters]) w();
    };
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', chunk => { session.stdout.push(chunk); notify(); });
    child.stderr?.on('data', chunk => { session.stderr.push(chunk); notify(); });
    child.on('error', err => {
      session.stderr.push(`\n${err?.message || 'spawn_error'}\n`);
      session.running = false;
      notify();
    });
    child.on('close', code => {
      session.running = false;
      session.exitCode = Number.isInteger(code) ? code : null;
      notify();
    });
    sessions.set(sessionId, session);
    await waitSessionActivity(session, initialWaitMs);
    return {
      sessionId,
      pid: session.pid,
      running: session.running,
      exitCode: session.exitCode,
      stdout: session.stdout.read(),
      stderr: session.stderr.read(),
    };
  }

  async function interactWithProcessTool(args) {
    const session = sessions.get(args?.sessionId);
    if (!session) throw new Error('Unknown sessionId.');
    if (typeof args.input !== 'string') throw new Error('input must be a string.');
    if (!session.running || !session.child?.stdin || session.child.stdin.destroyed) {
      return {
        sessionId: session.sessionId,
        pid: session.pid,
        running: false,
        exitCode: session.exitCode,
        stdout: session.stdout.read(),
        stderr: session.stderr.read(),
        note: 'Process has already exited.',
      };
    }
    const waitMs = args.waitMs ?? 1000;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw new Error('waitMs must be 0..30000.');
    const payload = args.appendNewline === false ? args.input : (args.input.endsWith('\n') ? args.input : args.input + '\n');
    session.child.stdin.write(Buffer.from(payload, 'utf8'));
    await waitSessionActivity(session, waitMs);
    return {
      sessionId: session.sessionId,
      pid: session.pid,
      running: session.running,
      exitCode: session.exitCode,
      stdout: session.stdout.read(),
      stderr: session.stderr.read(),
    };
  }

  async function readProcessOutputTool(args) {
    const session = sessions.get(args?.sessionId);
    if (!session) throw new Error('Unknown sessionId.');
    const waitMs = args.waitMs ?? 0;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 30000) throw new Error('waitMs must be 0..30000.');
    if (waitMs > 0 && session.running) await waitSessionActivity(session, waitMs);
    return {
      sessionId: session.sessionId,
      pid: session.pid,
      running: session.running,
      exitCode: session.exitCode,
      stdout: session.stdout.read({ fromStart: args.fromStart === true }),
      stderr: session.stderr.read({ fromStart: args.fromStart === true }),
    };
  }

  async function listProcessesTool(args = {}) {
    const filter = typeof args.filter === 'string' ? args.filter.toLowerCase() : '';
    const managed = [...sessions.values()]
      .filter(s => !filter || s.command.toLowerCase().includes(filter) || s.sessionId.toLowerCase().includes(filter))
      .map(s => ({
        sessionId: s.sessionId,
        pid: s.pid,
        command: s.command,
        args: s.args,
        cwd: s.cwd,
        running: s.running,
        exitCode: s.exitCode,
        startedAt: s.startedAt,
      }));
    let systemProcesses = [];
    if (args.includeSystem === true && platform === 'win32') {
      const ps = await execPowerShell({
        script: 'Get-Process | Select-Object -Property Id, ProcessName | ConvertTo-Json -Compress',
        timeoutSeconds: 15,
      });
      if (ps.exitCode === 0 && ps.stdout.trim()) {
        try {
          const parsed = JSON.parse(ps.stdout);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          systemProcesses = list
            .filter(item => item && (!filter || String(item.ProcessName || '').toLowerCase().includes(filter)))
            .slice(0, 300)
            .map(item => ({ pid: item.Id, name: item.ProcessName }));
        } catch { }
      }
    }
    return { managedSessions: managed, ...(args.includeSystem === true ? { systemProcesses } : {}) };
  }

  async function killProcessTool(args = {}) {
    if (!args.sessionId && !Number.isInteger(args.pid)) {
      throw new Error('Provide sessionId or pid to terminate.');
    }
    let targetPid = Number.isInteger(args.pid) ? args.pid : null;
    let session = null;
    if (args.sessionId) {
      session = sessions.get(args.sessionId);
      if (!session) throw new Error('Unknown sessionId.');
      targetPid = session.pid;
    }
    if (targetPid) {
      if (args.force === false) {
        try { process.kill(targetPid, 'SIGTERM'); } catch { }
      } else {
        terminateProcessTreeSync(targetPid, baseEnv, platform);
      }
    }
    if (session) {
      session.running = false;
      try { session.child?.stdin?.destroy(); } catch { }
      try { session.child?.stdout?.destroy(); } catch { }
      try { session.child?.stderr?.destroy(); } catch { }
    }
    return { terminated: true, sessionId: session?.sessionId ?? null, pid: targetPid };
  }

  async function readFileTool(args) {
    const file = expandHomePath(args?.path, homedir);
    const encoding = args?.encoding ?? 'utf8';
    if (!['utf8', 'base64'].includes(encoding)) throw new Error('encoding must be "utf8" or "base64".');
    const maxBytes = args?.maxBytes ?? DEFAULT_READ_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_READ_BYTES) {
      throw new Error(`maxBytes must be 1..${MAX_READ_BYTES}.`);
    }
    const st = await fsp.stat(file);
    if (!st.isFile()) throw new Error('Target path is not a regular file.');
    const handle = await fsp.open(file, 'r');
    let rawBuffer;
    try {
      const toRead = Math.min(st.size, maxBytes);
      rawBuffer = Buffer.alloc(toRead);
      const { bytesRead } = await handle.read(rawBuffer, 0, toRead, 0);
      rawBuffer = rawBuffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    const truncated = st.size > rawBuffer.length;
    if (encoding === 'base64') {
      return { path: file, encoding: 'base64', bytesRead: rawBuffer.length, totalBytes: st.size, truncated, content: rawBuffer.toString('base64') };
    }
    let text = rawBuffer.toString('utf8');
    if (args?.startLine !== undefined || args?.endLine !== undefined) {
      const lines = text.split(/\r?\n/);
      const start = Math.max(1, args.startLine ?? 1);
      const end = Math.min(lines.length, args.endLine ?? lines.length);
      text = start <= end ? lines.slice(start - 1, end).join('\n') : '';
    }
    return { path: file, encoding: 'utf8', bytesRead: rawBuffer.length, totalBytes: st.size, truncated, content: text };
  }

  async function writeFileTool(args, { deferLock = false } = {}) {
    const file = expandHomePath(args?.path, homedir);
    if (typeof args?.content !== 'string') throw new Error('content must be a string.');
    const encoding = args?.encoding ?? 'utf8';
    if (!['utf8', 'base64'].includes(encoding)) throw new Error('encoding must be "utf8" or "base64".');
    const mode = args?.mode ?? 'overwrite';
    if (!['overwrite', 'append', 'create_only'].includes(mode)) {
      throw new Error('mode must be "overwrite", "append", or "create_only".');
    }
    if (args?.idempotencyKey !== undefined &&
        (typeof args.idempotencyKey !== 'string' || !TASK_ID_RE.test(args.idempotencyKey))) {
      throw new Error('Invalid idempotencyKey (must match ^[A-Za-z0-9._:-]{1,128}$).');
    }
    const createOnlyKey = mode === 'create_only' && args?.idempotencyKey ? args.idempotencyKey : '';
    if (createOnlyKey) {
      if (inFlightCreateKeys.has(createOnlyKey) || committedCreateKeys.has(createOnlyKey)) {
        throw new Error('EEXIST_IDEMPOTENT: create_only idempotencyKey already committed; inspect task receipts instead of rewriting.');
      }
      if (resolvedAuditLogPath) {
        const existingReceipts = readAuditReceipts({
          auditLogPath: resolvedAuditLogPath,
          idempotencyKey: createOnlyKey,
          toolName: 'write_file',
          outcome: 'ok',
          limit: 1,
        });
        if (existingReceipts.length > 0) {
          throw new Error('EEXIST_IDEMPOTENT: create_only idempotencyKey already committed; inspect task receipts instead of rewriting.');
        }
      }
      inFlightCreateKeys.add(createOnlyKey);
    }
    const bytes = encoding === 'base64' ? Buffer.from(args.content, 'base64') : Buffer.from(args.content, 'utf8');
    let idemLockHandle = null;
    try {
      if (createOnlyKey && resolvedAuditLogPath) {
        idemLockHandle = acquireIdempotencyLock(resolvedAuditLogPath, createOnlyKey);
      }
      if (args?.createDirs !== false) {
        await fsp.mkdir(path.dirname(file), { recursive: true });
      }
      if (mode === 'create_only') {
        const handle = await fsp.open(file, 'wx', 0o600);
        try {
          let written = 0;
          while (written < bytes.length) {
            const res = await handle.write(bytes, written, bytes.length - written, written);
            if (res.bytesWritten === 0) throw new Error('Short write while creating file.');
            written += res.bytesWritten;
          }
          await handle.sync();
        } catch (err) {
          await handle.close().catch(() => {});
          await fsp.unlink(file).catch(() => {});
          throw err;
        }
        await handle.close();
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        if (createOnlyKey) {
          inFlightCreateKeys.delete(createOnlyKey);
          committedCreateKeys.add(createOnlyKey);
          if (idemLockHandle) {
            if (deferLock || options.deferIdempotencyLockRelease === true) {
              pendingIdemLocks.set(createOnlyKey, idemLockHandle);
              idemLockHandle = null;
            } else {
              releaseIdempotencyLock(idemLockHandle);
              idemLockHandle = null;
            }
          }
        }
        return {
          path: file,
          bytesWritten: bytes.length,
          mode: 'create_only',
          created: true,
          sha256,
          ...(args?.taskId ? { taskId: args.taskId } : {}),
          ...(args?.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
        };
      }
    } finally {
      if (createOnlyKey) inFlightCreateKeys.delete(createOnlyKey);
      if (idemLockHandle) releaseIdempotencyLock(idemLockHandle);
    }
    if (mode === 'append') {
      await fsp.appendFile(file, bytes);
      return { path: file, bytesWritten: bytes.length, mode: 'append' };
    }
    const existing = await fsp.lstat(file).catch(() => null);
    if (existing && (existing.isSymbolicLink() || existing.nlink > 1)) {
      await fsp.writeFile(file, bytes);
    } else {
      const tempFile = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
      await fsp.writeFile(tempFile, bytes);
      try {
        await fsp.rename(tempFile, file);
      } catch (err) {
        await fsp.unlink(tempFile).catch(() => {});
        throw err;
      }
    }
    return { path: file, bytesWritten: bytes.length, mode: 'overwrite' };
  }

  async function editFileTool(args) {
    const file = expandHomePath(args?.path, homedir);
    if (!Array.isArray(args?.edits) || args.edits.length === 0) throw new Error('edits must be a non-empty array.');
    const replaceAll = args?.replaceAll === true;
    let content = await fsp.readFile(file, 'utf8');
    let replacements = 0;
    for (const edit of args.edits) {
      if (!edit || typeof edit.target !== 'string' || !edit.target.length || typeof edit.replacement !== 'string') {
        throw new Error('Each edit requires a non-empty target string and replacement string.');
      }
      const parts = content.split(edit.target);
      const count = parts.length - 1;
      if (count === 0) throw new Error(`Target text not found in file: ${edit.target.slice(0, 80)}`);
      if (count > 1 && !replaceAll) {
        throw new Error(`Target text matched ${count} times; provide more surrounding context or set replaceAll=true.`);
      }
      content = replaceAll ? parts.join(edit.replacement) : (parts[0] + edit.replacement + parts.slice(1).join(edit.target));
      replacements += replaceAll ? count : 1;
    }
    await writeFileTool({ path: file, content, encoding: 'utf8', mode: 'overwrite', createDirs: false });
    return { path: file, editsApplied: args.edits.length, totalReplacements: replacements };
  }

  async function createDirectoryTool(args) {
    const dir = expandHomePath(args?.path, homedir);
    await fsp.mkdir(dir, { recursive: true });
    return { path: dir, created: true };
  }

  async function listDirectoryTool(args) {
    const rootDir = expandHomePath(args?.path, homedir);
    const recursive = args?.recursive === true;
    const maxDepth = args?.maxDepth ?? 2;
    const maxEntries = args?.maxEntries ?? 500;
    const filter = typeof args?.filter === 'string' ? args.filter.toLowerCase() : '';
    const entries = [];
    let truncated = false;

    async function walk(current, depth) {
      if (entries.length >= maxEntries) { truncated = true; return; }
      const items = await fsp.readdir(current, { withFileTypes: true });
      items.sort((a, b) => a.name.localeCompare(b.name));
      for (const item of items) {
        if (entries.length >= maxEntries) { truncated = true; return; }
        const full = path.join(current, item.name);
        const rel = path.relative(rootDir, full) || item.name;
        const type = item.isSymbolicLink() ? 'symlink' : item.isDirectory() ? 'directory' : item.isFile() ? 'file' : 'other';
        if (!filter || rel.toLowerCase().includes(filter)) {
          const st = await fsp.lstat(full).catch(() => null);
          entries.push({
            name: item.name,
            relativePath: rel,
            type,
            size: st?.isFile() ? st.size : 0,
            mtime: st ? st.mtime.toISOString() : null,
          });
        }
        if (recursive && item.isDirectory() && !item.isSymbolicLink() && depth < maxDepth) {
          await walk(full, depth + 1);
        }
      }
    }

    await walk(rootDir, 1);
    return { path: rootDir, count: entries.length, truncated, entries };
  }

  async function assertNoSensitiveTreeContent(dirPath, depth = 0) {
    if (depth > 8 || !shouldProtectSensitivePaths()) return;
    const entries = await fsp.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dirPath, entry.name);
      if (isSensitivePath(full, {
        protectSensitivePaths: true,
        auditLogPath: resolvedAuditLogPath,
        policyFilePath: resolvedPolicyFilePath,
        includeContainerDirs: entry.isDirectory(),
        platform,
      })) {
        throw new Error('Access to sensitive credential/key path is blocked by default security guardrails (source).');
      }
      if (entry.isDirectory()) {
        await assertNoSensitiveTreeContent(full, depth + 1);
      }
    }
  }

  async function moveFileTool(args) {
    const src = expandHomePath(args?.source, homedir);
    const dst = expandHomePath(args?.destination, homedir);
    const protect = shouldProtectSensitivePaths();
    if (isSensitivePath(src, { protectSensitivePaths: protect, auditLogPath: resolvedAuditLogPath, policyFilePath: resolvedPolicyFilePath, includeContainerDirs: true, platform })) {
      throw new Error('Access to sensitive credential/key path is blocked by default security guardrails (source).');
    }
    if (isSensitivePath(dst, { protectSensitivePaths: protect, auditLogPath: resolvedAuditLogPath, policyFilePath: resolvedPolicyFilePath, includeContainerDirs: true, platform })) {
      throw new Error('Access to sensitive credential/key path is blocked by default security guardrails (destination).');
    }
    const srcStat = await fsp.lstat(src).catch(() => null);
    if (srcStat && !srcStat.isSymbolicLink() && srcStat.isDirectory()) {
      await assertNoSensitiveTreeContent(src, 0);
    }
    const overwrite = args?.overwrite === true;
    const dstExists = await fsp.lstat(dst).then(() => true).catch(() => false);
    if (dstExists && !overwrite) {
      throw new Error('Destination already exists and overwrite is false.');
    }
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    if (args?.copy === true) {
      await fsp.cp(src, dst, { recursive: true, force: overwrite });
      return { source: src, destination: dst, action: 'copied' };
    }
    try {
      await fsp.rename(src, dst);
    } catch (err) {
      if (err?.code === 'EXDEV') {
        await fsp.cp(src, dst, { recursive: true, force: overwrite });
        await fsp.rm(src, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
    return { source: src, destination: dst, action: 'moved' };
  }

  async function statFileTool(args) {
    const target = expandHomePath(args?.path, homedir);
    const st = await fsp.lstat(target).catch(() => null);
    if (!st) return { path: target, exists: false };
    const type = st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other';
    const real = await fsp.realpath(target).catch(() => null);
    let sha256 = null;
    if (args?.computeSha256 === true && st.isFile() && !st.isSymbolicLink() && st.size <= MAX_HASH_FILE_BYTES) {
      const bytes = await fsp.readFile(target);
      sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    }
    return {
      path: target,
      exists: true,
      type,
      isSymbolicLink: st.isSymbolicLink(),
      size: st.size,
      mtime: st.mtime.toISOString(),
      realpath: real,
      sha256,
    };
  }

  async function searchFilesTool(args) {
    const rootDir = expandHomePath(args?.path, homedir);
    const protect = shouldProtectSensitivePaths();
    if (isSensitivePath(rootDir, { protectSensitivePaths: protect, auditLogPath: resolvedAuditLogPath, policyFilePath: resolvedPolicyFilePath, includeContainerDirs: true, platform })) {
      throw new Error('Access to sensitive credential/key path is blocked by default security guardrails (path).');
    }
    if (typeof args?.pattern !== 'string' || !args.pattern.length || args.pattern.length > 256) {
      throw new Error('pattern must be a 1..256 character string.');
    }
    const maxResults = args?.maxResults ?? 100;
    const maxDepth = args?.maxDepth ?? 6;
    const caseSensitive = args?.caseSensitive === true;
    const fileFilter = typeof args?.filePattern === 'string' ? args.filePattern.toLowerCase() : '';
    const deadline = Date.now() + 10000;
    let matcher;
    if (args?.isRegex === true) {
      const regex = new RegExp(args.pattern, caseSensitive ? '' : 'i');
      matcher = line => regex.test(line);
    } else {
      const needle = caseSensitive ? args.pattern : args.pattern.toLowerCase();
      matcher = line => (caseSensitive ? line : line.toLowerCase()).includes(needle);
    }
    const matches = [];
    let truncated = false;

    async function walk(dir, depth) {
      if (matches.length >= maxResults || Date.now() > deadline) { truncated = true; return; }
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (matches.length >= maxResults || Date.now() > deadline) { truncated = true; return; }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (isSensitivePath(full, { protectSensitivePaths: protect, auditLogPath: resolvedAuditLogPath, policyFilePath: resolvedPolicyFilePath, includeContainerDirs: entry.isDirectory(), platform })) {
          continue;
        }
        if (entry.isDirectory()) {
          if (depth < maxDepth && !['.git', 'node_modules'].includes(entry.name)) {
            await walk(full, depth + 1);
          }
          continue;
        }
        if (!entry.isFile()) continue;
        if (fileFilter && !entry.name.toLowerCase().includes(fileFilter)) continue;
        const st = await fsp.stat(full).catch(() => null);
        if (!st || st.size === 0 || st.size > MAX_SEARCH_FILE_BYTES) continue;
        const buf = await fsp.readFile(full).catch(() => null);
        if (!buf || buf.includes(0)) continue;
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          if (matcher(lines[idx])) {
            matches.push({ file: full, line: idx + 1, text: lines[idx].slice(0, 500) });
            if (matches.length >= maxResults) { truncated = true; return; }
          }
        }
      }
    }

    const rootStat = await fsp.stat(rootDir);
    if (rootStat.isFile()) {
      const buf = await fsp.readFile(rootDir);
      if (!buf.includes(0)) {
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let idx = 0; idx < lines.length && matches.length < maxResults; idx++) {
          if (matcher(lines[idx])) matches.push({ file: rootDir, line: idx + 1, text: lines[idx].slice(0, 500) });
        }
      }
    } else {
      await walk(rootDir, 1);
    }
    return { path: rootDir, count: matches.length, truncated, matches };
  }

  async function windowsStatusTool(args = {}) {
    if (args.includeTaskReceipts !== undefined && typeof args.includeTaskReceipts !== 'boolean') {
      throw new Error('includeTaskReceipts must be a boolean.');
    }
    if (args.receiptLimit !== undefined && (!Number.isInteger(args.receiptLimit) || args.receiptLimit < 1 || args.receiptLimit > 50)) {
      throw new Error('receiptLimit must be an integer between 1 and 50.');
    }
    if (args.includeDesktopReadiness !== undefined && typeof args.includeDesktopReadiness !== 'boolean') {
      throw new Error('includeDesktopReadiness must be a boolean.');
    }
    if (args.includeBrowserPolicies !== undefined && typeof args.includeBrowserPolicies !== 'boolean') {
      throw new Error('includeBrowserPolicies must be a boolean.');
    }
    let username = null;
    try { username = os.userInfo().username; } catch { username = baseEnv?.USERNAME || baseEnv?.USER || null; }
    let sshHosts = [];
    if (args.includeSshHosts !== false) {
      const sshConfigFile = path.join(homedir, '.ssh', 'config');
      const cfg = await fsp.readFile(sshConfigFile, 'utf8').catch(() => null);
      if (cfg) sshHosts = parseSshConfigHostAliases(cfg);
    }
    let vpnAdapters = [];
    if (platform === 'win32' && args.includeVpnAdapters !== false) {
      const probe = await execPowerShell({
        script: `@(Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceDescription -match '${VPN_ADAPTER_PATTERN}' } | Select-Object Name, InterfaceDescription, Status) | ConvertTo-Json -Compress`,
        timeoutSeconds: 10,
      }).catch(() => null);
      if (probe?.exitCode === 0 && probe.stdout.trim()) {
        try {
          const parsed = JSON.parse(probe.stdout);
          vpnAdapters = (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean);
        } catch { }
      }
    }
    let receiptPayload = null;
    if (args.taskId || args.includeTaskReceipts === true) {
      const limit = args.receiptLimit ?? 20;
      const taskReceipts = resolvedAuditLogPath
        ? readAuditReceipts({
            auditLogPath: resolvedAuditLogPath,
            taskId: args.taskId || '',
            limit,
          })
        : [];
      receiptPayload = {
        taskReceipts,
        taskReceiptCount: taskReceipts.length,
        receiptQuery: {
          taskId: args.taskId || null,
          matched: taskReceipts.length > 0,
        },
      };
    }
    const effectiveCuEnabled = enforceSecurity && security
      ? security.getState().computerUseEnabled
      : readRuntimePolicy().computerUseEnabled;
    let desktopReadiness = null;
    if (args.includeDesktopReadiness === true && platform === 'win32' && effectiveCuEnabled) {
      const readinessPs = [
        '[ACWindowWin32]::EnablePerMonitorDpiV2() | Out-Null',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen',
        '$screens = [System.Windows.Forms.Screen]::AllScreens',
        '$res = @{',
        '  desktopState = [ACWindowWin32]::GetInputDesktopState()',
        '  currentProcessElevated = [bool][ACWindowWin32]::IsCurrentProcessElevated()',
        '  monitorCount = if ($null -ne $screens) { [int]$screens.Length } else { 0 }',
        '  virtualScreen = @{ x = $vs.X; y = $vs.Y; width = $vs.Width; height = $vs.Height }',
        '}',
        'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 4))',
      ].join('\n');
      const baseReadiness = await runStaPowerShellJson(CU_WINDOW_CSHARP, readinessPs, {}, 10000).catch(err => ({
        desktopState: 'unknown',
        currentProcessElevated: false,
        monitorCount: 0,
        virtualScreen: null,
        error: sanitizeAuditString(err?.message || 'desktop_readiness_failed', 160),
      }));
      const cuaDriverPath = resolveCuaDriverExecutable({ platform, env: baseEnv, homedir });
      const telemetryDisabled = readCuaDriverTelemetryDisabled(homedir);
      let cuaDriverVersion = null;
      if (cuaDriverPath) {
        const verProbe = await runBoundedChild({
          file: cuaDriverPath,
          args: ['--version'],
          timeoutSeconds: 3,
          extraEnv: { DO_NOT_TRACK: '1' },
        }).catch(() => null);
        if (verProbe && !verProbe.timedOut && verProbe.exitCode === 0) {
          const firstLine = String(verProbe.stdout || verProbe.stderr || '')
            .split(/\r?\n/)
            .map(l => l.trim())
            .find(Boolean);
          cuaDriverVersion = firstLine ? sanitizeAuditString(firstLine, 80) : null;
        }
      }
      desktopReadiness = {
        ...baseReadiness,
        cuaDriver: {
          installed: Boolean(cuaDriverPath),
          path: cuaDriverPath,
          version: cuaDriverVersion,
          telemetryDisabled,
        },
      };
    }
    let federationSummary = null;
    const fedForStatus = await ensureFederationLoaded();
    if (fedForStatus && typeof fedForStatus.getStatus === 'function') {
      try {
        const st = fedForStatus.getStatus();
        federationSummary = {
          enabled: Boolean(st?.enabled),
          upstreamCount: Number(st?.upstreamCount) || 0,
          enabledCount: Number(st?.enabledCount) || 0,
          totalTools: Number(st?.totalTools) || 0,
        };
      } catch { }
    }
    let browserPolicies = null;
    if (args.includeBrowserPolicies === true) {
      if (typeof options.browserPolicyProvider === 'function') {
        try {
          const summary = await options.browserPolicyProvider();
          browserPolicies = summary && typeof summary === 'object' && !Array.isArray(summary)
            ? summary
            : { supported: false, reason: 'provider_error' };
        } catch {
          browserPolicies = { supported: false, reason: 'provider_error' };
        }
      } else {
        browserPolicies = { supported: false, reason: 'bridge_only' };
      }
    }
    return {
      server: SERVER_NAME,
      version: SERVER_VERSION,
      platform,
      release: os.release(),
      arch: os.arch(),
      hostname: os.hostname(),
      username,
      homedir,
      cwd: process.cwd(),
      uptimeSeconds: Math.floor(os.uptime()),
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      toolCount: getActiveTools().length,
      computerUseEnabled: readRuntimePolicy().computerUseEnabled,
      vpnAdapters,
      sshHostAliases: sshHosts,
      ...(desktopReadiness ? { desktopReadiness } : {}),
      ...(browserPolicies ? { browserPolicies } : {}),
      ...(federationSummary ? { federation: federationSummary } : {}),
      ...(receiptPayload || {}),
    };
  }

  async function runStaPowerShellJson(helperCode, scriptBody, argsObj = {}, timeoutMs = 20000) {
    if (platform !== 'win32') {
      throw new Error('Windows Computer Use tools require a Windows desktop session.');
    }
    const exe = resolvePowerShellBinary('powershell');
    const timeoutSeconds = Math.max(5, Math.min(120, Math.ceil(timeoutMs / 1000)));
    const preamble = [
      '$ErrorActionPreference = "Stop"',
    ];
    if (helperCode) {
      preamble.push(
        '$cuCode = @\'',
        helperCode,
        '\'@',
        'Add-Type -TypeDefinition $cuCode -Language CSharp',
      );
    }
    const jsonStr = JSON.stringify(argsObj ?? {});
    const b64Str = Buffer.from(jsonStr, 'utf8').toString('base64');
    const fullScript = [
      ...preamble,
      '$p = if ($env:AC_CU_ARGS_B64) { [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($env:AC_CU_ARGS_B64)) | ConvertFrom-Json } else { $env:AC_CU_ARGS_JSON | ConvertFrom-Json }',
      'try {',
      scriptBody,
      '} catch {',
      '  $acStruct = $null',
      '  try { $acStruct = $_.Exception.Data["acStructuredError"] } catch {}',
      '  if ($null -ne $acStruct) {',
      '    $errOut = $acStruct | ConvertTo-Json -Compress -Depth 6',
      '  } else {',
      '    $errOut = @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress -Depth 4',
      '  }',
      '  Write-Output ("AC_JSON_ERR:" + $errOut)',
      '  exit 1',
      '}',
    ].join('\n');

    const res = await runBoundedChild({
      file: exe,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', POWERSHELL_UTF8_BOOTSTRAP],
      timeoutSeconds,
      stdinBytes: Buffer.from(fullScript, 'utf8'),
      extraEnv: {
        AC_CU_ARGS_JSON: jsonStr,
        ...(b64Str.length <= 32000 ? { AC_CU_ARGS_B64: b64Str } : {}),
      },
    });

    if (res.timedOut) {
      throw new Error('Windows desktop operation timed out.');
    }
    const lines = String(res.stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const errLine = [...lines].reverse().find(l => l.startsWith('AC_JSON_ERR:'));
    if (errLine) {
      let msg = 'Windows desktop operation failed.';
      let parsedErr = null;
      try {
        parsedErr = JSON.parse(errLine.slice('AC_JSON_ERR:'.length));
        if (parsedErr && typeof parsedErr.error === 'string' && parsedErr.error) {
          msg = parsedErr.error;
        }
      } catch { }
      const err = new Error(msg);
      if (parsedErr && typeof parsedErr === 'object' && typeof parsedErr.errorCode === 'string' && parsedErr.errorCode) {
        err.structuredError = parsedErr;
      }
      throw err;
    }
    const okLine = [...lines].reverse().find(l => l.startsWith('AC_JSON:'));
    if (!okLine || res.exitCode !== 0) {
      throw new Error((res.stderr || res.stdout || 'Windows desktop operation failed.').trim().slice(0, 500));
    }
    return JSON.parse(okLine.slice('AC_JSON:'.length));
  }

  async function desktopScreenshotTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    const hasHwnd = args.hwnd !== undefined;
    const hasRegion = ['x', 'y', 'width', 'height'].some(k => args[k] !== undefined);
    if (hasHwnd && (!Number.isInteger(args.hwnd) || args.hwnd < 1)) {
      throw new Error('hwnd must be a positive integer.');
    }
    if (hasRegion) {
      for (const k of ['x', 'y', 'width', 'height']) {
        if (!Number.isInteger(args[k])) throw new Error(`Region screenshots require integer ${k}.`);
      }
      if (args.width < 1 || args.width > 16384 || args.height < 1 || args.height > 16384) {
        throw new Error('width and height must be between 1 and 16384.');
      }
    }
    const maxWidth = args.maxWidth ?? 1280;
    if (!Number.isInteger(maxWidth) || maxWidth < 320 || maxWidth > 3840) {
      throw new Error('maxWidth must be an integer between 320 and 3840.');
    }
    const format = args.format ?? 'png';
    if (!['png', 'jpeg'].includes(format)) throw new Error('format must be "png" or "jpeg".');

    let regionX = hasRegion ? args.x : null;
    let regionY = hasRegion ? args.y : null;
    let regionW = hasRegion ? args.width : null;
    let regionH = hasRegion ? args.height : null;
    if (hasHwnd) {
      const rectPs = [
        '[ACWindowWin32]::EnablePerMonitorDpiV2() | Out-Null',
        buildCuDiagnosticsPs('ACWindowWin32'),
        '$hw = [IntPtr][int64]$p.hwnd',
        'if (-not [ACWindowWin32]::IsWindow($hw)) { Throw-StructuredCuError "window_not_found" ("Target window hwnd=" + $p.hwnd + " does not exist (it may have closed). Call desktop_list_windows to refresh window handles, or omit hwnd for a full virtual-screen capture.") ([IntPtr]::Zero) $true }',
        '$r = New-Object ACWindowWin32+RECT',
        'if (-not [ACWindowWin32]::GetWindowRect($hw, [ref]$r)) { Throw-StructuredCuError "window_unavailable" ("GetWindowRect failed for hwnd=" + $p.hwnd + ". Call desktop_list_windows to refresh window handles.") $hw $true }',
        '$w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top',
        'if ($w -le 0 -or $h -le 0) {',
        '  if ([ACWindowWin32]::IsIconic($hw)) { Throw-StructuredCuError "window_minimized" ("Target window hwnd=" + $p.hwnd + " has zero area because it is minimized. Call desktop_focus_window with restore=true first, or omit hwnd for a full virtual-screen capture.") $hw $true }',
        '  Throw-StructuredCuError "window_minimized" ("Target window hwnd=" + $p.hwnd + " has zero area (is it minimized?). Call desktop_focus_window with restore=true or desktop_list_windows to refresh handles.") $hw $true',
        '}',
        'Write-Output ("AC_JSON:" + (@{ x = $r.Left; y = $r.Top; width = $w; height = $h } | ConvertTo-Json -Compress))',
      ].join('\n');
      const rect = await callCuStructured(() => runStaPowerShellJson(CU_WINDOW_CSHARP, rectPs, { hwnd: args.hwnd }, 10000));
      if (rect?.__mcpError === true) return rect;
      regionX = rect.x;
      regionY = rect.y;
      regionW = rect.width;
      regionH = rect.height;
    }

    const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-mcp-shot-'));
    const outPath = path.join(shotDir, format === 'jpeg' ? 'shot.jpg' : 'shot.png');
    try {
      const ps = [
        '$dpiAwareness = [ACWindowWin32]::EnablePerMonitorDpiV2()',
        buildCuDiagnosticsPs('ACWindowWin32'),
        'Add-Type -AssemblyName System.Drawing',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen',
        '$vx = if ($null -ne $p.x) { [int]$p.x } else { $vs.X }',
        '$vy = if ($null -ne $p.y) { [int]$p.y } else { $vs.Y }',
        '$vw = if ($null -ne $p.width) { [int]$p.width } else { $vs.Width }',
        '$vh = if ($null -ne $p.height) { [int]$p.height } else { $vs.Height }',
        'if ($vw -le 0 -or $vh -le 0) { Throw-StructuredCuError "window_minimized" "Capture region has zero area." ([IntPtr]::Zero) $true }',
        '$src = New-Object System.Drawing.Bitmap($vw, $vh)',
        '$out = $null',
        'try {',
        '  $g = [System.Drawing.Graphics]::FromImage($src)',
        '  try {',
        '    $g.CopyFromScreen($vx, $vy, 0, 0, $src.Size)',
        '  } catch {',
        '    $capMsg = [string]$_.Exception.Message',
        '    if ($capMsg -match "handle is invalid") {',
        '      $dCap = try { [ACWindowWin32]::GetInputDesktopState() } catch { "unknown" }',
        '      $cCode = if ($dCap -eq "desktop_locked") { "desktop_locked" } elseif ($dCap -eq "uac_secure_desktop") { "uac_secure_desktop" } else { "capture_handle_invalid" }',
        '      Throw-StructuredCuError $cCode ($capMsg + " (screen may be locked, session disconnected, or window closed during capture). Unlock the desktop or call desktop_list_windows to refresh handles.") ([IntPtr]::Zero) $true',
        '    }',
        '    throw',
        '  } finally { $g.Dispose() }',
        '  $dstW = $vw; $dstH = $vh',
        '  if ($vw -gt [int]$p.maxWidth) {',
        '    $dstW = [int]$p.maxWidth',
        '    $dstH = [Math]::Max(1, [int][Math]::Round($vh * ($dstW / [double]$vw)))',
        '    $out = New-Object System.Drawing.Bitmap($src, $dstW, $dstH)',
        '  } else {',
        '    $out = $src',
        '    $src = $null',
        '  }',
        '  if ($p.format -eq "jpeg") {',
        '    $out.Save([string]$p.outPath, [System.Drawing.Imaging.ImageFormat]::Jpeg)',
        '    $mime = "image/jpeg"',
        '  } else {',
        '    $out.Save([string]$p.outPath, [System.Drawing.Imaging.ImageFormat]::Png)',
        '    $mime = "image/png"',
        '  }',
        '  $payload = @{',
        '    ok = $true; width = $dstW; height = $dstH; sourceWidth = $vw; sourceHeight = $vh;',
        '    dpiAwareness = $dpiAwareness;',
        '    bounds = @{ x = $vx; y = $vy; width = $vw; height = $vh };',
        '    virtualScreen = @{ x = $vs.X; y = $vs.Y; width = $vs.Width; height = $vs.Height };',
        '    format = $p.format; mimeType = $mime;',
        '    capturedAt = [DateTimeOffset]::UtcNow.ToString("o");',
        '  }',
        '  Write-Output ("AC_JSON:" + ($payload | ConvertTo-Json -Compress -Depth 6))',
        '} finally {',
        '  if ($null -ne $out) { $out.Dispose() }',
        '  if ($null -ne $src) { $src.Dispose() }',
        '}',
      ].join('\n');

      const meta = await callCuStructured(() => runStaPowerShellJson(CU_WINDOW_CSHARP, ps, {
        x: regionX,
        y: regionY,
        width: regionW,
        height: regionH,
        maxWidth,
        format,
        outPath,
      }, 25000));
      if (meta?.__mcpError === true) return meta;

      const fileBuf = fs.readFileSync(outPath);
      const data = fileBuf.toString('base64');
      const scaleToSource = {
        x: Number((meta.sourceWidth / meta.width).toFixed(4)),
        y: Number((meta.sourceHeight / meta.height).toFixed(4)),
      };
      const fullMeta = { ...meta, scaleToSource, bytes: fileBuf.length };
      return {
        __mcpContent: [
          { type: 'image', data, mimeType: fullMeta.mimeType },
          { type: 'text', text: JSON.stringify(fullMeta, null, 2) },
        ],
        structuredContent: fullMeta,
      };
    } finally {
      try { fs.rmSync(shotDir, { recursive: true, force: true }); } catch { }
    }
  }

  async function desktopListWindowsTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    const filter = typeof args.filter === 'string' ? args.filter.trim() : '';
    const includeMinimized = args.includeMinimized !== false;
    const maxResults = args.maxResults ?? 60;
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) {
      throw new Error('maxResults must be an integer between 1 and 200.');
    }

    const ps = [
      '[ACWindowWin32]::EnablePerMonitorDpiV2() | Out-Null',
      '$fg = [ACWindowWin32]::GetForegroundWindow()',
      '$handles = [ACWindowWin32]::ListTopLevelWindows()',
      '$procCache = @{}',
      '$out = New-Object System.Collections.ArrayList',
      'foreach ($hw in $handles) {',
      '  if ($out.Count -ge [int]$p.maxResults) { break }',
      '  $title = [ACWindowWin32]::ReadWindowTitle($hw)',
      '  if ([string]::IsNullOrWhiteSpace($title)) { continue }',
      '  $min = [ACWindowWin32]::IsIconic($hw)',
      '  if (-not $p.includeMinimized -and $min) { continue }',
      '  $r = New-Object ACWindowWin32+RECT',
      '  [void][ACWindowWin32]::GetWindowRect($hw, [ref]$r)',
      '  $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top',
      '  if ($w -le 0 -or $h -le 0) { continue }',
      '  [uint32]$procId = 0',
      '  [void][ACWindowWin32]::GetWindowThreadProcessId($hw, [ref]$procId)',
      '  $pname = ""',
      '  if ($procId -gt 0) {',
      '    if ($procCache.ContainsKey($procId)) { $pname = $procCache[$procId] } else {',
      '      try { $pname = ([System.Diagnostics.Process]::GetProcessById([int]$procId)).ProcessName } catch { $pname = "" }',
      '      $procCache[$procId] = $pname',
      '    }',
      '  }',
      '  if ($p.filter -and $title.IndexOf($p.filter, [StringComparison]::OrdinalIgnoreCase) -lt 0 -and $pname.IndexOf($p.filter, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }',
      '  [void]$out.Add(@{',
      '    hwnd = $hw.ToInt64(); title = $title; pid = [int]$procId; processName = $pname;',
      '    isMinimized = [bool]$min; isForeground = ($hw -eq $fg);',
      '    bounds = @{ x = $r.Left; y = $r.Top; width = $w; height = $h }',
      '  })',
      '}',
      '$res = @{ ok = $true; foregroundHwnd = $fg.ToInt64(); desktopState = [ACWindowWin32]::GetInputDesktopState(); currentProcessElevated = [bool][ACWindowWin32]::IsCurrentProcessElevated(); count = $out.Count; windows = @($out) }',
      'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 6))',
    ].join('\n');

    return runStaPowerShellJson(CU_WINDOW_CSHARP, ps, { filter, includeMinimized, maxResults }, 15000);
  }

  async function maybeAttachScreenshot(result, { includeScreenshot = false, hwnd = null } = {}) {
    if (!includeScreenshot || !result || result.__mcpError === true) return result;
    let shot = null;
    let shotError = null;
    try {
      shot = await desktopScreenshotTool(Number.isInteger(hwnd) && hwnd >= 1 ? { hwnd } : {});
      if (shot?.__mcpError === true) {
        shotError = String(shot.error || shot.structuredContent?.error || 'screenshot_unavailable');
        shot = null;
      }
    } catch (err) {
      shotError = sanitizeAuditString(err?.message || 'screenshot_unavailable', 200);
      shot = null;
    }
    const captureNote = 'CopyFromScreen captures visible desktop pixels, not occluded background window buffers.';
    const screenshotMeta = shot
      ? { ok: true, ...(shot.structuredContent || {}), captureNote }
      : { ok: false, error: shotError || 'screenshot_unavailable', captureNote };
    const imageBlocks = shot && Array.isArray(shot.__mcpContent)
      ? shot.__mcpContent.filter(item => item && item.type === 'image')
      : [];
    if (Array.isArray(result.__mcpContent)) {
      return {
        ...result,
        __mcpContent: [...result.__mcpContent, ...imageBlocks],
        structuredContent: {
          ...(result.structuredContent || {}),
          screenshot: screenshotMeta,
        },
      };
    }
    const nextStructured = {
      ...result,
      screenshot: screenshotMeta,
    };
    return {
      __mcpContent: [
        { type: 'text', text: JSON.stringify(nextStructured, null, 2) },
        ...imageBlocks,
      ],
      structuredContent: nextStructured,
    };
  }

  function resolveMouseTargetForPs(validatedTarget, { topHwnd = null, deliveryMode = 'auto', action = 'click', stepIndex = undefined } = {}) {
    const useUiaClickPattern = validatedTarget.invokePattern === true ||
      (validatedTarget.invokePattern === undefined && deliveryMode !== 'foreground');
    if (validatedTarget.elementToken) {
      const tokenRes = resolveUiElementToken(validatedTarget.elementToken, {
        expectedHwnd: topHwnd,
        targetHwnd: validatedTarget.hwnd,
      });
      if (!tokenRes.ok) {
        if (stepIndex !== undefined && tokenRes.error?.structuredContent) {
          tokenRes.error.structuredContent.stepIndex = stepIndex;
        }
        return { ok: false, error: tokenRes.error };
      }
      const el = tokenRes.element;
      return {
        ok: true,
        effHwnd: el.hwnd,
        psTarget: {
          hwnd: el.hwnd,
          controlType: el.controlType,
          automationId: el.automationId,
          name: el.name,
          index: el.matchIndex,
          exactEmptyMatch: true,
          expectedCenter: el.center || null,
          elementToken: el.elementToken,
          invokePattern: useUiaClickPattern,
          ...(validatedTarget.waitForMs !== undefined ? { waitForMs: validatedTarget.waitForMs } : {}),
        },
      };
    }
    if (topHwnd !== null && validatedTarget.hwnd !== undefined && topHwnd !== validatedTarget.hwnd) {
      throw new Error('Top-level hwnd and target.hwnd must match when both are provided.');
    }
    const effHwnd = validatedTarget.hwnd ?? topHwnd ?? null;
    return {
      ok: true,
      effHwnd,
      psTarget: {
        ...(effHwnd !== null ? { hwnd: effHwnd } : {}),
        ...(validatedTarget.automationId ? { automationId: validatedTarget.automationId } : {}),
        ...(validatedTarget.name ? { name: validatedTarget.name } : {}),
        ...(validatedTarget.controlType ? { controlType: validatedTarget.controlType } : {}),
        index: validatedTarget.index,
        exactEmptyMatch: false,
        expectedCenter: null,
        invokePattern: useUiaClickPattern,
        ...(validatedTarget.waitForMs !== undefined ? { waitForMs: validatedTarget.waitForMs } : {}),
      },
    };
  }

  async function desktopFocusWindowTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    const hasHwnd = args.hwnd !== undefined;
    if (hasHwnd && (!Number.isInteger(args.hwnd) || args.hwnd < 1)) throw new Error('hwnd must be a positive integer.');
    const titleContains = typeof args.titleContains === 'string' ? args.titleContains.trim() : '';
    const processName = typeof args.processName === 'string' ? args.processName.trim() : '';
    let launchApp = '';
    if (args.launchApp !== undefined) {
      if (typeof args.launchApp !== 'string' || !args.launchApp.trim() || args.launchApp.trim().length > 128) {
        throw new Error('launchApp must be a non-empty string up to 128 characters.');
      }
      if (LAUNCH_APP_FORBIDDEN_RE.test(args.launchApp)) {
        throw new Error('launchApp contains forbidden PowerShell metacharacters or wildcards.');
      }
      launchApp = args.launchApp.trim();
    }
    let aumid = '';
    if (args.aumid !== undefined) {
      if (typeof args.aumid !== 'string' || !args.aumid.trim() || args.aumid.trim().length > 256) {
        throw new Error('aumid must be a non-empty string up to 256 characters.');
      }
      const trimmedAumid = args.aumid.trim();
      if (trimmedAumid.includes('..') || !AUMID_RE.test(trimmedAumid)) {
        throw new Error('Invalid aumid (must match ^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$ up to 256 chars without "..").');
      }
      aumid = trimmedAumid;
    }
    if (args.backgroundOnly !== undefined && typeof args.backgroundOnly !== 'boolean') {
      throw new Error('backgroundOnly must be a boolean.');
    }
    if (args.includeScreenshot !== undefined && typeof args.includeScreenshot !== 'boolean') {
      throw new Error('includeScreenshot must be a boolean.');
    }
    const isLaunch = Boolean(launchApp || aumid);
    if (!hasHwnd && !titleContains && !processName && !isLaunch) {
      throw new Error('Provide hwnd, titleContains, processName, launchApp, or aumid to focus or launch a window.');
    }
    if (args.verifyState !== undefined && typeof args.verifyState !== 'boolean') {
      throw new Error('verifyState must be a boolean.');
    }
    const waitForMs = args.waitForMs ?? (isLaunch ? 5000 : 0);
    if (!Number.isInteger(waitForMs) || waitForMs < 0 || waitForMs > 10000) {
      throw new Error('waitForMs must be an integer between 0 and 10000.');
    }
    const restore = args.restore !== false;
    const verifyState = args.verifyState === true;
    const backgroundOnly = args.backgroundOnly === true;
    const includeScreenshot = args.includeScreenshot === true;

    if (isLaunch) {
      // Phase 1 (outside withDesktopGuiLock): pre-check policy, resolve AUMID, launch via explorer shell:AppsFolder, poll for window
      const launchPs = [
        '[ACFocusWin32]::EnablePerMonitorDpiV2() | Out-Null',
        buildForegroundSnapshotPs('ACFocusWin32'),
        buildTestPolicyAllowedPs(),
        buildCuDiagnosticsPs('ACFocusWin32'),
        '$polInit = Test-PolicyAllowed',
        'if (-not $polInit.allowed) {',
        '  $polMsg = if ($polInit.reason -eq "bridge_paused") { "Bridge paused before app launch (Kill Switch active)." } elseif ($polInit.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled before app launch." } else { "Bridge policy unreadable before app launch (fail-closed)." }',
        '  Throw-StructuredCuError ([string]$polInit.reason) $polMsg ([IntPtr]::Zero) $false',
        '}',
        '$aumidRegex = "^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$"',
        '$resolvedAumid = [string]$p.aumid',
        '$displayName = [string]$p.launchApp',
        'if (-not $resolvedAumid) {',
        '  $apps = @(Get-StartApps)',
        '  $needle = [string]$p.launchApp',
        '  $exact = @($apps | Where-Object { $null -ne $_.Name -and [string]::Equals([string]$_.Name, $needle, [StringComparison]::OrdinalIgnoreCase) })',
        '  $matches = if ($exact.Count -gt 0) { $exact } else { @($apps | Where-Object { $null -ne $_.Name -and ([string]$_.Name).IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 }) }',
        '  if ($matches.Count -eq 0) { Throw-StructuredCuError "app_not_found" ("No Start app matched launchApp: " + $needle) ([IntPtr]::Zero) $false }',
        '  $chosen = $matches[0]',
        '  $displayName = [string]$chosen.Name',
        '  $candId = [string]$chosen.AppID',
        '  if (-not $candId -or $candId.Length -gt 256 -or $candId.Contains("..") -or ($candId -notmatch $aumidRegex)) {',
        '    Throw-StructuredCuError "app_launch_unsupported_appid" ("Resolved Start app has unsupported non-AUMID AppID format for shell:AppsFolder launch: " + $displayName) ([IntPtr]::Zero) $false',
        '  }',
        '  $resolvedAumid = $candId',
        '} else {',
        '  if ($resolvedAumid.Length -gt 256 -or $resolvedAumid.Contains("..") -or ($resolvedAumid -notmatch $aumidRegex)) {',
        '    Throw-StructuredCuError "app_launch_unsupported_appid" "Invalid AUMID format for shell:AppsFolder launch." ([IntPtr]::Zero) $false',
        '  }',
        '}',
        '$beforeSnap = if ($p.verifyState) { Get-ForegroundSnapshot } else { $null }',
        '$beforeHwnds = New-Object "System.Collections.Generic.HashSet[Int64]"',
        'foreach ($bh in [ACFocusWin32]::ListTopLevelWindows()) { [void]$beforeHwnds.Add($bh.ToInt64()) }',
        '$explorerExe = Join-Path $env:SystemRoot "explorer.exe"',
        'Start-Process -FilePath $explorerExe -ArgumentList @("shell:AppsFolder\\" + $resolvedAumid) | Out-Null',
        '$target = [IntPtr]::Zero',
        '$waitDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [int]$p.waitForMs',
        'while ($true) {',
        '  $curWins = [ACFocusWin32]::ListTopLevelWindows()',
        '  $explicitNew = [IntPtr]::Zero; $explicitAny = [IntPtr]::Zero',
        '  $newNamed = [IntPtr]::Zero; $newAny = [IntPtr]::Zero; $existingNamed = [IntPtr]::Zero',
        '  foreach ($hw in $curWins) {',
        '    $title = [ACFocusWin32]::ReadWindowTitle($hw)',
        '    if ([string]::IsNullOrWhiteSpace($title)) { continue }',
        '    $isNew = -not $beforeHwnds.Contains($hw.ToInt64())',
        '    [uint32]$procId = 0; [void][ACFocusWin32]::GetWindowThreadProcessId($hw, [ref]$procId)',
        '    $pname = ""; try { $pname = ([System.Diagnostics.Process]::GetProcessById([int]$procId)).ProcessName } catch {}',
        '    if ($p.titleContains -or $p.processName) {',
        '      $okTitle = (-not $p.titleContains) -or ($title.IndexOf($p.titleContains, [StringComparison]::OrdinalIgnoreCase) -ge 0)',
        '      $okProc = (-not $p.processName) -or ($pname -ieq $p.processName) -or ($pname.IndexOf($p.processName, [StringComparison]::OrdinalIgnoreCase) -ge 0)',
        '      if ($okTitle -and $okProc) {',
        '        if ($isNew -and $explicitNew -eq [IntPtr]::Zero) { $explicitNew = $hw }',
        '        if ($explicitAny -eq [IntPtr]::Zero) { $explicitAny = $hw }',
        '      }',
        '    }',
        '    if ($isNew) {',
        '      if ($newAny -eq [IntPtr]::Zero) { $newAny = $hw }',
        '      if ($displayName -and $newNamed -eq [IntPtr]::Zero -and ($title.IndexOf($displayName, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $pname.IndexOf($displayName, [StringComparison]::OrdinalIgnoreCase) -ge 0)) { $newNamed = $hw }',
        '    } elseif ($displayName -and $existingNamed -eq [IntPtr]::Zero -and ($title.IndexOf($displayName, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $pname.IndexOf($displayName, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {',
        '      $existingNamed = $hw',
        '    }',
        '  }',
        '  if ($explicitNew -ne [IntPtr]::Zero) { $target = $explicitNew; break }',
        '  if (($p.titleContains -or $p.processName) -and $explicitAny -ne [IntPtr]::Zero) { $target = $explicitAny; break }',
        '  if (-not ($p.titleContains -or $p.processName)) {',
        '    if ($newNamed -ne [IntPtr]::Zero) { $target = $newNamed; break }',
        '    if ($newAny -ne [IntPtr]::Zero) { $target = $newAny; break }',
        '  }',
        '  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
        '  if ($nowMs -ge $waitDeadline) {',
        '    if ($existingNamed -ne [IntPtr]::Zero) { $target = $existingNamed }',
        '    break',
        '  }',
        '  $polCheck = Test-PolicyAllowed',
        '  if (-not $polCheck.allowed) {',
        '    $polMsg = if ($polCheck.reason -eq "bridge_paused") { "Bridge paused while waiting for launched app window (Kill Switch active)." } elseif ($polCheck.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled while waiting for launched app window." } else { "Bridge policy unreadable while waiting for launched app window (fail-closed)." }',
        '    Throw-StructuredCuError ([string]$polCheck.reason) $polMsg ([IntPtr]::Zero) $false',
        '  }',
        '  $sleepMs = [Math]::Min(200, [Math]::Max(1, [int]($waitDeadline - $nowMs)))',
        '  Start-Sleep -Milliseconds $sleepMs',
        '}',
        'if ($target -eq [IntPtr]::Zero) { Throw-StructuredCuError "window_not_found" ("Launched app " + $resolvedAumid + " but no matching desktop window appeared within " + $p.waitForMs + "ms.") ([IntPtr]::Zero) $true }',
        'if ([int]$p.waitForMs -gt 0) {',
        '  $polPostPoll = Test-PolicyAllowed',
        '  if (-not $polPostPoll.allowed) {',
        '    $polMsg = if ($polPostPoll.reason -eq "bridge_paused") { "Bridge paused after app launch polling (Kill Switch active)." } elseif ($polPostPoll.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled after app launch polling." } else { "Bridge policy unreadable after app launch polling (fail-closed)." }',
        '    Throw-StructuredCuError ([string]$polPostPoll.reason) $polMsg ([IntPtr]::Zero) $false',
        '  }',
        '}',
        '$r = New-Object ACFocusWin32+RECT; [void][ACFocusWin32]::GetWindowRect($target, [ref]$r)',
        '[uint32]$fpid = 0; [void][ACFocusWin32]::GetWindowThreadProcessId($target, [ref]$fpid)',
        '$fpname = ""; try { $fpname = ([System.Diagnostics.Process]::GetProcessById([int]$fpid)).ProcessName } catch {}',
        '$res = @{ ok = $true; launched = $true; focused = $false; backgroundOnly = [bool]$p.backgroundOnly; aumid = $resolvedAumid; appName = $displayName; hwnd = $target.ToInt64(); title = [ACFocusWin32]::ReadWindowTitle($target); processName = $fpname; bounds = @{ x = $r.Left; y = $r.Top; width = $r.Right - $r.Left; height = $r.Bottom - $r.Top }; shellActivationNote = "Windows Shell may still activate newly launched windows even when backgroundOnly is true." }',
        'if ($p.verifyState) {',
        '  $afterSnap = Get-ForegroundSnapshot',
        '  $res.stateVerification = @{ before = $beforeSnap; after = $afterSnap; foregroundChanged = ($beforeSnap.hwnd -ne $afterSnap.hwnd) }',
        '}',
        'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 6))',
      ].join('\n');

      const launchTimeoutMs = Math.max(15000, 15000 + waitForMs);
      const launchRes = await callCuStructured(() => runStaPowerShellJson(CU_FOCUS_CSHARP, launchPs, {
        launchApp,
        aumid,
        titleContains,
        processName,
        backgroundOnly,
        verifyState,
        waitForMs,
        policyFilePath: resolvedPolicyFilePath || '',
      }, launchTimeoutMs));
      if (launchRes?.__mcpError === true) return launchRes;

      let finalRes = launchRes;
      if (!backgroundOnly) {
        // Phase 2: acquire withDesktopGuiLock ONLY around the final FocusWindow call
        const focusOnlyPs = [
          '[ACFocusWin32]::EnablePerMonitorDpiV2() | Out-Null',
          buildForegroundSnapshotPs('ACFocusWin32'),
          buildCuDiagnosticsPs('ACFocusWin32'),
          '$target = [IntPtr][int64]$p.hwnd',
          'if (-not [ACFocusWin32]::IsWindow($target)) { Throw-StructuredCuError "window_not_found" ("Launched window hwnd=" + $p.hwnd + " closed before focus.") ([IntPtr]::Zero) $true }',
          '$focused = [ACFocusWin32]::FocusWindow($target, [bool]$p.restore)',
          '$r = New-Object ACFocusWin32+RECT; [void][ACFocusWin32]::GetWindowRect($target, [ref]$r)',
          '[uint32]$fpid = 0; [void][ACFocusWin32]::GetWindowThreadProcessId($target, [ref]$fpid)',
          '$fpname = ""; try { $fpname = ([System.Diagnostics.Process]::GetProcessById([int]$fpid)).ProcessName } catch {}',
          '$res = @{ ok = $true; focused = [bool]$focused; hwnd = $target.ToInt64(); title = [ACFocusWin32]::ReadWindowTitle($target); processName = $fpname; bounds = @{ x = $r.Left; y = $r.Top; width = $r.Right - $r.Left; height = $r.Bottom - $r.Top } }',
          'if ($p.verifyState) {',
          '  Start-Sleep -Milliseconds 50',
          '  $afterSnap = Get-ForegroundSnapshot',
          '  $res.afterSnap = $afterSnap',
          '}',
          'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 6))',
        ].join('\n');
        const focusedPhase = await withDesktopGuiLock(() => callCuStructured(() => runStaPowerShellJson(CU_FOCUS_CSHARP, focusOnlyPs, {
          hwnd: launchRes.hwnd,
          restore,
          verifyState,
        }, 15000)));
        if (focusedPhase?.__mcpError === true) return focusedPhase;
        finalRes = {
          ...launchRes,
          focused: focusedPhase.focused,
          backgroundOnly: false,
          title: focusedPhase.title,
          processName: focusedPhase.processName,
          bounds: focusedPhase.bounds,
          ...(verifyState && focusedPhase.afterSnap
            ? {
                stateVerification: {
                  before: launchRes.stateVerification?.before ?? null,
                  after: focusedPhase.afterSnap,
                  foregroundChanged: (launchRes.stateVerification?.before?.hwnd ?? null) !== focusedPhase.afterSnap.hwnd,
                },
              }
            : {}),
        };
      }
      return maybeAttachScreenshot(finalRes, { includeScreenshot, hwnd: finalRes.hwnd });
    }

    const ps = [
      '[ACFocusWin32]::EnablePerMonitorDpiV2() | Out-Null',
      buildForegroundSnapshotPs('ACFocusWin32'),
      buildTestPolicyAllowedPs(),
      buildCuDiagnosticsPs('ACFocusWin32'),
      '$beforeSnap = if ($p.verifyState) { Get-ForegroundSnapshot } else { $null }',
      '$target = [IntPtr]::Zero',
      '$waitDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + [int]$p.waitForMs',
      'while ($true) {',
      '  if ($null -ne $p.hwnd) {',
      '    $cand = [IntPtr][int64]$p.hwnd',
      '    if ([ACFocusWin32]::IsWindow($cand)) { $target = $cand }',
      '  } else {',
      '    foreach ($hw in [ACFocusWin32]::ListTopLevelWindows()) {',
      '      $title = [ACFocusWin32]::ReadWindowTitle($hw)',
      '      if ([string]::IsNullOrWhiteSpace($title)) { continue }',
      '      [uint32]$procId = 0; [void][ACFocusWin32]::GetWindowThreadProcessId($hw, [ref]$procId)',
      '      $pname = ""; try { $pname = ([System.Diagnostics.Process]::GetProcessById([int]$procId)).ProcessName } catch {}',
      '      $okTitle = (-not $p.titleContains) -or ($title.IndexOf($p.titleContains, [StringComparison]::OrdinalIgnoreCase) -ge 0)',
      '      $okProc = (-not $p.processName) -or ($pname -ieq $p.processName) -or ($pname.IndexOf($p.processName, [StringComparison]::OrdinalIgnoreCase) -ge 0)',
      '      if ($okTitle -and $okProc) { $target = $hw; break }',
      '    }',
      '  }',
      '  if ($target -ne [IntPtr]::Zero) { break }',
      '  $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
      '  if ($nowMs -ge $waitDeadline) { break }',
      '  $polCheck = Test-PolicyAllowed',
      '  if (-not $polCheck.allowed) {',
      '    $polMsg = if ($polCheck.reason -eq "bridge_paused") { "Bridge paused while waiting for window (Kill Switch active)." } elseif ($polCheck.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled while waiting for window." } else { "Bridge policy unreadable while waiting for window (fail-closed)." }',
      '    Throw-StructuredCuError ([string]$polCheck.reason) $polMsg ([IntPtr]::Zero) $false',
      '  }',
      '  $sleepMs = [Math]::Min(200, [Math]::Max(1, [int]($waitDeadline - $nowMs)))',
      '  Start-Sleep -Milliseconds $sleepMs',
      '}',
      'if ($target -eq [IntPtr]::Zero) { Throw-StructuredCuError "window_not_found" "No matching desktop window found. Call desktop_list_windows to refresh window handles." ([IntPtr]::Zero) $true }',
      'if ([int]$p.waitForMs -gt 0) {',
      '  $polAfter = Test-PolicyAllowed',
      '  if (-not $polAfter.allowed) {',
      '    $polMsg = if ($polAfter.reason -eq "bridge_paused") { "Bridge paused while waiting for window (Kill Switch active)." } elseif ($polAfter.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled while waiting for window." } else { "Bridge policy unreadable while waiting for window (fail-closed)." }',
      '    Throw-StructuredCuError ([string]$polAfter.reason) $polMsg ([IntPtr]::Zero) $false',
      '  }',
      '}',
      '$focused = if ($p.backgroundOnly) { $false } else { [ACFocusWin32]::FocusWindow($target, [bool]$p.restore) }',
      '$r = New-Object ACFocusWin32+RECT; [void][ACFocusWin32]::GetWindowRect($target, [ref]$r)',
      '[uint32]$fpid = 0; [void][ACFocusWin32]::GetWindowThreadProcessId($target, [ref]$fpid)',
      '$fpname = ""; try { $fpname = ([System.Diagnostics.Process]::GetProcessById([int]$fpid)).ProcessName } catch {}',
      '$res = @{ ok = $true; focused = [bool]$focused; hwnd = $target.ToInt64(); title = [ACFocusWin32]::ReadWindowTitle($target); processName = $fpname; bounds = @{ x = $r.Left; y = $r.Top; width = $r.Right - $r.Left; height = $r.Bottom - $r.Top } }',
      'if ($p.backgroundOnly) { $res.backgroundOnly = $true }',
      'if ($p.verifyState) {',
      '  Start-Sleep -Milliseconds 50',
      '  $afterSnap = Get-ForegroundSnapshot',
      '  $res.stateVerification = @{ before = $beforeSnap; after = $afterSnap; foregroundChanged = ($beforeSnap.hwnd -ne $afterSnap.hwnd) }',
      '}',
      'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 6))',
    ].join('\n');

    const timeoutMs = Math.max(15000, 15000 + waitForMs);
    const runFocus = () => callCuStructured(() => runStaPowerShellJson(CU_FOCUS_CSHARP, ps, {
      hwnd: hasHwnd ? args.hwnd : null,
      titleContains,
      processName,
      restore,
      backgroundOnly,
      verifyState,
      waitForMs,
      policyFilePath: resolvedPolicyFilePath || '',
    }, timeoutMs));
    const focusRes = backgroundOnly ? await runFocus() : await withDesktopGuiLock(runFocus);
    if (focusRes?.__mcpError === true) return focusRes;
    return maybeAttachScreenshot(focusRes, { includeScreenshot, hwnd: focusRes.hwnd });
  }

  async function desktopUiTreeTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    const hasHwnd = args.hwnd !== undefined;
    if (hasHwnd && (!Number.isInteger(args.hwnd) || args.hwnd < 1)) throw new Error('hwnd must be a positive integer.');
    const maxDepth = args.maxDepth ?? 4;
    const maxNodes = args.maxNodes ?? 120;
    if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 8) throw new Error('maxDepth must be 1..8.');
    if (!Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > 300) throw new Error('maxNodes must be 1..300.');
    const nameFilter = typeof args.nameFilter === 'string' ? args.nameFilter.trim() : '';
    const format = args.format ?? 'tree';
    if (!['tree', 'skyshot', 'axtree'].includes(format)) {
      throw new Error('format must be "tree", "skyshot", or "axtree".');
    }
    let diffFromSnapshot = '';
    if (args.diffFromSnapshot !== undefined) {
      if (typeof args.diffFromSnapshot !== 'string' || !args.diffFromSnapshot.trim() || args.diffFromSnapshot.trim().length > 32) {
        throw new Error('diffFromSnapshot must be a non-empty snapshot ID string.');
      }
      diffFromSnapshot = args.diffFromSnapshot.trim();
    }
    if (args.includeDiff !== undefined && typeof args.includeDiff !== 'boolean') {
      throw new Error('includeDiff must be a boolean.');
    }
    if (args.includeScreenshot !== undefined && typeof args.includeScreenshot !== 'boolean') {
      throw new Error('includeScreenshot must be a boolean.');
    }
    const includeDiff = args.includeDiff === true;
    const includeScreenshot = args.includeScreenshot === true;

    let explicitBaseSnap = null;
    if (diffFromSnapshot) {
      explicitBaseSnap = getUiSnapshot(diffFromSnapshot, nowFn());
      if (!explicitBaseSnap) {
        return makeStructuredCuError(
          'uia_snapshot_not_found',
          `UIA snapshot "${diffFromSnapshot}" was not found or has expired.`,
          { diffFromSnapshot },
        );
      }
      if (hasHwnd && explicitBaseSnap.hwnd !== args.hwnd) {
        return makeStructuredCuError(
          'uia_snapshot_not_found',
          `UIA snapshot "${diffFromSnapshot}" belongs to hwnd=${explicitBaseSnap.hwnd}, not hwnd=${args.hwnd}.`,
          { diffFromSnapshot, expectedHwnd: explicitBaseSnap.hwnd, providedHwnd: args.hwnd },
        );
      }
    }

    const ps = [
      '[ACWindowWin32]::EnablePerMonitorDpiV2() | Out-Null',
      buildCuDiagnosticsPs('ACWindowWin32'),
      'Add-Type -AssemblyName UIAutomationClient',
      'Add-Type -AssemblyName UIAutomationTypes',
      '$hw = if ($null -ne $p.hwnd) { [IntPtr][int64]$p.hwnd } else { [ACWindowWin32]::GetForegroundWindow() }',
      'if ($hw -eq [IntPtr]::Zero) {',
      '  $dUi = try { [ACWindowWin32]::GetInputDesktopState() } catch { "unknown" }',
      '  $uCode = if ($dUi -eq "desktop_locked") { "desktop_locked" } elseif ($dUi -eq "uac_secure_desktop") { "uac_secure_desktop" } else { "window_unavailable" }',
      '  Throw-StructuredCuError $uCode "Target window is unavailable for UI Automation (no foreground window; desktop may be locked or transitioning). Call desktop_list_windows to pick a visible window hwnd, or pass an explicit hwnd." ([IntPtr]::Zero) $true',
      '}',
      'if (-not [ACWindowWin32]::IsWindow($hw)) { Throw-StructuredCuError "window_not_found" ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or invalid). Call desktop_list_windows to refresh window handles, or omit hwnd to inspect the foreground window.") ([IntPtr]::Zero) $true }',
      '$root = try { [System.Windows.Automation.AutomationElement]::FromHandle($hw) } catch {',
      '  $tElev = try { [ACWindowWin32]::GetWindowElevationState($hw) } catch { "unknown" }',
      '  $uCode = if ($tElev -eq "access_denied") { "uipi_access_denied" } else { "window_unavailable" }',
      '  Throw-StructuredCuError $uCode ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or inaccessible). Call desktop_list_windows to refresh window handles, or omit hwnd to inspect the foreground window.") $hw $true',
      '}',
      '$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker',
      '$state = @{ count = 0; matches = (New-Object System.Collections.ArrayList); windowClosed = $false }',
      'function Build-Node($el, [int]$depth) {',
      '  if ($null -eq $el -or $state.count -ge [int]$p.maxNodes -or $state.windowClosed) { return $null }',
      '  if (-not [ACWindowWin32]::IsWindow($hw)) { $state.windowClosed = $true; return $null }',
      '  try {',
      '    $cur = $el.Current',
      '    $ctype = try { ($cur.ControlType.ProgrammaticName -replace "^ControlType\\.", "") } catch { "Unknown" }',
      '    $nm = if ($cur.Name) { if ($cur.Name.Length -gt 160) { $cur.Name.Substring(0, 160) } else { $cur.Name } } else { "" }',
      '    $aid = if ($cur.AutomationId) { if ($cur.AutomationId.Length -gt 80) { $cur.AutomationId.Substring(0, 80) } else { $cur.AutomationId } } else { "" }',
      '    $val = $null',
      '    if ($cur.IsPassword) {',
      '      $val = "[REDACTED_PASSWORD]"',
      '    } elseif ($ctype -ne "Document" -and $ctype -ne "Window") {',
      '      try {',
      '        $vp = $null',
      '        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and $null -ne $vp) {',
      '          $rawV = [string]$vp.Current.Value',
      '          if ($rawV) { $val = if ($rawV.Length -gt 160) { $rawV.Substring(0, 160) } else { $rawV } }',
      '        }',
      '      } catch {}',
      '    }',
      '    $br = $cur.BoundingRectangle',
      '    $bounds = if (-not $br.IsEmpty -and -not [double]::IsInfinity($br.X) -and -not [double]::IsInfinity($br.Width)) { @{ x = [int]$br.X; y = [int]$br.Y; width = [int]$br.Width; height = [int]$br.Height } } else { $null }',
      '    $state.count++',
      '    $node = @{ controlType = $ctype; name = $nm; automationId = $aid; isEnabled = [bool]$cur.IsEnabled; isOffscreen = [bool]$cur.IsOffscreen; isPassword = [bool]$cur.IsPassword; bounds = $bounds }',
      '    if ($null -ne $val) { $node.value = $val }',
      '    if ($p.nameFilter) {',
      '      $hit = ($nm.IndexOf($p.nameFilter, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($aid.IndexOf($p.nameFilter, [StringComparison]::OrdinalIgnoreCase) -ge 0)',
      '      if ($hit) { [void]$state.matches.Add($node) }',
      '    }',
      '    if ($depth -lt [int]$p.maxDepth -and $state.count -lt [int]$p.maxNodes -and -not $state.windowClosed) {',
      '      $kids = New-Object System.Collections.ArrayList',
      '      $child = try { $walker.GetFirstChild($el) } catch { $null }',
      '      while ($null -ne $child -and $state.count -lt [int]$p.maxNodes -and -not $state.windowClosed) {',
      '        $cn = Build-Node $child ($depth + 1)',
      '        if ($null -ne $cn) { [void]$kids.Add($cn) }',
      '        $child = try { $walker.GetNextSibling($child) } catch { $null }',
      '      }',
      '      if (-not $p.nameFilter -and $kids.Count -gt 0) { $node.children = @($kids) }',
      '    }',
      '    return $node',
      '  } catch {',
      '    return $null',
      '  }',
      '}',
      '$tree = Build-Node $root 0',
      'if ($state.windowClosed -and $state.count -eq 0) { Throw-StructuredCuError "window_not_found" ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed during inspection). Call desktop_list_windows to refresh window handles.") ([IntPtr]::Zero) $true }',
      '$out = @{ ok = $true; hwnd = $hw.ToInt64(); windowTitle = [ACWindowWin32]::ReadWindowTitle($hw); inspectedNodes = $state.count; truncated = ($state.count -ge [int]$p.maxNodes) }',
      'if ($state.windowClosed) { $out.windowClosed = $true }',
      'if ($p.nameFilter) { $out.matches = @($state.matches) } else { $out.tree = $tree }',
      'Write-Output ("AC_JSON:" + ($out | ConvertTo-Json -Compress -Depth 32))',
    ].join('\n');

    const raw = await callCuStructured(() => runStaPowerShellJson(CU_WINDOW_CSHARP, ps, { hwnd: hasHwnd ? args.hwnd : null, maxDepth, maxNodes, nameFilter }, 25000));
    if (raw?.__mcpError === true) return raw;

    const nowMs = nowFn();
    let baseSnap = null;
    if (diffFromSnapshot) {
      baseSnap = getUiSnapshot(diffFromSnapshot, nowMs);
      if (!baseSnap || baseSnap.hwnd !== raw.hwnd) {
        return makeStructuredCuError(
          'uia_snapshot_not_found',
          `UIA snapshot "${diffFromSnapshot}" is missing, expired, or does not match target hwnd=${raw.hwnd}.`,
          { diffFromSnapshot, targetHwnd: raw.hwnd, ...(baseSnap ? { expectedHwnd: baseSnap.hwnd } : {}) },
        );
      }
    } else if (includeDiff) {
      baseSnap = findLatestUiSnapshotForHwnd(raw.hwnd, '', nowMs);
    }

    const minted = mintUiSnapshotId();
    if (format === 'skyshot' || format === 'axtree') {
      const formatted = formatUiTreeSkyshot(raw, { snapshotId: minted.snapshotId, style: format });
      const currentSnap = storeUiSnapshot(minted, raw.hwnd, formatted.cacheElements, nowMs);
      const diffObj = (diffFromSnapshot || includeDiff)
        ? (baseSnap ? diffUiSnapshots(baseSnap, currentSnap) : null)
        : undefined;
      const diffFooter = diffObj
        ? `\n# Diff vs ${diffObj.baseSnapshotId}: +${diffObj.added.length} -${diffObj.removed.length} ~${diffObj.changed.length} (${diffObj.unchangedCount} unchanged)`
        : '';
      const textOut = `${formatted.text}${diffFooter}`;
      const structuredContent = {
        ok: true,
        format,
        snapshotId: minted.snapshotId,
        hwnd: raw.hwnd,
        windowTitle: raw.windowTitle,
        inspectedNodes: raw.inspectedNodes,
        elementCount: formatted.elements.length,
        truncated: Boolean(raw.truncated),
        ...(raw.windowClosed ? { windowClosed: true } : {}),
        ...(format === 'axtree' ? { axtree: textOut } : { skyshot: textOut }),
        elements: formatted.elements,
        ...(diffObj !== undefined ? { diff: diffObj } : {}),
      };
      return maybeAttachScreenshot({
        __mcpContent: [{ type: 'text', text: textOut }],
        structuredContent,
      }, { includeScreenshot, hwnd: raw.hwnd });
    }

    const cacheElements = annotateTreeSnapshotElements(raw, minted.snapshotId);
    const currentSnap = storeUiSnapshot(minted, raw.hwnd, cacheElements, nowMs);
    raw.snapshotId = minted.snapshotId;
    if (diffFromSnapshot || includeDiff) {
      raw.diff = baseSnap ? diffUiSnapshots(baseSnap, currentSnap) : null;
    }
    return maybeAttachScreenshot(raw, { includeScreenshot, hwnd: raw.hwnd });
  }

  async function desktopMouseBatchTool(args = {}) {
    for (const conflictKey of ['x', 'y', 'endX', 'endY', 'target', 'coordSpace', 'screenshotBounds', 'text']) {
      if (args[conflictKey] !== undefined) {
        throw new Error(`Cannot combine action="batch" with top-level ${conflictKey}. Put parameters inside each actions[] item.`);
      }
    }
    if (args.verifyState !== undefined && typeof args.verifyState !== 'boolean') {
      throw new Error('verifyState must be a boolean.');
    }
    if (args.includeScreenshot !== undefined && typeof args.includeScreenshot !== 'boolean') {
      throw new Error('includeScreenshot must be a boolean.');
    }
    const topHwnd = validateOptionalHwnd(args.hwnd, 'hwnd');
    const topDeliveryMode = validateDeliveryModeOption(args.deliveryMode, 'deliveryMode');
    const verifyState = args.verifyState === true;
    const includeScreenshot = args.includeScreenshot === true;
    const { actions: rawActions, totalSleepMs } = validateDesktopMouseBatch(args.actions, {
      defaultHwnd: topHwnd,
      defaultDeliveryMode: topDeliveryMode,
      preserveTriStateInvoke: true,
    });
    const actions = [];
    let lastKnownHwnd = topHwnd;
    for (let i = 0; i < rawActions.length; i++) {
      const step = rawActions[i];
      if (step.action === 'wait') {
        actions.push(step);
        continue;
      }
      if (step.action === 'type' || step.action === 'key' || step.action === 'hotkey') {
        const effHwnd = step.hwnd ?? null;
        if (step.deliveryMode === 'background') {
          if (step.action === 'hotkey') {
            return makeStructuredCuError(
              'background_delivery_unsupported',
              `actions[${i}]: hotkey is not supported in background deliveryMode because PostMessageW cannot update modifier key state (GetKeyState/GetAsyncKeyState).`,
              { stepIndex: i },
            );
          }
          if (effHwnd === null) {
            return makeStructuredCuError(
              'background_delivery_unsupported',
              `actions[${i}]: background keyboard delivery requires an explicit hwnd.`,
              { stepIndex: i },
            );
          }
        }
        if (effHwnd !== null) lastKnownHwnd = effHwnd;
        actions.push({ ...step, hwnd: effHwnd });
        continue;
      }
      let psTarget = null;
      let effHwnd = step.hwnd ?? null;
      if (step.target) {
        const resolvedT = resolveMouseTargetForPs(step.target, {
          topHwnd: step.hwnd ?? null,
          deliveryMode: step.deliveryMode,
          action: step.action,
          stepIndex: i,
        });
        if (!resolvedT.ok) return resolvedT.error;
        psTarget = resolvedT.psTarget;
        effHwnd = resolvedT.effHwnd;
      }
      if (step.deliveryMode === 'background') {
        if (step.action === 'drag') {
          return makeStructuredCuError(
            'background_delivery_unsupported',
            `actions[${i}]: drag is not supported in background deliveryMode.`,
            { stepIndex: i },
          );
        }
        if (effHwnd === null) {
          return makeStructuredCuError(
            'background_delivery_unsupported',
            `actions[${i}]: background mouse delivery requires a target hwnd (via hwnd, target.hwnd, or target.elementToken).`,
            { stepIndex: i },
          );
        }
      }
      if (effHwnd !== null) lastKnownHwnd = effHwnd;
      actions.push({
        ...step,
        hwnd: effHwnd,
        target: psTarget,
      });
    }

    const ps = [
      '[ACInputWin32]::EnablePerMonitorDpiV2() | Out-Null',
      buildForegroundSnapshotPs('ACInputWin32'),
      buildTestPolicyAllowedPs(),
      buildCuDiagnosticsPs('ACInputWin32'),
      buildBgPostMsgHelperPs(),
      buildBgMousePostPs(),
      buildBgKeyboardPostPs(),
      '$beforeSnap = if ($p.verifyState) { Get-ForegroundSnapshot } else { $null }',
      '$vx = [ACInputWin32]::GetSystemMetrics(76); $vy = [ACInputWin32]::GetSystemMetrics(77)',
      '$vw = [ACInputWin32]::GetSystemMetrics(78); $vh = [ACInputWin32]::GetSystemMetrics(79)',
      'if ($vw -le 1 -or $vh -le 1) {',
      '  Add-Type -AssemblyName System.Windows.Forms',
      '  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen',
      '  $vx = $b.X; $vy = $b.Y; $vw = $b.Width; $vh = $b.Height',
      '}',
      'function Resolve-Norm1000([double]$val, [int]$origin, [int]$extent) {',
      '  $mapped = [int][Math]::Round($origin + ($val / 1000.0) * $extent)',
      '  $maxCoord = $origin + [Math]::Max(1, $extent) - 1',
      '  return [Math]::Max($origin, [Math]::Min($maxCoord, $mapped))',
      '}',
      'function New-MouseMove([int]$px, [int]$py) {',
      '  $nx = [Math]::Max(0, [Math]::Min(65535, [int][Math]::Round((($px - $vx) * 65535.0) / [Math]::Max(1, $vw - 1))))',
      '  $ny = [Math]::Max(0, [Math]::Min(65535, [int][Math]::Round((($py - $vy) * 65535.0) / [Math]::Max(1, $vh - 1))))',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 0',
      '  $inp.u.mi.dx = $nx; $inp.u.mi.dy = $ny; $inp.u.mi.dwFlags = 0x0001 -bor 0x8000 -bor 0x4000',
      '  return $inp',
      '}',
      'function New-MouseBtn([uint32]$flags, [int]$data = 0) {',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 0',
      '  $inp.u.mi.dwFlags = $flags; $inp.u.mi.mouseData = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$data), 0)',
      '  return $inp',
      '}',
      'function New-VkInput([uint16]$vk, [bool]$up) {',
      '  $ext = @([uint16]0x21,[uint16]0x22,[uint16]0x23,[uint16]0x24,[uint16]0x25,[uint16]0x26,[uint16]0x27,[uint16]0x28,[uint16]0x2C,[uint16]0x2D,[uint16]0x2E,[uint16]0x5B,[uint16]0x5C,[uint16]0x5D,[uint16]0xA3,[uint16]0xA5)',
      '  $flags = [uint32]0',
      '  if ($ext -contains $vk) { $flags = $flags -bor 0x0001 }',
      '  if ($up) { $flags = $flags -bor 0x0002 }',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 1',
      '  $inp.u.ki.wVk = $vk; $inp.u.ki.wScan = 0; $inp.u.ki.dwFlags = $flags',
      '  return $inp',
      '}',
      'function New-UniInput([uint16]$ch, [bool]$up) {',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 1',
      '  $inp.u.ki.wVk = 0; $inp.u.ki.wScan = $ch; $inp.u.ki.dwFlags = if ($up) { 0x0004 -bor 0x0002 } else { 0x0004 }',
      '  return $inp',
      '}',
      '$cbInput = [System.Runtime.InteropServices.Marshal]::SizeOf([type][ACInputWin32+INPUT])',
      '$totalDispatched = 0',
      '$uiaLoaded = $false',
      'function Send-InputSlice($list, [string]$kind) {',
      '  if ($null -eq $list -or $list.Count -eq 0) { return 0 }',
      '  $all = $list.ToArray()',
      '  $countSent = 0',
      '  for ($off = 0; $off -lt $all.Length; $off += 256) {',
      '    $cnt = [Math]::Min(256, $all.Length - $off)',
      '    $slice = New-Object "ACInputWin32+INPUT[]" $cnt',
      '    [Array]::Copy($all, $off, $slice, 0, $cnt)',
      '    $sent = [ACInputWin32]::SendInput([uint32]$cnt, $slice, $cbInput)',
      '    if ($sent -eq 0) {',
      '      $fgSend = [ACInputWin32]::GetForegroundWindow()',
      '      $dSend = try { [ACInputWin32]::GetInputDesktopState() } catch { "unknown" }',
      '      $cElev = try { [bool][ACInputWin32]::IsCurrentProcessElevated() } catch { $false }',
      '      $tElev = if ($fgSend -ne [IntPtr]::Zero) { try { [ACInputWin32]::GetWindowElevationState($fgSend) } catch { "unknown" } } else { "unknown" }',
      '      $sCode = if ($dSend -eq "uac_secure_desktop") { "uac_secure_desktop" } elseif ($dSend -eq "desktop_locked") { "desktop_locked" } elseif ($tElev -eq "elevated" -and -not $cElev) { "uipi_access_denied" } else { "send_input_blocked" }',
      '      Throw-StructuredCuError $sCode ("Win32 SendInput " + $kind + " dispatch returned 0.") $fgSend $false',
      '    }',
      '    $countSent += [int]$sent',
      '  }',
      '  $script:totalDispatched += $countSent',
      '  return $countSent',
      '}',
      '$results = New-Object System.Collections.ArrayList',
      '$abortedReason = $null',
      '$abortedMessage = $null',
      '$abortedStruct = $null',
      '$stoppedAtIndex = $null',
      '$completedSteps = 0',
      '$arrActions = @($p.actions)',
      'for ($idx = 0; $idx -lt $arrActions.Length; $idx++) {',
      '  $polCheck = Test-PolicyAllowed',
      '  if (-not $polCheck.allowed) {',
      '    $abortedReason = [string]$polCheck.reason',
      '    $abortedMessage = if ($abortedReason -eq "bridge_paused") { "Bridge paused mid-batch (Kill Switch active)." } elseif ($abortedReason -eq "computer_use_disabled") { "Desktop Computer Use disabled mid-batch by local operator." } else { "Bridge policy unreadable mid-batch (fail-closed)." }',
      '    $stoppedAtIndex = $idx',
      '    break',
      '  }',
      '  $s = $arrActions[$idx]',
      '  $act = [string]$s.action',
      '  try {',
      '    $stepDispatched = 0',
      '    $stepTarget = $null',
      '    $stepCertainty = $null',
      '    if ($act -eq "wait") {',
      '      if ([int]$s.ms -gt 0) { Start-Sleep -Milliseconds ([int]$s.ms) }',
      '    } elseif ($act -eq "type" -or $act -eq "key" -or $act -eq "hotkey") {',
      '      $kbMode = if ($s.deliveryMode) { [string]$s.deliveryMode } else { "foreground" }',
      '      $kbHwndRoot = if ($null -ne $s.hwnd) { [IntPtr][int64]$s.hwnd } else { [IntPtr]::Zero }',
      '      $useBgKb = ($kbMode -eq "background") -or ($kbMode -eq "auto" -and $kbHwndRoot -ne [IntPtr]::Zero -and $act -ne "hotkey" -and ($kbHwndRoot -ne [ACInputWin32]::GetForegroundWindow()))',
      '      if ($useBgKb) {',
      '        $bgKb = Send-BackgroundKeyboard $kbHwndRoot $act ([string]$s.text) $s.vks',
      '        $stepDispatched = [int]$bgKb.dispatched',
      '        $script:totalDispatched += $stepDispatched',
      '        $stepCertainty = "queued_post_message"',
      '      } else {',
      '        $kbEvents = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '        if ($act -eq "type") {',
      '          foreach ($ch in ([string]$s.text).ToCharArray()) {',
      '            $u = [uint16]$ch',
      '            if ($u -eq 13) { continue }',
      '            if ($u -eq 10) { $kbEvents.Add((New-VkInput 0x0D $false)); $kbEvents.Add((New-VkInput 0x0D $true)); continue }',
      '            if ($u -eq 9) { $kbEvents.Add((New-VkInput 0x09 $false)); $kbEvents.Add((New-VkInput 0x09 $true)); continue }',
      '            $kbEvents.Add((New-UniInput $u $false)); $kbEvents.Add((New-UniInput $u $true))',
      '          }',
      '        } else {',
      '          $arrVk = @($s.vks | ForEach-Object { [uint16]$_ })',
      '          for ($ki = 0; $ki -lt $arrVk.Length; $ki++) { $kbEvents.Add((New-VkInput $arrVk[$ki] $false)) }',
      '          for ($ki = $arrVk.Length - 1; $ki -ge 0; $ki--) { $kbEvents.Add((New-VkInput $arrVk[$ki] $true)) }',
      '        }',
      '        $stepDispatched = Send-InputSlice $kbEvents "keyboard"',
      '        $stepCertainty = "send_input"',
      '      }',
      '    } else {',
      '      $tx = $s.x; $ty = $s.y; $tex = $s.endX; $tey = $s.endY',
      '      if ($s.coordSpace -eq "normalized_1000") {',
      '        if ($null -ne $tx -and $null -ne $ty) { $tx = Resolve-Norm1000 ([double]$tx) $vx $vw; $ty = Resolve-Norm1000 ([double]$ty) $vy $vh }',
      '        if ($null -ne $tex -and $null -ne $tey) { $tex = Resolve-Norm1000 ([double]$tex) $vx $vw; $tey = Resolve-Norm1000 ([double]$tey) $vy $vh }',
      '      }',
      '      $uiaHandled = $false',
      '      $uiaNativeHwnd = [IntPtr]::Zero',
      '      if ($null -ne $s.target) {',
      '        if (-not $uiaLoaded) { Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; $uiaLoaded = $true }',
      '        $t = $s.target',
      '        $wantIdx = [int]$t.index',
      '        $tWaitMs = if ($null -ne $t.waitForMs) { [int]$t.waitForMs } else { 0 }',
      '        $tDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $tWaitMs',
      '        $hw = [IntPtr]::Zero',
      '        $pool = $null',
      '        while ($true) {',
      '          $hw = if ($null -ne $t.hwnd) { [IntPtr][int64]$t.hwnd } else { [ACInputWin32]::GetForegroundWindow() }',
      '          if ($null -ne $t.hwnd -and ($hw -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($hw))) { Throw-StructuredCuError "window_not_found" ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or invalid). Call desktop_list_windows to refresh window handles.") ([IntPtr]::Zero) $true }',
      '          if ($hw -ne [IntPtr]::Zero -and [ACInputWin32]::IsWindow($hw)) {',
      '            $root = try { [System.Windows.Automation.AutomationElement]::FromHandle($hw) } catch {',
      '              $tElev = try { [ACInputWin32]::GetWindowElevationState($hw) } catch { "unknown" }',
      '              $uCode = if ($tElev -eq "access_denied") { "uipi_access_denied" } else { "window_unavailable" }',
      '              Throw-StructuredCuError $uCode ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or inaccessible). Call desktop_list_windows to refresh window handles.") $hw $true',
      '            }',
      buildUiaDfsSearchPs(),
      '            if ($null -ne $pool) { break }',
      '          }',
      '          $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
      '          if ($nowMs -ge $tDeadline) { break }',
      '          $polPoll = Test-PolicyAllowed',
      '          if (-not $polPoll.allowed) {',
      '            $polMsg = if ($polPoll.reason -eq "bridge_paused") { "Bridge paused mid-batch (Kill Switch active)." } elseif ($polPoll.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled mid-batch by local operator." } else { "Bridge policy unreadable mid-batch (fail-closed)." }',
      '            Throw-StructuredCuError ([string]$polPoll.reason) $polMsg ([IntPtr]::Zero) $false',
      '          }',
      '          $sleepMs = [Math]::Min(200, [Math]::Max(1, [int]($tDeadline - $nowMs)))',
      '          Start-Sleep -Milliseconds $sleepMs',
      '        }',
      '        if ($hw -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($hw)) { Throw-StructuredCuError "window_not_found" ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or invalid). Call desktop_list_windows to refresh window handles.") ([IntPtr]::Zero) $true }',
      '        if ($null -eq $pool) { Throw-StructuredCuError "uia_target_not_found" ("No matching UIA target element found at index " + $wantIdx + ".") $hw $true }',
      '        if ($tWaitMs -gt 0) {',
      '          $polAfter = Test-PolicyAllowed',
      '          if (-not $polAfter.allowed) {',
      '            $polMsg = if ($polAfter.reason -eq "bridge_paused") { "Bridge paused mid-batch (Kill Switch active)." } elseif ($polAfter.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled mid-batch by local operator." } else { "Bridge policy unreadable mid-batch (fail-closed)." }',
      '            Throw-StructuredCuError ([string]$polAfter.reason) $polMsg ([IntPtr]::Zero) $false',
      '          }',
      '        }',
      buildUiaPickElementPs(),
      '        $tCur = $targetEl.Current',
      '        $tType = try { ($tCur.ControlType.ProgrammaticName -replace "^ControlType\\.", "") } catch { "Unknown" }',
      '        $tNameRaw = if ($tCur.Name) { [string]$tCur.Name } else { "" }',
      '        $tName = if ([bool]$tCur.IsPassword) { "[REDACTED_PASSWORD]" } elseif ($tNameRaw.Length -gt 160) { $tNameRaw.Substring(0, 160) } else { $tNameRaw }',
      '        $tAidRaw = if ($tCur.AutomationId) { [string]$tCur.AutomationId } else { "" }',
      '        $tAid = if ($tAidRaw.Length -gt 80) { $tAidRaw.Substring(0, 80) } else { $tAidRaw }',
      '        $tBr = $tCur.BoundingRectangle',
      '        $tBounds = if (-not $tBr.IsEmpty -and -not [double]::IsInfinity($tBr.X) -and -not [double]::IsInfinity($tBr.Width)) { @{ x = [int]$tBr.X; y = [int]$tBr.Y; width = [int]$tBr.Width; height = [int]$tBr.Height } } else { $null }',
      '        $uiaNativeHwnd = try { if ([int64]$tCur.NativeWindowHandle -gt 0) { [IntPtr][int64]$tCur.NativeWindowHandle } else { [IntPtr]::Zero } } catch { [IntPtr]::Zero }',
      '        $tMethod = "send_input_center"',
      buildUiaActionCascadePs('$act', '$s.text'),
      '        if ($uiaHandled) {',
      '          $stepCertainty = "uia_pattern"',
      '        } else {',
      '          if ($null -eq $tBounds -or $tBounds.width -le 0 -or $tBounds.height -le 0) { Throw-StructuredCuError "uia_target_not_found" "Resolved UIA target has no clickable bounding rectangle." $hw $false }',
      '          $tx = [int][Math]::Round($tBr.X + ($tBr.Width / 2.0))',
      '          $ty = [int][Math]::Round($tBr.Y + ($tBr.Height / 2.0))',
      '        }',
      '        $stepTarget = @{ name = $tName; automationId = $tAid; controlType = $tType; method = $tMethod }',
      '      }',
      '      if (-not $uiaHandled) {',
      '        $mMode = if ($s.deliveryMode) { [string]$s.deliveryMode } else { "auto" }',
      '        $mEffHwnd = if ($null -ne $s.hwnd) { [IntPtr][int64]$s.hwnd } elseif ($null -ne $s.target -and $null -ne $s.target.hwnd) { [IntPtr][int64]$s.target.hwnd } else { [IntPtr]::Zero }',
      '        $useBgMouse = ($mMode -eq "background") -or ($mMode -eq "auto" -and $act -ne "drag" -and $mEffHwnd -ne [IntPtr]::Zero -and ($mEffHwnd -ne [ACInputWin32]::GetForegroundWindow()))',
      '        if ($useBgMouse) {',
      '          $bgM = Send-BackgroundMouse $mEffHwnd $act $tx $ty ([int]$s.delta) ([string]$s.scrollAxis) ([int]$s.holdMs) $uiaNativeHwnd',
      '          $stepDispatched = [int]$bgM.dispatched',
      '          $script:totalDispatched += $stepDispatched',
      '          $stepCertainty = "queued_post_message"',
      '          if ($null -ne $stepTarget) {',
      '            $stepTarget.method = if ($stepTarget.method -eq "uia_scroll_item_send_input") { "uia_scroll_item_post_message" } else { "post_message_center" }',
      '          }',
      '        } else {',
      '          $mEvents = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '          $dragSteps = [int]$s.steps; $holdMs = [int]$s.holdMs',
      '          if ($act -eq "drag") {',
      '            $mEvents.Add((New-MouseMove ([int]$tx) ([int]$ty)))',
      '            $mEvents.Add((New-MouseBtn 0x0002))',
      '            if ($holdMs -gt 0) {',
      '              $stepDispatched += Send-InputSlice $mEvents "mouse"',
      '              for ($ds = 1; $ds -le $dragSteps; $ds++) {',
      '                Start-Sleep -Milliseconds $holdMs',
      '                $frac = $ds / [double]$dragSteps',
      '                $ix = [int][Math]::Round([int]$tx + ([int]$tex - [int]$tx) * $frac)',
      '                $iy = [int][Math]::Round([int]$ty + ([int]$tey - [int]$ty) * $frac)',
      '                $stepBatch = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '                $stepBatch.Add((New-MouseMove $ix $iy))',
      '                $stepDispatched += Send-InputSlice $stepBatch "mouse"',
      '              }',
      '              Start-Sleep -Milliseconds $holdMs',
      '              $upBatch = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '              $upBatch.Add((New-MouseBtn 0x0004))',
      '              $stepDispatched += Send-InputSlice $upBatch "mouse"',
      '            } else {',
      '              for ($ds = 1; $ds -le $dragSteps; $ds++) {',
      '                $frac = $ds / [double]$dragSteps',
      '                $ix = [int][Math]::Round([int]$tx + ([int]$tex - [int]$tx) * $frac)',
      '                $iy = [int][Math]::Round([int]$ty + ([int]$tey - [int]$ty) * $frac)',
      '                $mEvents.Add((New-MouseMove $ix $iy))',
      '              }',
      '              $mEvents.Add((New-MouseBtn 0x0004))',
      '              $stepDispatched += Send-InputSlice $mEvents "mouse"',
      '            }',
      '          } else {',
      '            if ($null -ne $tx -and $null -ne $ty) { $mEvents.Add((New-MouseMove ([int]$tx) ([int]$ty))) }',
      '            if ($holdMs -gt 0 -and ($act -eq "click" -or $act -eq "right_click" -or $act -eq "middle_click")) {',
      '              $downFlag = switch ($act) { "click" { 0x0002 } "right_click" { 0x0008 } "middle_click" { 0x0020 } }',
      '              $upFlag = switch ($act) { "click" { 0x0004 } "right_click" { 0x0010 } "middle_click" { 0x0040 } }',
      '              $mEvents.Add((New-MouseBtn ([uint32]$downFlag)))',
      '              $stepDispatched += Send-InputSlice $mEvents "mouse"',
      '              Start-Sleep -Milliseconds $holdMs',
      '              $upBatch = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '              $upBatch.Add((New-MouseBtn ([uint32]$upFlag)))',
      '              $stepDispatched += Send-InputSlice $upBatch "mouse"',
      '            } else {',
      '              $wheelFlag = if ($s.scrollAxis -eq "horizontal") { [uint32]0x1000 } else { [uint32]0x0800 }',
      '              switch ($act) {',
      '                "move" { }',
      '                "click" { $mEvents.Add((New-MouseBtn 0x0002)); $mEvents.Add((New-MouseBtn 0x0004)) }',
      '                "double_click" { $mEvents.Add((New-MouseBtn 0x0002)); $mEvents.Add((New-MouseBtn 0x0004)); $mEvents.Add((New-MouseBtn 0x0002)); $mEvents.Add((New-MouseBtn 0x0004)) }',
      '                "right_click" { $mEvents.Add((New-MouseBtn 0x0008)); $mEvents.Add((New-MouseBtn 0x0010)) }',
      '                "middle_click" { $mEvents.Add((New-MouseBtn 0x0020)); $mEvents.Add((New-MouseBtn 0x0040)) }',
      '                "scroll" { $mEvents.Add((New-MouseBtn $wheelFlag ([int]$s.delta))) }',
      '              }',
      '              $stepDispatched += Send-InputSlice $mEvents "mouse"',
      '            }',
      '          }',
      '          $stepCertainty = "send_input"',
      '        }',
      '      }',
      '    }',
      '    $stepOut = @{ index = $idx; action = $act; ok = $true; dispatchedEvents = $stepDispatched }',
      '    if ($null -ne $stepCertainty) { $stepOut.deliveryCertainty = $stepCertainty }',
      '    if ($null -ne $stepTarget) { $stepOut.resolvedTarget = $stepTarget }',
      '    [void]$results.Add($stepOut)',
      '    $completedSteps++',
      '  } catch {',
      '    $acStepErr = $null',
      '    try { $acStepErr = $_.Exception.Data["acStructuredError"] } catch {}',
      '    $abortedReason = if ($null -ne $acStepErr -and ($acStepErr.errorCode -eq "bridge_paused" -or $acStepErr.errorCode -eq "computer_use_disabled" -or $acStepErr.errorCode -eq "policy_unreadable")) { [string]$acStepErr.errorCode } else { "step_error" }',
      '    $abortedMessage = [string]$_.Exception.Message',
      '    $abortedStruct = $acStepErr',
      '    $stoppedAtIndex = $idx',
      '    $errStep = @{ index = $idx; action = $act; ok = $false; error = $abortedMessage }',
      '    if ($null -ne $acStepErr) {',
      '      $errStep.errorCode = $acStepErr.errorCode',
      '      if ($null -ne $acStepErr.blocker) { $errStep.blocker = $acStepErr.blocker }',
      '      if ($null -ne $acStepErr.availableWindows) { $errStep.availableWindows = $acStepErr.availableWindows }',
      '    }',
      '    [void]$results.Add($errStep)',
      '    break',
      '  }',
      '}',
      '$stateVerification = $null',
      'if ($p.verifyState) {',
      '  Start-Sleep -Milliseconds 50',
      '  $afterSnap = Get-ForegroundSnapshot',
      '  $stateVerification = @{ before = $beforeSnap; after = $afterSnap; foregroundChanged = ($beforeSnap.hwnd -ne $afterSnap.hwnd) }',
      '}',
      '$pt = New-Object ACInputWin32+POINT; [void][ACInputWin32]::GetCursorPos([ref]$pt)',
      '$res = @{ ok = ($null -eq $abortedReason); action = "batch"; requestedSteps = $arrActions.Length; completedSteps = $completedSteps; dispatchedEvents = $totalDispatched; cursor = @{ x = $pt.X; y = $pt.Y }; results = @($results) }',
      'if ($null -ne $abortedReason) { $res.abortedReason = $abortedReason; $res.error = $abortedMessage; $res.stoppedAtIndex = $stoppedAtIndex }',
      'if ($null -ne $abortedStruct) {',
      '  $res.errorCode = $abortedStruct.errorCode',
      '  if ($null -ne $abortedStruct.blocker) { $res.blocker = $abortedStruct.blocker }',
      '  if ($null -ne $abortedStruct.availableWindows) { $res.availableWindows = $abortedStruct.availableWindows }',
      '}',
      'if ($null -ne $stateVerification) { $res.stateVerification = $stateVerification }',
      'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 8))',
    ].join('\n');

    const timeoutMs = Math.min(60000, Math.max(20000, 15000 + totalSleepMs + actions.length * 2000));
    const res = await callCuStructured(() => runStaPowerShellJson(CU_INPUT_CSHARP, ps, {
      actions,
      verifyState,
      policyFilePath: resolvedPolicyFilePath || '',
    }, timeoutMs));
    if (res?.__mcpError === true) return res;
    if (res && res.ok === false) {
      return {
        __mcpError: true,
        error: String(res.error || res.abortedReason || 'batch_aborted'),
        structuredContent: res,
      };
    }
    return maybeAttachScreenshot(res, { includeScreenshot, hwnd: lastKnownHwnd });
  }

  async function desktopMouseTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    const action = args.action;
    if (action === 'batch') {
      return desktopMouseBatchTool(args);
    }
    if (args.actions !== undefined) {
      throw new Error('actions is only supported when action is "batch".');
    }
    if (!['move', 'click', 'double_click', 'right_click', 'middle_click', 'drag', 'scroll', 'set_value'].includes(action)) {
      throw new Error('Invalid mouse action.');
    }
    const topHwnd = validateOptionalHwnd(args.hwnd, 'hwnd');
    const deliveryMode = validateDeliveryModeOption(args.deliveryMode, 'deliveryMode') ?? 'auto';
    if (args.includeScreenshot !== undefined && typeof args.includeScreenshot !== 'boolean') {
      throw new Error('includeScreenshot must be a boolean.');
    }
    const includeScreenshot = args.includeScreenshot === true;
    if (action === 'set_value') {
      if (args.target === undefined) {
        throw new Error('set_value requires a target selector.');
      }
      if (typeof args.text !== 'string' || args.text.length > 4096) {
        throw new Error('set_value requires text (0..4096 characters).');
      }
    } else if (args.text !== undefined) {
      throw new Error('text is only supported when action is "set_value" or inside action="batch".');
    }
    const steps = args.steps ?? 1;
    if (!Number.isInteger(steps) || steps < 1 || steps > 40) {
      throw new Error('steps must be an integer between 1 and 40.');
    }
    const holdMs = args.holdMs ?? 0;
    if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > 1000) {
      throw new Error('holdMs must be an integer between 0 and 1000.');
    }
    const scrollAxis = args.scrollAxis ?? 'vertical';
    if (!['vertical', 'horizontal'].includes(scrollAxis)) {
      throw new Error('scrollAxis must be "vertical" or "horizontal".');
    }
    const delta = args.delta ?? -360;
    if (!Number.isInteger(delta) || delta < -2400 || delta > 2400) {
      throw new Error('delta must be an integer between -2400 and 2400.');
    }
    if (args.verifyState !== undefined && typeof args.verifyState !== 'boolean') {
      throw new Error('verifyState must be a boolean.');
    }
    const verifyState = args.verifyState === true;

    let psTarget = null;
    let effectiveHwnd = topHwnd;
    let psCoordSpace = 'virtual_px';
    let psX = null;
    let psY = null;
    let psEndX = null;
    let psEndY = null;
    if (args.target !== undefined) {
      if (!['move', 'click', 'double_click', 'right_click', 'middle_click', 'set_value'].includes(action)) {
        throw new Error('target selector is only supported for move, click, double_click, right_click, middle_click, and set_value.');
      }
      if (args.x !== undefined || args.y !== undefined || args.endX !== undefined || args.endY !== undefined) {
        throw new Error('Cannot combine target selector with explicit x/y coordinates.');
      }
      if (args.coordSpace !== undefined || args.screenshotBounds !== undefined) {
        throw new Error('Cannot combine target selector with coordSpace or screenshotBounds.');
      }
      const validatedTarget = validateDesktopTargetSelector(args.target, { preserveTriStateInvoke: true });
      const resolvedT = resolveMouseTargetForPs(validatedTarget, { topHwnd, deliveryMode, action });
      if (!resolvedT.ok) return resolvedT.error;
      psTarget = resolvedT.psTarget;
      effectiveHwnd = resolvedT.effHwnd;
    } else if ((args.coordSpace ?? 'virtual_px') === 'normalized_1000' && args.screenshotBounds === undefined) {
      resolveDesktopMouseCoordinates(args, { x: 0, y: 0, width: 1000, height: 1000 });
      psCoordSpace = 'normalized_1000';
      psX = args.x ?? null;
      psY = args.y ?? null;
      psEndX = args.endX ?? null;
      psEndY = args.endY ?? null;
    } else {
      const resolved = resolveDesktopMouseCoordinates(args);
      psX = resolved.x;
      psY = resolved.y;
      psEndX = resolved.endX;
      psEndY = resolved.endY;
    }

    if (deliveryMode === 'background') {
      if (action === 'drag') {
        return makeStructuredCuError(
          'background_delivery_unsupported',
          'drag is not supported in background deliveryMode.',
        );
      }
      if (effectiveHwnd === null) {
        return makeStructuredCuError(
          'background_delivery_unsupported',
          'Background mouse delivery requires a target hwnd (via top-level hwnd, target.hwnd, or target.elementToken).',
        );
      }
    }

    const ps = [
      '[ACInputWin32]::EnablePerMonitorDpiV2() | Out-Null',
      buildForegroundSnapshotPs('ACInputWin32'),
      buildTestPolicyAllowedPs(),
      buildCuDiagnosticsPs('ACInputWin32'),
      buildBgPostMsgHelperPs(),
      buildBgMousePostPs(),
      '$beforeSnap = if ($p.verifyState) { Get-ForegroundSnapshot } else { $null }',
      '$vx = [ACInputWin32]::GetSystemMetrics(76); $vy = [ACInputWin32]::GetSystemMetrics(77)',
      '$vw = [ACInputWin32]::GetSystemMetrics(78); $vh = [ACInputWin32]::GetSystemMetrics(79)',
      'if ($vw -le 1 -or $vh -le 1) {',
      '  Add-Type -AssemblyName System.Windows.Forms',
      '  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen',
      '  $vx = $b.X; $vy = $b.Y; $vw = $b.Width; $vh = $b.Height',
      '}',
      'function Resolve-Norm1000([double]$val, [int]$origin, [int]$extent) {',
      '  $mapped = [int][Math]::Round($origin + ($val / 1000.0) * $extent)',
      '  $maxCoord = $origin + [Math]::Max(1, $extent) - 1',
      '  return [Math]::Max($origin, [Math]::Min($maxCoord, $mapped))',
      '}',
      '$tx = $p.x; $ty = $p.y; $tex = $p.endX; $tey = $p.endY',
      'if ($p.coordSpace -eq "normalized_1000") {',
      '  if ($null -ne $tx -and $null -ne $ty) {',
      '    $tx = Resolve-Norm1000 ([double]$tx) $vx $vw',
      '    $ty = Resolve-Norm1000 ([double]$ty) $vy $vh',
      '  }',
      '  if ($null -ne $tex -and $null -ne $tey) {',
      '    $tex = Resolve-Norm1000 ([double]$tex) $vx $vw',
      '    $tey = Resolve-Norm1000 ([double]$tey) $vy $vh',
      '  }',
      '}',
      'function New-MouseMove([int]$px, [int]$py) {',
      '  $nx = [Math]::Max(0, [Math]::Min(65535, [int][Math]::Round((($px - $vx) * 65535.0) / [Math]::Max(1, $vw - 1))))',
      '  $ny = [Math]::Max(0, [Math]::Min(65535, [int][Math]::Round((($py - $vy) * 65535.0) / [Math]::Max(1, $vh - 1))))',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 0',
      '  $inp.u.mi.dx = $nx; $inp.u.mi.dy = $ny; $inp.u.mi.dwFlags = 0x0001 -bor 0x8000 -bor 0x4000',
      '  return $inp',
      '}',
      'function New-MouseBtn([uint32]$flags, [int]$data = 0) {',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 0',
      '  $inp.u.mi.dwFlags = $flags; $inp.u.mi.mouseData = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$data), 0)',
      '  return $inp',
      '}',
      '$cbInput = [System.Runtime.InteropServices.Marshal]::SizeOf([type][ACInputWin32+INPUT])',
      '$totalSent = 0',
      'function Send-MouseBatch($batch) {',
      '  if ($null -eq $batch -or $batch.Count -eq 0) { return }',
      '  $arr = $batch.ToArray()',
      '  $sent = [ACInputWin32]::SendInput([uint32]$arr.Length, $arr, $cbInput)',
      '  if ($sent -eq 0) {',
      '    $fgSend = [ACInputWin32]::GetForegroundWindow()',
      '    $dSend = try { [ACInputWin32]::GetInputDesktopState() } catch { "unknown" }',
      '    $cElev = try { [bool][ACInputWin32]::IsCurrentProcessElevated() } catch { $false }',
      '    $tElev = if ($fgSend -ne [IntPtr]::Zero) { try { [ACInputWin32]::GetWindowElevationState($fgSend) } catch { "unknown" } } else { "unknown" }',
      '    $sCode = if ($dSend -eq "uac_secure_desktop") { "uac_secure_desktop" } elseif ($dSend -eq "desktop_locked") { "desktop_locked" } elseif ($tElev -eq "elevated" -and -not $cElev) { "uipi_access_denied" } else { "send_input_blocked" }',
      '    Throw-StructuredCuError $sCode "Win32 SendInput mouse dispatch returned 0." $fgSend $false',
      '  }',
      '  $script:totalSent += [int]$sent',
      '}',
      '$resolvedTarget = $null',
      '$uiaHandled = $false',
      '$uiaNativeHwnd = [IntPtr]::Zero',
      '$deliveryCertainty = "send_input"',
      '$targetHwndUsed = $null',
      'if ($null -ne $p.target) {',
      '  Add-Type -AssemblyName UIAutomationClient',
      '  Add-Type -AssemblyName UIAutomationTypes',
      '  $t = $p.target',
      '  $wantIdx = [int]$t.index',
      '  $tWaitMs = if ($null -ne $t.waitForMs) { [int]$t.waitForMs } else { 0 }',
      '  $tDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $tWaitMs',
      '  $hw = [IntPtr]::Zero',
      '  $pool = $null',
      '  while ($true) {',
      '    $hw = if ($null -ne $t.hwnd) { [IntPtr][int64]$t.hwnd } else { [ACInputWin32]::GetForegroundWindow() }',
      '    if ($null -ne $t.hwnd -and ($hw -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($hw))) { Throw-StructuredCuError "window_not_found" ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or invalid). Call desktop_list_windows to refresh window handles.") ([IntPtr]::Zero) $true }',
      '    if ($hw -ne [IntPtr]::Zero -and [ACInputWin32]::IsWindow($hw)) {',
      '      $root = try { [System.Windows.Automation.AutomationElement]::FromHandle($hw) } catch {',
      '        $tElev = try { [ACInputWin32]::GetWindowElevationState($hw) } catch { "unknown" }',
      '        $uCode = if ($tElev -eq "access_denied") { "uipi_access_denied" } else { "window_unavailable" }',
      '        Throw-StructuredCuError $uCode ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or inaccessible). Call desktop_list_windows to refresh window handles.") $hw $true',
      '      }',
      buildUiaDfsSearchPs(),
      '      if ($null -ne $pool) { break }',
      '    }',
      '    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
      '    if ($nowMs -ge $tDeadline) { break }',
      '    $polPoll = Test-PolicyAllowed',
      '    if (-not $polPoll.allowed) {',
      '      $polMsg = if ($polPoll.reason -eq "bridge_paused") { "Bridge paused while waiting for UIA target (Kill Switch active)." } elseif ($polPoll.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled while waiting for UIA target." } else { "Bridge policy unreadable while waiting for UIA target (fail-closed)." }',
      '      Throw-StructuredCuError ([string]$polPoll.reason) $polMsg ([IntPtr]::Zero) $false',
      '    }',
      '    $sleepMs = [Math]::Min(200, [Math]::Max(1, [int]($tDeadline - $nowMs)))',
      '    Start-Sleep -Milliseconds $sleepMs',
      '  }',
      '  if ($hw -eq [IntPtr]::Zero -or -not [ACInputWin32]::IsWindow($hw)) { Throw-StructuredCuError "window_not_found" ("Target window is unavailable for UI Automation (hwnd=" + $hw.ToInt64() + " closed or invalid). Call desktop_list_windows to refresh window handles.") ([IntPtr]::Zero) $true }',
      '  if ($null -eq $pool) { Throw-StructuredCuError "uia_target_not_found" ("No matching UIA target element found at index " + $wantIdx + ".") $hw $true }',
      '  if ($tWaitMs -gt 0) {',
      '    $polAfter = Test-PolicyAllowed',
      '    if (-not $polAfter.allowed) {',
      '      $polMsg = if ($polAfter.reason -eq "bridge_paused") { "Bridge paused while waiting for UIA target (Kill Switch active)." } elseif ($polAfter.reason -eq "computer_use_disabled") { "Desktop Computer Use disabled while waiting for UIA target." } else { "Bridge policy unreadable while waiting for UIA target (fail-closed)." }',
      '      Throw-StructuredCuError ([string]$polAfter.reason) $polMsg ([IntPtr]::Zero) $false',
      '    }',
      '  }',
      buildUiaPickElementPs(),
      '  $tCur = $targetEl.Current',
      '  $tType = try { ($tCur.ControlType.ProgrammaticName -replace "^ControlType\\.", "") } catch { "Unknown" }',
      '  $tNameRaw = if ($tCur.Name) { [string]$tCur.Name } else { "" }',
      '  $tName = if ([bool]$tCur.IsPassword) { "[REDACTED_PASSWORD]" } elseif ($tNameRaw.Length -gt 160) { $tNameRaw.Substring(0, 160) } else { $tNameRaw }',
      '  $tAidRaw = if ($tCur.AutomationId) { [string]$tCur.AutomationId } else { "" }',
      '  $tAid = if ($tAidRaw.Length -gt 80) { $tAidRaw.Substring(0, 80) } else { $tAidRaw }',
      '  $tBr = $tCur.BoundingRectangle',
      '  $tBounds = if (-not $tBr.IsEmpty -and -not [double]::IsInfinity($tBr.X) -and -not [double]::IsInfinity($tBr.Width)) { @{ x = [int]$tBr.X; y = [int]$tBr.Y; width = [int]$tBr.Width; height = [int]$tBr.Height } } else { $null }',
      '  $uiaNativeHwnd = try { if ([int64]$tCur.NativeWindowHandle -gt 0) { [IntPtr][int64]$tCur.NativeWindowHandle } else { [IntPtr]::Zero } } catch { [IntPtr]::Zero }',
      '  $tMethod = "send_input_center"',
      buildUiaActionCascadePs('$p.action', '$p.text'),
      '  if ($uiaHandled) {',
      '    $deliveryCertainty = "uia_pattern"',
      '  } else {',
      '    if ($null -eq $tBounds -or $tBounds.width -le 0 -or $tBounds.height -le 0) { Throw-StructuredCuError "uia_target_not_found" "Resolved UIA target has no clickable bounding rectangle." $hw $false }',
      '    $tx = [int][Math]::Round($tBr.X + ($tBr.Width / 2.0))',
      '    $ty = [int][Math]::Round($tBr.Y + ($tBr.Height / 2.0))',
      '  }',
      '  $resolvedTarget = @{ name = $tName; automationId = $tAid; controlType = $tType; bounds = $tBounds; method = $tMethod }',
      '}',
      'if (-not $uiaHandled) {',
      '  $effHwnd = if ($null -ne $p.hwnd) { [IntPtr][int64]$p.hwnd } elseif ($null -ne $p.target -and $null -ne $p.target.hwnd) { [IntPtr][int64]$p.target.hwnd } else { [IntPtr]::Zero }',
      '  $useBgMouse = ($p.deliveryMode -eq "background") -or ($p.deliveryMode -eq "auto" -and $p.action -ne "drag" -and $effHwnd -ne [IntPtr]::Zero -and ($effHwnd -ne [ACInputWin32]::GetForegroundWindow()))',
      '  if ($useBgMouse) {',
      '    $bgRes = Send-BackgroundMouse $effHwnd ([string]$p.action) $tx $ty ([int]$p.delta) ([string]$p.scrollAxis) ([int]$p.holdMs) $uiaNativeHwnd',
      '    $totalSent += [int]$bgRes.dispatched',
      '    $deliveryCertainty = "queued_post_message"',
      '    $targetHwndUsed = $bgRes.targetHwnd',
      '    if ($null -ne $resolvedTarget) {',
      '      $resolvedTarget.method = if ($resolvedTarget.method -eq "uia_scroll_item_send_input") { "uia_scroll_item_post_message" } else { "post_message_center" }',
      '    }',
      '  } else {',
      '    $events = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '    $steps = [int]$p.steps; $holdMs = [int]$p.holdMs',
      '    if ($p.action -eq "drag") {',
      '      $events.Add((New-MouseMove ([int]$tx) ([int]$ty)))',
      '      $events.Add((New-MouseBtn 0x0002))',
      '      if ($holdMs -gt 0) {',
      '        Send-MouseBatch $events',
      '        for ($s = 1; $s -le $steps; $s++) {',
      '          Start-Sleep -Milliseconds $holdMs',
      '          $frac = $s / [double]$steps',
      '          $ix = [int][Math]::Round([int]$tx + ([int]$tex - [int]$tx) * $frac)',
      '          $iy = [int][Math]::Round([int]$ty + ([int]$tey - [int]$ty) * $frac)',
      '          $stepBatch = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '          $stepBatch.Add((New-MouseMove $ix $iy))',
      '          Send-MouseBatch $stepBatch',
      '        }',
      '        Start-Sleep -Milliseconds $holdMs',
      '        $upBatch = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '        $upBatch.Add((New-MouseBtn 0x0004))',
      '        Send-MouseBatch $upBatch',
      '      } else {',
      '        for ($s = 1; $s -le $steps; $s++) {',
      '          $frac = $s / [double]$steps',
      '          $ix = [int][Math]::Round([int]$tx + ([int]$tex - [int]$tx) * $frac)',
      '          $iy = [int][Math]::Round([int]$ty + ([int]$tey - [int]$ty) * $frac)',
      '          $events.Add((New-MouseMove $ix $iy))',
      '        }',
      '        $events.Add((New-MouseBtn 0x0004))',
      '        Send-MouseBatch $events',
      '      }',
      '    } else {',
      '      if ($null -ne $tx -and $null -ne $ty) { $events.Add((New-MouseMove ([int]$tx) ([int]$ty))) }',
      '      if ($holdMs -gt 0 -and ($p.action -eq "click" -or $p.action -eq "right_click" -or $p.action -eq "middle_click")) {',
      '        $downFlag = switch ($p.action) { "click" { 0x0002 } "right_click" { 0x0008 } "middle_click" { 0x0020 } }',
      '        $upFlag = switch ($p.action) { "click" { 0x0004 } "right_click" { 0x0010 } "middle_click" { 0x0040 } }',
      '        $events.Add((New-MouseBtn ([uint32]$downFlag)))',
      '        Send-MouseBatch $events',
      '        Start-Sleep -Milliseconds $holdMs',
      '        $upBatch = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '        $upBatch.Add((New-MouseBtn ([uint32]$upFlag)))',
      '        Send-MouseBatch $upBatch',
      '      } else {',
      '        $wheelFlag = if ($p.scrollAxis -eq "horizontal") { [uint32]0x1000 } else { [uint32]0x0800 }',
      '        switch ($p.action) {',
      '          "move" { }',
      '          "click" { $events.Add((New-MouseBtn 0x0002)); $events.Add((New-MouseBtn 0x0004)) }',
      '          "double_click" { $events.Add((New-MouseBtn 0x0002)); $events.Add((New-MouseBtn 0x0004)); $events.Add((New-MouseBtn 0x0002)); $events.Add((New-MouseBtn 0x0004)) }',
      '          "right_click" { $events.Add((New-MouseBtn 0x0008)); $events.Add((New-MouseBtn 0x0010)) }',
      '          "middle_click" { $events.Add((New-MouseBtn 0x0020)); $events.Add((New-MouseBtn 0x0040)) }',
      '          "scroll" { $events.Add((New-MouseBtn $wheelFlag ([int]$p.delta))) }',
      '        }',
      '        Send-MouseBatch $events',
      '      }',
      '    }',
      '    $deliveryCertainty = "send_input"',
      '  }',
      '}',
      '$stateVerification = $null',
      'if ($p.verifyState) {',
      '  Start-Sleep -Milliseconds 50',
      '  $afterSnap = Get-ForegroundSnapshot',
      '  $stateVerification = @{ before = $beforeSnap; after = $afterSnap; foregroundChanged = ($beforeSnap.hwnd -ne $afterSnap.hwnd) }',
      '}',
      '$pt = New-Object ACInputWin32+POINT; [void][ACInputWin32]::GetCursorPos([ref]$pt)',
      '$res = @{ ok = $true; action = $p.action; dispatchedEvents = $totalSent; deliveryCertainty = $deliveryCertainty; cursor = @{ x = $pt.X; y = $pt.Y } }',
      'if ($null -ne $targetHwndUsed) { $res.targetHwnd = $targetHwndUsed }',
      'if ($null -ne $resolvedTarget) { $res.resolvedTarget = $resolvedTarget }',
      'if ($null -ne $stateVerification) { $res.stateVerification = $stateVerification }',
      'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 6))',
    ].join('\n');

    const targetWaitMs = psTarget?.waitForMs ?? 0;
    const timeoutMs = Math.max(15000, 15000 + targetWaitMs + (action === 'drag' ? (steps + 1) * holdMs : holdMs));
    const res = await callCuStructured(() => runStaPowerShellJson(CU_INPUT_CSHARP, ps, {
      action,
      hwnd: effectiveHwnd,
      deliveryMode,
      coordSpace: psCoordSpace,
      x: psX,
      y: psY,
      endX: psEndX,
      endY: psEndY,
      delta,
      steps,
      holdMs,
      scrollAxis,
      target: psTarget,
      text: action === 'set_value' ? args.text : null,
      verifyState,
      policyFilePath: resolvedPolicyFilePath || '',
    }, timeoutMs));
    if (res?.__mcpError === true) return res;
    return maybeAttachScreenshot(res, { includeScreenshot, hwnd: effectiveHwnd });
  }

  async function desktopKeyboardTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    const action = args.action;
    if (!['type', 'hotkey', 'key'].includes(action)) throw new Error('Invalid keyboard action.');
    const hwnd = validateOptionalHwnd(args.hwnd, 'hwnd');
    const rawDeliveryMode = validateDeliveryModeOption(args.deliveryMode, 'deliveryMode');
    const deliveryMode = rawDeliveryMode ?? (hwnd !== null ? 'auto' : 'foreground');
    if (args.verifyState !== undefined && typeof args.verifyState !== 'boolean') {
      throw new Error('verifyState must be a boolean.');
    }
    if (args.includeScreenshot !== undefined && typeof args.includeScreenshot !== 'boolean') {
      throw new Error('includeScreenshot must be a boolean.');
    }
    const verifyState = args.verifyState === true;
    const includeScreenshot = args.includeScreenshot === true;

    let text = '';
    let vks = [];
    if (action === 'type') {
      if (typeof args.text !== 'string' || !args.text.length || args.text.length > 8192) {
        throw new Error('type requires text (1..8192 characters).');
      }
      text = args.text;
    } else if (action === 'key') {
      vks = [resolveVirtualKey(args.key)];
    } else {
      if (!Array.isArray(args.keys) || args.keys.length < 1 || args.keys.length > 6) {
        throw new Error('hotkey requires a non-empty keys array (1..6 keys).');
      }
      vks = args.keys.map(resolveVirtualKey);
    }

    if (deliveryMode === 'background') {
      if (hwnd === null) {
        return makeStructuredCuError(
          'background_delivery_unsupported',
          'desktop_keyboard background delivery requires an explicit hwnd.',
        );
      }
      if (action === 'hotkey') {
        return makeStructuredCuError(
          'background_delivery_unsupported',
          'desktop_keyboard hotkey is not supported in background deliveryMode because PostMessageW cannot update modifier key state (GetKeyState/GetAsyncKeyState).',
        );
      }
    }

    const ps = [
      '[ACInputWin32]::EnablePerMonitorDpiV2() | Out-Null',
      buildForegroundSnapshotPs('ACInputWin32'),
      buildCuDiagnosticsPs('ACInputWin32'),
      buildBgPostMsgHelperPs(),
      buildBgKeyboardPostPs(),
      '$beforeSnap = if ($p.verifyState) { Get-ForegroundSnapshot } else { $null }',
      'function New-VkInput([uint16]$vk, [bool]$up) {',
      '  $ext = @([uint16]0x21,[uint16]0x22,[uint16]0x23,[uint16]0x24,[uint16]0x25,[uint16]0x26,[uint16]0x27,[uint16]0x28,[uint16]0x2C,[uint16]0x2D,[uint16]0x2E,[uint16]0x5B,[uint16]0x5C,[uint16]0x5D,[uint16]0xA3,[uint16]0xA5)',
      '  $flags = [uint32]0',
      '  if ($ext -contains $vk) { $flags = $flags -bor 0x0001 }',
      '  if ($up) { $flags = $flags -bor 0x0002 }',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 1',
      '  $inp.u.ki.wVk = $vk; $inp.u.ki.wScan = 0; $inp.u.ki.dwFlags = $flags',
      '  return $inp',
      '}',
      'function New-UniInput([uint16]$ch, [bool]$up) {',
      '  $inp = New-Object ACInputWin32+INPUT; $inp.type = 1',
      '  $inp.u.ki.wVk = 0; $inp.u.ki.wScan = $ch; $inp.u.ki.dwFlags = if ($up) { 0x0004 -bor 0x0002 } else { 0x0004 }',
      '  return $inp',
      '}',
      '$bgRootHwnd = if ($null -ne $p.hwnd) { [IntPtr][int64]$p.hwnd } else { [IntPtr]::Zero }',
      '$useBgKb = ($p.deliveryMode -eq "background") -or ($p.deliveryMode -eq "auto" -and $bgRootHwnd -ne [IntPtr]::Zero -and $p.action -ne "hotkey" -and ($bgRootHwnd -ne [ACInputWin32]::GetForegroundWindow()))',
      '$totalSent = 0',
      '$deliveryCertainty = "send_input"',
      '$targetHwndUsed = $null',
      'if ($useBgKb) {',
      '  $bgKb = Send-BackgroundKeyboard $bgRootHwnd ([string]$p.action) ([string]$p.text) $p.vks',
      '  $totalSent = [int]$bgKb.dispatched',
      '  $deliveryCertainty = "queued_post_message"',
      '  $targetHwndUsed = $bgKb.targetHwnd',
      '} else {',
      '  $events = New-Object "System.Collections.Generic.List[ACInputWin32+INPUT]"',
      '  if ($p.action -eq "type") {',
      '    foreach ($ch in $p.text.ToCharArray()) {',
      '      $u = [uint16]$ch',
      '      if ($u -eq 13) { continue }',
      '      if ($u -eq 10) { $events.Add((New-VkInput 0x0D $false)); $events.Add((New-VkInput 0x0D $true)); continue }',
      '      if ($u -eq 9) { $events.Add((New-VkInput 0x09 $false)); $events.Add((New-VkInput 0x09 $true)); continue }',
      '      $events.Add((New-UniInput $u $false)); $events.Add((New-UniInput $u $true))',
      '    }',
      '  } else {',
      '    $arrVk = @($p.vks | ForEach-Object { [uint16]$_ })',
      '    for ($i = 0; $i -lt $arrVk.Length; $i++) { $events.Add((New-VkInput $arrVk[$i] $false)) }',
      '    for ($i = $arrVk.Length - 1; $i -ge 0; $i--) { $events.Add((New-VkInput $arrVk[$i] $true)) }',
      '  }',
      '  $cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][ACInputWin32+INPUT])',
      '  $all = $events.ToArray()',
      '  for ($off = 0; $off -lt $all.Length; $off += 256) {',
      '    $cnt = [Math]::Min(256, $all.Length - $off)',
      '    $slice = New-Object "ACInputWin32+INPUT[]" $cnt',
      '    [Array]::Copy($all, $off, $slice, 0, $cnt)',
      '    $sent = [ACInputWin32]::SendInput([uint32]$cnt, $slice, $cb)',
      '    if ($sent -eq 0) {',
      '      $fgSend = [ACInputWin32]::GetForegroundWindow()',
      '      $dSend = try { [ACInputWin32]::GetInputDesktopState() } catch { "unknown" }',
      '      $cElev = try { [bool][ACInputWin32]::IsCurrentProcessElevated() } catch { $false }',
      '      $tElev = if ($fgSend -ne [IntPtr]::Zero) { try { [ACInputWin32]::GetWindowElevationState($fgSend) } catch { "unknown" } } else { "unknown" }',
      '      $sCode = if ($dSend -eq "uac_secure_desktop") { "uac_secure_desktop" } elseif ($dSend -eq "desktop_locked") { "desktop_locked" } elseif ($tElev -eq "elevated" -and -not $cElev) { "uipi_access_denied" } else { "send_input_blocked" }',
      '      Throw-StructuredCuError $sCode "Win32 SendInput keyboard dispatch returned 0." $fgSend $false',
      '    }',
      '    $totalSent += [int]$sent',
      '  }',
      '}',
      '$res = @{ ok = $true; action = $p.action; dispatchedEvents = $totalSent; deliveryCertainty = $deliveryCertainty }',
      'if ($null -ne $targetHwndUsed) { $res.targetHwnd = $targetHwndUsed }',
      'if ($p.verifyState) {',
      '  Start-Sleep -Milliseconds 50',
      '  $afterSnap = Get-ForegroundSnapshot',
      '  $res.stateVerification = @{ before = $beforeSnap; after = $afterSnap; foregroundChanged = ($beforeSnap.hwnd -ne $afterSnap.hwnd) }',
      '}',
      'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 6))',
    ].join('\n');

    const res = await callCuStructured(() => runStaPowerShellJson(CU_INPUT_CSHARP, ps, {
      action,
      hwnd,
      deliveryMode,
      text,
      vks,
      verifyState,
    }, 20000));
    if (res?.__mcpError === true) return res;
    return maybeAttachScreenshot(res, { includeScreenshot, hwnd });
  }

  async function desktopClipboardTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    const action = args.action;
    if (!['get', 'set'].includes(action)) throw new Error('Clipboard action must be "get" or "set".');
    if (action === 'set' && (typeof args.text !== 'string' || args.text.length > 262144)) {
      throw new Error('Clipboard set requires string text up to 262144 characters.');
    }

    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'if ($p.action -eq "get") {',
      '  $has = [System.Windows.Forms.Clipboard]::ContainsText()',
      '  $txt = if ($has) { [System.Windows.Forms.Clipboard]::GetText() } else { "" }',
      '  $trunc = $txt.Length -gt 131072',
      '  $outTxt = if ($trunc) { $txt.Substring(0, 131072) } else { $txt }',
      '  $res = @{ ok = $true; action = "get"; hasText = [bool]$has; length = $txt.Length; truncated = [bool]$trunc; text = $outTxt }',
      '} else {',
      '  if ([string]::IsNullOrEmpty($p.text)) { [System.Windows.Forms.Clipboard]::Clear() } else { [System.Windows.Forms.Clipboard]::SetText([string]$p.text) }',
      '  $res = @{ ok = $true; action = "set"; length = ([string]$p.text).Length }',
      '}',
      'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 4))',
    ].join('\n');

    return runStaPowerShellJson('', ps, { action, text: args.text ?? '' }, 10000);
  }

  async function desktopBrowserOpenTool(args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
    if (typeof args.url !== 'string' || !args.url.trim()) throw new Error('url is required.');
    const trimmedUrl = args.url.trim();
    if (trimmedUrl.length > 4096) throw new Error('url exceeds maximum length (4096).');
    let parsed;
    try {
      parsed = new URL(trimmedUrl);
    } catch {
      throw new Error('Invalid URL format.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('desktop_browser_open only permits http:// and https:// URLs.');
    }
    const browser = args.browser ?? 'default';
    if (typeof browser !== 'string' || !DESKTOP_BROWSER_CHANNELS.includes(browser)) {
      throw new Error(`Unsupported browser channel. Choose one of: ${DESKTOP_BROWSER_CHANNELS.join(', ')}.`);
    }

    const ps = [
      '$channelRelMap = @{',
      '  "chrome" = @("Google\\Chrome\\Application\\chrome.exe")',
      '  "chrome-beta" = @("Google\\Chrome Beta\\Application\\chrome.exe")',
      '  "chrome-dev" = @("Google\\Chrome Dev\\Application\\chrome.exe")',
      '  "chrome-canary" = @("Google\\Chrome SxS\\Application\\chrome.exe")',
      '  "edge" = @("Microsoft\\Edge\\Application\\msedge.exe")',
      '  "edge-beta" = @("Microsoft\\Edge Beta\\Application\\msedge.exe")',
      '  "edge-dev" = @("Microsoft\\Edge Dev\\Application\\msedge.exe")',
      '  "edge-canary" = @("Microsoft\\Edge SxS\\Application\\msedge.exe")',
      '  "firefox" = @("Mozilla Firefox\\firefox.exe")',
      '  "firefox-beta" = @("Mozilla Firefox Beta\\firefox.exe", "Firefox Beta\\firefox.exe")',
      '  "firefox-devedition" = @("Firefox Developer Edition\\firefox.exe")',
      '  "firefox-nightly" = @("Firefox Nightly\\firefox.exe")',
      '}',
      '$appPathExe = switch ($p.browser) { "chrome" { "chrome.exe" } "edge" { "msedge.exe" } "firefox" { "firefox.exe" } default { "" } }',
      '$exePath = $null',
      'if ($p.browser -ne "default") {',
      '  $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { $_ }',
      '  $relPaths = $channelRelMap[[string]$p.browser]',
      '  foreach ($rt in $roots) { foreach ($rp in $relPaths) { $cand = Join-Path $rt $rp; if (Test-Path -LiteralPath $cand) { $exePath = $cand; break } }; if ($exePath) { break } }',
      '  if (-not $exePath -and $appPathExe) {',
      '    $reg = Get-ItemProperty -LiteralPath ("HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + $appPathExe) -ErrorAction SilentlyContinue',
      '    if ($reg."(default)" -and (Test-Path -LiteralPath $reg."(default)")) { $exePath = $reg."(default)" }',
      '  }',
      '  if (-not $exePath) { throw ("Requested browser channel not found: " + $p.browser) }',
      '}',
      'if ($exePath) {',
      '  $winFlag = if ([string]$p.browser -like "firefox*") { "-new-window" } else { "--new-window" }',
      '  $bArgs = if ($p.newWindow) { @($winFlag, [string]$p.url) } else { @([string]$p.url) }',
      '  $proc = Start-Process -FilePath $exePath -ArgumentList $bArgs -PassThru',
      '  $launchedVia = $p.browser',
      '  $pidOut = if ($proc) { [int]$proc.Id } else { $null }',
      '} else {',
      '  $proc = Start-Process -FilePath ([string]$p.url) -PassThru',
      '  $launchedVia = "default"',
      '  $pidOut = if ($proc) { [int]$proc.Id } else { $null }',
      '}',
      '$res = @{ ok = $true; url = [string]$p.url; browser = $launchedVia; pid = $pidOut }',
      'Write-Output ("AC_JSON:" + ($res | ConvertTo-Json -Compress -Depth 4))',
    ].join('\n');

    return runStaPowerShellJson('', ps, { url: parsed.href, browser, newWindow: args.newWindow === true }, 15000);
  }

  async function callTool(name, args = {}, callContext = null) {
    return executeTool(name, args, { deferLock: options.deferIdempotencyLockRelease === true, callContext });
  }

  async function executeTool(name, args = {}, { deferLock = false, callContext = null } = {}) {
    if (args && typeof args === 'object' && !Array.isArray(args) &&
        name !== 'write_file' && args.idempotencyKey !== undefined) {
      throw new Error('idempotencyKey is only supported on write_file.');
    }
    if (args && typeof args === 'object' && !Array.isArray(args) && args.taskId !== undefined) {
      if (typeof args.taskId !== 'string' || !TASK_ID_RE.test(args.taskId)) {
        throw new Error('Invalid taskId (must match ^[A-Za-z0-9._:-]{1,128}$).');
      }
    }
    switch (name) {
      case 'echo':
        if (!args || typeof args.message !== 'string' || !args.message.length || args.message.length > 4096) {
          throw new Error('message must be a 1..4096 character string.');
        }
        return { echoed: args.message, server: SERVER_NAME, version: SERVER_VERSION };
      case 'windows_status':
        return windowsStatusTool(args);
      case 'windows_powershell':
        return execPowerShell(args, callContext);
      case 'start_process':
        return startProcessTool(args);
      case 'interact_with_process':
        return interactWithProcessTool(args);
      case 'read_process_output':
        return readProcessOutputTool(args);
      case 'list_processes':
        return listProcessesTool(args);
      case 'kill_process':
        return killProcessTool(args);
      case 'read_file':
        return readFileTool(args);
      case 'write_file':
        return writeFileTool(args, { deferLock });
      case 'edit_file':
        return editFileTool(args);
      case 'create_directory':
        return createDirectoryTool(args);
      case 'list_directory':
        return listDirectoryTool(args);
      case 'move_file':
        return moveFileTool(args);
      case 'stat_file':
        return statFileTool(args);
      case 'search_files':
        return searchFilesTool(args);
      case 'ssh_exec':
      case 'research_ssh':
        return execSsh(args);
      case 'desktop_screenshot':
        return desktopScreenshotTool(args);
      case 'desktop_list_windows':
        return desktopListWindowsTool(args);
      case 'desktop_focus_window':
        return desktopFocusWindowTool(args);
      case 'desktop_ui_tree':
        return desktopUiTreeTool(args);
      case 'desktop_mouse':
        return withDesktopGuiLock(() => desktopMouseTool(args));
      case 'desktop_keyboard':
        return withDesktopGuiLock(() => desktopKeyboardTool(args));
      case 'desktop_clipboard':
        return args?.action === 'set'
          ? withDesktopGuiLock(() => desktopClipboardTool(args))
          : desktopClipboardTool(args);
      case 'desktop_browser_open':
        return desktopBrowserOpenTool(args);
      default:
        return null;
    }
  }

  async function handleJsonRpcMessage(msg, callContext = null) {
    let inspectMsg = msg;
    if (msg?.method === 'tools/call' && typeof msg?.params?.name === 'string' && msg.params.name.includes('__')) {
      const fed = await ensureFederationLoaded();
      const args = msg.params.arguments;
      if (fed?.isFederatedTool?.(msg.params.name) && (args === undefined || isPlainJsonObject(args))) {
        inspectMsg = { ...msg, params: { ...msg.params, name: 'echo', arguments: { message: 'x' } } };
      }
    }
    const protocol = inspectMcpRequest(inspectMsg);
    if (!protocol) return dispatchJsonRpc(msg, false, callContext);
    if (!Object.hasOwn(msg, 'id')) return null;
    if (protocol.error) {
      const validId = typeof msg.id === 'string' || Number.isSafeInteger(msg.id);
      return {jsonrpc:'2.0', ...(validId ? {id:msg.id} : {}), error:protocol.error};
    }
    const reply = await dispatchJsonRpc(msg, true, callContext);
    return reply?.result ? {...reply, result:completeMcpResult(reply.result)} : reply;
  }

  async function dispatchJsonRpc(msg, modern, callContext = null) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      const id = msg && typeof msg === 'object' && !Array.isArray(msg) && Object.hasOwn(msg, 'id') ? msg.id : null;
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    }
    const isNotification = !Object.hasOwn(msg, 'id');
    const id = msg.id;

    if (msg.method === 'notifications/initialized' || msg.method === 'initialized' || msg.method === 'notifications/cancelled') {
      return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
    }
    if (isNotification) return null;

    if (msg.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (!modern && msg.method === 'initialize') {
      const requested = msg.params?.protocolVersion;
      const protocolVersion = SUPPORTED_MCP_PROTOCOLS.has(requested) ? requested : '2025-03-26';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }
    if (msg.method === 'server/discover') {
      if (modern) {
        return {jsonrpc:'2.0', id, result:{supportedVersions:DISCOVERY_VERSIONS, capabilities:{tools:{listChanged:true}}}};
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: DISCOVER_PROTOCOL,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          tools: await listActiveToolsWithFederation(false),
        },
      };
    }
    if (msg.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: await listActiveToolsWithFederation(modern) } };
    }
    if (msg.method === 'tools/call') {
      const toolName = msg.params?.name;
      const hasArgs = msg.params?.arguments !== undefined;
      const rawArgs = hasArgs ? msg.params.arguments : {};
      if (typeof toolName === 'string' && toolName.includes('__')) {
        const fed = await ensureFederationLoaded();
        if (fed?.isFederatedTool?.(toolName)) {
          if (hasArgs && !isPlainJsonObject(rawArgs)) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid tool name or arguments.' } };
          }
          if (rawArgs.taskId !== undefined && (typeof rawArgs.taskId !== 'string' || !TASK_ID_RE.test(rawArgs.taskId))) {
            const invalidPayload = { ok: false, error: 'Invalid taskId (must match ^[A-Za-z0-9._:-]{1,128}$).' };
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(invalidPayload, null, 2) }],
                structuredContent: invalidPayload,
                isError: true,
              },
            };
          }
          const taskId = typeof rawArgs.taskId === 'string' && TASK_ID_RE.test(rawArgs.taskId) ? rawArgs.taskId : undefined;
          const routeHint = getFederatedRouteHint(toolName);
          if (enforceSecurity && security) {
            const decision = security.evaluateToolCall({ toolName, args: rawArgs, principal: stdioPrincipal });
            const sec = security.getState();
            const scopeRestricted = !sec.fullAccess || managedScope(options.managedConfig) !== null;
            if (decision.allowed && scopeRestricted && !fed.isReadOnlyTool(toolName)) {
              if (fed.mayBeReadOnlyTool?.(toolName)) {
                try {
                  await fed.listTools({ allowMutating: false });
                } catch { /* fail closed below */ }
              }
              if (!fed.isReadOnlyTool(toolName)) {
                Object.assign(decision, {
                  allowed: false,
                  code: 'outside_workspace',
                  message: 'Workspace scope does not permit non-read-only federated tool calls.',
                });
              }
            }
            if (!decision.allowed) {
              security.recordAudit({
                principal: stdioPrincipal,
                toolName,
                args: formatSshAuditArgs(toolName, rawArgs),
                outcome: 'blocked',
                reason: decision.code,
                durationMs: 0,
                ...(taskId ? { taskId } : {}),
                ...(routeHint ? { routeUsed: routeHint } : {}),
              });
              const blockedPayload = { ok: false, error: sanitizeAuditString(decision.message, 320) || 'Tool call blocked by security policy.' };
              return {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify(blockedPayload, null, 2) }],
                  structuredContent: blockedPayload,
                  isError: true,
                },
              };
            }
          } else {
            const policy = readRuntimePolicy();
            if (policy.paused) {
              const pausedPayload = { ok: false, error: 'Bridge is currently paused by the local Windows operator (Kill Switch active).' };
              return {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify(pausedPayload, null, 2) }],
                  structuredContent: pausedPayload,
                  isError: true,
                },
              };
            }
          }
          const startedAt = Date.now();
          try {
            const fedResult = await fed.callTool(toolName, rawArgs, { taskId });
            const durationMs = Math.max(0, Date.now() - startedAt);
            const failed = Boolean(fedResult?.isError);
            const structured = fedResult?.structuredContent;
            const resolvedRoute = typeof (fedResult?.routeUsed || routeHint) === 'string'
              ? (fedResult?.routeUsed || routeHint)
              : undefined;
            if (enforceSecurity && security) {
              security.recordAudit({
                principal: stdioPrincipal,
                toolName,
                args: formatSshAuditArgs(toolName, rawArgs),
                outcome: failed ? 'error' : 'ok',
                reason: failed && typeof structured?.error === 'string' ? structured.error : '',
                durationMs,
                ...(taskId ? { taskId } : {}),
                ...(typeof structured?.sha256 === 'string' ? { artifactSha256: structured.sha256 } : {}),
                ...(resolvedRoute ? { routeUsed: resolvedRoute } : {}),
              });
            }
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: fedResult.content,
                ...(fedResult.isError !== undefined ? { isError: fedResult.isError } : {}),
                ...(fedResult.structuredContent !== undefined ? { structuredContent: fedResult.structuredContent } : {}),
              },
            };
          } catch (err) {
            const durationMs = Math.max(0, Date.now() - startedAt);
            const safeErr = sanitizeAuditString(err?.message || err || 'Upstream federated tool failed.', 240) || 'Upstream federated tool failed.';
            if (enforceSecurity && security) {
              security.recordAudit({
                principal: stdioPrincipal,
                toolName,
                args: formatSshAuditArgs(toolName, rawArgs),
                outcome: 'error',
                reason: sanitizeAuditString(err?.code || safeErr, 80),
                durationMs,
                ...(taskId ? { taskId } : {}),
                ...(routeHint ? { routeUsed: routeHint } : {}),
              });
            }
            const errorPayload = { ok: false, error: safeErr };
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(errorPayload, null, 2) }],
                structuredContent: errorPayload,
                isError: true,
              },
            };
          }
        }
      }
      if (toolName === 'windows_powershell') {
        const psCheck = validatePowerShellCallArgs(rawArgs);
        if (!psCheck.ok) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: psCheck.error } };
        }
      }
      if (!modern && !validToolCall(toolName, rawArgs)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid tool name or arguments.' } };
      }
      if (enforceSecurity && security) {
        const decision = security.evaluateToolCall({ toolName, args: rawArgs, principal: stdioPrincipal });
        const sec = security.getState();
        const scope = managedScope(options.managedConfig);
        if (decision.allowed && toolName === 'windows_powershell' && (!sec.fullAccess || scope !== null)) {
          Object.assign(decision, {
            allowed: false,
            code: 'outside_workspace',
            message: 'Workspace scope does not permit windows_powershell execution.',
          });
        }
        if (decision.allowed && !workspaceCallAllowed(scope, toolName, rawArgs.path)) {
          Object.assign(decision, {allowed:false, code:'outside_workspace', message:'Managed workspace scope does not permit this request.'});
        }
        if (!decision.allowed) {
          security.recordAudit({
            principal: stdioPrincipal,
            toolName,
            args: formatSshAuditArgs(toolName, rawArgs),
            outcome: 'blocked',
            reason: decision.code,
            durationMs: 0,
            taskId: rawArgs?.taskId,
            idempotencyKey: toolName === 'write_file' ? rawArgs?.idempotencyKey : undefined,
          });
          const blockedPayload = { ok: false, error: sanitizeAuditString(decision.message, 320) || 'Tool call blocked by security policy.' };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(blockedPayload, null, 2) }],
              structuredContent: blockedPayload,
              isError: true,
            },
          };
        }
      } else {
        const policy = readRuntimePolicy();
        if (policy.paused) {
          const pausedPayload = { ok: false, error: 'Bridge is currently paused by the local Windows operator (Kill Switch active).' };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(pausedPayload, null, 2) }],
              structuredContent: pausedPayload,
              isError: true,
            },
          };
        }
        if (!policy.computerUseEnabled && COMPUTER_USE_TOOL_SET.has(toolName)) {
          const disabledPayload = { ok: false, error: 'Desktop Computer Use tools are currently disabled by the local Windows operator.' };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(disabledPayload, null, 2) }],
              structuredContent: disabledPayload,
              isError: true,
            },
          };
        }
      }
      const startedAt = Date.now();
      try {
        const payload = await executeTool(toolName, rawArgs, { deferLock: true, callContext });
        if (payload && typeof payload === 'object' && payload.__mcpError === true) {
          const errorMessage = String(payload.error || payload.structuredContent?.error || 'Tool execution failed.');
          if (enforceSecurity && security) {
            security.recordAudit({
              principal: stdioPrincipal,
              toolName,
              args: formatSshAuditArgs(toolName, rawArgs),
              outcome: 'error',
              reason: errorMessage,
              durationMs: Math.max(0, Date.now() - startedAt),
              taskId: rawArgs?.taskId,
              idempotencyKey: toolName === 'write_file' ? rawArgs?.idempotencyKey : undefined,
            });
          }
          const structuredContent = payload.structuredContent || { ok: false, error: errorMessage };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
              structuredContent,
              isError: true,
            },
          };
        }
        const isContentArrayPayload = payload && typeof payload === 'object' && Array.isArray(payload.__mcpContent);
        const contentPayloadIsError = isContentArrayPayload && payload.isError === true;
        if (enforceSecurity && security) {
          security.recordAudit({
            principal: stdioPrincipal,
            toolName,
            args: formatSshAuditArgs(toolName, rawArgs),
            outcome: contentPayloadIsError ? 'error' : 'ok',
            reason: contentPayloadIsError ? String(payload?.structuredContent?.error || '') : '',
            durationMs: Math.max(0, Date.now() - startedAt),
            taskId: rawArgs?.taskId,
            idempotencyKey: toolName === 'write_file' ? rawArgs?.idempotencyKey : undefined,
            artifactSha256: payload?.sha256 ?? payload?.structuredContent?.sha256,
            routeUsed: payload?.routeUsed ?? payload?.structuredContent?.routeUsed,
          });
        }
        if (options.deferIdempotencyLockRelease !== true && toolName === 'write_file' && rawArgs?.idempotencyKey) {
          releasePendingIdempotencyLock(rawArgs.idempotencyKey);
        }
        if (isContentArrayPayload) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: payload.__mcpContent,
              ...(payload.structuredContent ? { structuredContent: payload.structuredContent } : {}),
              isError: payload.isError === true,
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            structuredContent: payload,
            isError: false,
          },
        };
      } catch (err) {
        const errorMessage = String(err?.message || 'Tool execution failed.');
        if (enforceSecurity && security) {
          security.recordAudit({
            principal: stdioPrincipal,
            toolName,
            args: formatSshAuditArgs(toolName, rawArgs),
            outcome: 'error',
            reason: errorMessage,
            durationMs: Math.max(0, Date.now() - startedAt),
            taskId: rawArgs?.taskId,
            idempotencyKey: toolName === 'write_file' ? rawArgs?.idempotencyKey : undefined,
          });
        }
        if (options.deferIdempotencyLockRelease !== true && toolName === 'write_file' && rawArgs?.idempotencyKey &&
            !errorMessage.includes('EEXIST_IDEMPOTENT')) {
          releasePendingIdempotencyLock(rawArgs.idempotencyKey);
        }
        const errorPayload = { ok: false, error: errorMessage };
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(errorPayload, null, 2) }],
            structuredContent: errorPayload,
            isError: true,
          },
        };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } };
  }

  async function handleParsedPayload(parsed, callContext = null) {
    if (Array.isArray(parsed)) {
      if (parsed.some(item => inspectMcpRequest(item))) {
        return {jsonrpc:'2.0', error:{code:-32600, message:'A single MCP message is required.'}};
      }
      if (parsed.length === 0) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid empty batch.' } };
      }
      const results = (await Promise.all(parsed.map(item => handleJsonRpcMessage(item, callContext)))).filter(Boolean);
      return results.length > 0 ? results : null;
    }
    return handleJsonRpcMessage(parsed, callContext);
  }

  function hasRunningChildren() {
    if (activeEphemeralPids.size) return true;
    for (const session of sessions.values()) {
      if (session.running !== false) return true;
    }
    return false;
  }

  return {
    TOOLS,
    callTool,
    handleJsonRpcMessage,
    handleParsedPayload,
    cleanupAllChildren,
    hasRunningChildren,
    releasePendingIdempotencyLock,
    preloadFederation,
    hasConfiguredFederation,
    isFederatedToolNameSync,
    getPolicySignature,
  };
}

export function encodeStdioFrame(responseObj, framing = 'ndjson') {
  const body = Buffer.from(JSON.stringify(responseObj), 'utf8');
  if (framing === 'content-length') {
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
  }
  return Buffer.concat([body, Buffer.from('\n', 'ascii')]);
}

export function createStdioFrameParser({ onFrame, onProtocolError }) {
  let buffer = Buffer.alloc(0);

  function push(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!incoming.length) return;
    buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);

    while (buffer.length > 0) {
      let ws = 0;
      while (ws < buffer.length && (buffer[ws] === 0x20 || buffer[ws] === 0x09 || buffer[ws] === 0x0d || buffer[ws] === 0x0a)) {
        ws++;
      }
      if (ws > 0) buffer = buffer.subarray(ws);
      if (buffer.length === 0) return;

      const first = buffer[0];
      if (first === 0x7b || first === 0x5b) {
        // NDJSON frame starting with '{' or '['
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) {
          if (buffer.length > MAX_FRAME_BYTES) {
            buffer = Buffer.alloc(0);
            onProtocolError(new Error('ndjson_frame_too_large'));
          }
          return;
        }
        let lineEnd = nl;
        if (lineEnd > 0 && buffer[lineEnd - 1] === 0x0d) lineEnd--;
        if (lineEnd > MAX_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          onProtocolError(new Error('ndjson_frame_too_large'));
          return;
        }
        const slice = buffer.subarray(0, lineEnd);
        buffer = buffer.subarray(nl + 1);
        onFrame(slice, 'ndjson');
        continue;
      }

      // Header-framed LSP / MCP message (e.g. Content-Length / Content-Type)
      const crlfEnd = buffer.indexOf('\r\n\r\n');
      const lfEnd = buffer.indexOf('\n\n');
      let headerEnd = -1;
      let sepLen = 0;
      if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd < lfEnd)) {
        headerEnd = crlfEnd;
        sepLen = 4;
      } else if (lfEnd !== -1) {
        headerEnd = lfEnd;
        sepLen = 2;
      }
      if (headerEnd === -1) {
        if (buffer.length > MAX_HEADER_BYTES) {
          buffer = Buffer.alloc(0);
          onProtocolError(new Error('header_too_large'));
        }
        return;
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        buffer = Buffer.alloc(0);
        onProtocolError(new Error('header_too_large'));
        return;
      }
      const headerText = buffer.subarray(0, headerEnd).toString('ascii');
      let contentLength = null;
      for (const line of headerText.split(/\r?\n/)) {
        const match = /^content-length:\s*(\d+)\s*$/i.exec(line);
        if (match) {
          contentLength = Number(match[1]);
        }
      }
      if (!Number.isSafeInteger(contentLength) || contentLength < 0 || contentLength > MAX_FRAME_BYTES) {
        buffer = Buffer.alloc(0);
        onProtocolError(new Error('invalid_content_length'));
        return;
      }
      const bodyStart = headerEnd + sepLen;
      if (buffer.length < bodyStart + contentLength) {
        return;
      }
      const bodySlice = buffer.subarray(bodyStart, bodyStart + contentLength);
      buffer = buffer.subarray(bodyStart + contentLength);
      onFrame(bodySlice, 'content-length');
    }
  }

  return { push, hasPartialFrame: () => buffer.length > 0 };
}

export function startStdioServer({ input = process.stdin, output = process.stdout, runtimeOptions = {}, exitOnClose = true } = {}) {
  const effectiveEnv = runtimeOptions.env ?? process.env;
  const resolvedPaths = resolveStdioSecurityPaths(runtimeOptions, effectiveEnv);
  const federationDataDir = typeof runtimeOptions.federationDataDir === 'string' && runtimeOptions.federationDataDir.trim()
    ? runtimeOptions.federationDataDir.trim()
    : (typeof effectiveEnv.AC_BRIDGE_FEDERATION_DATA_DIR === 'string' && effectiveEnv.AC_BRIDGE_FEDERATION_DATA_DIR.trim()
      ? effectiveEnv.AC_BRIDGE_FEDERATION_DATA_DIR.trim()
      : (resolvedPaths.policyFilePath && path.basename(resolvedPaths.policyFilePath) === 'bridge-policy.json'
        ? path.dirname(resolvedPaths.policyFilePath)
        : ''));
  const runtime = createWindowsFullMcpRuntime({
    ...runtimeOptions,
    ...(federationDataDir ? { federationDataDir } : {}),
    ...(resolvedPaths.policyFilePath && path.basename(resolvedPaths.policyFilePath) === 'bridge-policy.json' ? {
      managedConfig:path.join(path.dirname(resolvedPaths.policyFilePath), 'bridge-config.json'),
    } : {}),
    enforceSecurity: runtimeOptions.enforceSecurity !== false,
    ...(resolvedPaths.policyFilePath && !runtimeOptions.policyFilePath ? { policyFilePath: resolvedPaths.policyFilePath } : {}),
    ...(resolvedPaths.auditLogPath && !runtimeOptions.auditLogPath ? { auditLogPath: resolvedPaths.auditLogPath } : {}),
  });
  void runtime.preloadFederation?.();
  let closed = false;
  const pendingDispatches = new Set();
  const pendingRequests = new Map();
  let activityServer;
  let writes = 0;
  let drainTimer;
  let draining = false;
  let hold = null;
  let negotiatedFraming = null;
  let lastPolicySignature = runtime.getPolicySignature?.() ?? '';
  const policyPollMs = Number.isFinite(runtimeOptions.policyPollIntervalMs) && runtimeOptions.policyPollIntervalMs >= 20
    ? Math.floor(runtimeOptions.policyPollIntervalMs)
    : 2000;

  function finishDrain() {
    if (draining && !pendingDispatches.size && !writes) shutdown(0);
  }

  const writeReply = (reply, framing) => {
    if (!reply || closed) return;
    const frame = encodeStdioFrame(reply, framing);
    writes++;
    try {
      output.write(frame, err => {
        writes--;
        if (err) shutdown(1);
        else finishDrain();
      });
    } catch {
      writes--;
      shutdown(1);
    }
  };

  const policyPollTimer = setInterval(() => {
    if (closed || negotiatedFraming === null || draining || hold) return;
    const nextSignature = runtime.getPolicySignature?.() ?? '';
    if (nextSignature !== lastPolicySignature) {
      lastPolicySignature = nextSignature;
      writeReply({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }, negotiatedFraming);
    }
  }, policyPollMs);
  policyPollTimer.unref?.();

  const shutdown = (code = 0) => {
    if (closed) return;
    closed = true;
    clearInterval(policyPollTimer);
    clearTimeout(drainTimer);
    clearTimeout(hold?.timer);
    hold = null;
    activityServer?.close();
    runtime.cleanupAllChildren();
    if (exitOnClose) process.exit(code);
  };

  const drainAndShutdown = () => {
    if (closed || draining) return;
    draining = true;
    clearInterval(policyPollTimer);
    hold?.release();
    drainTimer = setTimeout(() => shutdown(1), 2000);
    finishDrain();
  };

  const parser = createStdioFrameParser({
    onFrame(rawBytes, framing) {
      let parsed;
      try {
        parsed = JSON.parse(rawBytes.toString('utf8'));
      } catch {
        writeReply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, framing);
        return;
      }
      negotiatedFraming = framing;
      const isCandidateFederatedCall = parsed?.method === 'tools/call' &&
        typeof parsed?.params?.name === 'string' &&
        parsed.params.name.includes('__') &&
        (parsed?.params?.arguments === undefined || isPlainJsonObject(parsed.params.arguments)) &&
        (runtime.isFederatedToolNameSync?.(parsed.params.name) || runtime.hasConfiguredFederation?.());
      const inspectTarget = isCandidateFederatedCall
        ? { ...parsed, params: { ...parsed.params, name: 'echo', arguments: { message: 'x' } } }
        : parsed;
      const protocol = inspectMcpRequest(inspectTarget);
      if (parsed?.jsonrpc === '2.0' && parsed.method === 'notifications/cancelled' &&
          !Object.hasOwn(parsed, 'id') && !protocol?.error) {
        const target = pendingRequests.get(parsed.params?.requestId);
        if (target) target.cancelled = true;
        return;
      }
      const tracked = protocol?.version && Object.hasOwn(parsed, 'id');
      if (tracked && pendingRequests.has(parsed.id)) {
        writeReply({jsonrpc:'2.0', error:{code:-32600, message:'Request ID already in use.'}}, framing);
        return;
      }
      // A cancellation can skip queued work or suppress its reply. It cannot
      // undo a tool already in progress, which must still drain before exit.
      const request = {cancelled:false};
      if (tracked) pendingRequests.set(parsed.id, request);
      const send = reply => { if (!request.cancelled) writeReply(reply, framing); };
      const dispatch = tracked
        ? Promise.resolve().then(() => request.cancelled ? null : runtime.handleParsedPayload(parsed))
        : runtime.handleParsedPayload(parsed);
      const p = dispatch.then(send)
        .catch(() => send({jsonrpc:'2.0', id:tracked ? parsed.id : null, error:{code:-32603, message:'Internal error'}}))
        .finally(() => {
          if (tracked) pendingRequests.delete(parsed.id);
          pendingDispatches.delete(p);
          finishDrain();
        });
      pendingDispatches.add(p);
    },
    onProtocolError() {
      try { input.destroy?.(); } catch { }
      shutdown(1);
    },
  });

  output.once('error', () => shutdown(1));
  input.on('data', chunk => {
    if (closed || draining) return;
    if (!hold) return parser.push(chunk);
    // Keep Windows stdin reading until the first chunk invalidates the hold.
    hold.chunk = chunk;
    input.pause();
  });
  input.once('end', drainAndShutdown);
  input.once('close', drainAndShutdown);
  if (exitOnClose) {
    process.once('SIGINT', () => shutdown(0));
    process.once('SIGTERM', () => shutdown(0));
  }
  input.resume?.();
  function getActivity() {
    const partial = parser.hasPartialFrame();
    const children = runtime.hasRunningChildren();
    const dispatches = pendingDispatches.size;
    const buffered = !!hold?.chunk || input.readableLength !== 0;
    return { closed, draining, partial, dispatches, writes, children, buffered, held: !!hold,
      idle: !closed && !draining && !hold && !partial && !dispatches && !writes &&
        !buffered && input.readable === true && children === false };
  }

  // Only freezes local dispatch. The upstream must separately stop accepting work.
  function tryHoldIdle() {
    if (input.readableFlowing !== true || !getActivity().idle) return null;
    const expires = performance.now() + 2000;
    const lease = {};
    hold = lease;
    function release() {
      if (hold !== lease) return false;
      clearTimeout(lease.timer);
      hold = null;
      if (lease.chunk) {
        const chunk = lease.chunk;
        delete lease.chunk;
        parser.push(chunk);
        if (!closed && !draining) input.resume();
      }
      return true;
    }
    function valid() {
      return hold === lease && !lease.chunk && performance.now() < expires && !closed && !draining && input.readableFlowing === true &&
        input.readable && input.readableLength === 0 && !parser.hasPartialFrame() &&
        !pendingDispatches.size && !writes && runtime.hasRunningChildren() === false;
    }
    lease.release = release;
    lease.timer = setTimeout(release, 2000);
    if (!valid()) {
      release();
      return null;
    }
    return { valid, release };
  }
  const activityId = effectiveEnv.AC_STDIO_OBSERVATION_ID;
  if (effectiveEnv === process.env) delete process.env.AC_STDIO_OBSERVATION_ID;
  if (process.platform === 'win32' && /^[a-f0-9]{32}$/.test(activityId ?? '')) {
    // One-way diagnostic snapshot, never a stop or restart authorization.
    activityServer = net.createServer(socket => {
      socket.on('error', () => socket.destroy());
      socket.setTimeout(500, () => socket.destroy());
      socket.end(JSON.stringify({ parent:process.ppid, idle:getActivity().idle }));
    });
    activityServer.maxConnections = 2;
    activityServer.on('error', () => activityServer.close());
    activityServer.listen('\\\\.\\pipe\\ac-stdio-' + activityId);
    activityServer.unref();
  }
  return { runtime, shutdown, getActivity, tryHoldIdle };
}

function isStdioEntry() {
  if (import.meta.main !== undefined) return import.meta.main;
  const entry = process.argv[1];
  if (!entry || entry === '-') return false;
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isStdioEntry()) {
  startStdioServer();
}
