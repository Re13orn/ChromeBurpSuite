// Popup 脚本
class PopupController {
  constructor() {
    this.isIntercepting = false;
    this.requestCount = 0;
    this.init();
  }

  init() {
    this.setupEventListeners();
    this.updateStatus();
    this.loadRequestCount();
  }

  setupEventListeners() {
    document.getElementById('toggle-intercept').addEventListener('click', this.toggleIntercept.bind(this));
    document.getElementById('open-devtools').addEventListener('click', this.openDevTools.bind(this));
    document.getElementById('clear-history').addEventListener('click', this.clearHistory.bind(this));
  }

  async toggleIntercept() {
    this.isIntercepting = !this.isIntercepting;
    
    try {
      await chrome.runtime.sendMessage({
        action: 'toggle-intercept',
        enabled: this.isIntercepting
      });
      
      this.updateStatus();
    } catch (error) {
      console.error('切换拦截状态失败:', error);
    }
  }

  updateStatus() {
    const toggleBtn = document.getElementById('toggle-intercept');
    const statusDot = document.querySelector('.status-dot');
    const statusText = document.querySelector('.status-text');
    
    if (this.isIntercepting) {
      toggleBtn.textContent = '停止拦截';
      toggleBtn.classList.add('active');
      statusDot.classList.add('intercepting');
      statusText.textContent = '正在拦截';
    } else {
      toggleBtn.textContent = '启用拦截';
      toggleBtn.classList.remove('active');
      statusDot.classList.remove('intercepting');
      statusText.textContent = 'Ready';
    }
  }

  openDevTools() {
    // 通知用户需要手动打开DevTools
    alert('请按F12打开DevTools，然后点击"Burp Suite"标签页');
  }

  async clearHistory() {
    try {
      await chrome.runtime.sendMessage({
        action: 'clear-history'
      });
      
      this.requestCount = 0;
      this.updateRequestCount();
      
      alert('历史记录已清除');
    } catch (error) {
      console.error('清除历史记录失败:', error);
    }
  }

  async loadRequestCount() {
    try {
      const response = await chrome.runtime.sendMessage({
        action: 'get-history'
      });
      
      if (response && response.history) {
        this.requestCount = response.history.length;
        this.updateRequestCount();
      }
    } catch (error) {
      console.error('加载请求计数失败:', error);
    }
  }

  updateRequestCount() {
    document.getElementById('request-count').textContent = this.requestCount;
  }
}

// 初始化popup
document.addEventListener('DOMContentLoaded', () => {
  new PopupController();
});