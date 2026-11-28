# Melo 电脑端编程能力：与 Codex 的差距和提升方案

2026-11-28 · 只读审计 + 方案，未改代码 · 源码基准 `master@31b7d062` · 对照 Codex 官方文档（截至 2026-11-24：CLI 0.172.0、Codex app 26.1120）与本机安装的 `codex-cli 0.171.0-alpha.13.2`

## 一、结论

1. **差距不在模型，在"手脚"。** 用 Codex 连接时，Melo 和 Codex 调的是同一个后端（`chatgpt.com/backend-api/codex/responses`）、同一系列模型。差距在于 Melo 给模型的工具、预算和安全方式是为"查资料、办事"设计的，没有为"连续改代码、跑测试"设计。
2. **最卡的四件事**，每一件都能让一个中等规模的编程任务做不完：
   - **一轮能做的事太少。** 每轮 40 万输入 token 的上限把缓存命中的部分也算进去。编程时每次请求都要重发越来越长的上下文，十来次模型调用就用完。另有 30 分钟、200 次调用上限。到上限后只写一份总结，等用户回"继续"，而"继续"时之前的工具结果不再带回。读过的 Codex 文档页里没有写每轮上限，上下文快满时自动压缩后接着做。
   - **命令跑不长、看不全。** 单条命令实际最多 60 秒（工具说明写 120 秒，到不了），不能交互、不能放后台。模型只看到输出的前 8000 字，而测试失败的信息通常在结尾。界面也不显示命令的实时输出。Codex 的终端会话可以交互、可以放后台。
   - **编辑—测试循环会被自己的守卫拦下。** 同一条测试命令失败两次后，第三次直接被拒，哪怕中间改过代码。纠偏之后，跑成功过的测试命令会被当成"已执行过的操作"拒掉。
   - **没有系统级沙箱，只能靠逐条审批和字符串规则兜底。** `git status`、`npm test` 都要点批准。`python -c`、heredoc、`$(…)`、`rm` 即使批准了也一律拒绝。Codex 在 macOS 上用 Seatbelt 把写入限制在项目目录、默认断网，沙箱里的命令不用逐条批准。
3. **其次**：改文件一次只能替换一处，没有多文件补丁；对话里不读 AGENTS.md / CLAUDE.md；没有本轮改动的 diff、审查模式、按轮撤销和 worktree；推理强度固定为 medium。
4. **Melo 已有的长处要保留**：每次写文件都有备份，删除进回收站、可以恢复，符号链接安全，审批带预览，任务空间可视化，手机能看进度。开发作业（Docker 隔离、控制器独立跑检查、只读审查）的验收比 Codex 的默认流程更严。
5. **推荐方案 A：自建"编程模式"，分四期做。** 第一期只改上限、口径和接线，不碰安全模型；做完先用对照集量一次，有收益再往下做。评分见第五节。

## 二、范围与方法

- **覆盖**：电脑端聊天 Agent 在用户项目里写代码的整条链路，包括工具、审批、预算、上下文、提示词、模型调用和界面。开发作业只看它和聊天的关系。
- **对照**：Codex 官方文档（链接见第十一节）和本机 `codex --help`。
- **方法**：读源码，参考两份旧审计（[自开发能力审计](self-development-capability-audit-20261026.md)、[Agent 能力审计](agent-capability-audit-20261027.md)）。先由一个只读子任务全面盘点，本文引用的每个数字再逐条回到源码核对（命令见第十节）。
- **旧审计之后已经改善的**：每轮上限从 10 轮 / 20 分钟 / 120 次调用提高到 40 轮 / 30 分钟 / 200 次；到上限时会写进度总结，不再只给模板回复。

## 三、逐项对照

差距一栏：大 = 会让任务做不完或几乎每步都要人点；中 = 明显更慢、更费或更容易出错；小 = 有替代办法。

