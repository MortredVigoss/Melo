# 按任务结构分工与可信交付 · 2026-12-06

实现提交 `7abf9c2c`，基准 `af0150a6`，独立分支 `codex/adaptive-task-routing-20261206`。用户已选择实施：主 Agent 直接处理可独立完成的任务，确有分工收益时再派成员；不按天气、提供商、句长或上下文长短分类；同时修复补充上下文阻断直交和核验失败仍保存肯定结论。仅本地实现与验证，未授权本批推送或覆盖安装。

## 修改前执行链路与边界

- 桌面：`chatExecutionRunner.js` → `execution/prepareNode.js`（身份、工具、模型、上下文快照）→ `execution/invokeModelNode.js`（工具/成员/候选/核验循环）→ `runtime/sharedAgentCore.js:createCoreTurn` → `shared/agent/internalRouting.js`、`goal.js`、`limitDelivery.js` → `execution/finalizeNode.js` → 消息归一化与聊天持久化。成员经 `execution/internalMembers.js` 执行，实际工具仍经 executor、审批、预算、副作用防重。
- iPhone：`ChatStore.swift` 启动/恢复 → `AgentLoop.swift:run`（Core、Goal、内部成员、检查、限额交付）→ `SharedAgentCore` 的同源 JS 操作 → `AgentLoopOutcome` → `ChatStore`/`BackgroundReplyStorage` 保存正文与 completion。检查点保存内部 job，恢复重建必须保留 scope/context/benefit；取消与后台租约行为不在本次修改内。
- Android：`SharedChatAgent.kt`（lead loop、assign、handoff、check、limit delivery）→ `SharedCoreTurn.kt`/JS Sandbox → 相同 core `internalRouting`/`goal`/`delivery` 操作 → 最终 ChatReply 与 completion。权限与实际外部操作继续由原 adapters/approval 执行。
- 状态：本轮 goal、observations、assignment 根链、pending candidate、错误/核验回执、检查点；不迁移或改写用户既有聊天/配置/账号。模型与工具文本均不产生权限。无效派单返回可诊断拒绝，核验无效/超时/纠偏到限只能交付安全有限结果，取消继续传播，不新增付费兜底请求。
- 契约：`route_task` 新增明确整题/步骤 scope、独立 context 和分工收益；旧检查点只保留其已记录 deliver 语义，缺省保守为步骤。共享 `goal` 增加最终正文出口，三个宿主和 limit delivery 同步消费。同源 bundle 重建并验证 conformance。

## 实施约束

1. 主 Agent 保留本轮已授权工具，利用现有首轮模型及完整对话判断工作结构，不新增分类模型调用。任务长度、单个关键词和服务商不决定路由。
2. 明确考虑独立产出、先后依赖、专门上下文/能力、独立复核价值、授权和不可逆风险。高风险不自动增加成员数，也不绕过审批/核验。
3. 整题成员候选不再依赖派单文字与原句相等；必要上下文单独传递。步骤成员不能完成整题；续派不能把步骤升级整题；原目标仍经普通 goal check。
4. 未通过核验的候选不能原样以肯定正文保存。有限结果必须有可靠支持；核验失败/无效/不可用清楚说明缺口，禁止仅给原错误回答加一段免责声明。

## 覆盖、停止条件与未覆盖

覆盖共享路由与候选状态机、三端适配、checkpoint 恢复、原目标核验、无效/超时/重复核验/纠偏到限/预算交付、hosted search 观察、审批拒绝与副作用防重相关回归。以架构索引与 `npm run scope` 校准（公共 core 边界会扩大检测）。追踪到最终可见/保存正文与 completion 一致为止；不改底层原子持久化和第三方模型实现。

真实模型判断分工效果、实体手机后台切换和实际网络时延需独立验收；夹具及编译不能代替。原始手机日志位于主仓库 `.tmp/iphone-log-audit-20261206`，私密数据不入 Git，只增加脱敏回归场景。手机后台租约专项、UI 改版、旧数据、安装和推送不在本批范围。

## 实施补充边界

恢复主 Agent 工具后，补充消息的撤销约束同时缩窄直调与成员目录；在模型返回、尚未执行本地工具时再次消费补充，旧派单/候选/核验不得先提交。提供方已经执行的 hosted 调用无法撤销，仍如实保留回执。Node checker 只看到当前剩余可用工具，避免要求已禁用的纠偏。配置成员的未完成交接把真实 bounded observations 交回主 Agent 继续使用，最终用户正文仍经过安全门禁。API 预算拒绝保持零额外收费请求及明确额度说明，不把未核验草稿/原始私人工具正文当进度回复。

## 验证记录

