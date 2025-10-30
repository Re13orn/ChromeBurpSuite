// DevTools 面板注册
chrome.devtools.panels.create(
  'Burp Suite',
  'assets/icon-16.png',
  'devtools/panel.html',
  function(panel) {
    console.log('Chrome Burp Suite DevTools 面板已创建');
  }
);