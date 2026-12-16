# Melo Agent 决策与执行审计

2026-12-12，在本地分支 codex/agent-logic-20261212 续接 f8637c86。对照基线见 [上一轮记录](stability-20261212.md)。只处理共享逻辑、桌面及 iPhone，不改 Android 工程、账户、实际用量、用户会话、安装包或线上服务。

## 审计结论

主要问题发生在同一件事由几处代码分别判断时。比如主模型看不到搜索工具，但成员还拿着最初的联网策略。又比如日历步骤确实成功了，核验却把成功的前置步骤当作整件事的终点。修复按每个判断的职责归并，原有权限和资源上限继续生效。

最重要的离线复现是“我下周演唱会的时候天气怎么样”。测试经过实际的桌面执行图，在临时聊天中让模拟模型先只回答日历时间，再让检查结果明确列出天气缺失且不给下一步。原逻辑在这里停止。修复后调用顺序为日历记录、预报记录，经过两次检查后交付包含天气的答案。测试中的日期、地点和温度都是固定样本。它证明系统能处理明确报告的缺口，不能证明真实模型一定会发现所有缺口。

### 按风险排列的发现

| 级别 | 症状与原因 | 修复位置、行为与证据 |
|---|---|---|
| P1 | 追加禁网后，旧工具描述、延迟加载目录、成员调用与执行上下文不一致 | src/services/chat/execution/invokeModelNode.js 的 joinSupplements 同步收紧原生能力、提示、授权列表和后续请求快照。deferredTools.js 的 restrict 拒绝受限项，未受限的本地工具仍可用。验证用例见 agentLoopFixes.graph 和 deferredTools.graph |
| P1 | “不要忘记搜索”被当成禁止搜索。引语、过去的要求与当前命令混在一起，历史链接可能串用 | shared/agent/retrieval/instructionText.js 的 maskedInstruction、currentInstruction、withUrlOperands 供 requestPolicy、publicLookupRequest 和 planRequest 复用。区分禁网、禁搜、只读指定链接、禁止应用内搜索。直接冲突保留明确限制，能力仍来自用户授权 |
| P1 | 演唱会时间查完就停。普通交付与限额交付对同一份证据给出不同状态 | shared/agent/goal.js 的 goalCandidate、reviewGoal 和 limitDelivery.js 的 reviewDelivery 使用一致的取证条件。缺口可执行且还有权限、轮次和预算时继续。真实缺权限、不可用仍报告。收尾不会再执行工具。evidence.js 的 supportsRequirement 拒绝把未执行或只读回执当作成功写入 |
| P1 | 普通错误码遮蔽中断、同批晚回执丢失、未执行成功回执误作证据 | shared/agent/toolEffects.js 的 interruptionCode 供桌面记录及共享循环复用。advanceTurn 截止即收回执行许可，保留已派发操作的配对与结果。恢复请求不重放成功或不确定写入。覆盖测试见 coreFixes、turnEffects 与 Swift AgentLoopTests |
| P1 | 成员自述完成掩盖失败或缺项，旧失败又可能覆盖已纠正的结果 | internalRouting.js 的 startInternalJob 和 internalHandoff、internalMembers.js 的 runInternalMembers 保留证据及实际终态。相同批次不能恢复尚未交接的任务。team.js 按各成员最新轮判断。handoff.js 的 createMemberHandoff 在消费点校验，原始评审解析保持兼容。合法只读纠错可继续，审批拒绝和越权本身不算成功 |
| P1 | 给小任务预留过多，第一次执行之前就被判断耗尽 | shared/agent/runBudget.js 的 narrowBudget、reserveDelivery 和 modelOutputLimit 按剩余额度分配，保留父级、在途占用与连接上限。项目与全局轮数有一方没设置时不再把另一方明确设置的 64 压到 40。见 runBudget、deliveryBudget、capabilities 与 Swift 子任务用例 |
| P1 | 问修图原因、教程或翻译引用时可能误进有成本的执行路径 | shared/agent/imageLanguage.js 的 imageDiscussion、affirmativeImageText 在桌面推断、旧编辑入口和 iPhone 复用。只对肯定指令做执行判断，原文约束保留。“分别调亮”“不要改脸，只换背景”和问后明确纠正继续执行。测试只记录模拟调用 |
| P1 | iPhone 续跑时旧的禁用规则可能丢失，工具状态与调用界面不同步 | ios/Melo/AgentLoop.swift 的运行、恢复与传输选择共用本轮约束。ChatGPTAccount、Network 同步搜索和图像能力，退回旧记录也不自动恢复已撤销工具。4000 token 子任务使用共享输出上限，未把 8192 当作最小要求 |
| P2 | 外部连接器名出现在 git、搜索参数或说明里就拦截本地命令，历史工作流被当成当前指令 | chatActionPlanning.js 的 planChatGraphAction 按实际操作和参数识别。skillMatcher.js 的 selectTurnSkills 区分执行型目录与自动注入的提示。保留指定常驻和旧版默认技能。两类分别沿用最多 16 个位置，实际执行仍要检查权限 |
| P2 | 成员提示里有不可达、已退役或虚构的对象，交接转义后超长 | src/agents/delegationTargets.js 的 delegationTargetIds 和 scopeDelegationTools 按当前角色、层级、祖先和有效目标生成枚举，原注册表不变。交接按序列化后的长度截取。保留模型判断是否分工，能力目录不等于额外授权 |
| P2 | 多个重复回执耗尽无进展轮数，结果随返回顺序改变 | turn.js 的 advanceTurn 每批结算一次。新观察抵消同批重复项，连续纯重复轮仍会停止。设备原子滑动保留连续操作，phone_use 保留任务级重复错误码 |
| P2 | 可选历史挤出用户补充，重复系统段被截断，分页出现负偏移 | contextBudget.js 的 fitRequestContext 优先保留必需段、当前补充和纠正。context.js、tokenEstimate.js 校验短页与后续偏移。goalReviewRequest 在既有总上限内为最新观测保留空间 |
| P2 | 旧核验标签影响新答案，翻译回显误过，清单约束不能补全 | goalCandidate 重置上一候选的结果，证据与新要求参与复核。复述原文不能享用纯翻译快速路径。taskEvaluation.js 的 updateTaskEvaluation 保留原数量与条件，允许补强和重新评定 |

