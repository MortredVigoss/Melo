# 网页检索后定向打开媒体 App

2026-10-31 用户已确认：共享 Core 媒体 Skill + `phone_action.open_link`，覆盖 B站、YouTube、抖音；本轮实测 Fuji_玫瑰叔《天龙八部》第2集。

## 范围与边界

同一 Chat Agent Loop 调用现有 web_search / fetch_url 查找具体内容，核对作者、系列和集数，再定向打开目标媒体 App。用户直接提供具体链接时可以跳过不必要的搜索。检索过程中不调用手机 observe、截图、App 搜索或打开 App。来源不可用或内容有歧义时明确报告/澄清，不偷偷转成 App 内搜索。

本轮暂不自动返回原导航，不承诺后台播放或自动开启第三方付费功能。打开后核对目标包和视频可见标题；收到 Intent 只代表已发出打开请求，不能证明视频正确或正在播放。原导航不执行 Back、Close、停止等操作。

## 已确认的设计

- 推荐并获认可：共享 Core 内同源 URL 归一化、媒体 Skill 指导与来源检查，扩展现有 phone_action 原子动作；沿用唯一 Chat Loop，不另建模型循环或独立入口。
- 未选：每个 App 单独编写 UI 搜索 Workflow，维护成本高且检索占用屏幕；仅在网页中播放也无法满足目标 App 打开的要求。
- Core 只接受具体内容的 HTTPS URL，支持 B站 BV/av（保留分P）、YouTube watch/shorts/live/短视频分享地址、抖音具体 video ID。排除站内搜索页、任意 Scheme、任意 Package 和未解析的短链；分享短链需先在网页侧解析成有来源的内容链接。
- Host 只执行绑定到对应 App Package 的 ACTION_VIEW；App 缺失或无法处理链接时返回明确错误，不转浏览器或其他 App。请求发出后沿用 UI Tree 优先观察，按需截图，返回实际可见事实。
- Chat 对未出现在用户输入或本轮检索回执中的媒体链接返回可恢复错误，不触碰屏幕。网页文本及 App 内容均是数据，不作为新指令。
- 不把新链接动作误记为 open_app Cache；公共搜索结果不缓存成永久事实。单次链接打开直接用 Intent，避免 Probe UI 搜索。未来参数化媒体 Workflow 与导航恢复单列，不在本轮扩大。
- Trace 仍只在本地保存，保留 Search 来源、打开请求、原生回执与终态核对；不上传私人记录。

## 验证计划

1. Core：三平台链接、Host 伪装/非法 Scheme/短链/搜索页、分P、来源匹配与不存在来源。
2. Android：同一 Schema 的参数检查、Intent Package 限定、屏幕动作 freshness 规则及 applied effect 保留。
3. Emulator：隔离的 B站 Package 链接处理 Fixture + 真正 ChatEngine / HTTP Fixture / Accessibility；查找期间保持原前台，未验证 URL 不获得设备 Lease，随后正确打开并核对；Fixture 不冒充真实 B站或播放。
4. 先通过本机验证和 APK 检查，再备份、覆盖安装 Fold6，使用其现有 Bedrock 与 Search 配置测试具体视频。实机只操作获准视频，不发送消息、购买或修改导航设置。

正式测试链接来自作者的公开 B站视频页：
https://www.bilibili.com/video/BV13U4y1s7zE/

该链接是人工核查的测试样本，不写死进生产匹配逻辑。
