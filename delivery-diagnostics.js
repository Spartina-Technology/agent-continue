// Count discarded snapshots, not unique jobs or successful model responses.
export function evictionCounts(raw, removed = []) {
  const counts = {};
  for (const key of [...STATES, 'confirmedReceipts', 'automaticReceipts', 'manualReceipts']) {
    const value = Object.getOwnPropertyDescriptor(raw ?? {}, key)?.value;
    counts[key] = Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
  // Legacy totals did not distinguish manual submissions. Never infer their source.
  if (counts.automaticReceipts > counts.sent || counts.manualReceipts > counts['manual-sent'] ||
      counts.automaticReceipts > counts.confirmedReceipts - counts.manualReceipts) {
    counts.automaticReceipts = counts.manualReceipts = 0;
  }
  for (const entry of removed) {
    if (!STATES.has(entry.state)) continue;
    if (counts[entry.state] < Number.MAX_SAFE_INTEGER) counts[entry.state]++;
    if (entry.stage === 'receipt' &&
        ((entry.state === 'sent' && entry.reason === 'receipt-confirmed') ||
         (entry.state === 'manual-sent' && entry.reason === 'manual-receipt-confirmed')) &&
        counts.confirmedReceipts < Number.MAX_SAFE_INTEGER) {
      counts.confirmedReceipts++;
      counts[entry.state === 'sent' ? 'automaticReceipts' : 'manualReceipts']++;
    }
  }
  counts.unclassifiedReceipts = counts.confirmedReceipts - counts.automaticReceipts - counts.manualReceipts;
  return counts;
}

export const DELIVERY_LIMIT = 60;

const STATES = new Set(['running', 'sent', 'manual-sent', 'cancelled', 'unknown', 'blocked', 'error', 'interrupted']);
const STAGES = new Set(['page', 'prepare', 'readiness', 'authorization', 'dispatch', 'receipt']);
const METHODS = new Set(['none', 'button', 'enter', 'ctrl-enter']);
const CHANNELS = new Set(['none', 'execute-script', 'extension-message', 'page-readback']);
const REASONS = new Set([
  'starting', 'prepared', 'ready', 'waiting-send', 'empty-composer', 'send-unavailable', 'send-ambiguous',
  'unsupported-view', 'composer-unavailable', 'composer-changed', 'composer-unstable', 'composer-slow-write', 'chunk-unconfirmed', 'chunk-attachment', 'chunk-mismatch', 'view-changed', 'not-editable',
  'attachments', 'busy', 'agent-paused', 'agent-busy', 'tab-frozen', 'expired', 'page-mismatch', 'target-mismatch', 'invalid-arguments',
  'invalid-method', 'invalid-phase', 'invalid-url', 'empty-payload', 'commit-state-unavailable',
  'model-not-synchronous', 'receipt-unavailable', 'dispatched', 'already-dispatched', 'dispatch-error',
  'commit-error', 'manual-submission', 'cancelled', 'transport-pending', 'transport-rejected',
  'result-missing', 'grant-pending', 'grant-accepted', 'awaiting-receipt', 'receipt-confirmed',
  'manual-receipt-confirmed', 'document-replaced', 'worker-interrupted', 'diagnostics-write-failed', 'paste-unconfirmed', 'paste-attachment-unconfirmed', 'receipt-ambiguous', 'receipt-mismatch', 'receipt-timeout', 'auto-allowed-prompt', 'approval-required', 'oauth-required', 'captcha-required', 'takeover-needed', 'takeover-replied', 'pre-dispatch-storage', 'lease-waiting', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid', 'unknown',
]);
const COUNTERS = ['pageAdmissions', 'modelWrites', 'domWrites', 'textChunks', 'slowChunks', 'rejectedChunks', 'chunkRestarts', 'prefixRewriteRestarts', 'chunkSettlementRestarts', 'chunkUnserializableChecks', 'chunkUnserializableRestarts', 'chunkUnserializableRecoveries', 'chunkDifferences', 'insertedBlankSeparators', 'fillCalls', 'readinessChecks',
  'authorizationChecks', 'grantRequests', 'grantReadbacks', 'retiredReadbacks', 'dispatchAttempts', 'batchedChunks', 'chunkInputEvents',
  'receiptChecks', 'manualIntents', 'attachmentsRemoved', 'transportErrors', 'preSubmitTransportBackoffs', 'leaseRenewals', 'documentChanges', 'emptyComposerRecoveries'];
const TIMINGS = ['modelWriteMs', 'domWriteMs', 'maxModelWriteMs', 'maxDomWriteMs', 'serializationMs', 'maxSerializationMs',
  'maxPreSubmitTransportBackoffMs', 'elapsedMs', 'stageElapsedMs'];
const OBSERVATIONS = ['hidden', 'sendPresent', 'sendEnabled', 'composerPresent', 'busy', 'manualPending'];
const OBSERVATION_ENUMS = {
  batchMode: new Set(['none', 'pre-html', 'br-html']),
  batchSkipReason: new Set(['none', 'not-dot', 'no-newlines', 'nested-ce-false', 'block-root', 'exec-rejected', 'mismatch-fallback']),
  modelCommitKind: new Set(['tiptap', 'prosemirror', 'unsupported']),
};
const uint = value => Number.isSafeInteger(value) && value >= 0;
const epoch = value => uint(value) && value <= 8_640_000_000_000_000;
const milliseconds = value => typeof value === 'number' && Number.isFinite(value)
  && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const addDropped = (count, extra = 1) => Math.min(Number.MAX_SAFE_INTEGER, count + extra);

// Persisted values are data, not objects whose getters or prototypes we execute.
function own(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; }
  catch { return undefined; }
}