### 数值复现

同一组离线输入，数值反映可分配额度及边界行为，不是线上吞吐、账单或延迟预测。

| 样本 | 修改前 | 修改后 |
|---|---:|---:|
| 60 秒、总额度 10,000 token 的子任务可用工作时间 | 0 秒 | 30 秒 |
| 同一子任务输入 100 token 后可分配输出 | 0 | 3,024 |
| 180 秒、32,000 token 对照样本可用工作时间 | 120 秒 | 120 秒 |
| 同一对照样本可分配输出 | 19,659 | 19,659 |
| 剩余额度不足 8192 的收尾样本 | 直接拒绝 | 6,232 token |
| 短历史页下一偏移 | −51 | 36 |
| 有相同可选文本的必需段保留长度 | 360 | 600 |

### 覆盖与未覆盖

使用 Acorn 解析共享 Agent、桌面 agents、runtime、domain/agent、retrieval、services/chat、tools 七个目录下 207 个生产 JS 模块。共记录 609 处正则字面量、RegExp 或 contractRegExp 调用。这个数包括路径解析、输出格式和协议校验，不能当成缺陷数。按入口、授权、派单、执行、核验、恢复和收尾追踪影响决策的路径，用中英文、引用、否定、混合任务和历史上下文检查。没有按匹配数量批删正则，也没有为每个表达式穷举输入。语音另核对整句停止词，不将“停止搜索并总结”当成结束语音会话。

仓库 H1–H20 扫描覆盖 910 个正式文件，和 2026-10-27 规则基线比没有新增命中。原清单仍有 H5 69、H6 2、H14 4、H17 1、H20 3 等历史命中。这些条目需要结合各规则解释，不能据此声称整个库已经没有历史问题。依赖检查 469 个模块、静态环 0，合并模块图 696 个模块、2322 条边。

## 验证结果与交接

实现提交 b99913cf，基线 f8637c86。没有修改 Android 工程。共享核心会由各宿主消费，未对 Android 做原生回归。未向实际日历、天气、图片、模型或付款服务发请求验证成品效果，未合并或发布。

