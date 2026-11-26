# 独立实时语音连接与双重路由

2026-11-21，以 `2b1a1510` 为基准。用户选定双重路由（9/10）。另两个选项是所有话语均经主 Agent（7/10），以及先完成 OpenAI 再接入豆包（8/10）。

11 月 26 日更新：Mac 与 iPhone 开发版允许语音直接处理公共天气、短翻译、心算和普通常识。邮件、历史上下文、复杂任务和风险操作继续由聊天 Agent 接手。详见[天气直答的实现与验证](live-voice-weather-20261126.md)。

## 执行链和边界

Mac 的通话按钮通过 `desktop-ui/voiceCall.js:createVoiceCall`、`VoiceCallBridge.start` 启动原生音频。iPhone 从 `VoiceCallController.start` 进入同一 `SystemVoiceCallAudio`。原先转写完成后，Mac 的 `handleUtterance` 调用聊天控制器的 `handleSendMessage`，iPhone 的 `heard` 调用 `ChatStore.send`。二者均将任务交给当前聊天。现有的系统识别、朗读和 TTS 设置不提供实时模型委派。

新增设备本地的独立连接，按协议保存语音模型、端点、音色和钥匙串凭证。用户在设置中启用。只通过用户选择的语音连接传输通话音频。原生音频、网络回调、委派和播放按通话与话轮绑定。Melo 对完整话语独立判断，涉及执行、审批、外部资料、多步任务或意思不明确时交还聊天。两路同时委派只产生一个后端请求。语音模型只可请求主 Agent，不持有业务工具或审批权。

Mac 后端沿 `sendChatMessage → conversationConfig → turnModel` 解析当前对话，iPhone 沿 `ChatStore.send → LLMConnection.resolve` 解析。聊天记录仍归当前聊天；已有任务中的补充、停止和屏幕审批优先。取消、断线和过期回调必须在当前调用边界处理。检查到工具权限与各端持久化为止，供应商内部模型调度和真人声学效果只能分别以公开协议和独立实测验证。Android 当前没有同一原生通话入口。

## 协议依据

OpenAI GPT-Live 可以自主请求帮助。创建会话时省略 delegation 或传 null 表示由应用处理；responses 模式允许另选支持的后端模型。Melo 显式选择 client 模式，结合原始转写和本地聊天上下文调度任务。供应商事件带委派标识，不包含用户任务全文。[OpenAI 会话定义](https://developers.openai.com/api/reference/resources/live/methods/create) · [委派指南](https://developers.openai.com/api/docs/guides/live-delegation)

豆包 Seeduplex 的直连 WebSocket 使用自己的会话事件、鉴权、16 kHz 输入、24 kHz 输出及函数调用。只注册一个移交 Melo 的函数。其 RTC 产品另有外挂大模型的混合编排，两种接口的配置不可混用。[豆包原生协议](https://docs.volcengine.com/docs/doubao-voice/end-to-end-real-time-voice-full-duplex-version?lang=zh)

## 配置与行为

- Mac 在「系统 → 模型 → 实时语音 API」设置，iPhone 在「模型连接与 API Key → 实时语音 API」设置。设备默认选择 Melo 原有通话。每台设备分别记住两个供应商的地址、模型、音色和密钥；切换供应商后可切回，保存时密钥留空沿用。改变域名或端口须重新填写密钥。测试连接会等待服务确认创建会话，期间不开麦。
- 例如“讲个笑话”在 Melo 判断适合直接回答、供应商也没有请求移交时，保存双方文本并播放供应商原声。“回这封邮件”“把它发了”“证明这个结论”、需要最新数据或引用上文的请求均走原聊天，沿用既有固定模型或智能路由。供应商也可将本来允许直答的问候主动移交。收到工具授权时仍在屏幕上操作。外部 API 没有业务工具。
- 两端共用 `LiveVoiceHost`、`LiveVoiceSession` 和 `LiveVoiceRoute`。直答采用保守的社交话语识别、本机可用的 Apple 语义相似度和完整转写。意思不确定时交回 Agent。原始任务与历史在 Melo 保留，后端回答由原通话链路读出。可编辑的语音模型默认值只用于创建语音会话。
- 原生音频发送只在用户启用云连接后开始。每个话轮使用独立 WebSocket，按顺序缓冲收到的文字和 PCM，经判断后播放。OpenAI 在短暂静音且有完整句子后发出 `session.close`，等待 `session.closed`，期间的委派优先。豆包使用原生 `response.done`。语音连接拒绝、超时或缺少可播放结果时回到当前 Agent。通话关闭后废弃迟到的回调。
- Mac 通过 `POST /api/voice-call/exchange` 原子保存语音直答。并发重送同一话轮只落一次，冲突数据会被拒绝。iPhone 通过 `ChatStore.saveLiveExchange` 成对保存后安排同步。默认 Melo 仍使用原有通话链路；语音供应商账号与普通聊天账号分别配置。

## 验收

实现提交 `5404cefe`。验收使用隔离目录 `.tmp/voice-routing-20261121/` 与独立应用身份。

| 实际操作 | 结果与证据 |
| --- | --- |
| 两种原生 WebSocket 协议 | 本地服务核对选定模型、鉴权、音频分帧、委派、拒绝、取消和迟到事件。测试在本地判定和供应商判定两处分别否决直答，并检查交付次数。OpenAI 临近关闭时发出的委派仍拦截已缓冲的回答。见 `socket-last.log`。 |
| Mac 正常设置入口 | 在隔离的原生 WKWebView 中实点系统、模型与语音设置，输入测试密钥、保存、切换、留空再保存、退出并冷启动。原生窗口跟随网页所选语言。见 `mac-ui-proof.log`、`mac-cold-proof.log`。 |
| iPhone 设置与钥匙串 | 模拟器实际保存、切换、冷启动，点击测试连接。受测试 CA 信任的 TLS 服务收到一次正确鉴权、零音频帧、零不合法请求。见 `ui-wss.xcresult`、`ui-wss.receipt`。 |
| 聊天与审批 | 桌面通话、聊天控制器、直答存储定向 JS 共 54 项通过。已证明普通直答记录成对写入、重复事件去重、出现待审事项后转到常规会话且待审批记录仍在。见 `js-final.log`。 |
| 回归门禁 | 基线通话 35 项通过。首轮快速档扩大到全量，`run-FQEtaw` 有 5,215 项 JS 通过、1 项旧 Whisper 时间竞争失败。修正为实际收到转写 POST 后再触发取消，保留原 3 秒断言，定向 4 项通过。首轮 42 组 Swift 通过。 |
| 最终基准集成 | `npm test -- --base 2b1a1510`，`run-N8hQeB`，共 537.6 秒。JS 5,216/5,216，失败、取消、跳过均为 0，无隔离复测；42 组 Swift、Android JVM/Lint/Debug/Release、设置浏览器与生成检查均通过。独立的聊天模型与连接选择测试 10/10。 |
| 供应商与实体边界 | 查证 OpenAI 官方协议、豆包官方协议与 Python 示例。无凭证连接官方端点分别收到 HTTP 401、400，未上传音频。真实账号的权限、计费、当前地区可用性及人声、扬声器、蓝牙、弱网效果仍待实际通话。 |

待验收的下一层是用已开通对应服务的账号在实体 Mac/iPhone 进行录音、插话和实际网络往返计时。阶段内未触碰正式账号、会话数据与安装包。
