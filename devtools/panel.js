/* eslint-disable no-console */
/**
 * Chrome Burp Suite DevTools Panel
 * Lightweight UI + logic rewrite for better maintainability.
 */

// ---------------------------------------------------------------------------
// Chrome runtime helpers
// ---------------------------------------------------------------------------

const SafeChrome = {
  isAvailable() {
    return typeof chrome !== 'undefined' && !!chrome.runtime && !!chrome.runtime.id;
  },

  sendMessage(message) {
    if (!this.isAvailable()) {
      return Promise.resolve({ error: 'Extension context unavailable' });
    }

    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ error: chrome.runtime.lastError.message });
          } else {
            resolve(response);
          }
        });
      } catch (error) {
        resolve({ error: error.message });
      }
    });
  },

  onMessage(handler) {
    if (!this.isAvailable()) return;
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      try {
        handler(message, sender, sendResponse);
      } catch (error) {
        console.warn('Uncaught error in message handler', error);
      }
      return false;
    });
  }
};

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const noop = () => {};

const STATUS_PILL_CLASSES = ['is-muted', 'is-info', 'is-success', 'is-warning', 'is-error'];

class GlobalStatusManager {
  constructor({ statusElement, toastContainer }) {
    this.statusElement = statusElement;
    this.toastContainer = toastContainer;
    this.lastStatus = {
      interceptMode: false,
      debuggerMode: false,
      rewriteActive: false,
      queueLength: 0
    };
    this.activeToasts = new Set();
  }

  update(status = {}) {
    this.lastStatus = { ...this.lastStatus, ...status };
    this.renderStatus();
  }

  renderStatus() {
    if (!this.statusElement) return;
    const { interceptMode, debuggerMode, rewriteActive, queueLength = 0, error } =
      this.lastStatus || {};

    let text = 'Ready';
    let appearance = 'is-muted';

    if (error) {
      text = error;
      appearance = 'is-error';
    } else {
      const summary = [
        `Intercept: ${interceptMode ? 'ON' : 'OFF'}`,
        `Debugger: ${debuggerMode ? 'ON' : 'OFF'}`,
        `Rewrite: ${rewriteActive ? 'Active' : 'Idle'}`
      ];
      if (queueLength > 0) {
        summary.push(`Queue: ${queueLength}`);
      }
      text = summary.join(' · ');

      if (interceptMode && debuggerMode) {
        appearance = 'is-success';
      } else if (interceptMode && !debuggerMode) {
        appearance = 'is-warning';
      } else if (!interceptMode) {
        appearance = 'is-muted';
      } else {
        appearance = 'is-info';
      }
    }

    STATUS_PILL_CLASSES.forEach((className) => {
      if (className !== appearance) {
        this.statusElement.classList.remove(className);
      }
    });
    this.statusElement.classList.add(appearance);
    this.statusElement.textContent = text;
  }

  pushToast({ message, level = 'info', timeout = 5000, actionLabel, onAction, title, source } = {}) {
    if (!this.toastContainer || !message) return;
    const safeLevel = ['info', 'success', 'warning', 'error'].includes(level) ? level : 'info';
    const effectiveTimeout = safeLevel === 'error' ? Math.max(timeout, 7000) : timeout;

    const toast = document.createElement('div');
    toast.className = `toast toast--${safeLevel}`;
    toast.setAttribute('role', safeLevel === 'error' ? 'alert' : 'status');

    const content = document.createElement('div');
    content.className = 'toast__content';

    const headingText = title || source;
    if (headingText) {
      const heading = document.createElement('span');
      heading.className = 'toast__title';
      heading.textContent = headingText;
      content.appendChild(heading);
    }

    const body = document.createElement('div');
    body.className = 'toast__message';
    body.textContent = message;
    content.appendChild(body);

    const actions = document.createElement('div');
    actions.className = 'toast__actions';

    if (actionLabel && typeof onAction === 'function') {
      const actionButton = document.createElement('button');
      actionButton.type = 'button';
      actionButton.className = 'toast__action';
      actionButton.textContent = actionLabel;
      actionButton.addEventListener('click', (event) => {
        event.preventDefault();
        try {
          onAction();
        } finally {
          this.dismissToast(toast);
        }
      });
      actions.appendChild(actionButton);
    }

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'toast__dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss notification');
    dismiss.textContent = '✕';
    dismiss.addEventListener('click', (event) => {
      event.preventDefault();
      this.dismissToast(toast);
    });

    actions.appendChild(dismiss);

    if (actions.childNodes.length) {
      content.appendChild(actions);
    }

    toast.appendChild(content);
    this.toastContainer.appendChild(toast);
    this.activeToasts.add(toast);

    requestAnimationFrame(() => {
      toast.classList.add('is-visible');
    });

    if (effectiveTimeout > 0) {
      toast.dataset.timeoutHandle = window.setTimeout(() => {
        this.dismissToast(toast);
      }, effectiveTimeout);
    }
  }

  dismissToast(toast) {
    if (!toast || !this.toastContainer.contains(toast)) return;
    if (toast.dataset.timeoutHandle) {
      window.clearTimeout(Number(toast.dataset.timeoutHandle));
      delete toast.dataset.timeoutHandle;
    }
    toast.classList.remove('is-visible');
    const remove = () => {
      toast.removeEventListener('transitionend', remove);
      toast.remove();
      this.activeToasts.delete(toast);
    };
    toast.addEventListener('transitionend', remove);
    // Fallback removal if transition doesn't fire
    window.setTimeout(remove, 220);
  }
}

function escapeHtml(value = '') {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normalizeFilterList(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .map((item) => (item == null ? '' : String(item).trim()))
      .filter(Boolean);
  }
  return String(value)
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function filterListToTextarea(list = []) {
  if (!Array.isArray(list) || !list.length) return '';
  return list.join('\n');
}

function extractUrlPathname(url) {
  if (!url) return '';
  try {
    return new URL(url).pathname || '';
  } catch (error) {
    const match = String(url).match(/^[a-z]+:\/\/[^/]+(\/.*)$/i);
    return match ? match[1] : '';
  }
}

function createWildcardRegex(pattern, { anchored = true, caseInsensitive = true } = {}) {
  if (!pattern || typeof pattern !== 'string') return null;
  const trimmed = pattern.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('/') && trimmed.endsWith('/') && trimmed.length > 2) {
    const body = trimmed.slice(1, -1);
    const regexIndicators = ['*', '?', '|', '(', ')', '[', ']', '{', '}', '\\', '^', '$', '.'];
    const hasSpecial = regexIndicators.some((indicator) => body.includes(indicator));
    if (hasSpecial) {
      try {
        return new RegExp(body, caseInsensitive ? 'i' : undefined);
      } catch (error) {
        console.warn('Invalid regex pattern in exclusion list:', pattern, error);
        // fall through to wildcard handling
      }
    }
  }

  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const source = anchored ? `^${escaped}$` : escaped;
  try {
    return new RegExp(source, caseInsensitive ? 'i' : undefined);
  } catch (error) {
    console.warn('Failed to build wildcard regex:', pattern, error);
    return null;
  }
}

function buildHeaderArrayFromNetwork(headers = []) {
  if (!Array.isArray(headers)) return [];
  return headers
    .filter((header) => header && header.name)
    .map((header) => ({
      name: String(header.name),
      value: header.value != null ? String(header.value) : ''
    }));
}

class SplitViewResizer {
  constructor({
    container,
    first,
    second,
    handle,
    orientation = 'horizontal',
    storageKey = null,
    minFirst = 180,
    minSecond = 160,
    defaultRatio = 0.5,
    keyboardStep = 32
  }) {
    this.container = container;
    this.first = first;
    this.second = second;
    this.handle = handle;
    this.orientation = orientation;
    this.storageKey = storageKey;
    this.minFirst = minFirst;
    this.minSecond = minSecond;
    this.defaultRatio = defaultRatio;
    this.keyboardStep = keyboardStep;

    this.activePointerId = null;
    this.containerRect = null;
    this.containerSize = null;
    this.handleOffset = 0;
    this.currentRatio = this.loadRatio();

    this.onPointerDown = this.onPointerDown.bind(this);
    this.onPointerMove = this.onPointerMove.bind(this);
    this.onPointerUp = this.onPointerUp.bind(this);
    this.onWindowResize = this.onWindowResize.bind(this);
    this.onHandleKeyDown = this.onHandleKeyDown.bind(this);

    if (this.handle) {
      this.handle.addEventListener('pointerdown', this.onPointerDown);
      this.handle.addEventListener('keydown', this.onHandleKeyDown);
      this.handle.addEventListener('dblclick', () => {
        this.currentRatio = this.defaultRatio;
        this.applyRatio(this.currentRatio, { store: true });
      });
      this.handle.setAttribute('aria-valuemin', String(this.minFirst));
      this.handle.setAttribute('aria-valuemax', '100');
    }

    window.addEventListener('resize', this.onWindowResize, { passive: true });
  }

  loadRatio() {
    if (!this.storageKey) return null;
    try {
      const stored = localStorage.getItem(this.storageKey);
      const parsed = stored ? parseFloat(stored) : null;
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  saveRatio(ratio) {
    if (!this.storageKey) return;
    try {
      localStorage.setItem(this.storageKey, String(ratio));
    } catch {
      // ignore quota errors
    }
  }

  getContainerSize() {
    if (!this.container) return 0;
    const rect = this.container.getBoundingClientRect();
    return this.orientation === 'horizontal' ? rect.height : rect.width;
  }

  applyRatio(ratio, { store = true } = {}) {
    const size = this.getContainerSize();
    if (!size || size < this.minFirst + this.minSecond) {
      return;
    }

    const minRatio = this.minFirst / size;
    const maxRatio = 1 - this.minSecond / size;
    const safeRatio = Math.min(Math.max(ratio, minRatio), maxRatio);
    const firstSize = safeRatio * size;

    if (this.handle) {
      this.handle.setAttribute('aria-valuemin', String(Math.round(minRatio * 100)));
      this.handle.setAttribute('aria-valuemax', String(Math.round(maxRatio * 100)));
    }

    this.setFirstSize(firstSize);
    this.currentRatio = safeRatio;
    this.updateAriaValue();
    if (store) {
      this.saveRatio(safeRatio);
    }
  }

  setFirstSize(sizePx) {
    if (!this.first || !this.second) return;
    if (this.orientation === 'horizontal') {
      this.first.style.flex = '0 0 auto';
      this.first.style.flexBasis = `${sizePx}px`;
      this.first.style.minHeight = `${this.minFirst}px`;
      this.second.style.flex = '1 1 auto';
      this.second.style.minHeight = `${this.minSecond}px`;
    } else {
      this.first.style.flex = '0 0 auto';
      this.first.style.flexBasis = `${sizePx}px`;
      this.first.style.minWidth = `${this.minFirst}px`;
      this.second.style.flex = '1 1 auto';
      this.second.style.minWidth = `${this.minSecond}px`;
    }
  }

  refresh() {
    if (!this.container || !this.container.isConnected) return;
    if (this.second?.classList.contains('is-collapsed')) {
      this.first.style.flex = '1 1 auto';
      this.first.style.flexBasis = 'auto';
      this.first.style.minHeight = '0';
      this.handle?.classList.add('is-hidden');
      return;
    }
    this.handle?.classList.remove('is-hidden');
    const size = this.getContainerSize();
    if (!size || size < this.minFirst + this.minSecond) {
      return;
    }
    const ratio = this.currentRatio ?? this.defaultRatio;
    this.applyRatio(ratio, { store: false });
  }

  activate() {
    requestAnimationFrame(() => this.refresh());
  }

  onPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    this.activePointerId = event.pointerId;
    this.handle?.setPointerCapture?.(event.pointerId);
    this.containerRect = this.container.getBoundingClientRect();
    this.containerSize =
      this.orientation === 'horizontal' ? this.containerRect.height : this.containerRect.width;
    if (!this.containerSize || this.containerSize < this.minFirst + this.minSecond) {
      this.handle?.releasePointerCapture?.(event.pointerId);
      this.activePointerId = null;
      return;
    }
    const handleRect = this.handle.getBoundingClientRect();
    this.handleOffset =
      this.orientation === 'horizontal'
        ? event.clientY - handleRect.top
        : event.clientX - handleRect.left;

    this.handle?.classList.add('is-dragging');

    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
  }

  onPointerMove(event) {
    if (event.pointerId !== this.activePointerId) return;
    event.preventDefault();
    if (!this.containerRect) return;
    const coord = this.orientation === 'horizontal'
      ? event.clientY - this.containerRect.top - this.handleOffset
      : event.clientX - this.containerRect.left - this.handleOffset;
    const size = this.containerSize || this.getContainerSize();
    if (!size) return;

    const clamped = Math.min(size - this.minSecond, Math.max(this.minFirst, coord));
    const ratio = clamped / size;
    this.applyRatio(ratio, { store: false });
    this.currentRatio = ratio;
  }

  onPointerUp(event) {
    if (event.pointerId !== this.activePointerId) return;
    this.handle?.classList.remove('is-dragging');
    this.handle?.releasePointerCapture?.(event.pointerId);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    if (this.currentRatio !== null && this.currentRatio !== undefined) {
      this.saveRatio(this.currentRatio);
    }
    this.activePointerId = null;
  }

  onWindowResize() {
    this.refresh();
  }

  onHandleKeyDown(event) {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    const size = this.getContainerSize();
    if (!size) return;
    const deltaRatio = (this.keyboardStep / size) * (event.key === 'ArrowUp' ? 1 : -1);
    const targetRatio = (this.currentRatio ?? this.defaultRatio) + deltaRatio;
    this.applyRatio(targetRatio, { store: true });
    event.preventDefault();
  }

  updateAriaValue() {
    if (!this.handle || this.currentRatio == null) return;
    this.handle.setAttribute('aria-valuenow', String(Math.round(this.currentRatio * 100)));
  }
}

function formatBytes(bytes = 0) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value.toFixed(exponent ? 1 : 0)} ${units[exponent]}`;
}

function formatDuration(ms = 0) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown duration';
  if (ms < 1) return '<1 ms';
  if (ms < 1000) return `${ms.toFixed(0)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function getHost(url = '') {
  try {
    const parsed = new URL(url);
    return parsed.hostname || parsed.host || url;
  } catch {
    return url;
  }
}

function buildHttpRequestText(request) {
  if (!request) return '';
  try {
    const url = new URL(request.url);
    const path = url.pathname + url.search;
    const lines = [`${request.method} ${path || '/'} HTTP/1.1`, `Host: ${url.host}`];

    if (Array.isArray(request.requestHeaders)) {
      request.requestHeaders
        .filter((header) => header?.name && header.name.toLowerCase() !== 'host')
        .forEach((header) => {
          lines.push(`${header.name}: ${header.value ?? ''}`);
        });
    }

    lines.push('');

    if (request.requestBody) {
      if (typeof request.requestBody === 'string') {
        lines.push(request.requestBody);
      } else if (request.requestBody.raw) {
        lines.push(request.requestBody.raw);
      }
    }

    return lines.join('\n');
  } catch {
    return '';
  }
}

function parseRawHttpRequest(rawText, fallbackUrl = '') {
  const result = {
    method: 'GET',
    url: fallbackUrl,
    headers: [],
    body: ''
  };

  if (!rawText) {
    return result;
  }

  const lines = rawText.replace(/\r\n/g, '\n').split('\n');
  const requestLine = lines.shift() || '';
  const requestMatch = requestLine.match(/^([A-Z]+)\s+(\S+)/);
  if (requestMatch) {
    result.method = requestMatch[1].toUpperCase();
    const target = requestMatch[2];
    if (/^https?:\/\//i.test(target)) {
      result.url = target;
    } else if (fallbackUrl) {
      try {
        const base = new URL(fallbackUrl);
        result.url = new URL(target, base).toString();
      } catch {
        result.url = target;
      }
    } else {
      result.url = target;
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
    result.headers.push({ name, value });
  }

  result.body = lines.join('\n');
  return result;
}

function formatRelativeTime(timestamp) {
  if (!timestamp) return '';
  const delta = Date.now() - timestamp;
  if (delta < 1000) return 'just now';
  if (delta < 60_000) return `${Math.round(delta / 1000)}s ago`;
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)}h ago`;
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return '';
  }
}

function setPillState(element, { active, activeText, inactiveText, activeClass = 'is-success', inactiveClass = 'is-muted' }) {
  if (!element) return;
  element.classList.remove('is-success', 'is-info', 'is-warning', 'is-error', 'is-muted');
  if (active) {
    element.textContent = activeText;
    element.classList.add(activeClass);
  } else {
    element.textContent = inactiveText;
    element.classList.add(inactiveClass);
  }
}

function summarizeRequestForQueue(request) {
  if (!request?.url) return 'unknown';
  try {
    const url = new URL(request.url);
    return `${url.host}${url.pathname || '/'}`;
  } catch {
    return request.url;
  }
}

function getRequestContentType(request) {
  if (!request?.requestHeaders) return '';
  const header = request.requestHeaders.find(
    (item) => item?.name?.toLowerCase() === 'content-type'
  );
  return header ? header.value || '' : '';
}

function getResponseContentType(request) {
  if (!request?.responseHeaders) return '';
  const header = request.responseHeaders.find(
    (item) => item?.name?.toLowerCase() === 'content-type'
  );
  return header ? header.value || '' : '';
}


function formatDisplayUrl(url, maxLength = MAX_DISPLAY_URL_LENGTH) {
  const value = url || '';
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

function extractRequestBody(request) {
  if (!request?.requestBody) return '';
  const body = request.requestBody;

  if (typeof body === 'string') {
    return body;
  }

  if (body.raw) {
    return typeof body.raw === 'string' ? body.raw : '';
  }

  if (body.formData && typeof body.formData === 'object') {
    const params = [];
    Object.entries(body.formData).forEach(([key, value]) => {
      if (Array.isArray(value)) {
        value.forEach((item) => params.push(`${key}=${item}`));
      } else {
        params.push(`${key}=${value}`);
      }
    });
    return params.join('&');
  }

  if (body.value && typeof body.value === 'string') {
    return body.value;
  }

  if (request.bodyText) {
    return request.bodyText;
  }

  return '';
}

function parseHeadersText(text) {
  if (!text) return [];
  return text
    .replace(/\r/g, '')
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const separatorIndex = line.indexOf(':');
      if (separatorIndex === -1) {
        return { name: line, value: '' };
      }
      return {
        name: line.slice(0, separatorIndex).trim(),
        value: line.slice(separatorIndex + 1).trim()
      };
    });
}

function buildRawHttpRequest({ method = 'GET', url = '', headersArray = [], bodyText = '' }) {
  try {
    const parsedUrl = url ? new URL(url) : null;
    const path = parsedUrl ? `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}` : '/';
    const lines = [`${method || 'GET'} ${path || '/'} HTTP/1.1`];
    const hasHostHeader = headersArray.some((header) => header.name?.toLowerCase() === 'host');
    if (parsedUrl && parsedUrl.host && !hasHostHeader) {
      lines.push(`Host: ${parsedUrl.host}`);
    }
    headersArray.forEach((header) => {
      if (!header?.name) return;
      lines.push(`${header.name}: ${header.value ?? ''}`);
    });
    lines.push('');
    if (bodyText) {
      lines.push(bodyText);
    }
    return lines.join('\n');
  } catch {
    const headerText = headersArray
      .map((header) => `${header.name}: ${header.value ?? ''}`)
      .join('\n');
    const statusLine = `${method || 'GET'} ${url || '/'} HTTP/1.1`;
    const withHeaders = headerText ? `${statusLine}

${headerText}` : statusLine;
    return bodyText ? `${withHeaders}

${bodyText}` : withHeaders;
  }
}

function formatHeadersList(headers) {
  if (!headers || !headers.length) return '';
  return headers
    .map((header) => `${header.name}: ${header.value}`)
    .join('\n')
    .trim();
}

const HEX_BYTES_PER_LINE = 16;
const HEX_DUMP_LIMIT = 4096;
const textEncoder = new TextEncoder();
const TRUNCATION_NOTICE = "[Truncated output]";
const MAX_DISPLAY_URL_LENGTH = 120;

function formatHexDumpFromString(input) {
  if (!input) {
    return 'No body captured.';
  }

  if (input.startsWith('[Binary response body')) {
    return input;
  }

  const bytes = textEncoder.encode(input);
  const limitedBytes =
    bytes.length > HEX_DUMP_LIMIT ? bytes.slice(0, HEX_DUMP_LIMIT) : bytes;
  const lines = [];

  for (let offset = 0; offset < limitedBytes.length; offset += HEX_BYTES_PER_LINE) {
    const chunk = limitedBytes.slice(offset, offset + HEX_BYTES_PER_LINE);
    const hex = Array.from(chunk)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(' ')
      .padEnd(HEX_BYTES_PER_LINE * 3 - 1, ' ');
    const ascii = Array.from(chunk)
      .map((byte) => (byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.'))
      .join('');
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex}  ${ascii}`);
  }

  if (bytes.length > HEX_DUMP_LIMIT) {
    lines.push(`… truncated ${bytes.length - HEX_DUMP_LIMIT} byte(s) …`);
  }

  return lines.join('\n');
}