| 能力 | Codex | Melo 现状（证据） | 差距 |
| --- | --- | --- | --- |
| 一轮能做多少 | 读过的文档页未写每轮上限；上下文快满时自动压缩，轮中也会 | 40 轮、200 次调用、30 分钟、40 万输入 token，缓存部分也计入（`shared/protocol/agent-loop.json`；`shared/agent/runBudget.js:receiptInputTokens` 取 `usage.input`，OpenAI 的这个数含缓存）。上下文装不下时，把旧工具结果截到 600 字重试一次，还装不下就报错 | 大 |
| 接着做 | resume / fork；Codex app 崩溃后自动续 | 回"继续"开新一轮，之前的工具结果默认不带回（`invokeModelNode.js:785`，要设 `MELO_TOOL_CHAIN_HISTORY=1`） | 大 |
| 运行命令 | `exec_command` 终端会话：可交互（`write_stdin`），可后台（`/ps`、`/stop`） | 每次一个新进程，stdin 关闭，没有终端；工具统一 60 秒上限（`executor.js` 的 `toolTimeoutMs`），`bashTool.js:277` 写的 120 秒到不了；不能放后台 | 大 |
| 看输出 | — | 命令输出只给模型前 8000 字（`src/tools/functionCalling.js:toolOutput`，按行读文件的窗口例外）；`tool_output` 实时输出事件已经发出，界面没有接收；没有单独停止一条命令的入口 | 大 |
| 编辑—测试循环 | 模型自行反复跑测试 | 同一命令失败两次（失败码都是 `EXIT_NONZERO`）后第三次被拒（`shared/agent/repeatGuard.js`，上限 2）；纠偏后成功过的有副作用命令被判 `ALREADY_EXECUTED`（`shared/agent/turn.js` 的 `calls` 分支），测试命令也算在内 | 大 |
| 沙箱 | macOS Seatbelt、Linux bwrap；默认项目内可写、断网；`.git` 等受保护 | 没有。命令以用户权限运行，继承完整环境变量（`bashTool.js:216,291`） | 大 |
| 审批 | 项目里默认"自动 + 需要时询问"；可批本次 / 本会话；按命令前缀写规则；可交给自动审查 | 除 `pwd`、`whoami`、版本号、`which` 外都要批（`bashTool.js` 的 `SILENT_ALLOWLIST`）；"始终允许"只有 5 条 npm 命令（`src/safety/commandRules.js:commandTemplate`）；删除、嵌套 shell、内联脚本即使批准也拒绝（`src/safety/fileSafetyGate.js` 约 1205–1290 行） | 大 |
| 改文件 | `apply_patch`：一次改多个文件、多处 | `file_edit` 一次一处精确替换；`file_write` 整文件覆盖；`file_mkdir` 只建一层 | 中 |
| 项目规则 | AGENTS.md 从仓库根到当前目录逐级合并，上限 32 KB | 对话里不读；只有开发作业读（`src/development/git.js:repositoryRules`） | 中 |
| 提示词 | 针对编程调过 | 和编程有关的只有"简洁的本地编程助手"一句和各工具说明（`src/config.js:34`、`src/domain/chat/modeDefs.js:31`），没有关于跑测试、看 diff、不回退用户改动的说明 | 中 |
| 完成判断 | 由模型按 AGENTS.md 自己跑测试 | 另一次模型请求判断"做完没有"，要求引用工具结果作证据；本身不跑测试（`shared/agent/goal.js`） | 中 |
| 推理强度、上下文 | low…ultra 可选；上下文 27.2 万–50 万，可配到 100 万 | 固定 medium，只能用环境变量改（`src/openai.js:33,906`）；按 16 万上下文计算（`shared/agent/contextBudget.js`） | 中 |
| 改动审查 | `/diff`（含未跟踪文件）；`/review` 可对基线分支、未提交改动、某次提交或自定义要求 | 没有本轮改动汇总；执行详情只显示替换片段或前后内容（`desktop-ui/executionDetails.js`）；逐行 diff 只在手动编辑器里（`desktop-ui/app.js:buildLineDiff`）；没有审查模式 | 中 |
| 撤销 | 靠 git；worktree 隔离 | 每次写入有备份、删除进回收站，非 git 目录也能恢复（这点强于 Codex）；但命令造成的改动没有备份，没有"撤销本轮" | 中 |
| 搜代码 | 模型在终端里用 rg 等 | `grep` 是 JS 实现：最多 5000 个文件，跳过 500 KB 以上的文件，不认 .gitignore（`grepTool.js`；rg 因安全原因移除） | 小 |
| 计划 | `update_plan` 和计划模式 | `task_progress` 是多项检索的清单，不是步骤计划 | 小 |
| 并行 | 子 Agent（explorer / worker）可并发；每个线程可用独立 worktree | 只读成员可并行 3 路，写入成员排队；没有 worktree | 小 |
| 非交互与集成 | `codex exec`（JSON 事件）、SDK、GitHub 自动审查、定时任务 | 有 HTTP 接口和开发作业，没有面向编程的非交互入口 | 小（本方案不做） |

