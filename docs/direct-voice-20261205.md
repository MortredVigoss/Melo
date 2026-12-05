# 现有通话按钮直连实时语音模型

2026-12-05；入口修正 `884e900d`，刷新去重 `cbaf886a`；整批基准 `123e5858`，工作分支 `codex/direct-voice-20261205`，隔离工作副本 `.tmp/direct-voice-20261205/tree`。

## 用户决定与问题

用户最新纠正：输入框旁已经有通话按钮，直接改造其链路；只接 GPT-Live / 豆包这类实时语音模型，独立配置 API，没有对应 API 就不能通话。前一版按较早答复增加了独立页面；本次已移除 Mac 独立通话窗口、iPhone 独立通话页和 History 新入口，保留原按钮、原面板与既有语音 API 设置。

旧链路是 `VoiceCall / SystemVoiceCallAudio` 系统转写 → `LiveVoiceHost` 按句连接或普通 Agent → 缓冲整句回答 → 朗读。停顿判定和整段缓冲增加延迟。当前链路改为一次通话持续一条 WebSocket，麦克风 PCM 直接上传，收到音频块就排入播放器，不等待系统转写或整段文本。字幕只显示在原面板，不提交聊天或执行任务。原“说完后等待”设置不再适用于模型直连，已从生产通话面板移除。

## 执行链路与状态边界

| 路径 | 文件、函数与最终结果 |
| --- | --- |
| Mac 入口 | `desktop-ui/features/chat/controller.js:chatActions[toggle-voice-call]` → `voiceCall.js:createDirectVoiceCall.start/end`；停止听写 / 普通朗读后发 `callStart {direct:true,sessionID,language}`。旧壳缺少 `meloDirectVoiceAvailable` 时提示更新，不启动旧级联。 |
| Mac 原生桥 | `desktop-app/main.swift:userContentController` 核对主框架、本地 HTTP 主机与端口，只接收 start/end/mute/interrupt/settings → `VoiceCallBridge.handle` → `DirectVoiceController`。状态携 sessionID 经 `melo-voice-call` 返回原面板；不接收旧播放 / Agent / 天气路由动作。 |
| iPhone 入口 | `ContentView.swift:ChatView` 原 waveform 按钮启动 / 挂断 `DirectVoiceController`，原 `voiceCallPanel` 显示状态、最后两条字幕、静音、打断和配置。听写与通话互斥。切对话、打开历史 / 设置、离开页面或切后台时释放连接。History 不增加入口。 |
| 配置与权限 | `DirectVoiceController.start` → `LiveVoiceProfiles.load/validated`，成功后才 `SystemVoiceCallAudio.startDirect/requestMicrophone/begin`。无配置显示“请先配置实时语音 API”，不申请麦克风 / 系统语音识别、不连接普通聊天。`LiveVoiceSettings` 复用已有 Keychain；留空保留原密钥，更换主机 / 端口要求新密钥。system 选择显示“暂未启用”，不会降级成级联。 |
| 音频上传 | 麦克风就绪 → `DirectVoiceSession.start` 建会话；供应商确认前丢弃 PCM，确认后 `VoiceCallTapState.consume` 转 16 kHz、按 640-byte / 20 ms 帧顺序发送。单连接支持多轮。|
| 回放与字幕 | `LiveVoiceWire.directEvent` 解码事件 → `SystemVoiceCallAudio.playDirectPCM` 持续转换 / 分块播放（OpenAI 16 kHz、豆包 24 kHz）。`DirectVoiceController.append` 保留最多 60 段、每段最多 4000 字内存字幕；Mac 最多传 6 条、两端只显示最后两条。音频不落盘。音频分块不触发 UI 发布；播放开始 / 停止和字幕变化才更新原面板。 |
| 静音与插话 | 原静音按钮同时控制采集、清空待传 PCM、发供应商 mute/unmute。语音活动 / 供应商插话清空本机播放；手动打断丢弃该段后续输出，下一次用户开口再接收。半双工提示保持。 |
| 普通聊天隔离 | `createDirectVoiceCall` 不提供 Agent observer、sendTurn 或语音消息写入。旧 utterance 事件被忽略；键盘草稿 / 图片任务保持。通话期间普通聊天自动朗读暂停，iPhone 复用 `LocalDeviceServices.callActive`，Mac 在已有流式朗读调用点检查通话状态。审批仍只能在原屏幕确认。 |
| 关闭与异常 | `DirectVoiceController.end/fail` 取消音频回调、WebSocket 和任务；generation/sessionID 隔离旧回调。握手 8 秒超时、输入积压 1 秒、输出积压 10 秒、无效音频 / 断网均失败退出。界面允许从原按钮重试 / 改配置；不回退普通 Agent。JS 的 5 秒启动看门狗在原生开始回执后取消，不把等待系统权限误判为超时。 |

