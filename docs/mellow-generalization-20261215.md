# Melo 按示例分流排查

## 目标与改动前边界

起点为本地 master 的 bf54a0f3。保留 UI 线程交接。按总览、实际 diff、architecture/modules.json 和 npm run scope 核对。首次扫描覆盖产品仓库 2597 个文件，按运行源码、测试、构建产物、文案、开发工具和文档等分类。定位实体字面量、固定答案、示例提示、与测试重复的字符串及中文和英文模式，回查消费位置。命中数只能用于排查。临时证据在 .tmp/mellow-generalize-20261215 的 before-*、scope.log 及各端子目录。

- 桌面聊天从 controller、/api/chat/send/stream、sendChatMessage 到 prepareNode 和 buildSharedSearchPlan，核对 shared/agent/search.js 的 planRequest、publicLookupRequest 与 src/openai.js 的原生搜索分支。让通用请求、前文约束、否定、仅限本地和工具能力共同决定路径，保持自定义触发器与权限边界。天气等结构化服务只接受明确入参。普通搜索保留原查询。
- 工具目录、系统提示、子任务、记忆、检索和可视化只传入参数约束和有来源的事实。逐项核实用户配置、产品身份、协议常量、兼容别名、仅展示文案和测试夹具，避免误删。保留 turnAccess、实际执行和证据要求。
- 共享语言、图像、文件验收和播放按上下文与结构识别。检查 iOS LiveVoiceWire、Android ChatPhoneUse 与共享内核的一致性，追踪生成包到消费端。保持各平台原权限规则，不变更账号、设备数据或正式安装。
- 先增加反例和替换实体用例，再验证原有正例、取消、禁止联网、无上下文、真实调用入口与多端构建。重建受影响产物和模块地图，复扫、按变更选组并运行仓库集成。保留既有验证强度，区分本地模拟、构建与实机验收。

## 已复现的问题与解决路径

1. 具体问法影响联网、工具选择和完成判定。shared/agent/retrieval/publicLookupIntent.js 与 searchRouter.js 曾分别按机票问答片段、日期加主题的固定分值判断。两端复用公开请求及追问判断，先检查本轮与前一任务的权限、上下文、引用、应用和话题切换。search.js 去掉特定游戏与测试页。media/playback.js 区分标题和复合指令，仍需实际匹配的原生播放证据。evidence.js 按路径、标识和工具证据处理文件，不靠固定文件名。imageLanguage.js 和 locale.js 从操作与语法识别意图，不按题材定生图和语言。
2. src/tools/builtins/webSearchTool.js 曾从整句删词猜地点，英文子串也会触发外部天气服务。现在仅旧版工具显式传入 weatherLocation 才查询 wttr.in，报告使用服务返回的日期。普通查询保留原文，元数据按词界识别。配置搜索的 sharedSearchAdapter 仍只传查询与数量。自动扩词由本地可选设置 webSearchSynonyms 提供，每组为一个字符串数组。无配置时不改词。展开只替换单独的未引用词，最多三个备选。协议、真实平台别名与安全规则保留。
3. src/tools/systemPrompt.js 原先在关闭示例时仍会注入第一例，现由真实 schema 生成提示，只有显式文档模式使用样例。移除 skillDrafting、sessionMemory、图表说明和共享提示里的预设答案。提取的记忆还须指向本轮可见用户消息。图表旧构造器仅证实导出与测试。未改个人配置和无运行读取的独立人设文本。
4. 移动端 ChatPhoneUse 的具体服务与行业提示、iOS LiveVoiceWire 的固定知识问法和 WebSources 的固定城市探测已处理。补核 ConversationHistory 和 WebSources 两条模型提示，按日期依赖与检索证据表述。语音天气的歧义时间另见跨端复查。设备功能、权限、真实服务端点和身份保留。

临时证据目录 .tmp/mellow-generalize-20261215。root-red.log 有五组反例失败，aliases-red.log 为别名改写。root-green2.log 含 181 项通过，保留注册表要求的文档参数占位。host/targeted-summary.tsv 含桌面 22 文件 320 项，受沙盒限制的回环监听在隔离环境复测通过。shared/results.md 含共享 359 项。phone/plan.md 含 Android 12 项与首次 Swift 两组。以上局部测试有重叠，不累加或视为最终集成。

