import { createTranslator, initializeLanguage, getLanguage } from './i18n.js';
import runtimeCatalog from './i18n-runtime.js';

const t = createTranslator(runtimeCatalog);

import { BUNDLE_VERSION, DEFAULT_CONFIG, DEFAULT_MEMORY_POLICY, readMemoryPolicy, DEFAULT_DECISION_POLICY, DECISION_REQUEST_TYPES, DECISION_POLICY_OUTCOMES, AGENT_RUNTIME_STATES, readDecisionPolicy, DELIVERY_BEHAVIOR_VERSION, OPTIONAL_SITE_ORIGIN_MAP, normalizeUrl, validateTarget, siteKindFromUrl, isSupportedSiteOrigin, isSameSessionUrlPromotion, readConfig, inferPromptLanguage, resolvedTakeoverPrompt, resolvedApprovalPromptReply, resolvedFullAutoApprovalPromptReply, resolvedFullAutoDecisionReply, currentPrompt, inQuietHours } from './config.js';
import { DEFAULT_BRIDGE_ORIGIN, discoverBridgeOrigin, getDeclaredBridgeHostPattern, getDeclaredBridgeHostPatterns, getSupportedBridgePorts } from './bridge-origin.mjs';
import { pageAction, pageInvocationState, translatePageResult } from './adapter.js';
import { editorCommit } from './editor-commit.js';
import { DELIVERY_LIMIT, createDeliveryTrace, updateDeliveryTrace, sanitizeDeliveryDiagnostics, evictionCounts } from './delivery-diagnostics.js';
import {
  LOG_LIMIT,
  INCIDENT_LOG_LIMIT,
  INCIDENT_DELIVERY_LIMIT,
  PERF_TIMELINE_LIMIT,
  SW_TIMELINE_LIMIT,
  PERF_HOURLY_LIMIT,
  MEMORY_EVENTS_LIMIT,
  LOG_MESSAGE_MAX_CHARS,
  STORAGE_SHED_TOTAL_BYTES,
  STORAGE_SHED_TELEMETRY_BYTES,
  IN_MEMORY_MAP_KEYS,
  STORAGE_BYTE_KEYS,
  ROUTINE_INCIDENT_EVENTS,
  TARGET_CODE_MAP,
  VIS_CODE_MAP,
  MEMORY_EVENT_KIND_MAP,
  MEMORY_ACTION_CODE_MAP,
  createEmptyTelemetryMeta,
  sanitizeTelemetryMeta,
  bucketPromptLen,
  bucketChunkCount,
  bucketChunkSize,
  bucketExecBytes,
  bucketDurationMs,
  incrementHistogram,
  encodePerfTuple,
  encodeSwTuple,
  encodeMemoryEventTuple,
  sanitizePerfTimeline,
  sanitizeSwTimeline,
  sanitizePerfHourly,
  sanitizeMemoryEvents,
  sanitizePerfLatestSummary,
  updatePerfHourly,
  estimateJsonBytes,
  planQuotaShed,
} from './telemetry-store.js';
import { BUNDLED_PROMPT } from './preset.js';
import {
  MAX_PARALLEL_TASKS,
  MAX_CONCURRENT_DISPATCH,
  ORIGIN_STAGGER_MS,
  originFromUrlPure,
  normalizeTaskMap,
  upsertParallelTask,
  removeTaskFromMap,
  findTaskIdForRun,
  findTaskIdForTab,
  selectDueTaskIds,
  pickNextDispatchBatch,
  computeEarliestNextAt,
  shouldKeepAwake,
  computeAggregateBadge,
  sanitizeTaskSummary,
  sortTaskSummaries,
} from './task-pool.js';
/* @cws-device-start */
import { sanitizeNativeBridgeDiagnostic, nativeBridgeEvent, nativeBridgeDedupKey, isDuplicateBridgeDiagnostic } from './native-bridge-diagnostics.js';
import { bindBrowserWake, BROWSER_DEVICE_MESSAGE } from './browser-wake.js';
import { bindAdministratorBrowser, ADMIN_BROWSER_MESSAGE, ADMIN_BROWSER_PAUSE, ADMIN_BROWSER_PAUSE_RECONCILE,
  ADMIN_BROWSER_PAUSE_STATUS, ADMIN_BROWSER_RESTORE } from './admin-browser.js';
import { bindAdministratorControls, ADMIN_CONTROL_MESSAGES } from './admin-control.js';
import { bindInstallationPause } from './admin-installation-pause.js';
import { bindSetupInstallation, SETUP_MESSAGES } from './setup-controller.js';
import { bindCurrentAccountSetup } from './current-account-setup.js';
import { createOfficialBrowserRecovery, OFFICIAL_RECOVERY_ALARM } from './official-browser-recovery.js';

let setupInstallation, currentAccountSetup;
const browserWake = bindBrowserWake(chrome, {
  onPauseIntent: () => {
    currentAccountSetup?.cancelPendingStartup();
    setupInstallation?.cancelAll();
  },
});
const administratorControls = bindAdministratorControls(chrome, {
  prepareObserver: admit => administratorBrowser?.prepareSetupObserver(admit) ?? false,
});
const installationPause = bindInstallationPause(chrome);
const administratorBrowser = bindAdministratorBrowser(chrome, {
  installationPause,
  onPauseIntent: () => {
    administratorControls?.cancelPendingStartup();
    currentAccountSetup?.cancelPendingStartup();
    setupInstallation?.cancelAll();
  },
});
currentAccountSetup = bindCurrentAccountSetup(chrome, {
  wake: browserWake,
  captureGlobalPermit: () => administratorControls?.captureStartupPermit() ?? (() => false),
});
setupInstallation = bindSetupInstallation(chrome, {
  controls: administratorControls,
  currentAccount: currentAccountSetup,
  checkStopSupport: digest => installationPause?.available(digest) ?? false,
  prepareObserver: admit => administratorBrowser?.prepareSetupObserver(admit) ?? false,
});
/* @cws-device-end */

const ALARM_NAME = 'agent-continue-heartbeat';
const TELEMETRY_ALARM = 'ac-telemetry-keepwarm';
const TELEMETRY_FLUSH_INTERVAL_MS = 120_000;
const PERF_PULL_INTERVAL_MS = 120_000;
const MEMORY_POLICY_KEY = 'memoryPolicy';
const MEMORY_WARN_COOLDOWN_MS = 30 * 60_000;
const IDLE_RELOAD_MIN_NEXT_AT_MS = 30_000;
const STORAGE_QUOTA_BYTES = 10_485_760;
const PENDING_START_TTL_MS = 5 * 60_000;
const MAX_PENDING_START_RESERVATIONS = 64;
const RUN_PERMIT_CACHE_CAP = 32;
const UNSUPPORTED_EDITOR_DOCS_CAP = 64;
const UNSUPPORTED_EDITOR_DOCS_TTL_MS = 10 * 60_000;
const TAB_PERF_LATEST_CAP = 64;
const TAB_LAST_ACTIVE_CAP = 64;
const INTENTIONALLY_UNPROTECTED_CAP = 64;
const SLOT_MAP_CAP = 64;
const PERF_STORAGE_KEYS = ['perfTimeline', 'swTimeline', 'perfHourly', 'memoryEvents', 'telemetryMeta', 'perfLatestSummary'];
const TELEMETRY_QUOTA_KEYS = ['logs', 'deliveryDiagnostics', 'incidentLogs', 'incidentDeliveries', 'perfTimeline', 'swTimeline', 'perfHourly', 'memoryEvents', 'telemetryMeta', 'perfLatestSummary', 'activityStats', 'deliveryEvictions', 'diagnosticsHealth'];
const ROUTINE_INCIDENT_EVENT_SET = ROUTINE_INCIDENT_EVENTS instanceof Set
  ? ROUTINE_INCIDENT_EVENTS
  : new Set(Array.isArray(ROUTINE_INCIDENT_EVENTS) ? ROUTINE_INCIDENT_EVENTS : []);
const RECOVERY_VERIFY_ALARM = 'ac-decision-recovery-verify';
const RECOVERY_VERIFY_STEP1_MS = 10_000;
const RECOVERY_VERIFY_STEP2_MS = 25_000;
const BRIDGE_HEAL_ALARM = 'ac-bridge-heal';
const EXT_UPDATE_ALARM = 'ac-ext-update-check';
const EXT_UPDATE_INTERVAL_MIN = 1440;
const EXT_UPDATE_STORAGE_KEY = 'acExtUpdateState';
const EXT_RELEASE_URL_RE = /^https:\/\/github\.com\/Spartina-Technology\/agent-continue\/releases(?:\/tag\/v\d+\.\d+\.\d+|\/latest)?\/?$/i;
const BRIDGE_ORIGIN = DEFAULT_BRIDGE_ORIGIN;
const BRIDGE_HOST_PATTERN = getDeclaredBridgeHostPattern();
const BRIDGE_HEAL_INTERVAL_MIN = 5;
const BRIDGE_REPAIR_COOLDOWN_MS = 15 * 60 * 1000;
let bridgeHealInFlight = false;
let extUpdateCheckInFlight = false;
let extUpdateApplyInFlight = false;
let bridgeClearEpoch = 0;
const DRAFT_CLEAR_MARKER = 'draftClearPending';
const ACTIVATION_MARKER = 'pendingActivationRun';
const PAUSE_MARKER = 'mostRecentPausedRun';
const DOM_INVOCATION = 'activeDomInvocation';
const TASKS_KEY = 'tasks';
const ACTIVE_TASK_ID_KEY = 'activeTaskId';
const RESUME_TASKS_KEY = 'resumeTasks';
const ACTIVE_DOM_INVOCATIONS_KEY = 'activeDomInvocations';
const PENDING_ACTIVATION_RUNS_KEY = 'pendingActivationRuns';
const MOST_RECENT_PAUSED_RUNS_KEY = 'mostRecentPausedRuns';
const SUBMISSION_FENCE_BY_TASK_KEY = 'submissionFenceByTask';
const BROWSER_RESTORED_IDS_KEY = 'browserRestoredLoggedJobIds';
const LAST_SEEN_WHATS_NEW_KEY = 'acLastSeenWhatsNewVersion';
const DRAFT_VERSION_KEY = 'draftVersion';
const UNKNOWN_RECOVERY_VERSION = 1;
const RETRY_MS = 60_000;
const FAST_RETRY_MS = 30_000;
const takeoverCapReached = job => job?.fullAutoApproval !== true && job?.unlimitedTakeover !== true && (job?.consecutiveTakeoverReplies || 0) >= 3;
const takeoverTargetAllowed = job => targetKindFromUrl(job?.url) === 'dot';
const decisionTargetAllowed = job => {
  const kind = targetKindFromUrl(job?.url);
  return ['dot', 'chatgpt', 'gemini', 'claude'].includes(kind);
};
const takeoverReplyTextForJob = (job, assistantLang = undefined) => {
  const jobWithLang = assistantLang !== undefined ? { ...job, pendingTakeoverLanguage: assistantLang ?? null } : job;
  const lang = effectiveTakeoverLanguage(jobWithLang);
  if (job?.pendingTakeoverKind === 'decision-still-blocked' || job?.pendingTakeoverKind === 'decision-selected') return resolvedFullAutoDecisionReply(lang);
  if (job?.pendingTakeoverKind === 'approval-prompt') {
    return job.fullAutoApproval === true ? resolvedFullAutoApprovalPromptReply(lang) : resolvedApprovalPromptReply(lang);
  }
  return resolvedTakeoverPrompt(jobWithLang, lang);
};
const decisionStillBlockedToken = res => {
  if (typeof res?.decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(res.decisionFingerprint)) {
    return `decision-fp:${res.decisionFingerprint}`;
  }
  return approvalFallbackToken(res);
};
const PAGE_PERF_KEYS = ['longTasks', 'maxLongTaskMs', 'scanCount', 'scanMsMax', 'scanMsP95'];
const PAGE_PERF_OPTIONAL_KEYS = ['heapUsedMb', 'heapPeakMb'];
function sanitizePagePerfSample(raw) {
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
function fullAutoHoldHumanState(current, result, code, message, now = Date.now()) {
  const requestType = DECISION_REQUEST_TYPES.includes(result?.requestType) ? result.requestType
    : code === 'captcha-required' ? 'captcha-or-2fa'
    : (code === 'oauth-required' || code === 'session-expired') ? 'oauth-or-login'
    : 'ambiguous-decision';
  const fp = typeof result?.decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(result.decisionFingerprint)
    ? result.decisionFingerprint : null;
  const holdKey = fp || (typeof result?.takeoverAssistantToken === 'string' && result.takeoverAssistantToken.trim()
    ? result.takeoverAssistantToken.trim().slice(0, 200) : code);
  const shouldLog = current?.lastHeldHumanKey !== holdKey || current?.agentStatus?.state !== 'waiting-human';
  const next = {
    ...current,
    enabled: true,
    phase: 'idle',
    runKind: null,
    preDispatch: undefined,
    pendingTakeoverToken: undefined,
    pendingTakeoverLanguage: undefined,
    pendingTakeoverTrigger: undefined,
    pendingTakeoverKind: undefined,
    pendingRecovery: undefined,
    runDeadline: null,
    nextAt: now + current.intervalMinutes * 60_000,
    needsAttention: true,
    lastResult: result?.status || 'busy',
    lastDiagnosticCode: code,
    lastHeldHumanKey: holdKey,
    agentStatus: makeAgentStatus({
      state: 'waiting-human',
      requestType,
      policyOutcome: 'blocked-safety-guard',
      decisionFingerprint: fp,
      recoveryStep: 0,
    }, current?.agentStatus, now),
    statusText: message,
  };
  return { next, shouldLog };
}
async function holdUnknownLocked(job, message, diagnostic = null, now = Date.now(), extraJobFields = {}) {
  const isChunkFailure = job?.fullAutoApproval === true
    && (diagnostic?.code === 'chunk-mismatch' || diagnostic?.code === 'chunk-unconfirmed');
  let backoffMs = job.intervalMinutes * 60_000;
  if (isChunkFailure) {
    const count = (chunkFailureStreaks.get(job.id) || 0) + 1;
    chunkFailureStreaks.set(job.id, count);
    const stepMs = [60_000, 300_000, 900_000][Math.min(count - 1, 2)];
    backoffMs = Math.max(backoffMs, stepMs);
  }
  const held = {
    ...job,
    ...extraJobFields,
    enabled: true,
    phase: 'idle',
    runKind: null,
    preDispatch: undefined,
    pendingTakeoverToken: undefined,
    pendingTakeoverLanguage: undefined,
    pendingTakeoverTrigger: undefined,
    pendingTakeoverKind: undefined,
    pendingRecovery: undefined,
    runId: token(),
    runDeadline: null,
    unknownCount: (job.unknownCount || 0) + 1,
    awaitingReply: false,
    manualSubmissionPending: false,
    needsAttention: false,
    lastResult: 'unknown',
    lastDiagnosticCode: diagnostic?.code ?? job.lastDiagnosticCode ?? null,
    nextAt: now + backoffMs,
    agentStatus: makeAgentStatus({ state: 'unknown', recoveryStep: 0 }, job.agentStatus, now),
    statusText: message,
  };
  await setJob(held, held.id);
  await syncAlarm(held);
  await recordActivityEvent('unconfirmed', message, diagnostic);
  await updateBadge(held);
  return held;
}
const approvalFallbackToken = res => {
  if (typeof res?.takeoverAssistantToken === 'string' && res.takeoverAssistantToken.trim()) {
    return res.takeoverAssistantToken.trim().slice(0, 500);
  }
  if (typeof res?.decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(res.decisionFingerprint)) {
    return `approval-fp:${res.decisionFingerprint}`;
  }
  if (typeof res?.assistantToken === 'string' && res.assistantToken.trim()) {
    return `approval-msg:${res.assistantToken.trim().slice(0, 480)}`;
  }
  return null;
};
const canUseApprovalPromptFallback = (job, result) => Boolean(
  job?.enabled
  && decisionTargetAllowed(job)
  && (job.fullAutoApproval === true || (job.autoAllow === true && job.autoAllowPromptFallback === true))
  && result?.status === 'blocked'
  && result?.diagnosticCode === 'approval-unclickable'
  && job.runKind !== 'takeover-reply'
);
const lastDialogPingAt = new Map();
// Finite MAIN-command admission permits; never a total send-wait deadline.
const EXECUTION_MS = 20_000;
const RESULT_STATUSES = new Set(['ready', 'sent', 'manual-sent', 'busy', 'draft', 'done', 'blocked', 'cancelled', 'unknown', 'error']);
const pendingPageResults = new Map();
const revokedRuns = new Set();
const MAX_REVOKED_RUNS = 256;
function addRevokedRun(runId) {
  if (typeof runId !== 'string' || !runId) return;
  bumpTaskStateEpoch();
  runPermitCache.delete(runId);
  revokedRuns.delete(runId);
  revokedRuns.add(runId);
  if (revokedRuns.size > MAX_REVOKED_RUNS) {
    const removeCount = revokedRuns.size - 128;
    let removed = 0;
    for (const oldest of revokedRuns) {
      revokedRuns.delete(oldest);
      if (++removed >= removeCount) break;
    }
  }
}
const runWaiters = new Map();
const VERIFIED_TOP_DOCS_KEY = 'verifiedTopDocuments';
const verifiedTopDocuments = new Map();
function sameOriginUrl(a, b) {
  try { return new URL(a).origin === new URL(b).origin; }
  catch { return false; }
}
function persistVerifiedTopDocuments() {
  try {
    const entries = [...verifiedTopDocuments.entries()].slice(-20);
    Promise.resolve(chrome.storage?.session?.set?.({
      [VERIFIED_TOP_DOCS_KEY]: Object.fromEntries(entries),
    })).catch(() => undefined);
  } catch {}
}
function recordVerifiedTopDocument(tabId, url, framesOrFrame) {
  if (!Number.isInteger(tabId) || typeof url !== 'string' || !url) return;
  const top = Array.isArray(framesOrFrame)
    ? (framesOrFrame.find(item => item?.frameId === 0) ?? framesOrFrame[0])
    : framesOrFrame;
  const documentId = typeof top?.documentId === 'string' && top.documentId ? top.documentId : null;
  if (!documentId) return;
  const existing = verifiedTopDocuments.get(tabId);
  const nextUrl = (existing && existing.documentId === documentId && isSameSessionUrlPromotion(url, existing.url))
    ? existing.url
    : url;
  verifiedTopDocuments.delete(tabId);
  verifiedTopDocuments.set(tabId, { url: nextUrl, documentId });
  while (verifiedTopDocuments.size > 20) verifiedTopDocuments.delete(verifiedTopDocuments.keys().next().value);
  persistVerifiedTopDocuments();
}
function promoteInFlightRunState(job, promotedUrl) {
  if (!job || typeof promotedUrl !== 'string' || !promotedUrl) return;
  if (job.runId) runPermitCache.delete(job.runId);
  const seenDeliveries = new Set();
  for (const pending of pendingPageResults.values()) {
    const matchesRun = pending.runId === job.runId
      || (pending.delivery && pending.delivery.runId === job.runId);
    if (!matchesRun || pending.tabId !== job.tabId) continue;
    if (pending.url === job.url || isSameSessionUrlPromotion(pending.url, promotedUrl)) {
      pending.url = promotedUrl;
      if (pending.runId) runPermitCache.delete(pending.runId);
    }
    if (pending.delivery && !seenDeliveries.has(pending.delivery)) {
      seenDeliveries.add(pending.delivery);
      if (Array.isArray(pending.delivery.retired)) {
        for (const retired of pending.delivery.retired) {
          if (retired && retired.tabId === job.tabId
              && (retired.url === job.url || isSameSessionUrlPromotion(retired.url, promotedUrl))) {
            retired.url = promotedUrl;
            if (retired.runId) runPermitCache.delete(retired.runId);
          }
        }
      }
    }
  }
  const prevVerified = verifiedTopDocuments.get(job.tabId);
  if (prevVerified && (prevVerified.url === job.url || isSameSessionUrlPromotion(prevVerified.url, promotedUrl))) {
    verifiedTopDocuments.set(job.tabId, { url: promotedUrl, documentId: prevVerified.documentId });
    persistVerifiedTopDocuments();
  }
}
function clearVerifiedTopDocument(tabId) {
  if (verifiedTopDocuments.delete(tabId)) persistVerifiedTopDocuments();
}
function hydrateVerifiedTopDocumentsFromObject(saved) {
  try {
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [rawId, entry] of Object.entries(saved)) {
      const tabId = Number(rawId);
      if (Number.isInteger(tabId) && typeof entry?.url === 'string' && entry.url
          && typeof entry?.documentId === 'string' && entry.documentId
          && !verifiedTopDocuments.has(tabId)) {
        verifiedTopDocuments.set(tabId, { url: entry.url, documentId: entry.documentId });
      }
    }
  } catch {}
}
function senderMatchesTarget(sender, expectedTabId, expectedUrl, expectedDocumentId = undefined) {
  if (!sender || sender.id !== chrome.runtime.id || sender.frameId !== 0) return false;
  if (sender.tab?.id !== expectedTabId) return false;
  if (expectedDocumentId && sender.documentId !== expectedDocumentId) return false;
  const docId = typeof sender.documentId === 'string' && sender.documentId ? sender.documentId : null;
  const verified = docId ? verifiedTopDocuments.get(expectedTabId) : null;
  const hasTabUrl = typeof sender.tab?.url === 'string' && Boolean(sender.tab.url);
  const tabUrl = hasTabUrl ? normalizeUrl(sender.tab.url) : '';
  const tabUrlPromoted = hasTabUrl && tabUrl !== expectedUrl && isSameSessionUrlPromotion(expectedUrl, tabUrl);
  const tabUrlPrePromotion = hasTabUrl && tabUrl !== expectedUrl && isSameSessionUrlPromotion(tabUrl, expectedUrl);
  if (hasTabUrl && tabUrl !== expectedUrl) {
    if (!tabUrlPromoted && !tabUrlPrePromotion) return false;
    if (!docId || !verified || verified.documentId !== docId) return false;
    if (!sameOriginUrl(tabUrl, expectedUrl)) return false;
    if (tabUrlPromoted) {
      // Allow pre-onUpdated promoted sender.tab.url ONLY with matching verified
      // documentId and same origin.
      if (verified.url !== expectedUrl && verified.url !== tabUrl) return false;
    } else {
      // Allow frozen pre-promotion sender.tab.url (e.g. across waitRun/commitRun
      // awaits) ONLY when verifiedTopDocuments already promoted to expectedUrl.
      if (verified.url !== expectedUrl) return false;
    }
  }
  const senderUrl = typeof sender.url === 'string' && sender.url ? normalizeUrl(sender.url) : '';
  if (!senderUrl) return hasTabUrl && (tabUrl === expectedUrl || tabUrlPromoted || tabUrlPrePromotion);
  if (senderUrl === expectedUrl) return true;
  if (tabUrlPromoted && senderUrl === tabUrl) return true;
  // After client-side SPA pushState/replaceState, Chromium/Edge/Firefox keep
  // MessageSender.url at the initial document URL while tab.url and location
  // advance. Accept that same-origin mismatch only for an exact documentId
  // previously verified by top-frame scripting on this tab and target URL.
  if (!sameOriginUrl(senderUrl, expectedUrl)) return false;
  if (!docId || !verified || verified.documentId !== docId) return false;
  return verified.url === expectedUrl || (tabUrlPromoted && verified.url === tabUrl);
}
function wakeRunWaiters(runId) {
  const waiters = runWaiters.get(runId);
  if (!waiters) return;
  runWaiters.delete(runId);
  for (const wake of waiters) wake();
}
let stateQueue = Promise.resolve();
let globalEpoch = 0;
let intentVersion = 0;
function bumpGlobalEpoch() {
  globalEpoch += 1;
  intentVersion = globalEpoch;
  return globalEpoch;
}
const intentVersionByTask = new Map();
const pendingStopIntentsByTask = new Map();
const failedStopVersionByTask = new Map();
const pendingStartReservationByTask = new Map();
function prunePendingStartReservations(now = Date.now()) {
  for (const [key, entry] of pendingStartReservationByTask) {
    if (!entry || !Number.isFinite(entry.createdAt) || now - entry.createdAt >= PENDING_START_TTL_MS) {
      pendingStartReservationByTask.delete(key);
    }
  }
  while (pendingStartReservationByTask.size > MAX_PENDING_START_RESERVATIONS) {
    pendingStartReservationByTask.delete(pendingStartReservationByTask.keys().next().value);
  }
}
const pendingRunIds = new Map();
const recoveryVerifyByTask = new Map();
const inFlightTaskIds = new Set();
const lastOriginDispatchAt = new Map();
let cachedMemoryPolicy = { ...DEFAULT_MEMORY_POLICY };
let taskStateEpoch = 0;
function bumpTaskStateEpoch({ clearCache = false } = {}) {
  taskStateEpoch += 1;
  if (clearCache) runPermitCache.clear();
}
const runPermitCache = new Map();
const unsupportedEditorDocs = new Map();
const tabPerfLatest = new Map();
const tabPerfPrevCounters = new Map();
const tabSlotMap = new Map();
let nextSlotIdx = 0;
const tabLastActiveAt = new Map();
const intentionallyUnprotectedTabs = new Set();
const tabHeapBreachStreaks = new Map();
const tabDomBreachStreaks = new Map();
const lastIdleReloadAt = new Map();
const lastMemWarnAt = new Map();
const lastReloadSkippedAt = new Map();
let lastLocalRecoveryAt = 0;
const LOCAL_RECOVERY_STAGGER_MS = 6_000;
const BRIDGE_LEASE_NEG_CACHE_MS = 15_000;
let cachedLeaseBridgeOrigin = null;
let cachedLeaseBridgeFailUntil = 0;
const swStartedAt = Date.now();
let swBootCount = 1;
let swBootReason = 'wake';
let lastPerfPullAt = 0;
let lastTelemetryFlushAt = 0;
let telemetryDirty = false;
let perfLatestSummaryDirty = false;
let telemetryDirtySeq = 0;
let perfSummaryDirtySeq = 0;
let telemetryEpoch = 0;
let telemetryFlushInFlight = null;
let telemetryClearInFlight = Promise.resolve();
let telemetryInFlightDirtySeq = -1;
let telemetryFlushFollowUp = null;
let telemetryFlushFollowUpEpoch = -1;
const TELEMETRY_RUNTIME_STATE_KEY = 'acTelemetryState';
function markTelemetryDirty() { telemetryDirty = true; telemetryDirtySeq += 1; }
function markPerfSummaryDirty() { perfLatestSummaryDirty = true; perfSummaryDirtySeq += 1; }
let telemetryPerfTimeline = [];
let telemetrySwTimeline = [];
let telemetryPerfHourly = [];
let telemetryMemoryEvents = [];
let telemetryMeta = createEmptyTelemetryMeta(swStartedAt, 1, 'wake');
let cachedPerfLatestSummary = null;
let lastMeasuredStorageBytesTotal = 0;
let lastExecScriptTotalCalls = 0;
let lastExecScriptTotalErrs = 0;
let lastExecScriptIntervalMaxMs = 0;
let transactQueueCount = 0;
let transactWaitPeak = 0;
let lastLockWaitMaxMs = 0;
let concurrentDispatchPeak = 0;
function setBoundedMap(map, key, value, cap = 64) {
  map.delete(key);
  map.set(key, value);
  while (map.size > cap) map.delete(map.keys().next().value);
}
function addBoundedSet(set, value, cap = 64) {
  set.delete(value);
  set.add(value);
  while (set.size > cap) set.delete(set.values().next().value);
}
function touchTabActivity(tabId, now = Date.now()) {
  if (!Number.isInteger(tabId)) return;
  setBoundedMap(tabLastActiveAt, tabId, now, TAB_LAST_ACTIVE_CAP);
}
function getOrAssignSlotIdx(tabId) {
  if (!Number.isInteger(tabId)) return 0;
  if (tabSlotMap.has(tabId)) return tabSlotMap.get(tabId);
  const idx = nextSlotIdx++;
  setBoundedMap(tabSlotMap, tabId, idx, SLOT_MAP_CAP);
  return idx;
}
function pruneUnsupportedEditorDocsForTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  const prefix = `${tabId}:`;
  for (const key of [...unsupportedEditorDocs.keys()]) {
    if (key.startsWith(prefix)) unsupportedEditorDocs.delete(key);
  }
}
function isUnsupportedEditorDocCached(tabId, documentId, url, now = Date.now()) {
  if (!Number.isInteger(tabId) || typeof documentId !== 'string' || !documentId || siteKindFromUrl(url) !== 'dot') {
    return false;
  }
  const key = `${tabId}:${documentId}`;
  const ts = unsupportedEditorDocs.get(key);
  if (!Number.isFinite(ts)) return false;
  if (now - ts >= UNSUPPORTED_EDITOR_DOCS_TTL_MS) {
    unsupportedEditorDocs.delete(key);
    return false;
  }
  unsupportedEditorDocs.delete(key);
  unsupportedEditorDocs.set(key, ts);
  return true;
}
function cacheUnsupportedEditorDoc(tabId, documentId, url, prepared, now = Date.now()) {
  if (typeof documentId !== 'string' || !documentId || !Number.isInteger(tabId)) return;
  if (siteKindFromUrl(url) !== 'dot') return;
  if (prepared?.supported !== false || prepared?.dispatched !== false
      || prepared?.code !== 'unsupported-view'
      || prepared?.reasonDetail !== 'no-prosemirror-view'
      || prepared?.modelCommitKind !== 'unsupported') return;
  setBoundedMap(unsupportedEditorDocs, `${tabId}:${documentId}`, now, UNSUPPORTED_EDITOR_DOCS_CAP);
}
function clearRunPermitCacheForTask(taskId) {
  if (!taskId) return;
  for (const [runId, entry] of runPermitCache) {
    if (entry?.taskId === taskId) runPermitCache.delete(runId);
  }
}
function bumpHist(hist, bucket) {
  if (!hist || typeof hist !== 'object') return hist;
  const updated = incrementHistogram(hist, bucket);
  return updated && typeof updated === 'object' ? updated : hist;
}
function ensureTelemetryMetaBuckets() {
  if (!telemetryMeta || typeof telemetryMeta !== 'object') telemetryMeta = createEmptyTelemetryMeta(swStartedAt, swBootCount, swBootReason);
  if (!telemetryMeta.executeScript || typeof telemetryMeta.executeScript !== 'object') {
    telemetryMeta.executeScript = { calls: 0, errs: 0, argBytesHist: {}, resBytesHist: {}, msHist: {} };
  }
  telemetryMeta.executeScript.calls = Number.isSafeInteger(telemetryMeta.executeScript.calls) ? telemetryMeta.executeScript.calls : 0;
  telemetryMeta.executeScript.errs = Number.isSafeInteger(telemetryMeta.executeScript.errs) ? telemetryMeta.executeScript.errs : 0;
  telemetryMeta.executeScript.argBytesHist ||= {};
  telemetryMeta.executeScript.resBytesHist ||= {};
  telemetryMeta.executeScript.msHist ||= {};
  telemetryMeta.promptLenHist ||= {};
  telemetryMeta.chunkCountHist ||= {};
  telemetryMeta.chunkSizeHist ||= {};
  telemetryMeta.tabLifecycle ||= { keepWarmAcquired: 0, keepWarmReleased: 0, discarded: 0, frozen: 0, memWarns: 0, memReloads: 0, memReloadSkipped: 0 };
  telemetryMeta.contention ||= { transactCalls: 0, transactPeak: 0, transactMaxMs: 0, lockWaitMaxMs: 0, originStaggerWaits: 0, runPermitHits: 0, runPermitMisses: 0, editorCommitSkips: 0, lockWaitMsHist: {}, originStaggerWaitMsHist: {} };
  telemetryMeta.contention.lockWaitMsHist ||= {};
  telemetryMeta.contention.originStaggerWaitMsHist ||= {};
  telemetryMeta.storageBytesByKey ||= {};
  telemetryMeta.inMemoryMapSizes ||= {};
  telemetryMeta.shedCount = Number.isSafeInteger(telemetryMeta.shedCount) ? telemetryMeta.shedCount : 0;
  return telemetryMeta;
}
function safeEstimateBytes(value) {
  try {
    const est = estimateJsonBytes(value);
    return Number.isSafeInteger(est) && est >= 0 ? est : 0;
  } catch {
    return 0;
  }
}
function recordMemoryEvent(kind, jobOrTab, action, extra = {}, now = Date.now()) {
  const meta = ensureTelemetryMetaBuckets();
  const tabId = Number.isInteger(jobOrTab?.tabId) ? jobOrTab.tabId : (Number.isInteger(jobOrTab) ? jobOrTab : null);
  const url = typeof jobOrTab?.url === 'string' ? jobOrTab.url : '';
  const targetKind = extra.targetKind || targetKindFromUrl(url) || '';
  const kindCode = MEMORY_EVENT_KIND_MAP?.[kind] ?? 0;
  const actionCode = MEMORY_ACTION_CODE_MAP?.[action] ?? 0;
  const targetCode = TARGET_CODE_MAP?.[targetKind] ?? 0;
  const slotIdx = tabId !== null ? getOrAssignSlotIdx(tabId) : 0;
  const tuple = encodeMemoryEventTuple({
    at: now,
    kindCode,
    slotIdx,
    targetCode,
    heapUsedMb: Number.isFinite(extra.heapUsedMb) ? Math.max(0, Math.round(extra.heapUsedMb)) : null,
    heapLimitMb: Number.isFinite(extra.heapLimitMb) ? Math.max(0, Math.round(extra.heapLimitMb)) : null,
    domNodes: Number.isFinite(extra.domNodes) ? Math.max(0, Math.round(extra.domNodes)) : null,
    actionCode,
  });
  if (tuple) {
    telemetryMemoryEvents.push(tuple);
    if (telemetryMemoryEvents.length > MEMORY_EVENTS_LIMIT) {
      telemetryMemoryEvents = telemetryMemoryEvents.slice(-MEMORY_EVENTS_LIMIT);
    }
  }
  meta.swUptimeMs = Math.max(0, now - swStartedAt);
  markTelemetryDirty();
}
function bumpPerfHourly(patch, now = Date.now(), duringFlush = false) {
  try {
    const next = updatePerfHourly(telemetryPerfHourly, now, patch);
    if (Array.isArray(next)) telemetryPerfHourly = next.slice(-PERF_HOURLY_LIMIT);
  } catch { /* Telemetry never delays task execution. */ }
  if (!duringFlush) markTelemetryDirty();
}
function collectInMemoryMapSizes() {
  const counts = {
    lastDialogPingAt: lastDialogPingAt.size,
    pendingPageResults: pendingPageResults.size,
    revokedRuns: revokedRuns.size,
    runWaiters: runWaiters.size,
    verifiedTopDocuments: verifiedTopDocuments.size,
    pendingStopIntentsByTask: pendingStopIntentsByTask.size,
    pendingRunIds: pendingRunIds.size,
    recoveryVerifyByTask: recoveryVerifyByTask.size,
    inFlightTaskIds: inFlightTaskIds.size,
    lastOriginDispatchAt: lastOriginDispatchAt.size,
    activeKeepWarmTabs: activeKeepWarmTabs.size,
    desiredKeepWarmTabs: desiredKeepWarmTabs.size,
    autoDiscardProtectAt: autoDiscardProtectAt.size,
    pendingDiscardWakeTabIds: pendingDiscardWakeTabIds.size,
    orphanWakeAttempts: orphanWakeAttempts.size,
    spaRebindTimers: spaRebindTimers.size,
    unboundTabRetries: unboundTabRetries.size,
    chunkFailureStreaks: chunkFailureStreaks.size,
    /* @cws-device-start */
    nativeBridgeDiagnosticTimes: nativeBridgeDiagnosticTimes.size,
    /* @cws-device-end */
    exceptionDedupMap: exceptionDedupMap.size,
    diagnosticSnapshots: diagnosticSnapshots.size,
    activityEvents: activityEvents.length,
    incidentStatsEvents: incidentStatsEvents.length,
    tabPerfLatest: tabPerfLatest.size,
    runPermitCache: runPermitCache.size,
    unsupportedEditorDocs: unsupportedEditorDocs.size,
    tabHeapBreachStreaks: tabHeapBreachStreaks.size,
    tabDomBreachStreaks: tabDomBreachStreaks.size,
    lastIdleReloadAt: lastIdleReloadAt.size,
    intentionallyUnprotectedTabs: intentionallyUnprotectedTabs.size,
    pendingStartReservationByTask: pendingStartReservationByTask.size,
    intentVersionByTask: intentVersionByTask.size,
    failedStopVersionByTask: failedStopVersionByTask.size,
  };
  const out = {};
  let total = 0;
  for (const key of IN_MEMORY_MAP_KEYS) {
    const val = Number.isSafeInteger(counts[key]) && counts[key] >= 0 ? counts[key] : 0;
    out[key] = val;
    total += val;
  }
  return { out, total };
}
async function instrumentedExecuteScript(details) {
  const meta = ensureTelemetryMetaBuckets();
  const startedAt = Date.now();
  const argBytes = Array.isArray(details?.args) ? safeEstimateBytes(details.args) : 0;
  meta.executeScript.calls += 1;
  meta.executeScript.argBytesHist = bumpHist(meta.executeScript.argBytesHist, bucketExecBytes(argBytes));
  markTelemetryDirty();
  try {
    const res = await chrome.scripting.executeScript(details);
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const resSample = Array.isArray(res) ? (res.find(f => f?.frameId === 0)?.result ?? res[0]?.result ?? null) : null;
    const resBytes = resSample !== null ? safeEstimateBytes(resSample) : 0;
    meta.executeScript.resBytesHist = bumpHist(meta.executeScript.resBytesHist, bucketExecBytes(resBytes));
    meta.executeScript.msHist = bumpHist(meta.executeScript.msHist, bucketDurationMs(elapsedMs));
    if (elapsedMs > lastExecScriptIntervalMaxMs) lastExecScriptIntervalMaxMs = elapsedMs;
    return res;
  } catch (err) {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    meta.executeScript.errs += 1;
    meta.executeScript.msHist = bumpHist(meta.executeScript.msHist, bucketDurationMs(elapsedMs));
    if (elapsedMs > lastExecScriptIntervalMaxMs) lastExecScriptIntervalMaxMs = elapsedMs;
    throw err;
  } finally {
    if (meta === telemetryMeta) markTelemetryDirty();
  }
}
function recordAdapterTelemetry(telemetry) {
  if (!telemetry || typeof telemetry !== 'object' || Array.isArray(telemetry)) return;
  const meta = ensureTelemetryMetaBuckets();
  const promptLen = telemetry.promptLen;
  const chunkCount = telemetry.chunkCount;
  const maxChunkSize = Number.isSafeInteger(telemetry.maxChunkSize) ? telemetry.maxChunkSize : telemetry.chunkSize;
  if (Number.isSafeInteger(promptLen) && promptLen >= 0) {
    meta.promptLenHist = bumpHist(meta.promptLenHist, bucketPromptLen(promptLen));
    markTelemetryDirty();
  }
  if (Number.isSafeInteger(chunkCount) && chunkCount >= 0) {
    meta.chunkCountHist = bumpHist(meta.chunkCountHist, bucketChunkCount(chunkCount));
    markTelemetryDirty();
  }
  if (Number.isSafeInteger(maxChunkSize) && maxChunkSize >= 0) {
    meta.chunkSizeHist = bumpHist(meta.chunkSizeHist, bucketChunkSize(maxChunkSize));
    markTelemetryDirty();
  }
}
function clearTabMemoryTracking(tabId) {
  if (!Number.isInteger(tabId)) return;
  tabPerfLatest.delete(tabId);
  tabPerfPrevCounters.delete(tabId);
  tabSlotMap.delete(tabId);
  tabLastActiveAt.delete(tabId);
  intentionallyUnprotectedTabs.delete(tabId);
  tabHeapBreachStreaks.delete(tabId);
  tabDomBreachStreaks.delete(tabId);
  lastIdleReloadAt.delete(tabId);
  lastMemWarnAt.delete(tabId);
  lastReloadSkippedAt.delete(tabId);
  pruneUnsupportedEditorDocsForTab(tabId);
}
function lastTabActivityAt(job) {
  const fromTab = Number.isInteger(job?.tabId) ? (tabLastActiveAt.get(job.tabId) || 0) : 0;
  return Math.max(
    Number.isFinite(job?.createdAt) ? job.createdAt : 0,
    Number.isFinite(job?.lastRunAt) ? job.lastRunAt : 0,
    fromTab,
  );
}
function shouldProtectTabNow(job, policy = cachedMemoryPolicy, now = Date.now()) {
  if (!job?.enabled || job.preventDiscard === false) {
    return { keepWarm: false, preventDiscard: false };
  }
  const mode = policy?.keepWarmMode || DEFAULT_MEMORY_POLICY.keepWarmMode;
  if (mode === 'always') {
    return { keepWarm: true, preventDiscard: true };
  }
  if (mode === 'off') {
    return {
      keepWarm: false,
      preventDiscard: job.phase === 'sending' || inFlightTaskIds.has(job.id),
    };
  }
  const idleLimit = Number.isSafeInteger(policy?.autoReleaseKeepWarmOnIdleMs)
    ? policy.autoReleaseKeepWarmOnIdleMs
    : DEFAULT_MEMORY_POLICY.autoReleaseKeepWarmOnIdleMs;
  const active = job.phase === 'sending'
    || inFlightTaskIds.has(job.id)
    || job.awaitingReply === true
    || job.manualSubmissionPending === true
    || Boolean(job.pendingRecovery)
    || (now - lastTabActivityAt(job)) < idleLimit;
  return { keepWarm: active, preventDiscard: active };
}
function sanitizePerfPingSample(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const numOrNull = (val, max = 100_000_000) => Number.isFinite(val) && val >= 0 ? Math.min(max, val) : null;
  const intOrNull = (val, max = 100_000_000) => Number.isSafeInteger(val) && val >= 0 ? Math.min(max, val) : null;
  const boolStrict = val => typeof val === 'boolean' ? val : null;
  return {
    heapUsedMb: numOrNull(raw.heapUsedMb, 1_000_000),
    heapTotalMb: numOrNull(raw.heapTotalMb, 1_000_000),
    heapLimitMb: numOrNull(raw.heapLimitMb, 1_000_000),
    domNodes: intOrNull(raw.domNodes),
    turns: intOrNull(raw.turns, 1_000_000),
    iframes: intOrNull(raw.iframes, 100_000),
    svgs: intOrNull(raw.svgs, 1_000_000),
    canvases: intOrNull(raw.canvases, 100_000),
    styleSheets: intOrNull(raw.styleSheets, 100_000),
    longTasks: intOrNull(raw.longTasks) ?? 0,
    maxLongTaskMs: intOrNull(raw.maxLongTaskMs) ?? 0,
    scanCount: intOrNull(raw.scanCount) ?? 0,
    scanMsMax: intOrNull(raw.scanMsMax) ?? 0,
    scanMsP95: intOrNull(raw.scanMsP95) ?? 0,
    scanSkippedHidden: intOrNull(raw.scanSkippedHidden) ?? 0,
    scanErrors: intOrNull(raw.scanErrors) ?? 0,
    mutRecTotal: intOrNull(raw.mutRecTotal) ?? 0,
    mutIgnTotal: intOrNull(raw.mutIgnTotal) ?? 0,
    visibilityState: ['visible', 'hidden', 'prerender', 'unknown'].includes(raw.visibilityState) ? raw.visibilityState : 'unknown',
    keepWarmHeld: raw.keepWarmHeld === true,
    extListeners: intOrNull(raw.extListeners, 100_000) ?? 0,
    viewportBucket: ['xs', 'sm', 'md', 'lg', 'xl'].includes(raw.viewportBucket) ? raw.viewportBucket : null,
    dprBucket: [1, 1.5, 2, 3].includes(raw.dprBucket) ? raw.dprBucket : null,
    heapPeakMb: numOrNull(raw.heapPeakMb, 1_000_000),
    composerHasDraft: boolStrict(raw.composerHasDraft),
    assistantBusy: boolStrict(raw.assistantBusy),
    modalOpen: boolStrict(raw.modalOpen),
  };
}
async function measureStorageUsage() {
  const meta = ensureTelemetryMetaBuckets();
  let totalBytes = 0;
  const byKey = {};
  if (typeof chrome.storage?.local?.getBytesInUse === 'function') {
    try {
      const measuredTotal = await chrome.storage.local.getBytesInUse(null);
      if (Number.isSafeInteger(measuredTotal) && measuredTotal >= 0) totalBytes = measuredTotal;
    } catch { /* fallback below */ }
    for (const key of STORAGE_BYTE_KEYS) {
      try {
        const keyBytes = await chrome.storage.local.getBytesInUse(key);
        if (Number.isSafeInteger(keyBytes) && keyBytes >= 0) byKey[key] = keyBytes;
      } catch { /* ignore */ }
    }
  }
  // getBytesInUse already measured most keys; don't clone the history to count it again.
  const missing = STORAGE_BYTE_KEYS.filter(key => byKey[key] === undefined);
  const snapshot = missing.length ? await chrome.storage.local.get(missing).catch(() => ({})) : {};
  for (const key of missing) {
    byKey[key] = Object.hasOwn(snapshot, key) ? safeEstimateBytes(snapshot[key]) : 0;
  }
  if (!totalBytes) {
    totalBytes = Object.values(byKey).reduce((sum, n) => sum + (Number.isSafeInteger(n) ? n : 0), 0);
  }
  const telemetryBytes = TELEMETRY_QUOTA_KEYS.reduce((sum, key) => sum + (byKey[key] || 0), 0);
  if (totalBytes > STORAGE_SHED_TOTAL_BYTES || telemetryBytes > STORAGE_SHED_TELEMETRY_BYTES) {
    const needed = ['logs', 'deliveryDiagnostics'].filter(key => !missing.includes(key));
    if (needed.length) Object.assign(snapshot, await chrome.storage.local.get(needed).catch(() => ({})));
  }
  meta.storageBytesTotal = totalBytes;
  meta.storageBytesByKey = byKey;
  lastMeasuredStorageBytesTotal = totalBytes;
  return { totalBytes, telemetryBytes, byKey, snapshot };
}
async function flushTelemetryIfDirty({ force = false } = {}) {
  if (telemetryFlushInFlight) {
    if (force && telemetryDirty && telemetryDirtySeq !== telemetryInFlightDirtySeq) {
      if (!telemetryFlushFollowUp || telemetryFlushFollowUpEpoch !== telemetryEpoch) {
        const prevInFlight = telemetryFlushInFlight;
        const prevDirtySeq = telemetryInFlightDirtySeq;
        const queuedEpoch = telemetryEpoch;
        telemetryFlushFollowUpEpoch = queuedEpoch;
        const followUp = prevInFlight
          .catch(() => undefined)
          .then(() => {
            if (telemetryFlushFollowUp === followUp) {
              telemetryFlushFollowUp = null;
              telemetryFlushFollowUpEpoch = -1;
            }
            if (telemetryDirty && telemetryEpoch === queuedEpoch && telemetryDirtySeq !== prevDirtySeq) {
              return flushTelemetryIfDirty({ force: true });
            }
            return undefined;
          })
          .catch(() => undefined);
        telemetryFlushFollowUp = followUp;
      }
      return telemetryFlushFollowUp;
    }
    return telemetryFlushInFlight;
  }
  const now = Date.now();
  if (!telemetryDirty || (!force && now - lastTelemetryFlushAt < TELEMETRY_FLUSH_INTERVAL_MS)) {
    return;
  }
  // Capture the clear barrier synchronously before assigning telemetryFlushInFlight
  // so clear -> flush -> clear forms a strict DAG with zero circular wait.
  const clearBarrier = telemetryClearInFlight;
  const flushEpoch = telemetryEpoch;
  const flushDirtySeq = telemetryDirtySeq;
  const flushSummarySeq = perfSummaryDirtySeq;
  telemetryInFlightDirtySeq = flushDirtySeq;
  telemetryFlushInFlight = (async () => {
    try {
      await clearBarrier;
      if (flushEpoch !== telemetryEpoch) return;
      await Promise.all([
        activityStorageWrite.catch(() => undefined),
        diagnosticStorageWrite.catch(() => undefined),
      ]);
      if (flushEpoch !== telemetryEpoch) return;
      const meta = ensureTelemetryMetaBuckets();
      const mapSizes = collectInMemoryMapSizes();
      meta.inMemoryMapSizes = mapSizes.out;
      meta.swBootCount = swBootCount;
      meta.swBootReason = swBootReason;
      meta.swStartedAt = swStartedAt;
      meta.swUptimeMs = Math.max(0, Date.now() - swStartedAt);
      meta.contention.transactPeak = Math.max(meta.contention.transactPeak || 0, transactWaitPeak);
      const usage = await measureStorageUsage();
      if (flushEpoch !== telemetryEpoch) return;
      const storedLogs = Array.isArray(usage.snapshot?.logs) ? usage.snapshot.logs : [];
      const storedDeliveries = Array.isArray(usage.snapshot?.deliveryDiagnostics) ? usage.snapshot.deliveryDiagnostics : [];
      let shedPlan = null;
      if (usage.totalBytes > STORAGE_SHED_TOTAL_BYTES || usage.telemetryBytes > STORAGE_SHED_TELEMETRY_BYTES) {
        try {
          shedPlan = planQuotaShed({
            totalBytes: usage.totalBytes,
            telemetryBytes: usage.telemetryBytes,
            logsCount: storedLogs.length,
            deliveriesCount: storedDeliveries.length,
            perfTimelineCount: telemetryPerfTimeline.length,
          });
        } catch {
          shedPlan = null;
        }
      }
      const shouldShed = Boolean(
        shedPlan?.shouldShed === true
        || usage.totalBytes > STORAGE_SHED_TOTAL_BYTES
        || usage.telemetryBytes > STORAGE_SHED_TELEMETRY_BYTES
      );
      const patch = {};
      let shedOccurred = false;
      if (shouldShed) {
        const dropLogs = Number.isSafeInteger(shedPlan?.dropLogs) && shedPlan.dropLogs >= 0
          ? shedPlan.dropLogs : Math.ceil(storedLogs.length * 0.25);
        const dropDeliveries = Number.isSafeInteger(shedPlan?.dropDeliveries) && shedPlan.dropDeliveries >= 0
          ? shedPlan.dropDeliveries : Math.ceil(storedDeliveries.length * 0.25);
        const dropPerf = Number.isSafeInteger(shedPlan?.dropPerfTimeline) && shedPlan.dropPerfTimeline > 0
          ? shedPlan.dropPerfTimeline : 0;
        if (!activityDraining && dropLogs > 0) {
          patch.logs = storedLogs.slice(dropLogs);
        }
        if (!diagnosticDraining && dropDeliveries > 0) {
          patch.deliveryDiagnostics = storedDeliveries.slice(dropDeliveries);
          let toPrune = Math.min(dropDeliveries, diagnosticSnapshots.size);
          for (const seqKey of diagnosticSnapshots.keys()) {
            if (toPrune <= 0) break;
            diagnosticSnapshots.delete(seqKey);
            toPrune -= 1;
          }
        }
        if (dropPerf > 0) {
          telemetryPerfTimeline = telemetryPerfTimeline.slice(dropPerf);
        }
        meta.shedCount = (meta.shedCount || 0) + 1;
        recordMemoryEvent('telemetry-shed', null, 'shed', {}, Date.now());
        shedOccurred = true;
      }
      if (flushEpoch !== telemetryEpoch) return;
      bumpPerfHourly({ storageKbMax: Math.round(usage.totalBytes / 1024) }, now, true);
      patch.perfTimeline = telemetryPerfTimeline.slice(-PERF_TIMELINE_LIMIT);
      patch.swTimeline = telemetrySwTimeline.slice(-SW_TIMELINE_LIMIT);
      patch.perfHourly = telemetryPerfHourly.slice(-PERF_HOURLY_LIMIT);
      patch.memoryEvents = telemetryMemoryEvents.slice(-MEMORY_EVENTS_LIMIT);
      patch.telemetryMeta = meta;
      patch[TELEMETRY_RUNTIME_STATE_KEY] = {
        lastPerfPullAt,
        lastIdleReloadAt: [...lastIdleReloadAt.entries()].slice(-64),
        lastMemWarnAt: [...lastMemWarnAt.entries()].slice(-64),
        lastReloadSkippedAt: [...lastReloadSkippedAt.entries()].slice(-64),
        tabHeapBreachStreaks: [...tabHeapBreachStreaks.entries()].slice(-64),
        tabDomBreachStreaks: [...tabDomBreachStreaks.entries()].slice(-64),
      };
      if (perfLatestSummaryDirty && cachedPerfLatestSummary) {
        const cleanSummary = sanitizePerfLatestSummary(cachedPerfLatestSummary);
        if (cleanSummary) patch.perfLatestSummary = cleanSummary;
      }
      if (flushEpoch !== telemetryEpoch) return;
      await chrome.storage.local.set(patch);
      if (flushEpoch === telemetryEpoch) {
        if (telemetryDirtySeq === flushDirtySeq) telemetryDirty = false;
        if (patch.perfLatestSummary && perfSummaryDirtySeq === flushSummarySeq) perfLatestSummaryDirty = false;
        lastTelemetryFlushAt = Date.now();
        if (shedOccurred) {
          void recordActivityEvent('telemetry-shed', t('本地遥测存储接近上限，已自动裁剪最旧记录。'), { code: 'telemetry-shed', trigger: 'alarm' }).catch(() => undefined);
        }
      }
    } catch {
      /* Telemetry flush never blocks task state or user controls. */
    } finally {
      telemetryFlushInFlight = null;
      telemetryInFlightDirtySeq = -1;
    }
  })();
  return telemetryFlushInFlight;
}
function clearTelemetryData({ clearPolicy = false } = {}) {
  telemetryEpoch += 1;
  const prevClear = telemetryClearInFlight;
  const prevFlush = telemetryFlushInFlight;
  telemetryFlushFollowUp = null;
  telemetryFlushFollowUpEpoch = -1;
  telemetryPerfTimeline = [];
  telemetrySwTimeline = [];
  telemetryPerfHourly = [];
  telemetryMemoryEvents = [];
  telemetryMeta = createEmptyTelemetryMeta(swStartedAt, swBootCount, swBootReason);
  cachedPerfLatestSummary = null;
  tabPerfLatest.clear();
  tabPerfPrevCounters.clear();
  tabSlotMap.clear();
  nextSlotIdx = 0;
  telemetryDirty = false;
  perfLatestSummaryDirty = false;
  telemetryDirtySeq += 1;
  perfSummaryDirtySeq += 1;
  lastMeasuredStorageBytesTotal = 0;
  lastExecScriptTotalCalls = 0;
  lastExecScriptTotalErrs = 0;
  lastExecScriptIntervalMaxMs = 0;
  transactWaitPeak = 0;
  lastLockWaitMaxMs = 0;
  concurrentDispatchPeak = 0;
  if (clearPolicy) {
    cachedMemoryPolicy = { ...DEFAULT_MEMORY_POLICY };
    intentionallyUnprotectedTabs.clear();
    tabLastActiveAt.clear();
    runPermitCache.clear();
    unsupportedEditorDocs.clear();
    tabHeapBreachStreaks.clear();
    tabDomBreachStreaks.clear();
    lastIdleReloadAt.clear();
    lastMemWarnAt.clear();
    lastReloadSkippedAt.clear();
    lastPerfPullAt = 0;
    bumpTaskStateEpoch({ clearCache: true });
    void chrome.alarms?.clear?.(TELEMETRY_ALARM)?.catch?.(() => undefined);
  }
  const removeKeys = clearPolicy
    ? [...PERF_STORAGE_KEYS, TELEMETRY_RUNTIME_STATE_KEY, MEMORY_POLICY_KEY]
    : [...PERF_STORAGE_KEYS, TELEMETRY_RUNTIME_STATE_KEY];
  telemetryClearInFlight = prevClear
    .then(() => (prevFlush ? prevFlush.catch(() => undefined) : undefined))
    .then(() => chrome.storage?.local?.remove?.(removeKeys))
    .catch(() => undefined);
  return telemetryClearInFlight;
}
let hostPressureUntil = 0;
let hostPressureLevel = 'normal';
function updateHostPressure(health) {
  const at = health?.checkedAt;
  const fresh = health?.state === 'ok' && Number.isSafeInteger(at) && at > 0 && at <= Date.now();
  const level = health?.pressureLevel;
  if (fresh && (level === 'severe' || level === 'constrained')) {
    hostPressureLevel = level;
    hostPressureUntil = at + 7 * 60_000;
  } else if (fresh && health.memoryConstrained === true) {
    hostPressureLevel = 'constrained';
    hostPressureUntil = at + 7 * 60_000;
  } else {
    hostPressureLevel = 'normal';
    hostPressureUntil = 0;
  }
}
async function hydrateTelemetryAndPolicy(bootReason = 'wake') {
  swBootReason = bootReason;
  try {
    const stored = await chrome.storage.local.get([...PERF_STORAGE_KEYS, TELEMETRY_RUNTIME_STATE_KEY, MEMORY_POLICY_KEY, 'acBridgeHealth']).catch(() => ({}));
    updateHostPressure(stored.acBridgeHealth);
    if (Object.hasOwn(stored, MEMORY_POLICY_KEY) && stored[MEMORY_POLICY_KEY] != null) {
      try { cachedMemoryPolicy = readMemoryPolicy(stored[MEMORY_POLICY_KEY]); }
      catch { cachedMemoryPolicy = { ...DEFAULT_MEMORY_POLICY }; }
    } else {
      cachedMemoryPolicy = { ...DEFAULT_MEMORY_POLICY };
    }
    const rt = stored?.[TELEMETRY_RUNTIME_STATE_KEY];
    if (rt && typeof rt === 'object' && !Array.isArray(rt)) {
      if (Number.isSafeInteger(rt.lastPerfPullAt) && rt.lastPerfPullAt >= 0) lastPerfPullAt = rt.lastPerfPullAt;
      if (Array.isArray(rt.lastIdleReloadAt)) {
        for (const pair of rt.lastIdleReloadAt.slice(-64)) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] >= 0) {
            lastIdleReloadAt.set(pair[0], pair[1]);
          }
        }
      }
      if (Array.isArray(rt.lastMemWarnAt)) {
        for (const pair of rt.lastMemWarnAt.slice(-64)) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] >= 0) {
            lastMemWarnAt.set(pair[0], pair[1]);
          }
        }
      }
      if (Array.isArray(rt.lastReloadSkippedAt)) {
        for (const pair of rt.lastReloadSkippedAt.slice(-64)) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] >= 0) {
            lastReloadSkippedAt.set(pair[0], pair[1]);
          }
        }
      }
      if (Array.isArray(rt.tabHeapBreachStreaks)) {
        for (const pair of rt.tabHeapBreachStreaks.slice(-64)) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] >= 0) {
            tabHeapBreachStreaks.set(pair[0], pair[1]);
          }
        }
      }
      if (Array.isArray(rt.tabDomBreachStreaks)) {
        for (const pair of rt.tabDomBreachStreaks.slice(-64)) {
          if (Array.isArray(pair) && Number.isInteger(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] >= 0) {
            tabDomBreachStreaks.set(pair[0], pair[1]);
          }
        }
      }
    }
    const cleanMeta = sanitizeTelemetryMeta(stored?.telemetryMeta);
    telemetryMeta = cleanMeta || createEmptyTelemetryMeta(swStartedAt, 0, swBootReason);
    ensureTelemetryMetaBuckets();
    swBootCount = (Number.isSafeInteger(telemetryMeta.swBootCount) ? telemetryMeta.swBootCount : 0) + 1;
    telemetryMeta.swBootCount = swBootCount;
    telemetryMeta.swBootReason = swBootReason;
    telemetryMeta.swStartedAt = swStartedAt;
    lastExecScriptTotalCalls = telemetryMeta.executeScript.calls || 0;
    lastExecScriptTotalErrs = telemetryMeta.executeScript.errs || 0;
    telemetryPerfTimeline = sanitizePerfTimeline(stored?.perfTimeline) || [];
    telemetrySwTimeline = sanitizeSwTimeline(stored?.swTimeline) || [];
    telemetryPerfHourly = sanitizePerfHourly(stored?.perfHourly) || [];
    telemetryMemoryEvents = sanitizeMemoryEvents(stored?.memoryEvents) || [];
    cachedPerfLatestSummary = sanitizePerfLatestSummary(stored?.perfLatestSummary) || null;
    lastMeasuredStorageBytesTotal = telemetryMeta.storageBytesTotal || 0;
    bumpPerfHourly({ swBoots: 1 }, swStartedAt);
    markTelemetryDirty();
  } catch {
    cachedMemoryPolicy = { ...DEFAULT_MEMORY_POLICY };
    telemetryMeta = createEmptyTelemetryMeta(swStartedAt, 1, swBootReason);
  }
}
async function syncTelemetryAlarm(jobOrTasks = undefined) {
  try {
    const tasks = await resolveTasksSnapshot(jobOrTasks);
    const anyEnabled = Object.values(tasks).some(item => item?.enabled === true);
    if (!anyEnabled) {
      await chrome.alarms?.clear?.(TELEMETRY_ALARM)?.catch?.(() => undefined);
      return;
    }
    const existing = await chrome.alarms?.get?.(TELEMETRY_ALARM);
    if (!existing || existing.periodInMinutes !== 1) {
      await chrome.alarms?.create?.(TELEMETRY_ALARM, { periodInMinutes: 1 });
    }
  } catch { /* Telemetry alarm never blocks task scheduling. */ }
}
async function releaseTabProtection(job, liveTab = null) {
  const tabId = job?.tabId;
  if (!Number.isInteger(tabId)) return null;
  syncTabKeepWarm(tabId, false);
  addBoundedSet(intentionallyUnprotectedTabs, tabId, INTENTIONALLY_UNPROTECTED_CAP);
  let tab = liveTab;
  if (!tab) {
    try { tab = await chrome.tabs.get(tabId); } catch { tab = null; }
  }
  let changed = false;
  let nextProtection = {
    originalAutoDiscardable: job.originalAutoDiscardable,
    autoDiscardableChanged: job.autoDiscardableChanged,
    discardProtection: job.discardProtection,
  };
  if (tab && tab.autoDiscardable === false && job.originalAutoDiscardable !== false) {
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: true });
      changed = nextProtection.autoDiscardableChanged !== false || nextProtection.discardProtection !== 'off';
      nextProtection = { ...nextProtection, autoDiscardableChanged: false, discardProtection: 'off' };
    } catch { /* ignore */ }
  } else if (nextProtection.discardProtection === 'active') {
    changed = true;
    nextProtection = { ...nextProtection, discardProtection: 'off' };
  }
  return changed ? nextProtection : null;
}
async function syncAllTabsProtection(tasksSnapshot = undefined, now = Date.now()) {
  const tasks = tasksSnapshot || await getTasks();
  for (const job of Object.values(tasks)) {
    if (!job?.enabled || !Number.isInteger(job.tabId)) continue;
    const desired = shouldProtectTabNow(job, cachedMemoryPolicy, now);
    if (desired.keepWarm) {
      syncTabKeepWarm(job.tabId, true);
    } else {
      syncTabKeepWarm(job.tabId, false);
    }
    if (desired.preventDiscard) {
      intentionallyUnprotectedTabs.delete(job.tabId);
      let liveTab = null;
      try { liveTab = await chrome.tabs.get(job.tabId); } catch { continue; }
      if (!liveTab || normalizeUrl(liveTab.url) !== job.url) continue;
      if (liveTab.autoDiscardable === true) {
        const protection = await protectFromDiscard(liveTab, true);
        if (protection.autoDiscardableChanged !== job.autoDiscardableChanged || protection.discardProtection !== job.discardProtection) {
          await transact(async () => {
            const cur = await getJob(job.id);
            if (!cur?.enabled || cur.tabId !== job.tabId) return;
            await setJob({ ...cur, ...protection }, cur.id);
          }).catch(() => undefined);
        }
      }
    } else {
      const releasedPatch = await releaseTabProtection(job);
      if (releasedPatch) {
        await transact(async () => {
          const cur = await getJob(job.id);
          if (!cur?.enabled || cur.tabId !== job.tabId) return;
          if (!shouldProtectTabNow(cur, cachedMemoryPolicy, Date.now()).preventDiscard) {
            await setJob({ ...cur, ...releasedPatch }, cur.id);
          }
        }).catch(() => undefined);
      }
    }
  }
}
async function sendPerfPing(tabId, timeoutMs = 3000, metricsOnly = false) {
  if (!Number.isInteger(tabId)) return null;
  try {
    const message = { type: 'AC_PERF_PING', ...(metricsOnly ? { metricsOnly: true } : {}) };
    if (metricsOnly && hostPressureUntil > Date.now()) message.hostPressureUntil = hostPressureUntil;
    const raced = await raceWithTimeout(chrome.tabs?.sendMessage?.(tabId, message), timeoutMs);
    if (raced.timedOut || raced.error || raced.value?.ok !== true) return null;
    const sample = sanitizePerfPingSample(raced.value.sample);
    return sample;
  } catch {
    return null;
  }
}
async function evaluateMemorySample(job, sample, now = Date.now()) {
  if (!job?.enabled || !Number.isInteger(job.tabId) || !sample) return;
  const tabId = job.tabId;
  const policy = cachedMemoryPolicy;
  const meta = ensureTelemetryMetaBuckets();
  const heapUsed = sample.heapUsedMb;
  const domNodes = sample.domNodes;
  const overHeapWarn = policy.maxTabHeapWarnMb > 0 && Number.isFinite(heapUsed) && heapUsed >= policy.maxTabHeapWarnMb;
  const overDomWarn = policy.maxDomNodesWarn > 0 && Number.isFinite(domNodes) && domNodes >= policy.maxDomNodesWarn;
  if (overHeapWarn || overDomWarn) {
    const lastWarn = lastMemWarnAt.get(tabId) || 0;
    if (now - lastWarn >= MEMORY_WARN_COOLDOWN_MS) {
      setBoundedMap(lastMemWarnAt, tabId, now, 64);
      meta.tabLifecycle.memWarns = (meta.tabLifecycle.memWarns || 0) + 1;
      bumpPerfHourly({ memWarns: 1 }, now);
      recordMemoryEvent('memory-threshold-warn', job, 'warn', {
        heapUsedMb: sample.heapUsedMb,
        heapLimitMb: sample.heapLimitMb,
        domNodes: sample.domNodes,
      }, now);
      void recordActivityEvent('memory-threshold-warn',
        t('目标页面内存或 DOM 节点较高；建议在空闲时重新加载该标签页以释放内存。'),
        jobLogContext(job, null, { code: 'memory-threshold-warn', trigger: 'alarm' })).catch(() => undefined);
      void flushTelemetryIfDirty({ force: true }).catch(() => undefined);
    }
  }
  let heapStreak = 0;
  if (policy.maxTabHeapReloadMb > 0 && Number.isFinite(heapUsed) && heapUsed >= policy.maxTabHeapReloadMb) {
    heapStreak = (tabHeapBreachStreaks.get(tabId) || 0) + 1;
    setBoundedMap(tabHeapBreachStreaks, tabId, heapStreak, 64);
  } else {
    tabHeapBreachStreaks.delete(tabId);
  }
  let domStreak = 0;
  if (policy.maxDomNodesReload === 0) {
    tabDomBreachStreaks.delete(tabId);
  } else if (Number.isFinite(domNodes)) {
    if (domNodes >= policy.maxDomNodesReload) {
      domStreak = (tabDomBreachStreaks.get(tabId) || 0) + 1;
      setBoundedMap(tabDomBreachStreaks, tabId, domStreak, 64);
    } else {
      tabDomBreachStreaks.delete(tabId);
    }
  } else {
    // Pressure-skipped sample (domNodes === null): preserve existing streak.
    domStreak = tabDomBreachStreaks.get(tabId) || 0;
  }
  if (heapStreak < 2 && domStreak < 2) return;
  const cooldownMs = policy.idleReloadCooldownMin * 60_000;
  const logSkipped = (reason) => {
    const prevSkip = lastReloadSkippedAt.get(tabId) || 0;
    if (now - prevSkip < cooldownMs) return;
    setBoundedMap(lastReloadSkippedAt, tabId, now, 64);
    meta.tabLifecycle.memReloadSkipped = (meta.tabLifecycle.memReloadSkipped || 0) + 1;
    recordMemoryEvent('memory-reload-skipped', job, 'skipped', {
      heapUsedMb: sample.heapUsedMb,
      heapLimitMb: sample.heapLimitMb,
      domNodes: sample.domNodes,
    }, now);
    void recordActivityEvent('memory-reload-skipped',
      t('已跳过高内存自动重载，等待页面空闲且无草稿后再试。'),
      jobLogContext(job, null, { code: 'memory-reload-skipped', trigger: 'alarm' })).catch(() => undefined);
  };
  const isJobIdleSafe = (cur, ts) => Boolean(
    cur?.enabled === true
    && cur.phase === 'idle'
    && cur.tabId === tabId
    && !cur.awaitingReply
    && !cur.manualSubmissionPending
    && !cur.pendingRecovery
    && !cur.needsAttention
    && !inFlightTaskIds.has(cur.id)
    && (cur.submissionFenceUntil || 0) <= ts
    && Number.isFinite(cur.nextAt)
    && (cur.nextAt - ts) >= IDLE_RELOAD_MIN_NEXT_AT_MS
    && (ts - (lastIdleReloadAt.get(tabId) || 0)) >= cooldownMs
  );
  if (!isJobIdleSafe(job, now)) {
    logSkipped('job-not-idle');
    return;
  }
  let liveTab = null;
  try { liveTab = await chrome.tabs.get(tabId); } catch { liveTab = null; }
  if (!liveTab || liveTab.active !== false || liveTab.discarded === true || liveTab.status !== 'complete'
      || liveTab.audible === true || !validateTarget(liveTab.url) || normalizeUrl(liveTab.url) !== job.url) {
    logSkipped('tab-not-idle');
    return;
  }
  // Guardrail 8: fail-closed fresh non-metricsOnly AC_PERF_PING immediately before reload.
  const fresh = await sendPerfPing(tabId, 3000, false);
  if (!fresh || fresh.composerHasDraft !== false || fresh.assistantBusy !== false || fresh.modalOpen !== false) {
    logSkipped('preflight-failed');
    return;
  }
  if (isLocalRecoveryStaggered(Date.now())) {
    logSkipped('bridge-stagger-deferred');
    return;
  }
  const lease = await requestBridgeResourceLease({ kind: 'heavy', reason: 'idle-reload', ttlMs: 25_000, timeoutMs: 1500 });
  if (lease?.granted === false) {
    logSkipped('bridge-stagger-deferred');
    return;
  }
  try {
    const canReload = await transact(async () => {
      const cur = await getJob(job.id);
      const ts = Date.now();
      if (!isJobIdleSafe(cur, ts)) return false;
      let checkTab = null;
      try { checkTab = await chrome.tabs.get(tabId); } catch { return false; }
      if (!checkTab || checkTab.active !== false || checkTab.discarded === true || checkTab.status !== 'complete'
          || checkTab.audible === true || !validateTarget(checkTab.url) || normalizeUrl(checkTab.url) !== cur.url) {
        return false;
      }
      pendingDiscardWakeTabIds.delete(tabId);
      tabHeapBreachStreaks.delete(tabId);
      tabDomBreachStreaks.delete(tabId);
      tabPerfPrevCounters.delete(tabId);
      setBoundedMap(lastIdleReloadAt, tabId, ts, 64);
      lastLocalRecoveryAt = ts;
      return true;
    });
    if (!canReload) {
      logSkipped('state-changed');
      return;
    }
    try {
      await chrome.tabs.reload(tabId, { bypassCache: false });
      const reloadedAt = Date.now();
      meta.tabLifecycle.memReloads = (meta.tabLifecycle.memReloads || 0) + 1;
      bumpPerfHourly({ memReloads: 1 }, reloadedAt);
      recordMemoryEvent('memory-idle-reload', job, 'reload', {
        heapUsedMb: fresh.heapUsedMb ?? sample.heapUsedMb,
        heapLimitMb: fresh.heapLimitMb ?? sample.heapLimitMb,
        domNodes: fresh.domNodes ?? sample.domNodes,
      }, reloadedAt);
      await recordActivityEvent('memory-idle-reload',
        t('已按内存策略安全重载空闲高内存标签页以释放内存。'),
        jobLogContext(job, null, { code: 'memory-idle-reload', trigger: 'alarm' }));
      void flushTelemetryIfDirty({ force: true }).catch(() => undefined);
    } catch {
      logSkipped('reload-rejected');
    }
  } finally {
    if (lease?.leaseId) void releaseBridgeResourceLease(lease.leaseId, lease.origin);
  }
}
function recordPerfTimelineSample(job, sample, now = Date.now()) {
  const tabId = job.tabId;
  const targetKind = targetKindFromUrl(job.url) || '';
  const prevCounters = tabPerfPrevCounters.get(tabId) || { longTasks: 0, scanCount: 0, mutRecTotal: 0, mutIgnTotal: 0 };
  const delta = (cur, prev) => cur >= prev ? (cur - prev) : cur;
  const longTasksD = delta(sample.longTasks, prevCounters.longTasks);
  const scansD = delta(sample.scanCount, prevCounters.scanCount);
  const mutRecD = delta(sample.mutRecTotal, prevCounters.mutRecTotal);
  const mutIgnD = delta(sample.mutIgnTotal, prevCounters.mutIgnTotal);
  setBoundedMap(tabPerfPrevCounters, tabId, {
    longTasks: sample.longTasks,
    scanCount: sample.scanCount,
    mutRecTotal: sample.mutRecTotal,
    mutIgnTotal: sample.mutIgnTotal,
  }, TAB_PERF_LATEST_CAP);
  const slotIdx = getOrAssignSlotIdx(tabId);
  const targetCode = TARGET_CODE_MAP?.[targetKind] ?? 0;
  const visCode = VIS_CODE_MAP?.[sample.visibilityState] ?? 0;
  const flags = (sample.keepWarmHeld ? 1 : 0) | (sample.scanErrors > 0 ? 2 : 0) | (sample.scanSkippedHidden > 0 ? 4 : 0);
  const tuple = encodePerfTuple({
    at: now,
    slotIdx,
    targetCode,
    flags,
    heapUsedMb: sample.heapUsedMb !== null ? Math.round(sample.heapUsedMb) : null,
    heapTotalMb: sample.heapTotalMb !== null ? Math.round(sample.heapTotalMb) : null,
    heapLimitMb: sample.heapLimitMb !== null ? Math.round(sample.heapLimitMb) : null,
    domNodes: sample.domNodes,
    turns: sample.turns,
    iframes: sample.iframes,
    svgs: sample.svgs,
    longTasksD,
    maxLtMs: sample.maxLongTaskMs,
    scansD,
    scanMaxMs: sample.scanMsMax,
    scanP95Ms: sample.scanMsP95,
    mutRecD,
    mutIgnD,
    visCode,
    keepWarm: sample.keepWarmHeld ? 1 : 0,
    extListeners: sample.extListeners,
  });
  if (tuple) {
    telemetryPerfTimeline.push(tuple);
    if (telemetryPerfTimeline.length > PERF_TIMELINE_LIMIT) {
      telemetryPerfTimeline = telemetryPerfTimeline.slice(-PERF_TIMELINE_LIMIT);
    }
  }
  const latest5 = {
    longTasks: sample.longTasks,
    maxLongTaskMs: sample.maxLongTaskMs,
    scanCount: sample.scanCount,
    scanMsMax: sample.scanMsMax,
    scanMsP95: sample.scanMsP95,
    ...(Number.isFinite(sample.heapUsedMb) ? { heapUsedMb: Math.round(sample.heapUsedMb) } : {}),
    ...(Number.isFinite(sample.heapPeakMb) ? { heapPeakMb: Math.round(sample.heapPeakMb) } : {}),
  };
  setBoundedMap(tabPerfLatest, tabId, { at: now, targetKind, sample: latest5, fullSample: sample }, TAB_PERF_LATEST_CAP);
  cachedPerfLatestSummary = { updatedAt: now, sample: latest5 };
  markPerfSummaryDirty();
  bumpPerfHourly({
    samples: 1,
    heapUsedMb: sample.heapUsedMb,
    domNodes: sample.domNodes,
    ltSum: longTasksD,
  }, now);
  markTelemetryDirty();
}
function recordSwTimelineSample(tasks, now = Date.now()) {
  const meta = ensureTelemetryMetaBuckets();
  const mapSizes = collectInMemoryMapSizes();
  const allTasks = Object.values(tasks || {});
  const enabledTasks = allTasks.filter(item => item?.enabled === true);
  const activeTabs = new Set(enabledTasks.filter(item => Number.isInteger(item.tabId)).map(item => item.tabId)).size;
  const execCallsD = Math.max(0, (meta.executeScript.calls || 0) - lastExecScriptTotalCalls);
  const execErrD = Math.max(0, (meta.executeScript.errs || 0) - lastExecScriptTotalErrs);
  lastExecScriptTotalCalls = meta.executeScript.calls || 0;
  lastExecScriptTotalErrs = meta.executeScript.errs || 0;
  const execMaxMs = lastExecScriptIntervalMaxMs;
  lastExecScriptIntervalMaxMs = 0;
  const mem = globalThis.performance?.memory;
  const heapUsedMb = mem && Number.isFinite(mem.usedJSHeapSize) ? Math.round(mem.usedJSHeapSize / 1_048_576) : null;
  const heapTotalMb = mem && Number.isFinite(mem.totalJSHeapSize) ? Math.round(mem.totalJSHeapSize / 1_048_576) : null;
  const lockWaitMaxMs = lastLockWaitMaxMs;
  lastLockWaitMaxMs = 0;
  const tuple = encodeSwTuple({
    at: now,
    uptimeSec: Math.max(0, Math.round((now - swStartedAt) / 1000)),
    heapUsedMb,
    heapTotalMb,
    storageKb: Math.round((lastMeasuredStorageBytesTotal || 0) / 1024),
    activeTabs,
    enabledTabs: enabledTasks.length,
    kwDesired: desiredKeepWarmTabs.size,
    kwActive: activeKeepWarmTabs.size,
    execScriptD: execCallsD,
    execErrD,
    execMaxMs,
    transactPeak: transactWaitPeak,
    lockWaitMaxMs,
    mapEntriesTotal: mapSizes.total,
  });
  if (tuple) {
    telemetrySwTimeline.push(tuple);
    if (telemetrySwTimeline.length > SW_TIMELINE_LIMIT) {
      telemetrySwTimeline = telemetrySwTimeline.slice(-SW_TIMELINE_LIMIT);
    }
  }
  markTelemetryDirty();
}
async function handleTelemetryAlarmTick() {
  const tasks = await getTasks();
  const enabledTasks = Object.values(tasks).filter(item => item?.enabled === true);
  if (!enabledTasks.length) {
    await chrome.alarms?.clear?.(TELEMETRY_ALARM)?.catch?.(() => undefined);
    return;
  }
  const now = Date.now();
  await syncAllTabsProtection(tasks, now);
  if (now - lastPerfPullAt >= PERF_PULL_INTERVAL_MS) {
    lastPerfPullAt = now;
    for (const job of enabledTasks) {
      if (!Number.isInteger(job.tabId)) continue;
      const sample = await sendPerfPing(job.tabId, 3000, true);
      if (!sample) continue;
      recordPerfTimelineSample(job, sample, now);
      await evaluateMemorySample(job, sample, now);
    }
    recordSwTimelineSample(tasks, now);
    await flushTelemetryIfDirty({ force: false });
  } else if (telemetryDirty && now - lastTelemetryFlushAt >= TELEMETRY_FLUSH_INTERVAL_MS) {
    await flushTelemetryIfDirty({ force: false });
  }
}
async function buildTelemetrySummaryResponse() {
  await flushTelemetryIfDirty({ force: true }).catch(() => undefined);
  const meta = ensureTelemetryMetaBuckets();
  const policy = { ...cachedMemoryPolicy };
  const slots = [];
  for (const [tabId, entry] of tabPerfLatest.entries()) {
    const full = entry?.fullSample || entry?.sample || {};
    const heapUsedMb = Number.isFinite(full.heapUsedMb) ? Math.round(full.heapUsedMb) : null;
    const heapLimitMb = Number.isFinite(full.heapLimitMb) ? Math.round(full.heapLimitMb) : null;
    const domNodes = Number.isSafeInteger(full.domNodes) ? full.domNodes : null;
    const turns = Number.isSafeInteger(full.turns) ? full.turns : null;
    const overWarn = Boolean(
      (policy.maxTabHeapWarnMb > 0 && heapUsedMb !== null && heapUsedMb >= policy.maxTabHeapWarnMb)
      || (policy.maxDomNodesWarn > 0 && domNodes !== null && domNodes >= policy.maxDomNodesWarn)
    );
    slots.push({
      slotIdx: getOrAssignSlotIdx(tabId),
      targetKind: entry?.targetKind || null,
      heapUsedMb,
      heapLimitMb,
      domNodes,
      turns,
      visibilityState: typeof full.visibilityState === 'string' ? full.visibilityState : null,
      keepWarmHeld: full.keepWarmHeld === true || activeKeepWarmTabs.has(tabId),
      overWarn,
      updatedAt: Number.isFinite(entry?.at) ? entry.at : null,
    });
  }
  slots.sort((a, b) => a.slotIdx - b.slotIdx);
  return {
    ok: true,
    summary: {
      storageBytesTotal: meta.storageBytesTotal || lastMeasuredStorageBytesTotal || 0,
      storageQuotaBytes: STORAGE_QUOTA_BYTES,
      shedCount: meta.shedCount || 0,
      swUptimeMs: Math.max(0, Date.now() - swStartedAt),
      swBootCount: meta.swBootCount || swBootCount,
      swBootReason: meta.swBootReason || swBootReason,
      keepWarmDesired: desiredKeepWarmTabs.size,
      keepWarmActive: activeKeepWarmTabs.size,
      policy,
      pagePerf: cachedPerfLatestSummary?.sample ?? null,
      slots,
    },
  };
}
let staggerTimer = null;
function clearStaggerTimer() {
  if (staggerTimer !== null) {
    clearTimeout(staggerTimer);
    staggerTimer = null;
  }
}
function isPlainObj(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function pruneLastOriginDispatchAt(tasks) {
  const liveOrigins = new Set();
  for (const task of Object.values(tasks || {})) {
    if (isPlainObj(task) && typeof task.url === 'string') {
      liveOrigins.add(originFromUrlPure(task.url));
    }
  }
  for (const origin of [...lastOriginDispatchAt.keys()]) {
    if (!liveOrigins.has(origin)) lastOriginDispatchAt.delete(origin);
  }
}
function getTaskVersion(taskId) {
  return taskId ? (intentVersionByTask.get(taskId) || 0) : 0;
}
function bumpTaskVersion(taskId) {
  if (!taskId) return 0;
  const next = getTaskVersion(taskId) + 1;
  intentVersionByTask.set(taskId, next);
  return next;
}
function captureTaskIntent(taskId) {
  return { globalEpoch, taskId: taskId || null, taskVersion: getTaskVersion(taskId) };
}
function isTaskIntentCurrent(taskId, cap) {
  if (cap === null || cap === undefined) {
    return pendingStopIntents === 0 && failedStopVersion !== globalEpoch;
  }
  if (typeof cap === 'number') {
    return cap === globalEpoch && pendingStopIntents === 0 && failedStopVersion !== globalEpoch;
  }
  if (cap.globalEpoch !== globalEpoch || pendingStopIntents > 0 || failedStopVersion === globalEpoch) {
    return false;
  }
  const targetId = taskId || cap.taskId || null;
  if (!targetId) return true;
  const curTaskVer = getTaskVersion(targetId);
  if (cap.taskVersion !== curTaskVer) return false;
  if ((pendingStopIntentsByTask.get(targetId) || 0) > 0) return false;
  if (failedStopVersionByTask.get(targetId) === curTaskVer) return false;
  return true;
}
function registerPendingRunId(runId, taskId) {
  if (typeof runId === 'string' && runId && typeof taskId === 'string' && taskId) {
    pendingRunIds.set(runId, taskId);
  }
}
function resolveTaskIdForRun(tasks, runId) {
  return findTaskIdForRun(tasks, runId, pendingRunIds);
}
let pendingStopIntents = 0;
let failedStopVersion = null;
let pendingActivationVersion = null;
let pendingStartReservation = null;
let pendingDataClears = 0;
let pendingHistoryClears = 0;
let configRevision = 0;
let draftGeneration = crypto.randomUUID();
let draftRevision = 0;
let draftQueue = Promise.resolve();
let draftClearPending = 0;
let draftClearFailed = false;
chrome.storage.onChanged?.addListener?.((changes, area) => {
  if (area === 'local' && changes.acBridgeHealth) updateHostPressure(changes.acBridgeHealth.newValue);
  if (area === 'local' && changes.config) configRevision++;
  if (area === 'local' && changes.acExtToken) {
    resetBridgeLeaseCache();
    const nextToken = typeof changes.acExtToken.newValue === 'string' ? changes.acExtToken.newValue.trim() : '';
    if (nextToken) {
      void syncBridgeHealAlarm();
    } else {
      hostPressureUntil = 0;
      hostPressureLevel = 'normal';
      void chrome.alarms?.clear?.(BRIDGE_HEAL_ALARM)?.catch?.(() => undefined);
    }
  }
});
let diagnosticQueue = Promise.resolve();
let diagnosticSequence = 0;
let diagnosticWriteFailures = 0;
let diagnosticEpoch = 0;
let diagnosticDraining = false;
let diagnosticClearBarrier = Promise.resolve();
let diagnosticHealthWrite = Promise.resolve();
let diagnosticStorageWrite = Promise.resolve();
let diagnosticDiscardPrevious = false;
let incidentDeliveriesCleaned = false;
let incidentDiscardPrevious = false;
let diagnosticReportedClearFailure = null;
let diagnosticHealthDraining = false;
let diagnosticHealthPending = null;
let diagnosticLastPersistedState = 'available';
const diagnosticSnapshots = new Map();
let activityEpoch = 0;
let activityDraining = false;
let activityClearBarrier = Promise.resolve();
let activityStorageWrite = Promise.resolve();
let activityDiscardPrevious = false;
const activityEvents = [];
let incidentStatsDraining = false;
let incidentStatsStorageWrite = Promise.resolve();
const incidentStatsEvents = [];
const ACTIVE_KEEP_WARM_TABS_KEY = 'activeKeepWarmTabs';
const activeKeepWarmTabs = new Set();
const desiredKeepWarmTabs = new Set();
let keepWarmHydrated = false;
let preHydrationKeepWarmDirty = false;
let preHydrationKeepWarmCleared = false;
const preHydrationKeepWarmRemoved = new Set();
const preHydrationKeepWarmPersisted = new Set();
function persistActiveKeepWarmTabs() {
  if (!keepWarmHydrated) {
    preHydrationKeepWarmDirty = true;
    return;
  }
  try {
    chrome.storage?.session?.set?.({ [ACTIVE_KEEP_WARM_TABS_KEY]: [...activeKeepWarmTabs] })?.catch?.(() => undefined);
  } catch {}
}
async function hydrateActiveKeepWarmTabs() {
  let hadTombstoned = false;
  try {
    const res = await chrome.storage?.session?.get?.(ACTIVE_KEEP_WARM_TABS_KEY);
    const list = res?.[ACTIVE_KEEP_WARM_TABS_KEY];
    if (Array.isArray(list) && !preHydrationKeepWarmCleared) {
      // Merge persisted IDs without clearing live pre-hydration adds or resurrecting tombstoned removals.
      for (const id of list) {
        if (!Number.isInteger(id)) continue;
        if (preHydrationKeepWarmRemoved.has(id)) {
          preHydrationKeepWarmPersisted.add(id);
          hadTombstoned = true;
          continue;
        }
        if (!activeKeepWarmTabs.has(id) && activeKeepWarmTabs.size < 64) {
          activeKeepWarmTabs.add(id);
        }
      }
    }
  } catch {}
  finally {
    keepWarmHydrated = true;
    preHydrationKeepWarmRemoved.clear();
    if (preHydrationKeepWarmDirty || hadTombstoned) {
      preHydrationKeepWarmDirty = false;
      if (!preHydrationKeepWarmCleared) persistActiveKeepWarmTabs();
    }
  }
}
const autoDiscardProtectAt = new Map();
const AUTO_DISCARD_PROTECT_COOLDOWN_MS = 10_000;
const pendingDiscardWakeTabIds = new Map();
const DISCARD_WAKE_TTL_MS = 120_000;
const orphanWakeAttempts = new Map();
const ORPHAN_WAKE_COOLDOWN_MS = 60_000;
const spaRebindTimers = new Map();
// In-memory retry/streak maps (reset on MV3 service-worker restart).
const unboundTabRetries = new Map();
const chunkFailureStreaks = new Map();
/* @cws-device-start */
const nativeBridgeDiagnosticTimes = new Map();
/* @cws-device-end */
const invalidation = () => {
  let invalidated = false;
  const listeners = new Set();
  return {
    get aborted() { return invalidated; },
    subscribe(listener) {
      if (invalidated) { listener(); return () => {}; }
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    invalidate() {
      if (invalidated) return;
      invalidated = true;
      const pending = [...listeners];
      listeners.clear();
      for (const listener of pending) listener();
    },
  };
};
let diagnosticReadInvalidation = invalidation();
let activityReadInvalidation = invalidation();
async function readUntilInvalidated(read, signal) {
  let unsubscribe;
  const invalidated = new Promise(resolve => { unsubscribe = signal.subscribe(() => resolve({ invalidated: true })); });
  try {
    return await Promise.race([
      Promise.resolve().then(read).then(value => ({ value }), error => ({ error })),
      invalidated,
    ]);
  } finally { unsubscribe(); }
}
function diagnosticFailure(epoch = diagnosticEpoch) {
  if (epoch !== diagnosticEpoch) return;
  diagnosticWriteFailures++;
  diagnosticLastPersistedState = 'degraded';
  diagnosticHealthPending = { epoch, persistence: 'degraded', writeFailures: diagnosticWriteFailures };
  if (!diagnosticHealthDraining) void drainDiagnosticHealth();
}
async function drainDiagnosticHealth() {
  if (diagnosticHealthDraining) return;
  diagnosticHealthDraining = true;
  try {
    while (diagnosticHealthPending) {
      const barrier = diagnosticClearBarrier;
      await barrier.catch(() => undefined);
      if (barrier !== diagnosticClearBarrier) continue;
      const pending = diagnosticHealthPending;
      diagnosticHealthPending = null;
      if (!pending || pending.epoch !== diagnosticEpoch) continue;
      diagnosticHealthWrite = (async () => {
        const persistence = pending.persistence === 'available' ? 'available' : 'degraded';
        const payload = { diagnosticsHealth: { persistence, writeFailures: pending.writeFailures } };
        let sessionOk = false;
        let localOk = false;
        try {
          await chrome.storage.session.set(payload);
          sessionOk = true;
        } catch { /* Diagnostics never delay the sender or Pause. */ }
        try {
          await chrome.storage.local.set(payload);
          localOk = true;
        } catch { /* Diagnostics never delay the sender or Pause. */ }
        if (pending.epoch === diagnosticEpoch) {
          if (persistence === 'available' && sessionOk && localOk) {
            diagnosticLastPersistedState = 'available';
          } else if (persistence === 'degraded' && (sessionOk || localOk)) {
            diagnosticLastPersistedState = 'degraded';
          }
        }
      })();
      await diagnosticHealthWrite;
    }
  } finally {
    diagnosticHealthDraining = false;
    if (diagnosticHealthPending) void drainDiagnosticHealth();
  }
}

const exceptionDedupMap = new Map();
const EXCEPTION_DEDUP_TTL_MS = 3_600_000;
const MAX_EXCEPTION_DEDUP_ENTRIES = 128;
function setExceptionDedupEntry(key, entry, now = Date.now()) {
  for (const [existingKey, existing] of exceptionDedupMap) {
    if (!Number.isFinite(existing?.at) || now - existing.at >= EXCEPTION_DEDUP_TTL_MS) {
      exceptionDedupMap.delete(existingKey);
    }
  }
  exceptionDedupMap.delete(key);
  exceptionDedupMap.set(key, entry);
  while (exceptionDedupMap.size > MAX_EXCEPTION_DEDUP_ENTRIES) {
    exceptionDedupMap.delete(exceptionDedupMap.keys().next().value);
  }
}
function targetKindFromUrl(url) {
  return siteKindFromUrl(url) ?? undefined;
}
function defaultTargetTitle(url) {
  const kind = siteKindFromUrl(url);
  if (kind === 'dot') return 'Your dot';
  if (kind === 'gemini') {
    try {
      const pathname = new URL(url).pathname;
      if (/^\/(?:u\/\d+\/)?agent(?:\/|$)/.test(pathname)) return 'Gemini Agent';
      if (/^\/(?:u\/\d+\/)?gem\/[^/?#]+/.test(pathname)) return 'Gemini Gem';
      if (/^\/(?:u\/\d+\/)?app\/[^/?#]+/.test(pathname)) return 'Gemini Chat';
    } catch {}
    return 'Google Gemini';
  }
  if (kind === 'claude') return 'Claude';
  return 'ChatGPT';
}
function formatTargetTitle(url, title) {
  const raw = typeof title === 'string'
    ? title.replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '').replace(/\s+/g, ' ').trim()
    : '';
  const fallback = defaultTargetTitle(url);
  if (!raw) return fallback;
  if (/^(?:google\s+)?gemini$/i.test(raw) && ['Gemini Agent', 'Gemini Gem', 'Gemini Chat'].includes(fallback)) {
    return fallback;
  }
  return raw;
}
const OPTIONAL_CONTENT_SCRIPT_ID = 'ac-optional-sites';
let optionalScriptSyncQueue = Promise.resolve();
async function readOptionalSitePermissions() {
  const granted = { gemini: false, claude: false };
  if (typeof chrome.permissions?.contains !== 'function') return granted;
  for (const [kind, origin] of Object.entries(OPTIONAL_SITE_ORIGIN_MAP)) {
    try { granted[kind] = (await chrome.permissions.contains({ origins: [origin] })) === true; }
    catch { granted[kind] = false; }
  }
  return granted;
}
async function hasOptionalSitePermissionForUrl(url) {
  const kind = siteKindFromUrl(url);
  if (kind === 'dot' || kind === 'chatgpt') return true;
  if (!kind || !OPTIONAL_SITE_ORIGIN_MAP[kind]) return false;
  if (typeof chrome.permissions?.contains !== 'function') return false;
  try { return (await chrome.permissions.contains({ origins: [OPTIONAL_SITE_ORIGIN_MAP[kind]] })) === true; }
  catch { return false; }
}
async function queryGrantedTargetTabs({ optionalOnly = false } = {}) {
  const optionalSites = await readOptionalSitePermissions();
  const origins = optionalOnly ? [] : ['https://chatgpt.com/*'];
  for (const [kind, pattern] of Object.entries(OPTIONAL_SITE_ORIGIN_MAP)) {
    if (optionalSites[kind]) origins.push(pattern);
  }
  if (!origins.length) return [];
  const queryUrl = origins.length === 1 ? origins[0] : origins;
  return chrome.tabs.query({ url: queryUrl }).catch(() => []);
}
function syncOptionalSiteContentScripts({ injectAllGrantedTabs = false, injectOptionalTabsOnly = false } = {}) {
  optionalScriptSyncQueue = optionalScriptSyncQueue.catch(() => undefined).then(async () => {
    const optionalSites = await readOptionalSitePermissions();
    const grantedOptional = Object.entries(OPTIONAL_SITE_ORIGIN_MAP)
      .filter(([kind]) => optionalSites[kind] === true)
      .map(([, pattern]) => pattern);
    if (typeof chrome.scripting?.getRegisteredContentScripts === 'function') {
      const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [OPTIONAL_CONTENT_SCRIPT_ID] }).catch(() => []);
      const existingMatches = Array.isArray(existing) && existing[0]?.matches ? existing[0].matches : null;
      const matchesIdentical = existingMatches
        && existingMatches.length === grantedOptional.length
        && grantedOptional.every((m, idx) => existingMatches[idx] === m);
      if (grantedOptional.length === 0) {
        if (existing?.length) await chrome.scripting.unregisterContentScripts?.({ ids: [OPTIONAL_CONTENT_SCRIPT_ID] }).catch(() => undefined);
      } else if (!matchesIdentical) {
        if (existing?.length) await chrome.scripting.unregisterContentScripts?.({ ids: [OPTIONAL_CONTENT_SCRIPT_ID] }).catch(() => undefined);
        await chrome.scripting.registerContentScripts?.([{
          id: OPTIONAL_CONTENT_SCRIPT_ID,
          matches: grantedOptional,
          js: ['dialog-classifier.js', 'content.js'],
          runAt: 'document_idle',
          persistAcrossSessions: true,
        }]).catch(() => undefined);
      }
    }
    if (injectAllGrantedTabs || injectOptionalTabsOnly) {
      const tabs = await queryGrantedTargetTabs({ optionalOnly: injectOptionalTabsOnly && !injectAllGrantedTabs });
      for (const tab of tabs) {
        if (!Number.isInteger(tab?.id) || tab.discarded || tab.frozen) continue;
        instrumentedExecuteScript({ target: { tabId: tab.id }, files: ['dialog-classifier.js', 'content.js'] })
          .then(frames => {
            if (validateTarget(tab.url)) recordVerifiedTopDocument(tab.id, normalizeUrl(tab.url), frames);
            return chrome.tabs.sendMessage(tab.id, { type: 'SCAN_DIALOG_CONTEXT' });
          })
          .catch(() => undefined);
      }
    }
    return optionalSites;
  });
  return optionalScriptSyncQueue;
}
function effectiveTakeoverLanguage(job) {
  const uiLang = getLanguage();
  const promptLang = inferPromptLanguage(currentPrompt(job), '');
  if (promptLang) return promptLang;
  if (job?.pendingTakeoverLanguage === 'zh_CN' || job?.pendingTakeoverLanguage === 'en') return job.pendingTakeoverLanguage;
  return uiLang;
}
function makeAgentStatus(overrides = {}, prev = null, now = Date.now()) {
  const nextState = AGENT_RUNTIME_STATES.includes(overrides.state) ? overrides.state
    : AGENT_RUNTIME_STATES.includes(prev?.state) ? prev.state : 'unknown';
  const sameStateSince = prev?.state === nextState && Number.isFinite(prev?.sinceAt) ? prev.sinceAt : now;
  const sinceAt = Number.isFinite(overrides.sinceAt) ? overrides.sinceAt : sameStateSince;
  const clearedByActiveState = ['working', 'idle', 'completed'].includes(nextState);
  const requestType = DECISION_REQUEST_TYPES.includes(overrides.requestType) ? overrides.requestType
    : clearedByActiveState ? 'none'
    : (DECISION_REQUEST_TYPES.includes(prev?.requestType) ? prev.requestType : 'none');
  const policyOutcome = DECISION_POLICY_OUTCOMES.includes(overrides.policyOutcome) ? overrides.policyOutcome
    : clearedByActiveState ? 'none'
    : (DECISION_POLICY_OUTCOMES.includes(prev?.policyOutcome) ? prev.policyOutcome : 'none');
  const fp = typeof overrides.decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(overrides.decisionFingerprint)
    ? overrides.decisionFingerprint
    : overrides.decisionFingerprint === null || clearedByActiveState ? null
    : (typeof prev?.decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(prev.decisionFingerprint) ? prev.decisionFingerprint : null);
  const recoveryStep = Number.isSafeInteger(overrides.recoveryStep) && overrides.recoveryStep >= 0
    ? overrides.recoveryStep
    : (nextState === 'verifying-recovery' && Number.isSafeInteger(prev?.recoveryStep) ? prev.recoveryStep : 0);
  const lastVerifiedAt = Number.isFinite(overrides.lastVerifiedAt) ? overrides.lastVerifiedAt
    : Number.isFinite(prev?.lastVerifiedAt) ? prev.lastVerifiedAt : null;
  return {
    state: nextState,
    requestType,
    policyOutcome,
    sinceAt,
    decisionFingerprint: fp,
    recoveryStep,
    lastVerifiedAt,
  };
}
function jobLogContext(job, trace = null, extra = {}) {
  const ctx = {};
  const targetKind = targetKindFromUrl(job?.url);
  if (targetKind) ctx.targetKind = targetKind;
  if (job?.runKind) ctx.runKind = job.runKind;
  if (typeof job?.autoAllow === 'boolean') ctx.autoAllow = job.autoAllow;
  if (typeof job?.autoAllowPromptFallback === 'boolean') ctx.autoAllowPromptFallback = job.autoAllowPromptFallback;
  if (typeof job?.autoAuthorizeTakeover === 'boolean') ctx.autoAuthorizeTakeover = job.autoAuthorizeTakeover;
  if (typeof job?.fullAutoApproval === 'boolean') ctx.fullAutoApproval = job.fullAutoApproval;
  if (typeof job?.enabled === 'boolean') ctx.enabled = job.enabled;
  if (typeof job?.taskId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(job.taskId)) ctx.taskId = job.taskId;
  ctx.tabBound = Number.isInteger(job?.tabId);
  if (Number.isSafeInteger(job?.sentCount) && job.sentCount >= 0) ctx.sentCount = job.sentCount;
  if (Number.isSafeInteger(job?.manualSentCount) && job.manualSentCount >= 0) ctx.manualSentCount = job.manualSentCount;
  if (Number.isSafeInteger(job?.unknownCount) && job.unknownCount >= 0) ctx.unknownCount = job.unknownCount;
  if (Number.isSafeInteger(job?.consecutiveTakeoverReplies) && job.consecutiveTakeoverReplies >= 0) ctx.consecutiveTakeoverReplies = job.consecutiveTakeoverReplies;
  if (Number.isSafeInteger(trace?.sequence) && trace.sequence >= 1) ctx.sequence = trace.sequence;
  if (Number.isSafeInteger(trace?.counters?.domWrites) && trace.counters.domWrites >= 0) ctx.domWrites = trace.counters.domWrites;
  if (Number.isSafeInteger(trace?.counters?.textChunks) && trace.counters.textChunks >= 0) ctx.textChunks = trace.counters.textChunks;
  if (Number.isFinite(trace?.timings?.maxDomWriteMs)) ctx.maxDomWriteMs = Math.max(0, trace.timings.maxDomWriteMs);
  return { ...ctx, ...extra };
}
function retainIncidentTraces(items) {
  const ordered = items.sort((a, b) => a.startedAt - b.startedAt || a.sequence - b.sequence);
  if (ordered.length <= INCIDENT_DELIVERY_LIMIT) return ordered;
  // Reserve up to half for unsuccessful deliveries; fill all other slots by recency.
  const reservedCap = Math.floor(INCIDENT_DELIVERY_LIMIT / 2);
  const reserved = new Set(ordered.filter(item => item.state !== 'sent').slice(-reservedCap));
  const recent = ordered.filter(item => !reserved.has(item)).slice(reserved.size - INCIDENT_DELIVERY_LIMIT);
  const kept = new Set([...reserved, ...recent]);
  return ordered.filter(item => kept.has(item));
}

function isIncidentTrace(trace) {
  if (!trace || typeof trace !== 'object' || Array.isArray(trace) || trace.state === 'running') return false;
  if (trace.state !== 'sent') return true;
  if (trace.reason === 'takeover-replied' || trace.reason === 'approval-prompt-replied' || trace.reason === 'receipt-timeout') return true;
  const c = trace.counters;
  return Boolean(c && ((c.slowChunks || 0) > 0 || (c.chunkSettlementRestarts || 0) > 0
    || (c.transportErrors || 0) > 0 || (c.leaseRenewals || 0) >= 6 || (c.emptyComposerRecoveries || 0) > 0));
}

function clearDeliveryDiagnostics() {
  diagnosticEpoch++;
  const epoch = diagnosticEpoch;
  diagnosticDiscardPrevious = true;
  incidentDiscardPrevious = true;
  incidentDeliveriesCleaned = false;
  diagnosticReportedClearFailure = null;
  diagnosticReadInvalidation.invalidate();
  diagnosticReadInvalidation = invalidation();
  diagnosticSnapshots.clear();
  diagnosticWriteFailures = 0;
  diagnosticHealthPending = null;
  diagnosticLastPersistedState = 'available';
  for (const pending of pendingPageResults.values()) { clearTimeout(pending.traceTimer); pending.trace = null; }
  // Wait only for an admitted write, not a drain that may itself await Clear.
  const priorHealth = diagnosticHealthWrite;
  const priorWrite = diagnosticStorageWrite;
  diagnosticClearBarrier = Promise.all([diagnosticClearBarrier.catch(() => undefined), priorHealth.catch(() => undefined), priorWrite.catch(() => undefined)])
    .then(async () => {
      await chrome.storage.local.remove(['deliveryDiagnostics', 'incidentDeliveries', 'diagnosticsHealth', 'deliveryEvictions']);
      await chrome.storage.session.remove('diagnosticsHealth');
      if (epoch === diagnosticEpoch) {
        diagnosticDiscardPrevious = false;
        incidentDiscardPrevious = false;
      }
    });
  return diagnosticClearBarrier;
}

// Diagnostics have an independent queue and can never hold cancellation or
// authorize a submission. Coalesce live snapshots instead of logging each poll.
function persistDeliveryTrace(trace, epoch = diagnosticEpoch) {
  const snapshot = sanitizeDeliveryDiagnostics(trace);
  if (!snapshot || epoch !== diagnosticEpoch) return diagnosticQueue;
  diagnosticSnapshots.set(snapshot.sequence, { snapshot, epoch });
  while (diagnosticSnapshots.size > DELIVERY_LIMIT) diagnosticSnapshots.delete(diagnosticSnapshots.keys().next().value);
  if (diagnosticDraining) return diagnosticQueue;
  diagnosticDraining = true;
  diagnosticQueue = (async () => {
    try { while (diagnosticSnapshots.size) {
      const failuresBeforeBatch = diagnosticWriteFailures;
      let batchHadFailure = false;
      const barrier = diagnosticClearBarrier;
      await barrier.catch(() => {
        batchHadFailure = true;
        if (barrier === diagnosticClearBarrier && diagnosticReportedClearFailure !== barrier) {
          diagnosticReportedClearFailure = barrier;
          diagnosticFailure();
        }
      });
      if (barrier !== diagnosticClearBarrier) continue;
      if (!diagnosticSnapshots.size) break;
      const batch = [...diagnosticSnapshots.values()]; diagnosticSnapshots.clear();
      const currentEpoch = batch.at(-1).epoch;
      const signal = diagnosticReadInvalidation;
      const healthTimer = setTimeout(() => { batchHadFailure = true; diagnosticFailure(currentEpoch); }, 2000);
      try {
        const result = await readUntilInvalidated(() => chrome.storage.local.get(['deliveryDiagnostics', 'deliveryEvictions']), signal);
        if (result.invalidated || currentEpoch !== diagnosticEpoch) continue;
        if (result.error) throw result.error;
        const stored = result.value;
        const previous = !diagnosticDiscardPrevious && Array.isArray(stored.deliveryDiagnostics) ? stored.deliveryDiagnostics : [];
        const fresh = batch.filter(item => item.epoch === diagnosticEpoch).map(item => item.snapshot);
        const ids = new Set(fresh.map(item => item.sequence));
        const traces = previous.map(sanitizeDeliveryDiagnostics).filter(Boolean).filter(item => !ids.has(item.sequence));
        const freshIncidents = fresh.filter(isIncidentTrace);
        let incidentUpdate = {};
        let markIncCleaned = false;
        if (currentEpoch === diagnosticEpoch && (freshIncidents.length > 0 || !incidentDeliveriesCleaned || incidentDiscardPrevious)) {
          if (!incidentDeliveriesCleaned || incidentDiscardPrevious) {
            await diagnosticStorageWrite.catch(() => undefined);
            if (signal.aborted || currentEpoch !== diagnosticEpoch) continue;
          }
          try {
            const incResult = await readUntilInvalidated(() => chrome.storage.local.get('incidentDeliveries'), signal);
            if (incResult.error) {
              batchHadFailure = true;
              diagnosticFailure(currentEpoch);
            } else if (!incResult.invalidated && currentEpoch === diagnosticEpoch) {
              const rawStored = incResult.value?.incidentDeliveries;
              const prevInc = !incidentDiscardPrevious && Array.isArray(rawStored) ? rawStored : [];
              const sanitizedPrev = prevInc.map(sanitizeDeliveryDiagnostics).filter(Boolean).filter(isIncidentTrace);
              const freshIncKeys = new Set(freshIncidents.map(item => `${item.sequence}:${item.startedAt}`));
              const keptInc = sanitizedPrev.filter(item => !freshIncKeys.has(`${item.sequence}:${item.startedAt}`));
              const nextInc = retainIncidentTraces([...keptInc, ...freshIncidents]);
              const rawChanged = rawStored === undefined
                ? nextInc.length > 0
                : (!Array.isArray(rawStored) || JSON.stringify(nextInc) !== JSON.stringify(rawStored));
              if (incidentDiscardPrevious || freshIncidents.length > 0 || rawChanged) {
                incidentUpdate = { incidentDeliveries: nextInc };
              }
              markIncCleaned = true;
            }
          } catch { batchHadFailure = true; diagnosticFailure(currentEpoch); }
        }
        const ordered = [...traces, ...fresh].sort((a, b) => a.sequence - b.sequence);
        const nextDiagPersistence = (diagnosticWriteFailures === failuresBeforeBatch && !batchHadFailure)
          ? diagnosticLastPersistedState
          : (diagnosticWriteFailures ? 'degraded' : 'available');
        const write = chrome.storage.local.set({ deliveryDiagnostics: ordered.slice(-DELIVERY_LIMIT),
          deliveryEvictions: evictionCounts(diagnosticDiscardPrevious ? null : stored.deliveryEvictions, ordered.slice(0, -DELIVERY_LIMIT)),
          ...incidentUpdate,
          diagnosticsHealth: { persistence: nextDiagPersistence, writeFailures: diagnosticWriteFailures } });
        diagnosticStorageWrite = write;
        await write;
        if (currentEpoch === diagnosticEpoch) {
          diagnosticDiscardPrevious = false;
          if (markIncCleaned) {
            incidentDeliveriesCleaned = true;
            incidentDiscardPrevious = false;
          }
          if (diagnosticWriteFailures === failuresBeforeBatch
              && !batchHadFailure
              && diagnosticWriteFailures > 0
              && diagnosticLastPersistedState === 'degraded'
              && !activityDraining
              && activityEvents.length === 0) {
            diagnosticHealthPending = { epoch: currentEpoch, persistence: 'available', writeFailures: diagnosticWriteFailures };
            if (!diagnosticHealthDraining) void drainDiagnosticHealth();
          }
        }
      } catch { batchHadFailure = true; diagnosticFailure(currentEpoch); }
      finally { clearTimeout(healthTimer); }
    } } finally {
      // Release ownership in the same reaction as the final empty-map check.
      diagnosticDraining = false;
      if (diagnosticSnapshots.size) {
        const next = [...diagnosticSnapshots.values()].at(-1);
        void persistDeliveryTrace(next.snapshot, next.epoch);
      }
    }
  })();
  return diagnosticQueue;
}
async function raceWithTimeout(promise, ms = 250) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise).then(value => ({ timedOut: false, value, error: null }), error => ({ timedOut: false, error })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function newDeliveryTrace() {
  let timer;
  const epoch = diagnosticEpoch;
  try {
    const observed = await Promise.race([chrome.storage.local.get('deliveryDiagnostics'),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })]);
    if (epoch !== diagnosticEpoch) return null;
    if (!observed) { diagnosticFailure(epoch); return null; }
    const stored = observed.deliveryDiagnostics;
    for (const item of Array.isArray(stored) ? stored : []) if (Number.isSafeInteger(item?.sequence)) diagnosticSequence = Math.max(diagnosticSequence, item.sequence);
    if (diagnosticSequence >= Number.MAX_SAFE_INTEGER) { diagnosticFailure(epoch); return null; }
    return createDeliveryTrace(++diagnosticSequence, Date.now());
  } catch { diagnosticFailure(epoch); return null; }
  finally { clearTimeout(timer); }
}
function deliveryProgress(pending, patch = {}, flush = false) {
  if (!pending?.trace) return;
  const now = Date.now();
  const before = `${pending.trace.stage}:${pending.trace.reason}`;
  const beforeDomWrites = pending.trace.counters?.domWrites || 0;
  const beforeFillCalls = pending.trace.counters?.fillCalls || 0;
  const beforeModelWrites = pending.trace.counters?.modelWrites || 0;
  pending.trace = updateDeliveryTrace(pending.trace, { ...patch, stage: patch.stage ?? pending.stage }, now);
  const writesAdvanced = (pending.trace.counters?.domWrites || 0) !== beforeDomWrites
    || (pending.trace.counters?.fillCalls || 0) !== beforeFillCalls
    || (pending.trace.counters?.modelWrites || 0) !== beforeModelWrites;
  if (flush || before !== `${pending.trace.stage}:${pending.trace.reason}` || writesAdvanced || now - (pending.lastTraceWrite || 0) >= 10000) {
    pending.lastTraceWrite = now;
    if (!pending.traceTimer) pending.traceTimer = setTimeout(() => {
      pending.traceTimer = null; void persistDeliveryTrace(pending.trace, pending.diagnosticEpoch);
    }, flush ? 0 : 1000);
  }
}
function deliveryCounter(pending, name, increment = 1) {
  if (!pending?.trace) return;
  deliveryProgress(pending, { counters: { [name]: (pending.trace.counters?.[name] || 0) + increment } });
}
function pageProgress(pending, progress, source, flush = false) {
  if (!pending || !progress || typeof progress !== 'object') return;
  if (progress.observations?.manualPending === true
      || Number.isSafeInteger(progress.counters?.manualIntents) && progress.counters.manualIntents > 0) pending.manualSubmission = true;
  if (Number.isSafeInteger(progress.counters?.dispatchAttempts) && progress.counters.dispatchAttempts > 0) pending.dispatched = true;
  if (!pending.trace) return;
  const seen = (pending.pageProgressTotals ??= {})[source] ??= { counters: {}, timings: {} };
  const patch = { counters: {}, timings: {}, observations: progress.observations };
  if (progress.method && progress.method !== 'none') patch.method = progress.method;
  for (const group of ['counters', 'timings']) for (const name of Object.keys(pending.trace[group] || {})) {
    if (name === 'preSubmitTransportBackoffs' || name === 'maxPreSubmitTransportBackoffMs') continue;
    const value = progress[group]?.[name];
    if ((source === 'adapter' && ['pageAdmissions', 'authorizationChecks', 'leaseRenewals'].includes(name))) continue;
    if (source === 'adapter' && name === 'dispatchAttempts' && pending.ownsModelStages) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER
      || (group === 'counters' && !Number.isSafeInteger(value)) || ['elapsedMs', 'stageElapsedMs'].includes(name)) continue;
    const prior = seen[group][name] || 0;
    if (value >= prior) {
      // Reattached page counters include work already observed by the previous worker.
      const cumulative = pending.delivery?.resumeInvocation || name.startsWith('max') || name === 'manualIntents';
      patch[group][name] = cumulative ? Math.max(pending.trace[group][name] || 0, value)
        : Math.min(Number.MAX_SAFE_INTEGER, (pending.trace[group][name] || 0) + (value - prior));
      seen[group][name] = value;
    }
  }
  if (source !== 'adapter' || !pending.ownsModelStages) {
    if (progress.stage) pending.stage = progress.stage;
    patch.stage = progress.stage; patch.reason = progress.reason;
  }
  deliveryProgress(pending, patch, flush);
}

function transact(callback) {
  const enqueuedAt = Date.now();
  transactQueueCount += 1;
  if (transactQueueCount > transactWaitPeak) transactWaitPeak = transactQueueCount;
  const meta = ensureTelemetryMetaBuckets();
  meta.contention.transactCalls = (meta.contention.transactCalls || 0) + 1;
  if (transactWaitPeak > (meta.contention.transactPeak || 0)) {
    meta.contention.transactPeak = transactWaitPeak;
  }
  const run = async () => {
    const startedAt = Date.now();
    const waitMs = Math.max(0, startedAt - enqueuedAt);
    if (waitMs > lastLockWaitMaxMs) lastLockWaitMaxMs = waitMs;
    if (waitMs > (meta.contention.lockWaitMaxMs || 0)) meta.contention.lockWaitMaxMs = waitMs;
    meta.contention.lockWaitMsHist = bumpHist(meta.contention.lockWaitMsHist, bucketDurationMs(waitMs));
    try {
      return await callback();
    } finally {
      const heldMs = Math.max(0, Date.now() - startedAt);
      if (heldMs > (meta.contention.transactMaxMs || 0)) meta.contention.transactMaxMs = heldMs;
      transactQueueCount = Math.max(0, transactQueueCount - 1);
    }
  };
  const work = stateQueue.then(run, run);
  stateQueue = work.catch(() => undefined);
  return work;
}
const token = () => crypto.randomUUID();
// Exceptions may contain browser/page data. Only our fixed messages enter logs.
const errorMessage = error => error?.safeMessage || t('操作未完成，请检查目标页面和扩展权限后再试。');
function fail(message) { const error = new Error(message); error.safeMessage = message; return error; }

// Older builds stored rendered status text, sometimes without a diagnostic code.
const retiredDraftNotice = message => typeof message === 'string' && [
  'Content changed after filling; the draft was preserved',
  'Content changed after refilling; the draft was preserved',
  'The composer content changed and was preserved.',
  'The composer changed before interruption; its content was preserved.',
  'The composer contains a draft or attachments; skipping this cycle.',
  'A new draft or attachments were detected; skipping this cycle.',
  'Another draft or attachments were detected after interruption and preserved.',
  '填写后检测到内容变化，已保留草稿',
  '重新填写后检测到内容变化，已保留草稿',
  '输入框内容发生变化，已保留当前内容。',
  '打断前输入框发生变化，已保留当前内容。',
  '输入框已有草稿或附件，本次跳过。',
  '检测到新草稿或附件，本次跳过。',
  '打断后检测到其他草稿或附件，已保留。',
].some(prefix => message.startsWith(prefix));

async function getTasksState() {
  const [jobRes, stored] = await Promise.all([
    chrome.storage.session.get('job'),
    chrome.storage.session.get([TASKS_KEY, ACTIVE_TASK_ID_KEY]),
  ]);
  const normalized = normalizeTaskMap(stored?.[TASKS_KEY], jobRes?.job || null, stored?.[ACTIVE_TASK_ID_KEY] ?? null, MAX_PARALLEL_TASKS);
  const keys = Object.keys(normalized.tasks);
  const legacySessionJob = jobRes?.job;
  // Single-task in-place legacy overlay only: never resurrect deleted tasks or overwrite multi-task maps.
  if (keys.length === 1 && isPlainObj(legacySessionJob) && legacySessionJob.id === keys[0]
      && JSON.stringify(normalized.tasks[keys[0]]) !== JSON.stringify(legacySessionJob)) {
    normalized.tasks[keys[0]] = legacySessionJob;
    normalized.activeTaskId = keys[0];
  }
  return normalized;
}
async function getTasks() {
  return (await getTasksState()).tasks;
}
async function getActiveTaskId() {
  return (await getTasksState()).activeTaskId;
}
async function getJob(taskId = null) {
  const { tasks, activeTaskId } = await getTasksState();
  if (taskId !== null && taskId !== undefined) {
    return Object.hasOwn(tasks, taskId) ? tasks[taskId] : null;
  }
  return activeTaskId && Object.hasOwn(tasks, activeTaskId) ? tasks[activeTaskId] : null;
}
async function setActiveTaskId(taskId) {
  if (typeof taskId !== 'string' || !taskId) throw fail(t('任务未找到或已移除。'));
  const [taskState, sessionMeta] = await Promise.all([
    getTasksState(),
    chrome.storage.session.get([ACTIVE_DOM_INVOCATIONS_KEY]),
  ]);
  const { tasks } = taskState;
  if (!Object.hasOwn(tasks, taskId)) throw fail(t('任务未找到或已移除。'));
  const target = tasks[taskId];
  const invocations = isPlainObj(sessionMeta?.[ACTIVE_DOM_INVOCATIONS_KEY]) ? sessionMeta[ACTIVE_DOM_INVOCATIONS_KEY] : {};
  await chrome.storage.session.set({
    [ACTIVE_TASK_ID_KEY]: taskId,
    job: target,
    [DOM_INVOCATION]: Object.hasOwn(invocations, taskId) ? (invocations[taskId] || null) : null,
  });
  try {
    const localState = await chrome.storage.local.get([RESUME_TASKS_KEY, 'resumeJob', MOST_RECENT_PAUSED_RUNS_KEY]);
    const resumeTasks = normalizeTaskMap(localState?.[RESUME_TASKS_KEY], localState?.resumeJob || null, taskId, MAX_PARALLEL_TASKS).tasks;
    const mirror = Object.hasOwn(resumeTasks, taskId) ? resumeTasks[taskId] : null;
    const pausedRuns = isPlainObj(localState?.[MOST_RECENT_PAUSED_RUNS_KEY]) ? localState[MOST_RECENT_PAUSED_RUNS_KEY] : {};
    if (mirror) await chrome.storage.local.set({ resumeJob: mirror });
    else await chrome.storage.local.remove('resumeJob');
    if (typeof pausedRuns[taskId] === 'string' && pausedRuns[taskId]) {
      await chrome.storage.local.set({ [PAUSE_MARKER]: pausedRuns[taskId] });
    } else {
      await chrome.storage.local.remove(PAUSE_MARKER);
    }
  } catch { /* Mirror update is best-effort for active tab switch. */ }
  return target;
}
async function recordPausedRunMarker(taskId, runId, isMirror) {
  if (typeof taskId !== 'string' || !taskId || typeof runId !== 'string' || !runId) return;
  try {
    const stored = await chrome.storage.local.get(MOST_RECENT_PAUSED_RUNS_KEY);
    const map = isPlainObj(stored?.[MOST_RECENT_PAUSED_RUNS_KEY]) ? { ...stored[MOST_RECENT_PAUSED_RUNS_KEY] } : {};
    map[taskId] = runId;
    await chrome.storage.local.set({
      [MOST_RECENT_PAUSED_RUNS_KEY]: map,
      ...(isMirror ? { [PAUSE_MARKER]: runId } : {}),
    });
  } catch { /* Still try saving the paused job. */ }
}
async function setActiveDomInvocation(taskId, invocation) {
  if (typeof taskId !== 'string' || !taskId) return;
  const sessionState = await chrome.storage.session.get([TASKS_KEY, ACTIVE_TASK_ID_KEY, 'job', ACTIVE_DOM_INVOCATIONS_KEY]);
  const { tasks, activeTaskId } = normalizeTaskMap(sessionState?.[TASKS_KEY], sessionState?.job || null, sessionState?.[ACTIVE_TASK_ID_KEY] ?? null, MAX_PARALLEL_TASKS);
  const invocations = isPlainObj(sessionState?.[ACTIVE_DOM_INVOCATIONS_KEY]) ? { ...sessionState[ACTIVE_DOM_INVOCATIONS_KEY] } : {};
  if (invocation) invocations[taskId] = invocation;
  else delete invocations[taskId];
  const isMirror = taskId === activeTaskId || Object.keys(tasks).length <= 1;
  await chrome.storage.session.set({
    [ACTIVE_DOM_INVOCATIONS_KEY]: invocations,
    ...(isMirror ? { [DOM_INVOCATION]: invocation || null } : {}),
  });
}
const migrateDelivery = value => value && value.deliveryBehaviorVersion !== DELIVERY_BEHAVIOR_VERSION
  ? { ...value, waitForIdle: false, deliveryBehaviorVersion: DELIVERY_BEHAVIOR_VERSION } : value;
async function getConfig() {
  return readConfig(migrateDelivery((await chrome.storage.local.get('config')).config), { allowEmpty: true });
}
function writeDraftVersion(generation, revision) {
  return chrome.storage.session.set({ [DRAFT_VERSION_KEY]: { generation, revision } });
}
async function initializeDraftVersion() {
  try {
    const sessionState = await chrome.storage.session.get([DRAFT_VERSION_KEY, VERIFIED_TOP_DOCS_KEY]);
    hydrateVerifiedTopDocumentsFromObject(sessionState?.[VERIFIED_TOP_DOCS_KEY]);
    const saved = sessionState?.[DRAFT_VERSION_KEY];
    if (draftClearPending) return;
    if (typeof saved?.generation === 'string' && saved.generation &&
        Number.isSafeInteger(saved.revision) && saved.revision >= 0) {
      draftGeneration = saved.generation;
      draftRevision = saved.revision;
    } else await writeDraftVersion(draftGeneration, draftRevision);
  } catch { /* Keep the new in-memory generation and require panels to reload. */ }
}
function saveDraft(message) {
  const work = draftQueue.then(async () => {
    if (draftClearPending || draftClearFailed || message.generation !== draftGeneration
        || !Number.isSafeInteger(message.revision) || message.revision !== draftRevision) {
      return { ok: false, conflict: true, draftGeneration, draftRevision };
    }
    if (!message.config || typeof message.config !== 'object' || Array.isArray(message.config)
        || !message.base || typeof message.base !== 'object' || Array.isArray(message.base))
      throw fail(t('无效请求。'));
    const config = readConfig(message.config, { allowEmpty: true });
    const base = readConfig(message.base, { allowEmpty: true });
    const current = await getConfig();
    if (draftClearPending || draftClearFailed || message.generation !== draftGeneration || message.revision !== draftRevision
        || JSON.stringify(current) !== JSON.stringify(base)) {
      return { ok: false, conflict: true, draftGeneration, draftRevision };
    }
    await chrome.storage.local.set({ config });
    if (draftClearPending || message.generation !== draftGeneration) return { ok: false, conflict: true, draftGeneration, draftRevision };
    draftRevision++;
    const revision = draftRevision;
    // The canonical base check still rejects stale content if version persistence fails.
    try { await writeDraftVersion(message.generation, revision); } catch {}
    if (draftClearPending || message.generation !== draftGeneration) return { ok: false, conflict: true, draftGeneration, draftRevision };
    return { ok: true, draftGeneration, draftRevision: revision };
  });
  draftQueue = work.catch(() => undefined);
  return work;
}
function saveTemplates(message) {
  const work = draftQueue.then(async () => {
    if (draftClearPending || draftClearFailed || message.generation !== draftGeneration)
      return { ok: false, conflict: true };
    const valid = value => Array.isArray(value) && value.length <= 30 && value.every(item =>
      item && typeof item === 'object' && !Array.isArray(item) && typeof item.id === 'string'
      && typeof item.name === 'string' && typeof item.prompt === 'string' && Array.isArray(item.queue)
      && ['repeat', 'queue-loop', 'queue-once'].includes(item.mode));
    if (!valid(message.base) || !valid(message.templates)) throw fail(t('无效请求。'));
    const current = (await chrome.storage.local.get('templates')).templates ?? [];
    if (draftClearPending || draftClearFailed || message.generation !== draftGeneration
        || JSON.stringify(current) !== JSON.stringify(message.base)) return { ok: false, conflict: true };
    await chrome.storage.local.set({ templates: message.templates });
    if (draftClearPending || draftClearFailed || message.generation !== draftGeneration)
      return { ok: false, conflict: true };
    return { ok: true };
  });
  draftQueue = work.catch(() => undefined);
  return work;
}
async function persistActivation(job, options = {}) {
  const replaceAll = options?.replaceAll === true;
  const replacedTaskIds = Array.isArray(options?.replacedTaskIds) ? options.replacedTaskIds : [];
  const makeActive = options?.makeActive !== false;
  const sessionState = await chrome.storage.session.get([TASKS_KEY, ACTIVE_TASK_ID_KEY, 'job', PENDING_ACTIVATION_RUNS_KEY]);
  const { tasks: existingTasks, activeTaskId: existingActiveId } = normalizeTaskMap(
    sessionState?.[TASKS_KEY],
    sessionState?.job || null,
    sessionState?.[ACTIVE_TASK_ID_KEY] ?? null,
    MAX_PARALLEL_TASKS
  );
  let nextTasks;
  if (replaceAll) {
    nextTasks = { [job.id]: job };
  } else {
    nextTasks = { ...existingTasks };
    for (const rid of replacedTaskIds) delete nextTasks[rid];
    nextTasks[job.id] = job;
  }
  const nextActiveId = makeActive
    ? job.id
    : (existingActiveId && Object.hasOwn(nextTasks, existingActiveId) ? existingActiveId : job.id);
  const isMirror = job.id === nextActiveId || Object.keys(nextTasks).length <= 1;
  const nextPendingRuns = !replaceAll && isPlainObj(sessionState?.[PENDING_ACTIVATION_RUNS_KEY])
    ? { ...sessionState[PENDING_ACTIVATION_RUNS_KEY] }
    : {};
  for (const rid of replacedTaskIds) delete nextPendingRuns[rid];
  nextPendingRuns[job.id] = job.runId;
  // Record the pending run in the same write as the session snapshot. The
  // matching local snapshot is the commit record if the worker stops here.
  await chrome.storage.session.set({
    [TASKS_KEY]: nextTasks,
    [ACTIVE_TASK_ID_KEY]: nextActiveId,
    job: nextTasks[nextActiveId] || null,
    [PENDING_ACTIVATION_RUNS_KEY]: nextPendingRuns,
    ...(isMirror ? { [ACTIVATION_MARKER]: job.runId } : {}),
  });
  const localState = await chrome.storage.local.get([RESUME_TASKS_KEY, 'resumeJob']);
  const existingResume = normalizeTaskMap(localState?.[RESUME_TASKS_KEY], localState?.resumeJob || null, nextActiveId, MAX_PARALLEL_TASKS).tasks;
  let nextResumeTasks;
  if (replaceAll) {
    nextResumeTasks = { [job.id]: job };
  } else {
    nextResumeTasks = { ...existingResume };
    for (const rid of replacedTaskIds) delete nextResumeTasks[rid];
    nextResumeTasks[job.id] = job;
  }
  await chrome.storage.local.set({
    [RESUME_TASKS_KEY]: nextResumeTasks,
    resumeJob: nextActiveId && Object.hasOwn(nextResumeTasks, nextActiveId) ? nextResumeTasks[nextActiveId] : null,
  });
  try {
    const postSession = await chrome.storage.session.get([PENDING_ACTIVATION_RUNS_KEY, ACTIVATION_MARKER]);
    const cleaned = isPlainObj(postSession?.[PENDING_ACTIVATION_RUNS_KEY]) ? { ...postSession[PENDING_ACTIVATION_RUNS_KEY] } : {};
    if (cleaned[job.id] === job.runId) delete cleaned[job.id];
    await chrome.storage.session.set({ [PENDING_ACTIVATION_RUNS_KEY]: cleaned });
    if (postSession?.[ACTIVATION_MARKER] === job.runId || isMirror) {
      await chrome.storage.session.remove(ACTIVATION_MARKER).catch(() => undefined);
    }
  } catch { /* Non-fatal cleanup. */ }
}
async function setJob(job, taskId = null, options = {}) {
  bumpTaskStateEpoch({ clearCache: !job && !taskId });
  if (!job && taskId) clearRunPermitCacheForTask(taskId);
  if (job) {
    const sessionState = await chrome.storage.session.get([TASKS_KEY, ACTIVE_TASK_ID_KEY, 'job', ACTIVE_DOM_INVOCATIONS_KEY]);
    const { tasks: existingTasks, activeTaskId: existingActiveId } = normalizeTaskMap(
      sessionState?.[TASKS_KEY],
      sessionState?.job || null,
      sessionState?.[ACTIVE_TASK_ID_KEY] ?? null,
      MAX_PARALLEL_TASKS
    );
    const targetId = taskId || job.id || existingActiveId;
    const savedJob = job.id === targetId ? job : { ...job, id: targetId };
    const nextTasks = { ...existingTasks, [targetId]: savedJob };
    const nextActiveId = options?.makeActive === true
      ? targetId
      : (existingActiveId && Object.hasOwn(nextTasks, existingActiveId) ? existingActiveId : targetId);
    const isMirror = targetId === nextActiveId || Object.keys(nextTasks).length <= 1;
    const nextInvocations = isPlainObj(sessionState?.[ACTIVE_DOM_INVOCATIONS_KEY])
      ? { ...sessionState[ACTIVE_DOM_INVOCATIONS_KEY] }
      : {};
    if (savedJob.phase !== 'sending') delete nextInvocations[targetId];
    // Session state is the cancellation authority. Persistent state is only a
    // recovery plan; tab IDs from a previous browser session are never trusted.
    await chrome.storage.session.set({
      [TASKS_KEY]: nextTasks,
      [ACTIVE_TASK_ID_KEY]: nextActiveId,
      job: nextTasks[nextActiveId] || null,
      [ACTIVE_DOM_INVOCATIONS_KEY]: nextInvocations,
      ...(savedJob.phase !== 'sending' && isMirror ? { [DOM_INVOCATION]: null } : {}),
    });
    if (options?.skipLocalMirror === true && savedJob.enabled && savedJob.phase === 'sending') {
      return;
    }
    try {
      const localState = await chrome.storage.local.get([RESUME_TASKS_KEY, 'resumeJob']);
      const existingResume = normalizeTaskMap(localState?.[RESUME_TASKS_KEY], localState?.resumeJob || null, nextActiveId, MAX_PARALLEL_TASKS).tasks;
      const nextResumeTasks = { ...existingResume, [targetId]: savedJob };
      await chrome.storage.local.set({
        [RESUME_TASKS_KEY]: nextResumeTasks,
        resumeJob: nextActiveId && Object.hasOwn(nextResumeTasks, nextActiveId) ? nextResumeTasks[nextActiveId] : null,
      });
    } catch (error) {
      if (savedJob.enabled) throw error;
      const storedFence = (await chrome.storage.local.get('submissionFenceUntil')).submissionFenceUntil;
      const storedFenceMapRaw = (await chrome.storage.local.get(SUBMISSION_FENCE_BY_TASK_KEY))[SUBMISSION_FENCE_BY_TASK_KEY];
      const nextFenceMap = isPlainObj(storedFenceMapRaw) ? { ...storedFenceMapRaw } : {};
      const resumeSnapshot = await chrome.storage.local.get([RESUME_TASKS_KEY, 'resumeJob']);
      const freshResumeTasks = normalizeTaskMap(resumeSnapshot?.[RESUME_TASKS_KEY], resumeSnapshot?.resumeJob || null, nextActiveId, MAX_PARALLEL_TASKS).tasks;
      const oldJob = Object.hasOwn(freshResumeTasks, targetId)
        ? freshResumeTasks[targetId]
        : (resumeSnapshot?.resumeJob?.id === targetId ? resumeSnapshot.resumeJob : null);
      const deadlines = [nextFenceMap[targetId], savedJob.submissionFenceUntil, oldJob?.submissionFenceUntil,
        oldJob?.phase === 'sending' && oldJob.runKind !== 'reply-check' ? oldJob.runDeadline : null]
        .filter(value => Number.isFinite(value) && value > Date.now());
      if (deadlines.length) {
        nextFenceMap[targetId] = Math.max(...deadlines);
        await chrome.storage.local.set({ [SUBMISSION_FENCE_BY_TASK_KEY]: nextFenceMap });
        const scalarDeadlines = [storedFence, ...Object.values(nextFenceMap)]
          .filter(value => Number.isFinite(value) && value > Date.now());
        if (scalarDeadlines.length) {
          await chrome.storage.local.set({ submissionFenceUntil: Math.max(...scalarDeadlines) });
        }
      }
      // If a paused snapshot cannot be saved, discard stale running recovery for ONLY this task.
      // All sibling entries in resumeTasks remain intact.
      delete freshResumeTasks[targetId];
      const hasSiblings = Object.keys(freshResumeTasks).length > 0;
      const nextMirror = nextActiveId && Object.hasOwn(freshResumeTasks, nextActiveId) ? freshResumeTasks[nextActiveId] : null;
      if (hasSiblings) {
        await chrome.storage.local.set({
          [RESUME_TASKS_KEY]: freshResumeTasks,
          ...(nextMirror ? { resumeJob: nextMirror } : {}),
        });
        if (!nextMirror) await chrome.storage.local.remove('resumeJob');
      } else {
        // An empty map masks the legacy mirror on restart. Remove the last
        // task and its mirror together so failed removal remains recoverable.
        await chrome.storage.local.remove([RESUME_TASKS_KEY, 'resumeJob']);
      }
      const verify = await chrome.storage.local.get([RESUME_TASKS_KEY, 'resumeJob']);
      if ((isPlainObj(verify?.[RESUME_TASKS_KEY]) && Object.hasOwn(verify[RESUME_TASKS_KEY], targetId))
          || (verify?.resumeJob?.id === targetId)) throw error;
    }
  } else if (taskId) {
    const sessionState = await chrome.storage.session.get([TASKS_KEY, ACTIVE_TASK_ID_KEY, 'job', ACTIVE_DOM_INVOCATIONS_KEY, PENDING_ACTIVATION_RUNS_KEY, DOM_INVOCATION, ACTIVATION_MARKER]);
    const { tasks: existingTasks, activeTaskId: existingActiveId } = normalizeTaskMap(
      sessionState?.[TASKS_KEY],
      sessionState?.job || null,
      sessionState?.[ACTIVE_TASK_ID_KEY] ?? null,
      MAX_PARALLEL_TASKS
    );
    const removed = removeTaskFromMap(existingTasks, taskId, existingActiveId);
    const nextInvocations = isPlainObj(sessionState?.[ACTIVE_DOM_INVOCATIONS_KEY]) ? { ...sessionState[ACTIVE_DOM_INVOCATIONS_KEY] } : {};
    delete nextInvocations[taskId];
    const nextActivations = isPlainObj(sessionState?.[PENDING_ACTIVATION_RUNS_KEY]) ? { ...sessionState[PENDING_ACTIVATION_RUNS_KEY] } : {};
    const removedActivationRun = nextActivations[taskId];
    delete nextActivations[taskId];
    const sessionPayload = {
      [TASKS_KEY]: removed.tasks,
      [ACTIVE_TASK_ID_KEY]: removed.activeTaskId,
      job: removed.activeTaskId ? (removed.tasks[removed.activeTaskId] || null) : null,
      [ACTIVE_DOM_INVOCATIONS_KEY]: nextInvocations,
      [PENDING_ACTIVATION_RUNS_KEY]: nextActivations,
      [DOM_INVOCATION]: removed.activeTaskId && Object.hasOwn(nextInvocations, removed.activeTaskId)
        ? (nextInvocations[removed.activeTaskId] || null) : null,
    };
    await chrome.storage.session.set(sessionPayload);
    if (removed.activeTaskId === null || (removedActivationRun && sessionState?.[ACTIVATION_MARKER] === removedActivationRun)) {
      await chrome.storage.session.remove(ACTIVATION_MARKER).catch(() => undefined);
    }
    const localState = await chrome.storage.local.get([RESUME_TASKS_KEY, 'resumeJob', MOST_RECENT_PAUSED_RUNS_KEY]);
    const existingResume = normalizeTaskMap(localState?.[RESUME_TASKS_KEY], localState?.resumeJob || null, removed.activeTaskId, MAX_PARALLEL_TASKS).tasks;
    delete existingResume[taskId];
    const nextPausedRuns = isPlainObj(localState?.[MOST_RECENT_PAUSED_RUNS_KEY]) ? { ...localState[MOST_RECENT_PAUSED_RUNS_KEY] } : {};
    delete nextPausedRuns[taskId];
    const nextMirror = removed.activeTaskId && Object.hasOwn(existingResume, removed.activeTaskId) ? existingResume[removed.activeTaskId] : null;
    const nextPausedMirror = removed.activeTaskId && typeof nextPausedRuns[removed.activeTaskId] === 'string' && nextPausedRuns[removed.activeTaskId]
      ? nextPausedRuns[removed.activeTaskId] : null;
    await chrome.storage.local.set({
      [RESUME_TASKS_KEY]: existingResume,
      [MOST_RECENT_PAUSED_RUNS_KEY]: nextPausedRuns,
      ...(nextMirror ? { resumeJob: nextMirror } : {}),
    });
    if (!nextPausedMirror) {
      await chrome.storage.local.remove(PAUSE_MARKER).catch(() => undefined);
    } else {
      await chrome.storage.local.set({ [PAUSE_MARKER]: nextPausedMirror }).catch(() => undefined);
    }
    if (!nextMirror) await chrome.storage.local.remove('resumeJob');
    pruneLastOriginDispatchAt(removed.tasks);
  } else {
    await chrome.storage.session.remove([TASKS_KEY, ACTIVE_TASK_ID_KEY, 'job', ACTIVE_DOM_INVOCATIONS_KEY, DOM_INVOCATION, PENDING_ACTIVATION_RUNS_KEY, ACTIVATION_MARKER, SUBMISSION_FENCE_BY_TASK_KEY, 'submissionFenceUntil']);
    await chrome.storage.local.remove([RESUME_TASKS_KEY, 'resumeJob', SUBMISSION_FENCE_BY_TASK_KEY]);
  }
}
async function logEvent(event, message, diagnostic = null, epoch = activityEpoch, at = Date.now()) {
  const result = await readUntilInvalidated(() => chrome.storage.local.get('logs'), activityReadInvalidation);
  if (result.invalidated || epoch !== activityEpoch) return;
  if (result.error) throw result.error;
  const stored = result.value.logs;
  const logs = !activityDiscardPrevious && Array.isArray(stored) ? stored.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry)
    && Number.isFinite(entry.at) && typeof entry.event === 'string' && entry.event.length > 0 && typeof entry.message === 'string') : [];
  const entry = normalizeActivityLogEntry(event, message, diagnostic, at);
  const write = chrome.storage.local.set({ logs: [...logs.slice(-(LOG_LIMIT - 1)), entry] });
  activityStorageWrite = write;
  await write;
  if (epoch === activityEpoch) activityDiscardPrevious = false;
}
const PREWRITE_EXCEPTION_KINDS = new Set(['prewrite-ReferenceError', 'prewrite-TypeError', 'prewrite-RangeError', 'prewrite-DOMException', 'prewrite-SyntaxError', 'prewrite-Error', 'prewrite-OtherError']);
const PREWRITE_EVIDENCE_FLAGS = [
  'prewrite-exception',
  'prewrite-stage:boot', 'prewrite-stage:dot-paused', 'prewrite-stage:find-composer', 'prewrite-stage:no-composer-fallback',
  'prewrite-stage:post-composer-guards', 'prewrite-stage:approval-scan', 'prewrite-stage:decision-scan', 'prewrite-stage:pre-send',
  'prewrite-err:ReferenceError', 'prewrite-err:TypeError', 'prewrite-err:RangeError', 'prewrite-err:DOMException',
  'prewrite-err:SyntaxError', 'prewrite-err:Error', 'prewrite-err:OtherError',
];
function normalizeActivityLogEntry(event, message, diagnostic = null, at = Date.now()) {
  const codes = ['adapter-result', 'execution-exception', 'execution-timeout', 'no-valid-result', 'existing-draft', 'composer-changed', 'composer-unstable', 'composer-slow-write', 'chunk-unconfirmed', 'chunk-attachment', 'chunk-mismatch', 'timing-probe', 'send-not-ready', 'commit-not-dispatched', 'paste-unconfirmed', 'paste-attachment-unconfirmed', 'receipt-ambiguous', 'receipt-mismatch', 'receipt-timeout', 'document-replaced', 'unconfirmed-retry', 'auto-allowed-prompt', 'auto-continued-generation', 'auto-retried-error', 'approval-required', 'approval-unclickable', 'approval-prompt-replied', 'oauth-required', 'captcha-required', 'takeover-needed', 'takeover-replied', 'pre-dispatch-storage', 'agent-paused', 'agent-busy', 'tab-frozen', 'tab-discarded', 'composer-unavailable', 'manual-pause', 'command-pause', 'user-clear-data', 'limit-reached', 'queue-complete', 'marker-reached', 'target-replaced', 'session-expired', 'activation-interrupted', 'pause-restored', 'alarm-unavailable', 'pause-unconfirmed', 'target-closed', 'target-changed', 'task-started', 'task-resumed', 'browser-session-restored', 'rebound-tab', 'worker-interrupted', 'reply-check-complete', 'unknown-modal', 'oauth-popup', 'native-bridge', 'bridge-healthy', 'bridge-degraded', 'bridge-unreachable', 'bridge-repaired', 'bridge-repair-failed', 'bridge-paused', 'decision-required', 'decision-policy-acted', 'decision-still-blocked', 'decision-blocked-safety', 'decision-detected', 'policy-matched', 'action-executed', 'decision-dismissed', 'agent-resumed', 'progress-observed', 'action-executed-but-still-blocked', 'hold-human-only', 'lease-waiting', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid', 'memory-threshold-warn', 'memory-idle-reload', 'memory-reload-skipped', 'memory-safe-reload', 'telemetry-shed'];
  const targetKinds = ['dot', 'chatgpt', 'gemini', 'claude'];
  const runKinds = ['send', 'takeover-reply', 'reply-check', 'approval-check', 'check'];
  const triggers = ['user', 'command', 'alarm', 'startup', 'rebind', 'observer', 'round', 'initialize', 'tab-removed', 'tab-updated', 'clear-data', 'manual-send'];
  const surfaces = ['modal', 'inline-card', 'assistant-turn', 'page', 'composer'];
  const optionKinds = ['always-allow', 'allow-conversation', 'allow-once', 'allow', 'authorize', 'confirm', 'sign-in', 'close', 'give-control-back', 'return-control', 'done', 'other'];
  const evidenceFlags = ['role-dialog', 'role-alertdialog', 'aria-modal', 'html-dialog', 'sign-in-card', 'approval-card', 'oauth-text', 'auth-form', 'external-oauth-link', 'session-expired-title', 'captcha-widget', 'turnstile-iframe', 'recaptcha-iframe', 'hcaptcha-iframe', 'no-composer', 'composer-present', 'multiple-composers', 'assistant-busy', 'agent-paused', 'dot-paused-badge', 'takeover-phrase', '2fa-text', 'allow-options', 'close-button', 'inline-oauth', 'popup-oauth', 'suppressed-modal', 'continue-generating', 'generation-error-retry', 'decision-card', 'policy-matched', 'safety-guard', 'still-blocked', 'recovery-dismissed', 'recovery-streaming', 'recovery-progress', 'tool-question', 'auto-allow-off', 'non-routine', 'approval-settling', 'approval-repeated', 'unclickable-routine', 'approval-unclickable-sent', 'approval-handback', 'approval-wait-unspecified', ...PREWRITE_EVIDENCE_FLAGS];
  const requestTypes = ['none', 'tool-approval', 'takeover-handover', 'alternative-choice', 'fallback-tool', 'continue-investigation', 'continue-dev', 'test-fix-retry', 'release-decision', 'account-mismatch', 'ambiguous-decision', 'oauth-or-login', 'captcha-or-2fa'];
  const policyOutcomes = ['none', 'matched-click', 'blocked-policy-disabled', 'blocked-release-bundled', 'blocked-other-account', 'blocked-safety-guard', 'blocked-ambiguous', 'blocked-no-rule-match', 'still-blocked'];
  const detail = diagnostic && codes.includes(diagnostic.code)
    ? { diagnostic: { code: diagnostic.code, ...(Number.isFinite(diagnostic.durationMs)
      ? { durationMs: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, diagnostic.durationMs)) } : {}) } } : {};
  if (detail.diagnostic) {
    /* @cws-device-start */
    if (diagnostic.code === 'native-bridge') Object.assign(detail.diagnostic, sanitizeNativeBridgeDiagnostic(diagnostic) ?? {});
    /* @cws-device-end */
    if (['page', 'prepare', 'readiness', 'authorization', 'dispatch', 'receipt'].includes(diagnostic.stage)) detail.diagnostic.stage = diagnostic.stage;
    if (['none', 'execute-script', 'extension-message', 'page-readback'].includes(diagnostic.resultChannel)) detail.diagnostic.resultChannel = diagnostic.resultChannel;
    if (Number.isSafeInteger(diagnostic.leaseRenewals) && diagnostic.leaseRenewals >= 0) detail.diagnostic.leaseRenewals = Math.min(1000000, diagnostic.leaseRenewals);
    if (targetKinds.includes(diagnostic.targetKind)) detail.diagnostic.targetKind = diagnostic.targetKind;
    if (runKinds.includes(diagnostic.runKind)) detail.diagnostic.runKind = diagnostic.runKind;
    if (triggers.includes(diagnostic.trigger)) detail.diagnostic.trigger = diagnostic.trigger;
    if (surfaces.includes(diagnostic.surface)) detail.diagnostic.surface = diagnostic.surface;
    if (optionKinds.includes(diagnostic.optionKind)) detail.diagnostic.optionKind = diagnostic.optionKind;
    if (requestTypes.includes(diagnostic.requestType)) detail.diagnostic.requestType = diagnostic.requestType;
    if (policyOutcomes.includes(diagnostic.policyOutcome)) detail.diagnostic.policyOutcome = diagnostic.policyOutcome;
    if (PREWRITE_EXCEPTION_KINDS.has(diagnostic.exceptionKind)) detail.diagnostic.exceptionKind = diagnostic.exceptionKind;
    if (typeof diagnostic.taskId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(diagnostic.taskId)) detail.diagnostic.taskId = diagnostic.taskId;
    if (typeof diagnostic.decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(diagnostic.decisionFingerprint)) detail.diagnostic.decisionFingerprint = diagnostic.decisionFingerprint;
    if (Number.isSafeInteger(diagnostic.optionCount) && diagnostic.optionCount >= 2 && diagnostic.optionCount <= 4) detail.diagnostic.optionCount = diagnostic.optionCount;
    if (Array.isArray(diagnostic.evidence)) {
      const cleanEvidence = [];
      for (const item of diagnostic.evidence) {
        if (evidenceFlags.includes(item) && !cleanEvidence.includes(item)) {
          cleanEvidence.push(item);
          if (cleanEvidence.length >= 8) break;
        }
      }
      if (cleanEvidence.length) detail.diagnostic.evidence = cleanEvidence;
    }
    if (Number.isSafeInteger(diagnostic.sequence) && diagnostic.sequence >= 1) detail.diagnostic.sequence = diagnostic.sequence;
    for (const key of ['sentCount', 'manualSentCount', 'unknownCount', 'consecutiveTakeoverReplies', 'suppressedCount', 'domWrites', 'textChunks']) {
      if (Number.isSafeInteger(diagnostic[key]) && diagnostic[key] >= 0) detail.diagnostic[key] = Math.min(1000000, diagnostic[key]);
    }
    if (typeof diagnostic.maxDomWriteMs === 'number' && Number.isFinite(diagnostic.maxDomWriteMs)) {
      detail.diagnostic.maxDomWriteMs = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, diagnostic.maxDomWriteMs));
    }
    for (const key of ['enabled', 'autoAllow', 'autoAllowPromptFallback', 'autoAuthorizeTakeover', 'fullAutoApproval', 'tabBound', 'composerPresent', 'manualReply']) {
      if (typeof diagnostic[key] === 'boolean') detail.diagnostic[key] = diagnostic[key];
    }
  }
  if (detail.diagnostic?.code === 'timing-probe') {
    if (['authorization', 'page-timers'].includes(diagnostic.kind)) detail.diagnostic.kind = diagnostic.kind;
    if (['result', 'invalid-result', 'api-rejected', 'watchdog-expired'].includes(diagnostic.status)) detail.diagnostic.status = diagnostic.status;
    if (typeof diagnostic.firstMs === 'number' && Number.isFinite(diagnostic.firstMs)) {
      detail.diagnostic.firstMs = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, diagnostic.firstMs));
    }
    for (const key of ['hidden', 'ok', 'allowed']) {
      if (typeof diagnostic[key] === 'boolean') detail.diagnostic[key] = diagnostic[key];
    }
  }
  const cappedMessage = typeof message === 'string' && message.length > LOG_MESSAGE_MAX_CHARS
    ? message.slice(0, LOG_MESSAGE_MAX_CHARS)
    : message;
  return { at, event, message: cappedMessage, ...detail };
}
async function logEventBatch(entries, epoch = activityEpoch, expectedClearBarrier = activityClearBarrier) {
  if (!Array.isArray(entries) || !entries.length) return;
  const result = await readUntilInvalidated(() => chrome.storage.local.get('logs'), activityReadInvalidation);
  if (result.invalidated || epoch !== activityEpoch || expectedClearBarrier !== activityClearBarrier) return;
  if (result.error) throw result.error;
  const stored = result.value.logs;
  const logs = !activityDiscardPrevious && Array.isArray(stored) ? stored.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry)
    && Number.isFinite(entry.at) && typeof entry.event === 'string' && entry.event.length > 0 && typeof entry.message === 'string') : [];
  const normalizedEntries = entries.map(entry => normalizeActivityLogEntry(entry.event, entry.message, entry.diagnostic, entry.at));
  const write = chrome.storage.local.set({ logs: [...logs, ...normalizedEntries].slice(-LOG_LIMIT) });
  activityStorageWrite = write;
  await write;
  if (epoch === activityEpoch) activityDiscardPrevious = false;
}
async function persistIncidentLogAndStatsBatch(entries, epoch = activityEpoch, expectedClearBarrier = activityClearBarrier) {
  if (!Array.isArray(entries) || !entries.length || epoch !== activityEpoch || expectedClearBarrier !== activityClearBarrier || activityDiscardPrevious) return;
  try {
    const result = await readUntilInvalidated(() => chrome.storage.local.get(['incidentLogs', 'activityStats']), activityReadInvalidation);
    if (result.invalidated || epoch !== activityEpoch || expectedClearBarrier !== activityClearBarrier || activityDiscardPrevious || result.error) return;
    const prevIncidents = Array.isArray(result.value?.incidentLogs)
      ? result.value.incidentLogs.filter(e => e && typeof e === 'object' && !Array.isArray(e) && Number.isFinite(e.at) && typeof e.event === 'string' && typeof e.message === 'string')
      : [];
    const rawStats = result.value?.activityStats && typeof result.value.activityStats === 'object' && !Array.isArray(result.value.activityStats)
      ? result.value.activityStats : {};
    const copyCounts = obj => {
      const out = Object.create(null);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          if (typeof k === 'string' && k.length > 0 && k.length <= 64 && Number.isSafeInteger(v) && v >= 0 && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
            out[k] = v;
          }
        }
      }
      return out;
    };
    const countsByEvent = copyCounts(rawStats.countsByEvent);
    const countsByCode = copyCounts(rawStats.countsByCode);
    const pauseByCode = copyCounts(rawStats.pauseByCode);
    const exceptionByKind = copyCounts(rawStats.exceptionByKind);
    let firstEventAt = Number.isFinite(rawStats.firstEventAt) && rawStats.firstEventAt >= 0 ? rawStats.firstEventAt : null;
    let lastEventAt = Number.isFinite(rawStats.lastEventAt) ? rawStats.lastEventAt : null;
    let totalLogged = Number.isSafeInteger(rawStats.totalLogged) && rawStats.totalLogged >= 0 ? rawStats.totalLogged : 0;
    const addedIncidents = [];
    let processed = 0;
    for (const item of entries) {
      const { event, message, diagnostic, at } = item;
      if (event === 'timing-diagnostics') continue;
      const normalized = normalizeActivityLogEntry(event, message, diagnostic, at);
      const cleanDiag = normalized.diagnostic ?? null;
      processed++;
      const isIncident = !['sent', 'manual-sent'].includes(event)
        && !ROUTINE_INCIDENT_EVENT_SET.has(event)
        && !(event === 'busy' && cleanDiag?.code === 'lease-waiting')
        && !(event === 'bridge-heal' && (cleanDiag?.code === 'bridge-healthy' || cleanDiag?.code === 'bridge-paused'));
      if (isIncident) {
        addedIncidents.push(normalized);
      }
      countsByEvent[event] = (countsByEvent[event] || 0) + 1;
      const code = typeof cleanDiag?.code === 'string' ? cleanDiag.code : null;
      if (code) {
        countsByCode[code] = (countsByCode[code] || 0) + 1;
        if (['paused', 'unconfirmed', 'blocked', 'interrupted', 'limit-reached', 'queue-complete', 'marker-reached', 'scheduler-error'].includes(event)) {
          pauseByCode[code] = (pauseByCode[code] || 0) + 1;
        }
        if (event === 'exception-detected') {
          exceptionByKind[code] = (exceptionByKind[code] || 0) + 1;
        } else if (PREWRITE_EXCEPTION_KINDS.has(cleanDiag?.exceptionKind)) {
          exceptionByKind[cleanDiag.exceptionKind] = (exceptionByKind[cleanDiag.exceptionKind] || 0) + 1;
        }
      }
      firstEventAt = firstEventAt === null ? at : Math.min(firstEventAt, at);
      lastEventAt = lastEventAt === null ? at : Math.max(lastEventAt, at);
      totalLogged += 1;
    }
    if (!processed) return;
    const nextIncidents = addedIncidents.length ? [...prevIncidents, ...addedIncidents].slice(-INCIDENT_LOG_LIMIT) : prevIncidents;
    const nextStats = {
      firstEventAt,
      lastEventAt,
      totalLogged,
      countsByEvent,
      countsByCode,
      pauseByCode,
      exceptionByKind,
    };
    if (epoch !== activityEpoch || expectedClearBarrier !== activityClearBarrier || activityDiscardPrevious) return;
    const write = chrome.storage.local.set({ ...(addedIncidents.length ? { incidentLogs: nextIncidents } : {}), activityStats: nextStats });
    incidentStatsStorageWrite = write;
    await write;
  } catch { /* Incident log persistence never affects main activity logs or sending. */ }
}
async function persistIncidentLogAndStats(event, message, diagnostic, at, epoch) {
  return persistIncidentLogAndStatsBatch([{ event, message, diagnostic, at, epoch }], epoch, activityClearBarrier);
}
function enqueueIncidentStats(entries) {
  let added = false;
  for (const entry of entries) {
    if (entry.epoch !== activityEpoch || entry.event === 'timing-diagnostics') continue;
    incidentStatsEvents.push({
      event: entry.event,
      message: entry.message,
      diagnostic: entry.diagnostic,
      at: entry.at,
      epoch: entry.epoch,
    });
    while (incidentStatsEvents.length > 200) incidentStatsEvents.shift();
    added = true;
  }
  if (added) void drainIncidentStats();
}
async function drainIncidentStats() {
  if (incidentStatsDraining) return;
  incidentStatsDraining = true;
  try {
    while (incidentStatsEvents.length) {
      const barrier = activityClearBarrier;
      await barrier.catch(() => undefined);
      if (barrier !== activityClearBarrier) continue;
      const batchEpoch = activityEpoch;
      const batch = [];
      while (incidentStatsEvents.length) {
        const item = incidentStatsEvents.shift();
        if (item && item.epoch === batchEpoch) batch.push(item);
      }
      if (!batch.length) continue;
      await persistIncidentLogAndStatsBatch(batch, batchEpoch, barrier);
    }
  } finally {
    incidentStatsDraining = false;
    if (incidentStatsEvents.length) void drainIncidentStats();
  }
}
async function drainActivityEvents() {
  if (activityDraining) return;
  activityDraining = true;
  try {
    while (activityEvents.length) {
      const barrier = activityClearBarrier;
      await barrier.catch(() => undefined);
      if (barrier !== activityClearBarrier) continue;
      const batchEpoch = activityEpoch;
      const batch = [];
      while (activityEvents.length) {
        const entry = activityEvents.shift();
        if (!entry) break;
        if (entry.epoch === batchEpoch) batch.push(entry);
        else entry.resolve();
      }
      if (!batch.length) continue;
      let succeeded = false;
      try {
        await logEventBatch(batch, batchEpoch, barrier);
        succeeded = true;
      } catch {
        for (const entry of batch) diagnosticFailure(entry.diagnosticEpoch);
      } finally {
        if (succeeded) enqueueIncidentStats(batch);
        for (const entry of batch) entry.resolve();
      }
    }
  } finally {
    activityDraining = false;
    if (activityEvents.length) void drainActivityEvents();
  }
}
async function recordActivityEvent(event, message, diagnostic = null) {
  const epoch = diagnosticEpoch;
  const work = new Promise(resolve => {
    activityEvents.push({ event, message, diagnostic, at: Date.now(), epoch: activityEpoch, diagnosticEpoch: epoch, resolve });
    while (activityEvents.length > 200) { activityEvents.shift().resolve(); diagnosticFailure(epoch); }
  });
  void drainActivityEvents();
  let timer;
  try {
    // This bounds only diagnostic observation, never preparation or sending.
    await Promise.race([work, new Promise(resolve => {
      timer = setTimeout(() => { diagnosticFailure(epoch); resolve(); }, 250);
    })]);
  } finally { clearTimeout(timer); }
}
function clearActivityLog() {
  activityEpoch++;
  activityReadInvalidation.invalidate();
  activityReadInvalidation = invalidation();
  const epoch = activityEpoch;
  activityDiscardPrevious = true;
  exceptionDedupMap?.clear();
  /* @cws-device-start */
  nativeBridgeDiagnosticTimes.clear();
  /* @cws-device-end */
  for (const entry of activityEvents.splice(0)) entry.resolve();
  incidentStatsEvents.splice(0);
  const priorWrite = activityStorageWrite;
  const priorIncidentWrite = incidentStatsStorageWrite;
  activityClearBarrier = Promise.all([
    activityClearBarrier.catch(() => undefined),
    priorWrite.catch(() => undefined),
    priorIncidentWrite.catch(() => undefined),
  ]).then(async () => {
    await chrome.storage.local.remove('logs');
    await chrome.storage.local.remove(['incidentLogs', 'activityStats']).catch(() => undefined);
    if (epoch === activityEpoch) activityDiscardPrevious = false;
  });
  return activityClearBarrier;
}
async function resolveTasksSnapshot(jobOrTasks = undefined) {
  if (jobOrTasks === null) return {};
  if (jobOrTasks === undefined) return await getTasks();
  if (isPlainObj(jobOrTasks) && typeof jobOrTasks.id === 'string' && typeof jobOrTasks.enabled === 'boolean') {
    const tasks = await getTasks();
    return { ...tasks, [jobOrTasks.id]: jobOrTasks };
  }
  if (isPlainObj(jobOrTasks)) return jobOrTasks;
  return await getTasks();
}
async function updateBadge(jobOrTasks = undefined) {
  try {
    const tasks = await resolveTasksSnapshot(jobOrTasks);
    const agg = computeAggregateBadge(tasks);
    await chrome.action.setBadgeText({ text: agg.text });
    await chrome.action.setBadgeBackgroundColor({ color: agg.color });
    let title;
    if (agg.totalCount === 0) {
      title = t('Agent Continue — 选择 dot、ChatGPT、Gemini 或 Claude 会话后开始');
    } else if (agg.totalCount === 1) {
      const only = Object.values(tasks)[0];
      title = `Agent Continue — ${only?.statusText || ''}`;
    } else if (agg.attentionCount > 0) {
      title = t`Agent Continue — ${agg.enabledCount}/${agg.totalCount} 个任务运行中，${agg.attentionCount} 个待检查`;
    } else {
      title = t`Agent Continue — ${agg.enabledCount}/${agg.totalCount} 个任务运行中`;
    }
    await chrome.action.setTitle({ title });
  } catch { /* Badge errors cannot authorize a send. */ }
}
async function syncBridgeHealAlarm() {
  try {
    const existing = await chrome.alarms?.get?.(BRIDGE_HEAL_ALARM);
    if (!existing || existing.periodInMinutes !== BRIDGE_HEAL_INTERVAL_MIN) {
      await chrome.alarms?.create?.(BRIDGE_HEAL_ALARM, { periodInMinutes: BRIDGE_HEAL_INTERVAL_MIN });
    }
  } catch { /* ignore */ }
}
async function scheduleAndRunBridgeHealIfPaired() {
  try {
    const stored = await chrome.storage?.local?.get?.(['acExtToken']).catch(() => null);
    if (typeof stored?.acExtToken !== 'string' || !stored.acExtToken.trim()) return;
    await syncBridgeHealAlarm();
    await runBridgeSelfHealCheck();
  } catch { /* ignore */ }
}
function parseSemverTuple(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(raw.trim());
  if (!m) return null;
  const tuple = [Number(m[1]), Number(m[2]), Number(m[3])];
  return tuple.every(Number.isSafeInteger) ? tuple : null;
}
function compareSemverTuple(a, b) {
  const left = Array.isArray(a) ? a : parseSemverTuple(a);
  const right = Array.isArray(b) ? b : parseSemverTuple(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}
function isStoreManagedExtension() {
  try {
    return Boolean(chrome.runtime?.getManifest?.()?.update_url);
  } catch {
    return false;
  }
}
function detectExtensionBrowserFlavor() {
  try {
    const m = chrome.runtime?.getManifest?.();
    const hasSw = typeof m?.background?.service_worker === 'string' && m.background.service_worker.length > 0;
    const hasScripts = Array.isArray(m?.background?.scripts) && m.background.scripts.length > 0;
    const hasGecko = Boolean(m?.browser_specific_settings?.gecko?.id);
    if (!hasSw && hasScripts && hasGecko) return 'firefox';
  } catch { /* default chromium */ }
  return 'chromium';
}
function sanitizeExtReleaseUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return EXT_RELEASE_URL_RE.test(trimmed) ? trimmed : null;
}
async function clearExtUpdateAlarm() {
  try {
    await chrome.alarms?.clear?.(EXT_UPDATE_ALARM)?.catch?.(() => undefined);
  } catch { /* ignore */ }
}
async function syncExtUpdateAlarm() {
  try {
    const stored = await chrome.storage?.local?.get?.(['acExtToken']).catch(() => null);
    const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
    if (!token) {
      await clearExtUpdateAlarm();
      return;
    }
    const existing = await chrome.alarms?.get?.(EXT_UPDATE_ALARM);
    if (!existing || existing.periodInMinutes !== EXT_UPDATE_INTERVAL_MIN) {
      await chrome.alarms?.create?.(EXT_UPDATE_ALARM, { periodInMinutes: EXT_UPDATE_INTERVAL_MIN });
    }
  } catch { /* ignore */ }
}
async function fetchExtUpdateStatusWithRetry(bridgeOrigin, token, force, timeoutMs = 12000) {
  const url = `${bridgeOrigin}/ext/update-status`;
  const doFetch = () => fetch(url, {
    method: 'POST',
    headers: {
      'X-Agent-Continue-Ext-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ force: Boolean(force) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  try {
    return await doFetch();
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') throw err;
    await new Promise(resolve => setTimeout(resolve, 350));
    return doFetch();
  }
}
async function readStoredExtUpdateState() {
  try {
    const stored = await chrome.storage?.local?.get?.([EXT_UPDATE_STORAGE_KEY]).catch(() => null);
    const raw = stored?.[EXT_UPDATE_STORAGE_KEY];
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}
async function reconcileExtUpdateStateAfterInstall() {
  const epoch = bridgeClearEpoch;
  try {
    const existing = await readStoredExtUpdateState();
    if (!existing || epoch !== bridgeClearEpoch) return;
    const currentVersion = chrome.runtime?.getManifest?.()?.version || '';
    if (!parseSemverTuple(currentVersion)) return;
    const storeManaged = isStoreManagedExtension();
    const next = { ...existing, currentVersion, storeManaged };
    let changed = next.currentVersion !== existing.currentVersion || next.storeManaged !== existing.storeManaged;
    if (existing.appliedVersion && (compareSemverTuple(currentVersion, existing.appliedVersion) ?? -1) >= 0) {
      if (next.reloadRequired !== false) {
        next.reloadRequired = false;
        changed = true;
      }
    }
    if (existing.latestVersion && (compareSemverTuple(currentVersion, existing.latestVersion) ?? -1) >= 0) {
      if (next.updateAvailable !== false || next.canAutoApply !== false || next.reloadRequired !== false) {
        next.updateAvailable = false;
        next.canAutoApply = false;
        next.reloadRequired = false;
        changed = true;
      }
    }
    if (storeManaged && (next.canAutoApply !== false || next.reloadRequired !== false)) {
      next.canAutoApply = false;
      next.reloadRequired = false;
      changed = true;
    }
    if (changed && epoch === bridgeClearEpoch) {
      await chrome.storage?.local?.set?.({ [EXT_UPDATE_STORAGE_KEY]: next }).catch(() => undefined);
    }
  } catch { /* ignore */ }
}
async function runExtensionUpdateCheck({ force = false } = {}) {
  if (extUpdateCheckInFlight) {
    return { ok: true, inFlight: true, state: await readStoredExtUpdateState() };
  }
  const epoch = bridgeClearEpoch;
  extUpdateCheckInFlight = true;
  try {
    const stored = await chrome.storage?.local?.get?.(['acExtToken']).catch(() => null);
    if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared', state: null };
    const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
    if (!token) {
      await clearExtUpdateAlarm();
      return { ok: false, error: 'not_paired', state: await readStoredExtUpdateState() };
    }
    const granted = await hasBridgeOriginAccess();
    if (epoch !== bridgeClearEpoch || !granted) {
      return { ok: false, error: 'origin_not_granted', state: await readStoredExtUpdateState() };
    }

    let activeBridgeOrigin = BRIDGE_ORIGIN;
    if (getSupportedBridgePorts().length > 1) {
      const discovery = await discoverBridgeOrigin({ retryOnce: true }).catch(() => ({ ok: false, origin: BRIDGE_ORIGIN }));
      if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared', state: null };
      activeBridgeOrigin = discovery?.origin || BRIDGE_ORIGIN;
    }

    const res = await fetchExtUpdateStatusWithRetry(activeBridgeOrigin, token, force, 12000);
    if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared', state: null };
    if (res.status === 401 || res.status === 403) {
      await clearExtUpdateAlarm();
      return { ok: false, error: 'invalid_extension_token', state: await readStoredExtUpdateState() };
    }
    if (res.status === 423) {
      return { ok: false, error: 'bridge_paused', state: await readStoredExtUpdateState() };
    }
    const data = await res.json().catch(() => null);
    if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared', state: null };
    if (!res.ok || data?.ok !== true) {
      return { ok: false, error: String(data?.error || `http_${res.status}`), state: await readStoredExtUpdateState() };
    }

    const currentVersion = chrome.runtime?.getManifest?.()?.version || '';
    const storeManaged = isStoreManagedExtension();
    const browserFlavor = detectExtensionBrowserFlavor();
    const ext = data.extension && typeof data.extension === 'object' ? data.extension : null;
    const latestVersion = typeof ext?.latestVersion === 'string' && parseSemverTuple(ext.latestVersion) ? ext.latestVersion : null;
    const appliedVersion = typeof ext?.lastAppliedVersion === 'string' && parseSemverTuple(ext.lastAppliedVersion) ? ext.lastAppliedVersion : null;
    const updateAvailable = Boolean(latestVersion && currentVersion && (compareSemverTuple(latestVersion, currentVersion) ?? 0) > 0);
    const reloadRequired = Boolean(
      !storeManaged
      && ext?.reloadRequired === true
      && appliedVersion
      && currentVersion
      && (compareSemverTuple(appliedVersion, currentVersion) ?? 0) > 0
    );
    const hasFlavorAsset = browserFlavor === 'firefox' ? Boolean(ext?.hasFirefoxAsset) : Boolean(ext?.hasChromiumAsset);
    const canAutoApply = Boolean(!storeManaged && data.canAutoApply === true && updateAvailable && hasFlavorAsset && !reloadRequired);
    const nextState = {
      checkedAt: Date.now(),
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseUrl: sanitizeExtReleaseUrl(ext?.releaseUrl) || 'https://github.com/Spartina-Technology/agent-continue/releases/latest',
      extensionDirRegistered: Boolean(data.extensionDirRegistered),
      canAutoApply,
      storeManaged,
      browserFlavor,
      appliedVersion,
      reloadRequired,
      bridgeCurrentVersion: typeof data.bridge?.currentVersion === 'string' ? data.bridge.currentVersion : null,
      bridgeLatestVersion: typeof data.bridge?.latestVersion === 'string' ? data.bridge.latestVersion : null,
      bridgeLastResult: typeof data.bridge?.lastResult === 'string' ? data.bridge.lastResult : null,
      tunnelClient: data.tunnelClient && typeof data.tunnelClient === 'object' ? {
        installed: Boolean(data.tunnelClient.installed),
        version: typeof data.tunnelClient.version === 'string' ? data.tunnelClient.version : null,
        pinnedVersion: typeof data.tunnelClient.pinnedVersion === 'string' ? data.tunnelClient.pinnedVersion : null,
        outdated: typeof data.tunnelClient.outdated === 'boolean' ? data.tunnelClient.outdated : null,
      } : null,
      lastError: null,
    };
    if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared', state: null };
    await chrome.storage?.local?.set?.({ [EXT_UPDATE_STORAGE_KEY]: nextState }).catch(() => undefined);
    return { ok: true, state: nextState };
  } catch {
    return { ok: false, error: 'unreachable', state: await readStoredExtUpdateState() };
  } finally {
    extUpdateCheckInFlight = false;
  }
}
async function scheduleAndRunExtUpdateIfPaired() {
  try {
    const stored = await chrome.storage?.local?.get?.(['acExtToken']).catch(() => null);
    if (typeof stored?.acExtToken !== 'string' || !stored.acExtToken.trim()) {
      await clearExtUpdateAlarm();
      return;
    }
    if (!(await hasBridgeOriginAccess())) return;
    await syncExtUpdateAlarm();
    await runExtensionUpdateCheck({ force: false });
  } catch { /* ignore */ }
}
async function applyExtensionUpdateViaBridge() {
  if (isStoreManagedExtension()) {
    return { ok: false, error: 'store_managed_extension' };
  }
  if (extUpdateApplyInFlight) {
    return { ok: false, error: 'update_in_progress' };
  }
  const epoch = bridgeClearEpoch;
  extUpdateApplyInFlight = true;
  try {
    const stored = await chrome.storage?.local?.get?.(['acExtToken']).catch(() => null);
    if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared' };
    const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
    if (!token) return { ok: false, error: 'not_paired' };
    if (!(await hasBridgeOriginAccess())) return { ok: false, error: 'origin_not_granted' };
    if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared' };

    let activeBridgeOrigin = BRIDGE_ORIGIN;
    if (getSupportedBridgePorts().length > 1) {
      const discovery = await discoverBridgeOrigin({ retryOnce: true }).catch(() => ({ ok: false, origin: BRIDGE_ORIGIN }));
      if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared' };
      activeBridgeOrigin = discovery?.origin || BRIDGE_ORIGIN;
    }

    const browser = detectExtensionBrowserFlavor();
    const res = await fetch(`${activeBridgeOrigin}/ext/extension-update/apply`, {
      method: 'POST',
      headers: {
        'X-Agent-Continue-Ext-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ browser }),
      signal: AbortSignal.timeout(120_000),
    });
    if (epoch !== bridgeClearEpoch) return { ok: false, error: 'cleared' };
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok !== true) {
      return {
        ok: false,
        error: String(data?.error || `http_${res.status}`),
        releaseUrl: sanitizeExtReleaseUrl(data?.releaseUrl) || null,
      };
    }

    const prior = (await readStoredExtUpdateState()) || {};
    const currentVersion = chrome.runtime?.getManifest?.()?.version || '';
    const updatedState = {
      ...prior,
      checkedAt: Date.now(),
      currentVersion,
      latestVersion: typeof data.appliedVersion === 'string' ? data.appliedVersion : (prior.latestVersion || null),
      appliedVersion: typeof data.appliedVersion === 'string' ? data.appliedVersion : null,
      reloadRequired: true,
      canAutoApply: false,
      storeManaged: false,
      browserFlavor: browser,
      releaseUrl: sanitizeExtReleaseUrl(data.releaseUrl) || prior.releaseUrl || 'https://github.com/Spartina-Technology/agent-continue/releases/latest',
      lastError: null,
    };
    if (epoch === bridgeClearEpoch) {
      await chrome.storage?.local?.set?.({ [EXT_UPDATE_STORAGE_KEY]: updatedState }).catch(() => undefined);
    }
    return {
      ok: true,
      appliedVersion: data.appliedVersion,
      previousVersion: data.previousVersion,
      reloadRequired: true,
      state: updatedState,
    };
  } catch {
    return { ok: false, error: 'unreachable' };
  } finally {
    extUpdateApplyInFlight = false;
  }
}
async function applyBridgeStatusBadge(bridgeState) {
  try {
    const tasks = await getTasks().catch(() => ({}));
    if (Object.values(tasks).some(item => item?.enabled)) {
      await updateBadge(tasks);
      return;
    }
    const normalized = typeof bridgeState === 'boolean' ? (bridgeState ? 'ok' : 'degraded') : bridgeState;
    const needsWarn = normalized === 'needs-pair' || normalized === 'degraded' || normalized === 'unreachable';
    await chrome.action.setBadgeText({ text: needsWarn ? '!' : '' });
    await chrome.action.setBadgeBackgroundColor({ color: needsWarn ? '#D97706' : '#156C52' });
  } catch { /* ignore */ }
}
function isPublicEndpointActive(pe) {
  if (!pe || typeof pe !== 'object') return false;
  const state = String(pe.state || pe.status || '').toLowerCase();
  const primaryUrl = String(pe.mcpUrl || pe.url || '').trim();
  const backupUrl = pe.backup?.activeFailover === true
    ? String(pe.backup?.mcpUrl || pe.backup?.url || '').trim()
    : '';
  return Boolean(primaryUrl || backupUrl) && (state === 'running' || state === 'failover_active' || pe.backup?.activeFailover === true);
}
function bridgePaused(payload) {
  return payload?.security?.paused === true || payload?.capabilities?.paused === true ||
    payload?.layers?.L6_revocation?.paused === true;
}
function officialHold(payload) {
  return payload?.tunnelMode === 'openai' &&
    (payload.tunnelHealth?.paused === true || payload.tunnelHealth?.ambiguous === true || Boolean(payload.tunnelHealth?.profileHold));
}
function isBridgePayloadReady(payload) {
  if (!payload || payload.ok !== true || bridgePaused(payload)) return false;
  if (isPublicEndpointActive(payload.publicEndpoint)) return true;
  if (officialHold(payload)) return false;
  if (payload.tunnelHealth && typeof payload.tunnelHealth === 'object') {
    return (payload.tunnelHealth.ready ?? payload.tunnelHealth.healthy) === true
      && (payload.tunnelMode !== 'openai' || Boolean(payload.officialProfile?.valid));
  }
  if (payload.oneClick) return Boolean(payload.oneClick.ok === true || payload.oneClick.tunnelReady === true);
  return Boolean(payload.officialProfile?.valid && payload.tunnelMode);
}
async function hasBridgeOriginAccess() {
  try {
    if (!chrome.permissions?.contains) return true;
    const patterns = getDeclaredBridgeHostPatterns();
    if ((await chrome.permissions.contains({ origins: patterns })) === true) return true;
    if (patterns.length > 1) {
      for (const pattern of patterns) {
        if ((await chrome.permissions.contains({ origins: [pattern] }).catch(() => false)) === true) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}
function resetBridgeLeaseCache({ origin = null } = {}) {
  cachedLeaseBridgeOrigin = origin;
  cachedLeaseBridgeFailUntil = 0;
}
function isLocalRecoveryStaggered(now = Date.now()) {
  return lastLocalRecoveryAt > 0 && now >= lastLocalRecoveryAt && (now - lastLocalRecoveryAt) < LOCAL_RECOVERY_STAGGER_MS;
}
async function requestBridgeResourceLease({ kind = 'recovery', reason = '', ttlMs = 25_000, timeoutMs = undefined } = {}) {
  const fallback = { granted: true, fallback: true };
  if (typeof fetch !== 'function') return fallback;
  const epoch = bridgeClearEpoch;
  let stored = null;
  try {
    stored = await chrome.storage?.local?.get?.(['acExtToken']);
  } catch {
    return fallback;
  }
  const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
  if (!token) return fallback;
  if (!(await hasBridgeOriginAccess())) return fallback;
  if (epoch !== bridgeClearEpoch) return fallback;
  const now = Date.now();
  if (cachedLeaseBridgeFailUntil > now) return fallback;
  let origin = cachedLeaseBridgeOrigin;
  if (!origin) {
    if (getSupportedBridgePorts().length > 1) {
      if (kind === 'critical') return fallback;
      const discovery = await discoverBridgeOrigin({ retryOnce: false }).catch(() => null);
      if (epoch !== bridgeClearEpoch) return fallback;
      if (!discovery?.ok || !discovery.origin) {
        cachedLeaseBridgeFailUntil = Date.now() + BRIDGE_LEASE_NEG_CACHE_MS;
        return fallback;
      }
      origin = discovery.origin;
    } else {
      origin = BRIDGE_ORIGIN;
    }
    cachedLeaseBridgeOrigin = origin;
  }
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : (kind === 'critical' ? 400 : 1500);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, effectiveTimeoutMs) : null;
  try {
    const res = await fetch(`${origin}/ext/resource-lease`, {
      method: 'POST',
      headers: {
        'X-Agent-Continue-Ext-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'acquire', kind, reason: String(reason || '').slice(0, 48), ttlMs }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      if ((res.status === 401 || res.status === 403 || res.status === 404) && epoch === bridgeClearEpoch) {
        cachedLeaseBridgeOrigin = null;
        cachedLeaseBridgeFailUntil = Date.now() + BRIDGE_LEASE_NEG_CACHE_MS;
      }
      return fallback;
    }
    const data = await res.json().catch(() => null);
    if (!data || data.ok !== true || typeof data.granted !== 'boolean') {
      if (epoch === bridgeClearEpoch) {
        cachedLeaseBridgeOrigin = null;
        cachedLeaseBridgeFailUntil = Date.now() + BRIDGE_LEASE_NEG_CACHE_MS;
      }
      return fallback;
    }
    if (epoch === bridgeClearEpoch) {
      cachedLeaseBridgeFailUntil = 0;
    }
    return { ...data, origin };
  } catch (err) {
    if (kind === 'critical' && (err?.name === 'AbortError' || err?.name === 'TimeoutError')) {
      return fallback;
    }
    if (epoch === bridgeClearEpoch) {
      cachedLeaseBridgeOrigin = null;
      cachedLeaseBridgeFailUntil = Date.now() + BRIDGE_LEASE_NEG_CACHE_MS;
    }
    return fallback;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
async function releaseBridgeResourceLease(leaseId, explicitOrigin = null) {
  if (typeof leaseId !== 'string' || !leaseId || typeof fetch !== 'function') return false;
  const epoch = bridgeClearEpoch;
  const origin = (typeof explicitOrigin === 'string' && explicitOrigin) ? explicitOrigin : cachedLeaseBridgeOrigin;
  if (!origin) return false;
  let stored = null;
  try {
    stored = await chrome.storage?.local?.get?.(['acExtToken']);
  } catch {
    return false;
  }
  const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
  if (!token || epoch !== bridgeClearEpoch || !(await hasBridgeOriginAccess()) || epoch !== bridgeClearEpoch) return false;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => { try { controller.abort(); } catch {} }, 800) : null;
  try {
    const res = await fetch(`${origin}/ext/resource-lease`, {
      method: 'POST',
      headers: {
        'X-Agent-Continue-Ext-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'release', leaseId }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    return Boolean(res?.ok);
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
async function fetchExtStatusWithRetry(bridgeOrigin, token, timeoutMs) {
  const url = `${bridgeOrigin}/ext/status`;
  const doFetch = () => fetch(url, {
    method: 'POST',
    headers: { 'X-Agent-Continue-Ext-Token': token },
    signal: AbortSignal.timeout(timeoutMs),
  });
  try {
    return await doFetch();
  } catch (err) {
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') throw err;
    await new Promise(resolve => setTimeout(resolve, 350));
    return doFetch();
  }
}
async function probeLocalBridgeState() {
  const granted = await hasBridgeOriginAccess();
  const stored = await chrome.storage?.local?.get?.(['acExtToken', 'acBridgeHealth', 'acPairCode', 'acBridgePort']).catch(() => null);
  const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
  const wasPairedOrConfigured = Boolean(
    token || stored?.acBridgeHealth || stored?.acPairCode || stored?.acBridgePort || granted
  );
  if (!granted || !token) {
    return { ready: false, paused: false, granted, wasPairedOrConfigured, payload: null };
  }

  let activeBridgeOrigin = BRIDGE_ORIGIN;
  if (getSupportedBridgePorts().length > 1) {
    const discovery = await discoverBridgeOrigin({ retryOnce: true }).catch(() => ({ ok: false, origin: BRIDGE_ORIGIN }));
    activeBridgeOrigin = discovery?.origin || BRIDGE_ORIGIN;
  }

  try {
    const res = await fetchExtStatusWithRetry(activeBridgeOrigin, token, 2500);
    if (!res.ok) {
      return { ready: false, paused: false, granted, wasPairedOrConfigured, payload: null };
    }
    const payload = await res.json().catch(() => null);
    return {
      ready: isBridgePayloadReady(payload),
      paused: bridgePaused(payload) || officialHold(payload),
      granted,
      wasPairedOrConfigured,
      payload,
    };
  } catch {
    return { ready: false, paused: false, granted, wasPairedOrConfigured, payload: null };
  }
}
async function isLocalBridgeAlreadyReady() {
  return (await probeLocalBridgeState()).ready;
}
async function openOrFocusConnectPage() {
  if (!chrome.tabs?.create || !chrome.runtime?.getURL) return { opened: false, reason: 'no_tabs_api' };
  const connectUrl = chrome.runtime.getURL('connect.html');
  let existing = null;
  try {
    const tabs = await chrome.tabs?.query?.({ url: connectUrl });
    if (Array.isArray(tabs)) {
      existing = tabs.find(tab => typeof tab?.url === 'string' && tab.url.startsWith(connectUrl)) || null;
    }
  } catch { existing = null; }
  if (existing && Number.isInteger(existing.id)) {
    await chrome.tabs?.update?.(existing.id, { active: true })?.catch?.(() => undefined);
    if (Number.isInteger(existing.windowId)) {
      await chrome.windows?.update?.(existing.windowId, { focused: true })?.catch?.(() => undefined);
    }
    return { opened: true, reused: true, tabId: existing.id };
  }
  const created = await chrome.tabs.create({ url: connectUrl }).catch(() => null);
  return { opened: Boolean(created !== null), reused: false, tabId: created?.id ?? null };
}
async function openOrFocusWhatsNewPage({ active = true } = {}) {
  if (!chrome.tabs?.create || !chrome.runtime?.getURL) return { opened: false, reason: 'no_tabs_api' };
  const whatsNewUrl = chrome.runtime.getURL('whats-new.html');
  let existing = null;
  try {
    const tabs = await chrome.tabs?.query?.({});
    if (Array.isArray(tabs)) {
      existing = tabs.find(tab => typeof tab?.url === 'string' && tab.url.split(/[?#]/)[0] === whatsNewUrl) || null;
    }
  } catch { existing = null; }
  if (existing && Number.isInteger(existing.id)) {
    if (active) {
      await chrome.tabs?.update?.(existing.id, { active: true })?.catch?.(() => undefined);
      if (Number.isInteger(existing.windowId)) {
        await chrome.windows?.update?.(existing.windowId, { focused: true })?.catch?.(() => undefined);
      }
    }
    return { opened: true, reused: true, tabId: existing.id };
  }
  const created = await chrome.tabs.create({ url: whatsNewUrl, active }).catch(() => null);
  return { opened: Boolean(created !== null), reused: false, tabId: created?.id ?? null };
}
async function ensureConnectPageIfDisconnected(reason) {
  if (!chrome.tabs?.create || !chrome.runtime?.getURL) return { opened: false, reason: 'no_tabs_api' };
  if (reason === 'update') {
    if (typeof chrome.runtime?.getPlatformInfo === 'function') {
      const platform = await chrome.runtime.getPlatformInfo().catch(() => null);
      if (platform?.os && platform.os !== 'win') {
        return { opened: false, reason: 'non_windows_update' };
      }
    }
    const status = await probeLocalBridgeState().catch(() => ({ ready: false, paused: false, wasPairedOrConfigured: false }));
    if (status.ready) return { opened: false, reason: 'already_ready' };
    if (status.paused) return { opened: false, reason: 'bridge_paused' };
    if (!status.wasPairedOrConfigured) return { opened: false, reason: 'never_paired_bridge' };
    const res = await openOrFocusConnectPage().catch(() => ({ opened: false, reason: 'open_failed' }));
    return { ...res, trigger: reason };
  }
  const ready = await isLocalBridgeAlreadyReady().catch(() => false);
  if (ready) return { opened: false, reason: 'already_ready' };
  const res = await openOrFocusConnectPage().catch(() => ({ opened: false, reason: 'open_failed' }));
  return { ...res, trigger: reason || 'unknown' };
}
function classifyBridgeHealth(payload) {
  if (!payload || payload.ok !== true) return 'unreachable';
  if (bridgePaused(payload)) return 'paused';
  if (officialHold(payload) && !isPublicEndpointActive(payload.publicEndpoint)) return 'paused';
  return isBridgePayloadReady(payload) ? 'ok' : 'degraded';
}
async function runBridgeSelfHealCheck() {
  if (bridgeHealInFlight) return;
  const epoch = bridgeClearEpoch;
  bridgeHealInFlight = true;
  try {
    const stored = await chrome.storage?.local?.get?.(['acExtToken', 'acBridgeLastHealAt', 'acBridgeHealth']).catch(() => null);
    if (epoch !== bridgeClearEpoch) return;
    const token = typeof stored?.acExtToken === 'string' ? stored.acExtToken.trim() : '';
    if (!token) return;
    const granted = await hasBridgeOriginAccess();
    if (epoch !== bridgeClearEpoch || !granted) return;

    let activeBridgeOrigin = BRIDGE_ORIGIN;
    if (getSupportedBridgePorts().length > 1) {
      const discovery = await discoverBridgeOrigin({ retryOnce: true });
      if (epoch !== bridgeClearEpoch) return;
      activeBridgeOrigin = discovery.origin || BRIDGE_ORIGIN;
    }

    const prevState = stored?.acBridgeHealth?.state || '';
    const statusRes = await fetchExtStatusWithRetry(activeBridgeOrigin, token, 5000);
    if (epoch !== bridgeClearEpoch) return;

    if (statusRes.status === 401 || statusRes.status === 403) {
      await chrome.storage?.local?.set?.({ acBridgeHealth: { state: 'needs-pair', checkedAt: Date.now() } }).catch(() => undefined);
      await chrome.storage?.local?.remove?.('acExtToken').catch(() => undefined);
      await chrome.alarms?.clear?.(BRIDGE_HEAL_ALARM)?.catch?.(() => undefined);
      await clearExtUpdateAlarm();
      if (epoch !== bridgeClearEpoch) return;
      await applyBridgeStatusBadge('needs-pair');
      if (prevState !== 'needs-pair') {
        await logEvent('bridge-heal', t('本机连接器配对凭据已失效，请重新配对。'), { code: 'bridge-degraded', trigger: 'alarm' }).catch(() => undefined);
      }
      return;
    }

    if (!statusRes.ok) {
      await chrome.storage?.local?.set?.({ acBridgeHealth: { state: 'unreachable', checkedAt: Date.now() } }).catch(() => undefined);
      if (epoch !== bridgeClearEpoch) return;
      await applyBridgeStatusBadge('unreachable');
      if (prevState !== 'unreachable') {
        await logEvent('bridge-heal', t('本机连接器暂不可达。'), { code: 'bridge-unreachable', trigger: 'alarm' }).catch(() => undefined);
      }
      return;
    }

    const statusData = await statusRes.json().catch(() => null);
    if (epoch !== bridgeClearEpoch) return;
    const healthState = classifyBridgeHealth(statusData);

    if (healthState === 'paused') {
      await chrome.storage?.local?.set?.({
        acBridgeHealth: { state: 'paused', checkedAt: Date.now(), tunnelId: statusData?.officialProfile?.tunnelId || null },
      }).catch(() => undefined);
      if (epoch !== bridgeClearEpoch) return;
      await applyBridgeStatusBadge('paused');
      if (prevState !== 'paused') {
        await logEvent('bridge-heal', t('本机连接器已暂停。'), { code: 'bridge-paused', trigger: 'alarm' }).catch(() => undefined);
      }
      return;
    }

    if (healthState === 'ok') {
      resetBridgeLeaseCache({ origin: activeBridgeOrigin });
      const rawLevel = statusData?.pressureLevel;
      const pressureLevel = (rawLevel === 'severe' || rawLevel === 'constrained' || rawLevel === 'normal')
        ? rawLevel
        : (statusData?.memoryConstrained === true ? 'constrained' : 'normal');
      const memoryConstrained = statusData?.memoryConstrained === true || pressureLevel !== 'normal';
      await chrome.storage?.local?.set?.({
        acBridgeHealth: {
          state: 'ok',
          checkedAt: Date.now(),
          tunnelId: statusData.officialProfile?.tunnelId || null,
          activeTools: statusData.capabilities?.activeTools || 26,
          ...(memoryConstrained ? { memoryConstrained: true } : {}),
          pressureLevel,
        },
      }).catch(() => undefined);
      if (epoch !== bridgeClearEpoch) return;
      await applyBridgeStatusBadge('ok');
      if (prevState && prevState !== 'ok') {
        await logEvent('bridge-heal', t('本机连接器状态正常。'), { code: 'bridge-healthy', trigger: 'alarm' }).catch(() => undefined);
      }
      return;
    }

    const lastHealAt = Number(stored?.acBridgeLastHealAt || 0);
    if (Date.now() - lastHealAt >= BRIDGE_REPAIR_COOLDOWN_MS) {
      await chrome.storage?.local?.set?.({ acBridgeLastHealAt: Date.now() }).catch(() => undefined);
      const repairRes = await fetch(`${activeBridgeOrigin}/ext/repair`, {
        method: 'POST',
        headers: { 'X-Agent-Continue-Ext-Token': token },
        signal: AbortSignal.timeout(60000),
      }).catch(() => null);
      if (epoch !== bridgeClearEpoch) return;

      if (repairRes?.status === 423) {
        await chrome.storage?.local?.set?.({ acBridgeHealth: { state: 'paused', checkedAt: Date.now() } }).catch(() => undefined);
        if (epoch !== bridgeClearEpoch) return;
        await applyBridgeStatusBadge('paused');
        return;
      }
      if (repairRes?.status === 401 || repairRes?.status === 403) {
        await chrome.storage?.local?.set?.({ acBridgeHealth: { state: 'needs-pair', checkedAt: Date.now() } }).catch(() => undefined);
        await chrome.storage?.local?.remove?.('acExtToken').catch(() => undefined);
        await chrome.alarms?.clear?.(BRIDGE_HEAL_ALARM)?.catch?.(() => undefined);
        await clearExtUpdateAlarm();
        if (recoveryVerifyByTask.size === 0) await chrome.alarms?.clear?.(RECOVERY_VERIFY_ALARM)?.catch?.(() => undefined);
        if (epoch !== bridgeClearEpoch) return;
        await applyBridgeStatusBadge('needs-pair');
        return;
      }

      const repairData = repairRes ? await repairRes.json().catch(() => null) : null;
      if (epoch !== bridgeClearEpoch) return;
      if (repairData?.paused === true || repairData?.security?.paused === true) {
        await chrome.storage?.local?.set?.({ acBridgeHealth: { state: 'paused', checkedAt: Date.now() } }).catch(() => undefined);
        if (epoch !== bridgeClearEpoch) return;
        await applyBridgeStatusBadge('paused');
        return;
      }

      const repaired = Boolean(repairRes?.ok && (repairData?.ok === true || repairData?.tunnelReady === true));
      if (repaired) resetBridgeLeaseCache({ origin: activeBridgeOrigin });
      await chrome.storage?.local?.set?.({
        acBridgeHealth: { state: repaired ? 'ok' : 'degraded', checkedAt: Date.now() },
      }).catch(() => undefined);
      if (epoch !== bridgeClearEpoch) return;
      await applyBridgeStatusBadge(repaired ? 'ok' : 'degraded');
      await logEvent(
        'bridge-heal',
        t(repaired ? '本机连接器已自动修复。' : '本机连接器自动修复未完成。'),
        { code: repaired ? 'bridge-repaired' : 'bridge-repair-failed', trigger: 'alarm' }
      ).catch(() => undefined);
      return;
    }

    await chrome.storage?.local?.set?.({ acBridgeHealth: { state: 'degraded', checkedAt: Date.now() } }).catch(() => undefined);
    if (epoch !== bridgeClearEpoch) return;
    await applyBridgeStatusBadge('degraded');
  } catch {
    if (epoch !== bridgeClearEpoch) return;
    await chrome.storage?.local?.set?.({ acBridgeHealth: { state: 'unreachable', checkedAt: Date.now() } }).catch(() => undefined);
    if (epoch !== bridgeClearEpoch) return;
    await applyBridgeStatusBadge('unreachable');
  } finally {
    bridgeHealInFlight = false;
  }
}
async function syncAlarm(jobOrTasks = undefined) {
  const tasks = await resolveTasksSnapshot(jobOrTasks);
  const anyEnabled = Object.values(tasks).some(item => item?.enabled === true);
  if (!anyEnabled) {
    await chrome.alarms.clear(ALARM_NAME);
    await chrome.alarms?.clear?.(TELEMETRY_ALARM)?.catch?.(() => undefined);
    if (recoveryVerifyByTask.size === 0) await chrome.alarms.clear(RECOVERY_VERIFY_ALARM);
    return;
  }
  await syncTelemetryAlarm(tasks);
  const periodic = alarm => Number.isFinite(alarm?.periodInMinutes) && alarm.periodInMinutes > 0;
  const existing = await chrome.alarms.get(ALARM_NAME);
  const now = Date.now();
  const earliestNextAt = computeEarliestNextAt(tasks);
  const desiredWhen = Number.isFinite(earliestNextAt) ? Math.max(now + RETRY_MS, earliestNextAt) : null;
  const desiredIsLong = Boolean(desiredWhen && desiredWhen > now + RETRY_MS + 500);
  const knownScheduled = Number.isFinite(existing?.scheduledTime) ? existing.scheduledTime
    : Number.isFinite(existing?.when) ? existing.when : null;
  const earlyShortRetry = Boolean(
    !desiredIsLong
    && Number.isFinite(knownScheduled)
    && Number.isFinite(earliestNextAt)
    && knownScheduled < earliestNextAt
    && (knownScheduled <= now || (desiredWhen && desiredWhen - knownScheduled < RETRY_MS - 500))
  );
  const phaseLag = Number.isFinite(knownScheduled) && desiredIsLong
    ? ((desiredWhen - knownScheduled) % RETRY_MS + RETRY_MS) % RETRY_MS
    : 0;
  const misaligned = Number.isFinite(knownScheduled) && desiredWhen
    ? (knownScheduled > desiredWhen + 5000 || earlyShortRetry || (desiredIsLong && phaseLag > 0 && phaseLag < RETRY_MS - 500))
    : Boolean(desiredIsLong && existing?.delayInMinutes === 1);
  if (!periodic(existing) || misaligned) {
    const schedule = desiredIsLong || earlyShortRetry
      ? { when: desiredWhen, periodInMinutes: 1 }
      : { delayInMinutes: 1, periodInMinutes: 1 };
    await chrome.alarms.create(ALARM_NAME, schedule);
    if (!periodic(await chrome.alarms.get(ALARM_NAME))) throw fail(t('无法创建后台计时器。'));
  }
}
async function syncPower(jobOrTasks = undefined) {
  if (!chrome.power) return false;
  try {
    const tasks = await resolveTasksSnapshot(jobOrTasks);
    if (shouldKeepAwake(tasks) && await chrome.permissions.contains({ permissions: ['power'] })) {
      chrome.power.requestKeepAwake('system');
      return true;
    }
    chrome.power.releaseKeepAwake();
  } catch { /* Optional permission may be revoked during a task. */ }
  return false;
}
async function protectFromDiscard(tab, enabled) {
  const original = typeof tab.autoDiscardable === 'boolean' ? tab.autoDiscardable : null;
  if (!enabled) return { originalAutoDiscardable: original, autoDiscardableChanged: false, discardProtection: 'off' };
  intentionallyUnprotectedTabs.delete(tab.id);
  if (original !== true) return { originalAutoDiscardable: original, autoDiscardableChanged: false, discardProtection: original === false ? 'active' : 'unavailable' };
  try {
    const updated = await chrome.tabs.update(tab.id, { autoDiscardable: false });
    return { originalAutoDiscardable: original, autoDiscardableChanged: true, discardProtection: updated?.autoDiscardable === false ? 'active' : 'unavailable' };
  } catch { return { originalAutoDiscardable: original, autoDiscardableChanged: false, discardProtection: 'unavailable' }; }
}
async function restoreDiscard(job) {
  if (!job?.autoDiscardableChanged || typeof job.originalAutoDiscardable !== 'boolean') return true;
  try {
    const tab = await chrome.tabs.update(job.tabId, { autoDiscardable: job.originalAutoDiscardable });
    return tab?.autoDiscardable === job.originalAutoDiscardable;
  } catch { return false; }
}
function syncTabKeepWarm(tabId, active) {
  if (!Number.isInteger(tabId)) return;
  if (active) {
    desiredKeepWarmTabs.add(tabId);
    while (desiredKeepWarmTabs.size > 64) desiredKeepWarmTabs.delete(desiredKeepWarmTabs.values().next().value);
    try {
      Promise.resolve(chrome.tabs?.sendMessage?.(tabId, { type: 'AC_KEEP_WARM', active: true }))
        .then(resp => {
          if (resp?.ok === true && resp?.keepWarm === true) {
            if (!desiredKeepWarmTabs.has(tabId)) {
              try {
                Promise.resolve(chrome.tabs?.sendMessage?.(tabId, { type: 'AC_KEEP_WARM', active: false })).catch(() => undefined);
              } catch {}
              return;
            }
            if (!activeKeepWarmTabs.has(tabId)) {
              const meta = ensureTelemetryMetaBuckets();
              meta.tabLifecycle.keepWarmAcquired = (meta.tabLifecycle.keepWarmAcquired || 0) + 1;
              recordMemoryEvent('keepwarm-acquired', tabId, 'acquire');
            }
            activeKeepWarmTabs.add(tabId);
            preHydrationKeepWarmRemoved.delete(tabId);
            preHydrationKeepWarmPersisted.delete(tabId);
            while (activeKeepWarmTabs.size > 64) activeKeepWarmTabs.delete(activeKeepWarmTabs.values().next().value);
            persistActiveKeepWarmTabs();
          }
        }, () => undefined);
    } catch {}
    return;
  }
  desiredKeepWarmTabs.delete(tabId);
  if (!activeKeepWarmTabs.delete(tabId)) return;
  persistActiveKeepWarmTabs();
  {
    const meta = ensureTelemetryMetaBuckets();
    meta.tabLifecycle.keepWarmReleased = (meta.tabLifecycle.keepWarmReleased || 0) + 1;
    recordMemoryEvent('keepwarm-released', tabId, 'release');
  }
  try {
    Promise.resolve(chrome.tabs?.sendMessage?.(tabId, { type: 'AC_KEEP_WARM', active: false })).catch(() => undefined);
  } catch {}
}
function prunePendingDiscardWakes(now = Date.now()) {
  for (const [id, entry] of pendingDiscardWakeTabIds) {
    if (!entry || !Number.isFinite(entry.at) || now - entry.at > DISCARD_WAKE_TTL_MS) {
      pendingDiscardWakeTabIds.delete(id);
    }
  }
  while (pendingDiscardWakeTabIds.size > 32) {
    pendingDiscardWakeTabIds.delete(pendingDiscardWakeTabIds.keys().next().value);
  }
}
function recordPendingDiscardWake(tabId, jobId, versionOrIntent) {
  if (!Number.isInteger(tabId) || typeof jobId !== 'string') return;
  const now = Date.now();
  prunePendingDiscardWakes(now);
  const cap = versionOrIntent && typeof versionOrIntent === 'object' ? versionOrIntent : captureTaskIntent(jobId);
  pendingDiscardWakeTabIds.set(tabId, { at: now, jobId, version: cap.globalEpoch, cap, completed: false });
}
function clearSpaRebindTimer(tabId = null) {
  if (tabId === null) {
    for (const timer of spaRebindTimers.values()) clearTimeout(timer);
    spaRebindTimers.clear();
    return;
  }
  const existing = spaRebindTimers.get(tabId);
  if (existing !== undefined) {
    clearTimeout(existing);
    spaRebindTimers.delete(tabId);
  }
}
function canAttemptOrphanWake(tabId, now = Date.now()) {
  for (const [id, at] of orphanWakeAttempts) {
    if (!Number.isFinite(at) || now - at >= ORPHAN_WAKE_COOLDOWN_MS * 2) {
      orphanWakeAttempts.delete(id);
    }
  }
  const prev = orphanWakeAttempts.get(tabId);
  if (Number.isFinite(prev) && now - prev < ORPHAN_WAKE_COOLDOWN_MS) return false;
  orphanWakeAttempts.delete(tabId);
  orphanWakeAttempts.set(tabId, now);
  while (orphanWakeAttempts.size > 64) {
    orphanWakeAttempts.delete(orphanWakeAttempts.keys().next().value);
  }
  return true;
}
function scheduleFastWakeRun(jobId, cap, wakeAt) {
  const delayMs = Math.max(0, wakeAt - Date.now());
  setTimeout(() => {
    if (!isTaskIntentCurrent(jobId, cap)) return;
    const remaining = wakeAt - Date.now();
    if (remaining > 0 && remaining <= 50) {
      setTimeout(() => {
        if (isTaskIntentCurrent(jobId, cap)) void runRoundForTask(jobId, false, cap).catch(() => undefined);
      }, remaining);
      return;
    }
    void runRoundForTask(jobId, false, cap).catch(() => undefined);
  }, delayMs);
}
function hasDeliveryEvidence(delivery) {
  return Boolean(delivery?.retired.some(item => item.manualSubmission || item.confirmedReceipt
    || item.dispatched || item.commitUncertain));
}
function deliveryIntentCurrent(delivery) {
  if (!delivery) return true;
  if (delivery.intent) return isTaskIntentCurrent(delivery.intent.taskId, delivery.intent);
  return delivery.version === intentVersion && pendingStopIntents === 0 && failedStopVersion !== intentVersion;
}
function pendingRunAllowed(pending) {
  if (!pending?.delivery?.retired.length) return true;
  return !pending.retiredForReplacement && deliveryIntentCurrent(pending.delivery) && !hasDeliveryEvidence(pending.delivery);
}
function evidenceMatchesJob(pending, job) {
  // Only retired documents can route validated evidence to a successor.
  const runId = pending.retiredForReplacement ? pending.delivery.runId : pending.runId;
  return job?.enabled && job.phase === 'sending' && job.runId === runId
    && job.tabId === pending.tabId && job.url === pending.url;
}
function hasInterruptedSubmission(job) {
  if (job?.phase !== 'sending' || ['reply-check', 'approval-check'].includes(job.runKind)) return false;
  // Manual input can reach the page before the worker commits its own dispatch.
  return job.preDispatch !== true || job.manualSubmissionPending === true
    || [...pendingPageResults.values()].some(pending => pending.manualSubmission && evidenceMatchesJob(pending, job));
}
async function pauseLocked(job, message, event = 'paused', diagnostic = null, interruptedTarget = false, options = {}) {
  const globalStop = options?.globalStop === true;
  if (!job) {
    if (globalStop) {
      clearSpaRebindTimer();
      pendingDiscardWakeTabIds.clear();
      for (const id of [...activeKeepWarmTabs]) syncTabKeepWarm(id, false);
      recoveryVerifyByTask.clear();
    }
    await syncAlarm(); await syncPower(); await updateBadge(); return null;
  }
  const targetId = job.id;
  const allTasksBefore = await getTasks();
  const isMirror = !Object.keys(allTasksBefore).length || Object.keys(allTasksBefore).length <= 1 || (await getActiveTaskId()) === targetId;
  if (job.phase === 'sending' && typeof job.runId === 'string') addRevokedRun(job.runId);
  const pendingForRun = [...pendingPageResults.values()].filter(pending => pending.runId === job.runId
    || pending.retiredForReplacement && evidenceMatchesJob(pending, job));
  const activePending = pendingForRun.filter(pending => !pending.retiredForReplacement);
  const ambiguousRecovery = () => job.phase === 'sending' && pendingForRun.some(pending => pending.delivery?.ambiguousRecovery);
  for (const pending of pendingForRun) { pending.closed = true; pending.pauseWriting = true; }
  let receipt;
  let manualUnconfirmed;
  const readOnlyRun = ['reply-check', 'approval-check'].includes(job.runKind);
  let dispatchUnconfirmed = job.phase === 'sending' && !readOnlyRun && pendingForRun.some(pending => pending.mainCommitPending === true
    || pending.dispatched === true || pending.commitUncertain === true);
  let submissionFenceUntil = null;
  const pausedRunId = token();
  const pauseNow = Date.now();
  const makePaused = () => {
    receipt = job.enabled && job.phase === 'sending' && !ambiguousRecovery()
      ? pendingForRun.find(pending => pending.confirmedReceipt && !pending.receiptAccounted) : null;
    const pausedAgentState = diagnostic?.code === 'oauth-required' || diagnostic?.code === 'captcha-required' ? 'waiting-auth'
      : diagnostic?.code === 'decision-blocked-safety' ? 'waiting-decision'
      : ['limit-reached', 'queue-complete', 'marker-reached'].includes(event) ? 'completed'
      : event === 'unconfirmed' ? 'unknown'
      : ['waiting-decision', 'waiting-approval', 'waiting-takeover', 'still-blocked', 'waiting-auth'].includes(job.agentStatus?.state) ? job.agentStatus.state
      : 'idle';
    const pausedAgentStatus = makeAgentStatus({
      state: pausedAgentState,
      ...(pausedAgentState === 'waiting-auth' ? {
        requestType: diagnostic?.code === 'captcha-required' ? 'captcha-or-2fa' : 'oauth-or-login',
        policyOutcome: diagnostic?.policyOutcome || 'blocked-safety-guard',
      } : {}),
      ...(pausedAgentState === 'waiting-decision' && diagnostic?.code === 'decision-blocked-safety' ? {
        requestType: diagnostic?.requestType,
        policyOutcome: 'blocked-safety-guard',
        decisionFingerprint: diagnostic?.decisionFingerprint ?? job.agentStatus?.decisionFingerprint ?? null,
      } : {}),
      ...(pausedAgentState === 'idle' || pausedAgentState === 'completed' || pausedAgentState === 'unknown' ? { recoveryStep: 0 } : {}),
    }, job.agentStatus, pauseNow);
    const paused = { ...job, enabled: false, runId: pausedRunId, runDeadline: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, pendingRecovery: undefined, agentStatus: pausedAgentStatus, phase: 'idle', nextAt: null, statusText: message, discardProtection: 'paused', systemAwake: false, needsAttention: event === 'unconfirmed' || diagnostic?.code === 'composer-slow-write' || diagnostic?.code === 'decision-blocked-safety' || ['still-blocked', 'waiting-auth'].includes(pausedAgentState) };
    manualUnconfirmed = job.enabled && job.phase === 'sending'
      && (job.manualSubmissionPending || pendingForRun.some(pending => pending.manualSubmission || pending.confirmedReceipt?.diagnosticProgress?.observations?.manualPending))
      && receipt?.confirmedReceipt?.status !== 'manual-sent';
    if (interruptedTarget && (!receipt || manualUnconfirmed)) {
      if (!manualUnconfirmed) paused.unknownCount = (paused.unknownCount || 0) + 1;
      paused.lastResult = 'unknown';
      paused.lastDiagnosticCode = 'document-replaced';
      paused.awaitingReply = false;
    }
    if (manualUnconfirmed) {
      paused.unknownCount = (paused.unknownCount || 0) + 1;
      paused.needsAttention = true;
      paused.statusText = t('手动提交结果未确认；已暂停，请检查会话后再继续。');
      paused.manualSubmissionPending = false;
    }
    if ((dispatchUnconfirmed || ambiguousRecovery()) && !receipt && !manualUnconfirmed) {
      if (!interruptedTarget) paused.unknownCount = (paused.unknownCount || 0) + 1;
      paused.lastResult = 'unknown';
      paused.awaitingReply = false;
      paused.needsAttention = true;
      paused.statusText = t('提交结果未确认；已暂停，请检查会话后再继续。');
    }
    if (receipt) {
      const result = receipt.confirmedReceipt;
      if (!manualUnconfirmed) {
        if (interruptedTarget) {
          paused.lastResult = result.status;
          paused.lastDiagnosticCode = null;
          paused.statusText = t('已确认本轮提交；目标已变化，任务保持暂停。');
        }
        if (result.status === 'sent') paused.sentCount += 1;
        else paused.manualSentCount = (paused.manualSentCount || 0) + 1;
        paused.promptDelivery = null;
        if (paused.mode !== 'repeat') paused.queueIndex += 1;
        if (paused.mode === 'queue-loop') paused.queueIndex %= paused.queue.length;
        if (typeof result.identity === 'string' && !paused.targetIdentity) paused.targetIdentity = result.identity.slice(0, 500);
        paused.assistantToken = typeof result.assistantToken === 'string' ? result.assistantToken.slice(0, 500) : null;
        paused.assistantCount = Number(result.assistantCount) || 0;
        paused.awaitingReply = paused.scheduleMode === 'after-reply';
      }
      paused.manualSubmissionPending = false;
    }
    if (submissionFenceUntil !== null) {
      paused.submissionFenceUntil = submissionFenceUntil;
      if (!manualUnconfirmed && !receipt) paused.statusText = t('已暂停后续发送；正在进行的页面提交尚未确认停止。');
    }
    return paused;
  };
  let paused = makePaused();
  const persistPaused = async () => {
    for (;;) {
      await setJob(paused, targetId);
      const updated = makePaused();
      if (JSON.stringify(updated) === JSON.stringify(paused)) break;
      paused = updated;
    }
  };
  try {
    if (event === 'paused' && job.enabled && typeof job.runId === 'string' &&
        (job.phase !== 'sending' || ['reply-check', 'approval-check'].includes(job.runKind) || job.preDispatch === true)) {
      // Startup already pauses interrupted sends, but idle, pre-dispatch, and read-only checks can resume.
      await recordPausedRunMarker(targetId, job.runId, isMirror);
      paused = makePaused();
    }
    if (job.enabled && job.phase === 'sending' && !['reply-check', 'approval-check'].includes(job.runKind) && job.preDispatch !== true
        && activePending.length && Number.isFinite(job.runDeadline) && job.runDeadline > Date.now()) {
      submissionFenceUntil = Math.max(Number.isFinite(job.submissionFenceUntil) ? job.submissionFenceUntil : 0, job.runDeadline);
      paused = makePaused();
    }
    await persistPaused();
    wakeRunWaiters(job.runId);
    for (const pending of pendingPageResults.values()) {
      if (pending.runId !== job.runId || pending.accountingReceipt || pending === receipt || pending.receiptAccounted) continue;
      let timeout;
      let revoked = false;
      try {
        const reply = await Promise.race([
          chrome.tabs.sendMessage(pending.tabId, { type: 'CANCEL_RUN', runId: pending.runId, resultToken: pending.resultToken },
            pending.documentId ? { documentId: pending.documentId } : { frameId: 0 }),
          new Promise(resolve => { timeout = setTimeout(() => resolve(null), 3000); }),
        ]);
        revoked = reply?.revoked === true && reply.runId === pending.runId && reply.resultToken === pending.resultToken;
        if (revoked && reply.diagnosticProgress) {
          if (Number.isSafeInteger(reply.diagnosticProgress?.counters?.dispatchAttempts)
              && reply.diagnosticProgress.counters.dispatchAttempts > 0) dispatchUnconfirmed = true;
          pageProgress(pending, reply.diagnosticProgress, 'adapter');
        }
      } catch { }
      finally { clearTimeout(timeout); }
      if (pending.approvalProbe) {
        const remaining = (pending.approvalGrantDeadline || 0) - Date.now();
        if (!revoked && remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
        continue;
      }
      if (!revoked && job.preDispatch !== true) {
        submissionFenceUntil = Math.max(Number.isFinite(submissionFenceUntil) ? submissionFenceUntil : 0, job.runDeadline);
        try {
          const scalarRes = await chrome.storage.session.get('submissionFenceUntil');
          const fenceMapRes = await chrome.storage.session.get(SUBMISSION_FENCE_BY_TASK_KEY).catch(() => ({}));
          const nextFenceMap = isPlainObj(fenceMapRes?.[SUBMISSION_FENCE_BY_TASK_KEY]) ? { ...fenceMapRes[SUBMISSION_FENCE_BY_TASK_KEY] } : {};
          nextFenceMap[targetId] = Math.max(Number.isFinite(nextFenceMap[targetId]) ? nextFenceMap[targetId] : 0, submissionFenceUntil);
          const scalarFence = Math.max(
            Number.isFinite(scalarRes?.submissionFenceUntil) ? scalarRes.submissionFenceUntil : 0,
            submissionFenceUntil
          );
          await chrome.storage.session.set({
            [SUBMISSION_FENCE_BY_TASK_KEY]: nextFenceMap,
            submissionFenceUntil: scalarFence,
          });
        } catch { }
      } else if (!dispatchUnconfirmed && pendingForRun.every(item => item === pending || item.receiptAccounted || item.accountingReceipt || item === receipt)) {
        submissionFenceUntil = null;
        delete job.submissionFenceUntil;
      }
      const updated = makePaused();
      if (JSON.stringify(updated) !== JSON.stringify(paused)) {
        paused = updated;
        await persistPaused();
      }
    }
    if (receipt && !manualUnconfirmed) {
      submissionFenceUntil = null;
      delete job.submissionFenceUntil;
      const updated = makePaused();
      if (JSON.stringify(updated) !== JSON.stringify(paused)) {
        paused = updated;
        await persistPaused();
      }
    }
    if (receipt) receipt.receiptAccounted = true;
    for (const pending of pendingForRun) {
      pending.pauseWriting = false;
      if (pending.manualSubmission) pending.manualPauseAccounted = true;
      if (!pending.accountingReceipt) pending.resolve(pending.receiptAccounted ? pending.confirmedReceipt : { status: 'cancelled' });
    }
  } catch (error) {
    for (const pending of pendingForRun) { pending.pauseWriting = false; if (pending.confirmedReceipt) pending.receiptFailed = true; }
    if (receipt) {
      try {
        const current = await getJob(targetId);
        if (current?.id === job.id && current.runId === pausedRunId) {
          receipt.partialPauseJob = paused;
          receipt.partialPauseObserved = current;
        }
      } catch { }
    }
    wakeRunWaiters(job.runId);
    for (const pending of pendingForRun) {
      try {
        Promise.resolve(chrome.tabs.sendMessage(pending.tabId, { type: 'CANCEL_RUN', runId: pending.runId, resultToken: pending.resultToken },
          pending.documentId ? { documentId: pending.documentId } : { frameId: 0 })).catch(() => undefined);
      } catch { }
    }
    throw error;
  }
  await clearRecoveryVerifyAlarm(targetId).catch(() => undefined);
  if (globalStop) {
    clearSpaRebindTimer();
    pendingDiscardWakeTabIds.clear();
  } else if (Number.isInteger(job.tabId)) {
    clearSpaRebindTimer(job.tabId);
    pendingDiscardWakeTabIds.delete(job.tabId);
  }
  if (Number.isInteger(job.tabId)) syncTabKeepWarm(job.tabId, false);
  try { await syncAlarm(paused); } catch { /* A stale alarm cannot authorize a paused task. */ }
  await syncPower(paused);
  if (await restoreDiscard(job) && paused.autoDiscardableChanged) {
    paused.autoDiscardableChanged = false;
    await setJob(paused, targetId);
  }
  const detail = interruptedTarget
    ? (paused.lastResult === 'unknown'
      ? jobLogContext(job, null, { ...(diagnostic || {}), code: 'document-replaced', durationMs: Math.max(0, Date.now() - job.lastRunAt) })
      : null)
    : (diagnostic ? jobLogContext(job, null, diagnostic) : null);
  await recordActivityEvent(event, paused.statusText, detail);
  await updateBadge(paused);
  return paused;
}
async function pause(message = t('已手动暂停；后续定时发送已停止。'), diagnostic = { code: 'manual-pause', trigger: 'user' }, taskId = null) {
  return transact(async () => {
    const current = await getJob(taskId);
    return { ok: true, job: await pauseLocked(current, message, 'paused', diagnostic) };
  });
}
function assertIntent(version) { if (version !== intentVersion) throw fail(t('此操作已被较新的开始或暂停操作取消。')); }
function assertSupportedTab(tab, expectedUrl = null) {
  if (!tab || !Number.isInteger(tab.id) || !validateTarget(tab.url)) throw fail(t('请选择 chatgpt.com、已授权的 gemini.google.com 或 claude.ai 已有会话；首页与共享页面不支持。'));
  if (expectedUrl && normalizeUrl(tab.url) !== expectedUrl) throw fail(t('目标标签页已切换到其他会话；原任务会等待原地址重新打开。'));
}
async function clearPreDispatch(runId, taskId = null) {
  return transact(async () => {
    const tasks = await getTasks();
    const resolvedId = taskId || resolveTaskIdForRun(tasks, runId);
    const current = resolvedId ? tasks[resolvedId] : null;
    if (!current?.enabled || current.phase !== 'sending' || current.runId !== runId || !['send', 'takeover-reply'].includes(current.runKind)) return false;
    if (current.preDispatch !== true) return true;
    await setJob({ ...current, preDispatch: false }, resolvedId);
    return true;
  });
}
async function executePage(args, tabId, deadline = Date.now() + EXECUTION_MS, trace = null, traceEpoch = diagnosticEpoch, delivery = null) {
  let timer;
  let recoveryTimer;
  let watchdogExpired = false;
  let missingResult = false;
  let rejectedResult = false;
  let everSawDocumentOrRunning = Boolean(delivery?.resumeInvocation?.documentId || delivery?.mainCommitAdmitted);
  let consecutiveProbeErrors = 0;
  let consecutiveAdmissionRejects = 0;
  let workerPreAdmissionResult = null;
  const MAX_UNREACHABLE_PRE_ADMISSION_RENEWALS = 6;
  let settled = false;
  let waitingReported = false;
  let terminalRetryable = false;
  let resultChannel = 'none';
  let pending;
  const approvalProbe = args.mode === 'check' && args.requireApprovalRun === true;
  const rejoin = delivery?.resumeInvocation;
  const resultToken = rejoin?.resultToken ?? (args.mode === 'send' || approvalProbe ? token() : null);
  let redundantResult;
  if (resultToken) {
    args = { ...args, resultToken };
    redundantResult = new Promise(resolve => {
      pending = { runId: args.runId, resultToken, tabId, url: args.expectedUrl, stage: rejoin ? trace?.stage ?? 'prepare' : 'page', leaseRenewals: 0, delivery,
        approvalProbe, ...(approvalProbe && args.approvalDocumentId ? { documentId: args.approvalDocumentId } : {}),
        ...(delivery?.mainCommitAdmitted ? { documentId: delivery.commitDocumentId } : {}),
        ...(rejoin ? { documentId: rejoin.documentId } : {}),
        trace: traceEpoch === diagnosticEpoch ? trace : null, diagnosticEpoch: traceEpoch,
        resolve: value => { if (!settled && resultChannel === 'none') resultChannel = 'extension-message'; resolve(value); } };
      pendingPageResults.set(resultToken, pending);
      if (!rejoin) deliveryProgress(pending, { reason: 'starting' });
    });
  }
  const activeExpectedUrl = () => pending?.url || args.expectedUrl;
  const matchesActiveExpectedUrl = candidateUrl => {
    const expected = activeExpectedUrl();
    const normalized = normalizeUrl(candidateUrl);
    return Boolean(normalized && (normalized === expected || isSameSessionUrlPromotion(expected, normalized)));
  };
  const executionDiagnostic = () => pending ? { stage: pending.stage, resultChannel, leaseRenewals: pending.leaseRenewals } : {};
  try {
    const executionTarget = () => ({ tabId, ...(pending?.documentId ? { documentIds: [pending.documentId] } : {}) });
    const runScript = async (world) => {
      if (!pendingRunAllowed(pending) || (approvalProbe && revokedRuns.has(args.runId))) return { status: 'cancelled' };
      deliveryCounter(pending, 'pageAdmissions');
      const res = await instrumentedExecuteScript({
        target: executionTarget(),
        world,
        func: pageAction,
        args: [args]
      });
      recordVerifiedTopDocument(tabId, activeExpectedUrl(), res);
      const topFrame = res?.find(frame => frame.frameId === 0) ?? res?.[0];
      if (pending && typeof topFrame?.documentId === 'string' && topFrame.documentId) {
        pending.documentId ??= topFrame.documentId;
        everSawDocumentOrRunning = true;
      }
      return topFrame?.result;
    };

    const acceptExecutionResult = value => {
      if (resultToken && (!value || !RESULT_STATUSES.has(value.status))) {
        missingResult = true;
        deliveryProgress(pending, { reason: 'result-missing' });
        return false;
      }
      if (pending && (!pending.closed || pending.pauseWriting) && ['sent', 'manual-sent'].includes(value?.status)) pending.confirmedReceipt ??= value;
      if (resultChannel === 'none') resultChannel = 'execute-script';
      consecutiveAdmissionRejects = 0;
      return true;
    };
    const runner = async () => {
      // An old token is an observation handle, never permission to inject pageAction again.
      if (rejoin) return redundantResult;
      // Keep run authorization in the extension context; never replay a send in another world.
      if (args.mode === 'send' && args.runId) {
        try {
          if (!await clearPreDispatch(args.runId)) return { status: 'cancelled' };
        } catch {
          return { status: 'blocked', retryable: true, diagnosticCode: 'pre-dispatch-storage', message: t('后台状态暂未保存，稍后重试。') };
        }
      }
      let value;
      try { value = await runScript('ISOLATED'); }
      catch (error) {
        if (!resultToken || approvalProbe) throw error;
        rejectedResult = true;
        consecutiveAdmissionRejects++;
        deliveryCounter(pending, 'transportErrors');
        deliveryProgress(pending, { reason: 'transport-rejected' });
        return redundantResult;
      }
      if (!acceptExecutionResult(value) && !approvalProbe) {
        // A lost injection return must not discard the same invocation's receipt.
        return redundantResult;
      }
      if (pending && (['sent', 'manual-sent'].includes(value?.status) || pending.retiredForReplacement)) {
        void receivePageResult({ runId: pending.runId, resultToken, result: value },
          { id: chrome.runtime.id, tab: { id: tabId, url: pending.url }, frameId: 0, documentId: pending.documentId, url: pending.url }).catch(() => undefined);
        return redundantResult;
      }
      return value;
    };

    const resolveRevokedPermission = () => {
      if (!pending) return;
      pending.resolve(pending.confirmedReceipt || {
        status: 'blocked',
        pauseJob: true,
        revokedPermission: true,
        diagnosticCode: 'composer-unavailable',
        message: t('该站点的可选页面权限已被撤销；任务已暂停，请重新授权后再继续。'),
      });
      wakeRunWaiters(pending.runId);
    };

    if (pending && !approvalProbe) {
      let admissionOutstanding = false;
      let admissionDelayMs = 2000;
      const recoverAdmission = async () => {
        let sawRunning = false;
        try {
          if (settled) return;
          const expectedForPerm = activeExpectedUrl();
          if (OPTIONAL_SITE_ORIGIN_MAP[siteKindFromUrl(expectedForPerm)] && !(await hasOptionalSitePermissionForUrl(expectedForPerm))) {
            resolveRevokedPermission();
            return;
          }
          const current = await transact(async () => {
            const tasks = await getTasks();
            const tid = resolveTaskIdForRun(tasks, args.runId);
            return tid ? tasks[tid] : null;
          });
          const expectedForCurrent = activeExpectedUrl();
          if (settled || !current?.enabled || current.phase !== 'sending' || current.runId !== args.runId
            || current.tabId !== tabId
            || (current.url !== expectedForCurrent && !isSameSessionUrlPromotion(expectedForCurrent, current.url))) return;
          if (typeof chrome.tabs?.get === 'function') {
            const tab = await chrome.tabs.get(tabId).catch(() => null);
            if (settled || pending.closed || pending.confirmedReceipt) return;
            if (rejoin) {
              if (!tab || tab.discarded || !matchesActiveExpectedUrl(tab.url)) {
                pending.resolve({ status: 'unknown', diagnosticCode: 'document-replaced' });
                return;
              }
            } else {
              const neverEnteredPage = !everSawDocumentOrRunning && !pending.documentId && !pending.dispatched
                && !pending.mainCommitAdmitted && !pending.mainCommitPending && !pending.commitUncertain
                && !pending.manualSubmission && !pending.confirmedReceipt;
              const resolvePreAdmissionBusy = (message, diagnosticCode = null) => {
                workerPreAdmissionResult = { status: 'busy', retryable: false, message,
                  ...(diagnosticCode ? { diagnosticCode } : {}),
                  diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } };
                pending.resolve(workerPreAdmissionResult);
              };
              if (!tab) {
                if (neverEnteredPage) resolvePreAdmissionBusy(t('等待原目标页面重新打开；任务仍保持启用。'));
                else pending.resolve({ status: 'unknown', diagnosticCode: 'document-replaced' });
                return;
              }
              if (tab.discarded) {
                if (neverEnteredPage) {
                  if (isLocalRecoveryStaggered(Date.now())) {
                    resolvePreAdmissionBusy(t('目标标签已休眠，因资源错峰暂缓自动唤醒，稍后再检查。'));
                    return;
                  }
                  const lease = await requestBridgeResourceLease({ kind: 'recovery', reason: 'recover-admission-wake', ttlMs: 20_000, timeoutMs: 1500 });
                  if (lease?.granted === false) {
                    resolvePreAdmissionBusy(t('目标标签已休眠，因资源错峰暂缓自动唤醒，稍后再检查。'));
                    return;
                  }
                  let reloaded = false;
                  try {
                    if (settled || pending.closed || pending.confirmedReceipt) return;
                    const latest = await getJob(current.id).catch(() => null);
                    const expectedForWake = activeExpectedUrl();
                    if (settled || pending.closed || pending.confirmedReceipt || !latest?.enabled || latest.phase !== 'sending'
                      || latest.runId !== args.runId || latest.tabId !== tabId
                      || (latest.url !== expectedForWake && !isSameSessionUrlPromotion(expectedForWake, latest.url))) return;
                    if (isLocalRecoveryStaggered(Date.now())) {
                      resolvePreAdmissionBusy(t('目标标签已休眠，因资源错峰暂缓自动唤醒，稍后再检查。'));
                      return;
                    }
                    lastLocalRecoveryAt = Date.now();
                    recordPendingDiscardWake(tabId, current.id, delivery?.intent ?? captureTaskIntent(current.id));
                    reloaded = true;
                    Promise.resolve().then(() => chrome.tabs.reload?.(tabId)).catch(() => {
                      pendingDiscardWakeTabIds.delete(tabId);
                    }).finally(() => {
                      if (lease?.leaseId) void releaseBridgeResourceLease(lease.leaseId, lease.origin);
                    });
                    resolvePreAdmissionBusy(t('目标标签已休眠，正在自动唤醒刷新，一分钟后再检查。'));
                  } finally {
                    if (!reloaded && lease?.leaseId) void releaseBridgeResourceLease(lease.leaseId, lease.origin);
                  }
                } else {
                  pending.resolve({ status: 'unknown', diagnosticCode: 'document-replaced' });
                }
                return;
              }
              if (tab.frozen && neverEnteredPage) {
                resolvePreAdmissionBusy(t('目标标签已冻结或休眠，请设置网站始终保持活动。'), 'tab-frozen');
                return;
              }
              if (typeof tab.url === 'string' && tab.url && !matchesActiveExpectedUrl(tab.url)) {
                pending.resolve(neverEnteredPage ? { status: 'cancelled' } : { status: 'unknown', diagnosticCode: 'document-replaced' });
                return;
              }
              if (neverEnteredPage && typeof tab.url === 'string' && !tab.url) {
                // Restored tab has not populated its URL yet; skip doomed executeScript errors.
                consecutiveProbeErrors++;
                return;
              }
            }
          }
          // Diagnose replacement using the current top frame, read-only. Every
          // actual page admission and MAIN mutation stays on its pinned document.
          let admissionTimer;
          const frames = await Promise.race([
            instrumentedExecuteScript({ target: { tabId }, world: 'ISOLATED',
              func: pageInvocationState, args: [{ runId: args.runId, resultToken }] }),
            new Promise(resolve => { admissionTimer = setTimeout(() => resolve(null), 5000); }),
          ]).finally(() => clearTimeout(admissionTimer));
          const frame = frames?.find(item => item.frameId === 0);
          if (rejoin && frame && (frame.documentId !== rejoin.documentId || frame.result?.state === 'absent')) {
            pending.resolve({ status: 'unknown', diagnosticCode: 'document-replaced' });
            return;
          }
          if (settled) return;
          if (!frame || !['absent', 'running', 'settled'].includes(frame.result?.state)) {
            consecutiveProbeErrors++;
            return;
          }
          consecutiveProbeErrors = 0;
          if ((!pending.documentId || pending.documentId === frame.documentId) && frame.result.state === 'settled'
            && ['sent', 'manual-sent'].includes(frame.result.result?.status) && (!pending.closed || pending.pauseWriting)) {
            pending.confirmedReceipt ??= translatePageResult(frame.result.result);
          }
          const latest = await transact(async () => {
            const tasks = await getTasks();
            const tid = resolveTaskIdForRun(tasks, args.runId);
            return tid ? tasks[tid] : null;
          });
          const expectedForLatest = activeExpectedUrl();
          if (settled || !pendingRunAllowed(pending) || !latest?.enabled || latest.phase !== 'sending' || latest.runId !== args.runId
            || latest.tabId !== tabId
            || (latest.url !== expectedForLatest && !isSameSessionUrlPromotion(expectedForLatest, latest.url))) return;
          if (pending.documentId && frame.documentId && pending.documentId !== frame.documentId) {
            deliveryCounter(pending, 'documentChanges');
            deliveryProgress(pending, { reason: 'document-replaced' });
            if (delivery && deliveryIntentCurrent(delivery) && pending.ownsModelStages && !pending.mainCommitAdmitted && !pending.manualSubmission
              && !latest.manualSubmissionPending && !pending.confirmedReceipt && !pending.dispatched && !pending.commitUncertain) {
              // Keep old evidence routable, but deny every old authorization.
              pending.retiredForReplacement = true;
              delivery.retired.push(pending);
              pending.resolve({ status: 'blocked', diagnosticCode: 'commit-not-dispatched', retryable: true,
                diagnosticProgress: { counters: { dispatchAttempts: 0, manualIntents: 0 } } });
              wakeRunWaiters(pending.runId);
              return;
            }
            pending.resolve({ status: 'unknown', message: t('\u9875\u9762\u672a\u8fd4\u56de\u53ef\u786e\u8ba4\u7684\u7ed3\u679c\u3002') });
            return;
          }
          pending.documentId ??= frame.documentId;
          if (frame.result.state !== 'absent') everSawDocumentOrRunning = true;
          recordVerifiedTopDocument(tabId, activeExpectedUrl(), frame);
          if (frame.result.state === 'running') sawRunning = true;
          if (frame.result.diagnosticProgress) pageProgress(pending, frame.result.diagnosticProgress, 'adapter', true);
          if (frame.result.state === 'settled' && RESULT_STATUSES.has(frame.result.result?.status)) {
            if (resultChannel === 'none') resultChannel = 'page-readback';
            if (['sent', 'manual-sent'].includes(frame.result.result.status)) {
              void receivePageResult({ runId: pending.runId, resultToken, result: frame.result.result },
                { id: chrome.runtime.id, tab: { id: tabId, url: pending.url }, frameId: 0, documentId: pending.documentId, url: pending.url }).catch(() => undefined);
            } else pending.resolve(frame.result.result);
          } else if (!rejoin && frame.result.state === 'absent' && !admissionOutstanding) {
            // The same token is atomically deduplicated inside pageAction. Even
            // an original queued request arriving later can only join it.
            admissionOutstanding = true;
            Promise.resolve(args.mode === 'send' && args.runId ? clearPreDispatch(args.runId) : true).then(allowed => {
              if (!allowed) return { status: 'cancelled' };
              return runScript('ISOLATED');
            }).then(value => {
              if (!settled && acceptExecutionResult(value)) {
                if (['sent', 'manual-sent'].includes(value.status)) {
                  void receivePageResult({ runId: pending.runId, resultToken, result: value },
                    { id: chrome.runtime.id, tab: { id: tabId, url: pending.url }, frameId: 0, documentId: pending.documentId, url: pending.url }).catch(() => undefined);
                } else pending.resolve(value);
              }
            }, () => {
              if (!settled) {
                rejectedResult = true;
                consecutiveAdmissionRejects++;
                deliveryCounter(pending, 'transportErrors');
                deliveryProgress(pending, { reason: 'transport-rejected' });
              }
            }).finally(() => { admissionOutstanding = false; });
          }
        } catch { if (!settled) consecutiveProbeErrors++; /* Reobserve the same invocation when the renderer is reachable. */ }
        finally {
          admissionDelayMs = sawRunning
            ? Math.min(10_000, admissionDelayMs * 2)
            : consecutiveProbeErrors > 0
              ? Math.min(15_000, 2000 * (2 ** Math.min(consecutiveProbeErrors, 3)))
              : 2000;
          if (!settled) recoveryTimer = setTimeout(recoverAdmission, admissionDelayMs);
        }
      };
      recoveryTimer = setTimeout(recoverAdmission, rejoin ? 0 : 2000);
    }

    const observedResult = await Promise.race([
      runner(),
      ...(redundantResult ? [redundantResult] : []),
      new Promise((_, reject) => {
        const inspectLease = async () => {
          if (resultToken && !approvalProbe) {
            const job = await transact(async () => {
              const tasks = await getTasks();
              const tid = resolveTaskIdForRun(tasks, args.runId);
              const current = tid ? tasks[tid] : null;
              const expectedForLease = activeExpectedUrl();
              if (!current?.enabled || current.phase !== 'sending' || current.runId !== args.runId
                || current.tabId !== tabId
                || (current.url !== expectedForLease && !isSameSessionUrlPromotion(expectedForLease, current.url))) return null;
              if (OPTIONAL_SITE_ORIGIN_MAP[siteKindFromUrl(current.url)] && !(await hasOptionalSitePermissionForUrl(current.url))) {
                return { revoked: true };
              }
              const neverEnteredPage = !everSawDocumentOrRunning && !pending.documentId && !pending.dispatched
                && !pending.mainCommitAdmitted && !pending.mainCommitPending && !pending.commitUncertain
                && !pending.manualSubmission && !pending.confirmedReceipt;
              if (rejectedResult && neverEnteredPage && pending.leaseRenewals >= MAX_UNREACHABLE_PRE_ADMISSION_RENEWALS
                && (consecutiveProbeErrors >= 3 || consecutiveAdmissionRejects >= 3)) {
                return { abortUnreachable: true };
              }
              // Waiting owns this same live invocation, not another submit. A
              // delayed renderer/result transport is not a send time limit.
              const nowWait = Date.now();
              const renewed = { ...current, runDeadline: nowWait + EXECUTION_MS };
              let statusChanged = false;
              if (!waitingReported && (rejectedResult || missingResult || (nowWait - (current.lastRunAt || 0)) >= 60_000 || pending.leaseRenewals >= 2)) {
                renewed.statusText = t('仍在等待目标页面或发送回执；无固定等待时限，可随时暂停。');
                statusChanged = true;
                await recordActivityEvent('busy', t('仍在等待目标页面或发送回执；无固定等待时限，可随时暂停。'),
                  { code: rejectedResult ? 'execution-exception' : missingResult ? 'no-valid-result' : 'lease-waiting',
                    sequence: traceEpoch === diagnosticEpoch ? trace?.sequence : undefined,
                    durationMs: Math.max(0, nowWait - (current.lastRunAt || nowWait)), ...executionDiagnostic() });
                waitingReported = true;
              }
              await setJob(renewed, current.id, statusChanged ? undefined : { skipLocalMirror: true });
              pending.leaseRenewals++;
              return renewed;
            });
            if (settled) return;
            if (job?.revoked) {
              resolveRevokedPermission();
              return;
            }
            const expectedAfterLease = activeExpectedUrl();
            if (!job?.abortUnreachable && job?.enabled && job.phase === 'sending' && job.runId === args.runId
              && job.tabId === tabId
              && (job.url === expectedAfterLease || isSameSessionUrlPromotion(expectedAfterLease, job.url))
              && job.runDeadline > Date.now()) {
              timer = setTimeout(() => { inspectLease().catch(reject); }, job.runDeadline - Date.now());
              return;
            }
          }
          watchdogExpired = true;
          reject(fail(t('页面操作超时，本周期结果未确认。')));
        };
        timer = setTimeout(() => { inspectLease().catch(reject); }, Math.max(1, deadline - Date.now()));
      }),
    ]);
    const result = pending?.confirmedReceipt ? await redundantResult : observedResult;
    if (result?.telemetry) recordAdapterTelemetry(result.telemetry);
    if (result?.diagnosticProgress) pageProgress(pending, result.diagnosticProgress, 'adapter');
    const value = translatePageResult(result);
    if (value?.status === 'cancelled' && pending?.lastCheckDenyReason) {
      deliveryProgress(pending, { reason: pending.lastCheckDenyReason });
      if (pending.delivery) pending.delivery.cancelReason = pending.lastCheckDenyReason;
    }
    deliveryProgress(pending, { resultChannel });
    const manualSubmission = pending?.manualSubmission === true || value?.diagnosticProgress?.observations?.manualPending === true;
    if (!value || !RESULT_STATUSES.has(value.status)
      || (['draft', 'blocked'].includes(value.status) && (value.diagnosticCode === 'composer-changed' || retiredDraftNotice(value.message)))) {
      return { status: 'unknown', message: t('页面未返回可确认的结果。'), diagnosticCode: 'no-valid-result', executionDiagnostic: executionDiagnostic(), manualSubmission,
        dispatched: pending?.dispatched === true || pending?.commitUncertain === true };
    }
    if (args.mode === 'send' && ['blocked', 'draft', 'busy', 'error'].includes(value.status)) {
      const counters = value.diagnosticProgress?.counters;
      const hasManualIntent = manualSubmission || counters?.manualIntents > 0;
      const knownPreSubmitStop = (value.retryable !== true && value.status === 'blocked'
        && ['composer-slow-write', 'chunk-unconfirmed', 'chunk-attachment', 'chunk-mismatch', 'oauth-required', 'captcha-required', 'decision-blocked-safety', 'decision-still-blocked', 'approval-unclickable', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid'].includes(value.diagnosticCode))
        || (value.retryable !== true && value.status === 'busy' && ['approval-required', 'auto-allowed-prompt', 'auto-continued-generation', 'auto-retried-error', 'takeover-needed', 'decision-required', 'decision-policy-acted', 'hold-human-only'].includes(value.diagnosticCode));
      if (hasManualIntent || pending?.confirmedReceipt || pending?.dispatched === true || pending?.commitUncertain === true || counters?.dispatchAttempts !== 0 || counters?.manualIntents !== 0
          || (result !== workerPreAdmissionResult && value.retryable !== true && !knownPreSubmitStop)) {
        return { status: 'unknown', message: t('页面未返回可确认的结果。'), diagnosticCode: 'adapter-result', executionDiagnostic: executionDiagnostic(), manualSubmission: hasManualIntent,
          dispatched: pending?.dispatched === true || pending?.commitUncertain === true || Number.isSafeInteger(counters?.dispatchAttempts) && counters.dispatchAttempts > 0, retryable: false };
      }
    }
    // Return only bounded adapter status fields.
    const diagnosticCode = (value.status === 'ready' && value.diagnosticCode === 'recovery-probe')
      || (value.status === 'draft' && value.diagnosticCode === 'existing-draft')
      || (value.status === 'busy' && ['send-not-ready', 'approval-required', 'auto-allowed-prompt', 'auto-continued-generation', 'auto-retried-error', 'takeover-needed', 'agent-paused', 'agent-busy', 'tab-frozen', 'decision-required', 'decision-policy-acted', 'hold-human-only'].includes(value.diagnosticCode))
      || (value.status === 'blocked' && ['commit-not-dispatched', 'composer-unstable', 'composer-slow-write', 'chunk-unconfirmed', 'chunk-attachment', 'chunk-mismatch', 'composer-unavailable', 'oauth-required', 'captcha-required', 'pre-dispatch-storage', 'decision-blocked-safety', 'decision-still-blocked', 'approval-unclickable', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid'].includes(value.diagnosticCode))
      || (value.status === 'unknown' && ['paste-unconfirmed', 'paste-attachment-unconfirmed', 'receipt-ambiguous', 'receipt-mismatch', 'receipt-timeout', 'document-replaced'].includes(value.diagnosticCode)) ? value.diagnosticCode : null;
    const dispatchAttempts = value.diagnosticProgress?.counters?.dispatchAttempts;
    terminalRetryable = !manualSubmission && value.retryable === true && ['blocked', 'draft', 'busy', 'error'].includes(value.status);
    return { status: value.status, message: String(value.message || '').slice(0, 300), identity: typeof value.identity === 'string' ? value.identity.slice(0, 500) : null, assistantToken: typeof value.assistantToken === 'string' ? value.assistantToken.slice(0, 500) : null, assistantCount: Number(value.assistantCount) || 0, ...(typeof value.takeoverAssistantToken === 'string' ? { takeoverAssistantToken: value.takeoverAssistantToken.slice(0, 500) } : {}), ...(value.takeoverLanguage === 'zh_CN' || value.takeoverLanguage === 'en' ? { takeoverLanguage: value.takeoverLanguage } : {}), ...(typeof value.surface === 'string' ? { surface: value.surface } : {}), ...(typeof value.optionKind === 'string' ? { optionKind: value.optionKind } : {}), ...(Array.isArray(value.evidenceFlags) ? { evidenceFlags: value.evidenceFlags } : {}), ...(PREWRITE_EXCEPTION_KINDS.has(value.exceptionKind) ? { exceptionKind: value.exceptionKind } : {}), ...(DECISION_REQUEST_TYPES.includes(value.requestType) ? { requestType: value.requestType } : {}), ...(DECISION_POLICY_OUTCOMES.includes(value.policyOutcome) ? { policyOutcome: value.policyOutcome } : {}), ...(typeof value.decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(value.decisionFingerprint) ? { decisionFingerprint: value.decisionFingerprint } : {}), ...(Number.isSafeInteger(value.optionCount) && value.optionCount >= 2 && value.optionCount <= 4 ? { optionCount: value.optionCount } : {}), ...(Number.isSafeInteger(value.assistantTextLen) && value.assistantTextLen >= 0 ? { assistantTextLen: value.assistantTextLen } : {}), ...(typeof value.cardDismissed === 'boolean' ? { cardDismissed: value.cardDismissed } : {}), ...(typeof value.agentResumed === 'boolean' ? { agentResumed: value.agentResumed } : {}), ...(typeof value.progressObserved === 'boolean' ? { progressObserved: value.progressObserved } : {}), diagnosticCode, executionDiagnostic: executionDiagnostic(), manualSubmission,
      dispatched: pending?.dispatched === true || pending?.commitUncertain === true || Number.isSafeInteger(dispatchAttempts) && dispatchAttempts > 0,
      retryable: terminalRetryable };
  } catch (error) {
    if (watchdogExpired) return { status: 'unknown', message: t('页面操作超时，本周期结果未确认。'), diagnosticCode: rejectedResult ? 'execution-exception' : missingResult ? 'no-valid-result' : 'execution-timeout', executionDiagnostic: executionDiagnostic(), manualSubmission: pending?.manualSubmission === true,
      dispatched: pending?.dispatched === true || pending?.commitUncertain === true };
    throw error;
  } finally {
    settled = true; clearTimeout(timer); clearTimeout(recoveryTimer);
    if (pending?.trace) {
      clearTimeout(pending.traceTimer);
      if (trace) Object.assign(trace, pending.trace);
      if (args.deferTraceFlush !== true || terminalRetryable) void persistDeliveryTrace(pending.trace, pending.diagnosticEpoch);
    }
    if (resultToken && !pending?.confirmedReceipt && !pending?.retiredForReplacement) pendingPageResults.delete(resultToken);
  }
}
async function receivePageResult(message, sender) {
  const pending = pendingPageResults.get(message.resultToken);
  if (!pending || message.runId !== pending.runId
    || !senderMatchesTarget(sender, pending.tabId, pending.url, pending.documentId)
    || !message.result || !RESULT_STATUSES.has(message.result.status) || (pending.closed && !pending.receiptFailed && !pending.pauseWriting)) return { ok: false };
  const confirmed = ['sent', 'manual-sent'].includes(message.result.status);
  const receiptResult = () => pending.delivery?.ambiguousRecovery
    ? { status: 'unknown', diagnosticCode: 'document-replaced' } : pending.confirmedReceipt ?? message.result;
  if (pending.retiredForReplacement) {
    const progress = message.result.diagnosticProgress;
    if (progress?.observations?.manualPending === true || progress?.counters?.manualIntents > 0) {
      if (!confirmed) return receiveManualSubmission(message, sender);
      pending.manualSubmission = true;
    }
  }
  const duplicate = confirmed && Boolean(pending.receiptReceived);
  if (confirmed) {
    if (pending.confirmedReceipt && pending.confirmedReceipt.status !== message.result.status) return { ok: false };
    pending.confirmedReceipt ??= translatePageResult(message.result);
    pending.receiptReceived = true;
    if (pending.retiredForReplacement && pending.delivery.successorDispatchPossible) pending.delivery.ambiguousRecovery = true;
  }
  const accounting = transact(async () => {
    if (pending.receiptAccounted) return { ok: !duplicate };
    if (duplicate && !pending.receiptFailed) return { ok: false };
    if (confirmed) pending.receiptFailed = false;
    const tasks = await getTasks();
    const resolvedTaskId = resolveTaskIdForRun(tasks, message.runId) || resolveTaskIdForRun(tasks, pending.delivery?.runId);
    const job = resolvedTaskId ? tasks[resolvedTaskId] : null;
    if (pending.partialPauseJob && JSON.stringify(job) === JSON.stringify(pending.partialPauseObserved)) {
      try {
        await setJob(pending.partialPauseJob, pending.partialPauseJob.id);
        pending.receiptAccounted = true;
        pending.partialPauseJob = null;
        pending.partialPauseObserved = null;
        pending.resolve(receiptResult());
        return { ok: true };
      } catch (error) {
        pending.receiptFailed = true;
        try { pending.partialPauseObserved = await getJob(pending.partialPauseJob?.id); } catch { }
        throw error;
      }
    }
    if (pending.partialReceiptJob && job?.id === pending.partialReceiptJob.id && job.runId === pending.partialReceiptJob.runId
      && JSON.stringify(job) === JSON.stringify(pending.partialReceiptJob)) {
      try {
        await setJob(job, job.id);
        if (pending.delivery?.ambiguousRecovery && pending.receiptBaselineJob) {
          if (pending.receiptBaselineJob.fullAutoApproval === true) {
            await holdUnknownLocked(pending.receiptBaselineJob, t('本周期结果未知；未立即重试，将在下一正常周期继续。'),
              { code: 'document-replaced' });
          } else {
            await pauseLocked(pending.receiptBaselineJob, t('提交结果未确认；已暂停，请检查会话后再继续。'),
              'unconfirmed', { code: 'document-replaced' });
          }
        }
        pending.receiptAccounted = true;
        pending.partialReceiptJob = null;
        pending.resolve(receiptResult());
        return { ok: true };
      } catch (error) { pending.receiptFailed = true; throw error; }
    }
    if (!evidenceMatchesJob(pending, job)) return { ok: false };
    let receiptSettlement = null;
    if (confirmed) {
      const value = pending.confirmedReceipt;
      pending.receiptBaselineJob ??= job;
      pending.accountingReceipt = true;
      try {
        if (pending.delivery?.ambiguousRecovery) {
          if (job.fullAutoApproval === true) {
            await holdUnknownLocked(job, t('本周期结果未知；未立即重试，将在下一正常周期继续。'),
              { code: 'document-replaced' });
          } else {
            await pauseLocked(job, t('提交结果未确认；已暂停，请检查会话后再继续。'), 'unconfirmed', { code: 'document-replaced' });
          }
        } else {
          // A page receipt can settle before the lifecycle builds its trace summary.
          if (pending.delivery && pending.trace && pending.diagnosticEpoch === diagnosticEpoch) {
            pending.delivery.traceSummary ??= { sequence: pending.trace.sequence };
          }
          receiptSettlement = await finishRoundLocked(job, {
            status: value.status,
            identity: typeof value.identity === 'string' ? value.identity.slice(0, 500) : null,
            assistantToken: typeof value.assistantToken === 'string' ? value.assistantToken.slice(0, 500) : null,
            assistantCount: Number(value.assistantCount) || 0,
            manualSubmission: pending.manualSubmission === true || value.diagnosticProgress?.observations?.manualPending === true,
          }, pending.delivery);
        }
        pending.receiptAccounted = true;
        if (pending.retiredForReplacement && job.runId !== pending.runId) {
          for (const next of pendingPageResults.values()) {
            if (next.runId === job.runId) next.resolve(pending.delivery.ambiguousRecovery
              ? { status: 'unknown' } : pending.confirmedReceipt);
          }
        }
      } catch (error) {
        pending.receiptFailed = true;
        try {
          const current = await getJob(job.id);
          if (current?.id === job.id && current.runId === job.runId && current.phase === 'idle') pending.partialReceiptJob = current;
        } catch { }
        throw error;
      } finally { pending.accountingReceipt = false; }
    }
    pending.resolve(receiptResult());
    return { ok: true, receiptSettlement };
  });
  return accounting.then(outcome => {
    if (outcome?.receiptSettlement) maybePingObserverAfterSettlement(outcome.receiptSettlement);
    return { ok: Boolean(outcome?.ok) };
  }).catch(error => {
    if (confirmed && !pending.receiptAccounted) {
      pending.receiptFailed = true;
      if (!pending.receiptRetryTimer) {
        const delay = Math.min(5000, 25 * 2 ** Math.min(pending.receiptRetryAttempts || 0, 8));
        pending.receiptRetryAttempts = (pending.receiptRetryAttempts || 0) + 1;
        pending.receiptRetryTimer = setTimeout(() => {
          pending.receiptRetryTimer = null;
          if (pendingPageResults.get(message.resultToken) === pending && !pending.receiptAccounted) {
            void receivePageResult(message, sender).catch(() => undefined);
          }
        }, delay);
      }
    }
    throw error;
  });
}
async function receiveManualSubmission(message, sender) {
  const pending = pendingPageResults.get(message.resultToken);
  if (!pending || pending.runId !== message.runId
    || !senderMatchesTarget(sender, pending.tabId, pending.url, pending.documentId)
    || (pending.closed && !pending.pauseWriting)) return { ok: false };
  pending.manualSubmission = true;
  if (pending.retiredForReplacement && pending.delivery.successorDispatchPossible) pending.delivery.ambiguousRecovery = true;
  pending.stage = 'receipt';
  deliveryProgress(pending, { reason: 'manual-submission', observations: { manualPending: true } });
  return transact(async () => {
    if (pending.manualPauseAccounted) return { ok: true };
    const tasks = await getTasks();
    const tid = resolveTaskIdForRun(tasks, message.runId) || resolveTaskIdForRun(tasks, pending.delivery?.runId);
    const job = tid ? tasks[tid] : null;
    if (!evidenceMatchesJob(pending, job)) return { ok: false };
    await setJob({ ...job, manualSubmissionPending: true }, job.id);
    if (pending.retiredForReplacement && job.runId !== pending.runId) {
      for (const next of pendingPageResults.values()) {
        if (next.runId === job.runId) next.resolve({ status: 'unknown', diagnosticProgress: { observations: { manualPending: true } } });
      }
    }
    return { ok: true };
  });
}
async function probe(tab, config, targetIdentity = null, autoAllow = false, autoAuthorizeTakeover = false, detectTakeover = false, approvalDocumentId = undefined, allowDecisionPolicy = false) {
  assertSupportedTab(tab);
  if (!(await hasOptionalSitePermissionForUrl(tab.url))) {
    return { status: 'blocked', pauseJob: true, revokedPermission: true, message: t('该站点的可选页面权限已被撤销；任务已暂停，请重新授权后再继续。'), diagnosticCode: 'composer-unavailable' };
  }
  if (tab.discarded || tab.frozen) return { status: 'busy', message: t('目标标签页已休眠或冻结，等待页面恢复。') };
  const hasClaim = typeof config.runId === 'string' && Number.isFinite(config.runDeadline);
  const fullAuto = hasClaim && config.fullAutoApproval === true;
  const allow = hasClaim && ((autoAllow === true && config.autoAllow === true) || fullAuto);
  const allowPromptFallback = allow && (config.autoAllowPromptFallback === true || fullAuto);
  const takeover = hasClaim && ((autoAuthorizeTakeover === true && config.autoAuthorizeTakeover === true) || fullAuto);
  const policy = readDecisionPolicy(config.decisionPolicy);
  const decisionAllowed = hasClaim && ((allowDecisionPolicy === true && policy.enabled === true) || fullAuto);
  const effectivePolicy = fullAuto && !policy.enabled
    ? { ...policy, enabled: true, allowLocalFallback: true, allowContinueInvestigation: true, allowContinueDev: true, releasePolicy: 'allow-after-verified' }
    : (decisionAllowed ? policy : { ...policy, enabled: false });
  return executePage({ mode: 'check', expectedUrl: normalizeUrl(tab.url), prompt: '', runId: hasClaim ? config.runId : null, runDeadline: config.runDeadline, requireApprovalRun: allow || takeover || decisionAllowed, approvalDocumentId, stopMarkers: config.stopMarkers ?? [], waitForIdle: config.waitForIdle ?? false, autoAllow: allow, autoAllowPromptFallback: allowPromptFallback, autoAuthorizeTakeover: takeover, fullAutoApproval: fullAuto, autoContinueGeneration: hasClaim && (config.autoContinueGeneration === true || fullAuto), detectTakeover: hasClaim && (detectTakeover === true || fullAuto), lastTakeoverToken: config.lastTakeoverToken ?? null, decisionPolicy: effectivePolicy, sendMethod: config.sendMethod ?? 'auto', targetIdentity }, tab.id);
}
async function currentTab(tabId, expectedUrl) {
  const pinned = expectedUrl !== undefined;
  const invalidTarget = () => fail(t('目标标签页已关闭或切换，请重新选择目标对话。'));
  if (pinned && (!Number.isInteger(tabId) || !validateTarget(expectedUrl))) throw invalidTarget();
  let tab;
  if (Number.isInteger(tabId)) {
    try { tab = await chrome.tabs.get(tabId); } catch { throw invalidTarget(); }
  } else {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs.length === 1) [tab] = tabs;
  }
  assertSupportedTab(tab);
  if (!(await hasOptionalSitePermissionForUrl(tab.url))) throw fail(t('请先授予 Gemini 或 Claude 的页面访问权限，再绑定或检查会话。'));
  const url = normalizeUrl(tab.url);
  if ((pinned && url !== normalizeUrl(expectedUrl)) ||
      (tab.pendingUrl && url !== normalizeUrl(tab.pendingUrl))) throw invalidTarget();
  return tab;
}
async function availableTargets() {
  try {
    const tabs = await queryGrantedTargetTabs();
    const valid = tabs.filter(tab => validateTarget(tab.url));
    const allowed = [];
    for (const tab of valid) {
      if (await hasOptionalSitePermissionForUrl(tab.url)) allowed.push({ id: tab.id, title: formatTargetTitle(tab.url, tab.title), url: tab.url });
    }
    return allowed;
  }
  catch { return []; }
}
async function checkPage(tabId, expectedUrl) {
  const config = await getConfig();
  const tab = await currentTab(tabId, expectedUrl);
  return { ok: true, result: await probe(tab, config) };
}
async function timingDiagnostics(taskId = null) {
  const job = await transact(() => getJob(taskId));
  if (!job || job.enabled) throw fail(t('请先暂停已绑定的任务，再运行不发送诊断。'));
  let tab;
  if (Number.isInteger(job.tabId)) {
    try { tab = await chrome.tabs.get(job.tabId); } catch { /* Resolve the saved URL below. */ }
  }
  if (!tab || normalizeUrl(tab.url) !== job.url) {
    const matches = (await queryGrantedTargetTabs())
      .filter(item => normalizeUrl(item.url) === job.url);
    if (matches.length !== 1) throw fail(t('请只打开一个原绑定页面副本，再运行诊断。'));
    [tab] = matches;
  }
  assertSupportedTab(tab, job.url);
  if (!(await hasOptionalSitePermissionForUrl(tab.url))) throw fail(t('请先授予 Gemini 或 Claude 的页面访问权限，再绑定或检查会话。'));
  const observations = [];
  for (const kind of ['authorization', 'page-timers']) {
    let timer;
    let watchdogExpired = false;
    try {
      const frames = await Promise.race([
        instrumentedExecuteScript({ target: { tabId: tab.id }, world: 'ISOLATED', args: [kind],
          func: async kind => {
            const started = Date.now();
            if (kind === 'authorization') {
              const reply = await chrome.runtime.sendMessage({ type: 'CHECK_RUN', runId: 'readonly-timing-probe' });
              return { elapsedMs: Date.now() - started, ok: reply?.ok === true, allowed: reply?.allowed === true };
            }
            await new Promise(resolve => setTimeout(resolve, 60));
            const firstMs = Date.now() - started;
            await new Promise(resolve => setTimeout(resolve, 180));
            return { firstMs, elapsedMs: Date.now() - started, hidden: document.visibilityState === 'hidden' };
          } }),
        new Promise((_, reject) => { timer = setTimeout(() => {
          watchdogExpired = true;
          reject(new Error('diagnostic-timeout'));
        }, 4000); }),
      ]);
      const value = frames?.find(frame => frame.frameId === 0)?.result;
      if (!value || !Number.isFinite(value.elapsedMs) || value.elapsedMs < 0) {
        observations.push({ kind, status: 'invalid-result' });
      } else if (kind === 'authorization') {
        observations.push({ kind, status: 'result', elapsedMs: Math.min(120000, Math.round(value.elapsedMs)),
          ok: value.ok === true, allowed: value.allowed === true });
      } else if (Number.isFinite(value.firstMs) && value.firstMs >= 0) {
        observations.push({ kind, status: 'result', firstMs: Math.min(120000, Math.round(value.firstMs)),
          elapsedMs: Math.min(120000, Math.round(value.elapsedMs)), hidden: value.hidden === true });
      } else observations.push({ kind, status: 'invalid-result' });
    } catch {
      observations.push({ kind, status: watchdogExpired ? 'watchdog-expired' : 'api-rejected' });
    } finally { clearTimeout(timer); }
  }
  await transact(async () => {
    for (const item of observations) {
      await recordActivityEvent('timing-diagnostics', t('只读发送计时诊断已完成。'), {
        code: 'timing-probe', kind: item.kind, status: item.status,
        durationMs: item.elapsedMs, firstMs: item.firstMs,
        hidden: item.hidden, ok: item.ok, allowed: item.allowed,
      });
    }
  });
  return { ok: true, observations };
}
function validatedConfig(input) {
  try { return readConfig(input); } catch (error) { throw fail(error.message); }
}
async function assertSubmissionReleased(job, { parallel = false } = {}) {
  const now = Date.now();
  if (parallel) {
    const [sessionMapRaw, localMapRaw] = await Promise.all([
      chrome.storage.session.get(SUBMISSION_FENCE_BY_TASK_KEY),
      chrome.storage.local.get(SUBMISSION_FENCE_BY_TASK_KEY),
    ]);
    const tid = job?.id || null;
    const sFence = tid && isPlainObj(sessionMapRaw?.[SUBMISSION_FENCE_BY_TASK_KEY]) ? sessionMapRaw[SUBMISSION_FENCE_BY_TASK_KEY][tid] : null;
    const lFence = tid && isPlainObj(localMapRaw?.[SUBMISSION_FENCE_BY_TASK_KEY]) ? localMapRaw[SUBMISSION_FENCE_BY_TASK_KEY][tid] : null;
    if ([sFence, lFence, job?.submissionFenceUntil].some(value => Number.isFinite(value) && now < value)) {
      throw fail(t('页面提交停止尚未确认；等待当前提交许可到期后再继续。'));
    }
    return;
  }
  const storedFence = (await chrome.storage.session.get('submissionFenceUntil')).submissionFenceUntil;
  const durableFence = (await chrome.storage.local.get('submissionFenceUntil')).submissionFenceUntil;
  const [sessionMapRaw, localMapRaw] = await Promise.all([
    chrome.storage.session.get(SUBMISSION_FENCE_BY_TASK_KEY).catch(() => ({})),
    chrome.storage.local.get(SUBMISSION_FENCE_BY_TASK_KEY).catch(() => ({})),
  ]);
  const extraFences = [
    ...(isPlainObj(sessionMapRaw?.[SUBMISSION_FENCE_BY_TASK_KEY]) ? Object.values(sessionMapRaw[SUBMISSION_FENCE_BY_TASK_KEY]) : []),
    ...(isPlainObj(localMapRaw?.[SUBMISSION_FENCE_BY_TASK_KEY]) ? Object.values(localMapRaw[SUBMISSION_FENCE_BY_TASK_KEY]) : []),
  ];
  if ([storedFence, durableFence, job?.submissionFenceUntil, ...extraFences].some(value => Number.isFinite(value) && now < value)) {
    throw fail(t('页面提交停止尚未确认；等待当前提交许可到期后再继续。'));
  }
}
async function start(configInput, version, tabId, expectedUrl, options = {}) {
  const parallel = options?.parallel === true;
  const checkStartIntent = () => {
    if (parallel) {
      if (version === -1 || version !== globalEpoch || pendingStopIntents > 0 || failedStopVersion === globalEpoch) {
        throw fail(t('此操作已被较新的开始或暂停操作取消。'));
      }
    } else {
      assertIntent(version);
    }
  };
  const config = validatedConfig(configInput || await getConfig());
  checkStartIntent();
  const initialTasks = await getTasks();
  if (!parallel) {
    await assertSubmissionReleased(await getJob());
  }
  const tab = await currentTab(tabId, expectedUrl);
  const url = normalizeUrl(tab.url);
  if (parallel) {
    const existingTabTaskId = findTaskIdForTab(initialTasks, tab.id);
    if (existingTabTaskId) await assertSubmissionReleased(initialTasks[existingTabTaskId], { parallel: true });
  }
  checkStartIntent();
  const result = await probe(tab, config);
  if (!['ready', 'busy', 'draft'].includes(result.status)) throw fail(result.message || t('页面暂时无法启用自动发送。'));
  if (siteKindFromUrl(tab.url) === 'dot' && !result.identity) throw fail(t('请先打开 dot 页面并等待会话历史加载，再绑定任务。'));
  let immediateApprovalHandoff = false;
  const response = await transact(async () => {
    checkStartIntent();
    const { tasks: existingTasks } = await getTasksState();
    const old = parallel ? (existingTasks[findTaskIdForTab(existingTasks, tab.id)] || null) : await getJob();
    await assertSubmissionReleased(old, { parallel });
    let latestTab = await currentTab(tab.id, url);
    checkStartIntent();
    const replaceTargets = parallel ? (old ? [old] : []) : Object.values(existingTasks);
    const hasOtherRunningTask = Object.values(existingTasks).some(item => item?.enabled && (!old || item.id !== old.id));
    for (const prev of replaceTargets) {
      if (prev?.enabled) {
        if (parallel) bumpTaskVersion(prev.id);
        await assertSubmissionReleased(await pauseLocked(prev, t('正在绑定新的目标，原任务已替换。'), 'replaced',
          jobLogContext(prev, null, { code: 'target-replaced', trigger: 'user' })), { parallel });
      }
    }
    if (replaceTargets.some(prev => prev?.enabled)) {
      latestTab = await currentTab(tab.id, url);
      checkStartIntent();
    }
    const now = Date.now();
    touchTabActivity(latestTab.id, now);
    const initialDesiredProtect = shouldProtectTabNow({
      enabled: true, preventDiscard: config.preventDiscard, phase: 'idle', createdAt: now, lastRunAt: null, tabId: latestTab.id,
    }, cachedMemoryPolicy, now);
    const protection = await protectFromDiscard(latestTab, initialDesiredProtect.preventDiscard);
    const awaitingApproval = result.diagnosticCode === 'approval-required';
    const awaitingDecision = result.diagnosticCode === 'decision-required'
      && !(config.startImmediately && config.decisionPolicy?.enabled === true && result.policyOutcome === 'blocked-policy-disabled');
    const autoHandleEnabled = config.autoAllow === true || config.fullAutoApproval === true;
    const isHandbackOption = ['give-control-back', 'return-control'].includes(result.optionKind);
    const handbackBlocked = isHandbackOption && config.autoAuthorizeTakeover !== true && config.fullAutoApproval !== true;
    const deferredHandback = awaitingApproval && isHandbackOption && !config.startImmediately;
    immediateApprovalHandoff = Boolean(
      config.startImmediately && awaitingApproval && autoHandleEnabled && !deferredHandback && !handbackBlocked
    );
    const nextAt = immediateApprovalHandoff
      ? now
      : now + ((awaitingApproval || awaitingDecision) && !deferredHandback ? RETRY_MS : config.startImmediately ? 0 : config.intervalMinutes * 60_000);
    const needsAttention = immediateApprovalHandoff ? false : (awaitingApproval || awaitingDecision);
    const statusText = immediateApprovalHandoff
      ? t('已开始，正在立即检查并处理待确认提示。')
      : awaitingApproval
        ? (deferredHandback ? t('目标页面请求权限确认；请在页面中决定。') : t('目标页面请求权限确认；请在页面中决定。一分钟后再检查。'))
        : awaitingDecision
          ? (result.message || t('目标页面等待人工决策；请在页面中选择后继续。'))
          : config.startImmediately
            ? t('已开始，即将进行首次后台检查。')
            : t`持续运行中；约 ${config.intervalMinutes} 分钟后首次检查。`;
    const initialAgentStatus = awaitingApproval
      ? makeAgentStatus({ state: 'waiting-approval', requestType: 'tool-approval', policyOutcome: 'none' }, null, now)
      : awaitingDecision
        ? makeAgentStatus({
            state: 'waiting-decision',
            requestType: result.requestType,
            policyOutcome: result.policyOutcome,
            decisionFingerprint: result.decisionFingerprint || null,
          }, null, now)
        : result.diagnosticCode === 'takeover-needed'
          ? makeAgentStatus({ state: 'waiting-takeover', requestType: 'takeover-handover', policyOutcome: 'none' }, null, now)
          : result.diagnosticCode === 'hold-human-only'
            ? makeAgentStatus({ state: 'waiting-human', requestType: DECISION_REQUEST_TYPES.includes(result.requestType) ? result.requestType : 'ambiguous-decision', policyOutcome: 'blocked-safety-guard', decisionFingerprint: result.decisionFingerprint || null }, null, now)
            : makeAgentStatus({ state: result.status === 'busy' ? 'working' : 'idle', requestType: 'none', policyOutcome: 'none' }, null, now);
    const job = { ...config, id: token(), runId: token(), createdAt: now, enabled: true, tabId: latestTab.id, url: normalizeUrl(latestTab.url), title: formatTargetTitle(latestTab.url, latestTab.title), targetIdentity: result.identity, sentCount: 0, unknownCount: 0, consecutiveErrorCount: 0, queueIndex: 0, unknownRecoveryVersion: UNKNOWN_RECOVERY_VERSION, nextAt, lastRunAt: null, runDeadline: null, phase: 'idle', awaitingReply: false, assistantToken: null, assistantCount: 0, pendingRecovery: undefined, lastRecoveredDecision: undefined, agentStatus: initialAgentStatus, needsAttention, statusText, ...protection };
    const latestTasksAfterPause = await getTasks();
    const upserted = upsertParallelTask(latestTasksAfterPause, job, { replaceAll: !parallel, maxTasks: MAX_PARALLEL_TASKS });
    if (!upserted.ok) {
      await restoreDiscard(job);
      throw fail(upserted.errorCode === 'MAX_PARALLEL_TASKS'
        ? t('最多同时管理 8 个并行任务；请先移除不再使用的任务。')
        : t('无效请求。'));
    }
    try {
      checkStartIntent();
      job.systemAwake = await syncPower(upserted.tasks);
      checkStartIntent();
      if (!parallel || !hasOtherRunningTask) {
        await chrome.storage.local.set({ config });
      }
      await currentTab(tab.id, url);
      checkStartIntent();
    } catch (error) {
      await restoreDiscard(job);
      if (job.systemAwake) await syncPower();
      throw error;
    }
    try {
      await persistActivation(job, { replaceAll: !parallel, replacedTaskIds: upserted.replacedTaskIds, makeActive: true });
    } catch {
      const message = t('无法保存任务；未启动自动发送。');
      // A rejected local recovery write can leave the session snapshot enabled.
      const observed = await getJob(job.id).catch(() => job);
      if (observed?.id === job.id) {
        try { await pauseLocked(job, message, 'scheduler-error',
          jobLogContext(job, null, { code: 'activation-interrupted', trigger: 'user' })); }
        catch {
          addRevokedRun(job.runId);
          await syncAlarm().catch(() => undefined);
          await syncPower();
          await restoreDiscard(job);
          throw fail(t('任务启动失败，且无法确认已保存暂停状态；请先检查扩展存储。'));
        }
      } else {
        await restoreDiscard(job);
        if (job.systemAwake) await syncPower();
      }
      throw fail(message);
    }
    try { await syncAlarm(upserted.tasks); } catch {
      await pauseLocked(job, t('后台计时器不可用，未启动任务。'), 'scheduler-error',
        jobLogContext(job, null, { code: 'alarm-unavailable', trigger: 'user' }));
      throw fail(t('无法创建后台计时器。'));
    }
    await recordActivityEvent('started', t`开始任务，间隔 ${config.intervalMinutes} 分钟，${config.maxSends ? t`上限 ${config.maxSends} 次` : t('不限次数')}。`,
      jobLogContext(job, null, { code: 'task-started', trigger: 'user' }));
    unboundTabRetries.delete(job.id);
    chunkFailureStreaks.delete(job.id);
    if (awaitingApproval && !immediateApprovalHandoff) {
      const filteredPreflight = Array.isArray(result.evidenceFlags)
        ? (autoHandleEnabled ? result.evidenceFlags.filter(flag => flag !== 'auto-allow-off') : result.evidenceFlags)
        : undefined;
      const preflightEvidence = filteredPreflight?.length === 1 && filteredPreflight[0] === 'approval-card'
        ? ['approval-card', 'approval-wait-unspecified']
        : filteredPreflight;
      await recordActivityEvent('busy', t('目标页面请求权限确认；请在页面中决定。'),
        jobLogContext(job, null, {
          code: 'approval-required', trigger: 'user',
          ...(Number.isSafeInteger(result.optionCount) ? { optionCount: result.optionCount } : {}),
          ...(typeof result.surface === 'string' ? { surface: result.surface } : {}),
          ...(typeof result.optionKind === 'string' ? { optionKind: result.optionKind } : {}),
          ...(preflightEvidence?.length ? { evidence: preflightEvidence } : {}),
        }));
    }
    if (awaitingDecision) await recordActivityEvent('decision-detected', result.message || t('目标页面等待人工决策；请在页面中选择后继续。'),
      jobLogContext(job, null, {
        code: 'decision-required', trigger: 'user',
        ...(typeof result.surface === 'string' ? { surface: result.surface } : {}),
        ...(DECISION_REQUEST_TYPES.includes(result.requestType) ? { requestType: result.requestType } : {}),
        ...(DECISION_POLICY_OUTCOMES.includes(result.policyOutcome) ? { policyOutcome: result.policyOutcome } : {}),
        ...(typeof result.decisionFingerprint === 'string' ? { decisionFingerprint: result.decisionFingerprint } : {}),
        ...(Number.isSafeInteger(result.optionCount) ? { optionCount: result.optionCount } : {}),
        ...(Array.isArray(result.evidenceFlags) ? { evidence: result.evidenceFlags } : {}),
      }));
    if (Number.isInteger(job.tabId)) {
      touchTabActivity(job.tabId, now);
      pingDialogObserver(job.tabId, true, job.url);
      syncTabKeepWarm(job.tabId, shouldProtectTabNow(job, cachedMemoryPolicy, now).keepWarm);
    }
    await updateBadge(upserted.tasks);
    return { ok: true, job };
  });
  if (config.startImmediately && (immediateApprovalHandoff || (result.diagnosticCode !== 'approval-required' && !response.job.needsAttention))) {
    return dispatchInteractiveRun(response.job.id, true, captureTaskIntent(response.job.id), response.job.url);
  }
  return response;
}
async function resumeTaskLocked(current, cap, { parallel = false } = {}) {
  if (!isTaskIntentCurrent(current?.id, cap)) throw fail(t('此操作已被较新的开始或暂停操作取消。'));
  if (!current) throw fail(t('请先绑定 dot 或会话。'));
  if (revokedRuns.has(current.runId)) {
    await pauseLocked(current, t('发送准备未完成；已暂停，请检查后再继续。'), 'paused',
      jobLogContext(current, null, { code: 'pause-unconfirmed', trigger: 'user' }));
    throw fail(t('发送准备未完成；已暂停，请检查后再继续。'));
  }
  await assertSubmissionReleased(current, { parallel });
  if (!(await hasOptionalSitePermissionForUrl(current.url))) {
    if (current.enabled) await pauseLocked(current, t('该站点的可选页面权限已被撤销；任务已暂停，请重新授权后再继续。'), 'paused',
      jobLogContext(current, null, { code: 'composer-unavailable', trigger: 'user' }));
    throw fail(t('请先授予 Gemini 或 Claude 的页面访问权限，再绑定或检查会话。'));
  }
  try { validatedConfig(current); }
  catch (error) {
    if (current.enabled) await pauseLocked(current, error.safeMessage, 'blocked',
      jobLogContext(current, null, { code: 'composer-unavailable', trigger: 'user' }));
    throw error;
  }
  if (current.maxSends > 0 && current.sentCount + (current.manualSentCount || 0) >= current.maxSends) throw fail(t('已达到所设上限；请开始新任务。'));
  if (current.mode === 'queue-once' && current.queueIndex >= current.queue.length) throw fail(t('队列已完成；请开始新任务。'));
  if (current.enabled) {
    // Repair the heartbeat without invalidating an in-flight page operation.
    try { await syncAlarm(current); await setJob(current, current.id); }
    catch {
      await pauseLocked(current, t('后台计时器不可用，未启动任务。'), 'scheduler-error',
        jobLogContext(current, null, { code: 'alarm-unavailable', trigger: 'user' }));
      throw fail(t('无法创建后台计时器。'));
    }
    if (Number.isInteger(current.tabId)) {
      touchTabActivity(current.tabId);
      syncTabKeepWarm(current.tabId, shouldProtectTabNow(current, cachedMemoryPolicy).keepWarm);
    }
    return { ok: true, job: current };
  }
  for (const key of exceptionDedupMap.keys()) {
    if (key.startsWith(`${current.id}:`)) exceptionDedupMap.delete(key);
  }
  unboundTabRetries.delete(current.id);
  chunkFailureStreaks.delete(current.id);
  const resumeNow = Date.now();
  if (Number.isInteger(current.tabId)) touchTabActivity(current.tabId, resumeNow);
  const resumeDesiredProtect = shouldProtectTabNow({ ...current, enabled: true, phase: 'idle', lastRunAt: resumeNow }, cachedMemoryPolicy, resumeNow);
  let protection = {};
  let resumedUrl = current.url;
  try {
    const tab = await chrome.tabs.get(current.tabId);
    const liveUrl = normalizeUrl(tab.url);
    if (liveUrl === current.url || isSameSessionUrlPromotion(current.url, liveUrl)) {
      if (liveUrl !== current.url) {
        resumedUrl = liveUrl;
        const prevVerified = verifiedTopDocuments.get(current.tabId);
        if (prevVerified && (prevVerified.url === current.url || isSameSessionUrlPromotion(prevVerified.url, liveUrl))) {
          verifiedTopDocuments.set(current.tabId, { url: liveUrl, documentId: prevVerified.documentId });
          persistVerifiedTopDocuments();
        }
      }
      protection = await protectFromDiscard(tab, resumeDesiredProtect.preventDiscard);
      if (current.autoDiscardableChanged && protection.originalAutoDiscardable === false) {
        protection.originalAutoDiscardable = current.originalAutoDiscardable;
        protection.autoDiscardableChanged = true;
      }
    }
  } catch { /* Wait for original page. */ }
  const job = { ...current, ...protection, url: resumedUrl, enabled: true, runId: token(), runDeadline: null, phase: 'idle', pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, pendingRecovery: undefined, lastRecoveredDecision: undefined, lastHeldHumanKey: undefined, agentStatus: makeAgentStatus({ state: 'idle', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, resumeNow), manualSubmissionPending: false, consecutiveTakeoverReplies: 0, consecutiveErrorCount: 0, nextAt: resumeNow + current.intervalMinutes * 60_000, needsAttention: false, statusText: t`已继续原任务；约 ${current.intervalMinutes} 分钟后检查。` };
  job.systemAwake = await syncPower(job);
  try { await persistActivation(job, { makeActive: !parallel }); await syncAlarm(job); }
  catch {
    await pauseLocked(job, t('后台计时器不可用，未启动任务。'), 'scheduler-error',
      jobLogContext(job, null, { code: 'alarm-unavailable', trigger: 'user' }));
    throw fail(t('无法创建后台计时器。'));
  }
  await recordActivityEvent('resumed', t('已使用原提示词与原设置继续任务。'),
    jobLogContext(job, null, { code: 'task-resumed', trigger: 'user' }));
  if (Number.isInteger(job.tabId)) {
    pingDialogObserver(job.tabId, true, job.url);
    syncTabKeepWarm(job.tabId, shouldProtectTabNow(job, cachedMemoryPolicy, resumeNow).keepWarm);
  }
  await updateBadge(job);
  return { ok: true, job };
}
async function resume(version, taskId = null, options = {}) {
  return transact(async () => {
    const parallel = options?.parallel === true;
    const current = await getJob(taskId);
    const cap = parallel && version && typeof version === 'object' ? version : version;
    return resumeTaskLocked(current, cap, { parallel });
  });
}
async function checkRun(runId, sender, renew = true) {
  return transact(async () => {
    const tasks = await getTasks();
    const resolvedTaskId = resolveTaskIdForRun(tasks, runId);
    const job = resolvedTaskId ? tasks[resolvedTaskId] : null;
    const now = Date.now();
    const pending = [...pendingPageResults.values()].find(item => item.runId === runId);
    if (pending?.retiredForReplacement === true || sender.id !== chrome.runtime.id) {
      return { ok: true, allowed: false };
    }
    const hasSitePerm = !OPTIONAL_SITE_ORIGIN_MAP[siteKindFromUrl(job?.url)] || await hasOptionalSitePermissionForUrl(job.url);
    const allowed = Boolean(!revokedRuns.has(runId) && pendingRunAllowed(pending)
      && hasSitePerm
      && job?.enabled && job.phase === 'sending' && job.runId === runId
      && (now < job.runDeadline || (pending && !pending.approvalProbe))
      && senderMatchesTarget(sender, job.tabId, job.url, pending?.documentId));
    if (!allowed) {
      runPermitCache.delete(runId);
      if (pending) {
        const cancelReason = revokedRuns.has(runId) ? 'cancelled'
          : (!pendingRunAllowed(pending) || !job?.enabled || job.phase !== 'sending' || job.runId !== runId) ? 'invalid-phase'
          : (sender.id === chrome.runtime.id && sender.tab?.id === job.tabId && !senderMatchesTarget(sender, job.tabId, job.url, pending?.documentId)) ? 'page-mismatch'
          : (sender.tab?.id !== job.tabId) ? 'target-mismatch'
          : 'cancelled';
        pending.lastCheckDenyReason ??= cancelReason;
      }
      return { ok: true, allowed: false };
    }
    if (pending && sender.documentId) pending.documentId ??= sender.documentId;
    deliveryCounter(pending, 'authorizationChecks');
    if (pending?.approvalProbe) {
      runPermitCache.delete(runId);
      pending.approvalGrantDeadline = Math.min(job.runDeadline, now + 2000);
      return { ok: true, allowed: true, runDeadline: pending.approvalGrantDeadline };
    }
    if ((renew || (pending && now >= job.runDeadline)) && job.runDeadline - now <= EXECUTION_MS / 2) {
      job.runDeadline = now + EXECUTION_MS;
      await setJob(job, job.id, { skipLocalMirror: true });
      if (pending) pending.leaseRenewals++;
      deliveryCounter(pending, 'leaseRenewals');
    }
    const stillAllowed = pendingRunAllowed(pending);
    if (stillAllowed && job.runDeadline - Date.now() > EXECUTION_MS / 2) {
      setBoundedMap(runPermitCache, runId, {
        epoch: taskStateEpoch,
        taskId: job.id,
        tabId: job.tabId,
        url: job.url,
        documentId: pending?.documentId || sender.documentId || null,
        runDeadline: job.runDeadline,
        allowed: true,
      }, RUN_PERMIT_CACHE_CAP);
    } else {
      runPermitCache.delete(runId);
    }
    return { ok: true, allowed: stillAllowed, runDeadline: job.runDeadline };
  });
}
async function tryRunPermitCacheHit(runId, sender) {
  const entry = runPermitCache.get(runId);
  if (!entry || entry.allowed !== true || entry.epoch !== taskStateEpoch) return null;
  if (revokedRuns.has(runId)) {
    runPermitCache.delete(runId);
    return null;
  }
  const pending = [...pendingPageResults.values()].find(item => item.runId === runId);
  if (!pending || pending.retiredForReplacement === true || !pendingRunAllowed(pending) || pending.approvalProbe) return null;
  if (!senderMatchesTarget(sender, entry.tabId, entry.url, entry.documentId || undefined)) return null;
  // Strict documentId check: miss if entry lacks documentId while sender has one, or mismatch.
  if ((!entry.documentId && sender.documentId) || (entry.documentId && entry.documentId !== sender.documentId)) return null;
  if (entry.runDeadline - Date.now() <= EXECUTION_MS / 2) return null;
  if (OPTIONAL_SITE_ORIGIN_MAP[siteKindFromUrl(entry.url)]) {
    if (!(await hasOptionalSitePermissionForUrl(entry.url))) {
      runPermitCache.delete(runId);
      return null;
    }
    if (entry.epoch !== taskStateEpoch || revokedRuns.has(runId) || !pendingRunAllowed(pending)
        || pending?.retiredForReplacement === true || entry.runDeadline - Date.now() <= EXECUTION_MS / 2) {
      return null;
    }
  }
  deliveryCounter(pending, 'authorizationChecks');
  return { ok: true, allowed: true, runDeadline: entry.runDeadline };
}
function waitForRunSignal(runId, delayMs) {
  // Never retain the state queue while sleeping: Pause and replacement win.
  return new Promise(resolve => {
    let waiters = runWaiters.get(runId);
    if (!waiters) { waiters = new Set(); runWaiters.set(runId, waiters); }
    let timer;
    const finish = () => {
      clearTimeout(timer); waiters.delete(finish);
      if (!waiters.size && runWaiters.get(runId) === waiters) runWaiters.delete(runId);
      resolve();
    };
    waiters.add(finish);
    timer = setTimeout(finish, delayMs);
  });
}
async function waitRun(message, sender) {
  if (!sender || sender.id !== chrome.runtime.id) return { ok: false, allowed: false };
  if (![30, 50, 60, 120, 150, 180, 1_000, 10_000].includes(message.delayMs)) return { ok: false, allowed: false };
  const renew = message.renew !== false;
  const meta = ensureTelemetryMetaBuckets();
  const beforeHit = await tryRunPermitCacheHit(message.runId, sender);
  if (beforeHit) meta.contention.runPermitHits = (meta.contention.runPermitHits || 0) + 1;
  else meta.contention.runPermitMisses = (meta.contention.runPermitMisses || 0) + 1;
  const before = beforeHit ?? (await checkRun(message.runId, sender, renew));
  if (!before.allowed) return before;
  await waitForRunSignal(message.runId, message.delayMs);
  const afterHit = await tryRunPermitCacheHit(message.runId, sender);
  if (afterHit) meta.contention.runPermitHits = (meta.contention.runPermitHits || 0) + 1;
  else meta.contention.runPermitMisses = (meta.contention.runPermitMisses || 0) + 1;
  return afterHit ?? (await checkRun(message.runId, sender, renew));
}
async function commitRun(message, sender) {
  if (typeof message.receiptBoundaryToken !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(message.receiptBoundaryToken)) {
    return { ok: false, dispatched: false, code: 'not-dispatched', reason: 'commit-unavailable' };
  }
  if (!(await checkRun(message.runId, sender)).allowed) return { ok: false, code: 'cancelled' };
  const permit = await transact(async () => {
    const tasks = await getTasks();
    const resolvedTaskId = resolveTaskIdForRun(tasks, message.runId);
    const job = resolvedTaskId ? tasks[resolvedTaskId] : null;
    const pending = [...pendingPageResults.values()].find(item => item.runId === message.runId);
    if (!pendingRunAllowed(pending) || !job?.enabled || job.phase !== 'sending' || job.runKind === 'reply-check'
      || job.runId !== message.runId || Date.now() >= job.runDeadline
      || !senderMatchesTarget(sender, job.tabId, job.url, pending?.documentId)) return null;
    if (job.editorCommitRunId === job.runId) return { duplicate: true };
    const cap = captureTaskIntent(job.id);
    // Persist before crossing worlds. An uncertain invocation is never replayed.
    await setJob({ ...job, editorCommitRunId: job.runId }, job.id);
    const commitArgs = {
      expectedUrl: job.url, targetIdentity: job.targetIdentity,
      prompt: currentPrompt(job), sendMethod: job.sendMethod ?? 'auto', deadline: job.runDeadline,
      persistentDelivery: true,
      receiptBoundaryToken: message.receiptBoundaryToken,
    };
    if (job.runKind === 'takeover-reply') commitArgs.prompt = takeoverReplyTextForJob(job);
    return { taskId: job.id, tabId: job.tabId, documentId: sender.documentId, cap, args: commitArgs };
  });
  if (!permit) return { ok: false, code: 'cancelled' };
  if (permit.duplicate) return { ok: false, code: 'unknown' };
  if (!isTaskIntentCurrent(permit.taskId, permit.cap)) return { ok: false, code: 'cancelled' };
  const criticalLeasePromise = hostPressureUntil > Date.now()
    ? requestBridgeResourceLease({ kind: 'critical', reason: 'commit-run', ttlMs: 25_000, timeoutMs: 400 }).catch(() => null)
    : null;
  try {
    const allowed = async () => {
      const checked = await checkRun(message.runId, sender);
      if (checked.allowed) permit.args.deadline = checked.runDeadline;
      return checked.allowed && isTaskIntentCurrent(permit.taskId, permit.cap);
    };
    const pending = [...pendingPageResults.values()].find(item => item.runId === message.runId);
    const currentExpectedUrl = () => pending?.url || permit.args.expectedUrl;
    let requireButton = false;
    let absentSendObserved = false;
    let grantRequest = null;
    let grantReadback = null;
    const grantAccepted = async pending => {
      const deadline = permit.args.deadline;
      if (!grantRequest || grantRequest.deadline !== deadline) {
        const request = { deadline, reply: null, settled: false };
        deliveryCounter(pending, 'grantRequests');
        grantRequest = request;
        try {
          Promise.resolve(chrome.tabs.sendMessage(pending.tabId,
            { type: 'GRANT_RUN', runId: pending.runId, resultToken: pending.resultToken, runDeadline: deadline },
            pending.documentId ? { documentId: pending.documentId } : { frameId: 0 }))
            .then(reply => { request.reply = reply; }, () => undefined)
            .finally(() => { request.settled = true; request.notify?.(); });
        } catch { request.settled = true; }
      }
      const matchesReply = () => grantRequest?.deadline === deadline && grantRequest.reply?.granted === true
        && grantRequest.reply.runId === pending.runId && grantRequest.reply.resultToken === pending.resultToken
        && grantRequest.reply.runDeadline === deadline && Date.now() < deadline;
      if (matchesReply()) return true;
      // Retire an individual stalled observation, not the live send. A lost
      // read-only reply must not pin all future observations to that promise.
      if (grantReadback && (grantReadback.deadline !== deadline
        || Date.now() - grantReadback.startedAt >= 2000)) {
        deliveryCounter(pending, 'retiredReadbacks'); grantReadback = null;
      }
      if (!grantReadback) {
        const readback = { deadline, startedAt: Date.now(), value: null, settled: false };
        deliveryCounter(pending, 'grantReadbacks');
        grantReadback = readback;
        const target = { tabId: pending.tabId,
          ...(pending.documentId ? { documentIds: [pending.documentId] } : {}) };
        Promise.resolve().then(() => instrumentedExecuteScript({ target, world: 'ISOLATED', func: pageInvocationState,
          args: [{ runId: pending.runId, resultToken: pending.resultToken }] }))
          .then(frames => { if (grantReadback === readback) readback.value = frames?.find(frame => frame.frameId === 0); }, () => undefined)
          .finally(() => { readback.settled = true; readback.notify?.(); });
      }
      // Message delivery and its acknowledgement are independent. Read only
      // this exact isolated invocation; never infer permission from page DOM.
      const readback = grantReadback;
      const request = grantRequest;
      // A stalled browser promise cannot unsubscribe Promise.race listeners.
      // Keep only the current poll's wakeup, including when both replies stall.
      let timer;
      try {
        await new Promise(resolve => {
          request.notify = () => { if (matchesReply()) resolve(); };
          readback.notify = resolve;
          timer = setTimeout(resolve, 150);
        });
      } finally {
        clearTimeout(timer);
        request.notify = readback.notify = null;
      }
      if (readback.settled) grantReadback = null;
      const accepted = matchesReply() || (readback.value?.result?.state === 'running'
        && (!pending.documentId || readback.value.documentId === pending.documentId)
        && readback.value.result.grantedDeadline === deadline && Date.now() < deadline);
      if (readback.value?.documentId && (!pending.documentId || readback.value.documentId === pending.documentId)) {
        recordVerifiedTopDocument(pending.tabId, pending.url, readback.value);
      }
      if (!accepted && grantRequest.settled) grantRequest = null;
      deliveryProgress(pending, { reason: accepted ? 'grant-accepted' : 'grant-pending' });
      return accepted;
    };
    const invoke = async phase => {
      if (!pendingRunAllowed(pending)) return { supported: true, dispatched: false, code: 'cancelled' };
      if (pending) pending.ownsModelStages = true;
      if (pending) pending.stage = phase === 'observe' ? 'readiness' : phase === 'commit' ? 'authorization' : 'prepare';
      deliveryProgress(pending, { reason: phase === 'commit' ? 'grant-pending' : phase === 'observe' ? 'waiting-send' : 'starting' });
      const target = { tabId: permit.tabId, ...(permit.documentId ? { documentIds: [permit.documentId] } : {}) };
      let transportDelay = 150;
      const waitForTransportRetry = async (delay = transportDelay) => {
        if (!isTaskIntentCurrent(permit.taskId, permit.cap) || revokedRuns.has(message.runId) || !pendingRunAllowed(pending)) return;
        // Cap retry cadence, not the total wait or number of attempts.
        deliveryProgress(pending, {
          counters: { preSubmitTransportBackoffs: (pending?.trace?.counters.preSubmitTransportBackoffs ?? 0) + 1 },
          timings: { maxPreSubmitTransportBackoffMs: delay },
        });
        await waitForRunSignal(message.runId, delay);
        transportDelay = Math.min(2 * transportDelay, 2400);
      };
      while (await allowed()) {
        if (pending?.manualSubmission) return { supported: true, dispatched: false, code: 'manual-submission', manualSubmission: true };
        if (phase === 'commit' && pending) {
          if (!await grantAccepted(pending)) {
            // Do not sleep past the point where a stalled readback can be replaced.
            const remaining = grantReadback ? Math.max(0, grantReadback.startedAt + 2000 - Date.now()) : transportDelay;
            await waitForTransportRetry(Math.min(transportDelay, remaining));
            continue;
          }
          if (!await allowed()) return { supported: true, dispatched: false, code: 'cancelled' };
        }
        if (pending?.manualSubmission) return { supported: true, dispatched: false, code: 'manual-submission', manualSubmission: true };
        if (!pendingRunAllowed(pending)) return { supported: true, dispatched: false, code: 'cancelled' };
        if (phase === 'commit' && pending) {
          pending.stage = 'dispatch';
          pending.mainCommitPending = true;
          pending.mainCommitAdmitted = true;
          if (pending.delivery) {
            pending.delivery.mainCommitAdmitted = true;
            pending.delivery.commitDocumentId ??= permit.documentId;
            pending.delivery.mainCommitNoDispatch = false;
          }
          if (pending.delivery?.retired.length) pending.delivery.successorDispatchPossible = true;
        }
        let value;
        try {
          const expectedNow = currentExpectedUrl();
          const frames = await instrumentedExecuteScript({ target,
            world: 'MAIN', func: editorCommit, args: [{ ...permit.args, expectedUrl: expectedNow, phase, requireButton }] });
          const topFrame = frames?.find(frame => frame.frameId === 0);
          if (topFrame) recordVerifiedTopDocument(permit.tabId, expectedNow, topFrame);
          value = topFrame?.result;
          if (pending?.delivery && phase === 'commit') pending.delivery.mainCommitNoDispatch = value?.dispatched === false;
          if (pending && phase === 'commit') pending.mainCommitPending = false;
          if (pending && phase === 'commit' && value?.dispatched === true) pending.dispatched = true;
          if (pending && phase === 'commit' && value?.dispatched !== false && value?.dispatched !== true) pending.commitUncertain = true;
          if (value?.diagnosticProgress) pageProgress(pending, value.diagnosticProgress, 'main');
          deliveryProgress(pending, { reason: value?.code ?? 'result-missing',
            observations: { ...(typeof value?.hasSend === 'boolean' ? { sendPresent: value.hasSend } : {}),
              sendEnabled: value?.code === 'ready',
              ...(typeof value?.modelCommitKind === 'string' ? { modelCommitKind: value.modelCommitKind } : {}) } });
        } catch (error) {
          deliveryCounter(pending, 'transportErrors');
          deliveryProgress(pending, { reason: 'transport-rejected' });
          // Prepare/observe cannot submit. Losing their transport may retry the
          // same reservation; an uncertain commit must never be replayed.
          if (phase === 'commit') { if (pending) { pending.mainCommitPending = false; pending.commitUncertain = true; } throw error; }
          await waitForTransportRetry();
          continue;
        }
        if (value == null && phase !== 'commit') {
          await waitForTransportRetry();
          continue;
        }
        transportDelay = 150;
        if (!(value?.dispatched === false && value.code === 'expired')) return value;
        // The finite IPC permit expired before execution, with explicit proof
        // that no submission occurred. Keep the same reservation and wait.
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      return { supported: true, dispatched: false, code: 'cancelled' };
    };
    const notDispatched = value => value?.manualSubmission === true || value?.code === 'manual-submission'
      ? { ok: true, supported: true, dispatched: false, manualSubmission: true }
      : ({ ok: false, dispatched: false, code: 'not-dispatched',
      reason: ['waiting-send', 'send-unavailable', 'send-ambiguous', 'attachments', 'busy', 'composer-unstable'].includes(value?.code)
        ? value.code : 'commit-unavailable' });
    if (!await allowed()) return { ok: false, code: 'cancelled' };
    const prepareStable = async () => {
      let value = await invoke('prepare');
      while (value?.supported === true && value.dispatched === false && value.code === 'composer-unstable' && await allowed()) {
        await new Promise(resolve => setTimeout(resolve, 300));
        value = await invoke('prepare');
      }
      return value;
    };
    const finishUnsupportedView = async ({ fromCache = false } = {}) => {
      if (!pendingRunAllowed(pending)) return { ok: false, code: 'cancelled' };
      if (pending) {
        pending.stage = 'prepare';
        pending.ownsModelStages = false;
        deliveryProgress(pending, {
          reason: 'unsupported-view',
          ...(fromCache ? { observations: { modelCommitKind: 'unsupported' } } : {}),
        });
        if (pending.delivery?.retired.length) pending.delivery.successorDispatchPossible = true;
        // Only a single, pinned ISOLATED invocation can outlive the worker.
        // MAIN never submitted, and no replaced document can own an earlier receipt.
        if (pending.documentId && pending.delivery && !pending.delivery.retired.length
          && !pending.delivery.mainCommitAdmitted && !pending.manualSubmission) {
          await transact(async () => {
            if (!evidenceMatchesJob(pending, await getJob(permit.taskId))) return;
            await setActiveDomInvocation(permit.taskId, {
              runId: pending.runId, resultToken: pending.resultToken, tabId: pending.tabId, documentId: pending.documentId,
              sequence: pending.trace?.sequence, startedAt: pending.trace?.startedAt,
            });
          }).catch(() => undefined);
          if (!await allowed()) return { ok: false, code: 'cancelled' };
        }
      }
      return { ok: true, supported: false, dispatched: false };
    };
    if (isUnsupportedEditorDocCached(permit.tabId, permit.documentId, currentExpectedUrl())) {
      const meta = ensureTelemetryMetaBuckets();
      meta.contention.editorCommitSkips = (meta.contention.editorCommitSkips || 0) + 1;
      markTelemetryDirty();
      return await finishUnsupportedView({ fromCache: true });
    }
    const prepared = await prepareStable();
    if (!await allowed()) return { ok: false, code: 'cancelled' };
    if (prepared?.manualSubmission) return notDispatched(prepared);
    // Only an explicit, non-mutating unsupported view permits the legacy path.
    if (prepared?.supported === false && prepared.dispatched === false && prepared.code === 'unsupported-view') {
      cacheUnsupportedEditorDoc(permit.tabId, permit.documentId, currentExpectedUrl(), prepared);
      return await finishUnsupportedView();
    }
    if (prepared?.dispatched !== false) return { ok: false, code: 'unknown' };
    if (!prepared.supported || prepared.code !== 'prepared') return notDispatched(prepared);
    requireButton = prepared.hasSend === true;
    // The extension worker, not a throttled hidden-page timer, owns settling.
    // Waiting is read-only; the durable reservation still permits only one send.
    while (await allowed()) {
      const observation = await invoke('observe');
      if (!await allowed()) return { ok: false, code: 'cancelled' };
      if (observation?.manualSubmission) return notDispatched(observation);
      if (observation?.dispatched !== false) return { ok: false, code: 'unknown' };
      requireButton ||= observation.hasSend === true;
      if (observation.supported && observation.code === 'ready') {
        // Give an initially absent Auto control one worker-owned render turn.
        // Once seen, its temporary removal must never enable keyboard fallback.
        if (permit.args.sendMethod === 'auto' && observation.hasSend === false
          && !requireButton && !absentSendObserved) {
          absentSendObserved = true;
          await new Promise(resolve => setTimeout(resolve, 150));
          continue;
        }
        const value = await invoke('commit');
        if (value?.manualSubmission) return notDispatched(value);
        if (value?.supported === true && value.dispatched === true) {
          const pending = [...pendingPageResults.values()].find(item => item.runId === message.runId);
          if (pending) pending.stage = 'receipt';
          deliveryProgress(pending, { reason: 'awaiting-receipt' });
          return { ok: true, supported: true, dispatched: true };
        }
        if (value?.dispatched !== false) return { ok: false, code: 'unknown' };
        if (value.code === 'composer-unstable') {
          await new Promise(resolve => setTimeout(resolve, 300));
          const recovered = await prepareStable();
          if (!await allowed()) return { ok: false, code: 'cancelled' };
          if (recovered?.manualSubmission) return notDispatched(recovered);
          if (recovered?.dispatched !== false) return { ok: false, code: 'unknown' };
          if (!recovered.supported || recovered.code !== 'prepared') return notDispatched(recovered);
          requireButton ||= recovered.hasSend === true;
          continue;
        }
        // A final model correction may itself schedule a new framework render.
        // Only a proven no-dispatch wait may continue inside this reservation.
        if (value.code !== 'waiting-send') return notDispatched(value);
        requireButton = true;
      } else if (!observation.supported || observation.code !== 'waiting-send') {
        return notDispatched(observation);
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return { ok: false, dispatched: false, code: 'not-dispatched', reason: 'waiting-send' };
  } catch { return { ok: false, code: 'unknown' }; }
  finally {
    if (criticalLeasePromise) {
      void criticalLeasePromise.then(lease => {
        if (lease?.leaseId) void releaseBridgeResourceLease(lease.leaseId, lease.origin);
      });
    }
  }
}
async function runStillCurrent(snapshot) {
  return transact(async () => { const job = await getJob(snapshot.id); return Boolean(!revokedRuns.has(snapshot.runId) && job?.enabled && job.phase === 'sending' && job.id === snapshot.id && job.runId === snapshot.runId); });
}
async function resolveTarget(snapshot) {
  if (!(await hasOptionalSitePermissionForUrl(snapshot.url))) {
    return { status: 'blocked', pauseJob: true, revokedPermission: true, message: t('该站点的可选页面权限已被撤销；任务已暂停，请重新授权后再继续。'), diagnosticCode: 'composer-unavailable' };
  }
  let tab;
  try { tab = await chrome.tabs.get(snapshot.tabId); } catch { /* Re-resolve by exact URL below. */ }
  const tabNormalizedUrl = tab ? normalizeUrl(tab.url) : '';
  const tabMatchesSnapshot = Boolean(tab && (tabNormalizedUrl === snapshot.url || isSameSessionUrlPromotion(snapshot.url, tabNormalizedUrl)));
  if (!tabMatchesSnapshot) {
    const allTabs = await queryGrantedTargetTabs();
    const matches = allTabs.filter(item => normalizeUrl(item.url) === snapshot.url);
    if (matches.length !== 1) return { status: 'busy', unboundTabRetry: true, message: matches.length ? t('找到多个相同目标页，等待只保留一个或重新绑定。') : t('等待原目标页面重新打开；任务仍保持启用。') };
    tab = matches[0];
  } else if (tabNormalizedUrl !== snapshot.url) {
    const outcome = await transact(async () => {
      const current = await getJob(snapshot.id);
      if (!current?.enabled || current.runId !== snapshot.runId) return { status: 'cancelled' };
      if (current.tabId !== tab.id) return { status: 'mismatch', url: current.url };
      if (current.url === tabNormalizedUrl) return { status: 'promoted', job: current };
      if (!isSameSessionUrlPromotion(current.url, tabNormalizedUrl)) return { status: 'mismatch', url: current.url };
      const nextJob = { ...current, url: tabNormalizedUrl };
      await setJob(nextJob, nextJob.id);
      promoteInFlightRunState(current, tabNormalizedUrl);
      return { status: 'promoted', job: nextJob };
    });
    if (outcome.status === 'cancelled') return { status: 'cancelled', message: t('本次检查已取消。') };
    if (outcome.status === 'mismatch') {
      snapshot.url = outcome.url;
      const allTabs = await queryGrantedTargetTabs();
      const matches = allTabs.filter(item => normalizeUrl(item.url) === snapshot.url);
      if (matches.length !== 1) return { status: 'busy', unboundTabRetry: true, message: matches.length ? t('找到多个相同目标页，等待只保留一个或重新绑定。') : t('等待原目标页面重新打开；任务仍保持启用。') };
      tab = matches[0];
    } else {
      snapshot.url = outcome.job.url;
    }
  }
  unboundTabRetries.delete(snapshot.id);
  if (snapshot.tabId !== tab.id) {
    const changed = await transact(async () => {
      const current = await getJob(snapshot.id);
      if (!current?.enabled || current.runId !== snapshot.runId) return false;
      const prevTabId = current.tabId;
      await restoreDiscard(current);
      if (Number.isInteger(prevTabId)) {
        syncTabKeepWarm(prevTabId, false);
        pendingDiscardWakeTabIds.delete(prevTabId);
      }
      touchTabActivity(tab.id);
      const desired = shouldProtectTabNow({ ...current, tabId: tab.id }, cachedMemoryPolicy);
      const protection = await protectFromDiscard(tab, desired.preventDiscard);
      Object.assign(snapshot, protection, { tabId: tab.id });
      await setJob({ ...current, ...protection, tabId: tab.id }, current.id);
      syncTabKeepWarm(tab.id, desired.keepWarm);
      return true;
    });
    if (!changed) return { status: 'cancelled', message: t('本次检查已取消。') };
  }
  return { tab };
}
function maybePingObserverAfterSettlement(res) {
  const job = res?.job;
  if (res?.transitioned === true
      && job?.enabled === true
      && job.phase === 'idle'
      && (job.autoAuthorizeTakeover === true || job.autoAllow === true || job.decisionPolicy?.enabled === true)
      && Number.isInteger(job.tabId)
      && [job.lastDiagnosticCode, job.lastResult].some(v => ['sent', 'manual-sent', 'takeover-replied', 'approval-prompt-replied', 'reply-complete', 'auto-allowed-prompt', 'decision-policy-acted'].includes(v))) {
    pingDialogObserver(job.tabId, false, job.url);
  }
}
async function rearmRecoveryVerifyAlarm() {
  try {
    if (recoveryVerifyByTask.size === 0) {
      await chrome.alarms?.clear?.(RECOVERY_VERIFY_ALARM);
      return;
    }
    let earliest = Infinity;
    for (const dueAt of recoveryVerifyByTask.values()) {
      if (Number.isFinite(dueAt) && dueAt < earliest) earliest = dueAt;
    }
    if (!Number.isFinite(earliest)) {
      await chrome.alarms?.clear?.(RECOVERY_VERIFY_ALARM);
      return;
    }
    await chrome.alarms?.create?.(RECOVERY_VERIFY_ALARM, { when: Math.max(Date.now() + 100, earliest) });
  } catch { /* Recovery alarm unavailability falls back to periodic check. */ }
}
async function scheduleRecoveryVerifyAlarm(delayMs = RECOVERY_VERIFY_STEP1_MS, taskId = null) {
  const key = typeof taskId === 'string' && taskId ? taskId : ((await getActiveTaskId().catch(() => null)) || '__default__');
  recoveryVerifyByTask.set(key, Date.now() + Math.max(100, delayMs));
  await rearmRecoveryVerifyAlarm();
}
async function clearRecoveryVerifyAlarm(taskId = null) {
  if (typeof taskId === 'string' && taskId) {
    recoveryVerifyByTask.delete(taskId);
  } else {
    recoveryVerifyByTask.clear();
  }
  await rearmRecoveryVerifyAlarm();
}
async function applyDecisionActionExecuted(targetJob, result, buildDiagFn, now = Date.now()) {
  const meta = {
    ...(typeof result.surface === 'string' ? { surface: result.surface } : {}),
    ...(DECISION_REQUEST_TYPES.includes(result.requestType) ? { requestType: result.requestType } : {}),
    policyOutcome: 'matched-click',
    ...(typeof result.decisionFingerprint === 'string' ? { decisionFingerprint: result.decisionFingerprint } : {}),
    ...(Number.isSafeInteger(result.optionCount) ? { optionCount: result.optionCount } : {}),
    ...(Array.isArray(result.evidenceFlags) && result.evidenceFlags.length ? { evidence: result.evidenceFlags } : { evidence: ['decision-card', 'policy-matched'] }),
  };
  await recordActivityEvent('decision-detected', t('检测到结构化决策请求，正在匹配安全策略。'), buildDiagFn('decision-detected', targetJob, meta));
  await recordActivityEvent('policy-matched', t('已命中决策策略并准备执行低风险选项。'), buildDiagFn('policy-matched', targetJob, meta));
  await recordActivityEvent('action-executed', t('已自动执行低风险决策选项，正在验证恢复推进。'), buildDiagFn('action-executed', targetJob, meta));
  targetJob.nextAt = now + FAST_RETRY_MS;
  targetJob.needsAttention = false;
  targetJob.lastRecoveredDecision = undefined;
  targetJob.pendingRecovery = {
    decisionFingerprint: typeof result.decisionFingerprint === 'string' ? result.decisionFingerprint : null,
    requestType: DECISION_REQUEST_TYPES.includes(result.requestType) ? result.requestType : 'alternative-choice',
    actedAt: now,
    verifyStep: 1,
    prevAssistantToken: typeof result.assistantToken === 'string' ? result.assistantToken : (targetJob.assistantToken || null),
    prevAssistantTextLen: Number.isSafeInteger(result.assistantTextLen) ? result.assistantTextLen : null,
    dismissedLogged: false,
    resumedLogged: false,
    progressLogged: false,
  };
  targetJob.agentStatus = makeAgentStatus({
    state: 'verifying-recovery',
    requestType: targetJob.pendingRecovery.requestType,
    policyOutcome: 'matched-click',
    decisionFingerprint: targetJob.pendingRecovery.decisionFingerprint,
    recoveryStep: 1,
  }, targetJob.agentStatus, now);
  targetJob.statusText = t('已执行低风险决策选项，正在验证 Agent 恢复推进…');
}
async function finishRound(snapshot, result, delivery = null) {
  const res = await transact(() => finishRoundLocked(snapshot, result, delivery));
  maybePingObserverAfterSettlement(res);
  if (res?.scheduleFastDiscardWake && isTaskIntentCurrent(res.scheduleFastDiscardWake.jobId, res.scheduleFastDiscardWake.cap)) {
    scheduleFastWakeRun(res.scheduleFastDiscardWake.jobId, res.scheduleFastDiscardWake.cap, res.scheduleFastDiscardWake.wakeAt);
  }
  return { ok: Boolean(res?.ok), job: res?.job };
}
async function finishRoundLocked(snapshot, result, delivery = null) {
    const current = await getJob(snapshot.id);
    if (!current || current.id !== snapshot.id || current.runId !== snapshot.runId || !current.enabled || current.phase !== 'sending') return { ok: true, job: current, transitioned: false };
    const takeoverTrigger = current.runKind === 'takeover-reply' && current.pendingTakeoverTrigger === 'observer' ? 'observer' : 'round';
    const isApprovalPromptReply = current.runKind === 'takeover-reply' && current.pendingTakeoverKind === 'approval-prompt';
    const confirmed = ['sent', 'manual-sent'].includes(result.status);
    // Validated old-document evidence can arrive while receipt persistence
    // yields. Reconcile from the pre-count snapshot, never from provisional idle counts.
    const ambiguous = () => confirmed && delivery?.ambiguousRecovery === true;
    const pauseAmbiguous = async () => current.fullAutoApproval === true
      ? { ok: true, job: await holdUnknownLocked(current, t('本周期结果未知；未立即重试，将在下一正常周期继续。'),
          jobLogContext(current, delivery?.traceSummary, { code: 'document-replaced', trigger: takeoverTrigger }), Date.now()) }
      : { ok: true, job: await pauseLocked(current,
          t('提交结果未确认；已暂停，请检查会话后再继续。'), 'unconfirmed', jobLogContext(current, delivery?.traceSummary, { code: 'document-replaced', trigger: takeoverTrigger })) };
    if (ambiguous()) return pauseAmbiguous();
    const now = Date.now();
    if (Number.isInteger(current.tabId)) {
      touchTabActivity(current.tabId, now);
      if (result?.diagnosticCode === 'composer-unavailable' || ['blocked', 'error', 'unknown'].includes(result?.status)) {
        pruneUnsupportedEditorDocsForTab(current.tabId);
      }
      if (['sent', 'manual-sent'].includes(result?.status)) bumpPerfHourly({ sends: 1 }, now);
      else if (result?.status === 'unknown' || result?.diagnosticCode === 'receipt-timeout') bumpPerfHourly({ timeouts: 1 }, now);
      else if (['blocked', 'error'].includes(result?.status)) bumpPerfHourly({ failures: 1 }, now);
    }
    const roundDurationMs = Number.isFinite(snapshot.lastRunAt) ? Math.max(0, now - snapshot.lastRunAt) : undefined;
    const manualUnconfirmed = (current.manualSubmissionPending || result.manualSubmission) && result.status !== 'manual-sent';
    const job = { ...current, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, runDeadline: null, needsAttention: false };
    let scheduleFastDiscardWake = null;
    const clearRecoveryState = () => {
      job.pendingRecovery = undefined;
    };
    const traceInfo = delivery?.traceSummary ?? null;
    const buildRoundDiag = (code, targetJob = job, extra = {}) => ({
      ...jobLogContext({ ...targetJob, runKind: current.runKind ?? targetJob.runKind }, traceInfo, { trigger: takeoverTrigger, ...extra }),
      ...(roundDurationMs !== undefined ? { durationMs: roundDurationMs } : {}),
      ...result.executionDiagnostic,
      ...(typeof result.surface === 'string' ? { surface: result.surface } : {}),
      ...(typeof result.optionKind === 'string' ? { optionKind: result.optionKind } : {}),
      ...(DECISION_REQUEST_TYPES.includes(result.requestType) ? { requestType: result.requestType } : {}),
      ...(DECISION_POLICY_OUTCOMES.includes(result.policyOutcome) ? { policyOutcome: result.policyOutcome } : {}),
      ...(typeof result.decisionFingerprint === 'string' ? { decisionFingerprint: result.decisionFingerprint } : {}),
      ...(Number.isSafeInteger(result.optionCount) ? { optionCount: result.optionCount } : {}),
      ...(Array.isArray(result.evidenceFlags) && result.evidenceFlags.length ? { evidence: result.evidenceFlags } : {}),
      ...(PREWRITE_EXCEPTION_KINDS.has(result.exceptionKind) ? { exceptionKind: result.exceptionKind } : {}),
      ...(code ? { code } : {}),
    });
    if (result.identity && !job.targetIdentity) job.targetIdentity = result.identity;
    if (manualUnconfirmed) {
      if (job.fullAutoApproval === true) {
        const diagnostic = result.diagnosticCode ? buildRoundDiag(result.diagnosticCode, job, { trigger: 'manual-send' }) : null;
        return { ok: true, job: await holdUnknownLocked(job, t('本周期结果未知；未立即重试，将在下一正常周期继续。'), diagnostic, now) };
      }
      job.unknownCount = (job.unknownCount || 0) + 1;
      job.manualSubmissionPending = false;
    if (['sent', 'manual-sent', 'busy', 'reply-complete'].includes(result.status)) {
      job.consecutiveErrorCount = 0;
    }
      job.lastResult = 'unknown';
      job.lastDiagnosticCode = result.diagnosticCode ?? null;
      const diagnostic = result.diagnosticCode ? buildRoundDiag(result.diagnosticCode, job, { trigger: 'manual-send' }) : null;
      return { ok: true, job: await pauseLocked(job, t('手动提交结果未确认；已暂停，请检查会话后再继续。'), 'unconfirmed', diagnostic) };
    }
    job.manualSubmissionPending = false;
    if (['sent', 'manual-sent', 'busy', 'reply-complete'].includes(result.status)) {
      job.consecutiveErrorCount = 0;
    }
    if (result.status === 'blocked' && ['composer-slow-write', 'chunk-unconfirmed', 'chunk-attachment', 'chunk-mismatch'].includes(result.diagnosticCode)) {
      if (job.fullAutoApproval === true) {
        return { ok: true, job: await holdUnknownLocked(job, t('本周期结果未知；未立即重试，将在下一正常周期继续。'), buildRoundDiag(result.diagnosticCode, job), now) };
      }
      job.lastResult = result.status;
      job.lastDiagnosticCode = result.diagnosticCode;
      const message = result.diagnosticCode === 'chunk-unconfirmed' ? t('分段文字写入未被页面接受；已暂停且未点击发送，请检查输入框。')
        : result.diagnosticCode === 'chunk-attachment' ? t('分段输入时页面出现附件；已暂停并保留附件，未点击发送。')
        : result.diagnosticCode === 'chunk-mismatch' ? t('分段文字与原文不一致；已暂停且未点击发送，请检查输入框。')
        : t('输入框写入耗时过长；已暂停，请检查页面后再继续。');
      return { ok: true, job: await pauseLocked(job, message, 'blocked', buildRoundDiag(result.diagnosticCode, job)) };
    }
    const dispatchAttempts = Math.max(
      delivery?.traceSummary?.counters?.dispatchAttempts || 0,
      result.diagnosticProgress?.counters?.dispatchAttempts || 0,
    );
    const dispatchedUnknownReceipt = result.status === 'unknown'
      && (delivery?.traceSummary?.stage === 'receipt' || result.diagnosticProgress?.stage === 'receipt')
      && dispatchAttempts >= 1;
    const queueLoopDispatchedUnknown = current.runKind === 'send'
      && job.mode === 'queue-loop'
      && Array.isArray(job.queue)
      && job.queue.length > 0
      && dispatchedUnknownReceipt;
    if (result.status === 'unknown'
        && ['paste-unconfirmed', 'paste-attachment-unconfirmed', 'receipt-ambiguous', 'receipt-mismatch', 'composer-slow-write'].includes(result.diagnosticCode)
        && !queueLoopDispatchedUnknown) {
      if (job.fullAutoApproval === true) {
        return { ok: true, job: await holdUnknownLocked(job, t('本周期结果未知；未立即重试，将在下一正常周期继续。'), buildRoundDiag(result.diagnosticCode, job), now) };
      }
      job.unknownCount = (job.unknownCount || 0) + 1;
      job.lastResult = result.status;
      job.lastDiagnosticCode = result.diagnosticCode;
      const message = result.diagnosticCode === 'paste-unconfirmed'
        ? t('粘贴结果未确认；已暂停，请检查输入框和会话后再继续。')
        : result.diagnosticCode === 'paste-attachment-unconfirmed' ? t('粘贴后页面出现附件；内容尚未确认，已暂停并保留附件，请检查会话。')
        : result.diagnosticCode === 'receipt-ambiguous' ? t('消息回执与提示词存在无法确认的空格差异；已暂停，请检查会话。')
        : result.diagnosticCode === 'receipt-mismatch' ? t('新消息与配置的提示词不同；已暂停，请检查会话后再继续。')
        : t('写入耗时过长且提交结果未确认；已暂停，请检查会话后再继续。');
      return { ok: true, job: await pauseLocked(job, message, 'unconfirmed', buildRoundDiag(result.diagnosticCode, job)) };
    }
    if (['sent', 'manual-sent'].includes(result.status) && current.runKind === 'takeover-reply') {
      clearRecoveryState();
      chunkFailureStreaks.delete(job.id);
      unboundTabRetries.delete(job.id);
      await clearRecoveryVerifyAlarm(job.id);
      job.lastRecoveredDecision = undefined;
      job.lastHeldHumanKey = undefined;
      job.agentStatus = makeAgentStatus({ state: 'working', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      job.lastTakeoverToken = current.pendingTakeoverToken ?? result.assistantToken ?? job.lastTakeoverToken ?? null;
      job.consecutiveTakeoverReplies = (job.consecutiveTakeoverReplies || 0) + 1;
      job.awaitingReply = job.scheduleMode === 'after-reply';
      job.assistantToken = result.assistantToken ?? job.assistantToken;
      job.assistantCount = result.assistantCount ?? job.assistantCount;
      job.nextAt = now + (job.awaitingReply ? RETRY_MS : job.intervalMinutes * 60_000);
      const manualReply = result.status === 'manual-sent';
      job.statusText = manualReply ? t('已检测到手动发送的接管回复，等待 Dot 继续执行。')
        : t('已自动发送接管与登录授权回复，等待 Dot 继续执行。');
      const replyCode = isApprovalPromptReply ? 'approval-prompt-replied' : 'takeover-replied';
      const replyDiag = isApprovalPromptReply
        ? buildRoundDiag(replyCode, job, { evidence: ['approval-card', 'unclickable-routine'] })
        : buildRoundDiag(replyCode, job);
      await recordActivityEvent('takeover-replied', job.statusText,
        { ...replyDiag, manualReply });
    } else if (['sent', 'manual-sent'].includes(result.status)) {
      clearRecoveryState();
      chunkFailureStreaks.delete(job.id);
      unboundTabRetries.delete(job.id);
      job.lastRecoveredDecision = undefined;
      job.lastHeldHumanKey = undefined;
      job.agentStatus = makeAgentStatus({ state: 'working', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      if (result.status === 'sent') job.sentCount += 1;
      else job.manualSentCount = (job.manualSentCount || 0) + 1;
      job.promptDelivery = null;
      job.consecutiveTakeoverReplies = 0;
      // Clear stale takeover dedup once a confirmed normal send advances the conversation,
      // preventing identical routine prompt hashes/testids later from deadlocking forever.
      job.lastTakeoverToken = null;
      if (job.mode !== 'repeat') job.queueIndex += 1;
      // Count the confirmed delivery even when this round immediately pauses.
      await recordActivityEvent(result.status, result.status === 'manual-sent' ? t('已确认手动提交本轮提示词；停止重复填写，按原间隔继续。') : t('已在目标会话确认新消息。'),
        buildRoundDiag(result.diagnosticCode || 'adapter-result', job, result.status === 'manual-sent' ? { trigger: 'manual-send' } : {}));
      if (job.maxSends > 0 && job.sentCount + (job.manualSentCount || 0) >= job.maxSends) {
        const paused = await pauseLocked(job, t`已确认发送 ${job.sentCount + (job.manualSentCount || 0)} 次，达到你设置的上限。`, 'limit-reached',
          buildRoundDiag('limit-reached', job));
        return ambiguous() ? pauseAmbiguous() : { ok: true, job: paused };
      }
      if (job.mode === 'queue-once' && job.queueIndex >= job.queue.length) {
        const paused = await pauseLocked(job, t('队列已全部发送，按单次队列设置结束。'), 'queue-complete',
          buildRoundDiag('queue-complete', job));
        return ambiguous() ? pauseAmbiguous() : { ok: true, job: paused };
      }
      if (job.mode === 'queue-loop') job.queueIndex %= job.queue.length;
      job.awaitingReply = job.scheduleMode === 'after-reply';
      job.assistantToken = result.assistantToken;
      job.assistantCount = result.assistantCount;
      job.nextAt = now + (job.awaitingReply ? RETRY_MS : job.intervalMinutes * 60_000);
      job.statusText = result.status === 'manual-sent' ? t('已确认手动提交本轮提示词；停止重复填写，按原间隔继续。')
        : job.awaitingReply ? t('已确认发送，等待 Agent 回复完成后开始下一间隔。') : t`已确认发送 ${job.sentCount} 次；约 ${job.intervalMinutes} 分钟后继续。`;
    } else if (result.status === 'reply-complete') {
      clearRecoveryState();
      job.lastRecoveredDecision = undefined;
      job.agentStatus = makeAgentStatus({ state: 'idle', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      job.awaitingReply = false;
      job.nextAt = now + job.intervalMinutes * 60_000;
      job.statusText = t`检测到新的回复已结束；约 ${job.intervalMinutes} 分钟后发送下一条。`;
      await recordActivityEvent('reply-complete', t('新的回复已结束，开始下一发送间隔。'),
        buildRoundDiag('reply-check-complete', job));
    } else if (result.status === 'busy' && result.diagnosticCode === 'hold-human-only') {
      clearRecoveryState();
      const msg = t('检测到仅限人工处理的步骤（如验证码、登录、密码、支付或法务确认）；任务保持启用，将在下一周期重试。');
      const { next, shouldLog } = fullAutoHoldHumanState(job, result, 'hold-human-only', msg, now);
      if (shouldLog) await recordActivityEvent('held-human-only', msg, buildRoundDiag('hold-human-only', next));
      await setJob(next, next.id);
      await syncAlarm(next);
      await updateBadge(next);
      await clearRecoveryVerifyAlarm(next.id);
      return { ok: true, job: next, transitioned: true };
    } else if (result.status === 'blocked' && result.diagnosticCode === 'oauth-required') {
      if (job.fullAutoApproval === true) {
        clearRecoveryState();
        const msg = t('检测到需要手动登录或 OAuth 授权的弹窗；任务保持启用，将在下一周期重试。');
        const { next, shouldLog } = fullAutoHoldHumanState(job, result, 'oauth-required', msg, now);
        if (shouldLog) await recordActivityEvent('held-human-only', msg, buildRoundDiag('oauth-required', next));
        await setJob(next, next.id);
        await syncAlarm(next);
        await updateBadge(next);
        await clearRecoveryVerifyAlarm(next.id);
        return { ok: true, job: next, transitioned: true };
      }
      job.lastResult = result.status;
      job.lastDiagnosticCode = result.diagnosticCode;
      return { ok: true, job: await pauseLocked(job, t('检测到需要手动登录或 OAuth 授权的弹窗；已暂停，请手动完成后再继续。'), 'paused',
        buildRoundDiag('oauth-required', job)) };
    } else if (result.status === 'blocked' && result.diagnosticCode === 'captcha-required') {
      if (job.fullAutoApproval === true) {
        clearRecoveryState();
        const msg = t('检测到需要人工完成人机验证或密码/验证码；任务保持启用，将在下一周期重试。');
        const { next, shouldLog } = fullAutoHoldHumanState(job, result, 'captcha-required', msg, now);
        if (shouldLog) await recordActivityEvent('held-human-only', msg, buildRoundDiag('captcha-required', next));
        await setJob(next, next.id);
        await syncAlarm(next);
        await updateBadge(next);
        await clearRecoveryVerifyAlarm(next.id);
        return { ok: true, job: next, transitioned: true };
      }
      job.lastResult = result.status;
      job.lastDiagnosticCode = result.diagnosticCode;
      return { ok: true, job: await pauseLocked(job, t('检测到需要人工完成人机验证或密码/验证码；已暂停，请手动完成后再继续。'), 'paused',
        buildRoundDiag('captcha-required', job)) };
    } else if (result.status === 'blocked' && result.diagnosticCode === 'decision-blocked-safety') {
      if (job.fullAutoApproval === true) {
        clearRecoveryState();
        const msg = t('检测到仅限人工确认的安全步骤；任务保持启用，将在下一周期重试。');
        const { next, shouldLog } = fullAutoHoldHumanState(job, result, 'decision-blocked-safety', msg, now);
        if (shouldLog) await recordActivityEvent('held-human-only', msg, buildRoundDiag('decision-blocked-safety', next));
        await setJob(next, next.id);
        await syncAlarm(next);
        await updateBadge(next);
        await clearRecoveryVerifyAlarm(next.id);
        return { ok: true, job: next, transitioned: true };
      }
      job.lastResult = result.status;
      job.lastDiagnosticCode = result.diagnosticCode;
      return { ok: true, job: await pauseLocked(job, result.message || t('检测到需要签署协议或绑定条款确认，已拦截自动决策并等待人工处理。'), 'blocked',
        buildRoundDiag('decision-blocked-safety', job)) };
    } else if (result.status === 'blocked' && result.diagnosticCode === 'decision-still-blocked') {
      clearRecoveryState();
      const replyTok = job.fullAutoApproval === true ? decisionStillBlockedToken(result) : null;
      const willReply = job.fullAutoApproval === true && decisionTargetAllowed(job) && Boolean(replyTok) && replyTok !== job.lastTakeoverToken;
      job.nextAt = now + RETRY_MS;
      job.needsAttention = !willReply;
      job.agentStatus = makeAgentStatus({
        state: 'still-blocked',
        requestType: result.requestType,
        policyOutcome: 'still-blocked',
        decisionFingerprint: result.decisionFingerprint || null,
        recoveryStep: current.pendingRecovery?.verifyStep || current.agentStatus?.recoveryStep || 0,
        lastVerifiedAt: now,
      }, current.agentStatus, now);
      job.statusText = willReply
        ? t('检测到决策卡仍处于阻塞状态，准备发送提示词授权回复。')
        : (result.message || t('已执行一次自动选择但仍被阻塞，请人工接管处理。'));
      if (current.agentStatus?.state !== 'still-blocked' || current.agentStatus?.decisionFingerprint !== result.decisionFingerprint) {
        await recordActivityEvent('action-executed-but-still-blocked', job.statusText, buildRoundDiag('decision-still-blocked', job));
      }
    } else if (result.status === 'blocked' && (result.pauseJob === true || result.revokedPermission === true)) {
      job.lastResult = result.status;
      job.lastDiagnosticCode = result.diagnosticCode || 'target-closed';
      return { ok: true, job: await pauseLocked(job, result.message || t('该站点的可选页面权限已被撤销；任务已暂停，请重新授权后再继续。'), 'paused',
        buildRoundDiag(result.diagnosticCode || 'target-closed', job)) };
    } else if (result.status === 'busy' && result.diagnosticCode === 'decision-policy-acted') {
      await applyDecisionActionExecuted(job, result, buildRoundDiag, now);
    } else if (result.status === 'busy' && result.diagnosticCode === 'decision-required') {
      clearRecoveryState();
      job.nextAt = now + RETRY_MS;
      job.needsAttention = true;
      job.agentStatus = makeAgentStatus({
        state: 'waiting-decision',
        requestType: result.requestType,
        policyOutcome: result.policyOutcome,
        decisionFingerprint: result.decisionFingerprint || null,
        recoveryStep: 0,
      }, current.agentStatus, now);
      job.statusText = result.message || t('目标页面等待人工决策；请在页面中选择后继续。');
      if (current.lastDiagnosticCode !== 'decision-required'
          || current.agentStatus?.decisionFingerprint !== result.decisionFingerprint
          || current.agentStatus?.policyOutcome !== result.policyOutcome) {
        await recordActivityEvent('decision-detected', job.statusText, buildRoundDiag('decision-required', job));
      }
    } else if (result.status === 'busy' && result.diagnosticCode === 'auto-allowed-prompt') {
      clearRecoveryState();
      job.lastHeldHumanKey = undefined;
      job.agentStatus = makeAgentStatus({ state: 'working', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      job.nextAt = now + FAST_RETRY_MS;
      job.statusText = t('已自动确认常规工具权限，等待 Agent 继续执行。');
      await recordActivityEvent('auto-allowed', t('已自动确认常规工具权限，等待 Agent 继续执行。'),
        buildRoundDiag('auto-allowed-prompt', job));
    } else if (result.status === 'busy' && ['auto-continued-generation', 'auto-retried-error'].includes(result.diagnosticCode)) {
      clearRecoveryState();
      job.agentStatus = makeAgentStatus({ state: 'working', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      job.nextAt = now + FAST_RETRY_MS;
      const diagCode = result.diagnosticCode;
      job.statusText = diagCode === 'auto-continued-generation'
        ? t('已自动点击“继续生成”，等待输出完成。')
        : t('检测到瞬时生成错误，已自动点击重试继续推进。');
      if (current.lastDiagnosticCode !== diagCode) {
        await recordActivityEvent('busy', job.statusText, buildRoundDiag(diagCode, job));
      }
    } else if (result.status === 'busy' && result.diagnosticCode === 'takeover-needed') {
      clearRecoveryState();
      if (takeoverCapReached(job)) {
        job.lastResult = 'blocked';
        job.lastDiagnosticCode = 'takeover-needed';
        return { ok: true, job: await pauseLocked(job, t('已连续自动发送 3 次接管授权回复，请手动检查页面后再继续。'), 'paused',
          buildRoundDiag('takeover-needed', job)) };
      }
      job.agentStatus = makeAgentStatus({ state: 'waiting-takeover', requestType: 'takeover-handover', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      job.nextAt = now + RETRY_MS;
      job.statusText = t('检测到 Dot 请求接管或登录授权，准备自动发送授权回复。');
      if (current.lastDiagnosticCode !== 'takeover-needed') {
        await recordActivityEvent('busy', t('检测到 Dot 请求接管或登录授权，准备自动发送授权回复。'),
          buildRoundDiag('takeover-needed', job));
      }
    } else if (result.status === 'cancelled') {
      job.nextAt = now + RETRY_MS;
      job.statusText = t('本轮检查已取消，一分钟后再试，任务仍保持启用。');
      if (current.lastResult !== 'cancelled') {
        await recordActivityEvent('cancelled', job.statusText, buildRoundDiag('adapter-result', job));
      }
    } else if (result.status === 'blocked' && result.diagnosticCode === 'approval-unclickable') {
      clearRecoveryState();
      const fbToken = approvalFallbackToken(result);
      const fbEligible = canUseApprovalPromptFallback({ ...job, runKind: current.runKind }, result);
      if (fbEligible && takeoverCapReached(job)) {
        job.lastResult = 'blocked';
        job.lastDiagnosticCode = 'approval-unclickable';
        return { ok: true, job: await pauseLocked(job, t('已连续自动发送 3 次接管授权回复，请手动检查页面后再继续。'), 'paused',
          buildRoundDiag('approval-unclickable', job, { evidence: Array.isArray(result.evidenceFlags) && result.evidenceFlags.length ? result.evidenceFlags : ['approval-card', 'unclickable-routine'] })) };
      }
      const willReply = fbEligible && Boolean(fbToken) && fbToken !== job.lastTakeoverToken;
      job.agentStatus = makeAgentStatus({
        state: 'waiting-approval',
        requestType: 'tool-approval',
        policyOutcome: 'none',
        decisionFingerprint: result.decisionFingerprint ?? null,
        recoveryStep: 0,
      }, current.agentStatus, now);
      job.nextAt = now + RETRY_MS;
      job.needsAttention = !willReply;
      job.statusText = willReply
        ? (job.fullAutoApproval === true ? t('检测到无法点击的工具授权请求，准备发送全自动始终允许回复。') : t('检测到 Dot 请求接管或登录授权，准备自动发送授权回复。'))
        : t('目标页面请求权限确认；请在页面中决定。一分钟后再检查。');
      if (current.lastDiagnosticCode !== 'approval-unclickable') {
        await recordActivityEvent('busy', job.statusText,
          buildRoundDiag('approval-unclickable', job, { evidence: Array.isArray(result.evidenceFlags) && result.evidenceFlags.length ? result.evidenceFlags : ['approval-card', 'unclickable-routine'] }));
      }
    } else if (result.status === 'busy' && result.diagnosticCode === 'approval-required') {
      clearRecoveryState();
      job.agentStatus = makeAgentStatus({ state: 'waiting-approval', requestType: 'tool-approval', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      job.nextAt = now + RETRY_MS;
      job.needsAttention = true;
      job.statusText = t('目标页面请求权限确认；请在页面中决定。一分钟后再检查。');
      if (current.lastDiagnosticCode !== 'approval-required') {
        await recordActivityEvent('busy', t('目标页面请求权限确认；请在页面中决定。'),
          buildRoundDiag('approval-required', job));
      }
    } else if (['busy', 'draft', 'blocked', 'error'].includes(result.status)) {
      const preserveDecisionRecovery = current.runKind === 'takeover-reply'
        && current.pendingTakeoverKind === 'decision-selected'
        && result.status === 'busy'
        && Boolean(current.pendingRecovery);
      if (preserveDecisionRecovery) {
        job.pendingRecovery = current.pendingRecovery;
        job.agentStatus = current.agentStatus;
      } else if (result.status === 'busy' && ['agent-busy', 'send-not-ready'].includes(result.diagnosticCode)) {
        job.agentStatus = makeAgentStatus({ state: 'working', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, now);
      } else if (result.diagnosticCode === 'agent-paused') {
        job.agentStatus = makeAgentStatus({ state: 'idle', recoveryStep: 0 }, current.agentStatus, now);
      }
      if (result.status === 'error') {
        job.consecutiveErrorCount = (current.consecutiveErrorCount || 0) + 1;
      }
      const errorBackoff = result.status === 'error'
        && (job.consecutiveErrorCount >= 2 || (delivery?.traceSummary?.timings?.domWriteMs || 0) >= 5000);
      const useInterval = result.diagnosticCode === 'composer-unstable' || errorBackoff;
      let backoffMs = result.diagnosticCode === 'composer-unstable'
        ? job.intervalMinutes * 60_000
        : errorBackoff ? Math.max(RETRY_MS, job.intervalMinutes * 60_000) : RETRY_MS;
      if (result.status === 'busy' && !result.diagnosticCode && result.unboundTabRetry === true) {
        const count = (unboundTabRetries.get(job.id) || 0) + 1;
        unboundTabRetries.set(job.id, count);
        const unboundBackoff = [60_000, 120_000, 300_000, 900_000][Math.min(count - 1, 3)];
        backoffMs = Math.max(RETRY_MS, unboundBackoff);
      }
      job.nextAt = now + backoffMs;
      if (result.status === 'busy' && Number.isInteger(job.tabId)) {
        prunePendingDiscardWakes(now);
        const pendingWake = pendingDiscardWakeTabIds.get(job.tabId);
        const wakeCap = pendingWake?.cap ?? captureTaskIntent(job.id);
        if (pendingWake && pendingWake.completed === true && pendingWake.jobId === job.id
            && isTaskIntentCurrent(job.id, wakeCap)
            && deliveryIntentCurrent(delivery)) {
          pendingDiscardWakeTabIds.delete(job.tabId);
          job.nextAt = now + 1500;
          scheduleFastDiscardWake = { jobId: job.id, cap: wakeCap, wakeAt: job.nextAt };
        }
      } else if (Number.isInteger(job.tabId)) {
        pendingDiscardWakeTabIds.delete(job.tabId);
      }
      job.needsAttention = ['blocked', 'error'].includes(result.status);
      const unboundRetryMinutes = result.unboundTabRetry === true && Number.isFinite(job.nextAt)
        ? Math.max(1, Math.round((job.nextAt - now) / 60_000))
        : null;
      job.statusText = (result.message || t('页面暂不可用。')) + (unboundRetryMinutes !== null
        ? t` ${unboundRetryMinutes} 分钟后再检查，任务仍保持启用。`
        : useInterval
          ? t(' 按原间隔再次检查，任务仍保持启用。') : t(' 一分钟后再检查，任务仍保持启用。'));
      if (current.lastResult !== result.status || (current.lastDiagnosticCode ?? null) !== (result.diagnosticCode ?? null)) {
        await recordActivityEvent(result.status, result.status === 'draft' ? t('保留附件，等待附件移除后再检查。') : result.status === 'busy' ? t('目标暂忙或未就绪，延后检查。') : t('页面暂不可用，保持启用并等待恢复。'),
          result.diagnosticCode ? buildRoundDiag(result.diagnosticCode, job) : null);
      }
    } else if (result.status === 'done') {
      return { ok: true, job: await pauseLocked(job, t('检测到你设置的停止标记，按设置暂停。'), 'marker-reached',
        buildRoundDiag('marker-reached', job)) };
    } else {
      if (queueLoopDispatchedUnknown) {
        job.unknownCount = (job.unknownCount || 0) + 1;
        job.awaitingReply = false;
        job.promptDelivery = null;
        job.consecutiveErrorCount = 0;
        job.needsAttention = false;
        job.queueIndex = (job.queueIndex + 1) % job.queue.length;
        job.nextAt = now + job.intervalMinutes * 60_000;
        job.statusText = t('发送状态未确认，但本轮已尝试发送；继续队列下一项。');
        await recordActivityEvent('unconfirmed', job.statusText,
          buildRoundDiag(result.diagnosticCode || 'adapter-result', job));
      } else if (job.fullAutoApproval === true) {
        return { ok: true, job: await holdUnknownLocked(job, t('本周期结果未知；未立即重试，将在下一正常周期继续。'),
          buildRoundDiag(result.diagnosticCode || 'adapter-result', job), now), transitioned: true };
      } else {
        job.unknownCount = (job.unknownCount || 0) + 1;
        job.awaitingReply = false;
        job.lastResult = 'unknown';
        job.lastDiagnosticCode = result.diagnosticCode ?? null;
        return { ok: true, job: await pauseLocked(job, t('提交结果未确认；已暂停，请检查会话后再继续。'), 'unconfirmed',
          buildRoundDiag(result.diagnosticCode || 'adapter-result', job)) };
      }
    }
    job.lastResult = result.status;
    job.lastDiagnosticCode = result.diagnosticCode ?? null;
    if (ambiguous()) return pauseAmbiguous();
    await setJob(job, job.id);
    if (ambiguous()) return pauseAmbiguous();
    await syncAlarm(job);
    if (ambiguous()) return pauseAmbiguous();
    await updateBadge(job);
    if (ambiguous()) return pauseAmbiguous();
    if (result.status === 'busy' && result.diagnosticCode === 'decision-policy-acted' && job.pendingRecovery) {
      await scheduleRecoveryVerifyAlarm(RECOVERY_VERIFY_STEP1_MS, job.id);
    } else if (!job.pendingRecovery) {
      await clearRecoveryVerifyAlarm(job.id);
    }
    if (result.status !== 'busy' && Number.isInteger(job.tabId)) {
      pendingDiscardWakeTabIds.delete(job.tabId);
    }
    return { ok: true, job, transitioned: true, ...(scheduleFastDiscardWake ? { scheduleFastDiscardWake } : {}) };
}
const TRACE_BUSY_REASONS = ['approval-required', 'auto-allowed-prompt', 'auto-continued-generation', 'auto-retried-error', 'takeover-needed', 'agent-paused', 'agent-busy', 'tab-frozen', 'hold-human-only'];
const TRACE_BLOCKED_REASONS = ['composer-unavailable', 'oauth-required', 'captcha-required', 'pre-dispatch-storage', 'composer-slow-write', 'chunk-unconfirmed', 'chunk-attachment', 'chunk-mismatch', 'approval-unclickable', 'wait-deadline-expired', 'wait-page-changed', 'wait-reply-invalid'];
const TRACE_UNKNOWN_REASONS = ['paste-unconfirmed', 'paste-attachment-unconfirmed', 'receipt-ambiguous', 'receipt-mismatch', 'receipt-timeout', 'composer-slow-write', 'document-replaced'];
async function executeActiveSendLifecycle(initialSnapshot, version, delivery, trace, traceEpoch, buildStep) {
  let snapshot = initialSnapshot;
  let result;
  let sendAttemptCount = 0;
  const MAX_PRE_SUBMISSION_RETRIES = 3;
  for (;;) {
    try {
      const resolved = await resolveTarget(snapshot);
      if (!resolved.tab) {
        if (!resolved.revokedPermission && delivery) delivery.skipEmptyUnboundTrace = true;
        result = resolved;
      }
      else if (!await runStillCurrent(snapshot) || !deliveryIntentCurrent(delivery) || hasDeliveryEvidence(delivery)) result = { status: 'cancelled' };
      else if (resolved.tab.discarded) {
        recordPendingDiscardWake(resolved.tab.id, snapshot.id, delivery?.intent ?? version);
        const criticalLeasePromise = hostPressureUntil > Date.now()
          ? requestBridgeResourceLease({ kind: 'critical', reason: 'active-send-wake', ttlMs: 25_000, timeoutMs: 400 }).catch(() => null)
          : null;
        try {
          await chrome.tabs.reload(resolved.tab.id);
          result = { status: 'busy', message: t('目标标签已休眠，正在自动唤醒刷新，一分钟后再检查。') };
        } catch {
          pendingDiscardWakeTabIds.delete(resolved.tab.id);
          result = { status: 'busy', message: t('目标标签已冻结或休眠，请设置网站始终保持活动。') };
        } finally {
          if (criticalLeasePromise) {
            void criticalLeasePromise.then(lease => {
              if (lease?.leaseId) void releaseBridgeResourceLease(lease.leaseId, lease.origin);
            });
          }
        }
      } else if (resolved.tab.frozen) {
        const wakeDesiredProtect = shouldProtectTabNow(snapshot, cachedMemoryPolicy);
        const protection = await protectFromDiscard(resolved.tab, wakeDesiredProtect.preventDiscard);
        const protectionChanged = protection.autoDiscardableChanged !== snapshot.autoDiscardableChanged
          || protection.discardProtection !== snapshot.discardProtection;
        Object.assign(snapshot, protection);
        if (protectionChanged) {
          await transact(async () => {
            const current = await getJob(snapshot.id);
            if (current?.id === snapshot.id && current.runId === snapshot.runId) {
              await setJob({ ...current, ...protection }, current.id);
            }
          });
        }
        const wakePingTabId = resolved.tab.id;
        const wakePingPromise = Promise.resolve().then(() => chrome.tabs.sendMessage(wakePingTabId, { type: 'AC_WAKE_PING', keepWarm: wakeDesiredProtect.keepWarm }));
        const wakeRace = await raceWithTimeout(wakePingPromise, 800);
        if (wakeRace.timedOut) {
          void wakePingPromise.then(resp => {
            if (resp?.ok !== true || resp.keepWarm !== true) return;
            if (!desiredKeepWarmTabs.has(wakePingTabId)) {
              try {
                Promise.resolve(chrome.tabs?.sendMessage?.(wakePingTabId, { type: 'AC_KEEP_WARM', active: false })).catch(() => undefined);
              } catch {}
            } else {
              const newlyAcquired = !activeKeepWarmTabs.has(wakePingTabId);
              activeKeepWarmTabs.add(wakePingTabId);
              preHydrationKeepWarmRemoved.delete(wakePingTabId);
              preHydrationKeepWarmPersisted.delete(wakePingTabId);
              while (activeKeepWarmTabs.size > 64) activeKeepWarmTabs.delete(activeKeepWarmTabs.values().next().value);
              if (newlyAcquired) {
                persistActiveKeepWarmTabs();
                ensureTelemetryMetaBuckets();
                telemetryMeta.tabLifecycle.keepWarmAcquired = (telemetryMeta.tabLifecycle.keepWarmAcquired || 0) + 1;
                recordMemoryEvent('keepwarm-acquired', wakePingTabId, 'acquire');
              }
            }
          }, () => undefined);
        }
        const wakeResp = !wakeRace.timedOut && !wakeRace.error ? wakeRace.value : null;
        let thawedTab = null;
        let sameUrl = true;
        if (wakeResp?.ok === true) {
          const refreshedTab = await chrome.tabs.get(resolved.tab.id).catch(() => resolved.tab);
          const refreshedUrl = refreshedTab ? normalizeUrl(refreshedTab.url) : '';
          sameUrl = Boolean(refreshedTab && (refreshedUrl === snapshot.url || isSameSessionUrlPromotion(snapshot.url, refreshedUrl)));
          if (sameUrl && refreshedUrl && refreshedUrl !== snapshot.url) {
            const promoted = await transact(async () => {
              const current = await getJob(snapshot.id);
              if (!current?.enabled || current.runId !== snapshot.runId || current.tabId !== resolved.tab.id) return null;
              if (current.url === refreshedUrl) return current;
              if (!isSameSessionUrlPromotion(current.url, refreshedUrl)) return null;
              const nextJob = { ...current, url: refreshedUrl };
              await setJob(nextJob, nextJob.id);
              promoteInFlightRunState(current, refreshedUrl);
              return nextJob;
            });
            if (!promoted) {
              sameUrl = false;
            } else {
              snapshot.url = promoted.url;
            }
          }
          if (refreshedTab && !refreshedTab.frozen && !refreshedTab.discarded && sameUrl) {
            thawedTab = refreshedTab;
          }
        }
        const stillActive = await runStillCurrent(snapshot) && deliveryIntentCurrent(delivery) && !hasDeliveryEvidence(delivery);
        if (wakeResp?.ok === true && wakeResp.keepWarm === true) {
          if (!stillActive || !sameUrl || !wakeDesiredProtect.keepWarm) {
            try {
              Promise.resolve(chrome.tabs?.sendMessage?.(resolved.tab.id, { type: 'AC_KEEP_WARM', active: false })).catch(() => undefined);
            } catch {}
          } else {
            desiredKeepWarmTabs.add(resolved.tab.id);
            while (desiredKeepWarmTabs.size > 64) desiredKeepWarmTabs.delete(desiredKeepWarmTabs.values().next().value);
            const newlyAcquired = !activeKeepWarmTabs.has(resolved.tab.id);
            activeKeepWarmTabs.add(resolved.tab.id);
            preHydrationKeepWarmRemoved.delete(resolved.tab.id);
            preHydrationKeepWarmPersisted.delete(resolved.tab.id);
            while (activeKeepWarmTabs.size > 64) activeKeepWarmTabs.delete(activeKeepWarmTabs.values().next().value);
            if (newlyAcquired) {
              persistActiveKeepWarmTabs();
              ensureTelemetryMetaBuckets();
              telemetryMeta.tabLifecycle.keepWarmAcquired = (telemetryMeta.tabLifecycle.keepWarmAcquired || 0) + 1;
              recordMemoryEvent('keepwarm-acquired', resolved.tab.id, 'acquire');
            }
          }
        }
        if (thawedTab) {
          if (!stillActive) {
            result = { status: 'cancelled' };
          } else {
            result = await buildStep(thawedTab, snapshot);
          }
        } else if (!stillActive) {
          result = { status: 'cancelled' };
        } else {
          result = { status: 'busy', diagnosticCode: 'tab-frozen', message: t('目标标签已冻结或休眠，请设置网站始终保持活动。') };
        }
      } else {
        result = await buildStep(resolved.tab, snapshot);
      }
    } catch {
      result = snapshot.runKind === 'reply-check'
        ? { status: 'error', message: t('回复检查暂不可用，继续等待新回复。') }
        : { status: 'unknown', message: t('后台页面操作未确认。'), diagnosticCode: 'execution-exception' };
    }
    if (!['send', 'takeover-reply'].includes(snapshot.runKind) || result?.retryable !== true || !await runStillCurrent(snapshot)) break;
    if ((result.status === 'blocked' && ['composer-unavailable', 'oauth-required', 'captcha-required', 'decision-blocked-safety', 'decision-still-blocked', 'approval-unclickable', 'chunk-mismatch', 'chunk-unconfirmed', 'chunk-attachment', 'composer-slow-write'].includes(result.diagnosticCode))
        || (result.status === 'busy' && ['agent-paused', 'agent-busy', 'tab-frozen', 'approval-required', 'auto-allowed-prompt', 'auto-continued-generation', 'auto-retried-error', 'takeover-needed', 'decision-required', 'decision-policy-acted', 'hold-human-only'].includes(result.diagnosticCode))
        || (result.status === 'error' && (trace?.timings?.domWriteMs || 0) >= 5000)) break;
    sendAttemptCount++;
    if (sendAttemptCount >= MAX_PRE_SUBMISSION_RETRIES) break;
    // Explicit no-dispatch may recover a same-document attachment. Authority
    // remains pinned even if the page is replaced after this readback.
    if (delivery.mainCommitAdmitted) {
      let sameDocument = false;
      if (delivery.mainCommitNoDispatch && typeof delivery.commitDocumentId === 'string') {
        try {
          const sameDocRace = await raceWithTimeout(instrumentedExecuteScript({ target: { tabId: snapshot.tabId },
            world: 'ISOLATED', func: pageInvocationState, args: [{ runId: snapshot.runId }] }), 5000);
          const frames = !sameDocRace.timedOut && !sameDocRace.error ? sameDocRace.value : null;
          const topFrame = frames?.find(frame => frame.frameId === 0);
          sameDocument = topFrame?.documentId === delivery.commitDocumentId;
          if (sameDocument) recordVerifiedTopDocument(snapshot.tabId, snapshot.url, topFrame);
        } catch { }
      }
      if (!sameDocument) {
        result = { status: 'unknown', diagnosticCode: 'commit-not-dispatched' };
        break;
      }
    }
    // Only an explicit pre-submission result can start a fresh admission. Retire
    // the old run/commit reservation; uncertain or attempted sends never enter here.
    await new Promise(resolve => setTimeout(resolve, 1000));
    const renewed = await transact(async () => {
      const current = await getJob(snapshot.id);
      const urlCompatible = Boolean(current && (current.url === snapshot.url || isSameSessionUrlPromotion(snapshot.url, current.url)));
      if (!deliveryIntentCurrent(delivery) || hasDeliveryEvidence(delivery) || !current?.enabled || current.phase !== 'sending'
        || current.manualSubmissionPending || current.id !== snapshot.id || current.runId !== snapshot.runId
        || !urlCompatible || current.tabId !== snapshot.tabId) return null;
      const next = { ...current, runId: token(), preDispatch: !delivery.mainCommitAdmitted, editorCommitRunId: null, runDeadline: Date.now() + EXECUTION_MS,
        statusText: t('仍在等待目标页面或发送回执；无固定等待时限，可随时暂停。') };
      // Register new runId while keeping old runId mapped for retired-document receipts.
      registerPendingRunId(next.runId, next.id);
      // Receipt/manual handlers record evidence before entering this queue. Link
      // their accounting to the successor before storage can yield to them.
      delivery.runId = next.runId;
      try { await setJob(next, next.id); await updateBadge(next); }
      catch {
        addRevokedRun(next.runId);
        addRevokedRun(current.runId);
        const observed = await getJob(snapshot.id).catch(() => null);
        const written = observed?.runId === next.runId ? next : current;
        delivery.runId = written.runId;
        return { job: written, admitted: false };
      }
      return { job: next, admitted: deliveryIntentCurrent(delivery) && !hasDeliveryEvidence(delivery) };
    });
    if (renewed) snapshot = renewed.job;
    if (!renewed?.admitted) {
      result = { status: 'unknown', diagnosticCode: 'commit-not-dispatched',
        manualSubmission: delivery.retired.some(item => item.manualSubmission) };
      break;
    }
  }
  return settleSendLifecycle(snapshot, version, delivery, trace, traceEpoch, result);
}
async function settleSendLifecycle(snapshot, version, delivery, trace, traceEpoch, result) {
  const updatedTrace = trace ? updateDeliveryTrace(trace, {
    state: ['sent', 'manual-sent', 'cancelled', 'unknown', 'blocked', 'error'].includes(result?.status) ? result.status : 'blocked',
    reason: result?.status === 'sent' ? (snapshot.runKind === 'takeover-reply' ? (snapshot.pendingTakeoverKind === 'approval-prompt' ? 'approval-prompt-replied' : 'takeover-replied') : 'receipt-confirmed')
      : result?.status === 'manual-sent' ? (snapshot.runKind === 'takeover-reply' ? (snapshot.pendingTakeoverKind === 'approval-prompt' ? 'approval-prompt-replied' : 'takeover-replied') : 'manual-receipt-confirmed')
      : result?.status === 'cancelled' ? (delivery?.cancelReason || 'cancelled')
      : result?.status === 'busy' && TRACE_BUSY_REASONS.includes(result?.diagnosticCode) ? result.diagnosticCode
      : result?.status === 'blocked' && TRACE_BLOCKED_REASONS.includes(result?.diagnosticCode) ? result.diagnosticCode
      : result?.status === 'unknown' && TRACE_UNKNOWN_REASONS.includes(result?.diagnosticCode) ? result.diagnosticCode : undefined,
  }, Date.now()) : null;
  if (updatedTrace) {
    const skipEmptyUnbound = delivery?.skipEmptyUnboundTrace === true
      && (updatedTrace.counters?.pageAdmissions || 0) === 0;
    if (!skipEmptyUnbound) void persistDeliveryTrace(updatedTrace, traceEpoch);
    if (delivery) {
      delivery.traceSummary = {
        sequence: updatedTrace.sequence,
        stage: updatedTrace.stage,
        counters: updatedTrace.counters,
        timings: updatedTrace.timings,
      };
    }
  }
  try {
    const finished = await finishRound(snapshot, result, delivery);
    return { finished, result, version };
  } finally {
    const clearedRunIds = new Set([snapshot.runId]);
    if (delivery?.runId) clearedRunIds.add(delivery.runId);
    for (const [key, pending] of pendingPageResults) {
      if (pending.runId === snapshot.runId || pending.delivery === delivery && pending.retiredForReplacement) {
        clearedRunIds.add(pending.runId);
        clearTimeout(pending.receiptRetryTimer);
        clearTimeout(pending.traceTimer);
        pendingPageResults.delete(key);
      }
    }
    for (const rid of clearedRunIds) {
      pendingRunIds.delete(rid);
      runPermitCache.delete(rid);
    }
  }
}
async function runTakeoverReplyRound(assistantToken, expectedJobId = null, expectedIntent = null, assistantLang = null, trigger = 'round', replyKind = 'takeover') {
  const normalizedTrigger = trigger === 'observer' ? 'observer' : 'round';
  const isApprovalPrompt = replyKind === 'approval-prompt';
  const isDecisionStillBlocked = replyKind === 'decision-still-blocked';
  const isDecisionSelected = replyKind === 'decision-selected';
  const claim = await transact(async () => {
    const job = await getJob(expectedJobId);
    const targetId = job?.id ?? expectedJobId ?? null;
    if (!isTaskIntentCurrent(targetId, expectedIntent)) return { job, claimed: false };
    if (revokedRuns.has(job?.runId)) return { job, claimed: false };
    if (expectedJobId && job?.id !== expectedJobId) return { job, claimed: false };
    const eligible = isDecisionStillBlocked || isDecisionSelected
      ? (job?.fullAutoApproval === true)
      : isApprovalPrompt
        ? (job?.fullAutoApproval === true || (job?.autoAllow === true && job?.autoAllowPromptFallback === true))
        : (job?.autoAuthorizeTakeover === true || job?.fullAutoApproval === true);
    const targetAllowed = (isApprovalPrompt || isDecisionStillBlocked || isDecisionSelected)
      ? decisionTargetAllowed(job)
      : takeoverTargetAllowed(job);
    if (!job?.enabled || job.phase !== 'idle' || !eligible || !targetAllowed) return { job, claimed: false };
    if (takeoverCapReached(job)) {
      return { job: await pauseLocked(job, t('已连续自动发送 3 次接管授权回复，请手动检查页面后再继续。'), 'paused', jobLogContext(job, null, { code: isApprovalPrompt ? 'approval-unclickable' : 'takeover-needed', trigger: normalizedTrigger, ...(isApprovalPrompt ? { evidence: ['approval-card', 'unclickable-routine'] } : {}) })), claimed: false };
    }
    if ((isApprovalPrompt || isDecisionStillBlocked || isDecisionSelected) && !assistantToken) return { job, claimed: false };
    if (assistantToken && job.lastTakeoverToken === assistantToken) return { job, claimed: false };
    const pendingKind = isDecisionStillBlocked ? 'decision-still-blocked' : isDecisionSelected ? 'decision-selected' : isApprovalPrompt ? 'approval-prompt' : 'takeover';
    const text = takeoverReplyTextForJob({ ...job, pendingTakeoverKind: pendingKind }, assistantLang ?? null);
    if (typeof text === 'string' && (text.includes('\u0000') || !text.isWellFormed())) {
      return { job: await pauseLocked(job, t('接管回复提示词含 NUL 或无效 Unicode 代理项，已暂停，请先修正。'), 'blocked'), claimed: false };
    }
    const version = globalEpoch;
    const cap = captureTaskIntent(job.id);
    const snapshot = {
      ...job,
      phase: 'sending',
      runKind: 'takeover-reply',
      preDispatch: true,
      pendingTakeoverToken: assistantToken ?? null,
      pendingTakeoverLanguage: assistantLang ?? null,
      pendingTakeoverTrigger: normalizedTrigger,
      pendingTakeoverKind: pendingKind,
      runId: token(),
      runDeadline: Date.now() + EXECUTION_MS,
      lastRunAt: Date.now(),
      statusText: isDecisionStillBlocked
        ? t('检测到决策卡仍处于阻塞状态，准备发送提示词授权回复。')
        : isDecisionSelected
          ? t('已按从上到下第一个允许选项完成选择，准备发送授权提示词并继续执行。')
          : (isApprovalPrompt && job.fullAutoApproval === true
            ? t('检测到无法点击的工具授权请求，准备发送全自动始终允许回复。')
            : t('正在发送接管与登录授权回复…')),
    };
    if (Number.isInteger(snapshot.tabId)) touchTabActivity(snapshot.tabId, snapshot.lastRunAt);
    registerPendingRunId(snapshot.runId, snapshot.id);
    try { await setJob(snapshot, snapshot.id); }
    catch (error) {
      pendingRunIds.delete(snapshot.runId);
      addRevokedRun(snapshot.runId);
      throw error;
    }
    await updateBadge(snapshot);
    return { job: snapshot, claimed: true, version, cap };
  });
  if (!claim.claimed) return { ok: true, job: claim.job };
  const snapshot = claim.job;
  const delivery = { version: claim.version, intent: claim.cap, runId: snapshot.runId, retired: [] };
  const traceEpoch = diagnosticEpoch;
  const trace = await newDeliveryTrace();
  const { finished } = await executeActiveSendLifecycle(snapshot, claim.version, delivery, trace, traceEpoch, (tab, activeSnapshot) =>
    executePage({
      mode: 'send',
      isTakeoverReply: true,
      expectedUrl: activeSnapshot.url,
      prompt: takeoverReplyTextForJob(activeSnapshot),
      runId: activeSnapshot.runId,
      runDeadline: activeSnapshot.runDeadline,
      stopMarkers: activeSnapshot.stopMarkers ?? [],
      waitForIdle: activeSnapshot.pendingTakeoverKind === 'decision-selected',
      autoAllow: activeSnapshot.autoAllow === true || activeSnapshot.fullAutoApproval === true,
      autoAllowPromptFallback: false,
      autoAuthorizeTakeover: activeSnapshot.autoAuthorizeTakeover === true || activeSnapshot.fullAutoApproval === true,
      fullAutoApproval: activeSnapshot.fullAutoApproval === true,
      autoContinueGeneration: activeSnapshot.autoContinueGeneration === true || activeSnapshot.fullAutoApproval === true,
      lastTakeoverToken: activeSnapshot.lastTakeoverToken ?? null,
      decisionPolicy: readDecisionPolicy(activeSnapshot.decisionPolicy),
      extensionPriority: true,
      extensionClock: true,
      modelCommit: true,
      unlimitedReadiness: true,
      persistentDelivery: true,
      sendMethod: activeSnapshot.sendMethod ?? 'auto',
      targetIdentity: activeSnapshot.targetIdentity,
      deferTraceFlush: true,
    }, activeSnapshot.tabId, activeSnapshot.runDeadline, trace, traceEpoch, delivery));
  return finished;
}
async function runRoundForTask(expectedJobId = null, force = false, expectedIntent = null) {
  const claim = await transact(async () => {
    const job = await getJob(expectedJobId);
    const targetId = job?.id ?? expectedJobId ?? null;
    if (!isTaskIntentCurrent(targetId, expectedIntent)) return { job, claimed: false };
    if (revokedRuns.has(job?.runId)) throw fail(t('页面提交停止尚未确认；等待当前提交许可到期后再继续。'));
    if (expectedJobId && job?.id !== expectedJobId) return { job, claimed: false };
    if (!job?.enabled) { await syncAlarm(); if (force) throw fail(t('请先开始或继续任务。')); return { job, claimed: false }; }
    if (job.phase !== 'idle') { if (force) throw fail(t('本次检查尚未结束。')); return { job, claimed: false }; }
    if (!force && Date.now() < job.nextAt) return { job, claimed: false };
    if (inQuietHours(job)) {
      const waiting = { ...job, nextAt: Date.now() + RETRY_MS, statusText: t('处于你设置的静默时段；任务保持启用，时段结束后继续。') };
      await setJob(waiting, waiting.id); await updateBadge(waiting); return { job: waiting, claimed: false };
    }
    if (job.maxSends > 0 && job.sentCount + (job.manualSentCount || 0) >= job.maxSends) return { job: await pauseLocked(job, t('已达到你设置的发送上限。'), 'limit-reached'), claimed: false };
    const runKind = job.awaitingReply && !force ? 'reply-check' : 'send';
    if (runKind === 'send') {
      const text = currentPrompt(job);
      if (typeof text === 'string' && (text.includes('\u0000') || !text.isWellFormed())) {
        return { job: await pauseLocked(job, t('提示词含 NUL 或无效 Unicode 代理项，浏览器无法原样发送；原内容已保留，请先修正。'), 'blocked'), claimed: false };
      }
    }
    const prior = job.promptDelivery;
    const ordinal = job.sentCount + (job.manualSentCount || 0) + 1;
    const promptDelivery = runKind === 'send'
      ? prior == null ? { ordinal, issuedAt: Date.now() } : prior
      : prior ?? null;
    if (runKind === 'send' && (!Number.isSafeInteger(ordinal) || ordinal < 1
        || !Number.isSafeInteger(promptDelivery?.ordinal) || promptDelivery.ordinal !== ordinal
        || !Number.isSafeInteger(promptDelivery?.issuedAt) || promptDelivery.issuedAt < 0)) throw fail(t('操作未完成，请重试。'));
    const version = globalEpoch;
    const cap = captureTaskIntent(job.id);
    const roundNow = Date.now();
    const snapshot = { ...job, promptDelivery, phase: 'sending', runKind, preDispatch: runKind === 'send', runId: token(), runDeadline: roundNow + EXECUTION_MS, lastRunAt: roundNow, statusText: t('正在后台检查目标页面…') };
    if (Number.isInteger(snapshot.tabId)) touchTabActivity(snapshot.tabId, roundNow);
    registerPendingRunId(snapshot.runId, snapshot.id);
    try { await setJob(snapshot, snapshot.id); }
    catch (error) {
      pendingRunIds.delete(snapshot.runId);
      addRevokedRun(snapshot.runId);
      throw error;
    }
    await updateBadge(snapshot); return { job: snapshot, claimed: true, version, cap };
  });
  if (!claim.claimed) return { ok: true, job: claim.job };
  const snapshot = claim.job;
  const delivery = { version: claim.version, intent: claim.cap, runId: snapshot.runId, retired: [] };
  const traceEpoch = diagnosticEpoch;
  const trace = snapshot.runKind === 'send' ? await newDeliveryTrace() : null;
  const checkReplyTurn = async (tab, activeSnapshot) => {
    let probeResult = await probe(tab, { ...activeSnapshot, waitForIdle: true }, activeSnapshot.targetIdentity,
      activeSnapshot.autoAllow === true || activeSnapshot.fullAutoApproval === true,
      activeSnapshot.autoAuthorizeTakeover === true || activeSnapshot.fullAutoApproval === true,
      activeSnapshot.autoAuthorizeTakeover === true || activeSnapshot.fullAutoApproval === true,
      undefined, activeSnapshot.decisionPolicy?.enabled === true || activeSnapshot.fullAutoApproval === true);
    if (['blocked', 'busy'].includes(probeResult.status) && (probeResult.pauseJob === true || probeResult.revokedPermission === true || ['approval-required', 'approval-unclickable', 'auto-allowed-prompt', 'auto-continued-generation', 'auto-retried-error', 'oauth-required', 'captcha-required', 'takeover-needed', 'decision-required', 'decision-policy-acted', 'decision-still-blocked', 'decision-blocked-safety', 'hold-human-only'].includes(probeResult.diagnosticCode))) {
      return probeResult;
    }
    if (['unknown', 'cancelled'].includes(probeResult.status)) probeResult = { status: 'error', message: t('回复检查暂不可用，继续等待新回复。') };
    const changed = probeResult.assistantToken ? probeResult.assistantToken !== activeSnapshot.assistantToken : probeResult.assistantCount > activeSnapshot.assistantCount;
    if (probeResult.status === 'ready') return changed ? { status: 'reply-complete' } : { status: 'busy', message: t('等待新的 Agent 回复完成。') };
    return probeResult;
  };
  const { finished, result } = await executeActiveSendLifecycle(snapshot, claim.version, delivery, trace, traceEpoch, (tab, activeSnapshot) => {
    if (activeSnapshot.awaitingReply && !force) return checkReplyTurn(tab, activeSnapshot);
    return executePage({
      mode: 'send',
      expectedUrl: activeSnapshot.url,
      prompt: currentPrompt(activeSnapshot),
      promptDelivery: activeSnapshot.promptDelivery,
      runId: activeSnapshot.runId,
      runDeadline: activeSnapshot.runDeadline,
      stopMarkers: activeSnapshot.stopMarkers ?? [],
      waitForIdle: activeSnapshot.waitForIdle ?? false,
      autoAllow: activeSnapshot.autoAllow === true || activeSnapshot.fullAutoApproval === true,
      autoAllowPromptFallback: (activeSnapshot.autoAllow === true && activeSnapshot.autoAllowPromptFallback === true) || activeSnapshot.fullAutoApproval === true,
      autoAuthorizeTakeover: activeSnapshot.autoAuthorizeTakeover === true || activeSnapshot.fullAutoApproval === true,
      fullAutoApproval: activeSnapshot.fullAutoApproval === true,
      autoContinueGeneration: activeSnapshot.autoContinueGeneration === true || activeSnapshot.fullAutoApproval === true,
      lastTakeoverToken: activeSnapshot.lastTakeoverToken ?? null,
      decisionPolicy: readDecisionPolicy(activeSnapshot.decisionPolicy),
      extensionPriority: true,
      extensionClock: true,
      modelCommit: true,
      unlimitedReadiness: true,
      persistentDelivery: true,
      sendMethod: activeSnapshot.sendMethod ?? 'auto',
      targetIdentity: activeSnapshot.targetIdentity,
      deferTraceFlush: true,
    }, activeSnapshot.tabId, activeSnapshot.runDeadline, trace, traceEpoch, delivery);
  });
  if (result?.status === 'busy' && result?.diagnosticCode === 'takeover-needed' && finished?.job?.enabled
      && !takeoverCapReached(finished.job) && isTaskIntentCurrent(finished.job.id, claim.cap)) {
    return runTakeoverReplyRound(result.takeoverAssistantToken, finished.job.id, claim.cap, result.takeoverLanguage ?? null, 'round');
  }
  if (result?.status === 'blocked' && result?.diagnosticCode === 'approval-unclickable' && finished?.job?.enabled
      && canUseApprovalPromptFallback(finished.job, result) && !takeoverCapReached(finished.job) && isTaskIntentCurrent(finished.job.id, claim.cap)) {
    const fbToken = approvalFallbackToken(result);
    if (fbToken && fbToken !== finished.job.lastTakeoverToken) {
      return runTakeoverReplyRound(fbToken, finished.job.id, claim.cap, result.takeoverLanguage ?? null, 'round', 'approval-prompt');
    }
  }
  if (result?.status === 'busy' && result?.diagnosticCode === 'decision-policy-acted' && finished?.job?.enabled
      && finished.job.fullAutoApproval === true && decisionTargetAllowed(finished.job) && isTaskIntentCurrent(finished.job.id, claim.cap)) {
    const replyTok = decisionStillBlockedToken(result);
    if (replyTok && replyTok !== finished.job.lastTakeoverToken) {
      return runTakeoverReplyRound(replyTok, finished.job.id, claim.cap, result.takeoverLanguage ?? null, 'round', 'decision-selected');
    }
  }
  if (result?.status === 'blocked' && result?.diagnosticCode === 'decision-still-blocked' && finished?.job?.enabled
      && finished.job.fullAutoApproval === true && decisionTargetAllowed(finished.job) && isTaskIntentCurrent(finished.job.id, claim.cap)) {
    const replyTok = decisionStillBlockedToken(result);
    if (replyTok && replyTok !== finished.job.lastTakeoverToken) {
      return runTakeoverReplyRound(replyTok, finished.job.id, claim.cap, result.takeoverLanguage ?? null, 'round', 'decision-still-blocked');
    }
  }
  return finished;
}
async function runRound(force = false, expectedJobId = null, expectedIntentVersion = null) {
  return runRoundForTask(expectedJobId, force, expectedIntentVersion);
}
async function dispatchInteractiveRun(taskId, force, cap, hintUrl = null) {
  const targetId = taskId || await getActiveTaskId();
  if (!targetId) {
    if (force) throw fail(t('请先开始或继续任务。'));
    return { ok: true, job: null };
  }
  const targetJob = await getJob(targetId);
  const jobUrl = hintUrl ?? targetJob?.url ?? '';
  if (Number.isInteger(targetJob?.tabId)) {
    intentionallyUnprotectedTabs.delete(targetJob.tabId);
    touchTabActivity(targetJob.tabId);
  }
  if (jobUrl) lastOriginDispatchAt.set(originFromUrlPure(jobUrl), Date.now());
  inFlightTaskIds.add(targetId);
  if (inFlightTaskIds.size > concurrentDispatchPeak) concurrentDispatchPeak = inFlightTaskIds.size;
  try {
    return await runRoundForTask(targetId, force, cap);
  } finally {
    inFlightTaskIds.delete(targetId);
    void drainDueTasks(globalEpoch);
  }
}
async function drainDueTasks(expectedGlobalEpoch = globalEpoch) {
  if (!isTaskIntentCurrent(null, expectedGlobalEpoch)) return;
  const tasks = await getTasks();
  if (!isTaskIntentCurrent(null, expectedGlobalEpoch)) return;
  const now = Date.now();
  // A rejected round leaves the same task due. Do not immediately enqueue
  // that task again while a pending or failed Pause blocks dispatch.
  const dueIds = selectDueTaskIds(tasks, now)
    .filter(id => isTaskIntentCurrent(id, captureTaskIntent(id)));
  if (!dueIds.length) return;
  const taskCount = Object.keys(tasks).length;
  const { readyIds, nextStaggerWaitMs } = pickNextDispatchBatch(
    tasks,
    dueIds,
    inFlightTaskIds,
    lastOriginDispatchAt,
    now,
    MAX_CONCURRENT_DISPATCH,
    taskCount > 1 ? ORIGIN_STAGGER_MS : 0
  );
  for (const id of readyIds) {
    const task = tasks[id];
    if (!task) continue;
    if (Number.isInteger(task.tabId)) intentionallyUnprotectedTabs.delete(task.tabId);
    lastOriginDispatchAt.set(originFromUrlPure(task.url), now);
    inFlightTaskIds.add(id);
    if (inFlightTaskIds.size > concurrentDispatchPeak) concurrentDispatchPeak = inFlightTaskIds.size;
    const cap = captureTaskIntent(id);
    void runRoundForTask(id, false, cap).catch(() => undefined).finally(() => {
      inFlightTaskIds.delete(id);
      void drainDueTasks(globalEpoch);
    });
  }
  if (nextStaggerWaitMs !== null) {
    const meta = ensureTelemetryMetaBuckets();
    meta.contention.originStaggerWaits = (meta.contention.originStaggerWaits || 0) + 1;
    meta.contention.originStaggerWaitMsHist = bumpHist(meta.contention.originStaggerWaitMsHist, bucketDurationMs(nextStaggerWaitMs));
  }
  // Best-effort same-origin stagger wakeup; if MV3 suspends the worker, the
  // 1-minute ALARM_NAME guarantees eventual dispatch.
  if (nextStaggerWaitMs !== null && staggerTimer === null) {
    staggerTimer = setTimeout(() => {
      staggerTimer = null;
      void drainDueTasks(globalEpoch);
    }, Math.max(20, nextStaggerWaitMs));
  }
}
async function initializePrivatePreset() {
  if (!BUNDLED_PROMPT) return;
  const imported = (await chrome.storage.local.get('privatePresetImported')).privatePresetImported;
  if (imported) return;
  try {
    const response = await fetch(chrome.runtime.getURL('private/prompt.txt'));
    if (!response.ok) return;
    const bytes = await response.arrayBuffer();
    let text;
    const view = new Uint8Array(bytes);
    if (view[0] === 0xff && view[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes);
    else if (view[0] === 0xfe && view[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes);
    else { try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); } }
    if (!text.trim()) return;
    // No telemetry, hashing, console output, preview or automatic submission.
    await chrome.storage.local.set({ config: { ...DEFAULT_CONFIG, prompt: text, promptSource: 'private-file' }, privatePresetImported: true });
  } catch { /* User can still import through the local file picker. */ }
}
async function rejoinDomInvocation(job, resumeInvocation, trace) {
  registerPendingRunId(job.runId, job.id);
  try {
    const delivery = { version: intentVersion, intent: captureTaskIntent(job.id), runId: job.runId, retired: [], resumeInvocation };
    const traceEpoch = diagnosticEpoch;
    const result = await executePage({ mode: 'send', expectedUrl: job.url, runId: job.runId, deferTraceFlush: true },
      job.tabId, job.runDeadline, trace, traceEpoch, delivery)
      .catch(() => ({ status: 'unknown', diagnosticCode: 'execution-exception' }));
    return await settleSendLifecycle(job, delivery.version, delivery, trace, traceEpoch, result);
  } finally {
    pendingRunIds.delete(job.runId);
  }
}

async function initialize() {
  bumpTaskStateEpoch({ clearCache: true });
  await initializeLanguage();
  await initializeDraftVersion();
  await hydrateTelemetryAndPolicy(swBootReason);
  await hydrateActiveKeepWarmTabs();
  try { await chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }); } catch { /* Old browser. */ }
  try { draftClearFailed = (await chrome.storage.local.get(DRAFT_CLEAR_MARKER))[DRAFT_CLEAR_MARKER] === true; }
  catch { draftClearFailed = true; }
  if (!draftClearFailed) await initializePrivatePreset();
  return transact(async () => {
    // Apply the requested interrupt default once to each legacy record. A
    // record-local version survives partial storage writes and never resets a
    // waiting preference explicitly selected in this or a later release.
    const retireDraftNotice = job => retiredDraftNotice(job?.statusText)
      ? { ...job, statusText: job.enabled ? t('任务仍在运行；下次发送使用配置的提示词。') : t('已手动暂停；后续定时发送已停止。') } : job;

    const savedLegacyResume = (await chrome.storage.local.get('resumeJob')).resumeJob;
    const localMeta = await chrome.storage.local.get([RESUME_TASKS_KEY, PAUSE_MARKER, MOST_RECENT_PAUSED_RUNS_KEY, SUBMISSION_FENCE_BY_TASK_KEY, 'submissionFenceUntil']);
    const pauseRun = localMeta?.[PAUSE_MARKER];
    const pauseRunsRaw = localMeta?.[MOST_RECENT_PAUSED_RUNS_KEY];
    const pauseRunsMap = isPlainObj(pauseRunsRaw) ? pauseRunsRaw : {};
    const localFenceMap = isPlainObj(localMeta?.[SUBMISSION_FENCE_BY_TASK_KEY]) ? localMeta[SUBMISSION_FENCE_BY_TASK_KEY] : {};

    const normalizedRecovery = normalizeTaskMap(localMeta?.[RESUME_TASKS_KEY], savedLegacyResume || null, null, MAX_PARALLEL_TASKS);
    const recKeys = Object.keys(normalizedRecovery.tasks);
    // Single-task in-place legacy overlay only: never resurrect deleted tasks or clobber multi-task maps.
    if (recKeys.length === 1 && isPlainObj(savedLegacyResume) && savedLegacyResume.id === recKeys[0]
        && JSON.stringify(normalizedRecovery.tasks[recKeys[0]]) !== JSON.stringify(savedLegacyResume)) {
      normalizedRecovery.tasks[recKeys[0]] = savedLegacyResume;
      normalizedRecovery.activeTaskId = recKeys[0];
    }
    const recoveryTasks = {};
    let recoveryChanged = false;
    for (const [id, rawRec] of Object.entries(normalizedRecovery.tasks)) {
      const migrated = retireDraftNotice(migrateDelivery(rawRec));
      recoveryTasks[id] = migrated;
      if (migrated !== rawRec) recoveryChanged = true;
    }
    if (recoveryChanged) {
      const recMirrorId = normalizedRecovery.activeTaskId && Object.hasOwn(recoveryTasks, normalizedRecovery.activeTaskId)
        ? normalizedRecovery.activeTaskId : null;
      await chrome.storage.local.set({
        [RESUME_TASKS_KEY]: recoveryTasks,
        ...(recMirrorId ? { resumeJob: recoveryTasks[recMirrorId] } : {}),
      });
    }

    const [sessionLegacyRes, sessionMeta] = await Promise.all([
      chrome.storage.session.get('job'),
      chrome.storage.session.get([TASKS_KEY, ACTIVE_TASK_ID_KEY, ACTIVE_DOM_INVOCATIONS_KEY, PENDING_ACTIVATION_RUNS_KEY, ACTIVATION_MARKER]),
    ]);
    const sessionLegacyJob = sessionLegacyRes?.job;
    const activationRun = sessionMeta?.[ACTIVATION_MARKER];
    const pendingActivationRunsMap = isPlainObj(sessionMeta?.[PENDING_ACTIVATION_RUNS_KEY]) ? sessionMeta[PENDING_ACTIVATION_RUNS_KEY] : {};
    const sessionInvocationsMap = isPlainObj(sessionMeta?.[ACTIVE_DOM_INVOCATIONS_KEY]) ? sessionMeta[ACTIVE_DOM_INVOCATIONS_KEY] : {};

    const hasSessionTasksObject = isPlainObj(sessionMeta?.[TASKS_KEY]);
    const hadSessionJob = hasSessionTasksObject ? true : Boolean(sessionLegacyJob);
    const normalizedSession = normalizeTaskMap(sessionMeta?.[TASKS_KEY], sessionLegacyJob || null, sessionMeta?.[ACTIVE_TASK_ID_KEY] ?? null, MAX_PARALLEL_TASKS);
    const sessKeys = Object.keys(normalizedSession.tasks);
    if (sessKeys.length === 1 && isPlainObj(sessionLegacyJob) && sessionLegacyJob.id === sessKeys[0]
        && JSON.stringify(normalizedSession.tasks[sessKeys[0]]) !== JSON.stringify(sessionLegacyJob)) {
      normalizedSession.tasks[sessKeys[0]] = sessionLegacyJob;
      normalizedSession.activeTaskId = sessKeys[0];
    }
    const restoredFromLocal = !hadSessionJob && Object.keys(recoveryTasks).length > 0;

    const workingTasks = {};
    const originalRunIds = {};
    let activeTaskId = null;
    if (hadSessionJob) {
      for (const [id, rawJob] of Object.entries(normalizedSession.tasks)) {
        workingTasks[id] = retireDraftNotice(migrateDelivery(rawJob));
        originalRunIds[id] = rawJob?.runId ?? null;
      }
      activeTaskId = normalizedSession.activeTaskId;
    } else if (restoredFromLocal) {
      for (const [id, recJob] of Object.entries(recoveryTasks)) {
        // Rebind only to an exact URL; additionally require the dot conversation
        // identity captured from visible message elements, when available.
        originalRunIds[id] = recJob?.runId ?? null;
        workingTasks[id] = { ...recJob, tabId: null, runId: token(), autoDiscardableChanged: false, discardProtection: 'pending' };
      }
      activeTaskId = normalizedRecovery.activeTaskId;
    }

    const taskIds = Object.keys(workingTasks);
    const isSingleTask = taskIds.length <= 1;
    const rejoinEntries = [];
    const pausedByActivation = [];
    const pausedByRecoverPause = [];
    const restoredToLog = [];

    for (const id of taskIds) {
      let job = workingTasks[id];
      const saved = Object.hasOwn(recoveryTasks, id) ? recoveryTasks[id] : null;
      const isMirror = isSingleTask || id === activeTaskId;
      const taskActivationRun = typeof pendingActivationRunsMap[id] === 'string'
        ? pendingActivationRunsMap[id]
        : (isMirror && typeof activationRun === 'string' ? activationRun : null);
      const taskPauseRun = typeof pauseRunsMap[id] === 'string'
        ? pauseRunsMap[id]
        : (isMirror && typeof pauseRun === 'string' ? pauseRun : null);
      const originalRunId = originalRunIds[id];
      const recoverPause = typeof taskPauseRun === 'string' && job?.enabled && (originalRunId === taskPauseRun || job.runId === taskPauseRun);

      if (job && job.unknownRecoveryVersion !== UNKNOWN_RECOVERY_VERSION) {
        const interruptedNotice = [
          '上周期执行被中断；完整间隔后继续，未立即重发。',
          'The previous cycle was interrupted; continuing after a full interval without an immediate resend.',
          '发送期间目标关闭，结果未确认；完整间隔后检查原页面。',
          'The target closed during sending; the result is unconfirmed. Checking the original page after a full interval.',
          '发送期间页面改变，结果未确认；完整间隔后检查原地址。',
          'The page changed during sending; the result is unconfirmed. Checking the original URL after a full interval.',
        ].includes(job.statusText);
        const unresolved = job.fullAutoApproval !== true && job.enabled === true && job.phase === 'idle'
          && (job.lastResult === 'unknown' || interruptedNotice || Number.isSafeInteger(job.unknownCount) && job.unknownCount > 0);
        job = { ...job, unknownRecoveryVersion: UNKNOWN_RECOVERY_VERSION,
          ...(unresolved ? { enabled: false, nextAt: null, needsAttention: true,
            statusText: t('提交结果未确认；已暂停，请检查会话后再继续。') } : {}) };
        if (unresolved) await recordActivityEvent('unconfirmed', t('提交结果未确认；已暂停，请检查会话后再继续。'),
          jobLogContext(job, null, { code: 'pause-unconfirmed', trigger: 'initialize' }));
      }
      // Older workers could return to idle on tab loss without clearing a manual intent.
      const orphanedManual = job?.enabled && job.phase === 'idle' && job.manualSubmissionPending === true;
      let resumeInvocation = null;
      if (hadSessionJob && job?.enabled && job.phase === 'sending' && ['send', 'takeover-reply'].includes(job.runKind)
        && saved?.enabled && saved.phase === 'sending' && saved.id === job.id && saved.runId === job.runId
        && saved.tabId === job.tabId && saved.url === job.url && !saved.manualSubmissionPending
        && job.preDispatch === false && job.editorCommitRunId === job.runId && !job.manualSubmissionPending
        && !recoverPause && !taskActivationRun && Number.isInteger(job.tabId)) {
        let handle = Object.hasOwn(sessionInvocationsMap, id)
          ? (isPlainObj(sessionInvocationsMap[id]) ? sessionInvocationsMap[id] : null)
          : null;
        if (isSingleTask || (isMirror && !Object.hasOwn(sessionInvocationsMap, id))) {
          const legacyHandleRes = await chrome.storage.session.get(DOM_INVOCATION).catch(() => null);
          if (legacyHandleRes === null) {
            handle = null;
          } else if (legacyHandleRes[DOM_INVOCATION] !== undefined) {
            handle = legacyHandleRes[DOM_INVOCATION];
          }
        }
        if (handle && handle.runId === job.runId && handle.tabId === job.tabId
          && typeof handle.documentId === 'string' && handle.documentId
          && typeof handle.resultToken === 'string' && handle.resultToken) {
          resumeInvocation = handle;
          job = { ...job, runDeadline: Date.now() + EXECUTION_MS,
            statusText: t('后台已恢复，正在核对原页面的发送进度，不会重新发送。') };
          await recordActivityEvent('interrupted', job.statusText,
            jobLogContext(job, null, { code: 'worker-interrupted', trigger: 'initialize' }));
        }
      }
      if (!resumeInvocation && (job?.phase === 'sending' || orphanedManual)) {
        if (!orphanedManual && job.runKind === 'approval-check') {
          job = { ...job, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, runId: token(), runDeadline: null,
            nextAt: job.enabled ? Math.max(job.nextAt || 0, Date.now() + RETRY_MS) : null };
        } else if (job.preDispatch === true && job.manualSubmissionPending !== true && ['send', 'takeover-reply'].includes(job.runKind)) {
          const preDispatchRunKind = job.runKind;
          job = { ...job, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, runId: token(), runDeadline: null,
            needsAttention: false, nextAt: job.enabled ? Math.max(job.nextAt || 0, Date.now() + 3000) : null,
            statusText: job.enabled ? t('发送启动前后台中断；任务保持启用并自动恢复。') : job.statusText };
          await recordActivityEvent('interrupted', t('发送启动前后台中断；任务保持启用并自动恢复。'),
            jobLogContext({ ...job, runKind: preDispatchRunKind }, null, { code: 'worker-interrupted', trigger: 'initialize' }));
        } else {
          const interruptedRunKind = job.runKind;
          const readOnly = !orphanedManual && job.runKind === 'reply-check';
          const manualUnconfirmed = job.manualSubmissionPending === true;
          const deadline = job.runDeadline;
          const submissionFenceUntil = !readOnly && Number.isFinite(deadline) && deadline > Date.now()
            ? Math.max(Number.isFinite(job.submissionFenceUntil) ? job.submissionFenceUntil : 0, deadline) : job.submissionFenceUntil;
          const fullAutoKeep = job.fullAutoApproval === true;
          job = { ...job, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, runId: token(), runDeadline: null, submissionFenceUntil, awaitingReply: readOnly ? job.awaitingReply : false, unknownCount: (job.unknownCount || 0) + (readOnly ? 0 : 1), nextAt: (readOnly || fullAutoKeep) ? Date.now() + (readOnly ? RETRY_MS : job.intervalMinutes * 60_000) : null, enabled: (readOnly || fullAutoKeep) ? job.enabled : false, manualSubmissionPending: false, statusText: manualUnconfirmed ? (fullAutoKeep ? t('本周期结果未知；未立即重试，将在下一正常周期继续。') : t('手动提交结果未确认；已暂停，请检查会话后再继续。')) : readOnly ? t('回复检查被中断；恢复后继续等待新回复。') : (fullAutoKeep ? t('本周期结果未知；未立即重试，将在下一正常周期继续。') : t('发送期间后台中断；已暂停，请检查会话后再继续。')), needsAttention: !readOnly && !fullAutoKeep };
          await recordActivityEvent('interrupted', readOnly ? t('只读回复检查被中断；仍等待新回复。') : (fullAutoKeep ? t('本周期结果未知；未立即重试，将在下一正常周期继续。') : t('发送期间后台中断；已暂停，请检查会话后再继续。')),
            jobLogContext({ ...job, runKind: interruptedRunKind }, null, { code: 'worker-interrupted', trigger: 'initialize' }));
        }
      }
      if (restoredFromLocal && job && !job.tabId && !recoverPause && job.enabled && (!job.nextAt || job.nextAt <= Date.now())) {
        job.nextAt = Date.now() + 3000;
        job.statusText = t('已从重启中恢复；正在连接目标页面并继续推进…');
      }
      if (job) {
        const deadlines = [job.submissionFenceUntil, saved?.submissionFenceUntil, localFenceMap[id],
          !resumeInvocation && hasInterruptedSubmission(saved) ? saved.runDeadline : null]
          .filter(value => Number.isFinite(value) && value > Date.now());
        if (deadlines.length) job = { ...job, submissionFenceUntil: Math.max(...deadlines) };
      }
      workingTasks[id] = job;
      if (typeof taskActivationRun === 'string' && job?.enabled && job.runId === taskActivationRun
          && !(saved?.enabled && saved.id === job.id && saved.runId === taskActivationRun)) {
        pausedByActivation.push(job);
      } else if (job?.enabled && recoverPause) {
        pausedByRecoverPause.push(job);
      } else {
        if (resumeInvocation) rejoinEntries.push({ job, resumeInvocation });
        if (restoredFromLocal && job && !recoverPause) restoredToLog.push(job);
      }
    }

    await (async () => {
      const initDiagnosticEpoch = diagnosticEpoch;
      try {
        const barrierRes = await raceWithTimeout(diagnosticClearBarrier.catch(() => undefined), 1000);
        if (barrierRes.timedOut || barrierRes.error || initDiagnosticEpoch !== diagnosticEpoch || incidentDiscardPrevious) {
          if (barrierRes.timedOut) diagnosticFailure(initDiagnosticEpoch);
          return;
        }
        const readRes = await raceWithTimeout(readUntilInvalidated(() => chrome.storage.local.get('incidentDeliveries'), diagnosticReadInvalidation), 1000);
        if (readRes.timedOut || readRes.error || readRes.value?.invalidated || readRes.value?.error || initDiagnosticEpoch !== diagnosticEpoch || incidentDiscardPrevious) {
          if (readRes.timedOut || readRes.error || readRes.value?.error) diagnosticFailure(initDiagnosticEpoch);
          return;
        }
        const rawInit = readRes.value?.value?.incidentDeliveries;
        if (rawInit === undefined) {
          if (initDiagnosticEpoch === diagnosticEpoch && !incidentDiscardPrevious) incidentDeliveriesCleaned = true;
          return;
        }
        const cleanedInit = retainIncidentTraces((Array.isArray(rawInit) ? rawInit : [])
          .map(sanitizeDeliveryDiagnostics)
          .filter(isIncidentTrace));
        if (!Array.isArray(rawInit) || JSON.stringify(cleanedInit) !== JSON.stringify(rawInit)) {
          if (initDiagnosticEpoch !== diagnosticEpoch || incidentDiscardPrevious) return;
          const initWrite = chrome.storage.local.set({ incidentDeliveries: cleanedInit });
          diagnosticStorageWrite = initWrite;
          const writeRes = await raceWithTimeout(initWrite, 1000);
          if (writeRes.timedOut || writeRes.error) {
            throw writeRes.error || new Error('init-incident-prune-timeout');
          }
          if (initDiagnosticEpoch === diagnosticEpoch && !incidentDiscardPrevious) {
            incidentDeliveriesCleaned = true;
          }
        } else if (initDiagnosticEpoch === diagnosticEpoch && !incidentDiscardPrevious) {
          incidentDeliveriesCleaned = true;
        }
      } catch {
        diagnosticFailure(initDiagnosticEpoch);
      }
    })();

    for (const badJob of pausedByActivation) {
      await pauseLocked(badJob, t('启动尚未保存时后台中断；任务已暂停，未发送消息。'), 'scheduler-error',
        jobLogContext(badJob, null, { code: 'activation-interrupted', trigger: 'initialize' }));
      delete workingTasks[badJob.id];
    }
    await chrome.storage.session.remove([ACTIVATION_MARKER, PENDING_ACTIVATION_RUNS_KEY]).catch(() => undefined);

    for (const pJob of pausedByRecoverPause) {
      await pauseLocked(pJob, t('已恢复上次的暂停操作；不会继续定时发送。'), 'interrupted',
        jobLogContext(pJob, null, { code: 'pause-restored', trigger: 'initialize' }));
      delete workingTasks[pJob.id];
    }

    const remainingIds = Object.keys(workingTasks);
    if (remainingIds.length > 0) {
      const awake = await syncPower(workingTasks);
      const nextActiveId = activeTaskId && Object.hasOwn(workingTasks, activeTaskId) ? activeTaskId : remainingIds[0];
      for (const id of remainingIds) {
        workingTasks[id].systemAwake = awake && workingTasks[id].enabled && workingTasks[id].keepAwake === true;
      }
      if (isSingleTask && workingTasks[nextActiveId]?.enabled === false) {
        // Use the same paused-write fallback as a live Pause. If storage fails,
        // persist the submission deadline before removing stale recovery data.
        await setJob(workingTasks[nextActiveId], nextActiveId);
      } else {
        const nextInvocations = { ...sessionInvocationsMap };
        for (const id of remainingIds) {
          if (workingTasks[id].phase !== 'sending') delete nextInvocations[id];
        }
        await chrome.storage.session.set({
          [TASKS_KEY]: workingTasks,
          [ACTIVE_TASK_ID_KEY]: nextActiveId,
          job: workingTasks[nextActiveId] || null,
          [ACTIVE_DOM_INVOCATIONS_KEY]: nextInvocations,
          ...(workingTasks[nextActiveId]?.phase !== 'sending' ? { [DOM_INVOCATION]: null } : {}),
        });
        await chrome.storage.local.set({
          [RESUME_TASKS_KEY]: workingTasks,
          resumeJob: workingTasks[nextActiveId] || null,
        });
      }
    } else if (!pausedByActivation.length && !pausedByRecoverPause.length) {
      await syncPower(null);
    }

    const latestTasks = await getTasks();
    try {
      await syncAlarm(latestTasks);
    } catch {
      for (const item of Object.values(latestTasks)) {
        if (item?.enabled) {
          await pauseLocked(item, t('后台计时器不可用，未启动任务。'), 'scheduler-error',
            jobLogContext(item, null, { code: 'alarm-unavailable', trigger: 'initialize' }));
        }
      }
      return;
    }

    if (restoredToLog.length > 0) {
      const storedRestored = await chrome.storage.session.get([BROWSER_RESTORED_IDS_KEY, 'browserRestoredLoggedJobId']).catch(() => ({}));
      const loggedSet = new Set(Array.isArray(storedRestored?.[BROWSER_RESTORED_IDS_KEY]) ? storedRestored[BROWSER_RESTORED_IDS_KEY] : []);
      if (typeof storedRestored?.browserRestoredLoggedJobId === 'string' && storedRestored.browserRestoredLoggedJobId) {
        loggedSet.add(storedRestored.browserRestoredLoggedJobId);
      }
      let loggedUpdated = false;
      for (const rJob of restoredToLog) {
        if (loggedSet.has(rJob.id)) continue;
        await recordActivityEvent('browser-restored',
          rJob.enabled ? t('已恢复任务设置；等待唯一匹配的原目标页面。') : t('已恢复上次的暂停操作；不会继续定时发送。'),
          jobLogContext(rJob, null, { code: rJob.enabled ? 'browser-session-restored' : 'pause-restored', trigger: 'initialize' }));
        loggedSet.add(rJob.id);
        loggedUpdated = true;
      }
      if (loggedUpdated) {
        const nextArr = [...loggedSet].slice(-64);
        await chrome.storage.session.set({
          [BROWSER_RESTORED_IDS_KEY]: nextArr,
          browserRestoredLoggedJobId: activeTaskId || nextArr.at(-1) || null,
        }).catch(() => undefined);
      }
    }

    await updateBadge(latestTasks);

    // Register pending receivers for every rejoined invocation before releasing queued page messages.
    if (rejoinEntries.length > 0) {
      const read = await raceWithTimeout(chrome.storage.local.get('deliveryDiagnostics'));
      const traces = read.value?.deliveryDiagnostics;
      for (const { job: rJob, resumeInvocation } of rejoinEntries) {
        const current = latestTasks[rJob.id] || rJob;
        const trace = Array.isArray(traces) ? sanitizeDeliveryDiagnostics(traces.find(item =>
          item?.sequence === resumeInvocation.sequence && item?.startedAt === resumeInvocation.startedAt && item?.state === 'running')) : null;
        void rejoinDomInvocation(current, resumeInvocation, trace).catch(() => {
          // A failed settlement must not leave a sending job with no owner.
          void finishRound(current, { status: 'unknown', diagnosticCode: 'execution-exception' }).catch(() => undefined);
        });
      }
    }
    for (const item of Object.values(latestTasks)) {
      if (item?.enabled && Number.isInteger(item.tabId)) {
        pingDialogObserver(item.tabId, true, item.url);
        syncTabKeepWarm(item.tabId, shouldProtectTabNow(item, cachedMemoryPolicy).keepWarm);
      }
    }
  });
}
let initialized = initialize();
initialized.catch(() => { initialized = null; });
async function ensureInitialized() {
  if (!initialized) {
    const attempt = initialize();
    initialized = attempt;
    attempt.catch(() => { if (initialized === attempt) initialized = null; });
  }
  await initialized;
}
/* @cws-device-start */
let bootRecoveryInitiated = false;
const officialRecovery = createOfficialBrowserRecovery({
  runtime: chrome.runtime,
  permissions: chrome.permissions,
  storageLocal: chrome.storage?.local,
  storageSession: chrome.storage?.session,
  alarms: chrome.alarms,
  locks: globalThis.navigator?.locks,
  async recordDiagnostic(diagnostic, trigger) {
    const clean = sanitizeNativeBridgeDiagnostic(diagnostic);
    if (!clean) return;
    const mappedTrigger = trigger === 'alarm' ? 'alarm' : trigger === 'startup' ? 'startup' : 'initialize';
    const event = nativeBridgeEvent(clean);
    await recordActivityEvent(event, event === 'ready' ? t('本机控制桥调用完成。') : t('本机控制桥调用失败。'),
      { ...clean, trigger: mappedTrigger });
  },
});
void initialized.then(async () => {
  await Promise.resolve();
  if (!bootRecoveryInitiated) {
    bootRecoveryInitiated = true;
    await officialRecovery.runRecovery({ trigger: 'initialize' });
  }
}).catch(() => undefined);
/* @cws-device-end */
async function readDiagnosticsState() {
  let timer, local, session;
  const readLocal = Promise.resolve().then(() => chrome.storage.local.get(['logs', 'deliveryDiagnostics', 'diagnosticsHealth']))
    .then(value => { local = value; }, () => undefined);
  const readSession = Promise.resolve().then(() => chrome.storage.session.get('diagnosticsHealth'))
    .then(value => { session = value; }, () => undefined);
  try {
    await Promise.race([Promise.all([readLocal, readSession]), new Promise(resolve => { timer = setTimeout(resolve, 250); })]);
    const readIncomplete = !local || !session;
    const degraded = [session?.diagnosticsHealth, local?.diagnosticsHealth]
      .find(health => health?.persistence === 'degraded');
    return { ...(local ? { logs: local.logs || [], deliveryDiagnostics: local.deliveryDiagnostics || [] } : {}),
      diagnosticsHealth: degraded || (readIncomplete ? { persistence: 'unknown', writeFailures: 0 } :
        (session.diagnosticsHealth || local.diagnosticsHealth)),
      diagnosticsReadIncomplete: readIncomplete };
  } finally { clearTimeout(timer); }
}
async function readConfigState() {
  let timer;
  try {
    return await Promise.race([
      getConfig().then(config => ({ configAvailable: true, config }), () => ({ configAvailable: false })),
      new Promise(resolve => { timer = setTimeout(() => resolve({ configAvailable: false }), 250); }),
    ]);
  } finally { clearTimeout(timer); }
}
function pingDialogObserver(tabId, reset = false, expectedUrl = null) {
  if (!Number.isInteger(tabId)) return;
  const now = Date.now();
  if (reset) {
    lastDialogPingAt.delete(tabId);
  } else {
    if (now - (lastDialogPingAt.get(tabId) || 0) < 400) return;
    lastDialogPingAt.delete(tabId);
    lastDialogPingAt.set(tabId, now);
    if (lastDialogPingAt.size > 64) {
      for (const [id, at] of lastDialogPingAt) {
        if (!Number.isFinite(at) || now - at >= 300_000) lastDialogPingAt.delete(id);
      }
      while (lastDialogPingAt.size > 64) {
        lastDialogPingAt.delete(lastDialogPingAt.keys().next().value);
      }
    }
  }
  try {
    Promise.resolve(chrome.tabs.sendMessage(tabId, { type: 'SCAN_DIALOG_CONTEXT', reset })).catch(() => {
      if (chrome.runtime?.onInstalled) {
        if (typeof expectedUrl === 'string' && expectedUrl && !/^https:\/\//i.test(expectedUrl)) return;
        const injectObserver = () => {
          instrumentedExecuteScript({ target: { tabId }, files: ['dialog-classifier.js', 'content.js'] })
            .then(frames => {
              if (typeof expectedUrl === 'string' && expectedUrl) recordVerifiedTopDocument(tabId, expectedUrl, frames);
              return chrome.tabs.sendMessage(tabId, { type: 'SCAN_DIALOG_CONTEXT', reset });
            })
            .catch(() => undefined);
        };
        if (typeof chrome.tabs?.get === 'function') {
          Promise.resolve(chrome.tabs.get(tabId)).then(tab => {
            if (!tab || tab.discarded || tab.frozen) return;
            if (typeof tab.url === 'string' && tab.url && !/^https:\/\//i.test(tab.url)) return;
            injectObserver();
          }).catch(() => undefined);
        } else {
          injectObserver();
        }
      }
    });
  } catch {}
}

async function handleDialogException(message, sender) {
  const { kind, surface, evidence, composerPresent } = message;
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
      typeof sender.url !== 'string' || !['session-expired', 'oauth-popup', 'unknown-modal'].includes(kind)) return { ok: false };
  const outcome = await transact(async () => {
    const tasks = await getTasks();
    const taskId = findTaskIdForTab(tasks, sender.tab.id);
    const job = taskId ? tasks[taskId] : null;
    if (!job?.enabled || !senderMatchesTarget(sender, job.tabId, job.url)) return { ok: false };
    const cap = captureTaskIntent(job.id);
    const cleanEvidence = Array.isArray(evidence) ? evidence.filter(item => typeof item === 'string').slice(0, 8) : undefined;
    const baseDiag = jobLogContext(job, null, {
      code: kind === 'session-expired' ? 'session-expired' : kind === 'oauth-popup' ? 'oauth-popup' : 'unknown-modal',
      trigger: 'observer',
      ...(typeof surface === 'string' ? { surface } : {}),
      ...(cleanEvidence?.length ? { evidence: cleanEvidence } : {}),
      ...(typeof composerPresent === 'boolean' ? { composerPresent } : {}),
    });
    if (kind === 'unknown-modal') {
      const dedupKey = `${job.id}:${sender.tab.id}:${kind}:${typeof surface === 'string' ? surface : ''}:${cleanEvidence?.join('|') || ''}`;
      const now = Date.now();
      const prev = exceptionDedupMap.get(dedupKey);
      if (prev && now - prev.at < 600_000) {
        prev.suppressedCount += 1;
        return { ok: true, deduplicated: true };
      }
      const priorSuppressed = prev?.suppressedCount || 0;
      setExceptionDedupEntry(dedupKey, { at: now, suppressedCount: 0 }, now);
      await recordActivityEvent('exception-detected', t('检测到未知对话框，需要手动检查。'), {
        ...baseDiag,
        ...(priorSuppressed > 0 ? { suppressedCount: priorSuppressed } : {}),
      });
    } else if (kind === 'oauth-popup' && (job.autoAuthorizeTakeover === true || job.fullAutoApproval === true) && takeoverTargetAllowed(job)) {
      return { ok: true, delegateTakeover: true, taskId: job.id, cap };
    } else if (job.fullAutoApproval === true) {
      const code = kind === 'session-expired' ? 'session-expired' : 'oauth-required';
      const msg = kind === 'session-expired' ? t('检测到会话过期，任务保持启用，将在下一周期重试。') : t('检测到需要手动登录或 OAuth 授权的弹窗；任务保持启用，将在下一周期重试。');
      const { next, shouldLog } = fullAutoHoldHumanState(job, { status: 'blocked', requestType: 'oauth-or-login' }, code, msg);
      if (shouldLog) await recordActivityEvent('held-human-only', msg, { ...baseDiag, code });
      await setJob(next, next.id);
      await syncAlarm(next);
      await updateBadge(next);
    } else {
      await pauseLocked(job,
        kind === 'session-expired' ? t('检测到会话过期，请重新登录后再继续。') : t('检测到登录授权弹窗，请手动完成后再继续。'),
        'paused', {
          ...baseDiag,
          code: kind === 'session-expired' ? 'session-expired' : 'oauth-required',
        });
    }
    return { ok: true };
  });
  if (outcome?.delegateTakeover && isTaskIntentCurrent(outcome.taskId, outcome.cap)) {
    return await handlePagePromptObserved(sender, 'takeover');
  }
  return outcome;
}

async function handlePagePromptObserved(sender, mode, payload = null) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)
      || typeof sender.url !== 'string') return { ok: false };
  const payloadFp = typeof payload?.fingerprint === 'string' && /^[0-9a-f]{8}$/.test(payload.fingerprint) ? payload.fingerprint : null;
  const claimResult = await transact(async () => {
    const tasks = await getTasks();
    const taskId = findTaskIdForTab(tasks, sender.tab.id);
    const job = taskId ? tasks[taskId] : null;
    if (!job?.enabled) return { claim: null, transient: false };
    if (!senderMatchesTarget(sender, job.tabId, job.url)) {
      return { claim: null, transient: false };
    }
    if (mode === 'approval' && job.autoAllow !== true && job.fullAutoApproval !== true) return { claim: null, transient: false };
    if (mode === 'takeover' && ((job.autoAuthorizeTakeover !== true && job.fullAutoApproval !== true) || !takeoverTargetAllowed(job) || takeoverCapReached(job))) {
      return { claim: null, transient: false };
    }
    if (mode === 'decision') {
      if (!decisionTargetAllowed(job)) return { claim: null, transient: false };
      if (payloadFp && (job.pendingRecovery?.decisionFingerprint === payloadFp
          || (job.agentStatus?.state === 'still-blocked' && job.agentStatus?.decisionFingerprint === payloadFp))) {
        return { claim: null, alreadyTracked: true };
      }
    }
    if (job.phase !== 'idle') return { claim: null, transient: true };
    const claimed = { ...job, phase: 'sending', runKind: 'approval-check', runId: token(), runDeadline: Date.now() + EXECUTION_MS };
    registerPendingRunId(claimed.runId, claimed.id);
    try {
      await setJob(claimed, claimed.id);
    } catch {
      // A failed recovery write can leave the session claim visible. No page
      // was admitted, so revoke that claim and restore the matching idle job.
      pendingRunIds.delete(claimed.runId);
      addRevokedRun(claimed.runId);
      const current = await getJob(job.id);
      if (current?.id === job.id && current.runId === claimed.runId) {
        await setJob(job, job.id).catch(() => undefined);
      }
      return { claim: null, handled: false };
    }
    return { claim: { claimed, version: globalEpoch, cap: captureTaskIntent(job.id) }, transient: false };
  });
  if (claimResult.alreadyTracked) return { ok: true, handled: true, decisionHandled: false };
  if (claimResult.transient) return { ok: false, transient: true, handled: false };
  const claim = claimResult.claim;
  if (!claim) return claimResult.handled === false ? { ok: false, handled: false } : { ok: false };
  const observedStartedAt = Date.now();
  let res = null;
  try {
    const tab = await chrome.tabs.get(claim.claimed.tabId);
    if (!isTaskIntentCurrent(claim.claimed.id, claim.cap)) throw fail(t('此操作已被较新的开始或暂停操作取消。'));
    if (revokedRuns.has(claim.claimed.runId)) throw fail(t('本次执行已取消。'));
    const liveUrl = normalizeUrl(tab.url);
    const pendingLiveUrl = tab.pendingUrl ? normalizeUrl(tab.pendingUrl) : '';
    const tabUrlOk = liveUrl === claim.claimed.url || isSameSessionUrlPromotion(claim.claimed.url, liveUrl);
    const pendingUrlOk = !pendingLiveUrl
      || pendingLiveUrl === liveUrl
      || (liveUrl === claim.claimed.url && isSameSessionUrlPromotion(claim.claimed.url, pendingLiveUrl));
    if (!tabUrlOk || !pendingUrlOk) {
      throw fail(t('目标标签页已关闭或切换，请重新选择目标对话。'));
    }
    if (liveUrl !== claim.claimed.url) {
      const promoted = await transact(async () => {
        const current = await getJob(claim.claimed.id);
        if (!current?.enabled || current.runId !== claim.claimed.runId || current.tabId !== tab.id) return null;
        if (current.url === liveUrl) return current;
        if (!isSameSessionUrlPromotion(current.url, liveUrl)) return null;
        const nextJob = { ...current, url: liveUrl };
        await setJob(nextJob, nextJob.id);
        promoteInFlightRunState(current, liveUrl);
        return nextJob;
      });
      if (!promoted) throw fail(t('目标标签页已关闭或切换，请重新选择目标对话。'));
      claim.claimed.url = promoted.url;
    }
    res = await probe(tab, claim.claimed, claim.claimed.targetIdentity,
      claim.claimed.autoAllow === true || claim.claimed.fullAutoApproval === true,
      claim.claimed.autoAuthorizeTakeover === true || claim.claimed.fullAutoApproval === true,
      mode === 'takeover' || claim.claimed.fullAutoApproval === true, sender.documentId,
      mode === 'decision' || claim.claimed.decisionPolicy?.enabled === true || claim.claimed.fullAutoApproval === true);
  } catch {
    res = null;
  } finally {
    pendingRunIds.delete(claim.claimed.runId);
  }
  const settlement = await transact(async () => {
    const current = await getJob(claim.claimed.id);
    if (!current || current.id !== claim.claimed.id || current.runId !== claim.claimed.runId
        || !current.enabled || current.phase !== 'sending') return { ok: false, handled: true };
    const cleared = { ...current, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, runDeadline: null };
    const obsDiag = (code, extra = {}) => ({
      ...jobLogContext({ ...cleared, runKind: 'approval-check' }, null, extra),
      durationMs: Math.max(0, Date.now() - observedStartedAt),
      trigger: 'observer',
      ...res?.executionDiagnostic,
      ...(typeof res?.surface === 'string' ? { surface: res.surface } : {}),
      ...(typeof res?.optionKind === 'string' ? { optionKind: res.optionKind } : {}),
      ...(DECISION_REQUEST_TYPES.includes(res?.requestType) ? { requestType: res.requestType } : {}),
      ...(DECISION_POLICY_OUTCOMES.includes(res?.policyOutcome) ? { policyOutcome: res.policyOutcome } : {}),
      ...(typeof res?.decisionFingerprint === 'string' ? { decisionFingerprint: res.decisionFingerprint } : {}),
      ...(Number.isSafeInteger(res?.optionCount) ? { optionCount: res.optionCount } : {}),
      ...(Array.isArray(res?.evidenceFlags) && res.evidenceFlags.length ? { evidence: res.evidenceFlags } : {}),
      code,
    });
    const obsNow = Date.now();
    if (res?.status === 'busy' && res.diagnosticCode === 'hold-human-only') {
      const msg = t('检测到仅限人工处理的步骤（如验证码、登录、密码、支付或法务确认）；任务保持启用，将在下一周期重试。');
      const { next, shouldLog } = fullAutoHoldHumanState(cleared, res, 'hold-human-only', msg, obsNow);
      if (shouldLog) await recordActivityEvent('held-human-only', msg, obsDiag('hold-human-only'));
      await setJob(next, next.id);
      await syncAlarm(next);
      await updateBadge(next);
      return { ok: true, handled: true, clearRecoveryAlarm: true, jobId: next.id };
    }
    if (res?.status === 'blocked' && res.diagnosticCode === 'oauth-required') {
      if (cleared.fullAutoApproval === true) {
        const msg = t('检测到需要手动登录或 OAuth 授权的弹窗；任务保持启用，将在下一周期重试。');
        const { next, shouldLog } = fullAutoHoldHumanState(cleared, res, 'oauth-required', msg, obsNow);
        if (shouldLog) await recordActivityEvent('held-human-only', msg, obsDiag('oauth-required'));
        await setJob(next, next.id);
        await syncAlarm(next);
        await updateBadge(next);
        return { ok: true, handled: true, clearRecoveryAlarm: true, jobId: next.id };
      }
      cleared.lastResult = res.status;
      cleared.lastDiagnosticCode = 'oauth-required';
      await pauseLocked(cleared, t('检测到需要手动登录或 OAuth 授权的弹窗；已暂停，请手动完成后再继续。'), 'paused', obsDiag('oauth-required'));
      return { ok: true, handled: true };
    }
    if (res?.status === 'blocked' && res.diagnosticCode === 'captcha-required') {
      if (cleared.fullAutoApproval === true) {
        const msg = t('检测到需要人工完成人机验证或密码/验证码；任务保持启用，将在下一周期重试。');
        const { next, shouldLog } = fullAutoHoldHumanState(cleared, res, 'captcha-required', msg, obsNow);
        if (shouldLog) await recordActivityEvent('held-human-only', msg, obsDiag('captcha-required'));
        await setJob(next, next.id);
        await syncAlarm(next);
        await updateBadge(next);
        return { ok: true, handled: true, clearRecoveryAlarm: true, jobId: next.id };
      }
      cleared.lastResult = res.status;
      cleared.lastDiagnosticCode = 'captcha-required';
      await pauseLocked(cleared, t('检测到需要人工完成人机验证或密码/验证码；已暂停，请手动完成后再继续。'), 'paused', obsDiag('captcha-required'));
      return { ok: true, handled: true };
    }
    if (res?.status === 'blocked' && res.diagnosticCode === 'decision-blocked-safety') {
      if (cleared.fullAutoApproval === true) {
        const msg = t('检测到仅限人工确认的安全步骤；任务保持启用，将在下一周期重试。');
        const { next, shouldLog } = fullAutoHoldHumanState(cleared, res, 'decision-blocked-safety', msg, obsNow);
        if (shouldLog) await recordActivityEvent('held-human-only', msg, obsDiag('decision-blocked-safety'));
        await setJob(next, next.id);
        await syncAlarm(next);
        await updateBadge(next);
        return { ok: true, handled: true, decisionHandled: false, clearRecoveryAlarm: true, jobId: next.id };
      }
      cleared.lastResult = res.status;
      cleared.lastDiagnosticCode = 'decision-blocked-safety';
      await pauseLocked(cleared, res.message || t('检测到需要签署协议或绑定条款确认，已拦截自动决策并等待人工处理。'), 'blocked', obsDiag('decision-blocked-safety'));
      return { ok: true, handled: true, decisionHandled: false };
    }
    if (res?.status === 'blocked' && res.diagnosticCode === 'decision-still-blocked') {
      const replyTok = cleared.fullAutoApproval === true ? decisionStillBlockedToken(res) : null;
      const willReply = cleared.fullAutoApproval === true && decisionTargetAllowed(cleared) && Boolean(replyTok) && replyTok !== cleared.lastTakeoverToken;
      const next = {
        ...cleared,
        pendingRecovery: undefined,
        nextAt: obsNow + RETRY_MS,
        needsAttention: !willReply,
        lastResult: 'blocked',
        lastDiagnosticCode: 'decision-still-blocked',
        agentStatus: makeAgentStatus({
          state: 'still-blocked',
          requestType: res.requestType,
          policyOutcome: 'still-blocked',
          decisionFingerprint: res.decisionFingerprint || null,
          recoveryStep: current.pendingRecovery?.verifyStep || current.agentStatus?.recoveryStep || 0,
          lastVerifiedAt: obsNow,
        }, current.agentStatus, obsNow),
        statusText: willReply
          ? t('检测到决策卡仍处于阻塞状态，准备发送提示词授权回复。')
          : (res.message || t('已执行一次自动选择但仍被阻塞，请人工接管处理。')),
      };
      await setJob(next, next.id);
      await syncAlarm(next);
      if (current.agentStatus?.state !== 'still-blocked' || current.agentStatus?.decisionFingerprint !== res.decisionFingerprint) {
        await recordActivityEvent('action-executed-but-still-blocked', next.statusText, obsDiag('decision-still-blocked'));
      }
      await updateBadge(next);
      if (willReply) {
        return { ok: true, handled: true, decisionHandled: true, clearRecoveryAlarm: true, triggerTakeover: true, takeoverKind: 'decision-still-blocked', token: replyTok, language: res.takeoverLanguage ?? null, jobId: next.id, cap: claim.cap };
      }
      return { ok: true, handled: true, decisionHandled: false, clearRecoveryAlarm: true, jobId: next.id };
    }
    if (res?.status === 'blocked' && (res.pauseJob === true || res.revokedPermission === true)) {
      cleared.lastResult = res.status;
      cleared.lastDiagnosticCode = res.diagnosticCode || 'target-closed';
      await pauseLocked(cleared, res.message || t('该站点的可选页面权限已被撤销；任务已暂停，请重新授权后再继续。'), 'paused', obsDiag(res.diagnosticCode || 'target-closed'));
      return { ok: true, handled: true };
    }
    if (res?.status === 'busy' && res.diagnosticCode === 'decision-policy-acted') {
      const next = { ...cleared, lastResult: 'busy', lastDiagnosticCode: 'decision-policy-acted' };
      const buildObsDiag = (code, _job, extra = {}) => obsDiag(code, extra);
      await applyDecisionActionExecuted(next, res, buildObsDiag, obsNow);
      await setJob(next, next.id);
      await syncAlarm(next);
      await updateBadge(next);
      const replyTok = cleared.fullAutoApproval === true ? decisionStillBlockedToken(res) : null;
      const willReply = cleared.fullAutoApproval === true && decisionTargetAllowed(cleared) && Boolean(replyTok) && replyTok !== cleared.lastTakeoverToken;
      if (willReply) {
        return { ok: true, handled: true, decisionHandled: true, scheduleRecoveryVerify: true, triggerTakeover: true, takeoverKind: 'decision-selected', token: replyTok, language: res.takeoverLanguage ?? null, jobId: next.id, cap: claim.cap };
      }
      return { ok: true, handled: true, decisionHandled: true, scheduleRecoveryVerify: true, jobId: next.id, cap: claim.cap };
    }
    if (res?.status === 'busy' && res.diagnosticCode === 'decision-required') {
      const next = {
        ...cleared,
        pendingRecovery: undefined,
        nextAt: obsNow + RETRY_MS,
        needsAttention: true,
        lastResult: 'busy',
        lastDiagnosticCode: 'decision-required',
        agentStatus: makeAgentStatus({
          state: 'waiting-decision',
          requestType: res.requestType,
          policyOutcome: res.policyOutcome,
          decisionFingerprint: res.decisionFingerprint || null,
          recoveryStep: 0,
        }, current.agentStatus, obsNow),
        statusText: res.message || t('目标页面等待人工决策；请在页面中选择后继续。'),
      };
      await setJob(next, next.id);
      await syncAlarm(next);
      if (current.lastDiagnosticCode !== 'decision-required'
          || current.agentStatus?.decisionFingerprint !== res.decisionFingerprint
          || current.agentStatus?.policyOutcome !== res.policyOutcome) {
        await recordActivityEvent('decision-detected', next.statusText, obsDiag('decision-required'));
      }
      await updateBadge(next);
      return { ok: true, handled: true, decisionHandled: false, clearRecoveryAlarm: true, jobId: next.id };
    }
    if (res?.status === 'busy' && res.diagnosticCode === 'auto-allowed-prompt') {
      const retryAt = Date.now() + FAST_RETRY_MS;
      const handback = ['give-control-back', 'return-control'].includes(res.optionKind);
      const nextAt = handback && Number.isFinite(cleared.nextAt) ? Math.max(cleared.nextAt, retryAt) : retryAt;
      const next = { ...cleared, pendingRecovery: undefined, lastHeldHumanKey: undefined, nextAt, needsAttention: false, lastResult: 'busy', lastDiagnosticCode: 'auto-allowed-prompt',
        agentStatus: makeAgentStatus({ state: 'working', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, obsNow),
        statusText: t('已自动确认常规工具权限，等待 Agent 继续执行。') };
      await setJob(next, next.id);
      await syncAlarm(next);
      await recordActivityEvent('auto-allowed', next.statusText, obsDiag('auto-allowed-prompt'));
      await updateBadge(next);
      return {
        ok: true,
        handled: mode !== 'takeover' || ['give-control-back', 'return-control', 'close'].includes(res?.optionKind),
        ...(mode === 'approval' ? { approvalAction: true } : {}),
        ...(mode === 'decision' ? { decisionHandled: false } : {}),
        followUpScan: res.surface !== 'modal' && res.optionKind === 'always-allow',
        tabId: claim.claimed.tabId,
        jobId: next.id,
        cap: claim.cap,
      };
    }
    if (res?.status === 'busy' && ['auto-continued-generation', 'auto-retried-error'].includes(res.diagnosticCode)) {
      const retryAt = Date.now() + FAST_RETRY_MS;
      const diagCode = res.diagnosticCode;
      const statusText = diagCode === 'auto-continued-generation'
        ? t('已自动点击“继续生成”，等待输出完成。')
        : t('检测到瞬时生成错误，已自动点击重试继续推进。');
      const next = { ...cleared, pendingRecovery: undefined, nextAt: retryAt, needsAttention: false, lastResult: 'busy', lastDiagnosticCode: diagCode,
        agentStatus: makeAgentStatus({ state: 'working', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, obsNow),
        statusText };
      await setJob(next, next.id);
      await syncAlarm(next);
      if (current.lastDiagnosticCode !== diagCode) {
        await recordActivityEvent('busy', statusText, obsDiag(diagCode));
      }
      await updateBadge(next);
      return { ok: true, handled: true, ...(mode === 'decision' ? { decisionHandled: false } : {}) };
    }
    if (mode === 'takeover' && res?.status === 'busy' && res.diagnosticCode === 'takeover-needed'
        && res.takeoverAssistantToken && res.takeoverAssistantToken !== cleared.lastTakeoverToken) {
      const next = { ...cleared, nextAt: Date.now() + RETRY_MS, lastResult: 'busy', lastDiagnosticCode: 'takeover-needed',
        agentStatus: makeAgentStatus({ state: 'waiting-takeover', requestType: 'takeover-handover', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, obsNow),
        statusText: t('检测到 Dot 请求接管或登录授权，准备自动发送授权回复。') };
      await setJob(next, next.id);
      await syncAlarm(next);
      if (current.lastDiagnosticCode !== 'takeover-needed') {
        await recordActivityEvent('busy', next.statusText, obsDiag('takeover-needed'));
      }
      await updateBadge(next);
      return { ok: true, handled: true, triggerTakeover: true, token: res.takeoverAssistantToken, language: res.takeoverLanguage ?? null, jobId: next.id, cap: claim.cap };
    }
    if (res?.status === 'blocked' && res.diagnosticCode === 'approval-unclickable') {
      const fbToken = approvalFallbackToken(res);
      const fbEvidence = Array.isArray(res.evidenceFlags) && res.evidenceFlags.length ? res.evidenceFlags : ['approval-card', 'unclickable-routine'];
      const fbEligible = canUseApprovalPromptFallback(cleared, res);
      if (fbEligible && takeoverCapReached(cleared)) {
        cleared.lastResult = 'blocked';
        cleared.lastDiagnosticCode = 'approval-unclickable';
        await pauseLocked(cleared, t('已连续自动发送 3 次接管授权回复，请手动检查页面后再继续。'), 'paused', obsDiag('approval-unclickable', { evidence: fbEvidence }));
        return { ok: true, handled: true, ...(mode === 'approval' ? { approvalAction: false } : {}) };
      }
      if (fbEligible && fbToken && fbToken !== cleared.lastTakeoverToken) {
        const next = { ...cleared, pendingRecovery: undefined, nextAt: obsNow + RETRY_MS, needsAttention: false, lastResult: 'blocked', lastDiagnosticCode: 'approval-unclickable',
          agentStatus: makeAgentStatus({ state: 'waiting-approval', requestType: 'tool-approval', policyOutcome: 'none', decisionFingerprint: res.decisionFingerprint ?? null, recoveryStep: 0 }, current.agentStatus, obsNow),
          statusText: cleared.fullAutoApproval === true
            ? t('检测到无法点击的工具授权请求，准备发送全自动始终允许回复。')
            : t('检测到 Dot 请求接管或登录授权，准备自动发送授权回复。') };
        await setJob(next, next.id);
        await syncAlarm(next);
        if (current.lastDiagnosticCode !== 'approval-unclickable') {
          await recordActivityEvent('busy', next.statusText, obsDiag('approval-unclickable', { evidence: fbEvidence }));
        }
        await updateBadge(next);
        return { ok: true, handled: true, ...(mode === 'approval' ? { approvalAction: true } : {}), triggerTakeover: true, takeoverKind: 'approval-prompt', token: fbToken, language: res.takeoverLanguage ?? null, jobId: next.id, cap: claim.cap };
      }
      const next = { ...cleared, pendingRecovery: undefined, nextAt: obsNow + RETRY_MS, needsAttention: true, lastResult: 'blocked', lastDiagnosticCode: 'approval-unclickable',
        agentStatus: makeAgentStatus({ state: 'waiting-approval', requestType: 'tool-approval', policyOutcome: 'none', decisionFingerprint: res.decisionFingerprint ?? null, recoveryStep: 0 }, current.agentStatus, obsNow),
        statusText: t('目标页面请求权限确认；请在页面中决定。一分钟后再检查。') };
      await setJob(next, next.id);
      await syncAlarm(next);
      if (current.lastDiagnosticCode !== 'approval-unclickable') {
        await recordActivityEvent('busy', next.statusText, obsDiag('approval-unclickable', { evidence: fbEvidence }));
      }
      await updateBadge(next);
      return { ok: true, handled: true, ...(mode === 'approval' ? { approvalAction: false } : {}), ...(mode === 'decision' ? { decisionHandled: false } : {}) };
    }
    if (res?.status === 'busy' && res.diagnosticCode === 'approval-required') {
      const next = { ...cleared, pendingRecovery: undefined, nextAt: Date.now() + RETRY_MS, needsAttention: true, lastResult: 'busy', lastDiagnosticCode: 'approval-required',
        agentStatus: makeAgentStatus({ state: 'waiting-approval', requestType: 'tool-approval', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0 }, current.agentStatus, obsNow),
        statusText: t('目标页面请求权限确认；请在页面中决定。一分钟后再检查。') };
      await setJob(next, next.id);
      await syncAlarm(next);
      if (current.lastDiagnosticCode !== 'approval-required') {
        await recordActivityEvent('busy', next.statusText, obsDiag('approval-required'));
      }
      await updateBadge(next);
      return { ok: true, handled: true, ...(mode === 'approval' ? { approvalAction: false } : {}), ...(mode === 'decision' ? { decisionHandled: false } : {}) };
    }
    await setJob(cleared, cleared.id);
    await updateBadge(cleared);
    return {
      ok: true,
      handled: res !== null && !['unknown', 'error', 'cancelled'].includes(res.status),
      ...(mode === 'approval' ? { approvalAction: false } : {}),
      ...(mode === 'decision' ? { decisionHandled: false, ...(res === null ? { transient: true } : {}) } : {}),
    };
  });
  if (settlement?.scheduleRecoveryVerify && isTaskIntentCurrent(settlement.jobId, settlement.cap)) {
    await scheduleRecoveryVerifyAlarm(RECOVERY_VERIFY_STEP1_MS, settlement.jobId);
  } else if (settlement?.clearRecoveryAlarm) {
    await clearRecoveryVerifyAlarm(settlement.jobId || claim.claimed.id);
  }
  if (settlement?.followUpScan && isTaskIntentCurrent(settlement.jobId, settlement.cap) && Number.isInteger(settlement.tabId)) {
    setTimeout(() => {
      if (!isTaskIntentCurrent(settlement.jobId, settlement.cap)) return;
      chrome.tabs?.sendMessage?.(settlement.tabId, { type: 'SCAN_DIALOG_CONTEXT', reset: false })?.catch?.(() => undefined);
    }, 350);
  }
  if (settlement?.triggerTakeover && isTaskIntentCurrent(settlement.jobId, settlement.cap)) {
    await runTakeoverReplyRound(settlement.token, settlement.jobId, settlement.cap, settlement.language, 'observer', settlement.takeoverKind || 'takeover');
    return { ok: true, handled: true, ...(settlement.approvalAction === undefined ? {} : { approvalAction: settlement.approvalAction }) };
  }
  return {
    ok: Boolean(settlement?.ok),
    ...(settlement?.handled === undefined ? {} : { handled: settlement.handled }),
    ...(settlement?.approvalAction === undefined ? {} : { approvalAction: settlement.approvalAction }),
    ...(settlement?.decisionHandled === undefined ? {} : { decisionHandled: settlement.decisionHandled }),
    ...(settlement?.transient === undefined ? {} : { transient: settlement.transient }),
  };
}
async function handleDecisionCardObserved(message, sender) {
  return handlePagePromptObserved(sender, 'decision', message);
}
async function handleAgentActivityObserved(message, sender) {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)
      || typeof sender.url !== 'string') return { ok: false };
  const fp = typeof message?.fingerprint === 'string' && /^[0-9a-f]{8}$/.test(message.fingerprint) ? message.fingerprint : null;
  const cardDismissed = message?.cardDismissed === true;
  const agentStreaming = message?.agentStreaming === true;
  const nextTok = typeof message?.assistantToken === 'string' && message.assistantToken.length <= 500 ? message.assistantToken : null;
  const nextLen = Number.isSafeInteger(message?.assistantTextLen) && message.assistantTextLen >= 0 ? message.assistantTextLen : null;
  const outcome = await transact(async () => {
    const tasks = await getTasks();
    const taskId = findTaskIdForTab(tasks, sender.tab.id);
    const job = taskId ? tasks[taskId] : null;
    if (!job?.enabled || !senderMatchesTarget(sender, job.tabId, job.url)) return { ok: false };
    const now = Date.now();
    const rec = job.pendingRecovery;
    const obsDiag = (code, requestType, policyOutcome, decisionFingerprint, evidence) => ({
      ...jobLogContext(job, null, {
        code,
        trigger: 'observer',
        ...(DECISION_REQUEST_TYPES.includes(requestType) ? { requestType } : {}),
        ...(DECISION_POLICY_OUTCOMES.includes(policyOutcome) ? { policyOutcome } : {}),
        ...(typeof decisionFingerprint === 'string' && /^[0-9a-f]{8}$/.test(decisionFingerprint) ? { decisionFingerprint } : {}),
        ...(evidence?.length ? { evidence } : {}),
      }),
    });
    if (rec && (!fp || !rec.decisionFingerprint || rec.decisionFingerprint === fp)) {
      const nextRec = { ...rec };
      const advanced = Boolean(
        (nextTok && nextRec.prevAssistantToken && nextTok !== nextRec.prevAssistantToken)
        || (nextLen !== null && Number.isSafeInteger(nextRec.prevAssistantTextLen) && nextLen > nextRec.prevAssistantTextLen)
      );
      let changed = false;
      if (cardDismissed && !nextRec.dismissedLogged) {
        nextRec.dismissedLogged = true;
        changed = true;
        await recordActivityEvent('decision-dismissed', t('已确认阻塞决策卡关闭。'),
          obsDiag('decision-dismissed', nextRec.requestType, 'matched-click', nextRec.decisionFingerprint, ['decision-card', 'recovery-dismissed']));
      }
      if (agentStreaming && !nextRec.resumedLogged) {
        nextRec.resumedLogged = true;
        changed = true;
        await recordActivityEvent('agent-resumed', t('检测到 Agent 已恢复生成。'),
          obsDiag('agent-resumed', nextRec.requestType, 'matched-click', nextRec.decisionFingerprint, ['decision-card', 'recovery-streaming']));
      }
      if (advanced && !nextRec.progressLogged) {
        nextRec.progressLogged = true;
        changed = true;
        await recordActivityEvent('progress-observed', t('已观测到 Agent 恢复后产生新进展。'),
          obsDiag('progress-observed', nextRec.requestType, 'matched-click', nextRec.decisionFingerprint, ['decision-card', 'recovery-progress']));
      }
      const fullyRecovered = Boolean(nextRec.dismissedLogged && (nextRec.resumedLogged || nextRec.progressLogged));
      if (fullyRecovered) {
        const next = {
          ...job,
          pendingRecovery: undefined,
          lastRecoveredDecision: {
            decisionFingerprint: nextRec.decisionFingerprint,
            requestType: nextRec.requestType,
            prevAssistantToken: nextRec.prevAssistantToken,
            prevAssistantTextLen: nextRec.prevAssistantTextLen,
            progressLogged: nextRec.progressLogged,
            at: now,
          },
          needsAttention: false,
          lastDiagnosticCode: null,
          agentStatus: makeAgentStatus({
            state: agentStreaming ? 'working' : 'idle',
            requestType: 'none',
            policyOutcome: 'none',
            decisionFingerprint: null,
            recoveryStep: 0,
            lastVerifiedAt: now,
          }, job.agentStatus, now),
          statusText: t('低风险决策已生效，Agent 已恢复推进。'),
        };
        await setJob(next, next.id);
        await updateBadge(next);
        return { ok: true, clearAlarm: true, jobId: next.id };
      }
      if (changed) {
        const next = {
          ...job,
          pendingRecovery: nextRec,
          agentStatus: makeAgentStatus({ lastVerifiedAt: now }, job.agentStatus, now),
        };
        await setJob(next, next.id);
      }
      return { ok: true };
    }
    const post = job.lastRecoveredDecision;
    if (post && (!fp || post.decisionFingerprint === fp) && now - post.at < 120_000) {
      const advanced = Boolean(
        (nextTok && post.prevAssistantToken && nextTok !== post.prevAssistantToken)
        || (nextLen !== null && Number.isSafeInteger(post.prevAssistantTextLen) && nextLen > post.prevAssistantTextLen)
      );
      let next = job;
      let dirty = false;
      if (advanced && !post.progressLogged) {
        await recordActivityEvent('progress-observed', t('已观测到 Agent 恢复后产生新进展。'),
          obsDiag('progress-observed', post.requestType, 'matched-click', post.decisionFingerprint, ['decision-card', 'recovery-progress']));
        next = { ...next, lastRecoveredDecision: { ...post, progressLogged: true } };
        dirty = true;
      }
      if (!agentStreaming && next.agentStatus?.state === 'working') {
        next = { ...next, lastRecoveredDecision: undefined, agentStatus: makeAgentStatus({ state: 'idle', requestType: 'none', policyOutcome: 'none', decisionFingerprint: null, recoveryStep: 0, lastVerifiedAt: now }, next.agentStatus, now) };
        dirty = true;
      }
      if (dirty) {
        await setJob(next, next.id);
        await updateBadge(next);
      }
      return { ok: true };
    }
    if (['waiting-decision', 'still-blocked'].includes(job.agentStatus?.state)
        && (!fp || !job.agentStatus?.decisionFingerprint || job.agentStatus.decisionFingerprint === fp)
        && (cardDismissed || agentStreaming)) {
      const priorReq = job.agentStatus?.requestType;
      const priorOutcome = job.agentStatus?.policyOutcome;
      const priorFp = job.agentStatus?.decisionFingerprint;
      if (cardDismissed) {
        await recordActivityEvent('decision-dismissed', t('已确认阻塞决策卡关闭。'),
          obsDiag('decision-dismissed', priorReq, priorOutcome, priorFp, ['decision-card', 'recovery-dismissed']));
      }
      if (agentStreaming) {
        await recordActivityEvent('agent-resumed', t('检测到 Agent 已恢复生成。'),
          obsDiag('agent-resumed', priorReq, priorOutcome, priorFp, ['decision-card', 'recovery-streaming']));
      }
      const next = {
        ...job,
        needsAttention: false,
        lastDiagnosticCode: null,
        agentStatus: makeAgentStatus({
          state: agentStreaming ? 'working' : 'idle',
          requestType: 'none',
          policyOutcome: 'none',
          decisionFingerprint: null,
          recoveryStep: 0,
          lastVerifiedAt: now,
        }, job.agentStatus, now),
        statusText: t('低风险决策已生效，Agent 已恢复推进。'),
      };
      await setJob(next, next.id);
      await updateBadge(next);
      return { ok: true };
    }
    return { ok: true };
  });
  if (outcome.clearAlarm) await clearRecoveryVerifyAlarm(outcome.jobId);
  return { ok: Boolean(outcome.ok) };
}
async function handleRecoveryVerifyAlarmForTask(taskId, cap) {
  const prep = await transact(async () => {
    const job = await getJob(taskId);
    if (!job?.enabled || !job.pendingRecovery || job.agentStatus?.state !== 'verifying-recovery' || !isTaskIntentCurrent(job.id, cap)) {
      return { action: 'clear' };
    }
    if (job.phase === 'sending') {
      const step = job.pendingRecovery.verifyStep || 1;
      if (step < 2) return { action: 'reschedule', delayMs: 5000 };
      return { action: 'clear' };
    }
    return { action: 'probe', job };
  });
  if (prep.action === 'clear') {
    await clearRecoveryVerifyAlarm(taskId);
    return;
  }
  if (prep.action === 'reschedule') {
    await scheduleRecoveryVerifyAlarm(prep.delayMs, taskId);
    return;
  }
  const snapJob = prep.job;
  const recSnap = snapJob.pendingRecovery;
  let probeRes = null;
  try {
    const tab = await chrome.tabs.get(snapJob.tabId);
    const liveUrl = normalizeUrl(tab.url);
    const pendingLiveUrl = tab.pendingUrl ? normalizeUrl(tab.pendingUrl) : '';
    const tabUrlOk = liveUrl === snapJob.url || isSameSessionUrlPromotion(snapJob.url, liveUrl);
    const pendingUrlOk = !pendingLiveUrl
      || pendingLiveUrl === liveUrl
      || (liveUrl === snapJob.url && isSameSessionUrlPromotion(snapJob.url, pendingLiveUrl));
    if (tabUrlOk && pendingUrlOk
        && (!OPTIONAL_SITE_ORIGIN_MAP[siteKindFromUrl(tab.url)] || await hasOptionalSitePermissionForUrl(tab.url))) {
      let expectedUrl = snapJob.url;
      if (liveUrl !== snapJob.url) {
        const promoted = await transact(async () => {
          const current = await getJob(snapJob.id);
          if (!current?.enabled || current.tabId !== tab.id) return null;
          if (current.url === liveUrl) return current;
          if (!isSameSessionUrlPromotion(current.url, liveUrl)) return null;
          const nextJob = { ...current, url: liveUrl };
          await setJob(nextJob, nextJob.id);
          promoteInFlightRunState(current, liveUrl);
          return nextJob;
        });
        if (!promoted) throw fail('target-mismatch');
        expectedUrl = promoted.url;
      }
      probeRes = await executePage({
        mode: 'verify-recovery',
        expectedUrl,
        targetIdentity: snapJob.targetIdentity,
        verifyDecisionFingerprint: recSnap.decisionFingerprint,
        prevAssistantToken: recSnap.prevAssistantToken,
        prevAssistantTextLen: recSnap.prevAssistantTextLen,
        fullAutoApproval: Boolean(snapJob.fullAutoApproval),
        sendMethod: snapJob.sendMethod ?? 'auto',
      }, tab.id);
    }
  } catch {
    probeRes = null;
  }
  const followUp = await transact(async () => {
    const current = await getJob(taskId);
    if (!current?.enabled || !current.pendingRecovery || current.id !== snapJob.id
        || current.agentStatus?.state !== 'verifying-recovery' || !isTaskIntentCurrent(current.id, cap)) {
      return { alarmAction: 'none' };
    }
    const now = Date.now();
    const rec = { ...current.pendingRecovery };
    const step = rec.verifyStep || 1;
    const alarmDiag = (code, evidence) => ({
      ...jobLogContext(current, null, {
        code,
        trigger: 'alarm',
        ...(DECISION_REQUEST_TYPES.includes(rec.requestType) ? { requestType: rec.requestType } : {}),
        policyOutcome: 'matched-click',
        ...(rec.decisionFingerprint ? { decisionFingerprint: rec.decisionFingerprint } : {}),
        ...(evidence?.length ? { evidence } : {}),
      }),
    });
    const nextTok = typeof probeRes?.assistantToken === 'string' ? probeRes.assistantToken : null;
    const nextLen = Number.isSafeInteger(probeRes?.assistantTextLen) ? probeRes.assistantTextLen : null;
    const progressed = Boolean(
      probeRes?.progressObserved === true
      || (nextTok && rec.prevAssistantToken && nextTok !== rec.prevAssistantToken)
      || (nextLen !== null && Number.isSafeInteger(rec.prevAssistantTextLen) && nextLen > rec.prevAssistantTextLen)
    );
    if (probeRes?.cardDismissed === true && !rec.dismissedLogged) {
      rec.dismissedLogged = true;
      await recordActivityEvent('decision-dismissed', t('已确认阻塞决策卡关闭。'), alarmDiag('decision-dismissed', ['decision-card', 'recovery-dismissed']));
    }
    if (probeRes?.agentResumed === true && !rec.resumedLogged) {
      rec.resumedLogged = true;
      await recordActivityEvent('agent-resumed', t('检测到 Agent 已恢复生成。'), alarmDiag('agent-resumed', ['decision-card', 'recovery-streaming']));
    }
    if (progressed && !rec.progressLogged) {
      rec.progressLogged = true;
      await recordActivityEvent('progress-observed', t('已观测到 Agent 恢复后产生新进展。'), alarmDiag('progress-observed', ['decision-card', 'recovery-progress']));
    }
    const recovered = Boolean(rec.dismissedLogged && (rec.resumedLogged || rec.progressLogged));
    if (recovered) {
      const next = {
        ...current,
        pendingRecovery: undefined,
        needsAttention: false,
        lastDiagnosticCode: null,
        agentStatus: makeAgentStatus({
          state: probeRes?.agentResumed === true ? 'working' : 'idle',
          requestType: 'none',
          policyOutcome: 'none',
          decisionFingerprint: null,
          recoveryStep: 0,
          lastVerifiedAt: now,
        }, current.agentStatus, now),
        statusText: t('低风险决策已生效，Agent 已恢复推进。'),
      };
      await setJob(next, next.id);
      await updateBadge(next);
      return { alarmAction: 'clear' };
    }
    if (step < 2 && now - rec.actedAt < RECOVERY_VERIFY_STEP2_MS - 1500) {
      rec.verifyStep = 2;
      const remaining = Math.max(5000, (rec.actedAt + RECOVERY_VERIFY_STEP2_MS) - now);
      const next = {
        ...current,
        pendingRecovery: rec,
        agentStatus: makeAgentStatus({
          state: 'verifying-recovery',
          recoveryStep: 2,
          lastVerifiedAt: now,
        }, current.agentStatus, now),
      };
      await setJob(next, next.id);
      return { alarmAction: 'schedule', delayMs: remaining };
    }
    const stillBlockedDiag = {
      ...jobLogContext(current, null, {
        code: 'decision-still-blocked',
        trigger: 'alarm',
        ...(DECISION_REQUEST_TYPES.includes(rec.requestType) ? { requestType: rec.requestType } : {}),
        policyOutcome: 'still-blocked',
        ...(rec.decisionFingerprint ? { decisionFingerprint: rec.decisionFingerprint } : {}),
        evidence: ['decision-card', 'still-blocked'],
      }),
    };
    const replyTok = current.fullAutoApproval === true ? decisionStillBlockedToken({ decisionFingerprint: rec.decisionFingerprint }) : null;
    const willReply = current.fullAutoApproval === true && decisionTargetAllowed(current) && Boolean(replyTok) && replyTok !== current.lastTakeoverToken;
    const next = {
      ...current,
      pendingRecovery: undefined,
      needsAttention: !willReply,
      lastResult: 'blocked',
      lastDiagnosticCode: 'decision-still-blocked',
      agentStatus: makeAgentStatus({
        state: 'still-blocked',
        requestType: rec.requestType,
        policyOutcome: 'still-blocked',
        decisionFingerprint: rec.decisionFingerprint,
        recoveryStep: step,
        lastVerifiedAt: now,
      }, current.agentStatus, now),
      statusText: willReply
        ? t('检测到决策卡仍处于阻塞状态，准备发送提示词授权回复。')
        : t('已执行一次自动选择但仍被阻塞，请人工接管处理。'),
    };
    await setJob(next, next.id);
    await syncAlarm(next);
    await recordActivityEvent('action-executed-but-still-blocked', next.statusText, stillBlockedDiag);
    await updateBadge(next);
    if (willReply) {
      return { alarmAction: 'clear', triggerTakeover: true, token: replyTok, jobId: next.id, cap, language: current.pendingTakeoverLanguage ?? null };
    }
    return { alarmAction: 'clear' };
  });
  if (followUp.alarmAction === 'clear') await clearRecoveryVerifyAlarm(taskId);
  else if (followUp.alarmAction === 'schedule') await scheduleRecoveryVerifyAlarm(followUp.delayMs, taskId);
  if (followUp.triggerTakeover && isTaskIntentCurrent(followUp.jobId, followUp.cap)) {
    await runTakeoverReplyRound(followUp.token, followUp.jobId, followUp.cap, followUp.language, 'observer', 'decision-still-blocked');
  }
}
async function handleRecoveryVerifyAlarm(version = globalEpoch) {
  if (version !== globalEpoch) return;
  const now = Date.now();
  const dueTaskIds = [];
  if (recoveryVerifyByTask.size === 0) {
    const tasks = await getTasks();
    for (const [id, task] of Object.entries(tasks)) {
      if (task?.enabled && task.pendingRecovery && task.agentStatus?.state === 'verifying-recovery') {
        dueTaskIds.push(id);
      }
    }
  } else {
    let earliestId = null;
    let earliestDueAt = Infinity;
    for (const [id, dueAt] of recoveryVerifyByTask.entries()) {
      if (!Number.isFinite(dueAt)) continue;
      if (dueAt < earliestDueAt) {
        earliestDueAt = dueAt;
        earliestId = id;
      }
      if (dueAt <= now + 500) {
        if (id === '__default__') {
          const activeId = await getActiveTaskId();
          recoveryVerifyByTask.delete('__default__');
          if (activeId) dueTaskIds.push(activeId);
        } else {
          dueTaskIds.push(id);
        }
      }
    }
    if (!dueTaskIds.length && earliestId) {
      if (earliestId === '__default__') {
        const activeId = await getActiveTaskId();
        recoveryVerifyByTask.delete('__default__');
        if (activeId) dueTaskIds.push(activeId);
      } else {
        dueTaskIds.push(earliestId);
      }
    }
  }
  for (const taskId of dueTaskIds) {
    await handleRecoveryVerifyAlarmForTask(taskId, captureTaskIntent(taskId));
  }
  await rearmRecoveryVerifyAlarm();
}

async function rebindOrphanedJobIfUnique(version, expectedTabId = null, _options = {}) {
  if (typeof version === 'number' && version !== globalEpoch) return false;
  const tasksSnapshot = await getTasks();
  const boundTabIds = new Set();
  const orphans = [];
  for (const task of Object.values(tasksSnapshot)) {
    if (Number.isInteger(task?.tabId)) boundTabIds.add(task.tabId);
    if (task?.enabled && task.tabId === null && task.phase === 'idle') orphans.push(task);
  }
  if (!orphans.length) return false;
  if (expectedTabId !== null && boundTabIds.has(expectedTabId)) return false;
  const allTabs = await queryGrantedTargetTabs();
  for (const precheck of orphans) {
    const cap = typeof version === 'object' && version ? version : captureTaskIntent(precheck.id);
    if (!isTaskIntentCurrent(precheck.id, cap)) continue;
    if (!(await hasOptionalSitePermissionForUrl(precheck.url))) continue;
    const sameUrlTabs = allTabs.filter(item => validateTarget(item.url) && normalizeUrl(item.url) === precheck.url);
    if (sameUrlTabs.length !== 1) continue;
    const candidate = sameUrlTabs[0];
    if (!Number.isInteger(candidate?.id) || boundTabIds.has(candidate.id)) continue;
    if (expectedTabId !== null && candidate.id !== expectedTabId) continue;
    if (candidate.discarded === true) {
      if (!isLocalRecoveryStaggered(Date.now()) && canAttemptOrphanWake(candidate.id)) {
        const lease = await requestBridgeResourceLease({ kind: 'recovery', reason: 'orphan-wake', ttlMs: 20_000, timeoutMs: 1500 });
        if (lease?.granted === false) {
          orphanWakeAttempts.delete(candidate.id);
          continue;
        }
        try {
          if (!isTaskIntentCurrent(precheck.id, cap) || isLocalRecoveryStaggered(Date.now())) {
            orphanWakeAttempts.delete(candidate.id);
            continue;
          }
          lastLocalRecoveryAt = Date.now();
          await chrome.tabs.reload?.(candidate.id);
        } catch {
          /* ignore reload failure */
        } finally {
          if (lease?.leaseId) void releaseBridgeResourceLease(lease.leaseId, lease.origin);
        }
      }
      continue;
    }
    if (candidate.frozen === true) {
      if (canAttemptOrphanWake(candidate.id)) {
        try {
          Promise.resolve(chrome.tabs?.sendMessage?.(candidate.id, { type: 'AC_WAKE_PING', keepWarm: false })).catch(() => undefined);
        } catch {}
      }
      continue;
    }
    if (candidate.status === 'loading') continue;
    // Verify the candidate page is hydrated and matches targetIdentity before
    // rebinding (avoids binding offline/error startup-restored tabs).
    let verified;
    try { verified = await probe(candidate, precheck, precheck.targetIdentity); }
    catch { continue; }
    if (!verified || !['ready', 'busy', 'draft'].includes(verified.status)
        || (precheck.targetIdentity && verified.identity && verified.identity !== precheck.targetIdentity)) {
      continue;
    }
    const rebound = await transact(async () => {
      if (!isTaskIntentCurrent(precheck.id, cap)) return false;
      const latestTasks = await getTasks();
      if (Object.values(latestTasks).some(item => item?.tabId === candidate.id && item.id !== precheck.id)) return false;
      const job = latestTasks[precheck.id];
      if (!job?.enabled || job.id !== precheck.id || job.tabId !== null || job.phase !== 'idle') return false;
      let tab;
      try { tab = await chrome.tabs.get(candidate.id); } catch { return false; }
      if (!tab || normalizeUrl(tab.url) !== job.url || tab.status === 'loading' || tab.discarded || tab.frozen) return false;
      const rebindNow = Date.now();
      touchTabActivity(tab.id, rebindNow);
      const rebindDesiredProtect = shouldProtectTabNow({ ...job, tabId: tab.id }, cachedMemoryPolicy, rebindNow);
      const protection = await protectFromDiscard(tab, rebindDesiredProtect.preventDiscard);
      const dueNow = !job.nextAt || job.nextAt <= rebindNow;
      const nextJob = { ...job, ...protection, tabId: tab.id, nextAt: dueNow ? rebindNow + 500 : job.nextAt,
        statusText: t('已重新连接原目标页面；准备继续定时检查。') };
      await setJob(nextJob, nextJob.id);
      await syncAlarm(nextJob);
      unboundTabRetries.delete(nextJob.id);
      await recordActivityEvent('restored', nextJob.statusText, jobLogContext(nextJob, null, { code: 'rebound-tab', trigger: 'rebind' }));
      await updateBadge(nextJob);
      clearSpaRebindTimer(tab.id);
      pingDialogObserver(tab.id, true, nextJob.url);
      syncTabKeepWarm(tab.id, shouldProtectTabNow(nextJob, cachedMemoryPolicy, rebindNow).keepWarm);
      return true;
    });
    if (rebound) return true;
  }
  return false;
}

async function handlePagePerfSample(message, sender) {
  if (!sender || sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) {
    return { ok: false };
  }
  const sample = sanitizePagePerfSample(message);
  if (!sample) return { ok: false };
  const tasks = await getTasks();
  const taskId = findTaskIdForTab(tasks, sender.tab.id);
  const job = taskId ? tasks[taskId] : null;
  if (!job?.enabled || !senderMatchesTarget(sender, job.tabId, job.url)) return { ok: false };
  const now = Date.now();
  const prev = tabPerfLatest.get(sender.tab.id);
  const targetKind = targetKindFromUrl(job.url) || prev?.targetKind || '';
  setBoundedMap(tabPerfLatest, sender.tab.id, {
    at: now,
    targetKind,
    sample,
    fullSample: prev?.fullSample ? { ...prev.fullSample, ...sample } : { ...sample },
  }, TAB_PERF_LATEST_CAP);
  cachedPerfLatestSummary = { updatedAt: now, sample };
  markPerfSummaryDirty();
  markTelemetryDirty();
  return { ok: true };
}

function isSafeManualReloadJob(cur, ts = Date.now()) {
  return Boolean(
    cur
    && cur.phase === 'idle'
    && (cur.submissionFenceUntil || 0) <= ts
    && !inFlightTaskIds.has(cur.id)
    && !cur.awaitingReply
    && !cur.manualSubmissionPending
    && !cur.pendingRecovery
  );
}
async function handleSafeReloadTab(message) {
  const tabId = message?.tabId;
  if (!Number.isInteger(tabId)) return { ok: false, code: 'task_not_found' };
  const reqTaskId = typeof message?.taskId === 'string' && message.taskId ? message.taskId : null;
  const tasks = await getTasks();
  let job = null;
  if (reqTaskId) {
    const candidate = Object.hasOwn(tasks, reqTaskId) ? tasks[reqTaskId] : null;
    if (candidate && candidate.tabId === tabId) job = candidate;
  } else {
    const tid = findTaskIdForTab(tasks, tabId);
    job = tid ? tasks[tid] : null;
  }
  if (!job) return { ok: false, code: 'task_not_found' };
  if (!isSafeManualReloadJob(job, Date.now())) return { ok: false, code: 'in_flight' };
  let liveTab = null;
  try { liveTab = await chrome.tabs.get(tabId); } catch { liveTab = null; }
  if (!liveTab || liveTab.discarded === true || liveTab.audible === true || liveTab.status !== 'complete'
      || !validateTarget(liveTab.url) || normalizeUrl(liveTab.url) !== job.url) {
    return { ok: false, code: 'tab_unavailable' };
  }
  const fresh = await sendPerfPing(tabId, 3000, false);
  if (!fresh || typeof fresh.composerHasDraft !== 'boolean' || typeof fresh.assistantBusy !== 'boolean' || typeof fresh.modalOpen !== 'boolean') {
    return { ok: false, code: 'preflight_failed' };
  }
  if (fresh.composerHasDraft !== false) return { ok: false, code: 'draft_present' };
  if (fresh.assistantBusy !== false) return { ok: false, code: 'assistant_busy' };
  if (fresh.modalOpen !== false) return { ok: false, code: 'modal_open' };
  const lease = await requestBridgeResourceLease({ kind: 'recovery', reason: 'safe-reload-tab', ttlMs: 25_000, timeoutMs: 1500 });
  if (lease?.granted === false) {
    return {
      ok: false,
      code: 'stagger_deferred',
      ...(Number.isFinite(lease.retryAfterMs) ? { retryAfterMs: lease.retryAfterMs } : {}),
    };
  }
  try {
    const check = await transact(async () => {
      const cur = await getJob(job.id);
      const ts = Date.now();
      if (!cur || cur.tabId !== tabId) return { ok: false, code: 'task_not_found' };
      if (!isSafeManualReloadJob(cur, ts)) return { ok: false, code: 'in_flight' };
      let checkTab = null;
      try { checkTab = await chrome.tabs.get(tabId); } catch { return { ok: false, code: 'tab_unavailable' }; }
      if (!checkTab || checkTab.discarded === true || checkTab.audible === true || checkTab.status !== 'complete'
          || !validateTarget(checkTab.url) || normalizeUrl(checkTab.url) !== cur.url) {
        return { ok: false, code: 'tab_unavailable' };
      }
      pendingDiscardWakeTabIds.delete(tabId);
      tabHeapBreachStreaks.delete(tabId);
      tabDomBreachStreaks.delete(tabId);
      tabPerfPrevCounters.delete(tabId);
      lastLocalRecoveryAt = ts;
      return { ok: true, job: cur };
    });
    if (!check.ok) return check;
    try {
      await chrome.tabs.reload(tabId, { bypassCache: false });
    } catch {
      return { ok: false, code: 'reload_failed' };
    }
    const reloadedAt = Date.now();
    const meta = ensureTelemetryMetaBuckets();
    meta.tabLifecycle.memReloads = (meta.tabLifecycle.memReloads || 0) + 1;
    bumpPerfHourly({ memReloads: 1 }, reloadedAt);
    recordMemoryEvent('memory-safe-reload', check.job, 'reload', {
      heapUsedMb: fresh.heapUsedMb,
      heapLimitMb: fresh.heapLimitMb,
      domNodes: fresh.domNodes,
    }, reloadedAt);
    await recordActivityEvent('memory-safe-reload',
      t('已手动安全重载空闲标签页以释放内存。'),
      jobLogContext(check.job, null, { code: 'memory-safe-reload', trigger: 'user' })).catch(() => undefined);
    void flushTelemetryIfDirty({ force: true }).catch(() => undefined);
    return { ok: true };
  } finally {
    if (lease?.leaseId) void releaseBridgeResourceLease(lease.leaseId, lease.origin);
  }
}

async function dispatch(message, sender, version, taskIntent = null) {
  /* @cws-device-start */
  if (SETUP_MESSAGES.includes(message?.type)) return setupInstallation?.handleMessage(message, sender) ?? null;
  if (message?.type === BROWSER_DEVICE_MESSAGE) return browserWake?.handleMessage(message, sender) ?? null;
  if (ADMIN_CONTROL_MESSAGES.includes(message?.type)) return administratorControls?.handleMessage(message, sender) ?? null;
  if (message?.type === ADMIN_BROWSER_MESSAGE || message?.type === ADMIN_BROWSER_PAUSE ||
      message?.type === ADMIN_BROWSER_PAUSE_STATUS || message?.type === ADMIN_BROWSER_PAUSE_RECONCILE) {
    return administratorBrowser?.handleMessage(message, sender) ?? null;
  }
  /* @cws-device-end */
  try { await ensureInitialized(); }
  catch (error) {
    if (message?.type === 'DIALOG_EXCEPTION') return { ok: false, initializationPending: true };
    throw error;
  }
  if (!message || typeof message.type !== 'string') throw fail(t('无效请求。'));
  const ownExtensionPage = chrome.runtime.id && sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  if (['PREPARE_START', 'CANCEL_START', 'START', 'PAUSE', 'RESUME', 'SEND_NOW', 'SELECT_ACTIVE_TASK', 'PAUSE_TASK', 'RESUME_TASK', 'SEND_NOW_TASK', 'REMOVE_TASK', 'PAUSE_ALL', 'RESUME_ALL', 'CLEAR_DATA', 'SAVE_DRAFT', 'SAVE_TEMPLATES', 'SYNC_OPTIONAL_SITE_SCRIPTS', 'GET_EXTENSION_UPDATE_STATE', 'CHECK_EXTENSION_UPDATE', 'APPLY_EXTENSION_UPDATE', 'RELOAD_EXTENSION_FOR_UPDATE', 'GET_MEMORY_POLICY', 'SET_MEMORY_POLICY', 'GET_TELEMETRY_SUMMARY', 'SAFE_RELOAD_TAB'].includes(message.type) && !ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
  /* @cws-device-start */
  if (message.type === 'ACTIVITY_DIAGNOSTIC') {
    if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
    const diagnostic = sanitizeNativeBridgeDiagnostic(message.diagnostic);
    if (!diagnostic) throw fail(t('无效诊断。'));
    const now = Date.now();
    const key = nativeBridgeDedupKey(diagnostic);
    const deduped = isDuplicateBridgeDiagnostic(nativeBridgeDiagnosticTimes, key, now);
    while (nativeBridgeDiagnosticTimes.size > 64) {
      nativeBridgeDiagnosticTimes.delete(nativeBridgeDiagnosticTimes.keys().next().value);
    }
    if (deduped) return { ok: true, deduped: true };
    const observed = nativeBridgeEvent(diagnostic) === 'ready';
    await recordActivityEvent(observed ? 'ready' : 'error',
      observed ? t('本机控制桥调用完成。') : t('本机控制桥调用失败。'), diagnostic);
    return { ok: true };
  }
  /* @cws-device-end */
  if (!['CHECK_RUN', 'WAIT_RUN', 'COMMIT_RUN', 'PAGE_RESULT', 'MANUAL_SUBMISSION', 'DIALOG_EXCEPTION', 'ROUTINE_APPROVAL_OBSERVED', 'TAKEOVER_PROMPT_OBSERVED', 'DECISION_CARD_OBSERVED', 'AGENT_ACTIVITY_OBSERVED', 'PAGE_PERF_SAMPLE'].includes(message.type) && sender.tab && !ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
  if (['PREPARE_START', 'START', 'RESUME', 'RESUME_TASK', 'RESUME_ALL'].includes(message.type) && (draftClearPending || draftClearFailed))
    throw fail(t('配置暂时无法读取；暂停仍可使用，重试前不会覆盖本地配置。'));
  switch (message.type) {
    case 'GET_STATE': {
      const clearInProgress = pendingDataClears > 0 || draftClearPending > 0 || draftClearFailed;
      const observedDraftGeneration = draftGeneration;
      const observedDraftRevision = draftRevision;
      const historyClearInProgress = pendingHistoryClears > 0;
      const observedConfigRevision = configRevision;
      const observedActivityEpoch = activityEpoch;
      const observedDiagnosticEpoch = diagnosticEpoch;
      const [diagnostics, config, optionalSites] = await Promise.all([readDiagnosticsState(), readConfigState(), readOptionalSitePermissions()]);
      const verifiedConfig = config.configAvailable ? await readConfigState() : config;
      const state = await transact(async () => {
        const pool = await getTasksState();
        const activeJob = pool.activeTaskId && Object.hasOwn(pool.tasks, pool.activeTaskId)
          ? pool.tasks[pool.activeTaskId] : null;
        return {
          job: activeJob,
          tasks: pool.tasks,
          activeTaskId: pool.activeTaskId,
          availableTargets: await availableTargets(),
          configCurrent: !clearInProgress && pendingDataClears === 0 && draftClearPending === 0 && !draftClearFailed && version === intentVersion && observedConfigRevision === configRevision &&
            observedDraftGeneration === draftGeneration && observedDraftRevision === draftRevision &&
            verifiedConfig.configAvailable && JSON.stringify(config.config) === JSON.stringify(verifiedConfig.config),
          activityCurrent: !historyClearInProgress && pendingHistoryClears === 0 && observedActivityEpoch === activityEpoch,
          diagnosticsCurrent: !historyClearInProgress && pendingHistoryClears === 0 && observedDiagnosticEpoch === diagnosticEpoch,
        };
      });
      if (!state.activityCurrent) delete diagnostics.logs;
      if (!state.diagnosticsCurrent) {
        delete diagnostics.deliveryDiagnostics;
        delete diagnostics.diagnosticsHealth;
        diagnostics.diagnosticsReadIncomplete = true;
      }
      const now = Date.now();
      const taskSummaries = sortTaskSummaries(
        Object.values(state.tasks).map(item => sanitizeTaskSummary(item, now)).filter(Boolean)
      );
      const agg = computeAggregateBadge(state.tasks);
      return {
        ok: true,
        swVersion: BUNDLE_VERSION,
        job: state.job,
        tasks: taskSummaries,
        activeTaskId: state.activeTaskId,
        maxTasks: MAX_PARALLEL_TASKS,
        parallelStats: {
          total: agg.totalCount,
          enabled: agg.enabledCount,
          sending: agg.sendingCount,
          attention: agg.attentionCount,
          maxConcurrent: MAX_CONCURRENT_DISPATCH,
        },
        availableTargets: state.availableTargets,
        optionalSites,
        ...(state.configCurrent ? { ...config, draftGeneration: observedDraftGeneration, draftRevision: observedDraftRevision } : { configAvailable: false }),
        ...diagnostics,
      };
    }
    case 'SYNC_OPTIONAL_SITE_SCRIPTS': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      return { ok: true, optionalSites: await syncOptionalSiteContentScripts({ injectOptionalTabsOnly: true }) };
    }
    case 'GET_EXTENSION_UPDATE_STATE': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      const currentVersion = chrome.runtime?.getManifest?.()?.version || '';
      const storeManaged = isStoreManagedExtension();
      const browserFlavor = detectExtensionBrowserFlavor();
      const storedState = await readStoredExtUpdateState();
      return {
        ok: true,
        currentVersion,
        storeManaged,
        browserFlavor,
        state: storedState ? { ...storedState, currentVersion, storeManaged, browserFlavor } : null,
      };
    }
    case 'CHECK_EXTENSION_UPDATE': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      return await runExtensionUpdateCheck({ force: message.force === true });
    }
    case 'APPLY_EXTENSION_UPDATE': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      return await applyExtensionUpdateViaBridge();
    }
    case 'RELOAD_EXTENSION_FOR_UPDATE': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      if (isStoreManagedExtension()) {
        return { ok: false, error: 'store_managed_extension' };
      }
      const allTasks = await getTasks();
      if (Object.values(allTasks).some(item => item?.phase === 'sending') || pendingPageResults.size > 0) {
        return { ok: false, error: 'send_in_progress' };
      }
      setTimeout(() => {
        try { chrome.runtime?.reload?.(); } catch { /* ignore */ }
      }, 120);
      return { ok: true, reloading: true };
    }
    case 'CHECK_PAGE': return checkPage(message.tabId, message.targetUrl);
    case 'CHECK_TIMING': return timingDiagnostics();
    case 'CHECK_RUN': return checkRun(message.runId, sender);
    case 'WAIT_RUN': return waitRun(message, sender);
    case 'COMMIT_RUN': return commitRun(message, sender);
    case 'PAGE_RESULT': return receivePageResult(message, sender);
    case 'MANUAL_SUBMISSION': return receiveManualSubmission(message, sender);
    case 'DIALOG_EXCEPTION': return handleDialogException(message, sender);
    case 'ROUTINE_APPROVAL_OBSERVED': return handlePagePromptObserved(sender, 'approval');
    case 'TAKEOVER_PROMPT_OBSERVED': return handlePagePromptObserved(sender, 'takeover');
    case 'DECISION_CARD_OBSERVED': return handleDecisionCardObserved(message, sender);
    case 'AGENT_ACTIVITY_OBSERVED': return handleAgentActivityObserved(message, sender);
    case 'PAGE_PERF_SAMPLE': return handlePagePerfSample(message, sender);
    case 'GET_MEMORY_POLICY': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      return { ok: true, policy: { ...cachedMemoryPolicy } };
    }
    case 'SET_MEMORY_POLICY': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      let nextPolicy;
      try { nextPolicy = readMemoryPolicy(message.policy); }
      catch (error) { throw fail(error?.message || t('无效请求。')); }
      await chrome.storage.local.set({ [MEMORY_POLICY_KEY]: nextPolicy });
      cachedMemoryPolicy = nextPolicy;
      const tasks = await getTasks();
      await syncTelemetryAlarm(tasks);
      await syncAllTabsProtection(tasks, Date.now());
      return { ok: true, policy: { ...cachedMemoryPolicy } };
    }
    case 'GET_TELEMETRY_SUMMARY': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      return await buildTelemetrySummaryResponse();
    }
    case 'SAFE_RELOAD_TAB': {
      if (!ownExtensionPage) throw fail(t('此操作只能从扩展控制面板发起。'));
      return await handleSafeReloadTab(message);
    }
    case 'PREPARE_START':
      if (message.parallel === true) {
        if (version !== globalEpoch || pendingStopIntents > 0 || failedStopVersion === globalEpoch) {
          throw fail(t('此操作已被较新的开始或暂停操作取消。'));
        }
        if (!taskIntent?.startToken) throw fail(t('此操作已被较新的开始或暂停操作取消。'));
        return { ok: true, startToken: taskIntent.startToken };
      }
      assertIntent(version);
      if (pendingStartReservation?.version !== version) throw fail(t('此操作已被较新的开始或暂停操作取消。'));
      return { ok: true, startToken: pendingStartReservation.token };
    case 'CANCEL_START':
      if (typeof message.startToken === 'string' && pendingStartReservationByTask.has(message.startToken)) {
        pendingStartReservationByTask.delete(message.startToken);
      }
      if (pendingStartReservation && pendingStartReservation.version === intentVersion &&
          pendingStartReservation.token === message.startToken) {
        pendingStartReservation = null;
        pendingActivationVersion = null;
      }
      return { ok: true };
    case 'START': return start(message.config, version, message.tabId, message.targetUrl, { parallel: message.parallel === true });
    case 'PAUSE': return pause();
    case 'RESUME': return resume(version);
    case 'SEND_NOW': {
      const activeId = await getActiveTaskId();
      return dispatchInteractiveRun(activeId, true, captureTaskIntent(activeId));
    }
    case 'SELECT_ACTIVE_TASK': {
      return transact(async () => {
        const target = await setActiveTaskId(message.taskId);
        return { ok: true, activeTaskId: target.id, job: target };
      });
    }
    case 'PAUSE_TASK': {
      if (typeof message.taskId !== 'string' || !message.taskId) throw fail(t('任务未找到或已移除。'));
      return transact(async () => {
        const current = await getJob(message.taskId);
        if (!current) throw fail(t('任务未找到或已移除。'));
        return { ok: true, job: await pauseLocked(current, t('已手动暂停；后续定时发送已停止。'), 'paused', { code: 'manual-pause', trigger: 'user' }) };
      });
    }
    case 'RESUME_TASK': {
      if (typeof message.taskId !== 'string' || !message.taskId) throw fail(t('任务未找到或已移除。'));
      return resume(taskIntent || captureTaskIntent(message.taskId), message.taskId, { parallel: true });
    }
    case 'SEND_NOW_TASK': {
      if (typeof message.taskId !== 'string' || !message.taskId) throw fail(t('任务未找到或已移除。'));
      const current = await getJob(message.taskId);
      if (!current) throw fail(t('任务未找到或已移除。'));
      return dispatchInteractiveRun(message.taskId, true, taskIntent || captureTaskIntent(message.taskId), current.url);
    }
    case 'REMOVE_TASK': {
      if (typeof message.taskId !== 'string' || !message.taskId) throw fail(t('任务未找到或已移除。'));
      return transact(async () => {
        const existing = await getJob(message.taskId);
        if (!existing) throw fail(t('任务未找到或已移除。'));
        let paused = existing;
        if (existing.phase === 'sending' || existing.enabled) {
          paused = await pauseLocked(existing, t('已移除任务。'), 'paused', { code: 'manual-pause', trigger: 'user' });
        } else if (Number.isInteger(existing.tabId)) {
          await restoreDiscard(existing);
          syncTabKeepWarm(existing.tabId, false);
          clearSpaRebindTimer(existing.tabId);
          pendingDiscardWakeTabIds.delete(existing.tabId);
        }
        if (paused?.autoDiscardableChanged) await restoreDiscard(paused);
        await clearRecoveryVerifyAlarm(message.taskId).catch(() => undefined);
        inFlightTaskIds.delete(message.taskId);
        unboundTabRetries.delete(message.taskId);
        chunkFailureStreaks.delete(message.taskId);
        intentVersionByTask.delete(message.taskId);
        failedStopVersionByTask.delete(message.taskId);
        clearRunPermitCacheForTask(message.taskId);
        if (Number.isInteger(existing.tabId)) clearTabMemoryTracking(existing.tabId);
        await setJob(null, message.taskId);
        for (const key of exceptionDedupMap.keys()) {
          if (key.startsWith(`${message.taskId}:`)) exceptionDedupMap.delete(key);
        }
        const remaining = await getTasksState();
        await syncAlarm(remaining.tasks);
        await syncPower(remaining.tasks);
        await updateBadge(remaining.tasks);
        return { ok: true, removed: true, activeTaskId: remaining.activeTaskId };
      });
    }
    case 'PAUSE_ALL': {
      return transact(async () => {
        clearStaggerTimer();
        recoveryVerifyByTask.clear();
        const tasks = await getTasks();
        let pausedCount = 0;
        for (const task of Object.values(tasks)) {
          if (task?.enabled || task?.phase === 'sending') {
            await pauseLocked(task, t('已暂停全部任务；后续定时发送已停止。'), 'paused',
              { code: 'manual-pause', trigger: 'user' }, false, { globalStop: true });
            pausedCount += 1;
          }
        }
        clearSpaRebindTimer();
        pendingDiscardWakeTabIds.clear();
        await chrome.alarms?.clear?.(RECOVERY_VERIFY_ALARM)?.catch?.(() => undefined);
        await chrome.alarms?.clear?.(TELEMETRY_ALARM)?.catch?.(() => undefined);
        const updated = await getTasks();
        await syncAlarm(updated);
        await syncPower(updated);
        await updateBadge(updated);
        return { ok: true, pausedCount };
      });
    }
    case 'RESUME_ALL': {
      return transact(async () => {
        const tasks = await getTasks();
        const resumed = [];
        const skipped = [];
        for (const [id, task] of Object.entries(tasks)) {
          if (!task || task.enabled) continue;
          try {
            if (task.maxSends > 0 && task.sentCount + (task.manualSentCount || 0) >= task.maxSends) {
              throw fail(t('已达到所设上限；请开始新任务。'));
            }
            if (task.mode === 'queue-once' && task.queueIndex >= task.queue.length) {
              throw fail(t('队列已完成；请开始新任务。'));
            }
            if (revokedRuns.has(task.runId)) {
              throw fail(t('发送准备未完成；已暂停，请检查后再继续。'));
            }
            let taskToResume = task;
            if (Number.isInteger(task.tabId)) {
              let liveTab = null;
              try { liveTab = await chrome.tabs.get(task.tabId); } catch { liveTab = null; }
              if (!liveTab) throw fail(t('未找到与该任务匹配的打开标签页。'));
              const liveUrl = normalizeUrl(liveTab.url);
              if (liveUrl !== task.url && !isSameSessionUrlPromotion(task.url, liveUrl)) {
                throw fail(t('目标任务标签页当前地址不匹配。'));
              }
              if (liveUrl !== task.url) {
                taskToResume = { ...task, url: liveUrl };
                await setJob(taskToResume, task.id);
                const prevVerified = verifiedTopDocuments.get(task.tabId);
                if (prevVerified && (prevVerified.url === task.url || isSameSessionUrlPromotion(prevVerified.url, liveUrl))) {
                  verifiedTopDocuments.set(task.tabId, { url: liveUrl, documentId: prevVerified.documentId });
                  persistVerifiedTopDocuments();
                }
              }
            } else {
              const allTabs = await queryGrantedTargetTabs();
              const matches = allTabs.filter(item => validateTarget(item.url) && normalizeUrl(item.url) === task.url);
              if (matches.length !== 1) throw fail(t('未找到与该任务匹配的打开标签页。'));
            }
            bumpTaskVersion(id);
            failedStopVersionByTask.delete(id);
            await resumeTaskLocked(taskToResume, captureTaskIntent(id), { parallel: true });
            resumed.push(id);
          } catch (error) {
            skipped.push({ id, reason: errorMessage(error) });
          }
        }
        return { ok: true, resumed, skipped };
      });
    }
    case 'SAVE_DRAFT': return saveDraft(message);
    case 'SAVE_TEMPLATES': return saveTemplates(message);
    case 'CLEAR_LOGS': {
      // Queue only the epoch cutover. Diagnostic I/O never holds Pause's queue.
      let clearing, activityClearing;
      let outcomes;
      await transact(async () => {
        clearing = clearDeliveryDiagnostics();
        activityClearing = clearActivityLog();
        const telemetryClearing = clearTelemetryData({ clearPolicy: false });
        outcomes = Promise.allSettled([clearing, activityClearing, telemetryClearing]);
      });
      const results = await outcomes;
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      return { ok: true };
    }
    case 'CLEAR_DATA': {
      bridgeClearEpoch += 1;
      let clearing, activityClearing, outcomes;
      let draftClearing;
      let stateError;
      let markerWritten = false;
      const clearedGeneration = draftGeneration;
      const paused = transact(async () => {
        clearStaggerTimer();
        const tasks = await getTasks();
        const taskList = Object.values(tasks);
        let maxFence = 0;
        const fenceSession = await chrome.storage.session.get(['submissionFenceUntil', SUBMISSION_FENCE_BY_TASK_KEY]).catch(() => ({}));
        const fenceLocalMap = await chrome.storage.local.get(SUBMISSION_FENCE_BY_TASK_KEY).catch(() => ({}));
        if (Number.isFinite(fenceSession?.submissionFenceUntil)) maxFence = Math.max(maxFence, fenceSession.submissionFenceUntil);
        for (const mapObj of [fenceSession?.[SUBMISSION_FENCE_BY_TASK_KEY], fenceLocalMap?.[SUBMISSION_FENCE_BY_TASK_KEY]]) {
          if (isPlainObj(mapObj)) {
            for (const val of Object.values(mapObj)) {
              if (Number.isFinite(val)) maxFence = Math.max(maxFence, val);
            }
          }
        }
        if (taskList.length === 0) {
          await pauseLocked(null, t('已停止任务并清除本地数据。'), 'paused',
            jobLogContext(null, null, { code: 'user-clear-data', trigger: 'clear-data' }), false, { globalStop: true });
        } else {
          for (const currentJob of taskList) {
            const stopped = await pauseLocked(currentJob, t('已停止任务并清除本地数据。'), 'paused',
              jobLogContext(currentJob, null, { code: 'user-clear-data', trigger: 'clear-data' }), false, { globalStop: true });
            if (Number.isFinite(stopped?.submissionFenceUntil)) maxFence = Math.max(maxFence, stopped.submissionFenceUntil);
          }
        }
        if (maxFence > Date.now()) {
          const storedFence = (await chrome.storage.local.get('submissionFenceUntil')).submissionFenceUntil;
          await chrome.storage.local.set({ submissionFenceUntil: Math.max(Number.isFinite(storedFence) ? storedFence : 0, maxFence) });
        }
        await setJob(null);
        pendingRunIds.clear();
        recoveryVerifyByTask.clear();
        inFlightTaskIds.clear();
        lastOriginDispatchAt.clear();
        intentVersionByTask.clear();
        pendingStopIntentsByTask.clear();
        failedStopVersionByTask.clear();
        pendingStartReservationByTask.clear();
        verifiedTopDocuments.clear();
        lastDialogPingAt.clear();
        for (const id of [...activeKeepWarmTabs]) syncTabKeepWarm(id, false);
        activeKeepWarmTabs.clear();
        desiredKeepWarmTabs.clear();
        preHydrationKeepWarmCleared = true;
        preHydrationKeepWarmDirty = false;
        preHydrationKeepWarmRemoved.clear();
        preHydrationKeepWarmPersisted.clear();
        persistActiveKeepWarmTabs();
        autoDiscardProtectAt.clear();
        pendingDiscardWakeTabIds.clear();
        orphanWakeAttempts.clear();
        unboundTabRetries.clear();
        chunkFailureStreaks.clear();
        clearSpaRebindTimer();
        /* @cws-device-start */
        nativeBridgeDiagnosticTimes.clear();
        /* @cws-device-end */
        await chrome.storage?.session?.remove?.([VERIFIED_TOP_DOCS_KEY, BROWSER_RESTORED_IDS_KEY, 'browserRestoredLoggedJobId', ACTIVE_KEEP_WARM_TABS_KEY]).catch(() => undefined);
        clearing = clearDeliveryDiagnostics();
        activityClearing = clearActivityLog();
        await clearTelemetryData({ clearPolicy: true });
        await chrome.alarms?.clear?.(BRIDGE_HEAL_ALARM)?.catch?.(() => undefined);
        await chrome.alarms?.clear?.(EXT_UPDATE_ALARM)?.catch?.(() => undefined);
        await chrome.alarms?.clear?.(RECOVERY_VERIFY_ALARM)?.catch?.(() => undefined);
        await chrome.alarms?.clear?.(TELEMETRY_ALARM)?.catch?.(() => undefined);
        // Preserve acLastSeenWhatsNewVersion so clearing task/prompt data doesn't re-pop update notes.
        for (const key of ['uiTheme', /* @cws-device-start */ ADMIN_BROWSER_RESTORE, /* @cws-device-end */ PAUSE_MARKER, MOST_RECENT_PAUSED_RUNS_KEY, 'acExtToken', 'acPairCode', 'acPairCreatedAt', 'acBridgeHealth', 'acBridgeLastHealAt', EXT_UPDATE_STORAGE_KEY]) await chrome.storage.local.remove(key);
        if (BUNDLED_PROMPT) await chrome.storage.local.set({ privatePresetImported: true });
      });
      draftClearing = draftQueue.then(async () => {
        await paused;
        await chrome.storage.local.set({ [DRAFT_CLEAR_MARKER]: true });
        markerWritten = true;
        const history = Promise.allSettled([clearing, activityClearing]);
        // Rotate durably before removing config; an old empty draft has the same base.
        await writeDraftVersion(clearedGeneration, 0);
        await chrome.storage.local.remove('templates');
        await chrome.storage.local.remove('config');
        if ((await history).every(result => result.status === 'fulfilled'))
          await chrome.storage.local.remove(DRAFT_CLEAR_MARKER);
      });
      draftQueue = draftClearing.catch(() => undefined);
      try {
        await paused;
      } catch (error) { stateError = error; }
      if (clearing && activityClearing) {
        outcomes = Promise.allSettled([clearing, activityClearing, draftClearing]);
      }
      if (!outcomes) { draftClearFailed = true; throw stateError; }
      const results = await outcomes;
      if (results.some(result => result.status === 'rejected') || stateError || !markerWritten) draftClearFailed = true;
      else draftClearFailed = false;
      if (stateError) throw stateError;
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      chrome.runtime.sendMessage({ type: 'DRAFT_DATA_CLEARED', generation: clearedGeneration }).catch(() => undefined);
      return { ok: true };
    }
    default: throw fail(t('不支持的操作。'));
  }
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  let version = globalEpoch;
  let taskIntent = null;
  let isTaskStop = false;
  let taskStopId = null;
  let taskStopVersion = 0;
  const ownExtensionPage = chrome.runtime.id && sender.id === chrome.runtime.id
    && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
  if (message?.type === 'CLEAR_DATA' && ownExtensionPage) {
    draftGeneration = token();
    draftRevision = 0;
    draftClearPending++;
  }
  const isParallel = message?.parallel === true;
  if (message?.type === 'PREPARE_START' && ownExtensionPage) {
    if (isParallel) {
      prunePendingStartReservations();
      const startToken = token();
      pendingStartReservationByTask.set(startToken, {
        globalEpoch,
        tabId: Number.isInteger(message.tabId) ? message.tabId : null,
        createdAt: Date.now(),
      });
      prunePendingStartReservations();
      taskIntent = { globalEpoch, parallel: true, startToken };
    } else {
      version = bumpGlobalEpoch();
      pendingActivationVersion = version;
      pendingStartReservation = { version, token: token() };
    }
  } else if (message?.type === 'START' && isParallel) {
    if (Object.hasOwn(message, 'startToken')) {
      prunePendingStartReservations();
      const entry = ownExtensionPage ? pendingStartReservationByTask.get(message.startToken) : null;
      if (entry && entry.globalEpoch === globalEpoch && Date.now() - (entry.createdAt || 0) < PENDING_START_TTL_MS) {
        version = entry.globalEpoch;
        pendingStartReservationByTask.delete(message.startToken);
      } else {
        version = -1;
      }
    } else {
      version = globalEpoch;
    }
  } else if (message?.type === 'START' && Object.hasOwn(message, 'startToken')) {
    if (ownExtensionPage && pendingStartReservation?.token === message.startToken
        && pendingStartReservation.version === globalEpoch) {
      version = pendingStartReservation.version;
      pendingStartReservation = null;
    } else version = -1;
  } else if (ownExtensionPage && ['PAUSE_TASK', 'REMOVE_TASK'].includes(message?.type)) {
    const tid = typeof message.taskId === 'string' && message.taskId ? message.taskId : null;
    if (tid) {
      taskStopId = tid;
      taskStopVersion = bumpTaskVersion(tid);
      pendingStopIntentsByTask.set(tid, (pendingStopIntentsByTask.get(tid) || 0) + 1);
      isTaskStop = true;
      taskIntent = { globalEpoch, taskId: tid, taskVersion: taskStopVersion };
    }
  } else if (ownExtensionPage && message?.type === 'RESUME_TASK') {
    const tid = typeof message.taskId === 'string' && message.taskId ? message.taskId : null;
    if (tid) {
      const tv = bumpTaskVersion(tid);
      failedStopVersionByTask.delete(tid);
      taskIntent = { globalEpoch, taskId: tid, taskVersion: tv };
    }
  } else if (ownExtensionPage && message?.type === 'SEND_NOW_TASK') {
    const tid = typeof message.taskId === 'string' && message.taskId ? message.taskId : null;
    if (tid) {
      taskIntent = captureTaskIntent(tid);
    }
  } else if (ownExtensionPage && ['START', 'PAUSE', 'RESUME', 'PAUSE_ALL', 'CLEAR_DATA'].includes(message?.type)) {
    version = bumpGlobalEpoch();
    pendingStartReservation = null;
    pendingStartReservationByTask.clear();
    pendingActivationVersion = ['START', 'RESUME'].includes(message.type) ? version : null;
  }
  if (message?.type === 'CLEAR_DATA') pendingDataClears++;
  if (ownExtensionPage && ['PAUSE', 'PAUSE_ALL', 'CLEAR_DATA'].includes(message?.type)) pendingStopIntents++;
  if (['CLEAR_LOGS', 'CLEAR_DATA'].includes(message?.type)) pendingHistoryClears++;
  dispatch(message, sender, version, taskIntent).then(value => value, error => ({ ok: false, error: errorMessage(error) })).then(response => {
    if (message?.type === 'CLEAR_DATA') pendingDataClears--;
    if (ownExtensionPage && ['PAUSE', 'PAUSE_ALL', 'CLEAR_DATA'].includes(message?.type)) {
      pendingStopIntents--;
      if (!response?.ok && version === globalEpoch) failedStopVersion = version;
    }
    if (isTaskStop && taskStopId) {
      const nextCount = Math.max(0, (pendingStopIntentsByTask.get(taskStopId) || 1) - 1);
      if (nextCount === 0) pendingStopIntentsByTask.delete(taskStopId);
      else pendingStopIntentsByTask.set(taskStopId, nextCount);
      if (!response?.ok && getTaskVersion(taskStopId) === taskStopVersion) {
        failedStopVersionByTask.set(taskStopId, taskStopVersion);
      } else if (message?.type === 'REMOVE_TASK' && response?.ok && nextCount === 0) {
        intentVersionByTask.delete(taskStopId);
        failedStopVersionByTask.delete(taskStopId);
      }
    }
    if (message?.type === 'CLEAR_DATA' && ownExtensionPage) draftClearPending--;
    if (['CLEAR_LOGS', 'CLEAR_DATA'].includes(message?.type)) pendingHistoryClears--;
    if (!isParallel && pendingActivationVersion === version && ['START', 'RESUME'].includes(message?.type)) pendingActivationVersion = null;
    sendResponse(response);
  });
  return true;
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === BRIDGE_HEAL_ALARM) {
    ensureInitialized().then(() => runBridgeSelfHealCheck()).catch(() => undefined);
    return;
  }
  if (alarm.name === EXT_UPDATE_ALARM) {
    ensureInitialized().then(() => runExtensionUpdateCheck({ force: false })).catch(() => undefined);
    return;
  }
  /* @cws-device-start */
  if (alarm.name === OFFICIAL_RECOVERY_ALARM) {
    ensureInitialized().then(() => officialRecovery.runRecovery({ trigger: 'alarm' })).catch(() => undefined);
    return;
  }
  /* @cws-device-end */
  if (alarm.name === TELEMETRY_ALARM) {
    ensureInitialized().then(() => handleTelemetryAlarmTick()).catch(() => undefined);
    return;
  }
  if (alarm.name === RECOVERY_VERIFY_ALARM) {
    const version = globalEpoch;
    ensureInitialized().then(() => handleRecoveryVerifyAlarm(version)).catch(() => undefined);
    return;
  }
  if (alarm.name !== ALARM_NAME) return;
  const version = globalEpoch;
  ensureInitialized().then(async () => {
    // A periodic alarm can arrive after Pause cleared the previous one.
    // Serialize the fresh check with Start/Resume so a sibling keeps its timer.
    const active = await transact(async () => {
      if (version !== globalEpoch) return false;
      const tasks = await getTasks();
      if (Object.values(tasks).some(task => task?.enabled === true)) return true;
      await chrome.alarms.clear(ALARM_NAME);
      return false;
    });
    if (active) await drainDueTasks(version);
  }).catch(() => undefined);
});
chrome.tabs.onRemoved.addListener(tabId => {
  clearVerifiedTopDocument(tabId);
  lastDialogPingAt.delete(tabId);
  const wasHydrated = keepWarmHydrated;
  let wasActive = activeKeepWarmTabs.delete(tabId);
  desiredKeepWarmTabs.delete(tabId);
  if (wasActive) {
    persistActiveKeepWarmTabs();
    ensureTelemetryMetaBuckets();
    telemetryMeta.tabLifecycle.keepWarmReleased = (telemetryMeta.tabLifecycle.keepWarmReleased || 0) + 1;
    recordMemoryEvent('keepwarm-released', tabId, 'release');
  } else if (!wasHydrated) {
    preHydrationKeepWarmRemoved.add(tabId);
  }
  autoDiscardProtectAt.delete(tabId);
  pendingDiscardWakeTabIds.delete(tabId);
  orphanWakeAttempts.delete(tabId);
  clearSpaRebindTimer(tabId);
  clearTabMemoryTracking(tabId);
  ensureInitialized().then(async () => {
    if (!wasActive && !wasHydrated && preHydrationKeepWarmPersisted.delete(tabId)) {
      wasActive = true;
      persistActiveKeepWarmTabs();
      ensureTelemetryMetaBuckets();
      telemetryMeta.tabLifecycle.keepWarmReleased = (telemetryMeta.tabLifecycle.keepWarmReleased || 0) + 1;
      recordMemoryEvent('keepwarm-released', tabId, 'release');
    }
    let shouldForceFlush = wasActive && activeKeepWarmTabs.size === 0;
    await transact(async () => {
      const tasks = await getTasks();
      const matched = Object.values(tasks).filter(item => item?.tabId === tabId);
      for (const job of matched) {
        const interrupted = hasInterruptedSubmission(job);
        if (interrupted) {
          if (job.fullAutoApproval === true) {
            await holdUnknownLocked(job, t('本周期结果未知；未立即重试，将在下一正常周期继续。'),
              jobLogContext(job, null, { code: 'target-closed', trigger: 'tab-removed' }), Date.now(),
              { tabId: null, autoDiscardableChanged: false, discardProtection: 'pending' });
            continue;
          }
          const paused = await pauseLocked(job, t('发送期间目标关闭，结果未确认；已暂停，请检查会话后再继续。'), 'unconfirmed',
            jobLogContext(job, null, { code: 'target-closed', trigger: 'tab-removed' }), true);
          await setJob({ ...paused, tabId: null, runKind: null, preDispatch: undefined, autoDiscardableChanged: false, discardProtection: 'pending' }, job.id);
          continue;
        }
        const waiting = { ...job, tabId: null, runId: token(), runDeadline: null, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, nextAt: job.enabled ? Math.max(job.nextAt || 0, Date.now() + RETRY_MS) : null, autoDiscardableChanged: false, discardProtection: 'pending', statusText: t('目标标签已关闭；任务保持原启用状态，等待原页面重新打开。') };
        await setJob(waiting, waiting.id);
        if (job.enabled) {
          await recordActivityEvent('target-closed', waiting.statusText,
            jobLogContext(waiting, null, { code: 'target-closed', trigger: 'tab-removed' }));
        }
        await updateBadge(waiting);
      }
      if (wasActive && !shouldForceFlush) {
        const freshTasks = matched.length ? await getTasks() : tasks;
        const enabledTasks = Object.values(freshTasks).filter(item => item?.enabled === true);
        if (enabledTasks.length === 0) shouldForceFlush = true;
      }
    });
    if (shouldForceFlush) {
      await flushTelemetryIfDirty({ force: true }).catch(() => undefined);
    }
  }).catch(() => undefined);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const wasVerifiedTopDocument = verifiedTopDocuments.has(tabId);
  if (changeInfo.status === 'loading') {
    clearVerifiedTopDocument(tabId);
    lastDialogPingAt.delete(tabId);
    pruneUnsupportedEditorDocsForTab(tabId);
    tabHeapBreachStreaks.delete(tabId);
    tabDomBreachStreaks.delete(tabId);
    tabPerfPrevCounters.delete(tabId);
  } else if (changeInfo.url && verifiedTopDocuments.get(tabId)?.url !== normalizeUrl(changeInfo.url)) {
    const nextNormalizedUrl = normalizeUrl(changeInfo.url);
    const prevVerified = verifiedTopDocuments.get(tabId);
    if (prevVerified && isSameSessionUrlPromotion(prevVerified.url, nextNormalizedUrl)) {
      verifiedTopDocuments.set(tabId, { url: nextNormalizedUrl, documentId: prevVerified.documentId });
      persistVerifiedTopDocuments();
    } else {
      clearVerifiedTopDocument(tabId);
      pruneUnsupportedEditorDocsForTab(tabId);
      tabHeapBreachStreaks.delete(tabId);
      tabDomBreachStreaks.delete(tabId);
      tabPerfPrevCounters.delete(tabId);
    }
  }
  const hasUrlChange = Boolean(changeInfo.url);
  const isComplete = changeInfo.status === 'complete';
  const isAutoDiscardReset = changeInfo.autoDiscardable === true;
  const isDiscardedTransition = changeInfo.discarded === true;
  const isFrozenTransition = changeInfo.frozen === true;
  const isWakeTransition = changeInfo.discarded === false || changeInfo.frozen === false;
  if (!hasUrlChange && !isComplete && !isAutoDiscardReset && !isWakeTransition && !isDiscardedTransition && !isFrozenTransition) return;
  const candidateUrl = changeInfo.url || tab?.url || '';
  if (!hasUrlChange && !isAutoDiscardReset && !isWakeTransition && !isDiscardedTransition && !isFrozenTransition && candidateUrl && !isSupportedSiteOrigin(candidateUrl) && !wasVerifiedTopDocument) return;
  const version = globalEpoch;
  ensureInitialized().then(async () => {
    if (isDiscardedTransition || isFrozenTransition) {
      const tasks = await getTasks();
      const tid = findTaskIdForTab(tasks, tabId);
      const job = tid ? tasks[tid] : null;
      if (job?.enabled && job.tabId === tabId) {
        const meta = ensureTelemetryMetaBuckets();
        const now = Date.now();
        if (isDiscardedTransition) {
          meta.tabLifecycle.discarded = (meta.tabLifecycle.discarded || 0) + 1;
          bumpPerfHourly({ discards: 1 }, now);
          recordMemoryEvent('tab-discarded', job, 'discard', {}, now);
          await recordActivityEvent('tab-discarded', t('目标标签页已被浏览器休眠释放内存。'),
            jobLogContext(job, null, { code: 'tab-discarded', trigger: 'tab-updated' })).catch(() => undefined);
        }
        if (isFrozenTransition) {
          meta.tabLifecycle.frozen = (meta.tabLifecycle.frozen || 0) + 1;
          bumpPerfHourly({ freezes: 1 }, now);
          recordMemoryEvent('tab-frozen', job, 'freeze', {}, now);
          await recordActivityEvent('tab-frozen', t('目标标签页已被浏览器冻结。'),
            jobLogContext(job, null, { code: 'tab-frozen', trigger: 'tab-updated' })).catch(() => undefined);
        }
        markTelemetryDirty();
      }
      if (!hasUrlChange && !isComplete && !isAutoDiscardReset && !isWakeTransition) return;
    }
    if (isAutoDiscardReset) {
      await transact(async () => {
        if (version !== globalEpoch || pendingStopIntents > 0) return;
        const tasks = await getTasks();
        const tid = findTaskIdForTab(tasks, tabId);
        if (intentionallyUnprotectedTabs.has(tabId) && !(tid && inFlightTaskIds.has(tid))) return;
        const job = tid ? tasks[tid] : null;
        if (!job?.enabled || job.tabId !== tabId || job.preventDiscard === false) return;
        const now = Date.now();
        if (!shouldProtectTabNow(job, cachedMemoryPolicy, now).preventDiscard) return;
        if (now - (autoDiscardProtectAt.get(tabId) || 0) < AUTO_DISCARD_PROTECT_COOLDOWN_MS) return;
        let liveTab;
        try { liveTab = await chrome.tabs.get(tabId); } catch { return; }
        if (!liveTab || normalizeUrl(liveTab.url) !== job.url || liveTab.autoDiscardable !== true) return;
        autoDiscardProtectAt.delete(tabId);
        autoDiscardProtectAt.set(tabId, now);
        while (autoDiscardProtectAt.size > 64) autoDiscardProtectAt.delete(autoDiscardProtectAt.keys().next().value);
        const protection = await protectFromDiscard(liveTab, true);
        const current = await getJob(job.id);
        if (!current?.enabled || current.id !== job.id || current.tabId !== tabId) return;
        const nextProtection = {
          ...protection,
          ...(typeof current.originalAutoDiscardable === 'boolean' ? { originalAutoDiscardable: current.originalAutoDiscardable } : {}),
        };
        if (nextProtection.autoDiscardableChanged !== current.autoDiscardableChanged
            || nextProtection.discardProtection !== current.discardProtection
            || nextProtection.originalAutoDiscardable !== current.originalAutoDiscardable) {
          await setJob({ ...current, ...nextProtection }, current.id);
        }
      });
    }
    let attemptedRebind = false;
    const maybeScheduleReboundRun = async () => {
      if (version !== globalEpoch) return;
      const tasks = await getTasks();
      const tid = findTaskIdForTab(tasks, tabId);
      const after = tid ? tasks[tid] : null;
      if (after?.enabled && after.tabId === tabId && (!after.nextAt || after.nextAt <= Date.now() + 600)) {
        scheduleFastWakeRun(after.id, captureTaskIntent(after.id), after.nextAt || (Date.now() + 500));
      }
    };
    if (hasUrlChange) {
      const zeroWriteCounterKeys = ['fillCalls', 'modelWrites', 'domWrites', 'dispatchAttempts', 'manualIntents', 'rejectedChunks', 'attachmentsRemoved'];
      const hasRecordedSendMutation = (job, pending) => !pending
        || job.editorCommitRunId === job.runId
        || job.manualSubmissionPending === true
        || pending.mainCommitPending === true
        || pending.mainCommitAdmitted === true
        || pending.dispatched === true
        || pending.commitUncertain === true
        || pending.manualSubmission === true
        || Boolean(pending.confirmedReceipt)
        || pending.delivery?.mainCommitAdmitted === true
        || (pending.delivery?.retired?.length || 0) > 0
        || zeroWriteCounterKeys.some(key => (pending.trace?.counters?.[key] || 0) > 0);
      const phaseOne = await transact(async () => {
        const tasks = await getTasks();
        const tid = findTaskIdForTab(tasks, tabId);
        const job = tid ? tasks[tid] : null;
        if (!job?.enabled || job.tabId !== tabId) return { done: false, leftTarget: false };
        let currentTab;
        try { currentTab = await chrome.tabs.get(tabId); } catch { return { done: true, leftTarget: true }; }
        const liveUrl = normalizeUrl(currentTab.url);
        if (liveUrl === job.url) return { done: false, leftTarget: false };
        if (isSameSessionUrlPromotion(job.url, liveUrl)) {
          const promoted = { ...job, url: liveUrl };
          await setJob(promoted, job.id);
          promoteInFlightRunState(job, liveUrl);
          return { done: false, leftTarget: false };
        }
        const interrupted = hasInterruptedSubmission(job);
        if (!interrupted) {
          await restoreDiscard(job);
          syncTabKeepWarm(tabId, false);
          pendingDiscardWakeTabIds.delete(tabId);
          const waiting = { ...job, tabId: null, runId: token(), runDeadline: null, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, nextAt: Math.max(job.nextAt || 0, Date.now() + RETRY_MS), autoDiscardableChanged: false, discardProtection: 'pending', statusText: t('原目标页面已离开；等待原地址重新打开，不会给其他会话发送。') };
          await setJob(waiting, waiting.id);
          await recordActivityEvent('target-closed', waiting.statusText,
            jobLogContext(waiting, null, { code: 'target-changed', trigger: 'tab-updated' }));
          await updateBadge(waiting);
          return { done: true, leftTarget: true };
        }
        const activePending = [...pendingPageResults.values()].filter(item => item.runId === job.runId && !item.accountingReceipt && !item.retiredForReplacement);
        const pending = activePending.length === 1 ? activePending[0] : null;
        if (hasRecordedSendMutation(job, pending)) {
          if (job.fullAutoApproval === true) {
            syncTabKeepWarm(tabId, false);
            pendingDiscardWakeTabIds.delete(tabId);
            await holdUnknownLocked(job, t('本周期结果未知；未立即重试，将在下一正常周期继续。'),
              jobLogContext(job, null, { code: 'target-changed', trigger: 'tab-updated' }), Date.now(),
              { tabId: null, discardProtection: 'pending' });
            return { done: true, leftTarget: true };
          }
          const paused = await pauseLocked(job, t('发送期间页面改变，结果未确认；已暂停，请检查原会话后再继续。'), 'unconfirmed',
            jobLogContext(job, null, { code: 'target-changed', trigger: 'tab-updated' }), true);
          await setJob({ ...paused, tabId: null, runKind: null, preDispatch: undefined, discardProtection: 'pending' }, job.id);
          return { done: true, leftTarget: true };
        }
        return { done: false, leftTarget: false, probe: { jobId: job.id, runId: job.runId, pending, cap: captureTaskIntent(job.id) } };
      });
      if (phaseOne.done) {
        if (phaseOne.leftTarget) return;
      } else if (phaseOne.probe) {
        const { jobId, runId, pending, cap } = phaseOne.probe;
        let provenZeroWrite = false;
        try {
          const cancelRace = await raceWithTimeout(
            chrome.tabs.sendMessage(pending.tabId, { type: 'CANCEL_RUN', runId: pending.runId, resultToken: pending.resultToken },
              pending.documentId ? { documentId: pending.documentId } : { frameId: 0 }),
            1000
          );
          const reply = !cancelRace.timedOut && !cancelRace.error ? cancelRace.value : null;
          const counters = reply?.diagnosticProgress?.counters;
          if (reply?.revoked === true && reply.runId === pending.runId && reply.resultToken === pending.resultToken
              && reply.diagnosticProgress?.observations?.manualPending !== true
              && counters && typeof counters === 'object'
              && zeroWriteCounterKeys.every(key => counters[key] === 0)) {
            pageProgress(pending, reply.diagnosticProgress, 'adapter');
            provenZeroWrite = true;
          }
        } catch { provenZeroWrite = false; }
        const leftTarget = await transact(async () => {
          const current = await getJob(jobId);
          if (!current?.enabled || current.id !== jobId || current.tabId !== tabId) return false;
          let currentTab;
          try { currentTab = await chrome.tabs.get(tabId); } catch { return true; }
          const liveUrl = normalizeUrl(currentTab.url);
          if (liveUrl === current.url) return false;
          if (isSameSessionUrlPromotion(current.url, liveUrl)) {
            const promoted = { ...current, url: liveUrl };
            await setJob(promoted, current.id);
            promoteInFlightRunState(current, liveUrl);
            return false;
          }
          const stillInterrupted = current.runId === runId && hasInterruptedSubmission(current);
          if (stillInterrupted && provenZeroWrite && isTaskIntentCurrent(current.id, cap) && !hasRecordedSendMutation(current, pending)) {
            addRevokedRun(current.runId);
            wakeRunWaiters(current.runId);
            pending.closed = true;
            if (pending.delivery) pending.delivery.cancelReason = 'target-changed';
            pending.resolve({ status: 'cancelled' });
            await restoreDiscard(current);
            syncTabKeepWarm(tabId, false);
            pendingDiscardWakeTabIds.delete(tabId);
            const waiting = { ...current, tabId: null, runId: token(), runDeadline: null, phase: 'idle', runKind: null, preDispatch: undefined, pendingTakeoverToken: undefined, pendingTakeoverLanguage: undefined, pendingTakeoverTrigger: undefined, pendingTakeoverKind: undefined, nextAt: Math.max(current.nextAt || 0, Date.now() + RETRY_MS), autoDiscardableChanged: false, discardProtection: 'pending', statusText: t('原目标页面已离开；等待原地址重新打开，不会给其他会话发送。') };
            await setJob(waiting, waiting.id);
            await syncAlarm(waiting);
            await syncPower(waiting);
            await recordActivityEvent('target-closed', waiting.statusText,
              jobLogContext(waiting, null, { code: 'target-changed', trigger: 'tab-updated' }));
            await updateBadge(waiting);
            return true;
          }
          if (stillInterrupted) {
            if (current.fullAutoApproval === true) {
              syncTabKeepWarm(tabId, false);
              pendingDiscardWakeTabIds.delete(tabId);
              await holdUnknownLocked(current, t('本周期结果未知；未立即重试，将在下一正常周期继续。'),
                jobLogContext(current, null, { code: 'target-changed', trigger: 'tab-updated' }), Date.now(),
                { tabId: null, discardProtection: 'pending' });
              return true;
            }
            const paused = await pauseLocked(current, t('发送期间页面改变，结果未确认；已暂停，请检查原会话后再继续。'), 'unconfirmed',
              jobLogContext(current, null, { code: 'target-changed', trigger: 'tab-updated' }), true);
            await setJob({ ...paused, tabId: null, runKind: null, preDispatch: undefined, discardProtection: 'pending' }, current.id);
            return true;
          }
          return false;
        });
        if (leftTarget) return;
      }
      const allTasks = await getTasks();
      const updatedUrl = normalizeUrl(changeInfo.url);
      if (version === globalEpoch && updatedUrl) {
        const backedOffMatches = Object.values(allTasks).filter(item =>
          item?.enabled && item.phase === 'idle' && updatedUrl === item.url && unboundTabRetries.has(item.id));
        if (backedOffMatches.length > 0) {
          await transact(async () => {
            for (const match of backedOffMatches) {
              const current = await getJob(match.id);
              if (!current?.enabled || current.phase !== 'idle' || updatedUrl !== current.url || !unboundTabRetries.has(current.id)) continue;
              unboundTabRetries.delete(current.id);
              const clampAt = Date.now() + 1000;
              const nextAt = Number.isFinite(current.nextAt) ? Math.min(current.nextAt, clampAt) : clampAt;
              const updated = { ...current, nextAt };
              await setJob(updated, updated.id);
              await syncAlarm(updated);
            }
          });
        }
      }
      const matchingOrphan = Object.values(allTasks).find(item => item?.enabled && item.tabId === null && item.phase === 'idle' && updatedUrl === item.url);
      if (matchingOrphan && version === globalEpoch) {
        attemptedRebind = true;
        const rebound = await rebindOrphanedJobIfUnique(version, tabId, { allowSpa: true });
        if (rebound) {
          await maybeScheduleReboundRun();
        } else if (version === globalEpoch && !spaRebindTimers.has(tabId)) {
          const retryTimer = setTimeout(() => {
            spaRebindTimers.delete(tabId);
            if (version !== globalEpoch) return;
            ensureInitialized().then(async () => {
              const latestTasks = await getTasks();
              const stillOrphan = Object.values(latestTasks).some(item => item?.enabled && item.tabId === null && item.phase === 'idle');
              if (version !== globalEpoch || !stillOrphan) return;
              const retryRebound = await rebindOrphanedJobIfUnique(version, tabId, { allowSpa: true });
              if (retryRebound && version === globalEpoch) {
                await maybeScheduleReboundRun();
              }
            }).catch(() => undefined);
          }, 1500);
          spaRebindTimers.set(tabId, retryTimer);
        }
      }
    }
    if (isComplete) {
      const boundOutcome = await transact(async () => {
        const tasks = await getTasks();
        const tid = findTaskIdForTab(tasks, tabId);
        const job = tid ? tasks[tid] : null;
        if (!job?.enabled || job.tabId !== tabId) return { bound: false };
        let liveTab;
        try { liveTab = await chrome.tabs.get(tabId); } catch { return { bound: true }; }
        if (!liveTab || normalizeUrl(liveTab.url) !== job.url) return { bound: true };
        const cap = captureTaskIntent(job.id);
        const now = Date.now();
        const completeDesiredProtect = shouldProtectTabNow(job, cachedMemoryPolicy, now);
        if (isTaskIntentCurrent(job.id, cap)) syncTabKeepWarm(tabId, completeDesiredProtect.keepWarm);
        prunePendingDiscardWakes(now);
        const pendingWake = pendingDiscardWakeTabIds.get(tabId);
        const wakeCap = pendingWake?.cap ?? cap;
        if (!pendingWake || job.id !== pendingWake.jobId || !isTaskIntentCurrent(job.id, wakeCap)) {
          return { bound: true };
        }
        if (liveTab.discarded || liveTab.frozen) return { bound: true };
        const protection = await protectFromDiscard(liveTab, completeDesiredProtect.preventDiscard);
        const nextProtection = {
          ...protection,
          ...(typeof job.originalAutoDiscardable === 'boolean' ? { originalAutoDiscardable: job.originalAutoDiscardable } : {}),
        };
        if (job.phase === 'sending') {
          pendingWake.completed = true;
          if (nextProtection.autoDiscardableChanged !== job.autoDiscardableChanged
              || nextProtection.discardProtection !== job.discardProtection
              || nextProtection.originalAutoDiscardable !== job.originalAutoDiscardable) {
            await setJob({ ...job, ...nextProtection }, job.id);
          }
          return { bound: true };
        }
        if (job.phase === 'idle') {
          pendingDiscardWakeTabIds.delete(tabId);
          const wakeAt = now + 1500;
          const nextAt = Number.isFinite(job.nextAt) ? Math.min(job.nextAt, wakeAt) : wakeAt;
          const updated = { ...job, ...nextProtection, nextAt };
          await setJob(updated, updated.id);
          await syncAlarm(updated);
          return { bound: true, fastWake: { jobId: updated.id, cap: wakeCap, wakeAt: nextAt } };
        }
        return { bound: true };
      });
      if (boundOutcome?.fastWake && isTaskIntentCurrent(boundOutcome.fastWake.jobId, boundOutcome.fastWake.cap)) {
        scheduleFastWakeRun(boundOutcome.fastWake.jobId, boundOutcome.fastWake.cap, boundOutcome.fastWake.wakeAt);
      }
      if (!boundOutcome?.bound && !attemptedRebind) {
        attemptedRebind = true;
        const rebound = await rebindOrphanedJobIfUnique(version, tabId);
        if (rebound) await maybeScheduleReboundRun();
      }
    }
    if (isWakeTransition) {
      let handledBound = false;
      if (changeInfo.frozen === false) {
        const thawOutcome = await transact(async () => {
          if (version !== globalEpoch || pendingStopIntents > 0) return { bound: false };
          const tasks = await getTasks();
          const tid = findTaskIdForTab(tasks, tabId);
          const job = tid ? tasks[tid] : null;
          if (!job?.enabled || job.tabId !== tabId) return { bound: false };
          let liveTab;
          try { liveTab = await chrome.tabs.get(tabId); } catch { return { bound: true }; }
          if (!liveTab || liveTab.frozen || liveTab.discarded || normalizeUrl(liveTab.url) !== job.url) return { bound: true };
          const cap = captureTaskIntent(job.id);
          if (isTaskIntentCurrent(job.id, cap)) syncTabKeepWarm(tabId, shouldProtectTabNow(job, cachedMemoryPolicy).keepWarm);
          if (job.phase === 'idle' && job.lastDiagnosticCode === 'tab-frozen') {
            const now = Date.now();
            const wakeAt = now + 1500;
            const nextAt = Number.isFinite(job.nextAt) ? Math.min(job.nextAt, wakeAt) : wakeAt;
            const updated = { ...job, nextAt };
            await setJob(updated, updated.id);
            await syncAlarm(updated);
            return { bound: true, fastWake: { jobId: updated.id, cap, wakeAt: nextAt } };
          }
          return { bound: true };
        });
        handledBound = Boolean(thawOutcome?.bound);
        if (thawOutcome?.fastWake && isTaskIntentCurrent(thawOutcome.fastWake.jobId, thawOutcome.fastWake.cap)) {
          scheduleFastWakeRun(thawOutcome.fastWake.jobId, thawOutcome.fastWake.cap, thawOutcome.fastWake.wakeAt);
        }
      }
      if (!handledBound && !attemptedRebind) {
        const allTasks = await getTasks();
        if (Object.values(allTasks).some(item => item?.enabled && item.tabId === null && item.phase === 'idle')) {
          attemptedRebind = true;
          const rebound = await rebindOrphanedJobIfUnique(version, tabId);
          if (rebound) await maybeScheduleReboundRun();
        }
      }
    }
  }).catch(() => undefined);
});
chrome.runtime.onStartup?.addListener?.(() => {
  swBootReason = 'startup';
  ensureTelemetryMetaBuckets().swBootReason = swBootReason;
  /* @cws-device-start */
  bootRecoveryInitiated = true;
  /* @cws-device-end */
  const version = globalEpoch;
  ensureInitialized().then(async () => {
    /* @cws-device-start */
    await officialRecovery.runRecovery({ trigger: 'startup' }).catch(() => undefined);
    /* @cws-device-end */
    try {
      const observedTasks = await getTasks();
      if (!Object.values(observedTasks).some(item => item?.enabled) || version !== globalEpoch) return;
      const running = await transact(async () => {
        const tasks = await getTasks();
        const enabledTasks = Object.values(tasks).filter(item => item?.enabled);
        if (!enabledTasks.length || version !== globalEpoch) return false;
        try { await syncAlarm(tasks); }
        catch {
          if (version === globalEpoch) {
            for (const item of enabledTasks) {
              await pauseLocked(item, t('后台计时器不可用，未启动任务。'), 'scheduler-error',
                jobLogContext(item, null, { code: 'alarm-unavailable', trigger: 'startup' }));
            }
          }
          return false;
        }
        await updateBadge(tasks);
        return version === globalEpoch;
      });
      if (!running || version !== globalEpoch) return;
      if (version === globalEpoch) setTimeout(() => drainDueTasks(version).catch(() => undefined), 2500);
    } finally {
      void scheduleAndRunBridgeHealIfPaired();
      void scheduleAndRunExtUpdateIfPaired();
      void syncOptionalSiteContentScripts({ injectOptionalTabsOnly: true });
    }
  }).catch(() => undefined);
});
chrome.commands.onCommand.addListener(command => {
  if (command !== 'toggle-running') return;
  const activationWasPending = pendingActivationVersion === globalEpoch;
  const version = bumpGlobalEpoch();
  pendingActivationVersion = null;
  pendingStartReservation = null;
  pendingStartReservationByTask.clear();
  pendingStopIntents++;
  (async () => {
    await ensureInitialized();
    const { tasks, activeTaskId } = await transact(getTasksState);
    const job = activeTaskId && Object.hasOwn(tasks, activeTaskId) ? tasks[activeTaskId] : null;
    if (version !== globalEpoch) return;
    if (activationWasPending || job?.enabled) await transact(async () => {
      if (version !== globalEpoch) return;
      const current = await getJob(activeTaskId);
      await pauseLocked(current, t('已手动暂停；后续定时发送已停止。'), 'paused',
        jobLogContext(current, null, { code: 'command-pause', trigger: 'command' }));
    });
    else if (job) { pendingActivationVersion = version; await resume(version, job.id); }
  })().catch(() => { if (version === globalEpoch) failedStopVersion = version; }).finally(() => {
    pendingStopIntents--;
    if (pendingActivationVersion === version) pendingActivationVersion = null;
  });
});

chrome.runtime.onInstalled?.addListener?.(details => {
  if (details?.reason === 'install' || details?.reason === 'update') {
    swBootReason = details.reason;
    ensureTelemetryMetaBuckets().swBootReason = swBootReason;
  }
  ensureInitialized().then(async () => {
    const reason = details?.reason;
    if (reason === 'update') {
      await reconcileExtUpdateStateAfterInstall();
    }
    let connectRes = null;
    if (reason === 'install' || reason === 'update') {
      connectRes = await ensureConnectPageIfDisconnected(reason);
    }
    const currentVersion = chrome.runtime?.getManifest?.()?.version || '';
    if (reason === 'update'
        && typeof details?.previousVersion === 'string'
        && details.previousVersion.length > 0
        && currentVersion.length > 0
        && details.previousVersion !== currentVersion) {
      const stored = await chrome.storage?.local?.get?.([LAST_SEEN_WHATS_NEW_KEY]).catch(() => null);
      if (stored?.[LAST_SEEN_WHATS_NEW_KEY] !== currentVersion) {
        await chrome.storage?.local?.set?.({ [LAST_SEEN_WHATS_NEW_KEY]: currentVersion }).catch(() => undefined);
        await openOrFocusWhatsNewPage({ active: !connectRes?.opened }).catch(() => undefined);
      }
    }
    void scheduleAndRunBridgeHealIfPaired();
    void scheduleAndRunExtUpdateIfPaired();
    await syncOptionalSiteContentScripts({ injectAllGrantedTabs: true });
  }).catch(() => undefined);
});
chrome.storage?.onChanged?.addListener?.((changes, area) => {
  if (area !== 'local' || !Object.hasOwn(changes, 'acExtToken')) return;
  const nextToken = typeof changes.acExtToken.newValue === 'string' ? changes.acExtToken.newValue.trim() : '';
  if (!nextToken) {
    void clearExtUpdateAlarm();
  } else {
    void syncExtUpdateAlarm();
  }
});
chrome.permissions?.onAdded?.addListener?.(() => {
  ensureInitialized().then(() => syncOptionalSiteContentScripts({ injectOptionalTabsOnly: true })).catch(() => undefined);
});
chrome.permissions?.onRemoved?.addListener?.(() => {
  bumpTaskStateEpoch({ clearCache: true });
  ensureInitialized().then(async () => {
    await syncOptionalSiteContentScripts({ injectAllGrantedTabs: false });
    await transact(async () => {
      const tasks = await getTasks();
      for (const current of Object.values(tasks)) {
        if (!current?.enabled || await hasOptionalSitePermissionForUrl(current.url)) continue;
        await pauseLocked(current, t('该站点的可选页面权限已被撤销；任务已暂停，请重新授权后再继续。'), 'paused',
          jobLogContext(current, null, { code: 'composer-unavailable', trigger: 'user' }));
      }
    });
  }).catch(() => undefined);
});
chrome.runtime.onSuspend?.addListener?.(() => {
  void flushTelemetryIfDirty({ force: true }).catch(() => undefined);
});
