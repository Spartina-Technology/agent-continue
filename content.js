// Agent Continue Content Script
// Observes dialog exceptions, routine tool approvals, and takeover requests.

(() => {
  const runtimeId = typeof chrome !== 'undefined' && chrome.runtime?.id ? chrome.runtime.id : 'default';
  if (globalThis.__agentContinueContentRuntimeId === runtimeId) return;
  globalThis.__agentContinueContentRuntimeId = runtimeId;

  const runClassifyDialogContext = options => (globalThis.__agentContinueClassifyDialog ?? (() => ({ safe: true, kind: 'none', evidence: [], confidence: 1.0 })))(options);
  const safeSendMessage = async msg => {
    try {
      return (await chrome.runtime.sendMessage(msg)) ?? null;
    } catch {
      return null;
    }
  };
  const scheduleTimer = globalThis.setTimeout.bind(globalThis);
  const clearScheduledTimer = globalThis.clearTimeout.bind(globalThis);
  let tornDown = false;
  let idleTaskHandle = null;
  let idleTaskUsesTimer = false;
  const hasNativeIdleCallback = typeof globalThis.requestIdleCallback === 'function';
  const scheduleIdle = hasNativeIdleCallback
    ? (fn, opts) => { idleTaskUsesTimer = false; idleTaskHandle = globalThis.requestIdleCallback(fn, opts); }
    : fn => { idleTaskUsesTimer = true; idleTaskHandle = scheduleTimer(fn, 0); };
  const cancelPendingIdle = () => {
    if (idleTaskHandle === null) return;
    const handle = idleTaskHandle;
    const usesTimer = idleTaskUsesTimer;
    idleTaskHandle = null;
    idleTaskUsesTimer = false;
    try {
      if (usesTimer) {
        clearScheduledTimer(handle);
      } else if (typeof globalThis.cancelIdleCallback === 'function') {
        globalThis.cancelIdleCallback(handle);
      }
    } catch {}
  };

  const PERF_SAMPLE_INTERVAL_MS = 60000;
  const PERF_SCAN_BUFFER_CAP = 64;
  const nowPerfMs = () => {
    try {
      if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
        const val = performance.now();
        if (Number.isFinite(val)) return val;
      }
    } catch {}
    return Date.now();
  };
  const toNonNegativeInt = value => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.round(n));
  };

  let perfLongTasks = 0;
  let perfMaxLongTaskMs = 0;
  let perfScanCount = 0;
  const perfScanSamples = [];
  let perfScanWriteIndex = 0;
  let perfLastSampleAt = Date.now();
  let perfHeapPeakMb = 0;
  let perfMutRecTotal = 0;
  let perfMutIgnTotal = 0;
  let perfScanSkippedHidden = 0;
  let perfScanErrors = 0;
  let extListeners = 0;
  let longTaskObserver = null;
  let mutationObserver = null;

  function recordPerfScanDuration(durationMs) {
    const safeMs = toNonNegativeInt(durationMs);
    perfScanCount = Math.min(Number.MAX_SAFE_INTEGER, perfScanCount + 1);
    if (perfScanSamples.length < PERF_SCAN_BUFFER_CAP) {
      perfScanSamples.push(safeMs);
    } else {
      perfScanSamples[perfScanWriteIndex] = safeMs;
      perfScanWriteIndex = (perfScanWriteIndex + 1) % PERF_SCAN_BUFFER_CAP;
    }
  }

  function computePerfScanStats() {
    let scanMsMax = 0;
    let scanMsP95 = 0;
    if (perfScanSamples.length > 0) {
      const sorted = perfScanSamples.slice().sort((a, b) => a - b);
      scanMsMax = sorted[sorted.length - 1];
      const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
      scanMsP95 = sorted[p95Idx];
    }
    return { scanMsMax, scanMsP95 };
  }

  const toRoundedMbOrNull = bytes => {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.max(0, Math.round(n / 1048576));
  };

  const safeDomCount = fn => {
    try {
      const v = fn();
      if (v == null) return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return null;
      return Math.min(Number.MAX_SAFE_INTEGER, Math.round(n));
    } catch {
      return null;
    }
  };

  const countByTag = tag => safeDomCount(() => {
    if (typeof document === 'undefined') return null;
    if (typeof document.getElementsByTagName === 'function') return document.getElementsByTagName(tag).length;
    if (typeof document.querySelectorAll === 'function') return document.querySelectorAll(tag).length;
    return null;
  });

  const getViewportBucket = () => {
    try {
      if (typeof window === 'undefined') return null;
      const w = Number(window.innerWidth);
      if (!Number.isFinite(w) || w <= 0) return null;
      if (w < 640) return 'xs';
      if (w < 960) return 'sm';
      if (w < 1280) return 'md';
      if (w < 1680) return 'lg';
      return 'xl';
    } catch {
      return null;
    }
  };

  const getDprBucket = () => {
    try {
      if (typeof window === 'undefined') return null;
      const dpr = Number(window.devicePixelRatio);
      if (!Number.isFinite(dpr) || dpr <= 0) return null;
      if (dpr < 1.25) return 1;
      if (dpr < 1.75) return 1.5;
      if (dpr < 2.5) return 2;
      return 3;
    } catch {
      return null;
    }
  };

  function buildPerfSample() {
    const { scanMsMax, scanMsP95 } = computePerfScanStats();
    let heapFields = {};
    try {
      if (typeof performance !== 'undefined' && performance.memory && Number.isFinite(performance.memory.usedJSHeapSize)) {
        const heapUsedMb = Math.max(0, Math.round(performance.memory.usedJSHeapSize / 1048576));
        perfHeapPeakMb = Math.max(perfHeapPeakMb, heapUsedMb);
        heapFields = { heapUsedMb, heapPeakMb: perfHeapPeakMb };
      }
    } catch {}
    return {
      type: 'PAGE_PERF_SAMPLE',
      longTasks: toNonNegativeInt(perfLongTasks),
      maxLongTaskMs: toNonNegativeInt(perfMaxLongTaskMs),
      scanCount: toNonNegativeInt(perfScanCount),
      scanMsMax: toNonNegativeInt(scanMsMax),
      scanMsP95: toNonNegativeInt(scanMsP95),
      ...heapFields,
    };
  }

  const busyExtraSelector = '.typing-indicator, [data-is-streaming="true"], [aria-busy="true"], button[aria-label*="Cancel" i], button[aria-label*="取消" i]';
  let heavyBackgroundPage = false;
  let hostPressureUntil = 0;
  let lastDetailSampleAt = null;
  let lastNodeCountAt = null;
  const recentCount = (at, now) => at !== null && now >= at && now - at < 600_000;
  function buildPerfPingSample(metricsOnly = false) {
    const { scanMsMax, scanMsP95 } = computePerfScanStats();
    let heapUsedMb = null;
    let heapTotalMb = null;
    let heapLimitMb = null;
    try {
      if (typeof performance !== 'undefined' && performance.memory) {
        heapUsedMb = toRoundedMbOrNull(performance.memory.usedJSHeapSize);
        heapTotalMb = toRoundedMbOrNull(performance.memory.totalJSHeapSize);
        heapLimitMb = toRoundedMbOrNull(performance.memory.jsHeapSizeLimit);
        if (heapUsedMb !== null) perfHeapPeakMb = Math.max(perfHeapPeakMb, heapUsedMb);
      }
    } catch {
      heapUsedMb = null;
      heapTotalMb = null;
      heapLimitMb = null;
    }
    const rawVis = typeof document !== 'undefined' ? document.visibilityState : null;
    const visibilityState = (rawVis === 'visible' || rawVis === 'hidden' || rawVis === 'prerender') ? rawVis : null;
    let composerHasDraft = true;
    let assistantBusy = true;
    let modalOpen = true;
    try {
      if (!metricsOnly && typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        const styleCache = new WeakMap();
        const { mainEditor: editor, overlayRoots } = getOverlayContext(styleCache);
        try {
          if (editor) {
            const raw = ('value' in editor && typeof editor.value === 'string')
              ? editor.value
              : (editor.innerText ?? editor.textContent ?? '');
            composerHasDraft = String(raw).trim().length > 0;
          }
        } catch {
          composerHasDraft = true;
        }
        try {
          assistantBusy = isStopControlVisible(overlayRoots, styleCache)
            || hasAnyVisibleControl(busyExtraSelector, overlayRoots, styleCache);
        } catch {
          assistantBusy = true;
        }
        try {
          modalOpen = getVisibleDialogs(overlayRoots, styleCache).length > 0;
        } catch {
          modalOpen = true;
        }
      }
    } catch {
      composerHasDraft = true;
      assistantBusy = true;
      modalOpen = true;
    }
    const now = Date.now();
    const hiddenMetrics = metricsOnly && visibilityState === 'hidden';
    const underPressure = hiddenMetrics && hostPressureUntil > now;
    // A live HTMLCollection.length may traverse the document again after a mutation.
    // Preserve heap sampling, but never report a stale count as a fresh measurement.
    const omitNodeCount = underPressure && recentCount(lastNodeCountAt, now);
    const domNodes = omitNodeCount ? null : countByTag('*');
    if (!omitNodeCount) {
      lastNodeCountAt = now;
      heavyBackgroundPage = domNodes >= 50_000 || heapUsedMb >= 1024;
    }
    // Only count secondary DOM details occasionally on large, hidden pages.
    // No editor, dialog or node references survive a ping.
    const sparse = underPressure || (hiddenMetrics && heavyBackgroundPage && recentCount(lastDetailSampleAt, now));
    if (!sparse) lastDetailSampleAt = now;
    return {
      heapUsedMb,
      heapTotalMb,
      heapLimitMb,
      heapPeakMb: perfHeapPeakMb > 0 ? Math.round(perfHeapPeakMb) : null,
      domNodes,
      turns: sparse ? null : safeDomCount(() => typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
        ? document.querySelectorAll(getTurnBoundarySelector()).length
        : null),
      iframes: sparse ? null : countByTag('iframe'),
      svgs: sparse ? null : countByTag('svg'),
      canvases: sparse ? null : countByTag('canvas'),
      styleSheets: omitNodeCount ? null : safeDomCount(() => typeof document !== 'undefined' && document.styleSheets ? document.styleSheets.length : null),
      longTasks: toNonNegativeInt(perfLongTasks),
      maxLongTaskMs: toNonNegativeInt(perfMaxLongTaskMs),
      scanCount: toNonNegativeInt(perfScanCount),
      scanMsMax: toNonNegativeInt(scanMsMax),
      scanMsP95: toNonNegativeInt(scanMsP95),
      scanSkippedHidden: toNonNegativeInt(perfScanSkippedHidden),
      scanErrors: toNonNegativeInt(perfScanErrors),
      mutRecTotal: toNonNegativeInt(perfMutRecTotal),
      mutIgnTotal: toNonNegativeInt(perfMutIgnTotal),
      visibilityState,
      keepWarmHeld: Boolean(keepWarmRelease),
      extListeners: toNonNegativeInt(extListeners),
      viewportBucket: getViewportBucket(),
      dprBucket: getDprBucket(),
      composerHasDraft: metricsOnly ? null : composerHasDraft,
      assistantBusy: metricsOnly ? null : assistantBusy,
      modalOpen: metricsOnly ? null : modalOpen,
    };
  }

  function maybeEmitPerfSample(nowMs = Date.now()) {
    if (tornDown) return;
    if (typeof chrome === 'undefined' || !chrome.runtime?.id || typeof chrome.runtime.sendMessage !== 'function') return;
    if (perfScanCount === 0 && perfLongTasks === 0) return;
    if (nowMs - perfLastSampleAt < PERF_SAMPLE_INTERVAL_MS) return;
    perfLastSampleAt = nowMs;
    const sample = buildPerfSample();
    try {
      const maybePromise = chrome.runtime.sendMessage(sample);
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {});
      }
    } catch {}
  }

  try {
    if (
      typeof PerformanceObserver === 'function'
      && Array.isArray(PerformanceObserver.supportedEntryTypes)
      && PerformanceObserver.supportedEntryTypes.includes('longtask')
    ) {
      longTaskObserver = new PerformanceObserver(list => {
        if (tornDown) return;
        const entries = list?.getEntries?.();
        if (!Array.isArray(entries)) return;
        for (let i = 0; i < entries.length; i++) {
          const duration = Number(entries[i]?.duration);
          const safeDuration = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
          perfLongTasks = Math.min(Number.MAX_SAFE_INTEGER, perfLongTasks + 1);
          if (safeDuration > perfMaxLongTaskMs) {
            perfMaxLongTaskMs = Math.min(Number.MAX_SAFE_INTEGER, safeDuration);
          }
        }
      });
      longTaskObserver.observe({ entryTypes: ['longtask'] });
    }
  } catch {
    try { longTaskObserver?.disconnect?.(); } catch {}
    longTaskObserver = null;
  }

  let lastScrollAt = 0;
  let scrollListenersAttached = false;
  const markScrollActive = () => { lastScrollAt = Date.now(); };
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('scroll', markScrollActive, { passive: true, capture: true });
      extListeners++;
      window.addEventListener('wheel', markScrollActive, { passive: true, capture: true });
      extListeners++;
      scrollListenersAttached = true;
    }
  } catch {}

  const authOrLoginCardPattern = /\b(?:sign[\s-]?in|log[\s-]?in|login|oauth|re-?authorize|account[\s-]?linking|requires?\s+account[\s-]?linking|authorize\s+(?:this\s+)?(?:app|account|connector|integration|workspace|repo|repository|github|google|microsoft|apple|vercel|gitlab|stripe|okta|slack|notion|linear|jira|figma|dropbox|with)|continue\s+with\s+\S+|connect\s+(?:account|your|to|with)|link\s+(?:your\s+)?(?:account|accounts|repo|repository)|allow\s+connection|api[\s-]?key|access[\s-]?token|password|2fa|two-factor)\b|登录|授权登录|同意登录|去授权|重新授权|授权给\s*\S+|授予权限|连接账号|关联账号|绑定账号|允许连接|连接仓库|密码/i;
  const routineNonAuthAuthorizePattern = /^(?:(?:yes,?\s+)?authorize\s+(?:(?:and|&|to)\s+)?(?:merge|deploy|publish|release|push|commit|run|fix|apply|pr\b)|(?:授权|确认授权|同意授权|再授权)(?:我)?(?:合并|发布|上线|部署|执行|继续|提交|推送|处理|运行|修改|更新|修复|并(?:合并|发布|上线|部署|执行|继续|提交|推送|修复)))/i;
  const oauthKeywordPattern = /\b(?:oauth|sign[\s-]?in|log[\s-]?in|login|account|sso|app|connector|integration|workspace|repo|repository|api[\s-]?key|access[\s-]?token|oauth[\s-]?token|pat|github|google|microsoft|apple|vercel|gitlab|stripe|okta|slack|notion|linear|jira|figma|dropbox|box|drive|gmail|calendar)\b|账号|账户|登录|绑定|关联|应用|工作区|仓库|密钥|令牌|凭证/i;
  const toolPromptPattern = /\b(?:always\s+allow|allow\s+once|allow\s+this\s+(?:time|action)|allow\s+(?:this\s+(?:tool|action)\s+)?(?:for|in)\s+(?:this\s+)?(?:conversation|chat|session|thread)|allow\s+for\s+(?:this|all)\s+(?:site|domain)s?|(?:allow|let)\s+(?:chatgpt|(?:your\s+)?dot|gemini|claude)\s+(?:to|use)|allow\s+(?:upload|download)|allow\s+future\s+calls|wants\s+to\s+(?:use|call|run|access|read|write|execute|connect)|permission\s+to\s+(?:use|run|access|connect|read|write|execute)|confirm\s+(?:this\s+)?(?:tool|command|action))\b|\b(?:allow|let|confirm|approve|permit|grant)\b[^.?!\n]{0,140}\busing\s+(?:[\w\s.-]{0,60}[\s._-])?mcp\b|始终允许|总是允许|允许一次|本次允许|仅允许一次|(?:允许|让)\s*(?:chatgpt|(?:你的\s*)?dot|gemini|claude)|允许(?:使用|访问|调用|运行|执行|上传|下载|此工具|此网站)|允许未来调用(?:此|该)?工具|本(?:会话|对话)允许|此(?:对话|会话|聊天)允许/i;
  const decisionPromptPattern = /是否(?:授权|允许|同意|确认|继续|合并|发布|上线|部署|执行|推进|提交|推送|处理)|请(?:你|您)?(?:授权|确认|决定|选择)|需要(?:你|您)?(?:授权|确认|决定|选择)|要我.{0,40}吗[？?]?|\b(?:should\s+i|would\s+you\s+like\s+me\s+to|do\s+you\s+(?:authorize|approve|want\s+me\s+to)|may\s+i|shall\s+i|ready\s+to\s+(?:merge|deploy|publish|release|proceed))\b/i;
  const bindingConsentPattern = /\b(?:legally binding|(?:electronic|digital) signature|signature required|(?:sign|e-sign) (?:this|the) (?:agreement|document|contract)|(?:accept|agree\s+to|agree\s+and|consent\s+to|review\s+and\s+accept)\b.{0,40}\b(?:terms\s*(?:of\s+service|(?:and|&)\s*conditions|of\s+use)|licen[cs]e\s+agreement|privacy\s+policy|eula))\b|电子签名|必须签署|具有法律约束力|签署(?:此|该)?(?:合同|协议|文件)|(?:同意|接受|签署)(?:.{0,12})(?:服务条款|许可协议|隐私政策|用户协议|使用条款)/i;
  const chromeButtonPattern = /^(?:copy(?:\s+code)?|good(?:\s+response)?|bad(?:\s+response)?|thumbs?\s+(?:up|down)|share|retry|try\s+again|regenerate(?:\s+response)?|edit(?:\s+message)?|read\s+aloud|speak|more(?:\s+actions)?|branch(?:\s+in\s+new\s+chat)?|switch\s+model|(?:show|hide)\s+thinking|sources?|citations?|reply|replies|view\s+repl(?:y|ies)|\d+\s+repl(?:y|ies)|\d+\s*条回复|stop|pause|resume|send|attach|upload|voice|continue\s+generating|继续生成|复制|赞|踩|分享|重试|重新生成|编辑|朗读|更多|引用|来源|回复|思考过程|停止|暂停|发送)$/i;
  const utilityChipPattern = /^(?:(?:export(?:\s+as)?|download(?:\s+as)?|save(?:\s+as)?|copy(?:\s+as)?|share|print|view|preview|open\s+(?:in|file))\b|导出(?:为)?|下载(?:为)?|另存为|复制(?:为)?|分享|打印|查看|预览)/i;
  const buttonDestructiveOrPaymentPattern = /\b(?:disconnect|unlink|revoke|delete\s+(?:this\s+|your\s+|the\s+|all\s+)?(?:account|workspace|org|organization|project|repo|repository|database|db|table|production|data|files|branch|deployment|secret|token|key|cluster|bucket|volume)|permanently\s+delete|remove\s+(?:this\s+|your\s+)?(?:account|workspace|database|production|secret|token)|destroy(?:\s+(?:database|production|all))?|force[\s-]?push|confirm\s+(?:deletion|removal)|drop\s+(?:table|database)|sign\s*out|log\s*out|unsubscribe|pay(?:\s+now|\s+with\s+card|\s+invoice|\s+[$€£¥₹]?\d|\s+for\b|\s+online)?|purchase|buy\s+now|checkout|place\s+order|submit\s+payment|confirm\s+payment|authorize\s+(?:payment|transfer|purchase|charge)|wire\s+transfer|billing\s+charge)\b|断开连接|解除绑定|撤销(?:所有|全部)?授权|退出登录|注销账号|删除(?:您的|此|该|当前|所有|全部|生产)?(?:账号|账户|仓库|分支|项目|部署|密钥|数据库|全部数据|数据|缓存)|确认删除|永久删除|清空(?:数据|数据库|缓存)?|销毁|立即支付|确认付款|提交付款|确认购买|确认转账|立即购买|立即下单|转账|扣款/i;
  const highRiskActionOptionPattern = /\b(?:merge(?:\s+(?:and|&|pr\b|branch\b|to\b|into\b)|$)|deploy(?:\s+(?:and|&|to\b|now\b)|$)|push(?:\s+(?:and|&|to\b)|$)|publish(?:\s+(?:and|&|to\b|release\b)|$)|delete(?:\s+(?:and|&|this\b|all\b)|$)|ship\s+(?:and|&)\b)\b|(?:合并|部署|推送|发布|删除)\s*(?:并|&|\+|以及)|(?:^(?:授权|批准|准许|允许|确认|继续|直接|立即|马上|开始)(?:\s*并)?|修复再)\s*(?:合并|发布|上线|部署|推送|删除)/i;
  const OUTER_GUARD_WORDS = /\b(?:copy(?:\s+(?:code|response))?|good\s+response|bad\s+response|thumbs?\s+(?:up|down)|regenerate(?:\s+response)?|try\s+again|modify\s+response|double[- ]check\s+response|export\s+to\s+(?:docs|sheets)|draft\s+in\s+gmail|listen|read\s+aloud|share(?:\s+chat)?|more\s+options|show\s+drafts|hide\s+drafts)\b|好回复|坏回复|赞|踩|复制(?:代码|回答)?|分享|重新生成|重试|修改回复|核对回答|导出到|朗读|更多选项/i;
  const FORBIDDEN_HIDE_TAGS = new Set(['HTML', 'BODY', 'MAIN', 'HEADER', 'NAV', 'ASIDE', 'FOOTER', 'FORM', 'TEXTAREA', 'RICH-TEXTAREA', 'MODEL-RESPONSE', 'USER-QUERY', 'ARTICLE', 'PRE', 'CODE']);
  const GEMINI_CARD_ONLY_SELECTOR = 'remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], section.gem-banner-container, .gem-banner-container, gem-banner, [data-preview-consent-card]';
  const GEMINI_BANNER_SLOT_SELECTOR = '[data-test-id="gem-banner-title-slot"], [data-test-id="gem-banner-description-slot"]';
  const GEMINI_CONSENT_CARD_SELECTOR = `${GEMINI_CARD_ONLY_SELECTOR}, action-card, [data-testid="tool-use-approval"], [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]`;
  const containerDestructiveOrPaymentPattern = /\b(?:permanently\s+delete\s+(?:your|this|the)\s+(?:account|workspace|database|repository|project|data|branch|deployment|secret)|delete\s+(?:your|this|the)\s+(?:account|repository|repo|branch|database)|drop\s+(?:database|production\s+table)|force[\s-]?push|pay\s+now\b|place\s+(?:your\s+)?order\b|charge\s+[$€£¥₹]\d|subscribe\s+(?:for|at)\s+[$€£¥₹]\d|confirm\s+(?:your\s+)?(?:payment|purchase|transfer|order|deletion)\b|total\s+(?:due|amount|charge)\s*[:=]\s*[$€£¥₹]|complete\s+(?:your\s+)?purchase|wire\s+transfer\s+of\s+[$€£¥₹])\b|永久删除(?:您的|此|该)?(?:账号|账户|数据库|仓库|分支|全部数据)|删除(?:您的|此|该)?(?:账号|账户|仓库|分支|部署|项目|数据库|全部数据)|确认删除|确认(?:本次)?(?:支付|付款|购买|转账|下单)|应付金额|立即支付/i;
  const recommendationSuffixPattern = /(?:\s*[（(\[【]\s*(?:推荐|强烈推荐|建议|首选|recommended|preferred|default)\s*[）)\]】]|\s+recommended)\s*$/i;
  const denyOptionRegex = /^(?:deny|decline|reject|don't\s+allow|do\s+not\s+allow|never\s+allow|cancel|dismiss|skip|not\s+now|no|nope|no,?\s+thanks|disagree|block|abort|hold(?:\s+(?:off|for\s+now|release|deployment|merge))?|defer|wait|later|stop|keep\s+(?:as\s+is|current|existing|pr\s+open|draft|locked|without|unchanged)|leave\s+(?:it|as\s+is|unchanged)|stay\s+on|do\s+nothing)\b|^(?:yes|是(?:的)?|好(?:的)?|可以)[，,\s]+(?:skip|abort|reject|decline|deny|defer|wait|stop|cancel|not\s+now|don'?t|do\s+not|hold|keep\s+(?:current|as\s+is|unchanged)|暂不|先不|不要|不(?:发布|合并|上线|部署|执行)|保留(?:现状|当前|原有)|维持(?:现状|原状)|取消|跳过|放弃|暂停)\b|(?:,\s*(?:not\s+now|don'?t\s+(?:deploy|publish|merge|push|run|proceed|release|apply)|do\s+not\s+(?:deploy|publish|merge|push|run|proceed|release|apply)|skip\b|abort\b|reject\b|decline\b|deny\b|defer\b|wait\b|stop\b|keep\s+(?:pr|as\s+is|current|unchanged)|hold\s+(?:off|release|for\s+now)|cancel\b)|\bwithout\s+(?:deploying|publishing|merging|releasing|pushing)\b)|^(?:拒绝|不允许|取消|驳回|跳过|暂不|先不|不要|暂缓|别|勿|先别|稍后|不用|否(?:$|[\s，,、])|不同意|阻止|忽略|放弃|维持(?:原状|现状)|保持(?:原状|现状|不变)|先保留|仅保留|只保留|保留(?:当前|现有|旧|原有|课程|已验证|现状)|不(?:发布|合并|上线|部署|提交|推送|执行|授权|允许|继续|操作|修改|更新|升级)|暂停|停止)|[，,、;；]\s*(?:暂不|先不|不要|暂缓|不(?:发布|合并|上线|部署|提交|推送|执行|授权|继续|更新|升级)|跳过|取消|稍后|维持(?:现状|原状)|保持不变|保留(?:现状|当前|原有)|放弃|暂停)|(?:并|后)(?:取消|放弃|跳过|停止|中止)$/i;
  const negGuardInsideAffirmativePattern = /\b(?:skip|abort|reject|decline|deny|defer|wait|stop|cancel|not\s+now|don'?t\s+(?:deploy|publish|merge|push|run|proceed)|do\s+not\s+(?:deploy|publish|merge|push|run|proceed)|keep\s+(?:current|existing|as\s+is|unchanged|draft)|unchanged)\b|不要|先别|暂不|先不|不(?:发布|合并|上线|部署|提交|推送|执行|授权|继续|操作|修改)|保留(?:现状|当前|原有|课程|已验证)|维持(?:现状|原状)|放弃|取消|跳过|稍后/i;
  const allowOptionRegex = /^(?:(?:yes,?\s+)?always\s+(?:allow|approve|permit|accept|continue)(?:\s+\S.*)?|allow\s+(?:once|this\s+(?:time|action)|always|all(?:\s+tools)?|tool|action|access)|allow\s+for\s+(?:this|all)\s+(?:site|domain)s?|always\s+allow\s+for\s+this\s+site|always\s+allow\s+this\s+tool|allow\s+(?:this\s+(?:tool|action)\s+)?(?:for|in)\s+(?:this\s+)?(?:conversation|chat|session|thread)|just\s+once|only\s+this\s+time|permit\s+once|approve\s+once|yes,?\s+(?:allow(?:\s+once)?|approve|confirm|continue)|(?:yes,?\s+)?(?:allow|approve|authorize)\s+(?:(?:and|&|to)\s+)?[a-z0-9_#-]\S.*|confirm\s+(?:and|&)\s+(?:allow|continue|run|execute)|agree\s+(?:and|&)\s+continue|accept\s+(?:and|&)\s+continue|grant\s+(?:access|permission)|allow|approve(?:\s+tool)?|confirm|accept|agree|i\s+agree|continue|proceed|yes|enable|turn\s+on|run(?:\s+(?:tool|command|action))?|execute|始终允许.*|总是允许.*|一直允许.*|允许此网站|始终允许此网站|始终允许此工具|永久允许|允许一次|本次允许|仅允许一次|仅此一次|这次允许|允许(?:访问|工具|此工具)?|批准|确认(?:允许|并允许|并继续|授权|运行|执行)?|同意(?:并继续|授权)?|授权(?:并继续|(?:合并|发布|上线|部署|执行|继续|提交|推送|处理|运行|修改|更新|修复|访问|工具|此工具)\S*)?|接受|我同意|继续|是|是的|确定|启用|开启|运行(?:工具|命令)?|执行|(?:批准|准许)(?:合并|发布|上线|部署|执行|继续|提交|推送|处理|运行|修改|更新|修复|访问|工具|此工具|并)\S*|(?:同意|确认|允许)(?:并(?:合并|发布|上线|部署|执行|继续|提交|推送|处理|运行|修改|更新|修复|授权|允许)|(?:合并|发布|上线|部署|执行|提交|推送|授权)\S*)|本(?:会话|对话)允许.*|此(?:对话|会话|聊天)允许.*)$/i;
  const affirmativeChoiceRegex = /^(?:继续(?:并|执行|推进|处理|合并|发布|上线|部署|完成)|直接(?:执行|合并|发布|上线|部署|提交|推送|修复|继续|应用)|立即(?:执行|合并|发布|上线|部署|提交|推送|修复|应用)|马上(?:执行|发布|上线)|开始(?:执行|部署|发布|修复|验证)|合并并|发布并|修复并|先修复.*再|应用并|提交并|推送并|部署并|运行并|执行并|确认(?:并|更改|修改|执行|发布|上线|合并|提交)|是(?:的)?[，,、\s]|好(?:的)?[，,、\s]|可以[，,、\s]|yes,\s+|go\s+ahead\b|proceed\b|continue\s+(?:and|with)\b|merge\s+(?:and|pr)\b|deploy\s+and\b|publish\s+and\b|fix\s+and\b|first\s+fix\b|apply\s+and\b|ship\s+and\b|run\s+and\b|confirm\s+(?:and|changes|merge|deploy|publish)\b)/i;
  const closedSignInCardPattern = /\bsign[\s-]?in\s+request\s+(?:closed|completed|canceled|cancelled|dismissed|done)\b|登录请求\s*(?:已关闭|已完成|已取消|已结束)/i;
  const stripClosedSignInLines = value => String(value ?? '').split(/\r?\n/).filter(line => !closedSignInCardPattern.test(line)).join('\n');
  const takeoverRequestPattern = /把控制权交回|交回控制权|归还控制权|请.*完成(?:GitHub|OAuth|页面|登录|授权|两步验证|2FA|验证).*交回|请.*手动登录|请.*接管.*登录|完成授权并|请回复.*授权|接管浏览器|请求接管|需要(?:你|您)?接管|请(?:你|您)?(?:先|帮忙)?(?:接管|登录|授权)|请确认我(?:可以|是否|能否)|请确认(?:后|能否|是否可)|请确认.*(?:接受|继续|执行|提交|推送|安装|配置|运行|操作|处理|clone|PR)|需要(?:你|您)?确认(?:我)?(?:可以|是否|能否)|是否(?:允许|授权|同意|需要)我|(?:请|需要)(?:你|您)?授权(?:我)?(?:合并|发布|上线|部署|执行|继续|提交|推送|处理)?|请.{0,12}(?:提供|输入|完成).{0,12}(?:两步验证|2FA|验证码|口令)|需要(?:你|您)?.{0,12}(?:提供|输入|完成|确认).{0,12}(?:两步验证|2FA|验证码|口令)|登录请求(?!\s*(?:已关闭|已完成|已取消|已结束))|请先完成.{0,16}(?:登录|授权|验证|2FA)|需要(?:你|您)?手动完成.{0,16}(?:登录|授权|验证|2FA)|\b(?:give|hand)\s+(?:me\s+)?control\s+back\b|\bhand\s+back\s+control\b|\breturn\s+(?:browser\s+)?control\b|\btake\s+over\s+(?:the\s+)?browser\b|\btake\s+over\s+and\s+(?:sign\s+in|log\s+in|authenticate|verify)\b|\b(?:please\s+confirm|confirm)\s+(?:that\s+)?(?:I\s+can|I\s+may|I\s+should|whether\s+I|if\s+I|before\s+I|to\s+proceed)\b|\b(?:do\s+you\s+authorize\s+me|authorize\s+me\s+to)\b|\b(?:should|shall|may)\s+I\s+(?:proceed|continue|accept|push|open|create|submit|install|run|clone|merge)\b|\bawaiting\s+your\s+(?:confirmation|approval|go-ahead)\b|\b(?:please|could\s+you|need\s+you\s+to)\s+(?:[\w'-]+\s+){0,4}(?:take\s+over|sign\s+in|log\s+in|2fa|two-factor|verification\s+code|one-time\s+code)\b|\b(?:sign\s+in|log\s+in)\s+to\s+[a-z0-9.-]+\b|\bsign[\s-]?in\s+request\b(?!\s*(?:closed|completed|canceled|cancelled|dismissed|done))|\byour\s+dot\s+(?:needs|wants)\s+you\s+to\s+(?:sign\s+in|log\s+in|take\s+over|verify)\b|\bcomplete\s+(?:the\s+)?(?:sign[\s-]?in|log[\s-]?in|login|authentication|authorization|2fa|two-factor).*(?:control|continue|proceed)\b/i;
  const dotSignInModalPattern = /\bsign[\s-]?in\s+request\b(?!\s*(?:closed|completed|canceled|cancelled|dismissed|done))|\btake\s+over\s+(?:the\s+)?browser\b|登录请求(?!\s*(?:已关闭|已完成|已取消|已结束))|接管浏览器|请求接管/i;
  const signInCardTextPattern = /\b(?:sign\s*in|log\s*in)\s+to\s+[a-z0-9.-]+\b|\bsign[\s-]?in\s+request\b(?!\s*(?:closed|completed|canceled|cancelled|dismissed|done))|\b(?:accounts\.google\.com|login\.microsoftonline\.com|github\.com|appleid\.apple\.com)\b|登录请求(?!\s*(?:已关闭|已完成|已取消|已结束))|接管浏览器|请求接管/i;
  const signInButtonPattern = /^(?:sign\s*in|log\s*in|login|authorize|re-?authorize|connect\s+account|take\s+over|give\s+control\s+back|hand\s+(?:control\s+)?back|return\s+control|登录|去登录|授权登录|同意并登录|接管|交回控制权|归还控制权)$/i;
  const captchaPattern = /\b(?:captcha|recaptcha|hcaptcha|turnstile|altcha|verify\s+you\s+are\s+human)\b|人机验证|图形验证码/i;
  const overlaySelector = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
  const sidebarSelector = 'nav, aside, [role="navigation"], [data-testid*="sidebar"]';
  const stopControlSelector = 'button[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"], button[aria-label="Stop response"], button[aria-label="停止生成"], button[aria-label="停止输出"], button[aria-label="停止流式传输"], button[aria-label*="Stop" i], button[aria-label*="停止" i], button.stop-button';
  const nonSendButtonPattern = /(?:feedback|反馈|stop|停止|attach|附件|voice|mic|dictat|speech|语音|麦克风|shield|safety|double[- ]?check|verify[- ]?response|核对)/i;
  const isExcludedNonSendButton = btn => {
    if (!btn) return true;
    const aria = btn.getAttribute?.('aria-label') || '';
    const tid = btn.getAttribute?.('data-testid') || '';
    const testId = btn.getAttribute?.('data-test-id') || '';
    const title = btn.getAttribute?.('title') || '';
    const tooltip = btn.getAttribute?.('mattooltip') || '';
    return nonSendButtonPattern.test(aria) || nonSendButtonPattern.test(tid) || nonSendButtonPattern.test(testId) || nonSendButtonPattern.test(title) || nonSendButtonPattern.test(tooltip) || Boolean(btn.matches?.(stopControlSelector));
  };
  const composerSendSelector = 'button[data-testid="send-button"], button[data-testid="composer-submit-button"], button[data-testid="composer-send-button"], button[data-testid="fruitjuice-send-button"], button[data-testid*="send" i], button[data-testid*="submit" i], button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="发送提示"], button[aria-label="发送消息"], button[aria-label="Send"], button[aria-label="Submit"], button[aria-label="发送"], button[aria-label="提交"], button[aria-label*="Send" i], button[aria-label*="Submit" i], button[aria-label*="发送" i], button[aria-label*="提交" i], button[title*="Send" i], button[title*="Submit" i], button[title*="发送" i], button[title*="提交" i], button[type="submit"], button.send-button, button[data-test-id*="send" i], button[mattooltip*="Send" i], button[mattooltip*="发送" i]';
  const pauseControlSelector = 'button[aria-label*="Resume" i], button[aria-label*="Pause" i], button[aria-label*="继续" i], button[aria-label*="暂停" i], [data-testid*="resume" i], [data-testid*="pause" i], [data-testid*="paused" i]';
  const takeoverIdleSendSelector = 'button[data-testid="send-button"], button[data-testid="composer-submit-button"], button[data-testid="fruitjuice-send-button"], button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="Send"], button[aria-label="发送提示"], button[aria-label="发送消息"], button[aria-label="发送"], button[type="submit"]:not([aria-label*="feedback" i]):not([aria-label*="反馈"])';
  const isGeminiSite = () => typeof window !== 'undefined' && window.location?.hostname === 'gemini.google.com';
  const isClaudeSite = () => typeof window !== 'undefined' && window.location?.hostname === 'claude.ai';
  const isChatGptHostPage = () => typeof window !== 'undefined' && !isGeminiSite() && !isClaudeSite();
  const isDotPage = () => typeof window !== 'undefined'
    && !isGeminiSite() && !isClaudeSite()
    && typeof window.location?.pathname === 'string' && window.location.pathname.startsWith('/dots/');
  const getEditorSelector = () => {
    if (isDotPage()) return '[data-composer-input] [contenteditable="true"][role="textbox"][aria-label="Message"], [contenteditable="true"][role="textbox"][data-composer-markdown], [data-composer-input] [contenteditable="true"], [data-composer-markdown][contenteditable="true"]';
    if (isGeminiSite()) return 'rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"][role="textbox"], rich-textarea [contenteditable="true"], input-area-v2 [contenteditable="true"], .input-area [contenteditable="true"], div[contenteditable="true"][aria-label*="Gemini" i], div[contenteditable="true"][role="textbox"], textarea[aria-label*="Gemini" i], rich-textarea textarea, input-area-v2 textarea';
    if (isClaudeSite()) return 'div.ProseMirror[contenteditable="true"], [data-testid="chat-input"][contenteditable="true"], [contenteditable="true"][role="textbox"]';
    return '#prompt-textarea, form[data-chatgpt-composer] .ProseMirror[contenteditable="true"], .ProseMirror[contenteditable="true"]';
  };
  const getTurnBoundarySelector = () => {
    if (isGeminiSite()) return 'user-query, user-query-content, agent-user-query, [data-turn-role="user"], [data-message-author-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i], model-response, model-response-content, agent-model-response, agent-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-message-author-role="assistant"], [data-message-author-role="model"], [data-test-id*="model-response" i], [data-test-id*="agent-response" i]';
    if (isClaudeSite()) return '[data-testid="user-message"], [data-is-streaming], .font-claude-response, [data-testid="assistant-message"]';
    return 'article.message-row, [data-message-author-role], article[data-testid^="conversation-turn-"], article[data-turn]';
  };
  const wrapWeakNode = node => (node && typeof WeakRef === 'function' && typeof node === 'object' ? new WeakRef(node) : node);
  const unwrapWeakNode = ref => (ref && typeof WeakRef === 'function' && ref instanceof WeakRef ? ref.deref() : ref);
  const TRACKED_DOT_CARD_CAP = 32;
  const dotCardTokenMap = new WeakMap();
  const trackedDotCardNodes = new Set();
  const observedDecisionFingerprints = new Map();
  let lastDecisionObservedAt = 0;
  let activeDecisionObs = null;

  const extendedDecisionPromptPattern = /这次(?:是|要|先).{0,30}(?:还是|或者)|(?:^|[，,；;。？?])\s*(?:还是|或者)(?:等|改用|先|直接|继续|保留|使用|走)|请选择|请决定|你想(?:怎么|如何|先|选)|(?:您|你)希望(?:我|接下来)?(?:怎么|如何|选)|接下来(?:是|要|先|怎么).{0,25}(?:还是|推进|处理|继续)|需要(?:您|你)(?:拍板|确认方向|定夺|选一下|选一个)|哪(?:个|种)(?:方案|方式|选项|路径)|\b(?:which\s+(?:option|approach|path|way|one)|choose\s+(?:between|one|an\s+option)|how\s+would\s+you\s+like\s+(?:me\s+)?to\s+proceed|would\s+you\s+prefer|do\s+you\s+want\s+(?:me\s+)?to\s+.{0,40}\s+or\s+|what\s+should\s+i\s+do\s+next|pick\s+(?:an?\s+)?option|select\s+(?:an?\s+)?option)\b/i;
  const decisionOtherAccountContextPattern = /\b(?:other\s+(?:person'?s?|user'?s?|colleague'?s?)\s+account|another\s+(?:person'?s?|user'?s?|account'?s?)\s+(?:signed[- ]in|logged[- ]in|session|account)|not\s+your\s+(?:own\s+)?account|wrong\s+account|signed\s+in\s+as\s+someone\s+else|someone\s+else'?s\s+account|different\s+account\s+is\s+(?:signed|logged)\s+in|account\s+mismatch)\b|他人(?:的)?账号|别人(?:的)?账号|同事(?:的)?账号|非本人账号|不是你(?:自己)?的账号|账号不匹配|当前(?:浏览器)?登录(?:的)?是(?:他人|别人|同事|另一个|其他)账号|其他人的?(?:已登录)?账号/i;
  const decisionToolUnavailablePattern = /\b(?:tool|plugin|connector|integration|grammarly|service|api|mcp)\s+(?:is\s+)?(?:unavailable|not\s+available|offline|disconnected|disabled|missing|not\s+connected|not\s+configured|timed?\s*out|failed)\b|\b(?:unavailable\s+in\s+this\s+thread|cannot\s+access\s+\S+\s+tool)\b|(?:工具|插件|连接器|服务|接口|grammarly)\s*(?:在本(?:线程|会话|对话))?(?:不可用|未连接|未登录|未启用|离线|超时|失败|无法使用)/i;
  const decisionOtherAccountOptPattern = /\b(?:use|submit\s+with|run\s+with|continue\s+with|proceed\s+with|keep\s+using)?\s*(?:the\s+)?(?:currently\s+)?(?:signed[- ]in|logged[- ]in)?\s*(?:other|another|colleague'?s?|someone\s+else'?s?|wrong|current\s+browser)\s+(?:user'?s?\s+)?account\b|\bsubmit\s+(?:to|under|using)\s+(?:the\s+)?other\s+account\b|\bother\s+account\b|(?:使用|用|继续用|直接用)(?:当前(?:浏览器)?(?:已)?登录的)?(?:他人|别人|同事|其他|另一个)账号|(?:提交到|发到)(?:他人|别人|同事|其他)账号/i;
  const decisionWaitDeferPattern = /^(?:wait(?:\s+for)?|hold\s+for|pause\s+(?:and|for|until)|defer(?:\s+to)?|postpone|skip\s+for\s+now|等(?:我|你|您|待|到)|先等|暂等|延后|推迟|留待)|\b(?:wait\s+(?:for|until)\s+(?:my|your)\b|until\s+(?:my|your)\s+\S+\s+(?:is\s+)?(?:ready|connected|signed\s+in|available))|等(?:我|你|您)的.{0,24}(?:账号|账户|登录|授权|确认|回来|处理|配置)|再跑一遍$/i;
  const decisionLocalFallbackPattern = /\b(?:local(?:ly)?\s+(?:proofread|review|check|verify|validation|fallback|alternative|tool|script|edit|fix|run|lint|test)|use\s+local\s+(?:fallback|alternative|tool|script|check)|fallback\s+to\s+local|manual\s+local\s+(?:check|proofread|review)|without\s+(?:grammarly|external\s+tool))\b|本地(?:校对|人工|脚本|核对|检查|校验|验证|回退|替代|方案|处理|修改)|改用本地|先(?:做|用)本地/i;
  const decisionReleasePattern = /\b(?:deploy\s+(?:to\s+)?(?:prod|production)|push\s+(?:to\s+)?(?:prod|production|main|release)|publish\s+(?:to\s+)?(?:prod|production|live|store|npm)|release\s+(?:to\s+)?(?:prod|production|live)|go\s+live|ship\s+(?:to\s+)?prod(?:uction)?|official(?:ly)?\s+launch|formal(?:ly)?\s+release|merge\s+to\s+main)\b|(?:正式|直接|立即|马上|后)(?:上线|发布|部署|推送到生产|合入主干|合并主分支)|正式发布|生产发布|上线部署|推送上线/i;
  const decisionContinueInvPattern = /\b(?:continue\s+(?:investigat(?:ing|ion)|inspect(?:ing|ion)|check(?:ing)?|auditing|reading|analy(?:zing|sis)|diagnos(?:ing|is)|research(?:ing)?)|read[- ]only\s+(?:check|inspection|investigation)|keep\s+investigating|inspect\s+further|dig\s+deeper)\b|(?:继续|先)(?:排查|调查|调研|只读检查|检查|分析|定位|诊断|核查|查看|阅读)/i;
  const decisionContinueDevPattern = /\b(?:continue\s+(?:dev(?:elopment|eloping)?|implement(?:ing|ation)?|build(?:ing)?|coding|working|task)|proceed\s+with\s+(?:dev(?:elopment)?|implementation|changes|fix)|apply\s+(?:fix|patch|changes)|implement\s+(?:and|the)\s+fix)\b|(?:继续|开始)(?:开发|编码|实现|推进(?:开发|代码|修改)?|修改|重构|完善)|先(?:修复|修改|实现)/i;
  const decisionTestFixRetryPattern = /\b(?:(?:fix|repair|resolve)\s+(?:and\s+)?(?:re-?run|retry|verify|test)|re-?run\s+(?:tests?|checks?|build|ci)|retry\s+(?:tests?|build|check)|fix\s+(?:failing\s+)?tests?|run\s+(?:tests?|verification))\b|(?:修复|修好|解决)(?:并|再|后)?(?:重跑|重新运行|运行|验证)?(?:测试|构建|回归|检查)|(?:重跑|重试|重新运行|继续运行)(?:本地)?(?:测试|构建|回归|验证)|先修复.*再(?:验证|测试|上线)/i;

  function fnv1a32Hex(input) {
    let hash = 0x811c9dc5;
    const str = String(input ?? '');
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  }

  function getTurnKey(el) {
    if (!el) return '';
    const turnEl = el.closest?.('article.message-row, [data-message-author-role]') || el;
    const body = turnEl.querySelector?.('.message-body') || el;
    const explicit = body.getAttribute?.('data-message-id')
      || turnEl.getAttribute?.('data-message-id')
      || turnEl.closest?.('[data-message-id]')?.getAttribute?.('data-message-id')
      || body.getAttribute?.('data-chatgpt-search-message-ids')?.trim?.()?.split?.(/\s+/)?.[0]
      || turnEl.getAttribute?.('data-chatgpt-search-message-ids')?.trim?.()?.split?.(/\s+/)?.[0];
    if (explicit) return explicit;
    const tid = body.getAttribute?.('data-testid') || turnEl.getAttribute?.('data-testid');
    if (tid && !/^(?:user|assistant|human|model|chat)[-_]?(?:message|turn|query|response)$/i.test(tid)) return tid;
    return body.id || turnEl.id || '';
  }

  const userTurnSelector = 'article.message-row.self, [data-message-author-role="user"], article.self, [data-chatgpt-search-unit-key$=":user"], article[data-turn="user"], user-query, user-query-content, agent-user-query, [data-turn-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i], [data-testid="user-message"]';
  const allTurnRootSelector = 'article.message-row, [data-message-author-role], article[data-turn], model-response, user-query, agent-user-query, agent-model-response, agent-response, [data-turn-role], [data-test-id*="user-query" i], [data-test-id*="user-message" i], [data-test-id*="model-response" i], [data-test-id*="agent-response" i], [data-is-streaming], .font-claude-response, [data-testid="user-message"], [data-testid="assistant-message"]';
  const assistantTurnScanSelector = 'article.message-row:not(.self), [data-message-author-role="assistant"], [data-message-author-role="model"], [data-chatgpt-search-unit-key$=":assistant"][data-chatgpt-search-message-ids], model-response, model-response-content, agent-model-response, agent-response, [data-turn-role="model"], [data-turn-role="assistant"], [data-test-id*="model-response" i], [data-test-id*="agent-response" i], [data-is-streaming], .font-claude-response, .font-claude-message, [data-testid="assistant-message"]';

  function getCachedStyle(node, styleCache) {
    if (!node || typeof getComputedStyle !== 'function') return null;
    if (styleCache && typeof styleCache.get === 'function') {
      if (styleCache.has(node)) return styleCache.get(node);
      const st = getComputedStyle(node);
      styleCache.set(node, st);
      return st;
    }
    return getComputedStyle(node);
  }

  function isNodeHiddenOrClosed(node, styleCache = null) {
    if (!node) return true;
    if (node.hasAttribute?.('hidden') || node.hasAttribute?.('inert')) return true;
    if (node.getAttribute?.('data-state') === 'closed' || node.getAttribute?.('data-open') === 'false') return true;
    try {
      const st = getCachedStyle(node, styleCache);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse' || st.opacity === '0')) {
        return true;
      }
    } catch {
      return true;
    }
    return false;
  }

  function hasPositiveElementBox(node) {
    try {
      const rect = node.getBoundingClientRect?.();
      if (rect && rect.width > 0 && rect.height > 0) return true;
      if (node.offsetWidth > 0 || node.offsetHeight > 0) return true;
      const rects = node.getClientRects?.();
      if (rects) {
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          if ((r.width > 0 && r.height > 0) || r?.width === undefined) return true;
        }
      }
    } catch {}
    return false;
  }

  function hasVisibleContentsDescendant(el, styleCache = null, maxElements = 96, maxTextNodes = 48, maxChecks = 384) {
    const canMeasureRange = typeof document !== 'undefined' && typeof document.createRange === 'function';
    const rootKids = el?.childNodes ?? el?.children;
    if (!rootKids || !rootKids.length) return false;
    const stack = [];
    for (let i = rootKids.length - 1; i >= 0; i--) stack.push(rootKids[i]);
    let visitedElements = 0;
    let visitedTexts = 0;
    let totalChecks = 0;
    while (stack.length > 0) {
      if (++totalChecks > maxChecks) break;
      const cur = stack.pop();
      if (!cur) continue;
      if (cur.nodeType === 3) {
        if (!canMeasureRange) continue;
        if (String(cur.nodeValue || '').trim().length === 0) continue;
        if (++visitedTexts > maxTextNodes) continue;
        try {
          const range = document.createRange();
          range.selectNodeContents(cur);
          const tRect = range.getBoundingClientRect?.();
          if (tRect && tRect.width > 0 && tRect.height > 0) return true;
        } catch {}
        continue;
      }
      if (cur.nodeType !== undefined && cur.nodeType !== 1) continue;
      if (isNodeHiddenOrClosed(cur, styleCache)) continue;
      if (++visitedElements > maxElements) continue;
      if (hasPositiveElementBox(cur)) return true;
      const kids = cur.childNodes ?? cur.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    return false;
  }

  const ancestorHiddenCaches = new WeakMap();
  function isElementVisible(el, styleCache = null) {
    if (!el || el.isConnected === false) return false;
    let ancestorCache = null;
    if (styleCache && typeof styleCache.get === 'function') {
      ancestorCache = ancestorHiddenCaches.get(styleCache);
      if (!ancestorCache) {
        ancestorCache = new WeakMap();
        ancestorHiddenCaches.set(styleCache, ancestorCache);
      }
    }
    const trail = ancestorCache ? [] : null;
    let hidden = false;
    for (let node = el; node; node = node.parentElement) {
      if (ancestorCache && ancestorCache.has(node)) {
        hidden = ancestorCache.get(node);
        break;
      }
      if (isNodeHiddenOrClosed(node, styleCache)) {
        hidden = true;
        if (ancestorCache) ancestorCache.set(node, true);
        break;
      }
      if (trail) trail.push(node);
    }
    if (trail && trail.length) {
      for (let i = 0; i < trail.length; i++) ancestorCache.set(trail[i], hidden);
    }
    if (hidden) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return true;
    if (typeof el.getBoundingClientRect === 'function') {
      if (hasPositiveElementBox(el)) return true;
      try {
        const display = getCachedStyle(el, styleCache)?.display;
        if (display === 'contents' || (display === 'inline' && String(el.tagName || '').includes('-'))) {
          return hasVisibleContentsDescendant(el, styleCache);
        }
      } catch {}
      return false;
    }
    return true;
  }

  function hasFixedAncestor(el, styleCache = null) {
    for (let node = el?.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      try {
        if (getCachedStyle(node, styleCache)?.position === 'fixed') return true;
      } catch {}
    }
    return false;
  }

  function hasPrimaryComposerSignal(el, editorSel, turnSel, styleCache = null) {
    if (!el) return false;
    if (el.id === 'prompt-textarea' || el.matches?.('#prompt-textarea')) return true;
    if (el.closest?.('[data-composer-root], form[data-chatgpt-composer]')) return true;
    let node = el.parentElement;
    for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement) {
      const tag = node.tagName?.toUpperCase?.() || '';
      if (node === document.body || node === document.documentElement || tag === 'MAIN') break;
      if (node.matches?.(turnSel) || node.closest?.(turnSel)) break;
      if (node.closest?.(overlaySelector) || node.closest?.(sidebarSelector)) break;
      if (typeof node.querySelectorAll === 'function') {
        if ([...node.querySelectorAll(editorSel)].filter(e => isElementVisible(e, styleCache)).length > 1) break;
        if (node.querySelector ? node.querySelector(turnSel) : node.querySelectorAll(turnSel).length > 0) break;
        if ([...node.querySelectorAll(composerSendSelector)].some(btn => !isExcludedNonSendButton(btn) && isElementVisible(btn, styleCache))) return true;
        if ([...node.querySelectorAll(stopControlSelector)].some(btn => isElementVisible(btn, styleCache))) return true;
      }
    }
    return false;
  }

  function resolveMainEditor(styleCache = null) {
    const editorSel = getEditorSelector();
    const turnSel = getTurnBoundarySelector();
    const rawEditors = [...document.querySelectorAll(editorSel)];
    const editors = [...new Set(rawEditors.filter(el => !el.closest?.(sidebarSelector) && isElementVisible(el, styleCache)))];
    if (!editors.length) return { editor: null, allEditors: editors };
    let pool = editors.filter(el => !el.closest?.(overlaySelector) && !el.closest?.(sidebarSelector));
    if (!pool.length) return { editor: null, allEditors: editors };
    if (pool.length > 1) {
      const nonTurn = pool.filter(el => !el.closest?.(turnSel));
      if (nonTurn.length > 0) pool = nonTurn;
    }
    if (pool.length > 1) {
      const withSignals = pool.filter(el => hasPrimaryComposerSignal(el, editorSel, turnSel, styleCache));
      if (withSignals.length > 0) pool = withSignals;
    }
    if (pool.length > 1) {
      const inMain = pool.filter(el => el.closest?.('main'));
      if (inMain.length > 0) pool = inMain;
    }
    if (pool.length > 1) {
      const nonFixed = pool.filter(el => !hasFixedAncestor(el, styleCache));
      if (nonFixed.length > 0) pool = nonFixed;
    }
    if (pool.length > 1) {
      const activeEl = document.activeElement;
      const activeIndex = activeEl ? pool.findIndex(el => el === activeEl || el.contains?.(activeEl)) : -1;
      if (activeIndex >= 0) pool = [pool[activeIndex]];
    }
    if (pool.length > 1) {
      const FOLLOWING = (typeof Node !== 'undefined' && Node.DOCUMENT_POSITION_FOLLOWING) || 4;
      const poolIndex = new Map(pool.map((el, idx) => [el, idx]));
      pool = [...pool].sort((a, b) => {
        if (a === b) return 0;
        const ar = a.getBoundingClientRect?.();
        const br = b.getBoundingClientRect?.();
        const byPosition = (br?.top || 0) - (ar?.top || 0);
        if (byPosition) return byPosition;
        const aToB = typeof a.compareDocumentPosition === 'function' ? a.compareDocumentPosition(b) : 0;
        if (aToB & FOLLOWING) return 1;
        const bToA = typeof b.compareDocumentPosition === 'function' ? b.compareDocumentPosition(a) : 0;
        if (bToA & FOLLOWING) return -1;
        return (poolIndex.get(b) ?? 0) - (poolIndex.get(a) ?? 0);
      });
    }
    return { editor: pool[0], allEditors: editors };
  }

  function getOverlayContext(styleCache = null) {
    const { editor: mainEditor, allEditors } = resolveMainEditor(styleCache);
    const turnSel = getTurnBoundarySelector();
    const roots = [];
    if (mainEditor && allEditors.length > 1) {
      for (const candidate of allEditors) {
        if (candidate === mainEditor) continue;
        if (candidate.closest?.(turnSel)) continue;
        let top = candidate;
        let parent = top.parentElement;
        while (parent
            && parent !== document.body
            && parent !== document.documentElement
            && parent.tagName !== 'MAIN'
            && !parent.contains(mainEditor)) {
          top = parent;
          parent = top.parentElement;
        }
        if (top && top.tagName !== 'MAIN' && !top.contains(mainEditor) && !roots.includes(top)) roots.push(top);
      }
    }
    return { mainEditor, overlayRoots: roots };
  }

  const isInOverlay = (el, overlayRoots) => Boolean(el?.closest?.(overlaySelector) || (overlayRoots.length > 0 && overlayRoots.some(root => root.contains(el))));

  function isVisibleNonOverlay(el, { allowOverlay = false, allowSidebar = false, overlayRoots = null, styleCache = null } = {}) {
    if (!el || el.isConnected === false) return false;
    if (!allowSidebar && el.closest?.(sidebarSelector)) return false;
    if (!allowOverlay && isInOverlay(el, overlayRoots ?? getOverlayContext(styleCache).overlayRoots)) return false;
    return isElementVisible(el, styleCache);
  }

  const allControlsSelector = 'button, [role="button"], [role="option"], [role="radio"], gem-button';
  const createScanCache = () => ({
    nodeText: new WeakMap(),
    userTurnsRaw: undefined,
    dedupedUserTurns: undefined,
    lastUserTurn: undefined,
    lastUserTurnOverlayRef: undefined,
    assistantScanNodes: undefined,
    allControls: undefined,
    dialogs: undefined,
    hasGlobalCaptcha: undefined,
    stopVisible: undefined,
  });
  function getNodeText(node, scanCache = null) {
    if (!node) return '';
    if (scanCache) {
      if (scanCache.nodeText.has(node)) return scanCache.nodeText.get(node);
      const val = String(node.textContent || '');
      scanCache.nodeText.set(node, val);
      return val;
    }
    return String(node.textContent || '');
  }
  function getUserTurnNodes(scanCache = null) {
    if (scanCache && scanCache.userTurnsRaw !== undefined) return scanCache.userTurnsRaw;
    const raw = document.querySelectorAll(userTurnSelector);
    if (scanCache) scanCache.userTurnsRaw = raw;
    return raw;
  }
  function getAssistantScanNodes(scanCache = null) {
    if (scanCache && scanCache.assistantScanNodes !== undefined) return scanCache.assistantScanNodes;
    const mainEl = typeof document.querySelector === 'function' ? document.querySelector('main') : null;
    const mainRaw = mainEl && typeof mainEl.querySelectorAll === 'function'
      ? mainEl.querySelectorAll(assistantTurnScanSelector)
      : null;
    const raw = (mainRaw && mainRaw.length > 0) ? mainRaw : document.querySelectorAll(assistantTurnScanSelector);
    if (scanCache) scanCache.assistantScanNodes = raw;
    return raw;
  }
  function getAllControlNodes(scanCache = null) {
    if (scanCache && scanCache.allControls !== undefined) return scanCache.allControls;
    const raw = document.querySelectorAll(allControlsSelector);
    if (scanCache) scanCache.allControls = raw;
    return raw;
  }
  function getVisibleDialogs(overlayRoots, styleCache, scanCache = null) {
    if (scanCache && scanCache.dialogs !== undefined) return scanCache.dialogs;
    const rawDialogs = document.querySelectorAll(overlaySelector);
    const dialogs = [];
    for (let i = 0; i < rawDialogs.length; i++) {
      const d = rawDialogs[i];
      if (isVisibleNonOverlay(d, { allowOverlay: true, overlayRoots, styleCache }) && !isExplicitlyHiddenOrOffscreen(d, styleCache)) dialogs.push(d);
    }
    if (scanCache) scanCache.dialogs = dialogs;
    return dialogs;
  }

  function getDedupedUserTurns(overlayRoots, scanCache = null) {
    if (scanCache && scanCache.dedupedUserTurns !== undefined && scanCache.lastUserTurnOverlayRef === overlayRoots) {
      return scanCache.dedupedUserTurns;
    }
    const raw = getUserTurnNodes(scanCache);
    const geminiOrClaude = isGeminiSite() || isClaudeSite();
    const nodes = [];
    const seen = new Set();
    const skipSelector = sidebarSelector + ', [hidden], [inert]';
    for (let i = 0; i < raw.length; i++) {
      const el = raw[i];
      if (el.closest?.(skipSelector) || isInOverlay(el, overlayRoots)) continue;
      const target = geminiOrClaude ? el : (el.querySelector?.('.message-body') || el);
      if (geminiOrClaude && nodes.some(prev => prev === target || prev.contains?.(target))) continue;
      if (!seen.has(target) && !target.closest?.(skipSelector) && !isInOverlay(target, overlayRoots)) {
        seen.add(target);
        nodes.push(target);
      }
    }
    if (scanCache) {
      scanCache.dedupedUserTurns = nodes;
      scanCache.lastUserTurnOverlayRef = overlayRoots;
      scanCache.lastUserTurn = nodes.at(-1) || null;
    }
    return nodes;
  }

  function getLastUserTurn(overlayRoots, scanCache = null) {
    if (scanCache && scanCache.lastUserTurn !== undefined && scanCache.lastUserTurnOverlayRef === overlayRoots) {
      return scanCache.lastUserTurn;
    }
    const raw = getUserTurnNodes(scanCache);
    const skipSelector = sidebarSelector + ', [hidden], [inert]';
    const geminiOrClaude = isGeminiSite() || isClaudeSite();
    let found = null;
    if (geminiOrClaude) {
      for (let i = raw.length - 1; i >= 0; i--) {
        const el = raw[i];
        if (el.closest?.(skipSelector) || isInOverlay(el, overlayRoots)) continue;
        found = el;
        for (let j = i - 1; j >= 0; j--) {
          const prev = raw[j];
          if (prev.contains?.(found) && !prev.closest?.(skipSelector) && !isInOverlay(prev, overlayRoots)) {
            found = prev;
          }
        }
        break;
      }
    } else {
      for (let i = raw.length - 1; i >= 0; i--) {
        const el = raw[i];
        if (el.closest?.(skipSelector) || isInOverlay(el, overlayRoots)) continue;
        const target = el.querySelector?.('.message-body') || el;
        if (!target.closest?.(skipSelector) && !isInOverlay(target, overlayRoots)) { found = target; break; }
      }
    }
    if (scanCache) {
      scanCache.lastUserTurn = found;
      scanCache.lastUserTurnOverlayRef = overlayRoots;
    }
    return found;
  }

  function readButtonText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.data ?? node.nodeValue ?? '';
    if (node.nodeType !== undefined && node.nodeType !== 1) return '';
    const tag = String(node.tagName || '').toUpperCase();
    if (['SVG', 'PATH', 'G', 'CIRCLE', 'RECT', 'LINE', 'POLYGON', 'POLYLINE', 'USE', 'IMG', 'SCRIPT', 'STYLE', 'NOSCRIPT'].includes(tag)) {
      return '';
    }
    if (node.hasAttribute?.('hidden') || node.getAttribute?.('aria-hidden') === 'true') return '';
    const childNodes = node.childNodes;
    if (childNodes && childNodes.length > 0) {
      const parts = [];
      for (let i = 0; i < childNodes.length; i++) {
        const piece = readButtonText(childNodes[i]).trim();
        if (piece) parts.push(piece);
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    }
    return String(node.textContent || '').replace(/\s+/g, ' ').trim();
  }

  const isStrictlyBefore = (beforeNode, afterNode) => Boolean(
    beforeNode && afterNode
    && beforeNode !== afterNode
    && !afterNode.contains?.(beforeNode)
    && typeof beforeNode.compareDocumentPosition === 'function'
    && typeof Node !== 'undefined'
    && (beforeNode.compareDocumentPosition(afterNode) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY))
  );

  const parsePxValue = value => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return null;
    if (trimmed === '0') return 0;
    if (!/^-?(?:\d+\.?\d*|\.\d+)px$/.test(trimmed)) return null;
    const num = parseFloat(trimmed);
    return Number.isFinite(num) ? num : null;
  };

  const parseHtmlAttrPx = value => {
    if (value === null || value === undefined) return null;
    const trimmed = String(value).trim().toLowerCase();
    if (!trimmed) return null;
    if (!/^\d+(?:\.\d+)?(?:px)?$/.test(trimmed)) return null;
    const num = parseFloat(trimmed);
    return Number.isFinite(num) ? num : null;
  };

  function isExplicitlyHiddenOrOffscreen(el, styleCache = null) {
    if (!el || el.isConnected === false) return true;
    for (let cur = el; cur; cur = cur.parentElement) {
      if (cur.hasAttribute?.('hidden') || cur.hasAttribute?.('inert')) return true;
      if (cur.getAttribute?.('aria-hidden') === 'true') return true;
      if (cur.getAttribute?.('data-state') === 'closed' || cur.getAttribute?.('data-open') === 'false') return true;
      try {
        const curStyle = getCachedStyle(cur, styleCache);
        const curInline = cur.style || null;
        const disp = curStyle?.display || curInline?.display || '';
        const vis = curStyle?.visibility || curInline?.visibility || '';
        const op = (curStyle && curStyle.opacity !== undefined && curStyle.opacity !== '') ? curStyle.opacity : curInline?.opacity;
        if (disp === 'none' || vis === 'hidden' || vis === 'collapse') return true;
        if (op === '0' || op === 0 || (typeof op === 'string' && op.trim() !== '' && Number(op) === 0)) return true;
      } catch {
        return true;
      }
    }
    let style = null;
    try {
      style = getCachedStyle(el, styleCache);
    } catch {
      return true;
    }
    const inlineStyle = el.style || null;
    const pointerEvents = style?.pointerEvents || inlineStyle?.pointerEvents || '';
    if (pointerEvents === 'none') return true;
    const clip = String(style?.clip || inlineStyle?.clip || '').replace(/\s+/g, '').toLowerCase();
    if (clip === 'rect(0px,0px,0px,0px)' || clip === 'rect(0,0,0,0)') return true;
    const clipPath = String(style?.clipPath || inlineStyle?.clipPath || '').trim();
    if (/^inset\(\s*(?:100%|50%(?:\s+50%){0,3})\s*\)/i.test(clipPath)) return true;
    const pos = style?.position || inlineStyle?.position || '';
    if (pos === 'fixed' || pos === 'absolute') {
      const coords = [style?.left, style?.top, inlineStyle?.left, inlineStyle?.top];
      for (let i = 0; i < coords.length; i++) {
        const px = parsePxValue(coords[i]);
        if (px !== null && px < -500) return true;
      }
    }
    if (inlineStyle && style?.display !== 'contents' && inlineStyle.display !== 'contents') {
      const inlineDims = [inlineStyle.width, inlineStyle.height, inlineStyle.maxWidth, inlineStyle.maxHeight];
      for (let i = 0; i < inlineDims.length; i++) {
        const px = parsePxValue(inlineDims[i]);
        if (px !== null && px <= 2) return true;
      }
    }
    return false;
  }

  const captchaWidgetSelector = 'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], .cf-turnstile, .g-recaptcha';
  const challengeInputSelector = 'input[type="password"], input[autocomplete="one-time-code"]';

  function isVisibleBlockingCaptchaWidget(el, styleCache = null) {
    if (isExplicitlyHiddenOrOffscreen(el, styleCache)) return false;
    if (el.matches?.('.grecaptcha-badge') || el.closest?.('.grecaptcha-badge')) return false;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'IFRAME') {
      const src = String(el.getAttribute?.('src') || '');
      if (!/bframe/i.test(src) && (/[?&]size=invisible\b/i.test(src)
          || String(el.getAttribute?.('data-size') || '').toLowerCase() === 'invisible'
          || Boolean(el.closest?.('[data-size="invisible"]')))) {
        return false;
      }
      const attrW = parseHtmlAttrPx(el.getAttribute?.('width'));
      const attrH = parseHtmlAttrPx(el.getAttribute?.('height'));
      if ((attrW !== null && attrW <= 2) || (attrH !== null && attrH <= 2)) return false;
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        try {
          const style = getCachedStyle(el, styleCache);
          const styleW = parsePxValue(style?.width);
          const styleH = parsePxValue(style?.height);
          if ((styleW !== null && styleW <= 2) || (styleH !== null && styleH <= 2)) return false;
        } catch {
          return false;
        }
        if (typeof el.getBoundingClientRect === 'function') {
          let rect = null;
          try { rect = el.getBoundingClientRect(); } catch { return false; }
          if (!rect || !(rect.width >= 16 && rect.height >= 16)) return false;
          if (typeof rect.right === 'number' && rect.right <= 0) return false;
        }
      }
      return true;
    }
    if (String(el.getAttribute?.('data-size') || '').toLowerCase() === 'invisible' || el.closest?.('[data-size="invisible"]')) {
      return false;
    }
    const childFrame = el.querySelector?.('iframe');
    if (childFrame) {
      if (isVisibleBlockingCaptchaWidget(childFrame, styleCache)) return true;
      if (typeof el.querySelectorAll === 'function') {
        const frames = el.querySelectorAll('iframe');
        for (let i = 0; i < frames.length; i++) {
          if (frames[i] !== childFrame && isVisibleBlockingCaptchaWidget(frames[i], styleCache)) return true;
        }
      }
      return false;
    }
    return true;
  }

  function findVisibleBlockingCaptchaWidget(doc = document, styleCache = null) {
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const first = doc.querySelector(captchaWidgetSelector);
    if (!first) return null;
    if (isVisibleBlockingCaptchaWidget(first, styleCache)) return first;
    if (typeof doc.querySelectorAll !== 'function') return null;
    const nodes = doc.querySelectorAll(captchaWidgetSelector);
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i] !== first && isVisibleBlockingCaptchaWidget(nodes[i], styleCache)) return nodes[i];
    }
    return null;
  }

  function isVisibleInteractiveChallengeInput(el, styleCache = null) {
    if (!el || el.isConnected === false || el.disabled || el.readOnly) return false;
    if (el.closest?.(sidebarSelector)) return false;
    if (isExplicitlyHiddenOrOffscreen(el, styleCache)) return false;
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      if (typeof el.getBoundingClientRect === 'function') {
        let rect = null;
        try { rect = el.getBoundingClientRect(); } catch { return false; }
        if (!rect || rect.width <= 2 || rect.height <= 2) return false;
        if (typeof rect.right === 'number' && rect.right <= 0) return false;
      }
    }
    return true;
  }

  function findVisibleInteractiveChallengeInput(root, styleCache = null) {
    if (!root || typeof root.querySelector !== 'function') return null;
    const first = root.querySelector(challengeInputSelector);
    if (!first) return null;
    if (isVisibleInteractiveChallengeInput(first, styleCache)) return first;
    if (typeof root.querySelectorAll !== 'function') return null;
    const nodes = root.querySelectorAll(challengeInputSelector);
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i] !== first && isVisibleInteractiveChallengeInput(nodes[i], styleCache)) return nodes[i];
    }
    return null;
  }

  const getHasGlobalCaptcha = (scanCache = null, styleCache = null) => {
    if (scanCache && scanCache.hasGlobalCaptcha !== undefined) return scanCache.hasGlobalCaptcha;
    const found = Boolean(findVisibleBlockingCaptchaWidget(document, styleCache));
    if (scanCache) scanCache.hasGlobalCaptcha = found;
    return found;
  };
  const getHasGlobalChallengeInput = (scanCache = null, styleCache = null) => {
    if (scanCache && scanCache.hasGlobalChallengeInput !== undefined) return scanCache.hasGlobalChallengeInput;
    const found = Boolean(findVisibleInteractiveChallengeInput(document, styleCache));
    if (scanCache) scanCache.hasGlobalChallengeInput = found;
    return found;
  };
  const hasAnsweredReplyMarker = (rootEl, anchorEl = rootEl, scanCache = null) => {
    if (!rootEl) return false;
    const fullText = getNodeText(rootEl, scanCache);
    if (!fullText || !/(?:\d+\s+repl(?:y|ies)|\d+\s*条回复|↪)/i.test(fullText)) return false;
    const isAfterOrInsideAnchor = n => !anchorEl || anchorEl.contains(n) || (
      anchorEl !== n
      && !n.contains(anchorEl)
      && typeof anchorEl.compareDocumentPosition === 'function'
      && typeof Node !== 'undefined'
      && (anchorEl.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
    const nodes = rootEl.querySelectorAll('button, [role="button"], a, span, div, p');
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n?.isConnected || n.childElementCount > 2 || !isAfterOrInsideAnchor(n)) continue;
      const txt = String(n.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 140) continue;
      if (/^(?:\d+\s+repl(?:y|ies)|\d+\s*条回复)$/i.test(txt) || txt.startsWith('↪')) return true;
    }
    return false;
  };
  function hasUnansweredRoutineToolCard(overlayRoots, styleCache, scanCache = null) {
    if (!document.body) return { found: false };
    const nowMs = Date.now();
    const dotPage = isDotPage();
    const lastUserTurn = getLastUserTurn(overlayRoots, scanCache);
    const isElementPointerNone = el => {
      try { return getCachedStyle(el, styleCache)?.pointerEvents === 'none'; } catch { return false; }
    };
    const hasGlobalCaptchaWidget = getHasGlobalCaptcha(scanCache, styleCache);
    const hasGlobalChallengeInput = getHasGlobalChallengeInput(scanCache, styleCache);
    const dialogs = getVisibleDialogs(overlayRoots, styleCache, scanCache);
    const dialogSet = new Set(dialogs);
    const rawTurns = getAssistantScanNodes(scanCache);
    const visibleTurns = [];
    const geminiOrClaude = isGeminiSite() || isClaudeSite();
    if (geminiOrClaude) {
      for (let i = rawTurns.length - 1; i >= 0 && visibleTurns.length < 2; i--) {
        const el = rawTurns[i];
        if (visibleTurns.includes(el)) continue;
        if (!isVisibleNonOverlay(el, { overlayRoots, styleCache })) continue;
        let shadowedByVisibleAncestor = false;
        for (let j = i - 1; j >= 0; j--) {
          const prev = rawTurns[j];
          if (prev === el || prev.contains?.(el)) {
            if (prev === el || isVisibleNonOverlay(prev, { overlayRoots, styleCache })) {
              shadowedByVisibleAncestor = true;
              break;
            }
          }
        }
        if (!shadowedByVisibleAncestor) visibleTurns.unshift(el);
      }
    } else {
      for (let i = rawTurns.length - 1; i >= 0 && visibleTurns.length < 2; i--) {
        const el = rawTurns[i];
        if (isVisibleNonOverlay(el, { overlayRoots, styleCache })) visibleTurns.unshift(el);
      }
    }
    const recentTurns = visibleTurns.slice(-2);
    const latestTurn = recentTurns.at(-1) || null;
    const inlineRoots = [];
    const controlSel = allControlsSelector;
    const excludedRoot = '[data-message-author-role="user"], article[data-turn="user"], article.message-row.self, article.self, user-query, agent-user-query, [data-turn-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i], [data-testid="user-message"], pre, code, nav, header, aside, footer, [role="navigation"], [role="banner"], [data-testid*="sidebar"], message-actions, .response-footer, .message-footer';
    const allButtons = getAllControlNodes(scanCache);
    const isMdcDisabled = el => {
      if (!el) return false;
      if (el.classList?.contains?.('mat-mdc-button-disabled') || el.classList?.contains?.('gem-button-disabled')) return true;
      const ancestor = el.closest?.('.mat-mdc-button-disabled, .gem-button-disabled');
      return Boolean(ancestor && (ancestor.classList?.contains?.('mat-mdc-button-disabled') || ancestor.classList?.contains?.('gem-button-disabled')));
    };
    for (let i = allButtons.length - 1; i >= 0; i--) {
      const btn = allButtons[i];
      if (!btn?.isConnected) continue;
      if (lastUserTurn && isStrictlyBefore(btn, lastUserTurn)) {
        if (!btn.contains?.(lastUserTurn)) break;
        continue;
      }
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      if (btn?.matches?.('gem-button') && btn.querySelector?.('button, [role="button"]')) continue;
      const maxKids = btn?.matches?.('button, [role="button"], gem-button') ? 10 : 4;
      if (btn.childElementCount > maxKids) continue;
      if (isMdcDisabled(btn) || btn.closest?.('[inert], [aria-disabled="true"]')) continue;
      const rawTxt = btn.textContent;
      if (rawTxt && rawTxt.length > 180) continue;
      const t = (rawTxt ? readButtonText(btn) : '') || String(btn.getAttribute?.('aria-label') || '').trim();
      if (!t || t.length > 140 || chromeButtonPattern.test(t)) continue;
      const badgeNormalizedT = t.replace(/[\s✓✔☑→›↗]+$/g, '').replace(/^([A-D1-4])(?=[\u4e00-\u9fa5])/, '$1 ');
      const badgeFreeT = badgeNormalizedT.replace(/^(?:\([A-D1-4]\)\s*|[A-D1-4][.):\-、]+\s*|[A-D1-4]\s+(?=[\u4e00-\u9fa5]|[A-Z][a-z]))/, '').trim();
      if (!badgeFreeT || chromeButtonPattern.test(badgeFreeT)) continue;
      const recAnchor = dotPage && recommendationSuffixPattern.test(badgeFreeT);
      const cleanT = badgeFreeT.replace(recommendationSuffixPattern, '').trim();
      const denyAnchor = denyOptionRegex.test(cleanT);
      if (!denyAnchor && !recAnchor) continue;
      if (btn.closest?.(excludedRoot)) continue;
      if (isElementPointerNone(btn) || !isVisibleNonOverlay(btn, { overlayRoots, styleCache })) continue;
      let curr = btn.parentElement;
      for (let depth = 0; depth < 6 && curr && curr !== document.body && curr !== document.documentElement; depth++, curr = curr.parentElement) {
        if (inlineRoots.includes(curr) || recentTurns.includes(curr)) break;
        if (curr.getAttribute('aria-hidden') === 'true' || curr.closest?.(excludedRoot)) break;
        if (FORBIDDEN_HIDE_TAGS.has(String(curr.tagName || '').toUpperCase())) continue;
        const currFullText = getNodeText(curr, scanCache);
        if (currFullText.length > 4000) break;
        if (!isVisibleNonOverlay(curr, { overlayRoots, styleCache })) break;
        if (curr.querySelectorAll(allTurnRootSelector).length > 1) break;
        const cardBtns = curr.querySelectorAll(controlSel);
        if (toolPromptPattern.test(currFullText.slice(0, 4000)) || (dotPage && cardBtns.length >= 2 && cardBtns.length <= 6)) {
          inlineRoots.unshift(curr);
          break;
        }
      }
    }
    if (geminiOrClaude) {
      const cardNodes = document.querySelectorAll(GEMINI_CONSENT_CARD_SELECTOR);
      for (let i = cardNodes.length - 1; i >= 0; i--) {
        const card = cardNodes[i];
        if (!card?.isConnected || card.closest?.(excludedRoot) || !isVisibleNonOverlay(card, { overlayRoots, styleCache })) continue;
        if (FORBIDDEN_HIDE_TAGS.has(String(card.tagName || '').toUpperCase()) && !card.matches?.(GEMINI_CARD_ONLY_SELECTOR)) continue;
        if (lastUserTurn && isStrictlyBefore(card, lastUserTurn)) continue;
        const shadowedByScannableTurn = !isGeminiSite() && recentTurns.some(r => r === card || r.contains?.(card));
        if (!shadowedByScannableTurn && !inlineRoots.some(r => r === card || r.contains?.(card))) {
          inlineRoots.push(card);
        }
      }
    }
    const getAllowedTimestamp = node => {
      if (!node) return 0;
      const direct = Number(node.getAttribute?.('data-agent-continue-allowed') || 0);
      const ancestor = Number(node.closest?.('[data-agent-continue-allowed]')?.getAttribute?.('data-agent-continue-allowed') || 0);
      return Math.max(Number.isFinite(direct) ? direct : 0, Number.isFinite(ancestor) ? ancestor : 0);
    };
    const isChoiceAlreadyClicked = node => Boolean(
      node?.getAttribute?.('data-agent-continue-choice-clicked') === '1'
      || node?.closest?.('[data-agent-continue-choice-clicked="1"]')
    );
    const roots = [...dialogs, ...recentTurns, ...inlineRoots];
    let minRecheckMs = Infinity;
    let anyInCooldown = false;
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r];
      const fromDialog = dialogSet.has(root);
      if (root.getAttribute('aria-hidden') === 'true' || !isVisibleNonOverlay(root, { allowOverlay: fromDialog, overlayRoots, styleCache })) continue;
      if (dotPage && !fromDialog) {
        if (lastUserTurn && isStrictlyBefore(root, lastUserTurn)) continue;
        if (latestTurn && !recentTurns.includes(root) && isStrictlyBefore(root, latestTurn)) continue;
      }
      const turnArticle = !fromDialog && root.closest?.(allTurnRootSelector);
      const safeParent = !fromDialog && !turnArticle && root.parentElement
        && root.parentElement !== document.body && root.parentElement !== document.documentElement
        && root.parentElement.tagName !== 'MAIN'
        && root.parentElement.querySelectorAll(allTurnRootSelector).length <= 1
        ? root.parentElement
        : null;
      const turnOrCardRoot = turnArticle || safeParent || root;
      const rootText = getNodeText(root, scanCache).slice(0, 4000);
      const turnText = turnOrCardRoot === root ? rootText : getNodeText(turnOrCardRoot, scanCache).slice(0, 4000);
      if (hasGlobalCaptchaWidget
          || hasGlobalChallengeInput
          || findVisibleInteractiveChallengeInput(root, styleCache)
          || captchaPattern.test(rootText) || captchaPattern.test(turnText)
          || bindingConsentPattern.test(rootText) || bindingConsentPattern.test(turnText)
          || containerDestructiveOrPaymentPattern.test(rootText) || containerDestructiveOrPaymentPattern.test(turnText)) {
        continue;
      }
      let buttons;
      try { buttons = root.querySelectorAll(controlSel); } catch { continue; }
      if (!buttons.length) continue;
      const isTurnRoot = recentTurns.includes(root);
      const turnAnswered = dotPage && !fromDialog && (
        (latestTurn && isTurnRoot && root !== latestTurn && isStrictlyBefore(root, latestTurn))
        || hasAnsweredReplyMarker(turnOrCardRoot, root, scanCache)
      );
      if (turnAnswered || isChoiceAlreadyClicked(root)) continue;
      let sawAllow = false;
      let sawDeny = false;
      let sawExplicitAllow = false;
      let sawRecommended = false;
      let sawNonChoiceAllow = false;
      let sawNonDenyChoice = 0;
      const nonDenyRanks = [];
      let sawCompleted = false;
      let sawAuth = false;
      let sawOuterGuardCount = 0;
      const denyParentSet = new Set();
      const allowParentSet = new Set();
      let rootRecheckMs = Infinity;
      let rootInCooldown = false;
      const isGeminiConsentCard = Boolean(
        root.matches?.(GEMINI_CARD_ONLY_SELECTOR)
        || root.querySelector?.(GEMINI_BANNER_SLOT_SELECTOR)
      );
      const isStrictGeminiCard = isGeminiConsentCard || (isGeminiSite() && !fromDialog);
      if (isStrictGeminiCard && FORBIDDEN_HIDE_TAGS.has(String(root.tagName || '').toUpperCase()) && !isGeminiConsentCard) {
        continue;
      }
      const hasDecisionText = dotPage && !fromDialog && decisionPromptPattern.test(turnText);
      const hasToolText = toolPromptPattern.test(rootText) || (!fromDialog && toolPromptPattern.test(turnText));
      for (let i = 0; i < buttons.length; i++) {
        const el = buttons[i];
        if (el?.matches?.('gem-button') && el.querySelector?.('button, [role="button"]')) continue;
        // O(1) fast rejection before visibility/layout work.
        const maxElKids = el?.matches?.('button, [role="button"], gem-button') ? 10 : 4;
        if (el.childElementCount > maxElKids) continue;
        if (el.disabled || el.getAttribute('aria-disabled') === 'true'
            || isMdcDisabled(el)
            || el.closest?.('[inert], [aria-disabled="true"]')) continue;
        const rawTxt = String(el.textContent || '');
        if (rawTxt.length > 180) continue;
        let txt = readButtonText(el);
        if (!txt) txt = String(el.getAttribute?.('aria-label') || '').trim();
        if (!txt || txt.length > 140) continue;
        if (OUTER_GUARD_WORDS.test(txt)) {
          sawOuterGuardCount++;
          continue;
        }
        if (chromeButtonPattern.test(txt)) continue;
        const isCompletedAttr = ['aria-checked', 'aria-pressed', 'aria-selected'].some(a => el.getAttribute(a) === 'true')
          || ['checked', 'selected', 'active'].includes(el.getAttribute('data-state'))
          || /[✓✔☑]/.test(rawTxt);
        const badgeNormalized = txt.replace(/[\s✓✔☑→›↗]+$/g, '').replace(/^([A-D1-4])(?=[\u4e00-\u9fa5])/, '$1 ');
        const badgeFree = badgeNormalized.replace(/^(?:\([A-D1-4]\)\s*|[A-D1-4][.):\-、]+\s*|[A-D1-4]\s+(?=[\u4e00-\u9fa5]|[A-Z][a-z]))/, '').trim();
        if (!badgeFree || chromeButtonPattern.test(badgeFree) || OUTER_GUARD_WORDS.test(badgeFree)) continue;
        const isRec = recommendationSuffixPattern.test(badgeFree);
        const core = badgeFree.replace(recommendationSuffixPattern, '').trim();
        if (!core || buttonDestructiveOrPaymentPattern.test(core) || (isStrictGeminiCard && highRiskActionOptionPattern.test(core))) continue;
        const isUtilityChip = utilityChipPattern.test(core);
        const isRoutineAuthorize = routineNonAuthAuthorizePattern.test(core) && !oauthKeywordPattern.test(core);
        const isAuthBtn = !isRoutineAuthorize && (
          /^(?:authorize|re-?authorize|授权|批准授权)$/i.test(core)
          || authOrLoginCardPattern.test(core)
          || ((/\b(?:authoriz(?:e|ation)|grant\s+(?:access|permission)|connect|link|access)\b|授权|连接|绑定|关联|授权给/i.test(core)) && oauthKeywordPattern.test(core))
        );
        const isDenyBtn = !isAuthBtn && denyOptionRegex.test(core);
        const isAllowBtn = !isAuthBtn && !isDenyBtn && !negGuardInsideAffirmativePattern.test(core) && allowOptionRegex.test(core);
        const isAffirmChoice = !isAuthBtn && !isDenyBtn && !negGuardInsideAffirmativePattern.test(core) && affirmativeChoiceRegex.test(core);
        const isExplicitAllow = isAllowBtn && !/^(?:agree and continue|accept and continue|confirm and continue|yes,?\s*(?:continue|confirm)|continue with .+|继续|确定|确认|同意|批准|接受|是|是的|启用|开启|运行|执行|授权并继续|同意并继续|确认并继续)$/i.test(core);
        if (!isCompletedAttr && !isAuthBtn && !isDenyBtn && !isAllowBtn && !isRec && !isAffirmChoice && !(dotPage && !fromDialog)) continue;
        if (isElementPointerNone(el) || !isVisibleNonOverlay(el, { allowOverlay: fromDialog, overlayRoots, styleCache })) continue;
        if (isCompletedAttr) {
          sawCompleted = true;
          continue;
        }
        if (isAuthBtn) { sawAuth = true; break; }
        if (isChoiceAlreadyClicked(el)) { sawCompleted = true; break; }
        if (isDenyBtn) {
          sawDeny = true;
          if (el.parentElement) denyParentSet.add(el.parentElement);
        } else {
          const allowedAt = Math.max(getAllowedTimestamp(el), Number(root.getAttribute?.('data-agent-continue-allowed') || 0));
          const remainingCooldown = allowedAt > 0 ? 4000 - (nowMs - allowedAt) : 0;
          if (remainingCooldown > 0) {
            rootRecheckMs = Math.min(rootRecheckMs, remainingCooldown);
            rootInCooldown = true;
          } else {
            if (isAllowBtn) {
              sawAllow = true;
              if (el.parentElement) allowParentSet.add(el.parentElement);
            }
            if (isExplicitAllow) { sawExplicitAllow = true; sawNonChoiceAllow = true; }
            if (isRec && !isUtilityChip) sawRecommended = true;
            if (isAffirmChoice) sawNonChoiceAllow = true;
            const rankTier = /^(?:(?:yes,?\s+)?always\s+(?:allow|approve|permit|accept|continue)|allow\s+for\s+(?:this|all)\s+(?:site|domain)s?|始终允许|总是允许|一直允许|全部允许|始终同意|始终批准|始终授权|允许此网站|始终允许此网站|始终允许此工具|永久允许)\b/i.test(core) ? 4
              : (/^allow\s+(?:this\s+(?:tool|action)\s+)?(?:for|in)\s+(?:this\s+)?(?:conversation|chat|session|thread)\b|^(?:本(?:会话|对话)|此(?:对话|会话|聊天))允许/i.test(core) ? 3
              : (/^(?:(?:yes,?\s+)?allow\s+once|allow\s+this\s+(?:time|action)|approve\s+once|just\s+once|only\s+this\s+time|permit\s+once|允许一次|仅允许一次|本次允许|仅此一次|这次允许)\b/i.test(core) ? 2 : 1));
            nonDenyRanks.push((rankTier * 10) + (isRec && !isUtilityChip ? 4 : 0) + (isExplicitAllow ? 2 : 0));
            sawNonDenyChoice++;
          }
        }
      }
      if (sawAuth || sawCompleted) continue;
      if (sawOuterGuardCount >= 2 && !isGeminiConsentCard && !fromDialog) continue;
      nonDenyRanks.sort((a, b) => b - a);
      const isAmbiguousTie = !fromDialog && !hasToolText && nonDenyRanks.length >= 2 && nonDenyRanks[0] === nonDenyRanks[1];
      if (isStrictGeminiCard) {
        let pairedSiblings = false;
        for (const dp of denyParentSet) {
          for (const ap of allowParentSet) {
            if (dp === ap || dp?.parentElement === ap || ap?.parentElement === dp
                || (dp?.parentElement && dp.parentElement === ap?.parentElement)) {
              pairedSiblings = true;
              break;
            }
          }
          if (pairedSiblings) break;
        }
        if (sawDeny && sawAllow && pairedSiblings && !sawOuterGuardCount
            && (isGeminiConsentCard || hasToolText || root.matches?.('[data-test-id*="tool-approval" i], [data-test-id*="confirmation" i], [data-testid="tool-use-approval"]'))) {
          return { found: true };
        }
        if (rootInCooldown) {
          anyInCooldown = true;
          minRecheckMs = Math.min(minRecheckMs, rootRecheckMs);
        }
        continue;
      }
      if (!isAmbiguousTie && sawAllow && ((sawDeny && (dotPage || hasToolText || fromDialog) && (!fromDialog || sawNonDenyChoice >= 1)) || (hasToolText && (sawExplicitAllow || fromDialog)))) {
        return { found: true };
      }
      if (dotPage && !fromDialog && !isAmbiguousTie) {
        const dotPolarChoice = sawDeny && sawNonDenyChoice >= 1
          && (sawAllow || sawRecommended || sawNonChoiceAllow || hasDecisionText || sawNonDenyChoice === 1);
        const dotRecChoice = !sawDeny && sawNonDenyChoice >= 2 && hasDecisionText && sawRecommended;
        if (dotPolarChoice || dotRecChoice) return { found: true };
      }
      if (rootInCooldown) {
        anyInCooldown = true;
        minRecheckMs = Math.min(minRecheckMs, rootRecheckMs);
      }
    }
    if (anyInCooldown) {
      return {
        found: false,
        inCooldown: true,
        recheckAfterMs: Number.isFinite(minRecheckMs) ? Math.max(250, Math.ceil(minRecheckMs) + 50) : 1000,
      };
    }
    return { found: false };
  }

  function trackDotCardNode(node) {
    if (!node) return;
    for (const entry of [...trackedDotCardNodes]) {
      const current = unwrapWeakNode(entry);
      if (!current) {
        trackedDotCardNodes.delete(entry);
      } else if (current === node) {
        return;
      }
    }
    while (trackedDotCardNodes.size >= TRACKED_DOT_CARD_CAP) {
      const oldest = trackedDotCardNodes.values().next().value;
      if (oldest === undefined) break;
      trackedDotCardNodes.delete(oldest);
    }
    trackedDotCardNodes.add(wrapWeakNode(node));
  }

  function pruneTrackedCardTokens(overlayRoots, styleCache) {
    for (const entry of [...trackedDotCardNodes]) {
      const node = unwrapWeakNode(entry);
      if (!node) {
        trackedDotCardNodes.delete(entry);
        continue;
      }
      const isDlg = node?.matches?.(overlaySelector);
      const stillVisible = Boolean(
        node?.isConnected
        && isVisibleNonOverlay(node, { allowOverlay: isDlg, overlayRoots, styleCache })
        && !node.closest?.(sidebarSelector)
        && !closedSignInCardPattern.test(node.textContent || '')
      );
      if (!stillVisible) {
        const prev = dotCardTokenMap.get(node);
        if (prev && prev.visible) {
          dotCardTokenMap.set(node, { ...prev, visible: false });
        }
        trackedDotCardNodes.delete(entry);
      }
    }
    while (trackedDotCardNodes.size > TRACKED_DOT_CARD_CAP) {
      const oldest = trackedDotCardNodes.values().next().value;
      if (oldest === undefined) break;
      trackedDotCardNodes.delete(oldest);
    }
  }

  function resolveCardToken(node, textKey, userCount) {
    const prev = dotCardTokenMap.get(node);
    if (prev && prev.visible === true && prev.textKey === textKey) {
      trackDotCardNode(node);
      return prev.token;
    }
    const token = `card:${userCount}:` + textKey;
    dotCardTokenMap.set(node, { visible: true, textKey, userCount, token });
    trackDotCardNode(node);
    return token;
  }

  function findDotSignInCardToken(overlayRoots, styleCache, scanCache = null) {
    if (!document.body || !isDotPage()) return null;
    pruneTrackedCardTokens(overlayRoots, styleCache);
    const dotPage = isDotPage();
    let cachedUserStats = null;
    const getUserStats = () => {
      if (cachedUserStats) return cachedUserStats;
      const userTurns = dotPage ? getDedupedUserTurns(overlayRoots, scanCache) : [];
      cachedUserStats = {
        lastUserTurn: userTurns.length ? userTurns[userTurns.length - 1] : null,
        userCount: userTurns.length,
      };
      return cachedUserStats;
    };
    if (dotPage) {
      const dialogs = getVisibleDialogs(overlayRoots, styleCache, scanCache);
      for (let i = 0; i < dialogs.length; i++) {
        const dlg = dialogs[i];
        const rawDlgTc = getNodeText(dlg, scanCache);
        if (!dotSignInModalPattern.test(rawDlgTc) && !closedSignInCardPattern.test(rawDlgTc)) continue;
        const dlgText = stripClosedSignInLines((dlg.innerText ?? rawDlgTc).trim());
        if (dlgText && dotSignInModalPattern.test(dlgText) && !captchaPattern.test(dlgText)) {
          const { userCount } = getUserStats();
          return {
            token: resolveCardToken(dlg, dlgText.replace(/\s+/g, ' ').trim().slice(0, 120), userCount),
            isModal: true,
          };
        }
      }
    }
    const handbackPattern = /^(?:give\s+control\s+back|hand\s+(?:control\s+)?back|return\s+control|交回控制权|归还控制权)$/i;
    const controlBtns = getAllControlNodes(scanCache);
    const handbackBtns = [];
    const signInBtns = [];
    const skipTurnSelector = sidebarSelector + ', [hidden], [inert]';
    let firstUserTurn = null;
    const rawUserTurns = getUserTurnNodes(scanCache);
    for (let i = 0; i < rawUserTurns.length; i++) {
      const el = rawUserTurns[i];
      if (el && el.isConnected !== false && !el.closest?.(skipTurnSelector) && !isInOverlay(el, overlayRoots)) {
        firstUserTurn = el;
        break;
      }
    }
    let firstAssistantTurn = null;
    const rawAssistantTurns = getAssistantScanNodes(scanCache);
    for (let i = 0; i < rawAssistantTurns.length; i++) {
      const el = rawAssistantTurns[i];
      if (el && el.isConnected !== false && !el.closest?.(skipTurnSelector) && !isInOverlay(el, overlayRoots)) {
        firstAssistantTurn = el;
        break;
      }
    }
    const firstTurn = firstUserTurn && firstAssistantTurn
      ? (isStrictlyBefore(firstAssistantTurn, firstUserTurn) ? firstAssistantTurn : firstUserTurn)
      : (firstUserTurn || firstAssistantTurn || null);
    const inspectControlBtn = btn => {
      if (!btn?.isConnected || btn.disabled || btn.getAttribute?.('aria-disabled') === 'true' || btn.childElementCount > 4) return;
      if (String(btn.tagName || '').toUpperCase() !== 'BUTTON' && btn.getAttribute?.('role') !== 'button') return;
      const txt = (btn.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt || txt.length > 48) return;
      const isHandback = handbackPattern.test(txt);
      const isSignIn = dotPage && signInButtonPattern.test(txt);
      if (!isHandback && !isSignIn) return;
      if (!isVisibleNonOverlay(btn, { overlayRoots, styleCache })) return;
      if (isHandback) handbackBtns.push({ btn, txt });
      if (isSignIn) signInBtns.push(btn);
    };
    let phaseAEnd = 0;
    for (let i = 0; i < controlBtns.length; i++) {
      const btn = controlBtns[i];
      if (firstTurn) {
        if (btn?.contains?.(firstTurn)) {
          phaseAEnd = i + 1;
          continue;
        }
        if (!isStrictlyBefore(btn, firstTurn)) break;
      }
      phaseAEnd = i + 1;
      inspectControlBtn(btn);
    }
    const lastUserTurnForScan = getLastUserTurn(overlayRoots, scanCache);
    for (let i = controlBtns.length - 1; i >= phaseAEnd; i--) {
      const btn = controlBtns[i];
      if (lastUserTurnForScan && isStrictlyBefore(btn, lastUserTurnForScan)) {
        if (!btn?.contains?.(lastUserTurnForScan)) break;
        continue;
      }
      inspectControlBtn(btn);
    }
    if (handbackBtns.length === 1) {
      return { token: 'handover:' + handbackBtns[0].txt, isModal: false };
    }
    if (!dotPage || !signInBtns.length) return null;
    for (let i = 0; i < signInBtns.length; i++) {
      const btn = signInBtns[i];
      let curr = btn.parentElement;
      for (let depth = 0; depth < 8 && curr && curr !== document.body && curr !== document.documentElement; depth++, curr = curr.parentElement) {
        if (!isVisibleNonOverlay(curr, { overlayRoots, styleCache })) break;
        const rawCurrTc = getNodeText(curr, scanCache);
        if (!rawCurrTc || rawCurrTc.length > 1500) break;
        if (closedSignInCardPattern.test(rawCurrTc)) break;
        if (!signInCardTextPattern.test(rawCurrTc)) continue;
        const rawCurrText = curr.innerText ?? rawCurrTc;
        const cardText = stripClosedSignInLines(rawCurrText).trim();
        if (!cardText || cardText.length > 1500) break;
        if (curr.querySelectorAll('article.message-row, [data-message-author-role], [role="textbox"]').length > 1) break;
        if (closedSignInCardPattern.test(rawCurrText)) break;
        if (signInCardTextPattern.test(cardText) && !captchaPattern.test(cardText)) {
          const { lastUserTurn, userCount } = getUserStats();
          if (lastUserTurn && typeof curr.compareDocumentPosition === 'function' && typeof Node !== 'undefined'
              && (curr.compareDocumentPosition(lastUserTurn) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY))) {
            break;
          }
          return {
            token: resolveCardToken(curr, cardText.replace(/\s+/g, ' ').trim().slice(0, 120), userCount),
            isModal: true,
          };
        }
      }
    }
    return null;
  }

  function hasAnyVisibleControl(selector, overlayRoots, styleCache) {
    const nodes = document.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i++) {
      if (isVisibleNonOverlay(nodes[i], { overlayRoots, styleCache })) return true;
    }
    return false;
  }
  function isStopControlVisible(overlayRoots, styleCache, scanCache = null) {
    if (scanCache && scanCache.stopVisible !== undefined) return scanCache.stopVisible;
    const visible = hasAnyVisibleControl(stopControlSelector, overlayRoots, styleCache);
    if (scanCache) scanCache.stopVisible = visible;
    return visible;
  }

  function isIdleForTakeover(overlayRoots, mainEditor, styleCache, scanCache = null) {
    if (isStopControlVisible(overlayRoots, styleCache, scanCache)) {
      return false;
    }
    const dotPage = isDotPage();
    if (!dotPage) {
      if (hasAnyVisibleControl('.typing-indicator, ' + pauseControlSelector, overlayRoots, styleCache)) {
        return false;
      }
      return true;
    }
    if (!hasAnyVisibleControl('.typing-indicator', overlayRoots, styleCache)) return true;
    const editorEl = mainEditor === undefined ? resolveMainEditor(styleCache).editor : mainEditor;
    const mainComposer = editorEl?.closest?.('[data-composer-root]')
      || editorEl?.closest?.('form')
      || editorEl?.closest?.('[data-composer-body]')
      || editorEl?.closest?.('[data-composer-footer-responsive]')
      || editorEl?.parentElement;
    if (!editorEl
        || !mainComposer
        || mainComposer === document.body
        || mainComposer === document.documentElement
        || isInOverlay(mainComposer, overlayRoots)
        || !isElementVisible(mainComposer, styleCache)) {
      return false;
    }
    const sendBtns = mainComposer.querySelectorAll(takeoverIdleSendSelector);
    for (let i = 0; i < sendBtns.length; i++) {
      const btn = sendBtns[i];
      if (!isElementVisible(btn, styleCache)) continue;
      if (!/\b(?:feedback|cancel|close|attach|upload|search)\b|反馈|取消|关闭|附件|上传|搜索/i.test(
        (btn.textContent || '') + ' ' + (btn.getAttribute?.('aria-label') || '')
      )) {
        return true;
      }
    }
    return false;
  }

  function observeIdleTakeoverPrompt(overlayCtx, styleCache, scanCache = null) {
    if (!document.body || !isDotPage()) return null;
    const { overlayRoots, mainEditor } = overlayCtx;
    const cardToken = findDotSignInCardToken(overlayRoots, styleCache, scanCache);
    if (cardToken) return cardToken;
    if (!isIdleForTakeover(overlayRoots, mainEditor, styleCache, scanCache)) return null;
    const dotPage = isDotPage();
    const assistantTurnSelector = dotPage
      ? '[data-message-author-role="assistant"], article.message-row:not(.self)'
      : '[data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":assistant"][data-chatgpt-search-message-ids]';
    const rawTurns = getAssistantScanNodes(scanCache);
    let last = null;
    let body = null;
    for (let i = rawTurns.length - 1; i >= 0; i--) {
      const turn = rawTurns[i];
      if (!turn?.matches?.(assistantTurnSelector)) continue;
      const cand = turn?.querySelector?.('.message-body') || turn;
      if (isVisibleNonOverlay(cand, { overlayRoots, styleCache })) {
        last = turn;
        body = cand;
        break;
      }
    }
    if (!last || !body) return null;
    const rawTc = getNodeText(body, scanCache).trim();
    if (!rawTc || captchaPattern.test(rawTc)) return null;
    const boundedTc = rawTc.length > 32768 ? rawTc.slice(-32768) : rawTc;
    const toolQuestionTc = /^(?:是否允许我使用工具|可以使用工具吗|(?:may|can) i use (?:the )?tool)[?？]$/i.test(rawTc);
    const hasClosedSignIn = closedSignInCardPattern.test(rawTc)
      || /\bsign[\s-]?in\s+request\s+(?:closed|completed|canceled|cancelled|dismissed|done)/i.test(rawTc);
    if (!toolQuestionTc && !takeoverRequestPattern.test(boundedTc) && !hasClosedSignIn) return null;
    const rawText = (hasClosedSignIn ? (body.innerText ?? rawTc) : rawTc).trim();
    if (!rawText || (hasClosedSignIn && captchaPattern.test(rawText))) return null;
    const text = hasClosedSignIn ? stripClosedSignInLines(rawText).trim() : rawText;
    if (!text) return null;
    const boundedText = text.length > 32768 ? text.slice(-32768) : text;
    const toolQuestion = /^(?:是否允许我使用工具|可以使用工具吗|(?:may|can) i use (?:the )?tool)[?？]$/i.test(text);
    if (toolQuestion && (last.querySelector('button, a, input, [role="button"], [role="option"], [role="radio"], [role="menuitem"], pre, code, blockquote')
        || document.querySelector('[aria-modal="true"], dialog[open], [role="dialog"], [role="alertdialog"]'))) return null;
    if (!toolQuestion && !takeoverRequestPattern.test(boundedText)) return null;
    const lastUserTurn = getLastUserTurn(overlayRoots, scanCache);
    if (lastUserTurn && typeof body.compareDocumentPosition === 'function' && typeof Node !== 'undefined'
        && (body.compareDocumentPosition(lastUserTurn) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY))) {
      return null;
    }
    const msgId = body.getAttribute?.('data-message-id')
      || last.getAttribute?.('data-message-id')
      || last.closest?.('[data-message-id]')?.getAttribute?.('data-message-id')
      || body.getAttribute?.('data-chatgpt-search-message-ids')?.trim?.()?.split?.(/\s+/)?.[0]
      || last.getAttribute?.('data-chatgpt-search-message-ids')?.trim?.()?.split?.(/\s+/)?.[0]
      || body.getAttribute?.('data-testid')
      || last.getAttribute?.('data-testid')
      || last.getAttribute?.('id');
    return {
      token: msgId || (toolQuestion ? 'tool:' + fnv1a32Hex(text) : boundedText.slice(-120).replace(/\s+/g, ' ').trim()),
      isModal: false,
    };
  }

  function getAssistantSnapshot(overlayCtx, styleCache, scanCache = null) {
    if (!document.body) return { latest: null, assistantToken: null, assistantTextLen: 0, agentStreaming: false };
    const { overlayRoots } = overlayCtx;
    const agentStreaming = isStopControlVisible(overlayRoots, styleCache, scanCache)
      || hasAnyVisibleControl('.typing-indicator', overlayRoots, styleCache);
    const rawTurns = getAssistantScanNodes(scanCache);
    let latest = null;
    for (let i = rawTurns.length - 1; i >= 0; i--) {
      const el = rawTurns[i];
      if (isVisibleNonOverlay(el, { overlayRoots, styleCache })) {
        latest = el;
        break;
      }
    }
    const assistantToken = latest ? (getTurnKey(latest) || null) : null;
    const body = latest?.querySelector?.('.message-body') || latest;
    const assistantTextLen = body ? getNodeText(body, scanCache).trim().length : 0;
    return { latest, assistantToken, assistantTextLen, agentStreaming };
  }

  function observeStructuredDecisionCard(overlayCtx, styleCache, scanCache = null) {
    if (!document.body || !(isChatGptHostPage() || isGeminiSite() || isClaudeSite())) return null;
    const { overlayRoots, mainEditor } = overlayCtx;
    const rawComposer = mainEditor?.closest?.('[data-composer-root], input-area-v2, .input-area, fieldset, form[data-chatgpt-composer], form, [data-composer-body]') || mainEditor?.parentElement || null;
    const mainComposer = rawComposer && rawComposer !== document.body && rawComposer !== document.documentElement && rawComposer.tagName !== 'MAIN' ? rawComposer : null;
    const rawTurns = getAssistantScanNodes(scanCache);
    let latestTurn = null;
    for (let i = rawTurns.length - 1; i >= 0; i--) {
      const el = rawTurns[i];
      if (isVisibleNonOverlay(el, { overlayRoots, styleCache })) {
        latestTurn = el;
        break;
      }
    }
    const lastUserTurn = getLastUserTurn(overlayRoots, scanCache);
    if (latestTurn && lastUserTurn && isStrictlyBefore(latestTurn, lastUserTurn)) {
      latestTurn = null;
    }

    const controlSel = 'button, [role="button"], [role="option"], [role="radio"]';
    const excludedRoot = '[data-message-author-role="user"], article[data-turn="user"], article.message-row.self, article.self, user-query, agent-user-query, [data-turn-role="user"], [data-test-id*="user-query" i], [data-test-id*="user-message" i], [data-testid="user-message"], pre, code, nav, header, aside, footer, [role="navigation"], [role="banner"], [data-testid*="sidebar"], message-actions, .response-footer, .message-footer';
    const isMdcDisabled = el => {
      if (!el) return false;
      if (el.classList?.contains?.('mat-mdc-button-disabled') || el.classList?.contains?.('gem-button-disabled')) return true;
      const ancestor = el.closest?.('.mat-mdc-button-disabled, .gem-button-disabled');
      return Boolean(ancestor && (ancestor.classList?.contains?.('mat-mdc-button-disabled') || ancestor.classList?.contains?.('gem-button-disabled')));
    };
    const isElementPointerNone = el => {
      try { return getCachedStyle(el, styleCache)?.pointerEvents === 'none'; } catch { return false; }
    };
    const dotPage = isDotPage();
    const isMdcOrGem = el => isGeminiSite() && Boolean(el?.matches?.('.mdc-button, .mat-mdc-button, .mat-mdc-outlined-button, .mat-mdc-unelevated-button, .mat-mdc-raised-button, gem-button, gem-button button') || el?.closest?.('gem-button, remy-confirmation-card, remy-confirmation-card-v2, [class*="remy-confirmation-card" i], gem-banner, [data-test-id*="tool-approval" i], [data-test-id*="confirmation" i]'));
    const hasCheckSvg = pillEl => {
      const allowTrailingHeuristic = dotPage && !isMdcOrGem(pillEl);
      const svgs = pillEl.querySelectorAll?.('svg') || [];
      for (let s = 0; s < svgs.length; s++) {
        const svg = svgs[s];
        const meta = `${svg.getAttribute?.('class') || ''} ${svg.getAttribute?.('aria-label') || ''} ${svg.getAttribute?.('data-testid') || ''} ${svg.getAttribute?.('data-icon') || ''}`;
        if (/check|tick|selected|done/i.test(meta)) return true;
        if (!allowTrailingHeuristic) continue;
        if (!svg.children?.length) return true;
        if (pillEl.firstElementChild !== svg && pillEl.firstChild && (pillEl.firstChild.compareDocumentPosition?.(svg) & Node.DOCUMENT_POSITION_FOLLOWING)) return true;
      }
      return false;
    };

    const scanCandidateRoot = (scanRoot, turnContext) => {
      if (!scanRoot || !scanRoot.isConnected || scanRoot.closest?.(sidebarSelector) || isInOverlay(scanRoot, overlayRoots)) return null;
      const rawBtns = scanRoot.querySelectorAll?.(controlSel);
      if (!rawBtns || rawBtns.length < 2) return null;
      const candidates = [];
      for (let i = 0; i < rawBtns.length; i++) {
        const btn = rawBtns[i];
        const maxKids = btn?.matches?.('button, [role="button"], gem-button') ? 10 : 4;
        if (!btn?.isConnected || btn.childElementCount > maxKids || btn.closest?.(excludedRoot)) continue;
        if (mainEditor && (btn === mainEditor || mainEditor.contains?.(btn))) continue;
        if (mainComposer && (btn === mainComposer || mainComposer.contains?.(btn))) continue;
        const rawTxt = String(btn.textContent || '');
        if (rawTxt.length > 180) continue;
        let txt = readButtonText(btn);
        if (!txt) txt = String(btn.getAttribute?.('aria-label') || '').trim();
        if (!txt || txt.length > 140 || chromeButtonPattern.test(txt) || OUTER_GUARD_WORDS.test(txt)) continue;
        const badgeNormalized = txt.replace(/[\s✓✔☑→›↗]+$/g, '').replace(/^([A-D1-4])(?=[\u4e00-\u9fa5])/, '$1 ');
        const badgeFree = badgeNormalized.replace(/^(?:\([A-D1-4]\)\s*|[A-D1-4][.):\-、]+\s*|[A-D1-4]\s+(?=[\u4e00-\u9fa5]|[A-Z][a-z]))/, '').trim();
        const core = badgeFree.replace(recommendationSuffixPattern, '').trim();
        if (!core || chromeButtonPattern.test(badgeFree) || OUTER_GUARD_WORDS.test(badgeFree) || utilityChipPattern.test(core)) continue;
        if (!isVisibleNonOverlay(btn, { overlayRoots, styleCache })) continue;
        const completedOrDisabled = Boolean(
          btn.disabled || btn.getAttribute?.('aria-disabled') === 'true' || isMdcDisabled(btn)
          || btn.closest?.('[inert], [aria-disabled="true"]')
          || btn.getAttribute?.('aria-busy') === 'true' || btn.getAttribute?.('data-loading') === 'true'
          || ['aria-checked', 'aria-pressed', 'aria-selected'].some(a => btn.getAttribute?.(a) === 'true')
          || ['checked', 'selected', 'active'].includes(btn.getAttribute?.('data-state'))
          || btn.getAttribute?.('data-selected') === 'true'
          || /[✓✔☑]/.test(rawTxt)
          || isElementPointerNone(btn)
        );
        candidates.push({
          el: btn,
          label: txt,
          normLabel: txt.replace(/\s+/g, ' ').trim().toLowerCase(),
          core,
          badgeFree,
          completedOrDisabled,
          index: candidates.length,
        });
      }
      if (candidates.length < 2) return null;

      const tail = candidates.slice(-16);
      const tried = new Set();
      const groups = [];
      for (let i = tail.length - 1; i >= 1; i--) {
        for (let j = i - 1; j >= 0; j--) {
          let lca = null;
          for (let curr = tail[i].el; curr && curr !== document.body && curr !== document.documentElement && curr.tagName !== 'MAIN'; curr = curr.parentElement) {
            if (curr.contains(tail[j].el)) { lca = curr; break; }
          }
          if (!lca || tried.has(lca) || !scanRoot.contains(lca)) continue;
          tried.add(lca);
          const grpItems = tail.filter(c => lca.contains(c.el));
          if (grpItems.length < 2 || grpItems.length > 4) continue;
          if (lca.querySelectorAll(allTurnRootSelector).length > 1) continue;
          if (isInOverlay(lca, overlayRoots) || lca.closest?.(excludedRoot)) continue;
          groups.push({ container: lca, items: grpItems });
        }
      }
      if (!groups.length) return null;
      groups.sort((a, b) => {
        const endDiff = b.items.at(-1).index - a.items.at(-1).index;
        if (endDiff !== 0) return endDiff;
        if (a.container.contains(b.container)) return 1;
        if (b.container.contains(a.container)) return -1;
        return a.items.length - b.items.length;
      });

      const turnRoot = turnContext || scanRoot;
      const turnText = getNodeText(turnRoot, scanCache).slice(0, 4000);
      const turnKey = getTurnKey(turnRoot);
      for (const grp of groups) {
        if (grp.items.some(c => c.completedOrDisabled)) continue;
        if (grp.items.some(c => hasCheckSvg(c.el)) && grp.items.some(c => (c.el.querySelectorAll?.('svg')?.length || 0) === 0)) continue;
        if (hasAnsweredReplyMarker(turnRoot, grp.container, scanCache)) continue;
        if (grp.container.getAttribute?.('data-agent-continue-choice-clicked') === '1'
            || grp.items.some(c => c.el.getAttribute?.('data-agent-continue-choice-clicked') === '1')) continue;
        if (lastUserTurn && isStrictlyBefore(grp.container, lastUserTurn)) continue;

        const grpText = getNodeText(grp.container, scanCache).slice(0, 4000);
        const scopeText = `${grpText}\n${turnText}`;
        const otherAccountContext = decisionOtherAccountContextPattern.test(scopeText);
        const toolUnavailableContext = decisionToolUnavailablePattern.test(scopeText);
        const hasPromptCue = decisionPromptPattern.test(scopeText) || extendedDecisionPromptPattern.test(scopeText);

        const tagged = grp.items.map(c => {
          const isAuthBtn = !routineNonAuthAuthorizePattern.test(c.core) && (
            /^(?:authorize|re-?authorize|sign\s*in|log\s*in|login|connect\s+account|link\s+account|授权|批准授权|去授权|重新授权|授权登录|去登录|连接账号|关联账号|绑定账号)$/i.test(c.core)
            || ((/\b(?:authoriz(?:e|ation)|grant\s+(?:access|permission)|connect|link)\b|授权|连接|绑定|关联/i.test(c.core)) && oauthKeywordPattern.test(c.core))
          );
          const isWaitDefer = denyOptionRegex.test(c.core) || decisionWaitDeferPattern.test(c.core);
          const isOtherAccountSubmit = decisionOtherAccountOptPattern.test(c.core)
            || (otherAccountContext && !decisionLocalFallbackPattern.test(c.core) && !isWaitDefer
              && /\b(?:current(?:ly)?\s+(?:signed[- ]in|logged[- ]in)?\s*account|this\s+account)\b|(?:当前|这个|该)(?:已登录)?账号/i.test(c.core));
          const isLocalFallback = decisionLocalFallbackPattern.test(c.core);
          const isProductionRelease = highRiskActionOptionPattern.test(c.core) || decisionReleasePattern.test(c.core);
          const isContinueInvestigation = decisionContinueInvPattern.test(c.core);
          const isContinueDev = decisionContinueDevPattern.test(c.core);
          const isTestFixRetry = decisionTestFixRetryPattern.test(c.core);
          return {
            ...c,
            isAuthBtn,
            isWaitDefer,
            isOtherAccountSubmit,
            isLocalFallback,
            isProductionRelease,
            isContinueInvestigation,
            isContinueDev,
            isTestFixRetry,
          };
        });

        const onChatGptHost = isChatGptHostPage();
        if (!onChatGptHost && !hasPromptCue
            && (grp.container.matches?.('action-card') || Boolean(grp.container.closest?.('action-card')))
            && !toolPromptPattern.test(scopeText)) {
          continue;
        }
        const hasOptionMix = tagged.some(t => t.isLocalFallback || (onChatGptHost && t.isWaitDefer) || t.isProductionRelease
          || t.isOtherAccountSubmit || t.isContinueInvestigation || t.isContinueDev || t.isTestFixRetry || t.isAuthBtn);
        if (!hasPromptCue && !hasOptionMix) continue;

        const hasCaptcha = Boolean(getHasGlobalCaptcha(scanCache, styleCache)
          || getHasGlobalChallengeInput(scanCache, styleCache)
          || findVisibleInteractiveChallengeInput(grp.container, styleCache)
          || captchaPattern.test(scopeText));
        const hasOAuth = tagged.some(t => t.isAuthBtn);
        let requestType = 'alternative-choice';
        if (hasCaptcha) requestType = 'captcha-or-2fa';
        else if (hasOAuth) requestType = 'oauth-or-login';
        else if (tagged.some(t => t.isProductionRelease)) requestType = 'release-decision';
        else if (tagged.some(t => t.isOtherAccountSubmit) || (otherAccountContext && !tagged.some(t => t.isLocalFallback || t.isContinueInvestigation))) requestType = 'account-mismatch';
        else if (tagged.some(t => t.isTestFixRetry)) requestType = 'test-fix-retry';
        else if (tagged.some(t => t.isContinueDev)) requestType = 'continue-dev';
        else if (tagged.some(t => t.isContinueInvestigation)) requestType = 'continue-investigation';
        else if (tagged.some(t => t.isLocalFallback) || toolUnavailableContext) requestType = 'fallback-tool';

        const optionCount = grp.items.length;
        const fingerprint = fnv1a32Hex(`${turnKey}|${optionCount}|${grp.items.map(it => it.normLabel).join('|')}`);
        return {
          fingerprint,
          requestType,
          optionCount,
          container: grp.container,
        };
      }
      return null;
    };

    if (latestTurn && !hasAnsweredReplyMarker(latestTurn, latestTurn, scanCache)) {
      const fromLatest = scanCandidateRoot(latestTurn, latestTurn);
      if (fromLatest) return fromLatest;
    }
    const feedNode = latestTurn?.parentElement?.closest?.('main')
      || latestTurn?.parentElement
      || document.querySelector?.('main')
      || document.body;
    const standaloneBtns = feedNode?.querySelectorAll?.(controlSel) || [];
    const triedStandalone = new Set();
    for (let i = standaloneBtns.length - 1; i >= 0 && triedStandalone.size < 12; i--) {
      const btn = standaloneBtns[i];
      if (!btn?.isConnected || btn.closest?.(excludedRoot) || isInOverlay(btn, overlayRoots) || !isVisibleNonOverlay(btn, { overlayRoots, styleCache })) continue;
      if (mainEditor && (btn === mainEditor || mainEditor.contains?.(btn))) continue;
      if (mainComposer && (btn === mainComposer || mainComposer.contains?.(btn))) continue;
      if (lastUserTurn && isStrictlyBefore(btn, lastUserTurn)) break;
      if (latestTurn && isStrictlyBefore(btn, latestTurn)) break;
      let curr = btn.parentElement;
      for (let depth = 0; depth < 6 && curr && curr !== document.body && curr !== document.documentElement && curr.tagName !== 'MAIN'; depth++, curr = curr.parentElement) {
        if (triedStandalone.has(curr) || curr.closest?.(excludedRoot) || isInOverlay(curr, overlayRoots)) break;
        if (getNodeText(curr, scanCache).length > 4000 || curr.querySelectorAll(allTurnRootSelector).length > 1) break;
        if (curr.querySelectorAll(controlSel).length >= 2) {
          triedStandalone.add(curr);
          const fromStandalone = scanCandidateRoot(curr, curr);
          if (fromStandalone) return fromStandalone;
          break;
        }
      }
    }
    return null;
  }

  let scanTimer = null;
  let scanTimerTargetAt = 0;
  let idleScanPending = false;
  let scanEpoch = 0;
  let scanInFlight = false;
  let scanRescheduleQueued = false;
  let activeScanId = 0;
  let lastScanAt = 0;
  let lastScanDurationMs = 0;
  const getMinScanGapMs = (isHidden = (typeof document !== 'undefined' && document.visibilityState === 'hidden')) => {
    const baseGap = isHidden ? (heavyBackgroundPage || hostPressureUntil > Date.now() ? 30000 : 15000) : 2000;
    const maxGap = isHidden ? 60000 : 30000;
    return lastScanDurationMs > 50 ? Math.min(maxGap, Math.max(baseGap, Math.round(lastScanDurationMs * 40))) : baseGap;
  };
  let lastKind = null;
  let lastRoutineApprovalAt = 0;
  let lastRoutineApprovalHandled = false;
  let lastTakeoverAt = 0;
  let lastTakeoverToken = null;
  let lastTakeoverIsModal = false;
  let lastExceptionMaskToken = null;
  let lastExceptionMaskCount = 0;
  let initializationRetryKind = null;
  let lastTakeoverMaskToken = null;
  let lastTakeoverMaskCount = 0;

  function scheduleDialogCheck(delay = 500, bypassMinGap = false) {
    if (tornDown || typeof chrome === 'undefined' || !chrome.runtime?.id) return;
    // The queued callback reads the live DOM and current epoch, including resets.
    if (idleScanPending) return;
    const nowMs = Date.now();
    const isHiddenDoc = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const waitMs = bypassMinGap
      ? Math.max(0, delay)
      : Math.max(delay, lastScanAt > 0 ? (lastScanAt + getMinScanGapMs(isHiddenDoc) - nowMs) : 0);
    if (!bypassMinGap && isHiddenDoc && lastScanAt > 0) {
      const visibleWaitMs = Math.max(delay, lastScanAt + getMinScanGapMs(false) - nowMs);
      if (waitMs > visibleWaitMs) {
        perfScanSkippedHidden = Math.min(Number.MAX_SAFE_INTEGER, perfScanSkippedHidden + 1);
      }
    }
    const targetAt = nowMs + waitMs;
    if (scanTimer !== null) {
      if (targetAt + 25 >= scanTimerTargetAt) return;
      clearScheduledTimer(scanTimer);
      scanTimer = null;
    }
    scanTimerTargetAt = targetAt;
    scanTimer = scheduleTimer(() => {
      scanTimer = null;
      scanTimerTargetAt = 0;
      if (tornDown) return;
      const sinceScroll = Date.now() - lastScrollAt;
      if (sinceScroll < 450) {
        scheduleDialogCheck(450 - sinceScroll + 50);
        return;
      }
      idleScanPending = true;
      scheduleIdle(async () => {
        idleTaskHandle = null;
        idleTaskUsesTimer = false;
        idleScanPending = false;
        if (tornDown || typeof chrome === 'undefined' || !chrome.runtime?.id) return;
        if (scanInFlight) {
          scanRescheduleQueued = true;
          return;
        }
        const afterIdleScroll = Date.now() - lastScrollAt;
        if (afterIdleScroll < 450) {
          scheduleDialogCheck(450 - afterIdleScroll + 50);
          return;
        }
        scanInFlight = true;
        const myScanId = ++activeScanId;
        const scanCtxEpoch = scanEpoch;
        let syncStart = nowPerfMs();
        let syncElapsedMs = 0;
        const pauseSyncClock = () => { syncElapsedMs += Math.max(0, nowPerfMs() - syncStart); };
        const resumeSyncClock = () => { syncStart = nowPerfMs(); };
        try {
          // Classification and overlay checks synchronously read the same DOM.
          // Share computed styles only, never visibility decisions or layout.
          let styleCache = new WeakMap();
          let context = runClassifyDialogContext({ styleCache });
          if (context.recheckAfterMs) scheduleDialogCheck(context.recheckAfterMs);
          const kind = context.safe ? null : context.kind;
          if (!kind) initializationRetryKind = null;
          if (kind !== lastKind) {
            lastKind = kind;
            if (!kind) {
              lastExceptionMaskToken = null;
              lastExceptionMaskCount = 0;
            } else {
              pauseSyncClock();
              const exReply = await safeSendMessage({
                type: 'DIALOG_EXCEPTION',
                kind,
                ...(typeof context?.surface === 'string' ? { surface: context.surface } : {}),
                ...(Array.isArray(context?.evidenceFlags) ? { evidence: context.evidenceFlags } : {}),
                ...(typeof context?.composerPresent === 'boolean' ? { composerPresent: context.composerPresent } : {}),
              });
              resumeSyncClock();
              if (scanCtxEpoch !== scanEpoch || myScanId !== activeScanId) return;
              if (exReply?.initializationPending === true) {
                if (lastKind === kind && initializationRetryKind !== kind) {
                  initializationRetryKind = kind;
                  lastKind = null;
                  scheduleDialogCheck(1500);
                }
              } else if (exReply === null || exReply?.transient === true) {
                if (lastKind === kind) {
                  lastKind = null;
                  scheduleDialogCheck(1500);
                }
              } else if (kind === 'oauth-popup' && exReply?.handled === false) {
                const exTok = String((context.evidenceFlags || []).join('|'));
                if (lastExceptionMaskToken !== exTok) {
                  lastExceptionMaskToken = exTok;
                  lastExceptionMaskCount = 0;
                }
                if (++lastExceptionMaskCount <= 3 && lastKind === kind) {
                  lastKind = null;
                  scheduleDialogCheck(1500);
                }
              }
              styleCache = new WeakMap();
              context = runClassifyDialogContext({ styleCache });
            }
          } else if (!kind) {
            lastExceptionMaskToken = null;
            lastExceptionMaskCount = 0;
          }
          let scanCache = createScanCache();
          let overlayCtx = getOverlayContext(styleCache);
          let notBlockedByAuth = !['session-expired', 'oauth-popup'].includes(context.kind);
          const refreshAfterReply = () => {
            styleCache = new WeakMap();
            context = runClassifyDialogContext({ styleCache });
            notBlockedByAuth = !['session-expired', 'oauth-popup'].includes(context.kind);
            scanCache = createScanCache();
            overlayCtx = getOverlayContext(styleCache);
          };
          let routineHandledThisTick = false;
          if (notBlockedByAuth) {
            const routineCard = hasUnansweredRoutineToolCard(overlayCtx.overlayRoots, styleCache, scanCache);
            if (routineCard.found) {
              const appElapsed = Date.now() - lastRoutineApprovalAt;
              if (appElapsed < 1500) {
                scheduleDialogCheck(1500 - appElapsed);
                if (lastRoutineApprovalHandled) routineHandledThisTick = true;
              } else {
                lastRoutineApprovalAt = Date.now();
                pauseSyncClock();
                const appReply = await safeSendMessage({ type: 'ROUTINE_APPROVAL_OBSERVED' });
                resumeSyncClock();
                if (scanCtxEpoch !== scanEpoch || myScanId !== activeScanId) return;
                const didRoutineAction = appReply?.handled === true && appReply?.approvalAction !== false;
                lastRoutineApprovalHandled = didRoutineAction;
                if (didRoutineAction) routineHandledThisTick = true;
                if (appReply === null || appReply?.transient === true) {
                  scheduleDialogCheck(1500);
                }
                refreshAfterReply();
                if (didRoutineAction && hasUnansweredRoutineToolCard(overlayCtx.overlayRoots, styleCache, scanCache).found) {
                  scheduleDialogCheck(250, true);
                }
              }
            } else if (routineCard.recheckAfterMs) {
              if (routineCard.inCooldown && lastRoutineApprovalHandled) routineHandledThisTick = true;
              scheduleDialogCheck(routineCard.recheckAfterMs);
            }
          }
          if ((isChatGptHostPage() || isGeminiSite() || isClaudeSite()) && activeDecisionObs) {
            const currentDecision = observeStructuredDecisionCard(overlayCtx, styleCache, scanCache);
            const snap = getAssistantSnapshot(overlayCtx, styleCache, scanCache);
            const cardDismissed = !currentDecision || currentDecision.fingerprint !== activeDecisionObs.fingerprint;
            const dismissedEdge = cardDismissed && !activeDecisionObs.reportedDismissed;
            const streamingEdge = snap.agentStreaming && !activeDecisionObs.reportedStreaming;
            const replyAdvancedEdge = (Boolean(snap.assistantToken) && snap.assistantToken !== activeDecisionObs.reportedAdvanceToken)
              || snap.assistantTextLen > activeDecisionObs.reportedAdvanceLen;
            if (dismissedEdge || streamingEdge || replyAdvancedEdge) {
              pauseSyncClock();
              const actReply = await safeSendMessage({
                type: 'AGENT_ACTIVITY_OBSERVED',
                fingerprint: activeDecisionObs.fingerprint,
                cardDismissed,
                agentStreaming: snap.agentStreaming,
                assistantToken: snap.assistantToken,
                assistantTextLen: snap.assistantTextLen,
              });
              resumeSyncClock();
              if (scanCtxEpoch !== scanEpoch || myScanId !== activeScanId) return;
              refreshAfterReply();
              if (actReply === null || actReply?.transient === true) {
                scheduleDialogCheck(1500);
              } else {
                if (cardDismissed) activeDecisionObs.reportedDismissed = true;
                if (snap.agentStreaming) activeDecisionObs.reportedStreaming = true;
                if (snap.assistantToken) activeDecisionObs.reportedAdvanceToken = snap.assistantToken;
                if (snap.assistantTextLen > activeDecisionObs.reportedAdvanceLen) {
                  activeDecisionObs.reportedAdvanceLen = snap.assistantTextLen;
                }
                if (activeDecisionObs.reportedDismissed
                    && (activeDecisionObs.reportedStreaming
                      || activeDecisionObs.reportedAdvanceLen > activeDecisionObs.baselineTextLen
                      || activeDecisionObs.reportedAdvanceToken !== activeDecisionObs.baselineToken)
                    && !snap.agentStreaming) {
                  activeDecisionObs = null;
                }
              }
            }
          }
          let decisionHandledThisTick = false;
          if ((isChatGptHostPage() || isGeminiSite() || isClaudeSite()) && notBlockedByAuth && !routineHandledThisTick) {
            const decisionObs = observeStructuredDecisionCard(overlayCtx, styleCache, scanCache);
            if (decisionObs && !observedDecisionFingerprints.has(decisionObs.fingerprint)) {
              const decElapsed = Date.now() - lastDecisionObservedAt;
              if (decElapsed < 1500) {
                scheduleDialogCheck(1500 - decElapsed);
              } else {
                lastDecisionObservedAt = Date.now();
                if (observedDecisionFingerprints.has(decisionObs.fingerprint)) {
                  observedDecisionFingerprints.delete(decisionObs.fingerprint);
                }
                observedDecisionFingerprints.set(decisionObs.fingerprint, lastDecisionObservedAt);
                while (observedDecisionFingerprints.size > 32) {
                  observedDecisionFingerprints.delete(observedDecisionFingerprints.keys().next().value);
                }
                const snap = getAssistantSnapshot(overlayCtx, styleCache, scanCache);
                activeDecisionObs = {
                  fingerprint: decisionObs.fingerprint,
                  baselineToken: snap.assistantToken,
                  baselineTextLen: snap.assistantTextLen,
                  reportedDismissed: false,
                  reportedStreaming: snap.agentStreaming,
                  reportedAdvanceToken: snap.assistantToken,
                  reportedAdvanceLen: snap.assistantTextLen,
                };
                pauseSyncClock();
                const decReply = await safeSendMessage({
                  type: 'DECISION_CARD_OBSERVED',
                  fingerprint: decisionObs.fingerprint,
                  requestType: decisionObs.requestType,
                  optionCount: decisionObs.optionCount,
                });
                resumeSyncClock();
                if (scanCtxEpoch !== scanEpoch || myScanId !== activeScanId) return;
                refreshAfterReply();
                if (decReply === null || decReply?.transient === true) {
                  observedDecisionFingerprints.delete(decisionObs.fingerprint);
                  scheduleDialogCheck(1500);
                } else if (decReply?.handled === true && decReply?.decisionHandled === true) {
                  decisionHandledThisTick = true;
                }
              }
            }
          }
          if (notBlockedByAuth && !routineHandledThisTick && !decisionHandledThisTick) {
            const takeoverObs = observeIdleTakeoverPrompt(overlayCtx, styleCache, scanCache);
            if (!takeoverObs) {
              if (lastTakeoverToken && (lastTakeoverIsModal || lastTakeoverToken.startsWith('handover:') || lastTakeoverToken.startsWith('card:'))) {
                lastTakeoverToken = null;
              }
              lastTakeoverIsModal = false;
              lastTakeoverMaskToken = null;
              lastTakeoverMaskCount = 0;
            } else if (takeoverObs.token !== lastTakeoverToken) {
              const tkElapsed = Date.now() - lastTakeoverAt;
              if (tkElapsed < 1500) {
                scheduleDialogCheck(1500 - tkElapsed);
              } else {
                lastTakeoverToken = takeoverObs.token;
                lastTakeoverIsModal = Boolean(takeoverObs.isModal);
                lastTakeoverAt = Date.now();
                pauseSyncClock();
                const tkReply = await safeSendMessage({
                  type: 'TAKEOVER_PROMPT_OBSERVED',
                  assistantToken: takeoverObs.token,
                });
                resumeSyncClock();
                if (scanCtxEpoch !== scanEpoch || myScanId !== activeScanId) return;
                if (tkReply === null || tkReply?.transient === true) {
                  if (lastTakeoverToken === takeoverObs.token) {
                    lastTakeoverToken = null;
                    lastTakeoverIsModal = false;
                    scheduleDialogCheck(1500);
                  }
                } else if (tkReply?.handled === false) {
                  if (lastTakeoverMaskToken !== takeoverObs.token) {
                    lastTakeoverMaskToken = takeoverObs.token;
                    lastTakeoverMaskCount = 0;
                  }
                  if (++lastTakeoverMaskCount <= 3 && lastTakeoverToken === takeoverObs.token) {
                    lastTakeoverToken = null;
                    lastTakeoverIsModal = false;
                    scheduleDialogCheck(1500);
                  }
                }
              }
            }
          }
        } catch {
          if (!tornDown) {
            perfScanErrors = Math.min(Number.MAX_SAFE_INTEGER, perfScanErrors + 1);
          }
        } finally {
          pauseSyncClock();
          if (!tornDown && scanCtxEpoch === scanEpoch) {
            lastScanAt = Date.now();
            lastScanDurationMs = syncElapsedMs;
            recordPerfScanDuration(syncElapsedMs);
            maybeEmitPerfSample(lastScanAt);
          }
          scanInFlight = false;
          if (!tornDown && scanRescheduleQueued) {
            scanRescheduleQueued = false;
            scheduleDialogCheck(scanCtxEpoch !== scanEpoch ? 0 : 500);
          }
        }
      }, { timeout: 800 });
    }, waitMs);
  }

  const keepWarmLockName = 'agent-continue-keepwarm-' + ((typeof chrome !== 'undefined' && chrome.runtime?.id) || 'ac') + '-' + Math.random().toString(36).slice(2, 10);
  let keepWarmDesired = false;
  let keepWarmGen = 0;
  let keepWarmRelease = null;
  let keepWarmPending = false;
  let keepWarmPendingGen = 0;
  const hasWebLocks = () => typeof navigator !== 'undefined' && typeof navigator?.locks?.request === 'function';
  const releaseKeepWarmLock = () => {
    keepWarmDesired = false;
    keepWarmGen++;
    const release = keepWarmRelease;
    keepWarmRelease = null;
    if (typeof release === 'function') {
      try { release(); } catch {}
    }
  };
  const acquireKeepWarmLock = () => {
    if (tornDown) return;
    keepWarmDesired = true;
    if (keepWarmRelease || !hasWebLocks()) return;
    if (keepWarmPending && keepWarmPendingGen === keepWarmGen) return;
    const gen = ++keepWarmGen;
    keepWarmPending = true;
    keepWarmPendingGen = gen;
    try {
      const req = navigator.locks.request(
        keepWarmLockName,
        { mode: 'exclusive' },
        () => new Promise(resolve => {
          if (keepWarmPendingGen === gen) keepWarmPending = false;
          if (!keepWarmDesired || tornDown || gen !== keepWarmGen) {
            resolve();
            return;
          }
          keepWarmRelease = () => {
            keepWarmRelease = null;
            resolve();
          };
        })
      );
      if (req && typeof req.catch === 'function') {
        req.catch(() => {
          if (keepWarmPendingGen === gen) keepWarmPending = false;
        });
      }
    } catch {
      if (keepWarmPendingGen === gen) keepWarmPending = false;
    }
  };

  const onRuntimeMessage = (message, _sender, sendResponse) => {
    if (tornDown) return false;
    if (message?.type === 'AC_PERF_PING') {
      try {
        if (message.metricsOnly === true) {
          const until = message.hostPressureUntil;
          const now = Date.now();
          hostPressureUntil = Number.isSafeInteger(until) && until > now && until <= now + 420_000 ? until : 0;
        }
        sendResponse?.({ ok: true, sample: buildPerfPingSample(message.metricsOnly === true) });
      } catch {}
      return false;
    }
    if (message?.type === 'AC_KEEP_WARM') {
      if (message.active === true) {
        acquireKeepWarmLock();
      } else {
        releaseKeepWarmLock();
      }
      try {
        sendResponse?.({
          ok: true,
          keepWarm: keepWarmDesired,
          hasLocks: hasWebLocks(),
        });
      } catch {}
      return false;
    }
    if (message?.type === 'AC_WAKE_PING') {
      if (message.keepWarm === true) {
        acquireKeepWarmLock();
      } else if (message.keepWarm === false) {
        releaseKeepWarmLock();
      }
      try {
        sendResponse?.({
          ok: true,
          awake: true,
          visibilityState: typeof document !== 'undefined' ? document.visibilityState : undefined,
          keepWarm: keepWarmDesired,
        });
      } catch {}
      return false;
    }
    if (message?.type === 'SCAN_DIALOG_CONTEXT') {
      if (message.reset === true) {
        if (scanTimer !== null) {
          clearScheduledTimer(scanTimer);
          scanTimer = null;
        }
        scanTimerTargetAt = 0;
        scanEpoch++;
        lastKind = null;
        lastTakeoverToken = null;
        lastTakeoverIsModal = false;
        lastExceptionMaskToken = null;
        lastExceptionMaskCount = 0;
        initializationRetryKind = null;
        lastTakeoverMaskToken = null;
        lastTakeoverMaskCount = 0;
        lastScanAt = 0;
        lastScanDurationMs = 0;
        heavyBackgroundPage = false;
        hostPressureUntil = 0;
        lastDetailSampleAt = null;
        lastNodeCountAt = null;
        lastRoutineApprovalAt = 0;
        lastRoutineApprovalHandled = false;
        lastTakeoverAt = 0;
        observedDecisionFingerprints.clear();
        lastDecisionObservedAt = 0;
        activeDecisionObs = null;
        for (const entry of trackedDotCardNodes) {
          const node = unwrapWeakNode(entry);
          if (!node) continue;
          const prev = dotCardTokenMap.get(node);
          if (prev && prev.visible) {
            dotCardTokenMap.set(node, { ...prev, visible: false });
          }
        }
        trackedDotCardNodes.clear();
        globalThis.__agentContinueResetDialogTimers?.();
      }
      scheduleDialogCheck(0, true);
      try { sendResponse?.({ ok: true }); } catch {}
    }
    return false;
  };
  let runtimeMessageListenerAttached = false;
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.runtime?.onMessage?.addListener === 'function') {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
      runtimeMessageListenerAttached = true;
      extListeners++;
    }
  } catch {}

  if (typeof MutationObserver !== 'undefined' && document.body) {
    const noiseContainerSelector = '[contenteditable="true"], textarea, #prompt-textarea, rich-textarea, .typing-indicator, [aria-busy="true"], [data-is-streaming="true"], svg, nav, aside, [role="navigation"], [data-testid*="sidebar"]';
    const approvalExemptSelector = `${GEMINI_CONSENT_CARD_SELECTOR}, gem-button, button, [role="button"], [role="dialog"], [role="alertdialog"]`;
    const isExemptNode = node => node?.nodeType === 1
      && Boolean(node.closest?.(approvalExemptSelector) || node.matches?.(approvalExemptSelector) || node.querySelector?.(approvalExemptSelector));
    mutationObserver = new MutationObserver(records => {
      if (tornDown) return;
      if (Array.isArray(records) && records.length > 0) {
        perfMutRecTotal = Math.min(Number.MAX_SAFE_INTEGER, perfMutRecTotal + records.length);
      }
      if (scanInFlight) {
        scanRescheduleQueued = true;
        return;
      }
      // The pending idle callback reads the live DOM; no mutation can advance it.
      if (idleScanPending) return;
      if (scanTimer !== null) {
        const nowMs = Date.now();
        const nextPossibleAt = nowMs + Math.max(500, lastScanAt > 0 ? (lastScanAt + getMinScanGapMs() - nowMs) : 0);
        if (nextPossibleAt + 25 >= scanTimerTargetAt) return;
      }
      // A batch reports the final DOM. Reuse negative target checks only
      // within this callback; each record can still add different nodes.
      const ignoredTargets = records?.length > 1 ? new Set() : null;
      if (Array.isArray(records) && records.length > 0 && records.every(r => {
        const n = r?.target?.nodeType === 3 ? r.target.parentElement : r?.target;
        // Ordinary mutations already require a scan; avoid searching the whole
        // target subtree (often document.body) just to reach that decision.
        if (!ignoredTargets?.has(n)) {
          if (!n?.closest?.(noiseContainerSelector)) return false;
          if (isExemptNode(n)) return false;
          ignoredTargets?.add(n);
        }
        if (r?.addedNodes?.length) {
          for (let i = 0; i < r.addedNodes.length; i++) {
            if (isExemptNode(r.addedNodes[i])) return false;
          }
        }
        return true;
      })) {
        perfMutIgnTotal = Math.min(Number.MAX_SAFE_INTEGER, perfMutIgnTotal + records.length);
        return;
      }
      scheduleDialogCheck();
    });
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['hidden', 'inert', 'open', 'aria-hidden', 'disabled', 'aria-disabled', 'aria-busy', 'aria-label', 'data-testid', 'data-message-id', 'data-chatgpt-search-message-ids', 'data-state', 'data-open', 'data-is-streaming', 'class'],
    });
  }

  let pageHideListenerAttached = false;
  const teardown = () => {
    if (tornDown) return;
    tornDown = true;
    heavyBackgroundPage = false;
    hostPressureUntil = 0;
    lastDetailSampleAt = null;
    lastNodeCountAt = null;
    releaseKeepWarmLock();
    scanEpoch++;
    if (scanTimer !== null) {
      clearScheduledTimer(scanTimer);
      scanTimer = null;
    }
    scanTimerTargetAt = 0;
    cancelPendingIdle();
    idleScanPending = false;
    scanRescheduleQueued = false;
    if (mutationObserver) {
      try { mutationObserver.disconnect(); } catch {}
      mutationObserver = null;
    }
    if (longTaskObserver) {
      try { longTaskObserver.disconnect(); } catch {}
      longTaskObserver = null;
    }
    if (scrollListenersAttached && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      try { window.removeEventListener('scroll', markScrollActive, { capture: true }); } catch {}
      try { window.removeEventListener('wheel', markScrollActive, { capture: true }); } catch {}
      extListeners = Math.max(0, extListeners - 2);
      scrollListenersAttached = false;
    }
    if (pageHideListenerAttached && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      try { window.removeEventListener('pagehide', teardown, { capture: true }); } catch {}
      extListeners = Math.max(0, extListeners - 1);
      pageHideListenerAttached = false;
    }
    if (runtimeMessageListenerAttached && typeof chrome !== 'undefined' && typeof chrome.runtime?.onMessage?.removeListener === 'function') {
      try { chrome.runtime.onMessage.removeListener(onRuntimeMessage); } catch {}
      extListeners = Math.max(0, extListeners - 1);
      runtimeMessageListenerAttached = false;
    }
    extListeners = 0;
    trackedDotCardNodes.clear();
    observedDecisionFingerprints.clear();
    activeDecisionObs = null;
    if (globalThis.__agentContinueContentRuntimeId === runtimeId) {
      delete globalThis.__agentContinueContentRuntimeId;
    }
  };
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', teardown, { capture: true });
      pageHideListenerAttached = true;
      extListeners++;
    }
  } catch {}

  scheduleDialogCheck();
})();
