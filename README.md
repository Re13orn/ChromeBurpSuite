# Chrome Burp Suite

一个面向安全测试与调试场景的 Chrome DevTools 扩展，提供接近 Burp Suite 的拦截、改写、重放与历史审计体验。

## 核心亮点

- **可控拦截**：自定义域名/路径作用域，结合 Chrome Debugger 的 `Fetch` 协议精准暂停请求。
- **即时改写**：支持请求头/体、响应头/体的手动编辑与规则自动改写，保留原始内容便于对比。
- **历史审计**：结构化的 History 视图，支持快速搜索、排除列表、排序过滤，并保留响应兜底抓取。
- **Repeater 工具**：将历史或拦截请求一键推送到 Repeater，支持副本、差异高亮与多标签管理。
- **可视化配置**：Options 面板提供拦截范围、规则管理、导入导出等常用能力，实时校验提示。

## 界面预览

![Proxy Intercept 面板截图](imgs/Proxy-Intercept.jpg)
![HTTP History 面板截图](imgs/History.jpg)
![Repeater 面板截图](imgs/Repeater.jpg)

## 快速开始

1. 下载或克隆本仓库。
2. 打开 Chrome，访问 `chrome://extensions/`。
3. 打开右上角的 **开发者模式**。
4. 选择 **加载已解压的扩展程序**，指向项目根目录。
5. 打开任意页面后启动 DevTools，切换到 **Burp Suite** 面板即可使用。

## 使用指南

### 拦截 (Proxy → Intercept)
- 切换拦截开关以启用/暂停拦截，拦截状态与 Chrome Debugger 连接状态会显示在顶部提示条。
- 使用队列列表浏览 backlog，支持上一条/下一条、快捷 forward/drop、复制或恢复原始内容。
- Options 面板可配置 **URL Intercept Rules**：同时支持 Host 与 Path 模式（`*` 通配或 `/regex/`）。

### 历史记录 (Proxy → HTTP History)
- 快速过滤栏提供 Host/Method/Status 筛选，结合搜索框可定位目标请求。
- 高级筛选支持排除 Host / Path / 关键词、隐藏静态资源、基于响应大小/耗时过滤。
- Response 无法直接抓取时，会自动回退到 `chrome.devtools.network` 捕获内容，尽量保证体积完整。

### Repeater
- 从历史或拦截视图发送请求到 Repeater，可创建副本标签，独立修改后发送。
- 支持 Raw/Pretty/Headers 视图切换，自动格式化 JSON/XML，并提供差异高亮。

### 自动改写 (Proxy → Match and replace)
- 规则表单支持即时校验（非法正则、空值即时提示），保存失败会直接高亮问题字段。
- 列表支持排序、分组、搜索，新增命中次数列帮助排查。
- 导入/导出 JSON 以备份规则；启停、删除带有 loading 与撤销提示。

## 项目结构

```
ChromeBurpSuite/
├── manifest.json          # 扩展配置
├── background.js          # Service Worker（拦截、历史、规则核心）
├── devtools/              # DevTools 面板资源
│   ├── devtools.html
│   ├── devtools.js
│   ├── panel.html
│   ├── panel.css
│   └── panel.js
├── content/               # 内容脚本
│   └── content.js
├── popup/                 # 浏览器工具栏弹窗
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
└── assets/                # 图标等静态资源
    ├── icon-16.png
    ├── icon-48.png
    └── icon-128.png
```

## 权限说明

- `debugger`：通过 Chrome Debugger 附着标签页，启用 `Fetch` 模式实现精准拦截。
- `webRequest` / `declarativeNetRequestWithHostAccess`：补充监听与兼容旧规则。
- `storage`：持久化拦截队列、历史、规则配置等数据。
- `tabs` / `activeTab` / `scripting`：与当前标签页交互、注入必要脚本。

## 打包发布

1. 执行 `npm ci`（若有依赖）或确认源码无额外构建步骤。
2. 确认 `manifest.json` 中版本号符合发布计划。
3. 压缩以下文件/目录为 ZIP 包：
   - `assets/`
   - `background.js`
   - `content/`
   - `devtools/`
   - `intercept-handler.html`
   - `manifest.json`
   - `popup/`
4. 上传至 Chrome Web Store 或企业分发平台。

## 贡献指南

- 欢迎通过 Issue/PR 反馈功能建议与缺陷。
- 提交前请确保通过 `node --check background.js devtools/panel.js` 等基础语法检查。
- 若新增 API 权限或存储结构，请同步更新 README 与 manifest 注释。

## 免责声明

本扩展仅供学习研究与授权测试环境使用。若因不当使用导致任何法律风险或损失，责任由使用者自行承担。

## 许可证

MIT License
