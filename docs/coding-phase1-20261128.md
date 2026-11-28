# 编程能力第一期：让编程任务跑得完（实施记录）

2026-11-28 · 用户选定[方案](coding-capability-plan-20261128.md) A，先做第一期 · 分支 `claude/coding-phase1-20261128`（工作副本 `/Users/mortred/Desktop/melo/worktrees/coding-phase1-20261128`，起点 `master@31b7d062`）

电脑端 Melo 从项目目录运行，主目录里还有其他线程未提交的改动，所以本期在单独的工作副本里开发，验证后再合并。

## 一、本期范围与默认值

| 方案第一期的条目 | 本期做法 |
| --- | --- |
| 检查命令可重跑 | 测试、构建、lint、类型检查这类命令归为"检查命令"。它们不计入"已执行过的操作"；有写入之后重跑不计"同一失败" |
| 输出开头 + 结尾，完整输出可按行读 | 命令输出交给模型时保留开头和结尾；完整输出存进 Melo 自己的数据目录，新增只读工具 `command_output` 按行读取 |
| 命令时长 | 单条命令最长 10 分钟（默认 2 分钟）；超时如实报告为超时 |
| 预算口径 | 缓存命中的输入按 1/10 计入每轮 token 预算；编程项目用更高的默认上限 |
| 实时输出、单停一条命令 | 运行中的命令在对话里显示实时输出，可以单独停止，本轮继续 |
| 项目规则 | 编程项目开工时读 AGENTS.md / CLAUDE.md，界面显示读了哪些文件 |
| 编程提示词 | 编程项目加一段工作方式说明 |

**"编程项目"的判定（默认值，用户未单独指定）**：项目对话的工作目录在一个 git 仓库里。非项目对话（Melo 自己的对话目录）和非 git 目录不受影响。第一期的改动都在电脑端；共享核心只增加一条阶段名称文本。

## 二、执行链路（修改前从源码读出）

1. **一次工具调用**：`invokeModelNode.js`（模型返回调用）→ `sharedAgentCore.js:createCoreTurn.update('calls')`（给每个调用标副作用类型 `effectOf` 和指纹 `toolCallFingerprint`）→ `shared/agent/turn.js` `calls` 分支（`ALREADY_EXECUTED`：纠偏或派过成员后，成功过的有副作用调用被拒；`repeatGuard.check`：同一指纹失败两次被拒）→ `executor.js:executeToolCalls` → `executeTool`（逐调用 `AbortController`、工具时长上限 `toolTimeoutCeiling`，默认 60 秒，`turnEffects.js:reserveTurnEffect` 本轮副作用台账）→ `bashTool.run`（审批 `fileSafetyGate.requestBashOp` → `spawn('bash', ['-c'])`，每路输出只留前 50 KB，`onOutput` 推送块）→ `executeTool` 收尾（`finalizeToolResult`）→ `sharedAgentCore.results`（`completionObservation`、`result` 事件、失败计数）→ `functionCalling.js:toolOutput`（交给模型时截前 8000 字）。
   - 共享状态：请求作用域里的预算 `budget`、本轮副作用台账 `turnEffects`、执行场景（`executionObservation.js`，界面显示 2,200 字）。
   - 异常：工具超时、取消在 `executeTool` 里被捕获，转成 `TOOL_TIMEOUT` / `ABORTED` 结果；运行截止时转成 `BUDGET_EXHAUSTED`。
2. **实时输出**：`invokeModelNode.js` 传给执行器的 `onOutput` 发出 SSE `tool_output {chunk}`（不带调用编号）；界面 `features/chat/controller.js` 只处理 `tool_calls_start` / `tool_calls_done`，没有接收 `tool_output`。
3. **预算**：`requestScope` 建请求时 `createRunBudget`（30 分钟、40 万输入 token、200 次调用）→ `chatExecutionRunner.js` 设硬截止（`loop.deepTask.deadlineMs`，45 分钟）、`runDeadline` 跟随延长 → 每次模型请求 `account` → `runBudget.js:receiptInputTokens(receipt)` 取 `usage.input`（`normalizeUsage` 的输入含缓存）→ `settleModel`。成员（`memberReply.js`）和团队（`team.js`）同样调用 `receiptInputTokens`。轮数上限：`invokeModelNode.js` → `shared/agent/loopLimits.js:resolveLoopLimits`（默认 40，Agent 可设 10–64）。
4. **提示词**：`prepareNode.js` → `buildProjectContextSection`（项目设置文字）→ `systemPrompt.js:buildReActPromptSections`（`system` 位置的段落进可缓存前缀）→ `fitRequestContext`。目标仓库的 AGENTS.md / CLAUDE.md 不在其中；开发作业另有 `src/development/git.js:repositoryRules`。

