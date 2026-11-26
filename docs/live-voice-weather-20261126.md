# 放宽语音直答范围

基准 `087ba84d`。用户已选双重路由，并指定天气等独立问题由语音侧处理，涉及邮件、前文和高风险内容仍由当前聊天 Agent 接手。

## 执行链与验收边界

Mac 从 `desktop-ui/voiceCall.js` 的通话配置与 `VoiceCallBridge.start` 进入，iPhone 从 `VoiceCallController.heard` 进入。两端的 `LiveVoiceHost.resolve` 依据完整转写、待审批状态及本轮权限分流。自足的常识、翻译、算术使用已有音频会话；简单天气只允许以城市名查询公共地理编码、以坐标查询当地预报。缺城市可在本次通话追问。拿到实况或指定日期的数据后，通过新建、隔离的语音会话播报，丢弃此前的推测音频。供应商再次要求移交、查询失败、地点不明确时交回 `handleSendMessage` 或 `ChatStore.send`。挂断、换话轮或撤销权限应废弃在途结果。账号、工具授权与聊天双端持久化沿用现有路径。

检查范围包括共享 Swift 路由、HTTP 数据验证、供应商消息、两端权限接入、取消和去重。复用既有的保存回执与审批框；Android 尚无此原生通话入口。公共预报实测、协议夹具、真实账号麦克风通话分开记录。

## 用户能直接问什么

- “墨尔本明天会下雨吗”、“weather in Paris right now”依据当前实况或城市当地今天、明天、后天的逐日预报回答。日预报说明最低和最高温、最高降水概率。没说城市时只追问城市，同一通话内保留这个问题 45 秒。逐小时、更远的日期、地点有歧义或需要日历的查询交给聊天 Agent。
- “2.5 times 4”、“把 hello 翻成中文”、“为什么天空是蓝色的”走普通语音直答。根据上一段翻译、回复邮件、下单、诊疗、危险天气预警等请求经聊天 Agent 和既有审批。
- 天气查询只用公开城市和预报坐标。电脑检查当前 Agent 的联网权限，手机检查本机 Agent 的联网权限、联网搜索开关与待审批状态。挂断、打断、换聊天会废弃在途结果。
- 使用原话的语音会话和用于播报的会话均可要求移交。预报的播报内容与已验证文本不一致时，仅用系统语音读出已验证文本。明确移交、查询失败、服务报错仍回到聊天流程。

## 协议与实测

- 预报与地名分别使用 [Open-Meteo Forecast](https://open-meteo.com/en/docs) 与 [Geocoding](https://open-meteo.com/en/docs/geocoding-api)。2026-11-26 实际运行 Mac/iPhone 共用的生产查询，墨尔本次日返回 2026-11-27、阵雨、19–23°C、最高降水概率 96%。当次预报会更新。
- 语音衔接采用 [OpenAI Live 的外部结果播报](https://developers.openai.com/api/docs/guides/live-delegation) 和[豆包实时语音的文本播报](https://docs.volcengine.com/docs/doubao-voice/end-to-end-real-time-voice-full-duplex-version?lang=zh)。两种 WebSocket 协议使用本地夹具接收真实查询结果并返回音频。真实付费供应商、实体麦克风和扬声器仍需设备验收。

## 本地验收回执

实现提交 `c0d81914`。最终快速档 `run-OAv4zK` 的 5,217 项 JS 测试和 42 组 Swift 测试全部通过，未跳过、未隔离复测 JS；设置页浏览器验收通过。首次预跑因隔离目录缺少桌宠素材路径而中断，最终使用现有完整素材路径从头执行。Mac 开发构建及签名校验通过，iOS Simulator 构建通过。最终 Swift 语音套件同时覆盖原话委派、播报委派、近期与过期实况、错误播报改用本机朗读、撤销权限与取消。两个协议使用真实预报的独立探针均返回有效 WAV。未发布或覆盖安装。

本地日志位于本工作树的 `.tmp/test-runs/run-OAv4zK/summary.json` 和 `.tmp/voice-weather/`（`probe.log`、`target-final.log`、`mac-final.log`、`ios-final.log`）。
