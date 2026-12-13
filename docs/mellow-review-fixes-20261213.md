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
