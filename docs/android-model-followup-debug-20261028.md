# Android 最新模型失败：本机记录核查与诊断修补（2026-10-28）

## 已证实的事实

用户要求直接读取 Fold6 最新会话。通过现有 ADB 5038 只读读取 Debug 数据；两份 SQLite 主文件/WAL 快照 quick_check 正常、文档 payload 哈希一致。随后读取匹配的本机 Trace，原始内容只保存在 Windows 任务目录的忽略 work/ 下，不入 Git、不上传服务商。

- 2026-10-28 19:01 Sydney：0.10.8 首条消息完成，模型返回文字，未使用 Tool。
- 19:04–19:05 Sydney：同会话第二条消息在模型阶段收到 HTTP 400；实际请求是 system/user/assistant/user，四条 content 均为 String，无 Attachment；没有 Tool Dispatch 或设备操作。
- 这两次请求均注册 13 Tools，Tool Schema 哈希一致。只能说明目录未丢失，不能据此判断供应商支持了每个字段。
- 用户上午截图对应的 11:34–11:36 Sydney 请求实际收到 HTTP 500，旧版 Trace 中保留了 Modal 的 `ServerDisconnectedError`。该次 stream=false；最新失败 stream=true，因此不能把二者归为同一个已定位原因。
- 0.10.8 对非 2xx 响应只保存 HTTP Status、可用 Request ID，明确丢弃错误正文；最新 400 没有服务端 error.code/param 可供回溯。当前没有证据证明 History 格式是根因，也没有证据表明最新请求进入了 Search / Phone Tool。

手机短暂断线后通过 Skill 的现有配对自动发现新 ADB Endpoint，未重新配对、未运行用户任务。最初查询 5037 时旧 ADB Server 被客户端版本差异触发重启，已向用户说明；后续仅用 Skill 路由到 5038。没有修改手机设置或安装覆盖。

## 本地修补与验证范围

非 2xx 错误正文最多读取 16 KiB，整体读取 Deadline 250 ms；慢响应、持续分片、无正文、超限和非 JSON 均保留原 HTTP 分类。UI 只显示白名单错误标识与受限 Protocol Parameter Path。为避免供应商只在 message 中解释原因时再次失去诊断，最多 2,000 字符的结构化 error.message 去除当前凭证后仅写入本地 Trace，再经过已有共享 Trace 脱敏；不保存整个原始正文，不进入 Chat Error / Scene / Message / 后续模型请求。已知 Modal 断连文本仅转换为固定代码。没有自动重发模型请求，没有改变现有 Loop 完成逻辑。

回归补充两层：JVM 实际 HTTP 多轮 SSE → Tool → Tool Result → Final，验证前文/工具配对；Native 从生产 Chat 入口先完成一条消息、再让 Follow-up 返回 400，验证 Tool Catalog、History、失败持久化、Trace 安全字段和零设备副作用。

Fixture 的 `unsupported_parameter / messages[1].content` 是刻意构造的测试响应，不是手机真实 400 的服务端原因。

- JVM：205/205 通过，Debug / AndroidTest APK 构建通过。
- Native API 36 Emulator：生产 Chat / Native Flow 8/8 通过，包含同会话 Follow-up HTTP 400、安全诊断与仅本地 Trace 详细原因。Emulator 已关闭，没有操作 Fold6。
- 同范围快速档 `run-SZ1Jty` 通过：文档链接、Android JVM / Lint / Debug / Release、选中的 11 项 JS 均通过，未发生超时隔离复测。仅证明显式任务范围；未跑本批集成或完整发布 Gate，未推送、未发布。不能把 Fixture 通过称为真实服务或手机完整任务通过。
- 首次慢分片 Fixture 失败：MockWebServer QueueDispatcher 同时限速请求上传，测试测到了错误阶段。改为 dispatch 收完整请求后返回限速响应，保留 Deadline/HTTP/单次请求断言后通过；失败日志保留在本机。
- 首次 Native 回归失败：Emulator 测试未配置 Search Backend，实际目录没有 web_search，目录断言准确报错。补齐隔离 HTTP Backend 配置，保留原目录/History/Trace/零设备动作断言；不把 Fixture 配置遗漏当成已证明的产品根因。
- 第二次 Native 回归失败：测试遍历到旧 Trace Fixture 预置的空 manifest。限定只检查本测试新产生的 Trace；原有实际内容和安全性断言保留，并补充详细错误仅存在 Trace、不进入对话/Scene 的断言。

人工授权的现有 Proxy Key 合成多轮实网验证被自动审批以 `blocked by policy` 拒绝，没有提供具体原因；未执行该请求，未绕过。不能用本地 Fixture 宣称当前 Modal 已恢复或 400 根因已经修复。下一步需要真实响应中安全的 code/param，或在获准后用不含私人聊天的合成多轮请求复现。

本阶段不发布新 Release、不移动 0.10.8 Tag。原始 DB / Trace / Key 均不进入本文件或 Git；仅此事实摘要可提交。
