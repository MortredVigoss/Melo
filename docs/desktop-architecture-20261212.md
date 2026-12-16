# Melo 桌面架构改造与发布记录

2026-12-12。用户明确委托选方案并实施，结束后按原流程执行一次 git pp 及 Mac 本机发布验证，不部署手机。GitHub master 核对为 4ce01ce6。桌面候选从此基线提取 0de74983，包含前两轮的桌面修改、Mac 打包依赖的共享内核、场景资源和语言目录。前两轮完整工作保留在 158bda69。本次发布范围排除 Android 工程与 iPhone 原生源文件、测试。产品原工作目录已有其他线程的交接和 UI 文档，均保留在原处。

## 方案与选择

按可验证性、对现有行为的影响、长期维护工作量和发布风险各评 5 分。评分是设计取舍，不代表发布门禁评级。

| 方案 | 可验证性 | 兼容性 | 维护 | 发布风险可控性 | 合计 |
|---|---:|---:|---:|---:|---:|
| 仅在现有入口逐项补条件 | 4 | 4 | 1 | 3 | 12 |
| 按请求、会话、账本、检索、界面分开管理生命周期 | 5 | 5 | 4 | 4 | 18 |
| 整体改成多进程服务、迁移存储和界面框架 | 2 | 1 | 3 | 1 | 7 |

采用第二项。当前模块图的主要风险在于同一状态由多处维护。先把每次请求的工具权限和模型输入统一管理，然后根据实测处理并发读写、预算重复计算、搜索任务取消和界面事件。保留现有 HTTP、SSE、数据库、审批、可执行工具协议和界面交互。每项用相同输入对照，若无实际问题，不为拆文件扩大改动。

## 调用链与停止条件

桌面 src/services/chat/sendChatMessage.js 的 sendChatMessage 将已绑定请求交给 chatExecutionRunner.js 的 runChatAgentExecutionGraph。execution/prepareNode.js 汇总原始权限及工具，执行节点 invokeModelNode.js 的 createInvokeModelNode 负责模型往返、接收补充、发起工具调用、成员交接和核验。第一步将工具目录、可见列表、工具协议、补充收紧及提示生命周期原样移入 execution/turnToolPolicy.js，保持调用 ID 作用域并用源段逐字节核对。第二步以每一轮的能力快照给出可用工具与提示，所有消费者只读。新补充仅影响后续派发。输出与执行记录仍由原图节点组装。权限校验、通道审批、预算、故障配对、拒绝记录、超时与取消继续由原执行器和共享循环负责。

桌面状态边界止于各 home 的提交和临时会话副本。账本边界止于原子文件更新及可用量读取。检索边界止于假后端和可控取消信号。界面边界止于事件、渲染提交及销毁操作。变更前各路径补充具体函数、共享状态、错误传播及计数测试，证据在 .tmp/desktop-architecture-20261212。禁止对真实账户、用户数据、安装路径做临时试写。发布流程依原门禁，不手工改判。

## 实施结果

| 模块 | 改动与边界 | 改前与改后对照 |
|---|---|---|
| Agent 工具策略 | 527ec6ba 将原模型节点中的 9 段代码逐字节移到 turnToolPolicy.js，保留每次会话的工具调用 ID。然后让 createTurnToolPolicy 独立持有可用工具、权限、提示和延迟加载。重试不修改准备节点的输入，关闭分工后保留进度修订能力。执行、报错与交付核验读取同一轮权限 | 原样迁移后图测试 130/130。新增 4 个回归先失败再通过，其中关闭分工后连续读取 100 次，提示数组由创建 100 份降到复用 1 份 |
| 会话状态 | stateStore.js 的 readCommitted 同步收集同一个数据目录内的读者，开始磁盘检查后停止收集。加载时复核状态清单和聊天缓存版本，冲突最多重试 3 次后返回 409。每位读者仍有独立副本 | 32 个并发读者，冷读时文件状态查询 34 → 2，热读 32 → 1。并发替换清单和加载期间失效都有测试。18 个文件 81 项通过 |
| 预算与账本 | usageLedger.js 的 encodeTransition 复用首条待结算记录之前的 JSON。外部变动和核对后重新编码，写入失败时不提前更新缓存。预留和结算各自持久化，保留未知用量阻断 | 12,000 条模拟历史记录，预热后测 12 次预留加结算。累计编码行数 288,180 → 24，单组中位数 11.65 → 3.62 毫秒。3,000 行为 3.17 → 1.22 毫秒。空账本为 0.34 → 0.37 毫秒。定向 57 项通过 |
| 搜索缓存 | webSearchTool.js 中按数据目录和查询分别管理后台刷新。清空、前台更新时撤销旧任务，旧结果无法写回。读取、统计、删除、取消按同一组普通和时效阈值处理 | 先复现跨目录互相抑制、旧结果重新写入、前台更新被覆盖。搜索组 15 文件 246 项通过。再以两条 30 分钟缓存记录分别测试默认和对调的 15 分钟、2 小时阈值，均只淘汰过期的一条，5 个文件 33 项通过 |
| Mac 界面 | desktop-ui/searchSession.js 记录请求、事件流和绘制的归属，app.js 只接收当前请求的结果。等待计时器在前台发送时运行，agents/controller.js 的轮询在频繁渲染时也不会被无限推迟 | 同批 50 组命中及结束事件触发的 bgRender 从 51 次降至 1 次。旧错误关闭新流从 1 次降至 0 次。每秒重绘时首个 4 秒周期触发轮询从 0 次变为 1 次，无重叠。15 文件 138 项通过 |

