// Content Script - 简化版本 (被动模式，不干扰页面功能)

// 全局标识符，防止重复注入
const SCRIPT_ID = 'chrome-burp-suite-content-script';

// 安全的Chrome API包装器
const SafeChromeAPI = {
  isAvailable() {
    try {
      return !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }
};

class ContentInterceptor {
  constructor() {
    this.isActive = true;
    this.init();
  }

  init() {
    // 简化版初始化：只做基本的上下文监控
    console.log('Chrome Burp Suite: Content script initialized in passive mode');
    
    // 设置上下文检查
    this.setupContextMonitoring();
  }

  setupContextMonitoring() {
    // 使用保守的检查策略
    const checkInterval = setInterval(() => {
      if (!this.isActive) {
        clearInterval(checkInterval);
        return;
      }

      // 简单检查，避免触发API调用
      if (!SafeChromeAPI.isAvailable()) {
        this.handleContextInvalidation();
        clearInterval(checkInterval);
      }
    }, 30000); // 增加检查间隔到30秒，减少开销
  }

  handleContextInvalidation() {
    if (!this.isActive) return;

    console.log('Chrome Burp Suite: Extension context invalidated, shutting down content script');
    
    this.isActive = false;
    
    // 清理全局标记
    if (window.chromeBurpSuiteContentScript) {
      delete window.chromeBurpSuiteContentScript;
    }
  }
}

// 安全的初始化逻辑
(() => {
  // 防止重复初始化
  if (window.chromeBurpSuiteContentScript) {
    return;
  }

  // 检查Chrome扩展环境
  if (!SafeChromeAPI.isAvailable()) {
    console.warn('Chrome Burp Suite: Chrome extension context not available');
    return;
  }

  // 标记已初始化
  window.chromeBurpSuiteContentScript = true;

  // 初始化拦截器
  try {
    const interceptor = new ContentInterceptor();
    
    // 在页面卸载时清理
    window.addEventListener('beforeunload', () => {
      if (interceptor) {
        interceptor.handleContextInvalidation();
      }
    });
    
    console.log('Chrome Burp Suite: Content script initialized successfully (passive mode)');
  } catch (error) {
    console.warn('Chrome Burp Suite: Failed to initialize content script:', error);
    
    // 清理标记
    if (window.chromeBurpSuiteContentScript) {
      delete window.chromeBurpSuiteContentScript;
    }
  }
})();