# Melo 本地整合 · UI 与架构

基于本机 master eaa41adc、UI 91e0f1ae，共同起点 bedbf460。以架构线程最终交接的提交为整合基础，原分支不改。仅限本机 master。以 architecture/modules.json、npm run scope、双方实际差异及 docs/ui-turn-order-20261213.md、docs/mellow-review-fixes-20261213.md 为依据，核对以下跨分支调用。原始检查见 .tmp/local-integration-1213/。

## 合并前审计边界

- 高风险，重复付费和串会话。desktop-ui/features/chat/controller.js 的 handleSendMessage、handleCreateChat → drafts.js 的 selectEditor、returnFailedDraft、recoverDraft、reconcileNotes → turnDelivery.js 的 matchesRetry、settleSupplements → api.js 的 streamApi → src/http/chatRoutes.js 的 handleChatRoutes → src/services/chat/sendChatMessage.js 的 sendChatMessage、executeChatTurn。保留请求原始 ID、附件、图片参数、模式和团队计划。校验 continuationKey、会话归属、文件仍在读取、显式变参确认。断流和停止经 catch/finally 处理，已保存的失败、回放与未确认区分，刷新异常不能造成二次派发。涉及窗口 chatState、草稿表、MELO_HOME 的对话记录和执行回执。
- 高风险，补充顺序及权限。sendSupplement → postSupplement → /api/chat/supplement → supplements.js 的 addSupplement、supplementPolicy、takeSupplements、endSupplements → appendUsedSupplements 同事务写入消息正文、blocks 及关联 ID → chatResponse、SSE done → reconcileTurn、scheduleFollowUp。按工作区、轮次、前序 ID 校验；容量和审阅不足保留原文，409 与 413 区分，未确认且被新问题取代或上下文不可核实只留独立草稿。读取 shared/agent/goal.js 与 retrieval/requestPolicy.js，保留实时收紧的权限、预算和完成判据。首存、清理与恢复止于 src/state/stateStore.js、src/memory/checkpointer.js 和提交回归；不迁移真实数据。
- 界面和跨端。viewComposer.js 走 composerSelectors.js 与 drafts.js，turnPresentation.js 区分 done 和真正完成。src/development/git.js 的 diff、changed 读原文保留首尾空白，接现有预览和审批。iPhone ChatStore.swift → AgentLoop.swift 的补充和执行限制、RunProgress.swift 的折叠与代码展示、桌面翻译与 iPhone Localizable.xcstrings 同步核查。重建共享 AgentCore、iPhone Scene、模块图。以两端现有测试、协议一致性及场景构建为界。
- 不改外部协议、账号、密钥或设备，不访问真实提供商，不进行 Git PP、推送或覆盖。旧灵动岛及日志分支、其他副本无关改动不在本次范围。以隔离测试和 Git 内容核对为准，真实设备、付费模型、长时间后台及发布另行验收。

## 处理与复现

架构线程在 ad5f54c4 提交并清理其工作树后开始整合。21 个路径发生冲突，见 conflicts.list。保留真实完成、权限、容量限制与同轮消费回执；聊天草稿按会话隔离，使用变参确认和专门的补图重试入口。完整响应和提交失败分别处理。修复首条消息创建会话时误判草稿修订号，以及浏览器即时显示和普通调用等待流关闭之间的冲突。合并测试按当前回执字段明确模拟允许续发，保留旧版或缺失授权、失败、模糊回执的负例。测试目录回收前等待该会话后台写入结束。

初次定向验证见 first.log，存在 21 个失败（含清理钩子和新旧界面、回执前提不同）。修正后 second.log 139 项通过，增加重放和迟到 413 反例，focused.log 141 项全通过。复现用 node --test --test-concurrency=2 desktop-ui/features/chat/controller.test.js desktop-ui/features/chat/turnPresentation.test.js src/services/chat/supplements.test.js src/services/chat/supplementPersistence.test.js。npm run build:agent-core、npm run build:ios-scene、npm run generate:module-map 均通过。快速档按 eaa41adc 起本次变更文件，集成档覆盖 4ce01ce6 起完整批次。

## 12 月 14 日本地验证

原始日志位于本次整合工作区的 .tmp/local-integration-1213/ 和 .tmp/test-runs/。主仓的 .tmp/local-integration-1213/ 另存摘要副本。

- 新工作区起初未定位 Java（run-8krull），后改用本机现有 JDK 21 和 Android SDK。run-Eai3xo 的向量模型测试缺少 Git 以外的本机素材；从原仓复制内置模型，引用本机桌宠动作和帧目录，asset-ready.log 六项通过。不更改用户工作区、账号或模型配置。
- npm test -- --files $(cat .tmp/local-integration-1213/files) 的 run-LsbMUb 选中 611/652 文件，5497 项 JS 零失败零跳过，43 组 Swift 和 Android 通过。最后的设置页验收因合盖睡眠 203 秒超时，原摘要保留失败状态。见 sleep.log 和 quick-summary.json。唤醒后按原设置运行 npm test -- --files scripts/verify-settings-design.mjs，run-vjdPHI 156 项 JS 及设置页验收通过，见 resume-summary.json。
- npm test -- --base 4ce01ce6 集成 run-pO5scn 覆盖 652/652 文件，5715 项 JS 全过，0 失败、取消或跳过。43 组 Swift、Android JVM/Lint/Debug/Release 与设置页浏览器验收全部通过，见 integration-summary.json。浏览器包含窄屏发送与失败保存重试，采用本机测试服务。
- 从 bedbf460 分开的架构侧独改 166 个文件与 UI 侧独改 62 个文件逐文件一致，双方重叠 30 个。三份冲突测试保留两边全部用例名。父提交对照和受测非文档索引指纹见 parents.json。仅本机整合，不代表重新通过 Git PP 或真机验收。
