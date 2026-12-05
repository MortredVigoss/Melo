# 独立实时语音通话

基准 123e5858，2026-12-05；实现提交 `378c42db`。用户要求语音模型直接收发声音，独立配置 API，未配置时不可用。用户明确选择 Melo 内独立页面，Mac 与 iPhone 共用原生实现。

当前执行链为通话按钮、VoiceCallBridge / VoiceCallController、SystemVoiceCallAudio 的系统转写、LiveVoiceHost 按句建立 LiveVoiceSession、缓冲整句音频、路由及保存、播放。短时停顿和字幕影响结束判定，模型首段音频被等待整段结束的逻辑阻塞。

选定直接语音连接方案，评估 9/10。调整原级联等待为 6/10，另建安装包为 7/10。直接语音模块符合用户已选的独立 API 方向。配置复用设备钥匙串，新增页面连接到 DirectVoiceSession，持续上传麦克风 PCM，供应商确认会话后传输，按序播放音频块，流式字幕仅供显示。会话内保持上下文，挂断、后台、关闭页面释放麦克风和连接，静音按协议发事件。没有 API 时进入配置状态。供应商连接失败显示错误并允许重连。

检查边界包括配置验证、原生音频采集与播放、WebSocket 顺序和背压、取消、迟到回调、静音、两端正常入口。停止于语音供应商协议和系统音频 API。此模块没有业务工具，字幕不提交聊天 Agent。真机声学、付费账号可用性和首个声音延迟需实际通话才能证明。

官方依据为 OpenAI GPT-Live primary WebSocket 与豆包 Seeduplex 协议。后者 PDF 位于专项目录，已核对输入静音、输出分块和转写事件。源码复用既有构建输入及 LiveVoiceRoutingTests。先跑定向语音与入口测试，查看选测计划后运行影响范围快速档，最终按批次基准集成。