| 层级 | 结果 | 解释 |
|---|---|---|
| Agent 定向 | 58 个文件，1,001 通过，0 失败、取消、跳过 | 全部共享 Agent 测试、变更的业务测试、桌面执行图、跨端契约。三个依赖系统接口的测试夹具另计入集成 |
| 快速档 | JS 回归 4,335 通过、164 失败 | 选中 521 个文件，其中 4 个由生成器预检执行。其余 517 个交给 JS 运行器 |
| 集成档 | JS 回归 5,321 通过、178 失败，0 取消、0 跳过 | 649 个文件全部选中。645 个文件共 5,499 项，另 4 个预检文件的 6 项通过。定向和快速档与本行重叠，不相加 |
| 语法和构建边界 | 1,406 个文件语法、文档链接、生成器、依赖、共享核心、场景渲染资源检查通过 | 48 模块的共享 JS 包在两个目标字节一致。打包器现在也会先解析生成内容 |
| iPhone | AgentLoop、ImageWorkflow、Execution、Network、WebSearch 五组隔离通过，变更的 8 个 Swift 文件原样语法通过 | 当前环境拒绝原生 Swift 宏插件的沙箱初始化。只在临时测试副本显式展开 TaskLocal 后重编译，以真实 JavaScriptCore 加载最终共享包。生产源码中宏不变 |
| 未验收 | 原生 Swift 完整构建、CodexOAuthTests 的密钥段、真实服务和真机状态切换 | 原始宏编译出现 sandbox_apply 拒绝。独立系统密钥生成返回 OSStatus -50，OAuth 套件在第 105 行终止。未更改身份验证流程 |

### 178 项集成失败如何理解

按测试结果的首个可核验信号分类。156 项明确为本机监听被拒，7 项未取得端口，5 项本地服务启动失败，6 项浏览器启动失败，1 项浏览器缓存写入受限，另有 AppKit、系统进程枚举及子用例失败导致的父用例失败各 1 项。与上轮逐文件比较，只有 PDF 渲染测试的失败加取消总数增加。它之前停在 CLI 预检，这次使用本机已有的相同版本 Playwright CLI 0.1.25，3 个原本跑不到的实际渲染用例均在启动监听时失败。其余项目的错误信号不能证明在普通机器上一定能通过。没有把这些失败标成通过，也没有关闭原有检查。

在本机用临时目录和模拟模型执行，两个选组均显式选择仓库支持的跨平台 JS 阶段。命令中的 linux 表示选组，实际机器是 macOS。原生阶段另行标明。未更改项目依赖清单或验收阈值。本轮还让三个测试夹具正确报告启动错误和清场，转写进程的实际中止验证已通过。完整集成未通过，不建议以此版本直接替换日常安装。

## 调用链与修改边界

桌面从 src/services/chat/execution/prepareNode.js 取得本轮授权、工具与系统段。shared/agent/retrieval/requestPolicy.js 的 getRequestNetworkPolicy 和 shared/agent/search.js 决定约束和建议。src/services/chat/execution/invokeModelNode.js 的 createInvokeModelNode 维护会话、check 和补充消息，调用 createCoreTurn、startInternalJob、runInternalMembers 和 executeToolCalls。成员和执行器还经 src/runtime/requestScope.js 读请求快照。补充只能缩小本轮能力，不能用模型建议、历史引用或工具结果扩权。工具目录、模型提示、实际分发和核验需同步，拒绝的调用也要配对。搜索计划的 suggestedRequiredTools 是建议，不能把它误报成当前生产硬门禁。

src/runtime/sharedAgentCore.js 将事件送到 shared/agent/turn.js 的 advanceTurn，经 tracedAdvance 留下回放。核心只消费宿主给出的授权、时间、调用与回执。验证顺序为先配对，再处理成功、失败与不确定写入，整批结束再判无进展。时限到达停止发起新操作，已派发结果仍需登记。保留既有拒绝、确认、取消、预算及写入去重边界。状态只增加内部批次信息，不更改协议版本、持久化格式或宿主接口。iPhone 通过 AgentLoop 和同源 JS 包调用。失败走原有拒绝、核验、限额交付或取消路径。

先用离线反例固定输入与预期，再跑受影响测试、模块依赖、共享包、原生可用项和集成选组。实机、提供商和真实副作用不在离线验证范围。未获授权不向远端发布。遇到系统资源或工具链受限，区分未验证和业务回归，保留失败信息。

## 第二轮交叉复核范围