这些计数来自隔离数据、可控时间、模拟后端与事件流。各组有重叠，不相加。界面次数不等于真实帧率。账本仍需读写完整文件，靠前的长期待结算记录会缩短可复用段。缓存撤销在同一进程内生效，外部服务不接受取消时仍可能消耗网络时间。模型对缺项的识别仍需真实交互评估。未迁移用户数据，未变更数据格式、HTTP 和 SSE 接口。

## 交付和回退

- 这批候选合并上一轮的桌面稳定性及 Agent 修复。前两份历史报告也包含各自独立分支上的手机结论，本次候选以 Git 差异为准。Mac 壳依赖 ios/Melo 下的共享生成资源，无 Android 工程或手机原生代码变更。
- 先将候选与产品仓库的未提交改动做适用性核对。正式覆盖前检查已有应用的 MeloProjectDirectory 和 MeloDataHome。当前应用使用原产品项目下的数据目录，不能直接将临时副本路径写入现有安装。保留原目录、桌面链接和数据，部署时从原产品仓库按项目流程构建。
- 发布要求每一步前置验证均为绿色。若审核、推送或任何验证失败，保留现有安装，不重试推送、不手改结果。回退代码时以 4ce01ce6 为对照，按批次逆序撤销本次改动并复跑验证，不回退用户聊天与账单文件。

## 风险、调用关系和覆盖

- P1。execution/invokeModelNode.js 的 createInvokeModelNode 调用 execution/turnToolPolicy.js 的 createTurnToolPolicy。准备、路由、声明、实际执行列表及最终核验曾持有不同的限制。除上述 4 个场景外，复核再发现首轮清除合法提示的回归并修复。用产品规划器覆盖“不要搜索，直接读取指定链接”和“免登录查看公开帖子”，追加格式要求后仍保留合法指引，后续禁网则撤销读取。六例均先失败后通过。
- P1。desktop/bootstrap.js 与 chat/sendChatMessage.js 从 stateStore.js 的 readCommitted 取得状态。未复核版本可能发布已经失效的记录。tools/builtins/webSearchTool.js 的后台刷新在清空、换目录及用户手动刷新后可能覆盖最新结果。核对了清单替换、迟到事件、请求失败及普通和时效缓存的不同阈值。
- P2。openai.js 调用 usageLedger.js 的 beginUsage 和结算接口曾重复序列化所有旧记录。desktop-ui/app.js 的 loadBootstrap 和 syncSearchFileStream 中处理旧响应与绘制重复，features/agents/controller.js 的 syncAgentRuntimeRefresh 被高频重绘推迟。模拟了交错完成、写入故障、搜索词往返和离开页面后的回调。
- 结构检查覆盖 698 个静态模块与 2,329 条导入边。独立依赖检查的 470 个模块无环。仍有 10 个业务模块直接依赖桌面整页组装、45 个模块依赖全状态服务。保留已有调用方和对外协议，未全量重写这些接口。扫描 912 个正式文件，相对 2026-10-27 基线，20 类规则均无新命中。命中数和测试结果不能解释为不存在其他缺陷。
- 验证目录为候选仓库 .tmp/desktop-architecture-20261212，按文件留存 port-receipt.txt、policy-red.log、guidance-red.log、guidance-green.log、focus.log、state.md、billing.md、search.md、ui.md、boundaries.txt、scan、quick.log、base.log 和 all.log。前两轮分别见 [稳定性审计](stability-20261212.md) 和 [Agent 审计](agent-logic-20261212.md)。

