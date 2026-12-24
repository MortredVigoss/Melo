# 抓网页时不访问内网

2026-12-24，分支 `feat/guard-page-addresses`，基于 `7507044`。

## 改前的问题

`fetch_url` 只看网址里的字面地址和主机名，域名解析到内网时不会发现。截图用 Playwright 的 `page.route` 检查，它看不到跳转后的请求：请求已经发到内网，之后才拒绝使用结果。浏览器工具、PDF 链接、消息里的链接各有一套判断，或者没有判断。

## 一道检查

`src/web/networkGuard.js` 先解析域名，再判断真实地址。

| 地址 | 结果 |
|---|---|
| 公网 | 放行 |
| 本机、局域网、保留地址 | 停下，在授权卡片里问用户 |
| 云主机元数据地址、链路本地地址 | 始终拒绝，不能授权 |
| 设置里的代理假地址段 | 域名解析到这里时放行，直接写出的地址不放行 |

授权绑定主机、端口和解析出的地址，三者有一个变了就重新问。可选“本次任务”或“当前对话”，没有“始终”。拒绝在本次任务内有效，不会反复问。授权列在原有的对话工具授权里，可以撤销。

## 各入口怎么接

| 入口 | 做法 |
|---|---|
| 抓网页、PDF 链接 | `guardedFetch.js` 自己处理跳转，每一跳都检查，并连到刚检查过的地址 |
| Playwright 命令行、外部读取器、无头截图 | `filterProxy.js` 在本机开一个临时代理，浏览器的全部流量经过它，用完关闭 |
| Melo Chrome（与用户共用登录状态） | `pageGuard.js` 用 DevTools 在每一跳发出前暂停并检查 |
| 消息里的链接、网页搜索结果 | 指向内网的直接跳过，不弹卡片 |

`src/tools/networkAccess.js` 接住检查抛出的错误，向用户询问，同意后重新执行。等用户回答时工具的计时暂停。

设置在“联网搜索”里，名称是“代理软件的假地址段”，默认 `198.18.0.0/15`。不接受覆盖面过大的地址段。

## 证据

- `src/web/networkGuard.test.js`、`guardedFetch.test.js`、`playwrightFetcher.proxy.test.js`、`src/tools/networkAccess.test.js`：真实本机服务器，核对跳转目标收到 0 个请求。
- `src/services/browser/pageGuard.browser.test.js`：真实 Chrome，核对页面、内嵌页、图片、脚本发起的跳转，以及代理是否覆盖本机地址。
- `desktop-ui/e2e/localAddress.browser.test.js`：端到端。测试服务器先返回正常网页，再跳到本机地址，请求被拦下，界面出现授权卡片。

## 没有覆盖

- MCP 服务器和命令行里的网络请求，不经过这道检查。
- 音视频、文档附件的下载，以及固定域名的社交平台读取器。
- Melo Chrome 里的 WebSocket、弹出窗口、另一个进程里内嵌页的跳转，以及检查与连接之间域名解析结果改变的情况。
- 系统代理只接 HTTP 和 HTTPS，SOCKS 与自动配置脚本不接。
- 未在真实 Mac 上运行，macOS 读取系统代理的路径只测了解析。Scrapling、Crawl4AI、Camoufox 与真实的 Playwright 命令行未实际运行。
