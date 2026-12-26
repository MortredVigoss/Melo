## 2026-12-26 — 主线 CI 和本机既有失败

基于 c35aa15f，整合 PR #105 和其它失败项，保留全部断言和原有权限边界。全部 758 文件纳入本地集成，JS 5,890 项通过，另 1 项仅适用于 Linux，44 组 Swift、Android 和浏览器通过。两个 Android 模拟器失败项均已实际复验。见[过程与证据](docs/ci-repair-20261226.md)。

追加 `95fb317c` 的 Android 问答布局与网关失败用例，保留原有位置、请求数、设备任务与错误脱敏核对。影响检查 `run-ko3lME` 通过，GitHub 最终结果待确认。

## 2026-12-26 — iPhone 聊天浮层与听写

基于 3c66c1e0。发送等到听写定稿，草稿、目标或附件变化时不自动发。模拟器确认滚动穿透、末行可见及听写两种操作，首轮执行详情测试修正弹窗关闭步骤后通过。详见[验证记录](docs/phone-float-dictation-20261226.md)。没有覆盖安装。

## 2026-12-26 — 主线 CI 的四处失败 · claude/ci-green-20261226

用户要求把 master 的 CI 修绿，写清每处是产品问题还是测试问题。在 #100 合入后的 `c44f2b9b` 上核对过，四处仍然红。
①选测回退全量（检测规则的问题，#98 起）：`src/mcp/login/serverSignIn.js` 有个私有方法叫 `#require`，`scripts/test-impact.js:moduleReferences` 把 `this.#require(…)` 当成加载模块，认不出加载什么，就让每次改动都跑全部测试。现在带 `#` 的不算，`require(变量)`、`module.require(变量)`、`import(变量)` 照旧算。
②iPhone 编译失败（产品代码，#99 起）：CI 是 Xcode 26.6 / Swift 6.3.3，本机是 27.2 / 6.4.2。`ChatGPTAccount.swift:round` 在声明常量 `stream` 的同一句里，闭包又调用了同名方法，旧编译器认成那个常量。改成 `self.stream(…)`，行为不变。iPhone UI flow 的失败是同一个编译错误。
③`commandInputs.test.js`（测试问题，12-25 加入起在 Mac 上一直红）：Mac 的文件夹不分大小写，`Makefile` 也能用 `makefile` 打开，产品把两个名字都列为命令的输入。多列一个更严，产品没改。测试改为按所在文件夹算出应有的名字，并新增一句核对完整清单。
④Android `fixtureChatCancellationRetryAndActivityRecreation`（测试问题，#95 起，与 #99 的自动重发无关）：普通回答不再多发一次“交付核对”请求是 #95 有意改的，这条测试漏改。去掉没人来取的第三条假回复，请求数 3 改为 2，并新增核对重试后显示的回答。
验证：三个 JS 测试文件在 Mac 和 Linux 容器里都通过（34 项），③另在区分大小写的磁盘上通过；快查 9 项通过。②用本机的 Swift 5.10 复现出与 CI 相同位置的两个错误，改后 0 个；Swift 6.4.2 编译并通过 `CodexOAuthTests`。④在本机无窗口模拟器上通过，CI 同一组核心流程 15 条也全部通过。
未验：Xcode 26.6 的真实编译和它之后的 Swift 测试、iPhone UI flow、Linux 三个分片全量，都要等 CI。改了选测脚本，CI 会跑全部测试。
发现未改：Android 每晚全量里的 `NotificationFlowTest` 从 12-25 加入起就红，本机也稳定失败。第 35 行用的 `waitUntil` 不推进 Compose 的时钟，页面不会更新；试着换成 `compose.waitUntil` 就通过，是测试写法的问题。

## 2026-12-26 — 需要用户决定时给选项，回答后给下一句 · claude/choice-buttons-20261226

用户选定：提问用“存好再停”，出方案时一定给可点的选项，点了直接执行，也能加条件；下一句用“末尾隐藏一行”；点了直接发出，下一句默认开、可以关，定时任务停下等用户并提醒一次，三端一起做。看过第一版截图后又定：按钮紧跟正文，不显示 1、2、3，下一句自动露出来。
以前：任务做到一半需要用户决定时，Agent 只能用文字问，或者自己猜着做；用户要打字回答，下一轮也不知道前面做过哪些步骤。
现在：①提问：用户要方案、做不下去、或一个决定只有用户能做时，Agent 用 `ask_user` 给 2 到 6 个答案，其余任务先做完。先存好做过的步骤再结束这一轮，点一下直接按它做，点 ＋ 把它的文字放进输入框加条件，重开应用也行，成功过的写操作不再做一次。“先别动手”在选定方案后结束。②下一句：普通回答做完后给一到三句，高风险、没查实、没做完或失败时不给。
链路：`shared/agent/askUser.js`、`choices.js`、`openClaim.js` → 电脑 `invokeModelNode.js`、`pendingQuestion.js`、`messageChoices.js`；iPhone `AskUser.swift`、`AgentLoop.swift`、`ContentView.swift`；安卓 `AskUser.kt`、`SharedChatAgent.kt`、`MessageChoices.kt`；`telegramPolling.js:renderTelegramTransportText`；`taskRecord.js:answeredTask`。[规则和边界](docs/ask-and-suggest-20261226.md)
边界：不用关键词判断该不该问。选项不代表批准，原来的批准卡照旧。步骤记录只留在做事的那台设备。团队成员不能提问。连续两轮只提问不做事，第三轮不再给提问工具。模型输入上限低于 24000 时两样都不给。
审核后修正 2 处：①用户禁止一切工具时也能提问，方案后面照样有按钮（`requestPolicy.js:requestAllowsTool`、`turnToolPolicy.js`）。②限制不再存进步骤记录，回答时按用户的原话重新读：“先别动手”选定后结束，“不要联网”仍然有效，和模型有没有标 `plans` 无关（`choices.readingInstruction`、`interpretation/parse.js`）。手机没有单独读限制的一步，没有这两个问题。
复查时修好：iPhone 对话里有很长的回答时，再发几句整页会卡死，master 上也能复现，现在最近的消息直接排好（`ContentView.swift:ThreadEnd`）；电脑上读用户意思的那一步原来拿不到问题和选项（`turnInterpretation.js`）；安卓点 ＋ 后光标停在中间；电脑把内容变长误当成用户往上翻，长回答的末尾落在屏幕外（`controller.js:updateThreadAutoFollow`）。
验证：第一版 JS 相关测试约 3600 项，剩 2 项失败（`commandInputs`、`localSettings.launchAtLogin`），都是 master 旧问题。审核修正和外观改动后，相关的 1642 项全部通过，快查 9 项通过；iPhone 相关 3 个测试组、安卓相关单元测试通过；安卓模拟器 `AndroidFlowTest.fixtureChatCancellationRetryAndActivityRecreation` 仍失败，是旧问题。真实流程用假模型走通：电脑浏览器里提问、点选、接着做、开关，定时任务停下和恢复；iPhone 模拟器和安卓模拟器都是做一步、提问、关掉应用再打开、点选、接着做，草稿还在，已做的不重做；三端都走通了出方案、点 ＋ 加条件、执行，手机上的假模型故意漏标 `plans`。审核指出的两种情况各有一条浏览器流程（`choicePlans.browser.test.js`），点了直接写文件，“不要联网”仍然有效。iPhone 连发 13 句长对话不卡，同样的内容用 master 的页面第 6 句后卡死。
未覆盖：真实模型问得多不多、出方案时会不会每次都给选项、建议准不准（会花额度，等用户单独同意）；手机真机；真实的 Telegram、Discord 账号；电脑语音里念选项。没有安装到电脑和手机。

## 2026-12-26 — 移动文件只问一次 · claude/file-move-one-card-20261226

用户要求 `file_move` 改成一张卡。
以前：移动一次要点两张卡，先是只写工具名的通用卡，再是写明两个路径的文件卡。
现在：只有写明两个路径的文件卡，和写入、修改、删除、新建文件夹一样。每次移动仍然都问，以前对这个工具选过“始终允许”也照样问。
链路：`fileMoveTool.js` 声明 `permissionGate: 'file-safety'` → `executor.js:runObservedTool` 只查明确的拒绝规则 → `fileSafetyGate.js:requestMove`。成员开工前的任务卡（`internalMembers.js:prescreenApprovals`）也不再列出它。
边界：保存过的“拒绝”照样直接拦下，不弹卡。Telegram 这类没有卡的渠道仍返回 `PERMISSION_NO_SURFACE`，不写成 `GATE_ERROR`。以后不能再从卡上对整个工具选“始终允许”或“始终拒绝”，和其他文件工具一致。手机没有这个工具，`shared/` 没改。
测试：`phase2a.fileTools.test.js` 新增一项，`executor.approvalClock.test.js` 改成一张卡。两处修改分别撤掉都会失败。快速档通过（run-Qer3m5），其中 `journey.http.test.js` 首轮因负载超时，隔离复测通过。
未覆盖：真实模型、真机 Mac 应用。

## 2026-12-26 — 看完回复马上切走，不再被标成“新消息” · claude/stop-run-flake-20261226

任务：查清 `backgroundRun.browser.test.js` 偶发停在第 78 行（点了停止，顶栏按钮不消失）。结论是产品问题，与停止无关。
证据：给原测试加埋点，两路并行 16 次失败 4 次。4 次里 `/api/runs/stop` 都返回 `{"stopped":true}`，服务的 `runs` 随即为空，长轮询也收到新版本。留在顶栏的是第二段对话的“1 段对话有新消息”，它用同一个按钮。
根因：回复一结束，页面会停约 0.3 秒再去读列表（`runs/controller.js:followAfterRender`）。用户在这之前切到别的对话，页面读到未读时那段对话已不在屏幕上，就一直算没看过。通过的 12 次最晚在切走后 3 毫秒读到，失败的 4 次都在 415 毫秒以后。
现在：服务在未读和通知里带上 `requestId`，页面记下用户在窗口前时屏幕上出现过的最终回复，读到对应的未读就标为看过。中途离开、人不在窗口前、之后又来的提醒和下一条回复，照样算没看过。
链路：`liveRuns.js:tell` → `runRoutes.js` → `runs/controller.js:rememberReply`、`markSeen` → `POST /api/runs/seen`；屏幕上的回复由 `chat/controller.js:savedReply` 给出。`RunMonitor.swift` 只按名字取字段，多一个字段不影响它，没有改。手机没有这份列表。[规则](docs/background-runs-20261225.md)
测试：浏览器旅程把列表扣到切走之后才放行，原有断言和时限都没动。旧产品代码跑它 8 次失败 8 次。修后两路并行，原测试 16 次、新测试 16 次全部通过，原测试里有 5 次真的遇到列表晚到。另补控制器、登记和接口的单测。
验证：快速档选中 196 个 JS 测试文件，1164 项里 2 项失败、1 项跳过。`localSettings.launchAtLogin` 把产品代码还原成 master 后同样失败。`mcpAgents.browser.test.js` 是原有的偶发失败：同一负载下 master 24 次失败 8 次，修后 24 次失败 6 次，与这次改动无关，已在 `claude/mcp-agents-flake-20261226`（a8ea69ba）查清并修好。门禁因此没有全绿。没轮到的设置浏览器验收单独补跑通过，快查 9 项通过。运行目录 `.tmp/test-runs/run-LXZ1GU`，埋点日志在 `.tmp/stop-run-flake-20261226/`。
未覆盖：出错且没有保存回复的一轮，在 0.3 秒内切走时仍会留下“没有完成”的标记。没有在安装的 Mac 应用里试，没有推送和安装。

## 2026-12-26 — 服务设置编辑到一半不再被重绘打断，附带修好 mcpAgents 偶发失败 · claude/mcp-agents-flake-20261226

任务：`desktop-ui/e2e/mcpAgents.browser.test.js` 有负载时偶发失败，多数停在第 74 行，另有第 63、85 行。要求先证实原因再修，不加长超时、不跳过、不削弱断言。
第 74 行是测试的问题，但和原先的猜测不同：元素找到了，只是找错了行。`unfold` 取整页第一个 `[data-mcp-settings]`。`/api/mcp/servers` 等状态读完前，内置服务排在前面，打开的是 `playwright` 的设置，`notes` 的一直收着。现在 `unfold` 只在指定的那一行里等元素出现再展开。
第 63、85 行是产品问题：首次读完状态后重绘，`neuralDom.js:reconcile` 把一个已经没用的旧节点后面的内容整块搬到它前面，输入框失去焦点，正在填的 ID 或网址丢失，服务端回“Choose a new MCP server ID.”。真人打字也会丢。现在跳过没用的节点，后面的内容不搬动；新旧节点怎么配对没有变。
顺带核实到的产品问题：打开“更改设置”后，连接断开、恢复或要求登录时，重绘会把它收起，没保存的勾选和时限都丢；Agent 列表变化时，没保存的勾选会落到别的 Agent 上。原因是一行里的几块内容只按先后顺序配对。现在设置块、登录块和每个 Agent 的勾选框都有自己的标识。
链路：`controller.js:watchMcpStates`（每 3 秒）、`refreshAdvancedStatus` → `app.js:render` → `advancedPage.js`、`mcpServerSettings.js` → `neuralDom.js:reconcile`。只有桌面页面用到，手机不受影响。
验证：同一负载下两路并行、每路 12 次，修前修后交替跑：修前 24 次失败 8 次（第 74 行 6 次，第 63 行 2 次），修后 24 次全过。新增 7 条回归测试，在旧代码上全部失败。真实 Chrome 加真实本机服务：编辑时结束服务进程，修前设置收起、勾选和时限复原，修后都还在；首次读取时打字，修前后半截丢失，修后完整。1500 组随机页面变化，新旧两版的结果和节点归属完全一致，搬动次数减半。相关测试 917 项里 2 项失败，单独复测都通过：`composerCommand` 在回复落盘前就去读服务端，是原有的偶发问题；`checkInstalledApp` 是 Chrome 启动时被系统中止。快查和设置页浏览器验收通过（`run-yjFroG`）。
未覆盖：第 85 行没有再自然出现，按同一段填表代码和同一种丢字推断。没有在安装版的 WebKit 窗口里试，没有安装。服务断开后那一行仍会排到列表后面，没有改。

## 2026-12-26 — 工具调用剩下的 5 个问题 · claude/tool-followups-20261226

用户要求“剩下 5 个也修”，从根上改，不写死具体场景，做完只推送和开 PR。
以前：模型服务出错就停，不说前面做了什么；MCP 一律 60 秒就断；新加的 MCP 现有 Agent 用不了，页面不提示；连不上只写“未连接”；一次要求超过 32 个工具调用时整条回复作废。
现在：①服务临时出错，三端自动重发同一个请求，最多两次。工具调用要等整条回复到齐才执行，所以不会重做。额度用完、密钥不对不重发。仍失败时，桌面对话列出这一轮已做过的操作，结果不明的请用户先核实。②默认 5 分钟没有动静才停，有进度就重新计时，每个服务可单独改，不用重连。③添加时列出现有 Agent，默认全选，之后可改；页面写明谁能用。④写明原因，原始信息可展开，密钥遮掉。⑤先做前 32 个，其余请模型下一批再发。
链路：①`shared/agent/modelRetry.js` → `src/runtime/modelRetry.js`、`AgentLoop.swift:retryDelay`、`SharedChatAgent.kt:ask`；清单 `toolTraceReplay.js` → `messageToolTrace.js`。②`src/mcp/callTime.js` → `client.js`、`manager.js`。③`src/services/agent/mcpAccess.js` → `/api/mcp/http-server`、`/api/mcp/server-settings` → `mcpServerSettings.js`。④`src/mcp/connectionProblem.js`。⑤`shared/agent/turn.js`。[MCP 规则](docs/mcp-connections-20261226.md)
复查后修正 5 处：①原始信息先遮后截，启动参数和网址里的令牌也遮，值互相包含也遮得干净，连接接口返回的 `error` 同样处理。②MCP 请求用自己的连接池（`src/mcp/serverFetch.js`），不再被 Node 的 300 秒静默限制切断。③额度用完按错误码里的词判断，限速类除外。④“没有回应”的次数由共用规则自己数，三端只传以前失败的种类。⑤失败的请求按 `shared/agent/runBudget.js:settleModel` 扣：服务拒绝或没送到的不扣，中途断掉的按已知用量扣；额度不够重发时，报告服务原来的错误。顺带修好：手机上写总结的请求失败一次后，重发会被预算拒绝。
边界：是否重发只看状态码、错误码和连接情况，不看报错的措辞。只给数字错误码的额度用完认不出来，仍会重发两次。用户自己设的用量上限仍按原规则记账。生成图片的请求不重发。iPhone 断网仍按原来的暂停和继续处理。项目单独收窄过的权限不会自动放开，页面会写出项目名。添加本机程序类的 MCP 仍要改配置文件。
验证：相关测试各跑一遍。JS 2770 项里 2 项失败：`localSettings.launchAtLogin` 是 master 旧问题；`usageLedger` 是这次引出的（设了用量上限时，重发被拦下会盖掉真正的失败原因），已改并复测。iPhone 全部测试组、Android 单元测试和打包、快查 9 项、设置页浏览器验收通过。真实流程：桌面页面上写文件后服务报 503，自动重发，文件只写一次；额度用完时页面列出已写的文件；添加 MCP、勾选 Agent、对话里拿到工具、取消后拿不到、连不上显示原因；慢工具用真实本机服务测过；桌面和 iPhone 一次 40 个调用各做一次；Android 模拟器整轮流程 20 条通过。复查修正另测：真实等 330 秒，旧写法 301 秒报 `fetch failed`，新写法两种情况都拿到答案；长对话连续两次 503 后仍能答完；服务一直不回应时只重发一次。全部测试没有重跑。
未覆盖：真实模型服务的临时故障，真实账号的 MCP，手机真机，Android 超过 32 个调用的整轮流程（只测了解析）。没有安装到电脑和手机。

## 2026-12-26 — 远程外部工具可以用网页登录 · claude/mcp-login-20261226

用户要求给远程 MCP 加网页登录授权：“做成通用的标准流程，不给某一家写死；登录令牌安全保存，不进日志”，登录账号那一步留给用户。
以前：远程服务只能填 token。要网页登录的（Notion、Canva、谷歌等）只显示连接失败，也不说原因。
现在：设置里显示“需要登录”，点一下在浏览器里登录并同意，回来就能用。令牌自动续期；续不了就请用户重新登录，那次调用什么都没做。服务不接受自动登记时，可以填自己注册的应用。
令牌：Mac 上加密存放，密钥在系统钥匙串；不进日志、设置页、对话和模型；退出登录时删掉并请服务作废。
复查后修正 5 处：续期途中退出登录不会又变回已登录；断开服务会取消登录；登记被服务删掉后重新登记；登录完按最新配置连接；缺一项权限不再显示成没登录。
链路：`src/mcp/login/`（流程、本机回调、保存）→ `src/mcp/manager.js`、`client.js` → `/api/mcp/sign-in` → `desktop-ui/advancedPage.js`。协议由 MCP 官方库完成。[规则和各家能不能接](docs/mcp-connections-20261226.md)
边界：Notion 点登录就行。Canva 先试直接登录，不行再注册应用。谷歌、GitHub、Slack 要用户自己注册应用。Figma 要申请。Adobe 没有公开的接入方式，现在不能接，没有绕过。手机不受影响。
验证：相关测试 1123 项里 4 项失败，修好 3 项并单独复测，剩下 `localSettings.launchAtLogin` 是 master 旧问题。其中 `scanSkillProposals` 是 #95 改了提议规则却没同步的测试，这次补上。Android、快查 9 项和设置浏览器验收通过。真实页面走通添加、登录、使用、退出；7 个真实服务地址都能生成正确的登录网址；加密用临时钥匙串验证过。
未覆盖：真实账号的登录和之后的使用，自动登记在 Canva、Linear 的真实结果，Linux 和 Windows 的钥匙串。没有安装到电脑和手机。

## 2026-12-26 — 外部工具服务断了、写错了，不再拖垮对话 · claude/mcp-reliability-20261226

用户要求修好外部工具（MCP）的六处毛病：“从根上改，不写死具体场景”，做完只推送和开 PR，不合并。
以前：一个工具定义写坏，整个对话都发不出去；断线后可能把写操作再做一遍；没有返回文字被当成失败；断线后要手动重开，设置里仍显示已连接；两个对话抢同一个浏览器页面；说了不要联网，浏览器、图表、Mermaid 照样联网。
现在：只跳过写坏的那一个，设置里写明名字和原因。可能已经做过的操作不重做，先核对再告诉用户；没送到的和只读的重发一次。断线自动重连一次，状态如实显示。每个对话只看得到自己的页面，登录状态共用。不要联网时，会联网的外部工具全部拦下。
链路：`src/mcp/manager.js` → `connection.js`、`callFailure.js`、`toolDefinition.js`、`browserPages.js`；`src/tools/functionSchema.js`；三端共用 `shared/agent/retrieval/requestPolicy.js`。[规则和两个新配置项](docs/mcp-connections-20261226.md)
边界：用户自己加的服务默认按会联网处理，只在本机工作的要写 `"network": false`。“不要联网”仍由模型读懂。Markdown 转 PDF 时，文中引用的网上图片可能仍会下载。浏览器的“运行代码”工具能读到别的对话的页面（真浏览器试过），每次要经过批准，没有改。
复查后修正：设置页询问状态时，不再打断正在执行的调用；换新连接时，旧连接上的调用等它做完。
验证：相关测试各跑一遍都通过（JS 1418 项、iPhone 全部测试组、Android 单元测试、设置页浏览器验收）。真实流程：两个对话用真的 Chrome 各开各页；写操作中途断线只执行一次；写坏的定义下对话照常回答；不要联网时三次调用都被拦下。
未覆盖：第三方真实账号的服务，其他模型服务商对参数表的特殊限制，手机真机。没有安装到电脑和手机。

## 2026-12-26 — 批准卡开着的时间不算工具时限 · claude/approval-clock-20261226

用户要求修根因：卡弹出后超过 60 秒才点“允许”，工具已报 TIMEOUT，文件没有写。
以前：卡开着时，只有 `bash`、本机地址和定时任务会自己停钟。桌面流式对话另有登记（`waitsForUser`），整轮的钟都停，所以不受影响：用真实服务等 64 秒再点允许，修前文件也写成了。没有登记的运行会在 60 秒取消工具并收走卡。
现在：四种卡都经过 `userWait.js:waitForAnswer`，由它停住提问的工具的时限，卡关闭（同意、拒绝、超时、撤回）后从剩下的时间接着算。几张卡同时开着时等最后一张关闭。成员的卡也停住外层工具的时限。
链路：`executor.js:runObservedTool`（`holdToolClock` 随请求上下文传给工具和成员）→ `fileSafetyGate.js:_prompt`、`permissions.js`、`capabilityElevation.js` → `waitForAnswer`。同意和拒绝不发关闭事件，所以不能靠监听事件来恢复计时。
边界：整轮的期限在没有登记的运行里照常走，卡自己的 120 秒期限不变。七个工具都已有 `observesOwnLifecycle`，不用改。`shared/` 没改，手机没有这个通用时限。
测试：`executor.approvalClock.test.js` 用假时钟跑 10 项，撤掉修复有 9 项失败，剩下一项是本来就停钟的登记运行。快速档通过（run-d11HHZ）：Swift 通过，JS 429 项中 428 项首轮通过，1 项超时后隔离复测通过。
发现：`file_move` 没有声明 `permissionGate`，移动一次要点两张卡，已由 claude/file-move-one-card-20261226 改掉。上面超时的那项是 `backgroundRun.browser.test.js` 第 78 行，从列表停止任务后列表偶尔不消失；同样负载下未改的 master 8 次失败 2 次，改后 8 次全过，另一轮单独跑 6 次失败 1 次，是原有问题。
对齐 master `5a7b5a22` 后复测通过（run-RVJDzC）。#95 让工具连续被拒后多一次写回答的请求，iPhone `ReplyLatencyTests` 没跟着改，在 master 上一直是红的，这里只改了它的预期。
未覆盖：真实模型、真机 Mac 应用。