首次 iOS 场景重建在 esbuild 缺失 locale.js 新依赖时停止。核对 src/server.js 后确认桌面静态白名单也未包含该路径。按 scope-quote.log 计划把原 instructionText 的引文掩码分离为 shared/agent/quotedText.js，语言、图像和意图共享。只增加这个纯函数模块的本地只读静态入口和 iOS 打包清单，不暴露整个检索目录。此轮场景打包未进测试，证据 scene-failure/scene.log。

## 跨端复查

- 复测播放标题、限定词、时间词交叠、普通天气查询原文透传和自定义权重。adjacent-red.log 失败后，adjacent-green2.log 185 项、quoted-green.log 262 项通过。场景改用 shared/agent/quotedText.js，纯函数同时供桌面白名单、移动场景、语言、图像和检索使用。重建场景与本机无签名模拟器编译通过。
- LiveVoiceWeather 只接受明确、单一时间与地点槽位，冲突、多地和否定回常规判断，不根据地名子串选日期。phone/weather-red.log 和 weather-final.log 是专项证据。Swift 与 Android 早期结果对应当时的共享包。
- scripts/audit-inventory.mjs 对旧版清单检查时 H17 报告了本轮公共检索判断仍有单独确认表。进一步复现询问条件后否定也会续搜，见 confirm-red.log。改为从共享协议读取 contextualReply、shortAck 和 greeting，确认前拦截拒绝、闲聊、单独的长标识串。首轮 run-Ren3xk 及包校验仅用于排错，最终将按新摘要重新测试。

run-Ren3xk 在 Swift DeviceToolsTests 第 55 行停止。查到 DeviceToolLoop.requiresWebSearch 只被该测试调用，另行删词会误丢混合任务，且旧测试在日历未授权时要求把同一私人日程当作公共检索。按 scope-local.log 移除该测试专用判断，迁到真实 ChatGPTRequest 和 AgentLoop 的上下文路径，验证全授权与未授权的日程都不强制联网，混合任务的公共部分仍须有证据，显式禁网优先。保留原始输入并单独核验可用工具和检索需要。

## 最终范围和复核方法

产品仓库根目录为 /Users/mortred/Desktop/melo/Melo Desktop Project。按 git ls-files -co --exclude-standard 归类，复扫 2601 个文件。1168 个产品候选含源码和部分子目录说明，881 个测试与夹具，15 个构建产物，2 个本地化资源，64 个开发脚本，343 个文档和元数据，128 个其他文件。未对二进制内容做语义扫描。复核模型实际收到的内容及执行入口，保留 UI 文案、模拟器专用预览、独立人设用户内容、工程测试、身份与服务协议。排查工具与脱敏清单在本轮临时目录 scan.py、after-summary.txt、after-product-*，模块地图 710 个模块、2403 条依赖边、195 条路由，无未归属路由。

- 在 .tmp/mellow-generalize-20261215 下，confirm-green.log 为 77 项通过，device-gate.log 的 DeviceToolsTests 和 WebSearchTests 均从头编译通过。AgentLoop 使用与 PhoneTurnAccess 同源的用户历史，设备策略控制可用工具，公共信息需要由共享判断给出。用户仅要求私人日程时不强制联网，原生搜索是否可用仍受独立授权控制。
- node .tmp/mellow-generalize-20261215/sweep.mjs 用不同地点、行业、话题、确认与取消进行 1488 次断言，核对 47 项场景哈希及桌面语言模块依赖，另查 41 个非测试源码或产物中的 18 个旧字面量，见 sweep.log。它不证明所有自然语言均可正确判断。
- scripts/ci-audit-inventory.mjs 的 checkAudit 在两份仓库基线比较中均通过，926 个文件，H1–H20 无新增，H5 减少 5，H14 减少 1，H17 减少 2 至 0。仍有既存服务地址等分类记录。见 inventory-h17.log、inventory.log。未改审计基线。
- npm run build:agent-core、npm run check:agent-core、npm run build:ios-scene、npm run generate:module-map 与桌面语言检查通过。Xcode 无签名 arm64 模拟器构建成功，包内共享核和场景逐字节核对通过，见 core.log、verified/scene.log、ios-build.log 和 confirmed-bundle.log。
- 最终选组按 final/paths.txt 中的 71 个文件先做 npm run test:plan -- --files 与同清单的 npm test -- --files，集成以 npm test -- --base bf54a0f3e8a0a33dc6b0b66f46f8f592b9e1f7ab 为准。文件摘要在 final/tested.sha256，发版与设备验收独立。

