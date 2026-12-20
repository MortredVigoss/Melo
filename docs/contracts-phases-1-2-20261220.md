# Melo 可执行契约，阶段一和二

2026-12-20 · 起点 `704d01f3`，分支 `codex/melo-contracts-1220`。仅本地开发与合成评测。保持 Node、Swift、Kotlin 和共享 JS 现有边界。按已选方案加入自动生成、独立判定、缩减与重放，覆盖授权、计划、审批、预算和重复派发。设备崩溃恢复全覆盖、文件系统整体重构、RSI 晋级为后续工作。

## 修改前的链路与反例

| 风险 | 现状和执行链 | 约束、独立变化和正常对照 |
|---|---|---|
| F01/F05/F06/F11 | addSupplement → turnAccess → invokeModelNode → imageTask → 提供商 → 完成回执。主线逐张改合并后仍派发下一项 | 分组或选区实质变化后停止旧计划，保留成功项。同义补充继续，区分撤权。变换补充时点与对象顺序，核对服务收到的字节与重放次数 |
| F13 | executeApproval → invokeExternalConnectorTool → POST → 状态持久化 → 审批面板。主线断连和损坏回执记录为已关闭 | 结果未知不得冒充拒绝或重复派发，回执成功与本地写入分开。改变断点，核对保存、恢复及再次执行。正常回执可回放 |
| 运行预算 | admitModel → 父子预留 → settleModel → JSON 桥与原生调用方。主线函数允许重复结算，usageBudget 有去重 | 同额并行请求不能混淆，乱序和重复回执不得冒减兄弟预留，正常完成次数准确。检查未知、冲突及旧快照 |
| 重复执行 | executor → turnEffects / operationLedger → tool.run → 回执。主线同一任务调用标识变参可能成为另一笔动作，终态可受晚到 finish 影响 | 同一身份内容冲突零派发，未知结果不得因重复回执而释放。对照不同身份的合法操作、明确未启动、已完成重放 |
| 验证机制 | 权限九位全组合与回合四事件已有有限探针 | 独立模型给出允许与禁止的双向预期。全部禁用亦要失败。保存种子、缩减后轨迹并可重放。相同用例固定比较两个检出，不能把枚举数量算成真实任务收益 |

先对照源代码和打包 JS，再核对桌面实际末端调用和模拟请求，手机验证按选组报告。此处不对真实扣费或真实服务效果作推断。

## 已实现的验证入口

[命令行](../scripts/verify-contracts.js)在隔离的子进程中启动。只保留测试必需的环境，创建临时 HOME、MELO_HOME 并在退出时清理。它按当前目录选择被测的 Melo 检出，可以把同一套判定程序用于旧版本。只对可信的本地检出使用。普通聊天不会启动生成测试或增加模型请求。

- [生成器](../scripts/contracts/fixtures.js)用确定的种子生成并发次序，枚举两笔预留的全部合法顺序。三笔组加入同额预留、不同实际用量和重复回调。
- [独立判定](../scripts/contracts/properties.js)用集合计算在途数、已用量和调用次数。权限取两组限制的并集，再按预先声明的规则补齐网络限制。回合首次终态由第一个事件确定。
- [失败缩减](../scripts/contracts/harness.js)按连续片段删减轨迹，保留前置条件和原来的错误类型。输出初始和缩减后事件。缩减适用于生成的预算序列，其他固定案例按 ID 重放。非预期崩溃直接失败。
- [宿主验证](../scripts/contracts/observations.js)在真实聊天与审批入口拦截最终 fetch，检查请求体、保存结果和重放次数。操作测试直接观察账本的准入结果。底层执行次数另在 [executor 测试](../src/tools/executor.turnBinding.test.js)核对。
- [回归入口](../scripts/contracts/verification.test.js)验证种子、收缩、单案例重放和整套检查。故意全禁的错误实现虽然没有放宽权限，但与 227,152 对独立预期冲突。门禁通过现有测试发现机制纳入日常选组，未修改选组策略。

在候选工作树内运行以下命令。带 --json 时用 npm 的 --silent 去除脚本标题。失败会返回非零退出状态。

```sh
npm run verify:contracts
npm run verify:contracts -- --seed 48150211 --core
npm run verify:contracts -- --replay budget.A+B+A-B-A- --seed 20261220
npm run --silent verify:contracts -- --json
```

在主线目录调用候选的脚本可复验基线。两边均需要匹配的依赖和原生模块。未在原仓库切换分支。

```sh
cd '/Users/mortred/Desktop/melo/Melo Desktop Project'
node '/Users/mortred/Documents/New project/.worktrees/melo-contracts-1220/scripts/verify-contracts.js' --seed 20261220 --json
```

## 第二阶段的行为和兼容性