## 2026-12-26 — 每一项只检查一遍，不再按词句猜用户的意思 · claude/agent-simplify-20261226

用户说“我不能说是一个问题我测5遍”，要求按第一性原则简化，并把同类问题全部看完、改完再合并。
以前：复核一次次重来，没跑成就算失败；三场正确的演唱会显示“发现 0/3”；禁令、画图、高风险、要不要操作手机都靠词表猜，22 句无害的话有 11 句被藏掉工具，“孩子发烧39度”不算高风险。
现在：退回后只看被指出的几条，没结论就注明后交付。用户的意思由模型理解并标明，程序只核对工具、设备和账目里的事实。没动手却说“做好了”，三端都能认出来。长网页可以直接找词。
同时修了：查资料前说的话和正式回答拼在一起，同样的内容出现两遍；复核员拿到的“网页内容”其实是模型自己的回答；运行中的补充可能来不及挡住下一步；查定位没成功也被说成“操作没有执行成功”。
合并前又把 iPhone 搜索、社交链接、音乐资料、技能、界面五块看完，同类毛病一并改掉：社交链接只认带这个帖子编号的内容；搜索被拒就换成连接自带的；工具连续失败时也写出回答，不再只说“本轮已停止”。
删掉：三端按词句判断的规则和从没生效的关卡，图片只剩一个工具。
链路：`shared/agent/{openClaim,goal,independentReview,hostedSearch}.js`，桌面 `invokeModelNode.js`，iPhone `ChatStore.swift`、`ImageContext.swift`，Android `SharedChatAgent.kt`、`DeviceActionSession.kt`。[对照表、故意留下的规则和边界](docs/agent-simplify-20261226.md)
边界：手机和没有单独读的连接上，“别上网”靠模型遵守。模型没标高风险就没有复核。旧的逐句语音通话已走不到，另列清理。
验证：看五块之前全量跑过，桌面 11586 项，没过的 4 处在 master 上本来就红，iPhone 44 组、Android 单元 422 项和模拟器 13 类流程通过；之后只测改到的，桌面 3674 项、iPhone 5 组、Android 单元和 3 类流程通过。三个真实模型各 14 句要求全部照做；危险判断 Sol、Astra 11/11，Luna 9/11。天气 31 秒→10 秒。
未覆盖：手机上的真实模型，ChatGPT 以外的服务商，iPhone 日历权限检查，界面里的设置表单和动画代码没有逐行读。用户授权推送并合并；没有安装到电脑和手机。

## 2026-12-26 — 谁查谁答，写好的回答一定送到用户手里 · claude/answer-delivery-20261226

用户说三版答案几乎一样却全被扣下不合理：“换一个 agent 难道就能找到？”要求根治，不要写死的正则。
以前：回答写好后由同一个模型不带工具再核对一遍，只看得到读过内容的一小部分，没看到就判“缺少依据”并扣下。
现在：普通问题不再二次核对。没查实的一点由 Agent 自己标出，回答照样交付。高风险问题由只读成员复核，只能补充疑问，不能扣下。断线、工具失败、额度用完时，已写好的回答也交付。
同时修了：同一网页记两遍，搜索被拒绝却报“没有结果”，连接自带搜索打开的网页没有记录，进度表要求引文一字不差，退回时没说明用户还没看过。去掉了按关键词猜天气、价格、新闻和时效的正则。
链路：`shared/agent/goal.js` → 桌面 `invokeModelNode.js`、iPhone `AgentLoop.swift`、Android `SharedChatAgent.kt`。[原因、规则、实测和边界](docs/answer-delivery-20261226.md)
边界：普通问题不再有第二个模型把关。高风险仍按关键词判断，手机上的复核员没有工具。
验证：8 类真实问题新旧各问一遍，旧代码有 5 类扣下或没给出答案，新代码都给出回答或说明没查到。改动涉及的 70 个 JS 测试文件 896 项、iPhone 44 个套件、Android 单元测试和模拟器上 8 个测试类通过，快查 9 项通过。当时只在本地提交，没有推送。
未覆盖：手机上的真实模型。没有安装到电脑和手机，等用户审核。

## 2026-12-26 — 定位改成全应用一个开关，默认打开 · claude/location-switch-20261226

用户说定位“应该是这个软件开了就开了，没必要给单独的 agent 设这个东西”，并同意按方案改。
以前：电脑要在每个 Agent 页的“这台电脑上”单独打开，默认关；手机要在设置 > 手机数据打开，再到每个 Agent 页打开一次。
现在：电脑只有系统设置「通用与外观」里的“定位”，手机只有设置 > 手机数据里的“当前位置”，都默认打开，对所有 Agent 生效。Agent 页里的那一项已去掉。日历、提醒事项、通讯录不变。
链路：`localPreferences.js` 的 `location` → `deviceLocationTool.js`；手机 `DeviceToolPolicy.initializeAtLaunch` 只在首次启动打开一次，`PhoneAgentPermissions.allowed` 不再看 Agent 自己的定位授权。
边界：系统仍会在首次使用时询问一次。手机在后台且系统还没问过时，直接说明原因，不会一直等。旧的 `agentDevice` 设置不再读取，用户的那份是空的，没有要迁移的内容。
验证：设置页和 Agent 页的浏览器测试通过，关掉、保存、重新打开仍是关。门禁结果见 PR。
未覆盖：真机上的系统询问；Android 没有定位工具。

## 2026-12-25 — 天气查得到，部分核实的回答不再整篇扣下，关掉组件自带的上报 · claude/weather-fix-20261225

用户问“周日市区天气”，等了 90 秒，三版回答都被扣下。用户说“三处都改好”。
天气：模型给出的地名在 `sharedSearchAdapter.js:createCompatibleSearchTool` 被丢掉（12-15 `9a2ca352`），所以从来走不到天气服务。现在地名、时效、不用缓存等提示只交给本机搜索，HTTP 搜索接口仍然只收到问题和条数。
复核：`shared/agent/goal.js:supportedReplyPassages` 以前要求保留的段落和网页原文一字不差，中文回答配英文网页永远留不下。现在复核员给出网页原句，宿主核对原句在读过的网页里、段落里的每个数字都在原句里，就保留这一段或这一行；其余照旧不显示，并列出没核实的部分。每次最多 8 处。
上报：向量组件 onnxruntime 1.30 默认向微软上报，测试里两次让服务崩溃。`nativeInference.js` 在主线程设 `ORT_DISABLE_TELEMETRY`。
边界：复核员看到多少原文、怎么选，这次没有改，方案另给用户。共用代码随手机下次安装生效。
验证：用用户的搜索设置实测，1.1 秒返回墨尔本周日预报。新增测试去掉开关会失败。门禁结果见 PR。
未覆盖：真实模型写保留段落。iPhone 和 Android 没有重装。

## 2026-12-25 — “关闭”按钮不再被译成 Off · fix/close-label

用户说“六块都修”，这是文案那块的遗留。
以前：“关闭”只有一条译文，按“开关已关”译成 Off。英文界面里 iPhone 团队面板和侧栏的关闭按钮显示成 Off，日、韩、西语同样译错。
现在：“关闭”只表示把窗口关上（Close），开关的关用“不开启”（Off），两条各有五语译文。桌面设置、开发面板和 Agent 字段里的选项改用“不开启”，关闭按钮统一用“关闭”，去掉临时的“关闭窗口”词条。
链路：`desktop-ui/translations.js` → `scripts/build-interface-languages.js` → `ios/Melo/Localizable.xcstrings`。检查在 `i18nCoverage.test.js`。
验证（云端 Linux）：桌面界面测试 797 项，796 项通过、1 项跳过；chatFiles、language、agentSettings、agentSettingsSecurity 四个浏览器测试通过；iPhone 词条文件里五种语言已核对。
未覆盖：Swift 没有编译，没在真 iPhone 上看过。


## 2026-12-25 — 高档和最高档的 Avatar 有金屑慢慢升起 · feat/portrait-gold-flakes

用户说这两档“稍微加一点点粒子特效”，看过两个方案的视频后选了“方案一：金屑上升”。
现在：细金屑从肩膀、手臂的轮廓和衣服、剑上的金线升起，往外飘，慢慢淡掉。避开脸，最高档约为高档的两倍。低档和中档没有。
链路：`portraitRenderer.js:contour` 从图里取出发点（520 个）→ `upload` → `portraitShaders.js:flakeVS`，和人物同一帧画，没有新的定时器。
边界：静态图和减少动态效果时没有粒子，窗口隐藏时跟着人物一起停。白衣服上也要看得见，所以不用叠加发光的混合方式。
验证（云端 Linux）：`portraitTiers.browser.test.js` 加一项，检查只有这两档有、隐藏和减少动态时停下。首页和对话页的三个姿势都看过。软件渲染下每帧耗时和原来差不多（约 90 毫秒，误差一成）。
未覆盖：真机 Mac 的流畅度。iPhone 没有这层画面，不受影响。

## 2026-12-25 — 批准卡先说要做什么，按钮排整齐，长路径收起来 · feat/approval-card

用户看过改版图后说“十项都做”，这是批准卡那一项（B3）。
以前：标题只说“新建文件”，不说是哪个文件，谁要做的永远写成“Agent”。四个按钮和两段说明挤成一行，卡片撑到整屏，长路径出现两次。
现在：标题说动作和文件名，下一行说谁和在哪里，再是警告、全文、按钮。允许这一次是主按钮，这次任务都允许在旁边，拒绝在最右，始终允许在底部小字，范围写在旁边。工具、临时授权、定时任务的卡用同一种外形，卡片不透明，最宽 560px。
没有放松：全文和行数、截断提示、每条警告都不折叠，警告移到全文上面。路径只有确定在工作区里、不经过符号链接、不敏感时才收进“看完整路径”。`data-*`、批准判断和按钮顺序不变。下一张卡不再接住上一张的焦点和输入的文字。
顺带修好：事件里本来就有的 `agentId` 没有传到卡上；删除第二步总是写“工作区外”；新建文件夹写成新建文件，正文是一句英文。
链路：`fileSafetyGate.js:_prompt`（只多了显示用的 `workspacePath`、`isDirectory`）→ `turnReceiver.js` → `app.js:renderToolPermissionDialog` → `features/approvals/index.js:renderPrompt` → `operationCard.js`、`view.js` → `card.js`。回答仍走 `app.js:submitPermission`。
边界：手机的批准卡没有改。风险一栏还是只写代码能认出的种类。
验证（云端 Linux）：`npm test -- --files` 选出的相关测试加界面、安全和文件工具的其余测试共 1717 项，1711 通过，6 跳过，0 失败；设置浏览器验收和快查通过。`operationCard.test.js` 逐条守住上面这些不能放松的地方。五种语言、390 到 1440 宽、长命令、七条风险和删除确认都看过截图。
未覆盖：真机 Mac 的 WKWebView。日、韩、西语译文没有母语者核对。

## 2026-12-25 — 对话页顶部并成一行，正文和输入框同一列 · feat/chat-page-alignment

用户看过改版图后说“十项都做”，这是第七项（B2）。
以前：对话标题、对话文件和更多操作在页面里另占两行，正文、输入框左右不齐，人物压在内容区，遇到表格或代码要藏起来。
现在：标题、对话文件和更多操作进顶部栏，正文从栏下开始。正文和输入框同一列，人物在右边自己的位置，宽内容碰不到她，不再隐藏。内容区窄于 821px 时保持原来的排法和隐藏规则，只有标题进了顶部栏。
决定：对话文件和“更多操作”用同一套菜单：从栏下弹出，按 Esc 或点别处关闭，焦点回到按钮。它的开合以前另存一份状态，现在不需要，已删。编程页保留自己的标题栏。输入框的控件排一行，名字太长先缩短，以前加上思考档位后在 560 到 1080 宽会叠在一起。
链路：`app.js:render` → `viewThread.js:renderThreadTitle`、`renderThreadActions` → `.reading-bar`；菜单 `composerOverlays.js`；列和人物的位置在 `readingShell.css`。人物是否暂停看它有没有真的被隐藏（`portraitScene.js:refresh`）。
验证（云端 Linux）：选出的 511 个测试文件 4738 项，4716 通过，21 跳过，1 项因云端没有本机向量模型不能跑，与改动无关（run-3f8Yy2）。并入 #87 后又跑了直接相关的测试、设置浏览器验收和快查，通过。新增 `desktop-ui/e2e/chatPage.browser.test.js`，六种窗口加四档字号。看过四档 Avatar 和最高档的三种姿势。
未覆盖：真机 Mac 的 WKWebView。
## 2026-12-25 — 设置改成一行一项，名称在左、开关在右，说明跟着自己那一项 · feat/settings-rows

用户看过前后对比图后说“十项都做”，这里是设置页那一项。
以前：工具与任务页是一片复选框，说明写在页尾，离它管的开关很远。模型页和系统设置各有各的排法，宽窗口里名称和开关隔得很远。
现在：工具与任务、模型、系统设置三页都是居中一栏，最宽 800px，一组设置一张卡，一项一行。说明直接写在名称下面，意思没有删。系统沙箱没启用的提醒跟在沙箱开关下，用金色。
没点编辑时开关只有轮廓，值显示成右对齐的文字；先编辑、再保存不变。仍是原生复选框，键盘、读屏和整行点击都能用，读屏先读名称，再读说明。窗口窄时，要填写的项换成上下两行。
链路：`settingRow.js:settingRow` ← `behaviorSettings.js`、`interpretationSettings.js`、`searchSettings.js`、`imageControls.js`、`llmConnections.js`、`usageBudget.js`、`modelPresentation.js`、`localSettings.js`；样式在 `surfaceUnify.css` 的 Settings 一节和 `readingShell.css`。
边界：保存的数据和接口没动。文案只改了一句，“填在上面”改成“填在这一项里”，因此重新生成了 iPhone 共用文件。Agent 编辑页、连接器页和 JSON 大文本框没改。
验证（云端 Linux）：`npm test -- --files` 选出的 JS 测试 766 项，761 通过，5 跳过，0 失败，设置浏览器验收、快查、生成物检查通过（run-FMGRQj）。并入界面文案后又跑界面测试 400 项，399 通过，1 跳过。新增 `settingsRows.browser.test.js`，中文和西班牙语、720 到 1728 宽逐行量位置，并用键盘开关、保存。
未覆盖：真机 Mac 的 WKWebView。

## 2026-12-25 — 界面文案：五种语言都看得到自己的语言，页面只有一个名字 · fix/ui-wording

用户看过 37 处界面问题后说“六块都修”，这是文案那块（第 2、10、11、23 条和缺的读屏名称）。
以前：中文界面里有 281 处英文，批准卡的字段、搜索页、语音面板、命令面板、技能页和错误提示最多；别的语言里有 51 处中文，Mac 退出弹窗只有中文，菜单只有英文。指路用的页面名和侧栏对不上。英文界面删成果后的“撤销”按钮如果照旧词翻会变成“收回授权”，已单独成词。
现在：补了约 560 条五语词条，页面、批准卡、悬停文字、读屏名称和 Mac 原生文字都跟界面语言。批准卡只译标签，命令、路径原样，风险后面带原始代码。页面名统一为安全、工具与任务、定时任务、模型、知识与成果。技能、连接器和 MCP 的开关有了读屏名称。
顺带修好：任务有工具记录时，任务面板报错画不出来（`t` 被循环变量盖住，检查里加了一条防它再出现）。搜索按侧栏里的页面名能搜到页面，五种语言都行，全名匹配排最前。
链路：`translations.js` → `i18n.js`（`t`、`ui`）；服务端英文 → `serverCopy.js`；页面语言 → `localSettings.js:applyLocalAppearance` → `meloVoice` 消息 `interfaceLanguage` → `main.swift:useInterfaceLanguage` → `InterfaceCopy`。检查：`scripts/testSupport/ui-copy.mjs` ← `i18nCoverage.test.js`。
边界：Agent 人设、技能正文、工具记录里的原始参数是内容，不译。星图上的大写英文小字是装饰，保留。
验证（云端 Linux）：`npm test -- --files` 选出 274 个测试文件、1920 项，1913 项通过、6 项跳过，1 项是旧断言，改后通过；设置浏览器验收和快查通过。检查在改动前的代码上报出漏译。五种语言在 1320 和 1080 宽看过批准卡、搜索、语音、技能、记忆、设置、菜单和弹窗的截图。
未覆盖：Swift 没有编译，真机 Mac 的菜单和退出弹窗没看过；iPhone 只重新生成了词条和场景文件。日、韩、西语译文没有母语者核对。

## 2026-12-25 — 回答里的标题、加粗和间距看得出来 · feat/reply-typography

用户看过改版图后说“十项都做”，这是第六项（B1）。
以前：标题输出成没有样式的 `<p>`，`**加粗**` 只去掉星号，正文 14px，各种内容挤在一起。加粗里夹着代码或链接时星号会直接露出来，流式输出时星号先出现再消失。
现在：标题是真的 h2 到 h4，加粗是暖金色 `<strong>`。标准字号从 14 改为 15，行高 1.8，标题、段落、列表、引用、表格的大小和间距都按正文比例，小、大、更大三档数值不变。正在写的加粗、行内代码和标题一开始就是成品样子。
决定：`emphasisSpans` 是唯一去掉强调符号的地方，屏幕、复制和预览都从它取字。模型文字先转义，之后只补 `<strong>` 一种标签，标记用 Unicode 非字符，输入里自带的会先删掉。
链路：`viewMessage.js:renderMessageBlocks`、`viewThread.js:renderStreamingFast` → `app.js:renderTextBlock` → `desktop-ui/replyDocument.js` → `src/shared/replyDocument.js`。标题块多了 `level`，手机端的 Agent Core 已重新生成，iPhone 和安卓现在不读它。朗读走 `app.js:_stripForTts`，标题和加粗符号在那里去掉。
边界：成果页的文档共用标题和加粗，字号不变。iPhone 自己的 Swift 解析没改，加粗里夹代码时复制出来仍带星号。
验证（云端 Linux）：`npm test -- --files` 选出的 175 个 JS 测试文件 1324 项，1318 通过，6 跳过，0 失败，设置浏览器验收、快查、生成物检查通过（run-2Alo4O）。之后并入 #85，再跑直接相关的测试和快查，通过。`readingText.browser.test.js` 新增四档字号下的标题、加粗、转义和复制检查。看过 1080、1440、1728 宽。
未覆盖：真机 Mac 的 WKWebView 和系统字体，手机没有构建。

## 2026-12-25 — 最高档 Avatar 不再悬空，胳膊肘落在输入框上沿 · fix/max-portrait-crop

用户说最高档“整个人升空了”“还是个半截身体，而且还变小了”，剑刃太长，要求胳膊肘对齐最下面。
现在：三个姿势都放大，胳膊落在输入框上沿并淡出，看不到身体的断口。头的大小约为其他档的九成（以前约七成），高度对齐。平时那张只露一小段剑刃。对话里阅读姿势的剑尖在文字前淡出。
图片：`pose-max-idle.webp` 在两臂之间的空处补了一块暗部衣襟。`pose-max-think.webp` 去掉头顶上方 210 行等宽的剑刃，脸前的剑和剑尖没动。其他三档没改。
链路：`portraitRenderer.js:fits.standing` → `portraitShaders.js` 底边淡出；静态图和减少动态用 `chat.css` 的 `--still-*`，盒子到底边为止，不再撑出滚动。
验证（云端 Linux）：`portraitScene.test.js` 比对静态图和画布的裁切，`portraitTiers.browser.test.js` 检查底边和头顶位置。直接相关的 38 项测试和快查通过。首页和对话页在 900×660、1080×600、1200×800、1440×900、1728×1080 三个姿势都看过。
未覆盖：真机 Mac 的显卡和流畅度。iPhone 不用最高档这几张图。

## 2026-12-25 — 首页能看到并切换思考档位，下面放三件接着做的事 · feat/home-thinking-level

用户看过界面方案后说“十项都做”，这是首页那一项。以前：档位跟着模型默认走，页面不写是哪一档，也不能换。
现在：输入框里写着“思考 · 中”，点开可选低、中、高、最高，只列模型声明支持的。选了就写进请求，人物和文字跟着实际用的档位变。没选过时请求和以前一样。
选择存在那段对话里（`chat.reasoningChoice`），只对选它时的那个模型有效，不会把别的模型调高。首页选的给下一段新对话，之后的新对话回到默认。
输入框下最多三件事：等你确认的、上一段对话、今天接下来的定时任务。都取真实数据，点开去对应的地方，没有就不显示。审批队列只写“操作审批”，不露内容。
链路：`modelPresentation.js:renderReasoningPicker` → `conversationSelection.js` → `invokeModelNode.js` → `openai.js` 四种请求。规则只在 `src/shared/reasoningLevel.js`。三件事：`features/chat/homeNext.js`。
边界：完成检查、成员和独立复核用自己的档位。服务没说支持哪些档位时不显示开关，模型菜单里写明去“系统 → 模型”点“加载模型列表”。手机同步不带这个选择。Anthropic 连接选高档以上时单次输出上限从 8192 放到 32000，免得思考占满。三件事挂在输入框下面，不把人物往上顶。
验证（云端 Linux）：四种连接各有请求测试，真实页面走 ChatGPT、Responses 和 chat-completions 三种，换档时人物跟着变。直接相关的 135 个测试文件和快查通过。640 到 1728 宽看过截图。
未覆盖：真机 Mac、真实模型、真实服务返回的档位列表。

## 2026-12-25 — 页面留白、标题、控件统一，侧栏只亮一行 · fix/page-layout