function detectPrettyFormat(body, contentType) {
  if (!body) return 'none';
  const trimmed = body.trim();
  if (!trimmed) return 'empty';

  const lowerType = (contentType || '').toLowerCase();

  if (lowerType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return 'json';
  }

  if (lowerType.includes('xml') || trimmed.startsWith('<?xml')) {
    return 'xml';
  }

  if (lowerType.includes('html') || trimmed.startsWith('<!DOCTYPE html') || trimmed.startsWith('<html') || trimmed.startsWith('<')) {
    return 'html';
  }

  return 'none';
}

function highlightJson(jsonText) {
  const escaped = escapeHtml(jsonText);
  return escaped.replace(
    /("(\\u[\da-fA-F]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+\-]?\d+)?)/g,
    (match) => {
      let cls = 'token-number';
      if (/^"/.test(match)) {
        cls = /:$/.test(match) ? 'token-key' : 'token-string';
      } else if (/true|false/.test(match)) {
        cls = 'token-boolean';
      } else if (/null/.test(match)) {
        cls = 'token-null';
      }
      return `<span class="${cls}">${match}</span>`;
    }
  );
}

function formatXml(xmlText) {
  const sanitized = xmlText
    .replace(/\r\n/g, '\n')
    .replace(/>\s+</g, '><')
    .trim();
  const tokens = sanitized.replace(/</g, '~::~<').split('~::~');
  let indent = 0;
  const indentChar = '  ';
  const result = [];

  tokens.forEach((token) => {
    if (!token) return;

    if (token.match(/^<\//)) {
      indent = Math.max(indent - 1, 0);
    }

    const padding = indentChar.repeat(indent);
    result.push(padding + token);

    if (
      token.match(/^<[^!?].*[^/]>$/) &&
      !token.match(/^<([\w:-]+)(?:(?!<\/\1>).)*<\/\1>$/)
    ) {
      indent += 1;
    }
  });

  return result.join('\n');
}

function highlightMarkup(markup) {
  let escaped = escapeHtml(markup);

  escaped = escaped.replace(
    /(&lt;!--[\s\S]*?--&gt;)/g,
    '<span class="token-comment">$1</span>'
  );

  escaped = escaped.replace(
    /(&lt;\/?)([\w:-]+)([^&]*?)(&gt;)/g,
    (match, open, tagName, attrs, close) => {
      const highlightedAttrs = attrs.replace(
        /([\w:-]+)=(&quot;.*?&quot;)/g,
        '<span class="token-attr">$1</span>=<span class="token-string">$2</span>'
      );

      return `<span class="token-angle">${open}</span><span class="token-tag">${tagName}</span>${highlightedAttrs}<span class="token-angle">${close}</span>`;
    }
  );

  return escaped;
}

function buildPrettyBody(body, contentType) {
  if (!body) {
    return {
      type: 'empty',
      highlighted: '<span class="pretty-placeholder">Body is empty.</span>'
    };
  }

  let workingBody = body.trim();
  let trailingNotice = '';
  const noticeIndex = workingBody.indexOf(TRUNCATION_NOTICE);
  if (noticeIndex !== -1) {
    trailingNotice = workingBody.slice(noticeIndex).trimStart();
    workingBody = workingBody.slice(0, noticeIndex).trimEnd();
  }

  if (!workingBody && trailingNotice) {
    return {
      type: 'none',
      highlighted: `<span class="pretty-placeholder">${escapeHtml(trailingNotice)}</span>`
    };
  }

  if (!workingBody) {
    return {
      type: 'empty',
      highlighted: '<span class="pretty-placeholder">Body is empty.</span>'
    };
  }

  const format = detectPrettyFormat(workingBody, contentType);
  let highlighted = '';
  let detectedType = format;

  if (format === 'json') {
    try {
      const parsed = JSON.parse(workingBody);
      const formatted = JSON.stringify(parsed, null, 2);
      highlighted = highlightJson(formatted);
    } catch {
      highlighted = highlightJson(workingBody);
    }
  } else if (format === 'xml' || format === 'html') {
    try {
      const formatted = formatXml(workingBody);
      highlighted = highlightMarkup(formatted);
    } catch {
      highlighted = highlightMarkup(workingBody);
    }
  } else {
    highlighted =
      '<span class="pretty-placeholder">Pretty view is available for JSON, XML, or HTML payloads.</span>';
    detectedType = 'none';
  }

  if (trailingNotice) {
    highlighted += `<span class="pretty-placeholder">\n\n${escapeHtml(trailingNotice)}</span>`;
  }

  return {
    type: detectedType,
    highlighted
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildCurlCommand(request) {
  if (!request?.url) return '';
  const escape = (value) => `'${String(value || '').replace(/'/g, `'\\''`)}'`;
  const parts = ['curl'];

  if (request.method && request.method !== 'GET') {
    parts.push('-X', escape(request.method));
  }

  const headersSource = Array.isArray(request.requestHeaders)
    ? request.requestHeaders
    : Array.isArray(request.headersArray)
      ? request.headersArray
      : request.requestHeaders && typeof request.requestHeaders === 'object'
        ? Object.entries(request.requestHeaders).map(([name, value]) => ({ name, value }))
        : [];

  headersSource.forEach((header) => {
    if (!header?.name) return;
    parts.push('-H', escape(`${header.name}: ${header.value ?? ''}`));
  });

  const body = extractRequestBody(request);
  if (body) {
    parts.push('--data-raw', escape(body));
  }

  parts.push(escape(request.url));
  return parts.join(' ');
}

function canUseModernClipboard() {
  if (!window.isSecureContext) return false;
  const protocol = window.location.protocol;
  if (protocol === 'devtools:' || protocol === 'chrome-devtools:') return false;
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return false;

  try {
    const policy = document.featurePolicy;
    if (policy && typeof policy.allowsFeature === 'function') {
      return policy.allowsFeature('clipboard-write');
    }
  } catch {
    // Ignore feature policy lookup errors; fall back to attempting copy.
  }

  return true;
}

async function copyTextToClipboard(text) {
  const value = text ?? '';
  if (canUseModernClipboard()) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch (error) {
      // Swallow expected policy errors to avoid noisy console output.
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'absolute';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.select();

  let result = false;
  try {
    result = document.execCommand('copy');
  } catch (error) {
    result = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return result;
}

function parseRawHttpRequest(rawText) {
  if (!rawText || !rawText.trim()) {
    throw new Error('Empty request');
  }

  const lines = rawText.split(/\r?\n/);
  const [requestLine] = lines;
  const [method, path] = requestLine.split(' ');

  if (!method || !path) {
    throw new Error('Invalid request line');
  }

  let host = '';
  const headers = {};
  let bodyIndex = lines.findIndex((line, idx) => idx > 0 && line.trim() === '');
  bodyIndex = bodyIndex === -1 ? lines.length : bodyIndex;

  for (let i = 1; i < bodyIndex; i += 1) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    headers[name] = value;
    if (name.toLowerCase() === 'host') {
      host = value;
    }
  }

  if (!host) {
    throw new Error('Missing Host header');
  }

  const protocol = headers['X-Forwarded-Proto'] || 'https';
  const url = `${protocol}://${host}${path}`;
  const body = lines.slice(bodyIndex + 1).join('\n') || null;

  return { method, url, headers, body };
}

function createTabGroup(container, panels, { onChange, activeClass = 'is-active' } = {}) {
  if (!container) {
    return { activate: noop };
  }

  const resolvePanels = () =>
    (typeof panels === 'string' ? $$(panels) : Array.isArray(panels) ? panels : []);

  const buttons = () => $$('button[data-target]', container);

  function activate(targetId) {
    if (!targetId) return;

    buttons().forEach((button) => {
      const isActive = button.getAttribute('data-target') === targetId;
      button.classList.toggle(activeClass, isActive);
      button.setAttribute('aria-selected', String(isActive));
    });

    resolvePanels().forEach((panel) => {
      panel.classList.toggle(activeClass, panel.id === targetId);
    });

    if (typeof onChange === 'function') {
      onChange(targetId);
    }
  }

  container.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-target]');
    if (!button || !container.contains(button)) return;
    event.preventDefault();
    activate(button.getAttribute('data-target'));
  });

  return { activate };
}

// ---------------------------------------------------------------------------
// Modal helper
// ---------------------------------------------------------------------------

function createModal(element) {
  if (!element) {
    return { open: noop, close: noop };
  }

  const close = () => element.classList.remove('is-open');
  const open = () => element.classList.add('is-open');

  element.addEventListener('click', (event) => {
    if (event.target === element) close();
  });

  const closeButtons = $$('.modal-close, [data-dismiss="modal"]', element);
  closeButtons.forEach((btn) => btn.addEventListener('click', close));

  return { open, close };
}

// ---------------------------------------------------------------------------
// Intercept controls
// ---------------------------------------------------------------------------

class InterceptController {
  constructor({ onSendToRepeater, onStatusUpdate, onNotify }) {
    this.onSendToRepeater = onSendToRepeater;
    this.onStatusUpdate = typeof onStatusUpdate === 'function' ? onStatusUpdate : noop;
    this.onNotify = typeof onNotify === 'function' ? onNotify : noop;
    this.isIntercepting = false;
    this.debuggerMode = false;
    this.currentRequest = null;
    this.queue = [];
    this.selectedIndex = -1;
    this.pollHandle = null;
    this.modifiedDirty = false;
    this.baseRequestText = '';
    this.originalRequestText = '';
    this.status = {
      interceptMode: false,
      debuggerMode: false,
      rewriteActive: false,
      queueLength: 0
    };

    this.elements = {
      toggle: $('#intercept-toggle'),
      debugger: $('#debugger-toggle'),
      forward: $('#forward-btn'),
      drop: $('#drop-btn'),
      sendToRepeater: $('#send-to-repeater-intercept-btn'),
      originalTextarea: $('#intercept-original'),
      modifiedTextarea: $('#intercept-modified'),
      meta: $('#intercept-meta'),
      queueList: $('#intercept-queue-list'),
      queueCount: $('#intercept-queue-count'),
      prev: $('#intercept-prev'),
      next: $('#intercept-next'),
      resetOriginal: $('#intercept-reset-original'),
      resetRewrite: $('#intercept-reset-rewrite'),
      copyModified: $('#intercept-copy-modified'),
      statusIntercept: $('#intercept-status-intercept'),
      statusDebugger: $('#intercept-status-debugger'),
      statusRewrite: $('#intercept-status-rewrite'),
      statusMessage: $('#intercept-status-message')
    };

    this.bindEvents();
    this.setDebuggerUi(false);
    this.updateUi();
    this.renderQueue();
    this.ensureDebuggerAttached();
    this.emitStatusUpdate({ error: null });
  }

  bindEvents() {
    this.elements.toggle?.addEventListener('click', () => this.toggleIntercept());
    this.elements.debugger?.addEventListener('click', () => this.toggleDebugger());
    this.elements.forward?.addEventListener('click', () => this.forwardCurrent());
    this.elements.drop?.addEventListener('click', () => this.dropCurrent());
    this.elements.sendToRepeater?.addEventListener('click', () => this.sendInterceptToRepeater());
    this.elements.prev?.addEventListener('click', () => this.moveSelection(-1));
    this.elements.next?.addEventListener('click', () => this.moveSelection(1));
    this.elements.resetOriginal?.addEventListener('click', () => this.resetToOriginal());
    this.elements.resetRewrite?.addEventListener('click', () => this.resetToRewrite());
    this.elements.copyModified?.addEventListener('click', () => this.copyModifiedText());
    this.elements.modifiedTextarea?.addEventListener('input', () => {
      this.modifiedDirty = true;
    });
    this.elements.queueList?.addEventListener('click', (event) => this.handleQueueInteraction(event));
  }

  setDebuggerUi(enabled) {
    const button = this.elements.debugger;
    if (!button) return;
    button.classList.toggle('btn-primary', enabled);
    button.textContent = enabled ? 'Debugger is on' : 'Debugger is off';
    button.title = enabled
      ? 'Debugger mode enabled - response bodies will be captured (debugging banner visible)'
      : 'Enable debugger mode to capture response bodies (shows debugging banner)';
  }

  updateUi() {
    const {
      toggle,
      forward,
      drop,
      sendToRepeater,
      originalTextarea,
      modifiedTextarea,
      meta
    } = this.elements;

    if (toggle) {
      toggle.textContent = this.isIntercepting ? 'Intercept is on' : 'Intercept is off';
      toggle.classList.toggle('btn-primary', this.isIntercepting);
      toggle.classList.toggle('btn-secondary', !this.isIntercepting);
    }

    const hasRequest = !!this.currentRequest;
    forward?.toggleAttribute('disabled', !hasRequest);
    drop?.toggleAttribute('disabled', !hasRequest);
    sendToRepeater?.toggleAttribute('disabled', !hasRequest);

    if (!hasRequest) {
      if (originalTextarea) {
        originalTextarea.value = '';
      }
      if (modifiedTextarea) {
        modifiedTextarea.value = '';
        modifiedTextarea.placeholder = this.isIntercepting
          ? '🚨 Intercept enabled — waiting for matching requests...'
          : '当前没有被拦截的请求';
      }
      this.modifiedDirty = false;
      if (meta) {
        meta.textContent = this.isIntercepting ? 'Waiting for requests…' : 'Idle';
      }
    } else if (modifiedTextarea) {
      modifiedTextarea.placeholder = '';
    }

    this.updateStatusPills();
  }

  async toggleIntercept() {
    const enabled = !this.isIntercepting;
    try {
      const response = await SafeChrome.sendMessage({
        action: 'toggle-intercept',
        enabled
      });

      if (response?.error) {
        this.setStatusMessage(response.error, 'error');
        return;
      }

      this.isIntercepting = Boolean(response?.interceptMode ?? enabled);
      this.updateStatusFromResponse(response);

      if (response?.warning) {
        this.setStatusMessage(response.warning, 'warning');
      } else {
        this.clearStatusMessage();
      }

      if (this.isIntercepting) {
        this.startPolling();
        await this.fetchInterceptQueue();
      } else {
        this.stopPolling();
        this.queue = [];
        this.selectedIndex = -1;
        this.clearCurrentView();
        this.renderQueue();
      }

      this.updateUi();
    } catch (error) {
      console.warn('Failed to toggle intercept', error);
      this.setStatusMessage(error.message || String(error), 'error');
    }
  }

  async toggleDebugger() {
    const next = !this.debuggerMode;
    const tabId = chrome?.devtools?.inspectedWindow?.tabId;

    try {
      const response = await SafeChrome.sendMessage({
        action: 'toggle-debugger-mode',
        enabled: next,
        tabId
      });

      if (response?.error) {
        this.setStatusMessage(response.error, 'error');
        return;
      }

      this.debuggerMode = Boolean(response?.debuggerMode ?? next);
      this.updateStatusFromResponse(response);

      if (response?.warning) {
        this.setStatusMessage(response.warning, 'warning');
      } else {
        this.clearStatusMessage();
      }
    } catch (error) {
      console.warn('Failed to toggle debugger mode', error);
      this.setStatusMessage(error.message || String(error), 'error');
    }
  }

  async ensureDebuggerAttached() {
    try {
      await SafeChrome.sendMessage({ action: 'ping' }).catch(() => {});
      const status = await SafeChrome.sendMessage({ action: 'get-debugger-status' });
      if (status?.error) {
        console.warn('Failed to read debugger status:', status.error);
        return;
      }

      const alreadyAttached =
        status?.debuggerMode &&
        Array.isArray(status.attachedTabs) &&
        status.attachedTabs.length > 0;

      if (alreadyAttached) {
        this.debuggerMode = true;
        this.updateStatusFromResponse({ debuggerMode: true });
        return;
      }

      const tabId = chrome?.devtools?.inspectedWindow?.tabId;
      const response = await SafeChrome.sendMessage({
        action: 'toggle-debugger-mode',
        enabled: true,
        tabId
      });

      if (response?.error) {
        console.warn('Failed to auto-enable debugger mode:', response.error);
        const friendlyMessage =
          response.error && response.error.includes('Receiving end does not exist')
            ? 'Debugger service worker unavailable. 请刷新页面或点击 “Debugger is off” 手动重试。'
            : response.error;
        this.setStatusMessage(friendlyMessage, 'error');
        this.onNotify({
          message: friendlyMessage,
          level: 'warning',
          source: 'Debugger'
        });
        return;
      }

      this.debuggerMode = Boolean(response?.debuggerMode ?? true);
      this.updateStatusFromResponse(response);
      if (response?.warning) {
        this.setStatusMessage(response.warning, 'warning');
      }
    } catch (error) {
      console.warn('ensureDebuggerAttached error:', error);
    }
  }

  startPolling() {
    this.stopPolling();
    this.pollHandle = setInterval(() => this.fetchInterceptQueue(), 800);
    this.fetchInterceptQueue();
  }

  stopPolling() {
    if (this.pollHandle) {
      clearInterval(this.pollHandle);
      this.pollHandle = null;
    }
  }

  async fetchInterceptQueue() {
    try {
      const response = await SafeChrome.sendMessage({ action: 'get-intercepted-requests' });
      if (response?.error) {
        this.setStatusMessage(response.error, 'error');
        return;
      }

      this.updateStatusFromResponse(response);

      const requests = Array.isArray(response?.requests) ? response.requests : [];
      this.queue = requests;
      this.status.queueLength = requests.length;

      if (!requests.length) {
        this.selectedIndex = -1;
        this.clearCurrentView();
        this.renderQueue();
        return;
      }

      const currentId = this.currentRequest?.interceptId;
      let index = requests.findIndex((item) => item.interceptId === currentId);
      if (index === -1) {
        index = this.selectedIndex >= 0 && this.selectedIndex < requests.length ? this.selectedIndex : 0;
      }
      if (index < 0) index = 0;

      const preserveText =
        this.modifiedDirty && currentId && requests[index].interceptId === currentId;

      this.selectedIndex = index;
      this.displayIntercept(requests[index], { preserveText });
      this.renderQueue();
    } catch (error) {
      console.warn('Failed to fetch intercept queue', error);
      this.setStatusMessage(error.message || String(error), 'error');
    }
  }

  displayIntercept(request, { preserveText = false } = {}) {
    if (!request) {
      this.clearCurrentView();
      return;
    }

    this.currentRequest = request;
    const queueIndex = this.queue.findIndex((item) => item.interceptId === request.interceptId);
    if (queueIndex !== -1) {
      this.selectedIndex = queueIndex;
    }

    const originalRepresentation = {
      ...request,
      requestHeaders: request.originalRequestHeaders,
      requestBody: request.originalRequestBody
    };

    this.originalRequestText = buildHttpRequestText(originalRepresentation);
    this.baseRequestText = buildHttpRequestText(request);

    if (this.elements.originalTextarea) {
      this.elements.originalTextarea.value = this.originalRequestText;
    }

    if (this.elements.modifiedTextarea && !preserveText) {
      this.elements.modifiedTextarea.value = this.baseRequestText;
      this.modifiedDirty = false;
    }

    if (this.elements.meta) {
      let summary = request.method;
      try {
        const url = new URL(request.url);
        summary = `${request.method} ${url.host}${url.pathname}`;
      } catch {
        summary = `${request.method} ${request.url}`;
      }

      if (request.rewriteApplied) {
        const aspects = [];
        if (request.rewriteInfo?.headersMutated) aspects.push('headers');
        if (request.rewriteInfo?.bodyMutated) aspects.push('body');
        if (request.rewriteInfo?.urlMutated) aspects.push('url');
        const label = aspects.length ? aspects.join(' & ') : 'rule';
        summary += ` • rewritten (${label})`;
      }
      this.elements.meta.textContent = summary;
    }

    this.updateUi();
  }

  clearCurrentView() {
    this.currentRequest = null;
    this.baseRequestText = '';
    this.originalRequestText = '';
    this.modifiedDirty = false;
    if (this.elements.originalTextarea) {
      this.elements.originalTextarea.value = '';
    }
    if (this.elements.modifiedTextarea) {
      this.elements.modifiedTextarea.value = '';
      this.elements.modifiedTextarea.placeholder = this.isIntercepting
        ? '🚨 Intercept enabled — waiting for matching requests...'
        : '当前没有被拦截的请求';
    }
    if (this.elements.meta) {
      this.elements.meta.textContent = this.isIntercepting ? 'Waiting for requests…' : 'Idle';
    }
    this.updateUi();
  }

  renderQueue() {
    const container = this.elements.queueList;
    if (!container) return;

    container.innerHTML = '';

    if (!this.queue.length) {
      const empty = document.createElement('div');
      empty.className = 'intercept-queue-empty';
      empty.textContent = this.isIntercepting
        ? 'No intercepted requests yet.'
        : 'Intercept disabled.';
      container.appendChild(empty);
      this.status.queueLength = 0;
      this.elements.prev?.setAttribute('disabled', 'true');
      this.elements.next?.setAttribute('disabled', 'true');
      this.updateStatusPills();
      this.emitStatusUpdate({ error: null });
      return;
    }

    this.queue.forEach((request, index) => {
      const item = document.createElement('div');
      item.className = 'intercept-queue-item';
      item.dataset.interceptId = String(request.interceptId);
      item.tabIndex = 0;
      if (index === this.selectedIndex) {
        item.classList.add('is-active');
      }

      const mainRow = document.createElement('div');
      mainRow.className = 'intercept-queue-main';

      const methodBadge = document.createElement('span');
      methodBadge.className = 'queue-method';
      methodBadge.textContent = request.method || 'GET';

      const urlSpan = document.createElement('span');
      urlSpan.className = 'intercept-queue-url';
      urlSpan.textContent = summarizeRequestForQueue(request);

      mainRow.append(methodBadge, urlSpan);

      const metaRow = document.createElement('div');
      metaRow.className = 'intercept-queue-meta';
      const relativeTime = formatRelativeTime(request.timestamp);
      if (request.rewriteApplied) {
        const badge = document.createElement('span');
        badge.className = 'badge-rewrite';
        badge.textContent = 'rewritten';
        metaRow.appendChild(badge);
      }
      if (relativeTime) {
        const timeSpan = document.createElement('span');
        timeSpan.textContent = relativeTime;
        metaRow.appendChild(timeSpan);
      }

      const actions = document.createElement('div');
      actions.className = 'intercept-queue-item-buttons';

      const forwardBtn = document.createElement('button');
      forwardBtn.type = 'button';
      forwardBtn.className = 'btn btn-ghost btn-xs';
      forwardBtn.dataset.queueAction = 'forward';
      forwardBtn.dataset.interceptId = String(request.interceptId);
      forwardBtn.textContent = 'Forward';

      const dropBtn = document.createElement('button');
      dropBtn.type = 'button';
      dropBtn.className = 'btn btn-ghost btn-xs';
      dropBtn.dataset.queueAction = 'drop';
      dropBtn.dataset.interceptId = String(request.interceptId);
      dropBtn.textContent = 'Drop';

      actions.append(forwardBtn, dropBtn);

      item.append(mainRow, metaRow, actions);
      container.appendChild(item);
    });

    this.status.queueLength = this.queue.length;
    const disableNav = this.queue.length <= 1;
    if (disableNav) {
      this.elements.prev?.setAttribute('disabled', 'true');
      this.elements.next?.setAttribute('disabled', 'true');
    } else {
      this.elements.prev?.removeAttribute('disabled');
      this.elements.next?.removeAttribute('disabled');
    }
    this.updateStatusPills();
    this.emitStatusUpdate({ error: null });
  }

  handleQueueInteraction(event) {
    const actionButton = event.target.closest('[data-queue-action]');
    if (actionButton) {
      const interceptId = actionButton.dataset.interceptId;
      if (!interceptId) return;
      event.preventDefault();
      event.stopPropagation();
      if (actionButton.dataset.queueAction === 'forward') {
        this.quickForward(interceptId);
      } else if (actionButton.dataset.queueAction === 'drop') {
        this.quickDrop(interceptId);
      }
      return;
    }

    const item = event.target.closest('.intercept-queue-item');
    if (!item) return;
    const interceptId = Number(item.dataset.interceptId);
    if (!Number.isFinite(interceptId)) return;
    const index = this.queue.findIndex((req) => req.interceptId === interceptId);
    if (index === -1) return;

    const request = this.queue[index];
    const preserveText =
      this.modifiedDirty && this.currentRequest?.interceptId === request.interceptId;
    this.selectedIndex = index;
    this.displayIntercept(request, { preserveText });
    this.renderQueue();
  }

  moveSelection(offset) {
    if (!this.queue.length) return;
    let nextIndex = this.selectedIndex + offset;
    if (nextIndex < 0) nextIndex = this.queue.length - 1;
    if (nextIndex >= this.queue.length) nextIndex = 0;
    const request = this.queue[nextIndex];
    const preserveText =
      this.modifiedDirty && this.currentRequest?.interceptId === request.interceptId;
    this.selectedIndex = nextIndex;
    this.displayIntercept(request, { preserveText });
    this.renderQueue();
    this.clearStatusMessage();
  }

  resetToOriginal() {
    if (!this.elements.modifiedTextarea) return;
    this.elements.modifiedTextarea.value = this.originalRequestText;
    this.modifiedDirty = true;
  }

  resetToRewrite() {
    if (!this.elements.modifiedTextarea) return;
    this.elements.modifiedTextarea.value = this.baseRequestText;
    this.modifiedDirty = false;
  }

  async copyModifiedText() {
    const textarea = this.elements.modifiedTextarea;
    if (!textarea || !textarea.value) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(textarea.value);
      } else {
        const dummy = document.createElement('textarea');
        dummy.value = textarea.value;
        document.body.appendChild(dummy);
        dummy.select();
        document.execCommand('copy');
        document.body.removeChild(dummy);
      }
      this.setStatusMessage('Modified request copied to clipboard', 'success');
      setTimeout(() => this.clearStatusMessage(), 2500);
    } catch (error) {
      console.warn('Failed to copy request', error);
      this.setStatusMessage('Copy failed: ' + (error.message || String(error)), 'error');
    }
  }

  buildOverrideFromEditor() {
    const textarea = this.elements.modifiedTextarea;
    if (!textarea || !this.currentRequest) {
      return null;
    }
    const text = textarea.value ?? '';
    if (!text) {
      return null;
    }
    if (text.trim() === this.baseRequestText.trim()) {
      return null;
    }

    const parsed = parseRawHttpRequest(text, this.currentRequest.url);
    if (!parsed.url) {
      throw new Error('Unable to parse edited request URL');
    }
    const methodUpper = (parsed.method || 'GET').toUpperCase();
    const override = {
      method: methodUpper,
      url: parsed.url,
      headers: (parsed.headers || []).filter((header) => header?.name)
    };

    if (!['GET', 'HEAD'].includes(methodUpper)) {
      override.postData = parsed.body;
    }

    return override;
  }

  async quickForward(interceptId) {
    const id = Number(interceptId);
    if (!Number.isFinite(id)) return;
    if (this.currentRequest?.interceptId === id) {
      await this.forwardCurrent();
      return;
    }
    try {
      const response = await SafeChrome.sendMessage({
        action: 'forward-request',
        interceptId: id
      });
      if (response?.error) {
        this.setStatusMessage(response.error, 'error');
        return;
      }
      this.setStatusMessage('Request forwarded', 'success');
      await this.fetchInterceptQueue();
    } catch (error) {
      console.warn('Failed to forward intercept', error);
      this.setStatusMessage(error.message || String(error), 'error');
    }
  }

  async quickDrop(interceptId) {
    const id = Number(interceptId);
    if (!Number.isFinite(id)) return;
    if (this.currentRequest?.interceptId === id) {
      await this.dropCurrent();
      return;
    }
    try {
      const response = await SafeChrome.sendMessage({
        action: 'drop-request',
        interceptId: id
      });
      if (response?.error) {
        this.setStatusMessage(response.error, 'error');
        return;
      }
      this.setStatusMessage('Request dropped', 'info');
      await this.fetchInterceptQueue();
    } catch (error) {
      console.warn('Failed to drop intercept', error);
      this.setStatusMessage(error.message || String(error), 'error');
    }
  }

  updateStatusFromResponse(data = {}) {
    if (typeof data.interceptMode === 'boolean') {
      this.status.interceptMode = data.interceptMode;
      this.isIntercepting = data.interceptMode;
    }
    if (typeof data.debuggerMode === 'boolean') {
      this.status.debuggerMode = data.debuggerMode;
      this.debuggerMode = data.debuggerMode;
    }
    if (typeof data.rewriteActive === 'boolean') {
      this.status.rewriteActive = data.rewriteActive;
    }
    if (typeof data.queueLength === 'number') {
      this.status.queueLength = data.queueLength;
    }
    this.updateStatusPills();
    this.emitStatusUpdate({ error: null });
  }

  updateStatusPills() {
    setPillState(this.elements.statusIntercept, {
      active: this.status.interceptMode,
      activeText: 'Intercept on',
      inactiveText: 'Intercept off',
      activeClass: 'is-success',
      inactiveClass: 'is-muted'
    });

    setPillState(this.elements.statusDebugger, {
      active: this.status.debuggerMode,
      activeText: 'Debugger on',
      inactiveText: 'Debugger off',
      activeClass: 'is-info',
      inactiveClass: 'is-warning'
    });

    setPillState(this.elements.statusRewrite, {
      active: this.status.rewriteActive,
      activeText: 'Rewrite active',
      inactiveText: 'Rewrite idle',
      activeClass: 'is-info',
      inactiveClass: 'is-muted'
    });

    if (this.elements.queueCount) {
      const queueLength =
        typeof this.status.queueLength === 'number' ? this.status.queueLength : this.queue.length;
      this.elements.queueCount.textContent = String(queueLength);
    }

    this.setDebuggerUi(this.status.debuggerMode);
  }

  emitStatusUpdate(extra = {}) {
    if (typeof this.onStatusUpdate === 'function') {
      this.onStatusUpdate({ ...this.status, ...extra });
    }
  }

  setStatusMessage(message, level = 'info') {
    const element = this.elements.statusMessage;
    if (!element) return;
    element.classList.remove('is-info', 'is-error', 'is-success', 'is-warning');

    if (!message) {
      element.hidden = true;
      element.textContent = '';
      this.emitStatusUpdate({ error: null });
      return;
    }

    if (level === 'error') {
      element.classList.add('is-error');
    } else if (level === 'success') {
      element.classList.add('is-success');
    } else if (level === 'warning') {
      element.classList.add('is-warning');
    } else {
      element.classList.add('is-info');
    }
    element.hidden = false;
    element.textContent = message;

    if (level === 'error' || level === 'warning') {
      this.onNotify({ message, level, source: 'Intercept' });
      this.emitStatusUpdate({ error: message });
    } else {
      this.emitStatusUpdate({ error: null });
    }
  }

  clearStatusMessage() {
    this.setStatusMessage('');
  }

  async forwardCurrent() {
    if (!this.currentRequest?.interceptId) return;
    const interceptId = this.currentRequest.interceptId;
    let override = null;
    try {
      override = this.buildOverrideFromEditor();
    } catch (error) {
      this.setStatusMessage(error.message || String(error), 'error');
      return;
    }

    this.elements.forward?.setAttribute('disabled', 'true');

    try {
      const response = await SafeChrome.sendMessage({
        action: 'forward-request',
        interceptId,
        override
      });
      if (response?.error) {
        this.setStatusMessage(response.error, 'error');
        return;
      }
      this.setStatusMessage('Request forwarded', 'success');
      this.modifiedDirty = false;
      await this.fetchInterceptQueue();
    } catch (error) {
      console.warn('Failed to forward intercept', error);
      this.setStatusMessage(error.message || String(error), 'error');
    } finally {
      this.updateUi();
    }
  }

  async dropCurrent() {
    if (!this.currentRequest?.interceptId) return;
    const interceptId = this.currentRequest.interceptId;
    this.elements.drop?.setAttribute('disabled', 'true');
    try {
      const response = await SafeChrome.sendMessage({
        action: 'drop-request',
        interceptId
      });
      if (response?.error) {
        this.setStatusMessage(response.error, 'error');
        return;
      }
      this.setStatusMessage('Request dropped', 'info');
      await this.fetchInterceptQueue();
    } catch (error) {
      console.warn('Failed to drop intercept', error);
      this.setStatusMessage(error.message || String(error), 'error');
    } finally {
      this.updateUi();
    }
  }

  sendInterceptToRepeater() {
    if (!this.currentRequest || typeof this.onSendToRepeater !== 'function') return;
    const modifiedText = this.elements.modifiedTextarea?.value || this.baseRequestText;
    const parsed = parseRawHttpRequest(modifiedText, this.currentRequest.url);
    this.onSendToRepeater({
      title: `${this.currentRequest.method} ${getHost(this.currentRequest.url)}`,
      url: this.currentRequest.url,
      requestText: modifiedText,
      richRequest: {
        url: parsed.url,
        method: parsed.method,
        headersArray: parsed.headers,
        bodyText: parsed.body,
        rawRequest: modifiedText
      }
    });
  }

  handleExternalIntercept(request) {
    if (!this.isIntercepting) return;
    this.fetchInterceptQueue();
  }
}

