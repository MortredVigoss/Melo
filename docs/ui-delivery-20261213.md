# 断线重试和跨端补丁的八项修正

基准为 5bfba6ce。上次 Git PP 的 D 级评审、范围索引在 .tmp/ui-dual-1213/ 下的 pre-review-5bfba6ce.txt 和 scope7.log。按用户要求修复后重跑一次 Git PP，保留并行主线。

## 修改前执行路径和边界

1. desktop-ui/app.js 的 change 和 drop → features/chat/controller.js 的 openComposerAttachmentPicker、handleComposerFileChange、queueComposerFiles → drafts.js 的 draftDestination。选择时核实表单版本、显示会话与草稿。读文件的异常由 UI 提示，异步结果只回原草稿，删除或替换后丢弃。验证文件数和实际发出的请求。
2. controller.js 的 handleSendMessage → api.js 的 streamApi → src/http/chatRoutes.js → services/chat/sendChatMessage.js → turnLedger.js 的 beginChatRun 和 completeChatRun。断流时保留 requestId 和原文，额外指令在独立草稿中核对，成功重放利用已消费编号。检查原文、附件、模式、身份和执行次数。
3. scheduleFollowUp → handleSendMessage → returnFailedDraft → recoverDraft。补发保留自己的请求和失败现场，与编辑器中正在写的内容隔离，未确认的补发不可自动重做。
4. sendSupplement → postSupplement → supplements.js → turnDelivery.js 的 settleSupplements。按提交顺序处理超时、409 和晚到回执，未知状态停止自动补发。仅改变窗口内队列。
5. SSE 进入 validateChatRequest → executeChatTurn → updateStateAtomically，保留当前会话选择，不改变审批、工具和后台能力。用临时 MELO_HOME 读回真实保存的选中项、消息和执行身份。
6. imageControls.js 的 maskFits、clearImageTask → drafts.js 的 heldImageTasks，还原和清除都核对待重试对象与 32 MiB 预算。只使用合成数据。
7. ios/Melo/RunProgress.swift 的 ReplyPatch.presentation → links → RunProgressView。核实 Git 头和真实目录，路径不明时独立展示。用带同名文件的收据验证。
8. src/domain/message/messageBlocks.js 的 normalizeAssistantReplyForConversation → serializeMessageBlocks → src/services/remote/mobileSync.js 的 exportMobileSnapshot → mobile-sync/protocol.js 的 validateSnapshot → ios/Melo/ReplyDocument.swift 的 parse → ReplyPatch.text。用真实 Git 补丁、空白行和 CRLF 对照原始字节和可应用性。

审计止于临时持久化、浏览器交互和 Swift 复制用的字符串。同步 v1 字段、Android 接口、模型和工具权限不变。验证用模拟响应，不触及用户数据、付费接口、真机剪贴板或安装。

## 补充检查

scope7b.log 的附件入口验收发现真实窗口在选择 PDF 后，neuralDom.js 的 reconcile 把已打开的菜单节点复用为 Agent 容器，composerOverlays.js 的 sync 仍将其置顶，导致发送键无法点击。证据在 editor7/final-state.png 与 diag7.log。给 viewComposer.js 的菜单和 Agent 容器各自固定 DOM 标识。通过 desktopReachability.browser.test.js 从选择器添加 PDF，移除后核对发送按键的实际命中。用临时数据的额外浏览器验收继续点击发送并检查恢复草稿与补图重试。

## 实施和复测

日志位于本分支 .tmp/ui-dual-1213/。red7.log 有 8 项失败，包含两类错序。red7ios.log 是 Swift 同名目录错误的修前断言。两条原先要求把消息拼起来的测试改为分别断言两条原文、原编号和草稿切换。普通补丁不可再假定路径带 Git 前缀，原有正向样本补齐 Git 文件头，保留对前缀及多段补丁的断言。

