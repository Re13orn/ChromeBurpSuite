// 简化版 Background Script - 基于demo的两阶段捕获方案
console.log('Chrome Burp Suite: Simple background script starting...');

// 检查API可用性
if (typeof chrome === 'undefined') {
  console.error('Chrome APIs not available');
} else {
  console.log('Chrome APIs available');
  console.log('webRequest:', !!chrome.webRequest);
  console.log('storage:', !!chrome.storage);
  console.log('runtime:', !!chrome.runtime);
}

// 1. 设置一个"暂存区"，用来临时存放请求信息
let pendingRequests = {};
let debuggerMode = false;
let attachedTabs = new Set();

// 拦截状态和队列
let interceptMode = false;
const interceptQueueIds = []; // 拦截请求ID顺序
let interceptId = 0; // 拦截请求的唯一ID
const activeIntercepts = new Map(); // interceptId -> intercept context
const interceptRequestMap = new Map(); // requestId -> interceptId

// 重写规则缓存
let rewriteRules = [];
let rewriteRulesLoaded = false;
let rewriteRulesReady = initializeRewriteRulesStore();
const ALLOWED_RULE_TYPES = new Set([
  'request-header',
  'request-body',
  'request-url',
  'response-header',
  'response-body'
]);
const DEBUG_INTERCEPT_FLOW = true;

// URL 拦截域名规则
let interceptRules = [];
let interceptRulesLoaded = false;
let interceptRulesReady = initializeInterceptRulesStore();

// 历史记录缓存
const HISTORY_LIMIT = 5000;
const MAX_BODY_CHAR_LENGTH = 4000;
const TRUNCATION_NOTICE_PREFIX = '\n\n[Truncated output]';

function sanitizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') {
    return entry;
  }

  const clone = { ...entry };

  truncateStringField(clone, 'requestBody', MAX_BODY_CHAR_LENGTH);
  truncateStringField(clone, 'responseBody', MAX_BODY_CHAR_LENGTH);

  if ('responseBodyRaw' in clone) {
    delete clone.responseBodyRaw;
  }

  return clone;
}

function truncateStringField(target, field, maxChars) {
  if (!target || typeof target !== 'object') return;
  const flagKey = `${field}Truncated`;

  if (target[flagKey]) return;

  const value = target[field];
  if (typeof value !== 'string') return;
  if (value.length <= maxChars) return;

  const truncated = value.slice(0, maxChars);
  const notice = `${TRUNCATION_NOTICE_PREFIX} Original length ${formatCharLength(value.length)}, showing ${formatCharLength(maxChars)}.`;
  target[field] = `${truncated}${notice}`;
  target[flagKey] = true;
}

function formatCharLength(count) {
  if (count >= 1000000) {
    return `${(count / 1000000).toFixed(1)}M chars`;
  }
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1)}k chars`;
  }
  return `${count} chars`;
}
const historyLog = [];
const historyIndex = new Map();
let historyReady = initializeHistoryCache();
const pendingHistoryUpdates = [];
let processingPendingUpdates = false;

function initializeHistoryCache() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ history: [] }, ({ history }) => {
      try {
        if (Array.isArray(history)) {
          const sanitizedHistory = history
            .slice(0, HISTORY_LIMIT)
            .map((entry) => sanitizeHistoryEntry(entry));
          historyLog.splice(0, historyLog.length, ...sanitizedHistory);
          rebuildHistoryIndex();
          persistHistory();
        }
      } catch (error) {
        console.error('Failed to initialize history cache:', error);
      }
      resolve();
    });
  });
}

function rebuildHistoryIndex() {
  historyIndex.clear();
  historyLog.forEach((entry, idx) => {
    if (entry && entry.id) {
      historyIndex.set(entry.id, idx);
    }
  });
}

function persistHistory() {
  const limited = historyLog.length > HISTORY_LIMIT
    ? historyLog.slice(0, HISTORY_LIMIT)
    : historyLog;
  chrome.storage.local.set({ history: limited });
}

function initializeRewriteRulesStore() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ rules: [] }, ({ rules }) => {
      try {
        if (Array.isArray(rules)) {
          rewriteRules = rules
            .map((rule) => normalizeRewriteRule(rule))
            .filter((rule) => rule !== null);
        } else {
          rewriteRules = [];
        }
      } catch (error) {
        console.error('Failed to load rewrite rules:', error);
        rewriteRules = [];
      }
      rewriteRulesLoaded = true;
      refreshDebuggerFetchConfigurations().catch(() => {});
      resolve();
    });
  });
}

function initializeInterceptRulesStore() {
  return new Promise((resolve) => {
    chrome.storage.local.get({ interceptRules: [] }, ({ interceptRules: stored }) => {
      try {
        if (Array.isArray(stored)) {
          interceptRules = stored
            .map((rule) => normalizeInterceptRule(rule))
            .filter((rule) => rule !== null);
        } else {
          interceptRules = [];
        }
      } catch (error) {
        console.error('Failed to load intercept rules:', error);
        interceptRules = [];
      }
      interceptRulesLoaded = true;
      cleanupLegacyDynamicRules();
      refreshDebuggerFetchConfigurations().catch(() => {});
      resolve();
    });
  });
}

function persistInterceptRules() {
  return new Promise((resolve, reject) => {
    const payload = interceptRules.map((rule) => ({
      id: rule.id,
      domain: rule.domain,
      urlPattern: rule.urlPattern,
      pathPattern: rule.pathPattern || ''
    }));
    try {
      chrome.storage.local.set({ interceptRules: payload }, () => {
        const lastError = chrome.runtime?.lastError;
        if (lastError) {
          reject(new Error(lastError.message || String(lastError)));
        } else {
          resolve();
        }
      });
    } catch (error) {
      reject(error);
    }
  });
}

function generateInterceptRuleId() {
  return `int-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeInterceptRule(rule) {
  if (!rule) return null;
  const rawDomain = typeof rule.domain === 'string' ? rule.domain.trim() : '';
  const rawPattern = typeof rule.urlPattern === 'string' ? rule.urlPattern.trim() : '';
  const rawPathInput = typeof rule.pathPattern === 'string' ? rule.pathPattern.trim() : '';

  const sanitizedDomain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();

  const hasExplicitPattern = Boolean(rawPattern && rawPattern.includes('://'));
  const patternComponents = hasExplicitPattern ? extractPatternComponents(rawPattern) : null;

  const scheme = patternComponents?.scheme || '*';
  const hostFromPattern = patternComponents?.host || '';
  const pathFromPattern = patternComponents?.path || '';

  const selectedHost = sanitizedDomain || hostFromPattern;
  const displayDomain = rawDomain || selectedHost;

  const pathPattern = normalizePathPattern(
    rawPathInput ||
      (hasExplicitPattern ? pathFromPattern : rawPattern)
  );
  let urlPattern = '';

  if (hasExplicitPattern) {
    const normalizedExistingPath = normalizePathPattern(pathFromPattern || '');
    const shouldNormalizeExisting = Boolean(pathFromPattern) && normalizedExistingPath !== pathFromPattern;
    const needsRebuild = !pathFromPattern || Boolean(rawPathInput) || shouldNormalizeExisting;
    if (needsRebuild) {
      const hostForPattern = resolveHostForPattern(sanitizedDomain, hostFromPattern);
      urlPattern = `${scheme || '*'}://${hostForPattern}${pathPattern}`;
    } else {
      urlPattern = rawPattern;
    }
  } else if (sanitizedDomain) {
    const hostForPattern = resolveHostForPattern(sanitizedDomain, hostFromPattern);
    urlPattern = `${scheme || '*'}://${hostForPattern}${pathPattern}`;
  } else if (pathPattern) {
    urlPattern = `${scheme || '*'}://*${pathPattern}`;
  } else {
    return null;
  }

  const compiled = buildUrlPatternRegex(urlPattern);
  const pathCompiled = buildPathPatternRegex(pathPattern);

  const hostname = normalizeHostname(selectedHost || extractDomainFromPattern(urlPattern));

  if (!hostname && !compiled) {
    return null;
  }

  return {
    id: rule.id ? String(rule.id) : generateInterceptRuleId(),
    domain: displayDomain || hostname || urlPattern,
    urlPattern,
    pathPattern,
    hostname,
    _compiled: compiled,
    _pathCompiled: pathCompiled
  };
}

function buildUrlPatternRegex(pattern) {
  if (!pattern || typeof pattern !== 'string') return null;
  const source = pattern.trim();
  if (!source) return null;
  const escaped = source.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const wildcardExpanded = escaped.replace(/\*/g, '.*');
  try {
    return new RegExp(`^${wildcardExpanded}$`, 'i');
  } catch (error) {
    console.warn('Failed to compile intercept rule pattern:', pattern, error);
    return null;
  }
}

