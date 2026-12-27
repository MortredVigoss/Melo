## 2026-12-27 — 方案 C 合并前成本优化

用户要求先修正三项退步再合并。20d1f34e 缩短公开的文件工具说明、按成员暴露成果库并提供可用的真实读回。21f1905e 合入 77bd0c39 的主线变化。16 题真实测量中 15 题 token 减少，总量少 3.62%，耗时多 10.24%。另 4 题均成功，单独读取的明确要求保留。run-wSwrd8 选组 772 通过、1 项 Linux 专用跳过。见[报告与限制](docs/architecture-c-optimization-20261227.md)。未动 RSI，未推送或安装。

## 2026-12-27 — 方案 C，独立分支实测

从 e633c646 建立 codex/melo-c-1227。按用户选择进行动态工具、文件事务、任务内授权成果、回执、跨端状态和契约优化，不改 RSI。固定 16 道真实模型题，模型统一为 gpt-6.1-sol。产品 925cfa48。run-WC2L2Z 选组通过，两边各通过 16/16，新版耗时多 1.16%，token 多 7.30%。另查 5 题文件读回与额外模型请求，未见整体性能收益。未合并、推送、安装。见[实施与验证](docs/architecture-c-20261227.md)。

## 2026-12-27 — 独立包签名保护

修正浏览器运行文件进入 Mac 应用包的问题。保留原有用户数据位置、源码运行方式和 PDF 交付路径。范围 671 项通过，集成通过 5,943 项 JS、44 组 Swift 和设置页，1 项仅适用于 Linux。复现与首轮失败见[记录](docs/mac-bundle-outputs-20261227.md)。

## 2026-12-27 — 主目录同步与旧版清理

按用户要求，将[同步与保留规则](MELO_DEVELOPMENT_STANDARD.md#9-提交推送与安装)接入 AGENTS 和 CLAUDE 两个入口。按安装包和数据清单识别回退点。保留现用数据、用户指定材料和未交付工作，实际安装与源码版本分开核对。只做本地检查，不调度云端 Mac。

## 2026-12-27 — Mac 测试规则

按用户要求，在[开发规范第 5 节](MELO_DEVELOPMENT_STANDARD.md#5-按影响范围验证)明确本机验证通过即可交付。同步 AGENTS、检测说明及端到端记录，CLAUDE.md 通过 @AGENTS.md 沿用同一入口。没有修改 GitHub 自动工作流。

## 2026-12-27 — 主线 14 项审计修复

基于 `80ad39a8`。按授权与图片、待答范围、高风险复核、MCP、定时任务和恢复处理。生成三端共享内核、任务场景、五语词典及模块地图。Chrome、iPhone 和 Android 模拟器使用隔离数据核对，不发真实请求，不覆盖安装。
范围 2,580 项通过。全仓集成 5,937 项通过，1 项仅适用 Linux，44 组 Swift、Android 和设置页验收通过。详见[修复证据](docs/audit-fixes-20261227.md)。首轮失败均保留记录，未降低原有产品权限或测试断言。

## 2026-12-26 — 文档整理与回执隐私核对

基于 `605c0a62`。开发入口指向自检和工作表，历史候选与当前实现分开。总览与进度共用[专题记录](docs/handoffs/development-202612.md)和[安装汇总](docs/install-history-202612.md)。原始安装数据与含个人目录的工作稿仅在本机留存。
在仓库根目录按本批文件运行 `npm test -- --files` 和 `npm test -- --base 605c0a62`，核对相对链接。直接检查覆盖 16 份文件、737 处相对链接。另查安装版本、历史引用及待发布差异。工作表核对 15 个编号及 8 组样本，当前权限测试 9/9 通过。范围为文档及示例，未改运行时代码，未重跑历史实验或装机。

## 2026-12-26 — 主线 CI 和本机既有失败

基于 c35aa15f，整合 PR #105 和其它失败项，保留全部断言和原有权限边界。全部 758 文件纳入本地集成，JS 5,890 项通过，另 1 项仅适用于 Linux，44 组 Swift、Android 和浏览器通过。两个 Android 模拟器失败项均已实际复验。见[过程与证据](docs/ci-repair-20261226.md)。

`605c0a62` 已完成跨平台、文件安全、依赖、iPhone UI 和 Android 检查。[核心流程](https://github.com/MortredVigoss/Melo/actions/runs/51940216053)通过 15/15，[全量测试](https://github.com/MortredVigoss/Melo/actions/runs/51940250919)通过 206 项，另有 11 项需专用环境或显式启用。

### PR #105 的初始复现与修复

用户要求把 master 的 CI 修绿，写清每处是产品问题还是测试问题。在 #100 合入后的 `c44f2b9b` 上核对过，四处仍然红。
①选测回退全量（检测规则的问题，#98 起）：`src/mcp/login/serverSignIn.js` 有个私有方法叫 `#require`，`scripts/test-impact.js:moduleReferences` 把 `this.#require(…)` 当成加载模块，认不出加载什么，就让每次改动都跑全部测试。现在带 `#` 的不算，`require(变量)`、`module.require(变量)`、`import(变量)` 照旧算。
②iPhone 编译失败（产品代码，#99 起）：CI 是 Xcode 26.6 / Swift 6.3.3，本机是 27.2 / 6.4.2。`ChatGPTAccount.swift:round` 在声明常量 `stream` 的同一句里，闭包又调用了同名方法，旧编译器认成那个常量。改成 `self.stream(…)`，行为不变。iPhone UI flow 的失败是同一个编译错误。
③`commandInputs.test.js`（测试问题，12-25 加入起在 Mac 上一直红）：Mac 的文件夹不分大小写，`Makefile` 也能用 `makefile` 打开，产品把两个名字都列为命令的输入。多列一个更严，产品没改。测试改为按所在文件夹算出应有的名字，并新增一句核对完整清单。
④Android `fixtureChatCancellationRetryAndActivityRecreation`（测试问题，#95 起，与 #99 的自动重发无关）：普通回答不再多发一次“交付核对”请求是 #95 有意改的，这条测试漏改。去掉没人来取的第三条假回复，请求数 3 改为 2，并新增核对重试后显示的回答。
验证：三个 JS 测试文件在 Mac 和 Linux 容器里都通过（34 项），③另在区分大小写的磁盘上通过；快查 9 项通过。②用本机的 Swift 5.10 复现出与 CI 相同位置的两个错误，改后 0 个；Swift 6.4.2 编译并通过 `CodexOAuthTests`。④在本机无窗口模拟器上通过，CI 同一组核心流程 15 条也全部通过。
以上为 PR 阶段的复核范围。后续完整检查见本节顶部。
后续已修复夜间 `NotificationFlowTest` 的界面时钟等待，保留通知、聊天跳转和旋转断言。

## 2026-12-26 — iPhone 聊天浮层与听写

基于 3c66c1e0。发送等到听写定稿，草稿、目标或附件变化时不自动发。模拟器确认滚动穿透、末行可见及听写两种操作，首轮执行详情测试修正弹窗关闭步骤后通过。详见[验证记录](docs/phone-float-dictation-20261226.md)。随后 `c35aa15f` 已安装至 iPhone，核对结果见[构建 79](docs/install-history-202612.md)。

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

## 历史进度索引

- [12 月 25 日及以前的进度和归档索引](docs/handoffs/progress-archive-20261226.md)
- [12 月专题补录](docs/handoffs/development-202612.md)
- [12 月 Mac 和 iPhone 安装结果](docs/install-history-202612.md)
