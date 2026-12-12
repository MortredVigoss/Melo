# Melo 稳定性、调度和预算复核 · 2026-12-12

范围为产品基准 4ce01ce6 上一轮 20 组发现。已核对主仓实际差异，未纳入他人未提交交接或独立手机分支的界面改版。以下为执行前边界及其后验证记录。

## 调用链与停止条件

- 08　ios/Melo/MeloApp.swift 的 scenePhase → ChatStore.swift 的 leavingForeground / enteredBackground / becameActive → startReply 内按 attempt 归属的后台租约、saveCursor、pauseReply / discardCheckpoint → recovery / resumeOnReturn → 按原 chatID、questionID、预算、绑定与在途动作恢复。AgentLoop.swift 传播断线与预算错误，ChatGPTProtocol.swift 的 ChatGPTSSE.finish 和 ModelStream.swift 的 ModelStreamDecoder.finish 区分 EOF 与明确的协议错误。停止于原 checkpoint 原子写、已有权限与重放校验和租约调度器。检验延迟取消、主动停止、超时、子任务取消、截断与正常终止。真机系统授时、推送与真实模型不在离线结论内。
- 18　src/development/service.js → git.js 的 repository / privateGit / changed → process.js 的 command / requireSuccess → Git 根路径、哈希和 NUL 路径。runner.js、nativeRelease.js 与 simulator.js 的结构化读取共用成功解析规则。保留有界诊断、超时、失败传播和流式日志，停止于子进程出口。使用隔离仓库与合成输出，不操作用户候选任务、Docker 和安装。
- 20　scripts/verify-daily.js 的选组 → test-plan.js 的 planTests → test-stages.js 的 platformStages / stageBatches → runner 与 summary.json。区分显式全量、普通集成、快速、仅文档与 Linux 未执行项，失败保留阶段及剩余项。到运行器状态与隔离目录为止，不改隔离、基线或发布条件。清单脚本的扫描范围与构建、端到端验证分别记录。

- Swift 授权写入附查。CapabilityElevationRuntime.swift 的 respond / revoke / releaseRun → writeGrants 写入后验证排除备份的元数据。只记录系统错误的域与代码，避免权限明细和文件路径进入日志。写后属性读取失败不能把已经成功的撤销逆转。真实设备是否排除备份需在可访问相应属性的系统复核。

### 并发复核与计时增补

16　src/services/chat/sendChatMessage.js:withPerformanceTrace → src/agents/delegate.js:delegateTask → workspaceScheduling.js:withWorkspaceWriter / waitForTurn → subAgent.js:runSubAgent → executor.js:executeTool → trackWorkspaceWork。区分等待写权限、子任务模型和实际工具执行。计时复用已有 scope，不采集路径、提示或工具参数，失败保留异常。中止后真实工作归原工作区，跨工作区嵌套 A→B→A 确保登记到 A。检查到队列释放、下一写入次数和计时事件为止，工具执行路径使用本地替身，不连接外部服务。阶段允许嵌套，耗时不能简单相加。

## 20 组问题的处理结果

本地实现 08d74376。表中“通过”仅指列出的用例与样本，不代表设备或整体发布验收。对照来自相同产品根目录的 4ce01ce6 与隔离副本。

