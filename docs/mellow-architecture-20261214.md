# Melo 的权限、完成凭证和任务生命周期

2026-12-14 至 12-15。产品仓库 master 从 e10f75da 快进至 3f066bac，已有未提交的 UI 方案与交接单独保留。范围为用户选定的三项架构修复。沿用现有界面和账号，为恢复回执增加可选字段，不迁移用户数据。原始证据在产品仓库 .tmp/mellow-architecture-20261214/。

**最终结果**　基于已合入 iPhone 72 的 3f066bac。快速档 run-CtOdSh 和整批集成档 run-RjroqL 均通过。仅本地提交，未发起新一轮 Git PP、远端推送或设备安装。其他线程的安装回执不能证明本次修改已安装。

## 执行链路与审计边界

依据 architecture/modules.json、root-scope.log、当前调用方与上一轮[复核](mellow-review-511f774f-20261214.md)。每项先追入口、共享状态、实际副作用及失败返回，分别检查三个端已有的消费路径。

1. 桌面发送经 chatRoutes、sendChatMessage 进入媒体预取和 chatExecutionRunner。原消息、历史解析和补充进入一次会话绑定的限制，prepareNode、turnToolPolicy、invokeModelNode、技能、成员、executor 在声明与实际派发各检查，原生模型工具与独立图片请求还要覆盖等待凭据、审批、队列和重试后的时间窗。iPhone 的 PhoneSupplements、AgentLoop、ChatStore 及各连接在发送前使用同一策略。验证拒绝后请求数、已获准的局部能力、跨任务隔离、取消和授权变化。用户指令只能收紧宿主能力。
2. 工具结果由 sharedAgentCore.results 和手机适配器写入观察记录，经 shared/agent/goal.js 核验、completion.js 普通或限额交付，最终持久化并展示。统一证据资格、有效引用、执行顺序和终态，检查未引用的实际副作用与截断。保留真实完成部分，缺证不自动重试。
3. desktop-ui/features/chat/controller 经流式请求、turnLedger 和 taskRunLifecycle 到持久化恢复。跟踪 requestId、补充确认、已执行副作用和终态事实，手机恢复和桌面回放共用相同决策。验证断流、重放、新执行、取消、过时事件、未确认草稿、重复结算和恢复。
4. 已知缺口包括第三方服务端的真实扣费、在途请求能否被第三方撤销、真机长后台和线上同步。本轮使用隔离工作区、模拟传输、本机浏览器及未签名编译，禁止修改正式数据。完整清单统一运行影响计划、快速档及自远端基点的集成档。每项专有边界随实测更新。

## 第一轮隔离复现

证据目录为 `.tmp/mellow-architecture-20261214/`。root-red.log 复现旧任务结束仍允许用工具、工具内部等待批准时撤权后仍写入、请求准备期间撤权后仍发送 4 个工具、等待凭据后仍发起图片生成。root-1.log 另暴露 2 处启动前错误语义回归，调整订阅点后 root-2.log 153 项全部通过。启动前拒绝沿用 REQUEST_TOOL_DENIED，启动后走中止流程保留已执行的不确定性。跨端交付与任务恢复仍在核对。

## 跨边界验证

- `shared/agent/turnAccess.js`、`src/runtime/{turnAccess,providerDispatch}.js` 与 `src/tools/toolProtocol.js` 使每次执行拥有独立且只能收紧的授权。原始声明与模型别名用进程内映射关联，不向服务端传内部能力。HTTP 请求从第一刻绑定本次队列，旧回调不能消费相同 ID 的新补充。stale-red.log 与 wire-red.log 分别复现串轮和工具别名漏检，root-4.log 196 项通过。文件工具在提交后、真正修改数据前复核，不打断已开始的原子变更和清理。
- `shared/agent/{goal,evidence,completion}.js` 和 `src/runtime/sharedAgentCore.js` 共用证据准入与最终结果核验。结合未被模型引用的真实动作核查路径、撤销、移动、失败和拒绝。区分正文过长和观察丢失。手机超过 128 条或 1.2 MB 时传 historyTruncated 标记。evidence/{red,provenance-red,all}.log 最后 605 项通过。iOS 真实发送入口用 URLProtocol 计数，系统数据源使用测试替身，见 iphone/validation2.log、native-final.log。
- `shared/agent/turnLifecycle.js`、`src/services/chat/{turnLedger,turnState,imageTurnState}.js` 统一准入、终态、交付与重试。原请求仅查询的 HTTP 头为 `x-melo-replay-only: 1`，账本缺失不能触发新执行。未完成图片与任务同次收尾，原请求结算时封存补充，自动追加由服务端再次核对。手机只有有效游标与匹配的身份、连接和权限才允许继续。lifecycle/target-2.log 191 项通过。
- browser.mjs 在临时数据目录启动真实服务，用模拟 SSE 依次制造断流、处理中、修改生成数量、取消再确认。390 和 1360 宽度的原 ID 查询携带只读头，取消无新请求，确认才发送一次新 ID，页面无错误。见 browser.log 与 warning-{390,1360}.png。各定向集合重叠，不相加。