function extractPatternComponents(pattern) {
  if (!pattern || typeof pattern !== 'string') {
    return { scheme: '*', host: '', path: '' };
  }
  const trimmed = pattern.trim();
  if (!trimmed) {
    return { scheme: '*', host: '', path: '' };
  }
  const delimiter = trimmed.indexOf('://');
  let scheme = '*';
  let remainder = trimmed;
  if (delimiter !== -1) {
    scheme = trimmed.slice(0, delimiter) || '*';
    remainder = trimmed.slice(delimiter + 3);
  }
  const slashIndex = remainder.indexOf('/');
  const host = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  const path = slashIndex === -1 ? '' : remainder.slice(slashIndex);
  return {
    scheme,
    host,
    path
  };
}

function extractDomainFromPattern(pattern) {
  if (!pattern || typeof pattern !== 'string') return '';
  const delimiter = pattern.indexOf('://');
  if (delimiter === -1) {
    return pattern.trim();
  }
  const remainder = pattern.slice(delimiter + 3);
  const slashIndex = remainder.indexOf('/');
  const hostPart = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
  return hostPart.replace(/^\*\./, '');
}

function normalizeHostname(hostname) {
  if (!hostname || typeof hostname !== 'string') return '';
  const trimmed = hostname.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed === '*' || trimmed === '*.*') {
    return '';
  }
  return trimmed.replace(/^\*\./, '');
}

function normalizePathPattern(path) {
  if (!path || typeof path !== 'string') {
    return '/*';
  }
  let normalized = path.trim();
  if (!normalized) {
    return '/*';
  }
  if (normalized === '*') {
    return '/*';
  }
  if (!normalized.startsWith('/')) {
    normalized = `/${normalized}`;
  }
  if (normalized === '/') {
    return '/*';
  }
  if (!normalized.includes('*')) {
    normalized = normalized.endsWith('*') ? normalized : `${normalized}*`;
  }
  return normalized;
}

function resolveHostForPattern(sanitizedDomain, patternHost) {
  const trimmedDomain = typeof sanitizedDomain === 'string' ? sanitizedDomain.trim() : '';
  const trimmedPatternHost = typeof patternHost === 'string' ? patternHost.trim() : '';
  if (trimmedDomain) {
    return trimmedDomain.replace(/^\*+\./, '');
  }
  if (trimmedPatternHost.startsWith('*.')) {
    return trimmedPatternHost;
  }
  if (trimmedPatternHost) {
    return trimmedPatternHost.replace(/^\*+\./, '');
  }
  return '*';
}

function buildPathPatternRegex(pattern) {
  if (!pattern || typeof pattern !== 'string') {
    return null;
  }
  const source = pattern.trim();
  if (!source) return null;
  const escaped = source.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const wildcardExpanded = escaped.replace(/\*/g, '.*');
  try {
    return new RegExp(`^${wildcardExpanded}$`, 'i');
  } catch (error) {
    console.warn('Failed to compile intercept path pattern:', pattern, error);
    return null;
  }
}

function matchesInterceptRule(url, rule) {
  if (!rule || !url) return false;
  if (rule._compiled && rule._compiled.test(url)) {
    return true;
  }
  if (rule.hostname) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      if (host === rule.hostname || host.endsWith(`.${rule.hostname}`)) {
        if (!rule._pathCompiled) {
          return true;
        }
        const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
        return rule._pathCompiled.test(path);
      }
    } catch (error) {
      if (!rule._pathCompiled) {
        return url.includes(rule.hostname);
      }
      const start = url.indexOf('://');
      const pathIndex = start === -1 ? url.indexOf('/') : url.indexOf('/', start + 3);
      const path = pathIndex === -1 ? '/' : url.slice(pathIndex);
      return url.includes(rule.hostname) && rule._pathCompiled.test(path);
    }
  }
  return false;
}

function matchesInterceptScope(url) {
  if (!url) return false;
  if (!interceptMode) {
    return true;
  }
  if (!interceptRulesLoaded) {
    return true;
  }
  if (!interceptRules.length) {
    return true;
  }
  return interceptRules.some((rule) => matchesInterceptRule(url, rule));
}

function cloneInterceptRule(rule) {
  if (!rule) return null;
  return {
    id: rule.id,
    domain: rule.domain,
    urlPattern: rule.urlPattern,
    pathPattern: rule.pathPattern || '/*'
  };
}

async function addInterceptRuleEntry({ domain, urlPattern }) {
  const normalized = normalizeInterceptRule({ domain, urlPattern });
  if (!normalized) {
    throw new Error('Invalid domain or pattern. 示例: api.example.com 或 *://*.example.com/*');
  }
  const targetHostname = (normalized.hostname || '').toLowerCase();
  const targetPath = normalized.pathPattern || '/*';
  const exists = interceptRules.some((rule) => {
    const ruleHostname = (rule.hostname || '').toLowerCase();
    const rulePath = rule.pathPattern || '/*';
    if (rule.urlPattern === normalized.urlPattern) {
      return true;
    }
    if (ruleHostname === targetHostname && rulePath === targetPath) {
      return true;
    }
    if (!ruleHostname && !targetHostname && rulePath === targetPath) {
      return true;
    }
    return false;
  });
  if (exists) {
    throw new Error('Rule already exists');
  }
  interceptRules = [normalized, ...interceptRules];
  await persistInterceptRules();
  broadcastInterceptRulesUpdated();
  refreshDebuggerFetchConfigurations().catch(() => {});
  return cloneInterceptRule(normalized);
}

async function removeInterceptRuleEntry(ruleId) {
  const targetId = String(ruleId);
  const index = interceptRules.findIndex((rule) => rule.id === targetId);
  if (index === -1) {
    throw new Error('Rule not found');
  }
  const [removed] = interceptRules.splice(index, 1);
  await persistInterceptRules();
  broadcastInterceptRulesUpdated();
  refreshDebuggerFetchConfigurations().catch(() => {});
  return cloneInterceptRule(removed);
}

function broadcastInterceptRulesUpdated() {
  sendToDevtools('intercept-rules-updated', {
    rules: interceptRules.map((rule) => cloneInterceptRule(rule))
  });
}

function cleanupLegacyDynamicRules() {
  const api = chrome?.declarativeNetRequest;
  if (!api || typeof api.getDynamicRules !== 'function') {
    return;
  }

  try {
    const result = api.getDynamicRules();
    if (result && typeof result.then === 'function') {
      result
        .then((rules) => removeLegacyDynamicRules(rules))
        .catch(() => {});
    } else {
      api.getDynamicRules((rules) => removeLegacyDynamicRules(rules));
    }
  } catch (error) {
    console.warn('Failed to query legacy dynamic rules:', error);
  }
}

function removeLegacyDynamicRules(rules) {
  if (!Array.isArray(rules) || !rules.length) {
    return;
  }
  const api = chrome?.declarativeNetRequest;
  if (!api || typeof api.updateDynamicRules !== 'function') {
    return;
  }
  const legacy = rules.filter((rule) => rule?.action?.redirect?.extensionPath === '/intercept-handler.html');
  if (!legacy.length) {
    return;
  }
  const ids = legacy
    .map((rule) => rule?.id)
    .filter((id) => typeof id === 'number');
  if (!ids.length) {
    return;
  }
  try {
    const updateResult = api.updateDynamicRules({ removeRuleIds: ids });
    if (updateResult && typeof updateResult.catch === 'function') {
      updateResult.catch(() => {});
    }
  } catch (error) {
    console.warn('Failed to remove legacy dynamic rules:', error);
  }
}

function broadcastHistoryUpdate(entry) {
  if (!entry) return;
  chrome.runtime.sendMessage({
    action: 'history-updated',
    data: { request: entry },
    timestamp: Date.now()
  }).catch(() => {});
}

function recordHistoryEntry(entry) {
  historyReady.then(() => {
    const sanitized = sanitizeHistoryEntry(entry);
    historyLog.unshift(sanitized);
    if (historyLog.length > HISTORY_LIMIT) {
      historyLog.splice(HISTORY_LIMIT);
    }
    rebuildHistoryIndex();
    persistHistory();
    broadcastHistoryUpdate(sanitized);
    applyPendingHistoryUpdates();
  });
}

async function mergeHistoryEntry(descriptor, updates, options = {}) {
  const { queueIfMissing = false } = options;
  await historyReady;

  let index = descriptor.id ? historyIndex.get(descriptor.id) : undefined;
  if (index === undefined && typeof descriptor.fallback === 'function') {
    index = historyLog.findIndex(descriptor.fallback);
  }

  if (index === undefined || index === -1) {
    if (queueIfMissing) {
      pendingHistoryUpdates.push({ descriptor, updates });
    } else {
      console.debug('History entry not found for update', { descriptor, updates });
    }
    return false;
  }

  historyLog[index] = {
    ...historyLog[index],
    ...updates
  };

  historyLog[index] = sanitizeHistoryEntry(historyLog[index]);
  persistHistory();
  broadcastHistoryUpdate(historyLog[index]);
  applyPendingHistoryUpdates();
  return true;
}