| 风险 | 行为变化 | 验证与边界 |
| --- | --- | --- |
| P0 · 01 清理 | 对清单、引用和正文校验后才允许提交或清理。保留一代有效前身，主动删除和清空时淘汰旧副本 | 缺文件、无版本空数组、错属、错误摘要均拒绝写入。检查历史原始字节、手动恢复、重启、附件及删除。没有替用户自动覆盖损坏文件 |
| P0 · 02 串聊 | 补充绑定聊天、请求和补充 ID。迟到的失败回执和断流不得改写其他会话 | 延迟 409、同聊新请求、B 的新草稿和附件、切回 A 恢复均验证。恢复卡在当前页面内，旧客户端缺 ID 时保留兼容 |
| P1 · 03 写入互斥 | 等待取消保留前驱，获锁再查阻塞。排空时也处理取消。仅活跃租约可重入 | A→取消 B→A 结束→C 启动。阻塞时下一操作调用 0 次。过期异步回调、跨目录重入另测 |
| P1 · 04 副作用 | 主调、成员共用同一轮操作记录。已派发的写入及超时后结果未知的调用禁止同参重派 | 两条路径底层调用均为 1 次。未派发、只读、已完成的未知分页操作仍可按策略继续。本轮保护不承诺外部系统跨进程恰好一次 |
| P1 · 05 用量 | 保存末次增量。缺终止事件保留用量下界，相关预算待核对。零额度拒绝，按缺项检索和分页核对 | 正常与断流均保留 65 tokens，第二次分别因超额和待核对停下。三个零额度样本请求数均为 0。未产生实际扣费 |
| P1 · 06 资源与费用 | 区分任务内预留和连接额度。只有符合条件的本轮资源耗尽可走收尾，团队摘要也受剩余额度约束 | 预留前剩 0 或 1 token 均只准入收尾。团队累计 29,999 或 30,000 时均未另发摘要请求 |
| P1 · 07 Android 大账本 | 分批传递，沿用同一政策和时间点，保留未决和明细 | Kotlin 配合实际共享 JS，5,500 条、2,358,413 字符，最大请求 110,361 字符，共 116 次跨桥。只验证容量与一致性 |
| P1 · 08 iPhone 恢复 | 区分主动停止、过期、子任务取消、跨前后台的传输中断和费用暂停。断帧不交付 | 使用 17532d8b 的协议截断处理，与主线当前预算及每回合后台租约合并。独立 Swift 状态机及两种流解码通过。应用整体与真实后台未验 |
| P1 · 09 超长资料 | 仅暂缓协议不能表示的条目，显示待同步，保护导出和删除撤销 | 200,000 与 200,001 字符、软删除、冲突及内存 GET/POST 均验证。v1 上限不变 |
| P1 · 10 Android 终态 | 终态、回答和同步元数据在同一事务中提交，内容未变时跳过写盘 | 离线验证提交前取消、写失败、部分交付、重复进度。Room 真机进程终止仍需复核 |
| P1 · 11 失败通知 | 将已写入的错误回执与成功交付分开 | 模拟供应商失败时通知回调 1→0，无自动追加请求 |
| P1 · 12 MCP | 只重建实际变更的连接，未派发与不确定结果分别处理 | 重配置样本连接 2 次、断开 1 次，保留服务首次和后续调用成功。旧握手迟到、权限、真实 stdio 覆盖 |
| P2 · 13 知识检索 | 按文档复用一次摘要，分批让出执行线程并检查取消 | 2 MiB 已过期索引，回退 2,718→67 ms，另测已索引 58→63 ms。保留原有零分候选策略 |
| P2 · 14 预算开销 | 准入与报表分离。按账本内容、连接、任务、时区、日期及政策复用已结算汇总 | 3,000 条 40 天前记录，双限额纯判断 446→0.6 ms。另测 3,000 条当日含桌面读写与结算，首次 17.95 ms，热 5 次中位 4.42 ms。仍需整本 JSON 原子替换 |
| P2 · 15 历史会话 | 限并发校验所有检查点，非当前历史仅在读取时展开消息 | 原文、历史选择、搜索 ID、增量回放验证。首屏仍读原件，未改磁盘分页 |
| P2 · 16 只读派单 | 按本轮实际可用和可申请能力决定是否独占。记录写锁等待、成员模型、工具执行耗时 | 只允许 file_read 时，有无闲置 Playwright 均达峰值 2。未知及潜在写能力仍独占。嵌套计时不能相加为整轮耗时 |
| P2 · 17 核验 | 仅对明确、低风险的短语翻译省去额外核验。完整原文和窗口足够时放宽长文本字段 | 问候与样例翻译均 1 次，解释仍 2 次。12,001 输入、24,001 回复均完整进入核验。单字段超过 96,000 个 UTF-16 单位或上下文不足时保留未核实状态并提示拆分 |
| P2 · 18 Git | 成功只读标准输出，错误保留两路诊断，各自解码且共享总字节上限 | 路径空格、NUL、拆分 UTF-8、警告、非零退出码，开发用例 33/33 通过 |
| P2 · 19 界面与业务 | HTTP 在提交后组装页面。提取 6 个纯选择器并验证原文相等。后台增量不触发全局重绘 | 32 次非当前对话文字增量，应用级重绘 32→0。模块合图无静态环。未做真机帧率测试 |
| P2 · 20 选组 | 显式全量包含 Android check。计划、实际退出码、未执行与平台不适用分别记录 | 测试脚本覆盖纯文档、Android、Linux 和预检中止。Android 主源码、原生扩展、桌宠适配与对话单列清单，不混入 H1–H20 |