// ---------------------------------------------------------------------------
// History view + filtering
// ---------------------------------------------------------------------------

class HistoryController {
  constructor({ onSendToRepeater }) {
    this.onSendToRepeater = onSendToRepeater;
    this.history = [];
    this.filtered = [];
    this.selected = null;
    this.autoRefreshHandle = null;
    this.quickFilterMenu = $('#quick-filters');
    this.splitContainer = $('#history-panel .split--rows');
    this.historyTable = $('#history-table');
    this.historyTableBody = $('#history-tbody');
    this.historyHeaderRow = $('#history-header-row');
    this.quickFilterInputs = {
      host: $('#history-filter-host'),
      methodTabs: $('#history-method-tabs'),
      statusTabs: $('#history-status-tabs')
    };
    this.quickFilterResetButton = $('#history-reset-quick-filters');
    this.columnManagerBtn = $('#column-manager-btn');
    this.columnManager = $('#column-manager');
    this.columnManagerClose = $('#column-manager-close');
    this.columnManagerOptions = $('#column-manager-options');
    this.contextMenu = $('#history-context-menu');
    this.preferencesKey = 'burp-history-preferences';
    this.rawPreferences = this.loadPreferences();
    this.quickFilters = {
      host: this.rawPreferences.quickFilters?.host || '',
      method: this.rawPreferences.quickFilters?.method || '',
      status: this.rawPreferences.quickFilters?.status || ''
    };
    this.columnDefs = this.initializeColumns();
    this.sortState = this.rawPreferences.sortState || { columnId: 'index', direction: 'desc' };
    if (!this.columnDefs.some((col) => col.id === this.sortState.columnId && col.visible)) {
      this.sortState = { columnId: 'index', direction: 'desc' };
    }
    this.contextMenuTarget = null;
    this.quickFilterDebounce = null;
    this.historySearchDebounce = null;
    this.historySearchQueryRaw = '';
    this.historySearchQuery = '';
    this.responseSearchState = { query: '', matches: [], activeIndex: -1, filter: false };
    this.responseSearchDebounce = null;

    this.elements = {
      tableBody: $('#history-tbody'),
      filterStatus: $('#filter-status'),
      sendToRepeater: $('#send-to-repeater-btn'),
      refreshResponse: $('#refresh-response-btn'),
      collapseToggle: $('#history-collapse-btn'),
      viewerPanel: $('#history-viewer'),
      requestRaw: $('#request-raw-content'),
      requestPretty: $('#request-pretty-content'),
      requestHeaders: $('#request-headers-content'),
      requestHex: $('#request-hex-content'),
      requestPrettyContainer: $('#request-pretty'),
      requestPrettyTab: $('#request-view [data-target="request-pretty"]'),
      responseRaw: $('#response-raw-content'),
      responsePretty: $('#response-pretty-content'),
      responseHeaders: $('#response-headers-content'),
      responseHex: $('#response-hex-content'),
      responsePrettyContainer: $('#response-pretty'),
      responsePrettyTab: $('#response-view [data-target="response-pretty"]'),
      responseWarning: $('#response-warning-banner'),
      responseSearch: {
        input: $('#response-search-input'),
        prev: $('#response-search-prev'),
        next: $('#response-search-next'),
        counter: $('#response-search-count'),
        filter: $('#response-search-filter'),
        summary: $('#response-search-summary')
      },
      historySearch: {
        input: $('#history-search-input'),
        clear: $('#history-search-clear'),
        counter: $('#history-search-counter')
      },
      collapseLabel: { show: 'Show details', hide: 'Hide details' }
    };
    if (this.elements.responseSearch.filter) {
      this.elements.responseSearch.filter.checked = this.responseSearchState.filter;
    }
    if (this.elements.historySearch.input) {
      this.elements.historySearch.input.value = this.historySearchQueryRaw || '';
    }

    this.copyBuffers = {
      request: { url: '', host: '', headers: '', body: '' },
      response: { status: '', headers: '', body: '' }
    };
    this.copyFeedbackTimers = new Map();
    this.inlineCopyTimers = new Map();
    this.activeRequestTab = 'request-raw';
    this.activeResponseTab = 'response-raw';
    this.hasInteractedWithRequestTabs = false;
    this.hasInteractedWithResponseTabs = false;
    this.suppressRequestTabChange = false;
    this.suppressResponseTabChange = false;
    this.renderColumnManagerOptions();
    this.renderHistoryHeader();
    this.applyQuickFiltersToUI();

    this.filterModal = createModal($('#filter-modal'));
    this.filterConfig = {
      url: '',
      methods: [],
      status: '',
      mime: '',
      sizeOperator: '>',
      sizeValue: '',
      timeOperator: '>',
      timeValue: '',
      hideJs: true,
      hideImages: true,
      hideCss: false,
      hideFonts: false,
      excludeHosts: [],
      excludePaths: [],
      excludeKeywords: []
    };

    if (this.rawPreferences.filters) {
      this.filterConfig = { ...this.filterConfig, ...this.rawPreferences.filters };
    }

    this.normalizeFilterConfig();

    this.initSplitResizer();
    this.initCollapseToggle();
    this.initViewerTabs();
    this.renderEmptyRequestDetails();
    this.renderEmptyResponseDetails();
    this.splitResizer?.refresh();

    this.bindEvents();
    this.loadHistory();
    this.startAutoRefresh();
  }