用户看过界面清单后说“六块都修”，这是页面排版那一块。
以前：工具与任务页的文字贴着窗口边。技能页每张卡都撑满一屏，中间是大片空白。同级标题有三种字体，还有浏览器默认的灰框、文件框和白箭头。弹窗的确认和取消顺序不一，侧栏同时亮两三行。
现在：内容离边框 20px，卡片按内容高。页面标题 22px，分组 16px，圆角按控件 8、卡片 16、弹窗 22。下拉框一种箭头，只读时显示成文字。计价表单的标签和字段对齐。弹窗按钮按确认、取消、其他排列。长项目名占整行，按钮放到下面；侧栏底部能看到用户名。字不小于 11px，按钮不小于 24px。
决定：界面规范写按钮 36、圆角 10，12-13 的两次改动是 32 和 8，并有测试守着。取改动小的，按钮保持 32，规范已同步。
链路：样式在 `surfaceUnify.css`；侧栏当前行 `readingShell.js`；选文件 `managementActions.js:fileField`；弹窗顺序 `chatFiles.js`、`imageControls.js`、`features/approvals/view.js`。
边界：没有改文案，新增一个“选择文件…”按钮。立绘和模型页顺序没动。iPhone 只重新生成了共用文件。
验证（云端 Linux）：选定的 JS 测试 885 项，880 通过，5 跳过，0 失败，设置浏览器验收、快查、生成物检查通过（run-s2uSa5）。新增 `desktop-ui/e2e/pageLayout.browser.test.js`，在改前的代码上失败，改后通过。看过 1080、1320、1728 宽中文和 1080 宽西班牙语的每一页，还有弹窗和批准卡。
未覆盖：真机 Mac 的 WKWebView，iPhone 真机。

## 2026-12-25 — 四档 Avatar：低档更卡通，最高档更大，星球和光跟着档位，换姿势不闪 · feat/portrait-tier-refinement

用户看过前后对比图后说“十项都做”，这里是 Avatar 的五项。最高档思考时剑在脸前是特意的，没有动。
现在：低档眼睛更圆更大，去掉披肩和衣襟的刺绣和内侧金线，M 标志保留。中档一颗星球，高档两颗，最高档三颗，背后的光和轮廓光逐档变强。最高档的人物按姿势放大两到四成，可以高出画框。对话区宽度够时人物再大约四分之一，不压文字；窄窗口不变。
换姿势或换档时，旧画面留到新图解码完，再用 220 毫秒淡出。中档思考和阅读的图去掉了发丝边缘的灰雾。
顺带修好：减少动态效果时，星球会叠在脸上，现在停在身体两侧。静态图和动态画面用同样的星球数和裁切。
链路：`viewThread.js` 的 `data-tier`、`data-pose` → `conversationPortrait.js:syncConversationPortrait` → `portraitScene.js:sync`、`leave` → `portraitRenderer.js:upload`（`fits`）→ `portraitShaders.js`；静态图在 `chat.css`，对话区尺寸在 `readingShell.css`。
边界：图片由原图修改，尺寸和透明边不变。iPhone 共用 `pose-medium-work.webp`，已用 `npm run build:ios-scene` 更新图和清单，它自己画的人物没改。
验证（云端 Linux）：新增 `portraitTiers.browser.test.js`，改前两项都失败、改后通过。四档三姿势在真页面里逐个看过，用软件渲染；900 到 1728 宽、减少动态效果也看过。直接相关的测试、快查和共享渲染检查通过。
未覆盖：真机 Mac 的显卡和帧率，iPhone 真机。

## 2026-12-25 — 刚回到窗口或刚结束回复时，到点的提醒也马上弹 · fix/reminder-during-reply

“五块都修”里提醒那块（PR #75）漏掉的情况。以前：页面自己查一次运行列表、又没有新变化时，会停 15 秒才重新等消息，这段时间到点的提醒晚弹，最多晚 15 秒。切回 Melo 窗口必然触发，回复结束时有时触发。
现在：查完马上接着等。只有服务对等待请求立刻回“没有变化”时，才隔一段时间再问，避免空转。
链路：`app.js` 的 `focus`、`followAfterRender` → `features/runs/controller.js:refreshRuns` → `read` → `schedule`。
验证（云端 Linux）：控制器测试和真实页面测试各加一条，改前失败、改后通过。回复正在写时到点的三种情形（同一段、下一条、另一段对话）逐个试过，原来就会弹。`npm test -- --files` 选出的测试全部通过。
未覆盖：真机 Mac。

## 2026-12-25 — 菜单完整显示，提醒不再挡住输入框 · fix/menus-and-notices

用户看过界面清单后说“六块都修”，这里是菜单和提醒那块（第 4、5、6、12、13 条和模型菜单里的小字）。
以前：打开运行列表时，提醒落到右下角，盖住发送、通话和模型。1080 宽时语言菜单被窗口切掉，附件、工具和图片选项盖住侧栏。斜杠面板在输入框里撑高，底部出窗口。
现在：所有自己出现的提示排在右上角一列，不碰输入框。运行列表打开时提示排在它左边，两边底色都不透明。提示很多时这一列自己滚动，多条同时出现仍各留一条。
菜单共用一套摆放：和自己的按钮对齐，朝窗口中间展开，不出窗口，放得下就不盖侧栏。语言菜单和斜杠面板也归进来，斜杠面板浮在输入框上方，点别处就收起。
文字：语音识别语言、图片数量和精度显示完整。长文件名、项目名和知识标题用省略号，附件、图片和知识标题悬停看全名。模型菜单最小 11px，底部说明和“管理连接”不用滚动就能看到。
链路：`popoverPlacement.js:placePopover` ← `composerOverlays.js`、`app.js:syncModelPickerPosition`、`controller.js:_positionAgentDropdown`；`feedback.js:noticeCorner` ← `notify`、`keepNotice`、`app.js:showUndoToast` 和转写提示；运行列表 `runs.css`。
边界：窗口窄于 900px 时两列放不下，提示会短暂盖在列表上（Mac 应用最窄 1080）。系统自带的下拉框仍由系统画。
验证（云端 Linux）：新增 `menusAndNotices.browser.test.js`，五种语言量 1080 宽，中文加量 1728 宽，改前失败、改后通过。`npm test -- --files` 选出的 91 个测试文件、快查和设置浏览器验收全部通过。
未覆盖：真机 Mac 的 WKWebView 和系统字体没有看，手机不受影响。

## 2026-12-25 — 对话字号四档都起作用，箭头看得见，用时只显示一次 · fix/chat-area-text-size

用户看过 37 处界面问题后说“六块都修”，这是对话区那一块。
以前：四档字号都是 14px，`surfaceUnify.css` 和 `readingShell.css` 的固定字号盖掉了设置。“回到最新”的箭头和空项目页的文件夹是黑的。用时在回复下和输入框上各显示一遍。“复制链接”插在句子中间。
现在：小 13、标准 14、大 18、更大 20，双方的话、列表、引用、表格和代码一起变，宽窄窗口相同。两个图标用文字颜色，箭头有自己的底。回复完成后用时只在回复下面，进行中仍在输入框上方。“回看任务空间”和上下文字左对齐。“复制链接”在悬停或键盘聚焦时出现在链接上方，没有悬停的设备仍在行内。任务空间没有任务时，0 只在资源账本里出现一次。
链路：设置 → `localSettings.js` 写 `data-melo-text-size` → `localSettings.css` 的 `--melo-chat-size` → `.message-bubble`、代码和表格。用时：`executionPanel.js:paintTiming`。链接：`app.js:renderInlineText` → `linkActions.js`。
边界：没有回复的已结束任务，用时仍在输入框上方。成果页不跟随对话字号，那里的链接同样改成悬停显示。iPhone 共用任务空间，已重新生成场景文件，同样去掉重复的 0。
验证（云端 Linux）：选定的 JS 测试 558 项，553 通过，5 跳过，0 失败，设置浏览器验收、快查、生成物检查通过（run-cqVR7Y）。新增 `desktop-ui/e2e/readingText.browser.test.js`，在改前的代码上两项都失败，改后通过。在 1080、1320、1728 宽的中文和 1080、1728 宽的西班牙语界面看过截图。
未覆盖：真机 Mac 的 WKWebView、iPhone 真机，动画（截图时减少了动态效果）。

## 2026-12-25 — 安卓：长标题有省略号，叫法和 Mac 一致，闹钟页去掉重复按钮 · fix/android-titles-and-names

用户看过界面扫描后说“六块都修”，这是安卓那块。
省略号：对话标题、模型名、Agent 名、导航名和执行卡的步骤名都只占一行，放不下时以省略号结尾。历史列表里的长标题以前会占很多行。
叫法：中枢 → 总览，角色 → Agent，工作区和导航里的资料 → 项目与知识，一条资料 → 知识。以文案线程的统一叫法为准，它没写首页，按 Mac 的“总览”。导出、导入和同步里的“资料”指全部数据，不改。发给模型的提示词和同步协议没动。首页那排按钮放不下时换行。
闹钟页：日程提醒有“关闭”和“关闭提醒”两个按钮，作用相同，只留“关闭提醒”。它们不是漏做的稍后提醒，稍后 5 分钟和 10 分钟本来就有。待办的“完成”保留。
链路：`MainActivity.kt`、`Editors.kt`、`ExecutionCard.kt` 只改文字和显示方式；`AlarmActivity.kt` → `ReminderEngine.action` → `ReminderReceiver`，动作名没变。
验证（云端 Linux）：新增 `scripts/android-interface-copy.test.js` 和快查通过。用 Gradle 自带的 Kotlin 编译器对比改动前后，没有语法错误，多出的只是缺少 Android 库的提示。
未覆盖：没有 Android SDK，没有构建。模拟器测试里的旧叫法已改，没有运行。真机没看。多语言和用户消息的 Markdown 不在这次范围。

## 2026-12-25 — iPhone 按钮好点，删除和归档分开，小字跟随系统字号 · fix/ios-touch-and-headings

用户看过界面扫描后说“六块都修”，这是 iPhone 那块。
以前：通话的打断、静音、挂断等按钮只有 32 到 40pt，而且最小高度写在按钮外面，留了空白但点不到。“删除项目”紧贴在“归档项目”上方。最小的字固定 9、10pt。小标题全是英文。
现在：这些按钮和同样写法的几处都有 44pt 的点击区，文字和图标大小不变，统一用 `MeloForm.swift:touchTarget`。“删除项目”移到归档下面，中间有分隔线，红字加图标，仍要再确认一次。9、10pt 改用系统的 caption2，默认 11pt，跟随系统字号。
小标题改成上一级的名称（“工作空间”“项目”），用已有词条，五种语言都有。直接翻译会和下面的大标题重复。页脚写 “Melo · iPhone”。
链路：样式和字号入口 `MeloForm.swift`、`ios/scripts/sync-theme.py` → `MeloTheme.swift`；小标题 `ContentView.swift:PageHeading`。没有改动任何数据或操作，删除仍走 `ChatStore.deleteProject`。
验证（云端 Linux）：新增 `scripts/ios-interface-layout.test.js`，在旧代码上失败，现在通过。翻译、生成物和快查通过。
未覆盖：没有 Swift，全部没编译。真机上的点击、最大字号和五种语言的排版没看。清单以外的小按钮没改。

## 2026-12-25 — iPhone 通知补全，开关合成一个 · fix/iphone-reply-notifications

用户看过通知和后台的扫描后说“五块都修”，这是 iPhone 通知这一块，接在后台回复之后。
以前：只有回复完成才通知，文字总是中文，点了只打开 Melo，旧通知越积越多。开通知要开两处，系统不允许时连文字大小也存不了。
现在：离开后完成、中断、失败、等确认都通知，锁屏不显示对话内容，文字跟界面语言走。点通知进那段对话，Melo 没在运行也一样。同一段对话只留最新一条，看过、回答或接着回复后收走。
开关只有一个，在“通用与外观”和“权限与文件”里是同一个，打开时直接申请系统权限。系统不允许就说明并给出设置入口，允许后回来自动开启，不影响其他设置。
决定：以前在“权限与文件”里点过允许、又没在 Melo 里关过的，算已开启。离开时卡片已经开着，也通知一次。点通知会重新打开那段对话，盖在上面的页面会关掉。
回到 Melo 时的自动同步失败不再弹框，只写在对话列表和设置的同步状态里。手动同步照旧弹框。
链路：`ChatStore.notify` → `ReplyNotices.post` → `ReplyNotifier.receive` → `SystemNoticeCenter`；点击 → `ReplyNotifier.opened` → `ContentView.openNotice`；看到对话 → `ChatView.noticeSeen` → `withdraw`。
验证（云端 Linux）：直接相关的 JS 测试、快查、翻译和生成物检查通过。新增 `ReplyNotifierTests`，规则改写成 Python 后同一组情形通过。
未覆盖：没有 Swift，全部 Swift 代码和测试没编译、没运行。真机上的系统提示、锁屏、冷启动点通知未试。图标数字没加。

## 2026-12-25 — 安卓：提醒晚到也发，回复做完会通知，通知看过就收走 · fix/android-reminders-notifications

用户看过通知和切后台的 11 个 bug 后说“五块都修”，这里是安卓那块（第 3、8、10 个、第 7 个的安卓部分和常驻通知计数）。
提醒：以前晚到超过 2 分钟就记成“已错过”，从不显示。现在排过的提醒一直留着，直到送达一次，晚到的写明原定时间，关机几天后开机也补发。关联事项改名照发，完成、删除、改时间就不发。创建时时间已过的不发。入口 `ReminderEngine.kt:schedule`、`unseen`，去重在 `OrganizerRepository.kt:claim`。
几个晚到的闹钟式提醒同时响时，被接替的留成普通通知。日程结束后才送达的通知不再被随后的核对收走。没开精准闹钟时，设提醒的页面和提醒设置都写明可能晚到。
回复：普通回复在后台完成或失败都通知，`ChatEngine.kt:announce` → `PhoneResult.kt:due`、`show`。正看着这段对话、桌宠自己会说、Melo 在前台已弹出失败对话框时不通知。系统到时停下的回复和超时，以前记成用户取消，现在记成没有完成并通知。
收走：对话一到前台就收走它的通知，不管从哪里打开（`MainActivity.kt` → `PhoneResult.seen`）。待办和日程提醒不收，等用户处理。转屏和从最近任务返回时不再重读旧的打开请求。
数字：Android 建好通知类别后就不许改角标设置，删掉再建同名的也会恢复原样，所以“正在回复”和“桌宠”换了新类别，沿用用户原来的重要程度，旧类别删除（`OngoingNotice.kt`）。
边界：到时间的瞬间进程被杀，仍记为已错过。系统最多排 64 项，更早的先送。强制停止后要重新打开 Melo 才补发。
验证（云端 Linux）：没有 Android SDK，不能构建。用 Gradle 自带的 Kotlin 2.0.21 加手写的 Android 替身，编译了提醒、回复和通知的主要文件，`MainActivity.kt` 只编译了改动的片段，14 项 JVM 测试通过。
未覆盖：真正的 Android 构建、Lint、模拟器和真机。新写的模拟器测试 `NotificationFlowTest`、`OrganizerFlowTest` 的晚到用例没有运行过，桌面数字要在手机上看。

## 2026-12-25 — iPhone 切走后回复不断，灵动岛合成一个 · feat/iphone-background-replies

用户看过通知和后台的扫描后说“五块都修”，这是 iPhone 后台这一块。
以前：长回复在后台很少报进度，容易被系统停掉，回来要手动点“继续任务”。几段回复各有一个灵动岛。
现在：收到模型数据、步骤和工具有进展就报进度，不用定时器。被停后回到 Melo 自动接着写，沿用原 runID，已完成的工具不重做。几段回复共用一个系统任务，设置里可以关掉灵动岛。
决定：iOS 不区分“用户在灵动岛停止”和“系统到期”，两种都当暂停，回来自动续行，因为不丢进度，回来后也能马上停止。同一段回复最多自动续行 3 次。等确认时被停的写操作没有执行过，续行后重新问。
链路：`Network.swift` / `ChatGPTAccount.swift` 读取循环 → `ReplyActivity` → `ReplyBackgroundLifetime.advance` → `SharedReplyBackground` → `IOSReplyBackground`；到期 → `ChatStore.pauseReply` → `becameActive` → `resumeOnReturn`。通知统一从 `ReplyNotices.post` 出去，内容由通知那一块接。
验证（云端 Linux）：选中的 6 个 JS 测试文件、语法、链接、翻译、生成物检查全部通过。`ReplyBackgroundTests` 新增了共用、到期、拒绝和进度，状态机逐行改写成 Python 后，同一组断言全部通过。
未覆盖：没有 Swift，全部 Swift 代码和测试都没编译、没运行。真机后台时长、灵动岛、锁屏、真实模型未试。图片接口等待时没有数据可报。细节见[记录](docs/iphone-background-continuation-20261104.md)。

## 2026-12-25 — 提醒到点就弹，几件事一起结束也不漏 · fix/desktop-reminder-notices

用户看过通知扫描的 11 个 bug 后说“五块都修”，这里是桌面服务和页面的两个（2、9），Mac 壳另开一个 PR。
以前：“提醒我”到点只往对话里加一条消息，没有通知，开着的窗口要刷新才看得到。几个任务一起结束时，页面只留最后一条 3 秒。
现在：提醒进入和任务相同的通知，页面立刻显示。每件事各有一条提示，人回到窗口前才开始计时。没看过的对话留在顶栏，打开才消失。
链路：`scheduler.js:arm` → `delivery.js` → `liveRuns.js:announce` → `/api/runs`（`notices`、`unread`）→ `features/runs/controller.js` → `feedback.js:notify(keep)`；看过后 `POST /api/runs/seen`。壳读同一份 `notices`。
决定：提醒的 `runId` 用 `reminder_` 加提醒编号，旧版壳照样能解码。消息第一次写进对话时才通知，写完就被强杀的那一瞬间宁可不补，也不重复。
顺带修了：没有登记的任务会被页面当成“自己已经显示过”而不提示；窄屏上任务列表超出左边。
验证（云端 Linux）：新测试放到旧代码上失败，新代码上通过。直接相关的测试和页面流程共 941 项，938 项通过、3 项按平台跳过，快查 9 项通过。浏览器里看过宽屏和窄屏。
未覆盖：真实 Mac 上的系统通知，由 Mac 壳的 PR 验证。没看过的标记只在内存里，退出 Melo 后不保留。iPhone 和 Android 不走这条链路。

## 2026-12-25 — Mac 应用的通知不漏、不留旧的 · fix/mac-shell-notifications

用户看过通知和切后台的检查结果后说“五块都修”，这是其中的 Mac 外壳一块。
以前：确认卡出现时 Melo 在眼前，切走后就不再提醒。答完了，“在等你确认”还留在通知中心。只切应用、不关窗口的人从来不会被问通知权限。只剩提醒或定时任务时关窗口，默认会退出，到点的事就晚了。
现在：离开时还没答的确认补发一次。答完或看过对话就收回旧通知，同一任务只留最新的一条。第一次离开而又有事在做或要到点时问一次权限，不再重复问。
关窗口的默认值改为“自动”：还有提醒或定时任务要到点就留在 Dock，否则退出。设置里选过“退出 Melo”或“保持后台运行”的不受影响，三种都能选回来。
链路：`main.swift:windowLeft / windowShouldClose` → `RunMonitor.swift:tell / windowLeft / somethingIsPlanned` → `/api/runs`、新增的 `GET /api/scheduled-tasks/pending` → `scheduler.js:plannedCount`。
决定：Mac 图标仍不显示数字。没问到结果（服务没回应）时关窗口按以前的做法退出。Command + Q 仍是退出，不因提醒而多问。
验证（云端 Linux）：直接相关的 35 个测试文件通过（143 项，另有 6 项按平台跳过），快查通过。设置页在真实页面上看过宽窄两种和中英文。判断逻辑另用同样写法的 JavaScript 接真实登记跑通了 Mac 测试的全部步骤。
未覆盖：Swift 没有在这里编译，`native-shutdown.test.js` 里新增的离开、收回和没有 runId 的通知这几步只能在 Mac 上跑。真机要看的是权限询问、通知收回、关窗口留在 Dock，步骤在[文档](docs/background-runs-20261225.md)第 5、7、9、10 条。

## 2026-12-25 — 高风险的回答先经独立复核 · feat/high-risk-independent-review

用户要求“加上这个升级机制”的第二部分：风险高时，回答前多派一个子 Agent 独立复核，紧急时先提醒求助再复核。
现在：交付时 `turn.risk.level` 为高，就由一个只读的复核成员判断。它只看目标、需要的对话、证据和回答，看不到主 Agent 的思路。没过就退回改，共用原有的两次上限。
复核跑不了（报错、超时、预算不够）时，回答照样交付，上方写明没有经过独立复核。风险在普通核对时才发现，会补一次复核。团队的高风险结果交给主 Agent 整理后再复核。
紧急：主 Agent 或复核成员认为可能有紧急危险，先显示求助提醒，Telegram 和 Discord 会先单独发出。任务空间显示“复核成员”和结果。
次数：复核代替本来的核对，有工具的回答不多请求。本来不用核对的回答多 1 次。每次退回多一次重写和一次复核，最多退回两次。复核失败或核对时才升级，也多 1 次。同一高风险话题里的追问都会复核，单纯的致谢或应答除外。普通任务不变。
链路：`invokeModelNode` → `goal.js:goalCandidate(independentReview)` → `execution/independentReview.js:runIndependentReview` → `goal.js:reviewGoal` → `goalReply`（提醒放在回答上方）。
决定：关键词表没动。复核通过不等于批准，命令照样等批准。`riskEscalation.http.test.js` 有一条断言改了：核对时升为高风险后，现在多一次复核。
验证（云端 Linux）：快速档选中的 227 个测试文件全部通过，另有 4 项按平台跳过，包括真实服务、任务空间页面和设置页面的浏览器测试。流程测试在 `independentReview.graph.test.js`：通过、退回、跑不了、中途升级、追问、致谢、紧急、普通任务。
未覆盖：真实模型的复核质量和紧急判断，真实 Mac。iPhone 和 Android 没接复核，共用核心的生成文件已更新，没有编译。

## 2026-12-25 — 任务做到一半发现严重就升级 · feat/risk-escalation

用户问“聊到某一步会不会判断出高风险再升级”，看过说明后要求“加上这个升级机制”。这是第一部分：风险只升不降。回答前的独立复核是另一个 PR。
以前：风险只在每条消息开头按关键词判一次，追问里没有那些词就变回普通。
现在：同一话题里只升不降，话题用对话分隔线的同一套规则，换话题重新算，回到旧话题恢复。中途有三个来源能升：用户补充的话、主 Agent 调用 `raise_risk`、交付前本来就有的核对多答一个字段。
新词看着像换话题、其实是同一件事时，主 Agent 会收到一句提醒，由它判断要不要升。普通任务不多请求模型。升级不给任何权限，批准照旧。
链路：`intentRouter.js:classifyLocalRequest` → `riskLevel.js:topicRisk`；`prepareNode` / `invokeModelNode` / `goal.js:reviewGoal` → `turnRisk.js`（唯一写入处，交付时读 `turn.risk.level`）→ 用户消息的 `metadata.risk`、任务空间的“按高风险处理”。
决定：关键词表和单条消息的判断没动。没有用网页或工具结果里的词判风险，普通网页也常有那些词。窗口很小的本机模型不给 `raise_risk`，否则会挤掉对话摘要。
验证（云端 Linux）：直接相关的 161 个测试文件 2038 项通过，快查通过。端到端用真实服务：普通开头，中途升级，重启后追问仍是高风险，换话题恢复普通，命令照样等批准。在真实页面上看过任务空间。
未覆盖：真实模型会不会及时调用 `raise_risk`，真实 Mac。iPhone 只有“同一话题沿用”（共用核心），中途升级没接，也没编译。Android 本来就没有风险判断。

