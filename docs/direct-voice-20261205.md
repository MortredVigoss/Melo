# 现有通话按钮直连实时语音模型

2026-12-05；入口修正 `884e900d`，刷新去重 `cbaf886a`；整批基准 `123e5858`，工作分支 `codex/direct-voice-20261205`，隔离工作副本 `.tmp/direct-voice-20261205/tree`。

## 用户决定与问题

用户最新纠正：输入框旁已经有通话按钮，直接改造其链路；只接实时语音模型，独立配置 API，没有对应 API 就不能通话。GPT-Live / 豆包只是例子，不能限制服务商或模型名单。现已支持多条命名连接、自由模型 ID 和可编辑 / 导入的协议配置。前一版按较早答复增加了独立页面；本次已移除 Mac 独立通话窗口、iPhone 独立通话页和 History 新入口，保留原按钮、原面板与既有语音 API 设置。

旧链路是 `VoiceCall / SystemVoiceCallAudio` 系统转写 → `LiveVoiceHost` 按句连接或普通 Agent → 缓冲整句回答 → 朗读。停顿判定和整段缓冲增加延迟。当前链路改为一次通话持续一条 WebSocket，麦克风 PCM 直接上传，收到音频块就排入播放器，不等待系统转写或整段文本。字幕只显示在原面板，不提交聊天或执行任务。原“说完后等待”设置不再适用于模型直连，已从生产通话面板移除。

## 执行链路与状态边界

| 路径 | 文件、函数与最终结果 |
| --- | --- |
| Mac 入口 | `desktop-ui/features/chat/controller.js:chatActions[toggle-voice-call]` → `voiceCall.js:createDirectVoiceCall.start/end`；停止听写 / 普通朗读后发 `callStart {direct:true,sessionID,language}`。旧壳缺少 `meloDirectVoiceAvailable` 时提示更新，不启动旧级联。 |
| Mac 原生桥 | `desktop-app/main.swift:userContentController` 核对主框架、本地 HTTP 主机与端口，只接收 start/end/mute/interrupt/settings → `VoiceCallBridge.handle` → `DirectVoiceController`。状态携 sessionID 经 `melo-voice-call` 返回原面板；不接收旧播放 / Agent / 天气路由动作。 |
| iPhone 入口 | `ContentView.swift:ChatView` 原 waveform 按钮启动 / 挂断 `DirectVoiceController`，原 `voiceCallPanel` 显示状态、最后两条字幕、静音、打断和配置。听写与通话互斥。切对话、打开历史 / 设置、离开页面或切后台时释放连接。History 不增加入口。 |
| 配置与权限 | `DirectVoiceController.start` → `LiveVoiceProfiles.loadSelected/validated`，成功后才 `SystemVoiceCallAudio.startDirect/requestMicrophone/begin`。无配置显示“请先配置实时语音 API”，不申请麦克风 / 系统语音识别、不连接普通聊天。`LiveVoiceSettings` 复用已有 Keychain；留空保留原密钥，更换主机 / 端口要求新密钥。system 选择显示“暂未启用”，不会降级成级联。 |
| 音频上传 | 麦克风就绪 → `DirectVoiceSession.start` 建会话；供应商确认前丢弃 PCM，确认后 `VoiceCallTapState.consume` 转协议指定的 `inputRate`、按 20 ms 帧顺序发送。单连接支持多轮。|
| 回放与字幕 | `RealtimeVoiceProtocol.events` 按声明式规则解码事件 → `SystemVoiceCallAudio.playDirectPCM` 以协议指定的 `outputRate` 持续转换 / 分块播放。`DirectVoiceController.append` 保留最多 60 段、每段最多 4000 字内存字幕；Mac 最多传 6 条、两端只显示最后两条。音频不落盘。音频分块不触发 UI 发布；播放开始 / 停止和字幕变化才更新原面板。 |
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