- 最终全改动文件快速档 `run-sQwuOg` 全绿：51 个改动文件；按影响范围选中 438/643 个 JS 测试文件，JS 3,617/3,617 通过，零失败、取消、跳过；43 组 Swift 全部实际执行通过；Android JVM / Lint / Debug / Release 与设置浏览器验收通过。总耗时 243.4 秒，摘要 `.tmp/test-runs/run-sQwuOg/summary.json`。这是本批范围验证，不代表共享主线的集成验收。
- 共享路由、安全交付与隔离 JS 引擎定向 184/184；桌面六文件行为与真实本地 HTTP 定向 125/125。覆盖单一查证无成员/分类请求、整题带上下文直交、步骤不直交、审批拒绝零执行、等待期间撤权、旧核验不能提交、未完成成员真实证据继续使用。日志 `.tmp/adaptive-routing-20261206/core-contract.log`、`node-race-combined-final.log`。
- 预算边界有红绿证据：`native-budget-claim-red.log` 证明普通完成检查恰好耗尽预算时，遗漏 claim 判定曾导致肯定正文与 completed；最终 Swift 的 ReplyLatency 用例证明仍只发 3 次请求、零额外事实核验，遗漏者降为 UNVERIFIED，已有 VERIFIED/CORRECTED 继续复用。API 额度拒绝同样不新增收费交付/复核，不保留未知数字草稿。
- 回归同时修复纯文本请求新增空 tools/tool_choice 的接口兼容问题，原 Network 断言保留。旧夹具补实际证据及合法核验回执；partial/无效核验坚持撤稿，保留执行次数、权限拒绝、协议报文、流式时序、引用和回执断言。成员/协议/历史续跑/朗读与补充交互复验日志分别为 `child-delivery-final.log`、`native-js-fixtures.log`、`tool-trace-final.log`、`browser-fixtures-final.log`，均在上述定向证据目录。中间失败日志保留在 `.tmp/test-runs/`，不计为通过。
- 已重建并检查同源 agent core、iPhone 渲染资源及架构地图。Android 产品及 instrumentation 测试源码编译通过；未运行 Android instrumentation 或实体设备测试。未调用真实付费模型，因此没有宣称真实耗时或真实分工效果已达标。
- 上述是实现提交 `7abf9c2c` 的验证记录。当时尚未合并或安装；后续发布遵循下节用户明确免于重跑测试的指示。真实模型代表任务与设备体验不包含在这些夹具结果内。

## 合并与双端原位发布（2026-12-06，已完成）

用户本轮明确授权直接合并 master、推送 GitHub、覆盖安装 Mac 与 iPhone，保留原数据，并要求不再跑测试。因此复用上一轮 `run-sQwuOg` 的验证，不重跑回归、集成或模拟器；合并最新主线 `3633330a` 后只执行必要的资源生成、编译、签名、备份完整性及安装后数据核对。上一轮测试结果不冒充当前合并版本的新测试结果。iPhone 实机读回为 0.7.24（67），本次构建号升为 68。

合并提交 `34b5a4a376825c0094fcffe3c4dbcbf00eca0cb4` 已推送至 GitHub `master`，`git ls-remote` 回读一致。本地正式仓库也已快进；其他线程的总览 WIP 和未跟踪交接文件保留。五处源码/测试冲突保留双方逻辑：新增安全交付文案与主线搜索连接翻译并存，测试保留安全正文断言以及等待 trace 持久化再清理的修复；AgentCore、手机场景和模块图由合并后的源码重新生成。Mac `npm run build:desktop` 已完成并严格验签，来源指向正式主仓库，不依赖临时工作树。

Mac 发布已完成：完整备份包含 home 7,568 文件、生成图 20 文件、应用支持 33,758 文件、WebKit 19 文件、偏好文件及原应用。安装后的首启前比较，五项用户数据范围均为零新增、零删除、零改动；安装包与构建包可执行文件 SHA256 一致，严格签名校验通过。普通启动后 `/api/health` 返回修复版本 `34b5a4a37682`、原项目及原数据目录，原生日志为 `page-loaded`。33 段对话 / 752 条消息 / 6 个 Agent / 1 个项目 / 26 项成果 / 3 个连接 / 20 张原图，以及完整配置、原账户指纹均保留。首启变化已归类为运行文件、SQLite journal、派生索引、选中对话与修订号、WebKit 数据库；没有原文件丢失。私有备份及最终收据位于 `~/Library/Application Support/MeloDeviceBackups/adaptive-routing-mac-20261206-020416-axq1n_hs/mac-final-receipt.json`，安装日志 `.tmp/adaptive-release-20261206/mac-install.log`。

iPhone 68 Release 构建成功，实际签名身份及钥匙串访问组与 67 一致，包内共享资源与已推送提交一致。两份完整无线备份 1,074 文件 / 199,009,157 字节逐文件路径、大小及 SHA256 相同；安装前最新关键 JSON 未变且无活动任务。同 Bundle ID 原位安装一次成功，设备读回 0.7.24（68）；安装后首启前 1,054 个持久文件已回读校验，未发现未解释差异；19 段对话 / 233 条消息 / 6 个 Agent / 27 张原图均保留。普通启动成功，独立进程查询与新鲜场景回执确认 `rendered`、5 个模块且 `fallback=false`，没有发送新任务。首启后同样回读 1,054 个持久文件，原对话、消息、Agent、原图与草稿均保留。`composer-drafts` / `execution-records` 为等价 JSON；`preferences.searchedMessages` 的 74 项只是 `Set<String>` 编码顺序变化（`ios/Melo/AgentProfile.swift:143`），其他设置键值相同；新增 8 条生命周期事件及新鲜场景诊断均已分类，无未解释差异。私有证据入口 `.tmp/adaptive-phone-20261206-f6l4i619/release-verification.json`，完整备份位于 `~/Library/Application Support/MeloDeviceBackups/adaptive-routing-20261206-smsr2ue1/`。

本轮没有重跑回归、基准集成、模拟器或实际模型任务，也没有新增付费模型请求。安装、签名、首启和原数据保留已验证；这些证据不代替真实模型分工效果、回复耗时、长时间后台续行或全部系统权限的验收。此前 iPhone 后台分支属于另一项未合入修复，本批不宣称已解决所有切后台中断。