## 四、差距清单（按严重程度）

### P0：会让中等编程任务做不完

**P0-1 预算口径与轮中压缩。** `runBudget.js:receiptInputTokens` 把服务返回的 `usage.input` 整数计入，OpenAI 的这个数包含缓存命中部分。上下文 3 万–5 万时，十来次请求就到 40 万。上下文超过窗口时，`invokeModelNode.js` 只把较早的工具结果截到 600 字重试一次，再不行就以 `CONTEXT_BUDGET_EXCEEDED` 结束。"继续"开新一轮，默认不带上一轮的工具结果。后果：长一点的修改做到一半停下，接着做时要重新读文件。

**P0-2 命令时长、交互与输出。** `executor.js` 给所有工具 60 秒上限，`bashTool` 没有声明自己的上限；`stdio` 的 stdin 是 `ignore`；每次新开进程，不保留 `cd` 和环境变量。模型看到的输出由 `functionCalling.js:toolOutput` 截前 8000 字。后果：几分钟的构建或测试跑不完；dev server、watch 这类长驻进程用不了；测试失败摘要在结尾时模型看不到。

**P0-3 守卫与编辑—测试循环冲突。** `repeatGuard.js` 按"工具 + 参数 + 失败码"计数，`npm test` 失败的失败码固定是 `EXIT_NONZERO`，所以中间改过代码也会在第三次被拒。`turn.js` 在纠偏后、或主 Agent 派过成员之后，拒绝重跑成功过的有副作用调用，命令的副作用类型未知，测试命令也被算进去。后果：最常见的"改一处、跑一次测试"循环会被打断，模型只能换个写法绕开。

**P0-4 没有沙箱。** 命令以用户权限、完整环境运行。安全只能靠两层：逐条审批，以及按字符串拒绝危险写法。后果有两面：一是几乎每条命令都要人点；二是编程里常用的 `python -c`、heredoc、`$(…)`、`rm` 即使批准也做不了。旧审计（10-26 P0-1）已经用探针证明，批准后的命令能读写工作区外的文件、访问网络。

### P1：更慢、更费、更容易出错

- **P1-1 编辑原语。** 一次只能改一处；多文件改动要多次调用，也没有"全部成功才写入"的保证（`fileEditTool.js`）。Codex 系列模型就是按 `apply_patch` 格式训练的，Responses API 也提供同名的内置工具类型。
- **P1-2 项目规则。** 对话里不读 AGENTS.md / CLAUDE.md，项目约定（测试命令、代码风格、禁区）进不来。开发作业里已经有现成的读取实现。
- **P1-3 编程提示词。** 没有"先读再改、最小改动、改后跑检查、看自己的 diff、不回退用户改动"这类工作方式说明。
- **P1-4 完成判断不看测试。** 检查器只判断模型的说法和证据 ID，不要求"改动之后跑过一次检查且通过"。
- **P1-5 推理强度和上下文窗口。** 固定 medium，按 16 万窗口算；编程任务常需要更高强度，当前模型的实际窗口也更大。用户选定的模型不变，这里只调强度。
- **P1-6 看不到实时输出，不能单停一条命令。** 事件已发，只差界面接收和一条停止通道。

### P2：审查、撤销与并行

- **P2-1 没有本轮 diff 和审查模式**，用户只能逐个看审批弹窗。
- **P2-2 命令造成的改动没有备份**，没有"撤销本轮"。
- **P2-3 没有 worktree**，同一项目不能安全地并行两个写任务。
- **P2-4 grep** 不认 .gitignore，有 5000 个文件的上限，大仓库搜不全。
- **P2-5 开发作业和聊天是两套文件工具。** RSI 分支正在给开发作业的候选文件工具加分页和块替换，会形成第三套写法。

## 五、三种方案与评分

| 方案 | 内容 | 效果 | 安全 | 省工 | 维护 | 与 Melo 结合 | 总分 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **A 自建编程模式（推荐）** | 项目对话进入编程模式：工具形状对齐 Codex（补丁、终端会话、计划），预算按实际费用口径并能在轮中压缩，macOS Seatbelt 沙箱，本轮快照、diff 与审查。分四期，第一期即方案 C | 9 | 9 | 4 | 7 | 9 | **8.0** |
| B 接入 Codex 当引擎 | 项目对话里加"交给 Codex"：Melo 在项目目录启动本机 `codex exec --json`（或实验中的 `app-server`），事件显示在任务空间，Codex 的审批请求转到 Melo 弹窗 | 8 | 7 | 7 | 4 | 4 | 6.3 |
| C 只修最痛的几处 | 守卫、输出、命令时长、预算口径、AGENTS.md、提示词；不做沙箱和审查界面 | 6 | 7 | 9 | 8 | 8 | 7.4 |

