# Melo UI · 轮次与补丁传递复查

2026-12-13，分支 codex/ui-reading-20261212，起点 cbd7fe29。上次 Git PP 评为 D，未推送。按用户最新指示，先修复 7 项并复测，完成后再运行一次 Git PP。范围报告在 .tmp/ui-dual-1213/scope9.log。

## 调用与约束

- desktop-ui/features/chat/controller.js 的 handleSendMessage → sendSupplement → api.js 的 postSupplement、streamApi → turnDelivery.js 的 settleSupplements → reconcileTurn → scheduleFollowUp。按会话和发起时的上下文决定能否自动续发。检查晚回执、已入队、跨对话、切换 Agent、项目或模型、停止和完成。
- controller.js 的 handleSendMessage → drafts.js 的 returnFailedDraft、recoverDraft → 再次提交。原请求保持文字、团队或图片身份和请求号。选择附件与拖入文件经过 queueComposerFiles → draftDestination，检查进行中的读取与失败恢复、换页、删除及重试。所有草稿只在当前窗口内存，未增加日志、凭据或外部权限。
- src/services/chat/sendChatMessage.js 的 normalizeAssistantReplyForConversation → src/domain/message/messageBlocks.js 的解析与序列化 → artifactService.js 的 extractArtifacts、normalizeArtifact → 既有制品存储。同步经 exportMobileSnapshot 到 iOS ReplyDocument.parse、RunProgress 与复制。测试长围栏、间隔文字、Markdown 上下文、换行及原文。保留已有接口和历史制品的归属。
- iOS TopicPreview.compact → RunProgressList → RunFileRow。独立临时模拟器检验有明确 Git 路径的单行和路径歧义分行、大字号、折叠与复制。不改正式入口或安装设备。

## 验收

先留下失败复现，再运行定向、真实浏览器隔离用例、临时 Git 和 Swift 原文、模拟器与快速和集成两档。失败先修复。仅提交列明文件，保持其他线程和本机安装原样。远端变化时先检查安全同步条件，拒绝强推。

## 七项修复与复现结果

1. 依用户选择，当下一轮抢先发送时，立即将同会话未结算、已入队的旧补充移入单独的待核对草稿。已消费的内容不恢复，迟到的回执不再触发发送。重新取用须先切换草稿再提交。原对话、Agent、项目、模式或模型选择有变化时也暂停自动续发。src/state/conversation.js 在后台会话摘要提供 Agent 与模型选择标识，排除连接地址、密钥和完整服务配置。只比较当前窗口已获知的上下文，草稿沿用窗口内存生命周期。
2. 编辑器先核对恢复身份再决定是否进入命令解析。原样重试沿用原请求号，手动选择重新执行才另发。恢复的 /task review 作为模型文字交付。用户另写的命令仍按命令执行。
3. 读取中的每批附件独立占用当前草稿，失败回复进入恢复队列。旧读取释放不会解锁新一批。正在读取时暂停切换恢复草稿。
4. HTTP 响应体传输在确认前异常，提示先核对执行情况，保留原请求编号。明确停止、服务错误与完成后的断流分开处理。首次定向回归还发现失败提示重复，已消除重复通知，保留原断言。
5. 普通代码与补丁共用分块器提取制品，补丁保留上下文空格和原有换行。缩进的 Markdown 示例不会生成伪补丁。
6. 逐行识别同字符且不短于起始标记的结束围栏。依据统一补丁区块的行数保护 Markdown 上下文。两份补丁之间的警告文字保留为独立正文。同步更新 Swift 阅读器与共享 JS 产物。
7. 正向模拟器样例补齐 Git 文件头，路径歧义单测与界面验收都要求两行分别展开。正式运行记录没有放宽匹配条件。

## 验证与边界

证据在当前分支的 .tmp/ui-dual-1213/。此前评审和远端记录为 pre-review-cbd7fe29.txt 与 remote-cbd7fe29.txt。修复前 red9b.log 的 11 个用例失败，red-ui9.xcresult 的单行断言得到两行。修复后执行以下检查。

- `node --test desktop-ui/features/chat/controller.test.js src/domain/artifact/results.test.js src/http/mobileSyncScenes.test.js src/state/conversation.preview.test.js desktop-ui/replyDocument.test.js`。fast9.log 共 98 项通过。包含同一会话晚回执与排队、切到其他会话、换模型、确认过的补充、并行附件读取、断流、主动停止及制品读回。
- browser9.mjs 使用临时目录和 Chrome 800×500。browser9.log 记录 PDF 选择、旧回执迟到、新草稿不变、重试同号且本地任务创建次数为零。截图在 editor9/。routes9.log 是临时 HTTP 对乱序、去重、超限与审批版本的验证。
- patch9.log 对一份真实 Git 改动，依次检查桌面消息、制品 JSON 读回、同步快照和 Swift 复制文本，逐字节一致，并通过 `git apply --check --reverse`。
- iOS 临时模拟器套件 MeloConnectionUITests 中的 testCompactExecutionDisclosures、testCompactExecutionLargeText、testCompactAmbiguousPaths 均通过。check-ui9.xcresult 和重新打入共享脚本后的 final-ui9.xcresult 保留两次记录。
- 首轮快速档 run-3alFWs 的 3309 项 JS 中 1 项出现 INCOMPLETE_TRACE，发生于另一组模拟器检查期间。原临时目录已清理，无法断言具体原因。独立串行执行 `node --test --test-concurrency=1 src/runtime/loopTrace.test.js src/services/chat/loopTrace.integration.test.js` 的 8 项通过，其中包括写入超时保持不完整的反例。3 次额外探针均为 50 个事件、0 丢失。保留 quick9.log、trace-alone9.log、trace-probe9.log。
- 错开模拟器，以 3 个并发位置和 1 个重任务上限完整重跑。未改变产品 100 毫秒限制、断言或测试范围。23 个代码、测试及生成文件以 fingerprint9.txt 和 fingerprint9r.txt 核对，按 plan9r.log 执行 `npm test -- --files`，再执行 `npm test -- --base 4ce01ce6`。快速档 run-fvyIXg（376/645 个文件，3,309 项 JS 通过，0 项跳过，43 组 Swift 通过），集成档 run-EISLE3（645/645 个文件，5,442 项 JS 通过，0 项跳过，43 组 Swift 通过）。两档零失败，集成档的 Android 与设置浏览器检查通过。

不同档位用例有重叠，统计分列。未调用真实付费模型，未覆盖已安装设备。此次提交后按用户要求执行一次 Git PP，推送结果以该次评审与远端回读为准。
