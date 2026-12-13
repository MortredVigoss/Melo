# Mellow 架构审计 · D 级问题修复

## 执行前约定

以 eef3f1b0 为基线，限定在独立产品工作树。逐条先复现，再修复，保留原权限、已有工作区、请求身份与用户草稿。只做本地验证和提交，不推送、不安装。

1. 网络权限沿用户指令、共享策略、搜索路由到托管与 HTTP 两个出口核对。明确禁搜优先，引用与无关否定不得误伤。
2. 存储沿旧清单校验、备份、检查点暂存、主清单原子提交和冷读核对。注入提交前 I/O 错误，原清单须逐字节不变，重试可保存。只承认能证明归属的暂存文件，孤立历史、错配或损坏继续拒写。
3. 幂等沿桌面发送、补充、断流、历史回查、原请求重放核对。模拟完成回执丢失、迟到的确认及已消费的补充，证明写入最多一次。未确认内容单独保留，由用户决定是否再发，保护并发编辑。
4. 证据沿宿主工具分类、共享回执、目标审核和最终状态核对。只读、计算、未知分类不得充当写入，片段的父子记录均不得证明全文，保留有明确依据的成功路径。

检查实际差异、生成物一致性、审计增量及范围计划。聚焦红绿后跑完整命中范围及基线集成。遇到数据归属不明、真实失败、证据缺失或与并行工作冲突，停止受影响的交付，保留证据和原数据。只使用隔离夹具。

## 按风险核对的链路

- 高风险。shared/agent/retrieval/requestPolicy.js 的 getRequestNetworkPolicy 识别“一切”“自动”“擅自”等有明确作用域的修饰语。src/retrieval/searchRouter.test.js 在产品规划路径分别检查托管、HTTP 路由和 requestAllowsTool，另测引文、无关否定和“不要忘记”。
- 高风险。src/state/stateStore.js 从 readSnapshot 到 validateManifest、requireCompatibleHistory 和 preservePredecessor。无索引且无有效引用时只容许与当前合法 V3 清单对应的同一份备份。src/state/chatPersistence.js 的 persistChatThreads 先向同一目录的 desktop/backups/pending-checkpoints.json 原子记录原清单字节哈希与即将暂存的检查点 ID，再写正文。冷读只放行已登记并通过 verifyCommittedThreads 内容校验的文件，不将暂存内容载入旧聊天。主清单原子写入仍是提交点，成功后回收暂存与记录。真正孤立、已被修改或找不到原清单的历史仍拒绝写入，未尝试从这些文件猜测恢复。
- 高风险。desktop-ui/features/chat/controller.js 的 handleSendMessage 断流后回查当前聊天中同请求的已提交回复。src/services/chat/sendChatMessage.js 在成功或失败回复与运行记录提交时一并保存 usedSupplementIds，src/http/chatRoutes.js 的 SSE 重放复用这些 ID。没有确切回执时保持原请求 ID、模式和载荷，沿 beginChatRun 幂等检查重放。turnDelivery.js 将未确认补充单独保存为本聊天的可恢复草稿，迟到确认不触发自动发送，后续回执只清除已消费的对应条目。
- 高风险。src/runtime/sharedAgentCore.js 的 results 将宿主对命令的实际分类交给共享 completionObservation。shared/agent/evidence.js 的 supportsRequirement 对外部动作只接受明确写入或宿主已核验的原生终态。ls -la、npm test 和未知命令均不能证明写入。
- 中风险。shared/agent/completion.js 的 completionObservation 让 fetch_url 和 open_url 父记录继承实际来源的阅读状态。无正文或有效网址、仅片段及元数据均不得证明已读正文。shared/agent/goal.test.js 贯通真实父子记录、reviewGoal、普通与限额交付 completionResult，保留有效正文与写入正例。

## 验证边界

修复前在上述基线上先加入回归测试，8 个文件 127 项中 15 项失败。修后 11 个文件 145 项通过，0 失败、取消或跳过。HTTP 与 SSE 经内存请求驱动真实服务，模拟模型回调写入隔离文件一次，丢弃回执后重放未追加。另测设置变化、延迟确认、部分落盘、连续两次 EIO、冷读重试和损坏保护。共享核心重建后 553 项通过，0 失败、取消或跳过。未访问真实模型、外部搜索或用户工作区数据，未做系统断电、设备安装或发布验收。

证据归于原项目 .tmp/mellow-d-fixes-20261213/，其中 red.log、green.log、conformance.log、audit.log 分别记录复现、聚焦回归、共享契约和 H1–H20 基线比较。整批文件清单见 paths.txt。重现命令如下。

```sh
npm run build:agent-core
npm run test:agent-core
node scripts/run-focused-tests.js src/retrieval/searchRouter.test.js src/state/checkpointCommit.test.js shared/agent/goal.test.js src/runtime/turnEffects.test.js shared/agent/completion.test.js desktop-ui/features/chat/controller.test.js src/services/chat/supplementPersistence.test.js src/http/chatRoutes.test.js src/services/chat/turnLifecycle.test.js src/state/residentState.test.js src/state/stateLoadContextChain.test.js
git diff --name-only -z eef3f1b0 HEAD | xargs -0 npm run test:plan -- --files
git diff --name-only -z eef3f1b0 HEAD | xargs -0 npm test -- --files
npm test -- --base eef3f1b0
```

## 跨端回归记录

首次快速档 run-yDHich 在 Swift NetworkTests 停止，JS 未执行。定位到该组和 ReplyLatencyTests 使用了缺少网址或正文的成功占位数据。按 ios/Melo/WebPageText.swift 的 openResult 和 envelope 构造网页回执，保留请求次数、原文、时序及预算检查。AgentLoopTests 对片段场景原先预期采用被审核器错误确认的答复，现同时核对送审的原答复、真实父子阅读状态、最终未核实状态及 GOAL_EVIDENCE_INVALID，覆盖暂停恢复。40 轮传输测试继续单独传入原最小载荷并精确校验。独立重跑 43 组 Swift 通过，额外 5 个桌面交付测试文件 102 项通过。