共享状态只有本设备语音配置 / 钥匙串、临时通话对象和界面通话状态；无新持久化消息、无普通连接变更，不改 `MELO_HOME` 中用户账号 / 对话 / 图片 / Agent / 记忆，不改同步 v1 或 shared/protocol。配置错误捕获到原面板；网络错误收敛为可重试提示。供应商工具委派只回复无工具说明，不进入 Melo Agent 或审批执行。

## 审计范围与停止条件

覆盖上述文件及 `LiveVoiceSession.swift`、`LiveVoiceWire.swift`、`SystemVoiceCallAudio.swift`、`LiveVoiceSettings.swift`、`HistoryView.swift`、两端翻译表、生成的 Scene 与 Localizable；检查普通聊天 / TTS 接点、来源校验、API 与权限先后、双协议、背压、取消、迟到事件、上下文切换、草稿与审批隔离。原级联模块离线回归保留，但正常按钮不再使用它；控制器集成用例随新行为重写，保留草稿、审批、无对话、挂断后普通发送边界，未通过删测试或削弱断言降数。

停止于供应商 WebSocket 与 Apple 音频 API；真实模型账号权限、公网首音延迟、真人麦克风、扬声器 / 耳机 / 蓝牙回声消除仍需要实际设备通话。iPhone 当前是前台通话，切后台明确挂断，未做后台音频持续通话。Android 没有本次对应原生入口，本轮不改 Android 或共享协议。工具上限、压缩、预算、审批执行不进入新路径，保留既有测试；字幕无法启动这些操作。