使用方式：仍点输入框旁的「通话」。缺 API 时在原面板点「配置语音 API」，选择已有连接或「新增连接」，填写地址、任意模型 ID 和协议所需凭证。协议模板可编辑，也可从高级配置导入 JSON；模型与服务商名称没有白名单。保存后再次点原通话按钮开始，接通后连续说话；同一按钮挂断。设备配置不借用普通聊天 API，也不会在失败时换用普通聊天。

开发阶段结束时未合入 master、未推送、未覆盖安装；正式账号和数据没有参与。后续合并授权与最终集成见文末。真实通话速度与声学需配置对应服务后另验，不承诺未测得的公网延迟。覆盖安装须按总览逐次确认要求执行。

最终复核发现原生 onChange 曾随每段 PCM 重复触发：在 `884e900d` 后补去重，音频事件直接回放返回，播放回调只在 playing 值改变时发布。此小修不改变协议、JS 或消息字段，单独补 Mac 编译、iPhone UI 与任务范围快速档；不重复全仓。前一基准集成的 JS / 共享协议覆盖仍有效，后续真正合入 master 前须以最终提交再做基准集成。

最终去重源码验收：`existing-entry-mac-final-compile.log` 编译通过；`existing-entry-ui-final.xcresult` 两项原生 UI 再次通过；快速档 `tree/.tmp/test-runs/run-E1khVI/summary.json`：223/633 个 JS 文件、1613/1613 项，零失败 / 取消 / 跳过，42 Swift、Android 四项及设置浏览器均过，172.7 秒；副本 `existing-entry-final-quick-summary.json`。最终隔离 QA 包已更新原生二进制并签名，未启动真实通话。QA 应用已退出、端口 53145 无监听，专用模拟器 Shutdown。

依开发规范 §6，将超过 500 行的 PROGRESS 旧条目归档到 `docs/handoffs/progress-archive-20261205.md`，原文仅调整相对链接与添加索引锚点；69 个条目逆向规范化比对无缺失，PROGRESS 353 行。证据 `progress-archive-receipt.txt`。这项只改文档，另跑文档范围检查，不触发产品全量。


## 2026-12-05 · 不限定服务商的接入修正（修改前）

用户明确 GPT / 豆包只是例子，不能限制成两家。已有固定 `LiveVoiceProvider` 同时承担保存槽位、鉴权、事件名与采样率，必须拆开。方案为预设 + 多条命名连接 + 声明式协议配置（9/10）；继续枚举厂商（3/10）不能满足要求。本轮按用户纠正直接执行，不要求重选。

调用链：`LiveVoiceSettings` 新建 / 选择命名连接 → `LiveVoiceProfile` 保存槽位（旧 provider 键兼容、UUID 新槽位）和 `LiveVoiceProfiles` 钥匙串 → `DirectVoiceController` 解析协议并验证 → `DirectVoiceSession` 用同一协议描述构建 URLRequest / 握手 / 音频帧 / 静音及解析事件 → `SystemVoiceCallAudio` 按协议采样率采集播放 → 原通话面板。鉴权与所有配置仍在本设备钥匙串；偏好只存选中 ID 和自定义槽位 ID，不写入用户聊天 / 普通模型连接。

协议描述 v1 限定 WebSocket JSON + Base64 PCM16 mono，包含 headers / query、start / append / mute / unmute / delegation 模板、输入输出采样率、事件匹配与字段路径。模型名自由输入，不校验品牌或模型名单。预设只有便捷填充作用；自定义 JSON 可更换全部字段和消息类型，不执行脚本。支持数组路径以覆盖一帧多个音频块。新协议无需改 Swift 分支即可配置此传输形态；二进制私有帧 / WebRTC / 其它音频编码需要额外适配，不伪称任意 URL 可通。Gemini Live 用官方协议作为第三种模板核对，不作为新的固定白名单。

审计覆盖旧配置解码、命名槽位隔离、凭证原地址绑定 / 不跨 host 继承、模板验证 / 转义 / 大小限制、不同采样率、多个事件、未就绪 / 静音 / 关闭零上传、握手探针与取消、两端设置页。停止于供应商协议和 Apple 音频 API；付费真实账号 / 真机声学 / 公网延迟未测。旧级联历史回归保留，未知协议不得进入旧 Doubao 分支。按本任务所有文件跑范围门禁；本轮不合并 / 推送 / 安装，不在每次小修后重复全仓。

