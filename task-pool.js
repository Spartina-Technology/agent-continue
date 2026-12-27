// Pure multi-tab task pool helpers for Agent Continue v6.3.0.
// Zero chrome.* globals, zero localization calls, zero imports.

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CONCURRENT_DISPATCH = 3;
export const ORIGIN_STAGGER_MS = 1200;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isSafeKey(key) {
  return typeof key === 'string' && key.length > 0 && !UNSAFE_KEYS.has(key);
}

function sanitizeTaskEntry(entry) {
  if (!isPlainObject(entry)) return null;
  if (!isSafeKey(entry.id)) return null;
  if (entry.tabId !== undefined && entry.tabId !== null && !Number.isInteger(entry.tabId)) return null;
  return entry;
}

function sortEntriesForCap(entries) {
  return entries.sort((a, b) => {
    const aEnabled = a.enabled === true ? 1 : 0;
    const bEnabled = b.enabled === true ? 1 : 0;
    if (aEnabled !== bEnabled) return bEnabled - aEnabled;
    const aLast = Number.isFinite(a.lastRunAt) ? a.lastRunAt : -Infinity;
    const bLast = Number.isFinite(b.lastRunAt) ? b.lastRunAt : -Infinity;
    if (aLast !== bLast) return bLast - aLast;
    const aCreated = Number.isFinite(a.createdAt) ? a.createdAt : -Infinity;
    const bCreated = Number.isFinite(b.createdAt) ? b.createdAt : -Infinity;
    if (aCreated !== bCreated) return bCreated - aCreated;
    return b.id.localeCompare(a.id);
  });
}

function pickFallbackActiveId(tasks) {
  const keys = Object.keys(tasks);
  if (!keys.length) return null;
  const enabledKey = keys.find(id => tasks[id]?.enabled === true);
  return enabledKey ?? keys[0];
}

