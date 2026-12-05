# iPhone 切应用后 Task Failed 排查

审计基准是上次安装回执 0.7.24（64）对应的后台实现，以及候选分支 `9cb951c8`。检查覆盖 App 前后台通知、回复任务与后台授权、两种流式网络协议、检查点的创建与恢复、系统完成标志。从 ChatStore 的持久化和 iOS 的任务回执追踪到此为止。实体 iPhone 当前不可用，缺少用户看到弹窗当时的系统日志。现有备份里的可配对切换记录显示回复最终完成，不能归因到最近一次弹窗。

## 六种事件顺序的实测

在隔离的 iOS 26.4 模拟器里实例化候选版的 ChatStore，使用临时目录及受控的网络返回。两组传输结束用例分别运行正式的 API 和 Codex 解析器，把同样缺少结束事件的文字流交给错误处理。表中的网络请求数为夹具调用次数。此次检验错误的识别、磁盘恢复和交付，未连接真实模型，也没有触发真实无线掉线。

| 输入与事件顺序 | 报错时的任务状态 | 可点继续 | 返回前台后的结果 |
| --- | --- | --- | --- |
| 网络回报取消，Melo 仍处于切换动画 | 暂停 | 是 | 自动续行，一条回答 |
| 同类取消，先通知已回前台，再送达错误 | 已取消 | 否 | 只有原问题，模型调用一次 |
| 连接丢失，错误在回前台后送达 | 暂停 | 是 | 仍暂停，须手动继续 |
| API Key 聊天流在后台提前结束 | 暂停 | 是 | 自动续行，一条回答 |
| Codex 聊天流在后台提前结束 | 失败 | 否 | 只有原问题 |
| 后台 DNS 解析失败 | 失败 | 否 | 只有原问题 |

## 按影响排序

1. **回到前台，迟到的网络取消会丢失续行入口。** `ChatStore.startReply` 根据捕获异常时的界面状态识别网络取消。回前台后，`URLError.cancelled` 会进入删除检查点的分支，用户即使没有按停止也会失去续行。换成连接丢失则保存检查点，但此时写入的 automatic 为 false。建议分别记录本次发送实际经历的切换与显式停止意图，增加两种通知顺序的回归。[聊天错误处理](../ios/Melo/ChatStore.swift)
2. **同样的流提前结束，两类连接走向不同。** API 的 ModelStreamDecoder 在缺少完成标志时抛出 networkConnectionLost。Codex 的 ChatGPTSSE 和 ChatGPTStream 抛出普通 MeloError；在普通主回复上，它不能触发传输中断恢复。若发生在内部成员调用，AgentLoop 还可能转成成员失败交还给主 Agent。建议让两种解析器对传输截断返回同一可恢复错误，同时保留服务端明确拒绝或协议无效的独立处理。[Codex 流解析器](../ios/Melo/ChatGPTProtocol.swift) · [API 流解析器](../ios/Melo/ModelStream.swift) · [Agent 循环](../ios/Melo/AgentLoop.swift)
3. **部分网络切换错误直接成为最终失败。** 通用网络恢复当前只识别连接丢失、离线和超时。DNS 解析失败在夹具里直接结束并失去继续入口；实际 DNS 错误也可能来自长期配置问题。建议为已知临时传输故障保留进度，有界尝试后让用户手动继续，维持副作用核对和审批。[错误分类](../ios/Melo/AgentLoop.swift) · [检查点准入](../ios/Melo/BackgroundReplyStorage.swift)
4. **一张灵动岛卡片可能报告整组未完成，即使当前聊天已成功。** 直接运行正式的 ReplyBackgroundLifetime，聊天 A 停止、聊天 B 成功后，系统完成值为 false。单个聊天结果保存正常。建议在 Melo 展示每条任务结果，明确区分成功、取消、仍可恢复和真正失败；系统的布尔回执始终如实报告其代表的工作。[后台任务聚合](../ios/Melo/ReplyBackgroundLifetime.swift) · [系统完成回执](../ios/Melo/IOSReplyBackground.swift)
5. **后台持续授权被收回会停止当前共享任务下的回复，且默认须手动继续。** 授权到期回调不给出原因，同一回调也可代表用户从系统卡片取消。探针确认回调给 ChatStore 的自动恢复标志为 false。适合明确展示“进度已保存，可继续”；不应把用户主动停止或执行结果未确认的写操作自动重跑。显式团队、视频、生成图片还受单独的续行限制。[后台授权](../ios/Melo/ReplyBackgroundLifetime.swift) · [聊天启动与续行](../ios/Melo/ChatStore.swift) · [Apple 到期回调](https://developer.apple.com/documentation/backgroundtasks/bgtask/expirationhandler)

上次在 64 版源码复现的“切回前台、同一回复仍在运行、迟到授权却报告失败”在候选版已有相应修复。这和本次发现的“网络错误在回到前台后才送达”经过不同的代码路径。[上轮验证](iphone-compact-island-20261205.md)

另有一个需真机证据的风险。系统进度依赖收到回复、完整回答、保存及工具完成等事件。长时间等待服务时可能没有可报告的新进度。Apple 明确表示资源紧张时会优先回收进度很少的任务；本次没有证据证明这是该手机的触发原因。[进度上报](../ios/Melo/ReplyBackgroundLifetime.swift) · [Apple 后台任务说明](https://developer.apple.com/documentation/backgroundtasks/performing-long-running-tasks-on-ios-and-ipados)

## 证据与复查

功能分支工作副本的 `.tmp/continuity-audit/cases.json` 保留六组模拟器结果，`probe-body.swift.txt` 为注入到临时副本的验证代码。临时 Debug 包沿用 MeloApp 的 `-melo-verify-background` 入口。工作副本 `.tmp/continuity-audit/lease-results.txt` 保留并发及授权收回两项结果。可从分支根目录运行 `xcrun swiftc ios/Melo/ReplyBackgroundLifetime.swift .tmp/continuity-audit/LeaseProbe.swift -o .tmp/continuity-audit/lease-probe && .tmp/continuity-audit/lease-probe` 复查。审计期间产品 Swift 源码与原手机安装均未改动。