1. [图片计划](../shared/agent/imagePlan.js)与[输入选择](../shared/agent/imageSelection.js)区分初始目标、有效补充和重复投递。共享 [turnAccess](../shared/agent/turnAccess.js)处理变更，桌面在[补充队列](../src/services/chat/supplements.js)绑定本轮计划，团队入口、直接图片、快捷编辑与工具路径沿用实时限制。改选或改组导致旧计划过期，保留已完成部分。明确禁用工具和计划变化有不同原因码。iOS 的 PhoneSupplements 传递对应计划，完整自然语言覆盖仍取决于解析质量。
2. [图片回执](../src/services/chat/imageTurnState.js)校验原始输入身份、内容和请求目标。明确拒绝的 API 项可补发，一次领取后不能换请求号再消费。未知结果、旧记录缺少绑定、配置变化或撤权时不自动发出请求。[历史场景](../src/http/executionRoutes.js)只读投影可补数量，[补图入口](../desktop-ui/executionPanel.js)点击前再核对。3 张中第 2 张返回 422 的独立用例，原版累计 6 次，新版 4 次，最后一项对应原第 2 张。500 结果不明时不再发。观察到请求次数，不能推断真实账单。
3. [审批](../src/services/approval/approvalMutations.js)记录用户明确拒绝、执行失败、已执行和结果待核对。[连接器目标](../src/services/approval/connectorAuthority.js)绑定角色、上下文、工具与连接配置，调用前按状态写入顺序再确认。外部请求不持有状态写锁。审批与回执原子落盘，暂时写入故障只重试本地事务。旧的无绑定待执行连接器审批需重新申请，已完成记录仍可回放。公开数据不再投影原始连接令牌。
4. [运行预算](../shared/agent/runBudget.js)按 claimId 记录预留、首次结算和恢复。宿主每笔生成唯一标识。父子预算同时校验，重复同值不再扣减，未知、同 ID 冲突和损坏汇总不改数值。Swift 恢复旧快照时保守吸收既有预留，Kotlin 保留原生互斥与 JSON 桥。[用量账本](../shared/agent/usageBudget.js)额外核对请求 ID 唯一性和连接，既有重复保护保留。
5. [本轮去重](../src/runtime/turnEffects.js)和[持久操作记录](../src/services/task/operationLedger.js)区分调用身份与输入指纹。新记录同 ID 变参会冲突，重复同一成功请求返回原记录。旧 SQLite 表增列并保留旧键查询，旧记录在原样回放时可补绑定，无法从旧散列反推未回放过的调用 ID。技能和子任务使用各自循环身份，实际写操作仍受共同去重限制。取消等待后底层仍运行时，不允许人工提前释放该票据。已经确认未启动的文件审批或图片配置错误不会占住重试名额。

## 同判据对照

原始对照索引、用例 ID、测试文件摘要、自动缩减示例和 HTTP 观测见[结构化证据](evidence/contracts-20261220.json)。以 20261220 为主种子，以下分母是检查项。有限穷举各算一项，三笔生成顺序逐条计数。

| 检查 | 704d01f3 | 候选 |
|---|---:|---:|
| 权限 262,144 对与回合 4,096 条序列 | 2/2 | 2/2 |
| 两笔与三笔正常预算顺序 | 38/38 | 38/38 |
| 人为重复结算的预算顺序 | 0/52 | 52/52 |
| 原有用量账本重复回执 | 1/1 | 1/1 |
| 本轮与持久操作记录 | 4/7 | 7/7 |
| 连接器正常、断连、截断和 202 | 1/4 | 4/4 |
| 图片派发、补充与重放 | 6/8 | 8/8 |
| 合计 | 52/112 | 112/112 |

60 项改善，原来通过的 52 项中退步 0。52 项改善来自同一类预算重放，不能外推为产品整体成功率或独立缺陷数。追加种子 48150211、78234119 只计各自的生成部分。正常顺序 64/64 保持，重复顺序从 0/64 到 64/64，未并入上表。

另做本机 HTTP 实验，复用 [imageTurn 夹具](../src/services/chat/imageTurn.regression.test.js)并比对 POST 表单中的原图字节、保存完成数与原请求重放。10 组包含无补充、中英文重申、禁止工具、两种时点改组、英文合并和收窄选区。目标符合度从 6/10 到 10/10。总请求 24→18，少发的 6 次都在四组计划变化后。另六组保持，所有重放均未新增请求。测试框架退出成功只说明观测正常，判定使用独立预期。与表内图片案例部分重叠。

### 成本和边界

本机 Node 22.22.2 对桌面运行预算做微基准。每个根预算连续 40 次预留与结算，预热后两版交替测 21 轮，每轮 40 组取平均后看中位数。单组从约 0.0024 毫秒到 0.231 毫秒，序列化后从 174 字节到 5,270 字节。开销来自逐笔保留和校验，长任务要继续观察。该测量不包含模型、网络、磁盘或手机。独立验证命令的一次完整执行约 2 秒，受缓存和并发负载影响。

未验证实际付费、真实外部服务、实体设备、长时后台与任意崩溃窗口。跨进程和服务端没有分布式事务保证。验证通过仅说明上述输入与路径符合条件，未做任意输入下的数学证明。

## 补充检查