## 复测

下列命令从产品仓库根目录运行。日常回归选用平台参数仅检查跨平台 JS 部分。Mac 正式发布必须另跑完整默认流程。各阶段用临时数据，浏览器及系统测试要有本机端口、图形会话和原生编译权限。

```sh
node scripts/run-focused-tests.js src/services/chat/execution/turnToolPolicy.test.js src/services/chat/agentLoopFixes.graph.test.js src/services/chat/deferredTools.graph.test.js src/state/residentState.test.js src/runtime/usageLedger.test.js src/tools/builtins/webSearchTool.crossHome.test.js desktop-ui/searchSession.test.js desktop-ui/features/agents/controller.test.js
npm run check:agent-core
node scripts/check-dependencies.js
npm run boundaries
node scripts/audit-inventory.mjs --out .tmp/desktop-architecture-20261212/scan --baseline docs/audit/inventory-2026-10-27.json --check
npm test -- --platform linux --base 4ce01ce6
npm test -- --platform linux --all
```

## 提交前结果

实现为 7377dc23。定向 113 文件 1,528 项全部通过。快速、基于 4ce01ce6 集成及显式全量校准分别选择全部 651 份测试文件，4 份生成器预检 6 项通过，余下 647 份 JS 回归各 5,346 通过、178 失败，零取消和跳过。逐条与上一轮 Agent 的集成记录比较，失败用例无新增或消失。按首要错误归类，156 项明确为 listen EPERM，7 项端口不可用，6 项浏览器启动，5 项服务启动，AppKit、父用例、浏览器缓存、进程列表各 1 项。日常回归在 JS 阶段停止，后续设置浏览器验收未执行。不能以失败列表相同代替实际通过。

语法检查 1,410 个文件、生成器和依赖预检、文档链接、共享场景渲染资源与桌宠资源校验通过。Mac 预构建在 sandbox_apply 报 Operation not permitted，SwiftUI 宏无法加载。本记录为正式 Git PP 及安装之前的代码状态，不能作为推送或安装完成的依据。

## 发布回执

2026-12-12 23:31 至 23:33，墨尔本时间。候选 95cfa30f，产品实现 7377dc23，以下均按真实退出状态记录。

1. 原仓库有未提交的跨线程文档，当前会话无权写入产品目录与本机安装目录。在独立 Git 工作副本核对 origin/master、提交范围与补丁。原目录 git apply --check 通过，隔离索引重建的 Git 树与候选相同，原有改动保留。
2. 在 4ce01ce6..95cfa30f 上执行一次 git pp，Codex CLI 0.177.1 报 failed to initialize in-process app-server client 和 Operation not permitted，预评估未产生评级，脚本在推送前退出 1。未重试或另行推送。GitHub master 回读与 4ce01ce6 相同。
3. 随后运行 npm run release:verify，退出 1。自动发现的 651 个文件共 5,530 项，5,352 通过、178 失败，零跳过、零取消。与集成档的失败逐项相同。无新失败不等于发布通过。
4. 正式流程的语法与桌宠资源检查通过。开发容器、桌面流程、设置及本机服务受端口权限限制。桌面包编译时系统拒绝 sandbox_apply，SwiftUI.State 宏无法加载，后续壳生命周期缺少可执行文件。统一流程附带的离线原生检查也未过，ChatGPTTests.swift 第 22 行创建临时密钥返回空，Android 检查找不到 Java。未连接、修改或部署手机。
5. 14 个前置检查 2 绿、12 红，releaseOnly 拒绝进入安装。现有 Mac 应用的 Info.plist、主可执行文件、共享内核 SHA-256 和桌面链接均与操作前一致。原始回执在 .tmp/desktop-architecture-20261212 的 git-pp.log、release.log、desktop-before.txt 及 desktop-after.txt。未读取真实会话作回归样本。

继续发布需恢复原项目写权限、Codex 审核进程、本机端口、图形会话及原生工具链，核对最新主线与其他线程改动。在受支持的环境重新取得完整验证后，依项目要求另行授权新的 Git PP。必须保留原用户目录并验证安装后的实际启动。此份文档仅补充回执，没有修改产品代码或改变本次门禁结论。