官方协议依据：[OpenAI WebSocket](https://developers.openai.com/api/reference/resources/live/primary-websocket)、[Doubao Seeduplex](https://docs.volcengine.com/docs/doubao-voice/end-to-end-real-time-voice-full-duplex-version?lang=zh)。已核对持续会话、音频帧与静音事件；豆包官方 PDF 保存在专项目录。

## 当前验收记录

证据根目录 `.tmp/direct-voice-20261205/`，均来自隔离工作副本 / QA 应用 / 专用模拟器，不是正式安装或付费服务回执。

- `existing-entry-focused-final.log`：桌面聊天 / 语音 / 翻译 65/65；另补启动超时 / 旧 session / 已取消计时器与英文按钮用例，由最终快速档统一验证。
- `existing-entry-boundaries.log`：语音模块 30/30，含新直连超时与迟到事件边界。首次定向 2 项失败来自动作注册和旧 native callMark 接线断言；已按新入口与仅直连的原生白名单更新，同范围通过。
- `existing-entry-mac-compile.log`：实际桌面原生壳编译成功。Mac QA 从正常主界面原通话按钮实点，原面板显示英文未配置提示，打开既有 API 设置、选择 GPT-Live、空 Key 保存被阻止、关闭返回；无通话页、无权限弹窗。实看发现旧按钮文字漏译，已修复并补英文标签测试，最终 Mac 原按钮实点与截图再次确认显示 Call。
- `existing-entry-ui.xcresult` / `.log`：iPhone 原按钮、原面板、空 API 阻止、配置返回重试、无新增 History 入口，共 2 项原生 UI 测试通过。截图在 `existing-entry-ui-images/`，已检查原按钮仍在听写旁边，未创建通话页。
- `direct-boundaries.log` 及最终 Swift gate：真实 loopback WebSocket 对两家协议各验证多轮复用一会话、无 response.done 仍已返回首段音频、静音 / 未就绪 / 关闭 / 错误后计数不再上传、无效音频与断线不续播、超时 / 背压失败。夹具不代表真实供应商延迟。
- 快速档 `tree/.tmp/test-runs/run-jtM2Nu/summary.json`：223/633 个 JS 文件、1613/1613 项，零失败 / 取消 / 跳过，42 Swift、Android JVM/Lint/Debug/Release 及设置浏览器通过，177.4 秒；副本 `existing-entry-quick-summary.json`。
- `existing-entry-audit/diff.json`：相对同日 master 基准，20 条规则全部零新增。基准集成 `tree/.tmp/test-runs/run-vE3DKX/summary.json`（`--base 123e5858`）：633/633 个 JS 文件、5305/5305 项，零失败 / 取消 / 跳过，无隔离复测；42 Swift、Android 与设置浏览器全部通过，229.1 秒。该档对应 `884e900d`，后续原生刷新去重单独验证，边界见末段。

## 前一版记录与交付边界

前一页面实现提交 `378c42db`、说明 `6d4d47ca`；快速 run-AX1uTF（1610 JS）和集成 run-WfN8fB（5302 JS）及 native UI 均是旧页面的历史证据。首次依赖构建、共享 Scene manifest 过期和缺 JAVA_HOME 的失败详情保存在对应日志；修正依赖或生成物后通过，未绕过门禁。当前入口以本次纠正回执为准。

使用方式：仍点输入框旁的「通话」。缺 API 时在原面板点「配置语音 API」，选择 GPT-Live / 豆包并填写其语音服务密钥；豆包还需音色 ID。保存后再次点原通话按钮开始，接通后连续说话；同一按钮挂断。设备配置不借用普通聊天 API，也不会在失败时换用普通聊天。

尚未合入 master、未推送、未覆盖安装；正式账号和数据没有参与。真实通话速度与声学需配置对应服务后另验，不承诺未测得的公网延迟。覆盖安装须按总览逐次确认要求执行。

最终复核发现原生 onChange 曾随每段 PCM 重复触发：在 `884e900d` 后补去重，音频事件直接回放返回，播放回调只在 playing 值改变时发布。此小修不改变协议、JS 或消息字段，单独补 Mac 编译、iPhone UI 与任务范围快速档；不重复全仓。前一基准集成的 JS / 共享协议覆盖仍有效，后续真正合入 master 前须以最终提交再做基准集成。

最终去重源码验收：`existing-entry-mac-final-compile.log` 编译通过；`existing-entry-ui-final.xcresult` 两项原生 UI 再次通过；快速档 `tree/.tmp/test-runs/run-E1khVI/summary.json`：223/633 个 JS 文件、1613/1613 项，零失败 / 取消 / 跳过，42 Swift、Android 四项及设置浏览器均过，172.7 秒；副本 `existing-entry-final-quick-summary.json`。最终隔离 QA 包已更新原生二进制并签名，未启动真实通话。QA 应用已退出、端口 53145 无监听，专用模拟器 Shutdown。

依开发规范 §6，将超过 500 行的 PROGRESS 旧条目归档到 `docs/handoffs/progress-archive-20261205.md`，原文仅调整相对链接与添加索引锚点；69 个条目逆向规范化比对无缺失，PROGRESS 353 行。证据 `progress-archive-receipt.txt`。这项只改文档，另跑文档范围检查，不触发产品全量。