## 同机容量对照

每段聊天 50 条消息，每条 512 字符，模型与向量均为替身，派生索引延后。每次冷读启动新进程，未主动清除系统文件缓存。计时为构造桌面工作区，不含模型推理、设备首帧、网络与安装。各组均验证原文、当前聊天、历史切换、搜索定位与增量回放。

| 数据量与轮次 | 冷态中位 ms | 热态中位 ms | 冷态峰值 RSS 中位 MB |
| --- | --- | --- | --- |
| 20 段，3 冷 8 热 | 65.5 → 38.7 | 3.2 → 3.7 | 222.7 → 228.1 |
| 200 段，3 冷 8 热 | 413.0 → 183.2 | 9.0 → 11.1 | 278.8 → 248.4 |
| 1,000 段，3 冷 8 热 | 1908.1 → 722.4 | 28.5 → 32.1 | 473.8 → 385.4 |
| 1,000 段，独立 5 冷 24 热 | 1915.3 → 678.6 | 31.1 → 29.0 | 499.8 → 378.9 |

第二轮大样本冷组装缩短约 65%，峰值 RSS 降约 24%。热态两轮方向不同，扩大样本后 p95 为 34.9 → 33.5 ms，暂不推断热态收益。2 MiB 知识二次复验回退 65 ms，普通已索引读取 62 ms。3,000 条双限额规则复验中位为 0.6 ms。

## 回归与复核

独立分支基于 4ce01ce6。JS 测试用临时 MELO_HOME，供应商使用替身，未开启真实账号付费任务。原项目安装、运行数据、同步服务和其他线程未提交内容不变。

- 聚焦测试包括状态与同步 133/133、桌面交付与 UI 164/164、任务和预算边界 201/201、计费 54/54、工作区及 MCP 离线 128/128、追加嵌套和计时 94/94。组间有重叠，不能求和。
- 机械基线采用 docs/audit/inventory-2026-10-27.json。908 个文件，H1–H20 新增 0、减少 6。H5 69、H6 2、H14 4、H17 1、H20 3 为存量提示。16 个台账探针未发现开放项。独立宿主清单覆盖 Android 主目录 126、原生扩展 1、桌宠自有适配 3 与对话 2 个文件，这些数量不代表执行了测试。
- 快速档 run-U36Xfm、集成档 run-PCl7Tn、全量校准 run-4IgzBW 预检前四阶段通过。Gradle 的 FileLockContentionHandler 无法创建套接字，Swift 的 TaskLocal 宏进程被 sandbox_apply 阻止。两处均为失败，后续 Swift、JS 与设置浏览器阶段未由门禁执行。JS 另独立运行。场景使用本地已缓存的同版 esbuild 0.25.12 生成并通过资源校验。
- iOS 变更文件经 swiftc 语法解析，单独编译 ReplyBackgroundTests，以及 ModelStream 解码器配合原始 MeloError、ReasoningAppearance 定义的截断样本。未做 iOS App 全量编译、授权账本备份属性和后台切换真机确认。Android 以缓存 Kotlin 编译器及临时资源常量离线编译生产及测试 170 文件、仪器 2 文件，新增 9/9，JVM 全组 368/406，38 项受本机 Socket.bind 限制。未完成 Gradle、APK 或设备验证。
- 下一步在允许正常本地通信和编译的机器运行原生与浏览器门禁，复核真实后台、断流计费、写盘故障和设备承压。服务端仍遵循断连中止策略，同 ID 重发只能回读已完成结果或返回合适冲突。单独的后台执行与结果查询、历史磁盘分页、账本数据库迁移和超长任务分段属后续演进。
- JS 单独整批由临时 home 运行。基准 5,356 项，5,155 通过、194 失败、6 取消、1 跳过。第一次修复后 5,419 项，5,236 通过、176 失败、6 取消、1 跳过。补计时测试及配齐既有素材后 5,421 项，5,242 通过、173 失败、6 取消、0 跳过。比基准减少的 21 项失败来自开发服务 18 项、桌宠素材 2 项和模型资源 1 项。按文件比较，72 个文件仍有失败或取消，未发现失败加取消数增加的文件。123 条顶层失败带监听 EPERM，另有浏览器启动、子进程、文件监听、取消与超时，未逐个排除产品问题。未做真实模型、完整浏览器设置旅程或发布验收。

