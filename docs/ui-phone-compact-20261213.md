# iPhone 原生对话与两级详情

2026-12-13，基准 aa1dbfbd。用户已选同桌面的单行状态、分两步展开、只框代码、输入两至三行。按 architecture/modules.json、npm run scope 和以下实际调用确定边界。

## 核查和改动路径

1. 高优先级。ContentView.swift 的 ChatView 直接显示三步和 ExecutionTimingView，历史只有任务空间入口；ToolTraceRow 失败和取消记录平铺。ChatStore.send 将请求加入 runs、executionRecords，observe、stage 与结束回执更新记录，liveSteps 按 runID 读取，execution(for:) 关联历史消息。以 RunProgress.steps 的公开阶段和操作为准，折叠以对话、消息及运行标识划分，受阻、停止和补充消息保留。任务空间的 ExecutionWebView 已有分级详情，核对 ExecutionWorkspace 原生降级分支。
2. 高优先级。src/tools/executionObservation.js 的 observeTool → src/shared/executionScene.js 的 operation → mobile-sync/workspaceProtocol.js 的 stage → WorkspaceProjection.apply → ExecutionOperation。v1 仅带工具输入、输出与摘要等，不携带本机 change.before/after。成功操作显示真实回执，失败不冒充修改。ChatMessage.content → ReplyDocument.parse → ReplyContentView 对回复中明确标为 diff/patch 的内容分级查看，严格区分回复示例与实际操作。用户消息和普通代码示例保留原文。无新传输、授权、协议或数据格式。
3. 中优先级。ChatView 输入经 composerDrafts 读写，ChatStore.scheduleDraftSave、flushDrafts 负责保存。TextField 当前一至四行。调整垂直行数和内距，不裁剪草稿，不调整语音、补充、发送、附件、键盘和人物逻辑。验证键盘、窄屏、长草稿及放大字体。
4. 沿以上消费端追踪到本地视图状态、现有 ChatStore 读写以及既有确认和取消入口为止。界面不发起额外工具操作，不改变权限、预算、模型、后台任务或同步错误处理。账户及个人数据不进入模拟器。既有 Swift 与接口测试核对边界，另用独立模拟器验证原生 UI。未授权真机覆盖、发布、联网真实模型或跨设备传输源码。

## 验收记录

- 内容来自 v1 操作和消息本身。只有成功的 file_edit 和 file_write 提供文件回执。回复里的 diff 或 patch 代码块按目标路径匹配。路径不唯一、同一文件多次写入或无对应操作的差异独立显示。始终用“回复中的差异”标明来源，仅框出代码，每页 160 行，复制保留全文。仅有回执时不伪造逐行差异。长草稿、发消息、执行中的停止和展开后再收起均用系统控件。
- .tmp/ui-phone-compact-1213/runprogress.log 中的 RunProgressTests 核对单文件、重写、多目标、错名和未成功操作。边界沿用 AgentLoopTests、CapabilityElevationTests、ExecutionTests、UsageBudgetTests 等，覆盖工具上限、预算、异常、取消、审批和历史兼容。此次没有更改执行器、接口和权限。
- Xcode 27.2 在独立 iOS 26.4 模拟器上构建并执行。TopicPreview.compact 仅供 Debug 模拟器，使用临时目录、固定历史与本地回复，不接真实账号、模型或用户文件。初测 ui1 发现展开后按钮落在视口外，ui2 发现键盘收起后停止不在可见区。修复后 ui3.xcresult 的 testCompactExecutionDisclosures、testCompactExecutionLargeText 全过。复核六个画面见 ui3-shots/manifest.json，390 与 1090 两种宽度的预览检查见 preview-test.log。ui4.xcresult 的启动、输入、任务空间与返回操作通过。临时设备已回收。
- 快速档 run-0u8gkg 通过 2650 项 JS、43 组 Swift，4 项 iPhone 17e 模拟器交互测试通过。未合入、推送或覆盖安装。 以 plan.log 的实际选组和 .tmp/test-runs/run-0u8gkg/summary.json 为准，选取 260 / 644 个 JS 文件。未做合并档、实体设备、真实模型或正式同步验证。没有更改 Android 和桌面端，也没有新增跨端代码传输。

复查可在当前分支执行下列命令。原生界面测试的 SIMULATOR_ID 需指向隔离的 iPhone 模拟器。

```sh
set -- ios/Melo/ContentView.swift ios/Melo/RunProgressView.swift ios/Melo/RunProgress.swift ios/Melo/ChatStore.swift ios/Melo/ReplyContentView.swift ios/Melo/ExecutionWorkspace.swift ios/Melo/MeloApp.swift ios/Melo/TopicPreview.swift ios/Tests/RunProgressTests.swift ios/UITests/ConnectionSaveTests.swift docs/ui-phone-compact-20261213.md PROGRESS.md MELO_OVERVIEW.md ios/native-translations.js ios/Melo/Localizable.xcstrings
npm run scope -- "$@"
npm run test:plan -- --files "$@"
npm test -- --files "$@"
python3 ios/scripts/test.py --suite RunProgressTests
xcodebuild -project ios/Melo.xcodeproj -scheme MeloConnectionUITests -configuration Debug -destination "id=$SIMULATOR_ID" -parallel-testing-enabled NO -only-testing:MeloConnectionUITests/ConnectionSaveTests/testCompactExecutionDisclosures -only-testing:MeloConnectionUITests/ConnectionSaveTests/testCompactExecutionLargeText -only-testing:MeloConnectionUITests/ConnectionSaveTests/testOpeningHandsOffToAnEditableConversation -only-testing:MeloConnectionUITests/ConnectionSaveTests/testTaskSpaceOpensFromChatAndStaysClosedAfterReturning CODE_SIGN_IDENTITY=- test
```
