# Melo 的 MCP、CLI 与运行时生命周期审计

2026-11-30，墨尔本。产品工作树为 `master@09d72062`，运行中的服务在 `/api/health` 自报启动版本 `8239de0810b0`、Node `22.22.2`。自更新工具另在 `codex/rsi-tools-20261128@530f4f6d`。下文把分支专有的发布代码单独标出。

## 哪些已经失去支持

| 优先级 | 代码和实物 | 影响与建议 |
| --- | --- | --- |
| 高 · 正式版 Discord 语音 | `src/services/remote/discordVoiceSession.js:179` 用 `joinVoiceChannel`。主锁固定 `@discordjs/voice 0.17.0`，发布者明确标注该版用了弃用的加密模式 | Discord 从 2026-03-01 起要求语音通话支持 DAVE 端到端加密。旧库与服务要求冲突。稳定版 0.19.2 声明 Node ≥22.12，包含 DAVE 依赖。升级后用测试频道验证加入、接收和发送音频；本次没有发起通话。[Discord 语音协议](https://docs.discord.com/developers/topics/voice-connections) · [0.17.0 元数据](https://registry.npmjs.org/@discordjs%2Fvoice/0.17.0) · [0.19.2 元数据](https://registry.npmjs.org/@discordjs%2Fvoice/0.19.2) |
| 高 · 正式版桌宠 | `desktop-pet/package.json:16` → `scripts/bundle-desktop-pet.js:23`。从已安装 Melo.app 内读取到 Electron Framework 的 CFBundleVersion 为 37.10.3 | Electron 37 已于 2026-01-15 结束支持。范围是桌宠内嵌的 Chromium/Node，桌面主窗口使用 WKWebView。升级受支持的 Electron，并验证两种皮肤、窗口透明度、交互与退出。[Electron 发布周期](https://releases.electronjs.org/schedule) |
| 中 · 正式版 Markdown 转 PDF | `src/mcp/presets.js:48` 起的版本表与预设固定转换器 2.2.0。它的 npm 清单直接钉住 Puppeteer 23.11.1 | 转换器本身仍是最新发布版，但渲染依赖已明确停止支持。优先评估替换渲染依赖或转换器，保留工具名和现有授权，验证中文、分页和代码块。[转换器依赖](https://registry.npmjs.org/@99xio%2Fmarkdown2pdf-mcp/2.2.0) · [Puppeteer 弃用声明](https://registry.npmjs.org/puppeteer/23.11.1) |
| 中 · 自更新分支的构建隔离 | `src/development/release/local_build.py:58` 用 `sandbox-exec -f` 包裹本机 Xcode 构建及预检。本机工具存在，随 macOS 提供的手册标为 DEPRECATED | 后续 macOS 兼容性需要专门验证。可保留现在的同机工作目录和权限边界，把执行器封装成可替换组件，探测不可用时终止构建。App Sandbox 对动态运行第三方构建脚本的适配需单独验证。[Apple 工程师讨论](https://developer.apple.com/forums/thread/661939) · [Apple 的沙箱 helper 文档](https://developer.apple.com/documentation/xcode/embedding-a-helper-tool-in-a-sandboxed-app) |
| 小改 · iPhone 签名读取及桌宠打包 | 自更新分支 `src/development/release/build.py:46` 使用 `codesign -d --entitlements :-`。主线 `scripts/bundle-desktop-pet.js:60` 使用 `--deep --sign` | 在同一份原签名 iPhone 包上只读对比，旧写法打印弃用警告；`codesign -d --entitlements - --xml` 成功，解析得到相同字典。系统手册将 `--deep` **签名**标为自 macOS 13 起弃用；桌宠应由内到外签嵌套代码，保留下一行的 `--verify --deep --strict`。[Apple 签名说明](https://developer.apple.com/library/archive/technotes/tn2206/_index.html) |

## 哪些版本落后，哪些可以保留

| 用途 | 当前 → 上游稳定版 | 结论 |
| --- | --- | --- |
| 浏览器 MCP / 搜索读页 CLI / 项目 Playwright 核心 | MCP 0.0.71 → 0.0.86；CLI 0.1.11 → 0.1.25；playwright-core 1.60.0 → 1.65.1 | MCP 由 `src/mcp/presets.js` 启动，读页由 `src/web/playwrightFetcher.js:73`、`:210` 单独通过 npx 启动；调一个版本不会更新另一个。旧 MCP 和 CLI 的 npm 清单都依赖 1.60 的预发布构建。一起验证搜索→打开页面→读取正文→关闭会话，再锁定各自版本。[MCP](https://registry.npmjs.org/@playwright%2Fmcp/0.0.86) · [CLI](https://registry.npmjs.org/@playwright%2Fcli/0.1.25) · [Core](https://registry.npmjs.org/playwright-core/1.65.1) |
| 视频字幕和元数据 | 本机 yt-dlp 2026.03.17 → 2026.11.23 | `src/media/extractors/youtubeExtractor.js:52` 从环境覆盖或 PATH 取程序。`hasYtDlp` 探测命令可用；字幕和元数据还受站点、运行时与权限影响。建议优先升级并对比同一条公开视频，不把搜索摘要或 oEmbed 标题算作字幕成功。[yt-dlp 发布](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.23) · [上游 JS 运行时说明](https://github.com/yt-dlp/yt-dlp/wiki/EJS) |
| 小红书 / 抖音 | 小红书 v2.7.3 → v2.7.6；抖音 v0.1.0 = 上游最新 release | `src/mcp/socialPresets.js` 锁定仓库、版本、二进制哈希和只读工具。小红书 v2.7.6 的发布说明主要是发帖能力，不能据此认定搜索或登录限制已修。升级时同步校验下载摘要。抖音没有同仓库更新的正式发布可换。[小红书](https://github.com/xpzouying/xiaohongshu-mcp/releases/tag/v2.7.6) · [抖音](https://github.com/yunsur/douyin-mcp/releases/tag/v0.1.0) |
| MCP SDK 与工具发现 | 官方 client/server 2.0.0 → 2.4.0 | `src/mcp/client.js:19` 对普通远端 HTTP 使用 auto，对 stdio、托管社交服务及内置通道走 legacy。stdio、Streamable HTTP 仍是有效传输。自定义仅支持新版协议的 stdio 服务有兼容缺口；已知旧服务可保留旧握手。另有一个新协议兼容点见下文。[SDK 新协议协商](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28) · [SDK 2.4.0](https://registry.npmjs.org/@modelcontextprotocol%2Fclient/2.4.0) |
| 其他网页读取器 | 本机项目旁的 pipx 包 Crawl4AI 0.8.6 → 0.9.6；Scrapling 0.4.7 → 0.5.2；Camoufox 0.4.11 → 0.5.9 | `src/web/externalReaders.js:147` 起三个读取器依次解析实际命令或 Python 环境。数值为找到的本地环境，部署可以覆盖路径。没有查到这三项已弃用的依据。[Crawl4AI](https://pypi.org/project/crawl4ai/) · [Scrapling](https://pypi.org/project/scrapling/) · [Camoufox](https://pypi.org/project/camoufox/) |
| 图表、流程图、公共媒体与模拟器 | AntV 0.9.10、mcp-mermaid 0.4.1、AXe v2.2.0 均与对应最新发布一致 | 前两者通过 npx 启动；`melo-public-media` 在 `src/mcp/publicMediaServer.js:16` 里进程内创建，随 Melo 更新。AXe 属于自更新分支的模拟器工具。没有根据将这几项下线。[AntV](https://registry.npmjs.org/@antv%2Fmcp-server-chart/0.9.10) · [Mermaid](https://registry.npmjs.org/mcp-mermaid/0.4.1) · [AXe](https://github.com/cameroncooke/AXe/releases/tag/v2.2.0) |
| Node 与开发审查 CLI | 运行中的服务 Node 22.22.2；同线 22.23.5 已发布。PATH 上的 npm Codex 启动时报 ENOENT | Node 22 处于维护期，支持到 2027-04-30，可先补小版本再验证下一条 LTS。Codex 是本机 npm 启动器缺原生文件；`scripts/codex-review.sh:41` 优先探测的应用内 CLI 可返回版本 0.171.0-alpha.13.2。这里只执行了版本查询。[Node 支持计划](https://github.com/nodejs/Release/blob/main/schedule.json) · [Node 22.23.5](https://nodejs.org/dist/v22.23.5/) |

**新远端 MCP 的动态工具列表。** `src/mcp/manager.js:180` 初次连接会拉工具，`src/mcp/client.js:35` 注册了旧式 `notifications/tools/list_changed` 处理器。新版协议要求客户端建立 `subscriptions/listen`，本地安装的 SDK 也只在给定相应 `listChanged` 配置时自动订阅。推断：新协议远端连接后再增删工具，Melo 有可能仍显示旧清单。建议用一个可动态增删工具的 HTTP 夹具单独验证，升级 SDK 时一并接线。[官方订阅迁移说明](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)

## 范围、复核与证据

- 通过 `architecture/modules.json` 定位 MCP 注册与 HTTP 入口，核对预设→版本改写→传输→注册、搜索→读页 CLI、视频提取器→yt-dlp、Discord→加入语音、打包脚本→已安装桌宠、开发作业→本地构建与发布工具。核对 34 个 npm 名称/版本组合的发布元数据，以及两个社交 MCP、AXe、yt-dlp 和三个 Python 读页包的上游正式发布。
- 从正确的本地运行实例读取 `/api/mcp/servers` 的登记状态。Playwright、AntV、Markdown 转 PDF、Mermaid、小红书、抖音、公共媒体 7 项均为 connected。仅核对版本、注册和代码路径；没有调用社交账号、发起语音、签名、安装或跑完整功能回归。用户自定义服务与所有传递依赖的安全审计不在本轮范围。
- 可复核：`man sandbox-exec`、`man codesign`、`yt-dlp --version`、`npm view @discordjs/voice@0.17.0 deprecated`、`npm view puppeteer@23.11.1 deprecated`、`npm view @playwright/cli dist-tags.latest`。版本与可用性随发布变化。脱敏本机证据与上游快照存于 `.tmp/mcp-cli-lifecycle-20261130/local.json`、`.tmp/mcp-cli-lifecycle-20261130/upstream.json`。
