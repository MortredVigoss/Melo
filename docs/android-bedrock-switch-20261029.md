# Fold6 切换 Bedrock Claude Opus 5.5（2026-10-29）

用户明确要求把当前模型调用切到 Claude Opus 5.5，并已有 Bedrock API Key。沿用之前指定的 us-west-2 和原本地凭证文件；不在源代码、命令参数、终端输出或 Git 中保存 Key。

## 已验证的连接

- Endpoint：`https://bedrock-runtime.us-west-2.amazonaws.com/anthropic/v1/messages`
- Model ID：`us.anthropic.claude-opus-5-5`
- Protocol：`anthropic`；既有 Adapter 使用 `x-api-key` 与 `anthropic-version`。
- AWS 官方 Model Card 确认 Opus 5.5 支持 Messages API，us-west-2 需使用 Geo 或 Global Inference ID：[官方说明](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-5.html)。既有 Emulator 真实调用也用相同连接。

## 本轮真实 API 验证

凭证仅在进程内读取，去除文件中显示名称前缀，不打印正文；仅发送新的合成测试输入，没有发送私人 Chat / Trace。

- 最小请求 HTTP 200，返回模型 `claude-opus-5-5`，end_turn，1.787 秒。
- 当前共享 Core 的 13 个 Tool Schema，转换为 Anthropic 原生格式；user/assistant/user 多轮前文请求 HTTP 200 / tool_use，2.091 秒，选择 web_search。
- 不执行实际 Search 或设备操作；合成 Tool Result 回填时完整保留服务返回的 Assistant Content（含绑定的 opaque block）。下一次请求 HTTP 200 / end_turn，1.949 秒。
- 两轮均 stream=false；这只验证真实多轮 Tool Transport，不等于真实 Search Backend、Navigation、手机任务或 Streaming 的本轮验收。
- 本机脱敏指标：`.tmp/bedrock-switch-20261029/synthetic-tool-roundtrip.json`。原始模型 Content 未落盘。

## 手机配置状态

Fold6 经现有 ADB 5038 连接。用户两次解锁后，通过现有 Melo 设置页新增并保存连接，Key 进入既有本地 Keystore；没有直接修改应用数据库，也没有安装 APK。

- 手机内“发送测试请求”成功，UI 明确显示服务返回模型 `claude-opus-5-5`，使用 stream=true。
- 保存后只读 DB 快照核对：Bedrock 连接为 active，Protocol anthropic，stream=true，Context 400000（当前 App 可配置上限）。这不声称供应商模型容量只有 400000。
- 当前新 Chat 没有 Connection / Model / Mode Override，显示 `us.anthropic.claude-opus-5-5`；Agent 没有固定旧模型，Smart Routing 未配置。
- 原 Modal 连接保留且不是 active；没有删除历史或改动 Search 设置。旧 Chat 如果显式固定旧 Connection，仍保留其独立选择。
- 原输入法处理 ADB 字符时丢弃标点，填写公开字段核对失败，未保存错误值；临时改用系统 Samsung 输入法后各字段精确核对通过。Key 通过 stdin 进入已确认的掩码字段，没有进入主机命令参数或 Clipboard。
- 为避免自动锁屏，配置期间临时启用充电保持亮屏；完成后已读回确认原输入法与保持亮屏设置均恢复。

此次为配置任务，不改 Loop / Adapter，不为此重复产品完整 Gate。文档单独执行 task plan 与同范围 Gate；API 与手机连接验收均通过，不延伸成真实餐厅 Research / Navigation 全任务验收。
