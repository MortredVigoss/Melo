# 推送前十项问题修复

范围来自独立 UI 分支 b2fecd0d 评审，见 .tmp/ui-dual-1213/pre-review-b2fecd0d.txt 和 scope6.log。仅处理本地 UI 分支，按执行路径与共享主线 bf3ac51e 对照。不将其它批次并入本分支。

## 修改前链路及验收

1. 可见编辑器 → desktop-ui/features/chat/viewComposer.js、drafts.js、controller.js → handleSendMessage。提交及异步命令返回时，界面、当前草稿、目标必须一致。用后台切换未重绘、回切、带附件图片的隐藏草稿和团队按钮验证，观察实际发送数。
2. 总览 → handleCreateChat → POST /api/chats → src/services/chat/chatMutations.js:createChat。在写入时捕获创建 ID。用并发创建及选择已被更新的响应证明不发给旧会话。
3. sendSupplement → api.js → src/http/chatRoutes.js → supplements.js → 模型队列。复用主线轮次约束和幂等处理，检查过期、重复、错工作区、并行轮次。
4. sendChatMessage → 完成回执 → 本地补发队列。以唯一编号区分已消费、未消费和未确认，模拟回执丢失、迟到、相同文本及恢复，未知时不自动执行。
5. 团队按钮、retryMissingImages → handleSendMessage → 服务端请求去重。断流后保留原请求，测试重试不会换编号，用户明确重新执行才新建。
6. voiceInput → voiceContext → appendComposerText。测试总览与聊天间切换、重新开始、取消，过期听写不得写入新草稿。
7. api.js:streamApi → 完成事件。模拟界面回调异常及断线，已交付不得还原。
8. imageControls.js:maskFits → drafts.js。检查当前、其他对话、失败恢复、切换及清除，超过上限不得挤掉旧数据。
9. development/panel.js → POST /api/development/approve → service.js:approve。检查同一提交的不同修订、未带版本、旧请求在锁内拒绝及正常放行。
10. ios/Melo/ReplyDocument.swift → ReplyContentView.swift:ChatReplyParts → ReplyPatch。验证原文、尾部空白、闭合和未闭合围栏、Windows 换行，临时 Git 仓库校验。
验证使用隔离数据、模拟请求、浏览器和本地编译。用户数据、真机、付费模型、安装和推送均不在本次变更范围。

## 复现与落地

以下日志在分支工作目录 `.tmp/ui-dual-1213/` 下。修复前的 `red6ui.log` 有 8 项可复现失败，`red6back.log` 有 5 项，`red6ios.log` 记录 Swift 的尾换行断言失败。这些是交叉覆盖十项问题的用例。额外操作对照在 `red6extra.log`，并发路径问题在 `red6alias.log`。原有单按对话 ID 的补充请求断言已升级为检查对话、原始请求和补充消息三个编号。

| 评审项 | 修改后的行为 | 验证 |
|---|---|---|
| 1 可见草稿 | 提交前和异步命令返回后检查表单与编辑器版本、会话归属和附件。失配时不中途切换草稿发送。 | 后台切换和往返切换均发出 0 个请求，两边原稿均保留。 |
| 2 新建目标 | 创建响应增加 createdChatId，取自实际写入。选中项变化时仍只按新 ID 投递。返回缺失则保留原稿。 | 并发创建两个项目聊天、错位响应及缺失 ID。 |
| 3 补充串轮 | 以工作目录、chatId、requestId 匹配请求，使用 supplementId 去重。未带完整标识的 HTTP 请求不进入现有轮次。 | `routes6.log` 回环 HTTP 的错轮、同编号异文和无编号都返回 409。 |
| 4 回执和去重 | 消费记录和回复一并保存。turnDelivery.js 对照 usedSupplementIds 与 unusedSupplementIds。未知情况保留待核对内容，不主动重发。 | 回执丢失、迟到、内容相同编号不同、完成后断流、成功与失败重放。 |
| 5 重试 | 团队任务及补图保留原请求编号、模式和参数。补图可重试原请求或明确另行执行，提醒可能重复计费。成功后对应入口失效。 | `final6browser.log` 与 `editor-final6/image-retry.png`，800×500 的 Chrome 浏览器实测。请求流为模拟，未调用付费服务。 |
| 6 听写 | 会话、总览和编辑器版本加入识别上下文，过期结果被丢弃。 | 从聊天返回总览，原选中 ID 未变也不会写入。 |
| 7 终态 | 先标记有效完成，再执行显示回调。晚到错误无法撤回已交付的结果。 | 同步异常、中断、错请求回执与后台收尾。 |
| 8 遮罩 | 已隐藏、待恢复、重试和发送中的图片与当前草稿共享窗口内的 32 MiB 编码字符预算。 | 满额拒绝新增，删除所属对话后释放。 |
| 9 审批 | 将 revision 随审批提交，在作业锁内与状态和 headSha 一起核对。 | 浏览器确认请求体、HTTP 转交与服务拒绝缺失、过期及错误类型的版本，正确版本可以通过。 |
| 10 补丁 | Swift 仅为 diff 和 patch 的代码段保留原始正文行尾。复制沿用 ReplyPatch.text。 | `patch6.log` 对 Swift 输出逐字节校验后执行 git apply --check --reverse。含 CRLF、闭合与未闭合围栏等测试。 |

专项记录包含 `green6back.log` 的 34 项、`final6ui.log` 的 75 项、`green6ios.log` 的 ConversationFoundationTests。临时 iPhone 17e 模拟器的两级展开和大字体验收通过，见 `check-ui6.xcresult`。模拟器验证复制入口，剪贴板的数据保真由 Swift 原文测试和临时 Git 仓库验证。

初轮快速档 `run-0SIzK4` 的 liveRun.browser.test.js 发现临时目录路径被规范化后，保存记录时取不到原工作目录下已消费的补充内容。沿用主线的解决方式，在进入写入队列前取得消费记录，在事务内保存问题正文、内容块及回复编号。新增路径别名下的成功和失败重放测试，并保留原浏览器断言。`green6live.log` 的四项复测全部通过。补图操作最后在 800×500 窗口调整为单行，最终回归以 `fingerprint6b.txt` 记录的代码为准。

### 尚未覆盖

临时会话和未发送草稿在当前窗口内有效。没有将草稿存入聊天记录。未用真实麦克风、外部模型或付费服务，未覆盖用户任何设备。与主线的其他并行修改尚未合并。

## 最终回归

`ledger6.log` 用临时数据调用 beginChatRun 与 completeChatRun。补图和团队任务分别重放一次，各只触发一次模拟执行并持久化一条回复。沿用编号修改正文的请求均被拒绝。

快速档 run-EjKTID（439/645 个文件，3,647 项 JS 通过，0 项跳过，28 组 Swift 通过），集成档 run-Rpd8Rf（645/645 个文件，5,410 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，Android 与设置浏览器检查通过。 集成基线为 `4ce01ce6`。两档回执均位于 .tmp/test-runs/ 对应运行编号下的 summary.json。专项验证与两档回归有重合，不累加总数。