async function applyPendingHistoryUpdates() {
  if (processingPendingUpdates || pendingHistoryUpdates.length === 0) return;
  processingPendingUpdates = true;

  try {
    for (let i = 0; i < pendingHistoryUpdates.length; ) {
      const item = pendingHistoryUpdates[i];
      const applied = await mergeHistoryEntry(item.descriptor, item.updates, { queueIfMissing: false });
      if (applied) {
        pendingHistoryUpdates.splice(i, 1);
      } else {
        i += 1;
      }
    }
  } finally {
    processingPendingUpdates = false;
  }
}

function clearHistoryCache() {
  historyReady = historyReady.then(() => {
    historyLog.length = 0;
    historyIndex.clear();
    pendingHistoryUpdates.length = 0;
    return new Promise((resolve) => {
      chrome.storage.local.set({ history: [] }, resolve);
    });
  });
  return historyReady;
}

// 过滤函数
function shouldCapture(details) {
  const url = details.url;
  
  // 跳过 Chrome 内部请求
  if (url.startsWith('chrome://') || 
      url.startsWith('chrome-extension://') ||
      url.startsWith('moz-extension://') ||
      url.startsWith('data:')) {
    return false;
  }

  return true;
}

function notifyInterceptedRequest(requestData) {
  // 通过消息传递通知所有连接的DevTools面板
  chrome.runtime.sendMessage({
    action: 'request-intercepted',
    request: requestData
  }).catch(() => {
    // 忽略没有监听器的错误
  });
}

function sendToDevtools(action, payload) {
  if (!action || !chrome?.runtime?.sendMessage) return;
  try {
    chrome.runtime
      .sendMessage({
        action,
        data: payload,
        timestamp: Date.now()
      })
      .catch(() => {});
  } catch (error) {
    console.warn('Failed to send message to DevTools:', error);
  }
}

function broadcastRewriteRulesUpdated() {
  if (!rewriteRulesLoaded) return;

  let interceptsMutated = false;
  activeIntercepts.forEach((context) => {
    if (!context) return;
    const result = applyRewriteRulesToRequestContext(context);
    if (result?.mutated) {
      interceptsMutated = true;
    }
  });

  sendToDevtools('rewrite-rules-updated', {
    rules: rewriteRules.map((rule) => cloneRewriteRule(rule)),
    interceptsUpdated: interceptsMutated
  });
}

function persistRewriteRules() {
  return new Promise((resolve, reject) => {
    try {
      chrome.storage.local.set({ rules: rewriteRules }, () => {
        const lastError = chrome.runtime?.lastError;
        if (lastError) {
          reject(new Error(lastError.message || String(lastError)));
        } else {
          resolve();
        }
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function addRewriteRule(ruleInput) {
  await rewriteRulesReady;
  const normalized = normalizeRewriteRule(ruleInput);
  if (!normalized) {
    throw new Error('Invalid rewrite rule');
  }

  validateRewriteRule(normalized);

  rewriteRules = [normalized, ...rewriteRules.filter((rule) => rule.id !== normalized.id)];
  await persistRewriteRules();
  broadcastRewriteRulesUpdated();
  await refreshDebuggerFetchConfigurations();
  return normalized;
}

async function removeRewriteRule(ruleId) {
  await rewriteRulesReady;
  const before = rewriteRules.length;
  rewriteRules = rewriteRules.filter((rule) => rule.id !== ruleId);
  if (rewriteRules.length === before) {
    throw new Error('Rule not found');
  }
  await persistRewriteRules();
  broadcastRewriteRulesUpdated();
  await refreshDebuggerFetchConfigurations();
  return true;
}

// 解码请求体
function decodeRequestBody(requestBody) {
  if (!requestBody || !requestBody.raw || requestBody.raw.length === 0) {
    return null;
  }

  try {
    // 简单的字符串解码（参考demo）
    const body = decodeURIComponent(String.fromCharCode.apply(null,
      new Uint8Array(requestBody.raw[0].bytes)
    ));
    return body;
  } catch (error) {
    console.warn('Failed to decode request body:', error);
    return '[Binary data - unable to decode]';
  }
}

// 基本的请求监听
if (chrome.webRequest) {
  try {
    // 2. 第一个监听器：捕获请求体和方法 (Method & Body)
    chrome.webRequest.onBeforeRequest.addListener(
      (details) => {
        if (!shouldCapture(details)) {
          return;
        }

        // 使用 requestId 作为唯一标识，存入暂存区
        const requestData = {
          id: details.requestId,
          method: details.method,
          url: details.url,
          timestamp: Date.now(),
          type: details.type,
          tabId: details.tabId,
          initiator: details.initiator,
          status: 'pending'
        };

        // 如果存在请求体，也一并存入
        if (details.requestBody) {
          requestData.requestBody = decodeRequestBody(details.requestBody);
        }

        pendingRequests[details.requestId] = requestData;

        console.log('Request captured (stage 1):', details.method, details.url);
      },
      { urls: ["<all_urls>"] },
      ["requestBody"]
    );

    // 3. 第二个监听器：捕获请求头 (Headers) 并合并数据
    chrome.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        // 根据 requestId 在暂存区里查找
        const pendingReq = pendingRequests[details.requestId];

        // 如果找到了对应的请求（这很重要，确保是同一个请求）
        if (pendingReq) {
          // 把这次捕获到的 headers 添加进去
          pendingReq.requestHeaders = details.requestHeaders;

          // 信息完整了，调用保存函数
          saveCompleteRequest(pendingReq);

          // 从暂存区删除，完成任务，节省内存
          delete pendingRequests[details.requestId];
          
          console.log('Request completed (stage 2):', pendingReq.url);
        }
      },
      { urls: ["<all_urls>"] },
      ["requestHeaders"]
    );

    // 4. 捕获响应头和状态码
    chrome.webRequest.onHeadersReceived.addListener(
      (details) => {
        if (!shouldCapture(details)) {
          return;
        }

        // 更新历史记录中的响应信息
        updateRequestResponse(details.requestId, details.url, {
          statusCode: details.statusCode,
          statusLine: details.statusLine,
          responseHeaders: details.responseHeaders,
          responseTime: Date.now()
        });
      },
      { urls: ["<all_urls>"] },
      ["responseHeaders"]
    );

    console.log('Enhanced request listeners added');
  } catch (error) {
    console.error('Failed to add request listeners:', error);
  }
} else {
  console.error('webRequest API not available');
}

// 4. 保存完整请求的函数（基于demo但适配我们的数据结构）
function saveCompleteRequest(fullRequest) {
  recordHistoryEntry(fullRequest);
}

// 更新请求的响应信息
function updateRequestResponse(requestId, url, responseInfo) {
  if (responseInfo && responseInfo.responseHeaders) {
    const rewritten = applyResponseHeaderRewriteRules(responseInfo.responseHeaders);
    if (rewritten.changed) {
      responseInfo.responseHeaders = rewritten.headers;
    }

    const lengthHeader = getHeaderValueFromObject(responseInfo.responseHeaders, 'content-length');
    const parsedLength = lengthHeader ? Number(lengthHeader) : NaN;
    if (!Number.isNaN(parsedLength)) {
      responseInfo.responseLength = parsedLength;
    }
  }

  mergeHistoryEntry(
    {
      id: requestId,
      fallback: (entry) => entry && entry.url === url
    },
    {
      ...responseInfo,
      status: 'completed'
    },
    { queueIfMissing: true }
  ).catch(() => {});
}

async function updateHistoryFromNetwork({ requestId, url, method, status, mimeType, body, encoding, headers }) {
  if (!body) return false;
  await historyReady;

  let existingIndex = requestId ? historyIndex.get(requestId) : undefined;
  if ((existingIndex === undefined || existingIndex === -1) && url) {
    existingIndex = historyLog.findIndex((entry) => entry && entry.url === url && (!method || entry.method === method));
  }

  if (existingIndex !== undefined && existingIndex !== -1) {
    const entry = historyLog[existingIndex];
    if (entry?.responseBody && entry.responseBody.length) {
      return false;
    }
  }

  const headerEntries = normalizeHeadersArray(headers);
  const updates = {
    responseBody: body,
    responseBodyEncoding: encoding || 'text',
    responseMimeType: mimeType || '',
    responseHeaders: headerEntries.length ? headerEntries : undefined
  };

  if (Number.isFinite(status)) {
    updates.statusCode = status;
  }

  if (body) {
    updates.responseLength = computeByteLength(body);
  }

  const descriptor = {
    id: requestId,
    fallback: (entry) => entry && entry.url === url && (!method || entry.method === method)
  };

  const applied = await mergeHistoryEntry(descriptor, updates, { queueIfMissing: true });
  return applied;
}

// 简单的消息处理
if (chrome.runtime) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    console.log('Message received:', message);

    switch (message?.action) {
      case 'get-history':
        historyReady.then(() => {
          sendResponse({ history: historyLog });
        });
        return true;
      case 'clear-history':
        clearHistoryCache().then(() => {
          sendResponse({ success: true });
        });
        return true;
      case 'ping':
        sendResponse({ success: true, timestamp: Date.now() });
        return true;
      case 'toggle-debugger-mode':
        toggleDebuggerMode(Boolean(message.enabled), message.tabId).then(sendResponse);
        return true;
      case 'get-debugger-status':
        sendResponse({ debuggerMode, attachedTabs: Array.from(attachedTabs) });
        return true;
      case 'toggle-intercept':
        setInterceptMode(Boolean(message.enabled), message.tabId).then(sendResponse);
        return true;
      case 'get-intercepted-requests':
        rewriteRulesReady
          .catch(() => {})
          .finally(() => {
            const requests = interceptQueueIds
              .map((id) => activeIntercepts.get(id))
              .filter((context) => !!context)
              .map((context) => serializeInterceptForClient(context));

            sendResponse({
              requests,
              interceptMode,
              debuggerMode,
              queueLength: requests.length,
              rewriteActive: hasRequestRewriteRules()
            });
          });
        return true;
      case 'add-rule':
        addRewriteRule(message.rule)
          .then((rule) => sendResponse({ success: true, rule }))
          .catch((error) => sendResponse({ success: false, error: error.message }));
        return true;
      case 'remove-rule':
        removeRewriteRule(message.ruleId)
          .then((removed) => sendResponse({ success: true, removed }))
          .catch((error) => sendResponse({ success: false, error: error.message }));
        return true;
      case 'get-rules':
        rewriteRulesReady.then(() => {
          sendResponse({ rules: rewriteRules.map(cloneRewriteRule) });
        }).catch((error) => {
          sendResponse({ success: false, error: error.message });
        });
        return true;
      case 'forward-request':
        resolveIntercept(message.interceptId, {
          mode: 'continue',
          override: message.override
        }).then(sendResponse);
        return true;
      case 'drop-request':
        resolveIntercept(message.interceptId, { mode: 'fail' }).then(sendResponse);
        return true;
      case 'add-intercept-rule': {
        const { domain, urlPattern } = message;
        interceptRulesReady
          .then(() => addInterceptRuleEntry({ domain, urlPattern }))
          .then((rule) => {
            console.log('🚨 Added intercept scope rule for:', rule.domain);
            sendResponse({ success: true, rule });
          })
          .catch((error) => {
            console.error('Failed to add intercept rule:', error);
            sendResponse({ success: false, error: error.message || String(error) });
          });
        return true;
      }
      case 'remove-intercept-rule': {
        const { ruleId } = message;
        interceptRulesReady
          .then(() => removeInterceptRuleEntry(ruleId))
          .then((removed) => {
            console.log('🚨 Removed intercept scope rule:', ruleId);
            sendResponse({ success: true, removed });
          })
          .catch((error) => {
            sendResponse({ success: false, error: error.message || String(error) });
          });
        return true;
      }
      case 'get-intercept-rules':
        interceptRulesReady
          .then(() => {
            sendResponse({
              rules: interceptRules.map((rule) => cloneInterceptRule(rule))
            });
          })
          .catch((error) => {
            sendResponse({ success: false, error: error.message || String(error) });
          });
        return true;
      case 'network-response-body': {
        const payload = {
          requestId: message.requestId,
          url: message.url,
          method: message.method,
          status: message.status,
          mimeType: message.mimeType,
          body: message.body,
          encoding: message.encoding,
          headers: message.headers
        };
        updateHistoryFromNetwork(payload)
          .then((applied) => sendResponse({ success: applied }))
          .catch((error) => sendResponse({ success: false, error: error.message || String(error) }));
        return true;
      }
      case 'repeat-request':
        repeatCapturedRequest(message.requestData).then(sendResponse);
        return true;
      case 'send-modified-request':
        repeatModifiedRequest(message).then(sendResponse);
        return true;
      default:
        sendResponse({ error: '未知消息类型' });
        return true;
    }
  });
}

function serializeInterceptForClient(entry) {
  if (!entry) return null;
  const originalHeaders = normalizeHeadersArray(entry.originalRequestHeaders);
  const currentHeaders = normalizeHeadersArray(entry.requestHeaders);
  return {
    interceptId: entry.interceptId,
    url: entry.url,
    method: entry.method,
    requestHeaders: currentHeaders,
    requestBody: entry.requestBody ?? '',
    originalRequestHeaders: originalHeaders,
    originalRequestBody: entry.originalRequestBody ?? '',
    timestamp: entry.timestamp,
    resourceType: entry.resourceType,
    status: entry.status || 'intercepted',
    rewriteApplied: Boolean(entry.rewriteInfo?.applied || entry.autoOverride),
    rewriteInfo: entry.rewriteInfo || null
  };
}

async function toggleDebuggerMode(enabled, preferredTabId) {
  debuggerMode = enabled;

  if (enabled) {
    const tabId = preferredTabId ?? (await getActiveTabId());
    if (!tabId) {
      debuggerMode = false;
      return { success: false, debuggerMode, error: 'No active tab found' };
    }

    if (!attachedTabs.has(tabId)) {
      const attached = await enableDebuggerMode(tabId);
      if (!attached) {
        debuggerMode = false;
        return { success: false, debuggerMode, error: 'Failed to attach debugger' };
      }
    }

    await refreshDebuggerFetchConfigurations();

    return {
      success: true,
      debuggerMode,
      warning: 'Debugger attached - you will see a debugging banner'
    };
  }

  await releaseAllIntercepts({ mode: 'continue', reason: 'debugger-disabled' });
  interceptMode = false;
  interceptQueueIds.length = 0;
  const detachPromises = Array.from(attachedTabs).map((tabId) => disableDebuggerMode(tabId));
  await Promise.all(detachPromises);
  return { success: true, debuggerMode };
}

async function setInterceptMode(enabled, preferredTabId) {
  if (!enabled) {
    interceptMode = false;
    await releaseAllIntercepts({ mode: 'continue', reason: 'intercept-disabled' });
    interceptQueueIds.length = 0;
    await refreshDebuggerFetchConfigurations();
    return { success: true, interceptMode, queueLength: 0 };
  }

  interceptMode = true;
  let warning;
  if (!debuggerMode || attachedTabs.size === 0) {
    const result = await toggleDebuggerMode(true, preferredTabId);
    if (!result.success) {
      interceptMode = false;
      return { ...result, interceptMode };
    }
    warning = result.warning;
  } else {
    await refreshDebuggerFetchConfigurations();
  }

  return {
    success: true,
    interceptMode,
    debuggerMode,
    queueLength: interceptQueueIds.length,
    warning
  };
}

async function getActiveTabId() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs && tabs.length ? tabs[0].id : null);
    });
  });
}