快速档 run-4Vvs2q 通过 4092 项 JS，集成档 run-5o27Pm 通过 5562 项 JS。两档均无失败、取消或跳过，43 组 Swift 和 Android JVM、Lint、Debug、Release 通过。 快速档选择 440/651 个 JS 文件，集成档从 eef3f1b0 扩大至 651/651，并通过共享渲染资源与设置浏览器检查。H1–H20 对仓内和原远端基线均无新增，共享核心与 iOS 内核及清单逐字节一致。

各跑次在当前工作树 .tmp/test-runs/run-*/summary.json，原项目证据目录另存 summary-yDHich.json、summary-4Vvs2q.json、summary-5o27Pm.json、swift-*.log、delivery.log、shared-mirrors.txt 和 tested-files.sha256。此次仅作本地修复，未重新触发 git pp 评分、推送或覆盖安装。

## 0a0b919f 后的第二轮核对

按用户要求继续修复原评审范围。在 codex/mellow-pp-20261213 独立工作树，动手前核对索引与实际调用链。保留上一轮红绿与两档结果，另存原项目 .tmp/mellow-followup-20261213/ 的复现及回归证据。

1. 高风险权限。shared/agent/retrieval/requestPolicy.js 的 getRequestNetworkPolicy 先经 maskedInstruction 和 currentInstruction 排除引用，再判定通用禁止、应用内限制和联网权限。核对桌面 productSearchPlan 两种路由及 requestAllowsTool 执行边界。约束止于模型可见工具和执行许可，不发真实网络请求。保持引文、独立命令和应用内限定。
2. 高风险重放。desktop-ui/features/chat/controller.js 的 handleSendMessage 经 turnDelivery.js 的 settleSupplements 派生后续请求。检查 send/stream 断流经 refreshBootstrap、recoverDraft、restoreDraft 返回编辑器，再到 src/services/chat/turnLedger.js 的 beginChatRun。共享状态包含当前会话、草稿、已提交助手消息和请求指纹。检查二次断流、团队任务、图片任务的原始载荷和明确修改。保持语音、取消、工具审批与显式重启路径。以 SSE 夹具和后端重复请求计数为界，不操作用户文件。
3. 完成证据。src/runtime/sharedAgentCore.js 的 results 和托管搜索回执进入 shared/agent/completion.js 的 completionObservation，经 shared/agent/evidence.js 的 supportsRequirement、goal.js 的 reviewGoal 到 completionResult。覆盖搜索父记录、片段、混合来源、空正文和具体有效来源，以及普通与限额交付。核对桌面、iOS 镜像和 Android 兼容性。无有效来源时不能把服务输出算成正文。
4. 存储保护。复核 src/state/stateStore.js 的 validateManifest、preservePredecessor、persistStateAtomically 和冷读，验证前次故障用例、错配与损坏保护。止于隔离目录持久化，不触碰真实数据或设备。

只在有证据的路径修改。未进入第三方库内部，不变更外部协议、审批、额度或发布范围。出现未归属历史、真错误或工作树冲突时停下对应交付，保留证据后查明原因。未授权安装、推送或重新评分。

补充追踪到外部操作回执。Android 的 DeviceTaskLoop 把当前屏幕或播放证据随工具返回，completionObservation 记录 nativeCompletion。goal.js 的 shownGoalReceipt 和 media/playback.js 的 playbackGoalReceipt 核实目标和来源，但 reviewGoal 与 completion.js 的 checkedRequirements 原来经 evidence.js 只检查 checked。模拟缺字段、错误目标、错误来源、过期完成步骤和真实完整回执。以共享回执为界，保持宿主权限、工具分类、设备操作和媒体匹配规则不变。

快速档 run-0znCMC 命中两条真实调用链。src/mcp/manager.js 提供的资源链接在 completionObservation 必须保留 snippet 分类，不能用来证明正文。src/services/chat/functionCalling.integration.test.js 通过真实工具注册和委派执行到主助手审核。核对原先仅标题与链接的回执被拒绝，补上 webSearchTool 真实 completionSources 形状的正例，验证具体正文和网址沿原路径传入主助手。保留原请求次数和链接传递断言。

### 第二轮结果

- 高风险权限。明确否定词先归一化再判定应用内搜索和公共搜索，保留引用、“不得不”“切勿忘记”和前后独立指令。托管、HTTP、发现类工具和联网读取均有回归。
- 高风险重试。自动跟进、团队与补图请求在断流后单独进入恢复区。未编辑的重试沿用请求 ID、发送模式、原图片动作及团队计划。团队按钮在成员或计划变更时创建新请求。明确启动的后续独立任务、语音和其他聊天不复用此恢复身份。
- 高风险完成证据。设备 finish 只有在当前目标与最后设备状态通过既有屏幕或媒体证据校验时才算外部效果，普通审核与两种最终交付均调用 goalEffectIds。普通搜索的摘要只能指向实际来源，空正文、链接、片段及来源混杂的搜索父记录不作已读证明。全部来源归属已核验托管答复时保留 provider 标记，未把它改为网页正文。真实读取记录仍可单独引用。
- 上轮存储改动本次未改写，覆盖已有中断冷读、部分暂存、外来历史与篡改拒写案例。验证使用离线模型、模拟服务与临时工作区，未验证真实供应商、断电、真机安装或推送评级。

首轮 red.log 为 157 项中 7 项失败。red-native.log 和 team-red.log 分别复现设备核验与团队按钮问题。hosted-red.log 记录过度限制合法 provider 回执，现已纠正。首次快速档 run-0znCMC 在 JS 阶段 4099 项通过、2 项失败，取消和跳过均为 0，详见 summary-0znCMC.json。修正来源标记与正反例后，all-green.log 的 18 个文件 324 项及 conformance.log 的 556 项均通过，无失败、取消、跳过。