## 2026-12-25 — 退出、崩溃和小模型的四个 bug · fix/exit-crash-records

用户看过扫描出的 10 个 bug，说“都修”，这里是其中四个（5、8、9、10）。
崩溃：会改动东西的调用开始前，先往本轮的 `<runId>.tools.jsonl` 记一行（约 0.03 毫秒）。重启时 `server.js` → `taskRunLifecycle.js:recoverInterruptedRuns` 把有结果的列为已执行，开始了但没结果的列为“可能已执行”，写进对话，下一轮模型能看到。关闭这一轮和补记录在同一次写入里，重复恢复不会多记，也不会自己重做。
退出：退出记为“已中断”，记录、任务和页面一致。只在等批准的调用列为“没有执行”（`executor.js`、`toolTraceReplay.js`）。文件工具改为批准以后才算开始。
等 4 秒：`src/http/connectionDrain.js` 在每条连接写完最后一个回复后立即关闭。Node 自带的关闭还会切断已经写完、仍在发送的大回复，这里一并避免。
小模型：`skillExecutor.js` 按实际运行的模型取上限，同一个例子从 22,869 降到 16,000 以内。
共享契约只加了 `toolTrace` 的几句文字，iPhone 和 Android 的生成文件已更新，行为没有变，没有在手机上编译。
验证（云端 Linux）：新测试放到旧代码上都失败，新代码上通过。并入最新 master 后，直接相关的测试和两个页面流程共 803 项通过、2 项按平台跳过，快查 9 项通过。端到端 `interruptedRun.http.test.js` 在命令运行中强杀 Melo，重启两次，再核对下一轮发给模型的内容。
未覆盖：真实 Mac 和真实模型。断电时最后一行可能没落盘。成员自己运行的命令不单独列出，只列出那次委派，正常退出时也是这样。

## 2026-12-25 — 定时任务不再误停、不再互相堵住 · fix/scheduled-task-stops

用户看过智能体逻辑扫描的 10 个问题后要求“都修”，这是其中两个。
误停：批准过的命令往自己的输出文件里写，第二次运行就因为“文件变了”停下。现在只往里写的文件不核对，规则在新的 `commandOutputs.js`。
堵住：任务的对话里有没回答的卡片时，到点的运行占着名额等，两个就堵住全部。现在先看对话是否空着，忙时不认领、不占名额，空出来补一次。
链路：`fileSafetyGate.js:requestBashOp` → `unattended.js:permits` → `commandInputs.js`；`scheduledTasks.js:look` → `unattendedRun.js:perform` → `turnScheduler.js:holdChat` → `sendChatMessage`；页面读 `/api/scheduled-tasks` 的 `waitsForChat`。
决定：看不准就照旧核对并停下。没有采用“运行成功就接受新内容”，因为别的步骤也可能改过文件。手动运行遇到对话正忙时直接说明，不排队。
测试：两边都有，日志变长照常运行，脚本变了仍停下。端到端用真实服务：两张卡片开着，第三个任务准点运行，回答后各补一次。新测试在旧代码上失败。
验证（云端 Linux）：选中的 760 项 758 过、2 跳过，设置浏览器验收通过；并入最新 master 后相关 421 项 419 过、2 跳过。
未覆盖：真实模型、macOS。命令自己写又自己读的文件仍会让下一次停下。
## 2026-12-25 — 批准卡片显示完整命令，拒绝过的不再问 · fix/approval-card-and-refusals

用户看过问题清单后要求“都修”，这是批准卡片和重复询问两条。
原因：`fileSafetyGate.js` 只把命令的前 4000 个字符交给卡片，没有任何标记，批准后整条都会执行。拒绝记录按成员各自的预算保存，所以成员被拒绝的命令，主 Agent 会再问一次。
现在：命令、写入的内容和替换内容全文交给卡片，中间不设上限。卡片写明行数和字符数，长行换行，框内滚动，页面重绘不丢位置。覆盖文件只列有变化的行，旧内容超过 2 万字符时标明少显示了多少。
拒绝在同一次任务里对所有成员有效，挂在成员共用的 `turnEffects` 上，同时问出的同一条也一起关掉。批准仍然只给提问的那个成员。任务结束或用户补充新的话以后可以再问。
同处的两个错：以前两条前 4000 字符相同的命令算同一次拒绝；拒绝一次移动会把同一任务里所有移动都拒绝。现在都按完整内容区分。
链路：`bashTool` / `fileWriteTool` / `fileEditTool` → `fileSafetyGate.js:_prompt` → `tool_permission` 事件 → 桌面页面 `app.js:_fileSafetyBody`（Mac 应用用同一页面）和桌宠 `dialog.js` → `/api/tools/permission-response`。Telegram、Discord、命令行和定时任务没有批准卡片，照旧不执行；定时任务待处理列表里截短的命令补上省略号，仍然不能在那里批准。
验证：云端 Linux，并入最新 master 后相关测试 93 个文件 1202 项通过、2 项在 Linux 上跳过，其中页面流程在 420 像素宽的窗口里把长命令滚动到最后一行再批准，成员被拒后主 Agent 不再问的流程对真实服务运行。新测试在改动前都失败。桌宠皮肤 2 项测试因缺素材在云端跑不了。
未覆盖：没有在 Mac 上打开过 Melo.app 和桌宠窗口，没有用真实模型。iPhone 和 Android 没有命令批准卡片，未改。

## 2026-12-25 — 校正时间和合盖不再误停任务 · fix/run-clock

用户对排查出的 10 个问题回复“都修”，这是第 3 和第 7 个，都在运行计时上。
第 3 个：等批准时系统时间被校正，事情做完了，回复却报 “Host clock must be monotonic”。预算按日期计时，AgentCore 按机器时钟计时再减去按日期算的等待时间，两边一错开就倒退。
第 7 个：合盖睡眠算进 30 分钟上限（`runBudget`）和单条命令的上限，醒来就停。
链路：`runBudget.js:createRunBudget` → `userWait.js:runClock` → 预算、`runDeadline`、`setRunTimeout`（工具、成员、团队）、`reducerClock`（AgentCore）。桌面所有入口创建的预算都用这一个时钟，它不倒退，等用户和睡眠时停住。
决定：macOS 的机器时钟包含睡眠，换时钟不够。`sleepWatch.js` 用单独线程每 2 秒记一次，间隔 10 秒以上当作睡眠。主线程忙时另一个线程照常记，所以忙不会被当成睡眠。每次记录至少算 2 秒，线程没了就照常计时，时限总会到。
授权的有效期仍按真实日期算（`dateOf`）。没改 `shared/`，手机两端不受影响。
测试：两个复现改成真实服务的流程测试，修前都失败，修后通过。另把一个进程真的暂停再恢复，并让另一个进程的主线程一直忙，确认前者算睡眠、后者不算。
发现未改：睡醒时正在等模型回复，连接会断，这一轮以请求失败结束。网页类工具自己的短时限在睡醒时也会到，模型会收到失败再继续。
验证（云端 Linux）：直接相关的 98 个测试文件 910 项通过，2 项跳过，合并前快查 9 项通过。
未覆盖：真实 Mac 合盖、真实模型。[规则与试法](docs/background-runs-20261225.md)。

## 2026-12-25 — 修掉测试误报，失败写出实际值 · fix/flaky-tests

用户从测试优化清单里要求“六条都做”，这是第五条。12 月 24 日以来 22 次报红里有 8 次被记为误报，其中 6 处没修。
有一处是真问题：设置表单的按钮每次后台刷新都被换掉，按下和松开之间赶上刷新，这次点击就丢了。`settingsEdit.js:decorate` 改为沿用原按钮（`paintEditActions`），换了表单才重建。影响智能体、连接器、项目等共用这层的表单。
RunMonitor 那条不是启动慢：它没等应用看到第二个任务就关服务，最后一步一直没真的检查到。现在按顺序等每一行输出。
其余：并发上限等四个都在运行才放行；请求间隔用受控时钟；项目页等请求完成，不等 200 毫秒；PDF 和浏览器会话测试用 `npm ci` 装好的 `@playwright/cli`（新的开发依赖，版本与产品固定的一致），不再现场下载；iPhone 输入前确认焦点。顺手修了同类的 `orchestratorAbort`（下载测试卡 200 毫秒）。
失败行现在带期望值和实际值（`test-tap-summary.js:comparedValues`），双引号写法的错误信息以前会丢，也补上了。
删掉 12 条只读源码文字的测试，删前改坏对应代码，确认真实流程会报错。改坏后没有别的测试报错的都留下。没有给失败测试加自动重试。
验证（云端 Linux）：相关测试 32 个文件 289 项通过，修过的测试加压力各重复 18 至 30 次全过，设置浏览器验收通过。RunMonitor 在 Linux 上用替身程序对照：旧写法 12 次全红，新写法 12 次全过。
未覆盖：Swift 和 iPhone 的改动没有在 Mac 上运行，看 GitHub 的结果。产品首次使用时两个浏览器会话同时下载 CLI 仍可能互相影响，没有改。

## 2026-12-25 — 装好以后在真 Mac 上自己走一遍 · feat/check-installed-app

用户选了测试优化清单的六条，这是第六条。关窗口继续跑和沙箱卡片此前没有在真实窗口上测过，只有手动步骤。
行为：`npm run check:installed` 打开一个用临时资料、临时端口和本机假模型的 Melo，走 8 步窗口流程和 3 步沙箱流程，用中文写明哪步没过，结束或失败都清理。通知留给用户看一眼。
链路：`check-installed-app.js` → `installedApp/shell.js` 启动装好的 Melo → `driver.m` 从里面按关闭、重新打开、退出 → 页面 → `/api/runs`、磁盘上的文件和进程。退出由 `main.swift:applicationShouldTerminate`、`ProcessShutdown.swift` 生效，拦截由 `commandSandbox.js` 生效。
决定：不给产品加测试入口。脚本现场编译一个小库，只加载进它自己启动的那个 Melo，所以不需要辅助功能权限。环境变量按名单放行，偏好用启动参数覆盖，不写进用户的设置。
试跑：在 GitHub 的 Mac 上试过一次，抓到并修好一处编译错误，第二次在排队，按现行规则不等。完整流程没有在任何 Mac 上走完过。
测试：Linux 上同一套步骤用浏览器页面代替窗口，对真实服务和真实 bubblewrap 沙箱通过。
发现未改：退出时被停的任务，记录是“中断”，页面写的是“已取消”。
未覆盖：用户自己的 Mac、系统通知、真实模型、桌宠、休眠。[步骤](docs/background-runs-20261225.md)。

## 2026-12-25 — 云端能跑浏览器测试 · feat/cloud-test-browser

用户从测试优化清单里要求“六条都做”，这是第四条。12 月 24 日以来有 5 次页面问题合并前没测到，因为云端没有 Chrome，Playwright 的下载站在那里也打不开。
安装：`scripts/install-test-browser.js` 从 npm 取固定版本并核对校验和的 `@sparticuz/chromium`（MIT，内含 BSD 的 Chromium），只解开文件，不运行包里的代码。下载约 76 MB，放进用户缓存目录，不进依赖、锁文件和应用。
链路：`run-test-pool.js` / `verify-daily.js` → `testChrome.js:findTestBrowser`（`MELO_TEST_CHROME` → 本机 Chrome → 装好的测试浏览器）→ `launchTestChrome`。`galaxyBackdrop` 原来自己启动 Chrome，改走同一入口。
没有浏览器时，浏览器测试和设置验收不启动，终端和 `summary.json` 写明“没跑”，不算通过也不算失败，提交前审查也不当作完整结果。GitHub 上没有浏览器仍然报错。
决定：Linux 没有 UTF-8 语言设置时由启动器补上，否则中文下载文件名会变成 `download`。
验证（云端 Linux，4 核）：34 个浏览器测试文件 42 项全过，约 92 秒，设置浏览器验收通过。直接相关的脚本测试 89 项通过，没有浏览器和模拟 GitHub 缺浏览器两种情形都实际跑过。
未覆盖：没有在 Mac 上运行。ARM 的 Linux 不支持。

## 2026-12-25 — GitHub 检查提速、合并后不重跑 · ci/faster-mac-no-repeat

用户问测试还能怎么优化，选了“六条都做”，这是第 1、2 条。没人再等 CI，它只在合并后尽快报问题。
Mac：Swift 测试组由一次编一组改为三组，壳测试和文件安全的 macOS 部分排到 Swift 前面并进同一个 job，少排一次 Mac。测试失败也保存编译缓存。
不重跑：PR 运行留下“文件树 + 选中内容”的记号，master 对得上并且那几个 job 全绿才跳过，还在跑就等，其余情况照常跑。Mac 的 Swift 在 master 仍跑，给后面的 PR 存缓存。
补上一处漏检：master 的运行以前会被下一次合并取消，而下一次只查自己的改动，12-25 的 4371bab8 就这样没查完。现在 master 每次都跑完，只有 PR 已在 Mac 上通过、仅为存缓存的那一次会让位给更新的合并。
链路：`.github/workflows/*.yml` → `scripts/ci-test-plan.js` 的 `plan`（记号）、`reuse`（`findTestedRun`）、`shell`、`swift`。没有减少任何测试，权限仍是 `contents: read`。
验证：`scripts/ci-test-plan.test.js` 等直接相关测试与工作流语法检查在本地通过，查询逻辑对真实运行记录试过一次。工作流本身只能在 GitHub 上验证，用时以合并后的首次运行为准。[规则](docs/testing-workflow.md)。

## 2026-12-25 — 合并前快查，规则不再让人等 CI · chore/quick-checks-no-ci-wait

用户说“别等github机器了”，并从测试优化清单里要求“六条都做”，这是第三条。
规则：原来写“平台缺项交本机或 CI 补验”，会被当成等待的理由。现在本机跑不了的在 PR 和汇报里列为未验，不阻挡合并。规范、AGENTS、检测规则和测试命令的输出已统一。GitHub 检查照常开着。
快查：`verify-daily.js` 带 `--files` 时 → `test-stages.js` 的“合并前快查” → `check-quick.js`，并行查审计清单有没有增加、8 个生成文件有没有过期，失败时写出位置和修法。计划扩大到全部时单独运行 `node scripts/check-quick.js`。
审计脚本加 `--check` 时会列出新增命中的文件和行，CI 日志同样受益。
验证（云端 Linux）：直接相关的 8 个脚本测试文件 60 项通过，快查约 1.4 秒。拿 #57 的合并提交试，能报出当时的审计错误。
未覆盖：没有在 Mac 上运行。`--base` 和 `--all` 不加快查，由 CI 的审计和生成物检查负责。

## 2026-12-25 — 后台长任务：关窗口不停止 · feat/background-runs

用户同意开始第二批（“四件都做”），这是 B2。此前窗口断开就中止任务，桌面版关窗口会直接退出 Melo。
现在服务持有任务，窗口只显示。关窗口继续跑，重新打开接着看，顶栏列出全部任务并可停止，最多同时 5 个，完成或等确认时发 macOS 通知。
链路：`chatRoutes.js` → `liveChatRun.js:startChatRun` → `liveRuns.js` 登记，窗口经 `runStream.js` 跟随；停止走 `/api/runs/stop`；Mac 壳由 `RunMonitor.swift` 长轮询，决定通知、关窗口和退出时怎么做。到点运行的定时任务走 `unattendedRun.js`，用同一份登记，所以也在列表里、能停、会通知。
等用户确认时不过期、不自己同意，`userWait.js` 暂停这一轮的时钟。没有登记的入口仍是 120 秒。
退出先问，再停下全部任务并写完记录才放开数据目录，记为已中断，不自动重做。重启后继续留给 B3。
跨端：桌宠的停止同步改为通知服务。iPhone、Android 有自己的对话执行，未改。`shared/agent/` 未改。
测试（云端 Linux，已并入 #56 至 #59，含真实 bubblewrap 沙箱）：直接相关的服务、界面、脚本测试 2,015 项通过，其余按平台跳过。其中端到端 `src/http/backgroundRun.http.test.js` 用真实服务验证关窗口、接回、等确认、停止和退出。浏览器端到端 `desktop-ui/e2e/backgroundRun.browser.test.js` 也通过，并修好了一处列表把刚结束的任务当成在运行的问题。Swift 编译本机跑不了，由 PR 检查运行。
未覆盖：macOS 上的关窗口、通知、退出询问和休眠，需要按文档在真机上试。[行为、链路、边界与步骤](docs/background-runs-20261225.md)。

## 2026-12-25 — 定时任务：到时间真的去做 · feat/scheduled-tasks

用户同意做第二批（“四件都做”），这是三点修改方案的 B1，接在 12-24 的后台任务底座上。支持一次、每天、每周和固定间隔，按用户的时区算。
行为：在对话里说要做什么，用户在卡片上同意后才保存。错过的只补一次，连续 3 次失败自动暂停，当天额度用完推到第二天。Melo 关着时不运行。
链路：`scheduledTaskTool.js` → `permissions.js:requestTaskScopeApproval`（卡片，不留规则）→ `scheduledTasks.js:add` 存进 `reminders.json`。到点由 `scheduledTasks.js` → `unattendedRun.js:run` → `taskRecord.js:claimDueRun` 认领并同时写好下一次时间，再走普通聊天流程。
页面在自定义 → 定时任务，`features/schedules/` → `/api/scheduled-tasks` → `scheduledTasks.js`。继续、现在运行和允许命令只在页面上，模型碰不到。无人在场的运行拿不到定时工具。
决定：重启打断的运行仍等用户，不自动重跑（沿用底座）。失败不重试、不换模型，不在这次范围。运行时长、系统通知和“正在进行”的清单归后台长任务那一片。
提示词：16K 窗口的本地模型几乎没有余量，新工具的说明会把对话摘要挤掉，所以新说明写得很短，提醒工具的说明也缩短并去掉两个不用的字段。
并入系统沙箱后：批准过的命令被沙箱拦下时，运行停下等用户，不在沙箱外重跑，页面不给允许按钮，改为说明怎么办。两边的工具说明合起来又超出 16K 窗口，删掉了 `file_delete`、`file_move`、`grep` 说明里只讲内部实现的句子。
测试：直接相关的 1442 条（已并入 #56、#57、#59）在本地通过，含真实 bubblewrap 沙箱。`scheduledTasks.http.test.js` 启动真实服务并拨动时钟：同意后保存，到点真的写出文件并留下记录，运行中强制结束进程再启动没有跑第二次。`scheduledTasks.test.js` 用假时钟测补跑、连续失败、当天额度和同时运行的上限。页面和卡片的浏览器流程 `desktop-ui/e2e/scheduledTask.browser.test.js` 在 PR 的 CI 通过（并入沙箱之前的提交）。
未覆盖：真实模型、macOS 与 Mac 睡眠唤醒、手机上直接创建。[规则与边界](docs/unattended-tasks-20261224.md)。

## 2026-12-25 — 命令在系统沙箱里运行 · feat/command-sandbox

三点修改方案的 A5，用户要求“四件都做”。此前命令批准后就有账号的全部权限，还能读到 `config.json` 里的密钥。
规则：只能写工作文件夹、临时目录和工具缓存；存放密钥和登录信息的位置、MELO_HOME 不能读写。默认打开，可在「高级 → 运行行为」关闭。
链路：`bashTool.js` 批准后 → `commandSandbox.js` 生成规则并选 `sandbox-exec` 或 `bwrap` → 失败且报错对得上规则时，`fileSafetyGate.js` 发 `bash_outside_sandbox` 卡片 → 同意后在沙箱外从头再运行一次。审批队列的固定命令走 `workspaceMutations.js:runLocalCommand`，也在沙箱里，不能放行。
决定：放行只管一次，不能记住。没人在场时不放行，记入等待。命令自己成功时不重跑，只告诉模型哪里被拦。没有可用的沙箱时照旧运行，并在卡片和设置页写明。
bash 工具多了参数 `outside_sandbox`，严格格式下必须出现，因此改了两条旧用例的假参数。CI 的 Linux 任务加装 bubblewrap。
验证（云端 Linux，bubblewrap 0.9）：直接相关的 116 个测试文件通过，端到端流程在真实浏览器里通过。git、npm、Python、Go、C 编译在沙箱里照常工作。
GitHub 的 macOS 机器上 `file-safety` 也通过，拦截、放行和内部构建都实际执行。
未覆盖：用户的 Mac 上没试过。自带沙箱的构建工具（如 Swift 包）和 Docker 会被拦，要单次放行。报错不写原因的命令不会自动弹卡片。[规则与边界](docs/runtime-configuration.md)。

## 2026-12-25 — 意图判断默认走模型 · feat/intent-model-default

改造方案的 C2 和 C3。用户指出意图“没有改对”，因为默认还是旧规则，要求四件都做，这是第一件。
行为：检索、限制、授权、续做、交付五类默认由模型判断，前提是读取模型评测过（ChatGPT 连接上的 `gpt-6-luna`）。其他连接默认不变。任务类型、技能、记忆未达标，不动。用户选过的保持原样。
设了用量上限的连接也读，请求按估算占额度，中断时按估算入账，不再把连接卡住。回复中途补充的话也由模型读，限制当场生效。
链路：`modes.js:measuredReader` → `turnReading.js:turnModes` → 各家族；补充 → `supplements.js:startReading` → `supplementReading.js` → 本轮限制、`turnToolPolicy.js:amend`、`goal.js:amendedReading`；用量 → `usageLedger.js:beginUsage`。
边界：权限、审批、命令白名单、网址安全和打码仍是固定规则。规则和模型读出的限制取并集。没有答复时改回旧规则，限制或授权没读出来先问用户。
顺带修正：默认打开后几乎每轮都带“生图先问”，它会让没用上的补充不再自动接着发，已不算作用户的限制。
验证：快速档选中 2298 个 JS 测试，2257 个通过，40 个浏览器测试因云端没有 Chrome 无法启动，交给 CI，1 个跳过。端到端 `modelDefault.http.test.js` 用同一要求的多种说法验证拦住和放行，拿掉中途补充的读取后会变红。三个测试文件的模拟回复不是合格的解读，改为明确指定旧规则。
合并后审计检查变红：评测过的模型名写进了共享契约，触犯“模型名只留在目录模块”的规则。已挪到 `providerDefaults.js` 的 `auxiliary.measuredInterpreters`，行为不变。
未验：真实模型读中途补充、真实界面、其他连接、手机真机（未接入）。[开关、边界与评测](docs/interpretation-20261222.md)。

## 2026-12-25 — 修好依赖里的已知漏洞 · fix/dependency-vulnerabilities