async function refreshDebuggerFetchConfigurations() {
  const tasks = Array.from(attachedTabs).map((tabId) => updateFetchPatternsForTab(tabId));
  await Promise.all(tasks);
}

async function updateFetchPatternsForTab(tabId) {
  if (!tabId || !attachedTabs.has(tabId)) return;
  const patterns = buildFetchPatterns();
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.disable');
  } catch (error) {
    // ignore
  }

  if (!patterns.length) {
    return;
  }

  try {
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.enable', { patterns });
  } catch (error) {
    console.warn('Fetch.enable failed:', error);
  }
}

function buildFetchPatterns() {
  const patterns = [
    { urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
    { urlPattern: '*', resourceType: 'XHR', requestStage: 'Response' },
    { urlPattern: '*', resourceType: 'Fetch', requestStage: 'Response' },
    { urlPattern: '*', resourceType: 'Script', requestStage: 'Response' },
    { urlPattern: '*', resourceType: 'Other', requestStage: 'Response' }
  ];

  if (!(interceptMode || hasRequestRewriteRules())) {
    return patterns;
  }

  const scopePatterns = new Set();

  if (hasRequestRewriteRules()) {
    scopePatterns.add('*');
  }

  if (interceptMode) {
    if (interceptRulesLoaded && interceptRules.length) {
      interceptRules.forEach((rule) => {
        if (rule?.urlPattern) {
          scopePatterns.add(rule.urlPattern);
        }
      });
    } else {
      scopePatterns.add('*');
    }
  }

  if (!scopePatterns.size) {
    scopePatterns.add('*');
  }

  const interceptTypes = ['Document', 'XHR', 'Fetch', 'Script', 'Other'];
  interceptTypes.forEach((resourceType) => {
    scopePatterns.forEach((patternValue) => {
      patterns.push({
        urlPattern: patternValue || '*',
        resourceType,
        requestStage: 'Request'
      });
    });
  });

  return patterns;
}

async function releaseAllIntercepts({ mode = 'continue', reason } = {}) {
  const ids = Array.from(activeIntercepts.keys());
  for (const id of ids) {
    try {
      await resolveIntercept(id, { mode, silent: true });
    } catch (error) {
      console.warn('Failed to release intercept', id, error);
    }
  }
  interceptQueueIds.length = 0;
  if (reason) {
    console.log('Intercepts released:', reason);
  }
}

async function resolveIntercept(interceptId, { mode = 'continue', override, silent } = {}) {
  const context = activeIntercepts.get(interceptId);
  if (!context) {
    return { success: false, error: 'Request not found' };
  }

  const { tabId, requestId } = context;
  try {
    if (mode === 'continue') {
      const params = { requestId };
      const effectiveOverride = buildEffectiveOverride(context, override);

      if (effectiveOverride && effectiveOverride !== context.autoOverride) {
        context.autoOverride = effectiveOverride;
      }

      if (effectiveOverride?.url) params.url = effectiveOverride.url;
      if (effectiveOverride?.method) params.method = effectiveOverride.method;

      const continueHeaders = convertHeadersToDebugger(effectiveOverride?.headers);
      if (continueHeaders && continueHeaders.length) {
        params.headers = continueHeaders;
      }

      if (effectiveOverride?.postData !== undefined) {
        const methodUpper = String(context.method || '').toUpperCase();
        if (!['GET', 'HEAD'].includes(methodUpper)) {
          params.postData = effectiveOverride.postData;
        }
      }

      await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', params);
    } else if (mode === 'fail') {
      await chrome.debugger.sendCommand(
        { tabId },
        'Fetch.failRequest',
        { requestId, errorReason: 'Aborted' }
      );
    } else {
      throw new Error(`Unknown intercept resolution mode: ${mode}`);
    }
  } catch (error) {
    console.error('Failed to resolve intercept:', interceptId, error);
    if (!silent) {
      return { success: false, error: error.message || String(error) };
    }
  }

  const view = serializeInterceptForClient(context);
  removeInterceptFromState(interceptId);

  if (silent) {
    return { success: true };
  }

  if (mode === 'continue') {
    console.log('✅ Request forwarded:', context.url);
    return { success: true, forwarded: view };
  }

  console.log('❌ Request dropped:', context.url);
  return { success: true, dropped: view };
}

function removeInterceptFromState(interceptId) {
  const context = activeIntercepts.get(interceptId);
  if (!context) return;

  activeIntercepts.delete(interceptId);
  interceptRequestMap.delete(context.requestId);

  const index = interceptQueueIds.indexOf(interceptId);
  if (index !== -1) {
    interceptQueueIds.splice(index, 1);
  }
}

function convertDebuggerHeadersToArray(headers) {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    return headers
      .filter((header) => header?.name)
      .map((header) => ({ name: header.name, value: header.value ?? '' }));
  }
  const result = [];
  Object.entries(headers || {}).forEach(([name, value]) => {
    if (Array.isArray(value)) {
      value.forEach((item) => {
        result.push({ name, value: String(item) });
      });
    } else {
      result.push({ name, value: value != null ? String(value) : '' });
    }
  });
  return result;
}