第二次快速档 run-v4e2xX 中上述两项均通过，4102 项中仅 Telegram 归档浏览器用例未能启动。系统 Chrome 进程因 macOS 的临时签名副本缺少框架，在进入页面前被动态加载器终止，详见 browser-startup.json 和 summary-v4e2xX.json。通过仓库已有 MELO_TEST_CHROME 入口选择现有 Playwright chromium-1243 的 Google Chrome for Testing 153.0.8010.12，3 项启动和页面检查通过，再按原范围完整运行。未修改系统浏览器或测试门禁。

共享核心和 iOS 镜像逐字节一致，audit.log 对现有双基线 H1–H20 无新增。

快速档 run-jLyAqK（440/651 文件，4102 项 JS）、集成档 run-I5WkFK（651/651 文件，5572 项 JS） 均通过，JS 失败、取消、跳过均为 0。两档通过 Android JVM、Lint、Debug、Release 和 43 组 Swift，集成档另通过共享渲染和设置浏览器验收。 各跑次详见本工作树 .tmp/test-runs/ 下相应目录的 summary.json。原项目 .tmp/mellow-followup-20261213/ 另存两档摘要、提交前校验值、执行范围与日志。

```sh
npm run build:agent-core
npm run test:agent-core
export MELO_TEST_CHROME="$HOME/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
node scripts/run-focused-tests.js desktop-ui/telegramArchive.browser.test.js src/testSupport/testChrome.test.js
node scripts/run-focused-tests.js src/retrieval/searchRouter.test.js shared/agent/retrieval/instructionText.test.js shared/agent/goal.test.js shared/agent/completion.test.js desktop-ui/features/chat/controller.test.js src/services/chat/supplementPersistence.test.js src/state/checkpointCommit.test.js src/state/residentState.test.js src/runtime/turnEffects.test.js shared/agent/phoneSteps.test.js shared/agent/mediaPlayback.test.js src/services/chat/execution/internalMembers.test.js src/services/chat/execution/finalizeNode.test.js src/services/chat/chatExecutionRunner.test.js src/runtime/limitDelivery.protocol.test.js src/shared/warRoom.test.js src/services/chat/functionCalling.integration.test.js src/mcp/retrieval.test.js
git diff --name-only -z 0a0b919f HEAD | xargs -0 npm run test:plan -- --files
git diff --name-only -z 0a0b919f HEAD | xargs -0 npm test -- --files
npm test -- --base 0a0b919f
```

## 2026-12-13 第三轮 · bf3ac51e 预审的九项发现

用户要求继续修。以 bf3ac51e 为基准，主仓 .tmp/mellow-pp-bf3ac51e-20261213/review-result.txt 保存评审。原项目 .tmp/mellow-fixes-bf3ac51e-20261213/ 保存本轮范围、失败用例及验证记录。执行前核对 architecture/modules.json 的 npm run scope 输出、原始回执、以下源码和测试。与并行 UI 分支分开，不在原项目编辑产品代码。

### 执行路径与审计边界

- src/state/stateStore.js 的 loadState → readCommitted → readSnapshot → validateManifest / requireCompatibleHistory，及 updateStateAtomically → persistStateAtomically → preservePredecessor → chatPersistence.js 的 persistChatThreads → memory/checkpointer.js 的 verifyCommittedThreads → state.json 原子提交 → pruneThreadCheckpoints。核对捕获的 home、threads、备份、计划摘要、旧清单与所有历史文件。EIO 向上传递，STATE_MANIFEST_INVALID 停止写入。提交前不发布缓存，不将暂存消息当作已提交历史。覆盖部分丢失、正常旧版、首次提交中断、冷读、外来文件及重试。止于原子写、派生索引和缓存的已有契约，用临时目录验证，排除真实用户数据与物理断电。
- desktop-ui/features/chat/controller.js 的 handleSendMessage / sendSupplement → src/http/chatRoutes.js 的 handleChatRoutes → services/chat/supplements.js 的 beginSupplements / addSupplement / takeSupplements / endSupplements。按 home、chatId、requestId 隔离，用 agent-loop.json 长度限制，拒绝过长全文，保留草稿。sendChatMessage.js → chatExecutionRunner.js 的 runChatAgentExecutionGraph → execution/prepareNode.js → invokeModelNode.js 的 createInvokeModelNode。共享 retrieval/requestPolicy.js 的 getRequestNetworkPolicy 与 requestAllowsTool、turnToolPolicy.js 的 createTurnToolPolicy 收紧首轮、团队 team.js 的 runAgentTeam、图片、托管和 HTTP 工具范围，检查补充到达时序、工具执行前撤销及预算 / 审批 / 取消。保持原本允许的普通请求。止于模拟模型、工具和 SSE 最终回执，不调用真实供应商。
- HTTP done / error → turnDelivery.js 的 settleSupplements → controller.js 的 recoverDraft / restoreDraft / restart-interrupted-send。限制无法安全继承时回到可恢复草稿。未编辑的显式重启更换请求 ID 并保留团队、模式及图片动作。覆盖断流、编辑、切换与自动跟进。止于桌面请求体与服务端确认，不改原生聊天协议。
- shared/agent/goal.js 的 reviewGoal → evidence.js 的 supportsRequirement / goalEffectIds → completion.js 的交付回执。src/agents/handoff.js 的 handoffRecord → createMemberHandoff → 团队与内部成员验收，先核对原始类型及未完成列表再使用压缩结果。无效输入不得证明外部操作或批准团队结果。验证共享 JS 和 iOS 镜像及跨端契约，既有 Android、Swift、预算、限轮、压缩和中止回归兜底。不更改审批、授权或同步协议，不做真机发布、推送或真实模型验收。

### 旧验收样例适配范围

严格校验后，早期模型回执样例没有按 goalReviewRequest 填入 kind。核对 JS、Swift、跨引擎和隔离开发验证脚本中的模拟回复，按原任务补齐 response、external_fact 或 external_effect，保留原断言与失败场景。增加缺失类型的独立跨端反例。链路止于模拟提供方返回的 JSON，经 reviewGoal 和普通或限额交付回执，不改变检查器通过标准或模型供应商。