承接 A4 扫描报出的 28 个包（主锁文件 25、桌宠 3，严重 2、高危 12）。升级后两份锁文件重扫都是 0，每周扫描应转绿。
直接依赖：sharp 0.35、jsdom 29、@mozilla/readability 0.6、ajv 8.20、discord.js 14.28、node-gyp 13.2，桌宠 Electron 37 → 45.8.2。其余随锁文件更新。exceljs 停在 4.4.0，没有修好的版本，所以用 `overrides` 换掉它带的 unzipper 和 uuid。
Node 最低版本由 22.13 提高到 22.22.2（或 24.15、26）：tar 7 没有修复版，tar 8 只能配 node-gyp 13.2，后者在 22.13 上实测编译失败。CI 用的就是 22.22.2。
Electron 42 起安装时不再下载程序本体，`install:desktop-pet` 因此多一步 `electron/install.js`，否则 `bundle-desktop-pet.js` 会报缺少 Electron。Electron 45 最低 macOS 13，与 Melo 相同。
链路：图片经 `media/visionInputs.js`、`images/`、`savedImages.js` 用 sharp；网页经 `fetchUrlTool.js`、`linkExtractor.js` 用 jsdom 与 readability；表格经 `xlsxGenerate.js` 用 exceljs；安装时 `postinstall` 用 node-gyp 编译 `dirfd_ops`；桌宠由 `main.cjs` 启动。产品代码未改。
验证：直接用到这些包的测试和启动真实服务的 HTTP 测试通过。新旧两版对照：表格读写和流式读写、六种图片格式、长网页正文提取结果一致。桌宠在 Linux 虚拟屏上用替代素材真实启动，人物、拖拽、对话窗口和退出与 37 相同。并入 #49 后的提交在 PR 的 CI 上 13 项检查全部通过。
未覆盖：macOS 上的桌宠打包、签名和显示，真实 Discord 连接，Android 依赖，随仓库附带的桌宠上游源码。

## 2026-12-25 — 意图判断：模型优先，没答复用旧规则 · claude/intent-model-first-20261225

用户看过第一次真实评测后要求：模型没答复时用旧规则兜底，消除超时，改好后重跑，再按错题改说明并重测。经 PR 进 master，未安装，默认值仍是 rules。
行为：没有答复时各家族按旧规则判断。限制或授权没读出来时，联网、操作手机或生图前再问用户；直接生图和改图捷径也先问。
超时原因是小模型思考过久。ChatGPT 连接的默认解读模型改为不思考。不思考时它答完会接着吐乱码，所以请求带输出格式（`outputSchema`），由服务端保证只有一个 JSON。
说明改了：只看给定链接算不许搜索，不算不许联网；追问、道谢和告别不算续做；改照片算生图；回复里的文字不算写文件；泛泛谈照片不算引用旧附件。
链路：`turnReading.js` → `reading.js:readingMissing` → `limits.js` / `search.js:deviceRequest` → `executor.js`、`invokeModelNode.js:confirmImage`。
评测（420 句，共五次，首次 → 末次）：没答复 15 → 0；限制 1614 → 1703/1703；授权 597 → 622/622；续做 579 → 618/618；交付 1189 → 1225/1225；检索 264 → 270/271。末次达标：检索、限制、授权、续做、交付。未达标：任务类型（800/806，卡在回复语言）、技能、记忆。
测试：整个分支的改动跑快速档，2291 个 JS 测试、Android、Swift 和设置浏览器验收全部通过。大范围回归由 PR 的 CI 执行。
未验：其他连接、真实界面、手机真机。[结果、边界与做法](docs/interpretation-20261222.md)。

## 2026-12-24 — 意图判断打地基 · feat/intent-c1-foundation

用户同意改造方案（“继续吧”），这是意图部分的第一片。不改任何默认值，默认行为不变。基于 75070443。
八类判断（六类回合家族加技能、记忆）各有自己的默认值，设置页可逐个选择。设为 model 后读取失败按中性方式处理，不回到正则：限制和许可先问用户，其余交给对话模型，记忆下次再读。两次读取合计最多 6 秒。
链路：设置页 `interpretationSettings.js` → `modelSettings.js` → `modes.js` → `turnReading.js` → `reading.js:readFlag` → 各家族的消费处。
评测集换成 299 条逐条核对的句子（AI 编写和核对，未经人工核对）加原有 121 条改写，删除 949 条旧规则输出及抽取脚本。技能 36 条、记忆 30 条小样例。检索和续做的达标条件加了召回，因为多数句子不涉及它们，只看准确率会误判达标。
新增一条端到端流程，另有中性处理、设置页和评测脚本测试。
未验：真实模型评测（步骤已写，需在用户的 Mac 上跑）、手机真机、浏览器里的设置页（交 CI）。[链路、边界与评测步骤](docs/interpretation-20261222.md)。

## 2026-12-24 — 抓网页时不访问内网 · feat/guard-page-addresses

方案 A2。抓网页、PDF 链接、浏览器和截图共用一道检查：先解析真实地址，每次跳转再查。云主机元数据地址始终拒绝，本机和局域网要用户在授权卡片里同意。
修前截图的检查看不到跳转后的请求，请求会先到达内网，之后才拒绝结果。
链路：工具 → `networkAccess.js` → `networkGuard.js` 判断地址。自己发的请求走 `guardedFetch.js`，自启浏览器和外部读取器走 `filterProxy.js`，Melo Chrome 走 `pageGuard.js`。被拦时复用任务授权卡片，同意后重新执行。
授权绑定主机、端口和地址，只能给本次任务或当前对话。“联网搜索”设置新增代理软件的假地址段，默认 198.18.0.0/15。
已测：地址判断、逐跳跳转、授权与拒绝、设置保存。快速档选中 1,709 条，失败的 41 条里 38 条因云端没有 Chrome 或缺冬季皮肤素材。连同 CI 发现的一条，共 4 条旧用例依赖读取本机网页，已按新规则改写并通过。真实 Chrome 和端到端流程由 PR 的 CI 执行。
未覆盖：MCP 与命令行的请求、媒体附件下载、Melo Chrome 的 WebSocket 与弹窗、SOCKS 系统代理、真实 Mac 与外部读取器。[规则与边界](docs/network-address-guard-20261224.md)。

## 2026-12-24 — 子进程不再拿到 Melo 的密钥 · fix/child-process-env

三点修改方案的 A1。此前 `bashTool.js` 把全部环境变量交给每条命令，`mcp/client.js` 原样交给每个外部工具服务，另有约 20 处辅助程序默认继承。
链路：`src/runtime/childProcess.js` 是 `src/` 里唯一直接用 `node:child_process` 的地方，没有写明 `env` 时用 `childEnvironment.js:childEnvironment`，去掉名字像密钥、或地址里带密码的变量。代理变量保留，否则子进程没有网络。
外部工具服务由 `toolServerEnvironment` 只给基本变量、配置里 `env` 的值和 `inheritEnv` 点名的变量。连不上或调用失败时，报错和「高级」页写出它提到而没拿到的变量名，不写值。
命令需要的变量在「高级 → 运行行为」按名字放行，存为 `config.childEnvironmentAllow`，下一条命令生效。命令提到被拦的变量时，结果里会说明原因。
`src/runtime/childSecrets.http.test.js` 启动真实服务，放入假密钥，让命令打印环境，并连接一个缺变量的工具服务。改回旧写法两条都变红。
边界：命令仍以用户身份运行，能读到的文件不变，包括 `config.json` 里的密钥，由后续系统沙箱处理。内置的 npx 工具服务没有实际下载启动，macOS 未实测，本机没有 Chrome，浏览器测试由 CI 跑。[变量规则](docs/runtime-configuration.md)。

## 2026-12-24 — 漏洞上报说明与依赖扫描 · feat/dependency-scan

三点修改方案的 A4。之前没有 `SECURITY.md`，也没有任何一处检查依赖漏洞。
链路：`.github/workflows/dependency-scan.yml` → `scripts/dependency-scan.js:scan` 列出已提交的 `package-lock.json`，把清单和锁文件复制到临时目录，由 `npm audit` 查询 npm 官方漏洞库，不安装、不运行包脚本。PR 和推送只对这次新带进来的漏洞变红，任何级别都算。每周一和手动运行查全部，high 及以上变红。查询失败重试一次，再失败也变红，不当作没有漏洞。
没有用 GitHub 自带的依赖审查，因为它要先打开仓库的依赖图。`.github/dependabot.yml` 只开安全更新，npm 与 Actions 各合并成一个 PR，不碰桌宠的上游源码。它和私密漏洞报告都要仓库所有者在设置里打开才生效。
2026-12-24 全量扫描：主锁文件 25 个包、桌宠 3 个包有已知漏洞，本批只记录不修，所以修好之前每周的扫描会是红的。
验证：`scripts/dependency-scan.test.js` 4 条，连同选测与范围脚本共 27 条本地通过。全量由 PR 的 CI 执行，引入漏洞版本的试验见 PR。
未覆盖：Android 的 Gradle 依赖（没有锁文件，Dependabot 也不支持它的安全更新）、iOS（没有第三方包）、随仓库附带的桌宠上游源码。

## 2026-12-24 — 后台任务的存储与运行入口 · feat/unattended-task-groundwork

用户同意按方案开始第一批，本批只做底座：提醒文件能保存任务，服务里有没人在场时的运行入口。没有界面、定时或接口触发它。
链路：`reminders/scheduler.js`（同一文件，提醒没有 `kind`，任务为 `kind: 'task'`，旧文件不用转换）→ `services/task/unattendedRun.js` 先扣额度，再以任务自己的对话调用 `sendChatMessage` → `tools/executor.js` 与 `safety/fileSafetyGate.js` 按 `safety/unattended.js` 放行 → 结果和用量写回任务。
权限边界：只能读、写任务自己的文件夹、跑为它批准过且点名文件未变的命令，其余停下等用户。其他对话保存的允许不算数，拒绝仍有效。被打断的运行不自动重跑。
顺带改了按总量计数的回合：供应商不报用量时按回复估算输出，原来按剩余额度全扣，一次请求就用完。单次请求的输出上限为 16,384。
`reminderUpgrade.http.test.js` 启动真实服务，旧提醒升级、与任务同存并重启后只送一次。`unattendedRun.test.js` 用本机模型替身跑真实的工具循环、文件闸门和命令。
未覆盖：批准过的命令自己再加载的文件不核对。macOS、真实模型和手机未验。[规则与边界](docs/unattended-tasks-20261224.md)。

## 2026-12-22 — 退出时不再因本机推理中止进程 · #40 与 #44

内置记忆模型计算时调用 process.exit 或 worker.terminate，onnxruntime 会抛出 Napi::Error，进程以 SIGABRT 结束。#40 修了收到停止信号的退出，本批修 `server.js:_emergencyExit`（未捕获的异常或 Promise 拒绝）。
链路：`_emergencyExit` 先写 stderr，再同步清理自有浏览器进程，然后由 `nativeInference.js:endNativeInference` 阻塞主线程，等 `builtinWorker.js` 里正在算的一条结束，以退出码 1 退出。等待期间主线程不处理请求、定时器或保存，沿用“异常后不再跑异步流程”的约定。超过 5 秒改用 SIGKILL，此时没有退出码 1。已在正常退出时沿用原期限，不重新计时。
加载原生库、加载模型、推理和释放都计数，计数放在各线程共享的内存里，经 `setEnvironmentData` 传到派生索引线程及其嵌套的模型线程。
修前稳定复现 SIGABRT。`src/runtime/exitDuringEmbedding.http.test.js` 覆盖停止信号与未捕获异常两种结束，各含知识索引、记忆修复、算不完三种情况，核对退出码、日志、数据库完整性和已保存内容。`mobile-sync/http.test.js` 恢复使用真实模型。
边界：`src/index.js` 命令行的退出见下一条。派生索引线程自身若有未捕获异常，Node 会直接终止其模型线程，仍可能中止进程，目前未找到会触发的代码路径，本批未改。macOS 未实际触发过，Windows 未验。异常发生时尚未落盘的内容仍会丢，与修前相同。

## 2026-12-22 — 命令行在计算向量时退出 · fix/cli-interrupt-during-embedding

承接 #40 的服务端修复。`melo memory fill-embeddings` 计算时按 Ctrl-C，进程会等原生推理算完再崩溃（SIGABRT），未处理的异常同样如此。
链路：`src/index.js` 的信号与异常处理 → `BuiltinEmbedProvider.js:closeBuiltinEmbeddings` → worker 算完当前一条，由 `memoryPromotion.js:scheduleEmbeddingFillIn` 写入后退出。排队的留给下次。最多等 5 秒，到点或再按一次 Ctrl-C 即按信号的默认动作结束。`melo search` 同时取消，避免缺向量的排序写进搜索缓存。
`src/index.exitDuringEmbedding.test.js` 启动真实命令，5 条通过，其中 4 条修前失败，第 5 条（再按一次）修前也通过，用作保护。Linux 伪终端里实际按键核对过。复查为另一个 Claude Opus 5.6 会话。
未覆盖：服务端紧急退出由另一 PR 处理，macOS 未实测，真实向量模型未测（测试用替身模型跑真实 ONNX 运行时）。

## 2026-12-22 — 端到端测试整理 · #34 至 #40

用户认为单元测试用处有限，更看重端到端测试，并要求拆成几块同时做。盘点后确认慢的是串行浏览器测试，所以没有整批删单元测试。
先做共用底座，再补首次连接到聊天、授权和改文件、电脑和手机同步、iPhone 连接到聊天四条流程，Android 分成 13 条核心流程和每晚全量。#34 至 #39 都故意改坏过产品，确认会变红。
Linux 检查分到三台机器，日志写出失败的测试名。顺带修好正常关闭时正在算向量会崩溃的问题。#34 至 #38 和 #40 另做过独立复查，合并前检查全部通过。真实模型和实体手机未验。[流程、时间与未覆盖](docs/e2e-journeys-20261222.md)。

## 2026-12-22 — 减少重复测试 · chore/narrow-agent-test-runs

用户反馈每次改动都跑几千条测试，浪费时间和 token。原因有两处：规则要求每次推送前本地跑集成档，几乎必跑全部；快速档按整个功能组加反向导入闭包选测，本身就选中大半。
AGENTS、开发规范 §5 与检测规则改为每处改动跑一次快速档，集成档每批一次并由 PR 的 CI 执行。快速档改选直接相关的测试，安全、权限、持久化和共享协议加同目录全部测试，公共边界仍加启动真实服务的测试。集成档规则不变，另登记五条遍历目录源码的测试，修复界面翻译检查漏选。
最近 195 次代码提交按静态计数，快速档 JS 用例中位数 2,415 → 512 条，单文件 1,407 → 88 条，Swift 与设置浏览器的选择没有变。选测脚本自身的测试本地通过。未装依赖，本地没跑产品测试，完整校准由 PR #33 的 CI 执行，合入 master 前的 58e3fbb4 全部通过。

## 2026-12-22 — 回合解读第 1 至 8 步：骨架、影子运行、评测集、任务类型、检索、限制、授权、续做、交付、技能与记忆、手机端接口

用户确认去正则化方案并要求分步修改、逐步推送。基于 704d01f3，新增 `interpretation` 开关（默认 rules，不发请求）、结构化读取与校验、影子对比日志，以及从现有测试抽取的 949 条评测句和 121 条多语言改写。
主流程行为不变。第 2 步让任务类型、风险、问候和回复语言可改用解读结果，并删除从回复措辞猜“不确定”的规则。第 3 步让检索计划可改用解读结果，平台工具 ID 正则改为能力登记。第 4 步让限制取规则与解读的并集，新增按能力和操作的限制。第 5 步让操作手机和付费生图只认核对过原话的请求，拿不准先问用户。第 6 步让续做判断、旧附件引用和交付核对改用解读结果。第 7 步让技能补充离线向量召回，记忆抽取直接说明属性和是否过时，提醒接受秒数。第 8 步让共享核心对手机端提供解读接口，手机端尚未发起请求，旧词表保留作默认和退路。真实模型准确率、延迟和手机端未验。[链路、开关、评测与边界](docs/interpretation-20261222.md)。

## 2026-12-16 — [四项 PR 整合](docs/phone-integration-20261216.md) · #20 已合入 #19，设备权限与任务空间焦点修复均通过本地集成。
## 2026-12-16 — 双端四档人物发布 · 74 版共享配色与浏览器复验，保留 808ee9b8，详见[范围](docs/portrait-release-20261216.md)
合并 a9434b1c 与 98a08362，保留请求安全修复，重建共享产物。用户授权普通推送和保留数据覆盖两端，结果按实际核对写入[发布记录](docs/portrait-release-20261216.md)。

## 2026-12-15 — Melo UI · 四档插画精修

基于 3f066bac，同步 Mac 和 iPhone 的姿势、星辰与边缘光，复用原中档正脸，保持日常数据和启动页不变。见[执行链路和验证](docs/portrait-hd-20261215.md)。12 月 16 日集成 run-7Evwh8 通过 5,788 项 JS、43 组 Swift 及跨端构建检查。仅普通推送，不安装。
## 12 月 14 日 iPhone 72 输入框 · codex/melo-task-ui-1214 基于 e56d0aae。首页和会话输入区贴底，点按、下滑及按钮均可收键。模拟器 3+2 项通过。Mac 审批及两处 CI 修正已纳入。run-4SQooc、run-yrOo8H 各通过 5784 项 JS、43 组 Swift 和 Android，签名后待发布验收。[输入区回执](docs/iphone-composer-20261214.md) · [发布过程](docs/ui-task-view-20261214.md)。

## 2026-12-14 — Melo UI · 阅读工作区和任务视图

独立分支 codex/melo-task-ui-1214，起点 511f774f。Mac 与 iPhone 的全局导航归侧栏，首页保留人物，对话按需审阅文件，任务图只画本轮已执行模块。文件和检索用暗金，分析和工具用深紫，成果用橙色。详见[链路与证据](docs/ui-task-view-20261214.md)。任务人物直接透明合成，三颗星辰分层绘制。网络和对话入口改用三色细线与移动点，去除底块及雾状光晕。范围回归 run-ME7Nbd 全过，JS 2728 项、Swift 43 组及设置浏览器验收。iOS 模拟器编译、实际点开任务空间并返回的 XCTest 与离线示例回放通过。普通推送和双端保留数据覆盖已授权。UI 6bc0bc50 衔接 e10f75da。iPhone 71 验签通过，双端已备份。整批 run-rvR06K 通过 5782 项 JS 与 43 组 Swift，已推送 e56d0aae，iPhone 71 已覆盖，首启后核对原始数据。Mac 发布在明确命令未弹审批时停止，正修复并复验。

## 2026-12-16 — Mellow架构审计新 · Git PP 两阶段共用百分制和独立高危拦截。完整校准 run-u4CEaq 覆盖 5,928 项 JS、43 组 Swift、Android 和设置浏览器，全部通过。 [量化评审与验收](docs/mellow-review-policy-20261216.md)。上轮[复核](docs/mellow-review-511f774f-20261214.md)及[架构](docs/mellow-architecture-20261214.md) run-RjroqL、[按样例分流排查](docs/mellow-generalization-20261215.md) run-tDRsJJ、[9a2ca352 预审 D 与整改](docs/mellow-gate-9a2ca352-20261215.md) run-MUjOGj 均有本地回执，未推送。
## 2026-12-14 — 断流与恢复后的边界复核

承接 bfd2bfde 修复提示词改变时的计费提醒、手机恢复后的撤权、网络与本机工具限制和混合文件验收。补查删除会话后独立备份恢复。集成 run-5JdIzY 通过 5751 项 JS、43 组 Swift、Android 和设置浏览器验收。未重跑上次 D 级预审、未推送或安装。[修复和验证记录](docs/mellow-followup-bfd2bfde-20261214.md)。

## 2026-12-14 — 合并后推送检查与九项修复

df60746e..a2b64290 的 git pp 预审 D，高风险，未推送。按既有授权修复备份引用、操作凭证、实时撤权、重复计费保护和手机补充持久化。保留独立备份和无法确认的草稿，付费变参仍需明确确认。
八组修前反例转绿。定向 436 项、快速档 4479 项及集成档 5739 项 JS 回归均通过，另验 Swift 43 组、Android、浏览器及 iPhone 模拟器编译。见[专项记录](docs/mellow-fixes-a2b64290-20261214.md)。未重跑推送检查或安装，真机、真实模型和计费未验。

## 2026-12-14 — 统一开发入口与规范

按用户要求整理 [共用入口](AGENTS.md) 和 [开发规范](MELO_DEVELOPMENT_STANDARD.md)。起点 `4ce01ce6`。核对 Claude 导入、Melo 的 `repositoryGuidance.js:readRepositoryGuidance` 和审查脚本，追到指令拼装与推送条件。仅改文档，未更改执行或权限逻辑。
`node scripts/run-focused-tests.js src/services/project/repositoryGuidance.test.js` 通过 5/5。`.tmp/test-runs/` 中快速 `run-M3jlVS` 与集成 `run-nSjI8F` 均通过 5 份文档的 445 个相对链接。Claude 导入为静态核对，未调用外部模型或安装应用。
本机入口 `33864d35` 与本次规范以文档提交 `df60746e` 一并推送到 GitHub `master`，远端提交号一致。

## 2026-12-14 — 合并后复核补充发送、回执和历史轮换

基于本机合并版本 9d4442df。自动续发须匹配最近一轮已保存的成功回复，补充存在缺口或前后回执不一致时留给用户核对。存储只回收可确认的前代，保留外来备份。
修前复现 10 项和组合回归 2 项，修后 596 项定向通过，含真实浏览器和本机模拟服务。静态审计无新增，快速档 3544 项 JS 回归通过。
集成首次超时，保留记录后按原限制重跑。run-lE5gHi 通过 5730 项 JS 回归、6 项预检、43 组 Swift、Android 和设置浏览器。
未重新预审、推送或覆盖安装。[复现与核对](docs/mellow-post-merge-20261214.md)

## 2026-12-14 — 本机整合 UI 与架构

等架构线程完成后，以 ad5f54c4 接入 UI 91e0f1ae。保留真实完成判定、会话草稿、补充权限与顺序、变参确认和双端界面。
快速档 5497 项 JS 通过，合盖中断的设置测试单独通过；集成 run-pO5scn 5715 项 JS、43 组 Swift、Android、设置验收通过。仅做本地整合，未推送或覆盖安装。[链路与验证](docs/local-ui-integration-20261213.md)。

## 2026-12-13 — Mellow 跨轮复核与修复

四份 D 报告均涉及状态保存和搜索限制。补测写盘中断、并发和恢复、权限收紧到实际派发之间的时序、模型遗漏交付目标。新增反例均在修前复现。
共享核心 565 项、定向 414 项和开发流程临时仓库通过。
快速档 `run-qLxuya` 选中 525/651 个文件，4635 项 JS 通过。集成档 `run-LM8gLL` 自 `4ce01ce6` 覆盖 651/651 个文件，5634 项 JS 通过。两档均无失败、跳过、取消或复测，均通过 43 组 Swift 和 Android JVM / Lint / Debug / Release，集成档另通过共享渲染资源检查和设置页浏览器验收。
独立分支基于 a3e6736d，未重新预审、合并、推送或安装。[范围与证据](docs/mellow-review-fixes-20261213.md)

## 2026-12-13 — 修复 eaa41adc 评审的七项问题