function normalizeDebuggerRequestBody(request) {
  if (!request) return '';
  if (typeof request.postData === 'string') {
    return request.postData;
  }
  if (request.postData && typeof request.postData === 'object') {
    try {
      return JSON.stringify(request.postData);
    } catch {
      return String(request.postData);
    }
  }
  return '';
}

function shouldQueueDebuggerIntercept(params) {
  if (!interceptMode) return false;
  if (!params || !params.request) return false;

  const url = params.request.url || '';
  if (!url) return false;

  const pseudoDetails = {
    url,
    type: params.resourceType || 'other',
    initiator: params.request.initiator
  };

  if (!shouldCapture(pseudoDetails)) {
    if (DEBUG_INTERCEPT_FLOW) {
      console.debug('[Intercept] Skip - shouldCapture=false', { url });
    }
    return false;
  }

  if (!matchesInterceptScope(url)) {
    if (DEBUG_INTERCEPT_FLOW) {
      console.debug('[Intercept] Skip - outside scope', { url });
    }
    return false;
  }

  const method = (params.request.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
    if (DEBUG_INTERCEPT_FLOW) {
      console.debug('[Intercept] Skip - unsupported method', { url, method });
    }
    return false;
  }

  const staticExtensions = ['.css', '.js', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.svg'];
  if (staticExtensions.some((ext) => url.includes(ext))) {
    if (DEBUG_INTERCEPT_FLOW) {
      console.debug('[Intercept] Skip - static asset', { url });
    }
    return false;
  }

  return true;
}

async function createDebuggerIntercept(tabId, params) {
  const { requestId, request, resourceType } = params || {};
  if (!tabId || !requestId || !request) return null;
  if (interceptRequestMap.has(requestId)) {
    const existingId = interceptRequestMap.get(requestId);
    return activeIntercepts.get(existingId) || null;
  }

  interceptId += 1;
  const headersArray = convertDebuggerHeadersToArray(request.headers);
  const body = normalizeDebuggerRequestBody(request);

  const originalHeaders = headersArray.map((header) => cloneHeaderEntry(header));
  const originalBody = body;

  const context = {
    interceptId,
    requestId,
    tabId,
    method: request.method || 'GET',
    url: request.url || '',
    requestHeaders: headersArray,
    requestBody: body,
    resourceType,
    timestamp: Date.now(),
    status: 'intercepted',
    originalRequestHeaders: originalHeaders,
    originalRequestBody: originalBody
  };

  try {
    await rewriteRulesReady;
  } catch (error) {
    console.warn('Failed to ensure rewrite rules before intercept:', error);
  }

  applyRewriteRulesToRequestContext(context);

  activeIntercepts.set(interceptId, context);
  interceptRequestMap.set(requestId, interceptId);

  interceptQueueIds.push(interceptId);

  const snapshot = serializeInterceptForClient(context);
  notifyInterceptedRequest(snapshot);

  console.log('🚨 Request intercepted via debugger:', context.method, context.url);
  return context;
}

async function resolveInterceptsForTab(tabId) {
  const ids = Array.from(activeIntercepts.values())
    .filter((entry) => entry.tabId === tabId)
    .map((entry) => entry.interceptId);

  for (const id of ids) {
    try {
      await resolveIntercept(id, { mode: 'continue', silent: true });
    } catch (error) {
      console.warn('Failed to resolve intercept for tab', tabId, error);
    }
  }
}

function dropInterceptsForTab(tabId) {
  if (!tabId) return;
  const ids = Array.from(activeIntercepts.values())
    .filter((entry) => entry.tabId === tabId)
    .map((entry) => entry.interceptId);
  ids.forEach((id) => removeInterceptFromState(id));
}

async function repeatCapturedRequest(requestData = {}) {
  try {
    if (!requestData.url) {
      return { success: false, error: 'Missing request URL' };
    }

    await rewriteRulesReady;

    const method = (requestData.method || 'GET').toUpperCase();
    const headersArray = normalizeHeadersArray(requestData.headers);
    const bodyText = requestData.body != null ? String(requestData.body) : '';

    const rewriteResult = applyRequestRewriteRules({
      method,
      url: requestData.url,
      headers: headersArray,
      body: bodyText
    });

    const init = buildFetchInit(method, rewriteResult.headers, rewriteResult.body);
    const response = await fetch(requestData.url, init);
    const responseBody = await response.text();

    const headerEntries = [];
    response.headers.forEach((value, name) => {
      headerEntries.push({ name, value });
    });

    const rewrittenHeaders = applyResponseHeaderRewriteRules(headerEntries);
    const headersForClient = {};
    (rewrittenHeaders.changed ? rewrittenHeaders.headers : headerEntries).forEach((header) => {
      if (!header?.name) return;
      headersForClient[header.name] = header.value ?? '';
    });

    const rewrittenBody = applyResponseBodyRewriteRules(responseBody);

    sendToDevtools('repeat-response', {
      status: response.status,
      statusText: response.statusText,
      headers: headersForClient,
      body: rewrittenBody.changed ? rewrittenBody.text : responseBody
    });

    return { success: true, status: response.status };
  } catch (error) {
    console.error('Repeat request failed:', error);
    sendToDevtools('repeat-error', { error: error.message });
    return { success: false, error: error.message };
  }
}

async function repeatModifiedRequest(message = {}) {
  const { originalUrl, modifiedRequest } = message;
  if (!modifiedRequest) {
    return repeatCapturedRequest({ url: originalUrl });
  }

  const parsed = parseRawHttpRequestText(modifiedRequest, originalUrl);
  if (!parsed.url) {
    parsed.url = originalUrl;
  }
  return repeatCapturedRequest(parsed);
}

function buildFetchInit(method, headers, body) {
  const fetchHeaders = new Headers();
  if (Array.isArray(headers)) {
    headers.forEach((header) => {
      if (header?.name) {
        fetchHeaders.append(header.name, header.value ?? '');
      }
    });
  } else if (headers && typeof headers === 'object') {
    Object.entries(headers).forEach(([name, value]) => {
      if (Array.isArray(value)) {
        value.forEach((item) => fetchHeaders.append(name, item));
      } else {
        fetchHeaders.append(name, value ?? '');
      }
    });
  }

  const init = { method, headers: fetchHeaders };
  if (body && !['GET', 'HEAD'].includes(method)) {
    init.body = body;
  }
  return init;
}

function parseRawHttpRequestText(rawText = '', baseUrl) {
  const result = { method: 'GET', url: baseUrl, headers: {}, body: '' };
  if (!rawText) {
    return result;
  }

  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const requestLine = lines.shift() || '';
  const match = requestLine.match(/^([A-Z]+)\s+(\S+)\s+/i);
  if (match) {
    result.method = match[1].toUpperCase();
    const path = match[2];
    try {
      result.url = path.startsWith('http') ? path : new URL(path, baseUrl || undefined).toString();
    } catch {
      result.url = baseUrl || path;
    }
  }

  while (lines.length) {
    const line = lines.shift();
    if (line === undefined || line.trim() === '') {
      break;
    }
    const index = line.indexOf(':');
    if (index === -1) continue;
    const name = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (!name) continue;
    if (result.headers[name]) {
      if (Array.isArray(result.headers[name])) {
        result.headers[name].push(value);
      } else {
        result.headers[name] = [result.headers[name], value];
      }
    } else {
      result.headers[name] = value;
    }
  }

  result.body = lines.join('\n');
  return result;
}

function normalizeRewriteRule(input) {
  if (!input || typeof input !== 'object') {
    return null;
  }

  const rule = {
    id: String(input.id || Date.now()),
    type: input.type || 'request-header',
    match: {
      value: String(input.match?.value ?? '').trim(),
      isRegex: Boolean(input.match?.isRegex)
    },
    replace: input.replace != null ? String(input.replace).trim() : '',
    comment: input.comment ? String(input.comment).trim() : '',
    enabled: input.enabled !== false
  };

  return rule;
}

function cloneRewriteRule(rule) {
  if (!rule) return null;
  return {
    id: rule.id,
    type: rule.type,
    match: { value: rule.match?.value ?? '', isRegex: Boolean(rule.match?.isRegex) },
    replace: rule.replace ?? '',
    comment: rule.comment || '',
    enabled: rule.enabled !== false
  };
}

function validateRewriteRule(rule) {
  if (!rule) {
    throw new Error('Rule payload missing');
  }

  if (!ALLOWED_RULE_TYPES.has(rule.type)) {
    throw new Error(`Unsupported rule type: ${rule.type}`);
  }

  const matchValue = rule.match?.value ?? '';
  if (!matchValue) {
    throw new Error('Match field cannot be empty');
  }

  if (rule.match?.isRegex) {
    try {
      // eslint-disable-next-line no-new
      new RegExp(matchValue);
    } catch (error) {
      throw new Error(`Invalid regular expression: ${error.message}`);
    }
  }

  if (rule.type === 'request-header' || rule.type === 'response-header') {
    if (!rule.replace && !rule.match?.isRegex) {
      throw new Error('Replace value cannot be empty for header rewrite');
    }
  }
}

function normalizeHeadersArray(headers) {
  const result = [];
  if (!headers) {
    return result;
  }

  if (Array.isArray(headers)) {
    headers.forEach((header) => {
      if (!header || header.name == null) return;
      const name = String(header.name).trim();
      if (!name) return;
      result.push({
        name,
        value: header.value != null ? String(header.value) : ''
      });
    });
    return result;
  }

  if (typeof headers?.forEach === 'function') {
    headers.forEach((value, name) => {
      if (!name) return;
      result.push({ name: String(name).trim(), value: value != null ? String(value) : '' });
    });
    return result;
  }

  if (typeof headers === 'object') {
    Object.entries(headers).forEach(([name, value]) => {
      if (!name) return;
      const trimmedName = String(name).trim();
      if (!trimmedName) return;
      if (Array.isArray(value)) {
        value.forEach((item) => {
          result.push({ name: trimmedName, value: item != null ? String(item) : '' });
        });
      } else {
        result.push({ name: trimmedName, value: value != null ? String(value) : '' });
      }
    });
  }

  return result;
}

function cloneHeaderEntry(header) {
  if (!header) return null;
  return {
    name: String(header.name ?? '').trim(),
    value: header.value != null ? String(header.value) : ''
  };
}

function convertHeadersToDebugger(headers) {
  if (!headers) return undefined;
  const normalized = normalizeHeadersArray(headers);
  if (!normalized.length) return undefined;
  return normalized.map((entry) => cloneHeaderEntry(entry));
}

function hasRequestRewriteRules() {
  if (!rewriteRulesLoaded && (!rewriteRules || rewriteRules.length === 0)) {
    return false;
  }
  return rewriteRules.some(
    (rule) =>
      rule &&
      rule.enabled !== false &&
      (rule.type === 'request-header' || rule.type === 'request-body' || rule.type === 'request-url')
  );
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getRulePattern(rule) {
  const source = rule?.match?.value;
  if (!source) {
    return null;
  }

  try {
    if (rule.match?.isRegex) {
      return new RegExp(source, 'g');
    }
    return new RegExp(escapeRegExp(source), 'g');
  } catch (error) {
    console.warn('Invalid rewrite rule pattern:', source, error);
    return null;
  }
}

function replaceWithRule(value, rule) {
  const original = value != null ? String(value) : '';
  const pattern = getRulePattern(rule);
  if (!pattern) {
    return { changed: false, value: original };
  }
  const replacement = rule.replace ?? '';
  const updated = original.replace(pattern, replacement);
  return { changed: updated !== original, value: updated };
}

function applyRequestRewriteRules({ method = 'GET', url = '', headers = [], body = '' } = {}) {
  const headerEntries = normalizeHeadersArray(headers);
  const initialBody = typeof body === 'string' ? body : body == null ? '' : String(body);
  const initialUrl = typeof url === 'string' ? url : '';
  let currentUrl = initialUrl;
  let urlMutated = false;

  if (!rewriteRulesLoaded || !rewriteRules.length) {
    return {
      mutated: false,
      headers: headerEntries,
      body: initialBody,
      url: currentUrl,
      override: {},
      headersMutated: false,
      bodyMutated: false,
      urlMutated: false
    };
  }

  const requestRules = rewriteRules.filter((rule) =>
    rule &&
    rule.enabled !== false &&
    (rule.type === 'request-header' || rule.type === 'request-body' || rule.type === 'request-url')
  );

  if (!requestRules.length) {
    return {
      mutated: false,
      headers: headerEntries,
      body: initialBody,
      url: currentUrl,
      override: {},
      headersMutated: false,
      bodyMutated: false,
      urlMutated: false
    };
  }

  let headersMutated = false;
  let bodyMutated = false;
  let currentBody = initialBody;

  requestRules.forEach((rule) => {
    if (rule.type === 'request-header') {
      for (let i = 0; i < headerEntries.length; i += 1) {
        const header = headerEntries[i];
        if (!header) continue;
        let changed = false;

        const nameResult = replaceWithRule(header.name, rule);
        if (nameResult.changed) {
          header.name = nameResult.value.trim() || header.name;
          changed = true;
        }

        const valueResult = replaceWithRule(header.value, rule);
        if (valueResult.changed) {
          header.value = valueResult.value;
          changed = true;
        }

        if (changed) {
          headersMutated = true;
          headerEntries[i] = cloneHeaderEntry(header);
        }
      }
    }

    if (rule.type === 'request-body') {
      const bodyResult = replaceWithRule(currentBody, rule);
      if (bodyResult.changed) {
        currentBody = bodyResult.value;
        bodyMutated = true;
      }
    }

    if (rule.type === 'request-url') {
      const urlResult = replaceWithRule(currentUrl, rule);
      if (urlResult.changed) {
        currentUrl = urlResult.value;
        urlMutated = true;
      }
    }
  });

  const methodUpper = String(method || 'GET').toUpperCase();
  const override = {};
  if (headersMutated) {
    override.headers = headerEntries.map((entry) => cloneHeaderEntry(entry));
  }
  if (bodyMutated && !['GET', 'HEAD'].includes(methodUpper)) {
    const bodyLength = computeByteLength(currentBody);
    let hasContentLength = false;
    headerEntries.forEach((header) => {
      if (!header?.name) return;
      if (header.name.toLowerCase() === 'content-length') {
        header.value = String(bodyLength);
        hasContentLength = true;
      }
    });
    if (!hasContentLength) {
      headerEntries.push({ name: 'content-length', value: String(bodyLength) });
    }
    headersMutated = true;
    override.headers = headerEntries.map((entry) => cloneHeaderEntry(entry));
    override.postData = currentBody;
  }

  if (urlMutated && currentUrl) {
    override.url = currentUrl;
  }

  return {
    mutated: headersMutated || bodyMutated || urlMutated,
    headers: headerEntries,
    body: currentBody,
    url: currentUrl,
    override,
    headersMutated,
    bodyMutated,
    urlMutated
  };
}

function applyRewriteRulesToRequestContext(context) {
  if (!context || !rewriteRulesLoaded) {
    return null;
  }

  const result = applyRequestRewriteRules({
    method: context.method,
    url: context.url,
    headers: context.requestHeaders,
    body: context.requestBody
  });

  if (!result.mutated) {
    if (!result.override || Object.keys(result.override).length === 0) {
      delete context.autoOverride;
    }
    if (typeof result.url === 'string' && result.url) {
      context.url = result.url;
    }
    context.rewriteInfo = {
      applied: false,
      headersMutated: false,
      bodyMutated: false,
      urlMutated: false
    };
    return result;
  }

  context.requestHeaders = result.headers;
  context.requestBody = result.body;
  if (typeof result.url === 'string' && result.url) {
    context.url = result.url;
  }

  const hasHeaderOverride = result.override && Array.isArray(result.override.headers);
  const hasBodyOverride = result.override && Object.prototype.hasOwnProperty.call(result.override, 'postData');
  const hasUrlOverride = result.override && typeof result.override.url === 'string';

  if (hasHeaderOverride || hasBodyOverride || hasUrlOverride) {
    context.autoOverride = {
      headers: hasHeaderOverride
        ? result.override.headers.map((entry) => cloneHeaderEntry(entry))
        : undefined,
      postData: hasBodyOverride ? result.override.postData : undefined,
      url: hasUrlOverride ? result.override.url : undefined
    };
  } else {
    delete context.autoOverride;
  }

  context.rewriteInfo = {
    applied: true,
    headersMutated: result.headersMutated,
    bodyMutated: result.bodyMutated,
    urlMutated: result.urlMutated
  };

  return result;
}

async function applyRewriteOnlyRequest(tabId, params) {
  if (!params || !params.requestId || !params.request) return false;

  try {
    await rewriteRulesReady;
  } catch (error) {
    console.warn('Failed to load rewrite rules for auto rewrite:', error);
    return false;
  }

  if (!hasRequestRewriteRules()) {
    return false;
  }

  const pseudoDetails = {
    url: params.request.url || '',
    type: params.resourceType || 'other',
    initiator: params.request.initiator
  };

  if (!shouldCapture(pseudoDetails)) {
    return false;
  }

  const method = (params.request.method || 'GET').toUpperCase();
  const headersArray = convertDebuggerHeadersToArray(params.request.headers);
  const body = normalizeDebuggerRequestBody(params.request);

  const result = applyRequestRewriteRules({
    method,
    url: params.request.url || '',
    headers: headersArray,
    body
  });

  if (!result.mutated) {
    return false;
  }

  const continueParams = { requestId: params.requestId };
  const overrideHeaders = convertHeadersToDebugger(result.headers);
  if (overrideHeaders && overrideHeaders.length) {
    continueParams.headers = overrideHeaders;
  }

  if (result.bodyMutated && !['GET', 'HEAD'].includes(method)) {
    continueParams.postData = result.body;
  }
  if (result.urlMutated && result.url) {
    continueParams.url = result.url;
  }

  try {
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', continueParams);
    return true;
  } catch (error) {
    console.warn('Failed to continue request after rewrite:', error);
    return false;
  }
}

function applyResponseHeaderRewriteRules(headers) {
  if (!rewriteRulesLoaded || !rewriteRules.length) {
    return { changed: false, headers };
  }

  const responseRules = rewriteRules.filter((rule) => rule && rule.enabled !== false && rule.type === 'response-header');
  if (!responseRules.length) {
    return { changed: false, headers };
  }

  const headerEntries = normalizeHeadersArray(headers);
  if (!headerEntries.length) {
    return { changed: false, headers };
  }

  let mutated = false;
  for (let i = 0; i < headerEntries.length; i += 1) {
    const header = headerEntries[i];
    let changed = false;

    responseRules.forEach((rule) => {
      const nameResult = replaceWithRule(header.name, rule);
      if (nameResult.changed) {
        header.name = nameResult.value.trim() || header.name;
        changed = true;
      }

      const valueResult = replaceWithRule(header.value, rule);
      if (valueResult.changed) {
        header.value = valueResult.value;
        changed = true;
      }
    });

    if (changed) {
      headerEntries[i] = cloneHeaderEntry(header);
      mutated = true;
    }
  }

  return mutated ? { changed: true, headers: headerEntries } : { changed: false, headers };
}

function applyResponseBodyRewriteRules(text) {
  if (!rewriteRulesLoaded || !rewriteRules.length || typeof text !== 'string') {
    return { changed: false, text, bytes: computeByteLength(text) };
  }

  const responseRules = rewriteRules.filter((rule) => rule && rule.enabled !== false && rule.type === 'response-body');
  if (!responseRules.length) {
    return { changed: false, text, bytes: computeByteLength(text) };
  }

  let current = text;
  let changed = false;
  responseRules.forEach((rule) => {
    const result = replaceWithRule(current, rule);
    if (result.changed) {
      current = result.value;
      changed = true;
    }
  });

  return {
    changed,
    text: current,
    bytes: computeByteLength(current)
  };
}

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function computeByteLength(text) {
  if (textEncoder) {
    return textEncoder.encode(text ?? '').length;
  }
  return text != null ? String(text).length : 0;
}

function buildEffectiveOverride(context, override) {
  if (override && Object.keys(override).length > 0) {
    return override;
  }
  if (!context) return null;
  if (!context.autoOverride || Object.keys(context.autoOverride).length === 0) {
    applyRewriteRulesToRequestContext(context);
  }
  if (context.autoOverride && Object.keys(context.autoOverride).length > 0) {
    return context.autoOverride;
  }
  return null;
}

function adjustHeadersForFulfilledResponse(headers, bodyByteLength) {
  const normalized = normalizeHeadersArray(headers);
  if (!normalized.length) {
    return normalized;
  }

  const updated = [];
  let hasContentLength = false;

  normalized.forEach((header) => {
    if (!header?.name) return;
    const lower = header.name.toLowerCase();
    if (lower === 'content-encoding' || (lower === 'transfer-encoding' && String(header.value).toLowerCase() === 'chunked')) {
      return;
    }
    if (lower === 'content-length') {
      hasContentLength = true;
      updated.push({ name: header.name, value: String(bodyByteLength) });
      return;
    }
    updated.push(cloneHeaderEntry(header));
  });

  if (bodyByteLength != null && !hasContentLength) {
    updated.push({ name: 'content-length', value: String(bodyByteLength) });
  }

  return updated;
}

function encodeTextToBase64(text) {
  try {
    return btoa(unescape(encodeURIComponent(text ?? '')));
  } catch (error) {
    try {
      return btoa(text ?? '');
    } catch (nestedError) {
      console.warn('Failed to base64 encode response body:', nestedError);
      return '';
    }
  }
}

// 调试器相关功能
async function enableDebuggerMode(tabId) {
  if (!tabId) return false;
  
  try {
    if (!attachedTabs.has(tabId)) {
      await chrome.debugger.attach({ tabId }, '1.0');
      await chrome.debugger.sendCommand({ tabId }, 'Network.enable', {
        maxTotalBufferSize: 1024 * 1024 * 50, // 50MB，防止响应体被过早清理
        maxResourceBufferSize: 1024 * 512
      });
      attachedTabs.add(tabId);
    }

    await updateFetchPatternsForTab(tabId);

    console.log('Debugger attached to tab:', tabId);
    return true;
  } catch (error) {
    console.error('Failed to attach debugger:', error);
    return false;
  }
}

async function disableDebuggerMode(tabId) {
  if (!tabId || !attachedTabs.has(tabId)) return;
  
  try {
    await resolveInterceptsForTab(tabId);
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Fetch.disable');
    } catch (error) {
      // 忽略 Fetch.disable 失败
    }
    await chrome.debugger.detach({ tabId });
    attachedTabs.delete(tabId);
    console.log('Debugger detached from tab:', tabId);
  } catch (error) {
    console.error('Failed to detach debugger:', error);
  }
}

// 监听调试器事件
if (chrome.debugger) {
  chrome.debugger.onEvent.addListener(async (source, method, params) => {
    if (!debuggerMode) return;
    
    if (method === 'Fetch.requestPaused') {
      await handleFetchRequestPaused(source, params);
    }
  });

  chrome.debugger.onDetach.addListener((source, reason) => {
    console.log('Debugger detached from tab:', source.tabId, 'reason:', reason);
    dropInterceptsForTab(source.tabId);
    attachedTabs.delete(source.tabId);
  });
}

// 更新请求记录的响应体
async function handleFetchRequestPaused(source, params) {
  const { tabId } = source || {};
  if (!tabId) {
    return;
  }

  const { requestId } = params || {};
  if (!requestId) {
    await continueFetchRequest(tabId, requestId);
    return;
  }

  const resourceType = params.resourceType || 'unknown';
  const stageRequestUrl = params.request?.url || '';
  const requestStage = params.requestStage || 'Request';

  if (DEBUG_INTERCEPT_FLOW && (interceptMode || hasRequestRewriteRules())) {
    console.debug('[Intercept] Fetch.requestPaused', {
      stage: requestStage,
      url: stageRequestUrl,
      resourceType,
      interceptMode,
      debuggerMode,
      queueSize: interceptQueueIds.length
    });
  }

  if (requestStage === 'Request') {
    if (shouldQueueDebuggerIntercept(params)) {
      if (DEBUG_INTERCEPT_FLOW) {
        console.debug('[Intercept] Queueing request', { url: stageRequestUrl, resourceType });
      }
      await createDebuggerIntercept(tabId, params);
      return;
    }

    if (await applyRewriteOnlyRequest(tabId, params)) {
      if (DEBUG_INTERCEPT_FLOW) {
        console.debug('[Intercept] Applied rewrite-only flow', { url: stageRequestUrl });
      }
      return;
    }

    if (DEBUG_INTERCEPT_FLOW) {
      console.debug('[Intercept] Continuing request without intercept', { url: stageRequestUrl });
    }
    await continueFetchRequest(tabId, requestId);
    return;
  }

  const { responseHeaders, request, responseStatusCode } = params || {};
  const observedAt = Date.now();
  const pausedRequestUrl = request?.url || stageRequestUrl;

  if (Array.isArray(responseHeaders) && responseHeaders.length > 0) {
    try {
      const headerEntries = convertDebuggerHeadersToArray(responseHeaders);
      const bodyResult = await chrome.debugger.sendCommand(
        { tabId },
        'Fetch.getResponseBody',
        { requestId }
      );
      const normalized = await normalizeDebuggerBody(bodyResult.body, bodyResult.base64Encoded, headerEntries);
      const headerRewrite = applyResponseHeaderRewriteRules(headerEntries);
      let finalHeaders = headerRewrite.changed ? headerRewrite.headers : headerEntries;
      const bodyRewrite = applyResponseBodyRewriteRules(normalized.text);
      let finalText = bodyRewrite.changed ? bodyRewrite.text : normalized.text;
      let finalBytes = bodyRewrite.changed ? bodyRewrite.bytes : normalized.bytes;

      if (bodyRewrite.changed) {
        finalHeaders = adjustHeadersForFulfilledResponse(finalHeaders, finalBytes);
      }

      const shouldFulfill = headerRewrite.changed || bodyRewrite.changed;

      await updateRequestWithResponseBody(
        requestId,
        finalText,
        false,
        {
          url: pausedRequestUrl,
          observedAt,
          mimeType: getHeaderValueFromObject(finalHeaders, 'content-type'),
          headers: finalHeaders,
          statusCode: responseStatusCode,
          source: 'fetch'
        },
        {
          skipRewrite: true,
          preNormalized: {
            text: finalText,
            encoding: normalized.encoding,
            bytes: finalBytes
          }
        }
      );

      if (shouldFulfill) {
        const encodedBody = encodeTextToBase64(finalText);
        const fulfillHeaders = convertHeadersToDebugger(finalHeaders) || [];
        const responseCode = responseStatusCode ?? 200;
        const responsePhrase = params?.responseStatusText || 'OK';
        try {
          await chrome.debugger.sendCommand({ tabId }, 'Fetch.fulfillRequest', {
            requestId,
            responseCode,
            responsePhrase,
            body: encodedBody,
            responseHeaders: fulfillHeaders
          });
          return;
        } catch (error) {
          console.warn('Fetch.fulfillRequest failed, falling back to continue:', error);
        }
      }
    } catch (error) {
      console.warn('Fetch.getResponseBody failed:', error);
    }
  }

  await continueFetchRequest(tabId, requestId);
}

async function continueFetchRequest(tabId, requestId) {
  if (!tabId || !requestId) return;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId });
  } catch (error) {
    // 静默处理，避免输出过多日志
  }
}

