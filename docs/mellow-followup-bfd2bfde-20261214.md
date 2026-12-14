# 断流与恢复后的边界复核

2026-12-14，基于 master bfd2bfde，承接[上一轮九项修复](mellow-fixes-a2b64290-20261214.md)。在产品仓库根目录运行。初始文件清单与 npm run scope 的输出留在 `.tmp/mellow-followup-bfd2bfde-20261214/` 的 `inspect.txt` 和 `scope.log`。本地修复范围不含发布。保留并行 UI 交接。

## 修改前核对的执行链路

1. 付费重试。桌面编辑器 → desktop-ui/features/chat/controller.js 的 handleSendMessage → imageControls.js 的 peekImageTask、turnDelivery.js 的 matchesRetry → 弹窗和 chatApi 流式发送 → 异常时 drafts.js 的 returnFailedDraft 和 invalidateImageRetry。核对相同请求、改提示词、放弃原参数、取消、二次失败和显式重发。检查发送次数与身份，避免覆盖其他编辑器。
2. 文件凭证。实际工具参数经 shared/agent/completion.js 的 completionObservation 生成 effectBinding。evidence.js 的 requestedFiles 和 covers 被 goal.js 的 goalCandidate、reviewGoal 与 completionReceipt 共同使用。核对文件顺序、无后缀名、中文与英文否定、解释、无工具和限额收尾。只验证可识别的明确要求，不能遍历全部自然语言含义。
3. 约束。shared/agent/retrieval/instructionText.js 的引号及当前指令 → requestPolicy.js 的 deniedActions、getRequestNetworkPolicy 和 requestAllowsTool → src/http/chatRoutes.js 的补充入口 → src/services/chat/supplements.js 的 rememberLimits 和 media 信号 → sendChatMessage.js 的网址提取 → src/media/index.js 的 enrichMessageWithMediaContext。以模拟网络请求计数检查已接受的限制，区分只禁搜索和禁止联网。共享代码生成后核对 iPhone 副本和跨端契约。
4. 手机恢复。ios/Melo/ChatStore.swift 从 ReplyCheckpoint 的 cursor.goal 及 supplements 恢复，分别含已采用与未采用的补充。AgentLoop.swift 的 narrowRouting 在主循环收紧能力，PhoneSupplements 的 restore、admit、allows 供成员和主会话共用，endSupplements 决定未使用条目自动发送或留草稿。核对恢复、再次入队、成员工具调用及已消费内容不重复发出。使用 Swift 夹具，不接账号或真机。
5. 历史存储。src/state/stateStore.js 的 prepareCommit、preservedCheckpoints、commitState → src/memory/checkpointer.js 的 pruneThreadCheckpoints → loadState 冷读。复查轮换、清空和删除与保留备份共享的检查点。只写隔离目录，不操作用户历史。不主动回收独立备份。

原有测试已覆盖张数变化、部分混合文件、实时撤权、磁盘失败和连续设置保存。本轮补查相邻状态转换。复现采用模拟模型和拦截响应。真实提供商已接收的请求无法撤回，真实计费、系统中断及设备安装不在本轮验收范围。

## 追加核对本地工具限定

探测脚本 probe.mjs 发现“不要使用任何本地工具”未拦截日历。已补跑范围查询，见 scope3.log。核对 requestPolicy.js → shared/agent/search.js 的 planRequest、internalRouting.js 的成员分配 → src/services/chat/execution/turnToolPolicy.js 的 narrow 和 applyRestrictions → src/tools/executor.js 的 executeToolWithTraceContext、executeScopedTool 以及 chatActionPlanning.js 的本地审批提案。补充沿同一轮 supplementPolicy 生效。iPhone 通过共享策略入口与 PhoneSupplements 收紧。以原有网络工具分类区分明确的线上操作与本机操作，未知工具不放行。不改变服务商、模型、权限授予或计费设置。验证已发放能力下的执行计数、审批计数、联网与本机分别撤权的组合。未测试第三方实际服务。

## 修复与反例