用户在 D 级预审后要求继续修复。首次写入不能覆盖恢复中的历史，联网和图片限制在派发时生效，文件交付按实际目标验收。团队区分缓存折算输入与原始总量。旧检查点超限全文回到可编辑草稿。
初版两档通过后，临时仓库流程暴露候选文件写入误判，已补反例、修复并通过原流程。最终定向 359 项、共享核心 562 项、Swift AgentLoopTests、模拟器无签名构建通过。
快速档 `run-LbIcNa` 选中 569/651 个文件，5101 项 JS 通过。集成档 `run-jKah4n` 覆盖 651/651 个文件，5621 项 JS 通过。两档均无失败、跳过、取消或复测，均通过 43 组 Swift、Android JVM / Lint / Debug / Release、共享渲染和设置浏览器验收。
未重新预审、合并、推送或安装。[执行方案与证据](docs/mellow-review-fixes-20261213.md)

## 2026-12-13 — 修复 9fc9920a 评审的七项问题

上轮推送预审 D，按用户要求在独立分支修复。首次发布清单与暂存凭据绑定。执行中收紧权限，交付和重放按真实结果处理。双端按补充原文核验，超限留稿。写前冲突允许重读重试。
新增手机超限、图片取消和桌面缺失回执用例先失败，修复后聚焦 424 项、共享核心 559 项通过。十进程历史恢复、窄窗与宽窗、模拟器无签名构建和临时开发仓库流程通过。
快速档 `run-7a8tce` 选中 590/651 个文件，5274 项 JS 通过。集成档 `run-ApRoC2` 覆盖 651/651 个文件，5606 项 JS 通过。两档均无失败、取消或跳过，均通过 43 组 Swift、Android JVM / Lint / Debug / Release、共享渲染与设置浏览器验收。
未重审、合并、推送或安装。
[执行方案、测试和边界](docs/mellow-review-fixes-20261213.md)

## 2026-12-13 — 修复 bf3ac51e 评审的九项问题

按用户要求继续修。旧清单遗漏历史时拒写，首次提交中断可重试。首轮、提前调用和补充遵守用户限制，未知权限的跟进留作草稿。核验严格检查需求类型及完整未完成列表，中断重新执行只换身份，保留原参数。
两批修前共 13 项失败。真实临时目录、7 个独立进程、聚焦 462 项、共享核心 558 项、审批 44 项与隔离开发旅程均通过。早期预检缺生成物、浏览器时序、验收样例等已修正。
快速档 run-I7y4RX（555/651 个文件、4770 项 JS）及集成档 run-4ab6E9（651/651 个文件、5591 项 JS）均通过，JS 无失败、取消或跳过。两档均通过 Android JVM、Lint、Debug、Release、43 组 Swift、共享渲染及设置页浏览器验收。
[执行路径与验证记录](docs/mellow-review-fixes-20261213.md)保留边界与未验证事项。未合并、重新推送或安装。

## 2026-12-13 — 继续修复请求重放与证据核验

用户要求在 0a0b919f 上继续修。补齐禁搜指令，自动跟进、团队与图片任务恢复后保留请求身份和原载荷。搜索摘要和不完整的手机完成标记不能证明交付。
修前已复现禁搜、断流、设备核验和团队按钮等问题。首次快速档 2 项失败已修复，第二次系统 Chrome 缺少框架，改用本机 Chrome for Testing 验证。最终聚焦 324 项、共享核心 556 项通过。
快速档 run-jLyAqK（440/651 文件，4102 项 JS）、集成档 run-I5WkFK（651/651 文件，5572 项 JS） 均通过，JS 失败、取消、跳过均为 0。两档通过 Android JVM、Lint、Debug、Release 和 43 组 Swift，集成档另通过共享渲染和设置浏览器验收。
详见[第二轮专项记录](docs/mellow-review-fixes-20261213.md)。本轮仅本地修复，未重跑 git pp 或安装。

## 2026-12-13 — 修复推送前评审发现的四类问题

用户授权修复 eef3f1b0 的 D 级问题。恢复明确禁搜的优先级，旧清单断写可重试，补充与原稿独立恢复，写入和网页阅读需有对应证据。
修前 15 项失败，修后 145 项聚焦、102 项交付和 553 项共享核心测试通过。首次快速档停于 Swift，补齐网页回执并加强片段断言。
快速档 run-4Vvs2q 通过 4092 项 JS，集成档 run-5o27Pm 通过 5562 项 JS。两档均无失败、取消或跳过，43 组 Swift 和 Android JVM、Lint、Debug、Release 通过。详见 [专项记录](docs/mellow-review-fixes-20261213.md)。未重跑 git pp 或安装。

## 2026-12-13 — Mellow架构审计新 · 保留按请求接收的补充

原项目 bedbf460 接入 17662563，保留原界面及编程侧栏。成功和失败时都在原子写入前获取本轮补充，修复目录别名导致的遗漏。新增两条回归先失败后通过，零额度和话题浏览器检查同步完成，定向 13 项通过。修复 SSE 收到最终回执后提前取消响应，另 52 项回归通过。
快速档 run-PJ3twC（JS 5547 通过、0 失败、0 取消、0 跳过），集成档 run-1AeJNB（JS 5547 通过、0 失败、0 取消、0 跳过）。两档均通过 43 组 Swift、Android JVM、Lint、Debug、Release 和设置浏览器验收。
授权一次 git pp，未要求安装。证据与范围见[总览](MELO_OVERVIEW.md)及主仓 .tmp/mellow-pp-20261213/。

## 2026-12-13 — 保留本机界面的桌面发布复核

按用户确认在 94f9a613 上再次执行一次 Git PP。预审核服务启动遭拒，远端仍在 4ce01ce6。基于 bedbf460 隔离处理 6 处整合冲突，保留两侧手写变更，重建模块图与共享场景。114 文件 1,535 项定向通过。日常快速及集成在原生编译和缓存写入受限处停止。正式回归 5,352/5,532，新增 2 项桌宠检查在恢复素材链接后单独通过。Mac 包编译与本机端口受限，安装未执行，应用及快捷方式核对一致。未改动原工作树或部署手机。
## 2026-12-13 — 断线变参确认与续发上下文

f7f0c484 的 Git PP 被 D 拦截。按用户选择，改动图片或团队参数先确认费用风险，无法核实上下文的旧补充保留独立草稿。修正连续输入、跨端补丁和多文件归属。
快速档 run-yYw55c（439/645 个文件，3,682 项 JS 通过，0 项跳过，43 组 Swift 通过），集成档 run-gVttIL（645/645 个文件，5,456 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，集成档的 Android 与设置浏览器检查通过。
首轮 1 项图片默认表单兼容失败已修复。临时 Chrome、177 项定向和两组 Swift 通过。未再 Git PP 或安装。[复核记录](docs/ui-turn-order-20261213.md)

## 2026-12-13 — 旧补充独立核对与补丁原文

cbd7fe29 的 Git PP 评为 D。用户确认新问题先发，旧补充独立保留，修好后再执行一次 Git PP。补齐上下文核对、字面命令重试、附件占用、断流提示、制品及双端补丁边界、iPhone 正反路径样例。
快速档 run-fvyIXg（376/645 个文件，3,309 项 JS 通过，0 项跳过，43 组 Swift 通过），集成档 run-EISLE3（645/645 个文件，5,442 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，集成档的 Android 与设置浏览器检查通过。
首轮快速档 1 个执行记录断言失败，独立 8 项通过后降低并发重跑。定向 98 项、Chrome、回环 HTTP、Git 原文和 3 项模拟器均通过。未安装。[验证记录](docs/ui-turn-order-20261213.md)

## 2026-12-13 — 断线交付复查

用户要求的 Git PP 评为 D，远端仍为 4ce01ce6。补修命令草稿、图片重试、补充到达顺序和超限、后台页面及 Markdown 补丁。按规范未再次跑 Git PP。
快速档 run-PQ1ViT（436/645 个文件，3,639 项 JS 通过，0 项跳过，24 组 Swift 通过），集成档 run-TfyCjQ（645/645 个文件，5,428 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，集成档的 Android 与设置浏览器检查通过。
复测有隔离 HTTP、Chrome、临时 Git 和 Swift 原文验证。未调用付费模型、未安装。[复查记录](docs/ui-delivery-20261213.md)

## 2026-12-13 — 聊天交付与补丁保真

用户要求修完 5bfba6ce 评审的八项后再执行一次 Git PP。附件绑定原草稿，重放保留原请求，补充保序，后台续发不切换会话。修复失效蒙版引用、跨端补丁与附件菜单遮挡。
快速档 run-RxCVLf（344/645 个文件，3,208 项 JS 通过，0 项跳过，24 组 Swift 通过），集成档 run-RsamMT（645/645 个文件，5,420 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，集成档的 Android 与设置浏览器检查通过。
真实浏览器用模拟请求，Swift 验证复制原文，未覆盖安装。[八项验证](docs/ui-delivery-20261213.md)

## 2026-12-13 — 推送前十项整改

b2fecd0d 评审 D 后用户要求修完十项。校验可见草稿和新建目标，补充消息按轮次去重，重试沿用原请求，保留确认过的审批版本和 iPhone 补丁行尾。
初次快速档发现路径别名导致已消费的补充未写回，已修复并验证成功、失败和重放。快速档 run-EjKTID（439/645 个文件，3,647 项 JS 通过，0 项跳过，28 组 Swift 通过），集成档 run-Rpd8Rf（645/645 个文件，5,410 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，Android 与设置浏览器检查通过。
桌面小窗口、回环 HTTP、临时 iPhone 两项与 Git 补丁原文验证通过。本轮未重跑 Git PP 或覆盖。[十项记录](docs/ui-ten-fixes-20261213.md)

## 2026-12-13 — 隔离对话草稿，修复任务发送与补丁归属

`e861c36f` 的推送评审为 C，按用户要求继续修复。发送失败时原对话可手动切换两份草稿，补发保留目标。总览按所选配置新建，收到完成后不再重发。保留补丁原文，手机按完整文件路径匹配。
快速档 run-5y47EC（1,670 项 JS 通过，0 项跳过，24 组 Swift 通过）、集成档 run-YGNmdY（5,396 项 JS 通过，0 项跳过，43 组 Swift 通过），两档均零失败。Android 构建和检查、设置浏览器验收均通过。
小窗口、复制补丁、iPhone 模拟器两项均通过。仅本地修复，未重跑 Git PP 或覆盖。[修复和验证](docs/ui-draft-recovery-20261213.md)

## 2026-12-13 — 面板确认与补图输入保护

用户要求继续修复。在 e39d2d54 上将确认绑定到当前展开的候选。保护已送达请求、未发附件与补充文字，并阻止重复提交。
五项专项测试通过。快速档 run-jxtAsb（1,024 项 JS 通过，0 项跳过，28 组 Swift 通过） 和集成档 run-6ot1Xp（5,384 项 JS 通过，0 项跳过，43 组 Swift 通过），两档均无失败，Android 和浏览器检查通过。
只做本地提交，未重新推送、合并或覆盖。[执行链路与验证](docs/ui-release-20261213.md)

## 2026-12-13 — 修正待确认详情、跨对话图片参数及长代码回执

172c5c0b 第二次 Git PP 仍为 C，停止这次推送和双端覆盖。改为完整详情展开后才能确认。图片参数随各自对话保存，长回执分批显示，手机区分补丁前缀和实际目录。
快速档 run-FwFEVl、集成 run-TjF8bE（5,380 项 JS、43 组 Swift、Android、浏览器）、模拟器两项、450 行翻页与多语检查通过。未自动重试 Git PP。
[双端发布核查与本轮证据](docs/ui-release-20261213.md)

## 2026-12-13 — 对齐代码确认、图片草稿和手机执行详情

8f0bdf51 的推送前评级 C，已停止推送和两端实际覆盖。修复跨任务补丁串版，分离图片浮层与参数。手机保留前台警告，保护阅读位置，并按完整路径与变更块识别补丁。
专项桌面 10 项、Swift 2 组、临时 iPhone 17e 界面 2 项、快速档 run-XnNyuN 的 977 项 JS 和 43 组 Swift 通过。完整集成检查 run-mcWPBY 单独记录。未再次执行 Git PP。
[评审整改与验证](docs/ui-release-20261213.md)

## 2026-12-13 — 桌面与 iPhone UI 同步发布候选

用户授权 Git PP 和两端保留数据覆盖。以远端 4ce01ce6 至 UI 216d0ecb 为本次范围，iPhone 从 69 递增到 70。另一批本机架构改动留在原工作区。
快速档 run-ALBMlE 已过。集成档 run-0Acs1W 和双端发布分阶段核验，安装前完整备份已核对。以发布回执为准。
[双端发布核查](docs/ui-release-20261213.md)

## 2026-12-13 — iPhone 原生聊天同步两级详情和短输入框

用户指定同步桌面布局。执行态只占一行，展开详情再点文件查看回执和回复中的代码差异。输入两至三行，键盘与详情按需让出阅读区。
独立分支 codex/ui-reading-20261212，基准 aa1dbfbd。快速档 run-0u8gkg 通过 2650 项 JS、43 组 Swift，4 项 iPhone 17e 模拟器交互测试通过。未合入、推送或覆盖安装。
[原生执行链路、数据范围与验收](docs/ui-phone-compact-20261213.md)

## 2026-12-13 — 两级执行详情与桌面短输入框

执行记录默认显示一行。点详情看步骤，再点文件看单独带框的差异。桌面默认输入两行，最多三行。手机原生输入框保持不变。
基准 3a762056，独立分支 codex/ui-reading-20261212。快速档 run-79Dd4z 通过 964 项，失败、跳过、取消均为零，Swift、Android、设置浏览器验收均通过。六组读写核对，七组预览以两种宽度验收。未合入、推送、覆盖安装或真机验收。
[改动范围、证据及复查步骤](docs/ui-compact-20261213.md)

## 2026-12-13 — 桌面执行记录与全局文字操作

按用户要求统一同层级入口。执行记录以缩进和间隔区分内容，列表选中与普通操作各有明确标记，弹窗保留必要边界。
基准 2f912617，独立分支 codex/ui-reading-20261212。快速档 run-YgOFAe 通过 798 项，失败、取消、跳过均为零，设置浏览器验收通过。
66 组视口、6 组读写场景和独立弹窗已复核。未重跑 Git PP，未覆盖安装。[范围和验收证据](docs/ui-plain-20261213.md)

## 2026-12-13 — 桌面控件统一与任务入口去重

用户指定按工作区按钮的直边圆角统一桌面，并去掉输入栏上方重复入口。明确编程模式、工作区文件数与实际行改动的区别，收窄时保留审批数量。
最终快速档 run-xtLRZt 通过 2356 项 JS 测试，零失败、零取消、零跳过。设置浏览器验收、Android 检查、共享场景与资源生成检查通过。
开发分支 codex/ui-reading-20261212，基准 bedbf460。未重跑 Git PP 或安装。[界面和证据](docs/ui-geometry-20261213.md)

## 2026-12-13 — 消除图片参数误发送并限制大补丁开销

0b8bea61 推送前审查为 C，Git PP 阻止了该次推送。按开发规范第 9 节不自行重跑。cc011596 修复六项，包含图片表单隔离、候选改动分页、长对话跟随和人物按可视区域避让。
快速档 run-Otmw3V（JS 3156 通过、0 失败、0 跳过）、集成档 run-zDK21H（JS 3156 通过、0 失败、0 跳过）。一万行补丁、130 条长会话、无效输入纠正和审批提醒的专项结果见[实施记录](docs/ui-reading-20261212.md)。Mac 覆盖已授权，iPhone 未安排安装。

## 2026-12-12 — 阅读布局、人物与执行记录

按用户选择，在 731a56b4 统一控件和编辑入口，收起低频工具，编程侧栏按需展开。用各档原图切换人物，Ultra 按姿态绑定轮廓。桌面执行中显示当前步骤，可展开查看已记录的文件片段和红绿改动。
快速档 run-jhPLtR（JS 3155 通过、0 失败、0 跳过），集成档 run-VICys0（JS 3155 通过、0 失败、0 跳过）。五个账号、短窗口、保留草稿和保存后回看通过。测试目录与边界见[实施记录](docs/ui-reading-20261212.md)。
用户授权 Git PP、仅本机 Mac 保留数据覆盖。iPhone 只做源码和模拟器验证。

## 2026-12-12 — Mac 桌面架构与发布候选

桌面提取 0de74983，原样迁移 527ec6ba，实现 7377dc23。Agent 工具策略按轮同步，修复过期会话读取、后台搜索写回和界面刷新竞争，减少账本重复编码。113 文件 1,528 项定向通过，集成 JS 5,346 通过、178 失败，Mac 预构建受限。95cfa30f 的 Git PP 评级前失败，远端仍为 4ce01ce6。Mac 正式门禁红，安装未执行。详见 [方案及证据](docs/desktop-architecture-20261212.md)。

## 2026-12-12 — Agent 决策、调度与交付纠错

独立分支 codex/agent-logic-20261212，实现 b99913cf。引用与实际指令分开，撤权同步至后续工具和成员，核验能从缺失步骤继续，修复子预算、交接、同批进展和重复写入。桌面及 iPhone 修复讨论修图误执行。定向 1,001 通过，JS 集成 5,321 通过、178 失败。五组 iPhone 隔离复核通过，未做原生完整验收。本轮未改 Android 工程，未发布。详情见 [审计与验证](docs/agent-logic-20261212.md)。

## 2026-12-12 — 稳定性、性能和预算专项

按用户要求实施审计建议。保护原始记录、按请求绑定补充、按实际权限调度、区分模型用量与任务资源，收紧中断处置与跨端提交。独立分支基于 4ce01ce6，本地实现 08d74376，未合并、未发布。JS 5,242 通过、173 失败、6 取消。原生两端门禁受环境限制，仍需验证。[执行记录与回归](docs/stability-20261212.md)。

## 2026-12-06 — 欢迎语结束后进入工作区

保留 C 版三段英文旁白、星空字幕和钢琴。桌面按实际加载阶段显示一行状态，iPhone 按本地工作区挂载交接；就绪时直接进入。开场回归 18 项通过，浏览器实测快路径约 10.77 秒、慢路径 21 秒内三句旁白各一次。已随 `0690c474` 推至 master。Mac 和 iPhone 69 已原位安装并核对原数据；真机与发布回执见[实施记录](docs/opening-and-chat-figure-20261204.md)。

## 2026-12-06 — 选定 C 版星空开场

用户选定 “Under the stars, I’m listening.”。开场延长到 13.5 秒，中段配同声线英文旁白，桌面与 iPhone 采用同一份字幕、音轨和动画。工作区从后台继续加载，用户可跳过。开场专项 15/15，范围测试 2,338 项 JS 与 43 组 Swift 全部通过。[实施与验证](docs/opening-and-chat-figure-20261204.md)。

## 2026-12-06 — 按任务结构分工与可信交付

按用户决定，主 Agent 默认直接使用已授权工具，结合完整对话、依赖、独立产出、能力与风险决定分工；不按句长、上下文长度、天气或提供商分类。整题与步骤分开，补充上下文不再阻断整题直交；未通过核验的肯定草稿撤下，预算耗尽也不绕过安全交付，既有审批与副作用防重保留。
实现 `7abf9c2c` 与主线合并为 `34b5a4a3`，已推送 GitHub master。原范围快速档 `run-sQwuOg`：3,617 项 JS、43 组 Swift、Android 与浏览器通过。本轮用户明确要求直接合并、双端覆盖且不再测试；仅重新生成资源、构建/签名及核对数据，没有把旧测试称为合并版新结果。Mac 与 iPhone 0.7.24（68）原位安装、正常首启和前后数据核对完成，完整私有备份保留。真实模型与长后台体验未另验。[链路、回执与边界](docs/adaptive-task-routing-20261206.md)。

## 2026-12-06 — 修复主线 CI

将黑金任务卡的颜色接入共享主题，修复 Swift 初始化器、Linux 窄窗口和语言夹具、并行测试预算数据隔离及审批事件等待。历史审计按既有基线核对。首次主线修复通过托管 Linux 与 Swift。后续合并版的窄屏测试已验证最终持久回复和核验回执，Mac 与 Linux 实际浏览器均通过。另按用户反馈，任务空间结算和历史回看时也保持人物星粒绕行。[根因、复现与回归](docs/ci-repair-20261206.md)。

## 2026-12-05 — 黑金人物任务空间

按选定的黑金方案，桌面和手机用白袍全身 Melo、最近三步和本轮交付替换蛛网视图。实时日志支持暂停跟随并返回最新，历史结果继续按回执追溯。桌面浏览器与独立 iPhone 模拟器已实际打开；快速档 run-5cvJFK 通过 1,049 项 JS、43 组 Swift、Android 构建与设置浏览器。已推送产品提交 `657125a3` 至 master，基准集成 `run-cVfYnJ` 通过全部 5,335 项 JS 和两端相关检查。Mac 17 项发布检查通过，Mac 与实体 iPhone 67 原位安装并核实原数据、原生任务空间；GitHub 跨平台 CI 的红项记录在[双端回执](docs/task-space-orbit-20261205.md)。

## 2026-12-05 — 按连接记录 API 用量并控制预算

用户授权供应商无关方案：按连接、任意模型及计费单位配置日/月/任务额度，发送前预留、按回执结算、未知费用待核对；桌面与手机有预算入口，实时语音到预留线停止。桌面可配置官方账单/项目/限额接口，管理凭证独立，官方记录与本机估价分开。保留已有配置、历史价格及核对前原币种。
最终快速档 `run-Un1pa5` 与整合最新主线 `042b45f4` 的基准集成 `run-baqiu9` 均通过：5335 JS、43 组 Swift、Android JVM/Lint/Debug/Release、设置浏览器全绿，零跳过。修复检测发现的 PDF 会话退出时序与临时连接误拦截。产品代码 `c5ec309f` 已按授权合入 master 并推送；Mac 发布检查 17/17、正式预算设置实点通过，iPhone 0.7.24（66）无线原位安装及首启完成。两端安装前后和首启后数据核对通过，备份保留；未调用真实付费 API。GitHub 跨平台 CI 尚有审计 / 旧 Swift 编译器 / 页面测试失败，历史对比与尚未确认的部分均如实记录。[链路、边界与完整证据](docs/api-budgets-20261205.md)。

## 2026-12-05 — 回复结束后 30 秒恢复默认人物

四档从流式文字开始显示侧脸，回答保存 30 秒后恢复本档默认姿势。切到后台和离开聊天都沿用原截止时间，下次输入提前复位。修改仅在桌面聊天显示与 iPhone 原生聊天背景，沿用原四档图。桌面 8 项相关用例、四档到期和模拟挂起边界，以及 Swift 时间边界已验证。按用户要求仅合并推送，本次 iPhone 安装延后。

## 2026-12-05 — 暗金回结与斜穗人物

用户选定 A6 和 P2 并授权合并、推送、原位更新 Mac 与 iPhone。12 个姿势保留既有眼神、手部和剑形，开场描线跟随新造型。[专项验证与设备回执](docs/portrait-ribbon-release-20261205.md)。

## 2026-12-05 — 更新现用 MCP 与媒体 CLI

升级小红书、浏览器读页和 MCP 协议依赖；Markdown 转 PDF 迁到维护者的新包与受支持的渲染器，保留已有授权和工具 ID。本机新版本已验证公开读页、视频抽帧、语音转写和临时剪映草稿。最终范围回归 3583 项全部通过，回执 `run-fQxwu9`。与语音主线的合并集成 5307 项 JS、42 组 Swift、Android、设置浏览器通过（`run-EAwmbu`）。[前后版本与实测](docs/audit/mcp-media-editors-20261205.md)

