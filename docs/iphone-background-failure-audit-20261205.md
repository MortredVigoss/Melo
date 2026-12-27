# iPhone 切应用后 Task Failed 排查

> 2026-12-28 语义合并。下方记录属于旧分支 17532d8b，保留当时的基线和原始结果。主线 75cd95f5 已有共用后台任务、持续进度和灵动岛开关。本次保留主线规则，纯前台未离开的回复不申请持续后台任务，系统停止后只在检查点、权限、次数和效果状态都允许时自动续行，应用内主动停止不会自动重试。旧版“持续授权到期需手动继续”和“前台延迟申请”的说明不适用于现主线。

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

功能分支工作副本的 `.tmp/continuity-audit/cases.json` 保留六组模拟器结果，`probe-body.swift.txt` 为注入到临时副本的验证代码。临时 Debug 包沿用 MeloApp 的 `-melo-verify-background` 入口。工作副本 `.tmp/continuity-audit/lease-results.txt` 保留并发及授权收回两项结果。旧探针对应提交 `9cb951c8` 的 Swift 接口。修复后可运行下方的回归重现同一时序。审计期间产品 Swift 源码与原手机安装均未改动。

## 修复执行范围

沿系统前后台通知、每次发送的身份和停止意图、流终止、检查点保存、续行资格，到聊天记录与共享系统回执核对。两个协议共用可恢复的传输错误；用户取消、协议拒绝、未确认的写操作分别保留原有边界。验证包含回调晚到、重复切换、并发结果、冷启动与模拟器实际切换。

## 修复后的对照结果

iOS 26.4 模拟器跑正式 ChatStore、检查点落盘与两种协议解析器，受控传输分别制造以下 13 种时序。每次恢复都核对同一聊天、同一个问题和同一执行记录，已交付的聊天恰好有一条用户消息和一条完整回答。

| 情况 | 最终状态 | 实际请求次数 |
| --- | --- | --- |
| 切换动画期间网络取消、回前台后才收到取消、回前台后才收到断线（3 项） | 三项都续行并交付一次 | 各 2 |
| API 流提前结束、Codex 流提前结束、DNS 临时失败、主机暂时连不上（4 项） | 四项都续行并交付一次 | 各 2 |
| 点停止后传输又报错 | 保持已取消 | 1 |
| 提供方明确拒绝 | 显示失败及错误详情 | 1 |
| 持续 DNS 故障且反复切换 | 保存进度，保留手动继续按钮 | 4（原请求加 3 次自动续行） |
| 始终在前台时传输自行取消 | 保存进度，等待手动继续 | 1 |
| 模型或工具子请求自身取消，但用户未按停止 | 保留进度供手动继续，续行时重新核对账号及权限 | 1 |
| 系统持续授权到期 | 返回前台保持暂停；点继续后原任务完成 | 点继续前 1，之后 2 |

共享系统卡片同时覆盖已获授权与授权晚到两种时序。一个聊天被主动停止、另一个成功时报告“部分回复已完成”；有真实失败时报告失败。授权到期时先保存可恢复进度。写操作结果不明时保留核对提示，已完成的写操作通过原有检查点回执去重。系统进度新增已完成的模型请求，重复收到同一步骤的通知只计一次。持续后台授权的到期回调没有原因参数，用户从系统卡片取消也走这条路径，因此该情况等待本人点继续。[Apple 后台任务说明](https://developer.apple.com/documentation/backgroundtasks/performing-long-running-tasks-on-ios-and-ipados)

复查入口是 `ios/Tests/ReplyBackgroundTests.swift`、`ios/Tests/ChatGPTTests.swift`、`ios/Tests/ModelStreamTests.swift` 和 `python3 ios/scripts/verify-background-simulator.py <隔离模拟器 UUID>`。模拟器在 Melo 与系统设置之间切换，两条并发回复均在后台写入磁盘；进程终止后恢复同一任务，也只交付了一条回答。系统实际授予持续后台时间为 0 次，这部分的到期与混合完成值另用受控调度器验证。实体 iPhone 在锁屏、内存压力和真实移动网络下的表现仍需真机验收。

最终快速档 `run-ai0wZh` 通过全部 42 组 Swift 和选中的 1,918 项 JS，JS 失败、取消和跳过均为 0。首次扩大回归时独立工作树缺少本机编译的 `dirfd_ops.node`，并发现旧进度回执仍使用原翻译，已构建原生依赖、保留旧翻译并全范围重跑。五种语言的应用包均含新旧回执。隔离工作树的 `.tmp/background-fixes-20261205/final-simulator.json` 和 `final-process.json` 分别保存 13 种场景及进程恢复的回执；对应 Swift 夹具已随修复提交。

## 2026-12-28 主线合并复核

以 75cd95f5 的真实前后台逻辑为准。离开活动状态即登记本轮切换，取消、断线、DNS 与主机不可达等错误即使迟到，也只在原尝试仍有效时写入状态。保留主线的检查点、权限核对、未确定效果保护、审批及自动续行上限。主动停止后再来的网络错误不自动重发，纯前台的传输取消或子请求自行取消需本人继续。明确的服务拒绝与完整但格式错误的事件保留失败，传输截断按连接丢失处理。

本机六组 Swift 测试全部通过，命令为 `python3 -B ios/scripts/test.py --skip-renderer --skip-js --suite ChatGPTTests --suite ModelStreamTests --suite LifecycleJournalTests --suite SSETransportTests --suite ReplyBackgroundTests --suite AgentLoopTests`。另经 Xcode 编译模拟器应用，使用 `python3 -B ios/scripts/verify-background-simulator.py <临时模拟器 UUID>` 做已签名 Debug 夹具验证，没有调用真实模型。十三项恢复时序均通过。持续 DNS 故障在首请求和三次续行之后保留手动入口。停止后只发一次原始请求。系统持续授权回调由夹具注入，当前主线在可安全恢复时自动续行一次。实际应用切换与进程重启也通过。工作树 .tmp/ios-background/simulator-verification.json 和 process-verification.json 留存本机回执。未验范围见[合并验证](iphone-compact-island-20261205.md)。