### 补充审计 · 候选文件证据与浏览器时序

首次聚焦 452/453，桌面两次补充用例第二段在首轮发出前提交了补充。desktop-ui/liveRun.browser.test.js 通过模型服务收到首轮请求再允许补充，保留原有四次 HTTP 调用、一次真实历史工具执行及结果断言。另在 scripts/verify-development-journey.mjs 的隔离仓库复现实际写入后 GOAL_EVIDENCE_INVALID。src/development/agent.js 的 candidateTools → candidateFiles.js 的 candidateFileOperation → agents/subAgent.js 的 runSubAgent → runtime/sharedAgentCore.js 的 createCoreTurn / effectOf → shared/agent/completion.js 的 completionObservation → reviewGoal。限定候选文件工具的明确读写声明，未知命令与模拟器保持原处理。写入须先通过能力、最新哈希与执行结果检查，失败不能当作写入，审核员只读。止于脚本的临时 Git 仓、模拟模型和浏览器，不触碰用户工作目录或实际安装。

快速档 run-YLT7Eq 在预检发现架构索引过期，尚未运行常规测试。新增的静态依赖由 scripts/generate-module-map.js 生成 architecture/modules.json，通过映射一致性预检和两档测试验证。额外检查来自旧服务端的未知跟进权限、团队成员审批缺失未完成列表和含空项目的情况。仅允许明确有效的空列表批准，不改变普通纯文本成员回复。

快速档 run-xXr6dh 通过生成器预检后，在共享渲染预检指出 translations.js 的签名过期。按 scope-extra.txt 的 gen-ios-scene 和 gen-interface-languages 两条依赖，从 desktop-ui/translations.js 通过 build-interface-languages.js 及 ios/scripts/build-scene.py 同步 iOS 词条、渲染资源与清单，校验到 test.py 的输入摘要、原生译文和 Swift 测试。没有覆盖安装应用。

### 第三轮修复与证据

| 复核对象 | 最终行为 | 证据 |
| --- | --- | --- |
| 旧 V3 部分引用缺失 | 对每个没有索引摘要的清单，逐个核对历史文件名。仅信任清单的确切引用和经过摘要验证的暂存记录。发现无法归属的文件时，拒绝保存并保留原件。 | src/state/checkpointCommit.test.js 在真实临时目录写两段会话，移除一条引用，验证设置写入被拒，原始字节不变。 |
| 工作区首次提交失败 | 首次保存也在落盘前登记待写检查点。清单提交仍是发布点，冷读不载入暂存内容。恢复后成功保存才清理暂存。 | 同一测试文件连续两次注入 EIO，覆盖正常升级、校验失败、异物与冷读重试。 |
| 禁止网上搜索 | 从网上、从互联网、到网上等动作修饰语纳入明确否定范围。保留引文、应用内检索和独立指令边界。 | src/retrieval/searchRouter.test.js、shared/agent/retrieval/instructionText.test.js 覆盖托管与 HTTP 路由。 |
| 首轮与提前调用 | 按工作区和请求保存限制，提前检查不消费文本。准备、显式团队和图片快捷路径先收紧权限，普通模型首轮也取走待处理补充。 | turnToolPolicy.test.js、functionCalling.integration.test.js、supplements.test.js 覆盖首轮请求、团队本机模拟 HTTP、图片、跨请求隔离与禁止后不能放宽。 |
| 未使用的补充 | SSE done 的 supplementRequiresReview 标记原请求或补充是否受限。仅在明确为 false，且满足可见、已确认、无编辑及无重放等原条件时自动跟进。标记缺失或受限则恢复为草稿。 | supplementPersistence.test.js 与 controller.test.js 检查旧回执、自动跟进、断流与用户编辑。 |
| 补充超限 | 采用共享上限 4000。桌面拒绝发出并保留全文，服务端返回 HTTP 413 和 SUPPLEMENT_TOO_LONG，不占用补充 ID，不截取前缀去重。 | supplements.test.js 和真实 HTTP / SSE 处理函数覆盖上限、同 ID、长文末尾限制与消费回执。 |
| 任务完成凭据 | 审核中的每个需求都要有支持的类型，无类型或未知值返回 GOAL_CHECK_INVALID。写入须有执行凭据，候选读写工具分别声明实际效果。 | goal.test.js、跨引擎反例、agent.test.js 及隔离开发流程。 |
| 成员审查 | 直接检查原始 unfinished，拒绝非数组、非空列表及未声明列表的批准，保留非审查纯文本回复。 | collaboration.test.js 覆盖错误形状、八项以后未完成事项、空项目和宿主失败。 |
| 中断后显式重新执行 | 未编辑请求只更新请求 ID，保留模式、团队计划及原始图片动作。普通断流恢复仍使用原 ID。 | controller.test.js 核对完整请求体、重试身份和编辑后独立发送。 |

#### 验证过程

- 两组修前测试 red-a.log 和 red-b.log 合计 147 项，失败 13 项。后续 early.log 补到旧服务端缺失权限字段的 1 项失败，approval-red.log 补到未声明未完成列表却获批的反例。均已修正。
- 严格类型检查暴露旧模拟回复缺字段，conformance-initial.log 与 contract-initial.log 记录受影响的重叠用例。只补充任务类型，未移除断言。conformance.log 的共享核心 558 项与 contract.log 的相关测试 175 项通过。共享核心和 iOS 镜像逐字节一致。
- 首次聚焦的浏览器时序失败见 focused.log。候选写入无法证明交付见 journey.log，工具分类修前失败见 red-d.log。最终 green.log 覆盖 31 个文件、462 项，通过且无跳过。journey-green.log 记录使用真实 Docker、临时 Git 仓、本机浏览器和确定性模型完成开发与审查，停在 awaiting_merge，无浏览器错误。两次临时仓均留在本轮证据目录。audit.log 的 H1–H20 对两份基线无新增。