[OpenAI WebSocket](https://developers.openai.com/api/reference/resources/live/primary-websocket) · [豆包 Seeduplex](https://docs.volcengine.com/docs/doubao-voice/end-to-end-real-time-voice-full-duplex-version?lang=zh)


## 入口、调用链与数据边界

| 路径 | 实际调用与状态 |
| --- | --- |
| Mac | `desktop-ui/features/chat/controller.js:chatActions[toggle-voice-call]` 停听写 / 朗读，发送 `callOpen` → `desktop-app/main.swift:userContentController` 通过启动脚本声明 `meloDirectVoiceAvailable`；旧壳缺少该能力时页面提示更新。接收动作时核对主框架与本地服务来源 → `VoiceCallBridge.showDirect` 打开单一原生窗口。再次点击只置前。 |
| iPhone | `ContentView.swift:ChatView` 的通话按钮停听写 / 朗读，打开 `DirectVoiceView`；`HistoryView.swift` 的语音入口让零对话用户也可打开。不要求普通聊天模型连接，也不创建聊天记录。 |
| API | `DirectVoiceView.refresh` → `LiveVoiceProfiles.load/validated`。设置沿用 `LiveVoiceSettings` 与现有 Keychain 规则：密钥留空保留，更换主机/端口要求新密钥；关闭配置不保存。没有有效配置时无开始按钮。 |
| 开始 | `DirectVoiceController.start` 先验证配置，`SystemVoiceCallAudio.startDirect/requestMicrophone/begin` 仅申请麦克风，不申请系统语音识别；麦克风就绪后 `DirectVoiceSession.start` 才创建远端会话。 |
| 音频 | `VoiceCallTapState.consume` 在同一回声消除音频图内采集并转换为 16 kHz PCM → `DirectVoiceSession.append` → 顺序发送 20 ms 帧。等待供应商会话确认前丢弃音频；单次通话持续一条连接。`LiveVoiceWire.directEvent` → `playDirectPCM` 在同一输出转换器中按块播放，不等字幕或回答结束。 |
| 静音 / 插话 | 静音清理待上传帧，并发送供应商的 mute/unmute 事件。原生能量变化 / 服务端插话清理本机播放队列；下一帧继续由模型负责对话时序。静音仍能听见模型。 |
| 结束 / 失败 | 关闭、挂断、系统中断或 iPhone 切后台 → `DirectVoiceController.end` → 停麦克风、播放器与 WebSocket，取消读写任务及定时器。握手 8 秒超时、输入积压超过 1 秒、无效音频、断网均失败退出，不退回普通聊天；页面提供重新连接。令牌阻止迟到事件改动当前通话。 |

API 配置继续存本设备钥匙串和供应商选择偏好，不更改普通聊天连接、对话、Agent、同步 v1 或文件数据。字幕只在本次页面的内存中，最多 60 段、每段最多 4000 字；音频不落盘。此页不执行工具：供应商委派只收到“本页无工具”的协议回复，不触发 Agent、审批或外部动作。已有旧语音整合代码及其回归保留，生产通话按钮已改到新页面。

## 覆盖与未覆盖

覆盖表内文件、配置保留、原生桥来源校验、麦克风启动次序、双供应商事件、文本与 PCM 分离、背压、关闭及错误捕获。协议跟踪停止于供应商 WebSocket 与 Apple AVAudioEngine，无法以夹具证明供应商账号权限、模型质量、真实首音延迟或声学回声消除。普通工具循环上限、审批、压缩、预算不进入新链路，未更改它们；已有旧语音 / 聊天回归仍执行。

Android 当前没有对应原生通话入口，本轮不改变 Android 产品或共享契约。iPhone 当前为前台通话，切后台明确挂断；音频后台持续通话需另做生命周期验收。本次没有凭证、真人麦克风、扬声器、耳机或蓝牙实测，也没有正式覆盖安装。

## 验证记录

证据根目录为 `.tmp/direct-voice-20261205/`。

- `direct-boundaries.log`：LiveVoiceRoutingTests 通过。真实 loopback WebSocket 同时验证 GPT-Live 与豆包协议，各自两次回答复用同一会话，无 `response.done` 时已交付首个音频块；服务端计数器验证开始前 / 静音 / 挂断 / 失败后没有额外上传，错误和无效音频后的迟到音频为零；握手超时和背压退出通过。
- `voice-ui-focused.log`：桌面聊天、语音和翻译专项 62/62；新入口无普通聊天凭证仍可打开，草稿 / 图片任务保持，过期旧会话事件不会发起聊天。旧直答保存、审批移交与语音草稿测试保留在原引擎集成层。
- `mac-final-compile.log`：桌面原生壳编译；`mac-package.log`：沿既有打包脚本完成桌宠验证与签名。初次隔离构建因缺少本地 Electron/资产路径和原生 addon 失败，补齐工作副本的依赖后通过，未改构建逻辑或正式应用。
- `direct-ui.xcresult`：独立 iPhone 模拟器从正常通话按钮打开页面，未配置 / 空 Key 不可通话、配置返回、关闭重开，零权限弹窗，1 项通过。对应截图 `iphone-voice.png` 与 `iphone-voice-api.png`。
- Mac 在独立 bundle id、数据目录与本地服务端口中，从正常主界面实点通话、配置、空密钥保存、返回及关闭；未启动录音或调用供应商。界面复核发现旧按钮说明及设置 sheet 语言丢失，已修正，最终复验另记。
- 最终源码原生验收 `direct-ui-complete.xcresult` 2/2：新增零对话入口、不创建聊天记录的验收。Mac `mac-final-compile.log` 编译通过；新壳能力声明及正常按钮打开已再次实点验收，旧壳提示由 `controller-final.log` 32 项覆盖。英文主界面打开语音及设置表单、菜单、空 API 阻止、返回均经实际点击复验。
- `audit-after/diff.json` 相对同期 master 源码的 20 条规则全部零新增。
- 最终快速档 `tree/.tmp/test-runs/run-AX1uTF/summary.json` 通过：223/633 个 JS 文件，1610/1610 项、零失败 / 取消 / 跳过，42 Swift 套件及 Android JVM/Lint/Debug/Release、设置浏览器检查均通过。运行 172.9 秒，不含排队；基准集成 `tree/.tmp/test-runs/run-WfN8fB/summary.json` 通过：633 个 JS 文件、5302/5302 项，零失败 / 取消 / 跳过、无隔离复测；42 Swift 及 Android/浏览器阶段全部通过，235.9 秒。`run-Nqevi7` 在预检正确阻止过期的共享渲染 manifest，已运行 `build:ios-scene` 同步翻译。中间 `run-KQtAyK` 因 shell 未指定本机 Java 路径停止；显式使用已有 JDK21、Android SDK 后同范围 `run-dpUdVH` 通过，再补无对话入口与旧壳提示。首次快速档等待另一线程持有的全机锁，在界面修正前主动停止；未把该排队当作通过。回归按任务全部文件选择，不跳过失败或删除用例。


## 使用与交付

Mac 点击输入区「通话」，iPhone 点击输入区波形按钮；没有对话时用对话记录页的波形按钮。进入「配置语音 API」，选择 OpenAI GPT-Live 或豆包 Seeduplex，填写该语音服务的密钥；地址和模型有默认值并可编辑，豆包还要音色 ID。保存后在语音页点击开始。连接测试只创建会话，不开启麦克风。首次通话只需系统麦克风授权。

本阶段只在隔离应用与模拟器验收。真实 API、设备声学和用户满意的首音时间仍需接入对应服务后测量；不承诺夹具未测得的公网延迟。用户数据、正式安装、推送与账号均未参与。版本覆盖安装须按总览中的逐次确认要求另行执行。

交付在本地分支 `codex/direct-voice-20261205`，未合入 master、未推送、未安装；主工作树的其他线程 WIP 保留。摘要另存 `quick-summary.json` 和 `integration-summary.json`。