run-TQUMBZ 在跨端 154 条契约的应用续问重试场景停下。并行复跑 1709 项 JS，9 项失败，2 项是重试指令和原指代拼在一起破坏上下文，另外 7 项是严格协议的模拟搜索未提供新的可空字段。按 scope-strict.log 统一续问与计划的历史截取，纯重试不充当新条件，带限制的重试完整保留。模拟调用补全可空参数，实际工具与证据断言保持严格。

按 scope-mixed.log 扩充反向检查。排除拒绝和疑似私人字段的搜索续问。只屏蔽应用搜索禁令本身，解释、翻译、过去时描述不能成为手机指令。日历读取不能吞掉同一请求中排在前面的公开检索任务。

## 最终候选

scope-strict.log、scope-mixed.log 后加入共享 retrieval/continuation.js，分别保存用户原文和路由所需的具体任务。重试时基于原问题之前的对话查指代。web_search 严格模拟用 weatherLocation 的空值表示未选择该服务。未放宽执行校验。mixed-green2.log 252 项通过，broad-after.log 1713 项全部通过，包含之前失败的 9 项。与其他测试范围重叠。使用隔离 MELO_HOME 运行 node scripts/run-test-pool.js shared/agent/*.test.js shared/agent/retrieval/*.test.js src/retrieval/*.test.js src/services/chat/*.test.js src/services/chat/execution/*.test.js src/tools/*.test.js src/services/search/*.test.js。

run-TBwViK 的 Swift 43 组和 Android 阶段通过，浏览器图片预览和两项历史原图验收在页面启动时超时。两处本机测试服务器遗漏 locale 的新依赖。按 scope-browser.log 合并测试专用静态模块处理，核对实际模块链，不修改图片实现、权限、超时或断言。该轮结果只用于定位，新增文件按清单重新选组。

## 本轮验证结果

- 最终集成 run-tDRsJJ 使用当前工作树，656 个 JS 测试文件全选，5860 项通过，零失败、零取消、零跳过，无隔离复测。43 组 Swift 通过，编译使用仓库缓存。Android JVM、Lint、Debug 和 Release 以及设置浏览器验收通过。三个图片验收用例本轮首次运行即通过。见 .tmp/test-runs/run-tDRsJJ/summary.json 以及本轮目录 verified/integration-summary.json，设备模拟器只做无签名编译及包校验。
- 旧 68 文件清单的附加哈希检查只报告 architecture/modules.json 有差异。新增测试服务后在 23:29:51 重新生成，早于集成生成器预检 23:30:00。两次快照间其余非文档内容一致。当前 final/tested.sha256 纳入 68 个非文档文件，全部通过 final/after-integration.log 核对。交接和进度只取本线程段落。

- 最终 71 文件选组 run-CYF43g 选中 588/656 个 JS 文件，5491 项通过，零失败、零跳过、零取消、无隔离复测。43 组 Swift 复用编译缓存后运行通过。Android JVM、Lint、Debug、Release 和设置浏览器通过，三个图片用例首次通过。见 .tmp/test-runs/run-CYF43g/summary.json、final/quick-summary.json 与 final/after-quick.log。两档测试结果有重叠。
- 边界为单一产品仓库和离线夹具、回环模拟服务、浏览器、本机编译。未调用真实付费模型、实时天气、实机或远程同步，未运行发布前 test:full、git pp、推送与覆盖安装。本轮规则不能穷尽自然语言表达。无标签、无路径或执行证据的普通词仍需语义判断。保留协议、权限、语言语法和产品默认设置。
