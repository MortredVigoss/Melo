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

## 四、覆盖与未覆盖

（实施完成后补全）