  bindEvents() {
    $('#advanced-filter-btn')?.addEventListener('click', () => this.showFilterModal());
    $('#clear-filters-btn')?.addEventListener('click', () => this.clearFilters());
    $('#cancel-filter-btn')?.addEventListener('click', () => this.filterModal.close());
    $('#apply-filters-btn')?.addEventListener('click', () => this.applyFiltersFromForm());
    $('#clear-history')?.addEventListener('click', () => this.clearHistory());

    const quickFilterTrigger = $('#filter-presets-btn');
    if (quickFilterTrigger && this.quickFilterMenu) {
      quickFilterTrigger.addEventListener('click', (event) => this.toggleQuickFilters(event));
      this.quickFilterMenu.addEventListener('click', (event) => this.handleQuickFilter(event));
    }

    $('#history-search-input')?.addEventListener('input', (event) => this.scheduleHistorySearch(event.target.value));
    $('#history-search-input')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.performHistorySearch(event.target.value, { preserveSelection: false, scroll: true });
      }
    });
    $('#history-search-input')?.addEventListener('search', (event) => {
      this.performHistorySearch(event.target.value, { preserveSelection: false, scroll: true });
    });
    $('#history-search-clear')?.addEventListener('click', () => this.clearHistorySearch());

    this.elements.sendToRepeater?.addEventListener('click', () => this.sendSelectedToRepeater());
    this.elements.refreshResponse?.addEventListener('click', () => this.refreshSelectedResponse());

    document.querySelectorAll('.viewer-actions').forEach((actions) => {
      actions.addEventListener('click', (event) => this.handleViewerAction(event));
    });

    this.quickFilterInputs.host?.addEventListener('input', () => this.scheduleQuickFilterChange());
    this.quickFilterInputs.methodTabs?.addEventListener('click', (event) => this.handleMethodQuickFilter(event));
    this.quickFilterInputs.statusTabs?.addEventListener('click', (event) => this.handleStatusQuickFilter(event));
    const responseSearch = this.elements.responseSearch || {};
    responseSearch.input?.addEventListener('input', () => this.scheduleResponseSearch());
    responseSearch.input?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.performResponseSearch({ preserveIndex: false, scroll: false });
      }
    });
    responseSearch.input?.addEventListener('search', () => this.performResponseSearch({ preserveIndex: false, scroll: false }));
    responseSearch.prev?.addEventListener('click', () => this.focusPreviousResponseMatch());
    responseSearch.next?.addEventListener('click', () => this.focusNextResponseMatch());
    responseSearch.filter?.addEventListener('change', (event) => this.toggleResponseSearchFilter(event.target.checked));
    responseSearch.summary?.addEventListener('click', (event) => this.handleResponseSummaryClick(event));
    
    this.quickFilterResetButton?.addEventListener('click', () => this.resetQuickFilters());

    this.columnManagerBtn?.addEventListener('click', (event) => this.toggleColumnManager(event));
    this.columnManagerClose?.addEventListener('click', () => this.hideColumnManager());
    this.columnManager?.addEventListener('click', (event) => event.stopPropagation());

    this.historyTableBody?.addEventListener('click', (event) => this.handleHistoryClick(event));
    this.historyTableBody?.addEventListener('contextmenu', (event) => this.handleHistoryContextMenu(event));

    this.contextMenu?.addEventListener('click', (event) => this.handleContextMenuAction(event));

    this.boundDocumentClick = this.handleDocumentClick.bind(this);
    document.addEventListener('click', this.boundDocumentClick);
    document.addEventListener('contextmenu', this.boundDocumentClick);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        this.hideContextMenu();
        this.hideColumnManager();
      }
    });
  }

  initSplitResizer() {
    const container = this.splitContainer;
    const topPane = $('#history-list');
    const bottomPane = $('#history-viewer');
    const handle = $('#history-panel .split-resizer');

    if (container && topPane && bottomPane && handle) {
      this.splitResizer = new SplitViewResizer({
        container,
        first: topPane,
        second: bottomPane,
        handle,
        orientation: 'horizontal',
        storageKey: 'burp-history-split',
        minFirst: 60,
        minSecond: 60,
        defaultRatio: 0.55,
        keyboardStep: 40
      });
    }
  }

  loadPreferences() {
    try {
      const stored = localStorage.getItem(this.preferencesKey);
      return stored ? JSON.parse(stored) : {};
    } catch (error) {
      console.warn('Failed to load history preferences:', error);
      return {};
    }
  }

  savePreferences() {
    const columnState = {};
    this.columnDefs.forEach((column) => {
      columnState[column.id] = {
        visible: column.locked ? true : column.visible,
        width: column.width || column.minWidth
      };
    });

    const payload = {
      sortState: this.sortState,
      quickFilters: this.quickFilters,
      filters: this.filterConfig,
      columns: columnState
    };

    try {
      localStorage.setItem(this.preferencesKey, JSON.stringify(payload));
      this.rawPreferences = payload;
    } catch (error) {
      console.warn('Failed to persist history preferences:', error);
    }
  }

  initializeColumns() {
    const defaults = [
      { id: 'index', label: '#', width: 56, minWidth: 44, sortable: true, sortKey: 'timestamp', align: 'right', visible: true, resizable: false, locked: true },
      { id: 'host', label: 'Host', width: 200, minWidth: 120, sortable: true, sortKey: 'host', visible: true, resizable: true },
      { id: 'method', label: 'Method', width: 70, minWidth: 60, sortable: true, sortKey: 'method', align: 'center', visible: true, resizable: true },
      { id: 'url', label: 'URL', width: 320, minWidth: 180, sortable: true, sortKey: 'url', visible: true, resizable: true, flexible: true },
      { id: 'status', label: 'Status', width: 70, minWidth: 60, sortable: true, sortKey: 'status', align: 'center', visible: true, resizable: true },
      { id: 'length', label: 'Length', width: 90, minWidth: 70, sortable: true, sortKey: 'length', align: 'right', visible: true, resizable: true },
      { id: 'time', label: 'Time', width: 90, minWidth: 70, sortable: true, sortKey: 'time', align: 'right', visible: true, resizable: true },
      { id: 'mime', label: 'MIME type', width: 140, minWidth: 100, sortable: true, sortKey: 'mime', visible: true, resizable: true }
    ];

    const storedColumns = this.rawPreferences.columns || {};
    return defaults.map((column) => {
      const saved = storedColumns[column.id] || {};
      const width = Number.isFinite(saved.width) ? saved.width : column.width;
      const visible = column.locked ? true : saved.visible ?? column.visible;
      return { ...column, width, visible };
    });
  }

  renderColumnManagerOptions() {
    if (!this.columnManagerOptions) return;
    this.columnManagerOptions.innerHTML = '';

    const fragment = document.createDocumentFragment();
    this.columnDefs.forEach((column) => {
      if (column.locked) return;
      const option = document.createElement('label');
      option.className = 'column-menu-option';
      option.setAttribute('role', 'menuitemcheckbox');
      option.setAttribute('aria-checked', String(column.visible));

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = column.visible;
      checkbox.dataset.columnId = column.id;
      checkbox.addEventListener('change', (event) => this.toggleColumnVisibility(column, event.target.checked));

      const label = document.createElement('span');
      label.textContent = column.label;

      option.appendChild(checkbox);
      option.appendChild(label);
      fragment.appendChild(option);
    });

    this.columnManagerOptions.appendChild(fragment);
  }

  normalizeFilterConfig() {
    this.filterConfig.excludeHosts = normalizeFilterList(this.filterConfig.excludeHosts);
    this.filterConfig.excludePaths = normalizeFilterList(this.filterConfig.excludePaths);
    this.filterConfig.excludeKeywords = normalizeFilterList(this.filterConfig.excludeKeywords);
  }

  renderHistoryHeader() {
    if (!this.historyHeaderRow) return;
    this.historyHeaderRow.innerHTML = '';

    const fragment = document.createDocumentFragment();
    this.columnDefs.forEach((column) => {
      if (!column.visible) return;
      const th = document.createElement('th');
      th.className = 'history-th';
      th.dataset.columnId = column.id;
      if (column.sortable) {
        th.classList.add('sortable');
        th.addEventListener('click', (event) => {
          if (event.target.closest('.column-resizer')) return;
          this.handleHeaderClick(column);
        });
      }
      if (column.align) {
        th.classList.add(`col-align-${column.align}`);
      }

      th.style.width = `${column.width}px`;
      th.style.minWidth = `${column.minWidth}px`;
      if (!column.flexible) {
        th.style.maxWidth = `${column.width}px`;
      }

      const label = document.createElement('span');
      label.className = 'history-header-label';
      label.textContent = column.label;
      th.appendChild(label);

      const sortIndicator = document.createElement('span');
      sortIndicator.className = 'history-sort-indicator';
      th.appendChild(sortIndicator);

      if (column.resizable !== false) {
        const resizer = document.createElement('div');
        resizer.className = 'column-resizer';
        resizer.addEventListener('pointerdown', (event) => this.startColumnResize(event, column, th));
        th.appendChild(resizer);
      }

      fragment.appendChild(th);
    });

    this.historyHeaderRow.appendChild(fragment);
    this.updateSortIndicators();
  }

  startColumnResize(event, column, headerCell) {
    event.preventDefault();
    event.stopPropagation();
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startWidth = column.width || headerCell.getBoundingClientRect().width;
    const minWidth = column.minWidth || 60;
    headerCell.setPointerCapture(pointerId);
    headerCell.classList.add('is-resizing');
    const resizer = headerCell.querySelector('.column-resizer');
    resizer?.classList.add('is-active');

    const onMove = (moveEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const delta = moveEvent.clientX - startX;
      const newWidth = Math.max(minWidth, Math.round(startWidth + delta));
      this.applyColumnWidth(column, newWidth);
    };

    const onUp = (upEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      headerCell.releasePointerCapture(pointerId);
      headerCell.classList.remove('is-resizing');
      const resizer = headerCell.querySelector('.column-resizer');
      resizer?.classList.remove('is-active');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      this.savePreferences();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  applyColumnWidth(column, width) {
    column.width = width;
    const headerCell = this.historyHeaderRow?.querySelector(`th[data-column-id="${column.id}"]`);
    if (headerCell) {
      headerCell.style.width = `${width}px`;
      headerCell.style.minWidth = `${column.minWidth}px`;
      if (!column.flexible) {
        headerCell.style.maxWidth = `${width}px`;
      } else {
        headerCell.style.maxWidth = '';
      }
    }

    this.historyTableBody
      ?.querySelectorAll(`td[data-column-id="${column.id}"]`)
      .forEach((cell) => {
        cell.style.width = `${width}px`;
        cell.style.minWidth = `${column.minWidth}px`;
        if (!column.flexible) {
          cell.style.maxWidth = `${width}px`;
        } else {
          cell.style.maxWidth = '';
        }
      });
  }

  toggleColumnVisibility(column, visible) {
    if (column.locked) return;
    const visibleCount = this.columnDefs.filter((col) => col.visible && !col.locked).length;
    if (!visible && visibleCount <= 1) {
      // Prevent hiding all columns
      this.columnManagerOptions
        ?.querySelector(`input[data-column-id="${column.id}"]`)
        ?.setAttribute('checked', 'true');
      return;
    }

    column.visible = visible;
    if (!visible && this.sortState?.columnId === column.id) {
      this.sortState = { columnId: 'index', direction: 'desc' };
    }
    this.renderColumnManagerOptions();
    this.renderHistoryHeader();
    this.applySort();
    this.renderHistory();
    this.savePreferences();
  }

  applyQuickFiltersToUI() {
    if (this.quickFilterInputs.host) {
      this.quickFilterInputs.host.value = this.quickFilters.host || '';
    }
    this.updateQuickFilterTabs(this.quickFilterInputs.methodTabs, this.quickFilters.method, 'method');
    this.updateQuickFilterTabs(this.quickFilterInputs.statusTabs, this.quickFilters.status, 'status');
    const searchInput = $('#history-search-input');
    if (searchInput) {
      searchInput.value = this.historySearchQueryRaw || '';
    }
    this.updateHistorySearchCounter();
  }

  updateQuickFilterTabs(container, value, attr) {
    if (!container) return;
    const buttons = container.querySelectorAll('.pill');
    buttons.forEach((button) => {
      const key = attr === 'method' ? button.dataset.method ?? '' : button.dataset.status ?? '';
      const isActive = key === (value || '');
      button.classList.toggle('is-active', isActive);
      button.setAttribute('aria-selected', String(isActive));
    });
  }

  initViewerTabs() {
    const requestNav = $('#request-view [data-tab-group="request-detail-tabs"]');
    const responseNav = $('#response-view [data-tab-group="response-detail-tabs"]');

    if (requestNav) {
      this.requestTabs = createTabGroup(requestNav, '#request-view .viewer-text', {
        onChange: (target) => {
          this.activeRequestTab = target;
          if (!this.suppressRequestTabChange) {
            this.hasInteractedWithRequestTabs = true;
          }
        }
      });
      this.activateRequestTab(this.activeRequestTab, true);
    }

    if (responseNav) {
      this.responseTabs = createTabGroup(responseNav, '#response-view .viewer-text', {
        onChange: (target) => {
          this.activeResponseTab = target;
          if (!this.suppressResponseTabChange) {
            this.hasInteractedWithResponseTabs = true;
          }
        }
      });
      this.activateResponseTab(this.activeResponseTab, true);
    }
  }

  scheduleQuickFilterChange() {
    clearTimeout(this.quickFilterDebounce);
    this.quickFilterDebounce = setTimeout(() => this.handleQuickFilterChange(), 180);
  }

  handleQuickFilterChange() {
    this.quickFilters = {
      ...this.quickFilters,
      host: (this.quickFilterInputs.host?.value || '').trim()
    };
    this.savePreferences();
    this.applyFilters();
    this.quickFilterDebounce = null;
  }

  handleMethodQuickFilter(event) {
    const button = event.target.closest('.pill[data-method]');
    if (!button) return;
    event.preventDefault();
    const value = button.dataset.method || '';
    if (this.quickFilters.method === value) return;
    this.quickFilters.method = value;
    this.updateQuickFilterTabs(this.quickFilterInputs.methodTabs, value, 'method');
    this.savePreferences();
    this.applyFilters();
  }

  handleStatusQuickFilter(event) {
    const button = event.target.closest('.pill[data-status]');
    if (!button) return;
    event.preventDefault();
    const value = button.dataset.status || '';
    if (this.quickFilters.status === value) return;
    this.quickFilters.status = value;
    this.updateQuickFilterTabs(this.quickFilterInputs.statusTabs, value, 'status');
    this.savePreferences();
    this.applyFilters();
  }

  resetQuickFilters() {
    if (this.quickFilterInputs.host) this.quickFilterInputs.host.value = '';
    this.quickFilters = { host: '', method: '', status: '' };
    this.applyQuickFiltersToUI();
    this.savePreferences();
    this.applyFilters();
  }

  scheduleHistorySearch(value) {
    const nextQuery = (value || '').trim();
    this.historySearchQueryRaw = nextQuery;
    this.historySearchQuery = nextQuery.toLowerCase();
    const clearButton = $('#history-search-clear');
    const counter = $('#history-search-counter');
    if (clearButton) clearButton.hidden = nextQuery.length === 0;
    if (counter && nextQuery.length === 0) {
      counter.hidden = true;
      counter.textContent = '';
    }
    clearTimeout(this.historySearchDebounce);
    this.historySearchDebounce = setTimeout(() => {
      this.performHistorySearch(nextQuery, { preserveSelection: true });
    }, 180);
  }

  performHistorySearch(query, { preserveSelection = true } = {}) {
    clearTimeout(this.historySearchDebounce);
    this.historySearchDebounce = null;
    const normalized = (query || '').trim();
    this.historySearchQueryRaw = normalized;
    this.historySearchQuery = normalized.toLowerCase();
    if (!preserveSelection) {
      this.selected = null;
    }
    this.applyFilters();
  }

  clearHistorySearch() {
    const input = $('#history-search-input');
    if (input) input.value = '';
    clearTimeout(this.historySearchDebounce);
    this.historySearchDebounce = null;
    this.historySearchQueryRaw = '';
    this.historySearchQuery = '';
    this.applyFilters();
    this.updateHistorySearchCounter();
    const clearButton = $('#history-search-clear');
    if (clearButton) clearButton.hidden = true;
    const counter = $('#history-search-counter');
    if (counter) {
      counter.hidden = true;
      counter.textContent = '';
    }
  }

  scheduleResponseSearch() {
    clearTimeout(this.responseSearchDebounce);
    this.responseSearchDebounce = setTimeout(() => this.performResponseSearch({ preserveIndex: false, scroll: false }), 180);
  }

  performResponseSearch({ preserveIndex = false, scroll = true } = {}) {
    const search = this.elements.responseSearch || {};
    const query = (search.input?.value || '').trim();
    clearTimeout(this.responseSearchDebounce);
    this.responseSearchDebounce = null;

    if (!query) {
      this.clearResponseSearchHighlights();
      this.responseSearchState.query = '';
      this.updateResponseSearchCounter();
      this.updateResponseSearchSummary();
      return;
    }

    const previousIndex = preserveIndex ? this.responseSearchState.activeIndex : -1;
    this.clearResponseSearchHighlights();
    this.responseSearchState.query = query;

    const matches = [];
    matches.push(...this.highlightResponseContainer(this.elements.responseRaw, query, 'response-raw'));
    matches.push(...this.highlightResponseContainer(this.elements.responsePretty, query, 'response-pretty'));

    this.responseSearchState.matches = matches;

    if (matches.length) {
      const targetIndex = preserveIndex && previousIndex >= 0
        ? Math.min(previousIndex, matches.length - 1)
        : 0;
      this.focusResponseMatch(targetIndex, { scroll });
    } else {
      this.responseSearchState.activeIndex = -1;
    }

    this.updateResponseSearchCounter();
    this.updateResponseSearchSummary();
  }

  focusResponseMatch(index, { scroll = true } = {}) {
    const matches = this.responseSearchState.matches;
    if (!matches.length) {
      this.responseSearchState.activeIndex = -1;
      this.updateResponseSearchCounter();
      this.updateResponseSearchSummary();
      return;
    }

    const total = matches.length;
    const normalized = ((index % total) + total) % total;
    this.responseSearchState.activeIndex = normalized;

    matches.forEach((match, idx) => {
      match.element.classList.toggle('is-active', idx === normalized);
    });

    const activeMatch = matches[normalized];
    if (activeMatch?.targetId && this.activeResponseTab !== activeMatch.targetId) {
      this.suppressResponseTabChange = true;
      this.activateResponseTab(activeMatch.targetId, true);
      this.suppressResponseTabChange = false;
    }

    if (scroll && activeMatch?.element?.scrollIntoView) {
      activeMatch.element.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    }

    this.updateResponseSearchCounter();
    this.updateResponseSearchSummary();
  }

  focusNextResponseMatch() {
    if (!this.responseSearchState.matches.length) return;
    this.focusResponseMatch(this.responseSearchState.activeIndex + 1);
  }

  focusPreviousResponseMatch() {
    if (!this.responseSearchState.matches.length) return;
    this.focusResponseMatch(this.responseSearchState.activeIndex - 1);
  }

  toggleResponseSearchFilter(checked) {
    this.responseSearchState.filter = Boolean(checked);
    this.updateResponseSearchSummary();
  }

  handleResponseSummaryClick(event) {
    const item = event.target.closest('[data-match-index]');
    if (!item) return;
    const index = Number(item.dataset.matchIndex);
    if (Number.isNaN(index)) return;
    this.focusResponseMatch(index, { scroll: true });
  }

  clearResponseSearchHighlights() {
    const roots = [this.elements.responseRaw, this.elements.responsePretty];
    roots.forEach((root) => {
      if (!root) return;
      const marks = root.querySelectorAll('mark[data-search-highlight="response"]');
      marks.forEach((mark) => {
        const text = document.createTextNode(mark.textContent || '');
        mark.replaceWith(text);
      });
      root.normalize();
    });
    this.responseSearchState.matches = [];
    this.responseSearchState.activeIndex = -1;
  }

  highlightResponseContainer(container, query, targetId) {
    if (!container || !query) return [];
    const matches = [];
    const regex = new RegExp(escapeRegExp(query), 'gi');
    const contextSize = 48;

    const traverse = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        let current = node;
        while (current) {
          const text = current.nodeValue;
          if (!text) break;
          regex.lastIndex = 0;
          const match = regex.exec(text);
          if (!match) break;

          const matchLength = match[0].length;
          if (matchLength === 0) break;

          const beforeNode = current;
          const highlightNode = current.splitText(match.index);
          const afterNode = highlightNode.splitText(matchLength);
          const matchText = highlightNode.nodeValue;
          const mark = document.createElement('mark');
          mark.dataset.searchHighlight = 'response';
          mark.textContent = matchText;
          highlightNode.parentNode.replaceChild(mark, highlightNode);

          const beforeContext = beforeNode.nodeValue.slice(-contextSize);
          const afterContext = afterNode.nodeValue.slice(0, contextSize);
          matches.push({
            element: mark,
            targetId,
            before: beforeContext,
            term: matchText,
            after: afterContext
          });

          current = afterNode;
        }
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === 'MARK' && node.dataset.searchHighlight === 'response') {
          return;
        }
        Array.from(node.childNodes).forEach(traverse);
      }
    };

    traverse(container);
    return matches;
  }

  updateResponseSearchCounter() {
    const search = this.elements.responseSearch || {};
    const counter = search.counter;
    if (!counter) return;
    const total = this.responseSearchState.matches.length;
    const queryActive = Boolean(this.responseSearchState.query);

    if (!queryActive) {
      counter.hidden = true;
      counter.textContent = '';
      search.prev?.setAttribute('disabled', 'true');
      search.next?.setAttribute('disabled', 'true');
      return;
    }

    counter.hidden = false;
    if (total) {
      counter.textContent = `${this.responseSearchState.activeIndex + 1} / ${total}`;
      search.prev?.toggleAttribute('disabled', total < 2);
      search.next?.toggleAttribute('disabled', total < 2);
    } else {
      counter.textContent = '0 / 0';
      search.prev?.setAttribute('disabled', 'true');
      search.next?.setAttribute('disabled', 'true');
    }
  }

  updateResponseSearchSummary() {
    const search = this.elements.responseSearch || {};
    const summary = search.summary;
    if (!summary) return;

    const { filter, query, matches, activeIndex } = this.responseSearchState;
    if (!filter || !query || !matches.length) {
      summary.hidden = true;
      summary.innerHTML = '';
      return;
    }

    const items = matches.map((match, idx) => {
      const sourceLabel = match.targetId === 'response-pretty' ? 'Pretty' : 'Raw';
      const snippetHtml = `${escapeHtml(match.before || '')}<span class="search-summary-highlight">${escapeHtml(match.term || '')}</span>${escapeHtml(match.after || '')}`;
      const activeClass = idx === activeIndex ? ' is-active' : '';
      return `<button type="button" class="search-summary-item${activeClass}" data-match-index="${idx}"><span class="search-summary-source">${sourceLabel}</span><span class="search-summary-text">${snippetHtml}</span></button>`;
    });

    summary.innerHTML = items.join('');
    summary.hidden = false;
  }

  updateResponseWarningBanner(representation, request, hasRenderableBody) {
    const banner = this.elements.responseWarning;
    if (!banner) return;
    const message = this.getResponseWarningMessage(representation, request, hasRenderableBody);
    banner.classList.remove('is-info', 'is-warning', 'is-error');
    if (message) {
      banner.textContent = message.text;
      banner.classList.add(`is-${message.level}`);
      banner.hidden = false;
    } else {
      banner.hidden = true;
      banner.textContent = '';
    }
  }

  getResponseWarningMessage(representation, request, hasRenderableBody) {
    if (!representation) return null;
    const bodyText = representation.body || '';
    const loweredStatus = String(request?.status || '').toLowerCase();

    if (loweredStatus.includes('fail') || loweredStatus.includes('error')) {
      return {
        text: 'Request failed before a response was captured. Try refreshing the history entry or resend the request.',
        level: 'error'
      };
    }

    if (bodyText.startsWith('[Response body capture in progress')) {
      return {
        text: 'Response body capture in progress. Click Refresh after the request completes to retrieve the payload.',
        level: 'info'
      };
    }

    if (bodyText.startsWith('[Response body not captured')) {
      return {
        text: 'Response body was not captured. Ensure debugger mode is enabled in the Intercept panel and reload the target page.',
        level: 'warning'
      };
    }

    if (bodyText.startsWith('[No response body captured')) {
      return {
        text: 'No response body available. The payload may be empty, binary, or blocked by the target.',
        level: 'warning'
      };
    }

    if (bodyText.startsWith('[Binary response body')) {
      return {
        text: 'Response contains binary data. Switch to the Hex tab to inspect the raw bytes.',
        level: 'info'
      };
    }

    if (!hasRenderableBody) {
      return {
        text: 'Response body is unavailable. Try refreshing this entry or resend the request from Repeater.',
        level: 'warning'
      };
    }

    return null;
  }

  toggleColumnManager(event) {
    event?.preventDefault();
    event?.stopPropagation();
    if (!this.columnManager || !this.columnManagerBtn) return;
    const isOpen = this.columnManager.classList.contains('show');
    if (isOpen) {
      this.hideColumnManager();
      return;
    }
    this.renderColumnManagerOptions();
    this.columnManager.classList.add('show');
    const rect = this.columnManagerBtn.getBoundingClientRect();
    const menuRect = this.columnManager.getBoundingClientRect();
    const left = Math.min(rect.left, window.innerWidth - menuRect.width - 8);
    const top = rect.bottom + 4;
    this.columnManager.style.top = `${Math.max(4, top)}px`;
    this.columnManager.style.left = `${Math.max(4, left)}px`;
  }

  hideColumnManager() {
    this.columnManager?.classList.remove('show');
  }

  handleDocumentClick(event) {
    if (this.columnManager && this.columnManager.classList.contains('show')) {
      const target = event.target;
      if (target !== this.columnManagerBtn && !this.columnManager.contains(target)) {
        this.hideColumnManager();
      }
    }

    if (this.contextMenu && this.contextMenu.classList.contains('show')) {
      if (!this.contextMenu.contains(event.target)) {
        this.hideContextMenu();
      }
    }
  }

  renderHistory() {
    const body = this.historyTableBody;
    if (!body) return;

    this.hideContextMenu();
    body.innerHTML = '';
    const visibleColumns = this.columnDefs.filter((column) => column.visible);
    const fragment = document.createDocumentFragment();

    this.filtered.forEach((request, index) => {
      const row = document.createElement('tr');
      row.dataset.requestId = request.id;
      row.dataset.timestamp = String(request.timestamp || 0);
      const lifecycle = String(request.status || '').toLowerCase();
      if (lifecycle.includes('fail') || lifecycle.includes('error')) {
        row.classList.add('is-error');
      } else if (lifecycle.includes('pending') || lifecycle.includes('wait')) {
        row.classList.add('is-pending');
      }
      if (this.selected?.id === request.id) {
        row.classList.add('is-selected');
      }

      if (this.historySearchQuery && this.matchesHistorySearch(request)) {
        row.classList.add('is-search-hit');
      }

      visibleColumns.forEach((column) => {
        const cell = document.createElement('td');
        cell.dataset.columnId = column.id;
        cell.style.width = `${column.width}px`;
        cell.style.minWidth = `${column.minWidth}px`;
        if (!column.flexible) {
          cell.style.maxWidth = `${column.width}px`;
        }
        if (column.align) {
          cell.classList.add(`col-align-${column.align}`);
        }
        cell.innerHTML = this.renderHistoryCell(column, request, index);
        row.appendChild(cell);
      });

      fragment.appendChild(row);
    });

    body.appendChild(fragment);
    this.updateSortIndicators();
  }

  renderHistoryCell(column, request, index) {
    switch (column.id) {
      case 'index':
        return String(index + 1);
      case 'host': {
        const host = getHost(request.url || '');
        return `<span class="history-host" title="${escapeHtml(host)}">${this.highlightHistoryText(host)}</span>`;
      }
      case 'method':
        return escapeHtml(request.method || '');
      case 'url': {
        const displayUrl = formatDisplayUrl(request.url || '');
        const highlighted = this.highlightHistoryText(displayUrl);
        return `<span class="history-url" title="${escapeHtml(request.url || '')}">${highlighted}</span>`;
      }
      case 'status': {
        const value = request.statusCode ?? request.status ?? '-';
        const text = escapeHtml(String(value));
        if (value == null || value === '-') {
          return '<span class="status-badge status-badge--unknown">-</span>';
        }
        let bucketClass = 'status-badge--info';
        if (typeof value === 'number' || /^\d/.test(String(value))) {
          const code = String(value);
          const first = code.charAt(0);
          if (first === '2') bucketClass = 'status-badge--success';
          else if (first === '3') bucketClass = 'status-badge--redirect';
          else if (first === '4') bucketClass = 'status-badge--warning';
          else if (first === '5') bucketClass = 'status-badge--error';
          else bucketClass = 'status-badge--info';
          return `<span class="status-badge ${bucketClass}" title="HTTP ${text}">${text}</span>`;
        }
        const state = String(value).toLowerCase();
        if (state.includes('fail') || state.includes('error')) {
          bucketClass = 'status-badge--error';
        } else if (state.includes('pending') || state.includes('waiting')) {
          bucketClass = 'status-badge--warning';
        } else if (state.includes('completed') || state.includes('success')) {
          bucketClass = 'status-badge--success';
        } else {
          bucketClass = 'status-badge--muted';
        }
        return `<span class="status-badge ${bucketClass}">${text}</span>`;
      }
      case 'length': {
        const length = request.responseLength || request.encodedDataLength || 0;
        return escapeHtml(formatBytes(length));
      }
      case 'time':
        return escapeHtml(formatDuration(request.responseTime));
      case 'mime':
        return escapeHtml(this.getMimeType(request));
      default:
        return '';
    }
  }

  applySort() {
    if (!this.sortState || !this.filtered.length) return;
    const column =
      this.columnDefs.find((col) => col.id === this.sortState.columnId) || this.columnDefs[0];
    if (!column || column.sortable === false) return;

    const directionMultiplier = this.sortState.direction === 'asc' ? 1 : -1;
    const sortKey = column.sortKey || column.id;

    this.filtered.sort((a, b) => {
      const valueA = this.getSortValue(a, sortKey);
      const valueB = this.getSortValue(b, sortKey);

      if (valueA === valueB) return 0;
      if (valueA == null) return -directionMultiplier;
      if (valueB == null) return directionMultiplier;

      if (typeof valueA === 'string' || typeof valueB === 'string') {
        return directionMultiplier * String(valueA).localeCompare(String(valueB));
      }

      return directionMultiplier * (valueA > valueB ? 1 : -1);
    });
  }

  getSortValue(request, sortKey) {
    switch (sortKey) {
      case 'timestamp':
        return request.timestamp ?? 0;
      case 'host':
        return getHost(request.url || '').toLowerCase();
      case 'method':
        return (request.method || '').toUpperCase();
      case 'url':
        return (request.url || '').toLowerCase();
      case 'status':
        return Number(request.statusCode ?? request.status ?? 0);
      case 'length':
        return Number(request.responseLength || request.encodedDataLength || 0);
      case 'time':
        return Number(request.responseTime || 0);
      case 'mime':
        return (this.getMimeType(request) || '').toLowerCase();
      default:
        return 0;
    }
  }

  handleHeaderClick(column) {
    if (!column.sortable) return;
    if (this.sortState?.columnId === column.id) {
      this.sortState.direction = this.sortState.direction === 'asc' ? 'desc' : 'asc';
    } else {
      this.sortState = {
        columnId: column.id,
        direction: column.defaultDirection || 'desc'
      };
    }
    this.updateSortIndicators();
    this.applySort();
    this.renderHistory();
    this.savePreferences();
  }

  updateSortIndicators() {
    const headerRow = this.historyHeaderRow;
    if (!headerRow) return;
    headerRow.querySelectorAll('th').forEach((th) => {
      th.classList.remove('sorted', 'sorted-asc', 'sorted-desc');
      const indicator = th.querySelector('.history-sort-indicator');
      if (indicator) {
        indicator.textContent = '';
      }
      const columnId = th.dataset.columnId;
      const isActive = this.sortState?.columnId === columnId;
      th.setAttribute('aria-sort', isActive ? (this.sortState.direction === 'asc' ? 'ascending' : 'descending') : 'none');
      if (isActive) {
        th.classList.add('sorted');
        th.classList.add(this.sortState.direction === 'asc' ? 'sorted-asc' : 'sorted-desc');
        if (indicator) {
          indicator.textContent = this.sortState.direction === 'asc' ? '▲' : '▼';
        }
      }
    });
  }

  handleHistoryClick(event) {
    const target = event.target;
    const row = target.closest('tr[data-request-id]');
    if (!row) return;
    const request = this.filtered.find((item) => item.id === row.dataset.requestId);
    if (!request) return;

    const urlSpan = target.closest('.history-url');
    if (urlSpan) {
      this.copyInlineContent(urlSpan, request.url || '');
      this.selectRow(request.id);
      event.stopPropagation();
      return;
    }

    const hostSpan = target.closest('.history-host');
    if (hostSpan) {
      this.copyInlineContent(hostSpan, getHost(request.url || ''));
      this.selectRow(request.id);
      event.stopPropagation();
      return;
    }

    this.selectRow(request.id);
  }

  async copyInlineContent(element, text) {
    if (!element) return;
    const success = await copyTextToClipboard(text);
    if (!success) return;
    element.classList.add('copied');
    clearTimeout(this.inlineCopyTimers.get(element));
    const timeout = setTimeout(() => {
      element.classList.remove('copied');
      this.inlineCopyTimers.delete(element);
    }, 1000);
    this.inlineCopyTimers.set(element, timeout);
  }

  handleHistoryContextMenu(event) {
    const row = event.target.closest('tr[data-request-id]');
    if (!row) return;
    event.preventDefault();
    const request = this.filtered.find((item) => item.id === row.dataset.requestId);
    if (!request) return;
    this.hideContextMenu();
    this.selectRow(request.id);
    this.contextMenuTarget = request;
    this.showContextMenu(event.clientX, event.clientY);
  }

  showContextMenu(x, y) {
    if (!this.contextMenu) return;
    const menu = this.contextMenu;
    menu.classList.add('show');
    const rect = menu.getBoundingClientRect();
    const left = Math.min(x, window.innerWidth - rect.width - 4);
    const top = Math.min(y, window.innerHeight - rect.height - 4);
    menu.style.left = `${Math.max(4, left)}px`;
    menu.style.top = `${Math.max(4, top)}px`;
  }

  hideContextMenu() {
    this.contextMenu?.classList.remove('show');
    this.contextMenuTarget = null;
  }

  async handleContextMenuAction(event) {
    const button = event.target.closest('.context-menu-item');
    if (!button) return;
    const action = button.dataset.action;
    const request = this.contextMenuTarget;
    this.hideContextMenu();
    if (!request) return;

    switch (action) {
      case 'send-repeater':
        this.onSendToRepeater?.({
          title: `${request.method} ${getHost(request.url || '')}`,
          url: request.url,
          requestText: buildHttpRequestText(request)
        });
        break;
      case 'send-filter':
        if (request.url) {
          this.quickFilters.host = getHost(request.url);
          this.applyQuickFiltersToUI();
          this.handleQuickFilterChange();
        }
        break;
      case 'copy-url':
        await copyTextToClipboard(request.url || '');
        break;
      case 'copy-host':
        await copyTextToClipboard(getHost(request.url || ''));
        break;
      case 'copy-headers':
        await copyTextToClipboard(formatHeadersList(request.requestHeaders) || '');
        break;
      case 'copy-curl':
        await copyTextToClipboard(buildCurlCommand(request));
        break;
      default:
        break;
    }
  }

  initCollapseToggle() {
    const toggle = this.elements.collapseToggle;
    const panel = this.elements.viewerPanel;
    if (!toggle || !panel) return;

    const stored = localStorage.getItem('burp-history-viewer-collapsed');
    if (stored === 'true') {
      panel.classList.add('is-collapsed');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.textContent = this.elements.collapseLabel.show;
      this.splitContainer?.classList.add('is-collapsed');
      this.splitResizer?.refresh();
    } else {
      this.splitContainer?.classList.remove('is-collapsed');
    }

    toggle.addEventListener('click', () => {
      const isCollapsed = panel.classList.toggle('is-collapsed');
      toggle.setAttribute('aria-expanded', String(!isCollapsed));
      toggle.textContent = isCollapsed ? this.elements.collapseLabel.show : this.elements.collapseLabel.hide;
      try {
        localStorage.setItem('burp-history-viewer-collapsed', String(isCollapsed));
      } catch (error) {
        console.warn('Unable to persist history viewer collapsed state:', error);
      }
      if (!isCollapsed) {
        this.selectRow(this.selected?.id);
      }
      if (isCollapsed) {
        this.splitContainer?.classList.add('is-collapsed');
      } else {
        this.splitContainer?.classList.remove('is-collapsed');
      }
      this.splitResizer?.refresh();
    });
  }

  activateRequestTab(tabId, suppress = false) {
    if (!tabId || !this.requestTabs) return;
    this.activeRequestTab = tabId;
    if (suppress) this.suppressRequestTabChange = true;
    this.requestTabs.activate(tabId);
    if (suppress) this.suppressRequestTabChange = false;
  }

  activateResponseTab(tabId, suppress = false) {
    if (!tabId || !this.responseTabs) return;
    this.activeResponseTab = tabId;
    if (suppress) this.suppressResponseTabChange = true;
    this.responseTabs.activate(tabId);
    if (suppress) this.suppressResponseTabChange = false;
  }

  handleViewerAction(event) {
    const button = event.target.closest('.btn-copy');
    if (!button) return;

    const container = event.currentTarget;
    const scope = container?.dataset.scope;
    if (!scope) return;

    const copyType = button.dataset.copy;
    if (!copyType) return;

    this.performCopy(scope, copyType, button);
  }

  async performCopy(scope, copyType, button) {
    let text = '';

    if (scope === 'request') {
      const buffer = this.copyBuffers.request;
      switch (copyType) {
        case 'request-url':
          text = buffer.url || '';
          break;
        case 'request-host':
          text = buffer.host || '';
          break;
        case 'request-headers':
          text = buffer.headers || '';
          break;
        case 'request-body':
          text = buffer.body || '';
          break;
        default:
          text = '';
      }
    } else if (scope === 'response') {
      const buffer = this.copyBuffers.response;
      switch (copyType) {
        case 'response-status':
          text = buffer.status || '';
          break;
        case 'response-headers':
          text = buffer.headers || '';
          break;
        case 'response-body':
          text = buffer.body || '';
          break;
        default:
          text = '';
      }
    }

    const success = await copyTextToClipboard(text);
    this.showCopyFeedback(button, success);
  }

  showCopyFeedback(button, success) {
    if (!button) return;
    const original = button.dataset.originalLabel || button.textContent;
    if (!button.dataset.originalLabel) {
      button.dataset.originalLabel = original;
    }

    button.textContent = success ? 'Copied!' : 'Copy failed';
    button.classList.toggle('is-copied', success);
    button.classList.toggle('is-error', !success);

    const existing = this.copyFeedbackTimers.get(button);
    if (existing) {
      clearTimeout(existing);
    }

    const timeout = setTimeout(() => {
      button.textContent = button.dataset.originalLabel;
      button.classList.remove('is-copied', 'is-error');
    }, 1200);
    this.copyFeedbackTimers.set(button, timeout);
  }

  updateCopyButtons(scope, availabilityMap) {
    const container = document.querySelector(`.viewer-actions[data-scope="${scope}"]`);
    if (!container) return;

    container.querySelectorAll('.btn-copy').forEach((button) => {
      const key = button.dataset.copy;
      const enabled = availabilityMap?.[key];
      if (enabled) {
        button.removeAttribute('disabled');
      } else {
        button.setAttribute('disabled', 'true');
      }
    });
  }

  notifyActivated() {
    this.splitResizer?.activate();
  }

  async loadHistory() {
    const response = await SafeChrome.sendMessage({ action: 'get-history' });
    if (response?.history) {
      this.history = response.history;
      this.applyFilters();
    }
  }

  startAutoRefresh() {
    this.stopAutoRefresh();
    this.autoRefreshHandle = setInterval(() => {
      const historyPanelActive = $('#history-panel')?.classList.contains('is-active');
      if (historyPanelActive) this.loadHistory();
    }, 4000);
  }

  stopAutoRefresh() {
    if (this.autoRefreshHandle) {
      clearInterval(this.autoRefreshHandle);
      this.autoRefreshHandle = null;
    }
  }

  showFilterModal() {
    const formValues = this.filterConfig;
    $('#filter-url').value = formValues.url;
    $('#filter-mime').value = formValues.mime;
    $('#filter-size').value = formValues.sizeValue;
    $('#filter-time').value = formValues.timeValue;
    $('#filter-status-input').value = formValues.status;
    $('#filter-size-operator').value = formValues.sizeOperator;
    $('#filter-time-operator').value = formValues.timeOperator;
    $('#filter-hide-js').checked = formValues.hideJs;
    $('#filter-hide-images').checked = formValues.hideImages;
    $('#filter-hide-css').checked = formValues.hideCss;
    $('#filter-hide-fonts').checked = formValues.hideFonts;
    $('#filter-exclude-hosts').value = filterListToTextarea(formValues.excludeHosts);
    $('#filter-exclude-paths').value = filterListToTextarea(formValues.excludePaths);
    $('#filter-exclude-keywords').value = filterListToTextarea(formValues.excludeKeywords);

    const methodSelect = $('#filter-method');
    if (methodSelect) {
      Array.from(methodSelect.options).forEach((option) => {
        option.selected = formValues.methods.includes(option.value);
      });
    }

    this.filterModal.open();
  }

  applyFiltersFromForm() {
    const methodSelect = $('#filter-method');
    this.filterConfig = {
      url: $('#filter-url').value.trim(),
      mime: $('#filter-mime').value.trim(),
      status: $('#filter-status-input').value.trim(),
      methods: methodSelect ? Array.from(methodSelect.selectedOptions).map((opt) => opt.value) : [],
      sizeOperator: $('#filter-size-operator').value,
      sizeValue: $('#filter-size').value,
      timeOperator: $('#filter-time-operator').value,
      timeValue: $('#filter-time').value,
      hideJs: $('#filter-hide-js').checked,
      hideImages: $('#filter-hide-images').checked,
      hideCss: $('#filter-hide-css').checked,
      hideFonts: $('#filter-hide-fonts').checked,
      excludeHosts: normalizeFilterList($('#filter-exclude-hosts')?.value || ''),
      excludePaths: normalizeFilterList($('#filter-exclude-paths')?.value || ''),
      excludeKeywords: normalizeFilterList($('#filter-exclude-keywords')?.value || '')
    };
    this.normalizeFilterConfig();
    this.filterModal.close();
    this.applyFilters();
    this.savePreferences();
  }

  clearFilters() {
    this.filterConfig = {
      url: '',
      methods: [],
      status: '',
      mime: '',
      sizeOperator: '>',
      sizeValue: '',
      timeOperator: '>',
      timeValue: '',
      hideJs: true,
      hideImages: true,
      hideCss: false,
      hideFonts: false,
      excludeHosts: [],
      excludePaths: [],
      excludeKeywords: []
    };
    this.normalizeFilterConfig();
    const inputsToClear = [
      '#filter-url',
      '#filter-mime',
      '#filter-status-input',
      '#filter-size',
      '#filter-time',
      '#filter-exclude-hosts',
      '#filter-exclude-paths',
      '#filter-exclude-keywords'
    ];
    inputsToClear.forEach((selector) => {
      const field = document.querySelector(selector);
      if (field) field.value = '';
    });
    this.applyFilters();
    this.savePreferences();
  }

  applyFilters() {
    const filtered = this.history.filter((request) => this.matchesFilters(request));
    const selectedId = this.selected?.id;
    this.filtered = filtered;
    this.applySort();
    this.selected = selectedId ? this.filtered.find((item) => item.id === selectedId) || null : null;
    this.renderHistory();
    this.updateFilterStatus();
    this.updateHistorySearchCounter();
    this.updateDetails();
    if (!this.selected) {
      this.elements.sendToRepeater?.setAttribute('disabled', 'true');
      this.splitResizer?.refresh();
      return;
    }

    this.elements.sendToRepeater?.removeAttribute('disabled');
  }

  matchesFilters(request) {
    const config = this.filterConfig;
    const url = request.url || '';

    const quickHost = this.quickFilters.host?.trim().toLowerCase();
    if (quickHost && !getHost(request.url || '').toLowerCase().includes(quickHost)) {
      return false;
    }

    if (this.isExcluded(request)) {
      return false;
    }

    if (this.historySearchQuery && !this.matchesHistorySearch(request)) {
      return false;
    }

    const quickMethod = this.quickFilters.method;
    if (quickMethod && request.method !== quickMethod) {
      return false;
    }

    const quickStatus = this.quickFilters.status;
    if (quickStatus) {
      const actualStatus = request.statusCode ?? request.status;
      if (!actualStatus) {
        return false;
      }
      const actualString = String(actualStatus);
      if (quickStatus.endsWith('xx')) {
        if (!actualString.startsWith(quickStatus.charAt(0))) {
          return false;
        }
      } else if (actualString !== quickStatus) {
        return false;
      }
    }

    if (config.url && !url.toLowerCase().includes(config.url.toLowerCase())) {
      return false;
    }

    if (config.methods.length > 0 && !config.methods.includes(request.method)) {
      return false;
    }

    if (config.status) {
      const actual = request.statusCode ?? request.status;
      if (!actual) return false;
      const comparisons = config.status.split(',').map((value) => value.trim());
      const matches = comparisons.some((value) => {
        if (!value) return true;
        if (value.endsWith('xx')) {
          return String(actual).startsWith(value.charAt(0));
        }
        return String(actual) === value;
      });
      if (!matches) return false;
    }

    const responseContentType = Array.isArray(request.responseHeaders)
      ? (
          request.responseHeaders.find(
            (header) => header?.name?.toLowerCase() === 'content-type'
          )?.value || ''
        ).toLowerCase()
      : '';
    const resourceType = (request.type || '').toLowerCase();

    if (config.mime) {
      if (!responseContentType || !responseContentType.includes(config.mime.toLowerCase())) {
        return false;
      }
    }

    if (config.sizeValue) {
      const length = Number(request.responseLength || request.encodedDataLength || 0);
      const value = Number(config.sizeValue);
      if (Number.isFinite(length) && Number.isFinite(value)) {
        if (!this.compare(length, value, config.sizeOperator)) return false;
      }
    }

    if (config.timeValue) {
      const duration = Number(request.responseTime || 0);
      const value = Number(config.timeValue);
      if (Number.isFinite(duration) && Number.isFinite(value)) {
        if (!this.compare(duration, value, config.timeOperator)) return false;
      }
    }

    const isScriptLike =
      resourceType === 'script' ||
      /\.(mjs|js|jsx)(\?|$)/i.test(url) ||
      responseContentType.includes('javascript') ||
      responseContentType.includes('ecmascript');
    if (config.hideJs && isScriptLike) return false;

    const isImageLike =
      resourceType === 'image' ||
      /\.(png|jpe?g|gif|svg|ico|webp|bmp|avif|apng|tiff?)(\?|$)/i.test(url) ||
      responseContentType.startsWith('image/');
    if (config.hideImages && isImageLike) return false;

    const isStylesheetLike =
      resourceType === 'stylesheet' ||
      /\.css(\?|$)/i.test(url) ||
      responseContentType.includes('text/css');
    if (config.hideCss && isStylesheetLike) return false;

    const isFontLike =
      resourceType === 'font' ||
      /\.(woff2?|ttf|otf|eot|sfnt)(\?|$)/i.test(url) ||
      responseContentType.includes('font/') ||
      responseContentType.includes('application/vnd.ms-fontobject') ||
      responseContentType.includes('application/x-font') ||
      responseContentType.includes('application/font');
    if (config.hideFonts && isFontLike) return false;

    return true;
  }

  isExcluded(request) {
    if (!request || !this.filterConfig) return false;
    const { excludeHosts = [], excludePaths = [], excludeKeywords = [] } = this.filterConfig;
    if (!excludeHosts.length && !excludePaths.length && !excludeKeywords.length) {
      return false;
    }

    const host = getHost(request.url || '').toLowerCase();
    const pathname = extractUrlPathname(request.url || '').toLowerCase();
    const urlLower = (request.url || '').toLowerCase();

    if (excludeHosts.length && this.matchesPatternList(host, excludeHosts, { anchored: true })) {
      return true;
    }

    if (excludePaths.length && this.matchesPatternList(pathname, excludePaths, { anchored: false })) {
      return true;
    }

    if (excludeKeywords.length) {
      const hasKeyword = excludeKeywords.some((keyword) => {
        if (!keyword) return false;
        return urlLower.includes(keyword.toLowerCase());
      });
      if (hasKeyword) {
        return true;
      }
    }

    return false;
  }

  matchesPatternList(value, patterns, { anchored = true } = {}) {
    if (!value || !Array.isArray(patterns) || !patterns.length) {
      return false;
    }
    return patterns.some((pattern) => {
      const regex = createWildcardRegex(pattern, { anchored, caseInsensitive: true });
      return regex ? regex.test(value) : false;
    });
  }

  matchesHistorySearch(request) {
    if (!this.historySearchQuery) return true;
    const q = this.historySearchQuery;
    const url = request.url || '';
    const host = getHost(url);
    const method = request.method || '';
    const statusString = String(request.statusCode ?? request.status ?? '');
    const statusLine = request.statusLine || '';
    const mime = request.responseMimeType || this.getMimeType(request) || '';
    const requestHeaders = Array.isArray(request.requestHeaders)
      ? request.requestHeaders.map((header) => `${header?.name || ''}: ${header?.value || ''}`).join('\n')
      : '';
    const responseHeaders = Array.isArray(request.responseHeaders)
      ? request.responseHeaders.map((header) => `${header?.name || ''}: ${header?.value || ''}`).join('\n')
      : '';
    const requestBodyText = extractRequestBody(request) || '';
    const responseBodyText = typeof request.responseBody === 'string' ? request.responseBody : '';

    const haystack = [
      url,
      host,
      method,
      statusString,
      statusLine,
      mime,
      request.title || '',
      requestHeaders,
      responseHeaders,
      requestBodyText,
      responseBodyText
    ];

    return haystack.some((value) => value && value.toLowerCase().includes(q));
  }

  highlightHistoryText(text) {
    if (!text) return '';
    const safe = escapeHtml(text);
    const query = this.historySearchQueryRaw;
    if (!query) return safe;
    try {
      const regex = new RegExp(escapeRegExp(query), 'gi');
      return safe.replace(regex, '<mark class="history-search-highlight">$&</mark>');
    } catch (error) {
      return safe;
    }
  }

  compare(actual, value, operator) {
    switch (operator) {
      case '>':
        return actual > value;
      case '<':
        return actual < value;
      case '=':
        return actual === value;
      default:
        return true;
    }
  }

  getMimeType(request) {
    if (!Array.isArray(request.responseHeaders)) return '-';
    const header = request.responseHeaders.find(
      (item) => item?.name?.toLowerCase() === 'content-type'
    );
    return header?.value ?? '-';
  }

  updateFilterStatus() {
    const status = this.elements.filterStatus;
    if (!status) return;

    const advancedCount = Object.entries(this.filterConfig).reduce((count, [key, value]) => {
      if (Array.isArray(value) && value.length > 0) return count + 1;
      if (typeof value === 'boolean' && value && key.startsWith('hide')) return count + 1;
      if (typeof value === 'string' && value.trim()) return count + 1;
      return count;
    }, 0);
    const quickCount = ['host', 'method', 'status'].filter((key) => this.quickFilters[key]).length;
    const totalCount = advancedCount + quickCount;

    if (totalCount > 0) {
      const parts = [];
      if (quickCount > 0) {
        const entries = [];
        if (this.quickFilters.method) entries.push(`Method=${this.quickFilters.method}`);
        if (this.quickFilters.status) entries.push(`Status=${this.quickFilters.status}`);
        if (this.quickFilters.host) entries.push(`Host like "${this.quickFilters.host}"`);
        if (entries.length) parts.push(entries.join(', '));
      }
      const advancedLabels = [];
      if (this.filterConfig.url) advancedLabels.push(`URL contains "${this.filterConfig.url}"`);
      if (this.filterConfig.methods?.length) advancedLabels.push(`Methods: ${this.filterConfig.methods.join(', ')}`);
      if (this.filterConfig.status) advancedLabels.push(`Status ${this.filterConfig.status}`);
      if (this.filterConfig.mime) advancedLabels.push(`MIME like "${this.filterConfig.mime}"`);
      ['hideJs', 'hideImages', 'hideCss', 'hideFonts'].forEach((key) => {
        if (this.filterConfig[key]) {
          const label = key.replace('hide', '').toUpperCase();
          advancedLabels.push(`Hide ${label}`);
        }
      });
      if (this.filterConfig.excludeHosts?.length) {
        advancedLabels.push(`Exclude hosts: ${this.filterConfig.excludeHosts.join(', ')}`);
      }
      if (this.filterConfig.excludePaths?.length) {
        advancedLabels.push(`Exclude paths: ${this.filterConfig.excludePaths.join(', ')}`);
      }
      if (this.filterConfig.excludeKeywords?.length) {
        advancedLabels.push(`Exclude keywords: ${this.filterConfig.excludeKeywords.join(', ')}`);
      }
      if (this.filterConfig.sizeValue) {
        advancedLabels.push(`Size ${this.filterConfig.sizeOperator} ${this.filterConfig.sizeValue}`);
      }
      if (this.filterConfig.timeValue) {
        advancedLabels.push(`Time ${this.filterConfig.timeOperator} ${this.filterConfig.timeValue}`);
      }
      if (advancedLabels.length) {
        parts.push(advancedLabels.join('; '));
      }

      const hideActive = Boolean(
        this.filterConfig.hideJs ||
        this.filterConfig.hideImages ||
        this.filterConfig.hideCss ||
        this.filterConfig.hideFonts
      );

      status.textContent = parts.join(' | ') || `${totalCount} filter${totalCount > 1 ? 's' : ''} active`;
      status.classList.toggle('is-warning', hideActive);
      status.classList.toggle('is-info', !hideActive);
      status.hidden = false;
    } else {
      status.hidden = true;
      status.textContent = '';
      status.classList.remove('is-warning');
      status.classList.add('is-info');
    }
  }

  updateHistorySearchCounter() {
    const counter = $('#history-search-counter');
    const clearButton = $('#history-search-clear');
    if (!counter || !clearButton) return;

    const queryActive = Boolean(this.historySearchQueryRaw);
    if (!queryActive) {
      counter.hidden = true;
      counter.textContent = '';
      clearButton.hidden = true;
      return;
    }

    const count = this.filtered.length;
    counter.hidden = false;
    counter.textContent = count === 1 ? '1 result' : `${count} results`;
    clearButton.hidden = false;
  }

  selectRow(requestId) {
    const request = this.filtered.find((item) => item.id === requestId);
    if (!request) return;

    this.selected = request;
    this.renderHistory();
    this.updateDetails();
    this.elements.sendToRepeater?.removeAttribute('disabled');
  }

  updateDetails() {
    if (!this.selected) {
      this.renderEmptyRequestDetails();
      this.renderEmptyResponseDetails();
      return;
    }

    this.renderRequestDetails(this.selected);
    this.renderResponseDetails(this.selected);
    this.splitResizer?.refresh();
  }

  renderRequestDetails(request) {
    const rawText = buildHttpRequestText(request) || 'No request payload captured.';
    const headersText = formatHeadersList(request.requestHeaders) || 'No request headers captured.';
    const bodyText = extractRequestBody(request);
    const hasCopyableBody = Boolean(bodyText) && !bodyText.startsWith('[Binary data');
    const contentType = getRequestContentType(request);
    const pretty = buildPrettyBody(hasCopyableBody ? bodyText : '', contentType);

    if (this.elements.requestRaw) {
      this.elements.requestRaw.textContent = rawText;
    }
    if (this.elements.requestHeaders) {
      this.elements.requestHeaders.textContent = headersText;
    }
    if (this.elements.requestHex) {
      if (!bodyText) {
        this.elements.requestHex.textContent = 'No body captured.';
      } else if (bodyText.startsWith('[Binary data')) {
        this.elements.requestHex.textContent = bodyText;
      } else {
        this.elements.requestHex.textContent = formatHexDumpFromString(bodyText);
      }
    }
    if (this.elements.requestPretty) {
      this.elements.requestPretty.innerHTML = pretty.highlighted;
      this.elements.requestPretty.classList.toggle(
        'is-empty',
        pretty.type === 'none' || pretty.type === 'empty'
      );
      this.elements.requestPretty.dataset.formatType = pretty.type;
    }

    const host = request.url ? getHost(request.url) : '';

    this.copyBuffers.request = {
      url: request.url || '',
      host,
      headers: headersText !== 'No request headers captured.' ? headersText : '',
      body: hasCopyableBody ? bodyText : ''
    };

    this.updateCopyButtons('request', {
      'request-url': Boolean(request.url),
      'request-host': Boolean(host),
      'request-headers': headersText !== 'No request headers captured.',
      'request-body': hasCopyableBody
    });

    const prettyAvailable = pretty.type !== 'none' && pretty.type !== 'empty';
    let targetTab = this.activeRequestTab || 'request-raw';
    if (!prettyAvailable && targetTab === 'request-pretty') {
      targetTab = 'request-raw';
    } else if (prettyAvailable && !this.hasInteractedWithRequestTabs) {
      targetTab = 'request-pretty';
    }
    this.activateRequestTab(targetTab, true);
  }

  renderResponseDetails(request) {
    this.clearResponseSearchHighlights();
    const representation = this.buildResponseRawRepresentation(request);
    const hasRenderableBody =
      !!representation.body &&
      !representation.body.startsWith('[Response body not captured') &&
      !representation.body.startsWith('[No response body');
    const pretty = buildPrettyBody(
      hasRenderableBody ? representation.body : '',
      representation.contentType
    );

    if (this.elements.responseRaw) {
      this.elements.responseRaw.textContent = representation.text;
    }
    if (this.elements.responseHeaders) {
      this.elements.responseHeaders.textContent =
        representation.headers || 'No response headers captured.';
    }
    if (this.elements.responseHex) {
      this.elements.responseHex.textContent = hasRenderableBody
        ? formatHexDumpFromString(representation.body)
        : 'No body captured.';
    }
    if (this.elements.responsePretty) {
      this.elements.responsePretty.innerHTML = pretty.highlighted;
      this.elements.responsePretty.classList.toggle(
        'is-empty',
        pretty.type === 'none' || pretty.type === 'empty'
      );
      this.elements.responsePretty.dataset.formatType = pretty.type;
    }

    this.copyBuffers.response = {
      status: representation.statusLine || '',
      headers:
        representation.headers && !representation.headers.startsWith('[No response headers captured]')
          ? representation.headers
          : '',
      body: hasRenderableBody ? representation.body : ''
    };

    this.updateCopyButtons('response', {
      'response-status':
        !!representation.statusLine && !representation.statusLine.startsWith('Status unavailable'),
      'response-headers':
        !!representation.headers && !representation.headers.startsWith('[No response'),
      'response-body':
        hasRenderableBody
    });

    const prettyAvailable = pretty.type !== 'none' && pretty.type !== 'empty';
    let targetTab = this.activeResponseTab || 'response-raw';
    if (!prettyAvailable && targetTab === 'response-pretty') {
      targetTab = 'response-raw';
    } else if (prettyAvailable && !this.hasInteractedWithResponseTabs) {
      targetTab = 'response-pretty';
    }
    this.activateResponseTab(targetTab, true);

    this.currentResponseRepresentation = representation;
    if (this.responseSearchState.query) {
      this.performResponseSearch({ preserveIndex: false, scroll: false });
    } else {
      this.updateResponseSearchCounter();
      this.updateResponseSearchSummary();
    }
    this.updateResponseWarningBanner(representation, request, hasRenderableBody);
  }

  renderEmptyRequestDetails() {
    if (this.elements.requestRaw) {
      this.elements.requestRaw.textContent = 'Select a request to inspect the HTTP message.';
    }
    if (this.elements.requestHeaders) {
      this.elements.requestHeaders.textContent = 'No request selected.';
    }
    if (this.elements.requestHex) {
      this.elements.requestHex.textContent = 'No body captured.';
    }
    if (this.elements.requestPretty) {
      this.elements.requestPretty.innerHTML =
        '<span class="pretty-placeholder">Pretty view is available when JSON, XML, or HTML content is present.</span>';
      this.elements.requestPretty.classList.add('is-empty');
      this.elements.requestPretty.dataset.formatType = 'none';
    }

    this.copyBuffers.request = { url: '', host: '', headers: '', body: '' };
    this.updateCopyButtons('request', {
      'request-url': false,
      'request-host': false,
      'request-headers': false,
      'request-body': false
    });

    this.activateRequestTab('request-raw', true);
  }

  renderEmptyResponseDetails() {
    this.clearResponseSearchHighlights();
    this.currentResponseRepresentation = null;
    if (this.elements.responseRaw) {
      this.elements.responseRaw.textContent = 'Select a request to view response details.';
    }
    if (this.elements.responseHeaders) {
      this.elements.responseHeaders.textContent = 'No response headers available.';
    }
    if (this.elements.responseHex) {
      this.elements.responseHex.textContent = 'No body captured.';
    }
    if (this.elements.responsePretty) {
      this.elements.responsePretty.innerHTML =
        '<span class="pretty-placeholder">Pretty view is available when JSON, XML, or HTML content is present.</span>';
      this.elements.responsePretty.classList.add('is-empty');
      this.elements.responsePretty.dataset.formatType = 'none';
    }

    this.copyBuffers.response = { status: '', headers: '', body: '' };
    this.updateCopyButtons('response', {
      'response-status': false,
      'response-headers': false,
      'response-body': false
    });

    this.activateResponseTab('response-raw', true);
    this.updateResponseSearchCounter();
    this.updateResponseSearchSummary();
    const banner = this.elements.responseWarning;
    if (banner) {
      banner.hidden = true;
      banner.textContent = '';
      banner.classList.remove('is-info', 'is-warning', 'is-error');
    }
  }

  buildResponseRawRepresentation(request) {
    const statusCode = request.statusCode ?? request.status ?? 0;
    const rawStatusLine = request.statusLine || (statusCode ? `HTTP ${statusCode}` : 'Status unavailable');
    const duration = formatDuration(request.responseTime);

    const debuggerEnabled =
      window?.chromeBurpSuitePanel?.intercept?.debuggerMode ?? false;
    const isComplete =
      request.status === 'completed' ||
      request.status === 'succeeded' ||
      typeof request.responseTime === 'number';

    let body = request.responseBody;
    if (!body) {
      if (!debuggerEnabled) {
        body =
          '[Response body not captured. Enable debugger mode in the Intercept panel if you need payloads.]';
      } else if (isComplete) {
        body =
          '[No response body captured. The payload may be empty, binary, or blocked by the target.]';
      } else {
        body =
          '[Response body capture in progress. Click "Refresh" once the request completes.]';
      }
    }

    const extraMeta = [];
    if (typeof request.responseBodySize === 'number' && request.responseBodySize >= 0) {
      extraMeta.push(`size: ${formatBytes(request.responseBodySize)}`);
    }
    if (
      request.responseBodyEncoding &&
      !['text', 'utf-8'].includes(request.responseBodyEncoding)
    ) {
      extraMeta.push(`encoding: ${request.responseBodyEncoding}`);
    }
    if (request.responseBodyTruncated) {
      extraMeta.push('truncated');
    }
    if (request.captureSource && request.captureSource !== 'debugger') {
      extraMeta.push(`source: ${request.captureSource}`);
    }
    const metaLine = extraMeta.length > 0 ? ` (${extraMeta.join(', ')}, ${duration})` : ` (${duration})`;

    const headers = formatHeadersList(request.responseHeaders);
    const headersSection = headers || '[No response headers captured]';

    return {
      statusLine: `${rawStatusLine}${metaLine}`,
      headers: headersSection,
      body,
      contentType: getResponseContentType(request),
      text: `${rawStatusLine}${metaLine}\n\n${headersSection}\n\n${body}`
    };
  }

  async clearHistory() {
    const response = await SafeChrome.sendMessage({ action: 'clear-history' });
    if (response?.success) {
      this.history = [];
      this.filtered = [];
      this.selected = null;
      this.renderHistory();
      this.updateDetails();
      this.elements.sendToRepeater?.setAttribute('disabled', 'true');
    }
  }

  async refreshSelectedResponse() {
    if (!this.selected) return;
    const button = this.elements.refreshResponse;
    if (!button) return;
    button.disabled = true;
    button.textContent = '🔄 Refreshing...';
    await this.loadHistory();
    button.disabled = false;
    button.textContent = '🔄 Refresh';
  }

  sendSelectedToRepeater() {
    if (!this.selected || typeof this.onSendToRepeater !== 'function') return;
    this.onSendToRepeater({
      title: `${this.selected.method} ${getHost(this.selected.url)}`,
      url: this.selected.url,
      richRequest: {
        method: this.selected.method || 'GET',
        url: this.selected.url || '',
        headersArray: Array.isArray(this.selected.requestHeaders)
          ? this.selected.requestHeaders.map((header) => ({
              name: header?.name || '',
              value: header?.value || ''
            }))
          : [],
        bodyText: extractRequestBody(this.selected) || ''
      }
    });
  }

  handleQuickFilter(event) {
    const button = event.target.closest('.dropdown-item[data-filter]');
    if (!button) return;

    const filter = button.dataset.filter;
    switch (filter) {
      case 'images':
        this.filterConfig.hideImages = !this.filterConfig.hideImages;
        break;
      case 'js':
        this.filterConfig.hideJs = !this.filterConfig.hideJs;
        break;
      case 'css':
        this.filterConfig.hideCss = !this.filterConfig.hideCss;
        break;
      case 'errors':
        this.filterConfig.status = this.filterConfig.status === '4xx,5xx' ? '' : '4xx,5xx';
        break;
      case 'api':
        this.filterConfig.url = this.filterConfig.url === '/api/' ? '' : '/api/';
        break;
      case 'all':
        this.clearFilters();
        break;
      default:
        break;
    }

    this.applyFilters();
    this.hideQuickFilters();
  }

  toggleQuickFilters(event) {
    if (!this.quickFilterMenu) return;
    if (this.quickFilterMenu.classList.contains('is-open')) {
      this.hideQuickFilters();
      return;
    }

    const rect = event.currentTarget.getBoundingClientRect();
    this.quickFilterMenu.style.top = `${rect.bottom + 4}px`;
    this.quickFilterMenu.style.left = `${rect.left}px`;
    this.quickFilterMenu.classList.add('is-open');

    const hideOnOutsideClick = (clickEvent) => {
      if (!this.quickFilterMenu.contains(clickEvent.target)) {
        this.hideQuickFilters();
        document.removeEventListener('click', hideOnOutsideClick);
      }
    };

    setTimeout(() => {
      document.addEventListener('click', hideOnOutsideClick, { once: true });
    }, 0);
  }

  hideQuickFilters() {
    this.quickFilterMenu?.classList.remove('is-open');
  }

  handleExternalHistoryUpdate() {
    this.loadHistory();
  }
}

