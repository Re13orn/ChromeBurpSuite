// 注入页面的脚本 - 简化版（仅用于调试，不影响页面功能）
(function() {
  // 简单的日志记录，不拦截实际请求
  console.log('Chrome Burp Suite: Page script injected (passive mode)');
  
  // 注意: 页面请求拦截已禁用，改用 webRequest API 进行更稳定的请求捕获
  // 这样可以避免干扰页面的正常网络请求功能
})();