- 另用 cold-probe.mjs 在真实临时文件夹中分 7 个进程执行首次清单提交 EIO、冷读、重试、复读、旧清单部分丢失和两次独立拒写。cold-result.json 记录进程与结果。policies.json 记录 7 种禁搜请求在两条路由的静态规划结果，未作真实联网请求。
- 两次生成物预检停止分别见 summary-YLT7Eq.json、summary-xXr6dh.json。补齐产物后的 run-XEnjJG 通过 4768/4769 项 JS，团队复核的第二轮成功样例缺少 unfinished 列表，未执行设置页浏览器验收。补齐原成功样例并在 src/agents/reviewRegressions.test.js 增加缺字段不得获批的完整团队反例，review-check.log 的 44 项通过。

#### 最终回归与复现

快速档 run-I7y4RX（555/651 个文件、4770 项 JS）及集成档 run-4ab6E9（651/651 个文件、5591 项 JS）均通过，JS 无失败、取消或跳过。两档均通过 Android JVM、Lint、Debug、Release、43 组 Swift、共享渲染及设置页浏览器验收。两份 summary.json 已保存为原项目证据目录中的 run-I7y4RX-summary.json 和 run-4ab6E9-summary.json，未执行阶段为空，未记录不稳定用例。原始日志按运行编号位于本工作树的 .tmp/test-runs/。45 个非文档文件的摘要见 tested-files.sha256。文档收尾另做相对链接检查。

本次使用本机 Chrome for Testing、已有桌宠素材与本机 Fontconfig，沿用两档的真实断言与超时。临时目录和进程级故障注入覆盖清单提交前的失败，未模拟物理断电。没有接入真实模型、真实账号、实际用户资料或真机，未重新执行推送评审或覆盖安装。

```sh
npm run build:agent-core
npm run generate:module-map
node scripts/build-interface-languages.js
npm run build:ios-scene
npm run test:agent-core
export JAVA_HOME='/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home'
export ANDROID_HOME='/opt/homebrew/share/android-commandlinetools'
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"
export MELO_PET_ASSETS_DIR='/Users/mortred/Desktop/melo/desktop-pet-assets'
export FONTCONFIG_FILE='/opt/homebrew/etc/fonts/fonts.conf'
export FONTCONFIG_PATH='/opt/homebrew/etc/fonts'
export MELO_TEST_CONCURRENCY=4
export MELO_TEST_HEAVY_MAX=2
export MELO_TEST_CHROME='/Users/mortred/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
npm run test:development:journey
git diff --name-only -z bf3ac51e HEAD | xargs -0 npm run test:plan -- --files
git diff --name-only -z bf3ac51e HEAD | xargs -0 npm test -- --files
npm test -- --base bf3ac51e
```

## 第四轮 · 9fc9920a 审查后的七项修复

### 修改前执行链路与审计边界

- 状态读取与写入经 stateStore、chatPersistence 和 checkpointer。首次保存先绑定独立事务，再写检查点，发布清单时原子消耗暂存凭据。模拟提交前 EIO、提交后清理中断、旧计划残留、主清单丢失与连续冷启动。无法确认归属时拒绝写入，保留现场，不自动恢复或删除。
- 桌面请求经 requestPolicy、supplements、invokeModelNode、团队成员、模型及工具入口。验证禁止搜索的修饰语与引语、应用内范围、运行中收紧权限、后续成员与派发。已向服务商发出的请求无法追回，保留原有取消机制。测试使用离线替身。
- 核对图片、审批、执行图提前返回、sendChatMessage 持久化及重放、桌面通知与补充草稿。只有明确成功才走成功分支。共享 goal 保存来源与容量，逐条用原文核验，接收前检查单条、条数和累计容量，拒收时保留草稿。
- file_edit 只为可证明写入前中止的结果释放防重预留，覆盖并发、成功、结果未知与重读后重试。检查共享包、iOS 副本、模块地图与两档回归。范围限独立分支，不改用户历史、安装、主分支或远端。

### 共用核验容量的手机调用方

核对中发现 iPhone 的 ChatStore 入队、PhoneSupplements 与 AgentLoop.joinSupplements 仍会先截断原文，随后把展示用前缀计入核验。将范围延伸到共享 goal 的 Swift 调用端、恢复检查点和输入框。入队使用独立核验状态试算，成功后才清空输入框，超限保留原文。验证 Swift 假传输与恢复上限。Android 源码未找到这条补充调用链。停止在本地回归，不做签名和安装。

### 验证结果与剩余边界

基准为 `9fc9920a`。上轮推送前审查在原项目 `.tmp/mellow-pp-9fc9920a-20261213/review-result.txt`，本轮回执统一在原项目 `.tmp/mellow-fixes-9fc9920a-20261213/`。修前用例见 `red.log` 和 `red-more.log`。

1. **历史丢失风险**。stateStore.requireCompatibleHistory 只承认有对应首次暂存文件的随机事务和已核对摘要的检查点。persistStateAtomically 把同一暂存文件原子改名为主清单，清理失败无法恢复这份凭据。旧版 initial 残留无法区分提交阶段，存在历史时拒绝初始化和写入，保留文件供人工核对。未自动重建已丢失的清单。
2. **禁搜**。getRequestNetworkPolicy 在屏蔽引语和应用内限定后处理否定动作，托管搜索、HTTP 搜索和发现类工具共用。覆盖包含“继续”“对外”“给我”“拿去搜索”“在线查询”的指令，以及引用、否定别的动作等反例。自然语言识别仍有表达覆盖边界。
3. **运行中撤权**。supplementPolicy 绑定原请求的只读限制。成员启动、每轮工具说明和原生开关、工具审批与真正调用之间的最后检查都读取最新限制。已发出的请求仍遵循原取消流程。撤权不等于补充文本被消费。用离线团队、运行中的成员、派发事件以及真实工具入口核对。
4. **交付回执**。图片按保存的成果和核对结果出具回执，拒绝权限或全部失败返回失败，部分生成保留部分结果，待审批返回 needs_user。落盘状态与业务结果分开。同一请求重放读取原回执。用本地图片服务核对两张中生成零、一、两张和重复提交，取消时保留已写入图片及取消回执。桌面通知和自动续发只接受明确成功。
5. **补充归属**。入队前按原文、已用和排队总量检查，每条至多 4000 个 UTF-16 代码单元，每轮至多 8 条。收窄后的目标放不下时，整批保持未消费并要求恢复。Swift 复用共享目标试算，已入队和恢复后的已用容量都计入。包装只在模型输入中出现。
6. **核验容量**。startGoal 记录完整来源和额度，完整输入可用 96000，独立摘录保守保持 12000。覆盖 11999、12000 和 12001 的连续补充与旧状态恢复。模型上下文不足仍停止核验。
7. **写前冲突**。file_edit 在确实尚未快照、截断或写入时返回未执行标志。真实临时文件在审批期间改变后，先确认外部修改完整，再核对相同参数可重试一次。已成功、执行中和结果未知的写入仍防重。