// ---------------------------------------------------------------------------
// Repeater
// ---------------------------------------------------------------------------

class RepeaterManager {
  constructor() {
    this.tabs = [];
    this.activeTabId = null;

    this.tabsContainer = $('#repeater-tabs');
    this.panelsContainer = $('#repeater-tab-contents');

    this.bindEvents();
    this.addTab({ title: 'Request 1' });
  }

  bindEvents() {
    this.tabsContainer?.addEventListener('click', (event) => {
      const closeButton = event.target.closest('.close-btn[data-tab-id]');
      if (closeButton) {
        const tabId = closeButton.dataset.tabId;
        this.removeTab(tabId);
        event.stopPropagation();
        return;
      }

      const tabButton = event.target.closest('.repeater-tab[data-tab-id]');
      if (tabButton) {
        this.activateTab(tabButton.dataset.tabId);
      }
    });
  }

  addTab({ title, url = '', requestText = '', method, headersText = '', bodyText = '' }) {
    const timestamp = Date.now();
    const tab = {
      id: `repeater-${timestamp}-${Math.random().toString(36).slice(2, 7)}`,
      title: title || `Request ${this.tabs.length + 1}`,
      url,
      method: method || 'GET',
      headersText: headersText || '',
      bodyText: bodyText || '',
      headersArray: [],
      rawRequest: requestText || '',
      response: null
    };

    if (requestText) {
      try {
        const parsed = parseRawHttpRequest(requestText);
        tab.method = parsed.method || tab.method;
        tab.url = parsed.url || tab.url;
        tab.headersArray = Object.entries(parsed.headers || {}).map(([name, value]) => ({ name, value }));
        tab.headersText = tab.headersArray.map((header) => `${header.name}: ${header.value}`).join('\n');
        tab.bodyText = parsed.body || '';
      } catch (error) {
        console.warn('Failed to parse raw request for repeater tab:', error);
      }
    } else if (headersText) {
      tab.headersArray = parseHeadersText(headersText);
    }

    tab.rawRequest = buildRawHttpRequest({
      method: tab.method,
      url: tab.url,
      headersArray: tab.headersArray,
      bodyText: tab.bodyText
    });

    this.tabs.push(tab);
    this.render();
    this.activateTab(tab.id);
  }