async function updateRequestWithResponseBody(requestId, responseBody, base64Encoded, meta = {}, options = {}) {
  const { skipRewrite = false, preNormalized = null } = options;
  const { url, observedAt, mimeType, headers, source } = meta || {};
  let normalized;
  if (preNormalized) {
    normalized = { ...preNormalized };
  } else {
    normalized = await normalizeDebuggerBody(responseBody, base64Encoded, headers);
  }
  const captureTime = Date.now();

  let rewriteResult;
  if (skipRewrite) {
    rewriteResult = {
      changed: false,
      text: normalized.text,
      bytes: normalized.bytes
    };
  } else {
    rewriteResult = applyResponseBodyRewriteRules(normalized.text);
    if (rewriteResult.changed) {
      normalized.text = rewriteResult.text;
      normalized.bytes = rewriteResult.bytes;
    }
  }

  const finalText = rewriteResult.changed ? rewriteResult.text : normalized.text;
  const finalBytes = rewriteResult.changed ? rewriteResult.bytes : normalized.bytes;

  await mergeHistoryEntry(
    {
      id: requestId,
      fallback: (entry) => {
        if (!entry) return false;
        if (entry.responseBody) return false;
        if (entry.id && entry.id === requestId) return true;
        if (url) {
          if (entry.url !== url) return false;
        } else if (!entry.url) {
          return true;
        }
        const referenceTime = entry.timestamp || captureTime;
        if (!observedAt) {
          return Math.abs(captureTime - referenceTime) < 45000;
        }
        return Math.abs(referenceTime - observedAt) < 45000;
      }
    },
    {
      responseBody: finalText,
      responseBodyEncoding: normalized.encoding,
      responseBodySize: finalBytes,
      captureSource: source || 'debugger',
      status: 'completed',
      responseMimeType: mimeType || undefined,
      responseCapturedAt: captureTime
    },
    { queueIfMissing: true }
  );
}

