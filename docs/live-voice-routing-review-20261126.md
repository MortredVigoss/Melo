# 实时语音路由审计 · 2026-11-26

后续八项修复及复测见[实施记录](live-voice-fixes-20261126.md)。

审查基准为 `75d7527e`，天气改动的对比基准为 `087ba84d`，桌面主线为 `2b1a1510`。本报告覆盖 Mac 与 iPhone 的实时语音功能。以下耗时均为本地模拟供应商与固定预报的测量值。

## 先修的三项

| 优先级 | 触发和结果 | 修正与回归验收 |
| --- | --- | --- |
| P1 · 未发送的草稿会生效 | Mac 输入框留着 `/mode code`，语音问天气。真实的发送控制器调用了读取输入框的命令处理函数。探针记录到一次切换到代码模式的请求，随后草稿清空，天气问题没有走到保存或发送。图像任务草稿也会被同一入口提前取走；这部分由源码确认。[发送入口](../desktop-ui/features/chat/controller.js#L648)、[命令读取](../desktop-ui/app.js#L3205)、[图像草稿](../desktop-ui/imageControls.js#L138) | 键盘提交才读取或消费输入框。语音直答、语音移交分别测试，断言文字与图片草稿都保留、命令副作用为零、且当前问题正常发送。 |
| P1 · 非地名可能被送往天气服务 | 语音刚追问城市时，下一句“不用查了”或虚构人名“Jordan Smith”都被当作地名。探针在真实的地理编码请求构造处截获两者作为 `name`；实际联网会先发送字符串，再检查返回结果。探针全程使用本地替身。[追问](../ios/Melo/LiveVoiceWeather.swift#L79)、[发送前后的顺序](../ios/Melo/LiveVoiceWeather.swift#L163) | 本地先识别取消、换题和城市实体。输入有歧义时请用户明确城市，再交给天气服务。验收要在 HTTP 边界断言取消和人名触发零次请求，普通城市只触发一次地理编码。 |
| P1 · 高风险和依赖前文的问题会被本地路由当作常识 | “为什么我突然呼吸困难”“解释一下你说的原因”被 Melo 标为可语音直答。供应商仍可主动移交，但 Melo 自己承诺的那一层没有拦住。反过来，“墨尔本明天会下雨吗”命中天气，“墨尔本明天下不下雨”却交给 Agent。[风险判定](../ios/Melo/LiveVoiceWire.swift#L14)、[常识放行](../ios/Melo/LiveVoiceWire.swift#L25)、[天气问法](../ios/Melo/LiveVoiceWeather.swift#L45) | 先判个人风险和指代，再放行自足问题。用同义句成对验收，分别覆盖健康、前文、天气和无风险常识。天气问法补语义覆盖，不把模型主动委派视作本地规则通过。 |

## 路由、延迟与可观测性

| 优先级 | 问题与证据 | 修正与回归验收 |
| --- | --- | --- |
| P2 · Mac 口头停止后仍向原生层报告忙碌 | 口头说“停”把当前回复对象先清空，原回复结束时失去所属关系，提前退出。探针显示网页已经空闲，原生桥只收到 `busy:true`；下一句会被强制交给聊天 Agent，直到后续正常收尾或重拨恢复。[取消](../desktop-ui/voiceCall.js#L273)、[收尾](../desktop-ui/voiceCall.js#L251)、[原生分流](../desktop-app/VoiceCallBridge.swift#L124) | 用同一个出口解除已结束话轮的忙碌状态，并按话轮标识防止迟到事件解除新话轮。测试“停止正在运行的回复 → 再问天气”，核对原生桥的最终状态与第二轮决策。 |
| P2 · 天气结果要等两条供应商连接 | 在正常收音路径，原始话音和核实后的播报各建一条 WebSocket，拿到播报后还等第一条连接。相同固定预报、相同 OpenAI 协议夹具，普通情况 1.14 秒，第一条只保持安静时 12.01 秒，分别发送 96、551 个音频帧；明确返回错误时仍直接交付。原会话的“未委派”把正常完成与失败混在一起。[两次会话](../ios/Melo/LiveVoiceSession.swift#L425)、[最终判定](../ios/Melo/LiveVoiceSession.swift#L452) | 原话显式委派仍优先。明确区分完成、委派、错误和超时，尽量复用已有连接交付证据，给已核实预报设独立等待预算。分别测试第一条连接沉默、返回错误、明确委派和正常完成。 |
| P2 · 本地听写和云端会话的计时起点冲突 | 共享通话允许单次收音 60 秒。云端会话从开始收音就倒数 30 秒，鉴权、收音、回答共用这一期限。让本地通话保持收音 31 秒再提交可直答的转写，模拟供应商工作正常，结果仍为回退。这个实验控制的是收音状态时长。[共享上限](../shared/protocol/agent-loop.json#L4532)、[云端计时](../ios/Melo/LiveVoiceSession.swift#L62) | 区分握手、收音、答复三个期限，按共享约定管理收音，答复从端点检测后开始计时。用可控时钟覆盖 29、31、59 秒及挂断。 |
| P2 · Mac 通话开始时临时受阻，恢复后天气直答仍被关闭 | 启动时把 Agent 的联网能力和“当前没有审批”合并成一个布尔值，Swift 闭包永久捕获它。即使随后收到 `callWeatherAccess(true)`，最初为假时仍一直求得假。iPhone 每次查询重新读取这两个条件。本项为生产源码对照。[桌面求值](../desktop-ui/features/chat/controller.js#L573)、[原生闭包](../desktop-app/VoiceCallBridge.swift#L100)、[iPhone 求值](../ios/Melo/VoiceCallController.swift#L63) | 分别表示已授予的能力和本轮的临时阻塞。原有权限可在审批结束后恢复；撤销权限时仍应阻止后续查询和交付。补双向变化与跨聊天审批的用例。 |
| P2 · 通话计时断在端与端之间 | Mac 网页发送 `callMark`，Swift 有处理分支，但原生消息入口没有登记该名字。iPhone 聊天 Agent 路径会建计时记录，语音直答路径保存后直接播放，缺少对应的话轮标识。直接比较目前的两条路径会漏掉数据。本项为生产源码对照。[网页发送](../desktop-ui/voiceCall.js#L227)、[Mac 入口](../desktop-app/main.swift#L673)、[iPhone 直答](../ios/Melo/VoiceCallController.swift#L193) | 接通 Mac 消息登记，iPhone 用同一话轮关联识别结束、答案就绪和首个音频缓冲。验收以原生计时接收端实际记录为准。 |

## 可删除或合并的重复代码

- `LiveVoiceRoute.requiresAgent` 的同一正则里重复列出“投资”“股票”；含“按…前面／上面／刚才”的分支已被同一正则后面三个裸词覆盖。删除这些项可保持匹配行为。[词表](../ios/Melo/LiveVoiceWire.swift#L15)
- 一次天气分流在宿主和解析器连续判断同一段原话是否应移交；识别失败后普通直答判定还会再算。可以按话轮计算一次，给两个分支共用。城市片段的检查、联网前的权限复核和供应商的主动移交各有不同职责，需要保留。[宿主](../ios/Melo/LiveVoiceSession.swift#L375)、[解析](../ios/Melo/LiveVoiceWeather.swift#L36)
- Mac 的计时分支目前不可达，但产品需要这份指标，应接通消息入口。此次没有发现有证据支持整块移除的语音功能。

## 范围、方法与证据

- 从两个提交之间的 24 个文件取变更范围。重点逐行审查生产路由、天气解析和查询、语音会话、Mac/iPhone 通话入口、桌面草稿与原生桥。对照设置披露、测试夹具、构建注册、模块索引和生成差异。
- 执行链从通话开始与收音，经 `VoiceCall.commit → LiveVoiceHost.resolve`，到普通直答、天气播报或聊天 Agent 移交。桌面沿 `handleSendMessage` 追到保存和副作用分发，手机沿 `heard` 追到 `saveLiveExchange / send`。在地理编码请求、WebSocket 帧、聊天写入入口和原生播放/指标接口处停止。
- 复跑当前版本既有回归，桌面 54 项通过，Swift 两组通过。新增临时探针以真实路由和控制器驱动本地服务。云端付费账户、实际麦克风、真机播放品质和供应商实际延迟未测；Android 和其他产品模块超出本次语音审计范围。
- 复跑命令见下。临时探针、输入、输出、范围报告保存在当前工作树 `.tmp/live-routing-audit-20261126/`。桌面探针仅在内存记录设置变动。所有天气探针使用替身，未发送姓名、地点或音频至外网。

```sh
node --test desktop-ui/voiceCall.test.js desktop-ui/features/chat/controller.test.js
python3 ios/scripts/test.py --suite LiveVoiceRoutingTests --suite VoiceCallTests --skip-js --skip-renderer
node .tmp/live-routing-audit-20261126/desktop.mjs
.tmp/live-routing-audit-20261126/probe
.tmp/live-routing-audit-20261126/long
```