- **首轮选区和改选**。单独以绿、红、蓝的顺序发三张合成图，用 [聊天入口](../src/services/chat/sendChatMessage.js)和受控 fetch 核对实际每次收到的原图。10 组中主线 1 组符合预期、候选 10 组符合。全选两版都正确。指定第二张时原版三次，新版只发红图一次。选第 1 和 3 张时新版分别发绿、蓝。选择不存在的第 5 张时返回 `IMAGE_SELECTION_UNRESOLVED`，零派发。原始顺序单独保存，不能按选完之后的下标再次选择。附加检查与上表不相加，明细见结构化证据的 selection。
- **停图与输入完整性**。四个中英文停止指令在收到第 1 张请求时注入，原来均发 2 次，候选均发 1 次。否定、引语和暂停音乐的对照仍发 2 次。若附件归一化会截掉图片，整批停止并提示，不用剩余集合报告全部完成。8 张正常对照在足量预算下全部派发，低预算时 0 次，9 张超限不派发。
- **图片回执**。[Codex 适配](../src/images/codexImageEngine.js)核对生成、编辑和终帧回退中的显式失败、取消与非完成状态。兼容旧格式中省略 status 的有效结果。不能用一段可解码字节抵消明确失败。图片诊断日志移除用户提示、分析片段及错误正文，合成敏感标记未落入该日志。其他模块与既有日志未作全量清理。
- **本地审批**。真实的临时目录与无害命令夹具分别注入命令完成、写入文件及应用作品后保存失败。操作进入待核对，重复确认不再执行。文件底层发布方式未改变，发生短写或截断时仍需恢复原件。断开 UI 等待与实际执行结束分开处理。
- **界面与互操作**。隔离 Chrome 在 390、1280 像素宽核对待核对与失败状态，在 390、1120 像素宽核对补图按钮只发送一次并在领取后隐藏。不是手机真机测试。测试期间发现固定的 Playwright CLI 0.1.25 改用 PWTEST_SOCKETS_DIR，已保留旧变量兼容并验证实时套接字的出现、关闭、重开和清理。

## 验证记录

**最终日常校准 run-unRaUb 已通过。** 显式清单 92 项含本机忽略的 codex.md，共 661 个 JS 文件入选。预检通过，JS 回归 6,017 项通过、失败 0、取消 0、跳过 0。Swift 43 组实际运行通过，编译使用缓存。Android JVM 408 项通过、0 跳过，Lint、Debug 和 Release 通过。设置浏览器验收无错误。总计 226.2 秒。证据在本机 .tmp/test-runs/run-unRaUb/summary.json、7.log、8.log、9.log 及 android/app/build/test-results/testDebugUnitTest。未执行发布检查、Git PP、安装、真机或真实付费验收。

本地环境使用已有 Node 依赖、原生文件模块、内置嵌入模型、OpenJDK 21、Android SDK、Chrome for Testing。桌宠检查链接用户已有的受版本锁约束的媒体目录，未重新导入或更改原素材。临时测试家目录与正式数据隔离。libvips 两个现有依赖版本均报告重复类告警，未改依赖。真实业务测试和故障注入均使用合成数据。

完整清单为产品改动、测试、生成物、说明、证据和本地进度快照。分支提交后从工作树根目录可按以下命令复核。外部开发依赖、桌宠素材链接与工具链需就绪。

```sh
files=$(git diff --name-only 704d01f3 HEAD)
npm run scope -- $files codex.md
npm run test:plan -- --full --files $files codex.md
npm test -- --full --files $files codex.md
```

上面的清单展开用 POSIX sh。对照程序的主样本以 JSON 结果的 primary 为准，本机补充验收原始记录保留在独立树的 .tmp/contracts、.tmp/plan-access、.tmp/budget-contracts 和 .tmp/approval-contracts 中，均不纳入 Git。两份对照脚本例如 .tmp/budget-contracts/subset.py 与 .tmp/budget-contracts/measure.mjs 依赖本机检出。未访问用户实际对话、计费或安装目录。

运行目录为本机分支工作树。用 `npm run scope` 核对清单。通过 `npm run generate:module-map`、`node scripts/build-interface-languages.js`、`npm run build:agent-core`、`npm run build:ios-scene` 同步地图、五种语言、共享与渲染资源。运行 `node scripts/audit-inventory.mjs` 分别扫描基线和候选，按原始主线结果执行 --baseline 与 --check，H1 到 H20 无新增命中。

过程中 run-We0rSw 因地图过期停止，run-RUxfxE 因缺少 JAVA_HOME 停止。run-uiKFm6 发现语言目录、动态加载扩大选组、缺本地内置模型和浏览器套接字配置问题，修复并按真实 JDK、SDK、浏览器与本机模型环境复测。run-H8o1XH 当时通过 5,728 项 JS 及 43 组 Swift。扩测 run-ASN6KC 与后续改动重叠，预期容量、共享包、语言目录和桌宠素材链接共 5 项失败。补足正常对照的上下文额度，另保留低预算拒绝断言，同步生成物并核对外部素材锁。最终验证单独记录，不沿用中间结果。