权重：效果 30%，安全 20%，省工 15%，维护 15%，与 Melo 结合 20%。这是我的工程判断，不是实测分数。

- **A 的理由**：差距主要在运行方式，而这部分 Melo 自己能做，也能保留备份、回收站、任务空间和手机查看这些长处。代价是工作量大，第三期沙箱要单独做安全验收。Codex 是开源的，补丁格式和 Seatbelt 策略可以参考它的实现（按其许可证署名）；RSI 分支也已经有一份 Seatbelt 策略（`src/development/release/local.sb`）可以借鉴。
- **B 的代价**：只对 OpenAI / ChatGPT 连接有效；会话存在 `~/.codex`，Melo 的备份和回收站管不到 Codex 改的文件；`app-server` 仍标着实验，升级容易出现接口变化；Melo 的记忆、完成判断、三端同源都用不上。适合当对照尺子用，见第七节。
- **C 是 A 的第一期**：选 A 就是先做 C，做完可以停下来评估，所以不会白做。

## 六、推荐路线（方案 A 分期）

每期结束都重跑第七节的对照集。指标没有改善就停下来分析，不进入下一期。

### 第 0 期：先量（只加测试工具，不改产品）

建立对照集和跑分脚本，在当前版本上量出基线，同时跑一遍 Codex 作对照。会消耗模型额度，开跑前需要你确认（第九节）。

### 第 1 期：让任务跑得完（以改上限、口径和接线为主，改动小）

| 改动 | 位置 | 验收 |
| --- | --- | --- |
| 检查类命令（测试、构建、lint）两次运行之间有写入时，不计"同一失败"，也不计"已执行" | `shared/agent/repeatGuard.js`、`shared/agent/turn.js`（三端共用，要重建 agent core、跑 conformance） | 中间改过文件的第三次 `npm test` 照常执行；没改过仍被拒，用计数器证明没执行；重复的写入或发送仍被拒 |
| 输出改为"开头 + 结尾"（例如 2000 + 6000 字），完整输出存进运行目录，可按行读 | `functionCalling.js:toolOutput`、`bashTool.js` | 2 万行的输出，模型能看到开头和结尾的失败摘要，完整日志可以分段读 |
| 命令时长：工具声明自己的上限，前台最长 10 分钟（可调） | `bashTool.js`、`executor.js:toolTimeoutCeiling` | 3 分钟的测试能跑完；取消时整个进程组退出，用进程表核对 |
| 预算口径：缓存命中按折算计入（例如 1/10，可调）；项目对话默认上限更高，可在 Agent 设置里改 | `shared/agent/runBudget.js`、`agent-loop.json`（三端共用） | 20 次 5 万 token、九成缓存的请求不触顶；不报缓存的服务按原口径；三端 conformance 一致 |
| 界面接收 `tool_output` 显示实时输出，加"停止这条命令" | `desktop-ui` 执行面板、新的取消接口 | 实时输出可见；停一条命令后本轮继续 |
| 项目对话开工时加载 AGENTS.md / CLAUDE.md（复用 `repositoryRules`；从仓库根到工作目录；32 KB 上限；界面显示读了哪些文件；规则不能扩大权限） | `prepareNode.js`、`src/development/git.js` | 根目录和子目录各一份时按顺序合并；超长时截断并提示；规则里写"可以联网"也不会打开未授权的工具 |
| 编程工作方式提示词 | `src/services/chat/systemPrompt.js` | 提示词快照测试；第 0 期对照集复跑 |

### 第 2 期：长任务与改法（中等改动）