export function siteKindFromUrlPure(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return 'unknown';
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' || url.port) return 'unknown';
    if (url.hostname === 'chatgpt.com') {
      if (/^\/dots\/(?:home|[A-Za-z0-9_-]+(?:~[A-Za-z0-9_-]+)?)\/?$/.test(url.pathname)) return 'dot';
      if (/^\/(?:(?:g|project)\/[^/]+\/)?c\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return 'chatgpt';
      return 'unknown';
    }
    if (url.hostname === 'gemini.google.com') {
      return /^\/(?:u\/\d+\/)?(?:app\/[A-Za-z0-9_-]+|agent(?:\/[A-Za-z0-9_-]+)?|gem\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)?)\/?$/.test(url.pathname) ? 'gemini' : 'unknown';
    }
    if (url.hostname === 'claude.ai') {
      return /^\/(?:project\/[A-Za-z0-9_-]+\/)?chat\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) ? 'claude' : 'unknown';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function originFromUrlPure(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return 'unknown';
  try {
    return new URL(rawUrl).origin || 'unknown';
  } catch {
    return 'unknown';
  }
}

export function normalizeTaskMap(rawTasks, legacyJob = null, fallbackActiveId = null, maxTasks = MAX_PARALLEL_TASKS) {
  const cap = Number.isSafeInteger(maxTasks) && maxTasks > 0 ? maxTasks : MAX_PARALLEL_TASKS;
  const source = isPlainObject(rawTasks)
    ? rawTasks
    : (isPlainObject(legacyJob) && isSafeKey(legacyJob.id) ? { [legacyJob.id]: legacyJob } : {});

  const validEntries = [];
  const seenIds = new Set();
  for (const [key, rawEntry] of Object.entries(source)) {
    if (!isSafeKey(key)) continue;
    const entry = sanitizeTaskEntry(rawEntry);
    if (!entry || entry.id !== key || seenIds.has(entry.id)) continue;
    seenIds.add(entry.id);
    validEntries.push(entry);
  }

  const kept = sortEntriesForCap(validEntries).slice(0, cap);
  const tasks = {};
  for (const entry of kept) {
    tasks[entry.id] = entry;
  }

  let activeTaskId = null;
  if (isSafeKey(fallbackActiveId) && Object.hasOwn(tasks, fallbackActiveId)) {
    activeTaskId = fallbackActiveId;
  } else if (isPlainObject(legacyJob) && isSafeKey(legacyJob.id) && Object.hasOwn(tasks, legacyJob.id)) {
    activeTaskId = legacyJob.id;
  } else {
    activeTaskId = pickFallbackActiveId(tasks);
  }

  return { tasks, activeTaskId };
}

export function upsertParallelTask(tasks, nextJob, options = {}) {
  const replaceAll = options?.replaceAll === true;
  const maxTasks = Number.isSafeInteger(options?.maxTasks) && options.maxTasks > 0
    ? options.maxTasks
    : MAX_PARALLEL_TASKS;

  const entry = sanitizeTaskEntry(nextJob);
  if (!entry) {
    return { ok: false, errorCode: 'INVALID_TASK' };
  }

  const base = {};
  if (isPlainObject(tasks)) {
    for (const [key, val] of Object.entries(tasks)) {
      if (!isSafeKey(key)) continue;
      if (isPlainObject(val)) base[key] = val;
    }
  }

  if (replaceAll) {
    const replacedTaskIds = Object.keys(base).filter(id => id !== entry.id);
    return {
      ok: true,
      tasks: { [entry.id]: entry },
      activeTaskId: entry.id,
      replacedTaskIds,
    };
  }

  const nextTasks = {};
  const replacedTaskIds = [];
  const nextTabIsInt = Number.isInteger(entry.tabId);

  for (const [id, existing] of Object.entries(base)) {
    const sameId = id === entry.id;
    const sameIntTab = nextTabIsInt && Number.isInteger(existing?.tabId) && existing.tabId === entry.tabId;
    if (sameId || sameIntTab) {
      if (!sameId) replacedTaskIds.push(id);
      continue;
    }
    nextTasks[id] = existing;
  }

  if (Object.keys(nextTasks).length + 1 > maxTasks) {
    return { ok: false, errorCode: 'MAX_PARALLEL_TASKS' };
  }

  nextTasks[entry.id] = entry;
  return {
    ok: true,
    tasks: nextTasks,
    activeTaskId: entry.id,
    replacedTaskIds,
  };
}

export function removeTaskFromMap(tasks, taskId, activeTaskId = null) {
  const nextTasks = {};
  if (isPlainObject(tasks)) {
    for (const [key, val] of Object.entries(tasks)) {
      if (!isSafeKey(key)) continue;
      if (isPlainObject(val)) nextTasks[key] = val;
    }
  }

  const removed = Boolean(isSafeKey(taskId) && Object.hasOwn(nextTasks, taskId));
  if (removed) {
    delete nextTasks[taskId];
  }

  const nextActiveId = isSafeKey(activeTaskId) && Object.hasOwn(nextTasks, activeTaskId)
    ? activeTaskId
    : pickFallbackActiveId(nextTasks);

  return {
    tasks: nextTasks,
    activeTaskId: nextActiveId,
    removed,
  };
}

// Strict run-bearing lookup: NO tabId fallback (fail-closed).
export function findTaskIdForRun(tasks, runId, pendingRunIds = null) {
  if (!isPlainObject(tasks) || typeof runId !== 'string' || !runId) return null;

  for (const [id, task] of Object.entries(tasks)) {
    if (!isSafeKey(id) || !isPlainObject(task)) continue;
    if (task.runId === runId) return id;
  }

  if (pendingRunIds instanceof Map) {
    const mapped = pendingRunIds.get(runId);
    if (isSafeKey(mapped) && Object.hasOwn(tasks, mapped) && isPlainObject(tasks[mapped])) {
      return mapped;
    }
  } else if (isPlainObject(pendingRunIds) && Object.hasOwn(pendingRunIds, runId)) {
    const mapped = pendingRunIds[runId];
    if (isSafeKey(mapped) && Object.hasOwn(tasks, mapped) && isPlainObject(tasks[mapped])) {
      return mapped;
    }
  }

  return null;
}

// Runless observer lookup: requires an integer tabId (never matches null orphans).
export function findTaskIdForTab(tasks, tabId) {
  if (!isPlainObject(tasks) || !Number.isInteger(tabId)) return null;

  let pausedMatch = null;
  for (const [id, task] of Object.entries(tasks)) {
    if (!isSafeKey(id) || !isPlainObject(task)) continue;
    if (Number.isInteger(task.tabId) && task.tabId === tabId) {
      if (task.enabled === true) return id;
      if (pausedMatch === null) pausedMatch = id;
    }
  }
  return pausedMatch;
}

export function selectDueTaskIds(tasks, now = Date.now()) {
  if (!isPlainObject(tasks) || !Number.isFinite(now)) return [];
  const due = [];
  for (const [id, task] of Object.entries(tasks)) {
    if (!isSafeKey(id) || !isPlainObject(task)) continue;
    if (task.enabled === true && task.phase === 'idle' && Number.isFinite(task.nextAt) && task.nextAt <= now) {
      due.push({ id, nextAt: task.nextAt });
    }
  }
  due.sort((a, b) => a.nextAt - b.nextAt || a.id.localeCompare(b.id));
  return due.map(item => item.id);
}

function readOriginTimestamp(mapOrObj, origin) {
  if (!mapOrObj) return null;
  const val = mapOrObj instanceof Map
    ? mapOrObj.get(origin)
    : (isPlainObject(mapOrObj) && Object.hasOwn(mapOrObj, origin) ? mapOrObj[origin] : null);
  return Number.isFinite(val) ? val : null;
}

export function pickNextDispatchBatch(
  tasks,
  dueIds,
  inFlightIds,
  lastOriginDispatchAt,
  now = Date.now(),
  maxConcurrent = MAX_CONCURRENT_DISPATCH,
  originStaggerMs = ORIGIN_STAGGER_MS
) {
  if (!isPlainObject(tasks) || !Array.isArray(dueIds) || !dueIds.length) {
    return { readyIds: [], nextStaggerWaitMs: null };
  }

  const inFlightSet = inFlightIds instanceof Set
    ? inFlightIds
    : new Set(Array.isArray(inFlightIds) ? inFlightIds : []);
  const slots = Math.max(0, (Number.isSafeInteger(maxConcurrent) ? maxConcurrent : MAX_CONCURRENT_DISPATCH) - inFlightSet.size);
  if (slots === 0) {
    return { readyIds: [], nextStaggerWaitMs: null };
  }

  const stagger = Number.isFinite(originStaggerMs) && originStaggerMs >= 0 ? originStaggerMs : ORIGIN_STAGGER_MS;
  const readyIds = [];
  const reservedOrigins = new Set();
  let nextStaggerWaitMs = null;

  for (const id of dueIds) {
    if (!isSafeKey(id) || inFlightSet.has(id) || !Object.hasOwn(tasks, id)) continue;
    const task = tasks[id];
    if (!isPlainObject(task)) continue;
    const origin = originFromUrlPure(task.url);

    let waitMs = 0;
    if (stagger > 0) {
      if (reservedOrigins.has(origin)) {
        waitMs = stagger;
      } else {
        const lastAt = readOriginTimestamp(lastOriginDispatchAt, origin);
        if (lastAt !== null && now - lastAt < stagger) {
          waitMs = Math.max(1, stagger - (now - lastAt));
        }
      }
    }

    if (waitMs === 0 && readyIds.length < slots) {
      readyIds.push(id);
      reservedOrigins.add(origin);
    } else if (waitMs > 0 && readyIds.length < slots) {
      nextStaggerWaitMs = nextStaggerWaitMs === null ? waitMs : Math.min(nextStaggerWaitMs, waitMs);
    }
  }

  return { readyIds, nextStaggerWaitMs };
}

export function computeEarliestNextAt(tasks) {
  if (!isPlainObject(tasks)) return null;
  let earliest = null;
  for (const [id, task] of Object.entries(tasks)) {
    if (!isSafeKey(id) || !isPlainObject(task)) continue;
    if (task.enabled === true && task.phase === 'idle' && Number.isFinite(task.nextAt)) {
      earliest = earliest === null ? task.nextAt : Math.min(earliest, task.nextAt);
    }
  }
  return earliest;
}

export function shouldKeepAwake(tasks) {
  if (!isPlainObject(tasks)) return false;
  for (const [id, task] of Object.entries(tasks)) {
    if (!isSafeKey(id) || !isPlainObject(task)) continue;
    if (task.enabled === true && task.keepAwake === true) return true;
  }
  return false;
}

export function computeAggregateBadge(tasks) {
  let totalCount = 0;
  let enabledCount = 0;
  let attentionCount = 0;
  let sendingCount = 0;

  if (isPlainObject(tasks)) {
    for (const [id, task] of Object.entries(tasks)) {
      if (!isSafeKey(id) || !isPlainObject(task)) continue;
      totalCount += 1;
      if (task.enabled === true) {
        enabledCount += 1;
        if (task.needsAttention === true) attentionCount += 1;
        if (task.phase === 'sending') sendingCount += 1;
      }
    }
  }

  if (totalCount === 0) {
    return { text: '', color: '#64748B', enabledCount, totalCount, attentionCount, sendingCount };
  }
  if (attentionCount > 0) {
    return { text: '!', color: '#B45F2A', enabledCount, totalCount, attentionCount, sendingCount };
  }
  if (enabledCount > 1) {
    return { text: String(enabledCount), color: '#156C52', enabledCount, totalCount, attentionCount, sendingCount };
  }
  if (enabledCount === 1) {
    return { text: sendingCount > 0 ? '…' : 'ON', color: '#156C52', enabledCount, totalCount, attentionCount, sendingCount };
  }
  return { text: 'Ⅱ', color: '#64748B', enabledCount, totalCount, attentionCount, sendingCount };
}

export function sanitizeTaskSummary(task, now = Date.now()) {
  if (!isPlainObject(task) || !isSafeKey(task.id)) return null;
  const enabled = task.enabled === true;
  const nextAt = Number.isFinite(task.nextAt) ? task.nextAt : null;
  const remainingMs = enabled && nextAt !== null ? Math.max(0, nextAt - now) : null;
  return {
    id: task.id,
    tabId: Number.isInteger(task.tabId) ? task.tabId : null,
    url: typeof task.url === 'string' ? task.url : '',
    title: typeof task.title === 'string' ? task.title : '',
    siteKind: siteKindFromUrlPure(task.url),
    enabled,
    phase: typeof task.phase === 'string' ? task.phase : 'idle',
    needsAttention: task.needsAttention === true,
    nextAt,
    remainingMs,
    sentCount: Number.isSafeInteger(task.sentCount) && task.sentCount >= 0 ? task.sentCount : 0,
    manualSentCount: Number.isSafeInteger(task.manualSentCount) && task.manualSentCount >= 0 ? task.manualSentCount : 0,
    unknownCount: Number.isSafeInteger(task.unknownCount) && task.unknownCount >= 0 ? task.unknownCount : 0,
    intervalMinutes: Number.isFinite(task.intervalMinutes) ? task.intervalMinutes : 0,
    mode: typeof task.mode === 'string' ? task.mode : 'repeat',
    statusText: typeof task.statusText === 'string' ? task.statusText : '',
    lastDiagnosticCode: typeof task.lastDiagnosticCode === 'string' ? task.lastDiagnosticCode : null,
    agentStatus: isPlainObject(task.agentStatus) ? { ...task.agentStatus } : null,
    fullAutoApproval: task.fullAutoApproval === true,
    autoAllow: task.autoAllow === true,
    createdAt: Number.isFinite(task.createdAt) ? task.createdAt : null,
  };
}

export function sortTaskSummaries(summaries) {
  if (!Array.isArray(summaries)) return [];
  return [...summaries].filter(isPlainObject).sort((a, b) => {
    const aEnabled = a.enabled === true ? 1 : 0;
    const bEnabled = b.enabled === true ? 1 : 0;
    if (aEnabled !== bEnabled) return bEnabled - aEnabled;

    const aAttn = a.needsAttention === true ? 1 : 0;
    const bAttn = b.needsAttention === true ? 1 : 0;
    if (aAttn !== bAttn) return bAttn - aAttn;

    const aNext = Number.isFinite(a.nextAt) ? a.nextAt : Infinity;
    const bNext = Number.isFinite(b.nextAt) ? b.nextAt : Infinity;
    if (aNext !== bNext) return aNext - bNext;

    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}