async function normalizeDebuggerBody(body, base64Encoded, headers) {
  if (!body) {
    return {
      text: '',
      encoding: base64Encoded ? 'base64' : 'text',
      bytes: 0
    };
  }

  if (!base64Encoded) {
    return { text: body, encoding: 'text', bytes: body.length };
  }

  const bytes = base64ToUint8Array(body);
  const contentEncoding = getHeaderValueFromObject(headers, 'content-encoding');
  const decompressed = await tryDecompressBytes(bytes, contentEncoding);
  const payload = decompressed || bytes;
  const charset = extractCharset(headers) || 'utf-8';
  const decoded = decodeBytesWithCharset(payload, charset);

  if (decoded !== null && looksLikeText(decoded.text)) {
    const encodingLabel = decompressed
      ? `${decoded.label}${contentEncoding ? ` (decoded ${contentEncoding})` : ''}`
      : decoded.label;
    return { text: decoded.text, encoding: encodingLabel, bytes: payload.length };
  }

  return {
    text: `[Binary response body (${payload.length} bytes)${
      contentEncoding ? `, encoding: ${contentEncoding}` : ''
    }]`,
    encoding: 'binary',
    bytes: payload.length
  };
}

function base64ToUint8Array(base64) {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch (error) {
    console.warn('Failed to decode base64 payload:', error);
    return new Uint8Array();
  }
}

