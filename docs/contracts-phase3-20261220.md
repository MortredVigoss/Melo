# Melo 第三阶段，恢复、文件与协议验证

2026-12-20 · 沿用 codex/melo-contracts-1220，起点 98506fe0。目标是中断后保留已经完成的动作，按真实证据展示，未知项不自动重发，三端使用同一套预期。仅在隔离目录及模拟环境校验。

## 修改前的边界

| 类别 | 执行入口与观察终点 | 反例与正常对照 |
|---|---|---|
| F07、F10、F13 | server 启动 → recoverTaskRuns、recoverApprovalRuns → chatRuns / tasks / 消息与历史场景。iOS 恢复快照 → 图片文件和回执。Android 初始化 → 聊天记录 | 回合和任务一侧仍在运行、首次提交后进程退出、存在同名错误回执、图片被同长度内容替换、撤权后重启。核对首屏、第二次启动、重放及实际派发。保存完整的结果应继续可见 |
| F08、F09、F14 | 文件编辑、审批、恢复 → 暂存和发布 → 读回内容与界面 | 编辑中原件改变、短写、恢复源被换、发布后同步失败。不得写坏原件或建议盲重试，正常创建、更新、明确丢弃仍可用 |
| F12 | 提供商 SSE 或 JSON → Node、Swift、Kotlin 解码 → 工具批次与宿主 | 终态与内容冲突、同 ID 重复或缺失、参数残缺、尾帧用量分离。非法批次零执行，对照合法工具、空参数与正文 |
| 三端一致性 | 共享 JS → 同源打包 → 真实 JavaScriptCore / Android Sandbox | 独立预期对照，含权限收窄、未派发、成功、结果未知、缺证据、无效身份；不靠被测代码生成标准答案 |

范围止于上述执行路径。未承担第四阶段的自动晋级。不得将主线或其他独立分支的测试当成本分支的结果。

## 结果

**最终校准 run-HH4Rs1 通过全部 9 个阶段。** 本次明确列出 115 项，含本地忽略的 codex.md，纳入 666 个 JS 测试文件。6,185 项 JS 通过、失败 0、取消 0、跳过 0。Swift 43 组运行通过。Android JVM 417 项、Lint、Debug、Release 和设置浏览器通过。总耗时 307.5 秒。原始回执在本机 .tmp/test-runs/run-HH4Rs1/summary.json，另有 .tmp/contracts3/ios-delivery.log、.tmp/contracts3/connected/debug 和 .tmp/contracts3/instrumentation.log。完整日常校准不包括打包发布或覆盖安装。

固定同一份验证器，分别加载 98506fe0 和本地候选。第一次运行之前冻结的原例和后来补上的反例均保留，统计只针对这些合成条件。详见[逐项对照](evidence/contracts-phase3-20261220.json)。

| 检查对象 | 改前通过 | 改后通过 | 检查位置 |
|---|---:|---:|---|
| 前两阶段 | 112/112 | 112/112 | 原有权限组合、回合终态、运行预算、用量、操作、连接器和图片检查 |
| 任务重启与完成资格 | 7/13 | 13/13 | 保存的任务状态、剩余审批、再次启动的一致性、能否进入验收 |
| 文件保存、应用作品、从备份恢复 | 5/23 | 23/23 | 实际读取的字节、目标版本、结果码和重放行为 |
| Node 工具协议 | 12/28 | 28/28 | 交给执行层的调用列表 |
| 批次恢复新增接口 | 未提供 | 1/1 | 3 项任务、7 种单项状态、3 个授权条件，2,744 种组合全部核对 |
| 合计 | 136/177 | 177/177 | 新增 65 项从 24 项符合提高到 65 项符合 |

41 个改善中有一项对应原版没有的接口。不能把 2,744 种组合计算成旧版事故，也不能把此比例外推到真实用户成功率。跨端的 28 项和表内 Node 组重复，不叠加。

## 修复的执行路径

### 恢复与首屏

