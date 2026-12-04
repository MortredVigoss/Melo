# 聊天草稿、步骤预览与任务空间

基线 `1b8f4ae0`。桌面入口从 SSE 到 chat controller、聊天气泡、步骤列表与 executionPanel。iPhone 从 AgentLoop 的 lead draft 到 ChatStore、RunProgress 和 ChatView sheet。Android 从 SharedChatAgent 到 ChatEngine、执行卡和 MainActivity。审批、持久化、历史回看和最终回执分别核对。范围为显示与交付时机，模型生成、路由、权限和核验继续走既有链路。使用隔离工作树与夹具，区分已核验文本可见时间和模型完成时间。

## 显示规则与实现

- 桌面 SSE 保留每次请求的原始累积文本，清理内部指令后再更新可见气泡。纠偏或工具换轮时，旧草稿留在屏幕上，新草稿写到足够长度再整体接上。收到带 final 标志的 reply_text 后立即显示最终正文，短答案也能替换长草稿。用户切换聊天、取消、朗读和保存继续走原链路。
- iPhone 的 ChatStore 分开处理本轮清空信号、流式快照和完整候选稿，整段候选可以马上替换。Android 的 ChatTurn 单列 visibleDraft，断点和失败恢复继续记录实际 partial。
- 桌面和 iPhone 在聊天内显示最近三个步骤，第四个到来就移出最早的一个。Android 在折叠的运行卡中展示三步。完整执行记录仍可查看。桌面收到服务执行场景前用最多三个工具条目作预览，正在运行命令的输出和停止按钮单独保留。
- 启动工具、派单、核验、完成和审批返回都不会主动打开任务空间。用户手动打开以后可持续查看。遇到审批会让出界面。iPhone 修正了工具从 waiting 转为 running 后仍被视为等待的情形。桌面关闭任务空间时跳过详情渲染；首字和状态一次绘制。

## 耗时与验收

同一台 Mac、Node 22、相同聊天控制器和 SSE 夹具，以 1 次预热、5 次计入中位数。测试将最终回复事件与持久化完成事件人为隔开 300 ms。基线收到最终回复至气泡显示为 383 ms，本版为 7 ms。首字引发的全聊天重绘从 2 次变为 1 次。旧版在纠偏开头回退为单字 N，新版持续显示先前的候选，正式的短回复到达即替换。数值用于衡量界面交付延迟，真实模型生成与核验用时未在本次测量。

独立的桌面预览基准向关闭的任务空间投递 30 个步骤的 60 个快照，5 次中位数由 162 ms 降至 113 ms。该数值是本地 DOM 夹具中处理整批事件的时间。两组输入脚本及逐次原始数据在工作树 `.tmp/reply-preview-evidence/`。

桌面专项 65 项通过。Chromium 实际跑了聊天补充要求、工具与无工具核验、手动打开与回看任务空间的流程。并发构建期间，聊天浏览器夹具的服务启动一次超过其 15 秒时限，单独复跑通过。iPhone 17 Pro（iOS 26.4.1）模拟器的原生点击测试通过，回执在 `.tmp/reply-preview-sim.xcresult`。Android JVM 测试与构建使用本地 Android SDK。此轮验收使用测试数据和模拟器。

最终快速档 `run-YVkIqa` 通过。320 个 JS 测试文件、2,730 项断言组（JS runner 计为 tests）、42 组 Swift 回归、Android JVM/Lint/Debug/Release 与设置浏览器验收全部通过。总耗时 379.7 秒，详见 `.tmp/test-runs/run-YVkIqa/summary.json`。独立工作树尚未发布。
