# Android 网页检索后打开媒体 App：实施回执（2026-10-31）

用户已确认[设计](specs/2026-10-31-web-media-handoff-design.md)，本轮覆盖 B站 / YouTube / 抖音的具体视频链接，暂不自动返回导航或承诺后台播放。

## 实现边界

- 共享 Core 的 web-media-handoff Skill 指导现有单 Chat Loop 先检索作者/系列/集数，再调用 phone_action.open_link。直接提供视频链接可跳过不必要的检索。不增加模型子循环、独立入口或 App 内搜索脚本。
- 同源纯 JS 校验具体 HTTPS 视频、归一化 URL、绑定对应 Package。B站分P被保留；搜索页、任意 Scheme、域名伪装、重复身份参数、未解析短链均拒绝。
- Chat 只允许用户输入或本轮检索来源中的具体视频链接进入 Native Device Session；失败反馈按同一个 Tool Call ID 回填原 Loop，没有设备 Lease 或截图。
- 真实模型测试额外发现共享 Request Policy 把“不要在 App 内搜索”误识别为全面禁止搜索，实际请求缺少 web_search。现区分 App UI 搜索禁令与全局禁网/禁搜；完整禁令继续生效。带此明确限制的媒体任务，在链接交接前拒绝任何设备/Workflow 操作，之后也不允许转去 App 内搜索或自动返回导航。链接请求已发出但观察失败时保留只读恢复路径。
- Android Host 再调用同一 Core 解析，使用绑定 Package 的 ACTION_VIEW；失败不转浏览器。首次打开返回实际 UI Tree / 按需图像，同会话重复相同链接且仍在目标 App 时不重新发 Intent。
- 打开请求不等于播放成功；终态仍需可见视频事实验证。打开后观察失败保留已分发效果，成功 open_link 纳入共享 Loop 的设备错误恢复计数。
- 新媒体动作明确不编译成普通 open_app Cache，也会断开此前不相关的 Recorder Segment，避免把特定内容缓存成“打开 App”。公共检索结果不固化为永久事实。
- Core 与打包的 iOS 资源同源更新；Native Intent 效果本轮只实现 Android，不声称其他端具备 Android 操作能力。

## 本机验证

- 修补后 Core248/248、JVM206/206 与 APK 构建通过。最终 Native 媒体3、原Chat8/Search9/Research8全部通过（28项），另有真实 Bedrock 1项通过；合计29项。初版 Fixture 通过曾遗漏下述真实模型问题，不能单靠 Fixture 宣称策略正确。
- 新增 Native MediaHandoffFlowTest 3/3 通过：未核对来源不操作设备；网页查询期间原导航前台；检索回执后只经一个 Loop 打开受限目标；重复打开不再分发；原导航 active=true、unexpected=0。
- Native 使用单独安装在自有 Emulator 的 tv.danmaku.bili 链接接收 Fixture。Fixture 无网络、搜索和播放功能，不能充当真实 B站/视频播放验收。构建源位于 android/test-fixtures/media-link，构建 APK 仅在本地 .tmp。Connected Runner 已补自动构建/安装/清理：先通过只准单一 Emulator 的现有 Guard，随后才安装同名 Fixture；不允许指向真实手机。构建/安装/失败清理已在自有 Emulator 实际验证；Fake 包从未安装到 Fold6。完整 Connected Report 不以此替代，下述限制保留。
- 首次真实 Bedrock Streaming 试验失败：114.246秒、HTTP Search Backend请求0，误走Chrome屏幕搜索后预算耗尽；本地Trace中的实际Schema确认缺少web_search，而非凭证/Model缺失。保留失败日志及Trace；修复共享 scoped denial，并加入实际Planning Catalog、全局禁令保留、禁止屏幕回退及故障后只读恢复覆盖，没有删/弱化原断言。
- 真实 Bedrock Opus5.5 Streaming 在自有 Emulator 中复测通过：21.586秒、Search Backend请求1次，原生动作仅 open_link、finish，结论 completed。这里 Search Backend 与媒体播放器仍为隔离 Fixture，模型和 Android Intent/单 Loop 是真实路径，不等于真实网站或播放验收。原有 Chat / Search / Research Native 回归已过。首轮同范围快速档 run-fIdyRO：语法/文档/地图/Renderer/Android JVM+Lint+Debug+Release通过，JS4643通过/3失败/15跳过（4661项）。两项缺私有桌宠素材，另有 mobile-sync/http.test.js 的 SQLite 启动 ERR_SQLITE_ERROR；真实失败未自动隔离重试，不能称 GREEN。基准45d6b60的隔离副本补齐同一 Native 构建依赖后单项 HTTP 测试通过，尚不能判定并发失败根因或已修。后续因最终物理验收记录器与 CI Fixture 注册变化再次跑完整本任务范围，保留首轮失败证据。首次 AndroidTest 构建发现新 Fixture JSON 构造括号错误，修正后重新完整编译通过；未删或弱化测试，失败日志保留。
- APK 版本为 0.10.9（33），已覆盖安装 Fold6；安装包签名与原包一致，手机 base.apk 与导出 APK SHA256 均为 `7bac455495a8b11760598240374eec11dab66c0611b3c4ecbaec6885ce68ff95`。