| 改动 | 验收 |
| --- | --- |
| **轮中自动压缩**：上下文到七成时，把较早的工具往返压成一段工作记录（读过哪些文件、改了什么、跑了哪些命令和结果、还剩什么），保留最近几次结果原文；替代现在"截到 600 字、重试一次、报错"的做法 | 构造一个累计 15 万上下文的任务，压缩后仍能引用早期的文件路径和决定并做完；执行记录写明压缩次数和前后 token |
| **"继续"带上工作记录**：到上限时保存工作记录，新一轮带入 | 上一轮到上限后回"继续"，不重复已完成的写入，不重读已读的文件 |
| **终端会话**：新工具支持启动、读取、输入、停止、列出（用于 dev server、watch、交互程序）；用 macOS 自带的 `script` 分配终端，不引入原生依赖；进程归属本对话，结束、取消、重启后都清理 | 启动 dev server、读日志、停止；本轮结束、取消、服务重启后没有残留进程或端口 |
| **`apply_patch`**：与 Codex 相同的补丁格式，一次多个文件、多处修改，全部核对通过才写；走现有文件安全层（备份、旧内容核对、符号链接防护），审批预览显示整批 diff。OpenAI 连接用与 Codex 相同的工具形状，其他连接用 JSON 参数版；`file_edit` 支持多处，`file_mkdir` 支持多级 | 任一处上下文对不上，一个文件都不写（计数器证明）；备份齐全；对照集里编辑调用次数下降 |
| **完成判断看检查结果**：编程任务要求"最后一次改动之后跑过一次项目检查且通过"；项目没有检查命令时，回复写明"未验证" | 改了代码没跑检查，不判完成；检查失败时继续修，或如实报告 |
| **计划**：步骤和状态显示在任务空间 | 界面实看；手机同步只读 |
| **推理强度**：对话或 Agent 上可选 low 到 xhigh，按连接能力显示；按模型实际窗口算上下文 | 请求里带上所选强度；不改所选模型 |

### 第 3 期：沙箱与撤销（大改动，单独做安全验收）

- **Seatbelt 沙箱**：项目目录和临时目录可写；`.git`、`MELO_HOME`、凭据目录（`.ssh`、`.aws` 等）不可写或不可读；默认断网。
- **审批与规则**：沙箱里的命令不再逐条审批，`python -c`、heredoc、`$(…)` 也不再按字符串拒绝，由系统兜底。需要出沙箱或联网时，可批本次、本任务，或按命令前缀写规则（例如允许访问 npm 源）。
- **本轮快照与撤销**：开工前给工作区记一份快照（用临时 git 索引写树对象，不动用户的 HEAD 和暂存区；非 git 目录用现有备份机制）。命令造成的改动也能一键撤销；撤销前先比对，不覆盖用户在 Melo 外做的改动。
- **验收**：在沙箱里写项目外文件、读 `~/.ssh`、联网、改 `.git` 都被系统拒绝，而且要用子进程和脚本验证，不只验证工具入口；项目内的 `npm test` 和 `python -c` 不弹审批；撤销能恢复命令删掉的文件。

### 第 4 期：审查与并行（中到大）

- 本轮改动和未提交改动的逐行 diff 视图。
- 审查模式：对基线分支、未提交改动或某次提交跑一个只读审查 Agent，输出问题清单。
- 提交入口：提交前展示 diff 和检查结果。
- worktree：同一项目的并行写任务互不覆盖。
- 代码探索成员并行，只读。
- 与开发作业共用一套编程工具层（文件补丁、分页读取、命令执行），宿主工作区和 Docker 候选各接一个后端。

## 七、怎么证明变好了：对照集

- **题目**：20–24 题，分三类。小修：给定失败的测试修 bug。中等：加一个带测试的小功能，涉及 3–5 个文件。长任务：重构或调试，需要 30 次以上命令。来源：开源小仓库，加上 Melo 自己历史上带回归测试的修复（回退修复、保留测试）。一半题目公开、用来调整，另一半保留、只用于验收，做法与 RSI 线程的方案（`docs/rsi-plan-20261128.md`） 的保留题一致。
- **跑法**：两边用同一模型、同一推理强度。Codex 用 `codex exec --json -s workspace-write`。Melo 用隔离的 `MELO_HOME` 和测试项目，经 HTTP 接口发起；审批由夹具自动回答，并记下次数。每题交错跑至少 3 次。
- **指标**：隐藏测试通过率；总耗时；模型请求数；输入 token（缓存和未缓存分开）；命令数；需要人工批准的次数；被守卫或上限中止的次数；越界写入次数（应为 0）。
- **判定**：差异落在波动范围内，就记为"收益未证实"。

## 八、和其他线程的关系

- Codex 线程的 RSI 工作（分支 `codex/rsi-tools-20261128`，未合并，按用户要求暂未跑测试）改的是**开发作业**：候选文件工具的分页、目录、块替换，模拟器，两代对照。本方案改的是**日常聊天里的编程**。
- 两边的重叠：文件编辑原语、命令执行、预算、对照集。建议文件补丁和分页读取只做一套，两边共用；对照集与 RSI 的保留题用同一格式；`src/development/` 的改动等 RSI 分支合并后再动。