  duplicateTab(tabId) {
    const original = this.tabs.find((item) => item.id === tabId);
    if (!original) return;
    const copy = {
      title: `${original.title || 'Request'} copy`,
      url: original.url,
      requestText: original.rawRequest,
      method: original.method,
      headersText: original.headersText,
      bodyText: original.bodyText
    };
    this.addTab(copy);
  }

  bindTabPanel(panel, tab) {
    if (!panel) return;
    const methodSelect = panel.querySelector('.repeater-method');
    const urlInput = panel.querySelector('.repeater-url');
    const rawEditor = panel.querySelector('.repeater-raw');
    const sendButton = panel.querySelector('.send-request');
    const duplicateButton = panel.querySelector('.duplicate-request');

    if (methodSelect) methodSelect.value = tab.method || 'GET';
    if (urlInput) urlInput.value = tab.url || '';
    if (rawEditor) {
      if (!tab.rawRequest) {
        this.updateTabState(tab, {
          method: tab.method || 'GET',
          url: tab.url || '',
          headersArray: tab.headersArray || [],
          headersText: tab.headersText || '',
          bodyText: tab.bodyText || ''
        });
      }
      rawEditor.value = tab.rawRequest || '';
    }

    const normalizedResponse = this.applyResponseToPanel(panel, tab.response);
    tab.response = normalizedResponse;

    methodSelect?.addEventListener('change', () => {
      this.updateTabStateFromControls(tab, panel);
    });
    urlInput?.addEventListener('input', () => {
      this.updateTabStateFromControls(tab, panel);
    });
    rawEditor?.addEventListener('input', () => {
      this.handleRawEditorInput(tab, panel);
    });
    sendButton?.addEventListener('click', () => this.executeRequest(tab.id));
    duplicateButton?.addEventListener('click', () => this.duplicateTab(tab.id));

    // Ensure initial state is captured
    this.updateTabStateFromInputs(tab, panel);
  }