- 附件在打开时核对显示会话、编辑器版本和目标。选择期间切换则取消。已开始的读取可跟随原会话，发送、删除或替换草稿后失效。ui7.log 的首轮测试发现空草稿换页会丢附件，现已改为按草稿生命周期核对。att7.log 的 75 项通过，最终版本以两档记录为准。
- 普通消息、自动补发、团队任务和补图保留请求编号与有效参数。对未确认的附加指令保留可切换的独立草稿，重放成功时只核销未被编辑且服务端已消费的内容。等待更早回执，超时则保留后续未发送的文字。失败后不把补发内容和其它附件拼接。
- 自动补发附带 preserveSelection，实际落盘仍指向当前前台会话。已清除的图片请求释放旧重试记录，重试使用结构比对，不再次序列化蒙版。服务端和同步 8 项见 back7.log。
- iPhone 只有核实 Git 文件头后才去掉路径前缀。无法判断则独立展示，见 run7ios.log。patch7.log 从临时库 git diff 经桌面正文解析、序列化、移动同步、Swift 原文读取，逐字节一致，git apply --check --reverse 通过。
- browser7b.log 在 800×500 真实 Chrome 下通过文件选择、移除、模拟失败、切换和重试，见 editor7b/local-file.png。未调用真实模型或在用户设备安装。

## 最终回归

快速档 run-RxCVLf（344/645 个文件，3,208 项 JS 通过，0 项跳过，24 组 Swift 通过），集成档 run-RsamMT（645/645 个文件，5,420 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，集成档的 Android 与设置浏览器检查通过。 基线 4ce01ce6，代码摘要见 fingerprint7.txt。两档回执位于 .tmp/test-runs/ 对应编号的 summary.json。可复跑 npm test -- --base 4ce01ce6。专项测试与两档有重合，不合计。

## 4c620562 推送前复查

Git PP 评级 D，已阻断，远端回读 4ce01ce6。追加范围见 scope8.log。仍在原八项的编辑器、去重、顺序、页面状态和补丁边界内。此次验证后不自行重复 Git PP。

- controller.js 的 handleSendMessage → app.js 的 handleComposerCommand → patchSettings → 原编辑器。命令发起时记录归属和版本，验证后台切换和同一草稿新输入。
- imageControls.js 的 handleImageInput → turnDelivery.js 的 matchesRetry → requestContract.js 的 chatRequestFingerprint。验证恢复缺省值时沿用编号，真实参数变化不可拿旧结果。
- sendSupplement → api.js 的 postSupplement → chatRoutes.js → supplements.js 的 addSupplement、takeSupplements。核对前序、同编号和 4000 字限制，不截断、不跨缺口执行。失败由客户端状态及 HTTP 回执明确处理。
- applyOptimisticUserMessage 与终态刷新不得覆盖前台设置。验证正在处理和已完成两个时点。
- 桌面补丁序列化 → shared/replyDocument.js → Swift ReplyDocument。验证 Markdown 空格缩进围栏。边界仍止于临时数据、浏览器及 Swift 复制原文，未安装或请求付费模型。

### 追加六项修正与最终回归

- 命令回调只消费发起草稿中未改动的命令。自动补发不触发乐观导航，设置页不会套用聊天页返回的快照。browser8.log 和 editor8/mode.png 在临时 Chrome 工作区核实切换到编程模式后原会话的草稿仍在。
- 同一图片请求恢复缺省数量时，对齐传输层省略值与图片参数语义，复用原编号。模型生成未真实执行。前序编号 afterId 经 postSupplement 传到服务端，后发先到时返回 409，不能提前被取走。超过限制时输入框保留原文，HTTP 返回 413。routes8.log 记录真实回环 HTTP 逆序、4000 与 4001 字及同前缀验证。
- 外层围栏避开补丁内最长的反引号串。patch8.log 是带缩进 Markdown 上下文的真实 Git 补丁经桌面、移动同步、Swift 读取后的字节对照与反向 Git 校验。

修正前 red8.log 的 8 条断言失败，修正后 green8.log 的 90 项专项通过。最终一轮按 fingerprint8.txt 校验两次修复的 25 个文件。快速档 run-PQ1ViT（436/645 个文件，3,639 项 JS 通过，0 项跳过，24 组 Swift 通过），集成档 run-TfyCjQ（645/645 个文件，5,428 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，集成档的 Android 与设置浏览器检查通过。 用例与前轮有重合，不重复相加。上次 Git PP 回执见 pre-review-4c620562.txt、remote-4c620562.txt。追加代码尚未重新做推送评审或安装。