`cold-probe.mjs` 和 `cold-result.json` 在十个新进程核对首次写失败、重试、缺失引用、提交成功后清理 EIO 和丢失清单后的两次冷启动。清理故障仅注入探针子进程，历史字节一致。首轮快速档 run-kDsYCB 在新增的 Swift 超限断言停止，见 `quick-before-phone.log`。修正后的 Swift 专项见 `phone-green.log`。控制器成功场景明确提供完成回执，另测缺少回执、冲突状态和 413。图片取消时缺少持久回执见 `image-replay.log`，修复后在 `focused-final.log` 覆盖。

- 最终聚焦 424 项与共享核心 559 项通过。共享核心和 iOS 副本逐字节一致。`audit.log` 中仓库基线和基准提交的审计均无新增违规。各批有重叠，不合计。
- 本机 Chrome 使用独立数据目录和本地模型替身，820 × 730 第九条被拒时及 1440 × 920 回复后均保留完整草稿。历史只合并前八条。见 `browser.log` 和 `browser/`。模拟器 Debug 无签名编译成功，见 `ios-build.log`。`journey.log` 在临时 Git 仓库、真实 Docker 和确定性模型中验证到等待合并，未改原仓库。
- 快速档 `run-7a8tce` 选中 590/651 个文件，5274 项 JS 通过。集成档 `run-ApRoC2` 覆盖 651/651 个文件，5606 项 JS 通过。两档均无失败、取消或跳过，均通过 43 组 Swift、Android JVM / Lint / Debug / Release、共享渲染与设置浏览器验收。 原始摘要在独立树 `.tmp/test-runs/run-7a8tce/summary.json`、`.tmp/test-runs/run-ApRoC2/summary.json`，另留 `quick-summary.json` 和 `integration-summary.json`。模拟器编译有既有 API 弃用提示，无编译错误，已清理临时产物。

在独立分支根目录复验，沿用上节列出的 JDK、Android、字体、桌宠与 Chrome 环境。下方命令在修复提交后运行，证据目录中的 `paths.txt` 和 `tested-files.sha256` 可核对具体文件与内容。

```sh
npm run build:agent-core
node scripts/build-interface-languages.js
npm run build:ios-scene
npm run generate:module-map
npm run test:agent-core
git diff --name-only -z 9fc9920a HEAD | xargs -0 npm run test:plan -- --files
git diff --name-only -z 9fc9920a HEAD | xargs -0 npm test -- --files
npm test -- --base 9fc9920a
npm run test:development:journey
```

尚未在真实服务商、用户工作区、物理设备或长后台运行中验收，未进行整机断电测试。未重新执行推送审查、整合、推送或覆盖安装。

## 第五轮 · eaa41adc 推送前复核

- 状态加载 → 修改 → 保留前代 → 首次发布。将缺失视为版本，外部恢复和抢先发布均应冲突，保留历史与失败重试凭据。
- 用户原文及补充 → 搜索分句 → 能力解析 → 审批后执行与图片逐次派发。撤权不追溯在途请求，只保留实际交付，后续生成、编辑、复核都要再检查。
- 工具真实参数与成功回执 → 逐项核对操作及目标 → 最终完成判定。团队成员与汇总按原始总量及折算输入分别检查，余额不足停止新调用。
- 手机历史检查点 → 整批试装 → 超限全文写入可编辑草稿 → 持久化后退出旧续跑。失败保留原检查点，不能部分执行或自动重发。
- 限本轮七项反例及相邻边界。在隔离目录用假服务、临时存储和 Swift 测试验证，红灯后改实现，生成物、快速和集成门禁通过后本地提交。发现用户数据风险、范围外改动或未解红灯时停止提交。无真实账户、设备安装、合并或再推送。

### 第五轮执行链路和覆盖范围