证据位于隔离副本的 `.tmp/stability-20261212/`。容量见 `state-{before,after}.json`、`scale-{before,after}.json`。合成探针见 `post/` 和 `post-final/`，另有 `billing-io.jsonl`、`mobile-probe.log`。各组日志见 `state-final.log`、`shell-final.log`、`loop-final.log`、`billing-focused.log`、`tools-reentry-green.log`、`timing-green.log`、`mobile-all-junit.log`、`unit-final-summary.json`、`scan/diff.json`。分档摘要分别位于 `.tmp/test-runs/<run 目录>/summary.json`，编号见上。

## 复现命令

以下在此分支根目录执行，先准备与仓库基线相同的依赖、原生扩展、模型和桌宠资源。每一档单独运行并检查退出状态。原生失败时不得将后续未执行记为通过。

```sh
npm run check:agent-core
node scripts/build-interface-languages.js --check
python3 ios/scripts/test.py --check-renderer
node scripts/check-dependencies.js
node scripts/audit-inventory.mjs --out .tmp/stability-20261212/scan --baseline docs/audit/inventory-2026-10-27.json --check
npm run test:plan -- --base 4ce01ce6
npm test -- --base 4ce01ce6
npm test -- --all
npm run test:unit
node scripts/run-focused-tests.js 'src/development/*.test.js' 'src/agents/workspaceScheduling.test.js' 'src/agents/subAgent.test.js' 'scripts/test-plan.test.js'
node scripts/bench-capacity.js --sizes 20,200,1000 --messages 50 --chars 512 --cold-samples 3 --rounds 8 --out .tmp/stability-20261212/capacity.json
```

## 分模块调用链补充

以下为各项动手前锁定的路径与边界。实际结果以上表和回执为准。

### 状态、历史和同步

- 01、15。src/server.js 启动 → desktopSettings.js 的 prepareDesktopLaunchState → stateStore.js 的 updateStateAtomically / readCommitted / readSnapshot（入口捕获 home、清单签名、进程缓存和队列）→ stateHydration.js 的 hydrateState / hydrateChatThreads → checkpointer.js 的 loadThreadCheckpoint（磁盘和缓存）→ ownedSnapshot.js 的 ownSnapshot / commitSnapshot / chatPreviewSource → conversation.js 的 summarizeChat 及 bootstrap.js 的 getDesktopBootstrap。启动、切换历史、实际搜索和快照修改均须原文一致。写路径经 persistStateAtomically、chatPersistence.js 的 persistChatThreads 和 atomicWriteJson，最后 pruneThreadCheckpoints。当前清单或检查点错误必须在修改和清扫前抛错，向启动调用方或 HTTP 调用方报告，保留可恢复原件。派生 SQLite 与记忆 worker 只能在读取到有效快照后工作。合法主动删除不得保留已删聊天的回滚副本。默认数据与 v1 原地迁移仍可用。只用合成 home 注入缺文件、损坏、旧版、删除、重启及编辑。冷读首先验证完整性，非当前聊天延后消息转换，不能将未展开历史作为空数组提交。
- 09。domainRoutes.js 创建 / 修改 → workspaceMutations.js 的 createArtifact / updateArtifact → state.json。mobileSyncRoutes.js 的 GET / POST → portableWorkspace.js 的 refreshPortableWorkspace / applyPortableWorkspace → workspaceProtocol.js 的 putWorkspace / mergeWorkspaces → mobileSync.js 的导入导出。保持 v1 数据形状、冲突向量和软删除本地撤销，超长本地记录独立待同步，不阻止其他数据，也不接受旧远端版本覆盖。bootstrap 和设置页提示，本地导出阻止悄悄缺项。停止在旧有 JS v1 协议编解码和 HTTP 集成测试，不改共享协议、iOS 或 Android。
- 13。prepareNode.js → knowledgeContext.js 的 retrieveKnowledgeContext 和 knowledgeTool.js → knowledgeIndex.js 的 searchKnowledge，读取指定 home 的 store.sqlite，过期或忙时走所选原文。每个文档的摘要只计算一次，保留排序和选定条目边界，分批让出执行线程并传播取消。验证至离线嵌入替身、锁冲突、落后索引和哈希计数，不调用真实模型。
- 未覆盖。真实用户资料、真机同步、生产服务、发布、模型请求、设备授权和第三方库内部。审批、预算、工具执行无行为调整，全仓校验由在隔离副本集中执行。产物暂留本目录，平台验证分列。

