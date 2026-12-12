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