## 2026-12-05 — 社交 MCP 与媒体编辑工具盘点

复查七个在线 MCP、相关 CLI 和编辑器兼容性。三个公开作品返回笔记正文或作者文案；FFmpeg 临时素材探针通过。新增候选的费用、账号前提与本机验证范围见[选型清单](docs/audit/mcp-media-editors-20261205.md)。

## 2026-12-05 — 实时语音合入主线与推送

用户授权 `gitpush 合并master`。主线基准 `123e5858`，语音实现 `67e3cdbe`；最终集成 run-svonuU：633 个 JS 文件、5305/5305 项，42 Swift、Android 四阶段及设置浏览器均过，零失败 / 取消 / 跳过 / 隔离复测。运行文件指纹核对一致，之后仅补文档。快进合并与普通推送回执保存在 `.tmp/direct-voice-20261205/push-master-*`，其他线程总览 WIP 保留。未覆盖安装，真实语音 API 与声学待验。[交付与证据](docs/direct-voice-20261205.md)。

## 2026-12-05 — 实时语音不再限制服务商名单

按用户纠正，原通话按钮保留，配置改为多条 UUID 连接和声明式 WebSocket JSON PCM16 协议。地址、模型、鉴权、音频采样率和事件字段可编辑 / 导入；GPT-Live、Seeduplex、Gemini 只是模板。旧钥匙串记录保留，新连接不借用旧密钥。自定义嵌套协议和 Gemini 回环、取消和静音通过；快速档 run-5zQGYW：223 文件、1613/1613 JS、42 Swift、Android / 浏览器均绿。Mac 实点发现编辑框撑高并修复，补验 run-VodkJk 仅 4 个 JS 文件 / 25 项与 42 Swift，通过；最终 Mac 编译和协议文件导入、iPhone 保存 / 重启 / 缺 API UI 2/2 通过，规则零新增。未合并 / 推送 / 安装，真实厂商通话与公网延迟未验，合入前另跑最终基准集成。[协议与验收](docs/direct-voice-20261205.md)。

## 2026-12-05 — 现有通话按钮仅接实时语音模型

用户纠正后，移除本线程新增的独立语音页 / 窗口 / History 入口，原通话按钮与面板接持续实时音频。没有语音 API 时原位提示配置；字幕不进 Agent、不触发审批或 TTS，草稿保持，静音 / 挂断 / 切换对话有边界检查。修正通话期间普通回答自动朗读互斥和英文按钮漏译。快速档 run-jtM2Nu：223 个 JS 文件、1613/1613 项，42 Swift 及 Android/浏览器均过、零跳过；Mac 原按钮实点与编译、iPhone 原生 UI 2/2、20 条规则零新增。入口修正 `884e900d` 的基准集成 run-vE3DKX 5305/5305 项及各平台全过；随后刷新去重 `cbaf886a` 单独补 Mac 编译、iPhone UI 2/2、最终快速 run-E1khVI 1613/1613 项及各阶段通过，不重复全仓。合入前以最终提交再做基准检查。未合并 / 推送 / 安装，真实 API 与声学延迟未验；iPhone 保持前台通话。详见[实施与证据](docs/direct-voice-20261205.md)。

## 2026-12-05 — 独立实时语音页面

用户选择 Melo 内独立页面。Mac 与 iPhone 通话入口直接连接 GPT-Live / 豆包语音模型，独立 API 配置；没配不能通话。持续上传与逐块播放不再等待系统转写或整段回复，通话不进入聊天 Agent。配置沿用本设备钥匙串。双协议连续两轮、静音、超时、断线与关闭后零上传夹具通过；桌面聊天 / 语音 / 翻译专项 62 项通过，iPhone 正常入口 UI 已通过。实测修正英文设置 sheet 与旧按钮说明。最终快速档 run-AX1uTF 1610 项 JS、42 Swift 及 Android/浏览器通过，基准集成 run-WfN8fB 5302 项 JS 与所有阶段通过；实现提交 `378c42db`。零对话入口与旧壳更新提示已补验。真实账号 / 声学 / 延迟未验，未安装或推送。详见[链路和证据](docs/direct-voice-20261205.md)。

## 2026-12-05 — Mac 开场默认有声

按用户要求，Mac 正式窗口的开场直接播放钢琴和英文播报，可点喇叭关闭。本次小改动按指示跳过测试，单独推送。

## 2026-12-05 — iPhone 开场静音与主动播放

实体机 63 反馈确认静音时图标误亮，手动点按仍受系统静音限制。64 版默认显示斜杠，仅当两次无声系统提示的实测时长符合完整播放时自动启用环境音。点按开启使用媒体播放类别，可补播错过的台词；用户选择优先于迟到的检测。设备数据及桌面默认行为不参与此变更。已认可只覆盖 iPhone 64。边界与实测记录见工作副本 `.tmp/mute/`。

## 2026-12-05 — 《回廊》钢琴开场预览

用户选定 20 秒的《回廊》近音钢琴原曲与定稿英文女声。桌面点喇叭开启，iPhone 本地开场随系统响铃／静音，可点按关闭。两句语音各播一次，等待时只有音乐循环，离开开场停止。实测桌面慢启动、连续两次循环、iPhone 模拟器环境音自动开启与手动关闭，开场专项 14 项通过。授权两端原位更新，iPhone 构建 63；工作副本验收与调用链见 `.tmp/piano-opening/`。

## 2026-12-04 — 开机静音图标与英文播报预览

首屏默认显示带斜杠的喇叭，手动开启后呈现声音波纹并播放本地英语播报。可点按的离线预览及有声成片已交付，安装需逐次确认。按试听反馈给人声加入轻微频移，新旧响度接近，两个台词均可识别。重新核对了竖剑原图、三态预览及旧出图脚本。

## 2026-12-04 — 四档人物随当前对话输入、思考、阅读切换

桌面与手机共用三种定姿。前三档正脸、托腮、侧脸，最高档双手立剑、正中立剑遮住鼻梁、侧脸斜剑。星辰与肩发轮廓独立运动。已按要求逐帧复核旧素材，移除了会自动回正的整段影片。隔离浏览器与 iOS 模拟器核对了四档切换及减少动态。快速档 run-Cn5Hol 与集成档 run-ULFUU7 通过，详见 [人物状态切换验收](docs/portrait-reading-cycle-20261204.md)。

## 2026-12-04 — 五个分支集成到 master

基线 `10868b56`。推理人物 `3041ed1d` 和聊天预览 `82a2610a` 共用同一轮聊天事件，合并后验证了四档、未知档回退、草稿和最终回复。隔离开发工具 `530f4f6d` 新增的界面词条已在手机端同步。Android 语音与设备操作 `b17f1965`、界面稳定检测 `5d8d9ef4` 的共有历史只合入一次。

快速档 `run-ppvylG` 通过 4,964 项 JS，基准集成档 `run-GbjiC4` 通过 5,294 项 JS，两轮均零跳过。42 组 Swift、390 项 Android JVM、Lint、Debug/Release、设置浏览器、Mac 壳编译、iPhone 模拟器构建与 Android 测试 APK 构建通过。早轮发现的文档链接、场景清单和原生翻译已修正；隔离工作树所需的嵌入模型与桌宠媒体从本机资源补齐并复验。工作树旧草稿、截图、模型与暂存备份保留在原处。本次验收使用测试数据，未做设备安装。

## 2026-12-04 — 主路由已发布至 Mac 和 iPhone

主线实现 `ae2418fa` 已推送。最终集成通过 5,253 项 JS、42 组 Swift、Android 和浏览器检查；Mac 发布检查 17 项全绿。两端均已原位覆盖，实际启动后核对了原账号配置、聊天和原图。[发布回执](docs/router-delivery-20261204.md)

## 2026-12-04 — 主路由分发与交付

成员整题答案直接进入主路由验收，双端跟踪补派缺口与耗时。用户要求保留风险判断和操作审批。天气夹具减少一次模型调用。快速档 `run-9KnJZ9` 通过 3,173 项 JS、42 组 Swift、Android 与桌面设置浏览器验收。详见[实施与验收](docs/router-delivery-20261204.md)。

## 2026-12-04 — melo ui：按推理强度显示人物与三星

在聊天页按本轮连接或模型公开的推理档位选择四种人物。未知回到原中档，中档及以上显示冰火雷星辰。最高档在正面、侧脸、双手举剑三张定姿间直接切换，剑和手像素锁定。已在桌面 Chromium 和 iPhone 原生模拟器验证切换与减弱动态，逐帧检查两段预览的唯一切帧、剑及袖肘留白。实现位于功能分支，发布待定。详见 [推理强度人物](docs/reasoning-portrait-20261204.md)。

## 2026-12-04 — melo ui：聊天人物状态接入

本机 master 已合入 `0c25c89a`。对话等待模型时拳峰托下巴，执行工具或查看其他仍在后台运行的对话时低头侧转约 45°，开始回复、结束或取消时复原。两段按原关键姿态重新采样为 48 帧/秒、各 6 秒，逐帧解码确认每段 288 个不同画面。Swift 原生使用透明 HEVC；桌面 WebKit 和 Chromium 分别实测动态 WebP 和透明 VP9。测试模型驱动实际桌面发送界面和 iPhone 模拟器，核对切换、减弱动态与透明边缘；用户实体机已从 0.7.24（58）原位升级到（59）并启动。安装前后及首启复核 19 段对话、221 条消息、6 个 Agent、27 张原图及配置，签名与钥匙串访问组一致。最终快速档 `run-4pQ8Uk`、基准集成档 `run-vxjk7u` 通过（集成 5,247 项 JS、Swift 与浏览器）。早期预检提示索引未更新，首轮快速档发现聊天功能导入越界以及补充信息测试的原生进程退出；修复导入与索引，补充测试单独复核通过。最终集成的任务空间浏览器用例首次超时，运行器串行复测通过。验收、逐帧报告与真机回执在功能工作副本 `.tmp/opening-qa/v59/`。[实施与验收](docs/opening-and-chat-figure-20261204.md)

## 2026-12-04 — melo ui：iPhone 开场胸像构图

实现 `d3453799` 已合入本机 master。手机竖屏开场把淡金发胸像从约 70% 屏宽放大到约 93%（以最外侧发梢计），以标题与胸像的实际高度排版，星体轨迹单独以屏宽为界。桌面与对话页沿用原构图。四种手机尺寸、两种桌面尺寸、iPhone 模拟器开场与实际工作区均已检查。快速档 `run-zjSOcZ`、基准集成档 `run-BoAekD` 通过，集成覆盖 5,247 项 JS、Swift 与浏览器。实体 iPhone 已原位从 0.7.24（57）升级为（58），首启后核对 19 段对话、221 条消息、6 个 Agent、27 张原图及连接设置。初次全集的图片聊天用例在断言完成后触发 ONNX 原生退出崩溃，隔离用例通过，同范围全集以较低并发重跑通过。另外的四个角色状态动作为独立预览，每段 8 秒，样片在预览目录的「人物状态动作」，未接入运行时。取景与装机回执在专用工作副本的 `.tmp/opening-qa/v58/`。[实施与验收](docs/opening-and-chat-figure-20261204.md)

## 2026-12-04 — 聊天草稿、三步预览与手动任务空间

三端聊天保留可读草稿，执行预览最多三条。桌面同步首字与阶段绘制、提前呈现最终正文；手机审批让出任务空间。快速档 `run-YVkIqa` 通过（2,730 项 JS、42 组 Swift、Android 和设置浏览器），iPhone 模拟器原生点击通过。详情见 [变更与验收](docs/reply-preview-20261204.md)。

## 2026-12-04 — melo ui：M 胸针与立体粒子星体

实现 `59221bd7` 已合入本机 master。原花形肩扣换为暗金 M，三颗星由独立光点构成，无实体球面。共享 72 帧的三维粒子投影，发丝动画和文字输入继续工作。快速档 `run-iZ4HxL` 与基准集成 `run-HiFO25` 均通过，集成档覆盖 5,247 项 JS、Swift、设置页浏览器。Mac 原生窗口、iPhone 模拟器和键盘均已核对。实体 iPhone 通过个人热点从 0.7.24（56）原位更新为（57），安装及首启后核对 19 段对话、221 条消息、6 个 Agent、27 张原图与原连接设置。工作副本的 `.tmp/opening-qa/v57/phone/release-verification.json` 保留回执。[实施与验收](docs/opening-and-chat-figure-20261204.md)

## 2026-12-04 — melo ui：4.0 开场、聊天胸像与三色星尘

实现 `072d8ee9` 已合入本机 master。开场采用均匀黑底，聊天使用到胸口的 1632 × 1032 透明图层。肩线留光，双侧发束与三颗无符号粒子旋涡独立运动，降低动态时静止。快速档 `run-aoqOB3` 通过 1,102 项 JS，基准集成 `run-ppVmrF` 通过 5,247 项 JS，同时通过 Swift 和设置页浏览器验收。已核对 Retina Mac 窗口、iPhone 模拟器和键盘，0.7.24（56）签名与资源校验通过。实体 iPhone 通过个人热点由 0.7.23（55）原位更新至 0.7.24（56）并启动。安装后与首启后核对 19 段对话、217 条消息、6 个 Agent、27 张原图与模型连接偏好。真机截图 1320 × 2868，已看见原对话与新胸像。回执见专项目录的 phone/release-verification.json。[实施与验收](docs/opening-and-chat-figure-20261204.md)

## 2026-11-28 — 电脑版编程能力第一期

接续用户选定的方案 A。Git 项目可读取仓库规则、重跑检查并按行读取长输出。实时命令可以单独停止，随后继续同一轮。实现 `8953cc6b`。快速档 4,868 项 JS，基线集成档 5,244 项 JS 全绿，已在浏览器核对桌面和紧凑窗口。[第一期实施记录](docs/coding-phase1-20261128.md)

## 2026-11-28 — melo ui：Mac B 版覆盖安装

Mac 正式应用已原位覆盖并普通启动，当前为 B 版（8239de0810b0）。设置页已在实际窗口打开。33 段聊天、752 条消息、6 个 Agent、1 个项目、20 张生成图、3 个模型连接核对通过，当前连接报告凭据可用。 发布检查 17/17 通过。[安装与数据回执](docs/mac-glass-install-20261128.md)

## 2026-11-28 — melo ui：右侧银河移除与 iPhone 原位更新

两端详情面收去额外银河，卡片与浮层透明度提高约 6 个百分点。实现 `625cacd9`。iPhone 18 Pro Max 已由 0.7.22（54）原位更新至 0.7.23（55）并启动。安装后与首启后分别读取完整容器，核对 19 段对话、217 条消息、6 个 Agent、27 张原图和原连接配置。快速档 `run-zTRD37` 通过 2,386 项 JS；Swift 回归、Android 和设置浏览器通过。iPhone 模拟器测试覆盖资料编辑与取消、模型连接弹窗、嵌套文件页与返回。[变更与设备回执](docs/glass-iphone-install-20261128.md)

## 2026-11-28 — iPhone 设置与弹窗统一桌面 B 版

iPhone 设置和 Melo 自有弹窗共用桌面 B 版黑金烟色玻璃。系统降低透明度使用实色渐变，录入连接时滚动可收键盘。实现 `1d0a380d`。快速档 `run-rtQEKQ` 通过 2,485 项 JS、42 组 Swift、Android 与渲染资源校验。iPhone 17 模拟器普通和降低透明度均通过设置与嵌套 sheet 交互，普通模式还验证输入虚构密钥、保存、重开和再次编辑时的键盘操作。[范围与截图](docs/iphone-settings-glass-20261128.md)

## 2026-11-28 — 右侧工作区采用烟色玻璃 B

## 2026-11-28 — RSI 原生发布与保留数据的恢复

同机 Xcode 沙箱、发布助手、Mac 和 iPhone 独立备份、安装进度、失败接续与回退入口已接线。手机只读同步。本地工具链及原签名包已登记，未执行测试或覆盖安装。[配置与回执边界](docs/rsi-native-release.md)


右侧五个模块和弹窗统一为 B 版烟色玻璃，资料页支持只读摘要和按需编辑。产品提交 `9e01bf29`。隔离 Chrome 与 800×500 WKWebView 交互通过，快速档 `run-UCXL69` 的 2,287 项 JS、Android、共享渲染与设置浏览器通过。[范围与回执](docs/settings-smoked-glass-20261128.md)

## 2026-11-28 — 方案 B 开发工具与 iPhone 模拟器

已选 B，完成隔离文件工具、代际对照控制、模拟器输入与观察、双端进度检查点的源码接线。本地分支 `codex/rsi-tools-20261128`，已准备开发镜像与本机 AXe。按用户要求暂缓运行回归，实际模型、模拟器、独立发布与真机验收未执行。[工具审计与交接](docs/rsi-tooling-20261128.md)

已选 B，完成隔离文件工具、代际对照控制、模拟器输入与观察、双端进度检查点的源码接线。本地分支 `codex/rsi-tools-20261128`（实现 `4a4296f2`），已准备开发镜像与本机 AXe。按用户要求暂缓运行回归，实际模型、模拟器、独立发布与真机验收未执行。[工具审计与交接](docs/rsi-tooling-20261128.md)

## 2026-11-26 — 实时语音主线与双端覆盖安装

实时语音修复已合入并推送 GitHub master，产品提交 `d117f978`。Mac 正式发布检查 17/17 通过并已普通启动。iPhone 0.7.22（54）原位覆盖并首启。两端聊天、图片和原连接配置已核对。[发布与数据核对](docs/live-voice-dual-install-20261126.md)。

## 2026-11-26 — 实时语音路由和天气直答修复

开发分支修复 Mac 和 iPhone 实时语音八项审计问题。天气复用原连接，核实预报后交付；聊天 Agent 移交、权限撤销及屏幕审批继续生效。真实公共预报加本地语音服务中位数 3.57 → 3.34 秒，固定预报原连接等待场景 12.01 → 1.17 秒。实现 `80ea1059`；基准集成 `run-RIAYks` 通过 5,221 项 JS、42 组 Swift、Android 与设置页浏览器。Mac 签名及 iOS 模拟器构建通过。[八项修复、实测口径与验证记录](docs/live-voice-fixes-20261126.md)。

## 2026-11-26 — 实时语音代码审计

复核放宽分流后的双端行为。发现草稿误执行、非地名进入天气请求、风险路由等问题，旧回归仍全绿。见[审计报告和离线复现](docs/live-voice-routing-review-20261126.md)。

## 2026-11-26 — 语音直答天气、翻译、心算和常识

Mac 与 iPhone 共享天气查询和直答路由。已接入公共实况与预报，并验证按城市追问、权限和供应商移交。实现 `c0d81914`，快速档 `run-OAv4zK` 通过 5,217 项 JS、42 组 Swift 和设置页浏览器验收。详情见[执行记录](docs/live-voice-weather-20261126.md)。

## 2026-11-21 — 独立语音 API 与双重路由

用户选定双重路由（9/10）。Mac 与 iPhone 可分别保存 OpenAI GPT-Live 和豆包 Seeduplex。两端共享本机判断，任一路要求移交时沿用当前聊天模型与屏幕审批。语音直答保存在原聊天。两种协议的本地 WebSocket 验证与两端设置操作见[验收记录](docs/live-voice-routing-20261121.md)。实现 `5404cefe`。基准集成 `run-N8hQeB` 通过 5,216 项 JS、42 组 Swift、Android 与设置浏览器；模拟器已用保存的测试密钥完成 TLS 握手。正式供应商账号和实体声学待验。

## 2026-11-19 — Mac 与 iPhone 原位覆盖安装

语音与桌面布局修复已推送 GitHub master。Mac 17 项发布检查通过，正式窗口已打开原工作区。iPhone 已从 0.7.20（52）覆盖到 0.7.21（53）并进入前台。两端原有聊天、账号连接设置和图片已与安装前备份核对。[双端回执](docs/voice-ui-dual-install-20261118.md)

## 2026-11-18 — 桌面布局与双端通话组合验收

通话 5ce380e3 与桌面 UI 54c96302（交接 f7f6a365）合入本地主线。组合档 run-Ectx92 通过 5213 项 JS、41 组 Swift、Android 四项及设置浏览器，零失败、跳过或复测。首轮隔离树缺少桌宠素材和内置检索模型，接入相同版本的本机素材后完整重跑。Mac 原生 WebKit 100% / 125% 页面缩放实点和临时 iPhone 模拟器重拨通过。发布与实体声学验收待办。[语音证据](docs/voice-call-audit-20261118.md) · [桌面证据](docs/desktop-ui-reachability-20261118.md)。

## 2026-11-18 — 桌面遮挡与操作可达性（Codex）

按主线程授权在独立工作树修复实际遮挡，保留黑金/神经场景。输入区换行、浮层独立滚动、工作面不再被焦点推走；紧凑侧栏文字避开粒子，补修 WKWebView 冷启动摘要挡住历史聊天。语音控制器由主线程处理，未动正式数据、未合并/安装/推送。
代码 `54c96302`；快速 `run-VLsHY7` / 集成 `run-WgddKf` 各 JS 899/899，0 失败/取消/跳过、无复测，Android 四项、对应 Swift 与设置浏览器通过。Chrome 五尺寸、长内容/草稿、浮层、任务记录/缩放、动画/静态侧栏及主线程 WKWebView 800×500 冷启动实点通过。真实模型/麦克风/正式 App 安装未验。[执行链、截图与验收边界](docs/desktop-ui-reachability-20261118.md)。

## 2026-11-18 — 修复 Mac 与 iPhone 的实时通话播放

重拨后旧回答只保存到原聊天。播报与通话和轮次绑定，插话只匹配真正开始播放的内容。系统音色本地分句，服务端合成跟随原生播放回执。快速档 run-eGP61m 通过 490 项 JS 和 41 组 Swift；临时 iPhone 模拟器完成重拨回归；桌面定稿到播放指令节省约 0.75 ms。实体出声和蓝牙待测。[方案与证据](docs/voice-call-audit-20261118.md)。

## 2026-11-18 — 实时语音通话优化建议（Codex）

桌面控制器与双端共享 Swift 引擎的离线探针复现了跨通话迟到回复、预取脱离播放进度及短句回声误判。语音 JS 27 项和 Swift 通话组通过。本次交付为方案，真机声学数据待测。[证据与验收指标](docs/voice-call-audit-20261118.md)。

## 2026-11-16 — 桌面数据目录恢复（Claude）

用户："跑完了，帮我核对"，核对发现恢复没有生效；用户随后说"你来恢复"。
做法：退出桌面 Melo，在终端面板执行 `restore-keep.py --apply`（只改名、不删除），输出 34 个文件全部与备份清单一致。独立核对 6 个 Agent、33 段对话、33 个对话文件与 11-05 备份逐一一致；受损的两份以 `*.damaged-20261110` 留在原地。23:57 重新打开 Melo，读的是恢复后的数据。
没有做：受损副本和 11-10 留在真实目录里的测试记录没有删，等用户决定。[事故记录](docs/incident-test-isolation-20261110.md)

## 2026-11-16 — 桌面通话入口改版：带文字的「通话」按钮，首页也能开始（Claude）

