# 主路由分发与交付 · 2026-12-04

基线为 343fb1d1。普通聊天的入口经过桌面 chatExecutionRunner → invokeModelNode、手机 ChatStore → AgentLoop。两端用 internalRouting 的 catalog/start 创建岗位与子任务；桌面 runInternalMembers → runSubAgent，iPhone beginMember → scopedBody → finishJob。工具结果并入当轮 observations；候选由 goalCandidate → reviewGoal 对照原始目标验收，再经 finalize 或 AgentLoopOutcome 保存。续派复用岗位、子预算和上次交接；执行器仍负责请求权限、审批和副作用指纹。耗时随阶段进入执行记录。

覆盖普通文字提问、单成员交付、多步缺口、拒绝重派、用户补充、iPhone 挂起恢复。共享 JS 需重新生成移动包。边界为模型传输、工具执行器、执行场景与恢复游标；供应商延迟与实体设备体验需另测。专项语音、图像和用户指定团队使用各自入口。

## 行为与验证口径

- 主路由把独立的低风险解释、翻译或润色交给使用当前对话上下文和模型的无工具文字成员。消息形态不明确时沿用普通路由。独立验收仍比较用户原始要求。一次完整的只读任务以用户原目标原文分发，可交付的成员答案以草稿形式呈现并直接进入核验。中间交接、成员到限、证据不足、多个成员以及有副作用的操作保留既有处理。原生搜索的摘要仍须核对。
- 同一只读岗位每轮只开一个根任务；需要续派时引用最近交接并说明缺什么。对已经提交验收的答案，只有验收指出的外部缺口才能再开该成员，宿主使用缺口内容并拒绝重复补同一项。iPhone 的挂起游标带回成员交接。用户补充要求时，岗位权限从上一份目录收紧。
- 执行记录分别保存分发或续派及任务文字、成员阶段、独立验收的时间。明确的文字任务在本机分发，不另发路由模型请求。桌面与 iPhone 共用路由判断，Android 继续使用其现有交付宿主与同一份生成包。

桌面对照使用相同夹具、隔离数据目录，每次模型调用固定等待 150 ms。基线与改后各预热一次，再取五次中位数。天气读取和独立核验两组都各执行一次，总请求 5 → 4、端到端 792 → 652 ms。文字解释两组均为一次生成加一次核验，请求中系统提示、消息和工具 JSON 合计 61,305 → 11,902 字节，端到端 329 → 332 ms。计时与请求量见工作副本 `.tmp/router-delivery/{baseline,updated}.jsonl`。这组数字衡量宿主的调用开销。另用原有 Anthropic 连接在隔离环境发送同一条普通解释请求，新旧路径都未得到回答；服务端返回 HTTP 400 并报告余额不足，未取得可比较的真实模型延迟。未测实体设备。

iPhone 使用与桌面相同的检索完成条件决定成员答案能否直达验收。相同天气文字分别标为已读正文和搜索摘要时，只有正文进入直达流程。只有摘要时，主路由会收到带缺口的交接。验收开始、结束共享阶段 ID；复用旧裁决只记录结果。宿主回归还覆盖“白天已查、只缺夜间降雨”，确认第二次只读取夜间来源并沿用第一次的证据。

iPhone 两个专项 Swift 测试组 AgentLoopTests、ReplyLatencyTests 均通过，完整 App 的 iOS Simulator 无签名构建通过。工作副本下的 `.tmp/router-delivery/parity-swift.log` 与 `.tmp/router-delivery/verified-build.log` 保留回执。

仓库按全部本次改动选择的快速回归 `run-9KnJZ9` 通过。3,173 项 JavaScript 检查全部通过，42 组 Swift 通过，Android JVM、Lint、Debug、Release 和桌面设置浏览器验收通过。无隔离重试。完整回执在 `.tmp/test-runs/run-9KnJZ9/summary.json`。