- `src/state/stateStore.js` 的 `readSnapshot` → `ownCommitted` → `updateStateAtomically` / `saveState` → `preservePredecessor` → `persistStateAtomically`。缺失是单独的版本，替换整个对象也沿用事务的读版本。恢复发生在保留前代前就返回 `STATE_CONFLICT`（409），不删备份、不收集线程。首次发布在同目录暂存并以硬链接独占创建 `state.json`，抢先创建同样冲突。只有原令牌仍在才认可未完成的迁移计划，遗留的清单不能授权删除历史。边界止于本机文件系统和进程缓存，未模拟物理断电或其他文件系统。
- `shared/agent/retrieval/requestPolicy.js` 的 `getRequestNetworkPolicy` → 用户及补充的限制 → `src/tools/executor.js` 的 `executeToolWithTraceContext` / `runObservedTool`。与 `pdfTool.capability(args)` 一起验证目录、实际参数、授权和派发，拒绝返回 `REQUEST_TOOL_DENIED`，标记未执行。覆盖托管搜索和 HTTP 路由、本地文件、远程读及审批中的写。手机共用检索规则，不推断设备系统权限已通过。
- `invokeModelNode.js` 经 `supplementPolicy` 将当前请求的限制传给 `imageTask.js:runImageTaskWithReceipt` 和 `imageEditFastPath.js:tryImageEditFastPath`。在生成、编辑、本地引擎准备完成和视觉复核前检查。保留已返回的图片、回执与重放结果，不主动撤销在途服务商调用。没有完成全部工作时按实际产物返回部分完成或阻止。
- `src/runtime/sharedAgentCore.js:results` → `completion.js:completionObservation` → `evidence.js:effectsCovered` → `goal.js:reviewGoal` / `completion.js:checkedRequirements`。只从成功工具参数提取操作与路径，限制单条路径长度，不传文件正文。分别检查逐项要求及目标中的显式文件操作，涵盖限额交付。路径采用相对前缀和 Unicode 规范化，未解析符号链接，未对任意自然语言或第三方操作做语义保证。
- `src/agents/team.js:runAgentTeam` → `src/runtime/memberReply.js:budgetedMemberReply` 和 `chatExecutionRunner.js` → `shared/agent/runBudget.js` 的 `modelOutputLimit` / `admitModel` / `settleModel`。祖先与同级预留输入和输出，折算输入单独记账。原始总量不足时拒绝新请求，沿用现有本地摘要路径。覆盖缓存、并发和子预算，不保证服务商真实用量始终低于预估。
- `ios/Melo/ChatStore.swift:startReply` 校验绑定、权限和历史后调用 `AgentLoop.swift:PhoneSupplements.restore`。完整试装失败则保留 `ConversationDraft.imagePlan` 和原输入，`flushDrafts` 原子持久化成功后才用 `finishWithSavedProgress` 关闭旧任务，失败不续跑。输入框仍经 `ContentView.swift` 的 `composerDrafts` 绑定。Swift 覆盖九条旧补充、超长、已保存重试和八条正常恢复，未做真机后台及旧版本升级验收。

### 第五轮复现与验证

原仓 `.tmp/mellow-fixes-eaa41adc-20261213/` 保留本轮日志。修复前 `red.log` 记录历史覆盖、搜索、远程 PDF、目标和 33,168 / 30,000 用量，`image-red.log` 显示绑定补充后仍然发出两次，`vision-red.log` 和 `boundaries.log` 覆盖复核、快速编辑及兄弟预算。Swift 新恢复接口的首次编译未通过，添加实现后 `swift-green.log` 通过。修正了图片输入、补充队列和授权选项的测试夹具。后续 `edges.log` 和 `edge-green.log` 暴露错分“申请表”“别人”与限额交付的目标遗漏，均纳入最终定向回归。共享核心 561 项及定向 354 项通过，手机共享核心与清单逐字节一致，`ios-build.log` 记录首版模拟器无签名编译。首次两档结果为 `run-1AlsmB` 和 `run-lXGVTD`，下方列出后续变化与最终回执。

### 补充边界 · 独立候选文件与验证命令

第一版两档通过后，`scripts/verify-development-journey.mjs` 运行到候选写入成功，交付却被 `GOAL_EVIDENCE_INVALID` 拦截。`src/development/agent.js:candidateTools` 提供 `candidate_write` 和 `candidate_edit`，其中删除通过 `remove` 指定。沿 `sharedAgentCore.results` 追踪到 `evidence.js` 的文件名和动作核验，在该层区分实际写入、读源与后续独立的测试命令，防止误把测试文件要求为写入目标。补测错目标、删除、文件名含动作词及原始完整交接，不调整真实控制器的验收断言。现有两个预备回执不作为最终结果。

实际控制器测试未改。开发模型使用本地固定回复，临时 Git 仓库经浏览器、HTTP、工具执行与容器验证，写入和复核后状态为 `awaiting_merge`，基准提交和原文件未变。对照回执 `journey-before-candidate.log`、`candidate-red.log`、`candidate-green.log` 与 `journey.log`。重建后 `build.log` 和 `focused-final.log` 分别通过 562 项、359 项。为保证最终代码一致，重新执行影响计划和两档回归。

### 第五轮最终验证

快速档 `run-LbIcNa` 选中 569/651 个文件，5101 项 JS 通过。集成档 `run-jKah4n` 覆盖 651/651 个文件，5621 项 JS 通过。两档均无失败、跳过、取消或复测，均通过 43 组 Swift、Android JVM / Lint / Debug / Release、共享渲染和设置浏览器验收。

基准为 `eaa41adc`。原仓证据目录保留 `quick-summary.json`、`integration-summary.json` 和本轮 34 个非文档文件的 `tested-files.sha256`。初次审批夹具误用未支持的选项导致超时，改用现有本轮授权选项后，真实执行次数为零，审批中撤回联网权限的用例通过。

`cold-probe.mjs` 与 `cold-result.json` 覆盖 12 次独立进程检查及一个并发写入进程。验证首次写失败、重试、清理故障、清单丢失以及外部恢复。抢先恢复的清单、备份与对话在冷启动时逐字节一致。`ios-rebuild.log` 验证共享资源更新后的模拟器无签名编译，专用构建目录已清理。

验证仅使用临时数据及模拟服务。未进行物理设备、真实服务商或长后台验收。未重新运行推送预审、合并、推送或安装。

## 跨轮复核与修复 · a3e6736d

### 范围与停止条件

以本地远端跟踪基线 `4ce01ce6` 到 `a3e6736d` 的 13 个提交、222 个文件建立变动清单，对照原仓四份可回读的 `.tmp/mellow-pp-*/review-result.txt` 和既往修复记录。按实际 diff、模块索引及失败模式追踪重复发现，保留上轮验收用例。未逐行重审所有 UI 样式、第三方库和生成物，生成物走重建对比，其他功能走完整基线回归。禁止动用户数据、账户、主线工作区的实现、远端和已安装应用。

### 执行链路与审计边界