## 九、需要你决定

1. 选方案：推荐 A，分期做；也可以只做 C，或者先做 B 当对照。
2. 第 0 期要不要跑、跑多少题、额度上限。会用到你的 ChatGPT / Codex 额度和 Melo 的模型连接。
3. 第三期沙箱的默认值：与 Codex 一样"项目内自动、默认断网"，还是先默认"每条询问"、由你手动打开。
4. 编程模式的范围：所有项目对话都用，还是在项目或 Agent 上加开关。
5. 和 RSI 线程分工：文件工具共用一套，由哪边先做。

## 十、本次未覆盖的部分

| 未覆盖 | 原因 |
| --- | --- |
| 真实模型下 Melo 和 Codex 的成功率、耗时实测 | 会消耗你的额度，需要你先确认；这正是第 0 期的内容 |
| iPhone、Android 的编程能力 | 不在本次范围；第 1、2 期改到 `shared/agent` 的部分会影响三端，要跑 conformance |
| RSI 分支的代码 | 其他线程未合并的工作，只看了改动统计和它的两份文档 |
| Codex 文档里 skills、rules、自动化、云端、SDK、压缩细节等页面，以及 Codex 内置的提示词 | 不影响主要差距判断，实施相应部分时再读 |
| 你本机 MCP 是否接了 GitHub 等编程相关服务 | 没有读你的配置 |
| JS grep 在大仓库上的速度 | 没有测 |

审计边界与停止条件：追到工具结果进入模型请求为止（`functionCalling.js`）、预算判定为止（`runBudget.js`）、审批弹窗事件为止（`fileSafetyGate.js`、`app.js`）；不进入模型服务内部和 Codex 的实现，因为这两边只用文档和本机命令行帮助作依据。

## 十一、复核命令与资料

```bash
# 每轮上限、守卫、工具时长
node -e "const c=JSON.parse(require('fs').readFileSync('shared/protocol/agent-loop.json','utf8'));console.log(c.loop.maxIterations,c.loop.maxCallsPerResponse,JSON.stringify(c.budget),JSON.stringify(c.guardLimits),JSON.stringify(c.repeatGuard),JSON.stringify(c.executionLimits))"
# 预算按 usage.input 计（OpenAI 的 input 含缓存）
grep -n "export function receiptInputTokens" -A 5 shared/agent/runBudget.js
# 模型只看前 8000 字
grep -n "function toolOutput" -A 8 src/tools/functionCalling.js
# 命令：120 秒到不了、stdin 关闭、失败码
grep -n "120_000\|stdio\|EXIT_NONZERO\|process.env" src/tools/builtins/bashTool.js
# 免审批命令和"始终允许"模板
grep -n "SILENT_ALLOWLIST" -A 20 src/tools/builtins/bashTool.js; grep -n "commandTemplate" -A 2 src/safety/commandRules.js
# 实时输出无人接收、对话不读 AGENTS.md
git grep -n "tool_output" -- desktop-ui desktop-app; git grep -n "AGENTS\.md\|CLAUDE\.md" -- src ':!*.test.js' ':!src/development'
# 本机 Codex
/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex --help
```

Codex 资料（`developers.openai.com/codex/*` 现在跳转到以下地址）：
[CLI](https://learn.chatgpt.com/docs/codex/cli) ·
[命令列表](https://learn.chatgpt.com/docs/developer-commands?surface=cli) ·
[审批与安全](https://learn.chatgpt.com/docs/agent-approvals-security.md) ·
[沙箱](https://learn.chatgpt.com/docs/sandboxing.md) ·
[AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) ·
[子 Agent](https://learn.chatgpt.com/docs/agent-configuration/subagents.md) ·
[Hooks](https://learn.chatgpt.com/docs/hooks.md) ·
[worktree](https://learn.chatgpt.com/docs/environments/git-worktrees.md) ·
[非交互模式](https://learn.chatgpt.com/docs/non-interactive-mode.md) ·
[模型](https://learn.chatgpt.com/docs/models.md) ·
[更新记录](https://learn.chatgpt.com/docs/changelog) ·
[GPT-5.1 开发者说明（apply_patch / shell 工具）](https://openai.com/index/gpt-5-1-for-developers/) ·
[Codex 提示词指南](https://developers.openai.com/cookbook/examples/gpt-5/codex_prompting_guide)