- [共享决定](../shared/agent/turnLifecycle.js)接受宿主已核实的事实。已保存且文件核验通过的项计入 completedIds。已发出、未知、失败或无法核验的项进入 reviewIds。仅当明确继续、执行身份匹配、权限仍有效这三条同时成立，才把从未派发的 pending 项列入 resumeIds。重复标识、未知状态、格式冲突或越界输入整批暂停。
- [桌面启动](../src/server.js)在可服务前用状态事务[核对任务与回合](../src/services/task/taskRunLifecycle.js)。唯一匹配的已提交成果可进入待验收，未完成、取消、需要用户回应或回执冲突时不能进入验收。清理失效的运行中审批，不把重放当成新执行。[HTTP 验证](../src/runtime/chatContract.http.test.js)核对两次真实服务启动。
- [图片进度](../src/services/chat/imageTurnState.js)由图片任务在消息保存时一起提交独立文件记录。重启核对所属对话、请求、服务器生成的文件名、原始 URL 绑定和实际内容摘要。通过目录描述符逐层检查，不跟随替换后的符号链接。聊天与[历史场景](../src/services/chat/executionScenes.js)按同一结果显示。旧中断记录缺少可验的依据时保留待核对信息，不推测成功。没有自动补发。
- [独立进程测试](../src/services/chat/recovery.integration.test.js)在第二项请求已经发出、结果未返回时退出子进程。完整首项记 1 项，等长篡改、替换为软链接或文件消失都记 0 项。每种条件再启一个进程，核对状态不变、原请求不能再次准入、启动时无新派发。
- [iOS 逐张恢复](../ios/Melo/ChatStore.swift)保存原图身份、输入摘要及已提交成果。首屏、仅结束、继续和最终回执都复用 [PhotoRecovery](../ios/Melo/ImageLibrary.swift) 的文件核验。重新确认角色、项目、连接、权限和实际输入。检查预算后、实际 HTTP 前提交场景与检查点。零额度、场景写入失败、检查点写入失败的传输次数均为 0，两个未发送项均保留。确认未送出的预留从本机用量账本释放，HTTP 已发后失败保留记录且只允许另一个待发项继续。
- [Android 启动及重试](../android/app/src/main/java/com/melo/android/data/ExecutionMetadata.kt)用原生状态恢复中断记录，清掉不能证明的完成提示，阻止重复设备操作。重试需绑定原问题、附件、账号、角色和当前权限，每次重写凭据都会改变本地版次。凭据换回旧值也不继承旧重试，正常空白保存不改凭据。

### 文件完整性

[审批目标](../src/services/approval/fileAuthority.js)绑定操作人、具体工作区、目标版本和待写入内容。保存时先写同目录暂存文件，读回并同步，然后用[原子发布](../src/safety/atomicPublication.js)独占创建或交换。创建后出现同名文件不覆盖，目标变更时保留原件。结果未知时保留恢复线索，阻止重复提交。[备份恢复](../src/safety/restoreIntegrity.js)复核清单、备份来源和目标身份，不能只比较长度或文件名。前端把未保存的文本与打开时版本按会话和文件区分，过长、编码不完整、混合换行或二进制只读预览。旧的已有文件保存审批缺少版本时须重新打开并审批。

同一组 23 项含 5 条正常对照。文件保存和作品应用各自覆盖预先变更、审批后变更、创建冲突、同内容换文件、缺失版本、二进制和磁盘写入失败。恢复另覆盖备份等长篡改、替换备份、替换目标、修改清单。页面验收另用三个实际 Chrome 测试，核对切换会话、延迟返回、只读预览和冲突后草稿仍在。编辑草稿只在当前进程内保留。文件安全路径的手动核对不会自动清除待核对状态。

### 协议与三端一致性

[共同样本](../shared/protocol/tool-receipt-cases.json)包括 Responses、Chat Completions 和 Anthropic 的流式与 JSON 响应。Node 从 12/28、Swift 从 12/28、Android JVM 从 16/28，均提升至 28/28。终态撤回、重复调用 ID、截断或冲突批次不再仅取一部分去执行。合法的无参工具、正常正文、分包与用量尾帧仍有正常对照。额外用本地 HTTP、URLProtocol 和 MockWebServer 检查有代表性的派发边界。协议总数衡量调用列表，不代表曾实际发出的错误请求数量。

Node、iOS JavaScriptCore、Android JavaScriptSandbox 对同一包执行 162 个共享样本，含新增的 8 项恢复样本。11 个固定任务的包摘要、数据摘要、事件、指标和回执一致。Android 冷启动使用原生逻辑，可在共享运行环境未就绪时关闭中断状态。三端真实应用完整交互仍需分别验证。

## 复现与范围

### 新增独立反例