用户："数据恢复好了，桌面已打开，但是实时对话的按钮在哪，这个ui设计还是有问题。"截图核对：打开后停在新对话页，那里根本没有通话按钮（只在已有对话里画）；对话页里也只是一个和朗读同图标、没有文字的小按钮。给了 A 带文字按钮（8.5）/ B 放在 Agent 选择旁（7.6）/ C 发送键兼作通话键（7.4），用户选 A。
做法：总览、新对话页、对话页的输入区都有「〰 通话」，和"多 Agent 协作"同样的药丸形、金色字；通话中变成提示色的「● 挂断」，面板里不再重复放挂断。没有对话时开始通话，第一句话像打字一样新建对话，通话跟着移进去，不会发进总览底下仍选着的旧对话；切到别的对话照常挂断。
另外发现：用户以为数据已恢复，实际没有（主 Agent 仍叫 Fixture、只剩 2 段对话、没有恢复记录），已请用户先退出 Melo 再执行恢复命令。
验证：快速档 `run-SmJAlo` 全绿（JS 851 项 0 失败 0 跳过、Android 四项、设置页浏览器验收）；隔离预览（临时数据目录、模拟回复、模拟原生通道）里三个页面和 1080 px 最小窗口都核对过；五处新逻辑各自去掉后对应测试都会红。iPhone 没有改。[方案第 12 节](docs/realtime-voice-plan-20261116.md)

## 2026-11-16 — 实时语音对话装到两端（Claude）

用户："装到两端"（实时语音对话做完后，问要不要装到电脑和 iPhone 做真机验收，用户选了这一项）。
iPhone：0.7.19 (51) 覆盖为 0.7.20 (52) 并首启。签名 11-14 已过期，用 `-allowProvisioningUpdates` 换了新描述文件（证书不变，11-23 22:30 到期）；换描述文件后要用户在手机上点一次"信任"才能启动。装前三次、装后、首启后共五次整份读取数据容器，18 段对话、209 条消息、6 个 Agent、27 张原图都不变。
电脑：`release:verify` 17 项全 GREEN（JS 5,208 / 5,208，0 跳过）并原位覆盖；真实数据目录前后 7,513 个文件没有变化。数据目录仍是 11-10 受损的状态，所以装后没有正常启动；恢复命令要用户自己执行。
中途：colima 的 Docker 虚拟机当天早上就停了，残留进程让 `docker` 命令全部挂起，发布检查跑不了；结束残留进程被权限系统拦下，用户说"你来重启"后才处理。
没有验证：两端都还没真正打过一次语音通话（麦克风、回声消除、识别、真实模型）。[安装回执](docs/realtime-voice-plan-20261116.md)（第 11 节）

## 2026-11-16 — 实时语音对话：方案 A 级联全双工，桌面 + iPhone（Claude）

用户："增加实时语音对话系统"。给了 A 级联全双工（8.2）/ B GPT-Live + 委派（6.5）/ C 双引擎（7.7）三个方案，用户选 A，平台选"桌面 + iPhone 一起"。
做法：点通话按钮后一直听；说完（静音约 0.8 秒，可调"说完后等待"）自动作为"语音轮"发出。回复走所选模型和完整 Agent（工具、记忆、审批照常），核对后的回答按句读出：桌面用该 Agent 的服务端音色，iPhone 用系统声音。朗读时直接开口就打断；回复进行中说的话作为补充；说"停 / 算了"取消这次回复；审批只在屏幕上点。
三端同源：语音轮提示词、读出规则、停止词、时长都在 agent-loop.json 的 `voiceTurn` 节，桌面 JS 和 iPhone Swift 跑同一份 30 条夹具。Mac 与 iPhone 共用一份 Swift 通话引擎（回声消除，播放走同一个音频引擎）。
顺带修正：被中止的朗读合成以前会被当成声音包故障而重启本机声音包（平时朗读的停止也会碰到），现在不会。
与方案的差异：没接 SpeechAnalyzer（用 SFSpeechRecognizer，能端上就端上）；桌面窗口隐藏时通话不挂断；iPhone 没有 Agent 说话风格字段。
验证：快速档因改到共享契约与公共边界扩为全量，`run-AosjeK` 全绿：JS 5,201 项（0 失败、0 跳过）、Android JVM / Lint / Debug / Release、Swift 编译与全部 41 组、共享渲染预检、设置浏览器验收，用时 239 秒；之后面板提示的修正单独跑快速档 `run-pUhuXa`（347 项全过）；iPhone 模拟器整包编译、桌面壳编译通过。提交 `adbb6145`（本地，未推送）。每个修复类测试都在去掉修复后确认会红。
没有验证：真实麦克风、回声消除效果、识别准确率、真实模型（需要真机和用户在场）。桌面壳没有重编安装、手机没有重装（签名已到期），装上新版本之前用不了；桌面真实数据目录仍待用户恢复。[方案与实施记录](docs/realtime-voice-plan-20261116.md)

## 历史进度索引

旧条目全文与证据保留在归档中；下列只作接手索引，不替代原始结论。

- [2026-12-02 — Agent Board skill 库接入＋Fold6 装机（Qwen4 Max）](docs/handoffs/progress-archive-20261213.md#entry-001)
- [2026-11-28 — 评测在模拟器上跑通，settle 拿到第一个真实读数（Claude Opus 5）](docs/handoffs/progress-archive-20261213.md#entry-002)
- [2026-11-28 — settle 的结束原因进 trace（Claude Opus 5）](docs/handoffs/progress-archive-20261213.md#entry-003)
- [2026-11-28 — settle 接上采样端与动画检测（Claude Opus 5）](docs/handoffs/progress-archive-20261213.md#entry-004)
- [2026-11-28 — 动作后等待改为条件化 settle，参照 OpenPhoneUse（Claude Opus 5）](docs/handoffs/progress-archive-20261213.md#entry-005)
- [2026-11-16 — 用户授权安装后台交付修复Fold6（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261213.md#entry-006)
- [2026-11-16 — 后台任务交付生命周期修复（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261213.md#entry-007)
- [2026-11-16 — 静态桌宠与UI capability合并安装Fold6（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261213.md#entry-008)
- [2026-11-16 — 静态桌宠选项，复用原双击语音（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261213.md#entry-009)
- [2026-11-15 — Android UI capability-driven 整段输入（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-001)：用户允许改且明确不得围绕计算器special-case。
- [2026-11-15 — 用户授权覆盖安装 Fold6 keyguard 修复版（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-002)：用户明确“覆盖啊”，23:30覆盖安装 bbabc4d6 Debug APK，版本仍0.10.13/37；install -r Success，手机base.apk SHA-256与已测试构建一致（14fa13b1…。；提交 bbabc4d6
- [2026-11-15 — 定向处理 keyguard 的 ApplicationSharedMemory 异常（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-003)：用户诊断截图：keyguard / UID2000 / MainLooper=true / ApplicationSharedMemory not initialized，尚未到建屏。
- [2026-11-15 — 用户授权安装 Fold6 自检诊断版（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-004)：用户明确“安装”，22:24 覆盖安装 9cc216ce Debug APK，版本仍0.10.13/37；install -r Success，手机base.apk SHA-256与已检查构建一致（58ce4eae…。；提交 9cc216ce
- [2026-11-15 — Fold6 Shizuku 自检补齐失败步骤与原因（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-005)：用户截图确认 system_api_unavailable / IllegalStateException；授权和 probe 已通过，根因尚未确认。
- [2026-11-15 — 最新后台操作/提示版本覆盖安装 Fold6（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-006)：用户：“我手机连上了 安装一下”。；提交 a638fecb
- [2026-11-15 — 后台状态条与最近步骤改为可读中文（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-007)：用户同意把内部 tap/type_text 等提示改成人能读懂的说明。
- [2026-11-15 — 官方后台回归结果与凭证行测试时序修正（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-008)：官方隔离 connected 188 项，8 个报告 failure：6 个未 opt-in 的真实模型/测速探测，两个实际失败为既有 WebGL 渲染用例和设置页凭证行。；提交 6cb69305
- [2026-11-15 — 后台驱动与 Android Shell 核心链路接入（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-009)：用户选定 Shizuku 后要求人在外面时继续做、不管其手机；本轮只开发和测试本机 Emulator，没有连接、操作或安装用户手机。
- [2026-11-15 — 后台操作恢复：Shizuku 通道与建屏自检第一阶段（GPT-6.1 Sol）](docs/handoffs/progress-archive-20261205.md#entry-010)：用户要求继续参照 dsh-Go 完成后台操作，选定先用 Shizuku。
- [2026-11-15 — 按 dsh-Go 对齐的版本装到 Fold6（Claude）](docs/handoffs/progress-archive-20261205.md#entry-011)：用户："先把当前的安装"。；提交 e9e980db
- [2026-11-15 — 手机 Agent 按 dsh-Go 逐项对齐：读屏与操作、悬浮窗、系统工具；任务结束不回 Melo（Claude）](docs/handoffs/progress-archive-20261205.md#entry-012)：用户："完成任务后不要回到 Melo……返回 Melo 有什么意义呢你按照它那个逐项对齐,把我们的功能全部补好"。
- [2026-11-15 — 导航导错的复盘；较低思考强度与收尾跳过核对（Claude）](docs/handoffs/progress-archive-20261205.md#entry-013)：用户在 Fold6 上测"导航去公司"被导到 1 公里外的 Scots Club。；提交 c872168a
- [2026-11-14 — 手机操作每一步慢：实测与 Android 提示词缓存（Claude）](docs/handoffs/progress-archive-20261205.md#entry-014)：用户："我们先不做那个虚拟盘, 先把其他操作搞顺, 比如现在每次 模型操作手机很慢, 导航每一步都非常慢"。；提交 83c504ff
- [2026-11-14 — Android 手机 Agent 第一批：模型读文本大纲、14 个手机 Tool、新动作（Claude）](docs/handoffs/progress-archive-20261205.md#entry-015)：用户："参照 dsh-Go 重构手机 Agent""尽量细致的参考他的代码，先学来他的实现，再进行自己的修改和二次开发"。
- [2026-11-14 — 12 个没有并入的本地分支全部并入 master（Claude）](docs/handoffs/progress-archive-20261205.md#entry-016)：用户："检查一下这些没有提交的，全部都合并，然后 debug 一下，在 GitHub 上弄成最新最全版本。
- [2026-11-14 — 清单落实：删智能选模等 14 项，修 37 个核实过的问题（Claude）](docs/handoffs/progress-archive-20261205.md#entry-017)：用户看完上一条留下的清单后说："全按你推荐的来吧。；提交 aaf3d70b, 721b5267
- [2026-11-14 — 死代码清理第二轮与检测提速（Claude）](docs/handoffs/progress-archive-20261205.md#entry-018)：用户："去逐行扫描代码 看一下有没有废的空的没用的 帮我清理掉 然后看看有什么优化空间 每次检测太久了"。；提交 878b2ba8, c5ee2c6b, 06791f79, 12ac7eee, f3ad5586
- [2026-11-12 — 死代码清理与检测成本方案（Codex，11-13 完成）](docs/handoffs/progress-archive-20261205.md#entry-019)：用户要求逐行扫描并删除无效代码、提出检测优化方案。
- [2026-11-10 — 审计遗留项逐条核实，再修 97 处；双端已覆盖安装，未推送（Claude）](docs/handoffs/progress-archive-20261205.md#entry-020)：用户看完上一条的记录后说“能修的都修 然后 gitpp 手机电脑都覆盖安装”。；提交 84437476, 9b070cf2, 5ec0f5cd
- [2026-11-10 — Android 接上延迟修复；Agent 全链路审计修 43 处，追到"停止回复会带崩 Android 内核沙箱"（Claude）](docs/handoffs/progress-archive-20261205.md#entry-021)：用户要求"安卓也改吧，然后整个 agent 这块再去看看有没有什么逻辑错误，还有和 ui 不统一的地方"。；提交 bed3b43c, 099a1c3b
- [2026-11-10 — 回复延迟七项修复，及一次测试夹具写入真实数据目录的事故（Claude）](docs/handoffs/progress-archive-20261205.md#entry-022)：用户看完复核后要求"都去修一下"。
- [2026-11-10 — 回复延迟复核与当前版本实测（Claude，只报告）](docs/handoffs/progress-archive-20261205.md#entry-023)：用户反馈简单问题要等一两分钟。
- [2026-11-09 — 双端回复延迟修复（Codex）](docs/handoffs/progress-archive-20261205.md#entry-024)：按用户授权完成，基准 a3d6859b，独立分支 codex/reply-latency-20261109；保留账号数据，不安装/推送。；提交 4b46fa9e
- [2026-11-09 — 双端提问到回复的延迟审计（Codex）](docs/handoffs/progress-archive-20261205.md#entry-025)：用户反馈电脑/iPhone 都慢，基准 84437476，本轮只审计与记录。；提交 84437476
- [2026-11-08 — 语音交接分支装上 Fold6，数据与无障碍保持](docs/handoffs/progress-archive-20261205.md#entry-026)：用户把手机连上电脑，按此前计划安装语音交接分支（Claude 执行）。
- [2026-11-08 — 让语音助手把手机操作交给 Melo，确认也用说的](docs/handoffs/progress-archive-20261205.md#entry-027)：用户要求按方案把自己的语音助手（dev.andrewzhou.voice）和 Melo 的手机操作连起来：语音里说"去小红书搜一下"，Melo 用自己的全局模型与规则执行，结果回给语音念出。；提交 7dd8f0c
- [2026-11-07 — Agent 列表只留默认与自定义、任务空间改名、背景静止、无合同任务显示核验（Claude）](docs/handoffs/progress-archive-20261205.md#entry-028)：用户复看后提了四件事，并要求合并 Codex 的模型设置后执行 git pp。；提交 2f76aa2d, 701e43f5, f3df7d5a, a0daa408, 923f43e3
- [2026-11-07 — 模型设置合并、双端覆盖与数据恢复（Codex）](docs/handoffs/progress-archive-20261205.md#entry-029)：- 用户授权正常推送 master、原位更新双端；设置 81ae41a5 与远端 6bb8da28 合并为 701e43f5，已推送并回读一致。
- [2026-11-07 — 模型连接设置与智能选模停用（Codex）](docs/handoffs/progress-archive-20261205.md#entry-030)：- 用户明确选择整体关闭智能选模；三端产品入口固定模型，旧策略不再判型、跨连接或升档，对应设置移除。；提交 81ae41a5
- [2026-11-07 — 统计 Melo 在 Claude 上的累计 token，按 Fable 5.1 牌价折算](docs/handoffs/progress-archive-20261205.md#entry-031)：Claude：用户想知道整个 Melo 在 Claude 上用了多少 token、算上 KV 缓存后按 Fable 5.1 价格值多少钱。
- [2026-11-07 — 作战大屏复看修复：主 Agent 只路由、快速档停止规则、社交检索成员（Claude）](docs/handoffs/progress-archive-20261205.md#entry-032)：用户在手机上复看一次简单检索（5 分 40 秒、结果残缺、附白图），列出六类问题；审查见 [war-room-routing-review-20261107](docs/war-room-routing-review-2。；提交 d98e7642, bfc382b9, 7c1ee400, 9efc3d1e
- [2026-11-06 — 作战大屏（布局 A）移入产品：全屏任务空间、线框蜘蛛执行、数字可追踪、回复时自动弹出（Claude，已合并到 master）](docs/handoffs/progress-archive-20261205.md#entry-033)：用户确认原型后要求执行：界面与任务对齐（「工具调用」区域其实算进了网页搜索）、所有数字与记录可追踪、回复时自动弹出、电脑与手机都能手动旋转缩放。；提交 03f9db4d
- [2026-11-05 — 任务空间 C 方案：星核主控、实时评估作战台、全局 / 跟随 / 自由视角（Claude，随布局 A 合并到 master）](docs/handoffs/progress-archive-20261205.md#entry-034)：用户看了「星核蜘蛛」作战大屏视频，选定 C：把主 Agent 的路由与评估画进三维任务空间，评估数据实时入场景，底部面板必须对应真实数据，设计语言与现有一致。；提交 4a85c4f, edf6f41, a2a8e31, 03e92a6, 8adc18c
- [2026-11-05 — Claude 修复复核 C1–C3（整轮账本收窄、审核规则按工具门控、成员切片按轮数）并推送](docs/handoffs/progress-archive-20261205.md#entry-035)：Claude：用户选定修全部 P2。
- [2026-11-05 — Claude 复核 Codex 批次（R1–R7 修复、任务评估 B、安装回执）— 只报告](docs/handoffs/progress-archive-20261205.md#entry-036)：Claude：复核 afdcce1..a3817f5 9 个提交（8 个已推送，iPhone 回执 a3817f5 仍在本机）。；提交 a3817f5, 5d1a514
- [2026-11-05 iPhone 覆盖安装](docs/handoffs/progress-archive-20261205.md#entry-037)：- 用户授权在原 iPhone 安装主线 a4ae796。；提交 a4ae796
- [2026-11-05 B 任务合同与自适应评估](docs/handoffs/progress-archive-20261205.md#entry-038)：- 用户选择 B，授权合并 master、推送与 Mac 覆盖安装；不运行 git pp。
- [2026-11-05 — Codex：内部编排缺陷修复与任务评估三方案](docs/handoffs/progress-archive-20261205.md#entry-039)：用户语音授权修审计R1–R7，新任务范围/评分策略先给三方案再选择。
- [2026-11-05 — Codex 复核近期主线组合（仅审计）](docs/handoffs/progress-archive-20261205.md#entry-040)：基准 afdcce1，实际新编排提交署名 Claude，连同已有 Codex 连接修复检查衔接。；提交 afdcce1
- [2026-11-05 — Claude 方案 A 收尾：限额收尾证据、预算扩展、任务级审批卡、岗位模型](docs/handoffs/progress-archive-20261205.md#entry-041)：Claude：用户选定全部最高分方案后分三批落地并推送。；提交 f6de67a, 4e56677
- [2026-11-04 — Claude 方案 A 阶段 2 三处修正与四次真实探针](docs/handoffs/progress-archive-20261205.md#entry-042)：Claude：阶段 2 落地后用桌面真实模型连跑四次 BIGBANG 长问题，逐次修正：(1) runSubAgent 的 32k 委派上限把成员第一次工作请求直接压进限额收尾——改为把成员份额（≤120k）作为 。；提交 35f5fd1, 42e992d, dbf5dff
- [2026-11-04 — Claude 方案 A 阶段 2：内部成员独立运行（预算分层、并行分派、会话背景）](docs/handoffs/progress-archive-20261205.md#entry-043)：Claude：A2 / A3 / A5（背景）合并落地。
- [2026-11-04 — Claude 方案 A 阶段 1：岗位目录按工具声明动态生成](docs/handoffs/progress-archive-20261205.md#entry-044)：Claude：用户选定审计方案 A（在现有内部岗位路由上分五阶段补齐）。
- [2026-11-04 — Claude 审计隐藏子 Agent 编排层（只报告）](docs/handoffs/progress-archive-20261205.md#entry-045)：Claude：用户问能否做一层用户看不到的子 Agent 架构（主 Agent 路由 / 分派 / 审批 / 整合，网页查询与工具调用交给不同子 Agent）。
- [2026-11-04 — iPhone 主线覆盖安装](docs/handoffs/progress-archive-20261205.md#entry-046)：设备启动与数据保留通过，Mac 授权后正常工作区通过。
- [2026-11-04 — 模型连接与 Agent 更新发布](docs/handoffs/progress-archive-20261205.md#entry-047)：本地 Mac 原位安装通过，GitHub master 从 889174f 快进至 3379718。；提交 889174f, 3379718
- [2026-11-04 — API Key 保存交互复查](docs/handoffs/progress-archive-20261205.md#entry-048)：桌面旧连接在补填模型时会产生空模型 ID 错误。
- [2026-11-04 — 系统 API Key 入口和多账号切换](docs/handoffs/progress-archive-20261205.md#entry-049)：修复 Codex 模式遮蔽 API 配置、同平台连接复用一个 ID 及同步误选账号。
- [2026-11-04 — iPhone 离开对话后继续，暂停后保留已完成的工具步骤](docs/handoffs/progress-archive-20261205.md#entry-050)：把系统进度界面留给离开前台时仍在运行的回复。
- [2026-11-04 — 自定义对话 Agent 按需分工](docs/handoffs/progress-archive-20261205.md#entry-051)：按用户选定方案实现内部岗位路由。
- [2026-11-04 — 任务空间工具分类及内部路由审计](docs/handoffs/progress-archive-20261205.md#entry-052)：修复 iPhone 打开网页落入模型区、工具数显示零的问题，保留旧记录并修正窄屏回放。
- [2026-11-04 — 合并 Android Organizer 并审计实际组合](docs/handoffs/progress-archive-20261205.md#entry-053)：本地 master 以 7a828ec 纳入 yrlf 的 fed7c134，最终源码 7a55331 包含延期提醒修正。；提交 7a828ec, 7a55331
- [2026-11-04 — 核对 GitHub 上其他贡献者的 Android 分支](docs/handoffs/progress-archive-20261205.md#entry-054)：Codex 按远端事件、提交和代码比较确认作者为 yrlf（Git 作者 Yang）。
- [2026-11-04 — 公开媒体预审修正](docs/handoffs/progress-archive-20261205.md#entry-055)：首次 git pp 为 C，已阻止推送。
- [2026-11-04 — Instagram、YouTube 等公开作品读取](docs/handoffs/progress-archive-20261205.md#entry-056)：Codex：桌面 6 个 Agent 默认获得公开媒体 MCP。
- [2026-11-04 — 默认站内读取与 MCP 检索修复](docs/handoffs/progress-archive-20261205.md#entry-057)：Codex：修复 MCP 目录、取消、结果交付与网页读取分级；小红书和抖音五个读工具默认授权现有和新 Agent，可单独撤销。
- [2026-11-01 — 让新皮肤成为同一只助手的外观](docs/handoffs/progress-archive-20261205.md#entry-058)：用户选参考图里的可爱Rubber Duck并要求会动。
- [2026-10-31 — 语音分段不能替用户决定发送](docs/handoffs/progress-archive-20261205.md#entry-059)：用户继续授权并反馈未说完就结束、识别差。
- [2026-10-31 — 让播放证据与主Loop终态共同决定完成](docs/handoffs/progress-archive-20261205.md#entry-060)：用户明确授权修改。
- [2026-10-31 — 定位已播放任务仍长时间后验的状态冲突](docs/handoffs/progress-archive-20261205.md#entry-061)：用户报告已经播放、后续检查过久。
- 2026-10-28 至 10-31 六条桌宠语音与手机诊断记录，见归档 [entry-062](docs/handoffs/progress-archive-20261205.md#entry-062) 至 [entry-067](docs/handoffs/progress-archive-20261205.md#entry-067)。
- [归档摘要（2026-11-10 压缩）](docs/handoffs/progress-archive-20261205.md#entry-068)：旧条目全文见 归档。；提交 a74a90d, 99b8ba7, dfc9269
- [归档摘要（2026-10-27 压缩）](docs/handoffs/progress-archive-20261205.md#entry-069)：旧条目全文见 归档。