## 发送、恢复和打包复核

- 文件写入、编辑、移动、新建目录、回收站和备份恢复等 9 个撤权场景已实测。evidence/file-{red,backup-red,all}.log 最后 253 项通过。仍在进行的远端操作和已经开始的原子写入可能产生效果，不能因本地撤权推断已回滚。其他程序在最后一条回执之后操作磁盘也不在回执证明范围内。
- lifecycle/target-final.log 共 209 项通过。新版桌面与服务端需配套使用，旧服务端可能忽略只查询请求头。恢复不等于新执行授权，已改参数需明确确认。模拟传输不证明供应商如何计费。
- contracts.mjs 保留[第六轮](mellow-review-511f774f-20261214.md)的 15 个权限和 9 个交付输入与期望，比较历史产物和本次生成的共享包。511f774f 有 2 项不符，e10f75da、本次原入口、本次 turnAccess 入口均为 0。见 contracts.log。这些已知样例不能估算其他场景的通过率。
- iphone/frozen.log 重编 6 组 Swift 全过。ios-build.log 记录未签名 arm64 模拟器编译成功。first-quick-79/packaged.sha256 记录修正容量前的首次包比对。inventory.log 对仓库基线与 df60746e 核对 20 类规则，无新增项。
- 初版影响清单在等待仓库测试锁时补入 `src/safety/backup.js`，已停止旧的 78 文件流程，79 文件清单的结果见下文。

## 完整回归发现和修正

首次 79 文件快速档 run-esUAi8 中 5,352 项 JS 有 2 项失败。记录在 first-quick-79/quick-summary.json，未用首次结果代替后续回归。

1. 执行层能接收 32 次调用，旧核验只接收 16 个引用。现由 `shared/agent/goalReview.js` 的 GOAL_REVIEW_LIMITS 给出统一窗口，用于目标、交付和任务空间展示。批次测试直接读执行合同的 maxCallsPerResponse，验证最后一个引用丢失或超量都不能宣称完成，并验证所有有效 ID 完整展示。batch-red.log、batch-verified.log 记录先失败再通过，共 131 项。重建后手机场景脚本只有序列化容量的两个字符改变，清单更新来源哈希。
2. 生命周期测试 4 个断言均通过后，Node 在 ONNX Runtime 原生遥测线程退出时发生 SIGSEGV。见 lifecycle/crash-5838.log。仅在 `turnLifecycle.test.js` 注入确定性向量提供者，保留索引执行与全部断言，并在清理前等待后台任务。lifecycle/isolated-lifecycle.log 退出正常。此验证未证明生产环境 ONNX 退出风险已消除。
3. 新增目标审查模块与两份场景生成物后，以 82 文件清单从影响分析开始重跑。parity.mjs 使用桌面模块和 iPhone 内置共享包比对 512 种限制组合、4,608 次单项收紧及 64 种续发状态，共 5,184 次结果一致。仅一种状态能立即继续。contracts.log 的既有 24 条断言也已在新包复验。

## 并行合入

另一线程在测试排队时把本地 master 快进至 e56d0aae，包含 e10f75da。交叉文件为两个交接文档、模块地图、ContentView.swift 及两份手机场景生成物。核对后新界面仅叠加草稿仍为所发文本时才清空的保护，保留其他线程的交接和发布文档。旧计划保存在 queued-e10f，未作为验收依据。新基线上重新生成场景、模块地图并用完整清单运行。覆盖原始批次的集成起点仍为 df60746e。