- desktop-ui/features/chat/controller.js 复用真实的 matchesRetry 比较结果。先前用旧提示词和旧提示词比较，只改文字就能另起请求。清掉图片设置后只保留风险提示，不再保留旧蒙版或重试身份。只要原账单状态不确定，修改原图像或团队请求需确认。取消保留编辑内容，不发请求。原样重试沿用原 ID。用户明确确认后仍可启动新请求，可能再次计费。
- ios/Melo/AgentLoop.swift 的 PhoneSupplements 从恢复目标单独读原文和已采用的补充，重新求出限制，不把旧消息重新入队。恢复状态格式不合法时拒绝派发和新增补充。队列中未消费的内容仍按原有规则保留。Swift 夹具复现了恢复后队列遗漏限制，修复后模拟成员未执行被禁止的调用，队列只含新补充。
- shared/agent/evidence.js 按操作、文件列表和语句边界核对凭证。带扩展名路径只识别一次，补全列表前后的普通文件名，保留中文文件和目录及用户主目录前缀。区分前置宾语、共用宾语的多个禁止动作、说明文字与下一个动作。单独出现且没有文件标记的普通名词仍可能有歧义。首版在 but do not 上把相邻宾语移给了错误动词，见 focus-a.log。修正后原用例和新增用例均通过。14 种文件名与 6 种次序及写法组合，早期 21 种失败，最终 84 种均通过。每种都验证缺少左边、缺少右边和完整凭证。
- shared/agent/retrieval/requestPolicy.js 处理明确的网络请求禁令、外部链接、分隔空格和工具量词。仅出现“网络请求”作为话题不触发禁网。禁用本地工具的限制沿用网络工具分类，按当前轮次累加，经 search.js、supplements.js、turnToolPolicy.js、chatActionPlanning.js 和手机队列生效。网络工具仍受原有许可和禁网限制。不能确认属于网络工具的扩展按本机工具处理。明确禁止所有工具仍覆盖两种范围。
- src/state/checkpointCommit.test.js 新增删除当前会话与两份独立备份共用历史的回归。验证删除后仅剩备份所需数据，并逐份恢复。此项原实现通过，无需变更存储或自动清理策略。

## 专项验收

- red.log 记录最初八组 JS 反例。live-red.log 记录两组本地工具反例。path-red.log 记录混合路径反例。swift-red.log 记录恢复断言。首次本地工具测试 local-red.log 的模拟审批未回传，导致一项 120 秒超时，故改为复用原有自动应答夹具。重新复现后核对执行和审批次数均为零。没有放宽生产权限或旧断言。
- focus-final.log 中 11 个文件共 456 项通过，失败、取消、跳过均为零。另核对模拟禁网后网址提取请求数从一变零、独立进程两次冷读、两份备份恢复及 H1 至 H20 对比无新增项。见 cold.log、matrix-final.log、audit.log 及 red-green.json。
- Chromium 连接本机隔离服务器，拦截发送接口。先断流，再原样重试返回 REQUEST_IN_PROGRESS，随后仅改提示词。修前直接发出了第三次请求。修复后在 390 和 1360 像素宽度均先弹确认，取消无新请求，确认新增一次且换 ID。两处按钮完整可见，页面无报错。见 browser-red.log、browser-final.log、warning-390.png、warning-1360.png。未实际计费。
- 未签名 arm64 iPhone 模拟器目标构建成功。打包的 agent-core.js 与共享核心、手机副本哈希相同，生成清单逐字节相同。已清理隔离构建产物，保留 ios-build.log、packaged.sha256 和 ios-clean.log。没有在设备上安装或测试后台中断。

- parity.mjs 将 70 条权限判断与文件操作、审核及限额收尾合计 148 次输入分别交给共享源码和手机端 agent-core.js，逐项核对结果并检查预期，见 parity.log。手机端副本在 Node 的隔离 JS 环境运行，Swift 另由 AgentLoopTests 验证。

## 最终回归与运行方式

| 档位 | 日志目录 | 选中测试文件 | 预检通过 | JS 通过 | 失败、取消、跳过 |
| --- | --- | ---: | ---: | ---: | --- |
| 快速 | run-X3yaiY | 456 / 652 | 4 | 4392 | 均为 0 |
| 集成 | run-5JdIzY | 652 / 652 | 6 | 5751 | 均为 0 |

两档均通过语法、文档、Swift 编译和 43 组 Swift 测试、Android JVM、Lint、Debug、Release。集成还通过共享渲染资源和设置页浏览器验收。所有选中阶段均执行，快速档未选的 196 个文件已由集成覆盖。不同档位有重叠，不累计计数。

从 df60746e 起核对整批变化。将此前四次报告中 29 条记录按用例和路径对照集成日志，上一轮九项修复对应的 10 条 JS 检查及 Swift AgentLoop 测试也通过。见 review-map-integration.json、red-green.json 和 `.tmp/test-runs/` 中相应编号的逐项日志。快速和集成前后均复核了 19 个非文档文件，内容与 `verified/tested.sha256` 相同。另检查共享文档和本专项的链接，只提交本线程段落。两档摘要在本地专项目录 `verified/`。

在产品仓库根目录运行。本机使用 JDK 21、Android SDK、Xcode、Chromium 和隔离测试目录。paths.txt 列出 22 个本轮变更文件，focus.txt 为 11 个定向测试文件。专项脚本与日志保留在本机。

```sh
d=.tmp/mellow-followup-bfd2bfde-20261214
npm run check:agent-core
node "$d/cold.mjs"
node "$d/browser.mjs"
node "$d/matrix.mjs"
node "$d/parity.mjs"
xargs npm run test:plan -- --files < "$d/paths.txt"
xargs npm test -- --files < "$d/paths.txt"
npm test -- --base df60746ed635d6dd735f5b467f36851081852773
python3 "$d/verify.py" quick integration
```

最后一行复核本轮留存日志。未重跑 git pp 或发起新评分，未推送、覆盖安装、调用真实模型或核验实际账单。