### 聊天、草稿与呈现

- 桌面入口 app.js:installChatFeature → features/chat/index.js:installChatFeature → controller.js:chatForms.composer、handleComposerKeydown、handleSendMessage。读取 bootstrap、chatState、草稿与附件、重试标识、语音与权限。发送中由 sendSupplement → api.js:postSupplement → src/server.js → src/http/chatRoutes.js:handleChatRoutes → supplements.js:begin/add/take/used/endSupplements。invokeModelNode.js:joinSupplements 将队列送入模型，部分结果另走 completion 契约。409、断网、取消、迟到、重发须保留原回合身份，不能让另一个聊天的输入或请求改变。
- POST send/stream → requestContext → sendChatMessage.js:sendChatMessage → turnScheduler:scheduleChatTurn → turnLedger:beginChatRun → executeChatTurn → updateStateAtomically 用户消息 → runChatAgentExecutionGraph → 失败消息或结果与 completeChatRun 同一提交。重复请求直接返回已保存消息。HTTP 重新组装页面，刷新失败须保留提交回执。上游中断经 interruptChatRun 与 HTTP error/aborted。不得重做操作，不改账本指纹、预算、审批、模型、共享内核、持久化字段及原请求取消语义。
- SSE api.js:streamApi → controller.js:onEvent、turnPresentation.js:receiveTurnPresentation → viewThread.js:renderStreamingFast/patchLiveRunSteps、app.js:render。通知经 localSettings.js:notifyLocalCompletion → main.swift:notifyReplyComplete。后台不可见增量只更新当前任务内存，保留审批与终态展示。通过 index 装配视图回调打断 import 环。传输、消息持久化、业务状态独立判定，旧响应执行错误优先。错误恢复到原会话可见草稿或待恢复区，保留后续输入和附件。自动跟进限定原回合正常完成且当前视图仍可接收。
- 终点为状态事务、HTTP JSON/SSE 兼容响应、界面回调与合成模型。另核对既有 remote/Telegram/Discord 与 task 调用均跳过 bootstrap，移动端独立原生链路不消费该桌面补充接口。不运行真机、生产数据、付费 API 和部署，不改变共享协议。生成物与多端回归统一复核。

### 互斥、MCP 与团队

