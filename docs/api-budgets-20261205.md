# API 用量与预算 · 2026-12-05

用户已选定并授权统一连接预算方案。基准 `504dea7f`；隔离分支 `codex/api-budgets-20261205`。不以品牌或模型名决定是否启用；价格、计费单位、官方接口能力均为可编辑数据。既有账号、价格和连接保留。未授权本轮安装或推送。

## 修改前执行链与边界

- 桌面：`llmConnections.js:editLlmConnection/handleLlmConnection` → `domainRoutes.js` 本机写鉴权 → `llmConnections.js:saveLlmProfile` → `withConfigLock/saveConfig` 原子配置。公开投影 `publicLlmConnections` 不含密钥。新增预算随独立连接保存，既有 `modelPricing` 不删除。
- 请求：聊天、成员、核验、压缩、连接探针 → `openai.js:createOpenAICompatibleReplyInternal` → 各协议请求 → `onModelMetadata` → 回执。现有 catch 向调用方传播；新增准入在网络前，成功/失败/取消均结算，不能依赖 `finalizeNode` 才记账。`requestContext` 捕获 home、runId；同 home 的并发请求共用账本。
- iPhone：`LLMConnections.swift` Keychain 连接 → `Network.post/streamPost` → URLSession → `ModelStreamDecoder` → Agent 循环。与桌面共用预算规则；原子本机账本与连接额度独立于聊天记录。异常沿原模型错误通道交付，不重发失败副作用。
- 原生通话：Mac/iPhone `DirectVoiceController` → `DirectVoiceSession` → `RealtimeVoiceProtocol` WebSocket JSON PCM16 → 音频/事件。新增声明式用量映射、时长预留与到线终止；凭证仍是设备 Keychain，不走浏览器或模型上下文。
- Android：`ModelClient.reply` → OkHttp → stream/JSON decoder；共用 Core 规则，设备本机配额不可冒充全账号共享额度。跨设备默认明确分配设备份额，不能用异步聊天同步保证原子扣费。
- 官方查询：用户保存的能力描述 → 独立管理凭证 → 有界 HTTPS 请求（禁止跳转）→ 仅投影费用/项目/额度字段。官方已记账金额与 Melo 估价并列，不能相加重复记费。普通推理 key 不自动提升为管理 key；不支持的官方能力明确显示。

覆盖：配置保存/冲突/密钥保留、并发准入/结算/未知用量、重试/取消、UTC/指定时区周期、价格快照、相同模型不同连接、请求上限/金额/token/语音时长、预算恢复入口与界面。执行中的请求可有服务端延迟或超额，Melo 只保证本机新请求准入；未知费用保守阻断金额预算，不能显示为免费。

停止：到账本原子持久化、现有 Agent 异常交付边界、平台请求传输与共享 Core conformance。第三方计费内部及用户其他软件不在本机限额控制内；真实付费 API、账单权限及实体设备需单独实测，离线夹具不冒充实测。没有官方接口的项目/日限额只能控制台管理，Melo 不伪造写入。

## 验证计划与证据

初始范围：`.tmp/api-budgets-20261205/initial-scope.txt`。改动公共请求/共享核心会按既有门禁扩大；实现期间先跑新增纯规则和接入定向测试，稳定批次执行本任务全部文件的快速档。只有实际合并前再跑基准集成一次。必须包含并发超卖、取消底层调用计数、未知不为零、重复结算、重启未决、价格改动不追改历史、官方成本不双计、任意新品牌配置、旧连接迁移。

## 状态

链路与边界已核对，开始实现；尚未完成产品验收。

## 接入复核追加边界
额度异常沿 `invokeModelNode` 到 finalize：禁止因检查失败当作完成、禁止耗尽后另发付费收尾；保留工具回执并标记未完成。iPhone `AgentLoop.saveBoundary` → `ChatStore.pauseReply(automatic:false)` 保存游标；继续需用户调整额度后手动恢复。整轮 TaskLocal 连接和任务标识覆盖压缩、图片与成员；Android独立设备任务使用同一额度任务上下文。`usage.js` 聚合优先使用请求时连接价格快照，不跨币种相加。诊断将本机额度与服务商余额、网络错误分开。
追加范围证据 `../scope-followup.txt`。取消记账失败保留未决预留，不覆盖原取消异常；后续金额准入仍保守阻止。