function fields(value, names, valid) {
  const output = {};
  if (!record(value)) return output;
  for (const name of names) {
    const item = own(value, name);
    if (valid(item)) output[name] = item;
  }
  return output;
}

function sanitizeObservations(value) {
  const output = fields(value, OBSERVATIONS, item => typeof item === 'boolean');
  if (!record(value)) return output;
  for (const [name, allowed] of Object.entries(OBSERVATION_ENUMS)) {
    const item = own(value, name);
    if (typeof item === 'string' && allowed.has(item)) output[name] = item;
  }
  return output;
}

function historyEntries(value, droppedHistory, elapsedLimit) {
  const history = [];
  if (Array.isArray(value)) {
    for (let index = 0; index < own(value, 'length'); index++) {
      const entry = own(value, index);
      if (!record(entry)) continue;
      const elapsedMs = own(entry, 'elapsedMs');
      const stage = own(entry, 'stage');
      const reason = own(entry, 'reason');
      const previous = history.at(-1);
      if (!milliseconds(elapsedMs) || elapsedMs > elapsedLimit || elapsedMs < (previous?.elapsedMs ?? 0)
        || !STAGES.has(stage) || !REASONS.has(reason)) continue;
      if (previous?.stage === stage && previous.reason === reason) continue;
      history.push({ elapsedMs, stage, reason });
      if (history.length > 64) { history.shift(); droppedHistory = addDropped(droppedHistory); }
    }
  }
  return { history, droppedHistory };
}

export function sanitizeDeliveryDiagnostics(value) {
  if (!record(value)) return null;
  const sequence = own(value, 'sequence');
  const startedAt = own(value, 'startedAt');
  const updatedAt = own(value, 'updatedAt');
  const state = own(value, 'state');
  const stage = own(value, 'stage');
  const reason = own(value, 'reason');
  if (!uint(sequence) || sequence === 0 || !epoch(startedAt) || !epoch(updatedAt)
    || updatedAt < startedAt || !STATES.has(state) || !STAGES.has(stage)) return null;
  const dropped = own(value, 'droppedHistory');
  return {
    sequence, startedAt, updatedAt, state, stage,
    method: METHODS.has(own(value, 'method')) ? own(value, 'method') : 'none',
    resultChannel: CHANNELS.has(own(value, 'resultChannel')) ? own(value, 'resultChannel') : 'none',
    ...(REASONS.has(reason) ? { reason } : {}),
    counters: fields(own(value, 'counters'), COUNTERS, uint),
    timings: fields(own(value, 'timings'), TIMINGS, milliseconds),
    observations: sanitizeObservations(own(value, 'observations')),
    ...historyEntries(own(value, 'history'), uint(dropped) ? dropped : 0, updatedAt - startedAt),
  };
}

export function createDeliveryTrace(sequence, now = Date.now()) {
  if (!uint(sequence) || sequence === 0) throw new TypeError('Invalid delivery sequence.');
  if (!epoch(now)) throw new TypeError('Invalid delivery clock.');
  return {
    sequence, startedAt: now, updatedAt: now, state: 'running', stage: 'page', reason: 'starting', method: 'none', resultChannel: 'none',
    counters: Object.fromEntries(COUNTERS.map(name => [name, 0])),
    timings: Object.fromEntries(TIMINGS.map(name => [name, 0])), observations: {},
    history: [{ elapsedMs: 0, stage: 'page', reason: 'starting' }], droppedHistory: 0,
  };
}

export function updateDeliveryTrace(trace, patch, now = Date.now()) {
  if (!epoch(now)) throw new TypeError('Invalid delivery clock.');
  const value = sanitizeDeliveryDiagnostics(trace);
  if (!value) return null;
  const previousStage = value.stage;
  const previousUpdatedAt = value.updatedAt;
  const previousElapsed = previousUpdatedAt - value.startedAt;
  let previousStageElapsed = Math.min(value.timings.stageElapsedMs ?? 0, previousElapsed);
  let stageStart = value.history.length;
  while (stageStart > 0 && value.history[stageStart - 1].stage === previousStage) stageStart--;
  if (stageStart < value.history.length) {
    const fromHistory = previousElapsed - value.history[stageStart].elapsedMs;
    previousStageElapsed = stageStart > 0 || value.droppedHistory === 0
      ? fromHistory : Math.max(previousStageElapsed, fromHistory);
  }
  for (const [name, allowed] of [['state', STATES], ['stage', STAGES], ['reason', REASONS], ['method', METHODS], ['resultChannel', CHANNELS]]) {
    const item = own(patch, name);
    if (allowed.has(item)) value[name] = item;
  }
  for (const [name, names, valid] of [['counters', COUNTERS, uint], ['timings', TIMINGS, milliseconds]]) {
    for (const [key, total] of Object.entries(fields(own(patch, name), names, valid))) {
      value[name][key] = Math.max(value[name][key] ?? 0, total);
    }
  }
  Object.assign(value.observations, sanitizeObservations(own(patch, 'observations')));
  value.updatedAt = Math.max(value.updatedAt, now);
  const elapsedMs = value.updatedAt - value.startedAt;
  value.timings.elapsedMs = Math.max(value.timings.elapsedMs ?? 0, elapsedMs);
  // Carry stage duration independently of the capped reason-transition history.
  value.timings.stageElapsedMs = value.stage === previousStage
    ? previousStageElapsed + (value.updatedAt - previousUpdatedAt) : 0;
  const previous = value.history.at(-1);
  const reason = value.reason ?? 'unknown';
  if (previous?.stage !== value.stage || previous.reason !== reason) {
    value.history.push({ elapsedMs, stage: value.stage, reason });
    if (value.history.length > 64) { value.history.shift(); value.droppedHistory = addDropped(value.droppedHistory); }
  }
  return value;
}