- src/services/chat/execution/invokeModelNode.js:invokeModel 读取当前角色、团队计划、可见工具清单 → src/agents/team.js:runAgentTeamScoped（并行调研，串行复核）或 src/agents/delegate.js:delegateTask → runConfiguredMember（父子能力上限、可申请权限、工具白名单、控制器、预算）→ src/agents/workspaceScheduling.js:withWorkspaceWriter（按真实路径管理进程内 writers、blocked、异步 leases）→ src/agents/subAgent.js:runSubAgent → src/tools/executor.js:runObservedTool → trackWorkspaceWork 关联实际调用。工具返回后等待底层工作排空，取消、超时、WORKSPACE_BLOCKED 交给成员 catch、交接单和事件，父级控制器不被子级改写。覆盖排队取消、已排队时后续阻塞、进入排空后取消、恢复与重入。只为可证明只读的实际允许工具释放并发，未知效果、MCP 实际调用和外部连接器仍按保守规则保护，审批和隔离仍逐次执行。
- desktop-ui/features/customize/controller.js → src/server.js 预设开关 / 重载 → src/mcp/init.js:initMcpServers（读取已保存配置）→ src/mcp/manager.js:bootstrapMcpServers / connectMcpServer / disconnectMcpServer → src/mcp/client.js:McpStdioClient + src/tools/mcpRegistry.js:registerMcpTool（进程内拥有者、注册表、运行状态）→ src/services/chat/execution/prepareNode.js 与 invokeModelNode.js 缓存本轮工具 → src/tools/executor.js:executeScopedTool 预留、检查审批、调用 run → src/services/task/operationLedger.js:reserveTaskOperation.finish 与 src/runtime/turnEffects.js:reserveTurnEffect.finish 记录 SQLite 和回合内结果。仅能证明未调用时标 executionStarted=false，已派发且结果未知继续拦截。覆盖配置不变、变化、禁用、相同并发、过期实例、失败恢复和实际台账。
- 停止在成员返回、零调用计数、工具结果信封和临时目录内的任务记录。只改桌面 Node，未改变共享协议、真机客户端、设置格式、安装版或真实数据。第三方服务和模型使用离线夹具，不验证网络时延或真实服务可用性。团队预算规则、全量门禁、主文档和提交由在隔离副本集中处理。

### 任务、核验与收尾

- 桌面 src/http/chatRoutes.js SSE → src/services/chat/sendChatMessage.js:sendChatMessage → turnLedger.js:beginChatRun（绑定 home/chat/role/workspace、可空 taskId）→ chatExecutionRunner.js:runChatAgentExecutionGraph（本轮信号、内存预算、turnEffects）→ execution/prepareNode.js（工具/模型和上下文）→ execution/invokeModelNode.js:createInvokeModelNode → src/runtime/sharedAgentCore.js:createCoreTurn → shared/agent/turn.js:advanceTurn → src/tools/executor.js:executeToolCalls/executeScopedTool（task/operationLedger.js:reserveTaskOperation、runtime/turnEffects.js:reserveTurnEffect，调用前同步登记，权限检查、启动、超时或取消后 finish）→ core.results。普通聊天无任务票据也应阻止未知写重放。已知未执行、读、可重复计算以及用户新轮应独立。iOS AgentLoop.swift 和 Android SharedChatAgent.kt 也消费共享 reducer，保留字段含义、版本及工具信封。
- invokeModel → chatExecutionRunner.js:createReply → shared/agent/runBudget.js:admitModel/settleModel（工作预留、父子池、交付）与 shared/agent/usageBudget.js（独立账户限额拒绝）→ 本轮耗尽进 src/runtime/limitDelivery.js:runLimitDelivery，账户拒绝禁止补发。显式团队 src/agents/team.js:runAgentTeamScoped → delegate.js:runConfiguredMember → subAgent.js:runSubAgent → runtime/memberReply.js:budgetedMemberReply → team.js:summarizeTeam → 收据与额度摘要。取消保持终止，额度不足保留 teamDigest。
- invokeModel → shared/agent/goal.js:startGoal/goalCandidate/goalReviewRequest/reviewGoal/goalReply → execution/finalizeNode.js → sendChatMessage 落盘。限制短路仅限有直接给定源文、无外部事实或执行要求的低风险翻译。保留事实、高风险、需工具、存在观察、补充或冲突任务的检查，容量足够的完整长输入/回复走全量检查，缺上下文和截断不放行。
- 停止于现有 SSE、预算返回、最终正文与 completion，不改历史状态、用户配置、审批策略、原生设备接口、同步协议和外部模型。用隔离夹具、计数器及合成收据验证。实体机、真实扣费与网络服务不在隔离验证范围。生成物和全量回归由在隔离副本集中执行。

### 连接预算与计费