  removeTab(tabId) {
    const index = this.tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1) return;
    this.tabs.splice(index, 1);
    if (this.activeTabId === tabId) {
      const fallback = this.tabs[index] || this.tabs[index - 1];
      this.activeTabId = fallback?.id || null;
    }
    this.render();
    if (!this.tabs.length) {
      this.addTab({ title: 'Request 1' });
    } else if (this.activeTabId) {
      this.activateTab(this.activeTabId);
    }
  }

  activateTab(tabId) {
    this.activeTabId = tabId;

    $$('[data-tab-id]', this.tabsContainer).forEach((button) => {
      button.classList.toggle('is-active', button.dataset.tabId === tabId);
    });

    $$('.repeater-tab-content', this.panelsContainer).forEach((panel) => {
      panel.classList.toggle('is-active', panel.dataset.tabId === tabId);
    });
  }

  render() {
    if (!this.tabsContainer || !this.panelsContainer) return;

    this.tabsContainer.innerHTML = '';
    this.panelsContainer.innerHTML = '';

    this.tabs.forEach((tab) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'repeater-tab';
      button.dataset.tabId = tab.id;
      button.innerHTML = `
        <span>${escapeHtml(tab.title)}</span>
        <button class="close-btn" data-tab-id="${tab.id}" title="Close tab">×</button>
      `;
      this.tabsContainer.appendChild(button);

      const panel = document.createElement('div');
      panel.className = 'repeater-tab-content';
      panel.dataset.tabId = tab.id;
      panel.innerHTML = this.renderTabContent(tab);
      this.panelsContainer.appendChild(panel);

      this.bindTabPanel(panel, tab);
    });
  }

  updateTabStateFromInputs(tab, panel) {
    if (!panel) return;
    const rawEditor = panel.querySelector('.repeater-raw');
    const methodSelect = panel.querySelector('.repeater-method');
    const urlInput = panel.querySelector('.repeater-url');

    if (rawEditor) {
      const success = this.updateTabStateFromRaw(tab, rawEditor.value);
      if (success) {
        if (methodSelect) methodSelect.value = tab.method;
        if (urlInput) urlInput.value = tab.url;
        return;
      }
    }

    const method = methodSelect?.value || tab.method || 'GET';
    const url = urlInput?.value.trim() || tab.url || '';
    this.updateTabState(tab, {
      method,
      url,
      headersArray: tab.headersArray || [],
      headersText: tab.headersText || '',
      bodyText: tab.bodyText || ''
    });
    if (rawEditor) rawEditor.value = tab.rawRequest;
  }

  updateTabStateFromControls(tab, panel) {
    const method = panel.querySelector('.repeater-method')?.value || tab.method || 'GET';
    const url = panel.querySelector('.repeater-url')?.value.trim() || tab.url || '';
    this.updateTabState(tab, {
      method,
      url,
      headersArray: tab.headersArray || [],
      headersText: tab.headersText || '',
      bodyText: tab.bodyText || ''
    });
    const rawEditor = panel.querySelector('.repeater-raw');
    if (rawEditor) {
      rawEditor.value = tab.rawRequest;
    }
  }

  handleRawEditorInput(tab, panel) {
    const rawEditor = panel.querySelector('.repeater-raw');
    if (!rawEditor) return;
    tab.rawRequest = rawEditor.value;
    const success = this.updateTabStateFromRaw(tab, rawEditor.value);
    if (success) {
      const methodSelect = panel.querySelector('.repeater-method');
      const urlInput = panel.querySelector('.repeater-url');
      if (methodSelect) methodSelect.value = tab.method;
      if (urlInput) urlInput.value = tab.url;
    }
  }

  updateTabStateFromRaw(tab, rawText) {
    if (!rawText) {
      tab.rawRequest = '';
      return false;
    }
    try {
      const parsed = parseRawHttpRequest(rawText);
      const headersArray = Object.entries(parsed.headers || {}).map(([name, value]) => ({
        name,
        value: Array.isArray(value) ? value.join(', ') : value
      }));
      const headersText = headersArray.map((header) => `${header.name}: ${header.value ?? ''}`).join('\n');
      this.updateTabState(tab, {
        method: parsed.method || tab.method || 'GET',
        url: parsed.url || tab.url || '',
        headersArray,
        headersText,
        bodyText: parsed.body || ''
      });
      tab.rawRequest = rawText;
      return true;
    } catch (error) {
      tab.rawRequest = rawText;
      return false;
    }
  }

  attachResponseViewHandlers(root) {
    if (!root) return;
    const scope = root.querySelector('.repeater-section--response');
    if (!scope) return;
    const tabs = scope.querySelectorAll('.repeater-response-tab');
    const panels = scope.querySelectorAll('.repeater-response-panel');
    if (!tabs.length || !panels.length) return;
    tabs.forEach((button) => {
      if (button.dataset.responseViewBound === 'true') return;
      button.dataset.responseViewBound = 'true';
      button.addEventListener('click', () => {
        const target = button.dataset.panel;
        scope.querySelectorAll('.repeater-response-tab').forEach((btn) => {
          const isActive = btn === button;
          btn.classList.toggle('is-active', isActive);
          btn.setAttribute('aria-selected', String(isActive));
        });
        scope.querySelectorAll('.repeater-response-panel').forEach((panel) => {
          panel.classList.toggle('is-active', panel.dataset.panel === target);
        });
      });
    });
  }

  updateTabState(tab, { method, url, headersText, bodyText, headersArray }) {
    tab.method = method || tab.method || 'GET';
    tab.url = url || tab.url || '';
    tab.headersText = headersText || '';
    tab.bodyText = bodyText || '';
    tab.headersArray = headersArray || [];
    tab.rawRequest = buildRawHttpRequest({
      method: tab.method,
      url: tab.url,
      headersArray: tab.headersArray,
      bodyText: tab.bodyText
    });
  }

  collectStructuredRequest(panel, tab) {
    this.updateTabStateFromInputs(tab, panel);
    const headersObj = {};
    const caseMap = {};
    tab.headersArray.forEach(({ name, value }) => {
      if (!name) return;
      const lower = name.toLowerCase();
      const existingKey = caseMap[lower] || name;
      caseMap[lower] = existingKey;
      if (headersObj[existingKey]) {
        if (Array.isArray(headersObj[existingKey])) {
          headersObj[existingKey].push(value);
        } else {
          headersObj[existingKey] = [headersObj[existingKey], value];
        }
      } else {
        headersObj[existingKey] = value;
      }
    });
    tab.rawRequest = buildRawHttpRequest({
      method: tab.method,
      url: tab.url,
      headersArray: tab.headersArray,
      bodyText: tab.bodyText
    });
    return {
      method: tab.method || 'GET',
      url: tab.url || '',
      headers: headersObj,
      body: tab.bodyText
    };
  }

  normalizeResponsePayload(payload) {
    if (payload && payload.__normalized) {
      return payload;
    }

    if (!payload) {
      return {
        __normalized: true,
        statusLine: 'Waiting for response…',
        headersText: '',
        bodyText: '',
        rawText: '',
        prettyHtml: '',
        formatType: 'none',
        responseTime: null,
        hasContent: false
      };
    }

    if (typeof payload === 'string') {
      const message = payload || '';
      return {
        __normalized: true,
        statusLine: 'Response message',
        headersText: '',
        bodyText: message,
        rawText: message,
        prettyHtml: '',
        formatType: 'none',
        responseTime: null,
        hasContent: Boolean(message.trim())
      };
    }

    const responseTime =
      typeof payload.responseTime === 'number' && Number.isFinite(payload.responseTime)
        ? payload.responseTime
        : null;
    const statusLine = payload.statusLine || 'Response';
    const headersText = payload.headersText || '';
    const bodyText = payload.bodyText ?? '';
    const rawText =
      payload.rawText ||
      [statusLine, headersText, bodyText].filter((part) => Boolean(part && String(part).length)).join('\n\n');
    const prettyHtml = payload.prettyHtml || '';
    const formatType = payload.formatType || 'none';
    const hasContent = Boolean(
      (statusLine && statusLine !== 'Waiting for response…') ||
        headersText.trim() ||
        bodyText.trim() ||
        rawText.trim()
    );

    return {
      __normalized: true,
      statusLine: statusLine || 'Response',
      headersText,
      bodyText,
      rawText,
      prettyHtml,
      formatType,
      responseTime,
      hasContent
    };
  }

  renderResponseContent(payload) {
    const state = this.normalizeResponsePayload(payload);

    if (!state.hasContent) {
      return '<div class="repeater-response-placeholder">Waiting for response…</div>';
    }

    const rawBlock = state.rawText || [state.statusLine, state.headersText, state.bodyText].filter(Boolean).join('\n\n');
    const rawPanel = `<pre class="code-block">${escapeHtml(rawBlock)}</pre>`;
    const headersPanel = state.headersText
      ? `<pre class="code-block">${escapeHtml(state.headersText)}</pre>`
      : '<pre class="code-block">No response headers captured.</pre>';
    const hexPanel = state.bodyText
      ? `<pre class="code-block">${escapeHtml(formatHexDumpFromString(state.bodyText))}</pre>`
      : '<pre class="code-block">No body captured.</pre>';

    return `
      <div class="repeater-response-panels" data-scope="response">
        <div class="repeater-response-panel is-active" data-panel="raw">
          ${rawPanel}
        </div>
        <div class="repeater-response-panel" data-panel="headers">
          ${headersPanel}
        </div>
        <div class="repeater-response-panel" data-panel="hex">
          ${hexPanel}
        </div>
      </div>
    `;
  }

  applyResponseToPanel(panel, payload) {
    const normalized = this.normalizeResponsePayload(payload);
    if (!panel) {
      return normalized;
    }

    const statusEl = panel.querySelector('[data-response-status]');
    if (statusEl) {
      statusEl.textContent = normalized.statusLine || 'Waiting for response…';
    }

    const timeEl = panel.querySelector('[data-response-time]');
    if (timeEl) {
      if (typeof normalized.responseTime === 'number' && Number.isFinite(normalized.responseTime)) {
        timeEl.hidden = false;
        timeEl.textContent = `${normalized.responseTime} ms`;
      } else {
        timeEl.hidden = true;
        timeEl.textContent = '';
      }
    }

    const container = panel.querySelector('.repeater-response-body');
    if (container) {
      container.innerHTML = this.renderResponseContent(normalized);
      this.attachResponseViewHandlers(panel);
      this.syncResponsePanels(panel);
    }

    return normalized;
  }

  syncResponsePanels(root) {
    if (!root) return;
    const scope = root.querySelector('.repeater-section--response');
    if (!scope) return;
    const activeButton = scope.querySelector('.repeater-response-tab.is-active') || scope.querySelector('.repeater-response-tab');
    if (!activeButton) return;
    const target = activeButton.dataset.panel;
    scope.querySelectorAll('.repeater-response-tab').forEach((button) => {
      const isActive = button === activeButton;
      button.classList.toggle('is-active', isActive);
      button.setAttribute('aria-selected', String(isActive));
    });
    scope.querySelectorAll('.repeater-response-panel').forEach((panel) => {
      panel.classList.toggle('is-active', panel.dataset.panel === target);
    });
  }

  renderTabContent(tab) {
    const responseState = this.normalizeResponsePayload(tab.response);
    const hasTiming = typeof responseState.responseTime === 'number' && Number.isFinite(responseState.responseTime);
    const responseStatus = escapeHtml(responseState.statusLine || 'Waiting for response…');
    const responseTimeText = hasTiming ? `${responseState.responseTime} ms` : '';

    return `
      <div class="repeater-layout">
        <div class="repeater-left">
          <div class="repeater-request-top">
            <select class="input repeater-method">
              <option value="GET">GET</option>
              <option value="POST">POST</option>
              <option value="PUT">PUT</option>
              <option value="PATCH">PATCH</option>
              <option value="DELETE">DELETE</option>
              <option value="HEAD">HEAD</option>
              <option value="OPTIONS">OPTIONS</option>
            </select>
            <input class="input repeater-url" type="url" placeholder="https://example.com/api">
            <button class="btn btn-primary send-request" type="button">Send</button>
          </div>

          <div class="repeater-section repeater-section--raw">
        <div class="repeater-section-header">
          <span>Raw Request</span>
          <div class="repeater-request-actions">
            <button class="btn btn-ghost btn-xs duplicate-request" type="button" title="Duplicate tab">Duplicate</button>
          </div>
        </div>
            <textarea class="code-input repeater-raw" spellcheck="false" placeholder="GET /path HTTP/1.1&#10;Host: example.com&#10;User-Agent: ...&#10;&#10;{\n  \\"key\\": \\"value\\"\n}"></textarea>
            <div class="repeater-note">Edit the full HTTP message. Method and URL fields are kept in sync with the first request line.</div>
          </div>
        </div>

        <div class="repeater-right">
          <div class="repeater-section repeater-section--response">
            <div class="repeater-section-header repeater-response-header">
              <span>Response</span>
              <div class="repeater-response-header-actions">
                <div class="repeater-response-meta">
                  <span class="repeater-response-status-line" data-response-status>${responseStatus}</span>
                  <span class="response-tag" data-response-time${hasTiming ? '' : ' hidden'}>${escapeHtml(responseTimeText)}</span>
                </div>
                <div class="repeater-response-toggle" role="tablist" aria-label="Response views">
                  <button type="button" class="btn btn-ghost btn-xs repeater-response-tab is-active" data-panel="raw" role="tab" aria-selected="true">Raw</button>
                  <button type="button" class="btn btn-ghost btn-xs repeater-response-tab" data-panel="headers" role="tab" aria-selected="false">Headers</button>
                  <button type="button" class="btn btn-ghost btn-xs repeater-response-tab" data-panel="hex" role="tab" aria-selected="false">Hex</button>
                </div>
              </div>
            </div>
            <div class="repeater-response-body" data-response-for="${tab.id}">
              ${this.renderResponseContent(responseState)}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  async executeRequest(tabId) {
    const tab = this.tabs.find((item) => item.id === tabId);
    const panel = this.panelsContainer?.querySelector(`.repeater-tab-content[data-tab-id="${tabId}"]`);
    if (!tab || !panel) return;

    const sendButton = panel.querySelector('.send-request');
    const urlInput = panel.querySelector('.repeater-url');
    if (!urlInput || !urlInput.value.trim()) {
      this.updateResponse(tabId, { rawText: 'Error: request URL missing' });
      return;
    }

    const requestData = this.collectStructuredRequest(panel, tab);
    if (!requestData.url) {
      this.updateResponse(tabId, { rawText: 'Error: request URL missing' });
      return;
    }

    const originalLabel = sendButton?.textContent || 'Send';
    if (sendButton) {
      sendButton.disabled = true;
      sendButton.textContent = 'Sending…';
    }

    const headersForFetch = new Headers();
    Object.entries(requestData.headers).forEach(([name, value]) => {
      if (Array.isArray(value)) {
        value.forEach((v) => headersForFetch.append(name, v));
      } else {
        headersForFetch.append(name, value);
      }
    });

    const fetchOptions = {
      method: requestData.method || 'GET',
      headers: headersForFetch
    };
    const upperMethod = fetchOptions.method.toUpperCase();
    if (requestData.body && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
      fetchOptions.body = requestData.body;
    }

    const startTime = performance.now();
    try {
      const response = await fetch(requestData.url, fetchOptions);
      const elapsed = Math.round(performance.now() - startTime);
      const responseHeaders = {};
      response.headers.forEach((value, name) => {
        responseHeaders[name] = value;
      });
      const bodyText = await response.text();
      const formatted = this.formatResponse(response, responseHeaders, bodyText, elapsed);
      this.updateResponse(tabId, formatted);
    } catch (error) {
      this.updateResponse(tabId, {
        statusLine: 'Request failed',
        headersText: '',
        bodyText: '',
        prettyHtml: '',
        rawText: `Error: ${error.message}` ,
        responseTime: null
      });
    } finally {
      if (sendButton) {
        sendButton.disabled = false;
        sendButton.textContent = originalLabel;
      }
    }
  }

  formatResponse(response, headersObj, bodyText, elapsed) {
    const statusLine = `HTTP/1.1 ${response.status} ${response.statusText}`;
    const headersText = Object.entries(headersObj)
      .map(([key, value]) => {
        if (Array.isArray(value)) {
          return value.map((v) => `${key}: ${v}`).join('\n');
        }
        return `${key}: ${value}`;
      })
      .join('\n');

    const pretty = buildPrettyBody(bodyText, headersObj['content-type'] || headersObj['Content-Type'] || '');

    return {
      statusLine,
      headersText,
      bodyText,
      prettyHtml: pretty.highlighted,
      formatType: pretty.type,
      responseTime: elapsed,
      rawText: `${statusLine}\n\n${headersText}\n\n${bodyText}`
    };
  }

  updateResponse(tabId, payload) {
    const panel = this.panelsContainer?.querySelector(`.repeater-tab-content[data-tab-id="${tabId}"]`);
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!panel || !tab) return;

    const normalized = this.applyResponseToPanel(panel, payload);
    tab.response = normalized;
  }
}

// ---------------------------------------------------------------------------
// Rules & options
// ---------------------------------------------------------------------------

class RuleManager {
  constructor() {
    this.rules = [];
    this.ruleModal = createModal($('#rule-modal'));
    this.elements = {
      ruleList: $('#rules-list'),
      addRule: $('#add-rule-btn'),
      saveRule: $('#save-rule-btn'),
      cancelRule: $('#cancel-rule-btn'),
      interceptForm: $('#intercept-rule-form'),
      interceptInput: $('#intercept-domain'),
      interceptList: $('#intercept-rules-list')
    };
    this.editingRule = null;
    this.interceptRules = [];

    this.bindEvents();
    this.loadRules();
    this.loadInterceptRules();
  }

  bindEvents() {
    this.elements.addRule?.addEventListener('click', () => this.openRuleModal());
    this.elements.cancelRule?.addEventListener('click', () => this.closeRuleModal());
    this.elements.saveRule?.addEventListener('click', () => this.saveRule());

    this.elements.ruleList?.addEventListener('click', (event) => {
      const target = event.target.closest('[data-rule-action]');
      if (!target) return;
      const ruleId = target.dataset.ruleId;
      if (!ruleId) return;
      event.preventDefault();
      event.stopPropagation();
      if (target.dataset.ruleAction === 'remove') {
        this.removeRule(ruleId);
      } else if (target.dataset.ruleAction === 'edit') {
        const rule = this.rules.find((item) => item.id === ruleId);
        if (rule) {
          this.openRuleModal(rule);
        }
      }
    });

    this.elements.ruleList?.addEventListener('change', (event) => {
      const toggle = event.target.closest('[data-rule-toggle]');
      if (!toggle) return;
      const ruleId = toggle.dataset.ruleId;
      if (!ruleId) return;
      event.preventDefault();
      event.stopPropagation();
      this.updateRuleEnabled(ruleId, toggle.checked);
    });

    this.elements.interceptForm?.addEventListener('submit', (event) => {
      event.preventDefault();
      this.addInterceptRule();
    });

    $('#add-intercept-rule-btn')?.addEventListener('click', (event) => {
      event.preventDefault();
      this.addInterceptRule();
    });
  }

  async loadRules() {
    try {
      const response = await SafeChrome.sendMessage({ action: 'get-rules' });
      if (response?.rules) {
        this.rules = Array.isArray(response.rules) ? response.rules : [];
      } else {
        this.rules = [];
      }
    } catch (error) {
      console.warn('Failed to load rewrite rules', error);
      this.rules = [];
    }
    this.renderRules();
  }

  renderRules() {
    const container = this.elements.ruleList;
    if (!container) return;
    container.innerHTML = '';

    if (!this.rules.length) {
      container.innerHTML = '<p class="helper-text">No rewrite rules defined yet.</p>';
      return;
    }

    const typeLabels = {
      'request-header': 'Request header',
      'request-body': 'Request body',
      'request-url': 'Request URL',
      'response-header': 'Response header',
      'response-body': 'Response body'
    };

    this.rules.forEach((rule) => {
      const item = document.createElement('div');
      item.className = 'rule-item';
      item.dataset.ruleId = rule.id || '';
      const matchValue = escapeHtml(rule.match?.value ?? '');
      const matchLabel = rule.match?.isRegex ? `${matchValue} (regex)` : matchValue;
      const replaceValue = escapeHtml(rule.replace ?? '');
      const typeLabel = escapeHtml(typeLabels[rule.type] || rule.type || 'Unknown');
      item.innerHTML = `
        <header>
          <span>${escapeHtml(rule.comment || 'Unnamed rule')}</span>
          <div class="rule-actions">
            <button class="btn btn-ghost btn-xs" type="button" data-rule-action="edit" data-rule-id="${escapeHtml(rule.id ?? '')}">Edit</button>
            <button class="btn btn-ghost btn-xs" type="button" data-rule-action="remove" data-rule-id="${escapeHtml(rule.id ?? '')}">Remove</button>
          </div>
        </header>
        <div class="rule-meta">
          <span>Type: ${typeLabel}</span>
          <span>Match: ${matchLabel || '<em>(empty)</em>'}</span>
          <span>Replace: ${replaceValue || '<em>(empty)</em>'}</span>
          <span>Status: ${rule.enabled === false ? 'Disabled' : 'Enabled'}</span>
          <label class="rule-toggle">
            <input type="checkbox" data-rule-toggle data-rule-id="${escapeHtml(rule.id ?? '')}" ${rule.enabled === false ? '' : 'checked'}>
            <span>Active</span>
          </label>
        </div>
      `;
      container.appendChild(item);
    });
  }

  async saveRule() {
    const rule = {
      type: $('#rule-type')?.value || 'request-header',
      match: {
        value: $('#rule-match')?.value || '',
        isRegex: Boolean($('#rule-regex')?.checked)
      },
      replace: $('#rule-replace')?.value || '',
      comment: $('#rule-comment')?.value || '',
      enabled: $('#rule-enabled') ? Boolean($('#rule-enabled').checked) : true
    };

    if (this.editingRule?.id) {
      rule.id = this.editingRule.id;
    }

    try {
      const response = await SafeChrome.sendMessage({ action: 'add-rule', rule });
      if (response?.success && response.rule) {
        const normalized = response.rule;
        if (this.editingRule?.id === normalized.id) {
          this.rules = this.rules.map((item) => (item.id === normalized.id ? normalized : item));
        } else {
          this.rules = [normalized, ...this.rules.filter((item) => item.id !== normalized.id)];
        }
        this.renderRules();
        this.closeRuleModal();
        return;
      }

      if (response?.error) {
        window.alert(response.error);
        return;
      }

      const errorMessage = response?.error || 'Failed to save rule';
      console.warn('Failed to save rule', errorMessage);
      window.alert(errorMessage);
    } catch (error) {
      console.warn('Failed to save rule', error);
      window.alert(error.message || String(error));
    }
  }

  async removeRule(ruleId) {
    if (!ruleId) return;
    try {
      const response = await SafeChrome.sendMessage({ action: 'remove-rule', ruleId });
      if (response?.success && response.removed !== false) {
        this.rules = this.rules.filter((rule) => rule.id !== ruleId);
        this.renderRules();
        if (this.editingRule?.id === ruleId) {
          this.closeRuleModal();
        }
      } else if (response?.error) {
        window.alert(response.error);
      }
    } catch (error) {
      console.warn('Failed to remove rule', error);
      window.alert(error.message || String(error));
    }
  }

  openRuleModal(rule = null) {
    this.populateRuleForm(rule);
    this.ruleModal.open();
  }

  closeRuleModal() {
    this.ruleModal.close();
    this.clearRuleForm();
  }

  clearRuleForm() {
    this.populateRuleForm(null);
  }

  populateRuleForm(rule) {
    if (rule) {
      this.editingRule = rule;
      const typeField = $('#rule-type');
      if (typeField) typeField.value = rule.type || 'request-header';
      const matchField = $('#rule-match');
      if (matchField) matchField.value = rule.match?.value ?? '';
      const replaceField = $('#rule-replace');
      if (replaceField) replaceField.value = rule.replace ?? '';
      const commentField = $('#rule-comment');
      if (commentField) commentField.value = rule.comment ?? '';
      const regexField = $('#rule-regex');
      if (regexField) regexField.checked = Boolean(rule.match?.isRegex);
      const enabledField = $('#rule-enabled');
      if (enabledField) enabledField.checked = rule.enabled !== false;
    } else {
      this.editingRule = null;
      const typeField = $('#rule-type');
      if (typeField) typeField.value = 'request-header';
      const matchField = $('#rule-match');
      if (matchField) matchField.value = '';
      const replaceField = $('#rule-replace');
      if (replaceField) replaceField.value = '';
      const commentField = $('#rule-comment');
      if (commentField) commentField.value = '';
      const regexField = $('#rule-regex');
      if (regexField) regexField.checked = false;
      const enabledField = $('#rule-enabled');
      if (enabledField) enabledField.checked = true;
    }
  }

  applyRemoteRules(rules) {
    if (Array.isArray(rules)) {
      this.rules = rules;
      this.renderRules();
      if (this.editingRule) {
        const modal = $('#rule-modal');
        const updated = this.rules.find((rule) => rule.id === this.editingRule.id);
        if (updated) {
          this.editingRule = updated;
          if (modal?.classList.contains('is-open')) {
            this.populateRuleForm(updated);
          }
        } else if (modal?.classList.contains('is-open')) {
          this.closeRuleModal();
        }
      }
    }
  }

  async updateRuleEnabled(ruleId, enabled) {
    const targetRule = this.rules.find((rule) => rule.id === ruleId);
    if (!targetRule) return;
    const payload = {
      ...targetRule,
      enabled: Boolean(enabled)
    };
    try {
      const response = await SafeChrome.sendMessage({ action: 'add-rule', rule: payload });
      if (response?.success && response.rule) {
        this.rules = this.rules.map((rule) =>
          rule.id === ruleId ? response.rule : rule
        );
        this.renderRules();
        if (this.editingRule?.id === ruleId) {
          const modal = $('#rule-modal');
          if (modal?.classList.contains('is-open')) {
            this.populateRuleForm(response.rule);
          }
        }
      } else if (response?.error) {
        window.alert(response.error);
        this.renderRules();
      }
    } catch (error) {
      console.warn('Failed to toggle rule', error);
      window.alert(error.message || String(error));
      this.renderRules();
    }
  }

  async loadInterceptRules() {
    const response = await SafeChrome.sendMessage({ action: 'get-intercept-rules' });
    if (response?.rules) {
      this.renderInterceptRules(response.rules);
    }
  }

  renderInterceptRules(rules) {
    const container = this.elements.interceptList;
    if (!container) return;
    this.interceptRules = Array.isArray(rules) ? rules : [];
    container.innerHTML = '';

    if (!this.interceptRules.length) {
      container.innerHTML = '<p class="helper-text">No intercept rules</p>';
      return;
    }

    this.interceptRules.forEach((rule) => {
      const item = document.createElement('div');
      item.className = 'rule-item';
      const hostLabel = (rule.domain && rule.domain.trim()) ? rule.domain : '(any host)';
      const pathLabel = rule.pathPattern && rule.pathPattern.trim() ? rule.pathPattern : '/*';
      const patternLabel = rule.urlPattern && rule.urlPattern.trim() ? rule.urlPattern : '*://*/*';
      item.innerHTML = `
        <header>
          <span title="${escapeHtml(hostLabel)}">${escapeHtml(hostLabel)}</span>
          <button class="btn btn-ghost" data-remove-rule="${escapeHtml(String(rule.id))}" type="button">Remove</button>
        </header>
        <div class="rule-meta">
          <span title="${escapeHtml(pathLabel)}">Path: ${escapeHtml(pathLabel)}</span>
          <span class="rule-pattern" title="${escapeHtml(patternLabel)}">Pattern: ${escapeHtml(patternLabel)}</span>
          <span class="rule-id">ID: ${escapeHtml(String(rule.id))}</span>
        </div>
      `;
      container.appendChild(item);
    });

    container.querySelectorAll('[data-remove-rule]').forEach((button) => {
      button.addEventListener('click', () => this.removeInterceptRule(button.dataset.removeRule));
    });
  }

  async addInterceptRule() {
    const input = this.elements.interceptInput;
    const pathInput = $('#intercept-path');
    if (!input) return;
    const domain = input.value.trim();
    const path = pathInput?.value.trim() || '';
    if (!domain && !path) {
      window.chromeBurpSuitePanel?.notify?.({
        message: '请输入至少一个域名或路径',
        level: 'warning',
        source: 'Options'
      });
      return;
    }

    const response = await SafeChrome.sendMessage({
      action: 'add-intercept-rule',
      domain,
      urlPattern: path
    });

    if (response?.success) {
      input.value = '';
      if (pathInput) pathInput.value = '';
      this.loadInterceptRules();
    } else if (response?.error) {
      console.warn('Failed to add intercept rule', response.error);
      window.chromeBurpSuitePanel?.notify?.({
        message: response.error,
        level: 'error',
        source: 'Options'
      });
    }
  }

  async removeInterceptRule(ruleId) {
    const response = await SafeChrome.sendMessage({
      action: 'remove-intercept-rule',
      ruleId: ruleId
    });
    if (response?.success) {
      this.loadInterceptRules();
    } else if (response?.error) {
      window.chromeBurpSuitePanel?.notify?.({
        message: response.error,
        level: 'error',
        source: 'Options'
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Panel bootstrap
// ---------------------------------------------------------------------------

class PanelApp {
  constructor() {
    this.statusManager = new GlobalStatusManager({
      statusElement: $('#panel-status'),
      toastContainer: $('#toast-container')
    });

    this.notify = (payload) => {
      this.statusManager.pushToast(payload);
    };

    this.intercept = new InterceptController({
      onSendToRepeater: (request) => this.handleSendToRepeater(request),
      onStatusUpdate: (status) => this.statusManager.update(status),
      onNotify: (payload) => this.statusManager.pushToast(payload)
    });
    this.history = new HistoryController({
      onSendToRepeater: (request) => this.handleSendToRepeater(request)
    });
    this.repeater = new RepeaterManager();
    this.rules = new RuleManager();
    this.networkFallbackProcessed = new Set();

    this.mainTabs = createTabGroup($('[data-tab-group="main"]'), '.panel');
    this.proxyTabs = createTabGroup($('#proxy-panel [data-tab-group="proxy"]'), '#proxy-panel .sub-panel', {
      onChange: (target) => {
        if (target === 'history-panel') {
          this.history.startAutoRefresh();
          this.history.notifyActivated();
        } else {
          this.history.stopAutoRefresh();
        }
      }
    });

    createTabGroup($('#history-panel [data-tab-group="history-viewer"]'), '#proxy-panel .viewer-section');

    $('#add-repeater-tab')?.addEventListener('click', () => {
      this.repeater.addTab({ title: `Request ${this.repeater.tabs.length + 1}` });
    });

    SafeChrome.onMessage((message) => this.handleBackgroundMessage(message));

    if ($('#history-panel')?.classList.contains('is-active')) {
      this.history.notifyActivated();
    }

    this.statusManager.update();

    if (chrome?.devtools?.network?.onRequestFinished) {
      chrome.devtools.network.onRequestFinished.addListener((request) =>
        this.handleNetworkRequestFinished(request)
      );
    }
  }

  handleSendToRepeater({ title, url, requestText, richRequest }) {
    if (richRequest) {
      const headersArray = Array.isArray(richRequest.headersArray)
        ? richRequest.headersArray
        : [];
      const headersText = headersArray
        .map((header) => `${header.name}: ${header.value ?? ''}`)
        .join('\n');
      const bodyText = richRequest.bodyText || '';
      const method = richRequest.method || 'GET';
      const rawRequest =
        richRequest.rawRequest ||
        buildRawHttpRequest({
          method,
          url: richRequest.url || url || '',
          headersArray,
          bodyText
        });

      this.repeater.addTab({
        title,
        url: richRequest.url || url || '',
        method,
        headersText,
        bodyText,
        requestText: rawRequest
      });
    } else {
      this.repeater.addTab({ title, url, requestText });
    }
    this.mainTabs.activate('repeater-panel');
  }

  handleBackgroundMessage(message) {
    switch (message?.action) {
      case 'request-intercepted':
        if (message.request) {
          this.intercept.handleExternalIntercept(message.request);
        }
        break;
      case 'history-updated':
        this.history.handleExternalHistoryUpdate(message.data?.request);
        break;
      case 'repeat-response':
        this.repeater.updateResponse(this.repeater.activeTabId, JSON.stringify(message, null, 2));
        break;
      case 'repeat-error':
        this.repeater.updateResponse(this.repeater.activeTabId, `Error: ${message.error}`);
        if (message.error) {
          this.statusManager.pushToast({
            message: message.error,
            level: 'error',
            source: 'Repeater'
          });
        }
        break;
      case 'intercept-rules-updated':
        if (Array.isArray(message.data?.rules)) {
          this.rules?.renderInterceptRules(message.data.rules);
        }
        break;
      case 'rewrite-rules-updated':
        if (message.data?.rules && this.rules) {
          this.rules.applyRemoteRules(message.data.rules);
        }
        if (message.data?.interceptsUpdated) {
          this.intercept?.fetchInterceptQueue();
        }
        break;
      default:
        break;
    }
  }

  handleNetworkRequestFinished(request) {
    try {
      if (!request || typeof request.getContent !== 'function') return;
      const requestId = request.requestId || request._requestId || null;
      const url = request.request?.url || request.url || '';
      if (!url) return;

      const cacheKey = requestId ? `id:${requestId}` : `url:${url}`;
      if (this.networkFallbackProcessed.has(cacheKey)) {
        return;
      }

      request.getContent((body, encoding) => {
        if (!body) return;
        this.networkFallbackProcessed.add(cacheKey);
        if (this.networkFallbackProcessed.size > 2000) {
          const removeCount = this.networkFallbackProcessed.size - 1500;
          if (removeCount > 0) {
            const iterator = this.networkFallbackProcessed.values();
            const toDelete = [];
            for (let i = 0; i < removeCount; i += 1) {
              const next = iterator.next();
              if (next.done) break;
              toDelete.push(next.value);
            }
            toDelete.forEach((key) => this.networkFallbackProcessed.delete(key));
          }
        }
        const headers = buildHeaderArrayFromNetwork(request.response?.headers || []);
        SafeChrome.sendMessage({
          action: 'network-response-body',
          requestId,
          url,
          method: request.request?.method || '',
          status: request.response?.status,
          mimeType: request.response?.content?.mimeType || '',
          body,
          encoding: encoding || 'text',
          headers
        }).catch(() => {
          // ignore messaging errors
        });
      });
    } catch (error) {
      console.warn('Network fallback processing failed:', error);
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const app = new PanelApp();
  window.chromeBurpSuitePanel = {
    app,
    notify: app.notify,
    intercept: app.intercept,
    history: app.history,
    repeater: app.repeater,
    status: app.statusManager
  };
});