### 可扩展连接的实际契约

原通话按钮保持不变。设置中的「新增连接」创建 UUID 槽位；名称、地址、模型、音色、凭证与协议 JSON 一起写入设备 Keychain。偏好设置仅保存槽位 ID 和当前选择。旧 `openAI` / `doubao` 记录仍按原 account 解码，未填写密钥只在同槽位、同主机、同端口保留；新槽位不会借用旧密钥。模板选择不是能力白名单，运行时不按 provider 或 model 名称分支。

协议 v1 支持 `websocket-json-pcm16`，音频为 Base64 little-endian signed PCM16 单声道。`inputRate` / `outputRate` 为 8000–48000 Hz，输入须能分成 20 ms 整样本帧。二进制封包、WebRTC、压缩编码不在此配置适配器范围内，必须新增相应传输适配。模板只是可编辑的示例，服务端仍决定实际模型、账户权限和协议版本。

- 必填：`version: 1`、`transport`、采样率、`start` / `append` 对象、`events` 数组（至少 ready 和 audio）。`append` 必须含 `{{audio}}`。
- 可选：`headers` / `query` 字符串表；`mute` / `unmute` / `delegationReply` 对象；`required` 可显式要求 model / voice / apiKey。使用 model 或 apiKey 占位符时自动要求对应字段。
- 模板变量：`{{model}}`、`{{voice}}`、`{{apiKey}}`、`{{audio}}`、`{{instructions}}`、`{{delegationID}}`。只做一次字符串替换，不执行代码。空音色字段及其空父对象被省略。
- 每条事件规则有 `kind`，以及 `match`（路径到标量的相等匹配）或 `exists`（路径存在）。可组合两种条件。路径用点号分层，数组支持数字下标和 `*`。音频、字幕和 delegation 另有 `path`，字幕可指定 `final: true`。
- kind：ready / audio / userText / assistantText / inputStarted / outputStarted / outputDone / interrupted / closed / error / delegation。一次消息里的多段音频依次交付，不等整轮完成。
- JSON 最大 64 KiB、最多 64 条事件规则；非法模板、未知变量、错误采样率或非安全地址在麦克风和网络启动前拒绝。单条网络消息上限 2 MiB，上传排队上限 1 秒，播放积压上限仍为 10 秒。
- 「测试语音连接」使用同一配置发起真实握手，成功或失败后断开，不开麦克风，不发送录音；修改配置或离开页面取消测试。调用服务仍可能计入该服务的 API 用量。

一个不依赖任何服务商品牌的导入示例（服务端必须实现相应协议，地址和模型在界面填写）：

```json
{
  "version": 1,
  "transport": "websocket-json-pcm16",
  "inputRate": 24000,
  "outputRate": 48000,
  "headers": {"X-Custom-Token": "{{apiKey}}"},
  "start": {"hello": {"engine": "{{model}}"}},
  "append": {"packet": {"data": "{{audio}}"}},
  "mute": {"pause": true},
  "unmute": {"resume": true},
  "events": [
    {"kind": "ready", "match": {"status.phase": "connected"}},
    {"kind": "audio", "exists": "payload.chunks", "path": "payload.chunks.*.pcm"},
    {"kind": "assistantText", "exists": "payload.text", "path": "payload.text"},
    {"kind": "error", "exists": "failure"}
  ]
}
```