- 桌面图像从 invokeModelNode → imageTask.inferImageTask → imageEditFastPath.tryImageEditFastPath。二者曾分别读取被遮盖的指令和原始消息，旧路径可将引用、拒绝、教程或追问当作实际编辑。将两处自动判定统一到当前指令的肯定部分，实际传给编辑器的用户约束仍用原文。只用模拟 editFn 验证调用次数，不产生图像、不使用账户。
- shared/agent/turn.js 的调用区分已声明的写入、原子设备动作、可重试读取与未声明的串行浏览。按轮去重成功写入，不能把连续同向滑屏当作同一笔写入。正整数轮数按协议最大值截断，超时仍沿用既有校验。
- scripts/build-agent-core.mjs 在发布生成文件前增加语法检查。第一次生成曾误接受无法运行的重导出，现源码已改用兼容接口。新增检查不执行生成代码。

桌面与 iPhone 单独使用 shared/agent/index.js 新增的 imageDiscussion 和 affirmativeImageText 只读操作，传入 text 分别返回布尔值与肯定语句。该操作从 imageLanguage.js 读取屏蔽引文的当前输入，供 imageTask、传统编辑路径、iPhone 的 ImageTaskPlan 和原生工具开关复用。旧操作字段和调用不变。仅抑制自动执行，明确的局部编辑要求仍独立判断。

上轮测试夹具的复查只跟到模拟窗口与转写进程、临时目录、环回端口和退出清场。desktopOwner.test 的 startOwned 将清场注册提前。placeholderCache.test 的 before 及 audioExtractor.signal.test 的监听要能把 listen 错误交给测试框架。后者基于原子改名的 PID 文件确认进程已存活，保留原来的取消延迟和实际退出断言。正式集成测试仍访问真实监听接口，未改生产网络路径。

回归发现判断中断有两份实现。src/runtime/turnEffects.js 的 reserveTurnEffect.finish 与 src/runtime/sharedAgentCore.js 的 results → shared/agent/turn.js 的 result 统一读取中断事实。普通错误码不能遮住已经发生的超时或中止，未开始、拒绝和只读例外保留。phone_use 沿用更具体的任务重复错误。只禁止 App 内搜索时公共检索的证据义务仍保留。

反例补充。桌面 fileWriteTool.run 是有确认的整文件创建或覆盖。同任务、同执行者在同一路径先后成功写入 A、B 后，用户要恢复 A，基线和第一版都当成重复。仅对整文件替换记录最近成功值，在直接回合允许恢复早先版本。待决、结果未知、不同成员、纠错流程和其他副作用仍按原路径拦截，文件工具原有授权、确认、备份及路径检查不变。

## 可重复验证

在包含本轮代码的产品副本根目录运行下列命令。选择快速档需要同一副本中的基线 f8637c86。外部资源、依赖和测试环境按仓库原有约定准备。最后两条为独立检查，快速档失败仍需单独记录集成档结果。

~~~sh
npm run check:agent-core
node scripts/check-dependencies.js
python3 ios/scripts/test.py --check-renderer
node scripts/run-focused-tests.js shared/agent/coreFixes.test.js shared/agent/tools.test.js src/runtime/turnEffects.test.js src/services/chat/agentLoopFixes.graph.test.js src/services/chat/deferredTools.graph.test.js
git diff --name-only f8637c86 HEAD > /tmp/melo-agent-files.txt
npm run test:plan -- --platform linux --files $(cat /tmp/melo-agent-files.txt)
npm test -- --platform linux --files $(cat /tmp/melo-agent-files.txt)
npm test -- --platform linux --base f8637c86
~~~

本地证据在工作副本的 `.tmp/agent-logic-20261212/`，包括 focus-list.txt、focus.log、quick.log、base.log、base-final-causes.json、regex-audit.json、billing-before.jsonl、billing-final.jsonl、loop-before.txt、loop-probe-final.txt、mobile-original.log、mobile-sec-key.log、swift-batch.log 及 scan/diff.json。交付包中 evidence 目录附可移植摘要、按用例分类、测试清单和可重复探针，去掉本机路径和完整运行日志。

## 仍需验证的边界

- 真模型可能将真实但无关的资料判为已完全满足任务。结构化检查可以拦截明确缺口和无效证据，不能保证每次语义判断都正确。
- 同一轮内的补充按权限收紧处理。新输入不能通过讨论、引用或后续无关消息重新开放已撤销能力。已发到服务商的请求无法追溯收回，写操作的防重也不承诺跨进程、跨外部系统只执行一次。
- 有真实端口、浏览器和系统密钥服务可用的环境仍需跑完整回归，再验证手机后台中断、权限撤销及恢复。核对结果前保持独立分支。