原 28 条协议样本之外，另注入回执同时带成功状态与明确错误，检查不会发出工具审批或执行。混合批内少一个工具名也不能只保留其他项。桌面与 iOS 的内联图片在真正提交前核对终态、身份与字节，覆盖撤回、失败、替换和未声明图片工具。桌面另以 PNG 头和一段截断数据确认不能只凭格式头判成功。成功夹具改用可解码的 PNG，原来的假头数据保留为拒绝对照。

删除路径在备份之后再验证源身份、版本与完整内容。发生同一文件原地改写或竞争写入者重新占用文件名时，保留新内容与恢复线索。恢复列表继续提供 target 字段并过滤绝对路径。切换到另一个工作区后，审批摘要使用真正发布的文件名。文件专项 .tmp/contracts3-files/three-final.log 共 578 项通过，覆盖本机回收站、恢复、文件工具及工作区操作。不同测试集存在交叠，不直接相加。

新增的预留保护仅允许本机确认未发出的网络请求撤销自己仍为 pending 的唯一记录。取消、响应损坏或记账出错发生在真正派发之后时不退款、不自动重试。隔离 Swift 复现见 .tmp/contracts3/limit-probe/result.log 和 green.log。

### 运行方式

在可信候选仓库运行。检查器只在临时目录处理合成数据。用同一个候选脚本从已准备依赖和原生扩展的旧检出目录调用，可以复验基准。旧版返回非零退出码属于检测到不符合预期的条件，需结合报告确认执行是否完整。

```sh
npm run verify:contracts
npm run verify:contracts -- --replay restart.committed
npm run verify:contracts -- --replay restore.source-same-length
npm run verify:contracts -- --replay wire.responses.withdrawn
node scripts/eval-agent-tasks.js --compare .tmp/agent-task-eval-jscore.json --compare .tmp/agent-task-eval-android.json
```

[文件检查器](../scripts/contracts/files.js)、[恢复检查器](../scripts/contracts/recovery.js)和[协议检查器](../scripts/contracts/protocol.js)已接入原有入口。基准从 Git archive 98506fe0 取源码并使用改前的原生扩展。候选单独编译原生扩展，运行 npm run build:agent-core、npm run check:agent-core、node scripts/build-interface-languages.js、npm run build:ios-scene、npm run generate:module-map。检查时保留原有分层规则，将脱敏函数原样移到 src/shared/secretRedaction.js，旧入口转发。scripts/audit-inventory.mjs 与 98506fe0 之差为 H1 到 H20 零新增。

本机专项记录在 .tmp/contracts3、.tmp/contracts3-files、.tmp/proto 和 .tmp/recovery-3。Android API 36 临时模拟器首轮独立端口没有有效回执，后续确认空闲端口且仅临时设备在线后重跑。整套 208 项中 197 项通过，XML 中列为 failure 的 11 项经逐条检查均为 JUnit AssumptionViolatedException，涉及真实服务、授权环境和需主动开启的跑分，列作未执行。凭据版本修复之后，Gradle 过滤只实际运行了第 1 项。随后用最终测试 APK 直接运行指定的 5 项并核对全部回执，包含换凭据再换回、取消重试、重启草稿、保留凭据和共享契约。未将 5 项叠加到首轮统计，未在最后一次改动后重复整套设备测试。临时模拟器已删除。

未接入个人设备或真实计费服务。模拟进程退出、数据损坏、磁盘故障不等于真实断电。原生文件交换在本机 macOS 验证，Linux 路径未实测。iOS 核对当前账号和连接凭据，没有验证切走再换回完全相同凭据的版次失效。没有执行第四阶段、Git PP、推送、合并或覆盖安装。

### 验证过程

先用 npm run scope 核对影响和对应端，运行 npm run test:plan -- --full --files 与 npm test -- --full --files，共用完整文件清单。run-sqqoRb 检出活动记录对工具层的反向依赖，抽取为 byte-for-byte port 并保留原入口。run-o1d7ge 的 6,173 项 JS、Swift、Android 和设置浏览器均通过。补充冲突终态测试时 run-jNQXHh 在 Swift NetworkTests 第 365 行重现顶层错误回执仍可产生调用。修复后完成 Swift 独立复测，旧运行未当成最终结果。iOS 最终模拟器应用编译不签名、不安装，记录在 .tmp/contracts3/ios-delivery.log。