1. 数据完整性。设置或聊天变更经 `src/state/stateStore.js:updateStateAtomically` / `saveState` → `readSnapshot` / `preservePredecessor` → `src/state/chatPersistence.js:persistChatThreads` → `persistStateAtomically` → `src/memory/checkpointer.js:pruneThreadCheckpoints`。读写同一 home 下清单、备份、暂存计划和线程文件，并更新进程缓存与派生索引。验证写入从读取到发布的完整窗口、写入失败后的重试及清理白名单。冲突应在发布前以 409 拒绝，历史不明保留原件。到本地磁盘、跨进程锁及冷启动为止，不模拟整机断电。
2. 权限。原文和 `src/services/chat/supplements.js:addSupplement` 经 `shared/agent/retrieval/requestPolicy.js:getRequestNetworkPolicy` / `requestAllowsTool`、`turnToolPolicy.js:round` 以及 `src/tools/executor.js:runObservedTool` 到真实调用前，另查主循环 `invokeModelNode.js`、`src/agents/subAgent.js`、图片引擎与 `nativeFeaturesForScope`。工具列表、动态参数和宿主原生能力都受同一轮限制。输入按否定范围与动作分类，验证跨措辞、引语、独立正向命令和授权后收紧。只用离线计数器和本地夹具，不操作真实服务商或账号。
3. 完成交付。`src/runtime/sharedAgentCore.js:results` → `shared/agent/completion.js:completionObservation` → `shared/agent/evidence.js:effectsCovered` → `goal.js:reviewGoal` 和 `completion.js:checkedRequirements`。按真实回执、操作和路径检查拆分或省略要求、错位和重复证明、输入与输出路径，包含预算耗尽交付和临时开发流程。缺证返回未完成，不能触发重复写入。止于可核验的工具事实，不承诺理解所有自然语言。
4. 相邻影响。追踪补充队列、图片回放、团队预算与设备侧汇总到现有共享契约和宿主测试。只改实测或源码能明确证实的缺陷。对照组、故障注入、共享核心、开发流程和两档回归后才提交。真机、外部模型、长后台需另行验收。原仓证据目录为 `.tmp/mellow-fixes-a3e6736d-20261213/`。

- 补充审计范围（scope-dispatch.log）。iPhone 的 ChatStore → PhoneSupplements.queued → AgentLoop.run → startPageReads / withDeadline → AgentLoopTools.perform。若一批工具执行期间收到用户补充，已执行项保留回执，未派发项必须等待新指令生效，队列仍由 joinSupplements 一次消费。串行与并行窗口分别用本地模拟传输计数，观察 executed、记录、队列和下轮权限，停止在模拟器构建与 Swift 套件。

### 复现与改动

- 复读四份 D 后发现，先前用例只守住了已报告的输入和时序。普通设置保存会误清理外来历史，失败的删除会提前丢失备份。stateStore 按工作区用 SQLite 写锁序列化发布，再校验清单及前一版，首次创建用独占硬链接。清理移到成功发布后，按提交及临时批次限定候选，对普通回收重新验证文件，保留未知和替换过的历史。显式删除或清空聊天仍清理该会话。冲突返回 STATE_CONFLICT，无法证明安全的历史不做批量回收。
- requestPolicy 在去除引语后按作用范围识别禁止的动作。保留直接读取网址、指定音乐 ID 查询和本地图片的对照，覆盖媒体搜索和外部图片引擎。iPhone 在串行与滚动并行窗口及 MainActor 宿主派发前核对队列，未启动项标记 REQUEST_SUPERSEDED，已启动项保留实际结果，下一轮只合入一次。
- 文件回执按操作和路径匹配，包括混合引号、前置文件列表、重复使用一条回执与后续动作。正常和预算耗尽交付共用核验，模型改成回答或事实也不能抹掉已观察到的写入。不根据工具输出中的成功描述推断额外操作。自然语言识别有限，无法确证发送时保留未完成。
- 修前 red.log 10 项失败、edge-red.log 3 项失败，Swift 修前 swift-red.log 记录中途禁网后仍派发第二步。修后 edge-green.log 84 项、focused-final.log 28 文件 414 项、build.log 共享核心 565 项均通过，swift-dispatch.log 通过。cold-result.json 中 12 项独立进程检查通过。matrix-red.log 和 matrix-final.log 记录 45 个对照样本，含有无标点的歧义指令。临时仓库 journey.log 使用真实 Docker 和固定模型，未合并。各组覆盖有重叠，不累加计数。

### 跨轮最终验证

快速档 `run-qLxuya` 选中 525/651 个文件，4635 项 JS 通过。集成档 `run-LM8gLL` 自 `4ce01ce6` 覆盖 651/651 个文件，5634 项 JS 通过。两档均无失败、跳过、取消或复测，均通过 43 组 Swift 和 Android JVM / Lint / Debug / Release，集成档另通过共享渲染资源检查和设置页浏览器验收。
四份 D 的 29 条发现（含重复和测试建议）已对应到本次执行记录，详见原项目 `.tmp/mellow-fixes-a3e6736d-20261213/review-map.md`。

- 从独立分支运行 `npm run scope`、审计库存检查、按文件的计划和快速档，再运行 `npm test -- --base 4ce01ce656b65f0ebedec9bf5f3bf52eb8853521`。计划和两档回执分别见原仓证据目录的 `plan.log`、`quick-summary.json` 与 `integration-summary.json`。原始日志在独立分支 `.tmp/test-runs/` 的对应运行目录中。`tested-files.sha256` 记录 23 份非文档文件的测试版本。
- `process-boundary.mjs` 在临时目录让第二个进程尝试删除首个进程正在保存的会话，确认返回 409。再让写入进程在暂存后退出，另一个进程检查原清单和备份字节、恢复锁并写入。新进程只读到已提交消息。详见 `process-boundary.log`。`ios-rebuild.log` 和 `ios-clean.log` 记录模拟器目标无签名构建及清理。
- 本轮未重跑 Git PP，未向远端写入，未整合到 master，未安装。未验收真机、真实模型、整机断电、长后台或任意外部程序绕过锁写文件的全部时序。无标点的复合否定有歧义时按保守限制处理。测试对照证明相关行为受测，不能代替后续独立预审。
