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

Fold6 经现有 ADB 5038 连接。已打开 Melo，随后手机自动锁屏；操作系统 Keyguard 阻止继续 UI 设置，已请求用户解锁。当前尚未新增/选中 Bedrock 连接，不能宣称手机已切换，也没有为此安装 APK 或修改应用数据库。

解锁后通过现有设置保存本地 Keystore 凭证并设为默认，核对当前 Chat 没有旧 Model / Connection Override，发送不含私人内容的连接测试。现有最近 Chat 继承全局连接、Agent 未固定模型，Smart Routing 未配置；需保存后复核实际手机状态。原 Modal 连接保留，不删除历史或改动 Search 设置。

此次为配置任务，不改 Loop / Adapter，不为此重复产品完整 Gate。文档单独执行 task plan 与同范围 Gate；手机切换待解锁。
