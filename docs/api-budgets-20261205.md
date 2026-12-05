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

实现与验证完成，源码位于隔离分支 `codex/api-budgets-20261205`。共享规则检查点 `bdf2d294`；平台接入提交 `0cc346e6`。未合并、未推送、未安装。

## 接入复核追加边界
额度异常沿 `invokeModelNode` 到 finalize：禁止因检查失败当作完成、禁止耗尽后另发付费收尾；保留工具回执并标记未完成。iPhone `AgentLoop.saveBoundary` → `ChatStore.pauseReply(automatic:false)` 保存游标；继续需用户调整额度后手动恢复。整轮 TaskLocal 连接和任务标识覆盖压缩、图片与成员；Android独立设备任务使用同一额度任务上下文。`usage.js` 聚合优先使用请求时连接价格快照，不跨币种相加。诊断将本机额度与服务商余额、网络错误分开。
追加范围证据 `../scope-followup.txt`。取消记账失败保留未决预留，不覆盖原取消异常；后续金额准入仍保守阻止。

## 设置与行为

- 桌面：系统 → 模型连接 → 编辑 → 用量与预算。日/月金额、任务金额、Token、请求次数、语音时长可分别限制；空白不限，0 阻止新请求。按所选时区重置日/月统计。iPhone 模型连接和 Mac/iPhone 实时语音设置有同名入口；Android 在连接编辑中设置。
- 价格按连接与任意模型 ID 保存，可编辑普通输入、输出、缓存读写、语音分钟、图片、请求单价。其他计费单位可通过配置 JSON 添加；没有任何品牌/模型白名单控制计价。原有用户填写的 `modelPricing` 在新连接价格缺失时仍沿用，历史请求保存自己的价格快照。
- 金额和 Token 限制需要配置每次调用预留；请求准入在实际网络发送之前持久化。成员、检查、压缩等走同一底层传输。并发请求共享本机账本，结算幂等。重试是另一次可能收费的请求，单独记账。
- 实时语音另有单次时长预留，到线断开；协议 JSON 的 usage 事件可以声明任意 meter 路径、累计/增量与去重 ID。没有回执的计量仍为未知，通话本机时长单独记录。
- 未知用量、取消或重启遗留预留不会自动归零。查看用量 → 核对未知用量，输入核实后的金额/计量并明确确认；保留原回执，运行中的记录不允许覆盖。
- 额度耗尽后桌面停止后续付费核验/收尾，保留已有工具回执并标记未完成；iPhone 保存游标，调整额度后手动继续。没有声称取消后供应商不收费。

## 官方账单能力

桌面连接的「供应商账单与官方限额」使用声明式 HTTPS 连接器。现带 OpenAI 管理接口、Claude 成本分析、DeepSeek 余额示例；它们只是可编辑数据，新增服务商用同一 schema，无须改执行代码。能力包括 costs / balance / projects / limits / setLimit；没有配置的能力不展示成可用。

管理凭证单独保存，普通推理密钥不会自动用于管理接口。更新官方限额需用户在设置界面确认，额度单位遵循接口（例如最小货币单位），不自动推断换算。只显示映射的非敏感字段；分页未完明确标记。官方结果与 Melo 估算并列，不能重复累计。