合入后重验 browser.log 两个宽度通过，ios-build.log 未签名 arm64 模拟器编译成功。packaged.sha256 内置共享核心与源码打包结果相同（04fada629894），手机场景脚本也一致（6db12dcf23c2）。inventory.log 对照 20 类静态规则没有新增项，parity.log 和 contracts.log 再次通过。

## e56d0aae 上的验证

`paths.txt` 含本轮 82 个文件，`verified-e56d/tested.sha256` 覆盖 79 个非文档文件。影响计划与快速档使用同一清单。run-SpkGVy 选中 561/656 个 JS 测试文件，5,356 项通过，无失败、取消或跳过。43 组 Swift 回归通过（复用编译缓存），Android JVM、Lint、Debug、Release 与语法、文档、生成器、渲染检查通过。原先失败的两项均在同轮通过。见 verified-e56d/quick-summary.json。

首次整批 run-VZUPHa 等待其他任务的锁超时，记录高负载及多项异常耗时。结果有 6 项失败、37 项取消和浏览器交互报错，设置验收未启动。重新运行的组合命令自动审批超时，单条 npm test 在缺少 JAVA_HOME 时停于 Android 启动（run-1JSjHn）。恢复本机 OpenJDK 21、Android SDK 和测试用浏览器环境后从原始范围重跑，未延长用例超时或更改断言。run-qGgGRs 覆盖 656/656 个 JS 测试文件，5,831 项全过，43 组 Swift、Android 和设置浏览器通过。期间 HEAD 快进，故该轮仅作定位参考。上述记录见 verified-e56d/ 的各次摘要。

## 3f066bac 上的验证

21 时 05 分并行合入 iPhone 72。3f066bac 对比 e56d0aae 的交叉项是两个交接文件与 ContentView.swift。对比 79 个非文档送测文件的哈希，仅 ContentView.swift 变化，保留新版键盘与输入框布局，增加发送后仅清空原文的条件。重新比对交接片段，并在新主线上重新生成地图、检查场景、无签名编译 iPhone 72、核对包内脚本及运行双宽度浏览器。shared 核心与场景摘要分别为 04fada629894、6db12dcf23c2 开头。

run-CtOdSh 以 82 文件清单执行影响计划和快速档，覆盖 561/656 个 JS 文件，5,358 项通过，跳过、取消和失败均为零。43 组 Swift 使用编译缓存并通过，Android JVM、Lint、Debug、Release 通过。见 verified/quick-summary.json。run-W2lVZi 运行期间多组无关组件出现超时，日志包含约 1,075 秒与 2,892 秒的用例耗时，4 项失败、37 项取消，见 verified/timed-out-summary.json。本次未改动任何用例的时限、断言或选择条件。

## 最终整批结果

12 月 15 日在 3f066bac 及本轮改动上使用本机 OpenJDK 21、Android SDK 与隔离浏览器，执行 `npm test -- --base df60746ed635d6dd735f5b467f36851081852773`。运行期间通过 caffeinate 防止空闲睡眠。run-RjroqL 已拿到测试锁，耗时 301.1 秒。用例超时和断言均保持不变。

- 656/656 个 JS 测试文件，5,831 项通过，失败、取消和跳过均为零，计划内未执行项为空。逐文件回查 run-esUAi8、run-VZUPHa、run-W2lVZi 出现非通过记录的测试文件，分别 2、37、41 个，均在本次执行中通过。各轮集合重叠。
- 43 组 Swift 通过，复用编译缓存。另有独立的未签名 iPhone 模拟器编译与应用内资源比对。Android JVM、Lint、Debug 和 Release、设置浏览器验收、语法、文档、生成器、共享渲染预检全部通过。
- 快速与整批摘要在 verified/quick-summary.json 和 verified/integration-summary.json。最终核对 verified/tested.sha256，79 个非文档文件与送测版本逐字节一致。交接按片段提交，其他线程的界面发布材料留在原处。

仍未验证正式账号的真实扣费、第三方已收请求的取消、真机长时间后台、线上同步及生产 ONNX 退出行为。真实自然语言中未能提取为结构化目标的部分仍需核验器理解。本地回归结果不能预测新一次预审评级。