async function tryDecompressBytes(bytes, encoding) {
  if (!encoding || typeof DecompressionStream === 'undefined') {
    return null;
  }

  const normalized = String(encoding || '').toLowerCase();
  let format = null;
  if (normalized.includes('gzip')) {
    format = 'gzip';
  } else if (normalized.includes('deflate')) {
    format = 'deflate';
  } else if (normalized.includes('br')) {
    format = 'brotli';
  } else {
    return null;
  }

  try {
    const stream = new DecompressionStream(format);
    const writer = stream.writable.getWriter();
    await writer.write(bytes);
    await writer.close();
    const decompressedBuffer = await new Response(stream.readable).arrayBuffer();
    return new Uint8Array(decompressedBuffer);
  } catch (error) {
    console.warn('Failed to decompress payload:', error);
    return null;
  }
}

function bytesToUtf8String(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch (error) {
    return null;
  }
}

function extractCharset(headers) {
  const contentType = getHeaderValueFromObject(headers, 'content-type');
  if (!contentType) return null;
  const match = /charset=([^;]+)/i.exec(contentType);
  return match ? match[1].trim() : null;
}

function decodeBytesWithCharset(bytes, charset) {
  const preferred = [];
  if (charset) {
    preferred.push(charset);
  }
  const lower = (charset || '').toLowerCase();
  if (lower !== 'utf-8' && lower !== 'utf8') {
    preferred.push('utf-8');
  }
  preferred.push('iso-8859-1');

  for (const label of preferred) {
    try {
      const decoder = new TextDecoder(label, { fatal: false });
      const text = decoder.decode(bytes);
      return { text, label };
    } catch (error) {
      // 尝试下一个编码
    }
  }

  const utf8 = bytesToUtf8String(bytes);
  if (utf8 !== null) {
    return { text: utf8, label: 'utf-8' };
  }
  return null;
}

function getHeaderValueFromObject(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();

  if (Array.isArray(headers)) {
    const header = headers.find((item) => item?.name?.toLowerCase() === target);
    return header ? header.value : undefined;
  }

  if (typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === target) {
        return headers[key];
      }
    }
  }

  return undefined;
}

function looksLikeText(value) {
  if (!value) return true;
  const length = value.length;
  if (length === 0) return true;

  let printable = 0;
  for (let i = 0; i < length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code === 9 || // tab
      code === 10 || // lf
      code === 13 || // cr
      (code >= 32 && code < 127) || // printable ASCII
      (code >= 160 && code <= 55295) // common unicode without control set
    ) {
      printable += 1;
    }
  }

  return printable / length > 0.85;
}

console.log('Chrome Burp Suite: Simple background script initialized');
