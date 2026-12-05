# Melo 社交、视频和编辑工具接入清单

核对日期为 2026-12-05（墨尔本）。源码基准为 `master@123e5858`。当前 Mac 上的 Melo 服务自报启动版本 `473f6cd92be4`、Node `22.22.2`。以下分别注明运行实例、当前源码和发布者文档的证据。调查针对 Mac；iPhone 和 Android 上的 App 不会因为桌面安装了一个 MCP 就具备本机执行能力。

## 先看结果

抖音最值得新增的是开放平台官方搜索；小红书已有的社区 MCP 值得升级并保留访客读页；TikTok 的已知链接、全站关键词搜索和广告账户分别需要不同入口。剪辑方面，这台 Mac 已有 FFmpeg、Whisper、剪映和 capcut-cli，优先补镜头切分和新建可编辑草稿。Photoshop 本地插件、Adobe 云 API 和官方预告的桌面 MCP 是三条独立路线。

## 目前实际接了什么

在运行实例读取 `GET /api/mcp/servers`，七个服务全部显示 connected，合计 59 个工具。该状态证明目录已经登记。下面的公开作品测试另外核对了实际返回内容。

| MCP 服务 | 工具数 | 当前依据与处理 |
| --- | ---: | --- |
| Playwright | 22 | 仓库固定 MCP 0.0.71，上游 0.0.86。网页读页单独固定 CLI 0.1.11，上游 0.1.25；项目锁文件的 playwright-core 1.60.0，上游 1.65.2。建议在同一轮验证浏览器启动、寻找候选、打开原页、正文提取和退出。[MCP](https://registry.npmjs.org/@playwright%2fmcp/latest) · [CLI](https://registry.npmjs.org/@playwright%2fcli/latest) · [Core](https://registry.npmjs.org/playwright-core/latest) |
| 小红书 | 2 | xpzouying/xiaohongshu-mcp 固定 v2.7.3，上游 v2.8.0。Melo 仅暴露搜索笔记和打开详情。新版本增加创作者及单篇笔记统计，适合本人运营数据；升级需更新固定摘要并验证原登录目录和只读工具白名单。[v2.8.0 发布记录](https://github.com/xpzouying/xiaohongshu-mcp/releases/tag/v2.8.0) |
| 抖音 | 3 | yunsur/douyin-mcp 固定 v0.1.0，与该仓库最新正式发布一致。Melo 暴露搜索、详情、评论。保留已有用法；官方搜索是另一种可选来源。[社区版发布](https://github.com/yunsur/douyin-mcp/releases/tag/v0.1.0) |
| 公共媒体 | 2 | Melo 进程内的 search_posts、read_post，随产品更新。已覆盖 TikTok、YouTube、Instagram 等十种平台。TikTok 的已知作品可以读取作者文案；站外索引的召回率与站内搜索不同。[实现](../../src/mcp/publicMediaServer.js) · [平台与检索边界](../public-media-readers-20261104.md) |
| Markdown 转 PDF | 2 | 预设与上游均为 2.2.0，但固定依赖 Puppeteer 23.11.1，其维护者已停止支持这一版本。应替换或升级渲染内核，用中文、分页与代码块验收。[转换器依赖](https://registry.npmjs.org/@99xio%2fmarkdown2pdf-mcp/2.2.0) · [Puppeteer 弃用标记](https://registry.npmjs.org/puppeteer/23.11.1) |
| AntV 图表 / Mermaid | 27 / 1 | 两项预设 0.9.10 / 0.4.1 均与各自最新 npm 发布一致，保留。[AntV](https://registry.npmjs.org/@antv%2fmcp-server-chart/latest) · [Mermaid](https://registry.npmjs.org/mcp-mermaid/latest) |

### 独立 CLI 和接入底座

| 工具 | 本机或仓库固定值 → 上游 | 建议 |
| --- | --- | --- |
| yt-dlp | 2026.03.17 → 2026.11.23 | 视频站变化快，优先升级。旧版今天对单个公开视频仍取得正确 ID。验收应另核对字幕轨、语言、文字和缺字幕时的返回。[发布记录](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.23) |
| FFmpeg / ffprobe | 8.1 → 同线 8.1.4，最新主线 9.1 | 先评估同线补丁，再验不同编解码器后决定是否跨大版。当前工具已在临时目录生成 1 秒 H.264 视频，ffprobe 读到 1.000 秒，成功导出一张 JPEG。[官方发布](https://ffmpeg.org/download.html) |
| whisper.cpp | 本机 Homebrew 1.8.4 → v1.9.6 | whisper-cli 和 Melo 默认的 large-v3-turbo 模型文件均存在。可复用已有转写入口。扩展时保留说话时间段，方便点击字幕定位；本轮未测转写质量。[上游发布](https://github.com/ggml-org/whisper.cpp/releases/tag/v1.9.6) · [Melo 使用位置](../../src/media/extractors/audioExtractor.js) |
| capcut-cli | 全局安装 0.33.1 → 0.39.0 | 已安装在 Mac，七项 Melo MCP 中没有剪辑入口。以新草稿进行升级对照，尤其要验证由剪映保存后重新打开的行为。[npm](https://registry.npmjs.org/capcut-cli/latest) · [作者的版本兼容表](https://github.com/renezander030/capcut-cli/blob/master/docs/version-support.md) |
| MCP 客户端和服务端 SDK | 锁文件均为 2.0.0 → 2.4.0 | 自定义 HTTP 用 Streamable HTTP；stdio 及托管社交服务采用旧版握手。源码只注册原有工具列表变化通知。接新服务前验证传输方式、鉴权刷新、工具增删和取消；升级 SDK 不会自动增加旧 HTTP+SSE 传输。[客户端代码](../../src/mcp/client.js) · [SDK 发布](https://registry.npmjs.org/@modelcontextprotocol%2fclient/latest) · [订阅迁移](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28) |
| Crawl4AI / Scrapling / Camoufox | 项目旁独立环境 0.8.6 / 0.4.7 / 0.4.11 → 0.9.6 / 0.5.2 / 0.5.9 | 分别锁版，用相同页面对照正文、耗时和失败退路。三者有新版本；本轮没有发现这三个包整体被弃用的依据。[Crawl4AI](https://pypi.org/project/Crawl4AI/) · [Scrapling](https://pypi.org/project/scrapling/) · [Camoufox](https://pypi.org/project/camoufox/) |

与媒体无关的旧审计项中，额外复查了 Codex CLI：当前 shell 的 npm 启动器运行 `--version` 仍以 ENOENT 退出；审查脚本优先寻找的 ChatGPT.app 内置 CLI 返回 0.171.0-alpha.13.2。该结果只验证启动器。本次没有执行代码审查、发布或设备操作。Discord 语音、桌宠和自更新分支的历史调查另见[上轮生命周期审计](mcp-cli-lifecycle-20261130.md)。

## 社交平台候选

| 优先级与来源 | 能给 Melo 增加什么 | 实际接入条件 |
| --- | --- | --- |
| 优先申请 · 抖音官方 MCP / OpenAPI | 直接按词搜抖音视频、图文，结果可跳到抖音。适合给聊天提供作者、作品链接和来源卡片。 | 开发者须有移动或网站应用，申请官方能力。普通搜索的终端用户抖音登录可选；应用自身必须鉴权。官方 MCP 示例用旧 SSE 和工具组 ID，Melo 当前只有 Streamable HTTP 客户端。优先用已获批的搜索 OpenAPI 做小适配，或单独增加 SSE 传输。官方对品牌展示、存储缓存、向第三方提供内容有明确限制；先核对回执落盘、聊天同步和外部模型传输，只放行获准字段。[官方 MCP 广场](https://developer.open-douyin.com/docs/resource/zh-CN/dop/ability/mcp-service/mcp-service-desc) · [接入和展示要求](https://developer.open-douyin.com/docs/resource/zh-CN/dop/ability/search-management/item-search) · [视频搜索接口](https://developer.open-douyin.com/docs/resource/zh-CN/dop/develop/openapi/douyin-search-capability/aweme-dy-video-search) |
| 优先升级 · 小红书社区 MCP | 现有搜索、笔记详情、可用评论继续复用；v2.8.0 可给本人另加创作者数据面板。 | 部分公开笔记可访客直读。创作者数据需要相应账号权限，建议单独开关。小红书官方智能体文档也列出笔记检索和趋势 MCP，未找到能直接给任意外部桌面客户端登记的通用检索端点。无需再装一个职责相同的社区 MCP。[社区发布](https://github.com/xpzouying/xiaohongshu-mcp/releases/tag/v2.8.0) · [小红书智能体文档](https://miniapp.xiaohongshu.com/doc/DC897827) |
| 按需付费 · TikTok 的 Apify MCP | 按关键词、话题或账号发现公开视频，可返回原链接、作者、描述及公开指标，比拿到一个链接后才读取多了一步。 | 第三方服务，需要 Apify 账号及 OAuth 或 API token；其 Actor 页面标价从 US$1.70/千条结果起，会随选项调整。作为可选搜索源限制返回条数，只开放指定 Actor。取得元数据、字幕和画面应分别标记。[Apify MCP](https://apify.com/mcp/tiktok-mcp-server) · [Actor 输入和计费](https://apify.com/clockworks/tiktok-scraper/input-schema) |
| 保留免费入口 · TikTok 官方展示 | 已知链接用 Embed Player 展示；Display API 可列用户授权展示的作品。 | 旧 Embed Videos 文档已提示将弃用并推荐新播放器，未宣布 oEmbed 元数据在某日停止服务。Display API 需要产品批准和用户授权；Research API 对符合条件的非营利研究开放；官方 Business MCP 主要面向广告账户。三条路线服务不同需求。[播放器](https://developers.tiktok.com/docs/en/embed-player) · [旧入口公告](https://developers.tiktok.com/docs/en/embed-videos) · [Display API](https://developers.tiktok.com/docs/en/content-display-landing) · [Research API](https://developers.tiktok.com/docs/en/about-research-api) · [广告 MCP](https://ads.tiktok.com/help/article/about-tiktok-for-business-agentic-hub-and-mcp-server?lang=en-GB) |
| 可选 · YouTube 官方 Data API | 在已接的公共读页工具前补按关键词稳定找候选，返回作品 ID；可与现有字幕读取同用。 | 公共搜索需要项目凭据并受配额限制。字幕列表和下载是不同操作，官方字幕下载需要相应权限。检索结果不要计作读过字幕。[搜索](https://developers.google.com/youtube/data/reference/rest/v3/search/list) · [字幕下载](https://developers.google.com/youtube/data/reference/rest/v3/captions/download) |

## 视频与编辑软件候选

| 优先级与工具 | 能交付的结果 | 兼容性、账号和验收 |
| --- | --- | --- |
| 优先 · PySceneDetect 0.7.3 CLI + 已有 FFmpeg / Whisper | 自动找到剪切点，输出镜头起止时间与代表帧；结合已有转写，回答“视频第几秒说了什么、画面在哪里变化”。 | 本机 PATH 未找到 scenedetect，FFmpeg 与 Whisper 已在。Melo 当前已有按时间间隔抽帧的逻辑。新增的是分镜和按时间引用。先用获准使用的本地视频验切点、字幕对齐和导出，不需平台账号。[官方 CLI](https://www.scenedetect.com/cli/) · [现有抽帧](../../src/media/extractors/videoExtractor.js) |
| 优先 · 剪映 capcut-cli | 从素材、字幕和剪辑指令生成一个新的可编辑草稿。 | 本机剪映 11.8.0（498）。上游记录同系列能打开新生成的明文草稿，剪映保存后会加密。建议给 Melo 接“生成新草稿”，验收到剪映打开、轨道/字幕正确、保存、重开和导出。以往在此 Mac 对 11.5 的旧工程只验证了读取，本次未验证 11.8 的已有工程写回。[CLI](https://github.com/renezander030/capcut-cli) · [兼容表](https://github.com/renezander030/capcut-cli/blob/master/docs/version-support.md) |
| 备选 · 国际版 CapCut，drhema/mcp-cut | 从 Mac 上的 MCP 客户端生成时间线、字幕、关键帧与叠层。 | 社区项目用本地 Streamable HTTP；作者测试的是国际版 CapCut macOS 8.5。本机常规应用目录仅定位到中国版剪映。CapCut 自家名为“CapCut MCP Server”的网页介绍的是在线剪辑流程，未查到该页提供可登记的通用桌面 MCP 端点。[项目与实测版本](https://github.com/drhema/mcp-cut) · [CapCut 官网](https://www.capcut.com/features/capcut-mcp-server) |
| 可选云端 · 剪映小助手 | 如果要无人值守批量生成成片，简创 AIGC 提供草稿、素材及云端导出 API。 | 第三方托管；文件上传和导出分别收费。选择本地剪映套餐不会自动取得这项服务的权益。需用户接受上传、费用并提供相应 API 认证。[服务商文档与计费](https://docs.jcaigc.cn/capcut-mate/) |
| 可试点 · Photoshop 桌面，drmedia/photoshop-mcp | 通过 UXP 插件和本地 MCP 操作打开的 PSD，读取图层、修改和导出副本。 | 需要本机安装有使用权的 Photoshop、加载插件并接好真实桥。作者报告验证 Photoshop 27.8；本机常规应用目录未找到 Photoshop。正式验收要在 PSD 副本读层、改字、另存、关闭重开；mock 只证明协议可用。[GitHub 与版本说明](https://github.com/drmedia/photoshop-mcp) |
| 可选云端 · Adobe Photoshop API v2 | 在云端批量处理 PSD、获取图层信息、运行支持的动作。 | 需要 Adobe Developer 项目、相应服务权限及服务端凭据。适合能上传的素材；本地桌面会员与云服务凭据分别核对。新接入选 v2，v1 生命周期已结束。[v2 公告](https://developer.adobe.com/firefly-services/docs/photoshop/getting-started/v2-ga/) · [认证](https://developer.adobe.com/firefly-services/docs/photoshop/getting-started/) |
| 跟踪 · Adobe 官方本地 MCP | Adobe 明确覆盖 Photoshop、Illustrator、Premiere 和 After Effects，可在本机编辑原生工程。 | Adobe 2026-11-10 公告给出的计划是 **2027 年初私测**。Adobe for Creativity 已在其支持的宿主中提供部分能力，不能由此推定 Melo 已能取得用户本机打开的 PSD。[官方本地 MCP 时间表](https://news.adobe.com/news/2026/11/adobe-transforms-creative-cloud-tools) · [Adobe for Creativity](https://developer.adobe.com/adobe-for-creativity/) |
| 备选专业剪辑 · DaVinci Resolve MCP / Final Cut Pro FCPXML | Resolve 社区 MCP 可管理素材与时间线；Final Cut 可用官方 FCPXML 交换可编辑工程。 | Resolve Studio 可用外部脚本；该社区项目给免费版提供不同的应用内桥，须分别验收。Final Cut 走文件导入导出，便于先看结果再交给编辑师。本机常规应用目录未找到这两款软件。[Resolve MCP](https://github.com/samuelgursky/davinci-resolve-mcp) · [Apple FCPXML](https://support.apple.com/zh-cn/guide/final-cut-pro/verdbd66ae/mac) |

## 本次样本与边界

- 小红书、抖音各取上轮相同公开作品，通过现有 `readPublicPost` 访客路径检查作品 ID。本次小红书返回 546 字笔记正文（extracted），抖音返回 288 字作者文案（partial）。仅验证这两个链接；未使用账号、检索评论或验证全站搜索召回率。[小红书样本](https://www.xiaohongshu.com/explore/69f8b5500000000035029791) · [抖音样本](https://jingxuan.douyin.com/m/video/7568302360376790323) · [读页实现](../../src/mcp/publicPost.js)
- TikTok 同一个作品做了两次独立读取。官方 oEmbed 返回 HTTP 200，HTML 只有播放器 iframe，标题为空，没有作者段落；仓库正式的 MCP `read_post` 通过访客路径取得一条来源、112 字作者文案（partial）。下载、字幕、画面和账号均未参与。本例说明替换播放器和获取可核验正文要分开验收。[公开作品](https://www.tiktok.com/@patroxofficial/video/6742501081818877190) · [Melo 的响应处理](../../src/services/search/publicMediaReader.js)
- YouTube 使用本机 yt-dlp 忽略配置、禁用缓存和下载，读取[公开样本](https://www.youtube.com/watch?v=6o3m9Bw67Os)返回预期作品 ID。FFmpeg 测试只使用临时目录生成的测试片。未对真实用户素材做剪辑，也未连接付费服务。
- 后续交付顺序建议为：先维护现有读页和媒体工具并保存同一批公开样本的前后结果；同时申请抖音官方能力；再做本地“切镜头 → 字幕 → 剪映新草稿”；最后按账户和预算开启 TikTok 深搜、Photoshop 或专业剪辑器。公开读页、私有账号分析、云端付费、修改素材和对外发布分别授权。
- 复核命令可用 `curl -s http://127.0.0.1:43127/api/mcp/servers`（该 Mac 的实例端口）、`yt-dlp --version`、`ffmpeg -version`、`capcut --version` 和 `npm view @playwright/mcp version`。版本依据均为核对日的 npm/PyPI 元数据或上游正式发布。生产调用从[预设](../../src/mcp/presets.js)、[社交白名单](../../src/mcp/socialPresets.js)及[托管与校验](../../src/mcp/socialHost.js)进入。候选编辑器依据各自发布方文档，Melo 上安装、写回工程和实机导出均不在本次验证范围。

## 12 月 5 日更新结果

上面的版本表记录升级前的取样。更新后的高级设置仍使用原有 MCP ID 和 Agent 白名单。

| 已更新的入口 | 新版本 | 实际验证 |
| --- | --- | --- |
| Playwright MCP / 读页 CLI / 驱动 | 0.0.86 / 0.1.25 / 1.65.2 | MCP 握手返回 25 项工具，打开本机测试页后从浏览器快照读回指定标题。CLI 的打开、关闭和重开走独立回归。 |
| 小红书 MCP | v2.8.0 | 核对 macOS ARM、Linux x64 和 Windows x64 三份上游摘要，Mac 在空目录实际下载、校验和握手，确认两项白名单读工具。Melo 管理器实际只注册两项。访客公开笔记仍读回 546 字，账号内搜索与评论未登录验收。[发行文件](https://github.com/xpzouying/xiaohongshu-mcp/releases/tag/v2.8.0) |
| Markdown 转 PDF | markdown2pdf-mcp 2.3.0、Puppeteer 26.0.0 | 同一作者的新包支持直接导入。旧命名空间的 2.2.0 能生成文件，但依赖的 Puppeteer 23 和 Chrome 131 已退出新版执行链。保留原服务名、文本和文件两个工具名、单次审批、输出目录与格式参数。新版渲染中文、代码块和分页可读，未开放新包的批量写入。图片沿用新版的自包含资源规则；远程图片默认不加载。系统 Chrome 可用时优先使用，也支持 Puppeteer 的配套浏览器。[上游仓库](https://github.com/2b3pro/markdown2pdf-mcp) · [npm 发布](https://www.npmjs.com/package/markdown2pdf-mcp) |
| MCP SDK | 客户端、服务端 2.4.0 | 旧协议测试覆盖分页、调用取消和工具移除；现代 HTTP 通过官方订阅获得工具变化，再由 Melo 刷新目录并应用权限。 |
| yt-dlp / FFmpeg、ffprobe / whisper.cpp | 2026.11.23 / 9.1 / 1.9.6 | YouTube 样本返回匹配的视频 ID 和字幕轨信息。合成 H.264 视频经 ffprobe 读到 1 秒，成功抽取 JPEG。复用原有 large-v3-turbo 模型，英文测试音频转写一致。 |
| 剪映 CLI / Codex CLI | 0.39.0 / 0.174.0 | CapCut CLI 在临时草稿库建工程、加入视频，重新读取并通过 lint。Codex CLI 的旧启动器曾报 ENOENT，新启动器能报告版本。本次未用真实剪映草稿或发起模型请求。 |
| Crawl4AI / Scrapling / Camoufox | 0.9.6 / 0.5.2 / 0.5.9 | 三个独立环境及所需浏览器均已更新，Melo 分别读回同一本地页面的标记。Scrapling 已移除旧子命令，仓库切换到新版命令。该 Mac 的 pipx 入口另保留一条旧名称兼容映射，已用升级前的宿主调用验证；下次 pipx 重装会重新生成入口。 |

抖音 0.1.0、AntV 0.9.10 与 Mermaid 0.4.1 沿用。抖音访客页面返回 288 字作者文案，TikTok 经 Melo 公共读页工具返回 112 字作者文案。真实账号、付费服务与设备安装均不在这批验收内。安装前的 Python 环境保存在本工作副本的 `.tmp/mcp-refresh/backups/`。

入口从高级设置的预设，经 MCP 管理器到 stdio 或托管 HTTP。PDF 的作用域在独立子进程内，使用私有渲染目录，用户显式配置的输出目录继续生效。网页读取另经过独立 Playwright CLI 和外部读取器。实测日志、临时草稿和 PDF 样本在本工作副本的 `.tmp/mcp-refresh/`。

最终影响范围回归选中 377 个 JS 文件，3583 项通过，0 失败、0 跳过，耗时 131.9 秒。回执为 `.tmp/test-runs/run-fQxwu9/summary.json`。隔离 MCP 管理器实际注册小红书和 PDF 各两项工具。

合并最新语音主线后的基准集成（`123e5858`）覆盖全部 635 个 JS 文件，5307 项通过，零失败、取消或跳过。42 组 Swift、Android JVM、Lint、Debug 与 Release、共享渲染和桌面设置浏览器验收均通过。回执 `run-EAwmbu`。
