import {readFileSync, statSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {latency} from './activity-latency.mjs';

// Describe the last observation, not the current platform permission or tool result.
function lastApproval(logs) {
  const reasons = ['approval-repeated', 'approval-settling', 'safety-guard', 'non-routine', 'auto-allow-off', 'oauth-text', '2fa-text', 'tool-question', 'unclickable-routine'];
  const kinds = ['always-allow', 'allow-conversation', 'allow-once', 'allow'];
  const item = logs.findLast(({diagnostic: d}) => Array.isArray(d?.evidence)
    && (d.evidence.includes('approval-card') || d.evidence.includes('tool-question')));
  if (!item) return null;
  const d = item.diagnostic;
  const clicked = item.event === 'auto-allowed' && d.code === 'auto-allowed-prompt';
  return {
    optionCount: [2, 3, 4].includes(d.optionCount) ? d.optionCount : null,
    clickAttempt: clicked && kinds.includes(d.optionKind) ? d.optionKind : null,
    reason: reasons.find(reason => d.evidence.includes(reason)) ?? null,
  };
}

const BATCH_MODES = new Set(['none', 'pre-html', 'br-html']);
const BATCH_SKIP_REASONS = new Set(['none', 'not-dot', 'no-newlines', 'nested-ce-false', 'block-root', 'exec-rejected', 'mismatch-fallback']);
const MODEL_COMMIT_KINDS = new Set(['tiptap', 'prosemirror', 'unsupported']);

function own(value, key) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; }
  catch { return undefined; }
}

function allowEnum(value, allowed) {
  return typeof value === 'string' && allowed.has(value) ? value : null;
}

// Never join relative timestamps across exports or expose identifiers from the input.
function editorCost(delivery) {
  if (!delivery?.timings || !delivery.counters) return null;
  const ms = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? Math.round(value) : null;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const c = delivery.counters;
  const t = delivery.timings;
  const obs = own(delivery, 'observations');
  return {
    chunks: count(c.textChunks), batched: count(c.batchedChunks), inputEvents: count(c.chunkInputEvents),
    writeMs: ms(t.domWriteMs), longestWriteMs: ms(t.maxDomWriteMs), elapsedMs: ms(t.elapsedMs),
    dispatchAttempts: count(c.dispatchAttempts),
    batchMode: allowEnum(own(obs, 'batchMode'), BATCH_MODES),
    batchSkipReason: allowEnum(own(obs, 'batchSkipReason'), BATCH_SKIP_REASONS),
    modelCommitKind: allowEnum(own(obs, 'modelCommitKind'), MODEL_COMMIT_KINDS),
  };
}

const PAGE_PERF_KEYS = ['longTasks', 'maxLongTaskMs', 'scanCount', 'scanMsMax', 'scanMsP95'];
const PAGE_PERF_OPTIONAL_KEYS = ['heapUsedMb', 'heapPeakMb'];
function sanitizePagePerf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of PAGE_PERF_KEYS) {
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    const val = desc?.value;
    if (!Number.isSafeInteger(val) || val < 0) return null;
    out[key] = Math.min(100_000_000, val);
  }
  for (const key of PAGE_PERF_OPTIONAL_KEYS) {
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    const val = desc?.value;
    if (Number.isSafeInteger(val) && val >= 0) {
      out[key] = Math.min(1_000_000, val);
    }
  }
  return out;
}

export function recovery(report) {
  const {sentEvents, confirmed} = latency(report);
  const {logs, deliveries} = report;
  const maxLogs = report.version === 7 ? 200 : 500;
  if (!Array.isArray(logs) || logs.length > maxLogs) throw Error('Invalid logs');
  const restored = logs.findLastIndex(x => x.event === 'browser-restored');
  const after = restored < 0 ? null : logs.slice(restored + 1);
  const bridge = logs.findLast(x => x.event === 'bridge-heal');
  const job = logs.findLast(x => x.event !== 'bridge-heal' && typeof x.diagnostic?.enabled === 'boolean')?.diagnostic;
  const pending = job?.enabled === false && job.unknownCount > 0;
  const latest = deliveries.at(-1);
  const preparing = latest?.state === 'running' && latest.stage === 'prepare';
  const awaitingReceipt = latest?.state === 'running' && latest.stage === 'receipt';
  return {
    sentEvents, retainedConfirmed: confirmed,
    lastBridgeReportedHealthy: bridge ? bridge.diagnostic?.code === 'bridge-healthy' : null,
    lastJobEnabled: job?.enabled ?? null,
    afterRestoreSends: after?.filter(x => x.event === 'sent').length ?? null,
    pausedWithUnknownResult: pending,
    retainedApprovalBlocks: deliveries.filter(x => x.state === 'blocked' && x.reason === 'approval-required').length,
    lastRetainedApproval: lastApproval(logs),
    lastDeliveryPreparing: preparing,
    lastDeliveryAwaitingReceipt: awaitingReceipt,
    lastEditorCost: editorCost(latest),
    pagePerf: sanitizePagePerf(report.pagePerf),
    slowSentEvents: logs.filter(x => x.event === 'sent' && x.diagnostic?.durationMs > 600000).length,
    next: pending ? 'verify-original-before-resume' : job?.enabled === false ? 'preserve-pause'
      : awaitingReceipt ? 'check-original-receipt'
      : latest?.state === 'running' ? 'check-existing-attempt'
      : after?.some(x => x.event === 'sent') ? 'send-observed' : 'not-verified'
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (!files.length) process.exitCode = 1;
  for (const [index,file] of files.entries()) {
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error();
      console.log(JSON.stringify({index,...recovery(JSON.parse(readFileSync(file,'utf8')))}));
    } catch {
      console.error('Invalid activity v7 or v8 export at index ' + index);
      process.exitCode = 1;
    }
  }
}