## Fold6 实机与隐私

- 三个真实 App 均已安装，本次真实内容验收仅运行 B站；YouTube / 抖音通过同源链接解析/来源拒绝测试，未宣称已实机播放。
- 经用户解锁，用现有 Bedrock Opus5.5 Streaming + Brave HTTP Search，通过 MeloApplication/ChatEngine 创建新的真实会话并执行；没有 ADB 直接打开目标视频代替模型任务。任务 49.918秒完成，设备 achieved。两次 Search 分别1.366/0.913秒，中间网页 fetch_url 0.779秒返回HTTP412，模型继续补查来源，随后 open_link 3.216秒、finish 0.523秒；没有 App 内搜索/枚举 App/截图找内容/关闭或更改导航。具体视频标识只在测试中使用，生产逻辑不硬编码。
- 独立读取真实 B站 UI Tree（126节点），作者 Fuji_玫瑰叔、播放器下的主标题“段誉被木婉清抽打，竟还对她不离不弃？【玫瑰叔品金庸-天龙2】”、合集“玫瑰叔讲天龙八部”均匹配。合集位置4/68不等于正篇集数；最终回答明确依据标题/来源编号，并披露 HTTP412 和未确认后台播放。
- Physical Smoke 首两次在模型前因服务断开停止；Instrumentation 会重启目标进程，Samsung 将同进程 Accessibility 标记为 crashed。测试现允许等候已有授权的 UI 重新绑定；恢复后真实任务一次完成。最终链接断言最初误读隐私化 SharedScene（只保留action，无url），已改从匹配 runId 的本地 tool.dispatch.started Artifact 核对，未削弱为只检查 Search Hit。使用同一已完成 Run 的本地证据模式验收1/1通过，不额外重跑模型或设备操作；先前失败日志保留。
- 原39段对话/129消息逐ID保留；测试后40段/131消息，新增仅本次测试会话。全部原Connection、默认Bedrock、Search配置及凭证密文Hash均不变；没有清数据。测试组件已卸载，原亮屏设置已恢复，Accessibility UI 重新启用后实测Bound=true，Melo MainActivity warm启动ok。
- 此台 Fold6 当前系统实际为 Android17/API37、OneUI90000；Emulator为Android16/API36。不能把本轮物理结果称为 OneUI8.5 实机验收。真实手机当时没有正在执行的 Maps 路线，因此不声称已验收行车中的导航/音频焦点；不中断导航由原生导航 Fixture active=true/unexpected=0覆盖。按确认范围不实现自动返回或后台播放保证。
- 公开样本：[作者视频页](https://www.bilibili.com/video/BV13U4y1s7zE/)。原始备份、匹配Trace、截图与UI XML仅存本地忽略目录 work/media-handoff-phone-20261031，测试会话及Trace也保留在手机供用户核对。


私人 DB / 凭证 / Trace / 截图只留在本机 work/，不提交、不发送到额外服务；真实任务中只有模型实际需要的工具结果按用户授权进入现有模型调用。原始 Trace 不作为请求重放上传。未推送、未创建 PR 或公开 Release。

## 最终检查补充

首轮 JS 红后独立完成计划中余下的设置浏览器验收（errors=[]），Swift 阶段在 Linux 明确 skipped。不是通过这些检查覆盖或消除 JS 失败；未运行 macOS / JavaScriptCore 实机或完整发布 gate。最终同范围 run-TplhZF：Android全部通过，JS4644通过/2私有素材失败/15跳过，合计4661；无隔离自动重试。首轮 SQLite 启动失败在后续因真实代码/测试接入变化而执行的两轮中未复现，未修、未销账。完整Gate仍非GREEN。


## Connected Runner 接入限制

新增媒体 Fixture 已接入 npm run test:android:connected，先使用既有的单一 Emulator Guard 选定目标，再按当前 SDK 构建、安装，Finally 清理包。已有 Android Target Guard 的拒绝手机/多设备测试通过，同范围脚本回归已执行。新增产品 APK 完全不包含 Fake B站应用。

本机 Connected 入口试验未称 GREEN：最初用带点的环境变量筛选 class 未传入 Gradle，跑宽后只停止本任务 Gradle Client 与自有 Emulator 上的测试进程（exit143），确认 Finally 清理；改用 Gradle project system property 后三个确定性媒体方法实际通过，未开启真实模型的 opt-in 方法以 AssumptionViolatedException 退出。AGP XML 把该预期 opt-out 记作 failure，而进程仍 BUILD SUCCESSFUL，且过滤运行未向现有 Task Collector 交付其要求的完整报告，Node Runner因此返回1，未伪造/跳过 Collector。进一步混合 class/method 过滤也未得到完整 Report。原始日志与 XML 保留，本轮不声称完整 Connected CI 已验收；原直接 Instrumentation 的媒体3+Chat/Search/Research25+真实Bedrock1结果分别有效。后续默认完整 Native Suite、Task Report 与AGP筛选/Assumption表现需要独立核对，不用这次安装冒充全CI通过。