- desktop-ui/llmConnections.js:handleLlmConnection → desktop-ui/usageBudget.js:editUsageBudget / usageBudgetPayload → src/http/domainRoutes.js:save → src/services/settings/llmConnections.js:saveLlmProfile → shared/agent/usageBudget.js:budgetPolicy → 原子配置。预算不变更用户模型、账号和价格。0 上限在后台强制停止，预留为 0 也不发。
- src/openai.js:createOpenAICompatibleReplyInternal → src/runtime/usageLedger.js:beginUsage → shared/agent/usageBudget.js:usageBudget(reserve) → 请求前持久化 → src/providers/anthropic.js:requestAnthropicReply → onModelMetadata → 终态或异常 → usageLedger.js:settle → 失败保留未知量与可见下界，失联不能按首帧结算。已终止成功或厂商明确给出终值的路径保留，旧账可读。BUDGET_* 继续抛给执行图停止，不代替审批或重试。
- 图片、转写、TTS 复用 beginUsage 与 settle。Node 从请求上下文绑定 MELO_HOME 下的 usage-ledger.json 与 config.json。避免准入调用完整报表，按当期有效限额判定，保留连接/任务/币种/时区隔离。未设限仍记账。共享逻辑新增只由本地宿主构建的 priorLimits，Kotlin 分段汇总使用。
- src/http/domainRoutes.js → budgetSummary → desktop-ui/usageBudget.js:renderUsageReconcile，ios/Melo/UsageBudget.swift:summary → UsageBudgetEditor.swift 和 Android network/UsageBudget.kt:summary → UsageBudgetSettings.kt 共用共享规则 corrections 投影。按造成阻断的指标核对，不能只凭价格或最近100条。手动更正保留原值且仍需确认，活跃请求不得修改。
- 测试覆盖本地合成供应商送出计数、完整终止/无 stop/取消、零预算、分页、时区和跨端共享协议。止于实际请求派发边界和本机账本，不访问用户数据、真实 API、设备或正式安装。Android 存储桥的核对方式见下节。

### Android 持久化与桥接

- network/ModelClient.kt:reply 与 device/DeviceAgentClient.kt:next 在发送前走 network/UsageBudget.kt:begin，完成与异常走 settle。UsageBudgetSettings.kt 的汇总与核对入口分别到 summary / reconcile。目标在同一 Mutex 下读取 usage-ledger.json，network/UsageLedger.kt 以分段的同连接明细进入 core/SharedCoreRuntime.kt:evaluateJSON，使用 shared/agent/usageBudget.js:budgetSummary / usageBudget 的同一策略、时钟、任务与时区，合并先前限额后由共享内核作准入判定。结算核对只传原记录。所有明细和未结预留仍存本机同一 AtomicFile，拒绝及错误不得覆盖旧账或发出模型调用。保留 2,000,000 传输约束。共享内核的增量参数与 Android 设置界面由 billing 同步处理。
- 停在共享纯策略、原子文件与传输授权边界，核对超限合成历史、预算拒绝、未结、核对、幂等、多连接。不会访问用户真实凭证、模型或账本，不放宽预算。
- chat/ChatEngine.kt:send 入队后每秒由 repository.change 写进度，chat/SharedChatAgent.kt:ReplySession.finish → ChatJournal.finish / publish → onScene 写回执，成功另存消息和同步元数据，异常分支当前优先沿用场景完成状态。拟在终态回调暂存最终场景，data/Repository.kt:change 原子交付场景、状态、正文、SyncProtocol.put 与 messageMetadata。失败或主动取消不持久化未交付的成功状态。处理完成后异常禁止覆盖已交付结果，进程退出由 data/ExecutionMetadata.kt:interrupted 恢复，跳过未变化草稿和进度更新。
- 覆盖保存前取消、重复提交、旧记录恢复、错误和可见重试、正常交付、未变进度。停止于 Room 的单条 upsert、SyncProtocol 和 UI 现有读取方，不改 v1 协议、审批、模型路由、原始消息结构及其他平台，真机外部副作用不执行。Android 测试入口在 app/src/test 与 app/src/androidTest。