模板依据（2026-12-05）：[OpenAI spend limits](https://developers.openai.com/api/docs/guides/spend-limits)、[Claude usage/cost analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api)、[DeepSeek balance](https://api-docs.deepseek.com/api/get-user-balance)。模板和权限仍以供应商实际响应为准；本轮没有调用用户的真实管理接口。

## 限制与未覆盖

- 本机预算只控制通过这台设备 Melo 发出的调用；不会合并其他软件/其他设备的使用。跨设备采用分配份额，不能用聊天同步冒充原子共享扣费。
- 预留是估算，正在执行的请求、服务端延迟或超预留仍可能超额。精确账号总额必须以官方账单和供应商实际支持的限额为准；Melo 不承诺绝对不多扣费。
- 官方查询/写限额入口当前在桌面；iPhone/Android 提供本机额度与用量，不伪造供应商管理功能。未实测真实供应商管理权限、付费语音/模型和实体手机。
- 本机账本仅保存用量/价格/任务标识，不保存 API key。Node 使用单后端原子替换，Swift/Kotlin 使用本机锁和原子文件。损坏或容量不足时阻止准入，不静默清空账本。
- Native 共享核心的本机账本 JSON 上限独立为 64 MB，其他模型/工具协议仍为 2 MB；达到本机存储边界时需维护账本，不能默认为无限增长。

## 已执行验证

- 规则/账本/诊断/汇总：纯规则 9 项，账本 7 项，汇总与诊断定向通过；包含并发、0 额度零发送、取消、旧价格兼容、币种隔离、人工核对和大账本独立边界。
- 桌面真实后端 + Playwright：任意新模型、10.25 小数保存、密钥保留、0 额度不发送、英文提示、780×560 滚动、重开保留；`.tmp/usage-budget-ui/`。
- 真实任务图：额度耗尽后无额外模型核验/收尾请求，已执行工具回执保留；`../loop-ui-followup.log`。
- iPhone 隔离模拟器：原生预算小数保存和重开通过，`../budget-ui-2.xcresult`；初次夹具缺必填连接字段失败已修正，未更改校验。持续标签修正后 `../budget-ui-3.xcresult` 再次通过，并已查看最终截图。
- 原生网络与实时语音协议定向通过；Mac 全量原生源码编译 `../mac-compile-2.log` 通过，未安装正式应用。
- 初次整批 `run-L9lDlL` 为红：5 失败、1 跳过。补齐隔离环境 PDF 依赖、模型资产、桌宠资产，修正结算异常覆盖取消和本机额度误诊网络；最终整批结果另行补记。

## 回归发现的会话退出时序
`pdfTool.run(write)` → 专用 `pdfSession.close` → CLI close 回执早于 cliDaemon 退出 → 测试立即扫描发现残留。受影响共享入口为 `playwrightFetcher.createPlaywrightSession.close`；按精确会话名称和当前 uid 等待退出，排除其他浏览器会话。边界止于进程表与既有 PDF 并发渲染验收，不改变输出内容或放宽测试。范围 `../scope-pdf-cleanup.txt`。

币种传播复核：连接价格快照 → `summarizePricedUsage` → 成员成本/历次任务/交接面板统一显示回执币种，混合币种不相加；范围 `../scope-currency-ui.txt`。兼容直接传入的无预算临时连接，同时拒绝预算连接变更凭证或删除后的旧请求快照。

中间整批 `run-DtwiKp`：5330 JS，5328 通过、2 失败、0 跳过；43 组 Swift 和 Android 均通过。两项真实失败分别完成连接兼容修复与关闭等待，定向通过；`run-Lw1JTh` 在共享渲染预检即停止，已将币种格式函数放入两端共同打包的 `format.js` 并重建资源。最终整批 `run-1MgKB0` 进行中。

`run-xDsPZL` 全范围快速档通过：5335 JS、43 组 Swift、Android 和设置浏览器验收全绿。末次边界复核补充语音预留为 0 的行为：0 缓存/待机用量不能触发误挂断，只有实际正用量才触发零额度停止；正额度到线停止。用 `UsageBudgetTests` 覆盖实际会话调用的同一判定函数，继续验证最终提交树。

## 最终交付与验收

最终代码树快速档：`.tmp/test-runs/run-Un1pa5/summary.json`，251.3 秒；5335 JS 全部通过、0 失败、0 跳过，无隔离重试；43 组 Swift 回归、Android JVM/Lint/Debug/Release、设置浏览器验收及生成资源检查全部通过。上一轮 `run-6aXkKj` 同样全绿。历史金额核对补充保留原币种，纯规则再次验证。

Mac 当前原生源码编译 `../mac-final-compile.log` 通过；实时语音零用量停止边界与任意协议路由 `../voice-zero-final.log` 通过。iPhone 设置交互 `../budget-ui-3.xcresult` 通过并已查看截图；实体手机与真实付费 API/账单权限未测试。模拟器已关闭，正式用户应用与账号数据未改。

合并/推送尚未执行；实际合并前必须对当时 master 重新跑基准集成，不能把本分支快速档当作未来共享树验证。官方管理入口目前在桌面；手机使用本机预算。已知容量与并发边界见上文，不承诺全账号统一硬扣费上限。

## 合并主线与推送（2026-12-05）

用户明确授权本批合入 master 并推送 GitHub；Mac 与 iPhone 覆盖安装等晚上用户回来再开始。本次在独立树整合主线 `04aec6cd`，保留人物素材及 iOS build 65。只有 `PROGRESS.md` 的并列新增条目冲突，均保留，产品代码自动合并。共享树其他线程的总览 WIP 单独保留。

验证基准为本批开始前 `504dea7f`，先 `npm run test:plan -- --base 504dea7f`，再集成档 `npm test -- --base 504dea7f`；执行链路及审计边界沿用本文，无新增行为改动。整合范围见 `../merge-scope.txt`，结果待补。

权限恢复后继续：先前 `run-9tz18l` 在系统文件打开阻塞时主动停止，不能记作通过。最新远端 `042b45f4` 的人物阅读状态改动已整合，`ChatStore.swift` 自动合并后保留预算和 30 秒姿势逻辑；`PROGRESS.md` 仍只合并并列条目。用户现已明确授权两端覆盖；本次 iPhone 沿用 0.7.24、构建号递增为 66。

发布链路：本批基准集成 → 隔离树提交 → master 快进与远端 SHA 回读 → 私有 Mac 用户数据和应用备份 → `release:verify` 全部前置检查通过才安装 → 正式启动与原数据核对。iPhone：CoreDevice 实际连接 → 完整容器双份备份、逐文件哈希核对 → 同 bundle/team/钥匙串组签名 → 原位安装 → 安装后与首启后回读。真实付费请求和长后台任务本轮不作已验声明；覆盖安装不删除用户数据。

最终整合树基准集成 `run-baqiu9` 全绿：5335/5335 JS，0 失败、取消、跳过；43 组 Swift、Android JVM/Lint/Debug/Release、设置浏览器及全部资源预检通过。主线的 30 秒人物姿势与本批预算上下文自动合并后已纳入本次回归。此后仅补交付记录。Mac 7567 文件私有备份与源逐文件一致；iPhone 完整备份因 `scene-health.json` 受设备保护未完成，已请求解锁，在补齐前不安装手机。