## 三、审计边界与停止条件

- 纳入：上面四条链路上的全部函数；`turnEffects.js` 与 `sharedAgentCore.js` 的副作用归类（两处都只接受 `read` 的细化，本期要同时改）；`completion.js` 的回执归类（确认不受影响：它用工具声明，不用 `effectFor`）。
- 停止：工具结果进入模型请求为止；预算判定为止；审批事件为止；界面停在 `activeToolCallsStrip.js` 的显示。不进入模型服务、`fileSafetyGate` 的审批规则（本期不改安全模型）、开发作业（`src/development/`，RSI 线程在改）。
- 三端：只有阶段名称文本进共享核心（`shared/agent/runtimeMessages.js`），要重建 agent core；判定、预算、命令都在电脑端，手机不变。

### 接续实施前的链路核对

主对话的 bash 经 executeToolCalls 进入独立的 AbortController，审批通过、进程即将启动时才发布命令句柄。停止请求走 local-write 路由，用对话 ID 和每次执行的随机句柄寻找对应命令，等待 bash 清理进程组后继续同轮调度。输出在服务端按流拼行、脱敏和限频，桌面对话按句柄局部更新。结束、超时和取消都注销句柄。覆盖审批、同批调用、旧句柄、跨对话以及切走对话的边界，止于本轮下一次模型请求。使用本地测试服务，无需外部模型额度。


## 四、覆盖与验证

- 项目规则按 UTF-8 实际读取的字节扣减 32 KB 额度。中文被截断时保留最后一个完整字符，并标明后续文件未读。非 Git 目录、根/子目录规则顺序、重复文件和符号链接均有测试。
- 主对话的命令执行经过原审批。服务端分开处理标准输出与错误输出，在完整行上脱敏。运行期间每约 90 毫秒最多发一次最近 4,096 字符，界面用文本节点更新。长输出仍可通过本对话的 `command_output` 按行读取，单日志上限 32 MB。
- 用户点击“停止这条命令”经 `POST /api/chat/command/stop` 终止当前命令的进程组，同一轮的其他工具和模型回复继续。已结束的句柄和另一个对话的句柄均无法停止当前命令。
- 隔离项目实际运行了 npm 测试。Chrome 在 1100×740 显示实时输出，800×500 点按停止成功。HTTP 回执为 `stopped: true`，本地模拟模型收到停止结果，在同一轮继续回答。证据位于工作副本的 `.tmp/coding-phase1/browser.log` 和 `live-command.png`。
- 独立前台命令连续执行 180 秒后成功退出，另一次单停后系统已查不到测试 shell 和子进程，见 `.tmp/coding-phase1/process-cleanup.log`。缓存命中折算、检查看到写入后重试、20,000 行日志回读和本地小窗口保留历史摘要均有回归用例。
- 验证只使用临时项目和临时 Melo 数据。外部付费模型与 Codex 对照集属第 0 期，未运行。手机共享资源随构建验证，运行命令和停止按钮在本期由电脑端提供。


### 2026-11-29 验证回执

| 回归 | 范围 | 结果 |
| --- | --- | --- |
| 快速档 `run-Ro6x0o` | 564 个 JS 测试文件 | 4,868 项通过 |
| 集成档 `run-XxX8UO` | 相对 `31b7d062` 的全部 626 个 JS 测试文件 | 5,244 项通过 |

两档 JS 均为零失败、零取消、零跳过，42 组 Swift、Android JVM/Lint/Debug/Release、设置页浏览器验收均通过。完整记录在工作副本 `.tmp/test-runs/` 对应目录的 `summary.json`。首轮集成在独立工作副本找不到桌面宠物的外部帧素材，按既有 `MELO_PET_ASSETS_DIR` 指向本机素材后，单测和完整集成均通过。改动没有涉及桌面宠物。

Claude 的起点为 `03b2e6e7`，接续实现为 `8953cc6b`。范围止于本机 master，实测使用临时数据和本地模型夹具。