Gemini 模板依据 [官方 Live API 协议](https://aistudio.google.com/api-reference/live) 和 [官方 WebSocket 示例](https://github.com/google-gemini/cookbook/blob/main/quickstarts/websockets/Get_started_LiveAPI.py)：setup → setupComplete，realtimeInput.audio，serverContent.modelTurn.parts[].inlineData，输入 16 kHz / 输出 24 kHz。模型 ID 由用户填写，未设置模型名单。GPT-Live 的协议参考仍为 [官方 WebSocket 指南](https://developers.openai.com/api/docs/guides/voice-websockets)。厂商真实账号和实测端到端延迟未覆盖，不以回环夹具冒充外部 API 验收。

### 本轮验证记录（已完成）

- `../extensible-focused.log`：旧两套连接回归以及自定义嵌套事件、任意模型、24k 输入 / 48k 输出、Gemini 多音频数组、独立槽位、旧记录解码、鉴权与 URL 编码、静音、握手探针取消已通过。夹具无麦克风、无外部 API。
- `run-5zQGYW`：整批显式任务范围快速档 223/633 个 JS 文件，1613/1613 项，42 组 Swift、Android 四阶段、设置浏览器全部通过；零失败 / 取消 / 跳过，187.7 秒。没有把此轮当作全仓集成。
- Mac 实点发现长 JSON 使编辑框撑高，改为 180 pt 固定高度并独立滚动；此后 `run-VodkJk` 只选后续界面修改：4/633 个 JS 文件、25/25 项和 42 组 Swift 全过，41 秒，没有重复整批回归。
- `extensible-mac-compile.log`：最终 Mac 原生编译成功。独立 `Melo Voice QA.app`（单独 bundle id、MELO_HOME、端口 53145）实际从原通话按钮打开设置，确认新增连接、自由模型、英文界面、协议选择、固定高度滚动和文件选择器导入 `future-voice-protocol.json`；导入后显示 Custom WebSocket JSON 及 24k / 48k、自定义 header / 事件。未保存测试凭证、未发外部请求，QA 已退出、端口已释放。
- `extensible-voice-ui-final.xcresult`：2/2 原生 UI 通过，覆盖原按钮缺 API 阻止、无权限弹窗、自定义模型和编辑器、两条不同协议的独立连接保存 / 切换 / 重启恢复，以及第二条连接不能借用第一条密钥。模拟器为专用 QA，测试凭证是无效夹具，未测试真实厂商。截图在 `extensible-ui-final-attachments/` 并已目视复核。首次扩展 UI 测试的多余 swipeDown 关闭了设置页，删除该测试手势后完整重跑，两项均绿；没有删掉断言。
- `extensible-voice-audit-final/diff.json`：20 条规则零新增。测试编译初轮的 throws / enum 比较写法已修正，之后真实回环和最终门禁通过。
- 证据目录仍为工作树父目录 `.tmp/direct-voice-20261205/`。仅本地实现与验证完成，未合并 / 推送 / 覆盖正式安装。真实 API、真人声学、公网延迟和实体 iPhone 尚未验；合并前需要以最终候选提交跑基准集成一次。

## 2026-12-05 · 用户授权合并与推送

用户明确要求 `gitpush 合并master`。读取 origin/master 与本地 master 均为 `123e5858`，语音分支 HEAD `67e3cdbe`，仅比主线多本任务的六个提交，无分叉。按规范执行一次最终基准集成；通过后快进 master 并普通推送，回读 GitHub 分支 SHA。保留主工作树其他线程的总览 WIP，不合入它们的功能分支，不触发覆盖安装。测试与推送证据在 `.tmp/direct-voice-20261205/push-master-*`。

最终基准集成 `run-svonuU` 已通过：633/633 个 JS 文件、5305/5305 项，失败 / 取消 / 跳过均为 0，无隔离复测；42 组 Swift、Android JVM / Lint / Debug / Release、设置浏览器和全部预检通过，250.8 秒。摘要在 `push-master-integration-summary.json`。测试开始与结束的运行文件 Git blob 均与实现 `67e3cdbe` 一致（`push-master-tested-blobs.json`），后续仅更新本文、总览与 PROGRESS，不重复集成。

交付目标是 GitHub `MortredVigoss/Melo` 的 master，采用快进合并和普通 push。主工作树总览中的其他线程插入内容经过差异定位与校验，临时备份后原样恢复为 WIP；没有纳入本次提交。流程记录为 `push-master-local-merge.json`、`push-master.log` 与 `push-master-remote-receipt.json`，实际 GitHub SHA 以推送回读为准。真实 API 与声学边界沿用上文，不将仓库合并视为实机通话验收。
